/**
 * REL-01 wham/usage contract tests (docs/usage-mechanics.md §11) + SEC-04
 * cache-key digest. All payloads and credentials are synthetic; fetch is
 * injected, never real network.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { USAGE_CLIENT_DEFAULTS, WHAM_USAGE_URL, WhamUsageSource, parseWhamUsagePayload } from '../src/usage-client.js'

/** Logger double capturing debug lines for redaction assertions. */
function loggerDouble() {
  const lines = []
  return { lines, debug: (message) => lines.push(message), info: (message) => lines.push(message), warn: (message) => lines.push(message) }
}

function okResponse(payload) {
  return { ok: true, status: 200, json: async () => payload }
}

function errResponse(status) {
  return { ok: false, status, json: async () => ({}) }
}

/** A full synthetic wham/usage document (structure per §11). */
function fullPayload() {
  return {
    rate_limit: {
      primary_window: { limit_window_seconds: 18_000, used_percent: 42.5, reset_at: 1_800_000_600 },
      secondary_window: { limit_window_seconds: 604_800, used_percent: 10, reset_at: 1_800_000_600 },
    },
    plan_type: 'plus',
    additional_rate_limits: [{ limit_name: 'test-workspace-limit' }],
  }
}

const CRED = { type: 'oauth', access: 'synthetic-contract-token-abc', refresh: 'synthetic-refresh', expires: 1_900_000_000_000 }

test('endpoint and defaults match the §11 contract', () => {
  assert.equal(WHAM_USAGE_URL, 'https://chatgpt.com/backend-api/wham/usage')
  assert.equal(USAGE_CLIENT_DEFAULTS.timeoutMs, 5_000)
  assert.equal(USAGE_CLIENT_DEFAULTS.cacheTtlMs, 30_000)
})

test('timeout/transport rejection degrades to null and invalidates the cache entry', async () => {
  let calls = 0
  const source = new WhamUsageSource({
    fetchImpl: async () => { calls += 1; throw new Error('The operation was aborted') },
  })
  assert.equal(await source.getUsage(CRED), null)
  // A failure is never cached: the next check refetches (single attempt each).
  assert.equal(await source.getUsage(CRED), null)
  assert.equal(calls, 2)
})

test('malformed JSON body degrades to null', async () => {
  const source = new WhamUsageSource({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token') } }),
  })
  assert.equal(await source.getUsage(CRED), null)
})

test('HTTP 401/429/5xx degrade to null with a redacted debug line', async () => {
  for (const status of [401, 429, 503]) {
    const logger = loggerDouble()
    const source = new WhamUsageSource({ logger, fetchImpl: async () => errResponse(status) })
    assert.equal(await source.getUsage(CRED), null)
    assert.ok(logger.lines.some((line) => line.includes(`HTTP ${status}`)), `no debug line for HTTP ${status}`)
    // No raw token material in any log line.
    assert.ok(!logger.lines.some((line) => line.includes(CRED.access)))
  }
})

test('single-attempt semantics: one fetch per cache miss, no internal retry loop', async () => {
  let calls = 0
  const source = new WhamUsageSource({
    fetchImpl: async () => { calls += 1; return okResponse(fullPayload()) },
  })
  await source.getUsage(CRED)
  assert.equal(calls, 1)
  // Within the TTL the cached reading is reused — still one fetch.
  await source.getUsage(CRED)
  assert.equal(calls, 1)
})

test('schema drift: full document yields both windows plus planType', () => {
  const parsed = parseWhamUsagePayload(fullPayload(), undefined)
  assert.ok(parsed !== null)
  assert.deepEqual(parsed.windows.map((w) => w.window), ['5h', '7d'])
  assert.equal(parsed.windows[0].used, 42.5)
  assert.equal(parsed.windows[0].resetAt, 1_800_000_600 * 1000)
  assert.equal(parsed.planType, 'plus')
})

test('schema drift: missing rate_limit or no routable windows yields null', () => {
  assert.equal(parseWhamUsagePayload({ plan_type: 'plus' }, undefined), null)
  assert.equal(parseWhamUsagePayload({ rate_limit: {} }, undefined), null)
  assert.equal(parseWhamUsagePayload(null, undefined), null)
})

test('schema drift: unknown window duration and non-numeric usage skip that window', () => {
  const logger = loggerDouble()
  const parsed = parseWhamUsagePayload({
    rate_limit: {
      primary_window: { limit_window_seconds: 3_600, used_percent: 50 }, // unknown duration → skipped
      secondary_window: { limit_window_seconds: 604_800, used_percent: 'ten' }, // non-numeric → skipped
    },
  }, logger)
  assert.equal(parsed, null) // no routable windows left
  assert.ok(logger.lines.some((line) => /unknown limit_window_seconds/.test(line)))
})

test('schema drift: one valid window survives while its sibling is unusable', () => {
  const parsed = parseWhamUsagePayload({
    rate_limit: {
      primary_window: { limit_window_seconds: 18_000, used_percent: 25 },
      secondary_window: { limit_window_seconds: 999 }, // unrecognized → skipped
    },
  }, undefined)
  assert.ok(parsed !== null)
  assert.deepEqual(parsed.windows.map((w) => w.window), ['5h'])
})

test('schema drift: missing reset_at maps the window with a null resetAt', () => {
  const parsed = parseWhamUsagePayload({
    rate_limit: { primary_window: { limit_window_seconds: 18_000, used_percent: 25 } },
  }, undefined)
  assert.ok(parsed !== null)
  assert.equal(parsed.windows[0].resetAt, null)
})

test('schema drift: additional_rate_limits presence is logged, not routed on', () => {
  const logger = loggerDouble()
  const parsed = parseWhamUsagePayload({
    rate_limit: { primary_window: { limit_window_seconds: 18_000, used_percent: 25 } },
    additional_rate_limits: [{ limit_name: 'test-workspace-limit' }],
  }, logger)
  assert.ok(parsed !== null)
  assert.deepEqual(parsed.windows.map((w) => w.window), ['5h'])
  assert.ok(logger.lines.some((line) => /workspace limits present/.test(line)))
})

test('SEC-04 cache keys: accountId preferred, digest fallback never collides on length', () => {
  const source = new WhamUsageSource({ fetchImpl: async () => okResponse(fullPayload()) })
  // accountId wins when present.
  assert.equal(source.cacheKey({ accountId: 'acct-1', access: 'whatever' }), 'acct-1')
  // Same-length different tokens → distinct digest keys, no raw token inside.
  const keyOne = source.cacheKey({ access: 'tok-one-aaaaaaaaaa' })
  const keyTwo = source.cacheKey({ access: 'tok-two-bbbbbbbbbb' })
  assert.notEqual(keyOne, keyTwo)
  assert.match(keyOne, /^access:sha256-[0-9a-f]{16}$/)
  assert.ok(!keyOne.includes('tok-one') && !keyTwo.includes('tok-two'))
  // Deterministic for the same credential; anonymous fallback when empty.
  assert.equal(source.cacheKey({ access: 'tok-one-aaaaaaaaaa' }), keyOne)
  assert.equal(source.cacheKey({}), 'anonymous')
})
/**
 * WhamUsageSource tests: payload parsing against synthetic
 * codex-rs-shaped fixtures, window mapping by limit_window_seconds,
 * seconds→ms conversion, percent semantics, planType extension, workspace
 * limits logging, failure→null policy with cache invalidation, the per-account
 * TTL cache, and the no-token short circuit. Mock fetch only — no live HTTP.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cred } from './support.mjs'
import {
  mapWindow,
  parseWhamUsagePayload,
  USAGE_CLIENT_DEFAULTS,
  WHAM_USAGE_URL,
  WhamUsageSource,
  WINDOW_SECONDS,
} from '../src/usage-client.js'

/** A synthetic RateLimitStatusPayload in the codex-rs OpenAPI shape. */
function payloadFixture(overrides = {}) {
  return {
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: {
        used_percent: 12,
        limit_window_seconds: 18_000,
        reset_after_seconds: 3_600,
        reset_at: 1_800_000_000,
      },
      secondary_window: {
        used_percent: 40,
        limit_window_seconds: 604_800,
        reset_after_seconds: 120_000,
        reset_at: 1_800_600_000,
      },
    },
    credits: null,
    spend_control: null,
    additional_rate_limits: null,
    rate_limit_reached_type: null,
    ...overrides,
  }
}

/** A mock fetch returning the given payload (or scripting failures). */
function mockFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init, calls.length)
  }
  return { calls, fetchImpl }
}

const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})

test('window constants and endpoint URL match the confirmed form', () => {
  assert.equal(WHAM_USAGE_URL, 'https://chatgpt.com/backend-api/wham/usage')
  assert.deepEqual(WINDOW_SECONDS, { 18_000: '5h', 604_800: '7d' })
  assert.equal(USAGE_CLIENT_DEFAULTS.timeoutMs, 5_000)
  assert.equal(USAGE_CLIENT_DEFAULTS.cacheTtlMs, 30_000)
})

test('parseWhamUsagePayload maps primary→5h, secondary→7d with percent used and ms resetAt', () => {
  const parsed = parseWhamUsagePayload(payloadFixture())
  assert.equal(parsed.planType, 'plus')
  assert.equal(parsed.windows.length, 2)
  assert.deepEqual({ ...parsed.windows[0] }, { window: '5h', limit: null, used: 12, resetAt: 1_800_000_000_000 })
  assert.deepEqual({ ...parsed.windows[1] }, { window: '7d', limit: null, used: 40, resetAt: 1_800_600_000_000 })
  assert.equal(parsed.windows.planType, 'plus') // extension rides on the array
})

test('mapWindow skips unknown durations (logged) and non-numeric usage', () => {
  const logs = []
  const logger = { debug: (message) => logs.push(message) }
  assert.equal(mapWindow({ used_percent: 5, limit_window_seconds: 3_600, reset_at: 1 }, logger), undefined)
  assert.match(logs.join('\n'), /unknown limit_window_seconds 3600/)
  assert.equal(mapWindow({ used_percent: 'x', limit_window_seconds: 18_000 }, logger), undefined)
  assert.equal(mapWindow(null, logger), undefined)
  // Missing reset_at yields null resetAt, not a crash.
  assert.deepEqual(
    mapWindow({ used_percent: 7, limit_window_seconds: 604_800 }, logger),
    { window: '7d', limit: null, used: 7, resetAt: null },
  )
})

test('parseWhamUsagePayload returns null for unstable schemas', () => {
  assert.equal(parseWhamUsagePayload(null), null)
  assert.equal(parseWhamUsagePayload({}), null) // rate_limit absent
  assert.equal(parseWhamUsagePayload({ rate_limit: null }), null)
  // Present but with no recognized windows.
  assert.equal(parseWhamUsagePayload({ rate_limit: { primary_window: null, secondary_window: null } }), null)
})

test('additional_rate_limits presence is debug-logged, routing unaffected', () => {
  const logs = []
  const parsed = parseWhamUsagePayload(
    payloadFixture({ additional_rate_limits: [{ id: 'codex_other', used_percent: 30 }] }),
    { debug: (message) => logs.push(message) },
  )
  assert.match(logs.join('\n'), /workspace limits present/)
  assert.equal(parsed.windows.length, 2) // workspace limits do not add windows
})

test('getUsage: Bearer + ChatGPT-Account-Id headers, mapped snapshot returned', async () => {
  const { calls, fetchImpl } = mockFetch(async () => jsonResponse(payloadFixture()))
  const source = new WhamUsageSource({ fetchImpl })
  const credential = cred({ access: 'test-usage-access', accountId: 'test-account-42' })
  const windows = await source.getUsage(credential)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, WHAM_USAGE_URL)
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.authorization, 'Bearer test-usage-access')
  assert.equal(calls[0].init.headers['chatgpt-account-id'], 'test-account-42')
  assert.deepEqual(windows.map((w) => [w.window, w.used]), [['5h', 12], ['7d', 40]])
})

test('getUsage: missing access token short-circuits to null without a fetch', async () => {
  const { calls, fetchImpl } = mockFetch(async () => jsonResponse(payloadFixture()))
  const source = new WhamUsageSource({ fetchImpl })
  assert.equal(await source.getUsage(cred({ access: '' })), null)
  assert.equal(await source.getUsage({}), null)
  assert.equal(await source.getUsage(null), null)
  assert.equal(calls.length, 0)
})

test('getUsage: HTTP errors and transport failures answer null', async () => {
  // Non-200 (401: token revoked/expired — plausible live case).
  let source = new WhamUsageSource({ fetchImpl: async () => jsonResponse({ error: 'unauthorized' }, 401) })
  assert.equal(await source.getUsage(cred()), null)
  // Transport rejection.
  source = new WhamUsageSource({ fetchImpl: async () => { throw new Error('test-network-down') } })
  assert.equal(await source.getUsage(cred()), null)
  // Non-JSON body.
  source = new WhamUsageSource({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json') } }) })
  assert.equal(await source.getUsage(cred()), null)
})

test('getUsage: per-account TTL cache — reuse within TTL, refetch after expiry and after failures', async () => {
  const fixture = payloadFixture()
  let serve = fixture
  const { calls, fetchImpl } = mockFetch(async () => jsonResponse(serve))
  const source = new WhamUsageSource({ fetchImpl, cacheTtlMs: 25 })
  const credential = cred({ access: 'test-usage-access', accountId: 'acct-cache' })
  await source.getUsage(credential)
  await source.getUsage(credential) // cached
  assert.equal(calls.length, 1)
  // Different account → separate cache entry.
  await source.getUsage(cred({ access: 'test-usage-access', accountId: 'acct-other' }))
  assert.equal(calls.length, 2)
  // After the TTL expires the same account refetches.
  await new Promise(resolve => setTimeout(resolve, 35))
  await source.getUsage(credential)
  assert.equal(calls.length, 3)
  // A failure invalidates: past the TTL, a broken answer drops the entry so
  // the call after it must hit the network again.
  await new Promise(resolve => setTimeout(resolve, 35))
  serve = null // schema broken → parse returns null → failure path
  await source.getUsage(credential)
  assert.equal(calls.length, 4)
  serve = payloadFixture()
  await source.getUsage(credential) // stale success was dropped; fresh fetch
  assert.equal(calls.length, 5)
})

test('getUsage: planType extension survives the client cache', async () => {
  const { calls, fetchImpl } = mockFetch(async () => jsonResponse(payloadFixture({ plan_type: 'pro' })))
  const source = new WhamUsageSource({ fetchImpl })
  const credential = cred({ accountId: 'acct-plan' })
  const first = await source.getUsage(credential)
  const second = await source.getUsage(credential)
  assert.equal(calls.length, 1)
  assert.equal(first.planType, 'pro')
  assert.equal(second.planType, 'pro')
})
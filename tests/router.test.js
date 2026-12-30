/**
 * Router tests: proactive cap rotation with the per-turn TTL
 * cache, exhausted-flag + unified error, recovery scan, reactive quota path
 * with waterfall priority over a dsh-llm-retry-style listener, degraded mode,
 * and pass-through for foreign routes/failures. All data synthetic.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ACTIVE_RECORD } from '../src/keys.js'
import { CarouselEngine } from '../src/carousel.js'
import {
  CarouselRouter,
  isQuotaAnomaly,
  MockUsageSource,
  OUR_ROUTE,
  thresholdFor,
  unifiedQuotaError,
} from '../src/router.js'
import { cred, makeCredentialStore } from './support.mjs'

const THRESHOLDS = { '5h': 80, '7d': 80 } // percent used; overrides the default 85/90 table

/** Build engine + router over a fresh store with two seeded accounts. */
function setup({ byAccountId, script, config } = {}) {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  const usageSource = new MockUsageSource(byAccountId === undefined ? { script } : { byAccountId })
  const router = new CarouselRouter({ engine, usageSource, config: config ?? {}, logger: undefined })
  return { store, engine, router, usageSource }
}

/** Seed accounts with thresholds and rotate to the first. */
async function seed(engine, slugs = ['one', 'two']) {
  for (const slug of slugs) {
    await engine.addAccount({ name: slug, slug, thresholds: THRESHOLDS })
    await engine.writeMaster(slug, cred({ access: `test-${slug}-access`, refresh: `test-${slug}-refresh`, accountId: `acct-${slug}` }))
  }
  await engine.rotateTo(slugs[0])
}

/** A usage snapshot pair; `used` values relative to the 90/900 thresholds. */
function snap(used5h, used7d, resetAt = null) {
  return [
    { window: '5h', limit: null, used: used5h, resetAt },
    { window: '7d', limit: null, used: used7d, resetAt },
  ]
}

const OK_SNAP = snap(10, 10)
const CAPPED_5H = snap(85, 10, 1_800_000_600_000)
const CAPPED_BOTH = snap(85, 85, 1_800_000_600_000)

/**
 * A faithful miniature of the Cordis waterfall dispatch (cordis
 * lib/index.js): listeners run outermost-first over a shared queue; the
 * innermost default answers when the queue empties; `next()` may be called
 * once; a listener that returns without calling next() vetoes the rest.
 */
function makeDispatch() {
  const listeners = new Map()
  const on = (event, callback, options) => {
    const list = listeners.get(event) ?? []
    if (options?.prepend) list.unshift(callback)
    else list.push(callback)
    listeners.set(event, list)
    return () => {
      const index = list.indexOf(callback)
      if (index >= 0) list.splice(index, 1)
    }
  }
  const waterfall = (event, defaultValue, ...args) => {
    const queue = [...(listeners.get(event) ?? [])]
    const step = () => {
      const callback = queue.shift()
      if (callback === undefined) return Promise.resolve(defaultValue)
      let called = false
      const next = () => {
        if (called) throw new Error('next() called multiple times')
        called = true
        return step()
      }
      return callback(...args, next)
    }
    return step()
  }
  return { on, waterfall }
}

/** Attach a router to a dispatch (event names preserved). */
function attach(router, dispatch) {
  router.attach(dispatch)
}

const requestPayload = (turn, step = 0) => ({ turn, step, signal: new AbortController().signal })
const CONFIG = Object.freeze({ provider: OUR_ROUTE, model: 'gpt-5-codex', reasoningEffort: 'medium' })

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('thresholdFor reads percent thresholds directly; defaults 85/90; unknown never caps', () => {
  assert.equal(thresholdFor({ thresholds: THRESHOLDS }, '5h'), 80)
  assert.equal(thresholdFor({ thresholds: THRESHOLDS }, '7d'), 80)
  // No explicit thresholds → the default percent table (quota-mechanics §6.3).
  assert.equal(thresholdFor({}, '5h'), 85)
  assert.equal(thresholdFor({}, '7d'), 90)
  assert.equal(thresholdFor(undefined, '5h'), 85)
  // Nonsensical percentages never read as a threshold.
  assert.equal(thresholdFor({ thresholds: { '5h': 0 } }, '5h'), null)
  assert.equal(thresholdFor({ thresholds: { '5h': 150 } }, '5h'), null)
  // An account with no thresholds at all is checked against the defaults.
  assert.equal(thresholdFor({ name: 'x' }, '7d'), 90)
})

test('isQuotaAnomaly covers QUOTA code, quota wording, 429 status and 429 rate-limit text', () => {
  assert.equal(isQuotaAnomaly({ code: 'QUOTA', message: 'x' }), true)
  assert.equal(isQuotaAnomaly({ code: 'PI_AI_ERROR', message: '429 usage limit exceeded' }), true)
  assert.equal(isQuotaAnomaly({ code: 'SERVER', message: 'boom', status: 429 }), true)
  assert.equal(isQuotaAnomaly({ code: 'RATE_LIMIT', message: '429 too many requests' }), true)
  // 0.3 adapter reality: throttling wording maps to code RATE_LIMIT even
// without a literal 429 in the message (dsh-llm-pi-ai stream.ts:83,96).
assert.equal(isQuotaAnomaly({ code: 'RATE_LIMIT', message: 'slow down' }), true)
  assert.equal(isQuotaAnomaly({ code: 'SERVER', message: 'boom' }), false)
  assert.equal(isQuotaAnomaly(undefined), false)
})

test('unifiedQuotaError carries the route-level message and recovery hint', () => {
  const withTime = unifiedQuotaError(1_800_000_600_000)
  assert.equal(withTime.code, 'ACCOUNT_QUOTA')
  assert.match(withTime.message, /All ChatGPT Codex accounts have reached their usage limits\./)
  assert.ok(withTime.message.includes(`resume around ${new Date(1_800_000_600_000).toISOString()}`))
  const without = unifiedQuotaError(null)
  assert.doesNotMatch(without.message, /resume around/)
})

// ---------------------------------------------------------------------------
// Proactive: agent/request
// ---------------------------------------------------------------------------

test('proactive: capped active account rotates to the next available; config passes through untouched', async () => {
  const { store, engine, router, usageSource } = setup({ byAccountId: { 'acct-one': CAPPED_5H, 'acct-two': OK_SNAP } })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  const result = await dispatch.waterfall('agent/request', CONFIG, requestPayload(1))
  assert.equal(result, CONFIG) // same object: provider/model/reasoningEffort untouched
  assert.equal((await engine.readState()).activeId, 'two')
  assert.equal(store.records.get(ACTIVE_RECORD).payload.access, 'test-two-access')
  // Both accounts were checked in this decision (active + successor).
  assert.equal(usageSource.calls.length, 2)
})

test('proactive: per-turn TTL cache — same turn reuses readings, new turn refetches', async () => {
  const { engine, router, usageSource } = setup({ byAccountId: { 'acct-one': OK_SNAP, 'acct-two': OK_SNAP } })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(1))
  assert.equal(usageSource.calls.length, 1) // one account checked, capacity available
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(1, 1)) // same turn, later step
  assert.equal(usageSource.calls.length, 1) // cached
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(2)) // new turn
  assert.equal(usageSource.calls.length, 2) // refetched
})

test('proactive: chain through capped accounts sets exhausted with the nearest resetAt and fails fast', async () => {
  const { engine, router } = setup({ byAccountId: { 'acct-one': CAPPED_BOTH, 'acct-two': CAPPED_BOTH } })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  await assert.rejects(
    () => dispatch.waterfall('agent/request', CONFIG, requestPayload(1)),
    (error) => {
      assert.equal(error.code, 'ACCOUNT_QUOTA')
      assert.ok(error.message.includes('resume around') && error.message.includes(new Date(1_800_000_600_000).toISOString()))
      return true
    },
  )
  const state = await engine.readState()
  assert.notEqual(state.exhausted, null)
  assert.equal(state.exhausted.resumeAt, 1_800_000_600_000)
})

test('proactive: exhausted recovery scan resumes on the first recovered account in user order', async () => {
  const { engine, router, usageSource } = setup({ script: () => CAPPED_BOTH })
  await seed(engine)
  // Drive to exhaustion first.
  const dispatch = makeDispatch()
  attach(router, dispatch)
  await assert.rejects(() => dispatch.waterfall('agent/request', CONFIG, requestPayload(1)))
  assert.notEqual((await engine.readState()).exhausted, null)
  // First account recovers; the scan must resume on it even though the
  // second comes later in the order.
  usageSource.script = (credential) => credential.accountId === 'acct-one' ? OK_SNAP : CAPPED_BOTH
  const result = await dispatch.waterfall('agent/request', CONFIG, requestPayload(2))
  assert.equal(result, CONFIG)
  const state = await engine.readState()
  assert.equal(state.exhausted, null)
  assert.equal(state.activeId, 'one')
})

test('proactive: accounts without thresholds are checked against the default 85/90 percent table', async () => {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  // No explicit thresholds on either account.
  for (const slug of ['one', 'two']) {
    await engine.addAccount({ name: slug, slug })
    await engine.writeMaster(slug, cred({ access: `test-${slug}-access`, refresh: `test-${slug}-refresh`, accountId: `acct-${slug}` }))
  }
  await engine.rotateTo('one')
  const usageSource = new MockUsageSource({ byAccountId: { 'acct-one': snap(84, 10), 'acct-two': OK_SNAP } })
  const router = new CarouselRouter({ engine, usageSource, config: {}, logger: undefined })
  // 84 < 85 → below the default threshold: no rotation.
  const dispatch = makeDispatch()
  attach(router, dispatch)
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(1))
  assert.equal((await engine.readState()).activeId, 'one')
  // 86 ≥ 85 → at the default threshold: rotate.
  usageSource.byAccountId['acct-one'] = snap(86, 10)
  router.cache.clear(); router.cacheTurn = null
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(2))
  assert.equal((await engine.readState()).activeId, 'two')
})

test('plan autofill: first successful snapshot records planType; an existing plan is never overwritten', async () => {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  await engine.addAccount({ name: 'one', slug: 'one' }) // no thresholds, no plan
  await engine.writeMaster('one', cred({ access: 'test-one-access', refresh: 'test-one-refresh', accountId: 'acct-one' }))
  await engine.rotateTo('one')
  const withPlan = (planType) => {
    const windows = snap(10, 10)
    windows.planType = planType
    return windows
  }
  const router = new CarouselRouter({ engine, usageSource: new MockUsageSource({ script: () => withPlan('plus') }), config: {}, logger: undefined })
  const dispatch = makeDispatch()
  attach(router, dispatch)
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(1))
  assert.equal((await engine.readState()).accounts.one.plan, 'plus')
  // A later reading naming a different plan must not overwrite the recorded one.
  router.usageSource.script = () => withPlan('pro')
  router.cache.clear(); router.cacheTurn = null
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(2))
  assert.equal((await engine.readState()).accounts.one.plan, 'plus')
})

test('proactive: foreign route and empty carousel pass through without usage calls', async () => {
  const { engine, router, usageSource } = setup({ byAccountId: {} })
  const dispatch = makeDispatch()
  attach(router, dispatch)
  // No accounts at all.
  assert.equal(await dispatch.waterfall('agent/request', CONFIG, requestPayload(1)), CONFIG)
  assert.equal(usageSource.calls.length, 0)
  // Accounts exist but the request targets another route.
  await seed(engine)
  const other = { ...CONFIG, provider: 'deepseek' }
  assert.equal(await dispatch.waterfall('agent/request', other, requestPayload(2)), other)
  assert.equal(usageSource.calls.length, 0)
})

// ---------------------------------------------------------------------------
// Reactive: agent/request-error (with priority over a retry-policy listener)
// ---------------------------------------------------------------------------

const errorPayload = (turn, failure, provider = OUR_ROUTE) => ({
  turn, step: 0, provider, failure, retryPolicy: undefined, signal: new AbortController().signal,
})

test('reactive: quota anomaly rotates and answers retry, vetoing the retry-policy listener', async () => {
  const { engine, router } = setup({ byAccountId: {} })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  // A dsh-llm-retry-style listener registered plainly (after us): it must
  // never see an anomaly we answered.
  let retryListenerCalled = false
  dispatch.on('agent/request-error', async (_payload, next) => {
    retryListenerCalled = true
    return { kind: 'retry' }
  })
  const action = await dispatch.waterfall(
    'agent/request-error',
    undefined,
    errorPayload(1, { code: 'QUOTA', message: 'usage limit exceeded' }),
  )
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(retryListenerCalled, false) // vetoed: no backoff spent
  assert.equal((await engine.readState()).activeId, 'two')
})

test('reactive: 429-marked RATE_LIMIT on our route is an anomaly too', async () => {
  const { engine, router } = setup({ byAccountId: {} })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  const action = await dispatch.waterfall(
    'agent/request-error',
    undefined,
    errorPayload(1, { code: 'RATE_LIMIT', message: '429 too many requests', status: 429 }),
  )
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal((await engine.readState()).activeId, 'two')
})

test('reactive: no candidate left throws the unified error instead of the raw failure', async () => {
  const { engine, router } = setup({ byAccountId: {} })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  let retryListenerCalled = false
  dispatch.on('agent/request-error', async (_payload, next) => { retryListenerCalled = true; return next() })
  // Turn 1: anomaly on "one" → rotate to "two". Turn 2: anomaly on "two" →
  // "one" is suspect this turn... new turn resets suspects, so model the
  // exhausted end-state directly: only one account exists.
  await engine.removeAccount('two')
  await assert.rejects(
    () => dispatch.waterfall('agent/request-error', undefined, errorPayload(1, { code: 'QUOTA', message: 'x' })),
    (error) => error.code === 'ACCOUNT_QUOTA' && /All ChatGPT Codex accounts/.test(error.message),
  )
  assert.equal(retryListenerCalled, false)
  assert.notEqual((await engine.readState()).exhausted, null)
})

test('reactive: suspects skip the failing account for the rest of the turn', async () => {
  const { engine, router } = setup({ byAccountId: {} })
  await seed(engine, ['one', 'two', 'three'])
  const dispatch = makeDispatch()
  attach(router, dispatch)
  // Anomaly on "one" (active) → "two". Another anomaly in the same turn
  // arrives for "two" → must skip to "three", not bounce back to "one".
  await dispatch.waterfall('agent/request-error', undefined, errorPayload(1, { code: 'QUOTA', message: 'x' }))
  const action = await dispatch.waterfall('agent/request-error', undefined, errorPayload(1, { code: 'QUOTA', message: 'x' }))
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal((await engine.readState()).activeId, 'three')
})

test('reactive: non-quota failures and foreign routes pass through the chain', async () => {
  const { engine, router } = setup({ byAccountId: {} })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  let downstreamReached = false
  dispatch.on('agent/request-error', async (_payload, next) => { downstreamReached = true; return { kind: 'retry' } })
  // Server error on our route: not an anomaly.
  const action1 = await dispatch.waterfall('agent/request-error', undefined, errorPayload(1, { code: 'SERVER', message: 'boom' }))
  assert.deepEqual(action1, { kind: 'retry' })
  assert.equal(downstreamReached, true)
  assert.equal((await engine.readState()).activeId, 'one') // no rotation
  // Quota anomaly on a foreign route: not ours to answer.
  downstreamReached = false
  const action2 = await dispatch.waterfall(
    'agent/request-error',
    undefined,
    errorPayload(2, { code: 'QUOTA', message: 'x' }, 'deepseek'),
  )
  assert.deepEqual(action2, { kind: 'retry' })
  assert.equal(downstreamReached, true)
})

// ---------------------------------------------------------------------------
// Reactive (DSH 0.4): agent/request-finish — payload shape verified against
// published @deepseek-ai/dsh-agent-loop@0.4.0-rc.2 (src/agent.ts:496-510)
// and @deepseek-ai/dsh-agent@0.4.0-rc.2 (src/runtime-types.ts:161-184):
// {turn, step, attemptId, config, reason, retryPolicy, signal}; the route
// is config.provider and the failure is reason.failure when
// reason.kind === 'error' (FinishReasonMap in @deepseek-ai/dsh-llm).
// ---------------------------------------------------------------------------

const finishPayload = (turn, failure, provider = OUR_ROUTE) => ({
  turn,
  step: 0,
  attemptId: 'test-session:1',
  config: { provider, model: 'gpt-5-codex', reasoningEffort: 'medium' },
  reason: { kind: 'error', failure },
  retryPolicy: undefined,
  signal: new AbortController().signal,
})

test('reactive (0.4): quota anomaly on request-finish rotates and answers retry, vetoing the retry listener', async () => {
  const { engine, router } = setup({ byAccountId: {} })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  let retryListenerCalled = false
  dispatch.on('agent/request-finish', async (_payload, next) => {
    retryListenerCalled = true
    return { kind: 'retry' }
  })
  const action = await dispatch.waterfall(
    'agent/request-finish',
    undefined,
    finishPayload(1, { code: 'QUOTA', message: 'usage limit exceeded' }),
  )
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(retryListenerCalled, false) // vetoed: no backoff spent
  assert.equal((await engine.readState()).activeId, 'two')
})

test('reactive (0.4): non-error finishes and aborts pass through without rotation', async () => {
  const { engine, router } = setup({ byAccountId: {} })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  let downstreamReached = false
  dispatch.on('agent/request-finish', async (_payload, next) => { downstreamReached = true; return next() })
  // Successful finish: not a failure at all.
  const stop = finishPayload(1, undefined)
  stop.reason = { kind: 'stop' }
  assert.equal(await dispatch.waterfall('agent/request-finish', undefined, stop), undefined)
  assert.equal(downstreamReached, true)
  assert.equal((await engine.readState()).activeId, 'one')
  // Aborted finish carrying a quota-shaped failure: cancellation wins.
  downstreamReached = false
  const aborted = finishPayload(2, { code: 'QUOTA', message: 'usage limit exceeded' })
  aborted.reason = { kind: 'aborted', failure: { code: 'QUOTA', message: 'usage limit exceeded' } }
  assert.equal(await dispatch.waterfall('agent/request-finish', undefined, aborted), undefined)
  assert.equal(downstreamReached, true)
  assert.equal((await engine.readState()).activeId, 'one')
})

test('reactive (0.4): foreign config.provider and non-quota errors pass through; suspects chain within a turn', async () => {
  const { engine, router } = setup({ byAccountId: {} })
  await seed(engine, ['one', 'two', 'three'])
  const dispatch = makeDispatch()
  attach(router, dispatch)
  let downstreamReached = false
  dispatch.on('agent/request-finish', async (_payload, next) => { downstreamReached = true; return { kind: 'retry' } })
  // Quota anomaly on a foreign route: not ours to answer.
  assert.deepEqual(
    await dispatch.waterfall('agent/request-finish', undefined, finishPayload(1, { code: 'QUOTA', message: 'x' }, 'deepseek')),
    { kind: 'retry' },
  )
  assert.equal(downstreamReached, true)
  // Server error on our route: not an anomaly.
  downstreamReached = false
  assert.deepEqual(
    await dispatch.waterfall('agent/request-finish', undefined, finishPayload(1, { code: 'SERVER', message: 'boom' })),
    { kind: 'retry' },
  )
  assert.equal(downstreamReached, true)
  assert.equal((await engine.readState()).activeId, 'one')
  // Two anomalies in one turn chain one -> two -> three (suspects).
  downstreamReached = false
  assert.deepEqual(await dispatch.waterfall('agent/request-finish', undefined, finishPayload(1, { code: 'QUOTA', message: 'x' })), { kind: 'retry' })
  assert.deepEqual(await dispatch.waterfall('agent/request-finish', undefined, finishPayload(1, { code: 'QUOTA', message: 'x' })), { kind: 'retry' })
  assert.equal(downstreamReached, false)
  assert.equal((await engine.readState()).activeId, 'three')
})

test('reactive (0.4): no candidate left throws the unified error instead of the raw failure', async () => {
  const { engine, router } = setup({ byAccountId: {} })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  await engine.removeAccount('two')
  await assert.rejects(
    () => dispatch.waterfall('agent/request-finish', undefined, finishPayload(1, { code: 'QUOTA', message: 'x' })),
    (error) => error.code === 'ACCOUNT_QUOTA' && /All ChatGPT Codex accounts/.test(error.message),
  )
  assert.notEqual((await engine.readState()).exhausted, null)
})

// ---------------------------------------------------------------------------
// Degraded mode
// ---------------------------------------------------------------------------

test('degraded: repeated usage-source failures raise the flag; requests stay optimistic; reactive rotation still works', async () => {
  let fail = true
  const { engine, router } = setup({
    script: () => {
      if (fail) throw new Error('test-endpoint-down')
      return OK_SNAP
    },
    config: { degradedAfterFailures: 2 },
  })
  await seed(engine)
  const dispatch = makeDispatch()
  attach(router, dispatch)
  // Turn 1 and 2: source down → degraded flag after the configured count.
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(1))
  assert.equal((await engine.readState()).degraded, false)
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(2))
  assert.equal((await engine.readState()).degraded, true)
  // Requests still proceed while degraded.
  assert.equal(await dispatch.waterfall('agent/request', CONFIG, requestPayload(3)), CONFIG)
  // Recovery clears the flag on the first successful reading.
  fail = false
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(4))
  assert.equal((await engine.readState()).degraded, false)
  // Reactive path is independent of the usage source.
  const action = await dispatch.waterfall('agent/request-error', undefined, errorPayload(5, { code: 'QUOTA', message: 'x' }))
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal((await engine.readState()).activeId, 'two')
})

test('degraded: no usage source at all (skeleton default) never blocks a request', async () => {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  await engine.addAccount({ name: 'one', slug: 'one', thresholds: THRESHOLDS })
  await engine.writeMaster('one', cred({ accountId: 'acct-one' }))
  await engine.rotateTo('one')
  const router = new CarouselRouter({ engine, usageSource: null, config: {}, logger: undefined })
  const dispatch = makeDispatch()
  attach(router, dispatch)
  assert.equal(await dispatch.waterfall('agent/request', CONFIG, requestPayload(1)), CONFIG)
  // Degraded bookkeeping still happens without a source.
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(2))
  await dispatch.waterfall('agent/request', CONFIG, requestPayload(3))
  assert.equal((await engine.readState()).degraded, true)
})
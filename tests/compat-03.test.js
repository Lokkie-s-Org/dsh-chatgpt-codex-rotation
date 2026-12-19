/**
 * DSH 0.3 compatibility surface tests: the Config schema builds under the
 * installed schemastery (the CI matrix adds a 3.20.1 leg via the scratch
 * profile), 0.3 waterfall payload superset shapes are tolerated, HTTP_429
 * anomaly recognition works, and LlmError constructs for the unified quota
 * error. Locally dsh-llm is 0.2.2-rc.5; the 0.3 validation leg runs in the
 * CI matrix / scratch install. All fixtures synthetic.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { Config } from '../index.js'
import { CarouselEngine } from '../src/carousel.js'
import { CarouselRouter, isQuotaAnomaly, MockUsageSource, OUR_ROUTE } from '../src/router.js'
import { cred, makeCredentialStore } from './support.mjs'

test('Config builds: every knob schema carries its default under the installed schemastery', () => {
  const json = Config.toJSON()
  const refs = Object.values(json.refs ?? {})
  assert.ok(refs.some((ref) => ref?.type === 'number'), 'no number knob built')
  assert.ok(refs.some((ref) => ref?.type === 'boolean'), 'no boolean knob built')
  const defaults = refs.map((ref) => ref?.meta?.default)
  assert.ok(defaults.includes(60_000), 'usageTtlMs default missing')
  assert.ok(defaults.includes(3), 'degradedAfterFailures default missing')
  assert.ok(defaults.includes(true), 'usageSourceEnabled default missing')
})

test('isQuotaAnomaly recognizes the 0.3 HTTP_429 escape-hatch code', () => {
  assert.equal(isQuotaAnomaly({ code: 'HTTP_429', message: 'too many requests' }), true)
  // Other raw HTTP codes are not quota anomalies on their own.
  assert.equal(isQuotaAnomaly({ code: 'HTTP_503', message: 'service unavailable' }), false)
  // The 0.3 adapter maps throttling wording to RATE_LIMIT without a literal 429.
  assert.equal(isQuotaAnomaly({ code: 'RATE_LIMIT', message: 'slow down' }), true)
})

test('LlmError constructs the unified quota error shape (0.3-validated codes)', () => {
  const error = new LlmError('All ChatGPT Codex accounts have reached their usage limits.', 'ACCOUNT_QUOTA')
  assert.ok(error instanceof LlmError)
  assert.equal(error.code ?? error.failure?.code, 'ACCOUNT_QUOTA')
})

/** A compact stand-in for the Cordis waterfall dispatch (semantics per cordis). */
function makeDispatch() {
  const listeners = new Map()
  return {
    on(event, callback, options) {
      const list = listeners.get(event) ?? []
      if (options?.prepend) list.unshift(callback)
      else list.push(callback)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(callback)
        if (index >= 0) list.splice(index, 1)
      }
    },
    waterfall(event, defaultValue, ...args) {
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
    },
  }
}

test('0.3 agent/request payload superset ({turn, step, signal}) passes config through and rotates', async () => {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  for (const slug of ['one', 'two']) {
    await engine.addAccount({ name: slug, slug })
    await engine.writeMaster(slug, cred({ access: `test-${slug}-access`, refresh: `test-${slug}-refresh`, accountId: `acct-${slug}` }))
  }
  await engine.rotateTo('one')
  // Active account capped → proactive rotation must fire on the 0.3 shape.
  const usageSource = new MockUsageSource({
    byAccountId: { 'acct-one': [{ window: '5h', limit: null, used: 95, resetAt: null }], 'acct-two': [{ window: '5h', limit: null, used: 10, resetAt: null }] },
  })
  const router = new CarouselRouter({ engine, usageSource, config: {}, logger: undefined })
  const dispatch = makeDispatch()
  router.attach(dispatch)
  const CONFIG = Object.freeze({ provider: OUR_ROUTE, model: 'gpt-5-codex', reasoningEffort: 'medium' })
  const result = await dispatch.waterfall('agent/request', CONFIG, { turn: 1, step: 2, signal: new AbortController().signal })
  assert.equal(result, CONFIG) // same object: provider/model/reasoningEffort untouched
  assert.equal((await engine.readState()).activeId, 'two')
})

test('0.3 agent/request-error payload superset (retryPolicy set) still answers anomalies', async () => {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  for (const slug of ['one', 'two']) {
    await engine.addAccount({ name: slug, slug })
    await engine.writeMaster(slug, cred({ access: `test-${slug}-access`, refresh: `test-${slug}-refresh`, accountId: `acct-${slug}` }))
  }
  await engine.rotateTo('one')
  const router = new CarouselRouter({ engine, usageSource: new MockUsageSource({}), config: {}, logger: undefined })
  const dispatch = makeDispatch()
  router.attach(dispatch)
  // The full 0.3 payload with retryPolicy actually set — the handler must
  // tolerate it and still rotate + answer retry on a quota anomaly.
  const action = await dispatch.waterfall('agent/request-error', undefined, {
    turn: 1,
    step: 0,
    provider: OUR_ROUTE,
    failure: { code: 'QUOTA', message: 'usage limit exceeded' },
    retryPolicy: { backoffMs: 250, maxRetries: 3 },
    signal: new AbortController().signal,
  })
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal((await engine.readState()).activeId, 'two')
})
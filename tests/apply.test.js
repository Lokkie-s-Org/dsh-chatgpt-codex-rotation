/**
 * Apply smoke: mounting the host entry over fake seams registers the engine
 * listeners, the routing listeners and the settings bridge gateway — and a
 * Host without the authorization seam still mounts (login operations then
 * report NO_AUTHORIZATION instead of breaking plugin load).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, name, inject } from '../index.js'
import { accountRecordKey } from '../src/keys.js'
import { BRIDGE_REMOTE_NS } from '../src/bridge.js'
import { makeCredentialStore } from './support.mjs'

/**
 * A stand-in for the host authorization seam with the semantics the bridge
 * and login flow rely on (mirrors the doubles in bridge.test.js):
 * registerFlow claims a key (DUPLICATE_FLOW on re-claim) and returns a
 * disposer, begin drives one attempt per key against the controller's abort
 * signal, cancel aborts a running attempt.
 */
function makeFakeAuthorization() {
  const flows = new Map()
  const running = new Set()
  const error = (message, code) => Object.assign(new Error(message), { code })
  return {
    flows,
    running,
    registerFlow(flow) {
      if (flows.has(flow.key)) throw error(`flow for "${flow.key}" is already registered`, 'DUPLICATE_FLOW')
      flows.set(flow.key, flow)
      return () => { if (flows.get(flow.key) === flow) flows.delete(flow.key) }
    },
    async begin({ key, signal }) {
      const flow = flows.get(key)
      if (flow === undefined) throw error(`no flow for "${key}"`, 'NO_FLOW')
      if (running.has(key)) throw error(`an attempt for "${key}" is already running`, 'ALREADY_IN_FLIGHT')
      running.add(key)
      // The fake keeps the attempt parked until the bridge withdraws it, so
      // the running phase stays observable without driving real pi-ai I/O.
      const withdrawn = new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve('withdrawn'), { once: true })
      })
      try {
        const status = (await withdrawn) === 'withdrawn' ? 'cancelled' : 'authorized'
        return { status }
      } finally {
        running.delete(key)
      }
    },
    cancel(key) { running.get(key)?.abort?.() },
  }
}

/** A minimal context satisfying the plugin's mount needs. */
function makeApplyCtx({ authorization = true } = {}) {
  const listeners = []
  const effects = []
  const provided = []
  return {
    listeners,
    effects,
    provided,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    credentials: makeCredentialStore(),
    ...(authorization ? { authorization: authorization === true ? makeFakeAuthorization() : authorization } : {}),
    reflect: { provide(key, value) { provided.push([key, value]) } },
    on(event, cb) { listeners.push([event, cb]); return () => {} },
    effect(fn) { effects.push(fn()); return () => {} },
  }
}

test('apply mounts the credential plane, routing and the settings bridge', () => {
  assert.equal(name, 'chatgpt-codex-rotation')
  assert.deepEqual(inject, ['credentials', 'authorization'])
  const ctx = makeApplyCtx()
  apply(ctx, {})
  // Engine propagation listener + three router listeners (prepend):
  // agent/request plus both reactive names (0.3 request-error, 0.4 request-finish).
  assert.equal(ctx.listeners.length, 4)
  assert.deepEqual(
    ctx.listeners.map(([event]) => event).sort(),
    ['agent/request', 'agent/request-error', 'agent/request-finish', 'credentials/record-updated'],
  )
  assert.deepEqual(ctx.provided.map(([key]) => key), [BRIDGE_REMOTE_NS])
})

test('apply with the authorization seam: beginAccountLogin starts a running attempt', async () => {
  const ctx = makeApplyCtx()
  apply(ctx, {})
  const gateway = ctx.provided[0][1]
  const started = await gateway.beginAccountLogin({ slug: 'hostacct' })
  assert.equal(started.slug, 'hostacct')
  assert.equal(started.phase, 'running')
  // The flow is registered on the seam under the account's record key.
  const flow = ctx.authorization.flows.get(accountRecordKey('hostacct'))
  assert.ok(flow !== undefined, 'the login flow was registered on the authorization seam')
  // The attempt is pollable through the gateway while it runs.
  const view = await gateway.getAccountLoginState({ slug: 'hostacct' })
  assert.equal(view.phase, 'running')
  // Withdrawal cancels the parked attempt without breaking the mount.
  const cancelled = await gateway.cancelAccountLogin({ slug: 'hostacct' })
  assert.equal(cancelled.phase, 'running', 'cancel returns the view; the phase settles async')
  await new Promise(resolve => setImmediate(resolve))
  const settled = await gateway.getAccountLoginState({ slug: 'hostacct' })
  assert.equal(settled.phase, 'cancelled')
})

test('apply mounts without the authorization seam; login reports NO_AUTHORIZATION later', async () => {
  const ctx = makeApplyCtx({ authorization: false })
  apply(ctx, {})
  assert.deepEqual(ctx.provided.map(([key]) => key), [BRIDGE_REMOTE_NS])
  const gateway = ctx.provided[0][1]
  await assert.rejects(() => gateway.beginAccountLogin({}), (error) => {
    assert.equal(error.code, 'NO_AUTHORIZATION')
    return true
  })
})
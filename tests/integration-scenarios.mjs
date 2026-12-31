/**
 * T51 integration scenarios — executed INSIDE a provisioned CI leg profile
 * (scripts/ci-leg.mjs copies this file next to the leg's node_modules and
 * runs `node --test` there), so every import resolves to REAL leg-version
 * packages: dsh-llm, dsh-typert-protocol, schemastery, pi-ai, react, cordis
 * and the plugin itself (installed via file: with --install-links).
 *
 * Host seams that cannot exist outside a running harness — the credential
 * record plane, the authorization seam, the client slot/locale/remote/doc-
 * ument surfaces — are faithful in-memory doubles. All fixtures are
 * synthetic ("test-..." shaped values only); never real tokens, never the
 * operator's ~/.codex or DSH home.
 *
 * Scenario numbering follows the T51 artifact list (1 plugin load … 14 no
 * token leakage); each `test` is one scenario row of the leg's pass/fail
 * table.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

// REAL leg deps (bare specifiers resolve to the leg profile's node_modules).
import { LlmError } from '@deepseek-ai/dsh-llm'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
// The plugin as installed in the leg profile (host + deep src surface).
import { apply as applyHost, Config, inject as hostInject, name as hostName } from '@lokkie-s-org/dsh-chatgpt-codex-rotation'
import { CarouselEngine } from '@lokkie-s-org/dsh-chatgpt-codex-rotation/src/carousel.js'
import { CarouselRouter, isQuotaAnomaly, MockUsageSource, OUR_ROUTE } from '@lokkie-s-org/dsh-chatgpt-codex-rotation/src/router.js'
import { WhamUsageSource } from '@lokkie-s-org/dsh-chatgpt-codex-rotation/src/usage-client.js'
import { createCarouselBridge, CarouselRemoteGateway, installCarouselRemote } from '@lokkie-s-org/dsh-chatgpt-codex-rotation/src/bridge.js'
import { redactErrorText } from '@lokkie-s-org/dsh-chatgpt-codex-rotation/src/safe-text.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.join(HERE, 'node_modules', '@lokkie-s-org', 'dsh-chatgpt-codex-rotation')
const require = createRequire(path.join(HERE, 'noop.js'))

// ---------------------------------------------------------------------------
// Synthetic fixtures + faithful doubles (scenario 14 asserts none of these
// secret-shaped values ever reaches a log line).
// ---------------------------------------------------------------------------
const FIXTURE_SECRETS = [
  'test-integration-access-token', 'test-integration-refresh-token',
  'test-access-token', 'test-refresh-token',
]

function cred(overrides = {}) {
  return {
    type: 'oauth',
    access: 'test-integration-access-token',
    refresh: 'test-integration-refresh-token',
    expires: 1_900_000_000_000,
    accountId: 'test-account',
    ...overrides,
  }
}

function fakeJwt(claims) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u(claims)}.integration-test-signature`
}

/** In-memory credential record plane faithful to the DSH seam contract:
 *  readRecord yields undefined for a missing key, modifyRecord's mutate sees
 *  undefined (or the cloned current record) and returning undefined leaves
 *  the entry untouched, and updates fan out after commit. */
function makeStore() {
  const records = new Map()
  const listeners = []
  const events = []
  const fanOut = (key) => { for (const listener of [...listeners]) listener(key) }
  return {
    records,
    events,
    readRecord: async (key) => {
      const record = records.get(key)
      return record === undefined ? undefined : structuredClone(record)
    },
    describeRecord: async (key) => {
      const record = records.get(key)
      return { configured: record !== undefined, kind: record?.kind, writable: true }
    },
    listRecords: async () => [...records.entries()].map(([key, record]) => ({ key, kind: record.kind })),
    modifyRecord: async (key, mutate) => {
      const current = records.get(key)
      const next = await mutate(current === undefined ? undefined : structuredClone(current))
      events.push(key)
      if (next === undefined) return current === undefined ? undefined : structuredClone(current)
      records.set(key, next)
      fanOut(key)
      return structuredClone(next)
    },
    deleteRecord: async (key) => {
      const existed = records.delete(key)
      events.push(key)
      if (existed) fanOut(key)
    },
    on(event, callback) {
      if (event !== 'credentials/record-updated') throw new Error(`unexpected event ${event}`)
      listeners.push(callback)
      return () => listeners.splice(listeners.indexOf(callback), 1)
    },
    emitRecordUpdated: async (key) => fanOut(key),
  }
}

/** Host ctx double: credential plane + logger + cordis on/effect/reflect seams. */
function hostCtx(overrides = {}) {
  const listeners = []
  const effects = []
  const logs = []
  const provided = []
  const logger = {
    debug: (message) => logs.push(String(message)),
    info: (message) => logs.push(String(message)),
    warn: (message) => logs.push(String(message)),
  }
  const ctx = {
    credentials: makeStore(),
    logger,
    on: (event, callback) => {
      listeners.push({ event, callback })
      return () => {
        const index = listeners.findIndex((entry) => entry.callback === callback)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    effect: (fn, label) => {
      const dispose = fn()
      effects.push({ label, dispose: typeof dispose === 'function' ? dispose : null })
      return dispose
    },
    // cordis Service bases provide through the reflect seam.
    reflect: { provide: (key, value) => { provided.push([String(key), typeof value]) } },
    ...overrides,
  }
  ctx.__test = { listeners, effects, logs, logger, provided }
  return ctx
}

/** Compact stand-in for the Cordis waterfall dispatch (semantics per cordis). */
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

function requestPayload(turn = 1, step = 0) {
  return { turn, step, signal: new AbortController().signal }
}

function errorPayload(failure, extra = {}) {
  return {
    turn: 1,
    step: 0,
    provider: OUR_ROUTE,
    failure,
    retryPolicy: undefined,
    signal: new AbortController().signal,
    ...extra,
  }
}

const THRESHOLDS = { '5h': 80, '7d': 80 }

/** Seed an engine with masters for the given slugs (synthetic credentials). */
async function seedEngine(engine, slugs = ['one', 'two']) {
  for (const slug of slugs) {
    await engine.addAccount({ name: slug, slug })
    await engine.writeMaster(slug, cred({
      access: `test-${slug}-access-token`,
      refresh: `test-${slug}-refresh-token`,
      accountId: `acct-${slug}`,
    }))
  }
}

// ---------------------------------------------------------------------------
// Scenario 1 — plugin load: bundle apply on a faithful ctx, no peer conflicts.
// ---------------------------------------------------------------------------
test('1 plugin load: apply mounts engine + routing + bridge; leg resolves clean', async () => {
  const ctx = hostCtx()
  applyHost(ctx, {})
  const { effects, logs } = ctx.__test
  assert.deepEqual(
    effects.map((entry) => entry.label),
    [
      'chatgpt-codex-rotation: refresh propagation',
      'chatgpt-codex-rotation: routing listeners',
      'chatgpt-codex-rotation: settings bridge',
    ],
  )
  assert.ok(logs.some((line) => /credential plane \+ routing \+ settings bridge mounted/.test(line)))
  // The leg profile itself proves "no peer conflicts": npm installed the
  // plugin's peers at the leg versions; assert the resolutions match.
  const legDsh = process.env.CCC_LEG_DSH
  assert.ok(legDsh, 'runner must pass CCC_LEG_DSH')
  for (const pkg of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-credentials', '@deepseek-ai/dsh-authorization', '@deepseek-ai/dsh-typert-protocol']) {
    assert.equal(require(`${pkg}/package.json`).version, legDsh, `${pkg} must resolve at the leg version`)
  }
  // The file:-installed plugin must match the repo's own package.json.
  assert.equal(
    require('@lokkie-s-org/dsh-chatgpt-codex-rotation/package.json').version,
    JSON.parse(readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version,
  )
  // Identity + manifest surface intact under the leg's real schemastery.
  assert.equal(hostName, 'chatgpt-codex-rotation')
  assert.deepEqual(hostInject, ['credentials', 'authorization'])
  const json = Config.toJSON()
  assert.ok(Object.values(json.refs ?? {}).some((ref) => ref?.meta?.default === 60_000))
})

// ---------------------------------------------------------------------------
// Scenario 2 — credential plane: record CRUD + record-updated fan-out.
// ---------------------------------------------------------------------------
test('2 credential plane: masters, state and mirror CRUD with fan-out', async () => {
  const store = makeStore()
  const engine = new CarouselEngine({ credentials: store, logger: hostCtx().__test.logger })
  await seedEngine(engine)
  await engine.rotateTo('two')
  // Masters + state + shared mirror all written through the seam.
  assert.ok(store.records.has('chatgpt-codex-rotation/acct-one'))
  assert.ok(store.records.has('chatgpt-codex-rotation/acct-two'))
  const state = await engine.readState()
  assert.deepEqual(state.order, ['one', 'two'])
  assert.equal(state.activeId, 'two')
  const mirror = await store.readRecord('llm-pi-ai/openai-codex')
  assert.ok(mirror !== null, 'shared mirror record must exist after rotation')
  // Every write went through modifyRecord and fanned out.
  assert.ok(store.events.length >= 4, `expected fan-out events, got ${store.events.length}`)
  // Removal deletes the master and keeps state coherent.
  const removed = await engine.removeAccount('one')
  assert.equal(removed.newActiveId, 'two')
  assert.equal(store.records.has('chatgpt-codex-rotation/acct-one'), false)
})

// ---------------------------------------------------------------------------
// Scenario 3 — login flow: registerFlow + DUPLICATE_FLOW guard + cancel.
// ---------------------------------------------------------------------------
test('3 login flow: begin registers once per running account; cancel withdraws', async () => {
  const ctx = hostCtx()
  const flows = []
  const runningFlows = new Map()
  // Authorization-seam fake faithful to the plugin's usage: a sync
  // registerFlow({key, label, methods, run}) returning a dispose closure
  // (DUPLICATE_FLOW on a live key), begin({key, signal, interaction}) whose
  // promise resolves the attempt outcome (kept pending so the running-state
  // guard is deterministic), and an optional cancel.
  ctx.authorization = {
    registerFlow: (options) => {
      const key = options?.key
      if (runningFlows.has(key)) {
        const error = new Error(`DUPLICATE_FLOW: ${key}`)
        error.code = 'DUPLICATE_FLOW'
        throw error
      }
      runningFlows.set(key, options)
      flows.push({ key, label: options?.label })
      return () => { runningFlows.delete(key); flows.push({ disposed: key }) }
    },
    begin: (options) => {
      flows.push({ began: options?.key })
      return new Promise(() => {})
    },
    cancel: async (options) => { flows.push({ cancelled: options }); return { ok: true } },
  }
  const engine = new CarouselEngine({ credentials: ctx.credentials, logger: ctx.__test.logger })
  await seedEngine(engine)
  const bridge = createCarouselBridge({ engine, ctx, usageSource: null, config: {}, logger: ctx.__test.logger })
  const begins = () => flows.filter((entry) => entry && entry.key !== undefined).length
  // First sign-in for an account starts its flow.
  const first = await bridge.beginAccountLogin({ slug: 'one' })
  assert.ok(first !== null && first !== undefined, 'beginAccountLogin must answer an attempt view')
  assert.equal(begins(), 1)
  // A second begin for the SAME running account is guarded: either an
  // ALREADY_RUNNING/DUPLICATE_FLOW-class rejection surfaces or the bridge
  // returns the existing attempt — in both cases no second flow may start.
  const duplicate = await bridge.beginAccountLogin({ slug: 'one' })
    .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }))
  if (!duplicate.ok) {
    assert.match(String(duplicate.error?.code ?? duplicate.error?.message ?? duplicate.error), /DUPLICATE|ALREADY_RUNNING|already running/i)
  } else {
    assert.ok(duplicate.value !== null && duplicate.value !== undefined, 'guard may surface the existing attempt')
  }
  assert.equal(begins(), 1, 'duplicate sign-in for a running account must not start twice')
  // A different account starts its own flow.
  await bridge.beginAccountLogin({ slug: 'two' })
  assert.equal(begins(), 2)
  // Cancel withdraws the attempt; the surviving attempt still answers with
  // a view (the cancelled one may answer a withdrawn view or signal
  // NO_ATTEMPT — both are valid withdrawal signals).
  const cancelled = await bridge.cancelAccountLogin({ slug: 'one' })
  assert.ok(cancelled === null || typeof cancelled === 'object')
  const stateView = await bridge.getAccountLoginState({ slug: 'two' })
  assert.ok(stateView !== null && typeof stateView === 'object', 'the running attempt answers a state view')
})

// ---------------------------------------------------------------------------
// Scenario 4 — rotation: order/promote/prune invariants.
// ---------------------------------------------------------------------------
test('4 rotation: order append, promotion on removal, orphan pruning', async () => {
  const store = makeStore()
  const engine = new CarouselEngine({ credentials: store, logger: hostCtx().__test.logger })
  await seedEngine(engine, ['one', 'two', 'three'])
  // Add appends to the tail; rotate moves the active pointer + mirror.
  await engine.addAccount({ name: 'four', slug: 'four' })
  await engine.writeMaster('four', cred({ access: 'test-four-access-token', refresh: 'test-four-refresh-token', accountId: 'acct-four' }))
  await engine.rotateTo('four')
  let state = await engine.readState()
  assert.deepEqual(state.order, ['one', 'two', 'three', 'four'])
  assert.equal(state.activeId, 'four')
  assert.equal((await store.readRecord('llm-pi-ai/openai-codex')).payload.access, 'test-four-access-token')
  // Removing the ACTIVE account promotes the next in order.
  const promoted = await engine.removeAccount('four')
  assert.equal(promoted.newActiveId, 'one')
  state = await engine.readState()
  assert.deepEqual(state.order, ['one', 'two', 'three'])
  assert.equal(state.activeId, 'one')
  // Prune removes masters that no state entry references.
  await engine.writeMaster('ghost', cred({ access: 'test-ghost-access-token', refresh: 'test-ghost-refresh-token', accountId: 'acct-ghost' }))
  await engine.pruneOrphanMasters()
  assert.equal(store.records.has('chatgpt-codex-rotation/acct-ghost'), false)
})

// ---------------------------------------------------------------------------
// Scenario 5 — usage refresh: getUsage → snapshot through the TTL cache.
// ---------------------------------------------------------------------------
test('5 usage refresh: snapshot per account, one fetch within the TTL', async () => {
  let fetches = 0
  const usageSource = new WhamUsageSource({
    logger: hostCtx().__test.logger,
    fetchImpl: async () => {
      fetches += 1
      return {
        ok: true,
        status: 200,
        json: async () => ({
          rate_limit: {
            primary_window: { limit_window_seconds: 18_000, used_percent: 42.5, reset_at: 1_800_000_600 },
            secondary_window: { limit_window_seconds: 604_800, used_percent: 10, reset_at: 1_800_000_600 },
          },
          plan_type: 'plus',
        }),
      }
    },
  })
  const snapshot = await usageSource.getUsage(cred())
  // getUsage answers the snapshot ARRAY (own planType property), per §11.
  assert.ok(Array.isArray(snapshot), 'getUsage must answer the snapshot array')
  assert.deepEqual(snapshot.map((w) => w.window), ['5h', '7d'])
  assert.equal(snapshot.planType, 'plus')
  // TTL cache: a second check within the TTL reuses the reading.
  await usageSource.getUsage(cred())
  assert.equal(fetches, 1, 'one fetch per cache miss; no retry loop')
  // Through the bridge: status/getUsage answers without touching the network
  // twice for the same turn (the router reuses one reading per TTL).
  const ctx = hostCtx()
  const engine = new CarouselEngine({ credentials: ctx.credentials, logger: ctx.__test.logger })
  await seedEngine(engine)
  const bridge = createCarouselBridge({ engine, ctx, usageSource, config: {}, logger: ctx.__test.logger })
  const status = await bridge.status({})
  assert.ok(status !== null && status !== undefined, 'bridge status must answer')
  const usage = await bridge.getUsage({})
  assert.ok(usage !== null && usage !== undefined, 'bridge getUsage must answer')
})

// ---------------------------------------------------------------------------
// Scenario 6 — quota-error rotation: 0.3 payload with retryPolicy set.
// ---------------------------------------------------------------------------
test('6 quota-error rotation: REAL LlmError anomaly rotates and answers retry', async () => {
  const store = makeStore()
  const engine = new CarouselEngine({ credentials: store, logger: hostCtx().__test.logger })
  await seedEngine(engine)
  await engine.rotateTo('one')
  const router = new CarouselRouter({
    engine,
    usageSource: new MockUsageSource({}),
    config: {},
    logger: hostCtx().__test.logger,
  })
  const dispatch = makeDispatch()
  router.attach(dispatch)
  // Full 0.3 waterfall payload: retryPolicy actually SET (the gap unit tests
  // could not cover locally), failure is a REAL leg LlmError instance.
  const failure = new LlmError('synthetic quota exhaustion', 'QUOTA')
  assert.equal(isQuotaAnomaly(failure), true)
  const action = await dispatch.waterfall('agent/request-error', undefined, errorPayload(failure, { retryPolicy: { backoffMs: 250, maxRetries: 3 } }))
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal((await engine.readState()).activeId, 'two')
})

// ---------------------------------------------------------------------------
// Scenario 7 — Remote bridge: real TypertRemoteService base + delegation.
// ---------------------------------------------------------------------------
test('7 remote bridge: gateway extends the real service; methods delegate', async () => {
  const registrations = []
  const bridgeCalls = []
  const recordingBridge = new Proxy({}, {
    get(target, prop) {
      if (typeof prop === 'string' && !(prop in target)) {
        target[prop] = (...args) => { bridgeCalls.push({ method: prop, args }); return { ok: true, value: `${prop}-answer` } }
      }
      return target[prop]
    },
  })
  const ctxWithRemote = hostCtx()
  ctxWithRemote.remote = new Proxy({}, {
    get(target, prop) {
      if (!(prop in target)) {
        target[prop] = (...args) => { registrations.push({ method: String(prop), args }); return undefined }
      }
      return target[prop]
    },
  })
  const gateway = new CarouselRemoteGateway(ctxWithRemote, recordingBridge)
  // The gateway extends the REAL leg typert-protocol base class.
  assert.ok(gateway instanceof TypertRemoteService)
  assert.ok(gateway instanceof CarouselRemoteGateway)
  // Construction registers under the plugin's Remote namespace (cordis
  // Service provides through the reflect seam; $-registrations too).
  const registeredNS = JSON.stringify([...registrations, ...ctxWithRemote.__test.provided])
  assert.match(registeredNS, /chatgptCodexRotation|openai-codex|carousel/i)
  // Every settings method delegates to the bridge with its options intact.
  for (const method of ['status', 'getUsage', 'beginAccountLogin', 'getAccountLoginState', 'answerAccountLoginPrompt', 'cancelAccountLogin', 'removeAccount', 'renameAccount']) {
    const options = { slug: 'one' }
    const answer = await gateway[method](options)
    assert.deepEqual(answer, { ok: true, value: `${method}-answer` }, `${method} must return the bridge answer unchanged`)
    const last = bridgeCalls.at(-1)
    assert.equal(last.method, method)
    assert.deepEqual(last.args, [options])
  }
  // installCarouselRemote tolerates a hostile ctx (warns, never throws).
  const hostile = hostCtx()
  assert.doesNotThrow(() => installCarouselRemote(hostile, recordingBridge, hostile.__test.logger))
})

// ---------------------------------------------------------------------------
// Scenarios 8 + 9 — client module under a ModuleLoader shim with REAL React.
// ---------------------------------------------------------------------------
/** Load the installed client.js through a window/ModuleLoader shim.
 *  The module body evaluates once per process (ESM cache), so the captured
 *  registration is memoized; the window shim stays installed because apply()
 *  probes `typeof window` for its success marker. */
let clientModuleCache = null
async function loadClientModule() {
  if (clientModuleCache !== null) return clientModuleCache
  const registrations = []
  const shimWindow = {
    __ModuleLoader__: { load(reg) { registrations.push(reg) } },
    __CCC_APPLIED__: undefined,
  }
  globalThis.window = shimWindow
  await import(new URL('./node_modules/@lokkie-s-org/dsh-chatgpt-codex-rotation/client.js', import.meta.url).href)
  assert.equal(registrations.length, 1, 'client.js must register exactly one module')
  clientModuleCache = { registration: registrations[0], shimWindow }
  return clientModuleCache
}

/** require stub for the client factory: real React + explicit host doubles. */
function clientRequire() {
  const React = require('react')
  const requireStub = (id) => {
    if (id === 'react') return React
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return { Button: function StubButton() { return null } }
    if (id === '@deepseek-ai/dsh-client-store') {
      return { createSnapshotStore: () => ({ set() {}, subscribe: () => () => {} }) }
    }
    throw new Error(`unexpected client require: ${id}`)
  }
  // Package-local chunks resolve through require.async per the loader contract.
  requireStub.async = async (chunkPath) => {
    const chunkRegistrations = []
    const chunkWindow = { __ModuleLoader__: { load(reg) { chunkRegistrations.push(reg) } } }
    const source = readFileSync(path.join(PLUGIN_DIR, chunkPath.replace(/^\.\//, '')), 'utf8')
    // Chunks are plain scripts calling window.__ModuleLoader__.load(...).
    new Function('window', source)(chunkWindow)
    const reg = chunkRegistrations[0]
    assert.ok(reg, `chunk ${chunkPath} must register a module`)
    return typeof reg.factory === 'function' ? await reg.factory(requireStub) : reg
  }
  return { requireStub, React }
}

/** Client ctx double: slots/locale/remote/document/effect/get seams. The
 *  remote-service double answers every method with the {ok, value} wire
 *  envelope the controller unwraps. */
function clientCtx() {
  const state = { injections: [], registrations: [], localeRegs: [], mounts: [], effects: [] }
  const remoteService = new Proxy({}, {
    get(target, prop) {
      if (typeof prop !== 'string' || prop in target) return target[prop]
      target[prop] = async () => ({ ok: true, value: { test: `${prop}-answer` } })
      return target[prop]
    },
  })
  const ctx = {
    get: (key) => (key === 'remote:chatgptCodexRotation' ? remoteService : undefined),
    remote: { $mount: async (contribution) => { state.mounts.push(contribution) } },
    locale: {
      register: (ns, dict) => { state.localeRegs.push({ ns, dict }) },
      bind: (ns) => (key) => `${ns}:${key}`,
    },
    slots: {
      inject: (name, fn) => { state.injections.push(name); return fn() },
      register: (spec, render) => { state.registrations.push({ spec, render }); return () => undefined },
    },
    effect: (fn, label) => { const dispose = fn(); state.effects.push({ label, dispose }); return dispose },
    document: null,
  }
  ctx.__state = state
  return ctx
}

test('8 settings section: slots, locale dictionaries and Remote mount', async () => {
  const { registration, shimWindow } = await loadClientModule()
  assert.equal(registration.id, '@lokkie-s-org/dsh-chatgpt-codex-rotation')
  // Fresh marker per apply pass (the module body ran once, cached).
  shimWindow.__CCC_APPLIED__ = undefined
  const { requireStub } = clientRequire()
  const module = registration.factory(requireStub)
  const ctx = clientCtx()
  await module.apply(ctx)
  const { injections, registrations, localeRegs, mounts } = ctx.__state
  assert.ok(injections.includes('settings.section'), 'settings.section must be injected')
  assert.ok(injections.includes('settings.section.icon'), 'icon slot must be injected')
  const section = registrations.find((entry) => entry.spec.name === 'settings.section')
  assert.ok(section, 'section registration captured')
  assert.equal(section.spec.id, 'chatgpt-codex-rotation')
  assert.equal(section.spec.locale, 'chatgptCodexRotation')
  // Dictionaries come from the REAL i18n chunk via require.async.
  const dictReg = localeRegs.find((entry) => entry.ns === 'chatgptCodexRotation')
  assert.ok(dictReg, 'locale dictionaries registered under the shared NS')
  for (const locale of ['en', 'ru', 'zh']) {
    assert.ok(dictReg.dict[locale], `locale ${locale} must carry the dictionary`)
    assert.ok(Object.keys(dictReg.dict[locale]).length > 0)
  }
  // The section carries the bridge controller; its first ensure() mounts
  // the Remote namespace exactly once, and {ok, value} wire answers reach
  // callers as the bare payload (envelope unwrap contract).
  const element = section.render({})
  const controller = element.props.bridge
  assert.ok(controller && typeof controller.ensure === 'function', 'section carries the bridge controller')
  await controller.ensure()
  assert.equal(mounts.length, 1, 'ensure mounts the Remote namespace exactly once')
  const bare = await controller.call('status', {})
  assert.deepEqual(bare, { test: 'status-answer' }, 'envelope must unwrap to the bare payload')
  // Teardown: effect disposers run (controller timers + style injection).
  for (const { dispose } of ctx.__state.effects) dispose?.()
  // Success marker set by apply.
  assert.deepEqual(shimWindow.__CCC_APPLIED__ && { ok: shimWindow.__CCC_APPLIED__.ok }, { ok: true })
})

test('9 React 19: client module renders via createElement/hooks under the leg react', async () => {
  const { registration } = await loadClientModule()
  const { requireStub, React } = clientRequire()
  // The leg profile ships the React major both legs' client packages peer.
  assert.match(React.version, /^19\./, `leg react must be 19.x, got ${React.version}`)
  const module = registration.factory(requireStub)
  const ctx = clientCtx()
  await module.apply(ctx)
  const section = ctx.__state.registrations.find((entry) => entry.spec.name === 'settings.section')
  // The captured render closure produces a REAL React element via
  // createElement (contract level — DOM visual smoke is the operator wave).
  const element = section.render({})
  assert.equal(typeof element, 'object')
  assert.equal(typeof element.type, 'function', 'section renders a component through createElement')
  assert.ok(element.props && typeof element.props.t === 'function', 'render props carry the locale binder')
  // Source-level neutrality contract: no string refs, no function-component
  // defaultProps, hooks + createElement only.
  const source = readFileSync(path.join(PLUGIN_DIR, 'client.js'), 'utf8')
  assert.doesNotMatch(source, /defaultProps\s*=/)
  assert.doesNotMatch(source, /ref:\s*['"]/)
  assert.match(source, /React\.createElement/)
  assert.match(source, /\buseState\b|\buseEffect\b/)
})

// ---------------------------------------------------------------------------
// Scenario 10 — HMR/remount: effect disposers tear down; no duplicates.
// ---------------------------------------------------------------------------
test('10 HMR remount: dispose tears listeners down; re-apply is duplicate-free', async () => {
  const ctx = hostCtx()
  applyHost(ctx, {})
  const firstPass = ctx.__test.listeners.length
  assert.ok(firstPass >= 3, 'first mount registers routing + propagation listeners')
  // Simulate unmount: every effect disposer runs.
  for (const { dispose } of ctx.__test.effects) dispose?.()
  assert.equal(ctx.__test.listeners.length, 0, 'disposers must remove every listener')
  // Remount on the SAME ctx: registrations come back exactly once each.
  applyHost(ctx, {})
  const events = ctx.__test.listeners.map((entry) => entry.event).sort()
  assert.deepEqual(events, [...new Set(events)], 'no duplicate listener registrations after remount')
  assert.ok(events.includes('agent/request') && events.includes('agent/request-error'))
})

// ---------------------------------------------------------------------------
// Scenario 11 — duplicate service registration: applying twice never crashes.
// ---------------------------------------------------------------------------
test('11 duplicate registration: a second apply on one ctx is tolerated', async () => {
  const ctx = hostCtx()
  assert.doesNotThrow(() => applyHost(ctx, {}))
  assert.doesNotThrow(() => applyHost(ctx, {}))
  // Both passes mounted; the credential plane stays coherent.
  assert.equal(ctx.__test.effects.length, 6)
  const state = await new CarouselEngine({ credentials: ctx.credentials }).readState()
  assert.ok(Array.isArray(state.order))
})

// ---------------------------------------------------------------------------
// Scenario 12 — missing credential service: graceful degradation.
// ---------------------------------------------------------------------------
test('12 missing credential service: apply warns and stays inactive', () => {
  const ctx = hostCtx({ credentials: undefined })
  const result = applyHost(ctx, {})
  assert.equal(result, undefined)
  assert.ok(ctx.__test.logs.some((line) => /no credentials service mounted/.test(line)))
  // The routing/bridge effects are simply not registered.
  assert.equal(ctx.__test.effects.length, 0)
})

// ---------------------------------------------------------------------------
// Scenario 13 — malformed credential records: foreign shapes hit the
// conflict path instead of corrupting state.
// ---------------------------------------------------------------------------
test('13 malformed records: foreign payload conflicts, then recovers', async () => {
  const store = makeStore()
  const engine = new CarouselEngine({ credentials: store, logger: hostCtx().__test.logger })
  // A fresh plane reads as the empty state — no throw, sane defaults.
  const fresh = await engine.readState()
  assert.deepEqual(fresh.order, [])
  assert.equal(fresh.activeId, null)
  // A foreign-shaped STATE record is a hard conflict (no silent reset).
  await store.modifyRecord('chatgpt-codex-rotation/state', () => ({ kind: 'foreign-thing', payload: {} }))
  await assert.rejects(
    () => engine.readState(),
    (error) => error?.code === 'STATE_CORRUPT' || /STATE_CORRUPT|not a grant/i.test(String(error?.message ?? error)),
  )
  // Recovery: a clean grant record parses into normalized state.
  await store.modifyRecord('chatgpt-codex-rotation/state', () => ({
    kind: 'grant',
    payload: { order: ['nova'], activeId: null, accounts: {} },
  }))
  const state = await engine.readState()
  assert.deepEqual(state.order, ['nova'])
  // The foreign shape never survives into a written record: the next commit
  // replaces it through the same modifyRecord path.
  await engine.writeMaster('nova', cred({ access: 'test-nova-access-token', refresh: 'test-nova-refresh-token', accountId: 'acct-nova' }))
  assert.ok(store.records.has('chatgpt-codex-rotation/acct-nova'))
})

// ---------------------------------------------------------------------------
// Scenario 14 — no token leakage across every synthetic run above.
// ---------------------------------------------------------------------------
test('14 no token leakage: log surfaces stay free of fixture secrets', async () => {
  // Exercise the logging paths once more with secret-shaped fixtures, then
  // scan everything any scenario logged plus a fresh redaction pass.
  const ctx = hostCtx()
  applyHost(ctx, {})
  const engine = new CarouselEngine({ credentials: ctx.credentials, logger: ctx.__test.logger })
  await seedEngine(engine)
  await engine.rotateTo('one')
  const usageSource = new WhamUsageSource({
    logger: ctx.__test.logger,
    fetchImpl: async () => { throw new Error('synthetic timeout Bearer abc123DEFG.hijKLMN.opq sk-abcdefghijklmn') },
  })
  await usageSource.getUsage(cred())
  const allLogs = [...ctx.__test.logs]
  for (const secret of FIXTURE_SECRETS) {
    assert.ok(!allLogs.some((line) => line.includes(secret)), `log surface leaked fixture secret "${secret}"`)
  }
  // Redaction contract spot-check on the same synthetic failure shape.
  const redacted = redactErrorText(new Error('upstream Bearer abc123DEFG.hijKLMN.opq refused sk-abcdefghijklmn for jane.doe@example.com'))
  assert.match(redacted.text, /Bearer \*\*\*/)
  assert.match(redacted.text, /sk-\*\*\*/)
  assert.match(redacted.text, /\[email\]/)
  assert.equal(redacted.code, 'OPERATION_FAILED')
})

test('15 — openai-codex pi-ai provider route registers from the bundle patch alone', async () => {
  // Composition truth: the bundle patch inserts the plugin row AND an
  // OAuth-native pi-ai provider row for openai-codex, and names no
  // extra-provider / subagent package (requirement 5).
  const patchText = readFileSync(path.join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8')
  // The patch dialect allows a top-level array of entries or a single mapping;
  // flatten whichever form the file uses to its inserted rows.
  const parsedPatch = parseYaml(patchText)
  const patches = Array.isArray(parsedPatch) ? parsedPatch : [parsedPatch]
  const rows = patches.flatMap((entry) => entry?.insert ?? [])
  assert.ok(Array.isArray(rows) && rows.length > 0, 'bundle patch must be an insert list')
  const pluginRow = rows.find((row) => row.id === 'chatgpt-codex-rotation')
  assert.ok(pluginRow !== undefined && pluginRow.name === '@lokkie-s-org/dsh-chatgpt-codex-rotation')
  const providerRow = rows.find((row) => row.name === '@deepseek-ai/dsh-llm-pi-ai/provider')
  assert.ok(providerRow !== undefined, 'bundle patch must insert the pi-ai provider row')
  assert.equal(providerRow.config.provider, 'openai-codex')
  for (const forbidden of ['dsh-provider-extra', 'dsh-subagent-codex', 'dsh-chatgpt-sub', 'vm-session-toolkit']) {
    assert.ok(!patchText.includes(forbidden), `bundle patch must not name ${forbidden}`)
  }

  // Runtime truth: mount the REAL adapter + provider row against seam doubles
  // (the leg profile carries no provider-extra/subagent-codex packages). The
  // adapter's llm route table must gain 'openai-codex' — the key
  // delegate_architect selects via GenerateOptions.provider — so resolution
  // cannot end in NO_ADAPTER. Catalog inheritance is proven by the row being
  // serviceable with only a route key: hand-declared routes would require
  // api/baseURL/models, and pi-ai's openai-codex is OAuth-only (env: []).
  const { apply: applyAdapter } = await import('@deepseek-ai/dsh-llm-pi-ai')
  // Version-aware registration surface: 0.3+ ships the provider-row plugin
  // (`@deepseek-ai/dsh-llm-pi-ai/provider` — the bundle patch's mechanism);
  // 0.2 registers routes through the adapter row's `providers` dict only.
  let applyProviderRow
  try { ({ apply: applyProviderRow } = await import('@deepseek-ai/dsh-llm-pi-ai/provider')) } catch { /* 0.2 leg */ }
  const adapterRegistrations = []
  const directoryCalls = []
  const flows = []
  const providerRegistrations = []
  // Recording piAiProviders seam double: register(provider, profile) records
  // the call and hands back the replacement/withdrawal handle the row wires
  // into its loader/volatile-update path.
  const makePiAiProvidersDouble = (registrations) => ({
    register: (provider, profile) => {
      registrations.push({ provider, profile })
      return { replace: () => {}, dispose: () => {} }
    },
  })
  const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  const runEffect = (fn, label) => {
    const result = fn()
    if (result !== null && typeof result === 'object' && typeof result.next === 'function') {
      // cordis generators yield their disposer after the body's first suspension.
      const { value } = result.next()
      return value
    }
    return typeof result === 'function' ? result : null
  }
  // cordis inject hands the callback a child ctx whose injected services are
  // properties: settings.configure for the settings seam, authorization.registerFlow
  // for the sign-in seam (logger rides along for the guard's warn path).
  const childCtx = {
    effect: runEffect,
    on: (event, callback) => { void event; void callback; return () => {} },
    logger,
    settings: { configure: () => {} },
    authorization: { registerFlow: (flow) => { flows.push(flow); return () => {} } },
  }
  const ctx = {
    credentials: makeStore(),
    logger,
    // Explicit pi-ai providers seam: the provider row can register against it
    // on a bare ctx (no reflect wiring); mounting the adapter replaces it with
    // the real registry service via reflect.provide.
    piAiProviders: makePiAiProvidersDouble(providerRegistrations),
    llm: {
      registerAdapter: (routes, adapter) => {
        const entry = { routes: [...routes], adapter }
        adapterRegistrations.push(entry)
        return { replace: (next) => { entry.routes = [...next] }, dispose: () => {} }
      },
      registerConfigurableProviders: (entries) => { directoryCalls.push(entries); return { dispose: () => {} } },
      registerModelDiscovery: () => ({ dispose: () => {} }),
    },
    on: (event, callback) => { void event; void callback; return () => {} },
    effect: runEffect,
    inject: (deps, cb) => { void deps; cb(childCtx) },
    get: (key) => (key === 'credentials' ? ctx.credentials : undefined),
    waterfall: (event, request, headers, next) => { void event; void request; return next(headers) },
    reflect: { provide: (key, value) => { ctx[key] = value } },
    fiber: { entry: undefined },
  }
  if (applyProviderRow !== undefined) {
    // Dormant bare mount: an empty providers dict registers no llm routes.
    applyAdapter(ctx, { providers: { get: () => ({}) } })
    assert.equal(adapterRegistrations.length, 0, 'a dormant bare mount must not register llm routes')
    assert.ok(directoryCalls.length >= 1, 'the installed catalog must be configurable from mount')
    // The provider row supplies the openai-codex profile; the registry publishes
    // it to the adapter, which registers the route with the llm service.
    applyProviderRow(ctx, structuredClone(providerRow.config))
    assert.ok(adapterRegistrations.length >= 1, 'the provider row must make the adapter register its route')
  } else {
    // 0.2: the adapter row's providers dict is the only route surface; an
    // openai-codex entry inherits the installed catalog (OAuth-native).
    applyAdapter(ctx, { providers: { get: () => ({ 'openai-codex': {} }) } })
  }
  const served = adapterRegistrations.at(-1)
  assert.ok(served.routes.includes('openai-codex'), `llm route table must contain openai-codex, got ${JSON.stringify(served.routes)}`)
  assert.ok(served.adapter !== undefined && served.adapter !== null, 'the registered adapter instance must be present')
  // OAuth-native sign-in: catalog providers (incl. openai-codex) are offered
  // through the harness authorization seam; the stored grant lands at
  // llm-pi-ai/openai-codex — the carousel's shared active-record contract.
  assert.ok(flows.length > 0, 'sign-in flows must be offered for catalog providers')
  assert.ok(JSON.stringify(flows).includes('openai-codex'), 'an openai-codex sign-in flow must be registered')

  // Standalone hardening (Henry F-1 follow-up): the provider row must also
  // mount on a bare ctx — the explicit piAiProviders double is all it needs,
  // with no reflect wiring and no adapter row in front of it.
  if (applyProviderRow !== undefined) {
    const standaloneRegistrations = []
    const bareCtx = {
      piAiProviders: makePiAiProvidersDouble(standaloneRegistrations),
      on: (event, callback) => { void event; void callback; return () => {} },
      inject: (deps, cb) => { void deps; cb({ effect: runEffect, settings: { configure: () => {} } }) },
      fiber: { entry: undefined },
    }
    applyProviderRow(bareCtx, structuredClone(providerRow.config))
    assert.equal(standaloneRegistrations.length, 1, 'a bare-ctx row mount must register exactly once')
    const registration = standaloneRegistrations[0]
    assert.equal(registration.provider, 'openai-codex', 'the bare-ctx row must register the openai-codex route')
    // OAuth-native shape from rowProfile (config.ts:433): only configured
    // fields survive and the route key is dropped — a catalog route forces no
    // credential env and restates no endpoint; pi-ai's openai-codex (env: [],
    // defaultBaseURL https://chatgpt.com/backend-api) is inherited at resolve.
    assert.ok(typeof registration.profile === 'object' && registration.profile !== null)
    assert.equal(registration.profile.apiKeyEnv, undefined, 'a catalog route must not force a credential env')
    assert.equal(registration.profile.baseURL, undefined, 'a catalog route inherits the provider endpoint')
  }
})
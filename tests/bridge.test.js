/**
 * Bridge tests (host half): the status snapshot shape and its wire-safety
 * invariant (no token value ever leaves), the D18 sign-in relay end to end
 * (parked prompts answered by the client, notices, cancellation), account
 * management validation (names, thresholds 1-100, order permutations), the
 * confirmed auth.json import path with a secret-free preview, usage reads
 * with the knob gate and forceRefresh cache clearing, and the Remote gateway
 * marker/installation shape. All credentials synthetic; no real network.
 */
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { test } from 'node:test'
import { CarouselEngine } from '../src/carousel.js'
import { accountRecordKey, ACTIVE_RECORD } from '../src/keys.js'
import { cred, fakeJwt, makeCredentialStore } from './support.mjs'
import {
  BRIDGE_METHODS,
  BRIDGE_REMOTE_NS,
  CarouselRemoteGateway,
  createCarouselBridge,
  installCarouselRemote,
} from '../src/bridge.js'

/** Poll `probe` until it returns a truthy value (or the budget runs out). */
async function waitFor(probe, { timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error('waitFor: budget exhausted')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/**
 * A stand-in for the host authorization seam with the semantics the bridge
 * relies on: registerFlow DUPLICATE_FLOW, one attempt per key with a
 * withdraw race, cancel() aborting the running controller.
 */
function makeFakeAuthorization() {
  const flows = new Map()
  const running = new Map()
  const error = (message, code) => Object.assign(new Error(message), { code })
  return {
    registerFlow(flow) {
      if (flows.has(flow.key)) throw error(`flow for "${flow.key}" is already registered`, 'DUPLICATE_FLOW')
      flows.set(flow.key, flow)
      return () => { if (flows.get(flow.key) === flow) flows.delete(flow.key) }
    },
    async begin({ key, signal, interaction }) {
      const flow = flows.get(key)
      if (flow === undefined) throw error(`no flow for "${key}"`, 'NO_FLOW')
      if (running.has(key)) throw error(`an attempt for "${key}" is already running`, 'ALREADY_IN_FLIGHT')
      const controller = new AbortController()
      const onSignalAbort = () => controller.abort()
      signal.addEventListener('abort', onSignalAbort, { once: true })
      running.set(key, controller)
      // A withdrawn attempt settles as cancelled without waiting for the run;
      // an orphaned run's late rejection is swallowed, like the real seam.
      const withdrawn = new Promise((resolve) => {
        controller.signal.addEventListener('abort', () => resolve('withdrawn'), { once: true })
      })
      const run = flow.run({
        method: 'oauth',
        signal: controller.signal,
        notify: (notice) => interaction.notify(notice),
        prompt: (prompt) => interaction.prompt(prompt),
        commit: async () => {},
      })
      run.catch(() => {})
      try {
        const outcome = await Promise.race([
          run.then(() => 'ran'),
          withdrawn,
        ])
        return outcome === 'ran' && !signal.aborted ? { status: 'authorized' } : { status: 'cancelled' }
      } catch (failure) {
        if (signal.aborted) return { status: 'cancelled' }
        throw failure
      } finally {
        running.delete(key)
        signal.removeEventListener('abort', onSignalAbort)
      }
    },
    cancel(key) { running.get(key)?.abort() },
  }
}

/** A fake pi-ai Models factory: name-free, prompts select, persists a cred. */
function fakeModelsFactory(credential = cred({ access: 'test-bridge-access', refresh: 'test-bridge-refresh' })) {
  return (injectedStore) => ({
    async login(providerId, type, interaction) {
      assert.equal(providerId, 'openai-codex')
      assert.equal(type, 'oauth')
      const method = await interaction.prompt({
        type: 'select',
        message: 'Select OpenAI Codex login method:',
        options: [{ id: 'browser', label: 'Browser login (default)' }, { id: 'device_code', label: 'Device code login (headless)' }],
      })
      assert.equal(method, 'device_code')
      interaction.notify({ type: 'device_code', userCode: 'TEST-CODE', verificationUri: 'https://auth.example.test/codex/device' })
      // Persist through the injected account credential store, like pi-ai does.
      await injectedStore.modify(providerId, async () => credential)
      return credential
    },
  })
}

/** Engine + fake seam + bridge over a fresh store. */
function setup(options = {}) {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  const authorization = options.authorization ?? makeFakeAuthorization()
  const usageSource = options.usageSource ?? null
  const ctx = { authorization, ...options.extraCtx }
  const bridge = createCarouselBridge({
    engine, ctx, usageSource,
    config: options.config ?? {},
    ...(options.modelsFactory === undefined ? {} : { modelsFactory: options.modelsFactory }),
  })
  return { store, engine, authorization, bridge }
}

/** Write a synthetic Codex auth document to a temp file. */
async function writeAuthFile(overrides = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'carousel-bridge-'))
  const doc = {
    OPENAI_API_KEY: null,
    tokens: {
      access_token: overrides.access ?? fakeJwt({ sub: 'user-test', exp: Math.floor(Date.now() / 1000) + 3600 }),
      refresh_token: 'test-bridge-refresh-token',
      account_id: overrides.accountId ?? 'acct-bridge-test',
      id_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 7200, 'https://api.openai.com/profile': { email: 'ops@example.test' } }),
    },
  }
  const filePath = path.join(dir, 'auth.json')
  await writeFile(filePath, JSON.stringify(doc))
  return { filePath, doc }
}

// ---------------------------------------------------------------------------
// status snapshot and wire safety
// ---------------------------------------------------------------------------

test('status reports order, metadata, expiry, attempts and knobs — without token values', async () => {
  const { store, engine, bridge } = setup()
  await engine.addAccount({ name: 'Work', plan: 'plus', slug: 'workacct' })
  await engine.writeMaster('workacct', cred({ access: 'test-status-access', refresh: 'test-status-refresh', expires: 1900000000 }))
  const view = await bridge.status()
  assert.deepEqual(view.order, ['workacct'])
  assert.deepEqual(view.accounts.workacct, {
    name: 'Work', plan: 'plus', thresholds: null, expires: 1900000000, hasCredential: true,
    accountId: 'test-account', // the cred() default identifier
  })
  assert.equal(view.activeId, null)
  assert.equal(view.degraded, false)
  assert.deepEqual(view.attempts, [])
  assert.deepEqual(view.knobs, { usageSourceEnabled: true, usageTtlMs: 60_000, degradedAfterFailures: 3 })
  // The wire-safety invariant: no credential value anywhere in the payload.
  const serialized = JSON.stringify(view) + JSON.stringify(store.snapshot ? store.snapshot() : {})
  assert.ok(!serialized.includes('test-status-access'))
  assert.ok(!serialized.includes('test-status-refresh'))
  const statusJson = JSON.stringify(view)
  assert.ok(!statusJson.includes('test-status-access') && !statusJson.includes('test-status-refresh'))
})

test('status reports a missing master as hasCredential false', async () => {
  const { engine, bridge } = setup()
  await engine.addAccount({ name: 'Fresh', slug: 'freshacct' })
  const view = await bridge.status()
  assert.deepEqual(view.accounts.freshacct, { name: 'Fresh', plan: null, thresholds: null, expires: null, hasCredential: false, accountId: null })
})

test('status exposes the master accountId per slug for duplicate visibility', async () => {
  const { engine, bridge } = setup()
  await engine.addAccount({ name: 'Distinct', slug: 'distinctacct' })
  await engine.writeMaster('distinctacct', cred({ access: 'test-id-access', refresh: 'test-id-refresh', accountId: 'abcdef0123456789' }))
  const view = await bridge.status()
  assert.equal(view.accounts.distinctacct.accountId, 'abcdef0123456789')
  // Wire safety still holds around the identifier: no token value leaked.
  const statusJson = JSON.stringify(view)
  assert.ok(!statusJson.includes('test-id-access') && !statusJson.includes('test-id-refresh'))
})

test('status prunes orphan acct-* masters as read maintenance and reports the count', async () => {
  const { store, engine, bridge } = setup()
  await engine.addAccount({ name: 'Live', slug: 'liveacct' })
  await engine.writeMaster('liveacct', cred())
  // A leftover master from a broken replacement: present on the credential
  // plane but absent from the carousel state.
  await store.modifyRecord(accountRecordKey('orphaned'), async () => ({ kind: 'grant', payload: cred({ access: 'test-orphan-access' }) }))
  const view = await bridge.status()
  assert.equal(view.prunedCount, 1)
  assert.equal(store.records.has(accountRecordKey('orphaned')), false)
  // The live account and the shared mirror survive the sweep.
  assert.equal(store.records.has(accountRecordKey('liveacct')), true)
  // Idempotent: a second read with unchanged state prunes nothing more.
  const again = await bridge.status()
  assert.equal(again.prunedCount, 0)
  assert.equal(view.prunedCount, 1) // the first view is not mutated retroactively
})

test('pruneOrphanMasters remote method returns { pruned } on demand', async () => {
  const { store, engine, bridge } = setup()
  await engine.addAccount({ name: 'Solo', slug: 'soloacct' })
  await engine.writeMaster('soloacct', cred())
  await store.modifyRecord(accountRecordKey('ghost1'), async () => ({ kind: 'grant', payload: cred() }))
  await store.modifyRecord(accountRecordKey('ghost2'), async () => ({ kind: 'grant', payload: cred() }))
  assert.deepEqual(await bridge.pruneOrphanMasters(), { pruned: 2 })
  assert.equal(store.records.has(accountRecordKey('soloacct')), true)
  // And again with unchanged state: nothing left to prune.
  assert.deepEqual(await bridge.pruneOrphanMasters(), { pruned: 0 })
})

// ---------------------------------------------------------------------------
// D18 sign-in relay
// ---------------------------------------------------------------------------

test('beginAccountLogin relays the name prompt, method select and device-code notice to completion', async () => {
  const { store, engine, bridge } = setup({ modelsFactory: fakeModelsFactory() })
  const started = await bridge.beginAccountLogin({})
  const slug = started.slug
  assert.match(slug, /^[a-z][a-z0-9-]*$/)
  assert.equal(started.phase, 'running')

  // The flow's first question (display name) parks for the client.
  const asked = await waitFor(async () => {
    const view = await bridge.getAccountLoginState({ slug })
    return view.pendingPrompt?.kind === 'text' ? view : null
  })
  assert.match(asked.pendingPrompt.message, /name/i)
  await bridge.answerAccountLoginPrompt({ slug, value: 'Bridge account' })

  // pi-ai's method select parks next; the client answers device_code.
  const select = await waitFor(async () => {
    const view = await bridge.getAccountLoginState({ slug })
    return view.pendingPrompt?.kind === 'select' ? view : null
  })
  assert.equal(select.pendingPrompt.options.length, 2)
  await bridge.answerAccountLoginPrompt({ slug, value: 'device_code' })

  // The attempt settles as authorized; the account and its master exist.
  const settled = await waitFor(async () => {
    const view = await bridge.getAccountLoginState({ slug })
    return view.phase === 'authorized' || view.phase === 'failed' ? view : null
  })
  assert.equal(settled.phase, 'authorized', `sign-in failed: ${settled.error}`)
  const state = await engine.readState()
  assert.deepEqual(state.order, [slug])
  assert.deepEqual(state.accounts[slug].name, 'Bridge account')
  const master = await store.readRecord(accountRecordKey(slug))
  assert.equal(master.kind, 'grant')
  assert.equal(master.payload.access, 'test-bridge-access')
  // The device-code event reached the notice history in seam vocabulary.
  assert.ok(settled.notices.some(notice => notice.code === 'TEST-CODE' && notice.url === 'https://auth.example.test/codex/device'))
})

test('a second begin for the same running slug is refused', async () => {
  const { bridge } = setup({ modelsFactory: fakeModelsFactory() })
  const started = await bridge.beginAccountLogin({ slug: 'dupacct' })
  assert.equal(started.phase, 'running')
  await assert.rejects(() => bridge.beginAccountLogin({ slug: 'dupacct' }), (error) => {
    assert.equal(error.code, 'ALREADY_RUNNING')
    return true
  })
})

test('answering without a parked prompt is refused', async () => {
  const { bridge } = setup()
  await assert.rejects(() => bridge.answerAccountLoginPrompt({ slug: 'nosuchacct', value: 'x' }), (error) => {
    assert.equal(error.code, 'NO_PENDING_PROMPT')
    return true
  })
})

test('cancelAccountLogin withdraws the attempt without adding the account', async () => {
  const { engine, bridge } = setup({ modelsFactory: fakeModelsFactory() })
  const started = await bridge.beginAccountLogin({ slug: 'cancelacct' })
  await waitFor(async () => {
    const view = await bridge.getAccountLoginState({ slug: 'cancelacct' })
    return view.pendingPrompt?.kind === 'text' ? true : null
  })
  await bridge.cancelAccountLogin({ slug: 'cancelacct' })
  const settled = await waitFor(async () => {
    const view = await bridge.getAccountLoginState({ slug: 'cancelacct' })
    return view.phase === 'cancelled' || view.phase === 'failed' ? view : null
  })
  assert.equal(settled.phase, 'cancelled')
  const state = await engine.readState()
  assert.deepEqual(state.order, [])
})

test('beginAccountLogin without the authorization seam reports NO_AUTHORIZATION', async () => {
  const { bridge } = setup({ authorization: undefined, extraCtx: { authorization: undefined } })
  await assert.rejects(() => bridge.beginAccountLogin({}), (error) => {
    assert.equal(error.code, 'NO_AUTHORIZATION')
    return true
  })
})

test('beginAccountLogin rejects malformed slugs', async () => {
  const { bridge } = setup()
  await assert.rejects(() => bridge.beginAccountLogin({ slug: 'Not Valid!' }), (error) => {
    assert.equal(error.code, 'BAD_SLUG')
    return true
  })
})

// ---------------------------------------------------------------------------
// account management validation
// ---------------------------------------------------------------------------

test('renameAccount validates the display name and applies it', async () => {
  const { engine, bridge } = setup()
  await engine.addAccount({ name: 'Old', slug: 'renameacct' })
  await assert.rejects(() => bridge.renameAccount({ slug: 'renameacct', name: '   ' }), (error) => {
    assert.equal(error.code, 'BAD_NAME')
    return true
  })
  const view = await bridge.renameAccount({ slug: 'renameacct', name: 'Renamed' })
  assert.equal(view.accounts.renameacct.name, 'Renamed')
})

test('setThresholds accepts integer percents 1-100 and clears with null', async () => {
  const { engine, bridge } = setup()
  await engine.addAccount({ name: 'T', slug: 'threshacct' })
  await assert.rejects(() => bridge.setThresholds({ slug: 'threshacct', thresholds: { '5h': 0 } }), (error) => {
    assert.equal(error.code, 'BAD_THRESHOLD')
    return true
  })
  await assert.rejects(() => bridge.setThresholds({ slug: 'threshacct', thresholds: { '5h': 101 } }), /between 1 and 100/)
  await assert.rejects(() => bridge.setThresholds({ slug: 'threshacct', thresholds: { monthly: 50 } }), /not a routing window/)
  const view = await bridge.setThresholds({ slug: 'threshacct', thresholds: { '5h': 80, '7d': 90 } })
  assert.deepEqual(view.accounts.threshacct.thresholds, { '5h': 80, '7d': 90 })
  const cleared = await bridge.setThresholds({ slug: 'threshacct', thresholds: { '5h': null } })
  assert.deepEqual(cleared.accounts.threshacct.thresholds, { '7d': 90 })
})

test('reorderAccounts requires a permutation of the current order', async () => {
  const { engine, bridge } = setup()
  await engine.addAccount({ name: 'A', slug: 'aaa1' })
  await engine.addAccount({ name: 'B', slug: 'bbb2' })
  await assert.rejects(() => bridge.reorderAccounts({ order: ['aaa1'] }), (error) => {
    assert.equal(error.code, 'BAD_ORDER')
    return true
  })
  await assert.rejects(() => bridge.reorderAccounts({ order: 'aaa1' }), (error) => {
    assert.equal(error.code, 'BAD_ORDER')
    return true
  })
  const view = await bridge.reorderAccounts({ order: ['bbb2', 'aaa1'] })
  assert.deepEqual(view.order, ['bbb2', 'aaa1'])
})

test('removeAccount drops the account and reports the remaining order', async () => {
  const { engine, bridge } = setup()
  await engine.addAccount({ name: 'A', slug: 'rem1' })
  await engine.addAccount({ name: 'B', slug: 'rem2' })
  const view = await bridge.removeAccount({ slug: 'rem1' })
  assert.deepEqual(view.order, ['rem2'])
  await assert.rejects(() => bridge.removeAccount({ slug: 'nosuchacct' }), (error) => {
    assert.equal(error.code, 'NO_ACCOUNT')
    return true
  })
})

// ---------------------------------------------------------------------------
// auth.json import: preview + explicit confirmation
// ---------------------------------------------------------------------------

test('previewCodexImport exposes identity metadata without token values', async () => {
  const { bridge } = setup()
  const { filePath } = await writeAuthFile()
  const preview = await bridge.previewCodexImport({ filePath })
  assert.equal(preview.accountId, 'acct-bridge-test')
  assert.equal(preview.hasRefreshToken, true)
  assert.ok(typeof preview.expires === 'number')
  const serialized = JSON.stringify(preview)
  assert.ok(!serialized.includes('test-bridge-refresh-token'))
  await assert.rejects(() => bridge.previewCodexImport({ filePath: '' }), (error) => {
    assert.equal(error.code, 'BAD_PATH')
    return true
  })
})

test('importCodexAuth requires explicit confirmation before touching state', async () => {
  const { engine, bridge } = setup()
  const { filePath } = await writeAuthFile()
  await assert.rejects(() => bridge.importCodexAuth({ filePath, name: 'Imported' }), (error) => {
    assert.equal(error.code, 'CONFIRM_REQUIRED')
    return true
  })
  const state = await engine.readState()
  assert.deepEqual(state.order, [])
  const result = await bridge.importCodexAuth({ filePath, name: 'Imported', confirm: true })
  assert.match(result.slug, /^[a-z][a-z0-9-]*$/)
  const after = await engine.readState()
  assert.deepEqual(after.order, [result.slug])
  assert.equal(after.accounts[result.slug].name, 'Imported')
})

// ---------------------------------------------------------------------------
// usage reads
// ---------------------------------------------------------------------------

test('getUsage is gated by the knob and maps snapshots without planType leaks', async () => {
  const calls = { get: 0, cleared: 0 }
  const usageSource = {
    calls,
    clearCache() { calls.cleared += 1 },
    async getUsage() {
      calls.get += 1
      return [{ window: '5h', used: 42.5, resetAt: 1900000000, planType: 'plus' }]
    },
  }
  const { engine, bridge } = setup({ usageSource })
  await engine.addAccount({ name: 'U', slug: 'useacct' })
  const disabled = createCarouselBridge({ engine, ctx: {}, usageSource, config: { usageSourceEnabled: false } })
  assert.deepEqual(await disabled.getUsage({}), { available: false })

  const read = await bridge.getUsage({})
  assert.equal(read.available, true)
  assert.deepEqual(read.accounts.useacct, [{ window: '5h', used: 42.5, resetAt: 1900000000 }])
  assert.equal(calls.cleared, 0)
  await bridge.getUsage({ forceRefresh: true })
  assert.equal(calls.cleared, 1)
})

test('getUsage answers available:false when no source is wired', async () => {
  const { bridge } = setup()
  assert.deepEqual(await bridge.getUsage({}), { available: false })
})

// ---------------------------------------------------------------------------
// gateway shape and installation
// ---------------------------------------------------------------------------

/** A minimal context satisfying the cordis Service constructor's needs. */
function makeFakeServiceCtx() {
  const provided = []
  return {
    provided,
    reflect: {
      provide(name, value) {
        if (provided.some(([existing]) => existing === name)) throw new Error(`service "${name}" has been registered`)
        provided.push([name, value])
      },
    },
  }
}

test('the gateway prototype carries one direct Remote marker per bridge method', () => {
  assert.equal(BRIDGE_REMOTE_NS, 'chatgptCodexRotation')
  const markers = remoteMethods(Object.create(CarouselRemoteGateway.prototype))
  assert.deepEqual(markers.map(marker => marker.method), [...BRIDGE_METHODS])
  for (const marker of markers) {
    assert.equal(marker.invocation.kind, 'direct')
    assert.equal(marker.exportName ?? marker.method, marker.method)
  }
})

test('install registers the service under the namespace and delegates to the bridge', async () => {
  const logs = []
  const logger = { warn: (message) => logs.push(message), debug: () => {} }
  const seen = []
  const stubBridge = Object.fromEntries(BRIDGE_METHODS.map(method => [method, (options) => {
    seen.push([method, options])
    return Promise.resolve({})
  }]))
  const ctx = makeFakeServiceCtx()
  // cordis effect contract: the result must be a dispose function, null/undefined
  // or an object; the gateway self-registers on ctx (fiber-scoped).
  assert.equal(installCarouselRemote(ctx, stubBridge, logger), undefined)
  assert.deepEqual(ctx.provided.map(([name]) => name), [BRIDGE_REMOTE_NS])
  await ctx.provided[0][1].status({})
  await ctx.provided[0][1].setThresholds({ slug: 'x' })
  assert.deepEqual(seen, [['status', {}], ['setThresholds', { slug: 'x' }]])
  assert.equal(logs.length, 0)
})

test('a duplicate registration is logged and skipped without breaking the plugin', () => {
  const logs = []
  const ctx = makeFakeServiceCtx()
  ctx.reflect.provide = () => { throw new Error(`service "${BRIDGE_REMOTE_NS}" has been registered`) }
  // Failure path stays cordis-valid too: undefined, with the degrade logged.
  assert.equal(installCarouselRemote(ctx, {}, { warn: (message) => logs.push(message), debug: () => {} }), undefined)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /settings bridge not installed/)
})
test('status reports read-only route conflicts', async () => {
  const { store, bridge } = setup()
  // A foreign entry occupies the shared active record id space.
  store.records.set(ACTIVE_RECORD, { kind: 'apikey', payload: { key: 'test-foreign' } })
  const snapshot = await bridge.status()
  assert.deepEqual(snapshot.conflicts, [ACTIVE_RECORD])
})

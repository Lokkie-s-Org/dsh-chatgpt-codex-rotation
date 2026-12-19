/**
 * Multi-account integration depth: the carousel engine and settings bridge
 * exercised as a whole across several accounts — per-account refresh
 * isolation, terminal-failure isolation, state-corruption resilience, reauth
 * identity reuse, the route-conflict path, and restart (persistence)
 * equivalence. All fixtures synthetic; no real token material anywhere.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accountRecordKey, stateRecordKey, ACTIVE_RECORD } from '../src/keys.js'
import { CarouselEngine } from '../src/carousel.js'
import { loginAccount } from '../src/login.js'
import { createCarouselBridge } from '../src/bridge.js'
import { cred, fakeJwt, makeCtx, makeCredentialStore, tick, wireStoreToCtx } from './support.mjs'

/** Build an engine over a fresh in-memory store, wired to a mock context. */
function setup() {
  const store = makeCredentialStore()
  const harness = makeCtx(store)
  wireStoreToCtx(store, harness)
  const engine = new CarouselEngine({ credentials: store, logger: harness.ctx.logger })
  engine.attach(harness.ctx)
  return { store, harness, engine }
}

/** Seed one account: state entry + master record (synthetic credential). */
async function seedAccount(engine, slug, overrides = {}) {
  await engine.addAccount({ name: `Account ${slug}`, slug })
  await engine.writeMaster(slug, cred({
    access: `test-${slug}-access`,
    refresh: `test-${slug}-refresh`,
    accountId: `test-${slug}`,
    ...overrides,
  }))
}

/** A minimal authorization-seam fake: register + run one flow to completion. */
function makeFakeAuthorization() {
  const flows = new Map()
  return {
    registerFlow(flow) {
      flows.set(flow.key, flow)
      return () => { if (flows.get(flow.key) === flow) flows.delete(flow.key) }
    },
    async begin({ key, interaction }) {
      const flow = flows.get(key)
      if (flow === undefined) throw Object.assign(new Error(`no flow for "${key}"`), { code: 'NO_FLOW' })
      await flow.run({
        method: 'oauth',
        signal: new AbortController().signal,
        notify: (notice) => interaction.notify(notice),
        prompt: (prompt) => interaction.prompt(prompt),
        commit: async () => {},
      })
      return { status: 'authorized' }
    },
    cancel() {},
  }
}

/** Poll one attempt's view until a predicate holds (or the budget runs out). */
async function waitForAttemptView(bridge, slug, predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const view = await bridge.getAccountLoginState({ slug })
    if (predicate(view)) return view
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`attempt for "${slug}" did not reach the expected state within the poll budget`)
}

// ---------------------------------------------------------------------------
// (a) per-accountId refresh isolation
// ---------------------------------------------------------------------------

test('(a) an external refresh of the active account disturbs no other account or the order', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'alpha')
  await seedAccount(engine, 'beta')
  await engine.rotateTo('alpha')
  // pi-ai advanced the mirror inside its own lock while alpha is active.
  const advanced = cred({
    access: 'test-alpha-access-v2',
    refresh: 'test-alpha-refresh-v2',
    expires: 1_900_000_123_456,
    accountId: 'test-alpha',
  })
  await store.modifyRecord(ACTIVE_RECORD, async () => ({ kind: 'grant', payload: advanced }))
  await tick() // the propagation pass is asynchronous (fire-and-forget listener)
  // Propagation copied the advance into alpha's master ONLY.
  const alpha = await engine.readMaster('alpha')
  const beta = await engine.readMaster('beta')
  assert.equal(alpha.access, 'test-alpha-access-v2')
  assert.deepEqual(beta, cred({ access: 'test-beta-access', refresh: 'test-beta-refresh', accountId: 'test-beta' }))
  // The mirror itself and the rotation state are untouched by propagation.
  assert.deepEqual(store.records.get(ACTIVE_RECORD).payload, advanced)
  const state = await engine.readState()
  assert.equal(state.activeId, 'alpha')
  assert.deepEqual(state.order, ['alpha', 'beta'])
})

test('(a) a failed refresh leaves the mirror stale and rotates nothing', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'alpha')
  await seedAccount(engine, 'beta')
  await engine.rotateTo('alpha')
  // A refresh FAILURE means pi-ai never advanced the mirror: a stale
  // record-updated event must be a no-op (loop guard), not a rotation.
  const writesBefore = store.calls.modifyRecord.length
  const deletesBefore = store.calls.deleteRecord.length
  await store.emitRecordUpdated(ACTIVE_RECORD)
  await tick() // let any (unexpected) propagation pass land before asserting
  assert.equal(store.calls.modifyRecord.length, writesBefore, 'a stale mirror triggers no master rewrite')
  assert.equal(store.calls.deleteRecord.length, deletesBefore)
  assert.deepEqual((await engine.readMaster('alpha')).access, 'test-alpha-access')
  assert.deepEqual((await engine.readMaster('beta')).access, 'test-beta-access')
  const state = await engine.readState()
  assert.equal(state.activeId, 'alpha', 'a failed refresh does not rotate')
  assert.deepEqual(state.order, ['alpha', 'beta'])
})

// ---------------------------------------------------------------------------
// (b) terminal-failure isolation
// ---------------------------------------------------------------------------

test('(b) an invalid_grant-style terminal failure marks the attempt failed and rotates nothing', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'incumbent')
  const bridge = createCarouselBridge({
    engine,
    ctx: { authorization: makeFakeAuthorization() },
    usageSource: null,
    config: {},
    modelsFactory: () => ({
      async login(providerId, type) {
        assert.equal(providerId, 'openai-codex')
        assert.equal(type, 'oauth')
        // A terminal OAuth failure: the revocation-style error that must not
        // touch the carousel state at all.
        throw Object.assign(new Error('invalid_grant: refresh token revoked'), { code: 'INVALID_GRANT' })
      },
    }),
  })
  const started = await bridge.beginAccountLogin({ slug: 'failing' })
  assert.equal(started.slug, 'failing')
  // Wait for the name prompt to park, answer it, then let the flow run to
  // its failure.
  await waitForAttemptView(bridge, 'failing', view => view.pendingPrompt !== null)
  await bridge.answerAccountLoginPrompt({ slug: 'failing', value: 'Failing' })
  const settled = await waitForAttemptView(bridge, 'failing', view => view.phase !== 'running')
  assert.equal(settled.phase, 'failed')
  assert.match(settled.error, /invalid_grant/)
  // The failure is surfaced through status WITHOUT any rotation or account
  // mutation: the mirror and the pre-existing carousel are exactly as before.
  const snapshot = await bridge.status()
  assert.ok(snapshot.attempts.some(attempt => attempt.slug === 'failing' && attempt.phase === 'failed'))
  assert.deepEqual(snapshot.order, ['incumbent'])
  assert.equal(snapshot.activeId, null, 'a failed sign-in never becomes active')
  assert.equal(store.records.get(ACTIVE_RECORD), undefined, 'no mirror write happened for the failed attempt')
})

// ---------------------------------------------------------------------------
// (c) state corruption resilience
// ---------------------------------------------------------------------------

test('(c) corrupt state fields normalize, prune stays idempotent and credentials are retained', async () => {
  const store = makeCredentialStore()
  // A state record whose payload mixes good members with corrupt ones.
  store.records.set(stateRecordKey(), {
    kind: 'grant',
    payload: {
      version: 1,
      order: ['ok-account', 42, null],
      activeId: 99,
      accounts: { 'ok-account': { name: 'OK' }, broken: null },
      exhausted: 'not-an-object',
      degraded: 'yes',
    },
  })
  // Credentials that must survive the corruption untouched.
  store.records.set(accountRecordKey('ok-account'), { kind: 'grant', payload: cred({ access: 'test-ok-access', accountId: 'test-ok' }) })
  store.records.set(accountRecordKey('orphan-x'), { kind: 'grant', payload: cred({ access: 'test-orphan-access' }) })
  const engine = new CarouselEngine({ credentials: store })

  // Init normalizes: non-string order entries and non-object account metas
  // drop, a non-string activeId reads as null, malformed flags reset.
  const state = await engine.readState()
  assert.deepEqual(state.order, ['ok-account'])
  assert.deepEqual(Object.keys(state.accounts), ['ok-account'])
  assert.equal(state.activeId, null)
  assert.equal(state.exhausted, null)
  assert.equal(state.degraded, false)

  // Prune stays idempotent across the corruption and retains the real master.
  assert.equal(await engine.pruneOrphanMasters(), 1)
  assert.equal(await engine.pruneOrphanMasters(), 0)
  assert.ok(store.records.has(accountRecordKey('ok-account')), 'the accounted master is retained')
  assert.ok(!store.records.has(accountRecordKey('orphan-x')), 'the orphan master was pruned')

  // The engine still functions over the normalized state: rotation works.
  await engine.rotateTo('ok-account')
  const after = await engine.readState()
  assert.equal(after.activeId, 'ok-account')
  assert.deepEqual(store.records.get(ACTIVE_RECORD).payload.access, 'test-ok-access')
})

// ---------------------------------------------------------------------------
// (d) reauth identity reuse
// ---------------------------------------------------------------------------

test('(d) a re-sign-in reuses the stored client_id and refreshes hints from the new token', async () => {
  const { store, engine } = setup()
  await engine.addAccount({ name: 'Stable', slug: 'stable' })
  await engine.writeMaster('stable', cred({
    access: fakeJwt({ email: 'old@example.test' }),
    refresh: 'test-stable-refresh',
    accountId: 'stable-acct',
  }), { clientId: 'stored-client-id', loginHint: 'old@example.test' })

  const notices = []
  // The same underlying account re-signs in (accountId unchanged → no clash).
  const credential = cred({
    access: fakeJwt({ email: 'new@example.test' }),
    refresh: 'test-stable-refresh-2',
    accountId: 'stable-acct',
  })
  await loginAccount({
    engine,
    slug: 'stable',
    session: {
      signal: new AbortController().signal,
      notify: (notice) => notices.push(notice),
      prompt: async () => 'Stable',
    },
    modelsFactory: (injectedStore) => ({
      async login(providerId, type, interaction) {
        interaction.notify({ type: 'auth_url', url: 'https://auth.example.test/oauth/authorize?client_id=stored-client-id&state=z' })
        await injectedStore.modify(providerId, async () => credential)
        return credential
      },
    }),
  })
  // The presented authorize URL carries the stored login_hint (stable identity).
  const authorize = notices.find(notice => typeof notice.url === 'string' && notice.url.includes('authorize'))
  assert.ok(authorize !== undefined, 'an authorize notice was relayed')
  const url = new URL(authorize.url)
  assert.equal(url.searchParams.get('client_id'), 'stored-client-id')
  assert.equal(url.searchParams.get('login_hint'), 'old@example.test')
  // Settle refreshed the hints from what the NEW flow actually issued: the
  // observed client_id and the new token's email claim; no idTokenHint was
  // observable, so none was fabricated.
  const master = store.records.get(accountRecordKey('stable')).payload
  assert.deepEqual(master.oauthHints, { clientId: 'stored-client-id', loginHint: 'new@example.test' })
  assert.equal(master.access, credential.access)
})

// ---------------------------------------------------------------------------
// (e) route-conflict path
// ---------------------------------------------------------------------------

test('(e) an occupied route produces ROUTE_OCCUPIED through status and operations without overwriting', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'first')
  await seedAccount(engine, 'second')
  await engine.rotateTo('first')
  // A foreign integration now occupies the shared mirror id space.
  const foreign = { kind: 'apikey', payload: { key: 'test-foreign-key' } }
  store.records.set(ACTIVE_RECORD, foreign)
  const bridge = createCarouselBridge({ engine, ctx: {}, usageSource: null, config: {} })

  // The read-only scan surfaces the clash through the wire surface...
  const snapshot = await bridge.status()
  assert.deepEqual(snapshot.conflicts, [ACTIVE_RECORD])
  // ...and every mutating operation aborts on it instead of overwriting.
  await assert.rejects(() => engine.rotateTo('second'), (error) => {
    assert.equal(error.code, 'ROUTE_OCCUPIED')
    return true
  })
  // A fresh account can still be ADDED: the clash aborts only the operations
  // that would overwrite the foreign record.
  await engine.addAccount({ name: 'Third', slug: 'third' })
  // The foreign record and the carousel state are exactly as left.
  assert.deepEqual(store.records.get(ACTIVE_RECORD), foreign, 'the foreign mirror was not overwritten')
  const after = await engine.readState()
  assert.deepEqual(after.order, ['first', 'second', 'third'])
  assert.equal(after.activeId, 'first')
})

// ---------------------------------------------------------------------------
// (f) persistence equivalence (restart simulation)
// ---------------------------------------------------------------------------

test('(f) a re-initialised engine reproduces mirrors and order from the store alone', async () => {
  const store = makeCredentialStore()
  const engine1 = new CarouselEngine({ credentials: store })
  await engine1.addAccount({ name: 'First', slug: 'first', plan: 'plus', thresholds: { '5h': 80 } })
  await engine1.writeMaster('first', cred({ access: 'test-first-access', accountId: 'test-first' }))
  await engine1.addAccount({ name: 'Second', slug: 'second' })
  await engine1.writeMaster('second', cred({ access: 'test-second-access', accountId: 'test-second' }))
  await engine1.rotateTo('second')
  await engine1.setThresholds('first', { '7d': 95 })

  // Restart: a fresh engine over the SAME store reproduces the full state.
  const engine2 = new CarouselEngine({ credentials: store })
  const state = await engine2.readState()
  assert.deepEqual(state.order, ['first', 'second'])
  assert.equal(state.activeId, 'second')
  assert.equal(state.accounts.first.plan, 'plus')
  assert.deepEqual(state.accounts.first.thresholds, { '5h': 80, '7d': 95 })
  // The mirror still holds the active master verbatim across the restart.
  const secondMaster = await engine2.readMaster('second')
  assert.deepEqual(store.records.get(ACTIVE_RECORD).payload, secondMaster)
  // Rotation semantics survive the restart: rotating to 'first' rewrites the
  // mirror from its master and commits the new active id.
  await engine2.rotateTo('first')
  assert.equal(store.records.get(ACTIVE_RECORD).payload.access, 'test-first-access')
  const after = await engine2.readState()
  assert.equal(after.activeId, 'first')
  assert.deepEqual(after.order, ['first', 'second'], 'the order is unchanged by rotation')
})
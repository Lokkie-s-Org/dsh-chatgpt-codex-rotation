/**
 * Carousel engine tests: master CRUD, rotation (including the read-before-
 * write rule for an already-active target), refresh propagation with its
 * loop guards, and account management operations.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accountRecordKey, stateRecordKey, ACTIVE_RECORD } from '../src/keys.js'
import { CarouselEngine, emptyState } from '../src/carousel.js'
import { isOAuthCredential, normalizeOAuthHints } from '../src/pi-credential.js'
import { cred, makeCtx, makeCredentialStore, tick, wireStoreToCtx } from './support.mjs'

/** Build an engine over a fresh store, wired to a mock context. */
function setup(initial = {}) {
  const store = makeCredentialStore(initial)
  const harness = makeCtx(store)
  wireStoreToCtx(store, harness)
  const engine = new CarouselEngine({ credentials: store, logger: harness.ctx.logger })
  engine.attach(harness.ctx)
  return { store, harness, engine }
}

/** Seed one account: state entry + master record. */
async function seedAccount(engine, slug, credential = cred({ access: `test-${slug}-access`, refresh: `test-${slug}-refresh`, accountId: `test-${slug}` })) {
  await engine.addAccount({ name: `Account ${slug}`, slug })
  await engine.writeMaster(slug, credential)
}

test('readState on an empty store yields the empty carousel state', async () => {
  const { engine } = setup()
  assert.deepEqual(await engine.readState(), {
    version: 1, order: [], activeId: null, accounts: {}, exhausted: null, degraded: false,
  })
})

test('master CRUD: write, read verbatim, delete', async () => {
  const { store, engine } = setup()
  const credential = cred({ access: 'test-a1', refresh: 'test-r1', expires: 123, accountId: 'test-acct-1' })
  await engine.writeMaster('slug1', credential)
  assert.deepEqual(await engine.readMaster('slug1'), credential)
  // Stored under the plugin scope as a grant record, payload verbatim.
  const record = store.records.get(accountRecordKey('slug1'))
  assert.equal(record.kind, 'grant')
  assert.deepEqual(record.payload, credential)
  await engine.deleteMaster('slug1')
  assert.equal(await engine.readMaster('slug1'), undefined)
  // Deleting an absent record is a no-op.
  await engine.deleteMaster('slug1')
})

test('writeMaster refuses shapes that are not rotatable OAuth credentials', async () => {
  const { engine } = setup()
  await assert.rejects(() => engine.writeMaster('s', { type: 'api_key', key: 'test' }), /non-OAuth/)
  await assert.rejects(() => engine.writeMaster('s', { ...cred(), refresh: undefined }), /non-OAuth/)
  assert.equal(isOAuthCredential(cred()), true)
})

test('rotateTo activates a master and writes its grant into the shared record', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one', cred({ access: 'test-one' }))
  await seedAccount(engine, 'two', cred({ access: 'test-two' }))
  await engine.addAccount({ name: 'Three', slug: 'three' }) // no master yet
  await engine.rotateTo('one')
  assert.equal((await engine.readState()).activeId, 'one')
  const active = store.records.get(ACTIVE_RECORD)
  assert.equal(active.kind, 'grant')
  assert.equal(active.payload.access, 'test-one')
  // Rotating to an account without a master fails loud.
  await assert.rejects(() => engine.rotateTo('three'), /no credential master/)
  // Rotating to an unknown account fails loud.
  await assert.rejects(() => engine.rotateTo('nope'), /not in the carousel order/)
})

test('rotateTo on the already-active account reads the live record before writing (pi-ai refresh rule)', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one', cred({ access: 'test-one', refresh: 'test-r1', expires: 100 }))
  await engine.rotateTo('one')
  // pi-ai refreshed the active record behind the plugin's back.
  const refreshed = cred({ access: 'test-one-fresh', refresh: 'test-r1b', expires: 200 })
  store.records.set(ACTIVE_RECORD, { kind: 'grant', payload: refreshed })
  await engine.rotateTo('one')
  // The master must have absorbed the refresh, not been overwritten by it stale.
  assert.deepEqual(await engine.readMaster('one'), refreshed)
  // And the active record still holds the current tokens.
  assert.equal(store.records.get(ACTIVE_RECORD).payload.access, 'test-one-fresh')
})

test('rotation writes do not re-trigger propagation into the same master (loop guard)', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one', cred({ access: 'test-one' }))
  await seedAccount(engine, 'two', cred({ access: 'test-two' }))
  await engine.rotateTo('one')
  const oneBefore = structuredClone(await engine.readMaster('one'))
  await engine.rotateTo('two')
  // Account "one" is no longer active; its master must be untouched by the
  // rotation event even though the listener ran.
  assert.deepEqual(await engine.readMaster('one'), oneBefore)
  assert.equal(store.records.get(accountRecordKey('two')).payload.access, 'test-two')
})

test('propagation: an external refresh of the active record updates its master once', async () => {
  const { store, harness, engine } = setup()
  await seedAccount(engine, 'one', cred({ access: 'test-old', refresh: 'test-old-r', expires: 1 }))
  await seedAccount(engine, 'two', cred({ access: 'test-two' }))
  await engine.rotateTo('one')
  // Simulate pi-ai committing a refresh on the shared record (its own store
  // path writes through modifyRecord, which fans out the update event).
  const refreshed = cred({ access: 'test-new', refresh: 'test-new-r', expires: 2 })
  await store.modifyRecord(ACTIVE_RECORD, async () => ({ kind: 'grant', payload: refreshed }))
  await tick()
  assert.deepEqual(await engine.readMaster('one'), refreshed)
  // The propagation write targets the master key; the fan-out it caused must
  // not loop (access already matches).
  await tick()
  assert.deepEqual(await engine.readMaster('one'), refreshed)
  assert.ok(harness.logs.warn.length === 0, `unexpected warnings: ${harness.logs.warn.join('; ')}`)
})

test('propagation ignores non-grant or foreign payloads on the active record', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one')
  await engine.rotateTo('one')
  const masterBefore = structuredClone(await engine.readMaster('one'))
  await store.modifyRecord(ACTIVE_RECORD, async () => ({ kind: 'grant', payload: { type: 'api_key', key: 'test' } }))
  await tick()
  assert.deepEqual(await engine.readMaster('one'), masterBefore)
})

test('propagation is a no-op when no account is active', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one')
  await store.modifyRecord(ACTIVE_RECORD, async () => ({ kind: 'grant', payload: cred({ access: 'test-x' }) }))
  await tick()
  // No activeId: nothing to propagate into; master untouched.
  assert.equal((await engine.readMaster('one')).access, 'test-one-access')
})

test('addAccount/renameAccount/reorder operate on the state record only', async () => {
  const { store, engine } = setup()
  const a = await engine.addAccount({ name: 'A' })
  const b = await engine.addAccount({ name: 'B', plan: 'pro' })
  let state = await engine.readState()
  assert.deepEqual(state.order, [a, b])
  assert.equal(state.accounts[b].plan, 'pro')
  await engine.renameAccount(a, 'A prime')
  state = await engine.readState()
  assert.equal(state.accounts[a].name, 'A prime')
  await engine.reorder([b, a])
  assert.deepEqual((await engine.readState()).order, [b, a])
  await assert.rejects(() => engine.reorder([a]), /permutation/)
  await assert.rejects(() => engine.reorder([a, 'ghost']), /permutation/)
  // No credential records were written by management operations.
  const keys = [...store.records.keys()].filter(key => key !== stateRecordKey())
  assert.deepEqual(keys, [])
})

test('removeAccount deletes the master and promotes the next account in order', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one')
  await seedAccount(engine, 'two')
  await seedAccount(engine, 'three')
  await engine.rotateTo('one')
  await engine.rotateTo('two')
  const { newActiveId } = await engine.removeAccount('two')
  assert.equal(newActiveId, 'three') // wrapped past the end of the order
  assert.equal((await engine.readState()).activeId, 'three')
  assert.equal(store.records.get(accountRecordKey('two')), undefined)
  assert.equal(store.records.get(ACTIVE_RECORD).payload.access, 'test-three-access')
})

test('removeAccount with no successor clears the shared active record', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'only')
  await engine.rotateTo('only')
  const { newActiveId } = await engine.removeAccount('only')
  assert.equal(newActiveId, null)
  assert.equal((await engine.readState()).activeId, null)
  assert.equal(store.records.get(ACTIVE_RECORD), undefined)
})

test('removeAccount of a non-active account keeps the active one', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one')
  await seedAccount(engine, 'two')
  await engine.rotateTo('one')
  await engine.removeAccount('two')
  assert.equal((await engine.readState()).activeId, 'one')
  assert.equal(store.records.get(ACTIVE_RECORD).payload.access, 'test-one-access')
})

test('nextAvailableAfter skips accounts without masters and cycles', async () => {
  const { engine } = setup()
  await seedAccount(engine, 'one')
  await engine.addAccount({ name: 'Two', slug: 'two' }) // no master
  await seedAccount(engine, 'three')
  assert.equal(await engine.nextAvailableAfter('one'), 'three')
  assert.equal(await engine.nextAvailableAfter('three'), 'one')
  assert.equal(await engine.nextAvailableAfter('three', new Set(['one'])), null)
})

test('corrupt state record fails loud instead of resetting', async () => {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  await store.modifyRecord(stateRecordKey(), async () => ({ kind: 'grant', payload: { order: 'not-an-array' } }))
  await assert.rejects(() => engine.readState(), /malformed/)
})
// ---------------------------------------------------------------------------
// Orphan master pruning 
// ---------------------------------------------------------------------------

test('pruneOrphanMasters deletes acct-* masters outside the state and keeps in-order ones', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one')
  await seedAccount(engine, 'two')
  await engine.rotateTo('one')
  // Two orphans: a leftover master from a broken replacement, plus a
  // state-keyed record that must not be swept (its id does not match the
  // acct- pattern).
  await engine.writeMaster('orphan1', cred({ access: 'test-orphan-access' }))
  store.records.set('chatgpt-codex-rotation/other-thing', { kind: 'grant', payload: {} })
  assert.equal(await engine.pruneOrphanMasters(), 1)
  assert.equal(store.records.has(accountRecordKey('orphan1')), false)
  // In-order masters and the shared active mirror survive.
  assert.equal(store.records.has(accountRecordKey('one')), true)
  assert.equal(store.records.has(accountRecordKey('two')), true)
  assert.equal(store.records.has(ACTIVE_RECORD), true)
  // The state record is untouched too.
  assert.equal(store.records.has(stateRecordKey()), true)
})

test('pruneOrphanMasters is idempotent: a second call with unchanged state prunes 0', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one')
  await engine.writeMaster('orphan1', cred())
  assert.equal(await engine.pruneOrphanMasters(), 1)
  assert.equal(store.records.has(accountRecordKey('orphan1')), false)
  assert.equal(await engine.pruneOrphanMasters(), 0)
})

test('pruneOrphanMasters keeps masters for accounts entries even with an empty order', async () => {
  const { store, engine } = setup()
  await engine.writeState({ ...emptyState(), accounts: { keepme: { name: 'Keep' } } })
  await engine.writeMaster('keepme', cred())
  await engine.writeMaster('dropped', cred())
  assert.equal(await engine.pruneOrphanMasters(), 1)
  assert.equal(store.records.has(accountRecordKey('keepme')), true)
  assert.equal(store.records.has(accountRecordKey('dropped')), false)
})

test('route conflicts: a foreign occupant of the shared active record aborts rotation without overwriting', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'one')
  // A foreign entry (a kind this plugin does not produce) holds the mirror.
  store.records.set(ACTIVE_RECORD, { kind: 'apikey', payload: { key: 'test-foreign' } })
  await assert.rejects(() => engine.rotateTo('one'), (error) => {
    assert.equal(error.code, 'ROUTE_OCCUPIED')
    return true
  })
  // Detection is read-only up to the abort: the foreign record is untouched
  // and no state was mutated by the refused rotation.
  assert.deepEqual(store.records.get(ACTIVE_RECORD), { kind: 'apikey', payload: { key: 'test-foreign' } })
  const state = await engine.readState()
  assert.equal(state.activeId, null)
})

test('route conflicts: addAccount refuses a foreign master record on the chosen slug', async () => {
  const { store, engine } = setup()
  store.records.set(accountRecordKey('work'), { kind: 'grant', payload: { type: 'apikey', key: 'test' } })
  await assert.rejects(() => engine.addAccount({ name: 'Work', slug: 'work' }), (error) => {
    assert.equal(error.code, 'ROUTE_OCCUPIED')
    return true
  })
  // The refused add mutated nothing: no state entry, foreign record intact.
  const state = await engine.readState()
  assert.deepEqual(state.order, [])
  assert.deepEqual(store.records.get(accountRecordKey('work')), { kind: 'grant', payload: { type: 'apikey', key: 'test' } })
})

test('detectRouteConflicts reports foreign occupants read-only', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'ok')
  await engine.addAccount({ name: 'Other', slug: 'other' })
  // Foreign occupants: the mirror and one master key.
  store.records.set(ACTIVE_RECORD, { kind: 'apikey', payload: { key: 'test-foreign' } })
  store.records.set(accountRecordKey('other'), { kind: 'grant', payload: { type: 'apikey', key: 'test' } })
  const writesBefore = store.calls.modifyRecord.length
  const deletesBefore = store.calls.deleteRecord.length
  const conflicts = await engine.detectRouteConflicts()
  assert.deepEqual(conflicts, [ACTIVE_RECORD, accountRecordKey('other')])
  // Read-only semantics: the scan performed no writes or deletes.
  assert.equal(store.calls.modifyRecord.length, writesBefore)
  assert.equal(store.calls.deleteRecord.length, deletesBefore)
})

test('writeMaster stores optional oauthHints and preserves them across hint-less rewrites', async () => {
  const { engine } = setup()
  await engine.writeMaster('s', cred(), { clientId: 'test-client-id', loginHint: 'user@example.test' })
  let master = await engine.readMaster('s')
  assert.deepEqual(master.oauthHints, { clientId: 'test-client-id', loginHint: 'user@example.test' })
  // A refresh-propagation style rewrite without hints preserves the stored ones.
  await engine.writeMaster('s', cred({ access: 'rotated-access' }))
  master = await engine.readMaster('s')
  assert.equal(master.access, 'rotated-access')
  assert.deepEqual(master.oauthHints, { clientId: 'test-client-id', loginHint: 'user@example.test' })
})

test('normalizeOAuthHints keeps only non-empty string members', () => {
  assert.deepEqual(normalizeOAuthHints({ clientId: 'c', idTokenHint: '', loginHint: 42 }), { clientId: 'c' })
  assert.equal(normalizeOAuthHints({}), undefined)
  assert.equal(normalizeOAuthHints(null), undefined)
  assert.equal(normalizeOAuthHints(['clientId']), undefined)
})

test('records without hints keep the plain credential shape (backward compatible)', async () => {
  const { engine } = setup()
  await engine.writeMaster('s', cred())
  const master = await engine.readMaster('s')
  assert.equal(master.oauthHints, undefined)
  assert.deepEqual(Object.keys(master).sort(), ['access', 'accountId', 'expires', 'refresh', 'type'])
})

test('migrateLegacyScope copies shaped legacy records verbatim and removes the old keys, idempotently', async () => {
  const { store, engine } = setup()
  // Records under the legacy scope (the pre-rename identity).
  const legacyState = {
    kind: 'grant',
    payload: { version: 1, order: ['work'], activeId: 'work', accounts: { work: { name: 'Work' } }, exhausted: null, degraded: false },
  }
  const legacyMaster = { kind: 'grant', payload: cred({ access: 'test-legacy-access', refresh: 'test-legacy-refresh', accountId: 'test-legacy' }) }
  store.records.set('chatgpt-codex-carousel/state', legacyState)
  store.records.set('chatgpt-codex-carousel/acct-work', legacyMaster)
  // An unshaped legacy occupant that must be left alone.
  const foreignLegacy = { kind: 'apikey', payload: { key: 'test-foreign' } }
  store.records.set('chatgpt-codex-carousel/some-other-integration', foreignLegacy)

  assert.equal(await engine.migrateLegacyScope(), 2)
  // Credentials carried verbatim into the new scope; the old keys are gone.
  assert.deepEqual(store.records.get(stateRecordKey()).payload, legacyState.payload)
  assert.deepEqual(store.records.get(accountRecordKey('work')).payload, legacyMaster.payload)
  assert.ok(!store.records.has('chatgpt-codex-carousel/state'))
  assert.ok(!store.records.has('chatgpt-codex-carousel/acct-work'))
  assert.deepEqual(store.records.get('chatgpt-codex-carousel/some-other-integration'), foreignLegacy)
  // The migrated state reads back through the engine normally.
  const state = await engine.readState()
  assert.deepEqual(state.order, ['work'])
  assert.equal(state.activeId, 'work')

  // Idempotent: a second run with nothing left to migrate changes nothing.
  const writesBefore = store.calls.modifyRecord.length
  const deletesBefore = store.calls.deleteRecord.length
  assert.equal(await engine.migrateLegacyScope(), 0)
  assert.equal(store.calls.modifyRecord.length, writesBefore)
  assert.equal(store.calls.deleteRecord.length, deletesBefore)
})

test('migrateLegacyScope never clobbers an existing new-scope record', async () => {
  const { store, engine } = setup()
  await seedAccount(engine, 'fresh')
  // A legacy master for the SAME slug lingers from before the rename.
  store.records.set('chatgpt-codex-carousel/acct-fresh', { kind: 'grant', payload: cred({ access: 'test-legacy-access' }) })
  assert.equal(await engine.migrateLegacyScope(), 0)
  // The existing new-scope master is untouched; the legacy key stays put so
  // a re-run converges without data loss.
  assert.equal((await engine.readMaster('fresh')).access, 'test-fresh-access')
  assert.ok(store.records.has('chatgpt-codex-carousel/acct-fresh'))
})

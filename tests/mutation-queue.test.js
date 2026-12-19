/**
 * SEC-03 mutation queue tests: FIFO serialization of concurrent mutators,
 * chain survival under a failing operation, and the id-immutability guard.
 * Synthetic credential doubles only (tests/support.mjs); never a real DSH
 * home.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ACTIVE_RECORD, accountRecordKey } from '../src/keys.js'
import { CarouselEngine, masterKeyMatchesActive } from '../src/carousel.js'
import { cred, makeCredentialStore } from './support.mjs'

test('masterKeyMatchesActive checks the id segment of the master key', () => {
  assert.equal(masterKeyMatchesActive('chatgpt-codex-rotation/acct-alpha', 'alpha'), true)
  // A legacy-scope key does not encode the current scope.
  assert.equal(masterKeyMatchesActive('chatgpt-codex-carousel/acct-alpha', 'alpha'), false)
  // A drifted slug fails the guard.
  assert.equal(masterKeyMatchesActive('chatgpt-codex-rotation/acct-alpha', 'beta'), false)
  // Non-string inputs never pass.
  assert.equal(masterKeyMatchesActive(null, 'alpha'), false)
  assert.equal(masterKeyMatchesActive('chatgpt-codex-rotation/acct-alpha', null), false)
})

test('a failing operation reaches its caller without poisoning the queue', async () => {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  await assert.rejects(
    engine.enqueue(() => Promise.reject(new Error('synthetic failure'))),
    /synthetic failure/,
  )
  // The chain kept working: the next operation runs and resolves.
  assert.equal(await engine.enqueue(async () => 'still alive'), 'still alive')
})

test('concurrent mutators serialize into a consistent state', async () => {
  const store = makeCredentialStore()
  const engine = new CarouselEngine({ credentials: store })
  for (const slug of ['one', 'two', 'three']) {
    await engine.addAccount({ name: slug, slug })
    await engine.writeMaster(slug, cred({
      access: `test-${slug}-access`, refresh: `test-${slug}-refresh`, accountId: `acct-${slug}`,
    }))
  }
  // Fire five mutators without awaiting between them — the queue must
  // serialize them so each sees the state the previous one committed.
  const results = await Promise.all([
    engine.rotateTo('two'),
    engine.addAccount({ name: 'four', slug: 'four' }),
    engine.writeMaster('four', cred({ access: 'test-four-access', refresh: 'test-four-refresh', accountId: 'acct-four' })),
    engine.removeAccount('one'),
    engine.propagate(), // no live-record advance → harmless no-op pass
  ])
  assert.equal(results[3].newActiveId, 'two') // removeAccount promotion answer
  const state = await engine.readState()
  assert.deepEqual(state.order, ['two', 'three', 'four'])
  assert.equal(state.activeId, 'two')
  // The shared mirror holds the active account's master, and the removed
  // account's master is gone.
  assert.equal(store.records.get(ACTIVE_RECORD).payload.access, 'test-two-access')
  assert.equal(store.records.has(accountRecordKey('one')), false)
})

test('a fault-injected write fails its operation but the queue keeps serving', async () => {
  const store = makeCredentialStore()
  let failedOnce = false
  const flaky = {
    readRecord: (key) => store.readRecord(key),
    deleteRecord: (key) => store.deleteRecord(key),
    modifyRecord: async (key, mutate) => {
      if (!failedOnce && key === 'chatgpt-codex-rotation/state') {
        failedOnce = true
        throw new Error('synthetic write failure')
      }
      return store.modifyRecord(key, mutate)
    },
  }
  const engine = new CarouselEngine({ credentials: flaky })
  await assert.rejects(
    () => engine.addAccount({ name: 'one', slug: 'one' }),
    /synthetic write failure/,
  )
  // The chain survived the fault: the retried add commits cleanly.
  const slug = await engine.addAccount({ name: 'two', slug: 'two' })
  assert.equal(slug, 'two')
  const state = await engine.readState()
  assert.deepEqual(state.order, ['two'])
})
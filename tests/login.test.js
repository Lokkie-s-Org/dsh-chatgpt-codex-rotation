/**
 * Login-flow tests: vocabulary relay/restatement, the account credential store over
 * master records, the end-to-end login wiring with a simulated pi-ai flow
 * (mocked AuthInteraction events — no real OpenAI contact), flow registration
 * key semantics, and the auth.json import wrapper. All credentials synthetic.
 */
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { credentialKeyScope } from '@deepseek-ai/dsh-credentials'
import { accountRecordKey, ACTIVE_RECORD } from '../src/keys.js'
import { CarouselEngine } from '../src/carousel.js'
import { importAccount } from '../src/codex-import.js'
import { fakeJwt } from './support.mjs'
import {
  accountCredentialStore,
  CODEX_PROVIDER_ID,
  loginAccount,
  piInteractionFrom,
  relayEvent,
  registerAccountLoginFlow,
  restatePrompt,
} from '../src/login.js'
import { cred, makeCredentialStore } from './support.mjs'

/** Build an engine over a fresh in-memory store. */
function setup() {
  const store = makeCredentialStore()
  return { store, engine: new CarouselEngine({ credentials: store }) }
}

/** A mock AuthorizationSession capturing notices and answering prompts. */
function mockSession(promptAnswers) {
  const notices = []
  const prompts = []
  const answers = [...promptAnswers]
  return {
    notices,
    prompts,
    session: {
      signal: new AbortController().signal,
      method: 'oauth',
      notify: (notice) => notices.push(notice),
      prompt: async (prompt) => {
        prompts.push(prompt)
        const answer = answers.shift()
        if (answer === undefined) throw new Error(`unexpected prompt: ${prompt.message}`)
        return answer
      },
    },
  }
}

/**
 * A fake pi-ai Models collection whose login() mimics the real one's shape:
 * it drives the interaction (method select + device-code events) and persists
 * the credential through the store — exactly what dist/models.js does.
 */
function fakeModelsFactory(store, credential = cred({ access: 'test-login-access', refresh: 'test-login-refresh' })) {
  return (injectedStore) => ({
    async login(providerId, type, interaction) {
      assert.equal(providerId, CODEX_PROVIDER_ID)
      assert.equal(type, 'oauth')
      const method = await interaction.prompt({
        type: 'select',
        message: 'Select OpenAI Codex login method:',
        options: [{ id: 'browser', label: 'Browser login (default)' }, { id: 'device_code', label: 'Device code login (headless)' }],
      })
      assert.equal(method, 'device_code')
      interaction.notify({ type: 'device_code', userCode: 'TEST-CODE', verificationUri: 'https://auth.example.test/codex/device' })
      const persisted = await injectedStore.modify(providerId, async () => credential)
      assert.ok(persisted !== undefined)
      return credential
    },
  })
}

test('relayEvent maps pi-ai events into the seam notice vocabulary', () => {
  const notices = []
  const session = { notify: (notice) => notices.push(notice) }
  relayEvent({ type: 'info', message: 'hello', links: [{ url: 'https://example.test' }] }, session)
  relayEvent({ type: 'auth_url', url: 'https://auth.example.test/x', instructions: 'go here' }, session)
  relayEvent({ type: 'device_code', userCode: 'TEST-CODE', verificationUri: 'https://auth.example.test/d' }, session)
  relayEvent({ type: 'progress', message: 'working' }, session)
  relayEvent({ type: 'brand_new_event' }, session)
  assert.deepEqual(notices, [
    { message: 'hello', url: 'https://example.test' },
    { message: 'go here', url: 'https://auth.example.test/x' },
    { message: 'Enter this code on the verification page to finish signing in.', url: 'https://auth.example.test/d', code: 'TEST-CODE' },
    { message: 'working' },
    { message: 'Signing in…' },
  ])
})

test('restatePrompt carries kind, options and the prompt signal through', () => {
  const controller = new AbortController()
  assert.deepEqual(
    restatePrompt({ type: 'select', message: 'pick', options: [{ id: 'a', label: 'A' }] }),
    { kind: 'select', message: 'pick', options: [{ id: 'a', label: 'A' }] },
  )
  assert.deepEqual(
    restatePrompt({ type: 'manual_code', message: 'paste', placeholder: 'ph', signal: controller.signal }),
    { kind: 'text', message: 'paste', placeholder: 'ph', signal: controller.signal },
  )
  assert.deepEqual(restatePrompt({ type: 'secret', message: 'key' }), { kind: 'secret', message: 'key' })
})

test('accountCredentialStore maps the provider id onto the account master record', async () => {
  const { store, engine } = setup()
  const slug = 'testslug1'
  const key = accountRecordKey(slug)
  const credential = cred({ access: 'test-store-access' })
  const piStore = accountCredentialStore(engine, slug)
  assert.equal(await piStore.read(), undefined)
  assert.deepEqual(await piStore.list(), [])
  // modify is the write path: it lands as a grant record under the master key.
  const stored = await piStore.modify(CODEX_PROVIDER_ID, async () => credential)
  assert.deepEqual(stored, credential)
  assert.equal(store.records.get(key).kind, 'grant')
  assert.deepEqual(store.records.get(key).payload, credential)
  assert.deepEqual(await piStore.read(), credential)
  assert.deepEqual(await piStore.list(), [{ providerId: CODEX_PROVIDER_ID, type: 'oauth' }])
  // A mutating read-modify-write sees the current credential.
  await piStore.modify(CODEX_PROVIDER_ID, async (current) => ({ ...current, access: 'test-store-access-2' }))
  assert.equal((await piStore.read()).access, 'test-store-access-2')
  await piStore.delete()
  assert.equal(store.records.get(key), undefined)
  assert.deepEqual(await piStore.list(), [])
})

test('loginAccount: name prompt → simulated pi-ai login → master + state append + first activation', async () => {
  const { store, engine } = setup()
  const slug = 'testslug2'
  const credential = cred({ access: 'test-login-access', refresh: 'test-login-refresh', accountId: 'test-acct' })
  const { session, notices, prompts } = mockSession(['Work account', 'device_code'])
  const result = await loginAccount({
    engine,
    slug,
    session,
    modelsFactory: fakeModelsFactory(store, credential),
  })
  assert.deepEqual(result, { slug, name: 'Work account' })
  // The name prompt came first, then pi-ai's method select.
  assert.equal(prompts[0].kind, 'text')
  assert.equal(prompts[1].kind, 'select')
  // The device-code event was relayed into the seam vocabulary.
  assert.ok(notices.some((notice) => notice.code === 'TEST-CODE' && notice.url === 'https://auth.example.test/codex/device'))
  // Master written verbatim; state appended; first account activated.
  assert.deepEqual(await engine.readMaster(slug), credential)
  const state = await engine.readState()
  assert.deepEqual(state.order, [slug])
  assert.equal(state.accounts[slug].name, 'Work account')
  assert.equal(state.activeId, slug)
  // The shared active record now carries the same grant.
  assert.deepEqual(store.records.get(ACTIVE_RECORD).payload, credential)
})

test('loginAccount appends without stealing an existing active account', async () => {
  const { store, engine } = setup()
  await engine.addAccount({ name: 'First', slug: 'first' })
  // Distinct accountIds: the append path is exercised on the no-clash
  // side of the settle guard.
  await engine.writeMaster('first', cred({ access: 'test-first', accountId: 'acct-first' }))
  await engine.rotateTo('first')
  const { session } = mockSession(['Second', 'device_code'])
  await loginAccount({
    engine,
    slug: 'second',
    session,
    modelsFactory: fakeModelsFactory(store, cred({ access: 'test-second', accountId: 'acct-second' })),
  })
  const state = await engine.readState()
  assert.deepEqual(state.order, ['first', 'second'])
  assert.equal(state.activeId, 'first')
  assert.equal(store.records.get(ACTIVE_RECORD).payload.access, 'test-first')
})

test('duplicate accountId at settle prompts keep/cancel; keep appends the aliased entry', async () => {
  const { store, engine } = setup()
  await engine.addAccount({ name: 'First account', slug: 'firstacct' })
  await engine.writeMaster('firstacct', cred({ access: 'test-first-access', refresh: 'test-first-refresh', accountId: 'shared-account-id' }))
  const credential = cred({ access: 'test-second-access', refresh: 'test-second-refresh', accountId: 'shared-account-id' })
  // Three answers: the name prompt, pi-ai's method select, then the guard.
  const { session, notices, prompts } = mockSession(['Second account', 'device_code', 'keep'])
  const result = await loginAccount({
    engine,
    slug: 'secondacct',
    session,
    modelsFactory: fakeModelsFactory(store, credential),
  })
  assert.deepEqual(result, { slug: 'secondacct', name: 'Second account' })
  // The clash surfaced as a notice naming the existing entry...
  assert.ok(notices.some((notice) => notice.message.includes('already in the carousel') && notice.message.includes('First account')))
  //...and as a select prompt carrying both choices.
  const guard = prompts.find((prompt) => prompt.kind === 'select' && Array.isArray(prompt.options)
    && prompt.options.some((option) => option.id === 'keep')
    && prompt.options.some((option) => option.id === 'cancel'))
  assert.ok(guard !== undefined, 'the duplicate guard select prompt was parked')
  // keep: the new entry is appended alongside the existing one.
  const state = await engine.readState()
  assert.deepEqual(state.order, ['firstacct', 'secondacct'])
  assert.equal(state.accounts.secondacct.name, 'Second account')
  assert.deepEqual(await engine.readMaster('secondacct'), credential)
})

test('choosing cancel at the duplicate guard removes state entry and master', async () => {
  const { store, engine } = setup()
  await engine.addAccount({ name: 'First account', slug: 'firstacct' })
  await engine.writeMaster('firstacct', cred({ access: 'test-first-access', refresh: 'test-first-refresh', accountId: 'shared-account-id' }))
  const { session } = mockSession(['Second account', 'device_code', 'cancel'])
  const result = await loginAccount({
    engine,
    slug: 'secondacct',
    session,
    modelsFactory: fakeModelsFactory(store, cred({ access: 'test-second-access', refresh: 'test-second-refresh', accountId: 'shared-account-id' })),
  })
  assert.deepEqual(result, { slug: 'secondacct', name: 'Second account' })
  // The attempt finished without adding the account: state entry gone...
  const state = await engine.readState()
  assert.deepEqual(state.order, ['firstacct'])
  assert.equal(state.accounts.secondacct, undefined)
  //...and no master residue under the cancelled slug's record key.
  assert.equal(store.records.get(accountRecordKey('secondacct')), undefined)
})

test('distinct accountIds settle without the duplicate guard', async () => {
  const { store, engine } = setup()
  await engine.addAccount({ name: 'First account', slug: 'firstacct' })
  await engine.writeMaster('firstacct', cred({ access: 'test-first-access', refresh: 'test-first-refresh', accountId: 'account-one' }))
  const credential = cred({ access: 'test-second-access', refresh: 'test-second-refresh', accountId: 'account-two' })
  // Exactly two answers queued: the guard firing would raise a third prompt
  // and mockSession would reject it — proving the distinct path skips it.
  const { session, notices, prompts } = mockSession(['Second account', 'device_code'])
  const result = await loginAccount({
    engine,
    slug: 'secondacct',
    session,
    modelsFactory: fakeModelsFactory(store, credential),
  })
  assert.deepEqual(result, { slug: 'secondacct', name: 'Second account' })
  assert.equal(prompts.length, 2) // name + method select only
  assert.ok(!notices.some((notice) => String(notice.message).includes('already in the carousel')))
  const state = await engine.readState()
  assert.deepEqual(state.order, ['firstacct', 'secondacct'])
  assert.deepEqual(await engine.readMaster('secondacct'), credential)
})

test('registerAccountLoginFlow registers under the plugin scope, never the pi-ai key', async () => {
  const { engine } = setup()
  const flows = new Map()
  const ctx = {
    authorization: {
      registerFlow(flow) {
        if (flows.has(flow.key)) {
          // Mirrors dsh-authorization registerFlow DUPLICATE_FLOW semantics.
          throw new Error(`an authorization flow for "${flow.key}" is already registered`)
        }
        flows.set(flow.key, flow)
        return () => flows.delete(flow.key)
      },
    },
  }
  const dispose = registerAccountLoginFlow(ctx, engine, { slug: 'testslug3', modelsFactory: fakeModelsFactory(makeCredentialStore()) })
  const flow = flows.get(accountRecordKey('testslug3'))
  assert.ok(flow !== undefined)
  assert.equal(credentialKeyScope(flow.key), 'chatgpt-codex-rotation')
  assert.notEqual(flow.key, ACTIVE_RECORD)
  assert.deepEqual(flow.methods, [{ id: 'oauth', label: 'Sign in with ChatGPT' }])
  // A second registration for the same key is refused (duplicate semantics).
  assert.throws(() => registerAccountLoginFlow(ctx, engine, { slug: 'testslug3' }), /already registered/)
  dispose()
  assert.equal(flows.has(accountRecordKey('testslug3')), false)
})

test('registerAccountLoginFlow run() drives loginAccount through the session', async () => {
  const { store, engine } = setup()
  const flows = new Map()
  const ctx = {
    authorization: {
      registerFlow(flow) { flows.set(flow.key, flow); return () => flows.delete(flow.key) },
    },
  }
  registerAccountLoginFlow(ctx, engine, { slug: 'testslug4', modelsFactory: fakeModelsFactory(store) })
  const { session } = mockSession(['Via flow', 'device_code'])
  await flows.get(accountRecordKey('testslug4')).run(session)
  assert.deepEqual((await engine.readState()).order, ['testslug4'])
  assert.ok(await engine.readMaster('testslug4') !== undefined)
})

test('piInteractionFrom wires notify/prompt through the session', async () => {
  const notices = []
  const session = { signal: undefined, notify: (n) => notices.push(n), prompt: async (p) => `answered:${p.kind}` }
  const interaction = piInteractionFrom(session)
  interaction.notify({ type: 'progress', message: 'x' })
  assert.deepEqual(notices, [{ message: 'x' }])
  assert.equal(await interaction.prompt({ type: 'text', message: 'q' }), 'answered:text')
})

test('importAccount stores the mapped credential and activates when idle', async () => {
  const { store, engine } = setup()
  const dir = await mkdtemp(path.join(tmpdir(), 'codex-import-acct-'))
  const file = path.join(dir, 'auth.json')
  const idToken = fakeJwt({ exp: 1_800_000_123 })
  await writeFile(file, JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      id_token: idToken,
      access_token: fakeJwt({ exp: 1_800_000_000 }),
      refresh_token: 'test-import-refresh',
      account_id: 'test-import-account',
    },
  }))
  const { slug } = await importAccount(engine, { filePath: file, name: 'Imported' })
  const master = await engine.readMaster(slug)
  assert.equal(master.refresh, 'test-import-refresh')
  assert.equal(master.accountId, 'test-import-account')
  assert.equal(master.expires, 1_800_000_123_000)
  const state = await engine.readState()
  assert.deepEqual(state.order, [slug])
  assert.equal(state.activeId, slug) // first account activates
  assert.equal(store.records.get(ACTIVE_RECORD).payload.refresh, 'test-import-refresh')
})
test('accountCredentialStore.modify preserves oauthHints across pi-ai credential replacement', async () => {
  const { store, engine } = setup()
  await engine.writeMaster('storeacct', cred({ access: 'a1' }), { clientId: 'kept-client' })
  const cs = accountCredentialStore(engine, 'storeacct')
  await cs.modify(CODEX_PROVIDER_ID, async () => cred({ access: 'a2', refresh: 'r2' }))
  const master = store.records.get(accountRecordKey('storeacct')).payload
  assert.equal(master.access, 'a2')
  assert.deepEqual(master.oauthHints, { clientId: 'kept-client' })
})

test('loginAccount captures identity hints from what the flow actually issues', async () => {
  const { store, engine } = setup()
  // The access token is a synthetic JWT carrying an email claim; the flow's
  // authorize URL carries the client_id it actually used.
  const credential = cred({ access: fakeJwt({ email: 'user@example.test' }), refresh: 'test-login-refresh' })
  const { session } = mockSession(['Hints acct', 'browser'])
  await loginAccount({
    engine,
    slug: 'hintacct',
    session,
    modelsFactory: (injectedStore) => ({
      async login(providerId, type, interaction) {
        assert.equal(providerId, CODEX_PROVIDER_ID)
        const method = await interaction.prompt({
          type: 'select',
          message: 'Select OpenAI Codex login method:',
          options: [{ id: 'browser', label: 'Browser' }, { id: 'device_code', label: 'Device code' }],
        })
        assert.equal(method, 'browser')
        interaction.notify({ type: 'auth_url', url: 'https://auth.example.test/oauth/authorize?client_id=test-app-client&state=x' })
        await injectedStore.modify(providerId, async () => credential)
        return credential
      },
    }),
  })
  const master = store.records.get(accountRecordKey('hintacct')).payload
  assert.deepEqual(master.oauthHints, { clientId: 'test-app-client', loginHint: 'user@example.test' })
})

test('re-sign-in pre-fills the authorize URL with the stored identity hints and keeps them at settle', async () => {
  const { store, engine } = setup()
  // An existing account whose master carries hints from a previous sign-in.
  await engine.addAccount({ name: 'Existing', slug: 'reacct' })
  await engine.writeMaster('reacct', cred({ access: 'old-access', refresh: 'old-refresh', accountId: 'old-acct' }), {
    clientId: 'stored-client', idTokenHint: 'stored-id-token-hint', loginHint: 'stored@example.test',
  })
  const credential = cred({ access: 'new-access', refresh: 'new-refresh', accountId: 'new-acct' })
  const { session, notices } = mockSession(['Existing'])
  await loginAccount({
    engine,
    slug: 'reacct',
    session,
    modelsFactory: (injectedStore) => ({
      async login(providerId, type, interaction) {
        interaction.notify({ type: 'auth_url', url: 'https://auth.example.test/oauth/authorize?client_id=stored-client&state=y' })
        await injectedStore.modify(providerId, async () => credential)
        return credential
      },
    }),
  })
  // The presented authorize URL carries client_id + id_token_hint + login_hint.
  const notice = notices.find(entry => typeof entry.url === 'string' && entry.url.includes('authorize'))
  assert.ok(notice !== undefined, 'an authorize notice was relayed')
  const url = new URL(notice.url)
  assert.equal(url.searchParams.get('client_id'), 'stored-client')
  assert.equal(url.searchParams.get('id_token_hint'), 'stored-id-token-hint')
  assert.equal(url.searchParams.get('login_hint'), 'stored@example.test')
  // Settle keeps the stored hints (the new synthetic credential observes none).
  const master = store.records.get(accountRecordKey('reacct')).payload
  assert.deepEqual(master.oauthHints, { clientId: 'stored-client', idTokenHint: 'stored-id-token-hint', loginHint: 'stored@example.test' })
  assert.equal(master.access, 'new-access')
})

test('a flow with nothing observable stores no hints member (plain dynamic-registration path)', async () => {
  const { store, engine } = setup()
  const credential = cred({ access: 'plain-access', refresh: 'plain-refresh' }) // not a JWT: no email claim
  const { session } = mockSession(['Plain', 'device_code'])
  await loginAccount({ engine, slug: 'plainacct', session, modelsFactory: fakeModelsFactory(store, credential) })
  const master = store.records.get(accountRecordKey('plainacct')).payload
  assert.equal(master.oauthHints, undefined)
})

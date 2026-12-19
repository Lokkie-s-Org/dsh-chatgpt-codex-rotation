/**
 * Codex auth.json import-mapper tests. Fixtures are synthetic ("test-..."
 * shaped values); the real ~/.codex/auth.json is never read by tests, and no
 * fixture value may ever be replaced with real token material.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  accountIdFromAccessToken,
  CodexImportError,
  decodeJwtPayload,
  expiresFromIdToken,
  importCodexAuthFile,
  mapCodexAuthDocument,
  resolveImportPath,
} from '../src/codex-import.js'
import { fakeJwt } from './support.mjs'

/** A synthetic document of the exact auth.json shape (structure only). */
function syntheticDoc() {
  const accessToken = fakeJwt({
    exp: Math.floor(Date.now() / 1000) + 3600,
    'https://api.openai.com/auth': { chatgpt_account_id: 'test-jwt-account' },
  })
  const idToken = fakeJwt({ exp: 1_800_000_000, sub: 'test-user' })
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken,
      access_token: accessToken,
      refresh_token: 'test-refresh-token-value',
      account_id: 'test-account-id-value',
    },
    last_refresh: '2026-12-18T12:00:00Z',
  }
}

test('mapCodexAuthDocument maps the auth.json shape to the pi-ai credential shape', () => {
  const doc = syntheticDoc()
  const credential = mapCodexAuthDocument(doc)
  assert.equal(credential.type, 'oauth')
  assert.equal(credential.access, doc.tokens.access_token)
  assert.equal(credential.refresh, doc.tokens.refresh_token)
  // snake_case account_id → camelCase accountId (pi-ai's stored shape).
  assert.equal(credential.accountId, 'test-account-id-value')
  // expires derived from the id_token exp claim, in epoch ms.
  assert.equal(credential.expires, 1_800_000_000_000)
})

test('account id falls back to the access-token JWT claim when the document lacks one', () => {
  const doc = syntheticDoc()
  delete doc.tokens.account_id
  const credential = mapCodexAuthDocument(doc)
  assert.equal(credential.accountId, 'test-jwt-account')
})

test('expires derives from id_token exp; missing token or claim fails loud', () => {
  assert.equal(expiresFromIdToken(fakeJwt({ exp: 42 })), 42_000)
  assert.equal(expiresFromIdToken(undefined), null)
  assert.equal(expiresFromIdToken('not-a-jwt'), null)
  const doc = syntheticDoc()
  delete doc.tokens.id_token
  assert.throws(() => mapCodexAuthDocument(doc), CodexImportError)
})

test('accountIdFromAccessToken reads the openai auth claim path only', () => {
  assert.equal(accountIdFromAccessToken(fakeJwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test-a' } })), 'test-a')
  assert.equal(accountIdFromAccessToken(fakeJwt({ chatgpt_account_id: 'test-wrong-path' })), null)
  assert.equal(accountIdFromAccessToken('garbage'), null)
})

test('mapper rejects documents missing required token members', () => {
  assert.throws(() => mapCodexAuthDocument(null), /not a JSON object/)
  assert.throws(() => mapCodexAuthDocument({}), /no "tokens" object/)
  const noAccess = syntheticDoc()
  delete noAccess.tokens.access_token
  assert.throws(() => mapCodexAuthDocument(noAccess), /access_token/)
  const noRefresh = syntheticDoc()
  delete noRefresh.tokens.refresh_token
  assert.throws(() => mapCodexAuthDocument(noRefresh), /refresh_token/)
  const noAccount = syntheticDoc()
  delete noAccount.tokens.account_id
  // Access token without the claim and no explicit id → loud failure.
  noAccount.tokens.access_token = fakeJwt({ exp: 1 })
  assert.throws(() => mapCodexAuthDocument(noAccount), /no account id/)
})

test('decodeJwtPayload decodes base64url payloads and rejects malformed input', () => {
  assert.deepEqual(decodeJwtPayload(fakeJwt({ a: 1 })), { a: 1 })
  assert.equal(decodeJwtPayload('a.b'), null)
  assert.equal(decodeJwtPayload('a.!!!.c'), null)
  assert.equal(decodeJwtPayload(42), null)
})

test('importCodexAuthFile reads and maps a file end to end', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'codex-import-'))
  const file = path.join(dir, 'auth.json')
  await writeFile(file, JSON.stringify(syntheticDoc()))
  const credential = await importCodexAuthFile(file)
  assert.equal(credential.type, 'oauth')
  assert.equal(credential.accountId, 'test-account-id-value')
})

test('importCodexAuthFile fails loud on unreadable or malformed files', async () => {
  await assert.rejects(() => importCodexAuthFile('/nonexistent/test-auth.json'), /cannot read/)
  const dir = await mkdtemp(path.join(tmpdir(), 'codex-import-'))
  const file = path.join(dir, 'auth.json')
  await writeFile(file, '{not json')
  await assert.rejects(() => importCodexAuthFile(file), /not valid JSON/)
})

test('resolveImportPath expands ~ and $HOME, trims, and passes absolute/relative paths through', () => {
  const home = homedir()
  assert.equal(resolveImportPath('~'), home)
  assert.equal(resolveImportPath('~/auth.json'), path.join(home, 'auth.json'))
  assert.equal(resolveImportPath('~\\auth.json'), path.join(home, 'auth.json'))
  assert.equal(resolveImportPath('$HOME'), home)
  assert.equal(resolveImportPath('$HOME/.codex/auth.json'), path.join(home, '.codex', 'auth.json'))
  assert.equal(resolveImportPath('/absolute/auth.json'), '/absolute/auth.json')
  // Relative paths stay relative: readFile resolves them against the cwd.
  assert.equal(resolveImportPath('relative/auth.json'), 'relative/auth.json')
  assert.equal(resolveImportPath('  ~/spaced auth.json  '), path.join(home, 'spaced auth.json'))
  assert.throws(() => resolveImportPath(''), CodexImportError)
  assert.throws(() => resolveImportPath('   '), /empty/)
  assert.throws(() => resolveImportPath(null), /empty/)
  assert.throws(() => resolveImportPath(42), /empty/)
})

test('importCodexAuthFile expands a leading ~ against the Host home directory', async () => {
  const previousHome = process.env.HOME
  const dir = await mkdtemp(path.join(tmpdir(), 'codex-import-home-'))
  process.env.HOME = dir
  try {
    // The exact standard Codex CLI schema at its default location.
    await mkdir(path.join(dir, '.codex'), { recursive: true })
    await writeFile(path.join(dir, '.codex', 'auth.json'), JSON.stringify(syntheticDoc()))
    const credential = await importCodexAuthFile('~/.codex/auth.json')
    assert.equal(credential.type, 'oauth')
    // accountId from tokens.account_id; expires from the id_token exp claim.
    assert.equal(credential.accountId, 'test-account-id-value')
    assert.equal(credential.expires, 1_800_000_000_000)
    assert.equal(credential.refresh, 'test-refresh-token-value')
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
})

test('importCodexAuthFile resolves a relative path against the Host cwd', async () => {
  const previousCwd = process.cwd()
  const dir = await mkdtemp(path.join(tmpdir(), 'codex-import-cwd-'))
  await writeFile(path.join(dir, 'auth.json'), JSON.stringify(syntheticDoc()))
  try {
    process.chdir(dir)
    const credential = await importCodexAuthFile('auth.json')
    assert.equal(credential.accountId, 'test-account-id-value')
  } finally {
    process.chdir(previousCwd)
  }
})
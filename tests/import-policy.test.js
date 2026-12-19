/**
 * SEC-02 import policy tests: regular-file requirement, size cap, symlink
 * allowance, malformed/schema-violation documents and minimized user-facing
 * errors. All fixtures are synthetic and created under os.tmpdir(); the real
 * ~/.codex/auth.json is never read.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { CodexImportError, importCodexAuthFile, MAX_IMPORT_BYTES } from '../src/codex-import.js'
import { fakeJwt } from './support.mjs'

/** A synthetic auth document of the exact auth.json shape (structure only). */
function syntheticDoc() {
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: fakeJwt({ exp: 1_800_000_000, sub: 'test-user' }),
      access_token: fakeJwt({
        exp: Math.floor(Date.now() / 1000) + 3600,
        'https://api.openai.com/auth': { chatgpt_account_id: 'test-import-account' },
      }),
      refresh_token: 'test-refresh-token-value',
      account_id: 'test-import-account',
    },
    last_refresh: '2026-01-01T00:00:00Z',
  }
}

/** Fresh temp dir per test, removed afterwards. */
async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ccc-import-policy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('a directory path is rejected as not a regular file', async (t) => {
  const dir = await tempDir(t)
  const target = path.join(dir, 'auth-dir')
  await mkdir(target)
  await assert.rejects(
    () => importCodexAuthFile(target),
    (error) => error instanceof CodexImportError && /not a regular file/.test(error.message) && error.code === 'CODEX_IMPORT_FAILED',
  )
})

test('an oversize document is rejected by the size cap before parsing', async (t) => {
  const dir = await tempDir(t)
  const target = path.join(dir, 'big-auth.json')
  await writeFile(target, JSON.stringify({ pad: 'x'.repeat(MAX_IMPORT_BYTES + 1024) }))
  await assert.rejects(
    () => importCodexAuthFile(target),
    (error) => error instanceof CodexImportError && /size limit/.test(error.message),
  )
})

test('a document just under the cap imports successfully', async (t) => {
  const dir = await tempDir(t)
  const target = path.join(dir, 'auth.json')
  const doc = syntheticDoc()
  doc.last_refresh = 'r'.repeat(60_000) // padding keeps it valid but near the cap
  await writeFile(target, JSON.stringify(doc))
  const credential = await importCodexAuthFile(target)
  assert.equal(credential.type, 'oauth')
})

test('a symlink resolving to a regular file is allowed', async (t) => {
  const dir = await tempDir(t)
  const real = path.join(dir, 'real-auth.json')
  await writeFile(real, JSON.stringify(syntheticDoc()))
  const link = path.join(dir, 'link-auth.json')
  await symlink(real, link)
  const credential = await importCodexAuthFile(link)
  assert.equal(credential.accountId, 'test-import-account')
})

test('malformed JSON and schema-violating documents fail with the stable code', async (t) => {
  const dir = await tempDir(t)
  const malformed = path.join(dir, 'malformed.json')
  await writeFile(malformed, 'not json{{')
  await assert.rejects(
    () => importCodexAuthFile(malformed),
    (error) => error instanceof CodexImportError && /not valid JSON/.test(error.message),
  )
  const schemaViolation = path.join(dir, 'empty-object.json')
  await writeFile(schemaViolation, '{}')
  await assert.rejects(
    () => importCodexAuthFile(schemaViolation),
    (error) => error instanceof CodexImportError && error.code === 'CODEX_IMPORT_FAILED',
  )
})

test('user-facing read errors stay generic — no filesystem path leakage', async (t) => {
  const dir = await tempDir(t)
  const missing = path.join(dir, 'definitely-missing-auth-doc-xyz.json')
  await assert.rejects(
    () => importCodexAuthFile(missing),
    (error) => {
      assert.ok(error instanceof CodexImportError)
      assert.match(error.message, /cannot read the auth file/)
      // The distinctive fixture name must not surface to the user.
      assert.doesNotMatch(error.message, /definitely-missing-auth-doc-xyz/)
      return true
    },
  )
})

test('a valid synthetic document maps to the pi-ai OAuth shape', async (t) => {
  const dir = await tempDir(t)
  const target = path.join(dir, 'auth.json')
  const doc = syntheticDoc()
  await writeFile(target, JSON.stringify(doc))
  const credential = await importCodexAuthFile(target)
  assert.equal(credential.type, 'oauth')
  assert.equal(credential.access, doc.tokens.access_token)
  assert.equal(credential.refresh, doc.tokens.refresh_token)
  assert.equal(credential.accountId, 'test-import-account')
  // Expiry derives from the id_token exp claim (epoch seconds → ms).
  assert.equal(credential.expires, 1_800_000_000 * 1000)
})
/**
 * Import of an existing Codex CLI credential document (`~/.codex/auth.json`)
 * into the carousel's master-record form.
 *
 * The on-disk shape inspected read-only on a development machine (structure
 * only — no values are ever logged, committed or reported):
 *
 * {
 * "auth_mode": "<string>",
 * "OPENAI_API_KEY": null,
 * "tokens": {
 * "id_token": "<jwt>",
 * "access_token": "<jwt>",
 * "refresh_token": "<string>",
 * "account_id": "<string>"
 * },
 * "last_refresh": "<string>"
 * }
 *
 * The target shape is what `@earendil-works/pi-ai` stores for openai-codex
 * (dist/auth/oauth/openai-codex.js, `credentialsFromToken`):
 * `{type:'oauth', access, refresh, expires, accountId}` — note the camelCase
 * `accountId`, while auth.json spells it `account_id`. The two sides also
 * disagree on expiry: pi-ai computes `expires = now + expires_in` at issuance
 * time, which an imported document does not carry; the `exp` claim of the
 * id_token is the closest server-truth equivalent and is what this mapper
 * derives (docs/DECISIONS.md).
 *
 * The real file is password-equivalent: its contents never leave the local
 * process, and tests use synthetic fixtures of the same shape.
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation/codex-import
 */

import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** Error type for malformed import documents. */
export class CodexImportError extends Error {
  /**
   * @param message - human-readable description; never contains token values.
   */
  constructor(message) {
    super(message)
    this.name = 'CodexImportError'
    this.code = 'CODEX_IMPORT_FAILED'
  }
}

/**
 * Decode the payload claims of a JWT without verifying its signature: the
 * import only reads non-secret metadata (account id, expiry), and the tokens
 * themselves are exchanged/refreshed by pi-ai afterwards, which re-validates
 * them server-side.
 * @param token - a JWT string.
 * @returns the decoded payload object, or null when undecodable.
 */
export function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const payload = JSON.parse(json)
    return payload !== null && typeof payload === 'object' ? payload : null
  } catch {
    return null
  }
}

/**
 * Extract the ChatGPT account id from an access token, mirroring pi-ai's own
 * derivation (dist/auth/oauth/openai-codex.js, `getAccountId`: the
 * `https://api.openai.com/auth` claim path). Used as a fallback when the
 * document carries no explicit `account_id`.
 * @param accessToken - the JWT access token.
 * @returns the account id, or null.
 */
export function accountIdFromAccessToken(accessToken) {
  const payload = decodeJwtPayload(accessToken)
  const auth = payload?.['https://api.openai.com/auth']
  const accountId = auth?.chatgpt_account_id
  return typeof accountId === 'string' && accountId !== '' ? accountId : null
}

/**
 * Derive the credential expiry (epoch ms) from an id_token's `exp` claim.
 * @param idToken - the JWT id token, when the document carries one.
 * @returns expiry in epoch milliseconds, or null when not derivable.
 */
export function expiresFromIdToken(idToken) {
  const payload = decodeJwtPayload(idToken)
  const exp = payload?.exp
  return typeof exp === 'number' && Number.isFinite(exp) ? Math.round(exp) * 1000 : null
}

/**
 * Map a parsed Codex auth document to a pi-ai OAuth credential. Pure
 * function: the caller owns file reading and persistence. The standard
 * document's non-token fields (`auth_mode`, `OPENAI_API_KEY`,
 * `last_refresh`) are accepted and ignored; only `tokens.*` is mapped.
 * @param document - the parsed JSON document.
 * @returns `{type:'oauth', access, refresh, expires, accountId}`.
 * @throws CodexImportError when required members are missing or malformed.
 */
export function mapCodexAuthDocument(document) {
  if (document === null || typeof document !== 'object') {
    throw new CodexImportError('the auth document is not a JSON object')
  }
  const tokens = document.tokens
  if (tokens === null || typeof tokens !== 'object') {
    throw new CodexImportError('the auth document has no "tokens" object; is this a Codex CLI auth.json?')
  }
  const { access_token: access, refresh_token: refresh } = tokens
  if (typeof access !== 'string' || access === '') {
    throw new CodexImportError('the auth document has no tokens.access_token')
  }
  if (typeof refresh !== 'string' || refresh === '') {
    throw new CodexImportError('the auth document has no tokens.refresh_token')
  }
  // Account id: the document's explicit field first (Codex CLI spells it in
  // snake_case), falling back to pi-ai's own JWT-claim derivation.
  const accountId = typeof tokens.account_id === 'string' && tokens.account_id !== ''
    ? tokens.account_id
    : accountIdFromAccessToken(access)
  if (accountId === null) {
    throw new CodexImportError('no account id: neither tokens.account_id nor an access-token account claim is present')
  }
  // Expiry: pi-ai stores `expires` as epoch ms; the imported document has no
  // expires_in, so the id_token's `exp` claim is the derivable equivalent.
  const expires = expiresFromIdToken(tokens.id_token)
  if (expires === null) {
    throw new CodexImportError('no expiry: tokens.id_token is missing or carries no "exp" claim; re-login instead of importing')
  }
  return { type: 'oauth', access, refresh, expires, accountId }
}

/**
 * Normalise a user-supplied auth-file path. A leading `~` or `$HOME`
 * expands to the Host's home directory (os.homedir()); absolute paths are
 * used as-is; relative paths stay relative and resolve against the Host
 * process cwd when the file is read. Surrounding whitespace is trimmed so
 * pasted paths survive stray spaces.
 * @param filePath - raw path text from the client.
 * @returns the normalised path string.
 * @throws CodexImportError when the path is empty or not a string.
 */
export function resolveImportPath(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new CodexImportError('the auth file path is empty; pass the path to auth.json')
  }
  const text = filePath.trim()
  const home = homedir()
  if (text === '~' || text === '$HOME') return home
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(home, text.slice(2))
  if (text.startsWith('$HOME/')) return path.join(home, text.slice('$HOME/'.length))
  return text
}

/**
 * Import one Codex auth file as a new carousel account: map the document,
 * store it as the account's master, append the account to the order, and make
 * it active when no account is active yet (the "first account" case). Token
 * values stay in-process; only the slug and name surface.
 * @param engine - the carousel engine.
 * @param options.filePath - path to the auth document.
 * @param options.name - display name for the account.
 * @returns `{slug}` of the added account.
 * @throws CodexImportError on read, parse or mapping failure.
 */
export async function importAccount(engine, { filePath, name }) {
  const credential = await importCodexAuthFile(filePath)
  const slug = await engine.addAccount({ name })
  await engine.writeMaster(slug, credential)
  const state = await engine.readState()
  if (state.activeId === null) await engine.rotateTo(slug)
  return { slug }
}

/** Maximum size (bytes) accepted for an auth document before parsing. */
export const MAX_IMPORT_BYTES = 64 * 1024

/**
 * Read and map a Codex auth file from disk. The path is normalised first
 * (see resolveImportPath): a leading `~` or `$HOME` expands via
 * os.homedir(), absolute paths are used as-is, and relative paths resolve
 * against the Host process cwd.
 *
 * Import policy (SEC-02): the target must be a REGULAR file — directories,
 * FIFOs and sockets are rejected before any read. Symlinks are allowed when
 * they resolve to a regular file (`stat` follows the link; the common case
 * is `~/.codex/auth.json` under the home root). The document is size-capped
 * at {@link MAX_IMPORT_BYTES} (64 KiB) BEFORE reading, and the read itself
 * is bounded (chunked, cap + one chunk) so a file that grows after the
 * check cannot exhaust memory. The parsed document must satisfy the
 * auth.json shape mapped by `mapCodexAuthDocument` (required tokens fields),
 * which doubles as the schema-validation step. User-facing failures stay
 * generic with the stable `CODEX_IMPORT_FAILED` code; detailed filesystem
 * errors are not surfaced (diagnostics belong in host logs, not the dialog).
 * @param filePath - path to the auth document (e.g. ~/.codex/auth.json).
 * @returns the pi-ai OAuth credential shape; token values stay in-process.
 * @throws CodexImportError on empty path, non-regular file, oversize,
 * read, parse or mapping failure.
 */
export async function importCodexAuthFile(filePath) {
  const resolvedPath = resolveImportPath(filePath)
  let text
  try {
    const stats = await stat(resolvedPath)
    if (!stats.isFile()) {
      throw new CodexImportError('the auth file path is not a regular file')
    }
    if (stats.size > MAX_IMPORT_BYTES) {
      throw new CodexImportError(`the auth file exceeds the ${MAX_IMPORT_BYTES / 1024} KiB size limit`)
    }
    // Bounded read: never allocate more than the cap plus one chunk, even
    // if the file grows between the stat check and the read (TOCTOU).
    const handle = await open(resolvedPath, 'r')
    try {
      const chunks = []
      let total = 0
      const chunk = Buffer.alloc(8192)
      while (total <= MAX_IMPORT_BYTES) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
        if (bytesRead === 0) break
        total += bytesRead
        if (total > MAX_IMPORT_BYTES) {
          throw new CodexImportError(`the auth file exceeds the ${MAX_IMPORT_BYTES / 1024} KiB size limit`)
        }
        chunks.push(Buffer.from(chunk.subarray(0, bytesRead)))
      }
      text = Buffer.concat(chunks).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (error instanceof CodexImportError) throw error
    // Minimized FS error info: generic user-facing text + stable code.
    throw new CodexImportError('cannot read the auth file')
  }
  let document
  try {
    document = JSON.parse(text)
  } catch {
    throw new CodexImportError('the auth file is not valid JSON')
  }
  return mapCodexAuthDocument(document)
}
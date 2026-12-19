/**
 * Translations between the harness credential record shape and pi-ai's
 * `Credential` type, shared by the carousel engine and the per-account login
 * store. The same seam dsh-llm-pi-ai uses for its own adapter family
 * (dsh-llm-pi-ai/src/auth.ts, `toPiCredential`/`toRecord`): a grant payload is
 * pi-ai's credential stored verbatim, with the only normalization the record
 * store requires (no explicitly-undefined members — its strict validator
 * refuses values JSON cannot represent).
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation/pi-credential
 */

/**
 * Render a value for storage as plain JSON: undefined object members are
 * dropped, undefined array entries become null (the `jsonImage` reasoning of
 * dsh-llm-pi-ai/src/auth.ts:41-62).
 * @param value - the value to render.
 * @returns its JSON image.
 */
export function jsonImage(value) {
  if (Array.isArray(value)) return value.map(entry => entry === undefined ? null : jsonImage(entry))
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    const image = {}
    for (const [key, member] of Object.entries(value)) {
      if (member !== undefined) image[key] = jsonImage(member)
    }
    return image
  }
  return value
}

/**
 * Whether a stored record payload is a pi-ai openai-codex OAuth credential of
 * the shape this plugin rotates: `{type:'oauth', access, refresh, expires}`
 * with optional extras (pi-ai stores `accountId` alongside — see
 * docs/DECISIONS.md D1). Structural on purpose: the seam treats the payload
 * as opaque, and only the fields rotation and propagation compare are read.
 * @param payload - the grant payload read from a record.
 * @returns true for rotatable OAuth credentials.
 */
export function isOAuthCredential(payload) {
  return payload !== null && typeof payload === 'object' && payload.type === 'oauth'
    && typeof payload.access === 'string' && payload.access !== ''
    && typeof payload.refresh === 'string' && payload.refresh !== ''
    && typeof payload.expires === 'number' && Number.isFinite(payload.expires)
}

/**
 * Whether a stored record is shaped the way this plugin shapes its own
 * records: a grant record whose payload is a rotatable OAuth credential. The
 * single predicate every conflict check runs on — a record that fails it is
 * FOREIGN (another integration's or a hand-written entry occupying the same
 * id space), and the engine must not silently overwrite it.
 * @param record - the stored record read from the credential seam, or undefined.
 * @returns true when the record carries this plugin's own shape.
 */
export function isShapedRecord(record) {
  return record !== undefined && record !== null && typeof record === 'object'
    && record.kind === 'grant' && isOAuthCredential(record.payload)
}

/**
 * Normalize an OAuth identity-hints object for storage: `{clientId,
 * idTokenHint?, loginHint?}` — only non-empty string members survive, and an
 * object without any valid member normalizes to undefined (no hints stored).
 * The hints describe what the flow ACTUALLY issued/observed (the app
 * registration's client id, a pre-fill hint); nothing is fabricated here.
 * @param hints - the candidate hints object (or anything else).
 * @returns the normalized hints, or undefined when there is nothing to store.
 */
export function normalizeOAuthHints(hints) {
  if (hints === null || typeof hints !== 'object' || Array.isArray(hints)) return undefined
  const out = {}
  if (typeof hints.clientId === 'string' && hints.clientId !== '') out.clientId = hints.clientId
  if (typeof hints.idTokenHint === 'string' && hints.idTokenHint !== '') out.idTokenHint = hints.idTokenHint
  if (typeof hints.loginHint === 'string' && hints.loginHint !== '') out.loginHint = hints.loginHint
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Translate a stored record into the credential pi-ai expects. Only the grant
 * half exists here: this plugin never stores api-key records.
 * @param record - the stored record, or undefined when nothing is stored.
 * @returns the pi-ai credential, or undefined for an absent record.
 */
export function toPiCredential(record) {
  if (record === undefined) return undefined
  return record.payload
}

/**
 * Translate a pi-ai credential into the record to store.
 * @param credential - what a login, import or refresh produced.
 * @returns the grant record carrying the credential verbatim.
 */
export function fromPiCredential(credential) {
  return { kind: 'grant', payload: jsonImage(credential) }
}
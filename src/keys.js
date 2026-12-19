/**
 * Record addressing for the carousel's credential-plane footprint.
 *
 * Everything this plugin stores lives in its own record scope so no other
 * plugin reads or writes it, and the one record it shares with the pi-ai
 * adapter family is the active `llm-pi-ai/openai-codex` grant it rotates
 * between per-account masters.
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation/keys
 */

import { randomBytes } from 'node:crypto'
import { credentialKey, isCredentialKeySegment } from '@deepseek-ai/dsh-credentials'

/**
 * The record scope every credential this plugin stores is written under. It
 * is the plugin's registered name; a record whose scope names no other owner
 * can only have been written by this plugin (dsh-credentials/src/types.ts:
 * the scope is the owner precisely so two plugins never read each other's
 * payload format).
 */
export const RECORD_SCOPE = 'chatgpt-codex-rotation'

/**
 * The record scope used before the identity rename to `chatgpt-codex-
 * rotation`. Live stores may still hold shaped records under it; the engine's
 * `migrateLegacyScope()` copies them into {@link RECORD_SCOPE} and removes
 * the old keys, so nothing has to be migrated by hand across a restart.
 */
export const LEGACY_RECORD_SCOPE = 'chatgpt-codex-carousel'

/** The id segment of the carousel state record. */
export const STATE_ID = 'state'

/**
 * The shared active record the pi-ai openai-codex route resolves on every
 * request (dsh-llm-pi-ai/src/auth.ts:29-38, `recordKeyFor`). The carousel
 * never stores anything else under this key; it only rotates its content.
 */
export const ACTIVE_RECORD = Object.freeze(credentialKey('llm-pi-ai', 'openai-codex'))

/**
 * One account's master record id prefix. A {@link CredentialKey} is exactly
 * two grammar-valid segments (dsh-credentials/src/index.ts,
 * `parseCredentialKey`), so the account address is `acct-<slug>` inside this
 * plugin's scope rather than a nested path; see docs/DECISIONS.md.
 */
export const MASTER_ID_PREFIX = 'acct-'

/** The credential key of one account's master record. */
export function accountRecordKey(slug) {
  return credentialKey(RECORD_SCOPE, `${MASTER_ID_PREFIX}${slug}`)
}

/** The credential key of the carousel state record. */
export function stateRecordKey() {
  return credentialKey(RECORD_SCOPE, STATE_ID)
}

/** A slug is a lowercase-hyphenated identifier so it composes into record ids. */
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/

/**
 * Whether a raw string is usable as an account slug (a record-id segment
 * suffix). Slugs are machine-generated; user-entered names never become slugs.
 * @param value - candidate slug.
 * @returns true when the slug composes into a valid master record id.
 */
export function isAccountSlug(value) {
  return typeof value === 'string' && SLUG_PATTERN.test(value) && isCredentialKeySegment(`${MASTER_ID_PREFIX}${value}`)
}

/**
 * Generate a fresh account slug: random, URL-safe, and always grammar-valid.
 * @returns a new slug; collisions are effectively impossible (48 random bits).
 */
export function newAccountSlug() {
  return `a${randomBytes(6).toString('hex')}`
}
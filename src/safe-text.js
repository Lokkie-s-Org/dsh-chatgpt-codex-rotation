/**
 * Centralised sensitive-data redaction for error text and log messages.
 *
 * One vocabulary, one redaction pass: every place that turns an unknown
 * failure into user-facing text or a log line goes through here, so token
 * values (Bearer credentials, `sk-*` keys, long opaque runs, e-mail-ish
 * strings) never leak by accident and machine codes stay stable across the
 * plugin (SEC-01, docs/DECISIONS.md).
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation/safe-text
 */

/**
 * The stable code vocabulary. A failure's own `code` is kept when it already
 * looks like one of these (or any `UPPER_SNAKE_CASE` machine code); anything
 * else collapses to {@link ERROR_CODES.OPERATION_FAILED}. Call sites that
 * know the operation better than the failure object may pass their own code
 * when wrapping (e.g. the import preview always uses `CODEX_IMPORT_FAILED`).
 */
export const ERROR_CODES = Object.freeze({
  BAD_NAME: 'BAD_NAME',
  BAD_PATH: 'BAD_PATH',
  OPERATION_FAILED: 'OPERATION_FAILED',
  CODEX_IMPORT_FAILED: 'CODEX_IMPORT_FAILED',
  USAGE_UNAVAILABLE: 'USAGE_UNAVAILABLE',
  ROTATION_FAILED: 'ROTATION_FAILED',
})

/** A machine code shape: UPPER_SNAKE_CASE, 3-64 characters. */
const STABLE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/

/**
 * Redact one unknown failure into `{text, code}`.
 *
 * Text rules (applied in order, then whitespace-collapsed to one line and
 * length-capped):
 * - `Bearer <value>` → `Bearer ***`
 * - `sk-<value>` keys → `sk-***`
 * - opaque runs of 20+ token characters (letters/digits/`+/_=.:-`) → `***`
 * - e-mail-ish addresses → `[email]`
 *
 * Code rule: the failure's own `code` when it is a non-empty string matching
 * the stable-code shape, else {@link ERROR_CODES.OPERATION_FAILED}.
 *
 * @param error - any thrown value (Error or not).
 * @param options.maxLen - text length cap after redaction (default 300).
 * @returns `{text, code}` — safe for UI surfacing and logs; never a token.
 */
export function redactErrorText(error, { maxLen = 300 } = {}) {
  const raw = String(error?.message ?? error ?? '')
  const text = raw
    .replace(/bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
    .replace(/[A-Za-z0-9][A-Za-z0-9+/_=.:-]{19,}/g, '***')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
  const code = typeof error?.code === 'string' && STABLE_CODE.test(error.code)
    ? error.code
    : ERROR_CODES.OPERATION_FAILED
  return { text: text === '' ? ERROR_CODES.OPERATION_FAILED : text, code }
}
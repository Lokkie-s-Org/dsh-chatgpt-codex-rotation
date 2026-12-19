/**
 * WhamUsageSource — the real UsageSource for the carousel router: server-truth
 * usage from `GET https://chatgpt.com/backend-api/wham/usage`.
 *
 * Authoritative shape (docs/usage-mechanics.md §1.1–§2, SPEC.md
 * 'Usage endpoint: confirmed shape'; codex-rs OpenAPI models
 * `RateLimitStatusPayload` / `RateLimitWindowSnapshot`):
 *
 * { plan_type: 'plus'|'pro'|..., 
 * rate_limit: { allowed, limit_reached,
 * primary_window?: RateLimitWindowSnapshot, // 5h sliding
 * secondary_window?: RateLimitWindowSnapshot },// weekly fixed
 * credits?, spend_control?, additional_rate_limits?, rate_limit_reached_type? }
 * window = { used_percent: 0–100, limit_window_seconds: 18000|604800,
 * reset_after_seconds, reset_at: Unix SECONDS }
 *
 * Conventions and decisions (docs/DECISIONS.md D17):
 * - Auth: Bearer = the account's OAuth `access` from its master credential.
 * SIWC tokens are rejected by this endpoint; the carousel is Codex-OAuth-only
 * (pi-ai flow), so compatibility holds.
 * - `ChatGPT-Account-Id: <credential.accountId>` header: backend-api
 * convention observed in prior art (dsh-chatgpt-sub); the endpoint may not
 * require it — sending it is harmless and disambiguates workspace accounts.
 * Assumption documented, verified only at integration smoke.
 * - Snapshot mapping: `used` = `used_percent` (PERCENTS, 0–100 — exact plan
 * caps are unpublished, so percentages are the routing currency);
 * `resetAt` = `reset_at` × 1000 (ms); `limit` stays null (informational only).
 * Windows map by `limit_window_seconds`: 18000 → '5h', 604800 → '7d'; an
 * unknown duration is logged and the window skipped.
 * - `planType` extension: the returned snapshot array carries an own
 * `planType` string property (in-process only — the router autofills
 * account metadata from it; arrays are never JSON-persisted here).
 * - `additional_rate_limits` (Team/Enterprise workspace limits): presence is
 * debug-logged; v1 does not route on them (a deliberate scope cut).
 * - Caching: per-accountId in-memory TTL 30 s (quota-mechanics §6.2 — Codex
 * CLI polls ~60 s, ≤5 accounts stays ≤10 req/min); any failure invalidates
 * the account's entry so the next check refetches.
 * - Failure policy: network error, timeout, non-200, unstable schema → null
 * (the router counts it toward degraded mode; the fallback policy is
 * optimistic send + reactive rotation — no local token accounting in v1).
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation/usage-client
 */

import { createHash } from 'node:crypto'
import { redactErrorText } from './safe-text.js'

/** The endpoint path on the Codex backend-api origin. Unofficial/unstable —
 * consumption contract, observed schema and degradation behavior:
 * docs/usage-mechanics.md §11. */
export const WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'

/** Known `limit_window_seconds` → router window ids. */
export const WINDOW_SECONDS = Object.freeze({ 18_000: '5h', 604_800: '7d' })

/** Defaults: ~5 s request timeout, 30 s per-account cache TTL. */
export const USAGE_CLIENT_DEFAULTS = Object.freeze({ timeoutMs: 5_000, cacheTtlMs: 30_000 })

/**
 * Map one `RateLimitWindowSnapshot` into a router snapshot entry.
 * @param window - the payload window object, or null/undefined.
 * @param logger - optional logger for unknown-duration skips.
 * @returns `{window:'5h'|'7d', limit:null, used, resetAt}` or undefined when
 * the window is absent or its duration is unrecognized.
 */
export function mapWindow(window, logger) {
  if (window === null || typeof window !== 'object') return undefined
  const id = WINDOW_SECONDS[window.limit_window_seconds]
  if (id === undefined) {
    logger?.debug?.(`chatgpt-codex-rotation: unknown limit_window_seconds ${String(window.limit_window_seconds)}; window skipped`)
    return undefined
  }
  if (typeof window.used_percent !== 'number' || !Number.isFinite(window.used_percent)) return undefined
  const resetAt = typeof window.reset_at === 'number' && Number.isFinite(window.reset_at)
    ? window.reset_at * 1000
    : null
  return { window: id, limit: null, used: window.used_percent, resetAt }
}

/**
 * Parse a `RateLimitStatusPayload` document into the router's snapshot form.
 * @param payload - the parsed JSON body.
 * @param logger - optional logger.
 * @returns `{windows, planType}` where `windows` is the snapshot array (with
 * an own `planType` property when the payload names a plan), or null when
 * the document carries no routable windows (missing/empty rate_limit).
 */
// Untrusted-input contract (docs/usage-mechanics.md §11): anything that
// cannot be shaped answers null — callers treat null as "usage unavailable".
export function parseWhamUsagePayload(payload, logger) {
  if (payload === null || typeof payload !== 'object') return null
  const rateLimit = payload.rate_limit
  if (rateLimit === null || typeof rateLimit !== 'object') return null
  const windows = []
  for (const key of ['primary_window', 'secondary_window']) {
    const mapped = mapWindow(rateLimit[key], logger)
    if (mapped !== undefined) windows.push(mapped)
  }
  if (windows.length === 0) return null
  if (Array.isArray(payload.additional_rate_limits) && payload.additional_rate_limits.length > 0) {
    logger?.debug?.('chatgpt-codex-rotation: workspace limits present (additional_rate_limits); not routed on in v1')
  }
  const planType = typeof payload.plan_type === 'string' && payload.plan_type !== '' ? payload.plan_type : undefined
  if (planType !== undefined) windows.planType = planType
  return { windows, planType }
}

/**
 * The real UsageSource: per-account wham/usage polling with an in-memory TTL
 * cache and a fail-soft contract (null on any uncertainty).
 */
export class WhamUsageSource {
  /**
   * @param options.logger - optional logger; token values never logged.
   * @param options.timeoutMs - per-request timeout (default 5 s).
   * @param options.cacheTtlMs - per-account cache TTL (default 30 s).
   * @param options.fetchImpl - injectable fetch for tests; defaults to globalThis.fetch.
   */
  constructor({ logger, timeoutMs = USAGE_CLIENT_DEFAULTS.timeoutMs, cacheTtlMs = USAGE_CLIENT_DEFAULTS.cacheTtlMs, fetchImpl } = {}) {
    this.logger = logger
    this.timeoutMs = timeoutMs
    this.cacheTtlMs = cacheTtlMs
    this.fetchImpl = fetchImpl ?? globalThis.fetch
    /** accountId → {result, at} — result is the snapshot array or null. */
    this.cache = new Map()
  }

  /**
   * Cache key: prefer the account id; otherwise a stable digest of the
   * access token (SEC-04) so two different tokens of the same length never
   * share a cache entry. The raw token never appears in the key.
   */
  cacheKey(credential) {
    if (typeof credential?.accountId === 'string' && credential.accountId !== '') return credential.accountId
    if (typeof credential?.access === 'string' && credential.access !== '') {
      const digest = createHash('sha256').update(credential.access).digest('hex').slice(0, 16)
      return `access:sha256-${digest}`
    }
    return 'anonymous'
  }

  /**
   * Drop every cached reading. The settings page's manual refresh button
   * calls this before re-reading so the operator sees fresh server truth.
   */
  clearCache() {
    this.cache.clear()
  }

  /**
   * One account's usage snapshot (router UsageSource contract).
   * @param credential - the account's master pi-ai credential.
   * @returns the snapshot array (own `planType` property when known), or null
   * when nothing routable could be determined.
   */
  async getUsage(credential) {
    if (credential === null || typeof credential !== 'object' || typeof credential.access !== 'string' || credential.access === '') {
      return null // no token to present; nothing to ask the server
    }
    const key = this.cacheKey(credential)
    const cached = this.cache.get(key)
    if (cached !== undefined && Date.now() - cached.at < this.cacheTtlMs) return cached.result
    let result
    try {
      result = await this.fetchUsage(credential)
    } catch (error) {
      this.logger?.debug?.(`chatgpt-codex-rotation: wham/usage request failed: ${redactErrorText(error).text}`)
      result = null
    }
    if (result === null) {
      // Failure policy: drop any stale entry so the next check refetches
      // fresh truth instead of serving an old success (or a cached failure).
      this.cache.delete(key)
    } else {
      this.cache.set(key, { result, at: Date.now() })
    }
    return result
  }

  /** The uncached request+parse path; throws on transport failure. */
  async fetchUsage(credential) {
    const headers = {
      authorization: `Bearer ${credential.access}`,
      accept: 'application/json',
    }
    if (typeof credential.accountId === 'string' && credential.accountId !== '') {
      headers['chatgpt-account-id'] = credential.accountId
    }
    // Unofficial endpoint: unparseable or failing payloads degrade per
    // docs/usage-mechanics.md §11 (null → reactive-only after the failure
    // threshold), never blocking the request.
    const response = await this.fetchImpl(WHAM_USAGE_URL, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!response.ok) {
      this.logger?.debug?.(`chatgpt-codex-rotation: wham/usage answered HTTP ${response.status}; treating as unavailable`)
      return null
    }
    let payload
    try {
      payload = await response.json()
    } catch {
      return null // unstable schema: body not JSON
    }
    const parsed = parseWhamUsagePayload(payload, this.logger)
    return parsed === null ? null : parsed.windows
  }
}
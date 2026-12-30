/**
 * The carousel router: proactive usage-cap routing and reactive quota-anomaly
 * handling on the pi-ai `openai-codex` route (Form A overlay).
 *
 * Both behaviors are Cordis waterfall listeners on the agent loop:
 *
 * - `agent/request` (dsh-agent-loop/src/agent.ts, prepareRequest): a listener
 * may adjust the call config but NOT provider/model/reasoningEffort (the
 * loop throws on a proposed change), so rotation happens strictly as a
 * side effect before the request is prepared. The listener passes the
 * config through untouched. In-flight requests are never touched: the
 * waterfall runs before dispatch, and the pi-ai adapter snapshots the
 * credential at stream start (dsh-llm-pi-ai/src/adapter.ts:414-418), so a
 * rotation between messages takes effect on the next request only.
 *
 * - Reactive failures: DSH 0.3's `agent/request-error` (agent.ts:530-545,
 * payload `{turn, step, provider, failure, retryPolicy, signal}`) and its
 * 0.4 replacement `agent/request-finish` (agent.ts:496-510, payload
 * `{turn, step, attemptId, config, reason, retryPolicy, signal}`, where the
 * route is `config.provider` and the failure is `reason.failure` only when
 * `reason.kind === 'error'`). Returning `{kind:'retry'}` continues the
 * loop (the 0.4 action type is `RequestFinishAction`); anything else falls
 * through to `LlmError.fromFailure(failure)`. Both listeners stay registered:
 * on a host that only emits one name, the other never fires. Cordis waterfalls
 * run listeners outermost-first and a listener that does not call `next()` vetoes the
 * rest of the chain (cordis lib/index.js, `waterfall`); registering with
 * `{prepend: true}` puts this plugin ahead of dsh-llm-retry's plain
 * listener, so a carousel rotation answers the failure immediately instead
 * of burning retry backoff (docs/DECISIONS.md D12-D14).
 *
 * UsageSource: the endpoint shape is confirmed (docs/usage-mechanics.md;
 * SPEC.md 'Usage endpoint: confirmed shape') and the real client lives in
 * src/usage-client.js (WhamUsageSource). Snapshot semantics are PERCENTS:
 * `used` is 0–100 (`used_percent` from wham/usage — exact plan token caps are
 * unpublished), thresholds are percentages, and the safety margin is baked
 * into the operator-tunable threshold instead of a second shave (DECISIONS
 * D17). When no source is wired the router runs degraded: checks are
 * unavailable, the degraded flag raises after the configured failure count,
 * and reactive rotation keeps working from quota anomalies alone.
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation/router
 */

import { isQuotaExceededError, LlmError } from '@deepseek-ai/dsh-llm'
import { redactErrorText } from './safe-text.js'

/** The harness route this plugin overlays (SPEC: Form A, one visible connection). */
export const OUR_ROUTE = 'openai-codex'

/**
 * One usage window of one account, as reported by a UsageSource.
 * Shape (confirmed form; see DECISIONS D15/D17):
 * `{window: '5h'|'7d', limit?: number|null, used: number, resetAt?: number|null}`
 * — `used` is a PERCENTAGE (0–100), `resetAt` epoch ms when known. The array
 * may carry an own `planType` string property (wham/usage plan_type extension;
 * in-process only, never persisted through it).
 */

/**
 * @typedef {Object} UsageWindowSnapshot
 * @property {'5h'|'7d'} window
 * @property {number|null|undefined} limit - server-reported plan limit, informational (null for wham/usage)
 * @property {number} used - percentage 0–100 of the window consumed
 * @property {number|null|undefined} resetAt - epoch ms of window reset
 */

/**
 * The usage-source abstraction. `getUsage` receives the account's current
 * pi-ai credential (master payload) and resolves one snapshot per window, or
 * null when the source has nothing to report for it. Rejections count toward
 * degraded mode.
 * @typedef {Object} UsageSource
 * @property {(credential: object) => Promise<UsageWindowSnapshot[]|null>} getUsage
 */

/**
 * Default routing thresholds in PERCENT used_percent (quota-mechanics §6.3:
 * 85% for the sliding 5h window — ~45 min buffer for reasoning-token variance;
 * 90% for the weekly window — larger, less volatile). Accounts may override
 * per window via state metadata `thresholds`; the margin is baked into these
 * numbers (no second shave — DECISIONS D17).
 */
export const DEFAULT_PERCENT_THRESHOLDS = Object.freeze({ '5h': 85, '7d': 90 })

/** Routing config knobs with their defaults. */
export const ROUTER_DEFAULTS = Object.freeze({
  usageTtlMs: 60_000,
  degradedAfterFailures: 3,
  usageSourceEnabled: true,
})

/**
 * The effective routing threshold for one window, in percent used: the
 * account's explicit `thresholds` override, else the plan default table, else
 * null — an unknown threshold must never read as "at cap".
 * @param meta - the account's state metadata (`thresholds?`, `plan?`).
 * @param window - the window id ('5h'|'7d').
 * @returns the percent threshold, or null.
 */
export function thresholdFor(meta, window) {
  const threshold = meta?.thresholds?.[window] ?? DEFAULT_PERCENT_THRESHOLDS[window]
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0 || threshold > 100) return null
  return threshold
}

/**
 * Build the unified "all limits exhausted" error the route surfaces instead
 * of a raw per-account quota failure.
 * @param resumeAt - epoch ms of the nearest known reset, when known.
 * @returns an LlmError (code `ACCOUNT_QUOTA`) with the recovery hint.
 */
export function unifiedQuotaError(resumeAt) {
  const when = typeof resumeAt === 'number' && Number.isFinite(resumeAt)
    ? ` Limits resume around ${new Date(resumeAt).toISOString()}.`
    : ''
  return new LlmError(
    `All ChatGPT Codex accounts have reached their usage limits.${when} The carousel will resume on the first account that recovers.`,
    'ACCOUNT_QUOTA',
  )
}

/**
 * Classify a request failure as the quota anomaly the carousel reacts to.
 * Per the operator's mechanics a 429/quota on this route is an anomaly
 * (a desync signal), not the normal switch trigger: the pi-ai stream layer
 * maps quota wording to code `QUOTA` and a leading 429/rate-limit wording to
 * `RATE_LIMIT` (dsh-llm-pi-ai/src/stream.ts, `classifyPiAiError`), and the
 * failure may also carry the provider HTTP status.
 * @param failure - the LlmFailure from a request-error / request-finish payload.
 * @returns true for quota/429 anomalies.
 */
export function isQuotaAnomaly(failure) {
  if (failure === null || typeof failure !== 'object') return false
  const message = String(failure.message ?? '')
  if (failure.code === 'QUOTA') return true
  if (isQuotaExceededError(message)) return true
  if (failure.status === 429) return true
  // dsh-llm-pi-ai@0.3 maps both a literal 429 and general rate-limit /
  // throttling wording to the code RATE_LIMIT (stream.ts:83,96), so the code
  // alone is the reliable signal — the message need not carry "429".
  // HTTP_429 covers adapters passing a raw HTTP code through (0.3
  // BuiltinLlmFailureCode allows `HTTP_${number}`).
  if (failure.code === 'RATE_LIMIT' || failure.code === 'HTTP_429') return true
  return false
}

/** Result marker: the usage source could not answer (degraded path). */
const UNAVAILABLE = Symbol('unavailable')

/**
 * The carousel router over one engine. Stateless between requests except
 * for the per-turn usage cache and the reactive-suspect set, both bounded
 * by the account order length.
 */
export class CarouselRouter {
  /**
   * @param options.engine - the carousel engine.
   * @param options.usageSource - a UsageSource, or null/undefined until the
   * real client lands (degraded mode).
   * @param options.config - running config object (values read per use;
   * volatile references tolerated).
   * @param options.logger - optional logger; token values never logged.
   */
  constructor({ engine, usageSource, config, logger }) {
    this.engine = engine
    this.usageSource = usageSource ?? null
    this.config = config ?? {}
    this.logger = logger
    // Per-turn usage cache: key `${slug}@${turn}` → {windows, at}. Entries
    // of previous turns are dropped when a new turn is seen (strategy in
    // DECISIONS D16).
    this.cache = new Map()
    this.cacheTurn = null
    // Accounts that answered with a quota anomaly during the current turn;
    // reactive rotation skips them until the next turn.
    this.suspects = new Set()
    this.suspectTurn = null
    this.consecutiveUsageFailures = 0
  }

  /** Config value read, tolerating volatile references and plain values. */
  knob(name) {
    const value = this.config[name]
    const plain = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
    return plain === undefined || plain === null ? ROUTER_DEFAULTS[name] : plain
  }

  log(level, message) {
    this.logger?.[level]?.(`chatgpt-codex-rotation: ${message}`)
  }

  /**
   * Attach all listeners with prepend priority so this plugin answers
   * before dsh-llm-retry's plain listener on the failure waterfall.
   * Both reactive event names are registered (DSH 0.3 emits
   * `agent/request-error`, DSH 0.4 emits `agent/request-finish`); the
   * unemitted name is harmless.
   * @param ctx - the plugin context.
   * @returns a disposer detaching all three.
   */
  attach(ctx) {
    const disposeRequest = ctx.on('agent/request', (payload, next) => this.onRequest(payload, next), { prepend: true })
    const disposeError = ctx.on('agent/request-error', (payload, next) => this.onRequestError(payload, next), { prepend: true })
    const disposeFinish = ctx.on('agent/request-finish', (payload, next) => this.onRequestFinish(payload, next), { prepend: true })
    return () => { disposeRequest(); disposeError(); disposeFinish() }
  }

  // ---------------------------------------------------------------------
  // Usage snapshot plumbing
  // ---------------------------------------------------------------------

  /**
   * One account's usage snapshot for the current decision, with the per-turn
   * TTL cache. Degraded-mode bookkeeping lives here: every unavailable read
   * counts, the flag raises at the configured threshold and clears on the
   * first success.
   * @param slug - the account slug.
   * @param turn - the agent turn driving the decision.
   * @returns the snapshot array, or {@link UNAVAILABLE}.
   */
  async snapshotFor(slug, turn) {
    if (this.cacheTurn !== turn) {
      this.cache = new Map()
      this.cacheTurn = turn
    }
    const cacheKey = `${slug}@${turn}`
    const ttlMs = this.knob('usageTtlMs')
    const cached = this.cache.get(cacheKey)
    if (cached !== undefined && Date.now() - cached.at < ttlMs) return cached.windows
    // The knob is checked per read: the operator can switch the source off
    // at runtime, and an intentionally-disabled source reads as unavailable.
    if (this.usageSource === null || !this.knob('usageSourceEnabled')) return this.recordUsageFailure(slug, UNAVAILABLE)
    let windows
    try {
      const master = await this.engine.readMaster(slug)
      windows = await this.usageSource.getUsage(master ?? {})
    } catch (error) {
      return this.recordUsageFailure(slug, error)
    }
    if (windows === null || windows === undefined) return this.recordUsageFailure(slug, UNAVAILABLE)
    // Success: clear degraded state and the failure streak.
    this.consecutiveUsageFailures = 0
    const state = await this.engine.readState()
    if (state.degraded) await this.engine.patchState({ degraded: false })
    this.cache.set(cacheKey, { windows, at: Date.now() })
    return windows
  }

  /** Count one unavailable read and raise the degraded flag at threshold. */
  async recordUsageFailure(slug, error) {
    this.consecutiveUsageFailures += 1
    const threshold = this.knob('degradedAfterFailures')
    if (this.consecutiveUsageFailures === threshold) {
      const state = await this.engine.readState()
      if (!state.degraded) await this.engine.patchState({ degraded: true })
      this.log('warn', `usage source unavailable ${threshold} times in a row; running reactively (degraded mode)`)
    }
    if (error !== UNAVAILABLE) {
      this.log('debug', `usage check for "${slug}" failed: ${redactErrorText(error).text}`)
    }
    return UNAVAILABLE
  }

  /** Whether a snapshot reading has any window at its routing threshold. */
  cappedWindows(windows, meta) {
    const capped = []
    for (const entry of Array.isArray(windows) ? windows : []) {
      if (entry === null || typeof entry !== 'object') continue
      const threshold = thresholdFor(meta, entry.window)
      if (threshold !== null && typeof entry.used === 'number' && entry.used >= threshold) capped.push(entry)
    }
    return capped
  }

  /** Nearest known reset across a snapshot's windows. */
  nearestResetAt(windows) {
    const resets = (Array.isArray(windows) ? windows : [])
      .map(entry => entry?.resetAt)
      .filter(value => typeof value === 'number' && Number.isFinite(value))
    return resets.length === 0 ? null : Math.min(...resets)
  }

  /**
   * Plan autofill: the first successful snapshot for an account whose state
   * metadata has no `plan` records the usage endpoint's `plan_type` (the
   * snapshot array's own `planType` extension). Plan drives nothing by itself
   * in v1 — thresholds come from explicit metadata or the default percent
   * table — but the Settings page and future plan-specific defaults need it.
   * @param slug - the account slug.
   * @param windows - a successful snapshot array.
   */
  async autofillPlan(slug, windows) {
    const planType = Array.isArray(windows) ? windows.planType : undefined
    if (typeof planType !== 'string' || planType === '') return
    const state = await this.engine.readState()
    const meta = state.accounts[slug]
    if (meta === undefined || meta.plan !== undefined) return
    await this.engine.patchState({ accounts: { ...state.accounts, [slug]: { ...meta, plan: planType } } })
    this.log('info', `account "${slug}" plan auto-filled from the usage endpoint: ${planType}`)
  }

  // ---------------------------------------------------------------------
  // Proactive: agent/request
  // ---------------------------------------------------------------------

  /**
   * The request listener. Passes the config through untouched (provider,
   * model and reasoning effort must not change here — the loop throws on a
   * proposal) and performs rotation only as a side effect.
   */
  async onRequest({ turn, signal }, next) {
    const config = await next()
    if (signal.aborted) return config
    if (config === null || typeof config !== 'object' || config.provider !== OUR_ROUTE) return config
    try {
      await this.ensureCapacity(turn)
    } catch (error) {
      // The unified exhaustion error is deliberate: fail the request with
      // the route-level message instead of spending a request on a capped
      // account. Anything else is a bookkeeping surprise — log and proceed.
      if (error instanceof LlmError && error.code === 'ACCOUNT_QUOTA') throw error
      this.log('warn', `proactive usage check failed open: ${redactErrorText(error).text}`)
    }
    return config
  }

  /**
   * The per-turn capacity decision. When the exhausted flag is set, scans
   * the user's order for the first recovered account (resume on the first
   * subscription that rolled back, ties broken by user order).
   * Otherwise checks the active account and chains to the next available
   * account while caps are reached, bounded by the order length.
   */
  async ensureCapacity(turn) {
    let state = await this.engine.readState()
    if (state.order.length === 0 || state.activeId === null) return

    if (state.exhausted !== null) {
      // Recovery scan: first account in user order without any capped window.
      let answered = false
      for (const slug of state.order) {
        const windows = await this.snapshotFor(slug, turn)
        if (windows === UNAVAILABLE) continue
        answered = true
        await this.autofillPlan(slug, windows)
        if (this.cappedWindows(windows, state.accounts[slug]).length === 0) {
          await this.engine.rotateTo(slug)
          await this.engine.patchState({ exhausted: null })
          this.log('info', `carousel resumed on account "${slug}"`)
          return
        }
      }
      if (!answered) {
        // No server truth at all (degraded): stay optimistic — the request
        // proceeds and the reactive path covers anomalies.
        return
      }
      // Still exhausted everywhere: keep the flag, fail fast with the hint.
      throw unifiedQuotaError(state.exhausted.resumeAt ?? null)
    }

    // Accounts already found capped during this decision: the chain never
    // revisits them, so exhaustion is detected after one pass over the order.
    const tried = new Set()
    let resumeAt = null
    for (let attempts = 0; attempts < state.order.length; attempts += 1) {
      const slug = state.activeId
      const meta = state.accounts[slug]
      const windows = await this.snapshotFor(slug, turn)
      if (windows === UNAVAILABLE) return // degraded: optimistic send, reactive path covers anomalies
      await this.autofillPlan(slug, windows)
      const capped = this.cappedWindows(windows, meta)
      if (capped.length === 0) return // capacity available on the active account
      tried.add(slug)
      const reset = this.nearestResetAt(capped)
      resumeAt = resumeAt === null ? reset : (reset === null ? resumeAt : Math.min(resumeAt, reset))
      const candidate = await this.engine.nextAvailableAfter(slug, new Set([...tried, ...this.suspectsForTurn(turn)]))
      if (candidate === null) {
        await this.engine.patchState({ exhausted: { resumeAt } })
        throw unifiedQuotaError(resumeAt)
      }
      await this.engine.rotateTo(candidate)
      this.log('info', `account "${slug}" reached its usage cap; rotated to "${candidate}"`)
      state = await this.engine.readState()
    }
  }

  /** The suspect set valid for one turn (reset when the turn advances). */
  suspectsForTurn(turn) {
    if (this.suspectTurn !== turn) {
      this.suspects = new Set()
      this.suspectTurn = turn
    }
    return this.suspects
  }

  // ---------------------------------------------------------------------
  // Reactive: agent/request-error (DSH 0.3) / agent/request-finish (DSH 0.4)
  // ---------------------------------------------------------------------

  /**
   * The DSH 0.3 error listener (`agent/request-error`: top-level
   * `provider` + `failure`). Adapts the payload onto the shared reactive
   * core; see {@link onRequestFinish} for the 0.4 equivalent.
   */
  async onRequestError({ turn, provider, failure, signal }, next) {
    return this.reactToQuotaAnomaly({ turn, provider, failure, signal }, next)
  }

  /**
   * The DSH 0.4 finish listener (`agent/request-finish`: route in
   * `config.provider`, failure in `reason.failure` when
   * `reason.kind === 'error'`). Non-error finishes (stop, tool-calls,
   * max-tokens) and aborts pass through untouched — only a genuine error
   * finish can be a quota anomaly. Returning `{kind:'retry'}` discards the
   * attempt and resends the step's request; the rotation below has already
   * changed the active credential, so the resend uses the new account.
   */
  async onRequestFinish({ turn, config, reason, signal }, next) {
    if (signal?.aborted) return next()
    if (config?.provider !== OUR_ROUTE) return next()
    if (reason?.kind !== 'error') return next()
    return this.reactToQuotaAnomaly({ turn, provider: config.provider, failure: reason.failure, signal }, next)
  }

  /**
   * Shared reactive core for both failure-event shapes. Quota anomalies on
   * this route rotate immediately and answer `{kind:'retry'}` (vetoing
   * dsh-llm-retry's backoff — the rotation already changed the credential, a
   * delay would only stall the turn); any other failure passes through the
   * chain untouched. With no candidate left the unified exhaustion error is
   * thrown instead of the raw per-account failure (the loop fails the turn
   * with whatever the waterfall throws).
   */
  async reactToQuotaAnomaly({ turn, provider, failure, signal }, next) {
    if (signal?.aborted) return next()
    if (provider !== OUR_ROUTE) return next()
    const state = await this.engine.readState()
    if (state.order.length === 0 || state.activeId === null) return next()
    if (!isQuotaAnomaly(failure)) return next()

    // An anomaly: log it as a calibration suspect, skip the account for the
    // rest of the turn, and rotate by user order.
    this.log('warn', `quota anomaly on route "${provider}" (code ${String(failure?.code ?? 'unknown')}) — account "${state.activeId}" marked suspect`)
    const suspects = this.suspectsForTurn(turn)
    suspects.add(state.activeId)
    const candidate = await this.engine.nextAvailableAfter(state.activeId, suspects)
    if (candidate !== null) {
      await this.engine.rotateTo(candidate)
      this.log('info', `rotated to "${candidate}" after the quota anomaly; retrying immediately`)
      return { kind: 'retry' }
    }
    // Nothing left to try: record exhaustion and surface the unified error.
    const resumeAt = state.exhausted?.resumeAt ?? null
    await this.engine.patchState({ exhausted: { resumeAt } })
    throw unifiedQuotaError(resumeAt)
  }
}

/**
 * A test double UsageSource: answers from a script function or a slug-keyed
 * table; supports scripted rejections and nulls for the degraded path.
 */
export class MockUsageSource {
  /**
   * @param options.script - `(credential, callIndex) => snapshot|null|throw`.
   * @param options.byAccountId - convenience table keyed by credential
   * `accountId`; a missing entry answers null.
   */
  constructor({ script, byAccountId } = {}) {
    this.script = script
    this.byAccountId = byAccountId
    this.calls = []
  }

  async getUsage(credential) {
    this.calls.push(credential)
    if (this.script !== undefined) return this.script(credential, this.calls.length - 1)
    const snapshot = this.byAccountId?.[credential?.accountId]
    return snapshot === undefined ? null : snapshot
  }
}
/**
 * ChatGPT Codex carousel — settings bridge (host half).
 *
 * Serves the bundle's Web settings UI through the Typert Remote gateway: a
 * `chatgptCodexRotation` namespace (vm-session-toolkit precedent) with the
 * live carousel state, the account management operations, usage snapshots
 * and the per-account sign-in attempt relay.
 *
 * Flow-launch semantics (DECISIONS D18): `ctx.authorization` is host-only
 * and its `begin()` caller owns the interaction surface, so the bridge
 * launches our registered account flow itself — notices append to a per-slug
 * attempt record, prompts park as a pending deferred the client answers via
 * `answerAccountLoginPrompt`, cancellation goes through the attempt's
 * AbortController + `authorization.cancel(key)`. The client polls the attempt
 * state (~1 s while active); commit completion is additionally observable
 * through the runtime-forwarded `credentials/record-updated` event.
 *
 * Wire safety: no token value ever crosses this module — statuses carry
 * names, plans, thresholds, account identifiers, expiry instants and runtime
 * flags only; the import preview exposes the account identifier and expiry so
 * the operator can confirm which subscription a file belongs to, never its
 * tokens.
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation/bridge
 */

import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { accountRecordKey, isAccountSlug, newAccountSlug } from './keys.js'
import { registerAccountLoginFlow } from './login.js'
import { importAccount, importCodexAuthFile } from './codex-import.js'
import { ROUTER_DEFAULTS } from './router.js'

/** Wire namespace and Cordis service key of the settings bridge. */
export const BRIDGE_REMOTE_NS = 'chatgptCodexRotation'

/** Remote method names this namespace serves; also the gateway's markers. */
export const BRIDGE_METHODS = Object.freeze([
  'status',
  'getUsage',
  'beginAccountLogin',
  'getAccountLoginState',
  'answerAccountLoginPrompt',
  'cancelAccountLogin',
  'removeAccount',
  'renameAccount',
  'reorderAccounts',
  'setThresholds',
  'previewCodexImport',
  'importCodexAuth',
  'pruneOrphanMasters',
])

/** How many notices one attempt keeps for the UI (oldest dropped first). */
const NOTICE_HISTORY_CAP = 30

/** Error type for bridge operation failures; `code` is stable for the UI. */
export class BridgeError extends Error {
  /**
   * @param message - human-readable description; never contains token values.
   * @param code - stable machine code (BAD_SLUG, NO_ACCOUNT, ...).
   */
  constructor(message, code) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}

/** Read one configuration field, tolerating volatile references. */
function readConfigField(config, field, fallback) {
  const value = config?.[field]
  const plain = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  return plain === undefined || plain === null ? fallback : plain
}

/** A safe one-line description of an unknown failure (never a token). */
function safeErrorText(error) {
  return String(error?.message ?? error).slice(0, 300)
}

/** Validate a display name supplied by the client. */
function validateName(name) {
  const text = typeof name === 'string' ? name.trim() : ''
  if (text === '' || text.length > 80) {
    throw new BridgeError('the account name must be 1-80 characters', 'BAD_NAME')
  }
  return text
}

/** Map an engine error onto the bridge's error type, keeping its code. */
function asBridgeError(error) {
  if (error instanceof BridgeError) return error
  const code = typeof error?.code === 'string' ? error.code : 'OPERATION_FAILED'
  return new BridgeError(safeErrorText(error), code)
}

/**
 * Build the bridge face over one engine. Every method takes a single options
 * object (the wire convention of the toolkit gateway) and answers plain JSON;
 * failures throw {@link BridgeError} whose message is UI-safe.
 * @param options.engine - the carousel engine.
 * @param options.ctx - the plugin context (needs `authorization` for logins).
 * @param options.usageSource - the wired UsageSource or null (degraded).
 * @param options.config - the running configuration (knob reporting).
 * @param options.logger - optional host logger.
 * @param options.modelsFactory - optional test substitute for the login models.
 * @returns the namespace's handler object.
 */
export function createCarouselBridge({ engine, ctx, usageSource, config, logger, modelsFactory }) {
  /** slug → attempt record while a sign-in runs (and shortly after). */
  const attempts = new Map()

  const log = (level, message) => logger?.[level]?.(`chatgpt-codex-rotation: ${message}`)

  // -----------------------------------------------------------------------
  // State reads
  // -----------------------------------------------------------------------

  /**
   * The full settings-page snapshot: order, active id, per-account metadata
   * (name, plan, thresholds, credential expiry instant, account identifier —
   * no token values), runtime flags, live sign-in attempts, the routing
   * knobs and the read-only route-conflict scan (`conflicts`: record keys
   * held by foreign entries — the page renders a guidance notice for them;
   * detection itself never mutates). Also runs the idempotent orphan-master
   * pruning as read maintenance and reports how many it deleted.
   */
  async function status() {
    const prunedCount = await engine.pruneOrphanMasters()
    const conflicts = await engine.detectRouteConflicts()
    const state = await engine.readState()
    const accounts = {}
    await Promise.all(state.order.map(async (slug) => {
      const meta = state.accounts[slug] ?? {}
      let expires = null
      let hasCredential = false
      let accountId = null
      try {
        const master = await engine.readMaster(slug)
        if (master !== undefined) {
          hasCredential = true
          expires = typeof master.expires === 'number' ? master.expires : null
          // The account identifier: lets the page surface two entries
          // that collapsed onto one underlying ChatGPT account. Not a token.
          accountId = typeof master.accountId === 'string' && master.accountId !== '' ? master.accountId : null
        }
      } catch {
        // An unreadable master reads as "no credential" on the page; the
        // engine surfaces real failures through its own operations.
      }
      accounts[slug] = {
        name: meta.name ?? slug,
        plan: meta.plan ?? null,
        thresholds: meta.thresholds ?? null,
        expires,
        hasCredential,
        accountId,
      }
    }))
    return {
      order: [...state.order],
      activeId: state.activeId,
      accounts,
      exhausted: state.exhausted,
      degraded: state.degraded,
      prunedCount,
      conflicts,
      attempts: [...attempts.values()].map(attempt => ({
        slug: attempt.slug,
        phase: attempt.phase,
        pendingPrompt: attempt.pendingPrompt === null ? null : attempt.pendingPrompt.kind,
      })),
      knobs: {
        usageSourceEnabled: readConfigField(config, 'usageSourceEnabled', true),
        usageTtlMs: readConfigField(config, 'usageTtlMs', ROUTER_DEFAULTS.usageTtlMs),
        degradedAfterFailures: readConfigField(config, 'degradedAfterFailures', 3),
      },
    }
  }

  /**
   * One server-truth usage reading per account (wham/usage percentages).
   * `forceRefresh` clears the client cache first (the page's refresh button).
   * @param options - `{forceRefresh?: boolean}`.
   */
  async function getUsage(options) {
    const enabled = readConfigField(config, 'usageSourceEnabled', true)
    if (usageSource === null || usageSource === undefined || !enabled) return { available: false }
    if (options?.forceRefresh === true) usageSource.clearCache?.()
    const state = await engine.readState()
    const accounts = {}
    for (const slug of state.order) {
      let master
      try {
        master = await engine.readMaster(slug)
      } catch {
        master = undefined
      }
      let windows = null
      try {
        windows = await usageSource.getUsage(master ?? {})
      } catch {
        windows = null
      }
      accounts[slug] = windows === null || windows === undefined
        ? null
        : windows.map(entry => ({ window: entry?.window, used: entry?.used ?? null, resetAt: entry?.resetAt ?? null }))
    }
    return { available: true, accounts, degraded: state.degraded }
  }

  // -----------------------------------------------------------------------
  // Sign-in attempts (D18 relay)
  // -----------------------------------------------------------------------

  /** Require the host authorization service for login operations. */
  function requireAuthorization() {
    const authorization = ctx?.authorization
    if (authorization === undefined || typeof authorization.begin !== 'function') {
      throw new BridgeError('the authorization service is not available on this Host', 'NO_AUTHORIZATION')
    }
    return authorization
  }

  /** Build the interaction surface that relays one attempt to the client. */
  function attemptInteraction(attempt) {
    return {
      notify: (notice) => {
        if (notice === null || typeof notice !== 'object') return
        attempt.notices.push({
          message: String(notice.message ?? ''),
          ...(typeof notice.url === 'string' ? { url: notice.url } : {}),
          ...(typeof notice.code === 'string' ? { code: notice.code } : {}),
          at: Date.now(),
        })
        if (attempt.notices.length > NOTICE_HISTORY_CAP) attempt.notices.shift()
      },
      prompt: (prompt) => {
        if (prompt === null || typeof prompt !== 'object') return Promise.reject(new BridgeError('the flow asked a malformed question', 'BAD_PROMPT'))
        attempt.pendingPrompt = {
          kind: prompt.kind === 'select' || prompt.kind === 'secret' ? prompt.kind : 'text',
          message: String(prompt.message ?? ''),
          ...(Array.isArray(prompt.options) ? { options: prompt.options.map(option => ({ id: String(option.id), label: String(option.label ?? option.id) })) } : {}),
          ...(typeof prompt.placeholder === 'string' ? { placeholder: prompt.placeholder } : {}),
        }
        return new Promise((resolve, reject) => {
          attempt.resolvePrompt = resolve
          attempt.rejectPrompt = reject
        })
      },
    }
  }

  /** Release an attempt's pending prompt and flow registration. */
  function settleAttempt(attempt) {
    if (attempt.rejectPrompt !== null) {
      const reject = attempt.rejectPrompt
      attempt.resolvePrompt = null
      attempt.rejectPrompt = null
      attempt.pendingPrompt = null
      reject(new BridgeError('the sign-in attempt ended', 'CANCELLED'))
    }
    attempt.pendingPrompt = null
    try {
      attempt.disposeFlow?.()
    } catch {
      // A flow that refuses withdrawal at settle time is a Host bug; the
      // attempt outcome is already decided and must not fail because of it.
    }
    attempt.disposeFlow = undefined
  }

  /** The client-facing view of one attempt. */
  function attemptView(attempt) {
    return {
      slug: attempt.slug,
      phase: attempt.phase,
      notices: attempt.notices.map(notice => ({ ...notice })),
      pendingPrompt: attempt.pendingPrompt === null ? null : { ...attempt.pendingPrompt },
      error: attempt.error,
      startedAt: attempt.startedAt,
    }
  }

  /**
   * Start (or re-start) the sign-in flow for one account slug. A missing
   * slug generates a fresh one; an existing slug re-authenticates that
   * account in place. The flow's prompts (display name, method select,
   * manual code) reach the client through the parked-prompt relay.
   * @param options - `{slug?: string}`.
   */
  async function beginAccountLogin(options) {
    const authorization = requireAuthorization()
    let slug = typeof options?.slug === 'string' ? options.slug.trim() : ''
    if (slug === '') slug = newAccountSlug()
    if (!isAccountSlug(slug)) throw new BridgeError(`"${slug}" is not a valid account slug`, 'BAD_SLUG')
    const running = attempts.get(slug)
    if (running !== undefined && running.phase === 'running') {
      throw new BridgeError(`a sign-in attempt for "${slug}" is already running`, 'ALREADY_RUNNING')
    }
    const controller = new AbortController()
    const attempt = {
      slug, phase: 'running', notices: [], pendingPrompt: null,
      resolvePrompt: null, rejectPrompt: null, error: null,
      controller, disposeFlow: undefined, startedAt: Date.now(),
    }
    attempts.set(slug, attempt)
    let disposeFlow
    try {
      disposeFlow = registerAccountLoginFlow(ctx, engine, {
        slug,
        ...(modelsFactory === undefined ? {} : { modelsFactory }),
      })
    } catch (error) {
      // DUPLICATE_FLOW: a previous attempt of this slug is still registered
      // (settle runs after begin()); surface it as already-running.
      attempts.delete(slug)
      throw asBridgeError(error)
    }
    attempt.disposeFlow = disposeFlow
    const key = accountRecordKey(slug)
    authorization.begin({
      key,
      signal: controller.signal,
      interaction: attemptInteraction(attempt),
    }).then((outcome) => {
      attempt.phase = outcome.status === 'authorized' ? 'authorized' : 'cancelled'
      settleAttempt(attempt)
      log('info', `account "${slug}" sign-in ${attempt.phase}`)
    }).catch((error) => {
      attempt.phase = 'failed'
      attempt.error = safeErrorText(error)
      settleAttempt(attempt)
      log('warn', `account "${slug}" sign-in failed: ${attempt.error}`)
    })
    return attemptView(attempt)
  }

  /**
   * The current view of one sign-in attempt (phase, notice history, pending
   * prompt). The page polls this while an attempt is active.
   * @param options - `{slug: string}`.
   */
  async function getAccountLoginState(options) {
    const slug = typeof options?.slug === 'string' ? options.slug : ''
    const attempt = attempts.get(slug)
    if (attempt === undefined) throw new BridgeError(`no sign-in attempt for "${slug}"`, 'NO_ATTEMPT')
    return attemptView(attempt)
  }

  /**
   * Answer the prompt currently parked by one attempt.
   * @param options - `{slug: string, value: string}`.
   */
  async function answerAccountLoginPrompt(options) {
    const slug = typeof options?.slug === 'string' ? options.slug : ''
    const attempt = attempts.get(slug)
    if (attempt === undefined || attempt.pendingPrompt === null || attempt.resolvePrompt === null) {
      throw new BridgeError(`no question is waiting for "${slug}"`, 'NO_PENDING_PROMPT')
    }
    const value = typeof options?.value === 'string' ? options.value : ''
    const resolve = attempt.resolvePrompt
    attempt.resolvePrompt = null
    attempt.rejectPrompt = null
    attempt.pendingPrompt = null
    resolve(value)
    return attemptView(attempt)
  }

  /**
   * Withdraw one running sign-in attempt.
   * @param options - `{slug: string}`.
   */
  async function cancelAccountLogin(options) {
    const slug = typeof options?.slug === 'string' ? options.slug : ''
    const attempt = attempts.get(slug)
    if (attempt === undefined || attempt.phase !== 'running') {
      throw new BridgeError(`no running sign-in attempt for "${slug}"`, 'NO_ATTEMPT')
    }
    attempt.controller.abort()
    try {
      ctx.authorization?.cancel?.(accountRecordKey(slug))
    } catch {
      // The abort signal already carries the withdrawal; a refusing cancel
      // surface must not turn the operator's click into a failure.
    }
    return attemptView(attempt)
  }

  // -----------------------------------------------------------------------
  // Account management
  // -----------------------------------------------------------------------

  /**
   * Remove one account (master record + order); the engine promotes the
   * successor when the removed account was active.
   * @param options - `{slug: string}`.
   */
  async function removeAccount(options) {
    const slug = typeof options?.slug === 'string' ? options.slug : ''
    try {
      await engine.removeAccount(slug)
    } catch (error) {
      throw asBridgeError(error)
    }
    return status()
  }

  /**
   * Rename one account.
   * @param options - `{slug: string, name: string}`.
   */
  async function renameAccount(options) {
    const slug = typeof options?.slug === 'string' ? options.slug : ''
    const name = validateName(options?.name)
    try {
      await engine.renameAccount(slug, name)
    } catch (error) {
      throw asBridgeError(error)
    }
    return status()
  }

  /**
   * Rewrite the carousel order (must be a permutation of the current one).
   * @param options - `{order: string[]}`.
   */
  async function reorderAccounts(options) {
    const order = options?.order
    if (!Array.isArray(order) || order.some(slug => typeof slug !== 'string')) {
      throw new BridgeError('the new order must be a list of account slugs', 'BAD_ORDER')
    }
    try {
      await engine.reorder(order)
    } catch (error) {
      throw asBridgeError(error)
    }
    return status()
  }

  /**
   * Set or clear one account's routing thresholds (integer percents 1-100;
   * null clears a window back to the plan default).
   * @param options - `{slug: string, thresholds: {'5h'?: number|null, '7d'?: number|null}}`.
   */
  async function setThresholds(options) {
    const slug = typeof options?.slug === 'string' ? options.slug : ''
    try {
      await engine.setThresholds(slug, options?.thresholds)
    } catch (error) {
      throw asBridgeError(error)
    }
    return status()
  }

  // -----------------------------------------------------------------------
  // ~/.codex/auth.json import (explicit confirmation required)
  // -----------------------------------------------------------------------

  /**
   * Parse an auth file WITHOUT importing it, for the confirmation dialog:
   * the account identifier and expiry instant only — token values stay in
   * the host process.
   * @param options - `{filePath: string}`.
   */
  async function previewCodexImport(options) {
    const filePath = typeof options?.filePath === 'string' ? options.filePath : ''
    if (filePath === '') throw new BridgeError('a file path is required', 'BAD_PATH')
    let credential
    try {
      credential = await importCodexAuthFile(filePath)
    } catch (error) {
      throw new BridgeError(safeErrorText(error), 'CODEX_IMPORT_FAILED')
    }
    return {
      accountId: typeof credential.accountId === 'string' ? credential.accountId : null,
      expires: typeof credential.expires === 'number' ? credential.expires : null,
      hasRefreshToken: true,
    }
  }

  /**
   * Import an auth file as a new account. Requires the client's explicit
   * confirmation (`confirm: true`) — the file is password-equivalent and the
   * Codex CLI may race-refresh the same subscription (SPEC risk register).
   * @param options - `{filePath: string, name: string, confirm: boolean}`.
   */
  async function importCodexAuth(options) {
    const filePath = typeof options?.filePath === 'string' ? options.filePath : ''
    if (filePath === '') throw new BridgeError('a file path is required', 'BAD_PATH')
    if (options?.confirm !== true) {
      throw new BridgeError('the import must be explicitly confirmed', 'CONFIRM_REQUIRED')
    }
    const name = validateName(options?.name)
    try {
      return await importAccount(engine, { filePath, name })
    } catch (error) {
      throw asBridgeError(error)
    }
  }

  /**
   * Prune orphan `acct-*` master records not named by the state, on demand.
   * Idempotent maintenance hook for future settings wiring (no UI button yet);
   * status() already runs it on every read.
   * @returns `{ pruned: number }`.
   */
  async function pruneOrphanMasters() {
    return { pruned: await engine.pruneOrphanMasters() }
  }

  return {
    status,
    getUsage,
    beginAccountLogin,
    getAccountLoginState,
    answerAccountLoginPrompt,
    cancelAccountLogin,
    removeAccount,
    renameAccount,
    reorderAccounts,
    setThresholds,
    previewCodexImport,
    importCodexAuth,
    pruneOrphanMasters,
  }
}

/**
 * The Remote gateway: one direct-mode endpoint per bridge method under the
 * namespace. Same decorator technique as the toolkit (no decorator syntax —
 * the protocol's `Remote` marker applied through a synthetic initializer
 * context).
 */
export class CarouselRemoteGateway extends TypertRemoteService {
  /**
   * @param ctx - the plugin context; registers this service under the namespace.
   * @param bridge - the bridge object from {@link createCarouselBridge}.
   */
  constructor(ctx, bridge) {
    super(ctx, BRIDGE_REMOTE_NS)
    this.bridge = bridge
  }

  /** Carousel status snapshot. @see createCarouselBridge */
  status(options) { return this.bridge.status(options) }
  /** Usage snapshots per account. @see createCarouselBridge */
  getUsage(options) { return this.bridge.getUsage(options) }
  /** Start one account sign-in. @see createCarouselBridge */
  beginAccountLogin(options) { return this.bridge.beginAccountLogin(options) }
  /** One attempt's client view. @see createCarouselBridge */
  getAccountLoginState(options) { return this.bridge.getAccountLoginState(options) }
  /** Answer a parked prompt. @see createCarouselBridge */
  answerAccountLoginPrompt(options) { return this.bridge.answerAccountLoginPrompt(options) }
  /** Withdraw a running attempt. @see createCarouselBridge */
  cancelAccountLogin(options) { return this.bridge.cancelAccountLogin(options) }
  /** Remove one account. @see createCarouselBridge */
  removeAccount(options) { return this.bridge.removeAccount(options) }
  /** Rename one account. @see createCarouselBridge */
  renameAccount(options) { return this.bridge.renameAccount(options) }
  /** Rewrite the order. @see createCarouselBridge */
  reorderAccounts(options) { return this.bridge.reorderAccounts(options) }
  /** Set/clear thresholds. @see createCarouselBridge */
  setThresholds(options) { return this.bridge.setThresholds(options) }
  /** Parse an auth file for confirmation. @see createCarouselBridge */
  previewCodexImport(options) { return this.bridge.previewCodexImport(options) }
  /** Import an auth file with confirmation. @see createCarouselBridge */
  importCodexAuth(options) { return this.bridge.importCodexAuth(options) }
  /** Prune orphan master records on demand. @see createCarouselBridge */
  pruneOrphanMasters() { return this.bridge.pruneOrphanMasters() }
}

/**
 * Apply the standard method decorator to one prototype method without
 * decorator syntax (toolkit precedent).
 * @param prototype - the gateway class prototype.
 * @param method - the public instance method name (also its endpoint name).
 */
function markRemoteMethod(prototype, method) {
  const initializers = []
  const context = {
    kind: 'method',
    name: method,
    static: false,
    private: false,
    addInitializer(initializer) { initializers.push(initializer) },
    access: {
      has: (target) => method in target,
      get: (target) => target[method],
    },
  }
  Remote(method)(prototype[method], context)
  const receiver = Object.create(prototype)
  for (const initialize of initializers) initialize.call(receiver)
}

for (const method of BRIDGE_METHODS) markRemoteMethod(CarouselRemoteGateway.prototype, method)

/**
 * Install the gateway service into the plugin context. Duplicate
 * registration (a remount that outran teardown) is logged and skipped.
 * @param ctx - the plugin context.
 * @param bridge - the bridge object from {@link createCarouselBridge}.
 * @param logger - optional host logger.
 * @returns undefined — valid as a cordis effect result: the gateway registers
 * itself on ctx (fiber-scoped, torn down with the plugin), so callers have
 * nothing extra to dispose. A failed install is logged and leaves the rest of
 * the plugin mounted (degraded: no settings bridge).
 */
export function installCarouselRemote(ctx, bridge, logger) {
  try {
    new CarouselRemoteGateway(ctx, bridge)
  } catch (error) {
    logger?.warn?.(`chatgpt-codex-rotation: settings bridge not installed: ${String(error?.message ?? error)}`)
  }
  // cordis effect contract (runtime @deepseek-ai/cordis/lib/index.js): the
  // execute callback must return a dispose function, null/undefined, or an
  // object — a bare boolean throws "Invalid effect" at activation.
  return undefined
}
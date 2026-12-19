/**
 * The carousel engine: state record, per-account credential masters,
 * rotation of the shared active record, and refresh propagation.
 *
 * Storage model (docs/DECISIONS.md):
 * - one state record (`chatgpt-codex-rotation/state`, grant kind, JSON
 * payload) holds the carousel order, the active account id, per-account
 * metadata, and the runtime flags (exhausted / degraded);
 * - one master record per account (`chatgpt-codex-rotation/acct-<slug>`,
 * grant kind) holds the pi-ai OAuth credential verbatim — the exact shape
 * `@earendil-works/pi-ai` stores for openai-codex:
 * `{type:'oauth', access, refresh, expires, accountId}`
 * (dist/auth/oauth/openai-codex.js, `credentialsFromToken`);
 * - the shared active record (`llm-pi-ai/openai-codex`) always holds a copy
 * of the active account's master, which is what the pi-ai adapter resolves
 * on every request.
 *
 * Refresh propagation: pi-ai refreshes tokens inside its own store lock
 * (dsh-llm-pi-ai/src/auth.ts:124-140), so the active record can advance
 * without this plugin writing it. A `credentials/record-updated` listener
 * copies the advanced credential back into the active account's master, with
 * two loop guards: rotation suppresses the listener around its own write,
 * and the listener no-ops when the tokens already match.
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation/carousel
 */

import { accountRecordKey, isAccountSlug, LEGACY_RECORD_SCOPE, MASTER_ID_PREFIX, newAccountSlug, RECORD_SCOPE, STATE_ID, stateRecordKey, ACTIVE_RECORD } from './keys.js'
import { isOAuthCredential, isShapedRecord, jsonImage, normalizeOAuthHints } from './pi-credential.js'
import { redactErrorText } from './safe-text.js'

/** State record schema version; a future shape migration reads this. */
export const STATE_VERSION = 1

/**
 * The empty carousel state: no accounts, nothing active. Persisted flags
 * (`exhausted`, `degraded`) default to unset.
 * @returns a fresh state object.
 */
export function emptyState() {
  return { version: STATE_VERSION, order: [], activeId: null, accounts: {}, exhausted: null, degraded: false }
}

/**
 * Compare two OAuth credentials by the fields propagation cares about: a
 * pi-ai refresh rotates all three at once, so any difference means the live
 * record advanced past the stored master.
 * @param a - first credential.
 * @param b - second credential.
 * @returns true when neither differs on access, refresh or expires.
 */
function sameToken(a, b) {
  return a.access === b.access && a.refresh === b.refresh && a.expires === b.expires
}

/**
 * Id-immutability guard (SEC-03): the master key a propagation pass writes
 * must encode exactly the active account slug the same pass read. Under the
 * serialized queue check+write is atomic; the guard also catches a drifted
 * or wrongly-scoped key before anything commits.
 * @param masterKey - the full record key (an `accountRecordKey` output).
 * @param activeId - the active account slug from the same pass's state read.
 * @returns true when the key encodes exactly this slug.
 */
export function masterKeyMatchesActive(masterKey, activeId) {
  if (typeof masterKey !== 'string' || typeof activeId !== 'string') return false
  const prefix = `${RECORD_SCOPE}/${MASTER_ID_PREFIX}`
  return masterKey.startsWith(prefix) && masterKey.slice(prefix.length) === activeId
}

/** Error type every engine rejection carries, so callers can route on it. */
export class CarouselError extends Error {
  /**
   * @param message - human-readable description.
   * @param code - stable machine code (`NO_ACCOUNT`, `NO_MASTER`, ...).
   */
  constructor(message, code) {
    super(message)
    this.name = 'CarouselError'
    this.code = code
  }
}

/**
 * The carousel engine over one credential service. Record writes go through
 * `modifyRecord` (serialized per key); SEC-03 adds an engine-level FIFO
 * mutation queue ({@link CarouselEngine#enqueue}): every mutator — rotate,
 * add, remove, propagate, sync — enters through it, so concurrent calls
 * serialize into whole passes instead of interleaving mid-state. Each op's
 * rejection reaches its caller without breaking the chain.
 */
export class CarouselEngine {
  /**
   * @param options.credentials - the credential service (`ctx.credentials`).
   * @param options.logger - optional logger; token values are never logged.
   */
  constructor({ credentials, logger }) {
    if (credentials === undefined || typeof credentials.modifyRecord !== 'function') {
      throw new TypeError('chatgpt-codex-rotation: a credential service is required')
    }
    this.credentials = credentials
    this.logger = logger
    // Set around this plugin's own writes to the active record so the
    // propagation listener never mistakes a rotation for a refresh.
    this.suppressing = false
    // SEC-03 serialized mutation queue (FIFO promise chain); see enqueue().
    this.mutationChain = Promise.resolve()
  }

  /** Debug/info logging helper; token values must never reach these calls. */
  log(level, message) {
    this.logger?.[level]?.(`chatgpt-codex-rotation: ${message}`)
  }

  /**
   * SEC-03 serialized mutation queue: one mutator pass at a time, FIFO.
   * Each operation runs after the previous settles; an operation's failure
   * reaches its caller but never poisons the chain (the chain swallows
   * rejections and keeps accepting work). Internal composition calls the
   * private appliers directly — re-enqueuing from inside a queued op would
   * deadlock the chain.
   * @param operation - zero-arg function returning the mutation's promise.
   * @returns the operation's own promise (its rejections reach the caller).
   */
  enqueue(operation) {
    const guarded = this.mutationChain.then(() => operation(), () => operation())
    this.mutationChain = guarded.then(() => undefined, () => undefined)
    return guarded
  }

  // ---------------------------------------------------------------------
  // State record
  // ---------------------------------------------------------------------

  /**
   * Read and normalize the carousel state record. A missing record reads as
   * the empty state; a present-but-unparseable payload is a hard error,
   * because silently resetting it would orphan every master record.
   * @returns the normalized state object.
   */
  async readState() {
    const record = await this.credentials.readRecord(stateRecordKey())
    if (record === undefined) return emptyState()
    if (record.kind !== 'grant') {
      throw new CarouselError('the carousel state record is not a grant record', 'STATE_CORRUPT')
    }
    const payload = record.payload
    if (payload === null || typeof payload !== 'object' || !Array.isArray(payload.order)
      || payload.accounts === null || typeof payload.accounts !== 'object') {
      throw new CarouselError('the carousel state record payload is malformed', 'STATE_CORRUPT')
    }
    return {
      version: typeof payload.version === 'number' ? payload.version : STATE_VERSION,
      order: payload.order.filter(slug => typeof slug === 'string'),
      activeId: typeof payload.activeId === 'string' ? payload.activeId : null,
      accounts: Object.fromEntries(Object.entries(payload.accounts)
        .filter(([, meta]) => meta !== null && typeof meta === 'object')),
      exhausted: payload.exhausted !== null && typeof payload.exhausted === 'object' ? payload.exhausted : null,
      degraded: payload.degraded === true,
    }
  }

  /**
   * Persist one state object through the serialized record write path.
   * @param state - the full state to commit.
   */
  async writeState(state) {
    await this.credentials.modifyRecord(stateRecordKey(), async () => ({
      kind: 'grant',
      payload: jsonImage(state),
    }))
  }

  /**
   * Apply a shallow patch to the state under the record write lock.
   * @param patch - fields to merge over the current state.
   * @returns the state after the patch.
   */
  async patchState(patch) {
    let next
    await this.credentials.modifyRecord(stateRecordKey(), async (current) => {
      const base = current === undefined ? emptyState() : JSON.parse(JSON.stringify(current.payload))
      next = { ...base, ...patch }
      return { kind: 'grant', payload: jsonImage(next) }
    })
    return next
  }

  // ---------------------------------------------------------------------
  // Master records
  // ---------------------------------------------------------------------

  /**
   * Read one account's master credential.
   * @param slug - the account slug.
   * @returns the OAuth credential, or undefined when no master is stored.
   * @throws CarouselError code `NO_MASTER` when a record exists but is not a
   * rotatable OAuth grant (a corrupt entry must fail loud at rotation, not
   * silently write garbage into the active record).
   */
  async readMaster(slug) {
    const record = await this.credentials.readRecord(accountRecordKey(slug))
    if (record === undefined) return undefined
    if (record.kind !== 'grant' || !isOAuthCredential(record.payload)) {
      throw new CarouselError(`account "${slug}" has a master record that is not an OAuth credential`, 'NO_MASTER')
    }
    return record.payload
  }

  /**
   * Store one account's master credential verbatim. A record key already
   * occupied by a FOREIGN entry (a kind or payload shape this plugin does not
   * produce) is a route conflict, not something to overwrite silently: the
   * write aborts with `ROUTE_OCCUPIED` before anything commits, leaving the
   * foreign record in place for the operator to resolve.
   *
   * Identity stability (reauth): an optional `hints` object
   * (`{clientId, idTokenHint?, loginHint?}`) is stored alongside the
   * credential as `oauthHints` so a future sign-in of this account can reuse
   * the same app registration. When the caller supplies no hints, any
   * hints already on the record are preserved (a refresh-propagation rewrite
   * must not drop them); records without hints keep the plain dynamic-
   * registration path — the hints member is entirely optional.
   * @param slug - the account slug.
   * @param credential - the pi-ai OAuth credential to store.
   * @param hints - optional identity hints actually issued/observed by the flow.
   * @throws CarouselError `BAD_CREDENTIAL` on a shape this engine cannot
   * rotate, `ROUTE_OCCUPIED` when the master key holds a foreign entry.
   */
  async writeMaster(slug, credential, hints) {
    if (!isOAuthCredential(credential)) {
      throw new CarouselError(`refusing to store a non-OAuth or incomplete credential for account "${slug}"`, 'BAD_CREDENTIAL')
    }
    const normalized = normalizeOAuthHints(hints) ?? normalizeOAuthHints(credential.oauthHints)
    await this.credentials.modifyRecord(accountRecordKey(slug), async (current) => {
      if (current !== undefined && !isShapedRecord(current)) {
        throw new CarouselError(
          `the master record "${accountRecordKey(slug)}" is occupied by a credential this plugin does not shape; resolve the clash before storing account "${slug}"`,
          'ROUTE_OCCUPIED')
      }
      const payload = jsonImage(credential)
      // Caller hints win; otherwise preserve what the record already carries.
      const kept = normalized
        ?? (current !== undefined && current.kind === 'grant' ? normalizeOAuthHints(current.payload?.oauthHints) : undefined)
      if (kept !== undefined) payload.oauthHints = kept
      return { kind: 'grant', payload }
    })
  }

  /**
   * Remove one account's master record; removing an absent record is a no-op.
   * @param slug - the account slug.
   */
  async deleteMaster(slug) {
    await this.credentials.deleteRecord(accountRecordKey(slug))
  }

  /**
   * Prune orphan master records: `chatgpt-codex-rotation/acct-*` records whose
   * slug is neither in the state order nor among the accounts keys — left by a
   * broken replacement that never reached removeAccount. Enumeration goes
   * through the credential seam's `listRecords()` (addresses and kind only, no
   * values); the state record and the shared active mirror are untouched.
   * Idempotent: with unchanged state a second call prunes 0.
   * @returns the number of orphan master records deleted.
   */
  async pruneOrphanMasters() {
    const state = await this.readState()
    const validSlugs = new Set([...state.order, ...Object.keys(state.accounts)])
    const entries = await this.credentials.listRecords()
    const prefix = `${RECORD_SCOPE}/${MASTER_ID_PREFIX}`
    let pruned = 0
    for (const entry of entries) {
      if (typeof entry.key !== 'string' || !entry.key.startsWith(prefix)) continue
      const slug = entry.key.slice(prefix.length)
      if (slug === '' || validSlugs.has(slug)) continue
      await this.credentials.deleteRecord(entry.key)
      pruned += 1
    }
    if (pruned > 0) {
      this.log('info', `pruned ${pruned} orphan account master record(s)`)
    }
    return pruned
  }

  /**
   * Read-only route/provider conflict scan: every record id space this
   * plugin uses — the shared active mirror plus one master key per accounted
   * slug — checked against {@link isShapedRecord}. A FOREIGN occupant (a
   * record whose kind or payload shape this plugin does not produce) is
   * reported, never touched: detection performs no mutation until the
   * operator resolves the clash (move or remove the foreign record) and a
   * subsequent operation re-runs the same check.
   * @returns the record keys of foreign occupants, in scan order; empty when
   * every id space carries this plugin's own shape (or nothing at all).
   */
  async detectRouteConflicts() {
    const conflicts = []
    const live = await this.credentials.readRecord(ACTIVE_RECORD)
    if (live !== undefined && !isShapedRecord(live)) conflicts.push(ACTIVE_RECORD)
    const state = await this.readState()
    const slugs = new Set([...state.order, ...Object.keys(state.accounts)])
    for (const slug of slugs) {
      const record = await this.credentials.readRecord(accountRecordKey(slug))
      if (record !== undefined && !isShapedRecord(record)) conflicts.push(accountRecordKey(slug))
    }
    return conflicts
  }

  // ---------------------------------------------------------------------
  // Identity migration
  // ---------------------------------------------------------------------

  /**
   * One-time identity migration from the legacy plugin scope to the current
   * one (`chatgpt-codex-carousel` → `chatgpt-codex-rotation`). Every shaped
   * record under the legacy scope — the state record and the per-account
   * masters — is copied into the new scope (never over an existing target),
   * and the old key is removed only after a successful copy. Credentials are
   * carried verbatim; foreign-shaped legacy occupants are left alone. The
   * operation is idempotent: with no legacy records left it changes nothing,
   * so running it at every init is safe.
   * @returns the number of records migrated.
   */
  async migrateLegacyScope() {
    const entries = await this.credentials.listRecords()
    let migrated = 0
    for (const entry of entries) {
      const key = entry?.key
      if (typeof key !== 'string' || !key.startsWith(`${LEGACY_RECORD_SCOPE}/`)) continue
      const id = key.slice(LEGACY_RECORD_SCOPE.length + 1)
      const isState = id === STATE_ID
      const isMaster = id.startsWith(MASTER_ID_PREFIX) && id !== MASTER_ID_PREFIX
      if (!isState && !isMaster) continue
      const record = await this.credentials.readRecord(key)
      if (record === undefined || record.kind !== 'grant'
        || record.payload === null || typeof record.payload !== 'object') continue
      const target = isState ? stateRecordKey() : accountRecordKey(id.slice(MASTER_ID_PREFIX.length))
      // Copy only when the target is free — an existing new-scope record is
      // never clobbered; the old key then stays put so a re-run converges.
      const existing = await this.credentials.readRecord(target)
      if (existing !== undefined) continue
      await this.credentials.modifyRecord(target, async () => record)
      await this.credentials.deleteRecord(key)
      migrated += 1
    }
    if (migrated > 0) {
      this.log('info', `migrated ${migrated} record(s) from the legacy scope "${LEGACY_RECORD_SCOPE}"`)
    }
    return migrated
  }

  // ---------------------------------------------------------------------
  // Rotation
  // ---------------------------------------------------------------------

  /**
   * Sync the active account's master from the live active record, because
   * pi-ai may have refreshed tokens there without the plugin noticing (the
   * propagation listener covers the committed-event path; this covers the
   * "rotation targets the already-active account" path deterministically).
   * @returns true when the master was updated.
   */
  async syncActiveMasterFromLive() {
    return this.enqueue(() => this.#applySyncActiveMasterFromLive())
  }

  /** The queued body of CarouselEngine.syncActiveMasterFromLive; called only through the mutation queue. */
  async #applySyncActiveMasterFromLive() {
    const state = await this.readState()
    if (state.activeId === null) return false
    const live = await this.credentials.readRecord(ACTIVE_RECORD)
    if (live === undefined || live.kind !== 'grant' || !isOAuthCredential(live.payload)) return false
    const master = await this.readMaster(state.activeId)
    if (master !== undefined && sameToken(master, live.payload)) return false
    await this.writeMaster(state.activeId, live.payload)
    this.log('debug', `synced refreshed credential of active account "${state.activeId}" into its master`)
    return true
  }

  /**
   * Rotate the shared active record to one account. When the target is
   * already active, the live record is first read back so a pi-ai refresh
   * between messages is not overwritten by a stale master (the operator's
   * "read before write" rule). The active record write is suppressed against
   * the propagation listener; the state update commits after it.
   * @param accountId - the target account slug.
   * @throws CarouselError `NO_ACCOUNT` when the slug is not in the order,
   * `NO_MASTER` when the target has no rotatable master, `ROUTE_OCCUPIED`
   * when a foreign record holds the shared active mirror.
   */
  async rotateTo(accountId) {
    return this.enqueue(() => this.#applyRotateTo(accountId))
  }

  /** The queued body of CarouselEngine.rotateTo; called only through the mutation queue. */
  async #applyRotateTo(accountId) {
    const state = await this.readState()
    if (!state.order.includes(accountId)) {
      throw new CarouselError(`account "${accountId}" is not in the carousel order`, 'NO_ACCOUNT')
    }
    if (state.activeId === accountId) await this.#applySyncActiveMasterFromLive()
    const master = await this.readMaster(accountId)
    if (master === undefined) {
      throw new CarouselError(`account "${accountId}" has no credential master to rotate to`, 'NO_MASTER')
    }
    const live = await this.credentials.readRecord(ACTIVE_RECORD)
    // Mirror-registration conflict check (read-only up to here): a foreign
    // occupant of the shared active record aborts the rotation before any
    // write, so the clash is surfaced instead of silently overwritten.
    if (live !== undefined && !isShapedRecord(live)) {
      throw new CarouselError(
        `the shared active record "${ACTIVE_RECORD}" is occupied by a credential this plugin does not shape; resolve the clash before rotating to "${accountId}"`,
        'ROUTE_OCCUPIED')
    }
    const alreadyActive = state.activeId === accountId
      && live !== undefined && live.kind === 'grant' && isOAuthCredential(live.payload)
      && sameToken(live.payload, master)
    if (!alreadyActive) {
      this.suppressing = true
      try {
        await this.credentials.modifyRecord(ACTIVE_RECORD, async () => ({
          kind: 'grant',
          payload: jsonImage(master),
        }))
      } finally {
        this.suppressing = false
      }
    }
    if (state.activeId !== accountId) {
      await this.writeState({ ...state, activeId: accountId })
    }
    this.log('info', `active account is now "${accountId}"`)
  }

  // ---------------------------------------------------------------------
  // Refresh propagation
  // ---------------------------------------------------------------------

  /**
   * Attach the refresh-propagation listener to a Cordis context. When the
   * active record advances (pi-ai refreshed it under its own lock), the
   * advanced credential is copied into the active account's master so the
   * next rotation away and back does not resurrect stale tokens.
   * @param ctx - the plugin context.
   * @returns a disposer detaching the listener.
   */
  attach(ctx) {
    return ctx.on('credentials/record-updated', (key) => {
      if (key !== ACTIVE_RECORD) return
      if (this.suppressing) return
      this.propagate().catch((error) => {
        this.log('warn', `refresh propagation failed: ${redactErrorText(error).text}`)
      })
    })
  }

  /** One propagation pass; exported for direct testing of the guard logic. */
  async propagate() {
    return this.enqueue(() => this.#applyPropagate())
  }

  /** The queued body of CarouselEngine.propagate; called only through the mutation queue. */
  async #applyPropagate() {
    const record = await this.credentials.readRecord(ACTIVE_RECORD)
    if (record === undefined || record.kind !== 'grant' || !isOAuthCredential(record.payload)) return false
    const state = await this.readState()
    if (state.activeId === null) return false
    const masterKey = accountRecordKey(state.activeId)
    // Id-immutability guard (SEC-03): the master key must encode exactly the
    // active slug this pass read — under the queue check+write is atomic, and
    // the guard also catches a drifted or wrongly-scoped key before commit.
    if (!masterKeyMatchesActive(masterKey, state.activeId)) {
      this.log('warn', 'propagation skipped: master key and active account id drifted within one pass')
      return false
    }
    const current = await this.credentials.readRecord(masterKey)
    const stored = current !== undefined && current.kind === 'grant' ? current.payload : undefined
    // Loop guard: when the master already holds these tokens there is
    // nothing to do — this also makes a self-triggered event a no-op.
    if (stored !== undefined && isOAuthCredential(stored) && sameToken(stored, record.payload)) return false
    // Through writeMaster so a foreign occupant of the master key aborts the
    // propagation instead of being silently replaced.
    await this.writeMaster(state.activeId, record.payload)
    this.log('debug', `propagated refreshed credential of active account "${state.activeId}" into its master`)
    return true
  }

  // ---------------------------------------------------------------------
  // Account management (state-only operations; masters are separate)
  // ---------------------------------------------------------------------

  /**
   * Append one account to the carousel state. The credential master is
   * written separately (login or import), so an account can exist in the
   * order before it holds tokens; rotation refuses such an account.
   * @param options.name - display name.
   * @param options.plan - optional plan hint (`plus`, `pro`, ...) for default
   * threshold tables.
   * @param options.thresholds - optional explicit per-window limits.
   * @param options.slug - optional explicit slug; generated when omitted.
   * @returns the new account's slug.
   * @throws CarouselError `BAD_SLUG` on a rejected explicit slug,
   * `DUPLICATE_ACCOUNT` when the slug is already in the order,
   * `ROUTE_OCCUPIED` when a foreign record holds the slug's master key.
   */
  async addAccount({ name, plan, thresholds, slug }) {
    return this.enqueue(() => this.#applyAddAccount({ name, plan, thresholds, slug }))
  }

  /** The queued body of CarouselEngine.addAccount; called only through the mutation queue. */
  async #applyAddAccount({ name, plan, thresholds, slug }) {
    const chosen = slug ?? newAccountSlug()
    if (!isAccountSlug(chosen)) {
      throw new CarouselError(`"${slug}" is not a usable account slug`, 'BAD_SLUG')
    }
    const state = await this.readState()
    if (state.order.includes(chosen)) {
      throw new CarouselError(`account "${chosen}" already exists`, 'DUPLICATE_ACCOUNT')
    }
    // Master-key conflict check (read-only): a FOREIGN record already sitting
    // on this slug's master key means another integration occupies the id
    // space — abort before the state write instead of overwriting it.
    const occupied = await this.credentials.readRecord(accountRecordKey(chosen))
    if (occupied !== undefined && !isShapedRecord(occupied)) {
      throw new CarouselError(
        `the master record "${accountRecordKey(chosen)}" is occupied by a credential this plugin does not shape; resolve the clash before adding account "${chosen}"`,
        'ROUTE_OCCUPIED')
    }
    const meta = { name: String(name ?? chosen), addedAt: Date.now() }
    if (plan !== undefined) meta.plan = String(plan)
    if (thresholds !== undefined) meta.thresholds = thresholds
    await this.writeState({
      ...state,
      order: [...state.order, chosen],
      accounts: { ...state.accounts, [chosen]: meta },
    })
    return chosen
  }

  /**
   * Remove one account: delete its master, rewrite the state, and when it
   * was the active account promote the next account in order that actually
   * holds a master (or clear the active id when none remains). An emptied
   * carousel also clears the shared active record, which signs the harness
   * route out rather than leaving a dangling credential nobody owns.
   * @param slug - the account to remove.
   * @returns `{ newActiveId }` — the account active after removal, if any.
   */
  async removeAccount(slug) {
    return this.enqueue(() => this.#applyRemoveAccount(slug))
  }

  /** The queued body of CarouselEngine.removeAccount; called only through the mutation queue. */
  async #applyRemoveAccount(slug) {
    const state = await this.readState()
    if (!state.order.includes(slug)) {
      throw new CarouselError(`account "${slug}" is not in the carousel order`, 'NO_ACCOUNT')
    }
    const wasActive = state.activeId === slug
    let newActiveId = state.activeId
    if (wasActive) {
      // Promote the account that followed the removed one in the user's
      // order, wrapping around; fall back to the first remaining account.
      const removedIndex = state.order.indexOf(slug)
      const candidates = [
        ...state.order.slice(removedIndex + 1),
        ...state.order.slice(0, removedIndex),
      ]
      newActiveId = null
      for (const candidate of candidates) {
        if (state.accounts[candidate] !== undefined && await this.readMaster(candidate) !== undefined) {
          newActiveId = candidate
          break
        }
      }
    }
    await this.deleteMaster(slug)
    // Rotate before rewriting the state: rotateTo validates against the
    // order that still contains the successor, and its state write already
    // carries the new active id.
    if (wasActive && newActiveId !== null) await this.#applyRotateTo(newActiveId)
    const order = state.order.filter(entry => entry !== slug)
    const accounts = Object.fromEntries(Object.entries(state.accounts).filter(([key]) => key !== slug))
    const after = await this.readState()
    await this.writeState({ ...after, order, accounts })
    if (order.length === 0 || (wasActive && newActiveId === null)) {
      // Nothing left to serve the route: clear the shared record so it
      // reports itself unconfigured instead of holding a credential whose
      // account no longer exists.
      await this.credentials.deleteRecord(ACTIVE_RECORD)
      await this.patchState({ activeId: null })
    }
    return { newActiveId: order.length === 0 ? null : (after.activeId ?? newActiveId) }
  }

  /**
   * Rename one account (display metadata only).
   * @param slug - the account slug.
   * @param name - the new display name.
   */
  async renameAccount(slug, name) {
    const state = await this.readState()
    const meta = state.accounts[slug]
    if (meta === undefined) {
      throw new CarouselError(`account "${slug}" is not in the carousel order`, 'NO_ACCOUNT')
    }
    await this.writeState({
      ...state,
      accounts: { ...state.accounts, [slug]: { ...meta, name: String(name) } },
    })
  }

  /**
   * Rewrite the carousel order. The new order must be a permutation of the
   * current one: accounts are neither added nor dropped here.
   * @param newOrder - the full desired order.
   * @throws CarouselError `BAD_ORDER` when the permutation does not match.
   */
  async reorder(newOrder) {
    const state = await this.readState()
    if (newOrder.length !== state.order.length
      || new Set(newOrder).size !== newOrder.length
      || newOrder.some(slug => !state.order.includes(slug))) {
      throw new CarouselError('the new order is not a permutation of the current accounts', 'BAD_ORDER')
    }
    await this.writeState({ ...state, order: [...newOrder] })
  }

  /**
   * Set (or clear) one account's routing thresholds, in PERCENT used
   * (`{'5h': 85, '7d': 90}`-shaped). Values must be integers 1–100; a null
   * value clears that window back to the plan default table. The margin is
   * baked into these numbers (DECISIONS D17) — there is no ratio knob.
   * @param slug - the account whose metadata changes.
   * @param thresholds - partial or full threshold map; unknown windows are
   * rejected, omitted windows stay untouched.
   * @throws CarouselError `NO_ACCOUNT` / `BAD_THRESHOLD`.
   */
  async setThresholds(slug, thresholds) {
    const state = await this.readState()
    const meta = state.accounts[slug]
    if (meta === undefined) {
      throw new CarouselError(`account "${slug}" is not in the carousel order`, 'NO_ACCOUNT')
    }
    if (thresholds === null || typeof thresholds !== 'object' || Array.isArray(thresholds)) {
      throw new CarouselError('thresholds must be an object shaped {"5h"?: number|null, "7d"?: number|null}', 'BAD_THRESHOLD')
    }
    const merged = { ...(meta.thresholds ?? {}) }
    for (const [window, value] of Object.entries(thresholds)) {
      if (window !== '5h' && window !== '7d') {
        throw new CarouselError(`"${window}" is not a routing window; expected "5h" or "7d"`, 'BAD_THRESHOLD')
      }
      if (value === null) {
        delete merged[window]
        continue
      }
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
        throw new CarouselError(`threshold for "${window}" must be an integer percent between 1 and 100`, 'BAD_THRESHOLD')
      }
      merged[window] = value
    }
    await this.writeState({
      ...state,
      accounts: { ...state.accounts, [slug]: { ...meta, thresholds: merged } },
    })
  }

  /**
   * The next account after `currentId` in the user's order that holds a
   * rotatable master, or null when no other account can serve. Cyclic.
   * @param currentId - the slug to start after (null starts at the head).
   * @param skip - optional set of slugs to treat as unavailable.
   * @returns the next candidate slug, or null.
   */
  async nextAvailableAfter(currentId, skip = new Set()) {
    const state = await this.readState()
    if (state.order.length <= 1) return null
    const start = currentId === null ? -1 : state.order.indexOf(currentId)
    for (let step = 1; step <= state.order.length; step += 1) {
      const candidate = state.order[(start + step + state.order.length) % state.order.length]
      if (candidate === currentId || skip.has(candidate)) continue
      try {
        if (await this.readMaster(candidate) !== undefined) return candidate
      } catch {
        // A corrupt master is not a usable account; skip it.
      }
    }
    return null
  }
}
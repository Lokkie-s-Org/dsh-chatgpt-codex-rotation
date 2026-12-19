/**
 * ChatGPT Codex carousel — browser half.
 *
 * A dedicated Settings section (settings.section slot, id chatgpt-codex-
 * carousel) showing the live carousel: account cards with per-window usage
 * bars against their thresholds and reset countdowns, the active-account
 * marker, degraded/exhausted runtime state, per-account sign-in with the
 * D18 prompt/notice relay rendered inline, add/remove/rename/reorder and
 * threshold controls, the confirmed ~/.codex/auth.json import with its
 * SPEC risk-register warning, and the routing knobs. Everything reads and
 * writes through the host-side `chatgptCodexRotation` Remote bridge (see
 * src/bridge.js); no token value ever reaches this module.
 *
 * Plain JS client module: no build step, React via the seeded `react`
 * module, UI components via the seeded primitives/store modules. The i18n
 * dictionaries and the injected stylesheet ship as package-local chunks
 * (client.i18n.js / client.styles.js), resolved by the host loader through
 * require.async inside apply() before any mount-time surface exists. React-
 * version-neutral (§7a): createElement + hooks only, no string refs, no
 * defaultProps on function components, no bundled React copy. Own bridge
 * namespace, never remote.session.* (§7b).
 *
 * Section styling ships as an idempotent inline <style> injection
 * (id `ccc-styles`, applied once per document on apply) covering the whole
 * ccc-* vocabulary — dark-theme aware via the --dsw-* design tokens with
 * rgba fallbacks — so the page renders correctly regardless of asset
 * serving. The first paint is non-blocking: the section shell, status
 * strip and skeleton cards render from local state alone; usage rows
 * degrade to muted placeholders until the async getUsage answer lands and
 * then fill in reactively through the same store subscription.
 */
window.__ModuleLoader__.load({
  id: '@lokkie-s-org/dsh-chatgpt-codex-rotation',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { Button } = require('@deepseek-ai/dsh-client-ui-primitives')
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')

    /** Host config namespace (the plugin entry id) this page edits. */
    const PLUGIN_NS = 'chatgpt-codex-rotation'
    /** This bundle's package name: the Remote contribution owner. */
    const BUNDLE_NAME = '@lokkie-s-org/dsh-chatgpt-codex-rotation'
    /** Locale namespace and Remote namespace (shared, toolkit convention). */
    const NS = 'chatgptCodexRotation'
    /** Poll interval of an active sign-in attempt, milliseconds. */
    const ATTEMPT_POLL_MS = 1000
    /**
     * Interval of the periodic silent status re-read, milliseconds:
     * aligned with the operator-visible "TTL 60000ms" usage knob, so a
     * host-side rotation of the active mirror reaches the open settings UI
     * without a manual page refresh.
     */
    const STATUS_REFRESH_MS = 60000
    /** One em dash for fields the Host leaves unknown. */
    const DASH = '—'

    // -----------------------------------------------------------------------
    // SECTION — client styles: LIFTED to the package-local chunk
    // client.styles.js (SECTION_CSS + idempotent injector); resolved in
    // apply() via require.async('./client.styles.js') before mounting.
    // apply-time state that pairs with the chunk's injector lives here.
    // -----------------------------------------------------------------------

    /**
     * The document of the most recent apply: what the chunk's
     * ensureUsableDocument resolved at apply time (possibly the global
     * fallback when the context carries no — or a proxy-throws-on —
     * document). The section's mount-time effect re-checks the stylesheet
     * against it, so styling never depends solely on the apply-time context
     * assumptions; ensureSectionStyles is idempotent via the #ccc-styles
     * guard.
     */
    let appliedDocument = null
    /** Chunk-supplied style helpers, assigned in apply() before mounting. */
    let ensureUsableDocument = null
    let ensureSectionStyles = null

    // -----------------------------------------------------------------------
    // SECTION — i18n dictionaries: LIFTED to the package-local chunk
    // client.i18n.js ({ en, ru, zh } plain objects); resolved in apply()
    // via require.async('./client.i18n.js') before mounting.
    // -----------------------------------------------------------------------

    // -----------------------------------------------------------------------
    // Pure formatting helpers (unit-tested through the controller face).
    // -----------------------------------------------------------------------

    /**
     * A composite human duration for a millisecond gap, rendered as
     * day/hour/minute parts — "3d 18h 51m", "2h 5m", "51m". Zero-valued
     * components are omitted, so exactly 90h renders "3d 18h" (not
     * "3d 18h 0m"); the input is the gap in milliseconds and is rounded to
     * the nearest minute, so gaps under thirty seconds render "<1m".
     * Negative gaps clamp to "<1m". Deterministic: no locale, no seconds.
     * @param ms - the gap in milliseconds.
     * @returns the composite duration string.
     */
    function formatDuration(ms) {
      const totalMinutes = Math.max(0, Math.round(ms / 60000))
      if (totalMinutes === 0) return '<1m'
      const days = Math.floor(totalMinutes / 1440)
      const hours = Math.floor((totalMinutes % 1440) / 60)
      const minutes = totalMinutes % 60
      const parts = []
      if (days > 0) parts.push(`${days}d`)
      if (hours > 0) parts.push(`${hours}h`)
      if (minutes > 0) parts.push(`${minutes}m`)
      return parts.join(' ')
    }

    /**
     * A locale-stable date-time string for an epoch-milliseconds instant.
     * @param millis - epoch milliseconds.
     * @returns a `YYYY-MM-DD HH:MM` string in the local timezone.
     */
    function formatInstant(millis) {
      const date = new Date(millis)
      const pad = (value) => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /**
     * Parse a threshold input: integer percents 1-100 read as REMAINING
     * percent (the bar axis), or empty → null (clear).
     * @param text - the raw field text.
     * @returns the number, null for clear, or undefined when invalid.
     */
    function parseThresholdText(text) {
      const trimmed = String(text ?? '').trim()
      if (trimmed === '') return null
      const value = Number(trimmed)
      return Number.isInteger(value) && value >= 1 && value <= 100 ? value : undefined
    }

    /**
     * The usage entry for one window of one account's bridge snapshot.
     * @param usage - the getUsage answer (or null).
     * @param slug - the account slug.
     * @param window - '5h' or '7d'.
     * @returns `{used, resetAt}` or null when unknown; `resetAt` is epoch
     * milliseconds (the Host contract), or null when not known.
     */
    function windowEntry(usage, slug, window) {
      const entries = usage?.accounts?.[slug]
      if (!Array.isArray(entries)) return null
      const entry = entries.find(candidate => candidate?.window === window)
      if (entry === undefined || typeof entry.used !== 'number') return null
      return { used: entry.used, resetAt: typeof entry.resetAt === 'number' ? entry.resetAt : null }
    }

    // -----------------------------------------------------------------------
    // Bridge controller: mounts the namespace, loads state, polls attempts.
    // -----------------------------------------------------------------------

    /** The Remote method names of the host bridge (must match src/bridge.js). */
    const BRIDGE_METHODS = Object.freeze([
      'status', 'getUsage', 'beginAccountLogin', 'getAccountLoginState',
      'answerAccountLoginPrompt', 'cancelAccountLogin', 'removeAccount',
      'renameAccount', 'reorderAccounts', 'setThresholds',
      'previewCodexImport', 'importCodexAuth',
    ])

    /**
     * The options-bag wire contract of one bridge method, mirroring the
     * @param KDoc of its createCarouselBridge handler: which fields the Host
     * reads and which the client must supply. The bag stays open (the bridge
     * ignores undeclared fields), so only the declared properties are
     * described; optional fields carry no `required` entry.
     */
    const BRIDGE_OPTION_CONTRACTS = {
      status: { type: 'object', properties: {} },
      getUsage: { type: 'object', properties: { forceRefresh: { type: 'boolean' } } },
      beginAccountLogin: { type: 'object', properties: { slug: { type: 'string' } } },
      getAccountLoginState: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
      answerAccountLoginPrompt: { type: 'object', properties: { slug: { type: 'string' }, value: { type: 'string' } }, required: ['slug', 'value'] },
      cancelAccountLogin: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
      removeAccount: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
      renameAccount: { type: 'object', properties: { slug: { type: 'string' }, name: { type: 'string' } }, required: ['slug', 'name'] },
      reorderAccounts: { type: 'object', properties: { order: { type: 'array', items: { type: 'string' } } }, required: ['order'] },
      setThresholds: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          thresholds: {
            type: 'object',
            properties: { '5h': { type: ['number', 'null'] }, '7d': { type: ['number', 'null'] } },
          },
        },
        required: ['slug', 'thresholds'],
      },
      previewCodexImport: { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'] },
      importCodexAuth: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          name: { type: 'string' },
          confirm: { type: 'boolean' },
        },
        required: ['filePath', 'name', 'confirm'],
      },
    }

    /**
     * Strict parameter codec for one handcrafted bridge descriptor (the
     * vm-session-toolkit precedent): the Host gateway derives and decodes
     * the real wire contract, so create() is never called on the client —
     * the throwing body documents that instead of pretending to decode. The
     * jsonSchema projection mirrors the method's @param options contract in
     * createCarouselBridge; mode: "strict" is what the gateway's input
     * validation requires for every field.
     * @param method - the remote method name.
     * @returns the codec descriptor entry.
     */
    function bridgeOptionsCodec(method) {
      return {
        mode: 'strict',
        typeSymbol: `${BUNDLE_NAME}/${NS}/${method}/options`,
        jsonSchema: BRIDGE_OPTION_CONTRACTS[method],
        create: () => {
          throw new Error(`chatgpt-codex-rotation: ${method} options are decoded by the Host`)
        },
      }
    }

    /** The self-mount contribution for the bridge namespace. */
    function bridgeContribution() {
      return {
        package: BUNDLE_NAME,
        descriptors: BRIDGE_METHODS.map(method => ({
          id: `${BUNDLE_NAME}#${NS}/${method}`,
          service: NS,
          namespace: NS,
          method,
          invocation: { kind: 'direct' },
          parameters: [{ name: 'options', wire: 'options', source: 'json', codec: bridgeOptionsCodec(method) }],
          result: { mode: 'src-json' },
        })),
      }
    }

    /** One-line text of an unknown failure. */
    function errorMessage(error) {
      return String(error?.message ?? error)
    }

    /** A block that has never read (or no longer reads): hidden, not failed. */
    function idleBlock() {
      return { state: 'idle', value: undefined, error: '' }
    }

    /**
     * The client half of the settings bridge: mounts the namespace through
     * `remote.$mount`, reads status + usage into a snapshot store and polls
     * active sign-in attempts. A failed or refused mount marks the controller
     * unavailable; the section then renders only the unavailability notice.
     */
    class CarouselBridgeController {
      /**
       * @param ctx - the client plugin context (`remote` resolves the namespace).
       */
      constructor(ctx) {
        this.ctx = ctx
        this.disposed = false
        this.phase = 'mounting'
        this.ensureFlight = undefined
        this.loadFlight = undefined
        this.statusBlock = idleBlock()
        this.usageBlock = idleBlock()
        /** slug → attempt view. */
        this.attempts = new Map()
        /** Slugs whose authorized settle already re-read status once. */
        this.authorizedReloaded = new Set()
        /** Slugs whose bootstrap-adoption settle reload already fired. */
        this.bootstrapSettleFired = new Set()
        /** The preview of the staged auth-file import, or null. */
        this.importPreview = null
        /** The staged import confirmation checkbox. */
        this.importConfirmed = false
        /** Per-account threshold drafts keyed `slug/window`. */
        this.thresholdDrafts = new Map()
        this.pollTimer = undefined
        /** The periodic silent status re-read timer (armed on ready). */
        this.statusRefreshTimer = undefined
        this.store = createSnapshotStore(this.projection())
      }

      /** Release the poll timers; late answers stop publishing. */
      dispose() {
        this.disposed = true
        if (this.pollTimer !== undefined) clearInterval(this.pollTimer)
        this.pollTimer = undefined
        // The periodic status re-read dies with the controller — a
        // disposed section must never read again.
        if (this.statusRefreshTimer !== undefined) clearInterval(this.statusRefreshTimer)
        this.statusRefreshTimer = undefined
        // Defense-in-depth: the settle-guard memory dies with the controller
        // too — a disposed section never guards or adopts a slug again.
        this.authorizedReloaded.clear()
        this.bootstrapSettleFired.clear()
      }

      /** The store projection derived from the current blocks. */
      projection() {
        const status = this.statusBlock.state === 'ready' ? this.statusBlock.value : null
        const usage = this.usageBlock.state === 'ready' ? this.usageBlock.value : null
        return {
          bridge: {
            phase: this.phase,
            status,
            usage: usage?.available === true ? usage : null,
            degraded: status?.degraded === true,
            exhausted: status?.exhausted ?? null,
            error: this.statusBlock.state === 'error' ? this.statusBlock.error : '',
          },
          attempts: Object.fromEntries(this.attempts),
          importPreview: this.importPreview,
          importConfirmed: this.importConfirmed,
          thresholdDrafts: Object.fromEntries(this.thresholdDrafts),
          actionError: this.actionError ?? '',
        }
      }

      /** Republish the store (never after dispose). */
      publish() {
        if (this.disposed) return
        this.store.set(this.projection())
      }

      /**
       * One namespaced remote call. Mounted Remote methods resolve to a
       * `{ok, value|error}` RemoteResult envelope: unwrap it so every caller
       * sees the bare payload — a failed envelope throws its wire diagnostic,
       * and a bare payload (the test double's shape) passes through untouched.
       */
      async call(method, options) {
        const service = this.ctx.get(`remote.${NS}`)
        if (service === undefined || typeof service[method] !== 'function') {
          throw new Error(`the ${NS} bridge is not mounted`)
        }
        const response = await service[method](options ?? {})
        if (response !== null && typeof response === 'object' && typeof response.ok === 'boolean') {
          if (response.ok === false) throw new Error(errorMessage(response.error))
          return response.value
        }
        return response
      }

      /**
       * Mount the namespace and run the first load. Later calls join the
       * in-flight one; a mount refusal marks the controller unavailable.
       */
      async ensure() {
        if (this.phase === 'ready' || this.phase === 'unavailable') return
        if (this.ensureFlight !== undefined) return this.ensureFlight
        this.ensureFlight = (async () => {
          try {
            // $mount is asynchronous (the gateway queues registration), so
            // await it before the first load — otherwise the namespace is
            // still absent and every call fails with "not mounted". The
            // error surface with Refresh stays as a backstop for genuine
            // mount failures; no retry loop is needed.
            await this.ctx.remote.$mount(bridgeContribution())
            this.phase = 'ready'
          } catch (error) {
            this.phase = 'unavailable'
            this.publish()
            return
          }
          // the section is live — arm the periodic silent status re-read
          // so host-side rotation (active account, order, caps) reaches the
          // open UI without user action. Armed once per controller: this
          // flight body only runs for the mounting transition, and a mount
          // refusal leaves nothing to refresh.
          if (this.statusRefreshTimer === undefined && !this.disposed) {
            this.statusRefreshTimer = setInterval(() => this.tickStatusRefresh(), STATUS_REFRESH_MS)
            // A Node interval handle supports unref so a long-lived section
            // timer never holds the process open; the browser handle is a
            // number and the optional call is a no-op there.
            this.statusRefreshTimer.unref?.()
          }
          await this.load(false)
        })()
        await this.ensureFlight
        this.ensureFlight = undefined
      }

      /**
       * One periodic silent status re-read tick. Guards, in order: skip
       * entirely when the controller is disposed; skip while a read is in
       * flight so the timer never queues a second concurrent load (the read
       * then publishes on its own). The tick reuses the ONE silent-read path
       * — load(false), the same call the settle reload and the mutate
       * actions make — so there is no second fetch implementation: every
       * successful read republishes the fresh projection (active account,
       * order and caps changes re-render), a failed one degrades through the
       * existing silent-read error branch (a status-block error surfaced in
       * the projection) and never spams action errors. The tick does not
       * touch the authorizedReloaded settle guard — it is an independent
       * fixed-cadence read, so stays exactly one-shot per slug.
       */
      tickStatusRefresh() {
        if (this.disposed) return
        if (this.loadFlight !== undefined) return
        void this.load(false)
      }

      /**
       * Read status and usage. `force` clears the Host-side usage cache first
       * (the page's refresh button).
       * @param force - whether to bypass the Host usage cache.
       */
      async load(force) {
        if (this.phase !== 'ready') return
        if (this.loadFlight !== undefined && !force) return this.loadFlight
        // Whether this read's bootstrap adoption found an authorized
        // orphan needing the settle reload — fired after the flight clears, so
        // the re-read is a fresh load rather than a join of the in-flight one.
        let settleReload = false
        this.loadFlight = (async () => {
          // Non-blocking fill-in: each read publishes as soon as it
          // lands, so the cards render with status alone and the usage rows
          // fill in later through the same store subscription — the page
          // never waits on the slowest call (getUsage hits the network).
          const statusFlight = this.call('status').then(
            (value) => ({ state: 'ready', value, error: '' }),
            (reason) => ({ state: 'error', value: undefined, error: errorMessage(reason) }),
          )
          const usageFlight = this.call('getUsage', { forceRefresh: force === true }).then(
            (value) => ({ state: 'ready', value, error: '' }),
            () => idleBlock(), // a failed usage read degrades to muted bars
          )
          statusFlight.then((block) => {
            if (this.disposed) return
            this.statusBlock = block
            // Adopt attempt states the Host still reports for running slugs.
            for (const listed of block.value?.attempts ?? []) {
              if (!this.attempts.has(listed.slug)) {
                this.attempts.set(listed.slug, { slug: listed.slug, phase: listed.phase, notices: [], pendingPrompt: null, error: null })
                // Bootstrap settle trigger: an adopted 'authorized' orphan —
                // the !statusHasAccount branch, the Host wrote the account
                // record around page-open time but the slug is not (yet) a
                // projected account — needs the one-shot settle reload so
                // the new card renders without a manual refresh. The Set keeps
                // it exactly once per slug even though the prune below clears
                // the tracked attempt before this load's first publish.
                if (listed.phase === 'authorized' && !this.statusHasAccount(listed.slug) && !this.bootstrapSettleFired.has(listed.slug)) {
                  this.bootstrapSettleFired.add(listed.slug)
                  settleReload = true
                }
              }
            }
            // Prune settled attempts from the adoption itself — before
            // this load's first publish — so a fresh page render is already
            // clean even when no attempt is running (no poll tick, no timer).
            this.pruneSettledAttempts()
            this.publish()
            this.syncPolling()
          })
          usageFlight.then((block) => {
            if (this.disposed) return
            this.usageBlock = block
            this.publish()
          })
          await Promise.all([statusFlight, usageFlight])
        })()
        await this.loadFlight
        this.loadFlight = undefined
        // Fire the bootstrap settle reload only after this flight clears
        // (a re-read issued inside the flight would just join it); the
        // bootstrapSettleFired guard keeps it exactly one-shot per slug, so
        // idle ticks never storm.
        if (settleReload && !this.disposed) void this.load(false)
      }

      /** Start (or stop) the attempt poll timer to match active attempts. */
      syncPolling() {
        const active = [...this.attempts.values()].some(attempt => attempt.phase === 'running')
        if (active && this.pollTimer === undefined && !this.disposed) {
          this.pollTimer = setInterval(() => { void this.pollAttempts() }, ATTEMPT_POLL_MS)
        } else if (!active && this.pollTimer !== undefined) {
          clearInterval(this.pollTimer)
          this.pollTimer = undefined
        }
      }

      /**
       * Whether one slug already has a Host account record in status.
       * Conservative on purpose: the slug also counts as present when it is
       * merely listed in status.order with accounts[slug] missing (a degraded
       * partial projection) — treating that as absent would spuriously
       * re-trigger the settle reload for an account already being projected.
       */
      statusHasAccount(slug) {
        const status = this.statusBlock.state === 'ready' ? this.statusBlock.value : null
        if (status === null || status === undefined) return false
        const accounts = status.accounts
        if (accounts !== null && typeof accounts === 'object' && slug in accounts) return true
        return Array.isArray(status.order) && status.order.includes(slug)
      }

      /**
       * Settled-attempt prune: drop attempts whose phase is terminal —
       * 'authorized', 'cancelled' or 'failed' — from this.attempts, for ALL
       * slugs (in-card and orphan alike), so a settled panel never lingers as
       * a permanent "Signed in" block. Running attempts are untouched: they
       * keep phase + notices + prompt + cancel. Invoke it BEFORE publish so
       * the projection it feeds already excludes the pruned panels: right
       * after the bootstrap adoption in load() (a fresh page render is clean
       * even when nothing is running and no poll tick would ever fire) and on
       * the poll tick that settles an attempt — for 'authorized' the
       * one-shot status reload (load(false)) is triggered BEFORE the prune,
       * so the new account card renders first.
       */
      pruneSettledAttempts() {
        for (const [slug, attempt] of [...this.attempts]) {
          if (attempt.phase === 'authorized' || attempt.phase === 'cancelled' || attempt.phase === 'failed') {
            this.attempts.delete(slug)
            this.authorizedReloaded.delete(slug)
          }
        }
      }

      /** Re-read every tracked attempt from the Host; prune settled attempts. */
      async pollAttempts() {
        const slugs = [...this.attempts.keys()]
        let settleReload = false
        await Promise.all(slugs.map(async (slug) => {
          try {
            const view = await this.call('getAccountLoginState', { slug })
            if (this.disposed) return
            const previous = this.attempts.get(slug)
            this.attempts.set(slug, view)
            // settle reload: 'authorized' means the Host has written the
            // account record — re-read status exactly once per slug so the
            // new card appears without a manual refresh. Two triggers, one
            // shot each (the authorizedReloaded set is the storm guard): the
            // running→authorized transition, or the first observed
            // 'authorized' for a slug that is not (yet) a status account.
            if (view.phase === 'authorized' && !this.authorizedReloaded.has(slug)) {
              const transitioned = previous !== undefined && previous.phase === 'running'
              if (transitioned || !this.statusHasAccount(slug)) {
                this.authorizedReloaded.add(slug)
                settleReload = true
              }
            }
          } catch {
            // A vanished attempt (Host restart) simply stops tracking.
            if (!this.disposed) {
              this.attempts.delete(slug)
              this.authorizedReloaded.delete(slug)
            }
          }
        }))
        if (!this.disposed) {
          // for an authorized settle, trigger the one-shot status
          // re-read FIRST so the new account card is on its way before the
          // settled panels leave the projection — one batched load covers
          // several slugs settling within the same poll.
          if (settleReload) void this.load(false)
          // Drop settled attempts (see helper doc) so the same
          // tick's projection loses their panels and the timer decision in
          // syncPolling below sees only what remains.
          this.pruneSettledAttempts()
          this.publish()
          this.syncPolling()
        }
      }

      /**
       * Start one account sign-in (fresh slug when none is given).
       * @param slug - optional existing slug to re-authenticate.
       */
      async beginLogin(slug) {
        try {
          this.clearActionError()
          const view = await this.call('beginAccountLogin', slug === undefined || slug === '' ? {} : { slug })
          this.attempts.set(view.slug, view)
          this.publish()
          this.syncPolling()
        } catch (error) {
          this.reportActionError(error)
        }
      }

      /**
       * Answer the prompt currently parked by one attempt.
       * @param slug - the account slug.
       * @param value - the answer text/option id.
       */
      async answerPrompt(slug, value) {
        try {
          this.clearActionError()
          const view = await this.call('answerAccountLoginPrompt', { slug, value })
          this.attempts.set(slug, view)
          this.publish()
        } catch (error) {
          this.reportActionError(error)
        }
      }

      /**
       * Withdraw one running attempt.
       * @param slug - the account slug.
       */
      async cancelLogin(slug) {
        try {
          this.clearActionError()
          await this.call('cancelAccountLogin', { slug })
          const view = await this.call('getAccountLoginState', { slug }).catch(() => null)
          if (view !== null) this.attempts.set(slug, view)
          this.publish()
          this.syncPolling()
        } catch (error) {
          this.reportActionError(error)
        }
      }

      /** Run one management mutation, then re-read status. */
      async mutate(method, options) {
        try {
          this.clearActionError()
          await this.call(method, options)
          await this.load(false)
        } catch (error) {
          this.reportActionError(error)
        }
      }

      /** Surface one action failure in the store. */
      reportActionError(error) {
        if (this.disposed) return
        this.actionError = errorMessage(error)
        this.publish()
      }

      /** Clear the last action failure (any successful mutation starts here). */
      clearActionError() {
        this.actionError = ''
      }

      /**
       * Preview an auth file for the confirmation dialog.
       * @param filePath - path on the Host (~, $HOME, absolute or relative).
       */
      async previewImport(filePath) {
        this.clearActionError()
        this.importPreview = null
        this.importConfirmed = false
        try {
          this.importPreview = await this.call('previewCodexImport', { filePath })
          this.publish()
        } catch (error) {
          this.reportActionError(error)
        }
      }

      /**
       * Apply the confirmed import.
       * @param filePath - path on the Host (~, $HOME, absolute or relative).
       * @param name - display name for the imported account.
       */
      async applyImport(filePath, name) {
        this.clearActionError()
        if (this.importConfirmed !== true) {
          this.reportActionError(new Error('the import warning must be confirmed first'))
          return
        }
        try {
          await this.call('importCodexAuth', { filePath, name, confirm: true })
          this.importPreview = null
          this.importConfirmed = false
          await this.load(false)
        } catch (error) {
          this.reportActionError(error)
        }
      }

      /** Toggle the staged import confirmation checkbox. */
      setImportConfirmed(confirmed) {
        this.importConfirmed = confirmed === true
        this.publish()
      }

      /**
       * Stage one threshold draft cell.
       * @param slug - the account slug.
       * @param window - '5h' or '7d'.
       * @param text - the raw input text.
       */
      editThreshold(slug, window, text) {
        this.thresholdDrafts.set(`${slug}/${window}`, String(text ?? ''))
        this.publish()
      }

      /**
       * Discard every staged threshold draft for one account without any
       * remote call — the edit mode's cancel path.
       * @param slug - the account slug.
       */
      clearThresholdDrafts(slug) {
        for (const window of ['5h', '7d']) this.thresholdDrafts.delete(`${slug}/${window}`)
        this.publish()
      }

      /**
       * Commit one account's staged threshold cells; invalid values are
       * refused locally (the Host validates again on write). Drafts read as
       * remaining percent — the axis the usage bars display — and convert to
       * the stored used-% contract before the mutation:
       * thresholds[window] = 100 − entered (null stays null = clear).
       * @param slug - the account slug.
       * @returns true when the mutation was sent.
       */
      async commitThresholds(slug) {
        this.clearActionError()
        const thresholds = {}
        for (const window of ['5h', '7d']) {
          const key = `${slug}/${window}`
          if (!this.thresholdDrafts.has(key)) continue
          const parsed = parseThresholdText(this.thresholdDrafts.get(key))
          if (parsed === undefined) {
            this.reportActionError(new Error(`threshold for "${window}" must be an integer from 1 to 100, or empty`))
            return false
          }
          thresholds[window] = parsed === null ? null : 100 - parsed
        }
        if (Object.keys(thresholds).length === 0) return false
        await this.mutate('setThresholds', { slug, thresholds })
        for (const window of ['5h', '7d']) this.thresholdDrafts.delete(`${slug}/${window}`)
        this.publish()
        return true
      }
    }

    // -----------------------------------------------------------------------
    // Rendered components.
    // -----------------------------------------------------------------------

    /** The settings section's nav glyph: a stacked-cards mark. */
    function CarouselSectionIcon() {
      return h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, 'aria-hidden': 'true' },
        h('rect', { x: 3, y: 7, width: 14, height: 10, rx: 2, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6 }),
        h('rect', { x: 7, y: 4, width: 14, height: 10, rx: 2, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6 }),
      )
    }

    /**
     * One usage bar in remaining-percent semantics: the fill width and the
     * value text show the percent LEFT (100 − used), e.g. 87% used renders a
     * 13% fill and "left 13%". Users enter caps as REMAINING percent (the
     * same axis); storage stays used-%, so with stored used U = 100 −
     * entered remaining R the mark lands at left = (100 − U)% = R — exactly
     * the entered number — and the fill turns hot once remaining drops to or
     * below the cap (remaining <= 100 − U). The reset countdown rides beside
     * the value. A muted cap-zone band (.ccc-bar-capzone) spans the
     * track from its left edge to the cap position (width = 100 − U % = the
     * entered remaining number). The band is stacked ABOVE the opaque
     * fill (DOM order — fill, then band, then mark), so its translucent
     * violet tints both the white fill and the dark track up to the cap
     * position and stays visible even when the fill covers nearly the whole
     * track; the thin mark keeps the topmost slot at the band's right edge.
     */
    function UsageBar(props) {
      const { t, label, entry, threshold, now } = props
      // Non-blocking first paint: before the getUsage answer lands the
      // row keeps its full label | track | value grid with an empty track
      // and a muted placeholder, so the layout does not jump when usage
      // arrives through the same store subscription.
      if (entry === null) return h('div', { className: 'ccc-usage-row' },
        h('span', { className: 'ccc-usage-label' }, label),
        h('div', { className: 'ccc-bar-track ccc-bar-track-empty' }),
        h('span', { className: 'ccc-usage-muted' }, t('usageUnavailable')),
      )
      const usedPercent = Math.max(0, Math.min(100, entry.used))
      const remainingPercent = 100 - usedPercent
      const hasThreshold = threshold !== null && threshold !== undefined
      const reset = entry.resetAt === null ? '' : ` · ${t('resetIn')} ${formatDuration(entry.resetAt - now)}`
      return h('div', { className: 'ccc-usage-row' },
        h('span', { className: 'ccc-usage-label' }, label),
        h('div', { className: 'ccc-bar-track' },
          h('div', {
            className: `ccc-bar-fill${hasThreshold && remainingPercent <= 100 - threshold ? ' ccc-bar-hot' : ''}`,
            style: { width: `${remainingPercent}%` },
          }),
          // Stacking: band paints over the opaque fill so the cap zone
          // reads as a persistent second layer (pointer-events:none keeps it
          // inert); the mark stays last = topmost at the cap position.
          hasThreshold
            ? h('div', { className: 'ccc-bar-capzone', style: { width: `${100 - threshold}%` } })
            : null,
          hasThreshold
            ? h('span', { className: 'ccc-bar-mark', style: { left: `${100 - threshold}%` } })
            : null,
        ),
        h('span', { className: 'ccc-usage-value' }, `${t('usageRemaining')} ${Math.round(remainingPercent)}%${reset}`),
      )
    }

    /** The pending-prompt editor of one sign-in attempt. */
    function PromptEditor(props) {
      const { t, slug, prompt, onAnswer } = props
      const [draft, setDraft] = React.useState('')
      if (prompt.kind === 'select' && Array.isArray(prompt.options)) {
        return h('div', { className: 'ccc-prompt' },
          h('div', null, prompt.message),
          h('div', { className: 'ccc-prompt-options' },
            prompt.options.map(option => h(Button, {
              key: option.id,
              onClick: () => onAnswer(slug, option.id),
            }, option.label)),
          ),
        )
      }
      return h('div', { className: 'ccc-prompt' },
        h('div', null, prompt.message),
        h('div', { className: 'ccc-prompt-row' },
          h('input', {
            className: 'ccc-input',
            type: prompt.kind === 'secret' ? 'password' : 'text',
            value: draft,
            placeholder: prompt.placeholder ?? '',
            onChange: (event) => setDraft(event.target.value),
          }),
          h(Button, { onClick: () => onAnswer(slug, draft), disabled: draft.trim() === '' }, t('answerPrompt')),
        ),
      )
    }

    /** The inline sign-in progress panel of one attempt. */
    function AttemptPanel(props) {
      const { t, slug, attempt, onAnswer, onCancel } = props
      const phaseLabel = {
        running: t('phaseRunning'),
        authorized: t('phaseAuthorized'),
        cancelled: t('phaseCancelled'),
        failed: t('phaseFailed'),
      }[attempt.phase] ?? attempt.phase
      return h('div', { className: 'ccc-attempt' },
        h('div', { className: 'ccc-attempt-phase' }, `${t('signInSection')}: ${phaseLabel}`),
        attempt.error ? h('div', { className: 'ccc-error' }, `${t('errorPrefix')}: ${attempt.error}`) : null,
        Array.isArray(attempt.notices) && attempt.notices.length > 0
          ? h('ul', { className: 'ccc-notices' },
              attempt.notices.slice(-5).map((notice, index) => h('li', { key: index },
                notice.url
                  ? h('a', { href: notice.url, target: '_blank', rel: 'noreferrer' }, notice.code ? `${notice.message} ${notice.code}` : notice.message)
                  : (notice.message || DASH),
              ))
            )
          : null,
        attempt.pendingPrompt !== null && attempt.pendingPrompt !== undefined
          ? h(PromptEditor, { t, slug, prompt: attempt.pendingPrompt, onAnswer })
          : null,
        attempt.phase === 'running'
          ? h(Button, { onClick: () => onCancel(slug) }, t('cancel'))
          : null,
      )
    }

    /** One account card: identity, usage bars, thresholds, management. */
    function AccountCard(props) {
      const { t, now, slug, account, isActive, usage, attempt, index, total, actions } = props
      const [renaming, setRenaming] = React.useState(false)
      const [nameDraft, setNameDraft] = React.useState(account.name)
      const [confirmingRemoval, setConfirmingRemoval] = React.useState(false)
      // The threshold row's edit-mode flag — local component state only;
      // no host/bridge/schema change.
      const [editingCaps, setEditingCaps] = React.useState(false)
      const thresholds = account.thresholds ?? {}
      return h('div', { className: `ccc-card${isActive ? ' ccc-card-active' : ''}` },
        h('div', { className: 'ccc-card-head' },
          renaming
            ? h('span', { className: 'ccc-rename-row' },
                h('input', {
                  className: 'ccc-input',
                  value: nameDraft,
                  onChange: (event) => setNameDraft(event.target.value),
                }),
                h(Button, {
                  onClick: () => {
                    if (nameDraft.trim() !== '' && nameDraft.trim() !== account.name) actions.rename(slug, nameDraft.trim())
                    setRenaming(false)
                  },
                  disabled: nameDraft.trim() === '',
                }, t('save')),
                h(Button, { onClick: () => { setRenaming(false); setNameDraft(account.name) } }, t('cancel')),
              )
            : h('span', { className: 'ccc-card-title' },
                h('strong', null, account.name),
                isActive ? h('span', { className: 'ccc-badge-active' }, t('activeAccount')) : null,
                account.plan ? h('span', { className: 'ccc-badge-plan' }, account.plan) : null,
                // Short accountId chip — locale-neutral bare id, first 8
                // chars, so two entries collapsed onto one ChatGPT account are
                // visible at a glance. Absent (null/empty) → no chip.
                typeof account.accountId === 'string' && account.accountId !== ''
                  ? h('span', { className: 'ccc-id-chip', title: account.accountId }, `id ${account.accountId.slice(0, 8)}`)
                  : null,
              ),
          !renaming
            ? h('span', { className: 'ccc-card-actions' },
                h(Button, { onClick: () => setRenaming(true), disabled: attempt?.phase === 'running' }, t('rename')),
                h(Button, { onClick: () => actions.move(slug, -1), disabled: index === 0 }, t('moveUp')),
                h(Button, { onClick: () => actions.move(slug, 1), disabled: index === total - 1 }, t('moveDown')),
                confirmingRemoval
                  ? h('span', { className: 'ccc-confirm-row' },
                      isActive ? h('span', { className: 'ccc-warning' }, t('removeActiveWarning')) : null,
                      h(Button, { onClick: () => { setConfirmingRemoval(false); actions.remove(slug) } }, t('remove')),
                      h(Button, { onClick: () => setConfirmingRemoval(false) }, t('cancel')),
                    )
                  : h(Button, { onClick: () => setConfirmingRemoval(true), disabled: attempt?.phase === 'running' }, t('remove')),
              )
            : null,
        ),
        h('div', { className: 'ccc-card-meta' },
          account.hasCredential
            ? (account.expires === null || account.expires === undefined
                ? h('span', { className: 'ccc-usage-muted' }, t('expiresNever'))
                : h('span', { className: 'ccc-usage-muted' }, `${t('expires')} ${formatInstant(account.expires)}`))
            : h('span', { className: 'ccc-usage-muted' }, t('login')),
        ),
        h(UsageBar, { t, label: t('usage5h'), entry: windowEntry(usage, slug, '5h'), threshold: thresholds['5h'] ?? null, now }),
        h(UsageBar, { t, label: t('usage7d'), entry: windowEntry(usage, slug, '7d'), threshold: thresholds['7d'] ?? null, now }),
        // Collapsed by default to a cap summary — one chip per window
        // in remaining semantics (the bars' axis), "plan default" for a null
        // cap — behind a single edit control. Opening stages the drafts from
        // the stored values (100 − used, null → empty) so the inputs arrive
        // pre-filled; Save runs the existing commit path and collapses on a
        // successful mutate; Cancel discards the staged drafts with no
        // remote call. A validation refusal keeps the row expanded so the
        // visible error line can be fixed in place.
        h('div', { className: 'ccc-thresholds' },
          ...(editingCaps
            ? ['5h', '7d'].map((window) => h('label', { key: window, className: 'ccc-threshold-cell' },
                h('span', null, `${t(window === '5h' ? 'threshold5h' : 'threshold7d')}: `),
                h('input', {
                  className: 'ccc-input ccc-input-narrow',
                  type: 'number',
                  min: 1,
                  max: 100,
                  placeholder: t('thresholdDefault'),
                  value: actions.thresholdDraft(slug, window),
                  onChange: (event) => actions.editThreshold(slug, window, event.target.value),
                }),
              ))
            : ['5h', '7d'].map((window) => h('span', { key: `cap-chip-${window}`, className: 'ccc-cap-chip' },
                `${window}: ${thresholds[window] === null || thresholds[window] === undefined
                  ? t('thresholdDefault')
                  : `${100 - thresholds[window]}%`}`))),
          ...(editingCaps
            ? [
                h(Button, {
                  onClick: () => {
                    void actions.commitThresholds(slug).then((committed) => {
                      if (committed) setEditingCaps(false)
                    })
                  },
                  disabled: actions.thresholdDraft(slug, '5h') === '' && actions.thresholdDraft(slug, '7d') === '',
                }, t('save')),
                h(Button, {
                  onClick: () => { actions.clearThresholdDrafts(slug); setEditingCaps(false) },
                }, t('cancel')),
              ]
            : [
                h(Button, {
                  onClick: () => {
                    for (const window of ['5h', '7d']) {
                      const stored = thresholds[window] ?? null
                      actions.editThreshold(slug, window, stored === null ? '' : String(100 - stored))
                    }
                    setEditingCaps(true)
                  },
                }, t('editCaps')),
              ]),
        ),
        attempt !== undefined && attempt !== null
          ? h(AttemptPanel, { t, slug, attempt, onAnswer: actions.answerPrompt, onCancel: actions.cancelLogin })
          : h('div', { className: 'ccc-card-login' },
              h(Button, {
                onClick: () => void actions.beginLogin(slug),
                disabled: attempt?.phase === 'running',
              }, account.hasCredential ? t('relogin') : t('login')),
            ),
      )
    }

    /** The auth.json import block with its explicit confirmation gate. */
    function ImportBlock(props) {
      const { t, actions, projection } = props
      const [pathDraft, setPathDraft] = React.useState('')
      const [nameDraft, setNameDraft] = React.useState('')
      const preview = projection.importPreview
      return h('div', { className: 'ccc-card ccc-import' },
        h('h4', null, t('importTitle')),
        h('div', { className: 'ccc-prompt-row' },
          h('input', {
            className: 'ccc-input',
            type: 'text',
            value: pathDraft,
            placeholder: '~/.codex/auth.json',
            onChange: (event) => setPathDraft(event.target.value),
          }),
          h(Button, { onClick: () => void actions.previewImport(pathDraft.trim()), disabled: pathDraft.trim() === '' }, t('importPreview')),
        ),
        preview !== null && preview !== undefined
          ? h('div', { className: 'ccc-import-preview' },
              h('div', null, `${t('importAccountId')}: ${preview.accountId ?? DASH}`),
              h('div', null, `${t('importExpires')}: ${preview.expires === null || preview.expires === undefined ? DASH : formatInstant(preview.expires)}`),
              h('div', { className: 'ccc-warning' }, t('importWarning')),
              h('label', { className: 'ccc-confirm-row' },
                h('input', {
                  type: 'checkbox',
                  checked: projection.importConfirmed === true,
                  onChange: (event) => actions.setImportConfirmed(event.target.checked),
                }),
                t('importConfirm'),
              ),
              h('div', { className: 'ccc-prompt-row' },
                h('input', {
                  className: 'ccc-input',
                  type: 'text',
                  value: nameDraft,
                  placeholder: 'Work',
                  onChange: (event) => setNameDraft(event.target.value),
                }),
                h(Button, {
                  onClick: () => void actions.applyImport(pathDraft.trim(), nameDraft.trim() || 'Imported'),
                  disabled: projection.importConfirmed !== true || nameDraft.trim() === '',
                }, t('importApply')),
              ),
            )
          : null,
      )
    }

    /**
     * The whole settings page body.
     */
    function CarouselPage(props) {
      const { t, actions, bridge, useCarousel } = props
      // Subscription hook bound by the renderer from the injected face's
      // hooks.carousel store: every publish re-renders this component with
      // the new projection. Rules of Hooks — called unconditionally here.
      const projection = useCarousel((snapshot) => snapshot)
      React.useEffect(() => { void bridge.ensure() }, [])
      if (bridge.phase === 'unavailable') {
        return h('div', { className: 'ccc-page' }, h('p', { className: 'ccc-error' }, t('bridgeUnavailable')))
      }
      // Non-blocking first paint: the full section shell — title,
      // description, status strip with Refresh usage, add/import blocks —
      // renders from local state alone, before any network answer. Only the
      // card region degrades: skeleton cards while the Host status is still
      // pending, real cards once it lands, and usage rows stay muted until
      // getUsage resolves — every later fill-in re-renders through this same
      // store subscription, so nothing blocks on the bridge round-trips.
      const status = projection.bridge.status
      const hasStatus = status !== null && status !== undefined
      // All Host timestamps (expires, resetAt, resumeAt) are epoch
      // milliseconds; formatInstant/formatDuration consume them directly.
      const now = Date.now()
      const exhausted = projection.bridge.exhausted
      // A degraded Host may deliver partial projections: normalise the two
      // fields the card grid reads so any valid status stays renderable.
      const order = Array.isArray(status?.order) ? status.order : []
      const accounts = hasStatus && status.accounts !== null && typeof status.accounts === 'object' ? status.accounts : {}
      // Route conflicts from the Host's read-only scan: record keys held by
      // foreign entries. Absent or empty renders no notice.
      const conflicts = Array.isArray(status?.conflicts) ? status.conflicts.filter(entry => typeof entry === 'string') : []
      // Pending sign-ins: beginLogin starts a FRESH slug — the Host holds
      // no account record for it until the flow authorizes — so an attempt
      // whose slug is not in the order list would otherwise be invisible (the
      // card grid only renders ordered slugs). These orphan attempts get a
      // standalone panel region between the card area and the add row.
      const orphanAttempts = Object.values(projection.attempts ?? {})
        .filter((attempt) => attempt !== null && !order.includes(attempt.slug))
      return h('div', { className: 'ccc-page' },
        h('h3', null, t('title')),
        h('p', { className: 'ccc-description' }, t('description')),
        h('p', { className: 'ccc-connection-hint' }, t('connectionHint')),
        // Bridge failures surface as a visible alert while the status
        // read is down; the next successful load clears them.
        projection.bridge.error
          ? h('p', { className: 'ccc-error' }, `${t('errorPrefix')}: ${projection.bridge.error}`)
          : null,
        // Action failures (login, mutations, import) surface here instead of
        // vanishing into the store; the next successful action clears them.
        projection.actionError
          ? h('p', { className: 'ccc-error', role: 'alert' }, projection.actionError)
          : null,
        // Route/provider conflicts: a persistent guidance notice naming the
        // occupied record keys. Detection is read-only — nothing was
        // overwritten until the operator resolves the clash and retries.
        conflicts.length > 0
          ? h('p', { className: 'ccc-conflict', role: 'alert' },
              `${t('routeConflictTitle')}: ${conflicts.join(', ')} — ${t('routeConflictHint')}`)
          : null,
        h('div', { className: 'ccc-status-strip' },
          projection.bridge.degraded
            ? h('span', { className: 'ccc-warning', title: t('degradedHint') }, t('degraded'))
            : null,
          exhausted !== null && exhausted !== undefined
            ? h('span', { className: 'ccc-warning' },
                `${t('exhausted')} — ${t('exhaustedHint')}${typeof exhausted.resumeAt === 'number' ? ` (${t('resumeAt')} ${formatInstant(exhausted.resumeAt)})` : ''}`)
            : null,
          h(Button, { onClick: () => void bridge.load(true), disabled: bridge.phase === 'mounting' }, t('refreshUsage')),
        ),
        hasStatus && status.knobs !== null && status.knobs !== undefined
          ? h('p', {
              className: 'ccc-usage-muted',
              title: `${t('knobsTitle')} — ${t('knobsEditHint')}`,
            }, `${t('knobsTitle')}: ${status.knobs.usageSourceEnabled === false ? t('usageSourceOff') : t('usageSourceOn')} · TTL ${status.knobs.usageTtlMs ?? DASH}ms · ${t('failuresLabel')} ${status.knobs.degradedAfterFailures ?? DASH}`)
          : null,
        !hasStatus
          ? h('div', { className: 'ccc-cards' },
              ...[0, 1].map((index) => h('div', { key: `skeleton-${index}`, className: 'ccc-card ccc-card-skeleton' },
                h('span', { className: 'ccc-usage-muted' }, t('loading')),
              )),
            )
          : order.length === 0
            ? h('p', { className: 'ccc-usage-muted' }, t('noAccounts'))
            : h('div', { className: 'ccc-cards' },
                order.map((slug, index) => h(AccountCard, {
                  key: slug,
                  t,
                  now,
                  slug,
                  account: accounts[slug] ?? { name: slug, plan: null, thresholds: null, expires: null, hasCredential: false, accountId: null },
                  isActive: status.activeId === slug,
                  usage: projection.bridge.usage,
                  attempt: projection.attempts[slug] ?? null,
                  index,
                  total: order.length,
                  actions,
                })),
              ),
        // One standalone AttemptPanel per orphan (fresh-slug) attempt —
        // same wiring AccountCard uses for its own attempt (answer + cancel),
        // wrapped in the section's card-region chrome for consistent spacing.
        orphanAttempts.length > 0
          ? h('div', { className: 'ccc-cards' },
              ...orphanAttempts.map((attempt) => h(AttemptPanel, {
                key: attempt.slug,
                t,
                slug: attempt.slug,
                attempt,
                onAnswer: actions.answerPrompt,
                onCancel: actions.cancelLogin,
              })),
            )
          : null,
        h('div', { className: 'ccc-card ccc-add-row' },
          h(Button, { onClick: () => void actions.beginLogin(undefined) }, t('addAccount')),
        ),
        h(ImportBlock, { t, actions, projection }),
      )
    }

    // -----------------------------------------------------------------------
    // Section wrapper.
    // -----------------------------------------------------------------------

    /**
     * The settings shell's section body: the carousel page over the bridge
     * store. The first mount kicks the bridge bootstrap; later mounts join
     * its flight.
     */
    function CarouselSection(props) {
      // Styling never depends solely on apply-time context assumptions —
      // the mount effect re-checks the stylesheet against the document
      // captured at apply (idempotent via the #ccc-styles guard).
      React.useEffect(() => { props.ensureInfo(); ensureSectionStyles(appliedDocument) }, [])
      return h(CarouselPage, props)
    }

    // -----------------------------------------------------------------------
    // Plugin face.
    // -----------------------------------------------------------------------

    return {
      // Process boundary: the browser ctx injects ['slots', 'locale', 'remote'] — per-process; index.js's host Cordis list is deliberately different.
      inject: ['slots', 'locale', 'remote'],
      /**
       * Mount the dictionaries and the dedicated settings section.
       * @param ctx - the browser plugin context.
       */
      async apply(ctx) {
        // Self-diagnostics: the whole body runs inside try/catch so a
        // silent failure is still visible to a probe — window.__CCC_APPLIED__
        // carries ok/at (or ok:false with the message) plus one console line,
        // and the error is never rethrown into the host loader.
        try {
          // Resolve the package-local chunks BEFORE any mount-time surface
          // exists: dictionaries and styles are awaited up front, so the
          // registration/injection below sees the full face on its first
          // pass — mount order and state are functionally identical to the
          // pre-split synchronous path, only shifted past the (same-origin,
          // tiny) chunk fetches.
          const [dictionaries, styles] = await Promise.all([
            require.async('./client.i18n.js'),
            require.async('./client.styles.js'),
          ])
          const { en, ru, zh } = dictionaries
          ensureUsableDocument = styles.ensureUsableDocument
          ensureSectionStyles = styles.ensureSectionStyles
          // Proxy-safe context document read: the real client ctx is a
          // proxy exposing only injected/declared properties, so an
          // undeclared `document` access throws (`cannot get property
          // "document" without inject`). Guard the read and let the resolver
          // fall back to the global document — 'document' is deliberately
          // NOT added to the inject lists. Remember what resolved for the
          // mount-time style re-check (CarouselSection's effect); apply
          // itself still injects eagerly.
          let ctxDoc = null
          try {
            ctxDoc = ctx.document ?? null
          } catch (_) {
            // Proxy ctx without an injected document: fall through to null
            // and let ensureUsableDocument resolve the global document.
            ctxDoc = null
          }
          appliedDocument = ensureUsableDocument(ctxDoc)
          // Ship the section's styling with the plugin itself — one
          // inline <style> per document, injected on apply (id-guarded, so a
          // re-mount never duplicates it). The context may carry its own
          // document (test doubles); otherwise fall back to the global one.
          ensureSectionStyles(appliedDocument)
          ctx.effect(() => ctx.locale.register(NS, { en, ru, zh }), 'chatgpt-codex-rotation: dictionaries')
          const t = ctx.locale.bind(NS)
          const bridge = new CarouselBridgeController(ctx)
          ctx.effect(() => () => bridge.dispose(), 'chatgpt-codex-rotation: settings bridge')

          /** The renderer-bound action face of the page. */
          const actions = {
            beginLogin: (slug) => void bridge.beginLogin(slug),
            answerPrompt: (slug, value) => void bridge.answerPrompt(slug, value),
            cancelLogin: (slug) => void bridge.cancelLogin(slug),
            remove: (slug) => void bridge.mutate('removeAccount', { slug }),
            rename: (slug, name) => void bridge.mutate('renameAccount', { slug, name }),
            move: (slug, delta) => {
              const status = bridge.statusBlock.value
              if (status === null || status === undefined) return
              const order = [...status.order]
              const index = order.indexOf(slug)
              const target = index + delta
              if (index < 0 || target < 0 || target >= order.length) return
              ;[order[index], order[target]] = [order[target], order[index]]
              void bridge.mutate('reorderAccounts', { order })
            },
            editThreshold: (slug, window, text) => bridge.editThreshold(slug, window, text),
            thresholdDraft: (slug, window) => bridge.thresholdDrafts.get(`${slug}/${window}`) ?? '',
            clearThresholdDrafts: (slug) => bridge.clearThresholdDrafts(slug),
            commitThresholds: (slug) => bridge.commitThresholds(slug),
            previewImport: (filePath) => void bridge.previewImport(filePath),
            applyImport: (filePath, name) => void bridge.applyImport(filePath, name),
            setImportConfirmed: (confirmed) => bridge.setImportConfirmed(confirmed),
          }

          /**
           * The injected face the settings shell binds into render props. The
           * renderer's bindInjectSources turns hooks.carousel into a
           * useCarousel subscription prop (useSyncExternalStore over the
           * snapshot store), so every publish re-renders the section.
           */
          const inject = () => ({
            hooks: { carousel: bridge.store },
            ensureInfo: () => void bridge.ensure(),
            refreshInfo: () => void bridge.load(true),
            ...actions,
          })

          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: PLUGIN_NS,
            order: 40,
            label: () => t('sectionNav'),
            locale: NS,
            inject,
          }, (renderProps) => h(CarouselSection, { ...renderProps, t, actions, bridge })))
          ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
            name: 'settings.section.icon',
            id: PLUGIN_NS,
            order: 0,
          }, CarouselSectionIcon))

          // Success marker + single console line (no credential/token content).
          if (typeof window !== 'undefined') {
            window.__CCC_APPLIED__ = { ok: true, at: Date.now() }
          }
          console.info('[chatgpt-codex-rotation] applied')
        } catch (err) {
          // Failure marker so a probe can see the failure without console
          // archaeology; the error is deliberately NOT rethrown.
          console.error('[chatgpt-codex-rotation] apply failed:', err)
          if (typeof window !== 'undefined') {
            window.__CCC_APPLIED__ = { ok: false, error: String(err && err.message || err) }
          }
        }
      },
    }
  },
})
/**
 * Per-account ChatGPT (Codex) sign-in for the carousel.
 *
 * Store injection is possible and used (docs/DECISIONS.md D8): pi-ai's
 * `Models.login()` persists whatever the OAuth flow returns through
 * `credentials.modify(providerId, ...)` (@earendil-works/pi-ai/dist/models.js,
 * the `login` method), and `createModels(CreateModelsOptions)` accepts a
 * custom `CredentialStore` (dist/models.d.ts, `CreateModelsOptions`). So the
 * plugin runs pi-ai's own `openaiCodexOAuth` flow — browser PKCE and headless
 * device-code, both offered by the flow's method select prompt — over a store
 * that maps the provider id onto one account's master record. No OAuth
 * protocol is reimplemented here.
 *
 * The vocabulary translation (pi-ai `AuthInteraction` ⇄ the seam's
 * `AuthorizationSession`) mirrors dsh-llm-pi-ai/src/login.ts (`relay`/`restate`):
 * that module is not importable as runtime code (the package ships compiled
 * lib only), and keeping our own copy decouples this plugin from a peer's
 * internals across the 0.2.x/0.3.x dual-support window.
 *
 * Flow-key semantics: `ctx.authorization.registerFlow` refuses a key that is
 * already claimed (`DUPLICATE_FLOW`, dsh-authorization/src/index.ts), so the
 * existing `llm-pi-ai/openai-codex` flow stays owned by dsh-llm-pi-ai and
 * every carousel flow registers under this plugin's own scope:
 * `chatgpt-codex-rotation/acct-<slug>`. See DECISIONS D10 for the residual
 * desync risk when someone signs in through the stock pi-ai flow instead.
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation/login
 */

import { createModels } from '@earendil-works/pi-ai'
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex'
import { accountRecordKey } from './keys.js'
import { decodeJwtPayload } from './codex-import.js'
import { fromPiCredential, isOAuthCredential, isShapedRecord, normalizeOAuthHints, toPiCredential } from './pi-credential.js'

/** The pi-ai provider id this plugin signs accounts into. */
export const CODEX_PROVIDER_ID = 'openai-codex'

/** Error type for login-flow failures raised by this module. */
export class LoginError extends Error {
  /**
   * @param message - human-readable description; never contains token values.
   * @param code - stable machine code.
   */
  constructor(message, code) {
    super(message)
    this.name = 'LoginError'
    this.code = code
  }
}

/**
 * Restate one pi-ai auth event in the seam's notice vocabulary. Mirrors
 * dsh-llm-pi-ai/src/login.ts `relay`: a device-code grant carries where to go
 * and what to type there at once, hence `code` beside `url`.
 * @param event - the pi-ai AuthEvent.
 * @param session - the attempt to report it to.
 */
export function relayEvent(event, session) {
  switch (event.type) {
    case 'info': {
      const link = event.links?.[0]
      session.notify({ message: event.message, ...(link === undefined ? {} : { url: link.url }) })
      return
    }
    case 'auth_url':
      session.notify({
        message: event.instructions ?? 'Open this page to continue signing in.',
        url: event.url,
      })
      return
    case 'device_code':
      session.notify({
        message: 'Enter this code on the verification page to finish signing in.',
        url: event.verificationUri,
        code: event.userCode,
      })
      return
    case 'progress':
      session.notify({ message: event.message })
      return
    default:
      // The pi-ai event union is open to new members: an unknown one still
      // shows the human that something is happening rather than going silent.
      session.notify({ message: 'Signing in…' })
  }
}

/**
 * Restate one pi-ai prompt in the seam's question vocabulary. Mirrors
 * dsh-llm-pi-ai/src/login.ts `restate`, including carrying the prompt's own
 * signal (how a race withdraws the losing question).
 * @param prompt - the pi-ai AuthPrompt.
 * @returns the neutral AuthorizationPrompt.
 */
export function restatePrompt(prompt) {
  const signal = prompt.signal === undefined ? {} : { signal: prompt.signal }
  switch (prompt.type) {
    case 'select':
      return { ...signal, kind: 'select', message: prompt.message, options: prompt.options }
    case 'secret':
      return {
        ...signal,
        kind: 'secret',
        message: prompt.message,
        ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }),
      }
    default:
      return {
        ...signal,
        kind: 'text',
        message: prompt.message,
        ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }),
      }
  }
}

/**
 * Adapt a seam `AuthorizationSession` into the pi-ai `AuthInteraction` the
 * OAuth flow consumes.
 * @param session - the running authorization attempt.
 * @returns the interaction object for `models.login`.
 */
export function piInteractionFrom(session) {
  return {
    signal: session.signal,
    notify: (event) => relayEvent(event, session),
    prompt: (prompt) => session.prompt(restatePrompt(prompt)),
  }
}

/**
 * A pi-ai `CredentialStore` over one account's master record. pi-ai owns the
 * refresh and the login persistence; this store only addresses the record —
 * every write goes through the credential seam's serialized `modifyRecord`.
 * A master key already occupied by a foreign record aborts the write with
 * `ROUTE_OCCUPIED` (nothing is overwritten until the operator resolves).
 * @param engine - the carousel engine (owns the credential service).
 * @param slug - the account whose master record serves as storage.
 * @returns the store to hand `createModels()`.
 */
export function accountCredentialStore(engine, slug) {
  const credentials = engine.credentials
  const key = accountRecordKey(slug)
  return {
    async read() {
      const record = await credentials.readRecord(key)
      if (record !== undefined && !isOAuthCredential(record.payload)) return undefined
      return toPiCredential(record)
    },
    async list() {
      const record = await credentials.readRecord(key)
      return record === undefined ? [] : [{ providerId: CODEX_PROVIDER_ID, type: 'oauth' }]
    },
    async modify(_providerId, mutate) {
      const stored = await credentials.modifyRecord(key, async (current) => {
        // Conflict guard: a foreign occupant of the master key aborts the
        // pi-ai persistence before it commits, so the login surfaces
        // ROUTE_OCCUPIED instead of silently replacing the clash.
        if (current !== undefined && !isShapedRecord(current)) {
          throw new LoginError(
            `the master record "${key}" is occupied by a credential this plugin does not shape; resolve the clash before signing in "${slug}"`,
            'ROUTE_OCCUPIED')
        }
        const next = await mutate(toPiCredential(current))
        if (next === undefined) return undefined
        const record = fromPiCredential(next)
        // Identity stability: pi-ai replaces the credential payload wholesale,
        // so carry any hints already on the record across the rewrite — a
        // re-sign-in must not lose the app registration it reuses.
        const kept = current !== undefined && current.kind === 'grant'
          ? normalizeOAuthHints(current.payload?.oauthHints)
          : undefined
        if (kept !== undefined) record.payload.oauthHints = kept
        return record
      })
      return toPiCredential(stored)
    },
    async delete() {
      await credentials.deleteRecord(key)
    },
  }
}

/**
 * The default login collection: pi-ai's own openai-codex provider over the
 * account store. Exported for tests to substitute; production never does.
 * @param store - the account credential store.
 * @returns a pi-ai Models collection holding only the codex provider.
 */
export function createLoginModels(store) {
  const models = createModels({ credentials: store })
  models.setProvider(openaiCodexProvider())
  return models
}

/**
 * Find another carousel entry whose master carries the same accountId as a
 * freshly persisted credential — the settle-time detection for a sign-in that
 * silently reused an existing grant instead of issuing one for a distinct
 * account (two entries collapsing onto one underlying ChatGPT account). The
 * account being signed in is never its own clash (a re-sign-in replaces its
 * own master in place). Entries whose master cannot be read are skipped: an
 * unreadable record cannot be compared, so it cannot clash.
 * @param engine - the carousel engine.
 * @param slug - the account just signed in (excluded from the comparison).
 * @param credential - the persisted master credential to compare against.
 * @returns `{slug, name}` of the first clashing entry, or null when distinct.
 */
async function findAccountClash(engine, slug, credential) {
  if (typeof credential.accountId !== 'string' || credential.accountId === '') return null
  const state = await engine.readState()
  for (const other of state.order) {
    if (other === slug) continue
    let master
    try {
      master = await engine.readMaster(other)
    } catch {
      continue
    }
    if (master !== undefined && master.accountId === credential.accountId) {
      return { slug: other, name: state.accounts[other]?.name ?? other }
    }
  }
  return null
}

/**
 * Observe the app registration the flow actually uses: the `client_id`
 * parameter of an observed authorize URL. Returns null when the URL is
 * unparseable or carries no client_id — nothing observable means no hint,
 * never a fabricated one.
 * @param url - the observed notification URL.
 * @returns the client id string, or null.
 */
function observeClientIdFromUrl(url) {
  if (typeof url !== 'string') return null
  try {
    const clientId = new URL(url).searchParams.get('client_id')
    return typeof clientId === 'string' && clientId !== '' ? clientId : null
  } catch {
    return null
  }
}

/**
 * Pre-fill a stored authorize URL with the account's identity hints: the
 * standard OAuth authorize parameters (`client_id`, `id_token_hint`,
 * `login_hint`), each added only when the stored hints actually carry it and
 * the URL does not already set it. Best-effort by contract — an unparseable
 * URL is presented as the flow gave it, never blocking the sign-in.
 * @param url - the authorize URL the flow produced.
 * @param hints - the account's stored (normalized) identity hints.
 * @returns the augmented URL string.
 */
function augmentAuthorizeUrl(url, hints) {
  try {
    const parsed = new URL(url)
    if (hints.clientId !== undefined && !parsed.searchParams.has('client_id')) {
      parsed.searchParams.set('client_id', hints.clientId)
    }
    if (hints.idTokenHint !== undefined && !parsed.searchParams.has('id_token_hint')) {
      parsed.searchParams.set('id_token_hint', hints.idTokenHint)
    }
    if (hints.loginHint !== undefined && !parsed.searchParams.has('login_hint')) {
      parsed.searchParams.set('login_hint', hints.loginHint)
    }
    return parsed.toString()
  } catch {
    return url
  }
}

/**
 * A pre-fill login hint from the issued access token: its `email` claim when
 * the token actually carries one (the scope asks for profile/email), and
 * undefined otherwise — hints describe what was issued, nothing invented.
 * @param accessToken - the JWT access token the flow persisted.
 * @returns the login hint string, or undefined when not observable.
 */
function loginHintFromAccessToken(accessToken) {
  const payload = decodeJwtPayload(accessToken)
  const email = payload?.email
  return typeof email === 'string' && email !== '' ? email : undefined
}

/**
 * Run one account sign-in end to end: prompt the display name, run pi-ai's
 * Codex OAuth flow (browser PKCE or device-code — the flow prompts which),
 * persist the credential into the account's master record through the store,
 * and append the account to the carousel order. The first account becomes
 * active immediately; later accounts are appended without stealing activity.
 *
 * Duplicate-account guard: at settle, when the persisted credential's
 * accountId equals another entry's, the attempt relays a notice naming that
 * entry and parks a keep/cancel select — keep proceeds with the aliased
 * entry, cancel removes the attempt's account via {@link removeAccount}
 * (state entry and master record) without adding anything. Both fresh
 * sign-in and re-sign-in paths run through this guard; the name prompt still
 * precedes the OAuth flow unchanged.
 *
 * Identity stability (reauth): when the account's master already carries
 * `oauthHints`, the authorize URL presented to the human is pre-filled with
 * them (same app registration across re-sign-ins); at settle the hints are
 * captured/refreshed from what the flow actually issued or observed (the
 * authorize URL's client_id, the access token's email claim) so future
 * reauths reuse them. Records with nothing observable keep the plain
 * dynamic-registration path — no hints member is written.
 * @param options.engine - the carousel engine.
 * @param options.slug - the pre-generated account slug (the flow key).
 * @param options.session - the authorization attempt to talk through.
 * @param options.modelsFactory - optional test substitute for {@link createLoginModels}.
 * @returns `{slug, name}` of the settled account.
 */
export async function loginAccount({ engine, slug, session, modelsFactory = createLoginModels }) {
  const name = await session.prompt({
    kind: 'text',
    message: 'Name this ChatGPT account (for example: "work", "personal"):',
  })
  const store = accountCredentialStore(engine, slug)
  const models = modelsFactory(store)
  // Reauth identity stability: hints stored on the account's master (a
  // re-sign-in of an existing account) pre-fill the authorize URL this flow
  // presents; a fresh slug has none and takes the plain path.
  const existing = await engine.readMaster(slug).catch(() => undefined)
  const existingHints = existing === undefined ? undefined : normalizeOAuthHints(existing.oauthHints)
  const observed = { clientId: null }
  const baseInteraction = piInteractionFrom(session)
  const interaction = {
    ...baseInteraction,
    notify: (event) => {
      if (event !== null && typeof event === 'object') {
        // Capture the app registration the flow actually uses (the observed
        // authorize URL's client_id); first observation wins.
        if (typeof event.url === 'string') observed.clientId ??= observeClientIdFromUrl(event.url)
        for (const link of event.links ?? []) {
          if (link !== null && typeof link === 'object' && typeof link.url === 'string') {
            observed.clientId ??= observeClientIdFromUrl(link.url)
          }
        }
        // Present the authorize URL with the stored identity hints when the
        // account carries any.
        if (existingHints !== undefined && event.type === 'auth_url' && typeof event.url === 'string') {
          return baseInteraction.notify({ ...event, url: augmentAuthorizeUrl(event.url, existingHints) })
        }
      }
      baseInteraction.notify(event)
    },
  }
  // pi-ai persists the returned credential through the store above, which is
  // what commits the master record under this flow's key.
  await models.login(CODEX_PROVIDER_ID, 'oauth', interaction)
  const stored = await engine.readMaster(slug)
  if (stored === undefined) {
    throw new LoginError('the sign-in completed but no credential was stored', 'NO_PERSISTED_CREDENTIAL')
  }
  const displayName = name.trim() === '' ? slug : name.trim()
  // Append before the duplicate check so a cancel can exercise removeAccount's
  // full removal semantics (state entry + master record) on both paths.
  const state = await engine.readState()
  if (!state.order.includes(slug)) {
    await engine.addAccount({ name: displayName, slug })
  }
  const clash = await findAccountClash(engine, slug, stored)
  if (clash !== null) {
    session.notify({ message: `This ChatGPT account is already in the carousel as «${clash.name}»` })
    const choice = await session.prompt({
      kind: 'select',
      message: 'Keep as a separate entry, or cancel and sign in with a different account?',
      options: [
        { id: 'keep', label: 'Keep' },
        { id: 'cancel', label: 'Cancel' },
      ],
    })
    if (choice === 'cancel') {
      await engine.removeAccount(slug)
      return { slug, name: displayName }
    }
  }
  // Capture/refresh the identity hints at settle so future reauths of this
  // account reuse the same app registration: what the flow actually issued
  // or observed wins over what was stored before. Nothing observable and
  // nothing stored writes no hints member (the plain dynamic-registration
  // path stays untouched).
  const loginHint = loginHintFromAccessToken(stored.access)
  const mergedHints = normalizeOAuthHints({
    ...(existingHints ?? {}),
    ...(observed.clientId === null ? {} : { clientId: observed.clientId }),
    ...(loginHint === undefined ? {} : { loginHint }),
  })
  if (mergedHints !== undefined) {
    await engine.writeMaster(slug, stored, mergedHints)
  }
  const after = await engine.readState()
  if (after.activeId === null) await engine.rotateTo(slug)
  return { slug, name: displayName }
}

/**
 * Register the "add account" authorization flow for one slug. The caller
 * (settings bridge, test harness) generates the slug so the flow key is known
 * before the human starts; `run()` asks for the display name itself.
 * @param ctx - the plugin context carrying `ctx.authorization`.
 * @param engine - the carousel engine.
 * @param options.slug - the account slug; must be fresh (no master, not in order).
 * @param options.modelsFactory - optional test substitute.
 * @returns a disposer withdrawing the flow.
 */
export function registerAccountLoginFlow(ctx, engine, { slug, modelsFactory }) {
  return ctx.authorization.registerFlow({
    key: accountRecordKey(slug),
    label: `ChatGPT (Codex) account ${slug}`,
    methods: [{ id: 'oauth', label: 'Sign in with ChatGPT' }],
    async run(session) {
      await loginAccount({ engine, slug, session, ...(modelsFactory === undefined ? {} : { modelsFactory }) })
    },
  })
}
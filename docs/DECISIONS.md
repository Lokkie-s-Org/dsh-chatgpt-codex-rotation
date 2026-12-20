# Decision log — ChatGPT/Codex Rotation

Evidence anchors are `file:line` into the read-only DSH runtime
installation (`<dsh-runtime>/node_modules/`; DSH 0.2.x, pi-ai 1.9.x)
unless noted otherwise.

## Package skeleton + credential plane

### D1. Credential shape stored in master records: pi-ai OAuthCredential verbatim

The pi-ai Codex flow builds `{type:'oauth', access, refresh, expires, accountId}`
(`@earendil-works/pi-ai/dist/auth/oauth/openai-codex.js`, `credentialsFromToken`;
`accountId` is extracted from the access-token JWT claim
`https://api.openai.com/auth → chatgpt_account_id`, `getAccountId`). The harness
side stores that object verbatim as a `grant` record payload
(`@deepseek-ai/dsh-llm-pi-ai/src/auth.ts` — `toRecord`: `{kind:'grant', payload: jsonImage(credential)}`;
the seam itself never interprets the payload — `dsh-credentials/src/types.ts`,
`GrantRecord`). Master records therefore copy the credential verbatim; the only
normalization is stripping explicitly-undefined members (same reasoning as
pi-ai adapter's `jsonImage`, `dsh-llm-pi-ai/src/auth.ts:41-62`), because the
local store's strict validator refuses unrepresentable JSON values.

Note the field naming split: pi-ai uses camelCase `accountId`; the Codex CLI
auth document uses snake_case `account_id` (see D4). The mapper translates.

### D2. State record and master addressing: two-segment keys only

The task sketch proposed `chatgpt-codex-rotation/accounts/<slug>` for master
records. A `CredentialKey` is exactly **two** grammar-valid segments
(`dsh-credentials/src/index.ts`: `KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/`,
`parseCredentialKey` rejects anything that is not `<scope>/<id>`; the local
store keys its `records:` document section by these keys —
`dsh-credentials-local/src/index.ts`). A nested path would be unstorable.
Decision: masters live at `chatgpt-codex-rotation/acct-<slug>`, the carousel
state at `chatgpt-codex-rotation/state` (grant kind, JSON payload). Slugs are
machine-generated (`a<hex>`, `src/keys.js#newAccountSlug`) so they always
compose into valid ids; user-entered names never become slugs.

### D3. Rotation semantics: read-before-write for the active target

`rotateTo(accountId)` (src/carousel.js):
- target == current active: first read the live `llm-pi-ai/openai-codex` record
  and sync the master from it, because pi-ai may have refreshed tokens inside
  its own store lock without the plugin observing (`dsh-llm-pi-ai/src/auth.ts:124-140`);
  then write the target's grant into the active record (idempotent when the
  tokens already match — no needless event).
- target != active: write the target master's grant into the active record
  under `suppressing`, then commit the state with the new `activeId`.

Race analysis for the propagation listener: the record write fans out
`credentials/record-updated` synchronously after commit (contained dispatch —
`dsh-credentials/src/index.ts`, `notifyRecordUpdated`/`fanOut`). The engine
sets `suppressing` around its own active-record writes so the listener never
mistakes a rotation for a refresh; second guard: the listener no-ops when the
master already holds identical tokens (`sameToken` over access/refresh/expires).
A crash between the record write and the state commit leaves the previous
active id pointing at a master whose tokens now sit in the active record; the
next propagation or rotate-to-active re-syncs — documented, accepted (single
operator, single-writer rotation path).

**Addendum (review 2.2):** the propagation listener can double-fire when an
external caller emits `credentials/record-updated` for the active record (e.g.
a test helper) *and* the store's own `modifyRecord` fan-out runs. Both guards
hold: the `sameToken` loop-guard makes the second pass a no-op, and
`suppressing` covers rotations. Accepted as sufficient; no code change.

### D4. auth.json import mapping

Read-only structure inspection of `~/.codex/auth.json` on a dev machine:
`{auth_mode, OPENAI_API_KEY: null, tokens: {id_token, access_token,
refresh_token, account_id}, last_refresh}`. No values are ever logged,
committed or reported; test fixtures are synthetic.

Mapping (src/codex-import.js):
- `access_token → access`, `refresh_token → refresh` (pi-ai names).
- `account_id → accountId`; fallback: pi-ai's own JWT-claim derivation from the
  access token (`openai-codex.js#getAccountId`) when the field is absent.
- `expires`: the imported document carries no `expires_in` (pi-ai computes
  `expires = now + expires_in*1000` at issuance — `openai-codex.js#readTokenResponse`).
  The derivable server-truth equivalent is the id_token's `exp` claim (epoch s → ms).
  Missing id_token/exp → loud failure telling the operator to re-login instead.
- Signature is never verified: the mapper only reads non-secret metadata; the
  tokens themselves are re-validated server-side by pi-ai on first use/refresh.

### D5. Propagation listener scope

Listener reacts only to `credentials/record-updated` whose key is exactly the
shared active record and whose payload is a grant OAuth credential of the
rotatable shape (`isOAuthCredential`). It copies the live payload verbatim into
the active account's master. Writes to master records fan out events under a
different key and are filtered by the key check — no loop. pi-ai's own
collection listing only reports `llm-pi-ai`-scoped records
(`dsh-llm-pi-ai/src/auth.ts`, `credentialStoreFrom.list()`), so masters in the
plugin scope are invisible to it and cannot confuse route status enumeration.

### D6. Package shape and dev dependency resolution

Follows the `@local/vm-session-toolkit` precedent (workspace sibling):
`package.json` with `dsh.bundle.patch` + `dsh.client` (web/immediately/inject),
a `cordis.patch.yml` insert row, flat ESM (`type: module`), host entry
`index.js` exporting `name`/`inject`/`Config`/`apply`, tests on `node --test`.
Peer ranges are broad for the dual-support rule (SPEC version strategy): dsh packages
`>=0.2.2-rc.5 <0.4.0-0`, pi-ai `>=1.8.0 <2.0.0`. Peer imports resolve at
runtime through dev-only `node_modules/@deepseek-ai/*` and
`node_modules/@earendil-works/*` symlinks into the runtime checkout (same
mechanism the toolkit uses; gitignored).

### D7. Test isolation

No test touches `$DSH_HOME/.credentials.yaml`: the credential plane runs
against an in-memory fake of the `ctx.credentials` seam that mirrors the real
semantics (serialize-per-key `modifyRecord`, event fan-out after commit —
`dsh-credentials/src/index.ts`). Synthetic credentials only (`test-...`).

## Carousel router

### D12. Waterfall priority: prepend answers before dsh-llm-retry

Cordis waterfalls run listeners **outermost-first** over a shared queue; the
last dispatch argument is the innermost `next`; a listener that returns
without calling `next()` **vetoes the rest of the chain, including the
built-in behavior** (`@deepseek-ai/cordis/lib/index.js`, `waterfall`/`_resolve`
/`register`: `options.prepend` unshifts). dsh-llm-retry registers its
`agent/request-error` listener with a plain `ctx.on`
(`dsh-llm-retry/src/index.ts:240`), so this plugin registering with
`{prepend: true}` runs ahead of it regardless of mount order. Consequences,
tested in tests/router.test.js:
- a carousel rotation answers `{kind:'retry'}` without calling `next()`:
  the retry-policy listener never sees the failure, so no backoff delay is
  spent and the turn continues on the new account immediately;
- the unified exhaustion error is thrown from the listener and propagates:
  the loop's waterfall call is not wrapped in a converting catch
  (`dsh-agent-loop/src/agent.ts:554-569` — non-retry actions fall through to
  `LlmError.fromFailure`, and a thrown listener error rethrows unchanged).

### D13. Unified error mechanism

Returning `undefined` from the error waterfall would let
`LlmError.fromFailure(finish.failure)` surface the raw per-account failure
message — not the user-facing "all limits exhausted" text. Since a thrown
listener error propagates verbatim (D12), the router throws its own
`LlmError(..., 'ACCOUNT_QUOTA')` with the nearest known reset time instead.
The same error is thrown fail-fast from the proactive path when every account
is capped, so no request is spent on a capped account.

### D14. QUOTA/429 detection on this route

The pi-ai stream layer classifies terminal errors by text
(`dsh-llm-pi-ai/src/stream.ts`, `classifyPiAiError`): quota wording → code
`QUOTA`; a leading `429`/rate-limit wording → `RATE_LIMIT`; the failure may
carry the provider HTTP `status` (`LlmFailure`, dsh-llm/src/types.ts). The
router treats as anomaly (rotate + immediate retry, per the operator's
mechanics where 429 is a desync signal, not the normal switch trigger):
code `QUOTA`; `isQuotaExceededError(message)` (dsh-llm/src/error.ts);
`status === 429`; or code `RATE_LIMIT` with `429` in the message. Accounts
that answered with an anomaly join a per-turn suspect set that proactive and
reactive rotation both skip, so a persistently-failing account is not bounced
to within the same turn; the set resets on the next turn.

### D15. UsageSource assumptions (endpoint shape was pending research)

> Superseded by D17: the report landed; the assumed shape is confirmed with
> percent semantics and the real client exists (src/usage-client.js).

Neutral interface: `getUsage(credential) → Promise<[{window:'5h'|'7d',
limit?, used, resetAt?}] | null>`; rejections and nulls count toward degraded
mode. The real client is a separate late task; until it exists the plugin
mounts with `usageSource: null` — proactive checks read as unavailable, the
degraded flag raises after `degradedAfterFailures` (default 3), requests stay
optimistic, and reactive rotation works from anomalies alone. Thresholds come
from state metadata (`thresholds` per account, plan defaults table empty until
T4); an unconfigured limit never reads as "at cap".

### D16. Caching and decision strategy

- Proactive check runs at every `agent/request` boundary (the waterfall fires
  before dispatch, so in-flight requests are untouched; the pi-ai adapter
  snapshots the credential at stream start — dsh-llm-pi-ai/src/adapter.ts:414-418).
  Readings cache per `(slug, turn)` with `usageTtlMs` (default 60 s): reused
  for consecutive steps of the same user turn, refetched on a new turn
  (one check per user message minimum); the cache drops previous
  turns' entries.
- Cap reached → rotate to the next account in user order holding a master,
  skipping the per-turn suspect set; the chain never revisits accounts already
  found capped in this decision (`tried` set), bounded by the order length.
- All capped → state `exhausted = {resumeAt: nearest reset among the capped
  readings}` + fail-fast unified error. While exhausted, each new turn scans
  the user's order for the first recovered account (resume on
  the first subscription that rolled back, ties by user order) and clears the
  flag; if the usage source answers nothing at all, the scan stays optimistic
  (degraded rule) instead of blocking.
- The `agent/request` listener never mutates the config: provider/model/
  reasoningEffort changes throw in the loop (dsh-agent-loop/src/agent.ts,
  prepareRequest), so rotation is strictly a side effect.

## Per-account sign-in

### D8. Store injection is possible; pi-ai's own flow is reused

Evidence chain:
- `createModels(CreateModelsOptions)` accepts a custom `CredentialStore`
  (`@earendil-works/pi-ai/dist/models.d.ts`, `CreateModelsOptions.credentials`;
  root entry re-exports `./models.ts`).
- `Models.login(providerId, type, interaction)` runs the provider's OAuth
  method and **persists the result through `credentials.modify(providerId, ...)`**
  (`@earendil-works/pi-ai/dist/models.js`, `login` — the mutation is the store
  call itself; on store failure it rejects with `ModelsError('auth', ...)`).
- dsh-llm-pi-ai already relies on exactly this: its flow runs
  `models.login(providerId, type, ...)` and comments that pi-ai "persists what
  the login returns through that same store"
  (`dsh-llm-pi-ai/src/login.ts`, `run`).

Therefore `src/login.js` builds `createModels({credentials: accountStore})`
with `accountCredentialStore(engine, slug)` — a pi-ai `CredentialStore` whose
every method addresses this plugin's master record
(`chatgpt-codex-rotation/acct-<slug>`) through the seam's serialized
`modifyRecord`. No OAuth protocol is reimplemented; the hand-rolled PKCE
fallback (SPEC Key sources) is **not needed** and was not built.

The provider object comes from pi-ai itself:
`openaiCodexProvider()` (`@earendil-works/pi-ai/providers/openai-codex.js`,
subpath export `./providers/*`) — id `openai-codex`, lazy OAuth, baseUrl
`https://chatgpt.com/backend-api`.

### D9. openaiCodexOAuth supports both browser PKCE and headless device-code

`dist/auth/oauth/openai-codex.js`: `login()` first prompts a method select
(`browser` / `device_code`). Browser = PKCE + callback server on port 1455
with a paste-the-URL fallback when the port is taken; device-code =
`auth.openai.com/api/accounts/deviceauth/{usercode,token}` polling with
`slow_down`/pending handling. Both are surfaced to the operator through the
seam vocabulary (`relayEvent`: `device_code` → notify with `url` + `code`).
Client id `app_EMoamEEZ73f0CkXaXp7hrann`, scope `openid profile email
offline_access` — owned by pi-ai, not by this plugin.

### D10. Duplicate flow keys are refused; carousel flows live in the plugin scope

`AuthorizationService.registerFlow` throws `DUPLICATE_FLOW` when a key is
already claimed — no overwrite, no coexistence
(`dsh-authorization/src/index.ts`, `registerFlow`: "two plugins claiming the
same key would each write a record in their own format"). The stock
`llm-pi-ai/openai-codex` flow therefore stays owned by dsh-llm-pi-ai, and
every carousel account flow registers under `chatgpt-codex-rotation/acct-<slug>`
(option (b) of the task's decision tree — re-registration is not available).

Consequences:
- The seam's commit confirmation watches the flow's own key
  (`begin()`: `NOT_COMMITTED` unless a record for `flow.key` is committed and
  observed during the attempt) — satisfied because the injected store writes
  exactly that master record.
- Residual desync risk (documented per option (b)): if the operator signs in
  through the stock pi-ai flow (Models page) instead of this plugin's page,
  the credential lands directly in the shared active record with no carousel
  account behind it. The propagation listener ignores records it cannot match
  to an active master (no activeId or token mismatch is handled by
  read-before-write on next rotation). UI instruction: **sign-in only
  through the carousel Settings page**; the stock flow remains visible in the
  harness but is not the supported path.

### D11. Account lifecycle ordering

`loginAccount` prompts the display name first (seam `text` prompt), runs the
OAuth flow, verifies the master persisted, then appends to the order and
activates only when no account is active yet — appending never steals activity
from the running account. `removeAccount` (T1) deletes the master, promotes
the next account in user order that holds a master, and clears the shared
active record when nothing can serve the route anymore.

## wham/usage client and percent-units rework

### D17. Units rework: percent semantics, margin baked into the user threshold

The endpoint shape is confirmed (docs/usage-mechanics.md §1.1–§2; SPEC.md
'Usage endpoint: confirmed shape'): `GET https://chatgpt.com/backend-api/wham/usage`,
Bearer = the account's Codex OAuth access token, payload `RateLimitStatusPayload`
with `primary_window` (5h sliding) / `secondary_window` (weekly fixed), windows
carrying `used_percent` (0–100), `limit_window_seconds` (18000|604800),
`reset_at` in Unix SECONDS. Consequences implemented in src/usage-client.js and
src/router.js:

- **Percent units everywhere.** Snapshot `used` is a percentage; thresholds are
  percentages. `DEFAULT_PLAN_LIMITS` (absolute, empty) is replaced by
  `DEFAULT_PERCENT_THRESHOLDS = {'5h': 85, '7d': 90}` (usage-mechanics §6.3:
  85% leaves ~45 min buffer for reasoning-token variance on the sliding window;
  90% for the larger, less volatile weekly window). `thresholdFor` compares
  directly (`used >= threshold`); explicit per-account `thresholds` override
  the table.
- **`safetyMarginRatio` REMOVED (decision: remove, not deprecated no-op).**
  The margin is baked into the user-tunable percent thresholds — a second
  ratio shave over a percentage of an unpublished cap would be meaningless and
  misleading. The config field is gone; per-account thresholds (Settings page) are the
  single knob for early/late rotation. Review finding 2.3 (limit=1 edge) is
  moot by construction.
- **planType extension shape: own property on the snapshot array.** The client
  returns the usual `UsageWindowSnapshot[]` with an additional own `planType`
  string (in-process only; arrays are never JSON-persisted here). The router's
  `autofillPlan` records it into account metadata on the first successful
  snapshot when `plan` is unset, and never overwrites an existing plan.
- **`ChatGPT-Account-Id` header assumption:** sent from `credential.accountId`
  per backend-api convention observed in prior art (dsh-chatgpt-sub); if the
  endpoint does not require it this is harmless. Verified only at integration
  smoke (no live calls in tests).
- **`additional_rate_limits`** (Team/Enterprise workspace limits): presence is
  debug-logged; v1 does not route on them (a deliberate scope cut; usage-mechanics
  §7).
- **Caching layers:** the client keeps a per-accountId in-memory TTL of 30 s
  (usage-mechanics §6.2 — Codex CLI polls ~60 s; ≤5 accounts ≤10 req/min) and
  drops an account's entry on any failure so fresh truth is fetched next; the
  router's per-(slug, turn) TTL cache (D16) sits above it. Timeout ~5 s.
- **Failure policy unchanged:** null → router degraded counter → optimistic
  send + reactive rotation (local token accounting out of v1 scope).

## Client-initiated authorization flows

### D18. There is no direct client→authorization API; the host plugin owns the launch and the interaction surface

Findings against the runtime (all anchors read 2026-12-18):

1. **`ctx.authorization` is a host-only Cordis service.** `AuthorizationService`
   (`dsh-authorization/src/index.ts`) exposes `list()`/`describe(key)`/`cancel(key)`
   /`begin(request)` (:283). `begin()` runs one attempt per credential key,
   refuses a second caller with `ALREADY_IN_FLIGHT`, and settles via the
   contained `authorization/settled` fan-out. Nothing in the client packages
   calls it: the only runtime caller is the host plugin `dsh-deepseek-account`.
2. **The caller of `begin()` owns the progress surface.** `begin(request)`
   forwards `request.interaction` into `attempt()`, where the flow's session
   routes `session.notify(notice) → interaction.notify(notice)` (fire-and-
   forget, contained: a surface that cannot render loses the notice, never the
   attempt) and `session.prompt(prompt) → interaction.prompt(prompt)`
   (`AuthorizationDeclinedError` is tracked as a decline → `cancelled` outcome)
   — dsh-authorization/src/index.ts, `attempt()` (~:395-420). Our T2 flow's
   name prompt + pi-ai method select + device-code notices all travel this
   path, so the bridge that calls `begin()` supplies the interaction and owns
   the relay to the browser.
3. **Client-launch precedent: `dsh-deepseek-account`.** Its `startSignIn`
   `@Remote` method (src/index.ts:481) wraps `ctx.authorization.begin({...})`
   (:503) in a host-side attempt record (phase machine + AbortController),
   and exposes progress three ways: snapshot reads (`getState()`), a
   `@Remote({mode:'stream'}) watch` method (:621, consumed through the
   RemoteAccess resource `account/watch`), and forwarded host events. Host→
   client event forwarding is a FIXED runtime allowlist
   (`dsh-api-remotes/src/remote-events.ts`, `API_REMOTE_FORWARDED_EVENTS`) —
   it includes `credentials/record-updated` and `credentials/reference-updated`
   but no authorization events, and the list cannot be extended from a plugin.
4. **Decision for this plugin (dual-support safe, §7a/§7b):** the bridge
   calls `begin()` with an interaction that (a) appends notices to a per-slug
   attempt record and (b) parks prompts as a pending deferred; the client
   polls `getAccountLoginState(slug)` (~1 s while an attempt is active) and
   answers prompts through `answerAccountLoginPrompt(slug, value)`. Commit
   completion is additionally observable client-side through the forwarded
   `credentials/record-updated` event (our master key), used only as a refresh
   trigger. No stream/watch plumbing: fewer protocol surfaces to keep stable
   across 0.2.x→0.3.x, and polling matches the toolkit's read-on-mount/
   refresh cadence. Cancellation goes through `cancelAccountLogin` →
   `AbortController.abort()` + `ctx.authorization.cancel(key)`.

### D19. T4b page scope: knobs edited in the schema-driven plugin form; attempt progress by polling

- **Global knobs** (`usageSourceEnabled`, `usageTtlMs`, `degradedAfterFailures`)
  stay volatile `Config` fields — the Plugins page's schema-driven settings
  form (configForms) is DSH's editing surface for them, exactly as every
  volatile field is. The carousel section shows a live readout of the current
  values (from `status().knobs`) with a hint pointing at the editing form,
  instead of a second hand-rolled editor duplicating the same fields. The
  toolkit built its own `SettingsFormModel` only because it needed credential
  and mode-select handling this plugin does not have.
- **Sign-in progress** uses the D18 polling relay (1 s while an attempt is
  running), not a Remote stream/watch: fewer protocol surfaces to keep stable
  across 0.2.x→0.3.x (§7a/§7b), and the settings page's cadence already is
  read-on-mount + manual refresh.
- **Import gate** lives in the controller, not only the button state:
  `applyImport` refuses (`confirm !== true`) even if a future surface forgets
  to disable the button; the Host re-checks `confirm === true` independently
  (src/bridge.js), so the warning gate survives any client bug.
- The client injects only `slots`, `locale`, `remote`; the bundle's
  `dsh.client.inject` list is unchanged from the toolkit precedent (the extra
  plugin-manager entry is a harmless superset — this page registers no
  `plugins.bundle.config` contribution).

## Review follow-ups

- **2.3** — `thresholdFor` returning 0 for `limit=1` with a margin is an
  unrealistic configuration case (Plus/Pro limits are never ~1); moot after
  the D17 percent-units rework, which drops the second margin shave entirely.
- **2.4** — the router test's `usageTtlMs: 100` override vs the 60 s constant
  is intentional (fast cache-expiry assertion), not a drift.


## 0.3 compatibility & hardening (T50)

- **D20** — Peer ranges widened for the 0.3 wave: `@deepseek-ai/schemastery`
  `>=3.19.0 <3.21.0-0` (dsh-llm@0.3.0-rc.4 depends on `~3.20.1`; every
  builder the Config schema uses exists in 3.20.1) and
  `@earendil-works/pi-ai` `>=1.4.0 <2.0.0` (the coupling is shape-only — no
  imports; the OAuth credential base type is identical between pi-ai 1.4.0
  and 1.9.x). Verified with a scratch target-like install (pi-ai 1.4.0 +
  schemastery 3.20.1 + the four DSH peers at 0.3.0-rc.4 + a `file:` dep on
  the plugin): `added 101 packages`, zero ERESOLVE/peer conflicts.
- **D21** — The quota-anomaly matcher is adapted to the 0.3 adapter
  reality: dsh-llm-pi-ai@0.3.0-rc.4 (stream.ts:83,96) maps both a literal 429
  and general rate-limit/throttling wording to the code `RATE_LIMIT`, so the
  code alone is the reliable signal (the message need not carry "429").
  `HTTP_429` is additionally recognized as a defensive case for adapters that
  pass a raw HTTP code through (0.3 `BuiltinLlmFailureCode` allows
  `HTTP_${number}`).
- Hardening policy recorded with the T50 commits: SEC-01 one redaction
  vocabulary (`src/safe-text.js`) for every user-facing error text and log
  line; SEC-02 import policy — regular-file requirement, 64 KiB cap checked
  before reading plus a bounded-read guard (TOCTOU), symlinks allowed when
  they resolve to a regular file, minimized FS errors in user-facing text;
  SEC-03 engine mutations serialized through a FIFO promise queue
  (`enqueue()`) with an id-immutability guard on propagation — chosen over
  CAS/versioning because the engine is single-process and a queue needs no
  state-schema change; SEC-04 usage cache keys prefer accountId, else a
  sha256 digest of the access token (no raw token in the key).

## CI matrix & integration harness (T51)

- **D22** — Peer ranges admit the 0.3 prerelease wave under npm's strict
  semver: a prerelease-tagged version only satisfies a comparator range when
  at least one comparator shares its `[major,minor,patch]` tuple AND carries
  a prerelease, so `0.3.0-rc.4` does NOT satisfy `>=0.2.2-rc.5 <0.4.0-0`
  (confirmed by node-semver and by npm arborist ERESOLVE when all four DSH
  peers were exact-pinned in a scratch leg). The four DSH peerDependencies
  are therefore `>=0.2.2-rc.5 <0.4.0-0 || >=0.3.0-0 <0.4.0-0` — the
  disjunction admits the 0.3 prerelease line explicitly while `<0.4.0-0`
  still excludes the next breaking wave (D19 window unchanged). The
  schemastery/pi-ai ranges are untouched: their leg pins are stable
  versions, unaffected by the prerelease rule. Exports gained `./src/*` and
  `./package.json` for consumer deep imports and version probes.
- **D23** — Two-leg CI matrix with scratch target-like profiles: each leg
  (0.2.2-rc.5 / 0.3.0-rc.4) provisions `.ci-leg/` (gitignored) with the four
  DSH peers at the leg version, that leg's schemastery/pi-ai resolutions
  (D20), react ^19.3.1, and the local plugin via `file:` + `--install-links`;
  14 node-level integration scenarios then run against REAL leg-version
  deps (no mocks of the target surface). Provisioning wipes
  node_modules/lockfile per leg — a stale tree from another leg poisons peer
  resolution (e.g. cordis locked at the other leg's range); the reuse path
  refreshes only the plugin copy so source edits propagate between runs.
- **D24** — Self-contained pi-ai route registration via a provider row: the
  bundle patch inserts a second row, `@deepseek-ai/dsh-llm-pi-ai/provider`
  with config `provider: openai-codex`, alongside the plugin row. Chosen over
  (a) an id-targeted merge into the llm-pi-ai row — a patch that sets
  `providers` replaces the whole dictionary of earlier layers, clobbering
  Models-page/user routes — and (b) runtime registration from `apply()` —
  which bypasses the composition/Settings integration (provider rows get
  their own Settings form and Models-page recognition) and does not survive
  config reload the way a row does. The provider row is idempotent by row id:
  it registers the route through the adapter's `piAiProviders` service without
  restating the adapter row's `providers` dict, so it coexists with profiles
  that already carry an llm-pi-ai row (the dsh-base default) or duplicate
  declarations of the same route (last declaration in the composed entry list
  wins — the adapter's documented contract). `openai-codex` names an
  installed pi-ai catalog provider (OAuth-only: `env: []`, defaultBaseURL
  `https://chatgpt.com/backend-api`), so endpoint/protocol/models and the
  sign-in record grammar (`llm-pi-ai/openai-codex`, grant payload stored
  verbatim as pi-ai's OAuth credential) are inherited — matching the
  carousel's shared active-record mirror exactly, with no code change on our
  side. `@deepseek-ai/dsh-llm-pi-ai` joins peerDependencies at the same DSH
  disjunction range (it arrives via dsh-base in real profiles; the declaration
  keeps the patch reference honest). ci-leg legs add the adapter at the leg
  version (lockstep with the DSH peers) plus a harness-only `yaml` dep for
  patch assertions; scenario 15 mounts the real adapter + row against seam
  doubles and asserts the dormant bare mount registers nothing until the row
  supplies the profile, then the llm route table gains `openai-codex` (the key
  `delegate_architect` selects) plus an openai-codex sign-in flow. Scenario 15
  is version-aware: legs whose dsh-llm-pi-ai lacks the provider-row export
  (0.2.2-rc.5) register the same route through the adapter row's `providers`
  dict instead — there the patch's provider-row entry degrades gracefully (the
  loader logs the unresolvable name and composition continues), so 0.2
  consumers still get a working plugin, with the route from the dict
  mechanism.

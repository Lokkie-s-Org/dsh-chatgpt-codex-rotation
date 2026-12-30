# Changelog — ChatGPT/Codex Rotation

All notable changes to this plugin. Design decisions live in
[DECISIONS.md](DECISIONS.md); the mount procedure in
[INTEGRATION.md](INTEGRATION.md).

## 0.4.0

DSH 0.4 bridge release: the same plugin now installs on both DSH 0.3.x
and DSH 0.4.x; support for DSH <0.3.0 is dropped.

- Peer ranges widened to the corrected two-leg bridge form
  `>=0.3.0-0 <0.4.0-0 || >=0.4.0-0 <0.5.0-0` for every `@deepseek-ai/dsh-*`
  peer (a single `>=0.3.0-0 <0.5.0-0` does not admit 0.4 prereleases under
  npm semver's prerelease rule). `@earendil-works/pi-ai >=1.4.0 <2.0.0`
  is unchanged — verified against pi-ai 1.11.0 (the DSH 0.4 resolution):
  the `createModels` / `setProvider` / `login` and `CredentialStore`
  shapes used by src/login.js are intact.
- Reactive quota-anomaly rotation now also answers DSH 0.4's
  `agent/request-finish` (replacing `agent/request-error`), reading the
  route from `config.provider` and the failure from `reason.failure`
  when `reason.kind === 'error'`; the 0.3 listener stays registered, so
  both legs rotate and answer `{kind:'retry'}` identically.
- Client bridge lookup migrated to the colon-separated Cordis service key
  (`remote:${NS}` instead of `remote.${NS}`).
- `@deepseek-ai/schemastery` peer widened to `<3.22.0-0`: DSH 0.4's own
  `dsh-llm` / `dsh-agent-loop` depend on schemastery `~3.21.0`, which the
  old `<3.21.0-0` ceiling excluded; the schema APIs used here (`.volatile()`
  etc.) are unchanged in 3.21.0.

## 0.1.0

First public-ready release: a multi-account ChatGPT (Codex) carousel over
the pi-ai `openai-codex` route.

### Credential plane

- Per-account master credential records in the plugin's own scope, a
  shared active record (`llm-pi-ai/openai-codex`) mirrored from the active
  master, rotation with read-before-write semantics, and refresh
  propagation from pi-ai's locked refresh path back into masters.
- Import of an existing Codex CLI credential document
  (`~/.codex/auth.json`) with a secret-free preview and an explicit
  confirmation gate.
- Route/provider conflict detection: mirror registration, account add and
  master writes abort with a stable `ROUTE_OCCUPIED` code when a foreign
  record occupies an id space this plugin uses (no silent overwrite), and a
  read-only conflict scan feeds the settings page a guidance notice.

- Identity rename of the plugin's record scope to `chatgpt-codex-rotation`
  (from `chatgpt-codex-carousel`): shaped legacy records migrate automatically
  at init — copied into the new scope verbatim, old keys removed only after a
  successful copy, idempotent across restarts.

### Sign-in

- Per-account ChatGPT (Codex) sign-in reusing pi-ai's own OAuth flow
  (browser PKCE or headless device-code) through credential-store
  injection; flows registered under the plugin's scope.
- Duplicate-account detection at settle (keep/cancel prompt) so two
  subscriptions do not silently collapse onto one credential.
- Reauth identity stability: account masters may carry optional
  `oauthHints` (`clientId`/`idTokenHint`/`loginHint`) captured from what the
  flow actually issued or observed — a re-sign-in pre-fills the authorize
  URL with the stored hints and settle refreshes them; records with nothing
  observable keep the plain dynamic-registration path.

### Routing

- Proactive usage-cap routing against server-truth `wham/usage` readings
  (5h/7d windows, percent semantics), per-turn TTL cache, plan-type
  autofill, and configurable per-account thresholds entered as remaining
  percent (plan defaults 85%/90%).
- Reactive quota-anomaly rotation with prepend priority over the retry
  listener; unified `ACCOUNT_QUOTA` error with nearest reset time when all
  accounts are capped; degraded (reactive-only) mode after repeated usage
  failures.

### Settings page and bridge

- Dedicated Settings section (carousel UI): account cards with per-window
  usage bars, cap-zone band, threshold chips with in-place edit, reset
  countdowns, active badge and short id chip; add/remove/rename/reorder;
  inline sign-in attempt panels with prompt relay and cancel.
- Host-side settings bridge over the Typert Remote gateway: live state,
  account management, usage reads with force-refresh, sign-in attempt
  relay; no token value ever crosses the wire.
- Self-contained section styling (single idempotent style injection),
  non-blocking first paint, apply self-diagnostics, and a periodic silent
  status re-read so host-side rotation reaches the open UI.
- Orphan account master pruning on status maintenance plus an on-demand
  remote method.

### Internationalization and tests

- Inline dictionaries for English, Russian and Simplified Chinese with
  full key parity (enforced by unit test); they and the injected
  stylesheet ship as package-local client chunks (`client.i18n.js`,
  `client.styles.js`) resolved build-free via the runtime's native
  chunk mechanism.
- Full unit-test coverage of the credential plane, engine, router, usage
  client, import mapper, bridge and client section — all fixtures
  synthetic.
- Multi-account integration suite: per-account refresh isolation,
  terminal-failure isolation (no rotation on a failed sign-in), state-
  corruption resilience (idempotent normalize + prune, credentials retained),
  reauth identity reuse, the route-conflict path end to end, and restart
  (persistence) equivalence.

### Packaging

- Public package name `@lokkie-s-org/dsh-chatgpt-codex-rotation` (display
  name «ChatGPT/Codex Rotation»): Plugin Manager display metadata in
  `locale/en|ru|zh.json` (`meta.title` / `meta.description` /
  `meta.detail`), an original `icon.svg` carousel motif, and a
  `docs/DETAIL.md` detail-page document. Internal identifiers — credential
  record scope, client locale namespace, error codes, chunk filenames —
  are unchanged, so no migration is needed.
- README Installation restructured into three labeled install channels
  (DSH Web standard / npm registry / manual symlink) with an Updating
  note per channel family.

## 0.1.1

First version published to npm; consolidates the post-0.1.0-tag identity,
layout and CI work into a publishable state.

- Identity consistency across the package: the cordis row id, the
  credential record scope and the plugin name export are now
  `chatgpt-codex-rotation`, and the client locale/Remote namespace is
  `chatgptCodexRotation`; logger prefixes and apply labels follow. Legacy
  scope records migrate automatically at init (idempotent, credentials
  carried verbatim).
- Layout: the settings bridge moved from the package root to
  `src/bridge.js` (the `"./bridge"` export now maps to `./src/bridge.js`);
  the root keeps only loader/manifest-mandated surfaces — entry `index.js`,
  client half + chunks, cordis template.
- CI: workflows check out with SHA-256 object format (`git init
  --object-format=sha256`) so GitHub Actions can fetch this repository,
  which stores SHA-256 object ids; the publish workflow's npm guard moved
  from an invalid job-level secrets check to a step-level `$GITHUB_OUTPUT`
  guard that no-ops green while `NPM_TOKEN` is absent.
- Docs: README documents three install channels (DSH Web standard, npm
  registry, manual symlink) and the per-channel Updating flow.


## 0.1.2

- README install option 2 now presents the published package: live on npm
  (public, provenance-attested, trusted publishing configured), add by
  name through the plugin manager or `npm i
  @lokkie-s-org/dsh-chatgpt-codex-rotation`.
- docs/usage-mechanics.md §11: implemented `wham/usage` consumption
  contract — purpose, endpoint/request shape, observed schema fields, the
  unofficial/unstable-schema caveat and the exact degradation behavior;
  cross-referenced from the fetch/parse sites in src/usage-client.js.
- Settings UI: a connection hint (en/ru/zh, key `connectionHint`)
  clarifies that ChatGPT subscription accounts connect through the
  plugin's ChatGPT/Codex Rotation connection, not the native pi-ai/OpenAI
  sign-in.
- npm tarball slimmed to the runtime surface plus README/LICENSE and
  docs/CHANGELOG.md — tests and research docs stay in the repo, out of
  the published package.
- Dedupe usage TTL default: bridge.js now falls back to
  ROUTER_DEFAULTS.usageTtlMs (single source of truth).

## 0.2.0 — 2026-12-19

DSH 0.3 compatibility, security hardening, and the CI/docs baseline.

- DSH 0.3.0-rc.4 compatibility: peer ranges widened to
  `@deepseek-ai/schemastery >=3.19.0 <3.21.0-0` and
  `@earendil-works/pi-ai >=1.4.0 <2.0.0`, with the DSH peers declared as
  `>=0.2.2-rc.5 <0.4.0-0 || >=0.3.0-0 <0.4.0-0` (D22 — npm's strict
  prerelease rule otherwise rejects the 0.3 prerelease line). Host APIs
  verified against both legs, including the 0.3 waterfall payloads.
- Security hardening SEC-01..SEC-04: centralized redaction vocabulary
  (`src/safe-text.js`) for every user-facing error text and log line;
  server-side import policy with a size cap checked before reading,
  regular-file requirement, TOCTOU bounded-read guard and schema
  validation; FIFO credential mutation queue with an id-immutability
  guard on propagation; usage cache keys prefer accountId, else a sha256
  digest of the access token (no raw token in the key).
- REL-01: wham/usage consumption contract tests — snapshot shape, TTL
  caching, and graceful degradation on malformed payloads.
- HTTP_429 defensive matcher (D21): the quota-anomaly recognizer accepts
  the 0.3 adapter's mapped `RATE_LIMIT` code plus raw `HTTP_<n>` codes
  from adapters that pass them through.
- Two-leg CI matrix: 0.2.2-rc.5 × 0.3.0-rc.4, each leg provisioning a
  scratch target-like profile (`.ci-leg/`) and running 14 integration
  scenarios against real published deps (`scripts/ci-leg.mjs`).
- Docs: `docs/COMPAT.md` (tested configurations vs declared ranges,
  known limitations) and `SECURITY.md` (trust boundaries, credential
  lifecycle, data handling, redaction, supply chain, disclosure).
- Smoke provisioner `scripts/smoke-03.sh`: scratch DSH web environment
  with synthetic seeded credentials for browser smokes.

## 0.3.0 — 2026-12-20

Self-contained route registration: the bundle mounts its own OAuth-native
`openai-codex` pi-ai route, and the verification surface grew with it.

- Self-contained provider registration (D24): the bundle patch now inserts
  an `@deepseek-ai/dsh-llm-pi-ai/provider` row
  (`chatgpt-codex-rotation-openai-codex`, config `provider: openai-codex`)
  alongside the plugin row. A provider row registers the route through the
  adapter's `piAiProviders` service without restating its `providers`
  dictionary, so it is idempotent by row id and coexists with profiles that
  already carry an llm-pi-ai row or Models-page routes.
  `@deepseek-ai/dsh-llm-pi-ai` joined peerDependencies at the same DSH
  disjunction range.
- OAuth-native route shape: `openai-codex` names an installed pi-ai catalog
  provider (`env: []`, defaultBaseURL `https://chatgpt.com/backend-api`), so
  endpoint, protocol and model catalog are inherited; sign-in credentials
  land at `llm-pi-ai/openai-codex` — the carousel's shared active record —
  with no code change on the plugin side.
- Smoke seed carries the pi-ai accountId claim contract: seeded synthetic
  tokens are schema-valid JWTs whose payload nests
  `https://api.openai.com/auth.chatgpt_account_id`, matching pi-ai's
  openai-codex `extractAccountId` path; the seed self-verifies offline.
- Scenario 15 (`tests/integration-scenarios.mjs`) mounts the real adapter +
  provider row against seam doubles: a self-contained recording
  `piAiProviders` mock proves the row mounts standalone on a bare ctx and
  asserts `register('openai-codex')` with the OAuth-native profile shape,
  plus the dormant-to-registered llm route-table evidence. Version-aware:
  the 0.2 leg keeps the providers-dict fallback path.
- CI legs now run 15 integration scenarios (was 14); each leg provisions
  `@deepseek-ai/dsh-llm-pi-ai` at the leg version plus a harness-only `yaml`
  dep for patch assertions. The smoke provisioner registers the bundle in
  the profile's `dsh.profile.bundles` so the bundle layer composes.

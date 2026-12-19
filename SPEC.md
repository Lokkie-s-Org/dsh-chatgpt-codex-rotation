# ChatGPT Codex carousel — DSH plugin specification

A native DSH plugin giving access to Codex models through ChatGPT
Plus/Pro subscriptions via the official Codex OAuth mechanism, with
multi-accounting and a usage-cap carousel. No local proxies or third-party
intermediaries.

## v1 scope

1. **Sign-in**: browser PKCE + headless device-code (as in the Codex CLI).
   Import of an existing `~/.codex/auth.json` as the first account — yes,
   with explicit confirmation (the file is password-equivalent).
2. **Account carousel** (the headline feature):
   - each account has its own caps: a 5-hour window and a 7-day window;
   - rotation in a user-chosen order (account 1 → cap → account 3 → cap → …);
   - "gentle": in-flight requests finish on the old account, switching
     happens at request boundaries, with no quota loss.
3. **No proxy**: egress only to `auth.openai.com` (login/refresh) and
   `chatgpt.com/backend-api` (requests). Optional local metadata log of
   requests (bodies excluded) for self-audit.
4. **Durable re-login**: one credentials record per account; replacing or
   adding an account does not touch the others; no plugin reinstall needed.
5. **Token economy** (following the OpenCode precedent): stateless
   Responses (`store:false` + `include:["reasoning.encrypted_content"]`),
   cache-friendly stable prefix, optional zstd, Codex CLI reasoning
   defaults, context limits 272k/500k, no duplicating system prompts (DSH
   has a native Responses route through pi-ai; no bridge prompt needed).
6. **Dedicated Settings page**: a client module loaded through
   `window.__ModuleLoader__.load` with React from the shared module table
   and UI primitives from `@deepseek-ai/dsh-client-ui-primitives`; a
   dedicated entry in the settings shell via the `settings.section` slot;
   live state from the Host through a dedicated Remote bridge (never
   depending on `remote.session.*`); inline locales with per-key fallback;
   a bundle manifest of the shape `dsh.bundle.patch` + `dsh.client`
   (platform web, immediately, inject list). Page contents: account cards
   (status, 5h/7d caps, expiry), add/remove/rename, login buttons (browser
   + headless), carousel-order editor, and the active-account indicator.
7. **Version strategy: 0.2.x + 0.3.x** (evidence-based): no breaking
   changes were found for the seams this plugin uses (dsh-credentials
   records, dsh-authorization registerFlow, cordis.patch.yml format,
   settings.section slot, ModuleLoader). Dual-support rules:
   - client code stays React-version-neutral (no ReactDOM.render /
     findDOMNode / string refs / defaultProps on function components; no
     bundled React copy; broad peer range);
   - the model catalog is not read through `remote.session.*` — only the
     plugin's own bridge;
   - the Codex-family model list is defined by the plugin itself, not by
     pi-ai catalog records;
   - after a harness upgrade to 0.3: a mandatory compatibility pass — read
     the full v0.2.3-alpha and v0.3.0 guides, adapt, and re-test the page
     and the route on 0.3.

## Carousel mechanics: server-truth usage check + cap routing

The carousel follows CAPS, not reactive errors: with correct cap tracking,
429s should not occur at all. A 429/quota event is an exceptional path and
a desync signal, not the switching trigger.

- PRIMARY mechanism: a server-truth usage check BEFORE sending a request —
  at least once per user message (turn), with a short TTL cache for
  consecutive requests inside a turn (tool loop); route to the first
  account in user order whose remaining capacity is above its threshold.
  The chosen account's cap reached → next available in order.
- Why server truth rather than local accounting: the endpoint shows real
  consumption including OTHER clients of the same subscription (Codex CLI
  on another machine, ChatGPT, other plugins) — local accounting cannot
  see those at all; plus there is no drift between a local model and the
  server's window semantics, and reset times are known to the server.
- Local accounting (counting `usage` fields of responses) is out of v1
  scope: with server truth reachable it is redundant; degraded mode goes
  straight to reactive rotation.
- Safety margin: the routing threshold is deliberately below the plan
  limits — better to switch slightly early than to eat a 429 (a high
  threshold risks 429; a low one spends capacity lightly).
- Thresholds/caps are configurable per account on the Settings page
  (defaults from the Plus/Pro plan); the page shows current usage (from
  the endpoint), effective thresholds and window reset times.
- Degraded mode (usage endpoint unreachable/failing): optimistic sending +
  reactive rotation on quota errors; degradation is shown in settings.
- A 429 while checks are working = anomaly: log it, mark the account
  "calibration suspect", rotate by order and surface the problem in
  settings (never swallow it silently).

## Usage endpoint: confirmed shape

- `GET https://chatgpt.com/backend-api/wham/usage`, Bearer = Codex OAuth
  access_token. SIWC tokens are rejected by this endpoint — this plugin is
  on Codex OAuth (the pi-ai flow), so it is compatible. The endpoint sees
  consumption of ALL clients of the subscription (CLI/Web/Desktop/API) —
  the very advantage of server truth over local accounting.
- Payload: `{plan_type, rate_limit: {allowed, limit_reached, primary_window
  (5h), secondary_window (weekly)}, credits, spend_control,
  additional_rate_limits, rate_limit_reached_type}`; window =
  `{used_percent (0–100), limit_window_seconds (18000|604800),
  reset_after_seconds, reset_at (Unix SECONDS)}`. See
  docs/usage-mechanics.md for the full research basis.
- Critical for the router: usage is in PERCENTS, not absolute tokens;
  exact plan caps are unpublished. Consequences: (1) the UsageSource
  client maps primary→'5h', secondary→'7d' by `limit_window_seconds`,
  reset_at seconds→ms; (2) rotation thresholds are percentages: defaults
  85% (5h) / 90% (weekly); (3) the safety margin is baked into the
  user-tunable threshold (no second shave); (4) `plan_type` from the
  response autofills account metadata (Plus/Pro/Team — different caps);
  (5) `additional_rate_limits` (Team/Enterprise workspace limits) — v1:
  log/document, full accounting deferred; (6) caching: the Codex CLI
  polls ~60 s; a per-account TTL of 30 s is within observed tolerance
  (≤5 accounts → ≤10 req/min).
- 429 signals from the backend: HTTP 429 on `/backend-api/codex/responses`
  plus `x-codex-rate-limit-reached-type` / `x-codex-*-used-percent` /
  `x-codex-*-reset-at` headers + in-band SSE `response.failed` with a
  rate-limits snapshot.

## Architecture: Form A — overlay on the pi-ai openai-codex route

The plugin is an overlay: from the harness's point of view this is ONE
connection (one provider route, one model group in the picker, one
credential representation, one default model); underneath, a carousel of
accounts. Accounts are an implementation detail, visible only on the
plugin's Settings page.

Consequences:
- "All caps exhausted" is a single understandable route error with a
  resume time, not a raw per-account 429; a single account's 429/quota is
  absorbed by the carousel internally.
- Sessions and session logs see one provider/model; an account switch is
  not traceable in the log.

Mechanics (verified against the runtime):
- pi-ai ships `openaiCodexOAuth` — a full Codex OAuth flow (PKCE via
  callback server, Node-side); `createModels(CreateModelsOptions)` accepts
  a custom credential store, so the flow is reusable per account through
  store injection into plugin-scoped records. No OAuth protocol is
  reimplemented.
- The active record `llm-pi-ai/openai-codex` (grant) is resolved fresh on
  every request → a swap takes effect from the next request; in-flight
  requests hold the stream-start snapshot.
- Per-account master records live in the plugin scope; rotation =
  writing the target's grant into the active record.
- Refresh propagation: listen for `credentials/record-updated` on the
  active record → copy the advanced pi-ai access/expires back into the
  corresponding account's master (otherwise drift after rotations).
- Proactive: the `agent/request` waterfall — a listener may adjust the
  call config before dispatch but not provider/model; usage check + swap
  happen here, per turn, with a TTL cache.
- Reactive: the `agent/request-error` waterfall — `{kind:'retry'}`
  continues the loop; quota errors rotate; if all caps are hit → a unified
  error with the resume time.

## Key sources

- https://opencode.ai/docs/providers/ — ChatGPT sign-in in OpenCode,
  context limits, zstd.
- Codex OAuth mechanics: auth.json, backend-api/codex/responses, refresh
  through auth.openai.com/oauth/token (public write-ups and the codex-rs
  repository).
- https://github.com/numman-ali/opencode-openai-codex-auth — PKCE flow
  (port 1455, simplified Codex CLI flow), stateless mode, model
  normalization, reasoning defaults.
- DSH runtime sources: `@deepseek-ai/dsh-llm-pi-ai` (openai-codex route,
  auth.ts/adapter.ts/login.ts), `dsh-credentials`, `dsh-authorization`.

## Risk register

- ToS: unofficial access to the subscription backend; acceptable for
  personal local use; do not pool it as a service. Noted in the README.
- The endpoint is undocumented and the OAuth client id is owned by pi-ai —
  breaking changes on the OpenAI side are possible.
- A multi-account carousel of several own subscriptions is a deliberate
  choice; the plugin should not encourage pooling other people's or
  rented accounts.
- Refresh race for imported accounts: if an account also lives in the
  Codex CLI (`~/.codex/auth.json`), parallel refreshes rotate the
  refresh_token — the other side may be invalidated and forced to re-login.
  The plugin never writes the CLI file; import is a read-only snapshot.
  The Settings page warns at import time and recommends separate accounts
  for the carousel.
- wham/usage is an undocumented/internal endpoint: schema changes or
  shutdown are possible → degraded mode (optimistic sending + reactive
  rotation) is already part of the architecture.
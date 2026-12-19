# Security policy

This document describes the security model of **@lokkie-s-org/dsh-chatgpt-codex-rotation**
(the ChatGPT/Codex account carousel for DeepSeek Harness): its trust boundaries,
credential lifecycle, data handling, redaction policy, supply-chain controls,
and how to report a vulnerability.

## Scope

The plugin surface covered here is: the Host half (`index.js`, `src/` — engine,
router, bridge, usage client, import mapper), the Client half (`client.js` +
the `client.i18n.js` / `client.styles.js` chunks registered through the DSH
module loader), and the packaging/publishing pipeline. DSH core, cordis, and
the peer packages (dsh-llm, dsh-credentials, dsh-authorization,
dsh-typert-protocol, schemastery, pi-ai) are governed by their own policies;
this policy covers what the plugin adds to them.

## Trust boundaries

1. **Client ↔ Host bridge.** Client code runs in the browser and is treated as
   untrusted input to the Host. Every bridge method (`status`, `getUsage`,
   `beginAccountLogin`, `getAccountLoginState`, `answerAccountLoginPrompt`,
   `cancelAccountLogin`, `removeAccount`, `renameAccount`) validates its
   options Host-side and answers through the typed Remote gateway with a
   `{ok, value | error}` envelope; invalid inputs surface stable codes (e.g.
   `BAD_SLUG`, `NO_AUTHORIZATION`, `NO_ATTEMPT`) rather than raw exceptions.
   Mutating paths run through the engine's serialized FIFO mutation queue and
   normalize/validate stored state (`STATE_CORRUPT` on a malformed record —
   no silent reset), so a hostile or buggy client cannot corrupt the
   credential plane.
2. **Server-side file import** (`~/.codex/auth.json`, D4/SEC-02): regular-file
   requirement, a 64 KiB cap checked before reading plus a bounded-read guard
   (TOCTOU), symlinks allowed only when they resolve to a regular file, and
   minimized filesystem errors in user-facing text. The imported document is
   password-equivalent: its contents are never logged, committed, or reported.
3. **Network egress.** The plugin contacts exactly two kinds of destination:
   - the **ChatGPT backend API** — `GET https://chatgpt.com/backend-api/wham/usage`
     (usage polling) and the pi-ai ChatGPT/Codex OAuth sign-in endpoints used
     by the login flow;
   - the **npm registry** — at install time only.

   There is no telemetry, analytics, or crash reporting of any kind.

## Credential lifecycle

- **Storage is delegated to DSH.** Tokens live exclusively in the DSH
  credential store as grant records: per-account masters
  (`chatgpt-codex-rotation/acct-<slug>`), the carousel state record
  (`chatgpt-codex-rotation/state`), and the shared active mirror
  (`llm-pi-ai/openai-codex`). The plugin never writes secrets into
  configuration files, logs, or error texts.
- **Encryption at rest is a host responsibility (stated assumption).** The
  local credential file lives under the DSH home with owner-only permissions
  (the store enforces `0600` and refuses world/group-readable files); beyond
  that, disk encryption and backup policy belong to the deployment. The
  plugin adds no additional at-rest encryption of its own.
- **Deletion.** Removing an account deletes its master record and state entry
  through the store's only write path (`modifyRecord`/`deleteRecord`); the
  store keeps orphan records enumerable so a removed plugin's leftovers can
  be found and cleaned. Uninstalling the plugin removes its rows; stored
  records are then visible to the credential UI for deletion.
- **Revocation.** Sign-in attempts can be cancelled mid-flow
  (`cancelAccountLogin` withdraws the attempt and disposes its flow). Issued
  OAuth grants are revoked at the provider (ChatGPT account settings); the
  plugin performs no silent re-authentication after revocation — a failed
  usage/rotation path degrades and surfaces a stable code.

## Data handling — what leaves the machine

- **Usage polling:** the account's OAuth **access token** (Authorization
  bearer) plus the **`chatgpt-account-id` header**, sent only to
  `https://chatgpt.com/backend-api/wham/usage`, per account, TTL-cached
  (default 60 s; `usageTtlMs`). Failures degrade gracefully (`USAGE_UNAVAILABLE`).
- **Sign-in:** the OAuth authorization flow runs through pi-ai's ChatGPT/Codex
  flow (browser PKCE or headless device code) against ChatGPT/OpenAI auth
  endpoints; resulting access/refresh tokens are stored locally in the DSH
  credential store and refreshed by pi-ai inside its own store lock.
- **Never sent by the plugin:** prompts, conversation history, account email
  addresses, or any usage analytics. Chat content itself flows to the ChatGPT
  backend via the normal pi-ai `openai-codex` route — standard DSH behavior;
  the carousel only selects which account is active for it.

## Redaction policy

All user-facing error texts and log lines go through one redaction vocabulary
(`src/safe-text.js`, SEC-01): a frozen stable-code vocabulary
(`ERROR_CODES` — e.g. `BAD_NAME`, `BAD_PATH`, `OPERATION_FAILED`,
`CODEX_IMPORT_FAILED`, `USAGE_UNAVAILABLE`, `ROTATION_FAILED`), with unknown
errors collapsed to `OPERATION_FAILED`. Token values, file paths beyond the
necessary minimum, and provider internals never appear in logs or error
surfaces. The integration matrix asserts no fixture-secret leakage across log
surfaces (scenario 14).

## Supply chain

- **Publishing:** npm trusted publishing via OIDC
  (`.github/workflows/npm-publish.yml`, `id-token: write`) with
  `npm publish --provenance`; release validation runs on `v*` tags.
- **No lifecycle scripts:** the package declares only a `test` script — no
  `preinstall`/`install`/`postinstall`/`prepare` hooks execute on consumer
  install.
- **Minimal published surface:** a `files` whitelist limits the tarball to
  the runtime modules, client chunks, locales, icon, and docs.
- **Dependencies:** no bundled runtime dependencies — the four DSH peers,
  schemastery, and pi-ai are peer ranges resolved from the host profile
  (D20/D22); CI runs two target-like legs (DSH 0.2.2-rc.5 / 0.3.0-rc.4) with
  synthetic fixtures only (`docs/COMPAT.md`).

## Responsible disclosure

Please report vulnerabilities through **GitHub private security advisories**
for this repository (Security tab → Advisories → “New private advisory”). For
non-sensitive findings, a public issue is also fine. Include: affected
version(s), reproduction steps against a scratch profile (see
`scripts/smoke-03.sh`), and impact. We aim to acknowledge reports promptly
and will coordinate disclosure timing with the reporter.
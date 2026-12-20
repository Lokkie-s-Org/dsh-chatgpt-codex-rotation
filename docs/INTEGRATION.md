# Integration guide — mounting dsh-chatgpt-codex-rotation into a DSH profile

Status: reference procedure for mounting the plugin into a DSH Web profile.
The steps below are generic; substitute your own paths.

## 0. Preconditions

- Package location: `<repo-dir>` (this repository, cloned or copied — see
  the README Installation steps).
- Target profile: `<profile-dir>` (e.g. the Web profile directory of your DSH home).
- The scoped-module resolution mechanism, observed on the live profile with
  the `@local/` scope: `profiles/web/node_modules/<scope>/` contains symlinks
  (`vm-session-toolkit -> <workspace>/vm-session-toolkit`,
  `browser-tools -> ...`). The loader resolves the package name
  `@lokkie-s-org/dsh-chatgpt-codex-rotation` through
  `node_modules/@lokkie-s-org/`; Node then resolves
  the package's own imports from its **real** path, which is why the package
  carries dev-only symlinks into the runtime checkout (see step 2).

## 1. Symlink the package into the profile

```sh
mkdir -p <profile-dir>/node_modules/@lokkie-s-org
ln -s <repo-dir> <profile-dir>/node_modules/@lokkie-s-org/dsh-chatgpt-codex-rotation
```

(Same shape as the existing `@local/vm-session-toolkit` entry.)

## 2. Peer-dependency symlinks (dev-only, gitignored)

The package imports `@deepseek-ai/dsh-credentials`,
`@deepseek-ai/dsh-authorization`, `@deepseek-ai/dsh-llm`,
`@deepseek-ai/dsh-typert-protocol`, `@deepseek-ai/schemastery` and
`@earendil-works/pi-ai`. Resolution walks up from the package's real
directory, so mirror the vm-session-toolkit pattern:

```sh
cd <repo-dir>
mkdir -p node_modules/@deepseek-ai node_modules/@earendil-works
for p in dsh-credentials dsh-authorization dsh-llm dsh-typert-protocol schemastery; do
  ln -sfn <dsh-runtime>/node_modules/@deepseek-ai/$p \
          node_modules/@deepseek-ai/$p
done
ln -sfn <dsh-runtime>/node_modules/@earendil-works/pi-ai \
        node_modules/@earendil-works/pi-ai
```

`node_modules/` is in `.gitignore`; these symlinks must never be committed.

## 3. Profile rows (cordis.patch.yml)

The bundle layer (`dsh.bundle.patch` → `cordis.patch.yml`) inserts two rows:
the host row `chatgpt-codex-rotation`, and an OAuth-native pi-ai provider row
(`@deepseek-ai/dsh-llm-pi-ai/provider`, config `provider: openai-codex`) that
registers the route on the dsh-llm-pi-ai adapter without restating its
`providers` dictionary — so it coexists with profiles that already carry an
llm-pi-ai row or Models-page routes (D24). Sign-in credentials for the route
land at `llm-pi-ai/openai-codex`, the carousel's shared active record.
Following the toolkit precedent, the profile's own patch also lists the
package among an agent's plugin rows where the carousel route is used:

```yaml
- id: chatgpt-codex-rotation
  name: '@lokkie-s-org/dsh-chatgpt-codex-rotation'
```

Decide **which** agents should carry the route (the carousel belongs only
where the openai-codex route is used). Global config: volatile
usage-routing fields editable from the Plugins page (see README).

## 4. Version notes (dual-support)

- peer ranges: dsh packages `>=0.2.2-rc.5 <0.4.0-0 || >=0.3.0-0 <0.4.0-0`
  (D22), schemastery `>=3.19.0 <3.21.0-0`, pi-ai `>=1.4.0 <2.0.0`.
- After a harness upgrade to 0.3.x: run the compatibility pass (read the
  v0.2.3-alpha.2/3/4 and v0.3.0-* guides, re-test route + settings page).
  The client half must stay React-version-neutral (no ReactDOM.render, no
  string refs, no defaultProps on function components) and must not read
  `remote.session.*`.

## 5. Manual smoke checklist (after mount)

Real sign-in is intentionally **not** covered by automated tests; the operator
smoke-tests it on the integration. Synthetic-only rule applies everywhere: no
real token values in logs, screenshots or reports.

1. Mount per steps 1–3; restart DSH; confirm the plugin row loads (no
   `DUPLICATE_FLOW` / mount errors in the log).
2. Add the first account through the carousel Settings page: pick **Browser login**; complete PKCE in the browser.
   Expect: notice with the auth URL; on completion the account card appears;
   it becomes the active account (first one).
3. Add a second account; pick **Device code login (headless)**; enter the code
   at the verification page. Expect: notice carrying url + code; account
   appended after the first in the order; the first account stays active.
4. Verify storage: the harness credentials document (`$DSH_HOME/.credentials.yaml`) contains
   `chatgpt-codex-rotation/state`, one `acct-<slug>` record per account, and
   `llm-pi-ai/openai-codex` holding the **active** account's grant (names and
   order visible; token values must not be pasted anywhere).
5. Send one message on the openai-codex route; confirm the request succeeds
   under the active account (no carousel switch expected below caps).
6. Remove the second account (Settings page): master record disappears, order
   rewrites, active account unchanged. Remove the last remaining account:
   the shared `llm-pi-ai/openai-codex` record is cleared (route reports
   unconfigured).
7. Import path (optional): with explicit operator confirmation of the
   password-equivalent file, run the import against `~/.codex/auth.json`;
   expect a new account appended and activated when none was active. Never
   copy the file into the repository or logs.

## 5a. Runtime behavior notes — routing

- The wham/usage client (`WhamUsageSource`) is wired by default: server-truth
  percent checks against `https://chatgpt.com/backend-api/wham/usage` with a
  per-account 30 s cache and ~5 s timeout. Config knob `usageSourceEnabled`
  (volatile) disables it → degraded (reactive-only) routing.
- Routing thresholds are percentages: defaults 85% (5h) / 90% (weekly);
  per-account `thresholds` in the state record override them. The safety
  margin is baked into these numbers (DECISIONS D17 — no ratio knob).
- Without server truth (endpoint down, knob off): after
  `degradedAfterFailures` consecutive failures the state carries
  `degraded: true` and the carousel runs **reactively only** — quota/429
  anomalies on the openai-codex route still rotate accounts immediately
  (`{kind:'retry'}`, no retry backoff spent).
- When every account is capped/exhausted, requests fail fast with the unified
  `ACCOUNT_QUOTA` error carrying the nearest known reset time; recovery is
  scanned per turn in user order.
- The plugin's routing listeners register with prepend priority, so they
  answer before dsh-llm-retry on `agent/request-error` (DECISIONS D12).

## 5b. Runtime behavior notes — Settings page + bridge

- The Web bundle serves a dedicated **Settings** section («ChatGPT accounts»)
  through the `settings.section` slot, reading/writing the host-side
  `chatgptCodexRotation` Remote namespace (src/bridge.js). No token value crosses
  the wire: statuses carry names, plans, thresholds, expiry instants and
  runtime flags only.
- **Adding an account** launches the per-slug authorization flow from the
  client through the bridge (DECISIONS D18): the bridge owns the
  `authorization.begin()` interaction — notices render inline, prompts park
  for the operator's answer, and the page polls the attempt state (~1 s)
  while it runs. Cancellation withdraws via the attempt's AbortController.
- **Importing ~/.codex/auth.json** requires an explicit confirmation: the
  page previews the file's account identity (never its tokens), shows the
  SPEC risk-register warning (refresh race with the Codex CLI — prefer a
  separate account), and both the client controller and the Host refuse the
  import without `confirm: true`.
- **Routing knobs** (`usageSourceEnabled`, `usageTtlMs`,
  `degradedAfterFailures`) are edited in the Plugins page's schema-driven
  settings form (they are volatile `Config` fields); the carousel section
  shows a live readout of their current values (DECISIONS D19).
- The client injects only `slots`, `locale`, `remote`; the bundle's
  `dsh.client.inject` list is unchanged. Mounting (steps 1–3) is otherwise
  as before, plus the `dsh-typert-protocol` dev symlink in step 2.

## 6. Rollback

Remove the profile rows, delete the `@local` symlink. Credential records in
the plugin scope (`chatgpt-codex-rotation/*`) are orphaned but harmless; the
shared `llm-pi-ai/openai-codex` record may be cleared manually if the route
should report unconfigured.
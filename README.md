# ChatGPT/Codex Rotation

A DeepSeek Harness (DSH) plugin that turns your ChatGPT (Codex)
subscriptions into one harness-visible connection: a single route, model
group and credential row (`llm-pi-ai/openai-codex`), backed by a carousel
of your own accounts that rotates when an account hits its usage limits.
The harness sees one Codex connection; the accounts are an implementation
detail managed on a dedicated Settings page.

## What it does

- **One route, many subscriptions.** To the harness this is one provider
  route with one credential row. Underneath, a carousel of per-account
  credential masters rotates the shared active record between them.
- **Server-truth usage routing.** Before each turn the plugin reads real
  consumption from the ChatGPT backend (`wham/usage` endpoint) for two
  windows — last 5 hours and last 7 days — so rotation accounts for usage
  from *all* clients of the same subscription (CLI, web, desktop, API),
  not just this plugin.
- **Thresholds entered as REMAINING %.** You set each account's rotation
  threshold as the percent of quota that must remain (e.g. rotate when
  less than 15% is left). Plan defaults: 85% remaining on 5h, 90% on 7d.
- **Graceful failure modes.** If the usage endpoint is unavailable, the
  carousel degrades to reactive-only mode (rotate on quota errors); when
  every account is capped, requests fail fast with a unified error
  carrying the nearest reset time, and recovery is scanned per turn.
- **Carousel UI.** A dedicated Settings section with account cards:
  per-window usage bars, a cap-zone band, threshold chips (edit in place),
  reset countdowns, an active-account badge, and a short id chip per
  credentialled account. Add / remove / rename / reorder accounts, sign
  in through browser PKCE or headless device-code, or import an existing
  `~/.codex/auth.json` (with an explicit confirmation gate).

## Key mechanics

- **Per-account master credential records + active mirror.** Each account
  owns a master record in the plugin's own credential scope
  (`chatgpt-codex-rotation/acct-<slug>`); the shared active record
  (`llm-pi-ai/openai-codex`) always mirrors the active account's master,
  which is what the pi-ai adapter resolves on every request. Token
  refreshes performed by pi-ai propagate back into the master so records
  never drift.
- **Usage windows.** `wham/usage` reports `used_percent` (0–100) for a
  5h sliding window and a weekly fixed window; thresholds, caps and the
  reset countdowns are all derived from server truth. A per-account
  in-memory TTL cache (30 s) keeps polling polite.
- **Rotation.** Rotation happens strictly between messages: in-flight
  requests finish on the account they started with. Routing listeners
  register with prepend priority so a carousel rotation answers quota
  failures immediately instead of burning retry backoff.

## Installation

Three install channels — pick one. Options 1–2 let the DSH Web plugin
manager do the mechanical work; option 3 wires everything yourself for
development or offline environments. For options 1 and 3, get the source
first: `git clone https://github.com/Lokkie-s-Org/dsh-chatgpt-codex-rotation.git <repo-dir>`,
or copy the plugin folder to `<repo-dir>`.

### Option 1 — Standard install via DSH Web (recommended)

Plugins page → **Add plugin** → point at the plugin directory. The plugin
manager automates the rest: it writes the profile `package.json` dependency,
adds the cordis bundle row and runs `pnpm install` — no manual symlinks or
patch-file edits needed. New installs activate via HMR; replacing an
installed package's code requires a `dsh web` restart.

### Option 2 — npm registry

The package is live on npm as `@lokkie-s-org/dsh-chatgpt-codex-rotation`
(public, provenance-attested, with npm trusted publishing configured). Add
it by package name through **Add plugin** or the **Discover** tab (the
experimental Custom plugin indexes also support browsing added indexes), or
install the dependency directly into your DSH Web profile:

```sh
npm i @lokkie-s-org/dsh-chatgpt-codex-rotation
```

Either way the manager mounts the bundle, and updates arrive as npm
versions through it.

### Option 3 — Manual symlink (development / offline)

Into a DSH Web profile (generic paths — substitute your own):

1. Symlink the package into the profile's `node_modules` under its scope
   (create the scope directory first — a bare `ln -s` fails when it does not
   exist):

   ```sh
   mkdir -p <profile-dir>/node_modules/@lokkie-s-org
   ln -s <repo-dir> <profile-dir>/node_modules/@lokkie-s-org/dsh-chatgpt-codex-rotation
   ```

2. The package resolves its peer imports (`@deepseek-ai/*`,
   `@earendil-works/pi-ai`) from its real path, so provide dev-only
   symlinks into your DSH runtime's `node_modules` (gitignored). These are
   needed ONLY on this path — the manager resolves peers itself on options
   1–2:

   ```sh
   cd <repo-dir>
   mkdir -p node_modules/@deepseek-ai node_modules/@earendil-works
   for p in dsh-credentials dsh-authorization dsh-llm dsh-typert-protocol schemastery; do
     ln -sfn <dsh-runtime>/node_modules/@deepseek-ai/$p node_modules/@deepseek-ai/$p
   done
   ln -sfn <dsh-runtime>/node_modules/@earendil-works/pi-ai node_modules/@earendil-works/pi-ai
   ```

3. Add the bundle's cordis patch row to the profile (the package ships
   `cordis.patch.yml`; the profile row is):

   ```yaml
   - id: chatgpt-codex-rotation
     name: '@lokkie-s-org/dsh-chatgpt-codex-rotation'
   ```

After editing the patch row, changes take effect on the next `dsh web`
restart or on any save through a DSH Web config surface (config editor /
plugin manager) — editing the patch file alone does not reconcile.

Full procedure, peer-dependency notes and a manual smoke checklist:
[docs/INTEGRATION.md](docs/INTEGRATION.md).

## Updating

- **Standard / npm install:** update through the plugin manager; a code
  replacement needs a `dsh web` restart to load the fresh module generation.
- **Manual symlink:** `git pull` in `<repo-dir>`, then restart `dsh web`.

## Layout

The root holds only loader/manifest-mandated surfaces — the entry
`index.js`, the client half and its chunks, and the cordis template;
everything else lives in `src/` or standard dirs (`tests/`, `docs/`,
`locale/`).

- `client.js` — the browser half: components and mount logic (settings
  section, carousel page, sign-in panels). Resolves its chunks via
  `require.async` inside `apply()` before mounting.
- `client.i18n.js` — package-local chunk: the en/ru/zh dictionaries as
  plain objects (full key parity).
- `client.styles.js` — package-local chunk: the injected stylesheet and
  its idempotent per-document injector.
- `src/` — host-half modules (engine, router, usage client, login,
  import mapper, keys, credential helpers) plus the settings bridge in
  `src/bridge.js`.
- `locale/*.json` — Plugin Manager display metadata (title, description,
  detail-document pointer) per locale (en/ru/zh).
- `icon.svg` — the package icon drawn for Plugin Manager rows and details.
- `docs/DETAIL.md` — the bundle's detail-page document.

## Configuration knobs

Global knobs are volatile fields edited in the Plugins page's
schema-driven settings form; the carousel Settings page shows a live
readout of their current values.

| Knob | Default | Meaning |
|---|---|---|
| `usageSourceEnabled` | `true` | Poll `wham/usage` for server-truth caps. Off → degraded (reactive-only) routing. |
| `usageTtlMs` | 60000 | How long one usage-check result is reused for consecutive requests inside the same user turn. |
| `degradedAfterFailures` | 3 | Consecutive usage-check failures before the carousel switches to reactive-only mode. |

Per-account rotation thresholds (entered as remaining %) live on the
carousel Settings page and override the plan defaults (85% / 90%).

## Internationalization

The Settings page ships inline dictionaries for **English, Russian and
Simplified Chinese** (`en` / `ru` / `zh`) with full key parity and
per-key fallback.

## Testing

```sh
npm test
```

All test fixtures are synthetic; no real credentials or token material
appears in the repository.

## Notes and limits

- The usage endpoint is undocumented/internal; if its schema changes or
  it becomes unavailable, the plugin degrades to reactive-only rotation
  by design.
- The OAuth flow is owned by pi-ai (`openaiCodexOAuth`); this plugin
  reuses it through credential-store injection and never reimplements the
  protocol.
- Sign in through the carousel Settings page; the stock pi-ai sign-in
  flow remains visible in the harness but is not the supported path for
  carousel accounts.

## License

Released under the MIT License.

## Security

See [SECURITY.md](SECURITY.md) for the trust boundaries, credential
lifecycle, data-handling and redaction policies, supply-chain controls, and
responsible-disclosure path.

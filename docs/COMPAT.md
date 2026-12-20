# Compatibility matrix

What is **actually tested** versus what is merely **declared**. "Tested" means
executed by this repo's CI: the unit suite plus two integration legs running
against REAL published dependencies (scratch target-like profiles provisioned
by `scripts/ci-leg.mjs`, local plugin linked via `file:` + `--install-links`,
no mocks of the target surface, synthetic fixtures only). "Declared" is the
peer range in `package.json` that consumers may install — deliberately wider
than the tested points.

## Tested configurations (CI legs)

| Leg | DSH stack (authorization / credentials / llm / typert-protocol) | node | react | pi-ai | schemastery | cordis (auto) | Integration scenarios |
|---|---|---|---|---|---|---|---|
| 0.2 | 0.2.2-rc.5 | 22.x | 19.3.1 | 1.9.1 | 3.19.0 | 4.1.0 | 15/15 |
| 0.3 | 0.3.0-rc.4 | 22.x | 19.3.1 | 1.4.0 | 3.20.1 | 4.2.1 | 15/15 |

- The unit suite (212 cases) runs on every leg before the integration
  scenarios (`npm ci` + `npm test`).
- cordis resolves automatically from the DSH peers' ranges (`~4.1.0` on the
  0.2 leg, `~4.2.1` on the 0.3 leg); it is never pinned directly by the
  plugin.
- each leg also installs `@deepseek-ai/dsh-llm-pi-ai` at the leg version
  (lockstep with the DSH peers) plus a harness-only `yaml` dep, so the
  provider-row scenario mounts the real pi-ai adapter.
- Scenario list (`tests/integration-scenarios.mjs`): plugin load, credential
  plane, login flow, rotation, usage refresh, quota-error rotation, Remote
  bridge, settings section, React 19 contract, HMR/remount, duplicate
  registration, missing credential service, malformed records, no token
  leakage, openai-codex provider route registration.
- Every leg prints its resolved versions as evidence lines; all fixture
  values are synthetic (`test-*` tokens, fake JWTs) — no real credentials in
  CI output or fixtures.

## Declared ranges (wider than tested)

| Dependency | Declared range | Tested points |
|---|---|---|
| `@deepseek-ai/{dsh-authorization,dsh-credentials,dsh-llm,dsh-typert-protocol}` | `>=0.2.2-rc.5 <0.4.0-0 \|\| >=0.3.0-0 <0.4.0-0` | 0.2.2-rc.5, 0.3.0-rc.4 |
| `@deepseek-ai/schemastery` | `>=3.19.0 <3.21.0-0` | 3.19.0, 3.20.1 |
| `@earendil-works/pi-ai` | `>=1.4.0 <2.0.0` | 1.9.1 (0.2 leg), 1.4.0 (0.3 leg) |
| node (`engines`) | `>=20` | 22.x only in CI |

The declared ranges are a support window, not an exhaustive test matrix:
intermediate versions inside them (e.g. pi-ai 1.5–1.8, a future DSH 0.3.0
stable) are covered by the declaration but have not been executed in CI. The
DSH peer disjunction exists because npm's strict semver prerelease rule does
not admit `0.3.x` prereleases to `>=0.2.2-rc.5 <0.4.0-0` alone (D22).

## Known limitations

1. **wham/usage is unofficial and unstable** — the usage endpoint on
   chatgpt.com is an internal API without a stability contract; its shape can
   change server-side at any time. The plugin degrades gracefully per the §11
   client contract (REL-01 regression coverage), but exact rendering depends
   on the backend honoring that shape.
2. **pi-ai runtime coverage is pin-only** — the coupling is shape-only (no
   pi-ai imports); the OAuth credential base type was verified identical
   between pi-ai 1.4.0 and 1.9.x (`dist/auth/types.d.ts`), and both pins run
   in CI legs, but intermediate versions inside `>=1.4.0 <2.0.0` are not
   executed.
3. **HTTP_\<n\> codes** — per D21 the 0.3 adapter maps rate-limit wording to
   `RATE_LIMIT`; `HTTP_<n>` is additionally recognized as a defensive case
   for adapters passing raw HTTP codes through. Scenarios exercise the mapped
   codes, not arbitrary raw passthroughs.
4. **cordis behavior coverage** — waterfall prepend (scenario 6) and
   HMR/remount dispose semantics (scenario 10) are exercised on each leg's
   auto-resolved cordis (4.1.0 / 4.2.1); other cordis versions inside the DSH
   peer windows are not individually tested.
5. **DOM-level visual smokes are not in CI** — scenarios 8–9 cover the React
   contract level (createElement + hooks, module-loader/slots/locale seams,
   envelope unwrap) but not full react-dom rendering or pixel layout.
   `scripts/smoke-03.sh` provisions a scratch web environment (default port
   3090, `CCC_SMOKE_*` overrides) with synthetic seeded credentials for the
   operator/browser wave; DOM visual verification stays a manual step.
6. **node coverage** — CI legs run node 22.x only; `engines >=20` is declared
   and the suite is offline/synthetic, but 20.x/24.x are not executed by the
   current matrix.
7. **Plugins-page cards vs patch provisioning** — the plugin manager's bundle
   card group is derived from the install ledger, so environments provisioned
   through a `cordis.patch.yml` insert (like `scripts/smoke-03.sh`) show no
   package card on the Plugins page; the functional surface is the Settings
   section ("ChatGPT accounts"), verified in the browser wave on DSH
   0.3.0-rc.4 (section nav, connection hint, seeded account cards,
   usage-unavailable fallback, Move up/down reordering). UI/npx installs write
   the ledger and show the card as usual.
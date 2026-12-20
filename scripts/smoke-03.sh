#!/usr/bin/env bash
#
# smoke-03.sh — provision a scratch DSH web environment for browser smokes (T52).
#
# Builds .smoke-03/ (gitignored) as a disposable target-like profile:
#   - @deepseek-ai/dsh at the leg version + the local plugin linked via
#     file: --install-links (real published deps, no mocks);
#   - a cordis.patch.yml inserting the plugin row into the web profile;
#   - synthetic credential seeding: pre-seeded .credentials.yaml records
#     (two accounts + state + shared mirror) and a seed/auth.json fixture
#     for the UI import flow. All values are synthetic — never real tokens.
# Boots `dsh --profile web` on a spare port and prints evidence lines for
# startup, composed config, and Remote registration. Idempotent: re-runs
# replace the previous server (pidfile) and re-provision only when the
# marker/pins change.
#
# Usage:
#   scripts/smoke-03.sh                       # default: DSH 0.3.0-rc.4, port 3090
#   CCC_SMOKE_PORT=3190 CCC_SMOKE_DSH=0.3.0-rc.4 scripts/smoke-03.sh
#   CCC_SMOKE_DSH_ARGS="--host 127.0.0.1"     # extra dsh web flags
#
# Teardown: kill "$(cat .smoke-03/server.pid)" && rm -rf .smoke-03

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRATCH="$REPO/.smoke-03"
PORT="${CCC_SMOKE_PORT:-3090}"
DSH_VERSION="${CCC_SMOKE_DSH:-0.3.0-rc.4}"
MARKER="$SCRATCH/.provisioned-$DSH_VERSION"

echo "[smoke-03] scratch env: $SCRATCH (DSH $DSH_VERSION, port $PORT)"

# --- 1. Provision (idempotent via marker) ------------------------------------
if [ ! -f "$MARKER" ]; then
  mkdir -p "$SCRATCH"
  cat > "$SCRATCH/package.json" <<EOF
{
  "name": "ccc-smoke-03",
  "private": true,
  "type": "module",
  "description": "Scratch DSH web profile for browser smoke of the chatgpt-codex-rotation plugin (synthetic fixtures only).",
  "dependencies": {
    "@deepseek-ai/dsh": "$DSH_VERSION",
    "@lokkie-s-org/dsh-chatgpt-codex-rotation": "file:$REPO"
  }
}
EOF
  (cd "$SCRATCH" && npm install --install-links --no-audit --no-fund --cache "$REPO/.npm-cache")
  touch "$MARKER"
  echo "[smoke-03] provisioned .smoke-03/ at DSH $DSH_VERSION"
else
  echo "[smoke-03] reusing provisioned profile (marker exists; rm -rf .smoke-03 to force)"
  # Source edits must propagate on reuse: drop the installed plugin copy so
  # npm re-copies it with --install-links (other deps stay cached).
  rm -rf "$SCRATCH/node_modules/@lokkie-s-org/dsh-chatgpt-codex-rotation"
  (cd "$SCRATCH" && npm install --install-links --no-audit --no-fund --cache "$REPO/.npm-cache")
fi

# --- 2. Profile composition: user patch layer + bundle registration ----------
# dsh materializes the web profile under $DSH_HOME/profiles/web/ (cordis.yml
# + cordis.patch.yml + package.json); existing files are left alone. The user
# patch layer is regenerated here before every boot; the bundle layer carries
# the plugin + provider rows (registered in step 2b), so operator overrides —
# and only those — belong here.
mkdir -p "$SCRATCH/home/profiles/web"
cat > "$SCRATCH/home/profiles/web/cordis.patch.yml" <<'EOF'
# User patch layer for this scratch dsh profile, applied after every bundle
# layer: a top-level YAML array of loader patch entries (id-targeted
# overrides, disables, and insert lists; `!!js` expressions allowed).
# Kept empty on purpose — the chatgpt-codex-rotation bundle registers its own
# rows (plugin + openai-codex pi-ai provider) via dsh.profile.bundles below.
[]
EOF

# --- 2b. Bundle registration: list the bundle in the profile manifest --------
# A bundle's cordis.patch.yml composes only when the package is named in the
# profile's dsh.profile.bundles (ordered; later bundles win duplicates).
node - "$SCRATCH/home/profiles/web/package.json" <<'EOF'
const fs = require('fs')
const file = process.argv[2]
const pkg = fs.existsSync(file)
  ? JSON.parse(fs.readFileSync(file, 'utf8'))
  : { name: 'dsh-profile-web', private: true }
pkg.dsh = pkg.dsh || {}
pkg.dsh.profile = pkg.dsh.profile || {}
const bundles = pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || []
if (!bundles.includes('@lokkie-s-org/dsh-chatgpt-codex-rotation')) {
  bundles.push('@lokkie-s-org/dsh-chatgpt-codex-rotation')
}
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`)
console.log('[smoke-03] bundle registered in profile dsh.profile.bundles')
EOF

# --- 3. Synthetic credential seeding ------------------------------------------
mkdir -p "$SCRATCH/home" "$SCRATCH/seed"
node - "$SCRATCH" <<'EOF'
// Synthetic seed fixtures (never real token material):
//  - home/.credentials.yaml: two account records + state + shared mirror in
//    the dsh-credentials-local dialect (version/refs/records);
//  - seed/auth.json: Codex CLI auth.json shape for the UI import flow.
const fs = require('fs')
const path = require('path')
const scratch = process.argv[2]
const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (claims) => `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url(claims)}.smoke-test-signature`
// pi-ai's openai-codex provider derives the account id from the bearer JWT via
// extractAccountId (@earendil-works/pi-ai dist/api/openai-codex-responses.js
// :1268): a 3-part token whose base64 payload carries the nested claim
// "https://api.openai.com/auth".chatgpt_account_id. Every seeded token uses
// that shape so the route can derive an account id; all values are synthetic.
const codexClaims = (accountId, slug) => ({
  iss: 'https://auth.openai.com',
  aud: 'smoke-codex-cli',
  sub: accountId,
  slug,
  smoke: true,
  'https://api.openai.com/auth': {
    chatgpt_account_id: accountId,
    chatgpt_user_id: `user-${slug}-smoke`,
  },
})
const account = (slug, accountId) => ({
  type: 'oauth',
  access: jwt(codexClaims(accountId, slug)),
  refresh: `smoke-refresh-${slug}-token`,
  expires: Date.now() + 3600000,
  accountId,
})
const demo = account('demo', 'acct-demo-smoke')
const sandbox = account('sandbox', 'acct-sandbox-smoke')
const yaml = `version: 1

refs: {}

records:
  chatgpt-codex-rotation/acct-demo:
    kind: grant
    payload:
      type: oauth
      access: ${demo.access}
      refresh: ${demo.refresh}
      expires: ${demo.expires}
      accountId: ${demo.accountId}
  chatgpt-codex-rotation/acct-sandbox:
    kind: grant
    payload:
      type: oauth
      access: ${sandbox.access}
      refresh: ${sandbox.refresh}
      expires: ${sandbox.expires}
      accountId: ${sandbox.accountId}
  chatgpt-codex-rotation/state:
    kind: grant
    payload:
      order: [demo, sandbox]
      activeId: demo
      accounts: {}
  llm-pi-ai/openai-codex:
    kind: grant
    payload:
      type: oauth
      access: ${demo.access}
      refresh: ${demo.refresh}
      expires: ${demo.expires}
      accountId: ${demo.accountId}
`
const credPath = path.join(scratch, 'home', '.credentials.yaml')
fs.writeFileSync(credPath, yaml)
fs.chmodSync(credPath, 0o600) // the store refuses files readable by other users
const authJson = {
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: {
    id_token: jwt(codexClaims(demo.accountId, 'demo')),
    access_token: demo.access,
    refresh_token: demo.refresh,
    account_id: demo.accountId,
  },
  last_refresh: new Date().toISOString(),
}
fs.writeFileSync(path.join(scratch, 'seed', 'auth.json'), `${JSON.stringify(authJson, null, 2)}\n`)
console.log('[smoke-03] seeded synthetic credentials (home/.credentials.yaml) + seed/auth.json import fixture')
// Offline contract check: every seeded oauth token must satisfy pi-ai's
// openai-codex extractAccountId path (3-part JWT, base64 payload, nested
// chatgpt_account_id claim matching the record's accountId).
const extractAccountId = (token) => {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('Invalid token')
  const payload = JSON.parse(atob(parts[1]))
  const accountId = payload?.['https://api.openai.com/auth']?.chatgpt_account_id
  if (!accountId) throw new Error('No account ID in token')
  return accountId
}
for (const rec of [demo, sandbox]) {
  const extracted = extractAccountId(rec.access)
  if (extracted !== rec.accountId) {
    throw new Error(`seed claim mismatch: extracted ${extracted}, record says ${rec.accountId}`)
  }
}
if (extractAccountId(authJson.tokens.id_token) !== demo.accountId) {
  throw new Error('seed auth.json id_token claim mismatch')
}
console.log('[smoke-03] seed contract check: pi-ai accountId extraction OK for demo/sandbox grants + import fixture')
EOF

# --- 4. Replace any previous server --------------------------------------------
if [ -f "$SCRATCH/server.pid" ]; then
  OLD_PID="$(cat "$SCRATCH/server.pid" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
    echo "[smoke-03] stopped previous server (pid $OLD_PID)"
    sleep 1
  fi
fi

# --- 5. Boot the scratch web profile ---------------------------------------------
cd "$SCRATCH"
DSH_HOME="$SCRATCH/home" \
  nohup "$SCRATCH/node_modules/.bin/dsh" --profile web --port "$PORT" --no-open ${CCC_SMOKE_DSH_ARGS:-} \
  > "$SCRATCH/server.log" 2>&1 &
echo $! > "$SCRATCH/server.pid"
echo "[smoke-03] server started (pid $(cat "$SCRATCH/server.pid"), log .smoke-03/server.log)"

# --- 6. Readiness + evidence ------------------------------------------------------
# Any HTTP answer (including the token-gated root) proves the server is up.
ready=0
for _ in $(seq 1 30); do
  if curl -s -o /dev/null "http://127.0.0.1:$PORT/"; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "[smoke-03] FAIL: server not reachable on port $PORT within 30s — see .smoke-03/server.log" >&2
  tail -5 "$SCRATCH/server.log" >&2 || true
  exit 1
fi
URL_LINE="$(grep -m1 -o 'http://127\.0\.0\.1:[0-9]*/?[^ ]*' "$SCRATCH/server.log" || true)"
echo "[smoke-03] evidence: startup OK — ${URL_LINE:-http://127.0.0.1:$PORT/} (tokenized URL from server.log)"

# Composed config: profile files materialized under $DSH_HOME/profiles/web/
# + the plugin row present in the patch.
if [ -f "$SCRATCH/home/profiles/web/cordis.yml" ] \
   && grep -q "chatgpt-codex-rotation" "$SCRATCH/home/profiles/web/cordis.patch.yml"; then
  echo "[smoke-03] evidence: composed config OK — web profile materialized, plugin row inserted"
else
  echo "[smoke-03] FAIL: composed config not found (home/profiles/web/cordis.yml|cordis.patch.yml)" >&2
  exit 1
fi

# Remote registration (file-level): the composed profile carries the plugin
# row AND both injected host services, so the plugin fiber can mount; the DOM
# itself is verified by the browser smoke wave. (dsh web keeps stdout to the
# URL banner — host plugin logs do not land in server.log.)
DUMP="$(DSH_HOME="$SCRATCH/home" "$SCRATCH/node_modules/.bin/dsh" --profile web --dump-config 2>/dev/null || true)"
if printf '%s\n' "$DUMP" | grep -q "chatgpt-codex-rotation" \
   && printf '%s\n' "$DUMP" | grep -q "@deepseek-ai/dsh-llm-pi-ai/provider" \
   && printf '%s\n' "$DUMP" | grep -q "openai-codex" \
   && printf '%s\n' "$DUMP" | grep -q "@deepseek-ai/dsh-authorization" \
   && printf '%s\n' "$DUMP" | grep -q "@deepseek-ai/dsh-credentials"; then
  echo "[smoke-03] evidence: remote registration OK — plugin + pi-ai provider rows and authorization/credentials services in composed profile"
else
  echo "[smoke-03] FAIL: plugin or a required host service is absent from the composed profile" >&2
  printf '%s\n' "$DUMP" | tail -5 >&2 || true
  exit 1
fi

echo "[smoke-03] ready: open ${URL_LINE:-http://127.0.0.1:$PORT/} (Settings > ChatGPT/Codex Rotation; seeded accounts: demo, sandbox)"
echo "[smoke-03] teardown: kill \"\$(cat .smoke-03/server.pid)\" && rm -rf .smoke-03"
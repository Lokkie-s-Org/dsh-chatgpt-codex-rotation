/**
 * CI leg provisioner + integration runner (T51).
 *
 * Provisions `.ci-leg/` with a scratch target-like profile at the leg's DSH
 * version: the four DSH peers, the schemastery/pi-ai resolutions for that
 * leg (D20), react for the client-contract scenarios, and the local plugin
 * as a `file:` dep installed with `--install-links` so the profile is
 * self-contained (the plugin is copied into the leg's node_modules, its own
 * bare imports resolving to the leg's real deps — no mocks for the target
 * surface). Then copies the integration scenarios + test doubles in and runs
 * `node --test` inside the profile, so every scenario executes against REAL
 * leg-version packages.
 *
 * Idempotent: a re-run reuses an existing profile whose marker matches the
 * requested pins (`--force` reinstalls). Exit status mirrors the test run —
 * the job prints the compact per-scenario pass/fail table from node's spec
 * reporter.
 *
 * Usage: node scripts/ci-leg.mjs [--dsh 0.4.0-rc.2] [--pi-ai 1.11.0]
 *        [--schemastery 3.21.0] [--force]
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LEG_DIR = path.join(REPO, '.ci-leg')
const MARKER = '.leg-marker'
// Known-good leg pins, matching each DSH release's published stack
// (dsh-llm-pi-ai / dsh-llm dependencies); flags/env override for new legs.
// Pre-0.3 stacks are unsupported: the plugin peer range starts at >=0.3.0-0.
const KNOWN_LEGS = {
  '0.3.0-rc.5': { schemastery: '3.20.1', piAi: '1.9.1' },
  '0.4.0-rc.2': { schemastery: '3.21.0', piAi: '1.11.0' },
}
// Both legs' client packages peer react ^19.3.1; the client module is
// React-version-neutral (createElement + hooks only).
const REACT = '^19.3.1'

function parseArgs(argv) {
  const args = { force: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--force') args.force = true
    else if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`missing value for --${key}`)
      args[key] = value
      i += 1
    }
  }
  return args
}

function resolvePins(args) {
  const dsh = args.dsh ?? process.env.CCC_LEG_DSH
  if (!dsh) throw new Error('a DSH leg version is required (--dsh or CCC_LEG_DSH)')
  const known = KNOWN_LEGS[dsh] ?? {}
  const schemastery = args.schemastery ?? process.env.CCC_LEG_SCHEMASTERY ?? known.schemastery
  const piAi = args['pi-ai'] ?? process.env.CCC_LEG_PI_AI ?? known.piAi
  if (!schemastery || !piAi) {
    throw new Error(`no known schemastery/pi-ai pins for DSH ${dsh}; pass --schemastery and --pi-ai explicitly`)
  }
  return { dsh, schemastery, piAi }
}

/** Idempotent profile provisioning; prints the resolved-version evidence. */
function legManifest(pins) {
  return {
    name: 'ccc-ci-leg',
    private: true,
    type: 'module',
    description: 'Scratch target-like CI leg profile for the chatgpt-codex-rotation integration scenarios (synthetic fixtures only).',
    dependencies: {
      '@deepseek-ai/dsh-authorization': pins.dsh,
      '@deepseek-ai/dsh-credentials': pins.dsh,
      '@deepseek-ai/dsh-llm': pins.dsh,
      '@deepseek-ai/dsh-llm-pi-ai': pins.dsh,
      '@deepseek-ai/dsh-typert-protocol': pins.dsh,
      '@deepseek-ai/schemastery': pins.schemastery,
      '@earendil-works/pi-ai': pins.piAi,
      react: REACT,
      yaml: '^2',
      '@lokkie-s-org/dsh-chatgpt-codex-rotation': `file:${REPO}`,
    },
  }
}

function provision(pins) {
  mkdirSync(path.join(REPO, '.ci-leg'), { recursive: true })
  // Fresh tree per leg pin set: a stale node_modules/lockfile from another
  // leg poisons peer resolution (e.g. cordis locked at the other leg's range).
  rmSync(path.join(REPO, '.ci-leg', 'node_modules'), { recursive: true, force: true })
  rmSync(path.join(REPO, '.ci-leg', 'package-lock.json'), { force: true })
  writeFileSync(path.join(REPO, '.ci-leg', 'package.json'), `${JSON.stringify(legManifest(pins), null, 2)}\n`)
  const install = spawnSync('npm', ['install', '--install-links', '--no-audit', '--no-fund', '--cache', path.join(REPO, '.npm-cache')], {
    cwd: path.join(REPO, '.ci-leg'), stdio: 'inherit',
  })
  if (install.status !== 0) throw new Error(`leg profile install failed (exit ${install.status})`)
}

/** Print one evidence line per resolved leg dep (no peer-conflict proof). */
function printResolvedVersions(pins) {
  const require = createRequire(path.join(REPO, '.ci-leg', 'noop.js'))
  const deps = [
    '@deepseek-ai/dsh-authorization', '@deepseek-ai/dsh-credentials', '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-llm-pi-ai', '@deepseek-ai/dsh-typert-protocol', '@deepseek-ai/schemastery',
    '@earendil-works/pi-ai', 'react', '@deepseek-ai/cordis', '@lokkie-s-org/dsh-chatgpt-codex-rotation',
  ]
  console.log(`[ci-leg] provisioned profile at .ci-leg/ (DSH ${pins.dsh}, pi-ai ${pins.piAi}, schemastery ${pins.schemastery}):`)
  for (const dep of deps) {
    // Prefer the exports subpath; fall back to a file read for packages
    // that do not export ./package.json (pi-ai, cordis).
    let version
    try {
      version = require(`${dep}/package.json`).version
    } catch {
      try {
        version = JSON.parse(readFileSync(path.join(REPO, '.ci-leg', 'node_modules', dep, 'package.json'), 'utf8')).version
      } catch { /* optional resolution — reported below */ }
    }
    console.log(version === undefined ? `[ci-leg]   ${dep}: (not installed — optional resolution)` : `[ci-leg]   ${dep}@${version}`)
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const pins = resolvePins(args)
  const markerPath = path.join(REPO, '.ci-leg', MARKER)
  const markerMatches = existsSync(markerPath) && (() => {
    try { return JSON.stringify(JSON.parse(readFileSync(markerPath, 'utf8'))) === JSON.stringify(pins) } catch { return false }
  })()
  if (!markerMatches || args.force) {
    provision(pins)
    writeFileSync(markerPath, `${JSON.stringify(pins, null, 2)}\n`)
  } else {
    console.log(`[ci-leg] reusing existing profile at .ci-leg/ (pins match; --force to reinstall)`)
    // The manifest can grow even when pins match (new harness deps): rewrite
    // it so the refresh install picks the additions up.
    writeFileSync(path.join(REPO, '.ci-leg', 'package.json'), `${JSON.stringify(legManifest(pins), null, 2)}\n`)
    // Source edits must propagate on reuse: drop the installed plugin copy
    // so npm re-copies it with --install-links (other deps stay cached).
    rmSync(path.join(REPO, '.ci-leg', 'node_modules', '@lokkie-s-org', 'dsh-chatgpt-codex-rotation'), { recursive: true, force: true })
    const refresh = spawnSync('npm', ['install', '--install-links', '--no-audit', '--no-fund', '--cache', path.join(REPO, '.npm-cache')], {
      cwd: path.join(REPO, '.ci-leg'), stdio: 'inherit',
    })
    if (refresh.status !== 0) throw new Error(`leg profile plugin refresh failed (exit ${refresh.status})`)
  }
  printResolvedVersions(pins)
  // Stage the scenarios + doubles next to the leg's node_modules, then run.
  copyFileSync(path.join(REPO, 'tests', 'integration-scenarios.mjs'), path.join(REPO, '.ci-leg', 'integration-scenarios.mjs'))
  if (existsSync(path.join(REPO, 'tests', 'support.mjs'))) {
    copyFileSync(path.join(REPO, 'tests', 'support.mjs'), path.join(REPO, '.ci-leg', 'support.mjs'))
  }
  const run = spawnSync(process.execPath, ['--test', 'integration-scenarios.mjs'], {
    cwd: path.join(REPO, '.ci-leg'), stdio: 'inherit',
    env: { ...process.env, CCC_LEG_DSH: pins.dsh, CCC_LEG_PI_AI: pins.piAi, CCC_LEG_SCHEMASTERY: pins.schemastery },
  })
  if (run.status !== 0) throw new Error(`integration scenarios failed (exit ${run.status})`)
  console.log('[ci-leg] leg green: all integration scenarios passed')
}

try {
  main()
} catch (error) {
  console.error(`[ci-leg] ${String(error?.message ?? error)}`)
  process.exitCode = 1
}
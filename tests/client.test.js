/**
 * Client-side tests for the carousel settings section.
 *
 * The module loads through a fake window.__ModuleLoader__ with a mocked
 * require; the dictionaries keep en/ru/zh key parity; apply registers the
 * settings section + icon; and the bridge controller's projection/actions
 * are driven through a canned Remote service (mount descriptors,
 * status/usage shaping, forced refresh, attempt polling with the prompt
 * relay, reorder/remove/rename, threshold validation 1-100 and the
 * confirmed-import gate). The store double mirrors the seeded
 * createSnapshotStore's real API (getSnapshot/set/update/subscribe, no
 * .get) and the section render callback is driven through it — the path
 * that crashed in the web profile. All Remote mount descriptors keep strict
 * options codecs whose jsonSchema projections mirror the bridge handlers'
 * @param contracts. The data path renders through the RemoteResult envelope
 * unwrap and survives partially-null projections (guard branches); action
 * failures render as a visible error line and clear on the next success.
 * The section subscribes reactively via the renderer-bound useCarousel hook
 * over hooks.carousel. All Host timestamps (expires, resetAt, resumeAt) are
 * epoch ms and format without unit skew. Usage bars render the REMAINING
 * percent (100 − used) — fill width, value text and threshold marks mapped
 * onto the remaining axis (cap entered as remaining %, stored used
 * U = 100 − entered, mark at left = 100 − U = entered) — and reset
 * countdowns are composite day/hour/minute durations ("3d 18h 51m"), never
 * raw total hours. The section ships self-contained styling (one idempotent
 * <style> injection per document covering the ccc-* vocabulary) and a
 * non-blocking first paint — the shell plus skeleton cards render before any
 * network answer, and usage rows degrade to muted placeholders until
 * getUsage lands, then fill in through the same store subscription. Apply
 * carries self-diagnostics (window.__CCC_APPLIED__ marker on
 * success/failure plus one console line, no rethrow) and resilient style
 * injection (global-document fallback for a non-document ctx.document, plus
 * a mount-time idempotent re-check from the section effect); apply also
 * survives a client ctx whose undeclared `document` access THROWS (the real
 * DSH proxy), resolving the style target as the passed doc when
 * document-like, else the global document, and skipping injection only when
 * no usable document exists anywhere ('document' stays out of the inject
 * lists). A brand-new sign-in slug (no account record yet) renders a
 * standalone attempt panel between the card grid and the add row — phase
 * label, select/text prompt editors and the running-only cancel control —
 * and an authorized settle re-reads status exactly once per slug so the new
 * account card appears without a manual refresh. Settled ORPHAN sign-in
 * attempts ('cancelled' or 'failed' with no account record) are auto-pruned
 * from the projection on the poll tick that settles them, so orphan panels
 * stop stacking up as noise — running orphans keep their prompt/cancel
 * lifecycle across ticks. Pruning is silent: no extra status reads. The
 * same prune also runs right after the bootstrap adoption in load() —
 * before that load's first publish — so a fresh page render is already
 * clean even when nothing is running and no poll tick would ever fire.
 * Settled attempt panels vanish for ALL slugs (not just orphans) once the
 * phase is terminal ('authorized', 'cancelled', 'failed') — in-card panels
 * live only while the sign-in is running (phase + notices + prompt +
 * cancel). For 'authorized' the one-shot settle reload is triggered BEFORE
 * the prune so the new account card renders first; cancelled/failed prune
 * on the settling tick. The usage row is a stable grid — fixed label/value
 * columns (ch) around the fluid 1fr track — and the value text reserves a
 * min-width with tabular-nums digits, so both window bars align exactly and
 * ticking countdowns / differing reset strings never reflow the track. The
 * threshold row collapses to a per-window cap summary (chips in remaining-%
 * semantics, "plan default" for nulls) behind an edit control that stages
 * pre-filled drafts (100 − stored used), Save commits through the existing
 * path and clears the drafts, Cancel discards them with no remote call —
 * and each capped bar carries a muted cap-zone band from the track's left
 * edge to the cap position (width = entered remaining %), stacked under the
 * fill layer; the band uses a deep maroon semi-transparent fill
 * (rgba(41,7,7,.75)). While the section is live, a periodic silent status
 * re-read (STATUS_REFRESH_MS = 60000, aligned with the usage TTL knob)
 * republishes the projection so host-side rotation reaches the open UI
 * without user action — ticks skip while a read is in flight or the
 * controller is disposed, and dispose clears the timer alongside the attempt
 * poll. The tick reuses the single silent-read path (load(false)); the
 * settle reload stays exactly one-shot per slug, including for the
 * bootstrap-adoption trigger: an adopted 'authorized' orphan
 * (!statusHasAccount) fires exactly one settle reload per slug — no storm
 * on idle ticks — and dispose() during an in-flight periodic read publishes
 * nothing afterwards. All payloads synthetic.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const NS = 'chatgptCodexRotation'
const PLUGIN_NS = 'chatgpt-codex-rotation'
const BUNDLE_NAME = '@lokkie-s-org/dsh-chatgpt-codex-rotation'

/** Recorded effect callbacks from the legacy hooks double (reset per test). */
const legacyEffects = []

/** Legacy React double: elements collapse to inspectable nodes, hooks never move. */
const LEGACY_REACT = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  // effects are recorded so tests can run the section's mount-time
  // behaviour (bridge bootstrap + style re-check) instead of skipping it.
  useEffect: (fn) => { legacyEffects.push(fn) },
  useRef: () => ({ current: null }),
}

/** Stable primitive-component mocks: inspectable nodes, never expanded. */
const PRIMITIVE_MOCKS = Object.fromEntries(['Button', 'Dropdown', 'SettingsForm'].map((name) => {
  const component = () => null
  component.displayName = name
  return [name, component]
}))

/**
 * A snapshot store double mirroring the seeded module's real API surface
 * (getSnapshot/set/update/subscribe — no.get): getSnapshot reads the
 * current state, set replaces it and notifies subscribers, update applies
 * an immer-style updater to the current state, subscribe registers a
 * listener and returns its unsubscribe.
 */
function createSnapshotStore(initial) {
  let current = initial
  const listeners = new Set()
  const emit = () => { for (const listener of listeners) listener(current) }
  return {
    getSnapshot: () => current,
    set: (next) => { current = next; emit() },
    update: (updater) => {
      const next = updater(current)
      if (next !== undefined && next !== current) current = next
      emit()
    },
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
  }
}

/**
 * A minimal Document double for the style injection: createElement
 * produces inspectable tags, getElementById finds them by id, and head/
 * body append into one recorded list (`appended`).
 */
function createFakeDocument() {
  const appended = []
  return {
    appended,
    head: { appendChild: (element) => { appended.push(element) } },
    body: { appendChild: (element) => { appended.push(element) } },
    createElement: () => ({ id: '', textContent: '' }),
    getElementById: (id) => appended.find((element) => element.id === id) ?? null,
  }
}

/**
 * Flatten an element tree to its text leaves, expanding function components
 * (the legacy hooks double keeps one-shot expansion safe).
 */
function collectText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node !== 'object') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) collectText(child, out); return out }
  collectText(node.children, out)
  if (typeof node.type === 'function') collectText(node.type(node.props), out)
  return out
}

/**
 * Flatten an element tree to every node matching a predicate, expanding
 * function components (the legacy hooks double keeps one-shot expansion
 * safe) so className/style props are inspectable, not just text leaves.
 */
function collectNodes(node, match, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) { for (const child of node) collectNodes(child, match, out); return out }
  if (typeof node !== 'object') return out
  if (match(node)) out.push(node)
  if (typeof node.type === 'function') collectNodes(node.type(node.props), match, out)
  collectNodes(node.children, match, out)
  return out
}

/** Load client.js once per process through the fake module loader. */
let descriptorPromise
function loadClientModule() {
  descriptorPromise ??= (async () => {
    let descriptor = null
    globalThis.window = { __ModuleLoader__: { load: (loaded) => { descriptor = loaded } } }
    try {
      await import('../client.js')
    } finally {
      delete globalThis.window
    }
    const modules = {
      react: LEGACY_REACT,
      '@deepseek-ai/dsh-client-ui-primitives': PRIMITIVE_MOCKS,
      '@deepseek-ai/dsh-client-store': { createSnapshotStore },
    }
    const req = (name) => {
      if (!(name in modules)) throw new Error(`unexpected require("${name}")`)
      return modules[name]
    }
    // Chunk double: require.async loads the real package-local chunk files
    // through the same fake window.__ModuleLoader__ contract the host uses.
    const chunks = {
      './client.i18n.js': 'client.i18n.js',
      './client.styles.js': 'client.styles.js',
    }
    // Serialized like the host loader's chunk queue: concurrent
    // require.async calls must not interleave their window fakes. Materialized
    // chunks are memoized (mirroring the host's loadCache) because a re-import
    // of an already-evaluated module never re-runs its registration.
    const chunkExports = new Map()
    let chunkQueue = Promise.resolve()
    req.async = (spec) => {
      if (!(spec in chunks)) return Promise.reject(new Error(`unexpected require.async("${spec}")`))
      if (chunkExports.has(spec)) return Promise.resolve(chunkExports.get(spec))
      const run = chunkQueue.then(async () => {
        let chunkDescriptor = null
        const savedWindow = globalThis.window
        globalThis.window = { __ModuleLoader__: { load: (loaded) => { chunkDescriptor = loaded } } }
        try {
          await import(`../${chunks[spec]}`)
        } finally {
          globalThis.window = savedWindow
        }
        const exports = chunkDescriptor.factory(req)
        chunkExports.set(spec, exports)
        return exports
      })
      chunkQueue = run.then(() => undefined, () => undefined)
      return run
    }
    return descriptor.factory(req)
  })()
  return descriptorPromise
}

/** Canned bridge payloads (synthetic; no token-shaped values anywhere). */
function cannedStatus(overrides = {}) {
  return {
    order: ['workacct', 'homeacct'],
    activeId: 'workacct',
    accounts: {
      workacct: { name: 'Work', plan: 'plus', thresholds: { '5h': 80, '7d': 90 }, expires: 1893499200000, hasCredential: true }, // epoch ms (Host contract): 2030-01-01T12:00Z
      homeacct: { name: 'Home', plan: null, thresholds: null, expires: null, hasCredential: false },
    },
    exhausted: null,
    degraded: false,
    attempts: [],
    knobs: { usageSourceEnabled: true, usageTtlMs: 60000, degradedAfterFailures: 3 },
    ...overrides,
  }
}

function cannedUsage() {
  // resetAt values are epoch ms (the Host contract), like the real bridge.
  const now = Date.now()
  return {
    available: true,
    accounts: {
      workacct: [
        { window: '5h', used: 42.5, resetAt: now + 3600 * 1000 },
        { window: '7d', used: 10, resetAt: now + 7200 * 1000 },
      ],
      homeacct: null,
    },
    degraded: false,
  }
}

/**
 * A client context double: locale recording, slot registration recording
 * and a Remote face answering from the canned service implementation.
 */
function makeClientCtx(serviceImpl) {
  const mounts = []
  const injections = []
  const dictionaries = []
  const disposers = []
  const document = createFakeDocument()
  const ctx = {
    locale: {
      register(namespace, dicts) { dictionaries.push([namespace, dicts]) },
      bind() { return (key) => key },
    },
    slots: {
      inject(name, thunk) {
        const desc = thunk()
        injections.push({ slot: name, desc })
        return () => {}
      },
      register(desc, render) { return { ...desc, render } },
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return () => {} },
    remote: {
      $mount(contribution) { mounts.push(contribution) },
      get(name) { return name === `remote.${NS}` ? serviceImpl : undefined },
    },
    /** The client context's service lookup (the bridge resolves through it). */
    get(name) { return name === `remote.${NS}` ? serviceImpl : undefined },
    /** The style-injection target (client.js reads ctx.document). */
    document,
  }
  return { ctx, mounts, injections, dictionaries, disposers, document }
}

/** A recording Remote service over canned status/usage/attempt answers. */
/**
 * Wrap a bare payload in the RemoteResult envelope ({ok, value}) the real
 * mounted gateway resolves; a value already carrying a boolean `ok` (e.g. a
 * handcrafted failure envelope) passes through untouched.
 */
function envelope(value) {
  return value !== null && typeof value === 'object' && typeof value.ok === 'boolean'
    ? value
    : { ok: true, value }
}

/**
 * Mimic the renderer's bindInjectSources binding: each face `hooks.X` store
 * becomes a `useX` subscription prop whose hook applies the component's
 * selector to the store's live snapshot (the real hook is
 * useSyncExternalStoreWithSelector over subscribe/getSnapshot).
 */
function bindFaceHooks(face) {
  const { hooks, ...rest } = face
  const props = { ...rest }
  for (const [name, source] of Object.entries(hooks ?? {})) {
    const hookName = `use${name[0].toUpperCase()}${name.slice(1)}`
    props[hookName] = (selector) => selector(source.getSnapshot())
  }
  return props
}

/** The render props the real renderer hands the section's entry component. */
function sectionRenderProps(face) {
  return { id: PLUGIN_NS, ...bindFaceHooks(face) }
}

/** Read the live projection the way the bound subscription hook would. */
function projectionOf(face) {
  return face.hooks.carousel.getSnapshot()
}

function makeService(options = {}) {
  const calls = []
  const service = {
    async status(callOptions) {
      calls.push(['status', callOptions])
      // A custom implementation lets a test script successive status answers
      // (e.g. the host-side rotation landing between periodic re-read ticks);
      // the default answers the canned snapshot in the Remote envelope.
      return typeof options.statusImpl === 'function'
        ? await options.statusImpl(callOptions)
        : envelope(options.status ?? cannedStatus())
    },
    async getUsage(callOptions) {
      calls.push(['getUsage', callOptions])
      // A custom implementation lets a test hold the usage answer pending
      // (e.g. to prove the non-blocking first paint degrades gracefully);
      // the default answers the canned snapshot in the Remote envelope.
      return typeof options.usageImpl === 'function'
        ? await options.usageImpl(callOptions)
        : envelope(options.usage ?? cannedUsage())
    },
    async beginAccountLogin(callOptions) {
      calls.push(['beginAccountLogin', callOptions])
      return envelope({ slug: callOptions.slug ?? 'genacct', phase: 'running', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() })
    },
    async getAccountLoginState(callOptions) {
      calls.push(['getAccountLoginState', callOptions])
      // A custom implementation lets a test script successive attempt views
      // (e.g. the parked prompt kind changing between polls, or the phase
      // settling to authorized); the default answers the canned running view.
      return typeof options.attemptImpl === 'function'
        ? await options.attemptImpl(callOptions)
        : envelope(options.attempt ?? { slug: callOptions.slug, phase: 'running', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() })
    },
    async answerAccountLoginPrompt(callOptions) {
      calls.push(['answerAccountLoginPrompt', callOptions])
      return envelope({ slug: callOptions.slug, phase: 'running', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() })
    },
    async cancelAccountLogin(callOptions) { calls.push(['cancelAccountLogin', callOptions]); return envelope({}) },
    async removeAccount(callOptions) { calls.push(['removeAccount', callOptions]); return envelope({}) },
    async renameAccount(callOptions) { calls.push(['renameAccount', callOptions]); return envelope({}) },
    async reorderAccounts(callOptions) { calls.push(['reorderAccounts', callOptions]); return envelope({}) },
    async setThresholds(callOptions) { calls.push(['setThresholds', callOptions]); return envelope({}) },
    async previewCodexImport(callOptions) { calls.push(['previewCodexImport', callOptions]); return envelope(options.preview ?? { accountId: 'acct-test', expires: 1893499200000, hasRefreshToken: true }) },
    async importCodexAuth(callOptions) { calls.push(['importCodexAuth', callOptions]); return envelope({ slug: 'imported' }) },
  }
  return { service, calls }
}

/** Apply the module over a client context and return the injected face. */
async function setup(options = {}) {
  const descriptor = await loadClientModule()
  const { service, calls } = makeService(options.service ?? {})
  const { ctx, mounts, injections, dictionaries, disposers, document } = makeClientCtx(service)
  await descriptor.apply(ctx)
  const section = injections.find(entry => entry.slot === 'settings.section')
  const face = section?.desc.inject()
  return { descriptor, ctx, mounts, injections, dictionaries, disposers, document, service, calls, face, disposeAll: () => { for (const dispose of disposers.splice(0)) dispose() } }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// module shape and registration
// ---------------------------------------------------------------------------

test('the module declares the slot/locale/remote injections and loads', async () => {
  const descriptor = await loadClientModule()
  assert.deepEqual(descriptor.inject, ['slots', 'locale', 'remote'])
  assert.equal(typeof descriptor.apply, 'function')
})

test('apply registers en/ru/zh dictionaries with identical key sets and non-empty values', async () => {
  const { dictionaries } = await setup()
  assert.equal(dictionaries.length, 1)
  const [namespace, dicts] = dictionaries[0]
  assert.equal(namespace, NS)
  for (const locale of ['en', 'ru', 'zh']) {
    assert.ok(dicts[locale], `dictionary ${locale} registered`)
  }
  const keys = Object.keys(dicts.en).sort()
  assert.deepEqual(keys, Object.keys(dicts.ru).sort(), 'ru key set matches en')
  assert.deepEqual(keys, Object.keys(dicts.zh).sort(), 'zh key set matches en')
  for (const locale of ['en', 'ru', 'zh']) {
    for (const key of keys) {
      assert.equal(typeof dicts[locale][key], 'string', `${locale}.${key} is a string`)
      assert.notEqual(dicts[locale][key].trim(), '', `${locale}.${key} is non-empty`)
    }
  }
})

test('threshold cell labels carry the percent-remaining unit in every locale', async () => {
  const { dictionaries } = await setup()
  const [, dicts] = dictionaries[0]
  // The unit is explicit at the point of entry: en "% remaining", ru "% остатка", zh "剩余百分比".
  for (const key of ['threshold5h', 'threshold7d']) {
    assert.match(dicts.en[key], /% remaining/, `en.${key}`)
    assert.match(dicts.ru[key], /% остатка/, `ru.${key}`)
    assert.match(dicts.zh[key], /剩余百分比/, `zh.${key}`)
  }
  // Parity still holds across the dictionaries.
  const keys = Object.keys(dicts.en).sort()
  assert.deepEqual(keys, Object.keys(dicts.ru).sort())
  assert.deepEqual(keys, Object.keys(dicts.zh).sort())
})

test('apply registers the settings section and its nav icon under the plugin id', async () => {
  const { injections } = await setup()
  const section = injections.find(entry => entry.slot === 'settings.section')
  const icon = injections.find(entry => entry.slot === 'settings.section.icon')
  assert.ok(section && icon)
  assert.equal(section.desc.id, PLUGIN_NS)
  assert.equal(section.desc.order, 40)
  assert.equal(typeof section.desc.label, 'function')
  assert.equal(section.desc.locale, NS)
  assert.equal(icon.desc.id, PLUGIN_NS)
})

test('the section renders its page contract through the bound subscription hook', async () => {
  const { face, injections } = await setup({
    service: { status: cannedStatus({ order: [], accounts: {}, activeId: null }) },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  assert.equal(typeof section.desc.render, 'function')

  // Before the bridge loads: the loading branch renders through the bound
  // useCarousel hook (no projection prop is passed by the render callback).
  const loading = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(loading, /loading/)
  assert.match(loading, /refresh/)

  // After the load: empty-state accounts, add/import controls and the knobs
  // readout — the path that crashed on bridge.store.get().
  face.ensureInfo()
  await sleep(20)
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /noAccounts/)
  assert.match(text, /addAccount/)
  assert.match(text, /importTitle/)
  assert.match(text, /importPreview/)
  assert.match(text, /knobsTitle/)
  assert.match(text, /TTL 60000ms/)
  assert.match(text, /failuresLabel 3/)
})

test('the data path renders account cards, usage bars and controls from a full projection', async () => {
  const { face, injections } = await setup()
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  // The RemoteResult envelope must have been unwrapped: the store carries
  // the bare payloads, not the {ok, value} wrapper.
  const view = projectionOf(face)
  assert.equal(view.bridge.status.order.join(','), 'workacct,homeacct')
  assert.equal(view.bridge.usage.accounts.workacct.length, 2)
  assert.equal(view.bridge.usage.accounts.homeacct, null)
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /title/)
  assert.match(text, /description/)
  assert.match(text, /Work/)             // named account card
  assert.match(text, /Home/)
  assert.match(text, /activeAccount/)    // active marker on workacct
  assert.match(text, /plus/)             // plan badge of the plus account
  assert.match(text, /expires \d{4}-\d{2}-\d{2}/) // expiry instant readout
  assert.match(text, /relogin/)          // credentialled account CTA
  assert.match(text, /usage5h/)
  assert.match(text, /usage7d/)
  assert.match(text, /usageRemaining 58%/) // 42.5 used → 57.5 remaining, rounded value text
  assert.match(text, /usageRemaining 90%/) // second window bar: 10 used → 90 remaining
  // the collapsed cap summary — workacct caps (stored used 80/90) read
  // as entered remaining numbers, homeacct nulls as the plan-default label,
  // all behind the edit control that expands the input cells.
  assert.match(text, /5h: 20%/)          // stored used 80 → remaining 20
  assert.match(text, /7d: 10%/)          // stored used 90 → remaining 10
  assert.match(text, /5h: thresholdDefault/) // null cap → plan-default chip
  assert.match(text, /7d: thresholdDefault/)
  assert.match(text, /editCaps/)         // the edit control of both cards
  assert.match(text, /usageUnavailable/) // homeacct has no usage entries
  assert.match(text, /addAccount/)       // add control
  assert.match(text, /importTitle/)      // import block
  assert.match(text, /knobsTitle/)       // knobs readout
})

test('a partially-null projection still renders every guard branch', async () => {
  const { face, injections } = await setup({
    service: {
      // Degraded Host: metadata map missing for the ordered slug, usage off.
      status: cannedStatus({ order: ['solo'], accounts: {}, activeId: null, exhausted: { resumeAt: null }, degraded: true }),
      usage: { available: false },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /title/)
  assert.match(text, /degraded/)          // degraded warning strip
  assert.match(text, /exhaustedHint/)     // exhausted warning without a resume date
  assert.match(text, /solo/)              // fallback account meta named by the slug
  assert.ok(!text.includes('noAccounts')) // ordered slug present → cards branch, not empty state
  assert.match(text, /usageUnavailable/)  // usage off → muted bars
  assert.match(text, /addAccount/)        // controls and knobs still render
  assert.match(text, /importTitle/)
  assert.match(text, /knobsTitle/)
})

test('a failed Remote envelope surfaces its diagnostic through the error branch', async () => {
  const { face, injections } = await setup({
    service: { status: { ok: false, error: { code: 'TEST-FAIL', message: 'host refused the read' } } },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const view = projectionOf(face)
  assert.equal(view.bridge.status, null) // the failed status left no ready block
  assert.match(view.bridge.error, /host refused the read/)
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /errorPrefix/)
  assert.match(text, /host refused the read/)
  assert.match(text, /refresh/)          // the retry control stays available
})

test('an action error renders as a visible line in the section', async () => {
  const { face, injections } = await setup()
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  // A locally-refused threshold draft must be visible, not store-only.
  face.editThreshold('workacct', '5h', '0')
  await face.commitThresholds('workacct')
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /threshold for "5h" must be an integer from 1 to 100, or empty/)
})

test('a successful follow-up action clears the rendered error', async () => {
  const { face, injections } = await setup()
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  face.editThreshold('workacct', '5h', '101')
  await face.commitThresholds('workacct')
  let text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /must be an integer from 1 to 100/)
  // A successful import preview clears the stale error and shows its panel.
  await face.previewImport('~/.codex/auth.json')
  await sleep(10)
  text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.ok(!text.includes('must be an integer from 1 to 100'))
  assert.match(text, /acct-test/) // preview panel rendered
})

test('the injected face provides the carousel store as a renderer hook', async () => {
  const { face } = await setup()
  // hooks.carousel is the snapshot store; the renderer binds it to the
  // useCarousel subscription prop — no plain useCarousel function remains.
  assert.equal(face.useCarousel, undefined)
  assert.equal(typeof face.hooks.carousel.getSnapshot, 'function')
  assert.equal(typeof face.hooks.carousel.subscribe, 'function')
  assert.equal(typeof face.hooks.carousel.update, 'function')
  assert.equal(typeof face.hooks.carousel.set, 'function')
})

test('the section re-renders reactively when the store publishes', async () => {
  const { face, injections } = await setup()
  const section = injections.find(entry => entry.slot === 'settings.section')
  const renderProps = sectionRenderProps(face)
  // Cold start: the loading branch renders through the bound hook.
  let text = collectText(section.desc.render(renderProps)).join(' ')
  assert.match(text, /loading/)
  assert.match(text, /refresh/)
  // The same render props after ensure(): the data branch appears because
  // the component reads the live snapshot via useCarousel — the render
  // callback passes no projection prop of its own.
  face.ensureInfo()
  await sleep(20)
  text = collectText(section.desc.render(renderProps)).join(' ')
  assert.match(text, /Work/)
  assert.match(text, /addAccount/)
  // A publish from an action re-renders through the same hook: the preview
  // panel appears once previewImport resolves.
  await face.previewImport('~/.codex/auth.json')
  await sleep(10)
  text = collectText(section.desc.render(renderProps)).join(' ')
  assert.match(text, /acct-test/)
  assert.match(text, /importApply/)
})

test('action errors and running attempts re-render through the subscription', async (t) => {
  const { face, injections, disposeAll } = await setup()
  const section = injections.find(entry => entry.slot === 'settings.section')
  const renderProps = sectionRenderProps(face)
  face.ensureInfo()
  await sleep(20)
  // reportActionError: the alert line is visible on the next render.
  face.editThreshold('workacct', '5h', '0')
  await face.commitThresholds('workacct')
  let text = collectText(section.desc.render(renderProps)).join(' ')
  assert.match(text, /must be an integer from 1 to 100/)
  // A running attempt publishes through the same hook: the attempt panel
  // replaces the sign-in CTA, and the cleared error line is gone.
  await face.beginLogin('homeacct')
  await sleep(20)
  text = collectText(section.desc.render(renderProps)).join(' ')
  assert.match(text, /signInSection/)
  assert.ok(!text.includes('must be an integer from 1 to 100'))
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

test('time fields render from millisecond Host payloads', async () => {
  const { face, injections } = await setup({
    service: {
      status: cannedStatus({
        // expires in epoch ms (Host contract): 2030-01-01 noon UTC; the
        // exhausted resumeAt lands five hours out.
        accounts: {
          workacct: { name: 'Work', plan: null, thresholds: null, expires: 1893499200000, hasCredential: true },
          // Null expiry on a credentialled account → the expiresNever branch.
          homeacct: { name: 'Home', plan: null, thresholds: null, expires: null, hasCredential: true },
        },
        exhausted: { resumeAt: Date.now() + 5 * 3600 * 1000 },
      }),
      usage: {
        available: true,
        accounts: {
          // Countdowns in ms: ~5h out renders hours, ~45m out renders minutes.
          workacct: [
            { window: '5h', used: 42.5, resetAt: Date.now() + 5 * 3600 * 1000 },
            { window: '7d', used: 10, resetAt: null },
          ],
          homeacct: [
            { window: '5h', used: 3, resetAt: Date.now() + 45 * 60 * 1000 },
            { window: '7d', used: 87, resetAt: null },
          ],
        },
        degraded: false,
      },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  // Credential expiry: ms → correct calendar date (was ~year 58933 with ×1000).
  assert.match(text, /expires 2030-01-01/)
  assert.match(text, /expiresNever/) // the null-expiry account still renders
  // The exhausted resumeAt in ms formats as a real instant.
  assert.match(text, /resumeAt 20\d\d-\d{2}-\d{2}/)
  // Reset countdowns in sane units: hours for ~5h, minutes for ~45m.
  assert.match(text, /resetIn (4h 59m|5h)/)
  assert.match(text, /resetIn (44m 59s|45m)/)
  // The preview panel formats its ms expires the same way.
  await face.previewImport('~/.codex/auth.json')
  await sleep(10)
  const previewText = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(previewText, /importExpires: 2030-01-01/)
})

test('usage bars render remaining percent with mapped marks and composite countdowns', async () => {
  const { face, injections } = await setup({
    service: {
      status: cannedStatus({
        order: ['alpha', 'beta'],
        activeId: 'alpha',
        accounts: {
          // Stored thresholds are used-% (caps entered as remaining convert
          // via 100 − entered): alpha caps its 5h window at stored 80, beta
          // at stored 60 for 7d; the other cells default.
          alpha: { name: 'Alpha', plan: null, thresholds: { '5h': 80, '7d': null }, expires: null, hasCredential: true },
          beta: { name: 'Beta', plan: null, thresholds: { '5h': null, '7d': 60 }, expires: null, hasCredential: true },
        },
      }),
      usage: {
        available: true,
        accounts: {
          // used → remaining: alpha 87→13 (hot vs the 80 mark), 12→88;
          // beta 30→70, 95→5 (hot vs the 60 mark). Countdowns pin the
          // composite format: 90h → "3d 18h", 51m → "51m", 20s → "<1m".
          alpha: [
            { window: '5h', used: 87, resetAt: Date.now() + 90 * 3600 * 1000 },
            { window: '7d', used: 12, resetAt: null },
          ],
          beta: [
            { window: '5h', used: 30, resetAt: Date.now() + 51 * 60 * 1000 },
            { window: '7d', used: 95, resetAt: Date.now() + 20 * 1000 },
          ],
        },
        degraded: false,
      },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const rendered = section.desc.render(sectionRenderProps(face))
  const text = collectText(rendered).join(' ')
  // Value text carries the remaining percent plus the composite countdown
  // (the test locale bind renders dictionary keys verbatim).
  assert.match(text, /usageRemaining 13% · resetIn 3d 18h/)
  assert.match(text, /usageRemaining 88%/)                // no threshold, no countdown
  assert.match(text, /usageRemaining 70% · resetIn 51m/)
  assert.match(text, /usageRemaining 5% · resetIn <1m/)   // sub-minute gap
  // Bar fills: width = remaining percent; hot when used >= threshold
  // (remaining <= 100 − threshold): alpha 13 <= 20 and beta 5 <= 40 are hot.
  const fills = collectNodes(rendered, (node) =>
    node.type === 'div' && String(node.props.className ?? '').split(' ').includes('ccc-bar-fill'))
  assert.deepEqual(fills.map(fill => fill.props.style.width), ['13%', '88%', '70%', '5%'])
  assert.equal(fills.filter(fill => fill.props.className.includes('ccc-bar-hot')).length, 2)
  // Threshold marks place stored used-% on the remaining axis:
  // left = 100 − stored used (= the entered remaining cap).
  const marks = collectNodes(rendered, (node) =>
    node.type === 'span' && node.props.className === 'ccc-bar-mark')
  assert.deepEqual(marks.map(mark => mark.props.style.left), ['20%', '40%'])
  // cap-zone bands: width = 100 − stored used (= the entered remaining
  // cap) from the track's left edge; the null-threshold windows (alpha 7d,
  // beta 5h) render no band and no mark.
  const capzones = collectNodes(rendered, (node) =>
    node.type === 'div' && String(node.props.className ?? '').split(' ').includes('ccc-bar-capzone'))
  assert.deepEqual(capzones.map(zone => zone.props.style.width), ['20%', '40%'])
})

test('account cards render a short id chip from the status accountId', async () => {
  const { face, injections } = await setup({
    service: {
      status: cannedStatus({
        accounts: {
          // workacct carries an identifier → the chip shows its first 8 chars;
          // homeacct (no credential yet) exposes null → no chip on that card.
          workacct: { name: 'Work', plan: 'plus', thresholds: null, expires: null, hasCredential: true, accountId: 'fedcba9876543210' },
          homeacct: { name: 'Home', plan: null, thresholds: null, expires: null, hasCredential: false, accountId: null },
        },
      }),
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const rendered = section.desc.render(sectionRenderProps(face))
  const chips = collectNodes(rendered, (node) =>
    node.type === 'span' && String(node.props.className ?? '').split(' ').includes('ccc-id-chip'))
  // Exactly one chip: only the credentialled account carries an accountId.
  assert.equal(chips.length, 1)
  assert.deepEqual(collectText(chips[0]).join(''), 'id fedcba98')
  // The full identifier rides in the title attribute for exact matching.
  assert.equal(chips[0].props.title, 'fedcba9876543210')
})

test('section styles inject once per document and cover the layout vocabulary', async () => {
  const { descriptor, ctx, document } = await setup()
  const styleTags = () => document.appended.filter((element) => element.id === 'ccc-styles')
  // One <style> per document, carrying the whole ccc-* vocabulary.
  assert.equal(styleTags().length, 1)
  const [style] = styleTags()
  for (const selector of ['.ccc-page', '.ccc-card-head', '.ccc-badge-active', '.ccc-badge-plan',
    '.ccc-card-actions', '.ccc-usage-row', '.ccc-bar-track', '.ccc-bar-fill', '.ccc-bar-hot',
    '.ccc-bar-mark', '.ccc-bar-capzone', '.ccc-threshold-cell', '.ccc-cap-chip', '.ccc-id-chip',
    '.ccc-input', '.ccc-error', '.ccc-warning', '.ccc-card-skeleton']) {
    assert.ok(style.textContent.includes(selector), `missing selector ${selector}`)
  }
  // A re-mount re-applies over the same document: the id guard must not
  // duplicate the tag.
  await descriptor.apply(ctx)
  assert.equal(styleTags().length, 1)
})

test('first paint is non-blocking — shell and cards render before usage resolves', async () => {
  let releaseUsage
  const usageGate = new Promise((resolve) => { releaseUsage = resolve })
  const { face, injections } = await setup({
    service: {
      // Status answers immediately; getUsage stays pending until the gate opens.
      usageImpl: async () => { await usageGate; return envelope(cannedUsage()) },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')

  // Before bridge bootstrap: the full shell with skeleton cards, not a bare
  // loading page — title, description, Refresh usage and the add/import
  // blocks all render from local state alone.
  const initial = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(initial, /title/)
  assert.match(initial, /description/)
  assert.match(initial, /refreshUsage/)
  assert.match(initial, /loading/)      // skeleton placeholder text
  assert.match(initial, /addAccount/)
  assert.match(initial, /importTitle/)

  // Status landed, usage still pending: real cards with muted usage rows.
  face.ensureInfo()
  await sleep(20)
  const view = projectionOf(face)
  assert.ok(view.bridge.status !== null, 'status published while usage pending')
  assert.equal(view.bridge.usage, null, 'usage has not resolved yet')
  let rendered = section.desc.render(sectionRenderProps(face))
  let text = collectText(rendered).join(' ')
  assert.match(text, /Work/)
  assert.match(text, /Home/)
  assert.match(text, /activeAccount/)
  assert.match(text, /usage5h/)
  assert.match(text, /usage7d/)
  assert.ok(!text.includes('usageRemaining'), 'no bar values before usage lands')
  // Every window of every account degrades to a muted placeholder on an
  // empty track (2 accounts × 2 windows).
  const placeholders = collectNodes(rendered, (node) =>
    node.type === 'span' && String(node.props.className ?? '').split(' ').includes('ccc-usage-muted') &&
    Array.isArray(node.children) && node.children[0] === 'usageUnavailable')
  assert.equal(placeholders.length, 4)
  const emptyTracks = collectNodes(rendered, (node) =>
    node.type === 'div' && String(node.props.className ?? '').split(' ').includes('ccc-bar-track-empty'))
  assert.equal(emptyTracks.length, 4)

  // When the gate opens, the same subscription fills the bars in reactively.
  releaseUsage()
  await sleep(20)
  rendered = section.desc.render(sectionRenderProps(face))
  text = collectText(rendered).join(' ')
  assert.match(text, /usageRemaining 58%/)   // 42.5 used → 57.5 remaining, rounded
  const fills = collectNodes(rendered, (node) =>
    node.type === 'div' && String(node.props.className ?? '').split(' ').includes('ccc-bar-fill'))
  assert.equal(fills.length, 2)              // workacct windows only; homeacct stays muted
})

// ---------------------------------------------------------------------------
// apply self-diagnostics and resilient style injection
// ---------------------------------------------------------------------------

test('a successful apply logs exactly one info line and no error', async () => {
  const descriptor = await loadClientModule()
  const { ctx } = makeClientCtx(makeService().service)
  const infos = []
  const realConsole = globalThis.console
  globalThis.window = {}
  globalThis.console = Object.assign(Object.create(realConsole), { info: (...args) => infos.push(args) })
  try {
    await descriptor.apply(ctx)
  } finally {
    globalThis.console = realConsole
    delete globalThis.window
  }
  assert.deepEqual(infos.map(args => args[0]), ['[chatgpt-codex-rotation] applied'])
})

test('apply success carries the ok marker on the (fake) window', async () => {
  const descriptor = await loadClientModule()
  const { ctx } = makeClientCtx(makeService().service)
  const fakeWindow = {}
  globalThis.window = fakeWindow
  const realConsole = globalThis.console
  globalThis.console = Object.assign(Object.create(realConsole), { info: () => {} })
  try {
    await descriptor.apply(ctx)
  } finally {
    globalThis.console = realConsole
    delete globalThis.window
  }
  assert.equal(fakeWindow.__CCC_APPLIED__.ok, true)
  assert.equal(typeof fakeWindow.__CCC_APPLIED__.at, 'number')
})

test('an apply throw is captured in the marker and logged once, never rethrown', async () => {
  const descriptor = await loadClientModule()
  const { ctx } = makeClientCtx(makeService().service)
  // A context that dies mid-apply: the slot injection explodes.
  ctx.slots.inject = () => { throw new Error('slot injection exploded') }
  const errors = []
  const realConsole = globalThis.console
  const fakeWindow = {}
  globalThis.window = fakeWindow
  globalThis.console = Object.assign(Object.create(realConsole), { error: (...args) => errors.push(args) })
  try {
    await descriptor.apply(ctx) // must NOT throw out to the loader
  } finally {
    globalThis.console = realConsole
    delete globalThis.window
  }
  assert.equal(errors.length, 1)
  assert.equal(errors[0][0], '[chatgpt-codex-rotation] apply failed:')
  assert.ok(errors[0][1] instanceof Error)
  // The failure marker was set on the (fake) window before cleanup.
  assert.equal(fakeWindow.__CCC_APPLIED__.ok, false)
})

test('an apply throw marks the failure with its message for a probe', async () => {
  const descriptor = await loadClientModule()
  const { ctx } = makeClientCtx(makeService().service)
  ctx.effect = () => { throw new Error('effect refused') }
  const fakeWindow = {}
  globalThis.window = fakeWindow
  const realConsole = globalThis.console
  globalThis.console = Object.assign(Object.create(realConsole), { error: () => {}, info: () => {} })
  try {
    await descriptor.apply(ctx)
  } finally {
    globalThis.console = realConsole
    delete globalThis.window
  }
  assert.equal(fakeWindow.__CCC_APPLIED__.ok, false)
  assert.equal(fakeWindow.__CCC_APPLIED__.error, 'effect refused')
})

test('a non-document ctx.document falls back to the global document', async () => {
  const descriptor = await loadClientModule()
  const { ctx } = makeClientCtx(makeService().service)
  ctx.document = { notA: 'document' } // fails the document-like check
  const globalDoc = createFakeDocument()
  globalThis.document = globalDoc
  try {
    await descriptor.apply(ctx)
  } finally {
    delete globalThis.document
  }
  assert.equal(globalDoc.appended.filter((element) => element.id === 'ccc-styles').length, 1)
})

test('the section mount effect re-checks the stylesheet idempotently', async (t) => {
  legacyEffects.length = 0
  const { face, injections, document, disposeAll } = await setup()
  t.after(() => disposeAll())
  const section = injections.find(entry => entry.slot === 'settings.section')
  // Expand the section component so its mount effect is recorded (the legacy
  // hooks double never runs components on its own).
  const element = section.desc.render(sectionRenderProps(face))
  const mounted = element.type(element.props)
  assert.ok(mounted, 'section renders its page')
  assert.ok(legacyEffects.length >= 1, 'mount effect recorded (bridge + style re-check)')
  // Run the recorded effects: ensureInfo + ensureSectionStyles(appliedDocument).
  for (const effect of legacyEffects) effect()
  await sleep(20)
  // The id guard holds through the mount-time re-check: still exactly one
  // stylesheet carrying the vocabulary.
  const styleTags = document.appended.filter((element) => element.id === 'ccc-styles')
  assert.equal(styleTags.length, 1)
  assert.ok(styleTags[0].textContent.includes('.ccc-bar-track'))
})

// ---------------------------------------------------------------------------
// proxy-safe ctx.document access with global-document fallback
// ---------------------------------------------------------------------------

test('a proxy-like ctx whose document getter throws still injects via the global-document fallback', async () => {
  const descriptor = await loadClientModule()
  const { ctx } = makeClientCtx(makeService().service)
  // The real DSH client ctx is a proxy exposing only injected properties:
  // an undeclared `document` access throws instead of reading undefined.
  delete ctx.document
  Object.defineProperty(ctx, 'document', {
    enumerable: true,
    get() { throw new Error('cannot get property "document" without inject') },
  })
  const globalDoc = createFakeDocument()
  globalThis.document = globalDoc
  const fakeWindow = {}
  globalThis.window = fakeWindow
  const errors = []
  const realConsole = globalThis.console
  globalThis.console = Object.assign(Object.create(realConsole), { info: () => {}, error: (...args) => errors.push(args) })
  try {
    await descriptor.apply(ctx) // must NOT throw despite the throwing getter
  } finally {
    globalThis.console = realConsole
    delete globalThis.window
    delete globalThis.document
  }
  // Exactly one style tag, injected through the global fallback; apply ran
  // to completion (ok marker, no error line).
  assert.equal(globalDoc.appended.filter((element) => element.id === 'ccc-styles').length, 1)
  assert.equal(errors.length, 0)
  assert.equal(fakeWindow.__CCC_APPLIED__.ok, true)
})

test('a document-like ctx.document is preferred over the global document', async () => {
  const descriptor = await loadClientModule()
  const { ctx, document } = makeClientCtx(makeService().service)
  // ctx.document stays the fake (document-like); hand apply a DIFFERENT
  // global doc to prove the preference — the passed document wins.
  const globalDoc = createFakeDocument()
  globalThis.document = globalDoc
  globalThis.window = {}
  const realConsole = globalThis.console
  globalThis.console = Object.assign(Object.create(realConsole), { info: () => {} })
  try {
    await descriptor.apply(ctx)
  } finally {
    globalThis.console = realConsole
    delete globalThis.window
    delete globalThis.document
  }
  assert.equal(document.appended.filter((element) => element.id === 'ccc-styles').length, 1)
  assert.equal(globalDoc.appended.length, 0, 'global doc untouched when ctx carries its own')
})

test('with no usable document anywhere apply skips injection but still registers everything', async () => {
  const descriptor = await loadClientModule()
  const { ctx, injections } = makeClientCtx(makeService().service)
  delete ctx.document // no context document at all…
  assert.equal(typeof globalThis.document, 'undefined', '…and no global document in this test')
  const fakeWindow = {}
  globalThis.window = fakeWindow
  const infos = []
  const errors = []
  const realConsole = globalThis.console
  globalThis.console = Object.assign(Object.create(realConsole), {
    info: (...args) => infos.push(args),
    error: (...args) => errors.push(args),
  })
  try {
    await descriptor.apply(ctx) // must not throw with no document anywhere
  } finally {
    globalThis.console = realConsole
    delete globalThis.window
  }
  // Injection silently skipped, but the full registration surface survived.
  assert.equal(errors.length, 0)
  assert.deepEqual(infos.map(args => args[0]), ['[chatgpt-codex-rotation] applied'])
  const section = injections.find(entry => entry.slot === 'settings.section')
  const icon = injections.find(entry => entry.slot === 'settings.section.icon')
  assert.ok(section && icon, 'both slot injections registered')
  assert.equal(section.desc.id, PLUGIN_NS)
  assert.equal(icon.desc.id, PLUGIN_NS)
  assert.equal(fakeWindow.__CCC_APPLIED__.ok, true)
})

// ---------------------------------------------------------------------------
// bridge controller: mount, shaping, refresh
// ---------------------------------------------------------------------------

test('ensureInfo mounts the namespace with one direct descriptor per method', async () => {
  const { face, mounts } = await setup()
  face.ensureInfo()
  await sleep(20)
  assert.equal(mounts.length, 1)
  assert.equal(mounts[0].package, BUNDLE_NAME)
  assert.equal(mounts[0].descriptors.length, 12)
  for (const d of mounts[0].descriptors) {
    assert.equal(d.service, NS)
    assert.equal(d.invocation.kind, 'direct')
    assert.equal(d.result.mode, 'src-json')
  }
})

test('every bridge method declares a strict options codec matching its payload contract', async () => {
  const methods = ['status', 'getUsage', 'beginAccountLogin', 'getAccountLoginState',
    'answerAccountLoginPrompt', 'cancelAccountLogin', 'removeAccount', 'renameAccount',
    'reorderAccounts', 'setThresholds', 'previewCodexImport', 'importCodexAuth']
  // Expected options-bag projections: the @param contracts of the bridge
  // handlers (createCarouselBridge); open bags, optional fields unrequired.
  const expected = {
    status: { type: 'object', properties: {} },
    getUsage: { type: 'object', properties: { forceRefresh: { type: 'boolean' } } },
    beginAccountLogin: { type: 'object', properties: { slug: { type: 'string' } } },
    getAccountLoginState: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
    answerAccountLoginPrompt: { type: 'object', properties: { slug: { type: 'string' }, value: { type: 'string' } }, required: ['slug', 'value'] },
    cancelAccountLogin: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
    removeAccount: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
    renameAccount: { type: 'object', properties: { slug: { type: 'string' }, name: { type: 'string' } }, required: ['slug', 'name'] },
    reorderAccounts: { type: 'object', properties: { order: { type: 'array', items: { type: 'string' } } }, required: ['order'] },
    setThresholds: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        thresholds: {
          type: 'object',
          properties: { '5h': { type: ['number', 'null'] }, '7d': { type: ['number', 'null'] } },
        },
      },
      required: ['slug', 'thresholds'],
    },
    previewCodexImport: { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'] },
    importCodexAuth: {
      type: 'object',
      properties: { filePath: { type: 'string' }, name: { type: 'string' }, confirm: { type: 'boolean' } },
      required: ['filePath', 'name', 'confirm'],
    },
  }
  const { face, mounts } = await setup()
  face.ensureInfo()
  await sleep(20)
  assert.equal(mounts.length, 1)
  assert.deepEqual(mounts[0].descriptors.map(d => d.method), methods)
  for (const d of mounts[0].descriptors) {
    // The gateway's input validation requires a strict codec per field; the
    // mounting crash was the missing mode: "strict" on the options param.
    assert.equal(d.parameters.length, 1, `${d.method} parameter count`)
    const [parameter] = d.parameters
    assert.equal(parameter.name, 'options')
    assert.equal(parameter.wire, 'options')
    assert.equal(parameter.source, 'json')
    assert.equal(parameter.codec.mode, 'strict', `${d.method} codec mode`)
    assert.equal(parameter.codec.typeSymbol, `${BUNDLE_NAME}/${NS}/${d.method}/options`)
    // The client passes the bag opaquely; the Host decodes, so the factory
    // documents that by throwing instead of pretending to decode.
    assert.throws(() => parameter.codec.create(), /decoded by the Host/)
    assert.deepEqual(parameter.codec.jsonSchema, expected[d.method], `${d.method} jsonSchema`)
  }
})

test('the projection shapes status, usage and the runtime flags', async () => {
  const { face } = await setup()
  face.ensureInfo()
  await sleep(20)
  const view = projectionOf(face)
  assert.equal(view.bridge.status.order.length, 2)
  assert.deepEqual(view.bridge.status.accounts.workacct.thresholds, { '5h': 80, '7d': 90 })
  assert.equal(view.bridge.degraded, false)
  assert.equal(view.bridge.usage.accounts.homeacct, null)
  assert.deepEqual(view.bridge.usage.accounts.workacct[0].window, '5h')
})

test('refreshInfo forces the Host usage cache clear', async () => {
  const { face, calls } = await setup()
  face.ensureInfo()
  await sleep(20)
  face.refreshInfo()
  await sleep(20)
  assert.ok(calls.some(([method, options]) => method === 'getUsage' && options.forceRefresh === true))
})

// ---------------------------------------------------------------------------
// management actions
// ---------------------------------------------------------------------------

test('move swaps the order through reorderAccounts', async () => {
  const { face, calls } = await setup()
  face.ensureInfo()
  await sleep(20)
  face.move('workacct', 1)
  await sleep(20)
  const reorder = calls.find(([method]) => method === 'reorderAccounts')
  assert.deepEqual(reorder[1].order, ['homeacct', 'workacct'])
})

test('remove and rename route to their Host methods', async () => {
  const { face, calls } = await setup()
  face.ensureInfo()
  await sleep(20)
  face.remove('homeacct')
  face.rename('homeacct', 'Domashniy')
  await sleep(20)
  assert.ok(calls.some(([method, options]) => method === 'removeAccount' && options.slug === 'homeacct'))
  assert.ok(calls.some(([method, options]) => method === 'renameAccount' && options.slug === 'homeacct' && options.name === 'Domashniy'))
})

test('threshold drafts validate locally: 0 and 101 never reach the Host', async () => {
  const { face, calls } = await setup()
  face.ensureInfo()
  await sleep(20)
  face.editThreshold('workacct', '5h', '0')
  await face.commitThresholds('workacct')
  assert.ok(!calls.some(([method]) => method === 'setThresholds'))
  let view = projectionOf(face)
  assert.match(view.actionError, /1 to 100/)

  face.editThreshold('workacct', '5h', '85')
  const committed = await face.commitThresholds('workacct')
  assert.equal(committed, true)
  const sent = calls.find(([method]) => method === 'setThresholds')
  // Entered as remaining 85 → stored used-% 100 − 85 = 15.
  assert.deepEqual(sent[1], { slug: 'workacct', thresholds: { '5h': 15 } })
  view = projectionOf(face)
  assert.equal(view.thresholdDrafts['workacct/5h'], undefined)
})

test('remaining-% cap drafts commit as used-% storage (100 − entered)', async () => {
  const { face, calls } = await setup()
  face.ensureInfo()
  await sleep(20)
  // (a) both cells at remaining 20 → stored used 80/80.
  face.editThreshold('workacct', '5h', '20')
  face.editThreshold('workacct', '7d', '20')
  assert.equal(await face.commitThresholds('workacct'), true)
  let sent = calls.filter(([method]) => method === 'setThresholds')
  assert.deepEqual(sent[0][1], { slug: 'workacct', thresholds: { '5h': 80, '7d': 80 } })
  // (b) entering remaining 1 commits stored used 99.
  face.editThreshold('workacct', '5h', '1')
  assert.equal(await face.commitThresholds('workacct'), true)
  sent = calls.filter(([method]) => method === 'setThresholds')
  assert.deepEqual(sent[1][1], { slug: 'workacct', thresholds: { '5h': 99 } })
})

test('an empty threshold draft clears that window back to the plan default', async () => {
  const { face, calls } = await setup()
  face.ensureInfo()
  await sleep(20)
  face.editThreshold('workacct', '5h', '')
  const committed = await face.commitThresholds('workacct')
  assert.equal(committed, true)
  const sent = calls.find(([method]) => method === 'setThresholds')
  assert.deepEqual(sent[1], { slug: 'workacct', thresholds: { '5h': null } })
})

test('no drafted window commits nothing at all', async () => {
  const { face, calls } = await setup()
  face.ensureInfo()
  await sleep(20)
  const committed = await face.commitThresholds('workacct')
  assert.equal(committed, false)
  assert.ok(!calls.some(([method]) => method === 'setThresholds'))
})

// ---------------------------------------------------------------------------
// threshold edit mode + persistent cap visibility
// (The legacy hooks double keeps one-shot expansion — state setters never
// re-render — so the expand/collapse flow is verified through the staged
// drafts its handlers produce plus the default rendered summary.)
// ---------------------------------------------------------------------------

test('collapsed summary shows remaining-% cap chips and the edit control in both locales', async () => {
  const { face, injections, dictionaries } = await setup()
  // The new edit-control key exists with content in BOTH locales (the global
  // parity test above already covers the full key sets).
  const [, dicts] = dictionaries[0]
  assert.ok(typeof dicts.en.editCaps === 'string' && dicts.en.editCaps !== '', 'en.editCaps')
  assert.ok(typeof dicts.ru.editCaps === 'string' && dicts.ru.editCaps !== '', 'ru.editCaps')

  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const rendered = section.desc.render(sectionRenderProps(face))
  const text = collectText(rendered).join(' ')
  // workacct caps (stored used 80/90) read as the entered remaining numbers...
  assert.match(text, /5h: 20%/)
  assert.match(text, /7d: 10%/)
  //...homeacct null caps read as the plan-default label.
  assert.match(text, /5h: thresholdDefault/)
  assert.match(text, /7d: thresholdDefault/)
  // One edit control per card; the input cells stay collapsed away until it
  // is activated (no narrow threshold inputs in the default render).
  const editButtons = collectNodes(rendered,
    (node) => node.type === PRIMITIVE_MOCKS.Button && node.children[0] === 'editCaps')
  assert.equal(editButtons.length, 2)
  const narrowInputs = collectNodes(rendered, (node) =>
    node.type === 'input' && String(node.props.className ?? '').includes('ccc-input-narrow'))
  assert.equal(narrowInputs.length, 0)
})

test('opening edit stages pre-filled drafts (100 − stored used) and Save commits them as used-%', async () => {
  const { face, calls, injections } = await setup()
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  // Activate the edit control of the first card (workacct, stored used
  // 80/90): its onClick seeds one draft per window as the entered remaining
  // number — "20" and "10" — which is what the expanded inputs read.
  const rendered = section.desc.render(sectionRenderProps(face))
  const editButton = collectNodes(rendered,
    (node) => node.type === PRIMITIVE_MOCKS.Button && node.children[0] === 'editCaps')[0]
  editButton.props.onClick()
  let view = projectionOf(face)
  assert.equal(view.thresholdDrafts['workacct/5h'], '20')
  assert.equal(view.thresholdDrafts['workacct/7d'], '10')
  // The operator tweaks the 7d draft, then Save runs the existing commit
  // path: entered remaining converts to stored used-% (100 − entered)...
  face.editThreshold('workacct', '7d', '40')
  assert.equal(await face.commitThresholds('workacct'), true)
  const sent = calls.find(([method]) => method === 'setThresholds')
  assert.deepEqual(sent[1], { slug: 'workacct', thresholds: { '5h': 80, '7d': 60 } })
  //...and the successful mutate clears the staged drafts (the state the
  // collapse returns the row to).
  view = projectionOf(face)
  assert.equal(view.thresholdDrafts['workacct/5h'], undefined)
  assert.equal(view.thresholdDrafts['workacct/7d'], undefined)
})

test('cancel discards the staged drafts with no remote call', async () => {
  const { face, calls, injections } = await setup()
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  // Open the edit mode through the rendered control (stages "20"/"10"), then
  // run the Cancel wiring: clearThresholdDrafts drops both draft keys and
  // nothing reaches the Host.
  const rendered = section.desc.render(sectionRenderProps(face))
  const editButton = collectNodes(rendered,
    (node) => node.type === PRIMITIVE_MOCKS.Button && node.children[0] === 'editCaps')[0]
  editButton.props.onClick()
  face.clearThresholdDrafts('workacct')
  const view = projectionOf(face)
  assert.equal(view.thresholdDrafts['workacct/5h'], undefined)
  assert.equal(view.thresholdDrafts['workacct/7d'], undefined)
  assert.ok(!calls.some(([method]) => method === 'setThresholds'))
})

test('cap zone band spans left edge to the cap position, absent for null thresholds', async () => {
  const { face, injections } = await setup({
    service: {
      status: cannedStatus({
        order: ['capacct', 'plainacct'],
        activeId: null,
        accounts: {
          // Stored used-% caps: 75 → band 25%, 40 → band 60% (the entered
          // remaining numbers); plainacct carries no caps at all.
          capacct: { name: 'Cap', plan: null, thresholds: { '5h': 75, '7d': 40 }, expires: null, hasCredential: true },
          plainacct: { name: 'Plain', plan: null, thresholds: null, expires: null, hasCredential: true },
        },
      }),
      usage: {
        available: true,
        accounts: {
          capacct: [
            { window: '5h', used: 10, resetAt: null },
            { window: '7d', used: 20, resetAt: null },
          ],
          plainacct: [
            { window: '5h', used: 30, resetAt: null },
            { window: '7d', used: 40, resetAt: null },
          ],
        },
        degraded: false,
      },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const rendered = section.desc.render(sectionRenderProps(face))
  // Both capped windows render a band whose width = 100 − stored used (the
  // entered remaining cap); the uncapped account's bars render none.
  const capzones = collectNodes(rendered, (node) =>
    node.type === 'div' && String(node.props.className ?? '').split(' ').includes('ccc-bar-capzone'))
  assert.deepEqual(capzones.map(zone => zone.props.style.width), ['25%', '60%'])
  // The thin mark still rides at the band's right edge (left = 100 − used).
  const marks = collectNodes(rendered, (node) =>
    node.type === 'span' && node.props.className === 'ccc-bar-mark')
  assert.deepEqual(marks.map(mark => mark.props.style.left), ['25%', '60%'])
  // stacking: inside each capped track the band paints ABOVE the opaque
  // fill (fill first in DOM, then band, then mark topmost), so the cap zone
  // reads as a persistent second layer at any remaining percent.
  const cappedTracks = collectNodes(rendered, (node) =>
    node.type === 'div' && String(node.props.className ?? '').split(' ').includes('ccc-bar-track'))
    .filter(track => track.children.some(child => child !== null && typeof child === 'object'
      && String(child.props?.className ?? '').split(' ').includes('ccc-bar-capzone')))
  assert.equal(cappedTracks.length, 2)
  for (const track of cappedTracks) {
    assert.deepEqual(
      track.children
        .filter(child => child !== null && typeof child === 'object')
        .map(child => String(child.props.className).split(' ')[0]),
      ['ccc-bar-fill', 'ccc-bar-capzone', 'ccc-bar-mark'],
    )
  }
})

test('cap zone band stays visible at high remaining — present inside track with fill and mark', async () => {
  const { face, injections } = await setup({
    service: {
      status: cannedStatus({
        order: ['nearcap'],
        activeId: null,
        accounts: {
          // Stored used-% cap 80 → band width 20% (entered remaining 20)
          // while the live window sits at remaining 99.
          nearcap: { name: 'Near', plan: null, thresholds: { '5h': 80 }, expires: null, hasCredential: true },
        },
      }),
      usage: {
        available: true,
        accounts: {
          nearcap: [
            { window: '5h', used: 1, resetAt: null },   // remaining 99 → fill 99%
            { window: '7d', used: 0, resetAt: null },
          ],
        },
        degraded: false,
      },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const rendered = section.desc.render(sectionRenderProps(face))
  // High-remaining track: fill (99%) and band (20% over it) plus the mark
  // coexist inside the track — DOM order guarantees the band is visible
  // even though the fill covers nearly the whole track.
  const [track] = collectNodes(rendered, (node) =>
    node.type === 'div' && String(node.props.className ?? '').split(' ').includes('ccc-bar-track'))
    .filter(candidate => candidate.children.some(child => child !== null && typeof child === 'object'
      && String(child.props?.className ?? '').split(' ')[0] === 'ccc-bar-fill'))
  const children = track.children.filter(child => child !== null && typeof child === 'object')
  const layer = (cls) => children.find(child => String(child.props.className).split(' ').includes(cls))
  assert.equal(layer('ccc-bar-fill').props.style.width, '99%')
  assert.ok(layer('ccc-bar-capzone'), 'cap zone band must render at high remaining')
  assert.equal(layer('ccc-bar-capzone').props.style.width, '20%')
  assert.equal(layer('ccc-bar-mark').props.style.left, '20%')
  assert.deepEqual(children.map(child => String(child.props.className).split(' ')[0]),
    ['ccc-bar-fill', 'ccc-bar-capzone', 'ccc-bar-mark'])
})

// ---------------------------------------------------------------------------
// import gate
// ---------------------------------------------------------------------------

test('import requires the explicit confirmation before calling the Host', async () => {
  const { face, calls } = await setup()
  face.ensureInfo()
  await sleep(20)
  face.previewImport('/tmp/auth.json')
  await sleep(20)
  let view = projectionOf(face)
  assert.equal(view.importPreview.accountId, 'acct-test')
  assert.equal(view.importConfirmed, false)

  face.applyImport('/tmp/auth.json', 'Imported')
  await sleep(20)
  assert.ok(!calls.some(([method]) => method === 'importCodexAuth'))
  view = projectionOf(face)
  assert.match(view.actionError, /confirm/i)

  face.setImportConfirmed(true)
  face.applyImport('/tmp/auth.json', 'Imported')
  await sleep(20)
  const sent = calls.find(([method]) => method === 'importCodexAuth')
  assert.deepEqual(sent[1], { filePath: '/tmp/auth.json', name: 'Imported', confirm: true })
})

// ---------------------------------------------------------------------------
// attempt polling relay (D18 client side)
// ---------------------------------------------------------------------------

test('a running attempt is polled, its prompt answered and cancelled', async (t) => {
  const now = Math.floor(Date.now() / 1000)
  const { face, calls, disposeAll } = await setup({
    service: {
      status: cannedStatus({
        order: ['genacct'],
        activeId: null,
        accounts: { genacct: { name: 'Gen', plan: null, thresholds: null, expires: null, hasCredential: false } },
        attempts: [{ slug: 'genacct', phase: 'running', pendingPrompt: null }],
      }),
      attempt: {
        slug: 'genacct',
        phase: 'running',
        notices: [{ message: 'Enter this code on the verification page to finish signing in.', url: 'https://auth.example.test/d', code: 'TEST-CODE', at: now * 1000 }],
        pendingPrompt: { kind: 'text', message: 'Name this ChatGPT account (for example: "work", "personal"):' },
        error: null,
        startedAt: now * 1000,
      },
    },
  })
  face.ensureInfo()
  await sleep(20)
  let view = projectionOf(face)
  assert.equal(view.attempts.genacct.phase, 'running')
  // The poll timer (1 s) picks the parked prompt up.
  await sleep(1200)
  view = projectionOf(face)
  assert.equal(view.attempts.genacct.pendingPrompt.kind, 'text')
  assert.ok(view.attempts.genacct.notices.some(notice => notice.code === 'TEST-CODE'))

  face.answerPrompt('genacct', 'Work account')
  await sleep(20)
  assert.ok(calls.some(([method, options]) => method === 'answerAccountLoginPrompt' && options.value === 'Work account'))

  face.cancelLogin('genacct')
  await sleep(20)
  assert.ok(calls.some(([method, options]) => method === 'cancelAccountLogin' && options.slug === 'genacct'))
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

// ---------------------------------------------------------------------------
// orphan (fresh-slug) sign-in attempts and the settle reload
// ---------------------------------------------------------------------------

test('an orphan attempt (fresh slug, no account record) renders a standalone panel with phase, prompts and cancel', async (t) => {
  // Successive poll answers script the parked prompt kinds; the status keeps
  // workacct/homeacct only, so the beginLogin slug stays an orphan.
  const views = [
    { slug: 'genacct', phase: 'running', notices: [], pendingPrompt: { kind: 'select', message: 'Choose a sign-in method:', options: [{ id: 'chatgpt', label: 'Sign in with ChatGPT' }, { id: 'key', label: 'Use an API key' }] }, error: null, startedAt: Date.now() },
    { slug: 'genacct', phase: 'running', notices: [], pendingPrompt: { kind: 'text', message: 'Name this account:', placeholder: 'Work' }, error: null, startedAt: Date.now() },
  ]
  let poll = 0
  const { face, injections, disposeAll } = await setup({
    service: { attemptImpl: async () => envelope(views[Math.min(poll++, views.length - 1)]) },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  const cancelButtons = () => collectNodes(section.desc.render(sectionRenderProps(face)),
    (node) => node.type === PRIMITIVE_MOCKS.Button && node.children[0] === 'cancel')
  face.ensureInfo()
  await sleep(20)
  // The add-account click starts the fresh-slug attempt: the panel appears
  // immediately — outside the card grid — with its phase label and the
  // running-only cancel control, while the ordered cards keep rendering.
  await face.beginLogin()
  await sleep(20)
  const view = projectionOf(face)
  assert.equal(view.attempts.genacct.phase, 'running')
  assert.ok(!view.bridge.status.order.includes('genacct'), 'the slug has no account record yet')
  let rendered = section.desc.render(sectionRenderProps(face))
  let text = collectText(rendered).join(' ')
  assert.match(text, /signInSection: phaseRunning/)
  assert.equal(cancelButtons().length, 1, 'exactly one cancel control — the orphan panel’s')
  assert.match(text, /Work/) // the ordered cards still render alongside
  assert.match(text, /addAccount/)
  // First poll parks a select prompt: the message and both option labels.
  await sleep(1250)
  text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /Choose a sign-in method:/)
  assert.match(text, /Sign in with ChatGPT/)
  assert.match(text, /Use an API key/)
  // Second poll parks a text prompt: the input plus its Answer control.
  await sleep(1250)
  rendered = section.desc.render(sectionRenderProps(face))
  text = collectText(rendered).join(' ')
  assert.match(text, /Name this account:/)
  assert.match(text, /answerPrompt/) // the Answer button of the text prompt
  const inputs = collectNodes(rendered, (node) => node.type === 'input' && node.props.className === 'ccc-input')
  assert.ok(inputs.some((input) => input.props.type === 'text'), 'a text-kind prompt input renders')
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

test('the orphan panel cancel button withdraws the fresh-slug attempt', async (t) => {
  const { face, injections, calls, disposeAll } = await setup()
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  // A no-arg beginLogin generates the fresh orphan slug ('genacct' canned).
  await face.beginLogin()
  await sleep(20)
  const [cancelButton] = collectNodes(section.desc.render(sectionRenderProps(face)),
    (node) => node.type === PRIMITIVE_MOCKS.Button && node.children[0] === 'cancel')
  assert.ok(cancelButton, 'the running orphan panel carries its cancel control')
  cancelButton.props.onClick()
  await sleep(20)
  assert.ok(calls.some(([method, options]) => method === 'cancelAccountLogin' && options.slug === 'genacct'))
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

test('an authorized settle re-reads status exactly once per slug, after publishing', async (t) => {
  // Poll 1 keeps the attempt running; poll 2 settles it to authorized.
  const views = [
    { slug: 'genacct', phase: 'running', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() },
    { slug: 'genacct', phase: 'authorized', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() },
  ]
  let poll = 0
  const { face, calls, disposeAll } = await setup({
    service: { attemptImpl: async () => envelope(views[Math.min(poll++, views.length - 1)]) },
  })
  face.ensureInfo()
  await sleep(20)
  const statusReads = () => calls.filter(([method]) => method === 'status').length
  assert.equal(statusReads(), 1, 'the bootstrap load only')
  await face.beginLogin()
  await sleep(1250) // poll 1: still running — no settle reload yet
  assert.equal(statusReads(), 1)
  await sleep(1250) // poll 2: running→authorized → exactly one settle reload
  assert.equal(statusReads(), 2)
  await sleep(1250) // no storm: the attempt settled, polling stopped
  assert.equal(statusReads(), 2)
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

// ---------------------------------------------------------------------------
// auto-pruning of settled orphan attempts
// ---------------------------------------------------------------------------

test('a settled cancelled orphan is pruned from the projection on the poll tick that settles it, and its panel disappears', async (t) => {
  // Every poll answers the canned cancelled view; the status keeps
  // workacct/homeacct only, so the beginLogin slug stays an orphan.
  const { face, calls, injections, disposeAll } = await setup({
    service: {
      attempt: { slug: 'genacct', phase: 'cancelled', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const statusReads = () => calls.filter(([method]) => method === 'status').length
  // The fresh sign-in shows its running orphan panel first...
  await face.beginLogin()
  await sleep(20)
  assert.equal(projectionOf(face).attempts.genacct.phase, 'running')
  let text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /signInSection: phaseRunning/)
  //...and the first poll tick settles it to cancelled: with no account
  // record for the slug, drops the attempt from this same tick's
  // projection — silently (the bootstrap status read is the only one).
  await sleep(1250)
  const view = projectionOf(face)
  assert.equal(view.attempts.genacct, undefined, 'the settled orphan leaves the projection')
  assert.equal(statusReads(), 1, 'pruning is silent — no extra status re-read')
  text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.ok(!text.includes('signInSection: phaseCancelled'), 'no cancelled orphan panel renders')
  assert.match(text, /Work/, 'the ordered account cards are untouched')
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

test('a settled failed orphan is pruned from the projection likewise', async (t) => {
  // A failed view carrying notices and an error still prunes silently once
  // the slug has no account record — the settle history is not kept for orphans.
  const { face, injections, disposeAll } = await setup({
    service: {
      attempt: {
        slug: 'genacct',
        phase: 'failed',
        notices: [{ message: 'The verification link expired.', at: Date.now() }],
        pendingPrompt: null,
        error: 'sign-in timed out',
        startedAt: Date.now(),
      },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  await face.beginLogin()
  await sleep(20)
  assert.equal(projectionOf(face).attempts.genacct.phase, 'running')
  await sleep(1250) // poll tick: failed + orphan → pruned on this tick
  const view = projectionOf(face)
  assert.equal(view.attempts.genacct, undefined, 'the failed orphan leaves the projection')
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.ok(!text.includes('signInSection: phaseFailed'), 'no failed orphan panel renders')
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

test('a running orphan survives a poll tick unchanged, prompt and cancel intact', async (t) => {
  // One canned running view with a parked text prompt: every poll re-stores
  // the same shape, so nothing is pruned while the flow is alive.
  const { face, injections, disposeAll } = await setup({
    service: {
      attempt: {
        slug: 'genacct',
        phase: 'running',
        notices: [],
        pendingPrompt: { kind: 'text', message: 'Name this account:', placeholder: 'Work' },
        error: null,
        startedAt: Date.now(),
      },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  await face.beginLogin()
  await sleep(20)
  const before = projectionOf(face).attempts.genacct
  assert.equal(before.phase, 'running')
  await sleep(1250) // one poll tick: running is not terminal — no pruning
  const after = projectionOf(face).attempts.genacct
  assert.ok(after !== undefined, 'the running orphan stays tracked')
  assert.equal(after.slug, 'genacct')
  assert.equal(after.phase, 'running')
  assert.equal(after.pendingPrompt.kind, 'text', 'the parked prompt survives the tick')
  // The panel keeps rendering with its prompt editor and cancel control.
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /signInSection: phaseRunning/)
  assert.match(text, /Name this account:/)
  const [cancelButton] = collectNodes(section.desc.render(sectionRenderProps(face)),
    (node) => node.type === PRIMITIVE_MOCKS.Button && node.children[0] === 'cancel')
  assert.ok(cancelButton, 'the running orphan panel keeps its cancel control')
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

test('an authorized orphan triggers exactly one status reload, then leaves the projection', async (t) => {
  // Poll 1 keeps the attempt running; poll 2 settles it to authorized — the
  // settle reload is triggered first, then prunes the settled attempt
  // from the projection (the account card renders from the re-read status).
  const views = [
    { slug: 'genacct', phase: 'running', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() },
    { slug: 'genacct', phase: 'authorized', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() },
  ]
  let poll = 0
  const { face, calls, disposeAll } = await setup({
    service: { attemptImpl: async () => envelope(views[Math.min(poll++, views.length - 1)]) },
  })
  face.ensureInfo()
  await sleep(20)
  const statusReads = () => calls.filter(([method]) => method === 'status').length
  assert.equal(statusReads(), 1, 'the bootstrap load only')
  await face.beginLogin()
  await sleep(1250) // poll 1: running — not terminal, no reload, no pruning
  assert.equal(statusReads(), 1)
  assert.equal(projectionOf(face).attempts.genacct.phase, 'running')
  await sleep(1250) // poll 2: running→authorized → exactly one settle reload triggered
  assert.equal(statusReads(), 2, 'exactly one status reload on the authorized settle')
  assert.equal(projectionOf(face).attempts.genacct, undefined, 'the settled orphan is pruned after the reload trigger')
  await sleep(1250) // settled + no running attempts: polling stopped, nothing more happens
  assert.equal(statusReads(), 2, 'no storm: the settle reload fired exactly once')
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

test('a fresh load prunes adopted settled orphans before its first publish — clean bootstrap render, no extra status reads', async (t) => {
  // The Host status lists two settled attempts for slugs with no account
  // record; load() adopts them, then the prune runs before the
  // bootstrap publish — so a fresh page (nothing running, no poll tick ever
  // fires) renders without settled-orphan panels and without extra reads.
  const { face, calls, injections, disposeAll } = await setup({
    service: {
      status: cannedStatus({
        attempts: [
          { slug: 'genacct', phase: 'cancelled', pendingPrompt: null },
          { slug: 'trialacct', phase: 'failed', pendingPrompt: null },
        ],
      }),
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const view = projectionOf(face)
  assert.equal(view.attempts.genacct, undefined, 'the adopted cancelled orphan is pruned on bootstrap')
  assert.equal(view.attempts.trialacct, undefined, 'the adopted failed orphan is pruned on bootstrap')
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.ok(!text.includes('signInSection: phaseCancelled'), 'no cancelled orphan panel in the bootstrap render')
  assert.ok(!text.includes('signInSection: phaseFailed'), 'no failed orphan panel in the bootstrap render')
  assert.match(text, /Work/, 'the ordered account cards still render')
  assert.equal(calls.filter(([method]) => method === 'status').length, 1, 'pruning is silent — the bootstrap load is the only status read')
  t.after(() => disposeAll())
})

// ---------------------------------------------------------------------------
// settled attempt panels vanish for all slugs, in-card included
// ---------------------------------------------------------------------------

test('an authorized settle hides the in-card attempt panel — the account card stays and the reload fired once', async (t) => {
  // Re-authenticate an existing account: poll 1 keeps it running (panel
  // lives inside the card), poll 2 settles it to authorized — the settle
  // reload is triggered first, then prunes the panel; the card itself
  // stays as the persistent representation.
  const views = [
    { slug: 'workacct', phase: 'running', notices: [], pendingPrompt: { kind: 'text', message: 'Name this account:' }, error: null, startedAt: Date.now() },
    { slug: 'workacct', phase: 'authorized', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() },
  ]
  let poll = 0
  const { face, calls, injections, disposeAll } = await setup({
    service: { attemptImpl: async () => envelope(views[Math.min(poll++, views.length - 1)]) },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const statusReads = () => calls.filter(([method]) => method === 'status').length
  assert.equal(statusReads(), 1, 'the bootstrap load only')
  // The fresh sign-in on an existing slug shows its running panel in-card.
  await face.beginLogin('workacct')
  await sleep(20)
  assert.equal(projectionOf(face).attempts.workacct.phase, 'running')
  let text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /signInSection: phaseRunning/)
  await sleep(1250) // poll 1: still running — the in-card panel lives on
  assert.equal(projectionOf(face).attempts.workacct.phase, 'running')
  assert.equal(statusReads(), 1)
  await sleep(1250) // poll 2: authorized → settle reload triggered, panel pruned
  assert.equal(statusReads(), 2, 'exactly one status reload on the authorized settle')
  const view = projectionOf(face)
  assert.equal(view.attempts.workacct, undefined, 'the settled attempt leaves the projection')
  text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /Work/, 'the account card itself stays')
  assert.ok(!text.includes('signInSection:'), 'no settled attempt panel inside the card')
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

test('a cancelled in-card attempt is pruned on the settling tick — card stays, pruning is silent', async (t) => {
  const { face, calls, injections, disposeAll } = await setup({
    service: {
      attempt: { slug: 'homeacct', phase: 'cancelled', notices: [], pendingPrompt: null, error: null, startedAt: Date.now() },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  // A cancelled sign-in on an existing slug: the running panel shows first...
  await face.beginLogin('homeacct')
  await sleep(20)
  assert.equal(projectionOf(face).attempts.homeacct.phase, 'running')
  let text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /signInSection: phaseRunning/)
  //...and the settling tick prunes it — no settle reload for cancels.
  await sleep(1250)
  const view = projectionOf(face)
  assert.equal(view.attempts.homeacct, undefined, 'the settled in-card attempt leaves the projection')
  assert.equal(calls.filter(([method]) => method === 'status').length, 1, 'cancelling prunes silently — no status re-read')
  text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /Home/, 'the account card itself stays')
  assert.ok(!text.includes('signInSection:'), 'no settled attempt panel inside the card')
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

test('a running in-card attempt survives poll ticks with phase, notices, prompt and cancel intact', async (t) => {
  const { face, injections, disposeAll } = await setup({
    service: {
      attempt: {
        slug: 'workacct',
        phase: 'running',
        notices: [{ message: 'Enter this code to finish signing in.', url: 'https://auth.example.test/w', code: 'TEST-CODE' }],
        pendingPrompt: { kind: 'select', message: 'Choose a sign-in method:', options: [{ id: 'chatgpt', label: 'Sign in with ChatGPT' }, { id: 'key', label: 'Use an API key' }] },
        error: null,
        startedAt: Date.now(),
      },
    },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  await face.beginLogin('workacct')
  await sleep(1250) // one poll tick: running is not terminal — nothing pruned
  const view = projectionOf(face)
  assert.ok(view.attempts.workacct !== undefined, 'the running in-card attempt stays tracked')
  assert.equal(view.attempts.workacct.phase, 'running')
  assert.equal(view.attempts.workacct.pendingPrompt.kind, 'select', 'the parked prompt survives the tick')
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /signInSection: phaseRunning/)
  assert.match(text, /Choose a sign-in method:/)
  assert.match(text, /Sign in with ChatGPT/)
  assert.match(text, /TEST-CODE/, 'the notice renders inside the in-card panel')
  // The running panel keeps its cancel control (exactly one: workacct's).
  const cancelButtons = collectNodes(section.desc.render(sectionRenderProps(face)),
    (node) => node.type === PRIMITIVE_MOCKS.Button && node.children[0] === 'cancel')
  assert.equal(cancelButtons.length, 1, 'exactly one cancel control — the in-card running panel’s')
  // Stop the poll timer so the test process can exit.
  t.after(() => disposeAll())
})

// ---------------------------------------------------------------------------
// usage row layout stability (SECTION_CSS rules)
// ---------------------------------------------------------------------------

test('usage rows use a stable grid — fixed label/value columns around the fluid track, tabular-nums value text', async () => {
  const { document } = await setup()
  const [style] = document.appended.filter((element) => element.id === 'ccc-styles')
  // The row is a three-column grid: the middle (track) column is the fluid
  // 1fr one, flanked by fixed ch columns — so both window bars align exactly
  // regardless of the value/reset text length (no per-row content sizing).
  assert.match(style.textContent, /\.ccc-usage-row\{display:grid;grid-template-columns:\d+ch minmax\(\d+px,1fr\) \d+ch;align-items:center;gap:10px;\}/)
  // The value text reserves a min-width floor and uses tabular digits —
  // ticking countdowns and differing reset strings never resize the column
  // (and so never reflow the track).
  assert.match(style.textContent, /\.ccc-usage-value\{[^}]*min-width:\d+ch;[^}]*font-variant-numeric:tabular-nums;\}/)
})

// ---------------------------------------------------------------------------
// cap zone band contrast restyle (SECTION_CSS rules)
// ---------------------------------------------------------------------------

test('cap zone band uses the operator-chosen deep maroon semi-transparent fill', async () => {
  const { document } = await setup()
  const [style] = document.appended.filter((element) => element.id === 'ccc-styles')
  // Deep maroon rgba(41,7,7,.75), operator choice: the alpha carries the
  // translucency, so no element-level opacity remains.
  assert.match(style.textContent, /\.ccc-bar-capzone\{position:absolute;top:0;bottom:0;left:0;border-radius:inherit;background:rgba\(41,7,7,\.75\);pointer-events:none;\}/)
})

// ---------------------------------------------------------------------------
// periodic silent status re-read (host-side rotation reaches the UI)
// (Mock timers cover setInterval only — the sleep helper keeps using the real
// setTimeout, so bootstrap settles normally while ticks are driven by hand.)
// ---------------------------------------------------------------------------

test('each periodic tick fires one extra silent status read and republishes a rotated active account without user action', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let reads = 0
  const { face, calls } = await setup({
    service: {
      // Scripted successive status answers: the bootstrap read carries
      // workacct active; by the tick's read the Host-side routing has
      // rotated the active mirror to homeacct.
      statusImpl: async () => envelope(cannedStatus({ activeId: reads++ === 0 ? 'workacct' : 'homeacct' })),
    },
  })
  face.ensureInfo()
  await sleep(20)
  assert.equal(calls.filter(([method]) => method === 'status').length, 1, 'the bootstrap load only')
  assert.equal(projectionOf(face).bridge.status.activeId, 'workacct')
  t.mock.timers.tick(60_000) // fire one STATUS_REFRESH_MS period of the interval
  await sleep(20)     // settle the tick's asynchronous silent re-read
  assert.equal(calls.filter(([method]) => method === 'status').length, 2, 'exactly one extra status read per tick')
  const view = projectionOf(face)
  assert.equal(view.bridge.status.activeId, 'homeacct', 'the rotation republished without user action')
})

test('a tick while a read is in flight does not queue a second concurrent read', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let releaseStatus
  const statusGate = new Promise((resolve) => { releaseStatus = resolve })
  let reads = 0
  const { face } = await setup({
    service: {
      statusImpl: async () => { reads++; await statusGate; return envelope(cannedStatus()) },
    },
  })
  // The bootstrap load's status read is held pending on the gate — the
  // controller's load flight stays in flight.
  face.ensureInfo()
  await sleep(20)
  t.mock.timers.tick(60_000) // tick while the read is in flight → skipped entirely
  releaseStatus()
  await sleep(20)
  assert.equal(reads, 1, 'the in-flight tick queued no second concurrent read')
  t.mock.timers.tick(60_000) // next period, once the read settled → fires normally
  await sleep(20)
  assert.equal(reads, 2, 'the guard is transient — the following tick re-reads')
})

test('a disposed section stops ticking — no status reads after dispose', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { face, calls, disposeAll } = await setup()
  face.ensureInfo()
  await sleep(20)
  assert.equal(calls.filter(([method]) => method === 'status').length, 1, 'the bootstrap load only')
  // dispose clears the periodic timer alongside the attempt-poll teardown.
  disposeAll()
  t.mock.timers.tick(120_000) // two full periods past dispose
  await sleep(20)
  assert.equal(calls.filter(([method]) => method === 'status').length, 1, 'no status read after dispose')
})

// ---------------------------------------------------------------------------
// review polish — bootstrap settle trigger and dispose in-flight guard
// ---------------------------------------------------------------------------

test('bootstrap adoption of an authorized orphan fires exactly one settle reload — no storm on idle ticks', async (t) => {
  // The Host status lists a settled 'authorized' attempt for a slug that is
  // not yet a projected account (absent from order/accounts — degraded
  // partial projection): load() adopts it, the !statusHasAccount branch
  // schedules exactly one settle reload once the bootstrap flight clears, and
  // the bootstrapSettleFired guard keeps later loads storm-free.
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { face, calls, disposeAll } = await setup({
    service: {
      status: cannedStatus({
        attempts: [{ slug: 'genacct', phase: 'authorized', notices: [], pendingPrompt: null, error: null }],
      }),
    },
  })
  face.ensureInfo()
  await sleep(20) // bootstrap read + the settle reload it scheduled
  const statusReads = () => calls.filter(([method]) => method === 'status').length
  assert.equal(statusReads(), 2, 'the bootstrap load plus exactly one settle reload')
  const view = projectionOf(face)
  assert.equal(view.attempts.genacct, undefined, 'the adopted authorized orphan is pruned before the bootstrap publish')
  // The periodic cadence adds exactly one read per period; a re-firing
  // settle trigger would add more — the guard keeps it one-shot.
  t.mock.timers.tick(60_000) // one idle STATUS_REFRESH_MS period
  await sleep(20)            // settle the tick's asynchronous silent re-read
  assert.equal(statusReads(), 3, 'one idle tick adds exactly one periodic read')
  t.mock.timers.tick(60_000) // a second idle period
  await sleep(20)
  assert.equal(statusReads(), 4, 'idle ticks add only the periodic reads — no settle storm')
  t.after(() => disposeAll())
})

test('dispose during an in-flight periodic read publishes nothing afterwards and clears the timer', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let releaseStatus
  const statusGate = new Promise((resolve) => { releaseStatus = resolve })
  const { face, calls, disposeAll } = await setup({
    service: {
      // Hold every status answer pending on the gate so dispose() lands
      // mid-flight — the late answer must publish nothing.
      statusImpl: async () => { await statusGate; return envelope(cannedStatus()) },
    },
  })
  face.ensureInfo()
  await sleep(20) // bootstrap: usage landed and published; status held on the gate
  let publishes = 0
  face.hooks.carousel.subscribe(() => { publishes++ })
  const snapshotAtDispose = projectionOf(face)
  disposeAll() // dispose while the status read is still in flight
  releaseStatus()
  await sleep(20) // the gated read lands after dispose — must publish nothing
  assert.equal(publishes, 0, 'no store publish after dispose (the disposed guards drop it)')
  assert.equal(projectionOf(face), snapshotAtDispose, 'the projection is untouched after dispose')
  assert.equal(projectionOf(face).bridge.error, '', 'no error surfaced after dispose')
  t.mock.timers.tick(120_000) // two periods past dispose: the timer is cleared
  await sleep(20)
  assert.equal(calls.filter(([method]) => method === 'status').length, 1, 'the gated bootstrap read is the only status read — no post-dispose ticks')
  t.after(() => disposeAll()) // idempotent double dispose for safety
})

test('route conflicts render a guidance notice naming the occupied records', async () => {
  const { face, injections } = await setup({
    service: { status: cannedStatus({ conflicts: ['llm-pi-ai/openai-codex'] }) },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.match(text, /routeConflictTitle/)
  assert.match(text, /llm-pi-ai\/openai-codex/)
  assert.match(text, /routeConflictHint/)
})

test('no conflicts in the status renders no route-conflict notice', async () => {
  const { face, injections } = await setup({
    service: { status: cannedStatus() },
  })
  const section = injections.find(entry => entry.slot === 'settings.section')
  face.ensureInfo()
  await sleep(20)
  const text = collectText(section.desc.render(sectionRenderProps(face))).join(' ')
  assert.doesNotMatch(text, /routeConflictTitle/)
})

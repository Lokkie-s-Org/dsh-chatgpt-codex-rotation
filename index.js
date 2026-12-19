/**
 * ChatGPT Codex carousel — host entry.
 *
 * The plugin is an overlay on the pi-ai `openai-codex` route (Form A, see
 * SPEC.md): to the harness it stays one provider route with one credential
 * row (`llm-pi-ai/openai-codex`); underneath, a carousel of the operator's
 * own ChatGPT subscriptions rotates that row between per-account credential
 * masters when usage caps are reached or a quota anomaly surfaces.
 *
 * Mounted so far: the credential plane (engine, state and master records in
 * the plugin's own scope, rotation of the shared active record, refresh
 * propagation from pi-ai's locked refresh path), the routing listeners
 * (proactive per-turn usage-cap checks against wham/usage server truth,
 * reactive quota-anomaly rotation, degraded mode) and the settings
 * bridge (live state + account management + the D18 sign-in relay over
 * the Typert Remote gateway). The Web settings page itself is client.js.
 *
 * @module @lokkie-s-org/dsh-chatgpt-codex-rotation
 */

import z from '@deepseek-ai/schemastery'
import { CarouselEngine } from './src/carousel.js'
import { CarouselRouter, ROUTER_DEFAULTS } from './src/router.js'
import { WhamUsageSource } from './src/usage-client.js'
import { createCarouselBridge, installCarouselRemote } from './src/bridge.js'

/** Plugin identity; also the credential record scope owner name. */
export const name = 'chatgpt-codex-rotation'

/**
 * Services this plugin requires: the credential record plane and the
 * authorization seam (`authorization`) that host-side login flows consume —
 * cordis exposes only declared injectables on the host ctx proxy, so an
 * undeclared read of `ctx.authorization` throws.
 */
// Process boundary: the host Cordis ctx injects ['credentials', 'authorization'] — per-process; client.js's browser-side list is deliberately different.
export const inject = ['credentials', 'authorization']

/**
 * Plugin configuration. All fields are volatile: the Plugins page settings
 * form (client half) edits them in place without remounting.
 */
export const Config = z.object({
  /** TTL of one server-truth usage reading, reused within the same turn. */
  usageTtlMs: z.number().step(1000).min(0).max(600_000).default(ROUTER_DEFAULTS.usageTtlMs).volatile()
    .description('How long one usage-check result is reused for consecutive requests inside the same user turn.'),
  /** Consecutive usage-source failures before degraded (reactive-only) mode. */
  degradedAfterFailures: z.number().step(1).min(1).max(50).default(ROUTER_DEFAULTS.degradedAfterFailures).volatile()
    .description('How many consecutive usage-check failures switch the carousel to reactive-only mode.'),
  /** Master switch for the wham/usage client; off → degraded (reactive-only) routing. */
  usageSourceEnabled: z.boolean().default(true).volatile()
    .description('Poll the ChatGPT backend-api wham/usage endpoint for server-truth caps. Disable to run reactive-only (rotate on quota anomalies, no proactive checks).'),
})

/** Read one config value, tolerating volatile references and plain values. */
function readField(config, fieldName, fallback) {
  const value = config?.[fieldName]
  const plain = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  return plain === undefined || plain === null ? fallback : plain
}

/**
 * Mount the carousel credential plane.
 * @param ctx - the plugin context.
 * @param config - the running configuration object.
 */
export function apply(ctx, config) {
  if (ctx.credentials === undefined) {
    ctx.logger?.warn?.('chatgpt-codex-rotation: no credentials service mounted; the carousel stays inactive')
    return
  }
  const engine = new CarouselEngine({ credentials: ctx.credentials, logger: ctx.logger })
  // One-time identity migration from the legacy scope runs at init (fire-
  // and-forget so apply stays synchronous): shaped legacy records are copied
  // into the current scope and the old keys removed after a successful copy.
  // Idempotent — a second init with nothing left to migrate changes nothing.
  engine.migrateLegacyScope().catch((error) => {
    ctx.logger?.warn?.(`chatgpt-codex-rotation: legacy-scope migration failed: ${String(error?.message ?? error)}`)
  })
  ctx.effect(() => engine.attach(ctx), 'chatgpt-codex-rotation: refresh propagation')

  // Routing listeners. The wham/usage client is wired by default;
  // disabling the knob (or a source failure) leaves the router in degraded
  // mode: optimistic sends plus reactive rotation on quota anomalies.
  const usageSourceEnabled = readField(config, 'usageSourceEnabled', true)
  const usageSource = usageSourceEnabled ? new WhamUsageSource({ logger: ctx.logger }) : null
  const router = new CarouselRouter({ engine, usageSource, config, logger: ctx.logger })
  ctx.effect(() => router.attach(ctx), 'chatgpt-codex-rotation: routing listeners')

  // The settings bridge is wired over the same engine. The authorization
  // seam is declared via `inject` above (cordis only exposes declared
  // injectables on the host ctx proxy) yet still read per call: D18 semantics
  // are unchanged — flows are launched host-only and the client polls the
  // attempt state. A Host without the seam still mounts state/routing and
  // reports NO_AUTHORIZATION on login attempts instead of failing to load.
  const bridge = createCarouselBridge({ engine, ctx, usageSource, config, logger: ctx.logger })
  ctx.effect(() => installCarouselRemote(ctx, bridge, ctx.logger), 'chatgpt-codex-rotation: settings bridge')

  ctx.logger?.info?.('chatgpt-codex-rotation: credential plane + routing + settings bridge mounted')
}
# ChatGPT Codex usage mechanics — research notes

Research basis for the carousel's server-truth routing: how the official
Codex CLI and related projects track 5h/weekly limits, the shape of the
`wham/usage` endpoint, window semantics, 429 signals and polling
tolerance. Based on public sources; read-only investigation, no live API
calls, no credential handling.

---

## Executive Summary

| Aspect | Finding | Confidence |
|--------|---------|------------|
| **Primary quota tracking** | Server-truth via `GET https://chatgpt.com/backend-api/wham/usage` (internal, undocumented) | Confirmed |
| **Auth for quota endpoint** | Requires Codex OAuth `access_token` (client `app_EMoamEEZ73f0CkXaXp7hrann`), **not** SIWC token | Confirmed (codex-rs) |
| **Response format** | `rate_limit` with `primary_window` (5h) + `secondary_window` (weekly) + `reset_at` (Unix sec) + `limit_window_seconds` | Confirmed |
| **Window semantics** | Sliding (5h) + fixed weekly (Mon 00:00 UTC); monthly for Business | Inferred from `reset_at` |
| **Counting metric** | **Tokens** (not messages) — `used_percent` derived from token usage | Confirmed (OpenAI Help) |
| **429 signal** | HTTP 429 on `/backend-api/codex/responses` with `x-codex-rate-limit-reached-type` header + SSE `response.failed` | Confirmed |
| **Multi-client visibility** | `wham/usage` reflects **all** clients on the subscription (CLI, Web, Desktop, API) | Confirmed (dsh-chatgpt-sub) |
| **Rate-limit on quota endpoint** | Polling ~60s in Codex CLI; no public rate-limit docs | Observed only |
| **Local token counting** | Codex CLI accumulates `TokenUsage` from SSE `response.completed.usage` fields | Confirmed (codex-rs) |

---

## 1. How Official Codex CLI Tracks 5h / Weekly Limits

### 1.1 Server-Truth Endpoint (Primary)

**Endpoint:** `GET https://chatgpt.com/backend-api/wham/usage`
**Called by:** `codex-rs/backend-client/src/client.rs` → `get_rate_limits_with_reset_credits()`
**Auth:** Codex OAuth `access_token` (Bearer) from `auth.openai.com/oauth/token` using client
`app_EMoamEEZ73f0CkXaXp7hrann`
**NOT compatible with:** SIWC (Sign in with ChatGPT) tokens — explicitly rejected per
dsh-chatgpt-sub code comments.

**Response payload (OpenAPI model: `RateLimitStatusPayload`):**

```rust
// codex-rs/codex-backend-openapi-models/src/models/rate_limit_status_payload.rs
pub struct RateLimitStatusPayload {
    pub plan_type: PlanType,                    // "plus" | "pro" | "team" | …
    pub rate_limit: Option<RateLimitStatusDetails>,
    pub credits: Option<CreditStatusDetails>,
    pub spend_control: Option<SpendControlStatusDetails>,
    pub additional_rate_limits: Option<Vec<AdditionalRateLimitDetails>>,
    pub rate_limit_reached_type: Option<RateLimitReachedType>,
}

pub struct RateLimitStatusDetails {
    pub allowed: bool,
    pub limit_reached: bool,
    pub primary_window: Option<RateLimitWindowSnapshot>,   // 5-hour window
    pub secondary_window: Option<RateLimitWindowSnapshot>, // weekly window
}

pub struct RateLimitWindowSnapshot {
    pub used_percent: i32,           // 0–100
    pub limit_window_seconds: i32,   // 18000 (5h) | 604800 (7d)
    pub reset_after_seconds: i32,    // seconds until reset
    pub reset_at: i32,               // Unix timestamp (seconds)
}
```

**Key fields for carousel:**
- `primary_window.used_percent` → 5-hour consumption %
- `primary_window.reset_at` → exact reset timestamp (predictable)
- `secondary_window.used_percent` → weekly consumption %
- `secondary_window.reset_at` → weekly reset (Mon 00:00 UTC inferred)
- `plan_type` → "plus" | "pro" | "team" | "enterprise" (different caps)

### 1.2 Local Token Accounting (Secondary / Degraded Mode)

Codex CLI **also** accumulates tokens locally from every response:

```rust
// codex-rs/codex-api/src/sse/responses.rs
#[derive(Deserialize)]
struct ResponseCompletedUsage {
    input_tokens: i64,
    output_tokens: i64,
    total_tokens: i64,
    // ...
}
impl From<ResponseCompletedUsage> for TokenUsage { … }
```

Emitted as `ResponseEvent::Completed { token_usage: TokenUsage, … }` → fed into session budget
(`rollout_budget::ThreadBudgetPolicy`). This local count drives `/status` percentages **when the
server endpoint is unavailable**, but **diverges** from server truth because:
- It misses usage from other clients (Web, Desktop, other CLI sessions)
- It doesn't account for server-side reasoning tokens, caching, or billing adjustments

**Conclusion for carousel:** Local counting **cannot** be primary — it undercounts. Server-truth
`wham/usage` is the only reliable source.

---

## 2. Limit Semantics (Dec 2025 / 2026)

| Window | Type | Reset Behaviour | Plus | Pro | Team/Ent |
|--------|------|-----------------|------|-----|----------|
| **5-hour** | Sliding | `reset_at` advances with each request; `limit_window_seconds = 18000` | ~50k tokens¹ | ~200k tokens¹ | Higher / custom |
| **Weekly** | Fixed (Mon 00:00 UTC) | `reset_at` = next Monday 00:00 UTC; `limit_window_seconds = 604800` | ~250k tokens¹ | ~1M tokens¹ | Custom |
| **Monthly** | Calendar month | Only for Business/Enterprise via `spend_control.individual_limit` | — | — | USD budget |

¹ Exact token caps are **not published**; percentages are server-computed. Community
reverse-engineering suggests Plus 5h ≈ 40–50k tokens, Pro 5h ≈ 150–200k tokens (source: OpenAI
community threads).

**Evidence:**
- `RateLimitWindowSnapshot.limit_window_seconds` = 18000 (5h) and 604800 (7d) in test fixtures
  (codex-rs/backend-client/tests)
- `reset_at` is Unix seconds; `reset_after_seconds` counts down to next reset
- Issue #49214 shows `used_percent: 1` on 5-hour window at session start — server returns
  **current** sliding window state

---

## 3. Backend Exhaustion Signals

### 3.1 HTTP 429 on Inference Endpoint

**Endpoint:** `POST https://chatgpt.com/backend-api/codex/responses`
**Status:** `429 Too Many Requests`
**Headers:**
- `x-codex-rate-limit-reached-type` → enum: `rate_limit_reached` |
  `workspace_owner_usage_limit_reached` | `workspace_member_usage_limit_reached` | …
- `x-codex-*-used-percent`, `x-codex-*-window-minutes`, `x-codex-*-reset-at` (parsed by
  `codex-rs/codex-api/src/rate_limits.rs`)

### 3.2 In-Band SSE Error

```rust
// codex-rs/codex-api/src/sse/responses.rs
"response.failed" → ApiError::RateLimitReached { rate_limits: RateLimitSnapshot }
```

The `rate_limits` snapshot mirrors the `wham/usage` structure (`primary`, `secondary`, `credits`,
`plan_type`).

### 3.3 `wham/usage` Itself

Returns `rate_limit.allowed = false` and `limit_reached = true` when either window is exhausted.
The `rate_limit_reached_type` discriminates credit vs usage exhaustion.

---

## 4. Open-Source Prior Art

| Project | Quota Detection | Carousel / Failover |
|---------|----------------|---------------------|
| **dsh-chatgpt-sub** (SONGOAO25) | Reads `~/.codex/auth.json` → refreshes Codex OAuth → calls `wham/usage` | **No carousel** — per-account display only; "Limits are reported for the selected account without automatic account rotation" |
| **dsh-bottom-info-bar** | Reads same `~/.codex/auth.json`; parses `wham/usage` via `parseCodexWhamUsage()` | Display only; no inference routing |
| **opencode-openai-codex-auth** (numman-ali) | Device-flow OAuth → stores tokens; no quota polling | N/A |
| **openai-oauth** (EvanZhouDev) | Generic OAuth helper; no Codex-specific quota | N/A |
| **codex-as-api** (Eunho-J) | Wraps Codex CLI; surfaces `/status` | No multi-account |
| **OpenCode** (zed-industries) | Uses `opencode-go` rolling/weekly/monthly windows via `/usage` | Single account |

**No existing implementation** of a proactive multi-account carousel with pre-emptive switching
based on quota thresholds.

---

## 5. SIWC vs Codex OAuth — Tracking Implications

| Dimension | **Codex OAuth** (device flow, `app_EMoamEEZ…`) | **SIWC** (Sign in with ChatGPT) |
|-----------|-----------------------------------------------|----------------------------------|
| **Token endpoint** | `https://auth.openai.com/oauth/token` (refresh_token grant) | `https://auth.openai.com/oauth/token` (same, but different `client_id`) |
| **Inference endpoint** | `https://chatgpt.com/backend-api/codex/responses` | `https://api.openai.com/v1/responses` (or `/v1/chat/completions`) |
| **Quota endpoint** | `https://chatgpt.com/backend-api/wham/usage` ✅ **Works** | **Rejected** (401/403) — "SIWC tokens explicitly not accepted" |
| **Quota visibility** | Full subscription pool (all clients) | Per-app weekly cap only (ChatGPT Settings → Usage) |
| **5h/weekly windows** | ✅ Both exposed via `wham/usage` | ❌ Only weekly per-app limit |
| **Multi-account** | Separate `~/.codex/auth.json` per `codex login` | Separate SIWC bindings per app installation |
| **Carousel viability** | **High** — single quota pool, server-truth endpoint | **Low** — per-app limits, no 5h window, no shared pool view |

**Critical finding:** The carousel **must use Codex OAuth** (not SIWC) to access the internal
`wham/usage` endpoint that reflects the **true shared subscription pool** across all clients.
SIWC tokens are explicitly rejected by `wham/usage` (per dsh-chatgpt-sub comment: "SIWC 的 token
官方明确不接受").

---

## 6. Recommended Carousel Architecture

### 6.1 Primary Mechanism: Server-Truth Pre-Flight Check

```
┌─────────────────────────────────────────────────────────────┐
│  PER USER MESSAGE / TURN                                    │
├─────────────────────────────────────────────────────────────┤
│  1. For active account: GET /wham/usage (with TTL cache)   │
│     - Cache TTL: 30–60s (matches Codex CLI poll interval)  │
│  2. If primary_window.used_percent ≥ THRESHOLD_5H (e.g. 85%)│
│        OR secondary_window.used_percent ≥ THRESHOLD_7D:    │
│     → Switch to next account BEFORE sending inference req  │
│  3. If all accounts exhausted:                             │
│     → Return actionable error with earliest reset_at       │
└─────────────────────────────────────────────────────────────┘
```

**Why pre-flight > reactive 429:**
- 429 is an **anomaly** (race condition between local model and server truth)
- Pre-flight avoids wasted inference latency + token burn on doomed request
- `wham/usage` provides `reset_at` → can show user "Next account available in 12m"

### 6.2 Cache Strategy

| Layer | TTL | Invalidation |
|-------|-----|--------------|
| In-memory (per account) | 30s | On 429 / on explicit refresh |
| Persisted (optional) | 5m | Survives restart; marked stale on 429 |

**Rate-limit safety:** Codex CLI polls `wham/usage` ~every 60s (Issue #10869). A 30s TTL per
account with ≤5 accounts = ≤10 req/min — well within observed tolerance.

### 6.3 Thresholds & Safety Margins

| Window | Recommended Switch Threshold | Rationale |
|--------|------------------------------|-----------|
| 5-hour | **85%** (used_percent ≥ 85) | Leaves ~45 min buffer; accounts for reasoning-token variance |
| Weekly | **90%** | Weekly window larger; less volatility |
| Monthly (Business) | **90%** | Only via `spend_control.individual_limit.remaining_percent` |

**Fallback:** If `wham/usage` fails (network, 401, schema change) → degrade to **local token
accounting** (sum `TokenUsage.total_tokens` from recent responses) with **conservative 50% lower
cap estimate** and **forced 429 handling**.

[Disposition: this fallback is out of scope for v1 — degraded mode = optimistic
sending + reactive rotation; no local token accounting.]

### 6.4 Account Ordering & State Persistence

- User-defined priority order (stored in plugin config)
- Per-account `last_used_at`, `consecutive_429s`, `last_known_reset_at`
- On switch: log `from_account → to_account | reason: 5h@87% | reset_in: 14m`

---

## 7. Risks & ToS Considerations

| Risk | Mitigation |
|------|------------|
| **`wham/usage` is undocumented/internal** | OpenAI may change/close it; degrade gracefully (optimistic sending + reactive rotation; no local accounting) |
| **Token refresh contention** (Codex CLI + plugin share `~/.codex/auth.json`) | the prior-art plugin uses `minIdleMs = 30min`; this plugin never writes the file — import is read-only; the UI warns when importing an account that also lives in the CLI |
| **Carousel = "pooling" perception** | **Not pooling** — each account is a distinct user's credential; carousel is sequential failover, not concurrent multiplexing. Document clearly. |
| **Rate-limit on `wham/usage` itself** | Cache aggressively (30–60s); batch multi-account checks sequentially with jitter |
| **Pro vs Plus cap differences** | Store `plan_type` from `wham/usage`; apply plan-specific thresholds if known |
| **Team/Enterprise shared workspace** | `wham/usage` returns `additional_rate_limits` for `codex_other`; v1: log only; full accounting deferred |

---

## 8. Open Questions (Require Live Testing)

1. **Exact 5h/weekly token caps for Plus/Pro** — not published; need empirical calibration per plan.
2. **`wham/usage` rate-limit headers** — does it return `x-ratelimit-*`? If so, respect them.
3. **SIWC token + `wham/usage`** — confirmed 401 by dsh-chatgpt-sub, but worth verifying with current API.
4. **Concurrent `wham/usage` calls from multiple DSH instances** — shared `~/.codex/auth.json` refresh race?
5. **Business/Enterprise monthly window** — `spend_control.individual_limit` uses USD, not tokens; carousel logic differs.

---

## 9. Key Source References

| # | Source | Location |
|---|--------|----------|
| 1 | `codex-rs/backend-client/src/client.rs` — `get_rate_limits_with_reset_credits()` | [GitHub](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client.rs) |
| 2 | `codex-rs/codex-backend-openapi-models/src/models/rate_limit_status_payload.rs` | [GitHub](https://github.com/openai/codex/blob/main/codex-rs/codex-backend-openapi-models/src/models/rate_limit_status_payload.rs) |
| 3 | `codex-rs/codex-backend-openapi-models/src/models/rate_limit_window_snapshot.rs` | [GitHub](https://github.com/openai/codex/blob/main/codex-rs/codex-backend-openapi-models/src/models/rate_limit_window_snapshot.rs) |
| 4 | `codex-rs/codex-api/src/rate_limits.rs` — header parsing | [GitHub](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/rate_limits.rs) |
| 5 | `codex-rs/codex-api/src/sse/responses.rs` — `TokenUsage` from SSE | [GitHub](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/sse/responses.rs) |
| 6 | `dsh-chatgpt-sub/lib/codex-quota.js` — refresh logic, `wham/usage` comment | [GitHub](https://github.com/SONGOAO25/dsh-chatgpt-sub/blob/main/lib/codex-quota.js) |
| 7 | `dsh-bottom-info-bar/lib/index.js` — `parseCodexWhamUsage()` | [GitHub](https://github.com/SONGOAO25/dsh-bottom-info-bar/blob/main/lib/index.js) |
| 8 | OpenAI Help: "Understanding ChatGPT and Codex shared usage limits" | [help.openai.com](https://help.openai.com/en/articles/20001625) |
| 9 | Codex CLI Issue #10869 — polling `wham/usage` every ~60s | [GitHub](https://github.com/openai/codex/issues/10869) |
| 10 | Codex CLI Issue #49214 — `wham/usage` response example | [GitHub](https://github.com/openai/codex/issues/49214) |

---

## 10. Final Recommendation for DSH Plugin

**Implement proactive carousel with server-truth pre-flight:**

1. **Auth:** Use Codex OAuth (device flow, client `app_EMoamEEZ73f0CkXaXp7hrann`) — store tokens
   in DSH credential store, **not** `~/.codex/auth.json` (avoids CLI contention).
2. **Quota check:** `GET /wham/usage` with Bearer `access_token` before **each user turn**
   (30s TTL cache).
3. **Switch logic:** At 85% (5h) or 90% (weekly) → rotate to next account; surface `reset_at` as
   "Available in X min".
4. **Degraded mode:** On `wham/usage` failure → optimistic sending + reactive rotation
   (local token counting rejected for v1).
5. **Persist:** Per-account `last_known_usage`, `last_known_reset_at`, `consecutive_failures` in
   plugin storage.
6. **UI:** Show active account, 5h/weekly bars, next reset countdown, carousel position.

This design respects the operator's requirement: **429 is an anomaly, not a trigger**; local
counting is fallback only (out of v1 scope); SIWC is excluded from quota tracking.


## 11. Implemented Consumption Contract — `wham/usage` (v0.1.x)

### Purpose

The plugin reads server-truth quota consumption for each ChatGPT (Codex)
account so routing reflects real backend usage across every client of a
subscription — not just this harness.

### Endpoint and request

- `GET https://chatgpt.com/backend-api/wham/usage` (constant
  `WHAM_USAGE_URL`, `src/usage-client.js`).
- Headers: `Authorization: Bearer <account OAuth access token>` (from the
  account's master credential) and, when recorded,
  `ChatGPT-Account-Id: <credential.accountId>` so backend-api scopes the
  reading to that account.
- Consumed by `getUsage()` with a ~5 s timeout (`USAGE_CLIENT_DEFAULTS`),
  a per-account cache (default 30 s) and the router's per-turn TTL cache
  (default 60 s, `usageTtlMs`).

### Observed response schema fields (consumed)

- `rate_limit.primary_window` / `rate_limit.secondary_window`, each with:
  - `limit_window_seconds` — mapped by `WINDOW_SECONDS`: `18000` → `5h`,
    `604800` → `7d`. Unknown durations are skipped (debug-logged), never
    fatal.
  - `used_percent` — number, percent of the window used; non-numeric or
    missing values skip that window.
  - `reset_at` — epoch seconds (×1000 → ms `resetAt`); missing/non-numeric
    → `resetAt: null`.
- `plan_type` — optional string; recorded as the account's plan for the
  default threshold table (autofill, never overwritten).
- `additional_rate_limits[]` — workspace limits; acknowledged but not
  routed on in v1 (debug-logged).

### Caveat

**Unofficial/unstable endpoint — schema may change without notice.** It is
ChatGPT's internal backend-api, not a supported public API; field names,
units and the window set can shift at any time. Code treats the payload as
untrusted: `parseWhamUsagePayload` returns `null` for anything it cannot
shape (non-object payload, missing `rate_limit`, no mappable windows).

### Degradation contract (exact fallback)

- A single failed or unparseable reading (`null` from `getUsage`) never
  blocks a request: that turn falls back to the optimistic send.
- The router counts consecutive unavailable reads; after
  `degradedAfterFailures` (default **3**) the carousel enters degraded
  (reactive-only) mode — no proactive checks, rotation on quota anomalies
  (429/QUOTA codes) only. The settings UI shows the "Reactive mode" badge
  with its hint.
- A successful reading clears the failure streak and the degraded flag,
  restoring proactive routing; disabling the `usageSourceEnabled` knob has
  the same degraded effect by design.

Contract coverage (T50 REL-01): `tests/usage-contract.js` pins this §11
degradation behavior with synthetic fixtures — timeout, malformed JSON,
HTTP 401/429/5xx, schema drift (unknown window duration, non-numeric
`used_percent`, missing `reset_at`, `additional_rate_limits` present) and
single-attempt semantics (one fetch per cache miss, no internal retry).

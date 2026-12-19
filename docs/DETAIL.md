# ChatGPT/Codex Rotation

ChatGPT/Codex Rotation turns several ChatGPT (Codex) subscriptions into a
single harness-visible connection: one pi-ai route with one credential row
(`llm-pi-ai/openai-codex`). Each account keeps its own master credential
record in the plugin's credential scope; the shared active record always
mirrors the active account, and the carousel rotates it between accounts
when usage caps are reached. Before each turn the plugin reads real
consumption from the ChatGPT backend (`wham/usage`, 5-hour and 7-day
windows), so rotation accounts for usage from every client of the same
subscription — CLI, web, desktop, API — not just this plugin; when that
endpoint is unavailable the carousel degrades to reactive-only rotation on
quota errors. Add, rename, reorder and remove accounts on the plugin's
Settings page, sign in through browser PKCE or device code, or import an
existing `~/.codex/auth.json`. Per-account rotation thresholds are entered
as remaining percent (plan defaults: 85% on the 5-hour window, 90% on the
7-day window), and the global knobs — `usageSourceEnabled`, `usageTtlMs`
and `degradedAfterFailures` — are edited in the Plugins page's
schema-driven settings form. All credentials stay inside your DSH profile;
nothing is sent anywhere else.
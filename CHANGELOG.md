# Changelog

All notable changes to `dsh-connect-xiaohuanxiong` are documented in this file.

## [0.1.6] - 2026-12-31

### Changed
- **DeepSeek Harness `0.4.0-rc.2` / `0.4.x` Compatibility**:
  - Widened `engines.dsh` and all `@deepseek-ai/dsh-*` `peerDependencies` / `devDependencies` ranges to `>=0.1.7-rc.1 <0.5.0-0`, preserving full backward compatibility with `0.3.x`.
  - Verified full ABI, UI slot, `__ModuleLoader__`, and `evaluatePluginCompatibility` compatibility against `@deepseek-ai/dsh@0.4.0-rc.2`.
  - Aligned runtime and development dependencies to `@deepseek-ai/schemastery@3.21.0`, `@deepseek-ai/cordis@4.3.0`, `@earendil-works/pi-ai@1.12.0`, and `@deepseek-ai/dsh-*@0.4.0-rc.2`.

## [0.1.5] - 2026-12-22

### Added
- **Rate-Limit Shield (`rateLimitShield`, default `true`)**:
  - Added per-account request pacing (`400ms`), local cooldown circuit-breaker (zero-traffic fail-fast `429` with `Retry-After` & `retry-after-ms` when remaining cooldown `> 15s`; abortable inline wait + single-flight half-open recovery probe when `<= 15s`), and progressive 429 backoff (`90s -> 180s -> 360s -> 600s` with ±15% jitter) honoring upstream `retry-after-ms`, `retry-after` (seconds / HTTP-date), `x-ratelimit-reset-after`, JSON body, and text hints.
  - Added a live `rateLimitShield` toggle in Settings and a per-account **Clear Cooldown** action (`POST /pool?action=clear-probe`).
- **Cooldown & Health Visibility in Composer & Settings UI**:
  - Updated the Composer points pill to switch into an amber live countdown indicator (`⏳`) while the active account is rate-limited, with quick-switch to healthy accounts and IAM token expiring warnings in the popover (`GET /points` now exposes secret-free health/IAM fields and `accountMode`; `GET /status` exposes `pool.earliestRetryAtMs` and `features.rateLimitShield`).
  - Added live cooldown countdowns and per-account clear-cooldown buttons in the Settings Account Pool section.

### Improved
- **SSE First-Frame Business Error Peek & Pool Resilience**:
  - Loopback shim now peeks the first SSE `data:` frame before committing HTTP 200 headers so HTTP 200 business errors (`200003` auth refresh, `200109` rate-limit failover) recover cleanly instead of producing empty replies, while seamlessly replaying healthy streams.
  - Distinguished model-scoped vs account-scoped `rate-limited` exclusions and added concurrent `inFlight` spreading in `rankPool` while preserving serial `lastRoutedAccountId` stickiness.
  - Prevented `AbortError`, `context_length`, and non-model `invalid_request` errors from poisoning `pool-state.json`, added `recordSuccess` probe self-healing, and skipped `fetchTurnPoints` on free (`0x`) models.
  - Ensured `resolveRoutingResult` / `resolveRoutingCandidates` never silently bypass hard exclusions (`excluded-by-user`, `below-credit-floor`, `out-of-credit`, `auth-failed`, `expired-iam`).
  - Extended `web-search` and `image-tool` with HTTP 200 biz-code (`200003`/`200109`) pool failover and per-account cooldown isolation in `image-tool`.

## [0.1.4] - 2026-12-18

### Added
- **Daily Free Points Reminder & Settings Focus Refresh**:
  - Highlighted when today's `dailyPoints === 0` in both the Settings card and the Composer points popover with a 1-click link to `https://xiaohuanxiong.com`.
  - Added 15s-throttled window focus / visibility auto-refresh to the Settings card so returning to DSH after completing manual CAPTCHA sign-in on web immediately updates the balance.
- **DSH `0.3.0-rc.4` Compatibility**:
  - Verified full runtime and manifest compatibility (`engines.dsh: ">=0.1.7-rc.1 <0.4.0-0"`) on DeepSeek Harness `0.3.0-rc.4`.

## [0.1.3] - 2026-12-18

### Added
- Added a subtle, non-intrusive GitHub Star link bar at the bottom of the Settings card (`XiaohuanxiongCard`) and a Star badge/note in `README.md`.

## [0.1.2] - 2026-12-17

### Added
- **Daily-Free-Points-First Pool Scheduling (`daily-first`)**:
  - Added configurable `poolStrategy` (`daily-first` default vs `sticky-balance`) in Settings and runtime pool routing.
  - `daily-first` prioritizes pool accounts with expiring `dailyPoints > 0` before spending persistent `rewardPoints`, and displays each member's `dailyPoints` alongside `availablePoints` in the pool table.
- **Unified Vault Single Source of Truth & Silent Desktop Multi-Account Capture**:
  - Unified `activeAccountId` under the local Vault (`credentials.json`) as the single source of truth so Settings UI, Composer popover, and CLI account switches never fight over stale settings state.
  - Enhanced silent Desktop `auth.json` synchronization to capture additional accounts automatically as you switch accounts in the SenseTime Xiaohuanxiong Desktop client without overwriting existing vaulted entries.
- **Periodic Background Model Catalog Refresh**:
  - Added `catalogRefreshHours` (`0` = manual only, `1`–`24` hours, default `6`) to periodically sync `/api/web/llm/v2/model_catalog` in the background so new models and time-bounded promo discounts stay up to date.
- **Bill-Matched Per-Turn Points Attribution & Prompt Composer Refresh**:
  - Improved per-turn points attribution with bill-matched deduction tracking.
  - Added throttled (15s) `window` `focus` and `document` `visibilitychange` refresh to the Composer points pill, plus `dailyPoints` and `rewardPoints` breakdown in the pill tooltip and popover account rows.

## [0.1.1] - 2026-12-17

### Added
- **Multi-Account Vault v2 & Organization Workspaces**:
  - Automatically migrates Vault v1 (`credentials.json`) to Vault v2 keyed by `${userId}:${officeIdentity}`, allowing multiple accounts as well as personal and enterprise (`X-Org-Code`) workspaces to coexist cleanly.
  - Supports adding, selecting, switching organizations, and removing individual accounts without clobbering other vaulted accounts or touching the local SenseTime Xiaohuanxiong Desktop client.
  - Added batch JSON account transfer (`export`, token-free `preview` with duplicate detection, and selective `import`), accepting array and `{accounts}` / `{data}` / `{records}` wrapper shapes while stripping `*_raw` fields.
- **Account Pool & Automatic Failover**:
  - Added `manual` vs `pool` routing modes backed by separate runtime state (`~/.dsh/xiaohuanxiong-vault/pool-state.json`).
  - In `pool` mode, requests transparently fail over across eligible accounts on upstream `429` / `401` / quota / server errors with sticky last-routed ordering (preserving prompt cache), credit floor checks, and per-outcome cooldowns; in `manual` mode, requests strictly stay on the selected account.
  - Added bounded-concurrency batch health probing (`test-all`) with latency and output TPS metrics; default probe model selection only chooses explicitly free (`0x` / `limited_free`) models and never silently falls back to a paid model.
- **Read-Only Points Overview & Turn Attribution**:
  - Added read-only balance (`/api/web/points/v1/balance`) and recent bill (`/api/web/points/v2/bills`) views in Settings and CLI, plus optional main-UI composer/dock points indicator with an account-switcher popover.
  - Added optional per-turn points attribution (`usage.xiaohuanxiongPoints`) via `/api/web/desktop/v1/sessions/{id}/points-consumed` and assistant message footer badges.
  - Note: Daily points check-in (`v2/daily-claim`) is CAPTCHA-gated by Xiaohuanxiong and intentionally remains manual on `https://xiaohuanxiong.com`.
- **Model Billing Multipliers, Promo Badges & Vision Toggles**:
  - Live `model_catalog` parsing now tracks `billing_multiplier`, `billing_effective_multiplier`, and time-bounded `billing_discounts` that revert cleanly after expiry.
  - Added model picker label badges (`XIAOHUANXIONG_MODEL_LABEL_PRIORITY = -109`, hybrid keyed/single slot coexistence) and per-model image input overrides (`auto` / `on` / `off`).
- **Native Web Search & Image Generation Tool**:
  - Added opt-in DSH `ctx.web` search provider backed by Xiaohuanxiong hosted MCP (`/api/web/mcp/web_search/v1/mcp`) with lazy session initialization, `404`/`400` re-init, `401` refresh retry, and safe `web.searchProvider` takeover & exact restoration on disable or uninstall.
  - Added opt-in `xiaohuanxiong_draw_image` agent tool supporting `/api/web/llm/v2/images/gen` (text-to-image) and `/api/web/llm/v2/images/edits` (multipart image-to-image), MIME sniffing, 30s failure cooldown, and temp output pruning.
- **Context Overflow Rescue**:
  - Added incremental duck-typed session compaction rescue (`window` and `body-bytes` modes) for oversized prompts.
- **Expanded Standalone CLI**:
  - Added `accounts`, `use <accountId>`, `remove <accountId>`, `points [--all]`, `pool test [--model <id>]`, `export <file>`, `import <file>`, and `search <query> [--count <n>]` commands while keeping `lib/bin.js` 100% peer-free.
  - Enhanced `doctor --json` and `status --json` with multi-account counts, active account ID, and read-only points summary.

## [0.1.0] - 2026-12-16

### Added
- Initial release connecting SenseTime Xiaohuanxiong (Raccoon) models to DeepSeek Harness (`dsh`).
- Four authentication methods: local Xiaohuanxiong Desktop `auth.json` auto-detection & import, QR code login, Browser loopback OAuth (`127.0.0.1`), and manual token verification (with IAM `200901` confirm and non-IAM token refresh).
- Local credential vault (`~/.dsh/xiaohuanxiong-vault/credentials.json`) with `0700`/`0600` permissions, atomic writes, and secret redaction.
- Live `/api/web/llm/v2/model_catalog` synchronization with 12-model offline fallback catalog.
- Local loopback OpenAI-compatible shim with four security gates, `raccoon_thinking_level` mapping, `X-Org-Code` org header support, SSE streaming, SenseNova XML pseudo-tool-call recovery, and DSH error classification.
- DSH Settings UI card and peer-free standalone CLI (`doctor`, `status`, `login`, `logout`).

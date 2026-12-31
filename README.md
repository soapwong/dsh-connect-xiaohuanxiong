<div align="center">
  <img src="./icons/dsh-connect-xiaohuanxiong-128.png" alt="dsh-connect-xiaohuanxiong" width="64" height="64" />
  <h1>dsh-connect-xiaohuanxiong</h1>
  <p>将 <strong>商汤小浣熊（SenseTime Xiaohuanxiong / Raccoon）</strong> 接入 <strong>DeepSeek Harness (<code>dsh</code>)</strong> 的模型与工具连接器插件</p>
  <p>Connects <strong>SenseTime Xiaohuanxiong (Raccoon)</strong> models, multi-account pool failover, read-only points overview, hosted web search, and image generation to <strong>DeepSeek Harness (<code>dsh</code>)</strong> via a local loopback OpenAI-compatible shim.</p>
  <p>
    <a href="https://github.com/soapwong/dsh-connect-xiaohuanxiong"><img src="https://img.shields.io/github/stars/soapwong/dsh-connect-xiaohuanxiong?style=social" alt="GitHub Stars" /></a>
    <a href="https://github.com/soapwong/dsh-connect-xiaohuanxiong/releases/latest"><img src="https://img.shields.io/github/v/release/soapwong/dsh-connect-xiaohuanxiong?label=release" alt="Release" /></a>
    <img src="https://img.shields.io/badge/dsh-%3E%3D0.1.7--rc.1%20%3C0.5.0--0-blue" alt="DSH Compatibility" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License" /></a>
  </p>
  <p>
    <a href="#快速上手">快速上手</a> ·
    <a href="#核心功能">核心功能</a> ·
    <a href="#支持模型一览">支持模型</a> ·
    <a href="#配置项说明">配置项</a> ·
    <a href="#命令行工具">命令行工具</a> ·
    <a href="#常见问题">常见问题</a>
  </p>
</div>

---

## 快速上手

### 1. 安装插件

在 **dsh-market** 中搜索 `dsh-connect-xiaohuanxiong` 一键安装，或通过命令行安装最新 GitHub Release 预构建包：

```bash
# 安装到当前默认配置环境
dsh plugin add https://github.com/soapwong/dsh-connect-xiaohuanxiong/releases/latest/download/dsh-connect-xiaohuanxiong.tgz

# 或指定安装到 desktop / web / headless 环境
dsh plugin --profile desktop add https://github.com/soapwong/dsh-connect-xiaohuanxiong/releases/latest/download/dsh-connect-xiaohuanxiong.tgz
dsh plugin --profile web add https://github.com/soapwong/dsh-connect-xiaohuanxiong/releases/latest/download/dsh-connect-xiaohuanxiong.tgz
```

> **提示**：更新或首次安装插件到 `desktop` 环境后，请**完全退出 DSH Desktop**（不要仅最小化到系统托盘）再重新启动，以便加载最新版宿主服务与前端卡片。

### 2. 登录与凭据导入

打开 DSH **设置 → 商汤小浣熊 (Xiaohuanxiong)**，任选以下一种方式即可开始使用：

- **自动识别本机桌面端（零配置）**：若本机已登录「商汤小浣熊」桌面客户端，插件会自动发现并读取其 `auth.json`，无需再次扫码。
- **微信/小浣熊扫码登录**：在设置页点击生成二维码，或运行 `dsh plugin exec dsh-connect-xiaohuanxiong login --qr`。
- **浏览器回环 OAuth 登录**：通过 `http://127.0.0.1:<port>/auth/callback` 完成授权。
- **手动粘贴 Token**：支持粘贴 `access_token`（及可选 `refresh_token`、`office_identity`）。

### 3. 选择模型开始对话

登录完成后，在 DSH 对话框模型选择器中选择 `商汤小浣熊 (Xiaohuanxiong)` 下的任意模型（默认推荐 `Raccoon-Work`、`DeepSeek-V4.1-Flash-1214` 或限免模型 `SenseNova-6.9-Flash`）。

---

## 核心功能

### 多账号保险库与企业空间（Vault v2）

- **独立安全存储**：凭据加密外置保存于 `~/.dsh/xiaohuanxiong-vault/credentials.json`（目录 `0700` / 文件 `0600` 原子写入 + 文件锁），绝不写入 `settings`、日志或前端接口。v1 旧版保险库会自动无损升级为 v2。
- **桌面端多账号静默捕获**：开启 `autoImportDesktop` 后，当你在商汤小浣熊桌面客户端切换不同账号登录时，插件会自动将新账号静默收录到保险库并去重（兼容 IAM `sub` 与 `/user_info` 用户 ID），且**不会抢占**你当前在 DSH 中手动选中的活动账号。
- **个人与企业组织共存**：按 `${userId}:${officeIdentity}` 隔离同一账号下的个人空间（`personal`）与多个企业组织空间（`X-Org-Code`），支持在设置卡片一键切换组织。
- **批量迁移（导入 / 导出）**：支持将多个账号导出为 JSON，导入时先返回**零 Token 明文**的脱敏预览（标注有效性与重复项），支持按条勾选导入，兼容裸数组与 `{"accounts": [...]}` / `{"data": [...]}` / `{"records": [...]}` 包装格式。

### 账号池调度与自动故障切换（Account Pool）

- **双路由模式**：
  - `manual`（手动模式）：严格锁定当前选定账号，绝不静默换号。
  - `pool`（账号池模式）：运行时状态独立保存在 `~/.dsh/xiaohuanxiong-vault/pool-state.json`，当上游返回 `429` 限流、`401` 鉴权失效、配额不足或 `502` 异常时，自动记录冷却时间并透明切换至下一个健康可用账号。
- **每日免费积分优先调度（`daily-first`，默认）**：
  - `daily-first` 会优先调度池内当日仍有 `dailyPoints`（每日免费积分，零点过期）的账号；当前粘性账号的每日积分耗尽后自动轮转到下一个有每日额度的账号，最后再消耗持久 `rewardPoints`。
  - 如需仅按总余额与粘性缓存调度，可在设置中切换为 `sticky-balance`。
- **限流保护与 SSE / 账号池弹性（`rateLimitShield`，默认开启）**：
  - 本地回环 Shim 支持自动解析上游 `Retry-After` / `retry-after-ms` / 响应体退避提示、单账号 400ms 发包节流、渐进退避（`90s → 180s → 360s → 600s` ±15% 抖动）与本地冷却熔断（剩余 `> 15s` 零流量快速返回 429，`≤ 15s` 行内等待并单飞半开探测），并支持在设置页单账号一键「清除冷却」。
  - 流式响应在写出 HTTP 200 头之前先预读首帧业务错误（如 `200003` / `200109`），自动触发 Token 刷新或账号池无缝故障切换；`AbortError` 与超长上下文错误不会污染账号池健康度，同时并发请求按 `inFlight` 自动分散、串行保持粘性。
  - 当活动账号处于冷却期时，主界面积分胶囊自动切换为琥珀色倒计时提示，浮层与设置页均展示各账号健康状态、倒计时及 IAM 临期提醒。
- **安全批测与额度下限**：
  - 支持设置 `poolCreditFloor` 积分下限及单账号移出/加入池。
  - 「测试全部账号」采用受控并发（测算延迟与输出 TPS），默认**只挑选目录中的免费模型**（`0x` / `limited_free`），若当前目录无免费模型且未显式指定模型，会诚实提示而不静默消耗付费积分。

### 积分只读总览、胶囊快切与单轮归因

- **只读积分与账单**：实时查询 `/api/web/points/v1/balance` 与 `/api/web/points/v2/bills`，展示可用积分、每日积分、奖励积分、月度/充值积分及近期消费账单。
- **主界面积分胶囊**：可选在输入框右侧（`composer`）或底部状态栏（`stats`）显示 `小浣熊 · <积分>` 胶囊；支持窗口聚焦 15 秒节流自动刷新，点击弹出所有账号余额列表并支持一键切号。
- **单轮消耗角标**：每轮对话完成后通过会话消耗接口与近期账单 `biz_id` 双重匹配（不阻塞流式输出），可选在助手消息底部展示本轮消耗积分。

### 实时模型目录、动态倍率与推理适配

- **动态目录与后台定时刷新**：自动拉取 `/api/web/llm/v2/model_catalog`（内置 12 款模型离线兜底），默认每 6 小时后台静默刷新一次（遇 `429` 自动退避），也可配置为 `1`–`24` 小时或 `0`（仅手动）。
- **实时倍率与活动过期评估**：在 DSH 模型选择器旁展示实时倍率（如 `0.2x`、`0.5x`、`1x`）与限时折扣/限免徽章；活动到期后按当前时钟自动恢复原倍率，不残留过期标签。
- **逐模型开关与识图覆盖**：支持逐模型启用/禁用，以及逐模型覆盖图像输入能力（`auto` / `on` / `off`）。
- **完整推理与工具链路**：精确映射 `raccoon_thinking_level`（`off` | `level_1`..`level_5`，对不允许关闭思考的模型自动保底 `level_1`）、支持多轮 `tool_calls` 与 `reasoning_content` 重放、SenseNova XML 伪工具调用恢复，以及超长上下文渐进压缩救援（Context Rescue）。

### 原生联网搜索与图像工具（可选开启）

- **联网搜索（`enableWebSearch`）**：接入小浣熊托管 MCP 搜索服务（`/api/web/mcp/web_search/v1/mcp`），支持自动会话初始化、`404` 会话过期重连与 `401` 刷新重试；开启时自动接管宿主 `web.searchProvider`，关闭或卸载时精确还原原有设置，不残留失效 Provider ID。
- **图像生成与编辑（`enableImageTool`）**：注册 `xiaohuanxiong_draw_image` 工具，支持 `/api/web/llm/v2/images/gen`（文生图）与 `/api/web/llm/v2/images/edits`（图生图 multipart），内置魔数 MIME 嗅探、失败 30 秒防刷冷却与临时目录清理。

---

## 支持模型一览

以下为内置兜底目录中的 12 款模型（登录后会自动从 `/api/web/llm/v2/model_catalog` 同步最新目录、倍率与限时活动）：

| 模型 ID | 显示名称 | 默认可见 | 上下文窗口 | 最大输出 | 识图 | 可关闭思考 (`can_disable`) | 基础倍率 |
|---|---|---|---|---|---|---|---|
| `raccoon-090dd3` | Raccoon-Work（默认） | 否（自动默认） | 1,000,000 | 100,000 | 支持 | 否（保底 `level_1`） | `1x` |
| `raccoon-19b265` | Raccoon-Work-260817-A | 否（隐藏变体） | 1,000,000 | 100,000 | 否 | 否（保底 `level_1`） | `1x` |
| `raccoon-405a1c` | Raccoon-Work-260817-B | 否（隐藏变体） | 1,000,000 | 100,000 | 否 | 否（保底 `level_1`） | `1x` |
| `sn-sensenova-6-9-flash` | SenseNova-6.9-Flash | 是 | 1,000,000 | 100,000 | 支持 | 是 | `0.5x`（常驻/活动限免） |
| `sn-sensenova-6-8-flash-lite` | SenseNova-6.8-Flash-Lite | 是 | 262,144 | 65,536 | 支持 | 是 | `0.5x`（常驻/活动限免） |
| `sn-qwen4-max` | Qwen4-Max | 是 | 1,000,000 | 100,000 | 支持 | 是 | `0.75x` |
| `sn-minimax-m4` | MiniMax-M4 | 是 | 1,000,000 | 262,144 | 支持 | 否（保底 `level_1`） | `1x` |
| `sn-glm-5-4` | GLM-5.4 | 是 | 1,000,000 | 100,000 | 支持 | 否（保底 `level_1`） | `1x` |
| `sn-kimi-k3-1-pro` | Kimi-K3.1-Pro | 是 | 1,000,000 | 100,000 | 支持 | 否（保底 `level_1`） | `1x` |
| `sn-glm-5-3-flash` | GLM-5.3-Flash | 是 | 1,000,000 | 100,000 | 支持 | 否（保底 `level_1`） | `0.2x` |
| `sn-deepseek-v4-1-flash-1017` | DeepSeek-V4.1-Flash-1017 | 是 | 1,000,000 | 100,000 | 支持 | 是 | `0.5x` |
| `sn-deepseek-v4-1-flash-1214` | DeepSeek-V4.1-Flash-1214 | 是 | 1,000,000 | 100,000 | 支持 | 是 | `0.5x` |

---

## 配置项说明

所有配置项均可在 DSH 设置面板实时生效，也可通过配置文件调整：

| 配置项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | `boolean` | `true` | 是否启用商汤小浣熊模型提供方 |
| `autoImportDesktop` | `boolean` | `true` | 自动识别、导入并静默捕获本机小浣熊桌面端登录态 |
| `authFile` | `string` | `""` | 显式指定桌面端 `auth.json` 路径（留空则按系统自动发现） |
| `accountMode` | `'manual' \| 'pool'` | `'manual'` | 账号调度模式：单号锁定或账号池自动故障切换 |
| `poolStrategy` | `'daily-first' \| 'sticky-balance'` | `'daily-first'` | 账号池调度策略：每日免费积分优先或粘性总余额优先 |
| `poolCreditFloor` | `number` | `0` | 账号池最低可用积分阈值，低于或等于该值时自动出池 |
| `rateLimitShield` | `boolean` | `true` | 开启限流保护：400ms 发包节流、渐进退避与本地冷却熔断（`>15s` 快速返回 429，`≤15s` 等待半开探测） |
| `poolTargetModelId` | `string` | `""` | 批量测活指定模型 ID（留空则仅自动选择免费模型） |
| `includeHiddenModels` | `boolean` | `false` | 是否公开隐藏的 `Raccoon-Work` A/B 变体模型 |
| `defaultThinkingLevel` | `'' \| 'off' \| 'level_1'..'level_5'` | `""` | 未指定推理强度时的默认思考档位（留空跟随模型目录默认） |
| `modelImageInput` | `Record<string, boolean>` | `{}` | 逐模型图像输入覆盖（`true` 强制开启，`false` 强制关闭） |
| `catalogRefreshHours` | `number` | `6` | 后台自动刷新模型目录周期（小时，`0` 禁用，`1`–`24` 有效） |
| `showCreditsInMainUi` | `boolean` | `true` | 是否在主界面显示积分胶囊 |
| `creditPosition` | `'composer' \| 'stats'` | `'composer'` | 积分胶囊位置：输入框右侧或底部状态栏 |
| `showTurnPoints` | `boolean` | `true` | 是否在助手消息底部显示本轮消耗积分 |
| `enableWebSearch` | `boolean` | `false` | 是否启用小浣熊托管 MCP 联网搜索并接管 `web.searchProvider` |
| `enableImageTool` | `boolean` | `false` | 是否注册 `xiaohuanxiong_draw_image` 文生图/图生图工具 |
| `trustedHosts` | `string[]` | `[]` | 允许访问插件同源状态接口的额外反向代理主机名列表 |

---

## 命令行工具

插件内置零宿主依赖（peer-free）的独立命令行工具，可通过 `dsh plugin exec` 直接运行：

```bash
# 环境、宿主心跳、多账号状态、积分摘要与在线连通性诊断
dsh plugin exec dsh-connect-xiaohuanxiong doctor
dsh plugin exec dsh-connect-xiaohuanxiong doctor --json
dsh plugin exec dsh-connect-xiaohuanxiong status
dsh plugin exec dsh-connect-xiaohuanxiong status --json

# 登录与添加账号（本机桌面端导入 / 终端扫码 / 浏览器 OAuth / 手动 Token）
dsh plugin exec dsh-connect-xiaohuanxiong login --import
dsh plugin exec dsh-connect-xiaohuanxiong login --qr
dsh plugin exec dsh-connect-xiaohuanxiong login --browser
dsh plugin exec dsh-connect-xiaohuanxiong login --token "<access_token>"

# 多账号管理与批量迁移
dsh plugin exec dsh-connect-xiaohuanxiong accounts [--json]
dsh plugin exec dsh-connect-xiaohuanxiong use <accountId>
dsh plugin exec dsh-connect-xiaohuanxiong remove <accountId>
dsh plugin exec dsh-connect-xiaohuanxiong export accounts.json
dsh plugin exec dsh-connect-xiaohuanxiong import accounts.json

# 只读积分查询、账号池测活与重置探测冷却
dsh plugin exec dsh-connect-xiaohuanxiong points [--all] [--json]
dsh plugin exec dsh-connect-xiaohuanxiong pool test [--model <modelId>] [--json]
dsh plugin exec dsh-connect-xiaohuanxiong pool reset

# 直接调用小浣熊 MCP 联网搜索
dsh plugin exec dsh-connect-xiaohuanxiong search "<query>" [--count 5] [--json]

# 清理插件自有保险库凭据（不影响小浣熊桌面客户端）
dsh plugin exec dsh-connect-xiaohuanxiong logout
```

---

## 架构、安全与诚实边界

```text
  DSH Host / PiAiAdapter
         │  (仅携带进程内随机 Bearer Token)
         ▼
  127.0.0.1:<ephemeral> Loopback Shim
         ├─ 4 道入口安全校验 (Host / Origin / timingSafeEqual Bearer / JSON 64 MiB 上限)
         ├─ 账号池排序与故障切换 (daily-first / sticky-balance, Vault v2 单一真相)
         ├─ raccoon_thinking_level 映射 & SenseNova 伪工具恢复
         ▼
  https://xiaohuanxiong.com/api/web/llm/v2/chat/completions
```

- **每日积分领取为半自动引导**：商汤小浣熊每日签到接口（`/api/web/points/v2/daily-claim`）受人机验证码（CAPTCHA）保护，因此本插件不会自动化破解或绕过验证码。当检测到当日 `dailyPoints` 为 `0` 时，设置页与输入框积分浮层会高亮提示「今日免费积分待领取」并提供一键跳转 [xiaohuanxiong.com](https://xiaohuanxiong.com)；在浏览器完成人工验证并切回 DSH 窗口时，插件会自动节流刷新最新余额。
- **DSH 版本兼容**：已在 **DeepSeek Harness `0.3.0-rc.2` ~ `0.4.0-rc.2`（`0.4.x`）** 实测通过（`engines.dsh: ">=0.1.7-rc.1 <0.5.0-0"`）。
- **零 Token 泄漏**：原始 `access_token` / `refresh_token` 仅存储于 `~/.dsh/xiaohuanxiong-vault/`，绝不写入 `settings`、日志、`/status` 响应或导入预览；`logout` 仅清理插件自有保险库，不会注销本机正在运行的商汤小浣熊桌面客户端。
- **IAM 凭据有效期**：桌面端或 OAuth 签发的 IAM Token（`iss` 以 `/iam` 结尾）有效期通常为 30 天且无 refresh 接口；过期后可重新导入本机桌面端或扫码/浏览器登录续期。
- **多插件共存设计**：模型选择器标签槽位优先级设为 `-109`（与 `dsh-connect-workbuddy` 的 `-105` 及 `qoder` 的 `-101` 错开），支持 `keyed` / `single` 宿主自动适配且绝不抢占 `shell.quota-notice`，可与其它 `dsh-connect-*` 插件同时安装在同一环境中。

---

## 常见问题

- **更新到新版后设置页仍显示旧界面或旧版本号？**
  `dsh plugin add` 只会更新磁盘上的插件文件。如果 DSH Desktop 正在运行，请彻底退出软件（包含托盘进程）后再重新打开。
- **桌面客户端切换了另一个小浣熊账号，插件会怎样处理？**
  开启 `autoImportDesktop` 后，插件会在读取账号列表时自动把新账号静默纳入 Vault v2 多号库，并保留你原本在 DSH 中手动选中的当前账号不被覆盖。
- **为什么「测试全部账号」有时会提示无法运行？**
  为防止批量测活静默消耗用户的付费积分，默认不指定模型时插件只会挑选目录中明确标注 `0x` 或 `limited_free` 的免费模型；当目录暂无免费模型时，需手动选择测活模型后才允许执行。
- **能否与 `dsh-connect-workbuddy` 等其他连接器插件一起安装？**
  可以。本插件使用独立设置命名空间、独立凭据库目录 `~/.dsh/xiaohuanxiong-vault/` 与独立槽位优先级 `-109`，实测可在同一 `desktop` 环境中共存。

---

## 开发与构建

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
pnpm run check:pii
```

完整版本变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

如果这个插件对你有帮助，欢迎给 [soapwong/dsh-connect-xiaohuanxiong](https://github.com/soapwong/dsh-connect-xiaohuanxiong) 点个 Star 支持一下。

## 开源协议

[MIT](./LICENSE)

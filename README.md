# dsh-connect-xiaohuanxiong

将 **商汤小浣熊（SenseTime Xiaohuanxiong / Raccoon）** 接入 **DeepSeek Harness (`dsh`)** 的模型与工具连接器插件。

Connects **SenseTime Xiaohuanxiong (Raccoon)** models, read-only points overview, multi-account pool failover, hosted web search, and image generation to **DeepSeek Harness (`dsh`)** through a local loopback OpenAI-compatible shim (`127.0.0.1`).

---

## 功能特性 / Features

- **多账号保险库与四种登录方式 / Multi-Account Vault v2 & Four Auth Modes**
  1. **本机桌面端自动识别、导入与多账号静默捕获 / Desktop Auto-Detect, Import & Silent Multi-Account Capture**：自动发现本机已安装的商汤小浣熊客户端（Windows `%USERPROFILE%\.office-raccoon\agent\config\auth.json`、macOS `~/Library/Application Support/office-raccoon/agent/config/auth.json`、Linux `~/.config/office-raccoon/agent/config/auth.json` 等路径）以及环境变量（`BOX_AGENT_AUTH_TOKEN`、`OFFICEV3_AUTH_TOKEN`、`RACCOON_ACCESS_TOKEN`、`RACCOON_TOKEN`）；开启自动同步后，在桌面客户端切换账号时会自动将新账号静默收录到插件多账号保险库，不覆盖已有账号。
  2. **扫码登录 / QR Code Sign-In**：在 DSH 设置面板或终端 CLI 生成官方登录二维码，每 2 秒轮询授权状态。
  3. **浏览器回环 OAuth 登录 / Browser Loopback OAuth**：通过 `http://127.0.0.1:<port>/auth/callback` 完成授权。
  4. **手动 Token 配置 / Manual Token**：支持粘贴 `access_token`（及可选 `refresh_token`、`office_identity`），自动校验 `/api/web/auth/v1/user_info`（兼容 IAM `200901` 确认流程）与非 IAM Token 到期自动续期。
  - **多账号与组织切换**：凭据独立保存在 `~/.dsh/xiaohuanxiong-vault/credentials.json`（Vault v2，v1 自动升级；`0700`/`0600` 权限 + 原子写入 + 文件锁），按 `${userId}:${officeIdentity}` 隔离个人账号与企业组织（`X-Org-Code`），支持批量 JSON 导出、无 Token 泄露预览与选择性导入。
- **账号池与自动故障切换 / Account Pool & Automatic Failover**
  - 支持 **手动模式（`manual`，严格锁定当前账号绝不静默切换）** 与 **账号池模式（`pool`）**，提供 **每日免费积分优先（`daily-first`，默认）** 与 **粘性余额优先（`sticky-balance`）** 两种调度策略：`daily-first` 会先消耗池内各账号当日过期的 `dailyPoints`，再动用持久 `rewardPoints`。
  - 账号池状态保存在 `~/.dsh/xiaohuanxiong-vault/pool-state.json`，在上游返回 `429` / `401` / 额度不足 / 服务端异常时自动切换至下一个健康可用账号。
  - 支持设置积分下限（`poolCreditFloor`）、按账号移出/加入池、批量健康测速（延迟与输出 TPS）；默认批测仅选择目录中的免费模型（`0x` / `limited_free`），绝不会在无免费模型时静默回退到付费模型。
- **积分只读总览与单轮消耗 / Read-Only Points Overview & Turn Points**
  - 只读查询可用积分、每日积分、月度/奖励/充值积分明细与近期账单（`/api/web/points/v1/balance`、`/api/web/points/v2/bills`）。
  - 可选在 DSH 主界面输入框或状态栏显示当前积分胶囊，点击弹出多账号余额与一键切换浮层；可选在每轮助手回复底部展示该轮消耗积分（`usage.xiaohuanxiongPoints`）。
- **实时模型目录、倍率徽章与逐模型识图开关 / Live Catalog, Multipliers & Vision Toggles**
  - 实时同步 `/api/web/llm/v2/model_catalog`（内置 12 款模型离线兜底），支持定时后台自动刷新（`catalogRefreshHours`，默认每 6 小时，`0` 为仅手动，支持 `1`–`24` 小时），并在模型选择器中展示实时有效倍率与限时折扣/限免徽章（限时活动到期自动恢复原倍率）。
  - 支持逐模型启用/禁用及图像输入覆盖（`auto` / `on` / `off`），完整映射 `raccoon_thinking_level`（`off` | `level_1`..`level_5`，对 `can_disable: false` 自动保底 `level_1`），支持 SenseNova XML 伪工具调用恢复与超长上下文渐进压缩救援。
- **小浣熊原生联网搜索与生图工具 / Native Web Search & Image Tool**
  - **联网搜索（可选开启 `enableWebSearch`）**：接入小浣熊托管 MCP 搜索服务（`/api/web/mcp/web_search/v1/mcp`），支持自动会话初始化、`404` 会话过期重连与 `401` 刷新重试；开启时接管宿主 `web.searchProvider`，关闭或卸载时精确还原原有设置，不残留失效 Provider ID。
  - **图像生成与编辑工具（可选开启 `enableImageTool`）**：注册 `xiaohuanxiong_draw_image` 工具，支持 `/api/web/llm/v2/images/gen`（文生图）与 `/api/web/llm/v2/images/edits`（图生图 multipart），内置图片格式魔数嗅探、失败 30 秒冷却与临时图片目录清理。

---

## 说明与边界 / Honest Notes

- **每日积分领取为手动操作**：商汤小浣熊的每日签到接口（`/api/web/points/v2/daily-claim`）受人机验证码（CAPTCHA）保护。本插件的积分模块严格保持**只读**，不会自动化领取或绕过验证码；如需每日领取积分，请直接访问 [xiaohuanxiong.com](https://xiaohuanxiong.com)。
- **安全与隔离**：原始 `access_token` / `refresh_token` 仅存储于 `~/.dsh/xiaohuanxiong-vault/`，绝不写入 `settings`、日志、前端状态接口或导入预览。退出登录仅清理插件自有保险库副本，不会注销本机正在运行的商汤小浣熊桌面客户端。
- **IAM 凭据有效期**：桌面端或 OAuth 签发的 IAM Token（`iss` 以 `/iam` 结尾）有效期通常为 30 天且无 refresh 接口；过期后可重新导入本机桌面端或扫码/浏览器登录续期。

---

## 安装 / Installation

在 `dsh-market` 搜索 `dsh-connect-xiaohuanxiong` 一键安装，或通过 CLI 从 GitHub Release 安装：

```bash
dsh plugin add https://github.com/soapwong/dsh-connect-xiaohuanxiong/releases/latest/download/dsh-connect-xiaohuanxiong.tgz
```

---

## 命令行工具 / Standalone CLI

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

# 只读积分查询与账号池批量测试
dsh plugin exec dsh-connect-xiaohuanxiong points [--all] [--json]
dsh plugin exec dsh-connect-xiaohuanxiong pool test [--model <modelId>] [--json]

# 调用小浣熊 MCP 联网搜索
dsh plugin exec dsh-connect-xiaohuanxiong search "<query>" [--count 5] [--json]

# 清理插件自有保险库凭据（不影响小浣熊桌面客户端）
dsh plugin exec dsh-connect-xiaohuanxiong logout
```

---

## 开发与构建 / Development

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
pnpm run check:pii
```

## 开源协议 / License

[MIT](./LICENSE)

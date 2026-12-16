# dsh-connect-xiaohuanxiong

将 **商汤小浣熊（SenseTime Xiaohuanxiong / Raccoon）** 模型接入 **DeepSeek Harness (`dsh`)** 的模型连接器插件。

Connects **SenseTime Xiaohuanxiong (Raccoon)** models to **DeepSeek Harness (`dsh`)** through a local loopback OpenAI-compatible shim (`127.0.0.1`).

---

## 功能特性 / Features

- **四种登录与凭据获取方式 / Four Authentication Modes**
  1. **本机桌面端自动识别与一键导入 / Auto-Detect & One-Click Import**：自动发现本机已安装的商汤小浣熊客户端（Windows `%USERPROFILE%\.office-raccoon\agent\config\auth.json`、macOS `~/Library/Application Support/office-raccoon/agent/config/auth.json`、Linux `~/.config/office-raccoon/agent/config/auth.json` 等路径）以及环境变量（`BOX_AGENT_AUTH_TOKEN`、`OFFICEV3_AUTH_TOKEN`、`RACCOON_ACCESS_TOKEN`、`RACCOON_TOKEN`）。当保险库尚无凭据且未主动退出时，支持自动静默复用本机登录态。
  2. **扫码登录 / QR Code Sign-In**：在 DSH 设置面板卡片或终端 CLI 直接生成官方登录二维码，每 2 秒自动轮询授权结果。
  3. **浏览器回环 OAuth 登录 / Browser Loopback OAuth**：无需注册自定义 URI Scheme，通过 `http://127.0.0.1:<port>/auth/callback` 完成浏览器一键授权。
  4. **手动 Token 配置 / Manual Token**：支持粘贴 `access_token`（及可选 `refresh_token`、`office_identity`），自动调用 `/api/web/auth/v1/user_info` 校验（兼容 IAM `200901` 确认流程）与非 IAM Token 到期自动续期。
- **本地凭据保险库 / Local Credential Vault**
  - 凭据独立保存在 `~/.dsh/xiaohuanxiong-vault/`（目录权限 `0700`，文件权限 `0600`，原子写入 + 跨进程文件锁），绝不写入 `settings`、前端浏览器或日志。
  - 退出插件登录仅清理插件自有保险库副本，不会注销本机正在运行的商汤小浣熊桌面客户端。
- **实时模型目录与离线兜底 / Live Model Discovery & Fallback Catalog**
  - 启动及刷新时实时同步 `https://xiaohuanxiong.com/api/web/llm/v2/model_catalog`，内置完整 12 款模型离线兜底目录（默认 `raccoon-090dd3` 以及 `sn-deepseek-v4-1-flash-1214`、`sn-qwen4-max`、`sn-glm-5-4`、`sn-kimi-k3-1-pro`、`sn-minimax-m4`、`sn-sensenova-6-9-flash` 等），精准保留上下文窗口（最高 1M）、最大输出 Token、图文多模态能力与思考档位声明。
- **完整协议桥接 / Full Wire Protocol Bridge**
  - 自动将 DSH 推理强度映射为网关唯一识别的顶层 `raccoon_thinking_level`（`off` | `level_1`..`level_5`，对 `can_disable: false` 的模型自动保底 `level_1`）并剥离 `reasoning_effort` / `thinking` / `enable_thinking`。
  - 支持企业组织身份头 `X-Org-Code`（当 `office_identity` 非 `personal` 时自动附带）、SSE 流式思考链（`reasoning_content`）、正文、工具调用（`tool_calls` + SenseNova XML 伪工具调用恢复）与非流式响应。
  - 完整适配 DSH 0.3.x（`pi-ai` 1.x `foldModernContext` 与图片请求预算 `REQUEST_IMAGE_BUDGETS`）及错误分类（`AUTH`、`QUOTA`、`RATE_LIMIT`、自动上下文压缩 `'prompt is too long: ...'`、`INVALID_REQUEST`、`SERVER`）。

---

## 安装 / Installation

在 `dsh-market` 搜索 `dsh-connect-xiaohuanxiong` 一键安装，或通过 CLI 从 GitHub Release 安装：

```bash
dsh plugin add https://github.com/soapwong/dsh-connect-xiaohuanxiong/releases/latest/download/dsh-connect-xiaohuanxiong.tgz
```

---

## 命令行工具 / Standalone CLI

插件内置零宿主依赖的独立诊断与登录 CLI，可通过 `dsh plugin exec` 直接运行：

```bash
# 环境、宿主心跳、本机凭据路径与在线连通性诊断
dsh plugin exec dsh-connect-xiaohuanxiong doctor
dsh plugin exec dsh-connect-xiaohuanxiong doctor --json

# 查看当前登录账号与模型目录状态
dsh plugin exec dsh-connect-xiaohuanxiong status
dsh plugin exec dsh-connect-xiaohuanxiong status --json

# 登录（支持一键导入本机桌面端、终端二维码扫码、浏览器 OAuth、手动 Token）
dsh plugin exec dsh-connect-xiaohuanxiong login --import
dsh plugin exec dsh-connect-xiaohuanxiong login --qr
dsh plugin exec dsh-connect-xiaohuanxiong login --browser
dsh plugin exec dsh-connect-xiaohuanxiong login --token "<access_token>"

# 清理插件自有凭据副本（不影响商汤小浣熊桌面端登录态）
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

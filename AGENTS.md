# AGENTS.md — opencode-codearts

本文件是后续编码代理在本仓库工作的项目级说明。开始修改前，先读本文件、`README.md`、`DESIGN.md` 和相关 `src/` 实现，避免重复踩坑。

## 1. 项目定位

- 把华为云码道 CodeArts 的模型接入 **opencode、ZCode、Claude Code**。
- 主体是**独立本地代理**；opencode 插件挂载方式已取消，旧入口代码仅保留兼容，
  不再维护或文档推荐。
- 默认监听 `127.0.0.1:17228`，与 opencode-deveco 的 `17128` 区分。
- OpenAI 基址：`http://127.0.0.1:17228/v2`。
- Anthropic 基址：`http://127.0.0.1:17228/anthropic`。
- **不依赖 magpie**；账号池优先（OAuth/AK-SK，网页控制台管理），环境变量/profile 只读兜底。
- **所有请求直连华为云**，不使用系统代理或第三方转发。
- opencode 自己的后台 service 与本代理是两件事：可以独立停用 opencode daemon，同时保留本代理的 systemd 服务。

当前版本：`1.3.8`。最近一次发布：`v1.3.8`。

## 2. 技术栈与硬约束

- Node.js ≥ 20，TypeScript，Vitest。
- `src/` 经 `tsc` 构建到 `dist/`；`dist/`、`scripts/`、`package-lock.json` 需要提交，直接 GitHub 安装依赖这些产物。
- 运行时代码只使用 Node/Bun 内置 `fetch`、WebCrypto 等能力，不随意增加运行时依赖。
  唯一例外：`sm-crypto-v2`（纯 JS SM4-GCM，Node/OpenSSL 不提供 SM4），仅在
  `CODEARTS_TRANSPORT_ENCRYPT=1` 的加密路径使用。
- `@opencode-ai/plugin` 仅用于插件入口的编译期类型检查，放在 `devDependencies`；
  独立代理部署（`npm install --omit=dev`）不安装它及其传递依赖。
- TypeScript 不使用 `any`；外部 JSON 用 `unknown` 和类型收窄处理。
- 异步 I/O 必须有错误反馈，不静默吞错；日志不得输出 AK/SK、Cookie、refresh token、Authorization 等敏感值。
- 不读取系统代理；检测到 `HTTP(S)_PROXY` 时固定 `NO_PROXY=*`。
- 不通过 SSH 登录或操作服务器；部署和线上操作由用户手动完成。

## 3. 关键目录与职责

| 文件 | 职责 |
| --- | --- |
| `src/proxy.ts` | 本地 HTTP 代理、请求归一化、签名转发、SSE 响应兜底、用量和状态接口 |
| `src/normalize.ts` | developer role、max tokens、tool_choice、reasoning_effort 归一化 |
| `src/anthropic-transform.ts` | Anthropic ↔ OpenAI 请求、响应、流式转换 |
| `src/gate.ts` | 并发上限、有界队列、冷却和取消 |
| `src/signing.ts` | SDK-HMAC-SHA256 签名，额外请求头也参与签名 |
| `src/transport-security.ts` | 可选 SM4-GCM 传输加密：P-256 密钥交换、请求加密、SSE 逐帧解密、明文回退 |
| `src/credentials.ts` | 凭据解析顺序和掩码 |
| `src/accounts.ts` | 多账号存储、迁移、CRUD（`accounts.json` 0600） |
| `src/account-pool.ts` | 每账号并发槽位、选择、热备冷却与切换 |
| `src/welfare.ts` | 福利中心每日签到、账号积分统计 |
| `src/auto-claim.ts` | 启动时及每 5 小时自动刷新 OAuth 凭证并签到（含停用账号） |
| `src/web-console.ts` | `/dashboard` 页面、控制台 API、CSRF/Host 校验 |
| `src/settings.ts` | 控制台运行设置（settings.json 0600）与有效值合并 |
| `src/config.ts` | 端点、端口、模型目录接口、默认参数、日志 |
| `src/builtin-models.ts` | 11 个内置模型的完整静态快照（2027-01-02，含 `model_mode`） |
| `src/models.ts` | 实时模型、快照、旧快照补全、用户模型合并 |
| `src/vision-routing.ts` | 文本模型遇新图片的视觉回落 |
| `src/http.ts` / `src/network-error.ts` | 直连 fetch、DNS/连接/超时/TLS 错误提示 |
| `src/oauth.ts` / `src/web-auth.ts` | TUI OAuth、web 凭据保存和刷新 |
| `src/plugin.ts` / `src/index.ts` | 旧插件入口（保留兼容，不再维护） |
| `src/proxy-cli.ts` / `src/daemon.ts` | 独立代理和可选 supervisor |
| `scripts/` | systemd、launchd、Windows 自启动脚本 |
| `src/*.test.ts` | Vitest 单元与代理集成测试 |

## 4. 常用命令

```bash
npm install
npm run typecheck     # tsc --noEmit
npm test              # Vitest，当前 159 项
npm run build         # 更新 dist/
npm run start:proxy   # 直接启动代理
npm start             # 可选 supervisor
npm run print-provider
```

登录：

- 浏览器打开 `http://127.0.0.1:17228/dashboard`，通过网页控制台登录/管理 OAuth 账号。
- `npm run login` 仍可从命令行发起 OAuth，并写入账号池（旧 `web-auth.json` 兼容保存）。

> 早期的可选每日签到（Cookie 导入 + systemd timer）已在 1.1.1 移除。现在的签到是
> 网页控制台的「一键签到」和自动签到：覆盖所有 OAuth 账号（包括 `enabled: false`
> 的账号），只有 OAuth 账号能签到；不要再加回自动 Cookie 签到脚本或 timer。

## 5. 凭据与运行环境

凭据解析顺序：

1. `accounts.json` 中启用中的账号（OAuth / AK-SK，按置顶 → 顺序）。
2. 进程环境 `CODEARTS_CLI_AK` / `CODEARTS_CLI_SK`。
3. `CODEARTS_ENV_FILE` 指定文件。
4. 当前 shell profile（zsh/bash/fish/sh，按实际 `$SHELL` 适配）。
5. 旧 `web-auth.json`（仅兼容兜底）。

可选 `CODEARTS_CLI_SECURITY_TOKEN` 用于临时 STS 凭据。

- AK/SK 环境变量不落盘；网页控制台录入的账号保存在
  `~/.config/opencode/opencode-codearts/accounts.json`（0600）。
- 旧 web 登录凭据 `web-auth.json`（0600）在首次启动时迁移为一条 OAuth 账号，
  并备份 `web-auth.json.bak`。
- `CODEARTS_DISABLE_PROFILE=1` 只关闭 profile 解析，不影响账号池或 web 登录兜底。
- `CODEARTS_ACCOUNTS_FILE` 可覆盖账号文件路径（测试用）；`CODEARTS_DISABLE_ACCOUNTS=1`
  关闭账号池读取（测试用，显式文件路径时仍生效）。
- 网页控制台的运行设置保存在 `~/.config/opencode/opencode-codearts/settings.json`
  （0600），覆盖并发、队列、冷却、Anthropic/视觉模型、日志级别、传输加密和自动签到；
  清除后回落到环境变量。`CODEARTS_PROXY_PORT` 不支持热改，仍需环境变量 + 重启。
- 自动签到默认开启：代理启动 5 秒后和之后每 5 小时执行，先刷新所有 OAuth 账号凭证，
  再读取签到状态，已签到的账号跳过；`CODEARTS_AUTO_CLAIM=0` 只作为环境变量兜底。

常用环境变量：

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `CODEARTS_PROXY_PORT` | `17228` | 本地端口 |
| `CODEARTS_MAX_CONCURRENCY` | `3` | 每个账号默认并发上限（网页可逐号覆盖） |
| `CODEARTS_MAX_QUEUE` | `3` | 排队上限，0 为不排队 |
| `CODEARTS_QUEUE_COOLDOWN_SEC` | `1` | 排队冷却秒数 |
| `CODEARTS_ANTHROPIC_MODEL` | `glm-5.3-flash` | Anthropic 模型映射 |
| `CODEARTS_VISION_MODEL` | `glm-5.3-flash` | 视觉回落模型 |
| `CODEARTS_TRANSPORT_ENCRYPT` | — | `1` 开启 SM4-GCM 传输加密（默认明文，失败回退） |
| `CODEARTS_AUTO_CLAIM` | `1` | 自动签到默认开关；`0` 关闭，网页设置优先 |
| `CODEARTS_LOG_LEVEL` | `info` | `debug` 查看详细日志 |

## 6. 本地 API 表面

- `POST /v2/chat/completions`：OpenAI Chat Completions。
- 同时兼容裸路径、`/v1/chat/completions`、旧 `/api/v2/chat/completions`，客户端迁移时不要再次误删这些别名。
- `POST /anthropic/v1/messages`：Anthropic Messages。
- `GET /models`、`/v2/models`、`/models/<id>`：模型目录和单个模型完整元数据。
- `GET /usage`：积分用量，含 `amount`（已用）与 `remaining`（剩余）。
- `GET /status`、`GET /health`：状态和存活检查。
- `GET /dashboard`：多账号网页控制台（`GET /` 302 到此）；`/api/console/*` 提供账号、
  OAuth 登录、积分/签到、启停/并发上限等 API（修改类请求需 CSRF token）。
  `POST /api/console/refresh` 一次性刷新所有 OAuth 凭证；`POST /api/console/claim`
  一键签到所有 OAuth 账号（含 `enabled: false`）。
  `PATCH /api/console/settings` 修改运行设置；`applySettings()` 即时应用日志级别、
  默认并发、队列/冷却、自动签到开关，其余设置按请求读取。
- 旧的 `GET /login`、`GET /logout` 已移除，登录统一走控制台（`npm run login` 仍可作为
  命令行 OAuth 入口）。

## 7. OpenAI 请求处理顺序

修改 `forwardChat` / `prepareOpenAIBody` 时保持以下语义：

1. 解析请求体，保留无法解析时的原始字节。
2. `developer` role → `system`。
3. `max_completion_tokens` → `max_tokens`。
4. `tool_choice` 对象 → 网关支持的枚举；强制工具时 `required` 并窄化 `tools`。
5. `reasoning_effort` 映射到 CodeArts 接受的 `low|high|max`。
6. **按模型 `limit.output` 截断 `max_tokens`**，避免 opencode 发 256000 被上游以 `InferHub.001001005.400` 拒绝。持久化模型缺少上限时，回退到内置目录。
7. 应用视觉回落。
8. 提取并校验会话 ID：
   - 优先请求头 `x-session-id`，也接受 `x-ot-session-id` / `user-session-id`；
   - opencode 没有合适请求头时，使用请求体 `prompt_cache_key`；
   - 最终映射为上游 `x-ot-session-id` 和 `user-session-id`，并通过 `extraHeaders` 纳入签名。
9. 设置全局 gate 上限为所有启用账号并发之和，进入 gate；再从账号池取一个有空闲槽位
   的账号，签名并直连上游。
   - 账号池优先置顶/顺序，跳过停用、失效和冷却中的账号；OAuth 到期前自动刷新。
   - 401/403、`APIG.0301`、签名失败、`TM.000010051`（无权调用模型）或会话配额耗尽时，
     冷却该账号并切换到下一个启用账号重试（每请求最多 2 次）。
   - `CODEARTS_TRANSPORT_ENCRYPT=1` 时按账号协商 P-256 会话密钥，SM4-GCM 加密请求体
     （base64 文本），用密文重新签名且只签基础头；失败自动回退明文。
10. 补齐 CodeArts CLI 风控/追踪头：`x-ot-trace-id`、`x-ot-span-id`、`x-snap-traceid`、
    `x-ot-session-id`、`x-ot-parent-session-id`、`user-session-id`、`x-session-affinity`、
    `x-ot-function: agent-tui`、`x-ot-client-type: CLI`、`x-ot-client-version: 26.12.8.5`、
    `plugin-name/version`、`ide-name/version`、`x-language`、`x-remote-origin-url`、`client-ip`、
    `user-msg-id`、`x-message-id`、`created-time`、`model-id`、`model-name`（非 ASCII 名做
    百分号编码，和 CLI 一致）。
    这些头必须参与签名；客户端没有 session 时使用进程级兜底 session。

## 8. 响应与 SSE 规则（高风险区域）

这些规则来自真实线上 bug，修改时必须保留并补测试。

### 8.1 reasoning-only 回填

openpangu 等模型可能把最终回答只写进 `reasoning_content`，`content` 为空，并带 `<|message_end|>`。

- 非流式：`content` 为空、`reasoning_content` 非空、无工具调用且 `finish_reason === "stop"` 时，把 reasoning 回填到 `content`。
- 流式：累计清理后的 content/reasoning，在 stop 结束且正文为空时，补一个正文 delta。
- 工具调用场景不要把 reasoning 错搬成正文。

### 8.2 控制符

- 从 content 和 reasoning 中清理 `<|message_end|>`。
- 不要让它进入客户端 UI 或后续历史。

### 8.3 缺失 finish_reason

- 上游在 `[DONE]` 或流结束前没有发 `finish_reason` 时，补 `stop`；已有工具调用则补 `tool_calls`。
- 这样避免 opencode 报 `OpenAI Chat stream ended without finish_reason` 并重试十次。

### 8.4 SSE 分帧

- 代理补出的正文块和 finish 块必须是**独立 SSE 事件**，以 `\n\n` 结束。
- 不得把两个 JSON 对象连续写进同一个 `data:` 事件；ZCode 会报 `Unexpected non-whitespace character after JSON`。
- 同时接受 CodeArts 的紧凑 `data:{...}` 与标准 `data: {...}`，以及两种 `[DONE]` 写法。
- 回归测试要逐事件拆分并 `JSON.parse`，不能只检查字符串包含关系。

### 8.5 上游 200 错误体

上游可能在 HTTP 200 的 SSE 中返回 `error_code` / `error_msg`。遇到空正文时先检查 `max_tokens`、tools 和原始错误体，不要仅凭 HTTP 200 判定成功。代理已统一识别 JSON/SSE 业务错误：`ModelArts.81001` 的 `Prompt length exceeds` 归一为 400 `prompt_too_long`（流式发独立 OpenAI `error` 事件），非流式请求收到 SSE 时转换为 Chat Completions JSON。

## 9. 并发与会话语义

- 每个账号默认 3 并发（`CODEARTS_MAX_CONCURRENCY` 可改默认值，网页可逐号设 1–16）。
- 账号满额自动分流到下一个启用账号；所有账号都满才进入有界队列（3）、1 秒冷却，
  队列满返回 `429 codearts_queue_full`。
- 上游 `TM.00001041` / 并发会话上限：该账号短暂避让并尝试换号；全部账号不可用才改写为
  `429 codearts_concurrency_limit`。
- 401/403/签名错误/`TM.000010051`：热备切换，冷却当前账号并重试下一个。
- OAuth 到期前自动刷新；refresh token 永久失败标记 `stale`，控制台提示重新登录。
- ZCode/opencode 的会话上下文由客户端通过 messages 携带；**切模型不等于客户端新建会话**。
- 如果代理不传上游会话 ID，连续切模型会被上游当成新会话，3 次后第 4 次 429。
- 同一会话必须复用上游 `x-ot-session-id` / `user-session-id`；不同会话仍受 3 会话额度限制。
- `/status`、`/models`、`/usage`、`/dashboard` 不占 chat 并发槽位。

## 10. 模型目录

- 内置 11 个模型，保留全部上游字段，包括 `model_desc`、`model_category`、`model_sku`、`provider`、`channel_source`、`credit`、`time_slots`、`intervals` 等。
- 优先实时 `/v1/model/builtin`，失败时使用静态目录和快照。
- 实时请求必须带签名头 `Agent-Type: PromptCenter` 和 `X-Language: zh-cn`，否则上游返回
  `TM.00001001 请求头Agent-Type为空`（26.11.21 起实测）。
- 快照位置：`~/.config/opencode/opencode-codearts/models.json`。
- `ModelInfo.upstream` 不得丢弃原始字段；`limit.output` 同时用于 token 截断。

## 11. 插件入口与自启动

- opencode 插件挂载方式已取消：不再发版验证 V1/V2 挂载，旧 `src/plugin.ts` / `src/index.ts`
  仅保留代码兼容；文档和部署只推荐独立代理 + provider 配置。
- 插件代码若保留，V1 导出 `{ id, server }`、V2 导出 `{ id, setup }`；不要新增依赖或功能。
- 主部署方式是 `opencode-codearts.service`（systemd user）。
- 远程服务器部署保持监听 `127.0.0.1:17228`，客户端用 `ssh -N -L 17228:127.0.0.1:17228 user@server`
  建立本地转发；OAuth 回调随机端口无法复用该隧道，远程签到/登录需在服务器本机完成或用 AK/SK。
  详见 README「服务器端使用（SSH 端口转发）」。
- opencode 后台 service 的停用状态在 `~/.config/opencode/service.json`，不要误改 `opencode.json`。
- 不留下独立插件 daemon。

## 12. 开发流程

1. 先读 `package.json`、README、DESIGN 和相关实现，确认当前行为。
2. 修 bug 先复现并写回归测试；新增兼容行为先写失败用例。
3. 只做需求范围内的最小修改，不顺便重构，不引入未要求的新依赖。
4. 修改 `src/` 后必须执行：

   ```bash
   npm run typecheck
   npm test
   npm run build
   ```

5. `dist/` 变化要与源码一起提交；CI（`.github/workflows/ci.yml`）会执行同样的
   typecheck/test/build，并校验 `dist/` 与源码一致。
6. 需要时重启服务并实测：

   ```bash
   systemctl --user restart opencode-codearts.service
   curl -s http://127.0.0.1:17228/status
   ```

7. 提交前检查 `git diff --check`、`git status` 和敏感信息。
- 不擅自提交、push、移动 tag 或创建 release；这些操作只在用户明确要求时执行。

## 13. 测试与实测要求

当前为 **159 项 Vitest 测试，20 个测试文件**。

除单元测试外，涉及客户端兼容时至少做以下实测：

- OpenAI 非流式与流式多轮，包含 assistant 历史。
- 工具调用、工具结果 follow-up。
- 同一上游会话连续切换 openpangu → glm → kimi → deepseek，确认无 429。
- openpangu reasoning-only 场景：正文非空、无 `<|message_end|>`、每个 SSE 事件可独立 JSON.parse。
- 大 `max_completion_tokens` 被截断到模型输出上限。
- opencode：基础对话、`shell` 工具调用、同会话多模型切换与上下文记忆。
- 12 模型矩阵：多轮、流式、工具调用和工具结果 follow-up。

实测结果要如实报告；provider 级测试与真实 UI 操作不要混为一谈。

## 14. 文档与发布

- 行为变化同步更新 `README.md` 和 `DESIGN.md`，测试数量保持准确。
- 常规发布流程：文档 → typecheck/test/build → commit → annotated tag → push main/tag → GitHub release。
- 版本号变更后必须重启服务并验证网页控制台版本：`/dashboard` 标题与
  `/api/console/state` 的 `version` 必须等于 `package.json` 的版本。控制台的
  `PLUGIN_VERSION` 在进程启动时读取 `package.json`，不会热更新；只用 `npm run build`
  而不重启，页面仍会显示旧版本。
- 重发同一版本只在用户明确要求时进行；不要擅自 force push 或移动 tag。
- 当前 `v1.3.8`：同步实时模型目录至 11 个模型，新增 `deepseek-v4.1-flash-1214`
  （`model_mode: ultimate`、支持图片、1,048,576 上下文、65,536 输出、`0.18x` / 错峰
  `0.09x`）；补齐 `deepseek-v4.1-flash-1017` 与 `speed` 的 `time_slots.windows` /
  `full_day` 字段。CodeArts CLI 仍为 `26.12.8.5`，无需升级。测试 159 项 / 20 文件。
- `v1.3.7`：修复上游 HTTP 200 业务错误被当作成功响应透传的问题；识别
  JSON/SSE 中的 `{text,error_code,error_msg}`，`ModelArts.81001` prompt 超长归一为
  `400 prompt_too_long`（ZCode 可据此触发压缩重试）；非流式请求收到 SSE 时转换为
  Chat Completions JSON，无法解析返回 502 `codearts_invalid_response`。测试 159 项 / 20 文件。
- `v1.3.6`：修复 Anthropic 混合 delta 丢失 reasoning/text、视觉回落忽略最新
  `tool_result` 截图、加密 SSE 仅识别 LF 分帧；SM4 明文回退收紧为仅明确 `ENCRYPT_*`
  错误，网络异常不再重放，并暴露降级状态。测试 156 项 / 20 文件。
- `v1.3.5`：同步 CodeArts CLI `26.12.8.5` 的 `x-ot-client-version` /
  `plugin-version` / `user-agent`；实测聊天协议、签名、密钥交换与 SM4-GCM 端点均无变化
  （新增的 `/v1/identity/tickets` 属 CLI 内部 OAuth 身份模块）。上游 `/v1/model/builtin`
  新增 `glm-5.4`（`model_mode: ultimate`、支持图片、1,048,576 上下文、65,536 输出、
  0.8x 倍率），静态快照更新为 10 个模型（2026-12-27）。测试 153 项 / 20 文件。
- `v1.3.4`：复核 CodeArts CLI 26.12.5 与上游 9 个模型，协议无需变化；同步静态
  快照中 `speed` 的倍率展示（0.08x~0.18x / 0.08x~0.12x），快照日期更新为 2026-12-26。
  测试 153 项 / 20 文件。
- `v1.3.3`：代理将上游内容审核错误 `InferHub.ModelArts.81011.403` 归一化为
  `400 codearts_content_filtered`（流式返回 OpenAI `error` 事件），保留 `error_msg`；
  不按限流处理，不触发账号切换。测试 153 项 / 20 文件。
- `v1.3.2`（重发）：网页控制台新增「刷新凭证」一次性刷新所有 OAuth 账号、自动签到
  （启动后及每 5 小时，先刷新凭证并检测，已签到跳过；含停用 OAuth 账号）、可用模型实时列表与
  `credit[].ratio_display` 计价倍率，以及右上角亮色/暗色模式切换；README 增加
  `loginctl enable-linger` 未登录开机自启说明并删除静态模型表。重发修正网页控制台账号积分
  显示为「—」的问题。测试 151 项 / 20 文件。
- `v1.3.1`（重发）：README 折叠 AK/SK 配置、移除 opencode 插件挂载用法（插件方式
  已取消，旧入口仅兼容）；新增服务器端 SSH 端口转发说明；网页控制台新增「运行设置」
  （并发/队列/冷却/Anthropic/视觉/日志/传输加密，写入 `settings.json`）和底部仓库链接；
  发布规则补充「重启后校验 `/dashboard` 版本号」。测试 145 项 / 19 文件。
- `v1.3.0`：新增多账号网页控制台（`/dashboard`）——OAuth/AK-SK 账号管理、独立启停/
  置顶/并发上限、积分与过期时间、一键签到；新增账号池热备切换与按账号并发分流；环境变量
  保留为只读兜底；移除 `/login` `/logout`；旧 `web-auth.json` 自动迁移。测试 140 项 / 18 文件。
- `v1.2.6`：`@opencode-ai/plugin` 从 `dependencies` 移到 `devDependencies`（仅类型
  检查，独立代理部署不安装）；新增 `.github/workflows/ci.yml`（Node 20/22 的
  typecheck/test/build + dist 同步检查）。无运行时行为变化。
- `v1.2.5` 同步 CodeArts CLI 26.12.5 的客户端版本头；协议、端点、SM4-GCM 与
  9 个模型目录均无变化（26.12.5 只新增 CLI 内部 `x-codeagent-silent` 头与
  `/api/v1/queue/wait/query` 排队查询，代理不需要）。
- `v1.2.4` README 新增 2026-12-13 实测的“实际模型详情”表（上游响应 id、公开仓库
  参数量/量化格式、真实输入上限与输出上限）。
- `v1.2.3` 同步 CodeArts CLI 26.11.33 的客户端版本头；协议与模型目录无变化。
- `v1.2.2` 同步 2026-12-02 上游模型目录：内置模型 12 → 9（`deepseek-v4.1-flash`、
  `openpangu-2.0-flash`、`openpangu-2.0-pro` 下架），并更新 DeepSeek-V4.1-Flash-1017 与
  智速模式的缓存价格/描述。CLI 仍为最新 26.11.21，协议无变化。
- `v1.2.1` 将上游模型级限流（`ModelArts.81101/81114`）归一化为可重试的
  `429 codearts_upstream_rate_limit`（带 `Retry-After`）。
- `v1.2.0` 新增可选 SM4-GCM 传输加密（`CODEARTS_TRANSPORT_ENCRYPT=1`，默认关闭）：
  P-256 密钥交换、base64 密文请求 + 重新签名、SSE 逐帧解密、明文自动回退。1.1.2 对齐
  CLI 26.11.21（版本头、`client-ip`、`model-name` 编码、`Agent-Type: PromptCenter`）；
  1.1.1 为 `/usage` 剩余额度版本；1.1.0 已包含 reasoning、finish、token、session 与
  CLI 风控头修复。
- 修改仓库 Description/Topics 使用 `gh repo edit`，也属于外部写入，需用户明确要求。

## 15. 已知坑速查

| 现象 | 优先检查 |
| --- | --- |
| 思考区有回复、正文为空 | reasoning-only 回填是否生效，原始 SSE 是否含 `<|message_end|>` |
| `ENCRYPT_DECRYPT_FAILED` | 加密请求体必须是 base64 文本，不能发原始二进制 |
| `ENCRYPT_REPLAY_DETECTED` | 同一 keyId + 密文被重复发送；每请求要新 iv/timestamp |
| 加密响应解密失败 | 帧顺序是 `base64(iv):base64(tag):base64(ciphertext)`，AAD 为 `keyId|帧序号` |
| 加密后签名 400 | 加密请求只签基础头（content-type/host/x-sdk-*/authorization），x-ot-* 不参与 |
| 两个 JSON 拼接解析失败 | 补出的 SSE 块是否以 `\n\n` 分隔 |
| opencode 重试十次 | 上游是否漏发 `finish_reason` |
| 切 3 次模型后 429 | 是否转发 `x-session-id` 或 `prompt_cache_key` |
| `InferHub.001001005.400` | `max_tokens` 是否超过模型 `limit.output` |
| ZCode `/v1/chat/completions` 404 | 本地 base 应为 `/v2`，同时保留 `/v1` 等别名 |
| opencode 自动标题为空 | 已知轻微问题，不影响主对话和工具链 |
| 华为 TLS/连接异常 | 检查残留系统/KDE 代理，项目要求直连 |
| Anthropic 流解析失败 | 检查紧凑 `data:` 和 Anthropic 转换层，不要只改 OpenAI 路径 |
| `TM.00001001`（模型目录 400） | 签名请求是否带 `Agent-Type: PromptCenter` 和 `X-Language` |
| `ModelArts.81101/81114`（不限模型） | 上游模型级限流（4/s、100/min、TPM），CLI 同样触发；代理已归一化为 `429 codearts_upstream_rate_limit` + `Retry-After`，不是代理问题 |
| `InferHub.ModelArts.81011.403` | 上游内容审核拒绝（`content filtered`），不是限流；代理归一化为 `400 codearts_content_filtered`，不会自动换账号或重试 |
| fetch 报 `Invalid character in header` | `model-name` 是否对中文模型名做了百分号编码 |
| CLI 升级 `EXDEV: cross-device link` | `/tmp` 是 tmpfs、`$HOME` 是 xfs，升级程序 rename 跨设备失败；wrapper 已设 `TMPDIR="$HOME/.cache/codeartsdoer-tmp"`，重装 CLI 后需重新加；应急用 `cp` 安装 `agentkernel` |

## 16. 完成定义（DoD）

- 回归测试覆盖问题，159 项或更新后的全部测试通过。
- 网页控制台 `/dashboard` 的版本号与 `package.json` 一致（重启服务后验证）。
- typecheck/build 通过，`dist/` 同步。
- 文档、测试计数、故障排查说明同步。
- 服务已重启并完成必要的真实请求验证。
- 无敏感信息泄露，无无关文件改动。
- 未经用户明确要求，不提交、不推送、不发版。

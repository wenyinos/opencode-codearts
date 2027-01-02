# CodeArts 代理设计说明

## 一、目标与非目标

**目标**

1. 用本地代理把华为云码道（CodeArts）模型接入 opencode 与 Claude Code。
2. 账号池优先（网页控制台管理的 OAuth / AK-SK），环境变量与 shell profile 作为只读兜底；
   不依赖 magpie。
3. 结构和 `opencode-deveco` 对齐：TypeScript + `src/` → `dist/` + 本地代理；
   同时提供 OpenAI 与 Anthropic 两套协议。
4. 代理默认 **17228**（deveco 是 17128），两者可并存。
5. 全程直连：不读系统代理；进程里存在 `HTTP(S)_PROXY` 时固定 `NO_PROXY=*`。
6. 网页控制台 `/dashboard` 提供多账号管理、积分/过期展示和一键签到。

**非目标**

- 环境变量 AK/SK 不落盘；网页控制台录入的账号保存在 `accounts.json`（0600）。
- 早期的自动 Cookie 签到已移除；现在只有网页控制台的手动签到（且仅 OAuth 账号）。
- 不实现 DevEco 专有的 `exitSessionQueue`、真实姓名/区域门禁。

## 二、总体架构

```
opencode / Claude Code
  │  OpenAI:    POST http://127.0.0.1:17228/v2/chat/completions
  │  Anthropic: POST http://127.0.0.1:17228/anthropic/v1/messages
  ▼
本地代理 CodeArtsProxy
  │  1. 从账号池取启用账号（OAuth / AK-SK），env/profile 兜底
  │  2. 协议转换 / 请求体归一化 / 视觉回落
  │  3. 按账号并发槽位（默认每号 3 个）+ 全局 gate
  │  4. SDK-HMAC-SHA256 签名（失败自动换号）
  │  5. 直连上游
  ▼
https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions
```

**独立代理是主用法**：代理自己运行，opencode 只需要 `provider.codearts`（由
`npm run print-provider` 生成），不需要把仓库加入 `plugin` 数组。

插件挂载方式已取消（不再维护或文档推荐）；`dist/index.js` 的 V1/V2 导出仅为旧安装兼容。
主用法始终是独立代理，`dist/index.js` 保留两种历史形态：

| 形态 | 导出 | 使用方 | 注入方式 |
| --- | --- | --- | --- |
| V1 | `{ id, server: Plugin }` | 较早的 opencode | `server` 返回 `config` hook，写 `config.provider.codearts` |
| V2 | `{ id, setup(ctx) }` | 当前 `PluginSupervisor` | `ctx.provider.transform(draft => draft.add({ info, models }))` |

V2 的 `setup` 会先检查 `ctx.provider.transform` 是否存在；V1 用 V1 形状的 ctx 调用
`setup` 时直接返回，由 `server` 负责。

## 三、认证：账号池优先 + 环境变量兜底

优先级：

1. `accounts.json` 中启用中的账号（OAuth / AK-SK），按置顶 → 存储顺序选择。
2. 进程环境变量 `CODEARTS_CLI_AK` / `CODEARTS_CLI_SK`。
3. `CODEARTS_ENV_FILE` 指定的文件。
4. 当前 shell 的 profile（按 `$SHELL` 排序）：
   - zsh：`.zshenv` → `.zprofile` → `.zshrc` → `.zlogin`
   - bash：`.bash_profile` → `.bashrc` → `.profile`
   - fish：`.config/fish/config.fish`
   - sh/dash：`.profile`
   - 每个列表最后都追加其他常见文件，避免 service 与终端 shell 不一致时漏掉变量。
5. 旧 `web-auth.json`（仅迁移前兼容）。
6. `CODEARTS_DISABLE_PROFILE=1` 可关闭第 3、4 步（测试使用）；不影响账号池。

profile **只读取不执行**，只匹配 `export KEY=value`、`KEY=value`、`set -gx KEY value`。
可选 `CODEARTS_CLI_SECURITY_TOKEN` 用于临时 STS 凭据；永久 AK/SK 不需要。

网页控制台（`src/web-console.ts`）管理账号：
- 页面顶部展示接入信息，右上角提供亮色/暗色模式切换（默认跟随系统，选择保存在 localStorage）；
  「可用模型」表格实时调用 `/models`（上游 `/v1/model/builtin`），
  显示模型 ID、名称、上下文、最大输出、计价倍率（`credit[].ratio_display`，悬停显示
  输入/缓存/输出价格）和图片能力，页面停留时每 5 分钟自动刷新，失败时回退缓存目录。
- OAuth：`startOAuthFlow()`（`CodeArts_Tui` + PKCE + DPoP）→ 本地回调 → STS
  `/v1/oauth2/tokens` → 保存 `accounts.json`，含 refresh token 与 DPoP 私钥，可自动续期。
- AK/SK：表单录入，0600 落盘；只用于聊天/积分，不能签到。
- 环境变量账号不落盘，作为只读虚拟账号 `env` 始终排在最后；旧 `web-auth.json`
  首次启动迁移为一条 OAuth 账号并备份 `web-auth.json.bak`。

> 实测 TUI OAuth 返回临时 AK/SK/ST + refresh token；福利中心签到需要
> `x-auth-token`（web/STS token）+ AK/SK 签名双要素，因此只有 OAuth 账号能签到。

自动签到（`src/auto-claim.ts`）在代理启动 5 秒后和之后每 5 小时执行一次：逐个刷新所有
OAuth 账号（包括 `enabled: false` 的账号）的临时凭证，再读取今日福利状态；`claimedToday`
为 true 的账号直接跳过，不调用 `/v1/ops/claim`。开关保存为 `settings.json` 的 `autoClaim`，
默认开启；`CODEARTS_AUTO_CLAIM=0` 只作为环境变量兜底。

## 四、请求签名

实现见 `src/signing.ts`，与华为 SDK 的 SDK-HMAC-SHA256 一致：

```
CanonicalRequest =
  HTTP_METHOD\n
  CanonicalURI（以 / 结尾）\n
  CanonicalQueryString\n
  CanonicalHeaders（小写、按 key 排序）\n
  SignedHeaders\n
  Hex(SHA-256(body))

StringToSign = "SDK-HMAC-SHA256\n" + X-Sdk-Date + "\n" + Hex(SHA-256(CanonicalRequest))
Authorization = "SDK-HMAC-SHA256 Access=<AK>,SignedHeaders=<...>,Signature=<...>"
```

- 固定签名头：`host`、`x-sdk-date`、`x-sdk-content-sha256`；POST 追加 `content-type`。
- 有 security token 时才发送 `x-security-token`。
- 签名头必须原样发送；代理使用 `Headers` 逐项写入，不额外改写已签名头的值。
- AK/SK 路径**不发送** `maas_type: benefit`。实测带上该头会被网关拒绝（`APIG.0101`）。
- 签名在拿到并发槽位之后进行，长时间排队不会让 `x-sdk-date` 过期。

### 风控与追踪头

`codearts run --print-logs --log-level DEBUG` 实测 CLI 26.12.8.5 会发送并签名以下头；代理逐一补齐：

CLI 26.12.8.5 相对 26.12.5 未改聊天协议头集合与端点（新增的 `/v1/identity/tickets`
属 CLI 内部 OAuth 身份模块，与代理无关）；代理同步版本头即可。

| 类别 | 头 |
| --- | --- |
| 追踪 | `x-ot-trace-id`（32 hex）、`x-ot-span-id`（16 hex）、`x-snap-traceid`（`<trace>_<span>`） |
| 会话 | `x-ot-session-id`、`x-ot-parent-session-id`、`user-session-id`、`x-session-affinity` |
| 客户端 | `x-ot-client-type: CLI`、`x-ot-client-version: 26.12.8.5`、`x-ot-function: agent-tui`、`client-ip` |
| 插件/IDE | `plugin-name: CLI`、`plugin-version: 26.12.8.5`、`ide-name: CLI`、`ide-version: ""` |
| 请求 | `user-msg-id`、`x-message-id`、`created-time`、`model-id`、`model-name`、`x-language: zh-cn`、`x-remote-origin-url` |

- 每次请求生成新的 trace/span、message id 和 created-time；`x-snap-traceid` 由二者拼接。
- `client-ip` 取本机第一个非回环 IPv4，兜底 `127.0.0.1`，与 CLI 的取值逻辑一致。
- `model-name` 按 CLI 的 `encodeModelName` 规则处理：已含 `%XX` 原样发送，否则
  `encodeURIComponent`（中文模型名直接发送会被 fetch 拒绝）。
- 客户端未提供会话 ID 时使用进程级兜底 `ses_...`，避免出现无会话的裸签名请求。
- 这些头全部通过 `extraHeaders` 进入 SDK-HMAC-SHA256 的签名范围。
- 明文模式下不发送 `X-Encrypt-Capable` / SM4 头；只在实际启用传输加密时发送
  `x-encrypt-*`（见下节），且加密请求的签名只覆盖基础头，与 CLI 一致。

### 传输加密（可选，1.2.0）

`CODEARTS_TRANSPORT_ENCRYPT=1` 时，`forwardChat` 走 `src/transport-security.ts`：

1. **密钥交换**：`POST /api/v1/security/key-exchange`，请求
   `{clientPublicKey, sessionId, timestamp}`，用 AK/SK 签名。CLI 的“SM2”实际是
   **ECDH P-256**；共享密钥经 SHA-256 后取前 16 字节作 SM4 key，`keyId` 由服务端返回。
2. **请求加密**：SM4-GCM，AAD = `${METHOD}|${pathname}|${timestamp}`；密文经 **base64**
   作为请求体（直接发二进制会被拒为 `ENCRYPT_DECRYPT_FAILED`），头为
   `x-encrypt-algo: sm4-gcm`、`x-encrypt-key-id`、`x-encrypt-iv`、`x-encrypt-tag`、
   `x-encrypt-ts`，`Content-Type: application/octet-stream`。加密后**用密文重新签名**，
   签名头只含基础头（`content-type`/`host`/`x-sdk-*`/`authorization`）。
3. **响应解密**：`X-Encrypt-Algo: sm4-gcm` 时按 SSE 帧解密，帧格式
   `base64(iv):base64(tag):base64(ciphertext)`，AAD = `keyId|帧序号`；解密后重新以
   `\n\n` 分帧交给现有 SSE 处理逻辑。
4. **回退**：仅密钥协商失败或上游明确返回 `ENCRYPT_*` 加密错误时清缓存并回退签名明文；
   普通 400/404/405/415 与不确定的网络异常不盲目重放，避免重复生成/扣费。降级时记录日志
   并返回 `x-codearts-transport: plaintext-fallback`。密钥缓存到到期前 5 分钟；相同密文
   重复发送会触发 `ENCRYPT_REPLAY_DETECTED`，因此每次请求都生成新 iv/timestamp。
   加密 SSE 按 CRLF / LF / CR 三种 SSE 帧边界分帧。
5. **依赖**：Node/OpenSSL 不含 SM4，使用 `sm-crypto-v2`（纯 JS，API 与 CLI 一致）。
   Anthropic 路径暂保持明文。

## 五、本地代理

`src/proxy.ts`，默认 `127.0.0.1:17228`，`CODEARTS_PROXY_PORT` 可覆盖。

| 路由 | 行为 |
| --- | --- |
| `POST /v2/chat/completions` | OpenAI 兼容：归一化 → 签名 → 转发；SSE 逐块透传（省略 `/v2` 或旧 `/api/v2`、`/v1` 前缀也可） |
| `POST /anthropic/v1/messages` | Anthropic Messages：转换 → 签名 → 转发；流式事件转换 |
| `GET /v2/models`（或 `/models`） | 实时拉 `/v1/model/builtin`，失败回退快照/静态目录；每个模型带全部上游字段 |
| `GET /models/<id>` 等 | 单个模型的完整记录（含 `upstream` 原始对象） |
| `GET /usage` | 签名 GET `/snap-manager/v1/statistics/plugin`，映射为积分窗口（含 `remaining` 剩余额度） |
| `GET /dashboard` | 多账号网页控制台；`GET /` 302 到这里 |
| `GET /api/console/state` | 账号、积分、过期时间、API Key、Base URL |
| `POST /api/console/oauth/start` / `GET .../oauth/status` | 启动/轮询 OAuth 登录 |
| `POST /api/console/accounts/aksk` / `PATCH/DELETE .../<id>` | 新增/启停/置顶/并发上限/删除 |
| `POST /api/console/refresh` | 一次性刷新所有 OAuth 账号凭证，并清空积分/签到状态缓存 |
| `POST /api/console/claim` | 一键签到所有 OAuth 账号（包括已停用账号） |
| `PATCH /api/console/settings` | 运行设置：默认并发/队列/冷却/模型/日志/传输加密/自动签到 |
| `GET /status` | `{ configured, ak, source, source_file, missing, base_url, anthropic_base_url, models, accounts }` |
| `GET /health` | `{ ok: true }` |

> 旧的 `GET /login`、`GET /logout` 已移除；登录统一走 `/dashboard`（`npm run login`
> 仍可作为命令行 OAuth 入口）。控制台页面要求 Host 为本机，修改类 API 必须带
> 页面注入的 CSRF token。

流式处理：

- 上游 SSE 原样 `res.write`；每收到一块重置 120 秒空闲计时器。
- 客户端断开（`res` close / `req` aborted）→ abort 上游请求。
- 上游头部等待也有 120 秒上限；网络错误返回 502 JSON。
- Anthropic 流使用 `openaiChatStreamToAnthropic` 转换，`onUpstreamChunk` 同样重置空闲计时器。

端口冲突：如果目标端口已被**本代理**的另一个实例占用（systemd 服务 + 手动 `start:proxy`），
`startProxy()` 会探测 `/status` 的 `provider` 字段并直接复用，不再让插件加载失败。

### 并发闸门与账号池

CodeArts 每个账号最多 3 个并发会话，第 4 个返回 400 `TM.00001041`。代理分两层：

- `src/account-pool.ts`：**按账号**的并发槽位（默认每号 3，网页可逐号调 1–16）。
  - 候选顺序：置顶 → `accounts.json` 顺序 → 环境变量兜底；
  - 跳过停用、`stale`、冷却中的账号；OAuth 到期前自动 `refreshWebCredential()`；
  - 账号满额自动分流到下一个；所有账号都满才排队（`CODEARTS_MAX_QUEUE`，默认 3），
    队列满返回 429 `codearts_queue_full`；
  - 401/403、`APIG.0301`、签名错误、`TM.000010051`（无权调用模型）→ 标记冷却并切换；
  - `TM.00001041`（会话配额耗尽）→ 该账号 30 秒避让并尝试换号；全部不可用才 429
    `codearts_concurrency_limit`。
- `src/gate.ts` 的 `ConcurrencyGate`：全局总闸，上限设为所有启用账号并发之和
  （单账号时仍等价于 3），负责队列/冷却/取消语义。
- 槽位在**上游响应完全结束**后才 `release()`，覆盖正常、流中断、fetch 失败所有路径。
- 元数据请求（`/status`、`/models`、`/usage`、`/dashboard`）不占并发槽位。
- 会话复用：客户端 `x-session-id` 或请求体 `prompt_cache_key` 会映射为上游
  `x-ot-session-id` / `user-session-id` 并参与签名；同一会话切换模型只占一个上游会话，
  避免切 3 次模型就把 3 个会话额度耗尽。
- OpenAI 与 Anthropic 两条路径共用账号池与闸门。

### 运行设置（网页控制台）

`src/settings.ts` 把控制台设置保存在 `settings.json`（0600），显式值覆盖环境变量，
清除后回落环境变量/默认值：

- 默认每账号并发、排队上限、排队冷却：保存后由 `CodeArtsProxy.applySettings()`
  即时应用到 `AccountPool` / `ConcurrencyGate`；账号自身的 `maxConcurrent` 仍优先。
- Anthropic 模型、视觉回落模型、传输加密：按请求读取，新请求立即生效。
- 自动签到开关：`applySettings()` 立即启动/停止进程内的 `AutoClaimScheduler`。
- 日志级别：`setLogLevelOverride()` 立即生效。
- 端口：只读展示，仍需 `CODEARTS_PROXY_PORT` + 重启。
- 传输加密只作用于 OpenAI `/v2/chat/completions`；Anthropic 兼容路径仍为签名明文。

### 直连策略

`src/http.ts` 不创建任何代理 dispatcher。Bun 的 `fetch` 会读 `HTTP(S)_PROXY`，因此检测到
代理环境时把 `NO_PROXY`/`no_proxy` 置为 `*`；Node 的 `fetch` 默认不读代理环境，此项无副作用。

## 六、协议转换与请求归一化

### OpenAI 路径

`src/normalize.ts` 修正网关不接受/会误读的形状：

- `developer` role → `system`。
- `max_completion_tokens` → `max_tokens`。
- `tool_choice` 对象 → 枚举；强制工具时 `required` + 窄化 `tools`。
- `reasoning_effort`：`none/minimal/medium/xhigh` → `low|high|max`
  （CodeArts 的 thinking 模型只接受这三档）。
- `max_tokens` 截断到模型的 `limit.output`（如 kimi 的 256000 → 65536），避免上游
  `InferHub.001001005.400`。
- 响应侧兜底：SSE 缺 `finish_reason` 时补 `stop` / `tool_calls`；最终回答只在
  `reasoning_content` 时回填 `content`；清理 `<|message_end|>` 控制符。

### 视觉回落

`src/vision-routing.ts`：

- 目录里 `modalities.input` 不含 `image` 的模型收到**新图片** → 改路由到
  `CODEARTS_VISION_MODEL`（默认 `glm-5.3-flash`）。
- 只有**历史图片**时 → 用文本占位符替换图片，模型不变。
- 未知模型不做处理，避免把自定义 provider 的模型改掉。

### Anthropic 路径

`src/anthropic-transform.ts`（移植自 deveco）双向转换：

- 请求：Anthropic `system` / `messages` / `tools` / `tool_choice` / `thinking` →
  OpenAI Chat Completions。
- 响应：OpenAI `message` / `tool_calls` / `reasoning_content` → Anthropic
  `content` blocks（text / thinking / tool_use）。
- 流：OpenAI SSE → Anthropic `message_start`、`content_block_*`、`message_delta`、
  `message_stop`；错误转为 Anthropic `error` 事件。同一 delta 同时含 reasoning/content/
  tool_calls 时按 thinking → text → tool 顺序输出全部 block，不能只保留工具调用。
- 视觉回落把最新 `tool_result`（Anthropic 转成 `role: "tool"`）图片视为当前 turn，
  只有落在最新 assistant 之前的历史图片才替换为占位符。
- **兼容 CodeArts 的紧凑 SSE**：上游写 `data:{...}`（冒号后无空格），解析器同时接受
  `data:` 与 `data: `，`[DONE]` 同理。
- Claude 模型名映射：请求里的模型若本身是 CodeArts 模型 id 就直接用；否则用
  `CODEARTS_ANTHROPIC_MODEL`（默认 `glm-5.3-flash`）。

## 七、上游错误归一化

- `TM.00001041` / 并发会话上限 → 429 `codearts_concurrency_limit`（Anthropic 侧为
  `rate_limit_error`）。
- 上下文超长（context length / too many tokens / OverLimit…）→ 原状态码 +
  `codearts_context_limit`，消息附上该模型的 context 窗口。
- HTTP 200 JSON/SSE 中的 CodeArts 业务错误 `{text,error_code,error_msg}` 不再当成功透传：
  `ModelArts.81001` 的 `Prompt length exceeds` 归一为 400 `prompt_too_long`，消息附模型
  上下文上限（ZCode 可据此触发压缩重试）；流式响应发出独立 OpenAI `error` SSE 事件。
- 非流式请求收到 SSE 响应时解析最终 `message` 并转换为标准 Chat Completions JSON；
  无法解析时返回 502 `codearts_invalid_response`。
- `InferHub.ModelArts.81011.403`（`content filtered`）→ 400 `codearts_content_filtered`；
  流式响应发出 OpenAI `error` SSE 事件，并保留上游 `error_msg`。不按限流处理，不切换账号。
- 其他上游错误保留状态码与正文；网络错误返回 502。

## 八、模型目录与用量

- `src/builtin-models.ts` 为 2027-01-02 的上游 `/v1/model/builtin` 11 模型静态快照，
  包含 `credit`、`time_slots`、`model_mode` 等全部原始字段；实时列表优先于静态快照。
- 实时来源：`GET /v1/model/builtin`（签名 GET，额外头 `Agent-Type: PromptCenter`、
  `X-Language: zh-cn`）。
- **保留全部上游参数**：`model_id`、`model_name`、`model_category`、`model_desc`、
  `model_sku`、`provider`、`channel_source`、`enable`、`display_enabled`、
  `context_window`、`max_tokens`、`supports_images`、`credit`（各输入/输出档价格与倍率）、
  `time_slots`（错峰时段）、`intervals`。原始对象放在 `ModelInfo.upstream`，不做裁剪。
- 映射到 opencode 的字段：`name`、`limit.context/output`、`attachment`、
  `modalities`、`tool_call`；其余字段通过 `upstream` 保留。
- 忽略 `enable === false` / `display_enabled === false`，按 `model_id` 去重。
- 快照：`~/.config/opencode/opencode-codearts/models.json`
  （`OPENCODE_CONFIG_DIR` 优先）。旧版本快照缺少的 `upstream` 会用静态目录补齐。
- 冷启动目录：`src/builtin-models.ts` 保存 `/v1/model/builtin` 的完整 12 模型快照，
  `src/config.ts` 由它生成 `CATALOG`。
- `GET /models` 把 `upstream` 展开到模型对象顶层；`GET /models/<id>` 返回完整记录；
  `print-provider` 生成的 provider 配置同样带 `upstream`（opencode 会忽略未知字段）。
- 用量：`usage.ts` 把 `usageTotalPackageCredit` 等积分桶映射为
  `{ plan, windows: [{ name, used, display, amount, limit, unit }] }`，总积分排第一，空桶丢弃。

## 九、守护与服务

**opencode 后台 service 与代理是两回事**：opencode v2 默认会拉起
`opencode.exe serve --service`，并可能在它里面加载插件、启动代理。本项目的部署方式是：

1. 停用 opencode 自己的后台 service：
   `opencode service set disabled true` + `opencode service stop`；
2. CodeArts 代理由 systemd user / launchd / Windows 启动项独立管理，登录即运行；
3. 不再使用 opencode 插件挂载；独立代理由 systemd/launchd/Windows 管理，登录即运行。
   旧插件入口代码仅保留兼容，不参与文档支持路径。

- `src/proxy-cli.ts`：独立代理入口（`npm run start:proxy`），处理 SIGINT/SIGTERM。
- `src/daemon.ts`：可选的 supervisor（`npm start`），用于没有 systemd/launchd 的场景
  （例如 Windows 或手动运行），不是 opencode 的后台进程。
- `scripts/opencode-codearts.service`：systemd user 服务（Linux 主用法）。
- `scripts/com.opencode-codearts.proxy.plist`：macOS LaunchAgent。
- `scripts/start-windows.ps1` / `stop-windows.ps1`：Windows 隐藏窗口 + supervisor。
- `scripts/install-autostart.sh` / `uninstall-autostart.sh`：Linux/macOS 一键安装/卸载自启动。
- `scripts/install-autostart-windows.ps1` / `uninstall-autostart-windows.ps1`：
  Windows 启动文件夹快捷方式。
- 安装脚本会把当前 `$SHELL` 写入服务环境，保证 AK/SK 的 shell profile 兜底可用；
  卸载脚本会同时清理早期版本遗留的 `opencode-codearts-signin.*` 单元。
- `src/print-provider.ts`（`npm run print-provider`）：输出 opencode 的 provider 配置，
  供“独立代理、不挂插件列表”的用法。
- **远程服务器**：代理仍监听 `127.0.0.1:17228`，客户端用
  `ssh -N -L 17228:127.0.0.1:17228 user@server` 建立本地转发；OAuth 回调使用服务器侧的
  随机端口，无法复用该隧道，因此远程 OAuth 登录/签到需在服务器本机完成，或使用 AK/SK。
  详见 README「服务器端使用（SSH 端口转发）」。

## 十、模块与文件

```
src/
├── index.ts              旧插件入口（保留兼容）
├── plugin.ts             旧 V1/V2 插件入口（保留兼容，不再维护）
├── proxy.ts              本地 HTTP 代理（OpenAI/Anthropic、闸门、签名、模型、用量、控制台路由）
├── config.ts             provider/端点/端口/静态目录/闸门参数/日志
├── credentials.ts        账号池 → env → CODEARTS_ENV_FILE → shell profile → 旧 web login
├── accounts.ts           多账号存储/迁移/CRUD（accounts.json 0600）
├── account-pool.ts       每账号并发槽位、选择、热备冷却/切换
├── welfare.ts            福利中心每日签到 + 账号积分统计
├── auto-claim.ts         启动/每 5 小时自动刷新凭证并签到（含停用账号）
├── web-console.ts        /dashboard 页面、控制台 API、CSRF/Host 校验
├── settings.ts           控制台运行设置（settings.json 0600）与有效值合并
├── oauth.ts              TUI OAuth（CodeArts_Tui + PKCE + DPoP）
├── web-auth.ts           旧单账号网页登录持久化、刷新、状态（迁移兜底）
├── login-cli.ts          npm run login（写入账号池 + 旧 web-auth）
├── gate.ts               全局并发闸门（上限 + 有界队列 + 冷却）
├── signing.ts            SDK-HMAC-SHA256（WebCrypto）
├── transport-security.ts 可选 SM4-GCM 传输加密（P-256 交换、请求加密、SSE 解密）
├── normalize.ts          OpenAI 请求体归一化
├── vision-routing.ts     文本模型遇图回落
├── anthropic-transform.ts Anthropic ↔ OpenAI 请求/响应/流转换
├── builtin-models.ts     /v1/model/builtin 的完整静态快照（全部字段）
├── models.ts             实时模型列表、快照、用户模型合并
├── usage.ts              积分用量映射
├── http.ts               直连 fetch + NO_PROXY 策略
├── network-error.ts      DNS/连接/超时/TLS 失败的可读提示
├── proxy-cli.ts          独立运行代理（npm run start:proxy）
├── daemon.ts             supervisor（npm start）
├── print-provider.ts     输出 opencode provider 配置
└── *.test.ts             vitest（159 项）
scripts/
├── opencode-codearts.service
├── com.opencode-codearts.proxy.plist
├── install-autostart.sh / uninstall-autostart.sh
├── install-autostart-windows.ps1 / uninstall-autostart-windows.ps1
└── start-windows.ps1 / stop-windows.ps1
```

## 十一、与 opencode-deveco 的对齐情况

| 维度 | opencode-deveco | opencode-codearts |
| --- | --- | --- |
| 运行形态 | 本地代理 + 插件 | 本地代理（插件挂载已取消，旧入口仅兼容） |
| 鉴权 | 浏览器登录 + jwtToken 文件 + Bearer | 多账号池（OAuth / AK-SK，网页管理）+ env 兜底 |
| 请求 | 注入 Bearer，无签名 | SDK-HMAC-SHA256 签名 |
| 代理端口 | 17128 | **17228** |
| 并发闸门 | `ConcurrencyGate`，默认 1 | 每账号默认 **3** + 全局 gate（总和） |
| 热备/分流 | 无 | 401/403/配额耗尽自动换号；账号满额分流 |
| 网页控制台 | 宿主设置卡片 | `/dashboard`（多账号、积分、过期、签到） |
| 队列/冷却/429 | 有 | 有（同名语义） |
| OpenAI 归一化 | 有 | 有（developer/max_tokens/tool_choice/effort） |
| 视觉回落 | 有 | 有（按目录 `supports_images`） |
| Anthropic Messages | 有 | 有（含紧凑 `data:` SSE） |
| 上下文/限流提示 | 有 | 有（context + TM.00001041） |
| 模型目录/快照 | 有 | 有 |
| 用量 | magpie hook | `GET /usage` |
| 守护/自启脚本 | systemd/launchd/Windows | systemd/launchd/Windows |
| 凭据存储 | jwt.json | 控制台账号 `accounts.json`（0600）；env AK/SK 不落盘 |
| 依赖 | undici（代理环境） | `sm-crypto-v2`（SM4-GCM）+ WebCrypto + 全局 fetch；`@opencode-ai/plugin` 仅 devDependencies 类型检查 |

**有意保留的差异**

- 不实现 DevEco 的 `exitSessionQueue`、真实姓名/区域门禁、`-DevEco` 模型别名。
- 不实现 magpie 的 `auth.usage` hook（opencode 没有该 hook），改为 `/usage` 接口。
- 不写 `small_model`（CodeArts 没有云端 task map；用户可自行指定）。

## 十二、测试

`npm test`（vitest，159 项）：

- 签名：SHA-256/HMAC 已知向量、canonical request 布局、固定时间戳的确定性、security token。
- 凭据：env 组合、掩码、zsh/bash/fish/sh 的 profile 顺序与 `set -gx` 解析。
- 账号：AK/SK 增删改、0600 权限、OAuth 去重、开关/置顶/并发上限、legacy `web-auth` 迁移。
- 账号池：每账号并发分流、队列满、停用/置顶、热备冷启、env 兜底、总容量。
- 签到/积分：活动筛选、`USER_LOGIN`/`CREDIT`、成功/已领/40001、AK-SK 不可签到、积分解析。
- 控制台：页面、state、CSRF/Host 校验、AK/SK 增删改、无 OAuth 时的签到提示、运行设置覆盖环境变量、设置校验。
- 模型：builtin 解析、VL/禁用过滤、去重、快照读写、旧快照补全、全部上游字段保留、用户配置合并。
- 用量：总积分优先、空桶丢弃、`limit - remain` 兜底、剩余额度（`remaining`）映射、业务错误码。
- 闸门：上限、排队、队列满、排队取消、冷却。
- 归一化：developer role、max_completion_tokens、tool_choice、reasoning_effort。
- 视觉回落：新图改路由、历史图剥离、视觉/未知模型不处理。
- Anthropic：请求/响应转换、thinking、tool calls、流式事件、紧凑 `data:` 解析。
- 传输加密：开关解析、key 有效期、SM4-GCM 请求往返（AAD/iv/tag）、P-256 协商派生、
  加密 SSE 逐帧解密；代理侧覆盖加密请求 + 加密响应 + 明文回退。
- 代理：`/status`、缺少凭据 401、移除 `/login`/`/logout`、签名转发、SSE 透传、实时模型、
  `/models/<id>`、用量、并发串行化、队列满 429、`TM.00001041` → 429、上下文超长提示、
  视觉回落、Anthropic、跨账号 401 热备切换、双账号并发分流。
- 响应归一化：reasoning-only 回填 `content`、`<|message_end|>` 清理、缺 `finish_reason`
  补 `stop` / `tool_calls`、`max_tokens` 截断到模型输出上限。
- 会话复用：`x-session-id` 优先、`prompt_cache_key` 兜底，两者都写入上游
  `x-ot-session-id` / `user-session-id`。
- 旧插件入口：V1 config hook 注入、用户 provider 保留、端口跟随（仅兼容，不再推荐）。
- 网络错误：DNS、连接拒绝、超时、TLS、连接中断的提示与 cause 链。
- supervisor：崩溃重启与退避。

真实环境冒烟（单测之外）：

- `GET /v1/model/builtin` → 200，11 个模型；
- `GET /models/GLM-5.2` → 含 `model_desc`、`model_category`、`credit`、`time_slots`、
  `upstream` 等全部字段；
- OpenAI chat（`stream:false` / `stream:true`）→ 200，SSE 正常；
- tool call → `finish_reason: "tool_calls"`，参数正确；
- `GET /usage` → 体验版积分窗口（`amount` 已用、`remaining` 剩余）；
- Anthropic 非流/流式/thinking → 转换正常；
- `opencode models --standalone` → `codearts/<model>` 出现；
- 仅 provider 配置（无 plugin 数组）→ `codearts/<model>` 出现；
- opencode v2.3.2：glm/openpangu 基础对话、`shell` 工具调用、同会话
  `glm → openpangu → kimi → deepseek` 均正常且上下文共用；
- ZCode provider 级：openpangu 原始 reasoning-only 请求已回填正文；同会话 4 模型切换
  全部 200，无 429；
- `GET /dashboard` → 200，页面含账号表、一键签到、API Key / Base URL；`GET /` 302；
  `/api/console/state` → 账号积分/过期时间；无 CSRF 的写请求 403；
- OAuth 登录（`CodeArts_Tui` + PKCE + DPoP）→ 保存到 `accounts.json`；旧
  `web-auth.json` 启动时迁移为 OAuth 账号；
- 清空账号后，`/status` 显示 env 兜底账号，`/models` 实时列表正常；
- 一键签到：OAuth 账号逐号领取；AK/SK 账号返回“不支持签到”；
- 账号池：两个账号各 1 并发时两个请求都 200；首个账号 401 时自动切到第二个。

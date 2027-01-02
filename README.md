# opencode-codearts

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
![no magpie](https://img.shields.io/badge/magpie-not%20required-lightgrey)
![tests](https://img.shields.io/badge/tests-153%20passing-success)

把[华为云码道 CodeArts（代码智能体）](https://www.huaweicloud.com/product/codearts.html)
的模型接入 opencode / Claude Code：

- **多账号 + 网页控制台**：打开 `http://127.0.0.1:17228/dashboard`，可添加多个 OAuth
  账号和 AK/SK 账号；每个账号独立启停、置顶、设置并发上限，并显示剩余积分、过期时间、
  今日签到状态。右上角「刷新凭证」一次刷新所有 OAuth 账号的临时凭证，并同步刷新积分与
  签到状态。环境变量 / shell profile 作为只读兜底账号。
- **热备切换**：某个账号返回 401/403、签名失败或会话配额耗尽时，自动切换到下一个启用
  账号重试；OAuth 账号到期前自动刷新，刷新永久失败才标记为需重新登录。
- **控制台运行设置**：默认并发、排队上限、冷却、Anthropic/视觉模型、日志级别、传输加密
  开关都能在网页里改，保存到 `settings.json` 并对新请求生效；端口需改环境变量并重启。
- **一键签到**：控制台上的按钮会遍历所有 OAuth 账号（包括已停用的账号），串行领取福利中心
  每日签到，逐号显示「成功 +积分 / 今日已领 / 失败原因」。
- **自动签到**：默认开启；代理启动时以及之后每 5 小时，先刷新所有 OAuth 账号凭证，再检查
  今日签到状态，只有未签到的账号才会调用领取接口。可在网页「运行设置」里关闭。
- **本地代理**：默认 `127.0.0.1:17228`，同时提供 OpenAI 与 Anthropic 两套接口。
- **直连**：不读取系统代理；进程里存在 `HTTP(S)_PROXY` 时固定 `NO_PROXY=*`。
- **凭据处理**：AK/SK 不落盘到环境变量；控制台账号保存在 `accounts.json`（0600），
  旧的单账号 `web-auth.json` 会自动迁移。
- **并发分发**：每个账号默认最多 3 个并发会话（可逐号调整 1–16），该账号满额后自动
  分流到其他账号；所有账号都满时才排队/429。
- **会话复用**：ZCode 的 `x-session-id` 与 opencode 的 `prompt_cache_key` 会映射到上游
  `x-ot-session-id` / `user-session-id`；同一会话切模型不会重复占用 3 个上游会话。
- **响应兜底**：openpangu 把最终回答写进 `reasoning_content` 时自动回填正文；清理
  `<|message_end|>`；上游缺 `finish_reason` 时补 `stop` / `tool_calls`。
- **token 上限**：按模型声明的输出上限截断 `max_tokens`，避免 opencode 发 256000 被上游拒绝。

## 前置条件

- Node.js ≥ 20
- 华为云账号：可在网页控制台用 OAuth 登录，或准备 AK/SK（二选一）：
  <https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0026.html>
- 可选：opencode ≥ 1.0 或 Claude Code

## 配置 AK/SK（可选）

<details>
<summary>展开查看 AK/SK 环境变量与 shell profile 兜底配置</summary>

官方文档中的变量名就是本代理使用的变量名：

```bash
export CODEARTS_CLI_AK="Access Key Id"
export CODEARTS_CLI_SK="Secret Access Key"
```

- **zsh**：写入 `~/.zshrc`
- **bash**：写入 `~/.bashrc`
- **fish**：`set -gx CODEARTS_CLI_AK "..."`、`set -gx CODEARTS_CLI_SK "..."` 写入 `~/.config/fish/config.fish`

改完后 `source` 对应文件，或重开终端。可以先验证码道 CLI 本身：

```bash
codearts models
```

**shell profile 兜底**

代理进程可能由 systemd / opencode 后台 service 启动，环境里没有你终端导出的变量。
这时会读取当前 shell 的 profile：

| `$SHELL` | 读取顺序（先当前 shell，再其他常见文件） |
| --- | --- |
| zsh | `.zshenv` → `.zprofile` → `.zshrc` → `.zlogin` → `.profile` → `.bash_profile` → `.bashrc` |
| bash | `.bash_profile` → `.bashrc` → `.profile` → `.zshrc` → `.zshenv` |
| fish | `.config/fish/config.fish` → `.profile` → `.bashrc` → `.zshrc` |
| sh / dash | `.profile` → `.bash_profile` → `.bashrc` → `.zshrc` → `.zshenv` |

支持 `export KEY=value`、`KEY=value` 和 fish 的 `set -gx KEY value`。只读取、不执行 profile，
也只提取这两个变量。

- 指定其他文件：`export CODEARTS_ENV_FILE=/path/to/file`
- 关闭兜底：`export CODEARTS_DISABLE_PROFILE=1`

</details>

### 认证优先级（账号池优先，环境变量兜底）

1. 控制台里**启用中**的账号，按「置顶 → 顺序」选择（OAuth / AK/SK 各自独立开关）。
2. 进程环境变量 `CODEARTS_CLI_AK` / `CODEARTS_CLI_SK`。
3. shell profile（上一节）。
4. 旧版单账号 `web-auth.json`（仅迁移前兜底）。

OAuth 账号保存在 `~/.config/opencode/opencode-codearts/accounts.json`（0600），
包含临时 AK/SK/ST、refresh token 和 DPoP 私钥；到期前自动刷新。旧的
`web-auth.json` 会在首次启动时迁移为一条 OAuth 账号并备份为 `web-auth.json.bak`。

> 早期的可选每日签到（Cookie 导入 + systemd timer）已在 1.1.1 移除；现在改为网页控制台
> 里的手动「一键签到」，仍然只支持 OAuth 账号（福利接口需要 web token + AK/SK 签名）。

## 用法：独立本地代理

代理自己跑起来后，只要在 opencode（或任意 OpenAI 兼容客户端）里声明 provider 即可。
opencode 插件挂载方式已取消，不再作为文档支持路径。

```bash
cd /path/to/opencode-codearts
npm install
npm run build

# 停用 opencode v2 自己的后台 service，避免它常驻并托管插件代理
opencode service set disabled true
opencode service stop

# 前台运行，便于看日志：
npm run start:proxy
# 或带崩溃自动重启的 supervisor（没有 systemd 时使用）：
npm start
```

另开终端确认：

```bash
curl http://127.0.0.1:17228/status
curl http://127.0.0.1:17228/models
```

生成 opencode provider 配置并合并到 `~/.config/opencode/opencode.json`：

```bash
npm run print-provider
```

输出形如：

```json
{
  "provider": {
    "codearts": {
      "name": "CodeArts",
      "npm": "@ai-sdk/openai-compatible",
      "api": "http://127.0.0.1:17228/v2",
      "env": [],
      "options": { "apiKey": "opencode-oauth-dummy-key", "baseURL": "http://127.0.0.1:17228/v2" },
      "models": { "GLM-5.2": { "...": "..." } }
    }
  }
}
```

ZCode / 其他 OpenAI 兼容客户端：Base URL 填 `http://127.0.0.1:17228/v2`
（实际请求为 `/v2/chat/completions`）。Anthropic / Claude Code 用
`ANTHROPIC_BASE_URL=http://127.0.0.1:17228/anthropic`。代理同时兼容省略 `/v2`、
旧 `/api/v2` 前缀和 `/v1` 前缀的路径。

把 `provider.codearts` 合并进现有 `opencode.json`，重启 opencode：

```bash
opencode models | grep codearts
opencode run "你好" -m codearts/GLM-5.2
```

### 开机自启

一键安装/卸载（脚本会按当前仓库路径和 `node` 路径生成配置）：

```bash
# Linux（systemd --user）/ macOS（launchd）
bash scripts/install-autostart.sh
bash scripts/uninstall-autostart.sh
```

```powershell
# Windows（登录时启动；另有 start/stop 手动脚本）
powershell -ExecutionPolicy Bypass -File scripts\install-autostart-windows.ps1
powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart-windows.ps1
powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1
powershell -ExecutionPolicy Bypass -File scripts\stop-windows.ps1
```

也可以手动使用 `scripts/` 下的模板：

- `opencode-codearts.service`（Linux systemd user）
- `com.opencode-codearts.proxy.plist`（macOS LaunchAgent）
- `start-windows.ps1` / `stop-windows.ps1`（Windows 隐藏窗口 + supervisor）

安装后确认：

```bash
systemctl --user status opencode-codearts
curl http://127.0.0.1:17228/status
```

> **云服务器/无登录开机自启**：Linux 的 systemd `--user` 服务默认只在用户登录后启动。
> 如果希望服务器**未登录也随开机运行**（自动签到也会随服务执行），需要为服务用户开启
> lingering：
>
> ```bash
> sudo loginctl enable-linger "$USER"
> loginctl show-user "$USER" -p Linger   # 应输出 Linger=yes
> ```
>
> 开启后无需保持 SSH 登录，系统启动后 systemd 会自动拉起该用户的服务；关闭用
> `sudo loginctl disable-linger "$USER"`。

如需恢复 opencode 自己的后台 service：

```bash
opencode service unset disabled
opencode service start
```

## Claude Code / Anthropic 客户端

代理同时实现 Anthropic Messages API：

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:17228/anthropic
export ANTHROPIC_API_KEY=opencode-oauth-dummy-key
export ANTHROPIC_MODEL=glm-5.3-flash

claude
```

- 路由：`POST /anthropic/v1/messages`（流式/非流式）。
- 支持 thinking、tool use、图片；thinking 的 `reasoning_effort` 会归一化为 CodeArts 接受的
  `low|high|max`。
- Claude 模型名会映射到 CodeArts 模型：`CODEARTS_ANTHROPIC_MODEL`（默认 `glm-5.3-flash`）。
  也可以直接把 `ANTHROPIC_MODEL` 设为 CodeArts 模型 id（如 `GLM-5.2`）。
- 响应的 `model` 字段回显上游模型 id，与 deveco 行为一致。

## 模型与上下文

### 实际模型详情（2026-12-13 实测，2026-12-27 补充 glm-5.4，2027-01-02 补充 deepseek-v4.1-flash-1214）

`/models` 和网页控制台显示的 `context` / `output` 是产品目录口径，不等于上游硬限制。
下表用 AK/SK 直连 `/api/v2/chat/completions`（绕过代理的 `max_tokens` 截断）实测真实
输入上限，并用 ModelScope 的官方模型卡、`config.json` 与 safetensors 统计核对参数：

| 请求 id | 上游响应 `model` | ModelScope 模型卡 | 总参数 | 权重格式 | 实测输入上限 | 输出 |
| --- | --- | --- | ---: | --- | ---: | ---: |
| `GLM-5.2` | `glm-5.2` | [ZhipuAI/GLM-5.2](https://modelscope.cn/models/ZhipuAI/GLM-5.2) | 753.3B | BF16 | 307,200 | 131,072* |
| `openpangu-2.1-pro` | `openpangu-2.1-pro` | 无公开模型卡（2.0-Pro 为 541.5B） | — | — | 512,000 | 70,000 实测 |
| `glm-5.3` | `glm-5.3` | [ZhipuAI/GLM-5.3](https://modelscope.cn/models/ZhipuAI/GLM-5.3) | 753.3B | FP8 E4M3 | 1,044,480 | 131,072* |
| `glm-5.4` | `glm-5.4` | [ZhipuAI/GLM-5.4](https://modelscope.cn/models/ZhipuAI/GLM-5.4) | 约 780B（权重 780.2 GB） | MXFP8 E4M3 | 目录 1,048,576‡ | 65,536‡ |
| `glm-5.3-flash` | `glm-5.3-flash` | [ZhipuAI/GLM-5.3-Flash](https://modelscope.cn/models/ZhipuAI/GLM-5.3-Flash) | 320B（18B 激活） | FP8 E4M3 | ~1,048,576 | 131,072* |
| `glm-5.2-sft-harmony` | `glm-5.2-harmony` | 无公开模型卡（华为内部增训） | — | — | 196,608 | 131,072* |
| `deepseek-v4.1-flash-1017` | `deepseek-v4.1-flash-1017` | [deepseek-ai/DeepSeek-V4.1-Flash-1017](https://modelscope.cn/models/deepseek-ai/DeepSeek-V4.1-Flash-1017) | 763.2B | FP8 + INT8 + FP4 experts | 1,048,576 | 131,072* |
| `deepseek-v4.1-flash-1214` | `deepseek-v4.1-flash-1214` | [deepseek-ai/DeepSeek-V4.1-Flash-1214](https://modelscope.cn/models/deepseek-ai/DeepSeek-V4.1-Flash-1214) | 约 510B（权重 552.6 GB） | FP8 + FP4 experts | 目录 1,048,576‡ | 65,536‡ |
| `kimi-k3` | `kimi-k3` | [moonshotai/Kimi-K3](https://modelscope.cn/models/moonshotai/Kimi-K3) | 2.8T（104B 激活） | MXFP4 4-bit | 1,048,576† | 131,072* |
| `kimi-k3.1-pro` | `kimi-k3.1-pro` | [moonshotai/Kimi-K3.1-Pro](https://modelscope.cn/models/moonshotai/Kimi-K3.1-Pro) | 2.8T（104B 激活） | MXFP4 4-bit | 1,048,576† | 131,072* |
| `speed` | `deepseek-v4.1-flash-1017` | 无独立模型卡（路由别名） | — | — | 1,048,576 | 131,072* |

\* 上游接受 `max_tokens=131072`，参数层不校验；代理仍按目录 `limit.output`
（65,536 / 65,535）截断。`openpangu-2.1-pro` 已实测生成 70,000 tokens
（`finish_reason=length`），证明目录的 65,535 只是代理口径。

† Kimi 未做长上下文实测（输入 20 元/M、输出 100 元/M，成本过高），
输入上限取自官方 `config.json` 的 1,048,576。

‡ `glm-5.4` / `deepseek-v4.1-flash-1214` 未做独立长上下文实测；输入/输出取自上游目录。
`glm-5.4` 架构为 `GlmLoopForConditionalGeneration`（`glm_loop`）、权重为 `MXFP8 E4M3`；
`deepseek-v4.1-flash-1214` 架构为 `DeepseekV41ForCausalLM`，`config.json` 为 FP8 量化 +
FP4 experts；权重规模来自 ModelScope 模型卡 / `config.json`（2027-01-02 核对）。

补充说明：

- 超限报文会直接给出真实上限，例如 `maximum input length 307200`（GLM-5.2）、
  `512000`（openpangu）、`1044480`（glm-5.3）、`196608`（glm-5.2-sft-harmony）、
  `input token limit is 1048576`（DeepSeek）。
- 公开权重本身多为官方量化格式：GLM-5.3 / GLM-5.3-Flash / DeepSeek 为 FP8，
  Kimi-K3 / K3.1-Pro 为 MXFP4 4-bit，openPangu 另有官方 Int8 W8A8 版本；
  GLM-5.2 的公开权重是 BF16。这属于模型厂商的发布形态，不能据此推断华为额外自量化。
- `speed`（智速模式）实测 4 种不同任务全部路由到 `deepseek-v4.1-flash-1017`；
  `glm-5.2-sft-harmony` 是唯一响应 id 与请求 id 不同的模型（`glm-5.2-harmony`）。
- 同一段中文 prompt 的 `prompt_tokens` 分别为 44（GLM 系）、61（DeepSeek 系）、
  116（Kimi 系），对应不同 tokenizer / 后端，不是同一模型换名。
- 2026-12-27 上游目录新增 `glm-5.4`：`model_mode: ultimate`、支持图片、1,048,576 上下文、
  65,536 输出、计价倍率 `0.8x`；已列入上表（输入/输出为目录口径，未做独立长上下文实测），
  静态快照已包含。
- 2027-01-02 上游目录新增 `deepseek-v4.1-flash-1214`：`model_mode: ultimate`、支持图片、
  1,048,576 上下文、65,536 输出、计价倍率 `0.18x`（错峰 `0.09x`）；已列入上表，
  静态快照已包含。

列表优先使用 `/v1/model/builtin` 的实时结果，并缓存到
`~/.config/opencode/opencode-codearts/models.json`，供下次启动使用。

**完整上游参数**：代理保留上游返回的每一个字段，包括 `model_desc`、`model_category`、
`provider`、`channel_source`、`model_sku`、`credit`（各档价格/倍率）、`time_slots`
（错峰时段）、`intervals`、`enable`、`display_enabled`、`context_window`、`max_tokens`、
`supports_images` 等。它们会：

- 在 `GET /models` 的每个模型对象里原样带出；
- 通过 `GET /models/<model-id>` 单独查看；
- 写入 `models.json` 快照；
- 出现在 `npm run print-provider` 生成的 provider 配置里。

静态冷启动目录 `src/builtin-models.ts` 也是同一份完整快照（11 个模型，2027-01-02）。

**视觉回落**：文本模型收到新图片时自动转发到 `CODEARTS_VISION_MODEL`（默认
`glm-5.3-flash`）；历史图片会被替换为文本占位符，避免后续文本轮次报错。

## 网页控制台

浏览器打开 <http://127.0.0.1:17228/dashboard>（`GET /` 会 302 重定向到这里）。
页面只绑定 `127.0.0.1`，要求 Host 为本机，修改类 API 必须携带页面注入的 CSRF token。

- **接入信息**：OpenAI Base URL、Anthropic Base URL、API Key。API Key 是本地占位值
  `opencode-oauth-dummy-key`，代理不校验；不要把 17228 暴露到公网。
- **亮色/暗色模式**：右上角切换按钮，默认跟随系统，选择会保存在浏览器本地。
- **可用模型**：实时读取上游 `/v1/model/builtin`，展示模型 ID、名称、上下文长度、
  最大输出、计价倍率（悬停查看输入/缓存/输出价格）和是否支持图片；可手动刷新，页面
  停留时每 5 分钟自动更新，实时失败时显示本地缓存目录。
- **账号**：OAuth / AK/SK / 环境变量（只读兜底）三类；每个账号有独立的启用开关、置顶、
  并发上限（1–16，默认 3）、剩余积分（总/基础/赠送/按需）、过期时间、今日签到状态。
- **添加 OAuth**：点「登录新账号」打开华为云授权页（PKCE + DPoP），回调完成后自动保存；
  同一用户重复登录会更新原账号，不同用户会新增账号。
- **添加 AK/SK**：表单支持备注与可选 Security Token；SK 永不回显。
- **一键签到**：遍历所有 OAuth 账号（包括已停用的账号）串行领取，逐号显示成功/今日已领/失败原因。
  AK/SK 账号不能签到（福利接口需要 web token + AK/SK 签名双要素）。
- **自动签到**：默认开启。代理启动时和之后每 5 小时自动执行：先刷新所有 OAuth 账号凭证，
  再读取今日签到状态；已签到的账号直接跳过，不调用领取接口。开关在「运行设置」中。
- **热备与分流**：某个账号 401/403、签名失败或会话配额耗尽时自动切换下一个启用账号；
  单账号超过并发上限时自动分流到其他账号，所有账号都满才排队/429。
- **运行设置**：默认每账号并发、排队上限、排队冷却、Anthropic 模型、视觉回落模型、
  日志级别、传输加密（SM4-GCM）开关、自动签到开关都在控制台里改；保存到
  `settings.json`（0600）并对新请求即时生效。端口是只读的，仍用
  `CODEARTS_PROXY_PORT` + 重启修改。
- **即时生效**：账号开关、置顶、并发上限写入 `accounts.json`（0600），改完立即影响
  新请求，不需要重启代理。

## 服务器端使用（SSH 端口转发）

代理默认只监听服务器自己的 `127.0.0.1:17228`，不需要也不应该在服务器防火墙上开放 17228。
在本机建立 SSH 本地端口转发即可把服务映射到本机回环地址，流量经 SSH 加密。

### 1. 服务器准备

- Node.js ≥ 20，把仓库放到服务器（例如 `/opt/opencode-codearts`）。
- `dist/` 已提交，只装运行依赖即可：
  ```bash
  npm ci --omit=dev
  ```
- 启动代理（二选一）：
  ```bash
  npm run start:proxy
  # 或安装 systemd user 服务
  bash scripts/install-autostart.sh
  ```
- 云服务器如果需要**未登录也随开机运行**（包括自动签到），执行
  `sudo loginctl enable-linger "$USER"`；否则 systemd user 服务只在 SSH 登录后启动。
  验证：`loginctl show-user "$USER" -p Linger` 输出 `Linger=yes`。
- 保持默认监听 `127.0.0.1:17228`，不要改成 `0.0.0.0` 或公网地址。
- 凭据：在服务器上设置 `CODEARTS_CLI_AK/SK`（`~/.zshrc` 或 systemd 环境），或通过隧道打开
  控制台录入 AK/SK。环境变量不落盘。

### 2. 本机建立隧道

```bash
ssh -N -L 17228:127.0.0.1:17228 user@server
```

- `-N` 表示只做端口转发，不执行远程命令。
- 如果本机 17228 已被本地代理占用，改用其他本机端口：
  ```bash
  ssh -N -L 27228:127.0.0.1:17228 user@server
  ```
  之后客户端 Base URL 改为 `http://127.0.0.1:27228/v2`（Anthropic 为 `.../anthropic`）。

写入 `~/.ssh/config` 便于长期使用：

```sshconfig
Host codearts-server
  HostName <server-ip>
  User <user>
  LocalForward 17228 127.0.0.1:17228
  ServerAliveInterval 30
  ServerAliveCountMax 3
```

```bash
ssh -N codearts-server
```

### 3. 验证与客户端配置

```bash
curl -s http://127.0.0.1:17228/status
curl -s http://127.0.0.1:17228/v2/models | head
```

- 控制台：<http://127.0.0.1:17228/dashboard>
- OpenAI Base URL：`http://127.0.0.1:17228/v2`
- Anthropic Base URL：`http://127.0.0.1:17228/anthropic`
- API Key：`opencode-oauth-dummy-key`（本地代理不校验）

### 4. 本机开机自动保持隧道（可选）

`~/.config/systemd/user/codearts-tunnel.service`：

```ini
[Unit]
Description=CodeArts proxy SSH tunnel
After=network-online.target

[Service]
ExecStart=/usr/bin/ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 17228:127.0.0.1:17228 user@server
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now codearts-tunnel.service
```

也可以改用 `autossh`。

### 5. 远程 OAuth 登录的限制

控制台页面可以通过隧道打开，但 OAuth 回调服务器运行在**服务器**的
`127.0.0.1:<随机端口>`，浏览器在**本机**会被重定向到 `http://127.0.0.1:<随机端口>/oauth/callback`；
隧道没有转发这个临时端口，所以远程控制台里的「登录新账号」通常无法完成回调。

- 只聊天、查积分：在服务器上使用 AK/SK 账号即可（AK/SK 不能签到）。
- 需要 OAuth 和签到：在服务器本机用浏览器完成一次 OAuth，或从能直接访问服务器回环的机器
  操作；也可以把 `accounts.json` 以 0600 权限安全复制到服务器的
  `~/.config/opencode/opencode-codearts/accounts.json`。同一个 OAuth 账号的 refresh token
  是一次性的，不要让两个实例同时续期，否则会互相刷失效。

## 本地代理接口

默认 `http://127.0.0.1:17228`，刻意避开 `opencode-deveco` 的 `17128`：

| 路由 | 说明 |
| --- | --- |
| `POST /v2/chat/completions` | OpenAI 兼容，签名转发（SSE 透传）；省略 `/v2` 或旧 `/api/v2`、`/v1` 前缀也可 |
| `POST /anthropic/v1/messages` | Anthropic Messages 兼容（流式/非流式） |
| `GET /models` | OpenAI 风格模型列表 + 全部上游字段（实时失败时回退缓存） |
| `GET /models/<id>` | 单个模型的完整记录（含 `upstream` 原始对象） |
| `GET /usage` | 积分套餐用量（含 `remaining` / `display_remaining` 剩余额度） |
| `GET /dashboard` | 多账号网页控制台（`GET /` 302 到这里） |
| `GET /api/console/state` | 控制台状态：账号、积分、过期时间、API Key/Base URL |
| `POST /api/console/oauth/start` / `GET .../oauth/status` | 启动/轮询 OAuth 登录 |
| `POST /api/console/accounts/aksk` | 新增 AK/SK 账号 |
| `PATCH/DELETE /api/console/accounts/<id>` | 启停/置顶/并发上限/删除 |
| `POST /api/console/refresh` | 一次性刷新所有 OAuth 账号凭证，并清空积分/签到状态缓存 |
| `POST /api/console/claim` | 一键签到所有 OAuth 账号（包括已停用账号） |
| `PATCH /api/console/settings` | 运行设置：并发/队列/冷却/模型/日志/传输加密/自动签到 |
| `GET /status` | `{ configured, ak, source, accounts, ... }`，不泄露 SK |
| `GET /health` | 存活检查 |

> 旧的 `GET /login`、`GET /logout` 已移除：登录与登出统一由 `/dashboard` 管理。

查询剩余额度：

```bash
curl -s http://127.0.0.1:17228/usage \
  | jq '.windows[] | {name, used: .amount, remaining, display_remaining}'
```

`display` 保留“已用 / 总额”语义；`remaining` 是原始 `package_credit_remain`，缺失时用 `limit - used` 兜底。

### 并发分发与热备

CodeArts 每个账号**最多 3 个并发会话**，第 4 个会被上游直接拒绝：

```json
{"error_code":"TM.00001041","error_msg":"并发会话数已达上限(3个)，请关闭部分会话后重试。"}
```

代理按**账号**维护并发槽位（不是单一全局 3）：

- 每个账号默认最多 **3** 个并发 chat 请求，可在网页控制台逐号调整为 **1–16**；
- 一个账号满了会自动分流到下一个启用账号（置顶优先，其次 `accounts.json` 顺序）；
- 所有账号都满时进入有界队列（`CODEARTS_MAX_QUEUE`，默认 3），队列也满返回 **429**
  `codearts_queue_full`（带 `Retry-After: 1`）；
- 排队请求被客户端取消时立即出队，不占槽位；每个排队请求开始前等待 1 秒冷却；
- 上游仍返回 `TM.00001041`（其他 CLI/IDE 占用会话）时，该账号短暂避让并切换到下一个
  账号；全部账号都不可用才改写为 **429** `codearts_concurrency_limit`；
- 401/403、`APIG.0301`、签名错误、`TM.000010051`（无权调用该模型）会触发**热备切换**，
  自动用下一个启用账号重试（每请求最多切换 2 次）；
- OAuth 账号到期前自动刷新；refresh token 永久失效才标记 `stale`，页面提示重新登录；
- 环境变量兜底账号也按 3 并发参与分流，但只读、不可关闭；
- `/status`、`/models`、`/usage`、`/dashboard` 不占并发槽位。
- 同一会话复用：客户端传 `x-session-id`（ZCode）或请求体 `prompt_cache_key`（opencode）时，
  代理会把它作为上游 `x-ot-session-id` / `user-session-id` 签名发送；同一会话内切换模型
  只占一个上游会话，不会切 3 次就累计满 3 个。

### 上游错误归一化

- 上下文超长：返回 `codearts_context_limit`，并在消息里附上该模型的上下文窗口。
- 请求体：`developer` role → `system`；`max_completion_tokens` → `max_tokens`；
  `tool_choice` 对象形式 → 网关接受的枚举/窄化 tools；`reasoning_effort`
  归一化为 `low|high|max`。
- `max_tokens` 按模型声明的输出上限截断（例如 kimi 的 256000 → 65536），避免上游
  `InferHub.001001005.400`。
- SSE 流缺少 `finish_reason` 时补 `stop` 或 `tool_calls`，避免 opencode 报
  `stream ended without finish_reason` 并反复重试。
- 最终回答只出现在 `reasoning_content` 时回填到 `content`；同时清理
  `<|message_end|>` 控制符。

### 风控与追踪头

代理按 CodeArts CLI 26.12.8.5 的实际请求补齐并签名以下头，避免上游把代理请求视为匿名客户端：

- 追踪：`x-ot-trace-id`、`x-ot-span-id`、`x-snap-traceid`
- 会话：`x-ot-session-id`、`x-ot-parent-session-id`、`user-session-id`、`x-session-affinity`
- 客户端：`x-ot-client-type: CLI`、`x-ot-client-version: 26.12.8.5`、`x-ot-function: agent-tui`、`client-ip`
- 插件/IDE：`plugin-name`、`plugin-version`、`ide-name`、`ide-version`
- 请求：`user-msg-id`、`x-message-id`、`created-time`、`model-id`、`model-name`、
  `x-language: zh-cn`、`x-remote-origin-url`

`model-name` 与 CLI 一致做百分号编码（`智速模式` → `%E6%99%BA...`），否则 fetch 会因非 ASCII 头值拒绝请求。

没有客户端会话 ID 时，代理使用进程级兜底 session，而不是发一个无会话的裸请求。

### 传输加密（可选）

CLI 26.12.8.5 对 `/api/v2/chat/completions` 使用 P-256 密钥交换 + SM4-GCM 传输加密。
代理实现了同一套协议，由 `CODEARTS_TRANSPORT_ENCRYPT=1` 开启（**默认关闭**）：

1. `POST /api/v1/security/key-exchange` 协商会话密钥（ECDH P-256 → SHA-256 取前 16 字节）。
2. 请求体 SM4-GCM 加密后以 **base64 文本**发送，AAD 为 `METHOD|path|timestamp`，
   头为 `x-encrypt-algo` / `key-id` / `iv` / `tag` / `ts`；签名只覆盖基础头（与 CLI 一致）。
3. 响应带 `x-encrypt-algo: sm4-gcm` 时按帧解密，帧格式 `base64(iv):base64(tag):base64(ciphertext)`，
   AAD 为 `keyId|帧序号`。
4. 密钥缓存到到期前 5 分钟。仅密钥协商失败或上游明确返回 `ENCRYPT_*` 加密错误时
   回退签名明文；普通 400/404/405/415 与不确定的网络异常不再盲目重放，避免同一生成
   请求重复执行、重复扣费。降级时返回 `x-codearts-transport: plaintext-fallback` 并记录日志。
   加密 SSE 同时支持 CRLF / LF / CR 帧边界。

实现依赖 `sm-crypto-v2`（纯 JS，Node 自带 OpenSSL 不含 SM4）。Anthropic 路径暂保持明文。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | ---: | --- |
| `CODEARTS_CLI_AK` / `CODEARTS_CLI_SK` | — | 首选，华为云 AK/SK |
| `CODEARTS_CLI_SECURITY_TOKEN` | — | 可选，临时 STS 凭据 |
| `CODEARTS_ENV_FILE` | — | 指定 profile 文件 |
| `CODEARTS_DISABLE_PROFILE` | — | `1` 关闭 profile 兜底 |
| `CODEARTS_PROXY_PORT` | 17228 | 本地代理端口 |
| `CODEARTS_MAX_CONCURRENCY` | 3 | 每个账号的默认并发上限 |
| `CODEARTS_MAX_QUEUE` | 3 | 排队上限；0 = 不排队 |
| `CODEARTS_QUEUE_COOLDOWN_SEC` | 1 | 排队请求冷却秒数 |
| `CODEARTS_ANTHROPIC_MODEL` | `glm-5.3-flash` | Claude 模型名映射到的 CodeArts 模型 |
| `CODEARTS_VISION_MODEL` | `glm-5.3-flash` | 文本模型遇图时的视觉回落模型 |
| `CODEARTS_TRANSPORT_ENCRYPT` | — | `1` 开启 SM4-GCM 传输加密（默认明文，失败自动回退） |
| `CODEARTS_AUTO_CLAIM` | `1` | 自动签到默认开关；`0` 关闭，网页控制台设置优先 |
| `CODEARTS_LOG_LEVEL` | `info` | `debug` 看详细日志 |

> 网页控制台「运行设置」会覆盖 `MAX_CONCURRENCY`、`MAX_QUEUE`、`QUEUE_COOLDOWN_SEC`、
> `ANTHROPIC_MODEL`、`VISION_MODEL`、`TRANSPORT_ENCRYPT`、`LOG_LEVEL`，保存在
> `~/.config/opencode/opencode-codearts/settings.json`（0600），清除对应项后回落到环境变量。
> `CODEARTS_PROXY_PORT` 需要改环境变量并重启，页面只读展示当前端口。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| `401 codearts_missing_credentials` | 设置 `CODEARTS_CLI_AK/SK`，或确认 shell profile 中有这两个变量 |
| `429 codearts_queue_full` | 并发/排队已满；稍后重试，或调大 `CODEARTS_MAX_QUEUE` |
| `429 codearts_concurrency_limit` | 账号的 3 个会话被其他客户端占用；确认客户端带 `x-session-id` / `prompt_cache_key` 以复用会话；仍 429 时关闭其他会话后重试 |
| `opencode` 报 `stream ended without finish_reason` | 1.1.1已在上游缺 finish 时补 `stop` / `tool_calls`；更新代理并重启 |
| `InferHub.001001005.400` | `max_tokens` 超出模型输出上限；1.1.1会按模型 `limit.output` 自动截断 |
| 响应 `429 codearts_upstream_rate_limit` | 上游模型级限流（`ModelArts.81101/81114`，如 4 次/秒、100 次/分、TPM 上限），CLI 同样会触发；代理会归一化为可重试的 429 并带 `Retry-After`，稍后重试即可 |
| 响应 `400 codearts_content_filtered` | 上游内容审核拒绝（`InferHub.ModelArts.81011.403`），不是限流；按 `error_msg` 调整请求内容或换模型/请求，不会自动换账号 |
| `ENCRYPT_DECRYPT_FAILED` | 加密请求体必须是 base64 文本；检查是否只发了原始二进制 |
| `ENCRYPT_REPLAY_DETECTED` | 同一 `keyId` + 同一密文被重复发送；每次请求必须生成新 iv/timestamp |
| `400 codearts_context_limit` | 提示词超过模型上下文，缩短后重试 |
| 端口 17228 被占用 | 若占用者也是本代理会直接复用；否则用 `CODEARTS_PROXY_PORT` 换端口 |
| 模型列表为空 | 先 `curl 127.0.0.1:17228/models`；无实时列表时用静态 11 个模型兜底 |
| 想看详细日志 | `export CODEARTS_LOG_LEVEL=debug`，然后重启代理/opencode |

## 说明与限制

- 区域固定华为云 `cn-north-4`（与码道 CLI 一致）。
- AK/SK 路径**不需要** `maas_type: benefit` 头；带上反而会被网关拒绝（`APIG.0101`）。
- 用量是尽力而为：读取 `snap-manager/v1/statistics/plugin`；网页控制台按账号分别查询，
  `GET /usage` 查询当前首选账号（含剩余额度）。
- 多账号只保存在本机 `accounts.json`（0600）；网页控制台只监听 `127.0.0.1`，不要将
  17228 暴露到公网。OAuth 签到需要福利中心接口权限，AK/SK 账号只能聊天和查积分。
- 运行时只额外依赖 `sm-crypto-v2`（纯 JS 国密库，用于 SM4-GCM）；其余能力使用 Node
  内置 `fetch` 与 WebCrypto。`@opencode-ai/plugin` 仅提供类型，已放在 `devDependencies`，
  独立代理部署不需要安装它及其传递依赖。
- 插件挂载方式已取消；独立代理 + `print-provider` 即可完成全部功能。旧插件入口代码
  仅保留兼容，不再维护或文档推荐。
- 传输加密为可选特性（`CODEARTS_TRANSPORT_ENCRYPT=1`）：默认明文，上游目前仍接受签名
  明文；加密失败会自动回退明文。CLI 的 `X-Encrypt-Capable` 声明只在代理主动加密时使用。

## 版本记录

- **1.3.8**：2027-01-02 同步上游 `/v1/model/builtin` 最新目录（11 个模型）：新增
  `deepseek-v4.1-flash-1214`（`model_mode: ultimate`、支持图片、1,048,576 上下文、
  65,536 输出、计价倍率 `0.18x`，错峰 `0.09x`）；补齐 `deepseek-v4.1-flash-1017`
  与 `speed` 的 `time_slots.windows` / `full_day` 字段；静态快照与文档同步为 11 个模型。
  CodeArts CLI 仍为 `26.12.8.5`，无需升级。测试 159 项 / 20 文件。
- **1.3.7**：2027-01-01 修复上游 HTTP 200 业务错误被当作成功响应透传的问题：识别
  CodeArts 在 JSON/SSE 中返回的 `{text,error_code,error_msg}`；`ModelArts.81001` 的
  `Prompt length exceeds` 归一为 `400 prompt_too_long`（流式返回 OpenAI `error` 事件，
  消息附模型上下文上限，ZCode 可据此触发压缩重试）；非流式请求收到 SSE 时转换为标准
  Chat Completions JSON，无法解析返回 `502 codearts_invalid_response`。测试 159 项 / 20 文件。
- **1.3.6**：2026-12-28 修复协议边界：Anthropic 流式同一 delta 同时含 reasoning/content/
  tool_calls 时按 thinking → text → tool 顺序完整输出；视觉回落把最新 `tool_result` 截图
  视为当前 turn；加密 SSE 支持 CRLF / LF / CR 分帧；SM4 仅在明确 `ENCRYPT_*` 错误时回退，
  网络异常不再重发明文。测试 156 项 / 20 文件。
- **1.3.5**：2026-12-27 同步 CodeArts CLI `26.12.8.5`（`x-ot-client-version` /
  `plugin-version` / `user-agent`）；实测聊天协议、签名、密钥交换与 SM4-GCM 端点均无变化
  （新增的 `/v1/identity/tickets` 属 CLI 内部 OAuth 身份模块，与代理无关）。上游
  `/v1/model/builtin` 新增 `glm-5.4`：`model_mode: ultimate`、支持图片、1,048,576 上下文、
  65,536 输出、计价倍率 `0.8x`；静态快照更新为 10 个模型（2026-12-27）。README「实际模型
  详情」表直接补充 ModelScope 模型卡链接与 `glm-5.4` 行（架构/许可/权重来自模型卡与
  `config.json`）。测试 153 项 / 20 文件。
- **1.3.4**：2026-12-26 复核 CodeArts CLI 仍为最新 `26.12.5`，上游 `/v1/model/builtin`
  仍返回 9 个模型，代理协议端点与客户端版本头无需变化；同步静态冷启动快照中 `speed`
  （智速模式）的倍率展示为 `0.08x~0.18x` / `0.08x~0.12x`，快照日期更新为 2026-12-26。
  测试 153 项 / 20 文件。
- **1.3.3**：代理识别上游内容审核拒绝 `InferHub.ModelArts.81011.403`，归一化为
  `400 codearts_content_filtered`（流式返回 OpenAI `error` 事件），并保留上游
  `error_msg`；该错误不是限流，不触发账号切换。补充故障排查说明。测试 153 项 / 20 文件。
- **1.3.2（重发）**：网页控制台新增「刷新凭证」一次性刷新所有 OAuth 账号并同步刷新积分/签到状态，
  移除账号行内刷新按钮；新增自动签到（启动后及每 5 小时，先刷新凭证、检测未签到才领取，
  默认开启，可在运行设置关闭，已停用 OAuth 账号也参与）；新增「可用模型」实时列表，
  展示上下文、最大输出、`credit[].ratio_display` 计价倍率和图片能力，页面停留时每 5 分钟
  自动刷新；README 增加服务器 `loginctl enable-linger` 未登录开机自启说明，并删除静态模型表。
  重发修正网页控制台账号积分显示为「—」的问题（模型计价辅助函数与账号积分函数重名）。
  网页控制台右上角新增亮色/暗色模式切换，默认跟随系统并记忆选择。测试 151 项 / 20 文件。
- **1.3.1（重发）**：README 折叠 AK/SK 环境变量与 shell profile 配置；移除 opencode 插件
  挂载用法（插件方式已取消，代码入口仅保留兼容）；增加服务器端 SSH 端口转发部署说明；
  网页控制台新增「运行设置」（并发/队列/冷却/Anthropic/视觉/日志/传输加密，写入
  `settings.json`），底部新增开源仓库链接；发布流程补充“重启后校验 `/dashboard` 版本号”。
  测试 145 项 / 19 文件。
- **1.3.0**：新增多账号网页控制台 `GET /dashboard`：OAuth / AK-SK 账号管理、独立启停/置顶/
  并发上限（1–16）、剩余积分与过期时间、每日签到状态、一键签到；新增账号池热备切换
  （401/403/签名失败/会话配额耗尽自动换号）与按账号并发分流；环境变量保留为只读兜底；
  移除 `/login`、`/logout`；旧 `web-auth.json` 自动迁移为 `accounts.json` 中的 OAuth 账号。
  测试 140 项 / 18 文件。
- **1.2.6**：把 `@opencode-ai/plugin` 从 `dependencies` 移到 `devDependencies`（仅类型
  检查需要，独立代理部署不再安装它及其传递依赖）；新增 GitHub Actions CI
  （`.github/workflows/ci.yml`，Node 20/22 矩阵执行 typecheck、117 项测试、build，
  并校验 `dist/` 与源码同步）。无运行时行为变化。
- **1.2.5**：同步 CodeArts CLI 26.12.5（`x-ot-client-version` / `plugin-version`）。
  上游协议、端点、SM4-GCM 传输加密与 9 个模型目录均无变化；26.12.5 仅新增 CLI 内部
  `x-codeagent-silent` 头与 `/api/v1/queue/wait/query` 排队查询，代理无需实现。
  测试 117 项不变。
- **1.2.4**：README 新增 2026-12-13 实测的“实际模型详情”表（上游响应 id、公开仓库
  参数量/量化格式、真实输入上限与输出上限）；确认 CodeArts CLI 仍为最新 `26.11.33`、
  上游 9 个模型与目录字段无变化；`model_mode` 静态快照进入正式发布。无运行时行为变化，
  测试 117 项不变。
- **1.2.3**：同步 CodeArts CLI 26.11.33（`x-ot-client-version` / `plugin-version`），
  头部集合、SM4-GCM 加密协议与 9 个模型目录均无变化。记录 `/tmp` 与 `$HOME` 跨设备
  导致升级 `EXDEV` 的规避方式（wrapper 内 `TMPDIR`）。
- **1.2.2**：同步 2026-12-02 上游模型目录：内置模型由 12 个调整为 9 个（`deepseek-v4.1-flash`、
  `openpangu-2.0-flash`、`openpangu-2.0-pro` 已下架），更新 DeepSeek-V4.1-Flash-1017 与
  智速模式的缓存价格/描述；静态快照、文档与模型表格同步。CLI 仍为最新 26.11.21，协议无变化。
- **1.2.1**：上游模型级限流（`ModelArts.81101/81114`，如 TPM/RPM）归一化为
  `429 codearts_upstream_rate_limit` 并带 `Retry-After`，客户端可识别为可重试；测试更新至 117 项。
- **1.2.0**：新增可选 SM4-GCM 传输加密（`CODEARTS_TRANSPORT_ENCRYPT=1`）：P-256 密钥交换、
  请求 base64 密文 + 重新签名、SSE 逐帧解密、密钥缓存与明文自动回退；新增 `sm-crypto-v2`
  运行时依赖。实测真实上游加密请求与加密响应解密通过。测试更新至 116 项。
- **1.1.2**：对齐 CodeArts CLI 26.11.21 协议：客户端版本升级到 `26.11.21`，新增签名的
  `client-ip` 头，`model-name` 按 CLI 规则做百分号编码（修复中文模型名），并补充模型目录
  `Agent-Type: PromptCenter` 回归测试。文档记录 CLI 的 SM2/SM4 传输加密现状与 `speed`
  模型上游限流。测试更新至 108 项。
- **1.1.1**：`GET /usage` 新增 `remaining` / `display_remaining` 剩余额度字段（保留 `display` 兼容）；文档与测试更新至 107 项。
- **1.1.0**：reasoning-only 回填、`<|message_end|>` 清理、缺失 `finish_reason` 补全、`max_tokens` 截断、会话复用、CodeArts CLI 风控头对齐；签到功能已移除。

## English

**opencode-codearts** is a local OpenAI/Anthropic proxy for Huawei Cloud CodeArts (码道).
The opencode plugin mount has been retired; use the standalone proxy and declare the
provider in the client. It authenticates with `CODEARTS_CLI_AK` / `CODEARTS_CLI_SK` or the
multi-account pool managed by the `/dashboard` console (OAuth/AK/SK accounts, with
environment credentials as the last fallback; no magpie), signs every request with
Huawei's SDK-HMAC-SHA256, and serves both OpenAI (`/v2/chat/completions`) and
Anthropic (`/anthropic/v1/messages`) APIs on `127.0.0.1:17228` (override with
`CODEARTS_PROXY_PORT`). Connections are direct; the proxy never reads OS proxy settings
and pins `NO_PROXY=*` when a proxy environment is present.

`GET /usage` now includes `remaining` and `display_remaining` for each credit bucket.
1.3.8 syncs the live 11-model catalogue, adding `deepseek-v4.1-flash-1214` (`model_mode:
ultimate`, image input, 1,048,576 context, 65,536 output, 0.18x / 0.09x) plus the
`time_slots.windows` / `full_day` fields; CodeArts CLI remains 26.12.8.5.
1.3.7 normalizes HTTP 200 CodeArts business errors (including SSE `error_code`/`error_msg`)
instead of passing them through as success: `ModelArts.81001` prompt-length failures become
`400 prompt_too_long` so clients can retry compaction, and non-stream requests that receive
SSE are converted to Chat Completions JSON.
1.3.6 fixes protocol edges: mixed Anthropic deltas keep reasoning/text/tool calls in order;
the newest `tool_result` screenshot counts as the current turn; encrypted SSE accepts CRLF,
LF and CR frame boundaries; SM4 plaintext fallback is limited to explicit `ENCRYPT_*` errors
instead of replaying ambiguous network failures.
1.3.5 aligns the client headers with CodeArts CLI 26.12.8.5 and syncs the static snapshot to
10 models, adding `glm-5.4` (`model_mode: ultimate`, image input, 1,048,576 context, 65,536
output, 0.8x credit ratio); the chat protocol, signing and SM4-GCM endpoints are unchanged.
1.3.4 re-probes CodeArts CLI (26.12.5 then) and `/v1/model/builtin` (9 models at the time), so
the proxy protocol and client-version headers are unchanged; the static snapshot syncs the
`speed` pricing display to `0.08x~0.18x` / `0.08x~0.12x`.
1.3.3 normalizes the upstream content-filter business error `InferHub.ModelArts.81011.403`
into `400 codearts_content_filtered` (an OpenAI `error` SSE frame for streaming) and keeps
the upstream `error_msg`; it is not treated as rate limiting or account failure.
1.3.2 adds a top-right refresh-all OAuth credential button, automatic daily check-in
(startup + every five hours, refresh credentials first and skip accounts already claimed;
disabled OAuth accounts are included and the switch lives in the runtime settings), and a
live “available models” table with context/output, `credit[].ratio_display` pricing
multipliers and a five-minute auto-refresh. The README also documents `loginctl
enable-linger` for boot-time startup without login. The 1.3.2 reissue fixes the console
account-credit display caused by a duplicate `creditText` helper and adds a persistent
light/dark theme toggle in the dashboard header.
1.3.1 adds a server-deployment section covering SSH local port forwarding and the remote
OAuth callback caveat; the console gains a runtime-settings card (concurrency, queue,
cooldown, models, log level, SM4-GCM transport encryption) persisted in `settings.json`,
and its footer links the repository. The release checklist verifies the dashboard version
after a restart.
1.3.0 adds the multi-account web console at `/dashboard`: OAuth and AK/SK accounts with
independent enable/pin/per-account concurrency settings, per-account credits and expiry,
a one-click daily check-in, hot-standby failover on auth/session errors, and per-account
concurrency routing. Environment credentials remain a read-only last fallback; the old
`/login` and `/logout` routes are gone and `web-auth.json` is migrated into `accounts.json`.
1.2.6 moves `@opencode-ai/plugin` to `devDependencies` (type-checking only, so standalone
proxy deployments no longer install it or its transitive dependencies) and adds GitHub
Actions CI for typecheck/test/build with a committed-dist check.
1.2.5 aligns the client version headers with CodeArts CLI 26.12.5; the protocol,
endpoints, SM4-GCM transport and the 9-model catalogue are unchanged (26.12.5 only adds
the CLI-internal `x-codeagent-silent` header and `/api/v1/queue/wait/query`).
1.2.4 adds a measured model table: real input limits (the catalogue's `context_window` is
only a product-facing value), upstream response ids, and the public checkpoint
sizes/quantization. The declared `max_tokens` (65,536) is a proxy-side cap; the upstream
accepts `max_tokens=131072`, and `openpangu-2.1-pro` was observed producing 70,000 output
tokens.
1.2.0 adds optional SM4-GCM transport encryption (`CODEARTS_TRANSPORT_ENCRYPT=1`): a
P-256 key exchange, base64-encoded encrypted request bodies with re-signed headers,
per-frame SSE decryption, cached session keys and automatic plaintext fallback. It is off
by default; plaintext signed requests are still accepted by the gateway. 1.1.2 aligned the
risk-control headers with CodeArts CLI 26.11.21: the signed `client-ip` header is added and
`model-name` is percent-encoded (non-ASCII names such as 智速模式 would otherwise be
rejected by fetch). Compatibility fixes in 1.1.1: reasoning-only final answers are promoted
to `content`, `<|message_end|>` is stripped, a missing `finish_reason` is synthesized, and
`max_tokens` is capped to the model's declared output limit. ZCode `x-session-id` and
opencode `prompt_cache_key` are forwarded as `x-ot-session-id` / `user-session-id`, so
model switches in one conversation reuse the same upstream CodeArts session.

Run it standalone and declare the provider in `opencode.json`:

```bash
npm install && npm run build
npm run start          # or: npm run start:proxy
npm run print-provider # merge the output into ~/.config/opencode/opencode.json
```

Claude Code:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:17228/anthropic
export ANTHROPIC_API_KEY=opencode-oauth-dummy-key
export ANTHROPIC_MODEL=glm-5.3-flash
claude
```

The standalone proxy is the supported entry point; the old plugin module is kept only
for backward compatibility. See [DESIGN.md](./DESIGN.md) for the architecture.

> The optional daily check-in (cookie import + systemd timer) was removed in the reissued
> 1.1.1: the web session expires too often to run unattended.

## License

MIT — see [LICENSE](./LICENSE).

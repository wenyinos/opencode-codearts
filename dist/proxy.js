// Local OpenAI-compatible proxy that bridges opencode to CodeArts.
//
// Why a proxy: the published opencode binary does not always load external
// plugins' auth hooks, so the plugin cannot inject a custom fetch. opencode
// talks to this proxy as if it were an OpenAI endpoint; the proxy reads the
// AK/SK environment variables, signs every request with SDK-HMAC-SHA256 and
// forwards it to CodeArts.
//
// Endpoints (all on http://127.0.0.1:17228 by default):
//   POST /v2/chat/completions     — signed forward (streaming passthrough)
//   GET  /models                   — live model list (or the cached catalogue)
//   GET  /usage                    — credit-package usage
//   GET  /dashboard                — multi-account web console
//   GET  /status                   — { configured, ak, missing, accounts, ... }
//   GET  /health                   — liveness
//
// Login is handled by the web console at /dashboard; the legacy /login and
// /logout routes were removed. Credentials come from the account pool, then
// CODEARTS_CLI_AK / CODEARTS_CLI_SK (and the shell profile) as a fallback.
import http from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import { CATALOG, CHAT_API_BASE, CODEARTS_CLIENT_FUNCTION, CODEARTS_CLIENT_TYPE, CODEARTS_CLIENT_VERSION, CODEARTS_ORIGIN_URL, DEFAULT_ANTHROPIC_MODEL, PLUGIN_VERSION, PROXY_HOST, PROVIDER_ID, REQUEST_TIMEOUT_MS, STATISTICS_URL, UPSTREAM_IDLE_TIMEOUT_MS, log, maxConcurrency, maxQueue, proxyPort, queueCooldownMs, setLogLevelOverride, } from "./config.js";
import { anthropicToOpenaiChat, openaiChatStreamToAnthropic, openaiChatToAnthropic, } from "./anthropic-transform.js";
import { credentialStatus, resolveCredentials, } from "./credentials.js";
import { ENV_ACCOUNT_ID, migrateLegacyWebAuth } from "./accounts.js";
import { AccountPool } from "./account-pool.js";
import { AutoClaimScheduler } from "./auto-claim.js";
import { ConcurrencyGate } from "./gate.js";
import { directFetch, installDirectNetworkPolicy } from "./http.js";
import { catalogFromRemote, fetchRemoteModels, loadPersistedModels, persistModels, } from "./models.js";
import { describeNetworkError } from "./network-error.js";
import { normalizeOpenAIChatBody } from "./normalize.js";
import { signRequestHuawei } from "./signing.js";
import { decryptResponseStream, encryptChatBody, isEncryptedResponse, negotiateSessionKey, sessionKeyUsable, } from "./transport-security.js";
import { currentWebCredential, webAuthStatus } from "./web-auth.js";
import { usageFromStatistics } from "./usage.js";
import { applyVisionRouting } from "./vision-routing.js";
import { WebConsole } from "./web-console.js";
import { effectiveSettings, loadSettings, transportEncryptEffective } from "./settings.js";
const CREDENTIALS_DOC = "https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0026.html";
const QUEUE_FULL_MESSAGE = "CodeArts 并发会话已满（默认最多 3 个），请稍后重试或关闭部分会话。";
const CONCURRENCY_LIMIT_PATTERNS = [
    /TM\.00001041/,
    /并发会话数已达上限/,
    /concurrent session limit/i,
];
/** Is this upstream error the account's 3-concurrent-session rejection? */
export function isConcurrencyLimit(bodyText) {
    return CONCURRENCY_LIMIT_PATTERNS.some((pattern) => pattern.test(bodyText));
}
const CREDENTIAL_FAILURE_PATTERNS = [
    /APIG\.0301/,
    /InvalidAccessKey/i,
    /SignatureDoesNotMatch/i,
    /TM\.000010051/,
    /无权调用该模型/,
];
/** Should this upstream error trigger a hot-standby account switch? */
function isCredentialFailure(status, bodyText) {
    return (status === 401 ||
        status === 403 ||
        CREDENTIAL_FAILURE_PATTERNS.some((pattern) => pattern.test(bodyText)));
}
const CONTEXT_LIMIT_PATTERNS = [
    /context length/i,
    /context window/i,
    /maximum context/i,
    /too many tokens/i,
    /input length/i,
    /OverLimitRequestBody/i,
];
/** Is this upstream error a prompt-too-long rejection? */
export function isContextLimit(bodyText) {
    return CONTEXT_LIMIT_PATTERNS.some((pattern) => pattern.test(bodyText));
}
// Model-level throttling (TPM/RPM) is reported as ModelArts.81101/81114 with
// "Too many requests". Without rewriting, clients see an opaque provider code
// with retryable=false instead of a retryable 429.
const UPSTREAM_RATE_LIMIT_PATTERNS = [
    /ModelArts\.811(01|14)/,
    /rate limit is \d/i,
];
/** Is this upstream error a model rate limit rather than a queue/session cap? */
export function isUpstreamRateLimit(bodyText) {
    return UPSTREAM_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(bodyText));
}
const CONTENT_FILTER_PATTERN = /InferHub\.ModelArts\.81011\.403/;
/** Extract the content-filter message from an upstream business-error record. */
function contentFilterMessage(value) {
    if (!value)
        return null;
    const code = typeof value.error_code === "string" ? value.error_code : "";
    if (!CONTENT_FILTER_PATTERN.test(code))
        return null;
    const message = typeof value.error_msg === "string" ? value.error_msg.trim() : "";
    return message || "content filtered";
}
/** Detect 81011 in a non-streaming JSON body and return its error message. */
function contentFilterMessageFromText(text) {
    try {
        const parsed = JSON.parse(text);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            const message = contentFilterMessage(parsed);
            if (message)
                return message;
        }
    }
    catch {
        /* fall through to raw matching */
    }
    return CONTENT_FILTER_PATTERN.test(text) ? "content filtered" : null;
}
function contentFilterResponse(message) {
    return {
        error: {
            message: `CodeArts 内容审核拒绝：${message}`,
            type: "invalid_request_error",
            code: "codearts_content_filtered",
        },
    };
}
/** Normalize a CodeArts 200 business-error record (`error_code`/`error_msg`). */
function businessErrorFromRecord(value, model) {
    if (!value)
        return null;
    const rawCode = typeof value.error_code === "string" ? value.error_code.trim() : "";
    if (rawCode === "" || rawCode === "0")
        return null;
    const detail = typeof value.error_msg === "string" ? value.error_msg.trim() : "";
    if (CONTENT_FILTER_PATTERN.test(rawCode)) {
        return {
            status: 400,
            code: "codearts_content_filtered",
            type: "invalid_request_error",
            message: `CodeArts 内容审核拒绝：${detail || "content filtered"}`,
        };
    }
    if (rawCode === "ModelArts.81001" && /(?:Prompt length exceeds|maximum input length)/i.test(detail)) {
        return {
            status: 400,
            code: "prompt_too_long",
            type: "invalid_request_error",
            message: `Prompt is too long: ${detail}${model === undefined ? "" : `\n\n${contextLimitHint(model)}`}`,
        };
    }
    if (isContextLimit(detail)) {
        return {
            status: 400,
            code: "prompt_too_long",
            type: "invalid_request_error",
            message: `Prompt is too long: ${detail}${model === undefined ? "" : `\n\n${contextLimitHint(model)}`}`,
        };
    }
    if (isUpstreamRateLimit(detail || rawCode)) {
        return {
            status: 429,
            code: "codearts_upstream_rate_limit",
            type: "rate_limit_error",
            message: `CodeArts 上游限流，请稍后重试。${detail || rawCode}`,
        };
    }
    return {
        status: 400,
        code: rawCode,
        type: "invalid_request_error",
        message: `CodeArts 上游业务错误：${detail || rawCode}`,
    };
}
function businessErrorPayload(error) {
    return { error: { message: error.message, type: error.type, code: error.code } };
}
/** Find a 200 business error in either a JSON body or an SSE text body. */
function businessErrorFromText(text, model) {
    const candidates = [];
    try {
        candidates.push(text);
    }
    catch {
        /* not a single JSON document */
    }
    for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:"))
            continue;
        const payload = line.slice(5).trimStart();
        if (payload !== "" && payload !== "[DONE]")
            candidates.push(payload);
    }
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                const error = businessErrorFromRecord(parsed, model);
                if (error)
                    return error;
            }
        }
        catch {
            /* try the next candidate */
        }
    }
    return null;
}
function bodyWantsStream(body) {
    try {
        const parsed = JSON.parse(new TextDecoder().decode(body));
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed.stream === true
            : false;
    }
    catch {
        return false;
    }
}
/** Convert a successful CodeArts SSE body into an OpenAI non-stream response. */
function chatCompletionFromSseText(text) {
    let result = null;
    for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:"))
            continue;
        const payload = line.slice(5).trimStart();
        if (payload === "" || payload === "[DONE]")
            continue;
        try {
            const parsed = JSON.parse(payload);
            if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
                continue;
            const record = parsed;
            const choices = record.choices;
            if (!Array.isArray(choices) || choices.length === 0)
                continue;
            const choice = choices[0];
            if (choice.message !== undefined)
                result = record;
            else if (result === null && choice.delta !== undefined) {
                // A stream-only server answer: expose a best-effort non-stream shape.
                result = { ...record, choices: [{ ...choice, message: { role: "assistant", content: "" } }] };
            }
        }
        catch {
            /* ignore malformed frames */
        }
    }
    return result;
}
/** A readable hint with the model's declared context window. */
function contextLimitHint(model) {
    const info = (loadPersistedModels() ?? CATALOG)[model];
    const limit = info?.limit?.context;
    return limit
        ? `CodeArts rejected the prompt as too long (model context: ${limit.toLocaleString("en-US")} tokens). Reduce the prompt and retry.`
        : "CodeArts rejected the prompt as too long. Reduce the prompt and retry.";
}
const MESSAGE_END = "<|message_end|>";
/** Remove CodeArts' raw end-of-message control token from model output. */
function stripMessageEnd(text) {
    return text.split(MESSAGE_END).join("");
}
/**
 * Some CodeArts models (notably openpangu-2.1-pro) occasionally put the final
 * answer in reasoning_content and leave content empty. Promote that text so
 * OpenAI clients still receive a reply instead of an empty message.
 */
function normalizeChatCompletionBody(text) {
    try {
        const json = JSON.parse(text);
        const choices = json.choices;
        if (Array.isArray(choices)) {
            for (const choice of choices) {
                if (!choice || typeof choice !== "object")
                    continue;
                const record = choice;
                const message = record.message;
                if (!message || typeof message !== "object")
                    continue;
                const msg = message;
                if (typeof msg.content === "string") {
                    msg.content = stripMessageEnd(msg.content);
                }
                if (typeof msg.reasoning_content === "string") {
                    msg.reasoning_content = stripMessageEnd(msg.reasoning_content);
                }
                const content = typeof msg.content === "string" ? msg.content : "";
                const reasoning = typeof msg.reasoning_content === "string" ? msg.reasoning_content : "";
                const tools = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
                if (!content.trim() &&
                    reasoning.trim() &&
                    !tools &&
                    record.finish_reason === "stop") {
                    msg.content = reasoning;
                }
            }
        }
        return JSON.stringify(json);
    }
    catch {
        return text;
    }
}
/** Validate a client-supplied conversation/session id before using it upstream. */
function sanitizeSessionId(value) {
    if (typeof value !== "string")
        return "";
    const clean = value.trim();
    return /^[A-Za-z0-9._:-]{1,128}$/.test(clean) ? clean : "";
}
/** Map the client's conversation id to the upstream session headers. */
function clientSessionId(req) {
    const raw = req.headers["x-session-id"] ??
        req.headers["x-ot-session-id"] ??
        req.headers["user-session-id"];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return sanitizeSessionId(value);
}
const FALLBACK_SESSION_ID = `ses_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
/** First non-internal IPv4 address, matching the CLI's client-ip header. */
function localIpv4() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const address of interfaces[name] ?? []) {
            if (address.family === "IPv4" && !address.internal)
                return address.address;
        }
    }
    return "127.0.0.1";
}
/**
 * The CLI percent-encodes model-name unless it is already encoded. Non-ASCII
 * names such as 智速模式 are rejected by fetch when sent raw.
 */
function encodeModelName(name) {
    if (!name || /%[0-9A-Fa-f]{2}/.test(name))
        return name;
    return encodeURIComponent(name);
}
/**
 * Headers emitted by the CodeArts CLI for tracing and risk control. Mirroring
 * them keeps proxy traffic looking like the official client instead of an
 * anonymous signed request.
 */
function codeartsClientHeaders(sessionId, model) {
    const traceId = randomUUID().replace(/-/g, "");
    const spanId = randomBytes(8).toString("hex");
    const messageId = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const modelName = CATALOG[model]?.name ?? model;
    return {
        "x-ot-trace-id": traceId,
        "x-ot-span-id": spanId,
        "x-snap-traceid": `${traceId}_${spanId}`,
        "x-ot-session-id": sessionId,
        "x-ot-parent-session-id": "",
        "user-session-id": sessionId,
        "x-session-affinity": sessionId,
        "x-ot-function": CODEARTS_CLIENT_FUNCTION,
        "x-ot-client-type": CODEARTS_CLIENT_TYPE,
        "x-ot-client-version": CODEARTS_CLIENT_VERSION,
        "plugin-name": CODEARTS_CLIENT_TYPE,
        "plugin-version": CODEARTS_CLIENT_VERSION,
        "ide-name": CODEARTS_CLIENT_TYPE,
        "ide-version": "",
        "x-language": "zh-cn",
        "x-remote-origin-url": CODEARTS_ORIGIN_URL,
        "client-ip": localIpv4(),
        "user-msg-id": messageId,
        "x-message-id": messageId,
        "created-time": createdAt,
        "model-id": model,
        "model-name": encodeModelName(modelName),
    };
}
/**
 * Apply CodeArts-side request rewrites and the vision fallback. Keeps the
 * original bytes on a malformed body and reports the outbound model id.
 */
function prepareOpenAIBody(input, env = process.env) {
    try {
        const parsed = JSON.parse(new TextDecoder().decode(input));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { body: input, model: "", sessionId: "" };
        }
        let current = parsed;
        let changed = false;
        const normalized = normalizeOpenAIChatBody(current);
        if (normalized.changed) {
            current = normalized.body;
            changed = true;
        }
        const routing = applyVisionRouting(current, env);
        if (routing) {
            current = routing.body;
            changed = true;
        }
        const model = typeof current.model === "string" ? current.model : "";
        const persisted = loadPersistedModels();
        const info = persisted?.[model] ?? CATALOG[model];
        const cap = info?.limit?.output ?? CATALOG[model]?.limit?.output;
        if (typeof current.max_tokens === "number" && cap && current.max_tokens > cap) {
            current = { ...current, max_tokens: cap };
            changed = true;
            log.debug("max_tokens capped to the model output limit", { model, cap });
        }
        return {
            body: changed ? new TextEncoder().encode(JSON.stringify(current)) : input,
            model,
            sessionId: sanitizeSessionId(current.prompt_cache_key),
        };
    }
    catch {
        return { body: input, model: "", sessionId: "" };
    }
}
/**
 * Normalize the local API prefix. `/v2` is the documented base (same as
 * opencode-deveco); bare paths and the legacy `/api/v2` / `/v1` prefixes used
 * by older client configs are accepted too.
 */
export function normalizeProxyPath(pathname) {
    const route = pathname
        .replace(/^\/api\/v2(?=\/|$)/, "")
        .replace(/^\/v2(?=\/|$)/, "")
        .replace(/^\/v1(?=\/|$)/, "");
    return route || "/";
}
/** Combine abort signals (AbortSignal.any is not available on every runtime). */
function mergeAbortSignals(...signals) {
    const controller = new AbortController();
    for (const signal of signals) {
        if (signal.aborted) {
            controller.abort(signal.reason);
            break;
        }
        signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
    }
    return controller.signal;
}
export class CodeArtsProxy {
    hostname;
    port;
    upstreamBase;
    fetcher;
    env;
    gate;
    accountPool;
    autoClaim;
    webConsole;
    optionMaxConcurrency;
    optionMaxQueue;
    optionCooldownMs;
    server = null;
    /** SM4-GCM session keys, one per account (STS credentials differ). */
    transportKeys = new Map();
    constructor(options = {}) {
        this.port = options.port ?? proxyPort();
        this.hostname = options.hostname ?? PROXY_HOST;
        this.upstreamBase = (options.upstreamBase ?? CHAT_API_BASE).replace(/\/$/, "");
        this.fetcher = options.fetcher ?? directFetch;
        this.env = options.env ?? process.env;
        this.optionMaxConcurrency = options.maxConcurrency;
        this.optionMaxQueue = options.maxQueue;
        this.optionCooldownMs = options.queueCooldownMs;
        const configuredMaxQueue = options.maxQueue ?? maxQueue(this.env);
        this.gate = new ConcurrencyGate(options.maxConcurrency ?? maxConcurrency(this.env), options.queueCooldownMs ?? queueCooldownMs(this.env), configuredMaxQueue);
        this.accountPool = new AccountPool(this.env, {
            fetcher: this.fetcher,
            maxQueue: configuredMaxQueue,
            defaultMaxConcurrent: options.maxConcurrency ?? maxConcurrency(this.env),
        });
        this.webConsole = new WebConsole({
            env: this.env,
            fetcher: this.fetcher,
            port: () => this.port,
            hostname: this.hostname,
            upstreamBase: this.upstreamBase,
            accountPool: this.accountPool,
            onSettingsChange: () => this.applySettings(),
        });
        this.autoClaim = new AutoClaimScheduler({
            env: this.env,
            fetcher: this.fetcher,
            enabled: () => this.env.CODEARTS_DISABLE_AUTO_CLAIM !== "1" && effectiveSettings(this.env).autoClaim,
            onReport: (report) => {
                this.webConsole.setAutoClaimReport(report);
            },
        });
    }
    /**
     * Apply persisted console settings to the live proxy: log level, default
     * per-account concurrency, queue limits and cooldown. Per-account overrides
     * remain in accounts.json; this only changes the defaults.
     */
    applySettings() {
        const settings = effectiveSettings(this.env);
        setLogLevelOverride(settings.logLevel);
        this.accountPool.setDefaultMaxConcurrent(this.optionMaxConcurrency ?? settings.maxConcurrency);
        this.accountPool.setQueueLimit(this.optionMaxQueue ?? settings.maxQueue);
        this.gate.setMaxQueue(this.optionMaxQueue ?? settings.maxQueue);
        this.gate.setCooldownMs(this.optionCooldownMs ?? settings.queueCooldownSec * 1000);
        this.gate.setLimit(this.accountPool.totalCapacity());
        this.autoClaim.setEnabled(settings.autoClaim);
    }
    async start() {
        this.applySettings();
        installDirectNetworkPolicy(this.env);
        migrateLegacyWebAuth(this.env);
        this.gate.setLimit(this.accountPool.totalCapacity());
        // If there is no usable env/profile AK/SK, renew an expired web login in
        // the background so it stays a usable fallback for model requests.
        if (!resolveCredentials(this.env).credentials) {
            void currentWebCredential().catch(() => { });
        }
        const status = credentialStatus(this.env);
        if (status.configured) {
            log.info(`CodeArts credentials loaded (${status.akPreview})`);
        }
        else {
            log.warn(`CodeArts credentials missing: ${status.missing.join(", ")}`);
        }
        this.server = http.createServer((req, res) => {
            req.on("error", (err) => log.debug("request socket error", { error: String(err) }));
            res.on("error", (err) => log.debug("response socket error", { error: String(err) }));
            this.handle(req, res).catch((err) => {
                const message = err instanceof Error ? err.message : String(err);
                log.error("proxy request failed", { error: message });
                this.json(res, 500, { error: { message, type: "proxy_error" } });
            });
        });
        try {
            await new Promise((resolve, reject) => {
                this.server.once("error", reject);
                this.server.listen(this.port, this.hostname, () => resolve());
            });
        }
        catch (err) {
            const server = this.server;
            this.server = null;
            if (server)
                await new Promise((resolve) => server.close(() => resolve()));
            throw err;
        }
        const address = this.server.address();
        if (address && typeof address === "object")
            this.port = address.port;
        log.info(`opencode-codearts proxy listening on http://${this.hostname}:${this.port}`);
        log.info(`  chat:  POST /v2/chat/completions`);
        log.info(`  info:  GET  /status  /models  /usage`);
    }
    async stop() {
        this.autoClaim.stop();
        const server = this.server;
        if (!server)
            return;
        this.server = null;
        await new Promise((resolve) => {
            const force = setTimeout(() => {
                log.warn("proxy shutdown timed out; closing remaining connections");
                server.closeAllConnections?.();
                resolve();
            }, 5_000);
            server.close(() => {
                clearTimeout(force);
                resolve();
            });
            server.closeIdleConnections?.();
        });
    }
    getPort() {
        return this.port;
    }
    // -------------------------------------------------------------------------
    // Routing
    // -------------------------------------------------------------------------
    async handle(req, res) {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${this.hostname}:${this.port}`}`);
        const pathname = url.pathname;
        if (pathname === "/") {
            res.writeHead(302, { location: "/dashboard" });
            res.end();
            return;
        }
        if (await this.webConsole.handle(req, res, pathname))
            return;
        // Accept /v2/... (the documented base), bare /..., and the legacy
        // /api/v2/... and /v1/... prefixes used by older client configs.
        const route = normalizeProxyPath(pathname);
        if (route === "/health") {
            return this.json(res, 200, { ok: true, provider: PROVIDER_ID, version: PLUGIN_VERSION });
        }
        if (route === "/status")
            return this.status(res);
        if (route === "/models") {
            return this.models(res);
        }
        const modelPrefix = route.startsWith("/models/") ? "/models/" : null;
        if (modelPrefix) {
            let id;
            try {
                id = decodeURIComponent(route.slice(modelPrefix.length));
            }
            catch {
                return this.json(res, 400, {
                    error: { message: "invalid model id encoding", type: "invalid_request_error" },
                });
            }
            return this.modelInfo(res, id);
        }
        if (route === "/usage")
            return this.usage(res);
        if (route === "/anthropic/v1/messages" && req.method === "POST") {
            return this.forwardAnthropic(req, res);
        }
        if (route === "/chat/completions" && req.method === "POST") {
            return this.forwardChat(req, res);
        }
        return this.json(res, 404, {
            error: { message: `not found: ${req.method ?? "GET"} ${pathname}`, type: "not_found" },
        });
    }
    status(res) {
        const status = credentialStatus(this.env);
        const cached = loadPersistedModels() ?? CATALOG;
        const accounts = this.accountPool.list();
        this.json(res, 200, {
            ok: true,
            provider: PROVIDER_ID,
            version: PLUGIN_VERSION,
            configured: status.configured,
            ak: status.akPreview,
            source: status.source,
            source_file: status.sourceFile ?? null,
            missing: status.missing,
            base_url: `http://${this.hostname}:${this.port}/v2`,
            anthropic_base_url: `http://${this.hostname}:${this.port}/anthropic`,
            upstream: this.upstreamBase,
            models: Object.keys(cached).length,
            web_auth: webAuthStatus(),
            accounts: accounts.map((entry) => ({
                id: entry.account.id,
                kind: entry.account.kind,
                label: entry.account.label,
                enabled: entry.account.record?.enabled ?? true,
                active: entry.active,
                max_concurrent: entry.account.maxConcurrent,
            })),
            doc: CREDENTIALS_DOC,
        });
    }
    async models(res) {
        const credentials = resolveCredentials(this.env).credentials;
        let catalog = loadPersistedModels() ?? CATALOG;
        let live = false;
        if (credentials) {
            try {
                const remote = await fetchRemoteModels(credentials, this.fetcher);
                if (remote.length > 0) {
                    catalog = catalogFromRemote(remote);
                    persistModels(catalog);
                    live = true;
                }
            }
            catch (err) {
                log.warn("live model list failed; serving the cached catalogue", {
                    error: String(err),
                });
            }
        }
        const data = Object.entries(catalog).map(([id, info]) => this.modelRecord(id, info));
        this.json(res, 200, { object: "list", data, live });
    }
    /** One model, including every raw /v1/model/builtin field. */
    modelRecord(id, info) {
        const upstream = info.upstream ?? CATALOG[id]?.upstream ?? {};
        return {
            ...upstream,
            id,
            object: "model",
            created: 0,
            owned_by: PROVIDER_ID,
            name: info.name,
            context_length: info.limit?.context ?? 0,
            max_output_tokens: info.limit?.output ?? 0,
            supports_images: info.modalities?.input?.includes("image") ?? false,
            upstream,
        };
    }
    modelInfo(res, id) {
        const catalog = loadPersistedModels() ?? CATALOG;
        const info = catalog[id];
        if (!info) {
            return this.json(res, 404, {
                error: { message: `unknown model: ${id}`, type: "not_found" },
            });
        }
        this.json(res, 200, this.modelRecord(id, info));
    }
    async usage(res) {
        const credentials = this.requireCredentials(res);
        if (!credentials)
            return;
        try {
            const signed = await signRequestHuawei({
                ak: credentials.ak,
                sk: credentials.sk,
                securityToken: credentials.securityToken,
                method: "GET",
                url: STATISTICS_URL,
                extraHeaders: {
                    "content-type": "application/json",
                    "agent-type": "PromptCenter",
                    "x-language": "zh-cn",
                },
            });
            const response = await this.fetcher(STATISTICS_URL, {
                headers: signed.headers,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (!response.ok) {
                return this.json(res, 502, {
                    error: {
                        message: `CodeArts usage request failed: HTTP ${response.status}`,
                        type: "upstream_error",
                    },
                });
            }
            this.json(res, 200, usageFromStatistics(await response.json()));
        }
        catch (err) {
            this.json(res, 502, {
                error: {
                    message: `CodeArts usage request failed: ${err instanceof Error ? err.message : String(err)}`,
                    type: "upstream_error",
                },
            });
        }
    }
    // -------------------------------------------------------------------------
    // Chat forwarding
    // -------------------------------------------------------------------------
    /**
     * Cached SM4-GCM session key. Returns null (and logs) when negotiation fails
     * so callers silently fall back to a signed plaintext request.
     */
    async transportKeyFor(accountId, credentials) {
        const cached = this.transportKeys.get(accountId);
        if (cached && sessionKeyUsable(cached))
            return cached;
        try {
            const baseUrl = new URL(this.upstreamBase).origin;
            const key = await negotiateSessionKey(credentials, this.fetcher, baseUrl);
            this.transportKeys.set(accountId, key);
            log.info("CodeArts transport key negotiated", { account: accountId, keyId: key.keyId });
            return key;
        }
        catch (err) {
            this.transportKeys.delete(accountId);
            log.warn("CodeArts key exchange failed; using plaintext", {
                account: accountId,
                error: err instanceof Error ? err.message : String(err),
            });
            return null;
        }
    }
    async forwardChat(req, res) {
        if (!this.accountPool.hasAnyAccount()) {
            this.json(res, 401, {
                error: {
                    message: "CodeArts 未配置任何可用账号。请打开 /dashboard 添加 OAuth 或 AK/SK 账号，或设置 CODEARTS_CLI_AK / CODEARTS_CLI_SK。",
                    code: "codearts_missing_credentials",
                    type: "authentication_error",
                    doc: CREDENTIALS_DOC,
                },
            });
            return;
        }
        const prepared = prepareOpenAIBody(await this.collectBody(req), this.visionEnv());
        const body = prepared.body;
        const target = `${this.upstreamBase}/chat/completions`;
        const model = prepared.model;
        // Arm the client-gone signal before queuing: a caller that hangs up while
        // waiting for a slot must not be admitted later.
        const clientGone = new AbortController();
        const onClientGone = () => clientGone.abort();
        res.on("close", onClientGone);
        req.on("aborted", onClientGone);
        this.gate.setLimit(this.accountPool.totalCapacity());
        const outcome = await this.gate.acquire(`chat ${model || "unknown"}`, clientGone.signal);
        if (outcome === "queue-full") {
            res.setHeader("retry-after", "1");
            this.json(res, 429, {
                error: {
                    message: QUEUE_FULL_MESSAGE,
                    code: "codearts_queue_full",
                    type: "rate_limit_error",
                },
            });
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        if (outcome === "abandoned") {
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        if (clientGone.signal.aborted) {
            this.gate.release();
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        const leaseResult = await this.accountPool.acquire(`chat ${model || "unknown"}`, clientGone.signal);
        if (leaseResult === "queue-full") {
            this.gate.release();
            res.setHeader("retry-after", "1");
            this.json(res, 429, {
                error: {
                    message: QUEUE_FULL_MESSAGE,
                    code: "codearts_queue_full",
                    type: "rate_limit_error",
                },
            });
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        if (leaseResult === "abandoned") {
            this.gate.release();
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        if (leaseResult === "no-account") {
            this.gate.release();
            this.detachClientGone(req, res, onClientGone);
            this.json(res, 401, {
                error: {
                    message: "CodeArts 未配置任何可用账号。请打开 /dashboard 添加 OAuth 或 AK/SK 账号，或设置 CODEARTS_CLI_AK / CODEARTS_CLI_SK。",
                    code: "codearts_missing_credentials",
                    type: "authentication_error",
                    doc: CREDENTIALS_DOC,
                },
            });
            return;
        }
        let lease = leaseResult;
        const idle = new AbortController();
        let idleTimer = null;
        const armIdle = () => {
            if (idleTimer)
                clearTimeout(idleTimer);
            idleTimer = setTimeout(() => idle.abort(new Error("upstream silent")), UPSTREAM_IDLE_TIMEOUT_MS);
            idleTimer.unref?.();
        };
        const signal = mergeAbortSignals(clientGone.signal, idle.signal);
        try {
            armIdle();
            // Sign after admission: a long queue wait must not age the signature.
            const sessionId = clientSessionId(req) || prepared.sessionId || FALLBACK_SESSION_ID;
            const clientHeaders = codeartsClientHeaders(sessionId, prepared.model);
            const pathname = new URL(target).pathname;
            // Encrypted requests sign only the base headers, exactly like the CLI;
            // tracing and X-Encrypt headers are attached after signing.
            const send = async (credentials, encryptWith) => {
                let payload = body;
                let signedHeaders;
                let encryptHeaders = {};
                if (encryptWith) {
                    const encrypted = encryptChatBody(new TextDecoder().decode(body), encryptWith, "POST", pathname);
                    payload = encrypted.body;
                    encryptHeaders = encrypted.headers;
                    signedHeaders = { "content-type": "application/octet-stream" };
                }
                else {
                    signedHeaders = { "content-type": "application/json", ...clientHeaders };
                }
                const signed = await signRequestHuawei({
                    ak: credentials.ak,
                    sk: credentials.sk,
                    securityToken: credentials.securityToken,
                    method: "POST",
                    url: target,
                    body: typeof payload === "string" ? new TextEncoder().encode(payload) : payload,
                    extraHeaders: signedHeaders,
                });
                const headers = new Headers(signed.headers);
                if (encryptWith) {
                    for (const [key, value] of Object.entries(clientHeaders))
                        headers.set(key, value);
                    for (const [key, value] of Object.entries(encryptHeaders))
                        headers.set(key, value);
                }
                const accept = req.headers.accept;
                if (typeof accept === "string" && accept)
                    headers.set("accept", accept);
                headers.set("user-agent", `opencode/${CODEARTS_CLIENT_VERSION}`);
                return this.fetcher(target, { method: "POST", headers, body: payload, signal });
            };
            let encryptedKey = null;
            if (transportEncryptEffective(this.env)) {
                encryptedKey = await this.transportKeyFor(lease.account.id, lease.account.credentials);
            }
            if (!res.headersSent) {
                res.setHeader("x-codearts-transport", encryptedKey === null ? "plaintext" : "sm4-gcm");
            }
            let upstream;
            try {
                upstream = await send(lease.account.credentials, encryptedKey);
            }
            catch (err) {
                if (clientGone.signal.aborted)
                    return;
                if (encryptedKey) {
                    // Ambiguous failure: the encrypted request may have reached upstream.
                    // Do not replay it as plaintext; that could execute the generation twice.
                    log.warn("encrypted request failed; not retrying plaintext to avoid duplicate generation", {
                        error: err instanceof Error ? err.message : String(err),
                    });
                    this.transportKeys.delete(lease.account.id);
                    encryptedKey = null;
                    if (!res.headersSent) {
                        res.setHeader("x-codearts-transport", "plaintext-fallback");
                        const hint = describeNetworkError(err, target);
                        this.json(res, 502, {
                            error: {
                                message: hint ??
                                    `CodeArts encrypted request failed: ${err instanceof Error ? err.message : String(err)}`,
                                type: "upstream_error",
                            },
                        });
                    }
                    return;
                }
                else {
                    if (!res.headersSent) {
                        const hint = describeNetworkError(err, target);
                        this.json(res, 502, {
                            error: {
                                message: hint ??
                                    `CodeArts upstream request failed: ${err instanceof Error ? err.message : String(err)}`,
                                type: "upstream_error",
                            },
                        });
                    }
                    return;
                }
            }
            if (encryptedKey && !upstream.ok) {
                const text = await upstream.text();
                // Only explicit encryption errors use the plaintext fallback. Generic
                // 400/404/405/415 responses can be ordinary parameter/model errors and
                // must be surfaced unchanged rather than replayed as plaintext.
                const rejected = /ENCRYPT_[A-Z0-9_]+/.test(text)
                    || /encrypt(?:ion)?[^\n]{0,100}(?:not supported|unsupported|disabled|required)/i.test(text);
                if (rejected) {
                    log.warn("encrypted request rejected; retrying plaintext", {
                        status: upstream.status,
                    });
                    this.transportKeys.delete(lease.account.id);
                    encryptedKey = null;
                    res.setHeader("x-codearts-transport", "plaintext-fallback");
                    upstream = await send(lease.account.credentials, null);
                }
                else {
                    upstream = new Response(text, {
                        status: upstream.status,
                        statusText: upstream.statusText,
                        headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
                    });
                }
            }
            if (encryptedKey && isEncryptedResponse(upstream)) {
                upstream = decryptResponseStream(upstream, encryptedKey);
            }
            if (!upstream.ok) {
                let text = await upstream.text();
                if (isCredentialFailure(upstream.status, text) && lease.account.id !== ENV_ACCOUNT_ID) {
                    log.warn("account credential rejected; failing over", {
                        account: lease.account.id,
                        status: upstream.status,
                    });
                    this.accountPool.markAuthFailure(lease.account.id, text.slice(0, 300));
                    lease.release();
                    const retryLease = await this.accountPool.acquire(`chat ${model || "unknown"}`, clientGone.signal);
                    if (typeof retryLease === "object") {
                        lease = retryLease;
                        encryptedKey = transportEncryptEffective(this.env)
                            ? await this.transportKeyFor(lease.account.id, lease.account.credentials)
                            : null;
                        try {
                            upstream = await send(lease.account.credentials, encryptedKey);
                            text = upstream.ok ? "" : await upstream.text();
                        }
                        catch (retryErr) {
                            if (!res.headersSent) {
                                const hint = describeNetworkError(retryErr, target);
                                this.json(res, 502, {
                                    error: {
                                        message: hint ??
                                            `CodeArts upstream request failed: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
                                        type: "upstream_error",
                                    },
                                });
                            }
                            return;
                        }
                    }
                }
                if (!upstream.ok && isConcurrencyLimit(text) && lease.account.id !== ENV_ACCOUNT_ID) {
                    log.warn("account session slots exhausted; failing over", { account: lease.account.id });
                    this.accountPool.markUnhealthy(lease.account.id, "concurrency limit", 30_000);
                    lease.release();
                    const retryLease = await this.accountPool.acquire(`chat ${model || "unknown"}`, clientGone.signal);
                    if (typeof retryLease === "object") {
                        lease = retryLease;
                        encryptedKey = transportEncryptEffective(this.env)
                            ? await this.transportKeyFor(lease.account.id, lease.account.credentials)
                            : null;
                        try {
                            upstream = await send(lease.account.credentials, encryptedKey);
                            text = upstream.ok ? "" : await upstream.text();
                        }
                        catch (retryErr) {
                            if (!res.headersSent) {
                                const hint = describeNetworkError(retryErr, target);
                                this.json(res, 502, {
                                    error: {
                                        message: hint ??
                                            `CodeArts upstream request failed: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
                                        type: "upstream_error",
                                    },
                                });
                            }
                            return;
                        }
                    }
                }
                if (!upstream.ok) {
                    if (isConcurrencyLimit(text)) {
                        log.warn("upstream reports 3 concurrent sessions; returning 429 to the client");
                        this.json(res, 429, {
                            error: {
                                message: QUEUE_FULL_MESSAGE,
                                code: "codearts_concurrency_limit",
                                type: "rate_limit_error",
                            },
                        });
                        return;
                    }
                    if (isContextLimit(text)) {
                        this.json(res, upstream.status, {
                            error: {
                                message: `${text.slice(0, 500)}\n\n${contextLimitHint(model)}`,
                                code: "codearts_context_limit",
                                type: "invalid_request_error",
                            },
                        });
                        return;
                    }
                    if (isUpstreamRateLimit(text)) {
                        const retryAfter = upstream.headers.get("retry-after")?.trim() || "2";
                        res.setHeader("retry-after", retryAfter);
                        log.warn("upstream model rate limit; returning retryable 429", {
                            status: upstream.status,
                            model,
                        });
                        this.json(res, 429, {
                            error: {
                                message: `CodeArts 上游限流，请稍后重试。${text.slice(0, 300)}`,
                                code: "codearts_upstream_rate_limit",
                                type: "rate_limit_error",
                            },
                        });
                        return;
                    }
                    res.statusCode = upstream.status;
                    this.copyResponseHeaders(res, upstream);
                    res.end(text);
                    return;
                }
            }
            this.accountPool.markHealthy(lease.account.id);
            const contentType = upstream.headers.get("content-type") ?? "";
            if (!upstream.body) {
                res.statusCode = upstream.status;
                this.copyResponseHeaders(res, upstream);
                res.flushHeaders();
                res.end();
                return;
            }
            if (!contentType.includes("text/event-stream")) {
                try {
                    const text = await upstream.text();
                    const business = businessErrorFromText(text, model);
                    if (business) {
                        log.warn("upstream business error in non-stream response", { model, code: business.code });
                        this.json(res, business.status, businessErrorPayload(business));
                        return;
                    }
                    const filtered = contentFilterMessageFromText(text);
                    if (filtered) {
                        log.warn("upstream content filter rejected the request", { model });
                        this.json(res, 400, contentFilterResponse(filtered));
                        return;
                    }
                    res.statusCode = upstream.status;
                    this.copyResponseHeaders(res, upstream);
                    res.flushHeaders();
                    res.end(normalizeChatCompletionBody(text));
                }
                catch (err) {
                    if (!clientGone.signal.aborted) {
                        log.warn("chat response ended early", {
                            error: err instanceof Error ? err.message : String(err),
                        });
                    }
                    if (!res.writableEnded)
                        res.end();
                }
                return;
            }
            // CodeArts may return an SSE body for a non-stream request. Convert a
            // successful final record to JSON and surface 200 business errors as
            // real HTTP errors before any stream framing is sent.
            if (!bodyWantsStream(body)) {
                const text = await upstream.text();
                const business = businessErrorFromText(text, model);
                if (business) {
                    log.warn("upstream business error in non-stream response", { model, code: business.code });
                    this.json(res, business.status, businessErrorPayload(business));
                    return;
                }
                const completion = chatCompletionFromSseText(text);
                if (completion !== null) {
                    this.json(res, 200, completion);
                    return;
                }
                this.json(res, 502, {
                    error: {
                        message: "CodeArts returned an unexpected non-stream response",
                        type: "upstream_error",
                        code: "codearts_invalid_response",
                    },
                });
                return;
            }
            res.statusCode = upstream.status;
            this.copyResponseHeaders(res, upstream);
            res.flushHeaders();
            const state = {
                base: null,
                content: "",
                reasoning: "",
                toolCalls: false,
                fallback: false,
                sawFinish: false,
                contentFiltered: false,
                businessError: false,
            };
            const shouldFallback = () => !state.fallback &&
                !state.content.trim() &&
                Boolean(state.reasoning.trim()) &&
                !state.toolCalls;
            const write = async (text) => {
                if (res.writableEnded || res.destroyed)
                    return;
                if (!res.write(text)) {
                    await new Promise((resolve) => {
                        res.once("drain", resolve);
                        res.once("close", resolve);
                    });
                }
            };
            const fallbackChunk = (finish) => {
                const chunk = {
                    ...(state.base ?? {}),
                    choices: [
                        {
                            index: 0,
                            delta: { content: state.reasoning },
                            finish_reason: finish,
                        },
                    ],
                };
                return `data: ${JSON.stringify(chunk)}\n\n`;
            };
            const finishChunk = (reason) => {
                const chunk = {
                    ...(state.base ?? {}),
                    choices: [{ index: 0, delta: {}, finish_reason: reason }],
                };
                return `data: ${JSON.stringify(chunk)}\n\n`;
            };
            const processData = async (line) => {
                const payload = line.slice(5).trimStart();
                if (payload.trim() === "[DONE]") {
                    if (!state.sawFinish) {
                        if (shouldFallback()) {
                            await write(fallbackChunk(null));
                            state.fallback = true;
                        }
                        await write(finishChunk(state.toolCalls ? "tool_calls" : "stop"));
                        state.sawFinish = true;
                    }
                    await write(`${line}\n`);
                    return;
                }
                let json;
                try {
                    json = JSON.parse(payload);
                }
                catch {
                    await write(`${line}\n`);
                    return;
                }
                if (state.contentFiltered || state.businessError)
                    return;
                const business = businessErrorFromRecord(json, model);
                if (business) {
                    log.warn("upstream business error in stream", { model, code: business.code });
                    state.businessError = true;
                    state.sawFinish = true;
                    await write(`data: ${JSON.stringify(businessErrorPayload(business))}\n\n`);
                    return;
                }
                const filtered = contentFilterMessage(json);
                if (filtered) {
                    log.warn("upstream content filter rejected the stream", { model });
                    state.contentFiltered = true;
                    state.sawFinish = true;
                    await write(`data: ${JSON.stringify(contentFilterResponse(filtered))}\n\n`);
                    return;
                }
                state.base = json;
                const choices = json.choices;
                const choice = Array.isArray(choices) ? choices[0] : undefined;
                if (choice && typeof choice === "object") {
                    const record = choice;
                    const delta = record.delta;
                    if (delta && typeof delta === "object") {
                        const d = delta;
                        if (typeof d.reasoning_content === "string") {
                            const cleaned = stripMessageEnd(d.reasoning_content);
                            d.reasoning_content = cleaned;
                            state.reasoning += cleaned;
                        }
                        if (typeof d.content === "string") {
                            const cleaned = stripMessageEnd(d.content);
                            d.content = cleaned;
                            state.content += cleaned;
                        }
                        if (Array.isArray(d.tool_calls) && d.tool_calls.length > 0) {
                            state.toolCalls = true;
                        }
                    }
                    const finish = record.finish_reason;
                    if (typeof finish === "string" && finish) {
                        state.sawFinish = true;
                        if (finish === "stop" && shouldFallback()) {
                            await write(fallbackChunk(null));
                            state.fallback = true;
                        }
                    }
                }
                await write(`data: ${JSON.stringify(json)}\n`);
            };
            const reader = upstream.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done)
                        break;
                    armIdle();
                    if (res.writableEnded || res.destroyed) {
                        idle.abort();
                        break;
                    }
                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split("\n");
                    buffer = lines.pop() ?? "";
                    for (const line of lines) {
                        if (line.startsWith("data:"))
                            await processData(line);
                        else
                            await write(`${line}\n`);
                    }
                }
                buffer += decoder.decode();
                if (buffer) {
                    if (buffer.startsWith("data:"))
                        await processData(buffer);
                    else
                        await write(buffer);
                }
                if (!state.sawFinish) {
                    if (shouldFallback()) {
                        await write(fallbackChunk(null));
                        state.fallback = true;
                    }
                    await write(finishChunk(state.toolCalls ? "tool_calls" : "stop"));
                    state.sawFinish = true;
                }
            }
            catch (err) {
                if (!clientGone.signal.aborted) {
                    log.warn("chat stream ended early", {
                        error: err instanceof Error ? err.message : String(err),
                    });
                }
            }
            finally {
                if (!res.writableEnded)
                    res.end();
            }
        }
        finally {
            if (idleTimer)
                clearTimeout(idleTimer);
            this.detachClientGone(req, res, onClientGone);
            lease.release();
            this.gate.release();
        }
    }
    // -------------------------------------------------------------------------
    // Anthropic Messages compatibility (Claude Code and other Anthropic clients)
    // -------------------------------------------------------------------------
    /** Vision fallback model from console settings, merged into the env. */
    visionEnv() {
        const settings = loadSettings(this.env);
        if (!settings.visionModel)
            return this.env;
        return { ...this.env, CODEARTS_VISION_MODEL: settings.visionModel };
    }
    /** Pick the CodeArts model for an Anthropic request. */
    anthropicModel(requested) {
        const catalog = loadPersistedModels() ?? CATALOG;
        const clean = requested.trim().replace(/^codearts\//, "");
        if (clean && catalog[clean])
            return clean;
        const configured = effectiveSettings(this.env).anthropicModel;
        return configured || DEFAULT_ANTHROPIC_MODEL;
    }
    anthropicError(res, status, type, message) {
        this.json(res, status, { type: "error", error: { type, message } });
    }
    async forwardAnthropic(req, res) {
        if (!this.accountPool.hasAnyAccount()) {
            this.anthropicError(res, 401, "authentication_error", "CodeArts 未配置任何可用账号。请打开 /dashboard 添加 OAuth 或 AK/SK 账号。");
            return;
        }
        const raw = await this.collectBody(req);
        let anthropicReq;
        try {
            anthropicReq = JSON.parse(new TextDecoder().decode(raw));
        }
        catch {
            this.anthropicError(res, 400, "invalid_request_error", "Invalid JSON in request body");
            return;
        }
        const requestedModel = typeof anthropicReq.model === "string" ? anthropicReq.model : "";
        const upstreamModel = this.anthropicModel(requestedModel);
        const isStream = anthropicReq.stream === true;
        anthropicReq.model = upstreamModel;
        const openaiReq = anthropicToOpenaiChat(anthropicReq);
        const normalized = normalizeOpenAIChatBody(openaiReq);
        const routing = applyVisionRouting(normalized.body);
        const outbound = routing?.body ?? normalized.body;
        const body = new TextEncoder().encode(JSON.stringify(outbound));
        const target = `${this.upstreamBase}/chat/completions`;
        const clientGone = new AbortController();
        const onClientGone = () => clientGone.abort();
        res.on("close", onClientGone);
        req.on("aborted", onClientGone);
        this.gate.setLimit(this.accountPool.totalCapacity());
        const outcome = await this.gate.acquire(`anthropic ${requestedModel || upstreamModel}`, clientGone.signal);
        if (outcome === "queue-full") {
            res.setHeader("retry-after", "1");
            this.anthropicError(res, 429, "rate_limit_error", QUEUE_FULL_MESSAGE);
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        if (outcome === "abandoned") {
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        if (clientGone.signal.aborted) {
            this.gate.release();
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        const leaseResult = await this.accountPool.acquire(`anthropic ${requestedModel || upstreamModel}`, clientGone.signal);
        if (leaseResult === "queue-full") {
            this.gate.release();
            this.anthropicError(res, 429, "rate_limit_error", QUEUE_FULL_MESSAGE);
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        if (leaseResult === "abandoned") {
            this.gate.release();
            this.detachClientGone(req, res, onClientGone);
            return;
        }
        if (leaseResult === "no-account") {
            this.gate.release();
            this.detachClientGone(req, res, onClientGone);
            this.anthropicError(res, 401, "authentication_error", "CodeArts 未配置任何可用账号。请打开 /dashboard 添加 OAuth 或 AK/SK 账号。");
            return;
        }
        let lease = leaseResult;
        const idle = new AbortController();
        let idleTimer = null;
        const armIdle = () => {
            if (idleTimer)
                clearTimeout(idleTimer);
            idleTimer = setTimeout(() => idle.abort(new Error("upstream silent")), UPSTREAM_IDLE_TIMEOUT_MS);
            idleTimer.unref?.();
        };
        const signal = mergeAbortSignals(clientGone.signal, idle.signal);
        try {
            armIdle();
            const sessionId = clientSessionId(req) || FALLBACK_SESSION_ID;
            const send = async (credentials) => {
                const signed = await signRequestHuawei({
                    ak: credentials.ak,
                    sk: credentials.sk,
                    securityToken: credentials.securityToken,
                    method: "POST",
                    url: target,
                    body,
                    extraHeaders: {
                        "content-type": "application/json",
                        ...codeartsClientHeaders(sessionId, upstreamModel),
                    },
                });
                const headers = new Headers(signed.headers);
                headers.set("accept", isStream ? "text/event-stream" : "application/json");
                headers.set("user-agent", `opencode/${CODEARTS_CLIENT_VERSION}`);
                const anthropicVersion = req.headers["anthropic-version"];
                if (typeof anthropicVersion === "string" && anthropicVersion) {
                    headers.set("anthropic-version", anthropicVersion);
                }
                return this.fetcher(target, { method: "POST", headers, body, signal });
            };
            let upstream;
            try {
                upstream = await send(lease.account.credentials);
            }
            catch (err) {
                if (clientGone.signal.aborted)
                    return;
                if (!res.headersSent) {
                    const hint = describeNetworkError(err, target);
                    this.anthropicError(res, 502, "api_error", hint ??
                        `CodeArts upstream request failed: ${err instanceof Error ? err.message : String(err)}`);
                }
                return;
            }
            if (!upstream.ok) {
                let text = await upstream.text();
                if (isCredentialFailure(upstream.status, text) && lease.account.id !== ENV_ACCOUNT_ID) {
                    log.warn("anthropic account credential rejected; failing over", {
                        account: lease.account.id,
                        status: upstream.status,
                    });
                    this.accountPool.markAuthFailure(lease.account.id, text.slice(0, 300));
                    lease.release();
                    const retryLease = await this.accountPool.acquire(`anthropic ${requestedModel || upstreamModel}`, clientGone.signal);
                    if (typeof retryLease === "object") {
                        lease = retryLease;
                        try {
                            upstream = await send(lease.account.credentials);
                            text = upstream.ok ? "" : await upstream.text();
                        }
                        catch (retryErr) {
                            if (!res.headersSent) {
                                const hint = describeNetworkError(retryErr, target);
                                this.anthropicError(res, 502, "api_error", hint ??
                                    `CodeArts upstream request failed: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`);
                            }
                            return;
                        }
                    }
                }
                if (!upstream.ok && isConcurrencyLimit(text) && lease.account.id !== ENV_ACCOUNT_ID) {
                    log.warn("anthropic account session slots exhausted; failing over", { account: lease.account.id });
                    this.accountPool.markUnhealthy(lease.account.id, "concurrency limit", 30_000);
                    lease.release();
                    const retryLease = await this.accountPool.acquire(`anthropic ${requestedModel || upstreamModel}`, clientGone.signal);
                    if (typeof retryLease === "object") {
                        lease = retryLease;
                        try {
                            upstream = await send(lease.account.credentials);
                            text = upstream.ok ? "" : await upstream.text();
                        }
                        catch (retryErr) {
                            if (!res.headersSent) {
                                const hint = describeNetworkError(retryErr, target);
                                this.anthropicError(res, 502, "api_error", hint ??
                                    `CodeArts upstream request failed: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`);
                            }
                            return;
                        }
                    }
                }
                if (!upstream.ok) {
                    if (isConcurrencyLimit(text)) {
                        log.warn("anthropic upstream reports 3 concurrent sessions; returning 429");
                        this.anthropicError(res, 429, "rate_limit_error", QUEUE_FULL_MESSAGE);
                        return;
                    }
                    if (isContextLimit(text)) {
                        this.anthropicError(res, upstream.status, "invalid_request_error", `${text.slice(0, 500)}\n\n${contextLimitHint(upstreamModel)}`);
                        return;
                    }
                    const type = upstream.status === 401 || upstream.status === 403
                        ? "authentication_error"
                        : upstream.status === 400
                            ? "invalid_request_error"
                            : "api_error";
                    this.anthropicError(res, upstream.status, type, `Upstream returned HTTP ${upstream.status}: ${text.slice(0, 500)}`);
                    return;
                }
            }
            this.accountPool.markHealthy(lease.account.id);
            if (isStream) {
                if (!upstream.body) {
                    this.anthropicError(res, 502, "api_error", "Upstream returned no body for stream");
                    return;
                }
                const stream = openaiChatStreamToAnthropic(upstream.body, requestedModel || upstreamModel, armIdle);
                res.writeHead(200, {
                    "content-type": "text/event-stream",
                    "cache-control": "no-cache",
                    connection: "keep-alive",
                });
                const reader = stream.getReader();
                try {
                    for (;;) {
                        const { done, value } = await reader.read();
                        if (done)
                            break;
                        armIdle();
                        if (res.writableEnded || res.destroyed) {
                            idle.abort();
                            break;
                        }
                        if (!res.write(Buffer.from(value))) {
                            await new Promise((resolve) => {
                                res.once("drain", resolve);
                                res.once("close", resolve);
                            });
                        }
                    }
                }
                catch (err) {
                    if (!clientGone.signal.aborted) {
                        log.warn("anthropic stream ended early", {
                            error: err instanceof Error ? err.message : String(err),
                        });
                    }
                }
                finally {
                    await reader.cancel().catch(() => { });
                    if (!res.writableEnded)
                        res.end();
                }
                return;
            }
            const openaiResponse = await upstream.json();
            const anthropicResponse = openaiChatToAnthropic(openaiResponse, requestedModel || upstreamModel);
            this.json(res, 200, anthropicResponse);
        }
        finally {
            if (idleTimer)
                clearTimeout(idleTimer);
            this.detachClientGone(req, res, onClientGone);
            lease.release();
            this.gate.release();
        }
    }
    copyResponseHeaders(res, upstream) {
        const contentType = upstream.headers.get("content-type");
        if (contentType)
            res.setHeader("content-type", contentType);
        res.setHeader("cache-control", upstream.headers.get("cache-control") ?? "no-store");
        res.setHeader("x-codearts-upstream-status", String(upstream.status));
        const requestId = upstream.headers.get("x-request-id");
        if (requestId)
            res.setHeader("x-request-id", requestId);
    }
    detachClientGone(req, res, handler) {
        res.off("close", handler);
        req.off("aborted", handler);
    }
    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------
    requireCredentials(res) {
        const credentials = resolveCredentials(this.env).credentials;
        if (credentials)
            return credentials;
        this.json(res, 401, {
            error: {
                message: "CodeArts 未配置 AK/SK。请设置环境变量 CODEARTS_CLI_AK 和 CODEARTS_CLI_SK，然后重启 opencode。",
                code: "codearts_missing_credentials",
                type: "authentication_error",
                doc: CREDENTIALS_DOC,
            },
        });
        return null;
    }
    async collectBody(req) {
        const chunks = [];
        for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const merged = Buffer.concat(chunks);
        const out = new Uint8Array(merged.byteLength);
        out.set(merged);
        return out;
    }
    json(res, status, body) {
        if (res.headersSent) {
            if (!res.writableEnded)
                res.end();
            return;
        }
        const payload = JSON.stringify(body);
        res.writeHead(status, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(payload),
            "cache-control": "no-store",
        });
        res.end(payload);
    }
}

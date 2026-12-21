// Local web console: multi-account OAuth/AK-SK management, daily check-in and
// per-account credit display. Bound to the same loopback listener as the proxy.
//
// Security model: the listener is 127.0.0.1 only, requests must carry a
// same-origin Host header, and every mutating API call needs the random CSRF
// token injected into the page. SKs and OAuth tokens are never returned.
import { randomBytes } from "node:crypto";
import { DEFAULT_ACCOUNT_MAX_CONCURRENT, ENV_ACCOUNT_ID, addAkskAccount, deleteAccount, loadAccounts, maskAk, updateAccount, updateOAuthCredential, upsertOAuthAccount, } from "./accounts.js";
import { OAUTH_DUMMY_KEY, PLUGIN_VERSION, PROVIDER_ID, log } from "./config.js";
import { refreshWebCredential, startOAuthFlow } from "./oauth.js";
import { LOG_LEVELS, MAX_SETTING_CONCURRENCY, MAX_SETTING_COOLDOWN_SEC, MAX_SETTING_QUEUE, effectiveSettings, loadSettings, saveSettings, settingsFilePath, } from "./settings.js";
import { claimDailyWelfare, fetchAccountUsage, fetchDailyWelfare } from "./welfare.js";
const STATE_TTL_MS = 60_000;
const FLOW_TTL_MS = 10 * 60_000;
function jsonResponse(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(payload),
        "cache-control": "no-store",
    });
    res.end(payload);
}
function htmlResponse(res, html) {
    res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(html),
        "cache-control": "no-store",
    });
    res.end(html);
}
async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > 1_000_000)
            return null;
        chunks.push(buf);
    }
    try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : null;
    }
    catch {
        return null;
    }
}
export class WebConsole {
    env;
    fetcher;
    port;
    hostname;
    upstreamBase;
    accountPool;
    onSettingsChange;
    csrf = randomBytes(16).toString("hex");
    flows = new Map();
    stateCache = new Map();
    lastAutoClaim = null;
    constructor(options) {
        this.env = options.env;
        this.fetcher = options.fetcher;
        this.port = options.port;
        this.hostname = options.hostname;
        this.upstreamBase = options.upstreamBase;
        this.accountPool = options.accountPool;
        this.onSettingsChange = options.onSettingsChange;
    }
    /** Record the latest automatic check-in result for the console. */
    setAutoClaimReport(report) {
        this.lastAutoClaim = report;
        this.stateCache.clear();
    }
    /** Handle a console route; returns false when the path belongs elsewhere. */
    async handle(req, res, pathname) {
        if (pathname !== "/dashboard" && !pathname.startsWith("/api/console/"))
            return false;
        if (!this.hostAllowed(req)) {
            jsonResponse(res, 403, { error: "forbidden host" });
            return true;
        }
        if (pathname === "/dashboard") {
            htmlResponse(res, this.page());
            return true;
        }
        if (req.method !== "GET" && !this.csrfValid(req)) {
            jsonResponse(res, 403, { error: "invalid csrf token" });
            return true;
        }
        try {
            await this.route(req, res, pathname);
        }
        catch (err) {
            log.warn("web console request failed", { error: err instanceof Error ? err.message : String(err) });
            jsonResponse(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
        return true;
    }
    hostAllowed(req) {
        const host = (req.headers.host ?? "").toLowerCase();
        if (!host)
            return false;
        const hostname = host.replace(/:\d+$/, "").replace(/^\[/, "").replace(/\]$/, "");
        return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
    }
    csrfValid(req) {
        return req.headers["x-codearts-csrf"] === this.csrf;
    }
    async route(req, res, pathname) {
        if (pathname === "/api/console/state" && req.method === "GET") {
            jsonResponse(res, 200, await this.state());
            return;
        }
        if (pathname === "/api/console/oauth/start" && req.method === "POST") {
            const flow = await startOAuthFlow(this.fetcher);
            const id = randomBytes(8).toString("hex");
            const state = { status: "pending", loginUrl: flow.loginUrl, startedAt: Date.now() };
            this.flows.set(id, state);
            flow.result
                .then(({ credential }) => {
                const account = upsertOAuthAccount(credential, undefined, this.env);
                state.status = "done";
                state.accountId = account.id;
                log.info("web console OAuth login completed", { account: account.id });
            })
                .catch((err) => {
                state.status = "error";
                state.error = err instanceof Error ? err.message : String(err);
            })
                .finally(() => {
                void flow.close();
            });
            jsonResponse(res, 200, { flow_id: id, login_url: flow.loginUrl });
            return;
        }
        if (pathname === "/api/console/oauth/status" && req.method === "GET") {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            const id = url.searchParams.get("flow") ?? "";
            this.pruneFlows();
            const state = this.flows.get(id);
            if (!state) {
                jsonResponse(res, 404, { error: "unknown flow" });
                return;
            }
            jsonResponse(res, 200, { flow_id: id, status: state.status, account_id: state.accountId, error: state.error });
            return;
        }
        if (pathname === "/api/console/accounts/aksk" && req.method === "POST") {
            const body = await readJson(req);
            if (!body)
                return jsonResponse(res, 400, { error: "invalid json" });
            const accessKeyId = typeof body.accessKeyId === "string" ? body.accessKeyId.trim() : "";
            const secretAccessKey = typeof body.secretAccessKey === "string" ? body.secretAccessKey.trim() : "";
            if (accessKeyId.length < 8 || secretAccessKey.length < 8) {
                return jsonResponse(res, 400, { error: "AK/SK 格式不正确" });
            }
            const securityToken = typeof body.securityToken === "string" ? body.securityToken.trim() : "";
            const label = typeof body.label === "string" ? body.label.trim() : "";
            const account = addAkskAccount({ accessKeyId, secretAccessKey, ...(securityToken ? { securityToken } : {}), ...(label ? { label } : {}) }, this.env);
            jsonResponse(res, 200, { ok: true, id: account.id });
            return;
        }
        if (pathname === "/api/console/claim" && req.method === "POST") {
            const body = await readJson(req);
            const accountId = typeof body?.accountId === "string" ? body.accountId : undefined;
            const results = await this.claim(accountId);
            jsonResponse(res, 200, results);
            return;
        }
        if (pathname === "/api/console/refresh" && req.method === "POST") {
            const result = await this.refreshAll();
            jsonResponse(res, 200, result);
            return;
        }
        if (pathname === "/api/console/settings" && req.method === "PATCH") {
            const body = await readJson(req);
            if (!body)
                return jsonResponse(res, 400, { error: "invalid json" });
            const next = { ...loadSettings(this.env) };
            const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
            if (has("transportEncrypt")) {
                if (body.transportEncrypt === null || body.transportEncrypt === "") {
                    delete next.transportEncrypt;
                }
                else if (typeof body.transportEncrypt !== "boolean") {
                    return jsonResponse(res, 400, { error: "transportEncrypt 必须为布尔值或 null" });
                }
                else {
                    next.transportEncrypt = body.transportEncrypt;
                }
            }
            if (has("maxConcurrency")) {
                const value = body.maxConcurrency;
                if (value === null || value === "")
                    delete next.maxConcurrency;
                else {
                    const n = Number(value);
                    if (!Number.isInteger(n) || n < 1 || n > MAX_SETTING_CONCURRENCY) {
                        return jsonResponse(res, 400, {
                            error: `默认并发必须在 1–${MAX_SETTING_CONCURRENCY} 之间`,
                        });
                    }
                    next.maxConcurrency = n;
                }
            }
            if (has("maxQueue")) {
                const value = body.maxQueue;
                if (value === null || value === "")
                    delete next.maxQueue;
                else {
                    const n = Number(value);
                    if (!Number.isInteger(n) || n < 0 || n > MAX_SETTING_QUEUE) {
                        return jsonResponse(res, 400, { error: `排队上限必须在 0–${MAX_SETTING_QUEUE} 之间` });
                    }
                    next.maxQueue = n;
                }
            }
            if (has("queueCooldownSec")) {
                const value = body.queueCooldownSec;
                if (value === null || value === "")
                    delete next.queueCooldownSec;
                else {
                    const n = Number(value);
                    if (!Number.isInteger(n) || n < 0 || n > MAX_SETTING_COOLDOWN_SEC) {
                        return jsonResponse(res, 400, {
                            error: `冷却秒数必须在 0–${MAX_SETTING_COOLDOWN_SEC} 之间`,
                        });
                    }
                    next.queueCooldownSec = n;
                }
            }
            for (const key of ["anthropicModel", "visionModel"]) {
                if (!has(key))
                    continue;
                const value = body[key];
                if (value === null || value === "") {
                    delete next[key];
                    continue;
                }
                if (typeof value !== "string") {
                    return jsonResponse(res, 400, { error: `${key} 必须为字符串` });
                }
                const model = value.trim().replace(/^codearts\//, "");
                if (!model)
                    delete next[key];
                else
                    next[key] = model;
            }
            if (has("logLevel")) {
                const value = body.logLevel;
                if (value === null || value === "")
                    delete next.logLevel;
                else if (typeof value !== "string" || !LOG_LEVELS.includes(value)) {
                    return jsonResponse(res, 400, { error: `logLevel 必须是 ${LOG_LEVELS.join("/")}` });
                }
                else {
                    next.logLevel = value;
                }
            }
            if (has("autoClaim")) {
                const value = body.autoClaim;
                if (value === null || value === "")
                    delete next.autoClaim;
                else if (typeof value !== "boolean") {
                    return jsonResponse(res, 400, { error: "autoClaim 必须为布尔值或 null" });
                }
                else {
                    next.autoClaim = value;
                }
            }
            if (!saveSettings(next, this.env)) {
                return jsonResponse(res, 500, { error: "设置保存失败" });
            }
            this.onSettingsChange?.();
            return jsonResponse(res, 200, { ok: true });
        }
        const accountMatch = pathname.match(/^\/api\/console\/accounts\/([^/]+)(?:\/(refresh))?$/);
        if (accountMatch) {
            const id = decodeURIComponent(accountMatch[1] ?? "");
            const action = accountMatch[2];
            if (action === "refresh" && req.method === "POST") {
                const result = await this.refresh(id);
                jsonResponse(res, result.ok ? 200 : 400, result);
                return;
            }
            if (req.method === "PATCH") {
                if (id === ENV_ACCOUNT_ID)
                    return jsonResponse(res, 400, { error: "环境变量账号只读" });
                const body = await readJson(req);
                if (!body)
                    return jsonResponse(res, 400, { error: "invalid json" });
                const patch = {};
                if (typeof body.enabled === "boolean")
                    patch.enabled = body.enabled;
                if (typeof body.pinned === "boolean")
                    patch.pinned = body.pinned;
                if (typeof body.label === "string")
                    patch.label = body.label;
                if (typeof body.maxConcurrent === "number")
                    patch.maxConcurrent = body.maxConcurrent;
                const account = updateAccount(id, patch, this.env);
                if (!account)
                    return jsonResponse(res, 404, { error: "account not found" });
                return jsonResponse(res, 200, { ok: true });
            }
            if (req.method === "DELETE") {
                if (id === ENV_ACCOUNT_ID)
                    return jsonResponse(res, 400, { error: "环境变量账号只读" });
                const ok = deleteAccount(id, this.env);
                return jsonResponse(res, ok ? 200 : 404, { ok });
            }
        }
        jsonResponse(res, 404, { error: "not found" });
    }
    pruneFlows() {
        const now = Date.now();
        for (const [id, state] of this.flows) {
            if (state.status !== "pending" && now - state.startedAt > FLOW_TTL_MS)
                this.flows.delete(id);
        }
    }
    usageAccount(account) {
        if (account.record)
            return account.record;
        const aksk = { accessKeyId: account.credentials.ak, secretAccessKey: account.credentials.sk };
        if (account.credentials.securityToken)
            aksk.securityToken = account.credentials.securityToken;
        return {
            id: account.id,
            kind: "aksk",
            label: account.label,
            enabled: true,
            pinned: false,
            maxConcurrent: DEFAULT_ACCOUNT_MAX_CONCURRENT,
            createdAt: 0,
            aksk,
        };
    }
    async cachedState(account) {
        const cached = this.stateCache.get(account.id);
        if (cached && Date.now() - cached.at < STATE_TTL_MS)
            return cached;
        const usageRecord = this.usageAccount(account);
        const [usage, welfare] = await Promise.all([
            fetchAccountUsage(usageRecord, this.fetcher).catch((err) => {
                return { windows: [], error: err instanceof Error ? err.message : String(err) };
            }),
            account.kind === "oauth" && account.record
                ? fetchDailyWelfare(account.record, this.fetcher).catch(() => null)
                : Promise.resolve(null),
        ]);
        const next = {
            at: Date.now(),
            usage: usage.windows.length > 0 ? usage : null,
            usageError: usage.error ?? null,
            welfare,
        };
        this.stateCache.set(account.id, next);
        return next;
    }
    async state() {
        const accounts = this.accountPool.list();
        const views = [];
        for (const entry of accounts) {
            const cached = await this.cachedState({
                id: entry.account.id,
                kind: entry.account.kind,
                label: entry.account.label,
                credentials: entry.account.credentials,
                ...(entry.account.record ? { record: entry.account.record } : {}),
            });
            const record = entry.account.record;
            views.push({
                id: entry.account.id,
                kind: entry.account.kind,
                label: entry.account.label,
                enabled: record?.enabled ?? true,
                pinned: record?.pinned ?? false,
                maxConcurrent: entry.account.maxConcurrent,
                readOnly: entry.account.readOnly,
                active: entry.active,
                unhealthy: entry.unhealthy,
                ak: maskAk(entry.account.credentials.ak),
                expiresAt: record?.kind === "oauth" ? record.oauth?.expires_at ?? null : null,
                stale: record?.stale === true,
                lastError: record?.lastError ?? null,
                createdAt: record?.createdAt ?? null,
                lastUsedAt: record?.lastUsedAt ?? null,
                usage: cached.usage,
                usageError: cached.usageError,
                welfare: cached.welfare,
            });
        }
        const port = this.port();
        const settings = effectiveSettings(this.env);
        return {
            version: PLUGIN_VERSION,
            provider: PROVIDER_ID,
            config: {
                openai_base_url: `http://${this.hostname}:${port}/v2`,
                anthropic_base_url: `http://${this.hostname}:${port}/anthropic`,
                api_key: OAUTH_DUMMY_KEY,
                upstream: this.upstreamBase,
                default_max_concurrent: settings.maxConcurrency,
                max_queue: settings.maxQueue,
                queue_cooldown_sec: settings.queueCooldownSec,
                anthropic_model: settings.anthropicModel,
                vision_model: settings.visionModel,
                log_level: settings.logLevel,
                transport_encrypt: settings.transportEncrypt.enabled,
                transport_encrypt_source: settings.transportEncrypt.source,
                auto_claim: settings.autoClaim,
                auto_claim_interval_hours: 5,
                auto_claim_last: this.lastAutoClaim,
                proxy_port: port,
                settings_file: settingsFilePath(this.env),
            },
            accounts: views,
            file: accountsFileSummary(),
        };
    }
    async claim(accountId) {
        const records = loadAccounts(this.env);
        const candidates = [];
        if (accountId) {
            const record = records.accounts[accountId];
            if (record && record.kind === "oauth" && record.oauth)
                candidates.push(record);
        }
        else {
            for (const id of records.order) {
                const record = records.accounts[id];
                // The enabled switch only controls chat routing; check-in still covers
                // every stored OAuth account, including disabled ones.
                if (record && record.kind === "oauth" && record.oauth)
                    candidates.push(record);
            }
        }
        if (candidates.length === 0) {
            return { ok: false, message: "没有可签到的 OAuth 账号（AK/SK 账号不支持签到）", results: [] };
        }
        const results = [];
        for (const record of candidates) {
            const outcome = await claimDailyWelfare(record, this.fetcher);
            results.push({ id: record.id, label: record.label, ...outcome });
            if (outcome.state === "claimed")
                this.stateCache.delete(record.id);
        }
        return { ok: results.some((item) => item.state === "claimed" || item.state === "already"), results };
    }
    async refresh(id) {
        const record = loadAccounts(this.env).accounts[id];
        if (!record || record.kind !== "oauth" || !record.oauth) {
            return { ok: false, error: "不是 OAuth 账号" };
        }
        try {
            const next = await refreshWebCredential(record.oauth, this.fetcher);
            updateOAuthCredential(id, next, this.env);
            this.stateCache.delete(id);
            return { ok: true };
        }
        catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
    }
    /** Refresh every stored OAuth credential in one pass (top-right button). */
    async refreshAll() {
        const records = loadAccounts(this.env);
        const results = [];
        for (const id of records.order) {
            const record = records.accounts[id];
            if (!record || record.kind !== "oauth" || !record.oauth)
                continue;
            const outcome = await this.refresh(id);
            if (outcome.ok === true)
                results.push({ id, label: record.label, ok: true });
            else
                results.push({ id, label: record.label, ok: false, error: String(outcome.error ?? "刷新失败") });
        }
        const refreshed = results.filter((item) => item.ok).length;
        const failed = results.length - refreshed;
        // The button also refreshes the visible state (credits / check-in status).
        this.stateCache.clear();
        return { ok: failed === 0, refreshed, failed, results };
    }
    page() {
        return PAGE_TEMPLATE.replace("__CSRF__", this.csrf).replace("__VERSION__", PLUGIN_VERSION);
    }
}
function accountsFileSummary() {
    try {
        return accountsFilePathForDisplay();
    }
    catch {
        return "accounts.json";
    }
}
function accountsFilePathForDisplay() {
    return "~/.config/opencode/opencode-codearts/accounts.json";
}
const PAGE_TEMPLATE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CodeArts 控制台</title>
<style>
  :root, :root[data-theme="light"] { color-scheme: light; --bg:#f5f6f8; --card:#fff; --text:#1d2129; --muted:#6b7280; --line:#e5e7eb; --accent:#2563eb; --ok:#16a34a; --warn:#d97706; --bad:#dc2626; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme: dark; --bg:#111827; --card:#1f2937; --text:#f3f4f6; --muted:#9ca3af; --line:#374151; --accent:#60a5fa; --ok:#4ade80; --warn:#fbbf24; --bad:#f87171; } }
  :root[data-theme="dark"] { color-scheme: dark; --bg:#111827; --card:#1f2937; --text:#f3f4f6; --muted:#9ca3af; --line:#374151; --accent:#60a5fa; --ok:#4ade80; --warn:#fbbf24; --bad:#f87171; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--text); }
  .wrap { max-width:1120px; margin:0 auto; padding:28px 20px 60px; }
  .topbar { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; margin-bottom:20px; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:var(--muted); margin-bottom:0; }
  #theme-toggle { flex:none; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px; margin-bottom:16px; }
  .card h2 { font-size:16px; margin:0 0 12px; }
  .row { display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  .grow { flex:1; }
  table { width:100%; border-collapse:collapse; }
  th,td { text-align:left; padding:9px 8px; border-bottom:1px solid var(--line); vertical-align:middle; font-size:13px; }
  th { color:var(--muted); font-weight:500; white-space:nowrap; }
  .badge { display:inline-block; padding:1px 7px; border-radius:999px; font-size:12px; border:1px solid var(--line); }
  .badge.ok { color:var(--ok); border-color:var(--ok); }
  .badge.warn { color:var(--warn); border-color:var(--warn); }
  .badge.bad { color:var(--bad); border-color:var(--bad); }
  .muted { color:var(--muted); }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  input[type=text],input[type=password],input[type=number] { background:transparent; color:inherit; border:1px solid var(--line); border-radius:7px; padding:6px 8px; font-size:13px; }
  select { background:transparent; color:inherit; border:1px solid var(--line); border-radius:7px; padding:6px 8px; font-size:13px; }
  input[type=number] { width:58px; }
  button { background:var(--accent); color:#fff; border:0; border-radius:7px; padding:7px 12px; font-size:13px; cursor:pointer; }
  button.secondary { background:transparent; color:var(--accent); border:1px solid var(--accent); }
  button.danger { background:transparent; color:var(--bad); border:1px solid var(--bad); }
  button:disabled { opacity:.45; cursor:not-allowed; }
  .switch { position:relative; display:inline-block; width:38px; height:21px; }
  .switch input { opacity:0; width:0; height:0; }
  .slider { position:absolute; inset:0; background:#9ca3af; border-radius:999px; transition:.15s; }
  .slider:before { content:""; position:absolute; width:17px; height:17px; left:2px; top:2px; background:#fff; border-radius:50%; transition:.15s; }
  .switch input:checked + .slider { background:var(--accent); }
  .switch input:checked + .slider:before { transform:translateX(17px); }
  .copy { cursor:pointer; color:var(--accent); font-size:12px; margin-left:6px; }
  .toast { position:fixed; right:20px; bottom:20px; background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 16px; box-shadow:0 8px 24px rgba(0,0,0,.15); max-width:440px; white-space:pre-wrap; display:none; }
  .form-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:10px; }
  label.field { display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--muted); }
  .hint { font-size:12px; color:var(--muted); margin-top:8px; }
  .claim-result { margin-top:12px; font-size:13px; }
  .claim-result div { padding:3px 0; }
  .footer { margin-top:24px; padding-top:14px; border-top:1px solid var(--line); color:var(--muted); font-size:12px; text-align:center; }
  .footer a { color:var(--accent); text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div>
      <h1>CodeArts 控制台 <span class="muted" style="font-size:13px">v__VERSION__</span></h1>
      <div class="sub">本地多账号管理 · OAuth / AK/SK · 一键签到 · 积分与过期时间</div>
    </div>
    <button class="secondary" id="theme-toggle" type="button">暗色模式</button>
  </div>

  <div class="card">
    <h2>接入信息</h2>
    <table>
      <tr><th style="width:180px">OpenAI Base URL</th><td class="mono" id="openai-base"></td></tr>
      <tr><th>Anthropic Base URL</th><td class="mono" id="anthropic-base"></td></tr>
      <tr><th>API Key</th><td class="mono" id="api-key"></td></tr>
      <tr><th>说明</th><td class="muted">API Key 只是本地代理的占位值，代理不校验；请勿把 17228 暴露到公网。</td></tr>
    </table>
  </div>

  <div class="card">
    <h2>运行设置</h2>
    <div class="form-grid">
      <label class="field">默认每账号并发<input type="number" id="set-max-concurrency" min="1" max="16"></label>
      <label class="field">排队上限<input type="number" id="set-max-queue" min="0" max="1000"></label>
      <label class="field">排队冷却（秒）<input type="number" id="set-cooldown" min="0" max="300"></label>
      <label class="field">Anthropic 模型<input type="text" id="set-anthropic" placeholder="glm-5.3-flash"></label>
      <label class="field">视觉回落模型<input type="text" id="set-vision" placeholder="glm-5.3-flash"></label>
      <label class="field">日志级别
        <select id="set-log-level">
          <option value="">跟随环境变量/默认</option>
          <option value="debug">debug</option>
          <option value="info">info</option>
          <option value="warn">warn</option>
          <option value="error">error</option>
        </select>
      </label>
    </div>
    <div class="row" style="margin-top:14px">
      <label class="switch"><input type="checkbox" id="set-transport"><span class="slider"></span></label>
      <span>传输加密（SM4-GCM，仅 OpenAI <code>/v2/chat/completions</code>）</span>
      <span class="muted" id="set-transport-source"></span>
    </div>
    <div class="row" style="margin-top:12px">
      <label class="switch"><input type="checkbox" id="set-auto-claim"><span class="slider"></span></label>
      <span>自动签到（启动时及每 5 小时：先刷新凭证，检测未签到才领取）</span>
      <span class="muted" id="set-auto-claim-state"></span>
    </div>
    <div class="row" style="margin-top:12px">
      <button id="settings-save">保存设置</button>
      <span class="muted" id="settings-state"></span>
    </div>
    <div class="hint">端口需通过 <code>CODEARTS_PROXY_PORT</code> 修改并重启；其余设置保存后对新请求生效。留空表示跟随环境变量/默认值；加密失败会自动回退明文。</div>
  </div>

  <div class="card">
    <div class="row" style="margin-bottom:12px">
      <h2 class="grow" style="margin:0">账号</h2>
      <button id="claim-all">一键签到</button>
      <button class="secondary" id="refresh-credentials" title="刷新所有已保存 OAuth 账号的临时凭证">刷新凭证</button>
    </div>
    <div style="overflow-x:auto">
      <table>
        <thead><tr><th>启用</th><th>名称</th><th>类型</th><th>状态</th><th>AK</th><th>过期时间</th><th>剩余积分</th><th>并发上限</th><th>今日签到</th><th>操作</th></tr></thead>
        <tbody id="accounts"></tbody>
      </table>
    </div>
    <div class="hint">环境变量（兜底）账号只读，始终作为最后一个候选；每个账号的并发上限默认 3，可按账号调整（1–16）。右上角“刷新凭证”会一次性刷新所有 OAuth 账号，并同步刷新积分与签到状态。</div>
    <div class="claim-result" id="claim-result"></div>
  </div>

  <div class="card">
    <div class="row" style="margin-bottom:12px">
      <h2 class="grow" style="margin:0">可用模型</h2>
      <button class="secondary" id="refresh-models">刷新模型</button>
      <span class="muted" id="models-state"></span>
    </div>
    <div style="overflow-x:auto">
      <table>
        <thead><tr><th>模型 ID</th><th>名称</th><th>上下文</th><th>最大输出</th><th>计价倍率</th><th>能力</th></tr></thead>
        <tbody id="models"></tbody>
      </table>
    </div>
    <div class="hint">列表来自上游 <code>/v1/model/builtin</code>；实时请求失败时显示本地缓存目录。</div>
  </div>

  <div class="card">
    <h2>添加 OAuth 账号</h2>
    <div class="row">
      <button id="oauth-start">登录新账号</button>
      <span class="muted" id="oauth-status"></span>
    </div>
    <div class="hint">点击后会在新标签页打开华为云授权页；登录完成会自动保存到本机，可添加多个账号。</div>
  </div>

  <div class="card">
    <h2>添加 AK/SK 账号</h2>
    <div class="form-grid">
      <label class="field">备注<input type="text" id="aksk-label" placeholder="例如：备用账号"></label>
      <label class="field">Access Key<input type="text" id="aksk-ak" autocomplete="off"></label>
      <label class="field">Secret Key<input type="password" id="aksk-sk" autocomplete="off"></label>
      <label class="field">Security Token（可选）<input type="password" id="aksk-token" autocomplete="off"></label>
    </div>
    <div class="row" style="margin-top:12px"><button id="aksk-add">添加 AK/SK 账号</button></div>
    <div class="hint">AK/SK 账号可用于聊天和查询积分，但不能领取每日签到（福利接口需要 OAuth 的 web token）。</div>
  </div>
  <div class="footer">开源仓库：<a href="https://github.com/wenyinos/opencode-codearts" target="_blank" rel="noreferrer">github.com/wenyinos/opencode-codearts</a> · MIT</div>
</div>
<div class="toast" id="toast"></div>

<script>
const CSRF = "__CSRF__";
const $ = (id) => document.getElementById(id);
const THEME_KEY = "codearts-console-theme";
function preferredTheme() {
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "dark" || theme === "light") root.dataset.theme = theme;
  else delete root.dataset.theme;
  const effective = theme === "dark" || theme === "light" ? theme : preferredTheme();
  const button = $("theme-toggle");
  if (button) button.textContent = effective === "dark" ? "亮色模式" : "暗色模式";
}
function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch {}
  applyTheme(saved === "dark" || saved === "light" ? saved : null);
  $("theme-toggle").addEventListener("click", () => {
    const current = document.documentElement.dataset.theme || preferredTheme();
    const next = current === "dark" ? "light" : "dark";
    try { localStorage.setItem(THEME_KEY, next); } catch {}
    applyTheme(next);
  });
  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (!document.documentElement.dataset.theme) applyTheme(null);
    });
  }
}
initTheme();
function esc(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function toast(msg) { const el = $("toast"); el.textContent = msg; el.style.display = "block"; clearTimeout(toast._t); toast._t = setTimeout(() => el.style.display = "none", 5000); }
async function api(path, options) {
  const opts = Object.assign({ headers: {} }, options || {});
  if (opts.method && opts.method !== "GET") opts.headers["x-codearts-csrf"] = CSRF;
  if (opts.body && !opts.headers["content-type"]) opts.headers["content-type"] = "application/json";
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || ("HTTP " + res.status));
  return data;
}
function fmtExpiry(iso) {
  if (!iso) return "长期";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return esc(iso);
  const d = new Date(t);
  const s = d.toLocaleString("zh-CN", { hour12: false });
  return (t < Date.now() ? "已过期 " : "") + s;
}
function creditText(usage) {
  if (!usage || !usage.windows || usage.windows.length === 0) return "—";
  const total = usage.windows.find(w => w.name === "总积分") || usage.windows[0];
  return "剩余 " + Math.round(total.remaining) + " / " + Math.round(total.limit);
}
function statusText(a) {
  if (!a.enabled) return ["已停用", "bad"];
  if (a.stale) return ["需重新登录", "bad"];
  if (a.expiresAt && Date.parse(a.expiresAt) < Date.now()) return ["已过期", "bad"];
  if (a.unhealthy) return ["异常冷却中", "warn"];
  if (a.active > 0) return ["使用中 " + a.active, "ok"];
  return ["正常", "ok"];
}
function welfareText(w) {
  if (!w) return "—";
  if (w.claimable) return "可领 " + Math.round(w.amount || 0);
  if (w.claimedToday) return "今日已领";
  return "不可用";
}
function modelCreditText(m) {
  const credits = Array.isArray(m.credit) ? m.credit : [];
  const parts = [];
  for (const c of credits) {
    if (!c || typeof c !== "object") continue;
    const ratio = String(c.ratio_display || c.ratio || "").trim();
    if (!ratio) continue;
    const slot = c.time_slot_id === "off_peak" ? "错峰 " : c.time_slot_id === "default" ? "默认 " : "";
    parts.push(slot + ratio);
  }
  return parts.length ? parts.join(" / ") : "—";
}
function modelCreditTitle(m) {
  const credits = Array.isArray(m.credit) ? m.credit : [];
  return credits.map(c => {
    const slot = c.time_slot_id === "off_peak" ? "错峰 " : c.time_slot_id === "default" ? "默认 " : "";
    return slot + "输入 " + (c.input_price ?? "?") + " / 缓存 " + (c.cache_price ?? "?") + " / 输出 " + (c.output_price ?? "?");
  }).join("\\n");
}
async function loadModels(silent) {
  if (!silent) $("models-state").textContent = "加载中…";
  try {
    const data = await api("/models");
    const tbody = $("models");
    tbody.innerHTML = "";
    for (const m of data.data || []) {
      const tr = document.createElement("tr");
      tr.innerHTML =
        '<td class="mono">' + esc(m.id) + '</td>' +
        '<td>' + esc(m.name || m.id) + '</td>' +
        '<td>' + Number(m.context_length || 0).toLocaleString("en-US") + '</td>' +
        '<td>' + Number(m.max_output_tokens || 0).toLocaleString("en-US") + '</td>' +
        '<td title="' + esc(modelCreditTitle(m)) + '">' + esc(modelCreditText(m)) + '</td>' +
        '<td>' + (m.supports_images ? "文本 + 图片" : "文本") + '</td>';
      tbody.appendChild(tr);
    }
    $("models-state").textContent = (data.live ? "实时" : "缓存") + " · " + (data.data || []).length + " 个模型 · " +
      new Date().toLocaleTimeString("zh-CN", { hour12: false });
  } catch (e) {
    $("models-state").textContent = "加载失败：" + String(e);
    throw e;
  }
}
async function load() {
  const data = await api("/api/console/state");
  $("openai-base").innerHTML = esc(data.config.openai_base_url) + '<span class="copy" data-copy="' + esc(data.config.openai_base_url) + '">复制</span>';
  $("anthropic-base").innerHTML = esc(data.config.anthropic_base_url) + '<span class="copy" data-copy="' + esc(data.config.anthropic_base_url) + '">复制</span>';
  $("api-key").innerHTML = esc(data.config.api_key) + '<span class="copy" data-copy="' + esc(data.config.api_key) + '">复制</span>';
  $("set-max-concurrency").value = data.config.default_max_concurrent;
  $("set-max-queue").value = data.config.max_queue;
  $("set-cooldown").value = data.config.queue_cooldown_sec;
  $("set-anthropic").value = data.config.anthropic_model;
  $("set-vision").value = data.config.vision_model;
  $("set-log-level").value = data.config.log_level;
  $("set-transport").checked = data.config.transport_encrypt;
  $("set-transport-source").textContent = data.config.transport_encrypt_source === "console" ? "控制台设置" : "环境变量";
  $("set-auto-claim").checked = data.config.auto_claim;
  const lastAuto = data.config.auto_claim_last;
  $("set-auto-claim-state").textContent = lastAuto
    ? "上次执行 " + new Date(lastAuto.ranAt).toLocaleString("zh-CN", { hour12: false }) +
      "（成功 " + lastAuto.claimed + "，跳过 " + lastAuto.skipped + "，失败 " + lastAuto.failed + "）"
    : "";
  const tbody = $("accounts");
  tbody.innerHTML = "";
  for (const a of data.accounts) {
    const tr = document.createElement("tr");
    const [st, cls] = statusText(a);
    const disabled = a.readOnly;
    tr.innerHTML =
      '<td>' + (disabled ? '<span class="muted">固定</span>' :
        '<label class="switch"><input type="checkbox" data-action="enabled" ' + (a.enabled ? "checked" : "") + '><span class="slider"></span></label>') + '</td>' +
      '<td>' + esc(a.label) + (a.pinned ? ' <span class="badge">置顶</span>' : '') + '</td>' +
      '<td><span class="badge">' + (a.kind === "oauth" ? "OAuth" : a.kind === "aksk" ? "AK/SK" : "环境变量") + '</span></td>' +
      '<td><span class="badge ' + cls + '">' + st + '</span></td>' +
      '<td class="mono">' + esc(a.ak) + '</td>' +
      '<td>' + fmtExpiry(a.expiresAt) + '</td>' +
      '<td title="' + esc((a.usage && a.usage.windows || []).map(w => w.name + ": " + Math.round(w.remaining) + "/" + Math.round(w.limit)).join("\\n")) + '">' + (a.usageError ? '<span class="badge bad">查询失败</span>' : creditText(a.usage)) + '</td>' +
      '<td><input type="number" min="1" max="16" value="' + a.maxConcurrent + '" data-action="maxConcurrent" ' + (disabled ? "disabled" : "") + '></td>' +
      '<td>' + welfareText(a.welfare) + '</td>' +
      '<td style="white-space:nowrap">' +
        (disabled ? '' : '<button class="secondary" data-action="pin">' + (a.pinned ? "取消置顶" : "置顶") + '</button> ') +
        (disabled ? '' : '<button class="danger" data-action="delete">删除</button>') +
      '</td>';
    tr.dataset.id = a.id;
    tbody.appendChild(tr);
  }
  tbody.querySelectorAll('[data-action="enabled"]').forEach(el => el.addEventListener("change", async (ev) => {
    const tr = ev.target.closest("tr"); try { await api("/api/console/accounts/" + encodeURIComponent(tr.dataset.id), { method: "PATCH", body: JSON.stringify({ enabled: ev.target.checked }) }); toast("已更新启用状态"); load(); } catch (e) { toast(String(e)); }
  }));
  tbody.querySelectorAll('[data-action="maxConcurrent"]').forEach(el => el.addEventListener("change", async (ev) => {
    const tr = ev.target.closest("tr"); try { await api("/api/console/accounts/" + encodeURIComponent(tr.dataset.id), { method: "PATCH", body: JSON.stringify({ maxConcurrent: Number(ev.target.value) }) }); toast("并发上限已更新"); } catch (e) { toast(String(e)); }
  }));
  tbody.querySelectorAll('[data-action="pin"]').forEach(el => el.addEventListener("click", async (ev) => {
    const tr = ev.target.closest("tr"); const current = ev.target.textContent === "取消置顶"; try { await api("/api/console/accounts/" + encodeURIComponent(tr.dataset.id), { method: "PATCH", body: JSON.stringify({ pinned: !current }) }); toast("已更新置顶"); load(); } catch (e) { toast(String(e)); }
  }));
  tbody.querySelectorAll('[data-action="delete"]').forEach(el => el.addEventListener("click", async (ev) => {
    const tr = ev.target.closest("tr"); if (!confirm("确定删除该账号？")) return; try { await api("/api/console/accounts/" + encodeURIComponent(tr.dataset.id), { method: "DELETE" }); toast("账号已删除"); load(); } catch (e) { toast(String(e)); }
  }));
  document.querySelectorAll(".copy").forEach(el => el.addEventListener("click", async () => { try { await navigator.clipboard.writeText(el.dataset.copy); toast("已复制"); } catch { toast("复制失败"); } }));
}
$("refresh-credentials").addEventListener("click", async (ev) => {
  const btn = ev.currentTarget;
  btn.disabled = true;
  try {
    const result = await api("/api/console/refresh", { method: "POST" });
    if (result.results.length === 0) {
      toast("没有可刷新的 OAuth 账号");
    } else {
      const summary = "凭证刷新完成：成功 " + result.refreshed + " 个" + (result.failed ? "，失败 " + result.failed + " 个" : "");
      const errors = result.results.filter(r => !r.ok).map(r => r.label + "：" + r.error).join("\\n");
      toast(errors ? summary + "\\n" + errors : summary);
    }
    await load();
  } catch (e) {
    toast(String(e));
  } finally {
    btn.disabled = false;
  }
});
$("set-transport").addEventListener("change", async (ev) => {
  const checked = ev.target.checked;
  try {
    await api("/api/console/settings", { method: "PATCH", body: JSON.stringify({ transportEncrypt: checked }) });
    toast(checked ? "传输加密已开启（新请求生效）" : "传输加密已关闭（新请求生效）");
    load();
  } catch (e) {
    ev.target.checked = !checked;
    toast(String(e));
  }
});
$("set-auto-claim").addEventListener("change", async (ev) => {
  const checked = ev.target.checked;
  try {
    await api("/api/console/settings", { method: "PATCH", body: JSON.stringify({ autoClaim: checked }) });
    toast(checked ? "自动签到已开启" : "自动签到已关闭");
    load();
  } catch (e) {
    ev.target.checked = !checked;
    toast(String(e));
  }
});
$("settings-save").addEventListener("click", async () => {
  const num = (id) => { const v = $(id).value.trim(); return v === "" ? null : Number(v); };
  try {
    await api("/api/console/settings", { method: "PATCH", body: JSON.stringify({
      maxConcurrency: num("set-max-concurrency"),
      maxQueue: num("set-max-queue"),
      queueCooldownSec: num("set-cooldown"),
      anthropicModel: $("set-anthropic").value.trim(),
      visionModel: $("set-vision").value.trim(),
      logLevel: $("set-log-level").value,
      autoClaim: $("set-auto-claim").checked,
    })});
    $("settings-state").textContent = "已保存";
    toast("运行设置已保存");
    load();
  } catch (e) { toast(String(e)); }
});
$("oauth-start").addEventListener("click", async () => {
  const win = window.open("about:blank", "_blank");
  try {
    const res = await api("/api/console/oauth/start", { method: "POST" });
    $("oauth-status").innerHTML = '等待浏览器授权… <a href="' + esc(res.login_url) + '" target="_blank">打开授权页</a>';
    if (win) win.location.href = res.login_url;
    const timer = setInterval(async () => {
      try {
        const st = await api("/api/console/oauth/status?flow=" + encodeURIComponent(res.flow_id));
        if (st.status === "done") { clearInterval(timer); $("oauth-status").textContent = "登录成功"; toast("OAuth 账号已添加"); load(); }
        else if (st.status === "error") { clearInterval(timer); $("oauth-status").textContent = "登录失败：" + (st.error || ""); }
      } catch (e) { clearInterval(timer); $("oauth-status").textContent = String(e); }
    }, 2000);
  } catch (e) { toast(String(e)); }
});
$("aksk-add").addEventListener("click", async () => {
  try {
    await api("/api/console/accounts/aksk", { method: "POST", body: JSON.stringify({
      label: $("aksk-label").value, accessKeyId: $("aksk-ak").value, secretAccessKey: $("aksk-sk").value, securityToken: $("aksk-token").value
    })});
    $("aksk-label").value = ""; $("aksk-ak").value = ""; $("aksk-sk").value = ""; $("aksk-token").value = "";
    toast("AK/SK 账号已添加"); load();
  } catch (e) { toast(String(e)); }
});
$("claim-all").addEventListener("click", async () => {
  try {
    const res = await api("/api/console/claim", { method: "POST" });
    const box = $("claim-result");
    if (!res.results || res.results.length === 0) { box.textContent = res.message || "没有可签到的账号"; return; }
    box.innerHTML = res.results.map(r => '<div><b>' + esc(r.label) + '</b>：' + esc(r.state === "claimed" ? ("成功 +" + r.amount) : r.state === "already" ? "今日已领" : "失败：" + r.message) + '</div>').join("");
    load();
  } catch (e) { toast(String(e)); }
});
$("refresh-models").addEventListener("click", () => loadModels().catch(e => toast(String(e))));
load().catch(e => toast(String(e)));
loadModels().catch(e => toast(String(e)));
setInterval(() => loadModels(true).catch(() => {}), 5 * 60 * 1000);
setInterval(() => load().catch(() => {}), 30000);
</script>
</body>
</html>`;

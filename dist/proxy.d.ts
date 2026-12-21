import { type Fetcher } from "./http.js";
/** Is this upstream error the account's 3-concurrent-session rejection? */
export declare function isConcurrencyLimit(bodyText: string): boolean;
/** Is this upstream error a prompt-too-long rejection? */
export declare function isContextLimit(bodyText: string): boolean;
/** Is this upstream error a model rate limit rather than a queue/session cap? */
export declare function isUpstreamRateLimit(bodyText: string): boolean;
/**
 * Normalize the local API prefix. `/v2` is the documented base (same as
 * opencode-deveco); bare paths and the legacy `/api/v2` / `/v1` prefixes used
 * by older client configs are accepted too.
 */
export declare function normalizeProxyPath(pathname: string): string;
export interface CodeArtsProxyOptions {
    port?: number;
    hostname?: string;
    /** Override only for tests; defaults to the real CodeArts API base. */
    upstreamBase?: string;
    /** Injectable fetch, used by tests to capture signed requests. */
    fetcher?: Fetcher;
    /** Injectable environment, used by tests. */
    env?: NodeJS.ProcessEnv;
    /** Concurrency gate overrides, used by tests. */
    maxConcurrency?: number;
    maxQueue?: number;
    queueCooldownMs?: number;
}
export declare class CodeArtsProxy {
    private readonly hostname;
    private port;
    private readonly upstreamBase;
    private readonly fetcher;
    private readonly env;
    private readonly gate;
    private readonly accountPool;
    private readonly autoClaim;
    private readonly webConsole;
    private readonly optionMaxConcurrency?;
    private readonly optionMaxQueue?;
    private readonly optionCooldownMs?;
    private server;
    /** SM4-GCM session keys, one per account (STS credentials differ). */
    private readonly transportKeys;
    constructor(options?: CodeArtsProxyOptions);
    /**
     * Apply persisted console settings to the live proxy: log level, default
     * per-account concurrency, queue limits and cooldown. Per-account overrides
     * remain in accounts.json; this only changes the defaults.
     */
    private applySettings;
    start(): Promise<void>;
    stop(): Promise<void>;
    getPort(): number;
    private handle;
    private status;
    private models;
    /** One model, including every raw /v1/model/builtin field. */
    private modelRecord;
    private modelInfo;
    private usage;
    /**
     * Cached SM4-GCM session key. Returns null (and logs) when negotiation fails
     * so callers silently fall back to a signed plaintext request.
     */
    private transportKeyFor;
    private forwardChat;
    /** Vision fallback model from console settings, merged into the env. */
    private visionEnv;
    /** Pick the CodeArts model for an Anthropic request. */
    private anthropicModel;
    private anthropicError;
    private forwardAnthropic;
    private copyResponseHeaders;
    private detachClientGone;
    private requireCredentials;
    private collectBody;
    private json;
}

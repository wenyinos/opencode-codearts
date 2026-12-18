import { type AccountRecord } from "./accounts.js";
import { type CodeArtsCredentials } from "./credentials.js";
export type AccountPoolFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type PooledKind = "oauth" | "aksk" | "env";
export interface PooledAccount {
    id: string;
    kind: PooledKind;
    label: string;
    credentials: CodeArtsCredentials;
    maxConcurrent: number;
    readOnly: boolean;
    /** The stored record; absent for the virtual environment account. */
    record?: AccountRecord;
}
export interface AccountLease {
    account: PooledAccount;
    release: () => void;
}
export type AcquireResult = AccountLease | "queue-full" | "abandoned" | "no-account";
export declare class AccountPool {
    private readonly env;
    private readonly fetcher;
    private queueLimit;
    private defaultMaxConcurrent;
    private readonly active;
    private readonly unhealthyUntil;
    private readonly refreshing;
    private readonly waiters;
    constructor(env?: NodeJS.ProcessEnv, options?: {
        fetcher?: AccountPoolFetcher;
        maxQueue?: number;
        defaultMaxConcurrent?: number;
    });
    setDefaultMaxConcurrent(maxConcurrent: number): void;
    setQueueLimit(maxQueue: number): void;
    /** Refresh expired OAuth records and return all usable candidates. */
    private candidates;
    private usable;
    private refresh;
    /**
     * Take one per-account slot. When every account is at its limit the caller
     * waits (bounded by the queue setting) instead of hitting the upstream's
     * hard 3-session rejection.
     */
    acquire(label: string, signal?: AbortSignal): Promise<AcquireResult>;
    private waitForChange;
    private release;
    private wakeAll;
    markUnhealthy(id: string, reason: string, cooldownMs?: number): void;
    markAuthFailure(id: string, reason: string): void;
    markHealthy(id: string): void;
    activeCount(id: string): number;
    private activeTotal;
    unhealthyCount(): number;
    /** Total slots, used to size the global gate: env is always the last fallback. */
    totalCapacity(): number;
    /** Is there at least one stored/environment account that could serve a request? */
    hasAnyAccount(): boolean;
    /** Snapshot for the web console. */
    list(): Array<{
        account: PooledAccount;
        active: number;
        unhealthy: boolean;
    }>;
}

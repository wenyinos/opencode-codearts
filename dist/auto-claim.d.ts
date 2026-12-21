import type { Fetcher } from "./http.js";
export declare const AUTO_CLAIM_INTERVAL_MS: number;
export declare const AUTO_CLAIM_START_DELAY_MS = 5000;
export type AutoClaimAction = "claimed" | "already" | "unavailable" | "failed";
export interface AutoClaimAccountResult {
    id: string;
    label: string;
    refresh: "ok" | "failed";
    action: AutoClaimAction;
    amount: number;
    message: string;
}
export interface AutoClaimReport {
    ranAt: string;
    refreshed: number;
    claimed: number;
    skipped: number;
    failed: number;
    results: AutoClaimAccountResult[];
}
/**
 * Refresh every OAuth credential, then check the daily welfare status before
 * claiming. Already-claimed accounts are skipped without a claim request.
 */
export declare function runAutoClaim(env?: NodeJS.ProcessEnv, fetcher?: Fetcher): Promise<AutoClaimReport>;
export interface AutoClaimSchedulerOptions {
    env: NodeJS.ProcessEnv;
    fetcher: Fetcher;
    /** Read the current console setting on every run. */
    enabled: () => boolean;
    intervalMs?: number;
    startDelayMs?: number;
    /** Optional observer, used by the console/tests. */
    onReport?: (report: AutoClaimReport) => void;
}
/** In-process startup + 5h interval scheduler; timers are unref'ed. */
export declare class AutoClaimScheduler {
    private readonly options;
    private startTimer;
    private intervalTimer;
    private started;
    private running;
    constructor(options: AutoClaimSchedulerOptions);
    start(): void;
    stop(): void;
    /** Apply a settings toggle change. */
    setEnabled(enabled: boolean): void;
    private runOnce;
}

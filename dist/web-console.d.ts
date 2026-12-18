import http from "node:http";
import type { AccountPool } from "./account-pool.js";
export interface WebConsoleOptions {
    env: NodeJS.ProcessEnv;
    fetcher: typeof fetch;
    port: () => number;
    hostname: string;
    upstreamBase: string;
    accountPool: AccountPool;
    /** Called after settings are saved so the proxy can apply them live. */
    onSettingsChange?: () => void;
}
export declare class WebConsole {
    private readonly env;
    private readonly fetcher;
    private readonly port;
    private readonly hostname;
    private readonly upstreamBase;
    private readonly accountPool;
    private readonly onSettingsChange?;
    private readonly csrf;
    private readonly flows;
    private readonly stateCache;
    constructor(options: WebConsoleOptions);
    /** Handle a console route; returns false when the path belongs elsewhere. */
    handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean>;
    private hostAllowed;
    private csrfValid;
    private route;
    private pruneFlows;
    private usageAccount;
    private cachedState;
    private state;
    private claim;
    private refresh;
    private page;
}

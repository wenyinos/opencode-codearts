import type { AccountRecord } from "./accounts.js";
import { type UsageReport } from "./usage.js";
export type WelfareFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export interface WelfareCampaign {
    campaignId: number;
    title: string;
    type: string;
    amount: number;
    unit: string;
    claimable: boolean;
    status: string;
}
export interface DailyWelfare {
    claimable: boolean;
    claimedToday: boolean;
    amount: number;
    status: string;
}
export type WelfareState = "claimed" | "already" | "unavailable" | "failed";
export interface WelfareOutcome {
    state: WelfareState;
    amount: number;
    message: string;
}
export declare function fetchWelfareCampaigns(account: AccountRecord, fetcher?: WelfareFetcher): Promise<WelfareCampaign[]>;
export declare function pickDailyWelfare(campaigns: readonly WelfareCampaign[]): WelfareCampaign | undefined;
/** Read the current daily check-in status; returns null when the account is not OAuth. */
export declare function fetchDailyWelfare(account: AccountRecord, fetcher?: WelfareFetcher): Promise<DailyWelfare | null>;
/** Claim today's check-in credits. Never throws: the result is rendered by the console. */
export declare function claimDailyWelfare(account: AccountRecord, fetcher?: WelfareFetcher): Promise<WelfareOutcome>;
/** Per-account package credits via the signed statistics endpoint. */
export declare function fetchAccountUsage(account: AccountRecord, fetcher?: WelfareFetcher): Promise<UsageReport>;

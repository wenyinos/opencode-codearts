import type { WebCredential } from "./oauth.js";
export type AccountKind = "oauth" | "aksk";
export interface AkskCredential {
    accessKeyId: string;
    secretAccessKey: string;
    securityToken?: string;
}
export interface AccountRecord {
    id: string;
    kind: AccountKind;
    label: string;
    /** Independent on/off switch shown in the web console. */
    enabled: boolean;
    /** Pinned accounts are tried first. */
    pinned: boolean;
    /** Per-account upstream concurrency limit (CodeArts allows 3 sessions). */
    maxConcurrent: number;
    createdAt: number;
    lastUsedAt?: number;
    /** OAuth refresh failed permanently; the user must sign in again. */
    stale?: boolean;
    lastError?: string;
    oauth?: WebCredential;
    aksk?: AkskCredential;
}
export interface AccountsFile {
    version: 1;
    order: string[];
    accounts: Record<string, AccountRecord>;
}
export declare const ENV_ACCOUNT_ID = "env";
export declare const DEFAULT_ACCOUNT_MAX_CONCURRENT = 3;
export declare const MAX_ACCOUNT_MAX_CONCURRENT = 16;
/** The account file path. Tests override it with CODEARTS_ACCOUNTS_FILE. */
export declare function accountsFilePath(env?: NodeJS.ProcessEnv): string;
/** The legacy single-account file, kept only for one-time migration/fallback. */
export declare function legacyWebAuthFilePath(env?: NodeJS.ProcessEnv): string;
/** Read accounts.json. Never migrates as a side effect. */
export declare function loadAccounts(env?: NodeJS.ProcessEnv): AccountsFile;
/** Atomically write accounts.json with 0600 permissions. */
export declare function saveAccounts(file: AccountsFile, env?: NodeJS.ProcessEnv): boolean;
export declare function newAccountId(): string;
export declare function listAccounts(env?: NodeJS.ProcessEnv): AccountRecord[];
export declare function getAccount(id: string, env?: NodeJS.ProcessEnv): AccountRecord | undefined;
/** Create or update an OAuth account, deduplicating by user id / user name. */
export declare function upsertOAuthAccount(credential: WebCredential, label?: string, env?: NodeJS.ProcessEnv): AccountRecord;
/** Add a hand-entered AK/SK account. */
export declare function addAkskAccount(input: {
    label?: string;
    accessKeyId: string;
    secretAccessKey: string;
    securityToken?: string;
}, env?: NodeJS.ProcessEnv): AccountRecord;
export interface AccountPatch {
    enabled?: boolean;
    pinned?: boolean;
    label?: string;
    maxConcurrent?: number;
}
export declare function updateAccount(id: string, patch: AccountPatch, env?: NodeJS.ProcessEnv): AccountRecord | undefined;
export declare function deleteAccount(id: string, env?: NodeJS.ProcessEnv): boolean;
/** Persist the refresh result for an OAuth account. */
export declare function updateOAuthCredential(id: string, credential: WebCredential, env?: NodeJS.ProcessEnv): void;
/** Mark an OAuth account stale after a permanent refresh failure. */
export declare function markAccountStale(id: string, message: string, env?: NodeJS.ProcessEnv): void;
export declare function markAccountUsed(id: string, env?: NodeJS.ProcessEnv): void;
/** Mask an AK for display: keep the first four and last two characters. */
export declare function maskAk(value: string): string;
/**
 * One-time migration of the old web-auth.json into an OAuth account.
 * The legacy file is backed up before the new file is written.
 */
export declare function migrateLegacyWebAuth(env?: NodeJS.ProcessEnv): boolean;

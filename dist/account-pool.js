// Account scheduler: per-account concurrency slots and hot-standby failover.
//
// CodeArts allows three concurrent sessions per account. A single account with
// a hard limit of 3 therefore queues the fourth request even though another
// account might be idle. This pool keeps a slot counter per account and hands
// the request to the next enabled account when one is saturated. It also
// refreshes expired OAuth credentials and marks an account unhealthy so a
// request can transparently fail over to a healthy one.
import { ENV_ACCOUNT_ID, DEFAULT_ACCOUNT_MAX_CONCURRENT, loadAccounts, markAccountStale, markAccountUsed, updateOAuthCredential, } from "./accounts.js";
import { credentialFromAccount, resolveEnvCredentials, } from "./credentials.js";
import { maxQueue } from "./config.js";
import { refreshWebCredential } from "./oauth.js";
import { isWebCredentialExpired } from "./web-auth.js";
const DEFAULT_UNHEALTHY_MS = 60_000;
const AUTH_UNHEALTHY_MS = 5 * 60_000;
export class AccountPool {
    env;
    fetcher;
    queueLimit;
    defaultMaxConcurrent;
    active = new Map();
    unhealthyUntil = new Map();
    refreshing = new Map();
    waiters = [];
    constructor(env = process.env, options = {}) {
        this.env = env;
        this.fetcher = options.fetcher ?? fetch;
        this.queueLimit = options.maxQueue ?? maxQueue(env);
        this.defaultMaxConcurrent = options.defaultMaxConcurrent ?? DEFAULT_ACCOUNT_MAX_CONCURRENT;
    }
    setDefaultMaxConcurrent(maxConcurrent) {
        this.defaultMaxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    }
    setQueueLimit(maxQueue) {
        this.queueLimit = Math.max(0, Math.floor(maxQueue));
    }
    /** Refresh expired OAuth records and return all usable candidates. */
    async candidates() {
        const file = loadAccounts(this.env);
        const records = [];
        for (const id of file.order) {
            const account = file.accounts[id];
            if (account && account.enabled && !account.stale)
                records.push(account);
        }
        // Pinned first, order preserved otherwise.
        records.sort((a, b) => Number(b.pinned) - Number(a.pinned));
        const out = [];
        for (const record of records) {
            const candidate = await this.usable(record);
            if (candidate)
                out.push(candidate);
        }
        const envCredentials = resolveEnvCredentials(this.env).credentials;
        if (envCredentials) {
            out.push({
                id: ENV_ACCOUNT_ID,
                kind: "env",
                label: "环境变量（兜底）",
                credentials: envCredentials,
                maxConcurrent: this.defaultMaxConcurrent,
                readOnly: true,
            });
        }
        return out;
    }
    async usable(record) {
        if (record.kind === "oauth" && record.oauth && isWebCredentialExpired(record.oauth)) {
            return this.refresh(record);
        }
        const credentials = credentialFromAccount(record);
        if (!credentials)
            return null;
        return {
            id: record.id,
            kind: record.kind,
            label: record.label,
            credentials,
            maxConcurrent: record.maxConcurrent,
            readOnly: false,
            record,
        };
    }
    async refresh(record) {
        if (record.kind !== "oauth" || !record.oauth)
            return null;
        const inFlight = this.refreshing.get(record.id);
        if (inFlight)
            return inFlight;
        const task = (async () => {
            try {
                const next = await refreshWebCredential(record.oauth, this.fetcher);
                updateOAuthCredential(record.id, next, this.env);
                const credentials = credentialFromAccount({ ...record, oauth: next });
                if (!credentials)
                    return null;
                return {
                    id: record.id,
                    kind: "oauth",
                    label: record.label,
                    credentials,
                    maxConcurrent: record.maxConcurrent,
                    readOnly: false,
                    record: { ...record, oauth: next },
                };
            }
            catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                // A permanent refresh failure means the user must sign in again.
                if (/invalid_grant|ExpiredRefreshToken|refresh token/i.test(message)) {
                    markAccountStale(record.id, message, this.env);
                }
                else {
                    this.markUnhealthy(record.id, message, DEFAULT_UNHEALTHY_MS);
                }
                return null;
            }
            finally {
                this.refreshing.delete(record.id);
            }
        })();
        this.refreshing.set(record.id, task);
        return task;
    }
    /**
     * Take one per-account slot. When every account is at its limit the caller
     * waits (bounded by the queue setting) instead of hitting the upstream's
     * hard 3-session rejection.
     */
    async acquire(label, signal) {
        if (signal?.aborted)
            return "abandoned";
        for (;;) {
            const list = await this.candidates();
            if (list.length === 0)
                return "no-account";
            const now = Date.now();
            for (const account of list) {
                const unhealthy = this.unhealthyUntil.get(account.id) ?? 0;
                if (unhealthy > now)
                    continue;
                const active = this.active.get(account.id) ?? 0;
                if (active < account.maxConcurrent) {
                    this.active.set(account.id, active + 1);
                    markAccountUsed(account.id, this.env);
                    let released = false;
                    return {
                        account,
                        release: () => {
                            if (released)
                                return;
                            released = true;
                            this.release(account.id);
                        },
                    };
                }
            }
            const healthy = list.filter((account) => (this.unhealthyUntil.get(account.id) ?? 0) <= now);
            if (healthy.length === 0) {
                // Every account is cooling down; do not wait forever for a release that
                // may never come. A retryable 429 is better than a hanging request.
                return this.activeTotal() > 0 ? "queue-full" : "no-account";
            }
            if (this.waiters.length >= this.queueLimit)
                return "queue-full";
            const changed = await this.waitForChange(signal);
            if (!changed)
                return "abandoned";
            void label;
        }
    }
    waitForChange(signal) {
        if (signal?.aborted)
            return Promise.resolve(false);
        return new Promise((resolve) => {
            const waiter = { resolve: () => resolve(true) };
            if (signal) {
                waiter.signal = signal;
                waiter.onAbort = () => {
                    const index = this.waiters.indexOf(waiter);
                    if (index >= 0)
                        this.waiters.splice(index, 1);
                    resolve(false);
                };
                signal.addEventListener("abort", waiter.onAbort, { once: true });
            }
            this.waiters.push(waiter);
        });
    }
    release(id) {
        const active = this.active.get(id) ?? 1;
        if (active <= 1)
            this.active.delete(id);
        else
            this.active.set(id, active - 1);
        this.wakeAll();
    }
    wakeAll() {
        const list = this.waiters.splice(0);
        for (const waiter of list) {
            if (waiter.signal && waiter.onAbort) {
                waiter.signal.removeEventListener("abort", waiter.onAbort);
            }
            waiter.resolve();
        }
    }
    markUnhealthy(id, reason, cooldownMs = DEFAULT_UNHEALTHY_MS) {
        if (id === ENV_ACCOUNT_ID)
            return;
        this.unhealthyUntil.set(id, Date.now() + cooldownMs);
        void reason;
    }
    markAuthFailure(id, reason) {
        this.markUnhealthy(id, reason, AUTH_UNHEALTHY_MS);
    }
    markHealthy(id) {
        this.unhealthyUntil.delete(id);
    }
    activeCount(id) {
        return this.active.get(id) ?? 0;
    }
    activeTotal() {
        let total = 0;
        for (const value of this.active.values())
            total += value;
        return total;
    }
    unhealthyCount() {
        const now = Date.now();
        let n = 0;
        for (const until of this.unhealthyUntil.values())
            if (until > now)
                n += 1;
        return n;
    }
    /** Total slots, used to size the global gate: env is always the last fallback. */
    totalCapacity() {
        const file = loadAccounts(this.env);
        let total = 0;
        for (const id of file.order) {
            const account = file.accounts[id];
            if (account && account.enabled && !account.stale)
                total += account.maxConcurrent;
        }
        if (resolveEnvCredentials(this.env).credentials)
            total += this.defaultMaxConcurrent;
        return Math.max(1, total);
    }
    /** Is there at least one stored/environment account that could serve a request? */
    hasAnyAccount() {
        const file = loadAccounts(this.env);
        for (const id of file.order) {
            const account = file.accounts[id];
            if (account && account.enabled && !account.stale && credentialFromAccount(account))
                return true;
        }
        return resolveEnvCredentials(this.env).credentials !== null;
    }
    /** Snapshot for the web console. */
    list() {
        const file = loadAccounts(this.env);
        const out = [];
        for (const id of file.order) {
            const record = file.accounts[id];
            if (!record)
                continue;
            const credentials = credentialFromAccount(record);
            if (!credentials)
                continue;
            out.push({
                account: {
                    id,
                    kind: record.kind,
                    label: record.label,
                    credentials,
                    maxConcurrent: record.maxConcurrent,
                    readOnly: false,
                    record,
                },
                active: this.activeCount(id),
                unhealthy: (this.unhealthyUntil.get(id) ?? 0) > Date.now(),
            });
        }
        const envCredentials = resolveEnvCredentials(this.env).credentials;
        if (envCredentials) {
            out.push({
                account: {
                    id: ENV_ACCOUNT_ID,
                    kind: "env",
                    label: "环境变量（兜底）",
                    credentials: envCredentials,
                    maxConcurrent: this.defaultMaxConcurrent,
                    readOnly: true,
                },
                active: this.activeCount(ENV_ACCOUNT_ID),
                unhealthy: false,
            });
        }
        return out;
    }
}

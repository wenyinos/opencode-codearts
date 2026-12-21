// Automatic daily check-in: on proxy start and every five hours, refresh every
// stored OAuth credential and claim the daily welfare only when it has not been
// claimed yet. Accounts are included regardless of their `enabled` switch; the
// switch controls chat routing, not welfare bookkeeping.

import { loadAccounts, updateOAuthCredential, type AccountRecord } from "./accounts.js"
import { log } from "./config.js"
import type { Fetcher } from "./http.js"
import { refreshWebCredential } from "./oauth.js"
import { claimDailyWelfare, fetchDailyWelfare } from "./welfare.js"

export const AUTO_CLAIM_INTERVAL_MS = 5 * 60 * 60 * 1000
export const AUTO_CLAIM_START_DELAY_MS = 5_000

export type AutoClaimAction = "claimed" | "already" | "unavailable" | "failed"

export interface AutoClaimAccountResult {
  id: string
  label: string
  refresh: "ok" | "failed"
  action: AutoClaimAction
  amount: number
  message: string
}

export interface AutoClaimReport {
  ranAt: string
  refreshed: number
  claimed: number
  skipped: number
  failed: number
  results: AutoClaimAccountResult[]
}

/**
 * Refresh every OAuth credential, then check the daily welfare status before
 * claiming. Already-claimed accounts are skipped without a claim request.
 */
export async function runAutoClaim(
  env: NodeJS.ProcessEnv = process.env,
  fetcher: Fetcher = fetch,
): Promise<AutoClaimReport> {
  const records = loadAccounts(env)
  const results: AutoClaimAccountResult[] = []
  let refreshed = 0
  let claimed = 0
  let skipped = 0
  let failed = 0

  for (const id of records.order) {
    const record = records.accounts[id]
    if (!record || record.kind !== "oauth" || !record.oauth) continue

    let current: AccountRecord = record
    try {
      const next = await refreshWebCredential(record.oauth, fetcher)
      updateOAuthCredential(id, next, env)
      current = { ...record, oauth: next, stale: false }
      refreshed += 1
    } catch (err) {
      failed += 1
      results.push({
        id,
        label: record.label,
        refresh: "failed",
        action: "failed",
        amount: 0,
        message: err instanceof Error ? err.message : String(err),
      })
      continue
    }

    // Read first: if today's check-in is already done, do not POST /claim.
    const status = await fetchDailyWelfare(current, fetcher)
    if (status?.claimedToday) {
      skipped += 1
      results.push({
        id,
        label: record.label,
        refresh: "ok",
        action: "already",
        amount: 0,
        message: "今日已签到",
      })
      continue
    }

    const outcome = await claimDailyWelfare(current, fetcher)
    if (outcome.state === "claimed") claimed += 1
    else if (outcome.state === "already") skipped += 1
    else if (outcome.state === "unavailable") skipped += 1
    else failed += 1
    const action: AutoClaimAction =
      outcome.state === "claimed"
        ? "claimed"
        : outcome.state === "already"
          ? "already"
          : outcome.state === "unavailable"
            ? "unavailable"
            : "failed"
    results.push({
      id,
      label: record.label,
      refresh: "ok",
      action,
      amount: outcome.amount,
      message: outcome.message,
    })
  }

  return {
    ranAt: new Date().toISOString(),
    refreshed,
    claimed,
    skipped,
    failed,
    results,
  }
}

export interface AutoClaimSchedulerOptions {
  env: NodeJS.ProcessEnv
  fetcher: Fetcher
  /** Read the current console setting on every run. */
  enabled: () => boolean
  intervalMs?: number
  startDelayMs?: number
  /** Optional observer, used by the console/tests. */
  onReport?: (report: AutoClaimReport) => void
}

/** In-process startup + 5h interval scheduler; timers are unref'ed. */
export class AutoClaimScheduler {
  private startTimer: ReturnType<typeof setTimeout> | null = null
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private started = false
  private running = false

  constructor(private readonly options: AutoClaimSchedulerOptions) {}

  start(): void {
    if (this.started) return
    if (!this.options.enabled()) return
    this.started = true
    const delay = this.options.startDelayMs ?? AUTO_CLAIM_START_DELAY_MS
    this.startTimer = setTimeout(() => {
      this.startTimer = null
      if (!this.started || !this.options.enabled()) return
      void this.runOnce()
      const interval = this.options.intervalMs ?? AUTO_CLAIM_INTERVAL_MS
      this.intervalTimer = setInterval(() => {
        if (this.options.enabled()) void this.runOnce()
      }, interval)
      this.intervalTimer.unref?.()
    }, delay)
    this.startTimer.unref?.()
  }

  stop(): void {
    this.started = false
    if (this.startTimer) {
      clearTimeout(this.startTimer)
      this.startTimer = null
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
  }

  /** Apply a settings toggle change. */
  setEnabled(enabled: boolean): void {
    if (!enabled) {
      this.stop()
      return
    }
    if (!this.started) this.start()
  }

  private async runOnce(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const report = await runAutoClaim(this.options.env, this.options.fetcher)
      log.info("automatic check-in finished", {
        refreshed: report.refreshed,
        claimed: report.claimed,
        skipped: report.skipped,
        failed: report.failed,
      })
      this.options.onReport?.(report)
    } catch (err) {
      log.warn("automatic check-in failed", { error: err instanceof Error ? err.message : String(err) })
    } finally {
      this.running = false
    }
  }
}

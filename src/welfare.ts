// CodeArts welfare (daily check-in) and per-account credit queries.
//
// The daily check-in lives in the welfare center:
//   GET  /v1/ops/delivery?channel=IDE   -> campaign list (USER_LOGIN / CREDIT)
//   POST /v1/ops/claim                  -> { campaignId, idempotentKey, channel }
//
// Unlike the chat endpoints, this requires both the OAuth web token
// (`x-auth-token`) and AK/SK request signing; a pure AK/SK account has no
// web token, which is why the console only offers claiming for OAuth accounts.

import { randomBytes } from "node:crypto"
import { CODEARTS_SNAP_BASE, STATISTICS_URL } from "./config.js"
import { credentialFromAccount } from "./credentials.js"
import type { AccountRecord } from "./accounts.js"
import { signRequestHuawei } from "./signing.js"
import { usageFromStatistics, type UsageReport } from "./usage.js"

const EP_OPS_DELIVERY = "/v1/ops/delivery"
const EP_OPS_CLAIM = "/v1/ops/claim"
const WELFARE_DAILY_TYPE = "USER_LOGIN"
const WELFARE_ALREADY_STATES = new Set(["CLAIMED", "CONFIRMED", "CONSUMED"])
const WELFARE_CODE_NOT_YET = 40001

export type WelfareFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface WelfareCampaign {
  campaignId: number
  title: string
  type: string
  amount: number
  unit: string
  claimable: boolean
  status: string
}

export interface DailyWelfare {
  claimable: boolean
  claimedToday: boolean
  amount: number
  status: string
}

export type WelfareState = "claimed" | "already" | "unavailable" | "failed"

export interface WelfareOutcome {
  state: WelfareState
  amount: number
  message: string
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

function hex32(): string {
  return randomBytes(16).toString("hex")
}

function isWelfareClaimedStatus(status: string): boolean {
  return WELFARE_ALREADY_STATES.has(status)
}

function isOAuth(account: AccountRecord): boolean {
  return account.kind === "oauth" && account.oauth !== undefined
}

interface WelfareResponse {
  ok: boolean
  code: number
  message: string
  data: unknown
}

async function welfareRequest(
  account: AccountRecord,
  path: string,
  method: "GET" | "POST",
  fetcher: WelfareFetcher,
  body?: string,
): Promise<WelfareResponse> {
  const oauth = account.oauth
  if (!oauth) return { ok: false, code: -1, message: "福利接口仅支持 OAuth 账号", data: null }
  const url = `${CODEARTS_SNAP_BASE}${path}`
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "X-Language": "zh-cn",
    "x-snap-traceid": hex32(),
    "Agent-Type": "PromptCenter",
    "x-auth-token": oauth.user_token || oauth.security_token,
    "X-Security-Token": oauth.security_token,
  }
  const payload = body === undefined ? new Uint8Array() : new TextEncoder().encode(body)
  const signed = await signRequestHuawei({
    ak: oauth.access_key_id,
    sk: oauth.secret_access_key,
    securityToken: oauth.security_token,
    method,
    url,
    body: payload,
    extraHeaders: headers,
  })
  let response: Response
  try {
    response = await fetcher(url, {
      method,
      headers: new Headers(signed.headers),
      ...(body === undefined ? {} : { body: payload }),
      signal: AbortSignal.timeout(30_000),
    })
  } catch (err) {
    return { ok: false, code: -1, message: err instanceof Error ? err.message : String(err), data: null }
  }
  const text = await response.text().catch(() => "")
  if (!response.ok) {
    return { ok: false, code: -1, message: `HTTP ${response.status} ${text.slice(0, 200)}`, data: null }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, code: -1, message: `unexpected non-JSON response: ${text.slice(0, 200)}`, data: null }
  }
  const envelope = record(parsed)
  return {
    ok: true,
    code: typeof envelope?.code === "number" ? envelope.code : -1,
    message: firstString(envelope?.message, envelope?.msg),
    data: envelope?.data,
  }
}

export async function fetchWelfareCampaigns(
  account: AccountRecord,
  fetcher: WelfareFetcher = fetch,
): Promise<WelfareCampaign[]> {
  const response = await welfareRequest(account, `${EP_OPS_DELIVERY}?channel=IDE`, "GET", fetcher)
  if (!response.ok) throw new Error(`welfare delivery: ${response.message}`)
  const data = record(response.data)
  const items = Array.isArray(data?.items) ? data.items : []
  const campaigns: WelfareCampaign[] = []
  for (const item of items) {
    const raw = record(item)
    if (!raw) continue
    const campaignId = typeof raw.campaignId === "number" ? raw.campaignId : Number.NaN
    if (!Number.isFinite(campaignId)) continue
    campaigns.push({
      campaignId,
      title: firstString(raw.title),
      type: firstString(raw.type),
      amount: typeof raw.benefitAmount === "number" ? raw.benefitAmount : 0,
      unit: firstString(raw.benefitUnit),
      claimable: raw.claimable === true,
      status: firstString(raw.status),
    })
  }
  return campaigns
}

export function pickDailyWelfare(campaigns: readonly WelfareCampaign[]): WelfareCampaign | undefined {
  const daily = campaigns.filter((campaign) => campaign.type === WELFARE_DAILY_TYPE && campaign.unit === "CREDIT")
  return daily.find((campaign) => campaign.claimable) ?? daily[0]
}

/** Read the current daily check-in status; returns null when the account is not OAuth. */
export async function fetchDailyWelfare(
  account: AccountRecord,
  fetcher: WelfareFetcher = fetch,
): Promise<DailyWelfare | null> {
  if (!isOAuth(account)) return null
  try {
    const campaigns = await fetchWelfareCampaigns(account, fetcher)
    const campaign = pickDailyWelfare(campaigns)
    if (!campaign) return null
    return {
      claimable: campaign.claimable,
      claimedToday: !campaign.claimable && isWelfareClaimedStatus(campaign.status),
      amount: campaign.amount,
      status: campaign.status,
    }
  } catch {
    return null
  }
}

/** Claim today's check-in credits. Never throws: the result is rendered by the console. */
export async function claimDailyWelfare(
  account: AccountRecord,
  fetcher: WelfareFetcher = fetch,
): Promise<WelfareOutcome> {
  if (!isOAuth(account)) {
    return { state: "failed", amount: 0, message: "福利接口仅支持 OAuth 账号（AK/SK 账号不可签到）" }
  }
  let campaigns: WelfareCampaign[]
  try {
    campaigns = await fetchWelfareCampaigns(account, fetcher)
  } catch (err) {
    return { state: "failed", amount: 0, message: err instanceof Error ? err.message : String(err) }
  }
  const campaign = pickDailyWelfare(campaigns)
  if (!campaign) return { state: "unavailable", amount: 0, message: "当前账号没有每日签到活动" }
  if (!campaign.claimable) {
    return isWelfareClaimedStatus(campaign.status)
      ? { state: "already", amount: 0, message: "" }
      : { state: "unavailable", amount: 0, message: campaign.status }
  }
  const body = JSON.stringify({
    campaignId: campaign.campaignId,
    idempotentKey: hex32(),
    channel: "IDE",
  })
  const response = await welfareRequest(account, EP_OPS_CLAIM, "POST", fetcher, body)
  if (!response.ok) return { state: "failed", amount: 0, message: response.message }
  if (response.code === 0) return { state: "claimed", amount: campaign.amount, message: response.message }
  return {
    state: response.code === WELFARE_CODE_NOT_YET ? "already" : "failed",
    amount: 0,
    message: response.message,
  }
}

/** Per-account package credits via the signed statistics endpoint. */
export async function fetchAccountUsage(
  account: AccountRecord,
  fetcher: WelfareFetcher = fetch,
): Promise<UsageReport> {
  const credentials = credentialFromAccount(account)
  if (!credentials) return { windows: [], error: "账号缺少可用 AK/SK" }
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
  })
  try {
    const response = await fetcher(STATISTICS_URL, {
      headers: new Headers(signed.headers),
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) return { windows: [], error: `HTTP ${response.status}` }
    return usageFromStatistics(await response.json())
  } catch (err) {
    return { windows: [], error: err instanceof Error ? err.message : String(err) }
  }
}

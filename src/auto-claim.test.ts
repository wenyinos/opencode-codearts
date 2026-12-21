import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { generateDpopKeyPair, STS_TOKEN_ENDPOINT, type DpopKeyPair } from "./oauth.js"
import { AutoClaimScheduler, runAutoClaim } from "./auto-claim.js"
import type { Fetcher } from "./http.js"

let dir = ""
let file = ""
let env: NodeJS.ProcessEnv
let keyPair: DpopKeyPair

const CLAIMABLE = {
  code: 0,
  data: {
    items: [
      {
        campaignId: 1,
        title: "每日签到",
        type: "USER_LOGIN",
        benefitAmount: 100,
        benefitUnit: "CREDIT",
        claimable: true,
        status: "ELIGIBLE",
      },
    ],
  },
}

const CLAIMED = {
  code: 0,
  data: {
    items: [
      {
        campaignId: 1,
        title: "每日签到",
        type: "USER_LOGIN",
        benefitAmount: 100,
        benefitUnit: "CREDIT",
        claimable: false,
        status: "CLAIMED",
      },
    ],
  },
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codearts-auto-claim-"))
  file = path.join(dir, "accounts.json")
  env = { CODEARTS_ACCOUNTS_FILE: file }
  keyPair = await generateDpopKeyPair()
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function oauthRecord(id: string, enabled: boolean) {
  return {
    id,
    kind: "oauth",
    label: id,
    enabled,
    pinned: false,
    maxConcurrent: 3,
    createdAt: 1,
    oauth: {
      access_key_id: "OLD",
      secret_access_key: "OLDSECRET",
      security_token: "OLDST",
      user_token: "OLDU",
      expires_at: "2026-12-21T00:00:00Z",
      refresh_token: "REFRESH",
      code_verifier: "VERIFIER",
      dpop_private_key_jwk: keyPair.privateKeyJwk,
    },
  }
}

function writeAccounts(records: Array<ReturnType<typeof oauthRecord>>): void {
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      order: records.map((record) => record.id),
      accounts: Object.fromEntries(records.map((record) => [record.id, record])),
    }),
    { mode: 0o600 },
  )
}

function mockFetcher(deliveries: Record<string, unknown>): { fetcher: Fetcher; calls: string[] } {
  const calls: string[] = []
  const fetcher: Fetcher = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push(`${init?.method ?? "GET"} ${url}`)
    if (url === STS_TOKEN_ENDPOINT) {
      return new Response(
        JSON.stringify({
          credentials: {
            access_key_id: "NEWAK",
            secret_access_key: "NEWSECRET",
            security_token: "NEWST",
            expiration: "2026-12-22T00:00:00Z",
          },
          refresh_token: "NEWREFRESH",
          access_token: "NEWUSER",
        }),
        { status: 200 },
      )
    }
    if (url.includes("/v1/ops/delivery")) {
      const account = url // all delivery calls use the same URL; choose by call order
      return new Response(JSON.stringify(deliveries[account] ?? CLAIMABLE), { status: 200 })
    }
    if (url.includes("/v1/ops/claim")) {
      return new Response(JSON.stringify({ code: 0, message: "领取成功" }), { status: 200 })
    }
    return new Response("not found", { status: 404 })
  }
  return { fetcher, calls }
}

describe("automatic check-in", () => {
  it("refreshes both enabled and disabled OAuth accounts, and skips a claimed account", async () => {
    writeAccounts([oauthRecord("disabled", false), oauthRecord("enabled", true)])
    // The mock fetcher is stateless per URL, so use a dedicated mock here to
    // return CLAIMED for the first account and CLAIMABLE for the second.
    let deliveryCall = 0
    const calls: string[] = []
    const fetcher: Fetcher = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      calls.push(`${init?.method ?? "GET"} ${url}`)
      if (url === STS_TOKEN_ENDPOINT) {
        return new Response(
          JSON.stringify({
            credentials: {
              access_key_id: "NEWAK",
              secret_access_key: "NEWSECRET",
              security_token: "NEWST",
              expiration: "2026-12-22T00:00:00Z",
            },
            refresh_token: "NEWREFRESH",
            access_token: "NEWUSER",
          }),
          { status: 200 },
        )
      }
      if (url.includes("/v1/ops/delivery")) {
        deliveryCall += 1
        return new Response(JSON.stringify(deliveryCall === 1 ? CLAIMED : CLAIMABLE), { status: 200 })
      }
      if (url.includes("/v1/ops/claim")) {
        return new Response(JSON.stringify({ code: 0, message: "领取成功" }), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }

    const report = await runAutoClaim(env, fetcher)
    expect(report.refreshed).toBe(2)
    expect(report.claimed).toBe(1)
    expect(report.skipped).toBe(1)
    expect(report.failed).toBe(0)
    expect(calls.filter((call) => call.includes("/v1/ops/claim"))).toHaveLength(1)
    expect(calls.filter((call) => call === `POST ${STS_TOKEN_ENDPOINT}`)).toHaveLength(2)

    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as {
      accounts: Record<string, { oauth: { access_key_id: string; refresh_token: string } }>
    }
    expect(saved.accounts.disabled?.oauth.access_key_id).toBe("NEWAK")
    expect(saved.accounts.disabled?.oauth.refresh_token).toBe("NEWREFRESH")
    expect(saved.accounts.enabled?.oauth.access_key_id).toBe("NEWAK")
  })

  it("records a refresh failure without calling the welfare endpoint", async () => {
    const broken = oauthRecord("broken", false)
    delete (broken.oauth as { refresh_token?: string }).refresh_token
    writeAccounts([broken])
    const { fetcher, calls } = mockFetcher({})
    const report = await runAutoClaim(env, fetcher)
    expect(report.refreshed).toBe(0)
    expect(report.failed).toBe(1)
    expect(report.results[0]?.refresh).toBe("failed")
    expect(calls.some((call) => call.includes("/v1/ops/delivery"))).toBe(false)
  })

  it("runs on startup and then at the configured interval", async () => {
    vi.useFakeTimers()
    writeAccounts([])
    const reports: string[] = []
    const scheduler = new AutoClaimScheduler({
      env,
      fetcher: mockFetcher({}).fetcher,
      enabled: () => true,
      intervalMs: 1_000,
      startDelayMs: 20,
      onReport: (report) => reports.push(report.ranAt),
    })
    scheduler.start()
    expect(reports).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(reports).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(reports).toHaveLength(2)
    scheduler.stop()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(reports).toHaveLength(2)
    vi.useRealTimers()
  })

  it("stays idle while the switch is off and starts after it is enabled", async () => {
    vi.useFakeTimers()
    writeAccounts([])
    const reports: string[] = []
    let enabled = false
    const scheduler = new AutoClaimScheduler({
      env,
      fetcher: mockFetcher({}).fetcher,
      enabled: () => enabled,
      intervalMs: 1_000,
      startDelayMs: 20,
      onReport: (report) => reports.push(report.ranAt),
    })
    scheduler.start()
    await vi.advanceTimersByTimeAsync(50)
    expect(reports).toHaveLength(0)
    enabled = true
    scheduler.setEnabled(true)
    await vi.advanceTimersByTimeAsync(20)
    expect(reports).toHaveLength(1)
    scheduler.stop()
    vi.useRealTimers()
  })
})

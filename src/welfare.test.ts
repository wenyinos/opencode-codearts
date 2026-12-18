import { describe, expect, it } from "vitest"
import type { AccountRecord } from "./accounts.js"
import {
  claimDailyWelfare,
  fetchAccountUsage,
  fetchDailyWelfare,
  type WelfareFetcher,
} from "./welfare.js"

function oauthAccount(): AccountRecord {
  return {
    id: "a1",
    kind: "oauth",
    label: "OAuth",
    enabled: true,
    pinned: false,
    maxConcurrent: 3,
    createdAt: 0,
    oauth: {
      access_key_id: "AKID",
      secret_access_key: "SECRET",
      security_token: "STS",
      user_token: "WEB-TOKEN",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      refresh_token: "refresh",
    },
  }
}

function akskAccount(): AccountRecord {
  return {
    id: "a2",
    kind: "aksk",
    label: "AK/SK",
    enabled: true,
    pinned: false,
    maxConcurrent: 3,
    createdAt: 0,
    aksk: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
  }
}

interface Captured {
  url: string
  method: string
  headers: Headers
  body: string
}

function mockFetcher(options: {
  delivery?: unknown
  claim?: unknown
  statistics?: unknown
}): { fetcher: WelfareFetcher; calls: Captured[] } {
  const calls: Captured[] = []
  const fetcher: WelfareFetcher = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const headers = new Headers(init?.headers)
    const rawBody = init?.body
    const body =
      rawBody === undefined || rawBody === null
        ? ""
        : rawBody instanceof Uint8Array
          ? new TextDecoder().decode(rawBody)
          : typeof rawBody === "string"
            ? rawBody
            : ""
    calls.push({ url, method: init?.method ?? "GET", headers, body })
    if (url.includes("/v1/ops/delivery")) {
      return new Response(JSON.stringify(options.delivery ?? {}), { status: 200 })
    }
    if (url.includes("/v1/ops/claim")) {
      return new Response(JSON.stringify(options.claim ?? {}), { status: 200 })
    }
    if (url.includes("/snap-manager/v1/statistics/plugin")) {
      return new Response(JSON.stringify(options.statistics ?? {}), { status: 200 })
    }
    return new Response("not found", { status: 404 })
  }
  return { fetcher, calls }
}

const DELIVERY_CLAIMABLE = {
  code: 0,
  data: {
    items: [
      {
        campaignId: 1,
        title: "每日签到",
        type: "USER_LOGIN",
        benefitAmount: 1000,
        benefitUnit: "CREDIT",
        claimable: true,
        status: "ELIGIBLE",
      },
    ],
  },
}

describe("daily welfare", () => {
  it("reads the claimable daily campaign", async () => {
    const { fetcher } = mockFetcher({ delivery: DELIVERY_CLAIMABLE })
    const status = await fetchDailyWelfare(oauthAccount(), fetcher)
    expect(status).toEqual({
      claimable: true,
      claimedToday: false,
      amount: 1000,
      status: "ELIGIBLE",
    })
  })

  it("claims with the OAuth web token and AK/SK signature", async () => {
    const { fetcher, calls } = mockFetcher({
      delivery: DELIVERY_CLAIMABLE,
      claim: { code: 0, message: "领取成功" },
    })
    const outcome = await claimDailyWelfare(oauthAccount(), fetcher)
    expect(outcome.state).toBe("claimed")
    expect(outcome.amount).toBe(1000)
    const claim = calls.find((call) => call.url.includes("/v1/ops/claim"))
    expect(claim?.method).toBe("POST")
    expect(claim?.headers.get("x-auth-token")).toBe("WEB-TOKEN")
    expect(claim?.headers.get("X-Security-Token")).toBe("STS")
    expect(claim?.headers.get("Agent-Type")).toBe("PromptCenter")
    expect(claim?.headers.get("authorization")).toMatch(/^SDK-HMAC-SHA256 Access=AKID,/)
    const body = JSON.parse(claim?.body ?? "{}") as Record<string, unknown>
    expect(body.campaignId).toBe(1)
    expect(body.channel).toBe("IDE")
    expect(typeof body.idempotentKey).toBe("string")
  })

  it("treats the 40001 business code as already claimed", async () => {
    const { fetcher } = mockFetcher({
      delivery: DELIVERY_CLAIMABLE,
      claim: { code: 40001, message: "尚未到达权益刷新时间，暂时无法领取" },
    })
    const outcome = await claimDailyWelfare(oauthAccount(), fetcher)
    expect(outcome.state).toBe("already")
    expect(outcome.amount).toBe(0)
  })

  it("reports a campaign that is already consumed", async () => {
    const { fetcher } = mockFetcher({
      delivery: {
        code: 0,
        data: {
          items: [
            {
              campaignId: 1,
              type: "USER_LOGIN",
              benefitAmount: 1000,
              benefitUnit: "CREDIT",
              claimable: false,
              status: "CLAIMED",
            },
          ],
        },
      },
    })
    const status = await fetchDailyWelfare(oauthAccount(), fetcher)
    expect(status?.claimedToday).toBe(true)
    const outcome = await claimDailyWelfare(oauthAccount(), fetcher)
    expect(outcome.state).toBe("already")
  })

  it("refuses to claim for an AK/SK account", async () => {
    const { fetcher, calls } = mockFetcher({ delivery: DELIVERY_CLAIMABLE })
    const outcome = await claimDailyWelfare(akskAccount(), fetcher)
    expect(outcome.state).toBe("failed")
    expect(outcome.message).toContain("OAuth")
    expect(calls).toHaveLength(0)
  })

  it("reads per-account credits from statistics/plugin", async () => {
    const { fetcher, calls } = mockFetcher({
      statistics: {
        package: { package_name_cn: "畅享版" },
        metrics: [
          {
            name: "usageTotalPackageCredit",
            package_credit_amount: 2927.31,
            package_credit_used: 1703.99,
            package_credit_remain: 1223.32,
          },
        ],
      },
    })
    const usage = await fetchAccountUsage(oauthAccount(), fetcher)
    expect(usage.plan).toBe("畅享版")
    expect(usage.windows[0]?.remaining).toBeCloseTo(1223.32)
    expect(calls[0]?.headers.get("authorization")).toMatch(/^SDK-HMAC-SHA256 Access=AKID,/)
  })
})
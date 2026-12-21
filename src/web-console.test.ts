import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { PLUGIN_VERSION, STATISTICS_URL } from "./config.js"
import type { Fetcher } from "./http.js"
import { CodeArtsProxy } from "./proxy.js"

let dir = ""
let file = ""
let env: NodeJS.ProcessEnv
let proxy: CodeArtsProxy | null = null

const STATS = {
  package: { package_name_cn: "畅享版" },
  metrics: [
    {
      name: "usageTotalPackageCredit",
      package_credit_amount: 13100,
      package_credit_used: 11000,
      package_credit_remain: 2100,
    },
  ],
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codearts-console-"))
  file = path.join(dir, "accounts.json")
  env = {
    CODEARTS_ACCOUNTS_FILE: file,
    CODEARTS_SETTINGS_FILE: path.join(dir, "settings.json"),
    CODEARTS_DISABLE_PROFILE: "1",
  }
})

afterEach(async () => {
  await proxy?.stop()
  proxy = null
  fs.rmSync(dir, { recursive: true, force: true })
})

function fetcher(): Fetcher {
  return async (input) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (url === STATISTICS_URL) {
      return new Response(JSON.stringify(STATS), { status: 200 })
    }
    return new Response("not found", { status: 404 })
  }
}

async function start(customFetcher?: Fetcher): Promise<{ base: string; csrf: string }> {
  proxy = new CodeArtsProxy({ port: 0, env, fetcher: customFetcher ?? fetcher() })
  await proxy.start()
  const base = `http://127.0.0.1:${proxy.getPort()}`
  const page = await fetch(`${base}/dashboard`)
  const html = await page.text()
  const match = html.match(/const CSRF = "([0-9a-f]+)"/)
  if (!match) throw new Error("csrf token missing from the page")
  return { base, csrf: match[1] as string }
}

describe("web console", () => {
  it("serves the dashboard with base URLs and the dummy API key", async () => {
    const { base } = await start()
    const page = await fetch(`${base}/dashboard`)
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain("CodeArts 控制台")
    expect(html).toContain(`v${PLUGIN_VERSION}`)
    expect(html).toContain("github.com/wenyinos/opencode-codearts")
    expect(html).toContain("一键签到")
    expect(html).toContain("刷新凭证")
    expect(html).toContain("可用模型")
    expect(html).toContain("计价倍率")
    expect(html).toContain("refresh-models")
    expect(html.match(/function creditText\(/g) ?? []).toHaveLength(1)
    expect(html).toContain("function modelCreditText(m)")
    expect(html).toContain("自动签到")
    expect(html).toContain("theme-toggle")
    expect(html).toContain("data-theme")
    expect(html).not.toContain('data-action="refresh"')
    const state = (await (await fetch(`${base}/api/console/state`)).json()) as {
      config: {
        openai_base_url: string
        anthropic_base_url: string
        api_key: string
        default_max_concurrent: number
        max_queue: number
        queue_cooldown_sec: number
        anthropic_model: string
        vision_model: string
        log_level: string
        transport_encrypt: boolean
        transport_encrypt_source: string
        auto_claim: boolean
      }
      accounts: unknown[]
    }
    expect(state.config.openai_base_url).toBe(`${base}/v2`)
    expect(state.config.anthropic_base_url).toBe(`${base}/anthropic`)
    expect(state.config.api_key).toBe("opencode-oauth-dummy-key")
    expect(state.config.transport_encrypt).toBe(false)
    expect(state.config.transport_encrypt_source).toBe("env")
    expect(state.config.auto_claim).toBe(true)
    expect(state.config.default_max_concurrent).toBe(3)
    expect(state.config.anthropic_model).toBe("glm-5.3-flash")
    expect(state.accounts).toEqual([])
  })

  it("rejects mutating requests without the CSRF token and foreign hosts", async () => {
    const { base } = await start()
    const noCsrf = await fetch(`${base}/api/console/accounts/aksk`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessKeyId: "AKIDEXAMPLE1234", secretAccessKey: "SECRETVALUE" }),
    })
    expect(noCsrf.status).toBe(403)

    const foreignHost = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: new URL(base).port,
          path: "/api/console/state",
          headers: { Host: "evil.example" },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on("error", reject)
      req.end()
    })
    expect(foreignHost).toBe(403)
  })

  it("updates runtime settings with the CSRF token", async () => {
    const { base, csrf } = await start()
    const headers = { "content-type": "application/json", "x-codearts-csrf": csrf }
    const patched = await fetch(`${base}/api/console/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        transportEncrypt: true,
        maxConcurrency: 2,
        maxQueue: 1,
        queueCooldownSec: 0,
        anthropicModel: "glm-5.3",
        visionModel: "glm-5.2",
        logLevel: "info",
        autoClaim: false,
      }),
    })
    expect(patched.status).toBe(200)
    const state = (await (await fetch(`${base}/api/console/state`)).json()) as {
      config: {
        max_queue: number
        queue_cooldown_sec: number
        anthropic_model: string
        vision_model: string
        log_level: string
        transport_encrypt: boolean
        transport_encrypt_source: string
        auto_claim: boolean
      }
    }
    expect(state.config.max_queue).toBe(1)
    expect(state.config.queue_cooldown_sec).toBe(0)
    expect(state.config.anthropic_model).toBe("glm-5.3")
    expect(state.config.vision_model).toBe("glm-5.2")
    expect(state.config.log_level).toBe("info")
    expect(state.config.transport_encrypt).toBe(true)
    expect(state.config.transport_encrypt_source).toBe("console")
    expect(state.config.auto_claim).toBe(false)

    const invalid = await fetch(`${base}/api/console/settings`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxConcurrency: 99 }),
    })
    expect(invalid.status).toBe(400)

    const noCsrf = await fetch(`${base}/api/console/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxConcurrency: 2 }),
    })
    expect(noCsrf.status).toBe(403)
  })

  it("adds, edits and deletes an AK/SK account from the console", async () => {
    const { base, csrf } = await start()
    const headers = { "content-type": "application/json", "x-codearts-csrf": csrf }
    const added = await fetch(`${base}/api/console/accounts/aksk`, {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "备用", accessKeyId: "AKIDEXAMPLE1234", secretAccessKey: "SECRETVALUE" }),
    })
    expect(added.status).toBe(200)
    const addedBody = (await added.json()) as { id: string }

    let state = (await (await fetch(`${base}/api/console/state`)).json()) as {
      accounts: Array<{ id: string; ak: string; maxConcurrent: number; enabled: boolean; usage: { windows: unknown[] } | null }>
    }
    expect(state.accounts).toHaveLength(1)
    expect(state.accounts[0]?.ak).toBe("AKID****34")
    expect(state.accounts[0]?.maxConcurrent).toBe(3)
    expect(state.accounts[0]?.usage?.windows).toHaveLength(1)

    const patched = await fetch(`${base}/api/console/accounts/${addedBody.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ maxConcurrent: 2, enabled: false }),
    })
    expect(patched.status).toBe(200)
    state = (await (await fetch(`${base}/api/console/state`)).json()) as typeof state
    expect(state.accounts[0]?.maxConcurrent).toBe(2)
    expect(state.accounts[0]?.enabled).toBe(false)

    const deleted = await fetch(`${base}/api/console/accounts/${addedBody.id}`, {
      method: "DELETE",
      headers,
    })
    expect(deleted.status).toBe(200)
    state = (await (await fetch(`${base}/api/console/state`)).json()) as typeof state
    expect(state.accounts).toEqual([])
  })

  it("reports that AK/SK accounts cannot claim the daily check-in", async () => {
    const { base, csrf } = await start()
    const res = await fetch(`${base}/api/console/claim`, {
      method: "POST",
      headers: { "x-codearts-csrf": csrf },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; results: unknown[]; message?: string }
    expect(body.ok).toBe(false)
    expect(body.results).toEqual([])
    expect(body.message).toContain("OAuth")
  })

  it("includes disabled OAuth accounts in the one-click check-in", async () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        order: ["acc_disabled"],
        accounts: {
          acc_disabled: {
            id: "acc_disabled",
            kind: "oauth",
            label: "停用账号",
            enabled: false,
            pinned: false,
            maxConcurrent: 3,
            createdAt: 1,
            oauth: {
              access_key_id: "AKIDEXAMPLE1234",
              secret_access_key: "SECRETVALUE",
              security_token: "STS",
              user_token: "WEB-TOKEN",
              expires_at: "2026-12-22T00:00:00Z",
            },
          },
        },
      }),
      { mode: 0o600 },
    )
    const calls: string[] = []
    const customFetcher: Fetcher = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      calls.push(`${init?.method ?? "GET"} ${url}`)
      if (url === STATISTICS_URL) return new Response(JSON.stringify(STATS), { status: 200 })
      if (url.includes("/v1/ops/delivery")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  campaignId: 1,
                  type: "USER_LOGIN",
                  benefitAmount: 100,
                  benefitUnit: "CREDIT",
                  claimable: true,
                  status: "ELIGIBLE",
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      if (url.includes("/v1/ops/claim")) {
        return new Response(JSON.stringify({ code: 0, message: "领取成功" }), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }
    const { base, csrf } = await start(customFetcher)
    const res = await fetch(`${base}/api/console/claim`, {
      method: "POST",
      headers: { "x-codearts-csrf": csrf },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      results: Array<{ id: string; state: string; amount: number }>
    }
    expect(body.results).toHaveLength(1)
    expect(body.results[0]).toMatchObject({ id: "acc_disabled", state: "claimed", amount: 100 })
    expect(calls.filter((call) => call.startsWith("POST ") && call.includes("/v1/ops/claim"))).toHaveLength(1)
  })

  it("refreshes every stored OAuth credential from the top-right button endpoint", async () => {
    const oauth = (label: string) => ({
      kind: "oauth",
      label,
      enabled: true,
      pinned: false,
      maxConcurrent: 3,
      createdAt: 1,
      oauth: {
        access_key_id: "AKIDEXAMPLE1234",
        secret_access_key: "SECRETVALUE",
        security_token: "token",
        expires_at: "2026-12-21T00:00:00Z",
      },
    })
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        order: ["acc_a", "acc_b", "acc_ak"],
        accounts: {
          acc_a: { ...oauth("账号 A"), id: "acc_a" },
          acc_b: { ...oauth("账号 B"), id: "acc_b" },
          acc_ak: {
            id: "acc_ak",
            kind: "aksk",
            label: "账号 C",
            enabled: true,
            pinned: false,
            maxConcurrent: 3,
            createdAt: 1,
            aksk: { accessKeyId: "AKIDEXAMPLE5678", secretAccessKey: "SECRETVALUE" },
          },
        },
      }),
      { mode: 0o600 },
    )
    const { base, csrf } = await start()
    const res = await fetch(`${base}/api/console/refresh`, {
      method: "POST",
      headers: { "x-codearts-csrf": csrf },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      refreshed: number
      failed: number
      results: Array<{ id: string; label: string; ok: boolean; error?: string }>
    }
    expect(body.results.map((item) => item.id)).toEqual(["acc_a", "acc_b"])
    expect(body.refreshed).toBe(0)
    expect(body.failed).toBe(2)
    expect(body.ok).toBe(false)
    expect(body.results.every((item) => item.error?.includes("refresh_token"))).toBe(true)
  })
})
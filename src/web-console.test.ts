import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { STATISTICS_URL } from "./config.js"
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

async function start(): Promise<{ base: string; csrf: string }> {
  proxy = new CodeArtsProxy({ port: 0, env, fetcher: fetcher() })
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
    expect(html).toContain("一键签到")
    const state = (await (await fetch(`${base}/api/console/state`)).json()) as {
      config: { openai_base_url: string; anthropic_base_url: string; api_key: string }
      accounts: unknown[]
    }
    expect(state.config.openai_base_url).toBe(`${base}/v2`)
    expect(state.config.anthropic_base_url).toBe(`${base}/anthropic`)
    expect(state.config.api_key).toBe("opencode-oauth-dummy-key")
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
})
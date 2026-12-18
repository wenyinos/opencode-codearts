import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { CodeArtsProxy } from "./proxy.js"

let dir = ""
let file = ""
let env: NodeJS.ProcessEnv
let proxy: CodeArtsProxy | null = null
let upstream: http.Server | null = null

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codearts-failover-"))
  file = path.join(dir, "accounts.json")
  env = { CODEARTS_ACCOUNTS_FILE: file, CODEARTS_DISABLE_PROFILE: "1" }
})

afterEach(async () => {
  await proxy?.stop()
  proxy = null
  if (upstream) {
    await new Promise<void>((resolve) => upstream?.close(() => resolve()))
    upstream = null
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

function writeAccounts(): void {
  const accounts = {
    a1: {
      id: "a1",
      kind: "aksk",
      label: "first",
      enabled: true,
      pinned: false,
      maxConcurrent: 1,
      createdAt: 1,
      aksk: { accessKeyId: "AKONE", secretAccessKey: "SKONE" },
    },
    a2: {
      id: "a2",
      kind: "aksk",
      label: "second",
      enabled: true,
      pinned: false,
      maxConcurrent: 1,
      createdAt: 2,
      aksk: { accessKeyId: "AKTWO", secretAccessKey: "SKTWO" },
    },
  }
  fs.writeFileSync(file, JSON.stringify({ version: 1, order: ["a1", "a2"], accounts }))
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return (server.address() as AddressInfo).port
}

async function startProxy(upstreamBase: string): Promise<{ base: string }> {
  proxy = new CodeArtsProxy({ port: 0, env, upstreamBase })
  await proxy.start()
  return { base: `http://127.0.0.1:${proxy.getPort()}` }
}

function chat(base: string): Promise<Response> {
  return fetch(`${base}/v2/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3-flash", messages: [], stream: false }),
  })
}

describe("multi-account failover", () => {
  it("retries a request on the next account when the first is rejected", async () => {
    writeAccounts()
    const seen: string[] = []
    upstream = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        /* drain */
      }
      const auth = String(req.headers.authorization ?? "")
      const ak = /Access=([^,]+)/.exec(auth)?.[1] ?? ""
      seen.push(ak)
      if (ak === "AKONE") {
        res.writeHead(401, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { error_code: "APIG.0301", message: "decrypt token fail" } }))
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "mock", object: "chat.completion", choices: [] }))
    })
    const port = await listen(upstream)
    const { base } = await startProxy(`http://127.0.0.1:${port}/api/v2`)
    const response = await chat(base)
    expect(response.status).toBe(200)
    expect(seen).toEqual(["AKONE", "AKTWO"])
  })

  it("uses both accounts concurrently when each has capacity", async () => {
    writeAccounts()
    let active = 0
    let maxActive = 0
    upstream = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        /* drain */
      }
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 60))
      active--
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "mock", object: "chat.completion", choices: [] }))
    })
    const port = await listen(upstream)
    const { base } = await startProxy(`http://127.0.0.1:${port}/api/v2`)
    const responses = await Promise.all([chat(base), chat(base)])
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(maxActive).toBe(2)
  })
})
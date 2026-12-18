import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { AccountPool, type AccountLease } from "./account-pool.js"
import type { AccountRecord } from "./accounts.js"

let dir = ""
let file = ""
let env: NodeJS.ProcessEnv

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codearts-pool-"))
  file = path.join(dir, "accounts.json")
  env = {
    CODEARTS_ACCOUNTS_FILE: file,
    CODEARTS_DISABLE_PROFILE: "1",
  }
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function aksk(id: string, maxConcurrent = 1, patch: Partial<AccountRecord> = {}): AccountRecord {
  return {
    id,
    kind: "aksk",
    label: id,
    enabled: true,
    pinned: false,
    maxConcurrent,
    createdAt: 1,
    aksk: { accessKeyId: `AK-${id}`, secretAccessKey: `SK-${id}` },
    ...patch,
  }
}

function write(accounts: AccountRecord[]): void {
  const map = Object.fromEntries(accounts.map((account) => [account.id, account]))
  fs.writeFileSync(file, JSON.stringify({ version: 1, order: accounts.map((a) => a.id), accounts: map }))
}

function leaseOf(value: unknown): AccountLease {
  if (typeof value === "string") throw new Error(`expected a lease, got ${value}`)
  return value as AccountLease
}

describe("account pool", () => {
  it("spreads requests across accounts and refuses beyond capacity", async () => {
    write([aksk("a1"), aksk("a2")])
    const pool = new AccountPool(env, { maxQueue: 0, defaultMaxConcurrent: 1 })
    const first = leaseOf(await pool.acquire("t"))
    const second = leaseOf(await pool.acquire("t"))
    expect([first.account.id, second.account.id].sort()).toEqual(["a1", "a2"])
    expect(await pool.acquire("t")).toBe("queue-full")
    first.release()
    const third = leaseOf(await pool.acquire("t"))
    expect(third.account.id).toBe("a1")
    second.release()
    third.release()
  })

  it("tries pinned accounts first and skips disabled ones", async () => {
    write([aksk("a1"), aksk("a2", 1, { pinned: true })])
    const pinned = new AccountPool(env, { maxQueue: 0 })
    expect(leaseOf(await pinned.acquire("t")).account.id).toBe("a2")

    write([aksk("a1", 1, { enabled: false }), aksk("a2")])
    const disabled = new AccountPool(env, { maxQueue: 0 })
    expect(leaseOf(await disabled.acquire("t")).account.id).toBe("a2")
  })

  it("fails over to another account after an unhealthy mark", async () => {
    write([aksk("a1"), aksk("a2")])
    const pool = new AccountPool(env, { maxQueue: 0 })
    const first = leaseOf(await pool.acquire("t"))
    pool.markUnhealthy(first.account.id, "401", 60_000)
    first.release()
    const next = leaseOf(await pool.acquire("t"))
    expect(next.account.id).not.toBe(first.account.id)
  })

  it("uses the environment account as the last fallback", async () => {
    const envFallback: NodeJS.ProcessEnv = {
      ...env,
      CODEARTS_CLI_AK: "ENV-AK",
      CODEARTS_CLI_SK: "ENV-SK",
    }
    const pool = new AccountPool(envFallback, { maxQueue: 0, defaultMaxConcurrent: 1 })
    const lease = leaseOf(await pool.acquire("t"))
    expect(lease.account.kind).toBe("env")
    expect(lease.account.credentials.ak).toBe("ENV-AK")
    lease.release()
  })

  it("sizes the global capacity from every enabled account", () => {
    write([aksk("a1", 2), aksk("a2", 3), aksk("a3", 1, { enabled: false })])
    const pool = new AccountPool(env)
    expect(pool.totalCapacity()).toBe(5)
  })
})
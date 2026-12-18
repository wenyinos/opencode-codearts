import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  addAkskAccount,
  deleteAccount,
  legacyWebAuthFilePath,
  listAccounts,
  loadAccounts,
  maskAk,
  migrateLegacyWebAuth,
  updateAccount,
  upsertOAuthAccount,
} from "./accounts.js"
import type { WebCredential } from "./oauth.js"

let dir = ""
let file = ""
let env: NodeJS.ProcessEnv

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codearts-accounts-"))
  file = path.join(dir, "accounts.json")
  env = {
    CODEARTS_ACCOUNTS_FILE: file,
    CODEARTS_WEB_AUTH_FILE: path.join(dir, "web-auth.json"),
  }
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function oauth(userId: string, token = "ST-1"): WebCredential {
  return {
    access_key_id: `AK-${userId}`,
    secret_access_key: "SECRET",
    security_token: token,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    refresh_token: "refresh",
    code_verifier: "verifier",
    dpop_private_key_jwk: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" },
    user_id: userId,
    user_name: `user-${userId}`,
  }
}

describe("account storage", () => {
  it("creates an AK/SK account with a masked AK and 0600 file", () => {
    const account = addAkskAccount(
      { label: "备用", accessKeyId: "AKIDEXAMPLE1234", secretAccessKey: "SECRETVALUE" },
      env,
    )
    expect(account.kind).toBe("aksk")
    expect(account.maxConcurrent).toBe(3)
    expect(maskAk("AKIDEXAMPLE1234")).toBe("AKID****34")
    const fileMode = fs.statSync(file).mode & 0o777
    expect(fileMode).toBe(0o600)
    expect(listAccounts(env)).toHaveLength(1)
    expect(loadAccounts(env).accounts[account.id]?.aksk?.secretAccessKey).toBe("SECRETVALUE")
  })

  it("clamps per-account concurrency and toggles enabled/pinned", () => {
    const account = addAkskAccount(
      { accessKeyId: "AKIDEXAMPLE1234", secretAccessKey: "SECRETVALUE" },
      env,
    )
    updateAccount(account.id, { maxConcurrent: 99 }, env)
    expect(loadAccounts(env).accounts[account.id]?.maxConcurrent).toBe(16)
    updateAccount(account.id, { maxConcurrent: 0 }, env)
    expect(loadAccounts(env).accounts[account.id]?.maxConcurrent).toBe(3)
    updateAccount(account.id, { enabled: false, pinned: true, label: "改过" }, env)
    const stored = loadAccounts(env).accounts[account.id]
    expect(stored?.enabled).toBe(false)
    expect(stored?.pinned).toBe(true)
    expect(stored?.label).toBe("改过")
  })

  it("deduplicates OAuth accounts by user id and refreshes the token", () => {
    const first = upsertOAuthAccount(oauth("u1", "ST-1"), "主账号", env)
    const second = upsertOAuthAccount(oauth("u1", "ST-2"), undefined, env)
    expect(second.id).toBe(first.id)
    const accounts = listAccounts(env)
    expect(accounts).toHaveLength(1)
    expect(accounts[0]?.oauth?.security_token).toBe("ST-2")
  })

  it("deletes accounts and drops them from the order", () => {
    const account = addAkskAccount(
      { accessKeyId: "AKIDEXAMPLE1234", secretAccessKey: "SECRETVALUE" },
      env,
    )
    expect(deleteAccount(account.id, env)).toBe(true)
    expect(listAccounts(env)).toHaveLength(0)
    expect(loadAccounts(env).order).toEqual([])
  })

  it("migrates the legacy web-auth.json into an OAuth account", () => {
    const legacy = legacyWebAuthFilePath(env)
    fs.writeFileSync(legacy, JSON.stringify({ credential: oauth("legacy"), saved_at: 1 }))
    expect(migrateLegacyWebAuth(env)).toBe(true)
    const accounts = listAccounts(env)
    expect(accounts).toHaveLength(1)
    expect(accounts[0]?.kind).toBe("oauth")
    expect(accounts[0]?.oauth?.user_id).toBe("legacy")
    expect(fs.existsSync(`${legacy}.bak`)).toBe(true)
    // A second migration is a no-op once accounts.json exists.
    expect(migrateLegacyWebAuth(env)).toBe(false)
  })

  it("ignores a corrupted accounts file", () => {
    fs.writeFileSync(file, "not json")
    expect(loadAccounts(env)).toEqual({ version: 1, order: [], accounts: {} })
  })
})
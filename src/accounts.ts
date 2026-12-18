// Multi-account storage for the local web console.
//
// The file is deliberately separate from web-auth.json so the old single-login
// fallback keeps working while the console owns the new account pool:
//   ~/.config/opencode/opencode-codearts/accounts.json (0600)
//
// A record is either an OAuth account (STS token + temporary AK/SK, created by
// the browser login) or an AK/SK account entered by hand. The environment /
// shell-profile credentials are NOT stored here; they are exposed as a virtual
// `env` account by the account pool and always used as the last fallback.

import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { log, pluginDataDir } from "./config.js"
import type { WebCredential } from "./oauth.js"

export type AccountKind = "oauth" | "aksk"

export interface AkskCredential {
  accessKeyId: string
  secretAccessKey: string
  securityToken?: string
}

export interface AccountRecord {
  id: string
  kind: AccountKind
  label: string
  /** Independent on/off switch shown in the web console. */
  enabled: boolean
  /** Pinned accounts are tried first. */
  pinned: boolean
  /** Per-account upstream concurrency limit (CodeArts allows 3 sessions). */
  maxConcurrent: number
  createdAt: number
  lastUsedAt?: number
  /** OAuth refresh failed permanently; the user must sign in again. */
  stale?: boolean
  lastError?: string
  oauth?: WebCredential
  aksk?: AkskCredential
}

export interface AccountsFile {
  version: 1
  order: string[]
  accounts: Record<string, AccountRecord>
}

export const ENV_ACCOUNT_ID = "env"
export const DEFAULT_ACCOUNT_MAX_CONCURRENT = 3
export const MAX_ACCOUNT_MAX_CONCURRENT = 16

function envValue(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]
  return typeof value === "string" ? value.trim() : ""
}

/** The account file path. Tests override it with CODEARTS_ACCOUNTS_FILE. */
export function accountsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = envValue(env, "CODEARTS_ACCOUNTS_FILE")
  if (override) return override
  return path.join(pluginDataDir(), "accounts.json")
}

/** The legacy single-account file, kept only for one-time migration/fallback. */
export function legacyWebAuthFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = envValue(env, "CODEARTS_WEB_AUTH_FILE")
  if (override) return override
  return path.join(pluginDataDir(), "web-auth.json")
}

function accountsDisabled(env: NodeJS.ProcessEnv): boolean {
  if (envValue(env, "CODEARTS_ACCOUNTS_FILE")) return false
  return (
    envValue(env, "CODEARTS_DISABLE_ACCOUNTS") === "1" ||
    process.env.CODEARTS_DISABLE_ACCOUNTS === "1"
  )
}

function emptyFile(): AccountsFile {
  return { version: 1, order: [], accounts: {} }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function normalizeConcurrent(value: unknown): number {
  const n = typeof value === "number" ? Math.floor(value) : Number.NaN
  if (!Number.isFinite(n) || n < 1) return DEFAULT_ACCOUNT_MAX_CONCURRENT
  return Math.min(MAX_ACCOUNT_MAX_CONCURRENT, n)
}

function parseAccount(raw: unknown, id: string): AccountRecord | null {
  const o = asRecord(raw)
  if (!o || (o.kind !== "oauth" && o.kind !== "aksk")) return null
  const base: AccountRecord = {
    id,
    kind: o.kind,
    label: nonEmpty(o.label) || (o.kind === "oauth" ? "OAuth 账号" : "AK/SK 账号"),
    enabled: o.enabled !== false,
    pinned: o.pinned === true,
    maxConcurrent: normalizeConcurrent(o.maxConcurrent),
    createdAt: typeof o.createdAt === "number" ? o.createdAt : Date.now(),
  }
  if (typeof o.lastUsedAt === "number") base.lastUsedAt = o.lastUsedAt
  if (o.stale === true) base.stale = true
  if (typeof o.lastError === "string" && o.lastError) base.lastError = o.lastError
  if (o.kind === "oauth") {
    const oauth = asRecord(o.oauth)
    if (!oauth) return null
    if (!nonEmpty(oauth.access_key_id) || !nonEmpty(oauth.secret_access_key)) return null
    base.oauth = oauth as unknown as WebCredential
  } else {
    const aksk = asRecord(o.aksk)
    if (!aksk) return null
    const accessKeyId = nonEmpty(aksk.accessKeyId)
    const secretAccessKey = nonEmpty(aksk.secretAccessKey)
    if (!accessKeyId || !secretAccessKey) return null
    const credential: AkskCredential = { accessKeyId, secretAccessKey }
    const token = nonEmpty(aksk.securityToken)
    if (token) credential.securityToken = token
    base.aksk = credential
  }
  return base
}

/** Read accounts.json. Never migrates as a side effect. */
export function loadAccounts(env: NodeJS.ProcessEnv = process.env): AccountsFile {
  if (accountsDisabled(env)) return emptyFile()
  const file = accountsFilePath(env)
  let parsed: unknown
  try {
    if (!fs.existsSync(file)) return emptyFile()
    parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
  } catch (err) {
    log.warn("failed to read the CodeArts account file", { error: String(err) })
    return emptyFile()
  }
  const root = asRecord(parsed)
  if (!root) return emptyFile()
  const rawAccounts = asRecord(root.accounts)
  if (!rawAccounts) return emptyFile()
  const accounts: Record<string, AccountRecord> = {}
  for (const [id, raw] of Object.entries(rawAccounts)) {
    const account = parseAccount(raw, id)
    if (account) accounts[id] = account
  }
  const order = Array.isArray(root.order)
    ? root.order
        .filter((id): id is string => typeof id === "string")
        .filter((id, index, all) => all.indexOf(id) === index && accounts[id] !== undefined)
    : []
  for (const id of Object.keys(accounts)) {
    if (!order.includes(id)) order.push(id)
  }
  return { version: 1, order, accounts }
}

/** Atomically write accounts.json with 0600 permissions. */
export function saveAccounts(file: AccountsFile, env: NodeJS.ProcessEnv = process.env): boolean {
  const target = accountsFilePath(env)
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(tmp, target)
    try {
      fs.chmodSync(target, 0o600)
    } catch {
      /* best effort */
    }
    return true
  } catch (err) {
    log.error("failed to save the CodeArts account file", { error: String(err) })
    return false
  }
}

export function newAccountId(): string {
  return `acc_${randomBytes(8).toString("hex")}`
}

export function listAccounts(env: NodeJS.ProcessEnv = process.env): AccountRecord[] {
  const file = loadAccounts(env)
  return file.order.map((id) => file.accounts[id]).filter((a): a is AccountRecord => a !== undefined)
}

export function getAccount(id: string, env: NodeJS.ProcessEnv = process.env): AccountRecord | undefined {
  return loadAccounts(env).accounts[id]
}

/** Create or update an OAuth account, deduplicating by user id / user name. */
export function upsertOAuthAccount(
  credential: WebCredential,
  label?: string,
  env: NodeJS.ProcessEnv = process.env,
): AccountRecord {
  const file = loadAccounts(env)
  const existingId = file.order.find((id) => {
    const account = file.accounts[id]
    if (!account || account.kind !== "oauth") return false
    const sameUser =
      credential.user_id !== undefined &&
      credential.user_id !== "" &&
      account.oauth?.user_id === credential.user_id
    const sameName =
      credential.user_name !== undefined &&
      credential.user_name !== "" &&
      account.oauth?.user_name === credential.user_name
    return sameUser || sameName
  })
  if (existingId) {
    const account = file.accounts[existingId]
    if (account) {
      account.oauth = credential
      account.stale = false
      delete account.lastError
      if (label?.trim()) account.label = label.trim()
      saveAccounts(file, env)
      return account
    }
  }
  const id = newAccountId()
  const account: AccountRecord = {
    id,
    kind: "oauth",
    label: label?.trim() || credential.user_name || credential.user_id || "OAuth 账号",
    enabled: true,
    pinned: false,
    maxConcurrent: DEFAULT_ACCOUNT_MAX_CONCURRENT,
    createdAt: Date.now(),
    oauth: credential,
  }
  file.accounts[id] = account
  file.order.push(id)
  saveAccounts(file, env)
  return account
}

/** Add a hand-entered AK/SK account. */
export function addAkskAccount(
  input: { label?: string; accessKeyId: string; secretAccessKey: string; securityToken?: string },
  env: NodeJS.ProcessEnv = process.env,
): AccountRecord {
  const file = loadAccounts(env)
  const id = newAccountId()
  const credential: AkskCredential = {
    accessKeyId: input.accessKeyId.trim(),
    secretAccessKey: input.secretAccessKey.trim(),
  }
  if (input.securityToken?.trim()) credential.securityToken = input.securityToken.trim()
  const account: AccountRecord = {
    id,
    kind: "aksk",
    label: input.label?.trim() || `AK/SK ${maskAk(input.accessKeyId)}`,
    enabled: true,
    pinned: false,
    maxConcurrent: DEFAULT_ACCOUNT_MAX_CONCURRENT,
    createdAt: Date.now(),
    aksk: credential,
  }
  file.accounts[id] = account
  file.order.push(id)
  saveAccounts(file, env)
  return account
}

export interface AccountPatch {
  enabled?: boolean
  pinned?: boolean
  label?: string
  maxConcurrent?: number
}

export function updateAccount(
  id: string,
  patch: AccountPatch,
  env: NodeJS.ProcessEnv = process.env,
): AccountRecord | undefined {
  const file = loadAccounts(env)
  const account = file.accounts[id]
  if (!account) return undefined
  if (patch.enabled !== undefined) account.enabled = patch.enabled
  if (patch.pinned !== undefined) account.pinned = patch.pinned
  if (patch.label !== undefined) account.label = patch.label.trim() || account.label
  if (patch.maxConcurrent !== undefined) account.maxConcurrent = normalizeConcurrent(patch.maxConcurrent)
  saveAccounts(file, env)
  return account
}

export function deleteAccount(id: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = loadAccounts(env)
  if (!file.accounts[id]) return false
  delete file.accounts[id]
  file.order = file.order.filter((item) => item !== id)
  saveAccounts(file, env)
  return true
}

/** Persist the refresh result for an OAuth account. */
export function updateOAuthCredential(
  id: string,
  credential: WebCredential,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = loadAccounts(env)
  const account = file.accounts[id]
  if (!account || account.kind !== "oauth") return
  account.oauth = credential
  account.stale = false
  delete account.lastError
  saveAccounts(file, env)
}

/** Mark an OAuth account stale after a permanent refresh failure. */
export function markAccountStale(
  id: string,
  message: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = loadAccounts(env)
  const account = file.accounts[id]
  if (!account) return
  account.stale = true
  account.lastError = message.slice(0, 500)
  saveAccounts(file, env)
}

export function markAccountUsed(id: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = loadAccounts(env)
  const account = file.accounts[id]
  if (!account) return
  const now = Date.now()
  // Avoid rewriting the file on every chat request; a minute of resolution is plenty.
  if (account.lastUsedAt !== undefined && now - account.lastUsedAt < 60_000) return
  account.lastUsedAt = now
  saveAccounts(file, env)
}

/** Mask an AK for display: keep the first four and last two characters. */
export function maskAk(value: string): string {
  const v = value.trim()
  if (!v) return ""
  if (v.length <= 6) return `${v.slice(0, 1)}****`
  return `${v.slice(0, 4)}****${v.slice(-2)}`
}

function readLegacyWebCredential(env: NodeJS.ProcessEnv = process.env): WebCredential | null {
  try {
    const file = legacyWebAuthFilePath(env)
    if (!fs.existsSync(file)) return null
    const root = asRecord(JSON.parse(fs.readFileSync(file, "utf8")) as unknown)
    const credential = root ? asRecord(root.credential) : null
    if (!credential) return null
    if (!nonEmpty(credential.access_key_id) || !nonEmpty(credential.secret_access_key)) return null
    return credential as unknown as WebCredential
  } catch {
    return null
  }
}

/**
 * One-time migration of the old web-auth.json into an OAuth account.
 * The legacy file is backed up before the new file is written.
 */
export function migrateLegacyWebAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  if (accountsDisabled(env)) return false
  const target = accountsFilePath(env)
  if (fs.existsSync(target)) return false
  const credential = readLegacyWebCredential(env)
  if (!credential) return false
  try {
    const legacy = legacyWebAuthFilePath(env)
    fs.copyFileSync(legacy, `${legacy}.bak`)
  } catch (err) {
    log.warn("failed to back up the legacy web login", { error: String(err) })
  }
  const account = upsertOAuthAccount(credential, credential.user_name || "OAuth 账号", env)
  log.info("migrated the legacy web login into the account pool", { account: account.id })
  return true
}

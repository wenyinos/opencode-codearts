// Persisted console settings (non-secret) for the local web console.
//
// File: ~/.config/opencode/opencode-codearts/settings.json (0600). These
// settings are the web-console equivalents of the runtime environment
// variables; explicit values override the environment, absent values fall back
// to it. CODEARTS_SETTINGS_FILE overrides the path (tests);
// CODEARTS_DISABLE_SETTINGS=1 ignores the file unless a path was given.

import fs from "node:fs"
import path from "node:path"
import {
  ANTHROPIC_MODEL_ENV,
  DEFAULT_ANTHROPIC_MODEL,
  log,
  maxConcurrency,
  maxQueue,
  pluginDataDir,
  queueCooldownMs,
  type LogLevel,
} from "./config.js"
import { transportEncryptEnabled } from "./transport-security.js"
import { DEFAULT_VISION_MODEL, VISION_MODEL_ENV } from "./vision-routing.js"

export interface ConsoleSettings {
  /** Web-console override; absent means "follow CODEARTS_TRANSPORT_ENCRYPT". */
  transportEncrypt?: boolean
  /** Default concurrency for the env account and newly created accounts. */
  maxConcurrency?: number
  maxQueue?: number
  queueCooldownSec?: number
  anthropicModel?: string
  visionModel?: string
  logLevel?: LogLevel
  /** Automatically refresh credentials and claim daily welfare on startup / every 5h. */
  autoClaim?: boolean
}

export const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"]
export const MAX_SETTING_CONCURRENCY = 16
export const MAX_SETTING_QUEUE = 1000
export const MAX_SETTING_COOLDOWN_SEC = 300

function envValue(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]
  return typeof value === "string" ? value.trim() : ""
}

export function settingsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = envValue(env, "CODEARTS_SETTINGS_FILE")
  if (override) return override
  return path.join(pluginDataDir(), "settings.json")
}

function settingsDisabled(env: NodeJS.ProcessEnv): boolean {
  if (envValue(env, "CODEARTS_SETTINGS_FILE")) return false
  return (
    envValue(env, "CODEARTS_DISABLE_SETTINGS") === "1" ||
    process.env.CODEARTS_DISABLE_SETTINGS === "1"
  )
}

function clampInteger(value: unknown, min: number, max: number): number | undefined {
  const n = typeof value === "number" ? Math.floor(value) : Number.NaN
  if (!Number.isFinite(n)) return undefined
  return Math.min(max, Math.max(min, n))
}

function modelValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const v = value.trim().replace(/^codearts\//, "")
  return v || undefined
}

function parseSettings(raw: unknown): ConsoleSettings {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {}
  const root = raw as Record<string, unknown>
  const settings: ConsoleSettings = {}
  if (typeof root.transportEncrypt === "boolean") settings.transportEncrypt = root.transportEncrypt
  const concurrency = clampInteger(root.maxConcurrency, 1, MAX_SETTING_CONCURRENCY)
  if (concurrency !== undefined) settings.maxConcurrency = concurrency
  const queue = clampInteger(root.maxQueue, 0, MAX_SETTING_QUEUE)
  if (queue !== undefined) settings.maxQueue = queue
  const cooldown = clampInteger(root.queueCooldownSec, 0, MAX_SETTING_COOLDOWN_SEC)
  if (cooldown !== undefined) settings.queueCooldownSec = cooldown
  const anthropic = modelValue(root.anthropicModel)
  if (anthropic) settings.anthropicModel = anthropic
  const vision = modelValue(root.visionModel)
  if (vision) settings.visionModel = vision
  if (typeof root.logLevel === "string" && LOG_LEVELS.includes(root.logLevel as LogLevel)) {
    settings.logLevel = root.logLevel as LogLevel
  }
  if (typeof root.autoClaim === "boolean") settings.autoClaim = root.autoClaim
  return settings
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): ConsoleSettings {
  if (settingsDisabled(env)) return {}
  try {
    const file = settingsFilePath(env)
    if (!fs.existsSync(file)) return {}
    return parseSettings(JSON.parse(fs.readFileSync(file, "utf8")) as unknown)
  } catch (err) {
    log.warn("failed to read the CodeArts console settings", { error: String(err) })
    return {}
  }
}

export function saveSettings(settings: ConsoleSettings, env: NodeJS.ProcessEnv = process.env): boolean {
  const target = settingsFilePath(env)
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(tmp, target)
    try {
      fs.chmodSync(target, 0o600)
    } catch {
      /* best effort */
    }
    return true
  } catch (err) {
    log.error("failed to save the CodeArts console settings", { error: String(err) })
    return false
  }
}

export function setTransportEncrypt(value: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  const settings = loadSettings(env)
  settings.transportEncrypt = value
  return saveSettings(settings, env)
}

export interface TransportEncryptState {
  enabled: boolean
  /** Where the effective value comes from. */
  source: "console" | "env"
}

/** Console override wins; otherwise fall back to CODEARTS_TRANSPORT_ENCRYPT. */
export function transportEncryptState(env: NodeJS.ProcessEnv = process.env): TransportEncryptState {
  const settings = loadSettings(env)
  if (typeof settings.transportEncrypt === "boolean") {
    return { enabled: settings.transportEncrypt, source: "console" }
  }
  return { enabled: transportEncryptEnabled(env), source: "env" }
}

export function transportEncryptEffective(env: NodeJS.ProcessEnv = process.env): boolean {
  return transportEncryptState(env).enabled
}

export interface EffectiveSettings {
  transportEncrypt: TransportEncryptState
  maxConcurrency: number
  maxQueue: number
  queueCooldownSec: number
  anthropicModel: string
  visionModel: string
  logLevel: LogLevel
  autoClaim: boolean
}

function envLogLevel(env: NodeJS.ProcessEnv): LogLevel {
  const raw = (env.CODEARTS_LOG_LEVEL ?? process.env.CODEARTS_LOG_LEVEL ?? "info").toLowerCase()
  return LOG_LEVELS.includes(raw as LogLevel) ? (raw as LogLevel) : "info"
}

/** Default is on; CODEARTS_AUTO_CLAIM=0/false/off/no disables the fallback. */
function envAutoClaim(env: NodeJS.ProcessEnv): boolean {
  const raw = (env.CODEARTS_AUTO_CLAIM ?? process.env.CODEARTS_AUTO_CLAIM ?? "1").trim().toLowerCase()
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no"
}

/** Settings merged over the environment; used by the console and the proxy. */
export function effectiveSettings(env: NodeJS.ProcessEnv = process.env): EffectiveSettings {
  const settings = loadSettings(env)
  const anthropic = (
    settings.anthropicModel ??
    env[ANTHROPIC_MODEL_ENV] ??
    process.env[ANTHROPIC_MODEL_ENV] ??
    DEFAULT_ANTHROPIC_MODEL
  )
    .trim()
    .replace(/^codearts\//, "")
  const vision = (
    settings.visionModel ??
    env[VISION_MODEL_ENV] ??
    process.env[VISION_MODEL_ENV] ??
    DEFAULT_VISION_MODEL
  )
    .trim()
    .replace(/^codearts\//, "")
  return {
    transportEncrypt: transportEncryptState(env),
    maxConcurrency: settings.maxConcurrency ?? maxConcurrency(env),
    maxQueue: settings.maxQueue ?? maxQueue(env),
    queueCooldownSec:
      settings.queueCooldownSec ?? Math.round(queueCooldownMs(env) / 1000),
    anthropicModel: anthropic || DEFAULT_ANTHROPIC_MODEL,
    visionModel: vision || DEFAULT_VISION_MODEL,
    logLevel: settings.logLevel ?? envLogLevel(env),
    autoClaim: settings.autoClaim ?? envAutoClaim(env),
  }
}
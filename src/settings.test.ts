import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { effectiveSettings, loadSettings, saveSettings, transportEncryptState } from "./settings.js"

let dir = ""
let file = ""
let env: NodeJS.ProcessEnv

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codearts-settings-"))
  file = path.join(dir, "settings.json")
  env = {
    CODEARTS_SETTINGS_FILE: file,
    CODEARTS_MAX_CONCURRENCY: "5",
    CODEARTS_MAX_QUEUE: "7",
    CODEARTS_QUEUE_COOLDOWN_SEC: "2",
    CODEARTS_ANTHROPIC_MODEL: "env-anthropic",
    CODEARTS_VISION_MODEL: "env-vision",
    CODEARTS_LOG_LEVEL: "debug",
    CODEARTS_TRANSPORT_ENCRYPT: "1",
    CODEARTS_AUTO_CLAIM: "0",
  }
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe("console settings", () => {
  it("falls back to environment variables when no file exists", () => {
    const settings = effectiveSettings(env)
    expect(settings.maxConcurrency).toBe(5)
    expect(settings.maxQueue).toBe(7)
    expect(settings.queueCooldownSec).toBe(2)
    expect(settings.anthropicModel).toBe("env-anthropic")
    expect(settings.visionModel).toBe("env-vision")
    expect(settings.logLevel).toBe("debug")
    expect(settings.transportEncrypt).toEqual({ enabled: true, source: "env" })
    expect(settings.autoClaim).toBe(false)
    expect(transportEncryptState(env).source).toBe("env")
  })

  it("lets explicit console values override the environment", () => {
    expect(
      saveSettings(
        {
          transportEncrypt: false,
          maxConcurrency: 2,
          maxQueue: 0,
          queueCooldownSec: 9,
          anthropicModel: "glm-5.3",
          visionModel: "glm-5.2",
          logLevel: "error",
          autoClaim: true,
        },
        env,
      ),
    ).toBe(true)
    const settings = effectiveSettings(env)
    expect(settings.maxConcurrency).toBe(2)
    expect(settings.maxQueue).toBe(0)
    expect(settings.queueCooldownSec).toBe(9)
    expect(settings.anthropicModel).toBe("glm-5.3")
    expect(settings.visionModel).toBe("glm-5.2")
    expect(settings.logLevel).toBe("error")
    expect(settings.autoClaim).toBe(true)
    expect(settings.transportEncrypt).toEqual({ enabled: false, source: "console" })
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it("sanitises malformed values on disk", () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        transportEncrypt: "yes",
        maxConcurrency: 0,
        maxQueue: -5,
        queueCooldownSec: 9999,
        anthropicModel: "   ",
        visionModel: "codearts/glm-5.2",
        logLevel: "loud",
        autoClaim: "yes",
      }),
    )
    const settings = loadSettings(env)
    expect(settings.transportEncrypt).toBeUndefined()
    expect(settings.maxConcurrency).toBe(1)
    expect(settings.maxQueue).toBe(0)
    expect(settings.queueCooldownSec).toBe(300)
    expect(settings.anthropicModel).toBeUndefined()
    expect(settings.visionModel).toBe("glm-5.2")
    expect(settings.logLevel).toBeUndefined()
    expect(settings.autoClaim).toBeUndefined()
  })

  it("ignores a corrupted settings file", () => {
    fs.writeFileSync(file, "not json")
    expect(loadSettings(env)).toEqual({})
  })
})
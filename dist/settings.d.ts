import { type LogLevel } from "./config.js";
export interface ConsoleSettings {
    /** Web-console override; absent means "follow CODEARTS_TRANSPORT_ENCRYPT". */
    transportEncrypt?: boolean;
    /** Default concurrency for the env account and newly created accounts. */
    maxConcurrency?: number;
    maxQueue?: number;
    queueCooldownSec?: number;
    anthropicModel?: string;
    visionModel?: string;
    logLevel?: LogLevel;
    /** Automatically refresh credentials and claim daily welfare on startup / every 5h. */
    autoClaim?: boolean;
}
export declare const LOG_LEVELS: readonly LogLevel[];
export declare const MAX_SETTING_CONCURRENCY = 16;
export declare const MAX_SETTING_QUEUE = 1000;
export declare const MAX_SETTING_COOLDOWN_SEC = 300;
export declare function settingsFilePath(env?: NodeJS.ProcessEnv): string;
export declare function loadSettings(env?: NodeJS.ProcessEnv): ConsoleSettings;
export declare function saveSettings(settings: ConsoleSettings, env?: NodeJS.ProcessEnv): boolean;
export declare function setTransportEncrypt(value: boolean, env?: NodeJS.ProcessEnv): boolean;
export interface TransportEncryptState {
    enabled: boolean;
    /** Where the effective value comes from. */
    source: "console" | "env";
}
/** Console override wins; otherwise fall back to CODEARTS_TRANSPORT_ENCRYPT. */
export declare function transportEncryptState(env?: NodeJS.ProcessEnv): TransportEncryptState;
export declare function transportEncryptEffective(env?: NodeJS.ProcessEnv): boolean;
export interface EffectiveSettings {
    transportEncrypt: TransportEncryptState;
    maxConcurrency: number;
    maxQueue: number;
    queueCooldownSec: number;
    anthropicModel: string;
    visionModel: string;
    logLevel: LogLevel;
    autoClaim: boolean;
}
/** Settings merged over the environment; used by the console and the proxy. */
export declare function effectiveSettings(env?: NodeJS.ProcessEnv): EffectiveSettings;

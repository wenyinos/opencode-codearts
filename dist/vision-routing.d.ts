import { type ModelInfo } from "./config.js";
export declare const DEFAULT_VISION_MODEL = "glm-5.3-flash";
export declare const VISION_MODEL_ENV = "CODEARTS_VISION_MODEL";
export interface ImageRoutingResult {
    body: Record<string, unknown>;
    upstreamModel: string;
    rerouted: boolean;
    imagesStripped: boolean;
}
/** Resolve the fallback vision model id (env override wins). */
export declare function visionModelId(env?: NodeJS.ProcessEnv): string;
/** True when the model is known and declares image input. */
export declare function modelSupportsImages(model: string, models?: Record<string, ModelInfo>): boolean;
/** Does one message carry an image part (including nested tool_result images)? */
export declare function messageHasImage(message: unknown): boolean;
export declare function anyMessageHasImage(messages: unknown): boolean;
/**
 * Does the current turn carry an image?
 *
 * A turn ends at the previous assistant message. Everything after it can be
 * `user` or `tool` (Anthropic `tool_result` screenshots are converted to
 * `role: "tool"`). Looking only at the newest `user` message would skip a
 * screenshot returned by the latest tool call and mistakenly treat it as
 * historical, stripping the image instead of routing to a vision model.
 */
export declare function newestTurnHasImage(messages: unknown): boolean;
/** Backwards-compatible alias: the check is now turn-aware (includes tool results). */
export declare const newestUserMessageHasImage: typeof newestTurnHasImage;
/** Replace image parts with a text placeholder, keeping every other part. */
export declare function stripImages(messages: unknown): unknown[];
/**
 * Apply the fallback. Returns null when no rewrite is needed (known vision
 * model, unknown model, or no images at all).
 */
export declare function applyVisionRouting(body: Record<string, unknown>, env?: NodeJS.ProcessEnv): ImageRoutingResult | null;

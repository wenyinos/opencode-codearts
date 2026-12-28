// Image fallback for text-only CodeArts models.
//
// Several catalogue entries declare `modalities.input: ["text"]`; sending an
// image to one of them fails upstream. When the newest user turn carries an
// image the request is rerouted to a vision-capable model (same idea as
// opencode-deveco's vision routing). Images left in *history* are replaced by
// a text placeholder instead, so a later text-only turn still works.
import { CATALOG, log } from "./config.js";
import { loadPersistedModels } from "./models.js";
export const DEFAULT_VISION_MODEL = "glm-5.3-flash";
export const VISION_MODEL_ENV = "CODEARTS_VISION_MODEL";
function catalog() {
    return loadPersistedModels() ?? CATALOG;
}
/** Resolve the fallback vision model id (env override wins). */
export function visionModelId(env = process.env) {
    const configured = (env[VISION_MODEL_ENV] ?? "").trim().replace(/^codearts\//, "");
    return configured || DEFAULT_VISION_MODEL;
}
/** True when the model is known and declares image input. */
export function modelSupportsImages(model, models = catalog()) {
    return models[model]?.modalities?.input?.includes("image") === true;
}
function contentHasImage(content) {
    if (Array.isArray(content)) {
        return content.some(block => {
            if (!block || typeof block !== "object")
                return false;
            const record = block;
            return isImageBlock(block)
                || (record.type === "tool_result" && contentHasImage(record.content));
        });
    }
    return isImageBlock(content);
}
function isImageBlock(block) {
    if (!block || typeof block !== "object")
        return false;
    const type = block.type;
    return type === "image_url" || type === "image" || type === "input_image";
}
/** Does one message carry an image part (including nested tool_result images)? */
export function messageHasImage(message) {
    if (!message || typeof message !== "object")
        return false;
    return contentHasImage(message.content);
}
export function anyMessageHasImage(messages) {
    return Array.isArray(messages) && messages.some(messageHasImage);
}
/**
 * Does the current turn carry an image?
 *
 * A turn ends at the previous assistant message. Everything after it can be
 * `user` or `tool` (Anthropic `tool_result` screenshots are converted to
 * `role: "tool"`). Looking only at the newest `user` message would skip a
 * screenshot returned by the latest tool call and mistakenly treat it as
 * historical, stripping the image instead of routing to a vision model.
 */
export function newestTurnHasImage(messages) {
    if (!Array.isArray(messages))
        return false;
    let start = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (!message || typeof message !== "object")
            continue;
        if (message.role === "assistant") {
            start = i + 1;
            break;
        }
    }
    for (let i = start; i < messages.length; i++) {
        const message = messages[i];
        if (!message || typeof message !== "object")
            continue;
        const role = message.role;
        if ((role === "user" || role === "tool") && messageHasImage(message))
            return true;
    }
    return false;
}
/** Backwards-compatible alias: the check is now turn-aware (includes tool results). */
export const newestUserMessageHasImage = newestTurnHasImage;
/** Replace image parts with a text placeholder, keeping every other part. */
export function stripImages(messages) {
    if (!Array.isArray(messages))
        return [];
    return messages.map((message) => {
        if (!message || typeof message !== "object")
            return message;
        const record = message;
        if (!Array.isArray(record.content))
            return message;
        return {
            ...record,
            content: record.content.map((block) => isImageBlock(block)
                ? { type: "text", text: "[image omitted: model does not support image input]" }
                : block),
        };
    });
}
/**
 * Apply the fallback. Returns null when no rewrite is needed (known vision
 * model, unknown model, or no images at all).
 */
export function applyVisionRouting(body, env = process.env) {
    const model = typeof body.model === "string" ? body.model : "";
    if (!model)
        return null;
    const models = catalog();
    if (!models[model])
        return null;
    if (modelSupportsImages(model, models))
        return null;
    const messages = body.messages;
    if (!anyMessageHasImage(messages))
        return null;
    if (newestTurnHasImage(messages)) {
        const vision = visionModelId(env);
        if (vision === model || !models[vision]) {
            log.warn(`text-only model ${model} received an image and no vision model is available`);
            return null;
        }
        log.warn(`text-only model ${model} received an image; rerouting to ${vision}`);
        return {
            body: { ...body, model: vision },
            upstreamModel: vision,
            rerouted: true,
            imagesStripped: false,
        };
    }
    log.warn(`text-only model ${model}: dropping historical images`);
    return {
        body: { ...body, messages: stripImages(messages) },
        upstreamModel: model,
        rerouted: false,
        imagesStripped: true,
    };
}

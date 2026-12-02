/**
 * Pure translation layer between the OpenAI Chat Completions wire format and
 * what the Copilot SDK accepts (one system prompt + one user prompt per turn).
 * No I/O here, so it can be unit-tested without a Copilot runtime.
 */

export type ContentPart =
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string } | string }
    | { type: string; [k: string]: unknown };

export interface ChatMessage {
    role: "system" | "developer" | "user" | "assistant" | "tool" | "function";
    content: string | ContentPart[] | null;
    name?: string;
    tool_calls?: unknown[];
}

export interface ChatRequest {
    model?: string;
    messages?: ChatMessage[];
    stream?: boolean;
    stream_options?: { include_usage?: boolean };
    tools?: unknown[];
    functions?: unknown[];
    tool_choice?: unknown;
    reasoning_effort?: string;
    response_format?: {
        type: "text" | "json_object" | "json_schema";
        json_schema?: { name?: string; schema?: Record<string, unknown>; strict?: boolean };
    };
}

export class HttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly code = "invalid_request_error",
    ) {
        super(message);
    }
}

export interface ImageBlob {
    type: "blob";
    data: string;
    mimeType: string;
}

export interface Usage {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
}

function textOf(content: ChatMessage["content"], images?: ImageBlob[]): string {
    if (content == null) return "";
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) throw new HttpError(400, "message content must be a string or an array of parts.");
    const out: string[] = [];
    for (const part of content) {
        if (part.type === "text" && typeof part.text === "string") out.push(part.text);
        else if (part.type === "image_url") {
            if (!images) throw new HttpError(400, "Images are only supported in user messages.");
            const raw = (part as { image_url: { url: string } | string }).image_url;
            const url = typeof raw === "string" ? raw : raw?.url;
            const m = /^data:([^;,]+);base64,(.+)$/s.exec(url ?? "");
            if (!m) throw new HttpError(400, "Only base64 data: URLs are supported for images (no remote http(s) URLs).");
            images.push({ type: "blob", mimeType: m[1]!, data: m[2]! });
        } else {
            throw new HttpError(400, `Unsupported content part type: ${part.type}`);
        }
    }
    return out.join("\n");
}

/**
 * Maps an OpenAI message list to (system prompt, single user prompt, images).
 * System and developer messages are concatenated into the system prompt.
 * Prior user/assistant turns are rendered as a transcript in the final prompt,
 * because the SDK takes one prompt per turn.
 */
export function mapMessages(
    messages: unknown,
    defaultSystemPrompt: string,
): { system: string; prompt: string; images: ImageBlob[] } {
    if (!Array.isArray(messages) || messages.length === 0) throw new HttpError(400, "messages must be a non-empty array.");
    const images: ImageBlob[] = [];
    const system: string[] = [];
    const turns: ChatMessage[] = [];
    for (const m of messages as ChatMessage[]) {
        if (!m || typeof m !== "object") throw new HttpError(400, "Each message must be an object.");
        if (m.role === "system" || m.role === "developer") system.push(textOf(m.content));
        else if (m.role === "user" || m.role === "assistant") {
            if (m.tool_calls?.length) throw new HttpError(400, "Tool calls are not supported by this gateway.");
            turns.push(m);
        } else if (m.role === "tool" || m.role === "function") {
            throw new HttpError(400, "Tool results are not supported by this gateway.");
        } else throw new HttpError(400, `Unsupported message role: ${String(m.role)}`);
    }
    const last = turns.at(-1);
    if (!last || last.role !== "user") throw new HttpError(400, "The last non-system message must be a user message.");

    let prompt: string;
    if (turns.length === 1) {
        prompt = textOf(last.content, images);
    } else {
        const history = turns
            .slice(0, -1)
            .map((t) => `<${t.role}>\n${textOf(t.content, t.role === "user" ? images : undefined)}\n</${t.role}>`)
            .join("\n");
        prompt =
            `Conversation so far:\n${history}\n\n` +
            `Reply to the following final user message as the assistant:\n${textOf(last.content, images)}`;
    }
    return { system: system.filter(Boolean).join("\n\n") || defaultSystemPrompt, prompt, images };
}

/** Rejects request features the gateway cannot honour, with an explicit message. */
export function assertSupported(req: ChatRequest): void {
    if (!req || typeof req !== "object" || Array.isArray(req)) throw new HttpError(400, "Body must be a JSON object.");
    if (req.tools?.length || req.functions?.length) {
        throw new HttpError(400, "Tool/function calling is not supported by this gateway. Remove tools from the request.");
    }
    if (req.model !== undefined && typeof req.model !== "string") throw new HttpError(400, "model must be a string.");
    const rf = req.response_format;
    if (rf && !["text", "json_object", "json_schema"].includes(rf.type)) {
        throw new HttpError(400, `Unsupported response_format.type: ${String(rf.type)}`);
    }
    if (rf?.type === "json_schema" && (!rf.json_schema?.schema || typeof rf.json_schema.schema !== "object")) {
        throw new HttpError(400, "response_format.json_schema.schema is required.");
    }
}

export function completionBody(id: string, created: number, model: string, content: string, usage: Usage) {
    return {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage,
    };
}

/**
 * Pseudo-streaming: the full answer is sent as one SSE content chunk, then a
 * final chunk carrying finish_reason and usage (so token counts reach the
 * caller even without stream_options.include_usage).
 */
export function streamChunks(id: string, created: number, model: string, content: string, usage: Usage): string {
    const chunk = (delta: object, finish: string | null, extra: object = {}) =>
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
    return chunk({ role: "assistant", content }, null) + chunk({}, "stop", { usage }) + "data: [DONE]\n\n";
}

/** Maps an upstream (SDK/runtime) error message to an HTTP status. */
export function upstreamStatus(message: string): number {
    if (/rate.?limit|\b429\b|quota|too many requests/i.test(message)) return 429;
    if (/timeout|timed out/i.test(message)) return 504;
    if (/model.{0,40}(unavailable|not (supported|available|found|enabled))|unknown model|invalid model/i.test(message)) return 400;
    return 502;
}

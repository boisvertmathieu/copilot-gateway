/**
 * copilot-gateway — expose a GitHub Copilot subscription as a minimal
 * OpenAI-compatible Chat Completions endpoint, for Langfuse (playground,
 * LLM-as-a-judge evaluators, prompt experiments).
 *
 * Uses the official Copilot SDK (@microsoft/copilot-sdk) and authenticates with
 * a fine-grained personal access token that has the "Copilot Requests"
 * account permission. No GitHub App required.
 *
 * Each request = one ephemeral SDK session with:
 *   - mode "empty" (no ambient CLI tools, no filesystem access)
 *   - no tools at all, every permission request rejected
 *   - system prompt REPLACED by the caller's system/developer messages
 *   - optional strict JSON schema output (response_format: json_schema)
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CopilotClient, RuntimeConnection, type CreateSessionOptions } from "@microsoft/copilot-sdk";
import {
    HttpError,
    assertSupported,
    completionBody,
    mapMessages,
    streamChunks,
    upstreamStatus,
    type ChatRequest,
    type Usage,
} from "./openai.js";

// ---------------------------------------------------------------- config ---

const env = process.env;
function intEnv(name: string, fallback: number, min = 1): number {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) {
        console.error(`${name} must be an integer >= ${min} (got "${raw}").`);
        process.exit(1);
    }
    return n;
}

const PORT = intEnv("PORT", 8080);
const GATEWAY_API_KEY = env.GATEWAY_API_KEY ?? "";
const COPILOT_TOKEN = (env.COPILOT_GITHUB_TOKEN ?? "").trim();
const DEFAULT_MODEL = env.DEFAULT_MODEL || "gpt-5-mini";
const REQUEST_TIMEOUT_MS = intEnv("REQUEST_TIMEOUT_MS", 180_000);
const MAX_CONCURRENCY = intEnv("MAX_CONCURRENCY", 4);
const MAX_QUEUE = intEnv("MAX_QUEUE", 100, 0);
const MAX_BODY_BYTES = intEnv("MAX_BODY_BYTES", 10 * 1024 * 1024);
const DEFAULT_SYSTEM_PROMPT = env.DEFAULT_SYSTEM_PROMPT || "You are a helpful assistant.";
// Comma-separated allowlist of model IDs; empty = every model your Copilot policy enables.
const ALLOWED_MODELS = new Set((env.ALLOWED_MODELS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
// Test-only: route inference to an OpenAI-compatible stub instead of Copilot.
const TEST_UPSTREAM_BASE_URL = env.TEST_UPSTREAM_BASE_URL ?? "";

if (GATEWAY_API_KEY.length < 24) {
    console.error("GATEWAY_API_KEY is required (>= 24 chars). Langfuse sends it as its API key.");
    process.exit(1);
}
if (!COPILOT_TOKEN && !TEST_UPSTREAM_BASE_URL) {
    console.error("COPILOT_GITHUB_TOKEN is required (fine-grained PAT with the 'Copilot Requests' permission).");
    process.exit(1);
}
if (COPILOT_TOKEN.startsWith("ghp_")) {
    console.error("Classic PATs (ghp_) are not supported by Copilot. Use a fine-grained PAT (github_pat_).");
    process.exit(1);
}

// The runtime writes session state; keep it in a throwaway, writable dir
// (OpenShift runs with an arbitrary UID and a read-only image filesystem).
const WORK_ROOT = mkdtempSync(join(env.GATEWAY_WORK_DIR || tmpdir(), "copilot-gw-"));

// ---------------------------------------------------------------- client ---

const client = new CopilotClient({
    mode: "empty",
    runtime: RuntimeConnection.forInProcess({ baseDirectory: join(WORK_ROOT, "runtime") }),
    ...(COPILOT_TOKEN ? { github: { token: COPILOT_TOKEN, useLoggedInUser: false } } : {}),
});

function sessionOptions(model: string, systemPrompt: string, workDir: string, reasoningEffort?: string): CreateSessionOptions {
    const base: CreateSessionOptions = {
        sessionId: `lf-${randomUUID()}`,
        clientName: "copilot-gateway",
        model,
        workingDirectory: workDir,
        systemMessage: { mode: "replace", content: systemPrompt },
        tools: { availableTools: [] },
        permissions: { onRequest: () => ({ kind: "reject" }) },
        github: { telemetryEnabled: false },
        ...(reasoningEffort ? { inference: { reasoningEffort } } : {}),
    };
    if (TEST_UPSTREAM_BASE_URL) {
        return {
            ...base,
            model: `stub/${model}`,
            github: { capi: { enabled: false }, telemetryEnabled: false },
            inference: {
                ...base.inference,
                providers: [{ name: "stub", type: "openai", wireApi: "completions", baseUrl: TEST_UPSTREAM_BASE_URL, apiKey: "stub" }],
                models: [{ id: model, provider: "stub", modelId: model, wireModel: model }],
            },
        };
    }
    return base;
}

// ------------------------------------------------------------ concurrency ---

let active = 0;
const waiters: Array<() => void> = [];
async function acquire(signal: AbortSignal): Promise<() => void> {
    if (active >= MAX_CONCURRENCY) {
        if (waiters.length >= MAX_QUEUE) throw new HttpError(429, "Gateway is saturated, retry later.", "rate_limit_error");
        await new Promise<void>((resolve, reject) => {
            const wake = () => {
                signal.removeEventListener("abort", onAbort);
                resolve();
            };
            const onAbort = () => {
                const i = waiters.indexOf(wake);
                if (i >= 0) waiters.splice(i, 1);
                reject(new HttpError(499, "Client closed request."));
            };
            waiters.push(wake);
            signal.addEventListener("abort", onAbort, { once: true });
        });
    }
    active++;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        active--;
        waiters.shift()?.();
    };
}

// ------------------------------------------------------------- inference ---

interface Completion {
    id: string;
    model: string;
    content: string;
    usage: Usage;
}

async function complete(req: ChatRequest, signal: AbortSignal): Promise<Completion> {
    assertSupported(req);
    const model = req.model || DEFAULT_MODEL;
    if (ALLOWED_MODELS.size && !ALLOWED_MODELS.has(model)) {
        throw new HttpError(400, `Model "${model}" is not allowed by this gateway. Allowed: ${[...ALLOWED_MODELS].join(", ")}`);
    }
    const { system: baseSystem, prompt, images } = mapMessages(req.messages, DEFAULT_SYSTEM_PROMPT);

    let system = baseSystem;
    let responseSchema: Record<string, unknown> | undefined;
    const rf = req.response_format;
    if (rf?.type === "json_schema") responseSchema = rf.json_schema!.schema;
    else if (rf?.type === "json_object") system += "\n\nRespond with a single valid JSON object and nothing else.";

    const release = await acquire(signal);
    const workDir = mkdtempSync(join(WORK_ROOT, "s-"));
    const usage: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    let usedModel = model;
    let sessionId: string | undefined;
    try {
        if (signal.aborted) throw new HttpError(499, "Client closed request.");
        const session = await client.createSession(sessionOptions(model, system, workDir, req.reasoning_effort));
        sessionId = session.sessionId;
        // sendAndWait's timeout does not stop in-flight work: abort explicitly on
        // timeout or when the caller goes away, so quota is not burnt for nothing.
        const abort = () => void session.abort().catch(() => undefined);
        signal.addEventListener("abort", abort, { once: true });
        try {
            session.on("assistant.usage", (ev) => {
                usage.prompt_tokens += ev.data.inputTokens ?? 0;
                usage.completion_tokens += ev.data.outputTokens ?? 0;
                if (ev.data.model) usedModel = ev.data.model.replace(/^stub\//, "");
            });
            const reply = await session
                .sendAndWait(
                    {
                        prompt,
                        ...(images.length ? { attachments: images } : {}),
                        ...(responseSchema ? { responseSchema } : {}),
                    },
                    REQUEST_TIMEOUT_MS,
                )
                .catch((err: unknown) => {
                    abort();
                    throw err;
                });
            usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
            return { id: `chatcmpl-${randomUUID()}`, model: usedModel, content: reply?.data.content ?? "", usage };
        } finally {
            signal.removeEventListener("abort", abort);
            await session.disconnect().catch(() => undefined);
        }
    } finally {
        if (sessionId) await client.deleteSession(sessionId).catch(() => undefined);
        rmSync(workDir, { recursive: true, force: true });
        release();
    }
}

// ----------------------------------------------------------------- http ---

function send(res: ServerResponse, status: number, body: unknown) {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
}

function sendError(res: ServerResponse, err: unknown) {
    if (err instanceof HttpError) return send(res, err.status, { error: { message: err.message, type: err.code } });
    const message = err instanceof Error ? err.message : String(err);
    console.error("[gateway] upstream error:", message);
    send(res, upstreamStatus(message), { error: { message: `Copilot upstream error: ${message}`, type: "upstream_error" } });
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const API_KEY_HASH = sha256(GATEWAY_API_KEY);
function authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? "";
    const token = /^Bearer /i.test(header) ? header.slice(7).trim() : String(req.headers["x-api-key"] ?? "");
    return timingSafeEqual(sha256(token), API_KEY_HASH);
}

async function readJson(req: IncomingMessage): Promise<ChatRequest> {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large.");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large.");
        chunks.push(chunk as Buffer);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        throw new HttpError(400, "Body must be valid JSON.");
    }
}

async function handleChat(req: IncomingMessage, res: ServerResponse, signal: AbortSignal, ctx: { model?: string }) {
    const body = await readJson(req);
    ctx.model = typeof body?.model === "string" && body.model ? body.model : DEFAULT_MODEL;
    const result = await complete(body, signal);
    const created = Math.floor(Date.now() / 1000);
    if (res.destroyed) return;
    if (!body.stream) return send(res, 200, completionBody(result.id, created, result.model, result.content, result.usage));
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.end(streamChunks(result.id, created, result.model, result.content, result.usage));
}

async function listModels() {
    if (TEST_UPSTREAM_BASE_URL) return [{ id: DEFAULT_MODEL, name: DEFAULT_MODEL, multiplier: 0 }];
    const models = await client.listModels();
    return models
        .filter((m) => m.policy?.state !== "disabled")
        .filter((m) => !ALLOWED_MODELS.size || ALLOWED_MODELS.has(m.id))
        .map((m) => ({ id: m.id, name: m.name, multiplier: m.billing?.multiplier }));
}

async function handleModels(res: ServerResponse) {
    const created = Math.floor(Date.now() / 1000);
    const models = await listModels();
    send(res, 200, {
        object: "list",
        // copilot_premium_multiplier: premium requests consumed per call (0 = included in the plan).
        data: models.map((m) => ({
            id: m.id,
            object: "model",
            created,
            owned_by: "github-copilot",
            name: m.name,
            copilot_premium_multiplier: m.multiplier ?? null,
        })),
    });
}

const server = createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const ctrl = new AbortController();
    const ctx: { model?: string } = {};
    res.on("close", () => {
        if (!res.writableFinished) ctrl.abort();
        if (path !== "/healthz" && path !== "/readyz") {
            // Access log without prompt/response content.
            const model = ctx.model ? ` model=${ctx.model}` : "";
            console.log(`[gateway] ${req.method} ${path} ${res.writableFinished ? res.statusCode : "aborted"} ${Date.now() - started}ms${model}`);
        }
    });
    try {
        if (req.method === "GET" && (path === "/healthz" || path === "/readyz")) {
            return send(res, 200, { status: "ok", active, queued: waiters.length });
        }
        if (!authorized(req)) return send(res, 401, { error: { message: "Invalid API key.", type: "authentication_error" } });
        if (req.method === "GET" && (path === "/v1/models" || path === "/models")) return await handleModels(res);
        if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
            return await handleChat(req, res, ctrl.signal, ctx);
        }
        if (path === "/v1/responses" || path === "/responses") {
            return send(res, 404, {
                error: { message: "The Responses API is not supported: disable 'Use Responses API' on the Langfuse LLM connection.", type: "not_found" },
            });
        }
        send(res, 404, { error: { message: `No route for ${req.method} ${path}`, type: "not_found" } });
    } catch (err) {
        if (res.destroyed) return;
        if (!res.headersSent) sendError(res, err);
        else res.end();
    }
});
server.requestTimeout = REQUEST_TIMEOUT_MS + 30_000;
server.headersTimeout = 60_000;

await client.start();
server.listen(PORT, () => {
    console.log(
        `[gateway] listening on :${PORT} (concurrency ${MAX_CONCURRENCY}, default model ${DEFAULT_MODEL}${TEST_UPSTREAM_BASE_URL ? ", TEST upstream" : ""})`,
    );
});

// Non-blocking startup check: surfaces token/policy problems in the logs right away.
listModels()
    .then((models) => console.log(`[gateway] Copilot reachable: ${models.length} model(s) available: ${models.map((m) => m.id).join(", ")}`))
    .catch((err: unknown) =>
        console.error(`[gateway] startup check failed (token, Copilot policy or network): ${err instanceof Error ? err.message : String(err)}`),
    );

let stopping = false;
async function shutdown() {
    if (stopping) return;
    stopping = true;
    // Let in-flight requests finish (OpenShift gives 30 s by default before SIGKILL).
    await new Promise<void>((resolve) => {
        server.close(() => resolve());
        setTimeout(resolve, 25_000).unref();
    });
    await client.stop().catch(() => undefined);
    rmSync(WORK_ROOT, { recursive: true, force: true });
    process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

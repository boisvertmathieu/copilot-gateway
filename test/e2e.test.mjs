// End-to-end test: Langfuse's own client stack (Vercel AI SDK + @ai-sdk/openai-compatible,
// exactly what Langfuse builds for an "openai" connection with a custom base URL)
// -> copilot-gateway -> real Copilot runtime (in-process) -> OpenAI-compatible stub.
// The stub records what the runtime sends upstream, so we can assert on it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateText, streamText, Output, jsonSchema } from "ai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

const root = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "copilot-gw-test-"));
const STUB_LOG = join(tmp, "stub.jsonl");
const STUB_PORT = 19000 + Math.floor(Math.random() * 500);
const GW_PORT = STUB_PORT + 1;
const KEY = "test-key-0123456789abcdef0123456789";
const BASE = `http://127.0.0.1:${GW_PORT}`;
const procs = [];

function start(args, env, readyPattern) {
    return new Promise((resolve, reject) => {
        const p = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
        procs.push(p);
        let out = "";
        const timer = setTimeout(() => reject(new Error(`timeout starting ${args}: ${out}`)), 30_000);
        const onData = (d) => {
            out += d;
            if (readyPattern.test(out)) {
                clearTimeout(timer);
                resolve(p);
            }
        };
        p.stdout.on("data", onData);
        p.stderr.on("data", onData);
        p.on("exit", (code) => reject(new Error(`${args} exited ${code}: ${out}`)));
    });
}

const upstream = () =>
    readFileSync(STUB_LOG, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .filter((r) => r.url.endsWith("/chat/completions"));
const lastUpstream = () => upstream().at(-1).body;

const api = (path, init = {}) =>
    fetch(BASE + path, { ...init, headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...init.headers } });

const model = createOpenAICompatible({ name: "openai", apiKey: KEY, baseURL: `${BASE}/v1`, supportsStructuredOutputs: true }).languageModel(
    "gpt-5-mini",
);

before(async () => {
    await start(["test/stub-upstream.mjs"], { STUB_PORT: String(STUB_PORT), STUB_LOG }, /stub upstream/);
    await start(
        ["dist/server.js"],
        {
            PORT: String(GW_PORT),
            GATEWAY_API_KEY: KEY,
            TEST_UPSTREAM_BASE_URL: `http://127.0.0.1:${STUB_PORT}/v1`,
            GATEWAY_WORK_DIR: tmp,
            COPILOT_GITHUB_TOKEN: "",
        },
        /listening on/,
    );
});

after(() => {
    for (const p of procs) p.kill("SIGKILL");
    rmSync(tmp, { recursive: true, force: true });
});

test("health endpoint is public, everything else requires the key", async () => {
    assert.equal((await fetch(`${BASE}/healthz`)).status, 200);
    assert.equal((await fetch(`${BASE}/v1/models`)).status, 401);
    assert.equal((await fetch(`${BASE}/v1/models`, { headers: { authorization: "Bearer wrong" } })).status, 401);
    const models = await (await api("/v1/models")).json();
    assert.equal(models.object, "list");
    assert.equal(models.data[0].id, "gpt-5-mini");
});

test("playground-style generateText: caller's system prompt replaces the agent prompt, no tools upstream", async () => {
    const r = await generateText({ model, system: "Tu es un juge strict.", prompt: "Bonjour" });
    assert.equal(r.text, "STUB-ANSWER");
    assert.equal(r.usage.inputTokens, 111);
    const body = lastUpstream();
    assert.deepEqual(body.messages[0], { role: "system", content: "Tu es un juge strict." });
    assert.equal(body.messages.length, 2);
    assert.match(body.messages[1].content, /Bonjour$/);
    assert.ok(!body.tools?.length, "no tools must be exposed to the model");
});

test("streaming (playground) works through streamText", async () => {
    const r = streamText({ model, prompt: "stream please" });
    let text = "";
    for await (const delta of r.textStream) text += delta;
    assert.equal(text, "STUB-ANSWER");
    assert.equal((await r.usage).outputTokens, 22);
});

test("LLM-as-a-judge structured output (Output.object) is forwarded as strict json_schema", async () => {
    const schema = {
        type: "object",
        properties: { score: { type: "number" }, reasoning: { type: "string" } },
        required: ["score", "reasoning"],
        additionalProperties: false,
    };
    const r = await generateText({ model, prompt: "Evaluate this trace", output: Output.object({ schema: jsonSchema(schema) }) });
    assert.deepEqual(r.output, { score: 0.9, reasoning: "stub reasoning" });
    const rf = lastUpstream().response_format;
    assert.equal(rf.type, "json_schema");
    assert.equal(rf.json_schema.strict, true);
    assert.deepEqual(rf.json_schema.schema, schema);
});

test("multi-turn conversation is flattened into one upstream user message", async () => {
    const res = await api("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
            messages: [
                { role: "system", content: "S" },
                { role: "user", content: "u1" },
                { role: "assistant", content: "a1" },
                { role: "user", content: "u2" },
            ],
        }),
    });
    assert.equal(res.status, 200);
    const body = lastUpstream();
    assert.equal(body.messages.length, 2);
    assert.match(body.messages[1].content, /<assistant>\na1\n<\/assistant>/);
});

test("unsupported features fail fast with explicit 4xx errors", async () => {
    const post = (b) => api("/v1/chat/completions", { method: "POST", body: JSON.stringify(b) });
    const tools = await post({ messages: [{ role: "user", content: "x" }], tools: [{ type: "function", function: { name: "f" } }] });
    assert.equal(tools.status, 400);
    assert.match((await tools.json()).error.message, /Tool\/function calling/);
    assert.equal((await post({ messages: [] })).status, 400);
    assert.equal((await api("/v1/chat/completions", { method: "POST", body: "{not json" })).status, 400);
    const responses = await api("/v1/responses", { method: "POST", body: "{}" });
    assert.equal(responses.status, 404);
    assert.match((await responses.json()).error.message, /Responses API/);
});

// Unit tests for the OpenAI <-> Copilot SDK translation layer (no runtime needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mapMessages, assertSupported, upstreamStatus, streamChunks, HttpError } from "../dist/openai.js";

const DEF = "DEFAULT-SYS";

test("single user message: system prompts concatenated, default used when absent", () => {
    assert.deepEqual(mapMessages([{ role: "user", content: "hi" }], DEF), { system: DEF, prompt: "hi", images: [] });
    const r = mapMessages(
        [
            { role: "system", content: "A" },
            { role: "developer", content: [{ type: "text", text: "B" }] },
            { role: "user", content: "q" },
        ],
        DEF,
    );
    assert.equal(r.system, "A\n\nB");
    assert.equal(r.prompt, "q");
});

test("multi-turn history is rendered as a transcript", () => {
    const r = mapMessages(
        [
            { role: "user", content: "u1" },
            { role: "assistant", content: "a1" },
            { role: "user", content: "u2" },
        ],
        DEF,
    );
    assert.match(r.prompt, /<user>\nu1\n<\/user>\n<assistant>\na1\n<\/assistant>/);
    assert.match(r.prompt, /final user message as the assistant:\nu2$/);
});

test("base64 images become blob attachments; remote URLs are rejected", () => {
    const r = mapMessages(
        [{ role: "user", content: [{ type: "text", text: "what?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }],
        DEF,
    );
    assert.deepEqual(r.images, [{ type: "blob", mimeType: "image/png", data: "AAAA" }]);
    assert.throws(
        () => mapMessages([{ role: "user", content: [{ type: "image_url", image_url: "https://x/y.png" }] }], DEF),
        (e) => e instanceof HttpError && e.status === 400,
    );
});

test("invalid conversations are rejected with 400", () => {
    for (const msgs of [
        [],
        "nope",
        [{ role: "assistant", content: "a" }],
        [{ role: "user", content: "u" }, { role: "assistant", content: "a" }],
        [{ role: "tool", content: "r" }, { role: "user", content: "u" }],
        [{ role: "assistant", content: null, tool_calls: [{}] }, { role: "user", content: "u" }],
        [{ role: "user", content: [{ type: "input_audio" }] }],
    ]) {
        assert.throws(() => mapMessages(msgs, DEF), (e) => e instanceof HttpError && e.status === 400, JSON.stringify(msgs));
    }
});

test("assertSupported rejects tools and malformed response_format, accepts empty tools", () => {
    assert.doesNotThrow(() => assertSupported({ messages: [], tools: [] }));
    assert.throws(() => assertSupported({ tools: [{ type: "function" }] }), HttpError);
    assert.throws(() => assertSupported({ response_format: { type: "json_schema", json_schema: {} } }), HttpError);
    assert.throws(() => assertSupported({ response_format: { type: "grammar" } }), HttpError);
    assert.throws(() => assertSupported([]), HttpError);
});

test("upstream error messages map to sensible statuses", () => {
    assert.equal(upstreamStatus("HTTP 429 Too Many Requests"), 429);
    assert.equal(upstreamStatus("Timeout after 180000ms waiting for session.idle"), 504);
    assert.equal(upstreamStatus("The requested model is not supported"), 400);
    assert.equal(upstreamStatus("Access denied by policy settings"), 502);
});

test("stream chunks end with usage and [DONE]", () => {
    const s = streamChunks("id1", 1, "m", "hello", { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
    const events = s.trim().split("\n\n").map((l) => l.replace(/^data: /, ""));
    assert.equal(events.at(-1), "[DONE]");
    assert.equal(JSON.parse(events[0]).choices[0].delta.content, "hello");
    assert.deepEqual(JSON.parse(events[1]).usage, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
});

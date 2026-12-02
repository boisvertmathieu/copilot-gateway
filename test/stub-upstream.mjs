// OpenAI-compatible stub used to verify what the Copilot runtime actually sends upstream.
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";

const LOG = process.env.STUB_LOG ?? "stub-requests.jsonl";
const PORT = Number(process.env.STUB_PORT ?? 9099);
const DELAY_MS = Number(process.env.STUB_DELAY_MS ?? 0);

createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    appendFileSync(LOG, JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }) + "\n");
    if (!req.url.endsWith("/chat/completions")) {
        res.writeHead(404).end("{}");
        return;
    }
    if (DELAY_MS) {
        const closed = await new Promise((r) => {
            const t = setTimeout(() => r(false), DELAY_MS);
            req.socket.once("close", () => (clearTimeout(t), r(true)));
        });
        if (closed) return void appendFileSync(LOG, JSON.stringify({ aborted: true, url: req.url }) + "\n");
    }
    const wantsJson = body.response_format?.type === "json_schema";
    const content = wantsJson ? JSON.stringify({ score: 0.9, reasoning: "stub reasoning" }) : "STUB-ANSWER";
    const usage = { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133 };
    const base = { id: "stub-1", created: Math.floor(Date.now() / 1000), model: body.model };
    if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
        res.end("data: [DONE]\n\n");
    } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage }));
    }
}).listen(PORT, () => console.log(`stub upstream on :${PORT}`));

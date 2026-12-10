import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { installAnthropicReasoningSseHttpHook } from "@ccr/core/gateway/core-runtime/anthropic-sse-http-hook";

function frame(type, fields = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}

function block(index, content_block) {
  return frame("content_block_start", { index, content_block }) + frame("content_block_stop", { index });
}

const start = frame("message_start", { message: { content: [] } });
const stop = frame("message_stop");
const text = { type: "text", text: "Hello" };
const reasoning = { type: "redacted_thinking", data: "ccr-openai-responses-reasoning-v1:AAECAw==" };
const prefix = start + block(0, text);
const suffix = block(1, reasoning) + stop;
const body = prefix + suffix;
const reorderedBody = start + block(0, reasoning) + block(1, text) + stop;

async function request(t, respond, { method = "POST", path = "/v1/messages" } = {}) {
  const cleanup = installAnthropicReasoningSseHttpHook(http);
  t.after(cleanup);
  const server = http.createServer((_req, res) => respond(res));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const client = http.request({
    hostname: "127.0.0.1",
    port: server.address().port,
    method,
    path,
    agent: false,
    signal: AbortSignal.timeout(5000)
  });
  const received = once(client, "response");
  client.end();
  const [response] = await received;
  const chunks = [];
  for await (const chunk of response) {
    chunks.push(chunk);
  }
  return { body: Buffer.concat(chunks).toString("utf8"), headers: response.headers, statusCode: response.statusCode };
}

test("reorders a cross-provider SSE response with explicit headers and a query string", async (t) => {
  const response = await request(t, (res) => {
    res.setHeader("content-length", Buffer.byteLength(body));
    res.setHeader("x-gateway-target-provider", "anthropic");
    res.writeHead(200, {
      "Content-Type": "Text/Event-Stream; charset=utf-8",
      "X-Gateway-Target-Provider": "openai",
      "Content-Length": Buffer.byteLength(body)
    });
    res.write(prefix);
    res.end(suffix);
  }, { path: "/v1/messages?beta=true" });

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["x-gateway-target-provider"], "openai");
  assert.equal(response.headers["content-length"], undefined);
  assert.equal(response.body, reorderedBody);
});

test("handles raw writeHead headers and write/end overloads for a successful SSE response", async (t) => {
  const callbacks = [];
  const response = await request(t, (res) => {
    const headers = [
      "Content-Type", "text/event-stream",
      "X-Gateway-Target-Provider", "gemini",
      "Content-Length", Buffer.byteLength(body)
    ];
    res.writeHead(201, "Created", headers);
    assert.equal(headers.length, 6);
    res.write(start, (error) => callbacks.push(error ?? "start"));
    res.write(block(0, text), "utf8", (error) => callbacks.push(error ?? "text"));
    assert.equal(res.end(suffix, "utf8", () => callbacks.push(res.writableFinished)), res);
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.headers["content-length"], undefined);
  assert.equal(response.body, reorderedBody);
  assert.deepEqual(callbacks, ["start", "text", true]);
});

test("handles implicit headers on write and an end callback without a chunk", async (t) => {
  let finished;
  const response = await request(t, (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.setHeader("x-gateway-target-provider", "openai");
    res.setHeader("content-length", Buffer.byteLength(body));
    res.write(Buffer.from(body));
    res.end(() => { finished = res.writableFinished; });
  });

  assert.equal(response.headers["content-length"], undefined);
  assert.equal(response.body, reorderedBody);
  assert.equal(finished, true);
});

test("handles implicit headers and a chunk callback on the first end call", async (t) => {
  let finished;
  const response = await request(t, (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.setHeader("x-gateway-target-provider", "openai");
    res.setHeader("content-length", Buffer.byteLength(body));
    res.end(body, () => { finished = res.writableFinished; });
  });

  assert.equal(response.headers["content-length"], undefined);
  assert.equal(response.body, reorderedBody);
  assert.equal(finished, true);
});

for (const options of [
  { name: "native Anthropic", provider: "anthropic" },
  { name: "missing provider", provider: undefined },
  { name: "empty provider", provider: "" },
  { name: "error", statusCode: 502 },
  { name: "JSON", contentType: "application/json", payload: '{"ok":true}' },
  { name: "responses route", path: "/v1/responses" },
  { name: "GET messages", method: "GET" }
]) {
  test(`passes through the response for ${options.name}`, async (t) => {
    const statusCode = options.statusCode ?? 200;
    const contentType = options.contentType ?? "text/event-stream";
    const payload = options.payload ?? body;
    const provider = Object.hasOwn(options, "provider") ? options.provider : "openai";
    const length = Buffer.byteLength(payload);
    const response = await request(t, (res) => {
      res.statusCode = statusCode;
      res.setHeader("content-type", contentType);
      res.setHeader("content-length", length);
      if (provider !== undefined) {
        res.setHeader("x-gateway-target-provider", provider);
      }
      res.end(payload);
    }, options);

    assert.equal(response.statusCode, statusCode);
    assert.equal(response.headers["content-type"], contentType);
    assert.equal(response.headers["content-length"], String(length));
    assert.equal(response.body, payload);
  });
}

test("installs once and restores the original emit on cleanup", () => {
  const original = http.Server.prototype.emit;
  const cleanup = installAnthropicReasoningSseHttpHook();
  try {
    const wrapped = http.Server.prototype.emit;
    assert.notEqual(wrapped, original);
    const duplicateCleanup = installAnthropicReasoningSseHttpHook(http);
    assert.equal(http.Server.prototype.emit, wrapped);
    duplicateCleanup();
    assert.equal(http.Server.prototype.emit, wrapped);
  } finally {
    cleanup();
  }
  assert.equal(http.Server.prototype.emit, original);
});

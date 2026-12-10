import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { finished } from "node:stream/promises";
import test from "node:test";
import {
  reorderAnthropicReasoningSseStream,
  shouldReorderAnthropicReasoningSseStream
} from "@ccr/core/gateway/features/anthropic-reasoning-response.ts";

const messageStart = frame("message_start", { message: { content: [] } });
const messageDelta = frame("message_delta", { delta: { stop_reason: "end_turn" } });
const messageStop = frame("message_stop");
const redactedData = "ccr-openai-responses-reasoning-v1:AAECAw==";
const textDelta = { type: "text_delta", text: "안녕하세요 🌱" };

function frame(type, fields = {}, newline = "\n") {
  return `event: ${type}${newline}data: ${JSON.stringify({ type, ...fields })}${newline}${newline}`;
}

function block(index, content_block, deltas = [], newline = "\n") {
  return [
    frame("content_block_start", { index, content_block }, newline),
    ...deltas.map((delta) => frame("content_block_delta", { index, delta }, newline)),
    frame("content_block_stop", { index }, newline)
  ].join("");
}

function textBlock(index) {
  return block(index, { type: "text", text: "" }, [textDelta]);
}

function redactedBlock(index) {
  return block(index, { type: "redacted_thinking", data: redactedData }, [], "\r\n");
}

async function reorder(chunks, options) {
  const output = [];
  for await (const chunk of reorderAnthropicReasoningSseStream(Readable.from(chunks), options)) {
    output.push(chunk);
  }
  return Buffer.concat(output).toString("utf8");
}

test("moves late redacted thinking before text and preserves the SSE frames", async () => {
  const withEventSpacing = (index) => redactedBlock(index).replaceAll("event: ", "event:  ");
  const input = messageStart + textBlock(0) + withEventSpacing(1) + messageDelta + messageStop;
  const bytes = Buffer.from(input);
  const chunks = Array.from(bytes, (_byte, index) => bytes.subarray(index, index + 1));

  assert.equal(await reorder(chunks), messageStart + withEventSpacing(0) + textBlock(1) + messageDelta + messageStop);
});

test("keeps text and tool use in their original relative order after reasoning", async () => {
  const toolUse = block(2, { type: "tool_use", id: "tool_1", name: "lookup", input: {} }, [
    { type: "input_json_delta", partial_json: '{"query":"weather"}' }
  ]);
  const input = [messageStart, textBlock(0), redactedBlock(1), toolUse, messageDelta, messageStop];

  assert.equal(await reorder(input), messageStart + redactedBlock(0) + textBlock(1) + toolUse + messageDelta + messageStop);
});

test("passes already ordered thinking and text-only streams through unchanged", async () => {
  const thinking = block(0, { type: "thinking", thinking: "" }, [
    { type: "thinking_delta", thinking: "Working" },
    { type: "signature_delta", signature: "a-signature" }
  ]);
  for (const content of [thinking + textBlock(1), textBlock(0)]) {
    const input = messageStart + content + messageDelta + messageStop;
    assert.equal(await reorder([input]), input);
  }
});

test("forwards message start, empty frames, comments and pings while content is buffered", async () => {
  const source = new PassThrough();
  const output = reorderAnthropicReasoningSseStream(source);
  const done = finished(output);
  let received = "";
  output.on("data", (chunk) => { received += chunk.toString("utf8"); });
  const keepalives = "\n\n: keepalive\r\n\r\n" + frame("ping");
  source.write(messageStart + textBlock(0) + keepalives);
  const beforeTerminal = received;
  source.end(redactedBlock(1) + messageStop);
  await done;

  assert.equal(beforeTerminal, messageStart + keepalives);
  assert.equal(received, messageStart + keepalives + redactedBlock(0) + textBlock(1) + messageStop);
});

test("reorders buffered frames at EOF or before an SSE error", async () => {
  const input = messageStart + textBlock(0) + redactedBlock(1);
  const ordered = messageStart + redactedBlock(0) + textBlock(1);
  assert.equal(await reorder([input]), ordered);
  assert.equal(await reorder([input.slice(0, -4)]), ordered);

  const error = frame("error", { error: { type: "api_error", message: "interrupted" } });
  assert.equal(await reorder([input + error]), ordered + error);
});

test("switches to passthrough when complete or partial frames exceed the byte limit", async () => {
  const text = textBlock(0);
  const redacted = redactedBlock(1);
  const input = messageStart + text + redacted + messageDelta + messageStop;
  const contentBytes = Buffer.byteLength(text + redacted);

  assert.equal(await reorder([input], { maxBufferedBytes: contentBytes - 1 }), input);
  assert.equal(
    await reorder([input], { maxBufferedBytes: contentBytes }),
    messageStart + redactedBlock(0) + textBlock(1) + messageDelta + messageStop
  );

  const source = new PassThrough();
  const output = reorderAnthropicReasoningSseStream(source, { maxBufferedBytes: Buffer.byteLength(text) + 20 });
  const done = finished(output);
  let received = "";
  output.on("data", (chunk) => { received += chunk.toString("utf8"); });
  const split = messageStart.length + text.length + 21;
  source.write(input.slice(0, split));
  const beforeTerminal = received;
  source.end(input.slice(split));
  await done;

  assert.equal(beforeTerminal, input.slice(0, split));
  assert.equal(received, input);
});

test("activates only for Anthropic SSE from a known non-Anthropic provider protocol", () => {
  const input = {
    contentType: "Text/Event-Stream; charset=utf-8",
    providerProtocol: "openai_responses",
    responseProtocol: "anthropic_messages"
  };
  assert.equal(shouldReorderAnthropicReasoningSseStream(input), true);
  assert.equal(shouldReorderAnthropicReasoningSseStream({ ...input, providerProtocol: "anthropic_messages" }), false);
  assert.equal(shouldReorderAnthropicReasoningSseStream({ ...input, providerProtocol: undefined }), false);
  assert.equal(shouldReorderAnthropicReasoningSseStream({ ...input, contentType: "application/json" }), false);
  assert.equal(shouldReorderAnthropicReasoningSseStream({ ...input, responseProtocol: "openai_responses" }), false);
});

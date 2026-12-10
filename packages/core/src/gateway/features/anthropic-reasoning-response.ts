import { type Readable, Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { GatewayProviderProtocol } from "@ccr/core/contracts/app";
import { parseSseEventBlock } from "@ccr/core/gateway/features/hosted-web-search/sse";
import { isRecord, stringValue } from "@ccr/core/gateway/internal/value";

export type AnthropicReasoningResponseTransform = {
  changed: boolean;
  value: unknown;
};

/**
 * OpenAI-compatible reasoning providers can expose a streamed reasoning_details
 * entry for every token fragment. When the core gateway buffers that stream for
 * a non-streaming Anthropic client, each detail is formatted as its own thinking
 * block. Coalesce adjacent unsigned blocks back into the single logical block
 * that the streaming relay emits.
 *
 * Signed blocks remain separate because changing their text would invalidate the
 * provider signature.
 */
export function coalesceAnthropicReasoningResponse(
  value: unknown
): AnthropicReasoningResponseTransform {
  if (!isRecord(value) || value.type !== "message" || !Array.isArray(value.content)) {
    return { changed: false, value };
  }

  const content: unknown[] = [];
  let changed = false;
  for (const block of value.content) {
    const previous = content.at(-1);
    if (isUnsignedThinkingBlock(previous) && isUnsignedThinkingBlock(block)) {
      content[content.length - 1] = {
        ...previous,
        thinking: `${previous.thinking}${block.thinking}`
      };
      changed = true;
      continue;
    }
    content.push(block);
  }

  return changed
    ? { changed: true, value: { ...value, content } }
    : { changed: false, value };
}

function isUnsignedThinkingBlock(
  value: unknown
): value is Record<string, unknown> & { thinking: string } {
  return (
    isRecord(value) &&
    value.type === "thinking" &&
    typeof value.thinking === "string" &&
    !stringValue(value.signature)
  );
}

export function shouldReorderAnthropicReasoningSseStream(input: {
  contentType: string | undefined;
  providerProtocol: GatewayProviderProtocol | undefined;
  responseProtocol: GatewayProviderProtocol | undefined;
}): boolean {
  return input.responseProtocol === "anthropic_messages" &&
    input.providerProtocol !== undefined &&
    input.providerProtocol !== "anthropic_messages" &&
    Boolean(input.contentType?.toLowerCase().includes("text/event-stream"));
}

type ContentFrame = {
  raw: string;
  delimiter: string;
  payload: Record<string, unknown>;
};

type ContentBlock = {
  originalIndex: number;
  blockType?: string;
  frames: ContentFrame[];
};

export function reorderAnthropicReasoningSseStream(
  input: Readable,
  options?: { maxBufferedBytes?: number }
): Readable {
  const maxBufferedBytes = options?.maxBufferedBytes ?? 16 * 1024 * 1024;
  const decoder = new StringDecoder("utf8");
  const delimiters = /\r?\n\r?\n/g;
  const blocks = new Map<number, ContentBlock>();
  const receivedFrames: ContentFrame[] = [];
  let bufferedBytes = 0;
  let pending = "";
  let pendingBytes = 0;
  let passthrough = false;

  function releaseContent(stream: Transform, reorder: boolean): void {
    const orderedBlocks = [...blocks.values()];
    const firstOther = orderedBlocks.findIndex((block) => !isReasoningBlock(block));
    const needsReorder = reorder && firstOther >= 0 &&
      orderedBlocks.slice(firstOther + 1).some(isReasoningBlock);

    if (needsReorder) {
      const reorderedBlocks = [
        ...orderedBlocks.filter(isReasoningBlock),
        ...orderedBlocks.filter((block) => !isReasoningBlock(block))
      ];
      const lastReorderedFrame = reorderedBlocks.at(-1)?.frames.at(-1);
      reorderedBlocks.forEach((block, index) => {
        for (const frame of block.frames) {
          // A final frame without a separator can move earlier at EOF.
          let delimiter = frame.delimiter;
          if (!delimiter && frame !== lastReorderedFrame) {
            const newline = frame.raw.includes("\r\n") ? "\r\n" : "\n";
            delimiter = frame.raw.endsWith(newline) ? newline : newline + newline;
          }
          const raw = block.originalIndex === index ? frame.raw : replaceSseIndex(frame, index);
          stream.push(raw + delimiter);
        }
      });
    } else {
      for (const frame of receivedFrames) {
        stream.push(frame.raw + frame.delimiter);
      }
    }
    blocks.clear();
    receivedFrames.length = 0;
    bufferedBytes = 0;
  }

  function acceptFrame(stream: Transform, raw: string, delimiter: string, bytes: number): void {
    const { data, event } = parseSseEventBlock(raw);
    const payload = isRecord(data) ? data : undefined;
    const type = event ?? payload?.type;
    const index = payload?.index;
    if (payload && typeof index === "number" && Number.isInteger(index) && index >= 0 &&
      (type === "content_block_start" || type === "content_block_delta" || type === "content_block_stop")) {
      bufferedBytes += bytes;
      if (bufferedBytes > maxBufferedBytes) {
        releaseContent(stream, false);
        passthrough = true;
        stream.push(raw + delimiter);
        return;
      }

      let block = blocks.get(index);
      if (!block) {
        block = { originalIndex: index, frames: [] };
        blocks.set(index, block);
      }
      if (type === "content_block_start" && isRecord(payload.content_block)) {
        block.blockType = stringValue(payload.content_block.type);
      }
      const frame = { raw, delimiter, payload };
      block.frames.push(frame);
      receivedFrames.push(frame);
      return;
    }

    if (type === "message_delta" || type === "message_stop" || type === "error" || !delimiter) {
      releaseContent(stream, true);
    }
    stream.push(raw + delimiter);
  }

  function drain(stream: Transform, text: string, flush = false): void {
    if (passthrough) {
      stream.push(text);
      return;
    }

    // Only a delimiter that starts near the previous chunk boundary can be new.
    delimiters.lastIndex = Math.max(0, pending.length - 3);
    pending += text;
    pendingBytes += Buffer.byteLength(text);
    let cursor = 0;
    for (const match of pending.matchAll(delimiters)) {
      const delimiter = match[0];
      const raw = pending.slice(cursor, match.index);
      const bytes = Buffer.byteLength(raw) + delimiter.length;
      acceptFrame(stream, raw, delimiter, bytes);
      cursor = match.index + delimiter.length;
      pendingBytes -= bytes;
      if (passthrough) {
        break;
      }
    }
    pending = pending.slice(cursor);

    if (passthrough || bufferedBytes + pendingBytes > maxBufferedBytes) {
      releaseContent(stream, false);
      stream.push(pending);
      passthrough = true;
    } else if (flush) {
      if (pending) {
        acceptFrame(stream, pending, "", pendingBytes);
      }
      releaseContent(stream, true);
    } else {
      return;
    }
    pending = "";
    pendingBytes = 0;
  }

  return input.pipe(new Transform({
    transform(chunk, _encoding, callback) {
      drain(this, decoder.write(chunk));
      callback();
    },
    flush(callback) {
      drain(this, decoder.end(), true);
      callback();
    }
  }));
}

function isReasoningBlock(block: ContentBlock): boolean {
  return block.blockType === "thinking" || block.blockType === "redacted_thinking";
}

function replaceSseIndex(frame: ContentFrame, index: number): string {
  let replaced = false;
  return frame.raw.replace(/(^|\r?\n)(data: ?)[^\r\n]*/g, (_line, lineBreak, prefix) => {
    if (replaced) {
      return "";
    }
    replaced = true;
    return `${lineBreak}${prefix}${JSON.stringify({ ...frame.payload, index })}`;
  });
}

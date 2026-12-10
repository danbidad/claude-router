import http, { type IncomingMessage, type OutgoingHttpHeader, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { reorderAnthropicReasoningSseStream } from "@ccr/core/gateway/features/anthropic-reasoning-response";

const installed = Symbol.for("ccr.anthropic-reasoning-sse-http-hook");

type ResponseHeaders = OutgoingHttpHeaders | OutgoingHttpHeader[];
type WriteHeadArgs = [statusCode: number, reasonOrHeaders?: string | ResponseHeaders, headers?: ResponseHeaders];
type ResponseCallback = (error?: Error | null) => void;
type WriteArgs = [chunk: string | Uint8Array, encoding?: BufferEncoding | ResponseCallback, callback?: ResponseCallback];
type EndArgs = [chunk?: string | Uint8Array | ResponseCallback, encoding?: BufferEncoding | ResponseCallback, callback?: ResponseCallback];

export function installAnthropicReasoningSseHttpHook(httpModule = http): () => void {
  const prototype: typeof http.Server.prototype & { [installed]?: true } = httpModule.Server.prototype;
  if (prototype[installed]) {
    return () => {};
  }

  const origEmit = prototype.emit;
  const emit: typeof origEmit = function (this: typeof prototype, event: string | symbol, ...args: unknown[]) {
    if (event === "request") {
      const [req, res] = args as [IncomingMessage, ServerResponse];
      if (req.method?.toUpperCase() === "POST" && req.url?.split("?", 1)[0] === "/v1/messages") {
        hookResponse(res);
      }
    }
    return Reflect.apply(origEmit, this, [event, ...args]);
  };

  prototype.emit = emit;
  prototype[installed] = true;
  return () => {
    if (prototype.emit === emit) {
      prototype.emit = origEmit;
      delete prototype[installed];
    }
  };
}

function hookResponse(res: ServerResponse): void {
  const origWriteHead = res.writeHead.bind(res);
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  let checked = false;
  let input: PassThrough | undefined;

  function activate(statusCode: number, headers?: ResponseHeaders): boolean {
    if (checked) {
      return false;
    }
    checked = true;
    if (statusCode < 200 || statusCode > 299) {
      return false;
    }

    const contentType = headerValue(res, headers, "content-type");
    const provider = headerValue(res, headers, "x-gateway-target-provider").trim();
    if (!contentType.includes("text/event-stream") || !provider || provider === "anthropic") {
      return false;
    }

    res.removeHeader("content-length");
    const stream = new PassThrough();
    input = stream;
    const output = reorderAnthropicReasoningSseStream(stream);
    const resumeOutput = () => output.resume();

    output.on("data", (chunk) => {
      if (!origWrite(chunk)) {
        output.pause();
      }
    });
    output.on("end", () => origEnd());
    output.on("error", (error) => res.destroy(error));
    stream.on("error", (error) => res.destroy(error));
    res.on("drain", resumeOutput);
    stream.on("drain", () => {
      if (!res.writableNeedDrain) {
        res.emit("drain");
      }
    });
    res.once("close", () => {
      res.off("drain", resumeOutput);
      stream.destroy();
      output.destroy();
    });
    return true;
  }

  function streamForBody(): PassThrough | undefined {
    if (activate(res.statusCode)) {
      origWriteHead(res.statusCode);
    }
    return input;
  }

  res.writeHead = (...args: WriteHeadArgs) => {
    const headers = typeof args[1] === "string" ? args[2] : args[2] ?? args[1];
    if (activate(args[0], headers) && headers) {
      args[headers === args[2] ? 2 : 1] = withoutContentLength(headers);
    }
    return Reflect.apply(origWriteHead, undefined, args);
  };

  res.write = (...args: WriteArgs) => {
    const stream = streamForBody();
    return stream ? Reflect.apply(stream.write, stream, args) : Reflect.apply(origWrite, undefined, args);
  };

  res.end = (...args: EndArgs) => {
    const stream = streamForBody();
    if (!stream) {
      return Reflect.apply(origEnd, undefined, args);
    }

    const [chunk, encoding, callback] = args;
    const onFinish = typeof chunk === "function" ? chunk : typeof encoding === "function" ? encoding : callback;
    if (onFinish) {
      res.once("finish", onFinish);
    }
    if (typeof chunk === "function" || chunk == null) {
      stream.end();
    } else if (typeof encoding === "string") {
      stream.end(chunk, encoding);
    } else {
      stream.end(chunk);
    }
    return res;
  };
}

function headerValue(res: ServerResponse, headers: ResponseHeaders | undefined, name: string): string {
  let value = res.getHeader(name);
  if (Array.isArray(headers)) {
    for (let index = 0; index < headers.length; index += 2) {
      const key = headers[index];
      if (typeof key === "string" && key.toLowerCase() === name) {
        value = headers[index + 1];
      }
    }
  } else if (headers) {
    for (const [key, header] of Object.entries(headers)) {
      if (key.toLowerCase() === name) {
        value = header;
      }
    }
  }
  return String(value ?? "").toLowerCase();
}

function withoutContentLength(headers: ResponseHeaders): ResponseHeaders {
  if (Array.isArray(headers)) {
    return headers.filter((_value, index) => String(headers[index - index % 2]).toLowerCase() !== "content-length");
  }
  return Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== "content-length"));
}

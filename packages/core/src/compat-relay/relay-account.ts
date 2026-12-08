import {accountResetAt, classifyAccountFailure, handleAccountFailure, streamedAccountErrorStatus} from './account-attempt';
import {accountAffinity, type AccountRouter} from './account-router';
import {takeAgySseFrames} from './agy-compat';
import {readWithIdleTimeout} from './stream-idle-timeout';
import {headerQuotas} from './usage-quota';
import type {CompatFetch, CompatProvider, CompatQuotaObservation, RegisteredCompatAccount} from './types';

export class RelayAccountFailure extends Error {
  constructor(readonly status: number, readonly headers = new Headers(), readonly quotas: CompatQuotaObservation[] = [],
    readonly errorDetail?: string) {
    super('CLI account request failed');
  }
}

export function relaySessionId(request: Request, provider: CompatProvider): string | undefined {
  const header = provider === 'agy' ? 'x-agy-conversation-id' : 'session-id';
  return request.headers.get('x-session-id')?.trim() || request.headers.get(header)?.trim() || undefined;
}

export interface RelayAttempt {
  account: RegisteredCompatAccount;
  upstreamSessionId?: string;
  fetch: CompatFetch;
  load<T>(loader: () => Promise<T>): Promise<T>;
  observeResult(success: boolean): void;
}

export async function withRelayAccount(
  router: AccountRouter, fetcher: CompatFetch, provider: CompatProvider, request: Request, stream: boolean,
  failureResponse: (status: number) => Response, run: (attempt?: RelayAttempt) => Promise<Response>,
  sessionId = relaySessionId(request, provider), signal = request.signal,
): Promise<Response> {
  let limit: number;
  try { limit = Math.min(3, router.registry.list(provider).filter(account => account.cliEnabled).length); }
  catch { return failureResponse(503); }

  const affinity = accountAffinity({sessionId, userId: request.headers.get('x-user-id') ?? undefined});
  const excluded = new Set<string>();
  let lastStatus = 503;
  for (let number = 0; number < Math.max(1, limit); number++) {
    const pinnedAccountName = number === 0 ? request.headers.get('x-ai-account')?.trim() ||
      (provider === 'codex' ? request.headers.get('x-codex-account')?.trim() : undefined) : undefined;
    let lease;
    try { lease = await router.acquire(provider, {affinity, excluded, pinnedAccountName, signal}); }
    catch { return failureResponse(signal.aborted ? 499 : lastStatus); }
    if (!lease) return excluded.size ? failureResponse(lastStatus) : run();

    const account = lease.account;
    let handedOff = false;
    let succeeded = false;
    try {
      const response = await run({
        account, upstreamSessionId: lease.upstreamSessionId,
        observeResult: success => { succeeded = success; },
        async load(loader) {
          try { return await loader(); }
          catch { throw new RelayAccountFailure(503); }
        },
        async fetch(input, init) {
          const result = await fetchAccountResponse(fetcher, input, init);
          const quotas = provider === 'codex' ? headerQuotas(provider, result.headers, new Date().toISOString()) : [];
          if ([401, 403, 429].includes(result.status)) {
            let detail: string | undefined;
            if (result.status === 429 && router.investigator) {
              void router.markInvestigating(provider, account.name);
              detail = await readRateLimitDetail(result, signal);
            } else {
              void result.body?.cancel().catch(() => {});
            }
            throw new RelayAccountFailure(result.status, result.headers, quotas, detail);
          }
          classifyAccountFailure(router, account, {quotas});
          return result.ok ? probeSse(result, stream || provider === 'agy', signal, quotas) : result;
        },
      });
      if (!response.ok || !response.body) {
        if (response.ok && succeeded && !signal.aborted) await lease.recordSuccess().catch(() => {});
        return response;
      }
      const wrapped = holdRelayLease(response, signal, lease, () => succeeded);
      handedOff = true;
      return wrapped;
    } catch (error) {
      if (!(error instanceof RelayAccountFailure)) throw error;
      if (signal.aborted) return failureResponse(499);
      lastStatus = error.status;
      handleAccountFailure(router, account, {status: error.status, authFailed: error.status === 503,
        headers: error.headers, quotas: error.quotas, resetAt: accountResetAt(error.headers), errorDetail: error.errorDetail});
      excluded.add(account.name);
    } finally {
      if (!handedOff) lease.release();
    }
  }
  return failureResponse(lastStatus);
}

async function readRateLimitDetail(response: Response, signal: AbortSignal): Promise<string | undefined> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(1_000)]);
  const bytes = new Uint8Array(4096);
  let size = 0;
  try {
    while (size < bytes.length) {
      const part = await readWithIdleTimeout(reader, deadline);
      if (part.done) break;
      const chunk = part.value.subarray(0, bytes.length - size);
      bytes.set(chunk, size);
      size += chunk.length;
    }
  } catch {
    // Keep evidence gathered before the deadline.
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return new TextDecoder().decode(bytes.subarray(0, size));
}

export async function fetchAccountResponse(fetcher: CompatFetch, input: string | URL | Request, init?: RequestInit) {
  let response: Response
  try { response = await fetcher(input, {...init, redirect: 'error'}) }
  catch { throw new Error('CLI upstream request failed') }
  const token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!token) return response

  const headers = new Headers(response.headers)
  for (const name of ['authorization', 'proxy-authorization', 'set-cookie', 'content-length']) headers.delete(name)
  for (const [name, value] of headers) {
    if (value.includes(token)) headers.set(name, value.replaceAll(token, '[REDACTED]'))
  }
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let suffix = ''
  const take = (text: string, flush = false) => {
    const input = suffix + text
    const lastMatch = input.lastIndexOf(token)
    const rest = input.slice(lastMatch < 0 ? 0 : lastMatch + token.length)
    let keep = flush ? 0 : Math.min(token.length - 1, rest.length)
    while (keep > 0 && !token.startsWith(rest.slice(-keep))) keep--
    suffix = keep ? input.slice(-keep) : ''
    return (keep ? input.slice(0, -keep) : input).replaceAll(token, '[REDACTED]')
  }
  const body = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = take(decoder.decode(chunk, {stream: true}))
      if (text) controller.enqueue(encoder.encode(text))
    },
    flush(controller) {
      const text = take(decoder.decode(), true)
      if (text) controller.enqueue(encoder.encode(text))
    },
  })) ?? null
  return new Response(body, {status: response.status, statusText: response.statusText, headers})
}


const probeLimit = 64 * 1024;

export async function probeSse(
  response: Response, expectStream: boolean, signal: AbortSignal, quotas: CompatQuotaObservation[] = [],
): Promise<Response> {
  if (!response.body || !(expectStream || response.headers.get('content-type')?.includes('text/event-stream'))) return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let buffer = '';
  let remaining = probeLimit;
  let done = false;
  const hasOutput = (event: Record<string, unknown>) => {
    const type = String(event.type ?? '');
    const wrapped = event.response as {candidates?: {finishReason?: string; content?: {parts?: unknown[]}}[]} | undefined;
    const candidates = wrapped?.candidates ?? event.candidates;
    return /delta|completed|finish|tool-call/i.test(type) ||
      (Array.isArray(candidates) && candidates.some(candidate => candidate?.finishReason || candidate?.content?.parts?.length));
  };
  try {
    let output = false;
    while (remaining > 0 && !done && !output) {
      const part = await readWithIdleTimeout(reader, signal);
      if (part.done) {
        done = true;
        buffer += decoder.decode() + '\n\n';
      } else {
        chunks.push(part.value);
        const inspected = part.value.subarray(0, remaining);
        remaining -= inspected.byteLength;
        buffer += decoder.decode(inspected, {stream: true});
      }
      const frames = takeAgySseFrames(buffer);
      const terminal = /(?:^|\n)data:\s*\[DONE\]\s*\r?\n\r?\n/.test(buffer);
      buffer = frames.buffer;
      for (const event of frames.values) {
        const status = streamedAccountErrorStatus(event);
        if (status) throw new RelayAccountFailure(status, response.headers, quotas,
          status === 429 ? JSON.stringify(event).slice(0, 4096) : undefined);
        if (hasOutput(event)) { output = true; break; }
      }
      output ||= terminal;
    }
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (offset < chunks.length) { controller.enqueue(chunks[offset++]); return; }
          chunks.length = 0;
          offset = 0;
          const part = done ? {done: true as const} : await readWithIdleTimeout(reader, signal);
          if (part.done) { reader.releaseLock(); controller.close(); }
          else controller.enqueue(part.value);
        } catch (error) {
          void reader.cancel(error).catch(() => {});
          reader.releaseLock();
          controller.error(error);
        }
      },
      cancel(reason) {
        const cancelling = reader.cancel(reason);
        reader.releaseLock();
        return cancelling;
      },
    }, {highWaterMark: 0});
    return new Response(body, {status: response.status, statusText: response.statusText, headers: response.headers});
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    reader.releaseLock();
    throw error;
  }
}

export function holdRelayLease(response: Response, signal: AbortSignal,
  lease: {release(): void; recordSuccess(): Promise<void>}, succeeded: () => boolean): Response {
  if (!response.body) {
    lease.release();
    return response;
  }
  const reader = response.body.getReader();
  let finished = false;
  let streamController: ReadableStreamDefaultController<Uint8Array>;
  const finish = async (success: boolean, reason?: unknown) => {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', abort);
    try {
      if (success && succeeded()) await lease.recordSuccess().catch(() => {});
      if (!success) void reader.cancel(reason).catch(() => {});
    } finally {
      reader.releaseLock();
      lease.release();
    }
  };
  const abort = () => {
    if (finished) return;
    streamController.error(signal.reason);
    void finish(false, signal.reason);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) { streamController = controller; },
    async pull(controller) {
      try {
        const part = await reader.read();
        if (finished) return;
        if (part.done) { await finish(true); controller.close(); }
        else controller.enqueue(part.value);
      } catch (error) {
        if (finished) return;
        await finish(false, error);
        controller.error(error);
      }
    },
    cancel: reason => finish(false, reason),
  }, {highWaterMark: 0});
  signal.addEventListener('abort', abort, {once: true});
  if (signal.aborted) abort();
  return new Response(body, {status: response.status, statusText: response.statusText, headers: response.headers});
}


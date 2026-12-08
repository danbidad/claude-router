export const STREAM_IDLE_TIMEOUT_MS = 120_000;

/** A fresh deadline begins for each upstream read, including heartbeat bytes. */
export async function readWithIdleTimeout<T>(
  reader: Pick<ReadableStreamDefaultReader<T>, 'read' | 'cancel'>,
  signal?: AbortSignal,
  idleMs = STREAM_IDLE_TIMEOUT_MS,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<T>['read']>>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let stopped = false;
  try {
    signal?.throwIfAborted();
    return await Promise.race([
      (async () => {
        while (true) {
          const next = await reader.read();
          if (stopped || next.done || !(next.value instanceof Uint8Array) || next.value.byteLength > 0) return next;
        }
      })(),
      new Promise<never>((_, reject) => {
        const stop = (error: unknown) => {
          stopped = true;
          reject(error);
          void reader.cancel(error).catch(() => {});
        };
        abort = () => stop(signal?.reason);
        signal?.addEventListener('abort', abort, {once: true});
        timer = setTimeout(() => stop(new Error('Upstream stream idle timeout')), idleMs);
      }),
    ]);
  } finally {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}



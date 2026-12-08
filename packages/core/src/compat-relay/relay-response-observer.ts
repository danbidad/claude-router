import {type AgyResponseMetadata, applyAgyResponseEvent, createAgyResponseMetadata, takeAgySseFrames} from './agy-compat'
import {readWithIdleTimeout, STREAM_IDLE_TIMEOUT_MS} from './stream-idle-timeout'
import type {CompatQuotaObservation} from './types'
type PublicQuota = Omit<CompatQuotaObservation, 'rawJson'>

export type JsonObject = Record<string, unknown>

export interface StreamCompletionMetadata {
  /** Normal SSE EOF only; JSON, cancellation, and read errors do not set this. */
  sseEof?: boolean
  completionObserved?: boolean
}

export interface ResponseMetadata extends StreamCompletionMetadata {
  responseId: string | null
  responseModel: string | null
  providerStatus: string | null
  stopReason: string | null
  stopSequence: string | null
  errorType: string | null
  errorMessage: string | null
  usages: JsonObject[]
  usagePolicy: UsagePolicy
  completionEvent: 'message_stop' | 'response.completed'
}

export function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null
}

export function stringValue(value: unknown) {
  return typeof value === 'string' ? value : null
}

export function numberValue(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function applyResponseEvent(metadata: ResponseMetadata, value: unknown) {
  const event = asObject(value)
  if (!event) return
  if (event.type === metadata.completionEvent) metadata.completionObserved = true

  const message = asObject(event.message)
  const delta = asObject(event.delta)
  const response = asObject(event.response)
  const error = asObject(event.error) ?? asObject(response?.error)
  const incompleteDetails = asObject(response?.incomplete_details)
  const usage = asObject(event.usage) ?? asObject(message?.usage) ??
    asObject(response?.usage)

  metadata.responseId = stringValue(event.id) ?? stringValue(message?.id) ??
    stringValue(response?.id) ?? metadata.responseId
  metadata.responseModel = stringValue(event.model) ??
    stringValue(message?.model) ?? stringValue(response?.model) ?? metadata.responseModel
  metadata.providerStatus = stringValue(event.status) ??
    stringValue(response?.status) ?? metadata.providerStatus
  metadata.stopReason = stringValue(event.stop_reason) ??
    stringValue(delta?.stop_reason) ?? stringValue(incompleteDetails?.reason) ??
    metadata.stopReason
  metadata.stopSequence = stringValue(event.stop_sequence) ??
    stringValue(delta?.stop_sequence) ?? metadata.stopSequence
  metadata.errorType = stringValue(error?.code) ?? stringValue(error?.type) ??
    metadata.errorType
  metadata.errorMessage = stringValue(error?.message) ?? metadata.errorMessage
  if (usage) metadata.usages = metadata.usagePolicy(metadata.usages, usage, event)
}

export type UsagePolicy = (previous: JsonObject[], usage: JsonObject, event: JsonObject) => JsonObject[]
export const mergeClaudeUsage: UsagePolicy = (previous, usage) => [{...previous.at(-1), ...Object.fromEntries(Object.entries(usage).filter(([, value]) => value != null))}]
export const completedCodexUsage: UsagePolicy = (previous, usage, event) => event.type === 'response.completed' || !event.type ? [usage] : previous

export function createResponseMetadata(usagePolicy: UsagePolicy = completedCodexUsage): ResponseMetadata {
  return {
    responseId: null,
    responseModel: null,
    providerStatus: null,
    stopReason: null,
    stopSequence: null,
    errorType: null,
    errorMessage: null,
    usages: [],
    usagePolicy,
    completionEvent: usagePolicy === mergeClaudeUsage ? 'message_stop' : 'response.completed',
    completionObserved: false,
  }
}

export function parseSseEvents(buffer: string, metadata: ResponseMetadata) {
  let boundary: number
  while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
    const eventText = buffer.slice(0, boundary)
    const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? '\n\n'
    buffer = buffer.slice(boundary + separator.length)
    const data = eventText.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (data && data !== '[DONE]') {
      try {
        applyResponseEvent(metadata, JSON.parse(data))
      } catch {
        // Ignore malformed upstream events while continuing to relay the stream.
      }
    }
  }
  return buffer
}

export function observeResponseBody(
  body: ReadableStream<Uint8Array>,
  isSse: boolean,
  requestSignal: AbortSignal,
  onComplete: (
    metadata: ResponseMetadata,
    responseBytes: number,
    timeToFirstTokenMs: number | null,
    aborted: boolean,
  ) => void | Promise<void>,
  startedAt: number,
  quota: PublicQuota[] | null = null,
  usagePolicy: UsagePolicy = completedCodexUsage,
) {
  const reader = body.getReader()
  let clientCancelled = false
  let readerReleased = false
  const release = () => {
    if (readerReleased) return
    readerReleased = true
    reader.releaseLock()
  }
  const decoder = new TextDecoder()
  const metadata = createResponseMetadata(usagePolicy)
  let responseBytes = 0
  let timeToFirstTokenMs: number | null = null
  let buffer = ''
  let completion: Promise<void> | undefined
  let quotaPending = isSse && quota !== null
  const quotaEvent = quota === null
    ? null
    : new TextEncoder().encode(`data: ${JSON.stringify({quota})}\n\n`)

  const complete = (aborted: boolean, sseEof = false): Promise<void> => completion ??= (async () => {
    buffer += decoder.decode()
    if (isSse) {
      parseSseEvents(`${buffer}\n\n`, metadata)
    } else if (buffer) {
      try {
        applyResponseEvent(metadata, JSON.parse(buffer))
      } catch {
        // HTTP status still records malformed or non-JSON upstream responses.
      }
    }
    metadata.sseEof = sseEof && isSse
    await onComplete(metadata, responseBytes, timeToFirstTokenMs, aborted)
  })()

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (completion) { controller.close(); return }
        const result = await readWithIdleTimeout(reader, requestSignal, STREAM_IDLE_TIMEOUT_MS)
        if (clientCancelled) return
        if (result.done) {
          release()
          await complete(requestSignal.aborted || clientCancelled, true)
          if (quotaPending && quotaEvent) {
            quotaPending = false
            controller.enqueue(quotaEvent)
            return
          }
          controller.close()
          return
        }

        if (timeToFirstTokenMs === null) {
          timeToFirstTokenMs = Math.round(performance.now() - startedAt)
        }
        responseBytes += result.value.byteLength
        buffer += decoder.decode(result.value, {stream: true})
        if (isSse) buffer = parseSseEvents(buffer, metadata)
        controller.enqueue(result.value)
      } catch (error) {
        if (clientCancelled) return
        void reader.cancel(error).catch(() => {})
        release()
        metadata.errorType = 'stream_read_error'
        metadata.errorMessage = error instanceof Error ? error.message : String(error)
        await complete(requestSignal.aborted || clientCancelled)
        controller.error(error)
      }
    },
    async cancel(reason) {
      clientCancelled = true
      if (!readerReleased) {
        void reader.cancel(reason).catch(() => {})
        release()
      }
      await complete(true)
    },
  })
}

export function observeAgyResponseBody(
  body: ReadableStream<Uint8Array>,
  requestSignal: AbortSignal,
  onComplete: (
    metadata: AgyResponseMetadata & StreamCompletionMetadata,
    responseBytes: number,
    timeToFirstTokenMs: number | null,
    aborted: boolean,
  ) => PublicQuota[] | null | Promise<PublicQuota[] | null>,
  startedAt: number,
) {
  const reader = body.getReader()
  let clientCancelled = false
  let readerReleased = false
  const release = () => {
    if (readerReleased) return
    readerReleased = true
    reader.releaseLock()
  }
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const metadata: AgyResponseMetadata & StreamCompletionMetadata = createAgyResponseMetadata()
  const pending: Uint8Array[] = []
  let buffer = ''
  let responseBytes = 0
  let timeToFirstTokenMs: number | null = null
  let completed = false

  const processBuffer = (flush = false) => {
    const parsed = takeAgySseFrames(flush ? `${buffer}\n\n` : buffer)
    buffer = parsed.buffer
    for (const event of parsed.values) {
      applyAgyResponseEvent(metadata, event)
      if (metadata.finishReason !== null) metadata.completionObserved = true
      const response = asObject(event.response)
      const error = asObject(event.error)
      if (response) pending.push(encoder.encode(`data: ${JSON.stringify(response)}\n\n`))
      else if (error) pending.push(encoder.encode(`data: ${JSON.stringify({error})}\n\n`))
    }
  }
  const complete = async (aborted: boolean, sseEof = false) => {
    if (completed) return
    completed = true
    buffer += decoder.decode()
    processBuffer(true)
    metadata.sseEof = sseEof
    const quota = await onComplete(metadata, responseBytes, timeToFirstTokenMs, aborted)
    if (quota) pending.push(encoder.encode(`data: ${JSON.stringify({quota})}\n\n`))
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!completed && pending.length === 0) {
        try {
          const result = await readWithIdleTimeout(reader, requestSignal, STREAM_IDLE_TIMEOUT_MS)
          if (clientCancelled) return
          if (result.done) {
            release()
            await complete(requestSignal.aborted || clientCancelled, true)
            break
          }
          if (timeToFirstTokenMs === null) {
            timeToFirstTokenMs = Math.round(performance.now() - startedAt)
          }
          responseBytes += result.value.byteLength
          buffer += decoder.decode(result.value, {stream: true})
          processBuffer()
        } catch (error) {
          if (clientCancelled) return
          void reader.cancel(error).catch(() => {})
          release()
          metadata.errorType = 'stream_read_error'
          metadata.errorMessage = error instanceof Error ? error.message : String(error)
          await complete(requestSignal.aborted || clientCancelled)
          controller.error(error)
          return
        }
      }
      const next = pending.shift()
      if (next) controller.enqueue(next)
      else if (completed) controller.close()
    },
    async cancel(reason) {
      clientCancelled = true
      if (!readerReleased) {
        void reader.cancel(reason).catch(() => {})
        release()
      }
      await complete(true)
    },
  })
}

export async function readRelayText(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (true) {
      const result = await readWithIdleTimeout(reader, signal, STREAM_IDLE_TIMEOUT_MS)
      if (result.done) return text + decoder.decode()
      text += decoder.decode(result.value, {stream: true})
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {})
    throw error
  } finally { reader.releaseLock() }
}


import {createInterface} from 'node:readline'
import {isolatedEnv, spawnCompatCli, stopCompatCli, withCliDeadline} from './cli-process'
import type {RegisteredCompatAccount, CompatQuotaObservation} from './types'
import {resetTimestamp} from './usage-quota'

const RATE_LIMITS_REQUEST_ID = 2
const REQUESTS = [
    {id: 1, method: 'initialize', params: {
        clientInfo: {name: 'ai-agent-server', title: 'AI Agent Server', version: '0.1.0'},
    }},
    {method: 'initialized'},
    {id: RATE_LIMITS_REQUEST_ID, method: 'account/rateLimits/read', params: null},
].map(message => JSON.stringify(message) + '\n').join('')

export type CodexRateLimitsRunner = (account: RegisteredCompatAccount, timeoutMs: number) => Promise<unknown>

export interface CodexQuotaOptions {
    timeoutMs?: number
    codexBinary?: string
    now?: () => number
    runRateLimits?: CodexRateLimitsRunner
}

let rateLimitsQueue = Promise.resolve()

function asObject(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : null
}

function codexResetTimestamp(value: unknown): string | null {
    // The CLI uses epoch seconds. Also accept milliseconds and ISO strings.
    if (typeof value !== 'number' || Math.abs(value) < 100_000_000_000) return resetTimestamp(value)
    const date = new Date(value)
    return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

export function parseCodexRateLimits(payload: unknown, observedAt: string): CompatQuotaObservation[] {
    const envelope = asObject(payload)
    const result = envelope && 'result' in envelope ? asObject(envelope.result) : envelope
    const snapshots = asObject(result?.rateLimitsByLimitId)
    const limits = asObject(snapshots?.codex) ?? asObject(result?.rateLimits)
    if (!limits) throw new Error('Codex quota response has no rateLimits')

    const rawJson = JSON.stringify(payload)
    const observations = ['primary', 'secondary'].flatMap(bucket => {
        if (limits[bucket] == null) return []
        const window = asObject(limits[bucket])
        const usedPercent = window?.usedPercent
        if (!window || typeof usedPercent !== 'number' || !Number.isInteger(usedPercent) ||
            usedPercent < 0 || usedPercent > 100) {
            throw new Error(`Codex quota response has invalid ${bucket} usedPercent`)
        }
        const minutes = window.windowDurationMins
        if (minutes != null && (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0)) {
            throw new Error(`Codex quota response has invalid ${bucket} windowDurationMins`)
        }
        return [{
            bucket,
            windowSeconds: minutes == null ? null : minutes * 60,
            usedFraction: usedPercent / 100,
            resetAt: codexResetTimestamp(window.resetsAt),
            observedAt,
            source: 'codex:app-server',
            rawJson,
        }]
    })
    if (!observations.length) throw new Error('Codex quota response has no usage windows')
    return observations
}

function rateLimitsResponse(line: string): Record<string, unknown> | null {
    let message: Record<string, unknown> | null
    try {
        message = asObject(JSON.parse(line))
    } catch {
        return null
    }
    if (message?.id !== RATE_LIMITS_REQUEST_ID) return null
    if ('error' in message) {
        const detail = asObject(message.error)?.message
        throw new Error(typeof detail === 'string'
            ? `Codex account/rateLimits/read failed: ${detail}` : 'Codex account/rateLimits/read failed')
    }
    return message
}

async function runCodexRateLimits(account: RegisteredCompatAccount, timeoutMs: number, binary?: string): Promise<unknown> {
    const env = isolatedEnv({CODEX_HOME: account.home}, ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY'])
    const {child, exited} = await spawnCompatCli('codex', ['app-server', '--stdio'],
        {env, stdio: ['pipe', 'pipe', 'ignore']}, binary)
    const input = child.stdin!
    const lines = createInterface({input: child.stdout!, crlfDelay: Infinity})
    try {
        return await withCliDeadline(timeoutMs, 'Codex app-server timed out after ' + timeoutMs + 'ms', async () => {
            const send = new Promise<void>((resolve, reject) => {
                input.on('error', reject)
                input.write(REQUESTS, error => error ? reject(error) : resolve())
            })
            const receive = async () => {
                for await (const line of lines) {
                    const response = rateLimitsResponse(line)
                    if (response) return response
                }
                throw new Error('Codex app-server closed stdout before returning rate limits')
            }
            const [, response] = await Promise.all([send, receive()])
            return response
        })
    } finally {
        lines.close()
        input.destroy()
        await stopCompatCli(child, exited)
    }
}

export async function fetchCodexQuota(
    account: RegisteredCompatAccount,
    options: CodexQuotaOptions = {},
): Promise<CompatQuotaObservation[]> {
    const timeoutMs = options.timeoutMs ?? 10_000
    const run = options.runRateLimits ?? ((account, timeoutMs) =>
        runCodexRateLimits(account, timeoutMs, options.codexBinary))
    // Queue even injected runners so callers can exercise the production serialization.
    const request = rateLimitsQueue.then(() => run(account, timeoutMs))
    rateLimitsQueue = request.then(() => undefined, () => undefined)
    return parseCodexRateLimits(await request, new Date((options.now ?? Date.now)()).toISOString())
}


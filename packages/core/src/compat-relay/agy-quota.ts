import type {CompatQuotaObservation} from './types'
import {resetTimestamp} from './usage-quota'
import {AGY_USER_AGENT, type AgyCompatConfig} from './agy-compat'

export interface AgyQuotaSnapshot {
    checkedAt: string
    geminiWeeklyRemainingFraction: number
    geminiWeeklyResetAt: string | null
    geminiFiveHourRemainingFraction: number | null
    geminiFiveHourResetAt: string | null
    quotaJson: string
}

type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as JsonObject
        : null
}

function stringValue(value: unknown) {
    return typeof value === 'string' && value.length > 0 ? value : null
}

function remainingFraction(value: unknown) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
        ? value
        : null
}

export function parseAgyQuotaSummary(
    value: unknown,
    checkedAt = new Date().toISOString(),
): AgyQuotaSnapshot {
    const summary = asObject(value)
    if (!summary || !Array.isArray(summary.groups)) {
        throw new Error('Agy quota response has no groups')
    }

    const buckets = new Map<string, JsonObject>()
    for (const group of summary.groups) {
        const items = asObject(group)?.buckets
        if (!Array.isArray(items)) continue
        for (const bucket of items) {
            const object = asObject(bucket)
            const bucketId = stringValue(object?.bucketId)
            if (object && bucketId) buckets.set(bucketId, object)
        }
    }

    const weekly = buckets.get('gemini-weekly')
    const fiveHour = buckets.get('gemini-5h')
    if (!weekly) {
        throw new Error('Agy quota response is missing Gemini buckets')
    }

    const weeklyRemaining = remainingFraction(weekly.remainingFraction)
    const fiveHourRemaining = remainingFraction(fiveHour?.remainingFraction)
    if (weeklyRemaining === null || (fiveHour && fiveHourRemaining === null)) {
        throw new Error('Agy quota response has invalid remaining fractions')
    }

    return {
        checkedAt,
        geminiWeeklyRemainingFraction: weeklyRemaining,
        geminiWeeklyResetAt: stringValue(weekly.resetTime),
        geminiFiveHourRemainingFraction: fiveHourRemaining,
        geminiFiveHourResetAt: stringValue(fiveHour?.resetTime),
        quotaJson: JSON.stringify(summary),
    }
}

export async function retrieveAgyQuota(
    fetchUpstream: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
    quotaUrl: URL,
    config: AgyCompatConfig,
) {
    const response = await fetchUpstream(quotaUrl, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${config.authToken}`,
            'content-type': 'application/json',
            'user-agent': AGY_USER_AGENT,
        },
        body: JSON.stringify({project: config.project}),
    })
    if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw Object.assign(new Error(`Agy quota request failed with HTTP ${response.status}`), {status: response.status})
    }
    return parseAgyQuotaSummary(await response.json())
}

export function agyQuotas(snapshot: AgyQuotaSnapshot): CompatQuotaObservation[] {
    return [
        {bucket: 'gemini-weekly', windowSeconds: 604800,
            usedFraction: 1 - snapshot.geminiWeeklyRemainingFraction,
            resetAt: resetTimestamp(snapshot.geminiWeeklyResetAt)},
        ...(snapshot.geminiFiveHourRemainingFraction === null ? [] : [
            {bucket: 'gemini-5h', windowSeconds: 18000,
                usedFraction: 1 - snapshot.geminiFiveHourRemainingFraction,
                resetAt: resetTimestamp(snapshot.geminiFiveHourResetAt)},
        ]),
    ].map((quota) => ({...quota, observedAt: snapshot.checkedAt,
        source: 'quota-api', rawJson: snapshot.quotaJson}))
}


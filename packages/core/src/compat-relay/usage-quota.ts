import type {CompatQuotaObservation} from './types'

export function fraction(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
        ? value : null
}

export function resetTimestamp(value: unknown): string | null {
    const milliseconds = typeof value === 'number' ? value * 1000
        : typeof value === 'string' && value.trim() !== '' ? Date.parse(value) : NaN
    const date = new Date(milliseconds)
    return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

export function headerQuotas(
    provider: 'claude' | 'codex', headers: Headers | null, observedAt: string | null,
): CompatQuotaObservation[] {
    if (!headers) return []
    const numeric = (name: string) => {
        const raw = headers.get(name)
        if (raw === null || raw.trim() === '') return null
        const value = Number(raw)
        return Number.isFinite(value) ? value : null
    }
    return (provider === 'claude' ? ['5h', '7d'] : ['primary', 'secondary']).flatMap((bucket) => {
        const prefix = provider === 'claude' ? `anthropic-ratelimit-unified-${bucket}` : `x-codex-${bucket}`
        const raw = Object.fromEntries([...headers].filter(([name]) => name.startsWith(`${prefix}-`)))
        if (!Object.keys(raw).length) return []
        const used = numeric(`${prefix}-${provider === 'claude' ? 'utilization' : 'used-percent'}`)
        const minutes = numeric(`${prefix}-window-minutes`)
        return [{bucket, windowSeconds: provider === 'claude' ? (bucket === '5h' ? 18000 : 604800)
            : minutes !== null && minutes > 0 ? minutes * 60 : null,
            usedFraction: fraction(used === null ? null : provider === 'codex' ? used / 100 : used),
            resetAt: resetTimestamp(numeric(`${prefix}-${provider === 'claude' ? 'reset' : 'reset-at'}`)),
            observedAt, source: 'response-headers', rawJson: JSON.stringify(raw)}]
    })
}



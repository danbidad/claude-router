import type {CompatProvider, RegisteredCompatAccount, CompatQuotaObservation} from './types';
import type {AccountRouter, RateLimitVerdict} from './account-router';
import {exhaustedQuotas, resetWithJitter, withResetJitter, type QuotaMonitor} from './quota-monitor';

export type RateLimitEvidence = {
  status?: number;
  headers?: Headers;
  resetAt?: string;
  errorDetail?: string;
  errorMessage?: string;
  quotas?: CompatQuotaObservation[];
  authFailed?: boolean;
};

type Options = {
  router: AccountRouter;
  quotaMonitor: Pick<QuotaMonitor, 'probeNow'>;
  now?: () => number;
  random?: () => number;
};

const iso = (time: number) => new Date(time).toISOString();
const permanentAuthFailure = /account.?suspend|billing|plan.?expired|invalid.?subscription|insufficient.?credit/i;
const explicitQuotaFailure = /usage.?limit.?reached|weekly.?limit|quota.?exceeded|five.?hour.?limit/i;
const overloaded = /overload|server.?busy|capacity|temporarily.?unavailable/i;

function retryAfterAt(headers: Headers | undefined, now: number) {
  const value = headers?.get('retry-after')?.trim();
  if (!value) return null;
  const at = /^\d+(\.\d+)?$/.test(value) ? now + Number(value) * 1_000 : Date.parse(value);
  return at >= now && at < 8.64e15 ? iso(at) : null;
}

export class RateLimitInvestigator {
  private readonly inFlight = new Map<string, Promise<RateLimitVerdict>>();
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  enqueue(account: RegisteredCompatAccount, evidence: RateLimitEvidence): Promise<RateLimitVerdict> {
    const key = account.provider + ':' + account.name;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const version = this.options.router.investigationVersion(account.provider, account.name);
    const investigation = this.investigate(account, evidence).then(async verdict => {
      await this.options.router.applyRateLimitVerdict(account.provider, account.name, verdict, version);
      return verdict;
    }).finally(() => { this.inFlight.delete(key); });
    this.inFlight.set(key, investigation);
    return investigation;
  }

  isPending(provider: CompatProvider, name: string) { return this.inFlight.has(provider + ':' + name); }

  async drain() { await Promise.allSettled(this.inFlight.values()); }

  private async investigate(account: RegisteredCompatAccount, evidence: RateLimitEvidence): Promise<RateLimitVerdict> {
    const startedAt = this.now();
    const detail = [evidence.errorDetail, evidence.errorMessage].filter(Boolean).join(' ');
    const permanent = permanentAuthFailure.test(detail);
    if (permanent || evidence.authFailed || evidence.status === 401 || evidence.status === 403 || /permission.?denied/i.test(detail)) {
      return {kind: 'auth_or_billing', reason: permanent ? 'account_or_billing_issue' : 'authentication_failed',
        unlockAt: permanent ? null : iso(startedAt + 120_000), quotas: evidence.quotas};
    }

    const reset = Date.parse(evidence.resetAt ?? '');
    const directQuotas = evidence.quotas ?? [];
    const directExhausted = exhaustedQuotas(directQuotas);
    if (directExhausted.length) {
      return {kind: 'quota_exhausted', reason: 'response_quota_exhausted', quotas: directQuotas,
        unlockAt: resetWithJitter(directExhausted, startedAt, this.random) ?? evidence.resetAt ?? iso(startedAt + 30 * 60_000)};
    }
    if (explicitQuotaFailure.test(detail) && reset >= startedAt + 5 * 60_000) {
      return {kind: 'quota_exhausted', reason: 'response_usage_limit', quotas: evidence.quotas,
        unlockAt: withResetJitter(reset, this.random)};
    }

    const probe = await this.options.quotaMonitor.probeNow(account);
    const now = this.now();
    if (!probe.ok) {
      if (probe.status === 401 || probe.status === 403) {
        return {kind: 'auth_or_billing', reason: 'quota_probe_authentication_failed', unlockAt: iso(now + 120_000), quotas: evidence.quotas};
      }
      return {kind: reset >= startedAt + 10 * 60_000 ? 'quota_exhausted' : 'unknown', reason: 'quota_probe_failed',
        unlockAt: evidence.resetAt ?? null, quotas: evidence.quotas};
    }

    const exhausted = exhaustedQuotas(probe.quotas);
    if (exhausted.length) {
      return {kind: 'quota_exhausted', reason: 'quota_probe_exhausted', quotas: probe.quotas,
        unlockAt: resetWithJitter(exhausted, now, this.random) ?? evidence.resetAt ?? iso(now + 30 * 60_000)};
    }
    const retryAfter = retryAfterAt(evidence.headers, startedAt);
    if (probe.quotas.every(quota => quota.usedFraction != null && quota.usedFraction < 0.90) && overloaded.test(detail)) {
      return {kind: 'upstream_overloaded', reason: 'upstream_overloaded', unlockAt: retryAfter ?? iso(now + 30_000), quotas: probe.quotas};
    }
    return {kind: 'rate_limit_temp', reason: 'temporary_rate_limit', unlockAt: retryAfter, applyThrottle: true, quotas: probe.quotas};
  }
}


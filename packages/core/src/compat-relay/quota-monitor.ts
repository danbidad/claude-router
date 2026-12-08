import type {RegisteredCompatAccount, CompatQuotaObservation} from './types';
import type {AccountRouter, RateLimitVerdict} from './account-router';

type Options = {
  router: AccountRouter;
  probeAccountQuota: (account: RegisteredCompatAccount) => Promise<CompatQuotaObservation[]>;
  now?: () => number;
  random?: () => number;
};
export type QuotaProbeResult =
  | {ok: true; quotas: CompatQuotaObservation[]; checkedAt: string}
  | {ok: false; error: string; status?: number; retryAfter?: string | null};

const keyOf = (account: RegisteredCompatAccount) => account.provider + ':' + account.name;
const time = (timestamp?: string | null) => Date.parse(timestamp ?? '');

export function exhaustedQuotas(quotas: CompatQuotaObservation[]) {
  return quotas.filter(quota => (quota.usedFraction ?? 0) >= 0.98);
}

export function withResetJitter(reset: number, random: () => number) {
  return new Date(reset + 15_000 + Math.floor(random() * 45_001)).toISOString();
}

export function resetWithJitter(quotas: CompatQuotaObservation[], now: number, random: () => number) {
  const reset = Math.max(0, ...quotas.map(quota => time(quota.resetAt)).filter(value => value > now));
  return reset ? withResetJitter(reset, random) : undefined;
}

export class QuotaMonitor {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly inFlight = new Map<string, Promise<QuotaProbeResult>>();

  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  probeNow(account: RegisteredCompatAccount): Promise<QuotaProbeResult> {
    const key = keyOf(account);
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const probe = this.probe(account).finally(() => { this.inFlight.delete(key); });
    this.inFlight.set(key, probe);
    return probe;
  }

  private async probe(account: RegisteredCompatAccount): Promise<QuotaProbeResult> {
    const {router, probeAccountQuota} = this.options;
    const {provider, name} = account;
    const startedAt = this.now();
    try {
      await router.init();
      const before = router.quotaPollingState(provider, name);
      const quotas = await probeAccountQuota(account);
      const now = this.now();
      const checkedAt = new Date(now).toISOString();
      const exhausted = exhaustedQuotas(quotas);
      let relock: RateLimitVerdict | undefined;
      if (exhausted.length && time(before.unlockAt) <= startedAt &&
        (before.operationalState === 'LOCKED_QUOTA' || (before.operationalState === 'PROBING' && before.lockKind === 'quota_exhausted'))) {
        relock = {kind: 'quota_exhausted', reason: 'quota_still_exhausted', quotas,
          unlockAt: resetWithJitter(exhausted, now, this.random) ?? new Date(now + 30 * 60_000).toISOString()};
      }
      await router.applyQuotaEvaluation(provider, name, quotas, checkedAt, relock);
      return {ok: true, quotas, checkedAt};
    } catch (error) {
      const failure = error as {message?: unknown; status?: unknown; retryAfter?: unknown} | null;
      return {
        ok: false,
        error: 'CLI quota probe failed',
        status: typeof failure?.status === 'number' ? failure.status : undefined,
        retryAfter: typeof failure?.retryAfter === 'string' || failure?.retryAfter === null ? failure.retryAfter : undefined,
      };
    }
  }

  async drain() { await Promise.allSettled(this.inFlight.values()); }
}


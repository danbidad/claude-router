import {randomUUID} from 'node:crypto';
import type {AccountLockKind, AccountOperationalState, CompatQuotaObservation, CompatProvider, RegisteredCompatAccount} from './types';
import type {AccountRegistry} from './account-registry';
import type {AccountBinding, AccountRoutingStore, AccountRuntimeRecord} from './account-routing-store';
import type {AccountAffinity, AffinityKind} from './affinity-resolver';
import type {QuotaMonitor} from './quota-monitor';
import type {RateLimitInvestigator} from './rate-limit-investigator';

export {accountAffinity, upstreamSessionId, type AccountAffinity} from './affinity-resolver';

export type RateLimitVerdict = {
  kind: AccountLockKind;
  reason: string;
  unlockAt: string | null;
  quotas?: CompatQuotaObservation[];
  applyThrottle?: boolean;
};
export type AccountLease = {
  account: RegisteredCompatAccount;
  upstreamSessionId?: string;
  isProbe: boolean;
  release(): void;
  recordSuccess(workloadUnits?: number): Promise<void>;
};
type LegacyAffinity = {mode: 'sticky'; key: string} | {mode: 'balance'; key: null};
type AcquireOptions = {
  affinity?: AccountAffinity | LegacyAffinity;
  pinnedAccountName?: string;
  excluded?: ReadonlySet<string>;
  signal?: AbortSignal;
};
type RouterOptions = {
  pinWaitMs?: number;
  sessionWaitMs?: number;
  userWaitMs?: number;
  random?: () => number;
  now?: () => number;
  generateSessionId?: () => string;
  onAllDrainingFallback?: (provider: CompatProvider, accountName: string) => void;
};
type Runtime = {
  record: AccountRuntimeRecord;
  inFlight: number;
  probeInFlight: boolean;
  lockVersion: number;
  quotas: Map<string, CompatQuotaObservation>;
  lastPassiveQuotaAt: number;
  ewmaLoad: number;
  loadAt: number;
  changed: Set<() => void>;
};
type SessionReservation = {
  expected: AccountBinding | undefined;
  accountName: string;
  id: string;
  leases: number;
};
type OpenState = 'ACTIVE' | 'DRAINING';
const quotaFreshMs = 10 * 60_000;
const loadHalfLifeMs = 15 * 60_000;
const tempBackoffMs = [20_000, 60_000, 180_000, 300_000];
const unknownBackoffMs = [120_000, 300_000, 900_000, 1_800_000];
const runtimeKey = (provider: CompatProvider, name: string) => provider + ':' + name;
const iso = (ms: number) => new Date(ms).toISOString();
const time = (timestamp: string | null | undefined) => Date.parse(timestamp ?? '');
const isLocked = (state: AccountOperationalState) => state.startsWith('LOCKED_');
const defaultSessionId = randomUUID;

function affinityKind(affinity: NonNullable<AcquireOptions['affinity']>): AffinityKind {
  if ('kind' in affinity && affinity.kind) return affinity.kind;
  if (affinity.key?.startsWith('session:')) return 'session';
  if (affinity.key?.startsWith('ip:')) return 'ip';
  return 'user';
}

function quotaTaper(used: number, drainEnter: number) {
  if (used <= 0.65) return 1;
  if (used >= drainEnter) return 0.3;
  return 1 - 0.7 * (used - 0.65) / (drainEnter - 0.65);
}

export class AccountUnavailableError extends Error {
  constructor() { super('No eligible CLI account is available'); }
}

export class AccountRouter {
  private automation: {
    quotaMonitor?: Pick<QuotaMonitor, 'probeNow'>;
    investigator?: Pick<RateLimitInvestigator, 'enqueue'> & Partial<Pick<RateLimitInvestigator, 'isPending'>>;
  } = {};
  private readonly quotaStateListeners = new Set<(provider: CompatProvider, name: string) => void>();
  private readonly runtimes = new Map<string, Runtime>();
  private readonly pendingBindings = new Map<string, Promise<void>>();
  private readonly sessionReservations = new Map<string, Set<SessionReservation>>();
  private readonly now: () => number;
  private readonly generateSessionId: () => string;
  private initializing?: Promise<void>;
  private initialized = false;

  constructor(
    readonly registry: AccountRegistry,
    readonly store: AccountRoutingStore,
    private readonly options: RouterOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.generateSessionId = options.generateSessionId ?? defaultSessionId;
  }

  attachAutomation(automation: AccountRouter['automation']) { this.automation = automation; }
  get quotaMonitor() { return this.automation.quotaMonitor; }
  get investigator() { return this.automation.investigator; }

  onQuotaStateChange(listener: (provider: CompatProvider, name: string) => void) {
    this.quotaStateListeners.add(listener);
    return () => { this.quotaStateListeners.delete(listener); };
  }

  quotaPollingState(provider: CompatProvider, name: string) {
    const state = this.runtime(provider, name);
    return {...state.record, lastPassiveQuotaAt: state.lastPassiveQuotaAt};
  }

  investigationVersion(provider: CompatProvider, name: string) {
    const state = this.runtime(provider, name);
    if (state.record.operationalState === 'LOCKED_INVESTIGATING') return state.lockVersion;
  }

  init() {
    return this.initializing ??= this.restore().catch(error => {
      this.initializing = undefined;
      throw error;
    });
  }

  private async restore() {
    await this.store.init();
    const now = this.now();
    const transitions: Promise<void>[] = [];
    for (const record of this.store.allRuntimeStates()) {
      const state = this.runtime(record.provider, record.accountName);
      state.record = record;
      state.quotas = new Map(record.lastQuotas.map(quota => [quota.bucket, quota]));
      for (const quota of record.lastQuotas) {
        if (quota.source === 'response-headers' && quota.observedAt) {
          state.lastPassiveQuotaAt = Math.max(state.lastPassiveQuotaAt, time(quota.observedAt));
        }
      }
      const transition = this.expireLock(state, now);
      if (transition) transitions.push(transition);
    }
    await Promise.all(transitions);
    this.initialized = true;
  }

  private runtime(provider: CompatProvider, name: string): Runtime {
    const key = runtimeKey(provider, name);
    let state = this.runtimes.get(key);
    if (!state) {
      const now = this.now();
      state = {
        record: {provider, accountName: name, operationalState: 'ACTIVE', lockKind: null, lockReason: null,
          unlockAt: null, consecutiveTemp429: 0, throttleFactor: 1, lastQuotas: [], lastQuotaCheckedAt: null, updatedAt: iso(now)},
        inFlight: 0, probeInFlight: false, lockVersion: 0, quotas: new Map(), lastPassiveQuotaAt: -Infinity,
        ewmaLoad: 0, loadAt: now, changed: new Set(),
      };
      this.runtimes.set(key, state);
    }
    return state;
  }

  private state(account: RegisteredCompatAccount) { return this.runtime(account.provider, account.name); }
  private policy(account: RegisteredCompatAccount) { return this.store.policy(account.provider, account.name); }
  private hasCapacity(account: RegisteredCompatAccount) { return this.state(account).inFlight < (this.policy(account).maxConcurrency ?? Infinity); }

  private expireLock(state: Runtime, now: number) {
    if (isLocked(state.record.operationalState) && time(state.record.unlockAt) <= now) {
      state.record.operationalState = 'PROBING';
      return this.persist(state, now);
    }
  }

  async available(provider: CompatProvider): Promise<boolean | null> {
    const accounts = this.registry.list(provider);
    if (!accounts.length) return null;
    await this.init();
    return accounts.some(account => {
      if (!account.cliEnabled) return false;
      const state = this.state(account);
      this.expireLock(state, this.now());
      return !isLocked(state.record.operationalState) &&
        (state.record.operationalState !== 'PROBING' || (!state.probeInFlight && this.hasCapacity(account)));
    });
  }

  async acquire(provider: CompatProvider, options: AcquireOptions = {}): Promise<AccountLease | null> {
    if (!this.registry.list(provider).length) return null;
    await this.init();
    await this.store.cleanupIfDue(this.now());
    const affinityKey = options.affinity?.key;
    const kind = options.affinity && affinityKind(options.affinity);
    const key = affinityKey && runtimeKey(provider, affinityKey);
    const pinned = options.pinnedAccountName?.trim();
    const waitMs = kind === 'session' ? this.options.sessionWaitMs ?? this.options.pinWaitMs ?? 15_000
      : pinned ? this.options.pinWaitMs ?? 3_000 : this.options.userWaitMs ?? this.options.pinWaitMs ?? 2_000;
    // Capacity waits measure elapsed time even when the routing clock is injected.
    const deadline = performance.now() + waitMs;
    const eligible = (account: RegisteredCompatAccount) => account.cliEnabled && !options.excluded?.has(account.name);
    while (true) {
      options.signal?.throwIfAborted();
      const pending = key && this.pendingBindings.get(key);
      if (pending) { await pending; continue; }
      const now = this.now();
      const accounts = this.registry.list(provider);
      if (!accounts.length) return null;
      for (const account of accounts) this.expireLock(this.state(account), now);
      const bound = affinityKey ? this.store.binding(provider, affinityKey, now) : undefined;
      const preferred = accounts.find(account => {
        if (account.name !== (pinned || bound?.account_name) || !eligible(account)) return false;
        const state = this.state(account);
        switch (state.record.operationalState) {
          case 'ACTIVE': return true;
          case 'DRAINING': return Boolean(pinned) || kind === 'session';
          case 'PROBING': return Boolean(pinned) && !state.probeInFlight;
          default: return false;
        }
      });
      const preferredFull = preferred && !this.hasCapacity(preferred);
      if (preferredFull && performance.now() < deadline) {
        await this.waitForCapacity(this.state(preferred), deadline, options.signal);
        continue;
      }
      if ((pinned && !preferred) || (preferredFull && (pinned || kind === 'session'))) throw new AccountUnavailableError();

      const selection = preferredFull ? 'activeOnly' : bound && kind !== 'session' ? 'preferActive' : 'allowProbe';
      const account = preferred && !preferredFull ? preferred :
        this.choose(provider, accounts.filter(account => eligible(account) && this.hasCapacity(account)), now, selection);
      if (!account) throw new AccountUnavailableError();
      if (!key || !affinityKey || !kind || preferredFull || (pinned && kind !== 'session')) return this.lease(account);

      const policy = this.policy(account);
      const ttlMs = (kind === 'session' ? policy.sessionIdleTtlSec : policy.userIdleTtlSec) * 1000;
      if (bound?.account_name === account.name && (kind !== 'session' || bound.upstream_session_id)) {
        this.store.touchBinding(provider, affinityKey, ttlMs, now);
        return this.lease(account, bound.upstream_session_id ?? undefined);
      }

      // A move is committed after success. Overlapping retries to the same account
      // share their provisional ID while the previous binding remains in place.
      const defer = Boolean(bound || options.excluded?.size);
      const reservation = defer && kind === 'session' ? this.reserveSession(key, account.name, bound) : undefined;
      const sessionId = kind === 'session' ? reservation?.id ?? this.generateSessionId() : undefined;
      const bind = (at: number) => {
        const binding = this.store.bind(provider, affinityKey, kind, account.name, bound, {ttlMs, upstreamSessionId: sessionId, nowMs: at});
        this.pendingBindings.set(key, binding);
        return binding.finally(() => {
          if (this.pendingBindings.get(key) === binding) this.pendingBindings.delete(key);
        });
      };
      const lease = this.lease(account, sessionId, defer ? () => bind(this.now()) : undefined,
        reservation ? () => this.releaseReservation(key, reservation) : undefined);
      if (!defer) {
        try {
          await bind(now);
          options.signal?.throwIfAborted();
        } catch (error) {
          lease.release();
          throw error;
        }
      }
      return lease;
    }
  }

  private reserveSession(key: string, accountName: string, expected: AccountBinding | undefined) {
    let reservations = this.sessionReservations.get(key);
    if (!reservations) this.sessionReservations.set(key, reservations = new Set());
    let reservation = [...reservations].find(item => item.accountName === accountName && item.expected === expected);
    if (!reservation) {
      reservation = {accountName, expected, id: this.generateSessionId(), leases: 0};
      reservations.add(reservation);
    }
    reservation.leases++;
    return reservation;
  }

  private releaseReservation(key: string, reservation: SessionReservation) {
    if (--reservation.leases) return;
    const reservations = this.sessionReservations.get(key);
    reservations?.delete(reservation);
    if (!reservations?.size) this.sessionReservations.delete(key);
  }

  private lease(account: RegisteredCompatAccount, upstreamSessionId?: string, bindOnSuccess?: () => Promise<void>, onRelease?: () => void): AccountLease {
    const state = this.state(account);
    const isProbe = state.record.operationalState === 'PROBING';
    const version = state.lockVersion;
    state.inFlight++;
    if (isProbe) state.probeInFlight = true;
    let released = false;
    let success: Promise<void> | undefined;
    return {
      account, upstreamSessionId, isProbe,
      release: () => {
        if (released) return;
        released = true;
        state.inFlight--;
        if (isProbe) state.probeInFlight = false;
        onRelease?.();
        this.notify(state);
      },
      recordSuccess: (workloadUnits = 1) => success ??= Promise.all([
        this.recordAccountSuccess(state, workloadUnits, isProbe && state.lockVersion === version),
        bindOnSuccess?.(),
      ]).then(() => {}),
    };
  }

  private choose(provider: CompatProvider, accounts: RegisteredCompatAccount[], now: number,
    selection: 'activeOnly' | 'preferActive' | 'allowProbe') {
    const policyAllowsNew = (account: RegisteredCompatAccount) => {
      const policy = this.policy(account);
      return policy.acceptNewSessions && policy.weight > 0;
    };
    const active = accounts.filter(account => this.state(account).record.operationalState === 'ACTIVE' && policyAllowsNew(account));
    const allowProbe = selection === 'allowProbe' || (selection === 'preferActive' && !active.length);
    const probes = allowProbe ? accounts.filter(account => {
      const state = this.state(account);
      return state.record.operationalState === 'PROBING' && !state.probeInFlight && policyAllowsNew(account);
    }) : [];
    const candidates = probes.length ? probes : active;
    if (!candidates.length) {
      if (selection === 'activeOnly') return;
      const fallback = accounts.filter(account => this.state(account).record.operationalState === 'DRAINING' && policyAllowsNew(account))
        .map(account => ({account, used: this.quotaUsage(this.state(account), now).max}))
        .sort((a, b) => a.used - b.used)[0]?.account;
      if (fallback) {
        console.warn('Using a draining CLI account for a new assignment', {provider, accountName: fallback.name});
        this.options.onAllDrainingFallback?.(provider, fallback.name);
      }
      return fallback;
    }

    const topPriority = Math.min(...candidates.map(account => this.policy(account).priority));
    const counts = this.store.counts('session', now);
    const entries = candidates.filter(account => this.policy(account).priority === topPriority).map(account => {
      const policy = this.policy(account);
      const state = this.state(account);
      const quota = this.quotaUsage(state, now);
      const drainEnter = quota.long > quota.short && quota.long === quota.max ? policy.drainEnterLong : policy.drainEnterShort;
      const load = this.recentLoad(state, now) + 2 * state.inFlight + 0.5 * (counts.get(runtimeKey(provider, account.name)) ?? 0);
      const effectiveWeight = policy.weight * quotaTaper(quota.max, drainEnter) * state.record.throttleFactor;
      return {account, score: (load + 1) / Math.max(effectiveWeight, 0.001)};
    });
    const best = Math.min(...entries.map(entry => entry.score));
    const near = entries.filter(entry => entry.score <= best * 1.1);
    if (near.length === 1) return near[0].account;
    let roll = (this.options.random ?? Math.random)() * near.reduce((total, entry) => total + 1 / entry.score, 0);
    for (const {account, score} of near) {
      roll -= 1 / score;
      if (roll < 0) return account;
    }
    return near.at(-1)?.account;
  }

  private recentLoad(state: Runtime, now: number) {
    return state.ewmaLoad * Math.exp(-Math.max(0, now - state.loadAt) / loadHalfLifeMs);
  }

  private recentQuotas(state: Runtime, now: number) {
    return [...state.quotas.values()].filter(quota => time(quota.observedAt) >= now - quotaFreshMs &&
      (!quota.resetAt || time(quota.resetAt) > now));
  }

  private quotaUsage(state: Runtime, now: number) {
    let short = 0;
    let long = 0;
    let max = 0;
    for (const quota of this.recentQuotas(state, now)) {
      const used = quota.usedFraction ?? 0;
      max = Math.max(max, used);
      if ((quota.windowSeconds != null && quota.windowSeconds <= 86_400) || /5h|primary/i.test(quota.bucket)) short = Math.max(short, used);
      if ((quota.windowSeconds != null && quota.windowSeconds > 86_400) || /7d|week|secondary/i.test(quota.bucket)) long = Math.max(long, used);
    }
    return {short, long, max};
  }

  private quotaState(state: Runtime, now: number, prior: OpenState = 'ACTIVE'): OpenState {
    const {provider, accountName} = state.record;
    const policy = this.store.policy(provider, accountName);
    const {short, long} = this.quotaUsage(state, now);
    if (prior === 'DRAINING') {
      return short <= policy.drainExitShort && long <= policy.drainExitLong ? 'ACTIVE' : 'DRAINING';
    }
    return short >= policy.drainEnterShort || long >= policy.drainEnterLong ? 'DRAINING' : 'ACTIVE';
  }

  private mergeQuotas(state: Runtime, quotas: CompatQuotaObservation[], checkedAt: string, now: number) {
    const checked = time(checkedAt);
    if (!Number.isFinite(checked)) return false;
    if (!state.record.lastQuotaCheckedAt || checked >= time(state.record.lastQuotaCheckedAt)) state.record.lastQuotaCheckedAt = checkedAt;
    let fresh = false;
    for (const quota of quotas) {
      const observedAt = quota.observedAt ?? checkedAt;
      const observed = time(observedAt);
      const prior = state.quotas.get(quota.bucket);
      if (!(observed >= now - quotaFreshMs)) continue;
      const {bucket, usedFraction, resetAt, source, windowSeconds} = quota;
      if (source === 'response-headers') state.lastPassiveQuotaAt = Math.max(state.lastPassiveQuotaAt, observed);
      if (prior && observed < time(prior.observedAt)) continue;
      state.quotas.set(bucket, {bucket, usedFraction, resetAt, source, windowSeconds, observedAt});
      fresh ||= quota.usedFraction != null && (!quota.resetAt || time(quota.resetAt) > now);
    }
    return fresh;
  }

  private evaluateQuotas(state: Runtime, now: number, fresh: boolean) {
    const {operationalState, lockKind, unlockAt} = state.record;
    if (!fresh) return;
    if (operationalState === 'ACTIVE' || operationalState === 'DRAINING') {
      state.record.operationalState = this.quotaState(state, now, operationalState);
    } else if ((operationalState === 'LOCKED_QUOTA' || (operationalState === 'PROBING' && lockKind === 'quota_exhausted')) &&
      time(unlockAt) <= now && this.quotaUsage(state, now).max < 1) {
      this.open(state, now);
    }
  }

  applyQuotaEvaluation(provider: CompatProvider, name: string, quotas: CompatQuotaObservation[],
    checkedAt = iso(this.now()), relock?: RateLimitVerdict) {
    return this.mutate(() => {
      const state = this.runtime(provider, name);
      const now = this.now();
      const fresh = this.mergeQuotas(state, quotas, checkedAt, now);
      const {operationalState, lockKind, unlockAt} = state.record;
      if (relock && (operationalState === 'LOCKED_QUOTA' || (operationalState === 'PROBING' && lockKind === 'quota_exhausted'))
        && time(unlockAt) <= now) {
        return this.applyRateLimitVerdict(provider, name, relock);
      }
      this.evaluateQuotas(state, now, fresh);
      return this.persist(state, now);
    });
  }

  recordQuota(provider: CompatProvider, name: string, quota: CompatQuotaObservation) {
    return this.applyQuotaEvaluation(provider, name, [quota], quota.observedAt ?? undefined);
  }

  markInvestigating(provider: CompatProvider, name: string, provisionalTtlMs = 180_000, reason = 'rate_limit_investigating') {
    return this.mutate(() => {
      const now = this.now();
      const state = this.runtime(provider, name);
      if (state.record.operationalState === 'LOCKED_INVESTIGATING' || this.investigator?.isPending?.(provider, name)) {
        return Promise.resolve();
      }
      return this.lock(state, 'LOCKED_INVESTIGATING', null, reason, iso(now + provisionalTtlMs), now);
    });
  }

  applyRateLimitVerdict(provider: CompatProvider, name: string, verdict: RateLimitVerdict, expectedLockVersion?: number) {
    return this.mutate(() => {
      const state = this.runtime(provider, name);
      if (expectedLockVersion !== undefined && expectedLockVersion !== state.lockVersion) return Promise.resolve();
      const now = this.now();
      if (verdict.quotas) this.mergeQuotas(state, verdict.quotas, iso(now), now);
      const {kind, reason} = verdict;
      const lock = (status: AccountOperationalState, until: string | null) => this.lock(state, status, kind, reason, until, now);
      switch (kind) {
        case 'quota_exhausted': return lock('LOCKED_QUOTA', verdict.unlockAt ?? iso(now + 1_800_000));
        case 'upstream_overloaded': return lock('LOCKED_TEMP', verdict.unlockAt ?? iso(now + 30_000));
        case 'auth_or_billing': return lock('LOCKED_AUTH', verdict.unlockAt);
        case 'rate_limit_temp':
        case 'unknown': {
          const backoff = kind === 'rate_limit_temp' ? tempBackoffMs : unknownBackoffMs;
          const index = Math.min(state.record.consecutiveTemp429++, backoff.length - 1);
          if (kind === 'rate_limit_temp' && verdict.applyThrottle !== false) {
            state.record.throttleFactor = Math.max(0.2, state.record.throttleFactor * 0.5);
          }
          return lock('LOCKED_TEMP', iso(Math.max(time(verdict.unlockAt) || 0, now + backoff[index])));
        }
      }
    });
  }

  markExhausted(provider: CompatProvider, name: string, resetAt?: string | null) {
    return this.mutate(() => {
      const now = this.now();
      return this.lock(this.runtime(provider, name), resetAt ? 'LOCKED_QUOTA' : 'LOCKED_TEMP',
        resetAt ? 'quota_exhausted' : 'rate_limit_temp', 'rate_limit', resetAt ?? iso(now + 300_000), now);
    });
  }

  markAuthFailed(provider: CompatProvider, name: string) {
    return this.applyRateLimitVerdict(provider, name, {
      kind: 'auth_or_billing', reason: 'authentication_failed', unlockAt: iso(this.now() + 120_000),
    });
  }

  private lock(state: Runtime, operationalState: AccountOperationalState, lockKind: AccountLockKind | null,
    lockReason: string, unlockAt: string | null, now: number) {
    state.lockVersion++;
    Object.assign(state.record, {operationalState, lockKind, lockReason, unlockAt});
    return this.persist(state, now);
  }

  private open(state: Runtime, now: number) {
    state.lockVersion++;
    Object.assign(state.record, {
      operationalState: this.quotaState(state, now), consecutiveTemp429: 0, lockKind: null, lockReason: null, unlockAt: null,
    });
  }

  clearCooldown(provider: CompatProvider, name: string) {
    return this.mutate(() => {
      const state = this.runtime(provider, name);
      const now = this.now();
      this.open(state, now);
      state.record.throttleFactor = 1;
      return this.persist(state, now);
    });
  }

  recordSuccess(provider: CompatProvider, name: string, workloadUnits = 1) {
    return this.mutate(() => this.recordAccountSuccess(this.runtime(provider, name), workloadUnits, true));
  }

  private recordAccountSuccess(state: Runtime, workloadUnits: number, recoverProbe: boolean) {
    const now = this.now();
    state.ewmaLoad = this.recentLoad(state, now) + Math.max(0.1, Number.isFinite(workloadUnits) ? workloadUnits : 1);
    state.loadAt = now;
    const wasThrottled = state.record.throttleFactor < 1;
    if (wasThrottled) state.record.throttleFactor = Math.min(1, state.record.throttleFactor + 0.05);
    if (recoverProbe && state.record.operationalState === 'PROBING') {
      this.open(state, now);
      return this.persist(state, now);
    }
    return wasThrottled ? this.persist(state, now) : Promise.resolve();
  }

  private mutate(operation: () => Promise<void>) {
    const result = this.initialized ? operation() : this.init().then(operation);
    // Legacy routing callers fire and forget. Awaiting callers still observe failures.
    void result.catch(error => console.error('Failed to update CLI account state', error));
    return result;
  }

  private persist(state: Runtime, now: number) {
    for (const [bucket, quota] of state.quotas) {
      if (time(quota.observedAt) < now - quotaFreshMs) state.quotas.delete(bucket);
    }
    state.record.lastQuotas = [...state.quotas.values()];
    state.record.updatedAt = iso(now);
    const write = this.store.saveRuntimeState(state.record);
    void write.catch(error => console.error('Failed to save CLI account state', error));
    this.notify(state);
    for (const listener of this.quotaStateListeners) listener(state.record.provider, state.record.accountName);
    return write;
  }

  getRuntimeState(provider: CompatProvider, name: string) {
    const state = this.runtime(provider, name);
    this.expireLock(state, this.now());
    return structuredClone(state.record);
  }

  private notify(state: Runtime) { for (const wake of state.changed) wake(); }

  private waitForCapacity(state: Runtime, deadline: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer);
        state.changed.delete(wake);
        signal?.removeEventListener('abort', wake);
        if (signal?.aborted) reject(signal.reason);
        else resolve();
      };
      const timer = setTimeout(wake, Math.max(0, Math.ceil(deadline - performance.now())));
      state.changed.add(wake);
      signal?.addEventListener('abort', wake, {once: true});
      if (signal?.aborted) wake();
    });
  }

  clearSessionBinding(key: string, provider?: CompatProvider) {
    return this.store.clearSessionBinding(key, provider);
  }

  async close() {
    await this.init();
    await this.store.close();
  }

  async snapshot() {
    await this.init();
    const now = this.now();
    await this.store.cleanupIfDue(now);
    const counts = this.store.counts(undefined, now);
    return this.registry.reload().map(account => {
      const state = this.state(account);
      this.expireLock(state, now);
      const policy = this.policy(account);
      const {operationalState, lockKind, unlockAt, lockReason, throttleFactor, consecutiveTemp429, lastQuotaCheckedAt} = state.record;
      return {...account, policy, runtime: {
        inFlight: state.inFlight, effectiveMaxConcurrency: policy.maxConcurrency, coolingDown: isLocked(operationalState),
        cooldownUntil: unlockAt, cooldownReason: lockReason,
        activeSessionBindings: counts.get(runtimeKey(account.provider, account.name)) ?? 0,
        recentQuotas: this.recentQuotas(state, now),
        operationalState, lockKind, throttleFactor, consecutiveTemp429, lastQuotaCheckedAt,
      }};
    });
  }
}


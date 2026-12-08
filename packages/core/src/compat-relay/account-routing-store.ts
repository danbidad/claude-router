import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import type {AffinityKind} from './affinity-resolver';
import {writeAtomicJson} from './atomic-json';
import type {AccountLockKind, AccountOperationalState, AccountPolicy, CompatProvider, CompatQuotaObservation} from './types';

type BindingRow = {
  provider: CompatProvider;
  affinity_key: string;
  affinity_kind: AffinityKind;
  account_name: string;
  upstream_session_id: string | null;
  bound_at: string;
  last_used_at: string;
  expires_at: string;
};
export type AccountBinding = Readonly<BindingRow>;
type BindingOptions = {ttlMs: number; upstreamSessionId?: string | null; nowMs?: number};

export interface AccountRuntimeRecord {
  provider: CompatProvider;
  accountName: string;
  operationalState: AccountOperationalState;
  lockKind: AccountLockKind | null;
  lockReason: string | null;
  unlockAt: string | null;
  consecutiveTemp429: number;
  throttleFactor: number;
  lastQuotas: CompatQuotaObservation[];
  lastQuotaCheckedAt: string | null;
  updatedAt: string;
}

export const defaultAccountPolicy: Readonly<AccountPolicy> = Object.freeze({
  priority: 0, weight: 100, acceptNewSessions: true, maxConcurrency: null, note: null, updatedAt: null, updatedBy: null,
  drainEnterShort: 0.85, drainExitShort: 0.70, drainEnterLong: 0.90, drainExitLong: 0.80,
  sessionIdleTtlSec: 3600, userIdleTtlSec: 43200,
});
export const defaultRoutingStorePath = () => join(homedir(), '.claude-code-router', 'compat-account-routing.json');
const key = (provider: CompatProvider, name: string) => provider + ':' + name;
const iso = (ms: number) => new Date(ms).toISOString();

type StoreData = {
  version: 1;
  policies: [string, AccountPolicy][];
  bindings: BindingRow[];
  runtimes: AccountRuntimeRecord[];
};

export class AccountRoutingStore {
  private readonly path: string;
  private policies = new Map<string, AccountPolicy>();
  private bindings = new Map<string, BindingRow>();
  private runtimes = new Map<string, AccountRuntimeRecord>();
  private initializing?: Promise<void>;
  private pending: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private cleanedAt = -Infinity;

  constructor(path = defaultRoutingStorePath(), private readonly flushMs = 250, private readonly readOnly = false) {
    this.path = path === ':memory:' ? path : resolve(path);
  }

  init(): Promise<void> {
    return this.initializing ??= this.load().catch(error => {
      this.initializing = undefined;
      throw error;
    });
  }

  private async load() {
    if (this.path === ':memory:') return;
    const serialized = await readFile(this.path, 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    if (serialized === undefined) return;
    const data = JSON.parse(serialized) as StoreData;
    if (data?.version !== 1 || !Array.isArray(data.policies) || !Array.isArray(data.bindings) || !Array.isArray(data.runtimes)) {
      throw new Error('Invalid compatibility account routing store');
    }
    const policies = new Map(data.policies);
    const bindings = new Map(data.bindings.map(row => [key(row.provider, row.affinity_key), row]));
    const runtimes = new Map(data.runtimes.map(row => [key(row.provider, row.accountName), row]));
    this.policies = policies;
    this.bindings = bindings;
    this.runtimes = runtimes;
  }

  private serialize<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.pending.then(async () => {
      await this.init();
      return operation();
    });
    this.pending = result.catch(() => {});
    return result;
  }

  private changed() {
    if (this.path === ':memory:' || this.readOnly) return;
    this.dirty = true;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch(error => console.error('Failed to save compatibility account routing state', error));
    }, this.flushMs);
    this.timer.unref();
  }

  flush(): Promise<void> {
    return this.serialize(async () => {
      clearTimeout(this.timer);
      this.timer = undefined;
      if (!this.dirty) return;
      const data: StoreData = {version: 1, policies: [...this.policies], bindings: [...this.bindings.values()],
        runtimes: [...this.runtimes.values()]};
      this.dirty = false;
      try {
        await writeAtomicJson(this.path, data);
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    });
  }

  policy(provider: CompatProvider, name: string): AccountPolicy {
    return {...defaultAccountPolicy, ...this.policies.get(key(provider, name))};
  }

  updatePolicy(provider: CompatProvider, name: string,
    update: Partial<Omit<AccountPolicy, 'updatedAt' | 'updatedBy'>>, actor: string) {
    return this.serialize(() => {
      const policy = {...this.policy(provider, name), ...update, updatedAt: iso(Date.now()), updatedBy: actor};
      this.policies.set(key(provider, name), policy);
      this.changed();
      return {...policy};
    });
  }

  binding(provider: CompatProvider, affinityKey: string, nowMs = Date.now()): AccountBinding | undefined {
    const row = this.bindings.get(key(provider, affinityKey));
    if (row && Date.parse(row.expires_at) > nowMs) return row;
  }

  bind(provider: CompatProvider, affinityKey: string, kind: AffinityKind, name: string,
    expected: AccountBinding | undefined, options: BindingOptions): Promise<void> {
    return this.serialize(() => {
      const now = options.nowMs ?? Date.now();
      const id = key(provider, affinityKey);
      const current = this.bindings.get(id);
      const active = this.binding(provider, affinityKey, now);
      if (expected ? current !== expected : active) return;
      const session = kind === 'session' ? options.upstreamSessionId ?? null : null;
      const boundAt = active && active.account_name === name && active.upstream_session_id === session ? active.bound_at : iso(now);
      this.bindings.set(id, {provider, affinity_key: affinityKey, affinity_kind: kind, account_name: name,
        upstream_session_id: session, bound_at: boundAt, last_used_at: iso(now), expires_at: iso(now + options.ttlMs)});
      this.changed();
    });
  }

  touchBinding(provider: CompatProvider, affinityKey: string, ttlMs: number, nowMs = Date.now()): void {
    const row = this.bindings.get(key(provider, affinityKey));
    if (!row || Date.parse(row.expires_at) <= nowMs) return;
    row.last_used_at = iso(nowMs);
    row.expires_at = iso(nowMs + ttlMs);
    this.changed();
  }

  counts(kind?: AffinityKind, nowMs = Date.now()): Map<string, number> {
    const counts = new Map<string, number>();
    for (const row of this.bindings.values()) {
      if ((kind && row.affinity_kind !== kind) || Date.parse(row.expires_at) <= nowMs) continue;
      const id = key(row.provider, row.account_name);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }

  runtimeState(provider: CompatProvider, name: string): AccountRuntimeRecord | undefined {
    return structuredClone(this.runtimes.get(key(provider, name)));
  }

  saveRuntimeState(record: AccountRuntimeRecord): Promise<void> {
    const snapshot = structuredClone(record);
    return this.serialize(() => {
      this.runtimes.set(key(snapshot.provider, snapshot.accountName), snapshot);
      this.changed();
    });
  }

  allRuntimeStates(): AccountRuntimeRecord[] {
    return [...this.runtimes.values()].map(record => structuredClone(record));
  }

  clearSessionBinding(affinityKey: string, provider?: CompatProvider): Promise<number> {
    return this.serialize(() => {
      let removed = 0;
      for (const [id, row] of this.bindings) {
        if (row.affinity_key === affinityKey && (!provider || row.provider === provider)) {
          this.bindings.delete(id);
          removed++;
        }
      }
      if (removed) this.changed();
      return removed;
    });
  }

  cleanupExpired(nowMs = Date.now()): Promise<void> {
    return this.serialize(() => this.cleanup(nowMs));
  }

  cleanupIfDue(nowMs = Date.now()): Promise<void> {
    return this.serialize(() => {
      if (nowMs - this.cleanedAt >= 60_000) this.cleanup(nowMs);
    });
  }

  private cleanup(nowMs: number): void {
    for (const [id, row] of this.bindings) {
      if (Date.parse(row.expires_at) <= nowMs) {
        this.bindings.delete(id);
        this.changed();
      }
    }
    this.cleanedAt = nowMs;
  }

  async close(): Promise<void> {
    do { await this.flush(); } while (this.dirty);
  }
}


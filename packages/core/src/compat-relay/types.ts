import type {AgyCredentials} from './agy-auth';
import type {CodexCredentials} from './codex-auth';
import type {CodexQuotaOptions} from './codex-quota';

export type CompatProvider = 'agy' | 'codex';
export type CompatRegistryProvider = 'antigravity' | 'codex';

export interface RegisteredCompatAccount {
  provider: CompatProvider;
  registryProvider: CompatRegistryProvider;
  name: string;
  home: string;
  cliEnabled: boolean;
}

export interface CompatQuotaObservation {
  bucket: string;
  usedFraction: number | null;
  resetAt: string | null;
  observedAt: string | null;
  source: string;
  windowSeconds?: number | null;
  rawJson?: string;
}

export type AccountOperationalState = 'ACTIVE' | 'DRAINING' | 'PROBING' |
  'LOCKED_INVESTIGATING' | 'LOCKED_QUOTA' | 'LOCKED_TEMP' | 'LOCKED_AUTH';
export type AccountLockKind = 'quota_exhausted' | 'rate_limit_temp' | 'upstream_overloaded' | 'auth_or_billing' | 'unknown';

export interface AccountPolicy {
  priority: number;
  weight: number;
  acceptNewSessions: boolean;
  maxConcurrency: number | null;
  note: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
  drainEnterShort: number;
  drainExitShort: number;
  drainEnterLong: number;
  drainExitLong: number;
  sessionIdleTtlSec: number;
  userIdleTtlSec: number;
}

export interface CompatAccountSnapshot extends RegisteredCompatAccount {
  policy: AccountPolicy;
  runtime: {
    inFlight: number;
    effectiveMaxConcurrency: number | null;
    coolingDown: boolean;
    cooldownUntil: string | null;
    cooldownReason: string | null;
    activeSessionBindings: number;
    recentQuotas: CompatQuotaObservation[];
    operationalState: AccountOperationalState;
    lockKind: AccountLockKind | null;
    throttleFactor: number;
    consecutiveTemp429: number;
    lastQuotaCheckedAt: string | null;
  };
}

export type CompatFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface CompatRelayConfig {
  accountsFile?: string;
  routingStorePath?: string;
  readOnlyRoutingStore?: boolean;
  fetch?: CompatFetch;
  agyAuthPath?: string;
  agyProject?: string;
  agyUpstreamUrl?: string | URL;
  agyQuotaUrl?: string | URL;
  codexAuthPath?: string;
  codexInstallationId?: string;
  codexUpstreamUrl?: string | URL;
  codexQuota?: CodexQuotaOptions;
  loadCurrentAgyCredentials?: () => Promise<AgyCredentials>;
  loadCurrentCodexCredentials?: () => Promise<CodexCredentials>;
  refreshAgyCredentials?: (authPath?: string) => Promise<void>;
  refreshCodexCredentials?: (authPath: string) => Promise<void>;
}


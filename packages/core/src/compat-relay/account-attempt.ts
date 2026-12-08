import type {AccountRouter} from './account-router';
import type {RegisteredCompatAccount, CompatQuotaObservation} from './types';
import type {RateLimitEvidence} from './rate-limit-investigator';

export const redactAccountSecret = (value: string, token: string) => token ? value.replaceAll(token, '[REDACTED]') : value;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? value as Record<string, unknown> : {};

export function streamedAccountErrorStatus(value: unknown): number | undefined {
  const event = object(value);
  const envelope = object(event.response ?? event);
  const detail = envelope.error ?? event.error;
  const error = object(detail);
  if (!detail && event.type !== 'error' && event.type !== 'response.failed' && !event.is_error) return;
  const status = Number(error.statusCode ?? error.code ?? error.status ?? event.statusCode);
  if ([401, 403, 429].includes(status)) return status;
  const type = [error.type, error.code, error.status, event.code, event.errorText,
    typeof detail === 'string' ? detail : error.message].filter(item => typeof item === 'string').join(' ');
  if (/rate.?limit|resource.?exhausted|quota.?exceeded|usage.?limit|too.?many.?requests/i.test(type)) return 429;
  if (/unauthenticat|invalid.?api.?key|invalid.?token|authentication.?error/i.test(type)) return 401;
  if (/permission.?denied|permission.?error|forbidden/i.test(type)) return 403;
}

export function accountResetAt(headers: Headers): string | undefined {
  const retryAfter = headers.get('retry-after');
  const now = Date.now();
  const retryAt = retryAfter && /^\d+(\.\d+)?$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '');
  if (retryAt > now && retryAt < 8.64e15) return new Date(retryAt).toISOString();
  const resets: number[] = [];
  for (const key of ['x-codex-primary-reset-after-seconds', 'x-codex-secondary-reset-after-seconds']) {
    const seconds = Number(headers.get(key));
    if (Number.isFinite(seconds) && seconds > 0) resets.push(now + seconds * 1000);
  }
  for (const key of ['x-ratelimit-reset', 'x-codex-primary-reset-at', 'x-codex-secondary-reset-at']) {
    const raw = headers.get(key);
    if (raw) resets.push(/^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw));
  }
  const reset = Math.max(0, ...resets.filter(value => value > now && value < 8.64e15));
  if (reset) return new Date(reset).toISOString();
}

export function handleAccountFailure(router: AccountRouter, account: RegisteredCompatAccount, evidence: RateLimitEvidence) {
  if (evidence.status === 429 && router.investigator) {
    router.markInvestigating(account.provider, account.name);
    void router.investigator.enqueue(account, evidence).catch(error => {
      console.error('Failed to investigate CLI account rate limit', error);
    });
    return true;
  }
  return classifyAccountFailure(router, account, evidence);
}

export function classifyAccountFailure(router: AccountRouter, account: RegisteredCompatAccount, options: RateLimitEvidence) {
  const {provider, name} = account;
  const quotas = options.quotas ?? [];
  if (quotas.length) router.applyQuotaEvaluation(provider, name, quotas);
  if (options.status === 429) {
    const exhausted = quotas.filter(quota => quota.usedFraction != null && quota.usedFraction >= 1);
    const latestReset = (observations: CompatQuotaObservation[]) => observations.map(quota => Date.parse(quota.resetAt ?? ''))
      .filter(value => value > Date.now()).sort((a, b) => b - a)[0];
    const reset = latestReset(exhausted) ?? (options.resetAt ? Date.parse(options.resetAt) : latestReset(quotas));
    router.markExhausted(provider, name, reset ? new Date(reset).toISOString() : null);
    return true;
  }
  if (options.authFailed || options.status === 401 || options.status === 403) {
    router.markAuthFailed(provider, name);
    return true;
  }
  return false;
}



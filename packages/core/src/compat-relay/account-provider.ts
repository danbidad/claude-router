import {join} from 'node:path';
import type {CompatProvider, CompatRegistryProvider, RegisteredCompatAccount} from './types';

export function fromRegistryProvider(value: unknown): CompatProvider | undefined {
  if (value === 'agy' || value === 'antigravity') return 'agy';
  if (value === 'codex') return value;
}

export function toRegistryProvider(provider: CompatProvider): CompatRegistryProvider {
  return provider === 'agy' ? 'antigravity' : 'codex';
}

export function credentialPath(account: Pick<RegisteredCompatAccount, 'provider' | 'home'>): string {
  return account.provider === 'codex' ? join(account.home, 'auth.json')
    : join(account.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}


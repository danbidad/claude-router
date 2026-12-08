import {readFileSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fromRegistryProvider, toRegistryProvider} from './account-provider';
import type {CompatProvider, RegisteredCompatAccount} from './types';
import {readFile} from 'node:fs/promises';
import {writeAtomicJson} from './atomic-json';

const expandHome = (path: string) => /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path === '~' ? homedir() : path;
export const defaultAccountsFile = () => join(expandHome(process.env.XDG_CONFIG_HOME || join(homedir(), '.config')), 'ai-agent-server', 'accounts.json');

export class AccountRegistry {
  readonly accountsFile: string;
  loadedAt: string | null = null;
  private checkedAt = -Infinity;
  private stamp: string | undefined;
  private accounts: RegisteredCompatAccount[] = [];
  private loadError: Error | undefined;

  constructor(path = process.env.AI_ACCOUNTS_FILE || defaultAccountsFile(), private readonly ttlMs = 5000) {
    this.accountsFile = resolve(expandHome(path));
  }

  reload(force = false): readonly RegisteredCompatAccount[] {
    const now = Date.now();
    if (force || now - this.checkedAt >= this.ttlMs) {
      this.checkedAt = now;
      try {
        const {mtimeMs, ctimeMs, size} = statSync(this.accountsFile);
        const stamp = [mtimeMs, ctimeMs, size].join(':');
        if (force || this.stamp !== stamp || this.loadError) {
          this.accounts = parseAccounts(readRegistry(readFileSync(this.accountsFile, 'utf8')), this.accountsFile);
          this.stamp = stamp;
          this.loadedAt = new Date(now).toISOString();
        }
        this.loadError = undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (this.stamp !== 'missing') this.loadedAt = new Date(now).toISOString();
          this.accounts = [];
          this.stamp = 'missing';
          this.loadError = undefined;
        } else {
          this.loadError = new Error('Unable to load CLI account registry');
        }
      }
    }
    if (this.loadError) throw this.loadError;
    return this.accounts;
  }

  list(provider: CompatProvider) {
    return this.reload().filter(account => account.provider === provider);
  }

}

type RegistryEntry = Record<string, unknown>;
type RegistryData = {version: 1; accounts: RegistryEntry[]};

function readRegistry(serialized: string): RegistryData {
  const data = JSON.parse(serialized);
  if (data?.version !== 1 || !Array.isArray(data.accounts)) throw new Error('Invalid CLI account registry');
  if (data.accounts.some((entry: unknown) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
    throw new Error('Invalid CLI account entry');
  }
  return data;
}

function parseAccounts(data: RegistryData, path: string): RegisteredCompatAccount[] {
  const names = new Set<string>();
  const homes = new Set<string>();
  return data.accounts.flatMap(entry => {
    const provider = fromRegistryProvider(entry.provider);
    if (!provider) return [];
    const {name, home, enabled = true} = entry;
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._+@-]*$/i.test(name) ||
      typeof home !== 'string' || !home.trim() || typeof enabled !== 'boolean') {
      throw new Error('Invalid CLI account entry');
    }
    const resolvedHome = resolve(dirname(path), expandHome(home));
    const homeKey = process.platform === 'win32' ? resolvedHome.toLowerCase() : resolvedHome;
    const key = provider + ':' + name;
    if (names.has(key) || homes.has(homeKey)) throw new Error('Duplicate CLI account entry');
    names.add(key);
    homes.add(homeKey);
    return [{provider, registryProvider: toRegistryProvider(provider), name, home: resolvedHome, cliEnabled: enabled}];
  });
}

const updates = new Map<string, Promise<void>>();

function editRegistry(path: string, edit: (accounts: RegistryEntry[]) => void): Promise<void> {
  const resolved = resolve(expandHome(path));
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const pending = (updates.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const data = await readFile(resolved, 'utf8').then(readRegistry).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return {version: 1 as const, accounts: []};
    });
    edit(data.accounts);
    parseAccounts(data, resolved);
    await writeAtomicJson(resolved, data);
  });
  updates.set(key, pending);
  return pending.finally(() => {
    if (updates.get(key) === pending) updates.delete(key);
  });
}

export function upsertCompatAccount(
  account: Pick<RegisteredCompatAccount, 'provider' | 'name' | 'home'> & {cliEnabled?: boolean},
  path = process.env.AI_ACCOUNTS_FILE || defaultAccountsFile(),
): Promise<void> {
  return editRegistry(path, accounts => {
    const index = accounts.findIndex(entry => fromRegistryProvider(entry.provider) === account.provider && entry.name === account.name);
    const previous = accounts[index];
    const entry = {...previous, provider: toRegistryProvider(account.provider), name: account.name,
      home: account.home, enabled: account.cliEnabled ?? previous?.enabled ?? true};
    if (index === -1) accounts.push(entry);
    else accounts[index] = entry;
  });
}

export function setCompatAccountEnabled(
  provider: CompatProvider, name: string, enabled: boolean,
  path = process.env.AI_ACCOUNTS_FILE || defaultAccountsFile(),
): Promise<void> {
  return editRegistry(path, accounts => {
    const account = accounts.find(entry => fromRegistryProvider(entry.provider) === provider && entry.name === name);
    if (!account) throw new Error('CLI account not found');
    account.enabled = enabled;
  });
}


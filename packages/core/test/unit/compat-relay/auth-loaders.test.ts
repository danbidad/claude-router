import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {
  AccountRegistry, cacheCredentialFile, createAgyCredentialLoader, createCodexCredentialLoader, defaultAgyAuthPath,
  defaultAccountsFile, fetchCodexQuota, fromRegistryProvider, loadAgyCredentials, loadCodexCredentials, parseCodexRateLimits,
  setCompatAccountEnabled, toRegistryProvider, upsertCompatAccount,
} from '@ccr/core/compat-relay';

async function directory(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'ccr-compat-auth-'));
  t.after(() => rm(path, {force: true, recursive: true}));
  return path;
}

const now = Date.parse('2026-12-01T00:00:00Z');
const agy = (access_token: string, when: number) => JSON.stringify({token: {access_token, expiry: new Date(when).toISOString()}});
const codex = (access_token: string, lastRefresh = now) =>
  JSON.stringify({tokens: {access_token, account_id: 'account-id'}, last_refresh: new Date(lastRefresh).toISOString()});
const jwt = (expiry: number) => 'header.' + Buffer.from(JSON.stringify({exp: Math.floor(expiry / 1000)})).toString('base64url') + '.signature';

test('Windows Agy credentials prefer the local file and use Credential Manager only on missing default file', async () => {
  const options = {
    platform: 'win32' as const,
    readCredentialFile: async (path: string) => {
      assert.equal(path, defaultAgyAuthPath());
      return agy('file-token', now + 60_000);
    },
    readWindowsCredential: async () => assert.fail('Windows credential store was read despite an existing file'),
  };
  assert.deepEqual(await loadAgyCredentials(undefined, options), {authToken: 'file-token'});
  const missing = {...options,
    readCredentialFile: async () => { throw Object.assign(new Error('Missing'), {code: 'ENOENT'}); },
    readWindowsCredential: async (target: string) => {
      assert.equal(target, 'gemini:antigravity');
      return agy('windows-token', now + 60_000);
    },
  };
  assert.deepEqual(await loadAgyCredentials(undefined, missing), {authToken: 'windows-token'});
  await assert.rejects(loadAgyCredentials('explicit-token', missing), {code: 'ENOENT'});
  await assert.rejects(loadAgyCredentials(undefined, {...options, readCredentialFile: async () => '{}'}), /access token is missing/);
});

test('Agy refreshes a soon-expiring token once across concurrent credential reads', async t => {
  const path = join(await directory(t), 'agy-token');
  await writeFile(path, agy('expiring', now + 60_000));
  let refreshes = 0;
  const loader = createAgyCredentialLoader({authPath: path, now: () => now, refresh: async actual => {
    assert.equal(actual, path);
    refreshes++;
    await writeFile(path, agy('refreshed', now + 3_600_000));
  }});
  assert.deepEqual(await Promise.all([loader(), loader(), loader()]),
    [{authToken: 'refreshed'}, {authToken: 'refreshed'}, {authToken: 'refreshed'}]);
  assert.equal(refreshes, 1);
  assert.deepEqual(await loadAgyCredentials(path), {authToken: 'refreshed'});
});

test('Codex validates the account id and refreshes by JWT expiry or opaque token age', async t => {
  const path = join(await directory(t), 'auth.json');
  await writeFile(path, JSON.stringify({tokens: {access_token: 'token'}}));
  await assert.rejects(loadCodexCredentials(path), /account ID is missing/);
  let count = 0;
  const refreshed = jwt(now + 3_600_000);
  const loader = createCodexCredentialLoader({authPath: path, now: () => now, refresh: async actual => {
    assert.equal(actual, path);
    count++;
    await writeFile(path, codex(refreshed));
  }});
  await writeFile(path, codex(jwt(now + 60_000)));
  assert.deepEqual(await loader(), {authToken: refreshed, accountId: 'account-id'});
  await writeFile(path, codex('opaque', now - 9 * 86_400_000));
  assert.deepEqual(await loader(), {authToken: refreshed, accountId: 'account-id'});
  assert.deepEqual(await loadCodexCredentials(path), {authToken: refreshed, accountId: 'account-id'});
  assert.equal(count, 2);
});

test('credential file cache coalesces repeated parsing and invalidates after an update', async t => {
  const path = join(await directory(t), 'credential');
  await writeFile(path, 'first');
  let parses = 0;
  const cached = cacheCredentialFile(path, value => ({value, parse: ++parses}));
  assert.deepEqual(await cached(), {value: 'first', parse: 1});
  assert.deepEqual(await cached(), {value: 'first', parse: 1});
  await writeFile(path, 'second value');
  assert.deepEqual(await cached(), {value: 'second value', parse: 2});
});

test('AccountRegistry uses the env path, validates version, and honors TTL and forced reload', async t => {
  const root = await directory(t);
  const path = join(root, 'accounts.json');
  const priorPath = process.env.AI_ACCOUNTS_FILE;
  const priorConfig = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (priorPath === undefined) delete process.env.AI_ACCOUNTS_FILE; else process.env.AI_ACCOUNTS_FILE = priorPath;
    if (priorConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = priorConfig;
  });
  process.env.AI_ACCOUNTS_FILE = path;
  process.env.XDG_CONFIG_HOME = root;
  assert.equal(defaultAccountsFile(), join(root, 'ai-agent-server', 'accounts.json'));
  const registry = new AccountRegistry();
  assert.equal(registry.accountsFile, path);
  assert.deepEqual(registry.list('agy'), []);
  await writeFile(path, JSON.stringify({version: 1, accounts: [
    {provider: 'antigravity', name: 'work', home: 'agy-home'},
    {provider: 'codex', name: 'test', home: 'codex-home', enabled: false},
    {provider: 'claude', name: 'other', home: 'claude-home'},
  ]}));
  assert.deepEqual(registry.list('agy'), []);
  registry.reload(true);
  assert.deepEqual(registry.list('agy'), [{provider: 'agy', registryProvider: 'antigravity', name: 'work',
    home: join(root, 'agy-home'), cliEnabled: true}]);
  assert.equal(registry.list('codex')[0].cliEnabled, false);
  assert.equal(fromRegistryProvider('agy'), 'agy');
  assert.equal(toRegistryProvider('agy'), 'antigravity');

  const uncached = new AccountRegistry(path, 0);
  const loaded = uncached.reload();
  assert.equal(uncached.reload(), loaded);
  await writeFile(path, '{"version":2,"accounts":[]}');
  assert.throws(() => registry.reload(true), /Unable to load CLI account registry/);
});

test('management helpers update registry entries atomically and preserve other providers', async t => {
  const root = await directory(t);
  const path = join(root, 'accounts.json');
  const other = {provider: 'claude', name: 'other', home: 'other', extra: 'preserved'};
  await writeFile(path, JSON.stringify({version: 1, accounts: [other]}));
  await Promise.all([
    upsertCompatAccount({provider: 'agy', name: 'one', home: 'agy-home'}, path),
    upsertCompatAccount({provider: 'codex', name: 'two', home: 'codex-home'}, path),
  ]);
  await setCompatAccountEnabled('agy', 'one', false, path);
  await upsertCompatAccount({provider: 'agy', name: 'one', home: 'new-home'}, path);
  await assert.rejects(upsertCompatAccount({provider: 'agy', name: 'other', home: 'new-home'}, path), /Duplicate/);
  const data = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(data.accounts[0], other);
  assert.equal(data.accounts.length, 3);
  const registry = new AccountRegistry(path);
  assert.equal(registry.list('agy')[0].cliEnabled, false);
  assert.equal(registry.list('agy')[0].home, join(root, 'new-home'));
});

test('Codex quota windows normalize percentage, duration and reset timestamp', () => {
  const limits = {primary: {usedPercent: 42, windowDurationMins: 300, resetsAt: now / 1000},
    secondary: {usedPercent: 10, windowDurationMins: 10080, resetsAt: now}};
  const result = parseCodexRateLimits({result: {rateLimitsByLimitId: {codex: limits}}}, new Date(now).toISOString());
  assert.deepEqual(result.map(quota => [quota.bucket, quota.usedFraction, quota.windowSeconds, quota.resetAt]), [
    ['primary', 0.42, 18000, new Date(now).toISOString()], ['secondary', 0.1, 604800, new Date(now).toISOString()],
  ]);
});

test('Codex quota runs app-server through a Windows cmd shim with a spaced path', {skip: process.platform !== 'win32'}, async t => {
  const root = await directory(t);
  const binary = join(root, 'codex test.cmd');
  const script = join(root, 'app-server.cjs');
  await writeFile(script, [
    "const assert = require('node:assert/strict');",
    "const readline = require('node:readline');",
    "assert.deepEqual(process.argv.slice(2), ['app-server', '--stdio']);",
    "assert.equal(process.env.CODEX_HOME, " + JSON.stringify(root) + ");",
    "const input = readline.createInterface({input: process.stdin});",
    "input.on('line', line => {",
    "  if (JSON.parse(line).method !== 'account/rateLimits/read') return;",
    "  console.log(JSON.stringify({id: 2, result: {rateLimits: {primary: {usedPercent: 32}}}}));",
    "});",
  ].join('\n'));
  await writeFile(binary, '@echo off\r\n"' + process.execPath + '" "%~dp0app-server.cjs" %*\r\n');
  const quotas = await fetchCodexQuota({provider: 'codex', registryProvider: 'codex', name: 'test', home: root, cliEnabled: true},
    {codexBinary: binary, timeoutMs: 5000});
  assert.equal(quotas[0].usedFraction, 0.32);
});


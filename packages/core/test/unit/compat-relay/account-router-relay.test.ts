import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {
  AccountRoutingStore, createCompatRelayService, credentialPath,
  type AccountRuntimeRecord, type CompatFetch, type CompatRelayConfig,
} from '@ccr/core/compat-relay';

const sseHeaders = {'content-type': 'text/event-stream'};
const frame = (event: unknown) => 'data: ' + JSON.stringify(event) + '\n\n';
const done = frame({type: 'response.completed', response: {id: 'ok', status: 'completed'}});
const successful = () => new Response(done, {headers: sseHeaders});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ccr-compat-routing-'));
  const accountsFile = join(root, 'accounts.json');
  const routingStorePath = join(root, 'routing.json');
  let relay: ReturnType<typeof createCompatRelayService> | undefined;
  t.after(async () => {
    try { await relay?.close(); } finally { await rm(root, {recursive: true, force: true}); }
  });
  async function accounts(provider: 'codex' | 'agy', entries: {name: string; enabled?: boolean}[]) {
    const accounts = await Promise.all(entries.map(async ({name, enabled = true}) => {
      const home = join(root, name);
      const path = credentialPath({provider, home});
      await mkdir(join(path, '..'), {recursive: true});
      await writeFile(path, JSON.stringify(provider === 'codex'
        ? {tokens: {access_token: name + '-token', account_id: name + '-id'}}
        : {token: {access_token: name + '-token'}}));
      return {provider, name, home, enabled};
    }));
    await writeFile(accountsFile, JSON.stringify({version: 1, accounts}));
  }
  function service(fetch: CompatFetch, config: CompatRelayConfig = {}) {
    relay = createCompatRelayService({
      accountsFile, routingStorePath, fetch,
      codexQuota: {runRateLimits: async () => ({rateLimits: {primary: {usedPercent: 12, windowDurationMins: 300}}})},
      ...config,
    });
    return relay;
  }
  return {root, routingStorePath, accounts, service};
}

const codexRequest = (session = 'conversation', headers: Record<string, string> = {}, signal?: AbortSignal) =>
  new Request('http://ccr/_ccr/compat/codex/responses', {method: 'POST',
    headers: {'session-id': session, ...headers}, body: JSON.stringify({model: 'gpt-test', input: 'hi', stream: true}), signal});
const codexNonstreamRequest = (session = 'conversation', headers: Record<string, string> = {}) =>
  new Request('http://ccr/_ccr/compat/codex/responses', {method: 'POST',
    headers: {'session-id': session, ...headers}, body: JSON.stringify({model: 'gpt-test', input: 'hi', stream: false})});
const token = (init?: RequestInit) => new Headers(init?.headers).get('authorization');

test('registered account affinity retains upstream session and releases its lease on SSE EOF', async t => {
  const env = await fixture(t);
  await env.accounts('codex', [{name: 'alpha'}, {name: 'beta'}]);
  const calls: string[][] = [];
  const relay = env.service(async (url, init) => {
    assert.equal(String(url), 'https://chatgpt.com/backend-api/codex/responses');
    const headers = new Headers(init?.headers);
    calls.push([headers.get('authorization')!, headers.get('session-id')!]);
    return successful();
  });
  const first = await relay.handleCodexRequest(codexRequest('conversation', {'x-ai-account': 'alpha'}));
  assert.equal((await relay.getAccountSnapshots()).find(a => a.name === 'alpha')?.runtime.inFlight, 1);
  assert.equal(await first.text(), done);
  assert.equal((await relay.getAccountSnapshots()).find(a => a.name === 'alpha')?.runtime.inFlight, 0);
  assert.equal(await (await relay.handleCodexRequest(codexRequest())).text(), done);
  assert.equal(calls[0][0], 'Bearer alpha-token');
  assert.notEqual(calls[0][1], 'conversation');
  assert.deepEqual(calls[0], calls[1]);
});

test('Codex nonstream requests aggregate upstream SSE into the terminal Responses JSON', async t => {
  // Contract: the relay always requests SSE from Codex, forces stream=true and store=false upstream, then returns a terminal response object as JSON to a nonstream client.
  const env = await fixture(t);
  await env.accounts('codex', [{name: 'alpha'}]);
  const terminal = {id: 'resp-nonstream', object: 'response', status: 'completed', output: [{id: 'msg-1', type: 'message'}], usage: {output_tokens: 4}};
  let upstreamBody: Record<string, unknown> | undefined;
  const relay = env.service(async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('accept'), 'text/event-stream');
    upstreamBody = JSON.parse(String(init?.body));
    return new Response(frame({type: 'response.completed', response: terminal}), {headers: sseHeaders});
  });

  const response = await relay.handleCodexRequest(codexNonstreamRequest());
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  assert.deepEqual(await response.json(), terminal);
  assert.equal(upstreamBody?.stream, true);
  assert.equal(upstreamBody?.store, false);
});

test('Codex nonstream SSE errors return error JSON', async t => {
  // Contract: an upstream error or failed Responses event must not be exposed as a successful empty response; nonstream callers receive the mapped error JSON.
  const env = await fixture(t);
  await env.accounts('codex', [{name: 'alpha'}]);
  const upstreamError = {type: 'server_error', code: 'upstream_unavailable', message: 'Codex is temporarily unavailable'};
  const events = [
    {type: 'error', error: upstreamError},
    {type: 'response.failed', response: {id: 'resp-failed', status: 'failed', error: upstreamError}},
  ];
  const relay = env.service(async () => new Response(frame(events.shift()), {headers: sseHeaders}));

  for (let index = 0; index < 2; index++) {
    const response = await relay.handleCodexRequest(codexNonstreamRequest(`error-${index}`));
    assert.equal(response.status, 502);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(await response.json(), {error: {type: 'server_error', message: 'Codex is temporarily unavailable'}});
  }
});

test('Codex streaming SSE remains byte-for-byte pass-through', async t => {
  // Contract: clients that request streaming retain the upstream event stream, including its original framing and content type.
  const env = await fixture(t);
  await env.accounts('codex', [{name: 'alpha'}]);
  const wire = [
    {type: 'response.created', response: {id: 'resp-stream', status: 'in_progress'}},
    {type: 'response.output_text.delta', delta: 'streamed'},
    {type: 'response.completed', response: {id: 'resp-stream', status: 'completed'}},
  ].map(frame).join('');
  const relay = env.service(async () => new Response(wire, {headers: sseHeaders}));

  const response = await relay.handleCodexRequest(codexRequest());
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(await response.text(), wire);
});

for (const status of [401, 403, 429]) {
  test('Codex falls back after HTTP ' + status + ' and commits the new binding after success', async t => {
    const env = await fixture(t);
    await env.accounts('codex', [{name: 'alpha'}, {name: 'beta'}]);
    const calls: string[][] = [];
    const relay = env.service(async (_url, init) => {
      const headers = new Headers(init?.headers);
      calls.push([headers.get('authorization')!, headers.get('session-id')!]);
      if (calls.length === 1) return Response.json({error: 'upstream rejection'}, {status, headers: {'retry-after': '30'}});
      return successful();
    });
    const first = await relay.handleCodexRequest(codexRequest('conversation', {'x-codex-account': 'alpha'}));
    assert.equal(first.status, 200);
    await first.text();
    await (await relay.handleCodexRequest(codexRequest())).text();
    assert.deepEqual(calls.map(([auth]) => auth), ['Bearer alpha-token', 'Bearer beta-token', 'Bearer beta-token']);
    assert.notEqual(calls[0][1], calls[1][1]);
    assert.equal(calls[1][1], calls[2][1]);
    assert.equal((await relay.getAccountSnapshots()).find(a => a.name === 'alpha')?.runtime.coolingDown, true);
  });
}

test('SSE probing inspects errors just inside the 64 KiB prefix and replays the replacement stream', async t => {
  const env = await fixture(t);
  await env.accounts('codex', [{name: 'alpha'}, {name: 'beta'}]);
  const tried: (string | null)[] = [];
  let cancelled = false;
  const relay = env.service(async (_url, init) => {
    tried.push(token(init));
    if (tried.length !== 1) return successful();
    const error = frame({type: 'error', error: {code: 'rate_limit_exceeded'}});
    const encode = new TextEncoder();
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 100; i++) controller.enqueue(encode.encode(':' + 'x'.repeat(640) + '\n\n'));
        controller.enqueue(encode.encode(error.slice(0, 16)));
        controller.enqueue(encode.encode(error.slice(16)));
      },
      cancel() { cancelled = true; },
    }), {headers: sseHeaders});
  });
  const response = await relay.handleCodexRequest(codexRequest('conversation', {'x-ai-account': 'alpha'}));
  assert.equal(await response.text(), done);
  assert.deepEqual(tried, ['Bearer alpha-token', 'Bearer beta-token']);
  assert.equal(cancelled, true);
});

test('client cancellation releases a lease even while the upstream stream remains open', async t => {
  const env = await fixture(t);
  await env.accounts('codex', [{name: 'alpha'}]);
  const relay = env.service(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(frame({type: 'response.output_text.delta', delta: 'hi'}))); },
  }), {headers: sseHeaders}));
  const request = new AbortController();
  const response = await relay.handleCodexRequest(codexRequest('conversation', {}, request.signal));
  assert.equal((await relay.getAccountSnapshots())[0].runtime.inFlight, 1);
  request.abort();
  await assert.rejects(response.text(), {name: 'AbortError'});
  assert.equal((await relay.getAccountSnapshots())[0].runtime.inFlight, 0);
});

test('a missing registry uses a single local credential, while registered disabled accounts remain disabled', async t => {
  const env = await fixture(t);
  const local = join(env.root, 'local-auth.json');
  await writeFile(local, JSON.stringify({tokens: {access_token: 'local-secret', account_id: 'local'}}));
  const tried: (string | null)[] = [];
  const relay = env.service(async (_url, init) => {
    tried.push(token(init));
    return Response.json({error: {message: 'bad local-secret'}}, {status: 401});
  }, {codexAuthPath: local});
  const response = await relay.handleCodexRequest(codexRequest());
  assert.equal(response.status, 401);
  assert.doesNotMatch(await response.text(), /local-secret/);
  assert.deepEqual(tried, ['Bearer local-secret']);

  // A new service reads the newly created registry immediately.
  await relay.close();
  await env.accounts('codex', [{name: 'off', enabled: false}]);
  const disabled = env.service(async () => { assert.fail('disabled account made a request'); },
    {loadCurrentCodexCredentials: async () => { assert.fail('disabled account used local credentials'); }});
  assert.equal((await disabled.handleCodexRequest(codexRequest())).status, 503);
});

test('Agy relay handles internal paths, nonstream aggregation and account quota probes', async t => {
  const env = await fixture(t);
  await env.accounts('agy', [{name: 'alpha'}]);
  const payload = {candidates: [{content: {parts: [{text: 'hello'}]}, finishReason: 'STOP'}]};
  const relay = env.service(async (url, init) => {
    assert.equal(token(init), 'Bearer alpha-token');
    if (String(url).includes('retrieveUserQuotaSummary')) {
      assert.deepEqual(JSON.parse(String(init?.body)), {project: 'ccr-project'});
      return Response.json({groups: [{buckets: [{bucketId: 'gemini-weekly', remainingFraction: 0.75}]}]});
    }
    assert.match(String(url), /^https:\/\/daily-cloudcode-pa\.googleapis\.com/);
    assert.equal(JSON.parse(String(init?.body)).model, 'gemini-4-neon-low');
    return new Response(frame({response: payload}), {headers: sseHeaders});
  }, {agyProject: 'ccr-project'});
  const request = new Request('http://ccr/_ccr/compat/agy/v1/models/gemini-4-neon-low:generateContent', {method: 'POST'});
  const response = await relay.handleAgyRequest(request, {contents: []});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), payload);
  const quotas = await relay.probeAccountQuota('agy', 'alpha');
  assert.equal(quotas[0].usedFraction, 0.25);
  assert.equal((await relay.getAccountSnapshots())[0].runtime.recentQuotas[0].bucket, 'gemini-weekly');
});

test('routing store persists binding touches, policy and runtime state and supports memory mode', async t => {
  const env = await fixture(t);
  const store = new AccountRoutingStore(env.routingStorePath);
  const now = Date.now();
  const state: AccountRuntimeRecord = {provider: 'codex', accountName: 'alpha', operationalState: 'LOCKED_AUTH',
    lockKind: 'auth_or_billing', lockReason: 'authentication_failed', unlockAt: null, consecutiveTemp429: 0,
    throttleFactor: 1, lastQuotas: [], lastQuotaCheckedAt: null, updatedAt: new Date(now).toISOString()};
  await store.init();
  await Promise.all([
    store.bind('codex', 'session:key', 'session', 'alpha', undefined, {ttlMs: 1000, nowMs: now, upstreamSessionId: 'upstream'}),
    store.updatePolicy('codex', 'alpha', {maxConcurrency: 1}, 'test'),
    store.saveRuntimeState(state),
  ]);
  store.touchBinding('codex', 'session:key', 5000, now + 500);
  await store.close();
  assert.equal(JSON.parse(await readFile(env.routingStorePath, 'utf8')).version, 1);
  const restored = new AccountRoutingStore(env.routingStorePath);
  await restored.init();
  assert.equal(restored.binding('codex', 'session:key', now + 2000)?.upstream_session_id, 'upstream');
  assert.equal(restored.policy('codex', 'alpha').maxConcurrency, 1);
  assert.deepEqual(restored.runtimeState('codex', 'alpha'), state);
  await restored.cleanupIfDue(now + 5500);
  await restored.close();
  assert.deepEqual(JSON.parse(await readFile(env.routingStorePath, 'utf8')).bindings, []);
  const ephemeral = new AccountRoutingStore(':memory:');
  await ephemeral.saveRuntimeState(state);
  await ephemeral.close();
  assert.deepEqual(ephemeral.allRuntimeStates(), [state]);
  assert.deepEqual(new AccountRoutingStore(':memory:').allRuntimeStates(), []);
});

test('SSE probing passes through errors beyond its byte budget without retrying another account', async t => {
  const env = await fixture(t);
  await env.accounts('codex', [{name: 'alpha'}, {name: 'beta'}]);
  const encodedError = frame({type: 'error', error: {code: 'rate_limit_exceeded'}});
  const wire = ':' + '한'.repeat(22_000) + '\n\n' + encodedError;
  let calls = 0;
  const relay = env.service(async () => {
    calls++;
    return new Response(wire, {headers: sseHeaders});
  });
  const response = await relay.handleCodexRequest(codexRequest('conversation', {'x-ai-account': 'alpha'}));
  assert.equal(await response.text(), wire);
  assert.equal(calls, 1);
  assert.equal((await relay.getAccountSnapshots())[0].runtime.inFlight, 0);
});


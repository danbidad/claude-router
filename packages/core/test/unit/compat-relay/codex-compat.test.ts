import assert from 'node:assert/strict';
import test from 'node:test';
import {aggregateCodexSse, CODEX_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH, createCodexUpstreamRequest} from '@ccr/core/compat-relay';

const credentials = {authToken: 'test-token', accountId: 'account-id', installationId: 'installation-id'};

test('Codex applies CLI headers and reconciles request and turn metadata', () => {
  const headers = new Headers({'x-session-id': 'session-a', 'session-id': 'old-session',
    'x-codex-window-id': 'window-a', 'x-codex-turn-metadata': JSON.stringify({turn_id: 'turn-a', turn_started_at_unix_ms: 42})});
  const result = createCodexUpstreamRequest(headers, {
    model: 'gpt-test', stream: true, prompt_cache_key: 'old-key',
    client_metadata: {custom: 'preserve'}, reasoning: {effort: 'high'}, parallel_tool_calls: true,
  }, credentials);
  for (const [name, value] of Object.entries({
    authorization: 'Bearer test-token', 'chatgpt-account-id': 'account-id', originator: 'codex_exec',
    'session-id': 'session-a', 'thread-id': 'session-a', 'x-codex-beta-features': 'remote_compaction_v2',
    'x-codex-window-id': 'window-a', 'x-openai-internal-codex-responses-lite': 'true', accept: 'text/event-stream',
  })) assert.equal(result.headers.get(name), value, name);
  assert.match(result.headers.get('user-agent')!, /^codex_exec\//);
  const wire = result.headers.get('x-codex-turn-metadata')!;
  assert.equal(result.body.client_metadata['x-codex-turn-metadata'], wire);
  const metadata = JSON.parse(wire);
  assert.equal(metadata.turn_id, 'turn-a');
  assert.equal(metadata.turn_started_at_unix_ms, 42);
  assert.equal(metadata.window_id, 'window-a');
  assert.equal(metadata.installation_id, 'installation-id');
  assert.equal(metadata.reasoning_effort, 'high');
  assert.equal(result.body.prompt_cache_key, 'session-a');
  assert.equal(result.body.parallel_tool_calls, false);
  assert.deepEqual(result.body.reasoning, {effort: 'high', context: 'all_turns'});
  assert.equal(result.body.client_metadata.custom, 'preserve');
});

test('Codex upstream requests always ask for SSE and send streaming without storage', () => {
  // Contract: Codex upstream calls always use SSE with stream=true and store=false, even when the caller asks for a nonstream response; the relay must aggregate that SSE for nonstream clients.
  for (const input of [{model: 'gpt-test'}, {model: 'gpt-test', stream: false}]) {
    const result = createCodexUpstreamRequest(new Headers({'accept': 'application/json'}), input, credentials);
    assert.equal(result.headers.get('accept'), 'text/event-stream');
    assert.equal(result.body.stream, true);
    assert.equal(result.body.store, false);
  }
});

test('Codex SSE aggregation prefers terminal completed and incomplete response objects', () => {
  // Contract: a terminal Responses API object is authoritative for the JSON response, preserving fields the relay does not need to reconstruct.
  for (const [type, response] of [
    ['response.completed', {id: 'resp-complete', status: 'completed', output: [{type: 'message', id: 'msg-complete'}], usage: {output_tokens: 2}}],
    ['response.incomplete', {id: 'resp-incomplete', status: 'incomplete', incomplete_details: {reason: 'max_output_tokens'}, output: []}],
  ]) {
    const result = aggregateCodexSse(`data: ${JSON.stringify({type, response})}\n\n`);
    assert.deepEqual(result.response, response);
    assert.equal(result.error, null);
  }
});

test('Codex SSE aggregation rebuilds a response from created metadata, output items, and text deltas', () => {
  // Contract: when a terminal response object is absent, the relay must still return a usable Responses JSON body assembled from the created response and streamed output events.
  const events = [
    {type: 'response.created', response: {id: 'resp-rebuilt', object: 'response', created_at: 42, model: 'gpt-5.4', status: 'in_progress'}},
    {type: 'response.output_item.added', output_index: 0, item: {id: 'msg-1', type: 'message', role: 'assistant', status: 'in_progress', content: []}},
    {type: 'response.output_text.delta', item_id: 'msg-1', output_index: 0, content_index: 0, delta: 'Hello'},
    {type: 'response.output_text.delta', item_id: 'msg-1', output_index: 0, content_index: 0, delta: ', world!'},
  ];
  const result = aggregateCodexSse(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  assert.equal(result.error, null);
  assert.ok(result.response);
  assert.equal(result.response.id, 'resp-rebuilt');
  assert.equal(result.response.model, 'gpt-5.4');
  assert.equal(result.response.object, 'response');
  assert.equal(result.response.output[0].id, 'msg-1');
  assert.equal(result.response.output[0].content[0].text, 'Hello, world!');
});

test('Codex SSE aggregation exposes error and failed terminal events', () => {
  // Contract: upstream error and failed events must remain distinguishable from successful text so nonstream callers receive an error JSON response.
  const error = {type: 'server_error', message: 'upstream unavailable', code: 'upstream_unavailable'};
  const direct = aggregateCodexSse(`data: ${JSON.stringify({type: 'error', error})}\n\n`);
  assert.deepEqual(direct.error, {errorType: 'server_error', errorCode: 'upstream_unavailable', errorMessage: 'upstream unavailable'});

  const failed = aggregateCodexSse(`data: ${JSON.stringify({type: 'response.failed', response: {id: 'resp-failed', status: 'failed', error}})}\n\n`);
  assert.deepEqual(failed.error, {errorType: 'server_error', errorCode: 'upstream_unavailable', errorMessage: 'upstream unavailable'});
});

test('Codex creates developer instructions once and preserves tool and user input order', () => {
  const tools = {type: 'additional_tools', tools: []};
  const user = {role: 'user', content: 'hello'};
  const result = createCodexUpstreamRequest(new Headers(), {
    model: 'gpt-test', input: [tools, user], instructions: 'Caller instructions', max_output_tokens: 10, stop: ['end'],
    prompt_cache_key: 'cache', metadata: {user_id: 'anthropic-client-user'},
  }, credentials);
  const input = result.body.input as {role?: string; content?: unknown}[];
  assert.equal(input[0], tools);
  assert.equal(input[1].role, 'developer');
  assert.match(JSON.stringify(input[1].content), /Caller instructions/);
  assert.ok(JSON.stringify(input[1].content).includes(CODEX_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH));
  assert.equal(input[2], user);
  assert.equal('instructions' in result.body, false);
  assert.equal('max_output_tokens' in result.body, false);
  assert.equal('stop' in result.body, false);
  assert.equal('metadata' in result.body, false);
  assert.equal(result.body.prompt_cache_key, 'cache');
  const repeated = createCodexUpstreamRequest(new Headers(), {input}, credentials);
  assert.deepEqual(repeated.body.input, input);
  assert.match(result.sessionId, /^[a-f0-9-]{36}$/);
});


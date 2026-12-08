import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGY_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH, agyModelSpec, aggregateAgySse,
  createAgyUpstreamRequest, listAgyModels, observeAgyResponseBody, parseGeminiRoute, unwrapAgySse,
} from '@ccr/core/compat-relay';

const event = (value: unknown) => 'data: ' + JSON.stringify(value) + '\r\n\r\n';

test('Gemini route parsing accepts versioned and unversioned model operations', () => {
  assert.deepEqual(parseGeminiRoute('/v1/models/gemini-4-neon-low:generateContent'), {model: 'gemini-4-neon-low', stream: false});
  assert.deepEqual(parseGeminiRoute('/v1beta/models/my%20model:streamGenerateContent'), {model: 'my model', stream: true});
  assert.deepEqual(parseGeminiRoute('/models/gemini:generateContent'), {model: 'gemini', stream: false});
  for (const invalid of ['/v2/models/m:generateContent', '/v1/models/a/b:generateContent',
    '/models/%GG:generateContent', '/models/model:countTokens']) assert.equal(parseGeminiRoute(invalid), null);
});

test('Agy builds the CLI envelope, identity, enum labels and effort settings', () => {
  const conversation = '00000000-0000-4000-8000-000000000009';
  const headers = new Headers({'x-session-id': conversation});
  const request = {
    contents: [{role: 'user', parts: [{text: 'hello'}]}],
    labels: {last_step_index: '5', last_execution_id: 'stale'},
    systemInstruction: {role: 'system', parts: [{text: 'keep this'}, {text: 'and this'}]},
    generationConfig: {temperature: 0.5},
  };
  const upstream = createAgyUpstreamRequest(headers, request, 'gemini-4-neon-xhigh', {authToken: 'test-token', project: 'test-project'});
  assert.equal(upstream.headers.get('authorization'), 'Bearer test-token');
  assert.equal(upstream.body.project, 'test-project');
  assert.equal(upstream.body.model, 'gemini-4-neon-xhigh');
  assert.equal(upstream.body.requestType, 'agent');
  assert.equal(upstream.trajectoryId, '00000000-0000-4000-8000-00000000000a');
  assert.equal(upstream.labels.last_execution_id, conversation);
  assert.equal(upstream.labels.model_enum, 'MODEL_PLACEHOLDER_M535');
  assert.equal(upstream.labels.request_id, upstream.trajectoryId + '-5');
  assert.match(upstream.sessionId, /^-?\d+$/);
  assert.deepEqual(upstream.body.request.systemInstruction, {role: 'user', parts: [
    {text: AGY_CLI_SYSTEM_PROMPT_FIRST_PARAGRAPH + '\nkeep this'}, {text: 'and this'},
  ]});
  assert.deepEqual(upstream.body.request.generationConfig, {maxOutputTokens: 262144, temperature: 0.5,
    thinkingConfig: {includeThoughts: true, thinkingLevel: 100}});
  assert.ok(listAgyModels().includes('gemini-3.8-flash-tiered'));
  assert.ok(listAgyModels().every(model => agyModelSpec(model)?.model === model));
  assert.equal(agyModelSpec('constructor'), undefined);
});

test('Agy normalizes existing schemas and translates gateway parametersJsonSchema', () => {
  const params = {type: 'object', properties: {items: {type: 'array', items: {type: 'string'}}, flag: {type: 'boolean'}}};
  const request = {tools: [{functionDeclarations: [
    {name: 'regular', parameters: params, response: {type: 'integer'}},
    {name: 'gateway', parametersJsonSchema: params},
    {name: 'dual', parameters: {type: 'number'}, parametersJsonSchema: params},
  ]}, {googleSearch: {}}]};
  const upstream = createAgyUpstreamRequest(new Headers(), request, 'gemini-4-neon', {authToken: 'token', project: 'project'});
  const normalized = {type: 'OBJECT', properties: {items: {type: 'ARRAY', items: {type: 'STRING'}}, flag: {type: 'BOOLEAN'}}};
  assert.deepEqual(upstream.body.request.tools, [{functionDeclarations: [
    {name: 'regular', parameters: normalized, response: {type: 'INTEGER'}},
    {name: 'gateway', parameters: normalized}, {name: 'dual', parameters: {type: 'NUMBER'}},
  ]}, {googleSearch: {}}]);
  assert.equal(params.type, 'object');
});

test('Agy unwraps UTF-8 SSE chunks and aggregates candidates across nonstream events', async () => {
  const first = {candidates: [{index: 0, content: {role: 'model', parts: [{text: '안녕'}]}}]};
  const last = {modelVersion: 'test', responseId: 'response-1',
    candidates: [{index: 0, finishReason: 'STOP', content: {parts: [{text: '!'}]}}],
    usageMetadata: {totalTokenCount: 4}};
  const wire = event({response: first, traceId: 'trace'}) + event({response: last});
  const unwrapped = 'data: ' + JSON.stringify(first) + '\n\ndata: ' + JSON.stringify(last) + '\n\n';
  assert.equal(unwrapAgySse(wire), unwrapped);
  const aggregate = aggregateAgySse(wire);
  assert.deepEqual(aggregate.response.candidates, [{index: 0, finishReason: 'STOP',
    content: {role: 'model', parts: [{text: '안녕'}, {text: '!'}]}}]);
  assert.equal(aggregate.metadata.traceId, 'trace');
  assert.equal(aggregate.metadata.finishReason, 'STOP');
  assert.deepEqual(aggregate.metadata.usages, [{totalTokenCount: 4}]);
  const buffer = new TextEncoder().encode(wire);
  const split = buffer.findIndex(byte => byte >= 128) + 1;
  const source = new ReadableStream<Uint8Array>({start(controller) {
    controller.enqueue(buffer.subarray(0, split));
    controller.enqueue(buffer.subarray(split));
    controller.close();
  }});
  let completed = false;
  const output = observeAgyResponseBody(source, new AbortController().signal, metadata => {
    completed = metadata.completionObserved === true;
    assert.equal(metadata.responseId, 'response-1');
    return null;
  }, performance.now());
  assert.equal(await new Response(output).text(), unwrapped);
  assert.equal(completed, true);
  assert.equal(source.locked, false);
});


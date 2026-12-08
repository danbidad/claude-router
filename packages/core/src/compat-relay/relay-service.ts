import {fetchWithSystemProxy} from '@ccr/core/proxy/system-proxy-fetch';
import {dirname} from 'node:path';
import {AccountRegistry} from './account-registry';
import {streamedAccountErrorStatus} from './account-attempt';
import {AccountRouter} from './account-router';
import {AccountRoutingStore} from './account-routing-store';
import {credentialPath} from './account-provider';
import {createAgyCredentialLoader, loadCurrentAgyCredentials} from './agy-auth';
import {aggregateAgySse, createAgyUpstreamRequest, parseGeminiRoute} from './agy-compat';
import {agyQuotas, retrieveAgyQuota} from './agy-quota';
import {createCodexCredentialLoader, defaultCodexAuthPath, loadCodexInstallationId, loadCurrentCodexCredentials} from './codex-auth';
import {aggregateCodexSse, createCodexUpstreamRequest} from './codex-compat';
import {fetchCodexQuota} from './codex-quota';
import {QuotaMonitor} from './quota-monitor';
import {RateLimitInvestigator} from './rate-limit-investigator';
import {fetchAccountResponse, holdRelayLease, probeSse, RelayAccountFailure, withRelayAccount, type RelayAttempt} from './relay-account';
import {asObject, observeAgyResponseBody, observeResponseBody, readRelayText, stringValue} from './relay-response-observer';
import type {CompatAccountSnapshot, CompatProvider, CompatQuotaObservation, CompatRelayConfig, RegisteredCompatAccount} from './types';

const agyUrl = 'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse';
const codexUrl = 'https://chatgpt.com/backend-api/codex/responses';

const geminiErrorResponse = (code: number, status: string, message: string) => Response.json({error: {code, message, status}}, {status: code});
const errorResponse = (status: number, type: string, message: string) => Response.json({error: {type, message}}, {status});
const agyStatuses: Record<number, string> = {400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND', 405: 'UNIMPLEMENTED', 429: 'RESOURCE_EXHAUSTED', 499: 'CANCELLED', 502: 'INTERNAL', 503: 'UNAVAILABLE'};
const codexStatuses: Record<number, string> = {400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error',
  405: 'invalid_request_error', 429: 'rate_limit_error', 499: 'request_cancelled', 503: 'configuration_error'};

function protocolError(provider: CompatProvider, status: number, message = 'CLI account request failed'): Response {
  return provider === 'agy'
    ? geminiErrorResponse(status, agyStatuses[status] ?? 'INTERNAL', message)
    : errorResponse(status, codexStatuses[status] ?? 'api_error', message);
}

function responseHeaders(response: Response) {
  const headers = new Headers(response.headers);
  for (const name of ['connection', 'transfer-encoding', 'content-encoding', 'content-length', 'content-disposition',
    'keep-alive', 'trailer', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'set-cookie']) headers.delete(name);
  for (const name of [...headers.keys()]) {
    if (/^x-codex-(primary|secondary)-/.test(name)) headers.delete(name);
  }
  return headers;
}

function codexClientSession(headers: Headers, body: Record<string, unknown>) {
  const client = asObject(body.client_metadata);
  const rawTurn = headers.get('x-codex-turn-metadata') ?? stringValue(client?.['x-codex-turn-metadata']);
  let turn: Record<string, unknown> | null = null;
  if (rawTurn) {
    try { turn = asObject(JSON.parse(rawTurn)); } catch { /* Optional metadata. */ }
  }
  return [headers.get('x-session-id'), headers.get('session-id'), client?.session_id, turn?.session_id,
    headers.get('thread-id'), client?.thread_id, turn?.thread_id].map(value => stringValue(value)?.trim()).find(Boolean);
}

export interface CompatRelayService {
  handleAgyRequest(request: Request, parsedBody?: unknown): Promise<Response>;
  handleCodexRequest(request: Request, parsedBody?: unknown): Promise<Response>;
  getAccountSnapshots(): Promise<CompatAccountSnapshot[]>;
  probeAccountQuota(provider: CompatProvider, accountName: string): Promise<CompatQuotaObservation[]>;
  close(): Promise<void>;
}

export function createCompatRelayService(config: CompatRelayConfig = {}): CompatRelayService {
  const fetcher = config.fetch ?? fetchWithSystemProxy;
  const registry = new AccountRegistry(config.accountsFile);
  const router = new AccountRouter(registry, new AccountRoutingStore(config.routingStorePath, undefined, config.readOnlyRoutingStore));
  const agyUpstream = new URL(config.agyUpstreamUrl ?? agyUrl);
  const codexUpstream = new URL(config.codexUpstreamUrl ?? codexUrl);
  const agyQuotaUrl = new URL(config.agyQuotaUrl ?? '/v1internal:retrieveUserQuotaSummary', agyUpstream);
  const project = config.agyProject ?? 'aicode-consumers';
  const defaultAgy = config.loadCurrentAgyCredentials ?? (config.agyAuthPath || config.refreshAgyCredentials
    ? createAgyCredentialLoader({authPath: config.agyAuthPath, refresh: config.refreshAgyCredentials}) : loadCurrentAgyCredentials);
  const defaultCodex = config.loadCurrentCodexCredentials ?? (config.codexAuthPath || config.refreshCodexCredentials
    ? createCodexCredentialLoader({authPath: config.codexAuthPath, refresh: config.refreshCodexCredentials}) : loadCurrentCodexCredentials);
  const agyLoaders = new Map<string, ReturnType<typeof createAgyCredentialLoader>>();
  const codexLoaders = new Map<string, ReturnType<typeof createCodexCredentialLoader>>();
  const installationIds = new Map<string, string>();
  const shutdown = new AbortController();
  const handling = new Set<Promise<Response>>();
  let closing: Promise<void> | undefined;

  function loadAgy(account?: RegisteredCompatAccount) {
    if (!account) return defaultAgy();
    const path = credentialPath(account);
    let load = agyLoaders.get(path);
    if (!load) {
      load = createAgyCredentialLoader({authPath: path, refresh: config.refreshAgyCredentials});
      agyLoaders.set(path, load);
    }
    return load();
  }

  function loadCodex(account?: RegisteredCompatAccount) {
    if (!account) return defaultCodex();
    const path = credentialPath(account);
    let load = codexLoaders.get(path);
    if (!load) {
      load = createCodexCredentialLoader({authPath: path, refresh: config.refreshCodexCredentials});
      codexLoaders.set(path, load);
    }
    return load();
  }

  function installationId(account?: RegisteredCompatAccount) {
    if (config.codexInstallationId) return config.codexInstallationId;
    const path = account ? credentialPath(account) : config.codexAuthPath ?? defaultCodexAuthPath();
    let id = installationIds.get(path);
    if (!id) {
      id = loadCodexInstallationId(path);
      installationIds.set(path, id);
    }
    return id;
  }

  async function probe(account: RegisteredCompatAccount): Promise<CompatQuotaObservation[]> {
    if (account.provider === 'codex') return fetchCodexQuota(account, config.codexQuota);
    const {authToken} = await loadAgy(account);
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(10_000)]);
    const snapshot = await retrieveAgyQuota((input, init) => fetchAccountResponse(fetcher, input, {...init, signal}),
      agyQuotaUrl, {authToken, project});
    return agyQuotas(snapshot);
  }

  const quotaMonitor = new QuotaMonitor({router, probeAccountQuota: probe});
  const investigator = new RateLimitInvestigator({router, quotaMonitor});
  router.attachAutomation({quotaMonitor, investigator});

  async function send(request: Request, provider: CompatProvider, parsedBody?: unknown): Promise<Response> {
    if (shutdown.signal.aborted) return protocolError(provider, 503, 'Compatibility relay is closed');
    if (request.method !== 'POST') return protocolError(provider, 405, 'Method not allowed');
    const pathname = new URL(request.url).pathname;
    const route = provider === 'agy' ? parseGeminiRoute(pathname.replace(/^\/_ccr\/compat\/agy(?=\/)/, '')) : null;
    if (provider === 'agy' && !route) return protocolError(provider, 404, 'Unknown Gemini endpoint');
    const signal = AbortSignal.any([request.signal, shutdown.signal]);
    if (signal.aborted) return protocolError(provider, 499);
    let body = asObject(parsedBody);
    if (parsedBody === undefined) {
      try {
        body = asObject(JSON.parse(await readRelayText(new Response(request.body), signal)));
      } catch {
        if (signal.aborted) return protocolError(provider, 499);
      }
    }
    if (!body) return protocolError(provider, 400, 'A JSON object is required');
    if (provider === 'codex' && !stringValue(body.model)?.trim()) return protocolError(provider, 400, 'model is required');
    const stream = route?.stream ?? (body.stream === true);

    async function attemptRequest(attempt?: RelayAttempt): Promise<Response> {
      const headers = new Headers(request.headers);
      if (attempt?.upstreamSessionId) headers.set('x-session-id', attempt.upstreamSessionId);
      const load = <T>(loader: () => Promise<T>) => attempt ? attempt.load(loader)
        : loader().catch(() => { throw new RelayAccountFailure(503); });
      const startedAt = performance.now();
      const upstream = route
        ? createAgyUpstreamRequest(headers, body, route.model, {...await load(() => loadAgy(attempt?.account)), project})
        : createCodexUpstreamRequest(headers, body, {...await load(() => loadCodex(attempt?.account)),
          installationId: installationId(attempt?.account)});
      const url = route ? agyUpstream : codexUpstream;
      const init: RequestInit = {method: 'POST', headers: upstream.headers, body: JSON.stringify(upstream.body), signal};
      const response = attempt ? await attempt.fetch(url, init) : await fetchAccountResponse(fetcher, url, init);
      const outputHeaders = responseHeaders(response);
      if (!response.ok || !response.body) return new Response(response.body, {status: response.status, headers: outputHeaders});

      const isSse = response.headers.get('content-type')?.includes('text/event-stream') ??
        (route !== null || stream);
      const checked = !attempt && isSse ? await probeSse(response, true, signal) : response;
      if (route && isSse && !stream) {
        const result = aggregateAgySse(await readRelayText(checked, signal));
        if (result.metadata.errorType) {
          const status = result.metadata.errorCode ?? 502;
          return geminiErrorResponse(status >= 400 && status <= 599 ? status : 502, result.metadata.errorType,
            result.metadata.errorMessage ?? 'Agy upstream error');
        }
        attempt?.observeResult(Object.keys(result.response).length > 1);
        outputHeaders.set('content-type', 'application/json');
        return Response.json(result.response, {status: response.status, headers: outputHeaders});
      }
      if (provider === 'codex' && isSse && !stream) {
        const result = aggregateCodexSse(await readRelayText(checked, signal));
        if (result.error) {
          const {errorType, errorCode, errorMessage} = result.error;
          const code = Number(errorCode);
          const status = Number.isInteger(code) && code >= 400 && code <= 599
            ? code : streamedAccountErrorStatus({error: {type: errorType, code: errorCode, message: errorMessage}}) ?? 502;
          return errorResponse(status, errorType, errorMessage ?? 'Codex upstream error');
        }
        attempt?.observeResult(Boolean(result.response));
        if (!result.response) return protocolError('codex', 502, 'Codex upstream returned no response');
        outputHeaders.set('content-type', 'application/json');
        return Response.json(result.response, {status: response.status, headers: outputHeaders});
      }

      const wrapped = route && isSse
        ? observeAgyResponseBody(checked.body!, signal, (metadata, _bytes, _ttft, aborted) => {
          attempt?.observeResult(!aborted && !metadata.errorType && metadata.completionObserved === true);
          return null;
        }, startedAt)
        : observeResponseBody(checked.body!, isSse, signal, (metadata, _bytes, _ttft, aborted) => {
          attempt?.observeResult(!aborted && !metadata.errorType && (!isSse || metadata.completionObserved === true));
        }, startedAt);
      if (isSse) outputHeaders.set('content-type', 'text/event-stream');
      return new Response(wrapped, {status: response.status, headers: outputHeaders});
    }

    try {
      return await withRelayAccount(router, fetcher, provider, request, stream, status => protocolError(provider, status),
        async attempt => {
          const response = await attemptRequest(attempt);
          if (attempt || !response.body) return response;
          return holdRelayLease(response, signal, {release() {}, async recordSuccess() {}}, () => false);
        }, provider === 'codex' ? codexClientSession(request.headers, body) : undefined, signal);
    } catch (error) {
      if (signal.aborted) return protocolError(provider, 499);
      if (error instanceof RelayAccountFailure) return protocolError(provider, error.status);
      return protocolError(provider, 502, 'CLI upstream request failed');
    }
  }

  function track(request: Request, provider: CompatProvider, parsedBody?: unknown): Promise<Response> {
    const pending = send(request, provider, parsedBody);
    handling.add(pending);
    return pending.finally(() => { handling.delete(pending); });
  }

  return {
    handleAgyRequest: (request, body) => track(request, 'agy', body),
    handleCodexRequest: (request, body) => track(request, 'codex', body),
    async getAccountSnapshots() {
      shutdown.signal.throwIfAborted();
      return router.snapshot();
    },
    async probeAccountQuota(provider, accountName) {
      shutdown.signal.throwIfAborted();
      const accounts = registry.list(provider);
      const account = accounts.find(item => item.name === accountName);
      if (account) {
        const result = await quotaMonitor.probeNow(account);
        if (!result.ok) throw new Error(result.error);
        return result.quotas;
      }
      if (accounts.length || accountName !== 'local') throw new Error('CLI account not found');
      if (provider === 'codex') {
        return fetchCodexQuota({provider, registryProvider: 'codex', name: 'local', cliEnabled: true,
          home: dirname(config.codexAuthPath ?? defaultCodexAuthPath())}, config.codexQuota);
      }
      const {authToken} = await defaultAgy();
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(10_000)]);
      return agyQuotas(await retrieveAgyQuota((input, init) => fetchAccountResponse(fetcher, input, {...init, signal}),
        agyQuotaUrl, {authToken, project}));
    },
    close() {
      return closing ??= (async () => {
        shutdown.abort(new Error('Compatibility relay closed'));
        await Promise.allSettled(handling);
        await investigator.drain();
        await quotaMonitor.drain();
        await router.close();
      })();
    },
  };
}


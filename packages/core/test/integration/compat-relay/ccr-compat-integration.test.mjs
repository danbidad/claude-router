import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { antigravityDefaultBaseUrl } from "@ccr/core/agents/local-providers/antigravity.ts";
import { codexDefaultBaseUrl } from "@ccr/core/agents/local-providers/codex.ts";
import { getLocalAgentProviderCandidates, importLocalAgentProvider } from "@ccr/core/agents/local-providers/service.ts";
import { localAgentProviderApiKey } from "@ccr/core/agents/local-providers/shared.ts";
import { createDefaultAppConfig } from "@ccr/core/config/default-config.ts";
import { createCompatRelayService } from "@ccr/core/compat-relay/relay-service.ts";
import {
  getCompatAccounts,
  setCompatAccountEnabled,
  upsertCompatAccount
} from "@ccr/core/compat-relay/account-management.ts";
import { compileCoreGatewayConfig } from "@ccr/core/gateway/core-runtime/config-compiler.ts";
import { createGatewayPlugin } from "@ccr/core/gateway/core-runtime/router-plugin.ts";
import { coreGatewayAuthHeader } from "@ccr/core/gateway/internal/shared.ts";

test("compat OAuth providers compile to authenticated loopback routes while ordinary API keys stay remote", async (t) => {
  // Contract: the CCR compiler routes only imported Antigravity/Codex OAuth traffic through its loopback relay, authenticates it with the core token, and leaves ordinary API-key providers untouched. The local OAuth import contract also forbids a second static Codex OAuth hook.
  withTemporaryEnvironment(t);
  const config = createDefaultAppConfig();
  config.Providers = [
    {
      api_base_url: antigravityDefaultBaseUrl,
      api_key: localAgentProviderApiKey,
      id: "antigravity-oauth",
      models: ["gemini-4-neon"],
      name: "Antigravity OAuth",
      type: "gemini_generate_content"
    },
    {
      api_base_url: codexDefaultBaseUrl,
      api_key: localAgentProviderApiKey,
      id: "codex-oauth",
      models: ["gpt-5"],
      name: "Codex OAuth",
      type: "openai_responses"
    },
    {
      api_base_url: "https://generativelanguage.googleapis.com/v1beta",
      api_key: "ordinary-google-api-key",
      id: "google-api-key",
      models: ["gemini-2.5-pro"],
      name: "Google API Key",
      type: "gemini_generate_content"
    },
    {
      api_base_url: "https://api.openai.com/v1",
      api_key: "ordinary-openai-api-key",
      id: "openai-api-key",
      models: ["gpt-5-mini"],
      name: "OpenAI API Key",
      type: "openai_responses"
    }
  ];
  config.providerPlugins = [
    {
      compatRelay: { provider: "agy" },
      enabled: true,
      key: "ccr-local-agent-antigravity-oauth",
      providerName: "Antigravity OAuth"
    },
    {
      codexOauth: { accessToken: "stale-static-codex-token", required: true },
      compatRelay: { provider: "codex" },
      enabled: true,
      key: "ccr-local-agent-codex-oauth",
      providerName: "Codex OAuth"
    }
  ];

  const compiled = await compileCoreGatewayConfig(config, "trace-token", "billing-token", "core-token", undefined, undefined, {
    runtimeHost: "0.0.0.0",
    runtimePort: 4321
  });
  const findProvider = (id) => compiled.providers.find((provider) => provider.name === id);
  const agy = findProvider("antigravity-oauth");
  const codex = findProvider("codex-oauth");
  assert.ok(agy);
  assert.ok(codex);
  assert.equal(agy.baseurl, "http://127.0.0.1:4321/_ccr/compat/agy");
  assert.equal(agy.apikey, "core-token");
  assert.equal(codex.baseurl, "http://127.0.0.1:4321/_ccr/compat/codex");
  assert.equal(codex.apikey, "core-token");
  assert.equal(findProvider("google-api-key::gemini_generate_content").baseurl, "https://generativelanguage.googleapis.com");
  assert.equal(findProvider("google-api-key::gemini_generate_content").apikey, "ordinary-google-api-key");
  assert.equal(findProvider("openai-api-key").baseurl, "https://api.openai.com/v1");
  assert.equal(findProvider("openai-api-key").apikey, "ordinary-openai-api-key");
  const codexPlugin = compiled.providerPlugins.find((plugin) => plugin.key === "ccr-local-agent-codex-oauth");
  assert.ok(codexPlugin);
  assert.equal("codexOauth" in codexPlugin, false);
  assert.equal(codexPlugin.auth, undefined);
  const routerPlugin = compiled.plugins.find((plugin) => plugin.key === "ccr-router");
  assert.equal(routerPlugin.config.compatBase, "http://127.0.0.1:4321/_ccr/compat");
});

test("local provider discovery is async and imports registered Antigravity and Codex accounts as compat relay providers", async (t) => {
  // Contract: async local-provider discovery must recognize accounts from the shared registry even without desktop OAuth files; registered Codex imports retain only the compatRelay binding and no static OAuth hooks.
  const home = withTemporaryEnvironment(t);
  const registryFile = process.env.AI_ACCOUNTS_FILE;
  writeRegistry(registryFile, [
    { provider: "antigravity", name: "agy-test", home: path.join(home, "agy-home"), enabled: true },
    { provider: "codex", name: "codex-test", home: path.join(home, "codex-home"), enabled: true }
  ]);

  const pendingCandidates = getLocalAgentProviderCandidates();
  assert.equal(typeof pendingCandidates?.then, "function");
  const candidates = await pendingCandidates;
  assert.ok(candidates.some((candidate) => candidate.id === "antigravity" && candidate.status === "available"));
  assert.ok(candidates.some((candidate) => candidate.id === "codex-api" && candidate.status === "available"));

  const agyImport = await importLocalAgentProvider({ id: "antigravity" });
  const codexImport = await importLocalAgentProvider({ id: "codex-api" });
  assert.equal(agyImport.providerPlugins.find((plugin) => plugin.compatRelay)?.compatRelay.provider, "agy");
  assert.equal(codexImport.providerPlugins.length, 1);
  assert.deepEqual(codexImport.providerPlugins[0].compatRelay, { provider: "codex" });
  assert.equal("codexOauth" in codexImport.providerPlugins[0], false);
});

test("compat provider hooks preserve client sessions and replace per-protocol auth with the core token", async (t) => {
  // Contract: only requests aimed at the configured loopback relay get internal credentials; the caller's session ID must survive protocol conversion so account affinity continues across turns.
  withTemporaryEnvironment(t);
  const config = createDefaultAppConfig();
  const compiled = await compileCoreGatewayConfig(config, "trace-token", "billing-token", "core-token", undefined, undefined, {
    runtimeHost: "127.0.0.1",
    runtimePort: 4321
  });
  const routerPluginConfig = compiled.plugins.find((plugin) => plugin.key === "ccr-router").config;
  const plugin = await createGatewayPlugin({ plugin: { config: routerPluginConfig } });
  const hook = plugin.providerHooks.find((candidate) => candidate.key === "ccr-compat-relay-headers");
  assert.ok(hook);

  for (const [provider, urlTail, authHeader, expectedAuth] of [
    ["agy", "/v1/models/gemini-4-neon:generateContent", "x-goog-api-key", "core-token"],
    ["codex", "/v1/responses", "authorization", "Bearer core-token"]
  ]) {
    const sessionId = `${provider}-session-42`;
    const result = hook.transformRequest({
      request: { headers: { "x-session-id": sessionId } },
      upstreamRequest: {
        body: { model: "test-model" },
        headers: { "content-type": "application/json", [authHeader]: "stale-provider-token", "x-session-id": "old-session" },
        method: "POST",
        url: `${routerPluginConfig.compatBase}/${provider}${urlTail}`
      }
    });
    assert.equal(result.ok, true);
    assert.equal(result.value.headers[authHeader], expectedAuth);
    assert.equal(result.value.headers["x-session-id"], sessionId);
    assert.equal(result.value.headers["content-type"], "application/json");
  }
});

test("real CCR relay routes reject missing auth and return protocol errors after authenticated delegation", async (t) => {
  // Contract: the router plugin owns both relay endpoints, rejects callers without the core token, and delegates authorized requests to the provider service; GET is intentionally unsupported by that service and gives a deterministic protocol 405 without network access.
  withTemporaryEnvironment(t);
  const config = createDefaultAppConfig();
  const compiled = await compileCoreGatewayConfig(config, "trace-token", "billing-token", "core-token", undefined, undefined, {
    runtimeHost: "127.0.0.1",
    runtimePort: 4321
  });
  const plugin = await createGatewayPlugin({
    plugin: { config: compiled.plugins.find((entry) => entry.key === "ccr-router").config }
  });
  const routes = new Map(plugin.httpRoutes.filter((route) => route.key.startsWith("ccr-compat-relay-")).map((route) => [route.key, route]));
  assert.equal(routes.size, 2);
  const server = createServer(async (request, response) => {
    const provider = request.url?.includes("/codex/") ? "codex" : "agy";
    const route = routes.get(`ccr-compat-relay-${provider}`);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readIncomingBody(request);
    await route.handler({
      request: { body, headers: request.headers, method: request.method, raw: request, url: request.url },
      reply: makeGatewayReply(response)
    });
  });
  const baseUrl = await listen(server);
  t.after(() => close(server));

  for (const provider of ["agy", "codex"]) {
    const routePath = `/_ccr/compat/${provider}/v1/models/test:generateContent`;
    const unauthenticated = await fetch(`${baseUrl}${routePath}`);
    assert.equal(unauthenticated.status, 401, provider);

    const authVariants = provider === "agy"
      ? [{ [coreGatewayAuthHeader]: "core-token" }, { "x-goog-api-key": "core-token" }]
      : [{ [coreGatewayAuthHeader]: "core-token" }, { authorization: "Bearer core-token" }];
    for (const headers of authVariants) {
      const delegated = await fetch(`${baseUrl}${routePath}`, { headers });
      assert.equal(delegated.status, 405, `${provider} ${JSON.stringify(headers)}`);
      const payload = await delegated.json();
      assert.match(JSON.stringify(payload), /Method not allowed/);
    }
  }

  // Contract: the authenticated Codex gateway route must aggregate mocked upstream SSE into Responses JSON for a nonstream caller and must send the CLI's required streaming wire contract upstream.
  const accountHome = path.join(process.env.CCR_INTERNAL_HOME_DIR, "codex-route-account");
  mkdirSync(accountHome, { recursive: true });
  writeFileSync(path.join(accountHome, "auth.json"), JSON.stringify({ tokens: { access_token: "route-account-token", account_id: "route-account-id" } }));
  writeRegistry(process.env.AI_ACCOUNTS_FILE, [
    { provider: "codex", name: "codex-route", home: accountHome, enabled: true }
  ]);
  const terminal = { id: "route-response", object: "response", status: "completed", output: [{ id: "route-message", type: "message" }] };
  const upstreamFetch = globalThis.fetch;
  let upstreamBody;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== "https://chatgpt.com/backend-api/codex/responses") {
      return upstreamFetch(input, init);
    }
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer route-account-token");
    assert.equal(new Headers(init?.headers).get("chatgpt-account-id"), "route-account-id");
    assert.equal(new Headers(init?.headers).get("accept"), "text/event-stream");
    upstreamBody = JSON.parse(String(init?.body));
    return new Response(`data: ${JSON.stringify({ type: "response.completed", response: terminal })}\n\n`, {
      headers: { "content-type": "text/event-stream" }
    });
  };
  t.after(() => { globalThis.fetch = upstreamFetch; });

  const codexResponse = await upstreamFetch(`${baseUrl}/_ccr/compat/codex/responses`, {
    body: JSON.stringify({ input: "hello", model: "gpt-test", stream: false }),
    headers: { [coreGatewayAuthHeader]: "core-token", "content-type": "application/json", "session-id": "route-session" },
    method: "POST"
  });
  const codexResponseText = await codexResponse.text();
  assert.equal(codexResponse.status, 200, codexResponseText);
  assert.match(codexResponse.headers.get("content-type") ?? "", /application\/json/);
  assert.deepEqual(JSON.parse(codexResponseText), terminal);
  assert.equal(upstreamBody.stream, true);
  assert.equal(upstreamBody.store, false);
});

test("compat account administration returns and updates snapshots in the configured account registry", async (t) => {
  // Contract: account management must report the active registry path/existence and reflect atomic upsert and enable changes in returned snapshots; use an isolated file so tests cannot touch a user's real CLI registry.
  const home = withTemporaryEnvironment(t);
  const registryFile = process.env.AI_ACCOUNTS_FILE;
  const initial = await getCompatAccounts();
  assert.equal(initial.accountsFile, registryFile);
  assert.equal(initial.exists, false);
  assert.deepEqual(initial.accounts, []);

  const account = await upsertCompatAccount({
    provider: "agy",
    name: "admin-test",
    home: path.join(home, "agy-home")
  });
  assert.equal(account.exists, true);
  assert.equal(account.accounts.length, 1);
  assert.equal(account.accounts[0].provider, "agy");
  assert.equal(account.accounts[0].registryProvider, "antigravity");
  assert.equal(account.accounts[0].cliEnabled, true);

  const disabled = await setCompatAccountEnabled({ provider: "agy", name: "admin-test", enabled: false });
  assert.equal(disabled.accounts.length, 1);
  assert.equal(disabled.accounts[0].cliEnabled, false);
  const enabled = await setCompatAccountEnabled({ provider: "agy", name: "admin-test", enabled: true });
  assert.equal(enabled.accounts[0].cliEnabled, true);
});

test("compat relay uses a registered Antigravity OAuth file and mocked upstream transport", async (t) => {
  // Contract: a registered account's OAuth file supplies the bearer token for the real relay request, while its client session reaches the Antigravity conversation labels; the fake transport keeps this integration test offline.
  const home = withTemporaryEnvironment(t);
  const registryFile = process.env.AI_ACCOUNTS_FILE;
  const accountHome = path.join(home, "agy-account");
  const authFile = path.join(accountHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  mkdirSync(path.dirname(authFile), { recursive: true });
  writeFileSync(authFile, JSON.stringify({ token: { access_token: "agy-account-token", expiry: "2099-01-01T00:00:00.000Z" } }));
  writeRegistry(registryFile, [{ provider: "antigravity", name: "agy-primary", home: accountHome, enabled: true }]);

  const upstreamCalls = [];
  const service = createCompatRelayService({
    accountsFile: registryFile,
    agyProject: "test-project",
    agyUpstreamUrl: "https://upstream.example.test/v1internal:streamGenerateContent?alt=sse",
    fetch: async (input, init) => {
      upstreamCalls.push({
        body: JSON.parse(String(init.body)),
        headers: Object.fromEntries(new Headers(init.headers)),
        url: String(input)
      });
      return new Response(`data: ${JSON.stringify({ response: { candidates: [{ index: 0, content: { parts: [{ text: "offline answer" }] } }] } })}\n\n`, {
        headers: { "content-type": "text/event-stream" }
      });
    },
    routingStorePath: ":memory:"
  });
  t.after(() => service.close());

  const request = () => service.handleAgyRequest(new Request("http://ccr.local/_ccr/compat/agy/v1/models/gemini-4-neon:generateContent", {
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
    headers: { "content-type": "application/json", "x-session-id": "agy-client-session" },
    method: "POST"
  }));
  for (let index = 0; index < 2; index += 1) {
    const response = await request();
    const responseBody = await response.text();
    assert.equal(response.status, 200, responseBody);
    assert.equal(JSON.parse(responseBody).candidates[0].content.parts[0].text, "offline answer");
  }
  assert.equal(upstreamCalls.length, 2);
  assert.equal(upstreamCalls[0].url, "https://upstream.example.test/v1internal:streamGenerateContent?alt=sse");
  assert.equal(upstreamCalls[0].headers.authorization, "Bearer agy-account-token");
  assert.equal(upstreamCalls[0].body.project, "test-project");
  const upstreamSessionIds = upstreamCalls.map((call) => call.body.request.labels.last_execution_id);
  assert.match(upstreamSessionIds[0], /^[a-f0-9-]{36}$/i);
  assert.equal(upstreamSessionIds[1], upstreamSessionIds[0]);
});

function withTemporaryEnvironment(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ccr-compat-relay-integration-"));
  const names = ["AI_ACCOUNTS_FILE", "CCR_INTERNAL_HOME_DIR", "CODEX_HOME", "HOME", "USERPROFILE"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.AI_ACCOUNTS_FILE = path.join(root, "accounts.json");
  process.env.CCR_INTERNAL_HOME_DIR = root;
  process.env.CODEX_HOME = path.join(root, "codex-home");
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  t.after(() => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeRegistry(file, accounts) {
  writeFileSync(file, JSON.stringify({ version: 1, accounts }, null, 2));
}

function makeGatewayReply(raw) {
  return {
    hijack() {},
    raw,
    code(status) {
      return {
        send(payload) {
          raw.statusCode = status;
          raw.setHeader("content-type", "application/json");
          raw.end(JSON.stringify(payload));
          return payload;
        }
      };
    }
  };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function readIncomingBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

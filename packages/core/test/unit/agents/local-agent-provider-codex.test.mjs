import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  attachCodexRateLimitResetCreditDetails,
  codexCandidate,
  codexDefaultBaseUrl,
  codexModelCatalogFromPayloadForTest,
  codexProviderAccountConfig,
  codexRateLimitResetCreditDetails,
  importCodexProvider,
  normalizeCodexProviderAccountConfig,
  readCodexLocalModelCatalog
} from "@ccr/core/agents/local-providers/codex.ts";
import { localAgentProviderApiKey } from "@ccr/core/agents/local-providers/shared.ts";

function withCodexEnvironment(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ccr-local-codex-catalog-"));
  const names = ["AI_ACCOUNTS_FILE", "CCR_INTERNAL_HOME_DIR", "CODEX_HOME", "HOME", "USERPROFILE"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.AI_ACCOUNTS_FILE = path.join(root, "accounts.json");
  process.env.CCR_INTERNAL_HOME_DIR = root;
  process.env.CODEX_HOME = path.join(root, "codex-home");
  delete process.env.HOME;
  delete process.env.USERPROFILE;
  t.after(() => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeCodexRegistry(file, accounts) {
  writeFileSync(file, JSON.stringify({ version: 1, accounts }, null, 2));
}

function writeCodexCache(file, models) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ models }, null, 2));
}

test("Codex provider account config includes manual reset meter", () => {
  const config = codexProviderAccountConfig();
  const usageConnector = config.connectors.find((connector) => connector.type === "http-json" && connector.endpoint.endsWith("/wham/usage"));
  assert.ok(usageConnector);

  const meters = usageConnector.mapping.meters;
  const manualResetMeter = meters.find((meter) => meter.id === "codex_manual_resets");
  assert.ok(manualResetMeter);
  assert.equal(manualResetMeter.label, "Manual resets");
  assert.equal(manualResetMeter.unit, "resets");
  assert.equal(manualResetMeter.window, "manual-reset");
  assert.ok(Array.isArray(manualResetMeter.remaining));
  assert.ok(manualResetMeter.remaining.includes("$.resetsAvailable"));
  assert.ok(manualResetMeter.remaining.includes("$.availableRateLimitResetCount"));
  assert.ok(manualResetMeter.remaining.includes("$.rate_limit_reset_credits.available_count"));
  assert.ok(manualResetMeter.remaining.includes("$.rate_limit.manual_resets.remaining"));
  assert.equal(manualResetMeter.remaining.at(-1), 0);
  assert.ok(Array.isArray(manualResetMeter.resetAt));
  assert.ok(manualResetMeter.resetAt.includes("$.resetExpires"));
  assert.ok(manualResetMeter.resetAt.includes("$.expires_at"));
  assert.ok(manualResetMeter.resetAt.includes("$.rate_limit.manual_resets.expires_at"));
  assert.ok(manualResetMeter.resetAt.includes("$.manual_resets.reset_at"));

  const resetCreditsConnector = config.connectors.find((connector) => connector.type === "http-json" && connector.endpoint.endsWith("/wham/rate-limit-reset-credits"));
  assert.ok(resetCreditsConnector);
  const resetCreditsMeter = resetCreditsConnector.mapping.meters.find((meter) => meter.id === "codex_manual_resets");
  assert.ok(resetCreditsMeter);
  assert.deepEqual(resetCreditsMeter.remaining, ["$.available_count", "$.rate_limit_reset_credits.available_count", 0]);
});

test("Codex quota meters accept reset_at and resets_at usage shapes", () => {
  const config = codexProviderAccountConfig();
  const usageConnector = config.connectors.find((connector) => connector.type === "http-json" && connector.endpoint.endsWith("/wham/usage"));
  const primaryQuota = usageConnector.mapping.meters.find((meter) => meter.id === "codex_primary_quota");
  const secondaryQuota = usageConnector.mapping.meters.find((meter) => meter.id === "codex_secondary_quota");

  assert.ok(Array.isArray(primaryQuota.resetAt));
  assert.ok(primaryQuota.resetAt.includes("$.rate_limit.primary_window.reset_at"));
  assert.ok(primaryQuota.resetAt.includes("$.rate_limit.primary_window.resets_at"));
  assert.ok(primaryQuota.resetAt.includes("$.rate_limits.primary.resets_at"));
  assert.ok(Array.isArray(secondaryQuota.resetAt));
  assert.ok(secondaryQuota.resetAt.includes("$.rate_limit.secondary_window.reset_at"));
  assert.ok(secondaryQuota.resetAt.includes("$.rate_limit.secondary_window.resets_at"));
  assert.ok(secondaryQuota.resetAt.includes("$.rate_limits.secondary.resets_at"));
});

test("Codex local provider account config upgrades persisted usage mapping", () => {
  const oldAccount = JSON.parse(JSON.stringify(codexProviderAccountConfig()));
  oldAccount.refreshIntervalMs = 45000;
  const usageConnector = oldAccount.connectors.find((connector) => connector.type === "http-json" && connector.endpoint.endsWith("/wham/usage"));
  const manualResetMeter = usageConnector.mapping.meters.find((meter) => meter.id === "codex_manual_resets");
  manualResetMeter.remaining = manualResetMeter.remaining.filter((path) => path !== "$.rate_limit_reset_credits.available_count");

  const provider = normalizeCodexProviderAccountConfig({
    account: oldAccount,
    api_base_url: codexDefaultBaseUrl,
    api_key: localAgentProviderApiKey,
    models: ["gpt-5-codex"],
    name: "Codex API",
    protocol: "openai_responses"
  });

  const upgradedUsageConnector = provider.account.connectors.find((connector) => connector.type === "http-json" && connector.endpoint.endsWith("/wham/usage"));
  const upgradedResetCreditsConnector = provider.account.connectors.find((connector) => connector.type === "http-json" && connector.endpoint.endsWith("/wham/rate-limit-reset-credits"));
  const upgradedManualResetMeter = upgradedUsageConnector.mapping.meters.find((meter) => meter.id === "codex_manual_resets");
  assert.equal(provider.account.refreshIntervalMs, 45000);
  assert.ok(upgradedResetCreditsConnector);
  assert.ok(upgradedManualResetMeter.remaining.includes("$.rate_limit_reset_credits.available_count"));
});

test("Codex local provider config preserves imported GPT-5 context metadata", () => {
  const provider = normalizeCodexProviderAccountConfig({
    api_base_url: codexDefaultBaseUrl,
    api_key: localAgentProviderApiKey,
    modelMetadata: {
      "custom-model": {
        contextWindow: 64000,
        maxContextWindow: 64000
      },
      "gpt-5-codex": {
        contextWindow: 640000,
        maxContextWindow: 720000
      },
      "gpt-5.6-sol": {
        contextWindow: 1050000,
        maxContextWindow: 1050000
      }
    },
    models: ["gpt-5-codex", "gpt-5.5", "gpt-5.6-sol", "custom-model"],
    name: "Codex API",
    protocol: "openai_responses"
  });

  assert.deepEqual(provider.modelMetadata["gpt-5-codex"], {
    contextWindow: 640000,
    maxContextWindow: 720000
  });
  assert.equal(provider.modelMetadata["gpt-5.5"], undefined);
  assert.deepEqual(provider.modelMetadata["gpt-5.6-sol"], {
    contextWindow: 1050000,
    maxContextWindow: 1050000
  });
  assert.deepEqual(provider.modelMetadata["custom-model"], {
    contextWindow: 64000,
    maxContextWindow: 64000
  });

  const nonLocal = normalizeCodexProviderAccountConfig({
    api_base_url: codexDefaultBaseUrl,
    api_key: "real-api-key",
    modelMetadata: {
      "gpt-5.6-sol": {
        contextWindow: 1050000,
        maxContextWindow: 1050000
      }
    },
    models: ["gpt-5.6-sol"],
    name: "OpenAI",
    protocol: "openai_responses"
  });

  assert.deepEqual(nonLocal.modelMetadata["gpt-5.6-sol"], {
    contextWindow: 1050000,
    maxContextWindow: 1050000
  });
});

test("Codex local provider config preserves pinned context metadata", () => {
  const provider = normalizeCodexProviderAccountConfig({
    api_base_url: codexDefaultBaseUrl,
    api_key: localAgentProviderApiKey,
    modelMetadata: {
      "gpt-5-codex": {
        contextWindow: 1000000,
        contextWindowPinned: true,
        maxContextWindow: 1000000
      }
    },
    models: ["gpt-5-codex"],
    name: "Codex API",
    protocol: "openai_responses"
  });

  assert.deepEqual(provider.modelMetadata["gpt-5-codex"], {
    contextWindow: 1000000,
    contextWindowPinned: true,
    maxContextWindow: 1000000
  });
});

test("Codex reset credit details include available effective and expiry times", () => {
  const details = codexRateLimitResetCreditDetails({
    rate_limit_reset_credits: {
      credits: [
        {
          effective_at: "2026-07-03T00:00:00Z",
          expires_at: "2026-07-10T00:00:00Z",
          id: "reset-1",
          status: "available"
        },
        {
          effectiveAt: "2026-07-04T00:00:00Z",
          expiresAt: "2026-07-11T00:00:00Z",
          id: "reset-2",
          status: "available"
        },
        {
          effective_at: "2026-06-01T00:00:00Z",
          expires_at: "2026-06-08T00:00:00Z",
          id: "reset-expired",
          status: "expired"
        }
      ]
    }
  });

  assert.deepEqual(details.map((detail) => detail.id), ["reset-1", "reset-2"]);
  assert.equal(details[0].effectiveAt, "2026-07-03T00:00:00.000Z");
  assert.equal(details[0].expiresAt, "2026-07-10T00:00:00.000Z");
});

test("Codex reset credit details support reset credits endpoint shape", () => {
  const details = codexRateLimitResetCreditDetails({
    available_count: 2,
    credits: [
      {
        description: "Reset all Codex limits.",
        expires_at: "2026-08-02T00:00:00Z",
        id: "reset-root-1",
        start_date: "2026-07-03T00:00:00Z",
        status: "available",
        title: "Usage reset"
      },
      {
        expires_at: "2026-07-20T00:00:00Z",
        id: "reset-used",
        start_date: "2026-06-20T00:00:00Z",
        status: "used",
        title: "Used reset"
      }
    ]
  });

  assert.equal(details.length, 1);
  assert.equal(details[0].id, "reset-root-1");
  assert.equal(details[0].label, "Usage reset");
  assert.equal(details[0].description, "Reset all Codex limits.");
  assert.equal(details[0].redeemable, true);
  assert.equal(details[0].effectiveAt, "2026-07-03T00:00:00.000Z");
  assert.equal(details[0].expiresAt, "2026-08-02T00:00:00.000Z");
});

test("Codex reset credit details attach to manual reset meter", () => {
  const meters = attachCodexRateLimitResetCreditDetails([
    {
      id: "codex_manual_resets",
      kind: "requests",
      label: "Manual resets",
      remaining: 1,
      source: "http-json",
      unit: "resets",
      window: "manual-reset"
    }
  ], {
    rate_limit_reset_credits: {
      credits: [
        {
          effective_at: "2026-07-03T00:00:00Z",
          expires_at: "2026-07-10T00:00:00Z",
          id: "reset-1",
          status: "available"
        }
      ]
    }
  });

  assert.equal(meters[0].details.length, 1);
  assert.equal(meters[0].details[0].id, "reset-1");
  assert.equal(meters[0].resetAt, "2026-07-10T00:00:00.000Z");
});

test("Codex local provider account config keeps custom connectors", () => {
  const account = {
    connectors: [
      {
        auth: "none",
        endpoint: "https://example.com/account",
        mapping: {
          meters: [
            {
              id: "custom",
              kind: "balance",
              label: "Custom",
              remaining: "$.balance",
              unit: "credits"
            }
          ]
        },
        type: "http-json"
      }
    ],
    enabled: true
  };

  const provider = normalizeCodexProviderAccountConfig({
    account,
    api_base_url: codexDefaultBaseUrl,
    api_key: localAgentProviderApiKey,
    models: ["gpt-5-codex"],
    name: "Codex API",
    protocol: "openai_responses"
  });

  assert.equal(provider.account, account);
});

test("Codex model catalog parser accepts live model endpoint shapes", () => {
  const catalog = codexModelCatalogFromPayloadForTest({
    data: [
      {
        additional_speed_tiers: [{ id: "fast", label: "Fast" }],
        context_window: 272000,
        default_reasoning_level: "high",
        display_name: "GPT-5 Codex",
        effective_context_window_percent: 95,
        max_context_window: 300000,
        service_tiers: [{ id: "auto" }],
        slug: "gpt-5-codex",
        supports_fast_mode: true,
        supported_reasoning_levels: [
          { description: "Low", effort: "low" },
          { description: "High", effort: "high" }
        ],
        supports_reasoning_summaries: true
      },
      { displayName: "GPT-5.1 Codex", id: "gpt-5.1-codex" }
    ],
    models: [
      "gpt-5-codex",
      { label: "GPT-5.2 Codex", name: "gpt-5.2-codex" }
    ]
  });

  assert.deepEqual(catalog.models, ["gpt-5-codex", "gpt-5.1-codex", "gpt-5.2-codex"]);
  assert.deepEqual(catalog.modelDisplayNames, {
    "gpt-5-codex": "GPT-5 Codex",
    "gpt-5.1-codex": "GPT-5.1 Codex",
    "gpt-5.2-codex": "GPT-5.2 Codex"
  });
  assert.deepEqual(catalog.modelMetadata["gpt-5-codex"], {
    additionalSpeedTiers: [{ id: "fast", label: "Fast" }],
    contextWindow: 272000,
    defaultReasoningLevel: "high",
    effectiveContextWindowPercent: 95,
    maxContextWindow: 300000,
    serviceTiers: [{ id: "auto" }],
    supportsFastMode: true,
    supportedReasoningLevels: [
      { description: "Low", effort: "low" },
      { description: "High", effort: "high" }
    ],
    supportsReasoningSummaries: true
  });
  assert.equal(catalog.modelMetadata["gpt-5.1-codex"], undefined);
  assert.equal(catalog.modelMetadata["gpt-5.2-codex"], undefined);
});

test("Codex model catalog parser does not synthesize context metadata", () => {
  const catalog = codexModelCatalogFromPayloadForTest({
    models: [
      "gpt-5-codex",
      "gpt-5.5",
      "gpt-5.6",
      "gpt-5.6-sol",
      "gpt-5.6-terra-2026-07-28",
      "gpt-50"
    ]
  });

  assert.equal(catalog.modelMetadata, undefined);
});

test("Codex model catalog parser ignores invalid context metadata", () => {
  const catalog = codexModelCatalogFromPayloadForTest({
    models: [
      {
        context_window: -1,
        effective_context_window_percent: 101,
        max_context_window: 0,
        slug: "invalid-context-model"
      }
    ]
  });

  assert.equal(catalog.modelMetadata?.["invalid-context-model"], undefined);
});

test("Codex catalog uses a valid local cache before registered-account caches", (t) => {
  // Contract: the default ~/.codex/models_cache.json is the first valid catalog source, and a valid cached list stays exact so auto-refresh does not add models the CLI cache did not report.
  const root = withCodexEnvironment(t);
  const localModels = [{ display_name: "Local cached model", slug: "local-cached-model" }];
  const accountHome = path.join(root, "registered-account");
  writeCodexCache(path.join(root, ".codex", "models_cache.json"), localModels);
  writeCodexCache(path.join(accountHome, "models_cache.json"), [{ slug: "registered-model" }]);
  writeCodexRegistry(process.env.AI_ACCOUNTS_FILE, [
    { enabled: true, home: accountHome, name: "registered", provider: "codex" }
  ]);

  const catalog = readCodexLocalModelCatalog();
  assert.deepEqual(catalog.models, ["local-cached-model"]);
  assert.deepEqual(catalog.modelDisplayNames, { "local-cached-model": "Local cached model" });
});

test("Codex catalog selects enabled account caches before other registered caches", (t) => {
  // Contract: if the default cache has no model list, account caches are tried with enabled Codex accounts first, then the remaining accounts; the chosen valid list is returned as is.
  const root = withCodexEnvironment(t);
  const disabledHome = path.join(root, "disabled");
  const enabledEmptyHome = path.join(root, "enabled-empty");
  const enabledHome = path.join(root, "enabled-first-valid");
  writeCodexCache(path.join(root, ".codex", "models_cache.json"), []);
  writeCodexCache(path.join(disabledHome, "models_cache.json"), [{ slug: "disabled-model" }]);
  writeCodexCache(path.join(enabledHome, "models_cache.json"), [{ slug: "enabled-model" }]);
  writeCodexRegistry(process.env.AI_ACCOUNTS_FILE, [
    { enabled: false, home: disabledHome, name: "disabled", provider: "codex" },
    { enabled: true, home: enabledEmptyHome, name: "enabled-empty", provider: "codex" },
    { enabled: true, home: enabledHome, name: "enabled-valid", provider: "codex" }
  ]);

  assert.deepEqual(readCodexLocalModelCatalog().models, ["enabled-model"]);
});

test("Codex catalog falls back to disabled account caches and then the default models", (t) => {
  // Contract: an account cache outside the enabled set remains a fallback, while the published default catalog is used only when no local or registered cache contains a valid list.
  const root = withCodexEnvironment(t);
  const disabledHome = path.join(root, "disabled");
  writeCodexCache(path.join(root, ".codex", "models_cache.json"), []);
  writeCodexCache(path.join(disabledHome, "models_cache.json"), [{ slug: "disabled-model" }]);
  writeCodexRegistry(process.env.AI_ACCOUNTS_FILE, [
    { enabled: false, home: disabledHome, name: "disabled", provider: "codex" },
    { enabled: true, home: path.join(root, "enabled-empty"), name: "enabled-empty", provider: "codex" }
  ]);
  assert.deepEqual(readCodexLocalModelCatalog().models, ["disabled-model"]);

  writeCodexRegistry(process.env.AI_ACCOUNTS_FILE, []);
  assert.deepEqual(readCodexLocalModelCatalog().models, ["gpt-5.4", "gpt-5.3-codex", "gpt-5.2-codex", "gpt-5.1-codex", "gpt-5-codex"]);
});

test("registered Codex imports probe with the first enabled account and retain only the compat relay plugin", async (t) => {
  // Contract: when desktop Codex auth lacks an access token, model probing uses the first enabled registry account; an imported registered provider delegates OAuth to compat relay without static Codex OAuth plugins.
  const root = withCodexEnvironment(t);
  const disabledHome = path.join(root, "disabled");
  const enabledHome = path.join(root, "enabled-first");
  const laterHome = path.join(root, "enabled-later");
  for (const [home, accessToken, accountId] of [
    [disabledHome, "disabled-token", "disabled-account"],
    [enabledHome, "enabled-token", "enabled-account"],
    [laterHome, "later-token", "later-account"]
  ]) {
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: accessToken, account_id: accountId } }));
  }
  writeCodexRegistry(process.env.AI_ACCOUNTS_FILE, [
    { enabled: false, home: disabledHome, name: "disabled", provider: "codex" },
    { enabled: true, home: enabledHome, name: "enabled-first", provider: "codex" },
    { enabled: true, home: laterHome, name: "enabled-later", provider: "codex" }
  ]);

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ headers: new Headers(init?.headers), url: String(input) });
    return Response.json({ data: [{ display_name: "Probed model", slug: "probed-model" }] });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const imported = await importCodexProvider(codexCandidate(), []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${codexDefaultBaseUrl}/models`);
  assert.equal(calls[0].headers.get("authorization"), "Bearer enabled-token");
  assert.equal(calls[0].headers.get("chatgpt-account-id"), "enabled-account");
  assert.deepEqual(imported.candidate.models, ["probed-model"]);
  assert.equal(imported.providerPlugins.length, 1);
  assert.deepEqual(imported.providerPlugins[0].compatRelay, { provider: "codex" });
  assert.equal("codexOauth" in imported.providerPlugins[0], false);
});

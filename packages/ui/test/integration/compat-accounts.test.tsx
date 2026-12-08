import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CompatAccountAdminOverview } from "@ccr/core/contracts/app.ts";
import { CompatAccountList, CompatAccountsPanel } from "@ccr/ui/pages/home/components/compat-accounts-panel.tsx";
import { localAgentProviderPluginSuffixesForCandidate } from "@ccr/ui/pages/home/components/providers.tsx";
import { AppI18nContext, appCopy } from "@ccr/ui/pages/home/shared/i18n.tsx";
import { localAgentProviderIconUrls, providerPresetIconUrls } from "@ccr/ui/pages/home/shared/index.tsx";
import { installBrowserGlobals } from "../fixtures/index.ts";

installBrowserGlobals();

function render(element: React.ReactNode): string {
  return renderToStaticMarkup(
    <AppI18nContext.Provider value={appCopy.en}>{element}</AppI18nContext.Provider>
  );
}

test("Antigravity local agent uses the Gemini icon and OAuth plugin suffixes", () => {
  assert.equal(localAgentProviderIconUrls.antigravity, providerPresetIconUrls.gemini);
  assert.deepEqual(localAgentProviderPluginSuffixesForCandidate({
    id: "antigravity-gemini-generate-content",
    importable: true,
    kind: "antigravity",
    models: ["gemini-2.5-pro"],
    name: "Antigravity",
    protocol: "gemini_generate_content",
    status: "available"
  }), ["-antigravity-oauth", "-antigravity-oauth-internal"]);
});

test("CompatAccountsPanel renders its loading state and account form", () => {
  const html = render(<CompatAccountsPanel />);

  assert.match(html, /OAuth Compat Accounts/);
  assert.match(html, /role="status"[^>]*>Loading<\/p>/);
  assert.match(html, /Provider/);
  assert.match(html, />Antigravity<\/option>/);
  assert.match(html, />Codex<\/option>/);
  assert.match(html, /Account name/);
  assert.match(html, /Home directory/);
  assert.match(html, />Save<\/button>/);
});

test("Compat account list renders provider, runtime state, quota, and controls", () => {
  const account: CompatAccountAdminOverview["accounts"][number] = {
    cliEnabled: true,
    home: "C:/Users/test/.antigravity",
    name: "work",
    policy: {
      acceptNewSessions: true,
      drainEnterLong: 0.9,
      drainEnterShort: 0.9,
      drainExitLong: 0.5,
      drainExitShort: 0.5,
      maxConcurrency: null,
      note: null,
      priority: 0,
      sessionIdleTtlSec: 300,
      updatedAt: null,
      updatedBy: null,
      userIdleTtlSec: 300,
      weight: 1
    },
    provider: "agy",
    registryProvider: "antigravity",
    runtime: {
      activeSessionBindings: 0,
      consecutiveTemp429: 0,
      coolingDown: false,
      cooldownReason: null,
      cooldownUntil: null,
      effectiveMaxConcurrency: null,
      inFlight: 0,
      lastQuotaCheckedAt: null,
      lockKind: null,
      operationalState: "ACTIVE",
      recentQuotas: [{
        bucket: "5h",
        observedAt: null,
        resetAt: null,
        source: "test",
        usedFraction: 0.42
      }],
      throttleFactor: 1
    }
  };
  const html = render(
    <CompatAccountList
      accounts={[account]}
      disabled={false}
      onProbe={() => undefined}
      onToggle={() => undefined}
    />
  );

  assert.match(html, /Antigravity/);
  assert.match(html, />work<\/span>/);
  assert.match(html, />ACTIVE<\/span>/);
  assert.match(html, /C:\/Users\/test\/\.antigravity/);
  assert.match(html, /5h 42% used/);
  assert.match(html, /aria-label="Antigravity work Enabled"/);
  assert.match(html, /aria-label="Probe quota \(Antigravity work\)"/);
});

test("Compat account list shows its empty-state fallback when no accounts are registered", () => {
  const html = render(
    <CompatAccountList
      accounts={[]}
      disabled={false}
      onProbe={() => undefined}
      onToggle={() => undefined}
    />
  );

  assert.match(html, /border-dashed/);
  assert.doesNotMatch(html, /<ul/);
});

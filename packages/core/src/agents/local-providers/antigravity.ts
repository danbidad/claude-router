import type { LocalAgentProviderCandidate, LocalAgentProviderImportResult } from "@ccr/core/contracts/app";
import { AccountRegistry } from "@ccr/core/compat-relay/account-registry";
import { loadCurrentAgyCredentials } from "@ccr/core/compat-relay/agy-auth";
import { listAgyModels } from "@ccr/core/compat-relay/agy-model-specs";
import { antigravityDefaultBaseUrl, antigravityProviderName } from "@ccr/core/compat-relay/provider-endpoints";
import { missingCandidate, providerNamePlaceholder, providerPayload, uniqueProviderName } from "@ccr/core/agents/local-providers/shared";

export { antigravityDefaultBaseUrl, antigravityProviderName };

export async function antigravityCandidate(): Promise<LocalAgentProviderCandidate> {
  const registry = new AccountRegistry();
  const registered = registryHasAgyAccounts(registry);
  const credentials = registered ? undefined : await loadCurrentAgyCredentials().catch(() => undefined);
  const models = listAgyModels();
  if (!registered && !credentials) {
    return missingCandidate("antigravity", "antigravity", antigravityProviderName, "gemini_generate_content", models);
  }
  return {
    id: "antigravity",
    importable: true,
    kind: "antigravity",
    models,
    name: antigravityProviderName,
    protocol: "gemini_generate_content",
    sourceFile: registered ? registry.accountsFile : undefined,
    status: "available"
  };
}

function registryHasAgyAccounts(registry: AccountRegistry): boolean {
  try {
    return registry.list("agy").length > 0;
  } catch {
    return false;
  }
}

export function importAntigravityProvider(candidate: LocalAgentProviderCandidate, providerNames: string[]): LocalAgentProviderImportResult {
  return {
    candidate,
    provider: providerPayload(candidate, uniqueProviderName(providerNames, antigravityProviderName),
      antigravityDefaultBaseUrl, undefined, { preserveAllModels: true }),
    providerPlugins: [{
      enabled: true,
      key: "ccr-local-agent-antigravity-oauth",
      providerName: providerNamePlaceholder,
      compatRelay: { provider: "agy" }
    }]
  };
}

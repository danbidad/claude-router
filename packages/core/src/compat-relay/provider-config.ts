import { antigravityDefaultBaseUrl, codexDefaultBaseUrl } from "./provider-endpoints";
import { localAgentProviderApiKey } from "@ccr/core/agents/local-providers/shared";
import { isRecord } from "@ccr/core/gateway/internal/value";
import type { CompatProvider } from "./types";

export const compatRelayPath = "/_ccr/compat";

export function compatRelayPluginProvider(plugin: unknown): CompatProvider | undefined {
  if (!isRecord(plugin) || plugin.enabled === false) return undefined;
  const provider = isRecord(plugin.compatRelay) ? plugin.compatRelay.provider : undefined;
  if (provider === "agy" || provider === "codex") return provider;
  const key = typeof plugin.key === "string" ? plugin.key.toLowerCase() : "";
  if (/^ccr-local-agent-(?:.*-)?antigravity-oauth(?:-|$)/.test(key)) return "agy";
  if (/^ccr-local-agent-(?:.*-)?codex-oauth(?:-|$)/.test(key)) return "codex";
  return undefined;
}

export function compatRelayEndpointProvider(baseUrl: string | undefined, apiKey: string | undefined): CompatProvider | undefined {
  if (!baseUrl) return undefined;
  try {
    const url = new URL(baseUrl);
    if (url.origin === antigravityDefaultBaseUrl) return "agy";
    const base = url.origin + url.pathname.replace(/\/+$/, "");
    if (base === codexDefaultBaseUrl && apiKey === localAgentProviderApiKey) return "codex";
  } catch {
    return undefined;
  }
}

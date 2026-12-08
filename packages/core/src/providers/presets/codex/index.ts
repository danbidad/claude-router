import { codexDefaultBaseUrl } from "@ccr/core/compat-relay/provider-endpoints";
import type { ProviderPreset } from "@ccr/core/providers/presets/types";

export const codexCompatProviderPreset: ProviderPreset = {
  aliases: [],
  defaultModels: ["gpt-5.4", "gpt-5.3-codex", "gpt-5.2-codex", "gpt-5.1-codex", "gpt-5-codex"],
  endpoints: [{ baseUrl: codexDefaultBaseUrl, protocols: ["openai_responses"] }],
  id: "codex-compat",
  name: "Codex (OAuth Compat)"
};

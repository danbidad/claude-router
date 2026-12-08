import { antigravityDefaultBaseUrl, antigravityProviderName } from "@ccr/core/compat-relay/provider-endpoints";
import { listAgyModels } from "@ccr/core/compat-relay/agy-model-specs";
import type { ProviderPreset } from "@ccr/core/providers/presets/types";

export const antigravityProviderPreset: ProviderPreset = {
  aliases: ["agy"],
  defaultModels: listAgyModels(),
  endpoints: [{ baseUrl: antigravityDefaultBaseUrl, protocols: ["gemini_generate_content"] }],
  id: "antigravity",
  name: antigravityProviderName
};

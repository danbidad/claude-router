// CLI 1.5.11 captures and fetchAvailableModels, 2026-11-19. Neon verified with CLI 1.5.12.
// Carbon enums verified via CLI 1.5.18 ACP model selection, 2026-11-26.
// Public `agy models` variants plus the retained Flash tiered mapping.
export const AGY_MODEL_FAMILIES = {
  'gemini-3.8-flash': {maxOutputTokens: 65536, enums: {low: 'M320', medium: 'M319', high: 'M318', tiered: 'M322'}},
  'gemini-4-carbon': {maxOutputTokens: 65536, enums: {low: 'M438', medium: 'M437', high: 'M427'}},
  'gemini-4-hydrogen': {maxOutputTokens: 262144, enums: {low: 'M527', medium: 'M526', high: 'M525', xhigh: 'M528'}},
  'gemini-4-neon': {maxOutputTokens: 262144, enums: {low: 'M534', medium: 'M533', high: 'M532', xhigh: 'M535'}},
  'claude-opus-5-5': {maxOutputTokens: 128000, enums: {low: 'M400', medium: 'M401', high: 'M402'}},
  'claude-sonnet-5-5': {maxOutputTokens: 128000, enums: {low: 'M403', medium: 'M404', high: 'M405'}},
} as const

export function agyModelSpec(model: string) {
  const base = model.replace(/-(low|medium|high|xhigh|tiered)$/, '')
  const family = AGY_MODEL_FAMILIES[base as keyof typeof AGY_MODEL_FAMILIES]
  if (!Object.hasOwn(AGY_MODEL_FAMILIES, base)) return undefined
  const effort = model === base ? 'low' : model.slice(base.length + 1)
  const enumId = (family.enums as Record<string, string>)[effort]
  if (!enumId) return undefined
  return {base, effort, model: `${base}-${effort}`, modelEnum: `MODEL_PLACEHOLDER_${enumId}`,
    maxOutputTokens: family.maxOutputTokens, claude: base.startsWith('claude-')}
}

export function listAgyModels(): string[] {
  return Object.entries(AGY_MODEL_FAMILIES).flatMap(([family, spec]) =>
    Object.keys(spec.enums).map(effort => family + '-' + effort));
}


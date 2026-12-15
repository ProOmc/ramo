/**
 * One typed model-choice list shared by the chip menu, the toolbar select and
 * the Choose-model dialog — the point of the re-derivation (scope doc §9).
 * Values are the real ids the runtime accepts.
 */

export interface ModelChoice {
  name: string;
  id?: string;
  label: string;
  details?: string;
  group: 'profiles' | 'api';
  kind?: 'api';
  ready?: boolean;
  tiers?: string[];
}

/** Plain, recognisable model names for people — no quant/format jargon. */
export function cleanModelName(raw: string): string {
  const s = String(raw || '').trim();
  const low = s.toLowerCase();
  if (/unbound|inkling/.test(low)) return 'Inkling 2 Mini Unbound';
  if (/heretic[\s-]?9b|qwen3\.5[\s-]*9b/.test(low)) return 'Qwen3.5 Heretic 9B';
  if (/heretic[\s-]?4b|qwen3\.5[\s-]*4b/.test(low)) return 'Qwen3.5 Heretic 4B';
  if (/basalt/.test(low)) return 'Qwen 4 35B (Basalt)';
  if (/qwen[\s-]?4\b/.test(low)) return 'Qwen 4 35B';
  if (/qwen[\s-]?3\.6|qwen36/.test(low)) return 'Qwen 3.6 35B';
  return s.replace(/\s*\(PolyStrata\)/i, '').replace(/UD-IQ2_M|IQ2_M/gi, '').replace(/\s+/g, ' ').trim() || s;
}

type RegistryRow = { id?: string; kind?: string; model?: string; label?: string; title?: string; provider?: string; providerModel?: string; tier?: string; tiers?: string[]; ready?: boolean; online?: boolean; state?: string; modelState?: string; detail?: string; installed?: boolean };
function modelRegistry(): RegistryRow[] {
  return (globalThis as { __ramoModelRegistry?: RegistryRow[] }).__ramoModelRegistry ?? [];
}

export function matchesModelChoice(choice: ModelChoice, raw: string): boolean {
  if (!raw) return false;
  if (choice.id === raw || choice.name === raw) return true;
  return !!choice.id?.startsWith('ollama:') && choice.name.replace(/:latest$/, '') === raw.replace(/^ollama:/, '').replace(/:latest$/, '');
}

export function localProfiles(): ModelChoice[] {
  const seen = new Set<string>();
  return modelRegistry().flatMap(row => {
    if (!row?.model || row.kind === 'api' || seen.has(row.model)) return [];
    // Only Ramo's own pet presets are excluded. An Ollama model with a
    // similar name is still a model a user can explicitly install and pick.
    if (row.kind !== 'ollama' && /bonsai/i.test(row.id || '')) return [];
    if (['bonsai-2-2b','bonsai-2-4b'].includes(row.id || '')) return [];
    seen.add(row.model);
    return [{ id:row.id, name:row.model, label:cleanModelName(row.label || row.title || row.model), group:'profiles' as const,
      details:row.detail || row.state || row.modelState || (row.ready ? 'Ready' : 'Local model'),
      ready:row.ready ?? row.online, tiers:row.tiers || (row.tier ? [row.tier] : []) }];
  });
}

export function availableModelChoices(): ModelChoice[] {
  const choices = localProfiles();
  const seen = new Set<string>();
  for (const row of modelRegistry()) {
    if (row.kind !== 'api' || !row.model || seen.has(row.model)) continue;
    seen.add(row.model);
    choices.push({
      id:row.id, name:row.model, label:row.label || row.title || row.model, group:'api', kind:'api',
      details:[row.provider,row.providerModel].filter(Boolean).join(' · ') || 'Cloud provider model',
      ready:row.ready, tiers:row.tiers || (row.tier ? [row.tier] : []),
    });
  }
  return choices.sort((a,b) => mainModelRank(a) - mainModelRank(b));
}

/** the owner’s main-model picker order: Unbound, Qwen4 (PolyStrata), Qwen4 (Basalt), 9B, 4B. */
export function mainModelRank(choice: ModelChoice): number {
  const haystack = `${choice.name} ${choice.label}`.toLowerCase();
  if (haystack.includes('inkling') && haystack.includes('unbound')) return 0;
  if (haystack.includes('basalt')) return 1.5;
  if (haystack.includes('qwen4')) return 1;
  if (haystack.includes('9b')) return 2;
  if (haystack.includes('4b')) return 3;
  return 4;
}

export function pickDefaultModelChoice(choices: ModelChoice[]): ModelChoice | undefined {
  const usable = (choice: ModelChoice) => !/stopped|mismatch|needs configuration/i.test(choice.details || '');
  return choices.filter(choice => choice.group !== 'api' || choice.tiers?.includes('fast')).sort((a,b) =>
    Number(!a.tiers?.includes('fast')) - Number(!b.tiers?.includes('fast')) ||
    Number(!a.ready) - Number(!b.ready) ||
    Number(!usable(a)) - Number(!usable(b)) ||
    mainModelRank(a) - mainModelRank(b)
  )[0];
}

let registryAt = 0;
let registryPending: Promise<void> | undefined;

/** The default desktop host and gateway provide the same model catalogue. */
export async function refreshApiRegistry(force = false): Promise<void> {
  if (registryPending) {
    if (!force) return registryPending;
    await registryPending.catch(() => {});
    if (registryPending) return registryPending;
  }
  if (!window.ramoDesktop?.modelSummary || (!force && Date.now() - registryAt < 8000)) return;
  registryPending = (async () => {
    const work=window.ramoDesktop.work as { agent?:boolean; request:(method:string,options?:{refresh?:boolean})=>Promise<unknown> };
    const native=await (force && work?.agent ? work.request('models',{refresh:true}) : window.ramoDesktop.modelSummary());
    (globalThis as { __ramoModelRegistry?: RegistryRow[] }).__ramoModelRegistry = Array.isArray(native) ? native : [];
    registryAt=Date.now();
  })();
  try { await registryPending; } finally { registryPending=undefined; }
}

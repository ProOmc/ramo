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

export function localProfiles(): ModelChoice[] {
  const registry = (globalThis as { __ramoModelRegistry?: Array<{ id?: string; kind?: string; model?: string; label?: string; title?: string; tier?: string; ready?: boolean; online?: boolean; state?: string; modelState?: string }> }).__ramoModelRegistry ?? [];
  const labels: Array<[string, string]> = [['fast', 'Fast'], ['smart', 'Smart'], ['superSmart', 'Super Smart']];
  const choices = labels.map(([tier, label]) => {
    const configured = registry.find((profile) => profile.tier === tier)
      ?? registry.find((profile) => profile.label === label);
    const rowForModel = configured?.model ? registry.find((profile) => profile.model === configured.model && profile.title) : undefined;
    return { id: configured?.id, name: configured?.model || '', label: cleanModelName(rowForModel?.title || configured?.model || label), details: configured?.model || 'Assign a model in Settings → Setup', group: 'profiles' as const, ready: configured?.ready ?? configured?.online };
  }).filter((choice) => choice.name && !/bonsai/i.test(`${choice.name} ${choice.label}`));
  // Every other local runtime row (the pinned Ollama/llama.cpp models) is a
  // real, pickable choice too — the same rows the welcome Agents list shows.
  // Tier-only filtering left fresh profiles with an empty picker.
  const seen = new Set(choices.map((choice) => choice.name));
  for (const row of registry) {
    if (!row || row.kind === 'api') continue;
    // Bonsai2 is the Pet backend, never a main chat model (the owner, Dec 5).
    if (/bonsai/i.test(`${row.model || ''} ${row.id || ''} ${row.title || ''} ${row.label || ''}`)) continue;
    // Service rows (e.g. the Ollama service itself) carry no model id and
    // are not pickable chat models; only rows with a real model name count.
    const name = row.model || '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    choices.push({
      id: row.id,
      name,
      label: cleanModelName(row.title || row.label || name),
      details: row.state || row.modelState || (row.ready ? 'Ready' : row.online ? 'Online' : row.kind || 'Local model'),
      group: 'profiles' as const,
      ready: row.ready ?? row.online,
    });
  }
  return choices;
}

export function availableModelChoices(): ModelChoice[] {
  const choices = localProfiles();
  const seen = new Set(choices.map((c) => c.name));
  for (const p of (globalThis as { __ramoModelRegistry?: Array<Record<string, unknown>> }).__ramoModelRegistry ?? []) {
    if (!p || p.kind !== 'api' || typeof p.model !== 'string' || !p.model || seen.has(p.model)) continue;
    seen.add(p.model as string);
    choices.push({
      name: p.model as string,
      label: String(p.label ?? p.name ?? p.model),
      details: [p.provider, p.providerModel].filter(Boolean).join(' · ') || 'Cloud provider model',
      group: 'api',
      kind: 'api',
      ready: typeof p.ready === 'boolean' ? (p.ready as boolean) : undefined,
    });
  }
  return [...choices].sort((a, b) => mainModelRank(a) - mainModelRank(b));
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
  const rank = mainModelRank;
  return [...choices]
    .filter((choice) => !/bonsai/i.test(`${choice.name} ${choice.label}`))
    .sort((a, b) => rank(a) - rank(b) || Number(!a.ready) - Number(!b.ready) || Number(!usable(a)) - Number(!usable(b)))[0];
}

let registryAt = 0;
let registryPending = false;

/** Merge local runtime summary + saved API profiles into __ramoModelRegistry. */
export async function refreshApiRegistry(force = false): Promise<void> {
  if (registryPending || (!force && Date.now() - registryAt < 8000) || !window.ramoDesktop?.modelSummary) return;
  registryPending = true;
  try {
    const [native, api] = await Promise.all([
      window.ramoDesktop.modelSummary(),
      window.ramoDesktop.apiProviders?.list?.().catch(() => []) ?? Promise.resolve([] as unknown[]),
    ]);
    const nativeRows = (native ?? []) as Array<Record<string, unknown>>;
    const work = window.ramoDesktop.work as {agent?: boolean; request: (method:string) => Promise<unknown>};
    const runtime = work?.agent ? await work.request('models') as typeof nativeRows : null;
    const local = runtime?.filter(row => row.kind !== 'api').map(row => {
      const info = nativeRows.find(item => item.model === row.model || String(item.model).replace(/:latest$/, '') === String(row.model).replace(/:latest$/, ''));
      return {...info, ...row, title: row.label, state: info?.state, modelState: info?.modelState};
    }) ?? nativeRows;
    const apiRows = (api as Array<Record<string, unknown>>) ?? [];
    (globalThis as { __ramoModelRegistry?: Array<Record<string, unknown>> }).__ramoModelRegistry = [
      ...((local ?? []) as Array<Record<string, unknown>>),
      ...apiRows.filter((row) => row && typeof row === 'object' && (typeof row.kind === 'string' ? row.kind === 'api' : true)),
    ];
    registryAt = Date.now();
  } finally {
    registryPending = false;
  }
}

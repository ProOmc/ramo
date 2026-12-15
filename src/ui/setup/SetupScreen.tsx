import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { refreshApiRegistry } from '../lib/models';
import { readableError, ollamaStartError } from '../lib/local-errors';
import { ConnectionsSettings } from '../pages/ConnectionsSettings';
import { isLocalOllamaChatModel, isRemoteOllamaModel, pickOllamaDefaults, pickOllamaStarter } from '../../runtime/ollama-tier-defaults.cjs';
import appMode from '../../config/app-mode.json';

interface OllamaModel { name: string; family?: string; parameters?: string; size?: number | null; remote?: boolean; remote_model?: string; remote_host?: string; capabilities?: string[] }
interface OllamaInventory { online: boolean; installed?: boolean; port: number; models: OllamaModel[]; error?: string }
interface SetupState { complete: boolean; ollamaPort: number; tiers: { fast?: string; smart?: string; superSmart?: string } }
interface KeyStatus { provider: string; name: string; saved: boolean; masked: string | null }
interface ApiProfile { id: string; name: string; label?: string; provider: string; providerModel: string; endpoint: string }
interface SetupBridge {
  get: () => Promise<SetupState>;
  save: (value: SetupState) => Promise<SetupState>;
  downloadOllama: () => Promise<void>;
  browseOllamaModels: () => Promise<void>;
  startOllama: (port?: number) => Promise<OllamaInventory>;
  pullStarter: (port: number) => Promise<string>;
  cancelPull: () => Promise<void>;
  testLocal: (port: number, model: string) => Promise<void>;
  onPullProgress: (callback: (progress: { phase: 'preparing' | 'downloading' | 'done'; percent: number | null }) => void) => () => void;
}

const SEARCH_KEYS = [
  { id: 'anysearch', name: 'AnySearch', variable: 'AnySearch API Key', storage: 'AI_SEARCH_API_KEY_V1', hint: 'Primary search. Leave blank to try direct anonymous access.' },
  { id: 'tavily', name: 'Tavily', variable: 'Tavily API Key', storage: 'RAMO_TAVILY_API_KEY_V1', hint: 'Optional reserve, used only after AnySearch fails.' },
];
const PROVIDERS = [
  { id: 'openai', name: 'OpenAI', hint: 'OpenAI chat models' },
  { id: 'openrouter', name: 'OpenRouter', hint: 'Models routed by OpenRouter' },
  { id: 'anthropic', name: 'Anthropic', hint: 'Anthropic chat models' },
  { id: 'gemini', name: 'Google Gemini', hint: 'Gemini chat models' },
  { id: 'nvidia', name: 'NVIDIA', hint: 'NVIDIA NIM chat models' },
];
const setupBridge = () => (window.ramoDesktop as unknown as { setup: SetupBridge }).setup;

function defaults(models: OllamaModel[]): SetupState['tiers'] {
  return pickOllamaDefaults(models);
}

function SearchKeyFields({ onNotice }: { onNotice: (text: string) => void }) {
  const [version, setVersion] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const saved = (storage: string) => { try { return localStorage.getItem(storage) || ''; } catch { return ''; } };
  const save = (id: string, variable: string, storage: string) => {
    const value = String(values[id] || '').trim();
    if (!value) { onNotice('Paste a key first, or use Remove to clear it.'); return; }
    try {
      localStorage.setItem(storage, value); window.RamoState?.set?.(variable, value);
      setValues((old) => ({ ...old, [id]: '' })); setVersion((v) => v + 1); onNotice('Search key saved locally.');
    } catch { onNotice('The key could not be saved in local storage.'); }
  };
  const remove = (variable: string, storage: string) => {
    try { localStorage.removeItem(storage); } catch { /* memory-only fallback */ }
    window.RamoState?.set?.(variable, ''); setVersion((v) => v + 1); onNotice('Search key removed.');
  };
  return <div className="oc-setup-key-list">{SEARCH_KEYS.map((provider) => {
    const current = saved(provider.storage) || String(window.RamoState?.get?.(provider.variable) || '');
    return <div className="oc-setup-key-row" key={provider.id}>
      <div><strong>{provider.name}</strong><small>{provider.hint}</small><span role="status">{current ? `Key set · ••••${current.slice(-4)}` : provider.id === 'anysearch' ? 'No key · direct anonymous mode' : 'Reserve not configured'}</span></div>
      <div className="oc-setup-key-actions"><input type="password" autoComplete="new-password" spellCheck={false} aria-label={`${provider.name} API key`} placeholder={current ? 'Paste a replacement key' : `Paste ${provider.name} key (optional)`} value={values[provider.id] || ''} onChange={(event) => setValues((old) => ({ ...old, [provider.id]: event.target.value }))} />
        <button type="button" className="oc-shell-button" onClick={() => save(provider.id, provider.variable, provider.storage)}>Save</button>
        <button type="button" className="oc-shell-button-quiet" disabled={!current} onClick={() => remove(provider.variable, provider.storage)}>Remove</button></div>
    </div>;
  })}<p className="oc-setup-provider-line" data-version={version}>Active: <strong>AnySearch {saved(SEARCH_KEYS[0].storage) ? '(your key)' : '(anonymous direct)'}</strong>. Tavily is a reserve only when its key is set.</p></div>;
}

function ProviderKeyFields({ onNotice, onChanged }: { onNotice: (text: string) => void; onChanged: () => void }) {
  const [rows, setRows] = useState<KeyStatus[]>([]);
  const [values, setValues] = useState<Record<string, string>>({});
  const refresh = useCallback(async () => { try { setRows(await window.ramoDesktop.apiProviders.knownStatus()); } catch { setRows([]); } }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const status = (id: string) => rows.find((row) => row.provider === id);
  const save = async (id: string, name: string) => {
    const value = String(values[id] || '').trim(); if (!value) { onNotice(`Paste your ${name} key first.`); return; }
    try { await window.ramoDesktop.apiProviders.knownSave(id, value); setValues((old) => ({ ...old, [id]: '' })); await refresh(); onChanged(); onNotice(`${name} key saved in the local app-data folder.`); }
    catch (error) { onNotice(readableError(error)); }
  };
  const clear = async (id: string, name: string) => { try { await window.ramoDesktop.apiProviders.knownClear(id); await refresh(); onChanged(); onNotice(`${name} key removed.`); } catch (error) { onNotice(readableError(error)); } };
  return <div className="oc-setup-key-list">{PROVIDERS.map((provider) => <div className="oc-setup-key-row" key={provider.id}>
    <div><strong>{provider.name}</strong><small>{provider.hint}</small><span role="status">{status(provider.id)?.saved ? `Key set · ${status(provider.id)?.masked}` : 'Not set'}</span></div>
    <div className="oc-setup-key-actions"><input type="password" autoComplete="new-password" spellCheck={false} aria-label={`${provider.name} API key`} placeholder={status(provider.id)?.saved ? 'Paste a replacement key' : 'Paste API key (optional)'} value={values[provider.id] || ''} onChange={(event) => setValues((old) => ({ ...old, [provider.id]: event.target.value }))} />
      <button type="button" className="oc-shell-button" onClick={() => void save(provider.id, provider.name)}>Save</button>
      <button type="button" className="oc-shell-button-quiet" disabled={!status(provider.id)?.saved} onClick={() => void clear(provider.id, provider.name)}>Remove</button></div>
  </div>)}</div>;
}

function ApiModelForm({ onSaved, onNotice }: { onSaved: () => void; onNotice: (text: string) => void }) {
  const [form, setForm] = useState({ provider: 'openai', name: '', model: '', endpoint: '', apiKey: '' });
  const set = (key: string, value: string) => setForm((old) => ({ ...old, [key]: value }));
  const save = async () => {
    if (!form.name.trim() || !form.model.trim()) { onNotice('Give the cloud model a display name and exact provider model ID.'); return; }
    try {
      await window.ramoDesktop.apiProviders.save({ ...form, auth: 'bearer' });
      setForm({ provider: form.provider, name: '', model: '', endpoint: '', apiKey: '' });
      onSaved(); onNotice('Cloud model added. You can now assign it to any tier.');
    } catch (error) { onNotice(readableError(error)); }
  };
  return <div className="oc-setup-api-form">
    <div className="oc-setup-api-grid">
      <label className="oc-page-field">Provider<select aria-label="Cloud model provider" value={form.provider} onChange={(e) => set('provider', e.target.value)}>{PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}<option value="openai-compatible">Other OpenAI-compatible</option></select></label>
      <label className="oc-page-field">Display name<input aria-label="Cloud model display name" value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="My cloud model" /></label>
      <label className="oc-page-field">Exact provider model ID<input aria-label="Cloud provider model ID" value={form.model} onChange={(e) => set('model', e.target.value)} placeholder="Model ID from the provider’s catalogue" /></label>
      {form.provider === 'openai-compatible' && <label className="oc-page-field">Base URL<input aria-label="Custom API base URL" value={form.endpoint} onChange={(e) => set('endpoint', e.target.value)} placeholder="https://provider.example/v1" /></label>}
      <label className="oc-page-field">Key for this profile<input type="password" autoComplete="new-password" aria-label="Cloud profile API key" value={form.apiKey} onChange={(e) => set('apiKey', e.target.value)} placeholder="Blank uses the saved provider key slot" /></label>
    </div>
    <button type="button" className="oc-shell-button" onClick={() => void save()}>Add cloud model</button>
  </div>;
}

export function SetupScreen({ onComplete, embedded = false }: { onComplete?: () => void; embedded?: boolean }) {
  const [inventory, setInventory] = useState<OllamaInventory>({ online: false, port: 11434, models: [] });
  const [setup, setSetup] = useState<SetupState>({ complete: false, ollamaPort: 11434, tiers: {} });
  const [apiProfiles, setApiProfiles] = useState<ApiProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [notice, setNotice] = useState('');
  const loadApiProfiles = useCallback(async () => { try { setApiProfiles(await window.ramoDesktop.apiProviders.list() as ApiProfile[]); } catch { setApiProfiles([]); } }, []);
  const refresh = useCallback(async (requestedPort?: number, result?: OllamaInventory) => {
    setLoading(true);
    try {
      const saved = await setupBridge().get(), selectedPort = Number.isInteger(requestedPort) ? Number(requestedPort) : saved.ollamaPort;
      if (!Number.isInteger(selectedPort) || selectedPort < 1 || selectedPort > 65535) throw new Error('Enter a port number from 1 to 65535.');
      const [found, profiles] = await Promise.all([result || window.ramoDesktop.ollamaModels(selectedPort) as Promise<OllamaInventory>, window.ramoDesktop.apiProviders.list() as Promise<ApiProfile[]>]);
      setSetup((current) => {
        const preferred = requestedPort === undefined ? saved.tiers : current.tiers;
        if (!found.online) return { ...saved, ollamaPort: selectedPort, tiers: preferred };
        const auto = defaults(found.models);
        const tiers = { ...auto };
        for (const tier of ['fast', 'smart', 'superSmart'] as const) {
          const value = preferred[tier];
          if (value) tiers[tier] = value; // Show an unavailable saved choice; never reassign it on refresh.
        }
        return { ...saved, ollamaPort: selectedPort, tiers };
      });
      setInventory(found); setApiProfiles(profiles);
      setNotice('');
    } catch (error) { setNotice(readableError(error)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const pinnedLocal = useMemo(() => (['fast', 'smart', 'superSmart'] as const)
    .map((tier) => String(setup.tiers[tier] || '').trim())
    .filter((name) => !name.startsWith('api:') && isLocalOllamaChatModel({ name })), [setup.tiers]);
  const currentInventory = inventory.online && inventory.port === setup.ollamaPort;
  const modelNames = useMemo(() => inventory.models.filter(isLocalOllamaChatModel).map((model) => model.name), [inventory.models]);
  const choices = currentInventory ? modelNames : pinnedLocal;
  const candidates = [...(currentInventory ? modelNames : []), ...apiProfiles.map((profile) => 'api:' + profile.id)];
  const canFinish = candidates.length > 0;
  const startOllama = async () => {
    setNotice(''); setStarting(true);
    try {
      const found = await setupBridge().startOllama(setup.ollamaPort);
      await refresh(setup.ollamaPort, found);
    } catch (error) { setNotice(ollamaStartError(error, setup.ollamaPort)); }
    finally { setStarting(false); }
  };
  const finish = async () => {
    if (!canFinish) { setNotice('Connect Ollama with at least one chat model, or add a cloud chat model above.'); return; }
    const valid = new Set(candidates), auto = defaults(currentInventory ? inventory.models : []), tiers = { ...setup.tiers };
    for (const tier of ['fast', 'smart', 'superSmart'] as const) {
      const chosen = tiers[tier];
      if (chosen && (valid.has(chosen) || (!currentInventory && pinnedLocal.includes(chosen)))) continue;
      if (!chosen && auto[tier]) { tiers[tier] = auto[tier]; continue; }
      setNotice(`Choose a model for ${tier === 'superSmart' ? 'Super Smart' : tier} before saving. Ramo won’t automatically switch to another provider.`);
      return;
    }
    try {
      await setupBridge().save({ complete: true, ollamaPort: setup.ollamaPort, tiers });
      window.RamoState?.set?.('Assistant Model', tiers.fast?.startsWith('api:') ? tiers.fast.slice(4) : tiers.fast || '');
      const research = tiers.smart || tiers.fast || ''; window.RamoState?.set?.('Research Report Model', research.startsWith('api:') ? research.slice(4) : research);
      await refreshApiRegistry(true); onComplete?.(); setNotice('Setup complete.');
    } catch (error) { setNotice(readableError(error)); }
  };
  return <section className={embedded ? 'oc-setup-screen embedded' : 'oc-setup-screen'} aria-label="Ramo setup">
    <div className="oc-setup-heading"><div><h1>{embedded ? 'Setup' : 'Welcome to Ramo'}</h1><p>Local and cloud models, capability tiers and optional keys.</p></div><span className={canFinish ? 'oc-setup-state ready' : 'oc-setup-state'}>{canFinish ? 'Ready to finish' : 'Setup incomplete'}</span></div>
    <section className="oc-setup-section"><h2>1. Ollama connection (optional with cloud models)</h2><p role="status">{starting ? 'Starting Ollama. Ramo will check for models automatically…' : loading ? 'Checking for Ollama…' : currentInventory ? `Ollama is ready. ${modelNames.length} chat model${modelNames.length === 1 ? '' : 's'} found.` : 'Ramo hasn’t connected to Ollama on this port. If Ollama is already running, check which port it uses.'}</p>
      <label className="oc-page-field">Ollama port (usually 11434)<input type="number" min={1} max={65535} aria-label="Ollama port" disabled={starting || loading} value={setup.ollamaPort} onChange={(event) => setSetup((old) => ({ ...old, ollamaPort: Number(event.target.value) }))} /></label>
      <div className="oc-page-row"><button type="button" className="oc-shell-button" disabled={starting || loading} onClick={() => void refresh(setup.ollamaPort)}>Check again</button>{!currentInventory && <button type="button" className="oc-shell-button primary" disabled={starting || loading} onClick={() => void startOllama()}>{starting ? 'Starting…' : 'Start Ollama'}</button>}{!currentInventory && <button type="button" className="oc-shell-button" disabled={starting || loading} onClick={() => void setupBridge().downloadOllama().catch((error) => setNotice(readableError(error)))}>Get Ollama</button>}<button type="button" className="oc-shell-button-quiet" onClick={() => void setupBridge().browseOllamaModels().catch((error) => setNotice(readableError(error)))}>Browse Ollama model library</button></div>
      {currentInventory && inventory.models.some(isRemoteOllamaModel) && <p className="oc-setup-guide">Models marked Remote through Ollama run off this PC. They’re listed in the advanced model manager, not offered for local chat.</p>}
      {currentInventory && !modelNames.length && <p className="oc-setup-guide">Ollama has no local chat model yet. Install one in Ollama, then choose Check again. You can also add a cloud chat model below.</p>}
    </section>
    <section className="oc-setup-section"><h2>2. Add and assign models</h2><p>Choose which model Ramo uses for each tier. Automatic choices use models on this PC only. Pick a cloud model explicitly for any tier you want to run remotely. These names describe the tier, not a measured quality score.</p>
      {(['fast', 'smart', 'superSmart'] as const).map((tier) => <label className="oc-page-field" key={tier}>{tier === 'superSmart' ? 'Super Smart' : tier[0].toUpperCase() + tier.slice(1)}<select aria-label={`${tier} model`} value={setup.tiers[tier] || ''} disabled={starting || loading || !canFinish} onChange={(event) => setSetup((old) => ({ ...old, tiers: { ...old.tiers, [tier]: event.target.value } }))}><option value="">{canFinish ? (currentInventory && modelNames.length ? 'Choose a local model automatically' : 'Choose a model') : 'No available models'}</option>{setup.tiers[tier] && !choices.includes(setup.tiers[tier]!) && !candidates.includes(setup.tiers[tier]!) && <option disabled value={setup.tiers[tier]}>{setup.tiers[tier]} (unavailable)</option>}{choices.length > 0 && <optgroup label={currentInventory ? 'Ollama' : 'Saved local models (not connected)'}>{[...new Set(choices)].map((name) => <option key={name} value={name} disabled={!currentInventory}>{name}</option>)}</optgroup>}{apiProfiles.length > 0 && <optgroup label="Cloud API models">{apiProfiles.map((profile) => <option key={profile.id} value={'api:' + profile.id}>{profile.name || profile.label} · {profile.providerModel}</option>)}</optgroup>}</select></label>)}
      <h3>Cloud model keys and profiles</h3><ProviderKeyFields onNotice={setNotice} onChanged={() => void loadApiProfiles()} /><ApiModelForm onSaved={() => void loadApiProfiles()} onNotice={setNotice} />
      {apiProfiles.length > 0 && <p className="oc-page-subtitle">{apiProfiles.length} cloud model profile{apiProfiles.length === 1 ? '' : 's'} available for tier assignment.</p>}
    </section>
    <section className="oc-setup-section"><h2>3. Search keys (optional)</h2><SearchKeyFields onNotice={setNotice} /></section>
    <section className="oc-setup-section"><h2>4. Optional connections (phone, Discord, email)</h2><p>All optional, and all changeable later in Settings → Connections. Each card has a step-by-step guide — nothing here needs a terminal or file editing.</p><ConnectionsSettings /></section>
    <div className="oc-setup-footer"><p role="status">{notice || (loading ? 'Checking setup…' : 'Keys remain local and masked. They are never added to chats or exports.')}</p><button type="button" className="oc-shell-button primary" disabled={starting || loading || !canFinish} onClick={() => void finish()}>Finish setup</button></div>
  </section>;
}

const CATALOG_ENDPOINTS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  nvidia: 'https://integrate.api.nvidia.com/v1',
};

function QuickStart({ onComplete }: { onComplete: () => void }) {
  const [mode, setMode] = useState<'local' | 'cloud'>('local');
  const [advanced, setAdvanced] = useState(false);
  const [port, setPort] = useState(11434);
  const [inventory, setInventory] = useState<OllamaInventory | null>(null);
  const [localModel, setLocalModel] = useState('');
  const [profiles, setProfiles] = useState<ApiProfile[]>([]);
  const [profileId, setProfileId] = useState('');
  const [cloud, setCloud] = useState({ provider: 'openai', apiKey: '', model: '' });
  const [catalogue, setCatalogue] = useState<Array<{ id: string; label?: string }>>([]);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState('');
  const running = useRef(false);
  const [notice, setNotice] = useState('Checking for Ollama…');
  const [error, setError] = useState('');
  const [downloadPercent, setDownloadPercent] = useState<number | null>(null);
  const api = window.ramoDesktop.apiProviders;

  const applyOllamaInventory = useCallback((found: OllamaInventory, preferred?: string) => {
    setInventory(found);
    const chatModels = found.models.filter(isLocalOllamaChatModel);
    setLocalModel((current) => [preferred, current].find((name) => chatModels.some((row) => row.name === name)) || pickOllamaStarter(chatModels));
  }, []);
  const checkOllama = useCallback(async (selectedPort: number, preferred?: string) => {
    if (!Number.isInteger(selectedPort) || selectedPort < 1 || selectedPort > 65535) throw new Error('Enter a valid Ollama port.');
    const found = await window.ramoDesktop.ollamaModels(selectedPort) as OllamaInventory;
    applyOllamaInventory(found, preferred);
  }, [applyOllamaInventory]);

  const run = useCallback(async (name: string, message: string, action: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(name);
    setNotice(message);
    setError('');
    try { await action(); }
    catch (error) { setError(readableError(error)); }
    finally { setNotice(''); setBusy(''); running.current = false; }
  }, []);

  useEffect(() => {
    void run('check', 'Checking for Ollama…', async () => {
      const saved = await setupBridge().get();
      setPort(saved.ollamaPort);
      const found = await api.list() as ApiProfile[];
      setProfiles(found);
      if (found.length && saved.tiers.fast?.startsWith('api:')) {
        setMode('cloud');
        setProfileId(saved.tiers.fast.slice(4));
      }
      await checkOllama(saved.ollamaPort, saved.tiers.fast);
    });
  }, [api, checkOllama, run]);

  const complete = async (model: string) => {
    await setupBridge().save({ complete: true, ollamaPort: port, tiers: { fast: model, smart: model, superSmart: model } });
    const rawModel = model.startsWith('api:') ? model.slice(4) : model;
    window.RamoState?.set?.('Assistant Model', rawModel);
    window.RamoState?.set?.('Research Report Model', rawModel);
    await refreshApiRegistry(true).catch(() => undefined);
    onComplete();
  };
  const download = () => void run('download', 'Starting the download…', async () => {
    setDownloadPercent(null);
    const off = setupBridge().onPullProgress((progress) => {
      setDownloadPercent(progress.percent);
      setNotice(progress.phase === 'downloading' ? 'Downloading a model file…' : 'Preparing the model…');
    });
    try {
      const name = await setupBridge().pullStarter(port);
      await checkOllama(port, name);
    } finally {
      off();
      setDownloadPercent(null);
    }
  });
  const tryLocal = () => void run('test', 'Waiting for a test reply. The first reply can take a minute…', async () => {
    await setupBridge().testLocal(port, localModel);
    await complete(localModel);
  });

  const updateCloud = (value: Partial<typeof cloud>) => {
    setCloud((current) => ({ ...current, ...value }));
    if ('provider' in value || 'apiKey' in value) {
      setCatalogue([]);
      setFilter('');
    }
  };
  const loadModels = () => void run('models', 'Loading the provider’s model list…', async () => {
    const result = await api.models({ endpoint: CATALOG_ENDPOINTS[cloud.provider], apiKey: cloud.apiKey.trim() });
    setCatalogue(Array.isArray(result?.models) ? result.models : []);
    setFilter('');
  });
  const tryCloud = () => void run('test', 'Waiting for a test reply from the provider…', async () => {
    let id = profileId;
    let added = false;
    if (!id) {
      const before = new Set((await api.list() as ApiProfile[]).map((profile) => profile.id));
      const rows = await api.save({ ...cloud, name: cloud.model.trim().slice(0, 80), auth: 'bearer' }) as ApiProfile[];
      const saved = rows.find((row) => !before.has(row.id) && row.provider === cloud.provider && row.providerModel === cloud.model.trim());
      if (!saved) throw new Error('Could not find the saved model. Check Advanced setup.');
      id = saved.id;
      added = true;
    }
    try {
      const requestId = crypto.randomUUID();
      let answered = false;
      const off = api.onChunk((packet: { requestId: string; event?: { choices?: Array<{ delta?: { content?: string } }> } }) => {
        if (packet.requestId === requestId && packet.event?.choices?.some((choice) => choice.delta?.content?.trim())) {
          answered = true;
        }
      });
      const timeout = window.setTimeout(() => api.abort(requestId), 90_000);
      try {
        await api.chat(id, requestId, {
          messages: [{ role: 'user', content: 'Reply with a short hello.' }],
          // Use the same neutral token budget and adapter as a real chat.
          // Some providers count reasoning against this budget too.
          max_tokens: 2048,
        });
        if (!answered) throw new Error('No text came back. Choose a chat model and try again.');
      } finally {
        window.clearTimeout(timeout);
        off();
      }
    } catch (error) {
      // Do not leave an unverified profile or its pasted credential behind.
      if (added) await api.remove(id).catch(() => undefined);
      throw error;
    }
    await complete('api:' + id);
  });

  if (advanced) return <>
    <div className="oc-setup-screen"><button type="button" className="oc-shell-button-quiet" onClick={() => setAdvanced(false)}>Back to quick setup</button></div>
    <SetupScreen onComplete={onComplete} />
  </>;
  const ollamaPresent = inventory?.online || inventory?.installed;
  const chatModels = (inventory?.models || []).filter(isLocalOllamaChatModel);
  const hasRemoteModels = inventory?.models.some(isRemoteOllamaModel);
  const localReady = !!inventory?.online && inventory.port === port && chatModels.some((model) => model.name === localModel);
  const visibleModels = catalogue.filter((model) => (model.id + ' ' + (model.label || '')).toLowerCase().includes(filter.trim().toLowerCase()));
  return <section className="oc-setup-screen" aria-label="Ramo quick setup" aria-busy={!!busy}>
    <div className="oc-setup-heading"><div><h1>Welcome to Ramo</h1><p>Connect one model to start chatting. You can add others later.</p></div></div>
    <div className="oc-page-row" role="group" aria-label="Where Ramo runs">
      <button type="button" aria-pressed={mode === 'local'} className={'oc-shell-button' + (mode === 'local' ? ' primary' : '')} disabled={!!busy} onClick={() => { setMode('local'); setError(''); }}>Use this PC</button>
      <button type="button" aria-pressed={mode === 'cloud'} className={'oc-shell-button' + (mode === 'cloud' ? ' primary' : '')} disabled={!!busy} onClick={() => { setMode('cloud'); setError(''); }}>Use a cloud provider</button>
    </div>
    {mode === 'local' ? <section className="oc-setup-section">
      <h2>Chat using Ollama</h2><p>The model runs on this PC. You don’t need a cloud account.</p>
      {inventory?.online && port === inventory.port && hasRemoteModels && <p className="oc-setup-guide">Models that run remotely through Ollama aren’t available in this local setup.</p>}
      {(!inventory?.online || port !== inventory.port) && <>
        <p role="status">{busy === 'start' ? 'Starting Ollama. Ramo will check for models automatically…' : busy === 'check' ? 'Checking for Ollama…' : ollamaPresent ? 'Ollama is installed but Ramo hasn’t connected to this port.' : 'Install Ollama for Windows first, then come back here.'}</p>
        <div className="oc-page-row">
          {!ollamaPresent && <button type="button" className="oc-shell-button primary" disabled={!!busy} onClick={() => void run('install', '', () => setupBridge().downloadOllama())}>Get Ollama</button>}
          {ollamaPresent && <button type="button" className="oc-shell-button primary" disabled={!!busy} onClick={() => void run('start', 'Starting Ollama…', async () => {
            try {
              const found = await setupBridge().startOllama(port);
              applyOllamaInventory(found);
            } catch (error) { throw new Error(ollamaStartError(error, port)); }
          })}>{busy === 'start' ? 'Starting…' : 'Start Ollama'}</button>}
          <button type="button" className="oc-shell-button" disabled={!!busy} onClick={() => void run('check', 'Checking again…', () => checkOllama(port))}>Check again</button>
        </div>
      </>}
      {inventory?.online && port === inventory.port && !chatModels.length && <>
        <p>{inventory.models.length ? 'None of the listed models can chat on this PC.' : 'No models are installed yet.'} Download the starter chat model (1.4 GB), or use a cloud provider.</p>
        <div className="oc-page-row">
          <button type="button" className="oc-shell-button primary" disabled={!!busy} onClick={download}>Download starter model</button>
          {busy === 'download' && <button type="button" className="oc-shell-button-quiet" onClick={() => void setupBridge().cancelPull()}>Cancel download</button>}
          <button type="button" className="oc-shell-button-quiet" disabled={!!busy} onClick={() => void run('check', 'Checking again…', () => checkOllama(port))}>Check again</button>
        </div>
        {busy === 'download' && <progress aria-label="Current model file download progress" max={100} value={downloadPercent ?? undefined} />}
      </>}
      {inventory?.online && port === inventory.port && chatModels.length > 0 && <label className="oc-page-field">Installed chat model
        <select value={localModel} disabled={!!busy} onChange={(event) => setLocalModel(event.target.value)}>{chatModels.map((model) => <option value={model.name} key={model.name}>{model.name}</option>)}</select>
      </label>}
      <details className="oc-setup-guide">
        <summary>Different Ollama port?</summary>
        <label className="oc-page-field">Port<input type="number" min={1} max={65535} value={port} disabled={!!busy} onChange={(event) => setPort(Number(event.target.value))} /></label>
        <button type="button" className="oc-shell-button" disabled={!!busy} onClick={() => void run('check', 'Checking this port…', () => checkOllama(port))}>Check this port</button>
      </details>
    </section> : <section className="oc-setup-section">
      <h2>Connect your provider</h2><p>Use an API key from your provider account. A chat subscription alone may not include API use.</p>
      {profiles.length > 0 && <label className="oc-page-field">Cloud profile<select disabled={!!busy} value={profileId} onChange={(event) => setProfileId(event.target.value)}><option value="">Add a new model</option>{profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name || profile.label || profile.providerModel}</option>)}</select></label>}
      {!profileId && <div className="oc-setup-key-list">
        <label className="oc-page-field">Provider<select disabled={!!busy} value={cloud.provider} onChange={(event) => updateCloud({ provider: event.target.value, apiKey: '', model: '' })}>{PROVIDERS.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select></label>
        <label className="oc-page-field">API key<input type="password" autoComplete="new-password" spellCheck={false} disabled={!!busy} value={cloud.apiKey} onChange={(event) => updateCloud({ apiKey: event.target.value })} /></label>
        {CATALOG_ENDPOINTS[cloud.provider] && <button type="button" className="oc-shell-button" disabled={!!busy || !cloud.apiKey.trim()} onClick={loadModels}>Show available models</button>}
        {catalogue.length > 0 && <>
          <label className="oc-page-field">Search model names<input disabled={!!busy} value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
          <label className="oc-page-field">Choose a model<select disabled={!!busy} value={visibleModels.some((row) => row.id === cloud.model) ? cloud.model : ''} onChange={(event) => updateCloud({ model: event.target.value })}><option value="">{visibleModels.length ? 'Choose one' : 'No matches'}</option>{visibleModels.map((model) => <option key={model.id} value={model.id}>{model.label ? model.label + ' (' + model.id + ')' : model.id}</option>)}</select></label>
        </>}
        <details className="oc-setup-guide" open={!CATALOG_ENDPOINTS[cloud.provider] || undefined}><summary>Enter a model ID instead</summary><label className="oc-page-field">Model ID<input disabled={!!busy} placeholder="Copy the ID from your provider" value={cloud.model} onChange={(event) => updateCloud({ model: event.target.value })} /></label></details>
      </div>}
      <p>Testing sends one short message to your provider and may use a small amount of API credit.</p>
    </section>}
    <div className="oc-setup-footer">
      <button type="button" className="oc-shell-button-quiet" disabled={!!busy} onClick={() => setAdvanced(true)}>Advanced setup</button>
      <button type="button" className="oc-shell-button primary" disabled={!!busy || (mode === 'local' ? !localReady : (!profileId && (!cloud.apiKey.trim() || !cloud.model.trim())))} onClick={mode === 'local' ? tryLocal : tryCloud}>Test and open chat</button>
    </div>
    <p role="status">{notice}</p>
    {error && <p role="alert">Couldn’t complete that step. {error}</p>}
    <p className="oc-setup-guide">Phone, Discord, email, and model tiers can wait. Find them in Settings after setup.</p>
  </section>;
}

export function SetupGate() {
  const [state, setState] = useState<'loading' | 'required' | 'done'>('loading');
  useEffect(() => { if (appMode.mode !== 'personal') void setupBridge().get().then((setup) => setState(setup.complete ? 'done' : 'required')).catch(() => setState('required')); }, []);
  if (appMode.mode === 'personal' || state === 'done') return null;
  return <div className="oc-setup-backdrop">{state === 'required' ? <QuickStart onComplete={() => setState('done')} /> : <div className="oc-setup-loading" role="status">Checking Ramo setup…</div>}</div>;
}

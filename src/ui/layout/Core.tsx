import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { agent, type CoreStatus } from '../agent-client';
import { AsterSvg, computeCoreState, useCoreMotion } from '../lib/core';
import { useGpuReading } from '../lib/gpu-reading';
import { gpuAmbient } from '../lib/gpu-ambient';
import { cleanModelName } from '../lib/models';
import './core.css';

const arc = 'M 87 362 A 210 210 0 0 0 473 362';

export function useCoreStatus(enabled = true) {
  const [snapshot, setSnapshot] = useState<CoreStatus | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let mounted = true;
    let timer: number;
    const poll = async () => {
      try {
        if (document.hidden) return;
        const value = await agent.coreStatus();
        if (mounted) { setSnapshot(value); setConnectionLost(false); }
      } catch {
        if (mounted) { setSnapshot(null); setConnectionLost(true); }
      } finally {
        if (mounted) timer = window.setTimeout(poll, 4000);
      }
    };
    void poll();
    return () => { mounted = false; window.clearTimeout(timer); };
  }, [enabled]);
  return { snapshot, connectionLost };
}

type CoreReading = ReturnType<typeof useCoreStatus>;

function taskLabel(task: CoreStatus['task'] | undefined) {
  return task?.status === 'cancelling' ? 'Stopping' : task?.status === 'preparing' ? 'Preparing' : task ? 'Working' : 'Ready';
}

export function CoreReadout({ reading, open, onToggle }: { reading: CoreReading; open: boolean; onToggle: () => void }) {
  const { snapshot, connectionLost } = reading;
  const task = snapshot?.task;
  // The selected model belongs to the chat picker. Neither device VRAM nor
  // the list of reachable models tells us what is loaded in GPU memory.
  const model = task?.model ? snapshot?.models.find(entry => entry.id === task.model)?.label || cleanModelName(task.model) : '';
  const label = snapshot ? taskLabel(task) : connectionLost ? 'Offline' : 'Connecting';
  const description = model ? label + ' · ' + model : label;
  return <button type="button" className="ramo-core-readout" aria-label={'Core · ' + description}
    aria-expanded={open} aria-controls="ramo-inline-core" title={(open ? 'Close Core · ' : 'Open Core · ') + description} onClick={onToggle}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.8" strokeDasharray="6 3" fill="none" /><circle cx="12" cy="12" r="2.4" fill="currentColor" /></svg>
    <span className="ramo-core-readout-status">{label}{model && <small>{model}</small>}</span>
  </button>;
}

export function Core({ snapshot, connectionLost, home, chatModel }: CoreReading & { home?: boolean; chatModel?: string }) {
  const task = snapshot?.task;
  const models = snapshot?.models ?? [];
  const availableModels = models.filter(model => model.ready || model.starting);
  const target = task ? task.model : chatModel;
  const modelKey = (id: string) => id.replace(/^ollama:/, '').replace(/:latest$/, '');
  const selected = models.find(model => model.id === target) ?? (target
    ? models.find(model => model.id.startsWith('ollama:') && modelKey(model.id) === modelKey(target)) : undefined);
  const animationModel = selected ?? (!target && !task && availableModels.length === 1 ? availableModels[0] : undefined);
  const cloud = selected?.kind === 'api' || target?.startsWith('api:');
  const activeLabel = selected?.label || (target ? target.replace(/^ollama:/, '') : '');
  const modelStatus = cloud ? 'Cloud' : selected?.starting ? 'Starting' : selected?.ready ? 'Ready' : snapshot ? 'Not ready' : '';
  const taskModel = task?.model ? models.find(model => model.id === task.model)?.label || cleanModelName(task.model) : null;
  const status = snapshot ? taskLabel(task) : connectionLost ? 'Disconnected' : 'Connecting';
  const {gpu, stale} = useGpuReading(snapshot?.gpu, snapshot?.observedAt);
  const unavailable = stale ? 'GPU sample expired' : snapshot ? 'GPU readings unavailable' : status;
  const used = gpu?.memoryUsed;
  const total = gpu?.memoryTotal;
  const hasVram = used != null && Number.isFinite(used) && used >= 0 && total != null && Number.isFinite(total) && total > 0;
  const vram = hasVram ? Math.max(0, Math.min(100, used / total * 100)) : null;
  const vramLabel = hasVram ? (used / 1024).toFixed(1) + ' / ' + (total / 1024).toFixed(1) + ' GB' : stale ? 'Sample expired' : 'Unavailable';
  const sampledAt = gpu?.checkedAt && Number.isFinite(gpu.checkedAt) ? new Date(gpu.checkedAt) : null;
  const motion = useRef<HTMLDivElement>(null);
  const tool = task?.tool?.replaceAll('_', ' ');
  const activity = tool ? 'Reading ' + tool : task?.status === 'running' ? 'Responding' : task ? 'Thinking' : 'Ready';
  const coreState = computeCoreState(
    (name) => name === 'Assistant Model' ? (animationModel?.id || task?.model) : name === 'Core Activity' ? activity : undefined,
    () => undefined, 'core',
  );
  const ambient = gpuAmbient(gpu && {
    name: gpu.name || 'PC GPU', percent: gpu.utilization ?? null, vramUsedMiB: gpu.memoryUsed ?? null,
    vramTotalMiB: gpu.memoryTotal ?? null, temperatureC: gpu.temperature ?? null,
  }, animationModel?.id || task?.model || '', !!animationModel?.ready);
  useCoreMotion(motion, coreState, ambient);

  if (home) {
    // Partial quadratic for the original bottom-up sweep, not a second gauge.
    const f = (vram ?? 0) / 100;
    const fill = ['M8 108 Q', 8 + 24 * f, 108 - 51 * f, 8 + 48 * (1 - f) * f, 108 - 102 * f].join(' ');
    const load = gpu?.utilization;
    const temperature = gpu?.temperature;
    return <div role="region" id="ramo-core-layer" ref={motion} aria-label="Ramo Core"
      style={{ '--core-primary': ambient.color } as CSSProperties}>
      <AsterSvg />
      {gpu ? <div className="oc-core-gpu-readouts" aria-label="GPU status" data-gpu-layout="around-core">
        <div className="oc-core-gpu-model">
          <span>{gpu.selection === 'ollama' ? 'Ollama GPU' : 'PC GPU'}</span>
          <strong>{gpu.name}</strong>
          <i>Sampled {sampledAt?.toLocaleTimeString()}</i>
        </div>
        <div className="oc-core-gpu-metric oc-core-gpu-load">
          <strong>{load == null ? '—' : <>{Math.round(load)}<small>%</small></>}</strong><span>GPU load</span>
          {load != null && <div className="oc-core-gpu-meter" aria-hidden="true"><span style={{ width: load + '%' }} /></div>}
        </div>
        <div className="oc-core-gpu-metric oc-core-gpu-vram">
          <strong>{hasVram ? <>{(used / 1024).toFixed(1)}<small>{' / ' + (total / 1024).toFixed(1) + ' GB'}</small></> : '—'}</strong>
          <span>VRAM used</span><small>All apps</small>
          {hasVram && <svg className="oc-core-gpu-vram-arc" viewBox="0 0 40 114" preserveAspectRatio="none" aria-hidden="true">
            <path d="M8 108 Q32 57 8 6" fill="none" stroke="color-mix(in srgb, var(--core-primary) 38%, transparent)" strokeWidth="38" />
            {f > 0 && <path d={fill} fill="none" stroke="var(--core-primary)" strokeWidth="38" />}
          </svg>}
        </div>
        <div className="oc-core-gpu-metric oc-core-gpu-temperature">
          <strong>{temperature == null ? '—' : <>{Math.round(temperature)}<small>°C</small></>}</strong><span>Temperature</span>
        </div>
      </div> : <div className="oc-core-caption">{snapshot?.gpu?.name ? snapshot.gpu.name + ' · ' : ''}{unavailable}</div>}
      {(task || activeLabel) && <div className="ramo-classic-model" title={task?.title || activeLabel}>
        <span>{task ? 'Task model' : 'Chat model'}</span> {activeLabel}
        {modelStatus && <span> · {modelStatus}</span>}
        {task && <small>{status} · {task.title}</small>}
      </div>}
    </div>;
  }

  return <section id="ramo-inline-core" className="ramo-core-panel" aria-label="Ramo Core">
    <header><h2>Core</h2><p role="status">{status}{snapshot && snapshot.queued > 0 ? " · " + snapshot.queued + " queued" : null}</p></header>
    <div className="ramo-core-art" ref={motion} aria-hidden="true">
      <AsterSvg />
      {vram !== null && <svg viewBox="0 0 560 560" className="ramo-core-vram-arc">
        <path d={arc} pathLength="100" />
        <path d={arc} pathLength="100" strokeDasharray={String(vram) + ' 100'} style={{ stroke: ambient.color }} />
      </svg>}
    </div>
    {connectionLost && <p>Ramo is reconnecting. Live readings will return when the PC is reachable.</p>}
    {snapshot && <div className="ramo-core-readouts">
      <div className="ramo-core-hardware">
        <dl className="ramo-core-metrics">
        <div><dt>Device VRAM used</dt><dd title="All apps on this GPU, not just Ramo">{vramLabel}</dd></div>
        <div><dt>GPU load</dt><dd>{gpu?.utilization != null ? Math.round(gpu.utilization) + '%' : '—'}</dd></div>
        <div><dt>Temperature</dt><dd>{gpu?.temperature != null ? Math.round(gpu.temperature) + ' °C' : '—'}</dd></div>
        </dl>
        {snapshot.gpu?.name && <p className="ramo-core-gpu-name">{snapshot.gpu.name}</p>}
        {gpu && <p className="ramo-core-sample">All apps, not just Ramo{sampledAt ? <> · sampled <time dateTime={sampledAt.toISOString()}>{sampledAt.toLocaleTimeString()}</time></> : null}</p>}
      </div>
      <dl className="ramo-core-info">
        <div><dt>Current task</dt><dd>{task?.title || 'No task running'}{tool && <small>Using {tool}</small>}</dd></div>
        <div><dt>{taskModel ? 'Task model' : chatModel ? 'Chat model' : 'Models ready to use'}</dt><dd>{taskModel || (chatModel ? activeLabel : '') || (availableModels.length ? availableModels.map(model => model.label + (model.starting ? ' (starting)' : '')).join(', ') : 'None ready')}{target && modelStatus && <small>{modelStatus}</small>}</dd></div>
      </dl>
    </div>}
  </section>;
}

import { useEffect, useRef, useState } from 'react';
import { agent, type CoreStatus } from '../agent-client';
import { AsterSvg, computeCoreState, useCoreMotion } from '../lib/core';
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
  const ready = snapshot?.models.filter(model => model.ready) ?? [];
  const model = task?.model ? snapshot?.models.find(entry => entry.id === task.model)?.label || cleanModelName(task.model) : ready.length === 1 ? ready[0].label : '';
  const used = snapshot?.gpu.memoryUsed;
  const total = snapshot?.gpu.memoryTotal;
  const vram = snapshot?.gpu.available && used != null && total && total > 0
    ? (used / 1024).toFixed(1) + '/' + (total / 1024).toFixed(1) + ' GB' : '';
  const label = snapshot ? taskLabel(task) : connectionLost ? 'Offline' : 'Core';
  const description = [label, model, vram && vram + ' GPU memory used, including other apps'].filter(Boolean).join(' · ');
  return <button type="button" className="ramo-core-readout" aria-label={'Core · ' + description}
    aria-expanded={open} aria-controls="ramo-inline-core" data-has-vram={!!vram} title={description} onClick={onToggle}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.8" strokeDasharray="6 3" fill="none" /><circle cx="12" cy="12" r="2.4" fill="currentColor" /></svg>
    <span className="ramo-core-readout-status">{label}{model && <small>{model}</small>}</span>
    {vram && <strong>GPU memory {vram}</strong>}
  </button>;
}

export function Core({ snapshot, connectionLost }: CoreReading) {
  const task = snapshot?.task;
  const models = snapshot?.models ?? [];
  const availableModels = models.filter(model => model.ready || model.starting);
  const animationModel = models.find(model => model.id === task?.model) ?? (!task && availableModels.length === 1 ? availableModels[0] : undefined);
  const taskModel = task?.model ? models.find(model => model.id === task.model)?.label || cleanModelName(task.model) : null;
  const status = snapshot ? taskLabel(task) : connectionLost ? 'Disconnected' : 'Connecting';
  const gpu = snapshot?.gpu?.available ? snapshot.gpu : null;
  const used = gpu?.memoryUsed;
  const total = gpu?.memoryTotal;
  const hasVram = used != null && total != null && total > 0;
  const vram = hasVram ? Math.max(0, Math.min(100, used / total * 100)) : null;
  const vramLabel = hasVram ? (used / 1024).toFixed(1) + ' / ' + (total / 1024).toFixed(1) + ' GB' : 'Unavailable';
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
        <div><dt>GPU memory used</dt><dd title="Includes memory used by other apps on this GPU">{vramLabel}</dd></div>
        <div><dt>GPU load</dt><dd>{gpu?.utilization != null ? Math.round(gpu.utilization) + '%' : '—'}</dd></div>
        <div><dt>Temperature</dt><dd>{gpu?.temperature != null ? Math.round(gpu.temperature) + ' °C' : '—'}</dd></div>
        </dl>
        {gpu?.name && <p className="ramo-core-gpu-name">{gpu.name}</p>}
      </div>
      <dl className="ramo-core-info">
        <div><dt>Current task</dt><dd>{task?.title || 'No task running'}{tool && <small>Using {tool}</small>}</dd></div>
        <div><dt>{taskModel ? 'Task model' : 'Available models'}</dt><dd>{taskModel || (availableModels.length ? availableModels.map(model => model.label + (model.starting ? ' (starting)' : '')).join(', ') : 'None ready')}</dd></div>
      </dl>
    </div>}
  </section>;
}

import { useEffect, useState } from 'react';
import { activeChat } from '../lib/chat';
import { useShell } from '../lib/hooks';

type Project = { cwd: string; name?: string; trusted?: boolean };
const workRequest = (method: string, params: Record<string, unknown> = {}) => window.ramoDesktop.work.request(method, params);

export function WorkspacePicker({ draftCwd, onDraftChange }: { draftCwd: string; onDraftChange: (cwd: string) => void }) {
  const { chat, bumpChat, busy, draftChat, showToast } = useShell();
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const cwd = draftChat ? draftCwd : chat?.pi?.mode === 'project' ? chat.pi.cwd || '' : '';
  const mode = cwd ? 'project' : 'assistant';
  const label = cwd ? cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd : 'Assistant';

  useEffect(() => {
    if (!open) return;
    void workRequest('projects').then((rows) => setProjects(Array.isArray(rows) ? rows as Project[] : [])).catch(() => setProjects([]));
  }, [open]);

  const openWorkspace = async (nextMode: 'assistant' | 'project', nextCwd?: string) => {
    if (busy) return;
    if (draftChat) {
      onDraftChange(nextMode === 'project' ? nextCwd || '' : '');
      setOpen(false);
      return;
    }
    try {
      if (!chat || activeChat()?.id !== chat.id) return;
      const targetChat = chat;
      const home = nextMode === 'assistant' ? String(await workRequest('assistantHome')) : String(nextCwd || cwd);
      if (!home || (nextMode === 'project' && !nextCwd && !cwd)) return;
      const api = window.RamoApplication as { request(method: string, params?: Record<string, unknown>): Promise<unknown> };
      const currentModel = String(window.RamoState?.get?.('Assistant Model') ?? '');
      const models = await workRequest('models') as Array<{ id?: string; model?: string; ready?: boolean }>;
      const selected = models.find((model) => model.id === currentModel || model.model === currentModel) ?? models.find((model) => model.ready) ?? models[0];
      await api.request('open', {
        key: targetChat?.id, chatId: targetChat?.id, sessionId: targetChat?.pi?.id, cwd: home, mode: nextMode, trusted: true, rebindCwd: true,
        model: selected?.id || selected?.model || currentModel, thinking: (window.RamoState?.get?.('Assistant Thinking') || 'on') !== 'off',
        permission: targetChat?.pi?.permission ?? window.RamoState?.get?.('Tool Access') ?? undefined,
      });
      bumpChat();
      setOpen(false);
    } catch (error) { showToast(String(error)); }
  };

  const chooseProject = async () => {
    if (busy) return;
    try {
      const project = await workRequest('chooseProject') as Project | null;
      if (project?.cwd) await openWorkspace('project', project.cwd);
    } catch { /* cancellation */ }
  };

  return <details className="oc-chat-workspace-options" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary title={cwd || undefined}>Workspace · {label}</summary>
    {open && <div className="oc-workspace-panel" aria-label="Workspace">
      <button type="button" aria-pressed={mode === 'assistant'} disabled={busy} onClick={() => void openWorkspace('assistant')}>Assistant</button>
      {projects.map((project) => <button type="button" key={project.cwd} aria-pressed={mode === 'project' && project.cwd === cwd} title={project.cwd} disabled={busy} onClick={() => void openWorkspace('project', project.cwd)}><strong>{project.name || project.cwd.split(/[\\/]/).filter(Boolean).at(-1) || project.cwd}</strong><small>{project.cwd}</small></button>)}
      {mode === 'project' && !projects.some((project) => project.cwd === cwd) ? <button type="button" aria-pressed="true" title={cwd}><strong>{label}</strong><small>{cwd}</small></button> : null}
      <button type="button" className="oc-workspace-choose" disabled={busy} onClick={() => void chooseProject()}>Choose project…</button>
    </div>}
  </details>;
}

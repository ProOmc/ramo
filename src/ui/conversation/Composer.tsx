import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useShell } from '../lib/hooks';
import { assistantApi } from '../lib/chat';
import { useContextUsage } from '../lib/context';
import {
  MAX_FILES, prepare, source, type RamoImage,
} from '../lib/image-core';
import { availableModelChoices, matchesModelChoice, pickDefaultModelChoice, refreshApiRegistry, type ModelChoice } from '../lib/models';
import { useChatDraft } from '../lib/useChatDraft';
import { attachmentBatch } from '../lib/attachment-batch';
import { useDialogFocus } from '../lib/useDialogFocus';
import { WorkspacePicker } from './WorkspacePicker';

const ICON_PAPERCLIP = '<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l7.8-7.79a4 4 0 0 1 5.65 5.66l-7.78 7.8a2 2 0 0 1-2.83-2.84l7.07-7.07"/></svg>';
const ICON_MIC = '<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.8 11.4v.6a6.2 6.2 0 0 0 12.4 0v-.6M12 18.4V21M9 21h6"/></svg>';
const ICON_SEND = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12L20 4l-5 16-3.1-7.9L4 12z"/><path d="m12 12 8-8"/></svg>';
const ICON_STOP = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect class="oc-stop-glyph" x="6.5" y="6.5" width="11" height="11" rx="2.4"/></svg>';
const ICON_MORE = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>';
const ICON_SEARCH = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21 21-4.3-4.3M17 10.6a6.4 6.4 0 1 1-12.8 0 6.4 6.4 0 0 1 12.8 0z"/></svg>';
const ICON_GEAR = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.1"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

import { ApiModelDialog } from '../dialogs/ApiModelDialog';


const EMPTY_IMAGES: RamoImage[] = [];
const DRAFT_ATTACHMENT_KEY = 'ramo-new-chat-text-attachment';
const TEXT_ATTACHMENT_LIMIT = 24000;
type ComposerDocument = { kind?: string; images?: RamoImage[]; videos?: Array<{ data: string; mimeType: string; name: string }>; name?: string; content?: string; originalCharacters?: number; truncated?: boolean; attachedAt?: string };

function loadDraftAttachment(): ComposerDocument | null {
  try {
    const value = JSON.parse(localStorage.getItem(DRAFT_ATTACHMENT_KEY) || 'null');
    if (value?.kind !== 'text' || typeof value.name !== 'string' || typeof value.content !== 'string'
      || value.content.length > TEXT_ATTACHMENT_LIMIT) return null;
    return {
      kind: 'text', name: value.name, content: value.content, truncated: value.truncated === true,
      originalCharacters: Number.isFinite(value.originalCharacters) ? value.originalCharacters : value.content.length,
    };
  } catch { return null; }
}

export function Composer() {
  const {
    busy, showToast, clearToast, chatVersion, bumpChat, submitPendingUser,
    messages, setPage, activeChatId, draftChat, chatNavigation, endDraftChat,
  } = useShell();
  const [isolateDraft,isolate]=useState(false);
  const [draftCwd, setDraftCwd] = useState('');
  const [draftModel, setDraftModel] = useState<string | undefined>(() => {
    try { return localStorage.getItem('ramo-draft-model') || undefined; } catch { return undefined; }
  });
  useEffect(() => {
    if (!draftChat) { setDraftCwd(''); isolate(false); }
  }, [draftChat]);
  const targetId = draftChat ? '__draft' : String(activeChatId);
  const activeTarget = useRef(targetId);
  activeTarget.current=targetId;
  const { draft: value, setDraft: setValue, beginSend } = useChatDraft(targetId);
  // What a message sent while Ramo works does: wait for the turn (queue) or
  // join it now (steer).
  const [queueMode, setQueueMode] = useState<'follow' | 'steer'>('follow');
  const [sttActive, setSttActive] = useState(false);
  const [sttNote, setSttNote] = useState<string | null>(null);
  const [sttPhase, setSttPhase] = useState<'setup' | 'listening' | 'processing' | 'error'>('setup');
  const draftCreated = useRef<string | undefined>(undefined);
  const preparingSend = useRef(false);
  const [processing, setProcessing] = useState(false);
  const [imageError, setImageError] = useState('');
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const [modelRecovery, setModelRecovery] = useState('');
  const [modelLoading, setModelLoading] = useState(false);
  const [modelSaving, setModelSaving] = useState(false);
  const [modelSaveFailed, setModelSaveFailed] = useState(false);
  const modelCheckPending = useRef(false);
  useEffect(() => { setModelQuery('');setModelRecovery('');setModelSaveFailed(false);setModelMenuOpen(false); }, [targetId]);
  const [apiDialogOpen, setApiDialogOpen] = useState(false);
  const [registryVersion, setRegistryVersion] = useState(0);
  type PaletteItem = { name: string; description: string; argumentHint?: string; kind: 'prompt' | 'skill' };
  const [palette, setPalette] = useState<PaletteItem[]>([]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const composerRef = useRef<HTMLDivElement>(null);
  const modelChipRef = useRef<HTMLButtonElement>(null);
  const commandChipRef = useRef<HTMLButtonElement>(null);
  const modelMenuRef = useDialogFocus<HTMLDivElement>(() => setModelMenuOpen(false), false, modelMenuOpen, modelChipRef);
  const paletteMenuRef = useDialogFocus<HTMLDivElement>(() => setPaletteOpen(false), false, paletteOpen, commandChipRef);
  const filePickerRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const sttBase = useRef('');
  const sttUnsubscribe = useRef<(() => void) | null>(null);
  useEffect(() => () => { sttUnsubscribe.current?.(); sttUnsubscribe.current = null; }, []);
  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    const request = (window as unknown as { RamoRuntime?: { request?: (m: string) => Promise<unknown> } }).RamoRuntime?.request;
    if (!request) return;
    void request('palette').then((raw) => {
      const data = raw as { prompts?: { name: string; description: string; argumentHint?: string }[]; skills?: { name: string; description: string }[] };
      const items: PaletteItem[] = [
        ...(data?.prompts ?? []).map((item) => ({ ...item, kind: 'prompt' as const })),
        ...(data?.skills ?? []).map((item) => ({ name: item.name, description: item.description, kind: 'skill' as const })),
      ];
      setPalette(items);
    }).catch(() => setPalette([]));
  }, []);
  const api = assistantApi() as unknown as {
    session?: { chatId?: string } | null;
    pendingDocument?: ComposerDocument | null;
    askAI?: (args: Record<string, unknown>) => Promise<unknown>;
    setComposerAttachment?: (chatId: string, document: ComposerDocument | null, onlyIfEmpty?: boolean) => boolean;
    createChatSession?: (draft: { createdId?: string; isCurrent: () => boolean }) => Promise<string>;
    cancel?: () => unknown;
    liveThinking?: boolean;
    setLiveThinking?: (value: boolean) => Promise<unknown>;
    modelName?: () => string;
  };

  // Keep an unavailable saved choice visible until the user changes it.
  useEffect(() => {
    void refreshApiRegistry(true).then(() => {
      setRegistryVersion((v) => v + 1);
      try {
        const saved = window.RamoState?.get?.('Assistant Model');
        const allChoices = availableModelChoices();
        if (!saved) {
          const pick = pickDefaultModelChoice(allChoices);
          if (pick) (window.RamoState as unknown as { set?: (k: string, v: string) => void } | undefined)?.set?.('Assistant Model', pick.name);
        }
      } catch { /* non-fatal: the picker still works with its defaults */ }
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  type PendingDocument = ComposerDocument;
  // New chat is a virtual draft. Its attachments must never be stored in the
  // real conversation underneath it, including while first-send setup awaits IPC.
  const [initialDraftDocument] = useState(loadDraftAttachment);
  const draftDocument = useRef(initialDraftDocument);
  const store = (api as any)?.engine?.store;
  const currentDocument = () => draftChat ? draftDocument.current : api?.pendingDocument;
  const pendingDocument = currentDocument();
  const images = pendingDocument?.images ?? EMPTY_IMAGES;
  const setDocument = (next: PendingDocument | null) => {
    if (!draftChat && store?.activeChat()?.id !== targetId) return;
    let saved = true;
    if (draftChat) {
      draftDocument.current = next;
      try {
        if (next?.kind === 'text') localStorage.setItem(DRAFT_ATTACHMENT_KEY, JSON.stringify(next));
        else localStorage.removeItem(DRAFT_ATTACHMENT_KEY);
      } catch { saved = false; }
    } else {
      saved = api?.setComposerAttachment?.(targetId, next) === true;
    }
    if (!saved) showToast(next ? 'The attachment is here for now, but Ramo couldn’t save it for next time.' : 'The attachment was removed here, but Ramo couldn’t update the saved draft.');
    bumpChat();
  };
  const updateImages = (next: RamoImage[]) => {
    setDocument(next.length ? { kind: 'images', name: next.length === 1 ? next[0].name : next.length + ' images', images: next, content: '' } : null);
  };

  const addFiles = async (files: File[]) => {
    if (!files.length) return;
    if (processing) { setImageError('Wait for image preparation to finish.'); return; }
    if (busy) { setImageError('Stop the active response before adding images.'); return; }
    if (pendingDocument && pendingDocument.kind !== 'images') { setImageError('Remove the attached text document before adding images.'); return; }
    if (images.length + files.length > MAX_FILES) { setImageError('Attach up to 4 images. Remove an image or choose fewer files.'); return; }
    setProcessing(true);
    setImageError('Preparing images…');
    const prepared: RamoImage[] = [];
    try {
      for (const file of files) prepared.push(await prepare(file));
      const combined = [...images, ...prepared];
      if (combined.reduce((total, image) => total + image.data.length * 3 / 4, 0) > 8 * 1024 * 1024) {
        throw new Error('These prepared images exceed 8 MiB together. Attach fewer images or export smaller copies.');
      }
      updateImages(combined);
      setImageError('');
    } catch (error) {
      setImageError(error instanceof Error ? error.message : String(error));
    } finally {
      setProcessing(false);
      if (filePickerRef.current) filePickerRef.current.value = '';
    }
  };

  const addAnyFiles = async (files: File[]) => {
    if (!files.length) return;
    if (busy) { setImageError('Stop the active response before adding files.'); return; }
    if (processing) { setImageError('Wait for attachment preparation to finish.'); return; }
    const kind = attachmentBatch(files);
    if (kind === 'unsupported') {
      setImageError('That file type is not supported. Choose images, videos (MP4/MOV/WebM), or text/code files. No files were attached.');
      return;
    }
    if (kind === 'mixed') { setImageError('Choose one attachment type at a time. No files were attached.'); return; }
    if (pendingDocument && pendingDocument.kind !== kind) {
      setImageError('Remove the current attachment before adding another type. No files were attached.');
      return;
    }
    if (kind === 'images') { await addFiles(files); return; }
    setProcessing(true);
    try {
      if (kind === 'videos') {
        const existing = pendingDocument?.videos ?? [];
        if (existing.length + files.length > 2) { setImageError('Attach up to two videos.'); return; }
        const oversize = files.find((file) => file.size > 25 * 1024 * 1024);
        if (oversize) { setImageError(`“${oversize.name}” is larger than the 25 MB video limit.`); return; }
        const prepared = [];
        for (const file of files) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          let binary = '';
          for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
          prepared.push({ data: btoa(binary), mimeType: file.type || 'video/mp4', name: file.name });
        }
        const videos = [...existing, ...prepared];
        setDocument({ kind: 'videos', name: videos.length === 1 ? videos[0].name : videos.length + ' videos', videos, content: '' });
        setImageError('');
      } else {
        if (files.length > 1) { setImageError('Attach only one text file at a time. No files were attached.'); return; }
        const file = files[0];
        if (file.size > 2 * 1024 * 1024) { setImageError(`“${file.name}” is too large to attach — keep it under 2 MB.`); return; }
        const full = await file.text();
        let content = full.slice(0, TEXT_ATTACHMENT_LIMIT);
        if (/[\uD800-\uDBFF]$/.test(content)) content = content.slice(0, -1);
        const truncated = full.length > content.length;
        setDocument({ kind: 'text', name: file.name, content, originalCharacters: full.length, truncated, attachedAt: new Date().toISOString() });
        setImageError(`${pendingDocument ? 'Replaced the text attachment with' : 'Attached'} ${file.name}${truncated ? ` — first ${content.length.toLocaleString()} of ${full.length.toLocaleString()} characters.` : '.'}`);
      }
    } catch {
      setImageError(kind === 'videos' ? 'Could not read that video file.' : `Could not read “${files[0].name}” as text.`);
    } finally {
      setProcessing(false);
    }
  };

  // Paste/drop images directly onto the composer.
  useEffect(() => {
    const host = inputRef.current?.closest('#ramo-composer-v180');
    if (!host) return undefined;
    const onPaste = (event: Event) => {
      const items = (event as ClipboardEvent).clipboardData?.items ?? [];
      const files = Array.from(items).filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((f): f is File => !!f);
      if (files.length) { event.preventDefault(); void addAnyFiles(files); }
    };
    const onDrop = (event: Event) => {
      const files = Array.from((event as DragEvent).dataTransfer?.files ?? []);
      if (files.length) { event.preventDefault(); void addAnyFiles(files); }
    };
    const onDragOver = (event: Event) => {
      if (Array.from((event as DragEvent).dataTransfer?.types ?? []).includes('Files')) {
        event.preventDefault();
        (event as DragEvent).dataTransfer!.dropEffect = 'copy';
      }
    };
    host.addEventListener('paste', onPaste);
    host.addEventListener('drop', onDrop);
    host.addEventListener('dragover', onDragOver);
    return () => {
      host.removeEventListener('paste', onPaste);
      host.removeEventListener('drop', onDrop);
      host.removeEventListener('dragover', onDragOver);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, images, processing, targetId, pendingDocument]);

  const onSubmit = async (event?: FormEvent) => {
    event?.preventDefault?.();
    const text = value.trim();
    const navigation = chatNavigation.current;
    const stillHere = () => navigation === chatNavigation.current && activeTarget.current === targetId;
    if (preparingSend.current || (!draftChat && store?.activeChat()?.id !== targetId)) return;
    setSttNote(null);
    if (busy) {
      if (draftChat) { showToast('Ramo is answering in another chat. Open that chat to stop it, then send here.'); return; }
      if (!text) {
        // Stop belongs to the chat that owns the running turn. In another chat
        // the button is a no-op instead of aborting someone else's answer.
        if (generatingHere) { void api?.cancel?.(); bumpChat(); }
        else showToast('Ramo is answering in another chat. Open that chat to stop it.');
        return;
      }
      if (images.length || pendingDocument?.kind === 'images' || pendingDocument?.kind === 'videos') {
        showToast('Stop the current response before sending images or videos.');
        return;
      }
      if (queueMode === 'steer' && pendingDocument) {
        showToast('Steer sends text only. Remove the attachment or switch to Queue.');
        return;
      }
      // Queue semantics: a typed message while busy is a queued follow-up
      // (its attached text document travels with it), or steers the running
      // turn when that mode is chosen.
      const queuedDocument = pendingDocument ?? undefined;
      const finishDraft = beginSend();
      void Promise.resolve().then(() => window.RamoApplication.enqueue?.(text, queuedDocument, targetId, queueMode))
        .then(() => { finishDraft(true); if (queuedDocument && store?.activeChat()?.id===targetId && api?.pendingDocument===queuedDocument) setDocument(null); showToast(queueMode === 'steer' ? 'Steering the running answer.' : 'Message queued for after this response.'); bumpChat(); })
        .catch(error => { finishDraft(false); showToast(error instanceof Error ? error.message : String(error)); });
      return;
    }
    if (!text && images.length === 0 && !pendingDocument) return;
    const currentModel = (draftChat ? draftModel : undefined) ?? api?.modelName?.() ?? String(window.RamoState?.get?.('Assistant Model') ?? '');
    if (modelCheckPending.current || modelSaving) return;
    if (modelSaveFailed) { setModelMenuOpen(true);setModelRecovery('Choose and save a model before sending. Your message is still here.');return; }
    let choicesNow = availableModelChoices();
    if (!choicesNow.some(choice=>matchesModelChoice(choice,currentModel))) {
      modelCheckPending.current=true;setModelLoading(true);
      try { await refreshApiRegistry(true);choicesNow=availableModelChoices();setRegistryVersion(v=>v+1); }
      catch { /* Keep the draft and any last-known list. */ }
      finally { modelCheckPending.current=false;setModelLoading(false); }
      if (!stillHere() || (!draftChat && store?.activeChat()?.id !== targetId)) return;
      if (!choicesNow.some(choice=>matchesModelChoice(choice,currentModel))) {
        setModelQuery('');
        setModelRecovery(currentModel
          ? `“${currentModel}” is unavailable. Pick another model below, then send again. Your message is still here.`
          : 'Choose a model below, then send again. Your message is still here.');
        setModelMenuOpen(true);
        return;
      }
    }
    // Attachments belong to THIS message: clear them as it is sent so they can
    // never ride along on the next one, and restore them only if sending failed.
    const sentDocument = pendingDocument ?? null;
    const attachmentSummary = [
      ...images.map((image) => ({ kind: 'image', name: image.name })),
      ...(sentDocument ? [{ kind: String(sentDocument.kind || 'file'), name: String(sentDocument.name || 'Attachment') }] : []),
    ];
    clearToast();
    let destination=targetId;
    let finishDraft = beginSend();
    let handedOff = false;
    preparingSend.current = true;
    const payload = { TEXT: text, attachment: sentDocument, model: currentModel };
    const sendNow = async () => {
      const thinking = api?.liveThinking ? 'on' : 'off';
      // A draft becomes a real chat only now, on its first sent message:
      // creating it earlier made sidebar rows spawn and vanish.
      if (draftChat) {
        const createdId = await api?.createChatSession?.({ createdId: draftCreated.current, isCurrent: stillHere });
        const created = store?.activeChat();
        if (!createdId || created?.id !== createdId || !stillHere()) throw Error('Your draft was not sent. Reopen New chat to continue.');
        draftCreated.current = createdId;
        destination = createdId;
        created.memoryIsolation = isolateDraft;
        created.thinking = thinking;
        if (draftCwd) created.pi = { ...created.pi, mode: 'project', cwd: draftCwd };
        // Keep text in the draft until its model is authoritative. A failed
        // selection should not leave an empty composer or send on the old model.
        await window.RamoApplication.selectChatModel(createdId,currentModel);
        if (!stillHere() || store.activeChat()?.id !== createdId) throw Error('Your draft was not sent. Reopen New chat to continue.');
        if (value) {
          setValue(value, destination);
          setValue(current => current === value ? '' : current, targetId);
          finishDraft=beginSend(destination);
        }
        draftCreated.current = undefined;
        setDraftModel(undefined);
        try { localStorage.removeItem('ramo-draft-model'); } catch { /* this session still cleared */ }
        isolate(false);
        endDraftChat();
        bumpChat();
      }
      if (!api?.askAI) throw Error('Chat is not ready. Try again.');
      if (sentDocument && currentDocument() === sentDocument) setDocument(null);
      handedOff = true;
      submitPendingUser(text, attachmentSummary);
      let turn: Promise<unknown>;
      try { turn = api.askAI({ ...payload, expectedChatId: destination }); }
      finally { preparingSend.current = false; }
      await turn;
    };
    if (inputRef.current) inputRef.current.style.height = 'auto';
    void sendNow()
      .then(() => finishDraft(true))
      .catch((error) => {
        // A rejected turn must not eat the draft, its attachments or leave a phantom pending row.
        finishDraft(false);
        const attachmentSaved = !handedOff || !sentDocument || api?.setComposerAttachment?.(destination, sentDocument, true) === true;
        if (handedOff) submitPendingUser('', [], destination);
        const note=(error instanceof Error ? error.message : String(error)) + (!attachmentSaved ? ' Ramo couldn’t save the attachment for next time.' : '');
        if (activeTarget.current===destination && /selected model is not available|choose an available ramo model|model unavailable:/i.test(note)) {
          setModelQuery('');setModelMenuOpen(true);
          setModelRecovery('That model is unavailable. Choose another below. Your message is still here.');
          void refreshApiRegistry(true).then(() => setRegistryVersion(v=>v+1)).catch(() => {});
        } else showToast(note);
      })
      .finally(() => { if (!handedOff) preparingSend.current=false; bumpChat(); });
  };

  const toggleThinking = () => {
    const next = !api?.liveThinking;
    void Promise.resolve(api?.setLiveThinking?.(next)).then(() => {const chat=(api as any)?.engine?.store?.activeChat();if(chat&&!draftChat)chat.thinking=next?'on':'off';bumpChat()}).catch((error) => showToast(String(error)));
  };

  const stopStt = async () => {
    sttUnsubscribe.current?.();
    sttUnsubscribe.current = null;
    if (!sttActive) return;
    setSttNote('Finishing transcription…');
    setSttPhase('processing');
    try { await window.ramoDesktop?.stt?.stop?.(); } catch (error) { setSttPhase('error'); setSttNote(String(error)); }
    setSttActive(false);
  };
  // Auto-dismiss attachment notices (attached / replaced / truncated /
  // unsupported) after 8 s so they never linger either.
  useEffect(() => {
    if (!imageError) return undefined;
    const timer = window.setTimeout(() => setImageError(''), 8000);
    return () => window.clearTimeout(timer);
  }, [imageError]);

  // Auto-dismiss the STT note once the mic is disarmed (i.e. after
  // "Transcription complete" or an error). While listening it stays up;
  // it clears after 6 s so it never lingers across sends.
  useEffect(() => {
    if (sttActive || !sttNote) return undefined;
    const timer = window.setTimeout(() => setSttNote(null), 6000);
    return () => window.clearTimeout(timer);
  }, [sttNote, sttActive]);

  const toggleStt = async () => {
    if (sttActive) { await stopStt(); return; }
    const stt = window.ramoDesktop?.stt;
    if (!stt?.recognize) { setSttPhase('error'); setSttNote('Local speech recognition is unavailable.'); return; }
    sttUnsubscribe.current?.();
    sttBase.current = value;
    setSttActive(true);
    setSttPhase('setup');
    setSttNote('Preparing offline microphone…');
    const insert = (fragment: string) => {
      const clean = fragment.trim();
      if (!clean) return;
      const base = sttBase.current.trimEnd();
      const next = base + (base ? ' ' : '') + clean;
      sttBase.current = next;
      setValue(next);
    };
    const finishEvents = () => { sttUnsubscribe.current?.(); sttUnsubscribe.current = null; };
    sttUnsubscribe.current = typeof stt.onEvent === 'function'
      ? stt.onEvent((evt: { type?: string; text?: string; message?: string }) => {
          if (evt.type === 'ready') { setSttPhase('listening'); setSttNote('Listening… click Stop or the mic to finish. Text will not send automatically.'); }
          else if (evt.type === 'status') { setSttPhase('setup'); setSttNote(String(evt.message || 'Loading local speech model…')); }
          else if (evt.type === 'partial') { insert(String(evt.text ?? '')); }
          else if (evt.type === 'final') { insert(String(evt.text ?? '')); setSttPhase('processing'); setSttActive(false); setSttNote('Transcription complete — review before sending.'); finishEvents(); }
          else if (evt.type === 'error') { setSttPhase('error'); setSttNote(String(evt.message || 'Speech recognition failed')); finishEvents(); }
        })
      : null;
    try {
      await stt.recognize({});
      setSttActive(false);
    } catch (error) {
      setSttPhase('error');
      setSttNote(error instanceof Error ? error.message : String(error));
      setSttActive(false);
    }
  };

  // Close menus on outside pointer presses.
  useEffect(() => {
    if (!modelMenuOpen && !paletteOpen) return undefined;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (modelMenuOpen && !modelMenuRef.current?.contains(target ?? null) && !modelChipRef.current?.contains(target ?? null)) setModelMenuOpen(false);
      if (paletteOpen && !target?.closest?.('.oc-palette-choices,.oc-command-chip')) setPaletteOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [modelMenuOpen, paletteOpen]);

  // Measure the whole composer footprint, including its floating scope and
  // attachment rows. The transcript and notifications reserve that real space.
  useLayoutEffect(() => {
    const composer = composerRef.current;
    const root = document.getElementById('ramo-stage-overlay-v180');
    if (!composer || !root) return undefined;
    const measure = () => {
      const composerRect = composer.getBoundingClientRect();
      if (!composerRect.height || getComputedStyle(composer).display === 'none') {
        root.style.setProperty('--oc-composer-space', '140px');
        return;
      }
      const layers = [composer, ...Array.from(composer.querySelectorAll<HTMLElement>(':scope > .oc-scope-chips, :scope > .oc-image-attachments, :scope > .oc-attached-text, :scope > .oc-stt-status:not([hidden])'))];
      // Hidden layers report a 0,0 rect; including them would reserve the
      // whole window height and collapse the chat pane to nothing.
      const rects = layers.map((node) => node.getBoundingClientRect()).filter((rect) => rect.height > 0 && Number.isFinite(rect.top));
      if (!rects.length) { root.style.setProperty('--oc-composer-space', '140px'); return; }
      const top = Math.min(...rects.map((rect) => rect.top));
      root.style.setProperty('--oc-composer-space', `${Math.max(140, Math.ceil(window.innerHeight - top + 12))}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(composer);
    Array.from(composer.children).forEach((node) => observer.observe(node));
    const mutations = new MutationObserver(measure);
    mutations.observe(composer, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
    window.addEventListener('resize', measure);
    root.addEventListener('ramo-shell-geometry', measure);
    measure();
    return () => {
      observer.disconnect();
      mutations.disconnect();
      window.removeEventListener('resize', measure);
      root.removeEventListener('ramo-shell-geometry', measure);
    };
  }, []);

  // The picker is position:fixed: use viewport coordinates here, not
  // offsets inside the composer. CSS keeps the panel above the measured
  // composer and notification, even as either grows.
  useLayoutEffect(() => {
    if (!modelMenuOpen && !paletteOpen) return undefined;
    const menu = modelMenuOpen ? modelMenuRef.current : paletteMenuRef.current;
    const chip = modelMenuOpen ? modelChipRef.current : inputRef.current;
    if (!menu || !chip) return undefined;
    const position = () => {
      const anchor = chip.getBoundingClientRect();
      const { width } = menu.getBoundingClientRect();
      const left = Math.max(8, Math.min(modelMenuOpen ? anchor.right - width : anchor.left, window.innerWidth - width - 8));
      menu.style.left = `${Math.round(left)}px`;
      menu.style.right = 'auto';
    };
    position();
    const resize = new ResizeObserver(position);
    resize.observe(chip);
    window.addEventListener('resize', position);
    return () => { resize.disconnect(); window.removeEventListener('resize', position); };
  }, [modelMenuOpen, paletteOpen]);

  useLayoutEffect(() => { if (inputRef.current) autoGrow(inputRef.current); }, [value]);

  const autoGrow = (node: HTMLTextAreaElement) => {
    node.style.height = 'auto';
    const capped = Math.min(node.scrollHeight, 140);
    node.style.height = `${Math.max(24, capped)}px`;
    node.style.overflowY = node.scrollHeight > 140 ? 'auto' : 'hidden';
  };

  const model = (draftChat ? draftModel : undefined) ?? api?.modelName?.() ?? '';
  const registry = (globalThis as unknown as { __ramoModelRegistry?: Array<{ model?: string; id?: string; label?: string; kind?: string; ready?: boolean }> }).__ramoModelRegistry ?? [];
  const registryMatch = registry.find((entry) => entry?.model === model || entry?.id === model);
  const choices = useMemo(() => availableModelChoices(), [registryVersion]);
  const activeChoice = choices.find(choice => matchesModelChoice(choice,model));
  const modelLabel = activeChoice?.label ?? registryMatch?.label ?? activeChoice?.label ?? (model ? String(model).split('/').pop() : 'Model');
  const thinking = !!api?.liveThinking;
  const ready = value.trim().length > 0 || !!pendingDocument || busy;
  // The running turn belongs to one chat; switching tabs must not re-target it.
  const sessionChatId = api?.session?.chatId;
  const generatingHere = busy && (!sessionChatId || sessionChatId === activeChatId);
  const queuedFollowUps = window.RamoApplication?.queuedFollowUps?.() ?? [];
  const canTakeQueued = () => {
    if (value.trim() || images.length || pendingDocument) { showToast('Send or clear the current draft and attachments before restoring a queued message.'); return false; }
    return true;
  };
  const restoreFollowUpAt = (index: number) => {
    if (!canTakeQueued()) return;
    const next = window.RamoApplication?.restoreFollowUpAt?.(index) ?? null;
    if (next) { setValue(next); inputRef.current?.focus(); bumpChat(); }
  };
  const removeFollowUp = (index: number) => {
    if (window.RamoApplication?.removeFollowUp?.(index)) bumpChat();
  };

  // Context fill of the harness window, computed from the live session —
  // measured when model timings exist; otherwise chars/4 of the transcript.
  const contextInfo = useContextUsage(messages, (() => {
    try {
      const value = Number((api as unknown as { harness?: { settings?: () => { context?: number } } } | undefined)?.harness?.settings?.()?.context);
      return Number.isFinite(value) ? value : undefined;
    } catch { return undefined; }
  })());
  // Hover readout: what fills the window and how fast the last call ran.
  const tps = (value: number | null) => value ? `${Math.round(value).toLocaleString()} t/s` : '—';
  const contextTitle = `${contextInfo.used.toLocaleString()} / ${contextInfo.ctxWindow.toLocaleString()} tokens · projected next request${contextInfo.measured ? ' (anchored on the last model call)' : ' (estimated, includes tool output)'}${contextInfo.measured ? ` · prefill ${tps(contextInfo.prefillTps)} · decode ${tps(contextInfo.decodeTps)}` : ''}`;

  const toggleModelMenu = () => {
    setPaletteOpen(false);
    setModelQuery('');
    setModelRecovery('');
    if (modelMenuOpen) { setModelMenuOpen(false); return; }
    setModelMenuOpen(true);setModelLoading(true);
    void refreshApiRegistry(true).then(() => setRegistryVersion(v=>v+1))
      .catch(() => setModelRecovery('Could not refresh the model list. Reopen Chat settings to try again.'))
      .finally(() => setModelLoading(false));
  };
  const pickModel = async (choice: ModelChoice) => {
    if (modelSaving) return;
    const target=targetId;
    setModelRecovery('');setModelSaving(true);
    try {
      if (draftChat) {
        const selected=choice.id || choice.name;
        setDraftModel(selected);
        try { localStorage.setItem('ramo-draft-model',selected); } catch { /* remains selected this session */ }
      } else await window.RamoApplication.selectChatModel(activeChatId,choice.id || choice.name);
      if(activeTarget.current===target){setModelSaveFailed(false);setModelMenuOpen(false);setModelQuery('');}
      bumpChat();
    } catch(error) {
      if(activeTarget.current===target){setModelSaveFailed(true);setModelRecovery(error instanceof Error ? error.message : 'Could not save that model. Try again.');}
    } finally { setModelSaving(false); }
  };
  const openModelSettings = () => {
    setModelMenuOpen(false);
    setModelQuery('');
    try { localStorage.setItem('ramo-settings-section-v1', 'models'); } catch { /* memory-only */ }
    setPage('system');
  };
  const openApiStudio = () => {
    setModelMenuOpen(false);
    setModelQuery('');
    setApiDialogOpen(true);
  };
  return (
    <div ref={composerRef} id="ramo-composer-v180" className={ready ? 'oc-composer-ready' : 'oc-composer-idle'} data-stt-active={sttActive ? '1' : '0'} role="group" aria-label="Ramo command composer">
      <div className="oc-scope-chips" id="oc-scope-chips">
        {busy ? <span className="oc-queue-mode" role="group" aria-label="How to send while Ramo works">
          <button type="button" aria-pressed={queueMode === 'follow'} onClick={() => setQueueMode('follow')} title="Wait until this answer finishes">Queue</button>
          <button type="button" aria-pressed={queueMode === 'steer'} onClick={() => setQueueMode('steer')} title="Join the running answer now">Steer</button>
        </span> : null}
        {queuedFollowUps.length > 0 ? (
          <div className="oc-queued-list" role="list" aria-label="Queued messages">
            <span className="oc-queued-head">{queuedFollowUps.length} queued</span>
            {queuedFollowUps.map((text: string, index: number) => (
              <span className="oc-queued-item" role="listitem" key={`${index}-${text.slice(0, 24)}`}>
                <button type="button" className="oc-queued-text" title={`Restore: ${text}`} onClick={() => restoreFollowUpAt(index)}>{text}</button>
                <button type="button" className="oc-queued-remove" aria-label="Remove queued message" title="Remove from queue" onClick={() => removeFollowUp(index)}>×</button>
              </span>
            ))}
          </div>
        ) : null}
        <input ref={filePickerRef} type="file" className="oc-image-input" hidden multiple accept="video/mp4,video/webm,video/quicktime,image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif,image/heic,text/*,application/json,application/xml,application/x-yaml,application/yaml,application/javascript,application/sql,image/svg+xml,.md,.markdown,.json,.jsonl,.csv,.tsv,.log,.xml,.yaml,.yml,.toml,.ini,.conf,.cfg,.html,.htm,.xhtml,.css,.less,.scss,.js,.jsx,.mjs,.cjs,.ts,.tsx,.py,.rs,.go,.java,.c,.h,.cc,.cpp,.hpp,.rb,.php,.sh,.bash,.zsh,.ps1,.sql,.svg,.gradle,.properties,.env" aria-label="Attach images, video or text files" onChange={(event) => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ''; void addAnyFiles(files); }} />
      </div>
      {images.length > 0 && (
        <div className="oc-image-attachments has-images" data-processing={String(processing)}>
          <div className="oc-image-previews">
            {images.map((image, index) => (
              <span key={index} className="oc-image-preview">
                <img src={source(image)} alt={image.name} title={image.name} />
                <button type="button" aria-label={`Remove image ${index + 1}`} onClick={() => updateImages(images.filter((_, i) => i !== index))}>×</button>
              </span>
            ))}
          </div>
        </div>
      )}
      {imageError ? <span className="oc-image-notice" role="status">{imageError}</span> : null}
      {pendingDocument?.kind === 'text' ? (
        <div className="oc-attached-text">
          <span>{pendingDocument.name || 'Attached text'}{pendingDocument.truncated ? ` · first 24,000 of ${(pendingDocument.originalCharacters ?? 24000).toLocaleString()} chars` : ''}</span>
          <button type="button" aria-label="Remove attached text" onClick={() => { setDocument(null); }}>×</button>
        </div>
      ) : null}
      {pendingDocument?.kind === 'videos' ? (
        <div className="oc-attached-text">
          <span>{pendingDocument.name || 'Attached video (Qwen 4 Basalt)'}</span>
          <button type="button" aria-label="Remove attached videos" onClick={() => { setDocument(null); }}>×</button>
        </div>
      ) : null}
      <button type="button" id="ramo-composer-attach" aria-label="Attach files or images" title="Attach images, video or text files — photos, .txt, .md, .json, .csv, code, logs… (up to 4 images)" onClick={() => filePickerRef.current?.click()} disabled={processing || busy} dangerouslySetInnerHTML={{ __html: ICON_PAPERCLIP }} />
      <button type="button" id="ramo-composer-mic" aria-pressed={sttActive} aria-label={sttActive ? 'Stop speech recognition' : 'Start speech recognition'} onClick={() => void toggleStt()} dangerouslySetInnerHTML={{ __html: ICON_MIC }} />
      <textarea id="ramo-command-input-v180" ref={inputRef} rows={1} placeholder="Ask Ramo…" aria-label="Ask Ramo" spellCheck autoCorrect="on" title="Enter to send · Shift+Enter for a new line · Type / for commands and skills" value={value} onChange={(event) => { const next = event.target.value; setValue(next); autoGrow(event.target); if (/^\/[^\s]*$/.test(next)) { setModelMenuOpen(false); setPaletteOpen(true); setPaletteQuery(next.slice(1)); } else if (paletteOpen && !next.startsWith('/')) setPaletteOpen(false); }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); onSubmit(); } }} />
      <button ref={modelChipRef} type="button" className="oc-model-chip oc-chat-settings-button" aria-label="Chat settings" aria-description={model ? `Current model: ${modelLabel}` : 'Choose a model'} title={model ? `Model: ${modelLabel}` : 'Choose a model'} aria-haspopup="dialog" aria-expanded={modelMenuOpen} onClick={toggleModelMenu}>
        <span className="oc-current-model-label">{model ? modelLabel : 'Choose model'}</span>
        <span className="oc-chat-settings-icon" aria-hidden="true" dangerouslySetInnerHTML={{ __html: ICON_MORE }} />
      </button>
      {modelMenuOpen && (() => {
        const q = modelQuery.trim().toLowerCase();
        const filtered = choices.filter((choice) => !q
          || choice.label.toLowerCase().includes(q)
          || choice.name.toLowerCase().includes(q)
          || String(choice.details ?? '').toLowerCase().includes(q));
        const local = filtered.filter((choice) => choice.group !== 'api');
        const apiGroup = filtered.filter((choice) => choice.group === 'api');
        const suggested = modelRecovery ? pickDefaultModelChoice(filtered.filter(choice=>choice.kind!=='api')) : undefined;
        const renderRow = (choice: ModelChoice) => (
          <div key={choice.name} className={`oc-model-row${matchesModelChoice(choice,model) ? ' active' : ''}`}>
            <button type="button" className="oc-model-pick" aria-pressed={matchesModelChoice(choice,model)} disabled={modelSaving} onClick={() => void pickModel(choice)}>
              <strong>{choice.label}</strong>
              <span>{suggested === choice ? 'Suggested · ' : ''}{choice.details || choice.name}</span>
            </button>
            <button type="button" className="oc-model-gear" aria-label={`Model settings — ${choice.label}`} title="Model settings" onClick={openModelSettings} dangerouslySetInnerHTML={{ __html: ICON_GEAR }} />
          </div>
        );
        return (
          <div ref={modelMenuRef} tabIndex={-1} className="oc-model-choices oc-model-picker" role="dialog" aria-label="Chat settings">
            <div className="oc-model-picker-scroll" role="region" aria-label="Model options" tabIndex={0}>
              <WorkspacePicker key={targetId} draftCwd={draftCwd} onDraftChange={setDraftCwd} />
              {draftChat && <label className="oc-page-field"><input type="checkbox" checked={isolateDraft} onChange={e=>isolate(e.target.checked)}/> Isolate memory</label>}
              <div className="oc-model-group">Model · {modelLabel}</div>
              <div className="oc-model-searchwrap">
                <span className="oc-model-search-icon" dangerouslySetInnerHTML={{ __html: ICON_SEARCH }} />
                <input className="oc-model-search" autoFocus type="text" spellCheck={false} placeholder="Search models…" aria-label="Search models" value={modelQuery} onChange={(event) => setModelQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setModelMenuOpen(false); } }} />
              </div>
              <div className="oc-model-compact-context">
                <button type="button" onClick={toggleThinking} aria-pressed={thinking}>Thinking {thinking ? 'on' : 'off'}</button>
                <details><summary>Context {contextInfo.percent}%</summary><p>{contextTitle}</p></details>
              </div>
              {local.length > 0 && <div className="oc-model-group">Local</div>}
              {local.map(renderRow)}
              {apiGroup.length > 0 && <div className="oc-model-group">API</div>}
              {apiGroup.map(renderRow)}
              {modelRecovery && <p className="oc-model-empty" role="status">{modelRecovery}</p>}
              {modelSaving && <p className="oc-model-empty" role="status">Saving model…</p>}
              {modelLoading && <p className="oc-model-empty" role="status">Checking models…</p>}
              {!modelLoading && filtered.length === 0 && <p className="oc-model-empty">{choices.length ? 'No models match that search.' : 'No models found. Open Settings → Setup to connect Ollama or add a cloud model.'}</p>}
              {!modelLoading && choices.length === 0 && <button type="button" className="oc-model-row" onClick={() => { setModelMenuOpen(false);localStorage.setItem('ramo-settings-section-v1','setup');setPage('system'); }}>Open Setup</button>}
            </div>
            <button type="button" className="oc-model-row oc-model-add" onClick={openApiStudio}>
              <strong>Add an API model…</strong>
              <span>A model from a provider you have a key for</span>
            </button>
          </div>
        );
      })()}
      {paletteOpen && (() => {
        const q = paletteQuery.trim().toLowerCase();
        const filtered = palette.filter((item) => !q || item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q)).slice(0, 30);
        const pick = (item: PaletteItem) => {
          setValue(item.kind === 'prompt' ? `/${item.name} ` : `Use the ${item.name} skill. `);
          setPaletteOpen(false);
          setPaletteQuery('');
          inputRef.current?.focus();
        };
        return (
          <div ref={paletteMenuRef} tabIndex={-1} className="oc-model-choices oc-palette-choices" role="dialog" aria-label="Commands and skills">
            <div className="oc-model-searchwrap">
              <input className="oc-model-search" autoFocus type="text" placeholder="Search commands and skills…" aria-label="Search commands and skills" value={paletteQuery} onChange={(event) => setPaletteQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setPaletteOpen(false); setPaletteQuery(''); setValue(''); inputRef.current?.focus(); } else if (event.key === 'Enter' && filtered[0]) { event.preventDefault(); pick(filtered[0]); } }} />
            </div>
            {filtered.map((item) => (
              <div key={`${item.kind}:${item.name}`} className="oc-model-row">
                <button type="button" className="oc-model-pick" onClick={() => pick(item)}>
                  <strong>{item.kind === 'prompt' ? '/' : 'Skill: '}{item.name}</strong>
                  <span>{item.argumentHint ? `${item.argumentHint} — ` : ''}{item.description || (item.kind === 'prompt' ? 'Saved prompt template' : 'Saved skill')}</span>
                </button>
              </div>
            ))}
            {palette.length === 0 && <p className="oc-model-empty">No saved commands or skills yet. Add prompt .md files or SKILL.md folders in your Ramo profile.</p>}
            {palette.length > 0 && filtered.length === 0 && <p className="oc-model-empty">No matching commands</p>}
          </div>
        );
      })()}
       {generatingHere && value.trim() && <button type="button" className="oc-shell-button" onClick={()=>onSubmit()}>{queueMode==='steer'?'Steer':'Queue'}</button>}
      <button type="button" id="ramo-composer-send"  aria-label={generatingHere ? 'Stop' : 'Send'} data-action-tip={generatingHere ? 'Stop response (Ctrl+Shift+X)' : busy ? 'Queue for after this answer' : 'Send (Enter)'} aria-description={busy && !generatingHere ? 'Queues behind the running answer' : undefined} aria-keyshortcuts={generatingHere ? 'Control+Shift+X' : 'Enter'} onClick={() => generatingHere ? void api?.cancel?.() : onSubmit()} dangerouslySetInnerHTML={{ __html: generatingHere ? ICON_STOP : ICON_SEND }} />
      <div className="oc-stt-status" data-phase={sttPhase} role="status" hidden={!sttNote}>
        <span className="oc-stt-dot" aria-hidden="true" />
        <span className="oc-stt-message">{sttNote}</span>
        {sttActive ? <button type="button" className="oc-stt-stop" onClick={() => void stopStt()}>Stop</button> : null}
      </div>
      {apiDialogOpen && createPortal(
        <ApiModelDialog onClose={() => { setApiDialogOpen(false); void refreshApiRegistry(true).then(() => setRegistryVersion((v) => v + 1)).catch(() => {}); }} />,
        document.body,
      )}
    </div>
  );
}

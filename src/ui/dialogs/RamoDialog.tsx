import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './ramo-dialog.css';

type DialogOptions = {
  title: string;
  description?: string;
  accept: string;
  danger?: boolean;
};
type InputOptions = DialogOptions & { initialValue: string; inputLabel: string };
type DialogRequest = (DialogOptions | InputOptions) & { resolve: (value: string | boolean | null) => void };
const DialogContext = createContext<((options: DialogOptions | InputOptions) => Promise<string | boolean | null>) | null>(null);

export function useRamoDialog() {
  const request = useContext(DialogContext);
  if (!request) throw Error('Ramo dialog provider is missing.');
  return {
    confirmAction: async (options: DialogOptions) => await request(options) === true,
    editText: async (options: InputOptions) => {
      const value = await request(options);
      return typeof value === 'string' ? value : null;
    },
  };
}

function RamoDialog({ request, close }: { request: DialogRequest; close: (value: string | boolean | null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const edit = 'initialValue' in request ? request : null;
  const [text, setText] = useState(edit?.initialValue || '');
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement as HTMLElement | null;
    element?.showModal();
    return () => {
      element?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={dialog} className="ramo-dialog" aria-labelledby={titleId} aria-describedby={request.description ? descriptionId : undefined}
    onCancel={event => { event.preventDefault(); close(null); }}
    onKeyDown={event => event.stopPropagation()}>
    <form onSubmit={event => { event.preventDefault(); if (!edit || text.trim()) close(edit ? text.trim() : true); }}>
      <h2 id={titleId}>{request.title}</h2>
      {request.description && <p id={descriptionId}>{request.description}</p>}
      {edit && <label>{edit.inputLabel}<textarea rows={3} value={text} onChange={event => setText(event.target.value)} autoFocus /></label>}
      <div className="ramo-dialog-actions">
        <button type="button" autoFocus={!edit} onClick={() => close(null)}>Cancel</button>
        <button type="submit" data-danger={request.danger || undefined} disabled={!!edit && !text.trim()}>{request.accept}</button>
      </div>
    </form>
  </dialog>;
}

export function RamoDialogProvider({ children }: { children: ReactNode }) {
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const pending = useRef<DialogRequest | null>(null);
  const request = useCallback((options: DialogOptions | InputOptions) => new Promise<string | boolean | null>(resolve => {
    if (pending.current) { resolve(null); return; }
    pending.current = { ...options, resolve };
    setDialog(pending.current);
  }), []);
  const close = (value: string | boolean | null) => {
    const closing = pending.current;
    pending.current = null;
    setDialog(null);
    closing?.resolve(value);
  };
  return <DialogContext.Provider value={request}>
    {children}
    {dialog && createPortal(<RamoDialog request={dialog} close={close} />, document.body)}
  </DialogContext.Provider>;
}

// Browser-local delivery journal. Never put media blobs or credentials in it.
// The request is written before sending; a retry after a refresh uses its
// original conversation, revision and request ID rather than the active draft.
const prefix = 'ramo-web-pending-send-v1:';
export type PendingSend = {
  chatId: string;
  requestId: string;
  draftText: string;
  expectedRevision: number;
  queue?: 'follow' | 'steer';
  attached: boolean;
};
export type Delivery = { id: string; status: string; reason?: string };
export const pendingSendKey = (chatId: string) => prefix + chatId;

export function readPendingSend(chatId: string, storage: Storage = localStorage): PendingSend | null {
  if (!chatId || chatId === '__draft') return null;
  const raw = storage.getItem(pendingSendKey(chatId));
  if (raw === null) return null;
  let record;
  try { record = JSON.parse(raw); } catch { throw new Error('The previous send could not be recovered. Check this conversation before sending again.'); }
  if (record?.chatId !== chatId || typeof record.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,180}$/.test(record.requestId) ||
      typeof record.draftText !== 'string' || !Number.isSafeInteger(record.expectedRevision) || record.expectedRevision < 0 ||
      typeof record.attached !== 'boolean' || (record.queue !== undefined && !['follow','steer'].includes(record.queue))) {
    throw new Error('The previous send could not be recovered. Check this conversation before sending again.');
  }
  return record;
}
export function rememberPendingSend(record: PendingSend, storage: Storage = localStorage) {
  if (readPendingSend(record.chatId, storage)) return false;
  storage.setItem(pendingSendKey(record.chatId), JSON.stringify(record));
  return true;
}
export function clearPendingSend(record: PendingSend, storage: Storage = localStorage) {
  if (readPendingSend(record.chatId, storage)?.requestId !== record.requestId) return false;
  storage.removeItem(pendingSendKey(record.chatId));
  return true;
}
export function replayTextSend(record: PendingSend) {
  if (record.attached || record.queue === 'steer' || !record.draftText.trim()) return null;
  return { chatId:record.chatId, requestId:record.requestId, expectedRevision:record.expectedRevision,
    text:record.draftText.trim(), ...(record.queue ? { queue:record.queue } : {}) };
}

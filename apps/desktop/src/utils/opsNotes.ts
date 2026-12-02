import { PROFILE_LOCAL_CHANGED_EVENT } from '../cloud/syncEngine';

export interface OpsNote {
  id: string;
  title: string;
  content: string;
  hostId?: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
}

const STORAGE_KEY = 'issh.ops_notes.v1';
export const OPS_NOTES_UPDATED_EVENT = 'issh-ops-notes-updated';

export function listOpsNotes(): OpsNote[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as OpsNote[];
    if (!Array.isArray(parsed)) return [];
    return sortNotes(parsed);
  } catch {
    return [];
  }
}

function sortNotes(list: OpsNote[]): OpsNote[] {
  return [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}

export function saveOpsNotes(
  list: OpsNote[],
  options?: { notifySync?: boolean }
): OpsNote[] {
  const sorted = sortNotes(list);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sorted));
  } catch {
    // ignore storage quota errors
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPS_NOTES_UPDATED_EVENT));
    if (options?.notifySync !== false) {
      window.dispatchEvent(new CustomEvent(PROFILE_LOCAL_CHANGED_EVENT));
    }
  }
  return sorted;
}

export function createOpsNote(hostId?: string, title = ''): OpsNote {
  const now = Date.now();
  const note: OpsNote = {
    id: `note-${now}-${Math.random().toString(36).slice(2, 6)}`,
    title,
    content: '',
    hostId: hostId || undefined,
    pinned: false,
    createdAt: now,
    updatedAt: now,
  };
  saveOpsNotes([note, ...listOpsNotes()]);
  return note;
}

export function upsertOpsNote(note: OpsNote): OpsNote[] {
  const list = listOpsNotes().filter((n) => n.id !== note.id);
  return saveOpsNotes([{ ...note, updatedAt: Date.now() }, ...list]);
}

export function deleteOpsNote(id: string): OpsNote[] {
  return saveOpsNotes(listOpsNotes().filter((n) => n.id !== id));
}

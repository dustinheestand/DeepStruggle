/**
 * Private game notes: local cache and offline-dirty reconciliation for online rooms (synced per
 * seat via the play relay) as well as local/practice games stored in localStorage.
 */
import { MAX_PLAYER_NOTE, Seat, SeatNote } from "./online_protocol";

export interface LocalNote {
  text: string;
  /** True when locally edited and not yet acknowledged by the play relay. */
  dirty: boolean;
  updatedAt: number;
}

const LOCAL_PREFIX = "ts.notes.local.";
const MAX_LOCAL_NOTES = 20;

export function roomNoteKey(room: string, side: Seat): string {
  return `ts.notes.room.${room}.${side}`;
}

export function practiceNoteKey(): string {
  return "ts.notes.practice";
}

export function localNoteKey(gameId: string): string {
  return `${LOCAL_PREFIX}${gameId}`;
}

export function loadLocalNote(key: string): LocalNote | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<LocalNote> | null;
    if (!v || typeof v.text !== "string") return null;
    return {
      text: v.text.slice(0, MAX_PLAYER_NOTE),
      dirty: v.dirty === true,
      updatedAt: typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt) ? v.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export function saveLocalNote(key: string, text: string, dirty: boolean, updatedAt = Date.now()): LocalNote {
  const entry: LocalNote = { text: text.slice(0, MAX_PLAYER_NOTE), dirty, updatedAt };
  try {
    if (!entry.text && !entry.dirty && key.startsWith(LOCAL_PREFIX)) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(entry));
      if (key.startsWith(LOCAL_PREFIX)) pruneLocalNotes();
    }
  } catch {
    /* no storage */
  }
  return entry;
}

function pruneLocalNotes(): void {
  try {
    const found: Array<{ key: string; updatedAt: number }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(LOCAL_PREFIX)) continue;
      const item = loadLocalNote(k);
      found.push({ key: k, updatedAt: item?.updatedAt ?? 0 });
    }
    if (found.length <= MAX_LOCAL_NOTES) return;
    found.sort((a, b) => b.updatedAt - a.updatedAt);
    for (const old of found.slice(MAX_LOCAL_NOTES)) localStorage.removeItem(old.key);
  } catch {
    /* no storage */
  }
}

/**
 * Reconcile a note received from the play relay (`sync` or live `note` message) with the browser's
 * local cache. Offline edits (`dirty: true`) win on `sync` and are flagged to push up to the relay;
 * otherwise the relay's note is authoritative (including an explicit clear `{ text: "", updatedAt }`).
 */
export function reconcileRemoteNote(
  key: string,
  remote: SeatNote | null,
  fromSync: boolean,
): { text: string; pushToRelay: boolean; dirty: boolean } {
  const local = loadLocalNote(key);
  if (fromSync) {
    if (local?.dirty) {
      if (remote && remote.text === local.text) {
        saveLocalNote(key, remote.text, false, remote.updatedAt);
        return { text: remote.text, pushToRelay: false, dirty: false };
      }
      return { text: local.text, pushToRelay: true, dirty: true };
    }
    if (remote) {
      saveLocalNote(key, remote.text, false, remote.updatedAt);
      return { text: remote.text, pushToRelay: false, dirty: false };
    }
    return { text: local?.text ?? "", pushToRelay: false, dirty: false };
  }
  if (remote) {
    saveLocalNote(key, remote.text, false, remote.updatedAt);
    return { text: remote.text, pushToRelay: false, dirty: false };
  }
  return { text: local?.text ?? "", pushToRelay: false, dirty: !!local?.dirty };
}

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
 * local state. Unsaved local edits (`dirty: true`, whether from in-memory edits in this tab or an
 * offline draft in localStorage) are never clobbered by a non-matching relay message: on `sync`
 * they are flagged to push up to the relay, and on a live `note` (e.g., an echo of an earlier
 * debounced save while the user kept typing) they stay dirty until the newer edit is acknowledged.
 * A matching echo (`remote.text === local.text`) clears `dirty`; otherwise, when clean, the relay's
 * note is authoritative (including an explicit clear `{ text: "", updatedAt }`).
 */
export function reconcileRemoteNote(
  key: string,
  remote: SeatNote | null,
  fromSync: boolean,
  current?: { text: string; dirty: boolean },
): { text: string; pushToRelay: boolean; dirty: boolean } {
  const stored = loadLocalNote(key);
  if (current) {
    const curText = current.text.slice(0, MAX_PLAYER_NOTE);
    if (current.dirty) {
      if (remote && remote.text === curText) {
        saveLocalNote(key, remote.text, false, remote.updatedAt);
        return { text: remote.text, pushToRelay: false, dirty: false };
      }
      return { text: curText, pushToRelay: fromSync, dirty: true };
    }
    if (fromSync && stored?.dirty) {
      if (remote && remote.text === stored.text) {
        saveLocalNote(key, remote.text, false, remote.updatedAt);
        return { text: remote.text, pushToRelay: false, dirty: false };
      }
      return { text: stored.text, pushToRelay: true, dirty: true };
    }
    if (remote) {
      // Preserve another same-browser tab's in-progress dirty draft in localStorage.
      if (!stored?.dirty || stored.text === remote.text) {
        saveLocalNote(key, remote.text, false, remote.updatedAt);
      }
      return { text: remote.text, pushToRelay: false, dirty: false };
    }
    return { text: stored?.text ?? curText, pushToRelay: false, dirty: false };
  }
  if (stored?.dirty) {
    if (remote && remote.text === stored.text) {
      saveLocalNote(key, remote.text, false, remote.updatedAt);
      return { text: remote.text, pushToRelay: false, dirty: false };
    }
    return { text: stored.text, pushToRelay: fromSync, dirty: true };
  }
  if (remote) {
    saveLocalNote(key, remote.text, false, remote.updatedAt);
    return { text: remote.text, pushToRelay: false, dirty: false };
  }
  return { text: stored?.text ?? "", pushToRelay: false, dirty: false };
}

/**
 * Compute the adjusted caret/selection offset when replacing `oldText` with `newText`,
 * keeping the cursor anchored to surrounding unchanged text instead of jumping to the end.
 */
export function adjustCursorPosition(oldText: string, newText: string, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, oldText.length));
  if (oldText === newText) return clamped;
  let prefix = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) prefix++;
  if (clamped <= prefix) return clamped;
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix
    && oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix++;
  }
  const oldChangeEnd = oldText.length - suffix;
  const newChangeEnd = newText.length - suffix;
  if (clamped >= oldChangeEnd) return clamped + (newText.length - oldText.length);
  return Math.min(clamped, newChangeEnd);
}

/**
 * Update a textarea's value only when it actually differs from `nextText`.
 * Never assigns `.value` when unchanged (which resets selection to the end in browsers), and
 * preserves adjusted selection and scroll position when updating a focused textarea.
 */
export function syncTextareaValue(textarea: HTMLTextAreaElement, nextText: string): void {
  const oldText = textarea.value;
  if (oldText === nextText) return;
  const focused = typeof document !== "undefined" && document.activeElement === textarea;
  const start = focused ? textarea.selectionStart : null;
  const end = focused ? textarea.selectionEnd : null;
  const dir = focused ? textarea.selectionDirection : null;
  const scrollTop = textarea.scrollTop;
  textarea.value = nextText;
  if (focused && start !== null && end !== null) {
    const nextStart = adjustCursorPosition(oldText, nextText, start);
    const nextEnd = adjustCursorPosition(oldText, nextText, end);
    textarea.setSelectionRange(nextStart, nextEnd, dir ?? undefined);
  }
  textarea.scrollTop = scrollTop;
}

/**
 * Per-device UI preferences shared between the desktop workbench (index.html) and the phone page
 * (play.html), kept in localStorage.
 */

export const BG_BADGE_KEY = "ts.ui.bgBadge";
export const PLAY_RADAR_KEY = "ts.ui.playRadar";
export const PLAY_BG_STRIPS_KEY = "ts.ui.playBgStrips";
export const PLAY_ALARMS_KEY = "ts.ui.playAlarms";
export const PLAY_PINS_KEY = "ts.ui.playPins";

export type PlayPrefKey = "bgBadge" | "radar" | "bgStrips" | "alarms" | "pins";

export interface PlayPrefs {
  bgBadge: boolean;
  radar: boolean;
  bgStrips: boolean;
  alarms: boolean;
  pins: boolean;
}

const KEY_MAP: Record<PlayPrefKey, string> = {
  bgBadge: BG_BADGE_KEY,
  radar: PLAY_RADAR_KEY,
  bgStrips: PLAY_BG_STRIPS_KEY,
  alarms: PLAY_ALARMS_KEY,
  pins: PLAY_PINS_KEY,
};

const ALL_KEYS = new Set<string>(Object.values(KEY_MAP));

type BoolListener = (show: boolean) => void;
type PrefsListener = (prefs: PlayPrefs) => void;

const bgBadgeListeners = new Set<BoolListener>();
const prefsListeners = new Set<PrefsListener>();
let storageBound = false;

function readFlag(storageKey: string): boolean {
  try {
    return localStorage.getItem(storageKey) === "1";
  } catch {
    return false;
  }
}

function writeFlag(storageKey: string, value: boolean): void {
  try {
    if (value) localStorage.setItem(storageKey, "1");
    else localStorage.removeItem(storageKey);
  } catch {
    /* no storage */
  }
}

export function getPlayPref(key: PlayPrefKey): boolean {
  return readFlag(KEY_MAP[key]);
}

export function getPlayPrefs(): PlayPrefs {
  return {
    bgBadge: readFlag(BG_BADGE_KEY),
    radar: readFlag(PLAY_RADAR_KEY),
    bgStrips: readFlag(PLAY_BG_STRIPS_KEY),
    alarms: readFlag(PLAY_ALARMS_KEY),
    pins: readFlag(PLAY_PINS_KEY),
  };
}

function emitPrefs(bgChanged: boolean): void {
  const prefs = getPlayPrefs();
  if (bgChanged) {
    applyBgBadgeClass(prefs.bgBadge);
    for (const fn of bgBadgeListeners) fn(prefs.bgBadge);
  }
  for (const fn of prefsListeners) fn(prefs);
}

export function setPlayPref(key: PlayPrefKey, value: boolean): void {
  writeFlag(KEY_MAP[key], value);
  emitPrefs(key === "bgBadge");
}

/** Enable or disable all experimental mobile board aids together (radar, BG strips, alarms, pins). */
export function setAllBoardAids(on: boolean): void {
  writeFlag(PLAY_RADAR_KEY, on);
  writeFlag(PLAY_BG_STRIPS_KEY, on);
  writeFlag(PLAY_ALARMS_KEY, on);
  writeFlag(PLAY_PINS_KEY, on);
  emitPrefs(false);
}

export function onPlayPrefsChange(fn: PrefsListener): () => void {
  prefsListeners.add(fn);
  return () => prefsListeners.delete(fn);
}

/** Whether battleground countries also carry an explicit "BG" badge (off by default). */
export function getShowBgBadge(): boolean {
  return getPlayPref("bgBadge");
}

export function setShowBgBadge(show: boolean): void {
  setPlayPref("bgBadge", show);
}

export function onShowBgBadgeChange(fn: BoolListener): () => void {
  bgBadgeListeners.add(fn);
  return () => bgBadgeListeners.delete(fn);
}

function applyBgBadgeClass(show: boolean): void {
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("show-bg-labels", show);
  }
}

/** Apply saved preferences to the page and listen for changes from other open tabs. */
export function initUiPrefs(): void {
  applyBgBadgeClass(getShowBgBadge());
  if (storageBound || typeof window === "undefined") return;
  storageBound = true;
  window.addEventListener("storage", (e) => {
    if (e.key !== null && !ALL_KEYS.has(e.key)) return;
    emitPrefs(e.key === null || e.key === BG_BADGE_KEY);
  });
}

/**
 * Per-device UI preferences for the phone page (play.html), kept in localStorage.
 */

export const PLAY_RADAR_KEY = "ts.ui.playRadar";
export const PLAY_BG_STRIPS_KEY = "ts.ui.playBgStrips";
export const PLAY_ALARMS_KEY = "ts.ui.playAlarms";
export const PLAY_PINS_KEY = "ts.ui.playPins";

export type PlayPrefKey = "radar" | "bgStrips" | "alarms" | "pins";

export interface PlayPrefs {
  radar: boolean;
  bgStrips: boolean;
  alarms: boolean;
  pins: boolean;
}

const KEY_MAP: Record<PlayPrefKey, string> = {
  radar: PLAY_RADAR_KEY,
  bgStrips: PLAY_BG_STRIPS_KEY,
  alarms: PLAY_ALARMS_KEY,
  pins: PLAY_PINS_KEY,
};

const ALL_KEYS = new Set<string>(Object.values(KEY_MAP));

type PrefsListener = (prefs: PlayPrefs) => void;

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
    radar: readFlag(PLAY_RADAR_KEY),
    bgStrips: readFlag(PLAY_BG_STRIPS_KEY),
    alarms: readFlag(PLAY_ALARMS_KEY),
    pins: readFlag(PLAY_PINS_KEY),
  };
}

function emitPrefs(): void {
  const prefs = getPlayPrefs();
  for (const fn of prefsListeners) fn(prefs);
}

export function setPlayPref(key: PlayPrefKey, value: boolean): void {
  writeFlag(KEY_MAP[key], value);
  emitPrefs();
}

/** Enable or disable all experimental mobile board aids together (radar, BG strips, alarms, pins). */
export function setAllBoardAids(on: boolean): void {
  writeFlag(PLAY_RADAR_KEY, on);
  writeFlag(PLAY_BG_STRIPS_KEY, on);
  writeFlag(PLAY_ALARMS_KEY, on);
  writeFlag(PLAY_PINS_KEY, on);
  emitPrefs();
}

export function onPlayPrefsChange(fn: PrefsListener): () => void {
  prefsListeners.add(fn);
  return () => prefsListeners.delete(fn);
}

/** Listen for preference changes from other open tabs. */
export function initUiPrefs(): void {
  if (storageBound || typeof window === "undefined") return;
  storageBound = true;
  window.addEventListener("storage", (e) => {
    if (e.key !== null && !ALL_KEYS.has(e.key)) return;
    emitPrefs();
  });
}

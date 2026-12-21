/**
 * Per-device UI preferences shared between the desktop workbench (index.html) and the phone page
 * (play.html), kept in localStorage.
 */

export const BG_BADGE_KEY = "ts.ui.bgBadge";

type Listener = (show: boolean) => void;
const bgBadgeListeners = new Set<Listener>();
let storageBound = false;

/** Whether battleground countries also carry an explicit "BG" badge (off by default). */
export function getShowBgBadge(): boolean {
  try {
    return localStorage.getItem(BG_BADGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setShowBgBadge(show: boolean): void {
  try {
    if (show) localStorage.setItem(BG_BADGE_KEY, "1");
    else localStorage.removeItem(BG_BADGE_KEY);
  } catch {
    /* no storage */
  }
  applyBgBadgeClass(show);
  for (const fn of bgBadgeListeners) fn(show);
}

export function onShowBgBadgeChange(fn: Listener): () => void {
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
    if (e.key !== BG_BADGE_KEY && e.key !== null) return;
    const show = getShowBgBadge();
    applyBgBadgeClass(show);
    for (const fn of bgBadgeListeners) fn(show);
  });
}

/**
 * In-game confirmation modal markup and desktop dialog runner, shared by the phone page
 * (`play/main.ts`, rendered inside `#play-sheet`) and the workbench (`main.ts`, rendered inside
 * a centered `.modal-backdrop`). Replaces browser-native `window.confirm(...)` so die-roll,
 * card-reveal, NORAD, and thermonuclear-war warnings look and feel like part of the game.
 */
import { escapeHtml } from "./html";

export type ConfirmTone = "reveal" | "norad" | "danger";

export interface ConfirmModalSpec {
  tone: ConfirmTone;
  eyebrow: string;
  title: string;
  body: string;
  /** Optional secondary callout (e.g. combining a NORAD warning with an online die-roll notice). */
  note?: string;
  okLabel: string;
  cancelLabel: string;
}

/** Render the inner body of an in-game confirmation modal (used by both play.html and index.html). */
export function confirmModalHtml(spec: ConfirmModalSpec): string {
  const okBtnCls = spec.tone === "danger" ? "btn-danger" : "btn-primary";
  const noteHtml = spec.note
    ? `<div class="confirm-subnote">${escapeHtml(spec.note)}</div>`
    : "";
  return `<div class="confirm-modal confirm-${spec.tone}" data-confirm-tone="${spec.tone}">
    <div class="confirm-hero">
      <div class="confirm-eyebrow">${escapeHtml(spec.eyebrow)}</div>
      <h2 class="confirm-title">${escapeHtml(spec.title)}</h2>
    </div>
    <p class="confirm-body">${escapeHtml(spec.body)}</p>
    ${noteHtml}
    <div class="confirm-actions">
      <button type="button" class="btn btn-secondary btn-big" data-confirm-cancel>${escapeHtml(spec.cancelLabel)}</button>
      <button type="button" class="btn ${okBtnCls} btn-big" data-confirm-ok>${escapeHtml(spec.okLabel)}</button>
    </div>
  </div>`;
}

let activeDialogCleanup: (() => void) | null = null;

/** Open a centered `.modal-backdrop` confirmation dialog on the workbench (`index.html`). */
export function openConfirmDialog(spec: ConfirmModalSpec): Promise<boolean> {
  activeDialogCleanup?.();
  return new Promise<boolean>(resolve => {
    let backdrop = document.getElementById("game-confirm-dialog");
    if (!backdrop) {
      backdrop = document.createElement("div");
      backdrop.id = "game-confirm-dialog";
      backdrop.className = "modal-backdrop confirm-dialog-backdrop hidden";
      backdrop.setAttribute("role", "dialog");
      backdrop.setAttribute("aria-modal", "true");
      backdrop.innerHTML = `<div class="modal-content confirm-dialog-content">
        <button type="button" class="btn-icon confirm-dialog-close" data-confirm-cancel aria-label="Close">✕</button>
        <div id="game-confirm-body"></div>
      </div>`;
      document.body.appendChild(backdrop);
    }
    const body = backdrop.querySelector<HTMLElement>("#game-confirm-body")!;
    body.innerHTML = confirmModalHtml(spec);
    backdrop.classList.remove("hidden");

    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      backdrop!.classList.add("hidden");
      backdrop!.removeEventListener("click", onClick);
      window.removeEventListener("keydown", onKey);
      if (activeDialogCleanup === cancelCleanup) activeDialogCleanup = null;
      resolve(ok);
    };
    const cancelCleanup = () => finish(false);
    const onClick = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target === backdrop || target.closest("[data-confirm-cancel]")) finish(false);
      else if (target.closest("[data-confirm-ok]")) finish(true);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    };
    activeDialogCleanup = cancelCleanup;
    backdrop.addEventListener("click", onClick);
    window.addEventListener("keydown", onKey);
    if (spec.tone === "danger") {
      backdrop.querySelector<HTMLButtonElement>("[data-confirm-cancel]")?.focus();
    }
  });
}

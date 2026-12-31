/**
 * Interactive pointer controllers for the Global Tactical Radar:
 *
 * 1. `bindRadarStage`: Touch-and-drag (or mouse press-and-drag) Magnifying Loupe floating above
 *    the pointer, plus quick-tap region open (in Board mode) or country focus (when a Scan Lens
 *    is active). Touch leaves immediate vertical page scrolling untouched and activates the loupe
 *    after a short press-and-hold (170ms) so it never traps scroll gestures.
 * 2. `FullBoardController`: Full-screen expandable / landscape global board overlay with smooth
 *    pinch-to-zoom, wheel zoom, drag-pan (`DRAG_SLOP = 6px`), `Codes` toggle, Scan Lens pills,
 *    direct tapping of legal `POINT_NODE` targets, and a compact bottom info strip.
 */
import { escapeHtml } from "../html";
import { MAP_METADATA } from "../metadata";
import { countryName, regionName, t } from "../i18n";
import { cardSpan } from "../game/log";
import { CARDS_METADATA } from "../metadata";
import { cardName } from "../i18n";
import { countriesById } from "./summary";
import {
  RADAR_H,
  RADAR_W,
  RADAR_X0,
  RADAR_Y0,
  RadarRenderOpts,
  nearestCountryAt,
  renderFullBoardSvg,
  renderLoupeSvg,
} from "./radar_map";
import { ScanLens } from "./tactical";

const COUNTRY = new Map(MAP_METADATA.countries.map(c => [c.id, c]));
const CARD = new Map(CARDS_METADATA.map(c => [c.id, c]));

const LOUPE_HOLD_MS = 160;
const DRAG_SLOP = 6;

export interface RadarStageCallbacks {
  onTapRegion: (region: string) => void;
  onSelectCountry: (countryId: number) => void;
}

/** Convert a pointer client coordinate over `svg` into map coordinates `(mx, my)`. */
function clientToMap(svg: SVGSVGElement, clientX: number, clientY: number): [number, number] | null {
  const rect = svg.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const vb = svg.viewBox.baseVal;
  const vx = vb && vb.width > 0 ? vb.x : RADAR_X0;
  const vy = vb && vb.height > 0 ? vb.y : RADAR_Y0;
  const vw = vb && vb.width > 0 ? vb.width : RADAR_W;
  const vh = vb && vb.height > 0 ? vb.height : RADAR_H;
  // PreserveAspectRatio xMidYMid meet math:
  const scale = Math.min(rect.width / vw, rect.height / vh);
  const drawW = vw * scale;
  const drawH = vh * scale;
  const offX = rect.left + (rect.width - drawW) / 2;
  const offY = rect.top + (rect.height - drawH) / 2;
  const mx = vx + (clientX - offX) / scale;
  const my = vy + (clientY - offY) / scale;
  return [mx, my];
}

/** Bind Magnifying Loupe + quick-tap handlers to `.radar-stage` inside the Board tab. */
export function bindRadarStage(
  stage: HTMLElement,
  getOpts: () => RadarRenderOpts | null,
  cb: RadarStageCallbacks,
): void {
  const svg = stage.querySelector<SVGSVGElement>("svg.radar-svg");
  const loupe = stage.querySelector<HTMLElement>(".radar-loupe");
  if (!svg || !loupe) return;

  let activePtr: number | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let loupeOpen = false;
  let downX = 0;
  let downY = 0;
  let moved = false;
  let swallowNextClick = false;

  const clearHold = () => {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = null;
  };

  const updateLoupe = (clientX: number, clientY: number) => {
    const opts = getOpts();
    if (!opts) return;
    const pt = clientToMap(svg, clientX, clientY);
    if (!pt) return;
    const [mx, my] = pt;
    const nearest = nearestCountryAt(mx, my, 44);
    const byId = countriesById(opts.shown);
    let headHtml = "";
    if (nearest !== null) {
      const meta = COUNTRY.get(nearest);
      const n = byId.get(nearest);
      if (meta) {
        const us = n?.us_influence ?? 0;
        const ussr = n?.ussr_influence ?? 0;
        const hit = opts.lens.lens !== "board" ? opts.lens.hits.get(nearest) : undefined;
        const tag = opts.contextTags.get(nearest);
        const note = hit?.reasons[0]?.text ?? (tag ? tag.text : "");
        headHtml = `<div class="loupe-head">
          <span class="loupe-name">${meta.battleground ? '<span class="bg-star">★</span> ' : ""}${escapeHtml(countryName(nearest, meta.name))} <span class="play-dim">(${meta.stability})</span></span>
          <span class="loupe-inf"><span class="us">${us}</span>/<span class="ussr">${ussr}</span></span>
        </div>${note ? `<div class="loupe-note">${escapeHtml(note)}</div>` : ""}`;
      }
    }
    loupe.innerHTML = `${headHtml}<div class="loupe-lens">${renderLoupeSvg(opts, mx, my)}</div>`;
    loupe.classList.remove("hidden");

    const stageRect = stage.getBoundingClientRect();
    const lw = 204;
    const lh = loupe.offsetHeight || 152;
    let left = clientX - stageRect.left - lw / 2;
    left = Math.max(4, Math.min(stageRect.width - lw - 4, left));
    // Float cleanly ABOVE the finger; flip below only when near the very top of the viewport.
    let top = clientY - stageRect.top - lh - 26;
    if (stageRect.top + top < 8) {
      top = clientY - stageRect.top + 28;
    }
    loupe.style.left = `${Math.round(left)}px`;
    loupe.style.top = `${Math.round(top)}px`;
  };

  const closeLoupe = () => {
    clearHold();
    if (loupeOpen) {
      loupeOpen = false;
      swallowNextClick = true;
      loupe.classList.add("hidden");
      stage.classList.remove("loupe-active");
    }
    activePtr = null;
  };

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    activePtr = e.pointerId;
    downX = e.clientX;
    downY = e.clientY;
    moved = false;
    loupeOpen = false;
    swallowNextClick = false;
    clearHold();
    const startLoupe = () => {
      if (activePtr !== e.pointerId) return;
      loupeOpen = true;
      stage.classList.add("loupe-active");
      try { stage.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      updateLoupe(e.clientX, e.clientY);
    };
    holdTimer = setTimeout(startLoupe, LOUPE_HOLD_MS);
  });

  stage.addEventListener("pointermove", (e) => {
    if (activePtr !== e.pointerId) return;
    const dx = e.clientX - downX;
    const dy = e.clientY - downY;
    const dist = Math.hypot(dx, dy);
    if (dist > DRAG_SLOP) moved = true;
    if (loupeOpen) {
      updateLoupe(e.clientX, e.clientY);
      return;
    }
    if (moved) {
      // On mouse, dragging immediately opens the loupe; on touch, vertical swipe scrolls the page.
      if (e.pointerType === "mouse") {
        clearHold();
        loupeOpen = true;
        stage.classList.add("loupe-active");
        try { stage.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        updateLoupe(e.clientX, e.clientY);
      } else {
        clearHold();
      }
    }
  });

  stage.addEventListener("touchmove", (e) => {
    if (loupeOpen) e.preventDefault();
  }, { passive: false });

  stage.addEventListener("pointerup", (e) => {
    if (activePtr !== e.pointerId) return;
    const wasLoupe = loupeOpen;
    const wasMoved = moved;
    closeLoupe();
    if (wasLoupe || wasMoved) return;
    // Quick tap!
    const opts = getOpts();
    if (!opts) return;
    const pt = clientToMap(svg, e.clientX, e.clientY);
    if (!pt) return;
    const nearest = nearestCountryAt(pt[0], pt[1], 56);
    if (nearest === null) return;
    if (opts.lens.lens !== "board") {
      cb.onSelectCountry(nearest);
    } else {
      const meta = COUNTRY.get(nearest);
      if (meta) cb.onTapRegion(meta.region);
    }
  });

  stage.addEventListener("pointercancel", closeLoupe);
  stage.addEventListener("contextmenu", (e) => { if (loupeOpen) e.preventDefault(); });
  stage.addEventListener("click", (e) => {
    if (swallowNextClick) {
      swallowNextClick = false;
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

// ---- Expandable Full-Screen / Landscape Full-Board Overlay -------------------------------------

export interface FullBoardCallbacks {
  getOpts: () => RadarRenderOpts | null;
  getDecisionPrompt: () => string;
  getLens: () => ScanLens;
  setLens: (lens: ScanLens) => void;
  canPin: () => boolean;
  isPinned: (id: number) => boolean;
  togglePin: (id: number) => void;
  onTarget: (id: number) => void;
  onOpenRegion: (region: string) => void;
  onShowCard: (cardId: number) => void;
  onClose: () => void;
}

export class FullBoardController {
  private el: HTMLElement;
  private cb: FullBoardCallbacks;
  public open = false;
  public showCodes = false;
  private focusedCountry: number | null = null;
  private vb = { x: RADAR_X0, y: RADAR_Y0, w: RADAR_W, h: RADAR_H };
  private pointers = new Map<number, { x: number; y: number }>();
  private dragging = false;
  private dragStart = { x: 0, y: 0, vbx: 0, vby: 0 };
  private pinchStart: { dist: number; cx: number; cy: number; vb: { x: number; y: number; w: number; h: number } } | null = null;
  private swallowClick = false;

  constructor(el: HTMLElement, cb: FullBoardCallbacks) {
    this.el = el;
    this.cb = cb;
    this.bindEvents();
  }

  show(): void {
    this.open = true;
    this.focusedCountry = null;
    this.resetZoom(false);
    this.el.classList.remove("hidden");
    this.render();
  }

  hide(): void {
    if (!this.open) return;
    this.open = false;
    this.pointers.clear();
    this.dragging = false;
    this.pinchStart = null;
    this.el.classList.add("hidden");
    this.el.innerHTML = "";
    this.cb.onClose();
  }

  resetZoom(redraw = true): void {
    this.vb = { x: RADAR_X0, y: RADAR_Y0, w: RADAR_W, h: RADAR_H };
    if (redraw) this.applyViewBox();
  }

  zoomBy(factor: number, anchorClientX?: number, anchorClientY?: number): void {
    const svg = this.el.querySelector<SVGSVGElement>("svg.fullboard-svg");
    const minW = 240;
    const maxW = RADAR_W;
    const nextW = Math.max(minW, Math.min(maxW, this.vb.w * factor));
    const nextH = nextW * (RADAR_H / RADAR_W);
    let ax = this.vb.x + this.vb.w / 2;
    let ay = this.vb.y + this.vb.h / 2;
    if (svg && anchorClientX !== undefined && anchorClientY !== undefined) {
      const pt = clientToMap(svg, anchorClientX, anchorClientY);
      if (pt) [ax, ay] = pt;
    }
    const rx = (ax - this.vb.x) / this.vb.w;
    const ry = (ay - this.vb.y) / this.vb.h;
    this.vb = this.clampViewBox(ax - rx * nextW, ay - ry * nextH, nextW, nextH);
    this.applyViewBox();
  }

  private clampViewBox(x: number, y: number, w: number, h: number) {
    const padX = 40;
    const padY = 40;
    const minX = RADAR_X0 - padX;
    const maxX = RADAR_X0 + RADAR_W + padX - w;
    const minY = RADAR_Y0 - padY;
    const maxY = RADAR_Y0 + RADAR_H + padY - h;
    return {
      x: maxX < minX ? RADAR_X0 + (RADAR_W - w) / 2 : Math.max(minX, Math.min(maxX, x)),
      y: maxY < minY ? RADAR_Y0 + (RADAR_H - h) / 2 : Math.max(minY, Math.min(maxY, y)),
      w,
      h,
    };
  }

  private applyViewBox(): void {
    const svg = this.el.querySelector<SVGSVGElement>("svg.fullboard-svg");
    if (!svg) return;
    svg.setAttribute("viewBox", `${this.vb.x.toFixed(1)} ${this.vb.y.toFixed(1)} ${this.vb.w.toFixed(1)} ${this.vb.h.toFixed(1)}`);
  }

  render(): void {
    if (!this.open) return;
    const opts = this.cb.getOpts();
    if (!opts) return;
    const lens = this.cb.getLens();
    const prompt = this.cb.getDecisionPrompt();
    const lenses: Array<{ id: ScanLens; label: string }> = [
      { id: "board", label: t("app:play.lensBoard") },
      { id: "fragile", label: t("app:play.lensFragile") },
      { id: "cards", label: t("app:play.lensCards") },
      { id: "turn", label: t("app:play.lensTurn") },
    ];
    const lensBtns = lenses.map(l =>
      `<button type="button" class="radar-lens-btn${lens === l.id ? " active" : ""}" data-fb-lens="${l.id}">${escapeHtml(l.label)}</button>`,
    ).join("");
    const focusHtml = this.focusCardHtml(opts);
    this.el.innerHTML = `<div class="fullboard-bar">
        <div class="fullboard-lenses">${lensBtns}</div>
        <div class="fullboard-tools">
          <button type="button" class="btn-fb-tool${this.showCodes ? " on" : ""}" data-fb-codes>${escapeHtml(t("app:play.radarCodes"))}</button>
          <button type="button" class="btn-fb-tool" data-fb-zoom="-" aria-label="Zoom out">−</button>
          <button type="button" class="btn-fb-tool" data-fb-zoom="+" aria-label="Zoom in">+</button>
          <button type="button" class="btn-fb-tool" data-fb-zoom="0">1×</button>
          <button type="button" class="btn-fb-close" data-fb-close aria-label="${escapeHtml(t("app:play.radarClose"))}">✕</button>
        </div>
      </div>
      ${prompt ? `<div class="fullboard-prompt">${escapeHtml(prompt)}</div>` : ""}
      <div class="fullboard-stage">${renderFullBoardSvg({ ...opts, showCodes: this.showCodes })}</div>
      ${focusHtml}`;
    this.applyViewBox();
  }

  private focusCardHtml(opts: RadarRenderOpts): string {
    if (this.focusedCountry === null) return "";
    const meta = COUNTRY.get(this.focusedCountry);
    if (!meta) return "";
    const byId = countriesById(opts.shown);
    const n = byId.get(meta.id);
    const us = n?.us_influence ?? 0;
    const ussr = n?.ussr_influence ?? 0;
    const ctl = n?.controlled_by ?? "NONE";
    const hit = opts.lens.lens !== "board" ? opts.lens.hits.get(meta.id) : undefined;
    const reasonsHtml = hit?.reasons.length
      ? `<div class="fb-focus-reasons">${hit.reasons.map(r => {
          if (r.cardId && CARD.has(r.cardId)) {
            const c = CARD.get(r.cardId)!;
            const span = cardSpan(r.cardId, cardName(r.cardId, c.name));
            const rest = r.text.includes(": ") ? escapeHtml(r.text.slice(r.text.indexOf(": ") + 2)) : escapeHtml(r.text);
            return `<div>${span}: ${rest}</div>`;
          }
          return `<div>${escapeHtml(r.text)}</div>`;
        }).join("")}</div>`
      : "";
    const pinBtn = this.cb.canPin()
      ? `<button type="button" class="btn btn-secondary btn-fb-act" data-fb-pin="${meta.id}">${escapeHtml(this.cb.isPinned(meta.id) ? t("app:play.pinWatching") : t("app:play.pinWatch"))}</button>`
      : "";
    return `<div class="fullboard-focus">
      <div class="fb-focus-head">
        <span class="fb-focus-title">${meta.battleground ? '<span class="bg-star">★</span> ' : ""}${escapeHtml(countryName(meta.id, meta.name))} <span class="play-dim">· ${escapeHtml(regionName(meta.region))} · ${t("app:play.stability", { n: meta.stability })}</span></span>
        <span class="fb-focus-inf"><span class="inf us ${ctl === "US" ? "ctl" : ""}">${us}</span><span class="inf ussr ${ctl === "USSR" ? "ctl" : ""}">${ussr}</span></span>
        <button type="button" class="fb-focus-close" data-fb-focus-close aria-label="Close">✕</button>
      </div>
      ${reasonsHtml}
      <div class="fb-focus-actions">
        ${pinBtn}
        <button type="button" class="btn btn-secondary btn-fb-act" data-fb-open-region="${escapeHtml(meta.region)}">${escapeHtml(t("app:play.openRegion", { region: regionName(meta.region) }))}</button>
      </div>
    </div>`;
  }

  private bindEvents(): void {
    this.el.addEventListener("click", (e) => {
      if (this.swallowClick) {
        this.swallowClick = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const el = e.target as HTMLElement;
      if (el.closest("[data-fb-close]")) {
        this.hide();
        return;
      }
      if (el.closest("[data-fb-codes]")) {
        this.showCodes = !this.showCodes;
        this.render();
        return;
      }
      const zoom = el.closest<HTMLElement>("[data-fb-zoom]");
      if (zoom) {
        const z = zoom.dataset.fbZoom;
        if (z === "+") this.zoomBy(0.72);
        else if (z === "-") this.zoomBy(1.38);
        else this.resetZoom();
        return;
      }
      const lens = el.closest<HTMLElement>("[data-fb-lens]");
      if (lens) {
        this.cb.setLens(lens.dataset.fbLens as ScanLens);
        this.render();
        return;
      }
      if (el.closest("[data-fb-focus-close]")) {
        this.focusedCountry = null;
        this.render();
        return;
      }
      const pin = el.closest<HTMLElement>("[data-fb-pin]");
      if (pin) {
        this.cb.togglePin(Number(pin.dataset.fbPin));
        this.render();
        return;
      }
      const openReg = el.closest<HTMLElement>("[data-fb-open-region]");
      if (openReg) {
        const reg = openReg.dataset.fbOpenRegion!;
        this.hide();
        this.cb.onOpenRegion(reg);
        return;
      }
      const card = el.closest<HTMLElement>(".log-card[data-card-id]");
      if (card) {
        this.cb.onShowCard(Number(card.dataset.cardId));
        return;
      }
      const node = el.closest<HTMLElement>("[data-fb-country]");
      if (node) {
        e.stopPropagation();
        const id = Number(node.dataset.fbCountry);
        if (node.dataset.target) {
          this.cb.onTarget(id);
          return;
        }
        this.focusedCountry = this.focusedCountry === id ? null : id;
        this.render();
      }
    });

    this.el.addEventListener("wheel", (e) => {
      if (!(e.target as HTMLElement).closest(".fullboard-stage")) return;
      e.preventDefault();
      this.zoomBy(e.deltaY > 0 ? 1.18 : 0.85, e.clientX, e.clientY);
    }, { passive: false });

    this.el.addEventListener("pointerdown", (e) => {
      const stage = (e.target as HTMLElement).closest(".fullboard-stage");
      if (!stage) return;
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pointers.size === 1) {
        this.dragging = false;
        this.pinchStart = null;
        this.dragStart = { x: e.clientX, y: e.clientY, vbx: this.vb.x, vby: this.vb.y };
      } else if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        this.pinchStart = {
          dist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y)),
          cx: (a.x + b.x) / 2,
          cy: (a.y + b.y) / 2,
          vb: { ...this.vb },
        };
        this.dragging = true;
      }
    });

    this.el.addEventListener("pointermove", (e) => {
      if (!this.pointers.has(e.pointerId)) return;
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const svg = this.el.querySelector<SVGSVGElement>("svg.fullboard-svg");
      if (!svg) return;
      if (this.pointers.size === 2 && this.pinchStart) {
        const [a, b] = [...this.pointers.values()];
        const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        const ratio = this.pinchStart.dist / dist;
        const nextW = Math.max(240, Math.min(RADAR_W, this.pinchStart.vb.w * ratio));
        const nextH = nextW * (RADAR_H / RADAR_W);
        const rect = svg.getBoundingClientRect();
        const scale0 = Math.min(rect.width / this.pinchStart.vb.w, rect.height / this.pinchStart.vb.h);
        const offX = rect.left + (rect.width - this.pinchStart.vb.w * scale0) / 2;
        const offY = rect.top + (rect.height - this.pinchStart.vb.h * scale0) / 2;
        const mapCx = this.pinchStart.vb.x + (this.pinchStart.cx - offX) / scale0;
        const mapCy = this.pinchStart.vb.y + (this.pinchStart.cy - offY) / scale0;
        const curCx = (a.x + b.x) / 2;
        const curCy = (a.y + b.y) / 2;
        const scale1 = Math.min(rect.width / nextW, rect.height / nextH);
        const offX1 = rect.left + (rect.width - nextW * scale1) / 2;
        const offY1 = rect.top + (rect.height - nextH * scale1) / 2;
        const nextX = mapCx - (curCx - offX1) / scale1;
        const nextY = mapCy - (curCy - offY1) / scale1;
        this.vb = this.clampViewBox(nextX, nextY, nextW, nextH);
        this.applyViewBox();
        return;
      }
      if (this.pointers.size === 1) {
        const dx = e.clientX - this.dragStart.x;
        const dy = e.clientY - this.dragStart.y;
        if (!this.dragging && Math.hypot(dx, dy) > DRAG_SLOP) {
          this.dragging = true;
        }
        if (this.dragging) {
          const rect = svg.getBoundingClientRect();
          const scale = Math.min(rect.width / this.vb.w, rect.height / this.vb.h) || 1;
          this.vb = this.clampViewBox(this.dragStart.vbx - dx / scale, this.dragStart.vby - dy / scale, this.vb.w, this.vb.h);
          this.applyViewBox();
        }
      }
    });

    const release = (e: PointerEvent) => {
      if (!this.pointers.has(e.pointerId)) return;
      this.pointers.delete(e.pointerId);
      if (this.dragging && this.pointers.size === 0) {
        this.swallowClick = true;
        setTimeout(() => { this.swallowClick = false; }, 60);
        this.dragging = false;
      }
      if (this.pointers.size < 2) this.pinchStart = null;
    };
    this.el.addEventListener("pointerup", release);
    this.el.addEventListener("pointercancel", release);
  }
}

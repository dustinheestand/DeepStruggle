/**
 * Label-free Global Tactical Radar, Touch-and-Drag Magnifying Loupe, and Expandable Full-Board
 * (Numbers) Map for the phone page (play.html).
 *
 * All three render from the same Deluxe Map geometry (`rules/map.json`, 84 countries spanning
 * X 55..945, Y 52..605) so players who already know the board can scan the whole world in one
 * glance without labels crowding the screen. Pure SVG string builders — no DOM dependency.
 */
import { escapeHtml } from "../html";
import { MAP_METADATA } from "../metadata";
import { GameState } from "../types";
import { ABBR } from "./region_map";
import { REGIONS, Side, countriesById } from "./summary";
import {
  CountryContextTag,
  LensResult,
  controlMargin,
  isEffectiveBattleground,
  isRegionScoringLive,
} from "./tactical";

export const RADAR_X0 = 10;
export const RADAR_Y0 = 26;
export const RADAR_W = 998;
export const RADAR_H = 604;

export const LOUPE_SPAN_X = 225;
export const LOUPE_SPAN_Y = 148;

const COUNTRY_BY_NAME = new Map(MAP_METADATA.countries.map(c => [c.name, c]));

/** Distinct per-continent tints (matching `map_view.ts` `REGION_STYLE`; none is US blue, USSR red, or BG purple). */
const CONTINENT_COLOR: Readonly<Record<string, string>> = {
  "Europe": "#94a3b8",
  "Middle East": "#22d3ee",
  "Asia": "#fb923c",
  "Africa": "#facc15",
  "Central America": "#4ade80",
  "South America": "#10b981",
};

/** Superpower anchor positions matching `map_view.ts`. */
const SUPERPOWERS: ReadonlyArray<{ side: Side; key: "USA" | "USSR"; x: number; y: number }> = [
  { side: "US", key: "USA", x: 85, y: 230 },
  { side: "USSR", key: "USSR", x: 635, y: 120 },
];

/** Western / Eastern Europe dividing line, matching `map_view.ts`. */
const EUROPE_DIVIDE_POINTS: ReadonlyArray<[number, number]> = [
  [515, 28], [515, 52], [504, 92], [438, 92], [421.5, 99], [422.5, 131.5],
  [456, 131.5], [456, 160], [445, 180], [456.6, 194], [456.6, 225.5],
  [545, 225.5], [545, 200], [555, 195], [582, 190],
];

/**
 * Cartographic continent delimiter lines threading cleanly through the gaps between neighboring
 * scoring regions (EU/CA, CA/SA, Europe/Africa, Europe/Middle East, Africa/Middle East, ME/Asia).
 */
const CONTINENT_BORDER_POLYLINES: ReadonlyArray<{ id: string; pts: ReadonlyArray<[number, number]> }> = [
  // Europe (Canada) <-> Central America (USA / Mexico / Cuba / Haiti / DR), joining eu-af cleanly
  { id: "eu-ca", pts: [[52, 196], [255, 196], [292, 262], [318, 262]] },
  // Central America <-> South America (between Costa Rica/Panama/Haiti/DR and Ecuador/Colombia/Venezuela)
  { id: "ca-sa", pts: [[78, 408], [176, 408], [190, 396], [190, 366], [276, 366]] },
  // Europe <-> Africa across the Mediterranean (between Spain/Italy and Morocco/Algeria/Tunisia)
  { id: "eu-af", pts: [[318, 262], [386, 258], [454, 251], [468, 260], [468, 282]] },
  // Europe <-> Middle East (between Greece/Turkey and Libya/Egypt/Israel/Lebanon/Syria)
  { id: "eu-me", pts: [[468, 282], [518, 282], [518, 236], [626, 236]] },
  // Africa <-> Middle East (between Tunisia/Saharan/Sudan/Ethiopia/Somalia and Libya/Egypt/Jordan/Saudi Arabia)
  { id: "af-me", pts: [[468, 282], [451, 298], [450, 336], [568, 336], [573, 372], [638, 372]] },
  // Middle East <-> Asia (between Syria/Iran/Saudi Arabia and Afghanistan/Pakistan)
  { id: "me-as", pts: [[655, 224], [655, 354], [638, 372]] },
];

function roundedPath(pts: ReadonlyArray<[number, number]>, radius: number): string {
  const fmt = (n: number) => Number(n.toFixed(1));
  const parts = [`M${fmt(pts[0][0])} ${fmt(pts[0][1])}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1], [cx, cy] = pts[i], [nx, ny] = pts[i + 1];
    const d1 = Math.hypot(cx - px, cy - py) || 1;
    const d2 = Math.hypot(nx - cx, ny - cy) || 1;
    const r = Math.min(radius, d1 * 0.45, d2 * 0.45);
    const ax = cx - ((cx - px) / d1) * r, ay = cy - ((cy - py) / d1) * r;
    const bx = cx + ((nx - cx) / d2) * r, by = cy + ((ny - cy) / d2) * r;
    parts.push(`L${fmt(ax)} ${fmt(ay)}Q${fmt(cx)} ${fmt(cy)} ${fmt(bx)} ${fmt(by)}`);
  }
  const last = pts[pts.length - 1];
  parts.push(`L${fmt(last[0])} ${fmt(last[1])}`);
  return parts.join("");
}

const EUROPE_DIVIDE_PATH = roundedPath(EUROPE_DIVIDE_POINTS, 5);
const CONTINENT_BORDER_PATHS = CONTINENT_BORDER_POLYLINES.map(b => ({
  id: b.id,
  d: roundedPath(b.pts, 8),
}));

interface Edge {
  aId: number;
  bId: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  regionA: string;
  regionB: string;
  interRegion: boolean;
}

const EDGES: readonly Edge[] = (() => {
  const out: Edge[] = [];
  for (const c of MAP_METADATA.countries) {
    if (!c.pos) continue;
    for (const nm of c.neighbours) {
      const o = COUNTRY_BY_NAME.get(nm);
      if (!o || !o.pos || o.id <= c.id) continue;
      out.push({
        aId: c.id, bId: o.id,
        ax: c.pos[0], ay: c.pos[1],
        bx: o.pos[0], by: o.pos[1],
        regionA: c.region, regionB: o.region,
        interRegion: c.region !== o.region,
      });
    }
  }
  return out;
})();

interface SuperpowerEdge {
  side: Side;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  region: string;
  pacific?: "west" | "east";
}

/**
 * Superpower edges. USA <-> Japan wraps off the left/right edges across the Pacific (as on the
 * physical board) instead of cutting across Africa and the Middle East.
 */
const SP_EDGES: readonly SuperpowerEdge[] = (() => {
  const out: SuperpowerEdge[] = [];
  const leftEdge = RADAR_X0 + 4;
  const rightEdge = RADAR_X0 + RADAR_W - 4;
  for (const sp of SUPERPOWERS) {
    for (const c of MAP_METADATA.countries) {
      if (!c.pos || c.superpower_adjacent !== sp.key) continue;
      if (c.name === "Japan" && sp.key === "USA") {
        // West stub from USA to Pacific left edge, and east stub from Japan to Pacific right edge.
        out.push({ side: "US", x1: sp.x, y1: sp.y, x2: leftEdge, y2: 248, region: "Asia", pacific: "west" });
        out.push({ side: "US", x1: c.pos[0], y1: c.pos[1], x2: rightEdge, y2: 280, region: "Asia", pacific: "east" });
      } else {
        out.push({ side: sp.side, x1: sp.x, y1: sp.y, x2: c.pos[0], y2: c.pos[1], region: c.region });
      }
    }
  }
  return out;
})();

function renderPacificChevrons(dim: boolean): string {
  const op = dim ? 0.25 : 0.9;
  const lx = RADAR_X0 + 6;
  const rx = RADAR_X0 + RADAR_W - 6;
  return `<g class="radar-pacific" opacity="${op}">
    <polyline points="${lx + 7},241 ${lx},248 ${lx + 7},255" fill="none" stroke="#60a5fa" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
    <polyline points="${rx - 7},273 ${rx},280 ${rx - 7},287" fill="none" stroke="#60a5fa" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`;
}

function renderContinentBorders(lensActive: boolean): string {
  const cls = `radar-continent-borders${lensActive ? " radar-borders-dim" : ""}`;
  return `<g class="${cls}">${CONTINENT_BORDER_PATHS.map(b =>
    `<path class="radar-continent-border" data-border="${b.id}" d="${b.d}"/>`,
  ).join("")}</g>`;
}

export interface RadarRenderOpts {
  shown: GameState;
  me: Side;
  targets: Set<number>;
  changed: Set<number>;
  contextTags: Map<number, CountryContextTag>;
  lens: LensResult;
  selectedCountryId?: number | null;
  showCodes?: boolean;
}

const LENS_COLORS: Record<string, string> = {
  threat: "#f87171",
  opportunity: "#4ade80",
  change: "#38bdf8",
  neutral: "#facc15",
};

/** Find the country nearest `(mx, my)` in map coordinates within `maxDist` map units. */
export function nearestCountryAt(mx: number, my: number, maxDist = 48): number | null {
  let bestId: number | null = null;
  let bestD = maxDist;
  for (const c of MAP_METADATA.countries) {
    if (!c.pos) continue;
    const d = Math.hypot(c.pos[0] - mx, c.pos[1] - my);
    if (d < bestD) {
      bestD = d;
      bestId = c.id;
    }
  }
  return bestId;
}

/**
 * Compact label-free Global Tactical Radar (~360×225px in portrait).
 * Encodes control, partial uncontrolled presence, contested splits, overcontrol dots,
 * battleground frames, continent boundaries & tints, live scoring region contrast,
 * last-turn pings, active alarm beacons, and active Scan Lens highlights without labels.
 */
export function renderRadarSvg(opts: RadarRenderOpts): string {
  const { shown, me, targets, changed, contextTags, lens, selectedCountryId } = opts;
  const byId = countriesById(shown);
  const lensActive = lens.lens !== "board";

  const liveRegion = new Map<string, boolean>();
  for (const r of REGIONS) {
    liveRegion.set(r.name, isRegionScoringLive(shown, r.slot, me));
  }

  // Distinct per-continent silhouettes (brighter when live, softly muted when scored/unavailable).
  const regionBackdrops = REGIONS.map(r => {
    const isLive = liveRegion.get(r.name) ?? false;
    const fill = CONTINENT_COLOR[r.name] ?? "#64748b";
    const op = lensActive ? 0.04 : (isLive ? 0.14 : 0.055);
    const cs = MAP_METADATA.countries.filter(c => c.region === r.name && c.pos);
    const rects = cs.map(c => `<rect x="${c.pos![0] - 25}" y="${c.pos![1] - 19}" width="50" height="38" rx="16"/>`).join("");
    return `<g class="radar-reg${isLive && !lensActive ? " radar-reg-live" : " radar-reg-muted"}" data-radar-reg="${escapeHtml(r.name)}" fill="${fill}" opacity="${op}">${rects}</g>`;
  }).join("");

  const edgeLines = EDGES.map(e => {
    const dim = lensActive
      ? !(lens.hits.has(e.aId) && lens.hits.has(e.bId))
      : !(liveRegion.get(e.regionA) || liveRegion.get(e.regionB));
    const cls = `radar-edge${e.interRegion ? " radar-edge-inter" : ""}${dim ? " radar-edge-dim" : ""}`;
    return `<line class="${cls}" x1="${e.ax}" y1="${e.ay}" x2="${e.bx}" y2="${e.by}"/>`;
  }).join("");

  const spLines = SP_EDGES.map(e => {
    const dim = lensActive || !liveRegion.get(e.region);
    return `<line class="radar-sp-edge radar-sp-${e.side === "US" ? "us" : "ussr"}${dim ? " radar-edge-dim" : ""}" x1="${e.x1}" y1="${e.y1}" x2="${e.x2}" y2="${e.y2}"/>`;
  }).join("");

  const spDots = SUPERPOWERS.map(sp =>
    `<circle class="radar-sp-dot radar-sp-${sp.side === "US" ? "us" : "ussr"}" cx="${sp.x}" cy="${sp.y}" r="8"/>`,
  ).join("");

  const ordered = [...MAP_METADATA.countries]
    .filter(c => c.pos)
    .sort((a, b) => {
      const ha = lensActive && lens.hits.has(a.id) ? 2 : 0;
      const hb = lensActive && lens.hits.has(b.id) ? 2 : 0;
      const ba = isEffectiveBattleground(shown, byId, a.id) ? 1 : 0;
      const bb = isEffectiveBattleground(shown, byId, b.id) ? 1 : 0;
      return (ha + ba) - (hb + bb);
    });

  const nodes = ordered.map(c => {
    const [cx, cy] = c.pos!;
    const node = byId.get(c.id);
    const bg = isEffectiveBattleground(shown, byId, c.id);
    const w = bg ? 31 : 22;
    const h = bg ? 23 : 16;
    const x = cx - w / 2;
    const y = cy - h / 2;
    const rx = bg ? 4.5 : 3;
    const us = node?.us_influence ?? 0;
    const ussr = node?.ussr_influence ?? 0;
    const ctl = node?.controlled_by ?? "NONE";
    const isLive = liveRegion.get(c.region) ?? false;
    const hit = lensActive ? lens.hits.get(c.id) : undefined;
    const tag = contextTags.get(c.id);
    const isLegal = targets.has(c.id);
    const isChanged = changed.has(c.id);
    const isSelected = selectedCountryId === c.id;

    let opacity = 1;
    if (lensActive) opacity = hit ? 1 : 0.2;
    else if (!isLive && !isLegal && !isChanged && !tag) opacity = 0.54;

    const shapes: string[] = [];

    if (ctl === "US") {
      shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#2563eb"/>`);
      if (controlMargin(node, c.id, "US") > 0) {
        shapes.push(`<circle cx="${x + w - 5}" cy="${y + 5}" r="${bg ? 2.7 : 2.1}" fill="#dbeafe"/>`);
      }
    } else if (ctl === "USSR") {
      shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#dc2626"/>`);
      if (controlMargin(node, c.id, "USSR") > 0) {
        shapes.push(`<circle cx="${x + w - 5}" cy="${y + 5}" r="${bg ? 2.7 : 2.1}" fill="#fee2e2"/>`);
      }
    } else if (us > 0 && ussr > 0) {
      shapes.push(`<rect x="${x}" y="${y}" width="${w / 2}" height="${h}" rx="${rx}" fill="#2563eb"/>`);
      shapes.push(`<rect x="${cx}" y="${y}" width="${w / 2}" height="${h}" rx="${rx}" fill="#dc2626"/>`);
      shapes.push(`<rect x="${cx - 2}" y="${y}" width="2" height="${h}" fill="#2563eb"/>`);
      shapes.push(`<rect x="${cx}" y="${y}" width="2" height="${h}" fill="#dc2626"/>`);
      shapes.push(`<line x1="${cx}" y1="${y + 1}" x2="${cx}" y2="${y + h - 1}" stroke="#f8fafc" stroke-width="1.3"/>`);
    } else if (us > 0 || ussr > 0) {
      const side: Side = us > 0 ? "US" : "USSR";
      const inf = side === "US" ? us : ussr;
      const frac = Math.min(0.78, Math.max(0.28, inf / Math.max(1, c.stability)));
      const fillH = Math.round((h - 4) * frac);
      const fillCol = side === "US" ? "#3b82f6" : "#ef4444";
      const strokeCol = side === "US" ? "#93c5fd" : "#fca5a5";
      shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#0b1220"/>`);
      shapes.push(`<rect x="${x + 2}" y="${y + h - 2 - fillH}" width="${w - 4}" height="${fillH}" rx="1.5" fill="${fillCol}" opacity="0.88"/>`);
      shapes.push(`<rect x="${x + 1}" y="${y + 1}" width="${w - 2}" height="${h - 2}" rx="${rx - 0.5}" fill="none" stroke="${strokeCol}" stroke-width="2" stroke-dasharray="4 2"/>`);
    } else {
      shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="#0f172a"/>`);
    }

    if (bg) {
      const bgStroke = ctl === "NONE" && us === 0 && ussr === 0 ? "#c084fc" : "#a855f7";
      shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="none" stroke="${bgStroke}" stroke-width="2.9"/>`);
    } else if (ctl !== "NONE" || (us === 0 && ussr === 0)) {
      const bStroke = ctl === "US" ? "#93c5fd" : ctl === "USSR" ? "#fca5a5" : "#475569";
      shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="none" stroke="${bStroke}" stroke-width="${ctl === "NONE" ? 1.4 : 1.2}"/>`);
    }

    if (hit) {
      const col = LENS_COLORS[hit.kind] ?? "#facc15";
      shapes.push(`<rect class="radar-ring-lens" x="${x - 4}" y="${y - 4}" width="${w + 8}" height="${h + 8}" rx="${rx + 3}" fill="none" stroke="${col}" stroke-width="3.4"/>`);
    } else {
      if (tag) {
        const col = tag.tone === "norad" ? "#60a5fa" : tag.tone === "warn" ? "#f59e0b" : "#38bdf8";
        shapes.push(`<rect class="radar-ring-alarm" x="${x - 4.5}" y="${y - 4.5}" width="${w + 9}" height="${h + 9}" rx="${rx + 3}" fill="none" stroke="${col}" stroke-width="3.2"/>`);
      }
      if (isChanged) {
        shapes.push(`<rect class="radar-ring-moved" x="${x - 3.5}" y="${y - 3.5}" width="${w + 7}" height="${h + 7}" rx="${rx + 2.5}" fill="none" stroke="#22d3ee" stroke-width="2.4" stroke-dasharray="5 2.5"/>`);
      }
      if (isLegal) {
        shapes.push(`<rect class="radar-ring-legal" x="${x - 4}" y="${y - 4}" width="${w + 8}" height="${h + 8}" rx="${rx + 3}" fill="none" stroke="#fbbf24" stroke-width="3"/>`);
      }
    }
    if (isSelected) {
      shapes.push(`<rect x="${x - 6}" y="${y - 6}" width="${w + 12}" height="${h + 12}" rx="${rx + 4}" fill="none" stroke="#ffffff" stroke-width="2.2"/>`);
    }

    return `<g class="rnode${bg ? " rnode-bg" : ""}" data-radar-id="${c.id}" data-radar-region="${escapeHtml(c.region)}" opacity="${opacity}">${shapes.join("")}</g>`;
  }).join("");

  return `<svg class="radar-svg" viewBox="${RADAR_X0} ${RADAR_Y0} ${RADAR_W} ${RADAR_H}" role="img" aria-label="Global tactical map">
    ${regionBackdrops}
    ${renderContinentBorders(lensActive)}
    <path class="radar-europe-divide" d="${EUROPE_DIVIDE_PATH}"/>
    <g class="radar-edges">${edgeLines}${spLines}</g>
    ${renderPacificChevrons(lensActive || !liveRegion.get("Asia"))}
    <g class="radar-sp">${spDots}</g>
    <g class="radar-nodes">${nodes}</g>
  </svg>`;
}

/**
 * 2.8x Magnifying Loupe SVG centered on `(centerX, centerY)` in map coordinates.
 * Renders real ABBR + stability + exact US/USSR influence boxes for countries inside the window.
 */
export function renderLoupeSvg(opts: RadarRenderOpts, centerX: number, centerY: number): string {
  const { shown, changed, contextTags, lens, targets } = opts;
  const byId = countriesById(shown);
  const lensActive = lens.lens !== "board";

  const vx = Math.max(RADAR_X0 - 15, Math.min(RADAR_X0 + RADAR_W - LOUPE_SPAN_X + 15, centerX - LOUPE_SPAN_X / 2));
  const vy = Math.max(RADAR_Y0 - 15, Math.min(RADAR_Y0 + RADAR_H - LOUPE_SPAN_Y + 15, centerY - LOUPE_SPAN_Y / 2));
  const pad = 42;
  const inBox = (x: number, y: number) =>
    x >= vx - pad && x <= vx + LOUPE_SPAN_X + pad && y >= vy - pad && y <= vy + LOUPE_SPAN_Y + pad;

  const lines = EDGES
    .filter(e => inBox(e.ax, e.ay) || inBox(e.bx, e.by))
    .map(e => `<line x1="${e.ax}" y1="${e.ay}" x2="${e.bx}" y2="${e.by}" stroke="${e.interRegion ? "#94a3b8" : "#475569"}" stroke-width="1.3"${e.interRegion ? ' stroke-dasharray="3 2.5"' : ""} opacity="${lensActive ? 0.35 : 0.7}"/>`)
    .join("");

  const spLines = SP_EDGES
    .filter(e => inBox(e.x1, e.y1) || inBox(e.x2, e.y2))
    .map(e => `<line x1="${e.x1}" y1="${e.y1}" x2="${e.x2}" y2="${e.y2}" stroke="${e.side === "US" ? "#60a5fa" : "#f87171"}" stroke-width="1.4" stroke-dasharray="3 2.5" opacity="0.7"/>`)
    .join("");

  const visible = MAP_METADATA.countries.filter(c => c.pos && inBox(c.pos[0], c.pos[1]));
  const cards = visible.map(c => {
    const [cx, cy] = c.pos!;
    const node = byId.get(c.id);
    const bg = isEffectiveBattleground(shown, byId, c.id);
    const w = bg ? 38 : 33;
    const h = bg ? 25 : 21;
    const x = cx - w / 2;
    const y = cy - h / 2;
    const us = node?.us_influence ?? 0;
    const ussr = node?.ussr_influence ?? 0;
    const ctl = node?.controlled_by ?? "NONE";
    const abbr = escapeHtml(ABBR[c.name] ?? c.name.slice(0, 3));
    const hit = lensActive ? lens.hits.get(c.id) : undefined;
    const tag = contextTags.get(c.id);
    const op = lensActive && !hit ? 0.28 : 1;

    const cardFill = bg ? "#2b1c54" : "#131c2e";
    const cardStroke = hit ? (LENS_COLORS[hit.kind] ?? "#facc15")
      : targets.has(c.id) ? "#fbbf24"
      : tag ? (tag.tone === "norad" ? "#60a5fa" : "#f59e0b")
      : bg ? "#a855f7" : "#475569";
    const strokeW = hit || bg || targets.has(c.id) || tag ? 1.8 : 1.1;

    const boxW = (w - 6) / 2;
    const boxH = bg ? 11.5 : 9.5;
    const boxY = y + h - boxH - 2;
    const usFill = ctl === "US" ? "#1d4ed8" : "#0b1220";
    const usText = ctl === "US" ? "#ffffff" : "#60a5fa";
    const ussrFill = ctl === "USSR" ? "#b91c1c" : "#0b1220";
    const ussrText = ctl === "USSR" ? "#ffffff" : "#f87171";
    const fontN = bg ? 8.2 : 7.2;

    return `<g opacity="${op}">
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3.2" fill="${cardFill}" stroke="${cardStroke}" stroke-width="${strokeW}"/>
      <text x="${x + 2.5}" y="${y + (bg ? 8.2 : 7.2)}" fill="${bg ? "#f5f0ff" : "#cbd5e1"}" font-size="${bg ? 6.6 : 5.9}" font-weight="800">${bg ? "★" : ""}${abbr}</text>
      <text x="${x + w - 2.5}" y="${y + (bg ? 8.2 : 7.2)}" text-anchor="end" fill="${bg ? "#e9d5ff" : "#94a3b8"}" font-size="${bg ? 6.4 : 5.8}" font-weight="700">${c.stability}</text>
      <rect x="${x + 2}" y="${boxY}" width="${boxW}" height="${boxH}" rx="1.6" fill="${usFill}" stroke="${ctl === "US" ? "#93c5fd" : "#334155"}" stroke-width="0.7"/>
      ${us > 0 ? `<text x="${x + 2 + boxW / 2}" y="${boxY + boxH - 2.3}" text-anchor="middle" fill="${usText}" font-size="${fontN}" font-weight="800">${us}</text>` : ""}
      <rect x="${x + 4 + boxW}" y="${boxY}" width="${boxW}" height="${boxH}" rx="1.6" fill="${ussrFill}" stroke="${ctl === "USSR" ? "#fca5a5" : "#334155"}" stroke-width="0.7"/>
      ${ussr > 0 ? `<text x="${x + 4 + boxW + boxW / 2}" y="${boxY + boxH - 2.3}" text-anchor="middle" fill="${ussrText}" font-size="${fontN}" font-weight="800">${ussr}</text>` : ""}
      ${changed.has(c.id) ? `<circle cx="${x + w - 1}" cy="${y + 1}" r="2.3" fill="#22d3ee"/>` : ""}
    </g>`;
  }).join("");

  return `<svg class="loupe-svg" viewBox="${vx.toFixed(1)} ${vy.toFixed(1)} ${LOUPE_SPAN_X} ${LOUPE_SPAN_Y}">
    ${renderContinentBorders(lensActive)}
    <path class="radar-europe-divide" d="${EUROPE_DIVIDE_PATH}" opacity="0.6"/>
    ${lines}${spLines}${cards}
    <circle cx="${centerX.toFixed(1)}" cy="${centerY.toFixed(1)}" r="3" fill="none" stroke="#f59e0b" stroke-width="1.2" opacity="0.85"/>
  </svg>`;
}

/**
 * Expandable / Landscape Label-Free Full-Numbers Global Map.
 * Every one of the 84 countries renders exact US/USSR influence digits (and optional 2-letter
 * codes when `showCodes` is toggled on), with clickable targets and smooth pan/zoom.
 */
export function renderFullBoardSvg(opts: RadarRenderOpts): string {
  const { shown, me, targets, changed, contextTags, lens, showCodes = false } = opts;
  const byId = countriesById(shown);
  const lensActive = lens.lens !== "board";

  const liveRegion = new Map<string, boolean>();
  for (const r of REGIONS) {
    liveRegion.set(r.name, isRegionScoringLive(shown, r.slot, me));
  }

  const regionBackdrops = REGIONS.map(r => {
    const isLive = liveRegion.get(r.name) ?? false;
    const fill = CONTINENT_COLOR[r.name] ?? "#64748b";
    const op = lensActive ? 0.04 : (isLive ? 0.14 : 0.055);
    const cs = MAP_METADATA.countries.filter(c => c.region === r.name && c.pos);
    const rects = cs.map(c => `<rect x="${c.pos![0] - 26}" y="${c.pos![1] - 20}" width="52" height="40" rx="16"/>`).join("");
    return `<g class="radar-reg${isLive && !lensActive ? " radar-reg-live" : " radar-reg-muted"}" fill="${fill}" opacity="${op}">${rects}</g>`;
  }).join("");

  const edges = EDGES.map(e => {
    const dim = lensActive
      ? !(lens.hits.has(e.aId) && lens.hits.has(e.bId))
      : !(liveRegion.get(e.regionA) || liveRegion.get(e.regionB));
    const cls = `radar-edge${e.interRegion ? " radar-edge-inter" : ""}${dim ? " radar-edge-dim" : ""}`;
    return `<line class="${cls}" x1="${e.ax}" y1="${e.ay}" x2="${e.bx}" y2="${e.by}"/>`;
  }).join("");

  const spLines = SP_EDGES.map(e => {
    const dim = lensActive || !liveRegion.get(e.region);
    return `<line class="radar-sp-edge radar-sp-${e.side === "US" ? "us" : "ussr"}${dim ? " radar-edge-dim" : ""}" x1="${e.x1}" y1="${e.y1}" x2="${e.x2}" y2="${e.y2}"/>`;
  }).join("");

  const spNodes = SUPERPOWERS.map(sp =>
    `<g class="fullboard-sp">
      <rect x="${sp.x - 18}" y="${sp.y - 9}" width="36" height="18" rx="9" fill="${sp.side === "US" ? "#1d4ed8" : "#b91c1c"}" stroke="${sp.side === "US" ? "#93c5fd" : "#fca5a5"}" stroke-width="1.2"/>
      <text x="${sp.x}" y="${sp.y + 3.5}" text-anchor="middle" fill="#ffffff" font-size="9.5" font-weight="800">${sp.side}</text>
    </g>`,
  ).join("");

  const ordered = [...MAP_METADATA.countries]
    .filter(c => c.pos)
    .sort((a, b) => {
      const ha = (lensActive && lens.hits.has(a.id) ? 4 : 0) + (targets.has(a.id) ? 2 : 0) + (isEffectiveBattleground(shown, byId, a.id) ? 1 : 0);
      const hb = (lensActive && lens.hits.has(b.id) ? 4 : 0) + (targets.has(b.id) ? 2 : 0) + (isEffectiveBattleground(shown, byId, b.id) ? 1 : 0);
      return ha - hb;
    });

  const nodes = ordered.map(c => {
    const [cx, cy] = c.pos!;
    const node = byId.get(c.id);
    const bg = isEffectiveBattleground(shown, byId, c.id);
    const w = bg ? 38 : 31;
    const h = bg ? 24 : 19;
    const x = cx - w / 2;
    const y = cy - h / 2;
    const us = node?.us_influence ?? 0;
    const ussr = node?.ussr_influence ?? 0;
    const ctl = node?.controlled_by ?? "NONE";
    const isLive = liveRegion.get(c.region) ?? false;
    const hit = lensActive ? lens.hits.get(c.id) : undefined;
    const tag = contextTags.get(c.id);
    const isLegal = targets.has(c.id);
    const isChanged = changed.has(c.id);

    let op = 1;
    if (lensActive) op = hit ? 1 : 0.22;
    else if (!isLive && !isLegal && !isChanged && !tag) op = 0.62;

    const bgFill = ctl === "US" ? "#1e3a8a" : ctl === "USSR" ? "#7f1d1d" : bg ? "#26184a" : "#0f172a";
    const borderCol = hit ? (LENS_COLORS[hit.kind] ?? "#facc15")
      : isLegal ? "#fbbf24"
      : tag ? (tag.tone === "norad" ? "#60a5fa" : tag.tone === "warn" ? "#f59e0b" : "#38bdf8")
      : bg ? "#a855f7"
      : ctl === "US" ? "#60a5fa"
      : ctl === "USSR" ? "#f87171"
      : "#475569";
    const borderW = hit || isLegal || tag ? 2.4 : bg ? 2.2 : 1.1;

    const parts: string[] = [];
    parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${bg ? 4 : 3}" fill="${bgFill}" stroke="${borderCol}" stroke-width="${borderW}"/>`);

    if (showCodes) {
      const abbr = escapeHtml(ABBR[c.name] ?? c.name.slice(0, 3));
      const boxW = (w - 5) / 2;
      const boxH = bg ? 11.5 : 9.2;
      const boxY = y + h - boxH - 1.5;
      parts.push(`<text x="${x + 2.2}" y="${y + (bg ? 7.8 : 6.7)}" fill="${bg ? "#f5f0ff" : "#cbd5e1"}" font-size="${bg ? 6.4 : 5.6}" font-weight="800">${abbr}</text>`);
      parts.push(`<text x="${x + w - 2.2}" y="${y + (bg ? 7.8 : 6.7)}" text-anchor="end" fill="#94a3b8" font-size="${bg ? 6.2 : 5.4}" font-weight="700">${c.stability}</text>`);
      parts.push(`<rect x="${x + 1.5}" y="${boxY}" width="${boxW}" height="${boxH}" rx="1.4" fill="${ctl === "US" ? "#2563eb" : "#0b1220"}"/>`);
      if (us > 0) parts.push(`<text x="${x + 1.5 + boxW / 2}" y="${boxY + boxH - 2}" text-anchor="middle" fill="${ctl === "US" ? "#fff" : "#60a5fa"}" font-size="${bg ? 8.5 : 7.4}" font-weight="800">${us}</text>`);
      parts.push(`<rect x="${x + 3.5 + boxW}" y="${boxY}" width="${boxW}" height="${boxH}" rx="1.4" fill="${ctl === "USSR" ? "#dc2626" : "#0b1220"}"/>`);
      if (ussr > 0) parts.push(`<text x="${x + 3.5 + boxW + boxW / 2}" y="${boxY + boxH - 2}" text-anchor="middle" fill="${ctl === "USSR" ? "#fff" : "#f87171"}" font-size="${bg ? 8.5 : 7.4}" font-weight="800">${ussr}</text>`);
    } else {
      const halfW = (w - 5) / 2;
      const cellH = h - 4;
      const cellY = y + 2;
      const fontBig = bg ? 12.5 : 10.5;
      const textY = y + h / 2 + (bg ? 4.3 : 3.6);
      const usPartial = ctl === "NONE" && us > 0;
      const ussrPartial = ctl === "NONE" && ussr > 0;
      parts.push(`<rect x="${x + 2}" y="${cellY}" width="${halfW}" height="${cellH}" rx="2" fill="${ctl === "US" ? "#2563eb" : "#0b1220"}" stroke="${usPartial ? "#60a5fa" : "none"}" stroke-width="${usPartial ? 1.1 : 0}" stroke-dasharray="${usPartial ? "3 1.5" : "none"}"/>`);
      if (us > 0) parts.push(`<text x="${x + 2 + halfW / 2}" y="${textY}" text-anchor="middle" fill="${ctl === "US" ? "#ffffff" : "#60a5fa"}" font-size="${fontBig}" font-weight="900">${us}</text>`);
      parts.push(`<rect x="${x + 3 + halfW}" y="${cellY}" width="${halfW}" height="${cellH}" rx="2" fill="${ctl === "USSR" ? "#dc2626" : "#0b1220"}" stroke="${ussrPartial ? "#f87171" : "none"}" stroke-width="${ussrPartial ? 1.1 : 0}" stroke-dasharray="${ussrPartial ? "3 1.5" : "none"}"/>`);
      if (ussr > 0) parts.push(`<text x="${x + 3 + halfW + halfW / 2}" y="${textY}" text-anchor="middle" fill="${ctl === "USSR" ? "#ffffff" : "#f87171"}" font-size="${fontBig}" font-weight="900">${ussr}</text>`);
      parts.push(`<rect x="${cx - 4.8}" y="${y - 4.2}" width="9.6" height="8" rx="2.5" fill="${bg ? "#7c3aed" : "#1e293b"}" stroke="${bg ? "#d8b4fe" : "#475569"}" stroke-width="0.7"/>`);
      parts.push(`<text x="${cx}" y="${y + 2}" text-anchor="middle" fill="#f8fafc" font-size="6.4" font-weight="800">${c.stability}</text>`);
    }

    if (isChanged) {
      parts.push(`<circle cx="${x + w - 1}" cy="${y + 1}" r="3.2" fill="#22d3ee" stroke="#0b1220" stroke-width="1"/>`);
    }
    if (tag) {
      const col = tag.tone === "norad" ? "#2563eb" : tag.tone === "warn" ? "#d97706" : "#0284c7";
      parts.push(`<rect x="${x}" y="${y + h - 1}" width="${w}" height="7.5" rx="2" fill="${col}"/>`);
      parts.push(`<text x="${cx}" y="${y + h + 4.8}" text-anchor="middle" fill="#ffffff" font-size="5.8" font-weight="900">${escapeHtml(tag.text)}</text>`);
    }

    const attrs = isLegal
      ? `data-target="${c.id}" data-info="${c.id}" class="fb-node fb-legal"`
      : `data-info="${c.id}" class="fb-node"`;
    return `<g ${attrs} data-fb-country="${c.id}" opacity="${op}">${parts.join("")}</g>`;
  }).join("");

  return `<svg class="fullboard-svg" viewBox="${RADAR_X0} ${RADAR_Y0} ${RADAR_W} ${RADAR_H}" role="img" aria-label="Full global board">
    ${regionBackdrops}
    ${renderContinentBorders(lensActive)}
    <path class="radar-europe-divide" d="${EUROPE_DIVIDE_PATH}"/>
    <g class="radar-edges">${edges}${spLines}</g>
    ${renderPacificChevrons(lensActive || !liveRegion.get("Asia"))}
    ${spNodes}
    <g class="fullboard-nodes">${nodes}</g>
  </svg>`;
}

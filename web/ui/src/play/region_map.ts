/**
 * One region as a map, for the phone page's region view (the alternative to the grid of cards):
 * each country a tiny card where the map puts it, and its neighbours joined by lines.
 *
 * The map's regions are of every shape -- Europe twice as wide as it is tall, Africa and South
 * America tall -- and the phone is held upright. So a region is fitted to the page's width and laid
 * out as tall as it needs: its countries' map positions (rules/map.json `pos`) are scaled to the
 * width, stretched downwards, then pushed apart until no two cards overlap (mostly up and down, as
 * the width is fixed). Battlegrounds are given larger cards so they stand out at a glance. The
 * layout is computed once per region and is the same on every phone.
 */
import { MAP_METADATA } from "../metadata";

/** The layout's own units: CSS pixels of a card and of the width the region is fitted to. */
export const MAP_W = 340;
export const CARD_W = 48;
export const CARD_H = 33;
export const BG_CARD_W = 58;
export const BG_CARD_H = 42;
const GAP = 12;
/** The tallest a region is laid out before its cards are pushed apart. */
const MAX_H = 200;

/** A country's name in two or three letters (country codes where the players know them), for a
 *  card a seventh of a phone wide; the full name is the card's title and its details sheet. */
export const ABBR: Record<string, string> = {
  "Canada": "CA", "United Kingdom": "UK", "Norway": "NO", "Sweden": "SE", "Denmark": "DK", "Finland": "FI",
  "Benelux": "BNL", "West Germany": "WG", "France": "FR", "Spain/Portugal": "SP", "Italy": "IT", "Greece": "GR",
  "Turkey": "TR", "Austria": "AT", "East Germany": "EG", "Poland": "PL", "Czechoslovakia": "CZ", "Hungary": "HU",
  "Yugoslavia": "YU", "Romania": "RO", "Bulgaria": "BG",
  "Lebanon": "LB", "Syria": "SY", "Israel": "IL", "Iraq": "IQ", "Iran": "IR", "Jordan": "JO", "Gulf States": "GS",
  "Saudi Arabia": "SA", "Egypt": "EGY", "Libya": "LY",
  "Afghanistan": "AF", "Pakistan": "PK", "India": "IN", "Burma": "BUR", "Laos/Cambodia": "LC", "Thailand": "TH",
  "Vietnam": "VN", "Malaysia": "MY", "Indonesia": "ID", "Philippines": "PH", "Australia": "AU", "Taiwan": "TW",
  "North Korea": "NK", "South Korea": "SK", "Japan": "JP",
  "Morocco": "MA", "Algeria": "ALG", "Tunisia": "TUN", "West African States": "WAS", "Saharan States": "SAH",
  "Sudan": "SUD", "Ivory Coast": "IC", "Nigeria": "NIG", "Ethiopia": "ETH", "Somalia": "SOM", "Cameroon": "CAM",
  "Zaire": "ZAI", "Kenya": "KEN", "Angola": "ANG", "Zimbabwe": "ZIM", "SE African States": "SEA", "Botswana": "BOT",
  "South Africa": "SAF",
  "Mexico": "MX", "Guatemala": "GU", "El Salvador": "ES", "Honduras": "HO", "Costa Rica": "CR", "Nicaragua": "NI",
  "Panama": "PA", "Cuba": "CU", "Haiti": "HA", "Dominican Rep": "DR",
  "Colombia": "CO", "Ecuador": "EC", "Peru": "PE", "Venezuela": "VE", "Bolivia": "BO", "Brazil": "BR",
  "Paraguay": "PY", "Chile": "CL", "Argentina": "AR", "Uruguay": "UY",
};

export interface MapSpot {
  id: number;
  /** The card's top left corner, in layout units. */
  x: number;
  y: number;
  /** Card dimensions in layout units (larger for battlegrounds). */
  w: number;
  h: number;
  battleground: boolean;
}

/** A superpower beside some of the region's countries: a node in a band above the region. */
export interface SuperpowerSpot {
  side: "US" | "USSR";
  x: number;
  y: number;
  /** The countries beside it. */
  ids: number[];
}

/** A superpower node's size, in layout units. */
export const SP_W = 44;
export const SP_H = 20;
/** The band above the region the superpowers sit in. */
const SP_BAND = SP_H + 22;

export interface EuropeDivide {
  /** SVG path dividing Western from Eastern Europe (passes behind Finland and Austria). */
  path: string;
  westLabel: [number, number];
  eastLabel: [number, number];
}

export interface RegionMap {
  spots: MapSpot[];
  /** Neighbouring countries from adjacent regions, placed as ghosts along the border. */
  ghosts: MapSpot[];
  superpowers: SuperpowerSpot[];
  height: number;
  /** Neighbouring pairs within the region. */
  links: Array<[number, number]>;
  /** Each link's line as an SVG path: straight, or bent around a card it would pass behind. */
  linkPaths: string[];
  /** Cross-region pairs: `[in-region country id, ghost country id]`. */
  ghostLinks: Array<[number, number]>;
  /** Each cross-region link's line as an SVG path. */
  ghostLinkPaths: string[];
  /** Europe's Western/Eastern dividing line, present only for the Europe map. */
  divide?: EuropeDivide;
}

/** Smooth a polyline with corner arcs of radius `radius` (capped per corner so it never overshoots). */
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

/**
 * The dividing line between Western and Eastern Europe, threaded through the laid-out European
 * cards so exclusively Western and Eastern countries stay cleanly on their own side while the line
 * passes behind Finland and Austria (which belong to both).
 */
function buildEuropeDivide(spots: MapSpot[]): EuropeDivide | undefined {
  const nameById = new Map(MAP_METADATA.countries.map(c => [c.id, c.name]));
  const byName = new Map(spots.map(p => [nameById.get(p.id) ?? "", p]));
  const req = (name: string) => byName.get(name);
  const fi = req("Finland"), sw = req("Sweden"), eg = req("East Germany"), wg = req("West Germany");
  const cz = req("Czechoslovakia"), at = req("Austria"), yu = req("Yugoslavia"), it = req("Italy");
  const bg = req("Bulgaria"), tr = req("Turkey");
  if (!fi || !sw || !eg || !wg || !cz || !at || !yu || !it || !bg || !tr) return undefined;

  const cx = (p: MapSpot) => p.x + p.w / 2;
  const cy = (p: MapSpot) => p.y + p.h / 2;
  const yEgSw = (sw.y + sw.h + eg.y) / 2;
  const yEgWg = (eg.y + eg.h + wg.y) / 2;
  const yYuIt = (yu.y + yu.h + it.y) / 2;
  const yBgTr = (bg.y + bg.h + tr.y) / 2;
  const topY = Math.max(4, fi.y - 24);
  const pts: Array<[number, number]> = [
    [cx(fi), topY],
    [cx(fi), cy(fi)],
    [fi.x - 7, yEgSw + 8],
    [cx(sw) + 16, yEgSw],
    [eg.x - 5.5, yEgSw],                      // east of Denmark-West Germany link
    [eg.x - 4.5, yEgWg],                      // clear of Denmark-West Germany and East Germany
    [wg.x + wg.w + 4.5, yEgWg],               // west of East Germany-Austria curved link
    [wg.x + wg.w + 4.5, wg.y + wg.h + 2],     // hugging West Germany, clear of East Germany-Austria
    [wg.x + wg.w - 11, wg.y + wg.h + 18],     // curving into Austria clear of East Germany-Austria
    [cx(at), cy(at)],
    [yu.x - 8, yu.y + 2],                     // east of Austria-Italy link, west of Yugoslavia
    [yu.x - 6, yYuIt],                        // turning east below Yugoslavia
    [yu.x + yu.w + 6, yYuIt],
    [bg.x + 6, yBgTr],
    [MAP_W - 2, yBgTr],
  ];
  return {
    path: roundedPath(pts, 7),
    westLabel: [cx(fi) - 5, topY + 8],
    eastLabel: [cx(fi) + 5, topY + 8],
  };
}

const cache = new Map<string, RegionMap>();

/** Whether the segment from (ax, ay) to (bx, by) passes through rectangle `r` (Liang-Barsky). */
function crosses(ax: number, ay: number, bx: number, by: number, r: { x: number; y: number }, w: number, h: number): boolean {
  const dx = bx - ax, dy = by - ay;
  let t0 = 0, t1 = 1;
  const edges: Array<[number, number]> = [[-dx, ax - r.x], [dx, r.x + w - ax], [-dy, ay - r.y], [dy, r.y + h - ay]];
  for (const [p, q] of edges) {
    if (p === 0) { if (q < 0) return false; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
    else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return t0 < t1;
}

/**
 * The line between two cards' centres -- or, when it would pass behind another card or a superpower
 * (Europe's UK-France behind Benelux, East Germany-Austria behind West Germany), the gentlest curve
 * to one side that clears them all: a quadratic Bezier whose control point is pushed off the
 * midpoint, tried at growing offsets on both sides. Straight if nothing clears.
 */
function routeLink(p: MapSpot, q: MapSpot, spots: MapSpot[], superpowers: SuperpowerSpot[]): string {
  const ax = p.x + p.w / 2, ay = p.y + p.h / 2, bx = q.x + q.w / 2, by = q.y + q.h / 2;
  const straight = `M${ax} ${ay}L${bx} ${by}`;
  // Each obstacle a little larger than it is drawn, so a line clears it visibly.
  const m = 3;
  const boxes = [
    ...spots.filter(o => o.id !== p.id && o.id !== q.id).map(o => ({ x: o.x - m, y: o.y - m, w: o.w + 2 * m, h: o.h + 2 * m })),
    ...superpowers.map(o => ({ x: o.x - m, y: o.y - m, w: SP_W + 2 * m, h: SP_H + 2 * m })),
  ];
  const blocked = (pts: Array<[number, number]>) => {
    for (let i = 1; i < pts.length; i++) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      if (boxes.some(r => crosses(x0, y0, x1, y1, r, r.w, r.h))) return true;
    }
    return false;
  };
  if (!blocked([[ax, ay], [bx, by]])) return straight;
  const len = Math.hypot(bx - ax, by - ay) || 1;
  const nx = -(by - ay) / len, ny = (bx - ax) / len;
  const mx = (ax + bx) / 2, my = (ay + by) / 2;
  for (let k = 10; k <= 120; k += 5) {
    for (const sgn of [1, -1]) {
      const cx = mx + sgn * k * nx, cy = my + sgn * k * ny;
      const pts: Array<[number, number]> = [];
      for (let i = 0; i <= 24; i++) {
        const t = i / 24, u = 1 - t;
        pts.push([u * u * ax + 2 * u * t * cx + t * t * bx, u * u * ay + 2 * u * t * cy + t * t * by]);
      }
      if (pts.every(([x]) => x >= 0 && x <= MAP_W) && !blocked(pts)) return `M${ax} ${ay}Q${Math.round(cx)} ${Math.round(cy)} ${bx} ${by}`;
    }
  }
  return straight;
}

/** How much taller than the map's own proportion a region is laid out, before the cards are pushed
 *  apart: the wide regions need room to stack. */
const STRETCH: Record<string, number> = {
  "Europe": 1.3, "Middle East": 1.1, "Asia": 1.1, "Africa": 1.0, "Central America": 1.6, "South America": 1.0,
};

export function regionMap(region: string): RegionMap {
  const hit = cache.get(region);
  if (hit) return hit;
  const cs = MAP_METADATA.countries.filter(c => c.region === region && c.pos);
  const byName = new Map(MAP_METADATA.countries.map(c => [c.name, c]));
  const inRegion = new Set(cs.map(c => c.id));
  // External countries bordering this region, grouped with the in-region neighbours they connect to.
  const ghostAdj = new Map<number, { country: (typeof cs)[number]; from: (typeof cs)[number][] }>();
  for (const c of cs) {
    for (const n of c.neighbours) {
      const o = byName.get(n);
      if (o && !inRegion.has(o.id) && o.pos) {
        const entry = ghostAdj.get(o.id);
        if (entry) entry.from.push(c);
        else ghostAdj.set(o.id, { country: o, from: [c] });
      }
    }
  }

  // Reserve a side lane when a ghost sits primarily west or east of its neighbours in a sparse
  // region (Middle East's Afghanistan/Pakistan east of Iran), while denser regions (Asia) keep
  // their full horizontal width and let their side ghost tuck between its neighbours.
  let padL = 0, padR = 0;
  if (cs.length <= 12) {
    for (const { country: o, from } of ghostAdj.values()) {
      const dx = from.reduce((s, c) => s + (o.pos![0] - c.pos![0]), 0) / from.length;
      const dy = from.reduce((s, c) => s + (o.pos![1] - c.pos![1]), 0) / from.length;
      if (Math.abs(dx) > Math.abs(dy)) {
        if (dx < 0) padL = Math.max(padL, CARD_W + GAP);
        if (dx > 0) padR = Math.max(padR, CARD_W + GAP);
      }
    }
  }

  const xs = cs.map(c => c.pos![0]), ys = cs.map(c => c.pos![1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys);
  const innerW = MAP_W - padL - padR;
  const sx = (innerW - BG_CARD_W) / Math.max(1, x1 - x0);
  // Downwards, the map's proportion stretched -- but never taller than MAX_H before the cards are
  // pushed apart: a tall, narrow region (South America) scaled to the width would be mostly gaps.
  const y1 = Math.max(...ys);
  const sy = Math.min(((MAP_W - BG_CARD_W) / Math.max(1, x1 - x0)) * (STRETCH[region] ?? 1.5), MAX_H / Math.max(1, y1 - y0));
  // Across, a country's place blends where the map puts it with its rank from the left: an outlier
  // (Canada, far west of Europe) would otherwise squeeze the rest into a column.
  const rank = new Map([...cs].sort((a, b) => a.pos![0] - b.pos![0]).map((c, i) => [c.id, i / Math.max(1, cs.length - 1)]));
  const spots: MapSpot[] = cs.map(c => {
    const bg = !!c.battleground;
    const w = bg ? BG_CARD_W : CARD_W;
    const h = bg ? BG_CARD_H : CARD_H;
    return {
      id: c.id,
      x: padL + 0.4 * (c.pos![0] - x0) * sx + 0.6 * rank.get(c.id)! * (innerW - w),
      y: (c.pos![1] - y0) * sy,
      w,
      h,
      battleground: bg,
    };
  });

  // Seed each ghost one card-step off its in-region neighbour(s) along the true map direction.
  // Ghosts stay at compact non-battleground size so they never read as this region's battlegrounds.
  const spMap = new Map(spots.map(p => [p.id, p]));
  const ghosts: MapSpot[] = [];
  for (const [gid, { country: o, from }] of ghostAdj) {
    let mx = 0, my = 0, mdx = 0, mdy = 0;
    for (const c of from) {
      const p = spMap.get(c.id)!;
      mx += p.x + p.w / 2;
      my += p.y + p.h / 2;
      mdx += o.pos![0] - c.pos![0];
      mdy += o.pos![1] - c.pos![1];
    }
    mx /= from.length; my /= from.length;
    mdx /= from.length; mdy /= from.length;
    const len = Math.hypot(mdx, mdy) || 1;
    const stepX = (CARD_W + GAP) * (mdx / len);
    const stepY = (CARD_H + GAP) * (mdy / len);
    const mapY = (o.pos![1] - y0) * sy;
    // Keep ghosts strictly south/north of the region at least as far out as their true map y
    // (e.g. Algeria stays south of Spain/Italy rather than tucked inside Europe).
    let gy = my + stepY - CARD_H / 2;
    if (o.pos![1] > y1) gy = Math.max(gy, mapY);
    else if (o.pos![1] < y0) gy = Math.min(gy, mapY);
    const g: MapSpot = {
      id: gid,
      // Leave x unclamped before separate() so an unpadded western ghost (Iran) tucks cleanly
      // between its neighbours vertically (Afghanistan above, Pakistan below) along the left edge.
      x: mx + stepX - CARD_W / 2,
      y: gy,
      w: CARD_W,
      h: CARD_H,
      battleground: !!o.battleground,
    };
    ghosts.push(g);
    spMap.set(gid, g);
  }
  const allSpots = [...spots, ...ghosts];

  // Push overlapping cards apart, each by half the overlap, along the shorter way out -- but never
  // sideways past the width, so a crowded row turns into a column.
  const separate = () => { for (let it = 0; it < 400; it++) {
    let moved = false;
    for (let i = 0; i < allSpots.length; i++) {
      for (let j = i + 1; j < allSpots.length; j++) {
        const a = allSpots[i], b = allSpots[j];
        const dx = (b.x + b.w / 2) - (a.x + a.w / 2);
        const dy = (b.y + b.h / 2) - (a.y + a.h / 2);
        const ox = (a.w + b.w) / 2 + GAP - Math.abs(dx);
        const oy = (a.h + b.h) / 2 + GAP - Math.abs(dy);
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        // Sideways only when that is clearly shorter: the page grows down, not across.
        if (ox * 1.6 < oy) {
          const s = (dx >= 0 ? 1 : -1) * ox / 2;
          a.x -= s; b.x += s;
        } else {
          const s = (dy >= 0 ? 1 : -1) * oy / 2;
          a.y -= s; b.y += s;
        }
      }
    }
    for (const p of allSpots) p.x = Math.min(MAP_W - p.w, Math.max(0, p.x));
    if (!moved) break;
  } };
  separate();

  // A neighbour line should not pass behind a third card (Europe's East Germany-Austria behind West
  // Germany): such a card is nudged off the line, away from it, and the cards are pushed apart again,
  // until no line passes behind a card. A line that still does is bent around it when drawn (routeLink).
  const links: Array<[number, number]> = [];
  const ghostLinks: Array<[number, number]> = [];
  const pairs: Array<[MapSpot, MapSpot]> = [];
  for (const c of cs) {
    for (const n of c.neighbours) {
      const o = byName.get(n);
      if (!o) continue;
      if (inRegion.has(o.id)) {
        if (c.id < o.id) {
          links.push([c.id, o.id]);
          pairs.push([spMap.get(c.id)!, spMap.get(o.id)!]);
        }
      } else if (ghostAdj.has(o.id)) {
        ghostLinks.push([c.id, o.id]);
        pairs.push([spMap.get(c.id)!, spMap.get(o.id)!]);
      }
    }
  }
  for (let round = 0; round < 80; round++) {
    let nudged = false;
    for (const [p, q] of pairs) {
      const ax = p.x + p.w / 2, ay = p.y + p.h / 2, bx = q.x + q.w / 2, by = q.y + q.h / 2;
      for (const o of allSpots) {
        if (o === p || o === q || !crosses(ax, ay, bx, by, { x: o.x - 3, y: o.y - 3 }, o.w + 6, o.h + 6)) continue;
        // Away from the nearest point of the line, or to its left if the card's centre is on it.
        const len = Math.hypot(bx - ax, by - ay) || 1;
        const ox = o.x + o.w / 2 - ax, oy = o.y + o.h / 2 - ay;
        const t = (ox * (bx - ax) + oy * (by - ay)) / (len * len);
        let px = ox - t * (bx - ax), py = oy - t * (by - ay);
        const d = Math.hypot(px, py);
        if (d < 0.5) { px = -(by - ay); py = bx - ax; }
        const k = 4 / (Math.hypot(px, py) || 1);
        o.x += px * k; o.y += py * k;
        nudged = true;
      }
    }
    if (!nudged) break;
    separate();
  }
  const top = Math.min(...allSpots.map(p => p.y));
  for (const p of allSpots) { p.x = Math.round(p.x); p.y = Math.round(p.y - top); }

  const at = new Map(allSpots.map(p => [p.id, p]));
  // The superpowers: each where its lines to the countries beside it are shortest without passing
  // behind another card -- a gap among the cards (the USSR between Finland, Poland and Romania) or
  // a band above them (the USSR over Afghanistan and North Korea).
  const superpowers: SuperpowerSpot[] = [];
  const bottom = Math.max(...allSpots.map(p => p.y + p.h));
  for (const [side, key] of [["US", "USA"], ["USSR", "USSR"]] as const) {
    const ids = cs.filter(c => c.superpower_adjacent === key).map(c => c.id);
    if (!ids.length) continue;
    let best: { x: number; y: number; score: number } | null = null;
    for (let y = -SP_BAND; y <= bottom - SP_H; y += 4) {
      for (let x = 0; x <= MAP_W - SP_W; x += 4) {
        const clear = (r: { x: number; y: number }, w: number, h: number) =>
          x + SP_W + 4 <= r.x || r.x + w + 4 <= x || y + SP_H + 4 <= r.y || r.y + h + 4 <= y;
        if (!allSpots.every(p => clear(p, p.w, p.h)) || !superpowers.every(o => clear(o, SP_W, SP_H))) continue;
        let score = y < 0 ? 30 : 0;   // the band costs the region some height
        // Not on top of a neighbour line (in-region or cross-region).
        const node = { x, y };
        for (const [p, q] of pairs) {
          if (crosses(p.x + p.w / 2, p.y + p.h / 2, q.x + q.w / 2, q.y + q.h / 2, node, SP_W, SP_H)) score += 300;
        }
        for (const id of ids) {
          const q = at.get(id)!;
          const ax = x + SP_W / 2, ay = y + SP_H / 2, bx = q.x + q.w / 2, by = q.y + q.h / 2;
          const len = Math.hypot(bx - ax, by - ay);
          // Long enough to be seen between the node and the card (they are about 40 apart edge to centre).
          score += len + Math.max(0, 75 - len) * 6;
          for (const o of allSpots) if (o.id !== id && crosses(ax, ay, bx, by, o, o.w, o.h)) score += 400;
        }
        if (!best || score < best.score) best = { x, y, score };
      }
    }
    if (best) superpowers.push({ side, ids, x: best.x, y: best.y });
  }
  const band = superpowers.some(sp => sp.y < 0) ? SP_BAND : 0;
  for (const p of allSpots) p.y += band;
  for (const sp of superpowers) sp.y += band;
  const height = Math.max(...allSpots.map(p => p.y + p.h));
  const linkPaths = links.map(([a, b]) => routeLink(at.get(a)!, at.get(b)!, allSpots, superpowers));
  const ghostLinkPaths = ghostLinks.map(([a, b]) => routeLink(at.get(a)!, at.get(b)!, allSpots, superpowers));

  const divide = region === "Europe" ? buildEuropeDivide(spots) : undefined;
  const out = { spots, ghosts, superpowers, height, links, linkPaths, ghostLinks, ghostLinkPaths, divide };
  cache.set(region, out);
  return out;
}

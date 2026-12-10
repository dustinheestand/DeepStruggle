// Bundled by tests/web/test_play_summary.py: the phone page's history (web/ui/src/play/summary.ts)
// adds up to the game, under node.
//   node play_summary.mjs <public dir>
// A random game in the page's GameSession; its history as the US player reads it. The upshots
// chained must take the start's region counts and Influence to the end's, entry by entry, and each
// play's dice must be among the lines shown without opening it (notableLines).
import { pathToFileURL } from "node:url";
import { WasmEngine } from "../../../web/ui/src/engine/wasm_engine";
import { MAP_METADATA } from "../../../web/ui/src/metadata";
import { GameSession } from "../../../web/ui/src/game/session";
import { redactState } from "../../../web/ui/src/game/view";
import { startOnlineGame, nextTurnNote } from "../../../web/ui/src/game/online_session";
import { renderEnglish } from "../../../web/ui/src/i18n";
import { lineEnglish } from "../../../web/ui/src/game/log";
import {
  REGIONS, SCORING_VALUES, countriesById, roundsIn, history, notableLines, regionCounts, revealed, sinceLastMove,
} from "../../../web/ui/src/play/summary";

const engine = await WasmEngine.load(pathToFileURL(process.argv[2]).href);
const s = new GameSession(engine);
let x = 99;
const rand = (n: number) => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return (x >>> 8) % n; };
startOnlineGame(s, 31337);
let reveals = 0;
// The page's "AR3/6": no Action Round the engine plays is past the count it shows.
let roundsOk = true, roundsSeen = 0;
for (let n = 0; n < 5000 && !engine.isTerminal(); n++) {
  const d = engine.display();
  if (d.current_phase_name === "ACTION_ROUND" && (d.phasing_player === "US" || d.phasing_player === "USSR")) {
    roundsSeen++;
    if (d.action_round < 1 || d.action_round > roundsIn(d, d.phasing_player)) roundsOk = false;
  }
  const legal: number[] = [];
  engine.mask(false).forEach((v, i) => { if (v) legal.push(i); });
  const before = redactState(s.state(), "US").card_locations;
  const why = s.applyFlat(legal[rand(legal.length)], false, 0, { source: "human", analysis: false });
  if (why) throw new Error(why);
  if (revealed(before, redactState(s.state(), "US").card_locations)) reveals++;
  // Random play ends most games early on DEFCON: take that back while another move exists.
  if (engine.isTerminal() && engine.display().turn < 7 && legal.length > 1) s.undo(false);
}
// The values the region page reads from the scoring cards' text are what the engine awards: on a
// board where the US alone holds Presence, then Domination, then Control of each region, the
// standing is worth its card's VP (Control of Europe wins instead).
const scoringValuesOk = (() => {
  if (SCORING_VALUES.size !== 6) return false;
  const board = (us: Set<number>) => {
    const countries = structuredClone(s.start!.countries);
    for (const c of Object.values(countries)) {
      const meta = MAP_METADATA.countries.find(m => m.id === c.id)!;
      c.us_influence = us.has(c.id) ? meta.stability : 0;
      c.ussr_influence = 0;
      c.controlled_by = us.has(c.id) ? "US" : "NONE";
    }
    return { countries, flags: [] };
  };
  for (const r of REGIONS) {
    const v = SCORING_VALUES.get(r.slot)!;
    const cs = MAP_METADATA.countries.filter(c => c.region === r.name);
    const bgs = cs.filter(c => c.battleground).map(c => c.id), other = cs.filter(c => !c.battleground).map(c => c.id);
    const cases: Array<[string, number[], number | "wins"]> = [
      ["PRESENCE", [other[0]], v.presence],
      ["DOMINATION", [bgs[0], other[0]], v.domination],
      ["CONTROL", [...bgs, other[0]], v.control],
    ];
    for (const [status, ids, want] of cases) {
      const got = engine.regionScores(board(new Set(ids))).regions.find(x => x.slot === r.slot)!;
      if (got.us.status !== status) return false;
      if (want === "wins" ? got.wins !== "US" : got.us.base_vp !== want) return false;
    }
  }
  return true;
})();
const full = s.state();
const shown = redactState(full, "US");
const h = history(engine, s.start!, s.steps, shown.action_logs || []);

const key = (m: Map<number, { us: { bg: number; total: number }; ussr: { bg: number; total: number } }>) =>
  JSON.stringify([...m.entries()].filter(([k]) => k < 6));
let counts = regionCounts(engine.regionScores(s.start!));
const influence = new Map([...countriesById(s.start!).values()].map(c => [c.id, [c.us_influence, c.ussr_influence]]));
let chainOk = true;
for (const e of h) {
  for (const r of e.upshot.regions) {
    const cur = counts.get(r.slot)!;
    if (JSON.stringify(cur) !== JSON.stringify(r.before)) chainOk = false;
    counts.set(r.slot, r.after);
  }
  for (const c of e.upshot.countries) {
    const v = influence.get(c.id)!;
    influence.set(c.id, [v[0] + c.us, v[1] + c.ussr]);
  }
}
const end = countriesById(full);

// Chaining per-player parts across every entry must also take start to end exactly.
let partCounts = regionCounts(engine.regionScores(s.start!));
const partInfluence = new Map([...countriesById(s.start!).values()].map(c => [c.id, [c.us_influence, c.ussr_influence]]));
let partsChainOk = true;
for (const e of h) {
  for (const p of e.parts) {
    for (const r of p.upshot.regions) {
      const cur = partCounts.get(r.slot)!;
      if (JSON.stringify(cur) !== JSON.stringify(r.before)) partsChainOk = false;
      partCounts.set(r.slot, r.after);
    }
    for (const c of p.upshot.countries) {
      const v = partInfluence.get(c.id)!;
      partInfluence.set(c.id, [v[0] + c.us, v[1] + c.ussr]);
    }
  }
}
const partsCountsEnd = key(partCounts) === key(regionCounts(engine.regionScores(full)));
const partsInfEnd = [...end.values()].every(c => JSON.stringify(partInfluence.get(c.id)) === JSON.stringify([c.us_influence, c.ussr_influence]));
const partsVpEnd = h.reduce((a, e) => a + e.parts.reduce((b, p) => b + p.upshot.vp, 0), 0) === full.victory_points;
const partsFactsExact = h.every(e =>
  e.parts.reduce((n, p) => n + p.facts.length, 0) + e.extraFacts.length === notableLines(e.entry).length
);

// ---- Scenario tests for per-player history splitting and turn notifications ----
const L = engine.layout;
const DT = L.decision_types;
const RES = L.resolutions;
const OP = L.op_modes;
const EEU = 29;
const OLYMPICS = 20;
const DESTAL = 33;
const CIA = 26;
const SADAT = 72;
const POLAND = 15, EAST_GERMANY = 14, YUGOSLAVIA = 18, HUNGARY = 17, ITALY = 10, EGYPT = 29;
const HAND_US = 2, HAND_USSR = 4, DISCARD = 6;

function makeActionRoundSession(turn: number, phasing: 1 | -1, usCards: number[], ussrCards: number[],
                                mutate?: (save: Record<string, unknown>) => void): GameSession {
  const sess = new GameSession(engine);
  startOnlineGame(sess, 7);
  while (engine.display().current_phase_name !== "ACTION_ROUND") {
    const legal: number[] = [];
    engine.mask(false).forEach((v, i) => { if (v) legal.push(i); });
    const why = sess.applyFlat(legal[0], false);
    if (why) throw new Error(why);
  }
  const save = JSON.parse(engine.saveJson()) as Record<string, unknown>;
  save.turn = turn;
  save.action_round = 1;
  save.phasing_player = phasing;
  const ctx = (save.ctx_stack as Array<Record<string, unknown>>)[0];
  ctx.decision_player = phasing;
  ctx.decision_type = DT.SELECT_CARD;
  ctx.resolving_card = 0;
  const locs = save.card_locations as number[];
  for (let cid = 1; cid <= 110; cid++) {
    if (locs[cid] === HAND_US || locs[cid] === 3 || locs[cid] === HAND_USSR || locs[cid] === 5) locs[cid] = DISCARD;
  }
  for (const cid of usCards) locs[cid] = HAND_US;
  for (const cid of ussrCards) locs[cid] = HAND_USSR;
  if (mutate) mutate(save);
  sess.loadPosition(JSON.stringify(save), "");
  for (const p of [1, -1]) engine.seat(p, engine.currentRules);
  return sess;
}

const applyMust = (sess: GameSession, dt: number, primary: number, flags = 0) => {
  const why = sess.apply({ decision_type: dt, primary_id: primary, secondary_id: 0, flags });
  if (why) throw new Error(`apply(${dt}, ${primary}, ${flags}): ${why}`);
};

// 1. User's scenario: US plays Olympic Games; then USSR plays East European Unrest (Late War, Turn 8)
//    letting US act first; US removes 2 USSR from Poland (and 2 other EE countries); USSR adds 1 back to Poland.
const eeuSess = makeActionRoundSession(8, 1, [OLYMPICS, 1, 2], [EEU, 3, 4], save => {
  const ussr = save.ussr_influence as number[];
  const us = save.us_influence as number[];
  ussr[POLAND] = 4; us[POLAND] = 0;
  ussr[EAST_GERMANY] = 3; us[EAST_GERMANY] = 0;
  ussr[YUGOSLAVIA] = 3; us[YUGOSLAVIA] = 0;
  ussr[HUNGARY] = 1; us[HUNGARY] = 0;
  us[ITALY] = 2; ussr[ITALY] = 0;
});
// US plays Olympic Games for Ops: Influence (Italy +2).
applyMust(eeuSess, DT.SELECT_CARD, OLYMPICS);
applyMust(eeuSess, DT.SELECT_PLAY_MODE, RES.OPS_INFLUENCE);
applyMust(eeuSess, DT.POINT_NODE, ITALY);
applyMust(eeuSess, DT.POINT_NODE, ITALY);
const noteAfterOlympics = nextTurnNote(engine, eeuSess.state(), "US", "USSR");

// USSR plays East European Unrest, US Event first, then Ops.
applyMust(eeuSess, DT.SELECT_CARD, EEU);
applyMust(eeuSess, DT.SELECT_PLAY_MODE, RES.EVENT);
const noteAfterEeuPlay = nextTurnNote(engine, eeuSess.state(), "USSR", "US");
const usSincePlay = sinceLastMove(
  history(engine, eeuSess.start!, eeuSess.steps, redactState(eeuSess.state(), "US").action_logs || []),
  redactState(eeuSess.state(), "US").action_logs || [],
  "US",
);

// US resolves East European Unrest: removes 2 USSR from Poland, East Germany, Yugoslavia.
applyMust(eeuSess, DT.POINT_NODE, POLAND);
applyMust(eeuSess, DT.POINT_NODE, EAST_GERMANY);
applyMust(eeuSess, DT.POINT_NODE, YUGOSLAVIA);
const noteAfterUsEeu = nextTurnNote(engine, eeuSess.state(), "US", "USSR");
const ussrLogsMid = redactState(eeuSess.state(), "USSR").action_logs || [];
const ussrSinceUsEeu = sinceLastMove(history(engine, eeuSess.start!, eeuSess.steps, ussrLogsMid), ussrLogsMid, "USSR");

// USSR spends 3 Ops: Influence -> Poland +1, Hungary +2.
applyMust(eeuSess, DT.SELECT_OP_MODE, OP.INFLUENCE);
applyMust(eeuSess, DT.POINT_NODE, POLAND);
applyMust(eeuSess, DT.POINT_NODE, HUNGARY);
applyMust(eeuSess, DT.POINT_NODE, HUNGARY);
const noteAfterUssrOps = nextTurnNote(engine, eeuSess.state(), "USSR", "US");
const ussrLogsDone = redactState(eeuSess.state(), "USSR").action_logs || [];
const eeuHistory = history(engine, eeuSess.start!, eeuSess.steps, ussrLogsDone);
const eeuEntry = eeuHistory[eeuHistory.length - 1];
const usLogsDone = redactState(eeuSess.state(), "US").action_logs || [];
const usSinceUssrOps = sinceLastMove(history(engine, eeuSess.start!, eeuSess.steps, usLogsDone), usLogsDone, "US");

const polandOf = (countries: Array<{ id: number; us: number; ussr: number }>) =>
  countries.find(c => c.id === POLAND)?.ussr ?? 0;

const eeuSplitOk =
  eeuEntry.parts.length === 2 &&
  eeuEntry.parts[0].player === "US" &&
  polandOf(eeuEntry.parts[0].upshot.countries) === -2 &&
  eeuEntry.parts[1].player === "USSR" &&
  polandOf(eeuEntry.parts[1].upshot.countries) === 1 &&
  polandOf(eeuEntry.upshot.countries) === -1;

const eeuSinceOk =
  usSincePlay.length === 1 &&
  renderEnglish(usSincePlay[0].entry.title).includes("East European Unrest") &&
  ussrSinceUsEeu.length === 1 &&
  ussrSinceUsEeu[0].parts.length === 1 &&
  ussrSinceUsEeu[0].parts[0].player === "US" &&
  polandOf(ussrSinceUsEeu[0].parts[0].upshot.countries) === -2 &&
  usSinceUssrOps.length === 1 &&
  usSinceUssrOps[0].sliced === true &&
  usSinceUssrOps[0].parts.length === 1 &&
  usSinceUssrOps[0].parts[0].player === "USSR" &&
  polandOf(usSinceUssrOps[0].parts[0].upshot.countries) === 1;

const eeuNotifyOk =
  noteAfterOlympics.includes("Olympic Games") &&
  noteAfterEeuPlay.includes("East European Unrest") &&
  noteAfterUsEeu === "US resolved East European Unrest (#29)" &&
  !noteAfterUsEeu.includes("Olympic Games") &&
  noteAfterUssrOps.includes("East European Unrest") &&
  noteAfterUssrOps.includes("Ops: Influence");

// 2. Automatic opponent Event first, then Ops: USSR plays Sadat Expels Soviets (#72) on Egypt (USSR 3),
//    Sadat automatically removes all 3 USSR & adds 1 US, then USSR places 1 USSR back in Egypt.
const sadatSess = makeActionRoundSession(5, -1, [1, 2], [SADAT, 3, 4], save => {
  const ussr = save.ussr_influence as number[];
  const us = save.us_influence as number[];
  ussr[EGYPT] = 3; us[EGYPT] = 0;
  // Ensure USSR has adjacent access to Egypt (Libya=30) so USSR can place back in Egypt.
  ussr[30] = 2;
});
applyMust(sadatSess, DT.SELECT_CARD, SADAT);
applyMust(sadatSess, DT.SELECT_PLAY_MODE, RES.EVENT);
applyMust(sadatSess, DT.SELECT_OP_MODE, OP.INFLUENCE);
applyMust(sadatSess, DT.POINT_NODE, EGYPT);
const sadatUsLogs = redactState(sadatSess.state(), "US").action_logs || [];
const sadatHist = history(engine, sadatSess.start!, sadatSess.steps, sadatUsLogs);
const sadatEntry = sadatHist[sadatHist.length - 1];
const sadatUsSince = sinceLastMove(sadatHist, sadatUsLogs, "US");
const egyptOf = (countries: Array<{ id: number; us: number; ussr: number }>) =>
  countries.find(c => c.id === EGYPT);
const sadatEgyptLines = sadatEntry.entry.lines.map(lineEnglish).filter(l => l.includes("Egypt Influence:"));
const sadatSplitOk =
  sadatEntry.parts.length === 2 &&
  sadatEntry.parts[0].player === "US" &&
  egyptOf(sadatEntry.parts[0].upshot.countries)?.ussr === -3 &&
  egyptOf(sadatEntry.parts[0].upshot.countries)?.us === 1 &&
  sadatEntry.parts[1].player === "USSR" &&
  egyptOf(sadatEntry.parts[1].upshot.countries)?.ussr === 1 &&
  sadatEgyptLines.length === 2 &&
  sadatUsSince.length === 1 &&
  sadatUsSince[0].parts.length === 2;

// 3. Headline with both players modifying Poland: US East European Unrest (#29) vs USSR De-Stalinization (#33).
const hlSess = new GameSession(engine);
startOnlineGame(hlSess, 7);
while (engine.display().current_phase_name === "SETUP") {
  const legal: number[] = [];
  engine.mask(false).forEach((v, i) => { if (v) legal.push(i); });
  const why = hlSess.applyFlat(legal[0], false);
  if (why) throw new Error(why);
}
const hlSave = JSON.parse(engine.saveJson()) as Record<string, unknown>;
const hlLocs = hlSave.card_locations as number[];
for (let cid = 1; cid <= 110; cid++) {
  if (hlLocs[cid] === HAND_US || hlLocs[cid] === 3 || hlLocs[cid] === HAND_USSR || hlLocs[cid] === 5) hlLocs[cid] = DISCARD;
}
hlLocs[EEU] = HAND_US; hlLocs[1] = HAND_US;
hlLocs[DESTAL] = HAND_USSR; hlLocs[3] = HAND_USSR;
(hlSave.ussr_influence as number[])[POLAND] = 4;
(hlSave.ussr_influence as number[])[EAST_GERMANY] = 3;
(hlSave.ussr_influence as number[])[YUGOSLAVIA] = 2;
hlSess.loadPosition(JSON.stringify(hlSave), "");
for (const p of [1, -1]) engine.seat(p, engine.currentRules);
// US commits EEU, USSR commits De-Stalinization; ties resolve US first.
applyMust(hlSess, DT.SELECT_CARD, EEU);
applyMust(hlSess, DT.SELECT_CARD, DESTAL);
applyMust(hlSess, DT.POINT_NODE, POLAND);
applyMust(hlSess, DT.POINT_NODE, EAST_GERMANY);
applyMust(hlSess, DT.POINT_NODE, YUGOSLAVIA);
const noteAfterHlUs = nextTurnNote(engine, hlSess.state(), "US", "USSR");
// USSR De-Stalinization: remove 1 from East Germany, stop removals, place 1 back in Poland.
applyMust(hlSess, DT.POINT_NODE, EAST_GERMANY);
applyMust(hlSess, DT.POINT_NODE, 255, 128);
applyMust(hlSess, DT.POINT_NODE, POLAND);
const hlHist = history(engine, hlSess.start!, hlSess.steps, redactState(hlSess.state(), "US").action_logs || []);
const hlEntry = hlHist.find(x => renderEnglish(x.entry.title).startsWith("Headlines: "))!;
const headlineSplitOk =
  noteAfterHlUs === "US resolved East European Unrest (#29)" &&
  !!hlEntry &&
  hlEntry.parts.length === 2 &&
  hlEntry.parts[0].player === "US" &&
  polandOf(hlEntry.parts[0].upshot.countries) === -1 &&
  hlEntry.parts[1].player === "USSR" &&
  polandOf(hlEntry.parts[1].upshot.countries) === 1 &&
  polandOf(hlEntry.upshot.countries) === 0;

// 4. Olympic Games boycott & CIA Created (resolving === 0 opponent Ops) notifications + log grouping.
const olySess = makeActionRoundSession(2, 1, [OLYMPICS, 1], [CIA, 3], save => {
  (save.us_influence as number[])[ITALY] = 2;
  (save.ussr_influence as number[])[ITALY] = 0;
  save.defcon = 4;
});
applyMust(olySess, DT.SELECT_CARD, OLYMPICS);
applyMust(olySess, DT.SELECT_PLAY_MODE, RES.EVENT);
applyMust(olySess, DT.CHOOSE_BRANCH, 1);   // USSR boycotts
const noteAfterBoycott = nextTurnNote(engine, olySess.state(), "USSR", "US");
// US spends 4 Ops in Italy.
applyMust(olySess, DT.SELECT_OP_MODE, OP.INFLUENCE);
for (let k = 0; k < 4; k++) applyMust(olySess, DT.POINT_NODE, ITALY);
// USSR plays CIA Created for US Event first, then Ops.
applyMust(olySess, DT.SELECT_CARD, CIA);
applyMust(olySess, DT.SELECT_PLAY_MODE, RES.EVENT);
applyMust(olySess, DT.SELECT_OP_MODE, OP.INFLUENCE);
applyMust(olySess, DT.POINT_NODE, ITALY);
const noteAfterCiaUs = nextTurnNote(engine, olySess.state(), "US", "USSR");
// USSR spends CIA Created's 1 Op in Poland.
applyMust(olySess, DT.SELECT_OP_MODE, OP.INFLUENCE);
applyMust(olySess, DT.POINT_NODE, POLAND);
const ciaHist = history(engine, olySess.start!, olySess.steps, redactState(olySess.state(), "US").action_logs || []);
const ciaEntry = ciaHist[ciaHist.length - 1];
const boycottAndCiaOk =
  noteAfterBoycott === "USSR boycotts the Olympic Games (Olympic Games)" &&
  noteAfterCiaUs === "US resolved CIA Created (#26) — Ops: Influence" &&
  renderEnglish(ciaEntry.entry.title) === "USSR plays CIA Created (#26) — US Event first, then Ops: Influence" &&
  ciaEntry.parts.length === 2 &&
  ciaEntry.parts[0].player === "US" &&
  ciaEntry.parts[1].player === "USSR";

const checks = {
  entries: h.length > 20,
  regions_told: h.some(e => e.upshot.regions.length > 0),
  setup_told: h.some(e => e.entry.phase === "SETUP" && e.upshot.regions.some(r => r.name === "Europe")),
  chain: chainOk,
  counts_end: key(counts) === key(regionCounts(engine.regionScores(full))),
  influence_end: [...end.values()].every(c => JSON.stringify(influence.get(c.id)) === JSON.stringify([c.us_influence, c.ussr_influence])),
  vp_end: h.reduce((a, e) => a + e.upshot.vp, 0) === full.victory_points,
  parts_chain: partsChainOk,
  parts_counts_end: partsCountsEnd,
  parts_influence_end: partsInfEnd,
  parts_vp_end: partsVpEnd,
  parts_facts_exact: partsFactsExact,
  eeu_split: eeuSplitOk,
  eeu_since_last_move: eeuSinceOk,
  eeu_notify: eeuNotifyOk,
  sadat_auto_event_split: sadatSplitOk,
  headline_split: headlineSplitOk,
  boycott_and_cia: boycottAndCiaOk,
  reveals: reveals > 0,
  scoring_values: scoringValuesOk,
  rounds: roundsOk && roundsSeen > 0,
  // Every die of a play is shown without opening it, and only lines a play's upshot does not tell.
  facts_dice: h.every(e => e.entry.lines.filter(l => l.mark === "🎲").length === notableLines(e.entry).filter(l => l.mark === "🎲").length),
  facts_told: h.some(e => notableLines(e.entry).length > 0),
  facts_no_influence: h.every(e => notableLines(e.entry).every(l => !l.msg.key.startsWith("log:change."))),
};
console.log(JSON.stringify({
  checks, entries: h.length, turn: full.turn, reveals,
  notes: { noteAfterOlympics, noteAfterEeuPlay, noteAfterUsEeu, noteAfterUssrOps, noteAfterHlUs, noteAfterBoycott, noteAfterCiaUs },
}));

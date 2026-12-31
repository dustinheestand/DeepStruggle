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
import { cardsIn, lineEnglish } from "../../../web/ui/src/game/log";
import {
  NORAD_CARD_ID, REGIONS, SCORING_VALUES, countriesById, roundsIn, history, notableLines, outcomeForSteps, regionCounts,
  revealed, sinceLastMove,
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

// 5. Outcome modal summaries (`outcomeForSteps`): single-step die roll, sliced realignment,
//    turn-end crossing DEFCON recovery, multi-player slicing, and simultaneous headline reveal.
const SOC_GOV = 7;
const IRAN = 25, LIBYA = 30;
const coupSess = makeActionRoundSession(1, -1, [1, 2], [SOC_GOV, 3, 4], save => {
  (save.us_influence as number[])[IRAN] = 2;
  (save.ussr_influence as number[])[IRAN] = 0;
  save.defcon = 5;
});
applyMust(coupSess, DT.SELECT_CARD, SOC_GOV);
applyMust(coupSess, DT.SELECT_PLAY_MODE, RES.OPS_COUP);
const coupRefused = coupSess.apply({ decision_type: DT.POINT_NODE, primary_id: IRAN, secondary_id: 0, flags: 0 }, 4);
if (coupRefused) throw new Error(coupRefused);
const coupStep = coupSess.steps.length;
const coupOut = outcomeForSteps(
  engine, coupSess.start!, coupSess.steps, redactState(coupSess.state(), "USSR").action_logs || [], coupStep, coupStep,
);
const coupIran = coupOut[0]?.upshot.countries.find(c => c.id === IRAN);
const outcomeCoupOk =
  coupOut.length === 1 &&
  coupOut[0].rolls.length === 1 &&
  coupOut[0].rolls[0].type === "COUP" &&
  coupOut[0].rolls[0].success === true &&
  coupIran?.us === -2 && coupIran?.ussr === 1 &&
  coupOut[0].upshot.regions.some(r => r.name === "Middle East") &&
  JSON.stringify(coupOut[0].upshot.defcon) === "[5,4]" &&
  coupOut[0].parts.every(p => p.facts.every(l => l.mark !== "🎲"));

// Multi-step realignment: 2nd roll slice shows only the 2nd country's roll & upshot.
const realignSess = makeActionRoundSession(2, 1, [SOC_GOV, 1, 2], [3, 4], save => {
  (save.ussr_influence as number[])[EGYPT] = 3;
  (save.us_influence as number[])[EGYPT] = 1;
  (save.ussr_influence as number[])[LIBYA] = 3;
  (save.us_influence as number[])[LIBYA] = 1;
  save.defcon = 5;
});
applyMust(realignSess, DT.SELECT_CARD, SOC_GOV);
applyMust(realignSess, DT.SELECT_PLAY_MODE, RES.OPS_REALIGN);
applyMust(realignSess, DT.POINT_NODE, EGYPT);
const stepEgypt = realignSess.steps.length;
applyMust(realignSess, DT.POINT_NODE, LIBYA);
const stepLibya = realignSess.steps.length;
const realignLogs = redactState(realignSess.state(), "US").action_logs || [];
const libyaOnly = outcomeForSteps(engine, realignSess.start!, realignSess.steps, realignLogs, stepLibya, stepLibya);
const bothRealign = outcomeForSteps(engine, realignSess.start!, realignSess.steps, realignLogs, stepEgypt, stepLibya);
const outcomeRealignSliceOk =
  libyaOnly.length === 1 &&
  libyaOnly[0].rolls.length === 1 &&
  libyaOnly[0].rolls[0].country_id === LIBYA &&
  libyaOnly[0].upshot.countries.every(c => c.id === LIBYA) &&
  bothRealign.length === 1 &&
  bothRealign[0].rolls.length === 2;

// Battleground coup on Turn 1 AR6 crossing into Turn End: recovers DEFCON 5->4 on play and 4->5 on Turn End.
const RED_SCARE = 31;
const turnEndCoupSess = makeActionRoundSession(1, 1, [RED_SCARE, 4], [8, 9], save => {
  save.action_round = 6;
  save.defcon = 5;
  (save.ussr_influence as number[])[IRAN] = 2;
  (save.us_influence as number[])[IRAN] = 0;
});
applyMust(turnEndCoupSess, DT.SELECT_CARD, RED_SCARE);
applyMust(turnEndCoupSess, DT.SELECT_PLAY_MODE, RES.OPS_COUP);
const teRefused = turnEndCoupSess.apply({ decision_type: DT.POINT_NODE, primary_id: IRAN, secondary_id: 0, flags: 0 }, 4);
if (teRefused) throw new Error(teRefused);
const teStep = turnEndCoupSess.steps.length;
const teOut = outcomeForSteps(
  engine, turnEndCoupSess.start!, turnEndCoupSess.steps, redactState(turnEndCoupSess.state(), "US").action_logs || [], teStep, teStep,
);
const outcomeTurnEndCrossOk =
  teOut.length === 2 &&
  teOut[0].entry.phase === "ACTION_ROUND" &&
  teOut[0].rolls.length === 1 &&
  JSON.stringify(teOut[0].upshot.defcon) === "[5,4]" &&
  teOut[1].entry.phase === "TURN_END" &&
  JSON.stringify(teOut[1].upshot.defcon) === "[4,5]";

// Multi-player play slicing (EEU) & automatic opponent event (Sadat) & Headline reveal.
const eeuUsPartOut = outcomeForSteps(engine, eeuSess.start!, eeuSess.steps, ussrLogsDone, 7, 9);
const eeuUssrOpsOut = outcomeForSteps(engine, eeuSess.start!, eeuSess.steps, usLogsDone, 10, 13);
const sadatOut = outcomeForSteps(engine, sadatSess.start!, sadatSess.steps, sadatUsLogs, 1, sadatSess.steps.length);
const hlRevealOut = outcomeForSteps(engine, hlSess.start!, hlSess.steps, redactState(hlSess.state(), "US").action_logs || [], 1, 2);
const outcomeMultiAndHlOk =
  eeuUsPartOut.length === 1 && eeuUsPartOut[0].parts.length === 1 &&
  eeuUsPartOut[0].parts[0].player === "US" && polandOf(eeuUsPartOut[0].parts[0].upshot.countries) === -2 &&
  eeuUssrOpsOut.length === 1 && eeuUssrOpsOut[0].parts.length === 1 &&
  eeuUssrOpsOut[0].parts[0].player === "USSR" && polandOf(eeuUssrOpsOut[0].parts[0].upshot.countries) === 1 &&
  sadatOut.length === 1 && sadatOut[0].parts.length === 2 &&
  egyptOf(sadatOut[0].parts[0].upshot.countries)?.ussr === -3 &&
  egyptOf(sadatOut[0].parts[1].upshot.countries)?.ussr === 1 &&
  hlRevealOut.length === 1 &&
  renderEnglish(hlRevealOut[0].entry.title).startsWith("Headlines: ") &&
  hlRevealOut[0].parts.some(p => p.notes.some(l => l.msg.key === "log:headline.order"));

// On a Turn End deal that exhausts the deck, collapsed History (`notableLines`) and Turn End
// outcome facts must name every card newly known in both hands (both held cards and cards drawn
// before exhaustion), and must not leak private post-reshuffle or new-era draws as `toHand`.
const turnEndKnownOk = (() => {
  const DRAW_DECK = 1;
  // Turn 2 AR6: US holds 2 cards (plays 1, holds 1); USSR holds 2 unknown cards; 6 cards in DRAW_DECK
  // (3 dealt to USSR, 3 to US -> exhausts deck -> reshuffles discard -> finishes deal).
  const exhaustSess = makeActionRoundSession(2, 1, [RED_SCARE, 4], [8, 9], save => {
    save.action_round = 6;
    (save.us_influence as number[])[ITALY] = 2;
    (save.ussr_influence as number[])[ITALY] = 0;
    const locs = save.card_locations as number[];
    let kept = 0;
    for (let cid = 1; cid <= 110; cid++) {
      if (locs[cid] === DRAW_DECK) {
        if (kept < 6) kept++;
        else locs[cid] = DISCARD;
      }
    }
  });
  applyMust(exhaustSess, DT.SELECT_CARD, RED_SCARE);
  applyMust(exhaustSess, DT.SELECT_PLAY_MODE, RES.OPS_INFLUENCE);
  applyMust(exhaustSess, DT.POINT_NODE, ITALY);
  applyMust(exhaustSess, DT.POINT_NODE, ITALY);
  applyMust(exhaustSess, DT.POINT_NODE, ITALY);
  applyMust(exhaustSess, DT.POINT_NODE, ITALY);
  const exhaustShown = redactState(exhaustSess.state(), "US");
  const exhaustHist = history(engine, exhaustSess.start!, exhaustSess.steps, exhaustShown.action_logs || []);
  const exhaustTe = exhaustHist.find(e => e.entry.phase === "TURN_END");
  if (!exhaustTe) return false;
  const knownUssr = new Set(exhaustShown.hands.USSR);
  if (knownUssr.size !== 5) return false; // 2 held + 3 drawn before exhaustion
  const facts = notableLines(exhaustTe.entry);
  if (facts.some(l => l.msg.key === "log:card.toHand")) return false;
  if (!facts.some(l => l.msg.key === "log:card.drawsKnown")) return false;
  const shownIds = new Set(facts.flatMap(l => cardsIn(l.msg).map(c => c.card)));
  for (const id of knownUssr) if (!shownIds.has(id)) return false;
  const exhaustOut = outcomeForSteps(
    engine, exhaustSess.start!, exhaustSess.steps, exhaustShown.action_logs || [], exhaustTe.step, exhaustTe.step,
  ).find(o => o.entry.phase === "TURN_END");
  if (!exhaustOut) return false;
  const outIds = new Set(exhaustOut.extraFacts.flatMap(l => cardsIn(l.msg).map(c => c.card)));
  for (const id of knownUssr) if (!outIds.has(id)) return false;

  // Turn 3 AR6 -> Turn 4 (Mid War added from UNAVAILABLE, no exhaustion): no `toHand` noise in collapsed History.
  const midWarSess = makeActionRoundSession(3, 1, [RED_SCARE, 4], [8, 9], save => {
    save.action_round = 6;
    (save.us_influence as number[])[ITALY] = 2;
    (save.ussr_influence as number[])[ITALY] = 0;
  });
  applyMust(midWarSess, DT.SELECT_CARD, RED_SCARE);
  applyMust(midWarSess, DT.SELECT_PLAY_MODE, RES.OPS_INFLUENCE);
  applyMust(midWarSess, DT.POINT_NODE, ITALY);
  applyMust(midWarSess, DT.POINT_NODE, ITALY);
  applyMust(midWarSess, DT.POINT_NODE, ITALY);
  applyMust(midWarSess, DT.POINT_NODE, ITALY);
  const midShown = redactState(midWarSess.state(), "US");
  const midHist = history(engine, midWarSess.start!, midWarSess.steps, midShown.action_logs || []);
  const midTe = midHist.find(e => e.entry.phase === "TURN_END");
  if (!midTe || notableLines(midTe.entry).length !== 0) return false;
  return true;
})();

// 6. NORAD triggered by same-player Ops Coup, same-player own Event (Duck and Cover), and
//    opponent Ops Coup: History, Since your last move, sliced outcome modals, expanded log lines,
//    and turn notifications all separate and label NORAD clearly.
const US_JAPAN = 27, DUCK_AND_COVER = 4;
const CANADA = 0, MEXICO = 64, PAKISTAN = 32;
const NORAD_BIT = 2 ** 33;

const noradSamePlayerCoupOk = (() => {
  const sess = makeActionRoundSession(10, 1, [US_JAPAN, 1, 2], [3, 4], save => {
    save.defcon = 3;
    save.persistent_effects = Number(BigInt(save.persistent_effects as number) | BigInt(NORAD_BIT));
    const us = save.us_influence as number[];
    const ussr = save.ussr_influence as number[];
    us[CANADA] = 4; ussr[CANADA] = 0;
    us[MEXICO] = 0; ussr[MEXICO] = 1;
    us[PAKISTAN] = 1; ussr[PAKISTAN] = 0;
  });
  applyMust(sess, DT.SELECT_CARD, US_JAPAN);
  applyMust(sess, DT.SELECT_PLAY_MODE, RES.OPS_COUP);
  const coupErr = sess.apply({ decision_type: DT.POINT_NODE, primary_id: MEXICO, secondary_id: 0, flags: 0 }, 2);
  if (coupErr) throw new Error(coupErr);
  const coupStep = sess.steps.length;
  // Engine paused on NORAD for US.
  if (sess.state().decision_context.resolving_card !== NORAD_CARD_ID) return false;
  applyMust(sess, DT.POINT_NODE, PAKISTAN);
  const noradStep = sess.steps.length;
  const note = nextTurnNote(engine, sess.state(), "US", "USSR");
  const ussrLogs = redactState(sess.state(), "USSR").action_logs || [];
  const hist = history(engine, sess.start!, sess.steps, ussrLogs);
  const entry = hist[hist.length - 1];
  const since = sinceLastMove(hist, ussrLogs, "USSR");
  // Sliced outcome covering [coupStep, noradStep] (as when live modal extends from coup into NORAD).
  const slicedOut = outcomeForSteps(engine, sess.start!, sess.steps, ussrLogs, coupStep, noradStep);
  // Single-step outcome covering only [noradStep].
  const noradOnlyOut = outcomeForSteps(engine, sess.start!, sess.steps, ussrLogs, noradStep, noradStep);

  const p0 = entry.parts[0], p1 = entry.parts[1];
  return (
    entry.parts.length === 2 &&
    p0.player === "US" &&
    renderEnglish(p0.label!) === "Ops: Coup" &&
    !p0.resolving &&
    p0.upshot.countries.some(c => c.id === MEXICO && c.us > 0) &&
    !p0.upshot.countries.some(c => c.id === PAKISTAN) &&
    JSON.stringify(p0.upshot.defcon) === "[3,2]" &&
    p0.facts.some(l => l.mark === "🎲") &&
    p1.player === "US" &&
    p1.resolving === NORAD_CARD_ID &&
    renderEnglish(p1.label!) === "NORAD" &&
    p1.upshot.countries.length === 1 &&
    p1.upshot.countries[0].id === PAKISTAN &&
    p1.upshot.countries[0].us === 1 &&
    since.length === 1 &&
    since[0].parts.length === 2 &&
    since[0].parts[1].resolving === NORAD_CARD_ID &&
    slicedOut.length === 1 &&
    slicedOut[0].parts.length === 2 &&
    renderEnglish(slicedOut[0].parts[0].label!) === "Ops: Coup" &&
    slicedOut[0].parts[0].rolls.length === 1 &&
    slicedOut[0].parts[1].resolving === NORAD_CARD_ID &&
    renderEnglish(slicedOut[0].parts[1].label!) === "NORAD" &&
    slicedOut[0].parts[1].upshot.countries.some(c => c.id === PAKISTAN && c.us === 1) &&
    noradOnlyOut.length === 1 &&
    noradOnlyOut[0].parts.length === 1 &&
    noradOnlyOut[0].parts[0].resolving === NORAD_CARD_ID &&
    renderEnglish(noradOnlyOut[0].parts[0].label!) === "NORAD" &&
    entry.entry.lines.map(lineEnglish).some(l => l.includes("NORAD (#106) — US")) &&
    note.includes("+ NORAD")
  );
})();

const noradSamePlayerOwnEventOk = (() => {
  const sess = makeActionRoundSession(10, 1, [DUCK_AND_COVER, 1, 2], [3, 8], save => {
    save.defcon = 3;
    save.persistent_effects = Number(BigInt(save.persistent_effects as number) | BigInt(NORAD_BIT));
    const us = save.us_influence as number[];
    const ussr = save.ussr_influence as number[];
    us[CANADA] = 4; ussr[CANADA] = 0;
    us[PAKISTAN] = 1; ussr[PAKISTAN] = 0;
  });
  applyMust(sess, DT.SELECT_CARD, DUCK_AND_COVER);
  applyMust(sess, DT.SELECT_PLAY_MODE, RES.EVENT);
  if (sess.state().decision_context.resolving_card !== NORAD_CARD_ID) return false;
  applyMust(sess, DT.POINT_NODE, PAKISTAN);
  const ussrLogs = redactState(sess.state(), "USSR").action_logs || [];
  const hist = history(engine, sess.start!, sess.steps, ussrLogs);
  const entry = hist[hist.length - 1];
  return (
    entry.parts.length === 2 &&
    entry.parts[0].player === "US" &&
    renderEnglish(entry.parts[0].label!) === "Duck and Cover" &&
    entry.parts[0].upshot.vp === 3 &&
    JSON.stringify(entry.parts[0].upshot.defcon) === "[3,2]" &&
    entry.parts[1].player === "US" &&
    entry.parts[1].resolving === NORAD_CARD_ID &&
    renderEnglish(entry.parts[1].label!) === "NORAD" &&
    entry.parts[1].upshot.countries.some(c => c.id === PAKISTAN && c.us === 1) &&
    entry.entry.lines.map(lineEnglish).some(l => l.includes("NORAD (#106) — US"))
  );
})();

const noradOpponentCoupOk = (() => {
  const sess = makeActionRoundSession(10, -1, [1, 2], [RED_SCARE, 3, 4], save => {
    save.defcon = 3;
    save.persistent_effects = Number(BigInt(save.persistent_effects as number) | BigInt(NORAD_BIT));
    const us = save.us_influence as number[];
    const ussr = save.ussr_influence as number[];
    us[CANADA] = 4; ussr[CANADA] = 0;
    us[IRAN] = 2; ussr[IRAN] = 0;
    us[PAKISTAN] = 1; ussr[PAKISTAN] = 0;
  });
  applyMust(sess, DT.SELECT_CARD, RED_SCARE);
  applyMust(sess, DT.SELECT_PLAY_MODE, RES.OPS_COUP);
  const coupErr = sess.apply({ decision_type: DT.POINT_NODE, primary_id: IRAN, secondary_id: 0, flags: 0 }, 4);
  if (coupErr) throw new Error(coupErr);
  if (sess.state().decision_context.resolving_card !== NORAD_CARD_ID) return false;
  applyMust(sess, DT.POINT_NODE, PAKISTAN);
  const note = nextTurnNote(engine, sess.state(), "US", "USSR");
  const ussrLogs = redactState(sess.state(), "USSR").action_logs || [];
  const hist = history(engine, sess.start!, sess.steps, ussrLogs);
  const entry = hist[hist.length - 1];
  return (
    entry.parts.length === 2 &&
    entry.parts[0].player === "USSR" &&
    entry.parts[1].player === "US" &&
    entry.parts[1].resolving === NORAD_CARD_ID &&
    renderEnglish(entry.parts[1].label!) === "NORAD" &&
    entry.parts[1].upshot.countries.some(c => c.id === PAKISTAN && c.us === 1) &&
    note === "US resolved NORAD (#106)"
  );
})();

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
  outcome_coup: outcomeCoupOk,
  outcome_realign_slice: outcomeRealignSliceOk,
  outcome_turn_end_cross: outcomeTurnEndCrossOk,
  outcome_multi_and_hl: outcomeMultiAndHlOk,
  turn_end_known_draws: turnEndKnownOk,
  norad_same_player_coup: noradSamePlayerCoupOk,
  norad_same_player_own_event: noradSamePlayerOwnEventOk,
  norad_opponent_coup: noradOpponentCoupOk,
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

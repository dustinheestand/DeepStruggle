/**
 * What the phone page (play.html) summarises, apart from how it draws it, so it runs under node
 * (tests/web/js/play_summary.ts).
 *
 * - A region in short: each side's battlegrounds and total countries controlled, as the engine's
 *   scoring counts them (WasmEngine.regionScores), written "bg-total" -- "2-5".
 * - A play's upshot: the regions whose counts it changed ("Asia 2-5/2-5 → 3-6/2-5"), the countries
 *   whose Influence it changed, VP and DEFCON. Read from the board before and after the play, all
 *   of it public; the play's words come from the log as the player's view may read it
 *   (game/view.ts redactLogs), grouped into plays (game/log_view.ts groupLog).
 * - Where each region's scoring card is, as the player may know it.
 */
import { ActionLogItem, GameState, RecentRoll, RegionScores } from "../types";
import { WasmEngine } from "../engine/wasm_engine";
import { ReplayStep } from "../replay_controls";
import { LogEntry, groupLog } from "../game/log_view";
import { LogLine, cardArg, cardsIn, numParam, param, sideArg } from "../game/log";
import { rollWhen } from "../game/rolls";
import { Message, message, renderEnglish } from "../i18n";
import { CARDS_METADATA, MAP_METADATA } from "../metadata";
import { NORAD_CARD_ID } from "../game/norad";
import {
  ARAB_ISRAELI_WAR_ID, FLOWER_POWER_ID, U2_INCIDENT_ID, UN_INTERVENTION_ID, WE_WILL_BURY_YOU_ID,
  YURI_AND_SAMANTHA_ID, isWarCard,
} from "../game/warnings";
import { SpaceBoxMetadata } from "../tracks_view";

export type Side = "US" | "USSR";
export { NORAD_CARD_ID };

/** The six regions in scoring-slot order (Region: Europe 0 .. South America 5); 6 is Southeast Asia. */
export const REGIONS: ReadonlyArray<{ slot: number; name: string }> = [
  { slot: 0, name: "Europe" }, { slot: 1, name: "Asia" }, { slot: 2, name: "Middle East" },
  { slot: 3, name: "Africa" }, { slot: 4, name: "Central America" }, { slot: 5, name: "South America" },
];
export const SE_ASIA = { slot: 6, name: "Southeast Asia" };

export interface Count {
  bg: number;
  total: number;
}

export interface RegionCount {
  us: Count;
  ussr: Count;
}

/** "bg-total" for each side of each scoring slot. */
export function regionCounts(scores: RegionScores): Map<number, RegionCount> {
  const m = new Map<number, RegionCount>();
  for (const r of scores.regions) {
    m.set(r.slot, {
      us: { bg: r.us.battlegrounds, total: r.us.countries },
      ussr: { bg: r.ussr.battlegrounds, total: r.ussr.countries },
    });
  }
  return m;
}

export function countText(c: Count): string {
  return `${c.bg}-${c.total}`;
}

const sameCount = (a: Count, b: Count) => a.bg === b.bg && a.total === b.total;

export interface CountryChange {
  id: number;
  name: string;
  us: number;
  ussr: number;
}

export interface Upshot {
  regions: Array<{ slot: number; name: string; before: RegionCount; after: RegionCount }>;
  countries: CountryChange[];
  /** Toward the US, as victory_points. */
  vp: number;
  /** DEFCON before and after, when it changed and the play did not carry into the turn's end. */
  defcon: [number, number] | null;
}

/** A display state's countries by id (the state keys them by name). */
export function countriesById(s: GameState): Map<number, GameState["countries"][string]> {
  return new Map(Object.values(s.countries || {}).map(c => [c.id, c]));
}

/** What the board shows changed between `before` and `after`. */
export function upshot(engine: WasmEngine, before: GameState, after: GameState, vp: number, withDefcon: boolean): Upshot {
  const a = regionCounts(engine.regionScores(before));
  const b = regionCounts(engine.regionScores(after));
  const regions: Upshot["regions"] = [];
  for (const r of REGIONS) {
    const x = a.get(r.slot), y = b.get(r.slot);
    if (x && y && (!sameCount(x.us, y.us) || !sameCount(x.ussr, y.ussr))) regions.push({ ...r, before: x, after: y });
  }
  const countries: CountryChange[] = [];
  // Keyed by name in the display state: matched by id.
  const was = countriesById(before);
  for (const c of Object.values(after.countries || {})) {
    const p = was.get(c.id);
    const us = c.us_influence - (p?.us_influence ?? 0);
    const ussr = c.ussr_influence - (p?.ussr_influence ?? 0);
    if (us || ussr) countries.push({ id: c.id, name: c.name, us, ussr });
  }
  const defcon: [number, number] | null = withDefcon && before.defcon !== after.defcon ? [before.defcon, after.defcon] : null;
  return { regions, countries, vp, defcon };
}

export function isEmptyUpshot(u: Upshot): boolean {
  return u.regions.length === 0 && u.countries.length === 0 && u.vp === 0 && u.defcon === null;
}

/** One player's contiguous actions within a play or Headline. */
export interface HistoryPart {
  /** Who took these actions: "US", "USSR", or "SYSTEM" (an automatic headline reveal / turn end). */
  player: string;
  /** What this player did inside the play (e.g. an Event card name or "Ops: Influence"). */
  label?: Message;
  /** Card id of the Event resolved in this part (e.g. NORAD = 106), if any. */
  resolving?: number;
  /** Attributed nonlocal VP riders that fired during this part (Flower Power, Yuri, We Will Bury You, U-2). */
  riders?: Message[];
  upshot: Upshot;
  /** Notable lines (dice, random discards, Missile Envy exchange, card choices/moves) from these steps. */
  facts: LogLine[];
  /** Fallback lines shown only when both `upshot` and `facts` are empty (e.g. Chernobyl's region,
   *  an effect-only automatic opponent Event, or cancelling headline Event tracks). */
  notes: LogLine[];
  /** First and last 1-based step index covered by this part (0 for step-0 system lines). */
  firstStep: number;
  lastStep: number;
}

export interface HistoryEntry {
  entry: LogEntry;
  upshot: Upshot;
  /**
   * The play split by acting player (and by Event inside a Headline), in chronological order.
   * Each part's upshot chains from the previous part's end state to its own, so opposite-side
   * actions in one Action Round or Headline (e.g. US removes 2 from Poland, then USSR adds 1)
   * stay separate instead of cancelling into a single net change.
   */
  parts: HistoryPart[];
  /** Notable lines for the entry that spanned multiple steps and could not be matched to one part. */
  extraFacts: LogLine[];
  /** The last step the entry covers (1-based, as ActionLogItem.step_index). */
  step: number;
  /** True when `sinceLastMove` trimmed a multi-part play down to only the parts after the viewer's last click. */
  sliced?: boolean;
}

/** Lines shown in `HistoryPart.notes` when a part has neither an upshot nor notable facts. */
const PART_NOTE_KEYS = new Set(["log:action.branch", "log:change.inEffect", "log:change.noLongerInEffect"]);

function isPartNote(l: LogLine): boolean {
  return PART_NOTE_KEYS.has(l.msg.key) || l.msg.key.startsWith("log:eventTrack.");
}

function otherSide(p: string): string {
  return p === "US" ? "USSR" : p === "USSR" ? "US" : p;
}

function partLabel(engine: WasmEngine, e: LogEntry, anchor: ActionLogItem | undefined,
                   actor: string, items: ActionLogItem[], autoEventCard: number,
                   multiPart: boolean): Message | undefined {
  if (actor !== "US" && actor !== "USSR") return undefined;
  let resolving = 0;
  let resolvingName = "";
  for (const it of items) {
    if ((it.resolving ?? 0) > 0 && it.resolving_name) {
      resolving = it.resolving!;
      resolvingName = it.resolving_name;
      break;
    }
  }
  if (!resolving && autoEventCard > 0) {
    resolving = autoEventCard;
    resolvingName = engine.cardName(autoEventCard);
  }
  let opMode: Message | undefined;
  let playedOwnEvent = false;
  for (const it of items) {
    if (it.kind !== "mode" || !it.mode) continue;
    if (it.mode.key === "log:mode.ops" || it.mode.key === "log:mode.space") opMode = it.mode;
    else if (it.mode.key === "log:mode.opsThenEvent") opMode = message("log:mode.ops", { ops: param(it.mode, "ops") ?? "" });
    else if (it.mode.key === "log:mode.event") playedOwnEvent = true;
  }
  if (resolving) return message("log:verbatim", { text: cardArg(resolving, resolvingName) });
  const playedCard = e.phase === "ACTION_ROUND" ? (anchor?.cards?.[0] ?? 0) : 0;
  if (!opMode && multiPart) {
    if (playedOwnEvent && playedCard > 0) {
      return message("log:verbatim", { text: cardArg(playedCard, engine.cardName(playedCard)) });
    }
    if (items.some(it => it.text.key === "log:action.coup")) {
      opMode = message("log:mode.ops", { ops: message("log:ops.COUP") });
    } else if (items.some(it => it.text.key === "log:action.realign")) {
      opMode = message("log:mode.ops", { ops: message("log:ops.REALIGN") });
    } else if (items.some(it => it.text.key === "log:action.influence")) {
      opMode = message("log:mode.ops", { ops: message("log:ops.INFLUENCE") });
    }
  }
  if (opMode) {
    if (actor !== e.player && playedCard > 0) {
      return message("log:entry.withModes", {
        title: message("log:verbatim", { text: cardArg(playedCard, engine.cardName(playedCard)) }),
        modes: opMode,
      });
    }
    return opMode;
  }
  if (actor !== e.player && playedCard > 0) {
    return message("log:verbatim", { text: cardArg(playedCard, engine.cardName(playedCard)) });
  }
  return undefined;
}

/**
 * Whether an item starts a new `RawRun` inside a play or Headline. Splits whenever the acting
 * player changes OR the resolving Event changes (e.g. US conducts an Ops coup and then resolves
 * NORAD, or resolves an own Event like Duck and Cover and then NORAD, or resolves an Event and
 * then spends Ops), while keeping an Action Round card's `play`/`mode` prelude attached to its
 * own card's Event (`resolving === playedCard`).
 */
function startsNewRun(
  cur: RawRun | undefined,
  actor: string,
  resolving: number,
  phase: string,
  playedCard: number,
): boolean {
  if (!cur || cur.actor !== actor) return true;
  if (resolving === cur.resolving) return false;
  if (
    phase === "ACTION_ROUND" &&
    cur.resolving === 0 &&
    resolving === playedCard &&
    cur.items.every(it => it.kind === "play" || it.kind === "mode")
  ) {
    return false;
  }
  return true;
}

function notableLinesWithSteps(e: LogEntry): Array<{ line: LogLine; step: number | null }> {
  const own = new Set(cardsIn(e.title).map(c => c.card));
  const out: Array<{ line: LogLine; step: number | null }> = [];
  e.lines.forEach((l, i) => {
    const k = l.msg.key;
    const keep = l.mark === "🎲" || l.mark === "✂" || l.mark === "⇄"
      || (l.mark === "▸" && k.startsWith("log:choice."))
      || (k.startsWith("log:card.") && !QUIET_CARD_LINES.has(k) && !cardsIn(l.msg).some(c => own.has(c.card)));
    if (keep) out.push({ line: l, step: e.steps[i] ?? null });
  });
  return out;
}

interface RawRun {
  actor: string;
  resolving: number;
  autoEventCard: number;
  items: ActionLogItem[];
  steps: Set<number>;
  firstStep: number;
  lastStep: number;
  before: GameState;
  after: GameState;
}

/**
 * Attributed nonlocal VP riders that fired during `run` (Flower Power, Yuri and Samantha,
 * "We Will Bury You", U-2 Incident), so History and outcome modals explain silent VP shifts.
 */
function partRiders(
  engine: WasmEngine,
  e: LogEntry,
  playedCard: number,
  run: RawRun,
  stateAfter: (n: number) => GameState,
): Message[] {
  const riders: Message[] = [];
  const seen = new Set<string>();
  const pushRider = (key: string, cardId: number, vp: number) => {
    if (seen.has(key)) return;
    seen.add(key);
    riders.push(message("log:rider.vp", {
      card: cardArg(cardId, engine.cardName(cardId)),
      side: sideArg("USSR"),
      vp,
    }));
  };
  const beforeFlags = run.before.flags || [];
  const afterFlags = run.after.flags || [];
  const runVp = run.items.reduce((sum, it) => sum + (it.vp_delta ?? 0), 0);

  // 1. "We Will Bury You" pending cleared and awarded USSR +3 VP.
  if (
    beforeFlags.includes("WE_WILL_BURY_YOU_PENDING") &&
    !afterFlags.includes("WE_WILL_BURY_YOU_PENDING") &&
    runVp <= -3 &&
    !(playedCard === UN_INTERVENTION_ID && run.items.some(it => it.kind === "mode" && it.mode?.key === "log:mode.event"))
  ) {
    pushRider("wwby", WE_WILL_BURY_YOU_ID, 3);
  }

  // 2. Flower Power (+2 VP USSR) when US plays a War card (for Ops or Event, not Space, not blocked AIW).
  if (
    beforeFlags.includes("FLOWER_POWER_ACTIVE") &&
    e.player === "US" &&
    e.phase === "ACTION_ROUND" &&
    isWarCard(playedCard) &&
    !(playedCard === ARAB_ISRAELI_WAR_ID && beforeFlags.includes("CAMP_DAVID_PLAYED")) &&
    !run.items.some(it => it.kind === "mode" && it.mode?.key === "log:mode.space") &&
    run.actor === "US"
  ) {
    const fpFired = run.items.some(it => {
      const s = it.step_index ?? 0;
      if (s <= 0) return false;
      const b = stateAfter(s - 1), a = stateAfter(s);
      const dVp = (a.victory_points ?? 0) - (b.victory_points ?? 0);
      if (it.kind === "mode" && it.mode && it.mode.key !== "log:mode.space" && dVp <= -2) return true;
      if ((it.details ?? []).some(d => d.msg.key === "log:roll.war" || d.msg.key === "log:roll.warTargeting")) return true;
      return false;
    });
    if (fpFired) pushRider("fp", FLOWER_POWER_ID, 2);
  }

  // 3. Yuri and Samantha (+1 VP USSR) on a US coup roll.
  if (beforeFlags.includes("YURI_AND_SAMANTHA_ACTIVE") && run.actor === "US") {
    const usCoup = run.items.some(it =>
      (it.details ?? []).some(d => d.msg.key === "log:roll.coup" || d.msg.key === "log:roll.coupWithCard"),
    );
    if (usCoup) pushRider("yuri", YURI_AND_SAMANTHA_ID, 1);
  }

  // 4. U-2 Incident (+1 VP USSR) when UN Intervention Event resolves.
  if (
    beforeFlags.includes("U2_INCIDENT_ACTIVE") &&
    (run.resolving === UN_INTERVENTION_ID || (playedCard === UN_INTERVENTION_ID && run.items.some(it => it.kind === "mode" && it.mode?.key === "log:mode.event"))) &&
    runVp < 0
  ) {
    pushRider("u2", U2_INCIDENT_ID, 1);
  }

  return riders;
}

function buildParts(
  engine: WasmEngine,
  prev: GameState,
  stateAfter: (n: number) => GameState,
  logs: ActionLogItem[],
  e: LogEntry,
  crosses: boolean,
  isEnd: boolean,
): { parts: HistoryPart[]; extraFacts: LogLine[]; after: GameState; last: number } {
  const notable = notableLinesWithSteps(e);
  const anchor = logs[e.first];
  const playedCard = e.phase === "ACTION_ROUND" ? (anchor?.cards?.[0] ?? 0) : 0;

  const runs: RawRun[] = [];
  let maxStep = 0;
  let curState = prev;
  for (let k = e.first; k <= e.last; k++) {
    const item = logs[k];
    if (!item) continue;
    const step = item.step_index ?? 0;
    const itemBefore = curState;
    const nextMax = Math.max(maxStep, step);
    const itemAfter = nextMax > 0 ? stateAfter(nextMax) : itemBefore;
    const resolving = item.resolving ?? 0;

    let actor = item.player;
    let autoEventCard = 0;
    const isHeadlineReveal = e.title.key === "log:entry.headlines";
    if (isHeadlineReveal && k === e.first) {
      // The second commit reveals both headlines and resolves any automatic headline(s); its
      // player is merely whichever side committed second, not the owner of those automatic effects.
      actor = "SYSTEM";
    } else if (
      e.phase === "ACTION_ROUND" &&
      item.kind === "mode" &&
      item.mode?.key === "log:mode.eventThenOps" &&
      (item.player === "US" || item.player === "USSR")
    ) {
      // An opponent's automatic Event (e.g. Sadat Expels Soviets, Containment) or hand reveal
      // (Lone Gunman) resolves immediately on the `eventThenOps` click: attribute it to the
      // opponent so their Event does not cancel against the phasing player's subsequent Ops.
      const hasEffect = (item.vp_delta ?? 0) !== 0
        || !isEmptyUpshot(upshot(engine, itemBefore, itemAfter, item.vp_delta ?? 0, true))
        || notable.some(n => n.step === step)
        || (item.details ?? []).some(d => d.msg.key === "log:change.effectActivated" || d.msg.key === "log:change.effectCancelled");
      if (hasEffect) {
        actor = otherSide(item.player);
        autoEventCard = playedCard;
      }
    }

    const cur = runs[runs.length - 1];
    if (startsNewRun(cur, actor, resolving, e.phase, playedCard)) {
      const steps = new Set<number>();
      if (step > 0) steps.add(step);
      runs.push({
        actor, resolving, autoEventCard, items: [item], steps,
        firstStep: step, lastStep: nextMax, before: itemBefore, after: itemAfter,
      });
    } else {
      cur.items.push(item);
      if (step > 0) cur.steps.add(step);
      if (cur.firstStep === 0 && step > 0) cur.firstStep = step;
      cur.lastStep = nextMax;
      cur.after = itemAfter;
      if (resolving !== 0) cur.resolving = resolving;
      if (autoEventCard) cur.autoEventCard = autoEventCard;
    }
    maxStep = nextMax;
    curState = itemAfter;
  }

  const assignedSteps = new Set<number>();
  const kept: Array<{ run: RawRun; partUpshot: Upshot; facts: LogLine[]; notes: LogLine[] }> = [];
  runs.forEach((run, idx) => {
    const isLast = idx === runs.length - 1;
    const vp = run.items.reduce((sum, it) => sum + (it.vp_delta ?? 0), 0);
    const withDefcon = !(isLast && crosses) && !isEnd;
    const partUpshot = upshot(engine, run.before, run.after, vp, withDefcon);
    const facts = notable.filter(n => n.step !== null && run.steps.has(n.step)).map(n => n.line);
    const notes = e.lines.filter((l, i) => {
      const s = e.steps[i];
      return s !== null && run.steps.has(s) && isPartNote(l);
    });
    const isPrelude = idx === 0 && runs.length > 1 && (
      (e.phase === "ACTION_ROUND" && run.actor === e.player && run.items.every(it => it.kind === "play" || it.kind === "mode" || it.kind === "step"))
      || (e.title.key === "log:entry.headlines" && run.actor === "SYSTEM")
    );
    // Drop a pure card-play/mode or reveal prelude once real action parts follow and it had no
    // effect of its own: its before/after boards are equal, so the upshot chain stays exact.
    if (isPrelude && isEmptyUpshot(partUpshot) && facts.length === 0 && notes.length === 0) return;
    for (const s of run.steps) assignedSteps.add(s);
    kept.push({ run, partUpshot, facts, notes });
  });
  const multiPart = kept.length > 1;
  const parts: HistoryPart[] = kept.map(({ run, partUpshot, facts, notes }) => {
    const label = partLabel(engine, e, anchor, run.actor, run.items, run.autoEventCard, multiPart);
    const resolving = run.resolving || run.autoEventCard;
    const riders = partRiders(engine, e, playedCard, run, stateAfter);
    return {
      player: run.actor,
      ...(label ? { label } : {}),
      ...(resolving ? { resolving } : {}),
      ...(riders.length ? { riders } : {}),
      upshot: partUpshot,
      facts,
      notes,
      firstStep: run.firstStep,
      lastStep: run.lastStep,
    };
  });

  const extraFacts = notable.filter(n => n.step === null || !assignedSteps.has(n.step)).map(n => n.line);
  return { parts, extraFacts, after: curState, last: maxStep };
}

/**
 * The game's plays, oldest first, each with its upshot and per-player parts. `logs` is the log as
 * the viewer may read it; `start` and `steps` the session's (their snapshots are read only for the
 * public board). A play's "before" is the previous play's "after", so a turn's end -- logged on
 * the step that carried into it -- is told by its own entry, not twice.
 */
export function history(engine: WasmEngine, start: GameState, steps: ReplayStep[], logs: ActionLogItem[]): HistoryEntry[] {
  const entries = groupLog(logs);
  const stateAfter = (n: number) => (n <= 0 ? start : steps[Math.min(n, steps.length) - 1].state_snapshot);
  const out: HistoryEntry[] = [];
  let prev = start;
  entries.forEach((e, i) => {
    // A play whose last step carried into the turn's end: the snapshot is after the end, whose
    // DEFCON step is the end's own entry's to tell (its lines do).
    const next = entries[i + 1];
    const crosses = !!next && next.phase === "TURN_END";
    const isEnd = e.phase === "TURN_END";
    const { parts, extraFacts, after, last } = buildParts(engine, prev, stateAfter, logs, e, crosses, isEnd);
    out.push({
      entry: e,
      upshot: upshot(engine, prev, after, e.vp_delta, !crosses && !isEnd),
      parts,
      extraFacts,
      step: last,
    });
    prev = after;
  });
  return out;
}

/**
 * What happened since `me`'s last action, for the Board tab's "Since your last move" box.
 * Trims multi-player plays down to only the parts after `me`'s last click, so after the opponent
 * resolves an Event inside your Action Round you see their Event part, and after you spend your
 * Ops they see only your Ops part.
 */
export function sinceLastMove(entries: HistoryEntry[], logs: ActionLogItem[], me: Side): HistoryEntry[] {
  let lastMyStep = 0;
  for (const item of logs) {
    // The shared headline reveal carries the second committer's `player` (always USSR for
    // simultaneous headlines, since the relay appends [US, USSR]), so do not count the reveal
    // itself as a click clearing "Since your last move".
    if (item.kind === "headline" && item.title) continue;
    if (item.player === me && (item.step_index ?? 0) > lastMyStep) lastMyStep = item.step_index;
  }
  const revealedTurns = new Set<number>();
  const out: HistoryEntry[] = [];
  for (const h of entries) {
    const e = h.entry;
    if (h.step <= lastMyStep) continue;
    if (e.phase === "TURN_END") {
      out.push(h);
      continue;
    }
    if (e.phase === "GAME_OVER" || e.player === "DEBUG") continue;
    const isHeadlineReveal = e.title.key === "log:entry.headlines";
    if (e.player === "SYSTEM" && !isHeadlineReveal) continue;
    if (isHeadlineReveal) revealedTurns.add(e.turn);
    const afterParts = h.parts.filter(p => p.lastStep > lastMyStep);
    if (!afterParts.length) continue;
    const sliced = afterParts.length < h.parts.length;
    const lastPart = afterParts[afterParts.length - 1];
    out.push(sliced
      ? { ...h, parts: afterParts, upshot: lastPart.upshot, extraFacts: [], step: lastPart.lastStep, sliced: true }
      : h);
  }
  return out.filter(h => !(h.entry.phase === "HEADLINE" && h.entry.title.key !== "log:entry.headlines" && revealedTurns.has(h.entry.turn)));
}

/** Card lines that say nothing a player needs told: a deal, the new era's cards, a reshuffle. */
const QUIET_CARD_LINES = new Set(["log:card.draws", "log:card.newEra", "log:card.reshuffled"]);

/**
 * The lines of a play worth showing without opening it -- what was not fixed by the move itself:
 * every die (🎲), a random discard (✂), Missile Envy's exchange (⇄), a card a choice or an Event
 * moved (chosen, taken, discarded, removed) and a hand card revealed. The play's own card going
 * where its play sends it is not news: the heading names it. Influence, VP and DEFCON are the
 * upshot's. `step`, when given, keeps only the lines that step made.
 */
export function notableLines(e: LogEntry, step?: number): LogLine[] {
  return notableLinesWithSteps(e)
    .filter(x => step === undefined || x.step === step)
    .map(x => x.line);
}

/** One player's contiguous actions inside a modal outcome slice. */
export interface OutcomePart {
  player: string;
  label?: Message;
  /** Card id of the Event resolved in this part (e.g. NORAD = 106), if any. */
  resolving?: number;
  /** Attributed nonlocal VP riders that fired during this part (Flower Power, Yuri, We Will Bury You, U-2). */
  riders?: Message[];
  /** Visual dice rolled during these steps, in order. */
  rolls: RecentRoll[];
  upshot: Upshot;
  /** Non-roll notable facts (random discards, Missile Envy, card choices/moves/reveals). */
  facts: LogLine[];
  /** Context lines not captured by upshot/rolls (effects activated/cancelled, Space Race advance,
   *  branch choices, event tracks, headline resolution order). */
  notes: LogLine[];
  firstStep: number;
  lastStep: number;
}

/** One play (or slice of a play) summarized for the "What happened" / live-move modal. */
export interface OutcomeItem {
  entry: LogEntry;
  rolls: RecentRoll[];
  upshot: Upshot;
  parts: OutcomePart[];
  /** Non-roll notable facts spanning multiple steps that could not be matched to one part. */
  extraFacts: LogLine[];
  /** Entry-level context lines (e.g. Turn End reshuffle/new era, or multi-step notes). */
  notes: LogLine[];
  /** True when only a slice of a multi-step play fell inside `[fromStep..toStep]`. */
  sliced: boolean;
}

const OUTCOME_NOTE_KEYS = new Set([
  "log:action.branch",
  "log:change.inEffect",
  "log:change.noLongerInEffect",
  "log:change.space",
  "log:headline.order",
]);
const TURN_END_NOTE_KEYS = new Set(["log:card.newEra", "log:card.reshuffled"]);

function isOutcomeNote(l: LogLine, isEnd: boolean): boolean {
  if (isEnd) return TURN_END_NOTE_KEYS.has(l.msg.key);
  return OUTCOME_NOTE_KEYS.has(l.msg.key) || l.msg.key.startsWith("log:eventTrack.");
}

/** DEFCON `[from, to]` read directly from raw step details -- exact even when a step crosses into Turn End. */
function defconFromItems(items: ActionLogItem[]): [number, number] | null {
  let first: number | null = null;
  let last: number | null = null;
  for (const it of items) {
    for (const d of it.details ?? []) {
      if (d.msg.key !== "log:change.defcon") continue;
      if (first === null) first = numParam(d.msg, "from");
      last = numParam(d.msg, "to");
    }
  }
  return first !== null && last !== null && first !== last ? [first, last] : null;
}

/**
 * Summarize the steps `[fromStep..toStep]` (1-based, inclusive) for the "What happened" / live-move
 * modal: play headings, visual dice (`RecentRoll`s), per-player sliced upshots (region counts,
 * Influence, VP, DEFCON), non-roll notable facts, and context notes. `logs` must already be redacted
 * for the viewer (`redactState`).
 */
export function outcomeForSteps(
  engine: WasmEngine,
  start: GameState,
  steps: ReplayStep[],
  logs: ActionLogItem[],
  fromStep: number,
  toStep: number,
): OutcomeItem[] {
  const lo = Math.max(1, fromStep);
  const hi = Math.min(steps.length, toStep);
  if (hi < lo) return [];
  const inRange = (step: number | null | undefined): step is number =>
    step !== null && step !== undefined && step >= lo && step <= hi;
  const stateAfter = (n: number) => (n <= 0 ? start : steps[Math.min(n, steps.length) - 1].state_snapshot);

  const rollsCache = new Map<number, RecentRoll[]>();
  const rollsOf = (stepNum: number): RecentRoll[] => {
    const cached = rollsCache.get(stepNum);
    if (cached) return cached;
    const st = steps[stepNum - 1];
    if (!st) return [];
    const raw = st.rolls ?? (st.state_snapshot?.die_roll && st.state_snapshot.die_roll.type !== "NONE" ? [st.state_snapshot.die_roll] : []);
    if (!raw.length) {
      rollsCache.set(stepNum, []);
      return [];
    }
    const whenMessage = rollWhen(st.turn, st.phase, st.ar);
    const when = renderEnglish(whenMessage);
    const out = raw.map(r => ({ ...r, when, whenMessage }));
    rollsCache.set(stepNum, out);
    return out;
  };

  const entries = groupLog(logs);
  const revealedTurns = new Set<number>();
  const out: OutcomeItem[] = [];

  entries.forEach((e, i) => {
    if (e.player === "DEBUG") return;
    const next = entries[i + 1];
    const crosses = !!next && next.phase === "TURN_END";
    const isEnd = e.phase === "TURN_END";
    const isGameOver = e.phase === "GAME_OVER";
    const isHeadlineReveal = e.title.key === "log:entry.headlines";

    if (isGameOver) {
      const step = logs[e.first]?.step_index ?? 0;
      if (hi >= steps.length && step >= lo) {
        out.push({
          entry: e,
          rolls: [],
          upshot: { regions: [], countries: [], vp: 0, defcon: null },
          parts: [],
          extraFacts: [],
          notes: [],
          sliced: false,
        });
      }
      return;
    }

    if (e.player === "SYSTEM" && !isEnd && !isHeadlineReveal) return;

    const totalSteps = new Set<number>();
    const matched: Array<{ k: number; item: ActionLogItem; step: number }> = [];
    for (let k = e.first; k <= e.last; k++) {
      const item = logs[k];
      if (!item) continue;
      const step = item.step_index ?? 0;
      if (step > 0) totalSteps.add(step);
      if (inRange(step)) matched.push({ k, item, step });
    }
    if (!matched.length) return;

    if (isEnd) {
      const items = matched.map(m => m.item);
      const vp = items.reduce((sum, it) => sum + (it.vp_delta ?? 0), 0);
      const defcon = defconFromItems(items);
      const extraFacts = notableLinesWithSteps(e)
        .filter(n => n.step === null || inRange(n.step))
        .map(n => n.line);
      const notes = e.lines.filter((l, idx) => (e.steps[idx] === null || inRange(e.steps[idx])) && isOutcomeNote(l, true));
      out.push({
        entry: e,
        rolls: [],
        upshot: { regions: [], countries: [], vp, defcon },
        parts: [],
        extraFacts,
        notes,
        sliced: false,
      });
      return;
    }

    if (isHeadlineReveal) revealedTurns.add(e.turn);
    const maxEntryStep = totalSteps.size ? Math.max(...totalSteps) : 0;
    const sliced = [...totalSteps].some(s => !inRange(s));
    const anchor = logs[e.first];
    const playedCard = e.phase === "ACTION_ROUND" ? (anchor?.cards?.[0] ?? 0) : 0;
    const notable = notableLinesWithSteps(e);

    const runs: RawRun[] = [];
    for (const { k, item, step } of matched) {
      const itemBefore = stateAfter(step - 1);
      const itemAfter = stateAfter(step);
      const resolving = item.resolving ?? 0;
      let actor = item.player;
      let autoEventCard = 0;
      if (isHeadlineReveal && k === e.first) {
        actor = "SYSTEM";
      } else if (
        e.phase === "ACTION_ROUND" &&
        item.kind === "mode" &&
        item.mode?.key === "log:mode.eventThenOps" &&
        (item.player === "US" || item.player === "USSR")
      ) {
        const hasEffect = (item.vp_delta ?? 0) !== 0
          || rollsOf(step).length > 0
          || !isEmptyUpshot(upshot(engine, itemBefore, itemAfter, item.vp_delta ?? 0, true))
          || notable.some(n => n.step === step)
          || (item.details ?? []).some(d => d.msg.key === "log:change.effectActivated" || d.msg.key === "log:change.effectCancelled");
        if (hasEffect) {
          actor = otherSide(item.player);
          autoEventCard = playedCard;
        }
      }

      const cur = runs[runs.length - 1];
      if (startsNewRun(cur, actor, resolving, e.phase, playedCard)) {
        runs.push({
          actor, resolving, autoEventCard, items: [item], steps: new Set([step]),
          firstStep: step, lastStep: step, before: itemBefore, after: itemAfter,
        });
      } else {
        cur.items.push(item);
        cur.steps.add(step);
        cur.lastStep = Math.max(cur.lastStep, step);
        cur.after = itemAfter;
        if (resolving !== 0) cur.resolving = resolving;
        if (autoEventCard) cur.autoEventCard = autoEventCard;
      }
    }

    const assignedSteps = new Set<number>();
    const kept: Array<{ run: RawRun; runRolls: RecentRoll[]; partUpshot: Upshot; facts: LogLine[]; notes: LogLine[] }> = [];
    runs.forEach((run, idx) => {
      const runSteps = [...run.steps].sort((a, b) => a - b);
      const runRolls = runSteps.flatMap(s => rollsOf(s));
      const runCrosses = crosses && run.lastStep === maxEntryStep;
      const vp = run.items.reduce((sum, it) => sum + (it.vp_delta ?? 0), 0);
      const partUpshot = upshot(engine, run.before, run.after, vp, !runCrosses);
      if (runCrosses) partUpshot.defcon = defconFromItems(run.items);

      const facts = notable
        .filter(n => n.step !== null && run.steps.has(n.step) && !(n.line.mark === "🎲" && rollsOf(n.step).length > 0))
        .map(n => n.line);
      const hasSpaceRoll = runRolls.some(r => r.type === "SPACE_RACE");
      const notes = e.lines.filter((l, j) => {
        const s = e.steps[j];
        if (s === null || !run.steps.has(s) || !isOutcomeNote(l, false)) return false;
        if (hasSpaceRoll && l.msg.key === "log:change.space") return false;
        return true;
      });
      const isPrelude = idx === 0 && runs.length > 1 && (
        (e.phase === "ACTION_ROUND" && run.actor === e.player && run.items.every(it => it.kind === "play" || it.kind === "mode" || it.kind === "step"))
        || (isHeadlineReveal && run.actor === "SYSTEM")
      );
      if (isPrelude && isEmptyUpshot(partUpshot) && runRolls.length === 0 && facts.length === 0 && notes.length === 0) return;
      for (const s of run.steps) assignedSteps.add(s);
      kept.push({ run, runRolls, partUpshot, facts, notes });
    });
    const multiPart = kept.length > 1;
    const parts: OutcomePart[] = kept.map(({ run, runRolls, partUpshot, facts, notes }) => {
      const label = partLabel(engine, e, anchor, run.actor, run.items, run.autoEventCard, multiPart);
      const resolving = run.resolving || run.autoEventCard;
      const riders = partRiders(engine, e, playedCard, run, stateAfter);
      return {
        player: run.actor,
        ...(label ? { label } : {}),
        ...(resolving ? { resolving } : {}),
        ...(riders.length ? { riders } : {}),
        rolls: runRolls,
        upshot: partUpshot,
        facts,
        notes,
        firstStep: run.firstStep,
        lastStep: run.lastStep,
      };
    });

    const allRolls = parts.flatMap(p => p.rolls);
    const firstBefore = runs[0].before;
    const lastAfter = runs[runs.length - 1].after;
    const matchedItems = matched.map(m => m.item);
    const entryCrosses = crosses && matched[matched.length - 1].step === maxEntryStep;
    const totalVp = matchedItems.reduce((sum, it) => sum + (it.vp_delta ?? 0), 0);
    const entryUpshot = upshot(engine, firstBefore, lastAfter, totalVp, !entryCrosses);
    if (entryCrosses) entryUpshot.defcon = defconFromItems(matchedItems);

    const extraFacts = sliced ? [] : notable
      .filter(n => (n.step === null || !assignedSteps.has(n.step)) && !(n.line.mark === "🎲" && allRolls.length > 0))
      .map(n => n.line);
    const hasAnySpaceRoll = allRolls.some(r => r.type === "SPACE_RACE");
    const entryNotes = sliced ? [] : e.lines.filter((l, j) => {
      if (e.steps[j] !== null || !isOutcomeNote(l, false)) return false;
      if (hasAnySpaceRoll && l.msg.key === "log:change.space") return false;
      return true;
    });

    out.push({
      entry: e,
      rolls: allRolls,
      upshot: entryUpshot,
      parts,
      extraFacts,
      notes: entryNotes,
      sliced,
    });
  });

  return out.filter(item =>
    !(item.entry.phase === "HEADLINE" && item.entry.title.key !== "log:entry.headlines" && revealedTurns.has(item.entry.turn)),
  );
}

/** The scoring card of each scoring slot, by the cards' names. */
export const SCORING_CARDS: ReadonlyMap<number, number> = (() => {
  const m = new Map<number, number>();
  const slots: Record<string, number> = {
    "Europe Scoring": 0, "Asia Scoring": 1, "Middle East Scoring": 2, "Africa Scoring": 3,
    "Central America Scoring": 4, "South America Scoring": 5, "Southeast Asia Scoring": 6,
  };
  for (const c of CARDS_METADATA) if (c.name in slots) m.set(slots[c.name], c.id);
  return m;
})();

/** What a region's scoring awards: each standing's VP ("wins" where Control ends the game), +1 per
 *  battleground, and whether a country next to the enemy superpower adds 1. */
export interface ScoringValues {
  presence: number;
  domination: number;
  control: number | "wins";
  adjacent: boolean;
}

/** Each scoring slot's values (Southeast Asia's apart: it has no standings), read from the scoring
 *  card's own text -- "Presence: 3; Domination: 7; Control: 9; ... adjacent to enemy superpower".
 *  tests/web/js/play_summary.ts holds them to what the engine awards. */
export const SCORING_VALUES: ReadonlyMap<number, ScoringValues> = (() => {
  const m = new Map<number, ScoringValues>();
  for (const [slot, id] of SCORING_CARDS) {
    const text = CARDS_METADATA.find(c => c.id === id)?.description ?? "";
    const v = /Presence: (\d+); Domination: (\d+); Control: (\d+|Automatic Victory)/.exec(text);
    if (!v) continue;
    m.set(slot, {
      presence: Number(v[1]), domination: Number(v[2]), control: v[3] === "Automatic Victory" ? "wins" : Number(v[3]),
      adjacent: text.includes("adjacent to enemy superpower"),
    });
  }
  return m;
})();

export type CardWhere = "hand" | "discard" | "removed" | "out" | "unseen";

/** Where `card` is as `shown` (a player's view) lets its player know: the player's own hand, the
 *  discard pile, removed, not yet in the game (a later war's), or unseen -- the deck or the other hand. */
export function cardWhere(shown: GameState, card: number, me: Side): CardWhere {
  if ((shown.hands?.[me] || []).includes(card)) return "hand";
  if ((shown.discard_pile || []).includes(card)) return "discard";
  if ((shown.removed_pile || []).includes(card)) return "removed";
  if ((shown.unavailable_cards || []).includes(card)) return "out";
  return "unseen";
}

/** True once Southeast Asia Scoring (#38, one-time) has been removed from the game and cannot score again. */
export function isSeaScoringRemoved(shown: GameState): boolean {
  const id = SCORING_CARDS.get(SE_ASIA.slot);
  if (id === undefined) return false;
  return (shown.removed_pile || []).includes(id)
    || shown.card_locations?.[String(id)] === "REMOVED_FROM_GAME";
}

/** The countries of a region, Southeast Asia's apart from the rest of Asia's. */
export function regionCountries(region: string): Array<{ group: string; ids: number[] }> {
  const cs = MAP_METADATA.countries.filter(c => c.region === region);
  const groups = new Map<string, number[]>();
  for (const c of cs) {
    const g = region === "Asia" && (c.subregions || []).includes(SE_ASIA.name) ? SE_ASIA.name : "";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(c.id);
  }
  const order = (a: number, b: number) => {
    const x = MAP_METADATA.countries.find(c => c.id === a)!, y = MAP_METADATA.countries.find(c => c.id === b)!;
    return Number(y.battleground) - Number(x.battleground) || y.stability - x.stability || x.name.localeCompare(y.name);
  };
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([group, ids]) => ({ group, ids: ids.sort(order) }));
}

/** The cards `shown` hides from `me` that it did not hide in `before`'s place: a card leaving the
 *  unseen pile (a draw, a peek, the other hand revealed). Such a move cannot be taken back. */
export function revealed(beforeLocations: Record<string, string> | undefined, afterLocations: Record<string, string> | undefined): boolean {
  const a = beforeLocations || {}, b = afterLocations || {};
  return Object.entries(a).some(([id, loc]) => loc === "UNSEEN" && b[id] !== undefined && b[id] !== "UNSEEN");
}

/** A Space Race privilege in force: its box was reached by `side` and not yet by the other side. */
export interface SpaceAbility {
  side: Side;
  box: SpaceBoxMetadata;
}

/** The privileges in force, by the track (tracks_view.ts spaceRaceBoxes: the engine's boxes, their
 *  privileges' words) -- the rule the workbench's Space Race panel shows. */
/** The Action Rounds `side` has this turn, as the engine counts them (advance_after_action_round):
 *  6 in turns 1-3, 7 from turn 4, and from turn 4 an eighth for the side that has earned one --
 *  North Sea Oil (the US's), or the Space Station's box reached first. */
export function roundsIn(s: Pick<GameState, "turn" | "flags" | "space">, side: Side): number {
  if (s.turn <= 3) return 6;
  const other: Side = side === "US" ? "USSR" : "US";
  const eighth = (side === "US" && (s.flags || []).includes("NORTH_SEA_OIL_ACTIVE"))
    || (s.space[side] >= 8 && s.space[other] < 8);
  return eighth ? 8 : 7;
}

export function spaceAbilities(space: { US: number; USSR: number }, boxes: SpaceBoxMetadata[]): SpaceAbility[] {
  const out: SpaceAbility[] = [];
  for (const box of boxes) {
    if (!box.privilege) continue;
    if (space.US >= box.box && space.USSR < box.box) out.push({ side: "US", box });
    if (space.USSR >= box.box && space.US < box.box) out.push({ side: "USSR", box });
  }
  return out;
}

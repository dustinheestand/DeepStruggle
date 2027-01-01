/**
 * Online undo eligibility: whether a player may take back their own committed step(s) or waiting
 * simultaneous headline without having gained any new information.
 *
 * The rule is strictly from the undoing player's (`me`'s) perspective:
 * - Any new information exposed to `me` blocks undoing that step:
 *   - an opponent's step (or an opponent's waiting simultaneous headline pick),
 *   - a die roll,
 *   - any card leaving `UNSEEN` in `me`'s redacted view (deals, draws, peeks, opponent hand reveals),
 *   - a PRNG random discard (Five Year Plan / Terrorism) or random draw (Grain Sales),
 *   - an opponent's face-down headline becoming revealed (even if the card was already known in hand),
 *   - a hidden-hand inspection revealing a negative/existential fact (Cambridge Five by USSR against
 *     an unseen US hand; Missile Envy resolving directly or proving a non-scoring card exists),
 *   - a turn boundary (`after.turn !== before.turn`),
 *   - a committed game-ending step (`after.is_terminal`, which unlocks hands, downloads, and reviews).
 * - Showing `me`'s own card(s) to the opponent (playing a card from hand, committing a face-up
 *   headline under opponent's Space Race box 4, or triggering an opponent's hand-reveal event on
 *   `me`'s own hand) exposes nothing to `me` — `me` bears the cost of revealing that info, so undo
 *   is allowed until the opponent acts.
 */
import { ActionLogItem, GameState } from "../types";
import { WasmEngine } from "../engine/wasm_engine";
import { cardId } from "../engine/layout";
import { ReplayStep } from "../replay_controls";
import { HeadlineStatus, Seat, otherSeat } from "./online_protocol";
import { isSimultaneousHeadline } from "./online_session";
import { GameSession } from "./session";
import { redactState, revealed } from "./view";

/** The Cambridge Five (#104): USSR event that inspects US's hand for scoring cards in Early/Mid War. */
const CAMBRIDGE_FIVE_ID = 104;

export interface StepInfoExposure {
  /** True when this step exposed any new information to `me`. */
  exposed: boolean;
  /** A die was rolled during this step. */
  rolled: boolean;
  /** A card left `UNSEEN` in `me`'s redacted view. */
  revealedCards: boolean;
  /** A random discard occurred (Five Year Plan / Terrorism). */
  randomDiscard: boolean;
  /** Grain Sales randomly drew a card from the USSR hand. */
  randomDraw: boolean;
  /** Opponent's face-down headline was revealed to `me`. */
  headlineReveal: boolean;
  /** An event inspected hidden opponent cards (Cambridge Five / Missile Envy). */
  handInspection: boolean;
}

function scoringCardIds(engine: WasmEngine): Set<number> {
  const L = engine.layout;
  return new Set([
    cardId(L, "ASIA_SCORING"),
    cardId(L, "EUROPE_SCORING"),
    cardId(L, "MIDDLE_EAST_SCORING"),
    cardId(L, "AFRICA_SCORING"),
    cardId(L, "CENTRAL_AMERICA_SCORING"),
    cardId(L, "SOUTH_AMERICA_SCORING"),
    cardId(L, "SE_ASIA_SCORING"),
  ]);
}

/**
 * Determine whether `step` (transitioning full state `before` -> `after`) exposed any new
 * information to `me`. Shared by pre-send reveal confirmations (`play/main.ts`) and post-send
 * online undo eligibility (`canUndoOnline`).
 */
export function stepInfoExposure(
  engine: WasmEngine,
  before: GameState,
  after: GameState,
  step: Pick<ReplayStep, "player" | "action" | "rolls" | "step_index">,
  logs: readonly ActionLogItem[],
  me: Seat,
): StepInfoExposure {
  const L = engine.layout;
  const opp = otherSeat(me);
  const beforeRedacted = redactState(before, me);
  const afterRedacted = redactState(after, me);

  const rolled = (step.rolls?.length ?? 0) > 0
    || (step.rolls === undefined && after.die_roll !== undefined && after.die_roll !== null && after.die_roll.type !== "NONE");

  const revealedCards = revealed(beforeRedacted.card_locations, afterRedacted.card_locations);

  const randomDiscard = logs.some(
    l => l.step_index === step.step_index && (l.details ?? []).some(d => d.mark === "✂"),
  );

  const grainSalesId = cardId(L, "GRAIN_SALES_TO_SOVIETS");
  const randomDraw = (before.decision_context?.resolving_card ?? 0) !== grainSalesId
    && (after.decision_context?.resolving_card ?? 0) === grainSalesId;

  const oppHlKey = opp === "US" ? "headline_us_card" : "headline_ussr_card";
  const headlineReveal = before.current_phase_name === "HEADLINE"
    && (before.headline_stage ?? 0) === 0
    && (before[oppHlKey] ?? 0) > 0
    && (beforeRedacted[oppHlKey] ?? 0) === 0;

  let handInspection = false;
  const oppHidden = beforeRedacted.hidden_cards?.[opp] ?? 0;

  // The Cambridge Five: when USSR triggers it in Early/Mid War with any hidden US cards, USSR learns
  // the exact set of US scoring cards (including learning US holds none).
  if (me === "USSR" && before.turn < 8 && oppHidden > 0 && (before.decision_context?.resolving_card ?? 0) !== CAMBRIDGE_FIVE_ID) {
    const cambridgeTriggered = after.decision_context?.resolving_card === CAMBRIDGE_FIVE_ID
      || (step.action.decision_type === L.decision_types.SELECT_PLAY_MODE
        && before.decision_context?.pending_op_card === CAMBRIDGE_FIVE_ID
        && step.action.primary_id === L.resolutions.EVENT)
      || (before.current_phase_name === "HEADLINE"
        && (before.headline_stage ?? 0) === 0
        && step.action.decision_type === L.decision_types.SELECT_CARD
        && step.action.primary_id === CAMBRIDGE_FIVE_ID
        && (after.headline_stage ?? 0) > 0);
    if (cambridgeTriggered) handInspection = true;
  }

  // Missile Envy: when triggered against hidden opponent cards, resolving directly proves the
  // opponent holds only scoring cards, while asking the opponent proves at least one non-scoring
  // card exists (new info whenever none of the opponent's already-known cards are non-scoring).
  const missileEnvyId = cardId(L, "MISSILE_ENVY");
  if (!handInspection && oppHidden > 0 && (before.decision_context?.resolving_card ?? 0) !== missileEnvyId) {
    const resolvedDirectly = after.forced_card_id === missileEnvyId && before.forced_card_id !== missileEnvyId;
    const askedOpponent = after.decision_context?.resolving_card === missileEnvyId
      && after.decision_context?.decision_player === opp;
    if (resolvedDirectly) {
      handInspection = true;
    } else if (askedOpponent) {
      const scoring = scoringCardIds(engine);
      const knownOppHand = beforeRedacted.hands?.[opp] ?? [];
      const alreadyKnewNonScoring = knownOppHand.some(id => !scoring.has(id));
      if (!alreadyKnewNonScoring) handInspection = true;
    }
  }

  const exposed = rolled || revealedCards || randomDiscard || randomDraw || headlineReveal || handInspection;
  return { exposed, rolled, revealedCards, randomDiscard, randomDraw, headlineReveal, handInspection };
}

/** Whether committed step `step` (full states `before` -> `after`) cannot be undone online by `me`. */
export function stepBlocksOnlineUndo(
  engine: WasmEngine,
  before: GameState,
  after: GameState,
  step: Pick<ReplayStep, "player" | "action" | "rolls" | "step_index">,
  logs: readonly ActionLogItem[],
  me: Seat,
): boolean {
  if (step.player !== me) return true;
  if (after.is_terminal) return true;
  if (after.turn !== before.turn) return true;
  return stepInfoExposure(engine, before, after, step, logs, me).exposed;
}

export type OnlineUndoTarget =
  | { kind: "headline"; at: number }
  | { kind: "step"; from: number; to: number };

/**
 * What committed online action `me` may undo right now, if any:
 * - A waiting simultaneous headline committed by `me` (while the opponent has not picked).
 * - Otherwise, the latest committed step (`steps.length -> steps.length - 1`) if it belongs to
 *   `me`, exposed no new information to `me`, did not end the game, and the opponent has not
 *   committed a simultaneous headline at `steps.length`.
 */
export function onlineUndoTarget(
  engine: WasmEngine,
  session: GameSession,
  full: GameState | null,
  me: Seat | null,
  headline: HeadlineStatus | null,
): OnlineUndoTarget | null {
  if (!full || !me || full.is_terminal) return null;
  const n = session.steps.length;
  const hlHere = headline && headline.at === n ? headline : null;

  if (isSimultaneousHeadline(full) && hlHere?.mine) {
    if (hlHere.otherPicked) return null;
    return { kind: "headline", at: n };
  }

  // Opponent already committed their simultaneous headline at this position: they have acted.
  if (hlHere?.otherPicked) return null;

  if (n === 0 || !session.start) return null;
  const last = session.steps[n - 1];
  const before = n === 1 ? session.start : session.steps[n - 2].state_snapshot;
  const after = last.state_snapshot;
  if (stepBlocksOnlineUndo(engine, before, after, last, session.logs, me)) return null;
  return { kind: "step", from: n, to: n - 1 };
}

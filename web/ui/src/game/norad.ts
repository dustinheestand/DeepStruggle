/**
 * NORAD trigger-detection and pre-action warning helpers, shared by the Decision HUD
 * (action_hud.ts), the phone page (play/main.ts), and the workbench (main.ts).
 *
 * Mirrors engine/src/state_machine.cpp (`advance_after_action_round`, NORAD check),
 * engine/src/ops.cpp (`coup_lowers_defcon`), engine/src/card_dispatcher.cpp (Olympic Games
 * boycott, Summit, How I Learned to Stop Worrying), and the direct DEFCON-lowering events
 * (Duck and Cover, Cuban Missile Crisis, "We Will Bury You", Soviets Shoot Down KAL-007).
 */
import { CARDS_METADATA, MAP_METADATA } from "../metadata";
import { engineLayout } from "../engine/layout";
import { num } from "../html";
import { t } from "../i18n";
import { ConfirmModalSpec } from "../confirm_modal";
import { CountryNode, GameState, MicroAction } from "../types";
import { isCoupTargetDecision } from "./cmc";

const cardByName = (name: string) => CARDS_METADATA.find(c => c.name === name);
const cardIdByName = (name: string): number => cardByName(name)?.id ?? -1;
const countryIdByName = (name: string): number =>
  MAP_METADATA.countries.find(c => c.name === name)?.id ?? -1;

export const NORAD_CARD_ID = cardIdByName("NORAD");

const CANADA_ID = countryIdByName("Canada");
const DUCK_AND_COVER_ID = cardIdByName("Duck and Cover");
const CUBAN_MISSILE_CRISIS_ID = cardIdByName("Cuban Missile Crisis");
const WE_WILL_BURY_YOU_ID = cardIdByName("“We Will Bury You”");
const KAL_007_ID = cardIdByName("Soviets Shoot Down KAL-007");
const OLYMPIC_GAMES_ID = cardIdByName("Olympic Games");
const SUMMIT_ID = cardIdByName("Summit");
const HOW_I_LEARNED_ID = cardIdByName("How I Learned to Stop Worrying");

const CARD_SIDE = new Map(CARDS_METADATA.map(c => [c.id, c.side]));

function countryById(state: GameState, id: number): CountryNode | undefined {
  for (const c of Object.values(state.countries || {})) {
    if (num(c.id) === id) return c;
  }
  return undefined;
}

/**
 * Whether NORAD is armed in `state`: we are in an Action Round, `NORAD_ACTIVE` is in effect,
 * and the US currently controls Canada (matching `StateMachine::advance_after_action_round`).
 */
export function noradArmed(state: GameState): boolean {
  if (state.is_terminal) return false;
  if (state.current_phase_name !== "ACTION_ROUND") return false;
  if (!(state.flags || []).includes("NORAD_ACTIVE")) return false;
  const canada = countryById(state, CANADA_ID);
  return canada?.controlled_by === "US";
}

/** Whether a Battleground coup by `player` in `state` lowers DEFCON 3 -> 2 and triggers NORAD. */
export function noradCoupTriggers(state: GameState, player: string): boolean {
  if (!noradArmed(state)) return false;
  if (num(state.defcon) !== 3) return false;
  if (player === "US" && (state.flags || []).includes("NUCLEAR_SUBS_ACTIVE")) return false;
  return player === "US" || player === "USSR";
}

/** Whether resolving `cardId`'s Event in `state` directly moves DEFCON to 2 (triggering NORAD). */
export function noradEventMovesDefconTo2(state: GameState, cardId: number): boolean {
  if (!noradArmed(state)) return false;
  const defcon = num(state.defcon);
  if (cardId === CUBAN_MISSILE_CRISIS_ID) return defcon !== 2;
  if (cardId === DUCK_AND_COVER_ID || cardId === WE_WILL_BURY_YOU_ID || cardId === KAL_007_ID) {
    return defcon === 3;
  }
  return false;
}

export type NoradPlayModeWarn = "event" | "oppEvent" | "coup";

/**
 * Inline warning kind for a `SELECT_PLAY_MODE` resolution button, or null if none applies:
 * - `"event"`: choosing `EVENT` immediately triggers a DEFCON -> 2 event (and NORAD).
 * - `"oppEvent"`: choosing an Ops mode on an opponent's DEFCON -> 2 card still triggers that
 *   Event after Ops (and NORAD).
 * - `"coup"`: choosing `OPS_COUP` at DEFCON 3 lets a Battleground coup trigger NORAD.
 */
export function noradPlayModeWarn(
  state: GameState,
  player: string,
  modeName: string,
  pendingCardId: number,
): NoradPlayModeWarn | null {
  if (!noradArmed(state)) return null;
  if (modeName === "SPACE") return null;
  const movesTo2 = noradEventMovesDefconTo2(state, pendingCardId);
  if (modeName === "EVENT") return movesTo2 ? "event" : null;
  if (modeName === "OPS_INFLUENCE" || modeName === "OPS_COUP" || modeName === "OPS_REALIGN") {
    const cardSide = CARD_SIDE.get(pendingCardId);
    const isOpponentCard =
      (player === "US" && cardSide === "ussr") || (player === "USSR" && cardSide === "us");
    if (isOpponentCard && movesTo2) return "oppEvent";
    if (modeName === "OPS_COUP" && noradCoupTriggers(state, player)) return "coup";
  }
  return null;
}

/** Whether choosing `branchId` on `resolvingCard` in `CHOOSE_BRANCH` moves DEFCON to 2 and triggers NORAD. */
export function noradBranchTriggers(state: GameState, resolvingCard: number, branchId: number): boolean {
  if (!noradArmed(state)) return false;
  const defcon = num(state.defcon);
  if (resolvingCard === OLYMPIC_GAMES_ID) return branchId === 1 && defcon === 3;
  if (resolvingCard === SUMMIT_ID) return branchId === 2 && defcon === 3;
  if (resolvingCard === HOW_I_LEARNED_ID) return branchId === 2 && defcon !== 2;
  return false;
}

/**
 * Static pre-action check for whether `action` directly triggers NORAD in `state` (used by the
 * workbench `main.ts` before stepping). Covers Battleground coups at DEFCON 3, direct DEFCON -> 2
 * Events, and DEFCON -> 2 branch choices (Olympic Games boycott, Summit, How I Learned).
 */
export function noradActionConsequence(state: GameState, action: MicroAction): boolean {
  const L = engineLayout();
  const ctx = state.decision_context;
  if (!L || !ctx || state.is_terminal || !noradArmed(state)) return false;
  if ((action.flags ?? 0) & L.action_flags.CONFIRM_DONE) return false;
  const dType = num(action.decision_type);
  const primary = num(action.primary_id);
  const validIds = (state.legal_actions?.valid_ids || []).map(num);
  if (!validIds.includes(primary)) return false;
  const side = ctx.decision_player;

  if (dType === L.decision_types.POINT_NODE && primary < 84 && isCoupTargetDecision(state)) {
    const target = countryById(state, primary);
    return !!target?.battleground && noradCoupTriggers(state, side);
  }
  if (dType === L.decision_types.SELECT_PLAY_MODE && primary === L.resolutions.EVENT) {
    return noradEventMovesDefconTo2(state, num(ctx.pending_op_card));
  }
  if (dType === L.decision_types.CHOOSE_BRANCH) {
    const card = num(ctx.resolving_card || ctx.pending_op_card);
    return noradBranchTriggers(state, card, primary);
  }
  return false;
}

/**
 * Engine-verified check (used after a dry-run `session.apply` in `play/main.ts`) for whether a
 * step triggers NORAD:
 * - Case 1: NORAD is armed before the step and the step moves DEFCON from != 2 to 2 during an
 *   Action Round (or immediately opens NORAD), catching coups, direct Events, branch choices,
 *   Star Wars / Grain Sales chains, and owed opponent Events on the final Op alike.
 * - Case 2: The step takes US control of Canada after DEFCON had already dropped to 2 earlier in
 *   the same Action Round, immediately opening NORAD.
 *
 * Skips steps that performed a random discard (`hadRandomDiscard`, e.g. Five Year Plan) so the
 * warning never leaks the hidden RNG draw before the player confirms.
 */
export function noradStepTriggered(
  before: GameState,
  after: GameState,
  hadRandomDiscard: boolean,
): boolean {
  if (hadRandomDiscard || after.is_terminal) return false;
  const beforeArmed = noradArmed(before);
  const openedNorad =
    after.decision_context.resolving_card === NORAD_CARD_ID &&
    before.decision_context.resolving_card !== NORAD_CARD_ID;
  if (beforeArmed && num(before.defcon) !== 2 && num(after.defcon) === 2) {
    return after.current_phase_name === "ACTION_ROUND" || openedNorad;
  }
  if (!beforeArmed && noradArmed(after) && openedNorad) {
    return true;
  }
  return false;
}

/** In-game confirmation modal spec before a move that triggers NORAD (+1 free US Influence). */
export function noradConfirmSpec(opts?: { note?: string; okLabel?: string }): ConfirmModalSpec {
  return {
    tone: "norad",
    eyebrow: t("hud:norad.confirmEyebrow"),
    title: t("hud:norad.confirmTitle"),
    body: t("hud:norad.confirmBody"),
    ...(opts?.note ? { note: opts.note } : {}),
    okLabel: opts?.okLabel ?? t("app:play.confirm.continue"),
    cancelLabel: t("app:play.confirm.cancel"),
  };
}

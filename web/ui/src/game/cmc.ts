/**
 * Cuban Missile Crisis state and payoff helpers, shared by the Decision HUD (action_hud.ts),
 * the phone page (play/main.ts) and the workbench (main.ts).
 *
 * Mirrors engine/include/ts/game_state.hpp (`cuban_missile_crisis_against`,
 * `can_pay_off_cuban_missile_crisis`), engine/src/ops.cpp (`execute_coup`) and
 * engine/src/state_machine.cpp (`offer_cuban_missile_payoff` and the coup-time payoff choice).
 */
import { CARDS_METADATA, MAP_METADATA } from "../metadata";
import { engineLayout } from "../engine/layout";
import { num } from "../html";
import { countryName, sideName, t } from "../i18n";
import { CountryNode, GameState, MicroAction } from "../types";

const cardIdByName = (name: string): number =>
  CARDS_METADATA.find(c => c.name === name)?.id ?? -1;
const countryIdByName = (name: string): number =>
  MAP_METADATA.countries.find(c => c.name === name)?.id ?? -1;

export const CMC_CARD_ID = cardIdByName("Cuban Missile Crisis");
export const CHE_CARD_ID = cardIdByName("Che");
export const ORTEGA_CARD_ID = cardIdByName("Ortega Elected in Nicaragua");

const WEST_GERMANY_ID = countryIdByName("West Germany");
const TURKEY_ID = countryIdByName("Turkey");
const CUBA_ID = countryIdByName("Cuba");

export interface CmcPayoffOption {
  id: number;
  /** Engine English country name (pass through `countryName(id, name)` for display). */
  name: string;
  stability: number;
  battleground: boolean;
  us: number;
  ussr: number;
  /** Payer's influence before removing 2. */
  current: number;
  /** Payer's influence after removing 2. */
  after: number;
  /** True when the payer currently controls the country and removing 2 breaks that control. */
  losesControl: boolean;
}

export interface CmcStatus {
  side: "US" | "USSR";
  /** Countries where `side` currently has >= 2 influence and may pay off CMC. */
  payers: CmcPayoffOption[];
  /** What the engine will do if `side` makes a coup right now:
   *  - "lose": 0 payers -> any coup immediately loses the game (CMC_SUICIDE_LOSS).
   *  - "auto": 1 payer -> any coup automatically removes 2 influence from payers[0] and clears CMC.
   *  - "choose": 2 payers (US with both WG and Turkey >= 2) -> engine opens a mandatory payoff choice. */
  coupOutcome: "lose" | "auto" | "choose";
}

function countryById(state: GameState, id: number): CountryNode | undefined {
  for (const c of Object.values(state.countries || {})) {
    if (num(c.id) === id) return c;
  }
  return undefined;
}

/** Build a payoff option if `side` has >= 2 influence in `countryId`, else null. */
export function cmcPayoffOption(state: GameState, side: "US" | "USSR", countryId: number): CmcPayoffOption | null {
  const c = countryById(state, countryId);
  if (!c) return null;
  const us = num(c.us_influence);
  const ussr = num(c.ussr_influence);
  const stability = num(c.stability);
  const current = side === "US" ? us : ussr;
  if (current < 2) return null;
  const after = current - 2;
  const opp = side === "US" ? ussr : us;
  const controlledBefore = c.controlled_by === side;
  const controlledAfter = after >= stability && after >= opp + stability;
  return {
    id: num(c.id),
    name: c.name,
    stability,
    battleground: !!c.battleground,
    us,
    ussr,
    current,
    after,
    losesControl: controlledBefore && !controlledAfter,
  };
}

/** Active Cuban Missile Crisis standing against `player`, or null when none applies to `player`. */
export function cmcStatus(state: GameState, player: string): CmcStatus | null {
  const flags = state.flags || [];
  if (player === "US" && flags.includes("CMC_ACTIVE_USSR")) {
    const payers = [WEST_GERMANY_ID, TURKEY_ID]
      .map(id => cmcPayoffOption(state, "US", id))
      .filter((x): x is CmcPayoffOption => x !== null);
    const coupOutcome = payers.length === 0 ? "lose" : payers.length === 1 ? "auto" : "choose";
    return { side: "US", payers, coupOutcome };
  }
  if (player === "USSR" && flags.includes("CMC_ACTIVE_US")) {
    const payers = [CUBA_ID]
      .map(id => cmcPayoffOption(state, "USSR", id))
      .filter((x): x is CmcPayoffOption => x !== null);
    const coupOutcome = payers.length === 0 ? "lose" : "auto";
    return { side: "USSR", payers, coupOutcome };
  }
  return null;
}

/**
 * Whether the current open decision is a Cuban Missile Crisis payoff prompt (`POINT_NODE` with
 * `resolving_card === CMC_CARD_ID`):
 *  - `mandatory: false`: optional offer at the head of the player's Action Round (`allow_early_stop`).
 *  - `mandatory: true`: coup-triggered choice between West Germany and Turkey (`!allow_early_stop`).
 */
export function cmcPayoffDecision(state: GameState): { side: "US" | "USSR"; mandatory: boolean } | null {
  const L = engineLayout();
  const ctx = state.decision_context;
  if (!L || !ctx || state.is_terminal) return null;
  if (num(ctx.decision_type) !== L.decision_types.POINT_NODE) return null;
  if (num(ctx.resolving_card || 0) !== CMC_CARD_ID) return null;
  const side = ctx.decision_player;
  if (side !== "US" && side !== "USSR") return null;
  const allowEarlyStop = !!(state.legal_actions?.allow_early_stop || ctx.allow_early_stop);
  return { side, mandatory: !allowEarlyStop };
}

/** Whether the current `POINT_NODE` decision is selecting a coup target (regular Ops, Junta, Tear Down, Che, Ortega). */
export function isCoupTargetDecision(state: GameState): boolean {
  const L = engineLayout();
  const ctx = state.decision_context;
  if (!L || !ctx || state.is_terminal) return false;
  if (num(ctx.decision_type) !== L.decision_types.POINT_NODE) return false;
  const resolving = num(ctx.resolving_card || 0);
  if (resolving === CHE_CARD_ID || resolving === ORTEGA_CARD_ID) return true;
  return resolving === 0 && ctx.op_mode === L.op_modes.COUP;
}

/**
 * Immediate Cuban Missile Crisis consequence of taking `action` in `state`, or null if none:
 *  - `autoPay`: couping `target` automatically removes 2 influence from `payer` to cancel CMC.
 *  - `mandatoryPay`: answering the coup-triggered CMC choice removes 2 influence from `payer` and rolls the coup.
 *  - `suicide`: couping `target` with no way to pay loses the game immediately.
 */
export type CmcActionConsequence =
  | { kind: "autoPay"; side: "US" | "USSR"; payer: CmcPayoffOption; targetId: number; targetName: string }
  | { kind: "mandatoryPay"; side: "US" | "USSR"; payer: CmcPayoffOption }
  | { kind: "suicide"; side: "US" | "USSR"; targetId: number; targetName: string };

export function cmcActionConsequence(state: GameState, action: MicroAction): CmcActionConsequence | null {
  const L = engineLayout();
  const ctx = state.decision_context;
  if (!L || !ctx || state.is_terminal) return null;
  if (num(action.decision_type) !== L.decision_types.POINT_NODE) return null;
  if ((action.flags ?? 0) & L.action_flags.CONFIRM_DONE) return null;
  const cid = num(action.primary_id);
  if (cid >= 84) return null;
  if (!(state.legal_actions?.valid_ids || []).map(num).includes(cid)) return null;

  const payoff = cmcPayoffDecision(state);
  if (payoff?.mandatory) {
    const payer = cmcPayoffOption(state, payoff.side, cid);
    return payer ? { kind: "mandatoryPay", side: payoff.side, payer } : null;
  }

  if (isCoupTargetDecision(state)) {
    const status = cmcStatus(state, ctx.decision_player);
    if (!status) return null;
    const target = countryById(state, cid);
    const targetName = target?.name ?? `#${cid}`;
    if (status.coupOutcome === "auto") {
      return { kind: "autoPay", side: status.side, payer: status.payers[0], targetId: cid, targetName };
    }
    if (status.coupOutcome === "lose") {
      return { kind: "suicide", side: status.side, targetId: cid, targetName };
    }
  }
  return null;
}

/** Plain-text confirmation message for `window.confirm` before a click that auto-pays, pays, or loses to CMC. */
export function cmcConfirmText(c: CmcActionConsequence): string {
  const side = sideName(c.side);
  if (c.kind === "suicide") {
    return t("hud:cmc.confirmSuicide", { target: countryName(c.targetId, c.targetName) });
  }
  const country = countryName(c.payer.id, c.payer.name);
  const base = { side, country, from: c.payer.current, to: c.payer.after };
  if (c.kind === "autoPay") {
    return t(c.payer.losesControl ? "hud:cmc.confirmAutoLosesControl" : "hud:cmc.confirmAuto", {
      ...base,
      target: countryName(c.targetId, c.targetName),
    });
  }
  return t(c.payer.losesControl ? "hud:cmc.confirmMandatoryLosesControl" : "hud:cmc.confirmMandatory", base);
}

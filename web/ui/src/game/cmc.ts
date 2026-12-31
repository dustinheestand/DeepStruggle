/**
 * Cuban Missile Crisis & thermonuclear-coup helpers, shared by the Decision HUD (action_hud.ts),
 * the phone page (play/main.ts) and the workbench (main.ts).
 *
 * Mirrors engine/include/ts/game_state.hpp (`cuban_missile_crisis_against`,
 * `can_pay_off_cuban_missile_crisis`, `cmc_coup_loses_immediately`) and engine/src/ops.cpp
 * (`coup_lowers_defcon`, `coup_loses_game`, `execute_coup`).
 *
 * Human seats play `obs_features::STRICT_CMC` (in `PERSON_RULES`): couping while Cuban Missile
 * Crisis stands against you never auto-removes influence and instead causes thermonuclear war
 * (`CMC_SUICIDE_LOSS`) immediately; the player must cancel CMC beforehand via the start-of-round
 * offer.
 */
import { CARDS_METADATA, MAP_METADATA } from "../metadata";
import { engineLayout } from "../engine/layout";
import { num } from "../html";
import { countryName, t } from "../i18n";
import { ConfirmModalSpec } from "../confirm_modal";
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
  /** Countries where `side` currently has >= 2 influence and may pay off CMC (at the start-of-round offer). */
  payers: CmcPayoffOption[];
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
    return { side: "US", payers };
  }
  if (player === "USSR" && flags.includes("CMC_ACTIVE_US")) {
    const payers = [CUBA_ID]
      .map(id => cmcPayoffOption(state, "USSR", id))
      .filter((x): x is CmcPayoffOption => x !== null);
    return { side: "USSR", payers };
  }
  return null;
}

/**
 * Whether the current open decision is a Cuban Missile Crisis payoff prompt (`POINT_NODE` with
 * `resolving_card === CMC_CARD_ID`):
 *  - `mandatory: false`: optional offer at the head of the player's Action Round (`allow_early_stop`).
 *  - `mandatory: true`: legacy mid-coup choice (only reachable when a seat does not play `STRICT_CMC`).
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

/** Whether a Battleground coup by `player` in `state` degrades DEFCON to 1 (loses the game). */
export function defconCoupLoses(state: GameState, player: string): boolean {
  if (num(state.defcon) > 2) return false;
  if (player === "US" && (state.flags || []).includes("NUCLEAR_SUBS_ACTIVE")) return false;
  return player === "US" || player === "USSR";
}

/**
 * Thermonuclear-war consequence of taking `action` in `state`, or null if none:
 *  - `cmcThermonuclear`: couping while Cuban Missile Crisis stands against the decider loses immediately.
 *  - `defconThermonuclear`: couping a Battleground at DEFCON <= 2 (without Nuclear Subs) drops DEFCON to 1.
 */
export type CmcActionConsequence =
  | { kind: "cmcThermonuclear"; side: "US" | "USSR"; targetId: number; targetName: string }
  | { kind: "defconThermonuclear"; side: "US" | "USSR"; defcon: number; targetId: number; targetName: string };

export function cmcActionConsequence(state: GameState, action: MicroAction): CmcActionConsequence | null {
  const L = engineLayout();
  const ctx = state.decision_context;
  if (!L || !ctx || state.is_terminal) return null;
  if (num(action.decision_type) !== L.decision_types.POINT_NODE) return null;
  if ((action.flags ?? 0) & L.action_flags.CONFIRM_DONE) return null;
  const cid = num(action.primary_id);
  if (cid >= 84) return null;
  if (!(state.legal_actions?.valid_ids || []).map(num).includes(cid)) return null;
  if (!isCoupTargetDecision(state)) return null;

  const side = ctx.decision_player;
  if (side !== "US" && side !== "USSR") return null;
  const target = countryById(state, cid);
  const targetName = target?.name ?? `#${cid}`;

  if (cmcStatus(state, side)) {
    return { kind: "cmcThermonuclear", side, targetId: cid, targetName };
  }
  if (target?.battleground && defconCoupLoses(state, side)) {
    return { kind: "defconThermonuclear", side, defcon: num(state.defcon), targetId: cid, targetName };
  }
  return null;
}

/** In-game confirmation modal spec before a coup that causes thermonuclear war and loses the game. */
export function cmcConfirmSpec(c: CmcActionConsequence): ConfirmModalSpec {
  const target = countryName(c.targetId, c.targetName);
  const body = c.kind === "cmcThermonuclear"
    ? t("hud:cmc.confirmCmcBody", { target })
    : t("hud:cmc.confirmDefconBody", { target, defcon: c.defcon });
  return {
    tone: "danger",
    eyebrow: t("hud:cmc.confirmEyebrow"),
    title: t("hud:cmc.confirmTitle"),
    body,
    okLabel: t("app:play.confirm.coupAndLose"),
    cancelLabel: t("app:play.confirm.cancel"),
  };
}

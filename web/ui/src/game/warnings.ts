/**
 * Nonlocal effect warnings, HUD callouts, and pre-move confirmation classifiers shared by
 * `action_hud.ts`, `play/main.ts`, `main.ts`, and `play/summary.ts`.
 *
 * Covers the cross-turn / off-card effects that are NOT printed on the card being played:
 * - Instant-loss traps: DEFCON-2 suicide Events/branches, held scoring card loss, Europe Control loss;
 * - Traps & forced plays: Quagmire / Bear Trap discard-and-roll, Missile Envy forced play;
 * - Nonlocal VP riders: "We Will Bury You" pending (across turns), Flower Power (+2 USSR per US war),
 *   Yuri & Samantha (+1 USSR per US coup), U-2 Incident (+1 USSR on UN Intervention Event);
 * - Active roll/Ops modifiers echoed in decision prompts: SALT, Death Squads, Iran-Contra,
 *   Nuclear Subs, and Vietnam Revolts conditional +1 SE Asia Ops;
 * - Blocked / prerequisite-missing Event explanations when `Resolve the Event` is omitted.
 *
 * Deliberately excludes Terrorism + Iranian Hostage Crisis and The China Card's own Asia bonus /
 * Formosan Resolution, which are printed directly on the cards being played.
 */
import { CARDS_METADATA, MAP_METADATA } from "../metadata";
import { engineLayout } from "../engine/layout";
import { num } from "../html";
import { cardName, sideName, t } from "../i18n";
import { ConfirmModalSpec } from "../confirm_modal";
import { GameState, MicroAction } from "../types";
import { CMC_CARD_ID, cmcActionConsequence, cmcConfirmSpec } from "./cmc";
import { noradActionConsequence, noradConfirmSpec, noradStepTriggered } from "./norad";

const cardId = (name: string): number => CARDS_METADATA.find(c => c.name === name)?.id ?? -1;
const CARD_SIDE = new Map(CARDS_METADATA.map(c => [c.id, c.side]));
const CARD_OPS = new Map(CARDS_METADATA.map(c => [c.id, c.ops]));
const SCORING_IDS = new Set(CARDS_METADATA.filter(c => c.name.endsWith("Scoring")).map(c => c.id));

export const EUROPE_SCORING_ID = cardId("Europe Scoring");
export const DUCK_AND_COVER_ID = cardId("Duck and Cover");
export const FIVE_YEAR_PLAN_ID = cardId("Five Year Plan");
export const SOCIALIST_GOV_ID = cardId("Socialist Governments");
export const KOREAN_WAR_ID = cardId("Korean War");
export const ARAB_ISRAELI_WAR_ID = cardId("Arab-Israeli War");
export const OLYMPIC_GAMES_ID = cardId("Olympic Games");
export const NATO_ID = cardId("NATO");
export const CIA_CREATED_ID = cardId("CIA Created");
export const INDO_PAKISTANI_WAR_ID = cardId("Indo-Pakistani War");
export const UN_INTERVENTION_ID = cardId("UN Intervention");
export const BRUSH_WAR_ID = cardId("Brush War");
export const QUAGMIRE_ID = cardId("Quagmire");
export const BEAR_TRAP_ID = cardId("Bear Trap");
export const SUMMIT_ID = cardId("Summit");
export const HOW_I_LEARNED_ID = cardId("How I Learned to Stop Worrying");
export const JUNTA_ID = cardId("Junta");
export const MISSILE_ENVY_ID = cardId("Missile Envy");
export const WE_WILL_BURY_YOU_ID = cardId("“We Will Bury You”");
export const WILLY_BRANDT_ID = cardId("Willy Brandt");
export const LONE_GUNMAN_ID = cardId("“Lone Gunman”");
export const GRAIN_SALES_ID = cardId("Grain Sales to Soviets");
export const MUSLIM_REV_ID = cardId("Muslim Revolution");
export const FLOWER_POWER_ID = cardId("Flower Power");
export const U2_INCIDENT_ID = cardId("U-2 Incident");
export const OPEC_ID = cardId("OPEC");
export const STAR_WARS_ID = cardId("Star Wars");
export const KAL_007_ID = cardId("Soviets Shoot Down KAL-007");
export const ORTEGA_ID = cardId("Ortega Elected in Nicaragua");
export const NORTH_SEA_OIL_ID = cardId("North Sea Oil");
export const WARGAMES_ID = cardId("Wargames");
export const SOLIDARITY_ID = cardId("Solidarity");
export const IRAN_IRAQ_WAR_ID = cardId("Iran-Iraq War");
export const YURI_AND_SAMANTHA_ID = cardId("Yuri and Samantha");
export const CHINA_CARD_ID = cardId("The China Card");

const DEFCON2_BG_IDS = new Set(
  MAP_METADATA.countries
    .filter(c => c.battleground && (c.region === "Africa" || c.region === "Central America" || c.region === "South America"))
    .map(c => c.id),
);
const CA_SA_BG_IDS = new Set(
  MAP_METADATA.countries
    .filter(c => c.battleground && (c.region === "Central America" || c.region === "South America"))
    .map(c => c.id),
);
const CUBA_ID = MAP_METADATA.countries.find(c => c.name === "Cuba")?.id ?? -1;

const WAR_CARD_IDS = new Set([
  KOREAN_WAR_ID,
  ARAB_ISRAELI_WAR_ID,
  INDO_PAKISTANI_WAR_ID,
  BRUSH_WAR_ID,
  IRAN_IRAQ_WAR_ID,
]);

const DEFCON_MINUS_1_EVENT_IDS = new Set([
  DUCK_AND_COVER_ID,
  WE_WILL_BURY_YOU_ID,
  KAL_007_ID,
]);

export function isScoringCard(id: number): boolean {
  return SCORING_IDS.has(id);
}

export function isWarCard(id: number): boolean {
  return WAR_CARD_IDS.has(id);
}

function hasFlag(state: GameState, flag: string): boolean {
  return (state.flags || []).includes(flag);
}

function isOpponentCard(card: number, player: string): boolean {
  const s = CARD_SIDE.get(card);
  return (player === "US" && s === "ussr") || (player === "USSR" && s === "us");
}

/** Action Rounds `side` has this turn (mirrors engine `StateMachine::action_rounds_this_turn`). */
export function roundsInTurn(s: Pick<GameState, "turn" | "flags" | "space">, side: "US" | "USSR"): number {
  if (s.turn <= 3) return 6;
  const other = side === "US" ? "USSR" : "US";
  const eighth = (side === "US" && (s.flags || []).includes("NORTH_SEA_OIL_ACTIVE"))
    || (s.space[side] >= 8 && s.space[other] < 8);
  return eighth ? 8 : 7;
}

/** Total public card count in `side`'s hand (known + hidden; excludes The China Card). */
export function handSizeOf(state: GameState, side: "US" | "USSR"): number {
  return (state.hands?.[side]?.length ?? 0) + (state.hidden_cards?.[side] ?? 0);
}

export interface CardParity {
  /** Total cards currently in `side`'s hand (visible + hidden, excluding The China Card). */
  hand: number;
  /** Mandatory regular plays left this turn for `side` (Headline if not yet removed + regular ARs 1..6/7). */
  regularLeft: number;
  /** Projected held cards at turn end under normal 1-card/AR play (`hand - regularLeft`; 1 = normal parity). */
  surplus: number;
  /** Cards below normal 1-card-hold parity (`Math.max(0, 1 - surplus)`): 0 = even/up, 1 = down 1 card (0 hold), 2+ = short ARs. */
  down: number;
  /** Whether `side` currently holds The China Card face up & playable. */
  hasPlayableChina: boolean;
}

/**
 * Exact turn card-count parity for `side` during HEADLINE and ACTION_ROUND, using only public
 * hand sizes (`handSizeOf`). Returns null during SETUP, GAME_OVER, or turn-end Space Box 6 discard.
 */
export function cardParityOf(state: GameState, side: "US" | "USSR"): CardParity | null {
  if (state.is_terminal) return null;
  const phase = state.current_phase_name || state.phase_name || "";
  if (phase !== "HEADLINE" && phase !== "ACTION_ROUND") return null;
  const ctx = state.decision_context;
  const L = engineLayout();
  const rCard = num(ctx?.resolving_card || 0);
  if (L && rCard === L.card_ids.EAGLE_BEAR_LANDED_DISCARD) return null;
  if (rCard === 111) return null; // fallback if layout not loaded

  const baseARs = num(state.turn) <= 3 ? 6 : 7;
  const hand = handSizeOf(state, side);
  const hasPlayableChina = state.china_card?.holder === side && !!state.china_card?.playable;
  let regularLeft = 0;

  if (phase === "HEADLINE") {
    const stage = num(state.headline_stage || 0);
    // Stage 0: neither headline has left hand yet (1 HL + baseARs). Stage >= 1: both already left hands.
    regularLeft = stage === 0 ? 1 + baseARs : baseARs;
  } else {
    const ar = Math.max(1, num(state.action_round || 1));
    const phasing = state.phasing_player;
    const pCard = num(ctx?.pending_op_card || 0);
    if (ar > baseARs) {
      // Optional 8th AR (North Sea Oil / Space Box 8). If the phasing side already discarded their AR8
      // card while resolving its Event, they intentionally spent their hold card — don't flag a deficit.
      if (side === phasing && pCard > 0 && pCard !== CHINA_CARD_ID && !(state.hands?.[side] || []).includes(pCard)) {
        return null;
      }
      regularLeft = 0;
    } else if (side === "US" && phasing === "USSR") {
      regularLeft = baseARs - ar + 1;
    } else if (side === "USSR" && phasing === "US") {
      regularLeft = baseARs - ar;
    } else if (side === phasing) {
      if (pCard === CHINA_CARD_ID) {
        regularLeft = baseARs - ar;
      } else if (pCard > 0) {
        // Card still in hand during SELECT_PLAY_MODE / Ops, or already removed during Event / Grain Sales.
        const stillInHand = (state.hands?.[side] || []).includes(pCard);
        regularLeft = stillInHand ? baseARs - ar + 1 : baseARs - ar;
      } else if (rCard > 0 && rCard !== CMC_CARD_ID) {
        // Mid-AR or end-of-AR event resolution (e.g. NORAD) after the AR card already left hand.
        regularLeft = baseARs - ar;
      } else {
        regularLeft = baseARs - ar + 1;
      }
    } else {
      regularLeft = Math.max(0, baseARs - ar + 1);
    }
  }

  const surplus = hand - regularLeft;
  const down = Math.max(0, 1 - surplus);
  return { hand, regularLeft, surplus, down, hasPlayableChina };
}

export type NorthSeaOilWarn = "noCard" | "needsChina";

/**
 * Non-null when the US is down a card and playing North Sea Oil for its Event won't yield a spare
 * card for Action Round 8 (or will require spending The China Card to use AR8).
 */
export function northSeaOilDownCardWarn(state: GameState, player: string): NorthSeaOilWarn | null {
  if (state.is_terminal || player !== "US") return null;
  if (hasFlag(state, "NORTH_SEA_OIL_ACTIVE")) return null;
  const p = cardParityOf(state, "US");
  if (!p || p.down < 1) return null;
  return p.hasPlayableChina && p.down === 1 ? "needsChina" : "noCard";
}

// ---- Traps, forced plays & start-of-round alerts ------------------------------------------------

export type ActiveTrap = "quagmire" | "bearTrap";

/** Whether `player` is currently trapped in Quagmire/Bear Trap on an Action Round card choice. */
export function activeTrap(state: GameState, player: string): ActiveTrap | null {
  const L = engineLayout();
  const ctx = state.decision_context;
  if (!L || !ctx || state.is_terminal) return null;
  if (state.current_phase_name !== "ACTION_ROUND") return null;
  if (num(ctx.decision_type) !== L.decision_types.SELECT_CARD || num(ctx.resolving_card || 0) !== 0) return null;
  if (player === "US" && hasFlag(state, "QUAGMIRE_ACTIVE")) return "quagmire";
  if (player === "USSR" && hasFlag(state, "BEAR_TRAP_ACTIVE")) return "bearTrap";
  return null;
}

/** Whether `cardId` in a trapped Action Round will be discarded for an escape roll (not played). */
export function isTrapDiscardChoice(state: GameState, player: string, cardIdNum: number): boolean {
  if (!activeTrap(state, player)) return false;
  if (cardIdNum <= 0 || isScoringCard(cardIdNum)) return false;
  return (state.legal_actions?.valid_ids || []).map(num).includes(cardIdNum);
}

/** Whether `player` must play Missile Envy for Ops on this Action Round. */
export function forcedMissileEnvy(state: GameState, player: string): boolean {
  const L = engineLayout();
  const ctx = state.decision_context;
  if (!L || !ctx || state.is_terminal) return false;
  if (state.current_phase_name !== "ACTION_ROUND") return false;
  if (num(ctx.decision_type) !== L.decision_types.SELECT_CARD || num(ctx.resolving_card || 0) !== 0) return false;
  return state.forced_card_player === player && num(state.forced_card_id) === MISSILE_ENVY_ID;
}

/** Whether "We Will Bury You" is currently pending against the US (persists across turn boundaries). */
export function weWillBuryYouPending(state: GameState, player: string): boolean {
  return !state.is_terminal && player === "US" && hasFlag(state, "WE_WILL_BURY_YOU_PENDING");
}

/** Whether US can still answer "We Will Bury You" on this AR by playing UN Intervention as its Event. */
export function usCanAnswerWeWillBuryYou(state: GameState): boolean {
  if (!weWillBuryYouPending(state, "US")) return false;
  if (state.current_phase_name !== "ACTION_ROUND") return false;
  const ctx = state.decision_context;
  const L = engineLayout();
  if (!L || !ctx) return false;
  const dType = num(ctx.decision_type);
  if (dType === L.decision_types.SELECT_CARD && num(ctx.resolving_card || 0) === 0) {
    if (activeTrap(state, "US")) return false;
    return (state.legal_actions?.valid_ids || []).map(num).includes(UN_INTERVENTION_ID);
  }
  if (dType === L.decision_types.SELECT_PLAY_MODE && num(ctx.pending_op_card) === UN_INTERVENTION_ID) {
    return (state.legal_actions?.valid_ids || []).map(num).includes(L.resolutions.EVENT);
  }
  return false;
}

export interface HeldScoringDanger {
  scoringCards: number;
  roundsLeft: number;
}

/** Non-null when `player` holds at least as many scoring cards as Action Rounds left this turn. */
export function heldScoringDanger(state: GameState, player: string): HeldScoringDanger | null {
  const L = engineLayout();
  const ctx = state.decision_context;
  if (!L || !ctx || state.is_terminal) return null;
  if (state.current_phase_name !== "ACTION_ROUND") return null;
  if (num(ctx.decision_type) !== L.decision_types.SELECT_CARD || num(ctx.resolving_card || 0) !== 0) return null;
  if (player !== "US" && player !== "USSR") return null;
  const hand = state.hands?.[player] || [];
  const scoringCards = hand.filter(id => isScoringCard(num(id))).length;
  if (scoringCards === 0) return null;
  const roundsLeft = Math.max(1, roundsInTurn(state, player) - num(state.action_round) + 1);
  return scoringCards >= roundsLeft ? { scoringCards, roundsLeft } : null;
}

/** True when playing/passing `cardId` leaves a scoring card unplayable before turn end (instant loss). */
export function wouldLoseToHeldScoring(state: GameState, player: string, cardIdNum: number): boolean {
  const danger = heldScoringDanger(state, player);
  if (!danger) return false;
  if (isScoringCard(cardIdNum)) return false;
  const valid = (state.legal_actions?.valid_ids || []).map(num);
  // Only warn if a scoring card is actually legal right now (i.e. avoidable).
  return valid.some(id => isScoringCard(id));
}

// ---- Nonlocal VP riders -------------------------------------------------------------------------

/** Whether Flower Power will charge USSR +2 VP if US plays `cardId` (for Ops or Event, not Space). */
export function flowerPowerApplies(state: GameState, player: string, cardIdNum: number): boolean {
  if (state.is_terminal || player !== "US") return false;
  if (!hasFlag(state, "FLOWER_POWER_ACTIVE")) return false;
  if (!isWarCard(cardIdNum)) return false;
  if (cardIdNum === ARAB_ISRAELI_WAR_ID && hasFlag(state, "CAMP_DAVID_PLAYED")) return false;
  return true;
}

/** Whether Yuri & Samantha will charge USSR +1 VP on a US coup attempt. */
export function yuriApplies(state: GameState, player: string): boolean {
  return !state.is_terminal && player === "US" && hasFlag(state, "YURI_AND_SAMANTHA_ACTIVE");
}

/** Whether U-2 Incident will charge USSR +1 VP when UN Intervention is played as an Event. */
export function u2Applies(state: GameState, cardIdNum: number): boolean {
  return !state.is_terminal && hasFlag(state, "U2_INCIDENT_ACTIVE") && cardIdNum === UN_INTERVENTION_ID;
}

// ---- DEFCON-2 suicide Events & Branches ---------------------------------------------------------

/** Whether `cardId`'s Event lowers DEFCON to 1 (immediate thermonuclear war loss) in `state`. */
export function eventDropsDefconTo1(state: GameState, cardIdNum: number): boolean {
  if (state.is_terminal || num(state.defcon) > 2) return false;
  return DEFCON_MINUS_1_EVENT_IDS.has(cardIdNum);
}

/** Whether choosing `branchId` on `resolvingCard` drops DEFCON to 1 and loses the game. */
export function branchDropsDefconTo1(state: GameState, resolvingCard: number, branchId: number): boolean {
  if (state.is_terminal) return false;
  const defcon = num(state.defcon);
  if (resolvingCard === OLYMPIC_GAMES_ID) return branchId === 1 && defcon <= 2;
  if (resolvingCard === SUMMIT_ID || resolvingCard === HOW_I_LEARNED_ID) return branchId === 1;
  return false;
}

export interface DefconSuicideCard {
  id: number;
  shortName: string;
  /** True when playing this card for Ops at DEFCON 2 loses the game on the current board. */
  lethalAtDefcon2: boolean;
  reason: string;
}

function hasBgInfluenceIn(state: GameState, side: "US" | "USSR", bgIds: Set<number>): boolean {
  for (const c of Object.values(state.countries || {})) {
    if (!bgIds.has(num(c.id))) continue;
    const inf = side === "US" ? num(c.us_influence) : num(c.ussr_influence);
    if (inf > 0) return true;
  }
  return false;
}

function hasCubaUsInfluence(state: GameState): boolean {
  for (const c of Object.values(state.countries || {})) {
    if (num(c.id) === CUBA_ID) return num(c.us_influence) > 0;
  }
  return false;
}

/**
 * Opponent-aligned DEFCON suicide cards visible in `side`'s hand (`state.hands[side]`, so calling on
 * a redacted state for the opponent only sees publicly revealed `HAND_<opp>_KNOWN` cards — never
 * leaks hidden hand contents).
 *
 * - USSR: Duck and Cover, KAL-007, Grain Sales to Soviets (US can return & coup), CIA Created,
 *   Star Wars (when US leads Space with a lethal discard), and Five Year Plan (when USSR also holds
 *   a lethal US DEFCON card).
 * - US: We Will Bury You, Lone Gunman, and Ortega Elected in Nicaragua (when US has influence in Cuba).
 */
export function defconSuicideCardsInHand(state: GameState, side: "US" | "USSR"): DefconSuicideCard[] {
  if (state.is_terminal) return [];
  const phase = state.current_phase_name || state.phase_name || "";
  if (phase === "SETUP" || phase === "GAME_OVER") return [];
  const hand = new Set((state.hands?.[side] || []).map(num));
  if (hand.size === 0) return [];
  const out: DefconSuicideCard[] = [];

  if (side === "USSR") {
    const usCoupsLower = !hasFlag(state, "NUCLEAR_SUBS_ACTIVE");
    const hasBgTarget = hasBgInfluenceIn(state, "USSR", DEFCON2_BG_IDS);
    const canUsCoupDrop = usCoupsLower && hasBgTarget;

    if (hand.has(DUCK_AND_COVER_ID)) {
      out.push({ id: DUCK_AND_COVER_ID, shortName: "Duck & Cover", lethalAtDefcon2: true, reason: "drops DEFCON by 1" });
    }
    if (hand.has(KAL_007_ID)) {
      out.push({ id: KAL_007_ID, shortName: "KAL-007", lethalAtDefcon2: true, reason: "drops DEFCON by 1" });
    }
    if (hand.has(GRAIN_SALES_ID)) {
      const otherLethal = hand.has(DUCK_AND_COVER_ID) || hand.has(KAL_007_ID) || (hand.has(CIA_CREATED_ID) && canUsCoupDrop);
      const lethal = canUsCoupDrop || otherLethal;
      out.push({
        id: GRAIN_SALES_ID,
        shortName: "Grain Sales",
        lethalAtDefcon2: lethal,
        reason: canUsCoupDrop ? "US can return it and coup a BG" : otherLethal ? "US can draw a DEFCON card from your hand" : "US can return it for a coup if you hold a CA/SA/Africa BG",
      });
    }
    if (hand.has(CIA_CREATED_ID)) {
      out.push({
        id: CIA_CREATED_ID,
        shortName: "CIA",
        lethalAtDefcon2: canUsCoupDrop,
        reason: canUsCoupDrop ? "US 1-Op BG coup on your AR" : "US 1-Op coup if you enter a CA/SA/Africa BG",
      });
    }
    if (hand.has(STAR_WARS_ID) && num(state.space?.US) > num(state.space?.USSR)) {
      const discards = new Set((state.discard_pile || []).map(num));
      const lethalDiscard = discards.has(DUCK_AND_COVER_ID) || discards.has(WE_WILL_BURY_YOU_ID)
        || discards.has(KAL_007_ID) || discards.has(HOW_I_LEARNED_ID)
        || (canUsCoupDrop && (discards.has(CIA_CREATED_ID) || discards.has(GRAIN_SALES_ID)))
        || (usCoupsLower && hasBgInfluenceIn(state, "USSR", CA_SA_BG_IDS) && discards.has(JUNTA_ID));
      if (lethalDiscard) {
        out.push({ id: STAR_WARS_ID, shortName: "Star Wars", lethalAtDefcon2: true, reason: "US leads Space with a DEFCON card in discard" });
      }
    }
    if (hand.has(FIVE_YEAR_PLAN_ID) && out.some(c => c.lethalAtDefcon2)) {
      out.push({ id: FIVE_YEAR_PLAN_ID, shortName: "Five Year Plan", lethalAtDefcon2: true, reason: "can randomly trigger a US DEFCON card in your hand" });
    }
  } else {
    const hasBgTarget = hasBgInfluenceIn(state, "US", DEFCON2_BG_IDS);
    if (hand.has(WE_WILL_BURY_YOU_ID)) {
      out.push({ id: WE_WILL_BURY_YOU_ID, shortName: "We Will Bury You", lethalAtDefcon2: true, reason: "drops DEFCON by 1" });
    }
    if (hand.has(LONE_GUNMAN_ID)) {
      out.push({
        id: LONE_GUNMAN_ID,
        shortName: "Lone Gunman",
        lethalAtDefcon2: hasBgTarget,
        reason: hasBgTarget ? "USSR 1-Op BG coup on your AR" : "USSR 1-Op coup if you enter a CA/SA/Africa BG",
      });
    }
    if (hand.has(ORTEGA_ID) && hasCubaUsInfluence(state)) {
      out.push({ id: ORTEGA_ID, shortName: "Ortega", lethalAtDefcon2: true, reason: "USSR free coup in Cuba on your AR" });
    }
  }
  return out;
}

/** Non-null when `cardIdNum` is currently a lethal DEFCON suicide play for `player` at DEFCON <= 2. */
export function defconSuicidePlayCard(state: GameState, player: string, cardIdNum: number): DefconSuicideCard | null {
  if (state.is_terminal || num(state.defcon) > 2) return null;
  if (player !== "US" && player !== "USSR") return null;
  const hit = defconSuicideCardsInHand(state, player).find(c => c.id === cardIdNum && c.lethalAtDefcon2);
  return hit ?? null;
}

export type PlayModeDanger = "defconEvent" | "defconOppEvent" | "defconSuicideOpp";

/** Whether selecting `modeName` on `pendingCardId` will lower DEFCON to 1 (immediate loss). */
export function playModeDanger(
  state: GameState,
  player: string,
  modeName: string,
  pendingCardId: number,
): PlayModeDanger | null {
  if (modeName === "SPACE") return null;
  if (eventDropsDefconTo1(state, pendingCardId)) {
    if (modeName === "EVENT") return "defconEvent";
    if (
      (modeName === "OPS_INFLUENCE" || modeName === "OPS_COUP" || modeName === "OPS_REALIGN") &&
      isOpponentCard(pendingCardId, player)
    ) {
      return "defconOppEvent";
    }
  }
  if (isOpponentCard(pendingCardId, player) && defconSuicidePlayCard(state, player, pendingCardId)) {
    return "defconSuicideOpp";
  }
  return null;
}

export type PlayModeVpWarn = "flowerPower" | "yuri" | "u2" | "weWillBuryYou" | "northSeaOilNoCard" | "northSeaOilChina";

/** Nonlocal VP-penalty and card-count warnings applicable to a `SELECT_PLAY_MODE` button. */
export function playModeVpWarns(
  state: GameState,
  player: string,
  modeName: string,
  pendingCardId: number,
): PlayModeVpWarn[] {
  const out: PlayModeVpWarn[] = [];
  if (modeName !== "SPACE" && flowerPowerApplies(state, player, pendingCardId)) {
    out.push("flowerPower");
  }
  if (modeName === "OPS_COUP" && yuriApplies(state, player)) {
    out.push("yuri");
  }
  if (modeName === "EVENT" && u2Applies(state, pendingCardId)) {
    out.push("u2");
  }
  if (
    modeName !== "EVENT" &&
    pendingCardId === UN_INTERVENTION_ID &&
    weWillBuryYouPending(state, player)
  ) {
    out.push("weWillBuryYou");
  }
  if (modeName === "EVENT" && pendingCardId === NORTH_SEA_OIL_ID) {
    const nso = northSeaOilDownCardWarn(state, player);
    if (nso === "noCard") out.push("northSeaOilNoCard");
    else if (nso === "needsChina") out.push("northSeaOilChina");
  }
  return out;
}

// ---- Blocked / prerequisite-missing Event explanations ------------------------------------------

/**
 * When `SELECT_PLAY_MODE` omits `EVENT` for `pendingCardId`, returns a localized explanation of
 * which active effect blocked it or which prerequisite is missing — or null if none applies.
 */
export function blockedEventReason(state: GameState, pendingCardId: number, validModeIds: number[]): string | null {
  const L = engineLayout();
  if (!L || validModeIds.includes(L.resolutions.EVENT)) return null;
  if (isScoringCard(pendingCardId) || pendingCardId === CHINA_CARD_ID) return null;
  if (pendingCardId === ARAB_ISRAELI_WAR_ID && hasFlag(state, "CAMP_DAVID_PLAYED")) {
    return t("hud:blocked.campDavid");
  }
  if (pendingCardId === SOCIALIST_GOV_ID && hasFlag(state, "IRON_LADY_PLAYED")) {
    return t("hud:blocked.ironLady");
  }
  if (pendingCardId === MUSLIM_REV_ID && hasFlag(state, "AWACS_PLAYED")) {
    return t("hud:blocked.awacs");
  }
  if (pendingCardId === OPEC_ID && hasFlag(state, "NORTH_SEA_OIL_PLAYED")) {
    return t("hud:blocked.northSeaOil");
  }
  if (pendingCardId === WILLY_BRANDT_ID && hasFlag(state, "TEAR_DOWN_THIS_WALL_PLAYED")) {
    return t("hud:blocked.tearDown");
  }
  if (pendingCardId === FLOWER_POWER_ID && hasFlag(state, "EVIL_EMPIRE_PLAYED")) {
    return t("hud:blocked.evilEmpire");
  }
  if (pendingCardId === NATO_ID && !hasFlag(state, "MARSHALL_PLAN_PLAYED") && !hasFlag(state, "WARSAW_PACT_PLAYED")) {
    return t("hud:blocked.nato");
  }
  if (pendingCardId === SOLIDARITY_ID && !hasFlag(state, "JOHN_PAUL_II_PLAYED")) {
    return t("hud:blocked.solidarity");
  }
  if (pendingCardId === WARGAMES_ID && num(state.defcon) !== 2) {
    return t("hud:blocked.wargames");
  }
  return null;
}

// ---- Active roll / Ops modifier callouts for HUD ------------------------------------------------

/** Plain Ops value of `cardId` for `player` without regional bonuses (Vietnam / China). */
function plainCardOps(state: GameState, player: string, cardIdNum: number): number {
  const base = CARD_OPS.get(cardIdNum) ?? 0;
  if (base <= 0) return 0;
  let mod = 0;
  if (player === "US") {
    if (hasFlag(state, "CONTAINMENT_ACTIVE")) mod += 1;
    if (hasFlag(state, "PURGE_US_ACTIVE")) mod -= 1;
  } else if (player === "USSR") {
    if (hasFlag(state, "BREZHNEV_DOCTRINE_ACTIVE")) mod += 1;
    if (hasFlag(state, "PURGE_USSR_ACTIVE")) mod -= 1;
  }
  return Math.max(1, Math.min(4, base + mod));
}

/** Active nonlocal modifiers relevant to the open Coup / Realign / Ops decision, as short strings. */
export function activeDecisionModifiers(
  state: GameState,
  player: string,
  kind: "playMode" | "opMode" | "coup" | "realign" | "influence",
): string[] {
  const out: string[] = [];
  const wantCoup = kind === "playMode" || kind === "opMode" || kind === "coup";
  const wantRealign = kind === "playMode" || kind === "opMode" || kind === "realign";
  const wantVietnam = kind === "opMode" || kind === "influence" || kind === "realign";

  if (wantCoup) {
    if (hasFlag(state, "SALT_ACTIVE")) out.push(t("hud:modifiers.salt"));
    if (hasFlag(state, "DEATH_SQUADS_US")) {
      out.push(t(player === "US" ? "hud:modifiers.deathSquadsPlus" : "hud:modifiers.deathSquadsMinus"));
    } else if (hasFlag(state, "DEATH_SQUADS_USSR")) {
      out.push(t(player === "USSR" ? "hud:modifiers.deathSquadsPlus" : "hud:modifiers.deathSquadsMinus"));
    }
    if (player === "US" && hasFlag(state, "NUCLEAR_SUBS_ACTIVE")) {
      out.push(t("hud:modifiers.nuclearSubs"));
    }
  }
  if (wantRealign && player === "US" && hasFlag(state, "IRAN_CONTRA_ACTIVE")) {
    out.push(t("hud:modifiers.iranContra"));
  }
  if (wantVietnam && player === "USSR" && hasFlag(state, "VIETNAM_REVOLTS_ACTIVE")) {
    const ctx = state.decision_context;
    const pendingCard = num(ctx?.pending_op_card || 0);
    const budget = num(ctx?.pending_ops_value || 0);
    // Exclude China Card (user asked not to warn on China Card) and only show while the +1 SE Asia bonus is still live.
    if (pendingCard !== CHINA_CARD_ID && (budget === 0 || budget > plainCardOps(state, "USSR", pendingCard))) {
      out.push(t("hud:modifiers.vietnamRevolts"));
    }
  }
  return out;
}

// ---- Pre-move confirmation specs (phone dry-run & workbench static) -----------------------------

function opponentWonTerminal(after: GameState, decider: string): boolean {
  if (!after.is_terminal) return false;
  if (decider === "US") return num(after.victory_points) < 0;
  if (decider === "USSR") return num(after.victory_points) > 0;
  return false;
}

function labelOfCard(id: number): string {
  const meta = CARDS_METADATA.find(c => c.id === id);
  return meta ? cardName(id, meta.name) : `#${id}`;
}

export interface StepConfirmInput {
  before: GameState;
  after: GameState;
  action: MicroAction;
  stepLabel: string;
  online: boolean;
  rolled: boolean;
  random: boolean;
  hadRandomDiscard: boolean;
}

/**
 * Engine-verified confirmation modal spec for `play/main.ts` `act()` after a dry-run step, or null
 * if no confirmation is needed. Merges secondary notices (e.g. die roll or Yuri +1 VP on top of
 * NORAD) into one single modal so the player never sees back-to-back popups.
 */
export function stepConfirmSpec(inp: StepConfirmInput): ConfirmModalSpec | null {
  const { before, after, action, stepLabel, online, rolled, random, hadRandomDiscard } = inp;
  const L = engineLayout();
  const ctx = before.decision_context;
  if (!L || !ctx) return null;
  const decider = ctx.decision_player;
  const dType = num(action.decision_type);
  const primary = num(action.primary_id);
  const confirmDone = !!((action.flags ?? 0) & L.action_flags.CONFIRM_DONE);

  // 1. Existing CMC / DEFCON-2 Battleground coup thermonuclear war warning.
  const cmcConseq = cmcActionConsequence(before, action);
  if (cmcConseq) return cmcConfirmSpec(cmcConseq);

  // 2. Any other move that directly causes DEFCON 1 thermonuclear loss for the decider
  //    (Duck and Cover, We Will Bury You, KAL-007, Olympic Games boycott, Summit/How I Learned -> 1,
  //    owed DEFCON event on the last Op, etc.), skipping random discards like Five Year Plan.
  if (!hadRandomDiscard && after.is_terminal && num(after.defcon) === 1 && opponentWonTerminal(after, decider)) {
    return {
      tone: "danger",
      eyebrow: t("hud:cmc.confirmEyebrow"),
      title: t("hud:cmc.confirmTitle"),
      body: t("hud:warn.defconEventLoss", { step: stepLabel }),
      okLabel: t("app:play.confirm.loseAnyway"),
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  // 2b. Playing a lethal opponent DEFCON suicide card (CIA Created, Lone Gunman, Grain Sales,
  //     Ortega with US in Cuba, Star Wars with lethal discard, Five Year Plan with US DEFCON card)
  //     in any non-Space mode at DEFCON 2 (where the opponent's follow-up coup drops DEFCON to 1).
  if (
    dType === L.decision_types.SELECT_PLAY_MODE &&
    !confirmDone &&
    primary !== L.resolutions.SPACE
  ) {
    const pendingId = num(ctx.pending_op_card);
    const suicide = isOpponentCard(pendingId, decider) ? defconSuicidePlayCard(before, decider, pendingId) : null;
    if (suicide) {
      return {
        tone: "danger",
        eyebrow: t("hud:cmc.confirmEyebrow"),
        title: t("hud:cmc.confirmTitle"),
        body: t("hud:warn.defconSuicideBody", {
          defcon: num(before.defcon),
          card: labelOfCard(pendingId),
          reason: suicide.reason,
        }),
        okLabel: t("app:play.confirm.loseAnyway"),
        cancelLabel: t("app:play.confirm.cancel"),
      };
    }
  }

  // 3. Europe Scoring when the opponent Controls Europe -> immediate loss.
  if (
    !hadRandomDiscard &&
    after.is_terminal &&
    hasFlag(after, "EUROPE_CONTROL_WIN") &&
    !hasFlag(before, "EUROPE_CONTROL_WIN") &&
    opponentWonTerminal(after, decider)
  ) {
    return {
      tone: "danger",
      eyebrow: t("hud:warn.europeLossEyebrow"),
      title: t("hud:cmc.confirmTitle"),
      body: t("hud:warn.europeLossBody", { opponent: sideName(decider === "US" ? "USSR" : "US") }),
      okLabel: t("app:play.confirm.loseAnyway"),
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  // 4. Held Scoring Card loss (playing a non-scoring card when scoring cards >= Action Rounds left,
  //    or finishing the turn while still holding a scoring card).
  const heldAtCard = dType === L.decision_types.SELECT_CARD && num(ctx.resolving_card || 0) === 0
    && wouldLoseToHeldScoring(before, decider, confirmDone ? 0 : primary);
  const heldAtTurnEnd = !hadRandomDiscard && after.is_terminal && hasFlag(after, "HELD_SCORING_LOSS")
    && opponentWonTerminal(after, decider);
  if (heldAtCard || heldAtTurnEnd) {
    return {
      tone: "danger",
      eyebrow: t("hud:warn.heldScoringEyebrow"),
      title: t("hud:cmc.confirmTitle"),
      body: t("hud:warn.heldScoringBody"),
      okLabel: t("app:play.confirm.loseAnyway"),
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  const revealNote = online && random
    ? t("app:play.confirmRevealNote", {
        what: rolled ? t("app:play.revealsDie") : t("app:play.revealsCards"),
        step: stepLabel,
      })
    : undefined;
  const okWithReveal = online && random
    ? (rolled ? t("app:play.confirm.rollAndContinue") : t("app:play.confirm.revealAndContinue"))
    : t("app:play.confirm.continue");

  // Detect nonlocal VP riders triggered on this exact step.
  const yuriStep = yuriApplies(before, decider) && dType === L.decision_types.POINT_NODE && !confirmDone
    && after.die_roll?.type === "COUP";
  const vpDelta = num(after.victory_points) - num(before.victory_points);

  // 5. NORAD triggered (merge Yuri +1 VP and/or online die-roll note cleanly into the subnote).
  if (noradStepTriggered(before, after, hadRandomDiscard)) {
    const notes: string[] = [];
    if (yuriStep) notes.push(t("hud:warn.yuriShort"));
    if (revealNote) notes.push(revealNote);
    return noradConfirmSpec({
      note: notes.length ? notes.join(" ") : undefined,
      okLabel: okWithReveal,
    });
  }

  // 6. Nonlocal VP penalties (Flower Power, Yuri & Samantha, U-2 Incident, avoidable We Will Bury You).
  // 6a. Avoidable "We Will Bury You" (+3 VP USSR) — only warn when US actually has UN Intervention playable!
  if (
    !hadRandomDiscard &&
    usCanAnswerWeWillBuryYou(before) &&
    !hasFlag(after, "WE_WILL_BURY_YOU_PENDING") &&
    vpDelta <= -3
  ) {
    return {
      tone: "reveal",
      eyebrow: t("hud:warn.wwbyEyebrow"),
      title: t("hud:warn.wwbyTitle"),
      body: t("hud:warn.wwbyBody"),
      ...(revealNote ? { note: revealNote } : {}),
      okLabel: okWithReveal,
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  // 6b. Flower Power (+2 VP USSR) when US plays a War card (for Ops, Event, Headline, or Star Wars).
  const fpOnPlayMode = dType === L.decision_types.SELECT_PLAY_MODE && !confirmDone
    && primary !== L.resolutions.SPACE
    && flowerPowerApplies(before, decider, num(ctx.pending_op_card));
  const fpOnCardChoice = dType === L.decision_types.SELECT_CARD && !confirmDone
    && (before.current_phase_name === "HEADLINE" || num(ctx.resolving_card || 0) === STAR_WARS_ID)
    && flowerPowerApplies(before, decider, primary);
  if (fpOnPlayMode || fpOnCardChoice) {
    const warId = fpOnPlayMode ? num(ctx.pending_op_card) : primary;
    return {
      tone: "reveal",
      eyebrow: t("hud:warn.flowerPowerEyebrow"),
      title: t("hud:warn.flowerPowerTitle"),
      body: t("hud:warn.flowerPowerBody", { card: labelOfCard(warId) }),
      ...(revealNote ? { note: revealNote } : {}),
      okLabel: okWithReveal,
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  // 6c. Yuri and Samantha (+1 VP USSR) on a US coup attempt.
  if (yuriStep) {
    return {
      tone: "reveal",
      eyebrow: t("hud:warn.yuriEyebrow"),
      title: t("hud:warn.yuriTitle"),
      body: t("hud:warn.yuriBody", { step: stepLabel }),
      ...(revealNote ? { note: revealNote } : {}),
      okLabel: okWithReveal,
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  // 6d. U-2 Incident (+1 VP USSR) when playing UN Intervention as an Event.
  if (
    dType === L.decision_types.SELECT_PLAY_MODE &&
    !confirmDone &&
    primary === L.resolutions.EVENT &&
    u2Applies(before, num(ctx.pending_op_card))
  ) {
    return {
      tone: "reveal",
      eyebrow: t("hud:warn.u2Eyebrow"),
      title: t("hud:warn.u2Title"),
      body: t("hud:warn.u2Body"),
      ...(revealNote ? { note: revealNote } : {}),
      okLabel: okWithReveal,
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  // 6e. North Sea Oil for Event (or Headline) when US is down a card (no spare card for AR8).
  const nsoOnPlayMode = dType === L.decision_types.SELECT_PLAY_MODE && !confirmDone
    && primary === L.resolutions.EVENT && num(ctx.pending_op_card) === NORTH_SEA_OIL_ID;
  const nsoOnHeadline = dType === L.decision_types.SELECT_CARD && !confirmDone
    && before.current_phase_name === "HEADLINE" && primary === NORTH_SEA_OIL_ID;
  if (nsoOnPlayMode || nsoOnHeadline) {
    const nso = northSeaOilDownCardWarn(before, decider);
    const p = nso ? cardParityOf(before, "US") : null;
    if (nso && p) {
      return {
        tone: "reveal",
        eyebrow: t("hud:warn.northSeaOilEyebrow"),
        title: t(nso === "needsChina" ? "hud:warn.northSeaOilChinaTitle" : "hud:warn.northSeaOilNoCardTitle"),
        body: t(nso === "needsChina" ? "hud:warn.northSeaOilChinaBody" : "hud:warn.northSeaOilNoCardBody", {
          hand: p.hand,
          regular: p.regularLeft,
        }),
        ...(revealNote ? { note: revealNote } : {}),
        okLabel: okWithReveal,
        cancelLabel: t("app:play.confirm.cancel"),
      };
    }
  }

  // 7. Online die roll / unseen card reveal.
  if (online && random) {
    return {
      tone: "reveal",
      eyebrow: rolled ? t("app:play.confirm.dieEyebrow") : t("app:play.confirm.cardsEyebrow"),
      title: stepLabel,
      body: rolled ? t("app:play.confirm.dieBody") : t("app:play.confirm.cardsBody"),
      okLabel: rolled ? t("app:play.confirm.rollDie") : t("app:play.confirm.revealCards"),
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  return null;
}

/**
 * Static pre-action confirmation spec for the desktop workbench (`main.ts` online games), where
 * moves aren't dry-run first.
 */
export function staticConfirmSpec(state: GameState, action: MicroAction): ConfirmModalSpec | null {
  const L = engineLayout();
  const ctx = state.decision_context;
  if (!L || !ctx || state.is_terminal) return null;
  const cmcConseq = cmcActionConsequence(state, action);
  if (cmcConseq) return cmcConfirmSpec(cmcConseq);

  const decider = ctx.decision_player;
  const dType = num(action.decision_type);
  const primary = num(action.primary_id);
  const confirmDone = !!((action.flags ?? 0) & L.action_flags.CONFIRM_DONE);

  // DEFCON-1 suicide via Event, Branch, or lethal opponent DEFCON suicide card in non-Space mode.
  if (
    (dType === L.decision_types.SELECT_PLAY_MODE && !confirmDone && primary === L.resolutions.EVENT && eventDropsDefconTo1(state, num(ctx.pending_op_card))) ||
    (dType === L.decision_types.CHOOSE_BRANCH && !confirmDone && branchDropsDefconTo1(state, num(ctx.resolving_card || ctx.pending_op_card), primary))
  ) {
    const cid = num(ctx.resolving_card || ctx.pending_op_card);
    return {
      tone: "danger",
      eyebrow: t("hud:cmc.confirmEyebrow"),
      title: t("hud:cmc.confirmTitle"),
      body: t("hud:warn.defconEventLoss", { step: labelOfCard(cid) }),
      okLabel: t("app:play.confirm.loseAnyway"),
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }
  if (dType === L.decision_types.SELECT_PLAY_MODE && !confirmDone && primary !== L.resolutions.SPACE) {
    const pendingId = num(ctx.pending_op_card);
    const suicide = isOpponentCard(pendingId, decider) ? defconSuicidePlayCard(state, decider, pendingId) : null;
    if (suicide) {
      return {
        tone: "danger",
        eyebrow: t("hud:cmc.confirmEyebrow"),
        title: t("hud:cmc.confirmTitle"),
        body: t("hud:warn.defconSuicideBody", {
          defcon: num(state.defcon),
          card: labelOfCard(pendingId),
          reason: suicide.reason,
        }),
        okLabel: t("app:play.confirm.loseAnyway"),
        cancelLabel: t("app:play.confirm.cancel"),
      };
    }
  }

  // Held Scoring Card loss.
  if (dType === L.decision_types.SELECT_CARD && num(ctx.resolving_card || 0) === 0 && wouldLoseToHeldScoring(state, decider, confirmDone ? 0 : primary)) {
    return {
      tone: "danger",
      eyebrow: t("hud:warn.heldScoringEyebrow"),
      title: t("hud:cmc.confirmTitle"),
      body: t("hud:warn.heldScoringBody"),
      okLabel: t("app:play.confirm.loseAnyway"),
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  // NORAD trigger.
  if (noradActionConsequence(state, action)) {
    return noradConfirmSpec();
  }

  // Flower Power.
  if (
    dType === L.decision_types.SELECT_PLAY_MODE &&
    !confirmDone &&
    primary !== L.resolutions.SPACE &&
    flowerPowerApplies(state, decider, num(ctx.pending_op_card))
  ) {
    return {
      tone: "reveal",
      eyebrow: t("hud:warn.flowerPowerEyebrow"),
      title: t("hud:warn.flowerPowerTitle"),
      body: t("hud:warn.flowerPowerBody", { card: labelOfCard(num(ctx.pending_op_card)) }),
      okLabel: t("app:play.confirm.continue"),
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  // U-2 Incident on UN Intervention Event.
  if (
    dType === L.decision_types.SELECT_PLAY_MODE &&
    !confirmDone &&
    primary === L.resolutions.EVENT &&
    u2Applies(state, num(ctx.pending_op_card))
  ) {
    return {
      tone: "reveal",
      eyebrow: t("hud:warn.u2Eyebrow"),
      title: t("hud:warn.u2Title"),
      body: t("hud:warn.u2Body"),
      okLabel: t("app:play.confirm.continue"),
      cancelLabel: t("app:play.confirm.cancel"),
    };
  }

  // North Sea Oil Event / Headline while down a card.
  const nsoStatic = (
    (dType === L.decision_types.SELECT_PLAY_MODE && !confirmDone && primary === L.resolutions.EVENT && num(ctx.pending_op_card) === NORTH_SEA_OIL_ID) ||
    (dType === L.decision_types.SELECT_CARD && !confirmDone && state.current_phase_name === "HEADLINE" && primary === NORTH_SEA_OIL_ID)
  ) ? northSeaOilDownCardWarn(state, decider) : null;
  if (nsoStatic) {
    const p = cardParityOf(state, "US");
    if (p) {
      return {
        tone: "reveal",
        eyebrow: t("hud:warn.northSeaOilEyebrow"),
        title: t(nsoStatic === "needsChina" ? "hud:warn.northSeaOilChinaTitle" : "hud:warn.northSeaOilNoCardTitle"),
        body: t(nsoStatic === "needsChina" ? "hud:warn.northSeaOilChinaBody" : "hud:warn.northSeaOilNoCardBody", {
          hand: p.hand,
          regular: p.regularLeft,
        }),
        okLabel: t("app:play.confirm.continue"),
        cancelLabel: t("app:play.confirm.cancel"),
      };
    }
  }

  return null;
}

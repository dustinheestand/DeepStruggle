/**
 * Pure board-intelligence helpers for the phone page (play.html) — no DOM, testable under Node:
 *
 * - Layer 1 State Alarms (`computeStateAlarms`): strictly bounded (0–4) active-right-now structural
 *   alerts, symmetric between defensive threats and offensive opportunities (unmet active
 *   conditional effects like NORAD Canada / Formosan Taiwan, late-turn Mil Ops shortfall, symmetric
 *   live-region Control/Domination cliffs, and symmetric face-up China Card exposure).
 * - Conditional effect status (`conditionalEffectStatus`) and inline country badges
 *   (`countryContextTags`) for NORAD, Formosan Resolution, and China Card exposure.
 * - Promoted non-battlegrounds (`promotedNonBgsForRegion`) for the 6-band Battleground Strips.
 * - Layer 2 Scan Lenses (`computeLens`):
 *   - `fragile`: strictly actionable for the viewing player (`me`) — empty/uncontrolled/contested or
 *     enemy exact-stability BGs ONLY when `me` can act (via adjacency, legal non-suicidal coup, or
 *     a card in `me`'s hand / face-up China Card), and `me`'s own exact-stability BGs ONLY when
 *     `me` can reinforce them AND the opponent can actually attack them (adjacency, legal coup,
 *     face-up China Card, or a live threat card).
 *   - `cards`: unseen/held card exposures strictly respecting player fog-of-war.
 *   - `turn`: cumulative per-country deltas during the current turn.
 * - Replay / turn-scrubber bookmarks (`turnBookmarks`, `turnCountryDeltas`).
 */
import { CARDS_METADATA, MAP_METADATA } from "../metadata";
import { ReplayStep } from "../replay_controls";
import { CountryNode, GameState, RegionScores } from "../types";
import { ABBR } from "./region_map";
import { REGIONS, SCORING_CARDS, Side, cardWhere, countriesById, roundsIn } from "./summary";
import { cardParityOf, defconSuicideCardsInHand } from "../game/warnings";

const CARD_BY_NAME = new Map(CARDS_METADATA.map(c => [c.name, c]));
const COUNTRY_BY_NAME = new Map(MAP_METADATA.countries.map(c => [c.name, c]));
const COUNTRY_BY_ID = new Map(MAP_METADATA.countries.map(c => [c.id, c]));
const SLOT_BY_REGION = new Map(REGIONS.map(r => [r.name, r.slot]));

const cardId = (name: string): number => CARD_BY_NAME.get(name)?.id ?? -1;
const countryId = (name: string): number => COUNTRY_BY_NAME.get(name)?.id ?? -1;

export const CANADA_ID = countryId("Canada");
export const UK_ID = countryId("United Kingdom");
export const FRANCE_ID = countryId("France");
export const WEST_GERMANY_ID = countryId("West Germany");
export const EAST_GERMANY_ID = countryId("East Germany");
export const ITALY_ID = countryId("Italy");
export const POLAND_ID = countryId("Poland");
export const ROMANIA_ID = countryId("Romania");
export const ISRAEL_ID = countryId("Israel");
export const JORDAN_ID = countryId("Jordan");
export const EGYPT_ID = countryId("Egypt");
export const IRAN_ID = countryId("Iran");
export const IRAQ_ID = countryId("Iraq");
export const LIBYA_ID = countryId("Libya");
export const SAUDI_ARABIA_ID = countryId("Saudi Arabia");
export const SYRIA_ID = countryId("Syria");
export const GULF_STATES_ID = countryId("Gulf States");
export const SUDAN_ID = countryId("Sudan");
export const PAKISTAN_ID = countryId("Pakistan");
export const INDIA_ID = countryId("India");
export const THAILAND_ID = countryId("Thailand");
export const VIETNAM_ID = countryId("Vietnam");
export const SOUTH_KOREA_ID = countryId("South Korea");
export const NORTH_KOREA_ID = countryId("North Korea");
export const JAPAN_ID = countryId("Japan");
export const TAIWAN_ID = countryId("Taiwan");
export const ANGOLA_ID = countryId("Angola");
export const NIGERIA_ID = countryId("Nigeria");
export const ZAIRE_ID = countryId("Zaire");
export const SOUTH_AFRICA_ID = countryId("South Africa");
export const CUBA_ID = countryId("Cuba");
export const NICARAGUA_ID = countryId("Nicaragua");
export const PANAMA_ID = countryId("Panama");
export const VENEZUELA_ID = countryId("Venezuela");
export const CHILE_ID = countryId("Chile");
export const ARGENTINA_ID = countryId("Argentina");

const CID_SOCIALIST_GOV = cardId("Socialist Governments");
const CID_FIDEL = cardId("Fidel");
const CID_VIETNAM_REVOLTS = cardId("Vietnam Revolts");
const CID_BLOCKADE = cardId("Blockade");
const CID_KOREAN_WAR = cardId("Korean War");
const CID_ROMANIAN_ABDICATION = cardId("Romanian Abdication");
const CID_ARAB_ISRAELI_WAR = cardId("Arab-Israeli War");
const CID_COMECON = cardId("Comecon");
const CID_NASSER = cardId("Nasser");
const CID_WARSAW_PACT = cardId("Warsaw Pact Formed");
const CID_DE_GAULLE = cardId("De Gaulle Leads France");
const CID_TRUMAN = cardId("Truman Doctrine");
const CID_MARSHALL_PLAN = cardId("Marshall Plan");
const CID_INDO_PAK = cardId("Indo-Pakistani War");
const CID_US_JAPAN = cardId("US/Japan Mutual Defense Pact");
const CID_SUEZ_CRISIS = cardId("Suez Crisis");
const CID_EE_UNREST = cardId("East European Unrest");
const CID_DECOLONIZATION = cardId("Decolonization");
const CID_DESTALINIZATION = cardId("De-Stalinization");
const CID_FORMOSAN = cardId("Formosan Resolution");
const CID_BRUSH_WAR = cardId("Brush War");
const CID_JUNTA = cardId("Junta");
const CID_PORTUGUESE_EMPIRE = cardId("Portuguese Empire Crumbles");
const CID_SOUTH_AFRICAN_UNREST = cardId("South African Unrest");
const CID_ALLENDE = cardId("Allende");
const CID_WILLY_BRANDT = cardId("Willy Brandt");
const CID_MUSLIM_REV = cardId("Muslim Revolution");
const CID_OPEC = cardId("OPEC");
const CID_COLONIAL_REAR_GUARDS = cardId("Colonial Rear Guards");
const CID_PANAMA_CANAL = cardId("Panama Canal Returned");
const CID_CAMP_DAVID = cardId("Camp David Accords");
const CID_PUPPET_GOV = cardId("Puppet Governments");
const CID_JOHN_PAUL = cardId("John Paul II Elected Pope");
const CID_OAS = cardId("OAS Founded");
const CID_SADAT = cardId("Sadat Expels Soviets");
const CID_VOA = cardId("The Voice of America");
const CID_LIBERATION_THEOLOGY = cardId("Liberation Theology");
const CID_IRANIAN_HOSTAGE = cardId("Iranian Hostage Crisis");
const CID_IRON_LADY = cardId("The Iron Lady");
const CID_REAGAN_LIBYA = cardId("Reagan Bombs Libya");
const CID_REFORMER = cardId("The Reformer");
const CID_ORTEGA = cardId("Ortega Elected in Nicaragua");
const CID_TEAR_DOWN = cardId("Tear Down this Wall");
const CID_PERSHING = cardId("Pershing II Deployed");
const CID_SOLIDARITY = cardId("Solidarity");
const CID_IRAN_IRAQ = cardId("Iran-Iraq War");
const CID_SPECIAL_REL = cardId("Special Relationship");
const CID_NORAD = cardId("NORAD");
const CID_AWACS = cardId("AWACS Sale to Saudis");

const NEIGHBOUR_IDS: ReadonlyMap<number, readonly number[]> = (() => {
  const m = new Map<number, number[]>();
  for (const c of MAP_METADATA.countries) {
    const ids: number[] = [];
    for (const name of c.neighbours) {
      const o = COUNTRY_BY_NAME.get(name);
      if (o) ids.push(o.id);
    }
    m.set(c.id, ids);
  }
  return m;
})();

const MUSLIM_REV_IDS = [SUDAN_ID, IRAN_ID, IRAQ_ID, EGYPT_ID, LIBYA_ID, SAUDI_ARABIA_ID, SYRIA_ID, JORDAN_ID].filter(x => x >= 0);
const OPEC_IDS = [EGYPT_ID, IRAN_ID, LIBYA_ID, SAUDI_ARABIA_ID, IRAQ_ID, VENEZUELA_ID, GULF_STATES_ID].filter(x => x >= 0);
const ASIA_BG_PRIORITY = [THAILAND_ID, PAKISTAN_ID, INDIA_ID, SOUTH_KOREA_ID, NORTH_KOREA_ID, JAPAN_ID].filter(x => x >= 0);

function opp(side: Side): Side {
  return side === "US" ? "USSR" : "US";
}

function hasFlag(s: GameState, flag: string): boolean {
  return (s.flags || []).includes(flag);
}

export function sideInf(node: CountryNode | undefined, side: Side): number {
  if (!node) return 0;
  return side === "US" ? (node.us_influence ?? 0) : (node.ussr_influence ?? 0);
}

/** Control margin for `side`: >= 0 means controlled (0 = exact stability, > 0 = overcontrolled). */
export function controlMargin(node: CountryNode | undefined, countryIdNum: number, side: Side): number {
  const meta = COUNTRY_BY_ID.get(countryIdNum);
  if (!meta) return -99;
  const mine = sideInf(node, side);
  const theirs = sideInf(node, opp(side));
  return mine - theirs - meta.stability;
}

/** Ops needed for `side` to establish control of `countryIdNum` right now. */
export function needToControl(node: CountryNode | undefined, countryIdNum: number, side: Side): number {
  return Math.max(0, -controlMargin(node, countryIdNum, side));
}

/** Whether `countryIdNum` is currently a Battleground (including US-controlled Taiwan under Formosan). */
export function isEffectiveBattleground(state: GameState, byId: Map<number, CountryNode>, countryIdNum: number): boolean {
  const meta = COUNTRY_BY_ID.get(countryIdNum);
  if (!meta) return false;
  if (meta.battleground) return true;
  if (countryIdNum === TAIWAN_ID && hasFlag(state, "FORMOSAN_RESOLUTION_ACTIVE")) {
    return byId.get(TAIWAN_ID)?.controlled_by === "US";
  }
  return false;
}

/** Whether Chernobyl currently blocks USSR Ops influence placement in `region`. */
function chernobylBlocks(state: GameState, side: Side, region: string): boolean {
  if (side !== "USSR" || !hasFlag(state, "CHERNOBYL_ACTIVE")) return false;
  const slot = SLOT_BY_REGION.get(region);
  return slot !== undefined && state.chernobyl_region === slot;
}

/** Whether `side` currently has Ops placement access into `countryIdNum` (present, adjacent, or superpower-adjacent). */
export function hasPlacementAccess(byId: Map<number, CountryNode>, countryIdNum: number, side: Side, state?: GameState): boolean {
  const meta = COUNTRY_BY_ID.get(countryIdNum);
  if (!meta) return false;
  if (state && chernobylBlocks(state, side, meta.region)) return false;
  if (sideInf(byId.get(countryIdNum), side) > 0) return true;
  if ((side === "US" && meta.superpower_adjacent === "USA") || (side === "USSR" && meta.superpower_adjacent === "USSR")) {
    return true;
  }
  for (const nid of NEIGHBOUR_IDS.get(countryIdNum) || []) {
    if (sideInf(byId.get(nid), side) > 0) return true;
  }
  return false;
}

/**
 * Whether `actor` can conduct a legal, non-suicidal Ops coup in `countryIdNum` at the current
 * DEFCON and active flags (ignoring Cuban Missile Crisis cancellation edge cases).
 */
export function canLegallyCoup(state: GameState, byId: Map<number, CountryNode>, countryIdNum: number, actor: Side): boolean {
  const meta = COUNTRY_BY_ID.get(countryIdNum);
  if (!meta) return false;
  const node = byId.get(countryIdNum);
  const enemy = opp(actor);
  // Must have opponent influence to coup.
  if (sideInf(node, enemy) <= 0) return false;
  // Cuban Missile Crisis makes coups suicidal unless paid off first (CMC_ACTIVE_USSR targets US; CMC_ACTIVE_US targets USSR).
  if ((actor === "US" && hasFlag(state, "CMC_ACTIVE_USSR")) || (actor === "USSR" && hasFlag(state, "CMC_ACTIVE_US"))) {
    return false;
  }
  const defcon = state.defcon ?? 5;
  if (meta.region === "Europe" && defcon < 5) return false;
  if (meta.region === "Asia" && defcon < 4) return false;
  if (meta.region === "Middle East" && defcon < 3) return false;
  if (defcon <= 1) return false;
  // Battleground coup at DEFCON 2 loses the game unless US has Nuclear Subs.
  if (defcon === 2 && meta.battleground && !(actor === "US" && hasFlag(state, "NUCLEAR_SUBS_ACTIVE"))) {
    return false;
  }
  // NATO protects US-controlled European countries from USSR coups (unless De Gaulle / Willy Brandt).
  if (actor === "USSR" && meta.region === "Europe" && node?.controlled_by === "US" && hasFlag(state, "NATO_ACTIVE")) {
    const frOpen = countryIdNum === FRANCE_ID && hasFlag(state, "NATO_CANCELED_FRANCE");
    const wgOpen = countryIdNum === WEST_GERMANY_ID
      && (hasFlag(state, "WILLY_BRANDT_PLAYED") || hasFlag(state, "NATO_CANCELED_WEST_GERMANY"));
    if (!frOpen && !wgOpen) return false;
  }
  // US/Japan Mutual Defense Pact protects Japan from USSR coups.
  if (actor === "USSR" && countryIdNum === JAPAN_ID && hasFlag(state, "US_JAPAN_PACT_ACTIVE")) {
    return false;
  }
  return true;
}

/**
 * Asian battlegrounds controlled by `defender` at exact stability (0 overcontrol) while `attacker`
 * holds The China Card face-up & playable and has placement access (prioritizing Thailand & Pakistan).
 */
export function chinaCardTargetsFor(shown: GameState, attacker: Side): number[] {
  if (!shown.china_card || shown.china_card.holder !== attacker || !shown.china_card.playable) return [];
  const defender = opp(attacker);
  const byId = countriesById(shown);
  const out: number[] = [];
  for (const id of ASIA_BG_PRIORITY) {
    const node = byId.get(id);
    if (node?.controlled_by !== defender) continue;
    if (controlMargin(node, id, defender) > 0) continue;
    if (!hasPlacementAccess(byId, id, attacker, shown)) continue;
    out.push(id);
  }
  return out;
}

/** Asian battlegrounds controlled by `me` exposed to an opponent's face-up China Card. */
export function chinaCardExposedIds(shown: GameState, me: Side): number[] {
  return chinaCardTargetsFor(shown, opp(me));
}

/** Live-region check: true when a region's scoring card is still in your hand or unseen. */
export function isRegionScoringLive(shown: GameState, slot: number, me: Side): boolean {
  const cid = SCORING_CARDS.get(slot);
  if (cid === undefined) return false;
  const w = cardWhere(shown, cid, me);
  return w === "hand" || w === "unseen";
}

/** Remaining Action Rounds for `side` in the current turn (including the current one if not yet played). */
export function actionRoundsLeft(shown: GameState, side: Side): number {
  if (shown.current_phase_name !== "ACTION_ROUND" || shown.is_terminal) return 0;
  const total = roundsIn(shown, side);
  const ar = shown.action_round ?? 1;
  if (side === "USSR" && shown.phasing_player === "US") {
    return Math.max(0, total - ar);
  }
  return Math.max(0, total - ar + 1);
}

// ---- Conditional Effect Live Status & Inline Country Badges ------------------------------------

export interface ConditionalEffectStatus {
  label: string;
  unarmed: boolean;
}

/** Live armed/unarmed status text for conditional country-gated ongoing effects (NORAD, Formosan). */
export function conditionalEffectStatus(flag: string, shown: GameState): ConditionalEffectStatus | null {
  const byId = countriesById(shown);
  if (flag === "NORAD_ACTIVE") {
    const ca = byId.get(CANADA_ID);
    if (ca?.controlled_by === "US") return { label: "NORAD (armed)", unarmed: false };
    const need = needToControl(ca, CANADA_ID, "US");
    return { label: `NORAD (needs CA +${need})`, unarmed: true };
  }
  if (flag === "FORMOSAN_RESOLUTION_ACTIVE") {
    const tw = byId.get(TAIWAN_ID);
    if (tw?.controlled_by === "US") return { label: "Formosan (TW BG)", unarmed: false };
    const need = needToControl(tw, TAIWAN_ID, "US");
    return { label: `Formosan (needs TW +${need})`, unarmed: true };
  }
  return null;
}

export interface CountryContextTag {
  text: string;
  tone: "norad" | "warn" | "info";
}

/** Short contextual tags placed directly on country cards when State Alarms are enabled. */
export function countryContextTags(shown: GameState, me: Side): Map<number, CountryContextTag> {
  const out = new Map<number, CountryContextTag>();
  if (shown.is_terminal) return out;
  const byId = countriesById(shown);
  if (hasFlag(shown, "NORAD_ACTIVE") && byId.get(CANADA_ID)?.controlled_by !== "US") {
    out.set(CANADA_ID, { text: "NORAD", tone: "norad" });
  }
  if (hasFlag(shown, "FORMOSAN_RESOLUTION_ACTIVE") && byId.get(TAIWAN_ID)?.controlled_by !== "US") {
    out.set(TAIWAN_ID, { text: "Formosan", tone: "info" });
  }
  for (const id of chinaCardExposedIds(shown, me)) {
    if (!out.has(id)) out.set(id, { text: "CC", tone: "warn" });
  }
  for (const id of chinaCardTargetsFor(shown, me)) {
    if (!out.has(id)) out.set(id, { text: "CC", tone: "info" });
  }
  return out;
}

// ---- Layer 1: High-Signal Symmetric State Alarms (hard-capped 0..4 items) ----------------------

export type AlarmTone = "danger" | "warn" | "info";

export interface StateAlarm {
  id: string;
  tone: AlarmTone;
  priority: number;
  label: string;
  detail: string;
  region?: string;
  countryId?: number;
  cardId?: number;
}

const REGION_URGENCY: ReadonlyMap<number, number> = new Map([
  [0, 60], // Europe
  [1, 50], // Asia
  [2, 45], // Middle East
  [5, 35], // South America
  [3, 30], // Africa
  [4, 25], // Central America
]);

interface SideScoreCount {
  status: string | null;
  battlegrounds: number;
  countries: number;
}

/** Whether `leader`'s Domination hangs by a single country, single BG, or lone non-BG. */
function isDominationFragile(leader: SideScoreCount, trailer: SideScoreCount): boolean {
  if (leader.status !== "DOMINATION") return false;
  return leader.battlegrounds === trailer.battlegrounds + 1
    || leader.countries === trailer.countries + 1
    || leader.countries === leader.battlegrounds + 1;
}

/** Whether `side` is a single country or BG away from achieving Domination over `other`. */
function isOneFromDomination(side: SideScoreCount, other: SideScoreCount): boolean {
  if (side.status === "DOMINATION" || side.status === "CONTROL") return false;
  const hasNonBg = side.countries > side.battlegrounds;
  return (
    (side.battlegrounds > other.battlegrounds && side.countries === other.countries) ||
    (side.battlegrounds > other.battlegrounds && side.countries > other.countries && !hasNonBg) ||
    (side.battlegrounds === other.battlegrounds && side.countries > other.countries && hasNonBg && side.battlegrounds > 0)
  );
}

/**
 * Compute strictly bounded (at most 4) active-right-now board alarms, symmetric between threats to
 * defend and opportunities to seize (e.g. if your opponent can break your Domination in 1 step,
 * both of you see it from your respective sides). Never fires on speculative unseen deck cards.
 */
export function computeStateAlarms(shown: GameState, scores: RegionScores | null, me: Side): StateAlarm[] {
  if (shown.is_terminal) return [];
  const alarms: StateAlarm[] = [];
  const byId = countriesById(shown);
  const enemy = opp(me);

  // 1. Unmet conditions on active ongoing effects (symmetric for both players).
  if (hasFlag(shown, "NORAD_ACTIVE")) {
    const ca = byId.get(CANADA_ID);
    if (ca?.controlled_by !== "US") {
      const us = ca?.us_influence ?? 0, ussr = ca?.ussr_influence ?? 0;
      const need = needToControl(ca, CANADA_ID, "US");
      alarms.push({
        id: "norad-canada",
        tone: me === "US" ? "warn" : "info",
        priority: me === "US" ? 95 : 42,
        label: me === "US"
          ? `NORAD unarmed · CA ${us}/${ussr} (+${need})`
          : `NORAD off · US lacks CA (${us}/${ussr})`,
        detail: me === "US"
          ? `NORAD is active, but US does not control Canada (${us}/${ussr}, needs +${need} Ops to arm).`
          : `NORAD is active, but US does not control Canada (${us}/${ussr}), so DEFCON → 2 won't trigger NORAD.`,
        region: "Europe",
        countryId: CANADA_ID,
      });
    }
  }
  if (hasFlag(shown, "FORMOSAN_RESOLUTION_ACTIVE")) {
    const tw = byId.get(TAIWAN_ID);
    if (tw?.controlled_by !== "US") {
      const us = tw?.us_influence ?? 0, ussr = tw?.ussr_influence ?? 0;
      const need = needToControl(tw, TAIWAN_ID, "US");
      alarms.push({
        id: "formosan-taiwan",
        tone: me === "US" ? "warn" : "info",
        priority: me === "US" ? 72 : 36,
        label: me === "US"
          ? `Formosan off · TW ${us}/${ussr} (+${need})`
          : `Formosan off · US lacks TW (${us}/${ussr})`,
        detail: me === "US"
          ? `Formosan Resolution is active, but US does not control Taiwan (${us}/${ussr}, needs +${need}).`
          : `Formosan Resolution is active, but US does not control Taiwan (${us}/${ussr}), so it is not an Asia BG.`,
        region: "Asia",
        countryId: TAIWAN_ID,
      });
    }
  }

  // 2. Late-turn Mil Ops shortfall (silent early in the turn).
  if (shown.current_phase_name === "ACTION_ROUND") {
    const have = shown.mil_ops?.[me] ?? 0;
    const req = shown.defcon ?? 0;
    const deficit = req - have;
    const arLeft = actionRoundsLeft(shown, me);
    if (deficit > 0 && arLeft > 0 && (arLeft <= 2 || arLeft <= deficit) && ((shown.action_round ?? 1) >= 4 || arLeft <= 2)) {
      alarms.push({
        id: "mil-ops",
        tone: arLeft === 1 ? "danger" : "warn",
        priority: arLeft === 1 ? 98 : 82,
        label: `Mil Ops ${have}/${req} · ${arLeft} AR${arLeft === 1 ? "" : "s"} left`,
        detail: `You need ${deficit} more Military Ops before turn end or lose ${deficit} VP.`,
      });
    }
  }

  // 2b. Symmetric card-count deficit ("down a card" — 0 hold card or short regular ARs).
  const myParity = cardParityOf(shown, me);
  if (myParity && myParity.down >= 1) {
    const k = myParity.down;
    const cc = myParity.hasPlayableChina ? " · +CC" : "";
    const shortArs = k - 1;
    alarms.push({
      id: "cards-down-me",
      tone: k >= 2 ? "danger" : "warn",
      priority: k >= 2 ? 92 : 79,
      label: k === 1
        ? `You're down 1 card (0 hold${cc})`
        : `You're down ${k} cards (${shortArs} AR${shortArs === 1 ? "" : "s"} short${cc})`,
      detail: k === 1
        ? `You have ${myParity.hand} cards for ${myParity.regularLeft} regular plays — no spare card to hold or play an 8th AR${myParity.hasPlayableChina ? " unless you play The China Card" : ""}.`
        : `You have ${myParity.hand} cards for ${myParity.regularLeft} regular plays — you will run out of cards before turn end${myParity.hasPlayableChina ? " (The China Card covers 1 AR)" : ""}.`,
    });
  }
  const oppParity = cardParityOf(shown, enemy);
  if (oppParity && oppParity.down >= 1) {
    const k = oppParity.down;
    const cc = oppParity.hasPlayableChina ? " · +CC" : "";
    const shortArs = k - 1;
    alarms.push({
      id: "cards-down-opp",
      tone: "info",
      priority: k >= 2 ? 75 : 68,
      label: k === 1
        ? `${enemy} down 1 card (0 hold${cc})`
        : `${enemy} down ${k} cards (${shortArs} AR${shortArs === 1 ? "" : "s"} short${cc})`,
      detail: k === 1
        ? `${enemy} has ${oppParity.hand} cards for ${oppParity.regularLeft} regular plays — no spare card to hold a bad event or play an 8th AR${oppParity.hasPlayableChina ? " without The China Card" : ""}.`
        : `${enemy} has ${oppParity.hand} cards for ${oppParity.regularLeft} regular plays — short ${shortArs} regular Action Round${shortArs === 1 ? "" : "s"}${oppParity.hasPlayableChina ? " (The China Card covers 1 AR)" : ""}.`,
    });
  }

  // 2c. DEFCON suicide cards in hand (danger at DEFCON 2, warn at DEFCON 3+; symmetric info for known opp cards).
  const defcon = shown.defcon ?? 5;
  const mySuicides = defconSuicideCardsInHand(shown, me);
  if (mySuicides.length > 0) {
    const anyLethalNow = defcon <= 2 && mySuicides.some(c => c.lethalAtDefcon2);
    const names = mySuicides.slice(0, 2).map(c => c.shortName).join(", ")
      + (mySuicides.length > 2 ? ` +${mySuicides.length - 2}` : "");
    const extraTrap = anyLethalNow && (mySuicides.length >= 2 || (myParity?.down ?? 0) >= 1);
    const prefix = mySuicides.length >= 2
      ? `${mySuicides.length} DEFCON suicides`
      : anyLethalNow && (myParity?.down ?? 0) >= 1
        ? "DEFCON suicide (0 hold!)"
        : "DEFCON suicide in hand";
    const suffix = defcon >= 3
      ? ` (DEFCON ${defcon})`
      : !anyLethalNow
        ? " (no BG target yet)"
        : "";
    alarms.push({
      id: "defcon-suicide-me",
      tone: anyLethalNow ? "danger" : "warn",
      priority: extraTrap ? 105 : anyLethalNow ? 96 : 77,
      label: `${prefix} · ${names}${suffix}`,
      detail: anyLethalNow
        ? `At DEFCON ${defcon}, playing ${mySuicides.map(c => `${c.shortName} (${c.reason})`).join("; ")} for Ops loses the game — plan to hold, space, discard, or raise DEFCON.`
        : `You hold ${mySuicides.map(c => `${c.shortName} (${c.reason})`).join("; ")} — plan around it before DEFCON reaches 2.`,
      cardId: mySuicides[0].id,
    });
  }
  const oppKnownSuicides = defconSuicideCardsInHand(shown, enemy);
  if (oppKnownSuicides.length > 0) {
    const names = oppKnownSuicides.slice(0, 2).map(c => c.shortName).join(", ")
      + (oppKnownSuicides.length > 2 ? ` +${oppKnownSuicides.length - 2}` : "");
    alarms.push({
      id: "defcon-suicide-opp",
      tone: "info",
      priority: defcon <= 2 ? 78 : 55,
      label: `${enemy} holds DEFCON suicide · ${names}`,
      detail: `Known in ${enemy}'s hand: ${oppKnownSuicides.map(c => `${c.shortName} (${c.reason})`).join("; ")}.`,
      cardId: oppKnownSuicides[0].id,
    });
  }

  // 3. Symmetric face-up China Card exposure (opponent's threat OR your own opportunity).
  const ccExposed = chinaCardExposedIds(shown, me);
  if (ccExposed.length > 0) {
    const names = ccExposed.slice(0, 3).map(id => ABBR[COUNTRY_BY_ID.get(id)?.name ?? ""] ?? "?").join(", ");
    const fullNames = ccExposed.map(id => COUNTRY_BY_ID.get(id)?.name ?? "").join(", ");
    alarms.push({
      id: "china-card-exposed",
      tone: "warn",
      priority: 85,
      label: `China Card live · ${names} 0-overctl`,
      detail: `${enemy} holds The China Card face up and can reach ${fullNames} at exact stability.`,
      region: "Asia",
      countryId: ccExposed[0],
    });
  }
  const ccOwnTargets = chinaCardTargetsFor(shown, me);
  if (ccOwnTargets.length > 0) {
    const names = ccOwnTargets.slice(0, 3).map(id => ABBR[COUNTRY_BY_ID.get(id)?.name ?? ""] ?? "?").join(", ");
    const fullNames = ccOwnTargets.map(id => COUNTRY_BY_ID.get(id)?.name ?? "").join(", ");
    alarms.push({
      id: "china-card-opportunity",
      tone: "info",
      priority: 76,
      label: `Your China Card · ${names} 0-overctl`,
      detail: `You hold The China Card face up and can reach ${enemy}'s ${fullNames} at exact stability.`,
      region: "Asia",
      countryId: ccOwnTargets[0],
    });
  }

  // 4. Symmetric razor-thin scoring cliffs in LIVE regions only.
  if (scores) {
    const cliffs: StateAlarm[] = [];
    for (const r of REGIONS) {
      if (!isRegionScoringLive(shown, r.slot, me)) continue;
      const rs = scores.regions.find(x => x.slot === r.slot);
      if (!rs) continue;
      const mySide = me === "US" ? rs.us : rs.ussr;
      const oppSide = me === "US" ? rs.ussr : rs.us;
      const totalBgs = MAP_METADATA.countries.filter(c => c.region === r.name && c.battleground).length
        + (r.slot === 1 && hasFlag(shown, "FORMOSAN_RESOLUTION_ACTIVE") && byId.get(TAIWAN_ID)?.controlled_by === "US" ? 1 : 0);
      const basePrio = REGION_URGENCY.get(r.slot) ?? 20;

      // Control held (symmetric).
      if (oppSide.status === "CONTROL") {
        cliffs.push({
          id: `ctrl-opp-${r.slot}`,
          tone: "danger",
          priority: r.slot === 0 ? 110 : 88 + basePrio * 0.1,
          label: `${r.name} (live): ${enemy} has Control!`,
          detail: r.slot === 0
            ? `${enemy} currently Controls Europe while Europe Scoring is live — automatic loss if scored!`
            : `${enemy} currently Controls ${r.name} while its scoring card is live.`,
          region: r.name,
        });
        continue;
      }
      if (mySide.status === "CONTROL") {
        cliffs.push({
          id: `ctrl-me-${r.slot}`,
          tone: r.slot === 0 ? "warn" : "info",
          priority: r.slot === 0 ? 104 : 74 + basePrio * 0.1,
          label: `${r.name} (live): you hold Control`,
          detail: r.slot === 0
            ? `You currently Control Europe while Europe Scoring is live — defend it to win!`
            : `You currently Control ${r.name} while its scoring card is live.`,
          region: r.name,
        });
        continue;
      }

      // Europe 4/5 BGs Control threat / opportunity (symmetric).
      if (r.slot === 0 && oppSide.battlegrounds >= totalBgs - 1 && oppSide.battlegrounds >= 4) {
        cliffs.push({
          id: "eu-ctrl-threat",
          tone: "danger",
          priority: 102,
          label: `Europe (live): ${enemy} has ${oppSide.battlegrounds}/${totalBgs} BGs`,
          detail: `${enemy} is within 1 battleground of Europe Control while Europe Scoring is live.`,
          region: "Europe",
        });
        continue;
      }
      if (r.slot === 0 && mySide.battlegrounds >= totalBgs - 1 && mySide.battlegrounds >= 4) {
        cliffs.push({
          id: "eu-ctrl-opp",
          tone: "info",
          priority: 90,
          label: `Europe (live): you have ${mySide.battlegrounds}/${totalBgs} BGs`,
          detail: `You are within 1 battleground of Europe Control while Europe Scoring is live.`,
          region: "Europe",
        });
        continue;
      }

      // Symmetric Domination break (protect thin Domination vs break opponent's thin Domination).
      if (isDominationFragile(mySide, oppSide)) {
        cliffs.push({
          id: `dom-defend-${r.slot}`,
          tone: "warn",
          priority: basePrio + 16,
          label: `${r.name} (live): defend Dom (${mySide.battlegrounds}-${mySide.countries}/${oppSide.battlegrounds}-${oppSide.countries})`,
          detail: `${enemy} is 1 step from breaking your Domination in ${r.name} — reinforce to protect it.`,
          region: r.name,
        });
      } else if (isDominationFragile(oppSide, mySide)) {
        cliffs.push({
          id: `dom-break-${r.slot}`,
          tone: "info",
          priority: basePrio + 15,
          label: `${r.name} (live): 1 from breaking ${enemy} Dom`,
          detail: `${enemy}'s Domination in ${r.name} (${oppSide.battlegrounds}-${oppSide.countries} vs ${mySide.battlegrounds}-${mySide.countries}) hangs by 1 country/BG.`,
          region: r.name,
        });
      } else {
        // Symmetric 1-step-from-taking-Domination (if neither side already holds Domination).
        const oppOne = isOneFromDomination(oppSide, mySide);
        const myOne = isOneFromDomination(mySide, oppSide);
        if (oppOne && myOne) {
          cliffs.push({
            id: `dom-race-${r.slot}`,
            tone: "warn",
            priority: basePrio + 14,
            label: `${r.name} (live): Dom race (${mySide.battlegrounds}-${mySide.countries}/${oppSide.battlegrounds}-${oppSide.countries})`,
            detail: `Both sides are 1 step from Dominating ${r.name}.`,
            region: r.name,
          });
        } else if (oppOne) {
          cliffs.push({
            id: `dom-opp-${r.slot}`,
            tone: "warn",
            priority: basePrio + 12,
            label: `${r.name} (live): ${enemy} 1 from Dom`,
            detail: `${enemy} (${oppSide.battlegrounds}-${oppSide.countries}) is 1 country/BG from Dominating ${r.name}.`,
            region: r.name,
          });
        } else if (myOne) {
          cliffs.push({
            id: `dom-me-${r.slot}`,
            tone: "info",
            priority: basePrio + 11,
            label: `${r.name} (live): you're 1 from Dom`,
            detail: `You (${mySide.battlegrounds}-${mySide.countries}) are 1 country/BG from Dominating ${r.name}.`,
            region: r.name,
          });
        }
      }
    }
    cliffs.sort((a, b) => b.priority - a.priority);
    // Keep all danger cliffs + up to 2 non-danger cliffs so symmetric offense & defense can coexist.
    let nonDangerKept = 0;
    for (const c of cliffs) {
      if (c.tone === "danger") alarms.push(c);
      else if (nonDangerKept < 2) {
        alarms.push(c);
        nonDangerKept++;
      }
    }
  }

  alarms.sort((a, b) => b.priority - a.priority);
  return alarms.slice(0, 4);
}

// ---- Promoted Non-BGs for 6-Band Battleground Strips -------------------------------------------

/** Up to 2 non-battleground countries in `region` worth promoting alongside the region's BG pills. */
export function promotedNonBgsForRegion(
  region: string,
  shown: GameState,
  me: Side,
  changedIds: Set<number>,
): number[] {
  const byId = countriesById(shown);
  const tags = countryContextTags(shown, me);
  const candidates: Array<{ id: number; score: number }> = [];
  for (const c of MAP_METADATA.countries) {
    if (c.region !== region || c.battleground) continue;
    if (c.id === TAIWAN_ID && isEffectiveBattleground(shown, byId, TAIWAN_ID)) continue;
    const node = byId.get(c.id);
    let score = 0;
    if (tags.has(c.id)) score += 100;
    if (node && node.us_influence > 0 && node.ussr_influence > 0) score += 40;
    if (changedIds.has(c.id)) score += 20;
    if (score > 0) candidates.push({ id: c.id, score });
  }
  candidates.sort((a, b) => b.score - a.score || a.id - b.id);
  return candidates.slice(0, 2).map(x => x.id);
}

// ---- Layer 2: Scan Lenses (`Board` / `Fragile` / `Live Cards` / `This Turn`) -------------------

export type ScanLens = "board" | "fragile" | "cards" | "turn";
export type LensKind = "threat" | "opportunity" | "neutral" | "change";

export interface LensReason {
  text: string;
  cardId?: number;
}

export interface LensHit {
  countryId: number;
  kind: LensKind;
  reasons: LensReason[];
}

export interface LensResult {
  lens: ScanLens;
  hits: Map<number, LensHit>;
  count: number;
}

export interface TurnDelta {
  us: number;
  ussr: number;
}

/** Per-country influence deltas accumulated across the current turn up to `upToStep` (1-based). */
export function turnCountryDeltas(
  start: GameState | null,
  steps: ReplayStep[],
  upToStep: number,
  currentTurn: number,
): Map<number, TurnDelta> {
  const out = new Map<number, TurnDelta>();
  if (!start || upToStep <= 0) return out;
  const hi = Math.min(upToStep, steps.length);
  const curState = steps[hi - 1]?.state_snapshot;
  if (!curState) return out;
  let baseState: GameState = start;
  for (let i = hi - 1; i >= 0; i--) {
    const snap = steps[i].state_snapshot;
    if (snap && snap.turn < currentTurn) {
      baseState = snap;
      break;
    }
  }
  const before = countriesById(baseState);
  for (const c of Object.values(curState.countries || {})) {
    const p = before.get(c.id);
    const dus = c.us_influence - (p?.us_influence ?? 0);
    const dussr = c.ussr_influence - (p?.ussr_influence ?? 0);
    if (dus !== 0 || dussr !== 0) out.set(c.id, { us: dus, ussr: dussr });
  }
  return out;
}

const KIND_RANK: Record<LensKind, number> = { threat: 3, opportunity: 2, change: 2, neutral: 1 };

function addHit(hits: Map<number, LensHit>, id: number, kind: LensKind, reason: LensReason): void {
  if (id < 0) return;
  const cur = hits.get(id);
  if (!cur) {
    hits.set(id, { countryId: id, kind, reasons: [reason] });
    return;
  }
  if (KIND_RANK[kind] > KIND_RANK[cur.kind]) cur.kind = kind;
  if (!cur.reasons.some(r => r.text === reason.text && r.cardId === reason.cardId)) {
    cur.reasons.push(reason);
  }
}

function isCardLive(shown: GameState, id: number, me: Side): boolean {
  if (id <= 0) return false;
  const w = cardWhere(shown, id, me);
  return w === "unseen" || w === "hand";
}

function inHand(shown: GameState, id: number, me: Side): boolean {
  return id > 0 && (shown.hands?.[me] || []).includes(id);
}

function cardLabel(id: number): string {
  return CARDS_METADATA.find(c => c.id === id)?.name ?? `#${id}`;
}

function friendlyControlledNeighbors(byId: Map<number, CountryNode>, countryIdNum: number, side: Side): number {
  let n = 0;
  const meta = COUNTRY_BY_ID.get(countryIdNum);
  if (meta && ((side === "US" && meta.superpower_adjacent === "USA") || (side === "USSR" && meta.superpower_adjacent === "USSR"))) {
    n++;
  }
  for (const nid of NEIGHBOUR_IDS.get(countryIdNum) || []) {
    if (byId.get(nid)?.controlled_by === side) n++;
  }
  return n;
}

/**
 * Cards currently IN `me`'s hand whose event lets `me` act directly on `countryIdNum`
 * (e.g., Decolonization in USSR's hand for empty Angola, Colonial Rear Guards in US's hand,
 * Brush War for a 1–2 stab enemy BG, Junta for CA/SA, etc.).
 */
function handActionCardsFor(
  shown: GameState,
  byId: Map<number, CountryNode>,
  countryIdNum: number,
  me: Side,
): number[] {
  const meta = COUNTRY_BY_ID.get(countryIdNum);
  if (!meta) return [];
  const node = byId.get(countryIdNum);
  const us = node?.us_influence ?? 0;
  const ussr = node?.ussr_influence ?? 0;
  const ctl = node?.controlled_by ?? "NONE";
  const enemy = opp(me);
  const sub = meta.subregions || [];
  const out: number[] = [];
  const check = (cid: number, cond: boolean) => { if (cond && inHand(shown, cid, me)) out.push(cid); };

  // Neutral cards playable by either side for their own benefit
  check(CID_BRUSH_WAR, meta.stability <= 2 && ctl === enemy
    && !(enemy === "US" && meta.region === "Europe" && hasFlag(shown, "NATO_ACTIVE")));
  check(CID_JUNTA, meta.region === "Central America" || meta.region === "South America");
  check(CID_INDO_PAK, (countryIdNum === INDIA_ID || countryIdNum === PAKISTAN_ID) && ctl === enemy);
  check(CID_IRAN_IRAQ, (countryIdNum === IRAN_ID || countryIdNum === IRAQ_ID) && ctl === enemy);

  if (me === "USSR") {
    check(CID_DECOLONIZATION, meta.region === "Africa" || sub.includes("Southeast Asia"));
    check(CID_DESTALINIZATION, ctl !== "US");
    check(CID_PORTUGUESE_EMPIRE, countryIdNum === ANGOLA_ID);
    check(CID_SOUTH_AFRICAN_UNREST, countryIdNum === SOUTH_AFRICA_ID || countryIdNum === ANGOLA_ID);
    check(CID_ALLENDE, countryIdNum === CHILE_ID);
    check(CID_FIDEL, countryIdNum === CUBA_ID);
    check(CID_LIBERATION_THEOLOGY, meta.region === "Central America");
    check(CID_ORTEGA, countryIdNum === NICARAGUA_ID || ((NEIGHBOUR_IDS.get(NICARAGUA_ID) || []).includes(countryIdNum) && us > 0));
    check(CID_VIETNAM_REVOLTS, countryIdNum === VIETNAM_ID);
    check(CID_KOREAN_WAR, countryIdNum === SOUTH_KOREA_ID && us > 0);
    check(CID_ARAB_ISRAELI_WAR, countryIdNum === ISRAEL_ID && !hasFlag(shown, "CAMP_DAVID_PLAYED"));
    check(CID_NASSER, countryIdNum === EGYPT_ID);
    check(CID_MUSLIM_REV, MUSLIM_REV_IDS.includes(countryIdNum) && us > 0 && !hasFlag(shown, "AWACS_PLAYED"));
    check(CID_IRANIAN_HOSTAGE, countryIdNum === IRAN_ID);
    check(CID_SUEZ_CRISIS, (countryIdNum === UK_ID || countryIdNum === FRANCE_ID || countryIdNum === ISRAEL_ID) && us > 0);
    check(CID_DE_GAULLE, countryIdNum === FRANCE_ID);
    check(CID_SOCIALIST_GOV, sub.includes("Western Europe") && us > 0 && !hasFlag(shown, "IRON_LADY_PLAYED"));
    check(CID_BLOCKADE, countryIdNum === WEST_GERMANY_ID && us > 0);
    check(CID_WILLY_BRANDT, countryIdNum === WEST_GERMANY_ID && !hasFlag(shown, "TEAR_DOWN_THIS_WALL_PLAYED"));
    check(CID_COMECON, sub.includes("Eastern Europe") && ctl !== "US");
    check(CID_WARSAW_PACT, sub.includes("Eastern Europe"));
    check(CID_REFORMER, meta.region === "Europe");
    check(CID_PERSHING, sub.includes("Western Europe") && us > 0);
    check(CID_ROMANIAN_ABDICATION, countryIdNum === ROMANIA_ID);
  } else {
    check(CID_COLONIAL_REAR_GUARDS, meta.region === "Africa" || sub.includes("Southeast Asia"));
    check(CID_PUPPET_GOV, ussr === 0);
    check(CID_MARSHALL_PLAN, sub.includes("Western Europe") && ctl !== "USSR");
    check(CID_TRUMAN, meta.region === "Europe" && ctl === "NONE" && ussr > 0);
    check(CID_EE_UNREST, sub.includes("Eastern Europe") && ussr > 0);
    check(CID_SPECIAL_REL, byId.get(UK_ID)?.controlled_by === "US" && (
      hasFlag(shown, "NATO_ACTIVE")
        ? sub.includes("Western Europe")
        : (NEIGHBOUR_IDS.get(UK_ID) || []).includes(countryIdNum)
    ));
    check(CID_US_JAPAN, countryIdNum === JAPAN_ID);
    check(CID_FORMOSAN, countryIdNum === TAIWAN_ID);
    check(CID_CAMP_DAVID, countryIdNum === ISRAEL_ID || countryIdNum === JORDAN_ID || countryIdNum === EGYPT_ID);
    check(CID_SADAT, countryIdNum === EGYPT_ID && ussr > 0);
    check(CID_AWACS, countryIdNum === SAUDI_ARABIA_ID);
    check(CID_PANAMA_CANAL, countryIdNum === PANAMA_ID || countryIdNum === VENEZUELA_ID);
    check(CID_OAS, meta.region === "Central America" || meta.region === "South America");
    check(CID_VOA, meta.region !== "Europe" && ussr > 0);
    check(CID_JOHN_PAUL, countryIdNum === POLAND_ID && ussr > 0);
    check(CID_SOLIDARITY, countryIdNum === POLAND_ID && hasFlag(shown, "JOHN_PAUL_II_PLAYED"));
    check(CID_TEAR_DOWN, countryIdNum === EAST_GERMANY_ID || (meta.region === "Europe" && ussr > 0));
    check(CID_IRON_LADY, countryIdNum === UK_ID && ussr > 0);
  }
  return out;
}

/** Live (`unseen` or `hand`) card threats that `attacker` could use against `defender`'s controlled `countryIdNum`. */
function liveThreatCardNamesFor(
  shown: GameState,
  byId: Map<number, CountryNode>,
  countryIdNum: number,
  defender: Side,
  me: Side,
): number[] {
  const meta = COUNTRY_BY_ID.get(countryIdNum);
  if (!meta) return [];
  const sub = meta.subregions || [];
  const live = (cid: number) => isCardLive(shown, cid, me);
  const unseen = (cid: number) => cid > 0 && cardWhere(shown, cid, me) === "unseen";
  const out: number[] = [];
  const check = (cid: number, cond: boolean) => { if (cond && live(cid)) out.push(cid); };
  // Neutral threat cards can only be played against `me` by the opponent if unseen (not in `me`'s hand).
  const checkNeutral = (cid: number, cond: boolean) => { if (cond && unseen(cid)) out.push(cid); };

  // Neutral wars / events threatening defender's control
  checkNeutral(CID_BRUSH_WAR, meta.stability <= 2
    && !(defender === "US" && meta.region === "Europe" && hasFlag(shown, "NATO_ACTIVE"))
    && friendlyControlledNeighbors(byId, countryIdNum, defender) <= 1);
  checkNeutral(CID_INDO_PAK, countryIdNum === INDIA_ID || countryIdNum === PAKISTAN_ID);
  checkNeutral(CID_IRAN_IRAQ, countryIdNum === IRAN_ID || countryIdNum === IRAQ_ID);
  checkNeutral(CID_JUNTA, meta.region === "Central America" || meta.region === "South America");

  if (defender === "US") {
    check(CID_SUEZ_CRISIS, countryIdNum === UK_ID || countryIdNum === FRANCE_ID || countryIdNum === ISRAEL_ID);
    check(CID_DE_GAULLE, countryIdNum === FRANCE_ID);
    check(CID_SOCIALIST_GOV, sub.includes("Western Europe") && !hasFlag(shown, "IRON_LADY_PLAYED"));
    check(CID_BLOCKADE, countryIdNum === WEST_GERMANY_ID);
    check(CID_WILLY_BRANDT, countryIdNum === WEST_GERMANY_ID && !hasFlag(shown, "TEAR_DOWN_THIS_WALL_PLAYED"));
    check(CID_PERSHING, sub.includes("Western Europe"));
    check(CID_REFORMER, meta.region === "Europe");
    check(CID_ARAB_ISRAELI_WAR, countryIdNum === ISRAEL_ID && !hasFlag(shown, "CAMP_DAVID_PLAYED"));
    check(CID_NASSER, countryIdNum === EGYPT_ID);
    check(CID_MUSLIM_REV, MUSLIM_REV_IDS.includes(countryIdNum) && !hasFlag(shown, "AWACS_PLAYED"));
    check(CID_IRANIAN_HOSTAGE, countryIdNum === IRAN_ID);
    check(CID_KOREAN_WAR, countryIdNum === SOUTH_KOREA_ID);
    check(CID_FIDEL, countryIdNum === CUBA_ID);
    check(CID_LIBERATION_THEOLOGY, meta.region === "Central America");
    check(CID_ORTEGA, countryIdNum === NICARAGUA_ID || (NEIGHBOUR_IDS.get(NICARAGUA_ID) || []).includes(countryIdNum));
    check(CID_ALLENDE, countryIdNum === CHILE_ID);
    check(CID_IRON_LADY, countryIdNum === ARGENTINA_ID);
    check(CID_PORTUGUESE_EMPIRE, countryIdNum === ANGOLA_ID);
    check(CID_SOUTH_AFRICAN_UNREST, countryIdNum === SOUTH_AFRICA_ID || countryIdNum === ANGOLA_ID);
  } else {
    check(CID_EE_UNREST, sub.includes("Eastern Europe"));
    check(CID_JOHN_PAUL, countryIdNum === POLAND_ID);
    check(CID_SOLIDARITY, countryIdNum === POLAND_ID && hasFlag(shown, "JOHN_PAUL_II_PLAYED"));
    check(CID_TEAR_DOWN, countryIdNum === EAST_GERMANY_ID || meta.region === "Europe");
    check(CID_SADAT, countryIdNum === EGYPT_ID);
    check(CID_VOA, meta.region !== "Europe");
    check(CID_US_JAPAN, countryIdNum === JAPAN_ID);
    check(CID_PANAMA_CANAL, countryIdNum === PANAMA_ID || countryIdNum === VENEZUELA_ID);
    check(CID_OAS, meta.region === "Central America" || meta.region === "South America");
  }
  return out;
}

/**
 * Compute overlay highlights for the active Scan Lens on the Global Tactical Radar.
 * Strictly reads only `shown` (already redacted for `me`), never hidden opponent hand information.
 */
export function computeLens(
  lens: ScanLens,
  shown: GameState,
  me: Side,
  turnDeltas: Map<number, TurnDelta>,
): LensResult {
  const hits = new Map<number, LensHit>();
  if (lens === "board") return { lens, hits, count: 0 };

  const byId = countriesById(shown);
  const enemy = opp(me);

  if (lens === "turn") {
    for (const [id, d] of turnDeltas) {
      const parts: string[] = [];
      if (d.us) parts.push(`US ${d.us > 0 ? "+" : ""}${d.us}`);
      if (d.ussr) parts.push(`USSR ${d.ussr > 0 ? "+" : ""}${d.ussr}`);
      addHit(hits, id, "change", { text: `This turn: ${parts.join(", ")}` });
    }
    return { lens, hits, count: hits.size };
  }

  if (lens === "fragile") {
    const oppCcIds = new Set(chinaCardExposedIds(shown, me));
    const myCcIds = new Set(chinaCardTargetsFor(shown, me));

    for (const c of MAP_METADATA.countries) {
      const node = byId.get(c.id);
      const bg = isEffectiveBattleground(shown, byId, c.id);
      if (!bg) continue;
      const us = node?.us_influence ?? 0;
      const ussr = node?.ussr_influence ?? 0;
      const ctl = node?.controlled_by ?? "NONE";
      const regSlot = SLOT_BY_REGION.get(c.region) ?? -1;
      const regLive = regSlot >= 0 && isRegionScoringLive(shown, regSlot, me);

      // Ways `me` can act directly on this country right now.
      const myAdj = hasPlacementAccess(byId, c.id, me, shown);
      const myCoup = canLegallyCoup(shown, byId, c.id, me);
      const myHandCards = handActionCardsFor(shown, byId, c.id, me);

      if (us === 0 && ussr === 0) {
        // Empty BG: ONLY show if `me` can actually place/reach it right now.
        const ways: string[] = [];
        if (myAdj) ways.push(`${me} adjacent`);
        if (myHandCards.length) ways.push(`${cardLabel(myHandCards[0])} in hand`);
        if (ways.length) {
          addHit(hits, c.id, regLive ? "opportunity" : "neutral", {
            text: `Empty BG (${ways.join(" · ")})`,
            ...(myHandCards.length && !myAdj ? { cardId: myHandCards[0] } : {}),
          });
        }
      } else if (ctl === "NONE") {
        // Uncontrolled / contested BG: ONLY show if `me` can place, coup, or play a card there.
        const ways: string[] = [];
        if (myAdj) ways.push(`${me} adjacent`);
        if (myCoup) ways.push("legal coup");
        if (myHandCards.length) ways.push(`${cardLabel(myHandCards[0])} in hand`);
        if (ways.length) {
          const contested = us > 0 && ussr > 0;
          addHit(hits, c.id, contested ? "threat" : "opportunity", {
            text: `${contested ? "Contested" : "Uncontrolled"} BG ${us}/${ussr} (${ways.join(" · ")})`,
            ...(myHandCards.length && !myAdj && !myCoup ? { cardId: myHandCards[0] } : {}),
          });
        }
      } else if (ctl === me && controlMargin(node, c.id, me) === 0) {
        // Your own exact-stability BG: show ONLY if `me` can reinforce AND opponent can actually threaten it.
        if (!myAdj) continue; // e.g. blocked by Chernobyl
        const threats: string[] = [];
        const oppAdj = hasPlacementAccess(byId, c.id, enemy, shown);
        const oppCoup = canLegallyCoup(shown, byId, c.id, enemy);
        const liveThreats = liveThreatCardNamesFor(shown, byId, c.id, me, me);
        if (oppCcIds.has(c.id)) threats.push(`${enemy} China Card`);
        else if (oppAdj) threats.push(`${enemy} adjacent`);
        if (oppCoup) threats.push(`legal ${enemy} coup`);
        if (liveThreats.length) threats.push(`${cardLabel(liveThreats[0])} live`);
        if (threats.length) {
          addHit(hits, c.id, "threat", {
            text: `0 overcontrol — threatened by ${threats.join(" · ")}`,
            ...(liveThreats.length && !oppAdj && !oppCoup && !oppCcIds.has(c.id) ? { cardId: liveThreats[0] } : {}),
          });
        }
      } else if (ctl === enemy && controlMargin(node, c.id, enemy) === 0) {
        // Opponent's exact-stability BG: show ONLY if `me` can actually break/attack it right now.
        const ways: string[] = [];
        if (myCcIds.has(c.id)) ways.push("your China Card");
        else if (myAdj) ways.push(`${me} adjacent`);
        if (myCoup) ways.push("legal coup");
        if (myHandCards.length) ways.push(`${cardLabel(myHandCards[0])} in hand`);
        if (ways.length) {
          addHit(hits, c.id, "opportunity", {
            text: `${enemy} 0 overcontrol (${ways.join(" · ")})`,
            ...(myHandCards.length && !myAdj && !myCoup && !myCcIds.has(c.id) ? { cardId: myHandCards[0] } : {}),
          });
        }
      }
    }

    // Active conditional effects only for the player who can actually act on Canada / Taiwan.
    if (hasFlag(shown, "NORAD_ACTIVE") && byId.get(CANADA_ID)?.controlled_by !== "US") {
      if (me === "US" && hasPlacementAccess(byId, CANADA_ID, "US", shown)) {
        addHit(hits, CANADA_ID, "threat", {
          text: `NORAD unarmed — US adjacent (+${needToControl(byId.get(CANADA_ID), CANADA_ID, "US")} to arm)`,
        });
      }
    }
    if (hasFlag(shown, "FORMOSAN_RESOLUTION_ACTIVE") && byId.get(TAIWAN_ID)?.controlled_by !== "US") {
      if (me === "US" && hasPlacementAccess(byId, TAIWAN_ID, "US", shown)) {
        addHit(hits, TAIWAN_ID, "threat", {
          text: `Formosan inactive — US adjacent (+${needToControl(byId.get(TAIWAN_ID), TAIWAN_ID, "US")})`,
        });
      }
    }
    return { lens, hits, count: hits.size };
  }

  // ---- lens === "cards" (Live unseen/held card exposures, fog-of-war safe) ----
  const live = (cid: number) => isCardLive(shown, cid, me);
  const kindForCard = (favors: Side): LensKind => (favors === me ? "opportunity" : "threat");
  const flagCard = (country: number, cid: number, favors: Side, note: string) => {
    addHit(hits, country, kindForCard(favors), { text: `${cardLabel(cid)}: ${note}`, cardId: cid });
  };

  if (live(CID_SPECIAL_REL)) {
    const uk = byId.get(UK_ID);
    const nato = hasFlag(shown, "NATO_ACTIVE");
    if (uk?.controlled_by !== "US" || controlMargin(uk, UK_ID, "US") <= 1) {
      flagCard(UK_ID, CID_SPECIAL_REL, "US",
        uk?.controlled_by === "US"
          ? `US holds UK thinly (${uk.us_influence}/${uk.ussr_influence})${nato ? " — +2 WE + 2 VP with NATO" : ""}`
          : `requires US Control of UK${nato ? " (+2 WE + 2 VP with NATO)" : ""}`);
    }
  }
  if ((hasFlag(shown, "NORAD_ACTIVE") || live(CID_NORAD)) && byId.get(CANADA_ID)?.controlled_by !== "US") {
    flagCard(CANADA_ID, CID_NORAD, "US",
      hasFlag(shown, "NORAD_ACTIVE") ? "active — needs US Control of Canada" : "live — needs US Control of Canada");
  }
  if (live(CID_SUEZ_CRISIS)) {
    for (const id of [UK_ID, FRANCE_ID, ISRAEL_ID]) {
      const n = byId.get(id);
      if (n && n.us_influence > 0 && controlMargin(n, id, "US") < 2) {
        flagCard(id, CID_SUEZ_CRISIS, "USSR", "removes up to 2 US Influence");
      }
    }
  }
  if (live(CID_SOCIALIST_GOV) && !hasFlag(shown, "IRON_LADY_PLAYED")) {
    for (const id of [ITALY_ID, FRANCE_ID, WEST_GERMANY_ID]) {
      const n = byId.get(id);
      if (n && n.us_influence > 0 && controlMargin(n, id, "US") < 2) {
        flagCard(id, CID_SOCIALIST_GOV, "USSR", "removes up to 2 US Influence");
      }
    }
  }
  if (live(CID_DE_GAULLE)) {
    const fr = byId.get(FRANCE_ID);
    if (fr && (fr.us_influence > 0 || fr.controlled_by !== "USSR")) {
      flagCard(FRANCE_ID, CID_DE_GAULLE, "USSR", "-2 US, +1 USSR & cancels NATO in France");
    }
  }
  if (live(CID_BLOCKADE) && (byId.get(WEST_GERMANY_ID)?.us_influence ?? 0) > 0) {
    flagCard(WEST_GERMANY_ID, CID_BLOCKADE, "USSR", "wipes US in W. Germany without 3+ Op discard");
  }
  if (live(CID_WILLY_BRANDT) && !hasFlag(shown, "TEAR_DOWN_THIS_WALL_PLAYED")) {
    const wg = byId.get(WEST_GERMANY_ID);
    if (wg && controlMargin(wg, WEST_GERMANY_ID, "US") <= 1) {
      flagCard(WEST_GERMANY_ID, CID_WILLY_BRANDT, "USSR", "+1 USSR, +1 VP & cancels NATO in W. Germany");
    }
  }
  if (live(CID_TEAR_DOWN)) {
    flagCard(EAST_GERMANY_ID, CID_TEAR_DOWN, "US", "+3 US Influence & free Europe coup/realign");
  }
  if (live(CID_JOHN_PAUL) && (byId.get(POLAND_ID)?.ussr_influence ?? 0) > 0) {
    flagCard(POLAND_ID, CID_JOHN_PAUL, "US", "-2 USSR, +1 US in Poland");
  }
  if (live(CID_SOLIDARITY) && hasFlag(shown, "JOHN_PAUL_II_PLAYED")) {
    flagCard(POLAND_ID, CID_SOLIDARITY, "US", "+3 US Influence in Poland");
  }
  if (live(CID_ROMANIAN_ABDICATION) && (byId.get(ROMANIA_ID)?.us_influence ?? 0) > 0) {
    flagCard(ROMANIA_ID, CID_ROMANIAN_ABDICATION, "USSR", "removes all US & grants USSR Control");
  }
  if (live(CID_ARAB_ISRAELI_WAR) && !hasFlag(shown, "CAMP_DAVID_PLAYED")) {
    const il = byId.get(ISRAEL_ID);
    if (il && (il.us_influence > 0 || il.controlled_by === "NONE")) {
      flagCard(ISRAEL_ID, CID_ARAB_ISRAELI_WAR, "USSR", "war roll on Israel (4–6)");
    }
  }
  if (live(CID_CAMP_DAVID) && byId.get(EGYPT_ID)?.controlled_by !== "US") {
    flagCard(EGYPT_ID, CID_CAMP_DAVID, "US", "+1 US in Israel, Jordan, Egypt");
  }
  if (live(CID_NASSER) && (byId.get(EGYPT_ID)?.us_influence ?? 0) > 0) {
    flagCard(EGYPT_ID, CID_NASSER, "USSR", "+2 USSR & halves US Influence");
  }
  if (live(CID_SADAT) && (byId.get(EGYPT_ID)?.ussr_influence ?? 0) > 0) {
    flagCard(EGYPT_ID, CID_SADAT, "US", "wipes USSR & adds 1 US");
  }
  if (live(CID_IRANIAN_HOSTAGE) && (byId.get(IRAN_ID)?.us_influence ?? 0) > 0) {
    flagCard(IRAN_ID, CID_IRANIAN_HOSTAGE, "USSR", "wipes US & adds 2 USSR");
  }
  if (live(CID_IRAN_IRAQ)) {
    for (const id of [IRAN_ID, IRAQ_ID]) {
      const ctl = byId.get(id)?.controlled_by;
      if (ctl === "US" || ctl === "USSR") {
        flagCard(id, CID_IRAN_IRAQ, opp(ctl), "war roll (4–6)");
      }
    }
  }
  if (live(CID_MUSLIM_REV) && !hasFlag(shown, "AWACS_PLAYED")) {
    for (const id of MUSLIM_REV_IDS) {
      if ((byId.get(id)?.us_influence ?? 0) > 0) {
        flagCard(id, CID_MUSLIM_REV, "USSR", "can remove all US Influence");
      }
    }
  }
  if (live(CID_OPEC) && !hasFlag(shown, "NORTH_SEA_OIL_PLAYED")) {
    for (const id of OPEC_IDS) {
      if (byId.get(id)?.controlled_by === "USSR") {
        flagCard(id, CID_OPEC, "USSR", "+1 VP for USSR Control");
      }
    }
  }
  if (live(CID_REAGAN_LIBYA) && (byId.get(LIBYA_ID)?.ussr_influence ?? 0) >= 2) {
    flagCard(LIBYA_ID, CID_REAGAN_LIBYA, "US", "+1 VP per 2 USSR Influence");
  }
  if (live(CID_US_JAPAN) && byId.get(JAPAN_ID)?.controlled_by !== "US") {
    flagCard(JAPAN_ID, CID_US_JAPAN, "US", "grants US Control & coup/realign immunity");
  }
  if (live(CID_KOREAN_WAR) && (byId.get(SOUTH_KOREA_ID)?.us_influence ?? 0) > 0) {
    flagCard(SOUTH_KOREA_ID, CID_KOREAN_WAR, "USSR", "war roll on S. Korea (4–6)");
  }
  if (live(CID_INDO_PAK)) {
    for (const id of [PAKISTAN_ID, INDIA_ID]) {
      const ctl = byId.get(id)?.controlled_by;
      if (ctl === "US" || ctl === "USSR") {
        flagCard(id, CID_INDO_PAK, opp(ctl), "war roll (4–6)");
      }
    }
  }
  if ((hasFlag(shown, "FORMOSAN_RESOLUTION_ACTIVE") || live(CID_FORMOSAN)) && byId.get(TAIWAN_ID)?.controlled_by !== "US") {
    flagCard(TAIWAN_ID, CID_FORMOSAN, "US", "Taiwan counts as Asia BG if US controls");
  }
  if (live(CID_VIETNAM_REVOLTS) && byId.get(VIETNAM_ID)?.controlled_by !== "USSR") {
    flagCard(VIETNAM_ID, CID_VIETNAM_REVOLTS, "USSR", "+2 USSR & +1 SE Asia Ops");
  }
  if (live(CID_DECOLONIZATION)) {
    for (const id of [THAILAND_ID, ANGOLA_ID, NIGERIA_ID, ZAIRE_ID]) {
      if (id >= 0 && byId.get(id)?.controlled_by === "NONE") {
        flagCard(id, CID_DECOLONIZATION, "USSR", "adds USSR access in Africa/SE Asia");
      }
    }
  }
  if (live(CID_COLONIAL_REAR_GUARDS)) {
    for (const id of [THAILAND_ID, ANGOLA_ID, NIGERIA_ID, ZAIRE_ID]) {
      if (id >= 0 && byId.get(id)?.controlled_by === "NONE") {
        flagCard(id, CID_COLONIAL_REAR_GUARDS, "US", "adds US access in Africa/SE Asia");
      }
    }
  }
  if (live(CID_PORTUGUESE_EMPIRE) && byId.get(ANGOLA_ID)?.controlled_by !== "USSR") {
    flagCard(ANGOLA_ID, CID_PORTUGUESE_EMPIRE, "USSR", "+2 USSR in Angola & SE African St.");
  }
  if (live(CID_SOUTH_AFRICAN_UNREST) && byId.get(SOUTH_AFRICA_ID)?.controlled_by !== "USSR") {
    flagCard(SOUTH_AFRICA_ID, CID_SOUTH_AFRICAN_UNREST, "USSR", "+2 USSR in S. Africa (or +1 & +2 neighbors)");
  }
  if (live(CID_FIDEL) && byId.get(CUBA_ID)?.controlled_by !== "USSR") {
    flagCard(CUBA_ID, CID_FIDEL, "USSR", "wipes US & gives USSR Control of Cuba");
  }
  if (live(CID_ORTEGA) && (byId.get(NICARAGUA_ID)?.us_influence ?? 0) > 0) {
    flagCard(NICARAGUA_ID, CID_ORTEGA, "USSR", "wipes US in Nicaragua + free adjacent coup");
  }
  if (live(CID_PANAMA_CANAL)) {
    for (const id of [PANAMA_ID, VENEZUELA_ID]) {
      if (byId.get(id)?.controlled_by !== "US") {
        flagCard(id, CID_PANAMA_CANAL, "US", "+1 US in Panama, Costa Rica, Venezuela");
      }
    }
  }
  if (live(CID_ALLENDE) && byId.get(CHILE_ID)?.controlled_by !== "USSR") {
    flagCard(CHILE_ID, CID_ALLENDE, "USSR", "+2 USSR in Chile");
  }
  if (live(CID_IRON_LADY) && byId.get(ARGENTINA_ID)?.controlled_by === "US" && controlMargin(byId.get(ARGENTINA_ID), ARGENTINA_ID, "US") === 0) {
    flagCard(ARGENTINA_ID, CID_IRON_LADY, "USSR", "+1 USSR in Argentina breaks exact US Control");
  }
  if (live(CID_JUNTA)) {
    for (const c of MAP_METADATA.countries) {
      if ((c.region === "Central America" || c.region === "South America") && c.battleground && byId.get(c.id)?.controlled_by === "NONE") {
        addHit(hits, c.id, "neutral", { text: `${cardLabel(CID_JUNTA)}: +2 Influence & free coup/realign`, cardId: CID_JUNTA });
      }
    }
  }
  if (live(CID_LIBERATION_THEOLOGY)) {
    for (const c of MAP_METADATA.countries) {
      if (c.region === "Central America" && c.battleground && byId.get(c.id)?.controlled_by !== "USSR") {
        flagCard(c.id, CID_LIBERATION_THEOLOGY, "USSR", "+3 USSR in Central America");
      }
    }
  }
  if (live(CID_BRUSH_WAR)) {
    for (const c of MAP_METADATA.countries) {
      if (!c.battleground || c.stability > 2) continue;
      const ctl = byId.get(c.id)?.controlled_by;
      if (ctl !== "US" && ctl !== "USSR") continue;
      if (ctl === "US" && c.region === "Europe" && hasFlag(shown, "NATO_ACTIVE")) continue;
      if (friendlyControlledNeighbors(byId, c.id, ctl) <= 1) {
        flagCard(c.id, CID_BRUSH_WAR, opp(ctl), `stab ${c.stability} BG with weak neighbor defense`);
      }
    }
  }
  for (const id of chinaCardExposedIds(shown, me)) {
    addHit(hits, id, "threat", { text: "The China Card (face up): 0 overcontrol in Asia", cardId: 6 });
  }
  for (const id of chinaCardTargetsFor(shown, me)) {
    addHit(hits, id, "opportunity", { text: "Your China Card (face up): opponent 0 overcontrol in Asia", cardId: 6 });
  }

  return { lens, hits, count: hits.size };
}

// ---- Replay / Turn-Scrubber Helpers ------------------------------------------------------------

export interface TurnBookmark {
  turn: number;
  /** 0 = initial state before step 1; k = after step k (1-based). */
  step: number;
  label: string;
}

/** First step index of Setup (0) and of each Turn present in `steps`, for Turn quick-jump. */
export function turnBookmarks(start: GameState | null, steps: ReplayStep[]): TurnBookmark[] {
  const out: TurnBookmark[] = [];
  if (!start) return out;
  out.push({ turn: 0, step: 0, label: start.current_phase_name === "SETUP" ? "Setup" : `T${start.turn} start` });
  const seen = new Set<number>();
  for (let i = 0; i < steps.length; i++) {
    const snap = steps[i].state_snapshot;
    if (!snap) continue;
    if (snap.current_phase_name === "SETUP") continue;
    if (!seen.has(snap.turn)) {
      seen.add(snap.turn);
      out.push({ turn: snap.turn, step: i + 1, label: `T${snap.turn}` });
    }
  }
  return out;
}

/** Step index of the previous or next turn bookmark relative to `curStep`. */
export function adjacentTurnStep(bookmarks: TurnBookmark[], curStep: number, dir: -1 | 1, maxStep: number): number {
  if (dir < 0) {
    for (let i = bookmarks.length - 1; i >= 0; i--) {
      if (bookmarks[i].step < curStep) return bookmarks[i].step;
    }
    return 0;
  }
  for (const b of bookmarks) {
    if (b.step > curStep) return b.step;
  }
  return maxStep;
}

/** Step index of the previous or next grouped play boundary relative to `curStep`. */
export function adjacentPlayStep(playEndSteps: number[], curStep: number, dir: -1 | 1, maxStep: number): number {
  const pts = [0, ...playEndSteps.filter(s => s > 0 && s <= maxStep)];
  const unique = [...new Set(pts)].sort((a, b) => a - b);
  if (dir < 0) {
    for (let i = unique.length - 1; i >= 0; i--) {
      if (unique[i] < curStep) return unique[i];
    }
    return 0;
  }
  for (const p of unique) {
    if (p > curStep) return p;
  }
  return maxStep;
}

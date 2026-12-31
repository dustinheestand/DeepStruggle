// Bundled by tests/web/test_play_tactical.py: unit tests for web/ui/src/play/tactical.ts and
// web/ui/src/play/radar_map.ts under node.
import { pathToFileURL } from "node:url";
import { WasmEngine } from "../../../web/ui/src/engine/wasm_engine";
import { GameSession } from "../../../web/ui/src/game/session";
import { redactState } from "../../../web/ui/src/game/view";
import { startOnlineGame } from "../../../web/ui/src/game/online_session";
import { MAP_METADATA } from "../../../web/ui/src/metadata";
import {
  CIA_CREATED_ID,
  DUCK_AND_COVER_ID,
  FIVE_YEAR_PLAN_ID,
  GRAIN_SALES_ID,
  LONE_GUNMAN_ID,
  NORTH_SEA_OIL_ID,
  ORTEGA_ID,
  STAR_WARS_ID,
  WE_WILL_BURY_YOU_ID,
  cardParityOf,
  defconSuicideCardsInHand,
  northSeaOilDownCardWarn,
} from "../../../web/ui/src/game/warnings";
import {
  ANGOLA_ID,
  CANADA_ID,
  JAPAN_ID,
  PAKISTAN_ID,
  PANAMA_ID,
  TAIWAN_ID,
  THAILAND_ID,
  UK_ID,
  adjacentPlayStep,
  adjacentTurnStep,
  canLegallyCoup,
  chinaCardExposedIds,
  chinaCardTargetsFor,
  computeLens,
  computeStateAlarms,
  conditionalEffectStatus,
  countryContextTags,
  promotedNonBgsForRegion,
  turnBookmarks,
  turnCountryDeltas,
} from "../../../web/ui/src/play/tactical";
import {
  nearestCountryAt,
  renderFullBoardSvg,
  renderLoupeSvg,
  renderRadarSvg,
} from "../../../web/ui/src/play/radar_map";
import { GameState } from "../../../web/ui/src/types";

const engine = await WasmEngine.load(pathToFileURL(process.argv[2]).href);
const session = new GameSession(engine);
startOnlineGame(session, 4242);

// Advance past Setup into Turn 1 Headline / AR1.
let rng = 7;
const rand = (n: number) => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return (rng >>> 8) % n; };
for (let i = 0; i < 400 && !engine.isTerminal(); i++) {
  const st = engine.display();
  if (st.turn >= 2 && st.current_phase_name === "ACTION_ROUND") break;
  const legal: number[] = [];
  engine.mask(false).forEach((v, idx) => { if (v) legal.push(idx); });
  if (!legal.length) break;
  const err = session.applyFlat(legal[rand(legal.length)], false, 0, { source: "human", analysis: false });
  if (err) throw new Error(err);
}

function setInf(state: GameState, name: string, us: number, ussr: number): void {
  const meta = MAP_METADATA.countries.find(c => c.name === name)!;
  const node = state.countries[name];
  node.us_influence = us;
  node.ussr_influence = ussr;
  node.controlled_by = us - ussr >= meta.stability ? "US" : ussr - us >= meta.stability ? "USSR" : "NONE";
}

function freshBoard(): GameState {
  const base = structuredClone(session.start!);
  base.turn = 4;
  base.action_round = 2;
  base.current_phase_name = "ACTION_ROUND";
  base.phasing_player = "US";
  base.defcon = 3;
  base.mil_ops = { US: 0, USSR: 0 };
  base.flags = [];
  base.china_card = { holder: "US", playable: false };
  // Put all scoring cards in discard by default so tests isolate one condition at a time.
  for (const cid of [1, 2, 3, 37, 38, 79, 81]) {
    base.card_locations[String(cid)] = "DISCARD_PILE";
  }
  base.discard_pile = [1, 2, 3, 37, 38, 79, 81];
  base.removed_pile = [];
  base.unavailable_cards = [];
  // Normal Turn 4 AR2 US-phasing parity: US has 6 ARs left + 1 hold = 7 cards; USSR has 5 ARs left + 1 hold = 6 cards.
  base.hands = { US: [10, 11, 12, 13, 14, 15, 16], USSR: [17, 18, 19, 20, 21, 22] };
  base.decision_context.pending_op_card = 0;
  base.decision_context.resolving_card = 0;
  return base;
}

const checks: Record<string, boolean> = {};

// 1. Quiet clean board has 0 alarms.
{
  const s = freshBoard();
  const shown = redactState(s, "US");
  const scores = engine.regionScores(s);
  checks.quietBoardZeroAlarms = computeStateAlarms(shown, scores, "US").length === 0;
}

// 2. NORAD active + uncontrolled Canada (2/0) triggers US warn & USSR info, and clears once US controls Canada (4/0).
{
  const s = freshBoard();
  s.flags = ["NORAD_ACTIVE"];
  setInf(s, "Canada", 2, 0);
  const usShown = redactState(s, "US");
  const ussrShown = redactState(s, "USSR");
  const scores = engine.regionScores(s);
  const usAlarms = computeStateAlarms(usShown, scores, "US");
  const ussrAlarms = computeStateAlarms(ussrShown, scores, "USSR");
  const condUnarmed = conditionalEffectStatus("NORAD_ACTIVE", usShown);
  const tagsUnarmed = countryContextTags(usShown, "US");
  const promoted = promotedNonBgsForRegion("Europe", usShown, "US", new Set());

  checks.noradUnarmedUsAlarm = usAlarms.some(a => a.id === "norad-canada" && a.tone === "warn" && a.label.includes("CA 2/0 (+2)"));
  checks.noradUnarmedUssrAlarm = ussrAlarms.some(a => a.id === "norad-canada" && a.tone === "info");
  checks.noradCondStatusUnarmed = condUnarmed?.unarmed === true && condUnarmed.label === "NORAD (needs CA +2)";
  checks.noradCanadaTag = tagsUnarmed.get(CANADA_ID)?.text === "NORAD";
  checks.noradCanadaPromoted = promoted.includes(CANADA_ID);

  setInf(s, "Canada", 4, 0);
  const usArmed = redactState(s, "US");
  const condArmed = conditionalEffectStatus("NORAD_ACTIVE", usArmed);
  checks.noradArmedClearsAlarm = computeStateAlarms(usArmed, engine.regionScores(s), "US").every(a => a.id !== "norad-canada");
  checks.noradCondStatusArmed = condArmed?.unarmed === false && condArmed.label === "NORAD (armed)";
  checks.noradArmedClearsTag = !countryContextTags(usArmed, "US").has(CANADA_ID);
}

// 3. Formosan Resolution + uncontrolled Taiwan.
{
  const s = freshBoard();
  s.flags = ["FORMOSAN_RESOLUTION_ACTIVE"];
  setInf(s, "Taiwan", 1, 0);
  const shown = redactState(s, "US");
  checks.formosanUnarmed = computeStateAlarms(shown, engine.regionScores(s), "US").some(a => a.id === "formosan-taiwan" && a.label.includes("+2"));
  checks.formosanTag = countryContextTags(shown, "US").get(TAIWAN_ID)?.text === "Formosan";
  setInf(s, "Taiwan", 3, 0);
  checks.formosanArmedClears = computeStateAlarms(redactState(s, "US"), engine.regionScores(s), "US").every(a => a.id !== "formosan-taiwan");
}

// 4. Late-turn Mil Ops shortfall: silent on AR2, fires on AR6 when short of DEFCON.
{
  const s = freshBoard();
  s.turn = 2; // 6 ARs
  s.defcon = 3;
  s.mil_ops = { US: 1, USSR: 3 };
  s.action_round = 2;
  checks.milOpsSilentEarly = computeStateAlarms(redactState(s, "US"), engine.regionScores(s), "US").every(a => a.id !== "mil-ops");
  s.action_round = 5; // 2 ARs left
  checks.milOpsWarnLate = computeStateAlarms(redactState(s, "US"), engine.regionScores(s), "US").some(a => a.id === "mil-ops" && a.tone === "warn");
  s.action_round = 6; // 1 AR left
  checks.milOpsDangerLast = computeStateAlarms(redactState(s, "US"), engine.regionScores(s), "US").some(a => a.id === "mil-ops" && a.tone === "danger");
}

// 5. Face-up opponent China Card exposure on un-overcontrolled Thailand & Pakistan.
{
  const s = freshBoard();
  s.china_card = { holder: "USSR", playable: true };
  setInf(s, "Thailand", 2, 0); // exact stab 2 -> exposed
  setInf(s, "Vietnam", 0, 2);  // USSR directly adjacent to Thailand
  setInf(s, "Pakistan", 2, 0); // exact stab 2 -> exposed
  setInf(s, "Afghanistan", 0, 1); // USSR adjacent to Pakistan
  setInf(s, "Japan", 4, 0);    // exact stab 4, but USSR only in Indonesia (2 hops away, NOT adjacent!)
  setInf(s, "Indonesia", 0, 1);
  setInf(s, "Philippines", 1, 0);
  const shown = redactState(s, "US");
  const exposed = chinaCardExposedIds(shown, "US");
  checks.chinaCardDetectsThPk = exposed.includes(THAILAND_ID) && exposed.includes(PAKISTAN_ID);
  checks.chinaCardSkipsNonAdjacentJapan = !exposed.includes(JAPAN_ID);
  checks.chinaCardAlarm = computeStateAlarms(shown, engine.regionScores(s), "US").some(a => a.id === "china-card-exposed");
  checks.chinaCardTag = countryContextTags(shown, "US").get(THAILAND_ID)?.text === "CC";

  // Overcontrolling both clears the exposure.
  setInf(s, "Thailand", 3, 0);
  setInf(s, "Pakistan", 3, 0);
  checks.chinaCardOvercontrolClears = chinaCardExposedIds(redactState(s, "US"), "US").length === 0;

  // Face-down China Card never fires even at exact stability.
  setInf(s, "Thailand", 2, 0);
  s.china_card = { holder: "USSR", playable: false };
  checks.chinaCardFaceDownSilent = chinaCardExposedIds(redactState(s, "US"), "US").length === 0;
}

// 6. Live scoring cliff & hard cap <= 4 alarms.
{
  const s = freshBoard();
  s.flags = ["NORAD_ACTIVE", "FORMOSAN_RESOLUTION_ACTIVE"];
  setInf(s, "Canada", 2, 0);
  setInf(s, "Taiwan", 0, 0);
  s.turn = 2;
  s.action_round = 6;
  s.defcon = 3;
  s.mil_ops = { US: 0, USSR: 3 };
  s.china_card = { holder: "USSR", playable: true };
  setInf(s, "Thailand", 2, 0);
  setInf(s, "Laos/Cambodia", 0, 1);
  // Make Europe Scoring live and give USSR all 5 BGs + extra country -> Europe Control danger!
  s.discard_pile = s.discard_pile.filter(x => x !== 2);
  s.card_locations["2"] = "DRAW_DECK";
  for (const nm of ["West Germany", "France", "Italy", "East Germany", "Poland", "Austria"]) setInf(s, nm, 0, 5);
  const alarms = computeStateAlarms(redactState(s, "US"), engine.regionScores(s), "US");
  checks.europeControlTopAlarm = alarms[0]?.id === "ctrl-opp-0" && alarms[0]?.tone === "danger";
  checks.alarmsHardCapped = alarms.length <= 4;

  // Symmetric alerts: USSR sees its own Control opportunity, and fragile Domination alerts both sides.
  const ussrCtrlAlarms = computeStateAlarms(redactState(s, "USSR"), engine.regionScores(s), "USSR");
  checks.europeControlSymmetricForHolder = ussrCtrlAlarms.some(a => a.id === "ctrl-me-0");

  const domS = freshBoard();
  // Make Asia Scoring live; USSR holds thin Domination (2 BGs / 3 countries vs US 1 BG / 2 countries).
  domS.discard_pile = domS.discard_pile.filter(x => x !== 1);
  domS.card_locations["1"] = "DRAW_DECK";
  setInf(domS, "North Korea", 0, 3);
  setInf(domS, "Pakistan", 0, 2);
  setInf(domS, "Afghanistan", 0, 2);
  setInf(domS, "Japan", 4, 0);
  setInf(domS, "Australia", 4, 0);
  const scoresDom = engine.regionScores(domS);
  const ussrDomAlarms = computeStateAlarms(redactState(domS, "USSR"), scoresDom, "USSR");
  const usDomAlarms = computeStateAlarms(redactState(domS, "US"), scoresDom, "US");
  checks.symmetricDomDefend = ussrDomAlarms.some(a => a.id === "dom-defend-1");
  checks.symmetricDomBreak = usDomAlarms.some(a => a.id === "dom-break-1");

  // Symmetric China Card opportunity for the holder.
  domS.china_card = { holder: "US", playable: true };
  setInf(domS, "India", 3, 0); // US adjacent to Pakistan (which USSR holds at exact stab 2/0)
  checks.symmetricChinaCardOpportunity = chinaCardTargetsFor(redactState(domS, "US"), "US").includes(PAKISTAN_ID)
    && computeStateAlarms(redactState(domS, "US"), scoresDom, "US").some(a => a.id === "china-card-opportunity");

  // 6b. Symmetric card-count deficit ("down a card") alarms & North Sea Oil Event warning.
  const cardS = freshBoard(); // T4 AR2 US phasing: normal US=7 (6 left+1 hold), USSR=6 (5 left+1 hold)
  checks.normalParityNoDeficit = cardParityOf(redactState(cardS, "US"), "US")?.down === 0
    && cardParityOf(redactState(cardS, "US"), "USSR")?.down === 0
    && northSeaOilDownCardWarn(redactState(cardS, "US"), "US") === null;

  // Drop US down 1 card (6 cards for 6 regular ARs -> 0 hold card).
  cardS.hands.US = [NORTH_SEA_OIL_ID, 11, 12, 13, 14, 15];
  const usDown1 = redactState(cardS, "US");
  const ussrSeesUsDown1 = redactState(cardS, "USSR");
  checks.usDown1Parity = cardParityOf(usDown1, "US")?.down === 1
    && cardParityOf(ussrSeesUsDown1, "US")?.down === 1;
  checks.usDown1AlarmForUs = computeStateAlarms(usDown1, engine.regionScores(cardS), "US")
    .some(a => a.id === "cards-down-me" && a.tone === "warn" && a.label.includes("down 1 card"));
  checks.usDown1AlarmForUssr = computeStateAlarms(ussrSeesUsDown1, engine.regionScores(cardS), "USSR")
    .some(a => a.id === "cards-down-opp" && a.tone === "info" && a.label.includes("US down 1 card"));
  checks.nsoWarnsNoCard = northSeaOilDownCardWarn(usDown1, "US") === "noCard";

  // With playable US China Card while down 1 card -> warns AR8 requires China Card.
  cardS.china_card = { holder: "US", playable: true };
  checks.nsoWarnsNeedsChina = northSeaOilDownCardWarn(redactState(cardS, "US"), "US") === "needsChina";

  // Down 2 cards -> danger alarm ("1 AR short") and noCard even with China Card.
  cardS.hands.US = [NORTH_SEA_OIL_ID, 11, 12, 13, 14];
  const usDown2 = redactState(cardS, "US");
  checks.usDown2DangerAlarm = computeStateAlarms(usDown2, engine.regionScores(cardS), "US")
    .some(a => a.id === "cards-down-me" && a.tone === "danger" && a.label.includes("1 AR short"));
  checks.nsoDown2NoCardEvenWithChina = northSeaOilDownCardWarn(usDown2, "US") === "noCard";

  // 6c. DEFCON suicide cards in hand: Grain Sales (USSR unconditional w/ BG), Duck & Cover, CIA,
  //     Lone Gunman, We Will Bury You, Ortega (only w/ US in Cuba), Star Wars (Space lead + lethal discard),
  //     Five Year Plan (only alongside another US DEFCON card), and fog-of-war safety for opponent hand.
  const dS = freshBoard();
  dS.defcon = 2;
  setInf(dS, "Cuba", 0, 3); // USSR has CA BG -> Grain Sales & CIA are lethal at DEFCON 2
  setInf(dS, "Panama", 2, 0); // US has CA BG -> Lone Gunman is lethal at DEFCON 2
  // USSR holds Grain Sales + Five Year Plan (no Duck & Cover needed!) -> Grain Sales lethal AND FYP risky!
  dS.hands.USSR = [GRAIN_SALES_ID, FIVE_YEAR_PLAN_ID, 17, 18, 19, 20];
  dS.card_locations[String(GRAIN_SALES_ID)] = "HAND_USSR_UNKNOWN";
  dS.card_locations[String(FIVE_YEAR_PLAN_ID)] = "HAND_USSR_UNKNOWN";
  // US holds Lone Gunman + Ortega (Cuba has 0 US -> Ortega NOT suicide yet)
  dS.hands.US = [LONE_GUNMAN_ID, ORTEGA_ID, 10, 11, 12, 13, 14];
  dS.card_locations[String(LONE_GUNMAN_ID)] = "HAND_US_UNKNOWN";
  dS.card_locations[String(ORTEGA_ID)] = "HAND_US_UNKNOWN";

  const ussrDefView = redactState(dS, "USSR");
  const usDefView = redactState(dS, "US");
  const ussrSuicides = defconSuicideCardsInHand(ussrDefView, "USSR").map(c => c.id);
  const usSuicidesNoCuba = defconSuicideCardsInHand(usDefView, "US").map(c => c.id);
  checks.defconGrainSalesAndFypForUssr = ussrSuicides.includes(GRAIN_SALES_ID) && ussrSuicides.includes(FIVE_YEAR_PLAN_ID);
  checks.defconLoneGunmanYesOrtegaNoWithoutCuba = usSuicidesNoCuba.includes(LONE_GUNMAN_ID) && !usSuicidesNoCuba.includes(ORTEGA_ID);
  // Fog-of-war: US must NOT see USSR's hidden Grain Sales!
  checks.defconHiddenOppNoLeak = defconSuicideCardsInHand(usDefView, "USSR").length === 0
    && computeStateAlarms(usDefView, engine.regionScores(dS), "US").every(a => a.id !== "defcon-suicide-opp");
  checks.defconSuicideDangerAtDefcon2 = computeStateAlarms(ussrDefView, engine.regionScores(dS), "USSR")
    .some(a => a.id === "defcon-suicide-me" && a.tone === "danger" && a.label.includes("Grain Sales"));

  // Put US influence in Cuba -> Ortega now becomes a DEFCON suicide card for US!
  setInf(dS, "Cuba", 1, 3);
  checks.defconOrtegaYesWithUsInCuba = defconSuicideCardsInHand(redactState(dS, "US"), "US").some(c => c.id === ORTEGA_ID);

  // At DEFCON 3 -> alert downgrades to amber warn with "(DEFCON 3)".
  dS.defcon = 3;
  checks.defconSuicideWarnAtDefcon3 = computeStateAlarms(redactState(dS, "USSR"), engine.regionScores(dS), "USSR")
    .some(a => a.id === "defcon-suicide-me" && a.tone === "warn" && a.label.includes("DEFCON 3"));

  // Reveal USSR's Grain Sales (HAND_USSR_KNOWN) -> US now gets symmetric info alert!
  dS.defcon = 2;
  dS.card_locations[String(GRAIN_SALES_ID)] = "HAND_USSR_KNOWN";
  checks.defconRevealedOppShowsInfo = computeStateAlarms(redactState(dS, "US"), engine.regionScores(dS), "US")
    .some(a => a.id === "defcon-suicide-opp" && a.tone === "info" && a.label.includes("Grain Sales"));

  // Five Year Plan ALONE (no other US DEFCON card) is NOT a DEFCON suicide card.
  const fypOnly = freshBoard();
  fypOnly.defcon = 2;
  fypOnly.hands.USSR = [FIVE_YEAR_PLAN_ID, 17, 18, 19, 20, 21];
  checks.defconFypAloneSafe = defconSuicideCardsInHand(redactState(fypOnly, "USSR"), "USSR").length === 0;

  // Star Wars in USSR hand when US leads Space + Duck and Cover in discard -> DEFCON suicide!
  const swS = freshBoard();
  swS.defcon = 2;
  swS.space = { US: 3, USSR: 1 };
  swS.discard_pile = [...swS.discard_pile, DUCK_AND_COVER_ID];
  swS.hands.USSR = [STAR_WARS_ID, 17, 18, 19, 20, 21];
  checks.defconStarWarsWithSpaceLeadAndDiscard = defconSuicideCardsInHand(redactState(swS, "USSR"), "USSR").some(c => c.id === STAR_WARS_ID);
  // Keep unused-import sanity for CIA & WWBY with direct checks.
  swS.hands.USSR = [CIA_CREATED_ID, 17, 18, 19, 20, 21];
  swS.hands.US = [WE_WILL_BURY_YOU_ID, 10, 11, 12, 13, 14, 15];
  checks.defconCiaAndWwby = defconSuicideCardsInHand(redactState(swS, "USSR"), "USSR").some(c => c.id === CIA_CREATED_ID)
    && defconSuicideCardsInHand(redactState(swS, "US"), "US").some(c => c.id === WE_WILL_BURY_YOU_ID);
}

// 7. Scan Lenses: Actionable Fragile + Live Cards (fog-of-war invariant: deck vs opp hand gives identical hits!).
{
  const sDeck = freshBoard();
  sDeck.flags = ["NORAD_ACTIVE", "US_JAPAN_PACT_ACTIVE"];
  sDeck.defcon = 3;
  setInf(sDeck, "Canada", 2, 0);
  setInf(sDeck, "United Kingdom", 4, 0); // uncontrolled UK
  setInf(sDeck, "Thailand", 2, 0);       // exact stability, USSR adjacent via Vietnam+Laos -> threatened
  setInf(sDeck, "Laos/Cambodia", 0, 1);  // USSR adjacent to Thailand
  setInf(sDeck, "Italy", 2, 2);          // contested BG (US has influence -> actionable)
  setInf(sDeck, "Japan", 4, 0);          // exact stability, US/Japan Pact + DEFCON 3 + no USSR adj -> SAFE!
  setInf(sDeck, "Zaire", 1, 0);          // US adjacent to empty Angola; USSR NOT adjacent!
  setInf(sDeck, "Angola", 0, 0);
  setInf(sDeck, "Panama", 0, 2);         // USSR exact stab at DEFCON 3 -> US can legally coup!
  // Put all threat cards in discard except Special Relationship (#105) so actionability is isolated cleanly.
  for (let cid = 1; cid <= 110; cid++) {
    sDeck.card_locations[String(cid)] = "DISCARD_PILE";
  }
  sDeck.discard_pile = Array.from({ length: 110 }, (_, i) => i + 1).filter(id => id !== 105);
  sDeck.card_locations["105"] = "DRAW_DECK";

  const sOppHand = structuredClone(sDeck);
  sOppHand.card_locations["105"] = "HAND_USSR_UNKNOWN";
  sOppHand.hands.USSR = [105];

  const usDeck = redactState(sDeck, "US");
  const ussrDeck = redactState(sDeck, "USSR");
  const usOpp = redactState(sOppHand, "US");

  const fragileUs = computeLens("fragile", usDeck, "US", new Map());
  const fragileUssrNoDecol = computeLens("fragile", ussrDeck, "USSR", new Map());
  checks.fragileHitsCanadaForUs = fragileUs.hits.has(CANADA_ID);
  checks.fragileSkipsCanadaForUssr = !fragileUssrNoDecol.hits.has(CANADA_ID);
  checks.fragileHitsThailand = fragileUs.hits.has(THAILAND_ID);
  checks.fragileHitsContestedItaly = fragileUs.hits.has(MAP_METADATA.countries.find(c => c.name === "Italy")!.id);
  // Mid-war Angola: highlighted for US (adjacent via Zaire), NOT for USSR (no adjacency, no Decol).
  checks.fragileAngolaUsYes = fragileUs.hits.has(ANGOLA_ID);
  checks.fragileAngolaUssrNoWithoutDecol = !fragileUssrNoDecol.hits.has(ANGOLA_ID);
  // Safe Japan (4/0 under US/Japan Pact, DEFCON 3, no USSR adj/cards) is NOT fragile for either side.
  checks.fragileSkipsSafeJapan = !fragileUs.hits.has(JAPAN_ID) && !fragileUssrNoDecol.hits.has(JAPAN_ID);
  // Enemy Panama (0/2) at DEFCON 3 is actionable for US via legal coup, but NOT at DEFCON 2 (no Nuclear Subs).
  checks.fragilePanamaLegalCoupAtDefcon3 = fragileUs.hits.has(PANAMA_ID);
  const sDefcon2 = structuredClone(sDeck);
  sDefcon2.defcon = 2;
  checks.fragilePanamaBlockedAtDefcon2 = !canLegallyCoup(sDefcon2, new Map(Object.values(sDefcon2.countries).map(c => [c.id, c])), PANAMA_ID, "US")
    && !computeLens("fragile", redactState(sDefcon2, "US"), "US", new Map()).hits.has(PANAMA_ID);

  // Give USSR Decolonization (#30) in hand -> now Angola IS highlighted for USSR!
  const sUssrDecol = structuredClone(sDeck);
  sUssrDecol.card_locations["30"] = "HAND_USSR_UNKNOWN";
  sUssrDecol.discard_pile = sUssrDecol.discard_pile.filter(x => x !== 30);
  sUssrDecol.hands.USSR = [...sUssrDecol.hands.USSR, 30];
  const fragileUssrWithDecol = computeLens("fragile", redactState(sUssrDecol, "USSR"), "USSR", new Map());
  checks.fragileAngolaUssrYesWithDecol = fragileUssrWithDecol.hits.has(ANGOLA_ID)
    && (fragileUssrWithDecol.hits.get(ANGOLA_ID)?.reasons.some(r => r.cardId === 30) ?? false);

  const cardsDeck = computeLens("cards", usDeck, "US", new Map());
  const cardsOpp = computeLens("cards", usOpp, "US", new Map());
  checks.liveCardsHitsUkSpecialRel = cardsDeck.hits.get(UK_ID)?.reasons.some(r => r.cardId === 105) ?? false;
  checks.liveCardsSkipsDiscardedSuez = !(cardsDeck.hits.get(UK_ID)?.reasons.some(r => r.cardId === 28) ?? false);
  checks.liveCardsFogOfWarSafe = JSON.stringify([...cardsDeck.hits.entries()]) === JSON.stringify([...cardsOpp.hits.entries()]);
}

// 8. Radar, Loupe, and Full-Board SVG rendering, continent delimiters, and Pacific US-Japan wrap.
{
  const s = freshBoard();
  s.flags = ["NORAD_ACTIVE"];
  setInf(s, "Canada", 2, 0);
  setInf(s, "Italy", 2, 2);
  setInf(s, "West Germany", 5, 0);
  const shown = redactState(s, "US");
  const opts = {
    shown,
    me: "US" as const,
    targets: new Set([CANADA_ID]),
    changed: new Set([CANADA_ID]),
    contextTags: countryContextTags(shown, "US"),
    lens: computeLens("board", shown, "US", new Map()),
  };
  const radarSvg = renderRadarSvg(opts);
  const nodeMatches = radarSvg.match(/data-radar-id="/g) || [];
  checks.radarRendersAll84Countries = nodeMatches.length === 84;
  checks.radarDrawsPartialDash = radarSvg.includes('stroke-dasharray="4 2"');
  checks.radarDrawsAlarmRing = radarSvg.includes("radar-ring-alarm");
  checks.radarHasAll6ContinentBorders = (radarSvg.match(/class="radar-continent-border"/g) || []).length === 6
    && radarSvg.includes('data-border="eu-ca"');
  checks.radarWrapsUsJapanPacific = radarSvg.includes('class="radar-pacific"') && !radarSvg.includes('x1="85" y1="230" x2="945" y2="280"');

  const caPos = MAP_METADATA.countries.find(c => c.id === CANADA_ID)!.pos!;
  checks.nearestFindsCanada = nearestCountryAt(caPos[0] + 2, caPos[1] - 1) === CANADA_ID;
  const loupeSvg = renderLoupeSvg(opts, caPos[0], caPos[1]);
  checks.loupeShowsCanadaAbbr = loupeSvg.includes(">CA<") && loupeSvg.includes(">2<");

  const fullLabelFree = renderFullBoardSvg({ ...opts, showCodes: false });
  const fullWithCodes = renderFullBoardSvg({ ...opts, showCodes: true });
  checks.fullBoardAll84 = (fullLabelFree.match(/data-fb-country="/g) || []).length === 84;
  checks.fullBoardLabelFreeHasNumbersNoCodes = fullLabelFree.includes(">5<") && !fullLabelFree.includes(">WG<");
  checks.fullBoardCodesToggleAddsAbbr = fullWithCodes.includes(">WG<");
  checks.fullBoardHasContinentBordersAndPacific = (fullLabelFree.match(/class="radar-continent-border"/g) || []).length === 6
    && fullLabelFree.includes('data-border="eu-ca"')
    && !fullLabelFree.includes('x1="85" y1="230" x2="945" y2="280"');
}

// 9. Turn bookmarks, play navigation, and turn deltas over real played session steps.
{
  const bms = turnBookmarks(session.start, session.steps);
  const deltas = turnCountryDeltas(session.start, session.steps, session.steps.length, session.state().turn);
  checks.turnBookmarksHasSetupAndT1 = bms.length >= 2 && bms[0].step === 0 && bms.some(b => b.turn === 1);
  checks.adjacentTurnForwardAndBack = adjacentTurnStep(bms, 0, 1, session.steps.length) === bms[1].step
    && adjacentTurnStep(bms, bms[1].step, -1, session.steps.length) === 0;
  checks.adjacentPlayNav = adjacentPlayStep([5, 12, 20], 12, -1, 30) === 5
    && adjacentPlayStep([5, 12, 20], 12, 1, 30) === 20;
  checks.turnDeltasMap = deltas instanceof Map;
}

console.log(JSON.stringify({ checks }));

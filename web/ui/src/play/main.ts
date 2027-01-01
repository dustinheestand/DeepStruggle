/**
 * The phone page (play.html): a game against a friend -- or both sides on one device, for
 * practice -- shown in summaries rather than on the map.
 *
 * - The top strip: turn and round, DEFCON, VP, Military Ops, the Space Race, the China Card, and
 *   the connection and whose move it is.
 * - Board: one tile per region -- each side's battlegrounds and countries ("bg-total", blue for
 *   the US, red for the USSR), the standing, what a scoring would give now, where its scoring card
 *   is, the targets the open decision offers there -- and "what happened" since your last move.
 *   A tap opens that region's countries as a list, where the targets are chosen.
 * - Hand: your cards (a tap shows the text), the other hand's size, the deck and the discards.
 * - History: every play, newest first, each with its upshot in short -- "Asia 2-5/2-5 → 3-6/2-5",
 *   the countries it changed, VP and DEFCON -- and its full lines on a tap.
 * - The decision: the workbench's own HUD (action_hud.ts), so every decision the engine has is
 *   offered, and the hand when a card is to be played.
 *
 * Take-backs: online, your steps stay on this phone until you send them -- you may take them back
 * until then -- except that a step that rolls a die or shows you a card you had not seen (a draw, a
 * peek, the other hand) is sent at once and cannot be taken back. When the decision passes to your
 * friend, Send hands it over.
 */
import "./play.css";
import { WasmEngine } from "../engine/wasm_engine";
import { GameSession } from "../game/session";
import { ActionLogItem, GameState, MicroAction, RecentRoll, RegionScores, RegionalStatus } from "../types";
import { ActionHud } from "../action_hud";
import { ConfirmModalSpec, confirmModalHtml } from "../confirm_modal";
import { cmcPayoffDecision } from "../game/cmc";
import {
  NORTH_SEA_OIL_ID, activeTrap, cardParityOf, defconSuicidePlayCard, flowerPowerApplies, handSizeOf,
  isTrapDiscardChoice, northSeaOilDownCardWarn, stepConfirmSpec, wouldLoseToHeldScoring,
} from "../game/warnings";
import { redactState } from "../game/view";
import { lastTurnOf } from "../game/last_turn";
import {
  LiveMovesEvent, OnlineGame, abandonRoom, createRoomAsking, fetchRoom, pushKey, requestReview, reviewUrl, roomSocketUrl, seatLink, setDiscordSeat, setNtfySeat,
  subscribeSeat, testDiscordWebhook, testPushSeat, unsubscribeSeat, webSocketConnect,
} from "../game/online";
import { MAX_PLAYER_NOTE, ReviewMeta, RoomSnapshot, Seat, SeatNote, WireStep, normalizeDiscordWebhook, otherSeat } from "../game/online_protocol";
import { loadLocalNote, practiceNoteKey, reconcileRemoteNote, roomNoteKey, saveLocalNote, syncTextareaValue } from "../game/notes";
import {
  PlayPrefKey, getPlayPref, getPlayPrefs, initUiPrefs, onPlayPrefsChange,
  setAllBoardAids, setPlayPref,
} from "../ui_prefs";
import {
  applyWireSteps, isSimultaneousHeadline, nextTurnNote, sessionSteps, startOnlineGame, validateSimultaneousHeadline,
  viewForSimultaneousHeadline,
} from "../game/online_session";
import { OnlineUndoTarget, onlineUndoTarget, stepInfoExposure } from "../game/online_undo";
import { PLAY_ENDPOINT } from "../build_info";
import { CARDS_METADATA, MAP_METADATA } from "../metadata";
import { escapeHtml } from "../html";
import { LogLine, cardSpan, isCardArg, isCountryArg, lineHtml, messageHtml, param, strParam } from "../game/log";
import { groupLog, replayItems } from "../game/log_view";
import { EFFECT_INFO_MAP, activeEffectFlags, effectRegions, effectText } from "../cards_view";
import { spaceRaceBoxes } from "../tracks_view";
import { SHORT_NAMES } from "../map_view";
import { describeRoll } from "../roll_tray";
import { ReplayFile, ReplayStep } from "../replay_controls";
import { ABBR, MAP_W, SP_H, SP_W, regionMap } from "./region_map";
import { RadarRenderOpts, renderRadarSvg } from "./radar_map";
import { FullBoardController, bindRadarStage } from "./radar_ui";
import {
  ScanLens, StateAlarm, adjacentPlayStep, adjacentTurnStep, computeLens, computeStateAlarms,
  conditionalEffectStatus, countryContextTags, isEffectiveBattleground, needToControl,
  promotedNonBgsForRegion, turnBookmarks, turnCountryDeltas,
} from "./tactical";
import { cardDescription, cardName, countryName, initLanguage, Message, regionName, sideName, t } from "../i18n";
import { endingLabel } from "../i18n/enums";
import {
  Count, HistoryEntry, HistoryPart, NORAD_CARD_ID, OutcomeItem, OutcomePart, countriesById, REGIONS, SCORING_CARDS,
  SE_ASIA, Upshot, cardWhere, countText, history, isEmptyUpshot, isSeaScoringRemoved, notableLines, outcomeForSteps,
  regionCountries, regionCounts, roundsIn, SCORING_VALUES, sinceLastMove, spaceAbilities,
} from "./summary";

type Tab = "board" | "hand" | "history";

const CARD = new Map(CARDS_METADATA.map(c => [c.id, c]));
const COUNTRY = new Map(MAP_METADATA.countries.map(c => [c.id, c]));

const sideCls = (s: string) => (s === "US" ? "us" : s === "USSR" ? "ussr" : "");

/** "AR3/6": the round and how many the phasing side has this turn (roundsIn). */
function arText(s: GameState): string {
  const side = s.phasing_player === "US" || s.phasing_player === "USSR" ? s.phasing_player : null;
  return side ? `AR${s.action_round}/${roundsIn(s, side)}` : `AR${s.action_round}`;
}

function deciderOf(s: GameState): Seat | null {
  const p = s.decision_context?.decision_player;
  return p === "US" || p === "USSR" ? p : null;
}

const GAMES_KEY = "ts.play.games";
const BROWSER_NOTIFY_KEY = "ts.play.notify.browser";
const LEGACY_NOTIFY_PREFIX = "ts.play.notify.";
const DISCORD_KEY = "ts.play.discord";
const NTFY_KEY = "ts.play.ntfy";
const NTFY_DRAFT_KEY = "ts.play.ntfy.draft";
const NTFY_TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Read the global browser-push endpoint flag, migrating any legacy per-room `ts.play.notify.<room>` key. */
function readBrowserNotifyEndpoint(): string | null {
  try {
    const direct = localStorage.getItem(BROWSER_NOTIFY_KEY);
    if (direct) return direct;
    let migrated: string | null = null;
    const legacyKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LEGACY_NOTIFY_PREFIX) && k !== BROWSER_NOTIFY_KEY) {
        legacyKeys.push(k);
        if (!migrated) migrated = localStorage.getItem(k);
      }
    }
    if (migrated) localStorage.setItem(BROWSER_NOTIFY_KEY, migrated);
    for (const k of legacyKeys) localStorage.removeItem(k);
    return migrated;
  } catch {
    return null;
  }
}

function clearBrowserNotifyEndpoint(): void {
  try {
    localStorage.removeItem(BROWSER_NOTIFY_KEY);
    const legacyKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(LEGACY_NOTIFY_PREFIX)) legacyKeys.push(k);
    }
    for (const k of legacyKeys) localStorage.removeItem(k);
  } catch { /* no storage */ }
}

/** Extract an ntfy.sh topic from a bare topic or an ntfy.sh / ntfy:// URL, or null if invalid. */
function parseNtfyTopic(raw: string): string | null {
  let s = raw.trim();
  s = s.replace(/^(?:https?|ntfy):\/\/ntfy\.sh\//i, "").replace(/\/+$/, "");
  return NTFY_TOPIC_RE.test(s) ? s : null;
}

interface SavedSeat {
  room: string;
  side: Seat;
  url: string;
  at: string;
}

function loadGames(): SavedSeat[] {
  try {
    const v = JSON.parse(localStorage.getItem(GAMES_KEY) || "[]");
    return Array.isArray(v) ? v.filter(g => g && typeof g.url === "string" && (g.side === "US" || g.side === "USSR")) : [];
  } catch {
    return [];
  }
}

function compareIsoDesc(a: string, b: string): number {
  const ta = Date.parse(a), tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
  return b.localeCompare(a);
}

function formatGameDate(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString();
}

function updateGameDate(room: string, at: string): void {
  try {
    const list = loadGames();
    let changed = false;
    const next = list.map(g => {
      if (g.room !== room || g.at === at) return g;
      changed = true;
      return { ...g, at };
    });
    if (changed) {
      next.sort((a, b) => compareIsoDesc(a.at ?? "", b.at ?? ""));
      localStorage.setItem(GAMES_KEY, JSON.stringify(next));
    }
  } catch { /* no storage */ }
}

function forgetGame(room: string): void {
  try {
    localStorage.setItem(GAMES_KEY, JSON.stringify(loadGames().filter(g => g.room !== room)));
  } catch { /* no storage */ }
}

/** A VAPID key (base64url) as PushManager.subscribe takes it. */
function urlB64ToBytes(s: string): Uint8Array<ArrayBuffer> {
  const t64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t64 + "=".repeat((4 - (t64.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The service worker's word of the next push to reach this device (sw.js posts every one to the
 *  open pages, with the error if showing it failed), or null if none comes within `ms`. */
function nextPush(ms: number): Promise<{ body: string; error: string } | null> {
  return new Promise(resolve => {
    const sw = navigator.serviceWorker;
    const done = (v: { body: string; error: string } | null) => {
      clearTimeout(timer);
      sw.removeEventListener("message", onMessage);
      resolve(v);
    };
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { t?: string; body?: string; error?: string } | null;
      if (d?.t === "push") done({ body: d.body ?? "", error: d.error ?? "" });
    };
    const timer = setTimeout(() => done(null), ms);
    sw.addEventListener("message", onMessage);
  });
}

class PlayApp {
  private engine!: WasmEngine;
  private session!: GameSession;
  private hud = new ActionHud(a => this.act(a));
  private online: OnlineGame | null = null;
  private practice = false;
  private room = "";
  private seat = "";
  private invite = "";
  private invited = false;
  /** Steps sent, or that must be: the ones before it cannot be taken back. */
  private committed = 0;
  /** Simultaneous headline chosen on this device, waiting for Send (take-back until sent). */
  private pendingHeadline: { at: number; step: WireStep } | null = null;
  /** The last headline status drawn, so a change from the relay forces a redraw. */
  private lastHeadlineKey = "";
  /** The last review status drawn, so live review uploads update the bar immediately. */
  private lastReviewsKey = "";
  /** The last online undo availability drawn, so relay acks / undoPending update the bar cleanly. */
  private lastUndoKey = "";
  /** Captured right before a rewind rebuilds the session so we know whether to alert the player. */
  private prevSyncWasMyTurn = false;
  private prevSyncHadPending = false;
  /** The last-move timestamp persisted for this room in `ts.play.games`. */
  private lastSavedUpdated = "";
  /** Whether this page has already asked the relay to trigger an auto-review for this finished game. */
  private reviewRequested = false;
  private tab: Tab = "board";
  private region: string | null = null;
  private expanded = new Set<number>();
  private full: GameState | null = null;
  private shown: GameState | null = null;
  private scores: RegionScores | null = null;
  private viewSide: Seat = "US";
  private wasMine = false;
  /** The game was over at the last update: the game-over modal opens once when it ends. */
  private wasOver = false;
  /** The online game started or played steps since the board was drawn. */
  private boardDirty = true;
  private collapsed = false;
  private baseTitle = document.title;
  /** Kind of sheet currently open: "outcome" extends in place on further live moves, "gameover"
   *  refreshes in place on review/send updates, "form" is never clobbered. */
  private sheetKind: "outcome" | "gameover" | "confirm" | "form" | "other" | null = null;
  private confirmResolver: ((ok: boolean) => void) | null = null;
  /** Step range currently shown in an open outcome modal (1-based, inclusive). */
  private outcomeRange: { from: number; to: number } | null = null;
  /** Step range shown as the deciding play in an open game-over modal (1-based, inclusive). */
  private gameOverRange: { from: number; to: number } | null = null;
  private gameOverDismissedMemo = false;
  /** Private per-seat scratchpad notes for the active game (synced via the relay online). */
  private noteKey: string | null = null;
  private noteText = "";
  private noteDirty = false;
  private noteSendTimer: ReturnType<typeof setTimeout> | null = null;
  private noteEditing = false;
  /** A region as a grid of cards or as a map (region_map.ts); this device's choice. */
  private regionView: "grid" | "map" = (() => {
    // "cards" is what the grid was called at first.
    try { return ["grid", "cards"].includes(localStorage.getItem("ts.play.regionView") ?? "") ? "grid" : "map"; } catch { return "map"; }
  })();
  /** Expandable full-screen global board overlay controller. */
  private fullBoard!: FullBoardController;
  /** Active Scan Lens on the Global Tactical Radar. */
  private radarLens: ScanLens = "board";
  /** Country currently focused in the Radar's inline lens callout. */
  private radarFocusId: number | null = null;
  /** Time-travel / replay scrubber state (works on live games, finished games, and loaded .tslog.json files). */
  private replayActive = false;
  private replayStep = 0;
  private replaySide: Seat = "US";
  private replayExternal: { title: string; start: GameState; steps: ReplayStep[]; logs: ActionLogItem[] } | null = null;
  private initialStepParam: number | null = null;
  private initialTurnParam: number | null = null;
  private initialJumpApplied = false;

  async boot() {
    initUiPrefs();
    onPlayPrefsChange(() => this.onPrefsChanged());
    const p = new URLSearchParams(location.search);
    this.room = p.get("room") || "";
    this.seat = p.get("seat") || "";
    this.invite = p.get("invite") || "";
    const stepParam = p.get("step");
    const turnParam = p.get("turn");
    this.initialStepParam = stepParam !== null && /^\d+$/.test(stepParam) ? Number(stepParam) : null;
    this.initialTurnParam = turnParam !== null && /^\d+$/.test(turnParam) ? Number(turnParam) : null;
    this.hud.online = true;   // no die to force here, and the hidden side is a person
    this.hud.influenceHtml = (us, ussr) => `<span class="hud-inf"><span class="us">${us}</span>/<span class="ussr">${ussr}</span></span>`;
    this.fullBoard = new FullBoardController(document.getElementById("play-fullboard")!, {
      getOpts: () => this.radarOpts(),
      getDecisionPrompt: () => this.fullBoardPrompt(),
      getLens: () => this.radarLens,
      setLens: (lens) => {
        this.radarLens = lens;
        this.radarFocusId = null;
        if (this.shown) this.renderMain();
      },
      canPin: () => getPlayPref("pins"),
      isPinned: (id) => this.isPinned(id),
      togglePin: (id) => this.togglePin(id),
      onTarget: (id) => {
        this.act({ decision_type: this.engine.layout.decision_types.POINT_NODE, primary_id: id, secondary_id: 0, flags: 0 });
      },
      onOpenRegion: (reg) => {
        this.tab = "board";
        this.region = reg;
        this.renderTabs();
        this.renderMain();
      },
      onShowCard: (cid) => this.showCard(cid),
      onClose: () => {
        if (this.shown) this.renderMain();
      },
    });
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL })
        .catch(e => console.warn("service worker:", e));
    }
    this.bindChrome();
    // Until the game is on the board, say what it waits for: the engine (a few MB), then the relay.
    this.main().innerHTML = `<p class="play-wait">${t("app:play.loadingEngine")}</p>`;
    try {
      this.engine = await WasmEngine.load();
    } catch (e) {
      this.main().innerHTML = `<p class="play-error">${escapeHtml(String(e))}</p>`;
      return;
    }
    this.session = new GameSession(this.engine);
    if (this.room) this.startOnline();
    else this.renderStart();
  }

  private main(): HTMLElement {
    return document.getElementById("play-main")!;
  }

  // ---- starting --------------------------------------------------------------------------------

  private measureCssPx(prop: "padding-bottom", css: string): number {
    const probe = document.createElement("div");
    probe.style.cssText = `position:fixed;visibility:hidden;pointer-events:none;top:0;width:0;height:0;${prop}:${css}`;
    document.body.append(probe);
    const val = parseFloat(getComputedStyle(probe).getPropertyValue(prop)) || 0;
    probe.remove();
    return val;
  }

  private settingsTogglesHtml(): string {
    const prefs = getPlayPrefs();
    const row = (key: PlayPrefKey, title: string, desc: string, extraAttr = "") => `<label class="pref-row">
      <span class="pref-text">
        <span class="pref-title">${title}</span>
        <span class="play-dim pref-desc">${desc}</span>
      </span>
      <input type="checkbox" class="pref-check" data-play-pref="${key}"${extraAttr} ${prefs[key] ? "checked" : ""}>
    </label>`;
    return `<div class="pref-list">
      ${row("radar", t("app:prefs.radarTitle"), t("app:prefs.radarDesc"))}
      ${row("bgStrips", t("app:prefs.bgStripsTitle"), t("app:prefs.bgStripsDesc"))}
      ${row("alarms", t("app:prefs.alarmsTitle"), t("app:prefs.alarmsDesc"))}
      ${row("pins", t("app:prefs.pinsTitle"), t("app:prefs.pinsDesc"))}
    </div>
    <div class="pref-quick-row">
      <button type="button" class="btn btn-secondary btn-pref-quick" data-prefs-all="1">${t("app:play.settingsEnableAll")}</button>
      <button type="button" class="btn btn-secondary btn-pref-quick" data-prefs-all="0">${t("app:play.settingsDisableAll")}</button>
    </div>`;
  }

  private openSettingsSheet() {
    this.sheet(`<div class="settings-sheet">
      <h2>⚙ ${escapeHtml(t("app:play.settingsTitle"))}</h2>
      ${this.settingsTogglesHtml()}
      <button type="button" class="btn btn-primary btn-big settings-done" data-close-sheet>${t("app:play.ok")}</button>
    </div>`, "form");
  }

  private onPrefsChanged() {
    const prefs = getPlayPrefs();
    document.querySelectorAll<HTMLInputElement>("[data-play-pref]").forEach(el => {
      const k = el.dataset.playPref as PlayPrefKey;
      if (k in prefs) el.checked = prefs[k];
    });
    if (this.shown) {
      this.renderMain();
      if (this.fullBoard?.open) this.fullBoard.render();
    }
  }

  private renderStart() {
    document.body.classList.add("play-starting");
    this.replayActive = false;
    this.replayExternal = null;
    document.getElementById("play-replay-bar")?.classList.add("hidden");
    const online = PLAY_ENDPOINT
      ? `<h2>${t("app:play.friendTitle")}</h2>
         <p class="play-dim">${t("app:play.friendText")}</p>
         <div class="play-row">
           <button class="btn btn-primary btn-big" data-start="US">${t("app:play.asUs")}</button>
           <button class="btn btn-danger btn-big" data-start="USSR">${t("app:play.asUssr")}</button>
         </div>`
      : `<p class="play-dim">${t("app:play.noRelay")}</p>`;
    const notifySection = PLAY_ENDPOINT
      ? `<h2>${t("app:play.notifyTitle")}</h2>
         <div class="notify-bar">
           <span id="start-notify-summary" class="play-dim">${escapeHtml(this.notifySummaryText())}</span>
           <button class="btn btn-secondary" data-notify>${t("app:play.notifyConfigure")}</button>
         </div>`
      : "";
    const displaySection = `<h2>${t("app:prefs.displayTitle")}</h2>${this.settingsTogglesHtml()}`;
    const replaySection = `<h2>${t("app:play.replaySectionTitle")}</h2>
      <p class="play-dim">${t("app:play.replaySectionText")}</p>
      <input type="file" accept=".json,.tslog.json,application/json" data-replay-file hidden>
      <button type="button" class="btn btn-secondary btn-big" data-replay-open-file>${t("app:play.replayLoadBtn")}</button>`;
    this.main().innerHTML = `<div class="play-start">
      <h1>Twilight Struggle</h1>
      ${online}
      ${this.gamesHtml()}
      ${notifySection}
      ${displaySection}
      ${replaySection}
      <h2>${t("app:play.practiceTitle")}</h2>
      <p class="play-dim">${t("app:play.practiceText")}</p>
      <button class="btn btn-secondary btn-big" data-start="practice">${t("app:play.practice")}</button>
      <p class="play-legend"><a class="play-dim" href="./?workbench">${t("app:play.workbench")}</a></p>
    </div>`;
    void this.fillGames();
    const fileInput = this.main().querySelector<HTMLInputElement>("[data-replay-file]");
    this.main().querySelector<HTMLButtonElement>("[data-replay-open-file]")?.addEventListener("click", () => fileInput?.click());
    fileInput?.addEventListener("change", () => {
      const f = fileInput.files?.[0];
      if (f) void this.loadReplayFile(f);
      fileInput.value = "";
    });
    this.main().querySelectorAll<HTMLButtonElement>("[data-drop]").forEach(b => b.addEventListener("click", () =>
      void this.dropGame(b.dataset.drop!, b.dataset.over === "1")));
    this.main().querySelector<HTMLFormElement>("[data-paste]")?.addEventListener("submit", e => {
      e.preventDefault();
      const raw = String(new FormData(e.target as HTMLFormElement).get("link") || "").trim();
      try {
        const u = new URL(raw);
        const room = u.searchParams.get("room"), seat = u.searchParams.get("seat");
        if (!room || !seat) throw new Error("no room");
        location.assign(seatLink(location.href, room, seat, u.searchParams.get("invite") ?? undefined));
      } catch {
        this.toast(t("app:play.badLink"));
      }
    });
    this.main().querySelectorAll<HTMLButtonElement>("[data-start]").forEach(b => b.addEventListener("click", async () => {
      const what = b.dataset.start!;
      if (what === "practice") {
        document.body.classList.remove("play-starting");
        this.practice = true;
        this.wasOver = false;
        this.loadCachedNote();
        startOnlineGame(this.session, Math.floor(Math.random() * 1_000_000));
        this.update();
        this.main().scrollTop = 0;
        return;
      }
      b.disabled = true;
      try {
        const r = await createRoomAsking(PLAY_ENDPOINT, this.engine.fingerprint,
          refused => window.prompt(refused ? t("app:online.passwordWrong") : t("app:online.passwordAsk")));
        if (!r) {
          b.disabled = false;
          return;
        }
        const side = what as Seat;
        location.assign(seatLink(location.href, r.room, r.seats[side], r.seats[otherSeat(side)]));
      } catch (e) {
        b.disabled = false;
        this.toast(t("app:online.createFailed", { error: e instanceof Error ? e.message : String(e) }));
      }
    }));
  }

  /** The games this browser has a seat in, and a box to paste a game link into (a phone's installed
   *  app keeps storage apart from its browser, so a link from a message lands in the browser). */
  private gamesHtml(): string {
    const games = loadGames().sort((a, b) => compareIsoDesc(a.at ?? "", b.at ?? ""));
    const rows = games.map(g => `<div class="game-item" data-game="${escapeHtml(g.room)}">
        <a class="game-link" href="${escapeHtml(g.url)}">
          <span class="game-line"><span class="game-side ${sideCls(g.side)}">${sideName(g.side)}</span>
            <span class="game-state play-dim">${t("app:play.gameLoading")}</span></span>
          <span class="game-date play-dim">${escapeHtml(formatGameDate(g.at))}</span>
        </a>
        <button class="btn btn-secondary game-drop" data-drop="${escapeHtml(g.room)}">${t("app:play.abandon")}</button>
      </div>`).join("");
    return `<h2>${t("app:play.yourGames")}</h2>
      ${rows ? `<div class="game-list">${rows}</div>` : `<p class="play-dim">${t("app:play.noGames")}</p>`}
      <form class="paste-link" data-paste>
        <input name="link" type="url" placeholder="${escapeHtml(t("app:play.pastePlaceholder"))}" autocomplete="off">
        <button class="btn btn-secondary">${t("app:play.open")}</button>
      </form>`;
  }

  /** Each listed game's state, from the relay's steps played in this page's engine; games abandoned
   *  by either player leave the list. Games waiting on you go first, newest last-move first within each group. */
  private async fillGames(endpoint = PLAY_ENDPOINT) {
    const list = this.main().querySelector(".game-list");
    if (!list || !endpoint) return;
    const games = loadGames();
    const order: Array<{ room: string; rank: number; at: string }> = [];
    for (const g of games) {
      const item = list.querySelector<HTMLElement>(`[data-game="${CSS.escape(g.room)}"]`);
      const label = item?.querySelector(".game-state");
      const dateEl = item?.querySelector(".game-date");
      const drop = item?.querySelector<HTMLButtonElement>(".game-drop");
      if (!item || !label) continue;
      try {
        const seat = new URL(g.url).searchParams.get("seat") || "";
        const snap = await fetchRoom(endpoint, g.room, seat);
        if (snap.abandoned && !snap.abandoned.forfeit) {
          forgetGame(g.room);
          item.remove();
          this.toast(t("app:play.wasAbandoned", { side: sideName(snap.abandoned.by) }));
          continue;
        }
        const at = snap.updated ?? snap.abandoned?.at ?? snap.created;
        if (at) {
          if (dateEl) dateEl.textContent = formatGameDate(at);
          if (at !== g.at) updateGameDate(g.room, at);
        }
        const st = this.gameState(snap);
        label.innerHTML = st.html;
        label.classList.toggle("play-dim", !st.mine);
        item.classList.toggle("game-mine", st.mine);
        if (st.over && drop) drop.textContent = t("app:play.remove");
        if (drop) drop.dataset.over = st.over ? "1" : "";
        item.querySelector(".game-reviews")?.remove();
        if (st.over && snap.reviews) {
          const revHtml = this.reviewsLinksHtml(g.room, seat, snap.reviews, false);
          if (revHtml) {
            const row = document.createElement("div");
            row.className = "game-reviews";
            row.innerHTML = revHtml;
            item.appendChild(row);
          }
        }
        order.push({ room: g.room, rank: st.mine ? 0 : st.over ? 2 : 1, at: at || g.at || "" });
      } catch {
        label.textContent = t("app:play.gameUnreachable");
        order.push({ room: g.room, rank: 3, at: g.at || "" });
      }
    }
    order.sort((a, b) => a.rank - b.rank || compareIsoDesc(a.at, b.at));
    for (const o of order) {
      const el = list.querySelector(`[data-game="${CSS.escape(o.room)}"]`);
      if (el) list.appendChild(el);
    }
  }

  /** A game's position, played from its seed: turn, round, VP, and whose move -- or how it ended. */
  private gameState(snap: RoomSnapshot): { html: string; mine: boolean; over: boolean } {
    const e = this.engine;
    e.newGame(snap.seed);
    for (const player of [1, -1]) e.seat(player, e.currentRules);
    for (const [decision_type, primary_id, secondary_id, flags] of snap.steps) {
      if (e.step({ decision_type, primary_id, secondary_id, flags }, 0)) break;
    }
    const s = e.display();
    const vp = s.victory_points;
    const vpText = vp === 0 ? `VP ${t("app:play.vpEven")}` : `<span class="${vp > 0 ? "us" : "ussr"}">VP ${Math.abs(vp)} ${sideName(vp > 0 ? "US" : "USSR")}</span>`;
    if (snap.abandoned?.forfeit) {
      const winner = otherSeat(snap.abandoned.by);
      return { html: t("app:play.gameResigned", { side: `<span class="${sideCls(winner)}">${sideName(winner)}</span>`, loser: sideName(snap.abandoned.by), turn: s.turn }),
        mine: false, over: true };
    }
    if (s.is_terminal) {
      const u = e.terminalUtility();
      const winner = u > 0 ? "US" : u < 0 ? "USSR" : "";
      return { html: winner ? t("app:play.gameWon", { side: `<span class="${sideCls(winner)}">${sideName(winner)}</span>`, turn: s.turn })
        : t("app:play.gameDrawn"), mine: false, over: true };
    }
    const isDiscard = s.decision_context.resolving_card === e.layout.card_ids.EAGLE_BEAR_LANDED_DISCARD;
    const round = s.current_phase_name === "HEADLINE" ? t("app:play.headline")
      : s.current_phase_name === "SETUP" ? t("app:play.setup")
      : isDiscard ? t("app:play.turnEnd")
      : arText(s);
    const sim = isSimultaneousHeadline(s);
    const picked = sim && snap.headline?.at === snap.steps.length && !!snap.headline.mine;
    const d = sim ? (picked ? otherSeat(snap.side) : snap.side) : deciderOf(s);
    const mine = d === snap.side;
    const rc = sim ? 0 : (s.decision_context.resolving_card ?? 0);
    const ev = rc === e.layout.card_ids.EAGLE_BEAR_LANDED_DISCARD
      ? escapeHtml(t("app:play.turnEndDiscard"))
      : rc >= 1 && rc <= 110
        ? escapeHtml(cardName(rc, s.decision_context.resolving_card_name || e.cardName(rc)))
        : "";
    const who = mine
      ? `<b>${ev ? t("app:online.yourMoveEvent", { event: ev }) : t("app:online.yourMove")}</b>`
      : d ? (ev ? t("app:online.theirMoveEvent", { side: sideName(d), event: ev }) : t("app:online.theirMove", { side: sideName(d) })) : "";
    return { html: `T${s.turn} ${round} · ${vpText} · ${who}`, mine, over: false };
  }

  private async dropGame(room: string, over: boolean) {
    const g = loadGames().find(x => x.room === room);
    if (!g) return;
    if (!over) {
      const ok = await this.confirmModal({
        tone: "danger",
        eyebrow: t("app:play.confirm.abandonEyebrow"),
        title: t("app:play.confirm.abandonTitle"),
        body: t("app:play.confirm.abandonBody"),
        okLabel: t("app:play.abandon"),
        cancelLabel: t("app:play.confirm.keepGame"),
      });
      if (!ok) return;
      try {
        await abandonRoom(PLAY_ENDPOINT, room, new URL(g.url).searchParams.get("seat") || "");
      } catch (e) {
        this.toast(t("app:play.abandonFailed", { error: e instanceof Error ? e.message : String(e) }));
        return;
      }
    }
    forgetGame(room);
    this.main().querySelector(`[data-game="${CSS.escape(room)}"]`)?.remove();
  }

  private startOnline() {
    if (!PLAY_ENDPOINT) {
      this.main().innerHTML = `<p class="play-error">${t("app:online.noRelay")}</p>`;
      return;
    }
    const s = this.session;
    this.online = new OnlineGame(webSocketConnect(roomSocketUrl(PLAY_ENDPOINT, this.room, this.seat)), {
      steps: () => sessionSteps(s),
      start: (seed, side) => {
        this.prevSyncWasMyTurn = this.full !== null && this.canMove();
        this.prevSyncHadPending = this.pending() > 0;
        startOnlineGame(s, seed);
        this.boardDirty = true;
        this.committed = 0;
        this.pendingHeadline = null;
        this.wasOver = false;
        this.gameOverRange = null;
        this.loadCachedNote(side);
        if (this.sheetKind === "outcome" || this.sheetKind === "gameover") this.closeSheet();
        queueMicrotask(() => {
          this.rememberGame();
          this.refreshNotifications();
        });
      },
      apply: (steps) => {
        const why = applyWireSteps(s, steps);
        this.boardDirty = true;
        if (!why) this.committed = s.steps.length;
        return why;
      },
      // Presence and the connection redraw the status line only: a redraw of the board under a
      // finger would swallow the tap.
      changed: () => {
        if (this.online?.updated && this.online.updated !== this.lastSavedUpdated) {
          this.rememberGame();
        }
        // A game abandoned or resigned, or a simultaneous headline / review update, changes the bar too.
        const ended = !!this.online?.abandoned;
        const hlKey = this.headlineKey();
        const revKey = this.reviewsKey();
        const undoKey = this.onlineUndoKey();
        if (this.full && !this.boardDirty && ended === this.ended && hlKey === this.lastHeadlineKey && revKey === this.lastReviewsKey) {
          this.renderStatus();
          if (undoKey !== this.lastUndoKey) this.renderDecision();
        } else {
          this.update(false);
        }
        this.ended = ended;
        this.lastHeadlineKey = hlKey;
        this.lastReviewsKey = revKey;
        this.lastUndoKey = undoKey;
      },
      liveMoves: (info) => this.onLiveMoves(info),
      noteChanged: (note, fromSync) => this.onRemoteNote(note, fromSync),
      opponentUndid: (by, { hadLocalWork }) => {
        const shouldNotify = hadLocalWork || this.prevSyncWasMyTurn || this.prevSyncHadPending;
        this.prevSyncWasMyTurn = false;
        this.prevSyncHadPending = false;
        if (shouldNotify) this.toast(t("app:online.opponentUndid", { side: sideName(by) }), 4500);
      },
      moveRejectedByUndo: (by) => {
        this.toast(t("app:online.opponentUndid", { side: sideName(by) }), 4500);
      },
      undoRefused: (why, by) => {
        const msg = by
          ? t("app:online.undoRefusedMoved", { side: sideName(by) })
          : t("app:online.undoRefused", { error: why });
        this.toast(msg, 4000);
      },
      pushable: () => this.committed,
      next: () => this.nextToMove(),
      activity: () => {
        this.activeUntil = Date.now() + 3500;
        this.renderStatus();
        setTimeout(() => this.renderStatus(), 3600);
      },
    });
    this.renderStatus();
    this.main().innerHTML = `<p class="play-wait">${t("app:play.connecting")}</p>`;
    this.online.start();
    const wake = () => {
      const visible = document.visibilityState === "visible";
      this.online?.setVisible(visible);
      if (visible) this.online?.wake(true);
      else this.flushNoteToRelay();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    window.addEventListener("pageshow", e => { if (e.persisted) wake(); });
    window.addEventListener("pagehide", () => {
      this.flushNoteToRelay();
      this.online?.setVisible(false);
    });
    // Any tap is a sign of life for the other player (no more than that is sent).
    document.addEventListener("pointerdown", () => this.online?.activity(), { passive: true });
  }

  private headlineKey(): string {
    const h = this.online?.headline;
    return h ? `${h.at}:${h.mine?.join(",") ?? ""}:${h.otherPicked ? 1 : 0}` : "";
  }

  private reviewsKey(): string {
    const r = this.online?.reviews;
    return r ? `${r.status ?? ""}:${r.sides?.USSR ?? ""}:${r.sides?.US ?? ""}:${r.error ?? ""}` : "";
  }

  private reviewsLinksHtml(room: string, seat: string, reviews: ReviewMeta | null | undefined, allowRetry: boolean): string {
    if (!PLAY_ENDPOINT || !room || !seat || !reviews) return "";
    const parts: string[] = [];
    for (const s of ["USSR", "US"] as const) {
      if (reviews.sides?.[s]) {
        const href = reviewUrl(PLAY_ENDPOINT, room, seat, s);
        parts.push(`<a class="btn btn-secondary" href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(t("app:play.reviewSide", { side: sideName(s) }))}</a>`);
      }
    }
    const both = !!(reviews.sides?.USSR && reviews.sides?.US);
    if (!both && reviews.status === "pending") {
      parts.push(`<span class="play-review-note">${escapeHtml(t("app:play.reviewGenerating"))}</span>`);
    } else if (!both && reviews.status === "error" && allowRetry) {
      parts.push(`<button class="btn btn-secondary" data-retry-review>${escapeHtml(t("app:play.reviewRetry"))}</button>`);
    }
    return parts.join("");
  }

  private maybeRequestReview() {
    if (this.reviewRequested || !this.online || this.practice || !PLAY_ENDPOINT || !this.room || !this.seat) return;
    if (!this.over || this.online.status !== "online" || this.pending() > 0) return;
    const rev = this.online.reviews;
    if (rev?.status === "pending" || rev?.status === "error" || (rev?.sides?.US && rev?.sides?.USSR)) {
      this.reviewRequested = true;
      return;
    }
    this.reviewRequested = true;
    requestReview(PLAY_ENDPOINT, this.room, this.seat).catch(e => console.warn("review-request:", e));
  }

  private async retryReview() {
    if (!PLAY_ENDPOINT || !this.room || !this.seat) return;
    try {
      await requestReview(PLAY_ENDPOINT, this.room, this.seat);
    } catch (e) {
      this.toast(t("app:play.reviewRetryFailed", { error: e instanceof Error ? e.message : String(e) }), 5000);
    }
  }

  /** Who moves after what is being sent, and this side's last play as the other side may read it. */
  private nextToMove(): { side: Seat; note: string } | null {
    const me = this.me;
    if (!me) return null;
    if (this.pendingHeadline?.at === this.session.steps.length) return null;
    const full = this.session.state();
    if (isSimultaneousHeadline(full)) {
      const otherPicked = this.online?.headline?.at === this.session.steps.length && this.online.headline.otherPicked;
      if (otherPicked) return null;
      return { side: otherSeat(me), note: `Turn ${full.turn} Headline` };
    }
    const d = deciderOf(full);
    if (!d || d === me) return null;
    return { side: d, note: nextTurnNote(this.engine, full, me, d) };
  }

  /** The relay had said the game was abandoned or resigned, when the page last drew it. */
  private ended = false;

  /** Until when the other player's last tap shows. */
  private activeUntil = 0;

  // ---- notifications (global per device, synced across all saved games) -------------------------

  /** Every online seat this device holds: the open game (if any) plus all games in `Your games`. */
  private allSavedSeats(): Array<{ room: string; seat: string; url: string }> {
    const map = new Map<string, { room: string; seat: string; url: string }>();
    if (this.room && this.seat) {
      map.set(this.room, { room: this.room, seat: this.seat, url: location.href });
    }
    for (const g of loadGames()) {
      if (map.has(g.room)) continue;
      try {
        const u = new URL(g.url);
        const seat = u.searchParams.get("seat");
        if (seat) map.set(g.room, { room: g.room, seat, url: g.url });
      } catch { /* ignore malformed saved entry */ }
    }
    return [...map.values()];
  }

  /** This device's global Discord webhook URL (shared across all games), or empty when off. */
  private discordWebhook(): string {
    try { return normalizeDiscordWebhook(localStorage.getItem(DISCORD_KEY) ?? "") ?? ""; } catch { return ""; }
  }

  /** This device's legacy global ntfy topic (shared across all games), or empty when off. */
  private ntfyTopic(): string {
    try { return parseNtfyTopic(localStorage.getItem(NTFY_KEY) ?? "") ?? ""; } catch { return ""; }
  }

  private browserNotifyState(): "on" | "ask" | "install" | "blocked" | "none" {
    if (!PLAY_ENDPOINT) return "none";
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    const standalone = (navigator as unknown as { standalone?: boolean }).standalone === true ||
      matchMedia("(display-mode: standalone)").matches;
    if (!("PushManager" in window) || !("serviceWorker" in navigator)) return ios && !standalone ? "install" : "none";
    const permission = typeof Notification !== "undefined" ? Notification.permission : "default";
    if (permission === "denied") return "blocked";
    const stored = readBrowserNotifyEndpoint();
    // On only with both: the flag alone outlives a permission taken away, and a flag set in a
    // browser tab says nothing of the installed Android app, whose permission Android keeps apart.
    return stored && permission === "granted" ? "on" : "ask";
  }

  /** In-game status bar bell state (hidden outside an active online game). */
  private notifyState(): "on" | "ask" | "blocked" | "none" {
    if (!this.online || !this.me || this.online.abandoned || !PLAY_ENDPOINT) return "none";
    const b = this.browserNotifyState();
    if (this.discordWebhook() || this.ntfyTopic() || b === "on") return "on";
    if (b === "blocked") return "blocked";
    return "ask";
  }

  /** Short summary of this device's global notification channels, for the start screen. */
  private notifySummaryText(): string {
    const parts: string[] = [];
    if (this.discordWebhook()) parts.push(t("app:play.notifySummaryDiscord"));
    if (this.browserNotifyState() === "on") parts.push(t("app:play.notifySummaryBrowser"));
    const topic = this.ntfyTopic();
    if (topic) parts.push(t("app:play.notifySummaryNtfy", { topic }));
    return parts.length ? parts.join(" · ") : t("app:play.notifySummaryOff");
  }

  /** Redraw whichever notification indicators are visible (start screen summary and/or in-game bell). */
  private updateNotifyUi() {
    const summary = document.getElementById("start-notify-summary");
    if (summary) summary.textContent = this.notifySummaryText();
    if (this.online) this.renderStatus();
  }

  /** Ensure this device has an active browser PushSubscription matching the relay's VAPID key. */
  private async ensureBrowserSubscription(): Promise<{ endpoint: string; keys: { p256dh: string; auth: string } }> {
    const key = await pushKey(PLAY_ENDPOINT);
    if (!key) throw new Error(t("app:play.notifyNoRelay"));
    const keyBytes = urlB64ToBytes(key);
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    const had = sub?.options.applicationServerKey;
    if (sub && had && !sameBytes(new Uint8Array(had), keyBytes)) {
      await sub.unsubscribe();
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
    const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
    try { localStorage.setItem(BROWSER_NOTIFY_KEY, json.endpoint); } catch { /* no storage */ }
    return json;
  }

  /** Subscribe every saved seat on this device to `sub`; returns seats that succeeded. */
  private async syncBrowserPushAll(sub: { endpoint: string; keys: { p256dh: string; auth: string } }):
      Promise<Array<{ room: string; seat: string; url: string }>> {
    const seats = this.allSavedSeats();
    const ok: Array<{ room: string; seat: string; url: string }> = [];
    if (this.room && this.seat) {
      await subscribeSeat(PLAY_ENDPOINT, this.room, this.seat, { subscription: sub, url: location.href });
      ok.push({ room: this.room, seat: this.seat, url: location.href });
    }
    const others = seats.filter(s => s.room !== this.room);
    const settled = await Promise.allSettled(others.map(s =>
      subscribeSeat(PLAY_ENDPOINT, s.room, s.seat, { subscription: sub, url: s.url }).then(() => s)));
    for (const r of settled) if (r.status === "fulfilled") ok.push(r.value);
    return ok;
  }

  /** Set or clear `webhook` on every saved seat on this device; returns seats that succeeded. */
  private async syncDiscordAll(webhook: string): Promise<Array<{ room: string; seat: string; url: string }>> {
    const seats = this.allSavedSeats();
    const ok: Array<{ room: string; seat: string; url: string }> = [];
    if (this.room && this.seat) {
      await setDiscordSeat(PLAY_ENDPOINT, this.room, this.seat, { webhook, url: webhook ? location.href : "" });
      ok.push({ room: this.room, seat: this.seat, url: location.href });
    }
    const others = seats.filter(s => s.room !== this.room);
    const settled = await Promise.allSettled(others.map(s =>
      setDiscordSeat(PLAY_ENDPOINT, s.room, s.seat, { webhook, url: webhook ? s.url : "" }).then(() => s)));
    for (const r of settled) if (r.status === "fulfilled") ok.push(r.value);
    return ok;
  }

  /** Set or clear `topic` on every saved seat on this device; returns seats that succeeded. */
  private async syncNtfyAll(topic: string): Promise<Array<{ room: string; seat: string; url: string }>> {
    const seats = this.allSavedSeats();
    const ok: Array<{ room: string; seat: string; url: string }> = [];
    if (this.room && this.seat) {
      await setNtfySeat(PLAY_ENDPOINT, this.room, this.seat, { topic, url: topic ? location.href : "" });
      ok.push({ room: this.room, seat: this.seat, url: location.href });
    }
    const others = seats.filter(s => s.room !== this.room);
    const settled = await Promise.allSettled(others.map(s =>
      setNtfySeat(PLAY_ENDPOINT, s.room, s.seat, { topic, url: topic ? s.url : "" }).then(() => s)));
    for (const r of settled) if (r.status === "fulfilled") ok.push(r.value);
    return ok;
  }

  /** On opening any online game: register this device's active global notification channel(s). */
  private refreshNotifications() {
    if (!PLAY_ENDPOINT || !this.room || !this.seat) return;
    const discord = this.discordWebhook();
    if (discord) {
      setDiscordSeat(PLAY_ENDPOINT, this.room, this.seat, { webhook: discord, url: location.href }).catch(e => console.warn("discord:", e));
    }
    if (this.browserNotifyState() === "on") {
      this.ensureBrowserSubscription()
        .then(sub => subscribeSeat(PLAY_ENDPOINT, this.room, this.seat, { subscription: sub, url: location.href }))
        .catch(e => console.warn("notifications:", e));
    }
    const topic = this.ntfyTopic();
    if (topic) {
      setNtfySeat(PLAY_ENDPOINT, this.room, this.seat, { topic, url: location.href }).catch(e => console.warn("ntfy:", e));
    }
  }

  /** Open the global Notifications sheet (from the start screen or any game): Discord webhook + Browser Web Push. */
  private openNotificationsSheet(note?: { discord?: string; discordDraft?: string; browser?: string; ntfy?: string }) {
    if (!PLAY_ENDPOINT) return;
    const activeDiscord = this.discordWebhook();
    const discordVal = note?.discordDraft ?? activeDiscord;
    const activeNtfy = this.ntfyTopic();
    const b = this.browserNotifyState();
    const ua = navigator.userAgent;
    const how = /iPhone|iPad|iPod/.test(ua) ? t("app:play.unblock.ios")
      : /Android/.test(ua) ? t("app:play.unblock.android") : t("app:play.unblock.desktop");
    const browserHtml = b === "on"
      ? `<p>${t("app:play.notifyOnSheet")}</p>
         <div class="play-row">
           <button class="btn btn-secondary" data-notify-test>${t("app:play.notifyTest")}</button>
           <button class="btn btn-secondary" data-notify-off>${t("app:play.notifyBrowserOff")}</button>
         </div>
         <p id="notify-result" class="notify-result">${note?.browser ? escapeHtml(note.browser) : ""}</p>`
      : b === "ask"
      ? `<button class="btn btn-secondary" data-notify-browser>${t("app:play.notifyBrowserEnable")}</button>
         <p id="notify-result" class="notify-result">${note?.browser ? escapeHtml(note.browser) : ""}</p>`
      : b === "install"
      ? `<p>${t("app:play.notifyInstall")}</p>`
      : b === "blocked"
      ? `<p>${t("app:play.notifyBlocked")}</p><p>${how}</p>`
      : `<p class="play-dim">${t("app:play.notifyBrowserNone")}</p>`;
    const legacyNtfyHtml = activeNtfy || note?.ntfy
      ? `<hr class="sheet-sep">
         <h3>${t("app:play.ntfyLegacyTitle")}</h3>
         ${activeNtfy ? `<p class="play-dim">${escapeHtml(t("app:play.notifySummaryNtfy", { topic: activeNtfy }))}</p>
         <div class="notify-actions">
           <button class="btn btn-secondary" data-ntfy-off>${t("app:play.ntfyOff")}</button>
         </div>` : ""}
         <p id="ntfy-result" class="notify-result">${note?.ntfy ? escapeHtml(note.ntfy) : ""}</p>`
      : "";
    this.sheet(`<h2>${t("app:play.notifyTitle")}</h2>
      <h3>${t("app:play.discordTitle")}</h3>
      <p class="play-dim">${t("app:play.discordIntro")}</p>
      <input id="discord-webhook" class="invite-link notify-input" type="url" autocomplete="off" spellcheck="false"
        value="${escapeHtml(discordVal)}" placeholder="${escapeHtml(t("app:play.discordPlaceholder"))}">
      <div class="notify-actions">
        <button class="btn btn-primary" data-discord-save>${t("app:play.discordSave")}</button>
        ${activeDiscord ? `<button class="btn btn-secondary" data-discord-off>${t("app:play.discordOff")}</button>` : ""}
      </div>
      <p id="discord-result" class="notify-result">${note?.discord ? escapeHtml(note.discord) : ""}</p>
      <hr class="sheet-sep">
      <h3>${t("app:play.notifyBrowserTitle")}</h3>
      ${browserHtml}
      ${legacyNtfyHtml}`, "form");
  }

  private async saveDiscord() {
    const say = (text: string) => {
      const out = document.getElementById("discord-result");
      if (out) out.textContent = text;
    };
    const input = document.getElementById("discord-webhook") as HTMLInputElement | null;
    const webhook = normalizeDiscordWebhook(input?.value ?? "");
    if (!webhook) return say(t("app:play.discordBadUrl"));
    if (input) input.value = webhook;
    const prev = this.discordWebhook();
    say(t("app:play.discordSaving"));
    try {
      const okSeats = await this.syncDiscordAll(webhook);
      const target = okSeats[0];
      const sent = target
        ? await testPushSeat(PLAY_ENDPOINT, target.room, target.seat, "discord")
        : await testDiscordWebhook(PLAY_ENDPOINT, webhook);
      if (sent.some(x => x.status >= 200 && x.status < 300)) {
        try { localStorage.setItem(DISCORD_KEY, webhook); } catch { /* no storage */ }
        this.updateNotifyUi();
        this.openNotificationsSheet({ discord: t("app:play.discordSent") });
        return;
      }
      const detail = sent.length
        ? sent.map(x => `${x.host}: ${x.status ? `HTTP ${x.status}${x.error ? ` (${x.error})` : ""}` : (x.error ?? "?")}`).join(", ")
        : "no response";
      if (sent.some(x => x.status === 401 || x.status === 404)) {
        // Invalid or deleted webhook: restore previous room setting and keep the pasted text in the box to fix.
        await this.syncDiscordAll(prev).catch(() => { /* ignore */ });
        this.updateNotifyUi();
        this.openNotificationsSheet({ discord: t("app:play.discordRefused", { detail }), discordDraft: webhook });
        return;
      }
      try { localStorage.setItem(DISCORD_KEY, webhook); } catch { /* no storage */ }
      this.updateNotifyUi();
      this.openNotificationsSheet({ discord: t("app:play.discordRefused", { detail }) });
    } catch (e) {
      say(t("app:play.discordFailed", { error: e instanceof Error ? e.message : String(e) }));
    }
  }

  private async disableDiscord() {
    try {
      await this.syncDiscordAll("");
      try { localStorage.removeItem(DISCORD_KEY); } catch { /* no storage */ }
      this.updateNotifyUi();
      this.openNotificationsSheet({ discord: t("app:play.discordOffDone") });
    } catch (e) {
      const out = document.getElementById("discord-result");
      if (out) out.textContent = t("app:play.discordFailed", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  private async disableNtfy() {
    try {
      await this.syncNtfyAll("");
      try {
        localStorage.removeItem(NTFY_KEY);
        localStorage.removeItem(NTFY_DRAFT_KEY);
      } catch { /* no storage */ }
      this.updateNotifyUi();
      this.openNotificationsSheet({ ntfy: t("app:play.ntfyOffDone") });
    } catch (e) {
      const out = document.getElementById("ntfy-result");
      if (out) out.textContent = t("app:play.ntfyFailed", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  private async enableBrowserNotifications() {
    if (this.browserNotifyState() !== "ask") return this.openNotificationsSheet();
    try {
      const answer = await Notification.requestPermission();
      if (answer !== "granted") {
        this.updateNotifyUi();
        this.openNotificationsSheet();
        return;
      }
      const sub = await this.ensureBrowserSubscription();
      await this.syncBrowserPushAll(sub);
      this.updateNotifyUi();
      this.openNotificationsSheet({ browser: t("app:play.notifyOn") });
    } catch (e) {
      const out = document.getElementById("notify-result");
      const msg = t("app:play.notifyFailed", { error: e instanceof Error ? e.message : String(e) });
      if (out) out.textContent = msg;
      else this.toast(msg, 6000);
    }
  }

  private async disableBrowserNotifications() {
    let endpoint = readBrowserNotifyEndpoint();
    if (!endpoint && "serviceWorker" in navigator) {
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        endpoint = sub?.endpoint ?? null;
      } catch { /* ignore */ }
    }
    try {
      if (endpoint) {
        const seats = this.allSavedSeats();
        if (this.room && this.seat) await unsubscribeSeat(PLAY_ENDPOINT, this.room, this.seat, endpoint);
        await Promise.allSettled(seats.filter(s => s.room !== this.room)
          .map(s => unsubscribeSeat(PLAY_ENDPOINT, s.room, s.seat, endpoint!)));
      }
      clearBrowserNotifyEndpoint();
      this.updateNotifyUi();
      this.openNotificationsSheet({ browser: t("app:play.notifyBrowserOffDone") });
    } catch (e) {
      const out = document.getElementById("notify-result");
      if (out) out.textContent = t("app:play.notifyFailed", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  private async testNotifications() {
    const say = (html: string) => {
      const out = document.getElementById("notify-result");
      if (out) out.innerHTML = html;
    };
    say(t("app:play.notifyTesting"));
    try {
      const sub = await this.ensureBrowserSubscription();
      const okSeats = await this.syncBrowserPushAll(sub);
      const target = okSeats[0];
      if (!target) return say(t("app:play.notifyTestNoGames"));
      const arrived = nextPush(15000);
      const sent = await testPushSeat(PLAY_ENDPOINT, target.room, target.seat, "web");
      if (!sent.length) return say(t("app:play.notifyTestNoPhone"));
      if (sent.every(x => x.status < 200 || x.status >= 300)) {
        const detail = sent.map(x => `${x.host}: ${x.status ? `HTTP ${x.status}` : escapeHtml(x.error ?? "?")}`).join(", ");
        return say(t("app:play.notifyTestRefused", { detail }));
      }
      const got = await arrived;
      if (!got) return say(t("app:play.notifyTestLost", { hosts: sent.map(x => `${x.host}: HTTP ${x.status}`).join(", ") }));
      say(got.error ? t("app:play.notifyTestShowError", { error: escapeHtml(got.error) }) : t("app:play.notifyTestShown"));
    } catch (e) {
      say(t("app:play.notifyFailed", { error: escapeHtml(e instanceof Error ? e.message : String(e)) }));
    }
  }

  // ---- your games -------------------------------------------------------------------------------

  private rememberGame() {
    if (!this.me) return;
    try {
      const prevList = loadGames();
      const prev = prevList.find(g => g.room === this.room);
      const at = this.online?.updated ?? prev?.at ?? new Date().toISOString();
      const list = prevList.filter(g => g.room !== this.room);
      list.unshift({ room: this.room, side: this.me, url: location.href, at });
      list.sort((a, b) => compareIsoDesc(a.at ?? "", b.at ?? ""));
      localStorage.setItem(GAMES_KEY, JSON.stringify(list.slice(0, 20)));
      if (this.online?.updated) this.lastSavedUpdated = this.online.updated;
    } catch { /* no storage */ }
  }

  // ---- moving ---------------------------------------------------------------------------------

  private get me(): Seat | null {
    return this.online?.side ?? null;
  }

  /** Online, in a simultaneous headline (neither side holds Space Race box 4 alone). */
  private simHeadline(): boolean {
    return !!this.online && !this.practice && !!this.full && isSimultaneousHeadline(this.full);
  }

  /** This seat's chosen simultaneous headline at the current step (pending Send or already on the relay). */
  private myHeadlinePick(): WireStep | null {
    if (!this.simHeadline()) return null;
    const at = this.session.steps.length;
    if (this.pendingHeadline?.at === at) return this.pendingHeadline.step;
    if (this.online?.headline?.at === at && this.online.headline.mine) return this.online.headline.mine;
    return null;
  }

  private canMove(): boolean {
    if (this.replayActive) return false;
    if (this.practice) return true;
    const g = this.online;
    if (!g || g.seed === null || g.status === "desync" || g.abandoned || !this.full) return false;
    if (isSimultaneousHeadline(this.full)) return !this.myHeadlinePick();
    return deciderOf(this.full) === g.side;
  }

  /**
   * One step of yours: a HUD button, a country, a card. Online, a step that would roll a die or show
   * you a card you have not seen -- which can then not be taken back -- is tried first, taken back
   * unseen, and played only once you confirm it: so a slip on the last point of a turn (which deals
   * the next hand) or a mistapped coup is caught before anything is revealed.
   */
  private act(action: MicroAction) {
    if (!this.canMove() || !this.full || this.confirmResolver) return;
    const a: MicroAction = { ...action, secondary_id: action.secondary_id ?? 0 };
    if (this.simHeadline() && this.me) {
      const why = validateSimultaneousHeadline(this.engine, this.full, this.me, a);
      if (why) {
        this.toast(why);
        return;
      }
      this.pendingHeadline = {
        at: this.session.steps.length,
        step: [a.decision_type, a.primary_id, a.secondary_id ?? 0, a.flags ?? 0],
      };
      this.update(false);
      return;
    }
    const how = { source: "human" as const, analysis: false };
    const side = this.viewSide;
    const beforeState = this.full;
    const why = this.session.apply(a, 0, how);
    if (why) {
      this.toast(why);
      return;
    }
    const chance = () => {
      const lastStep = this.session.steps[this.session.steps.length - 1];
      const after = this.session.state();
      const exp = stepInfoExposure(this.engine, beforeState, after, lastStep, this.session.logs, side);
      const facts = this.stepFacts();
      return { facts, rolled: exp.rolled, randomDiscard: exp.randomDiscard, random: exp.exposed };
    };
    const outcome = chance();
    const afterState = this.session.state();
    const stepLabel = this.stepWords(a);
    const spec = stepConfirmSpec({
      before: beforeState,
      after: afterState,
      action: a,
      stepLabel,
      online: !!this.online,
      rolled: outcome.rolled,
      random: outcome.random,
      hadRandomDiscard: outcome.randomDiscard,
    });
    const finish = (res: ReturnType<typeof chance>) => {
      this.update();
      if (!this.over && (res.rolled || (res.random && res.facts.length))) {
        const step = this.session.steps.length;
        this.showOutcomeRange(step, step, t("app:play.outcomeTitle"), false, side);
      }
    };
    if (spec) {
      this.session.undo(false);   // nothing of it was drawn
      const expectedSteps = this.session.steps.length;
      void this.confirmModal(spec).then(ok => {
        if (!ok || !this.canMove() || this.over || this.session.steps.length !== expectedSteps) {
          this.update(false);
          return;
        }
        const again = this.session.apply(a, 0, how);
        if (again) {
          this.toast(again);
          return;
        }
        if (this.online && outcome.random) this.committed = this.session.steps.length;
        finish(chance());
      });
      return;
    }
    finish(outcome);
  }

  /** What the step just taken did that was not up to the player, as its player may read it: the
   *  dice, a random discard, a card revealed or taken (`notableLines` of that step). */
  private stepFacts(): LogLine[] {
    const last = this.session.steps[this.session.steps.length - 1];
    if (!last) return [];
    const logs = redactState(this.session.state(), this.viewSide).action_logs || [];
    return groupLog(logs).flatMap(e => notableLines(e, last.step_index));
  }

  /** Live steps arrived from the relay while actively viewing the app: show (or extend) the modal. */
  private onLiveMoves(info: LiveMovesEvent) {
    if (!this.me || !this.shown || !this.session.start) return;
    if (info.by === this.me && !info.resolvedHeadline) return;
    if (document.visibilityState !== "visible") return;
    if (this.sheetKind === "form" || this.sheetKind === "confirm") return;
    if (this.over) {
      if (this.sheetKind === "gameover" || !this.isGameOverDismissed()) {
        this.showGameOverModal({ from: info.from, to: info.to });
      }
      return;
    }
    const extending = this.sheetKind === "outcome" && this.outcomeRange !== null;
    const from = extending ? Math.min(this.outcomeRange!.from, info.from) : info.from;
    const to = Math.max(extending ? this.outcomeRange!.to : 0, info.to);
    const titleHtml = info.resolvedHeadline
      ? t("app:play.liveHeadlinesTitle")
      : t("app:play.liveMoveTitle", { side: `<span class="${sideCls(info.by)}">${escapeHtml(sideName(info.by))}</span>` });
    this.showOutcomeRange(from, to, titleHtml, true);
  }

  private get gameOverKey(): string | null {
    return this.room && !this.practice ? `ts.play.gameover.${this.room}` : null;
  }

  private isGameOverDismissed(): boolean {
    const k = this.gameOverKey;
    if (!k) return false;
    try { return localStorage.getItem(k) === "1"; } catch { return this.gameOverDismissedMemo; }
  }

  private markGameOverDismissed() {
    this.gameOverDismissedMemo = true;
    const k = this.gameOverKey;
    if (!k) return;
    try { localStorage.setItem(k, "1"); } catch { /* no storage */ }
  }

  /** Winner, margin, turn and ending reason for a finished or resigned game; null while in play. */
  private gameOverInfo(): {
    winner: "US" | "USSR" | "DRAW";
    margin: number;
    turn: number;
    reasonText: string;
    resignedBy?: Seat;
  } | null {
    if (!this.full) return null;
    if (this.online?.abandoned?.forfeit) {
      const loser = this.online.abandoned.by;
      return {
        winner: otherSeat(loser),
        margin: this.full.victory_points,
        turn: this.full.turn,
        reasonText: t("app:play.resignedReason", { side: sideName(loser) }),
        resignedBy: loser,
      };
    }
    if (!this.full.is_terminal) return null;
    const res = this.session.result;
    const winner: "US" | "USSR" | "DRAW" = res
      ? (res.winner === "US" || res.winner === "USSR" ? res.winner : "DRAW")
      : (() => {
          const u = this.engine.terminalUtility();
          return u > 0 ? "US" : u < 0 ? "USSR" : "DRAW";
        })();
    const reason = res?.reason || this.engine.endingReason();
    return {
      winner,
      margin: res ? res.margin : this.full.victory_points,
      turn: res ? res.end_turn : this.full.turn,
      reasonText: reason ? endingLabel(reason) : "",
    };
  }

  /** Open the game-over modal once when a game finishes (or refresh it in place if already open). */
  private maybeOfferGameOver() {
    if (!this.over) {
      this.wasOver = false;
      this.gameOverRange = null;
      if (this.sheetKind === "gameover") this.closeSheet();
      return;
    }
    if (this.sheetKind === "gameover") {
      this.showGameOverModal(this.gameOverRange ?? undefined);
      return;
    }
    if (this.wasOver) return;
    this.wasOver = true;
    if (this.pending() === 0 && this.isGameOverDismissed()) return;
    if (this.sheetKind === "form" || this.sheetKind === "confirm") return;
    this.showGameOverModal();
  }

  /** Centered game-over modal: verdict, reason, final VP/turn, deciding play, reviews and download. */
  private showGameOverModal(range?: { from: number; to: number }) {
    const info = this.gameOverInfo();
    if (!info) return;
    const winCls = info.winner === "US" ? "us" : info.winner === "USSR" ? "ussr" : "draw";
    const headline = info.winner === "DRAW"
      ? t("app:play.drawTitle")
      : this.me
        ? (info.winner === this.me ? t("app:play.victory") : t("app:play.defeat"))
        : t("app:play.wins", { side: sideName(info.winner) });
    const verdict = info.winner === "DRAW"
      ? t("app:play.drawTitle")
      : `<span class="${winCls}">${escapeHtml(t("app:play.wins", { side: sideName(info.winner) }))}</span>`;
    const vpVal = info.margin === 0
      ? escapeHtml(t("app:play.vpEven"))
      : `<span class="${info.margin > 0 ? "us" : "ussr"}">${Math.abs(info.margin)} ${escapeHtml(sideName(info.margin > 0 ? "US" : "USSR"))}</span>`;

    let decidingHtml = "";
    const stepCount = this.session.steps.length;
    if (!info.resignedBy && this.session.start && stepCount > 0 && this.shown) {
      let from = range?.from ?? stepCount;
      let to = range?.to ?? stepCount;
      if (!range) {
        const logs = this.shown.action_logs || [];
        const entries = groupLog(logs).filter(e => e.phase !== "GAME_OVER" && e.player !== "DEBUG");
        // Include the last action entry (plus Turn End / Final Scoring if the final step crossed into it).
        let anchor = entries.length - 1;
        if (anchor > 0 && entries[anchor].phase === "TURN_END") anchor--;
        const firstStep = entries[anchor]?.steps.find((s): s is number => s !== null && s > 0);
        if (firstStep !== undefined) from = Math.min(from, firstStep);
      }
      this.gameOverRange = { from, to };
      const items = outcomeForSteps(this.engine, this.session.start, this.session.steps, this.shown.action_logs || [], from, to)
        .filter(it => it.entry.phase !== "GAME_OVER");
      if (items.length) {
        decidingHtml = `<div class="play-label gameover-deciding-label">${escapeHtml(t("app:play.decidingPlay"))}</div>
          <div class="outcome-items">${items.map(it => this.outcomeItemHtml(it)).join("")}</div>`;
      }
    } else {
      this.gameOverRange = null;
    }

    const uncommitted = !!this.online && !this.practice && this.pending() > 0 && !this.online.abandoned;
    const revHtml = !uncommitted && this.online && !this.practice
      ? this.reviewsLinksHtml(this.room, this.seat, this.online.reviews, true)
      : "";
    const footerHtml = uncommitted
      ? `<p class="play-dim gameover-pending-note">${escapeHtml(t("app:play.gameOverPending"))}</p>
         <div class="gameover-actions">
           <button type="button" class="btn btn-secondary" data-undo>${escapeHtml(t("app:play.undo"))}</button>
           <button type="button" class="btn btn-primary btn-big" data-send>${escapeHtml(t("app:play.send"))}</button>
         </div>`
      : `${revHtml ? `<div class="gameover-reviews">${revHtml}</div>` : ""}
         <div class="gameover-actions">
           <button type="button" class="btn btn-secondary" data-replay-start>${escapeHtml(t("app:play.replayInspectBtn"))}</button>
           <button type="button" class="btn btn-secondary" data-download>${escapeHtml(t("app:play.download"))}</button>
           <button type="button" class="btn btn-primary btn-big" data-close-sheet>${escapeHtml(t("app:play.ok"))}</button>
         </div>`;

    this.sheet(`<div class="gameover-modal">
      <div class="gameover-hero gameover-${winCls}">
        <div class="gameover-eyebrow">${escapeHtml(t("app:play.gameOver"))}</div>
        <h2 class="gameover-headline">${escapeHtml(headline)}</h2>
        <div class="gameover-verdict">${verdict}${info.reasonText ? ` <span class="play-dim">·</span> <span class="gameover-reason">${escapeHtml(info.reasonText)}</span>` : ""}</div>
        <div class="gameover-stats">
          <span class="gameover-stat"><span class="play-dim">${escapeHtml(t("app:play.finalVp"))}</span> <b>${vpVal}</b></span>
          <span class="gameover-stat"><b>${escapeHtml(t("app:play.finalTurn", { turn: info.turn }))}</b></span>
        </div>
      </div>
      ${decidingHtml}
      ${footerHtml}
    </div>`, "gameover");
  }

  /** Modal summarizing steps `[from..to]` (1-based): play heading, visual dice, full board upshot,
   *  random discards / card reveals, and context notes. */
  private showOutcomeRange(from: number, to: number, titleHtml: string, showYourMove: boolean, logsSide?: Seat) {
    if (!this.session.start || !this.full) return;
    const logs = logsSide ? (redactState(this.full, logsSide).action_logs || []) : (this.shown?.action_logs || []);
    const items = outcomeForSteps(this.engine, this.session.start, this.session.steps, logs, from, to);
    if (!items.length) return;
    const yourMoveBadge = showYourMove && this.canMove() && !this.over
      ? `<span class="outcome-your-move">${t("app:online.yourMove")}</span>`
      : "";
    let pendingEventBadge = "";
    if (!this.over) {
      if (this.full.decision_context.resolving_card === NORAD_CARD_ID) {
        pendingEventBadge = `<span class="outcome-waiting-event outcome-norad">${t("app:play.noradPendingBadge", { side: escapeHtml(sideName("US")) })}</span>`;
      } else if (showYourMove && !this.canMove()) {
        const d = deciderOf(this.full);
        const evHtml = this.resolvingEventHtml(this.full, false);
        if (d && evHtml) {
          pendingEventBadge = `<span class="outcome-waiting-event">${t("app:online.theirMoveEvent", { side: escapeHtml(sideName(d)), event: evHtml })}</span>`;
        }
      }
    }
    this.outcomeRange = { from, to };
    this.sheet(`<div class="outcome-head"><h2>${titleHtml}</h2>${pendingEventBadge}${yourMoveBadge}</div>
      <div class="outcome-items">${items.map(item => this.outcomeItemHtml(item)).join("")}</div>
      <button class="btn btn-primary btn-big outcome-ok" data-close-sheet>${t("app:play.ok")}</button>`, "outcome");
  }

  private outcomeRollsHtml(rolls: RecentRoll[]): string {
    if (!rolls.length) return "";
    return `<div class="outcome-rolls">${rolls.map(r => {
      const v = describeRoll(r);
      return `<div class="roll-row ${v.ok ? "roll-ok" : "roll-fail"}" data-type="${escapeHtml(r.type)}">`
        + `<div class="roll-head"><span class="roll-kind">${escapeHtml(v.kind)}</span>`
        + (v.where ? `<span class="roll-where">${escapeHtml(v.where)}</span>` : "")
        + `</div>`
        + `<div class="roll-body">${v.dice}<span class="roll-result"><span class="roll-arrow">→</span>${v.result}</span></div>`
        + `</div>`;
    }).join("")}</div>`;
  }

  private outcomeNotesHtml(lines: LogLine[]): string {
    return lines.length ? `<div class="outcome-notes">${lines.map(l => `<div>${lineHtml(l)}</div>`).join("")}</div>` : "";
  }

  private ridersHtml(riders?: Message[]): string {
    if (!riders?.length) return "";
    return `<div class="entry-riders">${riders.map(m => `<span class="entry-rider">${messageHtml(m)}</span>`).join("")}</div>`;
  }

  private outcomePartHtml(p: OutcomePart): string {
    const sCls = sideCls(p.player);
    const isNorad = p.resolving === NORAD_CARD_ID;
    const noradTag = isNorad ? `<span class="norad-trigger-tag">${t("app:play.noradTriggerTag")}</span>` : "";
    const head = sCls || p.label
      ? `<div class="entry-part-head">
          ${sCls ? `<span class="entry-side ${sCls}">${sideName(p.player)}</span>` : ""}
          ${p.label ? `<span class="entry-part-label">${messageHtml(p.label)}</span>` : ""}
          ${noradTag}</div>`
      : "";
    return `<div class="entry-part ${sCls ? `entry-part-${sCls}` : "entry-part-system"}${isNorad ? " entry-part-norad" : ""}" data-part-player="${escapeHtml(p.player)}"${p.resolving ? ` data-part-resolving="${p.resolving}"` : ""}>
      ${head}
      ${this.outcomeRollsHtml(p.rolls)}
      ${this.upshotHtml(p.upshot)}
      ${this.ridersHtml(p.riders)}
      ${this.factsListHtml(p.facts)}
      ${this.outcomeNotesHtml(p.notes)}
    </div>`;
  }

  private outcomeItemHtml(item: OutcomeItem): string {
    const e = item.entry;
    const when = e.phase === "GAME_OVER" ? ""
      : e.phase === "SETUP" ? t("app:play.setup")
      : e.phase === "HEADLINE" ? `T${e.turn} ${t("app:play.headline")}`
      : e.phase === "TURN_END" ? `T${e.turn}`
      : `T${e.turn} AR${e.ar}`;
    const showParts = item.parts.length > 1
      || (item.parts.length === 1 && (item.parts[0].player !== e.player || (item.sliced && !!item.parts[0].label)));
    const body = showParts
      ? `<div class="entry-parts">${item.parts.map(p => this.outcomePartHtml(p)).join("")}</div>`
        + this.factsListHtml(item.extraFacts)
        + this.outcomeNotesHtml(item.notes)
      : this.outcomeRollsHtml(item.rolls)
        + this.upshotHtml(item.upshot)
        + this.ridersHtml(item.parts.flatMap(p => p.riders || []))
        + this.factsListHtml([...item.parts.flatMap(p => p.facts), ...item.extraFacts])
        + this.outcomeNotesHtml([...item.parts.flatMap(p => p.notes), ...item.notes]);
    return `<div class="entry outcome-item ${sideCls(e.player) ? `entry-${sideCls(e.player)}` : "entry-system"}">
      <div class="entry-head">${when ? `<span class="entry-when">${when}</span>` : ""}
        ${sideCls(e.player) ? `<span class="entry-side ${sideCls(e.player)}">${sideName(e.player)}</span>` : ""}
        <span class="entry-title">${messageHtml(e.title)}</span></div>
      ${body}
    </div>`;
  }

  /** A step in a few words, for its confirmation. */
  private stepWords(a: MicroAction): string {
    const L = this.engine.layout;
    const ctx = this.full!.decision_context;
    if (a.decision_type === L.decision_types.POINT_NODE && a.primary_id < 84) {
      const name = countryName(a.primary_id, COUNTRY.get(a.primary_id)?.name ?? String(a.primary_id));
      const verb = ctx.op_mode === L.op_modes.COUP ? t("app:play.coup") : ctx.op_mode === L.op_modes.REALIGN ? t("app:play.realign") : "";
      return verb ? `${verb}: ${name}` : name;
    }
    if (a.decision_type === L.decision_types.SELECT_CARD && CARD.has(a.primary_id)) {
      const name = cardName(a.primary_id, CARD.get(a.primary_id)!.name);
      const trap = activeTrap(this.full!, ctx.decision_player);
      if (trap && isTrapDiscardChoice(this.full!, ctx.decision_player, a.primary_id)) {
        const trapLabel = trap === "quagmire" ? t("hud:trap.quagmireName") : t("hud:trap.bearTrapName");
        return t("app:play.discardStep", { card: name, trap: trapLabel });
      }
      return name;
    }
    if (a.decision_type === L.decision_types.SELECT_PLAY_MODE) {
      if (a.primary_id === L.resolutions.SPACE) return t("app:play.spaceRace");
      const cid = ctx.pending_op_card;
      if (cid && CARD.has(cid)) return cardName(cid, CARD.get(cid)!.name);
    }
    if (a.decision_type === L.decision_types.CHOOSE_BRANCH) {
      const cid = ctx.resolving_card || ctx.pending_op_card;
      if (cid && CARD.has(cid)) return cardName(cid, CARD.get(cid)!.name);
    }
    return t("app:play.thisStep");
  }

  private pending(): number {
    if (this.practice) return 0;
    const hl = this.pendingHeadline?.at === this.session.steps.length ? 1 : 0;
    return (this.session.steps.length - this.committed) + hl;
  }

  private onlineUndoState(): { target: OnlineUndoTarget | null; enabled: boolean } {
    const g = this.online;
    if (this.practice || this.replayActive || !g || g.abandoned || this.pending() > 0) {
      return { target: null, enabled: false };
    }
    const target = onlineUndoTarget(this.engine, this.session, this.full, this.me, g.headline);
    if (!target) return { target: null, enabled: false };
    if (g.undoPending) return { target, enabled: false };
    if (!(g.canRequestUndo?.() ?? false)) return { target: null, enabled: false };
    return { target, enabled: true };
  }

  private onlineUndoKey(): string {
    const u = this.onlineUndoState();
    const id = u.target ? (u.target.kind === "headline" ? `h:${u.target.at}` : `s:${u.target.from}`) : "";
    return `${id}:${u.enabled ? 1 : 0}:${this.online?.undoPending ? 1 : 0}`;
  }

  private undo() {
    if (this.pendingHeadline && this.pendingHeadline.at === this.session.steps.length) {
      this.pendingHeadline = null;
      this.update(false);
      return;
    }
    if (this.practice ? this.session.canUndo : this.pending() > 0) {
      this.session.undo(false);
      this.update();
      return;
    }
    const { target, enabled } = this.onlineUndoState();
    if (!target || !enabled || !this.online) return;
    if (target.kind === "headline") {
      this.online.sendUndo(target.at, target.at, true);
    } else {
      this.online.sendUndo(target.from, target.to, false);
    }
  }

  private send() {
    const at = this.session.steps.length;
    const ph = this.pendingHeadline?.at === at ? this.pendingHeadline : null;
    this.committed = at;
    if (ph && this.me) {
      // Push any preceding steps (e.g., end of Setup) first without a duplicate push, then commit the headline.
      this.online?.push();
      this.pendingHeadline = null;
      const other = otherSeat(this.me);
      const otherPicked = this.online?.headline?.at === at && this.online.headline.otherPicked;
      const next = otherPicked ? undefined : { side: other, note: `${this.me} chose a headline` };
      this.online?.sendHeadline(at, ph.step, next);
      this.update(false);
      return;
    }
    this.update();
  }

  // ---- replay / time-travel -------------------------------------------------------------------

  private replaySource(): { start: GameState; steps: ReplayStep[]; logs: ActionLogItem[] } | null {
    if (this.replayExternal) return this.replayExternal;
    if (this.session?.start) {
      return { start: this.session.start, steps: this.session.steps, logs: this.session.logs };
    }
    return null;
  }

  private activeTimeline(): { start: GameState; steps: ReplayStep[]; logs: ActionLogItem[] } | null {
    const src = this.replaySource();
    if (!src) return null;
    if (!this.replayActive) return src;
    const step = Math.max(0, Math.min(this.replayStep, src.steps.length));
    return {
      start: src.start,
      steps: src.steps.slice(0, step),
      logs: src.logs.filter(l => (l.step_index ?? 0) <= step),
    };
  }

  private canSwitchReplayPerspective(): boolean {
    if (this.replayExternal) return true;
    if (this.practice) return true;
    return this.over;
  }

  /** Enter time-travel / replay mode on the current game at `step` (defaults to the latest step). */
  public enterReplay(step?: number) {
    const src = this.replaySource();
    if (!src || src.steps.length === 0) return;
    if (this.sheetKind === "gameover" || this.sheetKind === "outcome") this.closeSheet();
    this.replayActive = true;
    this.replayStep = step === undefined ? src.steps.length : Math.max(0, Math.min(step, src.steps.length));
    this.replaySide = this.canSwitchReplayPerspective() ? (this.viewSide || "US") : (this.me ?? this.viewSide);
    this.radarFocusId = null;
    this.update(false);
  }

  public exitReplay() {
    if (this.replayExternal) {
      this.replayExternal = null;
      this.replayActive = false;
      this.fullBoard?.hide();
      this.renderStart();
      return;
    }
    this.replayActive = false;
    this.radarFocusId = null;
    this.update(false);
  }

  public setReplayStep(step: number) {
    const src = this.replaySource();
    if (!src) return;
    this.replayStep = Math.max(0, Math.min(step, src.steps.length));
    this.radarFocusId = null;
    this.update(false);
  }

  /** Load a `.tslog.json` replay object (from file upload or programmatic test call). */
  public loadReplayData(raw: ReplayFile, title = "Replay"): string | null {
    const steps = Array.isArray(raw?.steps) ? raw.steps.filter(s => s && s.state_snapshot) : [];
    if (!steps.length) return "no steps found in replay";
    let start: GameState;
    const rawSeed = raw.metadata?.seed ?? (raw as unknown as { initial_state?: { seed?: number } }).initial_state?.seed ?? raw.seed;
    if (typeof rawSeed === "number" && Number.isFinite(rawSeed)) {
      const saved = this.engine.snapshot();
      try {
        this.engine.newGame(rawSeed);
        start = this.engine.display();
      } finally {
        this.engine.restore(saved);
      }
    } else {
      start = steps[0].state_snapshot;
    }
    const logs = replayItems(this.engine, steps);
    this.replayExternal = { title, start, steps, logs };
    this.replayActive = true;
    this.replaySide = "US";
    const bms = turnBookmarks(start, steps);
    const t1 = bms.find(b => b.turn >= 1);
    this.replayStep = t1 ? t1.step : steps.length;
    this.tab = "board";
    this.region = null;
    this.radarFocusId = null;
    document.body.classList.remove("play-starting");
    this.update(false);
    this.main().scrollTop = 0;
    return null;
  }

  private async loadReplayFile(file: File) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as ReplayFile;
      const err = this.loadReplayData(parsed, file.name);
      if (err) this.toast(t("app:play.replayBadFile", { error: err }), 5000);
    } catch (e) {
      this.toast(t("app:play.replayBadFile", { error: e instanceof Error ? e.message : String(e) }), 5000);
    }
  }

  private renderReplayBar() {
    const bar = document.getElementById("play-replay-bar")!;
    if (!this.replayActive || !this.shown) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    const src = this.replaySource();
    if (!src) {
      bar.classList.add("hidden");
      return;
    }
    const total = src.steps.length;
    const step = this.replayStep;
    const bms = turnBookmarks(src.start, src.steps);
    let curBmStep = bms[0]?.step ?? 0;
    for (const b of bms) {
      if (b.step <= step) curBmStep = b.step;
    }
    const turnOpts = bms.map(b =>
      `<option value="${b.step}"${b.step === curBmStep ? " selected" : ""}>${escapeHtml(b.label)}</option>`,
    ).join("");
    const canSwitch = this.canSwitchReplayPerspective();
    const perspHtml = canSwitch
      ? `<span class="replay-persp" role="group">
          <span class="play-dim">${escapeHtml(t("app:play.replayPerspective"))}</span>
          <button type="button" class="btn-persp${this.replaySide === "US" ? " active us" : ""}" data-replay-side="US">${escapeHtml(sideName("US"))}</button>
          <button type="button" class="btn-persp${this.replaySide === "USSR" ? " active ussr" : ""}" data-replay-side="USSR">${escapeHtml(sideName("USSR"))}</button>
        </span>`
      : "";
    const exitLabel = this.replayExternal ? t("app:play.replayExit") : t("app:play.replayLive");
    bar.innerHTML = `<div class="replay-head">
        <span class="replay-badge">${escapeHtml(t("app:play.replayBanner", { step, total }))}</span>
        ${perspHtml}
        <button type="button" class="btn btn-secondary btn-replay-exit" data-replay-exit>${escapeHtml(exitLabel)}</button>
      </div>
      <div class="replay-slider-row">
        <select class="replay-turn-select" data-replay-turn-select aria-label="Jump to turn">${turnOpts}</select>
        <input type="range" class="replay-slider" data-replay-slider min="0" max="${total}" value="${step}">
      </div>
      <div class="replay-nav">
        <button type="button" class="btn btn-secondary btn-rnav" data-replay-nav="t-"${step <= 0 ? " disabled" : ""}>${escapeHtml(t("app:play.replayPrevTurn"))}</button>
        <button type="button" class="btn btn-secondary btn-rnav" data-replay-nav="p-"${step <= 0 ? " disabled" : ""}>${escapeHtml(t("app:play.replayPrevPlay"))}</button>
        <button type="button" class="btn btn-secondary btn-rnav" data-replay-nav="s-"${step <= 0 ? " disabled" : ""}>−1</button>
        <button type="button" class="btn btn-secondary btn-rnav" data-replay-nav="s+"${step >= total ? " disabled" : ""}>+1</button>
        <button type="button" class="btn btn-secondary btn-rnav" data-replay-nav="p+"${step >= total ? " disabled" : ""}>${escapeHtml(t("app:play.replayNextPlay"))}</button>
        <button type="button" class="btn btn-secondary btn-rnav" data-replay-nav="t+"${step >= total ? " disabled" : ""}>${escapeHtml(t("app:play.replayNextTurn"))}</button>
      </div>`;
    bar.classList.remove("hidden");
  }

  private stepReplayNav(cmd: string) {
    const src = this.replaySource();
    if (!src) return;
    const total = src.steps.length;
    if (cmd === "s-") return this.setReplayStep(this.replayStep - 1);
    if (cmd === "s+") return this.setReplayStep(this.replayStep + 1);
    if (cmd === "t-" || cmd === "t+") {
      const bms = turnBookmarks(src.start, src.steps);
      return this.setReplayStep(adjacentTurnStep(bms, this.replayStep, cmd === "t-" ? -1 : 1, total));
    }
    if (cmd === "p-" || cmd === "p+") {
      const side = this.canSwitchReplayPerspective() ? this.replaySide : (this.me ?? this.viewSide);
      const redacted = redactState({ ...src.start, action_logs: src.logs }, side).action_logs || [];
      const playEnds = groupLog(redacted).map(e => {
        for (let i = e.steps.length - 1; i >= 0; i--) {
          if (e.steps[i] !== null && e.steps[i]! > 0) return e.steps[i]!;
        }
        return src.logs[e.last]?.step_index ?? 0;
      });
      return this.setReplayStep(adjacentPlayStep(playEnds, this.replayStep, cmd === "p-" ? -1 : 1, total));
    }
  }

  // ---- pinned countries (private per-game watchlist) ------------------------------------------

  private pinStorageKey(): string {
    const id = this.replayExternal ? `replay.${this.replayExternal.title}` : (this.room || "practice");
    return `ts.play.pins.${id}.${this.viewSide}`;
  }

  private loadPins(): number[] {
    try {
      const raw = JSON.parse(localStorage.getItem(this.pinStorageKey()) || "[]");
      if (!Array.isArray(raw)) return [];
      return raw.filter((x): x is number => typeof x === "number" && COUNTRY.has(x)).slice(0, 6);
    } catch {
      return [];
    }
  }

  private savePins(ids: number[]) {
    try {
      const clean = [...new Set(ids)].filter(id => COUNTRY.has(id)).slice(0, 6);
      if (clean.length) localStorage.setItem(this.pinStorageKey(), JSON.stringify(clean));
      else localStorage.removeItem(this.pinStorageKey());
    } catch { /* no storage */ }
  }

  private isPinned(id: number): boolean {
    return this.loadPins().includes(id);
  }

  private togglePin(id: number) {
    const cur = this.loadPins();
    if (cur.includes(id)) {
      this.savePins(cur.filter(x => x !== id));
    } else {
      if (cur.length >= 6) {
        this.toast(t("app:play.pinFull"));
        return;
      }
      this.savePins([...cur, id]);
    }
    if (this.shown) this.renderMain();
  }

  // ---- drawing --------------------------------------------------------------------------------

  /** The position changed (or only the connection): redraw, and send what may be sent. */
  private update(push = true) {
    if (this.replayActive) {
      const src = this.replaySource();
      if (!src) return;
      const step = Math.max(0, Math.min(this.replayStep, src.steps.length));
      this.replayStep = step;
      const snap = step === 0 ? src.start : src.steps[step - 1].state_snapshot;
      const sliceLogs = src.logs.filter(l => (l.step_index ?? 0) <= step);
      const rawWithLogs: GameState = { ...snap, action_logs: sliceLogs };
      const side = this.canSwitchReplayPerspective() ? this.replaySide : (this.me ?? this.viewSide);
      this.viewSide = side;
      const shown = redactState(rawWithLogs, side);
      shown.last_turn = lastTurnOf(src.start, src.steps.slice(0, step), otherSeat(side));
      this.shown = shown;
      try {
        this.scores = this.engine.regionScores(snap);
      } catch {
        this.scores = null;
      }
      this.renderTracks();
      this.renderStatus();
      this.renderTabs();
      this.renderMain();
      this.renderDecision();
      this.renderReplayBar();
      if (this.fullBoard?.open) this.fullBoard.render();
      this.syncViewportHeight();
      return;
    }
    if (!this.session || (this.online && this.online.seed === null)) {
      this.renderStatus();
      return;
    }
    if (!this.initialJumpApplied && this.session.steps.length > 0 && (this.initialStepParam !== null || this.initialTurnParam !== null)) {
      this.initialJumpApplied = true;
      let targetStep = this.session.steps.length;
      if (this.initialStepParam !== null) {
        targetStep = Math.max(0, Math.min(this.initialStepParam, this.session.steps.length));
      } else if (this.initialTurnParam !== null) {
        const bms = turnBookmarks(this.session.start, this.session.steps);
        const match = bms.find(b => b.turn === this.initialTurnParam);
        if (match) targetStep = match.step;
      }
      this.enterReplay(targetStep);
      return;
    }
    if (this.pendingHeadline && this.pendingHeadline.at !== this.session.steps.length) {
      this.pendingHeadline = null;
    }
    for (const player of [1, -1]) this.engine.seat(player, this.engine.currentRules);
    const full = this.session.state();
    this.full = full;
    this.boardDirty = false;
    this.lastHeadlineKey = this.headlineKey();
    this.lastReviewsKey = this.reviewsKey();
    if (this.me) this.viewSide = this.me;
    else this.viewSide = deciderOf(full) ?? this.viewSide;
    let shown = redactState(full, this.viewSide);
    if (this.online && this.me && isSimultaneousHeadline(full)) {
      shown = viewForSimultaneousHeadline(this.engine, full, shown, this.me, !!this.myHeadlinePick());
    }
    shown.last_turn = lastTurnOf(this.session.start, this.session.steps, otherSeat(this.viewSide));
    this.shown = shown;
    try {
      this.scores = this.engine.regionScores(full);
    } catch {
      this.scores = null;
    }
    const mine = this.canMove();
    // Your decision, placing on the map: the board is where it is made.
    if (mine && !this.wasMine && this.isPointDecision()) this.tab = "board";
    if (mine && !this.wasMine && this.online && this.session.steps.length > 0) navigator.vibrate?.(60);
    if (mine && !this.wasMine) this.collapsed = false;
    this.wasMine = mine;
    this.renderTracks();
    this.renderStatus();
    this.renderTabs();
    this.renderMain();
    this.renderDecision();
    this.renderReplayBar();
    if (this.fullBoard?.open) this.fullBoard.render();
    if (push) this.online?.push();
    this.lastUndoKey = this.onlineUndoKey();
    this.maybeInvite();
    this.maybeRequestReview();
    this.maybeOfferGameOver();
  }

  private isPointDecision(): boolean {
    const s = this.shown;
    return !!s && s.decision_context.decision_type === this.engine.layout.decision_types.POINT_NODE &&
      !s.view_hidden_decision && !s.is_terminal;
  }

  private renderTracks() {
    const s = this.shown!;
    const vp = s.victory_points;
    const vpText = vp === 0 ? t("app:play.vpEven") : `${Math.abs(vp)} ${sideName(vp > 0 ? "US" : "USSR")}`;
    const isDiscard = s.decision_context.resolving_card === this.engine.layout.card_ids.EAGLE_BEAR_LANDED_DISCARD;
    const round = s.current_phase_name === "GAME_OVER" ? t("app:play.gameOver")
      : s.current_phase_name === "HEADLINE" ? t("app:play.headline")
      : s.current_phase_name === "SETUP" ? t("app:play.setup")
      : isDiscard ? t("app:play.turnEnd")
      : arText(s);
    // In SETUP `phasing_player` stays USSR while US places; during HEADLINE selection
    // (`headline_stage === 0`) neither side is phasing; during turn-end discard `phasing_player`
    // is the rolled-over USSR.
    const side: Seat | "" = s.current_phase_name === "GAME_OVER" ? ""
      : s.current_phase_name === "SETUP" || isDiscard ? (deciderOf(s) ?? "")
      : s.current_phase_name === "HEADLINE" && s.headline_stage === 0 ? ""
      : (s.phasing_player === "US" || s.phasing_player === "USSR" ? s.phasing_player : "");
    const china = s.china_card;
    const cardTrackHtml = (() => {
      const usP = cardParityOf(s, "US");
      const ussrP = cardParityOf(s, "USSR");
      if (!usP && !ussrP) return "";
      const fmtSide = (side: Seat, p: typeof usP) => {
        const n = p ? p.hand : handSizeOf(s, side);
        const cls = sideCls(side);
        if (p && p.down >= 1) {
          const title = escapeHtml(t("app:play.cardsDownTitle", {
            side: sideName(side), down: p.down, hand: p.hand, regular: p.regularLeft,
          }));
          return `<span class="trk-card-down${p.down >= 2 ? " trk-card-short" : ""}" title="${title}"><span class="${cls}">${n}</span> <span class="trk-card-delta">−${p.down}</span></span>`;
        }
        return `<span class="${cls}">${n}</span>`;
      };
      return `<span class="trk trk-cards">${t("app:play.cards")} ${fmtSide("US", usP)}/${fmtSide("USSR", ussrP)}</span>`;
    })();
    document.getElementById("play-tracks")!.innerHTML = `
      <div class="trk-row">
        <span class="trk"><b>T${s.turn}</b> ${round}${side ? ` <span class="${sideCls(side)}">${sideName(side)}</span>` : ""}</span>
        <span class="trk defcon defcon-${s.defcon}">DEFCON <b>${s.defcon}</b></span>
        <span class="trk ${vp > 0 ? "us" : vp < 0 ? "ussr" : ""}">VP <b>${escapeHtml(vpText)}</b></span>
      </div>
      <div class="trk-row trk-small">
        <span class="trk">${t("app:play.milOps")} <span class="us">${s.mil_ops.US}</span>/<span class="ussr">${s.mil_ops.USSR}</span> <span class="play-dim">${t("app:play.of", { n: s.defcon })}</span></span>
        <span class="trk">${t("app:play.space")} <span class="us">${s.space.US}</span>/<span class="ussr">${s.space.USSR}</span></span>
        ${cardTrackHtml}
        <span class="trk">${t("app:play.china")} <span class="${sideCls(china.holder)}">${sideName(china.holder)}</span>${china.playable ? "" : ` <span class="play-dim">${t("app:play.faceDown")}</span>`}</span>
      </div>`;
  }

  private headlineCardHtml(step: WireStep): string {
    const id = step[1];
    const meta = CARD.get(id);
    return meta ? cardSpan(id, cardName(id, meta.name)) : escapeHtml(t("hud:pass.default"));
  }

  /** Name of the public Event currently resolving (if any), optionally as a clickable card ref. */
  private resolvingEventHtml(s: GameState, clickable: boolean): string | null {
    const rc = s.decision_context?.resolving_card ?? 0;
    if (rc <= 0) return null;
    if (rc === this.engine.layout.card_ids.EAGLE_BEAR_LANDED_DISCARD) {
      return escapeHtml(t("app:play.turnEndDiscard"));
    }
    if (rc >= 1 && rc <= 110) {
      const name = cardName(rc, s.decision_context.resolving_card_name || this.engine.cardName(rc));
      return clickable ? cardSpan(rc, name) : escapeHtml(name);
    }
    return null;
  }

  private renderStatus() {
    const el = document.getElementById("play-status")!;
    if (this.replayActive) {
      const src = this.replaySource();
      const total = src?.steps.length ?? 0;
      const sideTag = `<span class="${sideCls(this.viewSide)}">${escapeHtml(sideName(this.viewSide))}</span>`;
      const label = this.replayExternal
        ? `${escapeHtml(this.replayExternal.title)} · ${t("app:play.replayPerspective")} ${sideTag}`
        : `${t("app:play.replayBanner", { step: this.replayStep, total })} · ${t("app:play.replayPerspective")} ${sideTag}`;
      el.innerHTML = label;
      el.classList.remove("mine");
      el.dataset.status = "replay";
      document.title = this.baseTitle;
      return;
    }
    const g = this.online;
    let mine = false;
    let text = "";
    if (this.practice) {
      const evHtml = this.full && !this.full.is_terminal ? this.resolvingEventHtml(this.full, true) : null;
      const isNorad = this.full?.decision_context?.resolving_card === NORAD_CARD_ID;
      text = t("app:play.practiceStatus", { side: sideName(this.viewSide) })
        + (evHtml ? ` — ${isNorad ? `<span class="status-norad">${evHtml}</span>` : evHtml}` : "");
      mine = true;
    } else if (g) {
      const parts: string[] = [];
      if (g.side) parts.push(t("app:online.you", { side: `<span class="${sideCls(g.side)}">${sideName(g.side)}</span>` }));
      if (g.status === "connecting") parts.push(t("app:online.connecting"));
      else if (g.status === "offline") parts.push(t("app:online.offline"));
      else if (g.status === "desync") parts.push(t("app:online.desync", { error: escapeHtml(g.error) }));
      else if (g.side) {
        const them = otherSeat(g.side);
        const p = g.seen[them];
        const word = p === "here" ? t("app:online.opponentHere", { side: sideName(them) })
          : p === "away" ? t("app:online.opponentAway", { side: sideName(them) }) : t("app:play.opponentOffline", { side: sideName(them) });
        parts.push(`<span class="presence presence-${p}" title="${escapeHtml(t(`app:play.presenceTitle.${p}`))}"></span>${word}`);
        if (Date.now() < this.activeUntil && p !== "offline") parts.push(`<span class="pulse">${t("app:play.active", { side: sideName(them) })}</span>`);
      }
      if (g.abandoned?.forfeit) {
        parts.push(`<b>${t("app:play.resignedBy", { side: sideName(g.abandoned.by), winner: `<span class="${sideCls(otherSeat(g.abandoned.by))}">${sideName(otherSeat(g.abandoned.by))}</span>` })}</b>`);
      } else if (g.abandoned) parts.push(`<b>${t("app:play.abandonedBy", { side: sideName(g.abandoned.by) })}</b>`);
      else if (this.full && g.side && g.seed !== null) {
        if (this.full.is_terminal) parts.push(t("app:online.over"));
        else if (isSimultaneousHeadline(this.full)) {
          const them = otherSeat(g.side);
          const picked = this.myHeadlinePick();
          const otherPicked = g.headline?.at === this.session.steps.length && g.headline.otherPicked;
          if (!picked) {
            mine = true;
            if (otherPicked) parts.push(t("app:online.headlineReady", { side: sideName(them) }));
            parts.push(`<b>${t("app:online.yourMove")}</b>`);
          } else {
            if (!this.pendingHeadline) parts.push(t("app:online.headlineChosen", { card: this.headlineCardHtml(picked) }));
            parts.push(t("app:online.theirMove", { side: sideName(them) }));
          }
        } else {
          const d = deciderOf(this.full);
          mine = d === g.side;
          const evRaw = this.resolvingEventHtml(this.full, true);
          const isNorad = this.full.decision_context.resolving_card === NORAD_CARD_ID;
          const evHtml = evRaw && isNorad ? `<span class="status-norad">${evRaw}</span>` : evRaw;
          if (mine) {
            parts.push(`<b>${evHtml ? t("app:online.yourMoveEvent", { event: evHtml }) : t("app:online.yourMove")}</b>`);
          } else if (d) {
            parts.push(evHtml
              ? t("app:online.theirMoveEvent", { side: sideName(d), event: evHtml })
              : t("app:online.theirMove", { side: sideName(d) }));
          }
        }
      }
      text = parts.join(" · ");
      el.dataset.status = g.status;
    }
    const bell = this.notifyState();
    if (bell === "ask") text += ` <button class="btn btn-bell" data-notify>${t("app:play.notify")}</button>`;
    else if (bell === "blocked") text += ` <button class="btn btn-bell" data-notify title="${escapeHtml(t("app:play.notifyBlocked"))}">🔕</button>`;
    else if (bell === "on") text += ` <button class="btn btn-bell btn-bell-on" data-notify title="${escapeHtml(t("app:play.notifyOn"))}">🔔</button>`;
    // The bar is hidden: its way back is up here too, so it never depends on the screen's foot.
    if (this.collapsed && this.canMove() && !this.over) text += ` <button class="btn btn-bell" data-expand>${t("app:play.showMove")}</button>`;
    el.innerHTML = text;
    el.classList.toggle("mine", mine && !this.practice);
    document.title = mine && !this.practice ? `● ${this.baseTitle}` : this.baseTitle;
  }

  /** The game is over: played to its end, or resigned. */
  private get over(): boolean {
    return !!this.full?.is_terminal || !!this.online?.abandoned?.forfeit;
  }

  private renderTabs() {
    const resign = document.querySelector<HTMLElement>("[data-resign]");
    if (resign) resign.hidden = !this.online?.side || this.online.seed === null || !!this.online.abandoned || !!this.full?.is_terminal;
    const notesBtn = document.querySelector<HTMLButtonElement>(".play-notes-btn");
    if (notesBtn) {
      const hasNotes = this.noteText.trim().length > 0;
      notesBtn.classList.toggle("has-notes", hasNotes);
      notesBtn.setAttribute("aria-label", t("app:notes.title"));
      notesBtn.title = t("app:notes.title");
    }
    const handCount = this.shown?.hands?.[this.viewSide]?.length ?? 0;
    document.querySelectorAll<HTMLButtonElement>("button.play-tab[data-tab]").forEach(b => {
      b.classList.toggle("active", b.dataset.tab === this.tab);
      if (b.dataset.tab === "hand") b.textContent = `${t("app:play.tabHand")} (${handCount})`;
      if (b.dataset.tab === "board") b.textContent = t("app:play.tabBoard");
      if (b.dataset.tab === "history") b.textContent = t("app:play.tabHistory");
    });
  }

  // ---- notes ----------------------------------------------------------------------------------

  private noteStorageKey(sideOverride?: Seat): string | null {
    if (this.practice) return practiceNoteKey();
    const side = sideOverride ?? this.me;
    if (this.room && side) return roomNoteKey(this.room, side);
    return null;
  }

  private loadCachedNote(sideOverride?: Seat) {
    const key = this.noteStorageKey(sideOverride);
    const saved = key ? loadLocalNote(key) : null;
    if (key && key === this.noteKey && this.noteDirty && !saved) return;
    this.noteKey = key;
    this.noteText = saved?.text ?? "";
    this.noteDirty = !!saved?.dirty;
  }

  private noteSyncStatusText(): string {
    if (!this.online || this.practice) return t("app:notes.statusLocal");
    if (this.noteDirty) return this.online.status === "online" ? t("app:notes.statusSyncing") : t("app:notes.statusOffline");
    return t("app:notes.statusSynced");
  }

  private onRemoteNote(remote: SeatNote | null, fromSync: boolean) {
    const key = this.noteStorageKey();
    if (!key) return;
    this.noteKey = key;
    const r = reconcileRemoteNote(key, remote, fromSync, { text: this.noteText, dirty: this.noteDirty });
    this.noteText = r.text;
    this.noteDirty = r.dirty;
    if (!this.noteDirty && this.noteSendTimer) {
      clearTimeout(this.noteSendTimer);
      this.noteSendTimer = null;
    }
    if (r.pushToRelay) {
      if (this.noteSendTimer) {
        clearTimeout(this.noteSendTimer);
        this.noteSendTimer = null;
      }
      this.online?.sendNote(r.text);
    } else if (this.noteDirty && !fromSync && !this.noteSendTimer && !this.online?.hasPendingNote()) {
      this.online?.sendNote(this.noteText);
    }
    this.renderTabs();
    this.refreshNotesCardInPlace();
    if (this.noteEditing) {
      const input = document.getElementById("play-notes-input") as HTMLTextAreaElement | null;
      if (input && !this.noteDirty) {
        syncTextareaValue(input, this.noteText);
      }
      this.refreshNotesSheetMeta();
    }
  }

  private editNoteLocally(text: string) {
    const clean = text.slice(0, MAX_PLAYER_NOTE);
    this.noteText = clean;
    const key = this.noteStorageKey();
    const isOnline = !!this.online && !this.practice;
    this.noteDirty = isOnline;
    if (key) saveLocalNote(key, clean, isOnline);
    this.renderTabs();
    this.refreshNotesCardInPlace();
    this.refreshNotesSheetMeta();
    if (isOnline) {
      if (this.noteSendTimer) clearTimeout(this.noteSendTimer);
      this.noteSendTimer = setTimeout(() => this.flushNoteToRelay(), 400);
    }
  }

  private flushNoteToRelay() {
    if (this.noteSendTimer) {
      clearTimeout(this.noteSendTimer);
      this.noteSendTimer = null;
    }
    if (this.online && !this.practice && this.noteDirty) {
      this.online.sendNote(this.noteText);
    }
  }

  private notesCardHtml(): string {
    const hasNotes = this.noteText.trim().length > 0;
    if (!hasNotes) {
      return `<button type="button" class="notes-card notes-empty" data-edit-notes>
        <span class="notes-card-title">📝 ${escapeHtml(t("app:notes.title"))}</span>
        <span class="notes-card-placeholder">${escapeHtml(t("app:notes.placeholderShort"))}</span>
        <span class="notes-card-edit">+ ${escapeHtml(t("app:notes.add"))}</span>
      </button>`;
    }
    const syncBadge = this.online && !this.practice && this.noteDirty
      ? `<span class="notes-card-sync">${escapeHtml(this.noteSyncStatusText())}</span>` : "";
    return `<div class="notes-card has-notes" data-edit-notes role="button" tabindex="0">
      <div class="notes-card-head">
        <span class="notes-card-title">📝 ${escapeHtml(t("app:notes.title"))}</span>
        ${syncBadge}
        <span class="notes-card-edit">${escapeHtml(t("app:notes.edit"))}</span>
      </div>
      <div class="notes-card-body">${escapeHtml(this.noteText)}</div>
    </div>`;
  }

  private refreshNotesCardInPlace() {
    const el = this.main().querySelector(".notes-card");
    if (!el) return;
    const wrap = document.createElement("div");
    wrap.innerHTML = this.notesCardHtml();
    if (wrap.firstElementChild) el.replaceWith(wrap.firstElementChild);
  }

  private refreshNotesSheetMeta() {
    const status = document.getElementById("play-notes-status");
    if (status) status.textContent = this.noteSyncStatusText();
    const clearBtn = document.querySelector<HTMLButtonElement>("[data-notes-clear]");
    if (clearBtn) clearBtn.disabled = this.noteText.length === 0;
  }

  private openNotesSheet() {
    const privacy = this.online && !this.practice && this.me
      ? t("app:notes.privacyOnline", { side: sideName(this.me) })
      : t("app:notes.privacyLocal");
    this.noteEditing = true;
    this.sheet(`<div class="notes-sheet">
      <h2>📝 ${escapeHtml(t("app:notes.sheetTitle"))}</h2>
      <p class="play-dim notes-privacy">${escapeHtml(privacy)}</p>
      <textarea id="play-notes-input" class="notes-textarea" rows="6" maxlength="${MAX_PLAYER_NOTE}"
        placeholder="${escapeHtml(t("app:notes.placeholder"))}"></textarea>
      <div class="notes-sheet-foot">
        <span id="play-notes-status" class="play-dim notes-status">${escapeHtml(this.noteSyncStatusText())}</span>
        <div class="notes-sheet-actions">
          <button type="button" class="btn btn-secondary" data-notes-clear ${this.noteText.length ? "" : "disabled"}>${escapeHtml(t("app:notes.clear"))}</button>
          <button type="button" class="btn btn-primary" data-close-sheet>${escapeHtml(t("app:notes.done"))}</button>
        </div>
      </div>
    </div>`, "form");
    const input = document.getElementById("play-notes-input") as HTMLTextAreaElement | null;
    if (input) {
      input.value = this.noteText;
      input.addEventListener("input", () => this.editNoteLocally(input.value));
      input.addEventListener("blur", () => this.flushNoteToRelay());
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  private noradWaitingHtml(): string {
    if (!this.shown || this.canMove() || this.over) return "";
    if (this.shown.decision_context.resolving_card !== NORAD_CARD_ID) return "";
    return `<div class="norad-waiting">${t("app:play.noradWaiting", {
      card: cardSpan(NORAD_CARD_ID, cardName(NORAD_CARD_ID, "NORAD")),
      side: `<span class="us">${escapeHtml(sideName("US"))}</span>`,
    })}</div>`;
  }

  private renderMain() {
    if (this.tab === "hand") this.main().innerHTML = this.handHtml();
    else if (this.tab === "history") this.main().innerHTML = this.historyHtml();
    else {
      this.main().innerHTML = this.noradWaitingHtml() + (this.region ? this.regionHtml(this.region) : this.boardHtml());
      if (!this.region && getPlayPref("radar")) {
        const stage = this.main().querySelector<HTMLElement>(".radar-stage");
        if (stage) {
          bindRadarStage(stage, () => this.radarOpts(), {
            onTapRegion: (reg) => {
              this.region = reg;
              this.renderMain();
              this.main().scrollTop = 0;
            },
            onSelectCountry: (id) => {
              this.radarFocusId = this.radarFocusId === id ? null : id;
              this.renderMain();
            },
          });
        }
      }
    }
  }

  // ---- board ----------------------------------------------------------------------------------

  /** The open decision's country targets (none while it is the other side's). */
  private targets(): Set<number> {
    if (!this.isPointDecision()) return new Set();
    return new Set((this.shown!.legal_actions.valid_ids || []).filter(id => id < 84));
  }

  private countsHtml(us: Count, ussr: Count): string {
    return `<span class="us">${countText(us)}</span>/<span class="ussr">${countText(ussr)}</span>`;
  }

  private netHtml(slot: number): string {
    const r = this.scores?.regions.find(x => x.slot === slot);
    if (!r) return "";
    if (r.wins) return `<span class="${sideCls(r.wins)}">${t("app:play.wins", { side: sideName(r.wins) })}</span>`;
    if (r.net === 0) return `<span class="play-dim">${t("app:play.even")}</span>`;
    const side = r.net > 0 ? "US" : "USSR";
    return `<span class="${sideCls(side)}">+${Math.abs(r.net)} ${sideName(side)}</span>`;
  }

  private standingHtml(slot: number): string {
    const r = this.scores?.regions.find(x => x.slot === slot);
    if (!r) return "";
    const st = (s: RegionalStatus | null) => (s === "PRESENCE" ? t("app:play.standing.PRESENCE") : s === "DOMINATION"
      ? t("app:play.standing.DOMINATION") : s === "CONTROL" ? t("app:play.standing.CONTROL") : "–");
    return `<span class="us">${st(r.us.status)}</span> · <span class="ussr">${st(r.ussr.status)}</span>`;
  }

  /**
   * What the region's scoring awards, from its card: Presence, Domination and Control (or that
   * Control wins), each standing a side holds now marked with a dot in its colour, then the bonuses.
   * Southeast Asia's: 1 VP a country, Thailand 2.
   */
  private valuesHtml(slot: number): string {
    if (slot === SE_ASIA.slot) return `<span class="vals">${t("app:play.scoring.seAsia")}</span>`;
    const v = SCORING_VALUES.get(slot);
    if (!v) return "";
    const r = this.scores?.regions.find(x => x.slot === slot);
    const level = (status: RegionalStatus, text: string) => {
      const dots = (["US", "USSR"] as Seat[]).filter(side => r?.[side === "US" ? "us" : "ussr"].status === status)
        .map(side => `<span class="${sideCls(side)}">●</span>`).join("");
      return `<span class="val ${dots ? "val-held" : ""}">${text}${dots}</span>`;
    };
    const control = v.control === "wins" ? t("app:play.scoring.controlWins") : t("app:play.scoring.control", { vp: v.control });
    return `<span class="vals">${level("PRESENCE", t("app:play.scoring.presence", { vp: v.presence }))} · ${level("DOMINATION", t("app:play.scoring.domination", { vp: v.domination }))} · ${level("CONTROL", control)}
      <span class="play-dim">· ${t("app:play.scoring.bg")}${v.adjacent ? ` · ${t("app:play.scoring.adjacent")}` : ""}</span></span>`;
  }

  private whereHtml(slot: number): string {
    const id = SCORING_CARDS.get(slot);
    if (id === undefined || !this.shown) return "";
    const w = cardWhere(this.shown, id, this.viewSide);
    return `<span class="where where-${w}">${t(`app:play.where.${w}`)}</span>`;
  }

  private effectChipHtml(flag: string, inRegion = false): string {
    const info = EFFECT_INFO_MAP[flag], text = effectText(flag, this.shown, { inRegion });
    if (!info || !text) return "";
    const cls = info.side === "US" || info.side === "USSR" ? `chip-${sideCls(info.side)}` : info.side === "BOTH" ? "chip-both" : "";
    const cond = this.shown && getPlayPref("alarms") ? conditionalEffectStatus(flag, this.shown) : null;
    const label = cond ? cond.label : text.name;
    const extraCls = cond?.unarmed ? " chip-unarmed" : "";
    return `<button type="button" class="chip chip-effect ${cls}${extraCls}" data-effect="${escapeHtml(flag)}">${escapeHtml(label)}</button>`;
  }

  private radarOpts(): RadarRenderOpts | null {
    if (!this.shown) return null;
    const tl = this.activeTimeline();
    const deltas = tl ? turnCountryDeltas(tl.start, tl.steps, tl.steps.length, this.shown.turn) : new Map();
    const lens = computeLens(this.radarLens, this.shown, this.viewSide, deltas);
    const contextTags = getPlayPref("alarms") ? countryContextTags(this.shown, this.viewSide) : new Map();
    const changed = new Set((this.shown.last_turn?.countries || []).map(c => c.id));
    return {
      shown: this.shown,
      me: this.viewSide,
      targets: this.targets(),
      changed,
      contextTags,
      lens,
      selectedCountryId: this.radarFocusId,
    };
  }

  private fullBoardPrompt(): string {
    if (!this.shown || !this.isPointDecision()) return "";
    const ctx = this.shown.decision_context;
    const L = this.engine.layout;
    if (cmcPayoffDecision(this.shown)) return t("app:play.cmcCancelShort");
    if (ctx.resolving_card === NORAD_CARD_ID) return t("app:play.noradAddShort");
    if (ctx.op_mode === L.op_modes.COUP) return `${t("app:play.coup")} (${ctx.pending_ops_value || 0} Ops)`;
    if (ctx.op_mode === L.op_modes.REALIGN) return `${t("app:play.realign")} (${ctx.pending_ops_value || 0} Ops)`;
    if (ctx.resolving_card) return cardName(ctx.resolving_card, ctx.resolving_card_name || this.engine.cardName(ctx.resolving_card));
    return `+1 Influence (${ctx.pending_ops_value || 0} Ops)`;
  }

  private pinsStripHtml(): string {
    if (!getPlayPref("pins") || !this.shown) return "";
    const pins = this.loadPins();
    if (!pins.length) return "";
    const byId = countriesById(this.shown);
    const chips = pins.map(id => {
      const meta = COUNTRY.get(id);
      if (!meta) return "";
      const n = byId.get(id);
      const us = n?.us_influence ?? 0, ussr = n?.ussr_influence ?? 0;
      const ctl = n?.controlled_by ?? "NONE";
      const abbr = escapeHtml(ABBR[meta.name] ?? meta.name);
      const need = ctl !== this.viewSide ? needToControl(n, id, this.viewSide) : 0;
      const ctlCls = ctl === "US" ? "pin-us" : ctl === "USSR" ? "pin-ussr" : (us > 0 || ussr > 0) ? "pin-partial" : "";
      return `<span class="pin-chip ${ctlCls}">
        <button type="button" class="pin-chip-main" data-info="${id}">
          <span class="pin-abbr">${meta.battleground ? '<span class="bg-star">★</span>' : ""}${abbr}</span>
          <span class="pin-inf"><span class="us">${us}</span>/<span class="ussr">${ussr}</span></span>
          ${need > 0 ? `<span class="pin-need">+${need}</span>` : ""}
        </button>
        <button type="button" class="pin-chip-x" data-pin-remove="${id}" aria-label="${escapeHtml(t("app:play.pinUnpin"))}">✕</button>
      </span>`;
    }).join("");
    return `<div class="pins-strip">
      <span class="pins-label">📌 ${escapeHtml(t("app:play.pinsTitle"))}</span>
      <div class="pins-list">${chips}</div>
    </div>`;
  }

  private alarmsStripHtml(): string {
    if (!getPlayPref("alarms") || !this.shown) return "";
    const alarms: StateAlarm[] = computeStateAlarms(this.shown, this.scores, this.viewSide);
    if (!alarms.length) return "";
    const items = alarms.map(a => {
      const targetAttr = a.countryId !== undefined
        ? `data-alarm-country="${a.countryId}"${a.region ? ` data-alarm-region="${escapeHtml(a.region)}"` : ""}`
        : a.region ? `data-region="${escapeHtml(a.region)}"`
        : a.cardId !== undefined ? `data-card="${a.cardId}"` : "";
      return `<button type="button" class="alarm-pill alarm-${a.tone}" ${targetAttr} title="${escapeHtml(a.detail)}">${escapeHtml(a.label)}</button>`;
    }).join("");
    return `<div class="alarms-strip" role="region" aria-label="${escapeHtml(t("app:play.alarmsTitle"))}">
      <span class="alarms-label">⚠ ${escapeHtml(t("app:play.alarmsTitle"))}</span>
      <div class="alarms-list">${items}</div>
    </div>`;
  }

  private radarFocusHtml(opts: RadarRenderOpts): string {
    if (this.radarFocusId === null || opts.lens.lens === "board") return "";
    const meta = COUNTRY.get(this.radarFocusId);
    if (!meta) return "";
    const byId = countriesById(opts.shown);
    const n = byId.get(meta.id);
    const us = n?.us_influence ?? 0, ussr = n?.ussr_influence ?? 0;
    const ctl = n?.controlled_by ?? "NONE";
    const hit = opts.lens.hits.get(meta.id);
    const reasonsHtml = hit?.reasons.length
      ? `<div class="radar-focus-reasons">${hit.reasons.map(r => {
          if (r.cardId && CARD.has(r.cardId)) {
            const c = CARD.get(r.cardId)!;
            const span = cardSpan(r.cardId, cardName(r.cardId, c.name));
            const rest = r.text.includes(": ") ? escapeHtml(r.text.slice(r.text.indexOf(": ") + 2)) : escapeHtml(r.text);
            return `<div>${span}: ${rest}</div>`;
          }
          return `<div>${escapeHtml(r.text)}</div>`;
        }).join("")}</div>`
      : `<div class="radar-focus-reasons play-dim">${escapeHtml(t("app:play.lensNone"))}</div>`;
    return `<div class="radar-focus">
      <div class="radar-focus-head">
        <span class="radar-focus-name">${meta.battleground ? '<span class="bg-star">★</span> ' : ""}${escapeHtml(countryName(meta.id, meta.name))} <span class="play-dim">(${meta.stability})</span></span>
        <span class="radar-focus-inf"><span class="inf us ${ctl === "US" ? "ctl" : ""}">${us}</span><span class="inf ussr ${ctl === "USSR" ? "ctl" : ""}">${ussr}</span></span>
        <button type="button" class="btn btn-secondary btn-radar-open" data-region="${escapeHtml(meta.region)}">${escapeHtml(regionName(meta.region))} →</button>
      </div>
      ${reasonsHtml}
    </div>`;
  }

  private radarCardHtml(): string {
    if (!getPlayPref("radar")) return "";
    const opts = this.radarOpts();
    if (!opts) return "";
    const lenses: Array<{ id: ScanLens; label: string }> = [
      { id: "board", label: t("app:play.lensBoard") },
      { id: "fragile", label: t("app:play.lensFragile") },
      { id: "cards", label: t("app:play.lensCards") },
      { id: "turn", label: t("app:play.lensTurn") },
    ];
    const lensBtns = lenses.map(l =>
      `<button type="button" class="radar-lens-btn${this.radarLens === l.id ? " active" : ""}" data-radar-lens="${l.id}">${escapeHtml(l.label)}</button>`,
    ).join("");
    const statusLine = this.radarLens === "board"
      ? `<span class="radar-hint play-dim">${escapeHtml(t("app:play.radarHint"))}</span>`
      : opts.lens.count > 0
        ? `<span class="radar-hint radar-hint-lit">${escapeHtml(t("app:play.lensCount", { count: opts.lens.count }))}</span>`
        : `<span class="radar-hint play-dim">${escapeHtml(t("app:play.lensNone"))}</span>`;
    return `<div class="radar-card">
      <div class="radar-head">
        <span class="radar-title">${escapeHtml(t("app:play.radarTitle"))}</span>
        ${statusLine}
        <button type="button" class="btn btn-secondary btn-radar-expand" data-radar-expand>⤢ ${escapeHtml(t("app:play.radarExpand"))}</button>
      </div>
      <div class="radar-stage">
        ${renderRadarSvg(opts)}
        <div class="radar-loupe hidden" aria-hidden="true"></div>
      </div>
      <div class="radar-lenses" role="group">${lensBtns}</div>
      ${this.radarFocusHtml(opts)}
    </div>`;
  }

  private bgStripsHtml(
    counts: Map<number, { us: Count; ussr: Count }>,
    targets: Set<number>,
    changed: Set<number>,
    byRegion: Map<string, string[]>,
    seaRemoved: boolean,
  ): string {
    const s = this.shown!;
    const byId = countriesById(s);
    const ctxTags = getPlayPref("alarms") ? countryContextTags(s, this.viewSide) : new Map();
    const renderPill = (id: number, promoted: boolean): string => {
      const meta = COUNTRY.get(id)!;
      const n = byId.get(id);
      const us = n?.us_influence ?? 0, ussr = n?.ussr_influence ?? 0;
      const ctl = n?.controlled_by ?? "NONE";
      const bg = isEffectiveBattleground(s, byId, id);
      const legal = targets.has(id);
      const abbr = escapeHtml(ABBR[meta.name] ?? meta.name);
      const tag = ctxTags.get(id);
      const stateCls = ctl === "US" ? "bpill-us"
        : ctl === "USSR" ? "bpill-ussr"
        : us > 0 && ussr > 0 ? "bpill-contested"
        : us > 0 ? "bpill-part-us"
        : ussr > 0 ? "bpill-part-ussr"
        : "bpill-empty";
      const elemTag = legal ? "button" : "div";
      return `<${elemTag} class="bpill ${stateCls}${bg ? " bpill-bg" : ""}${promoted ? " bpill-promoted" : ""}${legal ? " bpill-legal" : ""}" data-info="${id}"${legal ? ` data-target="${id}"` : ""} title="${escapeHtml(countryName(id, meta.name))} (${meta.stability})">
        <span class="bpill-top"><span class="bpill-abbr">${abbr}</span>${changed.has(id) ? '<span class="bpill-moved">●</span>' : ""}${tag ? `<span class="bpill-tag bpill-tag-${tag.tone}">${escapeHtml(tag.text)}</span>` : ""}</span>
        <span class="bpill-nums"><span class="us">${us || "·"}</span><span class="bpill-sep">/</span><span class="ussr">${ussr || "·"}</span></span>
      </${elemTag}>`;
    };
    return `<div class="rstrips">${REGIONS.map(r => {
      const c = counts.get(r.slot)!;
      const regCs = MAP_METADATA.countries.filter(x => x.region === r.name);
      const legal = regCs.filter(x => targets.has(x.id)).length;
      const moved = regCs.some(x => changed.has(x.id));
      const sea = r.slot === 1 && !seaRemoved ? counts.get(SE_ASIA.slot) : undefined;
      const tileEffects = (byRegion.get(r.name) || []).map(f => this.effectChipHtml(f, true)).join("");
      const bgIds = regCs.filter(x => isEffectiveBattleground(s, byId, x.id)).map(x => x.id);
      const promotedIds = promotedNonBgsForRegion(r.name, s, this.viewSide, changed);
      const pillsHtml = bgIds.map(id => renderPill(id, false)).join("")
        + (promotedIds.length ? `<span class="rstrip-sep" aria-hidden="true"></span>${promotedIds.map(id => renderPill(id, true)).join("")}` : "");
      return `<div class="rstrip ${legal ? "tile-legal" : ""}" data-region="${escapeHtml(r.name)}" role="button" tabindex="0">
        <div class="rstrip-head">
          <span class="tile-name">${escapeHtml(regionName(r.name))}</span>
          ${moved ? `<span class="tile-moved" title="${t("app:play.movedTitle")}">●</span>` : ""}
          <span class="rstrip-counts">${this.countsHtml(c.us, c.ussr)}</span>
          <span class="rstrip-stand">${this.standingHtml(r.slot)}</span>
          <span class="rstrip-net">${this.netHtml(r.slot)}</span>
          ${this.whereHtml(r.slot)}
          ${legal ? `<span class="tile-legal-n">${t("app:play.targets", { n: legal })}</span>` : ""}
        </div>
        ${sea ? `<div class="tile-line tile-sea">${escapeHtml(regionName(SE_ASIA.name))} ${this.countsHtml(sea.us, sea.ussr)} ${this.netHtml(SE_ASIA.slot)} ${this.whereHtml(SE_ASIA.slot)}</div>` : ""}
        ${tileEffects ? `<div class="tile-effects">${tileEffects}</div>` : ""}
        <div class="rstrip-bgs">${pillsHtml}</div>
      </div>`;
    }).join("")}</div>`;
  }

  private boardHtml(): string {
    if (!this.scores || !this.shown) return "";
    const counts = regionCounts(this.scores);
    const targets = this.targets();
    const changed = new Set((this.shown.last_turn?.countries || []).map(c => c.id));
    const byRegion = new Map<string, string[]>();
    const globalFlags: string[] = [];
    for (const f of activeEffectFlags(this.shown)) {
      if (!effectText(f, this.shown)) continue;
      const regs = effectRegions(f, this.shown);
      if (regs.length) {
        for (const reg of regs) {
          const list = byRegion.get(reg) ?? [];
          list.push(f);
          byRegion.set(reg, list);
        }
      } else {
        globalFlags.push(f);
      }
    }
    const seaRemoved = isSeaScoringRemoved(this.shown);
    const regionsBlock = getPlayPref("bgStrips")
      ? this.bgStripsHtml(counts, targets, changed, byRegion, seaRemoved)
      : `<div class="tiles">${REGIONS.map(r => {
          const c = counts.get(r.slot)!;
          const ids = MAP_METADATA.countries.filter(x => x.region === r.name).map(x => x.id);
          const legal = ids.filter(id => targets.has(id)).length;
          const moved = ids.some(id => changed.has(id));
          const sea = r.slot === 1 && !seaRemoved ? counts.get(SE_ASIA.slot) : undefined;
          const tileEffects = (byRegion.get(r.name) || []).map(f => this.effectChipHtml(f, true)).join("");
          return `<div class="tile ${legal ? "tile-legal" : ""}" data-region="${escapeHtml(r.name)}" role="button" tabindex="0">
            <div class="tile-head"><span class="tile-name">${escapeHtml(regionName(r.name))}</span>
              ${moved ? `<span class="tile-moved" title="${t("app:play.movedTitle")}">●</span>` : ""}
              ${legal ? `<span class="tile-legal-n">${t("app:play.targets", { n: legal })}</span>` : ""}</div>
            <div class="tile-counts">${this.countsHtml(c.us, c.ussr)}</div>
            <div class="tile-line">${this.standingHtml(r.slot)} <span class="tile-net">${this.netHtml(r.slot)}</span></div>
            ${sea ? `<div class="tile-line tile-sea">${escapeHtml(regionName(SE_ASIA.name))} ${this.countsHtml(sea.us, sea.ussr)} ${this.netHtml(SE_ASIA.slot)} ${this.whereHtml(SE_ASIA.slot)}</div>` : ""}
            <div class="tile-line">${t("app:play.scoringCard")} ${this.whereHtml(r.slot)}</div>
            ${tileEffects ? `<div class="tile-effects">${tileEffects}</div>` : ""}
          </div>`;
        }).join("")}</div>`;
    const effects = globalFlags.map(f => this.effectChipHtml(f)).join("");
    return `${this.replayExternal ? "" : this.notesCardHtml()}
      ${this.pinsStripHtml()}
      ${this.alarmsStripHtml()}
      ${this.whatHappenedHtml()}
      ${this.radarCardHtml()}
      ${this.spaceHtml()}
      ${regionsBlock}
      ${effects ? `<div class="effects"><div class="play-label">${t("app:play.effects")}</div>${effects}</div>` : ""}
      <p class="play-legend play-dim">${t("app:play.legend")}</p>`;
  }

  /**
   * The Space Race in one block: both sides' boxes, then the privileges in force -- only ever one
   * side's (holding one means being ahead at its box, so the other side is behind every box it
   * could hold), in that side's colour -- and each side's next attempt.
   */
  private spaceHtml(): string {
    const s = this.shown!;
    const boxes = spaceRaceBoxes();
    if (!boxes.length) return "";
    const held = spaceAbilities(s.space, boxes);
    const pos = (side: Seat) => `<span class="${sideCls(side)}">${sideName(side)} <b>${s.space[side]}</b></span>`;
    const next = (side: Seat) => {
      const n = boxes[s.space[side] + 1];
      const tried = s.space_turns_used?.[side] ?? 0;
      return `<span class="${sideCls(side)}">${sideName(side)}</span> ${n ? t("tracks:next.text", { ops: n.minOps, roll: n.maxRoll }) : t("tracks:next.done")}${tried ? ` (${t("app:play.spaceTried", { n: tried })})` : ""}`;
    };
    const holder = held[0]?.side;
    return `<div class="space ${holder ? `space-${sideCls(holder)}` : ""}" data-space role="button">
      <div class="space-head"><span class="play-label">${t("app:play.spaceRace")}</span> ${pos("US")} · ${pos("USSR")}</div>
      ${held.map(h => `<span class="space-ability ${sideCls(h.side)}" title="${escapeHtml(h.box.ability)}">${escapeHtml(h.box.abilityShort)}</span>`).join("")}
      <div class="space-next play-dim">${next("US")} · ${next("USSR")}</div>
    </div>`;
  }

  /**
   * The whole Space Race track, in the sheet: each box from the first up -- what reaching it takes
   * (a card of N+ Ops, a roll of 1-M), the VP for reaching it first and second, and its privilege,
   * in its holder's colour while in force -- with each side's marker on its box and the boxes both
   * have passed dimmed; and each side's attempts this turn.
   */
  private showSpace() {
    const s = this.shown;
    const boxes = spaceRaceBoxes();
    if (!s || !boxes.length) return;
    const at = { US: s.space.US, USSR: s.space.USSR };
    const marker = (side: Seat) => `<span class="sp-marker ${sideCls(side)}">${escapeHtml(sideName(side))}</span>`;
    const rows = boxes.map(b => {
      const here = (["US", "USSR"] as Seat[]).filter(side => at[side] === b.box).map(marker).join("");
      const passed = b.box < Math.min(at.US, at.USSR);
      let ability = "";
      if (b.privilege) {
        const us = at.US >= b.box, ussr = at.USSR >= b.box;
        const holder: Seat | "" = us && !ussr ? "US" : ussr && !us ? "USSR" : "";
        const state = holder ? ` <span class="play-dim">· ${t("app:play.spaceHeld", { side: escapeHtml(sideName(holder)) })}</span>`
          : us && ussr ? ` <span class="play-dim">· ${t("app:play.spaceCancelled")}</span>` : "";
        ability = `<div class="sp-ability ${holder ? sideCls(holder) : ""}">★ ${escapeHtml(b.ability)}${state}</div>`;
      }
      const needs = b.box === 0 ? t("app:play.spaceStart")
        : t("app:play.spaceNeeds", { ops: b.minOps, roll: b.maxRoll });
      const vp = b.vpFirst || b.vpSecond ? `<span class="sp-vp">${t("app:play.spaceVp", { first: b.vpFirst, second: b.vpSecond })}</span>` : "";
      return `<div class="sp-box ${passed ? "sp-passed" : ""}">
        <div class="sp-line"><span class="sp-n">${b.box}</span><span class="sp-needs">${needs}</span>${vp}<span class="sp-here">${here}</span></div>
        ${ability}
      </div>`;
    }).reverse().join("");
    const tried = (side: Seat) => `<span class="${sideCls(side)}">${escapeHtml(sideName(side))} ${s.space_turns_used?.[side] ?? 0}</span>`;
    this.sheet(`<div class="space-sheet">
      <h2>${t("app:play.spaceRace")}</h2>
      <p class="play-dim">${t("app:play.spaceAttempts")} ${tried("US")} · ${tried("USSR")}</p>
      <div class="sp-track">${rows}</div>
      <p class="play-dim play-legend">${t("app:play.spaceLegend")}</p>
    </div>`);
  }

  /** An effect in force, in the sheet: what it does, how long it lasts and the card it comes from (a
   *  tap opens it), in the colour of the side the effect table gives it. */
  private showEffect(flag: string) {
    const info = EFFECT_INFO_MAP[flag], text = effectText(flag, this.shown);
    if (!info || !text) return;
    const lasts = { PERMANENT: t("cards:effect.permanent"), TURN: t("cards:effect.turnOnly"),
      CONDITIONAL: t("cards:effect.conditional"), SPACE_PERK: t("cards:effect.spacePerk") }[info.duration];
    const headingCls = info.side === "US" || info.side === "USSR" ? sideCls(info.side) : info.side === "BOTH" ? "both" : "";
    this.sheet(`<div class="effect-sheet">
      <h2 class="${headingCls}">${escapeHtml(text.name)}</h2>
      <p class="play-dim">${lasts}</p>
      <p class="card-text">${escapeHtml(text.description)}</p>
      ${info.cardId !== undefined ? `<div class="play-label">${t("app:play.effectFrom")}</div><div class="cards">${this.cardHtml(info.cardId)}</div>` : ""}
    </div>`);
  }

  /** A country as a card: name (battlegrounds purple), stability, both Influence boxes. A target's
   *  whole card is its button (a long press opens its details); any other card opens its details. */
  private countryCardHtml(id: number, o: { legal: boolean; verb: string; changed: boolean; byId: ReturnType<typeof countriesById>; ctxTag?: { text: string; tone: string } }): string {
    const meta = COUNTRY.get(id)!;
    const n = o.byId.get(id);
    const us = n?.us_influence ?? 0, ussr = n?.ussr_influence ?? 0;
    const ctl = n?.controlled_by ?? "NONE";
    const name = escapeHtml(countryName(id, SHORT_NAMES[meta.name] ?? meta.name));
    const tag = o.legal ? "button" : "div";
    const bgStar = meta.battleground ? `<span class="bg-star" aria-hidden="true">★</span>` : "";
    const ctxPill = o.ctxTag ? `<span class="ctx-tag ctx-tag-${o.ctxTag.tone}">${escapeHtml(o.ctxTag.text)}</span>` : "";
    return `<${tag} class="ccard ${o.legal ? "ccard-legal" : ""} ctl-${sideCls(ctl) || "none"} ${meta.battleground ? "ccard-bg" : ""}" data-info="${id}"${o.legal ? ` data-target="${id}"` : ""}>
      <div class="ccard-head">${bgStar}<span class="ccard-name">${name}</span>${ctxPill}${o.changed ? `<span class="tile-moved">●</span>` : ""}${o.legal ? `<span class="ccard-act">${o.verb}</span>` : ""}</div>
      <div class="ccard-row"><span class="stab">${meta.stability}</span>
        <span class="inf us ${ctl === "US" ? "ctl" : ""}">${us || ""}</span><span class="inf ussr ${ctl === "USSR" ? "ctl" : ""}">${ussr || ""}</span></div>
    </${tag}>`;
  }

  /**
   * A country's details, in the sheet: where it is, its Influence and what each side needs to control
   * it (control: at least the other side's Influence plus the stability), the superpower beside it, and
   * its neighbours as cards -- a tap on one opens its own.
   */
  private showCountry(id: number) {
    const s = this.shown;
    const meta = COUNTRY.get(id);
    if (!s || !meta) return;
    const byId = countriesById(s);
    const n = byId.get(id);
    const us = n?.us_influence ?? 0, ussr = n?.ussr_influence ?? 0;
    const need = (mine: number, theirs: number) => Math.max(0, theirs + meta.stability - mine);
    const ctl = n?.controlled_by ?? "NONE";
    const where = [regionName(meta.region), ...(meta.subregions || []).map(r => regionName(r))].join(" · ");
    const ids = new Map(MAP_METADATA.countries.map(c => [c.name, c.id]));
    const neighbours = meta.neighbours.map(nm => ids.get(nm)).filter((x): x is number => x !== undefined);
    const changed = new Set((s.last_turn?.countries || []).map(c => c.id));
    const superpower = meta.superpower_adjacent === "USA" ? "US" : meta.superpower_adjacent === "USSR" ? "USSR" : "";
    const pinBtn = getPlayPref("pins")
      ? `<button type="button" class="btn btn-secondary country-pin-btn${this.isPinned(id) ? " on" : ""}" data-pin-toggle="${id}">${escapeHtml(this.isPinned(id) ? t("app:play.pinWatching") : t("app:play.pinWatch"))}</button>`
      : "";
    const opts = this.radarOpts();
    const hit = opts && opts.lens.lens !== "board" ? opts.lens.hits.get(id) : undefined;
    const lensHtml = hit?.reasons.length
      ? `<div class="country-lens-notes">${hit.reasons.map(r => {
          if (r.cardId && CARD.has(r.cardId)) {
            const c = CARD.get(r.cardId)!;
            const span = cardSpan(r.cardId, cardName(r.cardId, c.name));
            const rest = r.text.includes(": ") ? escapeHtml(r.text.slice(r.text.indexOf(": ") + 2)) : escapeHtml(r.text);
            return `<div>${span}: ${rest}</div>`;
          }
          return `<div>${escapeHtml(r.text)}</div>`;
        }).join("")}</div>`
      : "";
    const showJumpRegion = !this.region || meta.region !== this.region;
    this.sheet(`<div class="country-sheet">
      <h2>${meta.battleground ? `<span class="bg">★</span> ` : ""}${escapeHtml(countryName(id, meta.name))}</h2>
      <p class="play-dim">${escapeHtml(where)} · ${t("app:play.stability", { n: meta.stability })}${meta.battleground ? ` · ${t("app:play.battleground")}` : ""}</p>
      <div class="country-inf"><span class="inf us ${ctl === "US" ? "ctl" : ""}">${us}</span><span class="inf ussr ${ctl === "USSR" ? "ctl" : ""}">${ussr}</span>
        <span>${ctl === "NONE" ? t("app:play.uncontrolled") : t("app:play.controlledBy", { side: `<span class="${sideCls(ctl)}">${sideName(ctl)}</span>` })}</span></div>
      <p>${t("app:play.toControl")} <span class="us">${sideName("US")} +${need(us, ussr)}</span> · <span class="ussr">${sideName("USSR")} +${need(ussr, us)}</span></p>
      ${superpower ? `<p>${t("app:play.besideSuperpower", { side: `<span class="${sideCls(superpower)}">${sideName(superpower)}</span>` })}</p>` : ""}
      ${lensHtml}
      ${pinBtn}
      <div class="play-label">${t("app:play.neighbours", { n: neighbours.length })}</div>
      <div class="ccards">${neighbours.map(nid => this.countryCardHtml(nid, { legal: false, verb: "", changed: changed.has(nid), byId })).join("")}</div>
      ${showJumpRegion ? `<button type="button" class="btn btn-secondary country-go-region" data-region="${escapeHtml(meta.region)}">${escapeHtml(t("app:play.openRegion", { region: regionName(meta.region) }))}</button>` : ""}
    </div>`);
  }

  private regionHtml(region: string): string {
    const s = this.shown!;
    const slot = REGIONS.find(r => r.name === region)?.slot ?? 0;
    const counts = this.scores ? regionCounts(this.scores) : null;
    const c = counts?.get(slot);
    const targets = this.targets();
    const L = this.engine.layout;
    const mode = s.decision_context.op_mode;
    const verb = cmcPayoffDecision(s) ? t("app:play.cmcCancelShort")
      : s.decision_context.resolving_card === NORAD_CARD_ID ? t("app:play.noradAddShort")
      : mode === L.op_modes.COUP ? t("app:play.coup")
      : mode === L.op_modes.REALIGN ? t("app:play.realign")
      : s.decision_context.resolving_card ? t("app:play.choose") : "+1";
    const changed = new Map((s.last_turn?.countries || []).map(x => [x.id, x]));
    const byId = countriesById(s);
    const controls = `<span class="region-controls">
      <span class="view-toggle" role="group">
        <button class="${this.regionView === "grid" ? "on" : ""}" data-region-view="grid">${t("app:play.viewGrid")}</button>
        <button class="${this.regionView === "map" ? "on" : ""}" data-region-view="map">${t("app:play.viewMap")}</button>
      </span>
    </span>`;
    const regEffects = activeEffectFlags(s)
      .filter(f => effectRegions(f, s).includes(region))
      .map(f => this.effectChipHtml(f, true))
      .join("");
    const head = `<div class="region-head">
        <button class="btn btn-secondary" data-back>←</button>
        <span class="region-name">${escapeHtml(regionName(region))}</span>
        ${c ? `<span class="tile-counts">${this.countsHtml(c.us, c.ussr)}</span>` : ""}
        <span class="tile-net">${this.netHtml(slot)}</span>
      </div>
      <div class="tile-line">${this.valuesHtml(slot)}</div>
      <div class="tile-line region-bar"><span>${this.standingHtml(slot)} · ${t("app:play.scoringCard")} ${this.whereHtml(slot)}</span>${controls}</div>
      ${regEffects ? `<div class="region-effects">${regEffects}</div>` : ""}`;
    const seaRemoved = isSeaScoringRemoved(s);
    if (this.regionView === "map") {
      const sea = region === "Asia" && !seaRemoved ? counts?.get(SE_ASIA.slot) : undefined;
      const seaLine = sea ? `<div class="tile-line"><span class="sea-key"></span>${escapeHtml(regionName(SE_ASIA.name))} ${this.countsHtml(sea.us, sea.ussr)} ${this.netHtml(SE_ASIA.slot)} ${this.whereHtml(SE_ASIA.slot)} · ${this.valuesHtml(SE_ASIA.slot)}</div>` : "";
      return head + seaLine + this.regionMapHtml(region, targets, verb, new Set(changed.keys()), byId);
    }
    const ctxTags = getPlayPref("alarms") ? countryContextTags(s, this.viewSide) : new Map();
    const groups = regionCountries(region).map(g => {
      const cards = g.ids.map(id => this.countryCardHtml(id, { legal: targets.has(id), verb, changed: changed.has(id), byId, ctxTag: ctxTags.get(id) })).join("");
      const sea = g.group && !seaRemoved ? counts?.get(SE_ASIA.slot) : undefined;
      return `${g.group ? `<div class="play-label">${escapeHtml(regionName(g.group))}${sea ? ` ${this.countsHtml(sea.us, sea.ussr)} <span class="play-dim">${this.valuesHtml(SE_ASIA.slot)}</span>` : ""}</div>` : ""}<div class="ccards">${cards}</div>`;
    }).join("");
    return head + groups;
  }

  /** The region as a map (region_map.ts): tiny cards where the map puts them, neighbours joined by
   *  lines, and neighbouring countries in adjacent regions shown as ghost cards with their current
   *  Influence. Taps work as on the grid's cards; tapping a ghost opens its details sheet. */
  private regionMapHtml(region: string, targets: Set<number>, verb: string, changed: Set<number>, byId: ReturnType<typeof countriesById>): string {
    const m = regionMap(region);
    const at = new Map(m.spots.map(p => [p.id, p]));
    // Southeast Asia, tinted: each of its cards' boxes, widened, drawn as one shape.
    const seaIds = new Set(MAP_METADATA.countries.filter(c => (c.subregions || []).includes(SE_ASIA.name)).map(c => c.id));
    const pad = 7;
    const tint = m.spots.filter(p => seaIds.has(p.id))
      .map(p => `<rect x="${p.x - pad}" y="${p.y - pad}" width="${p.w + 2 * pad}" height="${p.h + 2 * pad}" rx="10"/>`).join("");
    const svgH = m.height + 4;
    const spSegments = m.superpowers.flatMap(sp => sp.ids.map(id => {
      const q = at.get(id)!;
      return { side: sp.side, x1: sp.x + SP_W / 2, y1: sp.y + SP_H / 2, x2: q.x + q.w / 2, y2: q.y + q.h / 2 };
    }));
    const lines = m.linkPaths.map(d => `<path class="link" d="${d}"/>`).join("")
      + m.ghostLinkPaths.map(d => `<path class="ghost-link" d="${d}"/>`).join("")
      + spSegments.map(s => `<line class="sp-link sp-${sideCls(s.side)}" x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}"/>`).join("");
    const divideMask = m.divide
      ? `<defs><mask id="rmap-europe-divide-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="${MAP_W}" height="${svgH}"><rect x="0" y="0" width="${MAP_W}" height="${svgH}" fill="white"/>`
        + m.linkPaths.map(d => `<path d="${d}" fill="none" stroke="black" stroke-width="3.6" stroke-linecap="round"/>`).join("")
        + m.ghostLinkPaths.map(d => `<path d="${d}" fill="none" stroke="black" stroke-width="3.6" stroke-linecap="round"/>`).join("")
        + spSegments.map(s => `<line x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}" stroke="black" stroke-width="4.2" stroke-linecap="round"/>`).join("")
        + `</mask></defs>`
      : "";
    const powers = m.superpowers.map(sp =>
      `<span class="sp-node sp-${sideCls(sp.side)}" style="left:${sp.x}px;top:${sp.y}px">${escapeHtml(sideName(sp.side))}</span>`).join("");
    const ctxTags = this.shown && getPlayPref("alarms") ? countryContextTags(this.shown, this.viewSide) : new Map();
    const cards = m.spots.map(p => {
      const meta = COUNTRY.get(p.id)!;
      const n = byId.get(p.id);
      const us = n?.us_influence ?? 0, ussr = n?.ussr_influence ?? 0;
      const ctl = n?.controlled_by ?? "NONE";
      const legal = targets.has(p.id);
      const tag = legal ? "button" : "div";
      const full = escapeHtml(countryName(p.id, meta.name));
      const bgStar = meta.battleground ? `<span class="mc-bg-star" aria-hidden="true">★</span>` : "";
      const ctx = ctxTags.get(p.id);
      const ctxBadge = ctx ? `<span class="mc-ctx-tag ctx-tag-${ctx.tone}">${escapeHtml(ctx.text)}</span>` : "";
      return `<${tag} class="mcard ${legal ? "mcard-legal" : ""} ${meta.battleground ? "mcard-bg" : ""}${ctx ? ` mcard-ctx-${ctx.tone}` : ""}" style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px" title="${legal ? `${escapeHtml(verb)}: ` : ""}${full}" data-info="${p.id}"${legal ? ` data-target="${p.id}"` : ""}>
        ${ctxBadge}
        <span class="mc-head">${bgStar}<span class="mc-name">${escapeHtml(ABBR[meta.name] ?? meta.name)}</span>${changed.has(p.id) ? `<span class="mc-moved">●</span>` : ""}<span class="mc-stab">${meta.stability}</span></span>
        <span class="mc-row"><span class="inf us ${ctl === "US" ? "ctl" : ""}">${us || ""}</span><span class="inf ussr ${ctl === "USSR" ? "ctl" : ""}">${ussr || ""}</span></span>
      </${tag}>`;
    }).join("");
    const ghosts = m.ghosts.map(g => {
      const meta = COUNTRY.get(g.id)!;
      const n = byId.get(g.id);
      const us = n?.us_influence ?? 0, ussr = n?.ussr_influence ?? 0;
      const ctl = n?.controlled_by ?? "NONE";
      const full = escapeHtml(countryName(g.id, meta.name));
      const reg = escapeHtml(regionName(meta.region));
      const star = meta.battleground ? `<span class="mc-ghost-star" aria-hidden="true">★</span>` : "";
      return `<div class="mcard mcard-ghost${meta.battleground ? " mcard-ghost-bg" : ""}" style="left:${g.x}px;top:${g.y}px;width:${g.w}px;height:${g.h}px" title="${full} (${reg})" data-info="${g.id}" data-ghost="${g.id}">
        <span class="mc-head">${star}<span class="mc-name">${escapeHtml(ABBR[meta.name] ?? meta.name)}</span>${changed.has(g.id) ? `<span class="mc-moved">●</span>` : ""}<span class="mc-stab">${meta.stability}</span></span>
        <span class="mc-row"><span class="inf us ${ctl === "US" ? "ctl" : ""}">${us || ""}</span><span class="inf ussr ${ctl === "USSR" ? "ctl" : ""}">${ussr || ""}</span></span>
      </div>`;
    }).join("");
    const dividePaths = m.divide
      ? `<g class="europe-divide" mask="url(#rmap-europe-divide-mask)"><path class="europe-divide-halo" d="${m.divide.path}"/><path class="europe-divide-line" d="${m.divide.path}"/></g>`
      : "";
    const divideLabels = m.divide
      ? `<g class="europe-divide-labels"><text class="europe-divide-label" x="${m.divide.westLabel[0]}" y="${m.divide.westLabel[1]}" text-anchor="end">${escapeHtml(regionName("Western Europe"))}</text><text class="europe-divide-label" x="${m.divide.eastLabel[0]}" y="${m.divide.eastLabel[1]}" text-anchor="start">${escapeHtml(regionName("Eastern Europe"))}</text></g>`
      : "";
    return `<div class="rmap" style="width:${MAP_W}px;height:${svgH}px">
      <svg class="rmap-links" width="${MAP_W}" height="${svgH}">${divideMask}${tint ? `<g class="sea-tint">${tint}</g>` : ""}${dividePaths}<g class="rmap-edge-lines">${lines}</g>${divideLabels}</svg>${powers}${cards}${ghosts}</div>`;
  }

  // ---- hand -----------------------------------------------------------------------------------

  private cardHtml(id: number, opts: { playable?: boolean } = {}): string {
    const c = CARD.get(id);
    if (!c) return "";
    const scoring = c.name.endsWith("Scoring");
    const star = c.one_time
      ? `<span class="card-star" title="${escapeHtml(t("cards:removeAfterEvent"))}">*</span>`
      : "";
    return `<button class="card card-${c.side} ${opts.playable ? "card-playable" : ""}" data-card="${id}">
      <span class="card-ops">${scoring ? "S" : c.ops}</span>
      <span class="card-name">${escapeHtml(cardName(id, c.name))}${star}</span>
    </button>`;
  }

  private handHtml(): string {
    const s = this.shown!;
    const me = this.viewSide;
    const them = otherSeat(me);
    const mine = (s.hands?.[me] || []).slice().sort((a, b) => (CARD.get(b)?.ops ?? 0) - (CARD.get(a)?.ops ?? 0));
    const theirs = s.hands?.[them] || [];
    const hidden = s.hidden_cards?.[them] ?? 0;
    const pile = (ids: number[]) => ids.map(id => this.cardHtml(id)).join("") || `<span class="play-dim">–</span>`;
    return `<div class="play-label">${t("app:play.yourHand", { side: sideName(me) })}</div>
      <div class="cards">${pile(mine)}</div>
      <div class="play-label">${t("app:play.theirHand", { side: sideName(them), n: theirs.length + hidden })}</div>
      ${theirs.length ? `<div class="cards">${pile(theirs)}</div>` : ""}
      <p class="play-dim">${t("app:play.deck", { n: s.draw_deck_count })}</p>
      <details class="pile"><summary>${t("app:play.discards", { n: (s.discard_pile || []).length })}</summary><div class="cards">${pile(s.discard_pile || [])}</div></details>
      <details class="pile"><summary>${t("app:play.removed", { n: (s.removed_pile || []).length })}</summary><div class="cards">${pile(s.removed_pile || [])}</div></details>`;
  }

  private showCard(id: number) {
    const c = CARD.get(id);
    const s = this.shown;
    if (!c || !s) return;
    const L = this.engine.layout;
    const playable = this.canMove() && s.decision_context.decision_type === L.decision_types.SELECT_CARD &&
      (s.legal_actions.valid_ids || []).includes(id);
    const star = c.one_time
      ? `<span class="card-star" title="${escapeHtml(t("cards:removeAfterEvent"))}">*</span>`
      : "";
    const metaParts = [
      ...(c.side === "neutral" ? [] : [sideName(c.side.toUpperCase())]),
      ...(c.one_time ? [t("cards:removeAfterEvent")] : []),
    ];
    const decider = s.decision_context.decision_player;
    const trap = playable ? activeTrap(s, decider) : null;
    const trapDiscard = playable && !!trap && isTrapDiscardChoice(s, decider, id);
    const trapLabel = trap === "quagmire" ? t("hud:trap.quagmireName") : t("hud:trap.bearTrapName");
    const warns: string[] = [];
    if (playable && wouldLoseToHeldScoring(s, decider, id)) {
      warns.push(`<div class="card-sheet-warn card-sheet-warn-danger">${t("app:play.heldScoringCardNote")}</div>`);
    } else if (trapDiscard) {
      warns.push(`<div class="card-sheet-warn">${t("app:play.trapCardNote", { trap: escapeHtml(trapLabel) })}</div>`);
    } else if (playable && defconSuicidePlayCard(s, decider, id)) {
      const su = defconSuicidePlayCard(s, decider, id)!;
      warns.push(`<div class="card-sheet-warn card-sheet-warn-danger">${t("hud:warn.defconSuicideCardNote", { defcon: s.defcon, reason: escapeHtml(su.reason) })}</div>`);
    } else if (playable && flowerPowerApplies(s, decider, id)) {
      warns.push(`<div class="card-sheet-warn">${t("app:play.flowerPowerCardNote")}</div>`);
    } else if (playable && id === NORTH_SEA_OIL_ID) {
      const nso = northSeaOilDownCardWarn(s, decider);
      if (nso) {
        warns.push(`<div class="card-sheet-warn">${t(nso === "needsChina" ? "hud:warn.northSeaOilChinaMode" : "hud:warn.northSeaOilNoCardMode")}</div>`);
      }
    }
    const playBtnText = trapDiscard
      ? t("app:play.discardForTrap", { card: escapeHtml(cardName(id, c.name)) })
      : t("app:play.playCard", { card: escapeHtml(cardName(id, c.name)) });
    this.sheet(`<div class="card-sheet card-${c.side}">
      <div class="card-sheet-head"><span class="card-ops">${c.ops}</span>
        <span class="card-sheet-name">${escapeHtml(cardName(id, c.name))}${star}</span>
        <span class="play-dim">${escapeHtml(metaParts.join(" · "))}</span></div>
      <p class="card-text">${escapeHtml(cardDescription(id, c.description))}</p>
      ${warns.join("")}
      ${playable ? `<button class="btn btn-primary btn-big" data-play="${id}">${playBtnText}</button>` : ""}
    </div>`);
    document.querySelector<HTMLButtonElement>("[data-play]")?.addEventListener("click", () => {
      this.closeSheet();
      this.act({ decision_type: L.decision_types.SELECT_CARD, primary_id: id, secondary_id: 0, flags: 0 });
    });
  }

  // ---- history --------------------------------------------------------------------------------

  private entries(): HistoryEntry[] {
    const tl = this.activeTimeline();
    if (!this.shown || !tl) return [];
    return history(this.engine, tl.start, tl.steps, this.shown.action_logs || []);
  }

  private upshotHtml(u: Upshot): string {
    const parts: string[] = [];
    for (const r of u.regions) {
      parts.push(`<span class="up-region">${escapeHtml(regionName(r.name))} ${this.countsHtml(r.before.us, r.before.ussr)} → ${this.countsHtml(r.after.us, r.after.ussr)}</span>`);
    }
    const inf = u.countries.flatMap(c => {
      const name = escapeHtml(countryName(c.id, c.name));
      const out: string[] = [];
      if (c.us) out.push(`<span class="us">${name} ${c.us > 0 ? "+" : "−"}${Math.abs(c.us)}</span>`);
      if (c.ussr) out.push(`<span class="ussr">${name} ${c.ussr > 0 ? "+" : "−"}${Math.abs(c.ussr)}</span>`);
      return out;
    });
    if (inf.length) parts.push(`<span class="up-inf">${inf.join(" ")}</span>`);
    if (u.vp) parts.push(`<span class="${u.vp > 0 ? "us" : "ussr"}">VP +${Math.abs(u.vp)} ${sideName(u.vp > 0 ? "US" : "USSR")}</span>`);
    if (u.defcon) parts.push(`<span class="up-defcon">DEFCON ${u.defcon[0]}→${u.defcon[1]}</span>`);
    return parts.length ? `<div class="upshot">${parts.join(" · ")}</div>` : "";
  }

  private partHtml(p: HistoryPart, open: boolean, pending: boolean): string {
    const sCls = sideCls(p.player);
    const isNorad = p.resolving === NORAD_CARD_ID;
    const noradTag = isNorad ? `<span class="norad-trigger-tag">${t("app:play.noradTriggerTag")}</span>` : "";
    const head = sCls || p.label || pending
      ? `<div class="entry-part-head">
          ${sCls ? `<span class="entry-side ${sCls}">${sideName(p.player)}</span>` : ""}
          ${p.label ? `<span class="entry-part-label">${messageHtml(p.label)}</span>` : ""}
          ${noradTag}
          ${pending ? `<span class="chip">${t("app:play.notSent")}</span>` : ""}</div>`
      : "";
    const extra = open ? ""
      : p.facts.length ? this.factsListHtml(p.facts)
      : isEmptyUpshot(p.upshot) && p.notes.length
        ? `<div class="facts entry-part-notes">${p.notes.map(l => `<div>${lineHtml(l)}</div>`).join("")}</div>`
      : "";
    return `<div class="entry-part ${sCls ? `entry-part-${sCls}` : "entry-part-system"}${isNorad ? " entry-part-norad" : ""} ${pending ? "entry-part-pending" : ""}" data-part-player="${escapeHtml(p.player)}"${p.resolving ? ` data-part-resolving="${p.resolving}"` : ""}>
      ${head}
      ${this.upshotHtml(p.upshot)}
      ${this.ridersHtml(p.riders)}
      ${extra}
    </div>`;
  }

  private entryHtml(h: HistoryEntry, i: number, open: boolean): string {
    const e = h.entry;
    const when = e.phase === "SETUP" ? t("app:play.setup") : e.phase === "HEADLINE" ? `T${e.turn} ${t("app:play.headline")}`
      : e.phase === "TURN_END" ? `T${e.turn}` : `T${e.turn} AR${e.ar}`;
    const isStepPending = (step: number) => !!this.online && Math.min(step, this.session.steps.length) > this.committed;
    const showParts = !!h.sliced || h.parts.length > 1
      || (h.parts.length === 1 && (h.parts[0].player !== e.player || h.parts[0].resolving === NORAD_CARD_ID));
    const entryPending = showParts
      ? h.parts.length > 0 && h.parts.every(p => isStepPending(p.lastStep))
      : isStepPending(h.step);
    const body = showParts
      ? `<div class="entry-parts">${h.parts.map(p => this.partHtml(p, open, !entryPending && isStepPending(p.lastStep))).join("")}</div>`
        + (open ? `<div class="entry-lines">${e.lines.map(l => `<div>${lineHtml(l)}</div>`).join("")}</div>`
          : this.factsListHtml(h.extraFacts))
      : `${this.upshotHtml(h.upshot)}
         ${this.ridersHtml(h.parts.flatMap(p => p.riders || []))}
         ${open ? `<div class="entry-lines">${e.lines.map(l => `<div>${lineHtml(l)}</div>`).join("")}</div>` : this.factsHtml(e)}`;
    const viewHere = open && this.tab === "history" && h.step > 0
      ? `<div class="entry-actions"><button type="button" class="btn btn-secondary btn-view-here" data-replay-goto="${h.step}">${escapeHtml(t("app:play.replayViewHere"))}</button></div>`
      : "";
    return `<div class="entry ${sideCls(e.player) ? `entry-${sideCls(e.player)}` : "entry-system"} ${entryPending ? "entry-pending" : ""}" data-entry="${i}">
      <div class="entry-head"><span class="entry-when">${when}</span>
        ${sideCls(e.player) ? `<span class="entry-side ${sideCls(e.player)}">${sideName(e.player)}</span>` : ""}
        <span class="entry-title">${messageHtml(e.title)}</span>
        ${entryPending ? `<span class="chip">${t("app:play.notSent")}</span>` : ""}</div>
      ${body}${viewHere}
    </div>`;
  }

  private factsListHtml(lines: LogLine[]): string {
    return lines.length ? `<div class="facts">${lines.map(l => `<div>${this.factHtml(l)}</div>`).join("")}</div>` : "";
  }

  /** A play's dice, random discards and cards moved, under its upshot (`notableLines`). */
  private factsHtml(e: HistoryEntry["entry"]): string {
    return this.factsListHtml(notableLines(e));
  }

  /** A line of `notableLines`: a die in short, anything else as the log words it. */
  private factHtml(l: LogLine): string {
    return (l.mark === "🎲" && this.rollHtml(l)) || lineHtml(l);
  }

  /**
   * A die line in short, each side in its colour: "🎲 Coup Iran: USSR 4+3 = 7 vs 4 → success, +3".
   * Read from the log line's parameters (game/describe.ts describeRoll); "" for one it does not know.
   */
  private rollHtml(l: LogLine): string {
    const m = l.msg;
    const p = (k: string) => param(m, k);
    const n = (k: string) => Number(p(k) ?? 0);
    const side = (s: string) => `<span class="${sideCls(s)}">${escapeHtml(sideName(s))}</span>`;
    const sideOf = (k: string) => side(strParam(m, k));
    const dice = (roll: number, mod: number, total: number) =>
      `<b>${roll}</b>${mod ? `${mod > 0 ? "+" : "−"}${Math.abs(mod)} = ${total}` : ""}`;
    const country = () => {
      const c = p("country");
      return isCountryArg(c) ? escapeHtml(countryName(c.country, c.name)) : escapeHtml(String(c ?? ""));
    };
    const card = () => {
      const c = p("card");
      return isCardArg(c) ? cardSpan(c.card, cardName(c.card, c.name)) : escapeHtml(String(c ?? ""));
    };
    const result = p("result");
    const rk = typeof result === "object" && result !== null && "key" in result ? result : null;
    const rn = (k: string) => (rk ? Number(param(rk, k) ?? 0) : 0);
    const won = (s: string) => `<span class="${sideCls(s)}">${t("app:play.roll.wins", { side: escapeHtml(sideName(s)) })}</span>`;
    const ok = (good: boolean, text: string) => `<span class="${good ? "roll-ok" : "roll-no"}">${text}</span>`;
    let words = "";
    switch (m.key) {
      case "log:roll.coup":
      case "log:roll.coupWithCard": {
        const res = rk?.key === "log:roll.coupSucceeded" ? ok(true, t("app:play.roll.coupNet", { net: rn("net") })) : ok(false, t("app:play.roll.failed"));
        words = t("app:play.roll.coup", { country: country(), side: sideOf("roller"), dice: dice(n("roll"), n("mod"), n("total")), defense: n("defense"), result: res });
        break;
      }
      case "log:roll.realign": {
        const res = rk?.key === "log:roll.realignUs" ? `${won("US")}, ${t("app:play.roll.removes", { n: rn("net"), side: escapeHtml(sideName("USSR")) })}`
          : rk?.key === "log:roll.realignUssr" ? `${won("USSR")}, ${t("app:play.roll.removes", { n: rn("net"), side: escapeHtml(sideName("US")) })}`
          : t("app:play.roll.tie");
        words = t("app:play.roll.realign", { country: country(),
          us: `${side("US")} ${dice(n("usRoll"), n("usMod"), n("usTotal"))}`, ussr: `${side("USSR")} ${dice(n("ussrRoll"), n("ussrMod"), n("ussrTotal"))}`, result: res });
        break;
      }
      case "log:roll.space": {
        const res = rk?.key === "log:roll.spaceSucceeded" ? ok(true, t("app:play.roll.success")) : ok(false, t("app:play.roll.needed", { n: `≤${rn("threshold")}` }));
        words = t("app:play.roll.space", { box: n("box"), side: sideOf("roller"), roll: `<b>${n("roll")}</b>`, result: res });
        break;
      }
      case "log:roll.war":
      case "log:roll.warTargeting": {
        const res = rk?.key === "log:roll.warSucceeded" ? ok(true, t("app:play.roll.success")) : ok(false, t("app:play.roll.needed", { n: `≥${rn("threshold")}` }));
        words = t("app:play.roll.war", { card: card(), target: m.key === "log:roll.warTargeting" ? ` → ${country()}` : "", side: sideOf("roller"),
          dice: dice(n("roll"), n("mod"), n("total")), result: res });
        break;
      }
      case "log:roll.olympics": {
        const res = rk?.key === "log:roll.olympicsSponsor" ? won(strParam(m, "sponsor")) : rk?.key === "log:roll.olympicsOpponent" ? won(strParam(m, "opponent")) : t("app:play.roll.tie");
        words = t("app:play.roll.olympics", { sponsor: `${sideOf("sponsor")} ${dice(n("sponsorRoll"), n("sponsorTotal") - n("sponsorRoll"), n("sponsorTotal"))}`,
          opponent: `${sideOf("opponent")} <b>${n("opponentRoll")}</b>`, result: res });
        break;
      }
      case "log:roll.summit": {
        const res = rk?.key === "log:roll.summitUs" ? won("US") : rk?.key === "log:roll.summitUssr" ? won("USSR") : t("app:play.roll.tie");
        words = t("app:play.roll.summit", { us: `${side("US")} ${dice(n("usRoll"), n("usMod"), n("usTotal"))}`,
          ussr: `${side("USSR")} ${dice(n("ussrRoll"), n("ussrMod"), n("ussrTotal"))}`, result: res });
        break;
      }
      case "log:roll.trap": {
        const res = rk?.key === "log:roll.trapSucceeded" ? ok(true, t("app:play.roll.escaped")) : ok(false, t("app:play.roll.trapped"));
        words = t("app:play.roll.trap", { side: sideOf("roller"), roll: `<b>${n("roll")}</b>`, result: res });
        break;
      }
      default:
        return "";
    }
    return `🎲 ${words}`;
  }

  private historyHtml(): string {
    const list = this.entries();
    const src = this.replaySource();
    const canScrub = !this.replayActive && !!src && src.steps.length > 0;
    const head = `<div class="history-bar"><span class="play-dim play-legend">${t("app:play.historyHint")}</span>${canScrub ? `<button type="button" class="btn btn-secondary btn-scrub-open" data-replay-start>${escapeHtml(t("app:play.replayScrubBtn"))}</button>` : ""}</div>`;
    if (!list.length) return head + `<p class="play-dim">${t("app:play.noHistory")}</p>`;
    return head + list.map((h, i) => this.entryHtml(h, i, this.expanded.has(i))).reverse().join("");
  }

  private get happenedKey(): string {
    return `ts.play.happened.${this.room || "practice"}`;
  }

  /** The latest of the other side's plays whose box was dismissed on this device (its step). */
  private happenedDismissed(): string {
    try { return localStorage.getItem(this.happenedKey) ?? ""; } catch { return this.happenedMemo; }
  }

  private happenedMemo = "";

  /** The other side's plays (or parts of plays) since your last move, on the board, until you move again or dismiss them. */
  private whatHappenedHtml(): string {
    if (this.replayActive) return "";
    const me = this.me;
    if (!me || !this.shown) return "";
    const list = this.entries();
    const since = sinceLastMove(list, this.shown.action_logs || [], me);
    if (!since.length) return "";
    // Dismissed: hidden until the other side plays again.
    const latest = String(since[since.length - 1].step);
    if (this.happenedDismissed() === latest) return "";
    const shown = since.slice(-5);
    return `<div class="happened"><div class="happened-head"><span class="play-label">${t("app:play.whatHappened")}</span>
        <button class="happened-close" data-dismiss-happened="${latest}" aria-label="${escapeHtml(t("app:play.dismiss"))}">✕</button></div>
      ${shown.map(h => this.entryHtml(h, list.findIndex(x => x.entry === h.entry), false)).join("")}
      ${since.length > shown.length ? `<button class="btn btn-secondary" data-tab-go="history">${t("app:play.more", { n: since.length - shown.length })}</button>` : ""}
    </div>`;
  }

  // ---- the decision ---------------------------------------------------------------------------

  /** The last decision drawn, so a new decision resets the drawer's scroll position. */
  private lastDecisionKey = "";

  private renderDecision() {
    const bar = document.getElementById("play-decision")!;
    if (this.replayActive) {
      bar.classList.add("idle");
      return;
    }
    const s = this.shown!;
    const L = this.engine.layout;
    const ph = this.pendingHeadline?.at === this.session.steps.length ? this.pendingHeadline : null;
    if (ph) {
      const badge = document.getElementById("decision-type-badge");
      if (badge) {
        badge.textContent = t("app:play.headline");
        badge.className = `badge badge-${sideCls(this.viewSide)}`;
      }
      document.getElementById("decision-body")!.innerHTML =
        `<div class="decision-prompt" style="font-size: 13px; line-height: 1.4;">${t("app:online.headlineChosen", { card: this.headlineCardHtml(ph.step) })}</div>`;
    } else {
      this.hud.render(s);
    }
    const cards = document.getElementById("play-decision-cards")!;
    const mine = this.canMove();
    const ctx = s.decision_context;
    if (mine && ctx.decision_type === L.decision_types.SELECT_CARD && !ctx.resolving_card && !s.is_terminal) {
      const ids = (s.legal_actions.valid_ids || []).filter(id => id > 0 && CARD.has(id));
      cards.innerHTML = `<div class="cards">${ids.map(id => this.cardHtml(id, { playable: true })).join("")}</div>`;
    } else {
      cards.innerHTML = "";
    }
    const commit = document.getElementById("play-commit")!;
    const pending = this.pending();
    const over = this.over;
    const onlineUndo = this.onlineUndoState();
    const showOnlineUndo = !this.practice && pending === 0 && !over && onlineUndo.target !== null;
    const open = mine && !over;
    const undoOnly = !open && pending === 0 && !over && showOnlineUndo;
    let html = "";
    if (over) {
      html += `<button class="btn btn-secondary" data-show-result>${t("app:play.result")}</button>`;
      html += `<button class="btn btn-secondary" data-replay-start>${t("app:play.replayScrubBtn")}</button>`;
      if (this.online && !this.practice) {
        html += this.reviewsLinksHtml(this.room, this.seat, this.online.reviews, true);
      }
      html += `<button class="btn btn-primary" data-download>${t("app:play.download")}</button>`;
    }
    if (this.practice && this.session.canUndo) {
      html += `<button class="btn btn-secondary" data-undo>${t("app:play.undo")}</button>`;
    } else if (pending > 0) {
      html += `<button class="btn btn-secondary" data-undo>${t("app:play.undo")}</button>`;
      if (!mine || s.is_terminal || this.simHeadline()) html += `<button class="btn btn-primary" data-send>${t("app:play.send")}</button>`;
    } else if (showOnlineUndo && onlineUndo.target) {
      if (undoOnly && this.me) {
        const them = sideName(otherSeat(this.me));
        const hint = onlineUndo.target.kind === "headline"
          ? t("app:play.undoHeadlineHint", { side: them })
          : t("app:play.undoCommittedHint", { side: them });
        html += `<span class="play-undo-hint">${escapeHtml(hint)}</span>`;
      }
      const label = this.online?.undoPending ? t("app:play.undoing") : t("app:play.undo");
      html += `<button class="btn btn-secondary" data-undo${onlineUndo.enabled ? "" : " disabled"}>${label}</button>`;
    }
    commit.innerHTML = html;
    const toggle = document.getElementById("play-collapse")!;
    toggle.hidden = !open;
    toggle.textContent = this.collapsed ? t("app:play.showOptions") : t("app:play.hideOptions");
    bar.classList.toggle("collapsed", open && this.collapsed);
    bar.classList.toggle("mine", open);
    bar.classList.toggle("must-send", pending > 0 && (!mine || s.is_terminal));
    bar.classList.toggle("undo-only", undoOnly);
    // The other side's move with nothing of yours to send or undo: there is nothing to show down here.
    bar.classList.toggle("idle", !open && pending === 0 && !over && !showOnlineUndo);
    bar.dataset.more = t("app:play.moreBelow");
    const decKey = `${s.turn}:${s.action_round}:${s.current_phase}:${ctx.decision_type}:${ctx.resolving_card}:${(s.legal_actions.valid_ids || []).join(",")}:${ph ? 1 : 0}`;
    if (decKey !== this.lastDecisionKey) {
      this.lastDecisionKey = decKey;
      bar.scrollTop = 0;
    }
    this.syncViewportHeight();
    requestAnimationFrame(() => this.markMoreBelow());
  }

  /** Keep `body.play` strictly within the visible window on installed mobile apps where layout
   *  viewports or `100dvh` can run behind the system navigation bar, and reserve Android's 48px
   *  nav-bar clearance when a standalone Android WebAPK draws behind it while reporting 0px for
   *  `safe-area-inset-bottom` and `safe-area-max-inset-bottom`. */
  private syncViewportHeight(probeSafeArea = true) {
    const layoutCandidates = [
      window.innerHeight,
      document.documentElement.clientHeight,
    ].filter(v => v > 0);
    const layoutH = layoutCandidates.length ? Math.min(...layoutCandidates) : 0;
    const vv = window.visualViewport;
    const vvScale = vv && vv.scale > 0 ? vv.scale : 1;
    // `visualViewport.height` is reported in CSS layout pixels divided by `visualViewport.scale`,
    // so pinch-zooming shrinks it inversely with zoom. Scale it back to recover the unzoomed
    // visible height (browser toolbars / soft keyboard) without shrinking `body.play` on zoom.
    let vvH = vv && vv.height > 0 ? vv.height * vvScale : 0;
    if (vvH > 0 && layoutH > 0 && vvScale > 1.01 && layoutH - vvH <= Math.ceil(vvScale) + 2) {
      vvH = layoutH;
    }
    const candidates = [layoutH, vvH].filter(v => v > 0);
    const h = candidates.length ? Math.round(Math.min(...candidates)) : 0;
    let changed = false;
    if (h > 0) {
      const val = `${h}px`;
      if (document.documentElement.style.getPropertyValue("--app-h") !== val) {
        document.documentElement.style.setProperty("--app-h", val);
        changed = true;
      }
    }
    if (probeSafeArea) {
      let fallback = "0px";
      if (matchMedia("(display-mode: standalone)").matches && /Android/i.test(navigator.userAgent)) {
        const inset = Math.max(
          this.measureCssPx("padding-bottom", "env(safe-area-inset-bottom, 0px)"),
          this.measureCssPx("padding-bottom", "env(safe-area-max-inset-bottom, 0px)"),
        );
        if (inset < 1) fallback = "48px";
      }
      if (document.documentElement.style.getPropertyValue("--android-nav-fallback") !== fallback) {
        document.documentElement.style.setProperty("--android-nav-fallback", fallback);
        changed = true;
      }
    }
    if (changed || probeSafeArea) this.markMoreBelow();
  }

  /** The decision bar scrolls and its foot is out of sight: fade it there (play.css), so the last
   *  choice is never just cut off at the edge. */
  private markMoreBelow() {
    const bar = document.getElementById("play-decision")!;
    bar.classList.toggle("more-below", bar.scrollHeight - bar.scrollTop - bar.clientHeight > 4);
  }

  // ---- chrome ---------------------------------------------------------------------------------

  /**
   * Pull down at the top of the middle to reload: the page scrolls only its middle (the tracks and
   * the decision stay put), so the browser's own pull-to-refresh has nothing to pull, and a Home
   * Screen app has none at all.
   */
  private bindPullToRefresh() {
    const main = this.main();
    const hint = document.createElement("div");
    hint.className = "pull-hint";
    main.before(hint);
    let start: number | null = null;
    let pulled = 0;
    const PULL = 80;
    const reset = () => {
      start = null;
      pulled = 0;
      hint.style.height = "0";
      hint.textContent = "";
    };
    const isZoomed = () => (window.visualViewport?.scale ?? 1) > 1.01;
    main.addEventListener("touchstart", e => {
      if (main.scrollTop <= 0 && e.touches.length === 1 && !isZoomed()) {
        start = e.touches[0].clientY;
        pulled = 0;
      } else {
        reset();
      }
    }, { passive: true });
    main.addEventListener("touchmove", e => {
      if (start === null) return;
      if (e.touches.length !== 1 || isZoomed()) {
        reset();
        return;
      }
      pulled = Math.max(0, e.touches[0].clientY - start);
      hint.style.height = `${Math.min(pulled, PULL + 20) / 2}px`;
      hint.textContent = pulled > PULL ? t("app:play.pullRelease") : pulled > 20 ? t("app:play.pullDown") : "";
    }, { passive: true });
    main.addEventListener("touchend", () => {
      if (start !== null && pulled > PULL) {
        hint.textContent = t("app:play.pullReloading");
        location.reload();
        return;
      }
      reset();
    });
    main.addEventListener("touchcancel", reset);
  }

  /** A long press opened a target's details: the click that ends it does not also play it. */
  private pressed = false;

  private bindChrome() {
    this.bindPullToRefresh();
    this.syncViewportHeight();
    requestAnimationFrame(() => this.syncViewportHeight());
    setTimeout(() => this.syncViewportHeight(), 250);
    document.getElementById("play-decision")!.addEventListener("scroll", () => this.markMoreBelow(), { passive: true });
    window.addEventListener("resize", () => this.syncViewportHeight());
    window.addEventListener("load", () => this.syncViewportHeight());
    window.addEventListener("pageshow", () => this.syncViewportHeight());
    window.addEventListener("orientationchange", () => this.syncViewportHeight());
    window.visualViewport?.addEventListener("resize", () => this.syncViewportHeight());
    window.visualViewport?.addEventListener("scroll", () => this.syncViewportHeight(false));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") this.syncViewportHeight(); });
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => this.syncViewportHeight()).observe(document.documentElement);
    }
    document.addEventListener("keydown", e => {
      if (e.key === "Escape") {
        if (this.sheetKind) {
          this.closeSheet();
          return;
        }
        if (this.fullBoard?.open) {
          this.fullBoard.hide();
          return;
        }
      }
      if (e.key !== "Enter" && e.key !== " ") return;
      const el = e.target as HTMLElement | null;
      if (el?.matches("[data-region][role='button'], [data-edit-notes][role='button']")) {
        e.preventDefault();
        el.click();
      }
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    let at = { x: 0, y: 0 };
    const cancel = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    document.addEventListener("pointerdown", e => {
      this.pressed = false;
      const card = (e.target as HTMLElement).closest<HTMLElement>("[data-target][data-info]");
      if (!card) return;
      at = { x: e.clientX, y: e.clientY };
      timer = setTimeout(() => {
        timer = null;
        this.pressed = true;
        this.showCountry(Number(card.dataset.info));
      }, 500);
    });
    document.addEventListener("pointermove", e => {
      if (timer && Math.hypot(e.clientX - at.x, e.clientY - at.y) > 10) cancel();
    });
    document.addEventListener("pointerup", cancel);
    // The click that ends a long press would land on the sheet it opened (closing it) or play the
    // target: it is swallowed before anything sees it.
    document.addEventListener("click", e => {
      if (!this.pressed) return;
      this.pressed = false;
      e.stopPropagation();
      e.preventDefault();
    }, true);
    document.addEventListener("pointercancel", cancel);
    // The long press is ours, not the phone's text-selection or context menu.
    document.addEventListener("contextmenu", e => { if ((e.target as HTMLElement).closest(".ccard")) e.preventDefault(); });
    document.querySelectorAll<HTMLButtonElement>("button.play-tab[data-tab]").forEach(b => b.addEventListener("click", () => {
      this.tab = b.dataset.tab as Tab;
      if (this.tab !== "board") this.region = null;
      if (this.shown) {
        this.renderTabs();
        this.renderMain();
        this.main().scrollTop = 0;
        window.scrollTo(0, 0);
      }
    }));
    document.getElementById("play-sheet-close")!.addEventListener("click", () => this.closeSheet());
    document.getElementById("play-sheet")!.addEventListener("click", e => { if (e.target === e.currentTarget) this.closeSheet(); });
    document.addEventListener("change", e => {
      const el = e.target as HTMLElement;
      if (el instanceof HTMLInputElement && el.matches("[data-play-pref]")) {
        setPlayPref(el.dataset.playPref as PlayPrefKey, el.checked);
        return;
      }
      if (el instanceof HTMLSelectElement && el.matches("[data-replay-turn-select]")) {
        this.setReplayStep(Number(el.value));
      }
    });
    document.addEventListener("input", e => {
      const el = e.target as HTMLElement;
      if (el instanceof HTMLInputElement && el.matches("[data-replay-slider]")) {
        this.setReplayStep(Number(el.value));
      }
    });
    // Everything drawn from state is redrawn often: one listener on the document.
    document.addEventListener("click", e => {
      const el = e.target as HTMLElement;
      // Full-board overlay handles its own clicks.
      if (el.closest("#play-fullboard")) return;
      if (el.closest("[data-open-settings]")) return this.openSettingsSheet();
      const allPrefs = el.closest<HTMLElement>("[data-prefs-all]");
      if (allPrefs) {
        setAllBoardAids(allPrefs.dataset.prefsAll === "1");
        return;
      }
      const pinToggle = el.closest<HTMLElement>("[data-pin-toggle]");
      if (pinToggle) {
        const id = Number(pinToggle.dataset.pinToggle);
        this.togglePin(id);
        this.showCountry(id);
        return;
      }
      const pinRemove = el.closest<HTMLElement>("[data-pin-remove]");
      if (pinRemove) {
        e.stopPropagation();
        this.togglePin(Number(pinRemove.dataset.pinRemove));
        return;
      }
      const alarmCountry = el.closest<HTMLElement>("[data-alarm-country]");
      if (alarmCountry) {
        const cid = Number(alarmCountry.dataset.alarmCountry);
        const reg = alarmCountry.dataset.alarmRegion;
        if (reg) {
          this.region = reg;
          this.renderMain();
          this.main().scrollTop = 0;
        } else {
          this.showCountry(cid);
        }
        return;
      }
      const radarLensBtn = el.closest<HTMLElement>("[data-radar-lens]");
      if (radarLensBtn) {
        this.radarLens = radarLensBtn.dataset.radarLens as ScanLens;
        this.radarFocusId = null;
        this.renderMain();
        return;
      }
      if (el.closest("[data-radar-expand]")) {
        this.fullBoard.show();
        return;
      }
      const replayGoto = el.closest<HTMLElement>("[data-replay-goto]");
      if (replayGoto) {
        e.stopPropagation();
        this.tab = "board";
        this.region = null;
        this.enterReplay(Number(replayGoto.dataset.replayGoto));
        return;
      }
      if (el.closest("[data-replay-start]")) {
        this.enterReplay();
        return;
      }
      if (el.closest("[data-replay-exit]")) {
        this.exitReplay();
        return;
      }
      const replaySide = el.closest<HTMLElement>("[data-replay-side]");
      if (replaySide && this.canSwitchReplayPerspective()) {
        this.replaySide = replaySide.dataset.replaySide === "USSR" ? "USSR" : "US";
        this.update(false);
        return;
      }
      const replayNav = el.closest<HTMLElement>("[data-replay-nav]");
      if (replayNav) {
        this.stepReplayNav(replayNav.dataset.replayNav!);
        return;
      }
      const info = el.closest<HTMLElement>("[data-info]");
      if (info && (!info.dataset.target || info.closest("#play-sheet"))) {
        e.stopPropagation();
        this.showCountry(Number(info.dataset.info));
        return;
      }
      const target = el.closest<HTMLElement>("[data-target]");
      if (target) {
        e.stopPropagation();
        this.act({ decision_type: this.engine.layout.decision_types.POINT_NODE, primary_id: Number(target.dataset.target), secondary_id: 0, flags: 0 });
        return;
      }
      const effect = el.closest<HTMLElement>("[data-effect]");
      if (effect) return this.showEffect(effect.dataset.effect!);
      const region = el.closest<HTMLElement>("[data-region]");
      if (region) {
        if (this.sheetKind) this.closeSheet();
        this.region = region.dataset.region!;
        this.renderMain();
        window.scrollTo(0, 0);
        return;
      }
      const view = el.closest<HTMLElement>("[data-region-view]");
      if (view) {
        this.regionView = view.dataset.regionView === "map" ? "map" : "grid";
        try { localStorage.setItem("ts.play.regionView", this.regionView); } catch { /* no storage */ }
        this.renderMain();
        return;
      }
      if (el.closest("[data-back]")) {
        this.region = null;
        this.renderMain();
        return;
      }
      const card = el.closest<HTMLElement>("[data-card]") ?? el.closest<HTMLElement>(".log-card[data-card-id]");
      if (card) {
        this.showCard(Number(card.dataset.card ?? card.dataset.cardId));
        return;
      }
      const entry = el.closest<HTMLElement>("[data-entry]");
      if (entry && this.tab === "history") {
        const i = Number(entry.dataset.entry);
        if (this.expanded.has(i)) this.expanded.delete(i); else this.expanded.add(i);
        this.renderMain();
        return;
      }
      const go = el.closest<HTMLElement>("[data-tab-go]");
      if (go) {
        this.tab = go.dataset.tabGo as Tab;
        this.renderTabs();
        this.renderMain();
        return;
      }
      if (el.closest("[data-edit-notes]")) return this.openNotesSheet();
      if (el.closest("[data-notes-clear]")) {
        const input = document.getElementById("play-notes-input") as HTMLTextAreaElement | null;
        if (input) input.value = "";
        this.editNoteLocally("");
        this.flushNoteToRelay();
        input?.focus();
        return;
      }
      if (el.closest("[data-notify]")) return this.openNotificationsSheet();
      if (el.closest("[data-notify-browser]")) return void this.enableBrowserNotifications();
      if (el.closest("[data-notify-off]")) return void this.disableBrowserNotifications();
      if (el.closest("[data-notify-test]")) return void this.testNotifications();
      if (el.closest("[data-discord-save]")) return void this.saveDiscord();
      if (el.closest("[data-discord-off]")) return void this.disableDiscord();
      if (el.closest("[data-ntfy-off]")) return void this.disableNtfy();
      if (el.closest("[data-close-sheet]")) return this.closeSheet();
      if (el.closest("[data-space]")) return this.showSpace();
      const happened = el.closest<HTMLElement>("[data-dismiss-happened]");
      if (happened) {
        this.happenedMemo = happened.dataset.dismissHappened!;
        try { localStorage.setItem(this.happenedKey, this.happenedMemo); } catch { /* no storage */ }
        this.renderMain();
        return;
      }
      if (el.closest("[data-resign]")) return this.askResign();
      if (el.closest("[data-resign-confirm]")) return void this.resign();
      if (el.closest("[data-show-result]")) return this.showGameOverModal();
      if (el.closest("[data-undo]")) return this.undo();
      if (el.closest("[data-send]")) return this.send();
      if (el.closest("[data-download]")) return this.download();
      if (el.closest("[data-retry-review]")) return void this.retryReview();
      if (el.closest("[data-expand]") || el.closest("#play-collapse") || (el.closest(".play-decision-head") && !el.closest("button"))) {
        if (!this.canMove()) return;
        this.collapsed = el.closest("[data-expand]") ? false : !this.collapsed;
        if (this.shown) this.renderDecision();
        this.renderStatus();
      }
    });
  }

  private settleConfirm(ok: boolean) {
    const done = this.confirmResolver;
    this.confirmResolver = null;
    done?.(ok);
  }

  /** Styled in-game confirmation modal inside `#play-sheet`; resolves false on Cancel / ✕ / backdrop / Escape. */
  private confirmModal(spec: ConfirmModalSpec): Promise<boolean> {
    this.settleConfirm(false);
    return new Promise<boolean>(resolve => {
      this.confirmResolver = resolve;
      this.sheet(confirmModalHtml(spec), "confirm");
      const body = document.getElementById("play-sheet-body")!;
      body.querySelector("[data-confirm-ok]")?.addEventListener("click", () => {
        const done = this.confirmResolver;
        this.confirmResolver = null;
        this.closeSheet();
        done?.(true);
      });
      body.querySelector("[data-confirm-cancel]")?.addEventListener("click", () => this.closeSheet());
      if (spec.tone === "danger") {
        body.querySelector<HTMLButtonElement>("[data-confirm-cancel]")?.focus();
      }
    });
  }

  private sheet(html: string, kind: "outcome" | "gameover" | "confirm" | "form" | "other" = "other") {
    if (kind !== "confirm") this.settleConfirm(false);
    this.sheetKind = kind;
    if (kind !== "outcome") this.outcomeRange = null;
    if (kind !== "gameover") this.gameOverRange = null;
    document.getElementById("play-sheet-body")!.innerHTML = html;
    const sheet = document.getElementById("play-sheet")!;
    sheet.classList.toggle("play-sheet-outcome", kind === "outcome" || kind === "gameover" || kind === "confirm");
    sheet.classList.toggle("play-sheet-gameover", kind === "gameover");
    sheet.classList.toggle("play-sheet-confirm", kind === "confirm");
    sheet.classList.remove("hidden");
  }

  private closeSheet() {
    if (this.noteEditing) {
      this.noteEditing = false;
      this.flushNoteToRelay();
    }
    if (this.sheetKind === "gameover" && this.over && this.pending() === 0) {
      this.markGameOverDismissed();
    }
    this.sheetKind = null;
    this.outcomeRange = null;
    this.gameOverRange = null;
    const sheet = document.getElementById("play-sheet")!;
    sheet.classList.add("hidden");
    sheet.classList.remove("play-sheet-outcome", "play-sheet-gameover", "play-sheet-confirm");
    this.settleConfirm(false);
  }

  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  private toast(text: string, ms = 3000) {
    let el = document.getElementById("play-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "play-toast";
      el.className = "play-toast";
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.add("show");
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => el!.classList.remove("show"), ms);
  }

  /** The maker of a room, before the friend has come: the invite link, once. */
  private maybeInvite() {
    const g = this.online;
    if (!g?.side || !this.invite || this.invited || g.seed === null) return;
    if (g.online[otherSeat(g.side)] || this.session.steps.length > 0) return;
    this.invited = true;
    const link = seatLink(location.href, this.room, this.invite);
    this.sheet(`<h2>${t("page:online.inviteTitle")}</h2>
      <p>${t("app:online.inviteText", { side: sideName(otherSeat(g.side)) })}</p>
      <input class="invite-link" readonly value="${escapeHtml(link)}">
      <div class="play-row">
        ${typeof navigator.share === "function" ? `<button class="btn btn-primary btn-big" data-share>${t("page:online.share")}</button>` : ""}
        <button class="btn btn-secondary btn-big" data-copy>${t("page:online.copy")}</button>
      </div>
      <p class="play-dim">${t("page:online.inviteNote")}</p>`, "form");
    document.querySelector("[data-share]")?.addEventListener("click", () => {
      navigator.share?.({ title: "Twilight Struggle", url: link }).catch(() => {});
    });
    document.querySelector("[data-copy]")?.addEventListener("click", async e => {
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        (document.querySelector(".invite-link") as HTMLInputElement | null)?.select();
        document.execCommand("copy");
      }
      (e.target as HTMLElement).textContent = t("app:online.copied");
    });
  }

  /** Resigning: what it does, and the button that does it. */
  private askResign() {
    const g = this.online;
    if (!g?.side || g.abandoned) return;
    this.sheet(`<h2>${t("app:play.resignTitle")}</h2>
      <p>${t("app:play.resignText", { side: sideName(otherSeat(g.side)) })}</p>
      <div class="play-row">
        <button class="btn btn-danger btn-big" data-resign-confirm>${t("app:play.resign")}</button>
        <button class="btn btn-secondary btn-big" data-close-sheet>${t("app:play.keepPlaying")}</button>
      </div>`, "form");
  }

  private async resign() {
    this.closeSheet();
    try {
      await abandonRoom(PLAY_ENDPOINT, this.room, this.seat, true);
    } catch (e) {
      this.toast(t("app:play.resignFailed", { error: e instanceof Error ? e.message : String(e) }), 6000);
    }
  }

  /** The finished game as a .tslog.json replay (both hands: offered only once it is over). */
  private download() {
    if (!this.over) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(this.session.replay(), null, 1)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `ts_workbench_online_${this.room || "practice"}_${this.me ?? ""}.tslog.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

window.addEventListener("DOMContentLoaded", async () => {
  await initLanguage();
  const app = new PlayApp();
  (window as unknown as { __play: PlayApp }).__play = app;
  await app.boot();
});

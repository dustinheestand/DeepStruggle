// Bundled by tests/web/test_online_play.py: two people's game through the play relay, under node.
//   node online_play.mjs <public dir>
// Two pages, each with its own WebAssembly engine and GameSession, linked by an in-memory relay that
// runs the play Worker's own room rules (web/play_worker/src/room.ts). Each page moves only for its
// side, with random legal moves. Midway the USSR page drops off, the US moves while it is away, then
// the US drops off and makes moves the relay never gets before it comes back; and one page's list is
// corrupted so the relay's must replace it; later the game is taken back five steps (POST /rewind)
// while the USSR page is away, and neither page may send the steps taken back again. The game must end the same on both pages and on a third
// page that plays the relay's list from the seed.
import { pathToFileURL } from "node:url";
import { WasmEngine } from "../../../web/ui/src/engine/wasm_engine";
import { GameSession } from "../../../web/ui/src/game/session";
import { Connect, LinkHandlers, LiveMovesEvent, OnlineGame, reconcile } from "../../../web/ui/src/game/online";
import { NextToMove, MAX_PLAYER_NOTE, Seat, SeatNote, ServerMessage, WireStep, otherSeat, sameSteps } from "../../../web/ui/src/game/online_protocol";
import { adjustCursorPosition, loadLocalNote, reconcileRemoteNote, roomNoteKey, saveLocalNote } from "../../../web/ui/src/game/notes";
import {
  applyWireSteps, isSimultaneousHeadline, nextTurnNote, sessionSteps, simultaneousHeadlineDecision, startOnlineGame,
  validateSimultaneousHeadline, viewForSimultaneousHeadline,
} from "../../../web/ui/src/game/online_session";
import { redactState } from "../../../web/ui/src/game/view";
import {
  NOTIFY_DELAY_MS, NOTIFY_PROBE_MS, REVIEW_PENDING_TTL_MS, RoomData, RoomIndexEntry, applyHeadline, applyMove,
  applyNote, handleNotifyProbeReply, headlineFor, isPendingNotifyValid, noteFor, notifyBody, onlineOf,
  parseClientMessage, presenceOf, recordReviewUpload, reviewRequestDecision, rewindRoom, roomIndexEntry, roomUpdated,
  schedulePendingNotify, seatOf, snapshot, stepPendingNotifyAlarm, syncMessage, upsertRoomIndex,
} from "../../../web/play_worker/src/room";

const base = pathToFileURL(process.argv[2]).href;

/** The relay, as the Durable Object runs it, with messages delivered when pumped. */
class MemoryRelay {
  readonly data: RoomData;
  readonly notifications: Array<{ at: number; next: NextToMove }> = [];
  private sockets: { side: Seat; h: LinkHandlers; open: boolean }[] = [];
  private queue: (() => void)[] = [];

  constructor(seed: number, engine: string) {
    this.data = { room: "r".repeat(16), seed, engine, created: "now", seats: { US: "us-secret", USSR: "ussr-secret" }, steps: [] };
  }

  private seen() {
    return presenceOf(this.sockets.filter(s => s.open).map(s => ({ side: s.side, visible: true })));
  }

  private online(): Record<Seat, boolean> {
    return onlineOf(this.seen());
  }

  private deliver(to: { h: LinkHandlers; open: boolean }, m: ServerMessage): void {
    const raw = JSON.stringify(m);
    this.queue.push(() => { if (to.open) to.h.message(JSON.parse(raw)); });
  }

  connect(secret: string): Connect {
    return (h) => {
      const side = seatOf(this.data, secret);
      if (!side) throw new Error("bad seat");
      const sock = { side, h, open: true };
      this.sockets.push(sock);
      this.queue.push(() => {
        if (!sock.open) return;
        h.open();
        this.deliver(sock, syncMessage(this.data, side, this.seen()));
        for (const o of this.sockets) if (o !== sock && o.open) this.deliver(o, { t: "presence", online: this.online() });
      });
      return {
        send: (m) => {
          const raw = JSON.stringify(m);
          this.queue.push(() => {
            if (!sock.open) return;
            const msg = parseClientMessage(raw);
            if (!msg) throw new Error(`the relay refused ${raw}`);
            if (msg.t === "note") {
              const note = applyNote(this.data, msg.text, side, Date.now());
              for (const o of this.sockets) if (o.open && o.side === side) this.deliver(o, { t: "note", note });
              return;
            }
            if (msg.t === "notify") {
              if (!this.data.abandoned && msg.at === this.data.steps.length && msg.next.side !== side && (this.data.notifiedAt ?? -1) < msg.at) {
                this.data.notifiedAt = msg.at;
                this.notifications.push({ at: msg.at, next: msg.next });
              }
              return;
            }
            if (msg.t === "headline") {
              const r = applyHeadline(this.data, msg, side);
              if (r.kind === "stale") this.deliver(sock, syncMessage(this.data, side, this.seen()));
              else if (r.kind === "bad") throw new Error(r.why);
              else if (r.kind === "resolved") {
                for (const o of this.sockets) if (o.open) this.deliver(o, r.message);
              } else {
                for (const o of this.sockets) {
                  if (!o.open) continue;
                  const hl = headlineFor(this.data, o.side);
                  if (hl) this.deliver(o, { t: "headline", headline: hl });
                }
                if (r.changed && msg.next && msg.next.side !== side) {
                  this.notifications.push({ at: msg.at, next: msg.next });
                }
              }
              return;
            }
            if (msg.t !== "move") return;
            const r = applyMove(this.data, msg, side);
            if (r.kind === "stale") this.deliver(sock, syncMessage(this.data, side, this.seen()));
            else if (r.kind === "bad") throw new Error(r.why);
            else {
              if (msg.next && msg.next.side !== side) {
                this.data.notifiedAt = this.data.steps.length;
                this.notifications.push({ at: this.data.steps.length, next: msg.next });
              }
              for (const o of this.sockets) if (o.open) this.deliver(o, r.message);
            }
          });
        },
        close: () => {
          if (!sock.open) return;
          sock.open = false;
          this.queue.push(() => h.closed());
          for (const o of this.sockets) if (o.open) this.deliver(o, { t: "presence", online: this.online() });
        },
      };
    };
  }

  /** POST /rewind, as the Durable Object does it: the list taken back, each page sent it. */
  rewind(to: number, from: number): string | null {
    const why = rewindRoom(this.data, to, from);
    if (!why) for (const o of this.sockets) if (o.open) this.deliver(o, syncMessage(this.data, o.side, this.seen()));
    return why;
  }

  /** Deliver everything in flight (and what that sends). */
  pump(): void {
    for (let n = 0; this.queue.length; n++) {
      if (n > 100000) throw new Error("the relay does not settle");
      this.queue.shift()!();
    }
  }
}

interface Page {
  side: Seat;
  engine: WasmEngine;
  session: GameSession;
  game: OnlineGame;
  starts: number;
  liveEvents: LiveMovesEvent[];
  noteEvents: Array<{ note: SeatNote | null; fromSync: boolean }>;
}

async function page(relay: MemoryRelay, secret: string, side: Seat): Promise<Page> {
  const engine = await WasmEngine.load(base);
  const session = new GameSession(engine);
  const p: Page = { side, engine, session, game: null as unknown as OnlineGame, starts: 0, liveEvents: [], noteEvents: [] };
  p.game = new OnlineGame(relay.connect(secret), {
    steps: () => sessionSteps(session),
    start: (seed) => { p.starts++; startOnlineGame(session, seed); },
    apply: (steps) => applyWireSteps(session, steps),
    changed: () => {},
    liveMoves: (ev) => { p.liveEvents.push(ev); },
    noteChanged: (note, fromSync) => { p.noteEvents.push({ note, fromSync }); },
    next: () => {
      const full = session.state();
      if (isSimultaneousHeadline(full)) {
        const otherPicked = p.game.headline?.at === session.steps.length && p.game.headline.otherPicked;
        return otherPicked ? null : { side: otherSeat(side), note: `Turn ${full.turn} Headline` };
      }
      const d = decider(engine);
      return d && d !== side ? { side: d, note: nextTurnNote(engine, full, side, d) } : null;
    },
  });
  return p;
}

function decider(e: WasmEngine): Seat | "" {
  const d = e.decisionPlayer();
  return d > 0 ? "US" : d < 0 ? "USSR" : "";
}

let x = 12345;
function rand(n: number): number {
  x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
  return x % n;
}

/** A random legal move, but none that ends the game before turn 6 while another is legal. */
function move(p: Page): void {
  const e = p.engine;
  for (let tries = 0; tries < 40; tries++) {
    const legal: number[] = [];
    e.mask(false).forEach((v, i) => { if (v) legal.push(i); });
    const why = p.session.applyFlat(legal[rand(legal.length)], false, 0, { source: "human", analysis: false });
    if (why) throw new Error(why);
    if (!e.isTerminal() || e.display().turn >= 6 || tries === 39) return;
    p.session.undo(false);
  }
}

const probe = await WasmEngine.load(base);
const relay = new MemoryRelay(424242, probe.fingerprint);
const us = await page(relay, "us-secret", "US");
const ussr = await page(relay, "ussr-secret", "USSR");
const pages = { US: us, USSR: ussr };
us.game.start();
ussr.game.start();
relay.pump();

const checks: Record<string, boolean> = {
  reconcile_rules:
    reconcile([[1, 2, 3, 4]], [[1, 2, 3, 4]]).kind === "same" &&
    reconcile([[1, 2, 3, 4]], [[1, 2, 3, 4], [5, 6, 7, 8]]).kind === "extend" &&
    reconcile([[1, 2, 3, 4], [5, 6, 7, 8]], [[1, 2, 3, 4]]).kind === "push" &&
    reconcile([[1, 2, 3, 9]], [[1, 2, 3, 4], [5, 6, 7, 8]]).kind === "rebuild",
  both_online_at_start: us.game.status === "online" && ussr.game.status === "online" && us.game.online.USSR && ussr.game.online.US,
  sides: us.game.side === "US" && ussr.game.side === "USSR",
  no_live_moves_on_initial_sync: us.liveEvents.length === 0 && ussr.liveEvents.length === 0,
};

let liveMovesSyncSilent = true;
let liveMovesOpponentOk = true;
let liveMovesOpponentCount = 0;
let liveMovesHeadlineOk = true;
let liveMovesHeadlineCount = 0;

let moves = 0;
let ussrAway = false;
let usOffline = false;
let corrupted = false;
let rebuiltOnCorruption = false;
let movedWhileAway = 0;
let movedOffline = 0;
let refusedForOtherSide = 0;
let rewound = false;
let rewindRebuilt = false;
let oldPageRefused = false;
let staleRewindRefused = false;
let simHeadlines = 0;
let ussrFirstHeadlines = 0;
let usFirstHeadlines = 0;
let headlineSecrecyOk = true;
let offlineHeadlineOk = false;
let headlineRewindCleared = false;
let simHeadlineNeedNotify = false;
let simHeadlineNotified = false;
for (let n = 0; n < 20000 && !us.engine.isTerminal(); n++) {
  // Simultaneous headline when neither side holds Space Race box 4 alone: alternate who picks first
  // (USSR first on odd turns, US first on even turns) and verify the relay keeps picks secret until both commit.
  const disp = us.engine.display();
  if (!ussrAway && !usOffline && isSimultaneousHeadline(disp)) {
    const at = relay.data.steps.length;
    const firstSide: Seat = disp.turn % 2 === 1 ? "USSR" : "US";
    const secondSide: Seat = otherSeat(firstSide);
    const first = pages[firstSide], second = pages[secondSide];
    const pickFor = (q: Page): WireStep => {
      const full = q.session.state();
      const dec = simultaneousHeadlineDecision(q.engine, full, q.side);
      if (!dec) throw new Error(`no simultaneous headline decision for ${q.side}`);
      const ids = dec.legal_actions.valid_ids || [];
      const id = ids[rand(ids.length)];
      const action = { decision_type: q.engine.layout.decision_types.SELECT_CARD, primary_id: id, secondary_id: 0, flags: id === 0 ? 128 : 0 };
      const bad = validateSimultaneousHeadline(q.engine, full, q.side, action);
      if (bad) throw new Error(`valid simultaneous headline refused: ${bad}`);
      return [action.decision_type, action.primary_id, action.secondary_id, action.flags];
    };
    // Pick US then USSR so the test's deterministic game seed stays on the same multi-turn game,
    // while alternating which side commits first on the wire.
    const picks: Record<Seat, WireStep> = { US: pickFor(us), USSR: pickFor(ussr) };
    const firstStep = picks[firstSide];
    const secondStep = picks[secondSide];

    // Once: test rewind clearing a pending simultaneous headline, and an offline second pick reconnecting.
    if (!headlineRewindCleared && at > 0) {
      const copy = structuredClone(relay.data);
      const r1 = applyHeadline(copy, { t: "headline", at, step: firstStep, rewinds: copy.rewinds ?? 0 }, firstSide);
      const why = rewindRoom(copy, at - 1, at);
      headlineRewindCleared = r1.kind === "waiting" && why === null && copy.headline === undefined;
    }

    const doOffline = !offlineHeadlineOk && firstSide === "US";
    if (doOffline) second.game.stop();

    first.game.sendHeadline(at, firstStep, { side: secondSide, note: `${firstSide} chose a headline` });
    relay.pump();
    // Neither card is in `steps` yet; first sees only its own pick, second sees only `otherPicked`.
    const snapSecond = snapshot(relay.data, secondSide);
    const viewFirst = viewForSimultaneousHeadline(first.engine, first.session.state(), redactState(first.session.state(), firstSide), firstSide, true);
    const viewSecond = viewForSimultaneousHeadline(second.engine, second.session.state(), redactState(second.session.state(), secondSide), secondSide, false);
    if (relay.data.steps.length !== at ||
        !first.game.headline?.mine || first.game.headline.otherPicked ||
        (!doOffline && (second.game.headline?.mine !== undefined || !second.game.headline?.otherPicked)) ||
        snapSecond.headline?.mine !== undefined || !snapSecond.headline?.otherPicked ||
        !viewFirst.view_hidden_decision || viewSecond.view_hidden_decision) {
      headlineSecrecyOk = false;
    }

    const notifsBefore = relay.notifications.length;
    const firstLiveBefore = first.liveEvents.length;
    const secondLiveBefore = second.liveEvents.length;
    second.game.sendHeadline(at, secondStep);
    if (doOffline) second.game.start();
    relay.pump();
    if (relay.data.steps.length !== at + 2) throw new Error("simultaneous headline did not resolve as 2 steps");
    if (!doOffline) {
      const fEv = first.liveEvents.slice(firstLiveBefore);
      const sEv = second.liveEvents.slice(secondLiveBefore);
      if (fEv.length !== 1 || sEv.length !== 1 ||
          !fEv[0].resolvedHeadline || !sEv[0].resolvedHeadline ||
          fEv[0].from !== at + 1 || fEv[0].to !== at + 2 ||
          sEv[0].from !== at + 1 || sEv[0].to !== at + 2) {
        liveMovesHeadlineOk = false;
      }
      liveMovesHeadlineCount++;
    }
    if (doOffline) offlineHeadlineOk = true;
    const afterDecider = decider(us.engine);
    if (afterDecider && afterDecider !== secondSide) {
      simHeadlineNeedNotify = true;
      if (relay.notifications.length > notifsBefore) simHeadlineNotified = true;
    }
    simHeadlines++;
    if (firstSide === "USSR") ussrFirstHeadlines++; else usFirstHeadlines++;
    moves += 2;
    for (const q of [us, ussr]) {
      if (!sameSteps(sessionSteps(q.session), relay.data.steps)) throw new Error(`the ${q.side} page parted after headline`);
    }
    continue;
  }

  const side = decider(us.engine);
  if (!side) throw new Error("no one decides in a game that is not over");
  const p = pages[side];
  if (decider(p.engine) !== side) throw new Error(`the ${side} page is not at the US page's position`);
  const other = pages[side === "US" ? "USSR" : "US"];
  // The other page sees the decision as its opponent's (main.ts refuses a click then).
  if (decider(other.engine) === other.side) refusedForOtherSide++;
  move(p);
  moves++;
  p.game.push();

  // The USSR page drops off for a while; the US moves on without it.
  if (moves === 30) { ussr.game.stop(); ussrAway = true; }
  if (ussrAway && side === "US") movedWhileAway++;
  if (ussrAway && side === "USSR") throw new Error("the USSR moved while away");
  let ussrReconnecting = false;
  if (ussrAway && decider(us.engine) === "USSR") { ussrAway = false; ussrReconnecting = true; ussr.game.start(); }

  // The US page loses its connection (its messages are lost) and keeps moving; then it comes back.
  if (moves >= 70 && side === "US" && movedOffline === 0 && !usOffline) {
    us.game.stop();
    usOffline = true;
  }
  if (usOffline && side === "US") movedOffline++;
  let usReconnecting = false;
  if (usOffline && decider(us.engine) === "USSR") {
    usOffline = false;
    usReconnecting = true;
    us.game.start();
  }

  const pLiveBefore = p.liveEvents.length;
  const otherLiveBefore = other.liveEvents.length;
  relay.pump();
  if (ussrReconnecting && ussr.liveEvents.length !== (other === ussr ? otherLiveBefore : pLiveBefore)) {
    liveMovesSyncSilent = false;
  }
  if (!ussrAway && !usOffline && !ussrReconnecting && !usReconnecting) {
    const pNew = p.liveEvents.slice(pLiveBefore);
    const otherNew = other.liveEvents.slice(otherLiveBefore);
    if (pNew.length !== 0 || otherNew.length !== 1 || otherNew[0].by !== side || otherNew[0].resolvedHeadline ||
        otherNew[0].from !== relay.data.steps.length || otherNew[0].to !== relay.data.steps.length) {
      liveMovesOpponentOk = false;
    }
    liveMovesOpponentCount++;
  }
  if (ussrAway || usOffline) {
    if (ussrAway && decider(us.engine) === "USSR" && !usOffline) throw new Error("waiting on an absent USSR");
    continue;
  }

  // Once: the USSR page's last step is replaced by another, legal or not; its next connect must
  // rebuild from the relay's list.
  if (!corrupted && moves >= 110 && !us.engine.isTerminal()) {
    corrupted = true;
    const before = ussr.starts;
    const liveBefore = ussr.liveEvents.length;
    ussr.session.undo(false);
    move(ussr);   // a different step at the same index (or the same one: then nothing is rebuilt)
    const differs = !sameSteps(sessionSteps(ussr.session), relay.data.steps);
    ussr.game.stop();   // a reload: its next connect meets the relay's list
    ussr.game.start();
    relay.pump();
    rebuiltOnCorruption = !differs || ussr.starts === before + 1;
    if (ussr.liveEvents.length !== liveBefore) liveMovesSyncSilent = false;
  }

  // Once: five steps taken back while the USSR page is away (its list still holds them), and the US
  // page, connected, is told at once. Both start over from the shorter list; a page from before
  // rewinds, which would send the steps again, is refused.
  if (!rewound && moves >= 150 && !us.engine.isTerminal()) {
    rewound = true;
    const n = relay.data.steps.length;
    const taken = relay.data.steps.slice(n - 5);
    const before = { US: us.starts, USSR: ussr.starts };
    const liveBefore = { US: us.liveEvents.length, USSR: ussr.liveEvents.length };
    ussr.game.stop();
    staleRewindRefused = relay.rewind(n - 5, n + 1) !== null && relay.data.steps.length === n;
    const why = relay.rewind(n - 5, n);
    if (why) throw new Error(why);
    relay.pump();
    ussr.game.start();
    relay.pump();
    rewindRebuilt = relay.data.steps.length === n - 5 && us.starts === before.US + 1 && ussr.starts === before.USSR + 1;
    if (us.liveEvents.length !== liveBefore.US || ussr.liveEvents.length !== liveBefore.USSR) liveMovesSyncSilent = false;
    const copy = structuredClone(relay.data);
    oldPageRefused = applyMove(copy, { t: "move", at: n - 5, steps: taken.slice(0, 1) }, "US").kind === "bad" &&
      applyMove(copy, { t: "move", at: n - 5, steps: taken.slice(0, 1), rewinds: 0 }, "US").kind === "stale";
  }

  for (const q of [us, ussr]) {
    if (!sameSteps(sessionSteps(q.session), relay.data.steps)) throw new Error(`the ${q.side} page parted from the relay at move ${moves}`);
  }
}

// A third page: the relay's list from the seed alone, as a download would be played.
const replay = new GameSession(probe);
startOnlineGame(replay, relay.data.seed);
const replayWhy = applyWireSteps(replay, relay.data.steps);

// Space Race box 4 (Man in Earth Orbit): simultaneous iff neither holds box 4 alone.
const baseHl = {
  is_terminal: false, current_phase_name: "HEADLINE", headline_stage: 0, headline_us_card: 0, headline_ussr_card: 0,
  decision_context: { resolving_card: 0 }, space: { US: 0, USSR: 0 },
} as unknown as Parameters<typeof isSimultaneousHeadline>[0];
const box4GatingOk =
  isSimultaneousHeadline({ ...baseHl, space: { US: 3, USSR: 3 } }) &&
  !isSimultaneousHeadline({ ...baseHl, space: { US: 4, USSR: 3 } }) &&
  !isSimultaneousHeadline({ ...baseHl, space: { US: 2, USSR: 4 } }) &&
  isSimultaneousHeadline({ ...baseHl, space: { US: 4, USSR: 4 } }) &&
  !isSimultaneousHeadline({ ...baseHl, headline_us_card: 1 });

// Delayed notification (5s wait + live presence probe) tests: pure relay rules + OnlineGame client reply.
function makeNotifyRoom(): RoomData {
  return {
    room: "n".repeat(16), seed: 1, engine: "fp", created: "now",
    seats: { US: "us-s", USSR: "ussr-s" }, steps: [[1, 2, 3, 4]],
  };
}
const t0 = 10_000;

// 1. Offline / hidden at 5s -> sends immediately; early wakeup reschedules.
const rOffline = makeNotifyRoom();
const pOff = schedulePendingNotify(rOffline, { side: "US", body: notifyBody({ side: "US", note: "USSR played Containment" }) }, t0);
const notifyEarlyReschedules = !!pOff &&
  stepPendingNotifyAlarm(rOffline, t0 + NOTIFY_DELAY_MS - 1_000, true, false).kind === "reschedule" &&
  rOffline.pendingNotify?.stage === "wait";
const offAct = stepPendingNotifyAlarm(rOffline, t0 + NOTIFY_DELAY_MS, true, false);
const notifyOfflineSendsAt5s = offAct.kind === "send" && offAct.side === "US" &&
  offAct.body === "USSR played Containment -- your move" && rOffline.pendingNotify === undefined;

// 2. Visible socket at 5s -> probes; OnlineGame replies `here: true` when focused (cancels), `here: false` when unfocused (sends).
const probeReplies: Array<{ id: number; here: boolean }> = [];
let clientFocused = true;
let probeSendToClient!: (m: ServerMessage) => void;
const probeGame = new OnlineGame(
  (h) => {
    probeSendToClient = (m) => h.message(m);
    return {
      send: (m) => { if (m.t === "here") probeReplies.push({ id: m.id, here: m.here }); },
      close: () => {},
    };
  },
  { steps: () => [], start: () => {}, apply: () => null, changed: () => {}, inFront: () => clientFocused },
);
probeGame.start();

const rFocused = makeNotifyRoom();
schedulePendingNotify(rFocused, { side: "US", body: "Your move" }, t0);
const probeAct = stepPendingNotifyAlarm(rFocused, t0 + NOTIFY_DELAY_MS, true, true);
clientFocused = true;
if (probeAct.kind === "probe") probeSendToClient({ t: "check", id: probeAct.id });
const focusedReply = probeReplies.shift();
const staleIgnored = !!focusedReply &&
  handleNotifyProbeReply(rFocused, "US", focusedReply.id + 99, true, false).kind === "none" &&
  handleNotifyProbeReply(rFocused, "USSR", focusedReply.id, true, false).kind === "none";
const focusedParsed = focusedReply ? parseClientMessage(JSON.stringify({ t: "here", ...focusedReply })) : null;
const focusedCancel = probeAct.kind === "probe" && focusedParsed?.t === "here" && focusedParsed.here === true &&
  handleNotifyProbeReply(rFocused, "US", focusedParsed.id, focusedParsed.here, false).kind === "cancel" &&
  rFocused.pendingNotify === undefined;

// Unfocused desktop tab (`hasFocus() === false`): replies `here: false` -> sends immediately when no other socket is probed.
const rUnfocused = makeNotifyRoom();
schedulePendingNotify(rUnfocused, { side: "US", body: "Your move" }, t0);
const probeAct2 = stepPendingNotifyAlarm(rUnfocused, t0 + NOTIFY_DELAY_MS, true, true);
clientFocused = false;
if (probeAct2.kind === "probe") probeSendToClient({ t: "check", id: probeAct2.id });
const unfocusedReply = probeReplies.shift();
const multiSocketWaitsThenCancels = probeAct2.kind === "probe" && !!unfocusedReply && unfocusedReply.here === false &&
  handleNotifyProbeReply(rUnfocused, "US", unfocusedReply.id, false, true).kind === "none" &&
  rUnfocused.pendingNotify?.stage === "probe" &&
  handleNotifyProbeReply(rUnfocused, "US", unfocusedReply.id, true, false).kind === "cancel";

const rUnfocusedOnly = makeNotifyRoom();
schedulePendingNotify(rUnfocusedOnly, { side: "US", body: "Your move" }, t0);
const probeAct3 = stepPendingNotifyAlarm(rUnfocusedOnly, t0 + NOTIFY_DELAY_MS, true, true);
const unfocusedOnlySends = probeAct3.kind === "probe" &&
  handleNotifyProbeReply(rUnfocusedOnly, "US", probeAct3.id, false, false).kind === "send" &&
  rUnfocusedOnly.pendingNotify === undefined;

// 3. Dead phone socket (never replies to `{ t: "check" }`): probe times out after NOTIFY_PROBE_MS and sends.
const rDead = makeNotifyRoom();
schedulePendingNotify(rDead, { side: "US", body: "Your move" }, t0);
const deadProbe = stepPendingNotifyAlarm(rDead, t0 + NOTIFY_DELAY_MS, true, true);
const deadSendsOnTimeout = deadProbe.kind === "probe" &&
  stepPendingNotifyAlarm(rDead, t0 + NOTIFY_DELAY_MS + NOTIFY_PROBE_MS - 100, true, true).kind === "reschedule" &&
  stepPendingNotifyAlarm(rDead, t0 + NOTIFY_DELAY_MS + NOTIFY_PROBE_MS, true, true).kind === "send" &&
  rDead.pendingNotify === undefined;

// 4. Superseded by a move, headline pick, rewind, or abandon; resignation (`forfeit: true`) still notifies.
const rMoved = makeNotifyRoom();
schedulePendingNotify(rMoved, { side: "US", body: "Your move" }, t0);
rMoved.steps.push([1, 2, 3, 5]);
const movedBefore5sSkips = stepPendingNotifyAlarm(rMoved, t0 + NOTIFY_DELAY_MS, true, false).kind === "none" &&
  rMoved.pendingNotify === undefined;

const rHeadline = makeNotifyRoom();
rHeadline.headline = { at: 1, picks: { USSR: [2, 10, 0, 0] } };
schedulePendingNotify(rHeadline, { side: "US", body: "USSR chose a headline -- your move", headline: true }, t0);
const hlValidBeforePick = !!rHeadline.pendingNotify && isPendingNotifyValid(rHeadline, rHeadline.pendingNotify);
rHeadline.headline.picks.US = [2, 11, 0, 0];
const hlClearedAfterPick = stepPendingNotifyAlarm(rHeadline, t0 + NOTIFY_DELAY_MS, true, false).kind === "none";

const rRewind = makeNotifyRoom();
schedulePendingNotify(rRewind, { side: "US", body: "Your move" }, t0);
const rewindClearsNotify = rewindRoom(rRewind, 0, 1) === null && rRewind.pendingNotify === undefined;

const rForfeit = makeNotifyRoom();
rForfeit.abandoned = { by: "USSR", at: "now", forfeit: true };
schedulePendingNotify(rForfeit, { side: "US", body: "USSR resigned -- US wins", forfeit: true }, t0);
const forfeitSends = stepPendingNotifyAlarm(rForfeit, t0 + NOTIFY_DELAY_MS, true, false).kind === "send";

const badHereRejected =
  parseClientMessage(JSON.stringify({ t: "here", id: -1, here: true })) === null &&
  parseClientMessage(JSON.stringify({ t: "here", id: 1, here: "yes" })) === null;

// ---- recent-rooms index (roomIndexEntry, upsertRoomIndex) -----------------------------------------
const oldRoom: RoomData = {
  room: "oldRoom0000000001", seed: 101, engine: "eng", created: "2026-11-28T04:00:00.000Z",
  seats: { US: "us1", USSR: "ru1" }, steps: [[1, 2, 3, 4], [1, 2, 3, 5]],
};
const resignedOldRoom: RoomData = {
  room: "resigned000000002", seed: 102, engine: "eng", created: "2026-12-01T00:00:00.000Z",
  abandoned: { by: "US", at: "2026-12-02T12:00:00.000Z", forfeit: true },
  seats: { US: "us2", USSR: "ru2" }, steps: [[1, 2, 3, 4]],
};
const activeRoom: RoomData = {
  room: "active00000000003", seed: 103, engine: "eng", created: "2026-12-10T00:00:00.000Z",
  updated: "2026-12-18T10:00:00.000Z", seats: { US: "us3", USSR: "ru3" }, steps: [[1, 2, 3, 4]], rewinds: 1,
};
let idxList: RoomIndexEntry[] = [];
idxList = upsertRoomIndex(idxList, roomIndexEntry(oldRoom));
idxList = upsertRoomIndex(idxList, roomIndexEntry(activeRoom));
idxList = upsertRoomIndex(idxList, roomIndexEntry(resignedOldRoom));
const indexOrderOk =
  idxList.length === 3 &&
  idxList[0].room === "active00000000003" && idxList[0].rewinds === 1 && idxList[0].seats.USSR === "ru3" &&
  idxList[1].room === "resigned000000002" && idxList[1].updated === "2026-12-02T12:00:00.000Z" &&
  idxList[2].room === "oldRoom0000000001" && idxList[2].updated === "2026-11-28T04:00:00.000Z" && idxList[2].steps === 2;
// Backfill / update preserves newer `updated` timestamp and deduplicates by room.
const staleUpdate: RoomIndexEntry = { ...roomIndexEntry(activeRoom), updated: "2026-12-10T00:00:00.000Z", steps: 9 };
const idxAfterStale = upsertRoomIndex(idxList, staleUpdate);
const indexPreservesNewerUpdated =
  idxAfterStale.length === 3 &&
  idxAfterStale[0].room === "active00000000003" &&
  idxAfterStale[0].updated === "2026-12-18T10:00:00.000Z" &&
  idxAfterStale[0].steps === 9;
// Cap drops oldest entries.
const idxCapped = upsertRoomIndex(idxList, roomIndexEntry({
  room: "newest00000000004", seed: 104, engine: "eng", created: "2026-12-18T11:00:00.000Z",
  updated: "2026-12-18T12:00:00.000Z", seats: { US: "us4", USSR: "ru4" }, steps: [],
}), 2);
const indexCapOk =
  idxCapped.length === 2 &&
  idxCapped[0].room === "newest00000000004" &&
  idxCapped[1].room === "active00000000003";

// ---- post-game reviews (recordReviewUpload, reviewRequestDecision) --------------------------------
const revT0 = Date.parse("2026-12-18T12:00:00.000Z");
const reqFresh = reviewRequestDecision(undefined, revT0) === "dispatch";
const revPending = { status: "pending" as const, at: "2026-12-18T12:00:00.000Z" };
const reqPendingSkips = reviewRequestDecision(revPending, revT0 + 60_000) === "pending";
const reqStaleRetries = reviewRequestDecision(revPending, revT0 + REVIEW_PENDING_TTL_MS + 1) === "dispatch";
const reqErrorRetries = reviewRequestDecision({ status: "error", at: "2026-12-18T12:00:00.000Z", error: "boom" }, revT0 + 1000) === "dispatch";
const up1 = recordReviewUpload(revPending, "USSR", "2026-12-18T12:03:00.000Z");
const up2 = recordReviewUpload(up1.reviews, "US", "2026-12-18T12:04:00.000Z");
const up3 = recordReviewUpload(up2.reviews, "US", "2026-12-18T12:05:00.000Z");
const reviewLifecycleOk =
  reqFresh && reqPendingSkips && reqStaleRetries && reqErrorRetries &&
  up1.reviews.status === "pending" && !up1.justCompleted && !!up1.reviews.sides?.USSR && !up1.reviews.sides?.US &&
  up2.reviews.status === "ready" && up2.justCompleted && !!up2.reviews.sides?.USSR && !!up2.reviews.sides?.US &&
  !up3.justCompleted &&
  reviewRequestDecision(up2.reviews, revT0 + 5 * 60_000) === "ready";

// ---- private per-seat notes (applyNote, noteFor, multi-device sync, strict secrecy, offline) ------
const noteRelay = new MemoryRelay(777, probe.fingerprint);
const noteUs1 = await page(noteRelay, "us-secret", "US");
const noteUs2 = await page(noteRelay, "us-secret", "US");
const noteUssr = await page(noteRelay, "ussr-secret", "USSR");
noteUs1.game.start();
noteUssr.game.start();
noteRelay.pump();

// US device 1 writes a private note: stored for US, NEVER visible to USSR (sync, snapshot, or live).
noteUs1.game.sendNote("USSR holds Asia Scoring; watch Pakistan");
noteRelay.pump();
const usNoteStored = noteFor(noteRelay.data, "US")?.text === "USSR holds Asia Scoring; watch Pakistan"
  && noteFor(noteRelay.data, "USSR") === undefined
  && noteUs1.game.note?.text === "USSR holds Asia Scoring; watch Pakistan"
  && noteUssr.game.note === null
  && noteUssr.noteEvents.every(e => e.note === null)
  && snapshot(noteRelay.data, "US").note?.text === "USSR holds Asia Scoring; watch Pakistan"
  && snapshot(noteRelay.data, "USSR").note === undefined;

// Second US device connects: gets US's note immediately on sync, and live edits flow between US devices only.
noteUs2.game.start();
noteRelay.pump();
const usSecondDeviceSync = noteUs2.game.note?.text === "USSR holds Asia Scoring; watch Pakistan";
noteUs2.game.sendNote("Updated from desktop");
noteRelay.pump();
const usLiveCrossDevice = noteUs1.game.note?.text === "Updated from desktop"
  && noteUs2.game.note?.text === "Updated from desktop"
  && noteUssr.game.note === null;

// USSR writes its own note: independent from US, and US never sees it.
noteUssr.game.sendNote("Headline Red Scare");
noteRelay.pump();
const ussrPrivateOk = noteUssr.game.note?.text === "Headline Red Scare"
  && noteUs1.game.note?.text === "Updated from desktop"
  && snapshot(noteRelay.data, "USSR").note?.text === "Headline Red Scare"
  && snapshot(noteRelay.data, "US").note?.text === "Updated from desktop";

// Offline note edit on US device 1 pushes on reconnect and propagates to US device 2.
noteUs1.game.stop();
noteRelay.pump();
noteUs1.game.sendNote("Edited offline on phone");
noteUs1.game.start();
noteRelay.pump();
const noteOfflineSync = noteUs1.game.note?.text === "Edited offline on phone"
  && noteUs2.game.note?.text === "Edited offline on phone"
  && noteUssr.game.note?.text === "Headline Red Scare";

// Explicit clear propagates to other devices of the same seat (and does not touch the other seat).
noteUs1.game.sendNote("");
noteRelay.pump();
const noteClearPropagates = noteUs1.game.note?.text === ""
  && noteUs2.game.note?.text === ""
  && noteUssr.game.note?.text === "Headline Red Scare";

// Clamping & bad payload rejection & rewind preservation.
const overlong = "x".repeat(MAX_PLAYER_NOTE + 200);
const parsedOverlong = parseClientMessage(JSON.stringify({ t: "note", text: overlong }));
const badNoteRejected = parseClientMessage(JSON.stringify({ t: "note", text: 123 })) === null
  && parsedOverlong?.t === "note" && parsedOverlong.text.length === MAX_PLAYER_NOTE;
const rewindNoteRoom: RoomData = {
  room: "notesRewind000001", seed: 1, engine: "eng", created: "now",
  seats: { US: "u", USSR: "r" }, steps: [[1, 2, 3, 4]],
};
applyNote(rewindNoteRoom, "Keep across rewind", "US", 1000);
const rewindPreservesNote = rewindRoom(rewindNoteRoom, 0, 1) === null
  && noteFor(rewindNoteRoom, "US")?.text === "Keep across rewind";

// LocalStorage reconciliation (reconcileRemoteNote): offline dirty edit wins on sync; clean device adopts remote clear.
const memStore = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  get length() { return memStore.size; },
  clear() { memStore.clear(); },
  getItem(k: string) { return memStore.get(k) ?? null; },
  key(i: number) { return [...memStore.keys()][i] ?? null; },
  removeItem(k: string) { memStore.delete(k); },
  setItem(k: string, v: string) { memStore.set(k, v); },
};
const rk = roomNoteKey("r".repeat(16), "US");
saveLocalNote(rk, "Offline draft", true, 500);
const recDirty = reconcileRemoteNote(rk, { text: "Older server text", updatedAt: 400 }, true);
const recStaleLive = reconcileRemoteNote(rk, { text: "Older server text", updatedAt: 450 }, false);
const recAck = reconcileRemoteNote(rk, { text: "Offline draft", updatedAt: 600 }, false);
const recClear = reconcileRemoteNote(rk, { text: "", updatedAt: 700 }, true);
// In-memory dirty edit survives stale live echo even when localStorage has no entry.
const rkMem = roomNoteKey("m".repeat(16), "US");
const recMemStale = reconcileRemoteNote(rkMem, { text: "T1", updatedAt: 100 }, false, { text: "T2", dirty: true });
const recMemAck = reconcileRemoteNote(rkMem, { text: "T2", updatedAt: 200 }, false, { text: "T2", dirty: true });
// Clean tab receiving a remote echo does not clobber another same-browser tab's dirty localStorage draft.
const rkTab = roomNoteKey("t".repeat(16), "US");
saveLocalNote(rkTab, "Other tab typing", true, 800);
const recOtherTab = reconcileRemoteNote(rkTab, { text: "Earlier echo", updatedAt: 750 }, false, { text: "Old", dirty: false });
const noteReconcileOk = recDirty.text === "Offline draft" && recDirty.pushToRelay && recDirty.dirty
  && recStaleLive.text === "Offline draft" && !recStaleLive.pushToRelay && recStaleLive.dirty
  && recAck.text === "Offline draft" && !recAck.dirty && loadLocalNote(rk)?.dirty === false
  && recClear.text === "" && !recClear.pushToRelay && !recClear.dirty
  && recMemStale.text === "T2" && !recMemStale.pushToRelay && recMemStale.dirty
  && recMemAck.text === "T2" && !recMemAck.dirty
  && recOtherTab.text === "Earlier echo" && !recOtherTab.dirty && loadLocalNote(rkTab)?.dirty === true
  && loadLocalNote(rkTab)?.text === "Other tab typing";

// Rapid A -> B -> A in-flight sends: FIFO tracking suppresses intermediate stale echoes;
// duplicate sendNote while already latest in-flight and sync-time noteChanged push do not double-send.
let fifoHandler: LinkHandlers | null = null;
const fifoSent: string[] = [];
const fifoEvents: Array<string | null> = [];
let fifoPushOnSync = false;
const fifoGame = new OnlineGame(
  (h) => {
    fifoHandler = h;
    return {
      send(m) { if (m.t === "note") fifoSent.push(m.text); },
      close() {},
    };
  },
  {
    steps: () => [],
    start() {},
    apply: () => null,
    changed() {},
    noteChanged(note, fromSync) {
      fifoEvents.push(note?.text ?? null);
      if (fromSync && fifoPushOnSync) fifoGame.sendNote("Offline dirty");
    },
  },
);
fifoGame.start();
fifoHandler!.open();
fifoHandler!.message({ t: "sync", seed: 1, engine: "eng", side: "US", steps: [], online: { US: true, USSR: false } });
fifoEvents.length = 0;
fifoGame.sendNote("A");
fifoGame.sendNote("A"); // duplicate of latest in-flight: suppressed
fifoGame.sendNote("B");
fifoGame.sendNote("A");
const fifoDedupOk = fifoSent.join(",") === "A,B,A" && fifoGame.hasPendingNote();
fifoHandler!.message({ t: "note", note: { text: "A", updatedAt: 1 } });
fifoHandler!.message({ t: "note", note: { text: "B", updatedAt: 2 } });
const fifoSuppressedStale = fifoEvents.length === 0 && fifoGame.hasPendingNote();
fifoHandler!.message({ t: "note", note: { text: "A", updatedAt: 3 } });
const fifoSettledOk = fifoEvents.length === 1 && fifoEvents[0] === "A" && !fifoGame.hasPendingNote();
// Reconnect sync where host.noteChanged pushes dirty note must only transmit once.
fifoSent.length = 0;
fifoGame.stop();
fifoGame.sendNote("Offline dirty");
fifoPushOnSync = true;
fifoGame.start();
fifoHandler!.open();
fifoHandler!.message({
  t: "sync", seed: 1, engine: "eng", side: "US", steps: [], online: { US: true, USSR: false },
  note: { text: "Old server", updatedAt: 4 },
});
const fifoNoDoubleSendOnSync = fifoSent.length === 1 && fifoSent[0] === "Offline dirty";

// Cursor adjustment preserves caret relative to unchanged prefix/suffix instead of jumping to end.
const cursorAdjustOk = adjustCursorPosition("abc\ndef", "abc\ndef", 3) === 3
  && adjustCursorPosition("abc\ndef", "abc\ndef\nghi", 3) === 3
  && adjustCursorPosition("def", "abc\ndef", 1) === 5
  && adjustCursorPosition("alpha beta gamma", "alpha XYZ gamma", 12) === 11
  && adjustCursorPosition("alpha beta gamma", "alpha XYZ gamma", 8) === 8
  && adjustCursorPosition("alpha beta", "", 5) === 0;

// ---- last-move timestamp (`roomUpdated`, snapshot/sync `updated`, OnlineGame.updated) -------------
const snapUpdatedOk =
  roomUpdated(activeRoom) === "2026-12-18T10:00:00.000Z" &&
  snapshot(activeRoom, "US").updated === "2026-12-18T10:00:00.000Z" &&
  roomUpdated(resignedOldRoom) === "2026-12-02T12:00:00.000Z" &&
  snapshot(resignedOldRoom, "US").updated === "2026-12-02T12:00:00.000Z" &&
  roomUpdated(oldRoom) === "2026-11-28T04:00:00.000Z" &&
  snapshot(oldRoom, "US").updated === "2026-11-28T04:00:00.000Z";
const syncActive = syncMessage(activeRoom, "US", { US: "here", USSR: "offline" });
const syncUpdatedOk = syncActive.t === "sync" && syncActive.updated === "2026-12-18T10:00:00.000Z";
// Connecting / re-syncing without new moves preserves the relay's last-move timestamp; a move advances it.
const tsRelay = new MemoryRelay(888, probe.fingerprint);
tsRelay.data.created = "2026-12-10T00:00:00.000Z";
tsRelay.data.updated = "2026-12-12T15:30:00.000Z";
const tsPage = await page(tsRelay, "us-secret", "US");
tsPage.game.start();
tsRelay.pump();
const tsAfterConnect = tsPage.game.updated === "2026-12-12T15:30:00.000Z";
// Private note does not change last-move timestamp, nor does reconnecting.
tsPage.game.sendNote("checking board later");
tsRelay.pump();
tsPage.game.stop();
tsRelay.pump();
tsPage.game.start();
tsRelay.pump();
const tsStableOnRevisit = tsPage.game.updated === "2026-12-12T15:30:00.000Z";
// Live move updates OnlineGame.updated (and server `updated` wins when sent).
const liveUpdatedTime = "2026-12-14T09:45:00.000Z";
let capturedHandler: LinkHandlers | null = null;
const liveCheckGame = new OnlineGame(
  (h) => { capturedHandler = h; return { send() {}, close() {} }; },
  { steps: () => [], start() {}, apply: () => null, changed() {} },
);
liveCheckGame.start();
capturedHandler!.open();
capturedHandler!.message({
  t: "sync", seed: 1, engine: "eng", side: "US", steps: [],
  online: { US: true, USSR: false }, updated: "2026-12-12T15:30:00.000Z",
});
const tsSyncInit = liveCheckGame.updated === "2026-12-12T15:30:00.000Z";
capturedHandler!.message({ t: "moves", at: 0, steps: [[1, 2, 3, 4]], by: "USSR", updated: liveUpdatedTime });
const tsAfterMove = liveCheckGame.updated === liveUpdatedTime;
capturedHandler!.message({ t: "abandoned", by: "USSR", at: "2026-12-15T11:00:00.000Z", forfeit: true });
const tsAfterResign = liveCheckGame.updated === "2026-12-15T11:00:00.000Z";

const steps = relay.data.steps as WireStep[];
Object.assign(checks, {
  game_over: us.engine.isTerminal() && ussr.engine.isTerminal(),
  same_end: us.engine.saveJson() === ussr.engine.saveJson(),
  replay_same_end: replayWhy === null && probe.saveJson() === us.engine.saveJson(),
  same_result: JSON.stringify(us.session.result) === JSON.stringify(ussr.session.result),
  away_and_back: movedWhileAway >= 1,
  offline_moves_pushed: movedOffline >= 1,
  corruption_rebuilt: corrupted && rebuiltOnCorruption,
  other_side_never_decided: refusedForOtherSide === 0,
  rewind_rebuilt: rewound && rewindRebuilt,
  rewind_needs_current_length: staleRewindRefused,
  rewind_refuses_old_pages: oldPageRefused,
  sim_headlines_both_orders: simHeadlines >= 2 && ussrFirstHeadlines >= 1 && usFirstHeadlines >= 1,
  sim_headline_secrecy: headlineSecrecyOk,
  sim_headline_offline: offlineHeadlineOk,
  sim_headline_rewind_cleared: headlineRewindCleared,
  sim_headline_box4_gating: box4GatingOk,
  sim_headline_notified_after_reveal: simHeadlineNeedNotify && simHeadlineNotified,
  live_moves_sync_silent: liveMovesSyncSilent,
  live_moves_opponent: liveMovesOpponentOk && liveMovesOpponentCount > 10,
  live_moves_headline: liveMovesHeadlineOk && liveMovesHeadlineCount >= 1,
  notify_early_reschedules: notifyEarlyReschedules,
  notify_offline_sends_at_5s: notifyOfflineSendsAt5s,
  notify_probe_focused_cancels: staleIgnored && focusedCancel,
  notify_probe_multi_socket_waits: multiSocketWaitsThenCancels,
  notify_probe_unfocused_sends: unfocusedOnlySends,
  notify_probe_dead_socket_sends: deadSendsOnTimeout,
  notify_moved_before_5s_skips: movedBefore5sSkips,
  notify_headline_pick_skips: hlValidBeforePick && hlClearedAfterPick,
  notify_rewind_clears: rewindClearsNotify,
  notify_forfeit_sends: forfeitSends,
  notify_bad_here_rejected: badHereRejected,
  index_order_and_backfill: indexOrderOk,
  index_preserves_newer_updated: indexPreservesNewerUpdated,
  index_cap_evicts_oldest: indexCapOk,
  review_upload_and_dispatch: reviewLifecycleOk,
  notes_seat_secrecy: usNoteStored && ussrPrivateOk,
  notes_cross_device_sync: usSecondDeviceSync && usLiveCrossDevice,
  notes_offline_sync: noteOfflineSync,
  notes_clear_propagates: noteClearPropagates,
  notes_clamp_and_rewind: badNoteRejected && rewindPreservesNote,
  notes_local_reconcile: noteReconcileOk,
  notes_fifo_and_no_double_send: fifoDedupOk && fifoSuppressedStale && fifoSettledOk && fifoNoDoubleSendOnSync,
  notes_cursor_adjust: cursorAdjustOk,
  updated_snapshot_and_sync: snapUpdatedOk && syncUpdatedOk,
  updated_online_lifecycle: tsAfterConnect && tsStableOnRevisit && tsSyncInit && tsAfterMove && tsAfterResign,
});
console.log(JSON.stringify({ checks, steps: steps.length, moves, result: us.session.result, movedWhileAway, movedOffline }));

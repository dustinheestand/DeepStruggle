/**
 * One game room's rules, apart from the Durable Object that keeps it (index.ts), so they run under
 * node too (tests/web/js/online_play.ts).
 *
 * The room is the agreed list of steps. It does not run the engine and does not know whose turn
 * it is: each page refuses to move for the other side, and each page re-checks every step it is
 * sent by playing it. What the room guarantees is order: a step is appended only at the index the
 * room is at, so the list cannot fork.
 */
import {
  Abandoned, ClientMessage, HeadlineStatus, MAX_BATCH, MAX_NOTE, MAX_PLAYER_NOTE, MAX_STEPS, NextToMove, Presence,
  PushSubscriptionJSON, ReviewMeta, RoomSnapshot, SEAT_NAMES, Seat, SeatNote, ServerMessage, WireStep, isSeat,
  isWireStep, otherSeat, sameSteps,
} from "../../ui/src/game/online_protocol";

export interface RoomData {
  room: string;
  seed: number;
  /** The engine fingerprint of the page that made the room. */
  engine: string;
  created: string;
  /** ISO timestamp of the last move, abandon, or rewind (absent on older rooms before the index). */
  updated?: string;
  seats: Record<Seat, string>;
  steps: WireStep[];
  /** Each seat's phones to tell when it is that seat's move, with the seat's page to open. */
  push?: Partial<Record<Seat, PushTarget[]>>;
  /** Optional ntfy topic per seat (an alternative to Web Push on Android). */
  ntfy?: Partial<Record<Seat, NtfyTarget>>;
  /** Optional Discord webhook per seat (per-webhook rate limits, reliable mobile push). */
  discord?: Partial<Record<Seat, DiscordTarget>>;
  /** Set once a player abandons the game: no more moves, no more pushes. */
  abandoned?: Abandoned;
  /** How many times the game was taken back (rewindRoom or applyUndo). */
  rewinds?: number;
  /** Seat that triggered the most recent rewind/undo (keyed by `rewinds`), so racing opponent
   *  moves or reconnecting clients can be told why their move was rejected. */
  lastRewind?: { by: Seat; rewinds: number };
  /** Simultaneous headline picks held secret until both sides commit, then appended as [US, USSR]. */
  headline?: {
    at: number;
    picks: Partial<Record<Seat, WireStep>>;
  };
  /** Step length last notified by `{ t: "notify" }`, so a simultaneous reveal pushes at most once. */
  notifiedAt?: number;
  /** Next notification waiting out its 5-second delay or live in-app probe (cleared once sent or cancelled). */
  pendingNotify?: PendingNotify;
  /** Monotonic counter for `pendingNotify.id`, so stale `{ t: "here" }` replies never cancel a newer check. */
  notifySeq?: number;
  /** Post-game AI reviews stored in this room's SQLite table (`reviews_html`) or in flight. */
  reviews?: ReviewMeta;
  /** Private per-seat scratchpad notes (never sent to the other seat). */
  notes?: Partial<Record<Seat, SeatNote>>;
}

/** How long to wait after the other side moves before checking whether this seat is in the app. */
export const NOTIFY_DELAY_MS = 5_000;
/** How long to wait for visible sockets to answer `{ t: "check" }` before treating them as dead/unfocused. */
export const NOTIFY_PROBE_MS = 2_000;

export interface PendingNotify {
  /** Monotonic ID for matching `{ t: "here", id }` replies and socket probe tags. */
  id: number;
  side: Seat;
  body: string;
  /** `d.steps.length` when scheduled; any later move or rewind supersedes it. */
  at: number;
  /** True when reminding `side` to pick a pending simultaneous headline. */
  headline?: boolean;
  /** True when telling the winner about a resignation (`abandoned.forfeit`). */
  forfeit?: boolean;
  /** `"wait"`: waiting `NOTIFY_DELAY_MS`; `"probe"`: sent `{ t: "check", id }`, waiting up to `NOTIFY_PROBE_MS`. */
  stage: "wait" | "probe";
  /** Epoch ms when the current stage's alarm should fire. */
  dueAt: number;
}

export interface PushTarget {
  subscription: PushSubscriptionJSON;
  url: string;
}

export interface NtfyTarget {
  topic: string;
  url: string;
}

export interface DiscordTarget {
  webhook: string;
  url: string;
}

/** Most phones one seat keeps subscribed. */
export const MAX_PUSH_PER_SEAT = 4;

/** Add (or refresh) a seat's subscription, newest first. */
export function addPushTarget(d: RoomData, side: Seat, t: PushTarget): void {
  const list = (d.push ??= {})[side] ?? [];
  d.push[side] = [t, ...list.filter(x => x.subscription.endpoint !== t.subscription.endpoint)].slice(0, MAX_PUSH_PER_SEAT);
}

export function removePushTarget(d: RoomData, side: Seat, endpoint: string): void {
  const list = d.push?.[side];
  if (list) d.push![side] = list.filter(x => x.subscription.endpoint !== endpoint);
}

/** Set (or clear, when null) a seat's ntfy topic. */
export function setNtfyTarget(d: RoomData, side: Seat, t: NtfyTarget | null): void {
  if (!t) {
    if (d.ntfy) delete d.ntfy[side];
    return;
  }
  (d.ntfy ??= {})[side] = t;
}

/** Set (or clear, when null) a seat's Discord webhook. */
export function setDiscordTarget(d: RoomData, side: Seat, t: DiscordTarget | null): void {
  if (!t) {
    if (d.discord) delete d.discord[side];
    return;
  }
  (d.discord ??= {})[side] = t;
}

export type MoveResult =
  | { kind: "appended"; message: Extract<ServerMessage, { t: "moves" }> }
  /** The page's list is behind or ahead of the room's: send it the room's.
   *  `rewoundBy`: set when rejected because the other seat undid/rewound since `msg.rewinds`. */
  | { kind: "stale"; rewoundBy?: Seat }
  | { kind: "bad"; why: string };

/** The seat a secret opens, if any. */
export function seatOf(d: RoomData, secret: string | null): Seat | null {
  if (!secret) return null;
  for (const s of SEAT_NAMES) if (d.seats[s] === secret) return s;
  return null;
}

/** What `side` may know of a pending simultaneous headline (never the other seat's card). */
export function headlineFor(d: RoomData, side: Seat): HeadlineStatus | undefined {
  if (!d.headline || d.headline.at !== d.steps.length) return undefined;
  const mine = d.headline.picks[side];
  const otherPicked = !!d.headline.picks[otherSeat(side)];
  return mine || otherPicked ? { at: d.headline.at, ...(mine ? { mine } : {}), otherPicked } : undefined;
}

/** What `side` may read of its own private scratchpad note (never the other seat's). */
export function noteFor(d: RoomData, side: Seat): SeatNote | undefined {
  return d.notes?.[side];
}

/** ISO timestamp of the last move, abandon, or rewind (falls back to abandoned.at or created on older rooms). */
export function roomUpdated(d: RoomData): string {
  return d.updated ?? d.abandoned?.at ?? d.created;
}

export function syncMessage(d: RoomData, side: Seat, seen: Record<Seat, Presence>, rewoundBy?: Seat): ServerMessage {
  const headline = headlineFor(d, side);
  const note = noteFor(d, side);
  const lastBy = rewoundBy ?? (d.rewinds && d.lastRewind?.rewinds === d.rewinds ? d.lastRewind.by : undefined);
  return { t: "sync", seed: d.seed, engine: d.engine, side, steps: d.steps, online: onlineOf(seen), seen,
           updated: roomUpdated(d),
           ...(d.abandoned ? { abandoned: d.abandoned } : {}), ...(d.rewinds ? { rewinds: d.rewinds } : {}),
           ...(lastBy ? { rewoundBy: lastBy } : {}),
           ...(headline ? { headline } : {}), ...(d.reviews ? { reviews: d.reviews } : {}),
           ...(note ? { note } : {}) };
}

/** Connected at all, from the presences (what pages before `seen` read). */
export function onlineOf(seen: Record<Seat, Presence>): Record<Seat, boolean> {
  return { US: seen.US !== "offline", USSR: seen.USSR !== "offline" };
}

/** A seat's presence from its sockets: here if any is in front of its player, away if any is open. */
export function presenceOf(sockets: Array<{ side: Seat; visible: boolean }>): Record<Seat, Presence> {
  const seen: Record<Seat, Presence> = { US: "offline", USSR: "offline" };
  for (const s of sockets) {
    if (s.visible) seen[s.side] = "here";
    else if (seen[s.side] === "offline") seen[s.side] = "away";
  }
  return seen;
}

/** Notification body for a `NextToMove`. */
export function notifyBody(next: NextToMove): string {
  return next.note ? `${next.note} -- your move` : "Your move";
}

/** Schedule a notification for `opts.side` after `NOTIFY_DELAY_MS`, replacing any prior pending one. */
export function schedulePendingNotify(
  d: RoomData,
  opts: { side: Seat; body: string; headline?: boolean; forfeit?: boolean },
  now: number,
): PendingNotify | null {
  if (!opts.forfeit && d.abandoned) return null;
  const id = (d.notifySeq ?? 0) + 1;
  d.notifySeq = id;
  const p: PendingNotify = {
    id,
    side: opts.side,
    body: opts.body,
    at: d.steps.length,
    ...(opts.headline ? { headline: true } : {}),
    ...(opts.forfeit ? { forfeit: true } : {}),
    stage: "wait",
    dueAt: now + NOTIFY_DELAY_MS,
  };
  d.pendingNotify = p;
  return p;
}

/** Whether `p` still describes a move, headline, or resignation waiting on `p.side`. */
export function isPendingNotifyValid(d: RoomData, p: PendingNotify): boolean {
  if (p.forfeit) return !!d.abandoned?.forfeit;
  if (d.abandoned) return false;
  if (d.steps.length !== p.at) return false;
  if (p.headline && (!d.headline || d.headline.at !== p.at || !!d.headline.picks[p.side])) return false;
  return true;
}

export type NotifyAlarmAction =
  | { kind: "none" }
  | { kind: "reschedule"; dueAt: number }
  | { kind: "probe"; id: number; side: Seat; dueAt: number }
  | { kind: "send"; id: number; side: Seat; body: string };

/**
 * Advance `d.pendingNotify` when the Durable Object alarm fires:
 * - After `NOTIFY_DELAY_MS` (`stage: "wait"`): if `p.side` has no visible socket, send immediately;
 *   otherwise probe its visible sockets (`{ t: "check", id }`) and wait up to `NOTIFY_PROBE_MS`.
 * - After `NOTIFY_PROBE_MS` (`stage: "probe"`): no socket confirmed `here: true`, so send now.
 */
export function stepPendingNotifyAlarm(
  d: RoomData,
  now: number,
  hasTargets: boolean,
  hasVisibleSocket: boolean,
): NotifyAlarmAction {
  const p = d.pendingNotify;
  if (!p) return { kind: "none" };
  if (!isPendingNotifyValid(d, p) || !hasTargets) {
    delete d.pendingNotify;
    return { kind: "none" };
  }
  if (now < p.dueAt - 50) return { kind: "reschedule", dueAt: p.dueAt };
  if (p.stage === "wait") {
    if (!hasVisibleSocket) {
      delete d.pendingNotify;
      return { kind: "send", id: p.id, side: p.side, body: p.body };
    }
    p.stage = "probe";
    p.dueAt = now + NOTIFY_PROBE_MS;
    return { kind: "probe", id: p.id, side: p.side, dueAt: p.dueAt };
  }
  delete d.pendingNotify;
  return { kind: "send", id: p.id, side: p.side, body: p.body };
}

export type NotifyProbeAction =
  | { kind: "none" }
  | { kind: "cancel"; id: number; side: Seat }
  | { kind: "send"; id: number; side: Seat; body: string };

/** Handle a `{ t: "here", id, here }` reply (or a probed socket hiding/closing with `here: false`). */
export function handleNotifyProbeReply(
  d: RoomData,
  side: Seat,
  id: number,
  here: boolean,
  otherProbedRemaining: boolean,
): NotifyProbeAction {
  const p = d.pendingNotify;
  if (!p || p.stage !== "probe" || p.id !== id || p.side !== side) return { kind: "none" };
  if (!isPendingNotifyValid(d, p)) {
    delete d.pendingNotify;
    return { kind: "cancel", id: p.id, side: p.side };
  }
  if (here) {
    delete d.pendingNotify;
    return { kind: "cancel", id: p.id, side: p.side };
  }
  if (otherProbedRemaining) return { kind: "none" };
  delete d.pendingNotify;
  return { kind: "send", id: p.id, side: p.side, body: p.body };
}

export function snapshot(d: RoomData, side: Seat): RoomSnapshot {
  const headline = headlineFor(d, side);
  const note = noteFor(d, side);
  return { room: d.room, seed: d.seed, engine: d.engine, created: d.created, updated: roomUpdated(d), side, steps: d.steps,
           ...(d.abandoned ? { abandoned: d.abandoned } : {}), ...(d.rewinds ? { rewinds: d.rewinds } : {}),
           ...(headline ? { headline } : {}), ...(d.reviews ? { reviews: d.reviews } : {}),
           ...(note ? { note } : {}) };
}

function parseNext(v: unknown): NextToMove | null {
  if (typeof v !== "object" || v === null) return null;
  const n = v as Partial<NextToMove>;
  if (!isSeat(n.side) || typeof n.note !== "string") return null;
  return { side: n.side, note: n.note.slice(0, MAX_NOTE) };
}

/** Parse a page's message. */
export function parseClientMessage(raw: string): ClientMessage | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const m = v as Record<string, unknown>;
  if (m.t === "visible") return typeof m.visible === "boolean" ? { t: "visible", visible: m.visible } : null;
  if (m.t === "here") {
    return Number.isInteger(m.id) && (m.id as number) >= 0 && typeof m.here === "boolean"
      ? { t: "here", id: m.id as number, here: m.here }
      : null;
  }
  if (m.t === "activity") return { t: "activity" };
  if (m.t === "note") {
    return typeof m.text === "string" ? { t: "note", text: m.text.slice(0, MAX_PLAYER_NOTE) } : null;
  }
  if (m.t === "undo") {
    if (!Number.isInteger(m.from) || !Number.isInteger(m.to) || !Number.isInteger(m.rewinds)) return null;
    if ((m.from as number) < 0 || (m.to as number) < 0 || (m.rewinds as number) < 0) return null;
    if (m.headline !== undefined && typeof m.headline !== "boolean") return null;
    const headline = m.headline === true;
    if (headline ? m.to !== m.from : (m.to as number) >= (m.from as number)) return null;
    return {
      t: "undo",
      from: m.from as number,
      to: m.to as number,
      rewinds: m.rewinds as number,
      ...(headline ? { headline: true } : {}),
    };
  }
  if (m.t === "notify") {
    if (!Number.isInteger(m.at)) return null;
    const next = parseNext(m.next);
    return next ? { t: "notify", at: m.at as number, next } : null;
  }
  if (m.t === "headline") {
    if (!Number.isInteger(m.at) || !isWireStep(m.step)) return null;
    const msg: Extract<ClientMessage, { t: "headline" }> = { t: "headline", at: m.at as number, step: m.step };
    if (m.rewinds !== undefined) {
      if (!Number.isInteger(m.rewinds) || (m.rewinds as number) < 0) return null;
      msg.rewinds = m.rewinds as number;
    }
    if (m.next !== undefined) {
      const next = parseNext(m.next);
      if (!next) return null;
      msg.next = next;
    }
    return msg;
  }
  if (m.t !== "move" || !Number.isInteger(m.at) || !Array.isArray(m.steps)) return null;
  if (m.steps.length === 0 || m.steps.length > MAX_BATCH || !m.steps.every(isWireStep)) return null;
  const msg: ClientMessage = { t: "move", at: m.at as number, steps: m.steps as WireStep[] };
  if (m.rewinds !== undefined) {
    if (!Number.isInteger(m.rewinds) || (m.rewinds as number) < 0) return null;
    msg.rewinds = m.rewinds as number;
  }
  if (m.next !== undefined) {
    const next = parseNext(m.next);
    if (!next) return null;
    msg.next = next;
  }
  return msg;
}

/** Save `side`'s private scratchpad note (never visible to the other seat; allowed even after game end). */
export function applyNote(d: RoomData, text: string, side: Seat, now: number): SeatNote {
  const prev = d.notes?.[side]?.updatedAt ?? 0;
  const note: SeatNote = { text: text.slice(0, MAX_PLAYER_NOTE), updatedAt: Math.max(now, prev + 1) };
  (d.notes ??= {})[side] = note;
  return note;
}

/** Append `msg`'s steps if they start where the room is; changes `d` only when they do. */
export function applyMove(d: RoomData, msg: Extract<ClientMessage, { t: "move" }>, by: Seat): MoveResult {
  if (d.abandoned) return { kind: "bad", why: "the game was abandoned" };
  // A page from before a rewind: one that does not know of rewinds is refused outright (sent the
  // list, it would only send the same steps again); one that does is sent the list, and starts over.
  if ((msg.rewinds ?? 0) !== (d.rewinds ?? 0)) {
    if (msg.rewinds === undefined) return { kind: "bad", why: "the game was taken back: reload the page" };
    const rewoundBy = d.lastRewind && d.lastRewind.rewinds === d.rewinds && d.lastRewind.by !== by
      ? d.lastRewind.by : undefined;
    return { kind: "stale", ...(rewoundBy ? { rewoundBy } : {}) };
  }
  if (msg.at !== d.steps.length) return { kind: "stale" };
  if (d.steps.length + msg.steps.length > MAX_STEPS) return { kind: "bad", why: "the game is too long" };
  delete d.headline;
  d.steps.push(...msg.steps.map(s => [...s] as WireStep));
  return { kind: "appended", message: { t: "moves", at: msg.at, steps: msg.steps, by } };
}

export type HeadlineResult =
  | { kind: "waiting"; changed: boolean }
  | { kind: "resolved"; message: Extract<ServerMessage, { t: "moves" }> }
  | { kind: "stale"; rewoundBy?: Seat }
  | { kind: "bad"; why: string };

/** Record one seat's simultaneous headline pick. Held secret until both seats commit, then
 *  appended to `steps` as [US, USSR] in one atomic pair (matching the engine's order). */
export function applyHeadline(d: RoomData, msg: Extract<ClientMessage, { t: "headline" }>, by: Seat): HeadlineResult {
  if (d.abandoned) return { kind: "bad", why: "the game was abandoned" };
  if ((msg.rewinds ?? 0) !== (d.rewinds ?? 0)) {
    if (msg.rewinds === undefined) return { kind: "bad", why: "the game was taken back: reload the page" };
    const rewoundBy = d.lastRewind && d.lastRewind.rewinds === d.rewinds && d.lastRewind.by !== by
      ? d.lastRewind.by : undefined;
    return { kind: "stale", ...(rewoundBy ? { rewoundBy } : {}) };
  }
  if (msg.at !== d.steps.length) return { kind: "stale" };
  if (d.steps.length + 2 > MAX_STEPS) return { kind: "bad", why: "the game is too long" };
  if (!d.headline || d.headline.at !== msg.at) d.headline = { at: msg.at, picks: {} };
  const existing = d.headline.picks[by];
  if (existing) {
    return sameSteps([existing], [msg.step]) ? { kind: "waiting", changed: false } : { kind: "stale" };
  }
  d.headline.picks[by] = [...msg.step] as WireStep;
  if (d.headline.picks.US && d.headline.picks.USSR) {
    const steps: WireStep[] = [d.headline.picks.US, d.headline.picks.USSR];
    delete d.headline;
    d.steps.push(...steps);
    return { kind: "resolved", message: { t: "moves", at: msg.at, steps, by } };
  }
  return { kind: "waiting", changed: true };
}

export type UndoResult =
  | { kind: "undone"; by: Seat }
  | { kind: "refused"; why: string; opponentMoved?: boolean };

/** Apply one seat's live undo request: cancel its waiting simultaneous headline (`headline: true`),
 *  or take back committed steps `from` -> `to`. Refused if the room was abandoned, already rewound,
 *  moved on (opponent acted), or if the opponent already picked a waiting simultaneous headline. */
export function applyUndo(d: RoomData, msg: Extract<ClientMessage, { t: "undo" }>, by: Seat): UndoResult {
  if (d.abandoned) return { kind: "refused", why: "the game was abandoned" };
  if (msg.rewinds !== (d.rewinds ?? 0)) {
    return { kind: "refused", why: "the game was already updated" };
  }
  const other = otherSeat(by);
  if (msg.headline) {
    if (msg.from !== d.steps.length) {
      return { kind: "refused", why: "headlines were already revealed", opponentMoved: true };
    }
    if (!d.headline || d.headline.at !== d.steps.length || !d.headline.picks[by]) {
      return { kind: "refused", why: "no pending headline to undo" };
    }
    if (d.headline.picks[other]) {
      return { kind: "refused", why: "headlines were already revealed", opponentMoved: true };
    }
    delete d.headline.picks[by];
    if (!d.headline.picks.US && !d.headline.picks.USSR) delete d.headline;
    delete d.pendingNotify;
    d.rewinds = (d.rewinds ?? 0) + 1;
    d.lastRewind = { by, rewinds: d.rewinds };
    return { kind: "undone", by };
  }
  if (msg.from !== d.steps.length) {
    return {
      kind: "refused",
      why: d.steps.length > msg.from ? `${other} already moved` : `the game has ${d.steps.length} steps, not ${msg.from}`,
      opponentMoved: d.steps.length > msg.from,
    };
  }
  if (d.headline && d.headline.at === d.steps.length && d.headline.picks[other]) {
    return { kind: "refused", why: `${other} already chose a headline`, opponentMoved: true };
  }
  if (msg.to < 0 || msg.to >= d.steps.length) {
    return { kind: "refused", why: `cannot undo to step ${msg.to}` };
  }
  d.steps = d.steps.slice(0, msg.to);
  delete d.headline;
  delete d.notifiedAt;
  delete d.pendingNotify;
  d.rewinds = (d.rewinds ?? 0) + 1;
  d.lastRewind = { by, rewinds: d.rewinds };
  return { kind: "undone", by };
}

/** Take the game back to its first `to` steps, if it has `from` now; changes `d` only then. Returns
 *  why not, or null. The pages are told by a fresh sync each, which carries the new count. */
export function rewindRoom(d: RoomData, to: unknown, from: unknown, by?: Seat): string | null {
  if (d.abandoned) return "the game was abandoned";
  if (!Number.isInteger(to) || !Number.isInteger(from)) return "to and from must be whole numbers";
  if (from !== d.steps.length) return `the game has ${d.steps.length} steps, not ${from}`;
  if ((to as number) < 0 || (to as number) >= d.steps.length) return `to must be from 0 to ${d.steps.length - 1}`;
  d.steps = d.steps.slice(0, to as number);
  delete d.headline;
  delete d.notifiedAt;
  delete d.pendingNotify;
  d.rewinds = (d.rewinds ?? 0) + 1;
  if (by) d.lastRewind = { by, rewinds: d.rewinds };
  else delete d.lastRewind;
  return null;
}

/** One entry in the relay's recent-rooms index (returned by `GET /rooms` with `INDEX_TOKEN`). */
export interface RoomIndexEntry {
  room: string;
  seed: number;
  engine: string;
  created: string;
  updated: string;
  steps: number;
  rewinds: number;
  abandoned?: Abandoned;
  seats: Record<Seat, string>;
}

/** Most recent rooms kept in the singleton index Durable Object. */
export const MAX_INDEX_ENTRIES = 200;

/** Summary of `d` for the recent-rooms index. Older rooms without `updated` fall back to
 *  `abandoned.at` or `created` so backfilling them on read never bumps them above newer games. */
export function roomIndexEntry(d: RoomData): RoomIndexEntry {
  return {
    room: d.room,
    seed: d.seed,
    engine: d.engine,
    created: d.created,
    updated: roomUpdated(d),
    steps: d.steps.length,
    rewinds: d.rewinds ?? 0,
    ...(d.abandoned ? { abandoned: d.abandoned } : {}),
    seats: { US: d.seats.US, USSR: d.seats.USSR },
  };
}

/** Insert or update `entry` in `list`, newest `updated` first, capped to `maxEntries`. */
export function upsertRoomIndex(
  list: readonly RoomIndexEntry[],
  entry: RoomIndexEntry,
  maxEntries = MAX_INDEX_ENTRIES,
): RoomIndexEntry[] {
  let prev: RoomIndexEntry | undefined;
  const rest: RoomIndexEntry[] = [];
  for (const item of list) {
    if (item.room === entry.room) prev = item;
    else rest.push(item);
  }
  const merged: RoomIndexEntry = prev && prev.updated > entry.updated
    ? { ...entry, updated: prev.updated }
    : { ...entry };
  rest.push(merged);
  rest.sort((a, b) =>
    b.updated.localeCompare(a.updated) || b.created.localeCompare(a.created) || a.room.localeCompare(b.room)
  );
  return rest.slice(0, Math.max(1, maxEntries));
}

/** How long a "pending" auto-review dispatch blocks duplicate triggers before a retry is allowed. */
export const REVIEW_PENDING_TTL_MS = 30 * 60_000;

/** Record an uploaded HTML review for `side`; marks `status: "ready"` once both sides are present
 *  (or when no auto-review was pending). Returns `{ reviews, justCompleted }` where `justCompleted`
 *  is true when this upload completed the pair for the first time. */
export function recordReviewUpload(
  prev: ReviewMeta | undefined,
  side: Seat,
  now: string,
): { reviews: ReviewMeta; justCompleted: boolean } {
  const hadBoth = !!(prev?.sides?.US && prev?.sides?.USSR);
  const sides: Partial<Record<Seat, string>> = { ...(prev?.sides ?? {}), [side]: now };
  const hasBoth = !!(sides.US && sides.USSR);
  const status: ReviewMeta["status"] = hasBoth ? "ready" : (prev?.status === "pending" ? "pending" : "ready");
  return {
    reviews: { sides, status, at: now },
    justCompleted: !hadBoth && hasBoth,
  };
}

/** Whether a new auto-review dispatch should proceed, or why it can be skipped as already done/in flight. */
export function reviewRequestDecision(
  prev: ReviewMeta | undefined,
  nowMs: number,
): "dispatch" | "ready" | "pending" {
  if (prev?.sides?.US && prev?.sides?.USSR) return "ready";
  if (prev?.status === "pending" && prev.at) {
    const age = nowMs - Date.parse(prev.at);
    if (Number.isFinite(age) && age >= 0 && age < REVIEW_PENDING_TTL_MS) return "pending";
  }
  return "dispatch";
}

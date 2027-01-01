/**
 * Playing a friend: two pages, one game, through the play relay (web/play_worker/).
 *
 * Each page runs the engine; the relay keeps the agreed list of steps (online_protocol.ts). This
 * page sends the steps its player makes and plays the steps the relay sends, and the dice agree
 * because they come from the shared seed. It never trusts its own list over the relay's: on every
 * (re)connect the relay sends its list, and the page extends its own, pushes what the relay is
 * missing (moves made while offline -- only the side to move can move, so nothing else can be
 * waiting), or, if the two have parted, plays the relay's list again from the seed.
 *
 * The transport is a `Connect` so a test can link two pages without a network.
 */
import {
  AbandonRequest, Abandoned, ClientMessage, CreateRoomRequest, CreateRoomResponse, DiscordRequest, DiscordTestRequest,
  HeadlineStatus, MAX_BATCH, MAX_PLAYER_NOTE, NextToMove, NtfyRequest, Presence, PushKeyResponse, PushTestRequest,
  PushTestResponse, ReviewMeta, RoomSnapshot, Seat, SeatNote, ServerMessage, SubscribeRequest, UnsubscribeRequest,
  WireStep, sameSteps,
} from "./online_protocol";

export interface Link {
  send(m: ClientMessage): void;
  close(): void;
}

export interface LinkHandlers {
  open(): void;
  message(m: ServerMessage): void;
  closed(): void;
}

export type Connect = (h: LinkHandlers) => Link;

/** Live steps appended from the relay while already synced (never fired for initial/reconnect sync). */
export interface LiveMovesEvent {
  /** 1-based inclusive range of newly applied steps in `steps()`. */
  from: number;
  to: number;
  /** Which seat sent this batch (for simultaneous headlines, whichever seat completed the pair). */
  by: Seat;
  /** True when this batch resolved a simultaneous headline pair. */
  resolvedHeadline: boolean;
}

/** What the page does for the online game. */
export interface OnlineHost {
  /** The steps of the game on the board. */
  steps(): WireStep[];
  /** A fresh game from `seed`, as `side` sees it. `engine`: the room maker's engine fingerprint. */
  start(seed: number, side: Seat, engine: string): void;
  /** Play `steps` after the last one; null, or why the engine refused one (nothing after it is played). */
  apply(steps: WireStep[]): string | null;
  /** The board, the status or the presence changed. */
  changed(): void;
  /** Live steps arrived and were applied while already synced (called right after `changed()`). */
  liveMoves?(info: LiveMovesEvent): void;
  /** How many of `steps()` may be sent: the rest are the player's still to confirm (play.html keeps a
   *  move it can take back until it is sent). All of them when absent. */
  pushable?(): number;
  /** Who moves once the steps being sent are in, and the move in a few words: the relay tells that
   *  player's phone. Asked once per send; null or absent, nobody is told. */
  next?(): NextToMove | null;
  /** The other player tapped something (play.html pulses). */
  activity?(by: Seat): void;
  /** Whether this page is currently open and focused in front of its player (live notification check). */
  inFront?(): boolean;
  /** This seat's private scratchpad note arrived from the relay (`fromSync` on connect/reconnect). */
  noteChanged?(note: SeatNote | null, fromSync: boolean): void;
  /** The other seat undid committed step(s) or a pending headline (live or while this page was away). */
  opponentUndid?(by: Seat, info: { hadLocalWork: boolean }): void;
  /** A move or headline submitted by this seat was rejected because the opponent undid their last turn. */
  moveRejectedByUndo?(by: Seat): void;
  /** This seat's own undo request was refused by the relay (e.g., opponent already moved). */
  undoRefused?(why: string, by?: Seat): void;
}

export type OnlineStatus = "connecting" | "online" | "offline" | "desync";

export type Reconcile =
  | { kind: "same" }
  /** The relay has more: play its steps from `from`. */
  | { kind: "extend"; from: number }
  /** This page has more: send its steps from `from`. */
  | { kind: "push"; from: number }
  | { kind: "rebuild" };

/** How this page's list stands against the relay's. */
export function reconcile(local: readonly WireStep[], relay: readonly WireStep[]): Reconcile {
  const n = Math.min(local.length, relay.length);
  if (!sameSteps(local.slice(0, n), relay.slice(0, n))) return { kind: "rebuild" };
  if (local.length === relay.length) return { kind: "same" };
  return local.length < relay.length ? { kind: "extend", from: local.length } : { kind: "push", from: relay.length };
}

const RETRY_MS = [500, 1000, 2000, 4000, 8000, 15000];

export class OnlineGame {
  status: OnlineStatus = "connecting";
  side: Seat | null = null;
  seed: number | null = null;
  engine = "";
  online: Record<Seat, boolean> = { US: false, USSR: false };
  /** Each seat's presence: here (page in front of its player), away, offline. */
  seen: Record<Seat, Presence> = { US: "offline", USSR: "offline" };
  /** Set once either player gave the game up: no more moves. */
  abandoned: Abandoned | null = null;
  /** ISO timestamp of the last move, abandon, or rewind, as reported by the relay. */
  updated: string | null = null;
  /** Post-game AI reviews stored on the relay (or currently generating). */
  reviews: ReviewMeta | null = null;
  /** This seat's private scratchpad note as last received from the relay. */
  note: SeatNote | null = null;
  /** Locally edited note text waiting for relay ack (re-sent on reconnect if edited offline). */
  private pendingNote: string | null = null;
  /** FIFO queue of note texts already transmitted on the current socket and awaiting their echo. */
  private inFlightNotes: string[] = [];
  /** Pending simultaneous headline at the current step count, if either seat has committed. */
  headline: HeadlineStatus | null = null;
  /** Simultaneous headline committed locally (including while offline), waiting for relay ack. */
  private queuedHeadline: { at: number; step: WireStep; next?: NextToMove } | null = null;
  /** This page is in front of its player (the relay's presence, and whether to notify). */
  private visible = typeof document === "undefined" ? true : document.visibilityState === "visible";
  private lastActivity = 0;
  /** Why the game stopped agreeing with the relay, when it did. */
  error = "";
  private link: Link | null = null;
  private connected = false;
  /** The relay has, or has been sent, this page's steps up to here. */
  private sent = 0;
  /** The relay has acknowledged (via sync or moves echo) steps up to here. */
  private acked = 0;
  /** An undo request is currently in flight to the relay. */
  undoPending = false;
  /** The rewind count of the relay's list this page's list was last brought into line with. */
  private rewinds = 0;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(private readonly connect: Connect, private readonly host: OnlineHost) {}

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.inFlightNotes = [];
    this.undoPending = false;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    const link = this.link;
    this.link = null;   // closed by us: no retry
    link?.close();
  }

  /**
   * Back in front of the player (the tab shown, the network back): reconnect now if not connected
   * -- or, with `force`, anyway: a phone may have let the connection die without saying so.
   */
  wake(force = false): void {
    if (this.stopped || (this.connected && !force)) return;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const link = this.link;
    this.link = null;   // replaced, not lost: no retry
    link?.close();
    this.open();
  }

  /** Send the steps the player has made that the relay does not have. Call after every move. */
  push(): void {
    if (!this.connected || !this.link || this.status === "desync") return;
    const local = this.host.steps();
    const limit = Math.min(local.length, this.host.pushable?.() ?? local.length);
    if (this.sent >= limit) return;
    // Who moves next is the position after every step being sent: told with the last batch
    // (omitted when a queued simultaneous headline immediately follows at this step).
    const next = limit === local.length && this.queuedHeadline?.at !== local.length ? this.host.next?.() ?? null : null;
    while (this.sent < limit) {
      const batch = local.slice(this.sent, Math.min(limit, this.sent + MAX_BATCH));
      const last = this.sent + batch.length >= limit;
      this.link.send({ t: "move", at: this.sent, steps: batch, rewinds: this.rewinds, ...(last && next ? { next } : {}) });
      this.sent += batch.length;
    }
  }

  /** Commit a simultaneous headline card: held secret on the relay until both seats pick, or
   *  re-sent on reconnect if committed while offline. */
  sendHeadline(at: number, step: WireStep, next?: NextToMove): void {
    if (this.status === "desync") return;
    this.queuedHeadline = { at, step, ...(next ? { next } : {}) };
    this.headline = { at, mine: step, otherPicked: this.headline?.at === at ? this.headline.otherPicked : false };
    this.pushHeadline();
  }

  private pushHeadline(): void {
    if (!this.connected || !this.link || this.status === "desync" || !this.queuedHeadline) return;
    if (this.queuedHeadline.at !== this.host.steps().length) {
      this.queuedHeadline = null;
      return;
    }
    const { at, step, next } = this.queuedHeadline;
    this.link.send({ t: "headline", at, step, rewinds: this.rewinds, ...(next ? { next } : {}) });
  }

  /** Whether this page is cleanly synced with the relay and ready to send a committed undo request. */
  canRequestUndo(): boolean {
    if (!this.connected || !this.link || this.status !== "online" || this.abandoned || this.undoPending) return false;
    if (this.queuedHeadline !== null) return false;
    const len = this.host.steps().length;
    return this.acked === len && this.sent === len;
  }

  /** Ask the relay to take back committed steps `from` -> `to` (or our waiting simultaneous headline
   *  when `headline` is true). Returns false if not currently synced or another undo is in flight. */
  sendUndo(from: number, to: number, headline = false): boolean {
    if (!this.canRequestUndo() || !this.link) return false;
    if (from !== this.host.steps().length) return false;
    if (headline ? to !== from : to < 0 || to >= from) return false;
    this.undoPending = true;
    this.link.send({
      t: "undo",
      from,
      to,
      rewinds: this.rewinds,
      ...(headline ? { headline: true } : {}),
    });
    this.host.changed();
    return true;
  }

  /** Save this seat's private scratchpad note on the relay (queued until reconnect if offline). */
  sendNote(text: string): void {
    const clean = text.slice(0, MAX_PLAYER_NOTE);
    this.pendingNote = clean;
    if (
      this.connected
      && this.inFlightNotes.length > 0
      && this.inFlightNotes[this.inFlightNotes.length - 1] === clean
    ) {
      return;
    }
    this.pushNote();
  }

  /** Whether a local note save is still queued or awaiting its relay echo. */
  hasPendingNote(): boolean {
    return this.pendingNote !== null || this.inFlightNotes.length > 0;
  }

  private pushNote(): void {
    if (!this.connected || !this.link || this.pendingNote === null) return;
    this.inFlightNotes.push(this.pendingNote);
    this.link.send({ t: "note", text: this.pendingNote });
  }

  /** The page came in front of its player, or went behind something. */
  setVisible(v: boolean): void {
    this.visible = v;
    if (this.connected) this.link?.send({ t: "visible", visible: v });
  }

  /** The player tapped something: the other page is told, at most every two seconds. */
  activity(): void {
    const now = Date.now();
    if (!this.connected || now - this.lastActivity < 2000) return;
    this.lastActivity = now;
    this.link?.send({ t: "activity" });
  }

  private setPresence(online: Record<Seat, boolean>, seen?: Record<Seat, Presence>): void {
    this.online = online;
    this.seen = seen ?? { US: online.US ? "here" : "offline", USSR: online.USSR ? "here" : "offline" };
  }

  private open(): void {
    this.status = "connecting";
    this.connected = false;
    let link: Link | null = null;
    const current = () => link !== null && this.link === link;
    link = this.connect({
      open: () => {
        if (!current()) return;
        this.retries = 0;
      },
      message: (m) => {
        if (current()) this.onMessage(m);
      },
      closed: () => {
        if (!current()) return;
        this.connected = false;
        this.inFlightNotes = [];
        this.undoPending = false;
        this.link = null;
        if (this.status !== "desync") this.status = "offline";
        this.setPresence({ US: false, USSR: false });
        this.host.changed();
        this.retry();
      },
    });
    this.link = link;
  }

  private retry(): void {
    if (this.stopped || this.retryTimer !== null) return;
    const ms = RETRY_MS[Math.min(this.retries++, RETRY_MS.length - 1)];
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped && this.link === null) this.open();
    }, ms);
  }

  /** The relay and this page disagree about a step: start over from its list. */
  private resync(): void {
    this.link?.close();
  }

  private fail(why: string): void {
    this.status = "desync";
    this.error = why;
    this.host.changed();
  }

  /** Whether this page is open and focused right now (for `{ t: "check" }` probes). */
  private isInFront(): boolean {
    if (this.host.inFront) return this.host.inFront();
    if (typeof document !== "undefined") {
      return document.visibilityState === "visible" && (typeof document.hasFocus !== "function" || document.hasFocus());
    }
    return this.visible;
  }

  private onMessage(m: ServerMessage): void {
    if (m.t === "check") {
      this.link?.send({ t: "here", id: m.id, here: this.isInFront() });
      return;
    }
    if (m.t === "presence") {
      this.setPresence(m.online, m.seen);
      this.host.changed();
      return;
    }
    if (m.t === "activity") {
      this.host.activity?.(m.by);
      return;
    }
    if (m.t === "abandoned") {
      this.abandoned = { by: m.by, at: m.at, ...(m.forfeit ? { forfeit: true } : {}) };
      this.updated = m.at;
      this.host.changed();
      return;
    }
    if (m.t === "headline") {
      if (m.headline.at === this.host.steps().length) {
        this.headline = m.headline;
        if (m.headline.mine && this.queuedHeadline?.at === m.headline.at) this.queuedHeadline = null;
        if (m.updated) this.updated = m.updated;
        this.host.changed();
      }
      return;
    }
    if (m.t === "reviews") {
      this.reviews = m.reviews;
      this.host.changed();
      return;
    }
    if (m.t === "note") {
      this.note = m.note;
      if (this.inFlightNotes.length > 0) {
        if (this.inFlightNotes[0] === m.note.text) {
          this.inFlightNotes.shift();
          if (this.inFlightNotes.length > 0) {
            // Newer local note sends are still in flight: ignore the stale echo.
            return;
          }
          if (this.pendingNote === m.note.text) {
            this.pendingNote = null;
          } else if (this.pendingNote !== null) {
            return;
          }
        } else {
          // Another device's note arrived ahead of our own in-flight send(s): ignore it until
          // our latest send is echoed back.
          return;
        }
      } else if (this.pendingNote !== null) {
        if (this.pendingNote === m.note.text) {
          this.pendingNote = null;
        } else {
          // A newer local edit is still pending: ignore the stale echo.
          return;
        }
      }
      this.host.noteChanged?.(this.note, false);
      return;
    }
    if (m.t === "error") {
      console.warn("play relay:", m.why);
      if (m.code === "opponent_undid" && m.by) {
        this.host.moveRejectedByUndo?.(m.by);
        return;
      }
      if (m.code === "undo_refused" || this.undoPending) {
        this.undoPending = false;
        this.host.changed();
        this.host.undoRefused?.(m.why, m.by);
        return;
      }
      return;
    }
    if (m.t === "sync") {
      const wasSyncedBefore = this.seed !== null;
      const hadQueuedHeadline = this.queuedHeadline !== null;
      const preSyncLen = this.host.steps().length;
      const hadLocalWork = wasSyncedBefore && (this.sent > this.acked || preSyncLen > this.acked || hadQueuedHeadline);
      this.connected = true;
      this.inFlightNotes = [];
      this.undoPending = false;
      this.status = "online";
      this.error = "";
      this.setPresence(m.online, m.seen);
      this.abandoned = m.abandoned ?? null;
      this.updated = m.updated ?? m.abandoned?.at ?? this.updated;
      this.reviews = m.reviews ?? null;
      this.note = m.note ?? null;
      if (this.pendingNote !== null && this.note?.text === this.pendingNote) {
        this.pendingNote = null;
      }
      if (!this.visible) this.link?.send({ t: "visible", visible: false });
      if (this.seed !== m.seed || this.side !== m.side) {
        this.seed = m.seed;
        this.side = m.side;
        this.engine = m.engine;
        this.host.start(m.seed, m.side, m.engine);
      }
      // Taken back since this page's list was made: steps beyond the relay's are the ones taken
      // back, not moves to send, so the page starts over from the relay's list.
      const rewound = wasSyncedBefore && (m.rewinds ?? 0) !== this.rewinds;
      this.rewinds = m.rewinds ?? 0;
      let r = reconcile(this.host.steps(), m.steps);
      if (rewound && r.kind === "push") r = { kind: "rebuild" };
      if (r.kind === "rebuild") {
        this.host.start(m.seed, m.side, m.engine);
      }
      if (r.kind === "rebuild" || r.kind === "extend") {
        const from = r.kind === "extend" ? r.from : 0;
        const why = this.host.apply(m.steps.slice(from));
        if (why) return this.fail(why);
      }
      this.sent = m.steps.length;
      this.acked = m.steps.length;
      const localLen = this.host.steps().length;
      this.headline = m.headline && m.headline.at === localLen ? m.headline : null;
      if (this.queuedHeadline) {
        if (rewound || this.queuedHeadline.at !== localLen || this.headline?.mine) {
          this.queuedHeadline = null;
        } else {
          this.headline = { at: localLen, mine: this.queuedHeadline.step, otherPicked: this.headline?.otherPicked ?? false };
        }
      }
      this.host.noteChanged?.(this.note, true);
      this.host.changed();
      if (rewound && m.rewoundBy && m.rewoundBy !== this.side) {
        this.host.opponentUndid?.(m.rewoundBy, { hadLocalWork });
      }
      this.push();
      this.pushHeadline();
      if (this.inFlightNotes.length === 0) this.pushNote();
      return;
    }
    // Moves: the other side's, or this page's own coming back.
    // Before this connection's sync, its list already holds them.
    if (m.t !== "moves" || this.status === "desync" || !this.connected) return;
    const local = this.host.steps();
    if (m.at > local.length) return this.resync();
    const overlap = Math.min(local.length - m.at, m.steps.length);
    if (!sameSteps(local.slice(m.at, m.at + overlap), m.steps.slice(0, overlap))) return this.resync();
    const headlineResolved = this.headline?.at === m.at || this.queuedHeadline?.at === m.at;
    const resolvedHeadline = headlineResolved && m.by === this.side;
    const rest = m.steps.slice(overlap);
    if (this.headline && this.headline.at < m.at + m.steps.length) this.headline = null;
    if (this.queuedHeadline && this.queuedHeadline.at < m.at + m.steps.length) this.queuedHeadline = null;
    if (rest.length) {
      const why = this.host.apply(rest);
      if (why) return this.fail(why);
    }
    this.sent = Math.max(this.sent, m.at + m.steps.length);
    this.acked = Math.max(this.acked, m.at + m.steps.length);
    this.updated = m.updated ?? new Date().toISOString();
    this.host.changed();
    if (rest.length) {
      this.host.liveMoves?.({
        from: m.at + overlap + 1,
        to: m.at + m.steps.length,
        by: m.by,
        resolvedHeadline: headlineResolved,
      });
    }
    // When our headline commit completed the pair, only now (after applying both cards) does the
    // page know who moves next: tell the relay so the other side gets pushed if it is their move.
    if (resolvedHeadline && rest.length > 0 && this.connected && this.link) {
      const next = this.host.next?.() ?? null;
      if (next && next.side !== this.side) this.link.send({ t: "notify", at: this.host.steps().length, next });
    }
  }
}

/** The relay over a WebSocket, with a keep-alive that notices a connection a phone let die. */
export function webSocketConnect(url: string): Connect {
  return (h) => {
    const ws = new WebSocket(url);
    let last = Date.now();
    let timer: ReturnType<typeof setInterval> | null = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== null) clearInterval(timer);
      h.closed();
    };
    ws.onopen = () => {
      last = Date.now();
      timer = setInterval(() => {
        if (Date.now() - last > 45_000) {
          ws.close();
          finish();
          return;
        }
        if (ws.readyState === WebSocket.OPEN) ws.send("ping");
      }, 15_000);
      h.open();
    };
    ws.onmessage = (e) => {
      last = Date.now();
      if (e.data === "pong" || typeof e.data !== "string") return;
      try {
        h.message(JSON.parse(e.data) as ServerMessage);
      } catch (err) {
        console.warn("play relay: unreadable message", err);
      }
    };
    ws.onclose = finish;
    ws.onerror = () => ws.close();
    return {
      send: (m) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
      },
      close: () => {
        ws.close();
        finish();
      },
    };
  };
}

/** The relay's WebSocket address for a seat. */
export function roomSocketUrl(endpoint: string, room: string, seat: string): string {
  const base = endpoint.replace(/\/+$/, "").replace(/^http/, "ws");
  return `${base}/rooms/${encodeURIComponent(room)}/ws?seat=${encodeURIComponent(seat)}`;
}

export function roomSnapshotUrl(endpoint: string, room: string, seat: string): string {
  return `${endpoint.replace(/\/+$/, "")}/rooms/${encodeURIComponent(room)}?seat=${encodeURIComponent(seat)}`;
}

/** URL of one side's stored post-game HTML review (served to either player via their seat secret). */
export function reviewUrl(endpoint: string, room: string, seat: string, side: Seat): string {
  return `${endpoint.replace(/\/+$/, "")}/rooms/${encodeURIComponent(room)}/review/${side}?seat=${encodeURIComponent(seat)}`;
}

/** Idempotently ask the relay to kick off the automatic post-game review workflow (once per room). */
export async function requestReview(endpoint: string, room: string, seat: string): Promise<{ status: string; error?: string }> {
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/rooms/${encodeURIComponent(room)}/review-request?seat=${encodeURIComponent(seat)}`, {
    method: "POST",
  });
  const body = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return { status: body.status ?? "unknown", ...(body.error ? { error: body.error } : {}) };
}

/** The relay refused the password for making rooms (HTTP 401). */
export class WrongPassword extends Error {}

export async function createRoom(endpoint: string, engine: string, password?: string): Promise<CreateRoomResponse> {
  const body: CreateRoomRequest = { engine, ...(password ? { password } : {}) };
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/rooms`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const reply = await res.json().catch(() => ({}));
  if (res.status === 401) throw new WrongPassword((reply as { error?: string }).error ?? "wrong password");
  if (!res.ok) throw new Error((reply as { error?: string }).error ?? `HTTP ${res.status}`);
  return reply as CreateRoomResponse;
}

const PASSWORD_KEY = "ts.play.password";

/**
 * Make a room, asking for the relay's password when it wants one: the password this browser last
 * used first, then the player's answer (remembered once it works). Null if the player gives up.
 * `ask` is the prompt, given whether the last password was refused.
 */
export async function createRoomAsking(endpoint: string, engine: string, ask: (refused: boolean) => string | null): Promise<CreateRoomResponse | null> {
  let password: string | undefined;
  try { password = localStorage.getItem(PASSWORD_KEY) ?? undefined; } catch { /* no storage */ }
  for (let refused = false; ; refused = true) {
    try {
      const r = await createRoom(endpoint, engine, password);
      try { if (password) localStorage.setItem(PASSWORD_KEY, password); } catch { /* no storage */ }
      return r;
    } catch (e) {
      if (!(e instanceof WrongPassword)) throw e;
      try { localStorage.removeItem(PASSWORD_KEY); } catch { /* no storage */ }
      const answer = ask(refused || password !== undefined);
      if (answer === null) return null;
      password = answer.trim();
    }
  }
}

/** The page's address for a seat of a room; `invite` (the maker's own link only) keeps the other seat's. */
export function seatLink(pageUrl: string, room: string, seat: string, invite?: string): string {
  const u = new URL(pageUrl);
  u.search = "";
  u.hash = "";
  u.searchParams.set("room", room);
  u.searchParams.set("seat", seat);
  if (invite) u.searchParams.set("invite", invite);
  return u.toString();
}

/** The relay's VAPID key, to subscribe with; null when the relay sends no pushes. */
export async function pushKey(endpoint: string): Promise<string | null> {
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/push-key`);
  if (!res.ok) return null;
  return ((await res.json()) as PushKeyResponse).key;
}

/** Tell the relay to push to this subscription when it is `seat`'s move in `room`. */
export async function subscribeSeat(endpoint: string, room: string, seat: string, body: SubscribeRequest): Promise<void> {
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/rooms/${encodeURIComponent(room)}/push?seat=${encodeURIComponent(seat)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
}

/** Tell the relay to stop pushing to one browser subscription for `seat` in `room`. */
export async function unsubscribeSeat(endpoint: string, room: string, seat: string, pushEndpoint: string): Promise<void> {
  const body: UnsubscribeRequest = { endpoint: pushEndpoint };
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/rooms/${encodeURIComponent(room)}/push-remove?seat=${encodeURIComponent(seat)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
}

/** Set (or clear, with empty `topic`) an ntfy topic for `seat` in `room`. */
export async function setNtfySeat(endpoint: string, room: string, seat: string, body: NtfyRequest): Promise<void> {
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/rooms/${encodeURIComponent(room)}/ntfy?seat=${encodeURIComponent(seat)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
}

/** Set (or clear, with empty `webhook`) a Discord webhook URL for `seat` in `room`. */
export async function setDiscordSeat(endpoint: string, room: string, seat: string, body: DiscordRequest): Promise<void> {
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/rooms/${encodeURIComponent(room)}/discord?seat=${encodeURIComponent(seat)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
}

/** Send a fixed test notification to a Discord webhook through the relay (setup before any game). */
export async function testDiscordWebhook(endpoint: string, webhook: string): Promise<PushTestResponse["sent"]> {
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/discord-test`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ webhook } satisfies DiscordTestRequest),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<PushTestResponse> & { error?: string };
  if (!res.ok || !body.sent) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body.sent;
}

/** Push a test notification to `seat`'s devices now: what each service said. */
export async function testPushSeat(endpoint: string, room: string, seat: string, channel?: PushTestRequest["channel"]): Promise<PushTestResponse["sent"]> {
  const init: RequestInit = channel
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channel } satisfies PushTestRequest) }
    : { method: "POST" };
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/rooms/${encodeURIComponent(room)}/push-test?seat=${encodeURIComponent(seat)}`, init);
  const body = (await res.json().catch(() => ({}))) as Partial<PushTestResponse> & { error?: string };
  if (!res.ok || !body.sent) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body.sent;
}

/** A seat's game as the relay keeps it (seed, steps, abandoned), for a list of games. */
export async function fetchRoom(endpoint: string, room: string, seat: string): Promise<RoomSnapshot> {
  const res = await fetch(roomSnapshotUrl(endpoint, room, seat));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as RoomSnapshot;
}

/** Give a game up: abandoned, both players' lists drop it; resigned (`forfeit`), the other side wins.
 *  The relay keeps its steps either way. */
export async function abandonRoom(endpoint: string, room: string, seat: string, forfeit = false): Promise<void> {
  const body: AbandonRequest = forfeit ? { forfeit: true } : {};
  const res = await fetch(`${endpoint.replace(/\/+$/, "")}/rooms/${encodeURIComponent(room)}/abandon?seat=${encodeURIComponent(seat)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

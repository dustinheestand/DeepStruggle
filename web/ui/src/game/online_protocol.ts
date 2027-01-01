/**
 * The wire protocol between the page (game/online.ts) and the play relay (web/play_worker/).
 *
 * A game between two people is a seed and the list of steps both have agreed on: each page runs
 * the engine itself, and the dice come from the seed through the engine's own PRNG, so a step is
 * just its MicroAction. The relay never runs the engine. It keeps the list, appends a step only
 * at the index it already has (so two pages cannot both write step n), and tells both pages.
 *
 * Imported by the Worker too: keep it free of anything but types and plain functions.
 */

export type Seat = "US" | "USSR";
export const SEAT_NAMES: readonly Seat[] = ["US", "USSR"];

/** One step: decision_type, primary_id, secondary_id, flags. */
export type WireStep = [number, number, number, number];

/** The most steps one game may hold (a game is about 500), and one message may add. */
export const MAX_STEPS = 6000;
export const MAX_BATCH = 16;

/** POST /rooms: the page making the room says which engine it runs, so the other can check, and
 *  gives the relay's password for making rooms (none needed when the relay has none). */
export interface CreateRoomRequest {
  engine: string;
  password?: string;
}

/** POST /rooms/<room>/abandon: `forfeit` resigns the game (the other side wins, and it stays in both
 *  lists as finished); without it the game is abandoned (both lists drop it). */
export interface AbandonRequest {
  forfeit?: boolean;
}

/** POST /rooms/<room>/rewind: take the game back to its first `to` steps -- only if it has `from` now,
 *  so a move made meanwhile is not lost unseen. Each rewind counts up the room's `rewinds`. */
export interface RewindRequest {
  to: number;
  from: number;
}

/** POST /rooms answers with the room and one secret per seat: the link a player opens. */
export interface CreateRoomResponse {
  room: string;
  seed: number;
  seats: Record<Seat, string>;
}

/** A simultaneous headline waiting for both seats before entering `steps` (US first, then USSR).
 *  Each seat sees only its own pick and whether the other side has committed (never the other's card). */
export interface HeadlineStatus {
  /** Step index (`steps.length`) this headline belongs to. */
  at: number;
  /** This seat's committed headline step, once picked. */
  mine?: WireStep;
  /** Whether the other seat has committed its headline. */
  otherPicked: boolean;
}

/** Status of post-game AI reviews stored in the room's Durable Object. */
export interface ReviewMeta {
  /** ISO timestamps of uploaded HTML reviews per side. */
  sides?: Partial<Record<Seat, string>>;
  /** Auto-review workflow status when triggered on game end. */
  status?: "pending" | "ready" | "error";
  /** ISO timestamp when status was last updated. */
  at?: string;
  /** Short failure message when status is "error". */
  error?: string;
}

/** Max length of a player's private per-seat game note (synced via the relay). */
export const MAX_PLAYER_NOTE = 4000;

/** One seat's private scratchpad note, stored per seat on the relay so it follows that player across devices. */
export interface SeatNote {
  text: string;
  /** Epoch ms when the relay last saved this note (strictly increasing per seat). */
  updatedAt: number;
}

/** GET /rooms/<room>?seat=<secret>: the game so far, for a download or a script. */
export interface RoomSnapshot {
  room: string;
  seed: number;
  engine: string;
  created: string;
  /** ISO timestamp of the last move, abandon, or rewind (falls back to abandoned.at or created on older rooms). */
  updated?: string;
  side: Seat;
  steps: WireStep[];
  abandoned?: Abandoned;
  /** How many times the game was taken back (POST /rewind); absent, never. */
  rewinds?: number;
  /** Pending simultaneous headline at `steps.length`, if either seat has picked. */
  headline?: HeadlineStatus;
  /** Post-game AI reviews uploaded for this room (HTML served at GET /rooms/<room>/review/<side>). */
  reviews?: ReviewMeta;
  /** This seat's private scratchpad note (never sent to the other seat). */
  note?: SeatNote;
}

/** A game one player gave up on, its steps kept: abandoned, it leaves both players' lists; resigned
 *  (`forfeit`), it is over and the other side has won. */
export interface Abandoned {
  by: Seat;
  at: string;
  forfeit?: boolean;
}

/** A seat's presence: its page open in front of its player, open behind something (a background
 *  tab, a locked phone), or not connected. */
export type Presence = "here" | "away" | "offline";

export type ServerMessage =
  /** On connecting, and again whenever the page's view of the list is out of date. */
  | { t: "sync"; seed: number; engine: string; side: Seat; steps: WireStep[]; online: Record<Seat, boolean>; seen?: Record<Seat, Presence>; abandoned?: Abandoned;
      /** ISO timestamp of the last move, abandon, or rewind (falls back to abandoned.at or created on older rooms). */
      updated?: string;
      /** The room's rewind count: a page whose list was made before a rewind starts over from this
       *  list instead of sending its own steps back. */
      rewinds?: number;
      /** Which seat triggered the room's latest rewind/undo (at `rewinds`), so the other seat can
       *  inform its player when a live or offline move was invalidated by an opponent's undo. */
      rewoundBy?: Seat;
      /** Pending simultaneous headline at `steps.length`, if either seat has picked. */
      headline?: HeadlineStatus;
      /** Post-game AI reviews uploaded or generating for this room. */
      reviews?: ReviewMeta;
      /** This seat's private scratchpad note (never sent to the other seat). */
      note?: SeatNote }
  /** Steps appended at `at`, by `by`: sent to both pages, so the mover's copy is its ack. */
  | { t: "moves"; at: number; steps: WireStep[]; by: Seat; updated?: string }
  /** One seat committed its simultaneous headline; the other side's card stays hidden on the relay. */
  | { t: "headline"; headline: HeadlineStatus; updated?: string }
  /** This seat's private scratchpad note was saved (sent only to this seat's own sockets). */
  | { t: "note"; note: SeatNote }
  /** Post-game AI review status changed (started generating, uploaded, or failed). */
  | { t: "reviews"; reviews: ReviewMeta }
  | { t: "presence"; online: Record<Seat, boolean>; seen?: Record<Seat, Presence> }
  /** Live check sent after the 5-second notification wait: the page answers `{ t: "here", id, here }`
   *  with whether it is open and focused right now. */
  | { t: "check"; id: number }
  /** The other player tapped something: no more than that (play.html shows a pulse). */
  | { t: "activity"; by: Seat }
  | ({ t: "abandoned" } & Abandoned)
  | { t: "error"; why: string; code?: "opponent_undid" | "undo_refused"; by?: Seat };

/** Who moves after a move, as the mover's page sees it: the relay waits 5 seconds and notifies
 *  that player unless a page of theirs confirms it is open and focused at that moment. `note`: the
 *  move in a few words. */
export interface NextToMove {
  side: Seat;
  note: string;
}

export type ClientMessage =
  /** `rewinds`: the rewind count of the list the steps were made on. The relay takes the steps only
   *  from a page on its own count: after a rewind, a page from before it (which does not send the
   *  count) cannot put the steps taken back back. */
  | { t: "move"; at: number; steps: WireStep[]; next?: NextToMove; rewinds?: number }
  /** Commit one seat's simultaneous headline card: held secret until both seats pick, then appended
   *  to `steps` as [US, USSR]. */
  | { t: "headline"; at: number; step: WireStep; next?: NextToMove; rewinds?: number }
  /** Tell the other seat's phones who moves after a simultaneous headline resolves (the relay does
   *  not run the engine, so the resolving page reports `next` once both cards are applied). */
  | { t: "notify"; at: number; next: NextToMove }
  /** The page is in front of its player, or not (a background tab, a locked phone). */
  | { t: "visible"; visible: boolean }
  /** Reply to `{ t: "check", id }`: whether this page is currently open and focused (`here`). */
  | { t: "here"; id: number; here: boolean }
  /** The player tapped something (throttled by the page); passed on to the other seat, not kept. */
  | { t: "activity" }
  /** Update this seat's private scratchpad note (stored on the relay and synced only to this seat). */
  | { t: "note"; text: string }
  /** Take back this seat's committed step(s) (`from` -> `to`) or waiting simultaneous headline
   *  (`headline: true`, `to === from`), only while the room is still at `from` and `rewinds`. */
  | { t: "undo"; from: number; to: number; rewinds: number; headline?: boolean };

/** A browser's push subscription (PushSubscription.toJSON()), and the seat's page to open from it. */
export interface PushSubscriptionJSON {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** POST /rooms/<room>/push?seat=<secret>. */
export interface SubscribeRequest {
  subscription: PushSubscriptionJSON;
  url: string;
}

/** POST /rooms/<room>/push-remove?seat=<secret>: drop one Web Push endpoint from this seat. */
export interface UnsubscribeRequest {
  endpoint: string;
}

/** POST /rooms/<room>/ntfy?seat=<secret>: set an ntfy topic for this seat, or clear it when
 *  `topic` is empty. */
export interface NtfyRequest {
  topic: string;
  url: string;
}

/** POST /rooms/<room>/discord?seat=<secret>: set a Discord webhook URL for this seat, or clear it
 *  when `webhook` is empty. */
export interface DiscordRequest {
  webhook: string;
  url: string;
}

/** POST /discord-test: send a fixed test message to a Discord webhook before any game exists on
 *  this device (Discord rejects direct browser fetch via CORS). */
export interface DiscordTestRequest {
  webhook: string;
}

/** POST /rooms/<room>/push-test?seat=<secret>: optional channel filter (absent: test all). */
export interface PushTestRequest {
  channel?: "web" | "ntfy" | "discord";
}

/** POST /rooms/<room>/push-test?seat=<secret>: what each of the seat's notification targets said
 *  to a test push (200/201: accepted; 404/410 on Web Push: the subscription is gone and dropped). */
export interface PushTestResponse {
  sent: Array<{ host: string; status: number; error?: string }>;
}

/** GET /push-key: the relay's VAPID public key, for PushManager.subscribe. */
export interface PushKeyResponse {
  key: string;
}

/** What a push carries to the service worker (web/ui/public/sw.js). */
export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  /** Shown even with that game open in front of its player (the test push); otherwise such a page
   *  has it on the board already and the phone drops it (sw.js). */
  always?: boolean;
}

export const MAX_NOTE = 140;

export function isWireStep(v: unknown): v is WireStep {
  return Array.isArray(v) && v.length === 4 &&
    v.every(x => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 0xffff);
}

export function isSeat(v: unknown): v is Seat {
  return v === "US" || v === "USSR";
}

export function otherSeat(s: Seat): Seat {
  return s === "US" ? "USSR" : "US";
}

export function sameSteps(a: readonly WireStep[], b: readonly WireStep[]): boolean {
  return a.length === b.length && a.every((s, i) => s.every((x, j) => x === b[i][j]));
}

const DISCORD_WEBHOOK_HOSTS = new Set(["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"]);
const DISCORD_WEBHOOK_PATH_RE = /^\/api(?:\/v\d{1,2})?\/webhooks\/(\d{17,22})\/([A-Za-z0-9._-]{32,128})\/?$/;
const DISCORD_SNOWFLAKE_RE = /^\d{17,22}$/;

/**
 * Validate and canonicalize a Discord webhook URL (optionally with `?thread_id=<snowflake>`).
 * Returns null for any non-Discord host, non-HTTPS scheme, extra query parameters, credentials,
 * fragment, or malformed ID/token, so the relay cannot be used as an SSRF proxy.
 */
export function normalizeDiscordWebhook(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 512) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.hash) return null;
  if (!DISCORD_WEBHOOK_HOSTS.has(u.hostname)) return null;
  const m = DISCORD_WEBHOOK_PATH_RE.exec(u.pathname);
  if (!m) return null;
  const [, id, token] = m;
  if (token.includes("..")) return null;
  let threadId: string | null = null;
  for (const [k, v] of u.searchParams.entries()) {
    if (k !== "thread_id" || threadId !== null || !DISCORD_SNOWFLAKE_RE.test(v)) return null;
    threadId = v;
  }
  return `https://${u.hostname}/api/webhooks/${id}/${token}${threadId ? `?thread_id=${threadId}` : ""}`;
}

export function isDiscordWebhook(v: unknown): v is string {
  return normalizeDiscordWebhook(v) !== null;
}

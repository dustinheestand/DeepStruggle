/**
 * The play relay's Worker (README.md): makes rooms and routes each page's connection to its
 * room's Durable Object, which keeps the game's steps and passes them between the two pages.
 *
 *   POST /rooms                      {engine, password} -> {room, seed, seats: {US, USSR}}
 *   GET  /rooms?limit=20             (Authorization: Bearer <INDEX_TOKEN>) -> {rooms: RoomIndexEntry[]}
 *   GET  /rooms/<room>?seat=<secret>                   -> the game so far (RoomSnapshot)
 *   GET  /rooms/<room>/ws?seat=<secret>  (WebSocket)   -> the live game (online_protocol.ts)
 *   POST /rooms/<room>/push?seat=<secret> {subscription, url} -> tell this phone when it is the seat's move
 *   POST /rooms/<room>/push-remove?seat=<secret> {endpoint}   -> stop telling this browser endpoint
 *   POST /rooms/<room>/ntfy?seat=<secret> {topic, url}        -> tell this ntfy topic when it is the seat's move (empty topic clears)
 *   POST /rooms/<room>/discord?seat=<secret> {webhook, url}   -> tell this Discord webhook when it is the seat's move (empty webhook clears)
 *   POST /rooms/<room>/push-test?seat=<secret> {channel?}     -> push to the seat's targets now; what each
 *                                                                service said (PushTestResponse)
 *   POST /discord-test {webhook}                              -> send a fixed test message to a Discord webhook (setup before any game)
 *   POST /rooms/<room>/abandon?seat=<secret> {forfeit?} -> give the game up: abandon it (both lists
 *                                                         drop it) or resign it (the other side wins)
 *   POST /rooms/<room>/rewind?seat=<secret> {to, from} -> take the game back to its first `to` steps
 *   POST /rooms/<room>/review-request?seat=<secret>    -> trigger GitHub Actions auto-review once per room
 *   PUT  /rooms/<room>/review/<US|USSR>                -> upload post-game HTML review (Authorization: Bearer <INDEX_TOKEN>)
 *   POST /rooms/<room>/review-status                   -> report review workflow status/error (Authorization: Bearer <INDEX_TOKEN>)
 *   GET  /rooms/<room>/review/<US|USSR>?seat=<secret>  -> serve stored post-game HTML review to either player
 *   GET  /push-key                                     -> the VAPID public key to subscribe with
 *   GET  /health
 */
import { DurableObject } from "cloudflare:workers";
import {
  AbandonRequest, CreateRoomRequest, CreateRoomResponse, DiscordRequest, DiscordTestRequest, NtfyRequest,
  PushKeyResponse, PushPayload, PushTestRequest, PushTestResponse, RewindRequest, SEAT_NAMES, Seat, ServerMessage,
  SubscribeRequest, UnsubscribeRequest, otherSeat,
} from "../../ui/src/game/online_protocol";
import {
  DiscordTarget, MAX_INDEX_ENTRIES, NtfyTarget, RoomData, RoomIndexEntry, addPushTarget, applyHeadline, applyMove,
  applyNote, applyUndo, handleNotifyProbeReply, headlineFor, notifyBody, onlineOf, parseClientMessage, presenceOf,
  recordReviewUpload, removePushTarget, reviewRequestDecision, rewindRoom, roomIndexEntry, schedulePendingNotify,
  seatOf, setDiscordTarget, setNtfyTarget, snapshot, stepPendingNotifyAlarm, syncMessage, upsertRoomIndex,
} from "./room";
import {
  DEFAULT_NTFY_ORIGIN, isNtfyTopic, isPushEndpoint, isSubscription, normalizeDiscordWebhook, sendDiscord, sendNtfy, sendPush,
} from "./push";

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  /** Comma-separated origins the page is served from; unset or "*": any. */
  ALLOWED_ORIGINS?: string;
  /** VAPID (RFC 8292): the public key (uncompressed point, base64url), its private JWK (a secret),
   *  and the contact the push services are given. Without them no Web Push is sent. */
  VAPID_PUBLIC?: string;
  VAPID_PRIVATE_JWK?: string;
  VAPID_SUBJECT?: string;
  /** Optional ntfy server origin (default: https://ntfy.sh; set "off" to disable ntfy). */
  NTFY_ORIGIN?: string;
  /** The password for making rooms (a secret): unset, anyone may make one. Joining and playing a
   *  room need only its seat's link. */
  CREATE_PASSWORD?: string;
  /** Optional Bearer token guarding `GET /rooms` and review uploads (`PUT /rooms/<room>/review/<side>`):
   *  unset, those endpoints return 404. */
  INDEX_TOKEN?: string;
  /** Optional GitHub repository (`owner/repo`) and workflow file for automatic post-game reviews. */
  GH_REPO?: string;
  GH_REVIEW_WORKFLOW?: string;
  /** Fine-grained GitHub PAT with `actions: write` on `GH_REPO` (a secret): unset, auto-dispatch is disabled. */
  GH_WORKFLOW_TOKEN?: string;
}

function ntfyOrigin(env: Env): string | null {
  const raw = env.NTFY_ORIGIN?.trim();
  if (raw === undefined) return DEFAULT_NTFY_ORIGIN;
  if (!raw || raw.toLowerCase() === "off") return null;
  return raw.replace(/\/+$/, "");
}

/** `a === b`, in time that does not depend on where they differ. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest("SHA-256", enc.encode(s))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

const ROOM_RE = /^[A-Za-z0-9_-]{16,32}$/;
/** Reserved singleton Durable Object name inside ROOMS holding the recent-rooms index (does not match ROOM_RE). */
const INDEX_DO_NAME = "__index__";
/** Max uncompressed HTML size accepted for one side's post-game review (1.5 MB; gzipped fits well within SQLite 2 MB/row). */
const MAX_REVIEW_HTML_BYTES = 1_500_000;
const REVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'";

async function gzipText(text: string): Promise<Uint8Array> {
  const stream = new Response(text).body!.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzipBuffer(raw: ArrayBuffer): Promise<ArrayBuffer> {
  const stream = new Response(raw).body!.pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

/** Verify `Authorization: Bearer <INDEX_TOKEN>`: returns an error Response, or null when authorized. */
async function requireIndexToken(req: Request, env: Env): Promise<Response | null> {
  if (!env.INDEX_TOKEN) return json({ error: "room index is disabled" }, 404, null);
  const auth = req.headers.get("Authorization") ?? "";
  const mAuth = auth.match(/^Bearer\s+(.+)$/i);
  const token = mAuth ? mAuth[1].trim() : "";
  if (!token || !(await sameSecret(token, env.INDEX_TOKEN))) {
    return json({ error: "unauthorized" }, 401, null);
  }
  return null;
}

function randomToken(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function origins(env: Env): string[] {
  return (env.ALLOWED_ORIGINS ?? "*").split(",").map(s => s.trim()).filter(Boolean);
}

function allowedOrigin(req: Request, env: Env): string | null {
  const origin = req.headers.get("Origin");
  const list = origins(env);
  if (list.includes("*")) return origin ?? "*";
  return origin && list.includes(origin) ? origin : null;
}

function json(body: unknown, status: number, origin: string | null): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const origin = allowedOrigin(req, env);
    if (req.method === "OPTIONS") {
      if (!origin) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
          "Vary": "Origin",
        },
      });
    }
    if (url.pathname === "/health") return json({ ok: true }, 200, origin);
    // A browser always names its page's origin on a POST and a WebSocket; anything else is refused.
    if (req.headers.get("Origin") !== null && !origin) return json({ error: "origin not allowed" }, 403, null);

    if (url.pathname === "/push-key" && req.method === "GET") {
      if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE_JWK) return json({ error: "no push here" }, 404, origin);
      const reply: PushKeyResponse = { key: env.VAPID_PUBLIC };
      return json(reply, 200, origin);
    }

    if (url.pathname === "/discord-test" && req.method === "POST") {
      if (!origin) return json({ error: "origin not allowed" }, 403, null);
      const body = await req.json().catch(() => null) as Partial<DiscordTestRequest> | null;
      const clean = normalizeDiscordWebhook(body?.webhook);
      if (!clean) return json({ error: "not a Discord webhook URL" }, 400, origin);
      const host = new URL(clean).host;
      try {
        const { status, error } = await sendDiscord(clean, "Test: notifications reach this channel");
        console.log(`discord test to ${host}: HTTP ${status}${error ? ` (${error})` : ""}`);
        const reply: PushTestResponse = { sent: [error ? { host, status, error } : { host, status }] };
        return json(reply, 200, origin);
      } catch (e) {
        console.warn("discord test failed:", e);
        const reply: PushTestResponse = { sent: [{ host, status: 0, error: String(e) }] };
        return json(reply, 200, origin);
      }
    }

    if (url.pathname === "/rooms" && req.method === "GET") {
      const denied = await requireIndexToken(req, env);
      if (denied) return denied;
      const rawLimit = Number(url.searchParams.get("limit") ?? "20");
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_INDEX_ENTRIES, Math.floor(rawLimit))) : 20;
      const rooms = await env.ROOMS.get(env.ROOMS.idFromName(INDEX_DO_NAME)).listIndex(limit);
      return json({ rooms }, 200, null);
    }

    if (url.pathname === "/rooms" && req.method === "POST") {
      if (!origin) return json({ error: "origin not allowed" }, 403, null);
      const body = await req.json().catch(() => null) as Partial<Record<keyof CreateRoomRequest, unknown>> | null;
      if (env.CREATE_PASSWORD) {
        const given = typeof body?.password === "string" ? body.password : "";
        if (!(await sameSecret(given, env.CREATE_PASSWORD))) {
          return json({ error: given ? "wrong password" : "a password is needed to make a game" }, 401, origin);
        }
      }
      const engine = typeof body?.engine === "string" ? body.engine.slice(0, 128) : "";
      const room = randomToken(12);
      const seed = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
      const seats = { US: randomToken(18), USSR: randomToken(18) };
      const now = new Date().toISOString();
      const data: RoomData = { room, seed, engine, created: now, updated: now, seats, steps: [] };
      await env.ROOMS.get(env.ROOMS.idFromName(room)).init(data);
      const reply: CreateRoomResponse = { room, seed, seats };
      return json(reply, 200, origin);
    }

    const m = url.pathname.match(/^\/rooms\/([^/]+)(\/ws|\/push|\/push-remove|\/push-test|\/ntfy|\/discord|\/abandon|\/rewind|\/review-request|\/review-status|\/review\/(?:US|USSR))?$/);
    if (m && ROOM_RE.test(m[1])) {
      const stub = env.ROOMS.get(env.ROOMS.idFromName(m[1]));
      const seat = url.searchParams.get("seat");
      if (m[2] === "/review-request" && req.method === "POST") {
        if (!origin) return json({ error: "origin not allowed" }, 403, null);
        const r = await stub.requestReview(seat);
        if (r.status === "not_found") return json({ error: "no such room or seat" }, 404, origin);
        if (r.status === "error") return json({ ok: false, status: "error", error: r.error }, 502, origin);
        return json({ ok: true, status: r.status }, 200, origin);
      }
      if (m[2] === "/review-status" && req.method === "POST") {
        const denied = await requireIndexToken(req, env);
        if (denied) return denied;
        const body = await req.json().catch(() => null) as { status?: unknown; error?: unknown } | null;
        if (!body || (body.status !== "pending" && body.status !== "error")) {
          return json({ error: "status must be pending or error" }, 400, null);
        }
        const errText = typeof body.error === "string" ? body.error.slice(0, 300) : undefined;
        const ok = await stub.setReviewStatus(body.status, errText);
        return ok ? json({ ok: true }, 200, null) : json({ error: "no such room" }, 404, null);
      }
      if (m[2]?.startsWith("/review/")) {
        const reviewSide = m[2].slice("/review/".length) as Seat;
        if (req.method === "PUT") {
          const denied = await requireIndexToken(req, env);
          if (denied) return denied;
          const htmlText = await req.text();
          if (!htmlText || htmlText.length > MAX_REVIEW_HTML_BYTES) {
            return json({ error: `review HTML must be 1..${MAX_REVIEW_HTML_BYTES} bytes` }, 400, null);
          }
          const notify = url.searchParams.get("notify") !== "0";
          const res = await stub.storeReview(reviewSide, htmlText, notify);
          if (!res) return json({ error: "no such room" }, 404, null);
          return json({ ok: true, reviews: res }, 200, null);
        }
        if (req.method === "GET") {
          const htmlBuf = await stub.readReview(seat, reviewSide);
          if (!htmlBuf) return json({ error: "no such review" }, 404, origin);
          return new Response(htmlBuf, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy": REVIEW_CSP,
            },
          });
        }
      }
      if (m[2] === "/ws" && req.method === "GET") {
        if (req.headers.get("Upgrade") !== "websocket") return json({ error: "expected a WebSocket" }, 426, origin);
        return stub.fetch(req);
      }
      if (m[2] === "/push" && req.method === "POST") {
        if (!origin) return json({ error: "origin not allowed" }, 403, null);
        const body = await req.json().catch(() => null) as SubscribeRequest | null;
        const why = body ? subscriptionProblem(body.subscription) ?? seatPageProblem(body.url, m[1], env) : "no JSON body";
        if (why || !body) {
          const host = (() => { try { return new URL(String(body?.subscription?.endpoint)).host; } catch { return "?"; } })();
          console.log(`subscribe refused: ${why} (endpoint host ${host})`);
          return json({ error: `not a push subscription for this room: ${why}` }, 400, origin);
        }
        const ok = await stub.subscribe(seat, { subscription: body.subscription, url: body.url });
        return ok ? json({ ok: true }, 200, origin) : json({ error: "no such room or seat" }, 404, origin);
      }
      if (m[2] === "/push-remove" && req.method === "POST") {
        if (!origin) return json({ error: "origin not allowed" }, 403, null);
        const body = await req.json().catch(() => null) as Partial<UnsubscribeRequest> | null;
        if (!body || typeof body.endpoint !== "string" || !body.endpoint) {
          return json({ error: "endpoint required" }, 400, origin);
        }
        const ok = await stub.unsubscribe(seat, body.endpoint);
        return ok ? json({ ok: true }, 200, origin) : json({ error: "no such room or seat" }, 404, origin);
      }
      if (m[2] === "/ntfy" && req.method === "POST") {
        if (!origin) return json({ error: "origin not allowed" }, 403, null);
        if (!ntfyOrigin(env)) return json({ error: "ntfy is disabled on this relay" }, 404, origin);
        const body = await req.json().catch(() => null) as Partial<NtfyRequest> | null;
        if (!body || typeof body.topic !== "string") return json({ error: "no JSON body" }, 400, origin);
        const topic = body.topic.trim();
        let target: NtfyTarget | null = null;
        if (topic) {
          if (!isNtfyTopic(topic)) return json({ error: "ntfy topic must be 1-64 letters, digits, hyphens or underscores" }, 400, origin);
          const why = seatPageProblem(body.url, m[1], env);
          if (why || typeof body.url !== "string") return json({ error: `not a valid page address for this room: ${why}` }, 400, origin);
          target = { topic, url: body.url };
        }
        const ok = await stub.setNtfy(seat, target);
        return ok ? json({ ok: true }, 200, origin) : json({ error: "no such room or seat" }, 404, origin);
      }
      if (m[2] === "/discord" && req.method === "POST") {
        if (!origin) return json({ error: "origin not allowed" }, 403, null);
        const body = await req.json().catch(() => null) as Partial<DiscordRequest> | null;
        if (!body || typeof body.webhook !== "string") return json({ error: "no JSON body" }, 400, origin);
        const raw = body.webhook.trim();
        let target: DiscordTarget | null = null;
        if (raw) {
          const clean = normalizeDiscordWebhook(raw);
          if (!clean) return json({ error: "not a Discord webhook URL" }, 400, origin);
          const why = seatPageProblem(body.url, m[1], env);
          if (why || typeof body.url !== "string") return json({ error: `not a valid page address for this room: ${why}` }, 400, origin);
          target = { webhook: clean, url: body.url };
        }
        const ok = await stub.setDiscord(seat, target);
        return ok ? json({ ok: true }, 200, origin) : json({ error: "no such room or seat" }, 404, origin);
      }
      if (m[2] === "/push-test" && req.method === "POST") {
        if (!origin) return json({ error: "origin not allowed" }, 403, null);
        const body = await req.json().catch(() => null) as PushTestRequest | null;
        const channel = body?.channel === "web" || body?.channel === "ntfy" || body?.channel === "discord" ? body.channel : undefined;
        if (channel === "web" && (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE_JWK)) return json({ error: "no push here" }, 404, origin);
        if (channel === "ntfy" && !ntfyOrigin(env)) return json({ error: "ntfy is disabled on this relay" }, 404, origin);
        const sent = await stub.testPush(seat, channel);
        if (!sent) return json({ error: "no such room or seat" }, 404, origin);
        const reply: PushTestResponse = { sent };
        return json(reply, 200, origin);
      }
      if (m[2] === "/abandon" && req.method === "POST") {
        if (!origin) return json({ error: "origin not allowed" }, 403, null);
        const body = await req.json().catch(() => null) as AbandonRequest | null;
        const ok = await stub.abandon(seat, body?.forfeit === true);
        return ok ? json({ ok: true }, 200, origin) : json({ error: "no such room or seat" }, 404, origin);
      }
      if (m[2] === "/rewind" && req.method === "POST") {
        const body = await req.json().catch(() => null) as Partial<Record<keyof RewindRequest, unknown>> | null;
        const r = await stub.rewind(seat, body?.to, body?.from);
        return r === null ? json({ ok: true }, 200, origin) : json({ error: r }, r === "no such room or seat" ? 404 : 409, origin);
      }
      if (!m[2] && req.method === "GET") {
        const snap = await stub.read(seat);
        return snap ? json(snap, 200, origin) : json({ error: "no such room or seat" }, 404, origin);
      }
    }
    return json({ error: "not found" }, 404, origin);
  },
};

/** Why a seat's page cannot be opened from a notification (it must be on the page's own origin and
 *  name this room), or null. */
function seatPageProblem(raw: unknown, room: string, env: Env): string | null {
  if (typeof raw !== "string" || raw.length > 600) return "the page address is missing or too long";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "the page address is not a URL";
  }
  const list = origins(env);
  if (!list.includes("*") && !list.includes(u.origin)) return `the page is not on an allowed origin (${u.origin})`;
  if (u.searchParams.get("room") !== room) return "the page address names another room";
  return null;
}

/** Why `v` is not a push subscription the relay may send to, or null. */
function subscriptionProblem(v: unknown): string | null {
  if (isSubscription(v)) return null;
  const s = v as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  if (!s || typeof s.endpoint !== "string") return "no endpoint";
  if (!isPushEndpoint(s.endpoint)) {
    try {
      return `the endpoint is not a known push service (${new URL(s.endpoint).host})`;
    } catch {
      return "the endpoint is not a URL";
    }
  }
  if (typeof s.keys?.p256dh !== "string" || typeof s.keys?.auth !== "string") return "the subscription has no keys";
  return "the subscription is malformed";
}

interface Attachment {
  side: Seat;
  /** The page is in front of its player (its last "visible"; a page that has said nothing is). */
  visible: boolean;
  /** Pending notification probe ID sent to this socket, cleared once answered. */
  probed?: number;
}

/** One game. Its sockets hibernate between moves, so an idle game costs nothing. */
export class Room extends DurableObject<Env> {
  private data: RoomData | null | undefined = undefined;
  /** Last index snapshot signature pushed from this DO instance, to avoid redundant index writes on reads. */
  private indexedSig = "";

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The page's keep-alive, answered without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private async load(): Promise<RoomData | null> {
    if (this.data === undefined) this.data = (await this.ctx.storage.get<RoomData>("room")) ?? null;
    return this.data;
  }

  private async save(): Promise<void> {
    if (this.data) await this.ctx.storage.put("room", this.data);
  }

  private async syncIndex(d: RoomData): Promise<void> {
    const entry = roomIndexEntry(d);
    const sig = `${entry.steps}:${entry.rewinds}:${entry.abandoned?.at ?? ""}:${entry.updated}`;
    if (this.indexedSig === sig) return;
    try {
      await this.env.ROOMS.get(this.env.ROOMS.idFromName(INDEX_DO_NAME)).upsertIndex(entry);
      this.indexedSig = sig;
    } catch (e) {
      console.warn("index upsert failed:", e);
    }
  }

  private touchIndex(d: RoomData): void {
    this.ctx.waitUntil(this.syncIndex(d));
  }

  /** Singleton index DO (`__index__`): upsert one room summary. */
  async upsertIndex(entry: RoomIndexEntry): Promise<void> {
    const cur = (await this.ctx.storage.get<RoomIndexEntry[]>("rooms_index")) ?? [];
    await this.ctx.storage.put("rooms_index", upsertRoomIndex(cur, entry));
  }

  /** Singleton index DO (`__index__`): return up to `limit` most recently updated rooms. */
  async listIndex(limit = 20): Promise<RoomIndexEntry[]> {
    const cur = (await this.ctx.storage.get<RoomIndexEntry[]>("rooms_index")) ?? [];
    const n = Math.max(1, Math.min(MAX_INDEX_ENTRIES, Math.floor(limit)));
    return cur.slice(0, n);
  }

  async init(d: RoomData): Promise<void> {
    if (await this.load()) throw new Error("room exists");
    this.data = d;
    await this.save();
    await this.syncIndex(d);
  }

  async read(secret: string | null) {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (d && side) this.touchIndex(d);
    return d && side ? snapshot(d, side) : null;
  }

  async subscribe(secret: string | null, target: { subscription: SubscribeRequest["subscription"]; url: string }): Promise<boolean> {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (!d || !side) return false;
    addPushTarget(d, side, target);
    await this.save();
    return true;
  }

  async unsubscribe(secret: string | null, endpoint: string): Promise<boolean> {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (!d || !side) return false;
    removePushTarget(d, side, endpoint);
    await this.save();
    return true;
  }

  async setNtfy(secret: string | null, target: NtfyTarget | null): Promise<boolean> {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (!d || !side) return false;
    setNtfyTarget(d, side, target);
    await this.save();
    return true;
  }

  async setDiscord(secret: string | null, target: DiscordTarget | null): Promise<boolean> {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (!d || !side) return false;
    setDiscordTarget(d, side, target);
    await this.save();
    return true;
  }

  /** A test push to the seat's targets, whether or not the game is in front of it (the page's
   *  notification check): what each service said, or null for no such seat. */
  async testPush(secret: string | null, channel?: "web" | "ntfy" | "discord"): Promise<PushTestResponse["sent"] | null> {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (!d || !side) return null;
    const text = channel === "discord" ? "Test: notifications reach this channel" : "Test: notifications reach this phone";
    return this.tell(d, side, text, true, channel);
  }

  /** Abandon the game, or resign it (`forfeit`): either way no more moves. A resignation is told to
   *  the other side's targets after the same 5-second wait if they are not in the app. */
  async abandon(secret: string | null, forfeit = false): Promise<boolean> {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (!d || !side) return false;
    if (!d.abandoned) {
      const hadPending = !!d.pendingNotify;
      delete d.pendingNotify;
      if (hadPending) this.clearProbeTags();
      const now = new Date().toISOString();
      d.abandoned = { by: side, at: now, ...(forfeit ? { forfeit: true } : {}) };
      d.updated = now;
      const winner = side === "US" ? "USSR" : "US";
      const dueAt = forfeit
        ? this.scheduleNotify(d, { side: winner, body: `${side} resigned -- ${winner} wins`, forfeit: true })
        : null;
      await this.save();
      await this.syncIndex(d);
      this.broadcast({ t: "abandoned", ...d.abandoned });
      await this.syncAlarm(dueAt, hadPending);
      if (forfeit) this.ctx.waitUntil(this.dispatchReview(d));
    }
    return true;
  }

  private ensureReviewsTable(): void {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS reviews_html (side TEXT PRIMARY KEY, body BLOB NOT NULL, gzipped INTEGER NOT NULL, created TEXT NOT NULL)"
    );
  }

  /** Store one side's self-contained HTML review (gzipped in SQLite) and notify both players once both sides are uploaded. */
  async storeReview(side: Seat, htmlText: string, notify = true) {
    const d = await this.load();
    if (!d) return null;
    this.ensureReviewsTable();
    const now = new Date().toISOString();
    const gz = await gzipText(htmlText);
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO reviews_html (side, body, gzipped, created) VALUES (?, ?, 1, ?)",
      side, gz, now,
    );
    const { reviews, justCompleted } = recordReviewUpload(d.reviews, side, now);
    d.reviews = reviews;
    await this.save();
    this.broadcast({ t: "reviews", reviews });
    if (notify && justCompleted) {
      for (const s of SEAT_NAMES) {
        if (this.hasTargets(d, s)) {
          this.ctx.waitUntil(this.tell(d, s, "Game review ready -- open the game to view").catch(e => console.warn("review notify:", e)));
        }
      }
    }
    return reviews;
  }

  /** Serve a stored HTML review to either player in this room. */
  async readReview(secret: string | null, side: Seat): Promise<ArrayBuffer | null> {
    const d = await this.load();
    const caller = d ? seatOf(d, secret) : null;
    if (!d || !caller) return null;
    this.ensureReviewsTable();
    const rows = this.ctx.storage.sql.exec<{ body: ArrayBuffer; gzipped: number }>(
      "SELECT body, gzipped FROM reviews_html WHERE side = ?",
      side,
    ).toArray();
    if (!rows.length) return null;
    const row = rows[0];
    return row.gzipped ? gunzipBuffer(row.body) : row.body;
  }

  /** Update auto-review workflow status (e.g. error reported by GitHub Actions). */
  async setReviewStatus(status: "pending" | "error", error?: string): Promise<boolean> {
    const d = await this.load();
    if (!d) return false;
    const now = new Date().toISOString();
    d.reviews = {
      ...(d.reviews?.sides ? { sides: d.reviews.sides } : {}),
      status,
      at: now,
      ...(status === "error" && error ? { error } : {}),
    };
    await this.save();
    this.broadcast({ t: "reviews", reviews: d.reviews });
    return true;
  }

  /** Idempotently trigger the GitHub Actions review workflow for this room (called on game end or Retry). */
  async requestReview(secret: string | null): Promise<{ status: "pending" | "ready" | "disabled" | "not_found" | "error"; error?: string }> {
    const d = await this.load();
    const caller = d ? seatOf(d, secret) : null;
    if (!d || !caller) return { status: "not_found" };
    return this.dispatchReview(d);
  }

  private async dispatchReview(d: RoomData): Promise<{ status: "pending" | "ready" | "disabled" | "error"; error?: string }> {
    const decision = reviewRequestDecision(d.reviews, Date.now());
    if (decision !== "dispatch") return { status: decision };
    const repo = this.env.GH_REPO?.trim();
    const token = this.env.GH_WORKFLOW_TOKEN?.trim();
    if (!repo || !token) return { status: "disabled" };
    const workflow = (this.env.GH_REVIEW_WORKFLOW?.trim() || "review_game.yml");
    const now = new Date().toISOString();
    // Mark pending before fetching so concurrent calls from both players cannot double-dispatch.
    d.reviews = { ...(d.reviews?.sides ? { sides: d.reviews.sides } : {}), status: "pending", at: now };
    await this.save();
    this.broadcast({ t: "reviews", reviews: d.reviews });
    try {
      const apiUrl = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Accept": "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "ts-play-relay",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify({ ref: "main", inputs: { room: d.room } }),
      });
      if (!res.ok) {
        const msg = `GitHub dispatch HTTP ${res.status}`;
        console.warn("review dispatch failed:", msg, await res.text().catch(() => ""));
        d.reviews = { ...(d.reviews?.sides ? { sides: d.reviews.sides } : {}), status: "error", at: new Date().toISOString(), error: msg };
        await this.save();
        this.broadcast({ t: "reviews", reviews: d.reviews });
        return { status: "error", error: msg };
      }
      return { status: "pending" };
    } catch (e) {
      const msg = e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200);
      console.warn("review dispatch error:", msg);
      d.reviews = { ...(d.reviews?.sides ? { sides: d.reviews.sides } : {}), status: "error", at: new Date().toISOString(), error: msg };
      await this.save();
      this.broadcast({ t: "reviews", reviews: d.reviews });
      return { status: "error", error: msg };
    }
  }

  /** Take the game back (rewindRoom), then send each page the list: null, or why not. */
  async rewind(secret: string | null, to: unknown, from: unknown): Promise<string | null> {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (!d || !side) return "no such room or seat";
    const hadPending = !!d.pendingNotify;
    const why = rewindRoom(d, to, from, side);
    if (why) return why;
    if (hadPending) this.clearProbeTags();
    d.updated = new Date().toISOString();
    await this.save();
    await this.syncIndex(d);
    await this.syncAlarm(null, hadPending);
    const seen = this.seen();
    for (const s of this.sockets()) this.send(s.ws, syncMessage(d, s.a.side, seen, side));
    return null;
  }

  private sockets(except?: WebSocket): Array<{ ws: WebSocket; a: Attachment }> {
    const out: Array<{ ws: WebSocket; a: Attachment }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a) out.push({ ws, a });
    }
    return out;
  }

  private seen(except?: WebSocket) {
    return presenceOf(this.sockets(except).map(s => ({ side: s.a.side, visible: s.a.visible !== false })));
  }

  private send(ws: WebSocket, m: ServerMessage): boolean {
    try {
      ws.send(JSON.stringify(m));
      return true;
    } catch {
      // Closing: its close handler tells the others.
      return false;
    }
  }

  private broadcast(m: ServerMessage, except?: WebSocket): void {
    const raw = JSON.stringify(m);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(raw);
      } catch {
        // Closing.
      }
    }
  }

  /** Tell every page the presences. `gone`: a socket closing, counted out and not told; `skip`: a
   *  socket counted but not told (the one just connected, which its sync told). */
  private presence(gone?: WebSocket, skip?: WebSocket): void {
    const seen = this.seen(gone);
    this.broadcast({ t: "presence", online: onlineOf(seen), seen }, gone ?? skip);
  }

  private hasTargets(d: RoomData, side: Seat): boolean {
    const env = this.env;
    const hasWeb = !!(env.VAPID_PUBLIC && env.VAPID_PRIVATE_JWK) && (d.push?.[side]?.length ?? 0) > 0;
    const hasDiscord = !!d.discord?.[side];
    const hasNtfy = !!ntfyOrigin(env) && !!d.ntfy?.[side];
    return hasWeb || hasDiscord || hasNtfy;
  }

  private scheduleNotify(d: RoomData, opts: { side: Seat; body: string; headline?: boolean; forfeit?: boolean }): number | null {
    if (!this.hasTargets(d, opts.side)) return null;
    return schedulePendingNotify(d, opts, Date.now())?.dueAt ?? null;
  }

  private async syncAlarm(dueAt: number | null, hadPending: boolean): Promise<void> {
    if (dueAt !== null) await this.ctx.storage.setAlarm(dueAt);
    else if (hadPending) await this.ctx.storage.deleteAlarm();
  }

  private clearProbeTags(id?: number): void {
    for (const s of this.sockets()) {
      if (s.a.probed !== undefined && (id === undefined || s.a.probed === id)) {
        s.ws.serializeAttachment({ side: s.a.side, visible: s.a.visible } satisfies Attachment);
      }
    }
  }

  private async finishProbe(d: RoomData, ws: WebSocket, side: Seat, id: number, here: boolean): Promise<void> {
    const otherProbed = this.sockets(ws).some(s => s.a.side === side && s.a.probed === id);
    const act = handleNotifyProbeReply(d, side, id, here, otherProbed);
    if (act.kind === "none") return;
    this.clearProbeTags(act.id);
    await this.save();
    await this.ctx.storage.deleteAlarm();
    if (act.kind === "cancel") {
      console.log(`not telling ${act.side}: confirmed in app`);
      return;
    }
    await this.tell(d, act.side, act.body);
  }

  async alarm(): Promise<void> {
    const d = await this.load();
    if (!d?.pendingNotify) return;
    const p = d.pendingNotify;
    const visibleSockets = p.stage === "wait"
      ? this.sockets().filter(s => s.a.side === p.side && s.a.visible !== false)
      : [];
    const act = stepPendingNotifyAlarm(d, Date.now(), this.hasTargets(d, p.side), visibleSockets.length > 0);
    if (act.kind === "none") {
      this.clearProbeTags();
      await this.save();
      return;
    }
    if (act.kind === "reschedule") {
      await this.ctx.storage.setAlarm(act.dueAt);
      return;
    }
    if (act.kind === "probe") {
      await this.save();
      await this.ctx.storage.setAlarm(act.dueAt);
      if (d.pendingNotify?.id !== act.id || d.pendingNotify.stage !== "probe") return;
      const candidates = this.sockets().filter(s => s.a.side === act.side && s.a.visible !== false);
      let sentAny = false;
      for (const s of candidates) {
        if (this.send(s.ws, { t: "check", id: act.id })) {
          s.ws.serializeAttachment({ side: s.a.side, visible: s.a.visible, probed: act.id } satisfies Attachment);
          sentAny = true;
        }
      }
      if (!sentAny) {
        const body = d.pendingNotify.body;
        delete d.pendingNotify;
        await this.save();
        await this.ctx.storage.deleteAlarm();
        await this.tell(d, act.side, body);
      }
      return;
    }
    this.clearProbeTags(act.id);
    await this.save();
    await this.tell(d, act.side, act.body);
  }

  async fetch(req: Request): Promise<Response> {
    const d = await this.load();
    const side = d ? seatOf(d, new URL(req.url).searchParams.get("seat")) : null;
    if (!d || !side) return new Response("no such room or seat", { status: 404 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [side]);
    const p = d.pendingNotify;
    const probing = !!(p && p.stage === "probe" && p.side === side);
    server.serializeAttachment({ side, visible: true, ...(probing ? { probed: p.id } : {}) } satisfies Attachment);
    server.send(JSON.stringify(syncMessage(d, side, this.seen())));
    if (probing) this.send(server, { t: "check", id: p.id });
    this.presence(undefined, server);
    this.touchIndex(d);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const d = await this.load();
    const a = ws.deserializeAttachment() as Attachment | null;
    if (!d || !a || !SEAT_NAMES.includes(a.side)) return;
    const msg = typeof raw === "string" ? parseClientMessage(raw) : null;
    if (!msg) {
      this.send(ws, { t: "error", why: "malformed message" });
      return;
    }
    if (msg.t === "visible") {
      const p = d.pendingNotify;
      const startProbe = !!(msg.visible && p && p.stage === "probe" && p.side === a.side && a.probed !== p.id);
      const probed = msg.visible ? (startProbe ? p.id : a.probed) : undefined;
      ws.serializeAttachment({ side: a.side, visible: msg.visible, ...(probed !== undefined ? { probed } : {}) } satisfies Attachment);
      this.presence();
      if (startProbe) this.send(ws, { t: "check", id: p.id });
      else if (!msg.visible && a.probed !== undefined) await this.finishProbe(d, ws, a.side, a.probed, false);
      return;
    }
    if (msg.t === "here") {
      if (a.probed === msg.id) ws.serializeAttachment({ side: a.side, visible: a.visible } satisfies Attachment);
      await this.finishProbe(d, ws, a.side, msg.id, msg.here);
      return;
    }
    if (msg.t === "activity") {
      for (const s of this.sockets()) if (s.a.side !== a.side) this.send(s.ws, { t: "activity", by: a.side });
      const p = d.pendingNotify;
      if (p && p.stage === "probe" && p.side === a.side) {
        await this.finishProbe(d, ws, a.side, p.id, true);
      }
      return;
    }
    if (msg.t === "note") {
      const note = applyNote(d, msg.text, a.side, Date.now());
      await this.save();
      for (const s of this.sockets()) {
        if (s.a.side === a.side) this.send(s.ws, { t: "note", note });
      }
      return;
    }
    if (msg.t === "notify") {
      if (!d.abandoned && msg.at === d.steps.length && msg.next.side !== a.side && (d.notifiedAt ?? -1) < msg.at) {
        const hadPending = !!d.pendingNotify;
        delete d.pendingNotify;
        if (hadPending) this.clearProbeTags();
        d.notifiedAt = msg.at;
        const dueAt = this.scheduleNotify(d, { side: msg.next.side, body: notifyBody(msg.next) });
        await this.save();
        await this.syncAlarm(dueAt, hadPending);
      }
      return;
    }
    if (msg.t === "undo") {
      const hadPending = !!d.pendingNotify;
      const r = applyUndo(d, msg, a.side);
      if (r.kind === "refused") {
        this.send(ws, {
          t: "error",
          why: r.why,
          code: "undo_refused",
          ...(r.opponentMoved ? { by: otherSeat(a.side) } : {}),
        });
        this.send(ws, syncMessage(d, a.side, this.seen()));
        return;
      }
      if (hadPending) this.clearProbeTags();
      const now = new Date().toISOString();
      d.updated = now;
      await this.save();
      await this.syncIndex(d);
      await this.syncAlarm(null, hadPending);
      const seen = this.seen();
      for (const s of this.sockets()) this.send(s.ws, syncMessage(d, s.a.side, seen, r.by));
      return;
    }
    if (msg.t === "headline") {
      const r = applyHeadline(d, msg, a.side);
      if (r.kind === "stale") {
        if (r.rewoundBy) {
          this.send(ws, { t: "error", why: `${r.rewoundBy} undid their last turn!`, code: "opponent_undid", by: r.rewoundBy });
        }
        this.send(ws, syncMessage(d, a.side, this.seen()));
        return;
      }
      if (r.kind === "bad") {
        this.send(ws, { t: "error", why: r.why });
        return;
      }
      const hadPending = !!d.pendingNotify;
      let dueAt: number | null = null;
      const updateAlarm = r.kind === "resolved" || r.changed;
      if (updateAlarm) {
        delete d.pendingNotify;
        if (hadPending) this.clearProbeTags();
        if (r.kind === "waiting" && msg.next && msg.next.side !== a.side) {
          dueAt = this.scheduleNotify(d, { side: msg.next.side, body: notifyBody(msg.next), headline: true });
        }
      }
      const now = updateAlarm ? new Date().toISOString() : undefined;
      if (now) d.updated = now;
      await this.save();
      if (r.kind === "resolved") {
        this.broadcast({ ...r.message, updated: now });
        this.touchIndex(d);
      } else {
        for (const s of this.sockets()) {
          const h = headlineFor(d, s.a.side);
          if (h) this.send(s.ws, { t: "headline", headline: h, ...(now ? { updated: now } : {}) });
        }
        if (now) this.touchIndex(d);
      }
      if (updateAlarm) await this.syncAlarm(dueAt, hadPending);
      return;
    }
    const r = applyMove(d, msg, a.side);
    if (r.kind === "stale") {
      if (r.rewoundBy) {
        this.send(ws, { t: "error", why: `${r.rewoundBy} undid their last turn!`, code: "opponent_undid", by: r.rewoundBy });
      }
      this.send(ws, syncMessage(d, a.side, this.seen()));
      return;
    }
    if (r.kind === "bad") {
      this.send(ws, { t: "error", why: r.why });
      return;
    }
    const hadPending = !!d.pendingNotify;
    delete d.pendingNotify;
    if (hadPending) this.clearProbeTags();
    let dueAt: number | null = null;
    if (msg.next && msg.next.side !== a.side) {
      d.notifiedAt = d.steps.length;
      dueAt = this.scheduleNotify(d, { side: msg.next.side, body: notifyBody(msg.next) });
    }
    const now = new Date().toISOString();
    d.updated = now;
    await this.save();
    this.broadcast({ ...r.message, updated: now });
    this.touchIndex(d);
    await this.syncAlarm(dueAt, hadPending);
  }

  /** Push `body` to `side`'s targets (Web Push, Discord webhook, and/or ntfy). `isTest` sets
   *  `always: true` on Web Push payloads so sw.js displays the test even when the game is focused. */
  private async tell(d: RoomData, side: Seat, body: string, isTest = false, channel?: "web" | "ntfy" | "discord"): Promise<PushTestResponse["sent"]> {
    const env = this.env;
    const hasVapid = !!(env.VAPID_PUBLIC && env.VAPID_PRIVATE_JWK);
    const targets = (channel === undefined || channel === "web") && hasVapid ? (d.push?.[side] ?? []) : [];
    const discord = channel === undefined || channel === "discord" ? d.discord?.[side] : undefined;
    const ntfyBase = channel === undefined || channel === "ntfy" ? ntfyOrigin(env) : null;
    const ntfy = ntfyBase ? d.ntfy?.[side] : undefined;
    console.log(`telling ${side}: ${targets.length} phone(s)${discord ? " + discord" : ""}${ntfy ? " + ntfy" : ""}`);
    if (!targets.length && !discord && !ntfy) return [];
    const jobs: Array<Promise<{ host: string; status: number; error?: string }>> = [];
    let changed = false;
    if (targets.length) {
      const vapid = {
        subject: env.VAPID_SUBJECT || "https://github.com/",
        publicKey: env.VAPID_PUBLIC!,
        privateJwk: JSON.parse(env.VAPID_PRIVATE_JWK!) as JsonWebKey,
      };
      for (const t of targets) {
        jobs.push((async () => {
          const host = new URL(t.subscription.endpoint).host;
          const payload: PushPayload = {
            title: "Twilight Struggle",
            body,
            url: t.url,
            tag: d.room,
            ...(isTest ? { always: true } : {}),
          };
          try {
            const status = await sendPush(t.subscription, payload, vapid);
            console.log(`push to ${host}: HTTP ${status}`);
            if (status === 404 || status === 410) {
              removePushTarget(d, side, t.subscription.endpoint);
              changed = true;
            }
            return { host, status };
          } catch (e) {
            console.warn("push failed:", e);
            return { host, status: 0, error: String(e) };
          }
        })());
      }
    }
    if (discord) {
      jobs.push((async () => {
        const host = new URL(discord.webhook).host;
        try {
          const { status, error } = await sendDiscord(discord.webhook, body, discord.url);
          console.log(`discord to ${host}: HTTP ${status}${error ? ` (${error})` : ""}`);
          if (status === 401 || status === 404) {
            setDiscordTarget(d, side, null);
            changed = true;
          }
          return error ? { host, status, error } : { host, status };
        } catch (e) {
          console.warn("discord failed:", e);
          return { host, status: 0, error: String(e) };
        }
      })());
    }
    if (ntfy && ntfyBase) {
      jobs.push((async () => {
        const host = new URL(ntfyBase).host;
        try {
          const { status, error } = await sendNtfy(ntfy.topic, "Twilight Struggle", body, ntfy.url, ntfyBase);
          console.log(`ntfy to ${host}: HTTP ${status}${error ? ` (${error})` : ""}`);
          return error ? { host, status, error } : { host, status };
        } catch (e) {
          console.warn("ntfy failed:", e);
          return { host, status: 0, error: String(e) };
        }
      })());
    }
    const sent = await Promise.all(jobs);
    if (changed) await this.save();
    return sent;
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const a = ws.deserializeAttachment() as Attachment | null;
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    this.presence(ws);
    if (a?.probed !== undefined) {
      const d = await this.load();
      if (d) await this.finishProbe(d, ws, a.side, a.probed, false);
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const a = ws.deserializeAttachment() as Attachment | null;
    this.presence(ws);
    if (a?.probed !== undefined) {
      const d = await this.load();
      if (d) await this.finishProbe(d, ws, a.side, a.probed, false);
    }
  }
}

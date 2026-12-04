/**
 * The play relay's Worker (README.md): makes rooms and routes each page's connection to its
 * room's Durable Object, which keeps the game's steps and passes them between the two pages.
 *
 *   POST /rooms                      {engine, password} -> {room, seed, seats: {US, USSR}}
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
 *   GET  /push-key                                     -> the VAPID public key to subscribe with
 *   GET  /health
 */
import { DurableObject } from "cloudflare:workers";
import {
  AbandonRequest, CreateRoomRequest, CreateRoomResponse, DiscordRequest, DiscordTestRequest, NextToMove, NtfyRequest,
  PushKeyResponse, PushPayload, PushTestRequest, PushTestResponse, RewindRequest, SEAT_NAMES, Seat, ServerMessage,
  SubscribeRequest, UnsubscribeRequest,
} from "../../ui/src/game/online_protocol";
import {
  DiscordTarget, NtfyTarget, RoomData, addPushTarget, applyHeadline, applyMove, headlineFor, inFrontOf, onlineOf,
  parseClientMessage, presenceOf, removePushTarget, rewindRoom, seatOf, setDiscordTarget, setNtfyTarget, snapshot,
  syncMessage,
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
      const data: RoomData = { room, seed, engine, created: new Date().toISOString(), seats, steps: [] };
      await env.ROOMS.get(env.ROOMS.idFromName(room)).init(data);
      const reply: CreateRoomResponse = { room, seed, seats };
      return json(reply, 200, origin);
    }

    const m = url.pathname.match(/^\/rooms\/([^/]+)(\/ws|\/push|\/push-remove|\/push-test|\/ntfy|\/discord|\/abandon|\/rewind)?$/);
    if (m && ROOM_RE.test(m[1])) {
      const stub = env.ROOMS.get(env.ROOMS.idFromName(m[1]));
      const seat = url.searchParams.get("seat");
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
  /** When it last said anything (ms): a visible page silent for long is not taken to be watched. */
  at?: number;
}

/** One game. Its sockets hibernate between moves, so an idle game costs nothing. */
export class Room extends DurableObject<Env> {
  private data: RoomData | null | undefined = undefined;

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

  async init(d: RoomData): Promise<void> {
    if (await this.load()) throw new Error("room exists");
    this.data = d;
    await this.save();
  }

  async read(secret: string | null) {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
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
   *  the other side's phones as well. */
  async abandon(secret: string | null, forfeit = false): Promise<boolean> {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (!d || !side) return false;
    if (!d.abandoned) {
      d.abandoned = { by: side, at: new Date().toISOString(), ...(forfeit ? { forfeit: true } : {}) };
      await this.save();
      this.broadcast({ t: "abandoned", ...d.abandoned });
      const winner = side === "US" ? "USSR" : "US";
      if (forfeit) await this.tell(d, winner, `${side} resigned -- ${winner} wins`);
    }
    return true;
  }

  /** Take the game back (rewindRoom), then send each page the list: null, or why not. */
  async rewind(secret: string | null, to: unknown, from: unknown): Promise<string | null> {
    const d = await this.load();
    const side = d ? seatOf(d, secret) : null;
    if (!d || !side) return "no such room or seat";
    const why = rewindRoom(d, to, from);
    if (why) return why;
    await this.save();
    const seen = this.seen();
    for (const s of this.sockets()) this.send(s.ws, syncMessage(d, s.a.side, seen));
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

  private send(ws: WebSocket, m: ServerMessage): void {
    try {
      ws.send(JSON.stringify(m));
    } catch {
      // Closing: its close handler tells the others.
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

  async fetch(req: Request): Promise<Response> {
    const d = await this.load();
    const side = d ? seatOf(d, new URL(req.url).searchParams.get("seat")) : null;
    if (!d || !side) return new Response("no such room or seat", { status: 404 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [side]);
    server.serializeAttachment({ side, visible: true, at: Date.now() } satisfies Attachment);
    server.send(JSON.stringify(syncMessage(d, side, this.seen())));
    this.presence(undefined, server);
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
    ws.serializeAttachment({ ...a, ...(msg.t === "visible" ? { visible: msg.visible } : {}), at: Date.now() } satisfies Attachment);
    if (msg.t === "visible") {
      this.presence();
      return;
    }
    if (msg.t === "activity") {
      for (const s of this.sockets()) if (s.a.side !== a.side) this.send(s.ws, { t: "activity", by: a.side });
      return;
    }
    if (msg.t === "notify") {
      if (!d.abandoned && msg.at === d.steps.length && msg.next.side !== a.side && (d.notifiedAt ?? -1) < msg.at) {
        d.notifiedAt = msg.at;
        await this.save();
        await this.notify(d, msg.next);
      }
      return;
    }
    if (msg.t === "headline") {
      const r = applyHeadline(d, msg, a.side);
      if (r.kind === "stale") {
        this.send(ws, syncMessage(d, a.side, this.seen()));
        return;
      }
      if (r.kind === "bad") {
        this.send(ws, { t: "error", why: r.why });
        return;
      }
      await this.save();
      if (r.kind === "resolved") {
        this.broadcast(r.message);
      } else {
        for (const s of this.sockets()) {
          const h = headlineFor(d, s.a.side);
          if (h) this.send(s.ws, { t: "headline", headline: h });
        }
        if (r.changed && msg.next && msg.next.side !== a.side) await this.notify(d, msg.next);
      }
      return;
    }
    const r = applyMove(d, msg, a.side);
    if (r.kind === "stale") {
      this.send(ws, syncMessage(d, a.side, this.seen()));
      return;
    }
    if (r.kind === "bad") {
      this.send(ws, { t: "error", why: r.why });
      return;
    }
    if (msg.next && msg.next.side !== a.side) d.notifiedAt = d.steps.length;
    await this.save();
    this.broadcast(r.message);
    if (msg.next && msg.next.side !== a.side) await this.notify(d, msg.next);
  }

  /** It is `next.side`'s move: tell its phones, unless it has the game in front of it (`inFrontOf`). */
  private async notify(d: RoomData, next: NextToMove): Promise<void> {
    if (d.abandoned) return;
    await this.tell(d, next.side, next.note ? `${next.note} -- your move` : "Your move");
  }

  /** Push `body` to `side`'s targets (Web Push, Discord webhook, and/or ntfy), unless it has the
   *  game in front of it (`always`: even so). What each service said. */
  private async tell(d: RoomData, side: Seat, body: string, always = false, channel?: "web" | "ntfy" | "discord"): Promise<PushTestResponse["sent"]> {
    const env = this.env;
    const hasVapid = !!(env.VAPID_PUBLIC && env.VAPID_PRIVATE_JWK);
    const targets = (channel === undefined || channel === "web") && hasVapid ? (d.push?.[side] ?? []) : [];
    const discord = channel === undefined || channel === "discord" ? d.discord?.[side] : undefined;
    const ntfyBase = channel === undefined || channel === "ntfy" ? ntfyOrigin(env) : null;
    const ntfy = ntfyBase ? d.ntfy?.[side] : undefined;
    if (!always && inFrontOf(this.sockets().map(s => ({ side: s.a.side, visible: s.a.visible !== false, at: s.a.at })), side, Date.now())) {
      console.log(`not telling ${side}: a page of it is in front of its player`);
      return [];
    }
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
            ...(always ? { always: true } : {}),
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
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    this.presence(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.presence(ws);
  }
}

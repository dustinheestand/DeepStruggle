// Bundled by tests/web/test_play_push.py: the relay's Web Push, Discord webhook, and ntfy helpers (web/play_worker/src/push.ts, room.ts), under node.
//   node play_push.mjs <public dir>
// Encryption reproduces RFC 8291 Appendix A byte for byte; a VAPID token verifies with its public key
// and names the push service's origin; only push services are accepted as endpoints; Discord webhooks
// allow only official Discord webhook URLs and suppress embeds/mentions; ntfy topics reject path/URL
// injection; room targets set/replace/clear cleanly.
import {
  b64url, discordPayload, encryptPayload, isDiscordWebhook, isNtfyTopic, isPushEndpoint, normalizeDiscordWebhook,
  ntfyPayload, senderKeyFrom, unb64url, vapidAuthorization,
} from "../../../web/play_worker/src/push";
import { RoomData, setDiscordTarget, setNtfyTarget } from "../../../web/play_worker/src/room";

const A = {
  plaintext: "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  header: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ciphertext: "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
};

const sender = await senderKeyFrom(unb64url(A.asPrivate), unb64url(A.asPublic));
const body = await encryptPayload(A.uaPublic, A.auth, unb64url(A.plaintext), { salt: unb64url(A.salt), sender });
const want = new Uint8Array([...unb64url(A.header), ...unb64url(A.ciphertext)]);

// VAPID: a fresh key, a token for an FCM endpoint, verified with the public half.
const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
const pub = b64url(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey) as ArrayBuffer));
const auth = await vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", "https://example.org/", pub, jwk, 1_000_000);
const m = auth.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/)!;
const verified = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, kp.publicKey, unb64url(m[3]),
                                           new TextEncoder().encode(`${m[1]}.${m[2]}`));
const claims = JSON.parse(new TextDecoder().decode(unb64url(m[2])));

// ntfy: topic validation, JSON payload shape (high priority for Android Doze wakeup), and room target storage.
const ntfyTopicsOk =
  isNtfyTopic("ts-AbC123_xyz") &&
  isNtfyTopic("a".repeat(64)) &&
  !isNtfyTopic("") &&
  !isNtfyTopic("a".repeat(65)) &&
  !isNtfyTopic("foo/bar") &&
  !isNtfyTopic("../etc") &&
  !isNtfyTopic("has space") &&
  !isNtfyTopic("foo?bar=1") &&
  !isNtfyTopic("https://ntfy.sh/abc");
const np = ntfyPayload("ts-abc_123", "Twilight Struggle", "US played Marshall Plan -- your move", "https://example.org/play.html?room=r&seat=s");
const ntfyPayloadOk =
  np.topic === "ts-abc_123" &&
  np.title === "Twilight Struggle" &&
  np.message === "US played Marshall Plan -- your move" &&
  np.priority === 4 &&
  np.click === "https://example.org/play.html?room=r&seat=s";
const dummyRoom: RoomData = {
  room: "room123456789012", seed: 1, engine: "fp", created: "2026-01-01T00:00:00Z",
  seats: { US: "s1", USSR: "s2" }, steps: [],
};
setNtfyTarget(dummyRoom, "US", { topic: "ts-first", url: "https://example.org/play.html?room=r&seat=s1" });
const afterSet = dummyRoom.ntfy?.US?.topic === "ts-first";
setNtfyTarget(dummyRoom, "US", { topic: "ts-second", url: "https://example.org/play.html?room=r&seat=s1" });
const afterReplace = dummyRoom.ntfy?.US?.topic === "ts-second";
setNtfyTarget(dummyRoom, "US", null);
const afterClear = dummyRoom.ntfy?.US === undefined;

// Discord webhook: strict URL validation/canonicalization, payload shape (SUPPRESS_EMBEDS + no mentions), room target storage.
const tok = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcdef";
const validHook = `https://discord.com/api/webhooks/123456789012345678/${tok}`;
const discordUrlsOk =
  normalizeDiscordWebhook(`  ${validHook}/  `) === validHook &&
  normalizeDiscordWebhook(`https://discordapp.com/api/webhooks/123456789012345678/${tok}`) === `https://discordapp.com/api/webhooks/123456789012345678/${tok}` &&
  normalizeDiscordWebhook(`https://ptb.discord.com/api/v10/webhooks/123456789012345678/${tok}`) === `https://ptb.discord.com/api/webhooks/123456789012345678/${tok}` &&
  normalizeDiscordWebhook(`https://canary.discord.com/api/webhooks/123456789012345678/${tok}?thread_id=987654321098765432`) ===
    `https://canary.discord.com/api/webhooks/123456789012345678/${tok}?thread_id=987654321098765432` &&
  isDiscordWebhook(validHook) &&
  !isDiscordWebhook("") &&
  !isDiscordWebhook(`http://discord.com/api/webhooks/123456789012345678/${tok}`) &&
  !isDiscordWebhook(`https://evil.discord.com/api/webhooks/123456789012345678/${tok}`) &&
  !isDiscordWebhook(`https://discord.com.evil.example/api/webhooks/123456789012345678/${tok}`) &&
  !isDiscordWebhook(`https://u:p@discord.com/api/webhooks/123456789012345678/${tok}`) &&
  !isDiscordWebhook(`https://discord.com:8443/api/webhooks/123456789012345678/${tok}`) &&
  !isDiscordWebhook(`https://discord.com/api/webhooks/12345/${tok}`) &&
  !isDiscordWebhook("https://discord.com/api/webhooks/123456789012345678/short") &&
  !isDiscordWebhook(`https://discord.com/api/webhooks/123456789012345678/AbCdEf..${tok}`) &&
  !isDiscordWebhook(`${validHook}?wait=true`) &&
  !isDiscordWebhook(`${validHook}?thread_id=abc`) &&
  !isDiscordWebhook(`${validHook}#frag`) &&
  !isDiscordWebhook("https://discord.com/api/channels/123456789012345678/messages");
const dpWithUrl = discordPayload("US played Marshall Plan -- your move", "https://example.org/play.html?room=r&seat=s");
const dpNoUrl = discordPayload("Test: notifications reach this channel");
const discordPayloadOk =
  dpWithUrl.username === "Twilight Struggle" &&
  dpWithUrl.content === "US played Marshall Plan -- your move\n[Open game](<https://example.org/play.html?room=r&seat=s>)" &&
  dpWithUrl.flags === 4 &&
  Array.isArray(dpWithUrl.allowed_mentions.parse) && dpWithUrl.allowed_mentions.parse.length === 0 &&
  dpNoUrl.content === "Test: notifications reach this channel" &&
  dpNoUrl.flags === 4;
const validHook2 = `https://discord.com/api/webhooks/987654321098765432/${tok}`;
setDiscordTarget(dummyRoom, "US", { webhook: validHook, url: "https://example.org/play.html?room=r&seat=s1" });
const discordAfterSet = dummyRoom.discord?.US?.webhook === validHook;
setDiscordTarget(dummyRoom, "US", { webhook: validHook2, url: "https://example.org/play.html?room=r&seat=s1" });
const discordAfterReplace = dummyRoom.discord?.US?.webhook === validHook2;
setDiscordTarget(dummyRoom, "US", null);
const discordAfterClear = dummyRoom.discord?.US === undefined;

const checks = {
  rfc8291_body: b64url(body) === b64url(want),
  vapid_signature: verified,
  vapid_audience: claims.aud === "https://fcm.googleapis.com" && claims.exp === 1_000_000 + 12 * 3600 && claims.sub === "https://example.org/",
  vapid_key: m[4] === pub,
  endpoints: isPushEndpoint("https://fcm.googleapis.com/fcm/send/x") && isPushEndpoint("https://web.push.apple.com/abc") && isPushEndpoint("https://jmt17.google.com/fcm/send/x") &&
    !isPushEndpoint("https://evilgoogle.com/x") && !isPushEndpoint("https://google.com.evil.example/x") &&
    isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x") && !isPushEndpoint("https://evil.example/push") &&
    !isPushEndpoint("http://fcm.googleapis.com/x") && !isPushEndpoint("https://fcm.googleapis.com.evil.example/x"),
  ntfy_topics: ntfyTopicsOk,
  ntfy_payload: ntfyPayloadOk,
  ntfy_room_target: afterSet && afterReplace && afterClear,
  discord_urls: discordUrlsOk,
  discord_payload: discordPayloadOk,
  discord_room_target: discordAfterSet && discordAfterReplace && discordAfterClear,
};
console.log(JSON.stringify({ checks, body: b64url(body) }));

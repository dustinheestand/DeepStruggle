# The play relay (`web/play_worker/`)

Two people playing each other, each in their own browser: on the phone page (`play.html`) or in
the workbench, which serve the same rooms. Each
page runs the engine itself. The game is a seed plus the list of steps both pages have agreed on,
and the dice come from the seed through the engine's PRNG, so the relay only passes steps around.
It never runs the engine. This Cloudflare Worker keeps one Durable Object per game, which holds that
list and pushes each new step to both pages over a WebSocket.

* `POST /rooms` `{engine, password}` → `{room, seed, seats: {US, USSR}}`: a new game. When the secret
  `CREATE_PASSWORD` is set, a request without it is refused (HTTP 401); the pages ask for it once
  and remember it. Each seat's secret is
  that player's link (`?room=<room>&seat=<secret>`). The maker's own link also carries
  `&invite=<the other secret>`, so the maker's page can show the invite again.
* `GET /rooms/<room>/ws?seat=<secret>`: the live game (`web/ui/src/game/online_protocol.ts`). On
  connect the relay sends `sync` (seed, side, every step, and any pending simultaneous headline);
  after that it sends `moves` (to both pages, so the mover's copy acts as its ack), `headline` and
  `presence`. A `move` is appended only at the index the room is at. Otherwise the relay answers
  with a fresh `sync`, and the page reconciles (`web/ui/src/game/online.ts`).
* **Live undo (`{t: "undo", from, to, rewinds, headline?}`).** Either seat may take back its own
  committed step(s) (`from` → `to`) or cancel its waiting simultaneous headline (`headline: true`,
  `to === from`) as long as no new information has been exposed to that seat (revealing its own
  card/hand to the opponent is allowed; opponent moves, dice rolls, unseen card draws/reveals,
  random discards/draws, headline reveals, and hidden-hand inspections block it; `game/online_undo.ts`).
  The relay accepts an `undo` only while the room is still at `from` and `rewinds` (and the other
  seat has not picked a waiting simultaneous headline), cancels any pending notification, increments
  `rewinds`, records `lastRewind: {by, rewinds}`, and broadcasts a fresh `sync` (with `rewoundBy`)
  to every connected socket. If the opponent's `move` or `headline` races and arrives after the undo,
  its stale `rewinds` triggers `{t: "error", code: "opponent_undid", by}` plus a fresh `sync`; if
  the opponent's move arrives first, the `undo` gets `{t: "error", code: "undo_refused", by}` plus
  a fresh `sync`.
* **Simultaneous headlines.** When neither side holds Space Race box 4 (Man in Earth Orbit) alone,
  either seat may send `headline` (`{t: "headline", at, step, rewinds?, next?}`) in any order. The
  relay keeps each seat's pick secret until both seats have committed (sending each seat only its
  own pick and `otherPicked: boolean` in `headline` / `sync` / `RoomSnapshot`), then atomically
  appends `[US, USSR]` to `steps` and broadcasts `moves`. Once the resolving page plays both cards,
  it sends `{t: "notify", at, next}` if the other side moves next (deduplicated per `at`). Rewind
  and normal `move` clear any pending headline. When one side holds box 4, headlines stay sequential
  through normal `move` so the other side's card is revealed first.
* `GET /rooms/<room>?seat=<secret>`: the game so far as JSON (seed, steps, `updated` last-move
  timestamp, `abandoned`), for a script or the phone page's list of games. (`sync`, `moves`, and
  `headline` WebSocket messages also carry `updated` so the page's saved-games list reflects the
  last move rather than when the page was last opened.)
* `GET /rooms?limit=20` (`Authorization: Bearer <INDEX_TOKEN>`): up to 200 most recently updated
  rooms (newest first), with room id, seed, engine, timestamps, step count, `abandoned`, and both
  `seats` secrets, kept in a reserved `__index__` Durable Object in `ROOMS`. Disabled (HTTP 404)
  when the secret `INDEX_TOKEN` is unset; never sends CORS headers so browsers cannot read it.
  Every room creation, move, headline pick/reveal, abandon, rewind, and existing-room read/connect
  upserts into the index (preserving older rooms' real timestamps on read-only backfill).
* `POST /rooms/<room>/abandon?seat=<secret>` `{forfeit?}`: give the game up. The relay refuses
  further moves and tells both pages (`abandoned`); the steps stay. Abandoned, both lists drop it
  and no more pushes go out; resigned (`forfeit: true`), the other side has won, and its phones
  are told so.
* `POST /rooms/<room>/rewind?seat=<secret>` `{to, from}`: take the game back to its first `to` steps,
  only if it has `from` now (else 409), so a move made in the meantime is not dropped unseen.
  This HTTP endpoint is for agreed manual multi-step rewinds (a curl from either seat's link),
  alongside the in-app WebSocket `undo` above. Each rewind increments the room's `rewinds`, and every connected page
  is sent a fresh `sync`. A page whose list was made before the rewind starts over from the
  relay's list instead of sending back the steps that were taken back (`reconcile` would
  otherwise treat them as moves made offline). A `move` carries the page's `rewinds`, and the
  relay refuses one from a page older than this field, which would only send the steps again,
  until it is reloaded.
* `POST /rooms/<room>/push?seat=<secret>` `{subscription, url}`: notify this phone when it is the
  seat's move (at most 4 phones a seat), `POST /rooms/<room>/push-remove?seat=<secret>` `{endpoint}`:
  drop one browser subscription, and `GET /push-key`: the VAPID public key to subscribe with.
* `POST /rooms/<room>/discord?seat=<secret>` `{webhook, url}`: set a Discord webhook URL for this
  seat (or clear it with an empty `webhook`), as a reliable native-app notification channel whose
  rate limits are per webhook rather than per Cloudflare egress IP. Only HTTPS Discord webhook URLs
  (`discord.com` / `discordapp.com` / `ptb.` / `canary.`, optional `thread_id`) are accepted;
  messages are posted with `flags: 4` (`SUPPRESS_EMBEDS`) and `allowed_mentions: {parse: []}`, and
  `401`/`404` drops a deleted or revoked webhook. `POST /discord-test` `{webhook}` sends a fixed
  test message (no user-supplied text) so setup can be verified before any game exists on the device.
* `POST /rooms/<room>/ntfy?seat=<secret>` `{topic, url}`: set an `ntfy` topic for this seat (or
  clear it with an empty `topic`). Topics are validated (`[A-Za-z0-9_-]{1,64}`) and published as JSON
  (`priority: 4`, `click: url`) only to the Worker's configured `NTFY_ORIGIN` (default
  `https://ntfy.sh`; set `"off"` to disable).
  A `move` (or `headline` / `notify` / resignation) may carry `next: {side, note}`. When `side` is the
  other seat and has any notification target, the relay waits 5 seconds (`NOTIFY_DELAY_MS`, via a
  Durable Object alarm so it survives hibernation). If `side` has not already moved or picked its
  headline by then, the relay checks whether `side` is in the app at that exact moment: if no open
  socket for `side` is visible, it notifies immediately; otherwise it probes each visible socket
  (`{t: "check", id}`), which replies `{t: "here", id, here}` using
  `document.visibilityState === "visible" && document.hasFocus()`. Any `here: true` cancels the
  notification; if all probed sockets answer `here: false` (e.g. an unfocused desktop tab) or none
  answer within 2 seconds (`NOTIFY_PROBE_MS`, e.g. a dead/frozen phone socket), the relay sends each
  of `side`'s Web Push targets (`src/push.ts`: RFC 8291 encryption, RFC 8292 VAPID, on WebCrypto;
  only to known push services; 404/410 drops the subscription), its Discord webhook, and its `ntfy`
  topic, if set.
* `POST /rooms/<room>/push-test?seat=<secret>` `{channel?}`: push a test to the seat's targets now
  (`channel: "web"`, `"discord"`, or `"ntfy"`, or all when omitted), in front or not (`always: true`
  on Web Push), and answer what each service said (`{sent: [{host, status, error?}]}`): the page's
  notification check.
* Presence: each socket's `visible` message makes its seat `here`, `away` or `offline` (`seen` in
  `sync` and `presence`). An `activity` message is passed to the other seat and not kept.
* **Private per-seat notes.** A seat may send `{t: "note", text}` (up to 4,000 characters, allowed
  even after the game ends or is abandoned). The relay stores `{text, updatedAt}` under that seat
  alone, echoes `{t: "note", note}` only to that seat's own open sockets (so phone and desktop stay
  in sync live), and includes only that seat's note in its `sync` and `GET /rooms/<room>` snapshot.
  The other seat never receives it, and `POST /rewind` leaves notes untouched.
* `POST /rooms/<room>/review-request?seat=<secret>`: idempotently trigger the GitHub Actions
  post-game review workflow (`GH_REPO` / `GH_REVIEW_WORKFLOW`) when `GH_WORKFLOW_TOKEN` is set;
  also triggered automatically when a player resigns (`forfeit: true`).
* `PUT /rooms/<room>/review/<US|USSR>` (`Authorization: Bearer <INDEX_TOKEN>`): upload one side's
  self-contained HTML review (stored gzipped in the room's SQLite table `reviews_html`); notifies
  both players' configured notification channels once both sides are uploaded (skip with `?notify=0`).
* `POST /rooms/<room>/review-status` (`Authorization: Bearer <INDEX_TOKEN>`): set `{status, error?}`
  (used by the workflow on failure so `play.html` offers a retry button).
* `GET /rooms/<room>/review/<US|USSR>?seat=<secret>`: serve the stored HTML review to either player
  in the room (strict CSP, `Cache-Control: no-store`).
* `GET /health`: `{"ok": true}`.

**Trust.** This is for friends. Both pages know the seed, so a player who reads the page's memory
can work out the deck and the other hand. The relay does not know whose move it is. Each page
refuses to move for the other side, and each page checks every step by playing it in its own
engine. A step the engine refuses stops the game as *out of sync*, which in practice means the two
pages are on different builds. The room keeps the engine fingerprint of the page that made it, and
the other page warns on a mismatch.

**Analysis.** When the game is over, *Download game* in the online bar saves the full
`.tslog.json` replay, and the result dialog's *Download record* saves the compact record. Both
files work with the `deepstruggle-review` skill and the workbench's Replay Mode. The replay is
offered only after the game ends because it holds both hands at every step.

## Setting it up (once)

It needs a Cloudflare account (the free plan covers it: SQLite-backed Durable Objects and
hibernating WebSockets, so an idle game costs nothing) and node. From this directory:

```bash
npm install
npx wrangler login
npx wrangler deploy          # prints the Worker's URL: https://ts-play-relay.<subdomain>.workers.dev
```

To keep strangers from making games, set a password: `npx wrangler secret put CREATE_PASSWORD`
(locally, `CREATE_PASSWORD=...` in `.dev.vars`, which git ignores). Without it anyone may.

To let local analysis scripts (such as `deepstruggle-review`'s `fetch_online_game.py --list` /
`--latest`) find recent games and upload HTML reviews without pasting room links, set a dedicated
Bearer token: `npx wrangler secret put INDEX_TOKEN` and save the same token locally in
`data/play_index_token` (git-ignored) or `TS_PLAY_INDEX_TOKEN`. Without `INDEX_TOKEN`, `GET /rooms`
and review uploads return 404.

For automatic post-game reviews via GitHub Actions (`.github/workflows/review_game.yml`), set
`TS_PLAY_INDEX_TOKEN` as a repository Actions secret on GitHub, create a fine-grained GitHub PAT
with `Actions: Read and write` scoped to `GH_REPO`, and upload it as
`npx wrangler secret put GH_WORKFLOW_TOKEN`. Without `GH_WORKFLOW_TOKEN`, auto-dispatch is skipped
silently and manual uploads (`review_game.py --upload` / `fetch_online_game.py --upload-review`)
still work.

For turn notifications, make a VAPID key pair (P-256): put its public key (uncompressed point,
base64url) in `wrangler.toml` as `VAPID_PUBLIC`, and its private JWK in the secret:
`npx wrangler secret put VAPID_PRIVATE_JWK < private.jwk.json`. Without them the relay sends no pushes,
and the page's bell does not appear to work (`/push-key` answers 404).

Then point the page at it. Set the repository variable `TS_PLAY_ENDPOINT` (Settings → Secrets and
variables → Actions → Variables) to the Worker's URL; `.github/workflows/pages.yml` passes it to
the build. Locally, use `TS_PLAY_ENDPOINT=<url> tools/scripts/build_web.sh`. A page built without
it does not offer the online game. `ALLOWED_ORIGINS` in `wrangler.toml` lists the origins the page
is served from.

## Testing locally

```bash
# terminal 1, in web/play_worker/
npx wrangler dev --port 8787                                  # http://localhost:8787
# terminal 2, in web/ui/
TS_PLAY_ENDPOINT=http://localhost:8787 npm run dev
```

Open `http://localhost:5173/`, choose *I play the US* under *Play a friend online*, and open the
invite link in a second browser profile (or on a phone on the same network, with both servers
started with `--ip 0.0.0.0` / `--host` and the phone's origin added to `ALLOWED_ORIGINS`).

`tests/web/test_online_play.py` plays a whole game between two pages through the room's own rules
(`src/room.ts`), with disconnects, moves made offline and a corrupted list. Both pages must end
on the same position as a page that plays the relay's list from the seed alone.

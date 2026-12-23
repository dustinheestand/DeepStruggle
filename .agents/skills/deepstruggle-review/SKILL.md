---
name: deepstruggle-review
description: Produce a turn-by-turn review of a human's Twilight Struggle game played in Deep Struggle — either against the Deep Struggle AI (mihaild/DeepStruggle, mihaild.github.io/DeepStruggle) or a two-player online game against a friend (dustinheestand.github.io/DeepStruggle/play.html) — from either player's side of the table: the board, their hand, what they did, what the strongest rated model would do, the win chance after each possible coup or realignment roll, a self-perceived luck audit (cards and dice), and (for AI games) how that model plays the player's own deal from the first placement. Use this whenever the user asks to analyze a recent game, their mistakes, blunders, post-game takeaways, or luck — whether they give a play.html?room=...&seat=... link, a downloaded game file (ts_workbench_online_*.tslog.json, ts-game-*.json, ts_workbench_*.tslog.json), or no file/link at all. Also use it to explain the workbench's win percentages, value ribbon, or ΔP chips. Not for training models, running tournaments, or playing a game.
---

# Deep Struggle game review

The web workbench and phone page (`play.html`) have no post-game review, so this skill rebuilds one. It answers a player's real question: **given what I knew at the time, what should I have done, turn by turn?**

Hold on to that framing. The repo also offers omniscient readings, and readings through the opponent's eyes. Those are easy to reach for and they answer a different question, so they'd tell the player their position was bad because of cards they couldn't have known about. `references/interpreting.md` covers which numbers are safe. Read it before writing anything about the results.

## Workflow

### 1. Find or get the game

Follow this order so you locate the game (or ask for the exact thing needed) on the first turn without wasted probing:

#### A. If the user pasted a two-player `play.html` / workbench online link (`?room=...&seat=...`)

This fork's live play relay (`TS_PLAY_ENDPOINT` for `https://dustinheestand.github.io/DeepStruggle/`) is:

```
https://ts-play-relay.ts-play-relay-worker.workers.dev
```

Fetch and rebuild a verified `.tslog.json` in one step (needs network access — run outside the sandbox if network is restricted):

```bash
PYTHONPATH=.:build/release .venv/bin/python .agents/skills/deepstruggle-review/scripts/fetch_online_game.py "<url>"
```

- Either seat's link (`seat` or `invite`) fetches the **complete** game from `GET /rooms/<room>?seat=<secret>`, checks the room's `engine` fingerprint against the local build, replays every step under `OBS_FEATURES_PERSON_RULES`, and writes `data/replays/ts_online_<room>.tslog.json` with `online: true` and `seat_side` detected automatically from `seat`.
- If you haven't built or verified the engine yet, pass `--info-only` first to read the room's `engine` fingerprint, `seed`, `side`, and step count without loading `ts_engine`.
- You can also pass the URL directly to `review_game.py "<url>"`, or run `fetch_online_game.py` once (network) and then run `review_game.py` offline against `data/replays/ts_online_<room>.tslog.json` (which lets you review both `--side USSR` and `--side US` from one fetch).

#### B. Otherwise, check the play relay index and local files first (before asking the user)

1. **Two-player online games — play relay index (`GET /rooms`):**
   If `data/play_index_token` (git-ignored) or `TS_PLAY_INDEX_TOKEN` is present, list recent rooms on `https://ts-play-relay.ts-play-relay-worker.workers.dev` directly (needs network access — retry outside the sandbox if blocked):

   ```bash
   PYTHONPATH=.:build/release .venv/bin/python .agents/skills/deepstruggle-review/scripts/fetch_online_game.py --list
   PYTHONPATH=.:build/release .venv/bin/python .agents/skills/deepstruggle-review/scripts/fetch_online_game.py --latest
   # or a specific room from --list:
   PYTHONPATH=.:build/release .venv/bin/python .agents/skills/deepstruggle-review/scripts/fetch_online_game.py --room <room-id>
   ```

   - `--latest` picks the most recently updated non-empty room, downloads its snapshot, verifies every step against the local engine, and saves `data/replays/ts_online_<room>.tslog.json`. (You can also run `review_game.py --latest --side USSR` directly.)
   - Because an indexed room has both seats, pass `--side USSR` and/or `--side US` to `review_game.py` (or ask which side the user played if reviewing only one side).
   - Rooms created before the index was deployed are backfilled automatically the first time either player opens `play.html` (**Your games**).
2. **`~/Downloads` (sandbox trap!):** run `ls -lt ~/Downloads` — **do not** use a shell glob like `ls ~/Downloads/ts*`, because inside a restricted sandbox zsh swallows the permission error and reports `no matches found` instead of `Operation not permitted`. If `ls -lt ~/Downloads` fails with `Operation not permitted`, retry outside the sandbox. Look for the newest matching file:
   - `ts_workbench_online_<room>_<side>.tslog.json` — two-player online **Download game** (offered once the game ends in `play.html` or the workbench; filename already gives `<room>` and `<side>`, and `review_game.py` auto-enables `--online`).
   - `ts-game-*.json` — **Download record** (preferred for games vs AI, from the game-over dialog or *Result* button: names `human_side`, opponent model/search, and any forced dice).
   - `ts_workbench_*.tslog.json` or `ts_replay*.tslog.json` — **Export Replay** (does not name which side the human played, so ask if unclear).
3. **Inside the repo:** check `ls -lt data/replays/` (for `ts_online_*.tslog.json`, `ts_workbench_online_*.tslog.json`, `stats_*.tslog.json`) and `reviews/*/play_by_play.json` (in case the game was already downloaded or reviewed).

#### C. If still not found — ask immediately

**Do not try to scrape deployed JS bundles or query Cloudflare/`wrangler` for Durable Object IDs.** If `data/play_index_token` is not configured, or the game isn't in `--list` yet (e.g. finished before the index was deployed and `play.html` hasn't been reopened yet), recent room links live in the player's browser `localStorage` under key `ts.play.games` (`[{room, side, url, at}, ...]`, up to 20 rooms) on `https://dustinheestand.github.io/DeepStruggle/play.html` (and in any Discord or ntfy turn-notification links).

- Ask the user straight away for one of:
  - **Two-player online game:** open `https://dustinheestand.github.io/DeepStruggle/play.html` (**Your games**, which automatically backfills existing rooms into the relay index), **or** paste their `play.html?room=...&seat=...` link, **or** click **Download game** on the finished game (`ts_workbench_online_<room>_<side>.tslog.json`).
  - **Game vs AI:** click **Download record** (`ts-game-*.json`) in the game-over dialog or *Result* button. Warn players not to take back moves in the web UI before downloading, because that trims the saved game. *(Only if they clicked *Add to database* against a stats worker they own with `wrangler login`, AI games can also be pulled with `tools/game_stats.py fetch`.)*

### 2. Set up the repo

Use an existing checkout if the user has one (e.g. `~/Projects/deepstruggle`). If you are already in the checkout, `tools/scripts/check_engine_fresh.sh` exits 0, and the local engine fingerprint already matches the game (`build.engine_fingerprint` in a record, `metadata.engine_fingerprint` in a `.tslog.json`, or `engine` from `fetch_online_game.py --info-only`), you can skip `setup_env.sh` and go straight to Step 3.

Otherwise run:

```bash
.agents/skills/deepstruggle-review/scripts/setup_env.sh <repo> <commit-or-engine-fingerprint>
```

Use `build.commit` from a record, `metadata.engine_fingerprint` from an export, or `engine` from `fetch_online_game.py --info-only`. The engine has to match the one the game was played on, or the replay could silently become a different game, so don't skip checking it. If `setup_env.sh` moves to another commit, tell the user.

The script fetches from GitHub first, so a game from a build newer than the checkout can be found, even if the repo was set aside for weeks.

The reviewer comes from the leaderboard at the game's build. For a game just played on the live site, that's the current strongest model, and its weights are downloaded from Hugging Face on first use (needs network access the first time; cached under `reviews/models/`), then checked against the leaderboard's hash. If networks have joined the leaderboard since the game's build, the review script prints a note and the report says so. It doesn't switch to them, because a newer network may need newer code than the game's engine. Tell the user, and suggest `--model` only if they want to try one anyway.

Needs `git`, `python3` and a C++ compiler (`clang` on macOS, plus `llvm lld` on Linux).

### 3. Run the review

From the repo root, in the background:

```bash
# Single-player record or export:
PYTHONPATH=.:build/release .venv/bin/python .agents/skills/deepstruggle-review/scripts/review_game.py <game-file> [--side USSR|US]

# Two-player online game (latest from index, room ID, play.html URL, or downloaded replay):
PYTHONPATH=.:build/release .venv/bin/python .agents/skills/deepstruggle-review/scripts/review_game.py --latest --side USSR
PYTHONPATH=.:build/release .venv/bin/python .agents/skills/deepstruggle-review/scripts/review_game.py "<play.html-url-or-replay>" [--side USSR|US]
```

- **Timing:** A single-player review takes ~20 minutes on a laptop CPU, almost all of it step 6 (`--model-games 0` skips step 6 and takes a few minutes). A **two-player online** review has no AI opponent, so step 6 skips immediately and a full-game review (including the luck audit) takes ~3–6 minutes per player.
- **Online auto-detection:** `--online` (`OBS_FEATURES_PERSON_RULES` on both seats) and `--side` are auto-detected for `play.html` URLs, `RoomSnapshot` JSONs, `ts_workbench_online_<room>_<side>.tslog.json`, and `ts_online_<room>.tslog.json`. Pass `--online` explicitly only if a two-player replay was renamed to a generic filename.
- **Reviewing both players of a two-player game:** run `fetch_online_game.py "<url>"` (or `--latest`) once, then run `review_game.py data/replays/ts_online_<room>.tslog.json --side USSR --no-narrative` and `--side US --no-narrative` in parallel, followed by `narrative_report.py reviews/online_<room>_<SIDE>/play_by_play.json --upload` for each side (it auto-detects the sibling opponent `play_by_play.json` for blunder-matched turn lines and writes `play_by_play.html` + `narrative_report.json`).
- **Publishing reviews to `play.html` for both players:** pass `--upload` to `review_game.py` or `narrative_report.py` (works with `--rerender` too) or run `fetch_online_game.py --upload-review <room> <USSR|US> <play_by_play.html>` (add `--no-notify` when backfilling older games). Both players then see **USSR review** / **US review** buttons directly inside `play.html` and the workbench.

It writes `reviews/<id>/play_by_play.html` (the turn-line narrative report: game arc, disagreements, luck audit, focus-region starting context, 1–2 model-vs-model turn sample lines under matched dice luck & opponent errors, end-of-turn comparisons, and mid-turn disagreement sample continuations), `narrative_report.json`, and `play_by_play.json` (the per-move search + luck data). Pass `--legacy-html` to render the old per-move table layout, `--turns 1,2` to analyse only those turns, or `--rerender` to regenerate HTML without re-running search. If the script stops with an error, it's usually telling you something true about the game (wrong engine, forced dice, loaded position, or missing `--online`), so pass that on rather than working around it.

The script does the following:

1. Checks the game re-runs exactly.
2. Picks the reviewer: the top rated player on the leaderboard for this engine, and the search it's rated with. It notes any networks added to GitHub's leaderboard since.
3. For each choice, finds what the reviewer would play there, with the search it's rated with, and compares the player's whole line with it (reporting both raw win-% gaps and score-adjusted `50%-eq` log-odds gaps).
4. For each coup or realignment, reads the win chance after every possible roll.
5. Runs a self-perceived **luck audit** across every turn deal, explicit opponent hand reveal (`CIA Created`, `Lone Gunman`, `Aldrich Ames Remix`), mid-turn random card event (`Five Year Plan`, `Grain Sales`, `Terrorism`, `Ask Not` redraw, `Our Man in Tehran`), and die roll (coups, realignments, war cards, Space Race, traps, Olympic Games, Summit), summed in raw win-percentage points from the player's own side (`--no-luck` skips it; `scripts/luck_audit.py <play_by_play.json> --update-pbp` can add it to an existing review without re-running search).
6. For AI games (or when `--opponent` is passed), plays the player's seed from the first placement 24 times, with the reviewer on the player's side and the opponent they faced, using the workbench's search settings, on the other. If the reviewer's setup differs from the player's, it plays the same 24 again with the player's setup forced. It writes `model_game_won.html` and `model_game_lost.html`, two of those games laid out like the review, and links them from the report.

### 4. Hand it over

Give the player the path to the HTML and a few lines:

- The main pattern across the rows that hold up.
- The largest gaps worth a second look (using both raw impact and score-adjusted `50%-eq` gaps), as what the model would have played instead, not as proven blunders.
- The luck audit headline (own deals, card pulls, dice, and any reshuffle reveals if notable).
- How the model did on the player's deal, and the setup comparison if there is one.
- Anything you checked or couldn't check.

The report is the deliverable, so don't retype it into chat.

Before making any claim about why a line is better, look at what was on the board, using `play_by_play.json`, `rules/cards.json` and `rules/map.json`. Never read the opponent's hand from the replay for this: it's in the snapshots, but using it would break the whole premise. The exception is explaining something after the fact, such as why a reading through the opponent's eyes differs, and then label it clearly.

The player is often a strong Twilight Struggle player, so they'll spot a wrong claim about a card at once, and they may well see more than the model does. Treat their read of the game as evidence. When they correct you, re-check that row and any others relying on the same assumption.

Separate what was measured from what you're inferring ("my read is..."), since the search says which line scored higher but never why. Don't add costs together. Present a gap as the model's preference, not a proven blunder. Don't recommend the ribbon or `ΔP` chips for finding mistakes.

## Notes

- Nothing here sends anything anywhere: fetching a `play.html` room is read-only (`GET /rooms/<room>?seat=<secret>`), and the workbench's stats database only gets a game if the player presses *Add to database*. Model weights come from Hugging Face and are checked against the hashes in the repo's leaderboard.
- `tools/game_stats.py`, `ai/search/rollout_root.py`, `tools/lib/leaderboard.py` and the engine bindings are the repo's own and can change. If a script hits a missing API at a different commit, check the current signature in the repo and adapt rather than give up.
- For an Export Replay or two-player online game the file doesn't name an AI opponent, so model games are skipped automatically unless you pass `--opponent <load_agent spec>`.
- `scripts/turn_search.py` re-implements the batch's playouts step by step to force dice, because the batch can't. If the engine's rollout code changes, re-check `forced_values` against `values` with no die forced: they should agree world for world.

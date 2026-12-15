---
name: deepstruggle-review
description: Produce a turn-by-turn review of a human's Twilight Struggle game against the Deep Struggle AI (mihaild/DeepStruggle, mihaild.github.io/DeepStruggle) from that player's side of the table: the board, their hand, what they did, what the strongest rated model would do, and the win chance after each possible coup or realignment roll, and how that model plays the player's own deal from the first placement. Use this whenever the user has a Deep Struggle game file (ts-game-*.json from Download record, or ts_workbench_*.tslog.json from Export Replay) or asks about their mistakes, blunders, post-game analysis, or what the model thought of a game against Deep Struggle, even if they just say "analyze my game" or "where did I go wrong" with one of those files. Also use it to explain the workbench's win percentages, value ribbon, or ΔP chips. Not for training models, running tournaments, or playing a game.
---

# Deep Struggle game review

The web workbench has no post-game review, so this skill rebuilds one. It answers a player's real question: **given what I knew at the time, what should I have done, turn by turn?**

Hold on to that framing. The repo also offers omniscient readings, and readings through the opponent's eyes. Those are easy to reach for and they answer a different question, so they'd tell the player their position was bad because of cards they couldn't have known about. `references/interpreting.md` covers which numbers are safe. Read it before writing anything about the results.

## Workflow

### 1. Get the game file

Prefer **Download record** (`ts-game-*.json`, in the game-over dialog or from the *Result* button): it names the human's side and any forced dice. **Export Replay** works too, but you need to ask which side the human played. Look in `~/Downloads` before asking.

Warn players not to take back moves in the web UI before downloading, because that trims the saved game.

### 2. Set up the repo

Use an existing checkout if the user has one. Otherwise ask where to put it only if there's no obvious place; `~/Projects/deepstruggle` is a sensible default. First run takes a few minutes, and everything stays inside that directory.

```bash
.agents/skills/deepstruggle-review/scripts/setup_env.sh <repo> <commit-or-engine-fingerprint>
```

Use `build.commit` from a record, or `metadata.engine_fingerprint` from an export. The engine has to match the one the game was played on, or the replay could silently become a different game, so don't skip this. If it has moved to another commit, tell the user.

The script fetches from GitHub first, so a game from a build newer than the checkout can be found, even if the repo was set aside for weeks. Run it before every review, not just the first.

The reviewer comes from the leaderboard at the game's build. For a game just played on the live site, that's the current strongest model, and its weights are downloaded from Hugging Face on first use, then checked against the leaderboard's hash. If networks have joined the leaderboard since the game's build, the review script prints a note and the report says so. It doesn't switch to them, because a newer network may need newer code than the game's engine. Tell the user, and suggest `--model` only if they want to try one anyway.

Needs `git`, `python3` and a C++ compiler (`clang` on macOS, plus `llvm lld` on Linux).

### 3. Run the review

From the repo root, in the background (about 20 minutes on a laptop CPU, almost all of it step 5; `--model-games 0` skips step 5 and takes a few minutes):

```bash
PYTHONPATH=.:build/release .venv/bin/python .agents/skills/deepstruggle-review/scripts/review_game.py <game-file> [--side USSR|US]
```

It writes `reviews/<id>/play_by_play.html`, the report the player reads, and `play_by_play.json`, the same data for you to read. `--turns 1,2` analyses only those turns, for a quick look. If the script stops with an error, it's usually telling you something true about the game (wrong engine, forced dice, loaded position), so pass that on rather than working around it.

The script does the following:

1. Checks the game re-runs exactly.
2. Picks the reviewer: the top rated player on the leaderboard for this engine, and the search it's rated with. It notes any networks added to GitHub's leaderboard since.
3. For each choice, finds what the reviewer would play there, with the search it's rated with, and compares the player's whole line with it.
4. For each coup or realignment, reads the win chance after every possible roll.
5. Runs a self-perceived **luck audit** across every turn deal, mid-turn random card event (`Five Year Plan`, `Grain Sales`, `Terrorism`, `Ask Not` redraw, `Our Man in Tehran`), and die roll (coups, realignments, war cards, Space Race, traps, Olympic Games, Summit), summed in raw win-percentage points from the player's own side (`--no-luck` skips it; `scripts/luck_audit.py <play_by_play.json> --update-pbp` can add it to an existing review without re-running search).
6. Plays the player's seed from the first placement 24 times, with the reviewer on the player's side and the opponent they faced, using the workbench's search settings, on the other. If the reviewer's setup differs from the player's, it plays the same 24 again with the player's setup forced. It writes `model_game_won.html` and `model_game_lost.html`, two of those games laid out like the review, and links them from the report.

### 4. Hand it over

Give the player the path to the HTML and a few lines:

- The main pattern across the rows that hold up.
- The largest gaps worth a second look, as what the model would have played instead, not as proven blunders.
- The luck audit headline (own deals, card pulls, dice, and any reshuffle reveals if notable).
- How the model did on the player's deal, and the setup comparison if there is one.
- Anything you checked or couldn't check.

The report is the deliverable, so don't retype it into chat.

Before making any claim about why a line is better, look at what was on the board, using `play_by_play.json`, `rules/cards.json` and `rules/map.json`. Never read the opponent's hand from the replay for this: it's in the snapshots, but using it would break the whole premise. The exception is explaining something after the fact, such as why a reading through the opponent's eyes differs, and then label it clearly.

The player is often a strong Twilight Struggle player, so they'll spot a wrong claim about a card at once, and they may well see more than the model does. Treat their read of the game as evidence. When they correct you, re-check that row and any others relying on the same assumption.

Separate what was measured from what you're inferring ("my read is..."), since the search says which line scored higher but never why. Don't add costs together. Present a gap as the model's preference, not a proven blunder. Don't recommend the ribbon or `ΔP` chips for finding mistakes.

## Notes

- Nothing here sends anything anywhere: the workbench's stats database only gets a game if the player presses *Add to database*. Model weights come from Hugging Face and are checked against the hashes in the repo's leaderboard.
- `tools/game_stats.py`, `ai/search/rollout_root.py`, `tools/lib/leaderboard.py` and the engine bindings are the repo's own and can change. If a script hits a missing API at a different commit, check the current signature in the repo and adapt rather than give up.
- For an Export Replay the game file doesn't name the opponent, so pass `--opponent <load_agent spec>` or the model games are skipped.
- `scripts/turn_search.py` re-implements the batch's playouts step by step to force dice, because the batch can't. If the engine's rollout code changes, re-check `forced_values` against `values` with no die forced: they should agree world for world.

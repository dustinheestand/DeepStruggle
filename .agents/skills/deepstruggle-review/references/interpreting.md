# Interpreting a Deep Struggle review

These are the things that are easy to get wrong. Each one was a real mistake or near-miss when reviewing a real game.

## Contents
- Viewpoints: which numbers can be trusted
- What a choice is
- Which network reviews, and how far to trust it
- Reading a row of the report
- Dice tables
- Luck audit (cards and dice)
- Model games on the player's seed
- Twilight Struggle facts to check, not recall
- What the workbench's labels mean
- Known limits

## Viewpoints: which numbers can be trusted

A player's review needs the question "given what I knew, was this good?" Win chance read through the other side's eyes answers a different question: "how bad is your position, given the cards I'm actually holding?"

| Source | Whose information | Use for mistakes? |
|---|---|---|
| `review_game.py` search values | The human's, unseen cards redealt | Yes |
| The human's lit card in the web UI, on the human's own decision | The human's | Yes, as a raw single reading |
| The value ribbon and `ΔP` chips | Switches to whoever moves next | No |
| `tools/annotate_replay.py --print`, the `dv` column | US view at all times | No |
| Any `oracle` search | Reads the opponent's real hand | No |
| The dimmed card in the web UI | The other side's, and the network isn't trained to read it there | No |

The review's search values use only the human's information because each world redeals the cards they couldn't see, and the network reads the human's view. Swapping hidden cards left that view, policy and value identical at all 217 positions tested in the source game, and search values moved only by sampling noise.

**Why `ΔP` misleads:** when the turn passes, the reading swaps viewpoints. In the game this skill was built from, one placement showed a 14.5-point swing, which was entirely the swap: 42.8% through the mover's eyes before, 41.0% after, and 28.3% through the opponent's eyes after. The search found no cost in that move at all.

**Why two percentages in the UI don't add to 100%:** each comes from one side's own view, and only the side to move is a trained reading. The value network sees a side's own hand, so two sides can each believe they're slightly ahead.

## What a choice is

A player decides "this card, to do this", so the report treats the whole line as one choice, up to the first thing the player doesn't control: a die, the opponent deciding, or a card reveal. Comparing one influence point at a time answers a question nobody asked. Decisions after a die or an opposing choice, such as the next realignment target, are new choices, because the player has new information.

For each choice, the report shows what the reviewer would play in the player's seat, decided the way it plays a rated game.
- **Its candidates.** At the first decision of the choice, its search takes the network's top 4 moves (`ts.rollout_candidates`). It plays each out over its rated number of worlds and picks with its rated rule (z2): it leaves the network's favourite only when another candidate leads by two standard errors.
- **Finishing each line.** Each candidate is completed the model's way: every later decision in the line (mode, targets) is its search's pick too.
- **Valuing.** Those lines and the player's are then all valued on the same 512 fresh worlds.
- **The model's choice is the reference** for "vs the model's choice" and for the gap, even when a candidate it passed over reads higher on the fresh worlds. That's the cautious rule at work; a small lead there is noise, not a better move.
- **When a line stops** at a die or the opponent, "then Ops (the network's choice)" means the network decides the rest.

### Why not try every card

An earlier version screened every card and recommended whichever line scored highest. Picking the top of many imperfect estimates finds whatever the judge overrates. In the source game it recommended an early Independent Reds that gave up Europe's domination before Europe was scored. It read best by 4.6 points, but played out to the end of the game it was 9.5 ± 2.8 points worse than scoring Europe (see "Short playouts" under Known limits). The repo found the same in play: more candidates (k = 8 or 16) didn't play better, and a looser rule lost its offline gains in real games (`research/log/E7_rollout_root_tuning_R39.md`). The rated search's own choice is what the leaderboard measures, so the report uses it.

## Which network reviews, and how far to trust it

The reviewer is the top rated player on the leaderboard for the game's engine epoch, and the report rests on its search alone. The player chose this: strength is the case for its judgement, and playing a position out doesn't give a cleaner answer (see below). What was measured in the source game and in 160 games between the reviewer (R98, E8) and a network from another line of training (E7):

- **Its estimates carry real information on average.** Brier scores across those games: R98 0.167, E7 0.166, always saying 50% 0.25. E7 was slightly better on turns 1-7 and R98 on turn 8 onward.
- **Single readings can be far off, especially early.** Across one opposing placement on turn 1 it read 35% then 74%, while E7's estimate fell 4 points. On the next turn-1 choice it read 66%, yet won about 42% playing itself from there. So don't present its win chance as the player's real odds, and don't build a story from a jump.
- **It can disagree with other readings on large gaps.** In the source game its second-largest gap was 21.7 points, on the turn-1 setup, and the line it preferred lost ground when the two networks played the position out with E7 on one side. Say "the model prefers", not "this was a blunder".

### Why the report doesn't play positions out

Each world deals the opponent a random hand, ignoring what they chose to play earlier in the turn. A card the opponent would certainly have played already can be dealt to them, and of course they then play it. The player pointed this out, and it invalidates treating a playout as a real result. Only a turn-1 headline is free of it. Later headlines still carry inference from held cards.

**The search has the same limitation**, and the network's input shows no history, so it can't make up for it. In the source game the repo's own belief (`ai/search/belief.py`, which infers the hand from the opponent's plays this turn) moved single cards a long way: one scoring card from 14% to 89%. Over 30 of the largest gaps, the search gap changed by 1.1 points on average and 2.7 at most, with no change of direction, and win chances changed by 2 points on average and 5.8 at most. So the limitation is real but small for a gap, on this one game. That belief is itself only a model of the opponent, and it was confidently wrong on another card, so it isn't used here.

## Reading a row of the report

- **Win chance** is the reviewer's search value of that line, from the player's side. It's an opinion, measured precisely, and not the player's real odds.
- **"vs model"** is each line against the line the model would play, in raw win-percentage points (outcome impact). Under about 0.5 points is noise. A candidate it passed over can read a point or two higher; that's not a hidden better move.
- **"50%-eq" / Scaled** is the log-odds gap (`25 × (logit(best) − logit(you))`, clamped to `0.5%–99.5%`), normalized so it equals raw percentage points near `50%` and lifts mistakes made when far ahead or behind (e.g. `4.2% → 10.5%` is `6.2` raw but `24.3` scaled). Small raw gaps (`< 0.5` or `< 2 × SE`) are not flagged at the top so boundary noise near `0%`/`100%` doesn't dominate.
- **Gaps overlap.** Don't add them. Raw gaps shrink in lopsided positions because less equity remains; use the scaled column to judge move quality late in the game, and raw gap to judge impact on the outcome.
- **Falls in win chance aren't mistakes.** They include dice, the deal and the opponent's play.
- **Repeated alternatives are one decision.** If the model would play one card many times, the player is re-making one choice. Say so instead of listing a dozen mistakes.
- **Check the repeated card's safety yourself.** A dangerous card can be best at some points and terrible at others. Look at the board for what changed.
- **The search doesn't explain itself.** It says which line scored higher, not why. Any "because" is an interpretation: label it as your reading, and check the facts in it against the replay and `rules/`.

## Dice tables

For each coup or realignment the player chose, the table shows the win chance after each possible roll, by forcing that die and playing out the same worlds. The rest of the game's dice stay random.

- A coup lists die values 1-6. A realignment groups the 36 rolls by what they do to the board, with each group's chance.
- The average over rolls should match the line's win chance to within about a point. If not, something is wrong.
- This is the reviewer's estimate alone, so trust differences between rolls more than exact values.
- A big spread means the outcome really hinged on the die. To judge a choice, compare the average with other lines, not the roll that happened.
- War cards and space rolls aren't included in the per-move tables (they *are* included in the Luck audit).

## Luck audit (cards and dice)

The luck audit sums each random event's raw win-percentage shift (`after − before`) across the whole game from the human's own side of the table, without ever reading the opponent's hidden hand.

- **Why raw percentage points (not scaled):** unlike move-quality gaps (where a late mistake still matters for learning), luck is measured by outcome impact — a lucky draw at 1% → 2% shouldn't outweigh a Turn 1 Iran coup or Turn 2 hand. Raw sums naturally weight close, early turns over decided ones.
- **Turn deals (unbiased headline search):** Turns 2–10 compare random legal deals against the actual dealt hand using top-4 headline search on both sides (unbiased split-sample on random deals so there is no winner's-curse inflation). Without root headline search, a raw-policy headline blunder gets miscounted as bad deal luck.
- **Reshuffle reveals separated:** when the draw deck empties mid-deal, the engine marks the opponent's pre-reshuffle cards as `KNOWN` (perfect card counting). The audit splits out `own deal` luck (with newly reshuffle-revealed opponent cards hidden) from `reshuffle reveal` luck (the extra shift from deducing the opponent's hand), since human players don't always track every unseen card on the spot.
- **Explicit hand reveals (`CIA Created`, `Lone Gunman`, `Aldrich Ames Remix`):** when a card puts the opponent's hand face-up on the table, the audit measures the news of *which* cards they actually held vs. random revealed hands (both marked `KNOWN` so only the card news is counted, not the strategic value of getting a reveal), using symmetric split-sample follow-up search whenever the reveal lands on an immediate decision (such as the 1-op or discard pick). Unlike reshuffle card-counting deductions, explicit hand reveals are included in total card luck and shown on their own row.
- **Mid-turn random card events:** automatically detects every player step that consumes engine randomness (`Five Year Plan`, `Grain Sales to Soviets`, `Terrorism`, `Ask Not` redraw, `Our Man in Tehran` peek). When a pull lands on an immediate follow-up decision (such as `CIA Created`'s 1-op or `Grain Sales`'s keep/return), it runs general whole-line follow-up search evaluated through the end of the turn so raw-policy blunders right after a pull are never blamed on card luck. When a pull also reveals the opponent's hand (e.g. `CIA Created`), it splits pure pull luck from hand-reveal news.
- **All die rolls:** covers every roll by both players (coups, realignments, war cards, Space Race, trap escapes, Olympic Games excluding rerolled ties, and Summit). Late in a turn when the opponent has 0 action rounds left (and isn't trapped in Bear Trap / Quagmire), worlds that deal the opponent an impossible held scoring card are excluded so artificial turn-cleanup losses don't inflate win chances.
- **Why USSR and US luck aren't exact negatives:** each player sees only their own hand. On deals, both players can simultaneously draw cards aligned with their own side (both positive) or each other's nasty events (both negative). Even on public die rolls, players holding different hidden hands (e.g. scoring cards or painful opponent events) react with different sensitivities — so both sides can even have slightly negative self-perceived dice luck on the same turn.
- **Same network limits apply:** all values come from the single reviewer's rollouts with uniform random unseen opponent hands (no inference from prior plays in the turn).

## Model games on the player's seed

The reviewer plays the player's side from the first placement, and the network the player faced plays the other, with the workbench's search settings from the record. These are real games: each side sees only its own hand, so they don't have the problem the review's playouts have. The first hands are the player's, and the dice and later deals follow the seed once play differs.

- **One deal, two networks.** A win count says how the reviewer does on this deal against this opponent. It isn't the player's real odds, and it doesn't prove a choice right or wrong.
- **What varies between games** is the two searches' own random worlds, and the dice and deals that change once play differs. So the set shows what's typical, and one sample game isn't the model's plan.
- **The setup comparison is paired.** Game k with the reviewer's setup and game k with the player's share the searchers' seeds. Read the pairs that came out differently, and the chance line under the table. In the source game, two batches of 24 pairs split 7 to 2 and 7 to 4 for the reviewer's setup. Each happens by luck often (about one time in five, and one time in two), and even pooled, 14 to 6 happens about one time in nine, so it's a lean, not a finding.
- **The model games use the same search as the review's choices**, but they reach different positions. A card the review says to play at one point of the player's game may come at another point, or not at all, in the model's own games.

## Twilight Struggle facts to check, not recall

The player knows this game well and will catch errors immediately. Check before stating.

- **Card ownership.** The report labels each card from `rules/cards.json`. Use that label. Bear Trap, for instance, is a US card, and calling it "your own event" reversed the meaning of a whole row.
- **Text of a card:** `description` in `rules/cards.json`.
- **Battlegrounds, regions, stability:** `rules/map.json`.
- **What actually happened:** the step descriptions and state in the replay.
- **VP sign:** positive favours the US.
- **DEFCON 2 suicide:** at DEFCON 2 only Africa, Central America and South America can be couped. A battleground coup there drops DEFCON to 1, and the phasing player loses. So an opposing card that hands over Ops is dangerous only if there's a battleground in those regions the opponent can target, meaning one with your influence. The repeated-decision table in the report shows this.

## What the workbench's labels mean

When you play an opponent's card for Ops, its event still fires. The choice is the order:

- `Resolution: EVENT` is event first, then you choose how to spend the Ops.
- `Resolution: OPS_INFLUENCE`, `OPS_COUP`, `OPS_REALIGN` is that Ops mode first, then the event.
- `Resolution: SPACE` sends the card to the Space Race and the event doesn't fire.

So the alternatives `EVENT` and `OPS_INFLUENCE` often come out exactly tied, as the same line. The report joins tied options with `=`. Never describe one as preferred over the other when they tie, and don't read `EVENT` as "the human's own event firing" without checking whose card it is.

## Known limits

- **No reading of the opponent.** Worlds treat the opponent's unseen cards as uniformly random, excluding cards the human has seen. The search doesn't infer anything from how the opponent played (see "Why the report doesn't play positions out").
- **Only the model's own candidates are tried.** A move outside the network's top 4 is never recommended, even if it's better. That's how the rated model plays. Widening it didn't play any better in the repo's tests, and in the source game it produced a wrong recommendation (see "Why not try every card").
- **Playouts are played by the network**, on both sides. A plan only a stronger or differently-styled player would find won't get credit, and the network's habits in either seat affect every number.
- **One network's opinion.** Nothing in the report checks it against another model, so its quirks pass straight through.
- **Short playouts.** Each line is played about 4 action rounds ahead, then the network judges the position. A line whose cost comes later, such as a scoring card still in hand, can be misjudged.
  - **Example, source game, turn 1 AR1** (from the earlier every-card version). At the report's depth, Independent Reds (with Italy ×2) led Europe Scoring now by 4.6 points: 44.5% vs 39.9%.
  - Played to the end of turn 1, it trailed by 2.6. Played through turn 2, by 1.8. Played to the end of the game (R98 on both sides, the same 512 worlds), it trailed by 9.5 ± 2.8: 43.8% vs 53.3%.
  - **The cost the short playout missed.** The US matched Yugoslavia in all 512 worlds. That cost the USSR domination of Europe: the scoring fell from 9 VP to an average of 2.9. At the short playouts' stop the line was 7.6 VP behind, but the network still rated it higher.
  - The player's own NATO coup in Italy was the worst of the four lines at every depth, so the row's mistake stands. Its "best" line was wrong. The model's own choice there was Europe Scoring, which the whole games favoured.
  - **If a recommendation still looks surprising, you can play the lines out deeper before presenting it.** Use `TurnSearch`'s worlds and `ts.RolloutBatch` with `stop="turn", horizon=99` (end of turn), or `stop="boundaries", horizon=100000` (whole games, no network judgement). A whole-game check of 4 lines × 512 worlds takes a few minutes. The opponent's hands are random, so the check is soundest early in a turn, before the opponent has played cards that would hint at their hand.
- **A reviewer fitted to one epoch** may have no published weights at an old commit. Pass `--model` if the script says so.

"""Whole-turn search and dice counterfactuals, on top of the repo's rollout root.

The repo's search compares one micro-decision at a time (a card, then a mode, then each influence
point). A player decides "this card, to do this", so here a choice is the whole line up to the first
thing the player can't control: a die, the opponent deciding, or a card reveal.

The model's line is the one it would play: its rated search picks every decision, choosing among the
network's own top candidates. The review doesn't screen every card for the highest playout score: picking
the top of many estimates finds what the judge overrates (an early Independent Reds that gave up Europe's
domination read best that way, and lost 9.5 points in whole games).

Every number is read from the human's side. Worlds redeal what the human couldn't see, and one set of
hands and one set of world keys is shared by every line of a decision, so the lines are compared on
the same cards and, wherever they reach the same situation, the same dice.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

import ts_engine as ts
from ai.search.pimcts import acting_player
from ai.search.rollout_root import RolloutConfig, RolloutRoot
from bindings.action_encoder import ActionEncoder
from bindings.ts_env import observe, seat_tree
from tools.lib.game_step import step_checked

MASK64 = (1 << 64) - 1
HORIZON = 4
SEARCH = dict(horizon=HORIZON, shared_dice=True, guard=True, stop="earlier", leaf="own", keyed=True,
              aligned=True, box4=True)


def splitmix(state: int) -> Tuple[int, int]:
    """(new state, output) of the engine's SplitMix64, to predict a batch's world keys."""
    state = (state + 0x9E3779B97F4A7C15) & MASK64
    z = state
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK64
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK64
    return state, z ^ (z >> 31)


def play_config(inference: Dict[str, Any]) -> RolloutConfig:
    """A leaderboard player's rollout record as the search it plays with."""
    if inference.get("kind") != "rollout":
        raise ValueError(f"the reviewer plays with {inference.get('kind')!r}, not a rollout search")
    if inference.get("belief"):
        raise ValueError("the reviewer's search reads a belief over the opponent's hand, which needs the whole game's record")
    chance = inference.get("chance")
    return RolloutConfig(k=int(inference["k"]), worlds=int(inference["worlds"]), horizon=int(inference["horizon"]),
                         rule=str(inference["rule"]), stop=str(inference.get("stop", "boundaries")),
                         leaf_side=str(inference.get("leaf", "mover")), keyed=chance in ("keyed", "keyed2", "keyedsym"),
                         keyed2=chance == "keyed2", keyedsym=chance == "keyedsym", aligned=bool(inference.get("aligned")),
                         box4=bool(inference.get("box4")), race=int(inference.get("race") or 0))


#: The search the strongest model was rated with when this skill was written, for a hand-picked --model.
DEFAULT_PLAY = dict(kind="rollout", k=4, worlds=64, horizon=4, rule="z2", stop="earlier", leaf="own", chance="keyed",
                    aligned=True, box4=True, race=16)


def is_chance(s: ts.GameState) -> bool:
    c = s.ctx()
    return c.decision_player == ts.Player.NONE and c.decision_type == ts.DecisionType.ROLL_DIE


def hidden_cards(s: ts.GameState, human: ts.Player) -> List[int]:
    loc = ts.CardLocation.HAND_US_UNKNOWN if human == ts.Player.USSR else ts.CardLocation.HAND_USSR_UNKNOWN
    return [c for c in range(1, 111) if s.get_card_location(c) == loc]


@dataclass
class Line:
    """One way to spend a decision: `actions` from the segment's start, ending at `end_reason`."""
    actions: List[int]
    names: List[str]
    penult: ts.GameState        # the position before the last action, the batch's root
    last: int
    end_reason: str
    q: float = float("nan")
    per_world: Optional[np.ndarray] = None
    is_human: bool = False
    extra: Dict[str, Any] = field(default_factory=dict)


class TurnSearch:
    def __init__(self, model: Any, human: ts.Player, final_worlds: int, dice_worlds: int, play: Dict[str, Any]) -> None:
        """`play` is the reviewer's rated search (its leaderboard inference record), the one that picks its moves."""
        self.human = human
        self.final_worlds = final_worlds
        self.dice_worlds = dice_worlds
        self.root = RolloutRoot(model, RolloutConfig(k=4, worlds=final_worlds, horizon=HORIZON, rule="argmax", stop="earlier",
                                                     leaf_side="own", keyed=True, aligned=True, box4=True), device="cpu")
        self.features = self.root.features
        self.play = RolloutRoot(model, play_config(play), device="cpu")

    # ---- the rollout batch, one position at a time ----------------------------------------------

    def hands(self, s: ts.GameState, n: int, seed: int) -> np.ndarray:
        """n sampled hands for the opponent, from the human's knowledge only."""
        loc = ts.CardLocation.HAND_US_UNKNOWN if self.human == ts.Player.USSR else ts.CardLocation.HAND_USSR_UNKNOWN
        out = np.zeros((n, 110), dtype=np.uint8)
        for i in range(n):
            w = ts.determinize(s, self.human, (seed * 1_000_003 + i) & MASK64, False, True)
            for c in range(1, 111):
                if w.get_card_location(c) == loc:
                    out[i, c - 1] = 1
        return out

    def values(self, s: ts.GameState, cands: Sequence[int], hands: np.ndarray, seed: int) -> np.ndarray:
        """candidates x worlds table of values in [-1, 1] from the mover's side."""
        batch = ts.RolloutBatch(features=self.features, seed=seed, **SEARCH)
        batch.add(s, list(cands), hands.shape[0], hands=np.ascontiguousarray(hands))
        if not batch.rows():
            raise RuntimeError("no world could play these candidates")
        self.root._playouts(batch)
        table = np.full((len(cands), batch.worlds_used(0)), np.nan, dtype=np.float64)
        v = batch.values()
        for val, c, w in zip(v, batch.row_candidate(), batch.row_world()):
            table[c, w] = val
        return table

    # ---- whole lines ----------------------------------------------------------------------------

    def _next(self, s: ts.GameState, a: int, hidden: Sequence[int], origin: Tuple[Any, ...]) -> Tuple[ts.GameState, Optional[str]]:
        """Step a line one action. A reason is where the line stops being the human's alone."""
        n = s.clone()
        ts.Engine.step_flat(n, a)
        if ts.Engine.is_terminal(n):
            return n, "end"
        if is_chance(n) or n.ctx().decision_player == ts.Player.NONE:
            return n, "die"
        if (s.current_phase == ts.Phase.HEADLINE and s.ctx().decision_type == ts.DecisionType.SELECT_CARD
                and int(s.ctx().resolving_card) == 0):
            return n, "reveal"      # committing a headline reveals the other side's card before any resolution
        if (n.turn, n.action_round, n.current_phase) != origin:
            return n, "round"       # the next round's card is another choice, compared in its own right
        if hidden_cards(n, self.human) != list(hidden):
            return n, "reveal"      # reveals real cards: past here it wouldn't be the human's information
        if n.ctx().decision_player != self.human:
            return n, "opponent"
        return n, None

    def _legal(self, s: ts.GameState) -> np.ndarray:
        return np.flatnonzero(np.asarray(ActionEncoder.get_legal_mask(s), dtype=np.uint8))

    def lines(self, start: ts.GameState, human_actions: Sequence[int], seed: int) -> List[Line]:
        """The human's line and the model's: what the reviewer plays here with the search it's rated with.

        At the first decision the playing search's own candidates are tried (the network's top k), and
        the rated rule picks among them. Each candidate is then finished the model's way: every later
        decision in the line is the playing search's pick too. All lines, the human's included, are
        then valued on one fresh set of worlds, so they're compared on the same cards and dice."""
        hidden = hidden_cards(start, self.human)
        origin = (start.turn, start.action_round, start.current_phase)
        hands = self.hands(start, self.final_worlds, seed)
        legal = self._legal(start)
        prior_map: Dict[int, Tuple[float, int]] = {}
        if len(legal) == 1:
            firsts, pick = [int(legal[0])], int(legal[0])
            prior_map[int(legal[0])] = (100.0, 1)
        else:
            self.play.reseed(seed)
            pick = int(self.play.choose([start.clone()])[0])
            firsts = [int(a) for a in self.play.last_stats[0]["candidates"]]
            if pick not in firsts:
                firsts.insert(0, pick)
            lg0, mk0, _ = self.play.last_forward
            if lg0.shape[0] > 0:
                lg_legal = np.flatnonzero(mk0[0])
                vals = lg0[0, lg_legal].astype(np.float64)
                probs = np.exp(vals - np.max(vals))
                probs /= np.sum(probs)
                for rank, idx in enumerate(np.argsort(-probs), 1):
                    prior_map[int(lg_legal[idx])] = (float(probs[idx] * 100.0), int(rank))
        out: List[Line] = []
        # (state, actions, names, penult) for each line still inside the choice; all advance together.
        open_: List[Tuple[ts.GameState, List[int], List[str]]] = [(start, [], [])]
        first = True
        for depth in range(200):
            if not open_:
                break
            steps: List[Tuple[ts.GameState, List[int], List[str], int]] = []
            ask = []
            for s, acts, names in open_:
                if first:
                    steps += [(s, acts, names, a) for a in firsts]
                    continue
                lg = self._legal(s)
                if len(lg) == 1:
                    steps.append((s, acts, names, int(lg[0])))
                else:
                    ask.append((s, acts, names))
            first = False
            if ask:
                self.play.reseed(seed + 1 + depth)
                picks = self.play.choose([s.clone() for s, _, _ in ask])
                steps += [(s, acts, names, int(a)) for (s, acts, names), a in zip(ask, picks)]
            open_ = []
            for s, acts, names, a in steps:
                name = ActionEncoder.get_action_name(s, a)
                nxt, reason = self._next(s, a, hidden, origin)
                if reason is None:
                    open_.append((nxt, acts + [a], names + [name]))
                else:
                    ln = Line(acts + [a], names + [name], s, a, reason)
                    ln.extra["model"] = (acts + [a])[0] == pick
                    out.append(ln)
        else:
            raise RuntimeError("a line of the model's didn't end within 200 decisions")

        h = start
        names: List[str] = []
        penult, last = start, human_actions[-1]
        for a in human_actions:
            names.append(ActionEncoder.get_action_name(h, a))
            penult, last = h, a
            h = h.clone()
            ts.Engine.step_flat(h, a)
        human = Line(list(human_actions), names, penult, last, "human", is_human=True)
        unique: List[Line] = [human]
        seen = {tuple(human.actions): human}
        for ln in out:
            key = tuple(ln.actions)
            if key in seen:
                seen[key].extra["model"] = seen[key].extra.get("model", False) or ln.extra["model"]
            else:
                seen[key] = ln
                unique.append(ln)
        for ln in unique:
            p_info = prior_map.get(int(ln.actions[0]))
            if p_info is not None:
                ln.extra["prior_pct"], ln.extra["prior_rank"] = p_info
            table = self.values(ln.penult, [ln.last], hands, seed)
            ln.per_world = table[0]
            ln.q = float(np.nanmean(table[0]))
        return unique

    # ---- dice counterfactuals -------------------------------------------------------------------

    def die_outcomes(self, penult: ts.GameState, last: int) -> Optional[Dict[str, Any]]:
        """Every roll of the coup or realignment `last` starts, grouped by what it does to the board."""
        probe = penult.clone()
        ts.Engine.step_flat(probe, last)
        if not is_chance(probe):
            return None
        kind = probe.ctx().pending_roll_type
        if kind not in (ts.RollType.COUP, ts.RollType.REALIGNMENT):
            return None
        target = int(probe.ctx().roll_target)
        rolls = [(d,) for d in range(1, 7)] if kind == ts.RollType.COUP else [(a, b) for a in range(1, 7) for b in range(1, 7)]
        groups: Dict[str, Dict[str, Any]] = {}
        for roll in rolls:
            s, record = self._roll(penult, last, roll, None)
            d = ts.state_to_dict(s)
            name = next(n for n, c in d["countries"].items() if int(c["id"]) == target)
            c = d["countries"][name]
            key = f"{c['us_influence']}|{c['ussr_influence']}|{ts.Engine.is_terminal(s)}"
            g = groups.setdefault(key, dict(us=c["us_influence"], ussr=c["ussr_influence"], rolls=[],
                                            terminal=bool(ts.Engine.is_terminal(s)), sample=roll))
            g["rolls"].append(dict(roll=list(roll), record=record))
        before = ts.state_to_dict(penult)["countries"][name]
        return dict(kind="coup" if kind == ts.RollType.COUP else "realign", country=name,
                    us_before=before["us_influence"], ussr_before=before["ussr_influence"], groups=list(groups.values()))

    def _roll(self, penult: ts.GameState, last: int, roll: Sequence[int], key: Optional[int]) -> Tuple[ts.GameState, Dict[str, Any]]:
        """`penult` with `last` played and the dice of its roll forced, and the engine's record of them."""
        s = penult.clone()
        if key is not None:
            s = ts.keyed_key(s, key)
        ts.Engine.step_flat(s, last)
        # One chance node: the acting player's die, and for a realignment the opponent's as well.
        step_checked(s, ts.MicroAction(ts.DecisionType.ROLL_DIE, roll[0], roll[1] if len(roll) > 1 else 0, 0))
        record = ts.state_to_dict(s).get("die_roll") or {}
        return s, {k: record.get(k) for k in ("roll1", "total1", "roll2", "total2", "success", "net_delta")}

    def forced_values(self, penult: ts.GameState, last: int, roll: Optional[Sequence[int]], hands: np.ndarray,
                      seed: int) -> np.ndarray:
        """Each world's value of `last` with its die forced, from the human's side.

        The batch can't force a die, so this plays the same playouts as RolloutBatch step by step:
        same keyed chance, same guard, same stop, same leaf. tests/ in the skill hold it equal to the
        batch, world for world, when no die is forced.
        """
        mover = acting_player(penult)
        rng = seed
        rows: List[Dict[str, Any]] = []
        values = np.full(hands.shape[0], np.nan, dtype=np.float64)
        base_turn, base_ar, base_ph, base_phase = penult.turn, penult.action_round, penult.phasing_player, penult.current_phase
        for w in range(hands.shape[0]):
            rng, key = splitmix(rng)
            s = _world(penult, mover, hands[w], key, self.features)
            if not np.asarray(ActionEncoder.get_legal_mask(s), dtype=np.uint8)[last]:
                continue
            if roll is not None:
                s, _ = self._roll(s, last, roll, key)
            else:
                s = ts.keyed_key(s, key)
                ts.Engine.step_flat(s, last)
            s = _advance(s, key)
            if ts.Engine.is_terminal(s):
                values[w] = _mover_value(s, mover)
                continue
            still = (s.turn == base_turn and s.action_round == base_ar and s.current_phase == base_phase
                     and (s.phasing_player == base_ph or s.current_phase == ts.Phase.HEADLINE))
            r = dict(world=w, s=s, key=key, crossed=-1 if still else 0, turn=s.turn, ar=s.action_round,
                     ph=s.phasing_player, phase=s.current_phase)
            if not _at_stop(r, base_turn, mover):
                rows.append(r)
            else:
                r["leaf"] = True
                rows.append(r)
        live = [r for r in rows if not r.get("leaf")]
        leaves = [r for r in rows if r.get("leaf")]
        for _ in range(600):
            if not live:
                break
            obs = np.stack([observe(r["s"], acting_player(r["s"]), self.features) for r in live])
            masks = np.stack([np.asarray(ActionEncoder.get_legal_mask(r["s"]), dtype=np.uint8) for r in live])
            logits, _v = self.root._net(np.ascontiguousarray(obs, dtype=np.float32), np.ascontiguousarray(masks))
            nxt: List[Dict[str, Any]] = []
            for r, lg, mk in zip(live, logits, masks):
                s = ts.keyed_key(r["s"], r["key"])
                a = _guarded(s, lg, mk)
                ts.Engine.step_flat(s, a)
                s = _advance(s, r["key"])
                r["s"] = s
                if ts.Engine.is_terminal(s):
                    values[r["world"]] = _mover_value(s, mover)
                    continue
                changed = (r["turn"] != s.turn or r["ar"] != s.action_round or r["phase"] != s.current_phase
                           or (r["ph"] != s.phasing_player and not (r["phase"] == ts.Phase.HEADLINE and s.current_phase == ts.Phase.HEADLINE)))
                if changed:
                    r["crossed"] += 1
                    r.update(turn=s.turn, ar=s.action_round, ph=s.phasing_player, phase=s.current_phase)
                if _at_stop(r, base_turn, mover):
                    leaves.append(r)
                else:
                    nxt.append(r)
            live = nxt
        else:
            raise RuntimeError("playouts still running after 600 plies")
        if leaves:
            obs = np.stack([observe(r["s"], mover, self.features) for r in leaves])
            masks = np.stack([np.asarray(ActionEncoder.get_legal_mask(r["s"]), dtype=np.uint8) for r in leaves])
            _lg, v = self.root._net(np.ascontiguousarray(obs, dtype=np.float32), np.ascontiguousarray(masks))
            for r, x in zip(leaves, v):
                values[r["world"]] = float(x)
        return values


def _world(penult: ts.GameState, mover: ts.Player, held: np.ndarray, key: int, features: int) -> ts.GameState:
    """What RolloutBatch.add does to a world with `hands`."""
    base = penult.clone()
    seat_tree(base, features)
    s = ts.place_hand(base, mover, np.ascontiguousarray(held, dtype=np.uint8))
    s.rng_state = key
    return s


def _advance(s: ts.GameState, key: int) -> ts.GameState:
    """keyed_chance.hpp's advance: settle what nobody controls, keying the stream before each step."""
    for _ in range(4096):
        if ts.Engine.is_terminal(s):
            return s
        s = ts.keyed_key(s, key)
        if ts.Engine.auto_advance_step(s, 1) == 0:
            return s
    return s


def _mover_value(s: ts.GameState, mover: ts.Player) -> float:
    u = float(ts.Engine.get_terminal_utility(s))
    return u if mover == ts.Player.US else -u


def _at_stop(r: Dict[str, Any], start_turn: int, mover: ts.Player) -> bool:
    if not (r["crossed"] >= HORIZON or r["s"].turn != start_turn):
        return False
    return acting_player(r["s"]) == mover


def _loses_now(s: ts.GameState, a: int, who: ts.Player) -> bool:
    p = s.clone()
    if not ts.Engine.try_step_flat(p, a):
        return False
    while not ts.Engine.is_terminal(p) and is_chance(p):
        if not ts.Engine.try_step(p, ts.MicroAction(ts.DecisionType.ROLL_DIE, 0, 0, 0)):
            break
    if not ts.Engine.is_terminal(p):
        return False
    u = float(ts.Engine.get_terminal_utility(p))
    return u < 0 if who == ts.Player.US else u > 0


def _guarded(s: ts.GameState, lg: np.ndarray, mask: np.ndarray) -> int:
    """The masked argmax, except a move that loses on the spot gives way to the next of the top four."""
    masked = np.where(mask.astype(bool), lg, -np.inf)
    best = int(np.argmax(masked))
    c = s.ctx()
    guarded = s.defcon <= 2 and (c.decision_type in (ts.DecisionType.SELECT_PLAY_MODE, ts.DecisionType.CHOOSE_BRANCH)
                                 or (c.decision_type == ts.DecisionType.POINT_NODE and c.op_mode == ts.OpMode.COUP))
    if not guarded:
        return best
    who = acting_player(s)
    # Python's stable sort over -logit, so ties break to the lowest index, as the engine's scan does.
    top = sorted((int(a) for a in np.flatnonzero(mask)), key=lambda a: -float(lg[a]))[:4]
    for a in top:
        if not _loses_now(s, a, who):
            return a
    return best

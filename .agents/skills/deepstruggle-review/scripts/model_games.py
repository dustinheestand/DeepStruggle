"""Whole games on the player's own seed, played by models from the first placement to the end.

The reviewer takes the player's side with the search it is rated with, and the opponent is the network the
player actually faced with the workbench's search settings. Each side sees only its own hand, as in a real
game, so these are honest games: the deal and the dice come from the player's seed, the first hands are the
real ones, and the dice and later deals follow the seed once play differs.

A game differs from the next only in the two searchers' own random worlds, so a set of them shows what is
typical on this deal rather than what one roll did. When the reviewer's setup differs from the player's,
the same games are played again with the player's setup forced and the reviewer playing on, game k of one
set paired with game k of the other (the same searcher seeds).
"""
from __future__ import annotations

import collections
import multiprocessing as mp
import re
from math import comb
from concurrent.futures import ProcessPoolExecutor
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

import ts_engine as ts
from bindings.action_encoder import ActionEncoder
from tools.lib.game_step import drain_chance
from tools.lib.player_agent import load_agent

NAME = {ts.Player.USSR: "USSR", ts.Player.US: "US"}
_AGENTS: Dict[str, Any] = {}


def spec_from_inference(path: str, inference: Dict[str, Any]) -> str:
    """A leaderboard player's inference record as a load_agent spec."""
    if inference.get("kind") == "policy":
        return f"temp:0:{path}"
    if inference.get("kind") != "rollout":
        raise ValueError(f"no spec for a {inference.get('kind')!r} player")
    parts = [f"rollout:{path}", str(inference["k"]), str(inference["worlds"]), str(inference["horizon"]), str(inference["rule"]),
             str(inference.get("stop", "boundaries")), str(inference.get("leaf", "mover"))]
    if inference.get("chance") in ("keyed", "keyed2", "keyedsym"):
        parts.append(inference["chance"])
    parts += [f for f in ("aligned", "box4") if inference.get(f)]
    if inference.get("race"):
        parts.append(f"race{inference['race']}")
    return ":".join(parts)


def spec_from_workbench(path: str, search: Optional[str]) -> str:
    """The workbench's search setting (rollout:4:32:4:z2:...) around a checkpoint, or its greedy network."""
    if not search or search in ("none", "policy"):
        return f"temp:0:{path}"
    if not search.startswith("rollout:"):
        raise ValueError(f"the workbench search {search!r} isn't a rollout setting")
    return f"rollout:{path}:{search.split(':', 1)[1]}"


def _init(threads: int) -> None:
    import torch
    torch.set_num_threads(threads)


def _agent(spec: str) -> Any:
    if spec not in _AGENTS:
        _AGENTS[spec] = load_agent(spec, device="cpu")
    return _AGENTS[spec]


def play(job: Dict[str, Any]) -> Dict[str, Any]:
    """One game: `job` holds seed, k (the searchers' seed), side, me (spec), opp (spec), force (flat actions for the
    side's first decisions, or None) and arm (a label)."""
    me = ts.Player.USSR if job["side"] == "USSR" else ts.Player.US
    agents = {me: _agent(job["me"]), (ts.Player.US if me == ts.Player.USSR else ts.Player.USSR): _agent(job["opp"])}
    for i, (p, ag) in enumerate(sorted(agents.items(), key=lambda kv: NAME[kv[0]])):
        if hasattr(ag, "reseed"):
            ag.reseed(job["seed"] + 1000 * job["k"] + i + 1)
        if hasattr(ag, "new_games"):
            # Stepped with step_flat and drain_chance below, not the engine's auto-advance.
            ag.new_games(False)
    force = list(job.get("force") or [])
    st = ts.GameState()
    ts.Engine.init_game(st, job["seed"])
    drain_chance(st, context="start")
    steps: List[Dict[str, Any]] = []
    forced = 0
    while not ts.Engine.is_terminal(st):
        p = st.ctx().decision_player
        if p not in agents:
            raise RuntimeError(f"nobody to decide at step {len(steps) + 1}")
        legal = [int(x) for x in np.flatnonzero(np.asarray(ActionEncoder.get_legal_mask(st)))]
        if p == me and forced < len(force):
            a = force[forced]
            forced += 1
            if a not in legal:
                return dict(job, steps=[], result=None, error=f"the player's setup isn't legal here (decision {forced})")
        elif len(legal) == 1:
            a = legal[0]
        else:
            a = int(agents[p].select_actions_batch([st.clone()])[0])
        for ag in agents.values():
            if hasattr(ag, "observe"):
                ag.observe([0], [st], [a], [1 if p == ts.Player.US else -1])
        steps.append(dict(step_index=len(steps) + 1, flat=a, player=NAME[p], turn=int(st.turn), ar=int(st.action_round),
                          description=ActionEncoder.get_action_name(st, a)))
        ts.Engine.step_flat(st, a)
        drain_chance(st, context="model game")
    u = float(ts.Engine.get_terminal_utility(st))
    winner = "USSR" if u < 0 else "US" if u > 0 else "draw"
    return dict({k: v for k, v in job.items() if k != "force"}, steps=steps,
                result=dict(winner=winner, vp=int(st.victory_points), end_turn=int(st.turn), defcon=int(st.defcon)))


def setup_actions(steps: Sequence[Dict[str, Any]], side: str) -> List[Dict[str, Any]]:
    """The side's setup placements: its first run of influence placements on turn 1, before any card."""
    out: List[Dict[str, Any]] = []
    for s in steps:
        if s["turn"] != 1 or s["ar"] != 0:
            break
        if s["player"] != side:
            if out:
                break
            continue
        if "PointNode" not in s["description"]:
            break
        out.append(s)
    return out


def country(desc: str) -> str:
    m = re.search(r"\(([^)]*)\)\s*$", desc)
    return m.group(1) if m else desc


def placements(steps: Sequence[Dict[str, Any]]) -> str:
    c = collections.Counter(country(s["description"]) for s in steps)
    return ", ".join(f"{k} ×{n}" if n > 1 else k for k, n in sorted(c.items(), key=lambda kv: (-kv[1], kv[0])))


def turn1_cards(steps: Sequence[Dict[str, Any]], side: str) -> List[str]:
    return [country(s["description"]) for s in steps if s["player"] == side and s["turn"] == 1 and "SelectCard" in s["description"]]


def run(seed: int, side: str, me: str, opp: str, n: int, real_steps: Sequence[Dict[str, Any]], workers: int,
        log: Any = print, compare_setup: bool = True) -> Dict[str, Any]:
    """`n` games with the reviewer's own setup and, if it differs from the player's (and `compare_setup`), `n` with
    the player's."""
    ctx = mp.get_context("spawn")
    base = dict(seed=seed, side=side, me=me, opp=opp)
    yours = setup_actions(real_steps, side)
    with ProcessPoolExecutor(max_workers=workers, mp_context=ctx, initargs=(2,), initializer=_init) as pool:
        own = list(pool.map(play, [dict(base, k=k, arm="model", force=None) for k in range(1, n + 1)]))
        log(f"model games: {sum(g['result']['winner'] == side for g in own)} of {n} won", flush=True)
        model_setup = setup_actions(own[0]["steps"], side)
        forced: List[Dict[str, Any]] = []
        if compare_setup and yours and sorted(s["flat"] for s in yours) != sorted(s["flat"] for s in model_setup):
            force = [int(s["flat"]) for s in yours]
            forced = list(pool.map(play, [dict(base, k=k, arm="your setup", force=force) for k in range(1, n + 1)]))
            log(f"your setup: {sum((g['result'] or {}).get('winner') == side for g in forced)} of {n} won", flush=True)
    return dict(own=own, forced=[g for g in forced if g.get("result")], your_setup=placements(yours),
                model_setups=collections.Counter(placements(setup_actions(g["steps"], side)) for g in own).most_common(),
                skipped=sum(1 for g in forced if not g.get("result")))


def summarise(res: Dict[str, Any], side: str) -> Dict[str, Any]:
    """Win counts, VP from the player's side, the reviewer's commonest turn-1 cards, and the paired setup comparison."""
    sign = -1 if side == "USSR" else 1          # VP is positive for the US

    def stats(games: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
        if not games:
            return {}
        return dict(n=len(games), won=sum(g["result"]["winner"] == side for g in games),
                    vp=float(np.mean([sign * g["result"]["vp"] for g in games])),
                    ends=collections.Counter(g["result"]["end_turn"] for g in games).most_common())

    cards = collections.Counter(tuple(turn1_cards(g["steps"], side)) for g in res["own"])
    out = dict(own=stats(res["own"]), forced=stats(res["forced"]), your_setup=res["your_setup"],
               model_setups=res["model_setups"], turn1=[(list(k), v) for k, v in cards.most_common(3)], skipped=res["skipped"])
    if res["forced"]:
        f = {g["k"]: g for g in res["forced"]}
        pairs = collections.Counter((g["result"]["winner"] == side, f[g["k"]]["result"]["winner"] == side)
                                    for g in res["own"] if g["k"] in f)
        only_model, only_yours = pairs[(True, False)], pairs[(False, True)]
        m = only_model + only_yours
        # Two-sided sign test on the pairs whose results differ.
        lo = min(only_model, only_yours)
        p = min(1.0, 2 * sum(comb(m, i) for i in range(lo + 1)) / 2 ** m) if m else 1.0
        out["pairs"] = dict(both_won=pairs[(True, True)], both_lost=pairs[(False, False)], only_model=only_model,
                            only_yours=only_yours, p=p)
    return out

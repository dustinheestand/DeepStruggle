#!/usr/bin/env python3
"""Self-perceived luck audit (cards + dice) for a Deep Struggle game review.

Measures, strictly from one player's (`side` = USSR or US) information set — never reading the
opponent's hidden hand — how much that player's win probability shifted across every random event:

  1. Turn deals (Turns 1..last):
       Expected win% after a random legal deal from that turn transition vs. actual dealt hand.
       - Turns >= 2 use unbiased split-sample top-k headline search on `before` and top-k headline
         search on `after` so raw-policy headline blunders are never miscounted as bad card luck.
       - On reshuffle turns (whenever `TURN_CLEANUP` newly marks opponent cards `HAND_*_KNOWN` via
         card counting), splits total shift into `own_luck` (your hand alone, without assuming
         omniscient opponent-hand deduction) and `reveal_luck` (learning the opponent's known cards).
  2. Mid-turn random card events (every player step that consumes engine PRNG: Five Year Plan,
     Grain Sales to Soviets, Terrorism, Ask Not redraw, Our Man in Tehran peek, etc.):
       - When `side` is the victim of a single-card pull from their own hand, enumerates all k
         equally likely outcomes on shared opponent hands.
       - Otherwise compares determinized pre-event random draws against the actual post-event state
         (conditioning on the opponent's revealed headline card when a headline triggers the pull).
       - Uses general whole-line follow-up search whenever a pull lands inside an immediate follow-up
         decision (e.g. CIA Created 1-op, Grain Sales play/return, Our Man in Tehran discard) so
         raw-policy blunders right after a pull are never counted as card luck.
       - Separates newly revealed opponent-hand info (`reveal_luck`) when a pull reveals hidden cards.
  3. All die rolls (both players' rolls: Coup, War Event, Space Race, Trap Escape, Realignment,
     Summit, Olympic Games — filtering ties on Olympic Games to match live tie-reroll rules):
       - Forbids impossible opponent held scoring cards when the opponent has 0 ARs left this turn
         (or >1 scoring cards with 1 AR left) and is not trapped in Bear Trap / Quagmire.

All numbers are raw win-percentage points (summable across turns, weighting close/early turns
naturally over already-decided turns).

Can be imported by `review_game.py` or run standalone:

    PYTHONPATH=.:build/release .venv/bin/python .agents/skills/deepstruggle-review/scripts/luck_audit.py \\
        GAME_OR_PBP.json [--side USSR|US|both] [--online] [--model m.pt] [--worlds 256] [--update-pbp]
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys
import time
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import fetch_online_game
import ts_engine as ts
from ai.eval.replay_critic import load_actions
from ai.search.pimcts import acting_player
from bindings.action_encoder import ActionEncoder
from bindings.ts_env import observe, seat_tree
from tools.lib.game_step import drain_chance, step_checked
from tools.lib.player_agent import load_agent
from turn_search import DEFAULT_PLAY, HORIZON, MASK64, TurnSearch, _advance, _guarded, _mover_value, splitmix

DEFAULT_LUCK_WORLDS = 256
BEFORE_SEARCH_HANDS = 36
BEFORE_SEARCH_SELECT = 32
BEFORE_SEARCH_EVAL = 24
HEADLINE_TOPK = 4
EAGLE_BEAR_LANDED_DISCARD = 250  # ts::card_ids::EAGLE_BEAR_LANDED_DISCARD


# ---- low-level state helpers -------------------------------------------------------------------

def _scoring_ids(cards: Dict[int, Any]) -> Set[int]:
    return {cid for cid, c in cards.items() if int(c["ops"]) == 0}


def _opp_known_ids(st: ts.GameState, pov: ts.Player) -> Set[int]:
    kl = ts.CardLocation.HAND_US_KNOWN if pov == ts.Player.USSR else ts.CardLocation.HAND_USSR_KNOWN
    return {cid for cid in range(1, 111) if st.get_card_location(cid) == kl}


def _hide_opp_cards(st: ts.GameState, pov: ts.Player, cids: Optional[Set[int]] = None) -> ts.GameState:
    """Return a clone of `st` with opponent `HAND_*_KNOWN` cards (all, or those in `cids`) marked UNKNOWN."""
    out = st.clone()
    kl = ts.CardLocation.HAND_US_KNOWN if pov == ts.Player.USSR else ts.CardLocation.HAND_USSR_KNOWN
    ul = ts.CardLocation.HAND_US_UNKNOWN if pov == ts.Player.USSR else ts.CardLocation.HAND_USSR_UNKNOWN
    targets = range(1, 111) if cids is None else cids
    for cid in targets:
        if out.get_card_location(cid) == kl:
            out.set_card_location(cid, ul)
    return out


def _reveal_opp_cards(st: ts.GameState, pov: ts.Player) -> ts.GameState:
    """Return a clone of `st` with all opponent `HAND_*_UNKNOWN` cards marked KNOWN."""
    out = st.clone()
    kl = ts.CardLocation.HAND_US_KNOWN if pov == ts.Player.USSR else ts.CardLocation.HAND_USSR_KNOWN
    ul = ts.CardLocation.HAND_US_UNKNOWN if pov == ts.Player.USSR else ts.CardLocation.HAND_USSR_UNKNOWN
    for cid in range(1, 111):
        if out.get_card_location(cid) == ul:
            out.set_card_location(cid, kl)
    return out


def _unknown_ids(st: ts.GameState, loc: ts.CardLocation) -> Set[int]:
    return {cid for cid in range(1, 111) if st.get_card_location(cid) == loc}


def _opp_max_scoring_cards(st: ts.GameState, pov: ts.Player) -> Optional[int]:
    """Upper bound on scoring cards `opp` can legally hold without dying at Turn Cleanup, or None if unconstrained.

    Only constrains late in a turn when `opp` has 0 ARs left (cannot hold any scoring card) or 1 AR left
    (cannot hold 2+ scoring cards), and only when `opp` is not currently trapped in Bear Trap / Quagmire
    (a trapped player genuinely can get stuck holding a scoring card).
    """
    if st.current_phase != ts.Phase.ACTION_ROUND:
        return None
    opp = ts.Player.US if pov == ts.Player.USSR else ts.Player.USSR
    d = ts.state_to_dict(st)
    flags = set(d.get("flags") or [])
    if (opp == ts.Player.USSR and "BEAR_TRAP_ACTIVE" in flags) or (opp == ts.Player.US and "QUAGMIRE_ACTIVE" in flags):
        return None
    base_ars = 6 if int(st.turn) <= 3 else 7
    opp_space = int(st.us_space_track) if opp == ts.Player.US else int(st.ussr_space_track)
    my_space = int(st.ussr_space_track) if opp == ts.Player.US else int(st.us_space_track)
    opp_max_ar = base_ars + (1 if opp_space >= 8 > my_space else 0)
    ar = int(st.action_round)
    ph = st.phasing_player
    # In each AR, USSR plays first, then US. At a ROLL_DIE node during ACTION_ROUND:
    # - USSR has already committed its card for `ar` (whether USSR or US is currently phasing).
    # - US has committed its card for `ar` iff US is currently phasing.
    opp_done_this_ar = (opp == ts.Player.USSR) or (ph == ts.Player.US)
    ars_left = (opp_max_ar - ar) if opp_done_this_ar else (opp_max_ar - ar + 1)
    if ars_left <= 0:
        return 0
    if ars_left == 1:
        return 1
    return None


def _require_opp_card_for_action(
    st_b: ts.GameState,
    pov: ts.Player,
    ma: ts.MicroAction,
) -> Optional[int]:
    """If `ma` is an opponent `SELECT_CARD` picking a specific card (1..110), return that card ID
    so determinized worlds keep it in the opponent's hand (e.g. Headline reveal, Space Box 6
    end-of-turn discard, or Missile Envy tie handover)."""
    if (
        acting_player(st_b) != pov
        and ma.decision_type == ts.DecisionType.SELECT_CARD
        and not ma.is_confirm_done()
        and 1 <= int(ma.primary_id) <= 110
    ):
        return int(ma.primary_id)
    return None


def _determinize_worlds(
    st: ts.GameState,
    pov: ts.Player,
    n: int,
    seed: int,
    scoring_ids: Optional[Set[int]] = None,
    max_opp_scoring: Optional[int] = None,
    require_opp_card: Optional[int] = None,
    require_legal_flat: Optional[int] = None,
) -> List[Tuple[ts.GameState, int]]:
    """Sample `n` determinized worlds from `pov`'s knowledge, paired with SplitMix64 rollout keys."""
    opp_key = "US_cards" if pov == ts.Player.USSR else "USSR_cards"
    opp_known_loc = ts.CardLocation.HAND_US_KNOWN if pov == ts.Player.USSR else ts.CardLocation.HAND_USSR_KNOWN
    opp_unk_loc = ts.CardLocation.HAND_US_UNKNOWN if pov == ts.Player.USSR else ts.CardLocation.HAND_USSR_UNKNOWN
    base = st
    # If `require_opp_card` is specified (e.g. opp's revealed headline card, Space Box 6 discard,
    # or Missile Envy tie handover), ensure it stays in opp's hand without rejection sampling over the deck.
    if require_opp_card is not None:
        loc = st.get_card_location(require_opp_card)
        if loc == opp_unk_loc:
            base = st.clone()
            base.set_card_location(require_opp_card, opp_known_loc)

    def _is_flat_legal(w: ts.GameState) -> bool:
        if require_legal_flat is None:
            return True
        mk = np.asarray(ActionEncoder.get_legal_mask(w), dtype=np.uint8)
        return 0 <= require_legal_flat < len(mk) and bool(mk[require_legal_flat])

    out: List[Tuple[ts.GameState, int]] = []
    rng = seed
    attempt = 0
    max_attempts = max(n * (80 if require_legal_flat is not None else 40), 2000)
    while len(out) < n and attempt < max_attempts:
        attempt += 1
        w = ts.determinize(base, pov, (seed * 1_000_003 + attempt) & MASK64, False, True)
        if require_opp_card is not None and base is not st:
            # Restore original UNKNOWN location tag so the observation doesn't falsely see it as pre-known.
            w.set_card_location(require_opp_card, opp_unk_loc)
        if not _is_flat_legal(w):
            continue
        if max_opp_scoring is not None and scoring_ids:
            opp_ids = {c["id"] for c in ts.state_to_dict(w)["hands"][opp_key]}
            if len(opp_ids & scoring_ids) > max_opp_scoring:
                continue
        rng, key = splitmix(rng)
        w.rng_state = key
        out.append((w, key))
    if len(out) < n:
        # Fallback without scoring filter if genuinely impossible (e.g. forced scoring cards in tiny deck),
        # while still enforcing `require_legal_flat` when requested.
        fb_attempts = 0
        while len(out) < n and fb_attempts < max_attempts:
            attempt += 1
            fb_attempts += 1
            w = ts.determinize(base, pov, (seed * 1_000_003 + attempt) & MASK64, False, True)
            if require_opp_card is not None and base is not st:
                w.set_card_location(require_opp_card, opp_unk_loc)
            if not _is_flat_legal(w):
                continue
            rng, key = splitmix(rng)
            w.rng_state = key
            out.append((w, key))
    return out


# ---- batched rollout evaluators ----------------------------------------------------------------

def eval_states_pov(
    states_and_keys: Sequence[Tuple[ts.GameState, int]],
    pov: ts.Player,
    search: TurnSearch,
    base_turn: int,
    base_ar: int,
    base_ph: ts.Player,
    base_phase: ts.Phase,
    until_turn_end: bool = False,
) -> np.ndarray:
    """Evaluate post-chance `(state, key)` worlds from `pov`'s perspective in win-% [0, 100].

    By default matches `TurnSearch.forced_values` (4-AR horizon or turn change, stopping only when
    `pov` is to move). When `until_turn_end=True`, rolls out to the first `pov` decision after
    `base_turn` finishes (or terminal), used for mid-turn card pulls whose impact spans the turn.
    """
    values = np.full(len(states_and_keys), np.nan, dtype=np.float64)
    rows: List[Dict[str, Any]] = []

    def at_stop(r: Dict[str, Any]) -> bool:
        s = r["s"]
        if acting_player(s) != pov:
            return False
        if until_turn_end:
            return int(s.turn) > base_turn
        return r["crossed"] >= HORIZON or int(s.turn) != base_turn

    for i, (s0, key) in enumerate(states_and_keys):
        s = s0.clone()
        seat_tree(s, search.features)
        s = _advance(s, key)
        if ts.Engine.is_terminal(s):
            values[i] = _mover_value(s, pov)
            continue
        still = (
            s.turn == base_turn
            and s.action_round == base_ar
            and s.current_phase == base_phase
            and (s.phasing_player == base_ph or s.current_phase == ts.Phase.HEADLINE)
        )
        r: Dict[str, Any] = dict(
            idx=i,
            s=s,
            key=key,
            crossed=-1 if still else 0,
            turn=s.turn,
            ar=s.action_round,
            ph=s.phasing_player,
            phase=s.current_phase,
        )
        if at_stop(r):
            r["leaf"] = True
        rows.append(r)

    live = [r for r in rows if not r.get("leaf")]
    leaves = [r for r in rows if r.get("leaf")]
    max_plies = 900 if until_turn_end else 600
    for _ in range(max_plies):
        if not live:
            break
        obs = np.stack([observe(r["s"], acting_player(r["s"]), search.features) for r in live])
        masks = np.stack([np.asarray(ActionEncoder.get_legal_mask(r["s"]), dtype=np.uint8) for r in live])
        logits, _v = search.root._net(np.ascontiguousarray(obs, dtype=np.float32), np.ascontiguousarray(masks))
        nxt: List[Dict[str, Any]] = []
        for r, lg, mk in zip(live, logits, masks):
            s = ts.keyed_key(r["s"], r["key"])
            a = _guarded(s, lg, mk)
            ts.Engine.step_flat(s, a)
            s = _advance(s, r["key"])
            r["s"] = s
            if ts.Engine.is_terminal(s):
                values[r["idx"]] = _mover_value(s, pov)
                continue
            changed = (
                r["turn"] != s.turn
                or r["ar"] != s.action_round
                or r["phase"] != s.current_phase
                or (
                    r["ph"] != s.phasing_player
                    and not (r["phase"] == ts.Phase.HEADLINE and s.current_phase == ts.Phase.HEADLINE)
                )
            )
            if changed:
                r["crossed"] += 1
                r.update(turn=s.turn, ar=s.action_round, ph=s.phasing_player, phase=s.current_phase)
            if at_stop(r):
                leaves.append(r)
            else:
                nxt.append(r)
        live = nxt
    else:
        raise RuntimeError(f"luck_audit playouts still running after {max_plies} plies")

    if leaves:
        obs = np.stack([observe(r["s"], pov, search.features) for r in leaves])
        masks = np.stack([np.asarray(ActionEncoder.get_legal_mask(r["s"]), dtype=np.uint8) for r in leaves])
        _lg, v = search.root._net(np.ascontiguousarray(obs, dtype=np.float32), np.ascontiguousarray(masks))
        for r, x in zip(leaves, v):
            values[r["idx"]] = float(x)
    return (values + 1.0) * 50.0


# ---- 1. turn-deal luck with unbiased root search & reshuffle split -----------------------------

def _select_best_headline_idx(vals_2d: np.ndarray) -> int:
    """Pick the best headline candidate index from `(n_cands, n_select)` paired rollouts (row 0 = greedy).

    Requires the best alternative to beat greedy by > 1 paired SE so noisy ties don't trigger false
    switches; used identically by both `_topk_headline_for_hand` and `_unbiased_before_deal_search`.
    """
    means = np.nanmean(vals_2d, axis=1)
    best_i = int(np.argmax(means))
    if best_i == 0:
        return 0
    diff = vals_2d[best_i] - vals_2d[0]
    valid = diff[~np.isnan(diff)]
    if len(valid) == 0:
        return 0
    se = float(np.std(valid) / np.sqrt(len(valid)))
    return best_i if float(np.mean(valid)) > se else 0


def _topk_headline_for_hand(
    s_hand: ts.GameState,
    pov: ts.Player,
    search: TurnSearch,
    n_worlds: int,
    seed: int,
    k_cands: int = HEADLINE_TOPK,
    n_select: int = BEFORE_SEARCH_SELECT,
    hide_opp_after_det: Optional[Set[int]] = None,
) -> Tuple[float, str, float, str]:
    """Split-sample top-k headline search for `pov` matching `_unbiased_before_deal_search`.

    Selects among top-k headlines on `n_select` determinized opponent worlds (with the shared 1-SE
    guard), then values best vs greedy on fresh independent worlds (zero winner's curse). When
    `hide_opp_after_det` is set (reshuffle split), opponent hands are determinized BEFORE stripping
    the `KNOWN` tags so pre-reshuffle opponent cards are never illegally shuffled into the discard pile.
    Returns `(best_win, best_name, greedy_win, greedy_name)`.
    """
    s_probe = s_hand.clone()
    if hide_opp_after_det:
        s_probe = _hide_opp_cards(s_probe, pov, hide_opp_after_det)
    opp_first = acting_player(s_probe) != pov
    if opp_first:
        obs0 = observe(s_probe, acting_player(s_probe), search.features)[None, :]
        mk0 = np.asarray(ActionEncoder.get_legal_mask(s_probe), dtype=np.uint8)[None, :]
        lg0, _ = search.root._net(np.ascontiguousarray(obs0, dtype=np.float32), np.ascontiguousarray(mk0))
        ts.Engine.step_flat(s_probe, _guarded(s_probe, lg0[0], mk0[0]))
    if ts.Engine.is_terminal(s_probe) or acting_player(s_probe) != pov:
        return 0.0, "", 0.0, ""
    obs_p = observe(s_probe, pov, search.features)[None, :]
    mk_p = np.asarray(ActionEncoder.get_legal_mask(s_probe), dtype=np.uint8)[None, :]
    lg_p, _ = search.root._net(np.ascontiguousarray(obs_p, dtype=np.float32), np.ascontiguousarray(mk_p))
    legal = [int(a) for a in np.flatnonzero(mk_p[0])]
    cands = sorted(legal, key=lambda a: -float(lg_p[0, a]))[:k_cands]
    greedy_a = cands[0]
    greedy_name = ActionEncoder.get_action_name(s_probe, greedy_a)
    if len(cands) <= 1:
        return 0.0, greedy_name, 0.0, greedy_name

    n_sel = min(n_select, max(8, n_worlds // 2))
    n_eval = max(BEFORE_SEARCH_EVAL, n_worlds - n_sel)
    worlds_raw = _determinize_worlds(s_hand, pov, n_sel + n_eval, seed)
    if hide_opp_after_det:
        worlds = [(_hide_opp_cards(w, pov, hide_opp_after_det), key) for w, key in worlds_raw]
    else:
        worlds = worlds_raw

    def _step_opp(ws: List[Tuple[ts.GameState, int]]) -> List[Tuple[ts.GameState, int]]:
        if not opp_first:
            return ws
        obs_o = np.stack([observe(w, acting_player(w), search.features) for w, _ in ws])
        mk_o = np.stack([np.asarray(ActionEncoder.get_legal_mask(w), dtype=np.uint8) for w, _ in ws])
        lg_o, _ = search.root._net(np.ascontiguousarray(obs_o, dtype=np.float32), np.ascontiguousarray(mk_o))
        out_w: List[Tuple[ts.GameState, int]] = []
        for (w, key), lg, mk in zip(ws, lg_o, mk_o):
            wc = ts.keyed_key(w.clone(), key)
            ts.Engine.step_flat(wc, _guarded(wc, lg, mk))
            wc.rng_state = key
            out_w.append((wc, key))
        return out_w

    sel_ws = _step_opp(worlds[:n_sel])
    s1_w: List[Tuple[ts.GameState, int]] = []
    for a in cands:
        for w, key in sel_ws:
            wc = ts.keyed_key(w.clone(), key)
            ts.Engine.step_flat(wc, a)
            wc.rng_state = key
            s1_w.append((wc, key))
    s1_vals = eval_states_pov(s1_w, pov, search, int(s_hand.turn), 0, s_hand.phasing_player, s_hand.current_phase)
    best_i = _select_best_headline_idx(s1_vals.reshape(len(cands), n_sel))
    if best_i == 0:
        return 0.0, greedy_name, 0.0, greedy_name

    # Stage 2: evaluate ONLY chosen best vs greedy on fresh independent worlds (zero winner's curse!)
    eval_ws = _step_opp(worlds[n_sel:])
    s2_w: List[Tuple[ts.GameState, int]] = []
    for a in (cands[best_i], greedy_a):
        for w, key in eval_ws:
            wc = ts.keyed_key(w.clone(), key)
            ts.Engine.step_flat(wc, a)
            wc.rng_state = key
            s2_w.append((wc, key))
    s2_vals = eval_states_pov(s2_w, pov, search, int(s_hand.turn), 0, s_hand.phasing_player, s_hand.current_phase)
    s2_means = s2_vals.reshape(2, n_eval).mean(axis=1)
    return (
        float(s2_means[0]),
        ActionEncoder.get_action_name(s_probe, cands[best_i]),
        float(s2_means[1]),
        greedy_name,
    )


def _unbiased_before_deal_search(
    before_st: ts.GameState,
    pov: ts.Player,
    search: TurnSearch,
    turn: int,
    scoring_ids: Set[int],
    n_hands: int = BEFORE_SEARCH_HANDS,
    n_select: int = BEFORE_SEARCH_SELECT,
    n_eval: int = BEFORE_SEARCH_EVAL,
    k_cands: int = HEADLINE_TOPK,
    hide_new_opp_known: Optional[Set[int]] = None,
    before_action: Optional[ts.MicroAction] = None,
    before_flat: Optional[int] = None,
) -> Tuple[float, float]:
    """Unbiased split-sample top-k headline search over `n_hands` random deals for Turn `turn`.

    Uses the exact same `n_select` and 1-SE selection guard as `_topk_headline_for_hand` so
    `E[gain_a - gain_b] == 0`. When `hide_new_opp_known` is set, opponent hands are determinized
    BEFORE hiding newly-known reshuffle tags (preserving legal pre-reshuffle opponent hands).
    Returns `(mean_gain, 0.0)` so `search_mean - greedy_mean` is the unbiased expected search gain.
    """
    side_tag = 1 if pov == ts.Player.USSR else 2
    pre_known = _opp_known_ids(before_st, pov)
    req_opp = _require_opp_card_for_action(before_st, pov, before_action) if before_action is not None else None
    max_opp_sc = 1 if (req_opp is not None and req_opp in scoring_ids) else 0
    pre_worlds = _determinize_worlds(
        before_st, pov, n_hands, 21000 + turn * 100 + side_tag,
        scoring_ids=scoring_ids, max_opp_scoring=max_opp_sc,
        require_opp_card=req_opp,
        require_legal_flat=before_flat if (before_action is not None and acting_player(before_st) != pov) else None,
    )
    dealt_hands: List[ts.GameState] = []
    hand_hide_sets: List[Set[int]] = []
    for k, (w, _key) in enumerate(pre_worlds):
        w.rng_state = (710000 + turn * 10000 + k * 37 + side_tag) & MASK64
        if before_action is not None:
            step_checked(w, before_action)
        else:
            ts.Engine.auto_advance_step(w, 1)
        if ts.Engine.is_terminal(w) or int(w.turn) != turn or w.current_phase != ts.Phase.HEADLINE:
            continue
        nk = (_opp_known_ids(w, pov) - pre_known) if hide_new_opp_known is not None else set()
        dealt_hands.append(w)
        hand_hide_sets.append(nk)
    if not dealt_hands:
        return float("nan"), float("nan")

    need_opp_first = acting_player(dealt_hands[0]) != pov
    cands_per_hand: List[List[int]] = []
    select_ws: List[List[Tuple[ts.GameState, int]]] = []
    eval_ws: List[List[Tuple[ts.GameState, int]]] = []

    for h_idx, sh in enumerate(dealt_hands):
        nk = hand_hide_sets[h_idx]
        s_probe = _hide_opp_cards(sh, pov, nk) if nk else sh.clone()
        if acting_player(s_probe) != pov:
            obs0 = observe(s_probe, acting_player(s_probe), search.features)[None, :]
            mk0 = np.asarray(ActionEncoder.get_legal_mask(s_probe), dtype=np.uint8)[None, :]
            lg0, _ = search.root._net(np.ascontiguousarray(obs0, dtype=np.float32), np.ascontiguousarray(mk0))
            ts.Engine.step_flat(s_probe, _guarded(s_probe, lg0[0], mk0[0]))
        obs_p = observe(s_probe, pov, search.features)[None, :]
        mk_p = np.asarray(ActionEncoder.get_legal_mask(s_probe), dtype=np.uint8)[None, :]
        lg_p, _ = search.root._net(np.ascontiguousarray(obs_p, dtype=np.float32), np.ascontiguousarray(mk_p))
        cands = sorted([int(a) for a in np.flatnonzero(mk_p[0])], key=lambda a: -float(lg_p[0, a]))[:k_cands]
        cands_per_hand.append(cands)
        ws_raw = _determinize_worlds(sh, pov, n_select + n_eval, 500000 + turn * 10000 + h_idx * 100 + side_tag)
        ws = [(_hide_opp_cards(w, pov, nk), key) for w, key in ws_raw] if nk else ws_raw
        select_ws.append(ws[:n_select])
        eval_ws.append(ws[n_select:])

    def step_opp_batch(nested: List[List[Tuple[ts.GameState, int]]]) -> List[List[Tuple[ts.GameState, int]]]:
        if not need_opp_first:
            return nested
        flat = [item for sub in nested for item in sub]
        obs_o = np.stack([observe(w, acting_player(w), search.features) for w, _ in flat])
        mk_o = np.stack([np.asarray(ActionEncoder.get_legal_mask(w), dtype=np.uint8) for w, _ in flat])
        lg_o, _ = search.root._net(np.ascontiguousarray(obs_o, dtype=np.float32), np.ascontiguousarray(mk_o))
        out_flat: List[Tuple[ts.GameState, int]] = []
        for (w, key), lg, mk in zip(flat, lg_o, mk_o):
            wc = ts.keyed_key(w.clone(), key)
            ts.Engine.step_flat(wc, _guarded(wc, lg, mk))
            wc.rng_state = key
            out_flat.append((wc, key))
        res: List[List[Tuple[ts.GameState, int]]] = []
        pos = 0
        for sub in nested:
            res.append(out_flat[pos : pos + len(sub)])
            pos += len(sub)
        return res

    select_ws = step_opp_batch(select_ws)

    s1_jobs: List[Tuple[ts.GameState, int]] = []
    s1_slices: List[Tuple[int, int]] = []
    for h_idx, cands in enumerate(cands_per_hand):
        start = len(s1_jobs)
        for a in cands:
            for w, key in select_ws[h_idx]:
                wc = ts.keyed_key(w.clone(), key)
                ts.Engine.step_flat(wc, a)
                wc.rng_state = key
                s1_jobs.append((wc, key))
        s1_slices.append((start, len(cands)))
    s1_vals = eval_states_pov(s1_jobs, pov, search, turn, 0, dealt_hands[0].phasing_player, dealt_hands[0].current_phase)

    switched_hands: List[int] = []
    best_actions: List[int] = []
    for h_idx, (start, nc) in enumerate(s1_slices):
        best_i = _select_best_headline_idx(s1_vals[start : start + nc * n_select].reshape(nc, n_select))
        best_actions.append(cands_per_hand[h_idx][best_i])
        if best_i != 0:
            switched_hands.append(h_idx)

    if not switched_hands:
        return 0.0, 0.0

    # Only run Stage 2 on hands where search switched away from greedy (unswitched hands contribute exact 0.0)
    sw_eval_ws = step_opp_batch([eval_ws[h_idx] for h_idx in switched_hands])
    s2_best: List[Tuple[ts.GameState, int]] = []
    s2_greedy: List[Tuple[ts.GameState, int]] = []
    for h_idx, ws_h in zip(switched_hands, sw_eval_ws):
        ab = best_actions[h_idx]
        ag = cands_per_hand[h_idx][0]
        for w, key in ws_h:
            wb = ts.keyed_key(w.clone(), key)
            ts.Engine.step_flat(wb, ab)
            wb.rng_state = key
            s2_best.append((wb, key))
            wg = ts.keyed_key(w.clone(), key)
            ts.Engine.step_flat(wg, ag)
            wg.rng_state = key
            s2_greedy.append((wg, key))

    vb = eval_states_pov(s2_best, pov, search, turn, 0, dealt_hands[0].phasing_player, dealt_hands[0].current_phase)
    vg = eval_states_pov(s2_greedy, pov, search, turn, 0, dealt_hands[0].phasing_player, dealt_hands[0].current_phase)
    sw_gain_sum = float(np.nanmean(vb - vg)) * len(switched_hands)
    return sw_gain_sum / len(dealt_hands), 0.0


def _eval_turn_deals(
    turn_deals: Sequence[Dict[str, Any]],
    side: str,
    pov: ts.Player,
    search: TurnSearch,
    scoring_ids: Set[int],
    n_worlds: int,
    online: bool,
) -> List[Dict[str, Any]]:
    side_tag = 1 if pov == ts.Player.USSR else 2
    out: List[Dict[str, Any]] = []
    for td in turn_deals:
        t = int(td["turn"])
        before: Optional[ts.GameState] = td["before"]
        after: ts.GameState = td["after"]
        if ts.Engine.is_terminal(after):
            continue

        if t == 1:
            before_worlds: List[Tuple[ts.GameState, int]] = []
            rng = 10000 + side_tag
            for k in range(n_worlds):
                w = ts.GameState()
                ts.Engine.init_game(w, 500000 + k * 97 + side_tag)
                if online:
                    for p in (ts.Player.US, ts.Player.USSR):
                        w.seat_obs_features(p, ts.OBS_FEATURES_PERSON_RULES)
                drain_chance(w, context="luck t1 rand")
                rng, key = splitmix(rng)
                w.rng_state = key
                before_worlds.append((w, key))
            after_worlds = _determinize_worlds(after, pov, n_worlds, 30000 + t * 100 + side_tag)
            vb = eval_states_pov(before_worlds, pov, search, t, 0, after.phasing_player, after.current_phase)
            va = eval_states_pov(after_worlds, pov, search, t, 0, after.phasing_player, after.current_phase)
            mb, ma_ = float(np.nanmean(vb)), float(np.nanmean(va))
            se = float(np.sqrt(np.nanvar(vb) / len(vb) + np.nanvar(va) / len(va)))
            out.append(
                dict(
                    turn=t,
                    before=mb,
                    after=ma_,
                    own_before=mb,
                    own_after=ma_,
                    luck=ma_ - mb,
                    own_luck=ma_ - mb,
                    reveal_luck=0.0,
                    se=se,
                    reshuffle=False,
                    opp_known_added=0,
                    hand=[c["name"] for c in ts.state_to_dict(after)["hands"][f"{side}_cards"]],
                )
            )
            continue

        assert before is not None
        before_action: Optional[ts.MicroAction] = td.get("before_action")
        before_flat: Optional[int] = td.get("before_flat")
        req_opp = _require_opp_card_for_action(before, pov, before_action) if before_action is not None else None
        max_opp_sc = 1 if (req_opp is not None and req_opp in scoring_ids) else 0
        pre_known = _opp_known_ids(before, pov)
        post_known = _opp_known_ids(after, pov)
        newly_known = post_known - pre_known
        reshuffle = len(newly_known) > 0

        # High-N greedy baseline (variance-reduced anchor)
        pre_ws = _determinize_worlds(
            before, pov, n_worlds, 20000 + t * 100 + side_tag,
            scoring_ids=scoring_ids, max_opp_scoring=max_opp_sc,
            require_opp_card=req_opp,
            require_legal_flat=before_flat if (before_action is not None and acting_player(before) != pov) else None,
        )
        before_ws: List[Tuple[ts.GameState, int]] = []
        for k, (w, key) in enumerate(pre_ws):
            w.rng_state = (700000 + t * 10000 + k * 37 + side_tag) & MASK64
            if before_action is not None:
                step_checked(w, before_action)
            else:
                ts.Engine.auto_advance_step(w, 1)
            if ts.Engine.is_terminal(w) or int(w.turn) != t:
                continue
            w.rng_state = key
            before_ws.append((w, key))
        after_ws = _determinize_worlds(after, pov, n_worlds, 30000 + t * 100 + side_tag)
        vb = eval_states_pov(before_ws, pov, search, t, 0, after.phasing_player, after.current_phase)
        va = eval_states_pov(after_ws, pov, search, t, 0, after.phasing_player, after.current_phase)
        mb_gr, ma_gr = float(np.nanmean(vb)), float(np.nanmean(va))
        se = float(np.sqrt(np.nanvar(vb) / max(1, len(vb)) + np.nanvar(va) / max(1, len(va))))

        # Symmetric split-sample headline correction (zero winner's curse, E[gain_a - gain_b] == 0!)
        n_sel = min(BEFORE_SEARCH_SELECT, max(8, n_worlds // 2))
        if after.current_phase == ts.Phase.HEADLINE:
            aft_srch, _bname, aft_gr_s, _gname = _topk_headline_for_hand(
                after, pov, search, n_worlds, 30000 + t * 100 + side_tag, n_select=n_sel
            )
            bef_srch, bef_gr_s = _unbiased_before_deal_search(
                before, pov, search, t, scoring_ids,
                n_select=n_sel, before_action=before_action, before_flat=before_flat,
            )
            gain_a = aft_srch - aft_gr_s
            gain_b = 0.0 if np.isnan(bef_srch) else (bef_srch - bef_gr_s)
            mb = mb_gr + gain_b
            ma_ = ma_gr + gain_a
        else:
            mb, ma_ = mb_gr, ma_gr
        total_luck = ma_ - mb

        own_mb = mb
        own_ma = ma_
        own_luck = total_luck
        reveal_luck = 0.0
        if reshuffle and after.current_phase == ts.Phase.HEADLINE:
            # Measure own-hand deal luck without assuming card-counting omniscience at reshuffle:
            # determinize ONLY post-reshuffle unknown cards first, THEN strip `newly_known` tags so
            # pre-reshuffle opponent cards stay in the opponent's hand (never illegally swapped into
            # the post-reshuffle discard pile).
            aft_own_srch, _, aft_own_gr, _ = _topk_headline_for_hand(
                after, pov, search, n_worlds, 30000 + t * 100 + side_tag,
                n_select=n_sel, hide_opp_after_det=newly_known,
            )
            bef_own_srch, bef_own_gr = _unbiased_before_deal_search(
                before, pov, search, t, scoring_ids,
                n_select=n_sel, hide_new_opp_known=newly_known,
                before_action=before_action, before_flat=before_flat,
            )
            # Variance-reduced own-hand baseline on the exact same pre/post worlds with newly_known hidden
            before_ws_hid = []
            for w, key in before_ws:
                nk = _opp_known_ids(w, pov) - pre_known
                before_ws_hid.append((_hide_opp_cards(w, pov, nk) if nk else w, key))
            after_ws_hid = [(_hide_opp_cards(w, pov, newly_known), key) for w, key in after_ws]
            vb_h = float(np.nanmean(eval_states_pov(before_ws_hid, pov, search, t, 0, after.phasing_player, after.current_phase)))
            va_h = float(np.nanmean(eval_states_pov(after_ws_hid, pov, search, t, 0, after.phasing_player, after.current_phase)))
            own_mb = vb_h + (0.0 if np.isnan(bef_own_srch) else (bef_own_srch - bef_own_gr))
            own_ma = va_h + (aft_own_srch - aft_own_gr)
            own_luck = own_ma - own_mb
            reveal_luck = total_luck - own_luck

        out.append(
            dict(
                turn=t,
                before=mb,
                after=ma_,
                own_before=own_mb,
                own_after=own_ma,
                luck=total_luck,
                own_luck=own_luck,
                reveal_luck=reveal_luck,
                se=se,
                reshuffle=reshuffle,
                opp_known_added=len(newly_known),
                hand=[c["name"] for c in ts.state_to_dict(after)["hands"][f"{side}_cards"]],
            )
        )
    return out


# ---- 2. mid-turn random card pulls/draws with general follow-up search -------------------------

def _is_immediate_followup(s: ts.GameState) -> bool:
    """True when `s` landed on an immediate follow-up decision inside a resolving event or headline
    (e.g. CIA Created 1-op, Grain Sales play/return, Our Man in Tehran peek, Marshall Plan, etc.),
    rather than normal next-AR card selection."""
    if ts.Engine.is_terminal(s):
        return False
    c = s.ctx()
    if c.decision_player == ts.Player.NONE:
        return False
    if c.decision_type in (
        ts.DecisionType.SELECT_OP_MODE,
        ts.DecisionType.SELECT_PLAY_MODE,
        ts.DecisionType.CHOOSE_BRANCH,
        ts.DecisionType.POINT_NODE,
    ):
        return True
    if c.decision_type == ts.DecisionType.SELECT_CARD and (int(c.resolving_card) != 0 or int(c.pending_op_card) != 0):
        return True
    return False


def _whole_line_followup(
    s_post: ts.GameState,
    pov: ts.Player,
    model: Any,
    search: TurnSearch,
    seed: int,
    until_turn_end: bool,
    search_cache: Dict[Tuple[ts.Player, int, str], TurnSearch],
    eval_worlds: int = 128,
) -> List[int]:
    """Find the best whole follow-up action sequence for `dec = acting_player(s_post)` without peeking
    at `opp`'s hidden hand when `dec != pov`.

    Tries every legal root mode at `SELECT_OP_MODE` / `SELECT_PLAY_MODE` / `CHOOSE_BRANCH` (or policy
    top-4 otherwise), finishing each branch with cached rollout search at the same horizon, then
    scores the finished lines on 128 shared worlds.
    """
    dec = acting_player(s_post)
    # Never let `dec`'s follow-up search read `opp`'s real hidden hand when `pov != dec`:
    # determinize `s_post` from `pov`'s POV so hidden cards of `opp` are replaced with a random legal hand.
    root_s = s_post.clone() if dec == pov else ts.determinize(s_post, pov, seed & MASK64, False, True)
    eval_h = 99 if until_turn_end else HORIZON
    eval_stop = "turn" if until_turn_end else "earlier"
    cache_key = (dec, HORIZON, "earlier")
    if cache_key not in search_cache:
        cfg = dict(DEFAULT_PLAY, k=4, rule="argmax", worlds=16, race=0, horizon=HORIZON, stop="earlier")
        search_cache[cache_key] = TurnSearch(model, dec, 128, 128, cfg)
    dec_search = search_cache[cache_key]

    legal = [int(a) for a in np.flatnonzero(np.asarray(ActionEncoder.get_legal_mask(root_s), dtype=np.uint8))]
    if len(legal) <= 1:
        return legal
    if root_s.ctx().decision_type in (ts.DecisionType.SELECT_OP_MODE, ts.DecisionType.SELECT_PLAY_MODE, ts.DecisionType.CHOOSE_BRANCH):
        firsts = legal
    else:
        obs0 = observe(root_s, dec, search.features)[None, :]
        mk0 = np.asarray(ActionEncoder.get_legal_mask(root_s), dtype=np.uint8)[None, :]
        lg0, _ = search.root._net(np.ascontiguousarray(obs0, dtype=np.float32), np.ascontiguousarray(mk0))
        firsts = sorted(legal, key=lambda a: -float(lg0[0, a]))[:4]

    origin = (root_s.turn, root_s.action_round, root_s.current_phase, root_s.phasing_player)
    lines: List[Tuple[List[int], ts.GameState, int]] = []
    for a0 in firsts:
        cur = root_s.clone()
        acts = [a0]
        pen, last = cur.clone(), a0
        ts.Engine.step_flat(cur, a0)
        for step_k in range(15):
            if ts.Engine.is_terminal(cur) or cur.ctx().decision_player == ts.Player.NONE:
                break
            if acting_player(cur) != dec or (cur.turn, cur.action_round, cur.current_phase, cur.phasing_player) != origin:
                break
            lg = [int(x) for x in np.flatnonzero(np.asarray(ActionEncoder.get_legal_mask(cur), dtype=np.uint8))]
            if len(lg) == 1:
                a = lg[0]
            else:
                dec_search.play.reseed(seed + 17 + step_k)
                a = int(dec_search.play.choose([cur.clone()])[0])
            acts.append(a)
            pen, last = cur.clone(), a
            ts.Engine.step_flat(cur, a)
        lines.append((acts, pen, last))

    # Score all finished branches in ONE vectorized RolloutBatch (shared worlds, full eval_h horizon!)
    hands = dec_search.hands(root_s, eval_worlds, seed + 99)
    hands_c = np.ascontiguousarray(hands)
    batch = ts.RolloutBatch(
        features=dec_search.features,
        seed=seed + 99,
        shared_dice=True,
        guard=True,
        leaf="own",
        keyed=True,
        aligned=True,
        box4=True,
        horizon=eval_h,
        stop=eval_stop,
    )
    valid_indices: List[int] = []
    for idx_l, (_acts, pen, last) in enumerate(lines):
        before_rows = batch.rows()
        batch.add(pen, [last], hands_c.shape[0], hands=hands_c)
        if batch.rows() > before_rows:
            valid_indices.append(idx_l)
    if not valid_indices:
        return lines[0][0]
    dec_search.root._playouts(batch)
    v_all = np.asarray(batch.values(), dtype=np.float64)
    # RolloutBatch adds each `add()` as a separate position index in `row_position()` (or sequentially `worlds_used(p)`)
    best_acts = lines[valid_indices[0]][0]
    best_q = -1e9
    pos_offset = 0
    for p_i, idx_l in enumerate(valid_indices):
        n_used = int(batch.worlds_used(p_i))
        q = float(np.nanmean(v_all[pos_offset : pos_offset + n_used])) if n_used > 0 else -1e9
        pos_offset += n_used
        if q > best_q:
            best_q = q
            best_acts = lines[idx_l][0]
    return best_acts


def _apply_followup_if_legal(w: ts.GameState, acts: Sequence[int], key: int) -> ts.GameState:
    """Apply `acts` to `w` while each action remains legal (e.g. board ops/coups apply to all worlds;
    hand-specific card picks fall back gracefully if a world doesn't contain that card)."""
    if not acts:
        return w
    wc = w.clone()
    for a in acts:
        if ts.Engine.is_terminal(wc) or wc.ctx().decision_player == ts.Player.NONE:
            break
        mk = np.asarray(ActionEncoder.get_legal_mask(wc), dtype=np.uint8)
        if a >= len(mk) or not mk[a]:
            break
        wc = ts.keyed_key(wc, key)
        ts.Engine.step_flat(wc, a)
    wc.rng_state = key
    return wc


def _eval_pull_events(
    pull_events: Sequence[Dict[str, Any]],
    side: str,
    pov: ts.Player,
    model: Any,
    search: TurnSearch,
    cards: Dict[int, Any],
    n_worlds: int,
) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    search_cache: Dict[Tuple[ts.Player, int, str], TurnSearch] = {}
    my_prefix = f"HAND_{side}_"
    for pe in pull_events:
        step_idx = int(pe["step"])
        t = int(pe["turn"])
        ar = int(pe["ar"])
        st_b: ts.GameState = pe["st_before"]
        ma: ts.MicroAction = pe["ma"]
        st_a: ts.GameState = pe["st_after"]
        before_locs: Dict[str, str] = pe["before_locs"]
        after_locs: Dict[str, str] = pe["after_locs"]

        # Mid-turn card events early in a turn (HL..AR3) impact the entire turn; evaluate to end of turn!
        until_turn_end = ar <= 3

        # Cards being played/resolved (committed headlines, active resolving/pending card) aren't random-pull victims!
        hl_cards = {
            int(ma.primary_id),
            int(st_a.headline_us_card),
            int(st_a.headline_ussr_card),
            int(st_b.ctx().resolving_card),
            int(st_b.ctx().pending_op_card),
        } - {0}

        # Identify cards that moved from a hand (victim pull) vs deck (draw/peek)
        lost_from_my_hand = [
            int(k)
            for k in before_locs
            if before_locs[k].startswith(my_prefix)
            and not after_locs[k].startswith(my_prefix)
            and after_locs[k] != "HEADLINE_COMMITTED"
            and int(k) not in hl_cards
        ]

        # Condition determinized worlds on any specific card the opponent chose to reveal/play
        # (e.g. Headline reveal or Missile Envy tie handover) and ensure `ma` is legal in every world.
        req_opp_card = _require_opp_card_for_action(st_b, pov, ma)
        flat_ma: Optional[int] = pe.get("flat")

        # Detect any newly revealed opponent cards (e.g. CIA Created revealing USSR's hand!)
        opp_newly_known = _opp_known_ids(st_a, pov) - _opp_known_ids(st_b, pov)

        # Build human-readable description from public information only:
        # prefer the card that initiated the pull (`st_b` resolving/pending or headline card) over
        # `st_a.ctx().resolving_card` (which may already be a *triggered* card like Special Relationship
        # after Five Year Plan, or a Cuban Missile Crisis cancel prompt after Terrorism).
        rc_b = int(st_b.ctx().resolving_card)
        if rc_b in (49, 85) and ma.decision_type == ts.DecisionType.SELECT_CARD and 1 <= int(ma.primary_id) <= 110:
            # Missile Envy / Star Wars selecting a card whose random-pull event immediately fired
            event_card_id = int(ma.primary_id)
        else:
            event_card_id = rc_b or int(st_b.ctx().pending_op_card)
        if not event_card_id and st_b.current_phase == ts.Phase.HEADLINE:
            # Headline pull (e.g. Five Year Plan, Grain Sales, Terrorism): pick the headline card owned by
            # the opposing side of whoever lost a card from hand!
            lost_ussr = any(
                before_locs[k].startswith("HAND_USSR_")
                and not after_locs[k].startswith("HAND_USSR_")
                and after_locs[k] != "HEADLINE_COMMITTED"
                and int(k) != int(st_a.headline_ussr_card)
                for k in before_locs
            )
            lost_us = any(
                before_locs[k].startswith("HAND_US_")
                and not after_locs[k].startswith("HAND_US_")
                and after_locs[k] != "HEADLINE_COMMITTED"
                and int(k) != int(st_a.headline_us_card)
                for k in before_locs
            )
            if lost_ussr and int(st_a.headline_us_card) > 0:
                event_card_id = int(st_a.headline_us_card)
            elif lost_us and int(st_a.headline_ussr_card) > 0:
                event_card_id = int(st_a.headline_ussr_card)
            elif int(st_a.ctx().resolving_card) in (int(st_a.headline_us_card), int(st_a.headline_ussr_card)) and int(st_a.ctx().resolving_card) > 0:
                event_card_id = int(st_a.ctx().resolving_card)
            else:
                for hl_id in (int(st_a.headline_us_card), int(st_a.headline_ussr_card), int(st_b.headline_us_card), int(st_b.headline_ussr_card)):
                    if hl_id > 0 and after_locs.get(str(hl_id)) in ("DISCARD_PILE", "REMOVED_FROM_GAME"):
                        event_card_id = hl_id
                        break
        if not event_card_id:
            event_card_id = int(st_a.ctx().resolving_card)
        event_name = cards[event_card_id]["name"] if event_card_id in cards else "Random card event"

        # Case A: `pov` lost exactly 1 card from `pov`'s own hand -> enumerate all exact equally likely outcomes!
        enumerated_posts: Dict[int, ts.GameState] = {}
        if len(lost_from_my_hand) == 1:
            actual_cid = lost_from_my_hand[0]
            # Count eligible cards in `pov`'s hand so we stop probing as soon as all outcomes are found!
            n_eligible = sum(
                1
                for k in before_locs
                if before_locs[k].startswith(my_prefix)
                and after_locs[k] != "HEADLINE_COMMITTED"
                and int(k) not in hl_cards
            )
            for probe_seed in range(1, 3000):
                sc = st_b.clone()
                sc.rng_state = probe_seed
                step_checked(sc, ma)
                al = ts.state_to_dict(sc)["card_locations"]
                hits = [
                    int(k)
                    for k in before_locs
                    if before_locs[k].startswith(my_prefix)
                    and not al[k].startswith(my_prefix)
                    and al[k] != "HEADLINE_COMMITTED"
                    and int(k) not in hl_cards
                ]
                if len(hits) == 1 and hits[0] not in enumerated_posts:
                    enumerated_posts[hits[0]] = sc
                    if len(enumerated_posts) >= n_eligible:
                        break
            if actual_cid not in enumerated_posts:
                enumerated_posts[actual_cid] = st_a.clone()

        if len(enumerated_posts) >= 2:
            actual_cid = lost_from_my_hand[0]
            opp_hands = search.hands(st_a, n_worlds, 40000 + step_idx)
            by_card: Dict[str, float] = {}
            for cid, sc in enumerated_posts.items():
                follow_acts = (
                    _whole_line_followup(sc, pov, model, search, 42000 + step_idx * 131 + cid, until_turn_end, search_cache)
                    if _is_immediate_followup(sc)
                    else []
                )
                post_ws: List[Tuple[ts.GameState, int]] = []
                rng = 41000 + step_idx
                for w_idx in range(n_worlds):
                    rng, key = splitmix(rng)
                    w = ts.place_hand(sc, pov, np.ascontiguousarray(opp_hands[w_idx], dtype=np.uint8))
                    w.rng_state = key
                    w = _apply_followup_if_legal(w, follow_acts, key)
                    post_ws.append((w, key))
                v = eval_states_pov(
                    post_ws, pov, search, int(st_a.turn), int(st_a.action_round), st_a.phasing_player, st_a.current_phase,
                    until_turn_end=until_turn_end,
                )
                by_card[cards[cid]["name"]] = float(np.nanmean(v))
            before_w = float(np.mean(list(by_card.values())))
            after_w = by_card[cards[actual_cid]["name"]]
            out.append(
                dict(
                    step=step_idx,
                    turn=t,
                    ar=ar,
                    event=event_name,
                    outcome=cards[actual_cid]["name"],
                    before=before_w,
                    after=after_w,
                    luck=after_w - before_w,
                    pull_luck=after_w - before_w,
                    reveal_luck=0.0,
                    by_card=by_card,
                )
            )
            continue

        # Case B: general Monte Carlo (pulling from opponent's unseen hand, Ask Not redraw, OMIT peek, 2-card Terrorism)
        pre_ws = _determinize_worlds(
            st_b, pov, n_worlds, 45000 + step_idx,
            require_opp_card=req_opp_card,
            require_legal_flat=flat_ma if acting_player(st_b) != pov else None,
        )
        bef_raw: List[Tuple[ts.GameState, int]] = []
        valid_pre_ws: List[Tuple[ts.GameState, int]] = []
        for w, key in pre_ws:
            if flat_ma is not None and acting_player(w) != pov:
                mk = np.asarray(ActionEncoder.get_legal_mask(w), dtype=np.uint8)
                if flat_ma < 0 or flat_ma >= len(mk) or not mk[flat_ma]:
                    continue
            wc = w.clone()
            wc.rng_state = (key ^ 0xA5A5A5A5) & MASK64
            step_checked(wc, ma)
            wc.rng_state = key
            bef_raw.append((wc, key))
            valid_pre_ws.append((w, key))
        if not bef_raw:
            continue

        # Share `followup_cache` between `bef_ws` and `aft_ws` so the exact same follow-up line is used
        # whenever `before` and `after` hit the same card/event (apples-to-apples, zero selection drift!).
        # Only search follow-up keys occurring in >= max(3, n_worlds // 32) worlds (capped at 8) so
        # rare 1-world deck draws don't burn search budget.
        followup_cache: Dict[Tuple[int, int, int], List[int]] = {}
        aft_follow: List[int] = []
        if _is_immediate_followup(st_a):
            aft_fkey = (int(st_a.ctx().resolving_card), int(st_a.ctx().pending_op_card), int(st_a.ctx().decision_type))
            aft_follow = _whole_line_followup(st_a, pov, model, search, 48000 + step_idx, until_turn_end, search_cache)
            followup_cache[aft_fkey] = aft_follow

        fkey_counts: Dict[Tuple[int, int, int], int] = {}
        fkey_sample: Dict[Tuple[int, int, int], ts.GameState] = {}
        for w, _key in bef_raw:
            if _is_immediate_followup(w):
                fkey = (int(w.ctx().resolving_card), int(w.ctx().pending_op_card), int(w.ctx().decision_type))
                fkey_counts[fkey] = fkey_counts.get(fkey, 0) + 1
                if fkey not in fkey_sample:
                    fkey_sample[fkey] = w
        min_count = max(3, n_worlds // 32)
        for fkey, cnt in sorted(fkey_counts.items(), key=lambda kv: -kv[1]):
            if cnt < min_count or len(followup_cache) >= 9:
                break
            if fkey not in followup_cache:
                followup_cache[fkey] = _whole_line_followup(
                    fkey_sample[fkey], pov, model, search, 47000 + step_idx * 31 + len(followup_cache), until_turn_end, search_cache
                )

        bef_ws: List[Tuple[ts.GameState, int]] = []
        for w, key in bef_raw:
            if _is_immediate_followup(w):
                fkey = (int(w.ctx().resolving_card), int(w.ctx().pending_op_card), int(w.ctx().decision_type))
                acts = followup_cache.get(fkey, [])
                bef_ws.append((_apply_followup_if_legal(w, acts, key), key))
            else:
                bef_ws.append((w, key))

        # Reuse the exact same SplitMix64 rollout keys (`valid_pre_ws[i][1]`) on `aft_ws` so `before` and `after`
        # share future dice and card-deal streams (dramatically cutting Monte Carlo variance!).
        aft_raw = _determinize_worlds(st_a, pov, len(valid_pre_ws), 45000 + step_idx)
        aft_ws_pairs: List[Tuple[ts.GameState, int]] = []
        for (w, _k_aft), (_wb, key) in zip(aft_raw, valid_pre_ws):
            w.rng_state = key
            aft_ws_pairs.append((_apply_followup_if_legal(w, aft_follow, key), key))

        vb = eval_states_pov(bef_ws, pov, search, int(st_a.turn), int(st_a.action_round), st_a.phasing_player, st_a.current_phase, until_turn_end=until_turn_end)
        va = eval_states_pov(aft_ws_pairs, pov, search, int(st_a.turn), int(st_a.action_round), st_a.phasing_player, st_a.current_phase, until_turn_end=until_turn_end)
        mb, ma_ = float(np.nanmean(vb)), float(np.nanmean(va))
        total_luck = ma_ - mb
        pull_luck = total_luck
        reveal_luck = 0.0

        # If this pull newly revealed opponent's hand (e.g. CIA Created!), split pure pull vs reveal news!
        if len(opp_newly_known) >= 2:
            st_a_hid = _hide_opp_cards(st_a, pov, opp_newly_known)
            aft_hid_raw = _determinize_worlds(st_a_hid, pov, len(valid_pre_ws), 45000 + step_idx)
            aft_hid_pairs = []
            for (w, _k_aft), (_wb, key) in zip(aft_hid_raw, valid_pre_ws):
                w.rng_state = key
                aft_hid_pairs.append((_apply_followup_if_legal(w, aft_follow, key), key))
            va_h = float(np.nanmean(eval_states_pov(aft_hid_pairs, pov, search, int(st_a.turn), int(st_a.action_round), st_a.phasing_player, st_a.current_phase, until_turn_end=until_turn_end)))
            pull_luck = va_h - mb
            reveal_luck = ma_ - va_h

        # Summarize public outcome card(s) (never leaking hidden cards!)
        moved_public = [
            cards[int(k)]["name"]
            for k in before_locs
            if before_locs[k] != after_locs[k]
            and after_locs[k] in ("DISCARD_PILE", "REMOVED_FROM_GAME", f"HAND_{side}_KNOWN", f"HAND_{side}_UNKNOWN", "PEEKED_TEMP")
            and int(k) != event_card_id
            and int(k) not in hl_cards
        ]
        outcome_label = ", ".join(moved_public[:4]) + ("…" if len(moved_public) > 4 else "") if moved_public else "resolved"
        out.append(
            dict(
                step=step_idx,
                turn=t,
                ar=ar,
                event=event_name,
                outcome=outcome_label,
                before=mb,
                after=ma_,
                luck=total_luck,
                pull_luck=pull_luck,
                reveal_luck=reveal_luck,
            )
        )
    return out


# ---- 2b. deterministic opponent-hand reveals (CIA Created, Lone Gunman, Aldrich Ames) ----------

REVEAL_BEFORE_HANDS = 32
REVEAL_SELECT_WORLDS = 32


def _eval_reveal_events(
    reveal_events: Sequence[Dict[str, Any]],
    side: str,
    pov: ts.Player,
    model: Any,
    search: TurnSearch,
    cards: Dict[int, Any],
    n_worlds: int,
) -> List[Dict[str, Any]]:
    """Measure the win-% shift from learning the opponent's actual hand on deterministic reveal events
    (CIA Created, Lone Gunman, Aldrich Ames Remix) compared to an average random revealed opponent hand.

    Both before (random revealed hands) and after (actual revealed hand) mark the opponent's hand KNOWN
    so only the news of *which* cards they held is measured, never the strategic value of getting a reveal.
    When the reveal lands on an immediate decision by `pov` (e.g. CIA Created / Lone Gunman 1-op or
    Aldrich Ames discard), both sides use symmetric split-sample follow-up search evaluated through the
    end of the turn (early ARs) so raw-policy blunders and winner's curse are avoided.
    """
    out: List[Dict[str, Any]] = []
    search_cache: Dict[Tuple[ts.Player, int, str], TurnSearch] = {}
    for re in reveal_events:
        if re["viewer"] != side:
            continue
        step_idx = int(re["step"])
        t = int(re["turn"])
        ar = int(re["ar"])
        st_a: ts.GameState = re["st_after"]
        newly: Set[int] = set(re["newly_known"])
        if not newly:
            continue
        until_turn_end = ar <= 3
        st_hid = _hide_opp_cards(st_a, pov, newly)
        has_pov_dec = (
            not ts.Engine.is_terminal(st_a)
            and st_a.ctx().decision_player != ts.Player.NONE
            and acting_player(st_a) == pov
            and int(np.asarray(ActionEncoder.get_legal_mask(st_a), dtype=np.uint8).sum()) >= 2
        )

        if has_pov_dec:
            k_hands = min(REVEAL_BEFORE_HANDS, max(8, n_worlds // 8))
            per_hand = max(4, n_worlds // k_hands)
            rand_roots = _determinize_worlds(st_hid, pov, k_hands, 52000 + step_idx * 13)
            before_pairs: List[Tuple[ts.GameState, int]] = []
            for h_i, (w_raw, _) in enumerate(rand_roots):
                w_known = _reveal_opp_cards(w_raw, pov)
                acts_h = _whole_line_followup(
                    w_known, pov, model, search, 53000 + step_idx * 100 + h_i,
                    until_turn_end=until_turn_end, search_cache=search_cache, eval_worlds=REVEAL_SELECT_WORLDS,
                )
                # Independent eval seeds keeping w_known's exact revealed opponent hand fixed!
                eval_ws = _determinize_worlds(w_known, pov, per_hand, 54000 + step_idx * 100 + h_i)
                for ew, ekey in eval_ws:
                    before_pairs.append((_apply_followup_if_legal(ew, acts_h, ekey), ekey))

            acts_act = _whole_line_followup(
                st_a, pov, model, search, 55000 + step_idx,
                until_turn_end=until_turn_end, search_cache=search_cache, eval_worlds=REVEAL_SELECT_WORLDS,
            )
            act_ws = _determinize_worlds(st_a, pov, len(before_pairs), 56000 + step_idx)
            after_pairs = [(_apply_followup_if_legal(aw, acts_act, akey), akey) for aw, akey in act_ws]
        else:
            rand_ws = _determinize_worlds(st_hid, pov, n_worlds, 52000 + step_idx * 13)
            before_pairs = [(_reveal_opp_cards(w, pov), key) for w, key in rand_ws]
            act_ws = _determinize_worlds(st_a, pov, n_worlds, 56000 + step_idx)
            after_pairs = [(aw, bkey) for (aw, _), (_, bkey) in zip(act_ws, before_pairs)]

        vb = eval_states_pov(
            before_pairs, pov, search, int(st_a.turn), int(st_a.action_round),
            st_a.phasing_player, st_a.current_phase, until_turn_end=until_turn_end,
        )
        va = eval_states_pov(
            after_pairs, pov, search, int(st_a.turn), int(st_a.action_round),
            st_a.phasing_player, st_a.current_phase, until_turn_end=until_turn_end,
        )
        mb, ma_ = float(np.nanmean(vb)), float(np.nanmean(va))
        se = float(np.sqrt(np.nanvar(vb) / max(1, len(vb)) + np.nanvar(va) / max(1, len(va))))
        rev_names = [cards[cid]["name"] for cid in sorted(newly) if cid in cards]
        out.append(
            dict(
                step=step_idx,
                turn=t,
                ar=ar,
                event=str(re["event"]),
                card_count=len(newly),
                cards=rev_names,
                before=mb,
                after=ma_,
                luck=ma_ - mb,
                se=se,
            )
        )
    return out


# ---- 3. all die rolls (exact legal space for all 7 RollTypes + late-AR scoring filter) ---------

def _roll_space(rt: str) -> List[Tuple[int, int]]:
    if rt == "OLYMPIC_GAMES":
        # Live play rerolls ties (sp_die + 2 == opp_die), leaving 32 equally likely non-tie outcomes!
        return [(a, b) for a in range(1, 7) for b in range(1, 7) if a + 2 != b]
    if rt in ("REALIGNMENT", "SUMMIT"):
        return [(a, b) for a in range(1, 7) for b in range(1, 7)]
    return [(d, 0) for d in range(1, 7)]


def _state_sig(s: ts.GameState) -> str:
    d = ts.state_to_dict(s)
    board = tuple((k, c["us_influence"], c["ussr_influence"]) for k, c in sorted(d["countries"].items()))
    return json.dumps(
        {
            "t": bool(ts.Engine.is_terminal(s)),
            "u": float(ts.Engine.get_terminal_utility(s)) if ts.Engine.is_terminal(s) else 0.0,
            "vp": d["victory_points"],
            "defcon": d["defcon"],
            "space": d["space"],
            "mil": d["mil_ops"],
            "flags": sorted(d.get("flags", [])),
            "board": board,
            "phase": str(s.current_phase),
            "turn": int(s.turn),
            "ar": int(s.action_round),
        },
        sort_keys=True,
    )


def _roll_label(rt: str, dr: Dict[str, Any], st_c: ts.GameState, roller: str, cards: Dict[int, Any]) -> str:
    if rt == "SPACE_RACE":
        cur_box = int(st_c.us_space_track) if roller == "US" else int(st_c.ussr_space_track)
        return f"Space box {cur_box + 1}"
    if rt == "TRAP_ESCAPE":
        flags = set(ts.state_to_dict(st_c).get("flags") or [])
        trap = "Bear Trap" if "BEAR_TRAP_ACTIVE" in flags else "Quagmire"
        card_nm = dr.get("card_name") or ""
        return f"{trap} ({card_nm})" if card_nm else trap
    if rt == "OLYMPIC_GAMES":
        return "Olympic Games"
    if rt == "SUMMIT":
        return "Summit"
    if rt == "WAR_EVENT":
        cid = int(dr.get("card_id") or 0)
        cname = cards[cid]["name"] if cid in cards else (dr.get("card_name") or "War")
        where = dr.get("country_name") or ""
        return f"{cname} ({where})" if where else cname
    # COUP / REALIGNMENT
    return str(dr.get("country_name") or "")


def _eval_dice(
    die_events: Sequence[Dict[str, Any]],
    pov: ts.Player,
    search: TurnSearch,
    scoring_ids: Set[int],
    n_worlds: int,
) -> List[Dict[str, Any]]:
    side_tag = 1 if pov == ts.Player.USSR else 2
    out: List[Dict[str, Any]] = []
    for de in die_events:
        st_c: ts.GameState = de["st_at_chance"]
        rt = str(de["roll_type"])
        actual_sig = _state_sig(de["st_after_roll"])
        groups: Dict[str, Dict[str, Any]] = {}
        for r1, r2 in _roll_space(rt):
            sc = st_c.clone()
            step_checked(sc, ts.MicroAction(ts.DecisionType.ROLL_DIE, r1, r2, 0))
            sig = _state_sig(sc)
            g = groups.setdefault(sig, dict(sig=sig, sample=(r1, r2), n=0))
            g["n"] += 1
        if actual_sig not in groups:
            # Defensive fallback (e.g. unusual forced tie): include actual roll explicitly
            r1, r2 = de["actual_roll"]
            groups[actual_sig] = dict(sig=actual_sig, sample=(r1, r2), n=1)
        total_n = sum(g["n"] for g in groups.values())

        max_opp_sc = _opp_max_scoring_cards(st_c, pov)
        base_ws = _determinize_worlds(
            st_c, pov, n_worlds, 60000 + int(de["step"]) * 10 + side_tag,
            scoring_ids=scoring_ids, max_opp_scoring=max_opp_sc,
        )
        group_wins: Dict[str, float] = {}
        group_vecs: Dict[str, np.ndarray] = {}
        for sig, g in groups.items():
            r1, r2 = g["sample"]
            post_ws: List[Tuple[ts.GameState, int]] = []
            for w, key in base_ws:
                wc = ts.keyed_key(w.clone(), key)
                step_checked(wc, ts.MicroAction(ts.DecisionType.ROLL_DIE, r1, r2, 0))
                wc.rng_state = key
                post_ws.append((wc, key))
            v = eval_states_pov(post_ws, pov, search, int(st_c.turn), int(st_c.action_round), st_c.phasing_player, st_c.current_phase)
            group_wins[sig] = float(np.nanmean(v))
            group_vecs[sig] = v

        exp_win = sum((g["n"] / total_n) * group_wins[sig] for sig, g in groups.items())
        act_win = group_wins[actual_sig]
        exp_vec = sum((g["n"] / total_n) * group_vecs[sig] for sig, g in groups.items())
        diff_vec = group_vecs[actual_sig] - exp_vec
        se = float(np.nanstd(diff_vec) / max(1.0, np.sqrt(np.sum(~np.isnan(diff_vec)))))
        out.append(
            dict(
                step=int(de["step"]),
                turn=int(de["turn"]),
                ar=int(de["ar"]),
                roller=str(de["roller"]),
                roll_type=rt,
                label=str(de["label"]),
                actual_roll=list(de["actual_roll"]),
                success=de["success"],
                before=exp_win,
                after=act_win,
                luck=act_win - exp_win,
                min_win=min(group_wins.values()),
                max_win=max(group_wins.values()),
                se=se,
            )
        )
    return out


# ---- main entry point --------------------------------------------------------------------------

def _reveal_event_name(st_after: ts.GameState, st_before: ts.GameState, cards: Dict[int, Any]) -> str:
    for cid in (
        int(st_after.ctx().pending_op_card),
        int(st_after.ctx().resolving_card),
        int(st_before.ctx().resolving_card),
        int(st_before.ctx().pending_op_card),
    ):
        if cid in cards:
            return str(cards[cid]["name"])
    return "Hand reveal"


def collect_chance_events(
    replay_path: str,
    cards: Dict[int, Any],
    online: bool = False,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Walk the verified replay and capture Turn Deals, Random Pulls, Deterministic Hand Reveals, and Die Rolls."""
    seed, steps = load_actions(replay_path)
    st = ts.GameState()
    ts.Engine.init_game(st, seed)
    if online:
        for p in (ts.Player.US, ts.Player.USSR):
            st.seat_obs_features(p, ts.OBS_FEATURES_PERSON_RULES)
    drain_chance(st, context="luck start")

    turn_deals: List[Dict[str, Any]] = [dict(turn=1, before=None, after=st.clone())]
    pull_events: List[Dict[str, Any]] = []
    reveal_events: List[Dict[str, Any]] = []
    die_events: List[Dict[str, Any]] = []

    def _record_reveals(
        st_b: ts.GameState,
        st_a: ts.GameState,
        unk_us_b: Set[int],
        unk_ussr_b: Set[int],
        step_idx: int,
        rec: Dict[str, Any],
    ) -> None:
        # Cards that transitioned directly from HAND_<OPP>_UNKNOWN -> HAND_<OPP>_KNOWN
        newly_to_ussr = sorted(cid for cid in unk_us_b if st_a.get_card_location(cid) == ts.CardLocation.HAND_US_KNOWN)
        newly_to_us = sorted(cid for cid in unk_ussr_b if st_a.get_card_location(cid) == ts.CardLocation.HAND_USSR_KNOWN)
        if newly_to_ussr:
            reveal_events.append(
                dict(
                    step=step_idx,
                    turn=int(rec["turn"]),
                    ar=int(rec["ar"]),
                    viewer="USSR",
                    event=_reveal_event_name(st_a, st_b, cards),
                    newly_known=newly_to_ussr,
                    st_after=st_a.clone(),
                )
            )
        if newly_to_us:
            reveal_events.append(
                dict(
                    step=step_idx,
                    turn=int(rec["turn"]),
                    ar=int(rec["ar"]),
                    viewer="US",
                    event=_reveal_event_name(st_a, st_b, cards),
                    newly_known=newly_to_us,
                    st_after=st_a.clone(),
                )
            )

    for rec in steps:
        step_idx = int(rec["step_index"])
        st_before = st.clone()
        before_turn = int(st_before.turn)
        is_space6_discard = int(st_before.ctx().resolving_card) == EAGLE_BEAR_LANDED_DISCARD
        before_rng = int(st.rng_state)
        before_locs = ts.state_to_dict(st)["card_locations"]
        unk_us_b = _unknown_ids(st_before, ts.CardLocation.HAND_US_UNKNOWN)
        unk_ussr_b = _unknown_ids(st_before, ts.CardLocation.HAND_USSR_UNKNOWN)
        flat = int(rec["flat"])
        # Decode MicroAction cleanly from the step (load_actions provides `flat`, decode via replay step or encode)
        # Step with step_flat on live state, and capture the MicroAction from the replay json if present
        ma = _step_micro_action(st_before, flat, rec)
        ts.Engine.step_flat(st, flat)
        was_pull = int(st.rng_state) != before_rng
        if is_space6_discard:
            # Eagle/Bear Has Landed (Space Box 6) end-of-turn discard immediately runs finish_end_turn -> start_turn,
            # dealing the next turn's cards inside step_flat. Record that transition as a turn deal, not a mid-turn pull.
            if not ts.Engine.is_terminal(st) and int(st.turn) == before_turn + 1:
                turn_deals.append(
                    dict(
                        turn=int(st.turn),
                        before=st_before,
                        after=st.clone(),
                        before_action=ma,
                        before_flat=flat,
                    )
                )
        elif was_pull:
            pull_events.append(
                dict(
                    step=step_idx,
                    turn=int(rec["turn"]),
                    ar=int(rec["ar"]),
                    player=str(rec["player"]),
                    st_before=st_before,
                    ma=ma,
                    flat=flat,
                    st_after=st.clone(),
                    before_locs=before_locs,
                    after_locs=ts.state_to_dict(st)["card_locations"],
                )
            )
        else:
            _record_reveals(st_before, st, unk_us_b, unk_ussr_b, step_idx, rec)

        while not ts.Engine.is_terminal(st) and st.ctx().decision_player == ts.Player.NONE:
            dt = st.ctx().decision_type
            rt = st.ctx().pending_roll_type if dt == ts.DecisionType.ROLL_DIE else None
            st_at_chance = st.clone()
            if rt == ts.RollType.TURN_CLEANUP:
                t_from = int(st.turn)
                if ts.Engine.auto_advance_step(st, 1) == 0:
                    break
                if not ts.Engine.is_terminal(st) and int(st.turn) == t_from + 1:
                    turn_deals.append(dict(turn=int(st.turn), before=st_at_chance, after=st.clone()))
            else:
                unk_us_c = _unknown_ids(st_at_chance, ts.CardLocation.HAND_US_UNKNOWN)
                unk_ussr_c = _unknown_ids(st_at_chance, ts.CardLocation.HAND_USSR_UNKNOWN)
                if ts.Engine.auto_advance_step(st, 1) == 0:
                    break
                dr = ts.state_to_dict(st).get("die_roll") or {}
                rt_name = str(rt).split(".")[-1] if rt else "UNKNOWN"
                roller = str(dr.get("roller") or rec["player"])
                die_events.append(
                    dict(
                        step=step_idx,
                        turn=int(rec["turn"]),
                        ar=int(rec["ar"]),
                        roller=roller,
                        roll_type=rt_name,
                        label=_roll_label(rt_name, dr, st_at_chance, roller, cards),
                        actual_roll=(int(dr.get("roll1", 0)), int(dr.get("roll2", 0))),
                        success=dr.get("success"),
                        st_at_chance=st_at_chance,
                        st_after_roll=st.clone(),
                    )
                )
                # E.g. CIA Created / Lone Gunman played Ops-first: reveal fires immediately after the coup/realign die.
                _record_reveals(st_at_chance, st, unk_us_c, unk_ussr_c, step_idx, rec)
    return turn_deals, pull_events, reveal_events, die_events


def _step_micro_action(st: ts.GameState, flat: int, rec: Dict[str, Any]) -> ts.MicroAction:
    act = rec.get("action")
    if isinstance(act, dict) and "decision_type" in act:
        return ts.MicroAction(
            ts.DecisionType(act["decision_type"]),
            int(act["primary_id"]),
            int(act["secondary_id"]),
            int(act["flags"]),
        )
    return ts.decode_flat_action(st, flat)


def run_luck_audit(
    replay_path: str,
    side: str,
    model: Any,
    cards: Dict[int, Any],
    online: bool = False,
    worlds: int = DEFAULT_LUCK_WORLDS,
    play: Optional[Dict[str, Any]] = None,
    only_turns: Optional[Set[int]] = None,
) -> Dict[str, Any]:
    """Run the complete self-perceived luck audit for `side` (`USSR` or `US`)."""
    t0 = time.time()
    pov = ts.Player.USSR if side == "USSR" else ts.Player.US
    search = TurnSearch(model, pov, worlds, worlds, play or DEFAULT_PLAY)
    scoring_ids = _scoring_ids(cards)

    turn_deals, pull_events, reveal_events, die_events = collect_chance_events(replay_path, cards, online=online)
    if only_turns is not None:
        turn_deals = [x for x in turn_deals if int(x["turn"]) in only_turns]
        pull_events = [x for x in pull_events if int(x["turn"]) in only_turns]
        reveal_events = [x for x in reveal_events if int(x["turn"]) in only_turns]
        die_events = [x for x in die_events if int(x["turn"]) in only_turns]

    deals = _eval_turn_deals(turn_deals, side, pov, search, scoring_ids, worlds, online=online)
    pulls = _eval_pull_events(pull_events, side, pov, model, search, cards, worlds)
    reveals = _eval_reveal_events(reveal_events, side, pov, model, search, cards, worlds)
    dice = _eval_dice(die_events, pov, search, scoring_ids, worlds)

    # Aggregate totals & turn-by-turn rows (counts computed directly from `len()`, never hardcoded!)
    deal_own_sum = sum(r["own_luck"] for r in deals)
    deal_rev_sum = sum(r["reveal_luck"] for r in deals)
    deal_total_sum = sum(r["luck"] for r in deals)
    pull_sum = sum(r["luck"] for r in pulls)
    reveal_sum = sum(r["luck"] for r in reveals)
    dice_sum = sum(r["luck"] for r in dice)

    by_type: Dict[str, Dict[str, Any]] = {}
    for r in dice:
        rt = r["roll_type"]
        entry = by_type.setdefault(rt, dict(count=0, luck=0.0))
        entry["count"] += 1
        entry["luck"] += r["luck"]

    all_turns = sorted(
        {r["turn"] for r in deals}
        | {r["turn"] for r in pulls}
        | {r["turn"] for r in reveals}
        | {r["turn"] for r in dice}
    )
    by_turn: List[Dict[str, Any]] = []
    for t in all_turns:
        d_row = next((r for r in deals if r["turn"] == t), None)
        d_own = d_row["own_luck"] if d_row else 0.0
        d_rev = d_row["reveal_luck"] if d_row else 0.0
        p_t = sum(r["luck"] for r in pulls if r["turn"] == t)
        rv_t = sum(r["luck"] for r in reveals if r["turn"] == t)
        di_t = sum(r["luck"] for r in dice if r["turn"] == t)
        by_turn.append(
            dict(
                turn=t,
                own_deal=d_own,
                reshuffle_reveal=d_rev,
                pulls=p_t,
                hand_reveals=rv_t,
                dice=di_t,
                total_own=d_own + p_t + rv_t + di_t,
                total_with_reveal=d_own + d_rev + p_t + rv_t + di_t,
                reshuffle=bool(d_row and d_row["reshuffle"]),
            )
        )

    summary = dict(
        own_deals=deal_own_sum,
        reshuffle_reveals=deal_rev_sum,
        total_deals=deal_total_sum,
        pulls=pull_sum,
        pull_count=len(pulls),
        hand_reveals=reveal_sum,
        hand_reveal_count=len(reveals),
        card_own=deal_own_sum + pull_sum + reveal_sum,
        card_with_reveal=deal_total_sum + pull_sum + reveal_sum,
        dice=dice_sum,
        dice_count=len(dice),
        dice_own=sum(r["luck"] for r in dice if r["roller"] == side),
        dice_opp=sum(r["luck"] for r in dice if r["roller"] != side),
        dice_by_type=by_type,
        combined_own=deal_own_sum + pull_sum + reveal_sum + dice_sum,
        combined_with_reveal=deal_total_sum + pull_sum + reveal_sum + dice_sum,
        has_reshuffles=any(r["reshuffle"] for r in deals),
        worlds=worlds,
        elapsed_s=round(time.time() - t0, 1),
    )
    print(
        f"luck audit ({side}): own_deals={deal_own_sum:+.1f} hand_reveals={reveal_sum:+.1f} ({len(reveals)}) "
        f"reshuffle_rev={deal_rev_sum:+.1f} pulls={pull_sum:+.1f} ({len(pulls)}) "
        f"dice={dice_sum:+.1f} ({len(dice)} rolls) combined={summary['combined_own']:+.1f} ({summary['elapsed_s']:.0f}s)",
        flush=True,
    )
    return dict(side=side, summary=summary, by_turn=by_turn, deals=deals, pulls=pulls, reveals=reveals, dice=dice)


def _load_cards() -> Dict[int, Any]:
    cl = json.load(open("rules/cards.json"))
    cl = cl["cards"] if isinstance(cl, dict) and "cards" in cl else cl
    return {int(c["id"]): c for c in (cl if isinstance(cl, list) else cl.values())}


def main() -> None:
    ap = argparse.ArgumentParser(description="Self-perceived luck audit for a Deep Struggle replay, play.html URL, or review JSON.")
    ap.add_argument("target", nargs="?", help="play.html/relay URL, RoomSnapshot JSON, replay (.tslog.json), or existing play_by_play.json")
    ap.add_argument("--latest", action="store_true", help="audit the latest non-empty online room from GET /rooms")
    ap.add_argument("--room", help="audit a specific online room ID from GET /rooms")
    ap.add_argument("--side", choices=["USSR", "US", "both"], default=None)
    ap.add_argument("--online", action="store_true", help="Two-person online game (auto-detected for online URLs and online replays)")
    ap.add_argument("--relay", help=f"Play relay base URL for play.html links (default: TS_PLAY_ENDPOINT or {fetch_online_game.DEFAULT_PLAY_RELAY})")
    ap.add_argument("--token", help=f"Bearer token for GET /rooms (default: TS_PLAY_INDEX_TOKEN or {fetch_online_game.DEFAULT_TOKEN_PATH})")
    ap.add_argument("--model", help="Path to reviewer checkpoint .pt (inferred from play_by_play.json if omitted)")
    ap.add_argument("--worlds", type=int, default=DEFAULT_LUCK_WORLDS)
    ap.add_argument("--turns", help="Only audit these turns, e.g. 1,2")
    ap.add_argument("--update-pbp", action="store_true", help="Write luck audit into target play_by_play.json and re-render HTML")
    a = ap.parse_args()

    cards = _load_cards()
    only = {int(x) for x in a.turns.split(",")} if a.turns else None
    online = bool(a.online)
    doc: Dict[str, Any]
    src: Optional[pathlib.Path] = None

    if a.latest or a.room:
        dest, doc, _ = fetch_online_game.fetch_indexed_and_rebuild(room_id=a.room, relay=a.relay, token=a.token)
        replay_path = str(dest)
        online = True
        sides = ["USSR", "US"] if a.side in (None, "both") else [a.side]
        if not a.model:
            import review_game
            model_path = review_game.strongest_model()["path"]
        else:
            model_path = a.model
        play = DEFAULT_PLAY
    elif not a.target:
        ap.error("provide a target file/URL, or --latest / --room <id>")
        return
    elif fetch_online_game.is_online_url(a.target):
        dest, doc, _ = fetch_online_game.fetch_and_rebuild(a.target, relay=a.relay)
        replay_path = str(dest)
        online = True
        seat_side = doc["metadata"].get("seat_side")
        if a.side == "both" or (a.side is None and seat_side not in ("US", "USSR")):
            sides = ["USSR", "US"]
        else:
            sides = [a.side or str(seat_side)]
        if not a.model:
            import review_game
            model_path = review_game.strongest_model()["path"]
        else:
            model_path = a.model
        play = DEFAULT_PLAY
    else:
        src = pathlib.Path(a.target)
        doc = json.load(open(src))
        if fetch_online_game.is_room_snapshot(doc):
            dest, doc = fetch_online_game.rebuild_snapshot(doc)
            replay_path = str(dest)
            online = True
            seat_side = doc["metadata"].get("seat_side")
            if a.side == "both" or (a.side is None and seat_side not in ("US", "USSR")):
                sides = ["USSR", "US"]
            else:
                sides = [a.side or str(seat_side)]
            if not a.model:
                import review_game
                model_path = review_game.strongest_model()["path"]
            else:
                model_path = a.model
            play = DEFAULT_PLAY
        elif "data" in doc and "meta" in doc:
            # Target is an existing play_by_play.json
            replay_path = doc["meta"]["replay"]
            online = bool(
                online
                or doc["meta"].get("online")
                or "_online_" in str(doc["meta"].get("source", ""))
                or "_online_" in str(doc["meta"].get("replay", ""))
            )
            sides = [doc["data"]["side"]] if a.side is None else (["USSR", "US"] if a.side == "both" else [a.side])
            model_path = a.model or doc["reviewer"]["path"]
            inference = doc["reviewer"].get("inference") or {}
            play = inference if inference.get("kind") == "rollout" else DEFAULT_PLAY
        else:
            replay_path = str(src)
            det_online, _, _ = fetch_online_game.detect_online_replay(replay_path, doc)
            online = bool(online or det_online)
            sides = ["USSR", "US"] if a.side in (None, "both") else [a.side]
            if not a.model:
                import review_game
                model_path = review_game.strongest_model()["path"]
            else:
                model_path = a.model
            play = DEFAULT_PLAY

    model = load_agent(model_path, device="cpu").model.eval()
    results: Dict[str, Any] = {}
    for s in sides:
        results[s] = run_luck_audit(replay_path, s, model, cards, online=online, worlds=a.worlds, play=play, only_turns=only)

    if a.update_pbp and src is not None and "data" in doc and "meta" in doc:
        import review_game
        side = doc["data"]["side"]
        doc["luck"] = results[side]
        json.dump(doc, open(src, "w"), indent=0, default=str)
        worlds_txt = f"{a.worlds} worlds per deal/roll"
        out_html = src.with_suffix(".html")
        out_html.write_text(review_game.render(doc["data"], doc["meta"], cards, doc["reviewer"], worlds_txt, games=doc.get("games"), luck=doc.get("luck")))
        print(f"UPDATED {src} and {out_html}")


if __name__ == "__main__":
    main()

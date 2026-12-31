#!/usr/bin/env python3
"""Human-friendly turn-line & mid-turn disagreement post-game review prototype.

Builds on an existing `play_by_play.json` (for per-move honest 512-world search evaluations
and the self-perceived luck audit) and adds:

  1. Full-turn model-vs-model example lines (1-2 per turn) using both players' actual hands
     dealt that turn (each model still sees only its own hand during play):
       - Line 1 (Matched Head-to-Head): dice luck steered (via 32-world rollout luck) to
         match the actual turn's dice luck insofar as possible, and the simulated opponent
         given an error budget matching the real opponent's measured turn errors.
       - Line 2 (Principled / Alternative): model vs full-strength model under neutral
         (median-luck) dice — or an alternative viable opening if Line 1 was already clean.
  2. Mid-turn disagreement sample continuations: for each distinct strong mid-turn
     disagreement, plays out the rest of the turn from that exact board and remaining hands
     starting with the model's preferred move (with matched remaining dice luck and opponent
     error) right alongside what actually happened in the rest of the turn.
  3. Relevance-filtered board & outcome diffs: only shows regions active in that turn (or
     from that mid-turn fork onward), tucking untouched regions behind a collapsible toggle.

Run from the repo root:
    PYTHONPATH=.:build/release .venv/bin/python \\
        .agents/skills/deepstruggle-review/scripts/narrative_report.py \\
        reviews/online_<room>_<side>/play_by_play.json
"""
from __future__ import annotations

import argparse
import html
import json
import math
import pathlib
import re
import sys
import time
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import fetch_online_game
import luck_audit
import review_game
import ts_engine as ts
from ai.eval.replay_critic import load_actions
from ai.search.pimcts import acting_player
from ai.search.rollout_root import RolloutConfig, RolloutRoot
from bindings.action_encoder import ActionEncoder
from bindings.ts_env import observe, seat_tree
from tools.lib.game_ending import classify_game_ending_reason
from tools.lib.game_step import drain_chance, step_checked
from tools.lib.player_agent import load_agent
from turn_search import (
    DEFAULT_PLAY,
    MASK64,
    TurnSearch,
    _guarded,
    _loses_now,
    is_chance,
    play_config,
)

# ---- Map & Card Metadata -------------------------------------------------------------------------

REGIONS: List[Tuple[str, Any]] = list(review_game.REGIONS)
REGION_ORDER: List[str] = [name for name, _ in REGIONS]
SCORING_CARD_TO_REGION: Dict[int, str] = {
    1: "Asia",
    2: "Europe",
    3: "Middle East",
    37: "Central America",
    38: "Asia",  # Southeast Asia Scoring
    79: "Africa",
    81: "South America",
}

DICE_STEER_WORLDS = 32
EOT_DEAL_WORLDS = 32
OPP_BLUNDER_WORLDS = 32
OPP_BLUNDER_K = 8
EAGLE_BEAR_LANDED_DISCARD = 250  # ts::card_ids::EAGLE_BEAR_LANDED_DISCARD


def load_cards_and_map() -> Tuple[Dict[int, Any], Dict[str, Any]]:
    cl = json.load(open("rules/cards.json"))
    cl = cl["cards"] if isinstance(cl, dict) and "cards" in cl else cl
    cards = {int(c["id"]): c for c in (cl if isinstance(cl, list) else cl.values())}
    mp = json.load(open("rules/map.json"))
    countries = {c["name"]: c for c in mp["countries"]}
    return cards, countries


def _other_side(side: str) -> str:
    return "US" if side == "USSR" else "USSR"


def _player_enum(side: str) -> ts.Player:
    return ts.Player.USSR if side == "USSR" else ts.Player.US


def _player_str(p: ts.Player) -> str:
    return "USSR" if p == ts.Player.USSR else ("US" if p == ts.Player.US else "NONE")


# ---- Board Snapshot & Region Analysis ------------------------------------------------------------

def board_snapshot(st: ts.GameState, side: str) -> Dict[str, Any]:
    """Full board & both hands (for hindsight turn-line rendering), plus per-region scoring."""
    d = ts.state_to_dict(st)
    regions: Dict[str, Dict[str, Any]] = {}
    for name, reg_enum in REGIONS:
        e = ts.Scoring.evaluate_region(st, reg_enum)
        regions[name] = dict(
            region=name,
            ussr_bg=int(e.ussr_battlegrounds),
            us_bg=int(e.us_battlegrounds),
            ussr_c=int(e.ussr_countries),
            us_c=int(e.us_countries),
            ussr=str(e.ussr_status).split(".")[-1].title(),
            us=str(e.us_status).split(".")[-1].title(),
            vp=int(e.net_delta),
        )
    terminal = bool(ts.Engine.is_terminal(st))
    term_info: Optional[Dict[str, Any]] = None
    if terminal:
        u = float(ts.Engine.get_terminal_utility(st))
        winner = "USSR" if u < 0 else ("US" if u > 0 else "DRAW")
        term_info = dict(
            winner=winner,
            reason=classify_game_ending_reason(st),
            vp=int(st.victory_points),
            turn=int(st.turn),
        )
    return dict(
        vp=int(d["victory_points"]),
        defcon=int(d["defcon"]),
        space=dict(d["space"]),
        mil_ops=dict(d["mil_ops"]),
        china=dict(d["china_card"]),
        turn=int(d["turn"]),
        ar=int(d["action_round"]),
        regions=regions,
        influence={n: (int(c["us_influence"]), int(c["ussr_influence"])) for n, c in d["countries"].items()},
        my_hand=[dict(id=int(c["id"]), name=str(c["name"]), ops=int(c["ops"])) for c in d["hands"][f"{side}_cards"]],
        opp_hand=[
            dict(id=int(c["id"]), name=str(c["name"]), ops=int(c["ops"]))
            for c in d["hands"][f"{_other_side(side)}_cards"]
        ],
        terminal=terminal,
        term_info=term_info,
    )


def country_controller(us: int, ussr: int, stab: int) -> Optional[str]:
    if us - ussr >= stab:
        return "US"
    if ussr - us >= stab:
        return "USSR"
    return None


def _held_hands_after_cleanup(
    st_pre_cleanup: Optional[ts.GameState],
    pre_cleanup_action: Optional[int],
    board_end: Dict[str, Any],
    side: str,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Extract `(my_hand, opp_hand)` held across the turn boundary, excluding any card discarded via Space Box 6."""
    if st_pre_cleanup is None:
        return (list(board_end["my_hand"]), list(board_end["opp_hand"])) if board_end.get("terminal") else ([], [])
    pre_snap = board_snapshot(st_pre_cleanup, side)
    my_hand = list(pre_snap["my_hand"])
    opp_hand = list(pre_snap["opp_hand"])
    if pre_cleanup_action is not None and int(st_pre_cleanup.ctx().resolving_card) == EAGLE_BEAR_LANDED_DISCARD:
        ma = ActionEncoder.decode(st_pre_cleanup, int(pre_cleanup_action))
        if not ma.is_confirm_done() and 1 <= int(ma.primary_id) <= 110:
            disc_id = int(ma.primary_id)
            my_hand = [c for c in my_hand if int(c["id"]) != disc_id]
            opp_hand = [c for c in opp_hand if int(c["id"]) != disc_id]
    return my_hand, opp_hand


def eval_eot_win_pct(
    st_pre_cleanup: Optional[ts.GameState],
    st_end: ts.GameState,
    pov: ts.Player,
    search: TurnSearch,
    turn_completed: int,
    n_deals: int = EOT_DEAL_WORLDS,
    pre_cleanup_action: Optional[int] = None,
) -> float:
    """Deal-free end-of-turn Win% from `pov`'s perspective (averaging over `n_deals` random Turn T+1 deals)."""
    if ts.Engine.is_terminal(st_end):
        u = float(ts.Engine.get_terminal_utility(st_end))
        val = u if pov == ts.Player.US else -u
        return (val + 1.0) * 50.0
    if st_pre_cleanup is None:
        return float("nan")
    side_tag = 1 if pov == ts.Player.USSR else 2
    dealt: List[ts.GameState] = []
    for k in range(n_deals):
        w = st_pre_cleanup.clone()
        seat_tree(w, search.features)
        w.rng_state = (810000 + turn_completed * 10000 + k * 7919 + side_tag) & MASK64
        if pre_cleanup_action is not None:
            step_checked(w, int(pre_cleanup_action), context="eot_box6_deal")
        drain_chance(w, context="eot_deal")
        dealt.append(w)
    if not dealt:
        return float("nan")
    vals = np.full(len(dealt), np.nan, dtype=np.float64)
    live_idx: List[int] = []
    live_states: List[ts.GameState] = []
    for i, w in enumerate(dealt):
        if ts.Engine.is_terminal(w):
            u = float(ts.Engine.get_terminal_utility(w))
            vals[i] = u if pov == ts.Player.US else -u
        else:
            live_idx.append(i)
            live_states.append(w)
    if not live_states:
        return float((np.nanmean(vals) + 1.0) * 50.0)
    # If opponent acts first at next turn's Headline (or if an unhandled Box 6 discard paused before deal),
    # advance opponent greedily so `pov` is acting (on-distribution for `pov`'s value head, matching luck_audit).
    for _ in range(2):
        if not live_states or acting_player(live_states[0]) == pov:
            break
        obs_o = np.stack([observe(w, acting_player(w), search.features) for w in live_states])
        mk_o = np.stack([np.asarray(ActionEncoder.get_legal_mask(w), dtype=np.uint8) for w in live_states])
        lg_o, _ = search.root._net(np.ascontiguousarray(obs_o, dtype=np.float32), np.ascontiguousarray(mk_o))
        next_idx: List[int] = []
        next_states: List[ts.GameState] = []
        for idx_i, w, lg, mk in zip(live_idx, live_states, lg_o, mk_o):
            a = _guarded(w, lg, mk)
            ts.Engine.step_flat(w, a)
            drain_chance(w, context="eot_hl")
            if ts.Engine.is_terminal(w):
                u = float(ts.Engine.get_terminal_utility(w))
                vals[idx_i] = u if pov == ts.Player.US else -u
            else:
                next_idx.append(idx_i)
                next_states.append(w)
        live_idx, live_states = next_idx, next_states
    if live_states:
        obs_p = np.stack([observe(w, pov, search.features) for w in live_states])
        mk_p = np.stack([np.asarray(ActionEncoder.get_legal_mask(w), dtype=np.uint8) for w in live_states])
        _, v_p = search.root._net(np.ascontiguousarray(obs_p, dtype=np.float32), np.ascontiguousarray(mk_p))
        for idx_i, v in zip(live_idx, v_p):
            vals[idx_i] = float(v)
    return float((np.nanmean(vals) + 1.0) * 50.0)


# ---- Clean Human-Friendly Action Formatting & Turn Recording -------------------------------------

def clean_die_text(
    st_before_roll: ts.GameState,
    st_after_roll: ts.GameState,
    roller: str,
    cards: Dict[int, Any],
) -> Optional[Dict[str, Any]]:
    r = ts.state_to_dict(st_after_roll).get("die_roll") or {}
    if not r.get("roll1"):
        return None
    rt = str(r.get("type", ""))
    lbl = luck_audit._roll_label(rt, r, st_before_roll, roller, cards)
    r1, r2 = int(r.get("roll1") or 0), int(r.get("roll2") or 0)
    t1, t2 = r.get("total1"), r.get("total2")
    succ = r.get("success")
    if rt == "COUP":
        txt = f"🎲{r1} ({t1}v{t2})"
    elif rt == "REALIGNMENT":
        txt = f"🎲 US {r1} ({t1}) vs USSR {r2} ({t2})"
    elif rt == "SPACE_RACE":
        txt = f"🎲{r1} {'✓' if succ else '✗'} ({lbl})"
    elif rt == "TRAP_ESCAPE":
        txt = f"🎲{r1} {'escaped' if succ else 'stuck'}"
    elif rt == "WAR_EVENT":
        txt = f"🎲{r1} {'✓ won' if succ else '✗ failed'}"
    elif rt in ("OLYMPIC_GAMES", "SUMMIT"):
        txt = f"🎲 {r1} vs {r2} ({t1}v{t2})"
    else:
        txt = f"🎲{r1}" + (f"/{r2}" if r2 else "")
    return dict(roll_type=rt, label=lbl, roll=[r1, r2], text=txt, success=succ, roller=roller)


def compact_board_deltas(
    before: Dict[str, Any],
    after: Dict[str, Any],
    countries: Dict[str, Any],
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Return (country_deltas, track_deltas) cleanly formatted with region/BG/control metadata."""
    c_deltas: List[Dict[str, Any]] = []
    for n, (us, ussr) in after["influence"].items():
        u0, r0 = before["influence"][n]
        if (us, ussr) != (u0, r0):
            meta = countries[n]
            stab = int(meta["stability"])
            c0 = country_controller(u0, r0, stab)
            c1 = country_controller(us, ussr, stab)
            c_deltas.append(
                dict(
                    country=n,
                    region=str(meta["region"]),
                    bg=bool(meta["battleground"]),
                    u0=u0,
                    r0=r0,
                    u1=us,
                    r1=ussr,
                    ctrl_before=c0,
                    ctrl_after=c1,
                    flipped=(c0 != c1),
                )
            )
    # Battlegrounds first, then alphabetically
    c_deltas.sort(key=lambda x: (not x["bg"], x["region"], x["country"]))

    t_deltas: List[str] = []
    if before["vp"] != after["vp"]:
        dv = after["vp"] - before["vp"]
        t_deltas.append(f"VP {before['vp']:+d}→{after['vp']:+d} ({dv:+d})")
    if before["defcon"] != after["defcon"]:
        t_deltas.append(f"DEFCON {before['defcon']}→{after['defcon']}")
    if before["space"] != after["space"]:
        for k in ("USSR", "US"):
            if before["space"][k] != after["space"][k]:
                t_deltas.append(f"{k} Space {before['space'][k]}→{after['space'][k]}")
    if before["china"] != after["china"]:
        ch = after["china"]
        t_deltas.append(f"China → {ch['holder']}" + ("" if ch["playable"] else " (down)"))
    return c_deltas, t_deltas


class TurnSegmentBuilder:
    """Collects micro-steps of one turn into clean half-AR plays with nested sub-events."""

    def __init__(self, turn: int, side: str, cards: Dict[int, Any], countries: Dict[str, Any]) -> None:
        self.turn = turn
        self.side = side
        self.cards = cards
        self.countries = countries
        self.plays: List[Dict[str, Any]] = []
        self.spaced_cards: Dict[str, List[str]] = {"US": [], "USSR": []}
        self.scorings_played: List[Dict[str, Any]] = []
        self.region_inf_moved: Dict[str, int] = {r: 0 for r in REGION_ORDER}
        self.region_bg_touched: Set[str] = set()
        self.countries_touched: Set[str] = set()

        # Current micro-group accumulator
        self._cur: Optional[Dict[str, Any]] = None

    def _new_group_key(self, st: ts.GameState) -> Tuple[Any, ...]:
        phase = str(st.current_phase).split(".")[-1]
        phasing = _player_str(st.phasing_player)
        decider = _player_str(st.ctx().decision_player)
        ar = int(st.action_round)
        rc = int(st.ctx().resolving_card)
        return (phase, ar, phasing, decider, rc)

    def flush(self) -> None:
        if self._cur is None:
            return
        g = self._cur
        self._cur = None
        c_deltas, t_deltas = compact_board_deltas(g["before"], g["after"], self.countries)
        for cd in c_deltas:
            self.region_inf_moved[cd["region"]] = (
                self.region_inf_moved.get(cd["region"], 0)
                + abs(cd["u1"] - cd["u0"])
                + abs(cd["r1"] - cd["r0"])
            )
            self.countries_touched.add(cd["country"])
            if cd["bg"]:
                self.region_bg_touched.add(cd["region"])

        # Describe this micro-group cleanly using resolving_card / pending_op_card / hand-diff awareness
        desc = self._describe_group(g, c_deltas, t_deltas)
        extra_notes = desc.get("extra_notes") or []
        if extra_notes:
            t_deltas = list(extra_notes) + list(t_deltas)
        touched_regs = {cd["region"] for cd in c_deltas}
        if desc["card_id"] in SCORING_CARD_TO_REGION and desc["mode"] != "HEADLINE_PICK":
            touched_regs.add(SCORING_CARD_TO_REGION[desc["card_id"]])
        for ar_cid in g.get("also_resolved") or []:
            if ar_cid in SCORING_CARD_TO_REGION:
                touched_regs.add(SCORING_CARD_TO_REGION[ar_cid])
        reg_before = {r: dict(g["before"]["regions"][r]) for r in touched_regs}
        reg_after = {r: dict(g["after"]["regions"][r]) for r in touched_regs}
        tracks_after = dict(
            vp=g["after"]["vp"],
            defcon=g["after"]["defcon"],
            space=dict(g["after"]["space"]),
            china=dict(g["after"]["china"]),
        )
        entry = dict(
            phase=g["phase"],
            ar=g["ar"],
            phasing=g["phasing"],
            actor=g["decider"],
            card_id=desc["card_id"],
            card_name=desc["card_name"],
            card_ops=desc["card_ops"],
            card_side=desc["card_side"],
            mode=desc["mode"],
            text=desc["text"],
            paired_card=desc.get("paired_card"),
            stolen_card_id=desc.get("stolen_card_id"),
            dice=g["dice"],
            c_deltas=c_deltas,
            t_deltas=t_deltas,
            reg_before=reg_before,
            reg_after=reg_after,
            tracks_after=tracks_after,
            vp_delta=g["after"]["vp"] - g["before"]["vp"],
            steps=g["steps"],
            opp_err=g.get("opp_err"),
            sub_events=[],
        )

        # Track spaced cards and scoring cards
        if desc["mode"] == "SPACE" and desc["card_name"]:
            self.spaced_cards[g["decider"]].append(desc["card_name"])
        if desc["card_id"] in SCORING_CARD_TO_REGION and desc["mode"] != "HEADLINE_PICK":
            reg = SCORING_CARD_TO_REGION[desc["card_id"]]
            self.region_bg_touched.add(reg)
            # Only record actual scoring resolution (not merely selecting headline or Ask Not discard)
            if desc["mode"] in ("SCORING", "EVENT", "HEADLINE_RESOLVE") or g["after"]["vp"] != g["before"]["vp"]:
                self.scorings_played.append(
                    dict(
                        card=desc["card_name"],
                        region=reg,
                        player=g["decider"],
                        ar=g["ar"],
                        phase=g["phase"],
                        vp_delta=g["after"]["vp"] - g["before"]["vp"],
                    )
                )
        for ar_cid in g.get("also_resolved") or []:
            if ar_cid in SCORING_CARD_TO_REGION:
                reg = SCORING_CARD_TO_REGION[ar_cid]
                self.region_bg_touched.add(reg)
                self.scorings_played.append(
                    dict(
                        card=self.cards[ar_cid]["name"],
                        region=reg,
                        player=g["phasing"],
                        ar=g["ar"],
                        phase=g["phase"],
                        vp_delta=g["after"]["vp"] - g["before"]["vp"],
                    )
                )

        # Attach opponent/self follow-up event resolution onto the parent AR play when same (phase, ar, phasing)
        # and this group is a sub-resolution (no fresh top-level card play, OR actor != phasing in ACTION_ROUND).
        if (
            self.plays
            and g["phase"] == "ACTION_ROUND"
            and desc["mode"] != "SPACE_DISCARD"
            and self.plays[-1]["phase"] == "ACTION_ROUND"
            and self.plays[-1]["ar"] == g["ar"]
            and self.plays[-1]["phasing"] == g["phasing"]
            and (g["decider"] != g["phasing"] or desc["is_sub"])
        ):
            self.plays[-1]["sub_events"].append(entry)
            self.plays[-1]["steps"].extend(entry["steps"])
            return

        # For HEADLINE resolution (non-pick), attach to matching headline pick if same actor & card, or keep cleanly
        self.plays.append(entry)

    def _hand_ids(self, snap: Dict[str, Any], who: str) -> Set[int]:
        key = "my_hand" if who == self.side else "opp_hand"
        return {int(c["id"]) for c in snap[key]}

    def _card_label(self, cid: int) -> str:
        c = self.cards.get(cid)
        if not c:
            return f"#{cid}"
        ops = int(c.get("ops") or 0)
        return f"{c['name']} ({ops})" if ops else str(c["name"])

    def _also_resolved_suffix(self, g: Dict[str, Any]) -> str:
        also = g.get("also_resolved") or []
        if not also:
            return ""
        bits: List[str] = []
        for cid in also:
            if cid not in self.cards:
                continue
            nm = str(self.cards[cid]["name"])
            if g.get("defectors_cancelled_h2"):
                bits.append(f"{nm} cancelled by Defectors")
            else:
                bits.append(f"{nm} resolves")
        return f" (+ {'; '.join(bits)})" if bits else ""

    def _random_discard_notes(self, g: Dict[str, Any], card_ids_fired: Sequence[int], exclude_us: Set[int], exclude_ussr: Set[int]) -> List[str]:
        """Detect cards randomly discarded by Five Year Plan (#5) or Terrorism (#92) from hand diffs."""
        notes: List[str] = []
        if 5 in card_ids_fired:
            lost_su = sorted(self._hand_ids(g["before"], "USSR") - self._hand_ids(g["after"], "USSR") - exclude_ussr)
            if lost_su:
                lbls = []
                for c in lost_su:
                    lbl = self._card_label(c)
                    if str(self.cards[c]["side"]).upper() == "US":
                        lbl += " → US event fires"
                    lbls.append(lbl)
                notes.append(f"Five Year Plan discards {', '.join(lbls)} from USSR")
            else:
                notes.append("Five Year Plan (USSR hand empty)")
        if 92 in card_ids_fired:
            lost_su = sorted(self._hand_ids(g["before"], "USSR") - self._hand_ids(g["after"], "USSR") - exclude_ussr)
            lost_us = sorted(self._hand_ids(g["before"], "US") - self._hand_ids(g["after"], "US") - exclude_us)
            if lost_su:
                notes.append(f"Terrorism: USSR discards {', '.join(self._card_label(c) for c in lost_su)}")
            elif lost_us:
                notes.append(f"Terrorism: US discards {', '.join(self._card_label(c) for c in lost_us)}")
            else:
                notes.append("Terrorism (target hand empty)")
        return notes

    def _describe_group(
        self,
        g: Dict[str, Any],
        c_deltas: List[Dict[str, Any]],
        t_deltas: List[str],
    ) -> Dict[str, Any]:
        names: List[str] = g["names"]
        dts: List[int] = g["dts"]
        rc0: int = g["resolving_card"]
        pop0: int = int(g.get("pending_op_card") or 0)
        phase: str = g["phase"]
        actor: str = g["decider"]
        phasing: str = g["phasing"]
        also_suffix = self._also_resolved_suffix(g)

        # Headline secret card pick
        if phase == "HEADLINE" and rc0 == 0 and dts and dts[0] == int(ts.DecisionType.SELECT_CARD):
            m = re.match(r"SelectCard #(\d+)", names[0])
            cid = int(m.group(1)) if m else None
            cinfo = self.cards.get(cid) if cid else None
            extra_notes: List[str] = []
            # If both headlines resolved instantaneously inside this second pick, note any random discards!
            inst_cards = g.get("instant_hl_cards") or []
            if inst_cards:
                hl_us = int(g.get("hl_us_card") or 0)
                hl_su = int(g.get("hl_ussr_card") or 0)
                extra_notes = self._random_discard_notes(
                    g,
                    inst_cards,
                    exclude_us={hl_us} if hl_us else set(),
                    exclude_ussr={hl_su} if hl_su else set(),
                )
            return dict(
                card_id=cid,
                card_name=cinfo["name"] if cinfo else names[0],
                card_ops=int(cinfo["ops"]) if cinfo else 0,
                card_side=(cinfo["side"].upper() if cinfo else "NEUTRAL"),
                mode="HEADLINE_PICK",
                text="",
                extra_notes=extra_notes,
                is_sub=False,
            )

        # Setup placements (Turn 1 AR 0)
        if g["ar"] == 0 and phase != "HEADLINE":
            targets = _extract_targets(names, self.cards)
            return dict(
                card_id=None,
                card_name=None,
                card_ops=0,
                card_side="NEUTRAL",
                mode="SETUP",
                text=_format_counts(targets),
                is_sub=False,
            )

        # Determine card being played vs card already resolving (Ask Not, Missile Envy, Grain Sales, Aldrich Ames, etc.)
        is_sub = False
        card_id: Optional[int] = None
        stages: List[str] = []
        mode: Optional[str] = None
        targets: List[str] = []
        parts: List[str] = []

        if rc0 and rc0 in self.cards:
            # Resolving an already-active card (even if dts[0] == SELECT_CARD and actor == phasing, e.g. Aldrich Ames / Ask Not!)
            card_id = rc0
            is_sub = (phase == "ACTION_ROUND")
        elif rc0 == 0 and dts and dts[0] != int(ts.DecisionType.SELECT_CARD):
            # Follow-up Ops / branch after a card already resolved (e.g. Missile Envy ops, Grain Sales 2 ops, Junta ops, Lone Gunman ops)
            if pop0 in self.cards:
                card_id = pop0
            is_sub = (phase == "ACTION_ROUND")

        def flush_stage() -> None:
            nonlocal mode, targets
            if mode or targets:
                parts.append(_short_mode_text(mode, targets))
            mode, targets = None, []

        for n, dt_i in zip(names, dts):
            m_card = re.match(r"SelectCard #(\d+)", n)
            if m_card:
                cid = int(m_card.group(1))
                if card_id is None:
                    card_id = cid
                else:
                    cname = self.cards[cid]["name"] if cid in self.cards else n
                    targets.append(cname)
                continue
            m_res = re.match(r"Resolution: (\w+)", n)
            if m_res:
                flush_stage()
                mode = m_res.group(1)
                stages.append(mode)
                continue
            m_paren = re.search(r"#\d+ \((.*)\)", n)
            if m_paren:
                targets.append(m_paren.group(1))
            elif n.startswith("SetDEFCON"):
                targets.append(n.replace("SetDEFCON ", "DEFCON → "))
            elif not n.startswith("CONFIRM_DONE"):
                targets.append(n)
        flush_stage()

        cinfo = self.cards.get(card_id) if card_id else None
        card_name = cinfo["name"] if cinfo else None
        card_ops = int(cinfo["ops"]) if cinfo else 0
        card_side = cinfo["side"].upper() if cinfo else "NEUTRAL"

        # Detect Trap Escape (Quagmire / Bear Trap)
        if any(d["roll_type"] == "TRAP_ESCAPE" for d in g["dice"]):
            return dict(
                card_id=card_id,
                card_name=card_name,
                card_ops=card_ops,
                card_side=card_side,
                mode="TRAP",
                text="discard for trap escape",
                is_sub=False,
            )

        # Special Case 1: Missile Envy (#49) card handover by opponent (`rc0 == 49`)
        if rc0 == 49:
            taker = _other_side(actor)
            m_st = re.match(r"SelectCard #(\d+)", names[0]) if names else None
            stolen_cid = int(m_st.group(1)) if m_st else None
            extra_notes = []
            if stolen_cid and stolen_cid in self.cards:
                st_info = self.cards[stolen_cid]
                st_side = str(st_info["side"]).upper()
                st_lbl = self._card_label(stolen_cid)
                un_in_hl = (stolen_cid == 32 and phase == "HEADLINE")
                if st_side in (taker, "NEUTRAL") and not un_in_hl:
                    txt = f"gives {st_lbl} to {taker} → Event fires{also_suffix}"
                    # Check if stolen card was an instant random-discard event (Five Year Plan / Terrorism)
                    extra_notes = self._random_discard_notes(
                        g,
                        [stolen_cid] + list(g.get("also_resolved") or []),
                        exclude_us={stolen_cid, 49},
                        exclude_ussr={stolen_cid, 49},
                    )
                else:
                    st_ops = int(st_info.get("ops") or 0)
                    txt = f"gives {st_lbl} to {taker} → {taker} gets {st_ops} Ops{also_suffix}"
            else:
                txt = f"gives card to {taker}{also_suffix}"
            return dict(
                card_id=49,
                card_name=card_name,
                card_ops=card_ops,
                card_side=card_side,
                mode="MISSILE_ENVY_GIVE",
                text=txt,
                stolen_card_id=stolen_cid,
                extra_notes=extra_notes,
                is_sub=(phase == "ACTION_ROUND"),
            )

        # Special Case 2: Ask Not What Your Country Can Do For You… (#77) event resolution (Headline, AR Event, or Sub-event)
        if card_id == 77 and (rc0 == 77 or (stages and stages[0] == "EVENT")):
            disc_ids = [
                int(m_c.group(1))
                for n in names
                if (m_c := re.match(r"SelectCard #(\d+)", n)) and int(m_c.group(1)) != 77
            ]
            us_before = self._hand_ids(g["before"], "US")
            us_after = self._hand_ids(g["after"], "US")
            kept = us_before - set(disc_ids) - {77}
            drawn_ids = sorted(us_after - kept)
            if disc_ids:
                disc_s = ", ".join(self.cards[c]["name"] for c in disc_ids if c in self.cards)
                drawn_s = ", ".join(self.cards[c]["name"] for c in drawn_ids if c in self.cards)
                txt = f"discarded {len(disc_ids)} ({disc_s}) → drew {len(drawn_ids)}: {drawn_s}{also_suffix}"
            else:
                txt = f"discarded 0{also_suffix}"
            extra_notes = self._random_discard_notes(
                g,
                list(g.get("also_resolved") or []),
                exclude_us={77} | set(disc_ids),
                exclude_ussr=set(),
            )
            return dict(
                card_id=77,
                card_name=card_name,
                card_ops=card_ops,
                card_side=card_side,
                mode="HEADLINE_RESOLVE" if phase == "HEADLINE" else ("SUB" if is_sub else "EVENT"),
                text=txt,
                extra_notes=extra_notes,
                is_sub=is_sub,
            )

        # Special Case 3: Grain Sales to Soviets (#67) event resolution (Headline, AR Event, or Star Wars sub-event)
        if card_id == 67 and (rc0 == 67 or (stages and stages[0] == "EVENT")):
            drawn_cid = next((int(p) for p in g.get("pops") or [] if int(p) in self.cards and int(p) != 67), None)
            declined = any(
                n.startswith("CONFIRM_DONE") and int(r_i) == 67
                for n, r_i in zip(names, g.get("rcs") or [])
            )
            used_un = any(
                n.startswith("SelectCard #32") and int(r_i) == 67
                for n, r_i in zip(names, g.get("rcs") or [])
            )
            # Remaining action parts after the initial Grain Sales "Event" (when played from hand) / "UN Intervention"
            rest_parts: List[str] = []
            skipped_gs_event = (rc0 == 67)
            for p_txt in parts:
                if not p_txt:
                    continue
                if not skipped_gs_event and p_txt == "Event":
                    skipped_gs_event = True
                    continue
                if used_un and p_txt == "UN Intervention":
                    continue
                rest_parts.append(p_txt)
            if drawn_cid is not None and rest_parts and rest_parts[0] == "Event":
                d_side = str(self.cards[drawn_cid]["side"]).upper()
                if d_side == "USSR":
                    rest_parts[0] = "USSR event first"
            rest_s = ", then ".join(rest_parts)
            if drawn_cid is not None:
                drawn_lbl = self._card_label(drawn_cid)
                if declined:
                    if rest_s:
                        txt = f"pulled {drawn_lbl} from USSR, returned it → {rest_s}{also_suffix}"
                    else:
                        txt = f"pulled {drawn_lbl} from USSR, returned it (takes 2 Ops){also_suffix}"
                elif used_un:
                    txt = f"pulled {drawn_lbl} from USSR → UN Intervention" + (f": {rest_s}" if rest_s else "") + also_suffix
                else:
                    txt = f"pulled {drawn_lbl} from USSR" + (f" → {rest_s}" if rest_s else " → played") + also_suffix
            else:
                txt = "USSR had no cards" + (f" → {rest_s}" if rest_s else " (takes 2 Ops)") + also_suffix
            return dict(
                card_id=67,
                card_name=card_name,
                card_ops=card_ops,
                card_side=card_side,
                mode="HEADLINE_RESOLVE" if phase == "HEADLINE" else ("SUB" if is_sub else "EVENT"),
                text=txt,
                is_sub=is_sub,
            )

        # Special Case 4: Our Man in Tehran (#108) event resolution (peek 5, discard selected)
        if card_id == 108 and (rc0 == 108 or (stages and stages[0] == "EVENT")):
            peeked = [c for c in g.get("peeked") or [] if c in self.cards]
            disc_ids = [
                int(m_c.group(1))
                for n in names
                if (m_c := re.match(r"SelectCard #(\d+)", n)) and int(m_c.group(1)) != 108
            ]
            peek_s = ", ".join(self.cards[c]["name"] for c in peeked)
            disc_s = ", ".join(self.cards[c]["name"] for c in disc_ids if c in self.cards)
            if peeked:
                tail = f"discarded: {disc_s}" if disc_s else "kept all in deck"
                txt = f"peeked {len(peeked)} ({peek_s}) → {tail}{also_suffix}"
            elif disc_s:
                txt = f"discarded from deck: {disc_s}{also_suffix}"
            else:
                txt = f"no Middle East control (no effect){also_suffix}"
            return dict(
                card_id=108,
                card_name=card_name,
                card_ops=card_ops,
                card_side=card_side,
                mode="HEADLINE_RESOLVE" if phase == "HEADLINE" else ("SUB" if is_sub else "EVENT"),
                text=txt,
                is_sub=is_sub,
            )

        # Special Case 5: Aldrich Ames Remix (#98) discard from US hand
        if card_id == 98 and (rc0 == 98 or (stages and stages[0] == "EVENT")):
            disc_cid = next(
                (int(m_c.group(1)) for n in names if (m_c := re.match(r"SelectCard #(\d+)", n)) and int(m_c.group(1)) != 98),
                None,
            )
            if disc_cid and disc_cid in self.cards:
                txt = f"discards {self._card_label(disc_cid)} from US hand{also_suffix}"
            else:
                txt = f"reveals US hand (no card discarded){also_suffix}"
            return dict(
                card_id=98,
                card_name=card_name,
                card_ops=card_ops,
                card_side=card_side,
                mode="HEADLINE_RESOLVE" if phase == "HEADLINE" else ("SUB" if is_sub else "EVENT"),
                text=txt,
                is_sub=is_sub,
            )

        # Special Case 6: Blockade (#10) US discard response (`rc0 == 10`)
        if rc0 == 10:
            disc_cid = next(
                (int(m_c.group(1)) for n in names if (m_c := re.match(r"SelectCard #(\d+)", n)) and int(m_c.group(1)) != 10),
                None,
            )
            txt = (
                f"discards {self._card_label(disc_cid)}{also_suffix}"
                if (disc_cid and disc_cid in self.cards)
                else f"declines to discard → West Germany cleared{also_suffix}"
            )
            return dict(
                card_id=10,
                card_name=card_name,
                card_ops=card_ops,
                card_side=card_side,
                mode="HEADLINE_RESOLVE" if phase == "HEADLINE" else "SUB",
                text=txt,
                is_sub=(phase == "ACTION_ROUND"),
            )

        # Special Case 7: SALT Negotiations (#43) Event (retrieve 1 card from discard)
        if card_id == 43 and (rc0 == 43 or (stages and stages[0] == "EVENT")):
            ret_cid = next(
                (int(m_c.group(1)) for n in names if (m_c := re.match(r"SelectCard #(\d+)", n)) and int(m_c.group(1)) != 43),
                None,
            )
            txt = (
                f"retrieved {self._card_label(ret_cid)}{also_suffix}"
                if (ret_cid and ret_cid in self.cards)
                else f"no card retrieved{also_suffix}"
            )
            if phase != "HEADLINE" and not is_sub:
                txt = f"Event: {txt}"
            return dict(
                card_id=43,
                card_name=card_name,
                card_ops=card_ops,
                card_side=card_side,
                mode="HEADLINE_RESOLVE" if phase == "HEADLINE" else ("SUB" if is_sub else "EVENT"),
                text=txt,
                is_sub=is_sub,
            )

        # Special Case 8: Eagle/Bear Has Landed (Space Race Box 6) end-of-turn held-card discard (`rc0 == 250`)
        if rc0 == EAGLE_BEAR_LANDED_DISCARD:
            disc_cid = next(
                (int(m_c.group(1)) for n in names if (m_c := re.match(r"SelectCard #(\d+)", n))),
                None,
            )
            txt = (
                f"discards {self._card_label(disc_cid)}"
                if (disc_cid and disc_cid in self.cards)
                else "keeps all held cards"
            )
            return dict(
                card_id=disc_cid,
                card_name="Space Box 6",
                card_ops=0,
                card_side=actor,
                mode="SPACE_DISCARD",
                text=txt,
                is_sub=False,
            )

        # Detect Scoring card
        if card_id in SCORING_CARD_TO_REGION and not stages:
            vp_d = g["after"]["vp"] - g["before"]["vp"]
            return dict(
                card_id=card_id,
                card_name=card_name,
                card_ops=0,
                card_side="SCORING",
                mode="SCORING",
                text=(f"scores {vp_d:+d} VP" if vp_d else "scores 0 VP") + also_suffix,
                is_sub=is_sub,
            )

        # Headline resolution of an already-committed card (or follow-up Ops from Missile Envy / Grain Sales / Junta / Lone Gunman / Glasnost)
        if phase == "HEADLINE" and (rc0 or (pop0 in self.cards)):
            text = ", ".join(p for p in parts if p)
            # Annotate follow-up Ops that came from Missile Envy stealing an opponent card
            if rc0 == 0 and pop0 in self.cards:
                if any(
                    pl["phase"] == "HEADLINE" and pl["mode"] == "MISSILE_ENVY_GIVE" and pl.get("stolen_card_id") == pop0
                    for pl in self.plays
                ):
                    text = f"(via Missile Envy) {text}" if text else "(via Missile Envy)"
            extra_notes = self._random_discard_notes(
                g,
                list(g.get("also_resolved") or []),
                exclude_us={card_id} if card_id else set(),
                exclude_ussr={card_id} if card_id else set(),
            )
            return dict(
                card_id=card_id,
                card_name=card_name,
                card_ops=card_ops,
                card_side=card_side,
                mode="HEADLINE_RESOLVE" if rc0 else (stages[0] if stages else "HEADLINE_RESOLVE"),
                text=(text or "event resolves") + also_suffix,
                extra_notes=extra_notes,
                is_sub=False,
            )

        # UN Intervention (#32) played as Event: pair with opponent card (cancels its event, uses its Ops!)
        if card_id == 32 and stages and stages[0] == "EVENT":
            paired_cid: Optional[int] = None
            for n in names[1:]:
                m_c = re.match(r"SelectCard #(\d+)", n)
                if m_c:
                    paired_cid = int(m_c.group(1))
                    break
            paired_info = self.cards.get(paired_cid) if paired_cid else None
            rest = ", then ".join(p for p in parts[1:] if p)
            if paired_info:
                paired_dict: Optional[Dict[str, Any]] = dict(
                    id=paired_cid,
                    name=str(paired_info["name"]),
                    ops=int(paired_info["ops"]),
                    side=str(paired_info["side"]).upper(),
                )
                return dict(
                    card_id=card_id,
                    card_name=card_name,
                    card_ops=card_ops,
                    card_side=card_side,
                    mode="EVENT",
                    text=rest,
                    paired_card=paired_dict,
                    is_sub=is_sub,
                )

        # Normal Action Round play
        primary_mode = stages[0] if stages else ("SUB" if is_sub else "PLAY")
        text = ", then ".join(p for p in parts if p)
        extra_notes = []
        if not is_sub and cinfo and card_side not in (actor, "NEUTRAL") and stages:
            if stages[0] == "EVENT":
                text = text.replace("Event", f"{card_side} event first", 1)
            elif stages[0] != "SPACE":
                text += f" (+ {card_side} event)"
        # Annotate Five Year Plan (#5) / Terrorism (#92) random discards in AR plays!
        if card_id == 5 and stages and stages[0] != "SPACE" and (stages[0] == "EVENT" or actor == "USSR"):
            extra_notes = self._random_discard_notes(g, [5], exclude_us={5}, exclude_ussr={5})
        elif card_id == 92 and stages and stages[0] == "EVENT":
            extra_notes = self._random_discard_notes(g, [92], exclude_us={92}, exclude_ussr={92})
        # Annotate Missile Envy (#49) played as Event when opponent had no non-scoring cards to give
        elif card_id == 49 and stages and stages[0] == "EVENT":
            opp = _other_side(actor)
            if 49 in self._hand_ids(g["after"], opp) and int(g.get("post_rc") or 0) != 49:
                text = "Event (opponent had no non-scoring cards; Missile Envy handed over)"
        return dict(
            card_id=card_id,
            card_name=card_name,
            card_ops=card_ops,
            card_side=card_side,
            mode=primary_mode,
            text=text,
            extra_notes=extra_notes,
            is_sub=is_sub,
        )

    def add_step(
        self,
        st_before: ts.GameState,
        flat_action: int,
        st_after: ts.GameState,
        step_index: int,
        dice_info: List[Dict[str, Any]],
        opp_err: Optional[Dict[str, Any]] = None,
    ) -> None:
        phase = str(st_before.current_phase).split(".")[-1]
        phasing = _player_str(st_before.phasing_player)
        decider = _player_str(st_before.ctx().decision_player)
        ar = int(st_before.action_round)
        rc = int(st_before.ctx().resolving_card)
        pop = int(st_before.ctx().pending_op_card)
        dt = int(st_before.ctx().decision_type)
        act_name = ActionEncoder.get_action_name(st_before, flat_action)

        is_hl_pick = phase == "HEADLINE" and dt == int(ts.DecisionType.SELECT_CARD) and rc == 0

        # Decide whether to break before this step
        if self._cur is not None:
            same_bucket = (
                self._cur["phase"] == phase
                and self._cur["ar"] == ar
                and self._cur["phasing"] == phasing
                and self._cur["decider"] == decider
                and not is_hl_pick
                and not self._cur["is_hl_pick"]
            )
            # Break if a new resolving_card started during HEADLINE (e.g. second headline or follow-up ops)
            if same_bucket and phase == "HEADLINE" and rc != self._cur["resolving_card"]:
                same_bucket = False
            # Break in ACTION_ROUND if a fresh top-level SELECT_CARD begins
            if (
                same_bucket
                and phase == "ACTION_ROUND"
                and dt == int(ts.DecisionType.SELECT_CARD)
                and rc == 0
                and self._cur["names"]
            ):
                same_bucket = False
            # Break in ACTION_ROUND if a nested/triggered event starts (e.g. Star Wars -> Grain Sales,
            # Five Year Plan -> US event, or Blockade Ops -> USSR event discard)
            if same_bucket and phase == "ACTION_ROUND" and rc != 0:
                if (
                    (self._cur["last_rc"] != 0 and rc != self._cur["last_rc"])
                    or (self._cur["first_card"] is not None and rc != self._cur["first_card"])
                    or (self._cur["started_ops"] and rc != self._cur["last_rc"])
                ):
                    same_bucket = False
            if not same_bucket:
                self.flush()

        if self._cur is None:
            m_first = re.match(r"SelectCard #(\d+)", act_name) if (rc == 0 and dt == int(ts.DecisionType.SELECT_CARD)) else None
            self._cur = dict(
                phase=phase,
                ar=ar,
                phasing=phasing,
                decider=decider,
                resolving_card=rc,
                pending_op_card=pop,
                first_card=int(m_first.group(1)) if m_first else (rc if rc else None),
                last_rc=rc,
                started_ops=False,
                is_hl_pick=is_hl_pick,
                before=board_snapshot(st_before, self.side),
                after=board_snapshot(st_after, self.side),
                names=[],
                dts=[],
                rcs=[],
                pops=[],
                peeked=[],
                also_resolved=[],
                defectors_cancelled_h2=False,
                instant_hl_cards=[],
                hl_us_card=0,
                hl_ussr_card=0,
                post_rc=0,
                steps=[],
                dice=[],
                opp_err=None,
            )

        self._cur["names"].append(act_name)
        self._cur["dts"].append(dt)
        self._cur["rcs"].append(rc)
        self._cur["pops"].append(pop)
        self._cur["last_rc"] = rc
        if act_name.startswith("Resolution: OPS_"):
            self._cur["started_ops"] = True
        if not self._cur["peeked"]:
            pk = [c for c in range(1, 111) if st_before.get_card_location(c) == ts.CardLocation.PEEKED_TEMP]
            if not pk:
                pk = [c for c in range(1, 111) if st_after.get_card_location(c) == ts.CardLocation.PEEKED_TEMP]
            if pk:
                self._cur["peeked"] = pk

        # Detect instantaneous 2nd headline resolution (or both headlines resolving inside the 2nd pick)
        if phase == "HEADLINE":
            if is_hl_pick and st_after.current_phase != ts.Phase.HEADLINE:
                hl_us = int(st_after.headline_us_card)
                hl_su = int(st_after.headline_ussr_card)
                self._cur["hl_us_card"] = hl_us
                self._cur["hl_ussr_card"] = hl_su
                fired_hl = []
                if hl_us in self.cards:
                    fired_hl.append(hl_us)
                if hl_su in self.cards and hl_us != 103:  # Defectors cancels USSR headline
                    fired_hl.append(hl_su)
                self._cur["instant_hl_cards"] = fired_hl
                for hc in fired_hl:
                    if hc in SCORING_CARD_TO_REGION and hc not in self._cur["also_resolved"]:
                        self._cur["also_resolved"].append(hc)
            elif not is_hl_pick:
                h2_before = int(st_before.headline_second_card)
                if (
                    int(st_before.headline_stage) == 1
                    and h2_before != 0
                    and h2_before != rc
                    and h2_before != pop
                    and int(st_after.headline_second_card) == 0
                    and st_after.current_phase != ts.Phase.HEADLINE
                ):
                    if h2_before not in self._cur["also_resolved"]:
                        self._cur["also_resolved"].append(h2_before)
                    if int(st_before.headline_us_card) == 103 and st_before.headline_second_owner == ts.Player.USSR:
                        self._cur["defectors_cancelled_h2"] = True

        self._cur["post_rc"] = int(st_after.ctx().resolving_card)
        self._cur["steps"].append(step_index)
        self._cur["dice"].extend(dice_info)
        self._cur["after"] = board_snapshot(st_after, self.side)
        if opp_err is not None and self._cur["opp_err"] is None:
            self._cur["opp_err"] = opp_err

        # Flush immediately after a headline pick so both picks stay distinct
        if is_hl_pick:
            self.flush()


def _extract_targets(names: Sequence[str], cards: Dict[int, Any]) -> List[str]:
    out: List[str] = []
    for n in names:
        m = re.search(r"#\d+ \((.*)\)", n)
        if m:
            out.append(m.group(1))
        elif not n.startswith("CONFIRM_DONE"):
            out.append(n)
    return out


def _format_counts(targets: Sequence[str]) -> str:
    counts: Dict[str, int] = {}
    for t in targets:
        counts[t] = counts.get(t, 0) + 1
    return ", ".join(n if k == 1 else f"{n} ×{k}" for n, k in counts.items())


def _short_mode_text(mode: Optional[str], targets: Sequence[str]) -> str:
    where = _format_counts(targets)
    if mode == "SPACE":
        return "Space Race"
    if mode == "EVENT":
        return f"Event: {where}" if where else "Event"
    if mode == "OPS_INFLUENCE":
        return f"Ops → {where}" if where else "Ops (influence)"
    if mode == "OPS_COUP":
        return f"Coup {where}" if where else "Coup"
    if mode == "OPS_REALIGN":
        return f"Realign {where}" if where else "Realign"
    return where


# ---- Dice Steering & Blunder-Matched Opponent ----------------------------------------------------

def steer_die_roll(
    st_chance: ts.GameState,
    pov: ts.Player,
    search: TurnSearch,
    scoring_ids: Set[int],
    mode: str,  # "matched" | "neutral" | "random"
    target_remaining: float,
    roller: str,
    seed: int,
    cards: Dict[int, Any],
) -> Tuple[Tuple[int, int], Dict[str, Any], float]:
    """Choose a legal `(r1, r2)` roll at `st_chance` via 32-world paired rollout luck evaluation.

    Returns `((r1, r2), die_info_dict, achieved_luck_delta)`.
    """
    rt = str(st_chance.ctx().pending_roll_type).split(".")[-1]
    if mode == "random":
        probe = st_chance.clone()
        step_checked(probe, ts.MicroAction(ts.DecisionType.ROLL_DIE, 0, 0, 0), context="random die")
        dr = ts.state_to_dict(probe).get("die_roll") or {}
        r1, r2 = int(dr.get("roll1") or 0), int(dr.get("roll2") or 0)
        dinfo = clean_die_text(st_chance, probe, roller, cards) or dict(roll_type=rt, label="", roll=[r1, r2], text="", success=None, roller=roller)
        return (r1, r2), dinfo, 0.0

    groups: Dict[str, Dict[str, Any]] = {}
    for r1, r2 in luck_audit._roll_space(rt):
        sc = st_chance.clone()
        step_checked(sc, ts.MicroAction(ts.DecisionType.ROLL_DIE, r1, r2, 0), context="die probe")
        sig = luck_audit._state_sig(sc)
        g = groups.setdefault(sig, dict(sig=sig, sample=(r1, r2), n=0, after=sc))
        g["n"] += 1

    total_n = sum(g["n"] for g in groups.values())
    if len(groups) <= 1:
        g0 = next(iter(groups.values()))
        dinfo = clean_die_text(st_chance, g0["after"], roller, cards) or dict(roll_type=rt, label="", roll=list(g0["sample"]), text="", success=None, roller=roller)
        dinfo["luck"] = 0.0
        return g0["sample"], dinfo, 0.0

    max_opp_sc = luck_audit._opp_max_scoring_cards(st_chance, pov)
    base_ws = luck_audit._determinize_worlds(
        st_chance, pov, DICE_STEER_WORLDS, seed, scoring_ids=scoring_ids, max_opp_scoring=max_opp_sc
    )
    g_list = list(groups.values())
    all_post: List[Tuple[ts.GameState, int]] = []
    for g in g_list:
        r1, r2 = g["sample"]
        for w, key in base_ws:
            wc = ts.keyed_key(w.clone(), key)
            step_checked(wc, ts.MicroAction(ts.DecisionType.ROLL_DIE, r1, r2, 0), context="die steer")
            wc.rng_state = key
            all_post.append((wc, key))

    v_all = luck_audit.eval_states_pov(
        all_post,
        pov,
        search,
        int(st_chance.turn),
        int(st_chance.action_round),
        st_chance.phasing_player,
        st_chance.current_phase,
    )
    nw = len(base_ws)
    g_wins: List[float] = []
    for i in range(len(g_list)):
        g_wins.append(float(np.nanmean(v_all[i * nw : (i + 1) * nw])))
    exp_win = sum((g["n"] / total_n) * w for g, w in zip(g_list, g_wins))
    g_lucks = [w - exp_win for w in g_wins]

    if mode == "neutral":
        # Self-correcting neutral dice: steer cumulative turn dice luck toward 0.0!
        best_i = min(range(len(g_list)), key=lambda i: (abs(g_lucks[i] - target_remaining), -g_list[i]["n"]))
    else:
        # Matched mode: steer toward `target_remaining`!
        best_i = min(range(len(g_list)), key=lambda i: (abs(g_lucks[i] - target_remaining), -g_list[i]["n"]))

    chosen = g_list[best_i]
    luck_val = float(g_lucks[best_i])
    dinfo = clean_die_text(st_chance, chosen["after"], roller, cards) or dict(
        roll_type=rt, label="", roll=list(chosen["sample"]), text="", success=None, roller=roller
    )
    dinfo["luck"] = luck_val
    dinfo["luck_range"] = [float(min(g_lucks)), float(max(g_lucks))]
    return chosen["sample"], dinfo, luck_val


def compute_opp_blunder_schedule(
    opp_pbp: Optional[Dict[str, Any]],
    turn: int,
    min_step: int = 0,
) -> Tuple[float, List[Dict[str, Any]]]:
    """Compute deduplicated opponent blunder budget (raw win-% pts) & per-AR schedule for Turn `turn` >= `min_step`."""
    if not opp_pbp:
        return 0.0, []
    by_key: Dict[Tuple[Any, ...], Dict[str, Any]] = {}
    for c in opp_pbp["data"]["chunks"]:
        if int(c["turn"]) != turn or int(c["step"]) < min_step:
            continue
        e = c.get("eval")
        if not e:
            continue
        gap = float(e["gap"])
        if gap < 1.0:
            continue
        se = e["options"][0].get("se") if e.get("options") else None
        if se is not None and float(se) > 0 and gap < 2.0 * float(se):
            continue
        best = e["options"][0]
        # Deduplicate repeated recommendations of the same card in this turn (keep largest gap)
        key = ("card", best.get("card_id")) if best.get("card_id") else ("step", int(c["step"]))
        prev = by_key.get(key)
        if prev is None or gap > prev["gap"]:
            by_key[key] = dict(
                ar=int(c["ar"]),
                phase=str(c["phase"]),
                step=int(c["step"]),
                gap=gap,
                best_card=best.get("card"),
            )
    items = sorted(by_key.values(), key=lambda x: (x["phase"] != "HEADLINE", x["ar"], x["step"]))
    total = min(30.0, sum(x["gap"] for x in items))
    return total, items


def compute_actual_dice_target(
    luck: Optional[Dict[str, Any]],
    turn: int,
    side: str,
    min_step: int = 0,
) -> Dict[str, float]:
    """Actual turn (or rest-of-turn) dice luck breakdown from `luck_audit`."""
    if not luck or not luck.get("dice"):
        return dict(total=0.0, own=0.0, opp=0.0, count=0)
    rolls = [r for r in luck["dice"] if int(r["turn"]) == turn and int(r["step"]) >= min_step]
    own = sum(float(r["luck"]) for r in rolls if r["roller"] == side)
    opp = sum(float(r["luck"]) for r in rolls if r["roller"] != side)
    return dict(total=own + opp, own=own, opp=opp, count=len(rolls))


def choose_blunder_matched_action(
    st: ts.GameState,
    opp_player: ts.Player,
    blunder_root: RolloutRoot,
    unlocked_budget: float,
    ar: int,
    seed: int,
) -> Tuple[int, Optional[Dict[str, Any]], float]:
    """Pick an opponent action using `blunder_root` (k=8, worlds=32), injecting a plausible human inaccuracy
    of size ~`unlocked_budget` when appropriate. Returns `(action, opp_err_info_or_None, spent_blunder)`."""
    blunder_root.reseed(seed)
    pick = int(blunder_root.choose([st.clone()])[0])
    stats = blunder_root.last_stats[0] if blunder_root.last_stats else {}
    q_map: Dict[int, float] = stats.get("q") or {}
    if not q_map or unlocked_budget < 1.5:
        return pick, None, 0.0

    lg0, mk0, _ = blunder_root.last_forward
    lg_legal = np.flatnonzero(mk0[0])
    vals = lg0[0, lg_legal].astype(np.float64)
    probs = np.exp(vals - np.max(vals))
    probs /= np.sum(probs)
    prior_of = {int(a): float(p) for a, p in zip(lg_legal, probs)}

    q_best = max(q_map.values())
    best_a = max(q_map, key=q_map.__getitem__)

    cands_hi: List[Tuple[float, int, float, float]] = []
    cands_lo: List[Tuple[float, int, float, float]] = []
    for a, q in q_map.items():
        if a == best_a:
            continue
        delta = (q_best - q) * 50.0  # raw win-% pts blundered by opponent
        if delta < 1.0 or delta > unlocked_budget + 2.5:
            continue
        # Safety guards: never commit accidental DEFCON suicide or absurd 0%-win held-scoring forfeit
        if _loses_now(st, a, opp_player):
            continue
        if q_best > -0.50 and q < -0.92 and unlocked_budget < 25.0:
            continue
        pr = prior_of.get(a, 0.0)
        if pr < 0.005:
            continue
        # Score closeness to unlocked_budget (slight preference for higher-prior human-plausible moves)
        err = abs(delta - unlocked_budget) - 0.6 * math.log10(max(pr, 1e-3) / 1e-3) * 0.25
        bucket = cands_hi if pr >= 0.015 else cands_lo
        bucket.append((err, a, delta, pr))

    cands = cands_hi or cands_lo
    if not cands:
        return pick, None, 0.0

    cands.sort(key=lambda x: x[0])
    _, chosen_a, delta, pr = cands[0]
    # On early ARs, wait if the only available mistake is tiny compared to remaining budget
    if ar <= 3 and delta < 0.35 * unlocked_budget and unlocked_budget >= 4.0:
        return pick, None, 0.0

    best_raw = ActionEncoder.get_action_name(st, best_a)
    best_clean = re.sub(r"^SelectCard #\d+ \((.*)\)$", r"\1", best_raw)
    best_clean = re.sub(r"^Resolution: (\w+)(?: / OpMode: \w+)?$", r"\1", best_clean)
    chosen_raw = ActionEncoder.get_action_name(st, chosen_a)
    chosen_clean = re.sub(r"^SelectCard #\d+ \((.*)\)$", r"\1", chosen_raw)
    err_info = dict(
        est_blunder=float(delta),
        chosen=chosen_clean,
        best=best_clean,
        prior_pct=float(pr * 100.0),
    )
    return chosen_a, err_info, float(delta)


# ---- Turn Playout Simulator ----------------------------------------------------------------------

def simulate_turn_line(
    start_state: ts.GameState,
    turn: int,
    side: str,
    play_root: RolloutRoot,
    blunder_root: RolloutRoot,
    eval_search: TurnSearch,
    cards: Dict[int, Any],
    countries: Dict[str, Any],
    scoring_ids: Set[int],
    seed: int,
    dice_mode: str = "matched",  # "matched" | "neutral" | "random"
    dice_target: Optional[Dict[str, float]] = None,
    opp_schedule: Optional[List[Dict[str, Any]]] = None,
    forced_prefix: Optional[List[int]] = None,
    forced_opening_for_me: Optional[Tuple[int, int]] = None,  # (decision_ordinal_for_me, flat_action)
    capture_alt_opening: bool = False,
) -> Dict[str, Any]:
    """Simulate from `start_state` through the end of `turn` (or terminal) with model on both sides."""
    pov = _player_enum(side)
    opp = _player_enum(_other_side(side))
    cur = start_state.clone()
    seat_tree(cur, play_root.features)
    # Preserve `start_state.rng_state` so non-steered deck draws (Ask Not, Our Man in Tehran,
    # Five Year Plan, Grain Sales, Terrorism) follow the actual game's deck RNG stream.

    builder = TurnSegmentBuilder(turn, side, cards, countries)
    board_start = board_snapshot(cur, side)
    st_pre_cleanup: Optional[ts.GameState] = None
    pre_cleanup_action: Optional[int] = None

    # Dice steering state
    dtgt = dice_target or dict(total=0.0, own=0.0, opp=0.0, count=0)
    dice_luck_sim = 0.0
    dice_luck_own_sim = 0.0
    dice_luck_opp_sim = 0.0
    rolls_steered = 0

    # Opponent blunder budget schedule
    sched = list(opp_schedule or [])
    sched_idx = 0
    unlocked_budget = 0.0
    opp_blunder_achieved = 0.0
    opp_blunder_target = sum(float(x["gap"]) for x in sched)
    opp_errors_made: List[Dict[str, Any]] = []

    prefix = list(forced_prefix or [])
    prefix_pos = 0
    my_major_decisions = 0
    alt_opening_candidate: Optional[Dict[str, Any]] = None

    step_no = 0
    for ply in range(450):
        if ts.Engine.is_terminal(cur) or int(cur.turn) != turn:
            break
        if is_chance(cur):
            rt = cur.ctx().pending_roll_type
            if rt == ts.RollType.TURN_CLEANUP:
                st_pre_cleanup = cur.clone()
                pre_cleanup_action = None
                step_checked(cur, ts.MicroAction(ts.DecisionType.ROLL_DIE, 0, 0, 0), context="sim cleanup")
                if ts.Engine.is_terminal(cur) or int(cur.turn) != turn:
                    break
                continue
            # Stray chance node at start
            step_checked(cur, ts.MicroAction(ts.DecisionType.ROLL_DIE, 0, 0, 0), context="sim chance")
            continue

        decider_enum = acting_player(cur)
        decider = _player_str(decider_enum)
        ar = int(cur.action_round)
        phase = str(cur.current_phase).split(".")[-1]
        dt_val = cur.ctx().decision_type

        # Unlock scheduled opponent blunder budget as we reach that phase/AR
        while sched_idx < len(sched):
            s_item = sched[sched_idx]
            s_is_hl = s_item["phase"] == "HEADLINE"
            cur_is_hl = phase == "HEADLINE"
            if (s_is_hl and (cur_is_hl or ar >= 1)) or (not s_is_hl and not cur_is_hl and ar >= int(s_item["ar"])):
                unlocked_budget += float(s_item["gap"])
                sched_idx += 1
            else:
                break

        legal = [int(x) for x in np.flatnonzero(np.asarray(ActionEncoder.get_legal_mask(cur), dtype=np.uint8))]
        if not legal:
            raise RuntimeError(f"simulate_turn_line: no legal actions at T{turn} AR{ar}")

        opp_err_this_step: Optional[Dict[str, Any]] = None
        if prefix_pos < len(prefix) and prefix[prefix_pos] in legal:
            a = int(prefix[prefix_pos])
            prefix_pos += 1
        elif len(legal) == 1:
            a = legal[0]
        else:
            is_major_card_or_mode = dt_val in (
                ts.DecisionType.SELECT_CARD,
                ts.DecisionType.SELECT_PLAY_MODE,
            )
            if decider_enum == pov:
                if is_major_card_or_mode and not (turn == 1 and ar == 0 and phase != "HEADLINE"):
                    my_major_decisions += 1
                if (
                    forced_opening_for_me is not None
                    and is_major_card_or_mode
                    and my_major_decisions == forced_opening_for_me[0]
                    and forced_opening_for_me[1] in legal
                ):
                    a = int(forced_opening_for_me[1])
                else:
                    play_root.reseed(seed + 31 * ply + 7)
                    a = int(play_root.choose([cur.clone()])[0])
                    # Record a viable #2 opening alternative (Headline or AR1) if requested
                    if (
                        capture_alt_opening
                        and alt_opening_candidate is None
                        and is_major_card_or_mode
                        and my_major_decisions in (1, 2)
                        and play_root.last_stats
                    ):
                        st0 = play_root.last_stats[0]
                        q_map = st0.get("q") or {}
                        lg0, mk0, _ = play_root.last_forward
                        lg_l = np.flatnonzero(mk0[0])
                        vals = lg0[0, lg_l].astype(np.float64)
                        probs = np.exp(vals - np.max(vals))
                        probs /= np.sum(probs)
                        p_map = {int(act): float(pr) for act, pr in zip(lg_l, probs)}
                        if a in q_map and len(q_map) >= 2:
                            alts = [
                                (q_map[cand], cand)
                                for cand in q_map
                                if cand != a and not _loses_now(cur, cand, pov)
                            ]
                            if alts:
                                alts.sort(key=lambda x: -x[0])
                                q_alt, a_alt = alts[0]
                                gap_alt = (q_map[a] - q_alt) * 50.0
                                if gap_alt <= 3.5 or p_map.get(a_alt, 0.0) >= 0.18:
                                    alt_opening_candidate = dict(
                                        ordinal=my_major_decisions,
                                        action=int(a_alt),
                                        name=ActionEncoder.get_action_name(cur, a_alt),
                                        gap=float(gap_alt),
                                        prior_pct=float(p_map.get(a_alt, 0.0) * 100.0),
                                        phase=phase,
                                        ar=ar,
                                    )
            else:
                # Opponent's decision
                if unlocked_budget >= 1.5 and is_major_card_or_mode:
                    a, opp_err_this_step, spent = choose_blunder_matched_action(
                        cur, opp, blunder_root, unlocked_budget, ar, seed + 53 * ply + 11
                    )
                    if spent > 0:
                        unlocked_budget = max(0.0, unlocked_budget - spent)
                        opp_blunder_achieved += spent
                        if opp_err_this_step:
                            opp_err_this_step["ar"] = ar
                            opp_err_this_step["phase"] = phase
                            opp_errors_made.append(opp_err_this_step)
                else:
                    play_root.reseed(seed + 31 * ply + 7)
                    a = int(play_root.choose([cur.clone()])[0])

        st_before = cur.clone()
        if int(st_before.ctx().resolving_card) == EAGLE_BEAR_LANDED_DISCARD:
            st_pre_cleanup = st_before.clone()
            pre_cleanup_action = a
        step_checked(cur, a, context=f"sim T{turn} ply {ply}")
        step_no += 1

        # Resolve any immediate die rolls (stopping cleanly at TURN_CLEANUP)
        dice_info: List[Dict[str, Any]] = []
        while not ts.Engine.is_terminal(cur) and is_chance(cur):
            rt = cur.ctx().pending_roll_type
            if rt == ts.RollType.TURN_CLEANUP:
                st_pre_cleanup = cur.clone()
                pre_cleanup_action = None
                step_checked(cur, ts.MicroAction(ts.DecisionType.ROLL_DIE, 0, 0, 0), context="sim cleanup")
                break
            roller = decider
            # Compute remaining dice luck target
            rem_total = float(dtgt["total"]) - dice_luck_sim
            (r1, r2), dinfo, dluck = steer_die_roll(
                cur,
                pov,
                eval_search,
                scoring_ids,
                dice_mode,
                rem_total,
                roller,
                seed + 997 * ply + 13 * rolls_steered + 5,
                cards,
            )
            # Isolate steered die rolls from `cur.rng_state` so deck draws stay aligned with the real game
            saved_rng = int(cur.rng_state)
            step_checked(cur, ts.MicroAction(ts.DecisionType.ROLL_DIE, r1, r2, 0), context="sim steered roll")
            cur.rng_state = saved_rng
            rolls_steered += 1
            dice_luck_sim += dluck
            if roller == side:
                dice_luck_own_sim += dluck
            else:
                dice_luck_opp_sim += dluck
            dice_info.append(dinfo)

        builder.add_step(st_before, a, cur, step_no, dice_info, opp_err=opp_err_this_step)

    builder.flush()
    board_end = board_snapshot(cur, side)
    held_cards, opp_held_cards = _held_hands_after_cleanup(st_pre_cleanup, pre_cleanup_action, board_end, side)

    eot_win = eval_eot_win_pct(
        st_pre_cleanup, cur, pov, eval_search, turn, pre_cleanup_action=pre_cleanup_action
    )

    return dict(
        turn=turn,
        dice_mode=dice_mode,
        plays=builder.plays,
        board_start=board_start,
        board_end=board_end,
        held_cards=held_cards,
        opp_held_cards=opp_held_cards,
        spaced_cards=builder.spaced_cards,
        scorings_played=builder.scorings_played,
        region_inf_moved=builder.region_inf_moved,
        region_bg_touched=sorted(builder.region_bg_touched),
        countries_touched=sorted(builder.countries_touched),
        eot_win=eot_win,
        calibration=dict(
            dice_achieved=float(dice_luck_sim),
            dice_target=float(dtgt["total"]),
            rolls_count=int(rolls_steered),
            actual_rolls_count=int(dtgt["count"]),
            opp_blunder_achieved=float(opp_blunder_achieved),
            opp_blunder_target=float(opp_blunder_target),
            opp_errors=opp_errors_made,
        ),
        alt_opening=alt_opening_candidate,
    )


# ---- Actual Turn Extraction ----------------------------------------------------------------------

def replay_actual_turns(
    replay_path: str,
    side: str,
    online: bool,
    cards: Dict[int, Any],
    countries: Dict[str, Any],
    eval_search: TurnSearch,
) -> Tuple[Dict[int, Dict[str, Any]], Dict[int, ts.GameState], Dict[int, ts.GameState]]:
    """Replay the verified actual game, extracting:
      - `actual_turns[T]`: same structured Turn dict as `simulate_turn_line`
      - `turn_start_states[T]`: exact GameState at start of Turn T (for `side`: after USSR setup on T1)
      - `step_start_states[step_index]`: exact GameState right BEFORE `step_index` executes.
    """
    pov = _player_enum(side)
    seed, steps = load_actions(replay_path)
    st = ts.GameState()
    ts.Engine.init_game(st, seed)
    if online:
        for p in (ts.Player.US, ts.Player.USSR):
            st.seat_obs_features(p, ts.OBS_FEATURES_PERSON_RULES)
    drain_chance(st, context="actual start")

    actual_turns: Dict[int, Dict[str, Any]] = {}
    turn_start_states: Dict[int, ts.GameState] = {}
    step_start_states: Dict[int, ts.GameState] = {}

    cur_turn = 0
    builder: Optional[TurnSegmentBuilder] = None
    turn_board_start: Optional[Dict[str, Any]] = None
    st_pre_cleanup: Optional[ts.GameState] = None
    pre_cleanup_action: Optional[int] = None

    def finish_turn(
        t: int,
        end_st: ts.GameState,
        pre_cl: Optional[ts.GameState],
        pre_act: Optional[int],
    ) -> None:
        assert builder is not None and turn_board_start is not None
        builder.flush()
        b_end = board_snapshot(end_st, side)
        held, opp_held = _held_hands_after_cleanup(pre_cl, pre_act, b_end, side)
        eot_win = eval_eot_win_pct(pre_cl, end_st, pov, eval_search, t, pre_cleanup_action=pre_act)
        actual_turns[t] = dict(
            turn=t,
            plays=builder.plays,
            board_start=turn_board_start,
            board_end=b_end,
            held_cards=held,
            opp_held_cards=opp_held,
            spaced_cards=builder.spaced_cards,
            scorings_played=builder.scorings_played,
            region_inf_moved=builder.region_inf_moved,
            region_bg_touched=sorted(builder.region_bg_touched),
            countries_touched=sorted(builder.countries_touched),
            eot_win=eot_win,
        )

    for rec in steps:
        t = int(rec["turn"])
        sidx = int(rec["step_index"])
        if t != cur_turn:
            if cur_turn > 0:
                finish_turn(cur_turn, st, st_pre_cleanup, pre_cleanup_action)
            cur_turn = t
            st_pre_cleanup = None
            pre_cleanup_action = None
            builder = TurnSegmentBuilder(t, side, cards, countries)
            turn_board_start = board_snapshot(st, side)
            if t > 1 or side == "USSR":
                turn_start_states[t] = st.clone()

        # For US on Turn 1, capture start state right when USSR setup finishes and US setup begins!
        if t == 1 and side == "US" and 1 not in turn_start_states and _player_str(st.ctx().decision_player) == "US":
            turn_start_states[1] = st.clone()

        step_start_states[sidx] = st.clone()
        st_before = st.clone()
        decider = _player_str(st.ctx().decision_player)
        flat = int(rec["flat"])
        if int(st_before.ctx().resolving_card) == EAGLE_BEAR_LANDED_DISCARD:
            st_pre_cleanup = st_before.clone()
            pre_cleanup_action = flat
        step_checked(st, flat, context=f"actual step {sidx}")

        dice_info: List[Dict[str, Any]] = []
        while not ts.Engine.is_terminal(st) and is_chance(st):
            rt = st.ctx().pending_roll_type
            if rt == ts.RollType.TURN_CLEANUP:
                st_pre_cleanup = st.clone()
                pre_cleanup_action = None
                step_checked(st, ts.MicroAction(ts.DecisionType.ROLL_DIE, 0, 0, 0), context="actual cleanup")
                break
            st_c = st.clone()
            step_checked(st, ts.MicroAction(ts.DecisionType.ROLL_DIE, 0, 0, 0), context="actual roll")
            dinfo = clean_die_text(st_c, st, decider, cards)
            if dinfo:
                dice_info.append(dinfo)

        assert builder is not None
        builder.add_step(st_before, flat, st, sidx, dice_info)

    if cur_turn > 0:
        finish_turn(cur_turn, st, st_pre_cleanup, pre_cleanup_action)

    return actual_turns, turn_start_states, step_start_states


# ---- Mid-Turn Disagreement Extraction & Exact Model Line Reconstruction --------------------------

def _expected_mode_slot(expected_text: str) -> Optional[int]:
    """Map review_game `describe()` text prefix to the flat `SELECT_PLAY_MODE` slot index."""
    t = expected_text.strip().lower()
    if not t:
        return None
    if t.startswith("space race"):
        return int(ActionEncoder.PLAY_MODE_OFFSET + 1)
    if t.startswith("event") or "event first" in t.split(",")[0]:
        return int(ActionEncoder.PLAY_MODE_OFFSET + 0)
    if t.startswith("influence"):
        return int(ActionEncoder.PLAY_MODE_OFFSET + 2)
    if t.startswith("coup"):
        return int(ActionEncoder.PLAY_MODE_OFFSET + 3)
    if t.startswith("realign"):
        return int(ActionEncoder.PLAY_MODE_OFFSET + 4)
    return None


def reconstruct_model_choice_actions(
    fork_state: ts.GameState,
    play_root: RolloutRoot,
    pov: ts.Player,
    seed: int,
    expected_card_id: Optional[int],
    expected_text: str = "",
) -> List[int]:
    """Re-run the rated search's single winning line from `fork_state` (matching `TurnSearch.lines`)."""
    cur = fork_state.clone()
    seat_tree(cur, play_root.features)
    origin = (cur.turn, cur.action_round, cur.current_phase)
    want_mode = _expected_mode_slot(expected_text)
    used_mode = False
    actions: List[int] = []
    for depth in range(60):
        if ts.Engine.is_terminal(cur) or is_chance(cur) or cur.ctx().decision_player != pov:
            break
        if (cur.turn, cur.action_round, cur.current_phase) != origin:
            break
        lg = [int(x) for x in np.flatnonzero(np.asarray(ActionEncoder.get_legal_mask(cur), dtype=np.uint8))]
        if not lg:
            break
        dt_now = cur.ctx().decision_type
        if depth == 0 and expected_card_id is not None and dt_now == ts.DecisionType.SELECT_CARD:
            card_slot = int(expected_card_id) - 1
            if card_slot in lg:
                a = card_slot
            else:
                play_root.reseed(seed)
                a = int(play_root.choose([cur.clone()])[0])
        elif not used_mode and want_mode is not None and dt_now in (ts.DecisionType.SELECT_PLAY_MODE, ts.DecisionType.SELECT_OP_MODE) and want_mode in lg:
            a = want_mode
            used_mode = True
        elif len(lg) == 1:
            a = lg[0]
        else:
            play_root.reseed(seed if depth == 0 else seed + 1 + depth)
            a = int(play_root.choose([cur.clone()])[0])
        is_hl_pick = (
            cur.current_phase == ts.Phase.HEADLINE
            and dt_now == ts.DecisionType.SELECT_CARD
            and int(cur.ctx().resolving_card) == 0
        )
        actions.append(a)
        step_checked(cur, a, context=f"reconstruct depth {depth}")
        if is_hl_pick:
            break
    return actions


def select_midturn_disagreements(
    pbp: Dict[str, Any],
    turn: int,
    side: str,
) -> List[Dict[str, Any]]:
    """Pick distinct strong mid-turn disagreements in Turn `turn` for sample continuation lines."""
    chunks = [c for c in pbp["data"]["chunks"] if int(c["turn"]) == turn and c["player"] == side]
    big: List[Dict[str, Any]] = []
    for idx, c in enumerate(chunks):
        e = c.get("eval")
        if not e or not review_game.is_big(e):
            continue
        # Skip the very first turn-start decision (covered by the full-turn Model Line 1/2!)
        # Note: Headline *resolution* (e.g. Puppet Govs placement, Socialist Govs targets) IS mid-turn!
        is_turn_start_choice = (
            (turn == 1 and c["ar"] == 0 and c["phase"] != "HEADLINE")
            or (turn >= 2 and c["phase"] == "HEADLINE" and not c["action"]["text"] and idx == 0)
        )
        if is_turn_start_choice:
            continue
        big.append(c)

    if not big:
        return []

    # Deduplicate repeated recommendations of the exact same card in the same turn,
    # keeping the first occurrence AND the peak-gap occurrence only if materially larger/different.
    selected: List[Dict[str, Any]] = []
    seen_cards: Dict[int, Dict[str, Any]] = {}
    for c in big:
        best = c["eval"]["options"][0]
        cid = best.get("card_id")
        if cid is not None and cid in seen_cards:
            prev = seen_cards[cid]
            # Replace with this later decision only if its gap is much bigger (+2.5+ pts)
            if float(c["eval"]["gap"]) > float(prev["eval"]["gap"]) + 2.5:
                selected[selected.index(prev)] = c
                seen_cards[cid] = c
            continue
        selected.append(c)
        if cid is not None:
            seen_cards[cid] = c

    # Cap at 3 per turn (sorted chronologically after picking top-3 by scaled gap if >3)
    if len(selected) > 3:
        top3 = sorted(selected, key=lambda c: (-review_game.scaled_gap(c["eval"]), -float(c["eval"]["gap"])))[:3]
        selected = sorted(top3, key=lambda c: int(c["step"]))
    return selected


# ---- Relevance Filtering & Regional Diffs --------------------------------------------------------

def active_regions_for_turn(
    turn_actual: Dict[str, Any],
    model_lines: Sequence[Dict[str, Any]],
) -> Tuple[List[str], List[str], Set[str]]:
    """Return `(focus_regions, quiet_regions, scoring_regions)` sorted by relevance.

    Filters out incidental 1-op placements or overprotection that didn't shift scoring/battleground
    control, so a turn focused on Africa/SA doesn't drag in untouched or static regions.
    """
    scoring_regions: Set[str] = set()
    for card_item in turn_actual["board_start"]["my_hand"] + turn_actual["board_start"]["opp_hand"]:
        if int(card_item["id"]) in SCORING_CARD_TO_REGION:
            scoring_regions.add(SCORING_CARD_TO_REGION[int(card_item["id"])])
    all_runs = [turn_actual] + list(model_lines)
    for run in all_runs:
        for sc in run.get("scorings_played", []):
            scoring_regions.add(sc["region"])

    scores: Dict[str, Tuple[int, int, int, int]] = {}
    active: List[str] = []
    quiet: List[str] = []
    start_regs = turn_actual["board_start"]["regions"]
    primary_runs = [turn_actual] + (list(model_lines[:1]) if model_lines else [])

    for r in REGION_ORDER:
        has_sc = 1 if r in scoring_regions else 0
        inf_primary = sum(int(run.get("region_inf_moved", {}).get(r, 0)) for run in primary_runs)
        inf_all = sum(int(run.get("region_inf_moved", {}).get(r, 0)) for run in all_runs)
        s0 = start_regs[r]
        # Did scoring status, BG control count, or VP-if-scored change in Actual or Line 1?
        st_changed = 0
        for run in primary_runs:
            se = run["board_end"]["regions"][r]
            if (se["ussr"], se["us"], se["ussr_bg"], se["us_bg"], se["vp"]) != (
                s0["ussr"],
                s0["us"],
                s0["ussr_bg"],
                s0["us_bg"],
                s0["vp"],
            ):
                st_changed = 1
                break
        # Did Actual end and Model Line 1 end differ in scoring status / BG count / VP-if-scored?
        ae = turn_actual["board_end"]["regions"][r]
        for ml in model_lines:
            me = ml["board_end"]["regions"][r]
            if (me["ussr"], me["us"], me["ussr_bg"], me["us_bg"], me["vp"]) != (
                ae["ussr"],
                ae["us"],
                ae["ussr_bg"],
                ae["us_bg"],
                ae["vp"],
            ):
                st_changed = 1
                break
        if has_sc or st_changed or inf_primary >= 8:
            active.append(r)
            scores[r] = (has_sc, st_changed, inf_primary, inf_all)
        else:
            quiet.append(r)

    if not active:
        # Fallback if a very quiet turn had no status flips: keep the single highest-activity region
        best_r = max(REGION_ORDER, key=lambda r: sum(int(run.get("region_inf_moved", {}).get(r, 0)) for run in all_runs))
        active = [best_r]
        quiet = [r for r in REGION_ORDER if r != best_r]
        scores[best_r] = (0, 0, 1, 1)

    active.sort(key=lambda r: (-scores[r][0], -scores[r][1], -scores[r][2], -scores[r][3], REGION_ORDER.index(r)))
    # Cap expanded focus regions at 4 (unless >4 scoring cards are in play!) so turns stay focused
    max_focus = max(4, len(scoring_regions))
    if len(active) > max_focus:
        quiet = active[max_focus:] + quiet
        active = active[:max_focus]
    return active, quiet, scoring_regions


def country_diffs_between(
    board_a: Dict[str, Any],
    board_b: Dict[str, Any],
    region: str,
    countries: Dict[str, Any],
) -> List[Dict[str, Any]]:
    """Countries in `region` whose influence differs between `board_a` and `board_b`."""
    diffs: List[Dict[str, Any]] = []
    for cname, meta in countries.items():
        if meta["region"] != region:
            continue
        ua, ra = board_a["influence"][cname]
        ub, rb = board_b["influence"][cname]
        if (ua, ra) != (ub, rb):
            stab = int(meta["stability"])
            diffs.append(
                dict(
                    country=cname,
                    bg=bool(meta["battleground"]),
                    ua=ua,
                    ra=ra,
                    ub=ub,
                    rb=rb,
                    ctrl_a=country_controller(ua, ra, stab),
                    ctrl_b=country_controller(ub, rb, stab),
                    mag=abs(ua - ub) + abs(ra - rb),
                )
            )
    diffs.sort(key=lambda x: (not x["bg"], x["ctrl_a"] == x["ctrl_b"], -x["mag"], x["country"]))
    return diffs


def line_signature(line: Dict[str, Any], side: str) -> Tuple[Any, ...]:
    """Coarse signature of a model line to detect near-duplicate Line 2s."""
    my_cards = [
        (p["phase"], p["card_id"], p["mode"])
        for p in line["plays"]
        if p["actor"] == side and p["card_id"] is not None
    ][:4]
    held = tuple(c["id"] for c in line["held_cards"])
    return (tuple(my_cards), held, line["board_end"]["vp"])


# ---- Orchestrator --------------------------------------------------------------------------------

def build_narrative_data(
    pbp_path: pathlib.Path,
    opp_pbp_path: Optional[pathlib.Path] = None,
    turns_filter: Optional[Set[int]] = None,
) -> Dict[str, Any]:
    pbp = json.load(open(pbp_path))
    meta = pbp["meta"]
    side: str = meta["side"]
    opp_side = _other_side(side)
    pov = _player_enum(side)

    # Auto-detect sibling opponent play_by_play.json for online games if not explicitly given
    if opp_pbp_path is None and meta.get("room"):
        cand = pbp_path.parent.parent / f"online_{meta['room']}_{opp_side}" / "play_by_play.json"
        if cand.exists():
            opp_pbp_path = cand
    opp_pbp = json.load(open(opp_pbp_path)) if opp_pbp_path and opp_pbp_path.exists() else None
    print(f"Building narrative report for {meta['id']} ({side}); opp_pbp={'yes' if opp_pbp else 'no'}", flush=True)

    cards, countries = load_cards_and_map()
    scoring_ids = {cid for cid, c in cards.items() if int(c["ops"]) == 0}

    reviewer = pbp["reviewer"]
    model_path = str(reviewer["path"])
    if not pathlib.Path(model_path).exists():
        model_path = review_game.network_path(str(reviewer.get("label") or "")) or review_game.strongest_model()["path"]
    model = load_agent(model_path, device="cpu").model.eval()
    inference = reviewer.get("inference") or {}
    play_cfg = inference if inference.get("kind") == "rollout" else DEFAULT_PLAY
    play_root = RolloutRoot(model, play_config(play_cfg), device="cpu")
    blunder_cfg = RolloutConfig(
        k=OPP_BLUNDER_K,
        worlds=OPP_BLUNDER_WORLDS,
        horizon=4,
        rule="argmax",
        stop="earlier",
        leaf_side="own",
        keyed=True,
        aligned=True,
        box4=True,
        race=0,
    )
    blunder_root = RolloutRoot(model, blunder_cfg, device="cpu")
    eval_search = TurnSearch(model, pov, 64, 64, play_cfg)

    t0 = time.time()
    actual_turns, turn_start_states, step_start_states = replay_actual_turns(
        meta["replay"], side, bool(meta.get("online")), cards, countries, eval_search
    )

    # Index actual eval chunks by step_index (the last step of each eval chunk)
    chunk_by_step: Dict[int, Dict[str, Any]] = {
        int(c["step"]): c for c in pbp["data"]["chunks"] if c["player"] == side and c.get("eval")
    }
    # Index luck dice by step
    luck_dice_by_step: Dict[int, Dict[str, Any]] = {}
    if pbp.get("luck") and pbp["luck"].get("dice"):
        for r in pbp["luck"]["dice"]:
            luck_dice_by_step[int(r["step"])] = r
    luck_by_turn: Dict[int, Dict[str, Any]] = {}
    if pbp.get("luck") and pbp["luck"].get("by_turn"):
        for r in pbp["luck"]["by_turn"]:
            luck_by_turn[int(r["turn"])] = r

    # Map each chunk's FIRST step so mid-turn forks start cleanly at the beginning of that choice!
    chunk_first_step: Dict[int, int] = {}
    all_chunks = pbp["data"]["chunks"]
    prev_step = 0
    for c in all_chunks:
        chunk_first_step[int(c["step"])] = prev_step + 1
        prev_step = int(c["step"])

    turns_out: List[Dict[str, Any]] = []
    for t in sorted(actual_turns):
        if turns_filter and t not in turns_filter:
            continue
        t_clock = time.time()
        act_t = actual_turns[t]

        # Attach evals & luck onto actual plays
        for p in act_t["plays"]:
            p["evals"] = [chunk_by_step[s] for s in p["steps"] if s in chunk_by_step]
            for s in p["steps"]:
                if s in luck_dice_by_step:
                    for d in p["dice"]:
                        if d.get("luck") is None:
                            d["luck"] = float(luck_dice_by_step[s]["luck"])
                            break

        # 1. Turn-start Model Sample Lines (1-2 per turn)
        start_st = turn_start_states[t]
        dice_tgt = compute_actual_dice_target(pbp.get("luck"), t, side, min_step=0)
        opp_budget, opp_sched = compute_opp_blunder_schedule(opp_pbp, t, min_step=0)

        # Line 1: Matched Head-to-Head (matched dice luck + blunder-matched opponent)
        line1 = simulate_turn_line(
            start_st,
            t,
            side,
            play_root,
            blunder_root,
            eval_search,
            cards,
            countries,
            scoring_ids,
            seed=10000 + t * 100 + 1,
            dice_mode="matched",
            dice_target=dice_tgt,
            opp_schedule=opp_sched,
            capture_alt_opening=True,
        )
        has_conditions = abs(dice_tgt["total"]) >= 2.0 or opp_budget >= 2.0
        line1["label"] = "Matched conditions" if has_conditions else "Model primary line"
        line1["kind"] = "matched" if has_conditions else "primary"
        line1["subtitle"] = (
            "Same hands, dice luck matched to actual turn, opponent error matched to actual opponent"
            if has_conditions
            else "Same hands; actual turn had near-neutral dice and clean opponent play"
        )

        model_lines: List[Dict[str, Any]] = [line1]

        # Line 2: If conditions were notable (big dice luck or opp errors), show vs Strong Model (neutral dice);
        # otherwise if a genuine #2 opening exists, show that alternative opening!
        alt = line1.get("alt_opening")
        if has_conditions:
            line2 = simulate_turn_line(
                start_st,
                t,
                side,
                play_root,
                blunder_root,
                eval_search,
                cards,
                countries,
                scoring_ids,
                seed=10000 + t * 100 + 2,
                dice_mode="neutral",
                dice_target=dict(total=0.0, own=0.0, opp=0.0, count=0),
                opp_schedule=[],
                forced_opening_for_me=(alt["ordinal"], alt["action"]) if (alt and alt["gap"] <= 2.0) else None,
            )
            if line_signature(line2, side) != line_signature(line1, side):
                line2["label"] = (
                    "vs Strong model (neutral dice)"
                    if not (alt and alt["gap"] <= 2.0)
                    else f"Alt opening vs Strong model"
                )
                line2["kind"] = "strong"
                line2["subtitle"] = "Model vs full-strength model with median (0-luck) dice"
                model_lines.append(line2)
        elif alt is not None:
            line2 = simulate_turn_line(
                start_st,
                t,
                side,
                play_root,
                blunder_root,
                eval_search,
                cards,
                countries,
                scoring_ids,
                seed=10000 + t * 100 + 3,
                dice_mode="neutral",
                dice_target=dict(total=0.0, own=0.0, opp=0.0, count=0),
                opp_schedule=[],
                forced_opening_for_me=(alt["ordinal"], alt["action"]),
            )
            if line_signature(line2, side) != line_signature(line1, side):
                cname = re.sub(r"^SelectCard #\d+ \((.*)\)$", r"\1", alt["name"])
                line2["label"] = f"Alt line: {cname}"
                line2["kind"] = "alt"
                line2["subtitle"] = f"Alternative opening ({alt['prior_pct']:.0f}% prior, {alt['gap']:+.1f}% vs #1), neutral dice"
                model_lines.append(line2)

        # 2. Mid-Turn Disagreement Sample Continuations
        forks_out: List[Dict[str, Any]] = []
        disagreements = select_midturn_disagreements(pbp, t, side)
        for d_idx, dc in enumerate(disagreements):
            end_step = int(dc["step"])
            start_step = chunk_first_step.get(end_step, end_step)
            fork_st = step_start_states.get(start_step)
            if fork_st is None:
                continue
            best_opt = dc["eval"]["options"][0]
            you_opt = next(r for r in dc["eval"]["options"] if r["is_human"])
            forced_acts = reconstruct_model_choice_actions(
                fork_st, play_root, pov, 7000 + end_step, best_opt.get("card_id"), str(best_opt.get("text") or "")
            )
            rem_dice = compute_actual_dice_target(pbp.get("luck"), t, side, min_step=start_step)
            _, rem_opp_sched = compute_opp_blunder_schedule(opp_pbp, t, min_step=start_step)

            fork_line = simulate_turn_line(
                fork_st,
                t,
                side,
                play_root,
                blunder_root,
                eval_search,
                cards,
                countries,
                scoring_ids,
                seed=20000 + t * 100 + d_idx * 17 + 1,
                dice_mode="matched",
                dice_target=rem_dice,
                opp_schedule=rem_opp_sched,
                forced_prefix=forced_acts,
            )

            # Slice actual plays from this fork onward
            actual_rem_plays = [p for p in act_t["plays"] if max(p["steps"]) >= start_step]
            # Active regions strictly from this fork onward!
            fork_act_slice = dict(
                board_start=board_snapshot(fork_st, side),
                board_end=act_t["board_end"],
                scorings_played=[sc for sc in act_t["scorings_played"] if sc["ar"] >= int(dc["ar"])],
                region_inf_moved={
                    r: sum(
                        abs(cd["u1"] - cd["u0"]) + abs(cd["r1"] - cd["r0"])
                        for p in actual_rem_plays
                        for cd in p["c_deltas"] + [c_ for se in p["sub_events"] for c_ in se["c_deltas"]]
                        if cd["region"] == r
                    )
                    for r in REGION_ORDER
                },
                region_bg_touched=sorted(
                    {
                        cd["region"]
                        for p in actual_rem_plays
                        for cd in p["c_deltas"] + [c_ for se in p["sub_events"] for c_ in se["c_deltas"]]
                        if cd["bg"]
                    }
                ),
            )
            fork_active_regs, _, _ = active_regions_for_turn(fork_act_slice, [fork_line])

            forks_out.append(
                dict(
                    id=f"fork-s{end_step}",
                    step=end_step,
                    start_step=start_step,
                    turn=t,
                    ar=int(dc["ar"]),
                    ar_label=review_game.ar_name(dc),
                    phase=str(dc["phase"]),
                    you_label=review_game.label(you_opt["card"], you_opt["text"]),
                    model_label=review_game.label(best_opt["card"], best_opt["text"]),
                    you_win=float(dc["eval"]["you_win"]),
                    best_win=float(dc["eval"]["best_win"]),
                    gap=float(dc["eval"]["gap"]),
                    scaled_gap=float(review_game.scaled_gap(dc["eval"])),
                    prior_pct=best_opt.get("prior_pct"),
                    prior_rank=best_opt.get("prior_rank"),
                    eval=dc["eval"],
                    dice_table=dc.get("dice"),
                    chunk=dc,
                    my_rem_hand=fork_line["board_start"]["my_hand"],
                    opp_rem_hand=fork_line["board_start"]["opp_hand"],
                    actual_rem_plays=actual_rem_plays,
                    actual_end=act_t["board_end"],
                    actual_held=act_t["held_cards"],
                    actual_eot_win=act_t["eot_win"],
                    model_line=fork_line,
                    active_regions=fork_active_regs,
                )
            )

        active_regs, quiet_regs, scoring_regs = active_regions_for_turn(act_t, model_lines)

        # Turn-level summary metrics
        turn_evals = [c for c in pbp["data"]["chunks"] if int(c["turn"]) == t and c["player"] == side and c.get("eval")]
        win_start = float(turn_evals[0]["eval"]["you_win"]) if turn_evals else float("nan")
        big_in_turn = [c for c in turn_evals if review_game.is_big(c["eval"])]
        max_gap = max((float(c["eval"]["gap"]) for c in big_in_turn), default=0.0)
        max_sgap = max((float(review_game.scaled_gap(c["eval"])) for c in big_in_turn), default=0.0)

        turns_out.append(
            dict(
                turn=t,
                actual=act_t,
                model_lines=model_lines,
                forks=forks_out,
                active_regions=active_regs,
                quiet_regions=quiet_regs,
                scoring_regions=sorted(scoring_regs),
                win_start=win_start,
                eot_win=act_t["eot_win"],
                luck=luck_by_turn.get(t),
                dice_target=dice_tgt,
                opp_blunder_target=opp_budget,
                big_count=len(big_in_turn),
                max_gap=max_gap,
                max_sgap=max_sgap,
            )
        )
        print(
            f"T{t} done in {time.time() - t_clock:.1f}s | active={active_regs} | "
            f"lines={len(model_lines)} forks={len(forks_out)} | "
            f"L1 dice={line1['calibration']['dice_achieved']:+.1f}/{dice_tgt['total']:+.1f} "
            f"opp_err={line1['calibration']['opp_blunder_achieved']:.1f}/{opp_budget:.1f} | "
            f"EoT Win% actual={act_t['eot_win']:.1f}% vs L1={line1['eot_win']:.1f}%",
            flush=True,
        )

    print(f"All turns done in {time.time() - t0:.1f}s", flush=True)
    return dict(
        meta=meta,
        reviewer=reviewer,
        side=side,
        opp_side=opp_side,
        has_opp_pbp=opp_pbp is not None,
        luck=pbp.get("luck"),
        opp_luck=opp_pbp.get("luck") if opp_pbp else None,
        games=pbp.get("games"),
        pbp_chunks=pbp["data"]["chunks"],
        final=pbp["data"]["final"],
        turns=turns_out,
    )


# ---- HTML Rendering ------------------------------------------------------------------------------

NARRATIVE_CSS = """
:root{
  color-scheme:dark;
  --bg:#0b1220;--card:#131c2e;--soft:#182338;--chip-bg:#1b2640;--code-bg:#1b2640;
  --nav-bg:rgba(11,18,32,.92);--shadow:0 2px 8px rgba(0,0,0,.28);
  --ink:#e5e9f2;--ink-2:#cbd5e1;--mute:#8b97ad;--zero:#5f6e86;--link:#60a5fa;
  --line:#2a3654;--line-hi:#3b4d74;--sep:#35476e;
  --pill-bg:#1b2640;--pill-hover:#243354;
  --ussr:#f87171;--ussr-ink:#fca5a5;--ussr-bg:rgba(239,68,68,.15);--ussr-bd:rgba(248,113,113,.42);
  --us:#60a5fa;--us-ink:#93c5fd;--us-bg:rgba(59,130,246,.16);--us-bd:rgba(96,165,250,.42);
  --score:#fbbf24;--score-ink:#fde68a;--score-bg:rgba(245,158,11,.15);--score-bd:rgba(251,191,36,.44);
  --score-card-bg:rgba(245,158,11,.08);--score-dot:#fbbf24;
  --warn:#fb923c;--warn-ink:#fed7aa;--warn-bg:rgba(249,115,22,.16);--warn-bg-hi:rgba(249,115,22,.24);--warn-bd:rgba(251,146,60,.48);--warn-accent:#f59e0b;
  --ok:#4ade80;--ok-ink:#86efac;--ok-bg:rgba(34,197,94,.15);--ok-bd:rgba(74,222,128,.42);
  --neutral-bd:#3c4d70;--neutral-dot:#94a3b8;--ctag-bg:rgba(255,255,255,.12);--star:#fde047;
  --row-hi:rgba(96,165,250,.11);--touched-bg:rgba(251,191,36,.18);
  --reg-pill-bg:#1a2640;--reg-pill-ink:#cbd5e1;--reg-pill-bd:#31446c;
  --model-bg:#111a2e;--model-bd:#2e4674;
  --tab-act-bg:#1d4ed8;--tab-act-ink:#ffffff;--tab-act-bd:#3b82f6;
  --play-bg:#131c2e;--play-me-bg:#18243a;--play-me-bd:#3b5582;
  --play-big-bg:rgba(245,158,11,.11);--play-opp-bg:#101829;--play-opp-bd:#24314c;
  --rpill-shift-bg:rgba(59,130,246,.16);--rpill-shift-bd:rgba(96,165,250,.48);--rpill-shift-ink:#e5e9f2;
  --rpill-ctrl-bg:#1a2742;--rpill-ctrl-bd:#364d78;--rpill-ctrl-ink:#dbe4f0;
  --rpill-quiet-bg:#111a2b;--rpill-quiet-bd:#23304a;
  --pop-bg:#0f1729;--pop-bd:#38507d;--pop-shadow:0 6px 18px rgba(0,0,0,.45);
  --rc-chg-bg:rgba(245,158,11,.16);--fork-bg:#161b29;
}
html[data-theme="light"]{
  color-scheme:light;
  --bg:#fafbfd;--card:#ffffff;--soft:#f6f8fb;--chip-bg:#ffffff;--code-bg:#eef2f7;
  --nav-bg:rgba(250,251,253,.95);--shadow:0 1px 2px rgba(15,23,42,.03);
  --ink:#1d2430;--ink-2:#334155;--mute:#5f6b7a;--zero:#9aa5b4;--link:#1b56b3;
  --line:#dde3ec;--line-hi:#b8c7dc;--sep:#1d2430;
  --pill-bg:#eef2f7;--pill-hover:#e2e8f2;
  --ussr:#b3261e;--ussr-ink:#8e1d17;--ussr-bg:#fdf2f2;--ussr-bd:#e6b8b5;
  --us:#1b56b3;--us-ink:#14448f;--us-bg:#f2f6fd;--us-bd:#b8cceb;
  --score:#8a6100;--score-ink:#6d4e07;--score-bg:#fff8e1;--score-bd:#e2c675;
  --score-card-bg:#fffdf6;--score-dot:#d49b00;
  --warn:#9a4e00;--warn-ink:#9a4e00;--warn-bg:#fff3e0;--warn-bg-hi:#ffe7c2;--warn-bd:#e5a95c;--warn-accent:#d47a00;
  --ok:#1a6334;--ok-ink:#1a6334;--ok-bg:#eaf7ee;--ok-bd:#a8d9b8;
  --neutral-bd:#ccd4e0;--neutral-dot:#8896a8;--ctag-bg:rgba(0,0,0,.08);--star:inherit;
  --row-hi:#f1f5fc;--touched-bg:#fff6d6;
  --reg-pill-bg:#edf1f8;--reg-pill-ink:#2b3b55;--reg-pill-bd:#d5dfef;
  --model-bg:#fcfdff;--model-bd:#c6d5ec;
  --tab-act-bg:#1d2430;--tab-act-ink:#ffffff;--tab-act-bd:#1d2430;
  --play-bg:#ffffff;--play-me-bg:#f8fafd;--play-me-bd:#c4d2e6;
  --play-big-bg:#fffaf2;--play-opp-bg:#fbfbfc;--play-opp-bd:#e5e8ee;
  --rpill-shift-bg:#eef4ff;--rpill-shift-bd:#aac4ec;--rpill-shift-ink:#1b2c48;
  --rpill-ctrl-bg:#f3f6fb;--rpill-ctrl-bd:#c6d3e6;--rpill-ctrl-ink:#1f2d42;
  --rpill-quiet-bg:#fafbfd;--rpill-quiet-bd:#e4e9f0;
  --pop-bg:#ffffff;--pop-bd:#c3d2e8;--pop-shadow:0 2px 6px rgba(15,23,42,.06);
  --rc-chg-bg:#fffdf0;--fork-bg:#fffdfa;
}
*{box-sizing:border-box}
[id]{scroll-margin-top:56px}
body{font:14px/1.48 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;margin:0 auto;max-width:1180px;padding:18px 22px 64px;color:var(--ink);background:var(--bg)}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;background:var(--code-bg);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}
h1{font-size:23px;margin:0 0 4px;letter-spacing:-.01em}
h2{font-size:18px;margin:28px 0 10px;padding-top:12px;border-top:2px solid var(--sep)}
h3{font-size:15px;margin:14px 0 6px}
.mute{color:var(--mute)}.small{font-size:12.5px}.xs{font-size:11.5px}
.r{color:var(--ussr);font-weight:600}.u{color:var(--us);font-weight:600}.z{color:var(--zero);font-weight:400}.cnt{white-space:nowrap}
.pos{color:var(--ok);font-weight:600}.neg{color:var(--ussr);font-weight:600}
.luck-sub{display:block;font-size:10.5px;color:var(--mute);font-weight:400;line-height:1.25}
.nav{position:sticky;top:0;z-index:10;background:var(--nav-bg);backdrop-filter:blur(8px);border-bottom:1px solid var(--line);margin:0 -22px 16px;padding:8px 22px;display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.nav a{padding:3px 9px;border-radius:999px;font-size:12.5px;font-weight:600;color:var(--ink);background:var(--pill-bg);border:1px solid transparent}
.nav a:hover{background:var(--pill-hover);text-decoration:none}
.nav a.has-big{background:var(--warn-bg);color:var(--warn-ink);border-color:var(--warn-bd)}
.nav a.has-big:hover{background:var(--warn-bg-hi)}
.theme-btn{margin-left:auto;padding:3px 10px;border-radius:999px;font:inherit;font-size:12px;font-weight:600;color:var(--ink);background:var(--pill-bg);border:1px solid var(--line);cursor:pointer;white-space:nowrap}
.theme-btn:hover{background:var(--pill-hover);border-color:var(--line-hi)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 15px;margin:12px 0;box-shadow:var(--shadow)}
.tbl-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;margin:6px 0}
table{border-collapse:collapse;width:100%;margin:6px 0}
.tbl-wrap table{margin:0}
th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--mute);font-size:11.5px;text-transform:uppercase;letter-spacing:.03em;background:var(--soft);vertical-align:bottom;line-height:1.25;white-space:normal}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
td.n{white-space:nowrap}
th.n,td.n.wrap{white-space:normal}
.nw{white-space:nowrap}
tr.you td{background:var(--row-hi)}tr.best td:first-child{font-weight:600}tr.real td{background:var(--row-hi);font-weight:600}
th.sort-th{cursor:pointer;user-select:none}th.sort-th.active{color:var(--ink);text-decoration:underline}

.pill{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--pill-bg);color:var(--ink);white-space:nowrap}
.play .pill{white-space:normal;border-radius:10px}
.pill.warn{background:var(--warn-bg);color:var(--warn-ink);border:1px solid var(--warn-bd)}
a.pill.warn:hover{background:var(--warn-bg-hi);text-decoration:none}
.pill.ok{background:var(--ok-bg);color:var(--ok-ink);border:1px solid var(--ok-bd)}
.pill.reg{background:var(--reg-pill-bg);color:var(--reg-pill-ink);border:1px solid var(--reg-pill-bd)}
.pill.reg-sc{background:var(--score-bg);color:var(--score-ink);border:1px solid var(--score-bd)}
.pill.cal{background:var(--soft);color:var(--mute);font-weight:500;border:1px solid var(--line)}

.hands-box{display:flex;flex-direction:column;gap:5px;margin:8px 0 10px;padding:8px 10px;background:var(--soft);border-radius:8px;border:1px solid var(--line)}
.hand-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.hand-lbl{font-size:11.5px;font-weight:700;color:var(--mute);min-width:78px;text-transform:uppercase;letter-spacing:.03em}
.c{display:inline-block;border:1px solid var(--line);border-radius:4px;padding:1px 6px;font-size:12px;background:var(--chip-bg);color:var(--ink);line-height:1.35}
.c.USSR{border-color:var(--ussr-bd);color:var(--ussr-ink);background:var(--ussr-bg)}
.c.US{border-color:var(--us-bd);color:var(--us-ink);background:var(--us-bg)}
.c.SCORING,.c.scoring{background:var(--score-bg);border-color:var(--score-bd);color:var(--score-ink);font-weight:600}
.c.NEUTRAL{border-color:var(--neutral-bd);color:var(--ink-2)}
.c.muted{opacity:.82}
.cstar{color:var(--star);font-weight:900;font-size:1.25em;line-height:1;margin-left:1px}
.ctag{font-size:10px;font-weight:700;text-transform:uppercase;margin-left:4px;padding:0 4px;border-radius:3px;background:var(--ctag-bg)}

.turn-sec{margin-top:26px;padding-top:14px;border-top:2px solid var(--sep)}
.turn-hdr{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:6px}
.turn-hdr h2{margin:0;padding:0;border:0;font-size:19px}
.turn-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center}

.reg-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:8px;margin:8px 0}
.reg-box{border:1px solid var(--line);border-radius:8px;padding:8px 10px;background:var(--card)}
.reg-box.sc{border-color:var(--score-bd);background:var(--score-card-bg)}
.reg-top{display:flex;justify-content:space-between;align-items:baseline;gap:6px;margin-bottom:3px}
.reg-name{font-weight:700;font-size:13px}
.reg-stat{font-size:12px;color:var(--mute);font-variant-numeric:tabular-nums}
.reg-inf{font-size:12px;line-height:1.45;color:var(--ink-2)}
.reg-inf .touched{background:var(--touched-bg);border-radius:3px;padding:0 3px}

.split{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:10px;align-items:start}
.col-card{background:var(--card);border:1px solid var(--line);border-radius:9px;padding:10px 12px}
.col-card.model-col{border-color:var(--model-bd);background:var(--model-bg)}
.col-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px;padding-bottom:7px;margin-bottom:7px;border-bottom:1px solid var(--line)}
.col-title{font-weight:700;font-size:13.5px}

.tabs{display:inline-flex;gap:4px;flex-wrap:wrap}
.tab-btn{border:1px solid var(--line);background:var(--pill-bg);color:var(--ink);border-radius:6px;padding:3px 9px;font-size:12px;font-weight:600;cursor:pointer}
.tab-btn:hover:not(.active){background:var(--pill-hover);border-color:var(--line-hi)}
.tab-btn.active{background:var(--tab-act-bg);color:var(--tab-act-ink);border-color:var(--tab-act-bd)}
.tab-pane{display:none}.tab-pane.active{display:block}
.cal-bar{display:flex;flex-wrap:wrap;gap:5px;margin:0 0 8px}

.play-list{display:flex;flex-direction:column;gap:4px}
.play{padding:5px 7px;border-radius:6px;border-left:3px solid transparent;font-size:13px;background:var(--play-bg)}
.play.me{background:var(--play-me-bg);border-left-color:var(--play-me-bd)}
.play.me.big{background:var(--play-big-bg);border-left-color:var(--warn-accent)}
.play.opp{background:var(--play-opp-bg);border-left-color:var(--play-opp-bd);font-size:12.5px}
.play-line{display:flex;flex-wrap:wrap;align-items:baseline;gap:5px}
.ar-tag{font-size:11px;font-weight:700;color:var(--mute);min-width:34px;font-variant-numeric:tabular-nums}
.card-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:3px;vertical-align:middle}
.card-dot.USSR{background:var(--ussr)}.card-dot.US{background:var(--us)}.card-dot.SCORING{background:var(--score-dot)}.card-dot.NEUTRAL{background:var(--neutral-dot)}
.cname{font-weight:600}
.die-chip{font-size:11.5px;padding:0 5px;border-radius:4px;background:var(--pill-bg);color:var(--ink-2);font-variant-numeric:tabular-nums}
.die-chip.good{background:var(--ok-bg);color:var(--ok-ink)}.die-chip.bad{background:var(--ussr-bg);color:var(--ussr-ink)}
.delta-line{margin-left:39px;font-size:12px;color:var(--mute)}
.sub-ev{margin:3px 0 0 39px;padding:3px 7px;border-left:2px solid var(--line-hi);font-size:12px;color:var(--ink-2);background:var(--soft);border-radius:0 4px 4px 0}
.opp-err-tag{font-size:11px;color:var(--warn-ink);background:var(--warn-bg);border:1px solid var(--warn-bd);border-radius:4px;padding:0 5px}

.reg-row{margin:3px 0 0 39px;display:flex;flex-wrap:wrap;gap:4px}
.sub-ev .reg-row{margin:3px 0 0 0}
.reg-pill{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;line-height:1.3;padding:2px 7px;border-radius:5px;border:1px solid var(--line);background:var(--pill-bg);color:var(--ink-2);cursor:pointer;font-family:inherit;text-align:left;font-variant-numeric:tabular-nums}
.reg-pill:hover{background:var(--pill-hover);border-color:var(--line-hi)}
.reg-pill.shift{background:var(--rpill-shift-bg);border-color:var(--rpill-shift-bd);color:var(--rpill-shift-ink)}
.reg-pill.ctrl{background:var(--rpill-ctrl-bg);border-color:var(--rpill-ctrl-bd);color:var(--rpill-ctrl-ink)}
.reg-pill.quiet{background:var(--rpill-quiet-bg);border-color:var(--rpill-quiet-bd);color:var(--mute)}
.reg-pill.scored{background:var(--score-bg);border-color:var(--score-bd);color:var(--score-ink)}
.reg-pill.shift:hover,.reg-pill.ctrl:hover,.reg-pill.scored:hover{border-color:var(--ink)}
.reg-pill.open{outline:2px solid var(--us);outline-offset:-1px}
.reg-pill .caret{font-size:10px;opacity:.7;margin-left:2px}

.reg-pop{margin:5px 0 2px 39px;padding:8px 10px;border:1px solid var(--pop-bd);border-radius:7px;background:var(--pop-bg);box-shadow:var(--pop-shadow);font-size:12px}
.sub-ev .reg-pop{margin:5px 0 2px 0}
.rp-hdr{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:6px;padding-bottom:5px;margin-bottom:6px;border-bottom:1px solid var(--line)}
.rp-title{font-weight:700;color:var(--ink)}
.rp-tracks{font-size:11.5px;color:var(--mute);font-variant-numeric:tabular-nums}
.rp-sec{margin-top:6px;padding-top:6px;border-top:1px dashed var(--line)}
.rp-sec:first-of-type{margin-top:0;padding-top:0;border-top:0}
.rp-rhead{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:6px;margin-bottom:4px}
.rp-line{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin:3px 0}
.rp-lbl{font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.03em;color:var(--mute);min-width:44px}
.rc{display:inline-flex;align-items:baseline;gap:3px;padding:1px 6px;border-radius:4px;border:1px solid var(--line);background:var(--chip-bg);color:var(--ink);font-size:11.5px;line-height:1.35;font-variant-numeric:tabular-nums}
.rc.ussr{background:var(--ussr-bg);border-color:var(--ussr-bd)}
.rc.us{background:var(--us-bg);border-color:var(--us-bd)}
.rc.empty{background:var(--rpill-quiet-bg);border-style:dashed;color:var(--zero)}
.rc.chg{box-shadow:0 0 0 1.5px var(--warn-accent);background:var(--rc-chg-bg)}
.rp-foot{margin-top:6px;padding-top:5px;border-top:1px solid var(--line);display:flex;gap:8px;flex-wrap:wrap}
.rp-btn{border:1px solid var(--line);background:var(--pill-bg);color:var(--link);border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;cursor:pointer;font-family:inherit}
.rp-btn:hover{background:var(--pill-hover);border-color:var(--line-hi)}

.eot-card{margin-top:12px;border:1px solid var(--line-hi);border-radius:9px;background:var(--card);padding:10px 12px}
.eot-card h3{margin:0 0 6px;font-size:13.5px}
.diff-list{font-size:12px;color:var(--ink-2);line-height:1.45}

.fork-card{margin-top:14px;border:1px solid var(--warn-bd);border-left:4px solid var(--warn-accent);border-radius:9px;background:var(--fork-bg);padding:11px 14px}
.fork-hdr{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:6px}
.fork-title{font-weight:700;font-size:14px;color:var(--warn)}
.fork-vs{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:6px 0;padding:7px 9px;background:var(--card);border:1px solid var(--line);border-radius:7px;font-size:12.5px}

details{margin:5px 0}
summary{cursor:pointer;font-size:12px;color:var(--mute);user-select:none}
summary:hover{color:var(--ink)}
.micro-details{margin:3px 0 0 39px}
.micro-details summary{font-size:11.5px}

@media (max-width:860px){
  body{padding:12px 12px 48px}
  .nav{margin:0 -12px 12px;padding:8px 12px}
  .split,.fork-vs{grid-template-columns:1fr}
  th,td{padding:4px 5px}
}
@media (max-width:640px){
  body{padding:10px 8px 48px}
  .nav{margin:0 -8px 12px;padding:8px 8px}
  .card{padding:10px 10px}
  .tbl-wrap table{font-size:12.5px}
  .tbl-wrap th{font-size:10.5px;padding:4px 4px}
  .tbl-wrap td{padding:4px 4px}
}
@media print{
  :root{
    color-scheme:light;
    --bg:#ffffff;--card:#ffffff;--soft:#f6f8fb;--chip-bg:#ffffff;--code-bg:#eef2f7;
    --shadow:none;--ink:#1d2430;--ink-2:#334155;--mute:#5f6b7a;--zero:#9aa5b4;--link:#1b56b3;
    --line:#dde3ec;--line-hi:#b8c7dc;--sep:#1d2430;--pill-bg:#eef2f7;--pill-hover:#e2e8f2;
    --ussr:#b3261e;--ussr-ink:#8e1d17;--ussr-bg:#fdf2f2;--ussr-bd:#e6b8b5;
    --us:#1b56b3;--us-ink:#14448f;--us-bg:#f2f6fd;--us-bd:#b8cceb;
    --score:#8a6100;--score-ink:#6d4e07;--score-bg:#fff8e1;--score-bd:#e2c675;
    --score-card-bg:#fffdf6;--score-dot:#d49b00;
    --warn:#9a4e00;--warn-ink:#9a4e00;--warn-bg:#fff3e0;--warn-bd:#e5a95c;--warn-accent:#d47a00;
    --ok:#1a6334;--ok-ink:#1a6334;--ok-bg:#eaf7ee;--ok-bd:#a8d9b8;
    --neutral-bd:#ccd4e0;--neutral-dot:#8896a8;--ctag-bg:rgba(0,0,0,.08);--star:inherit;
    --row-hi:#f1f5fc;--touched-bg:#fff6d6;
    --reg-pill-bg:#edf1f8;--reg-pill-ink:#2b3b55;--reg-pill-bd:#d5dfef;
    --model-bg:#fcfdff;--model-bd:#c6d5ec;--play-bg:#ffffff;--play-me-bg:#f8fafd;--play-me-bd:#c4d2e6;
    --play-big-bg:#fffaf2;--play-opp-bg:#fbfbfc;--play-opp-bd:#e5e8ee;
    --rpill-shift-bg:#eef4ff;--rpill-shift-bd:#aac4ec;--rpill-shift-ink:#1b2c48;
    --rpill-ctrl-bg:#f3f6fb;--rpill-ctrl-bd:#c6d3e6;--rpill-ctrl-ink:#1f2d42;
    --rpill-quiet-bg:#fafbfd;--rpill-quiet-bd:#e4e9f0;
    --pop-bg:#ffffff;--pop-bd:#c3d2e8;--pop-shadow:none;--rc-chg-bg:#fffdf0;--fork-bg:#fffdfa;
  }
  .nav,.theme-btn{display:none}
}
"""


SCORING_PTS: Dict[str, Tuple[int, int, int]] = {
    "Europe": (3, 7, 999),
    "Asia": (3, 7, 9),
    "Middle East": (3, 5, 7),
    "Africa": (1, 4, 6),
    "Central America": (1, 3, 5),
    "South America": (2, 5, 6),
}
SHORT_STATUS: Dict[str, str] = {"None": "None", "Presence": "Pres", "Domination": "Dom", "Control": "Ctrl"}


def _eval_region_from_inf(
    inf: Dict[str, Tuple[int, int]],
    reg: str,
    by_region: Dict[str, List[Dict[str, Any]]],
    shuttle: bool = False,
    formosan: bool = False,
) -> Dict[str, Any]:
    """Exact Twilight Struggle regional scoring evaluation from an influence map (matching C++ engine)."""
    cs = by_region[reg]
    u_c = r_c = u_bg = r_bg = u_adj = r_adj = total_bg = 0
    for c in cs:
        u, r = inf[c["name"]]
        st = int(c["stability"])
        is_bg = bool(c["battleground"])
        if reg == "Asia" and formosan and c["name"] == "Taiwan" and u - r >= st:
            is_bg = True
        if is_bg:
            total_bg += 1
        if u - r >= st:
            u_c += 1
            if is_bg:
                u_bg += 1
            if c.get("superpower_adjacent") == "USSR":
                u_adj += 1
        elif r - u >= st:
            r_c += 1
            if is_bg:
                r_bg += 1
            if c.get("superpower_adjacent") == "USA":
                r_adj += 1
    shuttle_applies = shuttle and reg in ("Asia", "Middle East") and r_bg > 0
    eff_r_bg = (r_bg - 1) if shuttle_applies else r_bg
    eff_r_c = (r_c - 1) if shuttle_applies else r_c

    def _status(my_c: int, opp_c: int, my_bg: int, opp_bg: int) -> str:
        if my_c == 0:
            return "None"
        if my_bg == total_bg and my_c > opp_c:
            return "Control"
        if my_bg > opp_bg and my_c > opp_c and my_c > my_bg:
            return "Domination"
        return "Presence"

    us_st = _status(u_c, eff_r_c, u_bg, eff_r_bg)
    su_st = _status(eff_r_c, u_c, eff_r_bg, u_bg)
    p_vp, d_vp, c_vp = SCORING_PTS[reg]
    pts = {"None": 0, "Presence": p_vp, "Domination": d_vp, "Control": c_vp}
    vp = (pts[us_st] + u_bg + u_adj) - (pts[su_st] + eff_r_bg + r_adj)
    return dict(ussr=su_st, us=us_st, ussr_bg=r_bg, us_bg=u_bg, ussr_c=r_c, us_c=u_c, vp=vp)


def _detect_initial_scoring_flags(
    board_start: Dict[str, Any],
    by_region: Dict[str, List[Dict[str, Any]]],
) -> Tuple[bool, bool]:
    inf = {k: (int(v[0]), int(v[1])) for k, v in board_start["influence"].items()}
    keys = ("ussr", "us", "ussr_bg", "us_bg", "ussr_c", "us_c", "vp")
    shuttle = False
    for reg in ("Middle East", "Asia"):
        want = {k: board_start["regions"][reg][k] for k in keys}
        if _eval_region_from_inf(inf, reg, by_region, shuttle=False) != want:
            if _eval_region_from_inf(inf, reg, by_region, shuttle=True) == want:
                shuttle = True
    formosan = False
    if _eval_region_from_inf(inf, "Asia", by_region, shuttle=shuttle, formosan=False)["us_bg"] != board_start["regions"]["Asia"]["us_bg"]:
        if _eval_region_from_inf(inf, "Asia", by_region, shuttle=shuttle, formosan=True)["us_bg"] == board_start["regions"]["Asia"]["us_bg"]:
            formosan = True
    return shuttle, formosan


def _tracks_tuple(snap: Dict[str, Any]) -> List[Any]:
    ch = snap["china"]
    ch_s = ch["holder"] + ("" if ch.get("playable", True) else " (down)")
    return [int(snap["vp"]), int(snap["defcon"]), int(snap["space"]["USSR"]), int(snap["space"]["US"]), ch_s]


def _advance_tracks(tracks: List[Any], p: Dict[str, Any]) -> List[Any]:
    if p.get("tracks_after"):
        return _tracks_tuple(p["tracks_after"])
    vp, defcon, sr, su, ch_s = list(tracks)
    vp += int(p.get("vp_delta") or 0)
    for td in p.get("t_deltas") or []:
        m = re.match(r"^DEFCON \d+→(\d+)$", td)
        if m:
            defcon = int(m.group(1))
            continue
        m = re.match(r"^(USSR|US) Space \d+→(\d+)$", td)
        if m:
            if m.group(1) == "USSR":
                sr = int(m.group(2))
            else:
                su = int(m.group(2))
            continue
        m = re.match(r"^China → (.+)$", td)
        if m:
            ch_s = m.group(1)
    return [vp, defcon, sr, su, ch_s]


def _build_run_timeline(
    run_id: str,
    board_start: Dict[str, Any],
    plays: Sequence[Dict[str, Any]],
    active_regions: Sequence[str],
    countries_ordered: Sequence[Dict[str, Any]],
    cid_by_name: Dict[str, int],
    by_region: Dict[str, List[Dict[str, Any]]],
    board_runs_out: Dict[str, Any],
) -> Dict[int, Dict[str, Any]]:
    """Walk `plays` (and `sub_events`) sequentially from `board_start`, computing exact before/after
    regional consequences for every move and storing compact deltas into `board_runs_out[run_id]`."""
    inf: Dict[str, Tuple[int, int]] = {k: (int(v[0]), int(v[1])) for k, v in board_start["influence"].items()}
    tracks = _tracks_tuple(board_start)
    shuttle, formosan = _detect_initial_scoring_flags(board_start, by_region)

    start_nz = [[cid_by_name[c["name"]], inf[c["name"]][0], inf[c["name"]][1]] for c in countries_ordered if inf[c["name"]][0] or inf[c["name"]][1]]
    steps_js: List[Any] = []
    meta_by_obj: Dict[int, Dict[str, Any]] = {}

    def process_node(node: Dict[str, Any], ar_label: str) -> None:
        nonlocal tracks, shuttle, formosan
        cid = node.get("card_id")
        mode = node.get("mode")
        # Determine regions relevant to this move
        touched_order: List[str] = []
        scored_reg: Optional[str] = None
        if cid in SCORING_CARD_TO_REGION and mode != "HEADLINE_PICK":
            scored_reg = SCORING_CARD_TO_REGION[cid]
            touched_order.append(scored_reg)
        for cd in node.get("c_deltas") or []:
            r = str(cd["region"])
            if r not in touched_order:
                touched_order.append(r)

        # Evaluate before-state for touched regions (prefer native C++ reg_before when stored)
        rb_map: Dict[str, Dict[str, Any]] = {}
        native_b = node.get("reg_before") or {}
        for r in touched_order:
            rb_map[r] = native_b[r] if r in native_b else _eval_region_from_inf(inf, r, by_region, shuttle=shuttle, formosan=formosan)

        # Apply Shuttle Diplomacy / Formosan Resolution flags & deltas
        if cid == 73 and mode != "SPACE" and (mode == "EVENT" or node.get("actor") == "USSR"):
            shuttle = True
        if cid == 35 and mode != "SPACE" and (mode == "EVENT" or node.get("actor") == "USSR"):
            formosan = True
        step_deltas: List[List[int]] = []
        for cd in node.get("c_deltas") or []:
            nm = str(cd["country"])
            u0, r0 = inf[nm]
            u1, r1 = int(cd["u1"]), int(cd["r1"])
            inf[nm] = (u1, r1)
            step_deltas.append([cid_by_name[nm], u0, r0, u1, r1])
        tracks = _advance_tracks(tracks, node)

        # Evaluate after-state for touched regions (before Shuttle clears on scoring, so scored region reflects Shuttle!)
        ra_map: Dict[str, Dict[str, Any]] = {}
        native_a = node.get("reg_after") or {}
        for r in touched_order:
            ra_map[r] = native_a[r] if r in native_a else _eval_region_from_inf(inf, r, by_region, shuttle=shuttle, formosan=formosan)

        step_idx = len(steps_js)
        steps_js.append([step_deltas, list(tracks), ar_label, 1 if shuttle else 0, 1 if formosan else 0])

        # Clear Shuttle Diplomacy after Middle East / Asia Scoring resolves
        if cid in (1, 3) and mode != "HEADLINE_PICK":
            shuttle = False

        if touched_order:
            # Order regions: scored first, then status/VP changed, then ctrl changed, then quiet
            def reg_rank(r: str) -> Tuple[int, int, int, int]:
                rb, ra = rb_map[r], ra_map[r]
                is_sc = 1 if r == scored_reg else 0
                st_vp = 1 if (rb["ussr"], rb["us"], rb["vp"]) != (ra["ussr"], ra["us"], ra["vp"]) else 0
                ctrl_ch = 1 if (rb["ussr_bg"], rb["us_bg"], rb["ussr_c"], rb["us_c"]) != (ra["ussr_bg"], ra["us_bg"], ra["ussr_c"], ra["us_c"]) else 0
                return (-is_sc, -st_vp, -ctrl_ch, REGION_ORDER.index(r))

            ordered = sorted(touched_order, key=reg_rank)
            meta_by_obj[id(node)] = dict(
                run_id=run_id,
                step_idx=step_idx,
                scored_reg=scored_reg,
                regions=[(r, rb_map[r], ra_map[r]) for r in ordered],
            )

    for p in plays:
        ar_lbl = (
            "End"
            if p.get("mode") == "SPACE_DISCARD"
            else ("HL" if p["phase"] == "HEADLINE" else ("Setup" if p["ar"] == 0 else f"AR{p['ar']}"))
        )
        process_node(p, f"{ar_lbl} ({p['actor']})")
        for se in p.get("sub_events") or []:
            process_node(se, f"{ar_lbl} ({se['actor']} event)")

    board_runs_out[run_id] = dict(
        active=[REGION_ORDER.index(r) for r in active_regions if r in REGION_ORDER],
        start=start_nz,
        start_tracks=_tracks_tuple(board_start),
        steps=steps_js,
    )
    return meta_by_obj


def _plain_net_vp(vp: int) -> str:
    v = int(vp)
    if abs(v) >= 500:
        return "US wins" if v > 0 else "USSR wins"
    if v == 0:
        return "even"
    return f"+{v} US" if v > 0 else f"+{abs(v)} USSR"


def _fmt_counts(r: Dict[str, Any]) -> str:
    """Region counts matching play.html: US bg-total (blue) / USSR bg-total (red)."""
    return (
        f"<span class='cnt'><span class='u'>{int(r['us_bg'])}-{int(r['us_c'])}</span>/"
        f"<span class='r'>{int(r['ussr_bg'])}-{int(r['ussr_c'])}</span></span>"
    )


def _fmt_net_vp(vp: int) -> str:
    """Net regional scoring matching play.html: '+2 US', '+6 USSR', 'even', or 'US/USSR wins'."""
    v = int(vp)
    if abs(v) >= 500:
        return "<span class='u'>US wins</span>" if v > 0 else "<span class='r'>USSR wins</span>"
    if v == 0:
        return "<span class='mute'>even</span>"
    return f"<span class='u'>+{v} US</span>" if v > 0 else f"<span class='r'>+{abs(v)} USSR</span>"


def _fmt_standing(r: Dict[str, Any], short: bool = False) -> str:
    """Regional standing matching play.html: US (blue) / USSR (red)."""
    us_s = str(r["us"])
    su_s = str(r["ussr"])
    if short:
        us_s = SHORT_STATUS.get(us_s, us_s)
        su_s = SHORT_STATUS.get(su_s, su_s)
    us_cls = "u" if us_s != "None" else "z"
    su_cls = "r" if su_s != "None" else "z"
    return f"<span class='cnt'><span class='{us_cls}'>{us_s}</span>/<span class='{su_cls}'>{su_s}</span></span>"


def _fmt_reg_pill(
    run_id: str,
    step_idx: int,
    reg: str,
    rb: Dict[str, Any],
    ra: Dict[str, Any],
    is_scored: bool,
) -> str:
    """One concise clickable inline pill in play.html's US/USSR bg-total/bg-total notation."""
    st_vp_ch = (rb["us"], rb["ussr"], int(rb["vp"])) != (ra["us"], ra["ussr"], int(ra["vp"]))
    cnt_ch = (
        int(rb["us_bg"]),
        int(rb["us_c"]),
        int(rb["ussr_bg"]),
        int(rb["ussr_c"]),
    ) != (
        int(ra["us_bg"]),
        int(ra["us_c"]),
        int(ra["ussr_bg"]),
        int(ra["ussr_c"]),
    )

    if is_scored:
        cls = "reg-pill scored"
        head = f"<b>{html.escape(reg)} scored</b>"
    elif st_vp_ch:
        cls = "reg-pill shift"
        head = f"<b>{html.escape(reg)}</b>"
    elif cnt_ch:
        cls = "reg-pill ctrl"
        head = f"<b>{html.escape(reg)}</b>"
    else:
        cls = "reg-pill quiet"
        head = html.escape(reg)

    body = f"{_fmt_counts(rb)} → {_fmt_counts(ra)}" if cnt_ch else _fmt_counts(ra)
    tip = (
        f"{reg}: {ra['us']}/{ra['ussr']} ({_plain_net_vp(int(ra['vp']))}) — "
        f"click to inspect countries"
    )
    reg_idx = REGION_ORDER.index(reg)
    return (
        f"<button type='button' class='{cls}' data-run='{run_id}' data-step='{step_idx}' data-reg='{reg_idx}' "
        f"title='{html.escape(tip)}'>"
        f"<span>{head} {body}</span><span class='caret'>▾</span></button>"
    )


def _render_reg_pills_row(node: Dict[str, Any], meta_by_obj: Optional[Dict[int, Dict[str, Any]]]) -> str:
    if not meta_by_obj:
        return ""
    info = meta_by_obj.get(id(node))
    if not info:
        return ""
    pills = [
        _fmt_reg_pill(info["run_id"], info["step_idx"], r, rb, ra, r == info["scored_reg"])
        for r, rb, ra in info["regions"]
    ]
    return f"<div class='reg-row'>{''.join(pills)}</div>"


def _fmt_signed(x: float) -> str:
    if math.isnan(x):
        return "—"
    return f"{x:+.1f}" if abs(x) >= 0.05 else "0.0"


def _fmt_pct(x: float) -> str:
    return "—" if math.isnan(x) else f"{x:.1f}%"


def _chip_html(c: Dict[str, Any], cards: Dict[int, Any], tag: str = "", muted: bool = False) -> str:
    info = cards.get(int(c["id"]))
    kind = "SCORING" if int(c["ops"]) == 0 else (info["side"].upper() if info else "NEUTRAL")
    cls = f"c {kind}" + (" muted" if muted else "")
    star = '<span class="cstar" title="Removed after event">*</span>' if info and info.get("one_time") else ""
    ops_tail = "" if int(c["ops"]) == 0 else f" {c['ops']}"
    tag_html = f'<span class="ctag">{html.escape(tag)}</span>' if tag else ""
    return f'<span class="{cls}">{html.escape(c["name"])}{star}{ops_tail}{tag_html}</span>'


def _fmt_inf_pair(us: int, ussr: int) -> str:
    if us and ussr:
        return f'<span class="cnt"><span class="u">{us}</span>/<span class="r">{ussr}</span></span>'
    if us:
        return f'<span class="u">{us}</span>'
    if ussr:
        return f'<span class="r">{ussr}</span>'
    return "0"


def _fmt_ur_pair(us: int, ussr: int) -> str:
    """Explicit US/USSR pair with muted zeros matching play.html (e.g. 3/0 → 0/4)."""
    u_s = f'<span class="u">{us}</span>' if us else '<span class="z">0</span>'
    r_s = f'<span class="r">{ussr}</span>' if ussr else '<span class="z">0</span>'
    return f'<span class="cnt">{u_s}/{r_s}</span>'


def _fmt_country_delta(cd: Dict[str, Any]) -> str:
    nm = f"<b>{html.escape(cd['country'])}</b>" if cd["bg"] else html.escape(cd["country"])
    u0, r0, u1, r1 = int(cd["u0"]), int(cd["r0"]), int(cd["u1"]), int(cd["r1"])
    show_full_pair = (
        u1 < u0
        or r1 < r0
        or (u0 > 0 and r0 > 0)
        or (u1 > 0 and r1 > 0)
        or (u0 > 0 and r1 > 0)
        or (r0 > 0 and u1 > 0)
    )
    if show_full_pair:
        trans = f"{_fmt_ur_pair(u0, r0)}→{_fmt_ur_pair(u1, r1)}"
    elif r1 > r0:
        trans = f'<span class="r">{r0}→{r1}</span>'
    elif u1 > u0:
        trans = f'<span class="u">{u0}→{u1}</span>'
    else:
        trans = _fmt_inf_pair(u1, r1)
    ctrl = ""
    if cd["flipped"]:
        if cd["ctrl_after"]:
            cls = "r" if cd["ctrl_after"] == "USSR" else "u"
            ctrl = f' <span class="{cls}">({cd["ctrl_after"]})</span>'
        elif cd["ctrl_before"]:
            ctrl = " (broken)"
    return f"{nm} {trans}{ctrl}"


def _clean_un_label(text: str, cards_by_name: Dict[str, Dict[str, Any]]) -> str:
    """Rewrite 'UN Intervention: event: Foo, then ...' -> 'UN Intervention (event): Foo (N) · ...'."""
    m = re.match(r"^UN Intervention:\s*[Ee]vent:\s*([^,]+?)(?:,\s*then\s+(.*))?$", text)
    if not m:
        return text
    paired_name = m.group(1).strip()
    rest = (m.group(2) or "").strip()
    info = cards_by_name.get(paired_name)
    ops_s = f" ({info['ops']})" if info and int(info.get("ops") or 0) > 0 else ""
    out = f"UN Intervention (event): {paired_name}{ops_s}"
    return f"{out} · {rest}" if rest else out


def _clean_options_html(ev: Dict[str, Any], cards_by_name: Dict[str, Dict[str, Any]]) -> str:
    """Wrap `review_game.options_html` with clean UN Intervention (event) wording."""
    ev_copy = dict(ev, options=[dict(r) for r in ev["options"]])
    for r in ev_copy["options"]:
        if r.get("card") == "UN Intervention" and isinstance(r.get("text"), str) and r["text"].lower().startswith("event:"):
            r["card"] = None
            r["text"] = _clean_un_label(f"UN Intervention: {r['text']}", cards_by_name)
    return review_game.options_html(ev_copy)


def _resolve_un_paired(p: Dict[str, Any], cards_by_name: Dict[str, Dict[str, Any]]) -> Tuple[Optional[Dict[str, Any]], str]:
    """Extract paired card metadata + remaining action text for UN Intervention played as Event."""
    if p.get("paired_card"):
        return p["paired_card"], str(p.get("text") or "")
    txt = str(p.get("text") or "")
    m = re.match(r"^[Ee]vent:\s*([^,]+?)(?:,\s*then\s+(.*))?$", txt)
    if not m:
        return None, txt
    paired_name = m.group(1).strip()
    rest = (m.group(2) or "").strip()
    info = cards_by_name.get(paired_name)
    if info:
        return (
            dict(
                id=int(info["id"]),
                name=str(info["name"]),
                ops=int(info["ops"]),
                side=str(info["side"]).upper(),
            ),
            rest,
        )
    return dict(id=None, name=paired_name, ops=0, side="NEUTRAL"), rest


def _fmt_die_chip(d: Dict[str, Any]) -> str:
    luck_v = d.get("luck")
    cls = "die-chip"
    tail = ""
    if luck_v is not None and not math.isnan(float(luck_v)):
        lv = float(luck_v)
        if lv >= 1.5:
            cls += " good"
        elif lv <= -1.5:
            cls += " bad"
        if abs(lv) >= 0.4:
            tail = f" {lv:+.1f}%"
    return f'<span class="{cls}" title="{html.escape(d.get("label") or "")}">{html.escape(d["text"])}{tail}</span>'


def _render_play_row(
    p: Dict[str, Any],
    side: str,
    cards: Dict[int, Any],
    cards_by_name: Dict[str, Dict[str, Any]],
    fork_ids_by_step: Dict[int, str],
    is_actual: bool,
    meta_by_obj: Optional[Dict[int, Dict[str, Any]]] = None,
) -> str:
    is_me = p["actor"] == side
    ar_lbl = (
        "End"
        if p.get("mode") == "SPACE_DISCARD"
        else ("HL" if p["phase"] == "HEADLINE" else ("Setup" if p["ar"] == 0 else f"AR{p['ar']}"))
    )
    actor_cls = "u" if p["actor"] == "US" else "r"

    # Check if this play contains any evals (on actual side)
    evals = p.get("evals") or []
    big_eval = next((c for c in evals if review_game.is_big(c["eval"])), None)
    best_eval = big_eval or (max(evals, key=lambda c: float(c["eval"]["gap"])) if evals else None)

    row_cls = "play " + ("me" if is_me else "opp") + (" big" if big_eval else "")

    # Card title (special-case UN Intervention Event so it never looks like a 1-op play!)
    raw_text = str(p.get("text") or "")
    if p.get("card_id") == 77 and p.get("mode") == "HEADLINE_RESOLVE" and raw_text and not raw_text.startswith("discarded"):
        n_disc = len(raw_text.split(", "))
        raw_text = f"discarded {n_disc}: {raw_text}"

    if p.get("mode") == "MISSILE_ENVY_GIVE":
        card_html = '<span class="mute">(Missile Envy)</span>'
        body_text = html.escape(raw_text) if raw_text else ""
        sep = " · " if body_text else ""
    elif p.get("card_id") == 32 and p.get("mode") == "EVENT":
        paired, rest_txt = _resolve_un_paired(p, cards_by_name)
        dot = f'<span class="card-dot {p["card_side"]}"></span>'
        if paired:
            p_ops = f" ({paired['ops']})" if paired.get("ops") else ""
            p_dot = f'<span class="card-dot {paired["side"]}"></span>'
            card_html = (
                f'{dot}<span class="cname">UN Intervention</span> <span class="mute">(event)</span>: '
                f'{p_dot}<span class="cname">{html.escape(paired["name"])}{p_ops}</span>'
            )
            body_text = html.escape(rest_txt) if rest_txt else ""
            sep = " · " if body_text else ""
        else:
            card_html = f'{dot}<span class="cname">UN Intervention</span> <span class="mute">(event)</span>'
            body_text = html.escape(raw_text) if raw_text else ""
            sep = ": " if body_text else ""
    elif p["card_name"]:
        ops_str = f" ({p['card_ops']})" if p["card_ops"] else ""
        dot = f'<span class="card-dot {p["card_side"]}"></span>'
        card_html = f'{dot}<span class="cname">{html.escape(p["card_name"])}{ops_str}</span>'
        body_text = html.escape(raw_text) if raw_text else ""
        sep = " · " if card_html and body_text else ""
    else:
        card_html = ""
        body_text = html.escape(raw_text) if raw_text else ""
        sep = ""

    # Dice chips
    dice_html = " ".join(_fmt_die_chip(d) for d in p.get("dice") or [])

    # Eval pill (only on actual plays for reviewed side)
    eval_pill = ""
    if is_actual and best_eval is not None:
        e = best_eval["eval"]
        gap = float(e["gap"])
        sc = float(review_game.scaled_gap(e))
        step_id = int(best_eval["step"])
        if big_eval is not None:
            best_opt = e["options"][0]
            pref = _clean_un_label(review_game.label(best_opt["card"], best_opt["text"]), cards_by_name)
            short_pref = pref if len(pref) <= 46 else pref[:43] + "…"
            sc_txt = f" / {sc:.1f} sc" if abs(sc - gap) >= 0.8 else ""
            if step_id in fork_ids_by_step:
                eval_pill = (
                    f' <a class="pill warn" href="#{fork_ids_by_step[step_id]}">'
                    f'Model: {html.escape(short_pref)} (+{gap:.1f}{sc_txt}) ↓</a>'
                )
            else:
                eval_pill = f' <span class="pill warn">Model: {html.escape(short_pref)} (+{gap:.1f}{sc_txt})</span>'
        elif gap >= 1.5:
            best_opt = e["options"][0]
            pref = best_opt.get("card") or review_game.label(best_opt["card"], best_opt["text"])
            eval_pill = f' <span class="pill">Model: {html.escape(str(pref))} (+{gap:.1f})</span>'

    # Opponent blunder tag (on matched model lines)
    opp_err_html = ""
    if not is_actual and p.get("opp_err"):
        oe = p["opp_err"]
        opp_err_html = (
            f' <span class="opp-err-tag" title="Best was {html.escape(oe["best"])}">'
            f'opp error ~{oe["est_blunder"]:.1f}%</span>'
        )

    # Compact board & track deltas (explicitly mark missed coups/realignments even if DEFCON shifted)
    deltas_bits: List[str] = [_fmt_country_delta(cd) for cd in p.get("c_deltas") or []]
    if not deltas_bits and any(d.get("roll_type") in ("COUP", "REALIGNMENT") for d in p.get("dice") or []):
        deltas_bits.append("no inf change" if p.get("t_deltas") else "no change")
    deltas_bits.extend(html.escape(t) for t in p.get("t_deltas") or [])
    delta_html = f'<div class="delta-line">{" · ".join(deltas_bits)}</div>' if deltas_bits else ""
    reg_pills_html = _render_reg_pills_row(p, meta_by_obj)

    # Sub-events (triggered opponent events / follow-ups)
    subs_html = ""
    for se in p.get("sub_events") or []:
        se_cls = "u" if se["actor"] == "US" else "r"
        if se.get("mode") == "MISSILE_ENVY_GIVE":
            se_name = ""
        elif se["card_name"]:
            se_ops = f" ({se['card_ops']})" if se.get("card_ops") and se.get("mode", "").startswith("OPS_") else ""
            se_name = f"<b>{html.escape(se['card_name'])}{se_ops}</b>: "
        else:
            se_name = ""
        se_txt = html.escape(se["text"]) if se["text"] else ""
        se_dice = " ".join(_fmt_die_chip(d) for d in se.get("dice") or [])
        se_d = [_fmt_country_delta(cd) for cd in se.get("c_deltas") or []]
        if not se_d and any(d.get("roll_type") in ("COUP", "REALIGNMENT") for d in se.get("dice") or []):
            se_d.append("no inf change" if se.get("t_deltas") else "no change")
        se_d.extend(html.escape(t) for t in se.get("t_deltas") or [])
        se_d_str = f" → {' · '.join(se_d)}" if se_d else ""
        se_regs_html = _render_reg_pills_row(se, meta_by_obj)
        subs_html += (
            f'<div class="sub-ev">↳ <span class="{se_cls}">{se["actor"]}</span> '
            f'{se_name}{se_txt} {se_dice}{se_d_str}{se_regs_html}</div>'
        )

    # Expandable micro-details for raw candidates & dice table on actual plays
    micro_html = ""
    if is_actual and evals:
        inner_parts = []
        for ec in evals:
            ev = ec["eval"]
            if len(ev["options"]) > 1:
                inner_parts.append(_clean_options_html(ev, cards_by_name))
            if ec.get("dice"):
                inner_parts.append(review_game.dice_html(ec["dice"], ec))
        if inner_parts and best_eval is not None:
            lbl_sum = f"candidates & win% ({best_eval['eval']['you_win']:.1f}%)"
            if any(ec.get("dice") for ec in evals):
                lbl_sum += " + dice table"
            micro_html = f'<details class="micro-details"><summary>{lbl_sum}</summary>{"".join(inner_parts)}</details>'

    return (
        f'<div class="{row_cls}">'
        f'<div class="play-line"><span class="ar-tag">{ar_lbl}</span>'
        f'<span class="{actor_cls}">{p["actor"]}</span> '
        f'{card_html}{sep}{body_text} {dice_html}{eval_pill}{opp_err_html}</div>'
        f'{delta_html}{reg_pills_html}{subs_html}{micro_html}</div>'
    )


def _render_region_box(
    reg_name: str,
    view: Dict[str, Any],
    countries: Dict[str, Any],
    is_scoring: bool,
    touched: Set[str],
) -> str:
    r = view["regions"][reg_name]
    inf_bits: List[str] = []
    for cname, meta in countries.items():
        if meta["region"] != reg_name:
            continue
        us, ussr = view["influence"][cname]
        if us or ussr:
            nm = f"<b>{html.escape(cname)}</b>" if meta["battleground"] else html.escape(cname)
            chip = f"{nm} {_fmt_inf_pair(us, ussr)}"
            if cname in touched:
                chip = f'<span class="touched">{chip}</span>'
            inf_bits.append(chip)
    sc_badge = ' <span class="pill reg-sc">Scoring in turn</span>' if is_scoring else ""
    cls = "reg-box sc" if is_scoring else "reg-box"
    return (
        f'<div class="{cls}">'
        f'<div class="reg-top"><span class="reg-name">{html.escape(reg_name)}{sc_badge}</span>'
        f'<span class="reg-stat">{_fmt_counts(r)} · {_fmt_standing(r, short=True)} · {_fmt_net_vp(int(r["vp"]))}</span></div>'
        f'<div class="reg-inf">{", ".join(inf_bits) or "—"}</div></div>'
    )


def _render_full_board_table(view: Dict[str, Any], countries: Dict[str, Any]) -> str:
    rows = []
    for reg_name in REGION_ORDER:
        r = view["regions"][reg_name]
        inf_bits = []
        for cname, meta in countries.items():
            if meta["region"] != reg_name:
                continue
            us, ussr = view["influence"][cname]
            if us or ussr:
                nm = f"<b>{html.escape(cname)}</b>" if meta["battleground"] else html.escape(cname)
                inf_bits.append(f"{nm} {_fmt_inf_pair(us, ussr)}")
        rows.append(
            f'<tr><td>{html.escape(reg_name)}</td><td class="n">{_fmt_counts(r)}</td>'
            f'<td>{_fmt_standing(r, short=False)}</td>'
            f'<td class="n">{_fmt_net_vp(int(r["vp"]))}</td>'
            f'<td class="small">{", ".join(inf_bits) or "—"}</td></tr>'
        )
    return (
        '<div class="tbl-wrap"><table><tr><th>Region</th><th class="n"><span class="u">US</span>/<span class="r">USSR</span> (bg-total)</th>'
        '<th>Standing (<span class="u">US</span>/<span class="r">USSR</span>)</th><th class="n">Score</th>'
        '<th>Influence (<span class="u">US</span>/<span class="r">USSR</span>, <b>bold</b> = BG)</th></tr>'
        + "".join(rows)
        + "</table></div>"
    )


def _render_calibration_pills(cal: Dict[str, Any], kind: str) -> str:
    pills: List[str] = []
    d_ach = float(cal["dice_achieved"])
    d_tgt = float(cal["dice_target"])
    n_r = int(cal["rolls_count"])
    if kind == "matched":
        diff_d = abs(d_ach - d_tgt)
        if n_r == 0 and abs(d_tgt) >= 1.5:
            cls = "pill warn" if diff_d >= 4.0 else "pill cal"
            pills.append(f'<span class="{cls}">Dice: 0.0% (no rolls; actual {d_tgt:+.1f}%)</span>')
        elif diff_d <= 2.5:
            pills.append(f'<span class="pill ok">Dice matched: {d_ach:+.1f}% (actual {d_tgt:+.1f}%)</span>')
        elif diff_d >= 4.0:
            pills.append(f'<span class="pill warn">Dice differed: {d_ach:+.1f}% vs {d_tgt:+.1f}% actual ({n_r} rolls)</span>')
        else:
            pills.append(f'<span class="pill cal">Dice: {d_ach:+.1f}% (target {d_tgt:+.1f}%, {n_r} rolls)</span>')
        o_ach = float(cal["opp_blunder_achieved"])
        o_tgt = float(cal["opp_blunder_target"])
        if o_tgt >= 1.5:
            diff_o = abs(o_ach - o_tgt)
            cls = "pill ok" if diff_o <= 2.5 else ("pill warn" if diff_o >= 5.0 else "pill cal")
            pills.append(f'<span class="{cls}">Opp error: ~{o_ach:.1f}% (actual ~{o_tgt:.1f}%)</span>')
        else:
            pills.append('<span class="pill cal">Opp played cleanly (&lt;1.5% error)</span>')
    else:
        cls = "pill warn" if abs(d_ach) >= 5.0 else "pill cal"
        lbl_d = f"Neutral dice drifted: {d_ach:+.1f}%" if abs(d_ach) >= 5.0 else f"Neutral dice ({d_ach:+.1f}%, {n_r} rolls)"
        pills.append(f'<span class="{cls}">{lbl_d}</span>')
        pills.append('<span class="pill cal">Full-strength model opponent</span>')
    return '<div class="cal-bar">' + "".join(pills) + "</div>"


def _fmt_end_status(b_end: Dict[str, Any], side: str) -> str:
    if b_end.get("terminal") and b_end.get("term_info"):
        ti = b_end["term_info"]
        cls = "pos" if ti["winner"] == side else "neg"
        return f'<span class="{cls}"><b>{ti["winner"]} wins ({html.escape(ti["reason"])})</b></span>'
    return (
        f'VP <b>{b_end["vp"]:+d}</b> · D{b_end["defcon"]} · '
        f'Space <span class="u">U{b_end["space"]["US"]}</span>/<span class="r">R{b_end["space"]["USSR"]}</span>'
    )


def _render_play_list(
    plays: Sequence[Dict[str, Any]],
    side: str,
    cards: Dict[int, Any],
    cards_by_name: Dict[str, Dict[str, Any]],
    fork_ids_by_step: Dict[int, str],
    is_actual: bool,
    meta_by_obj: Optional[Dict[int, Dict[str, Any]]] = None,
) -> str:
    """Render a turn's plays, compacting adjacent secret HEADLINE_PICK rows into one clean HL matchup line."""
    out: List[str] = []
    i = 0
    while i < len(plays):
        p = plays[i]
        if (
            i + 1 < len(plays)
            and p["mode"] == "HEADLINE_PICK"
            and plays[i + 1]["mode"] == "HEADLINE_PICK"
        ):
            p_first_chron, p_second_chron = p, plays[i + 1]
            p1, p2 = p, plays[i + 1]
            # Put reviewed player's headline first unless opponent was box4-visible
            if p2["actor"] == side and p1["actor"] != side:
                p1, p2 = p2, p1
            bits = []
            extra_blocks = []
            has_big = False
            for px in (p1, p2):
                acls = "u" if px["actor"] == "US" else "r"
                ops_s = f" ({px['card_ops']})" if px["card_ops"] else ""
                dot = f'<span class="card-dot {px["card_side"]}"></span>'
                oe = ""
                if not is_actual and px.get("opp_err"):
                    oe = (
                        f' <span class="opp-err-tag" title="Model preferred {html.escape(px["opp_err"]["best"])}">'
                        f'opp error ~{px["opp_err"]["est_blunder"]:.1f}%</span>'
                    )
                bits.append(
                    f'<span class="{acls}">{px["actor"]}</span> {dot}<span class="cname">{html.escape(px["card_name"] or "")}{ops_s}</span>{oe}'
                )
                if is_actual and px.get("evals"):
                    evc = max(px["evals"], key=lambda c: float(c["eval"]["gap"]))
                    ev = evc["eval"]
                    if review_game.is_big(ev):
                        has_big = True
                        bo = ev["options"][0]
                        pref = _clean_un_label(review_game.label(bo["card"], bo["text"]), cards_by_name)
                        bits[-1] += f' <span class="pill warn">Model: {html.escape(pref)} (+{ev["gap"]:.1f})</span>'
                    elif float(ev["gap"]) >= 1.5:
                        bo = ev["options"][0]
                        bits[-1] += f' <span class="pill">Model: {html.escape(str(bo.get("card") or ""))} (+{ev["gap"]:.1f})</span>'
                    if len(ev["options"]) > 1:
                        extra_blocks.append(
                            f'<details class="micro-details"><summary>headline candidates ({ev["you_win"]:.1f}%)</summary>'
                            f'{_clean_options_html(ev, cards_by_name)}</details>'
                        )
            # If both headlines resolved instantaneously inside the 2nd pick, surface their deltas & region pills here
            hl_dice = " ".join(_fmt_die_chip(d) for px in (p_first_chron, p_second_chron) for d in px.get("dice") or [])
            hl_deltas: List[str] = []
            hl_pills: List[str] = []
            for px in (p_first_chron, p_second_chron):
                hl_deltas.extend(_fmt_country_delta(cd) for cd in px.get("c_deltas") or [])
                hl_deltas.extend(html.escape(t) for t in px.get("t_deltas") or [])
                rp = _render_reg_pills_row(px, meta_by_obj)
                if rp:
                    hl_pills.append(rp)
            hl_delta_html = f'<div class="delta-line">{" · ".join(hl_deltas)}</div>' if hl_deltas else ""
            hl_dice_s = f" {hl_dice}" if hl_dice else ""
            cls = "play me" + (" big" if has_big else "")
            out.append(
                f'<div class="{cls}"><div class="play-line"><span class="ar-tag">HL</span>'
                f'{" &nbsp;vs&nbsp; ".join(bits)}{hl_dice_s}</div>{hl_delta_html}{"".join(hl_pills)}{"".join(extra_blocks)}</div>'
            )
            i += 2
            continue
        out.append(_render_play_row(p, side, cards, cards_by_name, fork_ids_by_step, is_actual, meta_by_obj))
        i += 1
    return "".join(out)


def _render_outcome_comparison(
    actual_end: Dict[str, Any],
    actual_held: Sequence[Dict[str, Any]],
    actual_spaced: Sequence[str],
    actual_eot_win: float,
    model_entries: Sequence[Tuple[str, Dict[str, Any]]],
    active_regions: Sequence[str],
    side: str,
    countries: Dict[str, Any],
    title: str = "End-of-turn comparison (active regions only)",
    cards: Optional[Dict[int, Any]] = None,
) -> str:
    """Compact head-to-head table comparing Actual end-of-turn vs Model line(s) end-of-turn."""
    cols = [("Actual", dict(board_end=actual_end, held_cards=actual_held, spaced=actual_spaced, eot_win=actual_eot_win))]
    for lbl, ml in model_entries:
        cols.append(
            (
                lbl,
                dict(
                    board_end=ml["board_end"],
                    held_cards=ml["held_cards"],
                    spaced=ml["spaced_cards"].get(side, []),
                    eot_win=ml["eot_win"],
                ),
            )
        )

    th = "<tr><th style='width:140px'>Metric</th>" + "".join(f"<th>{html.escape(lbl)}</th>" for lbl, _ in cols) + "</tr>"
    rows: List[str] = []

    # 1. Deal-free End-of-Turn Win%
    win_cells = []
    for i, (_, c) in enumerate(cols):
        w = float(c["eot_win"])
        if i == 0:
            win_cells.append(f"<td><b>{_fmt_pct(w)}</b></td>")
        else:
            diff = w - float(actual_eot_win)
            cls = "pos" if diff >= 1.5 else ("neg" if diff <= -1.5 else "mute")
            diff_s = "" if math.isnan(diff) else f' <span class="{cls}">({diff:+.1f}%)</span>'
            win_cells.append(f"<td><b>{_fmt_pct(w)}</b>{diff_s}</td>")
    rows.append("<tr><td><b>End-of-turn Win%</b><div class='xs mute'>deal-free avg</div></td>" + "".join(win_cells) + "</tr>")

    # 2. Score / Tracks
    track_cells = [f"<td>{_fmt_end_status(c['board_end'], side)}</td>" for _, c in cols]
    rows.append("<tr><td>Tracks</td>" + "".join(track_cells) + "</tr>")

    # 3. Held / Spaced
    card_cells = []
    for _, c in cols:
        sp_s = ", ".join(c["spaced"]) if c["spaced"] else ""
        if c["board_end"].get("terminal"):
            ti = c["board_end"].get("term_info") or {}
            reason = str(ti.get("reason") or "")
            txt = "<span class='mute'>Final scoring</span>" if reason == "final scoring" else "<span class='mute'>Game ended mid-turn</span>"
        else:
            held_parts = []
            for x in c["held_cards"]:
                x_star = (
                    '<span class="cstar" title="Removed after event">*</span>'
                    if cards and cards.get(int(x["id"]), {}).get("one_time")
                    else ""
                )
                held_parts.append(f'{html.escape(x["name"])}{x_star}')
            held_html = ", ".join(held_parts) or "—"
            txt = f"Held: <b>{held_html}</b>"
        if sp_s:
            txt += f"<br><span class='xs mute'>Spaced: {html.escape(sp_s)}</span>"
        card_cells.append(f"<td class='small'>{txt}</td>")
    rows.append("<tr><td>Card fate</td>" + "".join(card_cells) + "</tr>")

    # 4. Active Regions — ONLY show regions where regional scoring status/VP/BG differs
    #    OR a battleground differs OR total influence difference in the region is >= 3!
    for r in active_regions:
        a_reg = actual_end["regions"][r]
        any_meaningful_diff = False
        for _, c in cols[1:]:
            m_reg = c["board_end"]["regions"][r]
            if (m_reg["ussr"], m_reg["us"], m_reg["vp"], m_reg["ussr_bg"], m_reg["us_bg"]) != (
                a_reg["ussr"],
                a_reg["us"],
                a_reg["vp"],
                a_reg["ussr_bg"],
                a_reg["us_bg"],
            ):
                any_meaningful_diff = True
                break
            cdiffs = country_diffs_between(actual_end, c["board_end"], r, countries)
            if any(cd["bg"] for cd in cdiffs) or sum(cd["mag"] for cd in cdiffs) >= 3:
                any_meaningful_diff = True
                break
        if not any_meaningful_diff:
            continue
        rcells = [
            f"<td class='small'>{_fmt_counts(a_reg)} · {_fmt_net_vp(int(a_reg['vp']))} "
            f"<span class='xs mute'>({_fmt_standing(a_reg, short=True)})</span></td>"
        ]
        for _, c in cols[1:]:
            m_reg = c["board_end"]["regions"][r]
            cdiffs = country_diffs_between(actual_end, c["board_end"], r, countries)
            diff_bits = []
            for cd in cdiffs[:5]:
                nm = f"<b>{html.escape(cd['country'])}</b>" if cd["bg"] else html.escape(cd["country"])
                need_pair = (cd["rb"] > 0 and cd["ua"] > 0) or (cd["ub"] > 0 and cd["ra"] > 0) or (cd["rb"] > 0 and cd["ub"] > 0) or (cd["ra"] > 0 and cd["ua"] > 0)
                b_s = _fmt_ur_pair(cd["ub"], cd["rb"]) if need_pair else _fmt_inf_pair(cd["ub"], cd["rb"])
                a_s = _fmt_ur_pair(cd["ua"], cd["ra"]) if need_pair else _fmt_inf_pair(cd["ua"], cd["ra"])
                diff_bits.append(f"{nm}: {b_s} <span class='mute'>(vs {a_s})</span>")
            extra = f"<div class='xs diff-list'>{' · '.join(diff_bits)}</div>" if diff_bits else ""
            rcells.append(
                f"<td class='small'>{_fmt_counts(m_reg)} · {_fmt_net_vp(int(m_reg['vp']))} "
                f"<span class='xs mute'>({_fmt_standing(m_reg, short=True)})</span>{extra}</td>"
            )
        rows.append(f"<tr><td><b>{html.escape(r)}</b></td>" + "".join(rcells) + "</tr>")

    return f'<div class="eot-card"><h3>{html.escape(title)}</h3><div class="tbl-wrap"><table>{th}{"".join(rows)}</table></div></div>'


def render_narrative_html(doc: Dict[str, Any], cards: Dict[int, Any], countries: Dict[str, Any]) -> str:
    meta = doc["meta"]
    side = doc["side"]
    opp_side = doc["opp_side"]
    reviewer = doc["reviewer"]
    turns: List[Dict[str, Any]] = doc["turns"]
    luck = doc.get("luck")
    opp_luck = doc.get("opp_luck")
    opp_luck_by_turn: Dict[int, Dict[str, Any]] = (
        {int(r["turn"]): r for r in (opp_luck.get("by_turn") or [])} if opp_luck else {}
    )
    cards_by_name: Dict[str, Dict[str, Any]] = {str(c["name"]): c for c in cards.values()}
    countries_ordered: List[Dict[str, Any]] = list(countries.values())
    cid_by_name: Dict[str, int] = {str(c["name"]): i for i, c in enumerate(countries_ordered)}
    by_region: Dict[str, List[Dict[str, Any]]] = {r: [] for r in REGION_ORDER}
    for c in countries_ordered:
        by_region[str(c["region"])].append(c)
    board_runs: Dict[str, Any] = {}

    res = meta.get("result") or {}
    if isinstance(res, dict):
        w = str(res.get("winner", "?"))
        turn_s = res.get("end_turn", res.get("turn", "?"))
        reason_s = res.get("reason", "")
        result_str = f"{w} won, Turn {turn_s} ({reason_s})" if w not in ("INCOMPLETE", "ABANDONED", "DRAW") else f"{w.title()}, Turn {turn_s}: {reason_s}"
    else:
        result_str = str(res)

    out: List[str] = [
        f"<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'>"
        f"<meta name='viewport' content='width=device-width,initial-scale=1'>"
        f"<meta name='color-scheme' content='dark light'>"
        f"<meta name='theme-color' content='#0b1220'>"
        f"<script>(function(){{try{{if(localStorage.getItem('ts.review.theme')==='light'){{document.documentElement.dataset.theme='light';var m=document.querySelector('meta[name=theme-color]');if(m)m.content='#fafbfd';}}}}catch(e){{}}}})();</script>"
        f"<title>Deep Struggle Review — {side}</title>"
        f"<style>{NARRATIVE_CSS}</style></head><body>"
    ]

    # Sticky top nav bar
    nav_links = ["<a href='#overview'>Overview</a>", "<a href='#disagreements-sec'>Disagreements</a>"]
    if luck:
        nav_links.append("<a href='#luck-sec'>Luck audit</a>")
    for td in turns:
        cls = "has-big" if td["big_count"] > 0 else ""
        nav_links.append(f"<a href='#t{td['turn']}' class='{cls}'>T{td['turn']}</a>")
    nav_links.append(
        "<button type='button' class='theme-btn' id='theme-toggle' title='Switch light/dark theme' aria-label='Switch light/dark theme'>☀ Light</button>"
    )
    out.append(f"<nav class='nav'>{''.join(nav_links)}</nav>")

    # Header
    out.append(
        f"<div id='overview'><h1>Post-game review as <span class='{'u' if side == 'US' else 'r'}'>{side}</span></h1>"
        f"<p class='mute' style='margin:0 0 4px'>{html.escape(result_str)} · "
        f"Reviewer: <code>{html.escape(reviewer['label'])}</code> (Elo {reviewer['elo']:.0f} ± {reviewer['se']:.0f})</p>"
        f"<p class='xs mute' style='margin:0 0 8px'>Notation (matching <code>play.html</code>): "
        f"<span class='u'>US</span>/<span class='r'>USSR</span> · region counts are "
        f"<span class='cnt'><span class='u'>bg-total</span>/<span class='r'>bg-total</span></span> "
        f"(click any region pill to inspect countries).</p>"
    )
    out.append(
        "<details style='margin-bottom:10px'><summary>How this report works (methodology &amp; caveats)</summary>"
        "<div class='card small mute'>"
        "<p style='margin:0 0 6px'><b>Per-move ratings &amp; luck audit (strictly each player's information):</b> "
        "Disagreement gaps and each player's luck column never read the opponent's hidden hand; they use 512-world / 256-world rollout search from that side alone. "
        "In two-player games, the luck audit also pairs both players' independent views side by side and reports their zero-sum average <code>(Your view − Opp view) / 2</code>.</p>"
        "<p style='margin:0 0 6px'><b>Turn sample lines &amp; mid-turn continuations (actual hands, honest play):</b> "
        "Each sample line starts from the actual board with both players' actual hands from the game, and the reviewer plays both sides — "
        "still seeing only its own hand on each decision. In <i>Matched conditions</i> lines, dice rolls are steered (using 32-world rollout luck) "
        "to match the actual turn's dice luck insofar as possible, and the simulated opponent is given an error budget matching the actual opponent's measured turn errors "
        "so you can compare end-of-turn positions head-to-head. When a line avoids risky rolls, it cannot absorb large dice swings and notes that transparently.</p>"
        "<p style='margin:0'><b>End-of-turn Win%:</b> Averages the model's value over 32 random next-turn deals (keeping your actual held card) so next-turn card draw luck doesn't distort the comparison.</p>"
        "</div></details></div>"
    )

    # 1. Game Arc Overview Table
    arc_rows: List[str] = []
    for td in turns:
        t = td["turn"]
        act = td["actual"]
        l1 = td["model_lines"][0]
        vp0, vp1 = act["board_start"]["vp"], act["board_end"]["vp"]
        regs_html = " ".join(
            f"<span class='pill {'reg-sc' if r in td['scoring_regions'] else 'reg'}'>{html.escape(r)}</span>"
            for r in td["active_regions"][:3]
        ) or "<span class='mute'>—</span>"
        my_lt = float(td["luck"].get("total_with_reveal", td["luck"]["total_own"])) if td.get("luck") else float("nan")
        opp_lt_row = opp_luck_by_turn.get(t)
        if opp_lt_row is not None and not math.isnan(my_lt):
            opp_lt = float(opp_lt_row.get("total_with_reveal", opp_lt_row["total_own"]))
            luck_val = (my_lt - opp_lt) / 2.0
            luck_tip = (
                f" title='{html.escape(f'Your view ({side}): {_fmt_signed(my_lt)} · {opp_side} view: {_fmt_signed(opp_lt)} · Net: {_fmt_signed(luck_val)}')}'"
            )
        else:
            luck_val = my_lt
            luck_tip = ""
        luck_cls = "pos" if luck_val >= 2.0 else ("neg" if luck_val <= -2.0 else "mute")
        big_badge = (
            f"<span class='pill warn'>{td['big_count']} big (max {td['max_gap']:.1f})</span>"
            if td["big_count"]
            else "<span class='pill ok'>clean</span>"
        )
        eot_diff = float(l1["eot_win"]) - float(act["eot_win"])
        eot_cls = "pos" if eot_diff >= 2.0 else ("neg" if eot_diff <= -2.0 else "mute")
        eot_s = f"<span class='nw'>{_fmt_pct(act['eot_win'])}</span> <span class='nw {eot_cls}'>(model {_fmt_pct(l1['eot_win'])})</span>"
        sc_summary = ", ".join(
            f"{sc['region']} ({sc['vp_delta']:+d})" for sc in act["scorings_played"]
        )
        hl_cards = [p["card_name"] for p in act["plays"] if p["phase"] == "HEADLINE" and p["mode"] == "HEADLINE_PICK"]
        hl_txt = " vs ".join(hl_cards[:2]) if hl_cards else ""
        notes = " · ".join(x for x in (hl_txt, sc_summary) if x)
        arc_rows.append(
            f"<tr><td><b><a href='#t{t}'>T{t}</a></b></td>"
            f"<td>{regs_html}</td>"
            f"<td class='n wrap'><span class='nw'>{vp0:+d}</span> <span class='nw'>→ <b>{vp1:+d}</b></span></td>"
            f"<td class='n wrap'>{eot_s}</td>"
            f"<td class='n'{luck_tip}><span class='{luck_cls}'>{_fmt_signed(luck_val)}</span></td>"
            f"<td>{big_badge}</td>"
            f"<td class='small mute'>{html.escape(notes)}</td></tr>"
        )
    luck_hdr = (
        f"<th class='n' title='Zero-sum average of both players&#39; views (incl. reshuffles): (Your view − {opp_side} view) / 2'>Turn luck (net)</th>"
        if opp_luck
        else "<th class='n'>Turn luck</th>"
    )
    out.append(
        "<div class='card'><h3 style='margin-top:0'>Game arc at a glance</h3>"
        "<div class='tbl-wrap'><table><tr><th>Turn</th><th>Focus regions</th><th class='n'>VP</th>"
        f"<th class='n'>End-of-turn Win%</th>{luck_hdr}<th>Disagreements</th><th>Headline &amp; scorings</th></tr>"
        + "".join(arc_rows)
        + "</table></div></div>"
    )

    # Map every fork step_id -> fork anchor
    fork_ids_by_step: Dict[int, str] = {}
    for td in turns:
        for fk in td["forks"]:
            fork_ids_by_step[int(fk["step"])] = fk["id"]

    # 2. Biggest Disagreements Jump Table
    big_all = sorted(
        (c for c in doc["pbp_chunks"] if c["player"] == side and c.get("eval") and review_game.is_big(c["eval"])),
        key=lambda c: (-review_game.scaled_gap(c["eval"]), -float(c["eval"]["gap"])),
    )
    out.append("<div id='disagreements-sec'>")
    if big_all:
        rows_d = []
        for c in big_all:
            e = c["eval"]
            sc = review_game.scaled_gap(e)
            best = e["options"][0]
            you = next(r for r in e["options"] if r["is_human"])
            st_id = int(c["step"])
            href = f"#{fork_ids_by_step[st_id]}" if st_id in fork_ids_by_step else f"#t{c['turn']}"
            line_tag = " <span class='xs mute'>(sample line)</span>" if st_id in fork_ids_by_step else ""
            rows_d.append(
                f"<tr data-raw='{e['gap']:.6f}' data-scaled='{sc:.6f}'>"
                f"<td><a href='{href}'><b>T{c['turn']} {review_game.ar_name(c)}</b></a>{line_tag}</td>"
                f"<td>{html.escape(_clean_un_label(review_game.label(you['card'], you['text']), cards_by_name))}</td>"
                f"<td>{html.escape(_clean_un_label(review_game.label(best['card'], best['text']), cards_by_name))}</td>"
                f"<td class='n wrap'><span class='nw'>{e['you_win']:.1f}%</span> <span class='nw'>→ {e['best_win']:.1f}%</span></td>"
                f"<td class='n'>{e['gap']:.1f}</td><td class='n'><b>{sc:.1f}</b></td></tr>"
            )
        out.append(
            "<div class='card'><h3 style='margin-top:0'>Strongest disagreements (click to jump to sample line)</h3>"
            "<div class='tbl-wrap'><table id='disagreements'><thead><tr><th>When</th><th>You played</th><th>Model prefers</th>"
            "<th class='n'>Win %</th><th class='n sort-th' data-sort='raw'>Raw gap</th>"
            "<th class='n sort-th active' data-sort='scaled'>50%-eq ▾</th></tr></thead><tbody>"
            + "".join(rows_d)
            + "</tbody></table></div></div>"
        )
    out.append("</div>")

    # 3. Luck Audit (preserved!)
    if luck:
        out.append(f"<div id='luck-sec' class='card'>{review_game.luck_html(luck, side, doc['pbp_chunks'], opp_luck=opp_luck)}</div>")

    # 3b. Model games on the player's seed (single-player AI games)
    games = doc.get("games")
    if games and not games.get("skipped"):
        out.append(f"<div class='card'>{review_game.games_html(games, side)}</div>")

    # 4. Turn-by-Turn Deep Dives
    for td in turns:
        t = td["turn"]
        act = td["actual"]
        bs = act["board_start"]
        be = act["board_end"]
        luck_t = td.get("luck")
        my_l_tot = float(luck_t.get("total_with_reveal", luck_t["total_own"])) if luck_t else float("nan")
        opp_lt_row = opp_luck_by_turn.get(t)
        if opp_lt_row is not None and not math.isnan(my_l_tot):
            opp_l_tot = float(opp_lt_row.get("total_with_reveal", opp_lt_row["total_own"]))
            l_tot = (my_l_tot - opp_l_tot) / 2.0
            l_tip = (
                f" title='{html.escape(f'Your view ({side}): {_fmt_signed(my_l_tot)} · {opp_side} view: {_fmt_signed(opp_l_tot)} · Net: {_fmt_signed(l_tot)}')}'"
            )
            l_lbl = "Luck (net)"
        else:
            l_tot = my_l_tot
            l_tip = ""
            l_lbl = "Luck"
        l_cls = "pos" if l_tot >= 2.0 else ("neg" if l_tot <= -2.0 else "mute")

        out.append(f"<section id='t{t}' class='turn-sec'>")
        # Turn header bar
        reg_pills = "".join(
            f"<span class='pill {'reg-sc' if r in td['scoring_regions'] else 'reg'}'>{html.escape(r)}</span>"
            for r in td["active_regions"]
        )
        out.append(
            f"<div class='turn-hdr'><h2>Turn {t}</h2>"
            f"<div class='turn-meta'>{reg_pills}"
            f"<span class='pill'>VP {bs['vp']:+d} → {be['vp']:+d}</span>"
            f"<span class='pill'>DEFCON {bs['defcon']} → {be['defcon']}</span>"
            f"<span class='pill'>China: {bs['china']['holder']}</span>"
            + (f"<span class='pill'{l_tip}>{l_lbl} <span class='{l_cls}'>{_fmt_signed(l_tot)}</span></span>" if luck_t else "")
            + "</div></div>"
        )

        # Hands bar (once per turn!)
        held_ids = set() if be.get("terminal") else {int(c["id"]) for c in act["held_cards"]}
        spaced_names = set(act["spaced_cards"].get(side, []))
        my_chips = []
        for c in bs["my_hand"]:
            tag = "held" if int(c["id"]) in held_ids else ("spaced" if c["name"] in spaced_names else "")
            my_chips.append(_chip_html(c, cards, tag=tag))
        opp_chips = [_chip_html(c, cards, muted=True) for c in bs["opp_hand"]]
        out.append(
            "<div class='hands-box'>"
            f"<div class='hand-row'><span class='hand-lbl'>Your hand</span>{''.join(my_chips)}</div>"
            f"<div class='hand-row'><span class='hand-lbl' title='Actual hand used in the model lines below (hidden from both models during play)'>{opp_side} hand</span>{''.join(opp_chips)}</div>"
            "</div>"
        )

        # Starting Context: Active Regions ONLY + collapsed quiet regions
        touched_all: Set[str] = set(act["countries_touched"])
        for ml in td["model_lines"]:
            touched_all.update(ml["countries_touched"])
        if td["active_regions"]:
            boxes = "".join(
                _render_region_box(r, bs, countries, r in td["scoring_regions"], touched_all)
                for r in td["active_regions"]
            )
            out.append(f"<div class='reg-strip'>{boxes}</div>")
        quiet_summary = ", ".join(
            f"{r} ({bs['regions'][r]['us_bg']}-{bs['regions'][r]['us_c']}/{bs['regions'][r]['ussr_bg']}-{bs['regions'][r]['ussr_c']}, {_plain_net_vp(int(bs['regions'][r]['vp']))})"
            for r in td["quiet_regions"]
        )
        quiet_lbl = (
            f"Quiet this turn: {quiet_summary} — show all 6 regions"
            if quiet_summary
            else "Show full 6-region starting board"
        )
        out.append(f"<details><summary>{html.escape(quiet_lbl)}</summary>{_render_full_board_table(bs, countries)}</details>")

        # Side-by-side: Actual Turn vs Model Turn Sample Line(s)
        act_meta = _build_run_timeline(
            f"t{t}-a", bs, act["plays"], td["active_regions"], countries_ordered, cid_by_name, by_region, board_runs
        )
        act_plays_html = _render_play_list(act["plays"], side, cards, cards_by_name, fork_ids_by_step, is_actual=True, meta_by_obj=act_meta)
        tab_btns: List[str] = []
        tab_panes: List[str] = []
        for idx_m, ml in enumerate(td["model_lines"]):
            active_cls = " active" if idx_m == 0 else ""
            pid = f"t{t}-ml-{idx_m}"
            tab_btns.append(
                f"<button type='button' class='tab-btn{active_cls}' data-tab-group='t{t}' data-tab-target='{pid}'>"
                f"{html.escape(ml['label'])} ({_fmt_pct(ml['eot_win'])})</button>"
            )
            ml_meta = _build_run_timeline(
                f"t{t}-m{idx_m}", ml["board_start"], ml["plays"], td["active_regions"], countries_ordered, cid_by_name, by_region, board_runs
            )
            m_plays_html = _render_play_list(ml["plays"], side, cards, cards_by_name, {}, is_actual=False, meta_by_obj=ml_meta)
            cal_html = _render_calibration_pills(ml["calibration"], ml["kind"])
            tab_panes.append(
                f"<div id='{pid}' class='tab-pane{active_cls}' data-tab-group='t{t}'>"
                f"<div class='xs mute' style='margin-bottom:5px'>{html.escape(ml['subtitle'])}</div>"
                f"{cal_html}<div class='play-list'>{m_plays_html}</div></div>"
            )

        out.append(
            "<div class='split'>"
            "<div class='col-card'>"
            f"<div class='col-head'><span class='col-title'>What actually happened (Turn {t})</span>"
            f"<span class='xs mute'>EoT Win%: <b>{_fmt_pct(act['eot_win'])}</b></span></div>"
            f"<div class='play-list'>{act_plays_html}</div>"
            "</div>"
            "<div class='col-card model-col'>"
            f"<div class='col-head'><span class='col-title'>How the model played Turn {t}</span>"
            f"<div class='tabs'>{''.join(tab_btns)}</div></div>"
            f"{''.join(tab_panes)}"
            "</div></div>"
        )

        # End-of-Turn Head-to-Head Comparison Strip (Active regions only!)
        out.append(
            _render_outcome_comparison(
                act["board_end"],
                act["held_cards"],
                act["spaced_cards"].get(side, []),
                act["eot_win"],
                [(ml["label"], ml) for ml in td["model_lines"]],
                td["active_regions"],
                side,
                countries,
                title=f"End of Turn {t}: head-to-head comparison (active regions with differences)",
                cards=cards,
            )
        )

        # Mid-Turn Disagreement Sample Continuations!
        for fk_idx, fk in enumerate(td["forks"]):
            ml = fk["model_line"]
            sc_note = f" · {fk['scaled_gap']:.1f} scaled" if abs(fk["scaled_gap"] - fk["gap"]) >= 0.8 else ""
            pr_note = f" (prior {fk['prior_pct']:.0f}% #{fk['prior_rank']})" if fk.get("prior_pct") is not None else ""
            rem_my = "".join(_chip_html(c, cards) for c in fk["my_rem_hand"])
            rem_opp = "".join(_chip_html(c, cards, muted=True) for c in fk["opp_rem_hand"])

            fk_meta = _build_run_timeline(
                f"t{t}-f{fk_idx}", ml["board_start"], ml["plays"], fk["active_regions"] or td["active_regions"],
                countries_ordered, cid_by_name, by_region, board_runs,
            )
            mod_rem_html = _render_play_list(ml["plays"], side, cards, cards_by_name, {}, is_actual=False, meta_by_obj=fk_meta)
            cal_html = _render_calibration_pills(ml["calibration"], "matched")

            # Collapsible candidate table + dice table for this fork
            cand_inner = _clean_options_html(fk["eval"], cards_by_name)
            if fk.get("dice_table"):
                cand_inner += review_game.dice_html(fk["dice_table"], fk["chunk"])

            fork_cmp = _render_outcome_comparison(
                fk["actual_end"],
                fk["actual_held"],
                act["spaced_cards"].get(side, []),
                fk["actual_eot_win"],
                [(f"Model from {fk['ar_label']}", ml)],
                fk["active_regions"],
                side,
                countries,
                title=f"Rest of Turn {t} from {fk['ar_label']}: where each line ended up",
                cards=cards,
            )

            you_lbl_clean = _clean_un_label(fk["you_label"], cards_by_name)
            mod_lbl_clean = _clean_un_label(fk["model_label"], cards_by_name)
            out.append(
                f"<div class='fork-card' id='{fk['id']}'>"
                f"<div class='fork-hdr'><span class='fork-title'>Mid-turn divergence · Turn {t} {html.escape(fk['ar_label'])}</span>"
                f"<span class='pill warn'>+{fk['gap']:.1f}% raw{sc_note}</span></div>"
                f"<div class='fork-vs'>"
                f"<div><span class='xs mute'>YOU PLAYED ({fk['you_win']:.1f}%)</span><br><b>{html.escape(you_lbl_clean)}</b></div>"
                f"<div><span class='xs mute'>MODEL PREFERS ({fk['best_win']:.1f}%{pr_note})</span><br><b>{html.escape(mod_lbl_clean)}</b></div>"
                f"</div>"
                f"<details><summary>Show all evaluated candidates &amp; dice table for {html.escape(fk['ar_label'])}</summary>{cand_inner}</details>"
                f"<div class='hands-box' style='margin:6px 0'>"
                f"<div class='hand-row'><span class='hand-lbl'>Your hand</span>{rem_my or '<span class=mute>—</span>'}</div>"
                f"<div class='hand-row'><span class='hand-lbl'>{opp_side} rem.</span>{rem_opp or '<span class=mute>—</span>'}</div>"
                f"</div>"
                f"<div class='col-card model-col' style='margin-top:8px'>"
                f"<div class='col-head'><span class='col-title'>Sample line from model's move</span>"
                f"<span class='xs mute'>EoT Win%: <b>{_fmt_pct(ml['eot_win'])}</b> (actual {_fmt_pct(fk['actual_eot_win'])}) · <a href='#t{t}'>↑ Turn {t}</a></span></div>"
                f"{cal_html}<div class='play-list'>{mod_rem_html}</div></div>"
                f"{fork_cmp}"
                f"</div>"
            )

        out.append("</section>")

    # Final board (collapsible / clean)
    out.append(
        "<div class='card' style='margin-top:24px'><details><summary><b>Final board (all 6 regions)</b></summary>"
        + _render_full_board_table(turns[-1]["actual"]["board_end"], countries)
        + "</details></div>"
    )

    # Compact board-state payload for 1-click inline Region Board Inspector on any play
    countries_js = [
        [
            str(c["name"]),
            REGION_ORDER.index(str(c["region"])),
            int(c["stability"]),
            1 if c["battleground"] else 0,
            1 if c.get("superpower_adjacent") == "USA" else (2 if c.get("superpower_adjacent") == "USSR" else 0),
        ]
        for c in countries_ordered
    ]
    board_payload = json.dumps(
        dict(regions=REGION_ORDER, countries=countries_js, runs=board_runs),
        separators=(",", ":"),
    ).replace("</", "<\\/")
    out.append(f"<script id='board-data' type='application/json'>{board_payload}</script>")

    # Interactive JS: tabs + sortable disagreements + 1-click inline Region Board Inspector
    inspector_js = """
(function(){
  const thBtn=document.getElementById('theme-toggle');
  if(thBtn){
    const syncTheme=()=>{
      const light=document.documentElement.dataset.theme==='light';
      thBtn.textContent=light?'☾ Dark':'☀ Light';
      thBtn.setAttribute('aria-pressed',light?'true':'false');
      const m=document.querySelector('meta[name=theme-color]');
      if(m)m.content=light?'#fafbfd':'#0b1220';
    };
    syncTheme();
    thBtn.addEventListener('click',()=>{
      const nextLight=document.documentElement.dataset.theme!=='light';
      if(nextLight)document.documentElement.dataset.theme='light';
      else delete document.documentElement.dataset.theme;
      try{localStorage.setItem('ts.review.theme',nextLight?'light':'dark');}catch(e){}
      syncTheme();
    });
  }
  document.querySelectorAll('.tab-btn').forEach(btn=>btn.addEventListener('click',()=>{
    const grp=btn.dataset.tabGroup,tgt=btn.dataset.tabTarget;
    document.querySelectorAll(`.tab-btn[data-tab-group='${grp}']`).forEach(b=>b.classList.toggle('active',b===btn));
    document.querySelectorAll(`.tab-pane[data-tab-group='${grp}']`).forEach(p=>p.classList.toggle('active',p.id===tgt));
  }));
  const t=document.getElementById('disagreements');
  if(t){
    const hs=t.querySelectorAll('th.sort-th'),tb=t.tBodies[0];
    hs.forEach(h=>h.addEventListener('click',()=>{
      const k=h.dataset.sort;
      [...tb.rows].sort((a,b)=>parseFloat(b.dataset[k])-parseFloat(a.dataset[k])).forEach(r=>tb.appendChild(r));
      hs.forEach(x=>{const on=x===h;x.classList.toggle('active',on);x.textContent=x.textContent.replace(/ ▾$/,'')+(on?' ▾':'');});
    }));
  }
  const el=document.getElementById('board-data');
  if(!el)return;
  const BD=JSON.parse(el.textContent);
  const PTS=[[3,7,999],[3,7,9],[3,5,7],[1,4,6],[1,3,5],[2,5,6]];
  const esc=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const fmtSigned=v=>(v>0?'+':'')+v;
  const fmtPair=(u,r)=>(u&&r)?`<span class="cnt"><span class="u">${u}</span>/<span class="r">${r}</span></span>`:(u?`<span class="u">${u}</span>`:(r?`<span class="r">${r}</span>`:'<span class="z">0</span>'));
  const fmtUR=(u,r)=>`<span class="cnt">${u?`<span class="u">${u}</span>`:'<span class="z">0</span>'}/${r?`<span class="r">${r}</span>`:'<span class="z">0</span>'}</span>`;
  const fmtCounts=x=>`<span class="cnt"><span class="u">${x.ubg}-${x.uc}</span>/<span class="r">${x.rbg}-${x.rc}</span></span>`;
  const fmtNet=v=>Math.abs(v)>=500?(v>0?'<span class="u">US wins</span>':'<span class="r">USSR wins</span>'):(v===0?'<span class="mute">even</span>':(v>0?`<span class="u">+${v} US</span>`:`<span class="r">+${-v} USSR</span>`));
  const fmtPlainNet=v=>Math.abs(v)>=500?(v>0?'US wins':'USSR wins'):(v===0?'even':(v>0?`+${v} US`:`+${-v} USSR`));
  const fmtStanding=x=>`<span class="cnt"><span class="${x.usSt==='None'?'z':'u'}">${x.usSt}</span>/<span class="${x.suSt==='None'?'z':'r'}">${x.suSt}</span></span>`;

  function stateAt(runId,stepIdx){
    const run=BD.runs[runId];
    const us=new Int16Array(BD.countries.length),su=new Int16Array(BD.countries.length);
    for(const [cid,u,r] of run.start){us[cid]=u;su[cid]=r;}
    let prevShuttle=0,prevForm=0;
    for(let i=0;i<stepIdx;i++){
      for(const [cid,_u0,_r0,u1,r1] of run.steps[i][0]){us[cid]=u1;su[cid]=r1;}
      prevShuttle=run.steps[i][3];prevForm=run.steps[i][4];
    }
    const usBefore=new Int16Array(us),suBefore=new Int16Array(su);
    const step=run.steps[stepIdx];
    const chgMap=new Map();
    for(const [cid,u0,r0,u1,r1] of step[0]){us[cid]=u1;su[cid]=r1;chgMap.set(cid,[u0,r0,u1,r1]);}
    return {run,usBefore,suBefore,us,su,chgMap,tracks:step[1],label:step[2],shuttle:step[3],formosan:step[4],prevShuttle,prevForm};
  }

  function evalReg(us,su,ri,shuttle,formosan){
    let uc=0,rc=0,ubg=0,rbg=0,uadj=0,radj=0,totBg=0;
    for(let cid=0;cid<BD.countries.length;cid++){
      const c=BD.countries[cid];
      if(c[1]!==ri)continue;
      const u=us[cid],r=su[cid],st=c[2];
      let bg=c[3]===1;
      if(ri===1&&formosan&&c[0]==='Taiwan'&&u-r>=st)bg=true;
      if(bg)totBg++;
      if(u-r>=st){uc++;if(bg)ubg++;if(c[4]===2)uadj++;}
      else if(r-u>=st){rc++;if(bg)rbg++;if(c[4]===1)radj++;}
    }
    const sh=shuttle&&(ri===1||ri===2)&&rbg>0;
    const erbg=sh?rbg-1:rbg,erc=sh?rc-1:rc;
    const stOf=(mc,oc,mb,ob)=>mc===0?'None':(mb===totBg&&mc>oc?'Ctrl':(mb>ob&&mc>oc&&mc>mb?'Dom':'Pres'));
    const usSt=stOf(uc,erc,ubg,erbg),suSt=stOf(erc,uc,erbg,ubg);
    const [pv,dv,cv]=PTS[ri];
    const pts={None:0,Pres:pv,Dom:dv,Ctrl:cv};
    const vp=(pts[usSt]+ubg+uadj)-(pts[suSt]+erbg+radj);
    return {suSt,usSt,rbg,ubg,rc,uc,vp,sh};
  }

  function renderRegionSection(st,ri){
    const rb=evalReg(st.usBefore,st.suBefore,ri,st.prevShuttle,st.prevForm);
    const ra=evalReg(st.us,st.su,ri,st.shuttle,st.formosan);
    const bgs=[],nonBgs=[];
    for(let cid=0;cid<BD.countries.length;cid++){
      const c=BD.countries[cid];
      if(c[1]!==ri)continue;
      const u=st.us[cid],r=st.su[cid],stb=c[2],bg=c[3]===1||(ri===1&&st.formosan&&c[0]==='Taiwan'&&u-r>=stb);
      const chg=st.chgMap.get(cid);
      if(!bg&&u===0&&r===0&&!chg)continue;
      const ctrl=u-r>=stb?'us':(r-u>=stb?'ussr':(u===0&&r===0?'empty':''));
      let infHtml;
      if(chg){
        const [u0,r0,u1,r1]=chg;
        const needPair=u1<u0||r1<r0||(u0>0&&r0>0)||(u1>0&&r1>0)||(u0>0&&r1>0)||(r0>0&&u1>0);
        infHtml=needPair?`<span class="cnt">${fmtUR(u0,r0)}→${fmtUR(u1,r1)}</span>`:(r1>r0?`<span class="r">${r0}→${r1}</span>`:`<span class="u">${u0}→${u1}</span>`);
      }else{
        infHtml=fmtPair(u,r);
      }
      const cls=`rc ${ctrl}${chg?' chg':''}`;
      const nm=bg?`<b>${esc(c[0])}</b>`:esc(c[0]);
      const ctrlTxt=ctrl==='us'?'US ctrl':(ctrl==='ussr'?'USSR ctrl':'uncontrolled');
      const chip=`<span class="${cls}" title="Stability ${stb} · ${ctrlTxt}">${nm} ${infHtml}</span>`;
      (bg?bgs:nonBgs).push(chip);
    }
    const cntChg=rb.ubg!==ra.ubg||rb.uc!==ra.uc||rb.rbg!==ra.rbg||rb.rc!==ra.rc;
    const stChg=rb.usSt!==ra.usSt||rb.suSt!==ra.suSt||rb.vp!==ra.vp;
    const cntTxt=cntChg?`${fmtCounts(rb)} → ${fmtCounts(ra)}`:fmtCounts(ra);
    const chgNote=stChg?` <span class="mute xs">(was ${rb.usSt}/${rb.suSt}, ${fmtPlainNet(rb.vp)})</span>`:'';
    const shNote=ra.sh?' <span class="xs mute">· Shuttle Diplomacy</span>':'';
    return `<div class="rp-sec"><div class="rp-rhead"><span><b>${esc(BD.regions[ri])}</b> ${cntTxt} · ${fmtStanding(ra)} · ${fmtNet(ra.vp)}${shNote}${chgNote}</span></div>`
      +`<div class="rp-line"><span class="rp-lbl">BG</span>${bgs.join('')}</div>`
      +`<div class="rp-line"><span class="rp-lbl">Non-BG</span>${nonBgs.join('')||'<span class="mute xs">none</span>'}</div></div>`;
  }

  function renderPopover(pop,runId,stepIdx,regIdx,scope){
    const st=stateAt(runId,stepIdx);
    const [vp,defcon,sr,su,ch]=st.tracks;
    let regList=[regIdx];
    if(scope==='active'){
      regList=[regIdx,...st.run.active.filter(r=>r!==regIdx)];
    }else if(scope==='all'){
      regList=[regIdx,...[0,1,2,3,4,5].filter(r=>r!==regIdx)];
    }
    const body=regList.map(ri=>renderRegionSection(st,ri)).join('');
    const actBtn=scope==='active'
      ?`<button type="button" class="rp-btn" data-scope="one">Only ${esc(BD.regions[regIdx])}</button>`
      :`<button type="button" class="rp-btn" data-scope="active">Show all active regions (${st.run.active.length})</button>`;
    const allBtn=scope==='all'
      ?''
      :`<button type="button" class="rp-btn" data-scope="all">All 6 regions</button>`;
    pop.innerHTML=`<div class="rp-hdr"><span class="rp-title">Board after ${esc(st.label)}</span>`
      +`<span class="rp-tracks">VP <b>${fmtSigned(vp)}</b> · DEFCON <b>${defcon}</b> · Space <span class="u">U${su}</span>/<span class="r">R${sr}</span> · China ${esc(ch)}</span></div>`
      +body+`<div class="rp-foot">${actBtn}${allBtn}<button type="button" class="rp-btn" data-scope="close">Close</button></div>`;
    pop.querySelectorAll('.rp-btn').forEach(b=>b.addEventListener('click',()=>{
      const sc=b.dataset.scope;
      if(sc==='close'){
        const owner=pop._ownerBtn;
        if(owner){owner.classList.remove('open');const c=owner.querySelector('.caret');if(c)c.textContent='▾';}
        pop.remove();
        return;
      }
      renderPopover(pop,runId,stepIdx,regIdx,sc);
    }));
  }

  document.addEventListener('click',ev=>{
    const btn=ev.target.closest('.reg-pill');
    if(!btn)return;
    const row=btn.closest('.reg-row');
    const existing=row.nextElementSibling&&row.nextElementSibling.classList.contains('reg-pop')?row.nextElementSibling:null;
    const wasOpen=btn.classList.contains('open');
    row.querySelectorAll('.reg-pill.open').forEach(b=>{b.classList.remove('open');const c=b.querySelector('.caret');if(c)c.textContent='▾';});
    if(existing)existing.remove();
    if(wasOpen)return;
    btn.classList.add('open');
    const c=btn.querySelector('.caret');if(c)c.textContent='▴';
    const pop=document.createElement('div');
    pop.className='reg-pop';
    pop._ownerBtn=btn;
    row.insertAdjacentElement('afterend',pop);
    renderPopover(pop,btn.dataset.run,parseInt(btn.dataset.step,10),parseInt(btn.dataset.reg,10),'one');
  });
})();
"""
    out.append(f"<script>{inspector_js}</script></body></html>")
    return "".join(out)


def ensure_opp_luck(
    doc: Dict[str, Any],
    src: pathlib.Path,
    opp_pbp_path: Optional[pathlib.Path] = None,
) -> bool:
    """Populate `doc['opp_luck']` from `--opp-pbp` or sibling online review dir if absent.

    Returns True when `doc` was modified so callers can persist the upgraded JSON.
    """
    if doc.get("opp_luck") is not None and opp_pbp_path is None:
        return False
    cand = opp_pbp_path
    if cand is None:
        room = (doc.get("meta") or {}).get("room")
        opp_side = doc.get("opp_side") or _other_side(str(doc.get("side") or ""))
        if room and opp_side:
            p = src.parent.parent / f"online_{room}_{opp_side}" / "play_by_play.json"
            if p.exists():
                cand = p
    if cand is None or not cand.exists():
        return False
    opp_pbp = json.load(open(cand))
    opp_luck = opp_pbp.get("luck")
    if not opp_luck:
        return False
    doc["opp_luck"] = opp_luck
    doc["has_opp_pbp"] = True
    return True


def main() -> None:
    ap = argparse.ArgumentParser(description="Generate human-friendly turn-line & mid-turn disagreement review report.")
    ap.add_argument("pbp_json", type=pathlib.Path, help="Path to existing play_by_play.json (or narrative_report.json with --rerender)")
    ap.add_argument("--opp-pbp", type=pathlib.Path, help="Optional opponent play_by_play.json for blunder-matched opponent")
    ap.add_argument("--turns", help="Optional comma-separated turns to simulate (e.g. 1,4,5)")
    ap.add_argument("--rerender", action="store_true", help="Re-render HTML from existing narrative_report.json")
    ap.add_argument("--out", type=pathlib.Path, help="Output HTML path (default: sibling play_by_play.html)")
    ap.add_argument("--json-out", type=pathlib.Path, help="Output narrative JSON path (default: sibling narrative_report.json)")
    ap.add_argument("--upload", action="store_true", help="Upload the rendered HTML review to the play relay (online games only)")
    ap.add_argument("--no-notify", action="store_true", help="With --upload, skip sending 'Game review ready' notifications")
    ap.add_argument("--room", help="Online room ID override for --upload (defaults to meta.room)")
    ap.add_argument("--relay", help=f"Play relay base URL (default: TS_PLAY_ENDPOINT or {fetch_online_game.DEFAULT_PLAY_RELAY})")
    ap.add_argument("--token", help=f"Bearer token for upload (default: TS_PLAY_INDEX_TOKEN or {fetch_online_game.DEFAULT_TOKEN_PATH})")
    a = ap.parse_args()

    cards, countries = load_cards_and_map()
    if a.rerender:
        src = a.pbp_json
        doc = json.load(open(src))
        if ensure_opp_luck(doc, src, a.opp_pbp):
            src.write_text(json.dumps(doc, default=str), encoding="utf-8")
        out_html = a.out or (src.parent / "play_by_play.html")
        out_html.write_text(render_narrative_html(doc, cards, countries), encoding="utf-8")
        print(f"REPORT {out_html} ({out_html.stat().st_size / 1024:.1f} KB)")
    else:
        turns_filter = {int(x) for x in a.turns.split(",")} if a.turns else None
        doc = build_narrative_data(a.pbp_json, opp_pbp_path=a.opp_pbp, turns_filter=turns_filter)
        out_html = a.out or (a.pbp_json.parent / "play_by_play.html")
        out_json = a.json_out or (a.pbp_json.parent / "narrative_report.json")
        out_json.write_text(json.dumps(doc, default=str), encoding="utf-8")
        out_html.write_text(render_narrative_html(doc, cards, countries), encoding="utf-8")
        print(f"JSON   {out_json}")
        print(f"REPORT {out_html} ({out_html.stat().st_size / 1024:.1f} KB)")

    if a.upload:
        room = a.room or doc["meta"].get("room")
        if not room:
            sys.exit("narrative_report: --upload requires an online room (pass --room <room-id> if meta.room is absent)")
        res = fetch_online_game.upload_review(
            room, doc["side"], out_html, relay=a.relay, token=a.token, notify=not a.no_notify
        )
        print(f"UPLOADED {room} {doc['side']} -> {res.get('reviews')}")


if __name__ == "__main__":
    main()

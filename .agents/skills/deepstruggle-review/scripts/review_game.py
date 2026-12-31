#!/usr/bin/env python3
"""A turn-by-turn review of a human's Deep Struggle game, from that human's side of the table.

Run from the repo root, with PYTHONPATH=.:build/release:

    review_game.py GAME [--side USSR|US] [--model m.pt] [--turns 1,2] [--model-games 24]
    review_game.py --latest --side USSR|US
    review_game.py --room <room-id> --side USSR|US

GAME can be:
  - A two-player play.html / workbench online URL (?room=<room>&seat=<secret>[&invite=...]),
    a direct play-relay URL (/rooms/<room>?seat=<secret>), or a saved RoomSnapshot JSON;
  - A two-player downloaded replay (ts_workbench_online_<room>_<side>.tslog.json);
  - The workbench's *Download record* (ts-game-*.json, preferred for games vs AI); or
  - An *Export Replay* (ts_workbench_*.tslog.json).

Writes reviews/<id>/play_by_play.html and play_by_play.json.

For every choice the human made: the board, the hand, what they did, what the strongest rated model's
search would do, and for coups and realignments the win chance after each possible roll. A choice is
a whole line ("this card, to do this"), up to the first thing the human doesn't control. Worlds redeal
what the human couldn't see, so nothing here reads the other hand.

Then the same seed is played start to finish by models, the reviewer on the human's side and the human's
real opponent on the other (model_games.py), with two of those games laid out like the review.
"""
from __future__ import annotations

import argparse
import hashlib
import html
import json
import math
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import fetch_online_game
import luck_audit
import model_games
import ts_engine as ts
from ai.eval.replay_critic import load_actions, verify
from bindings.action_encoder import ActionEncoder
from tools.lib import engine_behaviour, leaderboard
from tools.lib.engine_fingerprint import fingerprint
from tools.lib.game_step import drain_chance, step_checked
from tools.lib.player_agent import load_agent
from turn_search import DEFAULT_PLAY, Line, TurnSearch, hidden_cards

HF = "https://huggingface.co/mihaild/deepstruggle/resolve/main/"
REGIONS = [("Europe", ts.Region.EUROPE), ("Asia", ts.Region.ASIA), ("Middle East", ts.Region.MIDDLE_EAST),
           ("Africa", ts.Region.AFRICA), ("Central America", ts.Region.CENTRAL_AMERICA),
           ("South America", ts.Region.SOUTH_AMERICA)]
TIE = 0.5          # win-percentage points: below this, two lines are the same choice as far as this can tell
BIG_GAP = 3.0      # raw gaps at least this big are listed at the top of the report
BIG_SCALED = 6.0   # score-adjusted (50%-eq log-odds) gaps at least this big (when >= TIE and >= 2*SE) are listed too
LOGIT_CLAMP = 0.005  # clamp [0.5%, 99.5%] so log-odds stays finite near 0% and 100%


def logit_diff(a_pct: float, b_pct: float) -> float:
    """Log-odds difference (a - b) scaled by 25 so it equals raw percentage points near 50%."""
    pa = max(LOGIT_CLAMP, min(1.0 - LOGIT_CLAMP, a_pct / 100.0))
    pb = max(LOGIT_CLAMP, min(1.0 - LOGIT_CLAMP, b_pct / 100.0))
    return 25.0 * (math.log(pa / (1.0 - pa)) - math.log(pb / (1.0 - pb)))


def scaled_gap(e: Dict[str, Any]) -> float:
    """Score-adjusted gap (50%-equivalent log-odds points); falls back for older JSON files."""
    if "scaled_gap" in e and e["scaled_gap"] is not None:
        return float(e["scaled_gap"])
    return max(0.0, logit_diff(float(e["best_win"]), float(e["you_win"])))


def is_big(e: Dict[str, Any]) -> bool:
    """Worth flagging at the top of the report: big raw gap, or big score-adjusted gap clear of noise."""
    gap = float(e["gap"])
    if gap >= BIG_GAP:
        return True
    if gap < TIE:
        return False
    se = e["options"][0].get("se") if e.get("options") else None
    if se is not None and se > 0 and gap < 2.0 * float(se):
        return False
    return scaled_gap(e) >= BIG_SCALED


def fail(msg: str) -> None:
    sys.exit(f"review_game: {msg}")


def fetch(url: str, dest: pathlib.Path) -> pathlib.Path:
    if dest.exists():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(url, timeout=600) as r:
        data = r.read()
    dest.write_bytes(data)
    return dest


def sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def strongest_model() -> Dict[str, Any]:
    """The top rated player with published weights on this engine's leaderboard epoch, and those weights."""
    board = leaderboard.load()
    have = engine_behaviour.measure()
    epoch = next((n for n in reversed(list(board.epochs))
                  if any(not leaderboard.behaviour_mismatch(b, have) for b in leaderboard.epoch_behaviours(board.epochs[n]))), None)
    note = ""
    if epoch is None:
        epoch = list(board.epochs)[-1]
        note = f"no leaderboard epoch matches this engine exactly, so this uses the latest, {epoch}"
    fit = leaderboard.fit_epoch(board, epoch)
    for rating in sorted(fit.ratings, key=lambda r: -r.elo):
        net_name = board.players[rating.player]["network"]
        net = board.networks[net_name]
        if not net.get("hf"):
            continue
        path = fetch(HF + urllib.parse.quote(net["hf"], safe="/()@,."),
                     pathlib.Path("reviews/models") / hashlib.sha256(net["hf"].encode()).hexdigest()[:12] / "m.pt")
        if sha256(path) != net["sha256"]:
            fail(f"the download of {net_name} doesn't match the hash in the leaderboard")
        return dict(path=str(path), label=net_name, epoch=epoch, elo=rating.elo, se=rating.se, player=rating.player, note=note,
                    inference=board.players[rating.player].get("inference") or {})
    fail(f"no rated player in epoch {epoch} has published weights. Pass --model.")
    raise AssertionError


def newer_networks() -> List[str]:
    """Networks on GitHub's leaderboard (origin/main, as last fetched) that this checkout's doesn't have.

    The review uses the checkout's leaderboard, which matches the game's build: a network trained since then
    may need newer code than the game's engine to run. So these are reported, not used."""
    try:
        theirs = json.loads(subprocess.run(["git", "show", "origin/main:leaderboard/networks.json"], capture_output=True,
                                           text=True, check=True).stdout)
        ours = json.loads(pathlib.Path("leaderboard/networks.json").read_text())
    except (subprocess.CalledProcessError, OSError, ValueError):
        return []
    names = lambda d: set(d) if isinstance(d, dict) else {n.get("name") for n in d if isinstance(n, dict)}
    return sorted(names(theirs) - names(ours))


def network_path(label: str) -> Optional[str]:
    """A leaderboard network's weights by its name, checked against the hash in the leaderboard; None if it isn't listed."""
    net = leaderboard.load().networks.get(label)
    if not net or not net.get("hf"):
        return None
    path = fetch(HF + urllib.parse.quote(net["hf"], safe="/()@,."),
                 pathlib.Path("reviews/models") / hashlib.sha256(net["hf"].encode()).hexdigest()[:12] / "m.pt")
    if sha256(path) != net["sha256"]:
        fail(f"the download of {label} doesn't match the hash in the leaderboard")
    return str(path)


def prepare(a: argparse.Namespace) -> Dict[str, Any]:
    """Turn a play.html URL, indexed room, relay snapshot, record, or export into a verified replay."""
    fp = fingerprint()
    meta: Dict[str, Any] = {"source": str(a.game or a.room or ("--latest" if a.latest else "")), "engine": fp, "online": bool(a.online)}

    allow_mismatch = bool(getattr(a, "allow_engine_mismatch", False))

    if getattr(a, "latest", False) or getattr(a, "room", None):
        try:
            replay_path, doc, snap = fetch_online_game.fetch_indexed_and_rebuild(
                room_id=getattr(a, "room", None),
                relay=getattr(a, "relay", None),
                token=getattr(a, "token", None),
                allow_engine_mismatch=allow_mismatch,
            )
        except Exception as exc:
            fail(str(exc))
            raise AssertionError
        a.online = True
        md = doc["metadata"]
        room = str(md["room"])
        side = a.side
        if side not in ("US", "USSR"):
            fail(f"fetched room {room} from the relay index (has both seats); pass --side US or --side USSR.")
        room_fp = md.get("room_engine_fingerprint")
        fp_note = f" on engine {fp[:12]}… (room started on {str(room_fp)[:12]}…)" if room_fp else ""
        meta.update(
            source=f"online:{room}",
            id=f"online_{room}_{side}",
            room=room,
            online=True,
            result=md.get("result"),
            undos=int(snap.get("rewinds") or 0),
            opponent=None,
            opponent_search=None,
            side=side,
            integrity=f"fetched room {room} from the play relay index and re-ran all {len(doc['steps'])} steps cleanly{fp_note}",
        )
        rd = pathlib.Path("reviews") / meta["id"]
        rd.mkdir(parents=True, exist_ok=True)
        meta["replay"] = str(rd / "game.tslog.json")
        json.dump(doc, open(meta["replay"], "w"))
        print(f"online room {room} (seed {md['seed']}, saved {replay_path}) -> reviewing {side}", flush=True)
        return meta

    if not a.game:
        fail("provide a game file/URL, or pass --latest / --room <room-id>")
        raise AssertionError

    if fetch_online_game.is_online_url(a.game):
        try:
            replay_path, doc, snap = fetch_online_game.fetch_and_rebuild(
                a.game, relay=getattr(a, "relay", None), allow_engine_mismatch=allow_mismatch
            )
        except Exception as exc:
            fail(str(exc))
            raise AssertionError
        a.online = True
        md = doc["metadata"]
        room = str(md["room"])
        side = a.side or md.get("seat_side")
        if side not in ("US", "USSR"):
            fail("couldn't tell which side to review from the online link. Pass --side US or --side USSR.")
        room_fp = md.get("room_engine_fingerprint")
        fp_note = f" on engine {fp[:12]}… (room started on {str(room_fp)[:12]}…)" if room_fp else ""
        meta.update(
            id=f"online_{room}_{side}",
            room=room,
            online=True,
            result=md.get("result"),
            undos=int(snap.get("rewinds") or 0),
            opponent=None,
            opponent_search=None,
            side=side,
            integrity=f"fetched room {room} from the play relay and re-ran all {len(doc['steps'])} steps cleanly{fp_note}",
        )
        rd = pathlib.Path("reviews") / meta["id"]
        rd.mkdir(parents=True, exist_ok=True)
        meta["replay"] = str(rd / "game.tslog.json")
        json.dump(doc, open(meta["replay"], "w"))
        print(f"online room {room} (seed {md['seed']}, saved {replay_path}) -> reviewing {side}", flush=True)
        return meta

    doc = json.load(open(a.game))
    if fetch_online_game.is_room_snapshot(doc):
        try:
            replay_path, rebuilt = fetch_online_game.rebuild_snapshot(doc, allow_engine_mismatch=allow_mismatch)
        except Exception as exc:
            fail(str(exc))
            raise AssertionError
        a.online = True
        md = rebuilt["metadata"]
        room = str(md["room"])
        side = a.side or md.get("seat_side")
        if side not in ("US", "USSR"):
            fail("RoomSnapshot doesn't identify a side. Pass --side US or --side USSR.")
        room_fp = md.get("room_engine_fingerprint")
        fp_note = f" on engine {fp[:12]}… (room started on {str(room_fp)[:12]}…)" if room_fp else ""
        meta.update(
            id=f"online_{room}_{side}",
            room=room,
            online=True,
            result=md.get("result"),
            undos=int(doc.get("rewinds") or 0),
            opponent=None,
            opponent_search=None,
            side=side,
            integrity=f"re-ran all {len(rebuilt['steps'])} wire steps from room {room} snapshot cleanly{fp_note}",
        )
        rd = pathlib.Path("reviews") / meta["id"]
        rd.mkdir(parents=True, exist_ok=True)
        meta["replay"] = str(rd / "game.tslog.json")
        json.dump(rebuilt, open(meta["replay"], "w"))
        print(f"online room {room} (seed {md['seed']}, saved {replay_path}) -> reviewing {side}", flush=True)
        return meta

    is_record = "log" in doc
    if not is_record and "steps" not in doc:
        fail(f"{a.game} is neither a record (ts-game-*.json), a play.html snapshot, nor an Export Replay")
    game_fp = doc["build"]["engine_fingerprint"] if is_record else doc["metadata"].get("engine_fingerprint")
    if game_fp and game_fp != fp:
        want = doc["build"]["commit"] if is_record else game_fp
        fail(f"this checkout's engine differs from the game's, so the replay isn't trustworthy. "
             f"Run setup_env.sh <repo> {want} first.")
    if is_record:
        s = doc["summary"]
        if s.get("loaded_position") or s.get("debug_overrides"):
            fail("this game started from a loaded position or used debug overrides, and the review "
                 "re-drives games from their seed, so it can't reproduce this one.")
        meta.update(id=doc["id"], result=doc["result"], undos=s.get("undos", 0))
        side = a.side or s.get("human_side")
        if side not in ("US", "USSR"):
            fail("the record doesn't show one human side (the human played both, or neither). Pass --side.")
        out = subprocess.run([sys.executable, "tools/game_stats.py", "verify", a.game, "--write-replays"],
                             capture_output=True, text=True)
        m = re.search(r"\bok\s+->\s+(\S+)", out.stdout)
        if not m:
            fail(f"the repo's verifier rejected this record:\n{out.stdout}{out.stderr}")
        meta["replay"] = m.group(1)
        meta["integrity"] = "the repo's verifier re-ran the game and its final state hash matched"
        models = doc.get("models", {})
        other = "US" if side == "USSR" else "USSR"
        entry = next((e for e in doc.get("settings", []) if e.get("auto") == other), None)
        if entry and entry.get("model") in models:
            meta["opponent"] = models[entry["model"]].get("label")
            meta["opponent_search"] = entry.get("search")
        else:
            meta["opponent"] = next(iter(models.values()), {}).get("label") if models else None
            meta["opponent_search"] = None
    else:
        md = doc["metadata"]
        detected_online, inferred_side, room_id = fetch_online_game.detect_online_replay(a.game, doc)
        if detected_online and not a.online:
            a.online = True
        meta["online"] = bool(a.online)
        if room_id:
            meta["room"] = room_id
        if md.get("start_position"):
            fail("this game started from a loaded position, so it can't be re-driven from its seed.")
        side = a.side or inferred_side
        if side not in ("US", "USSR"):
            fail("an Export Replay doesn't say which side the human played. Ask, then pass --side.")
        if room_id:
            review_id = f"online_{room_id}_{side}"
        else:
            base_hash = hashlib.sha256(json.dumps(md, sort_keys=True).encode()).hexdigest()[:16]
            review_id = f"{base_hash}_{side}"
        meta.update(id=review_id, result=md.get("result"))
        if detected_online:
            print(f"detected two-player online replay{f' (room {room_id})' if room_id else ''}, online=True, side={side}", flush=True)
        rd = pathlib.Path("reviews") / meta["id"]
        rd.mkdir(parents=True, exist_ok=True)
        st = ts.GameState()
        ts.Engine.init_game(st, int(md["seed"]))
        seat_people(st, a)
        drain_chance(st, context="start")
        for s_ in doc["steps"]:
            x = s_["action"]
            ma = ts.MicroAction(ts.DecisionType(x["decision_type"]), x["primary_id"], x["secondary_id"], x["flags"])
            x["flat_action_idx"] = int(ts.encode_micro_action(st, ma))
            step_checked(st, ma, context=f"step {s_['step_index']}")
            drain_chance(st, context="dice")
            got = ts.state_to_dict(st)
            same = all(k not in got or k in ("legal_actions", "event_tracks") or json.loads(json.dumps(got[k])) == v
                       for k, v in s_["state_snapshot"].items())
            if not same or x["flat_action_idx"] < 0:
                online_hint = " If this is a two-person online game (play.html), pass --online." if not a.online else ""
                fail(f"re-running the export stopped matching at step {s_['step_index']}. A forced die is the usual "
                     f"reason (an export doesn't record them). Use the Download record file instead.{online_hint}")
        meta["replay"] = str(rd / "game.tslog.json")
        json.dump(doc, open(meta["replay"], "w"))
        room_fp = md.get("room_engine_fingerprint")
        if room_fp:
            meta["integrity"] = (
                f"re-ran all {len(doc['steps'])} steps cleanly on engine {fp[:12]}… "
                f"(room started on {str(room_fp)[:12]}…)"
            )
        else:
            meta["integrity"] = f"re-ran all {len(doc['steps'])} steps; every full state matched the export"
        meta["opponent"] = None
        meta["opponent_search"] = None
    meta["side"] = side
    return meta


# ---- what the human could see ------------------------------------------------------------------

def public_view(st: ts.GameState, side: str) -> Dict[str, Any]:
    """The board and the human's own hand. The other hand is never read, so it can't reach a report."""
    d = ts.state_to_dict(st)
    regions = []
    for name, region in REGIONS:
        e = ts.Scoring.evaluate_region(st, region)
        regions.append(dict(region=name, ussr_bg=int(e.ussr_battlegrounds), us_bg=int(e.us_battlegrounds),
                            ussr_c=int(e.ussr_countries), us_c=int(e.us_countries),
                            ussr=str(e.ussr_status).split(".")[-1].title(), us=str(e.us_status).split(".")[-1].title(),
                            vp=int(e.net_delta)))
    return dict(vp=d["victory_points"], defcon=d["defcon"], space=d["space"], mil_ops=d["mil_ops"],
                china=d["china_card"], turn=d["turn"], ar=d["action_round"], regions=regions,
                influence={n: (c["us_influence"], c["ussr_influence"]) for n, c in d["countries"].items()},
                hand=[dict(id=c["id"], name=c["name"], ops=c["ops"]) for c in d["hands"][f"{side}_cards"]])


def changes(a: Dict[str, Any], b: Dict[str, Any]) -> List[str]:
    out = []
    for n, (us, ussr) in b["influence"].items():
        u0, r0 = a["influence"][n]
        if (us, ussr) != (u0, r0):
            parts = []
            if ussr != r0:
                parts.append(f"USSR {r0}→{ussr}")
            if us != u0:
                parts.append(f"US {u0}→{us}")
            out.append(f"{n}: " + ", ".join(parts))
    if a["vp"] != b["vp"]:
        out.append(f"VP {a['vp']:+d}→{b['vp']:+d}")
    if a["defcon"] != b["defcon"]:
        out.append(f"DEFCON {a['defcon']}→{b['defcon']}")
    if a["space"] != b["space"]:
        for k in ("USSR", "US"):
            if a["space"][k] != b["space"][k]:
                out.append(f"{k} space {a['space'][k]}→{b['space'][k]}")
    if a["china"] != b["china"]:
        out.append(f"China Card: {b['china']['holder']}" + ("" if b["china"]["playable"] else " (face down)"))
    return out


def die_text(st: ts.GameState) -> Optional[str]:
    r = ts.state_to_dict(st).get("die_roll") or {}
    if not r.get("roll1"):
        return None
    where = r.get("country_name") or r.get("card_name") or ""
    kind = str(r.get("type", "")).replace("_", " ").title()
    text = f"{kind} {where}: rolled {r['roll1']}"
    if r.get("type") == "REALIGNMENT":
        text = f"Realignment {where}: US rolled {r['roll1']} (total {r['total1']}), USSR rolled {r['roll2']} (total {r['total2']})"
    elif r.get("roll2"):
        text += f" vs {r['roll2']} (totals {r['total1']} and {r['total2']})"
    elif r.get("type") == "COUP":
        text += f" (total {r['total1']} vs defence {r['total2']})"
    if r.get("type") != "COUP" and r.get("success") is not None and not r.get("roll2"):
        text += ", succeeded" if r["success"] else ", failed"
    return text


# ---- words for a line ----------------------------------------------------------------------------

def describe(names: List[str], cards: Dict[int, Any], actor: str, untried: bool = False) -> Dict[str, Any]:
    """{card, text}: 'NATO', 'coup Italy'. Whether an event fires depends on who played the card."""
    card, stages, targets, mode, parts = None, [], [], None, []

    def flush() -> None:
        nonlocal targets, mode
        if mode or targets:
            parts.append(_mode_text(mode, targets))
        targets, mode = [], None

    for n in names:
        m = re.match(r"SelectCard #(\d+)", n)
        if m:
            if card is None:
                card = int(m.group(1))
            else:
                targets.append(cards[int(m.group(1))]["name"])
            continue
        m = re.match(r"Resolution: (\w+)", n)
        if m:
            flush()
            mode = m.group(1)
            stages.append(mode)
            continue
        m = re.search(r"#\d+ \((.*)\)", n)
        if m:
            targets.append(m.group(1))
        elif not n.startswith("CONFIRM_DONE"):
            targets.append(n)
    flush()
    tag = cards[card] if card else None
    text = ", then ".join(p for p in parts if p)
    if tag and tag["side"].upper() not in (actor, "NEUTRAL") and stages:
        if stages[0] == "EVENT":
            text = text.replace("event", f"{tag['side'].upper()} event first", 1)
            if len(stages) == 1 and untried:      # a line that wasn't played: the network plays on from here
                text += ", then Ops (the network's choice)"
        elif stages[0] != "SPACE":
            text += f", then {tag['side'].upper()} event fires"
    return dict(card=tag["name"] if tag else None, card_id=card, text=text)


def _mode_text(mode: Optional[str], targets: List[str]) -> str:
    counts: Dict[str, int] = {}
    for t in targets:
        counts[t] = counts.get(t, 0) + 1
    where = ", ".join(n if k == 1 else f"{n} ×{k}" for n, k in counts.items())
    if mode == "SPACE":
        return "Space Race"
    if mode == "EVENT":
        return f"event: {where}" if where else "event"
    if mode == "OPS_INFLUENCE":
        return f"influence: {where}" if where else "Ops for influence"
    if mode == "OPS_COUP":
        return f"coup {where}" if where else "coup"
    if mode == "OPS_REALIGN":
        return f"realign {where}" if where else "realign"
    return where


def label(card: Optional[str], text: str) -> str:
    return f"{card}: {text}" if card and text else (card or text or "—")


def merge(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Event-first and Ops-first of the same plan usually come out the same: show them once."""
    out: List[Dict[str, Any]] = []
    for r in sorted(rows, key=lambda x: -x["win"]):
        key = (r["card_id"], r["targets"])
        twin = next((o for o in out if o["key"] == key and abs(o["win"] - r["win"]) < TIE and o["text"] != r["text"]), None)
        if twin:
            twin["is_human"] = twin["is_human"] or r["is_human"]
            twin["model"] = twin["model"] or r["model"]
            twin["either"] = True
        else:
            r["key"] = key
            out.append(r)
    return out


def evaluate(search: TurnSearch, start: ts.GameState, actions: List[int], cards: Dict[int, Any], side: str, seed: int) -> Dict[str, Any]:
    lines = search.lines(start, actions, seed)
    human = next(ln for ln in lines if ln.is_human)
    rows = []
    for ln in lines:
        d = describe(ln.names, cards, side, untried=not ln.is_human)
        targets = tuple(sorted(n for n in ln.names if not n.startswith("Resolution") and not n.startswith("CONFIRM_DONE")))
        diff = ln.per_world - human.per_world if len(ln.per_world) == len(human.per_world) else None
        rows.append(dict(card=d["card"], card_id=d["card_id"], text=d["text"], targets=targets, win=(ln.q + 1) * 50,
                         lead=None if diff is None else float(np.nanmean(diff) * 50),
                         se=None if diff is None else float(np.nanstd(diff) / max(1, np.sqrt(np.sum(~np.isnan(diff)))) * 50),
                         prior_pct=ln.extra.get("prior_pct"), prior_rank=ln.extra.get("prior_rank"),
                         is_human=ln.is_human, model=bool(ln.extra.get("model")), either=False, line=ln))
    # The model's own choice first: it's the reference, even where a candidate it passed over reads higher.
    rows = sorted(merge(rows), key=lambda r: (not r["model"], -r["win"]))
    best = rows[0]
    you = next(r for r in rows if r["is_human"])
    gap = max(0.0, best["win"] - you["win"])
    sgap = max(0.0, logit_diff(best["win"], you["win"]))
    for r in rows:
        r.pop("key", None)
        r.pop("line", None)
        r["targets"] = list(r["targets"])
    return dict(options=rows, you_win=you["win"], best_win=best["win"], gap=gap, scaled_gap=sgap, penult=human.penult, last=human.last)


def dice_table(search: TurnSearch, penult: ts.GameState, last: int, seed: int) -> Optional[Dict[str, Any]]:
    o = search.die_outcomes(penult, last)
    if not o:
        return None
    hands = search.hands(penult, search.dice_worlds, seed)
    for g in o["groups"]:
        v = search.forced_values(penult, last, tuple(g["sample"]), hands, seed)
        g["win"] = float((np.nanmean(v) + 1) * 50)
        g["effect"] = []
        if g["ussr"] != o["ussr_before"]:
            g["effect"].append(f"USSR {o['ussr_before']}→{g['ussr']}")
        if g["us"] != o["us_before"]:
            g["effect"].append(f"US {o['us_before']}→{g['us']}")
        g["n"] = len(g["rolls"])
        g.pop("sample")
    o["mean"] = sum(g["win"] * g["n"] for g in o["groups"]) / sum(g["n"] for g in o["groups"])
    return o


# ---- the game ------------------------------------------------------------------------------------

def seat_people(st: ts.GameState, a: argparse.Namespace) -> None:
    """An online game (play.html, two people): both sides play every rule bit a person plays in the web page
    (OBS_FEATURES_PERSON_RULES: an Event offered only when it does something, Blockade and the like always
    asking), so the replay takes the same decisions the game did."""
    if getattr(a, "online", False):
        for p in (ts.Player.US, ts.Player.USSR):
            st.seat_obs_features(p, ts.OBS_FEATURES_PERSON_RULES)

def play_by_play(meta: Dict[str, Any], a: argparse.Namespace, model: Any, cards: Dict[int, Any],
                 game: Optional[Tuple[int, List[Dict[str, Any]]]] = None, play: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """The game as chunks, one per choice. `game` (seed, steps) lays out a model game instead of the real one, and
    with no `model` nothing is analysed."""
    side = meta["side"]
    me = ts.Player.USSR if side == "USSR" else ts.Player.US
    search = TurnSearch(model, me, a.final_worlds, a.dice_worlds, play or DEFAULT_PLAY) if model is not None else None
    seed, steps = game if game is not None else load_actions(meta["replay"])
    st = ts.GameState()
    ts.Engine.init_game(st, seed)
    if game is None:
        seat_people(st, a)
    drain_chance(st, context="start")
    only = {int(x) for x in a.turns.split(",")} if a.turns else None
    t0 = time.time()
    chunks: List[Dict[str, Any]] = []
    i = 0
    while i < len(steps):
        rec = steps[i]
        start = st.clone()
        before = public_view(st, side)
        player, turn, ar = rec["player"], rec["turn"], rec["ar"]
        phase = str(st.current_phase).split(".")[-1]
        phasing = str(st.phasing_player).split(".")[-1]
        actions: List[int] = []
        names: List[str] = []
        real = False
        rolled: List[str] = []
        hidden0 = hidden_cards(st, me) if player == side else None
        while i < len(steps):
            rec = steps[i]
            if rec["player"] != player or rec["turn"] != turn or rec["ar"] != ar or str(st.current_phase).split(".")[-1] != phase:
                break
            is_hl_pick = (phase == "HEADLINE" and st.ctx().decision_type == ts.DecisionType.SELECT_CARD
                          and int(st.ctx().resolving_card) == 0)
            real = real or int(np.asarray(ActionEncoder.get_legal_mask(st), dtype=np.uint8).sum()) >= 2
            names.append(ActionEncoder.get_action_name(st, rec["flat"]))
            actions.append(rec["flat"])
            ts.Engine.step_flat(st, rec["flat"])
            n = drain_chance(st, context="replay")
            bad = verify(st, rec) if game is None else None
            if bad:
                fail(f"the replay diverged at step {rec['step_index']}: {bad}")
            i += 1
            dt = die_text(st)
            if dt:
                rolled.append(dt)
            if n or is_hl_pick or (hidden0 is not None and hidden_cards(st, me) != hidden0):
                # A die, settling, headline commit, or hidden-card reveal starts a new choice with new info.
                break
        after = public_view(st, side)
        chunk = dict(player=player, turn=turn, ar=ar, phase=phase, phasing=phasing, step=steps[i - 1]["step_index"],
                     action=describe(names, cards, player), rolled=rolled, changes=changes(before, after),
                     before={k: before[k] for k in ("vp", "defcon", "space", "mil_ops", "china", "hand")},
                     vp_after=after["vp"], defcon_after=after["defcon"])
        if player == side:
            chunk["hand"] = before["hand"]
            if real and search is not None and (only is None or turn in only):
                e = evaluate(search, start, actions, cards, side, 7000 + steps[i - 1]["step_index"])
                chunk["dice"] = dice_table(search, e.pop("penult"), e.pop("last"), 9000 + steps[i - 1]["step_index"])
                chunk["eval"] = e
                print(f"T{turn} AR{ar} step {chunk['step']}: you {e['you_win']:.1f}% model {e['best_win']:.1f}% gap {e['gap']:.1f} ({time.time() - t0:.0f}s)", flush=True)
        else:
            chunk.pop("hand", None)
        chunk["turn_board"] = after if (i == len(steps) or steps[i]["turn"] != turn) else None
        if not chunks or chunks[-1]["turn"] != turn:
            chunk["board_start"] = before
        chunks.append(chunk)
    return dict(side=side, chunks=chunks, final=public_view(st, side))


# ---- the page ------------------------------------------------------------------------------------

CSS = """
:root{
  color-scheme:dark;
  --bg:#0b1220;--card:#131c2e;--soft:#182338;--chip-bg:#1b2640;--code-bg:#1b2640;
  --ink:#e5e9f2;--mute:#8b97ad;--link:#60a5fa;--line:#2a3654;--line-hi:#3b4d74;--sep:#35476e;
  --pill-bg:#1b2640;--pill-hover:#243354;--row-hi:rgba(96,165,250,.11);
  --ussr:#f87171;--ussr-ink:#fca5a5;--ussr-bg:rgba(239,68,68,.15);--ussr-bd:rgba(248,113,113,.42);
  --us:#60a5fa;--us-ink:#93c5fd;--us-bg:rgba(59,130,246,.16);--us-bd:rgba(96,165,250,.42);
  --score-ink:#fde68a;--score-bg:rgba(245,158,11,.15);--score-bd:rgba(251,191,36,.44);--star:#fde047;
  --warn-ink:#fed7aa;--warn-bg:rgba(249,115,22,.16);--warn-accent:#f59e0b;
  --ok:#4ade80;--ok-ink:#86efac;--ok-bg:rgba(34,197,94,.15);
}
html[data-theme="light"]{
  color-scheme:light;
  --bg:#ffffff;--card:#ffffff;--soft:#fbfbfd;--chip-bg:#ffffff;--code-bg:#eef2f7;
  --ink:#223;--mute:#667;--link:#1f5fbf;--line:#dde;--line-hi:#bbc;--sep:#223;
  --pill-bg:#eef;--pill-hover:#dde4f0;--row-hi:#f3f4f9;
  --ussr:#b3261e;--ussr-ink:#8e1d17;--ussr-bg:#ffffff;--ussr-bd:#e3b4b1;
  --us:#1f5fbf;--us-ink:#174a96;--us-bg:#ffffff;--us-bd:#b4c9ea;
  --score-ink:#6d5310;--score-bg:#fff4d6;--score-bd:#d8b45a;--star:inherit;
  --warn-ink:#7a4b00;--warn-bg:#ffe9c7;--warn-accent:#c77700;
  --ok:#1a6334;--ok-ink:#1d5c26;--ok-bg:#e4f4e6;
}
body{font:14px/1.45 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;margin:0 auto;max-width:1040px;padding:24px;color:var(--ink);background:var(--bg)}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;background:var(--code-bg);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}
.top-hdr{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
.theme-btn{padding:3px 10px;border-radius:999px;font:inherit;font-size:12px;font-weight:600;color:var(--ink);background:var(--pill-bg);border:1px solid var(--line);cursor:pointer;white-space:nowrap;flex-shrink:0}
.theme-btn:hover{background:var(--pill-hover);border-color:var(--line-hi)}
h1{font-size:22px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 8px;padding-top:12px;border-top:2px solid var(--sep)}
.mute{color:var(--mute)}.tbl-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;margin:6px 0}table{border-collapse:collapse;width:100%;margin:6px 0}.tbl-wrap table{margin:0}th,td{text-align:left;padding:3px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--mute);font-size:12px;vertical-align:bottom;line-height:1.25;white-space:normal}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}td.n{white-space:nowrap}th.n,td.n.wrap{white-space:normal}.nw{white-space:nowrap}
.r{color:var(--ussr);font-weight:600}.u{color:var(--us);font-weight:600}
.ar{border:1px solid var(--line);border-radius:6px;margin:10px 0;padding:8px 12px;background:var(--card)}.ar.big{border-left:4px solid var(--warn-accent)}.ar.opp{background:var(--soft);padding:6px 12px;font-size:13px}
.head{display:flex;gap:10px;flex-wrap:wrap;align-items:baseline}.head b{font-size:14px}.pill{font-size:12px;padding:1px 7px;border-radius:9px;background:var(--pill-bg);color:var(--ink)}.pill.warn{background:var(--warn-bg);color:var(--warn-ink)}.pill.ok{background:var(--ok-bg);color:var(--ok-ink)}
.hand{margin:4px 0}.c{display:inline-block;border:1px solid var(--line);border-radius:4px;padding:0 5px;margin:1px 2px 1px 0;font-size:12px;background:var(--chip-bg);color:var(--ink)}.c.USSR{border-color:var(--ussr-bd);color:var(--ussr-ink);background:var(--ussr-bg)}.c.US{border-color:var(--us-bd);color:var(--us-ink);background:var(--us-bg)}.c.scoring{background:var(--score-bg);border-color:var(--score-bd);color:var(--score-ink)}.c.used{outline:2px solid var(--ink)}.cstar{color:var(--star);font-weight:900;font-size:1.25em;line-height:1;margin-left:1px}
tr.you td{background:var(--row-hi)}tr.best td:first-child{font-weight:600}tr.real td{background:var(--row-hi);font-weight:600}
.small{font-size:12px}.xs{font-size:11px}.delta{color:var(--mute);font-size:12.5px}
.pos{color:var(--ok);font-weight:600}.neg{color:var(--ussr);font-weight:600}
.luck-sub{display:block;font-size:10.5px;color:var(--mute);font-weight:400;line-height:1.25}
th.sort-th{cursor:pointer;user-select:none}th.sort-th.active{color:var(--ink);text-decoration:underline}
@media (max-width:640px){body{padding:10px 8px;font-size:13.5px}h1{font-size:19px}h2{font-size:16px}.tbl-wrap table{font-size:12.5px}.tbl-wrap th{font-size:10.5px;padding:3px 4px}.tbl-wrap td{padding:3px 4px}}
@media print{
  :root{
    color-scheme:light;
    --bg:#ffffff;--card:#ffffff;--soft:#fbfbfd;--chip-bg:#ffffff;--code-bg:#eef2f7;
    --ink:#223;--mute:#667;--link:#1f5fbf;--line:#dde;--line-hi:#bbc;--sep:#223;
    --pill-bg:#eef;--row-hi:#f3f4f9;
    --ussr:#b3261e;--ussr-ink:#8e1d17;--ussr-bg:#ffffff;--ussr-bd:#e3b4b1;
    --us:#1f5fbf;--us-ink:#174a96;--us-bg:#ffffff;--us-bd:#b4c9ea;
    --score-ink:#6d5310;--score-bg:#fff4d6;--score-bd:#d8b45a;--star:inherit;
    --warn-ink:#7a4b00;--warn-bg:#ffe9c7;--warn-accent:#c77700;
    --ok:#1a6334;--ok-ink:#1d5c26;--ok-bg:#e4f4e6;
  }
  .theme-btn{display:none}
}
"""


def card_chip(c: Dict[str, Any], cards: Dict[int, Any], used: Optional[int]) -> str:
    info = cards[c["id"]]
    kind = "scoring" if int(c["ops"]) == 0 else info["side"].upper()
    cls = f"c {kind}" + (" used" if c["id"] == used else "")
    star = '<span class="cstar" title="Removed after event">*</span>' if info.get("one_time") else ""
    tail = "" if int(c["ops"]) == 0 else f" {c['ops']}"
    return f'<span class="{cls}">{html.escape(c["name"])}{star}{tail}</span>'


def board_html(view: Dict[str, Any], side: str) -> str:
    v = view
    china = v["china"]["holder"] + ("" if v["china"]["playable"] else " (face down)")
    head = (f'<p><b>VP {v["vp"]:+d}</b> (+ favours US) · <b>DEFCON {v["defcon"]}</b> · Space USSR {v["space"]["USSR"]}, US {v["space"]["US"]} · '
            f'Mil Ops USSR {v["mil_ops"]["USSR"]}, US {v["mil_ops"]["US"]} · China Card {china}</p>')
    geo = json.load(open("rules/map.json"))["countries"]
    rows = []
    for r in v["regions"]:
        names = [c["name"] for c in geo if c["region"] == r["region"]]
        inf = []
        for n in names:
            us, ussr = v["influence"][n]
            if us or ussr:
                bg = next(c["battleground"] for c in geo if c["name"] == n)
                label = f"<b>{html.escape(n)}</b>" if bg else html.escape(n)
                bits = (f'<span class="r">{ussr}</span>' if ussr else "") + ("/" if us and ussr else "") + (f'<span class="u">{us}</span>' if us else "")
                inf.append(f"{label} {bits}")
        rows.append(f'<tr><td>{r["region"]}</td><td>{r["ussr"]} / {r["us"]}</td><td class="n">{r["vp"]:+d}</td>'
                    f'<td class="n"><span class="r">{r["ussr_bg"]}</span> – <span class="u">{r["us_bg"]}</span></td>'
                    f'<td class="n"><span class="r">{r["ussr_c"]}</span> – <span class="u">{r["us_c"]}</span></td><td class="small">{", ".join(inf) or "—"}</td></tr>')
    return head + ('<div class="tbl-wrap"><table><tr><th>Region</th><th>USSR / US</th><th class="n">VP if scored</th><th class="n">BG ctrl</th><th class="n">Ctrl</th>'
                   '<th>Influence (<span class="r">USSR</span>/<span class="u">US</span>, <b>bold</b> = battleground)</th></tr>' + "".join(rows) + "</table></div>")


def _fmt_prior(r: Dict[str, Any]) -> str:
    p = r.get("prior_pct")
    rk = r.get("prior_rank")
    if p is None:
        return ""
    pct = f"{p:.0f}%" if p >= 10 else (f"{p:.1f}%" if p >= 0.05 else "&lt;0.1%")
    return f"{pct} <span class='mute small'>#{rk}</span>" if rk else pct


def options_html(e: Dict[str, Any]) -> str:
    rows = []
    top = e["options"][0]["win"]
    has_prior = any(r.get("prior_pct") is not None for r in e["options"])
    for r in e["options"]:
        cls = " ".join(x for x in ("you" if r["is_human"] else "", "best" if r["model"] else "") if x)
        name = html.escape(label(r["card"], r["text"]))
        if r["either"]:
            name += ' <span class="mute small">(event and Ops in either order)</span>'
        who = [w for w, on in (("the model plays this", r["model"]), ("you", r["is_human"])) if on]
        tag = f' <span class="mute small">← {" and ".join(who)}</span>' if who else ""
        diff = "" if r["model"] else f"{r['win'] - top:+.1f}"
        sdiff = "" if r["model"] else f"{logit_diff(r['win'], top):+.1f}"
        prior_td = f'<td class="n">{_fmt_prior(r)}</td>' if has_prior else ""
        rows.append(f'<tr class="{cls}"><td>{name}{tag}</td>{prior_td}<td class="n">{r["win"]:.1f}%</td><td class="n">{diff}</td><td class="n">{sdiff}</td></tr>')
    prior_th = '<th class="n" title="Network policy probability and rank on the first move before rollouts">Prior</th>' if has_prior else ""
    return (f'<div class="tbl-wrap"><table><tr><th>Line (the model\'s candidates, each finished its way, and yours)</th>{prior_th}<th class="n">Win chance</th>'
            '<th class="n">vs model</th><th class="n" title="Log-odds difference scaled by 25 so it matches percentage points near 50%">50%-eq</th></tr>'
            + "".join(rows) + "</table></div>")


def dice_html(o: Dict[str, Any], chunk: Dict[str, Any]) -> str:
    title = f'{"Coup" if o["kind"] == "coup" else "Realignment"} in {html.escape(o["country"])}: win chance by roll'
    real = None
    if chunk["rolled"]:
        text = chunk["rolled"][-1]
        if o["kind"] == "coup":
            m = re.search(r"rolled (\d)", text)
            real = [int(m.group(1))] if m else None
        else:
            m = re.search(r"US rolled (\d).*USSR rolled (\d)", text)
            if m:           # the human's die first, as the outcomes list them
                us, ussr = int(m.group(1)), int(m.group(2))
                real = [ussr, us] if chunk["player"] == "USSR" else [us, ussr]
    rows = []
    if o["kind"] == "coup":
        by = sorted(((x["roll"][0], g) for g in o["groups"] for x in g["rolls"]), key=lambda t: t[0])
        for d, g in by:
            cls = ' class="real"' if real and real[0] == d else ""
            eff = ", ".join(g["effect"]) or "no change"
            tag = " ← rolled" if real and real[0] == d else ""
            rows.append(f'<tr{cls}><td class="n">{d}</td><td>{html.escape(eff)}{tag}</td><td class="n">{g["win"]:.1f}%</td></tr>')
        head = '<tr><th class="n">Die</th><th>Result</th><th class="n">Win chance</th></tr>'
    else:
        for g in sorted(o["groups"], key=lambda g: -g["win"]):
            hit = bool(real) and any(x["roll"] == real for x in g["rolls"])
            cls = ' class="real"' if hit else ""
            eff = ", ".join(g["effect"]) or "no change"
            rows.append(f'<tr{cls}><td class="n">{g["n"]}/36</td><td>{html.escape(eff)}{" ← rolled" if hit else ""}</td><td class="n">{g["win"]:.1f}%</td></tr>')
        head = '<tr><th class="n">Chance</th><th>Result</th><th class="n">Win chance</th></tr>'
    return (f'<div class="small"><b>{title}</b> <span class="mute">(average over rolls {o["mean"]:.1f}%)</span></div>'
            f'<div class="tbl-wrap"><table style="max-width:460px">{head}{"".join(rows)}</table></div>')


def games_html(g: Dict[str, Any], side: str) -> str:
    """The section on the model games: how the reviewer did on this seed, and the paired setup comparison."""
    if g.get("skipped"):
        return f"<h2 style='border:0;margin-top:12px'>The model on your seed</h2><p class='small mute'>Not played: {html.escape(g['skipped'])}</p>"
    s = g["summary"]
    own = s["own"]
    ends = ", ".join(f"turn {t} ×{n}" for t, n in own["ends"][:4])
    links = " · ".join(f"<a href='{html.escape(f)}'>{html.escape(k)}</a>" for k, f in g["pages"].items())
    out = [f"<h2 style='border:0;margin-top:12px'>The model on your seed</h2>"
           f"<p class='small'>The reviewer played your side {own['n']} times from the first placement, against the network you faced "
           f"(<code>{html.escape(g['opponent'])}</code>, {html.escape(g['opponent_search'] or 'no search')}). "
           f"<b>It won {own['won']} of {own['n']}</b>, with an average final VP lead of {own['vp']:+.1f} from your side; the games ended on {ends}. "
           f"These are real games: each side sees only its own hand, the first hands are yours, and the dice and later deals follow your seed once play differs. "
           f"They differ only in the two searches' own random worlds, so they show what's typical on this deal, not what the dice did. "
           f"It's one deal and two networks, so a win count isn't your real odds."
           + (f" Sample games: {links}." if links else "") + "</p>"]
    setups = ", ".join(f"{k} ({n} of {own['n']})" for k, n in s["model_setups"])
    cards_ = "; ".join(f"{' → '.join(k)} ({n} of {own['n']})" for k, n in s["turn1"][:2])
    out.append(f"<p class='small'>Its setup: {html.escape(setups)}. Yours: {html.escape(s['your_setup'] or 'none')}.<br>"
               f"Its turn-1 cards, in order: {html.escape(cards_)}.</p>")
    f = s.get("forced")
    if f:
        pr = s["pairs"]
        out.append("<div class='tbl-wrap'><table style='max-width:640px'><tr><th>Your side's setup, then the reviewer plays on</th><th class='n'>Wins</th><th class='n'>Average VP lead</th></tr>"
                   f"<tr><td>The reviewer's: {html.escape(s['model_setups'][0][0])}</td><td class='n'>{own['won']} of {own['n']}</td><td class='n'>{own['vp']:+.1f}</td></tr>"
                   f"<tr class='you'><td>Yours: {html.escape(s['your_setup'])}</td><td class='n'>{f['won']} of {f['n']}</td><td class='n'>{f['vp']:+.1f}</td></tr></table></div>"
                   f"<p class='small mute'>Game k of one set shares its searchers' seeds with game k of the other. Both won {pr['both_won']}, both lost {pr['both_lost']}; "
                   f"only the reviewer's setup won {pr['only_model']}, only yours {pr['only_yours']}. "
                   + (f"With no real difference, a split at least this uneven happens about {pr['p'] * 100:.0f}% of the time.</p>"
                      if pr["only_model"] + pr["only_yours"] else "No pair came out differently.</p>"))
    if s.get("skipped"):
        out.append(f"<p class='small mute'>{s['skipped']} games with your setup couldn't be played: it wasn't legal after the other side's setup.</p>")
    return "".join(out)


def _fmt_signed(x: float) -> str:
    if math.isnan(x):
        return "—"
    return f"{x:+.1f}" if abs(x) >= 0.05 else "0.0"


def _net_span(x: float, bold: bool = False, thresh: float = 1.5) -> str:
    txt = _fmt_signed(x)
    if bold:
        txt = f"<b>{txt}</b>"
    cls = "pos" if x >= thresh else ("neg" if x <= -thresh else "")
    return f"<span class='{cls}'>{txt}</span>" if cls else txt


def _dice_event_desc(r: Dict[str, Any]) -> str:
    r1, r2 = r["actual_roll"]
    roll_txt = f"{r1}/{r2}" if r2 else str(r1)
    rt = r["roll_type"]
    if rt == "COUP":
        return f"{r['roller']} coup {r['label']} (rolled {roll_txt})"
    if rt == "REALIGNMENT":
        return f"{r['roller']} realign {r['label']} (rolled {roll_txt})"
    if rt == "TRAP_ESCAPE":
        return f"{r['roller']} {r['label']} escape (rolled {roll_txt})"
    if rt in ("OLYMPIC_GAMES", "SUMMIT"):
        return f"{r['label']} (rolled {roll_txt})"
    return f"{r['roller']} {r['label']} (rolled {roll_txt})"


def _index_by_step_ord(items: Sequence[Dict[str, Any]]) -> Dict[Tuple[int, int], Dict[str, Any]]:
    """Index step-stamped events by (step, ordinal_within_step) so multi-roll steps pair 1-to-1."""
    counts: Dict[int, int] = {}
    out: Dict[Tuple[int, int], Dict[str, Any]] = {}
    for it in items:
        st = int(it["step"])
        ord_i = counts.get(st, 0)
        counts[st] = ord_i + 1
        out[(st, ord_i)] = it
    return out


_ROLL_TYPE_ORDER = [
    ("COUP", "Coups"),
    ("WAR_EVENT", "War events"),
    ("SPACE_RACE", "Space Race"),
    ("REALIGNMENT", "Realignments"),
    ("TRAP_ESCAPE", "Trap escapes"),
    ("OLYMPIC_GAMES", "Olympic Games"),
    ("SUMMIT", "Summit"),
]


def luck_html(
    luck: Dict[str, Any],
    side: str,
    chunks: Sequence[Dict[str, Any]],
    opp_luck: Optional[Dict[str, Any]] = None,
) -> str:
    """Luck audit (cards + dice) rendered in raw win-percentage points.

    When `opp_luck` is provided (two-player games), every summary component, turn total, and individual
    event displays both players' independent own-information views alongside their zero-sum average
    `Net (avg) = (Your view - Opp view) / 2` from `side`'s perspective.
    """
    opp_side = "US" if side == "USSR" else "USSR"
    side_cls = "u" if side == "US" else "r"
    opp_cls = "u" if opp_side == "US" else "r"

    s = luck["summary"]
    os_ = opp_luck["summary"] if opp_luck else None
    two_sided = os_ is not None

    def _card_tot(sm: Dict[str, Any]) -> float:
        return float(sm.get("card_with_reveal", float(sm["card_own"]) + float(sm.get("reshuffle_reveals", 0.0))))

    def _comb_tot(sm: Dict[str, Any]) -> float:
        return float(sm.get("combined_with_reveal", float(sm["combined_own"]) + float(sm.get("reshuffle_reveals", 0.0))))

    reveals_list = luck.get("reveals") or []
    opp_reveals_list = (opp_luck.get("reveals") or []) if opp_luck else []
    has_rev = bool(s.get("has_reshuffles") or (os_ and os_.get("has_reshuffles")))
    has_pulls = bool(int(s.get("pull_count", 0)) > 0 or (os_ and int(os_.get("pull_count", 0)) > 0))
    has_hand_rev = bool(
        int(s.get("hand_reveal_count", len(reveals_list))) > 0
        or (os_ and int(os_.get("hand_reveal_count", len(opp_reveals_list))) > 0)
    )
    chunk_steps = {int(c["step"]) for c in chunks}

    if two_sided:
        intro_p = (
            f"<p class='small mute'>Win-percentage shift from right before each random draw, reshuffle, hand reveal, or die roll to right after, "
            f"summed raw across all turns ({s['worlds']} worlds per deal/roll). "
            f"Each player's column is evaluated strictly from that side's own hidden-information view (positive favours that side). "
            f"<b>Net (avg)</b> averages both views from your perspective — <code>(Your view − {opp_side} view) / 2</code> — "
            f"making it strictly zero-sum across both reports while keeping your own viewpoint visible "
            f"(e.g. a strong hand for you can still read negative in Net if {opp_side} drew an even stronger hand, "
            f"and a public die roll can look mild to one side and crushing to the other). "
            f"Raw sums naturally weight early, close turns over already-decided turns. "
            f"Turn deals use unbiased top-4 headline search; reshuffle reveals (card-counting deduction when the deck empties) are included in total card luck; "
            f"explicit hand reveals (CIA Created, Lone Gunman, Aldrich Ames) count on the viewer's side only (0.0 for the non-viewer); "
            f"mid-turn random pulls use follow-up search through the end of the turn.</p>"
        )
    else:
        intro_p = (
            f"<p class='small mute'>Self-perceived win-percentage shift from right before each random draw, reshuffle, hand reveal, or die roll to right after, "
            f"summed raw across all turns ({s['worlds']} worlds per deal/roll) from your side alone — hidden opponent cards are never read. "
            f"Raw sums naturally weight early, close turns over already-decided turns. "
            f"Turn deals use unbiased top-4 headline search so raw-policy headline quirks aren't counted as bad luck; "
            f"reshuffle reveals (card-counting deduction when the deck empties) are included in total card luck alongside your own draws; "
            f"explicit hand reveals (CIA Created, Lone Gunman, Aldrich Ames) compare the revealed hand against random revealed hands with symmetric follow-up search; "
            f"mid-turn random pulls use follow-up search evaluated through the end of the turn. "
            f"Self-perceived luck isn't strictly zero-sum between the two sides because each player reacts to public rolls and deals given their own hidden hand.</p>"
        )

    out = [f"<h2 style='border:0;margin-top:12px'>Luck audit (cards and dice)</h2>{intro_p}"]

    # 1. Summary totals table
    card_parts = " + ".join(
        ["own draws"]
        + (["reshuffle reveals"] if has_rev else [])
        + (["hand reveals"] if has_hand_rev else [])
        + (["pulls"] if has_pulls else [])
    )
    by_t = s.get("dice_by_type") or {}

    if two_sided:
        assert os_ is not None and opp_luck is not None
        opp_by_t = os_.get("dice_by_type") or {}

        def _sum_row(label_html: str, my_v: float, opp_v: float, tr_cls: str = "", bold: bool = False, muted: bool = False) -> str:
            net = (my_v - opp_v) / 2.0
            tr_attr = f" class='{tr_cls}'" if tr_cls else ""
            if muted:
                net_html = _net_span(net, bold=False, thresh=1.5) if abs(net) >= 1.5 else f"<span class='mute'>{_fmt_signed(net)}</span>"
                return (
                    f"<tr{tr_attr}><td class='small mute' style='padding-left:20px'>{label_html}</td>"
                    f"<td class='n small mute'>{_fmt_signed(my_v)}</td>"
                    f"<td class='n small mute'>{_fmt_signed(opp_v)}</td>"
                    f"<td class='n small'>{net_html}</td></tr>"
                )
            my_s = f"<b>{_fmt_signed(my_v)}</b>" if bold else _fmt_signed(my_v)
            opp_s = f"<b>{_fmt_signed(opp_v)}</b>" if bold else _fmt_signed(opp_v)
            lbl = f"<b>{label_html}</b>" if bold else label_html
            return (
                f"<tr{tr_attr}><td>{lbl}</td>"
                f"<td class='n'>{my_s}</td>"
                f"<td class='n'>{opp_s}</td>"
                f"<td class='n'>{_net_span(net, bold=bold or tr_cls in ('best', 'you'))}</td></tr>"
            )

        rows = [_sum_row("Turn deals — own hand", float(s["own_deals"]), float(os_["own_deals"]))]
        if has_rev:
            rows.append(
                _sum_row(
                    "Reshuffle reveals <span class='mute small'>(opponent cards revealed when deck emptied)</span>",
                    float(s["reshuffle_reveals"]),
                    float(os_["reshuffle_reveals"]),
                )
            )
        if has_hand_rev:
            all_revs = sorted(
                [(int(r["turn"]), int(r["step"]), side, str(r["event"])) for r in reveals_list]
                + [(int(r["turn"]), int(r["step"]), opp_side, str(r["event"])) for r in opp_reveals_list]
            )
            ev_names = ", ".join(dict.fromkeys(f"{vw} {ev}" for _, _, vw, ev in all_revs))
            ev_note = f": {html.escape(ev_names)}" if ev_names else ""
            rows.append(
                _sum_row(
                    f"Hand reveals ({len(all_revs)}{ev_note})",
                    float(s.get("hand_reveals", 0.0)),
                    float(os_.get("hand_reveals", 0.0)),
                )
            )
        if has_pulls:
            p_cnt = max(int(s.get("pull_count", 0)), int(os_.get("pull_count", 0)))
            rows.append(_sum_row(f"Mid-turn random card events ({p_cnt})", float(s["pulls"]), float(os_["pulls"])))

        rows.append(_sum_row(f"Total card luck ({card_parts})", _card_tot(s), _card_tot(os_), tr_cls="best"))
        rows.append(_sum_row(f"Dice luck (all {s['dice_count']} rolls)", float(s["dice"]), float(os_["dice"]), tr_cls="best"))

        # Compute roller sub-totals directly from the dice lists so any shared/BOTH roll stays strictly symmetric.
        my_dice_list = luck.get("dice") or []
        opp_dice_list = opp_luck.get("dice") or []
        my_r_cnt = sum(1 for r in my_dice_list if r["roller"] == side)
        opp_r_cnt = sum(1 for r in my_dice_list if r["roller"] == opp_side)
        sh_r_cnt = sum(1 for r in my_dice_list if r["roller"] not in (side, opp_side))
        if my_r_cnt:
            rows.append(
                _sum_row(
                    f"— Your rolls ({my_r_cnt})",
                    sum(float(r["luck"]) for r in my_dice_list if r["roller"] == side),
                    sum(float(r["luck"]) for r in opp_dice_list if r["roller"] == side),
                    muted=True,
                )
            )
        if opp_r_cnt:
            rows.append(
                _sum_row(
                    f"— {opp_side}'s rolls ({opp_r_cnt})",
                    sum(float(r["luck"]) for r in my_dice_list if r["roller"] == opp_side),
                    sum(float(r["luck"]) for r in opp_dice_list if r["roller"] == opp_side),
                    muted=True,
                )
            )
        if sh_r_cnt:
            rows.append(
                _sum_row(
                    f"— Shared rolls ({sh_r_cnt})",
                    sum(float(r["luck"]) for r in my_dice_list if r["roller"] not in (side, opp_side)),
                    sum(float(r["luck"]) for r in opp_dice_list if r["roller"] not in (side, opp_side)),
                    muted=True,
                )
            )
        for key, title in _ROLL_TYPE_ORDER:
            cnt = max(int((by_t.get(key) or {}).get("count", 0)), int((opp_by_t.get(key) or {}).get("count", 0)))
            if cnt > 0:
                rows.append(
                    _sum_row(
                        f"— {title} ({cnt})",
                        float((by_t.get(key) or {}).get("luck", 0.0)),
                        float((opp_by_t.get(key) or {}).get("luck", 0.0)),
                        muted=True,
                    )
                )
        rows.append(_sum_row("Combined luck (cards + dice)", _comb_tot(s), _comb_tot(os_), tr_cls="you", bold=True))

        out.append(
            "<div class='tbl-wrap'><table style='max-width:780px'>"
            f"<tr><th>Component</th>"
            f"<th class='n'>Your view (<span class='{side_cls}'>{side}</span>)</th>"
            f"<th class='n'><span class='{opp_cls}'>{opp_side}</span> view</th>"
            f"<th class='n' title='(Your view − {opp_side} view) / 2'>Net (avg)</th></tr>"
            + "".join(rows)
            + "</table></div>"
        )
    else:
        rows = [
            f"<tr><td>Turn deals — your own hand</td><td class='n'>{_fmt_signed(s['own_deals'])}</td></tr>",
        ]
        if has_rev:
            rows.append(
                f"<tr><td>Reshuffle reveals <span class='mute small'>(opponent cards revealed when deck emptied)</span></td>"
                f"<td class='n'>{_fmt_signed(s['reshuffle_reveals'])}</td></tr>"
            )
        if has_hand_rev:
            ev_names = ", ".join(dict.fromkeys(r["event"] for r in reveals_list))
            ev_note = f": {html.escape(ev_names)}" if ev_names else ""
            rows.append(
                f"<tr><td>Hand reveals ({len(reveals_list)}{ev_note})</td>"
                f"<td class='n'>{_fmt_signed(s.get('hand_reveals', 0.0))}</td></tr>"
            )
        if has_pulls:
            rows.append(
                f"<tr><td>Mid-turn random card events ({s['pull_count']})</td><td class='n'>{_fmt_signed(s['pulls'])}</td></tr>"
            )
        rows.append(
            f"<tr class='best'><td>Total card luck ({card_parts})</td><td class='n'>{_fmt_signed(_card_tot(s))}</td></tr>"
        )
        rows.append(
            f"<tr class='best'><td>Dice luck (all {s['dice_count']} rolls: yours {_fmt_signed(s['dice_own'])}, opponent {_fmt_signed(s['dice_opp'])})</td>"
            f"<td class='n'>{_fmt_signed(s['dice'])}</td></tr>"
        )
        for key, title in _ROLL_TYPE_ORDER:
            if key in by_t and by_t[key]["count"] > 0:
                rows.append(
                    f"<tr><td class='small mute' style='padding-left:20px'>— {title} ({by_t[key]['count']})</td>"
                    f"<td class='n small mute'>{_fmt_signed(by_t[key]['luck'])}</td></tr>"
                )
        rows.append(
            f"<tr class='you'><td><b>Combined luck (cards + dice)</b></td><td class='n'><b>{_fmt_signed(_comb_tot(s))}</b></td></tr>"
        )
        out.append(
            "<div class='tbl-wrap'><table style='max-width:600px'><tr><th>Component</th><th class='n'>Raw win-% pts</th></tr>"
            + "".join(rows)
            + "</table></div>"
        )

    # 2. Turn-by-turn breakdown
    if two_sided:
        assert opp_luck is not None
        my_by_t = {int(r["turn"]): r for r in luck["by_turn"]}
        opp_by_t_rows = {int(r["turn"]): r for r in opp_luck["by_turn"]}
        all_turns = sorted(set(my_by_t) | set(opp_by_t_rows))
        t_head = "<tr><th>Turn</th><th class='n'>Own deal</th>"
        if has_rev:
            t_head += "<th class='n'>Reshuffle</th>"
        if has_hand_rev:
            t_head += "<th class='n'>Hand reveal</th>"
        if has_pulls:
            t_head += "<th class='n'>Card pulls</th>"
        t_head += (
            f"<th class='n'>Dice</th>"
            f"<th class='n'>Your view (<span class='{side_cls}'>{side}</span>)</th>"
            f"<th class='n'><span class='{opp_cls}'>{opp_side}</span> view</th>"
            f"<th class='n' title='(Your view − {opp_side} view) / 2'>Net (avg)</th></tr>"
        )

        def _comp_cell(my_v: float, opp_v: float, active: bool) -> str:
            if not active:
                return "<td class='n mute'>—</td>"
            net = (my_v - opp_v) / 2.0
            tip = f"Your view ({side}): {_fmt_signed(my_v)} · {opp_side} view: {_fmt_signed(opp_v)} · Net: {_fmt_signed(net)}"
            return (
                f"<td class='n' title='{html.escape(tip)}'>"
                f"{_net_span(net)}<span class='luck-sub'>{_fmt_signed(my_v)} / {_fmt_signed(opp_v)}</span></td>"
            )

        t_rows = []
        for t in all_turns:
            mr = my_by_t.get(t) or {}
            or_ = opp_by_t_rows.get(t) or {}
            cells = f"<td><a href='#t{t}'>T{t}</a></td>"
            cells += _comp_cell(float(mr.get("own_deal", 0.0)), float(or_.get("own_deal", 0.0)), bool(mr or or_))
            if has_rev:
                rev_act = bool(mr.get("reshuffle") or or_.get("reshuffle"))
                cells += _comp_cell(float(mr.get("reshuffle_reveal", 0.0)), float(or_.get("reshuffle_reveal", 0.0)), rev_act)
            if has_hand_rev:
                hr_act = any(int(r["turn"]) == t for r in reveals_list) or any(int(r["turn"]) == t for r in opp_reveals_list)
                cells += _comp_cell(float(mr.get("hand_reveals", 0.0)), float(or_.get("hand_reveals", 0.0)), hr_act)
            if has_pulls:
                p_act = any(int(p["turn"]) == t for p in luck["pulls"]) or any(int(p["turn"]) == t for p in opp_luck["pulls"])
                cells += _comp_cell(float(mr.get("pulls", 0.0)), float(or_.get("pulls", 0.0)), p_act)
            d_act = any(int(r["turn"]) == t for r in luck["dice"]) or any(int(r["turn"]) == t for r in opp_luck["dice"])
            cells += _comp_cell(float(mr.get("dice", 0.0)), float(or_.get("dice", 0.0)), d_act)
            my_tot = float(mr.get("total_with_reveal", mr.get("total_own", 0.0)))
            opp_tot = float(or_.get("total_with_reveal", or_.get("total_own", 0.0)))
            net_tot = (my_tot - opp_tot) / 2.0
            cells += (
                f"<td class='n'>{_fmt_signed(my_tot)}</td>"
                f"<td class='n'>{_fmt_signed(opp_tot)}</td>"
                f"<td class='n'>{_net_span(net_tot, bold=True)}</td>"
            )
            t_rows.append(f"<tr>{cells}</tr>")
        out.append(
            f"<div class='tbl-wrap'><table>{t_head}{''.join(t_rows)}</table></div>"
            f"<div class='xs mute' style='margin-top:-2px;margin-bottom:8px'>"
            f"Component cells show <b>Net (avg)</b> on top and <code>{side} / {opp_side}</code> views underneath (hover for details).</div>"
        )
    else:
        t_head = "<tr><th>Turn</th><th class='n'>Own deal</th>"
        if has_rev:
            t_head += "<th class='n'>Reshuffle reveal</th>"
        if has_hand_rev:
            t_head += "<th class='n'>Hand reveal</th>"
        if has_pulls:
            t_head += "<th class='n'>Card pulls</th>"
        t_head += "<th class='n'>Dice</th><th class='n'>Turn total</th></tr>"
        t_rows = []
        for row in luck["by_turn"]:
            t = row["turn"]
            cells = f"<td><a href='#t{t}'>T{t}</a></td><td class='n'>{_fmt_signed(row['own_deal'])}</td>"
            if has_rev:
                rev_txt = _fmt_signed(row["reshuffle_reveal"]) if row.get("reshuffle") else "—"
                cells += f"<td class='n'>{rev_txt}</td>"
            if has_hand_rev:
                hr_txt = _fmt_signed(row.get("hand_reveals", 0.0)) if any(r["turn"] == t for r in reveals_list) else "—"
                cells += f"<td class='n'>{hr_txt}</td>"
            if has_pulls:
                p_txt = _fmt_signed(row["pulls"]) if any(p["turn"] == t for p in luck["pulls"]) else "—"
                cells += f"<td class='n'>{p_txt}</td>"
            tot = float(row.get("total_with_reveal", row["total_own"]))
            cells += f"<td class='n'>{_fmt_signed(row['dice'])}</td><td class='n'><b>{_fmt_signed(tot)}</b></td>"
            t_rows.append(f"<tr>{cells}</tr>")
        out.append(f"<div class='tbl-wrap'><table style='max-width:720px'>{t_head}{''.join(t_rows)}</table></div>")

    # 3. Biggest individual swings
    swings: List[Dict[str, Any]] = []
    if two_sided:
        assert opp_luck is not None
        my_deals = {int(d["turn"]): d for d in luck["deals"]}
        opp_deals = {int(d["turn"]): d for d in opp_luck["deals"]}
        for t in sorted(set(my_deals) | set(opp_deals)):
            md = my_deals.get(t)
            od = opp_deals.get(t)
            my_v = float(md["luck"]) if md else 0.0
            opp_v = float(od["luck"]) if od else 0.0
            net = (my_v - opp_v) / 2.0
            if abs(net) >= 1.5 or abs(my_v) >= 4.0 or abs(opp_v) >= 4.0:
                desc = f"Turn {t} deal"
                is_resh = bool((md and md.get("reshuffle")) or (od and od.get("reshuffle")))
                my_rev = float(md.get("reveal_luck", 0.0)) if md else 0.0
                opp_rev = float(od.get("reveal_luck", 0.0)) if od else 0.0
                if is_resh and (abs(my_rev) >= 0.5 or abs(opp_rev) >= 0.5):
                    my_own = float(md.get("own_luck", my_v)) if md else 0.0
                    desc += f" (incl. reshuffle: your own {_fmt_signed(my_own)}, resh {_fmt_signed(my_rev)})"
                swings.append(
                    dict(
                        href=f"#t{t}",
                        when=f"T{t} deal",
                        desc=desc,
                        before=float(md["before"]) if md else None,
                        after=float(md["after"]) if md else None,
                        my=my_v,
                        opp=opp_v,
                        net=net,
                    )
                )

        for rv in reveals_list:
            my_v = float(rv["luck"])
            net = my_v / 2.0
            if abs(net) >= 1.0 or abs(my_v) >= 2.5:
                href = f"#s{rv['step']}" if rv["step"] in chunk_steps else f"#t{rv['turn']}"
                ar_lbl = "HL" if rv["ar"] == 0 else f"AR{rv['ar']}"
                desc = f"{rv['event']} ({side} saw {rv['card_count']} {opp_side} cards)"
                swings.append(
                    dict(
                        href=href,
                        when=f"T{rv['turn']} {ar_lbl}",
                        desc=desc,
                        before=float(rv["before"]),
                        after=float(rv["after"]),
                        my=my_v,
                        opp=0.0,
                        net=net,
                    )
                )
        for rv in opp_reveals_list:
            opp_v = float(rv["luck"])
            net = -opp_v / 2.0
            if abs(net) >= 1.0 or abs(opp_v) >= 2.5:
                href = f"#s{rv['step']}" if rv["step"] in chunk_steps else f"#t{rv['turn']}"
                ar_lbl = "HL" if rv["ar"] == 0 else f"AR{rv['ar']}"
                desc = f"{rv['event']} ({opp_side} saw {rv['card_count']} {side} cards)"
                swings.append(
                    dict(
                        href=href,
                        when=f"T{rv['turn']} {ar_lbl}",
                        desc=desc,
                        before=None,
                        after=None,
                        my=0.0,
                        opp=opp_v,
                        net=net,
                    )
                )

        my_pulls = _index_by_step_ord(luck["pulls"])
        opp_pulls = _index_by_step_ord(opp_luck["pulls"])
        for key in sorted(set(my_pulls) | set(opp_pulls)):
            mp = my_pulls.get(key)
            op = opp_pulls.get(key)
            ref = mp or op
            assert ref is not None
            my_v = float(mp["luck"]) if mp else 0.0
            opp_v = float(op["luck"]) if op else 0.0
            net = (my_v - opp_v) / 2.0
            if abs(net) >= 1.0 or abs(my_v) >= 2.5 or abs(opp_v) >= 2.5:
                href = f"#s{ref['step']}" if ref["step"] in chunk_steps else f"#t{ref['turn']}"
                desc = f"{ref['event']} → {ref['outcome']}"
                if mp and abs(float(mp.get("reveal_luck", 0.0))) >= 0.5:
                    desc += f" (pull {_fmt_signed(mp['pull_luck'])}, hand reveal {_fmt_signed(mp['reveal_luck'])})"
                ar_lbl = "HL" if ref["ar"] == 0 else f"AR{ref['ar']}"
                swings.append(
                    dict(
                        href=href,
                        when=f"T{ref['turn']} {ar_lbl}",
                        desc=desc,
                        before=float(mp["before"]) if mp else None,
                        after=float(mp["after"]) if mp else None,
                        my=my_v,
                        opp=opp_v,
                        net=net,
                    )
                )

        my_dice = _index_by_step_ord(luck["dice"])
        opp_dice = _index_by_step_ord(opp_luck["dice"])
        for key in sorted(set(my_dice) | set(opp_dice)):
            mr = my_dice.get(key)
            or_ = opp_dice.get(key)
            ref = mr or or_
            assert ref is not None
            my_v = float(mr["luck"]) if mr else 0.0
            opp_v = float(or_["luck"]) if or_ else 0.0
            net = (my_v - opp_v) / 2.0
            if abs(net) >= 1.5 or abs(my_v) >= 4.0 or abs(opp_v) >= 4.0:
                href = f"#s{ref['step']}" if ref["step"] in chunk_steps else f"#t{ref['turn']}"
                ar_lbl = "HL" if ref["ar"] == 0 else f"AR{ref['ar']}"
                swings.append(
                    dict(
                        href=href,
                        when=f"T{ref['turn']} {ar_lbl}",
                        desc=_dice_event_desc(ref),
                        before=float(mr["before"]) if mr else None,
                        after=float(mr["after"]) if mr else None,
                        my=my_v,
                        opp=opp_v,
                        net=net,
                    )
                )

        swings.sort(key=lambda x: (-abs(x["net"]), -max(abs(x["my"]), abs(x["opp"]))))
        if swings:
            s_rows = []
            for sw in swings[:20]:
                win_s = f"<span class='nw'>{sw['before']:.1f}%</span> <span class='nw'>→ {sw['after']:.1f}%</span>" if sw["before"] is not None else "—"
                win_cls = "n wrap" if sw["before"] is not None else "n mute"
                s_rows.append(
                    f"<tr><td><a href='{sw['href']}'>{html.escape(sw['when'])}</a></td>"
                    f"<td>{html.escape(sw['desc'])}</td>"
                    f"<td class='{win_cls}'>{win_s}</td>"
                    f"<td class='n'>{_fmt_signed(sw['my'])}</td>"
                    f"<td class='n'>{_fmt_signed(sw['opp'])}</td>"
                    f"<td class='n'>{_net_span(sw['net'], bold=True)}</td></tr>"
                )
            out.append(
                "<div class='small' style='margin-top:8px'><b>Biggest individual luck swings</b></div>"
                f"<div class='tbl-wrap'><table><tr><th>When</th><th>Event</th><th class='n'>Your win %</th>"
                f"<th class='n'>Your view (<span class='{side_cls}'>{side}</span>)</th>"
                f"<th class='n'><span class='{opp_cls}'>{opp_side}</span> view</th>"
                f"<th class='n' title='(Your view − {opp_side} view) / 2'>Net (avg)</th></tr>"
                + "".join(s_rows)
                + "</table></div>"
            )
    else:
        for d in luck["deals"]:
            tot_d = float(d.get("luck", d["own_luck"]))
            if abs(tot_d) >= 1.5 or abs(d["own_luck"]) >= 1.5:
                desc = f"Turn {d['turn']} deal"
                if d.get("reshuffle") and abs(d.get("reveal_luck", 0.0)) >= 0.5:
                    desc += f" (own {_fmt_signed(d['own_luck'])}, reshuffle {_fmt_signed(d['reveal_luck'])})"
                swings.append(
                    dict(
                        href=f"#t{d['turn']}",
                        when=f"T{d['turn']} deal",
                        desc=desc,
                        before=float(d["before"]),
                        after=float(d["after"]),
                        luck=tot_d,
                    )
                )
        for rv in reveals_list:
            if abs(rv["luck"]) >= 1.0:
                href = f"#s{rv['step']}" if rv["step"] in chunk_steps else f"#t{rv['turn']}"
                ar_lbl = "HL" if rv["ar"] == 0 else f"AR{rv['ar']}"
                desc = f"{rv['event']} hand reveal ({rv['card_count']} cards)"
                swings.append(
                    dict(
                        href=href,
                        when=f"T{rv['turn']} {ar_lbl}",
                        desc=desc,
                        before=float(rv["before"]),
                        after=float(rv["after"]),
                        luck=float(rv["luck"]),
                    )
                )
        for p in luck["pulls"]:
            if abs(p["luck"]) >= 1.0:
                href = f"#s{p['step']}" if p["step"] in chunk_steps else f"#t{p['turn']}"
                desc = f"{p['event']} → {p['outcome']}"
                if abs(p.get("reveal_luck", 0.0)) >= 0.5:
                    desc += f" (pull {_fmt_signed(p['pull_luck'])}, hand reveal {_fmt_signed(p['reveal_luck'])})"
                ar_lbl = "HL" if p["ar"] == 0 else f"AR{p['ar']}"
                swings.append(
                    dict(
                        href=href,
                        when=f"T{p['turn']} {ar_lbl}",
                        desc=desc,
                        before=float(p["before"]),
                        after=float(p["after"]),
                        luck=float(p["luck"]),
                    )
                )
        for r in luck["dice"]:
            if abs(r["luck"]) >= 1.5:
                href = f"#s{r['step']}" if r["step"] in chunk_steps else f"#t{r['turn']}"
                ar_lbl = "HL" if r["ar"] == 0 else f"AR{r['ar']}"
                swings.append(
                    dict(
                        href=href,
                        when=f"T{r['turn']} {ar_lbl}",
                        desc=_dice_event_desc(r),
                        before=float(r["before"]),
                        after=float(r["after"]),
                        luck=float(r["luck"]),
                    )
                )

        swings.sort(key=lambda x: -abs(x["luck"]))
        if swings:
            s_rows = []
            for sw in swings[:15]:
                s_rows.append(
                    f"<tr><td><a href='{sw['href']}'>{html.escape(sw['when'])}</a></td>"
                    f"<td>{html.escape(sw['desc'])}</td>"
                    f"<td class='n wrap'><span class='nw'>{sw['before']:.1f}%</span> <span class='nw'>→ {sw['after']:.1f}%</span></td>"
                    f"<td class='n'><b>{_fmt_signed(sw['luck'])}</b></td></tr>"
                )
            out.append(
                "<div class='small' style='margin-top:8px'><b>Biggest individual luck swings</b></div>"
                "<div class='tbl-wrap'><table><tr><th>When</th><th>Event</th><th class='n'>Win %</th><th class='n'>Luck</th></tr>"
                + "".join(s_rows)
                + "</table></div>"
            )
    return "".join(out)


def render(data: Dict[str, Any], meta: Dict[str, Any], cards: Dict[int, Any], reviewer: Dict[str, Any], worlds: str,
           games: Optional[Dict[str, Any]] = None, intro: Optional[Tuple[str, str]] = None,
           luck: Optional[Dict[str, Any]] = None, opp_luck: Optional[Dict[str, Any]] = None) -> str:
    """The review page; with `intro` (title, paragraph) a model game's page instead, without the review's notes."""
    side = data["side"]
    chunks = [dict(c) for c in data["chunks"]]
    out = [
        f"<!DOCTYPE html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
        f"<meta name='color-scheme' content='dark light'><meta name='theme-color' content='#0b1220'>"
        f"<script>(function(){{try{{if(localStorage.getItem('ts.review.theme')==='light'){{document.documentElement.dataset.theme='light';var m=document.querySelector('meta[name=theme-color]');if(m)m.content='#ffffff';}}}}catch(e){{}}}})();</script>"
        f"<title>Deep Struggle play-by-play</title><style>{CSS}</style></head><body>"
    ]
    res = meta.get("result") or {}
    if isinstance(res, dict):
        w = str(res.get("winner", "?"))
        turn_s = res.get("end_turn", res.get("turn", "?"))
        reason_s = res.get("reason", "")
        result = f"{w.title()}, turn {turn_s}: {reason_s}" if w in ("INCOMPLETE", "ABANDONED", "DRAW") else f"{w} won, turn {turn_s}: {reason_s}"
    else:
        result = str(res)
    out.append(f"<div class='top-hdr'><h1>{html.escape(intro[0]) if intro else f'Your game as {side}, turn by turn'}</h1>"
               "<button type='button' class='theme-btn' id='theme-toggle' title='Switch light/dark theme' aria-label='Switch light/dark theme'>☀ Light</button></div>"
               f"<p class='mute'>{html.escape(result)}"
               + (f" · {meta['undos']} moves taken back, so only the line you finally played is here" if meta.get("undos") and not intro else "") + "</p>")
    if intro:
        out.append(f"<p class='small'>{intro[1]}</p>")
    note = f" {html.escape(reviewer['note'])}." if reviewer.get("note") else ""
    if not intro:
        out.append(f"<p class='small mute'>Reviewer: <code>{html.escape(reviewer['label'])}</code>, the strongest rated model on this engine "
               f"(leaderboard {reviewer['epoch']}, Elo {reviewer['elo']:.0f} ± {reviewer['se']:.0f}), with its own rollout search ({worlds}).{note} "
               f"Win chances are its estimate from your side: nothing reads the real {'US' if side == 'USSR' else 'USSR'} hand. "
               f"A line is one whole choice, up to the first die or opponent decision; the model plays on from there. "
               f"The model's choice is what it would play in your seat with the search it's rated with: it plays out its network's top {play_k(reviewer)} moves "
               f"and leaves its first instinct only when the playouts clearly favour another. The other rows are those candidates, each finished the model's way, "
               f"and every row is then valued on the same fresh worlds, so a candidate it passed over can read a little higher than its choice. "
               f"Differences under about {TIE:g} points are noise. <b>50%-eq</b> scales gaps by log-odds (25 × Δlogit, clamped to 0.5%–99.5%): it equals raw percentage points near 50% and lifts mistakes made when far ahead or behind; small raw gaps under {TIE:g} or within 2 SE aren't flagged so boundary noise doesn't dominate. "
               f"<b>This is one model's opinion: trust which line it prefers more than the size of the gap, and don't read its win chances as your real odds, especially early in the game.</b> "
               f"It deals the opponent random hands, so it doesn't infer anything from what they chose to play. {html.escape(meta['integrity'][0].upper() + meta['integrity'][1:])}.</p>")
    if games:
        out.append(games_html(games, side))

    big = sorted((c for c in chunks if c.get("eval") and is_big(c["eval"])),
                 key=lambda c: (-scaled_gap(c["eval"]), -c["eval"]["gap"]))
    if big:
        out.append(f"<h2 style='border:0;margin-top:12px'>Where the model disagreed ({BIG_GAP:g}+ raw or {BIG_SCALED:g}+ scaled)</h2>"
                   "<div class='tbl-wrap'><table id='disagreements'><thead><tr><th>When</th><th>You</th><th>Model plays</th><th class='n'>Win %</th>"
                   "<th class='n sort-th' data-sort='raw' title='Sort by raw win-percentage gap'>Raw gap</th>"
                   "<th class='n sort-th active' data-sort='scaled' title='Sort by 50%-equivalent log-odds gap'>Scaled (50%-eq) ▾</th></tr></thead><tbody>")
        for c in big:
            e = c["eval"]
            sc = scaled_gap(e)
            best = e["options"][0]
            you = next(r for r in e["options"] if r["is_human"])
            out.append(f"<tr data-raw='{e['gap']:.6f}' data-scaled='{sc:.6f}'>"
                       f"<td><a href='#s{c['step']}'>T{c['turn']} {ar_name(c)}</a></td><td>{html.escape(label(you['card'], you['text']))}</td>"
                       f"<td>{html.escape(label(best['card'], best['text']))}</td>"
                       f"<td class='n wrap'><span class='nw'>{e['you_win']:.1f}%</span> <span class='nw'>→ {e['best_win']:.1f}%</span></td>"
                       f"<td class='n'>{e['gap']:.1f}</td><td class='n'>{sc:.1f}</td></tr>")
        out.append("</tbody></table></div>"
                   "<script>(function(){const t=document.getElementById('disagreements');if(!t)return;"
                   "const hs=t.querySelectorAll('th.sort-th'),tb=t.tBodies[0];"
                   "hs.forEach(h=>h.addEventListener('click',()=>{const k=h.dataset.sort;"
                   "[...tb.rows].sort((a,b)=>parseFloat(b.dataset[k])-parseFloat(a.dataset[k])).forEach(r=>tb.appendChild(r));"
                   "hs.forEach(x=>{const on=x===h;x.classList.toggle('active',on);"
                   "x.textContent=x.textContent.replace(/ ▾$/,'')+(on?' ▾':'');});}));})();</script>")
    if luck and not intro:
        out.append(luck_html(luck, side, chunks, opp_luck=opp_luck))

    # The opponent's headline is asked first but hidden until both are chosen, so it's shown second,
    # unless the human holds the Space Race's box 4 and really did see it first.
    for i in range(len(chunks) - 1):
        a, b = chunks[i], chunks[i + 1]
        foe = "US" if side == "USSR" else "USSR"
        if (a["player"] != side and b["player"] == side and a["phase"] == b["phase"] == "HEADLINE"
                and not a["action"]["text"] and not b["action"]["text"]
                and not (a["before"]["space"][side] >= 4 > a["before"]["space"][foe])):
            chunks[i], chunks[i + 1] = b, a
            if a.get("board_start"):
                b["board_start"], a["board_start"] = a.pop("board_start"), None
    turn = None
    for c in chunks:
        if c["turn"] != turn:
            turn = c["turn"]
            out.append(f"<h2 id='t{turn}'>Turn {turn}</h2>")
            if c.get("board_start"):
                out.append(board_html(c["board_start"], side))
        out.append(chunk_html(c, cards, side))
    out.append("<h2>Final board</h2>" + board_html(data["final"], side))
    out.append(
        "<script>(function(){const b=document.getElementById('theme-toggle');if(!b)return;"
        "const sync=()=>{const l=document.documentElement.dataset.theme==='light';"
        "b.textContent=l?'☾ Dark':'☀ Light';b.setAttribute('aria-pressed',l?'true':'false');"
        "const m=document.querySelector('meta[name=theme-color]');if(m)m.content=l?'#ffffff':'#0b1220';};"
        "sync();b.addEventListener('click',()=>{const nl=document.documentElement.dataset.theme!=='light';"
        "if(nl)document.documentElement.dataset.theme='light';else delete document.documentElement.dataset.theme;"
        "try{localStorage.setItem('ts.review.theme',nl?'light':'dark');}catch(e){}sync();});})();</script></body></html>"
    )
    return "".join(out)


def play_k(reviewer: Dict[str, Any]) -> int:
    inference = reviewer.get("inference") or {}
    return int((inference if inference.get("kind") == "rollout" else DEFAULT_PLAY)["k"])


def ar_name(c: Dict[str, Any]) -> str:
    if c["phase"] == "HEADLINE":
        return "headline"
    if c["ar"] == 0:
        return "setup" if c["turn"] == 1 else "before AR1"
    return f"AR{c['ar']}"


def chunk_html(c: Dict[str, Any], cards: Dict[int, Any], side: str) -> str:
    act = c["action"]
    title = html.escape(label(act["card"], act["text"]))
    delta = " · ".join(html.escape(x) for x in c["changes"])
    rolled = " · ".join(html.escape(x) for x in c["rolled"])
    if c["player"] != side:
        extra = (f'<div class="delta">{rolled}</div>' if rolled else "") + (f'<div class="delta">{delta}</div>' if delta else "")
        return f'<div class="ar opp"><span class="{"u" if c["player"] == "US" else "r"}">{c["player"]}</span> {ar_name(c)}: {title}{extra}</div>'
    e = c.get("eval")
    pills = ""
    big_row = bool(e and is_big(e))
    if e:
        pills += f'<span class="pill">{e["you_win"]:.1f}%</span>'
        sc = scaled_gap(e)
        sc_note = f" ({sc:.1f} scaled)" if abs(sc - e["gap"]) >= 0.5 else ""
        if big_row:
            pills += f'<span class="pill warn">model\'s choice +{e["gap"]:.1f}{sc_note}</span>'
        elif e["gap"] >= TIE:
            pills += f'<span class="pill">model\'s choice +{e["gap"]:.1f}{sc_note}</span>'
        else:
            pills += '<span class="pill ok">matches the model</span>'
    response = " (during the opponent's round)" if c["phasing"] != side and c["phase"] != "HEADLINE" else ""
    used = act.get("card_id")
    hand = "".join(card_chip(x, cards, used) for x in c.get("hand", []))
    parts = [f'<div class="ar{" big" if big_row else ""}" id="s{c["step"]}"><div class="head"><b>{ar_name(c)}{response}</b>{pills}'
             f'<span class="mute small">VP {c["before"]["vp"]:+d} · DEFCON {c["before"]["defcon"]}</span></div>']
    if hand:
        parts.append(f'<div class="hand">{hand}</div>')
    parts.append(f"<div><b>You:</b> {title}</div>")
    if rolled:
        parts.append(f'<div class="delta">{rolled}</div>')
    if delta:
        parts.append(f'<div class="delta">{delta}</div>')
    if e and len(e["options"]) > 1:
        parts.append(options_html(e))
    if c.get("dice"):
        parts.append(dice_html(c["dice"], c))
    parts.append("</div>")
    return "".join(parts)


def play_model_games(meta: Dict[str, Any], a: argparse.Namespace, reviewer: Dict[str, Any], cards: Dict[int, Any],
                     rd: pathlib.Path) -> Dict[str, Any]:
    """The seed played by models (model_games.py), a summary for the report, and two of the games as pages."""
    side = meta["side"]
    if reviewer.get("inference"):
        me = model_games.spec_from_inference(reviewer["path"], reviewer["inference"])
    else:
        me = f"rollout:{reviewer['path']}:4:32:4:z2:earlier:own:keyed:aligned:box4"
    if a.opponent:
        opp, opp_label, opp_search = a.opponent, a.opponent, None
    else:
        path = network_path(meta["opponent"]) if meta.get("opponent") else None
        if path is None:
            if not meta.get("opponent"):
                why = ("this was a two-player game (no AI opponent)" if meta.get("online")
                       else "the game file doesn't name the opponent's network")
            else:
                why = f"{meta['opponent']} isn't on the leaderboard, so its weights can't be checked"
            return dict(skipped=why + ". Pass --opponent to play them anyway.")
        opp, opp_label, opp_search = model_games.spec_from_workbench(path, meta.get("opponent_search")), meta["opponent"], meta.get("opponent_search")
    seed, real = load_actions(meta["replay"])
    t0 = time.time()
    res = model_games.run(seed, side, me, opp, a.model_games, real, a.workers, compare_setup=not a.no_setup_check)
    print(f"model games done in {time.time() - t0:.0f}s", flush=True)
    summary = model_games.summarise(res, side)
    pages: Dict[str, str] = {}
    for want, name in ((True, "a game it won"), (False, "a game it lost")):
        g = next((g for g in sorted(res["own"], key=lambda g: g["k"]) if (g["result"]["winner"] == side) == want), None)
        if g is None:
            continue
        r = g["result"]
        m = dict(meta, undos=0, integrity="",
                 result=dict(winner=r["winner"], end_turn=r["end_turn"], reason=f"final VP {r['vp']:+d} (positive favours the US), DEFCON {r['defcon']}"))
        data = play_by_play(m, a, None, cards, game=(seed, g["steps"]))
        text = (f"Your seed played from the first placement by models: your side by the reviewer, <code>{html.escape(reviewer['label'])}</code>, "
                f"with the search it's rated with; the other by {'the network you faced' if not a.opponent else 'a model chosen by hand (your opponent was a person)'}, <code>{html.escape(opp_label)}</code>"
                f"{' with the workbench search ' + html.escape(opp_search) if opp_search else ''}. Each sees only its own hand. "
                f"The first hands are yours; the dice and later deals follow your seed once play differs. Game {g['k']} of {a.model_games}: "
                f"one sample, not the model's plan for every deal. <a href='play_by_play.html'>Back to your review</a>.")
        fname = f"model_game_{'won' if want else 'lost'}.html"
        (rd / fname).write_text(render(data, m, cards, reviewer, "", intro=(f"Your seed, played by the model as {side}", text)))
        pages[name] = fname
    json.dump(res, open(rd / "model_games.json", "w"), indent=0, default=str)
    return dict(summary=summary, opponent=opp_label, opponent_search=opp_search, me=me, opp=opp, pages=pages)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("game", nargs="?", help="play.html/relay URL, ts-game-*.json record, RoomSnapshot JSON, or .tslog.json replay")
    ap.add_argument("--latest", action="store_true", help="fetch and review the latest non-empty online room from GET /rooms")
    ap.add_argument("--room", help="fetch and review a specific online room ID from GET /rooms")
    ap.add_argument("--side", choices=["USSR", "US"])
    ap.add_argument("--online", action="store_true", help="a two-person online game (play.html): auto-detected for online URLs and online replays")
    ap.add_argument("--relay", help=f"play relay base URL for play.html links (default: TS_PLAY_ENDPOINT or {fetch_online_game.DEFAULT_PLAY_RELAY})")
    ap.add_argument("--token", help=f"Bearer token for GET /rooms (default: TS_PLAY_INDEX_TOKEN or {fetch_online_game.DEFAULT_TOKEN_PATH})")
    ap.add_argument("--allow-engine-mismatch", action="store_true", help="allow replaying an online room created on another engine fingerprint on this build")
    ap.add_argument("--model", help="review with this checkpoint instead of the strongest rated model")
    ap.add_argument("--turns", help="only analyse these turns, e.g. 1,2 (the rest still appear, without analysis)")
    ap.add_argument("--final-worlds", type=int, default=512, help="worlds for comparing whole lines")
    ap.add_argument("--dice-worlds", type=int, default=512, help="worlds for each dice outcome")
    ap.add_argument("--model-games", type=int, default=24, help="whole games on the player's seed, model against model (0 = none)")
    ap.add_argument("--no-setup-check", action="store_true", help="skip the model games with the player's setup forced")
    ap.add_argument("--opponent", help="load_agent spec for the opponent in the model games, when the game file doesn't name it")
    ap.add_argument("--workers", type=int, default=max(1, min(4, (os.cpu_count() or 2) // 2)), help="processes for the model games")
    ap.add_argument("--no-luck", action="store_true", help="skip the luck audit (cards and dice)")
    ap.add_argument("--luck-worlds", type=int, default=luck_audit.DEFAULT_LUCK_WORLDS, help="worlds per deal/roll in the luck audit")
    ap.add_argument("--rerender", action="store_true", help="re-render play_by_play.html from an existing play_by_play.json (or narrative_report.json) without re-running search")
    ap.add_argument("--no-narrative", action="store_true", help="skip turn-line narrative simulations and render legacy play_by_play.html only (used in stage 1 of two-player CI)")
    ap.add_argument("--legacy-html", action="store_true", help="render the legacy per-move HTML layout instead of the turn-line narrative report")
    ap.add_argument("--opp-pbp", type=pathlib.Path, help="optional opponent play_by_play.json for blunder-matched opponent turn lines")
    ap.add_argument("--upload", action="store_true", help="upload the rendered HTML review to the play relay (online games only)")
    ap.add_argument("--no-notify", action="store_true", help="with --upload, skip sending 'Game review ready' notifications")
    a = ap.parse_args()
    if not os.path.exists("rules/cards.json") or not os.path.exists("tools/game_stats.py"):
        fail("run this from the root of a DeepStruggle checkout")

    if a.rerender:
        src = pathlib.Path(a.game)
        doc = json.load(open(src))
        cl = json.load(open("rules/cards.json"))
        cl = cl["cards"] if isinstance(cl, dict) and "cards" in cl else cl
        cards = {int(c["id"]): c for c in (cl if isinstance(cl, list) else cl.values())}
        out_html = src.parent / "play_by_play.html"
        narr_json = src if "turns" in doc else (src.parent / "narrative_report.json")
        if not a.legacy_html and not a.no_narrative and narr_json.exists():
            import narrative_report
            _, countries = narrative_report.load_cards_and_map()
            ndoc = doc if narr_json == src else json.load(open(narr_json))
            if narrative_report.ensure_opp_luck(ndoc, narr_json, a.opp_pbp):
                narr_json.write_text(json.dumps(ndoc, default=str), encoding="utf-8")
            out_html.write_text(narrative_report.render_narrative_html(ndoc, cards, countries), encoding="utf-8")
            side_up = ndoc["side"]
            meta_up = ndoc["meta"]
        else:
            for c in doc["data"]["chunks"]:
                if c.get("eval"):
                    c["eval"]["scaled_gap"] = scaled_gap(c["eval"])
            json.dump(doc, open(src, "w"), indent=0, default=str)
            worlds = f"{a.final_worlds} worlds to value each line, {a.dice_worlds} per dice outcome"
            out_html.write_text(render(doc["data"], doc["meta"], cards, doc["reviewer"], worlds, games=doc.get("games"), luck=doc.get("luck")))
            side_up = doc["data"]["side"]
            meta_up = doc["meta"]
        print(f"REPORT {out_html}")
        if a.upload:
            room = a.room or meta_up.get("room")
            if not room:
                fail("--upload requires an online room (pass --room <room-id> if meta.room is absent)")
            res = fetch_online_game.upload_review(room, side_up, out_html, relay=a.relay, token=a.token, notify=not a.no_notify)
            print(f"UPLOADED {room} {side_up} -> {res.get('reviews')}")
        return

    meta = prepare(a)
    rd = pathlib.Path("reviews") / meta["id"]
    rd.mkdir(parents=True, exist_ok=True)
    print(meta["id"], meta["side"], flush=True)
    if a.model:
        reviewer = dict(path=a.model, label=os.path.basename(a.model), epoch="chosen by hand", elo=float("nan"), se=float("nan"), note="")
    else:
        reviewer = strongest_model()
        newer = newer_networks()
        if newer:
            msg = (f"{len(newer)} network{'s' if len(newer) > 1 else ''} joined the leaderboard after this game's build "
                   f"({', '.join(newer[:3])}{', …' if len(newer) > 3 else ''}); this review uses the strongest as of the game's build")
            print(f"note: {msg}", flush=True)
            reviewer["note"] = "; ".join(x for x in (reviewer["note"], msg) if x)
    print(f"reviewer {reviewer['label']} ({reviewer['epoch']}, Elo {reviewer['elo']:.0f})", flush=True)
    model = load_agent(reviewer["path"], device="cpu").model.eval()
    cl = json.load(open("rules/cards.json"))
    cl = cl["cards"] if isinstance(cl, dict) and "cards" in cl else cl
    cards = {int(c["id"]): c for c in (cl if isinstance(cl, list) else cl.values())}
    t0 = time.time()
    inference = reviewer.get("inference") or {}
    play_cfg = inference if inference.get("kind") == "rollout" else DEFAULT_PLAY
    only = {int(x) for x in a.turns.split(",")} if a.turns else None
    data = play_by_play(meta, a, model, cards, play=play_cfg)
    luck = None if a.no_luck else luck_audit.run_luck_audit(
        meta["replay"], meta["side"], model, cards, online=a.online, worlds=a.luck_worlds, play=play_cfg, only_turns=only
    )
    games = play_model_games(meta, a, reviewer, cards, rd) if a.model_games > 0 else None
    pbp_path = rd / "play_by_play.json"
    json.dump(dict(meta=meta, reviewer=reviewer, data=data, luck=luck, games=games), open(pbp_path, "w"), indent=0, default=str)
    worlds = f"{a.final_worlds} worlds to value each line, {a.dice_worlds} per dice outcome"
    out_html = rd / "play_by_play.html"
    if a.no_narrative or a.legacy_html:
        out_html.write_text(render(data, meta, cards, reviewer, worlds, games=games, luck=luck))
    else:
        import narrative_report
        ndoc = narrative_report.build_narrative_data(pbp_path, opp_pbp_path=a.opp_pbp, turns_filter=only)
        (rd / "narrative_report.json").write_text(json.dumps(ndoc, default=str), encoding="utf-8")
        _, countries = narrative_report.load_cards_and_map()
        out_html.write_text(narrative_report.render_narrative_html(ndoc, cards, countries), encoding="utf-8")
    print(f"done in {time.time() - t0:.0f}s\nREPORT {out_html}")
    if a.upload:
        room = meta.get("room") or a.room
        if not room:
            fail("--upload requires an online room")
        res = fetch_online_game.upload_review(room, meta["side"], out_html, relay=a.relay, token=a.token, notify=not a.no_notify)
        print(f"UPLOADED {room} {meta['side']} -> {res.get('reviews')}")


if __name__ == "__main__":
    main()

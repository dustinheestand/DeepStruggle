#!/usr/bin/env python3
"""Fetch a two-player online Deep Struggle game from the play relay and rebuild a verified .tslog.json replay.

Run from the repo root, with PYTHONPATH=.:build/release:

    fetch_online_game.py <play.html-URL | relay-URL | snapshot.json> [--relay URL] [--out PATH] [--info-only]

Accepts:
  - A play.html or workbench online URL:
      https://dustinheestand.github.io/DeepStruggle/play.html?room=<room>&seat=<secret>[&invite=...]
  - A direct relay snapshot URL:
      https://ts-play-relay.ts-play-relay-worker.workers.dev/rooms/<room>?seat=<secret>
  - A saved RoomSnapshot JSON file fetched from GET /rooms/<room>?seat=<secret>.

Re-drives the room's seed and wire steps under OBS_FEATURES_PERSON_RULES on both seats, checks the
engine fingerprint against the local build, and writes a verified .tslog.json (default:
data/replays/ts_online_<room>.tslog.json). Either seat's secret fetches the complete game; the
snapshot's `side` field automatically identifies which side that link belongs to.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

#: Default play relay for https://dustinheestand.github.io/DeepStruggle/ (TS_PLAY_ENDPOINT).
DEFAULT_PLAY_RELAY = "https://ts-play-relay.ts-play-relay-worker.workers.dev"

_ROOM_RE = re.compile(r"^[A-Za-z0-9_-]{16,32}$")
_RELAY_PATH_RE = re.compile(r"^(.*)/rooms/([A-Za-z0-9_-]{16,32})/?$")
_WORKBENCH_ONLINE_RE = re.compile(r"^ts_workbench_online_([A-Za-z0-9_-]+?)(?:_(US|USSR))?_?\.tslog\.json$")
_ONLINE_REPLAY_RE = re.compile(r"^ts_online_([A-Za-z0-9_-]+?)(?:_review_(US|USSR))?\.tslog\.json$")


def is_online_url(value: str) -> bool:
    """True when `value` looks like a play.html, workbench online, or relay snapshot URL."""
    s = value.strip().strip("<>")
    if s.startswith(("http://", "https://")):
        return True
    return "room=" in s and "seat=" in s


def is_room_snapshot(doc: Any) -> bool:
    """True when a parsed JSON object is a play relay RoomSnapshot (wire steps are 4-int lists)."""
    if not isinstance(doc, dict):
        return False
    if "room" not in doc or "seed" not in doc or "steps" not in doc:
        return False
    if "log" in doc or "metadata" in doc:
        return False
    steps = doc.get("steps")
    if not isinstance(steps, list):
        return False
    return len(steps) == 0 or (isinstance(steps[0], list) and len(steps[0]) == 4)


def parse_online_url(raw: str, relay: Optional[str] = None) -> Tuple[str, str, str, Optional[str]]:
    """Return `(relay_base, room, seat, invite)` from a play.html, workbench, or relay URL."""
    s = raw.strip().strip("<>")
    if not s.startswith(("http://", "https://")) and ("room=" in s and "seat=" in s):
        s = "https://placeholder.local/?" + s.lstrip("?")
    u = urllib.parse.urlparse(s)
    qs = urllib.parse.parse_qs(u.query)
    seat = (qs.get("seat") or [None])[0]
    invite = (qs.get("invite") or [None])[0]

    m = _RELAY_PATH_RE.match(u.path)
    if m:
        prefix, room = m.group(1), m.group(2)
        base = (relay or f"{u.scheme}://{u.netloc}{prefix}").rstrip("/")
    else:
        room = (qs.get("room") or [None])[0]
        base = (relay or os.environ.get("TS_PLAY_ENDPOINT") or DEFAULT_PLAY_RELAY).rstrip("/")

    if not room or not _ROOM_RE.match(room):
        raise ValueError(f"missing or invalid `room` parameter in URL: {raw}")
    if not seat:
        raise ValueError(f"missing `seat` secret in URL: {raw}")
    return base, room, seat, invite


def fetch_room_snapshot(raw_url: str, relay: Optional[str] = None, timeout: int = 30) -> Dict[str, Any]:
    """GET /rooms/<room>?seat=<secret> from the play relay and return the parsed RoomSnapshot."""
    base, room, seat, _ = parse_online_url(raw_url, relay=relay)
    snap_url = f"{base}/rooms/{urllib.parse.quote(room, safe='')}?seat={urllib.parse.quote(seat, safe='')}"
    req = urllib.request.Request(snap_url, headers={"Accept": "application/json", "User-Agent": "deepstruggle-review/1"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace").strip()
        hint = ""
        if exc.code == 404:
            hint = f" (checked relay {base}; pass --relay if this game was played on another relay)"
        elif exc.code == 403 and "not allowed by policy" in body.lower():
            hint = f" (blocked by network sandbox; retry with network access or curl {snap_url} first)"
        raise RuntimeError(f"relay returned HTTP {exc.code} for room {room}: {body or exc.reason}{hint}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(
            f"could not reach play relay {base} ({exc.reason}). "
            f"If running inside a network-restricted sandbox, retry with network access or curl {snap_url} first."
        ) from exc
    if not is_room_snapshot(data):
        raise RuntimeError(f"unexpected response from relay {snap_url}: not a RoomSnapshot")
    return data


def detect_online_replay(path: str, doc: Dict[str, Any]) -> Tuple[bool, Optional[str], Optional[str]]:
    """Inspect a .tslog.json file path and parsed JSON for two-player online markers.

    Returns `(is_online, inferred_side, room_id)`.
    """
    md = doc.get("metadata") if isinstance(doc.get("metadata"), dict) else {}
    online = bool(md.get("online"))
    room: Optional[str] = md.get("room") if isinstance(md.get("room"), str) and md.get("room") else None
    gid = str(md.get("game_id") or "")
    if gid.startswith("online_") and len(gid) > len("online_"):
        online = True
        room = room or gid[len("online_"):]

    file_side: Optional[str] = None
    base = os.path.basename(path)
    m = _WORKBENCH_ONLINE_RE.match(base)
    if m:
        online = True
        if m.group(1) != "practice":
            room = room or m.group(1)
        if m.group(2) in ("US", "USSR"):
            file_side = m.group(2)
    else:
        m2 = _ONLINE_REPLAY_RE.match(base)
        if m2:
            online = True
            room = room or m2.group(1)
            if m2.group(2) in ("US", "USSR"):
                file_side = m2.group(2)
        elif "_online_" in base:
            online = True

    inferred_side: Optional[str] = None
    for cand in (md.get("seat_side"), md.get("review_side"), file_side):
        if cand in ("US", "USSR"):
            inferred_side = str(cand)
            break
    return online, inferred_side, room


def _result_for_snapshot(st: Any, snap: Dict[str, Any]) -> Dict[str, Any]:
    import ts_engine as ts
    from tools.lib.game_ending import classify_game_ending_reason

    terminal = bool(ts.Engine.is_terminal(st))
    abandoned = snap.get("abandoned") if isinstance(snap.get("abandoned"), dict) else None
    if terminal:
        u = float(ts.Engine.get_terminal_utility(st))
        winner = "USSR" if u < 0 else "US" if u > 0 else "DRAW"
        reason = classify_game_ending_reason(st)
    elif abandoned:
        by = str(abandoned.get("by", "?"))
        if abandoned.get("forfeit") and by in ("US", "USSR"):
            winner = "US" if by == "USSR" else "USSR"
            reason = f"{by} resigned"
        else:
            winner = "ABANDONED"
            reason = f"abandoned by {by}"
    else:
        winner = "INCOMPLETE"
        reason = "in progress"
    return {
        "winner": winner,
        "margin": int(st.victory_points),
        "end_turn": int(st.turn),
        "reason": reason,
    }


def rebuild_snapshot(snap: Dict[str, Any], out_path: Optional[pathlib.Path] = None) -> Tuple[pathlib.Path, Dict[str, Any]]:
    """Re-drive a RoomSnapshot through the local C++ engine and write a verified .tslog.json."""
    import ts_engine as ts
    from bindings.action_encoder import ActionEncoder
    from tools.lib.engine_fingerprint import fingerprint
    from tools.lib.game_step import drain_chance, step_checked

    fp = fingerprint()
    room_fp = snap.get("engine")
    if room_fp and room_fp != fp:
        raise RuntimeError(
            f"this checkout's engine ({fp[:12]}…) differs from the room's ({str(room_fp)[:12]}…), "
            f"so the replay isn't trustworthy. Run setup_env.sh <repo> {room_fp} first."
        )

    player_name = {ts.Player.US: "US", ts.Player.USSR: "USSR"}
    seed = int(snap["seed"])
    room = str(snap["room"])
    st = ts.GameState()
    ts.Engine.init_game(st, seed)
    for p in (ts.Player.US, ts.Player.USSR):
        st.seat_obs_features(p, ts.OBS_FEATURES_PERSON_RULES)
    drain_chance(st, context="start")

    steps_out: List[Dict[str, Any]] = []
    for idx, ws in enumerate(snap["steps"], start=1):
        if not isinstance(ws, list) or len(ws) != 4:
            raise RuntimeError(f"step {idx}: malformed wire step {ws!r}")
        dt, p1, p2, flags = int(ws[0]), int(ws[1]), int(ws[2]), int(ws[3])
        ma = ts.MicroAction(ts.DecisionType(dt), p1, p2, flags)
        flat = int(ts.encode_micro_action(st, ma))
        if flat < 0:
            raise RuntimeError(f"step {idx}: wire step {ws} is not legal in this engine build")
        turn = int(st.turn)
        ar = int(st.action_round)
        phase = str(st.current_phase).split(".")[-1]
        player = player_name.get(st.ctx().decision_player, "NONE")
        desc = ActionEncoder.get_action_name(st, flat)
        step_checked(st, ma, context=f"step {idx}")
        drain_chance(st, context=f"step {idx} chance")
        steps_out.append({
            "step_index": idx,
            "turn": turn,
            "ar": ar,
            "phase": phase,
            "player": player,
            "action": {
                "flat_action_idx": flat,
                "decision_type": dt,
                "primary_id": p1,
                "secondary_id": p2,
                "flags": flags,
            },
            "description": desc,
            "state_snapshot": ts.state_to_dict(st),
        })

    result = _result_for_snapshot(st, snap)
    seat_side = snap.get("side") if snap.get("side") in ("US", "USSR") else None
    metadata: Dict[str, Any] = {
        "game_id": f"online_{room}",
        "created_at": snap.get("created", ""),
        "seed": seed,
        "players": {"US": "human", "USSR": "human"},
        "total_steps": len(steps_out),
        "result": result,
        "engine_fingerprint": fp,
        "online": True,
        "room": room,
    }
    if seat_side:
        metadata["seat_side"] = seat_side
    if snap.get("rewinds"):
        metadata["rewinds"] = int(snap["rewinds"])
    if isinstance(snap.get("abandoned"), dict):
        metadata["abandoned"] = snap["abandoned"]

    doc: Dict[str, Any] = {
        "version": "1.0",
        "metadata": metadata,
        "initial_state": {"seed": seed},
        "steps": steps_out,
    }
    dest = out_path if out_path is not None else (pathlib.Path("data/replays") / f"ts_online_{room}.tslog.json")
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(doc), encoding="utf-8")
    return dest, doc


def fetch_and_rebuild(
    source: str,
    relay: Optional[str] = None,
    out_path: Optional[pathlib.Path] = None,
) -> Tuple[pathlib.Path, Dict[str, Any], Dict[str, Any]]:
    """Load a RoomSnapshot (from a URL or local JSON file) and rebuild a verified .tslog.json."""
    if is_online_url(source):
        snap = fetch_room_snapshot(source, relay=relay)
    else:
        snap = json.loads(pathlib.Path(source).read_text(encoding="utf-8"))
        if not is_room_snapshot(snap):
            raise RuntimeError(f"{source} is not a RoomSnapshot JSON")
    dest, doc = rebuild_snapshot(snap, out_path=out_path)
    return dest, doc, snap


def main() -> None:
    ap = argparse.ArgumentParser(
        description="Fetch a two-player online game from the play relay and rebuild a verified .tslog.json replay."
    )
    ap.add_argument("source", help="play.html URL, relay snapshot URL, or saved RoomSnapshot JSON file")
    ap.add_argument("--relay", help=f"Play relay base URL (default: TS_PLAY_ENDPOINT or {DEFAULT_PLAY_RELAY})")
    ap.add_argument("--out", type=pathlib.Path, help="Output .tslog.json path (default: data/replays/ts_online_<room>.tslog.json)")
    ap.add_argument("--save-snapshot", type=pathlib.Path, help="Also save the raw RoomSnapshot JSON to this path")
    ap.add_argument("--info-only", action="store_true", help="Print room metadata (seed, engine, side, step count) without running the engine")
    a = ap.parse_args()

    try:
        if is_online_url(a.source):
            snap = fetch_room_snapshot(a.source, relay=a.relay)
        else:
            snap = json.loads(pathlib.Path(a.source).read_text(encoding="utf-8"))
            if not is_room_snapshot(snap):
                sys.exit(f"fetch_online_game: {a.source} is not a RoomSnapshot JSON")
    except Exception as exc:
        sys.exit(f"fetch_online_game: {exc}")

    if a.save_snapshot is not None:
        a.save_snapshot.parent.mkdir(parents=True, exist_ok=True)
        a.save_snapshot.write_text(json.dumps(snap, indent=2), encoding="utf-8")

    if a.info_only:
        info = {
            "room": snap.get("room"),
            "seed": snap.get("seed"),
            "side": snap.get("side"),
            "engine": snap.get("engine"),
            "created": snap.get("created"),
            "steps": len(snap.get("steps") or []),
            "rewinds": snap.get("rewinds", 0),
            "abandoned": snap.get("abandoned"),
        }
        print(json.dumps(info, indent=2))
        return

    try:
        dest, doc = rebuild_snapshot(snap, out_path=a.out)
    except Exception as exc:
        sys.exit(f"fetch_online_game: {exc}")

    md = doc["metadata"]
    res = md["result"]
    print(
        f"Room {md['room']} (seed {md['seed']}, your link side={md.get('seat_side', '?')}): "
        f"{md['total_steps']} steps, result={res['winner']} (VP {res['margin']:+d}, turn {res['end_turn']}: {res['reason']})"
    )
    if res["winner"] == "INCOMPLETE":
        print("note: this game is still in progress (not terminal or resigned).", file=sys.stderr)
    print(f"REPLAY {dest}")


if __name__ == "__main__":
    main()

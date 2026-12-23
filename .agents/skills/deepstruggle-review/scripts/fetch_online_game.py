#!/usr/bin/env python3
"""Fetch a two-player online Deep Struggle game from the play relay and rebuild a verified .tslog.json replay.

Run from the repo root, with PYTHONPATH=.:build/release:

    fetch_online_game.py --list [--limit 20] [--json]
    fetch_online_game.py --latest [--info-only] [--out PATH]
    fetch_online_game.py --room <room-id> [--info-only] [--out PATH]
    fetch_online_game.py --upload-review <room-id> <USSR|US> <play_by_play.html> [--no-notify]
    fetch_online_game.py <play.html-URL | relay-URL | snapshot.json> [--relay URL] [--out PATH] [--info-only]

Accepts:
  - `--list`, `--latest`, or `--room <room-id>` via the token-gated `GET /rooms` index
    (reads token from `--token`, `TS_PLAY_INDEX_TOKEN`, or git-ignored `data/play_index_token`);
  - A play.html or workbench online URL:
      https://dustinheestand.github.io/DeepStruggle/play.html?room=<room>&seat=<secret>[&invite=...]
  - A direct relay snapshot URL:
      https://ts-play-relay.ts-play-relay-worker.workers.dev/rooms/<room>?seat=<secret>
  - A saved RoomSnapshot JSON file fetched from GET /rooms/<room>?seat=<secret>.

Re-drives the room's seed and wire steps under OBS_FEATURES_PERSON_RULES on both seats, checks the
engine fingerprint against the local build, and writes a verified .tslog.json (default:
data/replays/ts_online_<room>.tslog.json).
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
#: Default git-ignored local path storing the Bearer token for `GET /rooms`.
DEFAULT_TOKEN_PATH = pathlib.Path("data/play_index_token")

_ROOM_RE = re.compile(r"^[A-Za-z0-9_-]{16,32}$")
_RELAY_PATH_RE = re.compile(r"^(.*)/rooms/([A-Za-z0-9_-]{16,32})/?$")
_WORKBENCH_ONLINE_RE = re.compile(r"^ts_workbench_online_([A-Za-z0-9_-]+?)(?:_(US|USSR))?_?\.tslog\.json$")
_ONLINE_REPLAY_RE = re.compile(r"^ts_online_([A-Za-z0-9_-]+?)(?:_review_(US|USSR))?\.tslog\.json$")


def relay_base(relay: Optional[str] = None) -> str:
    return (relay or os.environ.get("TS_PLAY_ENDPOINT") or DEFAULT_PLAY_RELAY).rstrip("/")


def load_index_token(explicit: Optional[str] = None) -> Optional[str]:
    """Read the Bearer token for `GET /rooms` from `--token`, `TS_PLAY_INDEX_TOKEN`, or `data/play_index_token`."""
    if explicit and explicit.strip():
        return explicit.strip()
    env_tok = os.environ.get("TS_PLAY_INDEX_TOKEN", "").strip()
    if env_tok:
        return env_tok
    if DEFAULT_TOKEN_PATH.is_file():
        tok = DEFAULT_TOKEN_PATH.read_text(encoding="utf-8").strip()
        if tok:
            return tok
    return None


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
        base = relay_base(relay)

    if not room or not _ROOM_RE.match(room):
        raise ValueError(f"missing or invalid `room` parameter in URL: {raw}")
    if not seat:
        raise ValueError(f"missing `seat` secret in URL: {raw}")
    return base, room, seat, invite


def _http_request_json(
    url: str,
    method: str = "GET",
    data: Optional[bytes] = None,
    headers: Optional[Dict[str, str]] = None,
    timeout: int = 30,
) -> Any:
    hdrs = {"Accept": "application/json", "User-Agent": "deepstruggle-review/1"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace").strip()
        if exc.code == 403 and "not allowed by policy" in body.lower():
            raise RuntimeError(
                f"relay request blocked by network sandbox (HTTP 403: {body}). "
                f"Retry with network access."
            ) from exc
        raise exc
    except urllib.error.URLError as exc:
        raise RuntimeError(
            f"could not reach play relay ({exc.reason}). "
            f"If running inside a network-restricted sandbox, retry with network access."
        ) from exc


def _http_get_json(url: str, headers: Optional[Dict[str, str]] = None, timeout: int = 30) -> Any:
    return _http_request_json(url, method="GET", headers=headers, timeout=timeout)


def upload_review(
    room: str,
    side: str,
    html_path: pathlib.Path,
    relay: Optional[str] = None,
    token: Optional[str] = None,
    notify: bool = True,
    timeout: int = 30,
) -> Dict[str, Any]:
    """Upload one side's self-contained HTML review to `PUT /rooms/<room>/review/<side>`."""
    if not _ROOM_RE.match(room):
        raise ValueError(f"invalid room id: {room}")
    if side not in ("US", "USSR"):
        raise ValueError(f"side must be US or USSR, got {side!r}")
    tok = load_index_token(token)
    if not tok:
        raise RuntimeError(
            f"no room-index token found. Save your relay's INDEX_TOKEN to {DEFAULT_TOKEN_PATH} "
            f"(git-ignored) or set TS_PLAY_INDEX_TOKEN, or pass --token."
        )
    raw = html_path.read_bytes()
    base = relay_base(relay)
    qs = "" if notify else "?notify=0"
    url = f"{base}/rooms/{urllib.parse.quote(room, safe='')}/review/{side}{qs}"
    try:
        out = _http_request_json(
            url,
            method="PUT",
            data=raw,
            headers={"Authorization": f"Bearer {tok}", "Content-Type": "text/html; charset=utf-8"},
            timeout=timeout,
        )
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"relay returned HTTP {exc.code} uploading {side} review for {room}: {body or exc.reason}") from exc
    return out if isinstance(out, dict) else {"ok": True}


def report_review_status(
    room: str,
    status: str,
    error: str = "",
    relay: Optional[str] = None,
    token: Optional[str] = None,
    timeout: int = 30,
) -> Dict[str, Any]:
    """Report review workflow status (`pending` or `error`) to `POST /rooms/<room>/review-status`."""
    if not _ROOM_RE.match(room):
        raise ValueError(f"invalid room id: {room}")
    tok = load_index_token(token)
    if not tok:
        raise RuntimeError(f"no room-index token found at {DEFAULT_TOKEN_PATH} or TS_PLAY_INDEX_TOKEN")
    base = relay_base(relay)
    url = f"{base}/rooms/{urllib.parse.quote(room, safe='')}/review-status"
    payload = json.dumps({"status": status, **({"error": error[:300]} if error else {})}).encode("utf-8")
    try:
        out = _http_request_json(
            url,
            method="POST",
            data=payload,
            headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"},
            timeout=timeout,
        )
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"relay returned HTTP {exc.code} updating review status for {room}: {body or exc.reason}") from exc
    return out if isinstance(out, dict) else {"ok": True}


def fetch_room_index(
    relay: Optional[str] = None,
    token: Optional[str] = None,
    limit: int = 20,
    timeout: int = 30,
) -> List[Dict[str, Any]]:
    """Fetch recent rooms from `GET /rooms?limit=<limit>` using `INDEX_TOKEN`."""
    tok = load_index_token(token)
    if not tok:
        raise RuntimeError(
            f"no room-index token found. Save your relay's INDEX_TOKEN to {DEFAULT_TOKEN_PATH} "
            f"(git-ignored) or set TS_PLAY_INDEX_TOKEN, or pass --token."
        )
    base = relay_base(relay)
    n = max(1, min(200, limit))
    url = f"{base}/rooms?limit={n}"
    try:
        data = _http_get_json(url, headers={"Authorization": f"Bearer {tok}"}, timeout=timeout)
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace").strip()
        if exc.code == 404:
            raise RuntimeError(
                f"relay {base} returned HTTP 404: room index is not deployed or INDEX_TOKEN is unset on the worker."
            ) from exc
        if exc.code == 401:
            raise RuntimeError(
                f"relay {base} returned HTTP 401: INDEX_TOKEN rejected. Check {DEFAULT_TOKEN_PATH} / TS_PLAY_INDEX_TOKEN."
            ) from exc
        raise RuntimeError(f"relay returned HTTP {exc.code} for GET /rooms: {body or exc.reason}") from exc
    rooms = data.get("rooms") if isinstance(data, dict) else None
    if not isinstance(rooms, list):
        raise RuntimeError(f"unexpected response from {url}: missing `rooms` list")
    return rooms


def fetch_room_snapshot_by_id(
    room: str,
    seat: str,
    relay: Optional[str] = None,
    timeout: int = 30,
) -> Dict[str, Any]:
    """GET /rooms/<room>?seat=<secret> from `relay` and return the parsed RoomSnapshot."""
    base = relay_base(relay)
    snap_url = f"{base}/rooms/{urllib.parse.quote(room, safe='')}?seat={urllib.parse.quote(seat, safe='')}"
    try:
        data = _http_get_json(snap_url, timeout=timeout)
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace").strip()
        hint = ""
        if exc.code == 404:
            hint = f" (checked relay {base}; pass --relay if this game was played on another relay)"
        raise RuntimeError(f"relay returned HTTP {exc.code} for room {room}: {body or exc.reason}{hint}") from exc
    if not is_room_snapshot(data):
        raise RuntimeError(f"unexpected response from relay {snap_url}: not a RoomSnapshot")
    return data


def fetch_room_snapshot(raw_url: str, relay: Optional[str] = None, timeout: int = 30) -> Dict[str, Any]:
    """GET /rooms/<room>?seat=<secret> for a play.html, workbench, or relay URL."""
    base, room, seat, _ = parse_online_url(raw_url, relay=relay)
    return fetch_room_snapshot_by_id(room, seat, relay=base, timeout=timeout)


def resolve_indexed_snapshot(
    room_id: Optional[str] = None,
    relay: Optional[str] = None,
    token: Optional[str] = None,
    include_empty: bool = False,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """Look up a room in `GET /rooms` (specific `room_id`, or newest non-empty room) and fetch its snapshot.

    Returns `(index_entry, snapshot)`.
    """
    rooms = fetch_room_index(relay=relay, token=token, limit=200 if room_id else 20)
    if not rooms:
        raise RuntimeError(
            "the relay's recent-rooms index is empty. Open play.html (My games) once to backfill existing rooms, "
            "or pass a play.html?room=...&seat=... URL directly."
        )
    if room_id:
        entry = next((r for r in rooms if r.get("room") == room_id), None)
        if entry is None:
            raise RuntimeError(f"room {room_id} not found in the relay's recent-rooms index ({len(rooms)} rooms listed)")
    else:
        entry = (
            rooms[0]
            if include_empty
            else next((r for r in rooms if int(r.get("steps") or 0) > 0), rooms[0])
        )
    seats = entry.get("seats") if isinstance(entry.get("seats"), dict) else {}
    secret = seats.get("USSR") or seats.get("US")
    if not isinstance(secret, str) or not secret:
        raise RuntimeError(f"index entry for room {entry.get('room')} has no seat secret")
    snap = fetch_room_snapshot_by_id(str(entry["room"]), secret, relay=relay)
    return entry, snap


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

    terminal = ts.Engine.is_terminal(st)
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


def rebuild_snapshot(
    snap: Dict[str, Any],
    out_path: Optional[pathlib.Path] = None,
    record_seat_side: bool = True,
    allow_engine_mismatch: bool = False,
) -> Tuple[pathlib.Path, Dict[str, Any]]:
    """Re-drive a RoomSnapshot through the local C++ engine and write a verified .tslog.json."""
    import ts_engine as ts
    from bindings.action_encoder import ActionEncoder
    from tools.lib.engine_fingerprint import fingerprint
    from tools.lib.game_step import drain_chance, step_checked

    fp = fingerprint()
    room_fp = snap.get("engine")
    engine_mismatch = bool(room_fp and room_fp != fp)
    if engine_mismatch:
        if not allow_engine_mismatch:
            raise RuntimeError(
                f"this checkout's engine ({fp[:12]}…) differs from the room's ({str(room_fp)[:12]}…), "
                f"so the replay isn't trustworthy. Run setup_env.sh <repo> {room_fp} first."
            )
        print(
            f"fetch_online_game: warning: this checkout's engine ({fp[:12]}…) differs from the room's "
            f"({str(room_fp)[:12]}…); continuing with --allow-engine-mismatch",
            file=sys.stderr,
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
        flat = ts.encode_micro_action(st, ma)
        if flat < 0:
            raise RuntimeError(f"step {idx}: wire step {ws} is not legal in this engine build")
        turn = st.turn
        ar = st.action_round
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
    seat_side = snap.get("side") if record_seat_side and snap.get("side") in ("US", "USSR") else None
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
    if engine_mismatch:
        metadata["room_engine_fingerprint"] = str(room_fp)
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
    allow_engine_mismatch: bool = False,
) -> Tuple[pathlib.Path, Dict[str, Any], Dict[str, Any]]:
    """Load a RoomSnapshot (from a URL or local JSON file) and rebuild a verified .tslog.json."""
    if is_online_url(source):
        snap = fetch_room_snapshot(source, relay=relay)
    else:
        snap = json.loads(pathlib.Path(source).read_text(encoding="utf-8"))
        if not is_room_snapshot(snap):
            raise RuntimeError(f"{source} is not a RoomSnapshot JSON")
    dest, doc = rebuild_snapshot(
        snap, out_path=out_path, record_seat_side=True, allow_engine_mismatch=allow_engine_mismatch
    )
    return dest, doc, snap


def fetch_indexed_and_rebuild(
    room_id: Optional[str] = None,
    relay: Optional[str] = None,
    token: Optional[str] = None,
    out_path: Optional[pathlib.Path] = None,
    include_empty: bool = False,
    allow_engine_mismatch: bool = False,
) -> Tuple[pathlib.Path, Dict[str, Any], Dict[str, Any]]:
    """Look up a room in `GET /rooms` (specific `room_id`, or latest non-empty) and rebuild a verified .tslog.json."""
    _, snap = resolve_indexed_snapshot(room_id=room_id, relay=relay, token=token, include_empty=include_empty)
    dest, doc = rebuild_snapshot(
        snap, out_path=out_path, record_seat_side=False, allow_engine_mismatch=allow_engine_mismatch
    )
    return dest, doc, snap


def _local_fingerprint() -> Optional[str]:
    try:
        from tools.lib.engine_fingerprint import fingerprint
        return fingerprint()
    except Exception:
        return None


def _print_index(rooms: List[Dict[str, Any]], as_json: bool) -> None:
    if as_json:
        print(json.dumps({"rooms": rooms}, indent=2))
        return
    if not rooms:
        print("No rooms in the relay index yet. Open play.html (Your games) once to backfill existing rooms.")
        return
    fp = _local_fingerprint()
    print(f"Recent online rooms ({len(rooms)}, newest updated first):")
    for i, r in enumerate(rooms, 1):
        ab = r.get("abandoned")
        if isinstance(ab, dict):
            status = f"resigned ({ab.get('by')})" if ab.get("forfeit") else f"abandoned ({ab.get('by')})"
        else:
            status = "active/finished"
        eng = str(r.get("engine") or "")
        eng_tag = ""
        if fp and eng:
            eng_tag = "  engine=ok" if eng == fp else f"  engine=DIFFERS({eng[:8]})"
        upd = str(r.get("updated") or r.get("created") or "")[:19].replace("T", " ")
        print(
            f"  {i:2d}. {r.get('room')}  updated {upd}Z  "
            f"{int(r.get('steps') or 0):4d} steps  seed {int(r.get('seed') or 0):6d}  {status}{eng_tag}"
        )


def main() -> None:
    ap = argparse.ArgumentParser(
        description="List or fetch two-player online games from the play relay and rebuild verified .tslog.json replays."
    )
    ap.add_argument("source", nargs="?", help="play.html URL, relay snapshot URL, or saved RoomSnapshot JSON file")
    ap.add_argument("--list", action="store_true", help="List recent rooms from the relay's token-gated index (GET /rooms)")
    ap.add_argument("--latest", action="store_true", help="Fetch the most recently updated non-empty room from GET /rooms")
    ap.add_argument("--room", help="Fetch a specific room ID from GET /rooms (no seat secret needed)")
    ap.add_argument("--upload-review", nargs=3, metavar=("ROOM", "SIDE", "HTML"), help="Upload an HTML review to the relay for ROOM and SIDE (US|USSR)")
    ap.add_argument("--report-review-error", nargs=2, metavar=("ROOM", "MESSAGE"), help="Report an auto-review workflow failure back to the relay")
    ap.add_argument("--no-notify", action="store_true", help="With --upload-review, skip sending 'Game review ready' notifications")
    ap.add_argument("--limit", type=int, default=20, help="Max rooms to list with --list (1..200)")
    ap.add_argument("--include-empty", action="store_true", help="With --latest, don't skip 0-step rooms")
    ap.add_argument("--json", action="store_true", help="With --list, emit raw JSON")
    ap.add_argument("--relay", help=f"Play relay base URL (default: TS_PLAY_ENDPOINT or {DEFAULT_PLAY_RELAY})")
    ap.add_argument("--token", help=f"Bearer token for GET /rooms (default: TS_PLAY_INDEX_TOKEN or {DEFAULT_TOKEN_PATH})")
    ap.add_argument("--out", type=pathlib.Path, help="Output .tslog.json path (default: data/replays/ts_online_<room>.tslog.json)")
    ap.add_argument("--save-snapshot", type=pathlib.Path, help="Also save the raw RoomSnapshot JSON to this path")
    ap.add_argument("--info-only", action="store_true", help="Print room metadata (seed, engine, side, step count) without running the engine")
    ap.add_argument(
        "--allow-engine-mismatch",
        action="store_true",
        help="Allow replaying a room created on another engine fingerprint on this build (still verifies every wire step is legal)",
    )
    a = ap.parse_args()

    try:
        if a.upload_review:
            room_id, side, html_file = a.upload_review
            res = upload_review(room_id, side, pathlib.Path(html_file), relay=a.relay, token=a.token, notify=not a.no_notify)
            print(f"UPLOADED {room_id} {side} -> {res.get('reviews')}")
            return

        if a.report_review_error:
            room_id, msg = a.report_review_error
            report_review_status(room_id, "error", error=msg, relay=a.relay, token=a.token)
            print(f"REPORTED ERROR {room_id}: {msg}")
            return

        if a.list:
            rooms = fetch_room_index(relay=a.relay, token=a.token, limit=a.limit)
            _print_index(rooms, as_json=a.json)
            return

        from_index = bool(a.latest or a.room)
        if from_index:
            _, snap = resolve_indexed_snapshot(
                room_id=a.room, relay=a.relay, token=a.token, include_empty=a.include_empty
            )
        elif a.source:
            if is_online_url(a.source):
                snap = fetch_room_snapshot(a.source, relay=a.relay)
            else:
                snap = json.loads(pathlib.Path(a.source).read_text(encoding="utf-8"))
                if not is_room_snapshot(snap):
                    sys.exit(f"fetch_online_game: {a.source} is not a RoomSnapshot JSON")
        else:
            ap.error("provide a URL/snapshot file, or one of --list, --latest, --room <id>")
            return
    except Exception as exc:
        sys.exit(f"fetch_online_game: {exc}")

    if a.save_snapshot is not None:
        a.save_snapshot.parent.mkdir(parents=True, exist_ok=True)
        a.save_snapshot.write_text(json.dumps(snap, indent=2), encoding="utf-8")

    if a.info_only:
        info = {
            "room": snap.get("room"),
            "seed": snap.get("seed"),
            "side": None if from_index else snap.get("side"),
            "engine": snap.get("engine"),
            "created": snap.get("created"),
            "steps": len(snap.get("steps") or []),
            "rewinds": snap.get("rewinds", 0),
            "abandoned": snap.get("abandoned"),
        }
        print(json.dumps(info, indent=2))
        return

    try:
        dest, doc = rebuild_snapshot(
            snap,
            out_path=a.out,
            record_seat_side=not from_index,
            allow_engine_mismatch=a.allow_engine_mismatch,
        )
    except Exception as exc:
        sys.exit(f"fetch_online_game: {exc}")

    md = doc["metadata"]
    res = md["result"]
    side_note = f", your link side={md['seat_side']}" if md.get("seat_side") else ""
    print(
        f"Room {md['room']} (seed {md['seed']}{side_note}): "
        f"{md['total_steps']} steps, result={res['winner']} (VP {res['margin']:+d}, turn {res['end_turn']}: {res['reason']})"
    )
    if res["winner"] == "INCOMPLETE":
        print("note: this game is still in progress (not terminal or resigned).", file=sys.stderr)
    print(f"REPLAY {dest}")


if __name__ == "__main__":
    main()

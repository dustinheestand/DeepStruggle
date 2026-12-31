"""Unit tests for play.html's tactical intelligence, radar/loupe/full-board SVG, and replay bookmarks."""
from __future__ import annotations

from pathlib import Path

from tests.web.js_runner import PUBLIC, run_ts


def test_play_tactical_alarms_lenses_radar_and_replay_helpers(tmp_path: Path) -> None:
    out = run_ts("play_tactical.ts", str(tmp_path), PUBLIC)
    failed = [k for k, ok in out["checks"].items() if not ok]
    assert not failed, f"{failed}: {out}"

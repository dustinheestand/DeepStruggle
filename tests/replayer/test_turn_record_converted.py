"""P65: a converted human game carries the turn record, filled by the steps the converter drives.

The converter drives every decision through the engine (and repairs positions to the log between entries with
setters, which write no entry), so at each emitted decision the record holds the turn so far: the two headline
cards first, and every decision emitted earlier in the turn at its place in the stream.
"""
from __future__ import annotations

from typing import Any, List, Tuple

import ts_engine as ts

from tests.replay_corpus import ReplayCorpus
from tools.lib.ts_replayer_convert import convert_game

SELECT_CARD = 1


def test_a_converted_game_fills_the_record(corpus: ReplayCorpus) -> None:
    replay_id = int(corpus.files()[0].name.split(".")[0])
    seen: List[Tuple[int, str, Any, list]] = []

    def on_decision(state: ts.GameState, mover: Any, entry: Any, chosen: int) -> None:
        ma = ts.decode_flat_action(state, chosen)
        seen.append((int(state.turn), state.current_phase.name, (int(ma.decision_type), int(ma.primary_id)),
                     list(state.turn_record())))

    conv = convert_game(corpus.game(replay_id), on_decision=on_decision)
    assert conv.failure is None and len(seen) > 100
    matched = 0
    for (turn, phase, action, rec), (turn2, _p2, _a2, rec2) in zip(seen, seen[1:]):
        if phase == "ACTION_ROUND":
            assert [e[0] for e in rec[:2]] == [SELECT_CARD, SELECT_CARD], (turn, rec[:2])   # the headline, first
        if turn2 == turn and len(rec2) > len(rec):
            # The decision emitted here is among the turn's next entries (the next, but for the second headline
            # card, written after the first at the reveal).
            assert rec2[:len(rec)] == rec
            assert action in [(e[0], e[1]) for e in rec2[len(rec):len(rec) + 2]], (turn, phase, action)
            matched += 1
    assert matched > 100, matched

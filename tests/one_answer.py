"""Answer the questions the engine asks whatever the hand when the hand leaves one answer.

Since 2026-12-14 (owner: "Delete shortcuts", engine/AGENTS.md section 22) Blockade and Latin American Debt Crisis
ask the US whether to discard a card of 3+ Ops even when it holds none ("done" its one answer), and Missile Envy asks
its giver even when one card qualifies (that card its one answer). Auto-advance plays such a question itself; a test
that steps without it plays them here, which is what the engine used to do at once.
"""

from __future__ import annotations

import numpy as np
import ts_engine as ts

from tools.lib.game_step import drain_chance

#: Blockade, Missile Envy, Latin American Debt Crisis.
ALWAYS_ASKED = (10, 49, 95)


def answer_one_answer_questions(state: ts.GameState) -> int:
    """Play every pending always-asked question whose hand leaves one legal answer; how many were played."""
    played = 0
    while not ts.Engine.is_terminal(state):
        ctx = state.ctx()
        if (ctx.decision_type != ts.DecisionType.SELECT_CARD or int(ctx.resolving_card) not in ALWAYS_ASKED
                or ctx.decision_player == ts.Player.NONE):
            break
        legal = np.flatnonzero(np.asarray(ts.Engine.get_flat_action_mask(state, False, False)))
        if len(legal) != 1:
            break
        ts.Engine.step_flat(state, int(legal[0]))
        drain_chance(state)
        played += 1
    return played

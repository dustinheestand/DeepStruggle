/**
 * The online game (game/online.ts) on a GameSession: its steps on the wire, a fresh deal from the
 * room's seed, the relay's steps played, and simultaneous headline selection when neither side
 * holds Space Race box 4 (Man in Earth Orbit) alone. Shared by the pages (play/main.ts, main.ts)
 * and the test (tests/web/js/online_play.ts), so the test plays exactly what the pages play.
 */
import { GameSession } from "./session";
import { Seat, WireStep, otherSeat } from "./online_protocol";
import { SEATS } from "./seats";
import { WasmEngine } from "../engine/wasm_engine";
import { GameState, MicroAction } from "../types";

export function sessionSteps(s: GameSession): WireStep[] {
  return s.steps.map(x => [x.action.decision_type, x.action.primary_id, x.action.secondary_id ?? 0, x.action.flags ?? 0]);
}

/** A fresh deal from the room's seed, both sides seated as people: the current rules. */
export function startOnlineGame(s: GameSession, seed: number): void {
  s.newGame(seed);
  for (const [, player] of SEATS) s.engine.seat(player, s.engine.currentRules);
}

/** Play the relay's steps: never a forced die, the engine rolls from the seed. */
export function applyWireSteps(s: GameSession, steps: readonly WireStep[]): string | null {
  for (const [decision_type, primary_id, secondary_id, flags] of steps) {
    const why = s.apply({ decision_type, primary_id, secondary_id, flags }, 0, { source: "human", analysis: false });
    if (why) return why;
  }
  return null;
}

/** Both sides choose their headline card at the same time when neither holds Space Race box 4
 *  (Man in Earth Orbit) alone. The engine asks US first, then USSR; the relay holds each pick
 *  secret until both are in, then appends [US, USSR]. */
export function isSimultaneousHeadline(s: GameState): boolean {
  return !s.is_terminal &&
    s.current_phase_name === "HEADLINE" &&
    s.headline_stage === 0 &&
    !s.headline_us_card &&
    !s.headline_ussr_card &&
    !s.decision_context.resolving_card &&
    (s.space.US >= 4) === (s.space.USSR >= 4);
}

/**
 * The engine's own headline SELECT_CARD decision for `side` during a simultaneous headline.
 * The engine always opens with US first; for USSR we probe the engine on a snapshot (stepping any
 * legal US choice, reading USSR's mask, and restoring) so the page never restates a rule and
 * never leaks US's card.
 */
export function simultaneousHeadlineDecision(engine: WasmEngine, full: GameState, side: Seat):
    Pick<GameState, "decision_context" | "legal_actions"> | null {
  if (!isSimultaneousHeadline(full)) return null;
  if (side === "US") {
    return { decision_context: full.decision_context, legal_actions: full.legal_actions };
  }
  const usLegal = full.legal_actions.valid_ids || [];
  if (!usLegal.length) return null;
  const snap = engine.snapshot();
  try {
    const id = usLegal[0];
    const refused = engine.step({
      decision_type: engine.layout.decision_types.SELECT_CARD,
      primary_id: id,
      secondary_id: 0,
      flags: id === 0 ? 128 : 0,
    }, 0);
    if (refused) return null;
    const ussr = engine.display();
    return {
      decision_context: ussr.decision_context,
      legal_actions: {
        ...ussr.legal_actions,
        can_confirm_done: !!engine.mask(false)[engine.layout.confirm_done_index],
      },
    };
  } finally {
    engine.restore(snap);
  }
}

/** Check `action` against `side`'s engine-derived legal headline choices: null, or why refused. */
export function validateSimultaneousHeadline(engine: WasmEngine, full: GameState, side: Seat, action: MicroAction): string | null {
  const dec = simultaneousHeadlineDecision(engine, full, side);
  if (!dec) return "not a simultaneous headline";
  if (action.decision_type !== engine.layout.decision_types.SELECT_CARD) {
    return "the action is for a different decision than the one open";
  }
  if (!(dec.legal_actions.valid_ids || []).includes(action.primary_id)) {
    return "the engine refused the action";
  }
  return null;
}

/** Adjust a redacted display state for `side` during a simultaneous headline: open with `side`'s
 *  own legal headline choices until `side` commits, then hidden waiting on the other side. */
export function viewForSimultaneousHeadline(engine: WasmEngine, full: GameState, shown: GameState,
                                            side: Seat, alreadyPicked: boolean): GameState {
  if (!isSimultaneousHeadline(full)) return shown;
  if (alreadyPicked) {
    const other = otherSeat(side);
    return {
      ...shown,
      view_hidden_decision: true,
      decision_context: { ...shown.decision_context, decision_player: other },
      legal_actions: { ...shown.legal_actions, decision_player: other, valid_ids: [], valid_action_labels: {}, can_confirm_done: false },
    };
  }
  const dec = simultaneousHeadlineDecision(engine, full, side);
  if (!dec) return shown;
  return {
    ...shown,
    view_hidden_decision: false,
    decision_context: dec.decision_context,
    legal_actions: dec.legal_actions,
  };
}

#pragma once
// P65 (owner, 2026-12-14, "Level 1"): the turn record -- the current turn's PUBLIC engine micro-actions, in order,
// each with the raw local facts at the time (GameState::turn_record; the entry layout is TurnRecordEntry's).
//
// One writer: StateMachine::step, right after step_impl succeeds (`write_step`). Whatever applies an action --
// Engine::step / step_flat, auto-advance and the forced settles, the batch runner, the searches' copies, the
// page -- passes through it, so a forced or auto-advanced step is written exactly as a chosen one. Cleared at the
// top of StateMachine::start_turn. Nothing here is read by a rule: a game is the same with or without the record.
//
// What is written:
//   * every applied micro-action, as the engine applied it, who acted, and the card being resolved;
//   * the headline: nothing at the first choice, both cards at the second ("Both headlines selected"), the first
//     chooser's then the second's -- never a card before it is revealed;
//   * a die (ROLL_DIE): the realized dice in the forced-die form, so the entry replays its roll -- primary the
//     acting side's die, secondary the opponent's (a realignment's), except the Summit, whose forced form is the
//     US's die then the USSR's, and the Olympic Games, the sponsor's raw die then the opponent's; who = the roller;
//   * the three random picks a handler draws with no decision of its own, as the card choice they would be:
//     Five Year Plan's discard (who: the USSR), Terrorism's discard(s) (who: the side discarding), Grain Sales'
//     draw (who: the US) -- SELECT_CARD with the card, after the step's own entry;
//   * not the turn's cleanup (a "die" that rolls nothing and deals the next hands), nor a step that ends the turn
//     or the setup (the record is cleared within it).
// Facts: for an entry that points at a country -- a POINT_NODE on 0..83, or the die of a coup, a realignment or a
// war (roll_target), where the result is -- both sides' influence there just before and just after the step;
// DEFCON and VP after the step, for every entry.
#include <atomic>
#include <cstdint>
#include "game_state.hpp"
#include "micro_action.hpp"

namespace ts::turn_record {

constexpr uint8_t NO_COUNTRY = 127;

// How many entries were dropped by a full record, process-wide (a diagnostic; the state's own `overflow` flag is
// what the observation shows).
inline std::atomic<uint64_t> overflow_drops{0};

inline uint8_t who_code(Player p) noexcept {
    return p == Player::US ? 1 : (p == Player::USSR ? 2 : 0);
}

inline Player who_of(const TurnRecordEntry& e) noexcept {
    const uint8_t w = (e.head >> 3) & 0x3;
    return w == 1 ? Player::US : (w == 2 ? Player::USSR : Player::NONE);
}
inline DecisionType decision_type_of(const TurnRecordEntry& e) noexcept { return static_cast<DecisionType>(e.head & 0x7); }
inline uint8_t flags_of(const TurnRecordEntry& e) noexcept { return static_cast<uint8_t>(e.head & 0xE0); }
inline uint16_t tail_of(const TurnRecordEntry& e) noexcept {
    return static_cast<uint16_t>(e.tail_lo | (static_cast<uint16_t>(e.tail_hi) << 8));
}
inline uint8_t country_of(const TurnRecordEntry& e) noexcept { return static_cast<uint8_t>(tail_of(e) & 0x7F); }
inline uint8_t defcon_of(const TurnRecordEntry& e) noexcept { return static_cast<uint8_t>((tail_of(e) >> 7) & 0x7); }
inline int8_t vp_of(const TurnRecordEntry& e) noexcept {
    const int v = (tail_of(e) >> 10) & 0x3F;
    return static_cast<int8_t>(v >= 32 ? v - 64 : v);
}

// An entry: `ma` as applied, `who`, the card being resolved, the country its facts are of (NO_COUNTRY: none) with
// both sides' influence there before the step (`us_before`, `ussr_before`) and in `post`, and DEFCON and VP of `post`.
inline TurnRecordEntry make(const MicroAction& ma, Player who, uint8_t card, uint8_t country, uint8_t us_before,
                            uint8_t ussr_before, const GameState& post) noexcept {
    TurnRecordEntry e{};
    e.head = static_cast<uint8_t>((static_cast<uint8_t>(ma.decision_type) & 0x7) | (who_code(who) << 3) |
                                  (ma.flags & 0xE0));
    e.primary = ma.primary_id;
    e.secondary = ma.secondary_id;
    e.card = card;
    if (country < 84) {
        e.us_before = us_before;
        e.ussr_before = ussr_before;
        e.us_after = post.countries[country].us_influence;
        e.ussr_after = post.countries[country].ussr_influence;
    } else {
        country = NO_COUNTRY;
    }
    const int vp = post.victory_points < -32 ? -32 : (post.victory_points > 31 ? 31 : post.victory_points);
    const uint16_t tail = static_cast<uint16_t>((country & 0x7F) | ((post.defcon & 0x7) << 7) |
                                                ((static_cast<unsigned>(vp) & 0x3F) << 10));
    e.tail_lo = static_cast<uint8_t>(tail & 0xFF);
    e.tail_hi = static_cast<uint8_t>(tail >> 8);
    return e;
}

inline void clear(GameState& s) noexcept {
    s.turn_record.count = 0;
    s.turn_record.overflow = 0;
    s.turn_record.entries = {};
}

// Append, or -- the record full -- stop recording this turn: the flag is set and the drop counted, never a failure.
inline void append(GameState& s, const TurnRecordEntry& e) noexcept {
    TurnRecord& r = s.turn_record;
    if (r.overflow || r.count >= TurnRecord::CAPACITY) {
        r.overflow = 1;
        overflow_drops.fetch_add(1, std::memory_order_relaxed);
        return;
    }
    r.entries[r.count++] = e;
}

// The random picks a handler draws within a step (Five Year Plan, Terrorism, Grain Sales), staged here and written
// by write_step after the step's own entry. Per thread: a step runs on one thread, and StateMachine::step empties
// it before every step, so a handler called outside a step (a test) leaves nothing behind that a step would write.
struct Draw {
    Player who;
    uint8_t resolving;
    uint8_t card;
};
struct Staged {
    static constexpr uint8_t MAX = 8;
    Draw draws[MAX];
    uint8_t n = 0;
};
inline thread_local Staged staged{};

inline void stage_draw(Player who, uint8_t resolving, uint8_t card) noexcept {
    if (staged.n < Staged::MAX) staged.draws[staged.n++] = Draw{who, resolving, card};
}

}  // namespace ts::turn_record

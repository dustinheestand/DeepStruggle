"""The phone page (play.html): regional effect chips in continents and mobile decision drawer sizing.

Regional ongoing effects appear inside the continent tile(s) they affect (and in that region's
header when opened), while global effects stay in the "In effect" section below the tiles. On
Turn 10 Headline with 9 Late War cards in hand, all 9 cards fit in the decision bar without
clipping; when a decision overflows a short viewport, the scroll cue marks it until scrolled.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict, Iterator, List, Tuple

import pytest

import ts_engine as ts
from tests.web.test_e2e_card_choices import _us_action_round, browser, site  # noqa: F401 (fixtures)

CHERNOBYL_REGION_SHIFT = 40
AFRICA = 3
MISSILE_ENVY = 49
SE_ASIA_SCORING = 38
WARGAMES = 100
# Nine Late War / long-named headline-legal cards to stress the 2-column hand layout on Turn 10.
NINE_LONG_CARDS: List[int] = [77, 89, 95, 68, 46, 52, 27, 82, 91]


@pytest.fixture
def play_phone(browser: Any, site: str) -> Iterator[Any]:  # noqa: F811
    ctx = browser.new_context(viewport={"width": 390, "height": 780}, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    page.goto(f"{site}/play.html")
    page.wait_for_selector("[data-start='practice']")
    page.click("[data-start='practice']")
    page.wait_for_selector(".tiles .tile")
    yield page
    ctx.close()


def _load(page: Any, state: ts.GameState) -> None:
    page.evaluate(
        "json => { window.__play.session.loadPosition(json, ''); window.__play.update(); }",
        state.to_save_json(),
    )


def _turn10_headline_with_nine_cards() -> ts.GameState:
    state = ts.GameState()
    ts.Engine.init_game(state, 12345)
    while state.current_phase == ts.Phase.SETUP:
        legal = [i for i, v in enumerate(ts.ActionMask.generate_flat_mask(state)) if v]
        ts.Engine.step_flat(state, legal[0])
    save = state.to_save_dict()
    save["turn"] = 10
    s = ts.state_from_save_dict(save)
    us_hand = ts.hand_of(ts.Player.US)
    for cid in range(1, 111):
        if s.get_card_location(cid) == us_hand:
            s.set_card_location(cid, ts.CardLocation.DISCARD_PILE)
    for cid in NINE_LONG_CARDS:
        s.set_card_location(cid, us_hand)
    return s


def test_regional_effects_appear_inside_their_continents_and_global_below(play_phone: Any) -> None:
    s = _us_action_round(7)
    s.set_card_location(MISSILE_ENVY, ts.hand_of(ts.Player.US))
    save = s.to_save_dict()
    bits = ts.EffectBits
    save["persistent_effects"] = (
        bits.NATO_CANCELED_FRANCE
        | bits.WILLY_BRANDT_PLAYED
        | bits.NATO_CANCELED_WEST_GERMANY
        | bits.MARSHALL_PLAN_PLAYED
        | bits.SHUTTLE_DIPLOMACY_ACTIVE
        | bits.DEATH_SQUADS_US
        | bits.CHERNOBYL_ACTIVE
        | (AFRICA << CHERNOBYL_REGION_SHIFT)
        | bits.CONTAINMENT_ACTIVE
    )
    save["forced_card_player"] = int(ts.Player.US)
    save["forced_card_id"] = MISSILE_ENVY
    _load(play_phone, ts.state_from_save_dict(save))

    def tile_chips(region: str) -> List[str]:
        return play_phone.locator(f".tile[data-region='{region}'] .tile-effects .chip-effect").all_inner_texts()

    europe = tile_chips("Europe")
    assert europe == [
        "De Gaulle (no NATO in France)",
        "Marshall Plan (allows NATO)",
        "Willy Brandt (no NATO in W. Germany)",
    ], europe
    assert all(not label.startswith("NATO") for label in europe)

    assert tile_chips("Asia") == ["Shuttle Diplomacy (-1 USSR BG)"]
    assert tile_chips("Middle East") == ["Shuttle Diplomacy (-1 USSR BG)"]
    assert tile_chips("Africa") == ["Chernobyl (no USSR Ops)"]
    assert tile_chips("Central America") == ["Death Squads (US +1, USSR -1)"]
    assert tile_chips("South America") == ["Death Squads (US +1, USSR -1)"]

    global_chips = play_phone.locator(".effects .chip-effect").all_inner_texts()
    assert global_chips == [
        "Containment (US +1 Op)",
        "Missile Envy (US must play for Ops)",
    ], global_chips

    # Once NATO itself is active, the Marshall Plan prerequisite chip is spent and hidden.
    save["persistent_effects"] |= bits.NATO_ACTIVE
    _load(play_phone, ts.state_from_save_dict(save))
    europe_after_nato = tile_chips("Europe")
    assert "NATO" in europe_after_nato
    assert "Marshall Plan (allows NATO)" not in europe_after_nato


def test_tapping_continent_chip_opens_effect_sheet_not_region(play_phone: Any) -> None:
    s = _us_action_round(7)
    save = s.to_save_dict()
    bits = ts.EffectBits
    save["persistent_effects"] = bits.CHERNOBYL_ACTIVE | (AFRICA << CHERNOBYL_REGION_SHIFT)
    _load(play_phone, ts.state_from_save_dict(save))

    play_phone.tap(".tile[data-region='Africa'] .chip-effect[data-effect='CHERNOBYL_ACTIVE']")
    sheet = play_phone.locator("#play-sheet")
    assert sheet.is_visible()
    sheet_text = sheet.inner_text()
    assert "Chernobyl: Africa (no USSR Ops)" in sheet_text
    assert "Africa" in sheet_text
    # Stays on the board view rather than navigating into the region.
    assert play_phone.locator(".tiles").is_visible()

    play_phone.tap("#play-sheet-close")
    assert not sheet.is_visible()

    # Tapping the tile itself opens the region view, which also shows the region's effect chips.
    play_phone.tap(".tile[data-region='Africa'] .tile-name")
    assert play_phone.locator(".region-head").is_visible()
    assert play_phone.locator(".region-effects .chip-effect").all_inner_texts() == ["Chernobyl (no USSR Ops)"]


@pytest.mark.parametrize("width,height", [(390, 780), (360, 740)])
def test_turn_10_headline_all_9_cards_fit_without_clipping(browser: Any, site: str, width: int, height: int) -> None:
    ctx = browser.new_context(viewport={"width": width, "height": height}, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    try:
        page.goto(f"{site}/play.html")
        page.wait_for_selector("[data-start='practice']")
        page.click("[data-start='practice']")
        page.wait_for_selector(".tiles .tile")
        _load(page, _turn10_headline_with_nine_cards())

        cards = page.locator("#play-decision-cards .card")
        assert cards.count() == 9
        bar_box = page.locator("#play-decision").bounding_box()
        assert bar_box is not None and bar_box["y"] + bar_box["height"] <= height + 1
        for i in range(9):
            box = cards.nth(i).bounding_box()
            assert box is not None
            assert box["y"] >= bar_box["y"] - 1
            assert box["y"] + box["height"] <= bar_box["y"] + bar_box["height"] + 1
            assert box["y"] + box["height"] <= height + 1
        assert "more-below" not in (page.get_attribute("#play-decision", "class") or "").split()
    finally:
        ctx.close()


def test_overflowing_decision_shows_scroll_cue_and_reaches_last_option(browser: Any, site: str) -> None:
    ctx = browser.new_context(viewport={"width": 390, "height": 430}, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    try:
        page.goto(f"{site}/play.html")
        page.wait_for_selector("[data-start='practice']")
        page.click("[data-start='practice']")
        page.wait_for_selector(".tiles .tile")
        _load(page, _turn10_headline_with_nine_cards())

        bar = page.locator("#play-decision")
        assert "more-below" in (bar.get_attribute("class") or "").split()
        assert bar.get_attribute("data-more") == "▾ Scroll for more"

        bar.evaluate("el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); }")
        assert "more-below" not in (bar.get_attribute("class") or "").split()
        last_box = page.locator("#play-decision-cards .card").nth(8).bounding_box()
        assert last_box is not None and last_box["y"] + last_box["height"] <= 431
    finally:
        ctx.close()


def test_sea_scoring_hidden_once_removed_from_game(play_phone: Any) -> None:
    # Active in the deck or discarded (can still be reshuffled): SEA scoring stays visible.
    for loc in (ts.CardLocation.DRAW_DECK, ts.CardLocation.DISCARD_PILE):
        s = _us_action_round(7)
        s.set_card_location(SE_ASIA_SCORING, loc)
        _load(play_phone, s)
        assert play_phone.locator(".tile[data-region='Asia'] .tile-sea").count() == 1

    # Check Asia Map and Grid views before removal.
    play_phone.tap(".tile[data-region='Asia'] .tile-name")
    assert "1 VP a country, Thailand 2" in play_phone.locator("#play-main").inner_text()
    play_phone.tap("[data-region-view='grid']")
    assert "1 VP a country, Thailand 2" in play_phone.locator("#play-main").inner_text()
    play_phone.tap("[data-back]")

    # Once Southeast Asia Scoring (#38) is removed from the game, all SEA scoring lines vanish,
    # while the Southeast Asia country cards / grouping stay for other events.
    s = _us_action_round(7)
    s.set_card_location(SE_ASIA_SCORING, ts.CardLocation.REMOVED_FROM_GAME)
    _load(play_phone, s)
    assert play_phone.locator(".tile[data-region='Asia'] .tile-sea").count() == 0

    play_phone.tap(".tile[data-region='Asia'] .tile-name")
    assert "1 VP a country, Thailand 2" not in play_phone.locator("#play-main").inner_text()
    assert play_phone.locator(".play-label", has_text="Southeast Asia").count() == 1
    assert play_phone.locator(".ccard .ccard-name", has_text="Thailand").count() == 1

    play_phone.tap("[data-region-view='map']")
    assert "1 VP a country, Thailand 2" not in play_phone.locator("#play-main").inner_text()
    assert play_phone.locator(".sea-key").count() == 0
    assert play_phone.locator(".rmap .mcard").count() >= 15


ANDROID_CHROME_UA = (
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36"
)


def test_android_standalone_zero_inset_reserves_nav_bar_clearance(browser: Any, site: str) -> None:
    # Emulate an installed Android WebAPK (412x809) where Chrome draws behind the system nav bar
    # while reporting 0px for safe-area-inset-bottom and safe-area-max-inset-bottom.
    standalone_ctx = browser.new_context(
        viewport={"width": 412, "height": 809},
        is_mobile=True,
        has_touch=True,
        user_agent=ANDROID_CHROME_UA,
    )
    standalone_ctx.add_init_script("""
        const orig = window.matchMedia.bind(window);
        window.matchMedia = (q) => q === '(display-mode: standalone)'
          ? { matches: true, media: q, onchange: null, addListener() {}, removeListener() {},
              addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }
          : orig(q);
    """)
    page = standalone_ctx.new_page()
    try:
        page.goto(f"{site}/play.html")
        page.wait_for_selector("[data-start='practice']")
        assert page.evaluate("getComputedStyle(document.body).paddingBottom") == "48px"
        assert page.locator(".play-viewport").count() == 0
        main_box = page.locator("#play-main").bounding_box()
        assert main_box is not None and main_box["y"] + main_box["height"] <= 809 - 48 + 1

        page.click("[data-start='practice']")
        page.wait_for_selector(".tiles .tile")
        _load(page, _turn10_headline_with_nine_cards())

        bar_box = page.locator("#play-decision").bounding_box()
        assert bar_box is not None and bar_box["y"] + bar_box["height"] <= 809 - 48 + 1
        cards = page.locator("#play-decision-cards .card")
        assert cards.count() == 9
        for i in range(9):
            box = cards.nth(i).bounding_box()
            assert box is not None and box["y"] + box["height"] <= 809 - 48 + 1
        assert "more-below" not in (page.get_attribute("#play-decision", "class") or "").split()
    finally:
        standalone_ctx.close()

    # In a normal Android browser tab (not standalone), no fallback bottom padding is added.
    tab_ctx = browser.new_context(
        viewport={"width": 412, "height": 809},
        is_mobile=True,
        has_touch=True,
        user_agent=ANDROID_CHROME_UA,
    )
    tab_page = tab_ctx.new_page()
    try:
        tab_page.goto(f"{site}/play.html")
        tab_page.wait_for_selector("[data-start='practice']")
        assert tab_page.evaluate("getComputedStyle(document.body).paddingBottom") == "0px"
    finally:
        tab_ctx.close()


def test_history_splits_multi_player_turn_by_player(play_phone: Any) -> None:
    """When one player triggers the other's Event and then spends Ops on the same country, History
    shows each player's actions separately rather than cancelling them into one net delta."""
    olympics, eeu = 20, 29
    poland, east_germany, yugoslavia, hungary, italy = 15, 14, 18, 17, 10
    s = _us_action_round(7)
    save = s.to_save_dict()
    save["turn"] = 8
    save["action_round"] = 1
    save["phasing_player"] = int(ts.Player.US)
    save["ctx_stack"][0]["decision_player"] = int(ts.Player.US)
    save["ctx_stack"][0]["decision_type"] = int(ts.DecisionType.SELECT_CARD)
    save["ctx_stack"][0]["resolving_card"] = 0
    us_hand = int(ts.hand_of(ts.Player.US))
    ussr_hand = int(ts.hand_of(ts.Player.USSR))
    discard = int(ts.CardLocation.DISCARD_PILE)
    for cid in range(1, 111):
        if save["card_locations"][cid] in (us_hand, int(ts.CardLocation.HAND_US_KNOWN), ussr_hand, int(ts.CardLocation.HAND_USSR_KNOWN)):
            save["card_locations"][cid] = discard
    for cid in (olympics, 1, 2):
        save["card_locations"][cid] = us_hand
    for cid in (eeu, 3, 4):
        save["card_locations"][cid] = ussr_hand
    save["ussr_influence"][poland] = 4
    save["us_influence"][poland] = 0
    save["ussr_influence"][east_germany] = 3
    save["us_influence"][east_germany] = 0
    save["ussr_influence"][yugoslavia] = 3
    save["us_influence"][yugoslavia] = 0
    save["ussr_influence"][hungary] = 1
    save["us_influence"][hungary] = 0
    save["us_influence"][italy] = 2
    save["ussr_influence"][italy] = 0
    _load(play_phone, ts.state_from_save_dict(save))

    # Drive: US plays Olympic Games (Ops: Influence in Italy), then USSR plays East European Unrest
    # (US Event first), US removes 2 USSR from Poland / East Germany / Yugoslavia, and USSR adds 1
    # USSR back to Poland + 2 to Hungary.
    play_phone.evaluate(f"""() => {{
      const app = window.__play;
      const L = app.engine.layout;
      const act = (dt, p) => app.act({{ decision_type: dt, primary_id: p, secondary_id: 0, flags: 0 }});
      act(L.decision_types.SELECT_CARD, {olympics});
      act(L.decision_types.SELECT_PLAY_MODE, L.resolutions.OPS_INFLUENCE);
      act(L.decision_types.POINT_NODE, {italy});
      act(L.decision_types.POINT_NODE, {italy});
      act(L.decision_types.SELECT_CARD, {eeu});
      act(L.decision_types.SELECT_PLAY_MODE, L.resolutions.EVENT);
      act(L.decision_types.POINT_NODE, {poland});
      act(L.decision_types.POINT_NODE, {east_germany});
      act(L.decision_types.POINT_NODE, {yugoslavia});
      act(L.decision_types.SELECT_OP_MODE, L.op_modes.INFLUENCE);
      act(L.decision_types.POINT_NODE, {poland});
      act(L.decision_types.POINT_NODE, {hungary});
      act(L.decision_types.POINT_NODE, {hungary});
    }}""")

    play_phone.tap("button.play-tab[data-tab='history']")
    play_phone.wait_for_selector(".entry .entry-parts")
    top = play_phone.locator(".entry").first
    parts = top.locator(".entry-part")
    assert parts.count() == 2
    us_text = parts.nth(0).inner_text()
    ussr_text = parts.nth(1).inner_text()
    assert "US" in us_text and "East European Unrest" in us_text and "Poland −2" in us_text, us_text
    assert "USSR" in ussr_text and "Ops: Influence" in ussr_text and "Poland +1" in ussr_text, ussr_text
    assert "Poland −1" not in top.inner_text(), top.inner_text()


def test_die_roll_modal_shows_visual_dice_and_full_upshot(play_phone: Any) -> None:
    """After a player's own die roll, play.html opens a centered modal with visual SVG dice and
    the full board upshot (region counts, country Influence, DEFCON), without duplicating the roll
    as plain text."""
    red_scare = 31  # 4-Op neutral card: roll (1..6) + 4 = 5..10 always beats Iran defense 4.
    iran = 25
    s = _us_action_round(7)
    save = s.to_save_dict()
    save["turn"] = 1
    save["action_round"] = 1
    save["defcon"] = 5
    save["phasing_player"] = int(ts.Player.USSR)
    save["ctx_stack"][0]["decision_player"] = int(ts.Player.USSR)
    save["ctx_stack"][0]["decision_type"] = int(ts.DecisionType.SELECT_CARD)
    save["ctx_stack"][0]["resolving_card"] = 0
    ussr_hand = int(ts.hand_of(ts.Player.USSR))
    save["card_locations"][red_scare] = ussr_hand
    save["us_influence"][iran] = 2
    save["ussr_influence"][iran] = 0
    _load(play_phone, ts.state_from_save_dict(save))

    play_phone.evaluate(f"""() => {{
      const app = window.__play;
      const L = app.engine.layout;
      app.act({{ decision_type: L.decision_types.SELECT_CARD, primary_id: {red_scare}, secondary_id: 0, flags: 0 }});
      app.act({{ decision_type: L.decision_types.SELECT_PLAY_MODE, primary_id: L.resolutions.OPS_COUP, secondary_id: 0, flags: 0 }});
      app.act({{ decision_type: L.decision_types.POINT_NODE, primary_id: {iran}, secondary_id: 0, flags: 0 }});
    }}""")

    sheet = play_phone.locator("#play-sheet")
    assert sheet.is_visible()
    assert "play-sheet-outcome" in (sheet.get_attribute("class") or "").split()
    text = sheet.inner_text()
    assert "What happened" in text, text
    assert "Red Scare/Purge" in text, text
    assert "Middle East" in text, text
    assert "Iran" in text, text
    assert "DEFCON 5→4" in text, text
    assert "🎲" not in text, f"Visual die card should replace plain text roll: {text}"
    assert sheet.locator(".outcome-rolls .roll-row.roll-ok svg.die.die-ussr").count() == 1

    play_phone.tap("[data-close-sheet]")
    assert not sheet.is_visible()
    assert "play-sheet-outcome" not in (sheet.get_attribute("class") or "").split()


def test_live_opponent_move_and_headline_modals(play_phone: Any) -> None:
    """When actively viewing play.html online, live opponent moves and simultaneous headline reveals
    open (or extend) the outcome modal, skip when backgrounded, and never clobber form sheets."""
    red_scare, eeu, destal = 31, 29, 33
    iran = 25
    s = _us_action_round(7)
    save = s.to_save_dict()
    save["turn"] = 1
    save["action_round"] = 1
    save["defcon"] = 5
    save["phasing_player"] = int(ts.Player.USSR)
    save["ctx_stack"][0]["decision_player"] = int(ts.Player.USSR)
    save["ctx_stack"][0]["decision_type"] = int(ts.DecisionType.SELECT_CARD)
    save["ctx_stack"][0]["resolving_card"] = 0
    save["card_locations"][red_scare] = int(ts.hand_of(ts.Player.USSR))
    save["us_influence"][iran] = 2
    save["ussr_influence"][iran] = 0
    _load(play_phone, ts.state_from_save_dict(save))

    # Seat the page as US online and deliver a live USSR coup in Iran in two incremental batches
    # (first card + mode, then the coup click) to verify opening and extending in place.
    play_phone.evaluate(f"""() => {{
      const app = window.__play;
      app.practice = false;
      app.online = {{
        side: "US", seed: 7, status: "online",
        online: {{ US: true, USSR: true }}, seen: {{ US: "here", USSR: "here" }},
        abandoned: null, headline: null, push() {{}},
      }};
      app.update(false);
      const L = app.engine.layout;
      const from1 = app.session.steps.length + 1;
      app.session.apply({{ decision_type: L.decision_types.SELECT_CARD, primary_id: {red_scare}, secondary_id: 0, flags: 0 }}, 0);
      app.session.apply({{ decision_type: L.decision_types.SELECT_PLAY_MODE, primary_id: L.resolutions.OPS_COUP, secondary_id: 0, flags: 0 }}, 0);
      const to1 = app.session.steps.length;
      app.committed = to1;
      app.update(false);
      app.onLiveMoves({{ from: from1, to: to1, by: "USSR", resolvedHeadline: false }});
    }}""")

    sheet = play_phone.locator("#play-sheet")
    assert sheet.is_visible()
    first_text = sheet.inner_text()
    assert "USSR moved" in first_text and "Red Scare/Purge" in first_text, first_text
    assert "your move" not in first_text, first_text

    # Second live batch arrives while the modal is still open: extends in place with the die roll,
    # upshot, and "your move" badge.
    play_phone.evaluate(f"""() => {{
      const app = window.__play;
      const L = app.engine.layout;
      const from2 = app.session.steps.length + 1;
      app.session.apply({{ decision_type: L.decision_types.POINT_NODE, primary_id: {iran}, secondary_id: 0, flags: 0 }}, 4);
      const to2 = app.session.steps.length;
      app.committed = to2;
      app.update(false);
      app.onLiveMoves({{ from: from2, to: to2, by: "USSR", resolvedHeadline: false }});
    }}""")

    assert sheet.is_visible()
    text = sheet.inner_text()
    assert "USSR moved" in text, text
    assert "your move" in text, text
    assert "Iran" in text and "DEFCON 5→4" in text, text
    assert sheet.locator(".outcome-rolls .roll-row svg.die.die-ussr").count() == 1

    # Escape closes the modal cleanly.
    play_phone.keyboard.press("Escape")
    assert not sheet.is_visible()

    # Open a form sheet (Resign confirmation): a live opponent move must not clobber it.
    play_phone.evaluate("""() => {
      const app = window.__play;
      app.askResign();
      app.onLiveMoves({ from: 1, to: app.session.steps.length, by: "USSR", resolvedHeadline: false });
    }""")
    assert sheet.is_visible()
    assert "Resign this game?" in sheet.inner_text()
    play_phone.tap("[data-close-sheet]")
    assert not sheet.is_visible()

    # When backgrounded (visibilityState === "hidden"), live moves do not pop up the modal.
    play_phone.evaluate("""() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      const app = window.__play;
      app.onLiveMoves({ from: 1, to: app.session.steps.length, by: "USSR", resolvedHeadline: false });
    }""")
    assert not sheet.is_visible()

    # Restore visibility and check simultaneous headline reveal modal (even when `by === me`).
    hl_state = _turn10_headline_with_nine_cards()
    hl_save = hl_state.to_save_dict()
    hl_save["card_locations"][eeu] = int(ts.hand_of(ts.Player.US))
    hl_save["card_locations"][destal] = int(ts.hand_of(ts.Player.USSR))
    _load(play_phone, ts.state_from_save_dict(hl_save))
    play_phone.evaluate(f"""() => {{
      Object.defineProperty(document, "visibilityState", {{ configurable: true, get: () => "visible" }});
      const app = window.__play;
      const L = app.engine.layout;
      const from = app.session.steps.length + 1;
      app.session.apply({{ decision_type: L.decision_types.SELECT_CARD, primary_id: {eeu}, secondary_id: 0, flags: 0 }}, 0);
      app.session.apply({{ decision_type: L.decision_types.SELECT_CARD, primary_id: {destal}, secondary_id: 0, flags: 0 }}, 0);
      const to = app.session.steps.length;
      app.committed = to;
      app.update(false);
      app.onLiveMoves({{ from, to, by: "US", resolvedHeadline: true }});
    }}""")
    assert sheet.is_visible()
    hl_text = sheet.inner_text()
    assert "Headlines revealed" in hl_text, hl_text
    assert "East European Unrest" in hl_text and "De-Stalinization" in hl_text, hl_text
    assert "Resolution Order:" in hl_text, hl_text


def test_prominent_notes_card_and_editor_on_play_page(play_phone: Any) -> None:
    """The Board pins a prominent notes card right at the top, opens a form sheet on one tap,
    persists edits across reloads, lights up the tab indicator, and is not clobbered by live moves."""
    card = play_phone.locator("#play-main .notes-card")
    assert card.is_visible()
    assert "notes-empty" in (card.get_attribute("class") or "").split()
    # Pinned above the region tiles.
    card_box = card.bounding_box()
    tiles_box = play_phone.locator(".tiles").bounding_box()
    assert card_box is not None and tiles_box is not None and card_box["y"] < tiles_box["y"]

    # One tap opens the editor sheet; typing updates the pinned card, tab badge, and localStorage.
    card.tap()
    sheet = play_phone.locator("#play-sheet")
    assert sheet.is_visible()
    textarea = play_phone.locator("#play-notes-input")
    textarea.fill("Watch Asia Scoring\nHold 4-op for Blockade")
    assert "has-notes" in (play_phone.locator(".play-notes-btn").get_attribute("class") or "").split()

    # Live opponent move arriving while editing must not clobber the form sheet.
    play_phone.evaluate("""() => {
      const app = window.__play;
      app.onLiveMoves({ from: 1, to: 1, by: "USSR", resolvedHeadline: false });
    }""")
    assert textarea.is_visible()
    assert textarea.input_value() == "Watch Asia Scoring\nHold 4-op for Blockade"

    play_phone.tap("[data-close-sheet]")
    assert not sheet.is_visible()
    assert "has-notes" in (card.get_attribute("class") or "").split()
    assert "Watch Asia Scoring" in card.locator(".notes-card-body").inner_text()
    assert "Hold 4-op for Blockade" in card.locator(".notes-card-body").inner_text()

    # Persists in localStorage across reload into practice.
    play_phone.reload()
    play_phone.wait_for_selector("[data-start='practice']")
    play_phone.click("[data-start='practice']")
    play_phone.wait_for_selector("#play-main .notes-card.has-notes")
    assert "Watch Asia Scoring" in play_phone.locator("#play-main .notes-card-body").inner_text()

    # Quick-access button in tabs opens editor from any tab; Clear empties it.
    play_phone.tap("button.play-tab[data-tab='hand']")
    play_phone.tap(".play-notes-btn")
    assert play_phone.locator("#play-notes-input").input_value() == "Watch Asia Scoring\nHold 4-op for Blockade"
    play_phone.tap("[data-notes-clear]")
    assert play_phone.locator("#play-notes-input").input_value() == ""
    play_phone.tap("[data-close-sheet]")
    assert "has-notes" not in (play_phone.locator(".play-notes-btn").get_attribute("class") or "").split()


def test_notes_cursor_stays_put_across_relay_echoes_on_play_page(play_phone: Any) -> None:
    """Editing in the middle of the notes sheet keeps the caret in place across same-text relay
    echoes, stale in-flight echoes while continuing to type, reconnect syncs, and leading newlines,
    and adjusts the caret smoothly if another device edits the note while focused."""
    card = play_phone.locator("#play-main .notes-card")
    card.tap()
    textarea = play_phone.locator("#play-notes-input")
    assert textarea.is_visible()

    # Simulate an online room's debounced sync cycle on the open notes editor.
    result = play_phone.evaluate("""() => {
      const app = window.__play;
      const ta = document.getElementById("play-notes-input");
      app.practice = false;
      app.room = "cursorRoom000001";
      app.online = {
        side: "US",
        status: "online",
        sent: [],
        sendNote(text) { this.sent.push(text); },
        hasPendingNote() { return false; },
      };

      // 1. Place cursor in the middle, edit locally, and receive matching relay echo (previously
      //    assigned `input.value = this.noteText` unconditionally, jumping caret to the end).
      ta.focus();
      ta.value = "Line 1 edit\\nLine 2\\nLine 3";
      ta.setSelectionRange(11, 11);
      app.editNoteLocally(ta.value);
      app.onRemoteNote({ text: "Line 1 edit\\nLine 2\\nLine 3", updatedAt: 100 }, false);
      const afterMatchingEcho = {
        value: ta.value,
        start: ta.selectionStart,
        end: ta.selectionEnd,
        dirty: app.noteDirty,
      };

      // 2. Continue typing while an older flushed save ("T1") echoes back: must NOT revert text
      //    or jump the cursor, and must keep noteDirty=true until "T2" echoes.
      ta.value = "Line 1 edit!\\nLine 2\\nLine 3";
      ta.setSelectionRange(12, 12);
      app.editNoteLocally(ta.value);
      app.onRemoteNote({ text: "Line 1 edit\\nLine 2\\nLine 3", updatedAt: 101 }, false);
      const afterStaleEcho = {
        value: ta.value,
        start: ta.selectionStart,
        end: ta.selectionEnd,
        dirty: app.noteDirty,
      };

      // Matching echo for "T2" clears dirty without moving cursor.
      app.onRemoteNote({ text: "Line 1 edit!\\nLine 2\\nLine 3", updatedAt: 102 }, false);
      const afterNewAck = {
        value: ta.value,
        start: ta.selectionStart,
        end: ta.selectionEnd,
        dirty: app.noteDirty,
      };

      // 3. Reconnect sync with unchanged text must not jump cursor.
      app.onRemoteNote({ text: "Line 1 edit!\\nLine 2\\nLine 3", updatedAt: 102 }, true);
      const afterSync = {
        value: ta.value,
        start: ta.selectionStart,
        end: ta.selectionEnd,
      };

      // 4. Genuine edit from another device appended at the end while clean and focused keeps caret
      //    anchored at offset 12 instead of jumping to the end.
      app.onRemoteNote({ text: "Line 1 edit!\\nLine 2\\nLine 3\\nFrom desktop", updatedAt: 103 }, false);
      const afterRemoteAppend = {
        value: ta.value,
        start: ta.selectionStart,
        end: ta.selectionEnd,
      };

      // 5. Genuine edit from another device prepended before the caret shifts caret forward cleanly.
      app.onRemoteNote({ text: "PRE: Line 1 edit!\\nLine 2\\nLine 3\\nFrom desktop", updatedAt: 104 }, false);
      const afterRemotePrepend = {
        value: ta.value,
        start: ta.selectionStart,
        end: ta.selectionEnd,
      };

      // 6. Leading newline survives close and reopen.
      ta.value = "\\nLeading blank line";
      app.editNoteLocally(ta.value);
      app.onRemoteNote({ text: "\\nLeading blank line", updatedAt: 105 }, false);
      app.closeSheet();
      app.openNotesSheet();
      const reopenedValue = document.getElementById("play-notes-input")?.value;
      app.closeSheet();
      return {
        afterMatchingEcho, afterStaleEcho, afterNewAck,
        afterSync, afterRemoteAppend, afterRemotePrepend, reopenedValue,
      };
    }""")

    assert result["afterMatchingEcho"] == {
        "value": "Line 1 edit\nLine 2\nLine 3",
        "start": 11,
        "end": 11,
        "dirty": False,
    }
    assert result["afterStaleEcho"] == {
        "value": "Line 1 edit!\nLine 2\nLine 3",
        "start": 12,
        "end": 12,
        "dirty": True,
    }
    assert result["afterNewAck"] == {
        "value": "Line 1 edit!\nLine 2\nLine 3",
        "start": 12,
        "end": 12,
        "dirty": False,
    }
    assert result["afterSync"] == {
        "value": "Line 1 edit!\nLine 2\nLine 3",
        "start": 12,
        "end": 12,
    }
    assert result["afterRemoteAppend"] == {
        "value": "Line 1 edit!\nLine 2\nLine 3\nFrom desktop",
        "start": 12,
        "end": 12,
    }
    assert result["afterRemotePrepend"] == {
        "value": "PRE: Line 1 edit!\nLine 2\nLine 3\nFrom desktop",
        "start": 17,
        "end": 17,
    }
    assert result["reopenedValue"] == "\nLeading blank line"


def test_battlegrounds_are_larger_and_starred_on_play_page(play_phone: Any) -> None:
    """Battlegrounds are physically larger purple starred cards on play.html's region maps (with
    zero card overlaps across all six regions) and in Grid view, keeping Bulgaria distinct."""
    for region in ("Europe", "Asia", "Middle East", "Africa", "Central America", "South America"):
        play_phone.tap(f".tile[data-region='{region}'] .tile-name")
        play_phone.wait_for_selector(".rmap .mcard")
        metrics = play_phone.evaluate("""() => {
          const cards = [...document.querySelectorAll('.rmap .mcard')].map(el => ({
            title: el.getAttribute('title') || '',
            bg: el.classList.contains('mcard-bg'),
            x: parseFloat(el.style.left), y: parseFloat(el.style.top),
            w: parseFloat(el.style.width), h: parseFloat(el.style.height),
          }));
          let overlaps = 0;
          for (let i = 0; i < cards.length; i++) {
            for (let j = i + 1; j < cards.length; j++) {
              const a = cards[i], b = cards[j];
              if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) overlaps++;
            }
          }
          return { cards, overlaps };
        }""")
        assert metrics["overlaps"] == 0, (region, metrics)
        bgs = [c for c in metrics["cards"] if c["bg"]]
        non_bgs = [c for c in metrics["cards"] if not c["bg"]]
        assert bgs and non_bgs, region
        assert all(c["w"] > non_bgs[0]["w"] and c["h"] > non_bgs[0]["h"] for c in bgs), (region, bgs[0], non_bgs[0])
        play_phone.tap("[data-back]")

    # Inspect Europe specifically: battlegrounds carry ★, Bulgaria stays non-BG, and no BG badge toggle exists.
    play_phone.tap(".tile[data-region='Europe'] .tile-name")
    assert play_phone.locator(".mcard-bg .mc-bg-star").first.is_visible()
    assert play_phone.locator("[data-toggle-bg-badge]").count() == 0
    bulgaria = play_phone.locator(".mcard[title$='Bulgaria']")
    assert bulgaria.count() == 1 and "mcard-bg" not in (bulgaria.get_attribute("class") or "").split()

    # Grid view shows ★ on battlegrounds only.
    play_phone.tap("[data-region-view='grid']")
    assert play_phone.locator(".ccard-bg .bg-star").first.is_visible()
    assert play_phone.locator(".ccard:not(.ccard-bg) .bg-star").count() == 0

    # Start screen settings has no BG badge option.
    play_phone.tap(".play-games")
    play_phone.wait_for_selector("[data-start='practice']")
    assert play_phone.locator("[data-pref-bg-badge]").count() == 0


def test_game_over_outcome_modal_on_play_page(play_phone: Any) -> None:
    """Finishing a game (by engine win, live opponent move, or resignation) opens a centered
    outcome modal on play.html with verdict, reason, VP/turn, deciding play, and Result reopen."""
    # Set up Turn 1 US AR1 with Wargames (card #100) at DEFCON 2 and US leading +10 VP so playing
    # Wargames for its Event (branch 0 = end game) ends the game immediately for the US.
    s = _us_action_round(7)
    save = s.to_save_dict()
    save["defcon"] = 2
    save["victory_points"] = 10
    s = ts.state_from_save_dict(save)
    s.set_card_location(WARGAMES, ts.hand_of(ts.Player.US))
    _load(play_phone, s)

    # 1. Uncommitted online game-ending move opens the modal with Send move + Undo.
    play_phone.evaluate(f"""() => {{
      const app = window.__play;
      app.practice = false;
      app.room = "roomgameovertest01";
      app.seat = "us-seat";
      app.online = {{
        side: "US", seed: 7, status: "online",
        online: {{ US: true, USSR: true }}, seen: {{ US: "here", USSR: "here" }},
        abandoned: null, headline: null, reviews: null, push() {{}},
      }};
      app.wasOver = false;
      app.committed = app.session.steps.length;
      app.update(false);
      const L = app.engine.layout;
      const from = app.session.steps.length + 1;
      app.session.apply({{ decision_type: L.decision_types.SELECT_CARD, primary_id: {WARGAMES}, secondary_id: 0, flags: 0 }}, 0);
      app.session.apply({{ decision_type: L.decision_types.SELECT_PLAY_MODE, primary_id: L.resolutions.EVENT, secondary_id: 0, flags: 0 }}, 0);
      app.session.apply({{ decision_type: L.decision_types.CHOOSE_BRANCH, primary_id: 0, secondary_id: 0, flags: 0 }}, 0);
      app.__testRange = {{ from, to: app.session.steps.length }};
      app.update(false);
    }}""")

    sheet = play_phone.locator("#play-sheet")
    assert sheet.is_visible()
    assert "play-sheet-gameover" in (sheet.get_attribute("class") or "").split()
    assert sheet.locator("[data-send]").is_visible()
    assert sheet.locator("[data-undo]").is_visible()

    # 2. Committing / receiving the live ending updates the modal to the committed outcome view.
    play_phone.evaluate("""() => {
      const app = window.__play;
      const { from, to } = app.__testRange;
      app.committed = to;
      app.update(false);
      app.onLiveMoves({ from, to, by: "US", resolvedHeadline: false });
    }""")

    assert sheet.is_visible()
    assert "play-sheet-gameover" in (sheet.get_attribute("class") or "").split()
    assert sheet.locator("[data-send]").count() == 0
    text = sheet.inner_text()
    assert "Victory!" in text, text
    assert "US wins" in text, text
    assert "wargames" in text.lower(), text
    assert "Wargames" in text, text

    # Dismissing persists ts.play.gameover.<room>; update() does not re-open it, Result button does.
    play_phone.tap("#play-sheet [data-close-sheet]")
    assert not sheet.is_visible()
    assert play_phone.evaluate("localStorage.getItem('ts.play.gameover.roomgameovertest01')") == "1"
    play_phone.evaluate("window.__play.update(false)")
    assert not sheet.is_visible()

    play_phone.tap("#play-commit [data-show-result]")
    assert sheet.is_visible()
    assert "Victory!" in sheet.inner_text()
    play_phone.keyboard.press("Escape")
    assert not sheet.is_visible()

    # Resignation on a fresh room also opens the Game Over modal with the resignation reason.
    s2 = _us_action_round(7)
    _load(play_phone, s2)
    play_phone.evaluate("""() => {
      const app = window.__play;
      app.room = "roomresigntest0002";
      app.wasOver = false;
      app.online = {
        side: "US", seed: 7, status: "online",
        online: { US: true, USSR: true }, seen: { US: "here", USSR: "here" },
        abandoned: { by: "USSR", at: "now", forfeit: true }, headline: null, reviews: null, push() {},
      };
      app.update(false);
    }""")
    assert sheet.is_visible()
    rtext = sheet.inner_text()
    assert "Victory!" in rtext and "US wins" in rtext and "USSR resigned" in rtext, rtext


def test_cross_region_ghosts_show_current_influence_on_play_region_maps(play_phone: Any) -> None:
    """Region maps on play.html show adjacent cross-region countries as dashed ghost cards with
    current influence (replacing the old text arrows), never as target buttons, and tapping a ghost
    opens its country sheet with a jump button to its region."""
    by_name: Dict[str, int] = {
        c["name"]: int(c["id"])
        for c in json.loads((Path(__file__).resolve().parents[2] / "rules" / "map.json").read_text())["countries"]
    }
    s = _us_action_round(7)
    save = s.to_save_dict()
    save["us_influence"][by_name["Iran"]] = 0
    save["ussr_influence"][by_name["Iran"]] = 3
    save["us_influence"][by_name["Pakistan"]] = 1
    save["ussr_influence"][by_name["Pakistan"]] = 0
    save["us_influence"][by_name["Afghanistan"]] = 0
    save["ussr_influence"][by_name["Afghanistan"]] = 2
    s = ts.state_from_save_dict(save)
    _load(play_phone, s)

    expected_ghosts: Dict[str, Tuple[int, int]] = {
        "Europe": (3, 3),
        "Middle East": (5, 5),
        "Asia": (1, 2),
        "Africa": (4, 4),
        "Central America": (1, 1),
        "South America": (1, 1),
    }
    for region, (want_ghosts, want_links) in expected_ghosts.items():
        play_phone.tap(f".tile[data-region='{region}'] .tile-name")
        play_phone.wait_for_selector(".rmap .mcard")
        assert play_phone.locator(".rmap .mc-away").count() == 0, region
        assert play_phone.locator(".rmap .mcard-ghost").count() == want_ghosts, region
        assert play_phone.locator(".rmap path.ghost-link").count() == want_links, region
        assert play_phone.locator(".rmap .mcard-ghost[data-target]").count() == 0, region
        play_phone.tap("[data-back]")

    # Asia shows Iran as a ghost with USSR's controlling 3 influence tucked between AF and PK
    # without compressing Asia horizontally.
    play_phone.tap(".tile[data-region='Asia'] .tile-name")
    play_phone.wait_for_selector(".rmap .mcard-ghost")
    iran = play_phone.locator(f".rmap .mcard-ghost[data-ghost='{by_name['Iran']}']")
    assert iran.count() == 1
    assert iran.get_attribute("title") == "Iran (Middle East)"
    assert iran.locator(".inf.us").inner_text().strip() == ""
    assert iran.locator(".inf.ussr").inner_text().strip() == "3"
    assert "ctl" in (iran.locator(".inf.ussr").get_attribute("class") or "").split()
    asia_ys = play_phone.evaluate("""([af, ir, pk]) => {
      const y = sel => parseFloat(document.querySelector(sel).style.top);
      return { af: y(`.rmap .mcard[data-info='${af}']`), ir: y(`.rmap .mcard-ghost[data-ghost='${ir}']`), pk: y(`.rmap .mcard[data-info='${pk}']`) };
    }""", [by_name["Afghanistan"], by_name["Iran"], by_name["Pakistan"]])
    assert asia_ys["af"] < asia_ys["ir"] < asia_ys["pk"], asia_ys

    # Tapping the Iran ghost opens its details sheet and offers a direct jump to Middle East.
    iran.tap()
    play_phone.wait_for_selector(".country-sheet")
    sheet_text = play_phone.locator(".country-sheet").inner_text()
    assert "Iran" in sheet_text and "Middle East" in sheet_text, sheet_text
    go_btn = play_phone.locator(".country-sheet .country-go-region")
    assert go_btn.is_visible() and "Middle East" in go_btn.inner_text()
    go_btn.tap()
    assert not play_phone.locator("#play-sheet").is_visible()
    assert play_phone.locator(".region-name").inner_text() == "Middle East"

    # Middle East shows Pakistan (US 1, uncontrolled) and Afghanistan (USSR 2, controlled) as ghosts.
    pak = play_phone.locator(f".rmap .mcard-ghost[data-ghost='{by_name['Pakistan']}']")
    afg = play_phone.locator(f".rmap .mcard-ghost[data-ghost='{by_name['Afghanistan']}']")
    assert pak.count() == 1 and pak.locator(".inf.us").inner_text().strip() == "1"
    assert "ctl" not in (pak.locator(".inf.us").get_attribute("class") or "").split()
    assert afg.count() == 1 and afg.locator(".inf.ussr").inner_text().strip() == "2"
    assert "ctl" in (afg.locator(".inf.ussr").get_attribute("class") or "").split()

    # Europe places Algeria south of France, Spain/Portugal, and Italy (outside Europe's interior).
    play_phone.tap("[data-back]")
    play_phone.tap(".tile[data-region='Europe'] .tile-name")
    play_phone.wait_for_selector(".rmap .mcard-ghost")
    eu_ys = play_phone.evaluate("""([fr, sp, it, alg]) => {
      const y = sel => parseFloat(document.querySelector(sel).style.top);
      return {
        fr: y(`.rmap .mcard[data-info='${fr}']`), sp: y(`.rmap .mcard[data-info='${sp}']`),
        it: y(`.rmap .mcard[data-info='${it}']`), alg: y(`.rmap .mcard-ghost[data-ghost='${alg}']`),
      };
    }""", [by_name["France"], by_name["Spain/Portugal"], by_name["Italy"], by_name["Algeria"]])
    assert eu_ys["alg"] > max(eu_ys["fr"], eu_ys["sp"], eu_ys["it"]), eu_ys


def test_europe_dividing_line_on_play_region_map(play_phone: Any) -> None:
    """Europe's phone map draws a Western/Eastern Europe dividing line behind Finland and Austria
    (the two dual-subregion countries), clear of every other card, with both labels inside the map."""
    play_phone.tap(".tile[data-region='Asia'] .tile-name")
    play_phone.wait_for_selector(".rmap .mcard")
    assert play_phone.locator(".rmap .europe-divide-line").count() == 0

    play_phone.tap("[data-back]")
    play_phone.tap(".tile[data-region='Europe'] .tile-name")
    play_phone.wait_for_selector(".rmap .europe-divide-line")
    info = play_phone.evaluate("""() => {
      const rmap = document.querySelector('.rmap');
      const rmapRect = rmap.getBoundingClientRect();
      const divide = rmap.querySelector('g.europe-divide');
      const edges = rmap.querySelector('g.rmap-edge-lines');
      const line = divide?.querySelector('path.europe-divide-line');
      const behindEdges = !!(divide && edges && (divide.compareDocumentPosition(edges) & Node.DOCUMENT_POSITION_FOLLOWING));
      const masked = divide?.getAttribute('mask') === 'url(#rmap-europe-divide-mask)';
      const maskShapes = rmap.querySelectorAll('#rmap-europe-divide-mask path, #rmap-europe-divide-mask line').length;
      const len = line.getTotalLength();
      const samples = [];
      for (let i = 0; i <= 400; i++) {
        const pt = line.getPointAtLength((len * i) / 400);
        samples.push([pt.x, pt.y]);
      }
      const hits = [];
      for (const card of rmap.querySelectorAll('.mcard')) {
        const x = parseFloat(card.style.left), y = parseFloat(card.style.top);
        const w = parseFloat(card.style.width), h = parseFloat(card.style.height);
        if (samples.some(([px, py]) => px >= x && px <= x + w && py >= y && py <= y + h)) {
          hits.push(card.querySelector('.mc-name')?.textContent?.trim() || '');
        }
      }
      const labels = [...rmap.querySelectorAll('text.europe-divide-label')].map(el => {
        const r = el.getBoundingClientRect();
        return {
          text: el.textContent,
          leftIn: r.left >= rmapRect.left - 1,
          rightIn: r.right <= rmapRect.right + 1,
        };
      });
      return { behindEdges, masked, maskShapes, hits, labels };
    }""")
    assert info["behindEdges"] and info["masked"] and info["maskShapes"] > 20, info
    assert sorted(info["hits"]) == ["AT", "FI"], info
    assert [l["text"] for l in info["labels"]] == ["Western Europe", "Eastern Europe"], info
    assert all(l["leftIn"] and l["rightIn"] for l in info["labels"]), info


def test_homepage_game_dates_use_last_move_not_last_visit(browser: Any, site: str) -> None:
    """The start screen's game dates reflect the last move (from the relay's `updated`, falling
    back to `abandoned.at` or `created`) rather than when the player last opened the page."""
    ctx = browser.new_context(viewport={"width": 390, "height": 780}, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    try:
        page.goto(f"{site}/play.html")
        page.wait_for_selector("[data-start='practice']")

        relay = "https://relay.example"
        room_old = "roomoldmove000001"
        room_new = "roomnewmove000002"
        room_resign = "roomresign0000003"
        t_visit = "2026-12-22T20:00:00.000Z"
        t_old_move = "2026-12-05T14:00:00.000Z"
        t_new_move = "2026-12-19T14:00:00.000Z"
        t_resign = "2026-12-11T14:00:00.000Z"

        # Seed localStorage with polluted "last accessed today" timestamps.
        page.evaluate("""([rOld, rNew, rResign, tVisit, base]) => {
          localStorage.setItem("ts.play.games", JSON.stringify([
            { room: rOld, side: "US", url: `${base}/play.html?room=${rOld}&seat=s1`, at: tVisit },
            { room: rNew, side: "US", url: `${base}/play.html?room=${rNew}&seat=s2`, at: tVisit },
            { room: rResign, side: "US", url: `${base}/play.html?room=${rResign}&seat=s3`, at: tVisit },
          ]));
        }""", [room_old, room_new, room_resign, t_visit, site])

        snapshots = {
            room_old: {
                "room": room_old, "seed": 11, "engine": "e", "created": "2026-12-01T14:00:00.000Z",
                "updated": t_old_move, "side": "US", "steps": [],
            },
            room_new: {
                "room": room_new, "seed": 22, "engine": "e", "created": "2026-12-10T14:00:00.000Z",
                "updated": t_new_move, "side": "US", "steps": [],
            },
            # Legacy snapshot without `updated`: falls back to `abandoned.at`.
            room_resign: {
                "room": room_resign, "seed": 33, "engine": "e", "created": "2026-12-02T14:00:00.000Z",
                "side": "US", "steps": [], "abandoned": {"by": "USSR", "at": t_resign, "forfeit": True},
            },
        }

        def handle_relay(route: Any) -> None:
            url = route.request.url
            for rid, body in snapshots.items():
                if f"/rooms/{rid}" in url:
                    route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
                    return
            route.fulfill(status=404, body="{}")

        page.route(f"{relay}/**", handle_relay)

        result = page.evaluate("""async (relay) => {
          const app = window.__play;
          app.renderStart();
          await app.fillGames(relay);
          const items = [...document.querySelectorAll(".game-item")].map(el => ({
            room: el.dataset.game,
            date: el.querySelector(".game-date")?.textContent?.trim() || "",
          }));
          const stored = JSON.parse(localStorage.getItem("ts.play.games") || "[]");
          // Re-visiting an older game without making a move must keep its last-move date.
          app.room = stored.find(g => g.room === "roomoldmove000001").room;
          app.online = { side: "US", updated: "2026-12-05T14:00:00.000Z" };
          app.rememberGame();
          const afterRevisit = JSON.parse(localStorage.getItem("ts.play.games") || "[]");
          // Even when online.updated is null (older relay), rememberGame preserves existing `at`.
          app.online = { side: "US", updated: null };
          app.rememberGame();
          const afterNullUpdated = JSON.parse(localStorage.getItem("ts.play.games") || "[]");
          return {
            items,
            stored,
            afterRevisit,
            afterNullUpdated,
            fmt: {
              old: new Date("2026-12-05T14:00:00.000Z").toLocaleDateString(),
              neu: new Date("2026-12-19T14:00:00.000Z").toLocaleDateString(),
              resign: new Date("2026-12-11T14:00:00.000Z").toLocaleDateString(),
            },
          };
        }""", relay)

        # Ongoing games (same rank) are ordered newest last-move first, finished (resigned) below.
        assert [i["room"] for i in result["items"]] == [room_new, room_old, room_resign], result["items"]
        assert result["items"][0]["date"] == result["fmt"]["neu"], result
        assert result["items"][1]["date"] == result["fmt"]["old"], result
        assert result["items"][2]["date"] == result["fmt"]["resign"], result

        by_room = {g["room"]: g["at"] for g in result["stored"]}
        assert by_room == {room_new: t_new_move, room_old: t_old_move, room_resign: t_resign}, by_room

        by_room_revisit = {g["room"]: g["at"] for g in result["afterRevisit"]}
        assert by_room_revisit[room_old] == t_old_move, by_room_revisit
        assert [g["room"] for g in result["afterRevisit"]] == [room_new, room_resign, room_old], result["afterRevisit"]

        by_room_null = {g["room"]: g["at"] for g in result["afterNullUpdated"]}
        assert by_room_null[room_old] == t_old_move, by_room_null
    finally:
        ctx.close()


def test_pinch_zoom_keeps_app_full_height_on_web_and_pwa(browser: Any, site: str) -> None:
    """Pinch-zooming play.html (in a browser tab or standalone PWA, on any screen) must not shrink
    `body.play` to the scaled `visualViewport.height` (which previously revealed a growing black
    rectangle from the bottom until it covered the entire screen), while still honoring unzoomed
    visualViewport shrinks such as an on-screen keyboard."""
    for standalone in (False, True):
        height = 809 if standalone else 780
        width = 412 if standalone else 390
        ctx = browser.new_context(
            viewport={"width": width, "height": height},
            is_mobile=True,
            has_touch=True,
            user_agent=ANDROID_CHROME_UA if standalone else None,
        )
        if standalone:
            ctx.add_init_script("""
                const orig = window.matchMedia.bind(window);
                window.matchMedia = (q) => q === '(display-mode: standalone)'
                  ? { matches: true, media: q, onchange: null, addListener() {}, removeListener() {},
                      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }
                  : orig(q);
            """)
        page = ctx.new_page()
        try:
            page.goto(f"{site}/play.html")
            page.wait_for_selector("[data-start='practice']")
            cdp = ctx.new_cdp_session(page)

            # Pinch-zoom on the start screen first.
            cdp.send("Input.synthesizePinchGesture", {
                "x": width // 2,
                "y": height // 2,
                "scaleFactor": 2.0,
                "relativeSpeed": 300,
                "gestureSourceType": "touch",
            })
            page.wait_for_timeout(150)
            start_metrics = page.evaluate("""() => ({
                vvScale: window.visualViewport.scale,
                vvHeight: window.visualViewport.height,
                vvOffsetTop: window.visualViewport.offsetTop,
                appH: document.documentElement.style.getPropertyValue('--app-h'),
                bodyBottom: document.body.getBoundingClientRect().bottom,
            })""")
            assert start_metrics["vvScale"] > 1.8, start_metrics
            assert start_metrics["appH"] == f"{height}px", start_metrics
            assert start_metrics["bodyBottom"] >= height - 1, start_metrics
            assert start_metrics["bodyBottom"] >= start_metrics["vvOffsetTop"] + start_metrics["vvHeight"] - 1, start_metrics

            # Reset zoom, enter a game, and pinch-zoom past 3x (where the old bug blacked out 100%).
            cdp.send("Emulation.setPageScaleFactor", {"pageScaleFactor": 1})
            page.click("[data-start='practice']")
            page.wait_for_selector(".tiles .tile")

            for factor in (1.6, 2.0):
                cdp.send("Input.synthesizePinchGesture", {
                    "x": width // 2,
                    "y": height // 2,
                    "scaleFactor": factor,
                    "relativeSpeed": 300,
                    "gestureSourceType": "touch",
                })
                page.wait_for_timeout(150)

            game_metrics = page.evaluate("""() => ({
                vvScale: window.visualViewport.scale,
                vvHeight: window.visualViewport.height,
                vvOffsetTop: window.visualViewport.offsetTop,
                appH: document.documentElement.style.getPropertyValue('--app-h'),
                bodyHeight: document.body.getBoundingClientRect().height,
                bodyBottom: document.body.getBoundingClientRect().bottom,
            })""")
            assert game_metrics["vvScale"] > 2.8, game_metrics
            assert game_metrics["appH"] == f"{height}px", game_metrics
            assert game_metrics["bodyHeight"] >= height - 1, game_metrics
            assert game_metrics["bodyBottom"] >= game_metrics["vvOffsetTop"] + game_metrics["vvHeight"] - 1, game_metrics

            # Unzoomed shrink (e.g. soft keyboard) still reduces --app-h, whereas high-zoom
            # rounding jitter snaps cleanly to the layout height.
            synthetic = page.evaluate("""() => {
                const app = window.__play;
                const origVV = window.visualViewport;
                const check = (height, scale) => {
                    Object.defineProperty(window, 'visualViewport', {
                        configurable: true,
                        value: { height, scale, addEventListener() {}, removeEventListener() {} },
                    });
                    app.syncViewportHeight();
                    return document.documentElement.style.getPropertyValue('--app-h');
                };
                const kbH = check(440, 1);
                const quantizedZoomH = check(Math.floor(window.innerHeight / 5), 5);
                Object.defineProperty(window, 'visualViewport', { configurable: true, value: origVV });
                app.syncViewportHeight();
                return { kbH, quantizedZoomH };
            }""")
            assert synthetic["kbH"] == "440px", synthetic
            assert synthetic["quantizedZoomH"] == f"{height}px", synthetic
        finally:
            ctx.close()


def test_asterisk_events_show_prominent_asterisks_in_hand_and_choices(play_phone: Any) -> None:
    """One-time (asterisk) events show a prominent bold gold `*` inline after the card name in
    play.html's decision bar, Hand tab, card detail sheet, and event card-choice buttons."""
    # Cards: #23 Marshall Plan (one_time US), #38 SE Asia Scoring (one_time Neutral),
    # #43 SALT Negotiations (one_time Neutral), #4 Duck and Cover (recurring US), #1 Asia Scoring (recurring).
    s = _us_action_round(7)
    us_hand = ts.hand_of(ts.Player.US)
    for cid in range(1, 111):
        if s.get_card_location(cid) == us_hand:
            s.set_card_location(cid, ts.CardLocation.DRAW_DECK)
    for cid in (23, 38, 43, 4, 1):
        s.set_card_location(cid, us_hand)
    # Put one asterisk card (#8 Fidel) and one recurring card (#7 Socialist Governments) in discard for SALT.
    s.set_card_location(8, ts.CardLocation.DISCARD_PILE)
    s.set_card_location(7, ts.CardLocation.DISCARD_PILE)
    _load(play_phone, s)

    def check_cards(container: str) -> None:
        for cid in (23, 38, 43):
            star = play_phone.locator(f"{container} .card[data-card='{cid}'] .card-name .card-star")
            assert star.count() == 1, (container, cid)
            assert star.inner_text() == "*"
            style = star.evaluate("""el => {
                const cs = getComputedStyle(el);
                const parentCs = getComputedStyle(el.parentElement);
                return {
                    color: cs.color,
                    weight: Number(cs.fontWeight),
                    size: parseFloat(cs.fontSize),
                    parentSize: parseFloat(parentCs.fontSize),
                };
            }""")
            assert style["color"] == "rgb(253, 224, 71)", style
            assert style["weight"] >= 800, style
            assert style["size"] > style["parentSize"], style
        for cid in (4, 1):
            assert play_phone.locator(f"{container} .card[data-card='{cid}'] .card-star").count() == 0

    # 1. Decision bar hand cards
    check_cards("#play-decision-cards")

    # 2. Hand tab
    play_phone.tap("button.play-tab[data-tab='hand']")
    check_cards("#play-main")

    # 3. Card detail sheet for a neutral one-time card (SALT) shows bold `*` and "Remove after event" without stray dot.
    play_phone.tap("#play-main .card[data-card='43']")
    assert play_phone.locator("#play-sheet .card-sheet-name .card-star").inner_text() == "*"
    subtitle = play_phone.locator("#play-sheet .card-sheet-head .play-dim").inner_text()
    assert subtitle == "Remove after event", subtitle

    # 4. Play SALT Negotiations for Event -> event card-choice buttons in ActionHud show `*` on one-time discards only.
    play_phone.tap("#play-sheet [data-play='43']")
    play_phone.wait_for_selector("#decision-body button[data-primary='0']")
    play_phone.click("#decision-body button[data-primary='0']")  # Event
    play_phone.wait_for_selector("#decision-body .card-choice[data-primary='8']")
    fidel_star = play_phone.locator("#decision-body .card-choice[data-primary='8'] .card-star")
    assert fidel_star.count() == 1 and fidel_star.inner_text() == "*"
    assert play_phone.locator("#decision-body .card-choice[data-primary='7'] .card-star").count() == 0


def test_cuban_missile_crisis_prompts_coup_warnings_and_online_confirm(play_phone: Any) -> None:
    """Cuban Missile Crisis payoff prompts, strict-CMC thermonuclear war loss (no magic influence
    auto-removal), DEFCON-2 battleground coup warnings, and confirmation dialogs."""
    west_germany, turkey, algeria, ethiopia, cuba = 7, 12, 47, 54, 71
    duck_and_cover, cmc_card = 4, 40

    def cmc_state(*, wg_us: int, wg_ussr: int, tk_us: int, pre_round_prompt: bool, cmc: bool = True) -> ts.GameState:
        s = _us_action_round(7)
        us_hand = ts.hand_of(ts.Player.US)
        s.set_card_location(duck_and_cover, us_hand)
        save = s.to_save_dict()
        save["defcon"] = 2
        save["persistent_effects"] = ts.EffectBits.CMC_ACTIVE_USSR if cmc else 0
        save["us_influence"][west_germany] = wg_us
        save["ussr_influence"][west_germany] = wg_ussr
        save["us_influence"][turkey] = tk_us
        save["ussr_influence"][turkey] = 0
        save["us_influence"][algeria] = 0
        save["ussr_influence"][algeria] = 2
        save["us_influence"][ethiopia] = 0
        save["ussr_influence"][ethiopia] = 2
        if pre_round_prompt:
            ctx = save["ctx_stack"][0]
            ctx["decision_player"] = int(ts.Player.US)
            ctx["decision_type"] = int(ts.DecisionType.POINT_NODE)
            ctx["resolving_card"] = cmc_card
            ctx["remaining_steps"] = 1
            ctx["allow_early_stop"] = 1
        return ts.state_from_save_dict(save)

    def play_card(cid: int) -> None:
        play_phone.wait_for_selector(f"#play-decision-cards .card[data-card='{cid}']")
        play_phone.tap(f"#play-decision-cards .card[data-card='{cid}']")
        play_phone.wait_for_selector(f"#play-sheet [data-play='{cid}']")
        play_phone.tap(f"#play-sheet [data-play='{cid}']")

    # 1. Optional pre-round CMC prompt with only West Germany eligible (5/1 -> 3/1, loses control).
    _load(play_phone, cmc_state(wg_us=5, wg_ussr=1, tk_us=1, pre_round_prompt=True))
    assert play_phone.locator("#decision-type-badge").inner_text() == "CUBAN MISSILE CRISIS"
    prompt_text = play_phone.locator("#decision-body .cmc-alert").inner_text()
    assert "Optional Cancel" in prompt_text and "thermonuclear war" in prompt_text, prompt_text

    # Primary "Keep active" button comes before the danger "Cancel CMC" payoff button.
    buttons = play_phone.locator("#decision-body .btn-hud-action")
    assert buttons.count() == 2
    assert "Keep Cuban Missile Crisis active" in buttons.nth(0).inner_text()
    pay_text = buttons.nth(1).inner_text()
    assert "Cancel CMC: remove 2 US Influence from West Germany" in pay_text, pay_text
    assert "US: 5 → 3" in pay_text and "LOSES CONTROL" in pay_text.upper(), pay_text

    # Region map & grid views tag West Germany with "-2 CMC" rather than generic "Choose".
    play_phone.tap(".tile[data-region='Europe']")
    wg_map_title = play_phone.locator(f".mcard[data-target='{west_germany}']").get_attribute("title") or ""
    assert wg_map_title.startswith("-2 CMC:"), wg_map_title
    play_phone.tap("button[data-region-view='grid']")
    wg_verb = play_phone.locator(f".ccard[data-target='{west_germany}'] .ccard-act").inner_text()
    assert wg_verb == "-2 CMC", wg_verb

    # 2. Keep CMC active -> Duck and Cover -> Coup button & coup-target banner warn thermonuclear war loss.
    play_phone.click("#decision-body .btn-cmc-keep")
    play_card(duck_and_cover)
    play_phone.wait_for_selector("#decision-body button[data-primary='3']")
    coup_btn_text = play_phone.locator("#decision-body button[data-primary='3']").inner_text()
    assert "will cause thermonuclear war and you will lose the game" in coup_btn_text, coup_btn_text

    play_phone.click("#decision-body button[data-primary='3']")  # OPS_COUP
    play_phone.wait_for_selector("#decision-body .cmc-alert-danger")
    coup_banner = play_phone.locator("#decision-body .cmc-alert-danger").inner_text()
    assert "thermonuclear war and you will lose the game" in coup_banner, coup_banner

    # Tapping Ethiopia opens the in-game danger confirmation modal (no native browser dialog);
    # cancelling leaves the game alive and WG untouched.
    native_dialogs: List[str] = []

    def _on_dialog(dialog: Any) -> None:
        native_dialogs.append(dialog.message)
        dialog.dismiss()

    play_phone.on("dialog", _on_dialog)
    try:
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{ethiopia}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-danger")
        modal_text = play_phone.locator("#play-sheet .confirm-modal").inner_text()
        assert "Ethiopia" in modal_text and "will cause thermonuclear war and you will lose the game" in modal_text, modal_text
        play_phone.click("#play-sheet [data-confirm-cancel]")
        assert not play_phone.locator("#play-sheet").is_visible()
        assert not play_phone.evaluate("() => window.__play.full.is_terminal")
        assert play_phone.evaluate("() => window.__play.full.countries['West Germany'].us_influence") == 5

        # Accepting the warning immediately loses the game (no magic auto-removal from West Germany!).
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{ethiopia}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm [data-confirm-ok]")
        play_phone.click("#play-sheet [data-confirm-ok]")
        res = play_phone.evaluate("""() => ({
          terminal: window.__play.full.is_terminal,
          vp: window.__play.full.victory_points,
          flags: window.__play.full.flags,
          wg: window.__play.full.countries['West Germany'].us_influence,
        })""")
        assert res["terminal"] and res["vp"] == -20, res
        assert "CMC_SUICIDE_LOSS" in res["flags"] and "CMC_ACTIVE_USSR" in res["flags"], res
        assert res["wg"] == 5, res

        # 3. Even with BOTH West Germany (5/1) and Turkey (2/0) >= 2, couping under CMC warns & loses immediately.
        play_phone.click("#play-sheet [data-close-sheet]")
        _load(play_phone, cmc_state(wg_us=5, wg_ussr=1, tk_us=2, pre_round_prompt=False))
        play_card(duck_and_cover)
        play_phone.wait_for_selector("#decision-body button[data-primary='3']")
        play_phone.click("#decision-body button[data-primary='3']")
        play_phone.wait_for_selector(f"#decision-body button.btn-target-card[data-primary='{ethiopia}']")
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{ethiopia}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-danger")
        modal_text2 = play_phone.locator("#play-sheet .confirm-modal").inner_text()
        assert "will cause thermonuclear war and you will lose the game" in modal_text2, modal_text2
        play_phone.click("#play-sheet [data-confirm-ok]")
        res2 = play_phone.evaluate("""() => ({
          terminal: window.__play.full.is_terminal,
          wg: window.__play.full.countries['West Germany'].us_influence,
          tk: window.__play.full.countries['Turkey'].us_influence,
        })""")
        assert res2 == {"terminal": True, "wg": 5, "tk": 2}, res2

        # 4. Canceling CMC explicitly via the pre-round prompt allows couping Ethiopia with no thermonuclear warning.
        play_phone.click("#play-sheet [data-close-sheet]")
        _load(play_phone, cmc_state(wg_us=5, wg_ussr=1, tk_us=1, pre_round_prompt=True))
        play_phone.click(f"#decision-body .btn-cmc-payoff[data-primary='{west_germany}']")
        assert play_phone.evaluate("() => window.__play.full.countries['West Germany'].us_influence") == 3
        assert "CMC_ACTIVE_USSR" not in play_phone.evaluate("() => window.__play.full.flags")
        play_card(duck_and_cover)
        play_phone.wait_for_selector("#decision-body button[data-primary='3']")
        assert play_phone.locator("#decision-body button[data-primary='3'] .cmc-inline-warn").count() == 0
        # Resolve Event on Duck and Cover at DEFCON 2 still carries its own DEFCON-1 suicide warning.
        assert play_phone.locator("#decision-body button[data-primary='0'] .cmc-inline-danger").count() == 1
        play_phone.click("#decision-body button[data-primary='3']")
        play_phone.wait_for_selector(f"#decision-body button.btn-target-card[data-primary='{algeria}']")

        # 5. Without CMC at DEFCON 2, battleground Algeria gets a DEFCON 1 badge and thermonuclear confirm modal.
        alg_text = play_phone.locator(f"#decision-body button.btn-target-card[data-primary='{algeria}']").inner_text()
        assert "DEFCON 1" in alg_text, alg_text
        eth_text = play_phone.locator(f"#decision-body button.btn-target-card[data-primary='{ethiopia}']").inner_text()
        assert "DEFCON 1" not in eth_text, eth_text
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{algeria}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-danger")
        alg_modal = play_phone.locator("#play-sheet .confirm-modal").inner_text()
        assert "DEFCON is 2" in alg_modal and "will cause thermonuclear war and you will lose the game" in alg_modal, alg_modal
        play_phone.keyboard.press("Escape")
        assert not play_phone.locator("#play-sheet").is_visible()
        assert not play_phone.evaluate("() => window.__play.full.is_terminal")
        assert not native_dialogs, native_dialogs
    finally:
        play_phone.remove_listener("dialog", _on_dialog)

    # 6. USSR under CMC_ACTIVE_US with Cuba 3/0 -> optional pre-round prompt names Cuba 3 -> 1 (loses control).
    s_ussr = _us_action_round(7)
    save_u = s_ussr.to_save_dict()
    save_u["defcon"] = 2
    save_u["phasing_player"] = int(ts.Player.USSR)
    save_u["persistent_effects"] = ts.EffectBits.CMC_ACTIVE_US
    save_u["us_influence"][cuba] = 0
    save_u["ussr_influence"][cuba] = 3
    ctx_u = save_u["ctx_stack"][0]
    ctx_u["decision_player"] = int(ts.Player.USSR)
    ctx_u["decision_type"] = int(ts.DecisionType.POINT_NODE)
    ctx_u["resolving_card"] = cmc_card
    ctx_u["remaining_steps"] = 1
    ctx_u["allow_early_stop"] = 1
    _load(play_phone, ts.state_from_save_dict(save_u))
    cuba_pay = play_phone.locator(f"#decision-body .btn-cmc-payoff[data-primary='{cuba}']").inner_text()
    assert "Cancel CMC: remove 2 USSR Influence from Cuba" in cuba_pay, cuba_pay
    assert "USSR: 3 → 1" in cuba_pay and "LOSES CONTROL" in cuba_pay.upper(), cuba_pay


def test_unseen_scoring_card_pops_against_discarded_in_overview(play_phone: Any) -> None:
    """In the play.html region overview, 'unseen' scoring cards visually pop (bold emerald badge)
    while 'discarded' stays muted dim text."""
    asia_scoring, europe_scoring, mideast_scoring = 1, 2, 3
    s = _us_action_round(7)
    s.set_card_location(asia_scoring, ts.CardLocation.DRAW_DECK)        # unseen
    s.set_card_location(europe_scoring, ts.CardLocation.DISCARD_PILE)   # discarded
    s.set_card_location(mideast_scoring, ts.hand_of(ts.Player.US))      # in your hand
    _load(play_phone, s)

    def style_of(region: str, cls: str) -> Dict[str, Any]:
        loc = play_phone.locator(f".tile[data-region='{region}'] .tile-line:not(.tile-sea) .where.{cls}")
        assert loc.count() == 1, (region, cls)
        return loc.evaluate("""el => {
            const cs = getComputedStyle(el);
            return {
                text: el.textContent,
                color: cs.color,
                weight: Number(cs.fontWeight),
                bg: cs.backgroundColor,
                borderWidth: parseFloat(cs.borderTopWidth),
            };
        }""")

    unseen = style_of("Asia", "where-unseen")
    discard = style_of("Europe", "where-discard")
    in_hand = style_of("Middle East", "where-hand")

    assert unseen["text"] == "unseen", unseen
    assert discard["text"] == "discarded", discard
    assert in_hand["text"] == "in your hand", in_hand
    assert unseen["color"] != discard["color"], (unseen, discard)
    assert unseen["color"] != in_hand["color"], (unseen, in_hand)
    assert unseen["weight"] >= 700 and unseen["weight"] > discard["weight"], (unseen, discard)
    assert unseen["bg"] != "rgba(0, 0, 0, 0)" and unseen["borderWidth"] >= 1, unseen
    assert discard["bg"] == "rgba(0, 0, 0, 0)", discard


def test_norad_waiting_status_hud_and_history_clarity(play_phone: Any) -> None:
    """When a battleground coup drops DEFCON 3 -> 2 with NORAD active and US-controlled Canada:
    - US sees a dedicated NORAD HUD prompt/badge (no die selector) and '+1 NORAD' on region cards;
    - USSR online sees 'US to move — NORAD' in the status bar, a NORAD waiting banner on Board,
      and a NORAD triggered badge in the live move modal while waiting for US's placement;
    - Once US places +1 Influence via NORAD, History, 'Since your last move', and the live outcome
      modal all split the Action Round cleanly into two labeled parts: Ops: Coup and NORAD (DEFCON → 2)."""
    us_japan = 27
    norad_id = 106
    canada, mexico, pakistan = 0, 64, 32

    def make_norad_state() -> ts.GameState:
        s = _us_action_round(7)
        save = s.to_save_dict()
        save["turn"] = 10
        save["action_round"] = 1
        save["defcon"] = 3
        save["persistent_effects"] = int(save["persistent_effects"]) | ts.EffectBits.NORAD_ACTIVE
        save["phasing_player"] = int(ts.Player.US)
        save["ctx_stack"][0]["decision_player"] = int(ts.Player.US)
        save["ctx_stack"][0]["decision_type"] = int(ts.DecisionType.SELECT_CARD)
        save["ctx_stack"][0]["resolving_card"] = 0
        us_hand = int(ts.hand_of(ts.Player.US))
        for cid in range(1, 111):
            if save["card_locations"][cid] == us_hand:
                save["card_locations"][cid] = int(ts.CardLocation.DISCARD_PILE)
        save["card_locations"][us_japan] = us_hand
        save["card_locations"][1] = us_hand
        save["us_influence"][canada] = 4
        save["ussr_influence"][canada] = 0
        save["us_influence"][mexico] = 0
        save["ussr_influence"][mexico] = 1
        save["us_influence"][pakistan] = 1
        save["ussr_influence"][pakistan] = 0
        return ts.state_from_save_dict(save)

    # 1. US perspective (practice): US coups Mexico (DEFCON 3 -> 2), triggering NORAD.
    _load(play_phone, make_norad_state())
    play_phone.evaluate(f"""() => {{
      const app = window.__play;
      const L = app.engine.layout;
      app.session.apply({{ decision_type: L.decision_types.SELECT_CARD, primary_id: {us_japan}, secondary_id: 0, flags: 0 }}, 0);
      app.session.apply({{ decision_type: L.decision_types.SELECT_PLAY_MODE, primary_id: L.resolutions.OPS_COUP, secondary_id: 0, flags: 0 }}, 0);
      app.session.apply({{ decision_type: L.decision_types.POINT_NODE, primary_id: {mexico}, secondary_id: 0, flags: 0 }}, 2);
      app.update(false);
      const step = app.session.steps.length;
      app.showOutcomeRange(step, step, "What happened", false, "US");
    }}""")

    # US's coup outcome modal flags NORAD triggered before closing.
    us_sheet = play_phone.locator("#play-sheet")
    assert us_sheet.is_visible()
    assert us_sheet.locator(".outcome-norad").count() == 1
    assert "NORAD triggered" in us_sheet.locator(".outcome-norad").inner_text()
    play_phone.click("#play-sheet [data-close-sheet]")

    # US's HUD shows NORAD badge, dedicated blue .norad-alert prompt, and no die selector.
    assert play_phone.inner_text("#decision-type-badge").strip() == "NORAD"
    norad_alert = play_phone.locator("#decision-body .norad-alert")
    assert norad_alert.count() == 1
    alert_text = norad_alert.inner_text()
    assert "NORAD Triggered (DEFCON → 2)" in alert_text, alert_text
    assert "1 US Influence" in alert_text, alert_text
    assert play_phone.locator("#decision-body .die-roll-selector-container").count() == 0
    assert "NORAD" in play_phone.inner_text("#play-status")

    # Opening Asia region in grid view tags Pakistan '+1 NORAD' instead of generic 'Choose'.
    play_phone.click(".tile[data-region='Asia']")
    play_phone.click("[data-region-view='grid']")
    pak_act = play_phone.locator(f".ccard[data-target='{pakistan}'] .ccard-act").inner_text()
    assert pak_act.strip() == "+1 NORAD", pak_act

    # 2. USSR online perspective: while waiting on US's NORAD placement, then after US places in Pakistan.
    play_phone.click("[data-back]")
    _load(play_phone, make_norad_state())
    play_phone.evaluate(f"""() => {{
      const app = window.__play;
      app.practice = false;
      app.online = {{
        side: "USSR", seed: 7, status: "online",
        online: {{ US: true, USSR: true }}, seen: {{ US: "here", USSR: "here" }},
        abandoned: null, headline: null, push() {{}},
      }};
      app.update(false);
      const L = app.engine.layout;
      const from1 = app.session.steps.length + 1;
      app.session.apply({{ decision_type: L.decision_types.SELECT_CARD, primary_id: {us_japan}, secondary_id: 0, flags: 0 }}, 0);
      app.session.apply({{ decision_type: L.decision_types.SELECT_PLAY_MODE, primary_id: L.resolutions.OPS_COUP, secondary_id: 0, flags: 0 }}, 0);
      app.session.apply({{ decision_type: L.decision_types.POINT_NODE, primary_id: {mexico}, secondary_id: 0, flags: 0 }}, 2);
      const to1 = app.session.steps.length;
      app.committed = to1;
      app.update(false);
      app.onLiveMoves({{ from: from1, to: to1, by: "US", resolvedHeadline: false }});
    }}""")

    # Status bar explicitly says US to move — NORAD, and Board shows the NORAD waiting banner.
    status_waiting = play_phone.inner_text("#play-status")
    assert "US to move — NORAD" in status_waiting, status_waiting
    assert play_phone.locator("#play-status .status-norad").count() == 1
    waiting_banner = play_phone.locator(".norad-waiting")
    assert waiting_banner.count() == 1
    assert "NORAD" in waiting_banner.inner_text() and "DEFCON → 2" in waiting_banner.inner_text()

    # Live move modal shows the NORAD triggered pill while waiting (and NOT 'your move' yet).
    sheet = play_phone.locator("#play-sheet")
    assert sheet.is_visible()
    assert sheet.locator(".outcome-norad").count() == 1
    assert "NORAD triggered" in sheet.locator(".outcome-norad").inner_text()
    assert sheet.locator(".outcome-your-move").count() == 0

    # US now places +1 US Influence in Pakistan via NORAD -> extends modal in place and hands turn to USSR.
    play_phone.evaluate(f"""() => {{
      const app = window.__play;
      const L = app.engine.layout;
      const from2 = app.session.steps.length + 1;
      app.session.apply({{ decision_type: L.decision_types.POINT_NODE, primary_id: {pakistan}, secondary_id: 0, flags: 0 }}, 0);
      const to2 = app.session.steps.length;
      app.committed = to2;
      app.update(false);
      app.onLiveMoves({{ from: from2, to: to2, by: "US", resolvedHeadline: false }});
    }}""")

    assert sheet.is_visible()
    assert sheet.locator(".outcome-your-move").count() == 1
    assert sheet.locator(".outcome-norad").count() == 0
    modal_parts = sheet.locator(".outcome-item .entry-part")
    assert modal_parts.count() == 2
    assert "Ops: Coup" in modal_parts.nth(0).inner_text()
    assert "Mexico" in modal_parts.nth(0).inner_text()
    assert "DEFCON 3→2" in modal_parts.nth(0).inner_text()
    assert modal_parts.nth(1).get_attribute("data-part-resolving") == str(norad_id)
    modal_norad_text = modal_parts.nth(1).inner_text()
    assert "NORAD" in modal_norad_text and "DEFCON → 2" in modal_norad_text and "Pakistan +1" in modal_norad_text, modal_norad_text

    # Close modal: waiting banner is gone, status says 'your move', and 'Since your last move' shows both parts.
    play_phone.click("#play-sheet [data-close-sheet]")
    assert play_phone.locator(".norad-waiting").count() == 0
    assert "your move" in play_phone.inner_text("#play-status")
    since_parts = play_phone.locator(".happened .entry .entry-part")
    assert since_parts.count() == 2
    assert "Ops: Coup" in since_parts.nth(0).inner_text() and "Mexico +1" in since_parts.nth(0).inner_text()
    assert since_parts.nth(1).get_attribute("data-part-resolving") == str(norad_id)
    assert "NORAD" in since_parts.nth(1).inner_text() and "DEFCON → 2" in since_parts.nth(1).inner_text()
    assert "Pakistan +1" in since_parts.nth(1).inner_text()

    # History tab also clearly separates Ops: Coup from NORAD, and tapping expands 'NORAD (#106) — US'.
    play_phone.click("button.play-tab[data-tab='history']")
    hist_entry = play_phone.locator(".entry").first
    hist_parts = hist_entry.locator(".entry-part")
    assert hist_parts.count() == 2
    assert "Ops: Coup" in hist_parts.nth(0).inner_text()
    assert "NORAD" in hist_parts.nth(1).inner_text() and "Pakistan +1" in hist_parts.nth(1).inner_text()
    assert hist_entry.locator(".entry-part-norad .norad-trigger-tag").inner_text().strip() == "DEFCON → 2"
    hist_entry.locator(".entry-head").click()
    expanded = hist_entry.locator(".entry-lines").inner_text()
    assert "NORAD (#106) — US" in expanded and "Pakistan Influence: US: 1 -> 2 (+1)" in expanded, expanded


def test_norad_trigger_warnings_and_confirm_dialogs(play_phone: Any) -> None:
    """When NORAD is armed (Action Round + NORAD_ACTIVE + US controls Canada), players are warned
    inline and via confirmation before any move that triggers NORAD:
    - Battleground coups at DEFCON 3 show mode warnings, coup banner, '+1 US NORAD' BG pills,
      and a confirm dialog (merged into one dialog with the online die-roll confirm);
    - Non-battleground coups, US coups with Nuclear Subs, and positions without US Canada control
      show no NORAD warnings;
    - Direct DEFCON -> 2 Events (e.g. Duck and Cover) and DEFCON -> 2 branches (How I Learned)
      show inline warnings and confirmation dialogs too."""
    duck_and_cover, red_scare, how_i_learned = 4, 31, 46
    canada, iran, lebanon, mexico, guatemala = 0, 25, 21, 64, 65

    def make_state(
        player: ts.Player = ts.Player.USSR,
        defcon: int = 3,
        canada_us: int = 4,
        extra_flags: int = 0,
        cards: tuple[int, ...] = (red_scare, duck_and_cover, how_i_learned),
    ) -> ts.GameState:
        s = _us_action_round(7)
        save = s.to_save_dict()
        save["turn"] = 5
        save["action_round"] = 1
        save["defcon"] = defcon
        save["persistent_effects"] = (
            int(save["persistent_effects"]) | ts.EffectBits.NORAD_ACTIVE | extra_flags
        )
        save["phasing_player"] = int(player)
        save["ctx_stack"][0]["decision_player"] = int(player)
        save["ctx_stack"][0]["decision_type"] = int(ts.DecisionType.SELECT_CARD)
        save["ctx_stack"][0]["resolving_card"] = 0
        hand = int(ts.hand_of(player))
        for cid in range(1, 111):
            if save["card_locations"][cid] == hand:
                save["card_locations"][cid] = int(ts.CardLocation.DISCARD_PILE)
        for cid in cards:
            save["card_locations"][cid] = hand
        save["us_influence"][canada] = canada_us
        save["ussr_influence"][canada] = 0
        save["us_influence"][iran] = 2
        save["ussr_influence"][iran] = 0
        save["us_influence"][lebanon] = 1
        save["ussr_influence"][lebanon] = 0
        save["us_influence"][mexico] = 0
        save["ussr_influence"][mexico] = 2
        save["us_influence"][guatemala] = 0
        save["ussr_influence"][guatemala] = 1
        return ts.state_from_save_dict(save)

    native_dialogs: List[str] = []

    def _on_dialog(dialog: Any) -> None:
        native_dialogs.append(dialog.message)
        dialog.dismiss()

    def play_card(cid: int) -> None:
        play_phone.click(f"#play-decision-cards [data-card='{cid}']")
        play_phone.wait_for_selector(f"#play-sheet [data-play='{cid}']")
        play_phone.click(f"#play-sheet [data-play='{cid}']")

    play_phone.on("dialog", _on_dialog)
    try:
        # 1. USSR at DEFCON 3 with Red Scare -> OPS_COUP warns inline; BG Iran gets banner + pill + in-game modal.
        _load(play_phone, make_state(player=ts.Player.USSR, defcon=3))
        play_card(red_scare)
        play_phone.wait_for_selector("#decision-body button[data-primary='3']")
        assert play_phone.locator("#decision-body button[data-primary='3'] .norad-inline-warn").count() == 1
        assert play_phone.locator("#decision-body button[data-primary='2'] .norad-inline-warn").count() == 0
        play_phone.click("#decision-body button[data-primary='3']")
        play_phone.wait_for_selector(f"#decision-body button.btn-target-card[data-primary='{iran}']")
        assert "NORAD is active (DEFCON 3)" in play_phone.locator("#decision-body .norad-alert").inner_text()
        assert "+1 US NORAD" in play_phone.locator(f"#decision-body button.btn-target-card[data-primary='{iran}']").inner_text()
        assert "+1 US NORAD" not in play_phone.locator(f"#decision-body button.btn-target-card[data-primary='{lebanon}']").inner_text()

        # Cancelling the BG coup modal keeps DEFCON at 3; non-BG Lebanon opens outcome modal directly (no confirm).
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{iran}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-norad")
        norad_text = play_phone.locator("#play-sheet .confirm-modal").inner_text()
        assert "NORAD will trigger" in norad_text, norad_text
        play_phone.click("#play-sheet [data-confirm-cancel]")
        assert not play_phone.locator("#play-sheet").is_visible()
        assert play_phone.evaluate("() => window.__play.full.defcon") == 3

        # Non-battleground Lebanon triggers no NORAD confirm at all in practice mode.
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{lebanon}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-outcome")
        assert play_phone.locator("#play-sheet.play-sheet-confirm").count() == 0
        assert play_phone.evaluate("() => window.__play.full.defcon") == 3
        play_phone.click("#play-sheet [data-close-sheet]")

        # Accepting the BG coup modal proceeds and opens NORAD for US.
        _load(play_phone, make_state(player=ts.Player.USSR, defcon=3))
        play_card(red_scare)
        play_phone.wait_for_selector("#decision-body button[data-primary='3']")
        play_phone.click("#decision-body button[data-primary='3']")
        play_phone.wait_for_selector(f"#decision-body button.btn-target-card[data-primary='{iran}']")
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{iran}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-norad")
        play_phone.click("#play-sheet [data-confirm-ok]")
        res = play_phone.evaluate("() => ({ defcon: window.__play.full.defcon, rc: window.__play.full.decision_context.resolving_card })")
        assert res == {"defcon": 2, "rc": 106}, res
        play_phone.click("#play-sheet [data-close-sheet]")

        # 2. Online USSR BG coup merges NORAD + die-roll into ONE styled modal; non-BG uses styled reveal modal.
        _load(play_phone, make_state(player=ts.Player.USSR, defcon=3))
        play_phone.evaluate("""() => {
          const app = window.__play;
          app.practice = false;
          app.online = {
            side: "USSR", seed: 7, status: "online",
            online: { US: true, USSR: true }, seen: { US: "here", USSR: "here" },
            abandoned: null, headline: null, push() {},
          };
          app.update(false);
        }""")
        play_card(red_scare)
        play_phone.wait_for_selector("#decision-body button[data-primary='3']")
        play_phone.click("#decision-body button[data-primary='3']")
        play_phone.wait_for_selector(f"#decision-body button.btn-target-card[data-primary='{iran}']")
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{iran}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-norad")
        online_norad = play_phone.locator("#play-sheet .confirm-modal").inner_text()
        assert "NORAD will trigger" in online_norad and "rolls a die" in online_norad, online_norad
        assert play_phone.locator("#play-sheet .confirm-subnote").count() == 1
        play_phone.click("#play-sheet [data-confirm-cancel]")
        assert play_phone.evaluate("() => window.__play.full.defcon") == 3

        # Online non-BG Lebanon coup uses the styled amber die-roll modal (not browser window.confirm!).
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{lebanon}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-reveal")
        reveal_text = play_phone.locator("#play-sheet .confirm-modal").inner_text()
        assert "Coup: Lebanon" in reveal_text and "rolls a die" in reveal_text, reveal_text
        assert play_phone.locator("#play-sheet [data-confirm-ok]").inner_text().strip() == "Roll die"
        play_phone.click("#play-sheet [data-confirm-cancel]")
        assert not play_phone.locator("#play-sheet").is_visible()
        play_phone.evaluate("() => { window.__play.practice = true; window.__play.online = null; }")

        # 3. Direct DEFCON -> 2 Event (USSR holds US card Duck and Cover): EVENT & Ops warn, Space does not.
        _load(play_phone, make_state(player=ts.Player.USSR, defcon=3))
        play_card(duck_and_cover)
        play_phone.wait_for_selector("#decision-body button[data-primary='0']")
        assert play_phone.locator("#decision-body button[data-primary='0'] .norad-inline-warn").count() == 1
        assert play_phone.locator("#decision-body button[data-primary='2'] .norad-inline-warn").count() == 1
        assert play_phone.locator("#decision-body button[data-primary='1'] .norad-inline-warn").count() == 0
        play_phone.click("#decision-body button[data-primary='0']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-norad")
        assert "NORAD will trigger" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
        play_phone.click("#play-sheet [data-confirm-cancel]")
        assert play_phone.evaluate("() => window.__play.full.defcon") == 3

        # 4. How I Learned to Stop Worrying at DEFCON 4: only DEFCON 2 branch warns & opens modal.
        _load(play_phone, make_state(player=ts.Player.USSR, defcon=4))
        play_card(how_i_learned)
        play_phone.wait_for_selector("#decision-body button[data-primary='0']")
        play_phone.click("#decision-body button[data-primary='0']")
        play_phone.wait_for_selector("#decision-body button[data-primary='2']")
        assert play_phone.locator("#decision-body button[data-primary='2'] .norad-inline-warn").count() == 1
        assert play_phone.locator("#decision-body button[data-primary='3'] .norad-inline-warn").count() == 0
        play_phone.click("#decision-body button[data-primary='2']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-norad")
        assert "NORAD will trigger" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
        play_phone.keyboard.press("Escape")
        assert play_phone.evaluate("() => window.__play.full.defcon") == 4

        # 5. US with Nuclear Subs at DEFCON 3 -> BG coup does not drop DEFCON, so no NORAD warning.
        _load(play_phone, make_state(player=ts.Player.US, defcon=3, extra_flags=ts.EffectBits.NUCLEAR_SUBS_ACTIVE))
        play_card(red_scare)
        play_phone.wait_for_selector("#decision-body button[data-primary='3']")
        assert play_phone.locator("#decision-body button[data-primary='3'] .norad-inline-warn").count() == 0
        play_phone.click("#decision-body button[data-primary='3']")
        play_phone.wait_for_selector(f"#decision-body button.btn-target-card[data-primary='{mexico}']")
        assert play_phone.locator("#decision-body .norad-alert").count() == 0
        assert play_phone.locator("#decision-body .norad-pill").count() == 0
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{mexico}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-outcome")
        assert play_phone.locator("#play-sheet.play-sheet-confirm").count() == 0
        assert play_phone.evaluate("() => window.__play.full.defcon") == 3
        play_phone.click("#play-sheet [data-close-sheet]")

        # 6. Without US control of Canada -> no NORAD warnings even at DEFCON 3.
        _load(play_phone, make_state(player=ts.Player.USSR, defcon=3, canada_us=2))
        play_card(red_scare)
        play_phone.wait_for_selector("#decision-body button[data-primary='3']")
        assert play_phone.locator("#decision-body button[data-primary='3'] .norad-inline-warn").count() == 0
        play_phone.click("#decision-body button[data-primary='3']")
        play_phone.wait_for_selector(f"#decision-body button.btn-target-card[data-primary='{iran}']")
        assert play_phone.locator("#decision-body .norad-alert").count() == 0
        assert play_phone.locator("#decision-body .norad-pill").count() == 0
        play_phone.click(f"#decision-body button.btn-target-card[data-primary='{iran}']")
        play_phone.wait_for_selector("#play-sheet.play-sheet-outcome")
        assert play_phone.locator("#play-sheet.play-sheet-confirm").count() == 0
        assert play_phone.evaluate("() => window.__play.full.defcon") == 2
        assert not native_dialogs, native_dialogs
    finally:
        play_phone.remove_listener("dialog", _on_dialog)


def test_nonlocal_effect_warnings_traps_modifiers_and_riders(play_phone: Any) -> None:
    """Comprehensive E2E check for nonlocal surprises:
    - Quagmire trap HUD badge/prompt & card-sheet discard wording;
    - Missile Envy forced-play banner;
    - Held Scoring Card banner + danger modal;
    - DEFCON-2 suicide Event inline warnings + danger modal;
    - Europe Scoring under opponent Europe Control danger modal;
    - We Will Bury You pending banner + avoidable-loss modal + History rider;
    - Flower Power card-sheet/mode warning + modal + History rider;
    - Yuri & Samantha + SALT + Death Squads modifiers + modal + History rider;
    - U-2 Incident warning + modal, blocked-event explanation (OPEC/North Sea Oil),
      Iran-Contra realignment chip, and Vietnam Revolts conditional Ops chip (skipping China Card)."""
    asia_scoring, europe_scoring, duck_and_cover, china_card = 1, 2, 4, 6
    red_scare, un_intervention, brush_war, missile_envy, opec = 31, 32, 36, 49, 61
    iran, italy, mexico = 25, 10, 64

    def make_state(
        player: ts.Player = ts.Player.US,
        turn: int = 5,
        ar: int = 1,
        defcon: int = 4,
        flags: int = 0,
        cards: tuple[int, ...] = (red_scare, brush_war),
        forced_card_id: int = 0,
    ) -> ts.GameState:
        s = _us_action_round(7)
        save = s.to_save_dict()
        save["turn"] = turn
        save["action_round"] = ar
        save["defcon"] = defcon
        save["persistent_effects"] = flags
        save["phasing_player"] = int(player)
        save["ctx_stack"][0]["decision_player"] = int(player)
        save["ctx_stack"][0]["decision_type"] = int(ts.DecisionType.SELECT_CARD)
        save["ctx_stack"][0]["resolving_card"] = 0
        if forced_card_id:
            save["forced_card_player"] = int(player)
            save["forced_card_id"] = forced_card_id
        else:
            save["forced_card_player"] = 0
            save["forced_card_id"] = 0
        hand = int(ts.hand_of(player))
        for cid in range(1, 111):
            if save["card_locations"][cid] == hand:
                save["card_locations"][cid] = int(ts.CardLocation.DISCARD_PILE)
        for cid in cards:
            save["card_locations"][cid] = hand
        save["us_influence"][italy] = 2
        save["ussr_influence"][italy] = 0
        save["us_influence"][iran] = 2
        save["ussr_influence"][iran] = 0
        save["us_influence"][mexico] = 0
        save["ussr_influence"][mexico] = 2
        return ts.state_from_save_dict(save)

    def play_card(cid: int) -> None:
        play_phone.click(f"#play-decision-cards [data-card='{cid}']")
        play_phone.wait_for_selector(f"#play-sheet [data-play='{cid}']")
        play_phone.click(f"#play-sheet [data-play='{cid}']")

    # 1. Quagmire trap: badge says QUAGMIRE, prompt explains discard+roll, card sheet button says Discard.
    _load(play_phone, make_state(player=ts.Player.US, flags=ts.EffectBits.QUAGMIRE_ACTIVE, cards=(red_scare, brush_war)))
    assert play_phone.inner_text("#decision-type-badge").strip() == "QUAGMIRE"
    assert "Trapped in Quagmire" in play_phone.locator("#decision-body .trap-alert").inner_text()
    play_phone.click(f"#play-decision-cards [data-card='{red_scare}']")
    play_phone.wait_for_selector(f"#play-sheet [data-play='{red_scare}']")
    assert "Discard Red Scare/Purge & roll escape" in play_phone.locator(f"#play-sheet [data-play='{red_scare}']").inner_text()
    assert "Trapped in Quagmire" in play_phone.locator("#play-sheet .card-sheet-warn").inner_text()
    play_phone.click("#play-sheet-close")

    # 2. Missile Envy forced play banner.
    _load(play_phone, make_state(player=ts.Player.USSR, cards=(missile_envy, red_scare), forced_card_id=missile_envy))
    assert "Missile Envy Forced Play" in play_phone.locator("#decision-body .cmc-alert-warn").inner_text()

    # 3. Held Scoring Card banner + danger confirmation modal on last AR of Turn 1.
    _load(play_phone, make_state(player=ts.Player.US, turn=1, ar=6, cards=(asia_scoring, red_scare)))
    assert "Scoring Card Must Be Played" in play_phone.locator("#decision-body .cmc-alert-danger").inner_text()
    play_phone.click(f"#play-decision-cards [data-card='{red_scare}']")
    play_phone.wait_for_selector("#play-sheet .card-sheet-warn-danger")
    play_phone.click(f"#play-sheet [data-play='{red_scare}']")
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-danger")
    assert "HELD SCORING CARD" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
    play_phone.click("#play-sheet [data-confirm-cancel]")
    assert not play_phone.evaluate("() => window.__play.full.is_terminal")

    # 4. DEFCON-2 suicide Event (USSR holds US Duck and Cover): Event & Ops warn red, Space does not, Event opens danger modal.
    _load(play_phone, make_state(player=ts.Player.USSR, defcon=2, cards=(duck_and_cover, red_scare)))
    play_card(duck_and_cover)
    play_phone.wait_for_selector("#decision-body button[data-primary='0']")
    assert play_phone.locator("#decision-body button[data-primary='0'] .cmc-inline-danger").count() == 1
    assert play_phone.locator("#decision-body button[data-primary='2'] .cmc-inline-danger").count() == 1
    assert play_phone.locator("#decision-body button[data-primary='1'] .cmc-inline-danger").count() == 0
    play_phone.click("#decision-body button[data-primary='0']")
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-danger")
    assert "drops DEFCON to 1" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
    play_phone.click("#play-sheet [data-confirm-cancel]")
    assert play_phone.evaluate("() => window.__play.full.defcon") == 2

    # 5. Europe Scoring under USSR Europe Control -> danger confirmation modal.
    eu_state = make_state(player=ts.Player.US, cards=(europe_scoring, red_scare))
    eu_save = eu_state.to_save_dict()
    # Give USSR control of all 5 Europe battlegrounds (W.Germany=7, France=8, Italy=10, E.Germany=14, Poland=15) + extras.
    for cid in range(0, 21):
        eu_save["us_influence"][cid] = 0
    for cid in (7, 8, 10, 14, 15, 16, 17, 18):
        eu_save["ussr_influence"][cid] = 6
    _load(play_phone, ts.state_from_save_dict(eu_save))
    play_card(europe_scoring)
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-danger")
    assert "EUROPE CONTROL" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
    play_phone.click("#play-sheet [data-confirm-cancel]")
    assert not play_phone.evaluate("() => window.__play.full.is_terminal")

    # 6. We Will Bury You pending + UN Intervention in hand -> banner, modal when choosing other card, and History rider.
    _load(play_phone, make_state(player=ts.Player.US, flags=ts.EffectBits.WE_WILL_BURY_YOU_PENDING, cards=(un_intervention, red_scare)))
    assert "We Will Bury You" in play_phone.locator("#decision-body .cmc-alert-warn").inner_text()
    play_card(red_scare)
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-reveal")
    assert "USSR will score +3 VP" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
    play_phone.click("#play-sheet [data-confirm-ok]")
    play_phone.wait_for_selector("#decision-body button[data-primary='1']")
    play_phone.click("#decision-body button[data-primary='1']")  # Space Race to finish round cleanly
    play_phone.click("#play-sheet [data-close-sheet]")
    play_phone.click("button.play-tab[data-tab='history']")
    assert "We Will Bury You" in play_phone.locator(".entry .entry-rider").first.inner_text()
    play_phone.click("button.play-tab[data-tab='board']")

    # 7. Flower Power on US Brush War -> card-sheet note, Event/Ops warn (not Space), modal, and History rider.
    _load(play_phone, make_state(player=ts.Player.US, flags=ts.EffectBits.FLOWER_POWER_ACTIVE, cards=(brush_war, red_scare)))
    play_phone.click(f"#play-decision-cards [data-card='{brush_war}']")
    play_phone.wait_for_selector("#play-sheet .card-sheet-warn")
    assert "Flower Power" in play_phone.locator("#play-sheet .card-sheet-warn").inner_text()
    play_phone.click(f"#play-sheet [data-play='{brush_war}']")
    play_phone.wait_for_selector("#decision-body button[data-primary='2']")
    assert play_phone.locator("#decision-body button[data-primary='2'] .cmc-inline-warn").count() == 1
    assert play_phone.locator("#decision-body button[data-primary='1'] .cmc-inline-warn").count() == 0
    play_phone.click("#decision-body button[data-primary='2']")  # OPS_INFLUENCE
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-reveal")
    assert "Flower Power gives USSR +2 VP" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
    play_phone.click("#play-sheet [data-confirm-ok]")
    play_phone.click("button.play-tab[data-tab='history']")
    assert "Flower Power: USSR +2 VP" in play_phone.locator(".entry .entry-rider").first.inner_text()
    play_phone.click("button.play-tab[data-tab='board']")

    # 8. Yuri & Samantha + SALT + Death Squads on US coup -> modifiers, Yuri banner, modal, and History rider.
    yuri_flags = ts.EffectBits.YURI_AND_SAMANTHA_ACTIVE | ts.EffectBits.SALT_ACTIVE | ts.EffectBits.DEATH_SQUADS_US
    _load(play_phone, make_state(player=ts.Player.US, defcon=4, flags=yuri_flags, cards=(red_scare, brush_war)))
    play_card(red_scare)
    play_phone.wait_for_selector("#decision-body button[data-primary='3']")
    assert play_phone.locator("#decision-body button[data-primary='3'] .cmc-inline-warn").count() == 1
    play_phone.click("#decision-body button[data-primary='3']")
    play_phone.wait_for_selector(f"#decision-body button.btn-target-card[data-primary='{mexico}']")
    mods_text = play_phone.locator("#decision-body .hud-modifiers").inner_text()
    assert "SALT Negotiations" in mods_text and "Death Squads: +1" in mods_text, mods_text
    assert "Yuri and Samantha" in play_phone.locator("#decision-body .cmc-alert-warn").inner_text()
    play_phone.click(f"#decision-body button.btn-target-card[data-primary='{mexico}']")
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-reveal")
    assert "Yuri and Samantha gives USSR +1 VP" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
    play_phone.click("#play-sheet [data-confirm-ok]")
    play_phone.click("#play-sheet [data-close-sheet]")
    play_phone.click("button.play-tab[data-tab='history']")
    assert "Yuri and Samantha: USSR +1 VP" in play_phone.locator(".entry .entry-rider").first.inner_text()
    play_phone.click("button.play-tab[data-tab='board']")

    # 9. U-2 Incident on UN Intervention + Blocked Event reason (OPEC under North Sea Oil) + Iran-Contra chip.
    _load(play_phone, make_state(
        player=ts.Player.US,
        flags=ts.EffectBits.U2_INCIDENT_ACTIVE | ts.EffectBits.IRAN_CONTRA_ACTIVE,
        cards=(un_intervention, duck_and_cover, opec),
    ))
    # Give US an opponent card (OPEC) so UN Intervention Event is legal.
    play_card(un_intervention)
    play_phone.wait_for_selector("#decision-body button[data-primary='0']")
    assert "U-2 Incident" in play_phone.locator("#decision-body button[data-primary='0'] .cmc-inline-warn").inner_text()
    assert "Iran-Contra Scandal" in play_phone.locator("#decision-body .hud-modifiers").inner_text()
    play_phone.click("#decision-body button[data-primary='0']")
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-reveal")
    assert "U-2 Incident gives USSR +1 VP" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
    play_phone.click("#play-sheet [data-confirm-cancel]")

    # OPEC blocked by North Sea Oil explains why Event is omitted.
    _load(play_phone, make_state(player=ts.Player.USSR, flags=ts.EffectBits.NORTH_SEA_OIL_PLAYED, cards=(opec, red_scare)))
    play_card(opec)
    play_phone.wait_for_selector("#decision-body .hud-blocked-note")
    assert "Event prevented by North Sea Oil." in play_phone.locator("#decision-body .hud-blocked-note").inner_text()

    # 10. Vietnam Revolts conditional +1 SE Asia chip shown on regular USSR card, skipped on The China Card.
    vn_state = make_state(player=ts.Player.USSR, flags=ts.EffectBits.VIETNAM_REVOLTS_ACTIVE, cards=(red_scare, brush_war))
    vn_save = vn_state.to_save_dict()
    vn_save["china_card_holder"] = int(ts.Player.USSR)
    vn_save["china_card_playable"] = 1
    _load(play_phone, ts.state_from_save_dict(vn_save))
    play_card(red_scare)
    play_phone.wait_for_selector("#decision-body button[data-primary='2']")
    play_phone.click("#decision-body button[data-primary='2']")
    play_phone.wait_for_selector("#decision-body .hud-modifiers")
    assert "Vietnam Revolts" in play_phone.locator("#decision-body .hud-modifiers").inner_text()

    _load(play_phone, ts.state_from_save_dict(vn_save))
    play_card(china_card)
    play_phone.wait_for_selector("#decision-body button[data-primary='2']")
    play_phone.click("#decision-body button[data-primary='2']")
    assert play_phone.locator("#decision-body .hud-modifiers").count() == 0


def test_experimental_settings_alarms_bg_strips_and_pins_on_play_page(play_phone: Any) -> None:
    """Experimental board aids sit behind Settings toggles and stay off by default.
    Enabling State alarms, Battleground strips, and Pinned countries surfaces unarmed NORAD/Canada,
    late-turn Mil Ops deficits, face-up China Card exposure, inline BG numbers, promoted active
    non-BGs, inline region-map context tags, and live pinned country chips."""
    cid = {c["name"]: c["id"] for c in json.loads(Path("rules/map.json").read_text())["countries"]}
    canada, thailand, vietnam, italy = cid["Canada"], cid["Thailand"], cid["Vietnam"], cid["Italy"]

    # Default state: classic 2x3 tiles, no radar / strips / alarms / pins.
    assert play_phone.locator(".tiles .tile").count() == 6
    assert play_phone.locator(".radar-card").count() == 0
    assert play_phone.locator(".rstrips").count() == 0
    assert play_phone.locator(".alarms-strip").count() == 0

    # Open mid-game Settings sheet via ⚙ and enable alarms, bgStrips, and pins.
    play_phone.click("[data-open-settings]")
    play_phone.wait_for_selector(".settings-sheet")
    play_phone.click(".settings-sheet input[data-play-pref='alarms']")
    play_phone.click(".settings-sheet input[data-play-pref='bgStrips']")
    play_phone.click(".settings-sheet input[data-play-pref='pins']")
    play_phone.click(".settings-sheet [data-close-sheet]")

    # Build a US AR6 state: NORAD active with uncontrolled Canada 2/0, Mil Ops 0/3, USSR face-up China Card
    # near exact-stability Thailand 2/0, and contested Italy 2/2.
    s = _us_action_round(7)
    save = s.to_save_dict()
    save["turn"] = 2
    save["action_round"] = 6
    save["defcon"] = 3
    save["mil_ops_us"] = 0
    save["mil_ops_ussr"] = 3
    save["china_card_holder"] = int(ts.Player.USSR)
    save["china_card_playable"] = 1
    save["persistent_effects"] = int(ts.EffectBits.NORAD_ACTIVE)
    save["us_influence"][canada] = 2
    save["ussr_influence"][canada] = 0
    save["us_influence"][thailand] = 2
    save["ussr_influence"][thailand] = 0
    save["us_influence"][vietnam] = 0
    save["ussr_influence"][vietnam] = 2
    save["us_influence"][italy] = 2
    save["ussr_influence"][italy] = 2
    _load(play_phone, ts.state_from_save_dict(save))

    # Layer 1 State Alarms strip surfaces all three right-now structural issues.
    alarms_text = play_phone.locator(".alarms-strip").inner_text()
    assert "NORAD unarmed" in alarms_text and "CA 2/0 (+2)" in alarms_text, alarms_text
    assert "Mil Ops 0/3" in alarms_text, alarms_text
    assert "China Card live" in alarms_text and "TH" in alarms_text, alarms_text

    # Global NORAD effect chip upgrades to amber unarmed status.
    norad_chip = play_phone.locator(".effects .chip-effect[data-effect='NORAD_ACTIVE']")
    assert "NORAD (needs CA +2)" in norad_chip.inner_text()
    assert "chip-unarmed" in (norad_chip.get_attribute("class") or "")

    # 6-Band Battleground Strips replace 2x3 tiles with inline BG numbers + promoted Canada (NORAD) & CC tag.
    assert play_phone.locator(".rstrips .rstrip").count() == 6
    eu_strip = play_phone.locator(".rstrip[data-region='Europe']")
    assert eu_strip.locator(f".bpill[data-info='{italy}']").count() == 1
    assert "bpill-contested" in (eu_strip.locator(f".bpill[data-info='{italy}']").get_attribute("class") or "")
    ca_pill = eu_strip.locator(f".bpill[data-info='{canada}']")
    assert ca_pill.count() == 1 and "NORAD" in ca_pill.inner_text()
    th_pill = play_phone.locator(f".rstrip[data-region='Asia'] .bpill[data-info='{thailand}']")
    assert th_pill.count() == 1 and "CC" in th_pill.inner_text()

    # Zero horizontal overflow at 390px phone width.
    assert play_phone.evaluate("document.documentElement.scrollWidth <= window.innerWidth")

    # Tapping the NORAD alarm jumps straight to Europe's map where Canada carries the inline NORAD badge.
    play_phone.click(".alarm-pill:has-text('NORAD unarmed')")
    play_phone.wait_for_selector(".rmap")
    assert "NORAD" in play_phone.locator(f".mcard[data-info='{canada}'] .mc-ctx-tag").inner_text()

    # Pin Canada from its detail sheet, verify live chip on Board, then unpin.
    play_phone.click(f".mcard[data-info='{canada}']")
    play_phone.wait_for_selector(".country-sheet [data-pin-toggle]")
    play_phone.click(".country-sheet [data-pin-toggle]")
    assert "Watching" in play_phone.locator(".country-sheet [data-pin-toggle]").inner_text()
    play_phone.click("#play-sheet-close")
    play_phone.click("[data-back]")
    play_phone.wait_for_selector(".pins-strip")
    pin_text = play_phone.locator(".pins-strip").inner_text()
    assert "CA" in pin_text and "2/0" in pin_text and "+2" in pin_text, pin_text
    play_phone.click(f".pins-strip [data-pin-remove='{canada}']")
    assert play_phone.locator(".pins-strip").count() == 0

    # Controlling Canada (4/0) clears the NORAD alarm and flips the effect chip to armed.
    save["us_influence"][canada] = 4
    _load(play_phone, ts.state_from_save_dict(save))
    assert play_phone.locator(".alarm-pill:has-text('NORAD unarmed')").count() == 0
    assert "NORAD (armed)" in play_phone.locator(".effects .chip-effect[data-effect='NORAD_ACTIVE']").inner_text()


def test_down_a_card_header_alarms_and_north_sea_oil_warning(play_phone: Any) -> None:
    """Being down a card surfaces in the always-visible Cards header track and symmetric Attention
    alarms for both players, and playing North Sea Oil for its Event warns inline and asks for
    confirmation when US has no spare card for an 8th Action Round."""
    card_ids = {c["name"]: c["id"] for c in json.loads(Path("rules/cards.json").read_text())}
    north_sea_oil = card_ids["North Sea Oil"]
    play_phone.click("[data-open-settings]")
    play_phone.wait_for_selector(".settings-sheet")
    play_phone.click(".settings-sheet input[data-play-pref='alarms']")
    play_phone.click(".settings-sheet [data-close-sheet]")

    s = _us_action_round(7)
    save = s.to_save_dict()
    save["turn"] = 8
    save["action_round"] = 2
    save["phasing_player"] = int(ts.Player.US)
    save["ctx_stack"][0]["decision_player"] = int(ts.Player.US)
    save["ctx_stack"][0]["decision_type"] = int(ts.DecisionType.SELECT_CARD)
    save["ctx_stack"][0]["resolving_card"] = 0
    save["china_card_holder"] = int(ts.Player.USSR)
    save["china_card_playable"] = 0
    # Put 6 cards in US hand on T8 AR2 (6 regular ARs left -> down 1 card, 0 hold) and 6 in USSR hand (5 left -> normal).
    us_hand = int(ts.hand_of(ts.Player.US))
    ussr_hand = int(ts.hand_of(ts.Player.USSR))
    discard = int(ts.CardLocation.DISCARD_PILE)
    for cid in range(1, 111):
        if save["card_locations"][cid] in (us_hand, int(ts.CardLocation.HAND_US_KNOWN), ussr_hand, int(ts.CardLocation.HAND_USSR_KNOWN)):
            save["card_locations"][cid] = discard
    for cid in (north_sea_oil, 10, 11, 12, 13, 14):
        save["card_locations"][cid] = us_hand
    for cid in (15, 16, 17, 18, 19, 20):
        save["card_locations"][cid] = ussr_hand
    st = ts.state_from_save_dict(save)
    _load(play_phone, st)

    # Always-visible Cards track highlights US down 1 (−1) without highlighting normal USSR.
    cards_trk = play_phone.locator("#play-tracks .trk-cards")
    assert cards_trk.is_visible()
    assert cards_trk.locator(".trk-card-down").count() == 1
    assert "−1" in cards_trk.locator(".trk-card-down").inner_text()
    assert "You're down 1 card (0 hold)" in play_phone.locator(".alarms-strip").inner_text()

    # Opponent (USSR) sees the symmetric alert that US is down 1 card.
    play_phone.evaluate("""() => {
      const app = window.__play;
      app.replayActive = true;
      app.replayStep = 0;
      app.replaySide = "USSR";
      app.update(false);
    }""")
    assert "US down 1 card (0 hold)" in play_phone.locator(".alarms-strip").inner_text()
    assert play_phone.locator("#play-tracks .trk-cards .trk-card-down").count() == 1
    play_phone.evaluate("() => { window.__play.replayActive = false; window.__play.update(false); }")

    # Tapping North Sea Oil in hand warns inside the card sheet, inside Resolve the Event, and confirms before playing.
    play_phone.click(f"#play-decision-cards button[data-card='{north_sea_oil}']")
    play_phone.wait_for_selector("#play-sheet .card-sheet")
    assert "down a card" in play_phone.locator("#play-sheet .card-sheet-warn").inner_text()
    play_phone.click(f"#play-sheet button[data-play='{north_sea_oil}']")
    play_phone.wait_for_selector("#decision-body button[data-primary='0']")
    assert "down a card" in play_phone.locator("#decision-body button[data-primary='0'] .cmc-inline-warn").inner_text()
    # Ops button does not get the Event warning.
    assert play_phone.locator("#decision-body button[data-primary='2'] .cmc-inline-warn").count() == 0
    # Clicking Resolve the Event opens the confirmation modal; Cancel aborts cleanly.
    play_phone.click("#decision-body button[data-primary='0']")
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-reveal")
    modal_text = play_phone.locator("#play-sheet .confirm-modal").inner_text()
    assert "North Sea Oil" in modal_text and "8th Action Round" in modal_text, modal_text
    play_phone.click("#play-sheet [data-confirm-cancel]")
    assert play_phone.locator("#decision-body button[data-primary='0']").is_visible()


def test_defcon_suicide_hand_alert_and_play_confirmation(play_phone: Any) -> None:
    """Holding a DEFCON suicide card (e.g. Grain Sales to Soviets for USSR, Lone Gunman for US)
    surfaces a danger alert at DEFCON 2 (tapping opens the card sheet with a red warning) and asks
    for thermonuclear-war confirmation before playing it for Ops (but not Space)."""
    card_ids = {c["name"]: c["id"] for c in json.loads(Path("rules/cards.json").read_text())}
    grain_sales = card_ids["Grain Sales to Soviets"]
    cid = {c["name"]: c["id"] for c in json.loads(Path("rules/map.json").read_text())["countries"]}

    play_phone.click("[data-open-settings]")
    play_phone.wait_for_selector(".settings-sheet")
    play_phone.click(".settings-sheet input[data-play-pref='alarms']")
    play_phone.click(".settings-sheet [data-close-sheet]")

    s = _us_action_round(7)
    save = s.to_save_dict()
    save["turn"] = 5
    save["action_round"] = 2
    save["defcon"] = 2
    save["phasing_player"] = int(ts.Player.USSR)
    save["ctx_stack"][0]["decision_player"] = int(ts.Player.USSR)
    save["ctx_stack"][0]["decision_type"] = int(ts.DecisionType.SELECT_CARD)
    save["ctx_stack"][0]["resolving_card"] = 0
    save["ussr_influence"][cid["Cuba"]] = 3
    save["us_influence"][cid["Cuba"]] = 0
    ussr_hand = int(ts.hand_of(ts.Player.USSR))
    discard = int(ts.CardLocation.DISCARD_PILE)
    for c_id in range(1, 111):
        if save["card_locations"][c_id] in (ussr_hand, int(ts.CardLocation.HAND_USSR_KNOWN)):
            save["card_locations"][c_id] = discard
    for c_id in (grain_sales, 15, 16, 17, 18, 19, 20):
        save["card_locations"][c_id] = ussr_hand
    _load(play_phone, ts.state_from_save_dict(save))

    # Top Attention strip surfaces red danger alert for Grain Sales; tapping it opens the card sheet with red warning.
    pill = play_phone.locator(".alarms-strip .alarm-pill.alarm-danger:has-text('Grain Sales')")
    assert pill.count() == 1
    pill.click()
    play_phone.wait_for_selector("#play-sheet .card-sheet")
    assert "DEFCON suicide" in play_phone.locator("#play-sheet .card-sheet-warn-danger").inner_text()

    # Selecting Grain Sales -> Ops shows inline red warning (Space does not) and clicking Ops opens danger confirm.
    play_phone.click(f"#play-sheet button[data-play='{grain_sales}']")
    play_phone.wait_for_selector("#decision-body button[data-primary='2']")
    assert play_phone.locator("#decision-body button[data-primary='2'] .cmc-inline-danger").count() == 1
    assert play_phone.locator("#decision-body button[data-primary='1'] .cmc-inline-danger").count() == 0
    play_phone.click("#decision-body button[data-primary='2']")
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm .confirm-danger")
    assert "Grain Sales to Soviets" in play_phone.locator("#play-sheet .confirm-modal").inner_text()
    play_phone.click("#play-sheet [data-confirm-cancel]")


def test_global_radar_loupe_lenses_and_expandable_fullboard_on_play_page(play_phone: Any) -> None:
    """Global Tactical Radar renders all 84 label-free nodes with continent borders and Pacific
    US-Japan wrap, supports hold-and-drag Magnifying Loupe inspection, switches Scan Lenses
    (player-actionable Fragile / Live cards / This turn) with clickable card references, surfaces
    symmetric alerts, and expands to a full-screen numbers board with a Codes toggle."""
    cid = {c["name"]: c["id"] for c in json.loads(Path("rules/map.json").read_text())["countries"]}
    canada, uk, italy = cid["Canada"], cid["United Kingdom"], cid["Italy"]
    zaire, angola, japan = cid["Zaire"], cid["Angola"], cid["Japan"]
    nk, pakistan, afghanistan, australia = cid["North Korea"], cid["Pakistan"], cid["Afghanistan"], cid["Australia"]

    # Enable all experimental board aids via the Settings quick button.
    play_phone.click("[data-open-settings]")
    play_phone.wait_for_selector(".settings-sheet")
    play_phone.click(".settings-sheet [data-prefs-all='1']")
    play_phone.click(".settings-sheet [data-close-sheet]")

    s = _us_action_round(7)
    save = s.to_save_dict()
    save["turn"] = 4
    save["defcon"] = 3
    save["persistent_effects"] = int(ts.EffectBits.NORAD_ACTIVE) | int(ts.EffectBits.US_JAPAN_PACT_ACTIVE)
    save["us_influence"][canada] = 2
    save["ussr_influence"][canada] = 0
    save["us_influence"][uk] = 4
    save["ussr_influence"][uk] = 0
    save["us_influence"][italy] = 2
    save["ussr_influence"][italy] = 2
    # US adjacent to empty Angola via Zaire; USSR has no adjacency to Angola (clear SA/Botswana too).
    save["us_influence"][zaire] = 1
    save["ussr_influence"][zaire] = 0
    for name in ("Angola", "South Africa", "Botswana"):
        save["us_influence"][cid[name]] = 0
        save["ussr_influence"][cid[name]] = 0
    # Thin USSR Domination in Asia (2 BGs / 3 countries vs US 1 BG / 2 countries) -> symmetric Dom alerts!
    for name in ("North Korea", "South Korea", "Japan", "Pakistan", "India", "Thailand", "Afghanistan", "Australia", "Vietnam", "Laos/Cambodia", "Burma", "Malaysia", "Indonesia", "Philippines", "Taiwan"):
        save["us_influence"][cid[name]] = 0
        save["ussr_influence"][cid[name]] = 0
    save["ussr_influence"][nk] = 3
    save["ussr_influence"][pakistan] = 2
    save["ussr_influence"][afghanistan] = 2
    save["us_influence"][japan] = 4
    save["us_influence"][australia] = 4
    st = ts.state_from_save_dict(save)
    # Put Special Relationship (#105) & Asia Scoring (#1) in draw deck; put Decolonization (#30) in discard.
    st.set_card_location(105, ts.CardLocation.DRAW_DECK)
    st.set_card_location(1, ts.CardLocation.DRAW_DECK)
    st.set_card_location(30, ts.CardLocation.DISCARD_PILE)
    _load(play_phone, st)

    # Symmetric Domination break alert for US while Asia Scoring is live.
    assert "1 from breaking USSR Dom" in play_phone.locator(".alarms-strip").inner_text()

    # Radar renders all 84 countries, 6 continent borders (including EU/CA), Pacific US-Japan wrap, zero overflow.
    play_phone.wait_for_selector(".radar-card svg.radar-svg")
    assert play_phone.locator(".radar-svg .rnode").count() == 84
    assert play_phone.locator(".radar-svg .radar-continent-border").count() == 6
    assert play_phone.locator(".radar-svg .radar-continent-border[data-border='eu-ca']").count() == 1
    assert play_phone.locator(".radar-svg .radar-pacific").count() == 1
    assert 'x1="85" y1="230" x2="945" y2="280"' not in play_phone.locator(".radar-svg").inner_html()
    assert play_phone.evaluate("document.documentElement.scrollWidth <= window.innerWidth")

    # Hold & drag on Canada opens the Magnifying Loupe showing CA + exact numbers, then hides on release.
    ca_box = play_phone.locator(f".radar-svg .rnode[data-radar-id='{canada}']").bounding_box()
    assert ca_box is not None
    cx, cy = ca_box["x"] + ca_box["width"] / 2, ca_box["y"] + ca_box["height"] / 2
    play_phone.mouse.move(cx, cy)
    play_phone.mouse.down()
    play_phone.wait_for_timeout(240)
    assert play_phone.locator(".radar-loupe:not(.hidden) svg.loupe-svg").count() == 1
    assert "Canada" in play_phone.locator(".radar-loupe .loupe-head").inner_text()
    play_phone.mouse.up()
    assert play_phone.locator(".radar-loupe.hidden").count() == 1

    # Switch to Fragile lens -> Canada, Italy, and US-adjacent Angola highlighted (opacity 1); safe Japan dimmed.
    play_phone.click("[data-radar-lens='fragile']")
    assert play_phone.locator(f".radar-svg .rnode[data-radar-id='{canada}']").get_attribute("opacity") == "1"
    assert play_phone.locator(f".radar-svg .rnode[data-radar-id='{italy}']").get_attribute("opacity") == "1"
    assert play_phone.locator(f".radar-svg .rnode[data-radar-id='{angola}']").get_attribute("opacity") == "1"
    assert play_phone.locator(f".radar-svg .rnode[data-radar-id='{japan}']").get_attribute("opacity") != "1"

    # Switch view to USSR without Decolonization -> Angola dimmed & symmetric defend Dom alert shown.
    play_phone.evaluate("""() => {
      const app = window.__play;
      app.replayActive = true;
      app.replayStep = 0;
      app.replaySide = "USSR";
      app.update(false);
    }""")
    assert "defend Dom" in play_phone.locator(".alarms-strip").inner_text()
    assert play_phone.locator(f".radar-svg .rnode[data-radar-id='{angola}']").get_attribute("opacity") != "1"

    # Give USSR Decolonization (#30) in hand -> Angola now lights up for USSR!
    st.set_card_location(30, ts.hand_of(ts.Player.USSR))
    _load(play_phone, st)
    assert play_phone.locator(f".radar-svg .rnode[data-radar-id='{angola}']").get_attribute("opacity") == "1"

    # Return to live US view for Live Cards & Full-Board assertions.
    play_phone.evaluate("""() => {
      const app = window.__play;
      app.replayActive = false;
      app.update(false);
    }""")

    # Switch to Live cards lens -> UK highlighted for Special Relationship; tapping UK opens lens focus.
    play_phone.click("[data-radar-lens='cards']")
    play_phone.locator(".radar-card").scroll_into_view_if_needed()
    assert play_phone.locator(f".radar-svg .rnode[data-radar-id='{uk}']").get_attribute("opacity") == "1"
    uk_box = play_phone.locator(f".radar-svg .rnode[data-radar-id='{uk}']").bounding_box()
    assert uk_box is not None
    play_phone.mouse.click(uk_box["x"] + uk_box["width"] / 2, uk_box["y"] + uk_box["height"] / 2)
    play_phone.wait_for_selector(".radar-focus")
    focus_text = play_phone.locator(".radar-focus").inner_text()
    assert "United Kingdom" in focus_text and "Special Relationship" in focus_text, focus_text

    # Expand to full-screen label-free numbers board, check borders & Pacific wrap, toggle Codes, inspect country, close.
    play_phone.click("[data-radar-expand]")
    play_phone.wait_for_selector("#play-fullboard:not(.hidden) svg.fullboard-svg")
    assert play_phone.locator("#play-fullboard .fb-node").count() == 84
    assert play_phone.locator("#play-fullboard .radar-continent-border").count() == 6
    assert play_phone.locator("#play-fullboard .radar-continent-border[data-border='eu-ca']").count() == 1
    assert play_phone.locator("#play-fullboard .radar-pacific").count() == 1
    assert "WG" not in (play_phone.locator("#play-fullboard svg.fullboard-svg").text_content() or "")
    play_phone.click("#play-fullboard [data-fb-codes]")
    assert "WG" in (play_phone.locator("#play-fullboard svg.fullboard-svg").text_content() or "")
    play_phone.click(f"#play-fullboard .fb-node[data-fb-country='{uk}']")
    play_phone.wait_for_selector("#play-fullboard .fullboard-focus")
    assert "United Kingdom" in play_phone.locator("#play-fullboard .fullboard-focus").inner_text()
    # Landscape rotation keeps full-screen board cleanly within viewport.
    play_phone.set_viewport_size({"width": 780, "height": 390})
    assert play_phone.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    play_phone.click("#play-fullboard [data-fb-close]")
    assert play_phone.locator("#play-fullboard.hidden").count() == 1


def test_replay_turn_scrubber_and_tslog_loader_on_play_page(browser: Any, site: str) -> None:
    """Players can scrub any past turn/play inside an open game (via History or the scrubber bar)
    AND load a downloaded .tslog.json file from the start screen to test experimental views across turns."""
    ctx = browser.new_context(viewport={"width": 390, "height": 780}, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    try:
        page.goto(f"{site}/play.html")
        page.wait_for_selector("[data-replay-open-file]")
        # Start screen exposes experimental settings toggles and replay loader.
        assert page.locator(".play-start input[data-play-pref='radar']").count() == 1
        assert page.locator(".play-start input[data-play-pref='bgStrips']").count() == 1
        assert page.locator(".play-start input[data-play-pref='alarms']").count() == 1
        assert page.locator(".play-start input[data-play-pref='pins']").count() == 1

        # Start practice, enable Radar + BG Strips, and play forward into Turn 2 via engine steps.
        page.click("[data-start='practice']")
        page.wait_for_selector(".tiles .tile")
        page.evaluate("""() => {
            const app = window.__play;
            const s = app.session;
            let x = 123;
            const rand = (n) => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return (x >>> 8) % n; };
            for (let i = 0; i < 450 && !app.engine.isTerminal(); i++) {
                const d = app.engine.display();
                if (d.turn >= 2 && d.current_phase_name === 'ACTION_ROUND') break;
                const legal = [];
                app.engine.mask(false).forEach((v, idx) => { if (v) legal.push(idx); });
                if (!legal.length) break;
                s.applyFlat(legal[rand(legal.length)], false, 0, { source: 'human', analysis: false });
            }
            app.update(false);
        }""")
        page.click("[data-open-settings]")
        page.click(".settings-sheet [data-prefs-all='1']")
        page.click(".settings-sheet [data-close-sheet]")
        page.wait_for_selector(".radar-card")
        page.wait_for_selector(".rstrips")

        # Open History, expand an entry, and jump directly to that play via "View board here".
        page.click("button.play-tab[data-tab='history']")
        page.wait_for_selector(".btn-scrub-open")
        page.locator(".entry .entry-when").nth(1).click()
        page.wait_for_selector(".btn-view-here")
        page.click(".btn-view-here")

        # Replay scrubber replaces decision bar and supports turn/play/perspective navigation.
        page.wait_for_selector("#play-replay-bar:not(.hidden)")
        assert page.locator("#play-decision.idle").count() == 1
        step_before = int(page.locator("[data-replay-slider]").input_value())
        page.click("[data-replay-nav='t-']")
        step_prev = int(page.locator("[data-replay-slider]").input_value())
        assert step_prev < step_before
        page.click("[data-replay-side='USSR']")
        assert "USSR" in page.locator("#play-status").inner_text()
        assert page.locator(".radar-svg .rnode").count() == 84

        # Return cleanly to live game.
        page.click("[data-replay-exit]")
        assert page.locator("#play-replay-bar.hidden").count() == 1

        # Export replay JSON and load it as an external .tslog.json replay.
        replay_json = page.evaluate("() => JSON.stringify(window.__play.session.replay())")
        err = page.evaluate("(txt) => window.__play.loadReplayData(JSON.parse(txt), 'test_game.tslog.json')", replay_json)
        assert err is None, err
        page.wait_for_selector("#play-replay-bar:not(.hidden)")
        assert "test_game.tslog.json" in page.locator("#play-status").inner_text()
        assert page.locator("[data-replay-turn-select] option").count() >= 2
        assert page.locator(".radar-svg .rnode").count() == 84
        # Exit external replay returns to Start screen.
        page.click("[data-replay-exit]")
        page.wait_for_selector("[data-replay-open-file]")
    finally:
        ctx.close()


def test_online_post_send_undo_and_race_toast_on_play_page(play_phone: Any) -> None:
    """After sending a deterministic move online (e.g. boycotting Olympic Games), play.html offers
    a slim post-send Undo bar until the opponent moves or new info is exposed, and displays clear
    toasts when a raced opponent move or refused undo occurs."""
    s = _us_action_round(7)
    save = s.to_save_dict()
    save["turn"] = 3
    save["current_phase"] = int(ts.Phase.HEADLINE)
    save["headline_stage"] = 2
    save["defcon"] = 4
    save["ctx_stack"][0]["decision_player"] = int(ts.Player.US)
    save["ctx_stack"][0]["decision_type"] = int(ts.DecisionType.CHOOSE_BRANCH)
    save["ctx_stack"][0]["resolving_card"] = 20  # Olympic Games
    save["ctx_stack"][0]["pending_op_card"] = 20
    save["ctx_stack"][0]["remaining_steps"] = 1
    save["ctx_stack"][0]["allow_early_stop"] = 0
    _load(play_phone, ts.state_from_save_dict(save))

    # Attach an online mock supporting canRequestUndo / sendUndo and simulate US boycotting Olympics,
    # clicking Send move, and having the relay ack the step.
    play_phone.evaluate("""() => {
      const app = window.__play;
      app.practice = false;
      window.__undoCalls = [];
      app.online = {
        side: "US", seed: 7, status: "online",
        online: { US: true, USSR: true }, seen: { US: "here", USSR: "here" },
        abandoned: null, headline: null, undoPending: false,
        push() {},
        canRequestUndo() { return !this.undoPending; },
        sendUndo(from, to, headline) {
          window.__undoCalls.push({ from, to, headline });
          this.undoPending = true;
          app.update(false);
          // Simulate relay sync rewinding 1 step back to Olympic Games branch choice.
          app.session.undo(false);
          app.committed = app.session.steps.length;
          this.undoPending = false;
          app.update(false);
          return true;
        },
      };
      app.update(false);
    }""")

    # US clicks Boycott (branch 1) -> uncommitted Send + Undo shown.
    play_phone.locator("#decision-body button.btn-hud-action[data-primary='1']").click()
    play_phone.wait_for_selector("#play-commit [data-send]")
    play_phone.click("#play-commit [data-send]")

    # Now it's USSR's turn, yet US exposed no new info: slim post-send undo bar appears!
    play_phone.wait_for_selector("#play-decision.undo-only #play-commit [data-undo]")
    hint = play_phone.locator("#play-commit .play-undo-hint").inner_text()
    assert "Sent" in hint and "USSR" in hint, hint

    # Clicking Undo fires sendUndo(1, 0, false) and puts US right back at Olympic Games Participate/Boycott!
    play_phone.click("#play-commit [data-undo]")
    calls = play_phone.evaluate("() => window.__undoCalls")
    assert calls == [{"from": 1, "to": 0, "headline": False}], calls
    assert play_phone.locator("#decision-body button.btn-hud-action[data-primary='0']").is_visible()
    assert play_phone.locator("#decision-body button.btn-hud-action[data-primary='1']").is_visible()

    # Now US clicks Participate (branch 0, rolls a die -> reveals info) and confirms -> Undo MUST NOT show!
    play_phone.locator("#decision-body button.btn-hud-action[data-primary='0']").click()
    play_phone.wait_for_selector("#play-sheet.play-sheet-confirm [data-confirm-ok]")
    play_phone.click("#play-sheet [data-confirm-ok]")
    # Dismiss outcome modal if shown.
    if play_phone.locator("#play-sheet [data-close-sheet]").is_visible():
        play_phone.click("#play-sheet [data-close-sheet]")
    assert play_phone.locator("#play-commit [data-undo]").count() == 0

    # Opponent-undid race error toast displays clearly.
    play_phone.evaluate("""() => {
      const app = window.__play;
      app.toast("USSR undid their last turn!", 4500);
    }""")
    toast = play_phone.locator("#play-toast.show")
    assert toast.is_visible() and "undid their last turn" in toast.inner_text()










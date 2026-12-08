"""The phone page (play.html): regional effect chips in continents and mobile decision drawer sizing.

Regional ongoing effects appear inside the continent tile(s) they affect (and in that region's
header when opened), while global effects stay in the "In effect" section below the tiles. On
Turn 10 Headline with 9 Late War cards in hand, all 9 cards fit in the decision bar without
clipping; when a decision overflows a short viewport, the scroll cue marks it until scrolled.
"""
from __future__ import annotations

from typing import Any, Iterator, List

import pytest

import ts_engine as ts
from tests.web.test_e2e_card_choices import _us_action_round, browser, site  # noqa: F401 (fixtures)

CHERNOBYL_REGION_SHIFT = 40
AFRICA = 3
MISSILE_ENVY = 49
SE_ASIA_SCORING = 38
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

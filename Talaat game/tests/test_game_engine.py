import random
import unittest
from collections import Counter

from game_engine import (
    ACTION_SHIELD,
    ACTION_SWAP,
    ACTION_THIEF,
    GameError,
    add_bot,
    create_number_deck,
    create_room,
    declare_done,
    draw_card,
    execute_bot_step,
    handle_turn_timeout,
    join_room,
    pass_fax,
    play_action_card,
    serialize_room_for_player,
    start_game,
)


class GameEngineTests(unittest.TestCase):
    def _setup_room(self, num_players=3, target_score=150, always_unlocked=False):
        room, host = create_room(
            "أحمد",
            max_players=8,
            target_score=target_score,
            action_cards_always_unlocked=always_unlocked,
        )
        players = [host]
        for idx in range(1, num_players):
            p = join_room(room, f"لاعب{idx}")
            players.append(p)
        start_game(room, host.id, rng=random.Random(42))
        return room, players

    def test_deck_has_96_cards_8_copies_each(self):
        deck = create_number_deck(random.Random(1))
        self.assertEqual(len(deck), 96)
        counts = Counter(deck)
        for num in range(1, 13):
            self.assertEqual(counts[num], 8)

    def test_secret_hands_hidden_from_other_players(self):
        room, players = self._setup_room(3)
        p0, p1, p2 = players
        p0.hand = [5, 9]
        p1.hand = [12]
        p0.action_card = ACTION_THIEF
        p1.action_card = ACTION_SHIELD

        view_p0 = serialize_room_for_player(room, p0.id)
        p0_entry = next(x for x in view_p0["players"] if x["id"] == p0.id)
        p1_entry = next(x for x in view_p0["players"] if x["id"] == p1.id)

        self.assertEqual(p0_entry["hand"], [5, 9])
        self.assertEqual(p0_entry["action_card"], ACTION_THIEF)
        self.assertNotIn("hand", p1_entry)
        self.assertNotIn("action_card", p1_entry)
        self.assertEqual(p1_entry["hand_count"], 1)
        self.assertTrue(p1_entry["has_action_card"])

    def test_duplicate_shield_saves_first_duplicate_then_second_busts(self):
        room, players = self._setup_room(2)
        p0, p1 = players
        p0.hand = [3, 7, 10]
        self.assertTrue(p0.duplicate_shield)
        # Top of deck (popped from end) is 7 -> 1st duplicate, saved by shield!
        room.deck = [1, 2, 10, 7]

        res1 = draw_card(room, p0.id)
        self.assertFalse(res1["busted"])
        self.assertTrue(res1["shield_saved"])
        self.assertFalse(p0.duplicate_shield)
        self.assertEqual(p0.hand, [3, 7, 10])
        self.assertEqual(room.discard_pile, [7])
        self.assertEqual(room.current_player().id, p1.id)

        # Next turn: p1 passes, p0 draws 10 -> 2nd duplicate without shield -> busts!
        pass_fax(room, p1.id)
        res2 = draw_card(room, p0.id)
        self.assertTrue(res2["busted"])
        self.assertEqual(p0.hand, [])
        self.assertEqual(sorted(room.discard_pile), [3, 7, 7, 10, 10])
        self.assertEqual(room.current_player().id, p1.id)

    def test_fax_keeps_top_card_in_deck_and_limits_to_3_per_round(self):
        room, players = self._setup_room(2)
        p0, p1 = players
        top_before = list(room.deck)
        pass_fax(room, p0.id)
        self.assertEqual(room.deck, top_before)
        self.assertEqual(room.current_player().id, p1.id)
        self.assertEqual(p0.fax_remaining(), 2)

        # Use remaining 2 faxes for p0
        pass_fax(room, p1.id)
        pass_fax(room, p0.id)  # 2nd fax
        pass_fax(room, p1.id)
        pass_fax(room, p0.id)  # 3rd fax
        self.assertEqual(p0.fax_remaining(), 0)

        # 4th fax in same round must fail
        pass_fax(room, p1.id)
        with self.assertRaises(GameError):
            pass_fax(room, p0.id)

    def test_cannot_declare_done_before_2_laps_without_7_distinct_cards(self):
        room, players = self._setup_room(2)
        p0, _ = players
        p0.hand = [1, 2, 3, 4, 5, 6]
        with self.assertRaises(GameError):
            declare_done(room, p0.id)

        p0.hand = [1, 2, 3, 4, 5, 6, 6]
        with self.assertRaises(GameError):
            declare_done(room, p0.id)

    def test_can_declare_done_before_7_cards_after_2_laps(self):
        room, players = self._setup_room(2)
        p0, p1 = players
        room.deck = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]

        # Lap 1
        draw_card(room, p0.id)  # p0 draws 10
        draw_card(room, p1.id)  # p1 draws 9
        self.assertEqual(room.laps_completed(), 1)
        # Still only 1 lap -> p0 cannot declare Done with < 7 cards
        with self.assertRaises(GameError):
            declare_done(room, p0.id)

        # Lap 2
        draw_card(room, p0.id)  # p0 draws 8
        draw_card(room, p1.id)  # p1 draws 7
        self.assertEqual(room.laps_completed(), 2)

        # Now 2 full laps have passed -> p0 CAN declare Done with just 2 cards!
        declare_done(room, p0.id)
        self.assertEqual(room.done_caller_id, p0.id)
        pass_fax(room, p1.id)
        self.assertEqual(room.phase, "round_over")
        # p0 has 10+8=18, p1 has 9+7=16 -> p0 wins 18 + 10 = 28!
        self.assertEqual(p0.total_score, 28)

    def test_done_triggers_final_lap_and_solo_bonus(self):
        room, players = self._setup_room(3)
        p0, p1, p2 = players
        p0.hand = [6, 7, 8, 9, 10, 11, 12]  # sum = 63
        p1.hand = [1, 2, 3]  # sum = 6
        p2.hand = [4, 5]  # sum = 9

        declare_done(room, p0.id)
        self.assertEqual(room.final_lap_queue, [p1.id, p2.id])
        self.assertEqual(room.current_player().id, p1.id)

        pass_fax(room, p1.id)
        self.assertEqual(room.current_player().id, p2.id)
        pass_fax(room, p2.id)

        self.assertEqual(room.phase, "round_over")
        self.assertEqual(p0.total_score, 63 + 10)
        self.assertEqual(p1.total_score, 0)
        self.assertEqual(p2.total_score, 0)

    def test_wrong_done_penalizes_half_total_and_winner_gets_no_bonus(self):
        room, players = self._setup_room(3)
        p0, p1, p2 = players
        p0.total_score = 81
        p0.hand = [1, 2, 3, 4, 5, 6, 7]  # sum = 28
        p1.hand = [10, 11, 12]  # sum = 33 -> highest valid!
        p2.hand = [8, 9]  # sum = 17

        declare_done(room, p0.id)
        pass_fax(room, p1.id)
        pass_fax(room, p2.id)

        self.assertEqual(room.phase, "round_over")
        # 81 // 2 = 40 penalty -> 41 remaining
        self.assertEqual(p0.total_score, 41)
        self.assertEqual(p1.total_score, 33)  # No +10 bonus!
        self.assertEqual(p2.total_score, 0)
        self.assertEqual(room.round_summary["done_outcome"], "wrong")

    def test_tie_with_done_caller_inside_tie_gives_half_plus_full_bonus(self):
        room, players = self._setup_room(3)
        p0, p1, p2 = players
        p0.hand = [1, 2, 3, 4, 5, 6, 9]  # sum = 30
        p1.hand = [8, 10, 12]  # sum = 30 (tie!)
        p2.hand = [7]  # sum = 7

        declare_done(room, p0.id)
        pass_fax(room, p1.id)
        pass_fax(room, p2.id)

        self.assertEqual(room.round_summary["done_outcome"], "correct_tie")
        self.assertEqual(p0.total_score, 15 + 10)
        self.assertEqual(p1.total_score, 15)
        self.assertEqual(p2.total_score, 0)

    def test_tie_with_done_caller_outside_tie_penalizes_caller(self):
        room, players = self._setup_room(3)
        p0, p1, p2 = players
        p0.total_score = 60
        p0.hand = [1, 2, 3, 4, 5, 6, 7]  # sum = 28
        p1.hand = [10, 11, 12]  # sum = 33
        p2.hand = [9, 12, 12]  # Wait: duplicate! Let's give p2 valid 33:
        p2.hand = [3, 8, 10, 12]  # sum = 33

        declare_done(room, p0.id)
        pass_fax(room, p1.id)
        pass_fax(room, p2.id)

        self.assertEqual(room.round_summary["done_outcome"], "wrong")
        self.assertEqual(p0.total_score, 30)  # penalized half
        self.assertEqual(p1.total_score, 16)  # 33 // 2 without bonus
        self.assertEqual(p2.total_score, 16)

    def test_thief_steals_without_duplicate_bust_and_shield_reflects(self):
        room, players = self._setup_room(3)
        p0, p1, p2 = players
        # Unlock action cards by giving p0 >= 5 cards
        p0.hand = [1, 2, 3, 4, 5]
        p0.action_card = ACTION_THIEF
        p1.hand = [5]  # Same as one of p0's cards!
        p1.action_card = None
        p2.hand = [11]
        p2.action_card = ACTION_SHIELD

        # Normal steal: p0 steals 5 from p1 -> keeps duplicate [1,2,3,4,5,5] without busting!
        res = play_action_card(room, p0.id, p1.id, rng=random.Random(0))
        self.assertFalse(res["reflected"])
        self.assertEqual(p1.hand, [])
        self.assertEqual(p0.hand, [1, 2, 3, 4, 5, 5])
        self.assertTrue(p0.has_duplicate())

        # Now test reflection: p1 gets thief and targets p2 who holds Shield!
        pass_fax(room, p0.id)
        p1.hand = [9]
        p1.action_card = ACTION_THIEF
        res2 = play_action_card(room, p1.id, p2.id, rng=random.Random(0))
        self.assertTrue(res2["reflected"])
        self.assertEqual(p1.hand, [])
        self.assertEqual(sorted(p2.hand), [9, 11])
        self.assertIsNone(p2.action_card)

    def test_swap_pierces_shield_and_can_flip_done_outcome(self):
        room, players = self._setup_room(2)
        p0, p1 = players
        p0.total_score = 40
        p0.hand = [6, 7, 8, 9, 10, 11, 12]  # 63
        p0.action_card = ACTION_SHIELD
        p1.hand = [1, 2]  # 3
        p1.action_card = ACTION_SWAP

        declare_done(room, p0.id)
        res = play_action_card(room, p1.id, p0.id)
        self.assertTrue(res["pierced_shield"])
        self.assertEqual(p1.hand, [6, 7, 8, 9, 10, 11, 12])
        self.assertEqual(p0.hand, [1, 2])
        pass_fax(room, p1.id)

        self.assertEqual(room.phase, "round_over")
        self.assertEqual(p0.total_score, 20)  # Done caller lost half!
        self.assertEqual(p1.total_score, 63)

    def test_deck_exhaustion_ends_round_immediately(self):
        room, players = self._setup_room(2)
        p0, p1 = players
        p0.hand = [1, 2]
        p1.hand = [10, 11]
        room.deck = [5]  # 1 card left

        res = draw_card(room, p0.id)
        self.assertTrue(res["round_ended"])
        self.assertEqual(room.phase, "round_over")
        # p0 has 1+2+5=8, p1 has 10+11=21 -> p1 wins 21
        self.assertEqual(p1.total_score, 21)

    def test_150_points_triggers_game_over(self):
        room, players = self._setup_room(2, target_score=150)
        p0, p1 = players
        p0.total_score = 100
        p0.hand = [5, 6, 7, 8, 9, 10, 11]  # 56 + 10 = 66 -> 166 >= 150
        p1.hand = [1, 2]

        declare_done(room, p0.id)
        pass_fax(room, p1.id)
        self.assertEqual(room.phase, "game_over")
        self.assertEqual(room.winner_ids, [p0.id])

    def test_full_8_bot_game_simulation_reaches_game_over(self):
        room, host = create_room("مضيف", max_players=8, target_score=150)
        for _ in range(7):
            add_bot(room, host.id)
        # Convert host to bot for automated simulation
        host.is_bot = True
        rng = random.Random(12345)
        start_game(room, host.id, rng=rng)

        steps = 0
        while room.phase != "game_over" and steps < 5000:
            if room.phase == "playing":
                self.assertTrue(execute_bot_step(room, rng=rng))
            elif room.phase == "round_over":
                from game_engine import start_next_round

                start_next_round(room, host.id, rng=rng)
            steps += 1

        self.assertEqual(room.phase, "game_over")
        self.assertTrue(len(room.winner_ids) >= 1)
        for wid in room.winner_ids:
            self.assertGreaterEqual(room.get_player(wid).total_score, 150)

    def test_30s_turn_timeout_auto_faxes_then_auto_draws_when_no_fax(self):
        room, players = self._setup_room(2)
        p0, p1 = players
        view = serialize_room_for_player(room, p0.id)
        self.assertEqual(view["turn_seconds_limit"], 30)
        self.assertGreater(view["turn_seconds_remaining"], 0)

        # When p0 still has fax remaining, timeout auto-passes via fax
        self.assertTrue(handle_turn_timeout(room))
        self.assertEqual(p0.fax_remaining(), 2)
        self.assertEqual(room.current_player().id, p1.id)

        # Exhaust p1's faxes and trigger timeout -> must auto-draw!
        p1.fax_used = 3
        deck_before = len(room.deck)
        self.assertTrue(handle_turn_timeout(room))
        self.assertEqual(len(room.deck), deck_before - 1)
        self.assertEqual(len(p1.hand), 1)
        self.assertEqual(room.current_player().id, p0.id)


if __name__ == "__main__":
    unittest.main()

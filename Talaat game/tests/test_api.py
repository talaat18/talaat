import unittest

from app import create_app


class ApiIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.app = create_app(enable_async_bots=False, enable_turn_timer=False)
        self.client = self.app.test_client()

    def test_create_join_add_bot_and_secret_isolation(self):
        # 1. Host creates room
        res = self.client.post(
            "/api/rooms",
            json={"player_name": "أحمد", "max_players": 4, "target_score": 150},
        )
        self.assertEqual(res.status_code, 201)
        data1 = res.get_json()
        code = data1["room"]["code"]
        host_token = data1["player_token"]
        host_id = data1["player_id"]

        # 2. Second player joins via invite code (lowercase test)
        res2 = self.client.post(
            f"/api/rooms/{code.lower()}/join",
            json={"player_name": "سارة"},
        )
        self.assertEqual(res2.status_code, 200)
        data2 = res2.get_json()
        p2_token = data2["player_token"]
        p2_id = data2["player_id"]

        # 3. Host adds a bot
        res3 = self.client.post(
            f"/api/rooms/{code}/bots",
            headers={"X-Player-Token": host_token},
        )
        self.assertEqual(res3.status_code, 200)
        self.assertEqual(len(res3.get_json()["room"]["players"]), 3)

        # 4. Start game
        res4 = self.client.post(
            f"/api/rooms/{code}/start",
            headers={"X-Player-Token": host_token},
        )
        self.assertEqual(res4.status_code, 200)
        room = res4.get_json()["room"]
        self.assertEqual(room["phase"], "playing")
        self.assertEqual(room["deck_count"], 96)

        # 5. Host draws a card
        res_draw = self.client.post(
            f"/api/rooms/{code}/draw",
            headers={"X-Player-Token": host_token},
        )
        self.assertEqual(res_draw.status_code, 200)
        draw_room = res_draw.get_json()["room"]
        host_view_of_host = next(p for p in draw_room["players"] if p["id"] == host_id)
        self.assertEqual(len(host_view_of_host["hand"]), 1)

        # 6. Verify player 2 cannot see host's hand or action card
        res_p2 = self.client.get(
            f"/api/rooms/{code}",
            headers={"X-Player-Token": p2_token},
        )
        self.assertEqual(res_p2.status_code, 200)
        p2_room = res_p2.get_json()["room"]
        p2_view_of_host = next(p for p in p2_room["players"] if p["id"] == host_id)
        p2_view_of_self = next(p for p in p2_room["players"] if p["id"] == p2_id)
        self.assertNotIn("hand", p2_view_of_host)
        self.assertNotIn("action_card", p2_view_of_host)
        self.assertEqual(p2_view_of_host["hand_count"], 1)
        self.assertIn("hand", p2_view_of_self)
        self.assertIn("action_card", p2_view_of_self)

        # 7. Player 2 passes (fax) -> now bot's turn
        res_fax = self.client.post(
            f"/api/rooms/{code}/fax",
            headers={"X-Player-Token": p2_token},
        )
        self.assertEqual(res_fax.status_code, 200)

        # 8. Out-of-turn action rejected
        res_invalid = self.client.post(
            f"/api/rooms/{code}/draw",
            headers={"X-Player-Token": host_token},
        )
        self.assertEqual(res_invalid.status_code, 400)

    def test_index_and_sse_stream_and_async_bot_runner(self):
        import json
        import time

        live_app = create_app(
            bot_delay_seconds=0.05, enable_async_bots=True, enable_turn_timer=False
        )
        client = live_app.test_client()

        # Index HTML served properly in Arabic RTL with new center-table elements
        index_res = client.get("/")
        self.assertEqual(index_res.status_code, 200)
        html = index_res.get_data(as_text=True)
        index_res.close()
        self.assertIn("Talaat", html)
        self.assertIn('dir="rtl"', html)
        self.assertIn("deckClickTarget", html)
        self.assertIn("discardCenterPile", html)
        self.assertIn("opponentsRing", html)

        # Create room, add bot, start game
        created = client.post("/api/rooms", json={"player_name": "خالد"}).get_json()
        code = created["room"]["code"]
        token = created["player_token"]
        client.post(f"/api/rooms/{code}/bots", headers={"X-Player-Token": token})
        client.post(f"/api/rooms/{code}/start", headers={"X-Player-Token": token})

        # Verify SSE endpoint streams initial state event
        sse_res = client.get(
            f"/api/rooms/{code}/events?token={token}",
            buffered=False,
        )
        self.assertEqual(sse_res.status_code, 200)
        self.assertIn("text/event-stream", sse_res.content_type)
        first_chunk = next(sse_res.response).decode("utf-8")
        self.assertIn("event: state", first_chunk)
        data_line = [ln for ln in first_chunk.splitlines() if ln.startswith("data: ")][0]
        sse_payload = json.loads(data_line[6:])
        self.assertEqual(sse_payload["code"], code)
        sse_res.close()

        # Host draws -> emits safe last_event without secret card number & triggers async bot
        draw_res = client.post(
            f"/api/rooms/{code}/draw", headers={"X-Player-Token": token}
        ).get_json()
        self.assertEqual(draw_res["room"]["last_event"]["type"], "draw")
        self.assertNotIn("card", draw_res["room"]["last_event"])

        for _ in range(25):
            time.sleep(0.05)
            room_now = client.get(
                f"/api/rooms/{code}", headers={"X-Player-Token": token}
            ).get_json()["room"]
            if room_now["is_viewer_turn"]:
                break
        self.assertTrue(room_now["is_viewer_turn"])
        self.assertEqual(room_now["deck_count"], 94)


if __name__ == "__main__":
    unittest.main()

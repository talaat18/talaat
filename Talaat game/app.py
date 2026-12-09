"""Flask web server with real-time SSE synchronization and bot runner for Talaat (طلعت) card game."""

from __future__ import annotations

import json
import os
import queue
import threading
import time
from typing import Any, Dict, List, Optional

from flask import Flask, Response, jsonify, request, send_from_directory, stream_with_context

from game_engine import (
    GameError,
    HOST_ABSENT_SECONDS,
    MAX_PLAYERS,
    Room,
    TARGET_WIN_SCORE,
    add_bot,
    DEFAULT_BOT_LEVEL,
    create_room,
    declare_done,
    draw_card,
    execute_bot_step,
    handle_turn_timeout,
    join_room,
    pass_fax,
    pending_actor,
    play_action_card,
    play_final_action,
    handover_host,
    react,
    remove_player,
    resolve_action_choice,
    serialize_room_for_player,
    skip_final_action,
    start_game,
    start_next_round,
    update_room_settings,
)


class RoomStore:
    """Thread-safe manager for active game rooms, SSE subscribers, and bot turns."""

    def __init__(
        self,
        bot_delay_seconds: float = 1.45,
        enable_async_bots: bool = True,
        enable_turn_timer: bool = True,
    ) -> None:
        self.rooms: Dict[str, Room] = {}
        self.subscribers: Dict[str, Dict[str, List[queue.Queue[str]]]] = {}
        self.bot_workers: set[str] = set()
        self.lock = threading.RLock()
        self.bot_delay_seconds = bot_delay_seconds
        self.enable_async_bots = enable_async_bots
        self.enable_turn_timer = enable_turn_timer
        if enable_turn_timer:
            timer_thread = threading.Thread(target=self._run_turn_timer_loop, daemon=True)
            timer_thread.start()

    def _run_turn_timer_loop(self) -> None:
        while True:
            time.sleep(0.5)
            now = time.time()
            with self.lock:
                for room in list(self.rooms.values()):
                    # A dead host phone must not freeze the table: hand the seat to
                    # somebody who is still here, in any phase.
                    if self.host_absent(room, now):
                        candidate = self._next_host_candidate(room)
                        if candidate and handover_host(room, candidate):
                            self.broadcast(room)
                    if room.phase != "playing" or room.turn_deadline <= 0:
                        continue
                    # Whoever the game is waiting on, turn or action phase.
                    actor = pending_actor(room)
                    if actor is None:
                        continue
                    if actor.is_bot:
                        # A bot with no live worker would freeze the table forever,
                        # because nothing else ever nudges a bot along.
                        self.schedule_bots_if_needed(room)
                        continue
                    if now >= room.turn_deadline:
                        if handle_turn_timeout(room):
                            self.broadcast(room)
                            self.schedule_bots_if_needed(room)

    def create(
        self,
        host_name: str,
        max_players: int = MAX_PLAYERS,
        target_score: int = TARGET_WIN_SCORE,
        action_cards_always_unlocked: bool = False,
        bot_difficulty: str = DEFAULT_BOT_LEVEL,
    ) -> tuple[Room, str, str]:
        with self.lock:
            room, host = create_room(
                host_name=host_name,
                max_players=max_players,
                target_score=target_score,
                action_cards_always_unlocked=action_cards_always_unlocked,
                existing_codes=set(self.rooms.keys()),
                bot_difficulty=bot_difficulty,
            )
            self.rooms[room.code] = room
            self.subscribers[room.code] = {}
            return room, host.id, host.token

    def get_room(self, code: str) -> Room:
        norm = code.strip().upper()
        room = self.rooms.get(norm)
        if not room:
            raise GameError("الغرفة غير موجودة أو انتهت صلاحيتها.")
        return room

    def touch(self, room: Room, player_id: str) -> None:
        """Remember this seat is still here: an open stream or any API call."""
        if player_id:
            room.presence[player_id] = time.time()

    def host_absent(self, room: Room, now: Optional[float] = None) -> bool:
        """True when the host seat has neither a live stream nor a recent call."""
        moment = time.time() if now is None else now
        if not room.host_id:
            return False
        if self.subscribers.get(room.code, {}).get(room.host_id):
            return False
        seen = room.presence.get(room.host_id, room.created_at)
        return (moment - seen) >= HOST_ABSENT_SECONDS

    def _next_host_candidate(self, room: Room) -> Optional[str]:
        """The next human seat after the host, preferring one still connected."""
        humans = [p for p in room.players if not p.is_bot]
        if len(humans) < 2:
            return None
        ids = [p.id for p in humans]
        try:
            start = ids.index(room.host_id) + 1
        except ValueError:
            start = 0
        ordered = humans[start:] + humans[:start]
        for player in ordered:
            if self.subscribers.get(room.code, {}).get(player.id):
                return player.id
        return ordered[0].id if ordered else None

    def subscribe(self, code: str, player_id: str) -> queue.Queue[str]:
        q: queue.Queue[str] = queue.Queue(maxsize=32)
        with self.lock:
            room_subs = self.subscribers.setdefault(code, {})
            player_queues = room_subs.setdefault(player_id, [])
            player_queues.append(q)
        return q

    def unsubscribe(self, code: str, player_id: str, q: queue.Queue[str]) -> None:
        with self.lock:
            room_subs = self.subscribers.get(code)
            if not room_subs:
                return
            queues = room_subs.get(player_id)
            if not queues:
                return
            if q in queues:
                queues.remove(q)
            if not queues:
                room_subs.pop(player_id, None)

    def broadcast(self, room: Room) -> None:
        with self.lock:
            room_subs = self.subscribers.get(room.code, {})
            for player_id, queues in list(room_subs.items()):
                payload = json.dumps(serialize_room_for_player(room, player_id), ensure_ascii=False)
                for q in list(queues):
                    try:
                        q.put_nowait(payload)
                    except queue.Full:
                        try:
                            q.get_nowait()
                        except queue.Empty:
                            pass
                        try:
                            q.put_nowait(payload)
                        except queue.Full:
                            pass

    def schedule_bots_if_needed(self, room: Room) -> None:
        if not self.enable_async_bots:
            return
        with self.lock:
            current = pending_actor(room)
            if room.phase != "playing" or current is None or not current.is_bot:
                return
            if room.code in self.bot_workers:
                return
            self.bot_workers.add(room.code)
            thread = threading.Thread(
                target=self._run_bot_loop,
                args=(room.code,),
                daemon=True,
            )
            thread.start()

    def _bot_fallback(self, room: Room, bot) -> bool:
        """A safe action for a bot whose own step raised."""
        try:
            if room.action_phase_active:
                skip_final_action(room, bot.id)
            elif room.pending_action_choice:
                resolve_action_choice(room, bot.id, "held")
            else:
                pass_fax(room, bot.id)
            return True
        except Exception:
            return False

    def _run_bot_loop(self, code: str) -> None:
        try:
            for _ in range(300):
                time.sleep(self.bot_delay_seconds)
                with self.lock:
                    room = self.rooms.get(code)
                    if not room or room.phase != "playing":
                        break
                    current = pending_actor(room)
                    if current is None or not current.is_bot:
                        break
                    try:
                        acted = execute_bot_step(room)
                    except Exception:
                        # Never let one bad step strand the room: fall back to the
                        # safest legal action and keep the table moving.
                        acted = self._bot_fallback(room, current)
                    if not acted:
                        break
                    self.broadcast(room)
                    next_player = pending_actor(room)
                    if room.phase != "playing" or next_player is None or not next_player.is_bot:
                        break
        finally:
            with self.lock:
                self.bot_workers.discard(code)


def create_app(
    bot_delay_seconds: float = 1.45,
    enable_async_bots: bool = True,
    enable_turn_timer: bool = True,
) -> Flask:
    static_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
    app = Flask(__name__, static_folder=static_dir, static_url_path="/static")
    store = RoomStore(
        bot_delay_seconds=bot_delay_seconds,
        enable_async_bots=enable_async_bots,
        enable_turn_timer=enable_turn_timer,
    )
    app.config["ROOM_STORE"] = store

    def _extract_token() -> Optional[str]:
        header = request.headers.get("X-Player-Token")
        if header:
            return header.strip()
        arg = request.args.get("token")
        if arg:
            return arg.strip()
        return None

    def _authenticate(room: Room) -> Any:
        token = _extract_token()
        if not token:
            raise GameError("مطلوب رمز تعريف اللاعب.")
        player = room.get_player_by_token(token)
        if not player:
            raise GameError("جلسة اللاعب غير صالحة لهذه الغرفة.")
        store.touch(room, player.id)
        return player

    @app.errorhandler(GameError)
    def handle_game_error(err: GameError):
        return jsonify({"error": str(err)}), 400

    @app.get("/")
    def index():
        return send_from_directory(static_dir, "index.html")

    @app.get("/api/health")
    def health():
        return jsonify({"status": "ok", "rooms": len(store.rooms)})

    @app.post("/api/rooms")
    def api_create_room():
        data = request.get_json(silent=True) or {}
        host_name = str(data.get("player_name", ""))
        max_players = int(data.get("max_players", MAX_PLAYERS))
        target_score = int(data.get("target_score", TARGET_WIN_SCORE))
        always_unlocked = bool(data.get("action_cards_always_unlocked", False))
        bot_difficulty = str(data.get("bot_difficulty", DEFAULT_BOT_LEVEL))

        room, player_id, token = store.create(
            host_name=host_name,
            max_players=max_players,
            target_score=target_score,
            action_cards_always_unlocked=always_unlocked,
            bot_difficulty=bot_difficulty,
        )
        return jsonify(
            {
                "room": serialize_room_for_player(room, player_id),
                "player_id": player_id,
                "player_token": token,
            }
        ), 201

    @app.post("/api/rooms/<code>/join")
    def api_join_room(code: str):
        data = request.get_json(silent=True) or {}
        player_name = str(data.get("player_name", ""))
        with store.lock:
            room = store.get_room(code)
            player = join_room(room, player_name)
            store.broadcast(room)
            return jsonify(
                {
                    "room": serialize_room_for_player(room, player.id),
                    "player_id": player.id,
                    "player_token": player.token,
                }
            )

    @app.get("/api/rooms/<code>")
    def api_get_room(code: str):
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            return jsonify({"room": serialize_room_for_player(room, player.id)})

    @app.get("/api/rooms/<code>/events")
    def api_room_events(code: str):
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            player_id = player.id
            room_code = room.code
            initial_payload = json.dumps(
                serialize_room_for_player(room, player_id), ensure_ascii=False
            )
            q = store.subscribe(room_code, player_id)

        @stream_with_context
        def event_stream():
            try:
                yield f"event: state\ndata: {initial_payload}\n\n"
                while True:
                    try:
                        payload = q.get(timeout=15)
                        yield f"event: state\ndata: {payload}\n\n"
                    except queue.Empty:
                        yield ": keepalive\n\n"
            finally:
                store.unsubscribe(room_code, player_id, q)

        headers = {
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        }
        return Response(event_stream(), mimetype="text/event-stream", headers=headers)

    @app.post("/api/rooms/<code>/bots")
    def api_add_bot(code: str):
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            add_bot(room, player.id)
            store.broadcast(room)
            return jsonify({"room": serialize_room_for_player(room, player.id)})

    @app.delete("/api/rooms/<code>/players/<target_id>")
    def api_remove_player(code: str, target_id: str):
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            remove_player(room, player.id, target_id)
            store.broadcast(room)
            return jsonify({"room": serialize_room_for_player(room, player.id)})

    @app.patch("/api/rooms/<code>/settings")
    def api_update_settings(code: str):
        data = request.get_json(silent=True) or {}
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            update_room_settings(
                room,
                player.id,
                max_players=int(data["max_players"]) if "max_players" in data else None,
                target_score=int(data["target_score"]) if "target_score" in data else None,
                action_cards_always_unlocked=(
                    bool(data["action_cards_always_unlocked"])
                    if "action_cards_always_unlocked" in data
                    else None
                ),
                bot_difficulty=(
                    str(data["bot_difficulty"]) if "bot_difficulty" in data else None
                ),
            )
            store.broadcast(room)
            return jsonify({"room": serialize_room_for_player(room, player.id)})

    @app.post("/api/rooms/<code>/start")
    def api_start_game(code: str):
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            start_game(room, player.id, host_absent=store.host_absent(room))
            store.broadcast(room)
            store.schedule_bots_if_needed(room)
            return jsonify({"room": serialize_room_for_player(room, player.id)})

    @app.post("/api/rooms/<code>/next-round")
    def api_next_round(code: str):
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            start_next_round(room, player.id)
            store.broadcast(room)
            store.schedule_bots_if_needed(room)
            return jsonify({"room": serialize_room_for_player(room, player.id)})

    @app.post("/api/rooms/<code>/draw")
    def api_draw(code: str):
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            outcome = draw_card(room, player.id)
            store.broadcast(room)
            store.schedule_bots_if_needed(room)
            return jsonify(
                {
                    "outcome": outcome,
                    "room": serialize_room_for_player(room, player.id),
                }
            )

    @app.post("/api/rooms/<code>/fax")
    def api_fax(code: str):
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            pass_fax(room, player.id)
            store.broadcast(room)
            store.schedule_bots_if_needed(room)
            return jsonify({"room": serialize_room_for_player(room, player.id)})

    @app.post("/api/rooms/<code>/done")
    def api_done(code: str):
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            declare_done(room, player.id)
            store.broadcast(room)
            store.schedule_bots_if_needed(room)
            return jsonify({"room": serialize_room_for_player(room, player.id)})

    @app.post("/api/rooms/<code>/action-choice")
    def api_action_choice(code: str):
        data = request.get_json(silent=True) or {}
        keep = str(data.get("keep", ""))
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            outcome = resolve_action_choice(room, player.id, keep)
            store.broadcast(room)
            store.schedule_bots_if_needed(room)
            return jsonify(
                {
                    "outcome": outcome,
                    "room": serialize_room_for_player(room, player.id),
                }
            )

    @app.post("/api/rooms/<code>/action")
    def api_play_action(code: str):
        data = request.get_json(silent=True) or {}
        target_id = str(data.get("target_id", ""))
        card_index = data.get("card_index")
        hand_count = data.get("hand_count")
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            outcome = play_action_card(
                room,
                player.id,
                target_id,
                card_index=card_index,
                expected_hand_count=hand_count,
            )
            store.broadcast(room)
            store.schedule_bots_if_needed(room)
            return jsonify(
                {
                    "outcome": outcome,
                    "room": serialize_room_for_player(room, player.id),
                }
            )

    @app.post("/api/rooms/<code>/final-action")
    def api_final_action(code: str):
        """The end-of-round action phase: use the held card or skip it."""
        data = request.get_json(silent=True) or {}
        target_id = str(data.get("target_id", ""))
        card_index = data.get("card_index")
        hand_count = data.get("hand_count")
        skip = bool(data.get("skip"))
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            if skip:
                outcome = skip_final_action(room, player.id)
            else:
                outcome = play_final_action(
                    room,
                    player.id,
                    target_id,
                    card_index=card_index,
                    expected_hand_count=hand_count,
                )
            store.broadcast(room)
            store.schedule_bots_if_needed(room)
            return jsonify(
                {
                    "outcome": outcome,
                    "room": serialize_room_for_player(room, player.id),
                }
            )

    @app.post("/api/rooms/<code>/react")
    def api_react(code: str):
        """A table reaction. Broadcast only: no game state, no turn, no bots."""
        data = request.get_json(silent=True) or {}
        emoji = str(data.get("emoji", ""))
        with store.lock:
            room = store.get_room(code)
            player = _authenticate(room)
            sent = react(room, player.id, emoji)
            if sent:
                store.broadcast(room)
            return jsonify({"sent": sent})

    return app


if __name__ == "__main__":
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "5050"))
    app = create_app()
    print(f"Talaat (طلعت) Card Game server running on http://{host}:{port}")
    app.run(host=host, port=port, threaded=True, debug=False)

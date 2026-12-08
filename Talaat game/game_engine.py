"""Core game engine for the 2-8 player Arabic card game (Talaat / طلعت).

All game rules, state transitions, secret-view serialization, action cards,
final-lap resolution, scoring/penalties, and bot AI live here with no web
framework dependencies so they can be tested thoroughly in isolation.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple
import random
import secrets
import time


TARGET_WIN_SCORE = 150
TARGET_HAND_SIZE = 7
DONE_MIN_LAPS = 2
MAX_FAX_PER_ROUND = 3
TURN_TIME_SECONDS = 30
MAX_PLAYERS = 8
MIN_PLAYERS = 2
DONE_RISK_BONUS = 10
DECK_NUMBERS = tuple(range(1, 13))
COPIES_PER_NUMBER = 8  # 12 * 8 = 96 number cards
LATE_ROUND_HAND_THRESHOLD = 5
LATE_ROUND_DECK_THRESHOLD = 24

ACTION_THIEF = "thief"
ACTION_SWAP = "swap"
ACTION_SHIELD = "shield"

ACTION_LABELS: Dict[str, str] = {
    ACTION_THIEF: "الحرامي",
    ACTION_SWAP: "التبديل",
    ACTION_SHIELD: "الحماية",
}

ACTION_DESCRIPTIONS: Dict[str, str] = {
    ACTION_THIEF: "يسرق ورقة عشوائية من لاعب آخر ويضمها لورقك دون تطبيق قاعدة التكرار (إلا إذا كان يملك الحماية فينعكس التأثير).",
    ACTION_SWAP: "يبدّل ورق أرقامك بالكامل مع ورق لاعب آخر، ويخترق كرت الحماية.",
    ACTION_SHIELD: "يحمي من سرقة الحرامي ويعكس التأثير ليأخذ المحمي ورقة من المهاجم، ولا يمنع التبديل.",
}

BOT_NAMES = [
    "روبوت صقر",
    "روبوت نجم",
    "روبوت ذيب",
    "روبوت شهاب",
    "روبوت رعد",
    "روبوت برق",
    "روبوت فارس",
]


class GameError(ValueError):
    """Raised when a player attempts an invalid game or lobby operation."""


@dataclass
class Player:
    id: str
    name: str
    token: str
    is_bot: bool = False
    is_host: bool = False
    total_score: int = 0
    hand: List[int] = field(default_factory=list)
    action_card: Optional[str] = None
    action_used_this_round: bool = False
    duplicate_shield: bool = True
    fax_used: int = 0
    turns_taken: int = 0
    busted_count: int = 0
    connected: bool = True

    def has_duplicate(self) -> bool:
        return len(self.hand) != len(set(self.hand))

    def hand_sum(self) -> int:
        return sum(self.hand)

    def distinct_count(self) -> int:
        return len(set(self.hand))

    def fax_remaining(self) -> int:
        return max(0, MAX_FAX_PER_ROUND - self.fax_used)

    def can_declare_done(self, laps_completed: int = 0) -> bool:
        if self.has_duplicate() or len(self.hand) < 1:
            return False
        return len(self.hand) >= TARGET_HAND_SIZE or laps_completed >= DONE_MIN_LAPS


@dataclass
class LogEntry:
    id: int
    timestamp: float
    kind: str  # info | draw | fax | bust | done | action | score | win
    message: str


@dataclass
class Room:
    code: str
    host_id: str
    max_players: int = MAX_PLAYERS
    target_score: int = TARGET_WIN_SCORE
    action_cards_always_unlocked: bool = False
    phase: str = "lobby"  # lobby | playing | round_over | game_over
    round_number: int = 0
    players: List[Player] = field(default_factory=list)
    deck: List[int] = field(default_factory=list)
    discard_pile: List[int] = field(default_factory=list)
    current_turn_index: int = 0
    turn_started_at: float = 0.0
    turn_deadline: float = 0.0
    done_caller_id: Optional[str] = None
    final_lap_queue: List[str] = field(default_factory=list)
    awaiting_post_draw_done_choice: bool = False
    round_summary: Optional[Dict[str, Any]] = None
    winner_ids: List[str] = field(default_factory=list)
    logs: List[LogEntry] = field(default_factory=list)
    next_log_id: int = 1
    last_event: Optional[Dict[str, Any]] = None
    next_event_id: int = 1
    version: int = 1
    created_at: float = field(default_factory=time.time)
    rng_seed: Optional[int] = None

    def get_player(self, player_id: str) -> Optional[Player]:
        for player in self.players:
            if player.id == player_id:
                return player
        return None

    def get_player_by_token(self, token: str) -> Optional[Player]:
        for player in self.players:
            if player.token == token:
                return player
        return None

    def current_player(self) -> Optional[Player]:
        if not self.players or self.phase != "playing":
            return None
        if 0 <= self.current_turn_index < len(self.players):
            return self.players[self.current_turn_index]
        return None

    def add_log(self, kind: str, message: str) -> None:
        self.logs.append(
            LogEntry(
                id=self.next_log_id,
                timestamp=time.time(),
                kind=kind,
                message=message,
            )
        )
        self.next_log_id += 1
        if len(self.logs) > 120:
            self.logs = self.logs[-120:]

    def set_event(self, event_type: str, **payload: Any) -> None:
        self.last_event = {"id": self.next_event_id, "type": event_type, **payload}
        self.next_event_id += 1

    def laps_completed(self) -> int:
        if not self.players:
            return 0
        return min(p.turns_taken for p in self.players)


def generate_room_code(existing_codes: set[str]) -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    for _ in range(100):
        code = "".join(secrets.choice(alphabet) for _ in range(5))
        if code not in existing_codes:
            return code
    return secrets.token_hex(3).upper()


def create_number_deck(rng: Optional[random.Random] = None) -> List[int]:
    deck: List[int] = []
    for num in DECK_NUMBERS:
        deck.extend([num] * COPIES_PER_NUMBER)
    (rng or random).shuffle(deck)
    return deck


def create_action_deck(num_players: int, rng: Optional[random.Random] = None) -> List[str]:
    # Balanced pool of the 3 action card types so every player gets 1 secret 8th card.
    copies_each = max(2, (num_players + 2) // 2)
    pool = (
        [ACTION_THIEF] * copies_each
        + [ACTION_SWAP] * copies_each
        + [ACTION_SHIELD] * copies_each
    )
    (rng or random).shuffle(pool)
    return pool[:num_players]


def create_room(
    host_name: str,
    max_players: int = MAX_PLAYERS,
    target_score: int = TARGET_WIN_SCORE,
    action_cards_always_unlocked: bool = False,
    existing_codes: Optional[set[str]] = None,
) -> Tuple[Room, Player]:
    clean_name = host_name.strip()
    if not clean_name:
        raise GameError("يرجى إدخال اسم اللاعب.")
    if len(clean_name) > 24:
        clean_name = clean_name[:24]

    if not (MIN_PLAYERS <= max_players <= MAX_PLAYERS):
        raise GameError(f"عدد اللاعبين يجب أن يكون بين {MIN_PLAYERS} و {MAX_PLAYERS}.")
    if target_score < 30 or target_score > 500:
        raise GameError("نقاط الفوز يجب أن تكون بين 30 و 500.")

    code = generate_room_code(existing_codes or set())
    host_id = secrets.token_hex(6)
    host_token = secrets.token_hex(16)
    host = Player(id=host_id, name=clean_name, token=host_token, is_host=True)
    room = Room(
        code=code,
        host_id=host_id,
        max_players=max_players,
        target_score=target_score,
        action_cards_always_unlocked=action_cards_always_unlocked,
        players=[host],
    )
    room.add_log("info", f"أنشأ {host.name} الغرفة بكود {code}.")
    return room, host


def join_room(room: Room, player_name: str) -> Player:
    if room.phase != "lobby":
        raise GameError("اللعبة بدأت بالفعل في هذه الغرفة.")
    if len(room.players) >= room.max_players:
        raise GameError("الغرفة ممتلئة.")

    clean_name = player_name.strip()
    if not clean_name:
        raise GameError("يرجى إدخال اسم اللاعب.")
    if len(clean_name) > 24:
        clean_name = clean_name[:24]

    if any(p.name.lower() == clean_name.lower() for p in room.players):
        raise GameError("يوجد لاعب آخر بنفس الاسم في الغرفة.")

    player = Player(
        id=secrets.token_hex(6),
        name=clean_name,
        token=secrets.token_hex(16),
    )
    room.players.append(player)
    room.version += 1
    room.add_log("info", f"انضم {player.name} إلى الغرفة.")
    return player


def add_bot(room: Room, requester_id: str) -> Player:
    if requester_id != room.host_id:
        raise GameError("فقط منشئ الغرفة يمكنه إضافة روبوتات.")
    if room.phase != "lobby":
        raise GameError("لا يمكن إضافة روبوتات بعد بدء اللعبة.")
    if len(room.players) >= room.max_players:
        raise GameError("الغرفة وصلت للحد الأقصى من اللاعبين.")

    existing_names = {p.name for p in room.players}
    bot_name = next((n for n in BOT_NAMES if n not in existing_names), None)
    if bot_name is None:
        bot_name = f"روبوت {len(room.players) + 1}"

    bot = Player(
        id=f"bot_{secrets.token_hex(4)}",
        name=bot_name,
        token=secrets.token_hex(16),
        is_bot=True,
    )
    room.players.append(bot)
    room.version += 1
    room.add_log("info", f"تمت إضافة {bot.name} للتجربة.")
    return bot


def remove_player(room: Room, requester_id: str, target_id: str) -> None:
    if room.phase != "lobby":
        raise GameError("لا يمكن طرد أو إزالة لاعب أثناء اللعب.")
    if requester_id != room.host_id and requester_id != target_id:
        raise GameError("ليس لديك صلاحية إزالة هذا اللاعب.")
    if target_id == room.host_id:
        raise GameError("لا يمكن إزالة منشئ الغرفة.")

    target = room.get_player(target_id)
    if not target:
        raise GameError("اللاعب غير موجود.")

    room.players = [p for p in room.players if p.id != target_id]
    room.version += 1
    room.add_log("info", f"غادر {target.name} الغرفة.")


def update_room_settings(
    room: Room,
    requester_id: str,
    max_players: Optional[int] = None,
    target_score: Optional[int] = None,
    action_cards_always_unlocked: Optional[bool] = None,
) -> None:
    if requester_id != room.host_id:
        raise GameError("فقط منشئ الغرفة يمكنه تعديل الإعدادات.")
    if room.phase != "lobby":
        raise GameError("لا يمكن تعديل الإعدادات بعد بدء اللعبة.")

    if max_players is not None:
        if not (MIN_PLAYERS <= max_players <= MAX_PLAYERS):
            raise GameError(f"عدد اللاعبين يجب أن يكون بين {MIN_PLAYERS} و {MAX_PLAYERS}.")
        if max_players < len(room.players):
            raise GameError("العدد الأقصى أقل من عدد اللاعبين الحاليين في الغرفة.")
        room.max_players = max_players

    if target_score is not None:
        if target_score < 30 or target_score > 500:
            raise GameError("نقاط الفوز يجب أن تكون بين 30 و 500.")
        room.target_score = target_score

    if action_cards_always_unlocked is not None:
        room.action_cards_always_unlocked = action_cards_always_unlocked

    room.version += 1


def start_game(room: Room, requester_id: str, rng: Optional[random.Random] = None) -> None:
    if requester_id != room.host_id:
        raise GameError("فقط منشئ الغرفة يمكنه بدء اللعبة.")
    if room.phase not in ("lobby", "game_over"):
        raise GameError("اللعبة قيد التشغيل بالفعل.")
    if len(room.players) < MIN_PLAYERS:
        raise GameError(f"تحتاج الغرفة إلى {MIN_PLAYERS} لاعبين على الأقل للبدء.")

    for player in room.players:
        player.total_score = 0
        player.busted_count = 0

    room.round_number = 0
    room.winner_ids = []
    room.round_summary = None
    start_new_round(room, rng=rng)


def start_next_round(room: Room, requester_id: str, rng: Optional[random.Random] = None) -> None:
    if requester_id != room.host_id:
        raise GameError("فقط منشئ الغرفة يمكنه بدء الجولة التالية.")
    if room.phase != "round_over":
        raise GameError("الجولة الحالية لم تنتهِ بعد.")
    start_new_round(room, rng=rng)


def start_new_round(room: Room, rng: Optional[random.Random] = None) -> None:
    rand = rng or (random.Random(room.rng_seed) if room.rng_seed is not None else random)
    room.round_number += 1
    room.phase = "playing"
    room.deck = create_number_deck(rand)
    room.discard_pile = []
    room.done_caller_id = None
    room.final_lap_queue = []
    room.awaiting_post_draw_done_choice = False
    room.round_summary = None
    room.last_event = None

    action_cards = create_action_deck(len(room.players), rand)
    for idx, player in enumerate(room.players):
        player.hand = []
        player.action_card = action_cards[idx]
        player.action_used_this_round = False
        player.duplicate_shield = True
        player.fax_used = 0
        player.turns_taken = 0

    # Rotate starting player each round for fairness.
    room.current_turn_index = (room.round_number - 1) % len(room.players)
    _reset_turn_timer(room)
    room.version += 1
    starter = room.current_player()
    room.add_log(
        "info",
        f"بدأت الجولة {room.round_number}! الديك يحتوي على {len(room.deck)} كرت رقمي + كرت أكشن سري لكل لاعب. الدور الأول لـ {starter.name if starter else ''}.",
    )


def are_action_cards_unlocked(room: Room) -> bool:
    if room.phase != "playing":
        return False
    if room.action_cards_always_unlocked:
        return True
    if room.done_caller_id is not None:
        return True
    if len(room.deck) <= LATE_ROUND_DECK_THRESHOLD:
        return True
    return any(len(p.hand) >= LATE_ROUND_HAND_THRESHOLD for p in room.players)


def _require_players_turn(room: Room, player_id: str) -> Player:
    if room.phase != "playing":
        raise GameError("الجولة ليست نشطة حالياً.")
    current = room.current_player()
    if current is None or current.id != player_id:
        raise GameError("ليس دورك الآن.")
    return current


def _reset_turn_timer(room: Room) -> None:
    now = time.time()
    room.turn_started_at = now
    room.turn_deadline = now + TURN_TIME_SECONDS


def _advance_turn(room: Room) -> None:
    room.awaiting_post_draw_done_choice = False

    if room.done_caller_id is not None:
        # Pop current player if they are at the front of the final lap queue.
        current = room.current_player()
        if current and room.final_lap_queue and room.final_lap_queue[0] == current.id:
            room.final_lap_queue.pop(0)

        if not room.final_lap_queue:
            _finish_round(room, reason="final_lap_complete")
            return

        next_id = room.final_lap_queue[0]
        for idx, p in enumerate(room.players):
            if p.id == next_id:
                room.current_turn_index = idx
                break
        _reset_turn_timer(room)
        room.version += 1
        return

    room.current_turn_index = (room.current_turn_index + 1) % len(room.players)
    _reset_turn_timer(room)
    room.version += 1


def handle_turn_timeout(room: Room) -> bool:
    """Resolve an expired 30-second turn automatically. Returns True if state changed."""
    if room.phase != "playing":
        return False
    player = room.current_player()
    if player is None:
        return False

    if room.awaiting_post_draw_done_choice:
        player.turns_taken += 1
        room.add_log("fax", f"⏱️ انتهى وقت {player.name}! تم إنهاء الدور دون إعلان Done.")
        _advance_turn(room)
        return True

    if player.fax_remaining() > 0 or (room.done_caller_id is not None and not room.deck):
        if player.fax_remaining() > 0 and not (room.done_caller_id is not None and not room.deck):
            player.fax_used += 1
        player.turns_taken += 1
        room.add_log(
            "fax",
            f"⏱️ انتهى وقت {player.name} ({TURN_TIME_SECONDS} ث)! تم تمرير الدور تلقائياً (فاكس).",
        )
        room.set_event("fax", actor_id=player.id)
        _advance_turn(room)
        return True

    if room.deck:
        room.add_log(
            "info",
            f"⏱️ انتهى وقت {player.name} ولا يملك فاكس — تم السحب تلقائياً.",
        )
        draw_card(room, player.id)
        return True

    return False


def draw_card(room: Room, player_id: str) -> Dict[str, Any]:
    player = _require_players_turn(room, player_id)
    if room.awaiting_post_draw_done_choice:
        raise GameError("اختر إعلان Done أو إنهاء الدور أولاً.")
    if not room.deck:
        raise GameError("انتهى ورق الديك.")

    card = room.deck.pop()

    # Rule 4 + Duplicate Shield: Check duplicate on drawn card against current hand.
    if card in player.hand:
        if player.duplicate_shield:
            player.duplicate_shield = False
            player.turns_taken += 1
            room.discard_pile.append(card)
            room.add_log(
                "action",
                f"🛡️ سحب {player.name} الرقم {card} مكرراً، لكن «حماية التكرار» أنقذته! احتفظ بأوراقه وخرجت الورقة المكررة فقط.",
            )
            room.set_event("shield_save", actor_id=player.id, card=card)
            if not room.deck and room.done_caller_id is None:
                _finish_round(room, reason="deck_empty")
                return {
                    "drawn": card,
                    "busted": False,
                    "shield_saved": True,
                    "round_ended": True,
                }
            _advance_turn(room)
            return {
                "drawn": card,
                "busted": False,
                "shield_saved": True,
                "round_ended": room.phase != "playing",
            }

        discarded = list(player.hand) + [card]
        room.discard_pile.extend(discarded)
        player.hand = []
        player.turns_taken += 1
        player.busted_count += 1
        discarded_str = "، ".join(str(c) for c in sorted(discarded))
        room.add_log(
            "bust",
            f"سحب {player.name} الرقم {card} فتكرر مع ورقه! رمى كل أوراقه ({discarded_str}) في كومة الرمي وعاد للصفر.",
        )
        room.set_event("bust", actor_id=player.id, cards=discarded)
        # Check if deck ran out before Done was declared.
        if not room.deck and room.done_caller_id is None:
            _finish_round(room, reason="deck_empty")
            return {"drawn": card, "busted": True, "round_ended": True}

        _advance_turn(room)
        return {"drawn": card, "busted": True, "round_ended": room.phase != "playing"}

    player.hand.append(card)
    room.add_log(
        "draw",
        f"سحب {player.name} ورقة من الديك (أصبح معه {len(player.hand)} ورقات).",
    )
    room.set_event("draw", actor_id=player.id)

    if not room.deck and room.done_caller_id is None:
        player.turns_taken += 1
        _finish_round(room, reason="deck_empty")
        return {"drawn": card, "busted": False, "round_ended": True}

    # If player just reached 7+ distinct cards and Done hasn't been called yet,
    # let them immediately choose whether to declare Done right now or end turn.
    if room.done_caller_id is None and len(player.hand) >= TARGET_HAND_SIZE and not player.has_duplicate():
        room.awaiting_post_draw_done_choice = True
        _reset_turn_timer(room)
        room.version += 1
        return {
            "drawn": card,
            "busted": False,
            "awaiting_done_choice": True,
            "round_ended": False,
        }

    player.turns_taken += 1
    _advance_turn(room)
    return {"drawn": card, "busted": False, "round_ended": room.phase != "playing"}


def pass_fax(room: Room, player_id: str) -> None:
    player = _require_players_turn(room, player_id)
    if room.awaiting_post_draw_done_choice:
        # Player chose not to call Done right after drawing their 7th card.
        player.turns_taken += 1
        room.add_log("fax", f"أنهى {player.name} دوره دون إعلان Done.")
        _advance_turn(room)
        return

    if room.done_caller_id is not None and not room.deck:
        # Deck is empty during final lap; allow ending turn even if fax limit reached.
        player.turns_taken += 1
        room.add_log("fax", f"مرّر {player.name} دوره في اللفة الأخيرة (الديك فارغ).")
        _advance_turn(room)
        return

    if player.fax_used >= MAX_FAX_PER_ROUND:
        raise GameError(
            f"لقد استنفدت جميع محاولات الفاكس المسموح بها ({MAX_FAX_PER_ROUND} مرات في الجولة)."
        )

    player.fax_used += 1
    player.turns_taken += 1
    remaining = player.fax_remaining()
    room.add_log(
        "fax",
        f"اختار {player.name} (فاكس) ومرّر الدور دون سحب (متبقي له {remaining} فاكس).",
    )
    room.set_event("fax", actor_id=player.id)
    _advance_turn(room)


def declare_done(room: Room, player_id: str) -> None:
    player = _require_players_turn(room, player_id)
    if room.done_caller_id is not None:
        raise GameError("تم إعلان Done بالفعل في هذه الجولة.")
    if not player.can_declare_done(room.laps_completed()):
        raise GameError(
            f"لا يمكنك إعلان Done إلا عند جمع {TARGET_HAND_SIZE} ورقات مختلفة، أو بعد مرور {DONE_MIN_LAPS} لفة على الأقل بوجود ورقة واحدة بدون تكرار."
        )

    room.done_caller_id = player.id
    room.awaiting_post_draw_done_choice = False

    # Build final lap queue: all other players in clockwise turn order after caller.
    caller_idx = room.players.index(player)
    queue: List[str] = []
    for offset in range(1, len(room.players)):
        other = room.players[(caller_idx + offset) % len(room.players)]
        queue.append(other.id)

    room.final_lap_queue = queue
    room.add_log(
        "done",
        f"أعلن {player.name} «Done»! تبدأ الآن اللفة الأخيرة لباقي اللاعبين ({len(queue)} لاعب).",
    )
    room.set_event("done", actor_id=player.id)

    if not room.final_lap_queue:
        _finish_round(room, reason="final_lap_complete")
        return

    next_id = room.final_lap_queue[0]
    for idx, p in enumerate(room.players):
        if p.id == next_id:
            room.current_turn_index = idx
            break
    _reset_turn_timer(room)
    room.version += 1


def play_action_card(
    room: Room,
    player_id: str,
    target_id: str,
    rng: Optional[random.Random] = None,
) -> Dict[str, Any]:
    player = _require_players_turn(room, player_id)
    if room.awaiting_post_draw_done_choice:
        raise GameError("لا يمكنك استخدام كرت أكشن بعد السحب؛ اختر Done أو إنهاء الدور.")
    if not player.action_card:
        raise GameError("لا تملك كرت أكشن متاحاً في هذه الجولة.")
    if player.action_card == ACTION_SHIELD:
        raise GameError("كرت الحماية يعمل تلقائياً عند تعرضك للسرقة ولا يُلعب يدوياً.")
    if not are_action_cards_unlocked(room):
        raise GameError("كروت الأكشن تُستخدم في أواخر الجولة أو لحظات الحسم فقط.")

    target = room.get_player(target_id)
    if not target or target.id == player.id:
        raise GameError("يرجى اختيار لاعب آخر مستهدف.")

    rand = rng or (random.Random(room.rng_seed) if room.rng_seed is not None else random)
    card_type = player.action_card

    if card_type == ACTION_THIEF:
        if not target.hand:
            raise GameError("اللاعب المستهدف لا يملك أي ورق أرقام لسرقته.")

        player.action_card = None
        player.action_used_this_round = True

        # Check Shield defense & reflection!
        if target.action_card == ACTION_SHIELD:
            target.action_card = None
            target.action_used_this_round = True
            if player.hand:
                stolen_idx = rand.randrange(len(player.hand))
                stolen_card = player.hand.pop(stolen_idx)
                target.hand.append(stolen_card)
                room.add_log(
                    "action",
                    f"حاول {player.name} استخدام «الحرامي» ضد {target.name}، لكن «الحماية» انعكست وأخذ {target.name} ورقة من {player.name}!",
                )
                room.set_event("thief_reflected", actor_id=player.id, target_id=target.id, stole_card=True)
                room.version += 1
                return {
                    "action": ACTION_THIEF,
                    "reflected": True,
                    "stolen_card_for_actor": None,
                    "reflected_card_for_target": stolen_card,
                }
            else:
                room.add_log(
                    "action",
                    f"حاول {player.name} استخدام «الحرامي» ضد {target.name}، لكن «الحماية» صدّت السرقة (لم يكن مع {player.name} ورق ليُؤخذ).",
                )
                room.set_event("thief_reflected", actor_id=player.id, target_id=target.id, stole_card=False)
                room.version += 1
                return {
                    "action": ACTION_THIEF,
                    "reflected": True,
                    "stolen_card_for_actor": None,
                    "reflected_card_for_target": None,
                }

        stolen_idx = rand.randrange(len(target.hand))
        stolen_card = target.hand.pop(stolen_idx)
        # Rule 6: No duplicate rule applied when stealing!
        player.hand.append(stolen_card)
        room.add_log(
            "action",
            f"استخدم {player.name} «الحرامي» وسرق ورقة من {target.name} (معه الآن {len(player.hand)} ورقات).",
        )
        room.set_event("thief", actor_id=player.id, target_id=target.id)
        room.version += 1
        return {
            "action": ACTION_THIEF,
            "reflected": False,
            "stolen_card_for_actor": stolen_card,
        }

    if card_type == ACTION_SWAP:
        player.action_card = None
        player.action_used_this_round = True

        # Rule 6: Swap pierces Shield and swaps entire number-card hands.
        pierced = target.action_card == ACTION_SHIELD
        player.hand, target.hand = target.hand, player.hand
        note = " (واخترق كرت الحماية!)" if pierced else ""
        room.add_log(
            "action",
            f"استخدم {player.name} «التبديل» وبدّل ورقه بالكامل مع {target.name}{note}.",
        )
        room.set_event("swap", actor_id=player.id, target_id=target.id, pierced_shield=pierced)
        room.version += 1
        return {
            "action": ACTION_SWAP,
            "pierced_shield": pierced,
        }

    raise GameError("نوع كرت الأكشن غير معروف.")


def _finish_round(room: Room, reason: str) -> None:
    """Resolve hands, duplicates, ties, Done bonus/penalties, and 150-pt win check."""
    player_results: List[Dict[str, Any]] = []
    valid_players: List[Player] = []

    for p in room.players:
        dup = p.has_duplicate()
        s = p.hand_sum()
        if not dup and len(p.hand) > 0:
            valid_players.append(p)
        player_results.append(
            {
                "player_id": p.id,
                "name": p.name,
                "hand": sorted(p.hand),
                "hand_sum": s,
                "has_duplicate": dup,
                "valid": (not dup and len(p.hand) > 0),
                "delta": 0,
                "penalty": 0,
                "bonus": 0,
                "previous_total": p.total_score,
                "new_total": p.total_score,
                "is_done_caller": (p.id == room.done_caller_id),
                "is_round_winner": False,
            }
        )

    result_by_id = {r["player_id"]: r for r in player_results}
    max_valid_sum = max((p.hand_sum() for p in valid_players), default=0)
    top_players = [p for p in valid_players if p.hand_sum() == max_valid_sum]
    top_ids = {p.id for p in top_players}

    done_outcome = "none"  # none | correct_solo | correct_tie | wrong

    if room.done_caller_id is not None:
        caller = room.get_player(room.done_caller_id)
        caller_res = result_by_id[room.done_caller_id]
        caller_valid = caller is not None and not caller.has_duplicate() and len(caller.hand) > 0

        if caller_valid and caller.id in top_ids:
            if len(top_players) == 1:
                # Sole highest valid sum -> round sum + 10 bonus.
                done_outcome = "correct_solo"
                gained = max_valid_sum + DONE_RISK_BONUS
                caller.total_score += gained
                caller_res["delta"] = gained
                caller_res["bonus"] = DONE_RISK_BONUS
                caller_res["new_total"] = caller.total_score
                caller_res["is_round_winner"] = True
                room.add_log(
                    "score",
                    f"نجح إعلان Done من {caller.name}! حصل على {max_valid_sum} + {DONE_RISK_BONUS} بونص = {gained} نقطة.",
                )
            else:
                # Tied for highest valid sum with Done caller among tied players:
                # Each tied player gets half round points; Done caller gets full +10 bonus too.
                done_outcome = "correct_tie"
                half_points = max_valid_sum // 2
                names = []
                for tp in top_players:
                    tp_res = result_by_id[tp.id]
                    if tp.id == caller.id:
                        gained = half_points + DONE_RISK_BONUS
                        tp_res["bonus"] = DONE_RISK_BONUS
                    else:
                        gained = half_points
                    tp.total_score += gained
                    tp_res["delta"] = gained
                    tp_res["new_total"] = tp.total_score
                    tp_res["is_round_winner"] = True
                    names.append(tp.name)
                room.add_log(
                    "score",
                    f"تعادل على أعلى مجموع صحيح ({max_valid_sum}) بين: {' و '.join(names)}. حصل كل متعادل على نصف النقاط ({half_points}) وحصل {caller.name} على +{DONE_RISK_BONUS} بونص مخاطرة كاملة.",
                )
        else:
            # Wrong Done! Caller loses half their total score (min 0) and gets 0 round points.
            done_outcome = "wrong"
            if caller is not None:
                penalty = caller.total_score // 2
                caller.total_score = max(0, caller.total_score - penalty)
                caller_res["penalty"] = penalty
                caller_res["delta"] = -penalty
                caller_res["new_total"] = caller.total_score

            if len(top_players) == 1:
                winner = top_players[0]
                w_res = result_by_id[winner.id]
                winner.total_score += max_valid_sum
                w_res["delta"] = max_valid_sum
                w_res["new_total"] = winner.total_score
                w_res["is_round_winner"] = True
                room.add_log(
                    "score",
                    f"إعلان Done من {caller.name if caller else ''} كان خاطئاً! خُصم منه {caller_res['penalty']} نقطة، وفاز {winner.name} بنقاط الجولة ({max_valid_sum}) بدون بونص.",
                )
            elif len(top_players) > 1:
                half_points = max_valid_sum // 2
                names = []
                for tp in top_players:
                    tp_res = result_by_id[tp.id]
                    tp.total_score += half_points
                    tp_res["delta"] = half_points
                    tp_res["new_total"] = tp.total_score
                    tp_res["is_round_winner"] = True
                    names.append(tp.name)
                room.add_log(
                    "score",
                    f"إعلان Done من {caller.name if caller else ''} كان خاطئاً! خُصم منه {caller_res['penalty']} نقطة، واقتسم المتعادلون ({' و '.join(names)}) نصف نقاط الجولة ({half_points} لكل منهم) بدون بونص.",
                )
            else:
                room.add_log(
                    "score",
                    f"إعلان Done من {caller.name if caller else ''} كان خاطئاً! خُصم منه {caller_res['penalty']} نقطة، ولم يحقق أحد مجموعاً صحيحاً.",
                )
    else:
        # Deck ran out without Done being declared.
        if len(top_players) == 1:
            winner = top_players[0]
            w_res = result_by_id[winner.id]
            winner.total_score += max_valid_sum
            w_res["delta"] = max_valid_sum
            w_res["new_total"] = winner.total_score
            w_res["is_round_winner"] = True
            room.add_log(
                "score",
                f"انتهى الديك! فاز {winner.name} بأعلى مجموع صحيح ({max_valid_sum} نقطة).",
            )
        elif len(top_players) > 1:
            half_points = max_valid_sum // 2
            names = []
            for tp in top_players:
                tp_res = result_by_id[tp.id]
                tp.total_score += half_points
                tp_res["delta"] = half_points
                tp_res["new_total"] = tp.total_score
                tp_res["is_round_winner"] = True
                names.append(tp.name)
            room.add_log(
                "score",
                f"انتهى الديك! تعادل {' و '.join(names)} على أعلى مجموع صحيح ({max_valid_sum}) وحصل كل منهما على {half_points} نقطة.",
            )
        else:
            room.add_log("score", "انتهى الديك دون وجود أوراق صحيحة لدى أي لاعب.")

    # Check overall win condition (>= target_score).
    qualifiers = [p for p in room.players if p.total_score >= room.target_score]
    if qualifiers:
        top_total = max(p.total_score for p in qualifiers)
        winners = [p for p in qualifiers if p.total_score == top_total]
        room.winner_ids = [w.id for w in winners]
        room.phase = "game_over"
        winner_names = " و ".join(w.name for w in winners)
        room.add_log(
            "win",
            f"انتهت اللعبة! الفائز بالوصول إلى {room.target_score}+ نقطة: {winner_names} برصيد {top_total} نقطة!",
        )
    else:
        room.phase = "round_over"

    room.round_summary = {
        "round_number": room.round_number,
        "reason": reason,
        "done_caller_id": room.done_caller_id,
        "done_outcome": done_outcome,
        "max_valid_sum": max_valid_sum,
        "results": player_results,
    }
    room.version += 1


def serialize_room_for_player(room: Room, viewer_id: Optional[str]) -> Dict[str, Any]:
    """Serialize room state safely: secret hands & action cards are only visible to their owner
    during active play, and revealed to everyone during round_over / game_over."""
    reveal_all = room.phase in ("round_over", "game_over")
    current = room.current_player()
    unlocked = are_action_cards_unlocked(room)

    # Count discarded cards per number 1..12 for easy tracking.
    discard_counts = {str(n): 0 for n in DECK_NUMBERS}
    for card in room.discard_pile:
        discard_counts[str(card)] = discard_counts.get(str(card), 0) + 1

    players_payload: List[Dict[str, Any]] = []
    for idx, p in enumerate(room.players):
        is_viewer = viewer_id == p.id
        show_cards = is_viewer or reveal_all
        p_dict: Dict[str, Any] = {
            "id": p.id,
            "name": p.name,
            "is_bot": p.is_bot,
            "is_host": p.is_host,
            "total_score": p.total_score,
            "hand_count": len(p.hand),
            "has_action_card": p.action_card is not None,
            "action_used_this_round": p.action_used_this_round,
            "is_current_turn": (room.phase == "playing" and current is not None and current.id == p.id),
            "is_done_caller": (room.done_caller_id == p.id),
            "in_final_lap_queue": (p.id in room.final_lap_queue),
            "seat_index": idx,
            "busted_count": p.busted_count,
            "duplicate_shield": p.duplicate_shield,
            "fax_used": p.fax_used,
            "fax_remaining": p.fax_remaining(),
            "turns_taken": p.turns_taken,
        }
        if show_cards:
            p_dict["hand"] = list(p.hand)
            p_dict["hand_sum"] = p.hand_sum()
            p_dict["has_duplicate"] = p.has_duplicate()
            p_dict["action_card"] = p.action_card
            p_dict["action_card_label"] = ACTION_LABELS.get(p.action_card, "") if p.action_card else None
            p_dict["action_card_description"] = (
                ACTION_DESCRIPTIONS.get(p.action_card, "") if p.action_card else None
            )
            p_dict["can_declare_done"] = p.can_declare_done(room.laps_completed())
        players_payload.append(p_dict)

    viewer = room.get_player(viewer_id) if viewer_id else None
    is_viewer_turn = bool(
        viewer and current and current.id == viewer.id and room.phase == "playing"
    )

    return {
        "code": room.code,
        "host_id": room.host_id,
        "viewer_id": viewer_id,
        "max_players": room.max_players,
        "target_score": room.target_score,
        "action_cards_always_unlocked": room.action_cards_always_unlocked,
        "phase": room.phase,
        "round_number": room.round_number,
        "deck_count": len(room.deck),
        "discard_pile": list(room.discard_pile),
        "discard_counts": discard_counts,
        "current_turn_player_id": current.id if current else None,
        "is_viewer_turn": is_viewer_turn,
        "awaiting_post_draw_done_choice": room.awaiting_post_draw_done_choice,
        "done_caller_id": room.done_caller_id,
        "final_lap_remaining": len(room.final_lap_queue),
        "action_cards_unlocked": unlocked,
        "laps_completed": room.laps_completed(),
        "done_min_laps": DONE_MIN_LAPS,
        "max_fax_per_round": MAX_FAX_PER_ROUND,
        "turn_seconds_limit": TURN_TIME_SECONDS,
        "turn_seconds_remaining": (
            max(0.0, round(room.turn_deadline - time.time(), 2))
            if room.phase == "playing" and room.turn_deadline > 0
            else 0.0
        ),
        "players": players_payload,
        "round_summary": room.round_summary,
        "winner_ids": list(room.winner_ids),
        "logs": [
            {
                "id": entry.id,
                "timestamp": entry.timestamp,
                "kind": entry.kind,
                "message": entry.message,
            }
            for entry in room.logs[-50:]
        ],
        "last_event": room.last_event,
        "version": room.version,
    }


def _estimate_bust_probability(room: Room, player: Player) -> float:
    """Estimate probability of drawing a duplicate based on public discard + own hand."""
    if not room.deck or not player.hand:
        return 0.0
    if player.has_duplicate():
        # Already has a duplicate from steal/reflection; any existing number busts.
        pass
    seen_counts = {n: 0 for n in DECK_NUMBERS}
    for c in room.discard_pile:
        seen_counts[c] = seen_counts.get(c, 0) + 1
    for c in player.hand:
        seen_counts[c] = seen_counts.get(c, 0) + 1

    # Estimate unknown cards remaining outside player's hand + discard.
    total_unknown = max(1, 96 - len(room.discard_pile) - len(player.hand))
    danger_cards = 0
    for num in set(player.hand):
        remaining_copies = max(0, COPIES_PER_NUMBER - seen_counts.get(num, 0))
        danger_cards += remaining_copies
    return min(1.0, danger_cards / total_unknown)


def execute_bot_step(room: Room, rng: Optional[random.Random] = None) -> bool:
    """Execute one action for the current player if they are a bot. Returns True if acted."""
    if room.phase != "playing":
        return False
    bot = room.current_player()
    if bot is None or not bot.is_bot:
        return False

    rand = rng or random

    # 1. If bot just drew its 7th+ distinct card and must choose Done or Pass:
    if room.awaiting_post_draw_done_choice:
        max_other_cards = max((len(p.hand) for p in room.players if p.id != bot.id), default=0)
        if bot.hand_sum() >= 34 or max_other_cards >= 5 or len(bot.hand) >= 8:
            declare_done(room, bot.id)
        else:
            pass_fax(room, bot.id)
        return True

    # 2. If bot already starts its turn eligible to declare Done:
    laps = room.laps_completed()
    if room.done_caller_id is None and bot.can_declare_done(laps):
        max_other_cards = max((len(p.hand) for p in room.players if p.id != bot.id), default=0)
        if len(bot.hand) >= TARGET_HAND_SIZE and (bot.hand_sum() >= 36 or max_other_cards >= 5 or len(bot.hand) >= 8):
            declare_done(room, bot.id)
            return True
        if laps >= DONE_MIN_LAPS and bot.hand_sum() >= 38 and len(bot.hand) >= max_other_cards:
            declare_done(room, bot.id)
            return True

    # 3. Consider playing an Action Card if unlocked.
    if are_action_cards_unlocked(room) and bot.action_card in (ACTION_THIEF, ACTION_SWAP):
        others = [p for p in room.players if p.id != bot.id]
        if bot.action_card == ACTION_SWAP and others:
            # Swap if bot has a weak/duplicated hand and someone has more cards (or called Done).
            richest = max(others, key=lambda p: (len(p.hand), 1 if p.id == room.done_caller_id else 0))
            should_swap = (
                bot.has_duplicate()
                or (len(richest.hand) >= len(bot.hand) + 2)
                or (room.done_caller_id is not None and len(richest.hand) > len(bot.hand))
                or (len(bot.hand) <= 3 and len(richest.hand) >= 5)
            )
            if should_swap:
                play_action_card(room, bot.id, richest.id, rng=rand)
                # After swap, if bot now has >= 7 distinct cards and Done not called, declare Done!
                if room.done_caller_id is None and len(bot.hand) >= TARGET_HAND_SIZE and not bot.has_duplicate() and bot.hand_sum() >= 32:
                    declare_done(room, bot.id)
                    return True
                # Otherwise pass safely if fax available, or stay on turn to draw.
                if (len(bot.hand) >= 5 or room.done_caller_id is not None) and bot.fax_remaining() > 0:
                    pass_fax(room, bot.id)
                    return True

        elif bot.action_card == ACTION_THIEF:
            targets_with_cards = [p for p in others if len(p.hand) > 0]
            if targets_with_cards:
                target = max(
                    targets_with_cards,
                    key=lambda p: (1 if p.id == room.done_caller_id else 0, len(p.hand)),
                )
                if room.done_caller_id is not None or len(target.hand) >= 5 or len(bot.hand) <= 5:
                    play_action_card(room, bot.id, target.id, rng=rand)
                    if room.done_caller_id is None and len(bot.hand) >= TARGET_HAND_SIZE and not bot.has_duplicate() and bot.hand_sum() >= 32:
                        declare_done(room, bot.id)
                        return True
                    if room.done_caller_id is not None and len(bot.hand) >= 6 and bot.fax_remaining() > 0:
                        pass_fax(room, bot.id)
                        return True

    # 4. Decide between Draw and Fax (respecting 3x Fax limit per round).
    if not room.deck:
        pass_fax(room, bot.id)
        return True

    if bot.fax_remaining() <= 0 or len(bot.hand) == 0 or bot.duplicate_shield:
        draw_card(room, bot.id)
        return True

    bust_prob = _estimate_bust_probability(room, bot)
    # In Final Lap, be slightly bolder if behind in card count.
    max_other_cards = max((len(p.hand) for p in room.players if p.id != bot.id), default=0)
    if room.done_caller_id is not None:
        if (len(bot.hand) < max_other_cards and bust_prob < 0.62) or bust_prob < 0.35:
            draw_card(room, bot.id)
        else:
            pass_fax(room, bot.id)
        return True

    if len(bot.hand) < 4 and bust_prob < 0.55:
        draw_card(room, bot.id)
    elif bust_prob < 0.42:
        draw_card(room, bot.id)
    else:
        pass_fax(room, bot.id)
    return True

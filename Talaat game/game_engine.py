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
# How long the table waits for the host before anyone may deal the next round.
NEXT_ROUND_FALLBACK_SECONDS = 10
# A host whose phone went dark must not freeze the table. Presence comes from the
# live stream and from any API call; after this long without either, the host seat
# passes to somebody who is still here.
HOST_ABSENT_SECONDS = 20
# Quick table reactions: broadcast only, rate limited per seat so a spam tap can
# never flood the stream the real moves need.
REACTION_EMOJIS = ("😂", "🔥", "👏", "😭")
REACTION_COOLDOWN_SECONDS = 1.2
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
    ACTION_THIEF: "تختار اللاعب اللي هتسرق منه، وبعدها ورق اللاعب ده كله بيظهر لك ظهر لضهر وانت اللي تختار الورقة بنفسك — قيمتها مش بتظهر غير لما تاخدها. الورقة بتتضم لورقك دون تطبيق قاعدة التكرار (إلا إذا كان يملك الحماية فينعكس التأثير).",
    ACTION_SWAP: "يبدّل ورق أرقامك بالكامل مع ورق لاعب آخر، ويخترق كرت الحماية.",
    ACTION_SHIELD: "يحمي من سرقة الحرامي ويعكس التأثير ليأخذ المحمي ورقة من المهاجم، ولا يمنع التبديل.",
}

# Action cards live in the same draw deck as the number cards, so a deck entry is a
# plain int: 1..12 is a number card, and the codes below are action cards. Keeping the
# deck as ints means hands, discard tracking and duplicate detection stay unchanged.
ACTION_CARD_CODES: Dict[str, int] = {
    ACTION_THIEF: 101,
    ACTION_SWAP: 102,
    ACTION_SHIELD: 103,
}
ACTION_CODE_TO_TYPE: Dict[int, str] = {code: kind for kind, code in ACTION_CARD_CODES.items()}
ACTION_HAND_LIMIT = 1  # a player holds at most one action card at a time

BOT_NAMES = [
    "روبوت صقر",
    "روبوت نجم",
    "روبوت ذيب",
    "روبوت شهاب",
    "روبوت رعد",
    "روبوت برق",
    "روبوت فارس",
]

# Bot difficulty. The level is a room setting: every bot in the room plays at it.
BOT_EASY = "easy"
BOT_MEDIUM = "medium"
BOT_HARD = "hard"
BOT_LEVELS = (BOT_EASY, BOT_MEDIUM, BOT_HARD)
DEFAULT_BOT_LEVEL = BOT_MEDIUM
BOT_LEVEL_LABELS: Dict[str, str] = {
    BOT_EASY: "سهل",
    BOT_MEDIUM: "متوسط",
    BOT_HARD: "صعب",
}
AVG_NUMBER_VALUE = sum(DECK_NUMBERS) / len(DECK_NUMBERS)
# How much a final-lap turn is worth to an opponent who is behind and has to draw.
FINAL_LAP_DRAW_VALUE = 3.0
# Pressing Done freezes the hand, so a challenger that still has a lap turn to
# spend gives up a draw worth about this much. Its margin has to cover that.
FROZEN_PRESS_COST = 2.0
# How far ahead of the field the hard bot wants to be before it calls Done, in
# standard deviations of the opponents' possible hands. Tuned by simulation.
# Pressing Done now wins the round outright when nobody else presses, so the hard
# bot calls it once its hand is level with what the others can still reach. A
# full hand cannot draw any more, so it only needs to be on the projection.
HARD_FULL_DONE_Z = 0.0
HARD_SHORT_DONE_Z = -0.3
HARD_DONE_MIN_SUM = 20
# Final lap: how far above the best presser's hand a hard bot wants to be before it
# joins the Done showdown (in units of that hand's spread).
HARD_COUNTER_DONE_Z = 0.6
# Extra margin the hard bot wants before calling Done on a table where someone
# is still holding an action card (a final-lap swap can steal the whole hand).
ACTION_CARD_DONE_PENALTY = 0.9
HARD_SHIELD_DRAW_P = 0.78
HARD_FINAL_DRAW_P = 0.9
HARD_BEHIND_MULT = 3.0
HARD_BREAK_EVEN_CAP = 0.8


def normalize_bot_level(level: Optional[str]) -> str:
    """Map anything the client sends onto one of the three supported levels."""
    value = (level or "").strip().lower()
    return value if value in BOT_LEVELS else DEFAULT_BOT_LEVEL


class GameError(ValueError):
    """Raised when a player attempts an invalid game or lobby operation."""


@dataclass
class Player:
    id: str
    name: str
    token: str
    is_bot: bool = False
    is_host: bool = False
    # Per-bot level. Empty means "use the room's bot_difficulty".
    bot_level: str = ""
    total_score: int = 0
    hand: List[int] = field(default_factory=list)
    action_card: Optional[str] = None
    action_used_this_round: bool = False
    duplicate_shield: bool = True
    fax_used: int = 0
    # True when this player pressed Done before taking their final-lap draw, so the
    # round report can say their hand was frozen at that moment.
    froze_draw: bool = False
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
    bot_difficulty: str = DEFAULT_BOT_LEVEL
    phase: str = "lobby"  # lobby | playing | round_over | game_over
    round_number: int = 0
    players: List[Player] = field(default_factory=list)
    deck: List[int] = field(default_factory=list)
    discard_pile: List[int] = field(default_factory=list)
    # Action cards that were spent or swapped out, kept apart from the number pile so
    # the public 1..12 discard tracker stays purely numeric.
    action_discard: List[str] = field(default_factory=list)
    # Public bookkeeping the bots reason from: how many action cards this round's deck
    # started with, and how many have come out of it so far.
    round_action_total: int = 0
    action_drawn_total: int = 0
    # Set when a player draws a second action card and must pick which one to keep.
    # Shape: {"player_id": str, "drawn": action_type, "held": action_type}
    pending_action_choice: Optional[Dict[str, str]] = None
    # Everything that moved hands this round, so the end-of-round report can tell
    # each player what actually happened to them (including cards played off their
    # screen). Reset at the start of every round.
    round_actions: List[Dict[str, Any]] = field(default_factory=list)
    current_turn_index: int = 0
    turn_started_at: float = 0.0
    turn_deadline: float = 0.0
    # When the round was scored. Used as a marker so a round can never be paid
    # twice, and as the start of the grace window before anyone may deal the next one.
    round_finished_at: float = 0.0
    done_caller_id: Optional[str] = None
    done_pressers: List[str] = field(default_factory=list)
    final_lap_queue: List[str] = field(default_factory=list)
    # After everyone has drawn their last card, anyone still holding a thief or a
    # swap gets one final chance to use it before the round is scored. Same
    # clockwise order as the final lap, with the Done caller going last.
    action_phase_active: bool = False
    action_phase_queue: List[str] = field(default_factory=list)
    action_phase_decisions: List[Dict[str, Any]] = field(default_factory=list)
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
    # Last time each seat was seen: an open stream or any API call. Never serialized.
    presence: Dict[str, float] = field(default_factory=dict)
    # Last time each seat sent a table reaction, for the rate limit only.
    reaction_at: Dict[str, float] = field(default_factory=dict)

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
    # Balanced pool of the 3 action card types, sized to the table and shuffled into
    # the shared deck so they come up as ordinary draws.
    copies_each = max(2, (num_players + 2) // 2)
    pool = (
        [ACTION_THIEF] * copies_each
        + [ACTION_SWAP] * copies_each
        + [ACTION_SHIELD] * copies_each
    )
    (rng or random).shuffle(pool)
    return pool


def create_round_deck(num_players: int, rng: Optional[random.Random] = None) -> List[int]:
    """The round deck: 96 number cards with the table's action cards shuffled in."""
    rand = rng or random
    deck = create_number_deck(rand)
    deck.extend(ACTION_CARD_CODES[kind] for kind in create_action_deck(num_players, rand))
    rand.shuffle(deck)
    return deck


def count_action_cards(deck: List[int]) -> int:
    return sum(1 for card in deck if card in ACTION_CODE_TO_TYPE)


def create_room(
    host_name: str,
    max_players: int = MAX_PLAYERS,
    target_score: int = TARGET_WIN_SCORE,
    action_cards_always_unlocked: bool = False,
    existing_codes: Optional[set[str]] = None,
    bot_difficulty: str = DEFAULT_BOT_LEVEL,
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
        bot_difficulty=normalize_bot_level(bot_difficulty),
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


def add_bot(room: Room, requester_id: str, level: Optional[str] = None) -> Player:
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
        bot_level=normalize_bot_level(level or room.bot_difficulty),
    )
    room.players.append(bot)
    room.version += 1
    room.add_log(
        "info",
        f"تمت إضافة {bot.name} للتجربة (مستوى {BOT_LEVEL_LABELS.get(bot.bot_level, bot.bot_level)}).",
    )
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
    bot_difficulty: Optional[str] = None,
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

    if bot_difficulty is not None:
        level = normalize_bot_level(bot_difficulty)
        room.bot_difficulty = level
        for bot in room.players:
            if bot.is_bot and not bot.bot_level:
                pass  # they follow the room level automatically

    room.version += 1


def start_game(
    room: Room,
    requester_id: str,
    rng: Optional[random.Random] = None,
    host_absent: bool = False,
) -> None:
    if requester_id != room.host_id:
        # The host normally starts the match, but a host who is gone must not lock
        # the table: between matches anyone may take over once the grace window has
        # passed, and in the lobby once the host's seat has actually gone quiet.
        allowed = False
        if room.phase == "game_over":
            allowed = time.time() - (room.round_finished_at or 0) >= NEXT_ROUND_FALLBACK_SECONDS
        elif room.phase == "lobby":
            allowed = bool(host_absent)
        if not allowed:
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
    if room.phase != "round_over":
        raise GameError("الجولة الحالية لم تنتهِ بعد.")
    if requester_id != room.host_id:
        # The host deals the next round. If their phone slept or they walked away,
        # anyone else can take over once the grace window has passed, so the table
        # is never stuck between rounds.
        waited = time.time() - (room.round_finished_at or 0)
        if waited < NEXT_ROUND_FALLBACK_SECONDS:
            raise GameError(
                f"منشئ الغرفة هو اللي بيبدأ الجولة الجاية. لو مش موجود، أي حد يقدر يبدأها بعد {NEXT_ROUND_FALLBACK_SECONDS} ثانية."
            )
    start_new_round(room, rng=rng)


def handover_host(room: Room, new_host_id: str) -> Optional[Player]:
    """Pass the host seat on when the host's phone is gone for good."""
    new_host = room.get_player(new_host_id)
    if not new_host or new_host.id == room.host_id:
        return None
    for player in room.players:
        player.is_host = player.id == new_host_id
    room.host_id = new_host_id
    room.version += 1
    room.add_log("info", f"منشئ الغرفة مش موجود، و{new_host.name} بقى منشئ الغرفة.")
    return new_host


def react(room: Room, player_id: str, emoji: str) -> bool:
    """A table reaction: broadcast only, never stored in the round and never able
    to touch the turn. False means the rate limit dropped it."""
    player = room.get_player(player_id)
    if not player:
        raise GameError("اللاعب غير موجود.")
    if emoji not in REACTION_EMOJIS:
        raise GameError("رد الفعل ده مش موجود.")
    now = time.time()
    if now - room.reaction_at.get(player_id, 0.0) < REACTION_COOLDOWN_SECONDS:
        return False
    room.reaction_at[player_id] = now
    room.set_event("reaction", emoji=emoji, actor_id=player.id, actor_name=player.name)
    return True


def start_new_round(room: Room, rng: Optional[random.Random] = None) -> None:
    rand = rng or (random.Random(room.rng_seed) if room.rng_seed is not None else random)
    room.round_number += 1
    room.phase = "playing"
    room.deck = create_round_deck(len(room.players), rand)
    room.discard_pile = []
    room.action_discard = []
    room.round_actions = []
    room.round_action_total = count_action_cards(room.deck)
    room.action_drawn_total = 0
    room.pending_action_choice = None
    room.done_caller_id = None
    room.done_pressers = []
    room.final_lap_queue = []
    room.action_phase_active = False
    room.action_phase_queue = []
    room.action_phase_decisions = []
    room.awaiting_post_draw_done_choice = False
    room.round_summary = None
    room.last_event = None
    room.round_finished_at = 0.0

    for player in room.players:
        player.hand = []
        player.action_card = None
        player.action_used_this_round = False
        player.duplicate_shield = True
        player.fax_used = 0
        player.turns_taken = 0
        player.froze_draw = False

    # Rotate starting player each round for fairness.
    room.current_turn_index = (room.round_number - 1) % len(room.players)
    _reset_turn_timer(room)
    room.version += 1
    starter = room.current_player()
    room.add_log(
        "info",
        f"بدأت الجولة {room.round_number}! الديك يحتوي على {len(room.deck)} ورقة (أرقام + {count_action_cards(room.deck)} كرت أكشن مخلوط فيها). الدور الأول لـ {starter.name if starter else ''}.",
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
    if room.action_phase_active:
        # Draws, faxes and Done presses belong to the turn, not the action phase.
        raise GameError("مرحلة كروت الأكشن بدأت — استخدم كرتك أو سيبه، وبعدها تتحسب الجولة.")
    current = room.current_player()
    if current is None or current.id != player_id:
        raise GameError("ليس دورك الآن.")
    return current


def _reset_turn_timer(room: Room) -> None:
    now = time.time()
    room.turn_started_at = now
    room.turn_deadline = now + TURN_TIME_SECONDS


def action_phase_actor(room: Room) -> Optional[Player]:
    """Whose action-card decision is due in the end-of-round action phase."""
    if not room.action_phase_active or not room.action_phase_queue:
        return None
    return room.get_player(room.action_phase_queue[0])


def pending_actor(room: Room) -> Optional[Player]:
    """The player the game is waiting on, whichever phase is running."""
    if room.phase != "playing":
        return None
    actor = action_phase_actor(room)
    if actor is not None:
        return actor
    return room.current_player()


def _begin_action_phase(room: Room) -> None:
    """Give everyone still holding a thief or a swap one last use, then score."""
    order: List[str] = []
    caller_idx = None
    for idx, player in enumerate(room.players):
        if player.id == room.done_caller_id:
            caller_idx = idx
            break
    if caller_idx is not None:
        for offset in range(1, len(room.players) + 1):
            player = room.players[(caller_idx + offset) % len(room.players)]
            if player.action_card in (ACTION_THIEF, ACTION_SWAP) and not player.action_used_this_round:
                order.append(player.id)

    if not order:
        _finish_round(room, reason="final_lap_complete")
        return

    if room.phase != "playing" or room.action_phase_active:
        return
    room.action_phase_active = True
    room.action_phase_queue = order
    room.action_phase_decisions = []
    _reset_turn_timer(room)
    names = "، ".join(
        p.name for p in (room.get_player(pid) for pid in order) if p is not None
    )
    room.add_log(
        "action",
        f"⚡ مرحلة كروت الأكشن: {names} لسه معاهم كروت. كل واحد هيقرر يستخدمها أو يسيبها قبل حساب الجولة.",
    )
    room.set_event("action_phase_started")
    room.version += 1


def _advance_action_phase(room: Room) -> None:
    if room.action_phase_queue:
        room.action_phase_queue.pop(0)
    if not room.action_phase_queue:
        room.action_phase_active = False
        _finish_round(room, reason="final_lap_complete")
        return
    _reset_turn_timer(room)
    room.version += 1


def skip_final_action(room: Room, player_id: str) -> Dict[str, Any]:
    actor = action_phase_actor(room)
    if actor is None or actor.id != player_id:
        raise GameError("ليس دورك الآن.")
    room.action_phase_decisions.append({"player_id": player_id, "action": "skip"})
    room.add_log("action", f"⚡ ساب {actor.name} كرت الأكشن بتاعه ومستخدمهوش.")
    room.set_event("action_phase_skip", actor_id=player_id)
    _advance_action_phase(room)
    return {"action": "skip", "player_id": player_id}


def play_final_action(
    room: Room,
    player_id: str,
    target_id: str,
    rng: Optional[random.Random] = None,
    card_index: Optional[int] = None,
    expected_hand_count: Optional[int] = None,
) -> Dict[str, Any]:
    actor = action_phase_actor(room)
    if actor is None or actor.id != player_id:
        raise GameError("ليس دورك الآن.")
    result = play_action_card(
        room,
        player_id,
        target_id,
        rng=rng,
        card_index=card_index,
        expected_hand_count=expected_hand_count,
    )
    room.action_phase_decisions.append(
        {"player_id": player_id, "action": result.get("action") or "used"}
    )
    _advance_action_phase(room)
    return result


def _require_action_actor(room: Room, player_id: str) -> Player:
    """Who may play an action card right now: the turn player, or the action-phase actor."""
    if room.action_phase_active:
        actor = action_phase_actor(room)
        if actor is None or actor.id != player_id:
            raise GameError("ليس دورك الآن.")
        return actor
    return _require_players_turn(room, player_id)


def _advance_turn(room: Room) -> None:
    room.awaiting_post_draw_done_choice = False

    # Nobody can draw any more and nobody called Done: the round has to resolve,
    # otherwise full hands would pass the turn around forever.
    if room.done_caller_id is None and room.players and all(
        len(p.hand) >= TARGET_HAND_SIZE for p in room.players
    ):
        room.add_log(
            "score",
            f"كل الأيادي كملت {TARGET_HAND_SIZE} أوراق ومحدش قال طلعت — الجولة بتتحسب بأعلى مجموع صحيح.",
        )
        _finish_round(room, reason="all_hands_full")
        return

    if room.done_caller_id is not None:
        # Pop current player if they are at the front of the final lap queue.
        current = room.current_player()
        if current and room.final_lap_queue and room.final_lap_queue[0] == current.id:
            room.final_lap_queue.pop(0)

        # A player who pressed Done has a frozen hand: no last draw for them.
        while room.final_lap_queue and room.final_lap_queue[0] in room.done_pressers:
            room.final_lap_queue.pop(0)

        if not room.final_lap_queue:
            _begin_action_phase(room)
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

    if room.action_phase_active:
        # The action phase runs on the same clock: an expired decision skips the card.
        actor = action_phase_actor(room)
        if actor is None or actor.is_bot:
            return False
        room.add_log(
            "action",
            f"⏱️ انتهى وقت {actor.name} في مرحلة كروت الأكشن، فاتساب كرته والجولة بتتحسب.",
        )
        skip_final_action(room, actor.id)
        return True

    player = room.current_player()
    if player is None:
        return False

    if room.pending_action_choice:
        resolve_action_choice(room, player.id, "held")
        room.add_log(
            "fax",
            f"⏱️ انتهى وقت {player.name} قبل اختيار كرت الأكشن، فاحتفظ بالكرت الذي كان معه ورمى الجديد.",
        )
        return True

    if room.awaiting_post_draw_done_choice:
        player.turns_taken += 1
        room.add_log("fax", f"⏱️ انتهى وقت {player.name}! تم إنهاء الدور دون ما يقول طلعت.")
        _advance_turn(room)
        return True

    if len(player.hand) >= TARGET_HAND_SIZE:
        # A full hand cannot draw, so the timeout just ends the turn.
        player.turns_taken += 1
        room.add_log(
            "fax",
            f"⏱️ انتهى وقت {player.name} — ورقته كملت {TARGET_HAND_SIZE} فمفيش سحب، وتم تمرير الدور.",
        )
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
    if room.done_caller_id is not None and player.id in room.done_pressers:
        raise GameError("إنت قلت «طلعت» — إيدك اتقفلت ومفيش سحب تاني في اللفة الأخيرة.")
    if room.pending_action_choice:
        raise GameError("اختر أولاً أي كرت أكشن تحتفظ به.")
    if room.awaiting_post_draw_done_choice:
        raise GameError("اختر طلعت أو إنهاء الدور أولاً.")
    if not room.deck:
        raise GameError("انتهى ورق الديك.")
    if len(player.hand) >= TARGET_HAND_SIZE:
        # A full 7-card hand stops drawing for the rest of the round.
        raise GameError(
            f"ورقك كمل {TARGET_HAND_SIZE} أوراق — مفيش سحب تاني في الجولة دي. دوس طلعت أو أنهِ الدور."
        )

    card = room.deck.pop()

    if card in ACTION_CODE_TO_TYPE:
        return _draw_action_card(room, player, ACTION_CODE_TO_TYPE[card])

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
            _record_round_action(
                room,
                "shield_save",
                player,
                None,
                actor_msg=f"سحبت {card} مكرر، بس «حماية التكرار» أنقذتك وخرجت الورقة المكررة بس.",
                target_msg="",
            )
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
        _record_round_action(
            room,
            "bust",
            player,
            None,
            actor_msg=(
                f"سحبت {card} مكرر فرميت كل ورقك ({discarded_str}) ورجعت للصفر."
            ),
            target_msg="",
            impact=sum(discarded),
        )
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


def _draw_action_card(room: Room, player: Player, action_type: str) -> Dict[str, Any]:
    """Handle an action card coming off the shared deck.

    Drawing one spends the turn just like a number card. A player holds at most one,
    so a second one opens a choice between the new card and the one already in hand.
    The card type stays private until it is played or discarded.
    """
    player.turns_taken += 1
    room.action_drawn_total += 1

    if player.action_card is None:
        player.action_card = action_type
        room.add_log(
            "action",
            f"⚡ سحب {player.name} كرت أكشن من الديك واحتفظ به (ورقه الرقمي كما هو).",
        )
        room.set_event("action_drawn", actor_id=player.id)
        if not room.deck and room.done_caller_id is None:
            _finish_round(room, reason="deck_empty")
            return {
                "drawn_action": action_type,
                "action_card": action_type,
                "awaiting_action_choice": False,
                "round_ended": True,
            }
        _advance_turn(room)
        return {
            "drawn_action": action_type,
            "action_card": action_type,
            "awaiting_action_choice": False,
            "round_ended": room.phase != "playing",
        }

    held = player.action_card
    room.pending_action_choice = {
        "player_id": player.id,
        "drawn": action_type,
        "held": held,
    }
    room.add_log(
        "action",
        f"⚡ سحب {player.name} كرت أكشن ثانياً وهو يملك واحداً بالفعل — عليه أن يختار أيهما يحتفظ به.",
    )
    room.set_event("action_choice", actor_id=player.id)
    _reset_turn_timer(room)
    room.version += 1
    return {
        "drawn_action": action_type,
        "held_action": held,
        "awaiting_action_choice": True,
        "round_ended": False,
    }


def resolve_action_choice(room: Room, player_id: str, keep: str) -> Dict[str, Any]:
    """Resolve a pending "you drew a second action card" choice.

    keep="new" keeps the freshly drawn card, keep="held" keeps the one already in hand.
    The other card goes to the action discard pile.
    """
    player = _require_players_turn(room, player_id)
    pending = room.pending_action_choice
    if not pending or pending.get("player_id") != player_id:
        raise GameError("لا يوجد اختيار كرت أكشن معلّق الآن.")
    if keep not in ("new", "held"):
        raise GameError("اختيار غير صالح لكرت الأكشن.")

    drawn = pending["drawn"]
    held = pending["held"]
    kept, discarded = (drawn, held) if keep == "new" else (held, drawn)

    player.action_card = kept
    room.action_discard.append(discarded)
    room.pending_action_choice = None
    room.add_log(
        "action",
        f"⚡ احتفظ {player.name} بكرت أكشن ورمى الآخر («{ACTION_LABELS[discarded]}») في كومة الرمي.",
    )
    room.set_event("action_choice_made", actor_id=player.id, discarded=discarded)

    if not room.deck and room.done_caller_id is None:
        _finish_round(room, reason="deck_empty")
        return {"kept_action": kept, "discarded_action": discarded, "round_ended": True}

    _advance_turn(room)
    return {
        "kept_action": kept,
        "discarded_action": discarded,
        "round_ended": room.phase != "playing",
    }


def pass_fax(room: Room, player_id: str) -> None:
    player = _require_players_turn(room, player_id)
    if room.pending_action_choice:
        raise GameError("اختر أولاً أي كرت أكشن تحتفظ به.")
    if room.awaiting_post_draw_done_choice:
        # Player chose not to call Done right after drawing their 7th card.
        player.turns_taken += 1
        room.add_log("fax", f"أنهى {player.name} دوره دون ما يقول طلعت.")
        _advance_turn(room)
        return

    if room.done_caller_id is not None and not room.deck:
        # Deck is empty during final lap; allow ending turn even if fax limit reached.
        player.turns_taken += 1
        room.add_log("fax", f"مرّر {player.name} دوره في اللفة الأخيرة (الديك فارغ).")
        _advance_turn(room)
        return

    if len(player.hand) >= TARGET_HAND_SIZE:
        # A full hand cannot draw, so ending the turn is free: Done or wait.
        player.turns_taken += 1
        room.add_log(
            "fax",
            f"أنهى {player.name} دوره — ورقته كملت {TARGET_HAND_SIZE} فمفيش سحب تاني، ودوس طلعت أو استنى.",
        )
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
    player = room.get_player(player_id)
    if player is None:
        raise GameError("اللاعب غير موجود في الغرفة.")
    if room.phase != "playing":
        raise GameError("لا يمكن قول طلعت الآن.")

    # Second and later presses: anyone still in the round may join the showdown
    # during the final lap, before the action-card phase starts.
    if room.done_caller_id is not None:
        if room.action_phase_active:
            raise GameError("خلص وقت طلعت — كروت الأكشن بدأت.")
        if player.id in room.done_pressers:
            raise GameError("إنت قلت طلعت بالفعل في الجولة دي.")
        if player.id == room.done_caller_id:
            raise GameError("إنت اللي بدأت اللفة الأخيرة بالفعل.")
        room.done_pressers.append(player.id)
        # Pressing Done freezes the hand: the player gives up their final-lap draw,
        # so their hand is compared exactly as it stood when they pressed.
        is_current = room.current_player() is not None and room.current_player().id == player.id
        owes_draw = player.id in room.final_lap_queue
        if owes_draw:
            room.final_lap_queue.remove(player.id)
            player.froze_draw = True
        room.add_log(
            "done",
            f"⚔️ {player.name} قال «طلعت» كمان وورقه اتقفل عند {player.hand_sum()}! "
            f"دلوقتي المقارنة بين {len(room.done_pressers)} لاعبين.",
        )
        room.set_event("done", actor_id=player.id)
        if is_current and owes_draw:
            # The press ends their turn: they do not draw in this lap at all.
            if not room.final_lap_queue:
                _begin_action_phase(room)
                return
            next_id = room.final_lap_queue[0]
            for idx, p in enumerate(room.players):
                if p.id == next_id:
                    room.current_turn_index = idx
                    break
            _reset_turn_timer(room)
        room.version += 1
        return

    player = _require_players_turn(room, player_id)
    if room.pending_action_choice:
        raise GameError("اختر أولاً أي كرت أكشن تحتفظ به.")
    if not player.can_declare_done(room.laps_completed()):
        raise GameError(
            f"لا يمكنك تقول طلعت إلا عند جمع {TARGET_HAND_SIZE} ورقات مختلفة، أو بعد مرور {DONE_MIN_LAPS} لفة على الأقل بوجود ورقة واحدة بدون تكرار."
        )

    room.done_caller_id = player.id
    if player.id not in room.done_pressers:
        room.done_pressers.append(player.id)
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
        f"قال {player.name} «طلعت»! تبدأ الآن اللفة الأخيرة لباقي اللاعبين ({len(queue)} لاعب).",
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
    card_index: Optional[int] = None,
    expected_hand_count: Optional[int] = None,
) -> Dict[str, Any]:
    player = _require_action_actor(room, player_id)
    if room.pending_action_choice:
        raise GameError("اختر أولاً أي كرت أكشن تحتفظ به.")
    if room.awaiting_post_draw_done_choice:
        raise GameError("لا يمكنك استخدام كرت أكشن بعد السحب؛ اختر طلعت أو إنهاء الدور.")
    if not player.action_card:
        raise GameError("لا تملك كرت أكشن متاحاً في هذه الجولة.")
    if room.done_caller_id is not None and not room.action_phase_active:
        raise GameError("كروت الأكشن بقت تُستخدم بعد آخر سحب في اللفة الأخيرة.")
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
        if expected_hand_count is not None and expected_hand_count != len(target.hand):
            # The board moved on since the picker was drawn: the index would land on
            # a different card, so ask for the pick again instead of guessing.
            raise GameError("ورق اللاعب اتغير بعد ما فتحت الاختيار — افتح الاختيار تاني واختار ورقة.")
        if card_index is not None:
            # The thief picks one of the face-down cards; the value stays hidden
            # until the card is actually taken.
            if isinstance(card_index, bool) or not isinstance(card_index, int):
                raise GameError("اختر ورقة محددة من ورق الخصم.")
            if card_index < 0 or card_index >= len(target.hand):
                raise GameError("الورقة اللي اخترتها مش موجودة في ورق الخصم.")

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
                _record_round_action(
                    room,
                    "thief_reflected",
                    player,
                    target,
                    actor_msg=(
                        f"حاولت «الحرامي» على {target.name}، بس حمايته عكست عليك وخد منك ورقة ({stolen_card})."
                    ),
                    target_msg="",
                    impact=stolen_card,
                )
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

        stolen_idx = card_index if card_index is not None else rand.randrange(len(target.hand))
        stolen_card = target.hand.pop(stolen_idx)
        # Rule 6: No duplicate rule applied when stealing!
        player.hand.append(stolen_card)
        room.add_log(
            "action",
            f"استخدم {player.name} «الحرامي» وسرق ورقة من {target.name} (معه الآن {len(player.hand)} ورقات).",
        )
        room.set_event("thief", actor_id=player.id, target_id=target.id)
        _record_round_action(
            room,
            "thief",
            player,
            target,
            actor_msg=f"استخدمت «الحرامي» وسرقت ورقة ({stolen_card}) من {target.name}.",
            target_msg=(
                f"{player.name} استخدم «الحرامي» عليك وسرق منك ورقة ({stolen_card}) — "
                f"مجموعك بقى {target.hand_sum()}."
            ),
            impact=stolen_card,
            hurt_target=True,
        )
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
        before_actor = player.hand_sum()
        before_target = target.hand_sum()
        player.hand, target.hand = target.hand, player.hand
        _record_round_action(
            room,
            "swap",
            player,
            target,
            actor_msg=(
                f"استخدمت «التبديل» مع {target.name}: كان معاك {before_actor} وبقى معاك {player.hand_sum()}."
            ),
            target_msg=(
                f"{player.name} استخدم «التبديل» عليك وبدّل ورقك كله: كان معاك {before_target} "
                f"وبقى معاك {target.hand_sum()}."
            ),
            impact=abs(target.hand_sum() - before_target),
            hurt_target=target.hand_sum() < before_target,
        )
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


def _record_round_action(
    room: Room,
    kind: str,
    actor: Player,
    target: Optional[Player],
    actor_msg: str,
    target_msg: str,
    impact: int = 0,
    hurt_target: bool = False,
) -> None:
    room.round_actions.append(
        {
            "kind": kind,
            "actor_id": actor.id,
            "actor_name": actor.name,
            "target_id": target.id if target else None,
            "target_name": target.name if target else None,
            "actor_msg": actor_msg,
            "target_msg": target_msg,
            "impact": impact,
            "hurt_target": hurt_target,
        }
    )


def _explain_round(room: Room, player: Player, result: Dict[str, Any]) -> List[str]:
    """Plain-language reasons for how this player's round went, biggest hit first."""
    reasons: List[str] = []

    hits = [
        act
        for act in room.round_actions
        if act["target_id"] == player.id and act["hurt_target"] and act["actor_id"] != player.id
    ]
    hits.sort(key=lambda act: -act["impact"])
    for act in hits[:2]:
        reasons.append(act["target_msg"])

    own = [
        act
        for act in room.round_actions
        if act["actor_id"] == player.id and act["kind"] in ("bust", "shield_save", "thief_reflected")
    ]
    for act in own[:2]:
        reasons.append(act["actor_msg"])

    if result.get("froze_draw"):
        reasons.append(
            f"قلت طلعت قبل ما تسحب، فورقك وقف عند {result['hand_sum']} ومفيش سحب تاني في اللفة الأخيرة."
        )

    return reasons


def _verdict_for(
    result: Dict[str, Any],
    max_valid_sum: int,
    top_names: str,
    reason: str,
) -> str:
    score = result["hand_sum"]
    pressed = result.get("pressed_done", False)
    presser_count = result.get("presser_count", 0)

    if result["is_round_winner"]:
        if pressed and presser_count <= 1:
            bonus = result.get("bonus", 0)
            extra = f" + {bonus} بونص مخاطرة" if bonus else ""
            return f"كسبت الجولة: إنت الوحيد اللي قال طلعت، فخدت مجموع ورقك {score}{extra}."
        if pressed:
            return f"كسبت المواجهة: أعلى ورق بين اللي قالوا طلعت كان بتاعك ({score})، وخدت {result['delta']} نقطة."
        return f"كسبت الجولة بمجموع {score} وخدت {result['delta']} نقطة."

    if pressed and result.get("penalty", 0) > 0:
        return (
            f"قلت طلعت وورقك {score} مكانش أعلى من {top_names} ({max_valid_sum})، "
            f"فاتخصم {result['penalty']} من رصيدك."
        )
    if pressed:
        if result["has_duplicate"]:
            return f"قلت طلعت وورقك فيه تكرار ({score})، فالورق مكانش صالح واتحسبت خسران."
        return f"قلت طلعت وورقك ({score}) مكانش الأعلى، ورصيدك كان صفر فمكانش فيه حاجة تخصمها."

    if result["has_duplicate"]:
        return f"ورقك كان فيه تكرار (مجموعه {score})، ومقلتش طلعت فمفيش نقاط."
    if score == 0:
        return "خلصت الجولة من غير ورق، ومقلتش طلعت."
    if len(result.get("hand") or []) >= TARGET_HAND_SIZE:
        return (
            f"ورقك كمل {TARGET_HAND_SIZE} أوراق (مجموعه {score}) ومقلتش طلعت، فخدت صفر في الجولة. "
            "الورق لوحده مش بيكسب — لازم حد يقول طلعت."
        )
    return f"مقلتش طلعت، فمفيش نقاط في الجولة دي (ورقك كان {score})."


def _finish_round(room: Room, reason: str) -> None:
    """Resolve hands, duplicates, ties, Done bonus/penalties, and 150-pt win check."""
    if room.phase != "playing" or room.round_finished_at > 0:
        # A duplicate request (double tap, retry, resync) must never pay a round twice.
        return
    room.round_finished_at = time.time()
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
                "pressed_done": (p.id in room.done_pressers),
                "presser_count": len(room.done_pressers),
                "froze_draw": p.froze_draw,
                "is_round_winner": False,
            }
        )

    result_by_id = {r["player_id"]: r for r in player_results}
    max_valid_sum = max((p.hand_sum() for p in valid_players), default=0)
    top_players = [p for p in valid_players if p.hand_sum() == max_valid_sum]
    top_ids = {p.id for p in top_players}

    done_outcome = "none"  # none | solo | showdown | invalid | deck_empty
    pressers = [p for p in room.players if p.id in room.done_pressers]
    presser_count = len(pressers)

    if pressers:
        # Only the players who pressed Done are compared. Everyone else scores 0.
        eligible = [p for p in pressers if not p.has_duplicate() and len(p.hand) > 0]
        best_sum = max((p.hand_sum() for p in eligible), default=0)
        winners = [p for p in eligible if p.hand_sum() == best_sum]
        max_valid_sum = best_sum
        top_players = winners

        if len(winners) == 1:
            winner = winners[0]
            w_res = result_by_id[winner.id]
            gained = best_sum
            if presser_count == 1:
                gained += DONE_RISK_BONUS
                w_res["bonus"] = DONE_RISK_BONUS
                done_outcome = "solo"
                room.add_log(
                    "score",
                    f"كسب {winner.name} الجولة لأنه الوحيد اللي قال طلعت: {best_sum} + {DONE_RISK_BONUS} بونص = {gained} نقطة.",
                )
            else:
                done_outcome = "showdown"
                room.add_log(
                    "score",
                    f"مواجهة طلعت بين {presser_count} لاعبين: أعلى ورق كان عند {winner.name} بـ {best_sum}، وخد {gained} نقطة.",
                )
            winner.total_score += gained
            w_res["delta"] = gained
            w_res["new_total"] = winner.total_score
            w_res["is_round_winner"] = True
        elif len(winners) > 1:
            done_outcome = "showdown"
            half_points = best_sum // 2
            names = []
            for tied in winners:
                t_res = result_by_id[tied.id]
                gained = half_points
                if presser_count == 1:
                    gained += DONE_RISK_BONUS
                    t_res["bonus"] = DONE_RISK_BONUS
                tied.total_score += gained
                t_res["delta"] = gained
                t_res["new_total"] = tied.total_score
                t_res["is_round_winner"] = True
                names.append(tied.name)
            room.add_log(
                "score",
                f"تعادل في مواجهة طلعت على {best_sum} بين {' و '.join(names)}، وخد كل واحد {half_points} نقطة.",
            )
        else:
            done_outcome = "invalid"
            room.add_log("score", "كل اللي قالوا طلعت كان ورقهم غير صالح (تكرار أو من غير ورق).")

        # Every presser who did not win pays half of their own hand's points.
        for p in pressers:
            res = result_by_id[p.id]
            if res["is_round_winner"]:
                continue
            loss = min(p.total_score, p.hand_sum() // 2)
            p.total_score = max(0, p.total_score - loss)
            res["penalty"] = loss
            res["delta"] = -loss
            res["new_total"] = p.total_score
            if loss > 0:
                room.add_log(
                    "score",
                    f"{p.name} قال طلعت وورقه مكانش الأعلى، فخسر {loss} نقطة من رصيده.",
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

    top_names = " و ".join(p.name for p in top_players)
    for row in player_results:
        row["verdict"] = _verdict_for(row, max_valid_sum, top_names, reason)
        row["reasons"] = _explain_round(room, room.get_player(row["player_id"]), row)

    room.round_summary = {
        "round_number": room.round_number,
        "reason": reason,
        "done_caller_id": room.done_caller_id,
        "done_pressers": list(room.done_pressers),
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
            "pressed_done": (p.id in room.done_pressers),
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

    pending = room.pending_action_choice
    action_choice_payload: Optional[Dict[str, Any]] = None
    if pending and viewer is not None and pending.get("player_id") == viewer.id:
        action_choice_payload = {
            "drawn": pending["drawn"],
            "held": pending["held"],
            "drawn_label": ACTION_LABELS.get(pending["drawn"], ""),
            "held_label": ACTION_LABELS.get(pending["held"], ""),
            "drawn_description": ACTION_DESCRIPTIONS.get(pending["drawn"], ""),
            "held_description": ACTION_DESCRIPTIONS.get(pending["held"], ""),
        }

    return {
        "code": room.code,
        "host_id": room.host_id,
        "viewer_id": viewer_id,
        "max_players": room.max_players,
        "target_score": room.target_score,
        "bot_difficulty": room.bot_difficulty,
        "action_cards_always_unlocked": room.action_cards_always_unlocked,
        "phase": room.phase,
        "round_number": room.round_number,
        "deck_count": len(room.deck),
        "action_deck_count": count_action_cards(room.deck),
        "discard_pile": list(room.discard_pile),
        "action_discard": list(room.action_discard),
        "action_choice": action_choice_payload,
        "action_choice_player_id": pending["player_id"] if pending else None,
        "discard_counts": discard_counts,
        "current_turn_player_id": current.id if current else None,
        "is_viewer_turn": is_viewer_turn,
        "awaiting_post_draw_done_choice": room.awaiting_post_draw_done_choice,
        "done_caller_id": room.done_caller_id,
        "done_pressers": list(room.done_pressers),
        "is_viewer_done_presser": bool(viewer is not None and viewer.id in room.done_pressers),
        "can_press_done": bool(
            viewer is not None
            and room.phase == "playing"
            and room.done_caller_id is not None
            and not room.action_phase_active
            and viewer.id not in room.done_pressers
        ),
        "final_lap_remaining": len(room.final_lap_queue),
        "action_phase_active": room.action_phase_active,
        "action_phase_player_id": (
            room.action_phase_queue[0] if room.action_phase_queue else None
        ),
        "action_phase_remaining": len(room.action_phase_queue),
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
        "round_finished_at": room.round_finished_at,
        "server_now": time.time(),
        "version": room.version,
    }


def _bot_level(room: Room, bot: Player) -> str:
    return normalize_bot_level(bot.bot_level or room.bot_difficulty)


def _unseen_numbers(room: Room, player: Player) -> Dict[int, int]:
    """Copies of each number this player cannot see (deck plus every other hand).

    The public discard pile and the player's own hand are known, so what is left
    over is exactly the pool the next draw comes from.
    """
    remaining = {n: COPIES_PER_NUMBER for n in DECK_NUMBERS}
    for card in room.discard_pile:
        if card in remaining:
            remaining[card] = max(0, remaining[card] - 1)
    for card in player.hand:
        if card in remaining:
            remaining[card] = max(0, remaining[card] - 1)
    return remaining


def _unseen_action_cards(room: Room) -> int:
    return max(0, room.round_action_total - room.action_drawn_total)


def _avg_unseen_value(room: Room, player: Player) -> float:
    remaining = _unseen_numbers(room, player)
    total = sum(remaining.values())
    if total <= 0:
        return AVG_NUMBER_VALUE
    return sum(n * c for n, c in remaining.items()) / total


def _bust_probability(room: Room, player: Player) -> float:
    """Chance the next card off the deck repeats a number already in this hand."""
    remaining = _unseen_numbers(room, player)
    unseen_numbers = sum(remaining.values())
    pool = unseen_numbers + _unseen_action_cards(room)
    if pool <= 0:
        return 1.0
    danger = sum(remaining.get(n, 0) for n in set(player.hand))
    return min(1.0, danger / pool)


def _expected_draw_gain(room: Room, player: Player) -> float:
    """Average value of a *new* number this player can still draw."""
    remaining = _unseen_numbers(room, player)
    owned = set(player.hand)
    total = 0
    weighted = 0
    for number, count in remaining.items():
        if number in owned:
            continue
        total += count
        weighted += number * count
    if total <= 0:
        return 0.0
    return weighted / total


def _unseen_stats(room: Room, player: Player) -> Tuple[float, float, int]:
    """Mean, variance and size of the pool of numbers this player has not seen."""
    remaining = _unseen_numbers(room, player)
    total = sum(remaining.values())
    if total <= 0:
        return AVG_NUMBER_VALUE, 12.0, 0
    mean = sum(n * c for n, c in remaining.items()) / total
    var = sum(c * (n - mean) ** 2 for n, c in remaining.items()) / total
    return mean, var, total


def _opponent_hand_stats(room: Room, bot: Player, cards: int) -> Tuple[float, float]:
    """Mean and spread of an opponent's hand sum, given only how many cards they hold.

    Their cards are k distinct numbers drawn from the pool neither of us has seen,
    so the sum is about k times the pool mean with the usual finite-population
    shrinkage on the spread.
    """
    mean, var, total = _unseen_stats(room, bot)
    if cards <= 0:
        return 0.0, 1.0
    m = cards * mean
    shrink = (total - cards) / max(1, total - 1)
    v = cards * var * max(0.0, shrink)
    return m, max(1.0, v) ** 0.5


def _done_confidence(room: Room, bot: Player) -> float:
    """How many standard deviations this hand sits above the strongest opponent's.

    Negative means the bot is probably behind, so calling Done would be a bad call
    and would cost it half its score.
    """
    my_sum = bot.hand_sum()
    if room.done_caller_id is not None:
        return -99.0
    worst = 99.0
    for player in room.players:
        if player.id == bot.id or not player.hand:
            continue
        mean, sd = _opponent_hand_stats(room, bot, len(player.hand))
        # Everyone else still gets one turn in the final lap and will spend it drawing.
        projected = mean + FINAL_LAP_DRAW_VALUE
        margin = (my_sum - projected) / sd
        # A player still holding an action card can swap hands in the final lap and
        # take the winning hand away, so the bar for calling Done goes up.
        if player.action_card:
            margin -= ACTION_CARD_DONE_PENALTY
        worst = min(worst, margin)
    return worst


def _opponent_reach(room: Room, bot: Player) -> float:
    """Rough expected value of the strongest other hand at scoring time."""
    best = 0.0
    for player in room.players:
        if player.id == bot.id or not player.hand:
            continue
        mean, _sd = _opponent_hand_stats(room, bot, len(player.hand))
        bonus = FINAL_LAP_DRAW_VALUE if room.done_caller_id is None else 0.0
        best = max(best, mean + bonus)
    return best


def _bot_should_counter_done(room: Room, bot: Player, level: str) -> bool:
    """Final lap: press Done too when this hand should beat the other pressers.

    Only the players who pressed Done are compared, so the bar is the best hand
    among them rather than the whole table. Pressing costs half the hand when it
    loses, so each level wants its own margin.
    """
    if room.done_caller_id is None or room.action_phase_active:
        return False
    if bot.id in room.done_pressers:
        return False
    if not bot.hand or bot.has_duplicate():
        return False

    pressers = [p for p in room.players if p.id in room.done_pressers and p.id != bot.id]
    if not pressers:
        return False

    my_sum = bot.hand_sum()
    best_projected = 0.0
    spread = 1.0
    for p in pressers:
        mean, sd = _opponent_hand_stats(room, bot, len(p.hand))
        # A presser's hand froze when it pressed, so it takes no more cards: the
        # bar to beat is its hand as it stands, not a hand plus another draw.
        projected = mean
        if projected >= best_projected:
            best_projected = projected
            spread = sd

    # Pressing now spends this bot's own last draw, so while it still owes one it
    # wants a real edge rather than a coin flip.
    if bot.id in room.final_lap_queue:
        best_projected += FROZEN_PRESS_COST

    if level == BOT_EASY:
        return my_sum >= 45 and my_sum > best_projected + 8
    if level == BOT_MEDIUM:
        return my_sum > best_projected + 4
    z = (my_sum - best_projected) / max(1.0, spread)
    if len(bot.hand) >= TARGET_HAND_SIZE:
        return z >= HARD_COUNTER_DONE_Z
    return z >= HARD_COUNTER_DONE_Z + 0.4


def _bot_should_declare_done(room: Room, bot: Player, level: str) -> bool:
    if room.done_caller_id is not None:
        return False
    if not bot.can_declare_done(room.laps_completed()):
        return False

    my_sum = bot.hand_sum()
    cards = len(bot.hand)

    if level == BOT_EASY:
        # Only ever calls on a hand it thinks is huge, and never early.
        return cards >= TARGET_HAND_SIZE and my_sum >= 50

    if level == BOT_MEDIUM:
        if cards >= TARGET_HAND_SIZE and my_sum >= 36:
            return True
        if room.laps_completed() >= DONE_MIN_LAPS and my_sum >= 38:
            return True
        return False

    # Hard: the caller takes the round whenever nobody contests, and a lost
    # contest costs half the hand, so it presses once its hand is level with the
    # strongest opponent's projection rather than waiting for a safe margin.
    z = _done_confidence(room, bot)
    if cards >= TARGET_HAND_SIZE:
        return z >= HARD_FULL_DONE_Z
    return z >= HARD_SHORT_DONE_Z and my_sum >= HARD_DONE_MIN_SUM


def _action_card_value(room: Room, bot: Player, action_type: Optional[str]) -> int:
    """How much this bot wants to keep a given action card right now."""
    if action_type == ACTION_SHIELD:
        return 6 if len(bot.hand) >= 4 else 2
    if action_type == ACTION_THIEF:
        return 5 if len(bot.hand) <= 5 else 3
    if action_type == ACTION_SWAP:
        return 5 if (bot.has_duplicate() or bot.hand_sum() < 22) else 2
    return 0


def _best_action_target(room: Room, bot: Player) -> Optional[Player]:
    others = [p for p in room.players if p.id != bot.id and p.hand]
    if not others:
        return None
    return max(
        others,
        key=lambda p: (1 if p.id == room.done_caller_id else 0, len(p.hand), p.hand_sum()),
    )


def _bot_try_action(room: Room, bot: Player, level: str, rand: Any) -> bool:
    """Play a thief or swap card when the level's reasoning says it pays off."""
    card = bot.action_card
    if card not in (ACTION_THIEF, ACTION_SWAP):
        return False
    if not are_action_cards_unlocked(room):
        return False
    # In the final lap the card waits for the end-of-round action phase.
    if room.done_caller_id is not None:
        return False
    if level == BOT_EASY:
        return False  # easy never works its action cards out

    target = _best_action_target(room, bot)
    if target is None:
        return False

    my_sum = bot.hand_sum()
    my_cards = len(bot.hand)
    avg = _avg_unseen_value(room, bot)
    late = room.done_caller_id is not None or len(room.deck) <= LATE_ROUND_DECK_THRESHOLD

    if card == ACTION_SWAP:
        their_estimate = len(target.hand) * avg
        if level == BOT_MEDIUM:
            worth_it = (
                bot.has_duplicate()
                or len(target.hand) >= my_cards + 2
                or (room.done_caller_id is not None and len(target.hand) > my_cards)
                or (my_cards <= 3 and len(target.hand) >= 5)
            )
        elif room.done_caller_id is not None:
            # Final lap: whoever called Done is holding the hand to beat. Taking it is
            # worth more than any single draw, so this is the moment to spend the swap.
            worth_it = (
                target.id == room.done_caller_id
                and len(target.hand) >= 2
                and my_sum < their_estimate
            )
        else:
            # Hold the swap back for the final lap unless the hand is broken or dead.
            broken = bot.has_duplicate()
            dying = len(room.deck) <= 10 and my_sum < their_estimate - 4
            worth_it = (broken or dying) and len(target.hand) >= max(2, my_cards - 1)
        if worth_it:
            play_action_card(room, bot.id, target.id, rng=rand)
            return True
        return False

    # Thief: adds a random card to the hand with no duplicate rule, so a repeat
    # would leave the hand invalid at scoring time. Only take the risk with room
    # to spare and when one more card is actually worth having.
    if bot.has_duplicate():
        return False
    p_repeat = _bust_probability(room, bot)
    if level == BOT_MEDIUM:
        worth_it = room.done_caller_id is not None or len(target.hand) >= 5 or my_cards <= 5
    elif room.done_caller_id is not None:
        # Final lap: every card taken from the caller is worth double, it gains me a
        # card and costs them one.
        worth_it = target.id == room.done_caller_id and my_cards >= 2 and p_repeat <= 0.6
    else:
        worth_it = (
            (late or my_cards <= 4)
            and my_cards >= 3
            and my_cards < TARGET_HAND_SIZE
            and p_repeat <= 0.45
        )
    if worth_it:
        play_action_card(room, bot.id, target.id, rng=rand)
        return True
    return False


def _bot_should_draw(room: Room, bot: Player, level: str, rand: Any) -> bool:
    if not room.deck:
        return False
    if len(bot.hand) >= TARGET_HAND_SIZE:
        # A full hand is done drawing: press Done or pass.
        return False

    p_bust = _bust_probability(room, bot)

    if level == BOT_EASY:
        # No risk maths at all: it just keeps drawing, with the odd pointless pass.
        if bot.fax_remaining() > 0 and rand.random() < 0.15:
            return False
        return True

    if level == BOT_MEDIUM:
        max_other = max((len(p.hand) for p in room.players if p.id != bot.id), default=0)
        if room.done_caller_id is not None:
            return (len(bot.hand) < max_other and p_bust < 0.62) or p_bust < 0.35
        if len(bot.hand) < 4 and p_bust < 0.55:
            return True
        return p_bust < 0.42

    # Hard: weigh the card it stands to gain against the hand it could lose.
    gain = _expected_draw_gain(room, bot)
    hand_sum = bot.hand_sum()
    in_final_lap = room.done_caller_id is not None and room.done_caller_id != bot.id

    if in_final_lap:
        # Passing hands the round away, and a bust costs the same as passing.
        return p_bust < (HARD_FINAL_DRAW_P if bot.duplicate_shield else HARD_FINAL_DRAW_P - 0.08)

    if bot.duplicate_shield:
        # The shield eats the first repeat: the hand survives, only the turn is lost.
        return p_bust < HARD_SHIELD_DRAW_P

    if hand_sum <= 0:
        return p_bust < 0.55
    if gain <= 0:
        return p_bust < 0.1

    break_even = gain / (gain + hand_sum)
    if hand_sum < _opponent_reach(room, bot) - 6:
        break_even *= HARD_BEHIND_MULT  # it needs the cards, not a safe pass
    return p_bust < min(HARD_BREAK_EVEN_CAP, max(0.12, break_even))


def _bot_pass(room: Room, bot: Player) -> None:
    if bot.fax_remaining() > 0 or not room.deck or len(bot.hand) >= TARGET_HAND_SIZE:
        pass_fax(room, bot.id)
    else:
        draw_card(room, bot.id)


def _bot_final_action(room: Room, bot: Player, level: str, rand: Any) -> None:
    """What a bot does with its held action card in the end-of-round action phase."""
    card = bot.action_card
    if level == BOT_EASY or card not in (ACTION_THIEF, ACTION_SWAP):
        skip_final_action(room, bot.id)
        return

    target = _best_action_target(room, bot)
    if target is None:
        skip_final_action(room, bot.id)
        return

    my_sum = bot.hand_sum()
    my_cards = len(bot.hand)
    avg = _avg_unseen_value(room, bot)
    their_estimate = len(target.hand) * avg
    is_caller = target.id == room.done_caller_id

    if card == ACTION_SWAP:
        # Swapping takes their whole hand. Against the Done caller that is the hand
        # that was about to beat us, so it is almost always worth it when we are behind.
        if is_caller and (my_sum < their_estimate or len(target.hand) >= my_cards):
            play_final_action(room, bot.id, target.id, rng=rand)
            return
        if level == BOT_HARD:
            worth_it = (bot.has_duplicate() or my_sum < their_estimate - 6) and len(target.hand) >= 2
        else:
            worth_it = bot.has_duplicate() or len(target.hand) >= my_cards + 2
        if worth_it:
            play_final_action(room, bot.id, target.id, rng=rand)
            return
        skip_final_action(room, bot.id)
        return

    # Thief: the stolen card lands in the hand with no duplicate rule, so a repeat
    # would make the whole hand invalid at scoring. Only risk it with room to spare.
    p_repeat = _bust_probability(room, bot)
    if level == BOT_HARD:
        worth_it = (
            not bot.has_duplicate()
            and my_cards < TARGET_HAND_SIZE
            and (is_caller or len(target.hand) >= my_cards)
            and p_repeat <= 0.34
        )
    else:
        worth_it = not bot.has_duplicate() and my_cards < TARGET_HAND_SIZE and p_repeat <= 0.5
    if worth_it:
        play_final_action(room, bot.id, target.id, rng=rand)
        return
    skip_final_action(room, bot.id)


def execute_bot_step(room: Room, rng: Optional[random.Random] = None) -> bool:
    """Execute one action for the current player if they are a bot. Returns True if acted."""
    if room.phase != "playing":
        return False

    rand = rng or random

    # End-of-round action phase: the bot whose decision is due uses or skips its card.
    if room.action_phase_active:
        actor = action_phase_actor(room)
        if actor is None or not actor.is_bot:
            return False
        _bot_final_action(room, actor, _bot_level(room, actor), rand)
        return True

    bot = room.current_player()
    if bot is None or not bot.is_bot:
        return False

    level = _bot_level(room, bot)

    # 0. A pending action-card choice must be settled before anything else.
    if room.pending_action_choice:
        pending = room.pending_action_choice
        if level == BOT_EASY:
            keep = "held"
        else:
            keep = (
                "new"
                if _action_card_value(room, bot, pending["drawn"])
                > _action_card_value(room, bot, pending["held"])
                else "held"
            )
        resolve_action_choice(room, bot.id, keep)
        return True

    # 1. Just drew the card that makes it Done-ready: call it or end the turn.
    if room.awaiting_post_draw_done_choice:
        if _bot_should_declare_done(room, bot, level):
            declare_done(room, bot.id)
            return True
        pass_fax(room, bot.id)
        return True

    # 1b. Final lap: join the showdown when this hand should beat the pressers.
    # Pressing freezes the hand and ends the turn, so nothing else happens here.
    if _bot_should_counter_done(room, bot, level):
        declare_done(room, bot.id)
        return True

    # 2. Already holding a Done-able hand at the start of its turn.
    if _bot_should_declare_done(room, bot, level):
        declare_done(room, bot.id)
        return True

    # 3. Action cards: play one if it pays, then keep the turn going.
    if _bot_try_action(room, bot, level, rand):
        if _bot_should_declare_done(room, bot, level):
            declare_done(room, bot.id)
            return True

    # 4. Draw or pass.
    if _bot_should_draw(room, bot, level, rand):
        draw_card(room, bot.id)
        return True
    _bot_pass(room, bot)
    return True

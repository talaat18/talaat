(() => {
  "use strict";

  const SESSION_KEY = "talaat_session_v1";
  // The seat token rides in the URL as well as in sessionStorage, so a tab that
  // died (or a fresh tab opened on the same link) comes straight back to its seat.
  const SEAT_PARAM = "seat";
  // Mirrors NEXT_ROUND_FALLBACK_SECONDS in the engine: how long the table waits
  // for the host before anybody may deal the next round or start a new match.
  const NEXT_ROUND_GRACE = 10;

  const ACTION_LABELS = {
    thief: "الحرامي",
    swap: "التبديل",
    shield: "الحماية",
  };

  const ACTION_ICONS = { thief: "🕵️", swap: "🔄", shield: "🛡️" };

  // How long a drawn card stays in front of its owner, and how long everyone
  // else watches that player's card back travel before the turn moves on.
  const REVEAL_MS = 1000;
  const OPPONENT_DRAW_HOLD_MS = 1000;

  // Inline SVG art so the action cards stay sharp at any size with no assets.
  const ACTION_ART = {
    thief: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M32 5c-11.5 0-20 8.5-20 20v11c0 12.5 8.5 23 20 23s20-10.5 20-23V25C52 13.5 43.5 5 32 5z" fill="#0b1030" stroke="#e879f9" stroke-width="2.6"/>
      <path d="M13 27c5-4 10-5 19-5s14 1 19 5" stroke="#e879f9" stroke-width="2" opacity=".55" fill="none"/>
      <ellipse cx="24" cy="33" rx="5.2" ry="3.4" fill="#f5d0fe"/>
      <ellipse cx="40" cy="33" rx="5.2" ry="3.4" fill="#f5d0fe"/>
      <circle cx="24" cy="33" r="1.7" fill="#4c1d95"/>
      <circle cx="40" cy="33" r="1.7" fill="#4c1d95"/>
      <rect x="23" y="42" width="18" height="15" rx="3" fill="#fdf4ff" stroke="#c026d3" stroke-width="2"/>
      <path d="M27 50h10" stroke="#c026d3" stroke-width="2" stroke-linecap="round"/>
    </svg>`,
    swap: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M10 24h30" stroke="#f4e3b2" stroke-width="5" stroke-linecap="round" fill="none"/>
      <path d="M34 14l12 10-12 10" stroke="#f4e3b2" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      <path d="M54 40H24" stroke="#e8cf8a" stroke-width="5" stroke-linecap="round" fill="none"/>
      <path d="M30 50L18 40l12-10" stroke="#e8cf8a" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
    </svg>`,
    shield: `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M32 5l21 7.5V30c0 13.5-9 23.5-21 29C20 53.5 11 43.5 11 30V12.5L32 5z" fill="#053b2c" stroke="#6ee7b7" stroke-width="2.6"/>
      <path d="M32 11.5l15 5.4V30c0 10.4-6.2 18.2-15 23-8.8-4.8-15-12.6-15-23V16.9l15-5.4z" fill="#10b981" opacity=".5"/>
      <path d="M23.5 31.5l6.2 6.2L41 24.6" stroke="#ecfdf5" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
    </svg>`,
  };

  const ACTION_DESCS = {
    thief: "اسرق ورقة من لاعب تختاره",
    swap: "بدّل ورقك كله مع لاعب",
    shield: "تحميك من الحرامي",
  };


  // One place for the motion timings so every effect can be slowed together.
  const FX = {
    fly: 1050,        // deck -> hand, hand -> discard, seat -> seat
    flyFast: 620,     // short hops inside your own hand
    flipIn: 1100,     // a freshly drawn number card turning face up
    bustStagger: 200, // gap between the cards of a busted hand
    swapGap: 330,     // gap between the two halves of an action swap
    confetti: 1250,
  };

  const PERIMETER_SLOTS = {
    1: ["tc"],
    2: ["tr", "tl"],
    3: ["mr", "tc", "ml"],
    4: ["mr", "tr", "tl", "ml"],
    5: ["mr", "tr", "tc", "tl", "ml"],
    6: ["br", "mr", "tr", "tl", "ml", "bl"],
    7: ["br", "mr", "tr", "tc", "tl", "ml", "bl"],
  };

  const state = {
    roomCode: null,
    playerId: null,
    playerToken: null,
    room: null,
    eventSource: null,
    soundEnabled: true,
    busy: false,
    lastLogIdSeen: 0,
    lastActionKey: null,
    opponentDraw: null,
    lastEventIdSeen: 0,
    lastHandLength: 0,
    flipNewestCard: false,
    // The 1-12 discard tracker eats a phone screen, so it starts folded there and
    // the hand stays visible without scrolling. The 📊 تتبع button opens it.
    trackerVisible: false,
    // On a phone the round log takes a full screen below the table, so it starts
    // collapsed there; the top-bar toggle opens it. Desktop keeps it visible.
    sidebarVisible: false,
    turnDeadlineMs: 0,
    lastTimerBeepSec: -1,
    audioCtx: null,
    // «طلعت!» voice: which room the presser list belongs to, and which presses
    // this device has already voiced out loud.
    voiceRoom: null,
    voicePressers: [],
    // The turn nudge fires on the transition into my turn, not on every tick.
    lastMyTurn: false,
    myTurnAlertUntil: 0,
    // When anybody else may take over the deal (0 = not waiting on anyone).
    roundGraceUntilMs: 0,
  };

  const $ = (id) => document.getElementById(id);

  // --- «طلعت!» voice ---
  // The joke only lands if the phone actually says it, and plenty of phones ship
  // with no Arabic TTS voice. So: speak with an ar-EG voice when the device has
  // one, otherwise play the bundled Egyptian-Arabic clip. Either way the sound is
  // a bonus: a blocked voice or a blocked autoplay never blocks the press itself.
  const TALAAT_VOICE = {
    call:
      "data:audio/mpeg;base64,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",
    challenge:
      "data:audio/mpeg;base64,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",
  };
  const TALAAT_WORDS = { call: "طلعت", challenge: "وأنا كمان، طلعت" };
  let talaatVoiceEl = null;

  function talaatArabicVoice() {
    try {
      const voices = window.speechSynthesis.getVoices() || [];
      return (
        voices.find((v) => /^ar[-_]?eg/i.test(v.lang || "")) ||
        voices.find((v) => /^ar/i.test(v.lang || "")) ||
        null
      );
    } catch (_) {
      return null;
    }
  }

  function playTalaatVoice(kind) {
    const which = kind === "challenge" ? "challenge" : "call";
    // A real Arabic voice on the device gets the spoken word; everything else
    // gets the clip. Never both, so the table never hears it twice.
    if (talaatArabicVoice()) speakTalaat(which);
    else playTalaatClip(which);
  }

  function playTalaatClip(which) {
    try {
      if (talaatVoiceEl) {
        talaatVoiceEl.pause();
        talaatVoiceEl = null;
      }
      const el = new Audio(TALAAT_VOICE[which]);
      talaatVoiceEl = el;
      el.volume = 1;
      const played = el.play();
      // Autoplay blocked before the first gesture, or the codec is missing: try
      // the device voice instead, and stay quiet rather than throw.
      if (played && typeof played.catch === "function") {
        played.catch(() => speakTalaat(which, true));
      }
    } catch (_) {
      speakTalaat(which, true);
    }
  }

  function speakTalaat(which, allowBareLang) {
    try {
      if (!("speechSynthesis" in window)) return;
      const voice = talaatArabicVoice();
      if (!voice && !allowBareLang) return;
      const utter = new SpeechSynthesisUtterance(TALAAT_WORDS[which]);
      if (voice) {
        utter.voice = voice;
        utter.lang = voice.lang || "ar-EG";
      } else {
        utter.lang = "ar";
      }
      utter.rate = 1;
      utter.pitch = 1;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utter);
    } catch (_) {
      /* sound is a bonus, never a blocker */
    }
  }

  // Some browsers fill the voice list asynchronously; asking once early is enough
  // to have it warm by the first press.
  try {
    if ("speechSynthesis" in window) window.speechSynthesis.getVoices();
  } catch (_) {}


  function showToast(message, type = "info") {
    const container = $("toastContainer");
    const el = document.createElement("div");
    el.className = `toast ${type === "error" ? "toast-error" : type === "success" ? "toast-success" : ""}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  // --- Your own sound files (optional) ---
  // Drop audio into the repo at static/sounds/ and it replaces the built-in tone:
  //   static/sounds/draw.mp3  (.ogg / .wav also work) -> plays whenever a card is drawn
  //   static/sounds/done.mp3  (.ogg / .wav also work) -> plays when someone calls Done
  // Nothing else to change. If a file is missing, the tone below plays as before.
  const CUSTOM_SFX = {
    draw: ["static/sounds/draw.mp3", "static/sounds/draw.ogg", "static/sounds/draw.wav"],
    done: ["static/sounds/done.mp3", "static/sounds/done.ogg", "static/sounds/done.wav"],
  };
  const customSfx = {};

  function probeCustomSfx(name) {
    const list = CUSTOM_SFX[name] || [];
    const entry = { ready: false, audio: null };
    customSfx[name] = entry;
    let i = 0;
    const tryNext = () => {
      if (i >= list.length) return;
      const audio = new Audio();
      audio.preload = "auto";
      audio.addEventListener("canplaythrough", () => {
        entry.ready = true;
        entry.audio = audio;
      }, { once: true });
      audio.addEventListener("error", () => {
        tryNext();
      }, { once: true });
      audio.src = list[i];
      i += 1;
      audio.load();
    };
    tryNext();
  }

  function probeAllCustomSfx() {
    Object.keys(CUSTOM_SFX).forEach(probeCustomSfx);
  }

  function playCustomSfx(name) {
    if (!state.soundEnabled) return false;
    const entry = customSfx[name];
    if (!entry || !entry.ready || !entry.audio) return false;
    try {
      entry.audio.currentTime = 0;
    } catch (_) {
      /* not seekable yet */
    }
    entry.audio.play().catch(() => {});
    return true;
  }

  // --- Synthesized Web Audio SFX Engine (Card Draw, Bust/Lose, Fax, Action, Done, Win) ---
  function ensureAudioCtx() {
    if (!state.soundEnabled) return null;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!state.audioCtx) state.audioCtx = new AudioCtx();
      if (state.audioCtx.state === "suspended") {
        state.audioCtx.resume().catch(() => {});
      }
      return state.audioCtx;
    } catch (_) {
      return null;
    }
  }

  function playNoiseSweep(duration, startHz, endHz, peakGain = 0.16, delay = 0) {
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    const t0 = ctx.currentTime + delay;
    const sampleCount = Math.max(1, Math.floor(ctx.sampleRate * duration));
    const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / sampleCount);
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.Q.value = 1.6;
    filter.frequency.setValueAtTime(startHz, t0);
    filter.frequency.exponentialRampToValueAtTime(Math.max(80, endHz), t0 + duration);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, t0);
    gain.gain.linearRampToValueAtTime(peakGain, t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + duration);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(t0);
  }

  function playNote(freqStart, freqEnd, duration, type = "sine", peakGain = 0.08, delay = 0) {
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqStart, t0);
    if (freqEnd && freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), t0 + duration);
    }
    gain.gain.setValueAtTime(0.001, t0);
    gain.gain.linearRampToValueAtTime(peakGain, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  // iOS/Safari only opens audio output inside a real gesture, and re-suspends it
  // after a while, so this runs on every tap instead of once.
  function unlockAudio() {
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    try {
      // A silent one-sample tick is what actually flips Safari out of suspended.
      const buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      src.start(0);
    } catch (_) {
      /* nothing else to do */
    }
  }

  function sfxCardDraw(isSelf) {
    if (playCustomSfx("draw")) return; // your own draw sound wins
    // Paper sliding off the deck: a soft wide sweep, the corner catching, then the snap.
    playNoiseSweep(0.34, 1400, 3600, 0.17, 0);
    playNoiseSweep(0.2, 2800, 800, 0.13, 0.16);
    playNote(230, 130, 0.1, "triangle", 0.05, 0.02);
    if (isSelf) {
      // Bright flip pop when the card turns face up in your hand
      playNote(560, 840, 0.14, "sine", 0.055, 0.3);
    }
  }

  function sfxActionCardPickup(isSelf) {
    sfxCardDraw(isSelf);
    playNote(700, 1050, 0.18, "triangle", 0.07, 0.16);
  }

  function sfxActionChoicePrompt() {
    playNote(520, 520, 0.11, "sine", 0.07, 0);
    playNote(700, 700, 0.11, "sine", 0.07, 0.13);
    playNote(900, 900, 0.16, "sine", 0.07, 0.26);
  }

  function sfxActionSwap() {
    playNoiseSweep(0.24, 800, 2600, 0.16, 0);
    playNote(420, 860, 0.2, "triangle", 0.09, 0.08);
    playNoiseSweep(0.26, 2400, 620, 0.14, 0.26);
    playNote(300, 180, 0.18, "triangle", 0.06, 0.34);
  }

  function sfxCardBust(isSelf) {
    // Unmistakable duplicate bust: cards scattering + descending arcade loss slide
    playNoiseSweep(0.12, 1800, 420, 0.25, 0);
    playNoiseSweep(0.14, 1400, 320, 0.2, 0.08);
    const vol = isSelf ? 0.11 : 0.07;
    playNote(400, 290, 0.13, "sawtooth", vol, 0.02);
    playNote(290, 200, 0.14, "sawtooth", vol, 0.14);
    playNote(195, 105, 0.26, "sawtooth", vol * 1.1, 0.26);
  }

  function sfxFax() {
    playNote(310, 240, 0.06, "triangle", 0.06, 0);
    playNote(240, 200, 0.06, "triangle", 0.04, 0.07);
  }

  function sfxAction(type) {
    if (type === "thief") {
      playNoiseSweep(0.08, 1200, 2600, 0.18, 0);
      playNote(480, 880, 0.12, "triangle", 0.08, 0.02);
    } else if (type === "thief_reflected") {
      // Shield metallic clang + bounce
      playNote(920, 920, 0.18, "triangle", 0.1, 0);
      playNote(1380, 1380, 0.22, "sine", 0.08, 0.02);
      playNoiseSweep(0.1, 2400, 900, 0.16, 0.06);
    } else if (type === "swap") {
      playNoiseSweep(0.1, 900, 2400, 0.18, 0);
      playNoiseSweep(0.1, 2400, 900, 0.18, 0.09);
      playNote(520, 780, 0.12, "sine", 0.07, 0.03);
    }
  }

  function sfxDone() {
    if (playCustomSfx("done")) return; // your own Done sound wins
    [523, 659, 784, 1046].forEach((hz, idx) => {
      playNote(hz, hz, 0.16, "triangle", 0.08, idx * 0.065);
    });
  }

  // Done siren: everyone at the table should hear that someone called it.
  function sfxAlarm() {
    for (let round = 0; round < 2; round++) {
      const at = round * 0.36;
      playNote(660, 990, 0.18, "square", 0.07, at);
      playNote(990, 660, 0.18, "square", 0.07, at + 0.18);
    }
    playNote(330, 330, 0.5, "sawtooth", 0.035, 0.04);
  }

  function sfxShieldSave() {
    playNote(660, 880, 0.14, "sine", 0.09, 0);
    playNote(880, 1320, 0.2, "triangle", 0.08, 0.06);
  }

  function sfxWin() {
    [523, 659, 784, 1046, 1318].forEach((hz, idx) => {
      playNote(hz, hz, 0.22, "triangle", 0.09, idx * 0.08);
    });
  }

  function saveSession() {
    if (state.roomCode && state.playerId && state.playerToken) {
      sessionStorage.setItem(
        SESSION_KEY,
        JSON.stringify({
          roomCode: state.roomCode,
          playerId: state.playerId,
          playerToken: state.playerToken,
        })
      );
    } else {
      sessionStorage.removeItem(SESSION_KEY);
    }
    syncSeatUrl();
  }

  // The seat link is this player's own: room, player id and token in one param.
  function syncSeatUrl() {
    try {
      const url = new URL(window.location.href);
      if (state.roomCode && state.playerId && state.playerToken) {
        url.searchParams.set(SEAT_PARAM, `${state.roomCode}:${state.playerId}:${state.playerToken}`);
        url.searchParams.delete("room");
      } else {
        url.searchParams.delete(SEAT_PARAM);
      }
      const next = `${url.pathname}${url.search}`;
      if (next !== `${window.location.pathname}${window.location.search}`) {
        window.history.replaceState(null, "", next);
      }
    } catch (_) {
      /* the URL is a convenience; the session in storage still works */
    }
  }

  function parseSeatParam() {
    try {
      const raw = new URLSearchParams(window.location.search).get(SEAT_PARAM);
      if (!raw) return null;
      const parts = raw.split(":");
      if (parts.length !== 3) return null;
      const [roomCode, playerId, playerToken] = parts;
      if (!roomCode || !playerId || !playerToken) return null;
      return { roomCode: roomCode.toUpperCase(), playerId, playerToken };
    } catch (_) {
      return null;
    }
  }

  function loadSession() {
    // A seat link wins: it is how a restored or brand new tab finds its own seat.
    const fromUrl = parseSeatParam();
    if (fromUrl) return fromUrl;
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function clearSession() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    state.roomCode = null;
    state.playerId = null;
    state.playerToken = null;
    state.room = null;
    state.lastLogIdSeen = 0;
    state.lastEventIdSeen = 0;
    state.lastHandLength = 0;
    saveSession();
    render();
  }

  async function apiFetch(path, options = {}) {
    const headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
    if (state.playerToken) {
      headers["X-Player-Token"] = state.playerToken;
    }
    const resp = await fetch(path, Object.assign({}, options, { headers }));
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || "حدث خطأ غير متوقع.");
    }
    return data;
  }

  async function resyncRoom() {
    if (!state.roomCode || !state.playerToken) return;
    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(state.roomCode)}`);
      if (data && data.room) applyRoomState(data.room);
    } catch (_) {
      // The stream will retry on its own; a failed resync is not worth a toast.
    }
  }

  function connectStream() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    if (!state.roomCode || !state.playerToken) return;

    const url = `/api/rooms/${encodeURIComponent(state.roomCode)}/events?token=${encodeURIComponent(state.playerToken)}`;
    const es = new EventSource(url);
    es.addEventListener("state", (ev) => {
      try {
        applyRoomState(JSON.parse(ev.data));
      } catch (_) {
        // Ignore malformed SSE payload
      }
    });
    es.onerror = () => {
      // The browser retries the stream by itself, but a dropped connection can
      // leave the board on a stale state, so pull a fresh snapshot too.
      resyncRoom();
    };
    state.eventSource = es;
  }

  function applyRoomState(roomData) {
    const prevPhase = state.room ? state.room.phase : null;
    const prevViewer = getViewer();
    const prevCount = prevViewer && prevViewer.hand ? prevViewer.hand.length : 0;

    state.room = roomData;
    const newViewer = getViewer();
    const newCount = newViewer && newViewer.hand ? newViewer.hand.length : 0;
    state.flipNewestCard =
      roomData.phase === "playing" &&
      roomData.last_event &&
      roomData.last_event.type === "draw" &&
      roomData.last_event.actor_id === state.playerId &&
      newCount > prevCount;

    if (roomData.logs && roomData.logs.length > 0) {
      const newest = roomData.logs[roomData.logs.length - 1];
      if (state.lastLogIdSeen && newest.id > state.lastLogIdSeen) {
        if (newest.kind === "win") sfxWin();
        else if (newest.kind === "done") sfxAlarm();
      }
      state.lastLogIdSeen = newest.id;
    }

    if (roomData.phase !== "playing") {
      $("targetModal").classList.add("hidden");
      const thiefModal = $("thiefPickModal");
      if (thiefModal) thiefModal.classList.add("hidden");
    }

    if (prevPhase !== "playing" && roomData.phase === "playing") {
      $("roundResultModal").classList.add("hidden");
    }

    state.turnDeadlineMs =
      roomData.phase === "playing"
        ? Date.now() + Number(roomData.turn_seconds_remaining || 0) * 1000
        : 0;
    state.lastTimerBeepSec = -1;
    // Measured against this device's clock so a phone with the wrong time still
    // sees the same takeover window as everybody else.
    const graceLeft = Math.max(
      0,
      NEXT_ROUND_GRACE - (Number(roomData.server_now || 0) - Number(roomData.round_finished_at || 0))
    );
    state.roundGraceUntilMs = Number(roomData.round_finished_at || 0) > 0
      ? Date.now() + graceLeft * 1000
      : 0;

    render();
    updateTurnTimerUI();

    if (roomData.last_event && roomData.last_event.id > state.lastEventIdSeen) {
      const isInitialLoad = state.lastEventIdSeen === 0 && prevPhase === null;
      state.lastEventIdSeen = roomData.last_event.id;
      if (!isInitialLoad) {
        const ev = roomData.last_event;
        const isSelf = ev.actor_id === state.playerId;
        if (ev.type === "draw") sfxCardDraw(isSelf);
        else if (ev.type === "action_drawn") sfxActionCardPickup(isSelf);
        else if (ev.type === "action_choice") sfxActionChoicePrompt();
        else if (ev.type === "action_choice_made") sfxActionSwap();
        else if (ev.type === "bust") sfxCardBust(isSelf);
        else if (ev.type === "shield_save") sfxShieldSave();
        else if (ev.type === "fax") sfxFax();
        else if (ev.type === "done") sfxDone();
        else if (ev.type === "reaction") floatReaction(ev);
        else if (ev.type === "thief" || ev.type === "thief_reflected" || ev.type === "swap") {
          sfxAction(ev.type);
        }
        if (roomData.phase === "playing") {
          requestAnimationFrame(() => triggerEventAnimation(ev));
        }
      }
    }
  }

  // --- Animation Helpers ---
  function getActorTargetEl(playerId) {
    if (playerId === state.playerId) {
      return $("myCardsContainer");
    }
    return document.querySelector(`[data-player-id="${playerId}"]`);
  }

  function centerOf(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  function spawnFlyingCard(fromEl, toEl, options = {}) {
    const start = centerOf(fromEl);
    const end = centerOf(toEl);
    if (!start || !end) return;

    const dur = options.duration || FX.fly;
    const fx = $("fxLayer");
    const card = document.createElement("div");
    if (options.num) {
      card.className = `fx-card card-num-${options.num}`;
      card.textContent = String(options.num);
    } else if (options.action) {
      card.className = `fx-card fx-card-action action-${options.action}`;
      card.textContent = ACTION_ICONS[options.action] || "⚡";
    } else {
      card.className = "fx-card fx-card-back";
    }

    card.style.left = `${start.x - 34}px`;
    card.style.top = `${start.y - 48}px`;
    card.style.transition = `transform ${dur}ms cubic-bezier(0.2, 0.85, 0.3, 1), opacity 240ms ease`;
    card.style.transform = `translate(0px, 0px) scale(${options.startScale || 0.85}) rotate(${options.startRot || 0}deg)`;
    fx.appendChild(card);

    const dx = end.x - start.x;
    const dy = end.y - start.y;

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        card.style.transform = `translate(${dx}px, ${dy}px) scale(${options.endScale || 1.02}) rotate(${options.endRot || 10}deg)`;
        card.style.opacity = "0.96";
      });
    });

    setTimeout(() => {
      card.style.opacity = "0";
      if (options.bounceDiscard) {
        const pile = $("discardPileVisual");
        if (pile) {
          pile.classList.remove("discard-impact");
          void pile.offsetWidth;
          pile.classList.add("discard-impact");
        }
      }
    }, Math.max(120, dur - 210));

    setTimeout(() => card.remove(), dur + 80);
  }

  function spawnShieldPulse(targetEl) {
    const pos = centerOf(targetEl);
    if (!pos) return;
    const ring = document.createElement("div");
    ring.className = "fx-shield-pulse";
    ring.style.left = `${pos.x}px`;
    ring.style.top = `${pos.y}px`;
    $("fxLayer").appendChild(ring);
    setTimeout(() => ring.remove(), 1000);
  }

  function spawnConfettiBurst(targetEl) {
    const pos = centerOf(targetEl);
    if (!pos) return;
    const colors = ["#fbbf24", "#10b981", "#0ea5e9", "#ec4899", "#8b5cf6", "#ef4444"];
    const fx = $("fxLayer");
    for (let i = 0; i < 18; i++) {
      const piece = document.createElement("div");
      piece.className = "fx-confetti";
      piece.style.background = colors[i % colors.length];
      piece.style.left = `${pos.x}px`;
      piece.style.top = `${pos.y}px`;
      fx.appendChild(piece);

      const angle = (Math.PI * 2 * i) / 18;
      const dist = 65 + Math.random() * 70;
      const tx = Math.cos(angle) * dist;
      const ty = Math.sin(angle) * dist - 20;
      const rot = Math.round(Math.random() * 360);

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          piece.style.transform = `translate(${tx}px, ${ty}px) rotate(${rot}deg)`;
          piece.style.opacity = "0";
        });
      });
      setTimeout(() => piece.remove(), FX.confetti + 120);
    }
  }

  let drawRevealTimer = null;

  function hideDrawReveal() {
    const wrap = $("drawReveal");
    if (!wrap) return;
    wrap.classList.remove("is-on");
    setTimeout(() => wrap.classList.add("hidden"), 200);
  }

  // Holds the card the player just drew on screen, big, for three seconds.
  function showDrawReveal(kind, payload, variant) {
    const wrap = $("drawReveal");
    const cardEl = $("drawRevealCard");
    const labelEl = $("drawRevealLabel");
    if (!wrap || !cardEl || !labelEl) return;

    wrap.classList.remove("hidden", "is-bust");
    cardEl.className = "draw-reveal-card";
    cardEl.textContent = "";

    if (kind === "action") {
      cardEl.classList.add("is-action", `action-${payload}`);
      cardEl.innerHTML =
        `<div class="dr-art">${ACTION_ART[payload] || ACTION_ICONS[payload] || "⚡"}</div>` +
        `<div class="dr-bar"><strong>${ACTION_LABELS[payload] || ""}</strong><small>${ACTION_DESCS[payload] || ""}</small></div>`;
      labelEl.textContent = "سحبت كرت أكشن";
    } else {
      const num = Number(payload);
      if (!num) return;
      cardEl.classList.add("is-num", `card-num-${num}`);
      const faceImg = document.createElement("img");
      faceImg.className = "card-face-img";
      faceImg.src = CARD_FACE_URL(num);
      faceImg.alt = String(num);
      faceImg.draggable = false;
      cardEl.appendChild(faceImg);
      if (variant === "bust") {
        wrap.classList.add("is-bust");
        labelEl.textContent = `سحبت ${num} تاني — مكرر! راحت كل ورقك`;
      } else if (variant === "shield") {
        labelEl.textContent = `سحبت ${num} تاني — الحماية أنقذتك`;
      } else {
        labelEl.textContent = `سحبت ${num}`;
      }
    }

    wrap.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => wrap.classList.add("is-on"));
    clearTimeout(drawRevealTimer);
    drawRevealTimer = setTimeout(hideDrawReveal, REVEAL_MS);
  }

  let opponentDrawTimer = null;

  function scheduleOpponentDrawRelease() {
    clearTimeout(opponentDrawTimer);
    if (!state.opponentDraw) return;
    const wait = Math.max(0, state.opponentDraw.until - Date.now()) + 40;
    opponentDrawTimer = setTimeout(() => {
      state.opponentDraw = null;
      render();
    }, wait);
  }

  // Someone else drew: show their card back and keep the turn where it was
  // until the animation has had its second.
  function startOpponentDrawHold(actorId) {
    const actor = state.room ? state.room.players.find((p) => p.id === actorId) : null;
    state.opponentDraw = {
      name: actor ? actor.name : "لاعب",
      until: Date.now() + OPPONENT_DRAW_HOLD_MS,
    };
    scheduleOpponentDrawRelease();
    render();
  }

  function triggerEventAnimation(ev) {
    const deckEl = $("deckClickTarget");
    const discardEl = $("discardCenterPile");

    const iAmActor = ev.actor_id === state.playerId;
    const viewer = getViewer();

    if (ev.type === "draw") {
      if (iAmActor && state.room && state.room.phase === "playing" && viewer && viewer.hand.length) {
        showDrawReveal("num", viewer.hand[viewer.hand.length - 1]);
      } else if (!iAmActor) {
        startOpponentDrawHold(ev.actor_id);
      }
      const targetEl = getActorTargetEl(ev.actor_id);
      spawnFlyingCard(deckEl, targetEl, {
        startScale: 0.95,
        endScale: 1.0,
        endRot: ev.actor_id === state.playerId ? 0 : 12,
      });
    } else if (ev.type === "bust") {
      if (iAmActor) {
        const cards = ev.cards || [];
        showDrawReveal("num", cards[cards.length - 1], "bust");
      }
      const actorEl = getActorTargetEl(ev.actor_id);
      if (actorEl) {
        actorEl.classList.remove("shake-bust");
        void actorEl.offsetWidth;
        actorEl.classList.add("shake-bust");
      }
      const cards = (ev.cards || []).slice(-4);
      if (cards.length === 0) {
        spawnFlyingCard(actorEl, discardEl, { endRot: -15, bounceDiscard: true });
      } else {
        cards.forEach((num, idx) => {
          setTimeout(() => {
            spawnFlyingCard(actorEl, discardEl, {
              num,
              startRot: (idx - 1) * 8,
              endRot: (idx - 2) * 14,
              bounceDiscard: idx === cards.length - 1,
            });
          }, 220 + idx * FX.bustStagger);
        });
      }
    } else if (ev.type === "thief") {
      const fromEl = getActorTargetEl(ev.target_id);
      const toEl = getActorTargetEl(ev.actor_id);
      spawnFlyingCard(fromEl, toEl, { endRot: -18 });
    } else if (ev.type === "thief_reflected") {
      const shieldEl = getActorTargetEl(ev.target_id);
      const attackerEl = getActorTargetEl(ev.actor_id);
      spawnShieldPulse(shieldEl);
      if (ev.stole_card) {
        setTimeout(() => {
          spawnFlyingCard(attackerEl, shieldEl, { endRot: 20 });
        }, 180);
      }
    } else if (ev.type === "swap") {
      const aEl = getActorTargetEl(ev.actor_id);
      const bEl = getActorTargetEl(ev.target_id);
      if (ev.pierced_shield) {
        spawnShieldPulse(bEl);
      }
      spawnFlyingCard(aEl, bEl, { startRot: -10, endRot: 18 });
      setTimeout(() => {
        spawnFlyingCard(bEl, aEl, { startRot: 10, endRot: -18 });
      }, FX.swapGap);
    } else if (ev.type === "action_drawn") {
      if (iAmActor && state.room && state.room.phase === "playing" && viewer && viewer.action_card) {
        showDrawReveal("action", viewer.action_card);
      }
      const targetEl =
        ev.actor_id === state.playerId ? $("myActionCardBox") : getActorTargetEl(ev.actor_id);
      spawnFlyingCard(deckEl, targetEl, { startRot: 14, endRot: -6, endScale: 0.94 });
    } else if (ev.type === "action_choice") {
      const newEl = $("actionChoiceNew");
      const heldEl = $("actionChoiceHeld");
      if (ev.actor_id === state.playerId && newEl && heldEl) {
        // The drawn card and the one already in hand meet face to face.
        spawnFlyingCard(deckEl, newEl, { startRot: 16, endRot: 0, endScale: 0.9, duration: FX.flyFast + 220 });
        spawnFlyingCard(deckEl, heldEl, { startRot: -16, endRot: 0, endScale: 0.9, duration: FX.flyFast + 220 });
        setTimeout(() => {
          const box = $("actionChoiceBox");
          if (box) {
            box.classList.remove("choice-pop");
            void box.offsetWidth;
            box.classList.add("choice-pop");
          }
        }, FX.flyFast + 120);
      } else {
        spawnFlyingCard(deckEl, getActorTargetEl(ev.actor_id), { endRot: 8 });
      }
    } else if (ev.type === "action_choice_made") {
      spawnFlyingCard($("myActionCardBox"), discardEl, {
        action: ev.discarded,
        endRot: 16,
        bounceDiscard: true,
      });
    } else if (ev.type === "shield_save") {
      if (iAmActor) showDrawReveal("num", ev.card, "shield");
      const actorEl = getActorTargetEl(ev.actor_id);
      spawnShieldPulse(ev.actor_id === state.playerId ? $("myHandPanel") : actorEl);
      setTimeout(() => {
        spawnFlyingCard(actorEl, discardEl, { num: ev.card, endRot: 14, bounceDiscard: true });
      }, 160);
    } else if (ev.type === "done") {
      const callerEl = ev.actor_id === state.playerId ? $("myHandPanel") : getActorTargetEl(ev.actor_id);
      spawnConfettiBurst(callerEl);
    }
  }

  function getViewer() {
    if (!state.room) return null;
    return state.room.players.find((p) => p.id === state.playerId) || null;
  }

  function syncSidebarVisibility() {
    const toggleBtn = $("toggleSidebarBtn");
    const gameWorkspace = $("gameWorkspace");
    const gameLogPanel = $("gameLogPanel");
    const lobbyLayout = document.querySelector(".lobby-layout");
    const lobbyLog = document.querySelector(".lobby-layout .log-panel");

    if (toggleBtn) {
      toggleBtn.classList.toggle("hidden", !state.room);
      toggleBtn.textContent = state.sidebarVisible ? "📜 إخفاء السجل" : "📜 إظهار السجل";
    }
    if (gameWorkspace && gameLogPanel) {
      gameLogPanel.classList.toggle("hidden", !state.sidebarVisible);
      gameWorkspace.classList.toggle("sidebar-collapsed", !state.sidebarVisible);
    }
    if (lobbyLayout && lobbyLog) {
      lobbyLog.classList.toggle("hidden", !state.sidebarVisible);
      lobbyLayout.classList.toggle("sidebar-collapsed", !state.sidebarVisible);
    }
  }

  // A short buzz where the browser has it. Never required, never awaited.
  function buzz(pattern) {
    try {
      if (navigator.vibrate) navigator.vibrate(pattern);
    } catch (_) {
      /* vibration is a bonus */
    }
  }

  function sfxMyTurnChime() {
    playNote(880, 880, 0.12, "triangle", 0.09, 0);
    playNote(1174, 1174, 0.16, "triangle", 0.09, 0.12);
    playNote(1568, 1568, 0.2, "triangle", 0.08, 0.26);
  }

  // Eight people holding phones go quiet between turns. When the clock becomes
  // yours, say so three ways: a chime, a buzz and a banner that moves.
  function nudgeMyTurn() {
    // Held in state, not on the element: the banner is re-rendered on every state
    // push, so a class added here would be wiped before anybody saw it.
    state.myTurnAlertUntil = Date.now() + 2200;
    const banner = $("turnBanner");
    if (banner) banner.classList.add("my-turn-alert");
    sfxMyTurnChime();
    buzz([55, 60, 55]);
  }

  // The host deals the next round or the next match, but a host whose phone died
  // must not lock the table: after the grace window anybody may, so the button is
  // shown to everyone and only held back for those few seconds.
  function syncResultFooterGate() {
    const modal = $("roundResultModal");
    const footer = $("resultModalFooter");
    if (!modal || !footer || modal.classList.contains("hidden") || !state.room) return;
    const btn = footer.querySelector("button[data-gate]");
    const note = $("resultGateNote");
    if (!btn) return;
    const me = state.room.players.find((p) => p.id === state.playerId);
    const isHost = Boolean(me && me.is_host);
    const left = state.roundGraceUntilMs
      ? Math.max(0, Math.ceil((state.roundGraceUntilMs - Date.now()) / 1000))
      : 0;
    if (isHost || left <= 0) {
      btn.disabled = false;
      if (note) note.textContent = isHost ? "" : "أي حد في الطاولة يقدر يبدأ — المنشئ مش موجود.";
    } else {
      btn.disabled = true;
      if (note) note.textContent = `استنى ${left} ثانية… وبعدها أي حد يقدر يبدأ.`;
    }
  }

  // Reactions float up from the seat of whoever sent them and clean themselves up.
  function floatReaction(ev) {
    try {
      const seat = ev.actor_id === state.playerId ? $("myHandPanel") : getActorTargetEl(ev.actor_id);
      const box = (seat || document.body).getBoundingClientRect();
      const el = document.createElement("div");
      el.className = "reaction-float";
      const face = document.createElement("span");
      face.textContent = ev.emoji || "🔥";
      el.appendChild(face);
      if (ev.actor_name) {
        const who = document.createElement("small");
        who.textContent = ev.actor_name;
        el.appendChild(who);
      }
      el.style.left = `${Math.round(box.left + box.width / 2)}px`;
      el.style.top = `${Math.round(box.top + box.height / 2)}px`;
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 1700);
    } catch (_) {
      /* a reaction is decoration: if it cannot draw, nothing happens */
    }
  }

  function wireReactions() {
    const row = $("reactionRow");
    if (!row) return;
    row.addEventListener("click", (event) => {
      const btn = event.target.closest(".reaction-btn");
      if (!btn || !state.roomCode || !state.playerToken) return;
      const emoji = btn.dataset.emoji;
      // Fire and forget. Nothing waits on this call and nothing is disabled, so a
      // bad socket can only cost the emoji, never a turn.
      fetch(`/api/rooms/${encodeURIComponent(state.roomCode)}/react`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Player-Token": state.playerToken },
        body: JSON.stringify({ emoji }),
      }).catch(() => {});
    });
  }

  function updateTurnTimerUI() {
    const badge = $("turnTimerBadge");
    if (!badge) return;
    if (!state.room || state.room.phase !== "playing" || !state.turnDeadlineMs) {
      badge.textContent = "⏱️ --";
      badge.className = "turn-timer-pill";
      state.lastMyTurn = false;
      return;
    }
    const secs = Math.max(0, Math.ceil((state.turnDeadlineMs - Date.now()) / 1000));
    badge.textContent = `⏱️ ${secs} ث`;
    const seatClock = document.querySelector(".seat-pill.active-turn .seat-clock");
    if (seatClock) seatClock.textContent = `${secs} ث`;
    const myClock = $("myTurnClock");
    if (myClock) {
      const myTurn = Boolean(state.room && state.room.is_viewer_turn);
      myClock.classList.toggle("hidden", !myTurn);
      if (myTurn) myClock.textContent = `${secs} ث`;
    }
    if (secs <= 5) {
      badge.className = "turn-timer-pill timer-danger";
    } else if (secs <= 10) {
      badge.className = "turn-timer-pill timer-warning";
    } else {
      badge.className = "turn-timer-pill";
    }

    const myTurnNow = Boolean(state.room && state.room.is_viewer_turn);
    if (myTurnNow && !state.lastMyTurn) {
      state.lastMyTurn = true;
      nudgeMyTurn();
    } else if (!myTurnNow) {
      state.lastMyTurn = false;
    }
    // Then a tick the table can hear at 10/5/3/2/1, sharper as it runs out.
    if (
      myTurnNow &&
      secs > 0 &&
      secs !== state.lastTimerBeepSec &&
      [10, 5, 3, 2, 1].includes(secs)
    ) {
      state.lastTimerBeepSec = secs;
      const urgent = secs <= 3;
      playNote(
        urgent ? 900 : 700,
        urgent ? 900 : 640,
        urgent ? 0.09 : 0.06,
        "sine",
        urgent ? 0.06 : 0.045,
        0
      );
      buzz(urgent ? [70, 45, 70] : [45]);
    }
  }

  // Target score is picked from three buttons instead of typed in.
  const TARGET_SCORE_KEY = "talaat_target_score_v1";

  function syncTargetChoice(value) {
    const group = $("targetChoice");
    const input = $("createTargetScore");
    if (!group || !input) return;
    const chosen = String(value);
    input.value = chosen;
    group.querySelectorAll(".target-choice-btn").forEach((btn) => {
      const on = btn.dataset.value === chosen;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-checked", on ? "true" : "false");
    });
    try {
      localStorage.setItem(TARGET_SCORE_KEY, chosen);
    } catch (_) {
      /* private mode */
    }
  }

  function wireTargetChoice() {
    const group = $("targetChoice");
    if (!group) return;
    group.addEventListener("click", (event) => {
      const btn = event.target.closest(".target-choice-btn");
      if (!btn) return;
      syncTargetChoice(btn.dataset.value);
    });
    let saved = "150";
    try {
      saved = localStorage.getItem(TARGET_SCORE_KEY) || "150";
    } catch (_) {
      /* private mode */
    }
    syncTargetChoice(["100", "150", "200"].includes(saved) ? saved : "150");
  }

  // Bot difficulty is picked when the room is created: easy, medium or hard.
  const BOT_LEVEL_KEY = "talaat_bot_level_v1";
  const BOT_LEVEL_LABELS = { easy: "سهل", medium: "متوسط", hard: "صعب" };

  function syncBotLevelChoice(value) {
    const group = $("botLevelChoice");
    const input = $("createBotLevel");
    if (!group || !input) return;
    const chosen = ["easy", "medium", "hard"].includes(String(value)) ? String(value) : "medium";
    input.value = chosen;
    group.querySelectorAll(".target-choice-btn").forEach((btn) => {
      const on = btn.dataset.value === chosen;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-checked", on ? "true" : "false");
    });
    try {
      localStorage.setItem(BOT_LEVEL_KEY, chosen);
    } catch (_) {
      /* private mode */
    }
  }

  function wireBotLevelChoice() {
    const group = $("botLevelChoice");
    if (!group) return;
    group.addEventListener("click", (event) => {
      const btn = event.target.closest(".target-choice-btn");
      if (!btn) return;
      syncBotLevelChoice(btn.dataset.value);
    });
    let saved = "medium";
    try {
      saved = localStorage.getItem(BOT_LEVEL_KEY) || "medium";
    } catch (_) {
      /* private mode */
    }
    syncBotLevelChoice(saved);
  }

  // Start screen: two big choices, each opening one short form, plus Settings.
  function showHomePanel(name) {
    const panels = { create: $("createPanel"), join: $("joinPanel"), settings: $("settingsPanel") };
    Object.keys(panels).forEach((key) => {
      if (panels[key]) panels[key].classList.toggle("hidden", key !== name);
    });
    document.querySelectorAll(".home-choice").forEach((btn) => {
      btn.classList.toggle("is-on", btn.dataset.panel === name);
    });
    const back = $("homeBackRow");
    if (back) back.classList.toggle("hidden", !name);
  }

  function wireHomeChoices() {
    document.querySelectorAll(".home-choice").forEach((btn) => {
      btn.addEventListener("click", () => showHomePanel(btn.dataset.panel));
    });
    const settingsBtn = $("settingsBtn");
    if (settingsBtn) settingsBtn.addEventListener("click", () => showHomePanel("settings"));
    const backBtn = $("homeBackBtn");
    if (backBtn) backBtn.addEventListener("click", () => showHomePanel(null));
    const soundBtn = $("settingsSoundBtn");
    if (soundBtn) soundBtn.addEventListener("click", () => $("soundToggleBtn").click());
    const rulesBtn = $("settingsRulesBtn");
    if (rulesBtn) rulesBtn.addEventListener("click", () => $("rulesBtn").click());

    // An invite link opens the join form straight away.
    const invite = new URLSearchParams(window.location.search).get("room");
    if (invite) showHomePanel("join");

    // Phone settings sheet: gear in the dock opens it, ✕ or the backdrop closes it.
    const gear = $("gameSettingsBtn");
    const sheet = $("gameSettingsSheet");
    if (gear && sheet) {
      gear.addEventListener("click", () => sheet.classList.remove("hidden"));
      const closeBtn = $("closeGameSettings");
      if (closeBtn) closeBtn.addEventListener("click", () => sheet.classList.add("hidden"));
      const backdrop = sheet.querySelector(".modal-backdrop");
      if (backdrop) backdrop.addEventListener("click", () => sheet.classList.add("hidden"));
    }
  }

  // On a phone the top bar (title, buttons, chips, turn banner) eats the board,
  // so all of it moves into a settings sheet and the board gets the height back.
  function syncMobileGameChrome() {
    const sheetBody = $("gameSettingsBody");
    const gear = $("gameSettingsBtn");
    if (!sheetBody || !gear) return;
    const chips = document.querySelector(".status-chips");
    const turnGroup = document.querySelector(".turn-status-group");
    const actions = document.querySelector(".topbar-actions");
    const statusBar = document.querySelector(".game-status-bar");
    const topbar = document.querySelector(".topbar");
    if (!chips || !turnGroup || !actions || !statusBar || !topbar) return;

    const mobile = window.matchMedia("(max-width: 430px)").matches;
    const inGame = document.body.classList.contains("in-game");
    const parked = chips.parentNode === sheetBody;

    if (mobile && inGame) {
      gear.classList.remove("hidden");
      if (!parked) {
        const statusLabel = document.createElement("div");
        statusLabel.className = "settings-sheet-label";
        statusLabel.textContent = "حالة الجولة";
        const controlsLabel = document.createElement("div");
        controlsLabel.className = "settings-sheet-label";
        controlsLabel.textContent = "التحكم";
        sheetBody.appendChild(statusLabel);
        sheetBody.appendChild(chips);
        sheetBody.appendChild(turnGroup);
        sheetBody.appendChild(controlsLabel);
        sheetBody.appendChild(actions);
      }
      return;
    }

    gear.classList.add("hidden");
    if (parked) {
      statusBar.appendChild(chips);
      statusBar.appendChild(turnGroup);
      topbar.appendChild(actions);
      sheetBody.innerHTML = "";
      $("gameSettingsSheet").classList.add("hidden");
    }
  }

  function render() {
    const homeEl = $("homeScreen");
    const lobbyEl = $("lobbyScreen");
    const gameEl = $("gameScreen");
    const leaveBtn = $("leaveSessionBtn");

    syncSidebarVisibility();

    // The play surface takes over the whole viewport (arcade shell, no page scroll).
    document.body.classList.toggle("in-game", !!state.room && state.room.phase !== "lobby");
    syncMobileGameChrome();

    if (!state.room) {
      homeEl.classList.remove("hidden");
      lobbyEl.classList.add("hidden");
      gameEl.classList.add("hidden");
      leaveBtn.classList.add("hidden");
      $("roundResultModal").classList.add("hidden");
      $("targetModal").classList.add("hidden");
      return;
    }

    leaveBtn.classList.remove("hidden");

    if (state.room.phase === "lobby") {
      homeEl.classList.add("hidden");
      lobbyEl.classList.remove("hidden");
      gameEl.classList.add("hidden");
      renderLobby();
    } else {
      homeEl.classList.add("hidden");
      lobbyEl.classList.add("hidden");
      gameEl.classList.remove("hidden");
      renderGame();
    }
  }

  function renderLobby() {
    const room = state.room;
    const isHost = room.host_id === state.playerId;

    $("lobbyRoomCode").textContent = room.code;
    $("lobbyPlayerCount").textContent = `${room.players.length} / ${room.max_players}`;
    $("lobbyTargetScore").textContent = String(room.target_score);
    $("lobbyActionMode").textContent = room.action_cards_always_unlocked
      ? "متاحة طوال الجولة"
      : "أواخر الجولة والحسم";
    const botLevel = BOT_LEVEL_LABELS[room.bot_difficulty] || BOT_LEVEL_LABELS.medium;
    if ($("lobbyBotLevel")) $("lobbyBotLevel").textContent = botLevel;

    const listEl = $("lobbyPlayersList");
    listEl.innerHTML = "";
    room.players.forEach((p) => {
      const card = document.createElement("div");
      card.className = `lobby-player-card ${p.id === state.playerId ? "is-self" : ""}`;

      const info = document.createElement("div");
      const nameRow = document.createElement("div");
      nameRow.className = "player-name-row";
      nameRow.textContent = p.name;

      if (p.is_host) {
        const b = document.createElement("span");
        b.className = "badge badge-gold";
        b.textContent = "المضيف";
        nameRow.appendChild(b);
      }
      if (p.is_bot) {
        const b = document.createElement("span");
        b.className = "badge badge-sky";
        b.textContent = "روبوت";
        nameRow.appendChild(b);
      }
      if (p.id === state.playerId) {
        const b = document.createElement("span");
        b.className = "badge badge-emerald";
        b.textContent = "أنت";
        nameRow.appendChild(b);
      }
      info.appendChild(nameRow);
      card.appendChild(info);

      if (isHost && !p.is_host) {
        const kickBtn = document.createElement("button");
        kickBtn.className = "btn btn-danger-soft btn-sm";
        kickBtn.type = "button";
        kickBtn.textContent = "إزالة";
        kickBtn.addEventListener("click", () => handleRemovePlayer(p.id));
        card.appendChild(kickBtn);
      }

      listEl.appendChild(card);
    });

    const hostCtrl = $("hostLobbyControls");
    const guestWait = $("guestLobbyWait");
    if (isHost) {
      hostCtrl.classList.remove("hidden");
      guestWait.classList.add("hidden");
      $("lobbyMaxPlayersSelect").value = String(room.max_players);
      if ($("lobbyBotLevelSelect")) {
        $("lobbyBotLevelSelect").value = room.bot_difficulty || "medium";
      }
      $("addBotBtn").disabled = room.players.length >= room.max_players;
      $("startGameBtn").disabled = room.players.length < 2;
    } else {
      hostCtrl.classList.add("hidden");
      guestWait.classList.remove("hidden");
      const guestStart = $("guestStartBtn");
      if (guestStart) {
        // The server decides whether this player may press it (the host, or a host
        // who has gone quiet); the button just has to be reachable.
        guestStart.classList.toggle("hidden", room.players.length < 2);
      }
    }

    renderLogList($("lobbyLogList"), room.logs);
  }

  // End-of-round action phase: once everyone has drawn their last card, each
  // player still holding a thief or a swap uses it or skips it, in turn order,
  // and the Done caller goes last. The server owns the order; this is the prompt.
  const PLAYABLE_ACTIONS = ["thief", "swap"];

  function viewerHoldsPlayableAction(viewer) {
    return Boolean(viewer && PLAYABLE_ACTIONS.includes(viewer.action_card));
  }

  function buildPromptCard(actionType) {
    const wrap = document.createElement("div");
    wrap.className = `act-card act-card--dock act-card--${actionType}`;
    const art = document.createElement("span");
    art.className = "act-card-art";
    art.innerHTML = ACTION_ART[actionType] || ACTION_ICONS[actionType] || "⚡";
    const name = document.createElement("span");
    name.className = "act-card-name";
    name.textContent = ACTION_LABELS[actionType] || "";
    const hint = document.createElement("span");
    hint.className = "act-card-hint";
    hint.textContent = "كرتك المحفوظ";
    wrap.append(art, name, hint);
    return wrap;
  }

  function maybePromptActionPhase(room, viewer) {
    const prompt = $("actionPhasePrompt");
    if (!prompt) return;
    const myActionTurn =
      room.phase === "playing" &&
      room.action_phase_active &&
      viewer &&
      room.action_phase_player_id === viewer.id &&
      viewerHoldsPlayableAction(viewer);

    if (!myActionTurn) {
      prompt.classList.add("hidden");
      state.actionPhaseKey = null;
      return;
    }
    const key = `${room.round_number}:${room.action_phase_player_id}`;
    if (state.actionPhaseKey === key) return;
    state.actionPhaseKey = key;

    const box = $("actionPhaseCard");
    if (box) {
      box.innerHTML = "";
      box.appendChild(buildPromptCard(viewer.action_card));
    }

    const step = $("actionPhaseStep");
    if (step) {
      const left = Number(room.action_phase_remaining || 1);
      step.textContent = left > 1 ? `دورك — بعده ${left - 1}` : "دورك — آخر واحد";
    }

    const note = $("actionPhaseNote");
    if (note) {
      note.textContent =
        room.done_caller_id === viewer.id
          ? "إنت اللي قلت طلعت، فبتاخد دورك آخر واحد في المرحلة دي. الجولة هتتحسب بعد ما تقرر."
          : "كل اللاعبين سحبوا آخر ورقة. الجولة هتتحسب بعد ما كل واحد يقرر في كرت الأكشن.";
    }
    prompt.classList.remove("hidden");
  }

  function openPromptTarget() {
    const viewer = getViewer();
    if (viewer && viewer.action_card) openTargetModal(viewer.action_card);
  }

  // Closing the target picker without playing must not eat the player's last chance.
  function reopenActionPhasePrompt() {
    const room = state.room;
    const viewer = getViewer();
    if (!room || !viewer || !room.action_phase_active) return;
    if (room.action_phase_player_id !== viewer.id) return;
    state.actionPhaseKey = null;
    maybePromptActionPhase(room, viewer);
  }

  function renderGame() {
    const room = state.room;
    const viewer = getViewer();
    const isMyTurn = room.is_viewer_turn;

    $("gameRoomCode").textContent = room.code;
    $("gameRoundNumber").textContent = String(room.round_number);
    $("gameTargetScore").textContent = String(room.target_score);
    $("deckBigCount").textContent = String(room.deck_count);
    if ($("deckActionCount")) {
      $("deckActionCount").textContent = String(room.action_deck_count ?? 0);
    }

    const lapsBadge = $("lapsBadge");
    const lapsDone = Number(room.laps_completed || 0);
    const minLaps = Number(room.done_min_laps || 2);
    if (lapsDone >= minLaps) {
      lapsBadge.textContent = `🏁 اللفات: ${lapsDone} (طلعت متاح)`;
      lapsBadge.className = "chip chip-unlocked";
    } else {
      lapsBadge.textContent = `اللفات: ${lapsDone} / ${minLaps}`;
      lapsBadge.className = "chip";
    }

    const unlockBadge = $("actionUnlockBadge");
    if (room.action_cards_unlocked) {
      unlockBadge.textContent = "⚡ الأكشن مفعّل!";
      unlockBadge.className = "chip chip-unlocked";
    } else {
      unlockBadge.textContent = "🔒 الأكشن: أواخر الجولة/الحسم";
      unlockBadge.className = "chip chip-muted";
    }

    const currentPlayer = room.players.find((p) => p.id === room.current_turn_player_id);
    const turnBanner = $("turnBanner");
    if (room.phase === "playing") {
      const choiceHolder = room.action_choice_player_id
        ? room.players.find((p) => p.id === room.action_choice_player_id)
        : null;
      const phaseActor = room.action_phase_player_id
        ? room.players.find((p) => p.id === room.action_phase_player_id)
        : null;
      if (room.action_phase_active) {
        if (phaseActor && phaseActor.id === state.playerId) {
          turnBanner.textContent = "⚡ دورك: استخدم كرت الأكشن أو سيبه";
          turnBanner.className = "turn-banner my-turn";
        } else {
          turnBanner.textContent = `⚡ كروت الأكشن: ${phaseActor ? phaseActor.name : "..."} بيقرر`;
          turnBanner.className = "turn-banner";
        }
      } else if (room.action_choice) {
        turnBanner.textContent = "⚡ اختر كرت الأكشن اللي تحتفظ به";
        turnBanner.className = "turn-banner my-turn";
      } else if (choiceHolder && !isMyTurn) {
        turnBanner.textContent = `⚡ ${choiceHolder.name} بيختار كرت أكشن...`;
        turnBanner.className = "turn-banner";
      } else if (isMyTurn) {
        const myCardCount = (viewer && viewer.hand_count) || 0;
        if (myCardCount >= 7) {
          turnBanner.textContent = "🎯 ورقك كمل ٧ — دوس طلعت أو أنهِ الدور";
        } else {
          turnBanner.textContent = room.awaiting_post_draw_done_choice
            ? "🎯 دورك: قول طلعت أو أنهِ الدور!"
            : "🎯 دورك! اسحب من الكومة";
        }
        turnBanner.className = "turn-banner my-turn";
      } else {
        turnBanner.textContent = `⏳ دور: ${currentPlayer ? currentPlayer.name : "..."}`;
        turnBanner.className = "turn-banner";
      }
    } else {
      turnBanner.textContent = room.phase === "game_over" ? "🏆 انتهت المباراة!" : "📊 انتهت الجولة!";
      turnBanner.className = "turn-banner";
    }
    if (state.myTurnAlertUntil && Date.now() < state.myTurnAlertUntil) {
      turnBanner.classList.add("my-turn-alert");
    }

    const finalLapEl = $("finalLapAlert");
    const finalLapExtra = $("finalLapExtra");
    if (room.done_caller_id && room.phase === "playing") {
      const caller = room.players.find((p) => p.id === room.done_caller_id);
      finalLapEl.textContent = `🎉 ${caller ? caller.name : ""} قال «طلعت»! اللفة الأخيرة جارية — متبقي ${room.final_lap_remaining} لاعب لاتخاذ قرارهم الأخير قبل كشف الورق!`;
      finalLapEl.classList.remove("hidden");
      if (finalLapExtra) finalLapExtra.classList.remove("hidden");

      const pressers = room.players.filter((p) => p.pressed_done);
      const pressersEl = $("finalLapPressers");
      if (pressersEl) {
        const names = pressers.map((p) => p.name).join(" و ");
        pressersEl.textContent =
          pressers.length > 1
            ? `⚔️ مواجهة طلعت بين ${pressers.length} لاعبين: ${names} — أعلى ورق بينهم بس هو اللي هياخد الجولة.`
            : `🏁 قال «طلعت»: ${names}. محدش قالها معاه لحد دلوقتي.`;
      }

      // The whole table hears it, not just the player who pressed: every presser
      // this device has not voiced yet says it out loud here. This device's own
      // press is skipped because the click already spoke it.
      const presserIds = pressers.map((p) => p.id);
      if (state.voiceRoom !== state.roomCode) {
        state.voiceRoom = state.roomCode;
        state.voicePressers = presserIds;
      } else {
        const heard = state.voicePressers || [];
        const fresh = presserIds.filter((id) => heard.indexOf(id) === -1);
        if (fresh.length) {
          state.voicePressers = presserIds.slice();
          if (fresh.some((id) => id !== state.playerId)) {
            playTalaatVoice(presserIds.length > 1 ? "challenge" : "call");
          }
        } else if (presserIds.length < heard.length) {
          state.voicePressers = presserIds.slice(); // fresh round
        }
      }

      // Anyone still in the round may join the showdown until the action phase starts.
      const canJoin = Boolean(room.can_press_done) && !state.busy;
      const joinBtn = $("joinDoneBtn");
      const joinHint = $("joinDoneHint");
      if (joinBtn) {
        joinBtn.classList.toggle("hidden", !canJoin);
        joinBtn.disabled = !canJoin;
      }
      if (joinHint) joinHint.classList.toggle("hidden", !canJoin);
    } else {
      finalLapEl.classList.add("hidden");
      if (finalLapExtra) finalLapExtra.classList.add("hidden");
    }

    // Center interactive Deck state
    const canDraw =
      room.phase === "playing" &&
      isMyTurn &&
      !room.awaiting_post_draw_done_choice &&
      !room.action_choice &&
      room.deck_count > 0 &&
      Number((viewer && viewer.hand_count) || 0) < 7 &&
      !room.is_viewer_done_presser &&
      !state.busy;
    const deckBtn = $("deckClickTarget");
    deckBtn.disabled = !canDraw;
    deckBtn.classList.toggle("can-draw", canDraw);

    renderOpponentsRing(room);
    renderDiscardCenter(room);
    renderMyHand(room, viewer);
    renderLogList($("gameLogList"), room.logs);

    if (room.phase === "round_over" || room.phase === "game_over") {
      renderRoundResultModal(room);
    } else {
      $("roundResultModal").classList.add("hidden");
    }
  }

  // One shared mark for "this player pressed Done": a tick that rides next to the
  // name everywhere (seat row, standings, result table), with the flag or the
  // crossed swords telling the caller from a challenger.
  function doneCheckBadge(isCaller) {
    const badge = document.createElement("span");
    badge.className = `done-check ${isCaller ? "is-caller" : "is-challenger"}`;
    const icon = document.createElement("span");
    icon.className = "done-check-icon";
    icon.textContent = isCaller ? "🏁" : "⚔️";
    const tick = document.createElement("span");
    tick.className = "done-check-tick";
    tick.textContent = "\u2713";
    badge.append(icon, tick);
    const label = isCaller ? "قال طلعت" : "قال طلعت كمان";
    badge.title = label;
    badge.setAttribute("aria-label", label);
    return badge;
  }

  function renderOpponentsRing(room) {
    const ring = $("opponentsRing");
    ring.innerHTML = "";

    const players = room.players || [];
    const viewerIdx = players.findIndex((p) => p.id === state.playerId);
    const orderedOpponents = [];
    if (viewerIdx >= 0) {
      for (let offset = 1; offset < players.length; offset++) {
        orderedOpponents.push(players[(viewerIdx + offset) % players.length]);
      }
    } else {
      orderedOpponents.push(...players.filter((p) => p.id !== state.playerId));
    }

    const slots = PERIMETER_SLOTS[orderedOpponents.length] || PERIMETER_SLOTS[7];

    orderedOpponents.forEach((p, idx) => {
      const slot = slots[idx] || "tc";
      const seat = document.createElement("div");
      const cls = ["seat-pill"];
      if (p.is_current_turn) cls.push("active-turn");
      if (p.is_done_caller) cls.push("done-caller");
      seat.className = cls.join(" ");
      seat.dataset.playerId = p.id;
      seat.style.gridArea = slot;

      const head = document.createElement("div");
      head.className = "seat-head";

      const nameWrap = document.createElement("div");
      nameWrap.className = "seat-name-wrap";

      const avatar = document.createElement("span");
      avatar.className = "seat-avatar";
      avatar.textContent = p.is_bot ? "🤖" : (p.name || "؟").slice(0, 1);

      const nameTxt = document.createElement("span");
      nameTxt.className = "seat-name-txt";
      nameTxt.textContent = p.name;

      nameWrap.appendChild(avatar);
      nameWrap.appendChild(nameTxt);
      if (p.is_done_caller || p.pressed_done) {
        nameWrap.appendChild(doneCheckBadge(Boolean(p.is_done_caller)));
      }

      const scorePill = document.createElement("span");
      scorePill.className = "seat-score-pill";
      scorePill.textContent = `${p.total_score} / ${room.target_score} ن`;

      head.appendChild(nameWrap);
      head.appendChild(scorePill);

      if (p.is_current_turn) {
        const clock = document.createElement("span");
        clock.className = "seat-clock";
        clock.textContent = "⏱️";
        head.appendChild(clock);
      }
      seat.appendChild(head);

      if (p.is_done_caller) {
        const flag = document.createElement("div");
        flag.className = "seat-done-flag";
        flag.innerHTML = '<span class="seat-done-flag-icon">🏁</span> قال طلعت';
        seat.appendChild(flag);
      } else if (p.pressed_done) {
        const flag = document.createElement("div");
        flag.className = "seat-done-flag is-challenger";
        flag.innerHTML = '<span class="seat-done-flag-icon">⚔️</span> قال طلعت كمان';
        seat.appendChild(flag);
      }

      const prog = document.createElement("div");
      prog.className = "seat-mini-progress";
      const fill = document.createElement("div");
      fill.className = "seat-mini-fill";
      fill.style.width = `${Math.min(100, Math.round((p.total_score / room.target_score) * 100))}%`;
      prog.appendChild(fill);
      seat.appendChild(prog);

      const row = document.createElement("div");
      row.className = "seat-cards-row";

      const backs = document.createElement("div");
      backs.className = "mini-backs";
      const cnt = p.hand_count || 0;
      if (cnt === 0) {
        const zero = document.createElement("span");
        zero.textContent = "0 ورقات";
        backs.appendChild(zero);
      } else {
        for (let i = 0; i < cnt; i++) {
          const b = document.createElement("span");
          b.className = "mini-back";
          backs.appendChild(b);
        }
        const num = document.createElement("strong");
        num.textContent = ` (${cnt})`;
        backs.appendChild(num);
      }

      const tag = document.createElement("span");
      if (p.is_done_caller) {
        tag.className = "badge badge-gold";
        tag.textContent = "🏁 طلعت";
      } else if (p.pressed_done) {
        tag.className = "badge badge-gold";
        tag.textContent = "⚔️ طلعت";
      } else if (p.is_current_turn) {
        tag.className = "badge badge-emerald";
        tag.textContent = "دوره";
      } else if (p.has_action_card || p.duplicate_shield) {
        tag.textContent = `${p.duplicate_shield ? "🛡️" : ""}${p.has_action_card ? "⚡" : ""}`;
        tag.title = "حماية التكرار / كرت أكشن";
      }

      row.appendChild(backs);
      if (tag.textContent) row.appendChild(tag);
      seat.appendChild(row);

      ring.appendChild(seat);
    });
  }

  function renderDiscardCenter(room) {
    $("discardTotalCount").textContent = String(room.discard_pile.length);

    const visual = $("discardPileVisual");
    visual.innerHTML = "";
    if (!room.discard_pile || room.discard_pile.length === 0) {
      const empty = document.createElement("div");
      empty.className = "discard-empty-slot";
      empty.innerHTML = "<span>🗑️</span><small>الورق المرمي</small>";
      visual.appendChild(empty);
    } else {
      const topCards = room.discard_pile.slice(-4);
      const angles = [-10, -3, 5, 11];
      topCards.forEach((n, idx) => {
        const card = document.createElement("div");
        card.className = `discard-fanned-card card-num-${n}`;
        const offset = (idx - (topCards.length - 1) / 2) * 7;
        card.style.transform = `translateX(${offset}px) rotate(${angles[idx] || 0}deg)`;
        card.textContent = String(n);
        visual.appendChild(card);
      });
    }

    const actionRow = $("actionDiscardRow");
    if (actionRow) {
      const spent = room.action_discard || [];
      actionRow.innerHTML = "";
      actionRow.classList.toggle("hidden", spent.length === 0);
      spent.slice(-5).forEach((type) => {
        const chip = document.createElement("span");
        chip.className = `action-discard-chip action-${type}`;
        chip.textContent = ACTION_ICONS[type] || "⚡";
        chip.title = `كرت أكشن في المرمى: ${ACTION_LABELS[type] || ""}`;
        actionRow.appendChild(chip);
      });
    }

    const drawer = $("discardTrackerDrawer");
    drawer.classList.toggle("hidden", !state.trackerVisible);
    const grid = $("discardTrackerGrid");
    grid.innerHTML = "";
    for (let num = 1; num <= 12; num++) {
      const count = Number(room.discard_counts[String(num)] || 0);
      const cell = document.createElement("div");
      cell.className = `tracker-cell ${count > 0 ? "has-discarded" : ""}`;
      const numSpan = document.createElement("span");
      numSpan.className = "tracker-num";
      numSpan.textContent = String(num);
      const cntSpan = document.createElement("span");
      cntSpan.className = "tracker-count";
      cntSpan.textContent = `${count}/8`;
      cell.appendChild(numSpan);
      cell.appendChild(cntSpan);
      grid.appendChild(cell);
    }
  }

  // Card faces: the artwork from his reference sheet, embedded as WebP data URIs
  // so no binary file has to be uploaded. Keys are the card numbers.
  const CARD_FACES = {
    1: "data:image/webp;base64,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",
    2: "data:image/webp;base64,UklGRvAQAABXRUJQVlA4IOQQAAAwSgCdASqmAOQAPlUokEWjoqGipzU7oHAKiWNtgsiS+tBVt1f109d0etsJCwAeyH6a8JZZszm7+De6HMW618y/5j+E/13FHwC/YP+X4UcAtk2HTf9bzsfm/+5/9HpbB9D/DhjCzwqCZbmTuq7J7pk/2g/Z35+dqramsZG7vgu9WE0lckDu5/frzj+U11hDOa/7RoDLlMh0bT523T7PxPlYyQUmt3eaOE+GZ0opejO9OUXgPfGkK9WLNvKDgPHHBEwvf85ygO8FRpcNFgIot6hT4pu+PSVdh1xgJUL+nl7pUx9afhVWLTKkPJg0q6w6fX+vy/z3P6zGsi4rnFbqBepktjmHCvZLOzX8a5BO/pBmrXPtWrWnKb19pvTJzKkmPVCDd1h/emb3BZesdhCL+ZSWBWw3HgAZzaeKdDEzhZ90fCi6Aw/WMkP26B50uLtuMfH+qmbdq39mrazFcm3GKD9a+AVfkpqcD8HHNj4Au3Cx1woJoTYSdH7MfB+1ceGD6/HvjYu6VOZsYct9zLsba7i+k0e6OeqEzl+8rACNUjPkbBELGnM0Uw4FmSgtgprooB8DERddZTKZYQDtmpKKEJa7b3PcyF4/QzINJnkCJnFQs+AzFOF1GvFq3JQ7afU0ujsPGszl6ReIayb1qm4SACZFIcAeXf38ZZWVpH11Pxe0e6d+cKRQje8H2RQTsDheOj+rRRILNOoeVANOpbxHEWjpiAWu4dazYQenwwuNnAFP5E8FfEK0gQ7I+jTZQaraoIh89DRnMb/da7HRWIcSLf8xahjE/+SteT/p4AD+9yw4BIY5EWcCikydyvOi+pNSO+EGWNPrzAgcYVjlMjV0im//xgHLtxFD5/O2vu3DMCe+BQLpZCAROucSBpJ9zgOaX9JDPc/57aW//YK09v1kUSL7aE2rUzJ1AS6N8pfYFaPp4zITOWyybtcp3dHFkBxeqUKyCH42laW/6a09uxmTZmUPQ6s3ugzflG8n9X9WJ/EFdAP/YzE5tuuT8Ptz8XcAsowbGywYSoXdTF+aak4jRfs1ruLV8j+ha7iMpGQYAvzJ/oUJkVhBRlxx+9xgpdKix3huSb0uRpfE/6K8TNUhmDmrm4p7zHv/PE2tFqtno4YaBINUzFsE3ARBCjIe4+hvgRxNWMlc4vMamSmcqpH6GI6PvCDI7sFr7RHLWB1tuiXOf2au3gMKt4fhN8iyV5ueY68xUxVvpAK8Hoy073RP6JFbebVYRT+X4X8R254zemQMQcLl7sSM3K2kryxdIOULcjiXPI12W5aQ0cYNx8b7Xhm7VfcU8se1ARzwRUzows2oOyqHfdajF8XTXCUxWCaQTMB0r1+UaKwiyGHG1Ov2ya/I2CEBcRZlwIzNZe6y9lsl7fEhOcJ/DGRNb5UWpUP84fI8luEXMrdDBukmg2dfgxtMfUDuS7PvPIuTAdy95m6omtSf/ZrpVkndKQC7KuY5frpnexEEkdwsffANJYMRqxwntIrhRyp+hLXLciDp1MlzZCY/V7SPVVe54Q8W0CxOzcb5ZkQoej90pWMwP5i/Ov/TcU8Tve/TZ1UvXZNMaauLf+JgP1C45Cydi4+atzOwtbYUcm63b6ZrwcKKsVZYtNI0AFQWweay1tQFhtYu4LnimsH5MrNdl8Fc6Jy/ulBH9Z6O2P3qZJSusd/MvIdNaWVISyZKJA4oPAJEu2W2bQhZkdgpsoqs+GZPHV+X6YWRPsJ5J4bZHeLlXDB9bKpuHrrpbS/tYCxJxGBGanhDCEACz8trwdVmFZcudb0IE6EpcLP37uKHkRHqx4dqU2hJtdoknY9aNsXJQcSe4t3TQApEBuzb3YyQXEMH/0FB7xS+WQAR62ugtiXBgWbgAwaDdqs4dnr1PmpC3vXhEBPWbRPMR0GgFrPMoGC1p4uhFVA3zgeth5VZol89mxjCeu177BcgavJ1izwgyvNoCkZz3xzk/C80JaXqGxFXp2PdLwF8VT1AuLnm+csiFCucJXVyP1HEajyxgXVjs2rWgEsMZTgGS98npUIQvrpWCvceyjrnpK3hY0WYknmExgVEW9WPp5Iqg1vX9767jYzmia9aKI5nIQ/i9M0tntd0wcfelwRW3WhLLpESuZBz27b5htu/yx55PzdrOsQLkEhp6UllTtzmcGprWBBGki2dZWwjV2AvdRBdd0ZYW8l1GPLL3s7P2KKyQZh8lom85Oe+9U1/qdERhkaSV0wHWcKuMIM1VCKBZuIT1zHowiRr0nYTA9FkimfNHhaSRXBEPWg6+B6qIBCKA4cM/qfUdN849OnAvuTFcz3m4Q/7H6JRTRVuc318uGA0DXEzfd1tXrKBS6VVqW8B+rRkzNklzIQFt3WAQH/u95YLkLJd9gwmCOvEprA8l0Ai8N0ve41t8cIXKMWdohD5GgaQCIfrOO8UrUj77SdUvQ//GRJyONFW65Cbq3OAP3Fm579JuA9WT+XEohbgyHlVjqq49spKxn2+rL10Q3vTyxS6KvW6WVned55pv4rZfQd3ExM7dirEhgAs/8G3F96lgdn3abL34QO8rcSn2NwvYBMYMqMN6cp69T5KS94FcS887ti+EvGLCUto0wBZqgckKteMqnoEFXH8YjVBwyxl5iBsprpPpvQD2iZ0FiQ3BAL8YS9Vp+2k6CAtXCMm9siKmYFSLQOCeNCzm+MM0lteCTDKyhYe/WZ3dROQRWjXye4W0YdQ3CEU6IwXxRqjVAPrnbEfZ9r4lZJlFHnErtk8sY8JZlm/0noccPuIffMfEHRWHbhd9AGvJ1BPpvc+vN0i9u+aqZu5DdPXmYFge7PfFw1e7dUp+d7V00RNJAsu6DnYSIL+l9sRDgQFVkleSreayorVibx06z1tIpn7f/iyg1rljGxRr375eGoHF60i7/HoDZswvs7Yqi9c1/G2KcxJzZ6QJse4n0PSEm+C1Q66eg5IzFzidPieH+MIlCAQY3Yi6bZE9Y99CkjCyvkUoUzCXy9eACdhaIkT9G2DsFSMVrHzjkP/OOWChiV4hbQ9zlGbY/RVDxfRUwj0aYML4bnr4qdwhyYTtgxB91AiWYtahoQ3C4yG+x6KL85LUw7v7QfE9gsYTyt5TMjIJfKGL9ho9iF8taZsaoz4V5AcV24bS4h7CUbrmdTUPr25SQTCzcr/AQpYY8cKPHfNpR2V2gSRMpJGOKFxy3PYAtCKSV0b/ruMlM84flA1a796RUJmL3X18clpsEM4nNDuBebda280WoVJKaFnd/pd1uXkI3SCsBn9330RpRxhcOvzkXWfncbXSjoR9+LDeycsjpi+C88ccH8uIKdsqjinioWv4zAZ3jsGa9f1zDfAb3dkICbd7sSPAgNTp3eQHmypAF5FIMxh2w5pg7P0mD8fwbRU5ZN7GOJai/5DpYahuiGJK6aUlEVwJtVCP6pwHx+BZ94HGScfaf7jiV4mVs0GNBk6K6BTYKYjKtK7mHj6hKdKMnTj4f+OK3DDOdMqv8QY1Mvkv/SvZdGgkhAtE45HWgWkAnB3KuR+IfpVnf6z/CVvRvWUa1mddKZLrBLvw3zhANRONnMMyP+cyCCKVjbQPuyndh5s+ID4gHCZZyRCdXZUd3tycaqSyhcss+B1wvbahqel9yKvpzlNQOM3H4tvbwHVUhGYSDEmwM72rHGKbI8tXtaHZgbZFy29qFZAGZeKfGvhVjjC900wjQzYhf6jxEiV/v3F5NsUUp4j9BnXGuf9jfpl1GdKwtAbRACDv5RsryT4Kl55ycieblOF8oRiZ6fRBTjkgQABP0Ou8i2cVCV5nDo8ilufQ1bPG2D4ysMhZI/+VQMSMSypVYt6YXEdVC9ZmI30eWyWTFJ18ncG6+icxemRzVrXh8H1WNRjzTQ9uDf5F1xOI9537i/rHzhcsWQlEhDiNWFEwMCoFkZrVkmkQMraCTCm2aITuns51RUDX1aPjdi9eF55bfkRqU+ArWrGlTmA4GzldEeLiyE5mEKzBkxO41ziqPRB0qXgHSfI4Tn2ET3LSx7INQ1uphcuI0d6jDeVxgfwJ877AOvzL8wvYhxYOnh10zUWG7O7p166xPTASOL2jjbf5B+FPCYVBwyFcVKfJCBOFkYK6BdcX2Ga9RKQ4ovoi09Kph0xX4dnY4Z/koeEyff15yvzTkC0at83E2Oquwmte0WFQzu4T1cQsJh9h0SjBffGNREi36ZMOZ5+WgIxE14RGfvDcp4iJClNKDCwhTIpVXuFDuv/G7HwhLhsTGFI9sWfs8gs+NdS/NC7dslLNhjL9IMXbog81RmelWzODLfOftmY0qPkGuLB77aBA5HgiFC+CZ0t2/lbAgAiaNnJAMPCIXZdOYsDCHt5OrWv2Ihe0CY9L2SevIY2AAv1qlEn/+X6n+QZsgkcI6KfXHvVSuLh67zL4fF48NY2OrN9ZIAgQpnbG+Wp4NEEhfofEEVfdDqTpO0fTeCTAxVCtdTEfJCp2W615t3Od/gaiZfuhrsLv/cRM9rfnuIzrYkCpNssdU1WYh4n/A+Fkc8aK6dA0IufrbLH0WO7unesjqgcXmrRSsFOhXT6rAeB24O/X5Aw+DPgrJufO+RTVmXiHzZie2+weRbcLzPWSlqpJpYK2i0cEOPr2gbaKF5AxeaaLwB5JV6pt0YolJncIufu4Po3gPhVoM9VdhfJ6++JhyTXaDdmgOYhWRSrULVYgzg/YqIIUSSS+zGM/oC/trvGIjdVEksEsobAHWlhMGhSaAbj27Fe+N0u2djezvKuotS2VBNbxrL2PxQADyOoc2UymDgDmxxf2YeDr+MvJRYr0mjcCNEXIldzAIWxbwAyRuPZ20lIFpefRupgeTh1vJKUuPihhULcTWYxQIcbN2QEyxDd2hfmWV3ELWaUFxhm4qk01ZQdd+iIjZDddqPkkHvjOn2lpp9bhIPwJ7d2nfwRrZrPAb1q04Fp83L5DLFtnresvAa5WN8sfQTDwdkmJy5+MNeOXH7zMnWz8R3vCiuW53sA8r8ZYU+24xy+jtT9Pp99QjMHQw7NmXnQs+jfCU0KuSAME/gZN7X6Opqm4EZf5GMnLE7eer/VqW77v5GHlEKt69yX0qh2J/o/q6f3w2MuT5gzSEJovYJl/jcnFl0Z96+QUoYK8Cg0nliAk0NdSseDoLo1c5XeHjhUraatrNo3aWW7NDZkyaLkyxptWDJrUVtYg0bCL4ls2g1hl8Abp+iJkG9F2bkV6ziZeKegNAb8pmAX6+DvOXYOOD5fgbJQ28xQKzg3GlSt3ms4VdnLC8f92wSNG6PrE8D4tJ9J7jnCnrwBiiROrBWrNuDPlbJWf2GhrtDI97S74X1LXxqCr/ruS7ndv5xnod2lx9ysX6y8PTCpZjJfGH2quXTUevFJdWuM7PhrON3qsX0yBVmTRN8ck5fw5ipWm0fotgWiy7/C2v9H9CNUsBHNIsba821j8rB8FSbJ3LENfgvSizagVPjvAdu4ffgCO+zmiUpoUM1iJ06UXfdJlE6Ug2Q8AfmrIEC/M0gLurPoXX5MaVXwYnv9npK74+qgabuaKE/o34VC3GZ1u5mVfhw20o7EK8Im7PmL1sZpFDLrm0Bk+rIHsegdQq+UnIfK3/nIeBsjC+lEG1ywHnKbNfvVxeOuVbB2bb9OPSAGecNKoS4V2pVtF+VFF3ouAugIGq6dbAsch9JsQ7vXhLDqIOxcDCGHz4a/ckrSfwAkjC21pZujvE9CfUHiu0qtcl+6AQcVcqM64He+C1DiTKTnfQeqrrf9CcCUEkAutauwAAAA",
    3: "data:image/webp;base64,UklGRooSAABXRUJQVlA4IH4SAADQTgCdASqiAOQAPlUkjkSjoiMWOsaIOAVEptyD47gdGF+5gEldfpUoBOuF669wtzpnp63r3epZ+J0i+/f3f9zebNEd+ZffX99xT8Av2B/neELtz6A/VSOl/63nY/Nv9l54oxyYq9cVsJf7cvfIjIU2Ju/eTkiQ/8Hsoo4dxlnNsgIka9Vvv4OTwvZmFcFLbksSpkf570D9xOsKghreRNLGgmZfiqEN7otDb5cgpRhPChwyFiwlpaiXiPk4D2KpKBX93NJD5H40nAvl2DGbGLjfOz8nDzQb33Shh4B63RTtTJufo4Pbfiyo/CfFC0Jimwksb5HyHYI/L8Kj5sQh3UgMmpdrM7LQx3OZdWaUthkRB2hq/zmY1RxCPo7w7Tm/tVnw+EqSJ3GxBbO6wqZkkduviTvikd6sOuUPBC7DLbmF8Bdc838YlJnvs5CJ4Uan1ye3vlyT+D9NVyinbf54wBS1owiPWA8mN7TZjjj4JwdVL5Qd3swJeL0YpW86UWJKHbNQMaJqpufZp86jVe4om3+BFaximaKGKTHQ2thSDAjLX50rp+1HBjkG5PaT6uC28d86Fpq7APh08Ft9xCkWX9zyPlJDipDHcJGQ5Yl+P2apb1/iTgIHluzEhwfgblqPX/GnjrdFO2HaUkRBuRLHGegfPHW8q5tBPKt18E0rmb5qoSRjIovM0gxArUQpg/uebQgizVwpag35kLD1t8BAeVwAEeNVpAS3MlVP64/C6aEtHFHN9ujMIi4IcXjlwh7S8zJf+ziPVuzDjzBoG58hS4ENwbDXunaKlCCvgFUy63rBvWFe33gtKZaOWEX84x/P0Xo5FkxMiEhdIg73+tW5ZwAA/l0YHK9/UhdaIY/JuykxAl5HlB+k6f0dN6zKzVsSoSvne5bRMhh8LPpFKl3fHSn1SZRJfN/py8VwRj//HEEqTAEPdbGBEZtZ+81LJ9p0RZOuHM1ztWUuwzHK5Gqd7nvhP3C7q7D0doguxteVMLo6XO5tj/C5DPJEijSERxkMc1kw/NQz1MElivWFf/r0B4sfD25sljLB56HEKpNORouKz5BT4/77eXhymdutlo8XlMyZ0fVUAsei47Tfr5nJjxApJBIxLf7E/XnjjWhpx916Z3xbgefI+sortC4yo2JtcLedE7yT6vMZ5ym9JQ0nGkDk/f5C5PYE6IgsfOoO2BvlH2AZg4UE+e2kLBro7FOm+5s1cqyDkqZLtRIp+Tmrpdl+QR3Q1A/zZGKvH7D1Z2BBT2i7g02Chuag8zKFDS80jvTvbXsmrlpr2YveP9Y3dCZJmYDrXjwO3SipDKL118KGC2CuyqeqZ/oWy13Z+CFiWDY1ZiY3brIeAz1o+OdPvH3osygW+7nTcfpt52/YHyGR6zp7iSvqNL52Eai2sGj4UXqxT/LZLI3iPcmYyyiBw8c4SqOCsVm5+jiNiqLHrzS38/RPyLHTiCydpCdnsDaxH92qv4eq54FAqWkskzVsMdZGlHuiJ4gPq/Z9NPi4FgfNjlsEdeXLzCHlznVkw115fx+Cp9BG3OA7FuiM7jgP5ZCy3udWZAXBHTJP/9d4+E4OwFOEPhIgtxZgghWjQnS1vcWDOj1cu7NE6FKMf+JolPNLJJxl0+tE+c5PW2lQAyQ3VG9/ZC578ZRb+Yjpqj2M4KrpoddAh4zFeWwPdCO7MDOCxpmrliT7P56KkzuV2Xa3Ol4oV8rXHaURbiLq4H4qxfezgdr7Dh4VhIpeJNqvs/CPGKO0EH3U39HCqg+jLcqdc6tP3vpWk8QnrjnJkHD4RRo5Ei4S8eEhQe3JxVPiCCBwnu0KTjAldXtUR5V/cpfpGAKZBUxCW6IxzhCN2Ii2FwnG0shJKvVG79PKE7sJJ364HaDOWzpGczLYq1xlc/4wdVIJDrJKkMYwH7eLUvD6/JBRnaJvNRikOCc0pAohYurvb0ECNdfjlZN0sKY9Qeqa4oxM0wdTmNQt4PHVtgnt28wOIdl/GvNt2H6tBWegzybf8/dWrYxo5T/wR+38J/heX+5+cKS7eDcPZhEzutvUS8Aq7M5DZL4TZu8Wvof7ghMACt5SPOUj7W5buXm16Fpef1Hy9vGRnTTV5EijrXu6XwX6612cZtJqLrfTZ79dOz/WSr6AklR+OPfM7l+1l0EicTPZPwHJpgFhesF3NWgqwmOd8T3ytUuBykx5Sb2a/Bp7x86YoUtZkdZ1skWL75/L/S6Vacr9VOt2C84yQLostlDdPA/9OcCdd07GIzVUdHhPc/3DYujyAfSBi7MfY1v0eqvyoIrj+Xx519LnOfgQ4v/TKhwEfP9eRb+/9xsFsVweu31IYWsDmQx2bS8F3JFmRn4Cw2IdSm7szojdoAMaP3zNiWKabqDK876JFhCL69xal9/Q5mDbx8KUR8dYpc5c8ANV2RIk7D+0hgOwW4JSAXh4h3ZuAYMDx+s4Qg6/ehXv0zmKvpCEBSnh7AHekEMcJMegTbMDJQMmiOHhuzubxs3WxuQEyiv0YvWgTaZFgCoFSyQ2z9ndEmhB2Pcu3nkMmkkXsueBMl5r+BOVnTtC+pVMjrFU/Kvu+h9IVpRfbPN5AqeCmZ7n5AuAb7kBDlbblRhqocvH+irf7ESwDeIqfWh7NFVgCFjOuaKHmFM+UhAu7TcOqI41YP8bPrV7fSCf9pKFDwNZ4CwoV7ExdHZJH+VOePVxM4R/6p+24byRm8QKUqqQYm1OsLm+UVYarO25VJgkg5m+MuCk1JIo+Q/JkWO8vAjyr8c0ESdj7xQjJVwD/EeBb3anOUCtWzyJ4ocms+964jnawSRuVN8GInGbmnp/DkelnIgcEC4iGz8CPAXpeeNg5FBJ/MsC+AcyZ9iw2pT5kcMky8FxQnLIv/nziKqIUOvkTa9cDLIyatY+ywkffeNZtVDAQH1ddOjfPxVUQeyxOC4zUiWNLW/x0NDTcXG1Vb7uct/u/Mv8SdE59SC4+Wwc4PexXrmaMirMDuVgG5+IZnzSu0V4hObEqlxKXAwrfGp287OX+4hkXTKBsZOysi1IOtGaATnG6HlA25dGorYfsqACmnyUH/YplNe/2K+UtZNA9zm0/+jyCtRndSNxzEBZFNgXoqHsghpl0Uo8fNqms0Cal7c9Y9hr0lNTJGg4oQaEVbUYTmbFVvQTaZ1BoUXl0yXzP3a1h7nOsORfJhDFnfLOjsN3MApo1+K/UJ1fK2QZ1obG0XKhDKQXu+Nwo5AuqlqKZZs/ArZnMoyFgVJsaHcOgcontmw6JE2cSAiB/LCNUm69MPaPtn+idFdyxvDBwmwz2cNNBmxXTwjewo8eFTeNP1GXo1o2IgiaPpjDPPMWRH4CxTY5X8eE6ub9Kd89bfDFgGeg6kRpPzwefUPBkBUSH7bCf1kwPCLPDQvyLhJLKFcfjytw4UjXrr5lWI9NaZDp3tzTuONvhhEFf5LhWnkmN/IQZmWvx8WRRjM4u4krcFLyfcyMxl9JLBajpDW69byomoWIkelNFCMfOQsBI9XC5KghmGncc1vJzSpnL/wUZCiYIwu3EHWiKvm7SOVCYWRvNjgyktkFdSga5PJcg67v46FNoCCtZptqnMGXGbBBLiUoRtEqdbh4FcoOY2hKKqACHa4tL8Fzs4DhR3vamzzMDt9HT0M9JLuh6ZfQQophoiEknXjLqS+ed1zgtKwUNpBSi6hqnIKvbslQAC+s4+CRmqQWTxy2luwzPaLk2sP2XbwpK39i4NvuOnkJrlttVckGeMKl+ZDA+pAPNRNJy93R+9Eyzky4an3rZcrbdxbwTh1GV1ulC/N438JnyF/iVvHL+Kf6w2QumXO6lbM41dvgKCt9ccE3lYssqO6lCG1dn/kdgjt8AZdL5OeN1sG34KC+7SYQRRSuvUGoIPGVVhlSY2IoDkCn7U5sJQJ9vglg6bG3i4fm3snRih7EPtiMlcB6j6bdUqh6DkdzdFvQkuLt6ArlSC8TqQ6WGSOGKtTDzYmkvfZcytKoQ4J0UIb3JCS2fuuyYh9mzc37PIGscX9OGCaP100RZk3tKPOnNscVoKHZa7EsEmQXFcH9YU5p1BMtWl+Tn+0X+UQLA0Ucb8ixG0V/vbvja5AeGIClWHBcX9A08liUAN/fsDV/mlIXJPw5414RnRwzmgHSezRwYfppgcKoCA4lrSMSLSNpg/SY99GrdIpwjQa+XKw8J6as6QZvzc9tN06QV/j7N2GLD2o22miLTrrJfMm2+Y0GqR1qaJxre31aG+iIZrLse6hlhBSBWYdhGMYTFJ63IEGB4KJel/1LlvYGyfmNMG7HH9g2mRqB6CJxVDHPlMW428EwVOUWJy0STnq07dj70WJH/WKP68wM1nS0UjAM08EV6GfrAiVQ+m+c4+z2c239j14MTdgRNwhjgVe5+vW9JmV8yrCvrdxLbvkr2TiL6K8Ccf6T2uqxIqW9J3bRJor4VE9VgDvog1vAysA2NFC8fkypItH6jAyFz05j3QECnxnQ7ercQDpx4ToEsKtLlmfEo3XNDa9iw//ooBEnlGpF07TB+M8nAlmSC7P9q8kXNrFt+j+yqOkrh6aZch79fTWsQV5duPf2GGazPo/UjVPfclYpryGUJg9cldYHXWJNyiZkHnDV8CjGw+aH5Z+rnNlSloOt8PWdUSgqj2MKVWxo82z0DrQw25WnVjQ2/QukMfJkDmNLmmD9BoLc2H3KMGM8qGToz29EpXtPurGA+Czo5IT4958fmpSQ6cy0bo7SyQz7WyqFsf5isML/yhAJa8lsyuh3fxKCsd3VBSqewTXPes+gs4E9Sm8K23MfSj956jI1Sb88Y/HjmJAb4INLejSjEvqRWzfUpJLNlghrxYnl2iMsf9msc0Q2IyhuXkAbIPefztCLM+XF80uOvT3LYzQTocGmSvsaChQA5GJQnvKt2jm3qXAuN2TGG+VKpKUE2JVPn5SSv8T7d0U0nLZPN60zfjFGBVfT10vNpmHfuGugjKkaGAyJzL+YvQEPrQh3uDYYb+hvXY9NR7s0iElBOEX40GnMhkxxQtTE6f1uQfSW+qi4f062OBdJ7ieKetugGs3WgJw/lfBViTrip4pkFmqljPKK4eSaG5ml280+nt5iHSxBLTOO01MMNEPU1pUxc9YCK+JAuMilnK+mEBt+qL7N5Y7DABW2QDCqEL+1OlfBoYPm1VsipmCDCQ0bI+H0zFMGizDzxWv0jfCW7C5tt7GwXNtbTrjfGahm2PFO7nozaS5GoXR3tje1P/MmDMpdDZMPxam77HsK+91AY67qCgG7nIJh1S+v2Vzb36028FR6J+GP+X+nmejQtwWBeKHDV9epCjymVMJ1F5acAGDStdKVFwNGyJmK2zqvI0EbruTtuF5TPe1SavNZXIXcoUbiRnUK/JE2FAgd3AJ1G6Tp196ZhmGQ+/POAJnho7TNyL61gZroEk2vwDv2U1AjmawBZ2ytmx2SWb39Jy3H3znlYd8DKgAMeS6IHIipBo3XXCe9WOhScmufExHmCVSRWAF7cpGgZF+266qhGq527WRr9LE2HIpr39aUss0tf+9jmlta1kNaeXd4jagzs2+M/C423R2teVkLDvLoft/4nZfQZjOQxa17la+dCzASnGRy+AtpIxW29t6yGjmIHgCNWEEjHGnGBu4xJ2EixSMs4vlNRbu8YRXzh6STma8bXYJ+vZRgBpJlYV2bgjQdHEf9WuqWyR+QIjzVsWIvaaI8Ba7GgI+gq9I9zMR1XAP5yf9+Wd1ROhwxSGwoJP/r3Px3TonatmjiCgSMMK5+QJIulz4P7OAt6VdBQG5p27lNwejuV3hposqqYsxM7jQkdCOrg2tZZGxAg2wmWRe7cWiINYtQO+xBylnzDqJiu8j3juAVj+gaKOKmeFshWl/SjTIr+7tW4by4feTUMfXWfdpryJ6WaYPgpRVyYTuHxVbDrlA8Ro9sxdGqOJ3A4PzBFrLwg2FaACxcMm66pW9pPj2HijXz/ceDgdyuVa6pmY7/kU1HRnq7neNKtwIOlXb/EMI7l/DnS5GZ4D3xQ1rSQbMW4nZb7lb+LsbbKHPKYYb6QFBQ7Saoz63alNqXhkDw5YJvp3YQOxt2YlZrIQ0vw8cJTGQETvNnrmJTNiOC3QN7oODcXdHVt3WkVYGBhxtm7cChywmJObcRcM796hELHRQIE17LUYzBD9YcPdimyJSB4e8ju+AJenjqWdAZDJ7CXyls2nivrRfJoCgmlLUjMhIRoafIfM1garPwH8aoVa5RIVW5Pz6+Hs5+WlWCD+rlqIvuROjPDgIqjMOKxBtDKI+p/p3A8NRO11yVK6AhlE5eaXKQAAA=",
    4: "data:image/webp;base64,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",
    5: "data:image/webp;base64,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",
    6: "data:image/webp;base64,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",
    7: "data:image/webp;base64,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",
    8: "data:image/webp;base64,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",
    9: "data:image/webp;base64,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",
    10: "data:image/webp;base64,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",
    11: "data:image/webp;base64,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",
    12: "data:image/webp;base64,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",
  };
  const CARD_FACE_URL = (n) => CARD_FACES[n] || "";

  function renderMyHand(room, viewer) {
    if (!viewer) return;

    renderActionChoice(room);

    $("myAvatarBadge").textContent = (viewer.name || "أ").slice(0, 1);
    $("myPlayerName").textContent = viewer.name;
    $("myTotalScore").textContent = String(viewer.total_score);
    $("myTargetRef").textContent = String(room.target_score);
    const handFrozen = Boolean(viewer.is_done_caller || room.is_viewer_done_presser);
    $("myDoneTag").classList.toggle("hidden", !handFrozen);
    if (handFrozen) {
      $("myDoneTag").textContent = viewer.is_done_caller ? "🏁 \u2713" : "⚔️ \u2713";
    }

    const hand = viewer.hand || [];
    $("myCardCount").textContent = String(hand.length);
    const cardsExtra = $("myCardsExtra");
    if (cardsExtra) {
      // A steal or a shield reflection can push the hand past 7; it just cannot draw again.
      // Only the suffix is rewritten: replacing the badge's markup would destroy
      // #myCardCount and the next render would throw on a missing element.
      cardsExtra.textContent = hand.length > 7 ? " (زيادة من كرت)" : " / 7";
    }
    $("myHandSum").textContent = String(viewer.hand_sum || 0);
    $("myDuplicateBadge").classList.toggle("hidden", !viewer.has_duplicate);

    const shieldBadge = $("myDupShieldBadge");
    if (viewer.duplicate_shield) {
      shieldBadge.textContent = "🛡️ حماية التكرار: متاحة (1)";
      shieldBadge.className = "badge badge-emerald";
    } else {
      shieldBadge.textContent = "🛡️ حماية التكرار: مُستخدمة";
      shieldBadge.className = "badge badge-danger";
    }

    const freq = {};
    hand.forEach((n) => {
      freq[n] = (freq[n] || 0) + 1;
    });

    const cardsEl = $("myCardsContainer");
    cardsEl.innerHTML = "";
    if (hand.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-hand";
      empty.textContent = "اضغط على كومة السحب في منتصف الطاولة لسحب أول ورقة!";
      cardsEl.appendChild(empty);
    } else {
      hand.forEach((n, idx) => {
        const card = document.createElement("div");
        const isNewest = state.flipNewestCard && idx === hand.length - 1;
        card.className = `num-card card-num-${n} ${freq[n] > 1 ? "is-duplicate" : ""} ${isNewest ? "flip-enter" : ""}`;

        const face = document.createElement("img");
        face.className = "card-face-img";
        face.src = CARD_FACE_URL(n);
        face.alt = String(n);
        face.draggable = false;
        // If a picture is missing from the repo the card still shows its number.
        face.addEventListener("error", () => {
          card.classList.add("is-face-missing");
          card.dataset.num = String(n);
          face.remove();
        }, { once: true });
        card.appendChild(face);

        if (freq[n] > 1) {
          const dup = document.createElement("span");
          dup.className = "card-dup-tag";
          dup.textContent = "مكرر!";
          card.appendChild(dup);
        }
        cardsEl.appendChild(card);
      });
    }
    state.flipNewestCard = false;

    // Action card dock: a real card, drawn from the deck, tapped to play.
    const actionBox = $("myActionCardContent");
    actionBox.innerHTML = "";
    const actionKey = `${room.round_number}:${viewer.action_card || ""}`;
    const justDrewAction = state.lastActionKey !== actionKey;
    state.lastActionKey = actionKey;

    if (!viewer.action_card) {
      const emptySlot = document.createElement("div");
      emptySlot.className = "act-card act-card--empty";
      const emptyIcon = document.createElement("span");
      emptyIcon.className = "act-card-icon";
      emptyIcon.textContent = viewer.action_used_this_round ? "✅" : "⚡";
      const emptyName = document.createElement("span");
      emptyName.className = "act-card-name";
      emptyName.textContent = viewer.action_used_this_round ? "استخدمته" : "لا كرت";
      emptySlot.title = viewer.action_used_this_round
        ? "استخدمت كرت الأكشن في هذه الجولة."
        : "لا يوجد كرت أكشن — اسحب من الديك وممكن يطلع لك واحد.";
      emptySlot.appendChild(emptyIcon);
      emptySlot.appendChild(emptyName);
      actionBox.appendChild(emptySlot);
    } else {
      const isShield = viewer.action_card === "shield";
      const canPlayAction =
        room.phase === "playing" &&
        room.is_viewer_turn &&
        !room.awaiting_post_draw_done_choice &&
        !room.action_choice &&
        room.action_cards_unlocked;

      const cardEl = document.createElement(isShield ? "div" : "button");
      if (!isShield) cardEl.type = "button";
      cardEl.className = `act-card act-card--dock act-card--${viewer.action_card}`;
      if (justDrewAction) cardEl.classList.add("act-card--drawn");
      if (isShield) cardEl.classList.add("act-card--passive");
      cardEl.title = viewer.action_card_description || viewer.action_card_label || "";

      const corner = document.createElement("span");
      corner.className = "act-card-corner";
      corner.textContent = "أكشن";
      const foil = document.createElement("span");
      foil.className = "act-card-foil";
      const actIcon = document.createElement("span");
      actIcon.className = "act-card-art";
      actIcon.innerHTML = ACTION_ART[viewer.action_card] || ACTION_ICONS[viewer.action_card] || "⚡";
      const actName = document.createElement("span");
      actName.className = "act-card-name";
      actName.textContent = viewer.action_card_label || "";
      const actHint = document.createElement("span");
      actHint.className = "act-card-hint";
      actHint.textContent = isShield ? "تلقائي" : canPlayAction ? "اضغط للعب" : "في دورك";

      cardEl.append(corner, foil, actIcon, actName, actHint);
      if (!isShield) {
        cardEl.disabled = !canPlayAction || state.busy;
        cardEl.addEventListener("click", () => {
          cardEl.classList.add("is-playing");
          openTargetModal(viewer.action_card);
        });
      }
      actionBox.appendChild(cardEl);
    }

    const myDoneFlag = $("myDoneFlag");
    if (myDoneFlag) {
      const iAmCaller = Boolean(room.done_caller_id) && room.done_caller_id === state.playerId;
      const iAmPresser = Boolean(room.is_viewer_done_presser);
      myDoneFlag.classList.toggle("hidden", !(iAmCaller || iAmPresser));
      myDoneFlag.textContent = iAmCaller ? "🏁 إنت اللي قلت طلعت" : "⚔️ إنت قلت طلعت كمان";
    }

    maybePromptActionPhase(room, viewer);

    // Turn Controls
    const isTurn = room.phase === "playing" && room.is_viewer_turn;
    const choosingAction = Boolean(room.action_choice);
    const awaitingChoice = isTurn && room.awaiting_post_draw_done_choice;

    if (awaitingChoice || choosingAction) {
      $("turnControls").classList.add("hidden");
      $("postDrawChoiceBox").classList.toggle("hidden", !awaitingChoice);
    } else {
      $("turnControls").classList.remove("hidden");
      $("postDrawChoiceBox").classList.add("hidden");
      const faxRem = Number(viewer.fax_remaining ?? 3);
      const faxBtn = $("faxBtn");
      const fullHand = Number(viewer.hand_count || 0) >= 7;
      faxBtn.textContent = fullHand ? "➡️ أنهِ الدور" : `✋ فاكس (${faxRem} متبقية)`;
      const canForcePassEmptyFinal =
        (room.done_caller_id !== null && room.deck_count === 0) || fullHand;
      faxBtn.disabled = !isTurn || (faxRem <= 0 && !canForcePassEmptyFinal) || state.busy;
      $("doneBtn").disabled =
        !isTurn ||
        !viewer.can_declare_done ||
        room.done_caller_id !== null ||
        state.busy;
    }

    // While another player's draw is still on screen, hold the turn where it was.
    if (state.opponentDraw && Date.now() < state.opponentDraw.until) {
      const banner = $("turnBanner");
      banner.textContent = `🂠 ${state.opponentDraw.name} بيسحب ورقة...`;
      banner.className = "turn-banner";
      $("faxBtn").disabled = true;
      $("doneBtn").disabled = true;
      $("deckClickTarget").classList.remove("can-draw");
    }
  }

  function renderActionChoice(room) {
    const box = $("actionChoiceBox");
    const choice = room.action_choice;
    if (!box) return;
    if (!choice) {
      box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");

    const build = (slotEl, kind, type, label, description) => {
      if (!slotEl) return;
      slotEl.className = `action-choice-slot action-${type} ${state.busy ? "is-busy" : ""}`;
      slotEl.innerHTML = "";

      const tag = document.createElement("span");
      tag.className = "choice-slot-tag";
      tag.textContent = kind === "new" ? "الكرت الجديد" : "اللي معاك";

      const icon = document.createElement("span");
      icon.className = "choice-slot-icon";
      icon.textContent = ACTION_ICONS[type] || "⚡";

      const name = document.createElement("strong");
      name.className = "choice-slot-name";
      name.textContent = label || ACTION_LABELS[type] || "";

      const keep = document.createElement("span");
      keep.className = "choice-slot-keep";
      keep.textContent = "احتفظ بهذا";

      slotEl.appendChild(tag);
      slotEl.appendChild(icon);
      slotEl.appendChild(name);
      if (description) {
        const desc = document.createElement("span");
        desc.className = "choice-slot-desc";
        desc.textContent = description;
        slotEl.appendChild(desc);
      }
      slotEl.appendChild(keep);
      slotEl.disabled = state.busy;
      slotEl.onclick = () => handleActionChoice(kind);
    };

    build($("actionChoiceNew"), "new", choice.drawn, choice.drawn_label, choice.drawn_description);
    build($("actionChoiceHeld"), "held", choice.held, choice.held_label, choice.held_description);
  }

  function renderLogList(container, logs) {
    container.innerHTML = "";
    const reversed = [...(logs || [])].reverse();
    reversed.forEach((entry) => {
      const item = document.createElement("div");
      item.className = `log-item kind-${entry.kind || "info"}`;
      item.textContent = entry.message;
      container.appendChild(item);
    });
  }

  function openTargetModal(actionType) {
    const room = state.room;
    if (!room) return;
    const others = room.players.filter((p) => p.id !== state.playerId);

    $("targetModalTitle").textContent =
      actionType === "thief" ? "🕵️ استخدام كرت الحرامي" : "🔄 استخدام كرت التبديل";
    $("targetModalDesc").textContent =
      actionType === "thief"
        ? "اختر اللاعب الذي تريد السرقة منه، وبعدها هتختار الورقة بنفسك من ورق ظهره (إذا كان يملك الحماية فسينعكس التأثير!):"
        : "اختر اللاعب الذي تريد تبديل كامل ورق أرقامك معه (يخترق كرت الحماية):";

    const list = $("targetPlayersList");
    list.innerHTML = "";
    others.forEach((p) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-sky target-btn";
      const eligible = actionType === "swap" || p.hand_count > 0;
      btn.disabled = !eligible || state.busy;

      const left = document.createElement("span");
      left.textContent = `${p.name}${p.is_done_caller ? " (قال طلعت)" : ""}`;
      const right = document.createElement("span");
      right.textContent = `${p.hand_count} ورقات • ${p.total_score} ن`;

      btn.appendChild(left);
      btn.appendChild(right);
      if (actionType === "thief") {
        // Step one of the thief: pick the victim, then pick the card itself.
        btn.addEventListener("click", () => openThiefPickModal(p));
      } else {
        btn.addEventListener("click", () => handlePlayAction(p.id));
      }
      list.appendChild(btn);
    });

    $("targetModal").classList.remove("hidden");
  }

  function openThiefPickModal(target) {
    const box = $("thiefPickCards");
    if (!box) return;
    const count = Number(target.hand_count || 0);
    $("targetModal").classList.add("hidden");
    $("thiefPickTitle").textContent = `🕵️ اختار ورقة من ورق ${target.name}`;
    $("thiefPickDesc").textContent =
      `ورق ${target.name} كله ظهر لضهره — دوس على الورقة اللي عايز تسرقها، وقيمتها مش هتظهر غير بعد ما تاخدها.`;
    box.innerHTML = "";
    for (let i = 0; i < count; i++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "thief-pick-card";
      btn.textContent = "؟";
      btn.disabled = state.busy;
      btn.addEventListener("click", () => handlePlayAction(target.id, i, count));
      box.appendChild(btn);
    }
    $("thiefPickModal").classList.remove("hidden");
  }

  // Overall standings, with the places that changed this round marked.
  function renderStandings(summary) {
    const box = $("resultStandings");
    if (!box || !summary || !summary.results) return;
    box.innerHTML = "";

    const rows = [...summary.results].sort((a, b) => b.new_total - a.new_total);
    const before = [...summary.results].sort(
      (a, b) => b.new_total - b.delta - (a.new_total - a.delta)
    );
    const oldRank = new Map(before.map((r, i) => [r.player_id, i + 1]));

    rows.forEach((r, idx) => {
      const rank = idx + 1;
      const move = (oldRank.get(r.player_id) || rank) - rank;
      const row = document.createElement("div");
      row.className = [
        "standing-row",
        r.player_id === state.playerId ? "is-self" : "",
        move > 0 ? "moved-up" : move < 0 ? "moved-down" : "",
      ]
        .filter(Boolean)
        .join(" ");
      row.style.animationDelay = `${idx * 80}ms`;

      const pos = document.createElement("span");
      pos.className = "standing-pos";
      pos.textContent = String(rank);

      const name = document.createElement("span");
      name.className = "standing-name";
      name.textContent = r.name;
      if (r.is_done_caller || r.pressed_done) {
        name.appendChild(doneCheckBadge(Boolean(r.is_done_caller)));
      }

      const moveEl = document.createElement("span");
      moveEl.className = "standing-move";
      if (move > 0) moveEl.textContent = `\u25B2 ${move}`;
      else if (move < 0) moveEl.textContent = `\u25BC ${Math.abs(move)}`;

      const score = document.createElement("span");
      score.className = "standing-score";
      score.textContent = String(r.new_total);

      row.append(pos, name, moveEl, score);
      box.appendChild(row);
    });
  }

  function renderRoundResultModal(room) {
    const summary = room.round_summary;
    if (!summary) return;
    const isGameOver = room.phase === "game_over";
    const isHost = room.host_id === state.playerId;

    $("resultModalTitle").textContent = isGameOver
      ? `🏆 نهاية المباراة (الجولة ${summary.round_number})`
      : `📊 نتائج الجولة ${summary.round_number}`;

    const banner = $("resultModalBanner");
    banner.className = "result-banner";
    if (isGameOver) {
      const winnerNames = room.players
        .filter((p) => room.winner_ids.includes(p.id))
        .map((p) => p.name)
        .join(" و ");
      banner.textContent = `🎉 الفائز بالوصول إلى ${room.target_score}+ نقطة: ${winnerNames}!`;
    } else {
      const presserNames = (summary.results || [])
        .filter((r) => r.pressed_done)
        .map((r) => r.name);
      const presserCount = presserNames.length;
      if (summary.done_outcome === "solo") {
        banner.textContent = `✅ ${presserNames[0] || "اللي قال طلعت"} كان الوحيد اللي قال طلعت، فخد الجولة بمجموع أوراقه + 10 بونص مخاطرة، والباقي خدوا صفر.`;
      } else if (summary.done_outcome === "showdown") {
        banner.textContent = `⚔️ مواجهة طلعت بين ${presserCount} لاعبين (${presserNames.join(" و ")}): أعلى ورق بينهم خد الجولة، واللي خسر المقارنة اتخصم من رصيده نص مجموع أوراقه.`;
      } else if (summary.done_outcome === "invalid") {
        banner.className = "result-banner is-penalty";
        banner.textContent = "❌ كل اللي قالوا طلعت كان ورقهم غير صالح (تكرار أو من غير ورق) — محدش خد نقاط الجولة.";
      } else if (summary.reason === "all_hands_full") {
        banner.textContent =
          "🃏 كل الأيادي كملت ٧ أوراق ومحدش قال طلعت، فأعلى مجموع صحيح خد الجولة والباقي صفر.";
      } else {
        banner.textContent = "🃏 انتهى ورق الديك قبل ما حد يقول طلعت! أعلى مجموع صحيح غير مكرر خد الجولة.";
      }
    }

    // One unmistakable mark first: did I win or lose this round?
    const hero = $("resultHero");
    const mineResult = summary.results.find((r) => r.player_id === state.playerId);
    if (hero && mineResult) {
      const won = Boolean(mineResult.is_round_winner);
      hero.className = `result-hero ${won ? "is-win" : "is-loss"}`;
      $("resultHeroMark").textContent = won ? "\u2713" : "\u2715";
      $("resultHeroText").textContent = won ? "كسبت الجولة" : "خسرت الجولة";
      const d = Number(mineResult.delta || 0);
      $("resultHeroDelta").textContent = d > 0 ? `+${d} نقطة` : d < 0 ? `${d} نقطة` : "من غير نقاط";
    } else if (hero) {
      hero.className = "result-hero hidden";
    }

    // Plain explanation of how this round was decided for the viewer.
    const why = $("resultWhyBox");
    if (why) {
      why.innerHTML = "";
      why.classList.remove("is-loss");
      const mine = summary.results.find((r) => r.player_id === state.playerId);
      if (mine) {
        const head = document.createElement("h4");
        head.textContent = mine.is_round_winner ? "ليه كسبت؟" : "ليه خسرت؟";
        if (!mine.is_round_winner) why.classList.add("is-loss");
        why.appendChild(head);

        if (isGameOver) {
          const finalLine = document.createElement("p");
          finalLine.className = "why-verdict";
          finalLine.textContent = mine.is_round_winner
            ? `وصلت ${mine.new_total} نقطة وخلصت الماتش.`
            : `رصيدك النهائي ${mine.new_total} نقطة.`;
          why.appendChild(finalLine);
        }

        const verdict = document.createElement("p");
        verdict.className = "why-verdict";
        verdict.textContent = mine.verdict || "";
        why.appendChild(verdict);

        if (mine.reasons && mine.reasons.length) {
          const list = document.createElement("ul");
          mine.reasons.forEach((text) => {
            const li = document.createElement("li");
            li.textContent = text;
            list.appendChild(li);
          });
          why.appendChild(list);
        }
      }
    }

    renderStandings(summary);

    const table = $("resultPlayersTable");
    table.innerHTML = "";
    const sorted = [...summary.results].sort((a, b) => b.new_total - a.new_total);
    sorted.forEach((r) => {
      const row = document.createElement("div");
      row.className = `result-row ${r.is_round_winner ? "is-winner" : ""}`;

      const left = document.createElement("div");
      const title = document.createElement("div");
      title.style.fontWeight = "800";
      title.textContent = r.name;
      if (r.is_done_caller || r.pressed_done) {
        title.appendChild(doneCheckBadge(Boolean(r.is_done_caller)));
      }
      if (r.is_round_winner) {
        const star = document.createElement("span");
        star.className = "result-star";
        star.textContent = " ⭐";
        title.appendChild(star);
      }
      left.appendChild(title);

      const cardsDiv = document.createElement("div");
      cardsDiv.className = "result-cards";
      if (!r.hand || r.hand.length === 0) {
        const sp = document.createElement("span");
        sp.className = "muted-note";
        sp.textContent = "بدون ورق";
        cardsDiv.appendChild(sp);
      } else {
        r.hand.forEach((n) => {
          const c = document.createElement("span");
          c.className = `mini-revealed-card card-num-${n}`;
          c.textContent = String(n);
          cardsDiv.appendChild(c);
        });
        const sumInfo = document.createElement("span");
        sumInfo.className = "muted-note";
        sumInfo.textContent = r.has_duplicate
          ? ` (مكرر — مستبعد! المجموع ${r.hand_sum})`
          : ` = ${r.hand_sum}`;
        cardsDiv.appendChild(sumInfo);
      }
      left.appendChild(cardsDiv);

      const right = document.createElement("div");
      right.style.textAlign = "left";
      const deltaText = r.delta > 0 ? `+${r.delta}` : r.delta < 0 ? `${r.delta}` : "0";
      const deltaLine = document.createElement("div");
      deltaLine.style.fontWeight = "900";
      deltaLine.style.color = r.delta > 0 ? "#059669" : r.delta < 0 ? "#dc2626" : "#64748b";
      deltaLine.textContent = `الجولة: ${deltaText}`;

      if (r.penalty > 0) {
        const penaltyLine = document.createElement("div");
        penaltyLine.className = "muted-note";
        penaltyLine.textContent = `خصم نص الورق: -${r.penalty}`;
        right.appendChild(penaltyLine);
      }

      const totalLine = document.createElement("div");
      totalLine.style.fontWeight = "900";
      totalLine.style.color = "#b45309";
      totalLine.textContent = `الإجمالي: ${r.new_total} / ${room.target_score}`;

      right.appendChild(deltaLine);
      right.appendChild(totalLine);

      row.appendChild(left);
      row.appendChild(right);
      table.appendChild(row);
    });

    const footer = $("resultModalFooter");
    footer.innerHTML = "";
    const gateBtn = document.createElement("button");
    gateBtn.type = "button";
    gateBtn.className = "btn btn-primary btn-lg";
    gateBtn.textContent = isGameOver ? "🔄 بدء مباراة جديدة" : "➡️ بدء الجولة التالية";
    gateBtn.dataset.gate = isGameOver ? "match" : "round";
    gateBtn.addEventListener("click", () => (isGameOver ? handleStartGame() : handleNextRound()));
    footer.appendChild(gateBtn);
    const gateNote = document.createElement("span");
    gateNote.className = "muted-note";
    gateNote.id = "resultGateNote";
    footer.appendChild(gateNote);

    $("roundResultModal").classList.remove("hidden");
    syncResultFooterGate();
  }

  // --- Action Handlers ---
  async function handleCreateRoom(e) {
    e.preventDefault();
    if (state.busy) return;
    state.busy = true;
    try {
      const data = await apiFetch("/api/rooms", {
        method: "POST",
        body: JSON.stringify({
          player_name: $("createNameInput").value,
          max_players: Number($("createMaxPlayers").value),
          target_score: Number($("createTargetScore").value),
          bot_difficulty: $("createBotLevel").value,
          action_cards_always_unlocked: $("createAlwaysUnlocked").checked,
        }),
      });
      state.roomCode = data.room.code;
      state.playerId = data.player_id;
      state.playerToken = data.player_token;
      saveSession();
      state.busy = false;
      applyRoomState(data.room);
      connectStream();
      showToast(`تم إنشاء الغرفة ${data.room.code}`, "success");
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
    }
  }

  async function handleJoinRoom(e) {
    e.preventDefault();
    if (state.busy) return;
    const code = $("joinCodeInput").value.trim().toUpperCase();
    if (!code) return;
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(code)}/join`, {
        method: "POST",
        body: JSON.stringify({ player_name: $("joinNameInput").value }),
      });
      state.roomCode = data.room.code;
      state.playerId = data.player_id;
      state.playerToken = data.player_token;
      saveSession();
      state.busy = false;
      applyRoomState(data.room);
      connectStream();
      showToast(`انضممت إلى الغرفة ${data.room.code}`, "success");
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
    }
  }

  async function handleAddBot() {
    if (state.busy) return;
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/bots`, { method: "POST" });
      state.busy = false;
      applyRoomState(data.room);
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
    }
  }

  async function handleRemovePlayer(targetId) {
    if (state.busy) return;
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/players/${targetId}`, {
        method: "DELETE",
      });
      state.busy = false;
      applyRoomState(data.room);
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
    }
  }

  async function handleBotLevelChange() {
    if (state.busy || !state.room) return;
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/settings`, {
        method: "PATCH",
        body: JSON.stringify({ bot_difficulty: $("lobbyBotLevelSelect").value }),
      });
      state.busy = false;
      applyRoomState(data.room);
      showToast(`مستوى البوت: ${BOT_LEVEL_LABELS[data.room.bot_difficulty] || ""}`, "success");
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      renderLobby();
    }
  }

  async function handleMaxPlayersChange() {
    if (state.busy || !state.room) return;
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/settings`, {
        method: "PATCH",
        body: JSON.stringify({ max_players: Number($("lobbyMaxPlayersSelect").value) }),
      });
      state.busy = false;
      applyRoomState(data.room);
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      renderLobby();
    }
  }

  async function handleStartGame() {
    if (state.busy) return;
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/start`, { method: "POST" });
      state.busy = false;
      applyRoomState(data.room);
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      render();
    }
  }

  async function handleNextRound() {
    if (state.busy) return;
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/next-round`, { method: "POST" });
      state.busy = false;
      applyRoomState(data.room);
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      render();
    }
  }

  async function handleDraw() {
    if (state.opponentDraw && Date.now() < state.opponentDraw.until) return;
    if (state.busy) return;
    unlockAudio();
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/draw`, { method: "POST" });
      state.busy = false;
      if (data.outcome && data.outcome.shield_saved) {
        showToast(
          `🛡️ سحبت ${data.outcome.drawn} مكرراً، لكن حماية التكرار أنقذت أوراقك!`,
          "success"
        );
      } else if (data.outcome && data.outcome.busted) {
        showToast(`سحبت الرقم ${data.outcome.drawn} فتكرر! رميت أوراقك وعُدت للصفر.`, "error");
      } else if (data.outcome && data.outcome.drawn_action) {
        showToast(
          `⚡ سحبت كرت أكشن «${ACTION_LABELS[data.outcome.drawn_action] || ""}» ومحفوظ معاك لأواخر الجولة.`,
          "success"
        );
      } else if (data.outcome) {
        showToast(`سحبت الرقم ${data.outcome.drawn}`, "success");
      }
      applyRoomState(data.room);
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      render();
    }
  }

  async function handleFax() {
    if (state.busy) return;
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/fax`, { method: "POST" });
      state.busy = false;
      applyRoomState(data.room);
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      render();
    }
  }

  async function handleDone() {
    if (state.busy) return;
    state.busy = true;
    // Say it right on the click, while the browser still counts it as a gesture.
    playTalaatVoice("call");
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/done`, { method: "POST" });
      state.busy = false;
      applyRoomState(data.room);
      showToast(
        "قلت طلعت! ورقك وقف عند كده ومش هتسحب تاني في الجولة دي — وكرت الأكشن بتاعك محفوظ لآخر الجولة.",
        "success",
      );
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      render();
    }
  }

  async function handleJoinDone() {
    if (state.busy) return;
    state.busy = true;
    playTalaatVoice("challenge");
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/done`, { method: "POST" });
      state.busy = false;
      applyRoomState(data.room);
      showToast(
        "قلت طلعت كمان! ورقك وقف زي ما هو ومش هتسحب تاني في اللفة دي — المقارنة بين كل اللي قالوا طلعت وأعلى ورق فيهم هياخد الجولة.",
        "success",
      );
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      render();
    }
  }

  async function handleSkipFinalAction() {
    if (state.busy) return;
    state.busy = true;
    $("actionPhasePrompt").classList.add("hidden");
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/final-action`, {
        method: "POST",
        body: JSON.stringify({ skip: true }),
      });
      state.busy = false;
      applyRoomState(data.room);
      showToast("سيبت الكرت — الجولة بتتحسب.", "info");
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      render();
    }
  }

  async function handlePlayAction(targetId, cardIndex = null, handCount = null) {
    if (state.busy) return;
    state.busy = true;
    $("targetModal").classList.add("hidden");
    $("thiefPickModal").classList.add("hidden");
    try {
      const inActionPhase = Boolean(state.room && state.room.action_phase_active);
      const endpoint = inActionPhase ? "final-action" : "action";
      const payload = { target_id: targetId };
      if (cardIndex !== null && cardIndex !== undefined) {
        payload.card_index = cardIndex;
      }
      if (handCount !== null && handCount !== undefined) {
        // The server rejects the pick if that hand changed under us.
        payload.hand_count = handCount;
      }
      const data = await apiFetch(`/api/rooms/${state.roomCode}/${endpoint}`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      state.busy = false;
      if (data.outcome) {
        if (data.outcome.action === "thief") {
          if (data.outcome.reflected) {
            showToast("🛡️ اللاعب المستهدف يملك الحماية وانعكس التأثير عليك!", "error");
          } else {
            showToast(`🕵️ سرقت الورقة رقم ${data.outcome.stolen_card_for_actor}!`, "success");
          }
        } else if (data.outcome.action === "swap") {
          showToast(
            data.outcome.pierced_shield
              ? "🔄 تم التبديل واخترقت كرت الحماية بنجاح!"
              : "🔄 تم تبديل ورقك بالكامل بنجاح!",
            "success"
          );
        }
      }
      applyRoomState(data.room);
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      render();
    }
  }

  async function handleActionChoice(keep) {
    if (state.busy) return;
    unlockAudio();
    state.busy = true;
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/action-choice`, {
        method: "POST",
        body: JSON.stringify({ keep }),
      });
      state.busy = false;
      if (data.outcome) {
        showToast(
          `⚡ احتفظت بكرت «${ACTION_LABELS[data.outcome.kept_action] || ""}» ورميت الآخر في المرمى.`,
          "success"
        );
      }
      applyRoomState(data.room);
    } catch (err) {
      state.busy = false;
      showToast(err.message, "error");
      render();
    }
  }

  // Header avatar: tap it to see the whole photo, tap anywhere to close.
  function wirePhotoViewer() {
    const avatar = $("brandAvatar");
    const viewer = $("photoViewer");
    const full = $("photoViewerImg");
    const photo = $("brandPhoto");
    if (!avatar || !viewer || !full) return;
    avatar.addEventListener("click", () => {
      if (photo) full.src = photo.src;
      viewer.classList.remove("hidden");
    });
    viewer.addEventListener("click", () => viewer.classList.add("hidden"));
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") viewer.classList.add("hidden");
    });
  }

  function bindEvents() {
    $("createRoomForm").addEventListener("submit", handleCreateRoom);
    $("joinRoomForm").addEventListener("submit", handleJoinRoom);
    $("addBotBtn").addEventListener("click", handleAddBot);
    $("lobbyMaxPlayersSelect").addEventListener("change", handleMaxPlayersChange);
    if ($("lobbyBotLevelSelect")) {
      $("lobbyBotLevelSelect").addEventListener("change", handleBotLevelChange);
    }
    $("startGameBtn").addEventListener("click", handleStartGame);
    if ($("guestStartBtn")) $("guestStartBtn").addEventListener("click", handleStartGame);
    wireReactions();
    $("deckClickTarget").addEventListener("click", handleDraw);
    $("faxBtn").addEventListener("click", handleFax);
    $("doneBtn").addEventListener("click", handleDone);
    $("postDrawDoneBtn").addEventListener("click", handleDone);
    if ($("joinDoneBtn")) {
      $("joinDoneBtn").addEventListener("click", handleJoinDone);
    }
    $("postDrawContinueBtn").addEventListener("click", handleFax);

    if ($("actionPhaseUseBtn")) {
      $("actionPhaseUseBtn").addEventListener("click", () => {
        $("actionPhasePrompt").classList.add("hidden");
        openPromptTarget();
      });
      $("actionPhaseSkipBtn").addEventListener("click", handleSkipFinalAction);
    }

    probeAllCustomSfx();
    wirePhotoViewer();
    wireTargetChoice();
    wireBotLevelChoice();
    wireHomeChoices();

    const drawRevealEl = $("drawReveal");
    if (drawRevealEl) {
      drawRevealEl.addEventListener("click", () => {
        clearTimeout(drawRevealTimer);
        hideDrawReveal();
      });
    }

    $("toggleTrackerBtn").addEventListener("click", () => {
      state.trackerVisible = !state.trackerVisible;
      $("discardTrackerDrawer").classList.toggle("hidden", !state.trackerVisible);
    });

    const toggleSidebar = () => {
      state.sidebarVisible = !state.sidebarVisible;
      syncSidebarVisibility();
    };
    $("toggleSidebarBtn").addEventListener("click", toggleSidebar);
    $("closeLogPanelBtn").addEventListener("click", () => {
      state.sidebarVisible = false;
      syncSidebarVisibility();
    });

    $("copyCodeBtn").addEventListener("click", async () => {
      if (!state.room) return;
      try {
        await navigator.clipboard.writeText(state.room.code);
        showToast("تم نسخ كود الغرفة!", "success");
      } catch (_) {
        showToast(`كود الغرفة: ${state.room.code}`);
      }
    });

    $("copyLinkBtn").addEventListener("click", async () => {
      if (!state.room) return;
      const url = `${window.location.origin}/?room=${encodeURIComponent(state.room.code)}`;
      try {
        await navigator.clipboard.writeText(url);
        showToast("تم نسخ رابط الدعوة!", "success");
      } catch (_) {
        showToast(url);
      }
    });

    $("leaveSessionBtn").addEventListener("click", () => {
      clearSession();
      showToast("تم الخروج من الغرفة.");
    });

    $("soundToggleBtn").addEventListener("click", () => {
      state.soundEnabled = !state.soundEnabled;
      $("soundToggleBtn").textContent = state.soundEnabled ? "🔊 الصوت" : "🔇 صامت";
      if (state.soundEnabled) {
        // Immediate proof that the phone actually opened its audio output.
        unlockAudio();
        playNote(660, 990, 0.16, "triangle", 0.08, 0);
      }
    });

    $("rulesBtn").addEventListener("click", () => $("rulesModal").classList.remove("hidden"));
    $("closeRulesModal").addEventListener("click", () => $("rulesModal").classList.add("hidden"));
    $("closeTargetModal").addEventListener("click", () => {
      $("targetModal").classList.add("hidden");
      reopenActionPhasePrompt();
    });
    if ($("closeThiefPickModal")) {
      $("closeThiefPickModal").addEventListener("click", () => {
        $("thiefPickModal").classList.add("hidden");
        reopenActionPhasePrompt();
      });
    }
    // Audio has to be opened inside a real gesture, and phones re-suspend it later,
    // so every tap is an opportunity to unlock it again.
    ["pointerdown", "touchstart", "keydown"].forEach((evt) => {
      document.addEventListener(evt, unlockAudio, { passive: true });
    });
    // A phone that slept comes back to a board it may have missed updates for.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) resyncRoom();
    });
    window.addEventListener("online", resyncRoom);
  }

  async function init() {
    bindEvents();
    setInterval(() => {
      updateTurnTimerUI();
      syncResultFooterGate();
    }, 250);

    const params = new URLSearchParams(window.location.search);
    const inviteCode = (params.get("room") || "").trim().toUpperCase();
    if (inviteCode) {
      $("joinCodeInput").value = inviteCode;
    }

    const saved = loadSession();
    // An invite link must win over whatever room this tab last sat in, otherwise
    // a guest who has used the app before lands straight back in the old room.
    const inviteBeatsSession = Boolean(
      inviteCode && saved && saved.roomCode && saved.roomCode.toUpperCase() !== inviteCode
    );
    if (saved && saved.roomCode && saved.playerToken && !inviteBeatsSession) {
      state.roomCode = saved.roomCode;
      state.playerId = saved.playerId;
      state.playerToken = saved.playerToken;
      // Put this tab's own seat in its link straight away, so a tab that dies can
      // come back to the same hand even after session storage is gone.
      saveSession();
      try {
        const data = await apiFetch(`/api/rooms/${encodeURIComponent(state.roomCode)}`);
        applyRoomState(data.room);
        connectStream();
      } catch (_) {
        clearSession();
      }
    } else {
      render();
      if (inviteCode) {
        // Land on the join form with the code filled in, cursor in the name field.
        showHomePanel("join");
        $("joinCodeInput").value = inviteCode;
        const nameInput = $("joinNameInput");
        if (nameInput) {
          nameInput.focus();
        }
        showToast(`دعوة للغرفة ${inviteCode} — اكتب اسمك وادخل`, "success");
      }
    }
  }

  init();
})();

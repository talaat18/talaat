(() => {
  "use strict";

  const SESSION_KEY = "talaat_session_v1";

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
  };

  const $ = (id) => document.getElementById(id);

  function showToast(message, type = "info") {
    const container = $("toastContainer");
    const el = document.createElement("div");
    el.className = `toast ${type === "error" ? "toast-error" : type === "success" ? "toast-success" : ""}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3500);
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
  }

  function loadSession() {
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

    if (prevPhase !== "playing" && roomData.phase === "playing") {
      $("roundResultModal").classList.add("hidden");
    }

    state.turnDeadlineMs =
      roomData.phase === "playing"
        ? Date.now() + Number(roomData.turn_seconds_remaining || 0) * 1000
        : 0;
    state.lastTimerBeepSec = -1;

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
      cardEl.textContent = String(num);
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

  function updateTurnTimerUI() {
    const badge = $("turnTimerBadge");
    if (!badge) return;
    if (!state.room || state.room.phase !== "playing" || !state.turnDeadlineMs) {
      badge.textContent = "⏱️ --";
      badge.className = "turn-timer-pill";
      return;
    }
    const secs = Math.max(0, Math.ceil((state.turnDeadlineMs - Date.now()) / 1000));
    badge.textContent = `⏱️ ${secs} ث`;
    if (secs <= 5) {
      badge.className = "turn-timer-pill timer-danger";
      if (state.room.is_viewer_turn && secs > 0 && secs !== state.lastTimerBeepSec) {
        state.lastTimerBeepSec = secs;
        playNote(680, 620, 0.05, "sine", 0.04, 0);
      }
    } else if (secs <= 10) {
      badge.className = "turn-timer-pill timer-warning";
    } else {
      badge.className = "turn-timer-pill";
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
  }

  function render() {
    const homeEl = $("homeScreen");
    const lobbyEl = $("lobbyScreen");
    const gameEl = $("gameScreen");
    const leaveBtn = $("leaveSessionBtn");

    syncSidebarVisibility();

    // The play surface takes over the whole viewport (arcade shell, no page scroll).
    document.body.classList.toggle("in-game", !!state.room && state.room.phase !== "lobby");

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
          ? "إنت اللي أعلنت Done، فبتاخد دورك آخر واحد في المرحلة دي. الجولة هتتحسب بعد ما تقرر."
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
      lapsBadge.textContent = `🏁 اللفات: ${lapsDone} (Done متاح)`;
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
        turnBanner.textContent = room.awaiting_post_draw_done_choice
          ? "🎯 دورك: أعلن Done أو أنهِ الدور!"
          : "🎯 دورك! اسحب من الكومة";
        turnBanner.className = "turn-banner my-turn";
      } else {
        turnBanner.textContent = `⏳ دور: ${currentPlayer ? currentPlayer.name : "..."}`;
        turnBanner.className = "turn-banner";
      }
    } else {
      turnBanner.textContent = room.phase === "game_over" ? "🏆 انتهت المباراة!" : "📊 انتهت الجولة!";
      turnBanner.className = "turn-banner";
    }

    const finalLapEl = $("finalLapAlert");
    if (room.done_caller_id && room.phase === "playing") {
      const caller = room.players.find((p) => p.id === room.done_caller_id);
      finalLapEl.textContent = `🎉 أعلن ${caller ? caller.name : ""} «Done»! اللفة الأخيرة جارية — متبقي ${room.final_lap_remaining} لاعب لاتخاذ قرارهم الأخير قبل كشف الورق!`;
      finalLapEl.classList.remove("hidden");
    } else {
      finalLapEl.classList.add("hidden");
    }

    // Center interactive Deck state
    const canDraw =
      room.phase === "playing" &&
      isMyTurn &&
      !room.awaiting_post_draw_done_choice &&
      !room.action_choice &&
      room.deck_count > 0 &&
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

      const scorePill = document.createElement("span");
      scorePill.className = "seat-score-pill";
      scorePill.textContent = `${p.total_score} / ${room.target_score} ن`;

      head.appendChild(nameWrap);
      head.appendChild(scorePill);
      seat.appendChild(head);

      if (p.is_done_caller) {
        const flag = document.createElement("div");
        flag.className = "seat-done-flag";
        flag.innerHTML = '<span class="seat-done-flag-icon">🏁</span> أعلن Done';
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
        tag.textContent = "🏁 Done";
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

  function renderMyHand(room, viewer) {
    if (!viewer) return;

    renderActionChoice(room);

    $("myAvatarBadge").textContent = (viewer.name || "أ").slice(0, 1);
    $("myPlayerName").textContent = viewer.name;
    $("myTotalScore").textContent = String(viewer.total_score);
    $("myTargetRef").textContent = String(room.target_score);
    $("myDoneTag").classList.toggle("hidden", !viewer.is_done_caller);

    const hand = viewer.hand || [];
    $("myCardCount").textContent = String(hand.length);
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

        const topCorner = document.createElement("span");
        topCorner.className = "card-corner";
        topCorner.textContent = String(n);

        const center = document.createElement("span");
        center.className = "card-center";
        center.textContent = String(n);

        const bottomCorner = document.createElement("span");
        bottomCorner.className = "card-footer";
        bottomCorner.textContent = freq[n] > 1 ? "مكرر!" : "◆";

        card.appendChild(topCorner);
        card.appendChild(center);
        card.appendChild(bottomCorner);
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
      myDoneFlag.classList.toggle("hidden", !iAmCaller);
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
      faxBtn.textContent = `✋ فاكس (${faxRem} متبقية)`;
      const canForcePassEmptyFinal = room.done_caller_id !== null && room.deck_count === 0;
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

    const build = (slotEl, kind, type, label) => {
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
      slotEl.appendChild(keep);
      slotEl.disabled = state.busy;
      slotEl.onclick = () => handleActionChoice(kind);
    };

    build($("actionChoiceNew"), "new", choice.drawn, choice.drawn_label);
    build($("actionChoiceHeld"), "held", choice.held, choice.held_label);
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
        ? "اختر اللاعب الذي تريد سرقة ورقة عشوائية منه (إذا كان يملك الحماية فسينعكس التأثير!):"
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
      left.textContent = `${p.name}${p.is_done_caller ? " (أعلن Done)" : ""}`;
      const right = document.createElement("span");
      right.textContent = `${p.hand_count} ورقات • ${p.total_score} ن`;

      btn.appendChild(left);
      btn.appendChild(right);
      btn.addEventListener("click", () => handlePlayAction(p.id));
      list.appendChild(btn);
    });

    $("targetModal").classList.remove("hidden");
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
    } else if (summary.done_outcome === "correct_solo") {
      banner.textContent = "✅ إعلان Done صحيح! حصل صاحبه على مجموع أوراقه + 10 نقاط بونص مخاطرة.";
    } else if (summary.done_outcome === "correct_tie") {
      banner.textContent = "🤝 تعادل على أعلى مجموع صحيح! حصل كل متعادل على نصف النقاط + 10 بونص كاملة لصاحب Done.";
    } else if (summary.done_outcome === "wrong") {
      banner.className = "result-banner is-penalty";
      banner.textContent = "❌ إعلان Done خاطئ! تم خصم نصف المجموع الكلي لصاحبه (بحد أدنى 0).";
    } else {
      banner.textContent = "🃏 انتهى ورق الديك! فاز صاحب أعلى مجموع صحيح غير مكرر.";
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
      title.textContent = `${r.name}${r.is_done_caller ? " 🏁 (Done)" : ""}${r.is_round_winner ? " ⭐" : ""}`;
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
    if (isHost) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-primary btn-lg";
      btn.textContent = isGameOver ? "🔄 بدء مباراة جديدة" : "➡️ بدء الجولة التالية";
      btn.addEventListener("click", () => (isGameOver ? handleStartGame() : handleNextRound()));
      footer.appendChild(btn);
    } else {
      const wait = document.createElement("span");
      wait.className = "muted-note";
      wait.textContent = isGameOver
        ? "في انتظار منشئ الغرفة لبدء مباراة جديدة..."
        : "في انتظار منشئ الغرفة لبدء الجولة التالية...";
      footer.appendChild(wait);
    }

    $("roundResultModal").classList.remove("hidden");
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
    try {
      const data = await apiFetch(`/api/rooms/${state.roomCode}/done`, { method: "POST" });
      state.busy = false;
      applyRoomState(data.room);
      showToast("أعلنت Done! بدأت اللفة الأخيرة — وكرت الأكشن بتاعك محفوظ لآخر الجولة.", "success");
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

  async function handlePlayAction(targetId) {
    if (state.busy) return;
    state.busy = true;
    $("targetModal").classList.add("hidden");
    try {
      const inActionPhase = Boolean(state.room && state.room.action_phase_active);
      const endpoint = inActionPhase ? "final-action" : "action";
      const data = await apiFetch(`/api/rooms/${state.roomCode}/${endpoint}`, {
        method: "POST",
        body: JSON.stringify({ target_id: targetId }),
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
    $("deckClickTarget").addEventListener("click", handleDraw);
    $("faxBtn").addEventListener("click", handleFax);
    $("doneBtn").addEventListener("click", handleDone);
    $("postDrawDoneBtn").addEventListener("click", handleDone);
    $("postDrawContinueBtn").addEventListener("click", handleFax);

    if ($("actionPhaseUseBtn")) {
      $("actionPhaseUseBtn").addEventListener("click", () => {
        $("actionPhasePrompt").classList.add("hidden");
        openPromptTarget();
      });
      $("actionPhaseSkipBtn").addEventListener("click", handleSkipFinalAction);
    }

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
    // Audio has to be opened inside a real gesture, and phones re-suspend it later,
    // so every tap is an opportunity to unlock it again.
    ["pointerdown", "touchstart", "keydown"].forEach((evt) => {
      document.addEventListener(evt, unlockAudio, { passive: true });
    });
  }

  async function init() {
    bindEvents();
    setInterval(updateTurnTimerUI, 250);

    const params = new URLSearchParams(window.location.search);
    const inviteCode = params.get("room");
    if (inviteCode) {
      $("joinCodeInput").value = inviteCode.trim().toUpperCase();
    }

    const saved = loadSession();
    if (saved && saved.roomCode && saved.playerToken) {
      state.roomCode = saved.roomCode;
      state.playerId = saved.playerId;
      state.playerToken = saved.playerToken;
      try {
        const data = await apiFetch(`/api/rooms/${encodeURIComponent(state.roomCode)}`);
        applyRoomState(data.room);
        connectStream();
      } catch (_) {
        clearSession();
      }
    } else {
      render();
    }
  }

  init();
})();

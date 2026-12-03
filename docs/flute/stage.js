// The big screen for the flute party: makes a room, shows its QR code, and plays every phone that joins.
// Copied from docs/play/stage.js (flute only) and made for a room full of people:
//   - each phone gets an animal and a colour, sent back to it, so players can find themselves;
//   - a scrolling "sky" where every player's notes draw a trail in their colour (height = note);
//   - an optional backing beat (drums, bass, chords in C) that the pentatonic flutes always fit;
//   - the flutes get quieter together as more people blow, so a crowd doesn't distort.
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const R = window.Relay, FC = window.FluteCore;
  const SILENT_MS = 700, GONE_MS = 20000, STEPS = 8, SCALE = "pentatonic";
  const ANIMALS = [["🦊", "Fox"], ["🐼", "Panda"], ["🐸", "Frog"], ["🐙", "Octopus"], ["🦁", "Lion"], ["🐧", "Penguin"], ["🦄", "Unicorn"],
    ["🐯", "Tiger"], ["🐨", "Koala"], ["🦉", "Owl"], ["🐬", "Dolphin"], ["🐝", "Bee"], ["🦋", "Butterfly"], ["🐢", "Turtle"], ["🦜", "Parrot"],
    ["🐳", "Whale"], ["🦒", "Giraffe"], ["🐰", "Bunny"], ["🦩", "Flamingo"], ["🐻", "Bear"], ["🐱", "Cat"], ["🐶", "Dog"], ["🦔", "Hedgehog"],
    ["🐲", "Dragon"], ["🦀", "Crab"], ["🐌", "Snail"], ["🦘", "Kangaroo"], ["🐘", "Elephant"], ["🦭", "Seal"], ["🐞", "Ladybird"]];
  const COLORS = ["#ff8a5a", "#5aa8ff", "#3dd6a3", "#c792ff", "#ffc23d", "#ff6b9a", "#6be0ff", "#b8e05a", "#ff9f43", "#a3a8ff"];

  // ---------- room ----------
  const q = new URLSearchParams(location.search);
  let room = R.cleanRoom(location.hash.slice(1));
  if (!room) { room = R.newRoom(); history.replaceState(null, "", location.pathname + location.search.replace(/[?&]host\b/, "") + "#" + room); }
  const T = R.topics(room);
  let client = null, brokerIx = Math.max(0, Math.min(R.BROKERS.length - 1, +q.get("b") || 0));
  window.__stage = { room, players: null, broker: null };

  function showJoin() {
    const u = new URL("play.html", location.href);
    u.hash = ""; u.search = `?r=${room}&b=${brokerIx}`;
    $("code").textContent = room;
    $("shortUrl").textContent = (location.host + location.pathname).replace(/index\.html$/, "").replace(/\/$/, "");
    try {
      const qr = qrcode(0, "M"); qr.addData(u.href); qr.make();
      $("qr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 1, scalable: true });
    } catch { $("qr").textContent = "(QR code didn't load)"; }
    window.__stage.joinUrl = u.href;
  }
  showJoin();

  async function connect() {
    $("relayPill").textContent = "connecting…"; $("relayPill").className = "pill";
    try {
      const { client: c, index } = await R.connectAny(brokerIx, {}, (b) => { $("relayPill").textContent = "connecting to " + b.name + "…"; });
      client = c;
      if (index !== brokerIx) { brokerIx = index; showJoin(); }
      window.__stage.broker = R.BROKERS[brokerIx].name;
      c.subscribe(T.phones);
      c.onmessage = onMessage;
      c.onclose = () => { client = null; $("relayPill").textContent = "connection lost: reconnecting…"; $("relayPill").className = "pill bad"; setTimeout(connect, 1000); };
      $("relayPill").textContent = "online"; $("relayPill").className = "pill on";
      hello();
    } catch (e) {
      $("relayPill").textContent = "offline: retrying"; $("relayPill").className = "pill bad";
      setTimeout(connect, 3000);
    }
  }
  const hello = () => { if (client && client.open) client.publish(T.stage, { t: "hello", n: players.size }); };
  setInterval(hello, 1000);

  // ---------- sound ----------
  let ctx = null, master = null, flutes = null, groove = null;
  function ensureAudio() {
    if (ctx) return ctx;
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
    master = ctx.createGain(); master.gain.value = volume();
    const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -14; comp.ratio.value = 6;
    master.connect(comp); comp.connect(ctx.destination);
    flutes = ctx.createGain(); flutes.connect(master);
    for (const p of players.values()) makeVoice(p);
    return ctx;
  }
  const volume = () => { const v = +$("vol").value / 100; return 1.1 * v * v; };
  $("vol").oninput = () => { if (master) master.gain.setTargetAtTime(volume(), ctx.currentTime, 0.05); };
  // Browsers only start sound after a click: the overlay asks for one, and any later click wakes it if it stopped.
  const gate = () => { $("soundGate").style.display = ctx && ctx.state === "running" ? "none" : "flex"; };
  async function wake() { ensureAudio(); if (ctx.state !== "running") { try { await ctx.resume(); } catch {} } gate(); }
  document.addEventListener("click", wake, true);
  setInterval(gate, 300);

  // The flute voice (copied from docs/play/stage.js): a sine with a little 2nd/3rd/4th harmonic plus band-passed noise
  // for "air", a 5.5 Hz vibrato whose depth comes from turning the phone, a short glide between notes, loudness = breath.
  class FluteVoice {
    constructor(out) {
      const t = ctx.currentTime;
      this.osc = ctx.createOscillator();
      this.osc.setPeriodicWave(ctx.createPeriodicWave(new Float32Array([0, 0, 0, 0, 0]), new Float32Array([0, 1, 0.18, 0.07, 0.03])));
      this.env = ctx.createGain(); this.env.gain.value = 0;
      this.lfo = ctx.createOscillator(); this.lfo.frequency.value = 5.5;
      this.vib = ctx.createGain(); this.vib.gain.value = 0;
      this.lfo.connect(this.vib); this.vib.connect(this.osc.detune);
      const noise = ctx.createBufferSource(), buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      noise.buffer = buf; noise.loop = true;
      this.bp = ctx.createBiquadFilter(); this.bp.type = "bandpass"; this.bp.Q.value = 2.5;
      this.air = ctx.createGain(); this.air.gain.value = 0.06;
      noise.connect(this.bp); this.bp.connect(this.air); this.air.connect(this.env);
      this.osc.connect(this.env); this.env.connect(out);
      this.osc.start(t); this.lfo.start(t); noise.start(t);
      this.nodes = [this.osc, this.lfo, noise];
      this.level = 0; this.midi = null;
    }
    set(midi, level, vibCents = 0, at = ctx.currentTime) {
      const f = FC.midiHz(midi);
      if (this.level < 0.01 || this.midi === null) { this.osc.frequency.setValueAtTime(f, at); this.bp.frequency.setValueAtTime(f * 2, at); }
      else { this.osc.frequency.setTargetAtTime(f, at, 0.008); this.bp.frequency.setTargetAtTime(f * 2, at, 0.008); }
      this.env.gain.setTargetAtTime(0.45 * Math.pow(level, 1.2), at, 0.012);
      this.vib.gain.setTargetAtTime(vibCents, at, 0.05);
      this.midi = midi; this.level = level;
    }
    quiet() { this.env.gain.setTargetAtTime(0, ctx.currentTime, 0.03); this.level = 0; }
    stop() { this.quiet(); setTimeout(() => this.nodes.forEach((n) => { try { n.stop(); } catch {} }), 400); }
  }
  const vibratoFor = (off) => Math.min(40, Math.max(0, Math.abs(off || 0) - 4) * 2); // cents: dead zone 4°, then 2 per degree

  // ---------- backing beat ----------
  // 88 BPM, one chord a bar: C, Am, F, G. The flutes play C pentatonic (C D E G A), which sits on all four.
  const CHORDS = [[48, [60, 64, 67]], [45, [57, 60, 64]], [41, [57, 60, 65]], [43, [55, 59, 62]]];
  class Groove {
    constructor() {
      this.out = ctx.createGain(); this.out.gain.value = 0.5; this.out.connect(master);
      const n = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate), d = n.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      this.noiseBuf = n; this.bpm = 88; this.on = false;
    }
    start() { this.on = true; this.i = 0; this.next = ctx.currentTime + 0.08; this.timer = setInterval(() => this.sched(), 25); }
    stop() { this.on = false; clearInterval(this.timer); }
    sched() {
      const eighth = 30 / this.bpm;
      while (this.next < ctx.currentTime + 0.15) { this.play(this.i, this.next, eighth); this.next += eighth; this.i++; }
    }
    play(i, t, e) {
      const k = i % 8, [root, chord] = CHORDS[Math.floor(i / 8) % 4];
      if (k === 0) chord.forEach((m) => this.pad(m, t, e * 8));
      if (k === 0 || k === 4) this.kick(t);
      if (k === 2 || k === 6) this.noise(t, "bandpass", 1800, 0.12, 0.12);
      if (k % 2 === 1) this.noise(t, "highpass", 7000, 0.05, 0.04);
      if (k === 0 || k === 3 || k === 4) this.bass(root, t, e * (k === 3 ? 1 : 2.5));
    }
    env(t, peak, attack, len) {
      const g = ctx.createGain(); g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(peak, t + attack); g.gain.setTargetAtTime(0, t + Math.max(attack, len - 0.1), 0.08);
      g.connect(this.out); return g;
    }
    pad(m, t, len) {
      const g = this.env(t, 0.03, 0.25, len), lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 1100; lp.connect(g);
      for (const [type, det] of [["triangle", 0], ["sawtooth", 7]]) {
        const o = ctx.createOscillator(); o.type = type; o.frequency.value = FC.midiHz(m); o.detune.value = det;
        o.connect(lp); o.start(t); o.stop(t + len + 0.6);
      }
    }
    bass(m, t, len) {
      const g = this.env(t, 0.22, 0.01, len), o = ctx.createOscillator(); o.type = "triangle"; o.frequency.value = FC.midiHz(m);
      o.connect(g); o.start(t); o.stop(t + len + 0.5);
    }
    kick(t) {
      const g = ctx.createGain(), o = ctx.createOscillator();
      o.frequency.setValueAtTime(150, t); o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
      g.gain.setValueAtTime(0.55, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
      o.connect(g); g.connect(this.out); o.start(t); o.stop(t + 0.3);
    }
    noise(t, type, hz, peak, len) {
      const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
      s.buffer = this.noiseBuf; f.type = type; f.frequency.value = hz;
      g.gain.setValueAtTime(peak, t); g.gain.exponentialRampToValueAtTime(0.001, t + len);
      s.connect(f); f.connect(g); g.connect(this.out); s.start(t); s.stop(t + len + 0.02);
    }
  }
  $("groove").onclick = async () => {
    await wake();
    if (!groove) groove = new Groove();
    if (groove.on) groove.stop(); else groove.start();
    $("groove").textContent = "Backing beat: " + (groove.on ? "on" : "off");
    $("groove").classList.toggle("on", groove.on);
  };

  // Test sound: a short flute phrase on its own voice
  let demo = null;
  $("testSound").onclick = async () => {
    await wake();
    if (!demo) demo = new FluteVoice(flutes);
    const t0 = ctx.currentTime + 0.03;
    [72, 76, 79, 84, 79, 76, 72].forEach((m, i) => demo.set(m, 0.75, 8, t0 + i * 0.28));
    demo.env.gain.setTargetAtTime(0, t0 + 7 * 0.28, 0.04); demo.level = 0;
  };
  $("full").onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(() => {}); };

  // ---------- players ----------
  const players = new Map();
  window.__stage.players = players;
  function freeAnimal() {
    const used = new Set([...players.values()].map((p) => p.ai));
    for (let i = 0; i < ANIMALS.length * 4; i++) if (!used.has(i)) return i;
    return players.size;
  }
  const meOf = (p) => ({ e: ANIMALS[p.ai % ANIMALS.length][0], a: p.label, c: p.color });
  function tell(p) { if (client && client.open) client.publish(T.to(p.id), { t: "me", me: meOf(p) }); }
  function getPlayer(id, m) {
    let p = players.get(id);
    if (p) return p;
    const ai = freeAnimal();
    p = { id, ai, color: COLORS[ai % COLORS.length], seen: 0, last: null, muted: false, silent: false, y: null, prevY: null };
    p.label = ANIMALS[ai % ANIMALS.length][1] + (ai >= ANIMALS.length ? " " + (Math.floor(ai / ANIMALS.length) + 1) : "");
    p.el = document.createElement("div"); p.el.className = "tile"; p.el.style.setProperty("--c", p.color);
    p.el.innerHTML = `<span class="em">${ANIMALS[ai % ANIMALS.length][0]}</span><div style="min-width:0"><div class="nm"></div><div class="sub"></div></div><span class="nt">–</span>`;
    p.q = (sel) => p.el.querySelector(sel);
    p.el.title = "Click to mute or unmute this player";
    p.el.onclick = () => { p.muted = !p.muted; p.el.classList.toggle("muted", p.muted); if (p.gain) p.gain.gain.setTargetAtTime(p.muted ? 0 : 1, ctx.currentTime, 0.03); };
    $("tiles").appendChild(p.el);
    players.set(id, p);
    makeVoice(p);
    return p;
  }
  function makeVoice(p) {
    if (!ctx || p.voice) return;
    p.gain = ctx.createGain(); p.gain.gain.value = p.muted ? 0 : 1; p.gain.connect(flutes);
    p.voice = new FluteVoice(p.gain);
  }
  function removePlayer(p) {
    if (p.voice) p.voice.stop();
    if (p.gain) setTimeout(() => { try { p.gain.disconnect(); } catch {} }, 600);
    p.el.remove(); players.delete(p.id);
  }
  const playing = (p) => !!(p.last && p.last.on && p.last.midi != null && !p.silent);
  function sound(p) {
    if (!p.voice || !p.last) return;
    if (playing(p)) p.voice.set(p.last.midi, p.last.level || 0, vibratoFor(p.last.off));
    else p.voice.quiet();
  }

  function onMessage(topic, s) {
    const id = topic.slice(topic.lastIndexOf("/") + 1);
    let m; try { m = JSON.parse(s); } catch { return; }
    if (m.t === "ping") { const p = players.get(id); if (client) client.publish(T.to(id), p ? { t: "pong", ts: m.ts, me: meOf(p) } : { t: "pong", ts: m.ts }); return; }
    if (m.t === "bye") { const p = players.get(id); if (p) removePlayer(p); return; }
    if (m.t !== "s" || m.i !== "flute") return;
    const isNew = !players.has(id);
    const p = getPlayer(id, m);
    const label = (m.n || "").trim() || ANIMALS[p.ai % ANIMALS.length][1];
    if (isNew || label !== p.label) { p.label = label; tell(p); }
    p.last = m; p.seen = performance.now(); p.silent = false;
    sound(p);
  }

  // Silence anyone who stops sending, drop them after a while; flutes get quieter together as more people blow.
  setInterval(() => {
    const now = performance.now();
    let n = 0;
    for (const p of players.values()) {
      const quiet = now - p.seen > SILENT_MS;
      if (quiet && !p.silent) { p.silent = true; sound(p); }
      p.el.classList.toggle("stale", quiet);
      if (now - p.seen > GONE_MS) removePlayer(p);
      else if (playing(p) && !p.muted) n++;
    }
    if (flutes) flutes.gain.setTargetAtTime(1 / Math.sqrt(Math.max(1, n)), ctx.currentTime, 0.25);
    window.__stage.active = n;
  }, 100);

  // ---------- drawing ----------
  const noteName = (k) => FC.noteName(FC.noteFor(k, SCALE)).replace(/\d+$/, "");
  const lanes = $("lanes"), trails = $("trails"), heads = $("heads");
  let W = 0, H = 0, dpr = 1;
  const laneY = (k) => H - (k + 0.5) * (H / STEPS);
  function resize() {
    dpr = window.devicePixelRatio || 1;
    const w = lanes.clientWidth, h = lanes.clientHeight;
    if (Math.round(w * dpr) === W && Math.round(h * dpr) === H) return;
    W = Math.round(w * dpr); H = Math.round(h * dpr);
    for (const c of [lanes, trails, heads]) { c.width = W; c.height = H; }
    const g = lanes.getContext("2d");
    g.clearRect(0, 0, W, H);
    for (let k = 0; k < STEPS; k++) {
      const y0 = H - (k + 1) * (H / STEPS);
      g.fillStyle = k % 2 ? "#171a26" : "#141621"; g.fillRect(0, y0, W, H / STEPS);
      g.fillStyle = "#4a4f66"; g.font = `800 ${Math.round(Math.min(26 * dpr, H / STEPS * 0.5))}px system-ui, sans-serif`;
      g.textBaseline = "middle"; g.fillText(noteName(k), 14 * dpr, laneY(k));
    }
    for (const p of players.values()) { p.y = null; p.prevY = null; }
  }
  window.addEventListener("resize", resize);

  let lastT = performance.now(), carry = 0;
  function frame() {
    resize();
    const now = performance.now(), dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
    const tg = trails.getContext("2d"), hg = heads.getContext("2d");
    const xHead = W - 58 * dpr;
    // scroll the trails left: a note crosses the screen in about 7 s
    carry += dt * (W / 7);
    const dx = Math.floor(carry); carry -= dx;
    if (dx > 0) { tg.globalCompositeOperation = "copy"; tg.drawImage(trails, -dx, 0); tg.globalCompositeOperation = "source-over"; }
    hg.clearRect(0, 0, W, H);
    const perLane = {};
    let total = 0, active = 0;
    for (const p of players.values()) {
      total++;
      const m = p.last, on = playing(p) && !p.muted;
      if (on) active++;
      // tile
      p.q(".nm").textContent = p.label || "";
      p.q(".sub").textContent = p.silent ? "phone asleep?" : p.muted ? "muted" : !m || m.step == null ? "setting up…" : on ? "playing" : "ready";
      p.q(".nt").textContent = m && m.step != null ? noteName(m.step) : "–";
      p.el.classList.toggle("on", on);
      p.el.style.background = on ? p.color : "";
      p.el.style.boxShadow = on ? `0 0 ${Math.round(10 + 30 * (m.level || 0))}px ${p.color}` : "";
      // sky
      if (!m || m.step == null || p.silent) { p.prevY = null; continue; }
      const target = laneY(m.step);
      p.y = p.y == null ? target : p.y + (target - p.y) * Math.min(1, dt * 18);
      if (on) {
        tg.strokeStyle = p.color; tg.lineCap = "round"; tg.lineWidth = (4 + 16 * (m.level || 0)) * dpr;
        tg.shadowColor = p.color; tg.shadowBlur = 12 * dpr;
        tg.beginPath(); tg.moveTo(xHead - dx - 1, p.prevY == null ? p.y : p.prevY); tg.lineTo(xHead, p.y); tg.stroke();
        tg.shadowBlur = 0;
        p.prevY = p.y;
      } else p.prevY = null;
      const j = perLane[m.step] = (perLane[m.step] || 0) + 1;
      const x = W - (26 + (j - 1) * 36) * dpr;
      hg.globalAlpha = on ? 1 : 0.45;
      if (on) { hg.fillStyle = p.color; hg.beginPath(); hg.arc(x, p.y, (16 + 8 * (m.level || 0)) * dpr, 0, Math.PI * 2); hg.fill(); }
      hg.font = `${Math.round(26 * dpr)}px system-ui, "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;
      hg.textAlign = "center"; hg.textBaseline = "middle";
      hg.fillText(ANIMALS[p.ai % ANIMALS.length][0], x, p.y);
      hg.globalAlpha = 1;
    }
    $("empty").style.display = total ? "none" : "";
    const countTxt = total ? `${total} flute player${total === 1 ? "" : "s"}<small>${active} playing now</small>` : "No one playing yet";
    if ($("count").innerHTML !== countTxt) $("count").innerHTML = countTxt;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  connect();
})();

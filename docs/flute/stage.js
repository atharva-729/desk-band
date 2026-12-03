// The big screen for the flute party: makes a room, shows its QR code, and plays every phone that joins.
// Copied from docs/play/stage.js (flute only) and made for a room full of people:
//   - each phone gets an animal and a colour, sent back to it, so players can find themselves;
//   - a scrolling "sky" where every player's notes draw a trail in their colour (height = note);
//   - an optional backing beat (drums, bass, chords in C) that the pentatonic flutes always fit;
//   - the flutes get quieter together as more people blow, so a crowd doesn't distort.
// Names typed on phones are never shown here (only the animal); they go to the host's log (log.js, "Download log" / L).
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const R = window.Relay, FC = window.FluteCore;
  // A playing phone that goes quiet is silenced after its promised gap (iv, from Relay.sendPlan) + 700 ms; a phone that
  // isn't blowing shows "asleep?" after STALE_MS; QUIET_LOG_MS of nothing is logged as "quiet"; GONE_MS removes it.
  const SILENT_MS = 700, STALE_MS = 2500, QUIET_LOG_MS = 3000, GONE_MS = 20000, STEPS = 8, SCALE = "pentatonic";
  const ANIMALS = [["🦊", "Fox"], ["🐼", "Panda"], ["🐸", "Frog"], ["🐙", "Octopus"], ["🦁", "Lion"], ["🐧", "Penguin"], ["🦄", "Unicorn"],
    ["🐯", "Tiger"], ["🐨", "Koala"], ["🦉", "Owl"], ["🐬", "Dolphin"], ["🐝", "Bee"], ["🦋", "Butterfly"], ["🐢", "Turtle"], ["🦜", "Parrot"],
    ["🐳", "Whale"], ["🦒", "Giraffe"], ["🐰", "Bunny"], ["🦩", "Flamingo"], ["🐻", "Bear"], ["🐱", "Cat"], ["🐶", "Dog"], ["🦔", "Hedgehog"],
    ["🐲", "Dragon"], ["🦀", "Crab"], ["🐌", "Snail"], ["🦘", "Kangaroo"], ["🐘", "Elephant"], ["🦭", "Seal"], ["🐞", "Ladybird"]];
  const COLORS = ["#ff8a5a", "#5aa8ff", "#3dd6a3", "#c792ff", "#ffc23d", "#ff6b9a", "#6be0ff", "#b8e05a", "#ff9f43", "#a3a8ff"];

  // ---------- log ----------
  const VERSION = R.VERSION || "";
  const L = window.FluteLog ? new window.FluteLog() : { add() {}, download() {}, entries: [], stored: false, dropped: 0 };
  const log = (ev, d, important) => { try { L.add(ev, d, important); } catch {} };
  const errSeen = new Map();
  function logError(msg, where) {
    try {
      msg = String(msg).slice(0, 300);
      const k = (errSeen.get(msg) || 0) + 1; errSeen.set(msg, k);
      st.errors++;
      if (k <= 3 || k % 100 === 0) log("error", { msg, where, times: k }, true);
    } catch {}
  }
  window.addEventListener("error", (e) => logError(e.message || e, (String(e.filename || "").split("/").pop()) + ":" + e.lineno));
  window.addEventListener("unhandledrejection", (e) => logError("promise: " + (e.reason && e.reason.message || e.reason), "async"));
  // counters for the 10-second room stats (reset after each)
  const st = { in: 0, s: 0, ping: 0, bye: 0, bad: 0, out: 0, lost: 0, got: 0, hMs: 0, hMax: 0, frames: 0, gapMax: 0, work: 0, workMax: 0, errors: 0 };
  const seqOf = new Map();                                  // id -> last seq seen, to estimate lost messages

  // ---------- room ----------
  const q = new URLSearchParams(location.search);
  let room = R.cleanRoom(location.hash.slice(1));
  if (!room) { room = R.newRoom(); history.replaceState(null, "", location.pathname + location.search.replace(/[?&]host\b/, "") + "#" + room); }
  const T = R.topics(room);
  let client = null, brokerIx = Math.max(0, Math.min(R.BROKERS.length - 1, +q.get("b") || 0));
  const SID = R.newId();                                    // this big screen, to spot a second one in the same room
  window.__stage = { room, players: null, broker: null, log: L, stats: null, version: VERSION, tap: null };
  log("start", { version: VERSION, room, ua: navigator.userAgent, screen: screen.width + "x" + screen.height, url: location.href.split("#")[0] }, true);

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

  // The stage also listens to its own heartbeat: the echo shows the relay round trip, and if a heartbeat goes out and
  // no echo at all comes back for 12 s, the link is dead without having said so (venue Wi-Fi blip): drop it, make a new one.
  let connecting = false, tries = 0, upAt = 0, pendingSince = 0, loopMs = null, otherStageLogged = 0;
  async function connect() {
    if (connecting) return;
    connecting = true; tries++;
    $("relayPill").textContent = "connecting…"; $("relayPill").className = "pill";
    const t0 = performance.now();
    try {
      const { client: c, index } = await R.connectAny(brokerIx, {}, (b) => { $("relayPill").textContent = "connecting to " + b.name + "…"; });
      client = c; upAt = performance.now(); pendingSince = 0;
      if (index !== brokerIx) { brokerIx = index; showJoin(); }
      window.__stage.broker = R.BROKERS[brokerIx].name;
      c.subscribe(T.phones); c.subscribe(T.stage);
      c.onmessage = onMessageSafe;
      c.onclose = () => {
        if (client === c) client = null;
        log("relay", { state: "lost", upS: Math.round((performance.now() - upAt) / 1000) }, true);
        $("relayPill").textContent = "connection lost: reconnecting…"; $("relayPill").className = "pill bad"; setTimeout(connect, 1000);
      };
      $("relayPill").textContent = "online"; $("relayPill").className = "pill on";
      log("relay", { state: "online", broker: R.BROKERS[brokerIx].name, ms: Math.round(performance.now() - t0), attempt: tries }, true);
      tries = 0;
      hello();
    } catch (e) {
      if (tries <= 5 || tries % 10 === 0) log("relay", { state: "failed", err: String(e && e.message || e), attempt: tries }, true);
      $("relayPill").textContent = "offline: retrying"; $("relayPill").className = "pill bad";
      setTimeout(connect, 3000);
    } finally { connecting = false; }
  }
  const hello = () => {
    const now = performance.now();
    if (client && client.open && client.publish(T.stage, { t: "hello", n: players.size, sid: SID, ts: Math.round(now) })) { st.out++; if (!pendingSince) pendingSince = now; }
  };
  setInterval(hello, 1000);
  setInterval(() => {
    const now = performance.now();
    if (client && client.open && pendingSince && now - pendingSince > 12000) {
      log("relay", { state: "stalled", noEchoS: Math.round((now - pendingSince) / 1000) }, true);
      pendingSince = 0;
      client.drop ? client.drop() : client.close();
    }
  }, 2000);
  document.addEventListener("visibilitychange", () => log("page", { visible: document.visibilityState }, true));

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
  $("vol").onchange = () => log("host", { volume: +$("vol").value });
  // Browsers only start sound after a click: the overlay asks for one, and any later click wakes it if it stopped.
  let audioState = "off";
  const gate = () => {
    const s = ctx ? ctx.state : "off";
    if (s !== audioState) { audioState = s; log("audio", { state: s }, true); }
    $("soundGate").style.display = s === "running" ? "none" : "flex";
  };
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
    // glide: time constant for loudness changes while already sounding (longer when the phone sends less often)
    set(midi, level, vibCents = 0, at = ctx.currentTime, glide = 0.012) {
      const f = FC.midiHz(midi);
      if (this.level < 0.01 || this.midi === null) { this.osc.frequency.setValueAtTime(f, at); this.bp.frequency.setValueAtTime(f * 2, at); }
      else { this.osc.frequency.setTargetAtTime(f, at, 0.008); this.bp.frequency.setTargetAtTime(f * 2, at, 0.008); }
      this.env.gain.setTargetAtTime(0.45 * Math.pow(level, 1.2), at, this.level < 0.01 ? 0.012 : glide);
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
    log("host", { groove: groove.on });
    $("groove").textContent = "Backing beat: " + (groove.on ? "on" : "off");
    $("groove").classList.toggle("on", groove.on);
  };

  // Test sound: a short flute phrase on its own voice
  let demo = null;
  $("testSound").onclick = async () => {
    await wake();
    log("host", { testSound: true });
    if (!demo) demo = new FluteVoice(flutes);
    const t0 = ctx.currentTime + 0.03;
    [72, 76, 79, 84, 79, 76, 72].forEach((m, i) => demo.set(m, 0.75, 8, t0 + i * 0.28));
    demo.env.gain.setTargetAtTime(0, t0 + 7 * 0.28, 0.04); demo.level = 0;
  };
  $("full").onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(() => {}); };

  // ---------- players ----------
  const players = new Map();
  const known = new Map();                                  // id -> animal it had, so a phone that drops and comes back keeps it
  window.__stage.players = players;
  function freeAnimal(id) {
    const used = new Set([...players.values()].map((p) => p.ai)), had = known.get(id);
    if (had != null && !used.has(had)) return had;
    for (let i = 0; i < ANIMALS.length * 4; i++) if (!used.has(i)) return i;
    return players.size;
  }
  const meOf = (p) => ({ e: ANIMALS[p.ai % ANIMALS.length][0], a: p.label, c: p.color });
  function tell(p) { if (client && client.open && client.publish(T.to(p.id), { t: "me", me: meOf(p) })) st.out++; }
  const who = (p) => ({ id: p.id, animal: p.label });
  function getPlayer(id, m) {
    let p = players.get(id);
    if (p) return p;
    const ai = freeAnimal(id), rejoin = known.has(id);
    known.set(id, ai);
    p = { id, ai, color: COLORS[ai % COLORS.length], seen: 0, last: null, muted: false, silent: false, y: null, prevY: null,
      joined: performance.now(), msgs: 0, lost: 0, away: false, applied: 0, ui: {}, name: "", v: null };
    p.label = ANIMALS[ai % ANIMALS.length][1] + (ai >= ANIMALS.length ? " " + (Math.floor(ai / ANIMALS.length) + 1) : "");
    p.el = document.createElement("div"); p.el.className = "tile"; p.el.style.setProperty("--c", p.color);
    p.el.innerHTML = `<span class="em">${ANIMALS[ai % ANIMALS.length][0]}</span><div style="min-width:0"><div class="nm"></div><div class="sub"></div></div><span class="nt">–</span>`;
    p.q = (sel) => p.el.querySelector(sel);
    p.el.title = "Click to mute or unmute this player";
    p.el.onclick = () => {
      p.muted = !p.muted; p.el.classList.toggle("muted", p.muted); if (p.gain) p.gain.gain.setTargetAtTime(p.muted ? 0 : 1, ctx.currentTime, 0.03);
      log("host", Object.assign(who(p), { muted: p.muted }));
    };
    $("tiles").appendChild(p.el);
    players.set(id, p);
    makeVoice(p);
    log("join", Object.assign(who(p), { emoji: ANIMALS[ai % ANIMALS.length][0], color: p.color, rejoin: rejoin || undefined, players: players.size }));
    return p;
  }
  function makeVoice(p) {
    if (!ctx || p.voice) return;
    p.gain = ctx.createGain(); p.gain.gain.value = p.muted ? 0 : 1; p.gain.connect(flutes);
    p.voice = new FluteVoice(p.gain);
  }
  function removePlayer(p, why) {
    if (p.voice) p.voice.stop();
    if (p.gain) setTimeout(() => { try { p.gain.disconnect(); } catch {} }, 600);
    p.el.remove(); players.delete(p.id); seqOf.delete(p.id); dirty.delete(p);
    log(why || "left", Object.assign(who(p), { name: p.name || undefined, inRoomS: Math.round((performance.now() - p.joined) / 1000), msgs: p.msgs, lost: p.lost, players: players.size }));
  }
  const playing = (p) => !!(p.last && p.last.on && p.last.midi != null && !p.silent);
  // how long to wait for the next message before treating the phone as gone quiet: a playing phone promised its next
  // message within iv ms, so it is silenced soon after that (no note can hang on); an idle one just shows "asleep?"
  const ivOf = (p) => Math.max(20, Math.min(1000, +(p.last && p.last.iv) || 40));
  const quietAfter = (p) => (p.last && p.last.on ? Math.max(SILENT_MS, ivOf(p) + 700) : STALE_MS);
  function sound(p) {
    p.applied = performance.now(); dirty.delete(p);
    if (!p.voice || !p.last) return;
    if (playing(p)) { const iv = ivOf(p); p.voice.set(p.last.midi, p.last.level || 0, vibratoFor(p.last.off), undefined, iv > 40 ? Math.min(0.08, iv * 0.00035) : 0.012); }
    else p.voice.quiet();
  }
  // A burst of messages (a phone's backlog after a stall, or everyone's after a relay hiccup) is coalesced: a change of
  // note or breath sounds at once, a mere loudness update at most every 30 ms per player, the latest one winning.
  const dirty = new Set();
  setInterval(() => { for (const p of dirty) { if (players.has(p.id)) sound(p); else dirty.delete(p); } }, 30);

  function onMessageSafe(topic, s) {
    const t0 = performance.now();
    try { onMessage(topic, s, t0); } catch (e) { logError(e && e.message || e, "message"); }
    const d = performance.now() - t0; st.hMs += d; if (d > st.hMax) st.hMax = d;
  }
  function onMessage(topic, s, now) {
    st.in++;
    let m; try { m = JSON.parse(s); } catch { st.bad++; return; }
    if (!m || typeof m !== "object") { st.bad++; return; }
    if (topic === T.stage) {                                // our own heartbeat coming back (or another big screen's)
      if (m.sid === SID) { pendingSince = 0; if (m.ts != null) loopMs = Math.round(now - m.ts); }
      else if (m.t === "hello" && now - otherStageLogged > 60000) { otherStageLogged = now; log("warning", { msg: "another big screen is open in this room", n: m.n }, true); }
      return;
    }
    const id = topic.slice(topic.lastIndexOf("/") + 1);
    if (window.__stage.tap) { try { window.__stage.tap(id, m, now); } catch {} }
    if (typeof m.seq === "number") {
      const last = seqOf.get(id), gap = last == null ? 0 : m.seq - last - 1;
      if (gap > 0 && gap < 1000) { st.lost += gap; const p = players.get(id); if (p) p.lost += gap; }
      if (gap >= 0 || gap < -50) seqOf.set(id, m.seq);      // (much lower: the phone reloaded and counts from 1 again)
      st.got++;
    }
    if (m.t === "ping") {
      st.ping++;
      const p = players.get(id);
      if (p && m.v) p.v = String(m.v).slice(0, 12);   // (a ping doesn't count as "seen": only notes keep a voice going)
      if (client && client.publish(T.to(id), p ? { t: "pong", ts: m.ts, me: meOf(p) } : { t: "pong", ts: m.ts })) st.out++;
      return;
    }
    if (m.t === "bye") {
      st.bye++;
      const p = players.get(id);
      if (!p) return;
      // w: the relay saying the phone vanished (network gone, maybe minutes late): silence it, keep its tile and animal,
      // it comes back by itself if the phone reconnects. A real goodbye (page closed) removes it at once.
      if (m.w) { if (!p.silent) { p.silent = true; sound(p); } log("dropped", who(p)); }
      else removePlayer(p, "left");
      return;
    }
    if (m.t !== "s" || m.i !== "flute") return;
    st.s++;
    const isNew = !players.has(id);
    const p = getPlayer(id, m);
    if (isNew) tell(p);
    const name = String(m.n || "").trim().slice(0, 24);
    if (name !== p.name) { p.name = name; if (name) log("name", Object.assign(who(p), { name })); }
    if (p.away) { p.away = false; log("back", Object.assign(who(p), { gapS: +((now - p.seen) / 1000).toFixed(1) })); }
    const prev = p.last;
    p.last = m; p.seen = now; p.silent = false; p.msgs++;
    if (!prev || prev.on !== m.on || prev.midi !== m.midi || now - p.applied >= 30) sound(p); else dirty.add(p);
  }

  // Silence anyone who stops sending, drop them after a while; flutes get quieter together as more people blow.
  setInterval(() => {
    const now = performance.now();
    let n = 0;
    for (const p of [...players.values()]) {
      try {
        const quiet = now - p.seen > quietAfter(p);
        if (quiet && !p.silent) { p.silent = true; sound(p); }
        if (p.ui.stale !== quiet) { p.ui.stale = quiet; p.el.classList.toggle("stale", quiet); }
        if (!p.away && now - p.seen > QUIET_LOG_MS) { p.away = true; log("quiet", Object.assign(who(p), { wasPlaying: !!(p.last && p.last.on) || undefined })); }
        if (now - p.seen > GONE_MS) removePlayer(p, "gone");
        else if (playing(p) && !p.muted) n++;
      } catch (e) { logError(e && e.message || e, "players"); }
    }
    if (flutes) flutes.gain.setTargetAtTime(1 / Math.sqrt(Math.max(1, n)), ctx.currentTime, 0.25);
    window.__stage.active = n;
  }, 100);

  // Room stats every 10 s, into the log (and window.__stage.stats for tests)
  const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : null);
  setInterval(() => {
    try {
      const now = performance.now(), secs = 10;
      const ps = [...players.values()], heard = ps.filter((p) => now - p.seen < 3000);
      const rtts = heard.map((p) => p.last && +p.last.rtt).filter((x) => x > 0).sort((a, b) => a - b);
      const vers = {};
      for (const p of ps) { const v = p.v || "?"; vers[v] = (vers[v] || 0) + 1; }
      const s = {
        players: ps.length, heard: heard.length, playing: window.__stage.active || 0, asleep: ps.filter((p) => p.silent).length,
        inPerS: +(st.in / secs).toFixed(1), notesPerS: +(st.s / secs).toFixed(1), pingsPerS: +(st.ping / secs).toFixed(1), outPerS: +(st.out / secs).toFixed(1),
        lossPct: +(100 * st.lost / Math.max(1, st.lost + st.got)).toFixed(1), byes: st.bye || undefined, bad: st.bad || undefined,
        rttMs: rtts.length ? { p50: pct(rtts, 0.5), p95: pct(rtts, 0.95), max: rtts[rtts.length - 1] } : undefined,
        relayLoopMs: loopMs, relay: client && client.open ? "online" : "offline", sendEveryMs: R.sendPlan ? R.sendPlan(ps.length).play : 40,
        handlerMs: { avg: +(st.hMs / Math.max(1, st.in)).toFixed(3), max: +st.hMax.toFixed(1) },
        fps: +(st.frames / secs).toFixed(1), frameMs: { avg: +(st.work / Math.max(1, st.frames)).toFixed(2), max: +st.workMax.toFixed(1), worstGap: Math.round(st.gapMax) },
        audio: audioState, groove: !!(groove && groove.on), versions: vers, errors: st.errors || undefined,
        logStored: L.stored, logThinned: L.dropped || undefined,
        heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : undefined,
      };
      window.__stage.stats = s;
      log("stats", s, true);
      for (const k in st) st[k] = 0;
    } catch (e) { logError(e && e.message || e, "stats"); }
  }, 10000);

  // ---------- host: download the log ----------
  function downloadLog() {
    const d = new Date(), z = (x) => String(x).padStart(2, "0");
    log("host", { download: true }, true);
    L.download(`flute-party-log-${room}-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}.jsonl`);
  }
  if ($("logBtn")) $("logBtn").onclick = (e) => { e.stopPropagation(); downloadLog(); };
  if ($("ver")) $("ver").textContent = VERSION;
  document.addEventListener("keydown", (e) => {
    if ((e.key === "l" || e.key === "L") && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); downloadLog(); }
  });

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

  let lastT = performance.now(), carry = 0, countTxtShown = null;
  const put = (p, k, v, f) => { if (p.ui[k] !== v) { p.ui[k] = v; f(v); } };   // touch the page only when something changed
  function frame() {
    requestAnimationFrame(frame);                         // first, so one bad frame can never stop the drawing
    const t0 = performance.now();
    try { draw(); } catch (e) { logError(e && e.message || e, "frame"); }
    const w = performance.now() - t0;
    st.frames++; st.work += w; if (w > st.workMax) st.workMax = w;
  }
  function draw() {
    resize();
    const now = performance.now(), gap = now - lastT, dt = Math.min(0.1, gap / 1000); lastT = now;
    if (gap > st.gapMax) st.gapMax = gap;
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
      // tile (the animal's name only: what people typed is never shown)
      put(p, "nm", p.label || "", (v) => { p.q(".nm").textContent = v; });
      put(p, "sub", p.silent ? "phone asleep?" : p.muted ? "muted" : !m || m.step == null ? "setting up…" : on ? "playing" : "ready", (v) => { p.q(".sub").textContent = v; });
      put(p, "nt", m && m.step != null ? noteName(m.step) : "–", (v) => { p.q(".nt").textContent = v; });
      put(p, "on", on, (v) => { p.el.classList.toggle("on", v); p.el.style.background = v ? p.color : ""; });
      put(p, "glow", on ? Math.round(10 + 30 * (m.level || 0)) : 0, (v) => { p.el.style.boxShadow = v ? `0 0 ${v}px ${p.color}` : ""; });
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
    const countTxt = total ? `${total} flute player${total === 1 ? "" : "s"}<small>${active} playing now</small>` : "No one playing yet";
    if (countTxt !== countTxtShown) { countTxtShown = countTxt; $("count").innerHTML = countTxt; $("empty").style.display = total ? "none" : ""; }
  }
  requestAnimationFrame(frame);
  connect();
})();

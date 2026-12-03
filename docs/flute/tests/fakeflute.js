// A simulated flute phone on the real public relay, for the load test (tests/phones.html, run by tests/run_load.py).
// Each one has its own MQTT connection and sends exactly what play.html + link.js send (same message types, fields and
// timing rules, including the room-size send plan from Relay.sendPlan), driven by a made-up player instead of sensors.
// Bad networks are simulated inside the phone: every message out and in waits (base latency + jitter, order kept, as
// TCP would), "terrible" phones also stall for seconds at a time and lose their connection now and then.
// One test-only field rides along on note messages: _ts (wall clock when play.html would have sent it, to measure
// lag). The stage ignores fields it doesn't know.
(function (root) {
  "use strict";
  const R = root.Relay;
  const U = (a, b) => a + Math.random() * (b - a);

  const PROFILES = {
    good: { base: [10, 30], jitter: 15 },                                              // venue Wi-Fi, +20 ms
    slow: { base: [300, 600], jitter: 200, spikeP: 0.01, spike: [700, 1500] },         // weak mobile data
    terrible: { base: [1000, 2000], jitter: 500, stallEvery: [12, 35], stall: [2000, 5000], dropEvery: [30, 90], offline: [2000, 9000] },
  };
  const LEGACY = { play: 40, idle: 250, urgent: 15, ping: 2000 };   // play.html before the send plan

  // o: room, broker, profile ("good" | "slow" | "terrible"), behavior ("player" | "lurker"), name, legacy, onTruth(id, on)
  function FakeFlute(o) {
    this.o = Object.assign({ broker: 0, profile: "good", behavior: "player", name: "", legacy: false }, o);
    this.id = "t" + R.newId();
    this.T = R.topics(this.o.room);
    this.pf = PROFILES[this.o.profile];
    this.lat = U(this.pf.base[0], this.pf.base[1]);
    this.pipes = { out: { last: 0, q: [], timer: null }, in: { last: 0, q: [], timer: null } };
    this.stallUntil = 0; this.offlineUntil = 0;
    this.c = null; this.seq = 0; this.rtt = null; this.stageAt = 0; this.tries = 0; this.closed = false; this.left = false;
    this.roomSize = 1; this.me = null;
    // play.html state
    this.step = null; this.breathOn = false; this.level = 0; this.off = 0; this.lastOnMs = -1e9; this.lastSend = 0; this.held = false;
    this.truth = false;
    this.stats = { gen: 0, sent: 0, failed: 0, connects: 0, connectFails: 0, drops: 0, stalls: 0, pongs: 0, sentS: 0, sentPing: 0 };
    const t = performance.now();
    this.setupUntil = t + U(4000, 15000);                 // guided setup: sends notes with step null, never "on"
    this.nextBreath = this.setupUntil + U(200, 2000); this.nextStep = 0; this.nextPing = t + 2000;
    this.nextStall = this.pf.stallEvery ? t + U(this.pf.stallEvery[0], this.pf.stallEvery[1]) * 1000 : Infinity;
    this.nextDrop = this.pf.dropEvery ? t + U(this.pf.dropEvery[0], this.pf.dropEvery[1]) * 1000 : Infinity;
  }
  FakeFlute.PROFILES = PROFILES;
  FakeFlute.prototype.plan = function () { return this.o.legacy ? LEGACY : R.sendPlan(this.roomSize); };

  // ---- the simulated network ----
  FakeFlute.prototype._delay = function (pipe, fn) {
    const t = performance.now();
    let d = this.lat + Math.random() * this.pf.jitter;
    if (this.pf.spikeP && Math.random() < this.pf.spikeP) d += U(this.pf.spike[0], this.pf.spike[1]);
    const at = Math.max(pipe.last, t + d, this.stallUntil);
    pipe.last = at;
    pipe.q.push([at, fn]);
    if (!pipe.timer) this._drain(pipe);
  };
  // release queued messages strictly in order (separate timers could swap two that are due in the same millisecond)
  FakeFlute.prototype._drain = function (pipe) {
    pipe.timer = null;
    const t = performance.now();
    while (pipe.q.length && pipe.q[0][0] <= t + 0.5) { try { pipe.q.shift()[1](); } catch (e) { console.error(e); } }
    if (pipe.q.length) pipe.timer = setTimeout(() => this._drain(pipe), Math.max(0, pipe.q[0][0] - t));
  };
  FakeFlute.prototype._publish = function (m) {
    if (!this.c || !this.c.open) { this.stats.failed++; return; }   // like link.send: nothing goes out while offline
    m.i = "flute"; m.n = this.o.name; m.seq = ++this.seq;
    if (m.t === "s") m._ts = Date.now();
    const s = JSON.stringify(m), c = this.c;
    this.stats.gen++;
    this._delay(this.pipes.out, () => {
      if (c !== this.c || !c.open) { this.stats.failed++; return; }  // the connection died with it still in flight
      if (c.publish(this.T.phone(this.id), s)) { this.stats.sent++; if (m.t === "s") this.stats.sentS++; else if (m.t === "ping") this.stats.sentPing++; }
      else this.stats.failed++;
    });
  };

  // ---- connection (as link.js: keeps reconnecting with backoff 1, 2, 4, 8 s) ----
  FakeFlute.prototype.start = function () {
    if (this.closed) return;
    if (performance.now() < this.offlineUntil) { clearTimeout(this.rt); this.rt = setTimeout(() => this.start(), this.offlineUntil - performance.now()); return; }
    const c = new R.Mqtt(R.BROKERS[this.o.broker].url, { timeoutMs: 10000, will: { topic: this.T.phone(this.id), payload: JSON.stringify({ t: "bye", w: 1 }) } });
    c.connect().then(() => {
      if (this.closed) { c.close(); return; }
      this.c = c; this.tries = 0; this.stats.connects++;
      c.subscribe(this.T.stage); c.subscribe(this.T.to(this.id));
      c.onmessage = (topic, s) => this._delay(this.pipes.in, () => {
        let m; try { m = JSON.parse(s); } catch { return; }
        if (topic === this.T.stage && m.t === "hello") { this.stageAt = performance.now(); if (m.n >= 0) this.roomSize = m.n; }
        if (m.t === "pong" && m.ts != null) { this.rtt = Math.round(performance.now() - m.ts); this.stageAt = performance.now(); this.stats.pongs++; }
        if (m.me) this.me = m.me;
      });
      c.onclose = () => { if (this.c === c) this.c = null; this._retry(); };
    }).catch(() => { this.stats.connectFails++; this._retry(); });
  };
  FakeFlute.prototype._retry = function () {
    if (this.closed) return;
    const ms = Math.min(8000, 1000 * Math.pow(2, this.tries++));
    clearTimeout(this.rt); this.rt = setTimeout(() => this.start(), ms);
  };

  // ---- play.html's send rules (see "stream to the big screen" there) ----
  const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
  FakeFlute.prototype.send = function (urgent) {
    const t = performance.now(), P = this.plan();
    if (urgent && t - this.lastSend < P.urgent) { if (!this.o.legacy) this.held = true; return; }
    this.lastSend = t; this.held = false;
    const on = this.breathOn && this.step != null;
    if (on) this.lastOnMs = t;
    const m = { t: "s", midi: this.step == null ? null : 72 + [0, 2, 4, 7, 9, 12, 14, 16][this.step], step: this.step, scale: "pentatonic", rollMode: "vibrato",
      on, level: on ? r2(this.level) : 0, off: this.step == null ? null : r2(this.off), pos: this.step == null ? null : r2((this.step + 0.5) / 8), rtt: this.rtt };
    if (!this.o.legacy) m.iv = on || t - this.lastOnMs < 400 ? P.play : P.idle;
    this._publish(m);
  };
  FakeFlute.prototype.tick = function (t) {           // play.html's 40 ms tick
    const P = this.plan(), since = t - this.lastSend;
    if (this.o.legacy) { if (this.breathOn || t - this.lastOnMs < 400 || since >= 250) this.send(false); return; }
    if (this.held && since >= P.urgent) this.send(false);
    else if (this.breathOn || t - this.lastOnMs < 400 ? since >= P.play - 5 : since >= P.idle) this.send(false);
  };

  // ---- the made-up player (instead of the mic and the motion sensor), stepped every 20 ms ----
  FakeFlute.prototype.sense = function (t) {
    if (this.closed) return;
    // network events
    if (t >= this.nextStall) { this.stallUntil = t + U(this.pf.stall[0], this.pf.stall[1]); this.stats.stalls++; this.nextStall = t + U(this.pf.stallEvery[0], this.pf.stallEvery[1]) * 1000; }
    if (t >= this.nextDrop) {
      this.nextDrop = t + U(this.pf.dropEvery[0], this.pf.dropEvery[1]) * 1000;
      if (this.c) { this.stats.drops++; this.offlineUntil = t + U(this.pf.offline[0], this.pf.offline[1]); const c = this.c; this.c = null; c.onclose = null; c.drop(); this.tries = 0; this._retry(); }
    }
    if (!this.started) return;
    // the player
    const was = this.breathOn, wasStep = this.step;
    if (this.o.behavior === "player" && t >= this.setupUntil) {
      if (this.step == null) this.step = Math.floor(Math.random() * 8);
      if (t >= this.nextBreath) {
        this.breathOn = !this.breathOn;
        this.nextBreath = t + (this.breathOn ? U(400, 3500) : U(300, 4000));
        if (this.breathOn) this.level = U(0.3, 0.9);
      }
      if (this.breathOn) {
        this.level = Math.max(0.2, Math.min(1, this.level + (Math.random() - 0.5) * 0.08));
        this.off = Math.max(-20, Math.min(20, this.off + (Math.random() - 0.5) * 2));
        if (t >= this.nextStep) { this.nextStep = t + U(150, 900); this.step = Math.max(0, Math.min(7, this.step + (Math.random() < 0.5 ? -1 : 1) * (Math.random() < 0.7 ? 1 : 2))); }
      }
    }
    const truth = this.breathOn && this.step != null;
    if (truth !== this.truth) { this.truth = truth; if (this.o.onTruth) this.o.onTruth(this.id, truth); }
    if (this.step !== wasStep || this.breathOn !== was) this.send(true);   // devicemotion / mic frame: urgent on change
    if (t - (this.lastTick || 0) >= 40) { this.lastTick = t; this.tick(t); }
    if (t >= this.nextPing) { this._publish({ t: "ping", ts: Math.round(t), v: R.VERSION }); this.nextPing = t + this.plan().ping; }
  };

  FakeFlute.prototype.begin = function () { this.started = true; this.start(); };
  // clean: the page is closed (pagehide sends bye); otherwise the phone just vanishes (the relay sends its will later)
  FakeFlute.prototype.leave = function (clean) {
    if (this.closed) return;
    this.left = true;
    if (this.truth) { this.truth = false; if (this.o.onTruth) this.o.onTruth(this.id, false); }
    const c = this.c;
    this.closed = true; clearTimeout(this.rt);
    if (!c) return;
    if (clean) { c.publish(this.T.phone(this.id), { t: "bye" }); setTimeout(() => c.close(), 300); }
    else { c.onclose = null; c.drop(); }
  };

  root.FakeFlute = FakeFlute;
})(typeof window !== "undefined" ? window : globalThis);

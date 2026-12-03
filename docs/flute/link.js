// The phone's side of the relay for the flute party page (a copy of docs/play/phonelink.js, changed).
// Reads ?r=ROOM&b=BROKER from the page address (the big screen's QR code fills these in), connects, keeps
// reconnecting, measures the round trip every 2 s, and says goodbye when the page closes.
// New here: the big screen gives each phone an animal and a colour ("me"), so players can find themselves on it.
// The big screen's heartbeat says how many phones are in the room; plan() turns that into how often to send
// (Relay.sendPlan), so a room of 100 doesn't flood the free relay.
(function (root) {
  "use strict";
  const R = root.Relay;

  function PhoneLink(instrument) {
    const q = new URLSearchParams(location.search);
    this.instrument = instrument;
    this.room = R.cleanRoom(q.get("r"));
    this.b = Math.max(0, Math.min(R.BROKERS.length - 1, +q.get("b") || 0));
    this.name = "";
    try { this.id = sessionStorage.getItem("fp.id"); if (!this.id) { this.id = R.newId(); sessionStorage.setItem("fp.id", this.id); } }
    catch { this.id = R.newId(); }
    this.c = null; this.seq = 0; this.rtt = null; this.stageAt = 0; this.tries = 0; this.closed = false;
    this.me = null; this.onme = null; this.roomSize = 1;
    if (!this.room) return;
    this.T = R.topics(this.room);
    this._connect();
    const ping = () => { this.send({ t: "ping", ts: Math.round(performance.now()), v: R.VERSION }); this.pinger = setTimeout(ping, this.plan().ping); };
    this.pinger = setTimeout(ping, 2000);
    window.addEventListener("pagehide", () => this.bye());
  }
  PhoneLink.prototype._connect = function () {
    if (this.closed) return;
    const b = R.BROKERS[this.b];
    // w: 1 marks the broker's "this phone vanished" message, so the stage can tell it from a real goodbye
    const c = new R.Mqtt(b.url, { will: { topic: this.T.phone(this.id), payload: JSON.stringify({ t: "bye", w: 1 }) } });
    c.connect().then(() => {
      this.c = c; this.tries = 0;
      c.subscribe(this.T.stage); c.subscribe(this.T.to(this.id));
      c.onmessage = (topic, s) => {
        let m; try { m = JSON.parse(s); } catch { return; }
        if (topic === this.T.stage && m.t === "hello") { this.stageAt = performance.now(); if (m.n >= 0) this.roomSize = m.n; }
        if (m.t === "pong" && m.ts != null) { this.rtt = Math.round(performance.now() - m.ts); this.stageAt = performance.now(); }
        if (m.me && (!this.me || this.me.e !== m.me.e || this.me.c !== m.me.c || this.me.a !== m.me.a)) {
          this.me = m.me; if (this.onme) this.onme(m.me);
        }
      };
      c.onclose = () => { this.c = null; this._retry(); };
    }).catch(() => this._retry());
  };
  PhoneLink.prototype._retry = function () {
    if (this.closed) return;
    const ms = Math.min(8000, 1000 * Math.pow(2, this.tries++));
    clearTimeout(this.rt); this.rt = setTimeout(() => this._connect(), ms);
  };
  PhoneLink.prototype.send = function (msg) {
    if (!this.c || !this.c.open) return false;
    msg.i = this.instrument; msg.n = this.name; msg.seq = ++this.seq;
    return this.c.publish(this.T.phone(this.id), msg);
  };
  // (an old cached relay.js has no sendPlan: then the old fixed rates)
  PhoneLink.prototype.plan = function () { return R.sendPlan ? R.sendPlan(this.roomSize) : { play: 40, idle: 250, urgent: 15, ping: 2000 }; };
  PhoneLink.prototype.bye = function () {
    if (this.c && this.c.open) this.c.publish(this.T.phone(this.id), { t: "bye" });
  };
  // -> "solo" (no room) | "connecting" | "nostage" | "ok"
  PhoneLink.prototype.state = function () {
    if (!this.room) return "solo";
    if (!this.c || !this.c.open) return "connecting";
    if (performance.now() - this.stageAt > 4000) return "nostage";
    return "ok";
  };

  root.PhoneLink = PhoneLink;
})(typeof window !== "undefined" ? window : globalThis);

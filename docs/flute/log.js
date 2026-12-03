// The big screen's diary: everything that happens (start, relay, players joining and leaving, room stats, errors),
// kept in memory and in localStorage so it survives a reload, and downloadable as JSON lines.
// Storage is a ring of 10 chunks of 500 entries ("fluteparty.log.0" .. ".9"): at most the last 5000 entries are kept,
// and saving only rewrites the chunk being filled, so it stays cheap. Nothing here may throw or slow the stage down:
// every call is wrapped, and a flood of events is thinned out (counted, not stored).
(function (root) {
  "use strict";
  const KEY = "fluteparty.log.", CHUNK = 500, CHUNKS = 10, MAX = CHUNK * CHUNKS;

  function FluteLog() {
    this.entries = []; this.n = 0; this.dirty = new Set(); this.stored = true; this.dropped = 0;
    this.session = Math.random().toString(36).slice(2, 8);
    this.tokens = 300; this.tokT = Date.now();          // flood guard: bursts of 300, then 20 a second
    try {
      let all = [];
      for (let k = 0; k < CHUNKS; k++) {
        const s = root.localStorage && localStorage.getItem(KEY + k);
        if (s) { try { const a = JSON.parse(s); if (Array.isArray(a)) all = all.concat(a); } catch {} }
      }
      all = all.filter((e) => e && typeof e["#"] === "number").sort((a, b) => a["#"] - b["#"]);
      this.entries = all.slice(-MAX);
      if (this.entries.length) this.n = this.entries[this.entries.length - 1]["#"] + 1;
    } catch { this.stored = false; }
    try { this.timer = setInterval(() => this.flush(), 3000); } catch {}
    try {
      root.addEventListener("pagehide", () => this.flush());
      root.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") this.flush(); });
    } catch {}
  }

  // ev: short event name; data: a plain object of details. important: never thinned out (stats, errors, start).
  FluteLog.prototype.add = function (ev, data, important) {
    try {
      const now = Date.now();
      this.tokens = Math.min(300, this.tokens + (now - this.tokT) * 0.02); this.tokT = now;
      if (!important) { if (this.tokens < 1) { this.dropped++; return; } this.tokens--; }
      let e = { "#": this.n++, t: new Date(now).toISOString(), s: this.session, ev };
      if (data) for (const k in data) if (data[k] !== undefined) e[k] = data[k];
      try { JSON.stringify(e); } catch { e = { "#": e["#"], t: e.t, s: e.s, ev, err: "details could not be saved" }; }  // one bad entry must not block saving
      this.entries.push(e);
      if (this.entries.length > MAX + 200) this.entries.splice(0, this.entries.length - MAX);
      this.dirty.add(Math.floor(e["#"] / CHUNK));
      if (this.onadd) this.onadd(e);
    } catch {}
  };

  FluteLog.prototype.flush = function () {
    if (!this.dirty.size) return;
    try {
      const blocks = [...this.dirty]; this.dirty.clear();
      for (const b of blocks) {
        const part = this.entries.filter((e) => Math.floor(e["#"] / CHUNK) === b);
        try { localStorage.setItem(KEY + (b % CHUNKS), JSON.stringify(part)); this.stored = true; }
        catch {
          // storage full (other pages on the same site use it too): free the oldest chunk and try once more
          this.stored = false;
          try { localStorage.removeItem(KEY + ((b + 1) % CHUNKS)); localStorage.setItem(KEY + (b % CHUNKS), JSON.stringify(part)); this.stored = true; } catch {}
        }
      }
    } catch { this.stored = false; }
  };

  FluteLog.prototype.text = function () {
    let out = "";
    for (const e of this.entries) { try { out += JSON.stringify(e) + "\n"; } catch {} }
    return out;
  };

  FluteLog.prototype.download = function (name) {
    try {
      this.flush();
      const url = URL.createObjectURL(new Blob([this.text()], { type: "application/x-ndjson" }));
      const a = document.createElement("a");
      a.href = url; a.download = name || "flute-party-log.jsonl";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) { try { console.error(e); } catch {} }
  };

  root.FluteLog = FluteLog;
})(typeof window !== "undefined" ? window : globalThis);

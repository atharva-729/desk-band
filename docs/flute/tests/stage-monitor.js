// Injected into the REAL stage page (index.html) by tests/run_load.py. Watches what the stage does with the simulated
// phones (tests/phones.html, in another tab): every message it handles (via window.__stage.tap), and every 100 ms
// whether each player's flute is sounding, compared with whether that phone is really blowing (sent over a
// BroadcastChannel). Results: window.__mon.result().
(() => {
  "use strict";
  const S = window.__stage, bc = new BroadcastChannel("flute-load");
  const reg = new Map();                      // id -> { profile, behavior, name }
  const truth = new Map();                    // id -> { on, t }
  const recv = new Map();                     // id -> { all, s, ping }
  const lags = {};                            // profile -> [ms]
  const over = {};                            // profile -> [ms]: per "stopped blowing" episode, how long the stage kept sounding
  const cover = {};                           // profile -> { on, snd }: 100 ms samples blowing, and sounding (any time)
  const episodes = new Map();
  let perSec = [], thisSec = 0, guardFails = 0, phase = "idle", tFull = 0, tEnd = 0, maxPlayers = 0;
  const fullSec = [];                         // messages per second while the room is full
  const longOnes = [];                        // the longest overruns, with who and when, to explain them
  const push = (o, k, v, cap = 50000) => { const a = o[k] || (o[k] = []); if (a.length < cap) a.push(v); else a[Math.floor(Math.random() * cap)] = v; };

  bc.onmessage = (e) => {
    const m = e.data;
    if (m.type === "reg") reg.set(m.id, m);
    else if (m.type === "tr") truth.set(m.id, { on: m.on, t: m.t });
    else if (m.type === "start") phase = "joining";
    else if (m.type === "full") { phase = "full"; tFull = Date.now(); }
    else if (m.type === "end") { phase = "end"; tEnd = Date.now(); }
  };
  S.tap = (id, m) => {
    thisSec++;
    const r = recv.get(id) || { all: 0, s: 0, ping: 0 }; recv.set(id, r);
    r.all++; if (m.t === "s") r.s++; else if (m.t === "ping") r.ping++;
    if (m._ts) { const g = reg.get(id); push(lags, g ? g.profile : "?", Date.now() - m._ts); }
  };
  setInterval(() => { perSec.push(thisSec); if (phase === "full") fullSec.push(thisSec); thisSec = 0; }, 1000);

  const sounding = (p) => (p.voice ? p.voice.level > 0.01 && !p.muted : !!(p.last && p.last.on && !p.silent));
  setInterval(() => {
    if (phase === "idle") return;
    const now = Date.now(), pnow = performance.now();
    maxPlayers = Math.max(maxPlayers, S.players.size);
    const seenIds = new Set();
    for (const p of S.players.values()) {
      seenIds.add(p.id);
      const g = reg.get(p.id), pf = g ? g.profile : "?", tr = truth.get(p.id) || { on: false, t: 0 }, snd = sounding(p);
      if (phase !== "end") { const c = cover[pf] || (cover[pf] = { on: 0, snd: 0 }); if (tr.on) c.on++; if (snd) c.snd++; }
      if (snd && !tr.on && !(phase === "end" && tr.t >= tEnd)) {
        const ep = episodes.get(p.id), o = now - (tr.t || now);
        if (ep) ep.max = Math.max(ep.max, o); else episodes.set(p.id, { max: o, pf });
      } else if (episodes.has(p.id)) { const ep = episodes.get(p.id); push(over, ep.pf, ep.max); if (ep.max > 800) longOnes.push({ id: p.id, pf: ep.pf, ms: ep.max, removed: false, phase }); episodes.delete(p.id); }
      // the stage's own guard: a voice must not sound when nothing has come from that phone for longer than it promised
      const iv = Math.max(20, Math.min(1000, +(p.last && p.last.iv) || 40));
      if (snd && pnow - p.seen > Math.max(700, iv + 700) + 300) guardFails++;
    }
    for (const [id, ep] of episodes) if (!seenIds.has(id)) { push(over, ep.pf, ep.max); if (ep.max > 800) longOnes.push({ id, pf: ep.pf, ms: ep.max, removed: true, phase }); episodes.delete(id); }
  }, 100);

  const pct = (a, p) => { if (!a || !a.length) return null; const s = a.slice().sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]); };
  window.__mon = {
    result() {
      for (const [id, ep] of episodes) push(over, ep.pf, ep.max + 0);
      const lag = {}, overrun = {}, coverage = {};
      for (const k in lags) lag[k] = { n: lags[k].length, p50: pct(lags[k], 0.5), p95: pct(lags[k], 0.95), p99: pct(lags[k], 0.99), max: pct(lags[k], 1) };
      for (const k in over) overrun[k] = { episodes: over[k].length, p50: pct(over[k], 0.5), p95: pct(over[k], 0.95), max: pct(over[k], 1), over8s: over[k].filter((x) => x > 8000).length };
      for (const k in cover) coverage[k] = +(100 * cover[k].snd / Math.max(1, cover[k].on)).toFixed(1);
      const all = [].concat(...Object.values(lags));
      const recvById = {}; for (const [id, r] of recv) recvById[id] = r;
      const stats = S.log.entries.filter((e) => e.ev === "stats" && e.s === S.log.session);
      return {
        maxPlayers, guardFails, perSecFull: { avg: +(fullSec.reduce((a, b) => a + b, 0) / Math.max(1, fullSec.length)).toFixed(1), peak: Math.max(0, ...fullSec), p95: pct(fullSec, 0.95) },
        lagAll: { p50: pct(all, 0.5), p95: pct(all, 0.95), p99: pct(all, 0.99) }, lag, overrun, coverage, recvById,
        longOverruns: longOnes.sort((a, b) => b.ms - a.ms).slice(0, 30),
        stuck: Object.values(overrun).reduce((a, o) => a + o.over8s, 0),
        stageStats: stats,
      };
    },
  };
})();

"""The real phone page (play.html) against the real big screen (index.html) through the real public relay, headless.

One phone with scripted tilt and a fake mic that "blows" every other second goes through the guided setup and plays.
Checks: how many messages a second it sends (alone, and as if the room had 20 / 100 phones), that a typed name is never
on the big screen but is in the log, that a phone losing its network can't leave a note hanging, that it comes back
with the same animal, and that there are no page errors.

    py docs/flute/tests/run_phone.py

Needs Python 3 + Playwright, Google Chrome and the internet (wss://broker.hivemq.com:8884).
"""
import functools, http.server, json, os, pathlib, random, socketserver, struct, sys, tempfile, threading, time

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")   # emoji animals on a Windows console
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent

FAKE_SENSORS = """
  window.__turn = 0;
  if (typeof DeviceMotionEvent !== "undefined") setInterval(() => {
    const t = performance.now() / 1000, r = Math.PI / 180;
    const turn = (window.__turn + 0.6 * Math.sin(t * 3)) * r, lift = 3 * Math.sin(t * 1.3) * r;
    const g = [-9.81 * Math.cos(turn) * Math.cos(lift), 9.81 * Math.sin(lift), 9.81 * Math.sin(turn) * Math.cos(lift)];
    window.dispatchEvent(new DeviceMotionEvent("devicemotion", { accelerationIncludingGravity: { x: g[0], y: g[1], z: g[2] } }));
  }, 1000 / 60);"""


def noise_wav(path):
    """1 s of a quiet room, then 1 s of "blowing" (loud low-passed noise), looped by Chrome's fake mic."""
    sr, n = 48000, 96000
    out, y = bytearray(), 0.0
    for i in range(n):
        if i < sr:
            v = (random.random() * 2 - 1) * 0.0005
        else:
            y += 0.12 * ((random.random() * 2 - 1) * 0.5 - y)
            v = y
        out += struct.pack("<h", int(max(-1, min(1, v)) * 32767))
    hdr = b"RIFF" + struct.pack("<I", 36 + len(out)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, sr, sr * 2, 2, 16) + b"data" + struct.pack("<I", len(out))
    pathlib.Path(path).write_bytes(hdr + out)
    return path


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


failed = 0


def check(ok, what):
    global failed
    print(("PASS " if ok else "FAIL ") + what, flush=True)
    if not ok:
        failed += 1


def until(page, js, ms):
    try:
        page.wait_for_function(js, timeout=ms)
        return True
    except Exception:
        return False


def main():
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(ROOT)))
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}/"
    wav = noise_wav(os.path.join(tempfile.mkdtemp(), "noise.wav"))
    errors = []
    with sync_playwright() as p:
        b = p.chromium.launch(channel="chrome", headless=True, args=[
            "--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", f"--use-file-for-fake-audio-capture={wav}"])
        sctx = b.new_context(viewport={"width": 1600, "height": 900})
        stage = sctx.new_page()
        stage.on("pageerror", lambda e: errors.append("stage: " + str(e)))
        stage.goto(base + "index.html?host")
        check(until(stage, "document.getElementById('relayPill').textContent === 'online'", 30000), "big screen connects to the relay")
        check(stage.evaluate("document.getElementById('ver').textContent").startswith("v"), "big screen shows a version label")
        check(stage.evaluate("!!document.getElementById('logBtn')"), "big screen has a Log button")
        stage.mouse.click(400, 400)
        join = stage.evaluate("window.__stage.joinUrl")
        stage.evaluate("""window.__count = {}; window.__stage.tap = (id, m) => { const c = window.__count[id] || (window.__count[id] = { s: 0, ping: 0, on: 0 });
            if (m.t === 's') { c.s++; if (m.on) c.on++; } else if (m.t === 'ping') c.ping++; }; 0""")

        pctx = b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, device_scale_factor=2)
        pctx.add_init_script(FAKE_SENSORS)
        phone = pctx.new_page()
        phone.on("pageerror", lambda e: errors.append("phone: " + str(e)))
        phone.goto(join + "&fast")
        check(phone.evaluate("window.__screen") == "sWelcome", "phone opens on the welcome screen")
        check("not your name" in phone.inner_text("#sWelcome"), "the name box says the big screen shows the animal, not the name")
        phone.fill("#name", "Sam")
        phone.click("#start")
        until(phone, "document.getElementById('suTitle').textContent.includes('UP')", 8000)
        phone.evaluate("window.__turn = 48")
        check(until(phone, "window.__screen === 'sPlay'", 20000), "phone gets through the guided setup")
        check(until(phone, "window.__link.state() === 'ok'", 20000), "phone reaches the big screen")
        check(until(phone, "!!window.__me", 8000), "phone gets its animal and colour")
        me = phone.evaluate("window.__me")
        print("  phone is", me)
        check(me and me["a"] != "Sam", "the phone is called by its animal, not the typed name")
        pid = phone.evaluate("window.__link.id")
        time.sleep(2)
        html = stage.evaluate("document.documentElement.outerHTML")
        check("Sam" not in html, "the typed name is nowhere on the big screen")
        check(until(stage, "window.__stage.log.text().includes('\"name\":\"Sam\"')", 5000), "the typed name is in the host's log")
        phone.evaluate("window.__turn = 20")

        def rate(secs=6):
            a = stage.evaluate(f"Object.assign({{}}, window.__count['{pid}'] || {{}})")
            time.sleep(secs)
            z = stage.evaluate(f"Object.assign({{}}, window.__count['{pid}'] || {{}})")
            return {k: round((z.get(k, 0) - a.get(k, 0)) / secs, 1) for k in ("s", "ping", "on")}

        r1 = rate()
        print(f"  alone in the room: {r1}  (notes/s, pings/s, notes with on/s; blowing half the time)")
        check(8 <= r1["s"] <= 22, "alone: fast while blowing, slow when quiet (about 14 a second)")
        rates = {"1": r1}
        for n in (20, 100):
            phone.evaluate(f"Object.defineProperty(window.__link, 'roomSize', {{ get: () => {n}, set: () => {{}}, configurable: true }})")
            time.sleep(1)
            rates[str(n)] = r = rate()
            print(f"  as if {n} phones: {r}")
        check(rates["100"]["s"] <= 5, "with 100 phones it sends at most ~4 a second (blowing half the time)")
        check(rates["100"]["on"] >= 1.5, "with 100 phones the flute still sounds (notes with breath arrive)")
        phone.evaluate("delete window.__link.roomSize; window.__link.roomSize = 1")

        # no hanging notes: cut the phone's network while it blows
        check(until(stage, f"(() => {{ const p = window.__stage.players.get('{pid}'); return p && p.voice && p.voice.level > 0.05; }})()", 8000), "blowing sounds on the big screen")
        pctx.set_offline(True)
        t0 = time.time()
        ok = until(stage, f"(() => {{ const p = window.__stage.players.get('{pid}'); return !p || !p.voice || p.voice.level < 0.01; }})()", 4000)
        took = time.time() - t0
        time.sleep(1.5)
        quiet = stage.evaluate(f"""(async () => {{ for (let i = 0; i < 40; i++) {{ const p = window.__stage.players.get('{pid}');
            if (p && p.voice && p.voice.level > 0.01) return false; await new Promise((r) => setTimeout(r, 50)); }} return true; }})()""")
        check(ok and quiet, f"phone loses its network mid-note: the big screen silences it ({took:.1f} s) and it stays silent")
        time.sleep(4)
        pctx.set_offline(False)
        check(until(phone, "window.__link.state() === 'ok'", 30000), "phone reconnects by itself when the network is back")
        check(until(stage, f"(() => {{ const p = window.__stage.players.get('{pid}'); return p && !p.silent; }})()", 10000), "the big screen hears it again")
        check(phone.evaluate("window.__me.e") == me["e"], "it keeps the same animal")

        # reload: same phone, same animal
        phone.reload()
        phone.click("#start")
        check(until(phone, "window.__screen === 'sPlay'", 8000), "a reloaded phone skips the setup it already did")
        check(until(phone, "!!window.__me", 15000) and phone.evaluate("window.__me.e") == me["e"], "and keeps its animal")

        time.sleep(11)
        evs = stage.evaluate("(() => { const c = {}; for (const e of window.__stage.log.entries) if (e.s === window.__stage.log.session) c[e.ev] = (c[e.ev] || 0) + 1; return c; })()")
        print("  log events:", evs)
        check(evs.get("join", 0) >= 1 and evs.get("stats", 0) >= 1 and evs.get("relay", 0) >= 1, "the log has the start, relay, join and stats entries")
        stage.bring_to_front()
        with stage.expect_download(timeout=5000) as dl:
            stage.keyboard.press("l")
        path = dl.value.path()
        lines = pathlib.Path(path).read_text(encoding="utf-8").strip().splitlines()
        parsed = [json.loads(x) for x in lines]
        check(dl.value.suggested_filename.endswith(".jsonl") and any(e["ev"] == "start" for e in parsed) and any(e.get("name") == "Sam" for e in parsed),
              f"key L downloads the log as JSON lines ({len(lines)} entries, {dl.value.suggested_filename})")
        with stage.expect_download(timeout=5000):
            stage.click("#logBtn")
        check(True, "the Log button downloads it too")
        phone.goto("about:blank")                                  # leaving the page sends a goodbye
        check(until(stage, f"!window.__stage.players.has('{pid}')", 8000), "closing the phone's page removes its tile")
        check(not errors, "no page errors" + (": " + " | ".join(errors[:3]) if errors else ""))
        b.close()
    httpd.shutdown()
    print(f"\n{failed} check(s) failed" if failed else "\nall checks passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()

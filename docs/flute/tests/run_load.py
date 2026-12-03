"""Load test of the flute party through the REAL public relay (HiveMQ), with the REAL stage page.

Serves docs/flute on localhost, opens the big screen (index.html) in headless Chrome and turns its sound on, injects
tests/stage-monitor.js into it, then opens tests/phones.html in a second tab: N simulated phones (fakeflute.js) that
join one by one, each on its own relay connection, sending what play.html sends, over simulated good / slow /
terrible networks. Prints one JSON line per run and a table at the end.

    py docs/flute/tests/run_load.py                    # N = 20, 50, 100
    py docs/flute/tests/run_load.py 100                # one run
    py docs/flute/tests/run_load.py 100 --legacy       # the old fixed send rates, for comparison
    options: --join 40 (s for the room to fill)  --secs 60 (s of play after that)  --headed

Needs Python 3 + Playwright and Google Chrome, and the internet (wss://broker.hivemq.com:8884).
"""
import functools, http.server, json, pathlib, socketserver, sys, threading, time

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent       # docs/flute
MONITOR = pathlib.Path(__file__).resolve().parent / "stage-monitor.js"


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def serve():
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(ROOT)))
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, f"http://127.0.0.1:{httpd.server_address[1]}/"


def pct(a, p):
    if not a:
        return None
    s = sorted(a)
    return s[min(len(s) - 1, int(p * len(s)))]


def run(ctx, base, n, legacy, join, secs):
    stage = ctx.new_page()
    errors = []
    stage.on("pageerror", lambda e: errors.append(str(e)))
    stage.goto(base + "index.html?host")
    stage.wait_for_function("document.getElementById('relayPill').textContent === 'online'", timeout=30000)
    stage.mouse.click(400, 400)                                 # the "click to turn on the sound" overlay
    stage.wait_for_function("getComputedStyle(document.getElementById('soundGate')).display === 'none'", timeout=5000)
    stage.add_script_tag(path=str(MONITOR))
    room = stage.evaluate("window.__stage.room")
    phones = ctx.new_page()
    phones.on("pageerror", lambda e: errors.append("phones: " + str(e)))
    phones.goto(base + f"tests/phones.html?room={room}&n={n}&join={join}&secs={secs}&legacy={1 if legacy else 0}")
    stage.bring_to_front()                                      # the big screen is the visible tab (it draws on animation frames)
    deadline = time.time() + join + secs + 120
    last = 0
    r = None
    while time.time() < deadline:
        r = phones.evaluate("window.__result || null")
        if r and r.get("phase") in ("done", "error"):
            break
        if time.time() - last > 10:
            last = time.time()
            s = stage.evaluate("window.__stage.stats")
            print(f"  [{n}{' legacy' if legacy else ''}] {r and {k: v for k, v in r.items() if k != 'per'}}  stage: "
                  + (json.dumps({k: s.get(k) for k in ('players', 'heard', 'playing', 'inPerS', 'lossPct', 'fps', 'frameMs', 'handlerMs', 'relayLoopMs')}) if s else "-"), flush=True)
        time.sleep(1)
    mon = stage.evaluate("window.__mon.result()")
    # names typed on phones must never be on the big screen, but must be in the host's log
    names = (r or {}).get("names", [])
    page_text = stage.evaluate("document.documentElement.outerHTML")
    shown = [x for x in names if x in page_text]
    log_text = stage.evaluate("window.__stage.log.text()")
    in_log = [x for x in names if x in log_text]
    stored = stage.evaluate("Object.keys(localStorage).filter(k => k.startsWith('fluteparty.log.')).length")
    log_entries = stage.evaluate("window.__stage.log.entries.length")
    ev_counts = stage.evaluate("(() => { const c = {}; for (const e of window.__stage.log.entries) if (e.s === window.__stage.log.session) c[e.ev] = (c[e.ev] || 0) + 1; return c; })()")
    phones.close()
    stage.close()
    if not r or r.get("phase") != "done":
        return {"n": n, "legacy": legacy, "error": r, "pageErrors": errors[:5]}
    # delivered: every message a phone actually handed to its connection vs what the stage handled from it
    sent = sum(p["sent"] for p in r["per"].values())
    got = sum(v["s"] + v["ping"] for k, v in mon["recvById"].items() if k in r["per"])
    stats = mon["stageStats"]
    full = stats[len(stats) // 3:] or stats                    # the stats from the later, full-room part of the run
    return {
        "n": n, "legacy": legacy, "made": r["made"], "connectedAtEnd": r["connectedAtEnd"], "maxPlayersOnStage": mon["maxPlayers"],
        "gotAnimal": r["gotAnimal"],
        "msgsPerSecIntoStage": mon["perSecFull"], "sent": sent, "delivered": got, "deliveredPct": round(100 * got / max(1, sent), 1),
        "phoneSide": {k: r["totals"][k] for k in ("gen", "failed", "connects", "connectFails", "drops", "stalls")},
        "lagMs": mon["lagAll"], "lagByProfile": mon["lag"], "stuckOver8s": mon["stuck"], "guardFails": mon["guardFails"],
        "overrunMs": mon["overrun"],
        "longOverruns": [dict(o, left=r["per"].get(o["id"], {}).get("left")) for o in mon["longOverruns"][:12]], "soundedVsBlownPct": mon["coverage"],
        "stage": {
            "fps_min": min((s.get("fps") or 0) for s in full) if full else None,
            "frameMsAvg": round(sum(s["frameMs"]["avg"] for s in full) / len(full), 2) if full else None,
            "frameMsMax": max(s["frameMs"]["max"] for s in full) if full else None,
            "worstFrameGapMs": max(s["frameMs"]["worstGap"] for s in full) if full else None,
            "handlerMsAvg": round(sum(s["handlerMs"]["avg"] for s in full) / len(full), 3) if full else None,
            "handlerMsMax": max(s["handlerMs"]["max"] for s in full) if full else None,
            "lossPctBySeq": [s["lossPct"] for s in stats], "rttP95": [s.get("rttMs", {}).get("p95") for s in stats],
            "relayLoopMs": [s.get("relayLoopMs") for s in stats], "errors": sum(s.get("errors") or 0 for s in stats),
        },
        "privacy": {"namesTyped": len(names), "namesOnScreen": len(shown), "namesInLog": len(in_log)},
        "log": {"entries": log_entries, "chunksStored": stored, "events": ev_counts},
        "pageErrors": errors[:5],
    }


def table(results):
    print("\n| phones | rates | on stage (max) | msgs/s into stage avg / peak | delivered | lag p50 / p95 / p99 ms | lag p95 good / slow / terrible | sounded / blown time good / slow / terrible | stuck > 8 s | overrun p95 / max ms | frame avg / max ms, worst gap | handler avg / max ms |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|")
    for x in results:
        if "error" in x:
            print(f"| {x['n']} | {'old' if x['legacy'] else 'new'} | error: {x['error']} |")
            continue
        lp = x["lagByProfile"]; cv = x["soundedVsBlownPct"]; ov = x["overrunMs"]
        allov = [v for v in ov.values()]
        ovp95 = max((v["p95"] or 0) for v in allov) if allov else None
        ovmax = max((v["max"] or 0) for v in allov) if allov else None
        g = lambda d, k, f: (d.get(k) or {}).get(f) if isinstance(d.get(k), dict) else d.get(k)
        st = x["stage"]
        print(f"| {x['n']} | {'old' if x['legacy'] else 'new'} | {x['maxPlayersOnStage']} | {x['msgsPerSecIntoStage']['avg']} / {x['msgsPerSecIntoStage']['peak']} | "
              f"{x['deliveredPct']}% | {x['lagMs']['p50']} / {x['lagMs']['p95']} / {x['lagMs']['p99']} | "
              f"{g(lp, 'good', 'p95')} / {g(lp, 'slow', 'p95')} / {g(lp, 'terrible', 'p95')} | {cv.get('good')} / {cv.get('slow')} / {cv.get('terrible')}% | "
              f"{x['stuckOver8s']} | {ovp95} / {ovmax} (good {g(ov, 'good', 'p95')}) | {st['frameMsAvg']} / {st['frameMsMax']}, {st['worstFrameGapMs']} | {st['handlerMsAvg']} / {st['handlerMsMax']} |")


def main():
    args = sys.argv[1:]
    legacy = "--legacy" in args
    headed = "--headed" in args
    opt = lambda k, d: int(args[args.index(k) + 1]) if k in args else d
    join, secs = opt("--join", 40), opt("--secs", 60)
    ns = [int(a) for a in args if a.isdigit() and (args.index(a) == 0 or not args[args.index(a) - 1].startswith("--"))] or [20, 50, 100]
    httpd, base = serve()
    results = []
    with sync_playwright() as p:
        b = p.chromium.launch(channel="chrome", headless=not headed,
                              args=["--mute-audio", "--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling",
                                    "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"])
        ctx = b.new_context(viewport={"width": 1920, "height": 1080})
        for n in ns:
            print(f"run: {n} phones{' (old rates)' if legacy else ''}, join over {join} s, play {secs} s", flush=True)
            x = run(ctx, base, n, legacy, join, secs)
            print(json.dumps(x), flush=True)
            results.append(x)
            time.sleep(3)
        b.close()
    httpd.shutdown()
    table(results)


if __name__ == "__main__":
    main()

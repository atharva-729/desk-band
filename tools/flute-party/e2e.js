// End-to-end check of the flute party pages (docs/flute) through the real public relay, in headless Chrome:
// a big screen, then three phones (scripted tilt + a fake mic that "blows" every other second) going through the
// guided setup and playing at once, plus a phone that opens the plain address and types the code.
// Needs the internet. Serves docs/flute itself on a spare localhost port.
// Run: node tools/flute-party/e2e.js [out-dir-for-screenshots]
const fs = require("fs"), os = require("os"), path = require("path"), http = require("http");
const { launch, wait } = require("../play-online/cdp");
const { FAKE_SENSORS, noiseWav } = require("../play-online/harness");
const ROOT = path.join(__dirname, "..", "..", "docs", "flute");

function serve(port) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8" };
  const srv = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split("?")[0].split("#")[0]).replace(/^\/+/, "") || "index.html";
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": types[path.extname(full)] || "application/octet-stream" });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv)));
}

(async () => {
  const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), "flute-party-"));
  fs.mkdirSync(out, { recursive: true });
  const port = 8300 + Math.floor(Math.random() * 50);
  const srv = await serve(port), base = `http://127.0.0.1:${port}/`;
  const wav = noiseWav(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "flute-mic-")), "noise.wav"));
  const chrome = await launch(["--mute-audio", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`]);
  let failed = 0;
  const check = (ok, what) => { console.log((ok ? "PASS " : "FAIL ") + what); if (!ok) failed++; };
  const PHONE = { width: 390, height: 844, mobile: true, dpr: 2 };
  const pages = [];
  // the typed name is kept for the host's log only (the screen shows the animal), so find the player by it
  const player = (stage, name) => `[...window.__stage.players.values()].find((p) => p.name === ${JSON.stringify(name)})`;
  try {
    // ---- big screen ----
    const stage = await chrome.page(base, { width: 1920, height: 1080 }); pages.push(stage);
    check(await stage.until(`document.getElementById("relayPill").textContent === "online"`, 20000), "big screen connects to the public relay");
    const st = await stage.js(`({ room: window.__stage.room, url: window.__stage.joinUrl, qr: !!document.querySelector("#qr svg"), hash: location.hash })`);
    console.log(`  room ${st.room} · join ${st.url}`);
    check(st.qr && /play\.html\?r=[A-Z0-9]{5}&b=\d/.test(st.url) && st.hash === "#" + st.room, "big screen shows a QR code for play.html with the room");
    check(await stage.js(`getComputedStyle(document.getElementById("soundGate")).display !== "none"`), "big screen asks for a click to turn on the sound");
    await stage.shot(path.join(out, "1-stage-empty.png"));
    await stage.click("#soundGate");
    check(await stage.until(`getComputedStyle(document.getElementById("soundGate")).display === "none"`, 3000), "one click turns the sound on and hides the overlay");

    // ---- phone 1: named, full guided setup ----
    const ph1 = await chrome.page(st.url + "&fast", { ...PHONE, init: FAKE_SENSORS }); pages.push(ph1);
    check((await ph1.js("window.__screen")) === "sWelcome", "phone opens on the welcome screen with the rules");
    await ph1.shot(path.join(out, "2-phone-welcome.png"));
    await ph1.js(`document.getElementById("name").value = "Sam"`);
    await ph1.js("window.__turn = 0");
    await ph1.click("#start");
    check(await ph1.until(`window.__screen === "sSetup"`, 5000), "Let's go starts the guided setup");
    check((await ph1.text("#suTitle")).includes("DOWN"), "step 1 asks to point it down");
    await ph1.shot(path.join(out, "3-phone-down.png"));
    check(await ph1.until(`document.getElementById("suTitle").textContent.includes("UP")`, 6000), "holding still sets the low position by itself, step 2 asks for up");
    await wait(400);
    check((await ph1.text("#ringTxt")).includes("Further"), "not far enough yet: it says further up");
    await ph1.shot(path.join(out, "4-phone-up.png"));
    await ph1.js("window.__turn = 48");
    check(await ph1.until(`document.getElementById("suTitle").textContent.includes("BLOW") || window.__screen === "sPlay"`, 6000), "holding still up high sets the range, step 3 asks to blow");
    await ph1.shot(path.join(out, "5-phone-blow.png"));
    check(await ph1.until(`window.__screen === "sPlay"`, 8000), "blowing finishes the setup and opens the play screen");
    check(await ph1.until(`window.__link.state() === "ok"`, 20000), "phone reaches the big screen through the relay");
    check(await stage.until(`!!${player(stage, "Sam")}`, 8000), "the big screen has the player (the typed name is kept for the log)");
    check(await ph1.until(`window.__me && !!window.__me.a && window.__me.a !== "Sam" && !!window.__me.e && !!window.__me.c`, 6000), "the phone gets its animal and colour from the big screen (no name shown)");
    await ph1.js("window.__turn = 2");
    check(await stage.until(`(() => { const p = ${player(stage, "Sam")}; return p && p.last && p.last.step === 0; })()`, 6000), "pointing down plays the lowest note");
    await ph1.js("window.__turn = 46");
    check(await stage.until(`(() => { const p = ${player(stage, "Sam")}; return p && p.last && p.last.step === 7; })()`, 6000), "pointing up plays the highest note");
    check(await stage.until(`(() => { const p = ${player(stage, "Sam")}; return p && p.voice && p.voice.level > 0.1 && p.last.on; })()`, 8000), "blowing sounds the flute on the big screen");

    // ---- phones 2 and 3: no name, play at the same time ----
    const more = [];
    for (const turn of [10, 30]) {
      const ph = await chrome.page(st.url + "&fast", { ...PHONE, init: FAKE_SENSORS }); pages.push(ph); more.push(ph);
      await ph.js(`window.__turn = 0; document.getElementById("name").value = ""`); await ph.click("#start");
      await ph.until(`document.getElementById("suTitle").textContent.includes("UP")`, 6000);
      await ph.js("window.__turn = 48");
      await ph.until(`window.__screen === "sPlay"`, 12000);
      await ph.js(`window.__turn = ${turn}`);
    }
    check(await stage.until(`window.__stage.players.size === 3`, 10000), "three players on the big screen");
    const mes = await Promise.all([ph1, ...more].map((p) => p.until("!!window.__me", 6000).then(() => p.js("window.__me"))));
    console.log("  players: " + mes.map((m) => m && `${m.e} ${m.a} ${m.c}`).join(" · "));
    check(new Set(mes.map((m) => m && m.e)).size === 3 && new Set(mes.map((m) => m && m.c)).size === 3, "each player gets a different animal and colour");
    check(mes.slice(1).every((m) => m && m.a !== "Sam" && m.a.length > 1), "players with no name are called by their animal");
    const heard = await stage.js(`(async () => { let best = 0; const t0 = performance.now(); while (performance.now() - t0 < 4000) { best = Math.max(best, window.__stage.active || 0); await new Promise((r) => setTimeout(r, 50)); } return best; })()`);
    check(heard >= 2, `several phones sound at once (up to ${heard} together)`);

    // ---- backing beat ----
    await stage.click("#groove");
    check((await stage.text("#groove")) === "Backing beat: on", "backing beat turns on");
    await wait(2500);
    await stage.shot(path.join(out, "6-stage-playing.png"));
    await ph1.shot(path.join(out, "7-phone-play.png"));
    await stage.click("#groove");

    // ---- send rate: fast while blowing, slow when quiet ----
    const rate = await stage.js(`(async () => { const p = ${player(stage, "Sam")}, a = p.last.seq; await new Promise((r) => setTimeout(r, 4000)); return (p.last.seq - a) / 4; })()`);
    console.log(`  messages a second from one phone (blowing half the time): ${rate}`);
    check(rate >= 8 && rate <= 22, "phones send fast only while blowing (saves the relay with a crowd)");

    // ---- a phone that opens the plain address types the code ----
    const typ = await chrome.page("about:blank", PHONE); pages.push(typ);
    await typ.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await typ.send("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" });
    await typ.goto(base);
    check(await typ.until(`location.pathname.endsWith("play.html") && window.__screen === "sJoin"`, 5000), "a phone opening the plain address gets the type-the-code screen");
    await typ.js(`(() => { const c = document.getElementById("code"); c.value = ${JSON.stringify(st.room.toLowerCase())}; c.dispatchEvent(new Event("input")); })()`);
    await typ.click("#codeGo");
    check(await typ.until(`window.__screen === "sWelcome" && location.search.includes("r=${st.room}")`, 5000), "typing the code opens the welcome screen in that room");

    // ---- leaving ----
    await more[1].js("location.href = 'about:blank'");
    check(await stage.until(`window.__stage.players.size === 2`, 8000), "closing a phone's page removes its tile");

    // ---- reload keeps the setup ----
    await ph1.reload();
    await ph1.click("#start");
    check(await ph1.until(`window.__screen === "sPlay"`, 5000), "a reloaded phone skips the setup it already did");

    const errs = pages.flatMap((p) => p.errors);
    check(errs.length === 0, "no page errors" + (errs.length ? ": " + errs.slice(0, 3).join(" | ") : ""));
  } catch (e) { console.log("FAIL exception: " + e.stack); failed++; }
  finally { chrome.close(); srv.close(); }
  console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
  console.log("screenshots in " + out);
  process.exit(failed ? 1 : 0);
})();

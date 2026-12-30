// End-to-end test for Bandcamp: loads the real extension into Chromium and
// drives it against a local stand-in for a Bandcamp album page. The page and
// the audio are on two domains and the audio is sent without a CORS header, as
// on the real site, so this also proves that the header rule works and that a
// seamless loop is not silent. The browser is pointed at a local server for
// those domains; nothing is sent to Bandcamp. Run: node test/e2e/bandcamp.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = fileURLToPath(new URL("./.out/", import.meta.url));
const HOST = "https://artist.bandcamp.com";
const RATE = 8000;
const SECONDS = 60;

const stream = (id) => `https://t4.bcbits.com/stream/abc123/mp3-128/${id}?token=1`;
const track = (id, title, slug) => ({ track_id: id, title, title_link: slug && `/track/${slug}`, artist: null, duration: SECONDS, file: { "mp3-128": stream(id) } });
const ALBUM = { artist: "The Artist", trackinfo: [track(111, "First Song", "first-song"), track(222, "Second Song", "second-song"), track(333, "No Page", null)] };

// A steady tone, so that silence is easy to tell apart.
function toneWav() {
  const data = Buffer.alloc(SECONDS * RATE * 2);
  for (let i = 0; i < SECONDS * RATE; i++) data.writeInt16LE(Math.round(Math.sin((i * 2 * Math.PI * 440) / RATE) * 16000), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

// The player makes its audio element and puts it on the page, as Bandcamp's does.
const page_ = (data) => `<!doctype html><title>Stand-in | The Artist</title>
<style>.progbar_empty{position:relative;height:8px;width:300px;margin:60px;border:1px solid #d9d9d9}
.thumb{position:absolute;left:0;top:-2px;width:22px;height:10px;background:#fff;border:1px solid #bebebe}</style>
<script data-tralbum="${JSON.stringify(data).replace(/"/g, "&quot;")}"></script>
<div class="inline_player"><div class="progbar"><div class="progbar_empty"><div class="progbar_fill"></div><div class="thumb"></div></div></div></div>
<script>
  const data = JSON.parse(document.querySelector("[data-tralbum]").dataset.tralbum);
  const audio = document.createElement("audio");
  document.body.appendChild(audio);
  window.playTrack = (i) => { audio.src = data.trackinfo[i].file["mp3-128"]; return audio.play(); };
</script>`;

const wav = toneWav();
const certs = await mkdtemp(join(tmpdir(), "ytlooper-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(certs, "key.pem"), "-out", join(certs, "cert.pem")], { stdio: "ignore" });
const tls = { key: await readFile(join(certs, "key.pem")), cert: await readFile(join(certs, "cert.pem")) };
await rm(certs, { recursive: true });

const server = createServer(tls, (req, res) => {
  if (req.headers.host.startsWith("t4.bcbits.com")) {
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    const from = range ? Number(range[1]) : 0;
    const to = range?.[2] ? Number(range[2]) : wav.length - 1;
    res.writeHead(range ? 206 : 200, {
      "content-type": "audio/wav",
      "accept-ranges": "bytes",
      "content-length": to - from + 1,
      ...(range ? { "content-range": `bytes ${from}-${to}/${wav.length}` } : {}),
    });
    return res.end(wav.subarray(from, to + 1));
  }
  const one = req.url.startsWith("/track/") ? { ...ALBUM, trackinfo: ALBUM.trackinfo.filter((t) => t.title_link === req.url) } : ALBUM;
  res.writeHead(200, { "content-type": "text/html" }).end(page_(one));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

let step = 0;
const check = (name) => console.log(`  ok ${++step} ${name}`);
await mkdir(out, { recursive: true });
const to = `127.0.0.1:${server.address().port}`;
const launch = () => chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: !process.argv.includes("--headed"),
  args: [
    `--disable-extensions-except=${root}`,
    `--load-extension=${root}`,
    `--host-resolver-rules=MAP *.bandcamp.com ${to}, MAP *.bcbits.com ${to}`,
    "--ignore-certificate-errors",
    "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
  ],
});
// Now and then Playwright misses the service worker starting. Start over when it does.
let context, worker;
for (let tries = 1; !worker; tries++) {
  context = await launch();
  worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker", { timeout: 4000 }).catch(() => null));
  if (worker) break;
  await context.close();
  if (tries === 5) {
    server.close();
    throw new Error("the extension's service worker did not start");
  }
}

try {
  context.setDefaultTimeout(10000);
  const send = (id, msg) => worker.evaluate(([i, m]) => chrome.tabs.sendMessage(i, m), [id, msg]);
  const tabIdOf = (url) => worker.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]?.id, url);
  const until = async (what, test) => {
    for (let i = 0; i < 80; i++) {
      if (await test()) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.fail(`timed out waiting for ${what}`);
  };

  const page = await context.newPage();
  await page.goto(`${HOST}/album/the-album`);
  const tabId = await tabIdOf(`${HOST}/*`);
  const state = () => send(tabId, { cmd: "getState" });

  await page.evaluate(() => window.playTrack(0));
  await until("the title", async () => (await state()).title === "First Song");
  let s = await state();
  assert.deepEqual([s.site, s.videoId, s.author, s.duration], ["bandcamp", "bc:artist.bandcamp.com/track/first-song", "The Artist", SECONDS]);
  check("a track playing on an album page is recognised as that track");

  await send(tabId, { cmd: "setLoop", start: 10, end: 13, enabled: true });
  await page.waitForSelector(".progbar_empty > .ytlooper-region.is-on");
  await until("a seamless loop", async () => (await state()).seam === "looping");
  assert.equal((await state()).seamProblem, "");
  await page.screenshot({ path: out + "bandcamp.png", clip: { x: 0, y: 0, width: 420, height: 140 } });
  check("the loop is drawn on the progress bar and becomes seamless");

  // Listen to what the extension sends to the speakers.
  const [{ result: loudness }] = await worker.evaluate(
    (id) =>
      chrome.scripting.executeScript({
        target: { tabId: id },
        func: async () => {
          const { ctx, gain } = globalThis.__ytLooperAudio.graphs.get(document.querySelector("audio"));
          const ear = ctx.createAnalyser();
          gain.connect(ear);
          const buf = new Float32Array(ear.fftSize);
          const heard = [];
          for (let i = 0; i < 80; i++) {
            await new Promise((r) => setTimeout(r, 50));
            ear.getFloatTimeDomainData(buf);
            heard.push(Math.sqrt(buf.reduce((sum, x) => sum + x * x, 0) / buf.length));
          }
          return Math.min(...heard);
        },
      }),
    tabId
  );
  assert.ok(loudness > 0.02, `the quietest moment of a pass is ${loudness}`);
  check(`the seamless loop is heard, with no silence in it (quietest moment ${loudness.toFixed(2)})`);

  await page.evaluate(() => window.playTrack(1));
  await until("the next title", async () => (await state()).title === "Second Song");
  s = await state();
  assert.deepEqual([s.videoId, s.start, s.end, s.enabled], ["bc:artist.bandcamp.com/track/second-song", null, null, false]);
  assert.equal(await page.locator(".ytlooper-region").count(), 0);
  await page.evaluate(() => window.playTrack(2));
  await until("a track without a page", async () => (await state()).videoId === "bc:artist.bandcamp.com/album/the-album#333");
  check("the next track starts clean, and a track without its own page still has an id");

  await page.evaluate(() => window.playTrack(0));
  await until("the loop to return", async () => (await state()).start === 10 && (await state()).enabled);
  check("coming back to the track brings its loop back");

  // ---- Library ----
  await worker.evaluate(() =>
    chrome.storage.local.set({
      "loops:bc:artist.bandcamp.com/track/second-song": { videoId: "bc:artist.bandcamp.com/track/second-song", title: "Second Song", author: "The Artist", duration: 60, updatedAt: 1, loops: [{ id: "x", name: "Chorus", start: 20, end: 25, createdAt: 1 }] },
    })
  );
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 360, height: 640 });
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/src/popup/popup.html?tabId=${tabId}`);
  await popup.waitForFunction(() => document.getElementById("title").textContent === "First Song");
  await popup.click("#tab-library");
  assert.equal(await popup.locator('#library-list .row[data-id="x"] .row-site').getAttribute("title"), "Bandcamp");
  await popup.locator("body").screenshot({ path: out + "bandcamp-library.png" });
  const opened = context.waitForEvent("page");
  await popup.locator('#library-list .row[data-id="x"] .row-go').click();
  const second = await opened;
  await second.waitForURL(`${HOST}/track/second-song`);
  await second.waitForLoadState();
  await second.evaluate(() => window.playTrack(0));
  await second.waitForSelector(".ytlooper-region.is-on");
  s = await send(await tabIdOf(`${HOST}/track/second-song`), { cmd: "getState" });
  assert.deepEqual([s.start, s.end, s.enabled], [20, 25, true]);
  check("a saved loop opens the track's page and loops once it plays");

  // ---- Without the header rule, the track must still play ----
  await worker.evaluate(() => chrome.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: ["bandcamp"] }));
  const plain = await context.newPage();
  await plain.goto(`${HOST}/album/the-album`);
  const played = await plain.evaluate(async () => {
    // Bandcamp's player loads the stream again after an error, as this does.
    for (let i = 1; i <= 5; i++) {
      if (await window.playTrack(0).then(() => true, () => false)) return i;
    }
    return 0;
  });
  assert.equal(played, 3, `plays on the third try (${played})`);
  check("if the audio cannot be read with CORS, the track still plays");

  console.log(`\n${step} checks passed.`);
} finally {
  await context.close();
  server.close();
}

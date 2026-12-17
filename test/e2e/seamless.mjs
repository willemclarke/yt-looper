// Measures the sound of a seamless loop in a real browser.
//
// The media file is a slow ramp: the value of every sample says which moment
// of the file it is. The page plays it through seamless.js and the worklet,
// and records what reaches the speakers. From that recording this checks that
// the loop has no silence in it, repeats with an exact period, and starts and
// ends where it was asked to. Run: node test/e2e/seamless.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const SECONDS = 20;
const RATE = 48000;
const START = 5;
const END = 8;
const LOW = 0.2; // the ramp runs from LOW to HIGH, so silence (0) is never a real value
const HIGH = 0.9;
const timeOf = (value) => ((value - LOW) / (HIGH - LOW)) * SECONDS;

function rampWav() {
  const data = Buffer.alloc(SECONDS * RATE * 2);
  for (let i = 0; i < SECONDS * RATE; i++) {
    data.writeInt16LE(Math.round((LOW + ((HIGH - LOW) * i) / (SECONDS * RATE)) * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const page_ = (FADE) => `<!doctype html><audio id="a" src="/media.wav" preload="auto"></audio>
<script src="/seamless.js"></script>
<script>
  // Tap whatever is sent to the speakers.
  window.heard = [];
  const TAP = "registerProcessor('tap', class extends AudioWorkletProcessor { process(i) { if (i[0][0]) this.port.postMessage(i[0][0].slice()); return true; } })";
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (to, ...rest) {
    if (to instanceof AudioDestinationNode && !window.tapping) {
      window.tapping = true;
      const ctx = this.context;
      window.sampleRate = ctx.sampleRate;
      ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([TAP], { type: "text/javascript" }))).then(() => {
        const tap = new AudioWorkletNode(ctx, "tap", { numberOfOutputs: 0 });
        tap.port.onmessage = (e) => window.heard.push(e.data);
        connect.call(this, tap);
      });
    }
    return connect.call(this, to, ...rest);
  };

  // Drive seamless.js the way content.js does.
  const a = document.getElementById("a");
  const seam = YTLooper.createSeamless({
    workletUrl: "/loop-worklet.js",
    onChange: () => (window.seamState = seam.state),
    onWrap: (pos) => (a.currentTime = ${START} + pos),
  });
  const EVENTS = ["seeking", "seeked", "play", "playing", "pause", "waiting", "ratechange", "volumechange", "emptied"];
  for (const type of EVENTS) {
    a.addEventListener(type, () => {
      if (a === seam.media) seam.onMedia(type);
      if ((type === "seeked" || type === "playing") && seam.state === "off" && !a.paused && Math.abs(a.currentTime - ${START}) < 0.1) {
        seam.arm(a, ${START}, ${END}, ${FADE});
      }
    });
  }
  window.begin = async () => {
    await a.play();
    await seam.prepare(a);
    a.currentTime = ${START};
  };
</script>`;

const wav = rampWav();
const files = {
  "/seamless.js": await readFile(new URL("../../src/content/seamless.js", import.meta.url)),
  "/loop-worklet.js": await readFile(new URL("../../src/content/loop-worklet.js", import.meta.url)),
};
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (path === "/media.wav") {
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
  if (files[path]) return res.writeHead(200, { "content-type": "text/javascript" }).end(files[path]);
  res.writeHead(200, { "content-type": "text/html" }).end(page_(Number(new URL(req.url, "http://x").searchParams.get("fade"))));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const browser = await chromium.launch({
  channel: "chromium",
  args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"],
});
try {
  // 12 ms: a join that cannot be heard. 1 s: a crossfade that can.
  for (const FADE of [0.012, 1]) {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/?fade=${FADE}`);
    await page.evaluate(() => window.begin());
    await page.waitForFunction(() => window.seamState === "looping", null, { timeout: 15000 });
    await page.waitForTimeout((END - START) * 3000 + 500);
    const { heard, rate } = await page.evaluate(() => ({
      heard: window.heard.flatMap((chunk) => Array.from(chunk)),
      rate: window.sampleRate,
    }));
    await page.close();

    const n = Math.round((END - START) * rate);
    const fade = Math.round(FADE * rate);
    const WINDOW = 480;
    // "Steady" means plain playback: 480 samples later, the ramp says 10 ms later.
    const steady = (i) => Math.abs(timeOf(heard[i]) - timeOf(heard[i - WINDOW]) - WINDOW / rate) < 0.002;

    // A join is where steady playback near the loop's end gives way to the crossfade.
    const joins = [];
    for (let i = WINDOW + 1; i < heard.length; i++) {
      if (steady(i - 1) && !steady(i) && timeOf(heard[i - 1]) > END - 0.1) {
        if (!joins.length || i - joins[joins.length - 1] > n / 2) joins.push(i);
      }
    }
    assert.ok(joins.length >= 3, `heard at least three joins (${joins.length})`);

    // 1. Every pass is the same audio as the one before it, exactly one loop length later.
    //    That is the proof of a sample-exact period.
    let worst = 0;
    for (let i = joins[0] + n; i < heard.length; i++) worst = Math.max(worst, Math.abs(heard[i] - heard[i - n]));
    assert.ok(worst < 1e-4, `passes repeat exactly every ${n} samples (largest difference ${worst})`);

    // 2. No silence anywhere in the loop.
    let silent = 0;
    for (let i = joins[0] - n + fade; i < heard.length; i++) if (Math.abs(heard[i]) < LOW / 2) silent++;
    assert.equal(silent, 0, "no silent samples in the loop");

    // 3. The loop is the region that was asked for.
    const after = joins[0] + fade + 2 * WINDOW; // well past the crossfade
    const startsAt = timeOf(heard[after]) - (after - joins[0]) / rate;
    const endsAt = timeOf(heard[joins[0] - WINDOW]) + WINDOW / rate;
    assert.ok(Math.abs(startsAt - START) < 0.06, `loop starts at ${startsAt.toFixed(3)}s, asked for ${START}`);
    assert.ok(Math.abs(endsAt - END) < 0.06, `loop ends at ${endsAt.toFixed(3)}s, asked for ${END}`);

    // 4. The crossfade lasts as long as it was asked to.
    let fadeEnd = joins[0];
    while (fadeEnd < joins[0] + n && !(steady(fadeEnd) && Math.abs(timeOf(heard[fadeEnd]) - (START + (fadeEnd - joins[0]) / rate)) < 0.06)) fadeEnd++;
    const measured = (fadeEnd - WINDOW - joins[0]) / rate;
    assert.ok(Math.abs(measured - FADE) < 0.02 + FADE * 0.1, `crossfade lasts ${measured.toFixed(3)}s, asked for ${FADE}s`);

    // 5. During a long crossfade both passages are present: halfway, the mix sits between them.
    if (FADE >= 0.5) {
      const mid = heard[joins[0] + Math.round(fade / 2)];
      const head = LOW + ((HIGH - LOW) * (START + FADE / 2)) / SECONDS;
      const tail = LOW + ((HIGH - LOW) * (END + FADE / 2)) / SECONDS;
      const expected = (head + tail) * Math.SQRT1_2; // equal-power: each at 0.707
      assert.ok(Math.abs(mid - expected) < 0.01, `halfway through the fade the mix is ${mid.toFixed(3)}, expected ${expected.toFixed(3)}`);
    }

    console.log(`  ok ${FADE}s crossfade at ${rate} Hz: ${joins.length} joins, passes repeat exactly every ${n} samples (difference ${worst.toExponential(1)}),`);
    console.log(`     no silent samples, loop is ${startsAt.toFixed(3)}s to ${endsAt.toFixed(3)}s (asked ${START}s to ${END}s), crossfade measured ${measured.toFixed(3)}s`);
  }
} finally {
  await browser.close();
  server.close();
}

// End-to-end test: loads the real extension into Chromium and drives it
// against a stand-in for a YouTube watch page (same URL, same element ids, a
// real media element). Run: npm run test:e2e
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = fileURLToPath(new URL("./.out/", import.meta.url));
const WATCH = "https://www.youtube.com/watch?v=";

const VIDEOS = {
  AAA: { title: "Three Hour Deep Focus Mix", author: "Night Shift Radio", description: "Enjoy.\n\n0:00 Opening\n0:40 Second Wind\n1:20 Last Light\n" },
  BBB: { title: "A Video With No Tracklist", author: "Someone Else", description: "Nothing to see." },
};

// Two minutes of quiet 8-bit mono audio: a real, seekable media file.
function wav(seconds, rate = 8000) {
  const data = Buffer.alloc(seconds * rate, 128);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const PAGE = `<!doctype html><title>Stand-in - YouTube</title>
<div id="movie_player" style="position:relative;width:800px;height:450px;background:#000">
  <video src="/media.wav" style="width:100%;height:100%"></video>
  <div class="ytp-progress-bar" style="position:absolute;left:0;right:0;bottom:20px;height:5px;background:#555"></div>
</div>
<script>
  const VIDEOS = ${JSON.stringify(VIDEOS)};
  const id = () => new URLSearchParams(location.search).get("v");
  const player = document.getElementById("movie_player");
  player.getVideoData = () => ({ video_id: id(), title: VIDEOS[id()]?.title, author: VIDEOS[id()]?.author });
  player.getPlayerResponse = () => ({ videoDetails: { videoId: id(), lengthSeconds: "120", shortDescription: VIDEOS[id()]?.description } });
  // YouTube changes video without loading a new page. This does the same.
  window.go = (v) => {
    history.pushState({}, "", "/watch?v=" + v);
    const video = document.querySelector("video");
    video.src = "/media.wav?" + v;
    video.play();
    document.dispatchEvent(new CustomEvent("yt-navigate-finish"));
  };
</script>`;

// Media is only seekable when the server answers byte-range requests.
function serveMedia(route, body) {
  const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? "");
  const headers = { "accept-ranges": "bytes", "content-type": "audio/wav" };
  if (!range) return route.fulfill({ status: 200, headers, body });
  const from = Number(range[1]);
  const to = range[2] ? Number(range[2]) : body.length - 1;
  headers["content-range"] = `bytes ${from}-${to}/${body.length}`;
  return route.fulfill({ status: 206, headers, body: body.subarray(from, to + 1) });
}

let step = 0;
const check = (name) => console.log(`  ok ${++step} ${name}`);

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const context = await chromium.launchPersistentContext("", {
  channel: "chromium",
  headless: !process.argv.includes("--headed"),
  viewport: { width: 1000, height: 700 },
  deviceScaleFactor: 2,
  args: [
    `--disable-extensions-except=${root}`,
    `--load-extension=${root}`,
    "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
  ],
});

try {
  const media = wav(120);
  await context.route("https://www.youtube.com/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/media.wav") return serveMedia(route, media);
    if (url.pathname === "/watch") return route.fulfill({ contentType: "text/html", body: PAGE });
    return route.fulfill({ contentType: "text/html", body: "<title>YouTube</title><p>home</p>" });
  });

  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const tabIdOf = (url) => worker.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]?.id, url);
  const pageState = (tabId) => worker.evaluate((id) => chrome.tabs.sendMessage(id, { cmd: "getState" }), tabId);
  const openPopup = async (tabId, scheme = "light") => {
    const popup = await context.newPage();
    await popup.emulateMedia({ colorScheme: scheme });
    await popup.setViewportSize({ width: 360, height: 640 });
    await popup.goto(`chrome-extension://${extensionId}/src/popup/popup.html?tabId=${tabId}`);
    return popup;
  };

  const page = await context.newPage();
  await page.goto(WATCH + "AAA");
  await page.evaluate(() => document.querySelector("video").play());
  const tabId = await tabIdOf(WATCH + "AAA");
  assert.ok(tabId, "the video tab is found");

  // ---- Popup reads the video ----
  const popup = await openPopup(tabId);
  await popup.waitForSelector("#deck:not([hidden])");
  assert.equal(await popup.textContent("#title"), VIDEOS.AAA.title);
  assert.equal(await popup.textContent("#author"), VIDEOS.AAA.author);
  assert.equal(await popup.textContent("#duration"), "2:00");
  assert.equal(await popup.locator("#tracks-list .row").count(), 3);
  assert.equal(await popup.isDisabled("#toggle"), true);
  check("popup shows the title, length and tracklist of the video");

  // ---- Bad input is refused ----
  await popup.fill("#start", "nonsense");
  await popup.press("#start", "Enter");
  assert.equal(await popup.getAttribute("#start", "aria-invalid"), "true");
  assert.match(await popup.textContent("#status"), /Use a time like/);
  await popup.fill("#start", "0:10");
  await popup.press("#start", "Tab");
  await popup.fill("#end", "0:05");
  await popup.press("#end", "Enter");
  assert.match(await popup.textContent("#status"), /Start must be before end/);
  check("bad times are refused with a reason");

  // ---- Typing a loop starts it ----
  // With a crossfade the player runs on past the end while the fade plays.
  // Set it to none to measure how tightly the loop itself holds.
  await popup.locator("#fade").fill("0");
  await popup.locator("#fade").dispatchEvent("change");
  await popup.waitForFunction(() => document.getElementById("fade-value").textContent === "none");
  await popup.fill("#end", "0:13");
  await popup.press("#end", "Enter");
  await popup.waitForSelector("#toggle.is-on");
  let s = await pageState(tabId);
  assert.deepEqual([s.start, s.end, s.enabled], [10, 13, true]);
  assert.equal(await popup.textContent("#length"), "Looping 0:03");
  const region = page.locator(".ytlooper-region.is-on");
  await region.waitFor();
  assert.ok(Math.abs(parseFloat(await region.evaluate((n) => n.style.left)) - (10 / 120) * 100) < 0.01);
  assert.equal(await worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId), "A·B");
  check("typing a start and end starts the loop, marks the progress bar and sets the badge");

  // ---- The loop holds, and holds tightly ----
  const run = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const v = document.querySelector("video");
        const seen = { max: 0, min: Infinity, wraps: 0, last: v.currentTime };
        const timer = setInterval(() => {
          const t = v.currentTime;
          if (t < seen.last - 1) seen.wraps++;
          seen.max = Math.max(seen.max, t);
          seen.min = Math.min(seen.min, t);
          seen.last = t;
        }, 5);
        setTimeout(() => (clearInterval(timer), resolve(seen)), 7500);
      })
  );
  assert.ok(run.wraps >= 2, `looped at least twice (${run.wraps})`);
  assert.ok(run.min >= 9.9, `never before the start (${run.min})`);
  assert.ok(run.max < 13.15, `never more than 150ms past the end (${run.max})`);
  check(`playback stays inside the loop (furthest past the end: ${Math.max(0, (run.max - 13) * 1000).toFixed(0)}ms)`);

  // ---- Seamless: after one pass the loop plays from the recording ----
  await popup.locator("#fade").fill("1");
  await popup.locator("#fade").dispatchEvent("change");
  await popup.waitForFunction(() => document.getElementById("fade-value").textContent === "1s");
  const untilSeamless = async () => {
    for (let i = 0; i < 80 && (await pageState(tabId)).seam !== "looping"; i++) await page.waitForTimeout(250);
  };
  await untilSeamless();
  assert.equal((await pageState(tabId)).seam, "looping");
  await page.waitForTimeout(1500); // the first crossfade, where the player is still running on past the end
  const seamRun = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const v = document.querySelector("video");
        const seen = { max: 0, min: Infinity, wraps: 0, last: v.currentTime };
        const timer = setInterval(() => {
          const t = v.currentTime;
          if (t < seen.last - 1) seen.wraps++;
          seen.max = Math.max(seen.max, t);
          seen.min = Math.min(seen.min, t);
          seen.last = t;
        }, 5);
        setTimeout(() => (clearInterval(timer), resolve(seen)), 6500);
      })
  );
  // Once the recording is in charge, the player is brought back at every join.
  assert.ok(seamRun.wraps >= 2 && seamRun.min >= 9.9 && seamRun.max < 13.3, JSON.stringify(seamRun));
  await page.evaluate(() => document.querySelector("video").pause());
  await page.waitForTimeout(700);
  const heldAt = await page.evaluate(() => document.querySelector("video").currentTime);
  await page.evaluate(() => document.querySelector("video").play());
  assert.equal((await pageState(tabId)).seam, "looping", "pausing keeps the seamless loop");
  assert.ok(heldAt >= 9.9 && heldAt < 13.3);
  await popup.locator("#fade").fill("2.5");
  await popup.locator("#fade").dispatchEvent("change");
  await popup.waitForFunction(() => document.getElementById("fade-value").textContent === "2.5s");
  assert.equal((await pageState(tabId)).fade, 2.5);
  await popup.locator("#fade").fill("1");
  await popup.locator("#fade").dispatchEvent("change");
  check("seamless looping takes over after one pass, survives a pause, and the crossfade can be set");

  // ---- Nudge, capture ----
  await popup.click('.point[data-edge="end"] .nudge[data-step="1"]');
  await popup.waitForFunction(() => document.getElementById("end").value === "0:14");
  await page.evaluate(() => (document.querySelector("video").currentTime = 11.5));
  await popup.click('.point[data-edge="end"] .capture');
  await popup.waitForFunction(() => document.getElementById("end").value.startsWith("0:11"));
  s = await pageState(tabId);
  assert.ok(s.end >= 11.5 && s.end < 12.5 && s.enabled);
  check("nudge moves the end by a second; 'Set to now' takes it from playback");

  // ---- Save, rename, library ----
  await popup.fill("#end", "0:13");
  await popup.press("#end", "Enter");
  await popup.click("#save");
  assert.match(await popup.textContent("#status"), /Saved "Loop 1" to your Library/);
  const tall = await popup.evaluate(() => document.body.offsetHeight);
  await popup.click("#status button"); // Rename: goes to the Library with the name ready to type over
  const name = popup.locator("#library-list .row-name");
  await name.waitFor();
  // The Library keeps the height the video view had, so the popup does not jump between tabs.
  assert.equal(await popup.evaluate(() => document.body.offsetHeight), tall);
  assert.equal(await name.evaluate((n) => n === document.activeElement), true);
  // The loop this tab is playing is marked in the Library, and loses the mark when the loop stops.
  const liveRow = popup.locator("#library-list .row.saved.is-live");
  await liveRow.waitFor();
  await worker.evaluate((id) => chrome.tabs.sendMessage(id, { cmd: "toggle" }), tabId);
  await liveRow.waitFor({ state: "detached" });
  await worker.evaluate((id) => chrome.tabs.sendMessage(id, { cmd: "toggle" }), tabId);
  await liveRow.waitFor();
  await popup.locator("body").screenshot({ path: out + "library-live.png" });
  await name.fill("The good bit");
  await name.press("Enter");
  await popup.click("#tab-now");
  await popup.waitForFunction(() => document.getElementById("library-count").textContent === "1");
  const stored = await worker.evaluate(() => chrome.storage.local.get("loops:AAA"));
  assert.equal(stored["loops:AAA"].loops[0].name, "The good bit");
  assert.equal(stored["loops:AAA"].title, VIDEOS.AAA.title);
  check("a loop is saved with the video's title and can be renamed");

  // ---- Tracklist ----
  await popup.click("#tracks-list .row:nth-child(2) .row-go");
  await popup.waitForFunction(() => document.getElementById("start").value === "0:40");
  s = await pageState(tabId);
  assert.deepEqual([s.start, s.end, s.enabled], [40, 80, true]);
  assert.ok(s.currentTime >= 39.9 && s.currentTime < 43);
  assert.equal(await popup.locator("#tracks-list .row.is-active").count(), 1);
  await popup.locator("body").screenshot({ path: out + "popup-light.png" });
  check("clicking a track loops that track");

  // ---- Keyboard shortcut path (the command relay sends these same messages) ----
  await worker.evaluate((id) => chrome.tabs.sendMessage(id, { cmd: "toggle" }), tabId);
  await page.waitForSelector(".ytlooper-toast.is-visible");
  assert.equal(await page.textContent(".ytlooper-toast"), "Loop off");
  assert.equal((await pageState(tabId)).enabled, false);
  await popup.waitForSelector("#toggle:not(.is-on)");
  assert.equal(await worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId), "");
  await worker.evaluate((id) => chrome.tabs.sendMessage(id, { cmd: "toggle" }), tabId);
  assert.equal(await page.textContent(".ytlooper-toast"), "Looping 0:40 – 1:20");
  check("a shortcut toggles the loop, confirms on the page and updates the open popup");

  // ---- Keys pressed on the page itself ----
  await page.bringToFront();
  await page.evaluate(() => (document.querySelector("video").currentTime = 50));
  await page.keyboard.press("BracketLeft");
  assert.equal(await page.textContent(".ytlooper-toast"), "Loop start 0:50");
  await page.evaluate(() => (document.querySelector("video").currentTime = 56));
  await page.keyboard.press("BracketRight");
  s = await pageState(tabId);
  assert.ok(s.start >= 50 && s.start < 51 && s.end >= 56 && s.end < 57 && s.enabled, JSON.stringify([s.start, s.end, s.enabled]));
  await page.keyboard.press("Backslash");
  assert.equal((await pageState(tabId)).enabled, false);
  await page.evaluate(() => {
    const box = document.body.appendChild(document.createElement("input"));
    box.focus();
  });
  await page.keyboard.press("Backslash");
  assert.equal((await pageState(tabId)).enabled, false, "typing in a text box does not trigger the keys");
  await page.evaluate(() => document.querySelector("input").remove());
  await worker.evaluate((id) => chrome.tabs.sendMessage(id, { cmd: "setLoop", start: 40, end: 80, enabled: true, quiet: true }), tabId);
  check("the [ ] and \\ keys set the start, set the end and toggle the loop on the page");

  // ---- Reload keeps the loop ----
  await page.reload();
  await page.evaluate(() => document.querySelector("video").play());
  await page.waitForSelector(".ytlooper-region.is-on");
  s = await pageState(tabId);
  assert.deepEqual([s.start, s.end, s.enabled], [40, 80, true]);
  await page.waitForFunction(() => document.querySelector("video").currentTime >= 39.9);
  await popup.waitForSelector("#toggle.is-on", { timeout: 8000 });
  check("reloading the page keeps the loop, and the popup reconnects");

  // ---- Another video in the same page ----
  await page.evaluate(() => window.go("BBB"));
  await popup.waitForFunction(() => document.getElementById("title").textContent === "A Video With No Tracklist");
  s = await pageState(tabId);
  assert.deepEqual([s.videoId, s.start, s.end, s.enabled], ["BBB", null, null, false]);
  assert.equal(await page.locator(".ytlooper-region").count(), 0);
  assert.equal(await popup.isHidden("#tracks"), true);
  const freeRun = await page.evaluate(async () => {
    const v = document.querySelector("video");
    v.currentTime = 79;
    await new Promise((r) => setTimeout(r, 2500));
    return v.currentTime;
  });
  assert.ok(freeRun > 80.5, `the old loop does not follow to the next video (${freeRun})`);
  check("a different video starts clean: the old loop does not follow it");

  // ---- Re-injection replaces the old copy ----
  await page.evaluate(() => window.go("AAA"));
  await page.waitForSelector(".ytlooper-region.is-on");
  await worker.evaluate(async (id) => {
    await chrome.scripting.executeScript({ target: { tabId: id }, files: ["src/lib/time.js", "src/lib/tracks.js", "src/content/content.js"] });
  }, tabId);
  await page.waitForSelector(".ytlooper-region.is-on");
  assert.equal(await page.locator(".ytlooper-region").count(), 1);
  assert.equal(await page.locator(".ytlooper-toast").count(), 1);
  // The audio route made by the first copy must still serve the new one.
  await worker.evaluate(async (id) => {
    await chrome.tabs.sendMessage(id, { cmd: "setLoop", start: 40, end: 43, enabled: true, quiet: true });
    await chrome.tabs.sendMessage(id, { cmd: "seek", time: 42 });
  }, tabId);
  await untilSeamless();
  s = await pageState(tabId);
  assert.deepEqual([s.seam, s.seamProblem], ["looping", ""]);
  assert.equal(await popup.textContent("#seam-state"), "");
  check("injecting the script again leaves exactly one copy running, and seamless looping still works");

  // ---- Opening a saved loop from the library ----
  await worker.evaluate(() =>
    chrome.storage.local.set({
      "loops:BBB": { videoId: "BBB", title: "A Video With No Tracklist", author: "Someone Else", duration: 120, updatedAt: 1, loops: [{ id: "x", name: "Chorus", start: 20, end: 30, createdAt: 1 }] },
    })
  );
  const elsewhere = await context.newPage();
  await elsewhere.goto("https://www.youtube.com/");
  const homeTab = await tabIdOf("https://www.youtube.com/");
  const libraryPopup = await openPopup(homeTab, "dark");
  await libraryPopup.waitForSelector("#view-library:not([hidden])");
  assert.equal(await libraryPopup.locator("#library-list .row").count(), 2);
  await libraryPopup.locator('#library-list .row[data-id="x"]').hover();
  await libraryPopup.locator("body").screenshot({ path: out + "library-dark.png" });
  await libraryPopup.emulateMedia({ colorScheme: "light" });
  await libraryPopup.locator("body").screenshot({ path: out + "library-light.png" });
  await libraryPopup.emulateMedia({ colorScheme: "dark" });

  // ---- Light and dark ----
  // The popup follows the system until the header button is used; the choice then
  // outlasts the popup, and choosing the system's own theme goes back to following it.
  {
    const themeIs = (p, want) =>
      p.waitForFunction((w) => document.documentElement.dataset.theme === w, want, { timeout: 3000 });
    await themeIs(libraryPopup, "dark");
    await libraryPopup.click("#theme");
    await themeIs(libraryPopup, "light");
    const again = await openPopup(1, "dark");
    await themeIs(again, "light");
    await again.click("#theme");
    await themeIs(again, "dark");
    await again.emulateMedia({ colorScheme: "light" });
    await themeIs(again, "light");
    await again.close();
    await libraryPopup.reload();
    await libraryPopup.locator("#library-list .row").first().waitFor();
  }
  check("the light and dark button overrides the system and is remembered");

  const opened = context.waitForEvent("page");
  await libraryPopup.locator('#library-list .row[data-id="x"]').locator(".row-go").click();
  const newPage = await opened;
  // A tab opened by the extension can start loading before the test's stand-in
  // page is in place. Load it again so the checks below see the stand-in.
  await newPage.waitForLoadState().catch(() => {});
  await newPage.reload();
  await newPage.waitForSelector(".ytlooper-region.is-on");
  assert.match(newPage.url(), /v=BBB&t=20s/);
  s = await pageState(await tabIdOf(WATCH + "BBB*"));
  assert.deepEqual([s.start, s.end, s.enabled], [20, 30, true]);
  check("a saved loop opens its video in a new tab, already looping");

  await libraryPopup.locator('#library-list .row[data-start="10"]').locator(".row-go").click();
  await page.waitForFunction(() => Math.abs(document.querySelector("video").currentTime - 10) < 2);
  s = await pageState(tabId);
  assert.deepEqual([s.start, s.end, s.enabled], [10, 13, true]);
  check("a saved loop for a video that is already open reuses that tab");

  // ---- Delete and undo ----
  await libraryPopup.bringToFront();
  const chorus = libraryPopup.locator('#library-list .row[data-id="x"]');
  await chorus.hover();
  await chorus.locator(".row-del").click();
  await libraryPopup.waitForFunction(() => document.querySelectorAll("#library-list .row").length === 1);
  await libraryPopup.click("#library-status button");
  await libraryPopup.waitForFunction(() => document.querySelectorAll("#library-list .row").length === 2);
  check("deleting a saved loop can be undone");

  // ---- Not on YouTube ----
  const other = await context.newPage();
  await other.goto("about:blank");
  await worker.evaluate(() => chrome.storage.local.clear());
  const blankTab = await worker.evaluate(async () => (await chrome.tabs.query({ url: "about:blank" }))[0]?.id ?? (await chrome.tabs.query({})).find((t) => !t.url)?.id);
  const emptyPopup = await openPopup(blankTab ?? 999999).catch(() => null);
  if (emptyPopup) {
    await emptyPopup.waitForSelector("#empty:not([hidden])");
    assert.equal(await emptyPopup.textContent("#empty-title"), "Open YouTube or SoundCloud");
    await emptyPopup.locator("body").screenshot({ path: out + "empty-light.png" });
    check("away from YouTube the popup says where it works");
  }

  // ---- A second look at the main popup, dark ----
  const darkPopup = await openPopup(tabId, "dark");
  await darkPopup.waitForSelector("#toggle.is-on");
  await darkPopup.locator("#title").click();
  await darkPopup.locator("body").screenshot({ path: out + "popup-dark.png" });
  await page.bringToFront();
  await page.screenshot({ path: out + "page.png" });

  console.log(`\n${step} checks passed. Screenshots in test/e2e/.out/`);
} finally {
  await context.close();
}

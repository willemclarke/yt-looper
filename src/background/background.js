// Service worker: relays keyboard shortcuts to the video tab, shows the badge,
// opens saved loops, and puts the content script into tabs that were already
// open when the extension was installed or reloaded.

const SOUNDCLOUD = /^https:\/\/soundcloud\.com\//;
const SUPPORTED = /^https:\/\/((www|music)\.youtube\.com|soundcloud\.com)\//;
const WATCH_URLS = ["https://www.youtube.com/watch*", "https://music.youtube.com/watch*"];
const CONTENT_FILES = ["src/lib/time.js", "src/lib/tracks.js", "src/content/seamless.js", "src/content/content.js"];
const COMMANDS = { "set-start": "setStart", "set-end": "setEnd", "toggle-loop": "toggle" };
const MAX_REMEMBERED_REGIONS = 300;

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { cmd: "ping" });
    return true;
  } catch {
    // No content script in this tab yet.
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url || !SUPPORTED.test(tab.url)) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: SOUNDCLOUD.test(tab.url)
        ? ["src/content/seamless.js", "src/content/bridge-soundcloud.js"]
        : ["src/content/bridge.js"],
      world: "MAIN",
    });
    await chrome.scripting.insertCSS({ target: { tabId }, files: ["src/content/content.css"] });
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
    return true;
  } catch {
    return false;
  }
}

// Finds the tab that is already playing this video or track, if there is one.
async function findTab(videoId) {
  if (!videoId.startsWith("sc:")) {
    const tabs = await chrome.tabs.query({ url: WATCH_URLS });
    return tabs.find((t) => new URL(t.url).searchParams.get("v") === videoId) ?? null;
  }
  // SoundCloud keeps playing a track while the page shows something else, so ask each tab.
  for (const tab of await chrome.tabs.query({ url: "https://soundcloud.com/*" })) {
    const playing = await chrome.tabs.sendMessage(tab.id, { cmd: "getState" }).catch(() => null);
    if (playing?.videoId === videoId) return tab;
  }
  return null;
}

// Opens a saved loop: in the tab that already has it when there is one,
// otherwise in a new tab that picks the loop up once it plays.
async function openLoop({ videoId, start, end }) {
  const tab = await findTab(videoId);
  if (tab && (await ensureContentScript(tab.id))) {
    await chrome.tabs.sendMessage(tab.id, { cmd: "setLoop", start, end, enabled: true, quiet: true });
    await chrome.tabs.sendMessage(tab.id, { cmd: "seek", time: start ?? 0 });
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return true;
  }
  await chrome.storage.local.set({ pending: { videoId, start, end, ts: Date.now() } });
  const url = videoId.startsWith("sc:")
    ? `https://soundcloud.com${videoId.slice(3)}`
    : `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&t=${Math.floor(start ?? 0)}s`;
  await chrome.tabs.create({ url });
  return true;
}

// The last region of every video is remembered. Keep only the most recent ones.
async function pruneRegions() {
  const all = await chrome.storage.local.get(null);
  const regions = Object.entries(all)
    .filter(([key]) => key.startsWith("region:"))
    .sort(([, a], [, b]) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const stale = regions.slice(MAX_REMEMBERED_REGIONS).map(([key]) => key);
  if (stale.length) await chrome.storage.local.remove(stale);
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  const cmd = COMMANDS[command];
  if (!cmd || !tab?.id) return;
  if (await ensureContentScript(tab.id)) {
    chrome.tabs.sendMessage(tab.id, { cmd }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "badge" && sender.tab) {
    chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: "#2de2c0" });
    chrome.action.setBadgeTextColor?.({ tabId: sender.tab.id, color: "#04121c" });
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: msg.on ? "A·B" : "" });
    return;
  }
  if (msg.type === "ensure") {
    ensureContentScript(msg.tabId).then(sendResponse);
    return true;
  }
  if (msg.type === "open") {
    openLoop(msg).then(sendResponse, () => sendResponse(false));
    return true;
  }
});

chrome.runtime.onStartup.addListener(pruneRegions);
chrome.runtime.onInstalled.addListener(pruneRegions);

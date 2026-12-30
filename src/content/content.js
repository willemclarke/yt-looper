// Looper content script: owns the loop for the video or track in this tab.
// The popup sends commands here; this script keeps
// playback inside the region, draws it on the progress bar and remembers it.
(() => {
  const { MIN_LOOP, round, clamp, formatTime, resolveLoop, parseTracks, createSeamless } = globalThis.YTLooper;

  // When the extension is reloaded or re-injected, the old copy of this script
  // is still attached to the page. Tell it to stand down before starting.
  const TAKEOVER = "ytlooper:takeover";
  document.dispatchEvent(new CustomEvent(TAKEOVER));

  const listeners = new AbortController();
  const { signal } = listeners;
  const SESSION_KEY = "ytlooper:on:";
  const PENDING_MAX_AGE = 10 * 60 * 1000;
  const MEDIA_EVENTS = [
    "timeupdate", "seeking", "seeked", "play", "playing", "pause", "waiting", "ratechange",
    "volumechange", "ended", "loadstart", "emptied", "loadedmetadata", "durationchange",
  ];
  // Seamless looping records one pass of the loop, so it has limits.
  const SEAMLESS_MIN = 1;
  const SEAMLESS_MAX = 300;
  const SEAMLESS_HOLD = 0.25; // how far past the end of the crossfade the player may run before the fallback
  const MIN_FADE = 0.012; // the shortest crossfade: enough to hide the join, too short to hear

  // `videoId` identifies what is playing: a YouTube video id,
  // "sc:/artist/track" or "bc:artist.bandcamp.com/track/name".
  const state = blankState(null);
  const ports = new Set();
  const prefs = { fade: 1 }; // fade: crossfade length in seconds
  let dead = false;
  let jumpTimer = 0;
  let toastTimer = 0;
  let syncToken = 0;
  let holdUntil = 0;
  let regionEl = null;
  let toastEl = null;
  let adWasShowing = false;

  function blankState(videoId) {
    return {
      videoId,
      title: "",
      author: "",
      duration: 0,
      isLive: false,
      start: null,
      end: null,
      enabled: false,
      tracks: [],
    };
  }

  const alive = () => !dead && Boolean(chrome.runtime?.id);
  const region = () => resolveLoop(state, state.duration);
  const rangeText = (r) => `${formatTime(r.start)} – ${formatTime(r.end)}`;

  // ---- Sites ---------------------------------------------------------------
  // Each site says where its player is and what is playing in it.

  function youtube() {
    const player = () => document.getElementById("movie_player");
    return {
      name: "youtube",
      media: () => document.querySelector("#movie_player video"),
      id: () => (location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") : null),
      adShowing: () => Boolean(player()?.classList.contains("ad-showing")),
      bar: () => document.querySelector("#movie_player .ytp-progress-bar"),
      toastHost: () => player() ?? document.body,
      meta: askBridge,
      listen(onMedia) {
        // Media events do not bubble, so listen in the capture phase. That also
        // survives YouTube replacing the video element.
        for (const type of MEDIA_EVENTS) document.addEventListener(type, onMedia, { capture: true, signal });
        document.addEventListener("yt-navigate-finish", sync, { signal });
        window.addEventListener("popstate", sync, { signal });
      },
    };
  }

  function soundcloud() {
    let current = null;
    const wired = new WeakSet();
    const link = () => document.querySelector(".playbackSoundBadge__titleLink");
    const id = () => {
      const href = link()?.getAttribute("href");
      return current && href ? `sc:${new URL(href, location.origin).pathname}` : null;
    };
    return {
      name: "soundcloud",
      media: () => current,
      id,
      adShowing: () => false,
      bar: () => document.querySelector(".playbackTimeline__progressWrapper"),
      toastHost: () => document.body,
      seamless: soundcloudSeamless,
      // The next track can start in the same element before the page says so.
      // Hold the loop off for a moment whenever a new source loads.
      settle: 900,
      meta: async () => ({
        videoId: id(),
        title: link()?.getAttribute("title") ?? "",
        author: document.querySelector(".playbackSoundBadge__lightLink")?.getAttribute("title") ?? "",
        duration: current?.duration,
        isLive: false,
        description: "",
      }),
      listen(onMedia) {
        // The audio element is never on the page. bridge-soundcloud.js hands it over.
        document.addEventListener(
          "ytlooper:media",
          (e) => {
            const el = e.relatedTarget;
            if (!(el instanceof HTMLMediaElement)) return;
            current = el;
            if (!wired.has(el)) {
              wired.add(el);
              for (const type of MEDIA_EVENTS) el.addEventListener(type, onMedia, { signal });
            }
            sync();
          },
          { signal }
        );
        document.dispatchEvent(new CustomEvent("ytlooper:whois"));
      },
    };
  }

  function bandcamp() {
    // The page carries the details of every track it can play, as JSON. The
    // stream's address says which of them is playing.
    let tralbum = null;
    const details = () => {
      if (!tralbum) {
        try {
          tralbum = JSON.parse(document.querySelector("[data-tralbum]").dataset.tralbum);
        } catch {
          return null; // not a track or album page
        }
      }
      return tralbum;
    };
    const trackId = (el) => Number(/\/stream\/[^/]+\/[^/]+\/(\d+)|[?&]track_id=(\d+)/.exec(el?.src ?? "")?.slice(1).find(Boolean)) || null;
    const media = () => [...document.querySelectorAll("audio")].find(trackId) ?? null;
    const track = () => {
      const playing = trackId(media());
      return (playing && details()?.trackinfo?.find((t) => t.track_id === playing)) || null;
    };
    // The track's own page, so that a loop is the same loop on the album page.
    // A few album tracks have no page; those are told apart by number.
    const id = () => {
      const t = track();
      if (!t) return null;
      const page = t.title_link ? new URL(t.title_link, location.origin) : null;
      return page ? `bc:${page.host}${page.pathname}` : `bc:${location.host}${location.pathname}#${t.track_id}`;
    };
    return {
      name: "bandcamp",
      media,
      id,
      adShowing: () => false,
      bar: () => document.querySelector(".inline_player .progbar_empty"),
      toastHost: () => document.body,
      meta: async () => {
        const t = track();
        return {
          videoId: id(),
          title: t?.title ?? "",
          author: t?.artist || details()?.artist || "",
          duration: t?.duration,
          isLive: false,
          description: "",
        };
      },
      listen(onMedia) {
        for (const type of MEDIA_EVENTS) document.addEventListener(type, onMedia, { capture: true, signal });
      },
    };
  }

  function currentSite() {
    if (location.hostname.endsWith("soundcloud.com")) return soundcloud();
    if (location.hostname.endsWith("bandcamp.com")) return bandcamp();
    return youtube();
  }
  const SITE = currentSite();

  // ---- Loop engine ---------------------------------------------------------

  const WORKLET_URL = chrome.runtime.getURL("src/content/loop-worklet.js");
  const seamCallbacks = {
    onChange: () => push(),
    // The recording is `pos` seconds into the loop. Bring the player there too, for the picture and the progress bar.
    onWrap: (pos) => {
      const v = SITE.media();
      if (v && v === seam.media) v.currentTime = seam.start + pos;
    },
  };
  const seam = SITE.seamless?.(seamCallbacks) ?? createSeamless({ workletUrl: WORKLET_URL, ...seamCallbacks });

  // On SoundCloud the seamless engine runs in the page's world (bridge-soundcloud.js
  // says why). This stands in for it here and passes orders across.
  function soundcloudSeamless({ onChange, onWrap }) {
    const order = (msg) =>
      document.dispatchEvent(new CustomEvent("ytlooper:seam-in", { detail: JSON.stringify({ ...msg, workletUrl: WORKLET_URL }) }));
    const self = {
      state: "off",
      problem: "",
      media: null,
      start: 0,
      end: 0,
      fade: 0,
      prepare: () => order({ cmd: "prepare" }),
      arm(media, start, end, fade) {
        Object.assign(self, { media, start, end, fade });
        order({ cmd: "arm", start, end, fade });
      },
      disarm: () => order({ cmd: "disarm" }),
      onMedia() {}, // the engine listens to the audio element itself
    };
    document.addEventListener(
      "ytlooper:seam-out",
      (e) => {
        const msg = JSON.parse(e.detail);
        if (msg.type === "wrap") return onWrap(msg.pos);
        Object.assign(self, { state: msg.state, problem: msg.problem });
        onChange();
      },
      { signal }
    );
    return self;
  }

  // The region that can loop seamlessly right now, with its crossfade length, or null.
  function seamlessRegion() {
    const r = region();
    if (!state.enabled || !r || SITE.adShowing()) return null;
    const length = r.end - r.start;
    if (length < SEAMLESS_MIN || length > SEAMLESS_MAX) return null;
    // The crossfade plays the audio after the loop's end, so that audio must exist.
    const room = state.duration - r.end - SEAMLESS_HOLD - 0.35;
    if (room < MIN_FADE) return null;
    const fade = clamp(prefs.fade, MIN_FADE, Math.min(length / 3, room));
    return { ...r, fade };
  }

  // Media events arrive about four times a second, which is too coarse to loop
  // cleanly. When the end is near, a timer covers the last stretch exactly.
  function enforce(slack = 0) {
    clearTimeout(jumpTimer);
    const v = SITE.media();
    const r = region();

    const sr = seamlessRegion();
    if (
      seam.state !== "off" &&
      (!sr || sr.start !== seam.start || sr.end !== seam.end || sr.fade !== seam.fade || seam.media !== v)
    ) {
      seam.disarm();
    }
    if (sr && v) seam.prepare(v);

    if (!state.enabled || !v || !r || SITE.adShowing() || performance.now() < holdUntil) return;

    // Stop just short of the very end so the site never starts the next video.
    // While the seamless recording is in charge it brings the player back
    // itself; this is then only the fallback, a little past the end.
    const hold = seam.state === "off" ? 0 : seam.fade + SEAMLESS_HOLD;
    const end = Math.max(Math.min(r.end, state.duration - 0.25), r.start + 0.1) + hold;
    const t = v.currentTime;
    if (v.ended || t >= end - slack || t < r.start - 0.3) {
      if (seam.state === "recording") seam.disarm();
      v.currentTime = r.start;
      if (v.ended) v.play().catch(() => {});
      return;
    }
    if (v.paused) return;
    const wait = (end - t) / (v.playbackRate || 1);
    if (wait < 0.5) jumpTimer = setTimeout(() => enforce(0.03), wait * 1000);
  }

  function updateDuration() {
    const v = SITE.media();
    if (!state.videoId || !v || SITE.adShowing()) return;
    if (v.duration === Infinity) state.isLive = true;
    else if (Number.isFinite(v.duration) && v.duration > 0) state.duration = v.duration;
  }

  // ---- State changes -------------------------------------------------------

  function apply(patch) {
    Object.assign(state, patch);
    if (state.enabled && !region()) state.enabled = false;
    persist();
    render();
    push();
    enforce();
  }

  function persist() {
    const id = state.videoId;
    if (!id) return;
    try {
      if (state.enabled) sessionStorage.setItem(SESSION_KEY + id, "1");
      else sessionStorage.removeItem(SESSION_KEY + id);
    } catch {
      // Session storage can be blocked; the loop then stops on reload.
    }
    const key = `region:${id}`;
    const write =
      state.start == null && state.end == null
        ? chrome.storage.local.remove(key)
        : chrome.storage.local.set({
            [key]: { start: state.start, end: state.end, updatedAt: Date.now() },
          });
    write.catch(() => {});
    chrome.runtime.sendMessage({ type: "badge", on: state.enabled }).catch(() => {});
  }

  function handle(msg) {
    if (msg.cmd === "ping") return { ok: true };
    if (msg.cmd === "getState") return snapshot();

    const v = SITE.media();
    if (!state.videoId || !v) return { error: "no-video", message: "Nothing is playing on this page." };
    if (state.isLive) return { error: "live", message: "Live streams can't be looped" };
    if (SITE.adShowing() && msg.time == null && (msg.cmd === "setStart" || msg.cmd === "setEnd")) {
      return { error: "ad", message: "Wait for the ad to finish" };
    }

    const now = round(v.currentTime);
    switch (msg.cmd) {
      case "setStart": {
        const start = msg.time ?? now;
        // A start at or past the end begins a new loop: the old end no longer applies.
        const end = state.end != null && start > state.end - MIN_LOOP ? null : state.end;
        apply({ start, end });
        break;
      }
      case "setEnd": {
        const end = msg.time ?? now;
        const start = state.start ?? 0;
        if (end < start + MIN_LOOP) {
          return { error: "order", message: `End must be after ${formatTime(start)}` };
        }
        // Marking the end from playback is the moment the loop is complete, so start it.
        const enabled = msg.time == null ? true : state.enabled;
        apply({ end, enabled });
        break;
      }
      case "setLoop": {
        const next = resolveLoop(msg, state.duration);
        const empty = msg.start == null && msg.end == null;
        if (!empty && !next) return { error: "order", message: "Start must be before end" };
        apply({ start: msg.start ?? null, end: msg.end ?? null, enabled: msg.enabled ?? state.enabled });
        break;
      }
      case "toggle": {
        const r = region();
        if (!r) return { error: "empty", message: "Set a loop start or end first" };
        apply({ enabled: !state.enabled });
        break;
      }
      case "clear":
        apply({ start: null, end: null, enabled: false });
        break;
      case "seek":
        v.currentTime = clamp(msg.time, 0, state.duration || msg.time);
        break;
      case "playPause":
        if (v.paused) v.play().catch(() => {});
        else v.pause();
        break;
      default:
        return { error: "unknown" };
    }
    return snapshot();
  }

  // ---- Talking to the popup ------------------------------------------------

  function snapshot() {
    const v = SITE.media();
    return {
      ...state,
      site: SITE.name,
      currentTime: v?.currentTime ?? 0,
      paused: v?.paused ?? true,
      rate: v?.playbackRate ?? 1,
      ad: SITE.adShowing(),
      fade: prefs.fade,
      seam: seam.state, // "off", "recording" (first pass) or "looping" (gapless)
      seamProblem: seam.problem,
    };
  }

  function post(message) {
    for (const port of ports) {
      try {
        port.postMessage(message);
      } catch {
        ports.delete(port);
      }
    }
  }

  const push = () => post({ type: "state", state: snapshot() });

  function onConnect(port) {
    if (port.name !== "ytlooper") return;
    ports.add(port);
    port.onDisconnect.addListener(() => ports.delete(port));
    port.onMessage.addListener((msg) => {
      const result = handle(msg);
      if (result?.error) port.postMessage({ type: "error", ...result });
    });
    port.postMessage({ type: "state", state: snapshot() });
  }

  function onMessage(msg, _sender, sendResponse) {
    if (msg?.cmd) sendResponse(handle(msg));
  }

  function onStorageChanged(changes) {
    if (!changes.prefs) return;
    Object.assign(prefs, changes.prefs.newValue);
    push();
    enforce();
  }

  // ---- Following what is playing -------------------------------------------

  // The sites change video or track without loading a new page, so what is
  // playing in this tab can change at any time. Every loop belongs to one id.
  async function sync() {
    if (!alive()) return destroy();
    const id = SITE.id();
    if (id === state.videoId) {
      updateDuration();
      render();
      return;
    }

    const token = ++syncToken;
    clearTimeout(jumpTimer);
    Object.assign(state, blankState(id));
    enforce();
    render();
    push();
    chrome.runtime.sendMessage({ type: "badge", on: false }).catch(() => {});
    if (!id) return;

    const key = `region:${id}`;
    const stored = await chrome.storage.local.get([key, "pending"]).catch(() => ({}));
    if (token !== syncToken) return;

    // "pending" is a loop opened from the library for a tab that was still loading.
    const pending = stored.pending;
    if (pending?.videoId === id && Date.now() - pending.ts < PENDING_MAX_AGE) {
      chrome.storage.local.remove("pending").catch(() => {});
      Object.assign(state, { start: pending.start, end: pending.end, enabled: true });
    } else if (stored[key]) {
      let resume = false;
      try {
        resume = sessionStorage.getItem(SESSION_KEY + id) === "1";
      } catch {
        // Blocked session storage: keep the region, leave the loop off.
      }
      Object.assign(state, { start: stored[key].start, end: stored[key].end, enabled: resume });
    }

    updateDuration();
    if (state.enabled) {
      persist();
      const r = region();
      if (r) toast(`Looping ${rangeText(r)}`);
    }
    render();
    push();
    enforce();
    loadMeta(token);
  }

  // Asks bridge.js, which can reach YouTube's player object, what is playing.
  function askBridge() {
    return new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      const done = (value) => {
        clearTimeout(timer);
        document.removeEventListener("ytlooper:res", onReply);
        resolve(value);
      };
      const onReply = (e) => {
        try {
          const data = JSON.parse(e.detail);
          if (data.id === id) done(data);
        } catch {
          // Not our reply.
        }
      };
      const timer = setTimeout(() => done(null), 400);
      document.addEventListener("ytlooper:res", onReply);
      document.dispatchEvent(new CustomEvent("ytlooper:req", { detail: id }));
    });
  }

  async function loadMeta(token, attempt = 0) {
    const data = await SITE.meta();
    if (token !== syncToken || dead) return;

    if (data?.videoId === state.videoId) {
      state.title = data.title;
      state.author = data.author;
      state.isLive = state.isLive || data.isLive;
      if (!state.duration && data.duration) state.duration = data.duration;
      state.tracks = parseTracks(data.description, data.duration || state.duration);
      if (state.isLive) state.enabled = false;
    } else if (attempt < 40) {
      // During a navigation, and for the whole of an ad, the player describes a
      // different video. Keep asking: quickly at first, then every two seconds.
      setTimeout(() => loadMeta(token, attempt + 1), attempt < 6 ? 500 : 2000);
    }
    if (!state.title) {
      state.title = document.title.replace(/^\(\d+\)\s*/, "").replace(/\s*-?\s*YouTube( Music)?$/, "");
    }
    render();
    push();
    enforce();
  }

  function onMediaEvent(e) {
    const v = SITE.media();
    if (e.target !== v) return;
    if (!alive()) return destroy();
    const type = e.type;

    if (SITE.settle && (type === "loadstart" || type === "emptied")) {
      holdUntil = performance.now() + SITE.settle;
      setTimeout(sync, SITE.settle + 50);
    }
    if (SITE.id() !== state.videoId || type === "loadedmetadata" || type === "durationchange") sync();

    const ad = SITE.adShowing();
    if (ad !== adWasShowing) {
      adWasShowing = ad;
      updateDuration();
      render();
      push();
    }
    if (regionEl && !regionEl.isConnected) render();

    if (v === seam.media) seam.onMedia(type);
    enforce();
    // Every pass of a loop starts with a seek to its start: the moment to record a clean pass.
    if ((type === "seeked" || type === "playing") && seam.state === "off" && !v.paused) {
      const r = seamlessRegion();
      if (r && Math.abs(v.currentTime - r.start) < 0.1) seam.arm(v, r.start, r.end, r.fade);
    }
    if (ports.size) post({ type: "tick", t: v.currentTime, paused: v.paused, rate: v.playbackRate });
  }

  // ---- What the page shows -------------------------------------------------

  function render() {
    const bar = SITE.bar();
    const r = region();
    if (!bar || !r || !state.duration || SITE.adShowing()) {
      regionEl?.remove();
      return;
    }
    if (!regionEl) {
      regionEl = document.createElement("div");
      regionEl.className = "ytlooper-region";
    }
    if (regionEl.parentNode !== bar) bar.appendChild(regionEl);
    regionEl.style.left = `${(r.start / state.duration) * 100}%`;
    regionEl.style.width = `${((r.end - r.start) / state.duration) * 100}%`;
    regionEl.classList.toggle("is-on", state.enabled);
  }

  function toast(text) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "ytlooper-toast";
      toastEl.setAttribute("role", "status");
    }
    const host = SITE.toastHost();
    if (toastEl.parentNode !== host) host.appendChild(toastEl);
    toastEl.classList.toggle("is-fixed", host === document.body);
    toastEl.textContent = text;
    toastEl.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl?.classList.remove("is-visible"), 1800);
  }

  // ---- Start and stop ------------------------------------------------------

  function destroy() {
    if (dead) return;
    dead = true;
    listeners.abort();
    clearTimeout(jumpTimer);
    clearTimeout(toastTimer);
    seam.disarm();
    regionEl?.remove();
    toastEl?.remove();
    for (const port of ports) {
      try {
        port.disconnect();
      } catch {
        // Already gone.
      }
    }
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.runtime.onConnect.removeListener(onConnect);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    } catch {
      // The extension was reloaded; its listeners went with it.
    }
  }

  document.addEventListener(TAKEOVER, destroy, { signal });
  chrome.runtime.onMessage.addListener(onMessage);
  chrome.runtime.onConnect.addListener(onConnect);
  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.storage.local
    .get("prefs")
    .then(({ prefs: saved }) => Object.assign(prefs, saved))
    .catch(() => {})
    .finally(() => {
      SITE.listen(onMediaEvent);
      sync();
    });
})();

// Popup: a live remote control for the loop in the current tab, plus the
// library of saved loops. The content script owns the loop; this file only
// sends commands and draws the state it is sent back.
(() => {
  const { clamp, parseTime, formatTime: fmt, resolveLoop } = globalThis.YTLooper;
  const SUPPORTED = /^https:\/\/((www|music)\.youtube\.com|soundcloud\.com|([\w-]+\.)?bandcamp\.com)\//;
  const SOUNDCLOUD = /^https:\/\/soundcloud\.com\//;
  const BANDCAMP = /^https:\/\/([\w-]+\.)?bandcamp\.com\//;
  const EDGES = ["start", "end"];

  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const same = (a, b) => (a == null ? b == null : b != null && Math.abs(a - b) < 0.01);

  let tabId = null;
  let port = null;
  let S = null; // last state from the content script
  let onSite = false; // the tab is on a site Looper works on
  let onSoundCloud = false;
  let onBandcamp = false;
  let unreachable = false;
  let reconnects = 0;
  let view = "now";
  let library = []; // every video that has saved loops
  let librarySig = "";
  let tracksSig = "";
  let drag = null;
  let undo = null;
  let statusTimer = 0;
  let shownSecond = -1;
  let shownTrack = -1;
  let gotFirstState = () => {};
  const firstState = new Promise((r) => (gotFirstState = r));
  const clock = { t: 0, at: 0, paused: true, rate: 1 };

  const send = (msg) => {
    try {
      port?.postMessage(msg);
    } catch {
      // The tab went away; the disconnect handler takes over.
    }
  };
  const dur = () => S?.duration || 0;
  const bounds = () => drag?.draft ?? { start: S?.start ?? null, end: S?.end ?? null };

  // ---- Connection ----------------------------------------------------------

  async function init() {
    bind();
    await refreshLibrary();
    chrome.storage.onChanged.addListener(refreshLibrary);

    const forced = Number(new URLSearchParams(location.search).get("tabId"));
    const tab = forced
      ? await chrome.tabs.get(forced).catch(() => null)
      : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    tabId = tab?.id ?? null;
    onSite = SUPPORTED.test(tab?.url ?? "");
    onSoundCloud = SOUNDCLOUD.test(tab?.url ?? "");
    onBandcamp = BANDCAMP.test(tab?.url ?? "");

    if (onSite) {
      if (await chrome.runtime.sendMessage({ type: "ensure", tabId })) connect();
      else unreachable = true;
      await Promise.race([firstState, sleep(500)]);
    }
    show(S?.videoId || !library.length ? "now" : "library");
    renderNow();
    requestAnimationFrame(frame);
  }

  function connect() {
    port = chrome.tabs.connect(tabId, { name: "ytlooper" });
    port.onMessage.addListener((msg) => {
      if (msg.type === "state") {
        S = msg.state;
        reconnects = 0;
        setClock(S.currentTime, S.paused, S.rate);
        renderNow();
        gotFirstState();
      } else if (msg.type === "tick") {
        const wasPaused = clock.paused;
        setClock(msg.t, msg.paused, msg.rate);
        if (wasPaused !== clock.paused) markLive();
      } else if (msg.type === "error") {
        say(msg.message, { error: true });
      }
    });
    port.onDisconnect.addListener(async () => {
      port = null;
      S = null;
      renderNow();
      // A page reload drops the connection. Wait for the new page and rejoin.
      if (reconnects++ < 6) {
        await sleep(700);
        if (await chrome.runtime.sendMessage({ type: "ensure", tabId }).catch(() => false)) connect();
      } else {
        unreachable = true;
        renderNow();
      }
    });
  }

  function setClock(t, paused, rate) {
    Object.assign(clock, { t, paused, rate: rate || 1, at: performance.now() });
  }

  // ---- This video ----------------------------------------------------------

  function emptyCopy() {
    if (S?.isLive) {
      return ["Live streams can't be looped", "Looper needs a video with a fixed length. It works once the stream is published as a video."];
    }
    if (!onSite) {
      return ["Open YouTube, SoundCloud or Bandcamp", "Looper works on any YouTube video and any SoundCloud or Bandcamp track. Loops you save are in your Library."];
    }
    if (unreachable) {
      return ["Reload this tab", "Looper couldn't reach this page. Reload it, then open Looper again."];
    }
    if (onSoundCloud) {
      return ["Press play on a track", "Looper picks a track up when it starts. If one is already playing, pause it and play it again."];
    }
    if (onBandcamp) {
      return ["Press play on a track", "Open a track or album page and press play. Looper picks the track up when it starts."];
    }
    return ["Pick a video", "Start playing a video and Looper is ready."];
  }

  function renderNow() {
    markLive();
    const ready = Boolean(S?.videoId) && !S.isLive;
    $("deck").hidden = !ready;
    $("empty").hidden = ready;
    if (!ready) {
      const [title, text] = emptyCopy();
      $("empty-title").textContent = title;
      $("empty-text").textContent = text;
      return;
    }
    $("title").textContent = S.title || "Untitled";
    $("title").title = S.title;
    $("author").textContent = S.author;
    $("duration").textContent = fmt(Math.floor(dur()));
    renderRegion();
    renderTracks();
    markActiveRows();
    const entry = library.find((e) => e.videoId === S.videoId);
    if (entry && !entry.title && S.title) fillTitle(S.videoId, S.title, S.author);
  }

  function renderRegion() {
    const d = dur();
    const { start, end } = bounds();
    const r = resolveLoop({ start, end }, d);
    const a = d ? (start ?? 0) / d : 0;
    const b = d ? Math.min(end ?? d, d) / d : 1;

    for (const edge of EDGES) {
      const input = $(edge);
      if (document.activeElement !== input) {
        input.value = fmt(edge === "start" ? start : end);
        input.removeAttribute("aria-invalid");
      }
      const handle = document.querySelector(`.tl-handle[data-edge="${edge}"]`);
      handle.style.left = `${(edge === "start" ? a : b) * 100}%`;
      handle.classList.toggle("is-set", (edge === "start" ? start : end) != null);
    }
    $("end").placeholder = fmt(Math.floor(d));

    const region = $("region");
    region.hidden = !r;
    region.style.left = `${a * 100}%`;
    region.style.width = `${(b - a) * 100}%`;
    region.classList.toggle("is-on", S.enabled);

    const toggle = $("toggle");
    toggle.textContent = S.enabled ? "Stop loop" : "Start loop";
    toggle.classList.toggle("is-on", S.enabled);
    toggle.disabled = !r;
    $("save").disabled = !r;
    $("clear").disabled = start == null && end == null;

    // Seamless looping needs no words when it works. Say so only when it cannot be used here.
    const seam = $("seam-state");
    seam.textContent = S.enabled && S.seam === "off" && S.seamProblem ? "Seamless looping is not available on this page" : "";
    seam.title = S.seamProblem ?? "";
    if (document.activeElement !== $("fade")) $("fade").value = S.fade;
    $("fade-value").textContent = S.fade > 0 ? `${S.fade}s` : "none";

    const length = $("length");
    length.textContent = r ? `${S.enabled ? "Looping" : "Loop"} ${fmt(r.end - r.start)}` : "";
    length.classList.toggle("is-on", S.enabled);
  }

  function renderTracks() {
    const tracks = S.tracks ?? [];
    const sig = `${S.videoId}:${tracks.length}:${dur()}`;
    $("tracks").hidden = !tracks.length;
    if (sig === tracksSig) return;
    tracksSig = sig;
    shownTrack = -1;
    $("tracks-count").textContent = tracks.length || "";
    $("tracks-list").replaceChildren(
      ...tracks.map((track) => {
        const end = track.end ?? dur();
        const go = el(
          "button",
          { type: "button", className: "row-go", title: `Loop ${track.title}` },
          el("span", { className: "row-time", textContent: fmt(track.start) }),
          el("span", { className: "row-title", textContent: track.title })
        );
        go.addEventListener("click", () => playHere(track.start, end));
        const li = el("li", { className: "row" }, go);
        li.dataset.start = track.start;
        li.dataset.end = end;
        return li;
      })
    );
  }

  // Highlights the row whose times are the loop that is set right now.
  function markActiveRows() {
    if (!S) return;
    for (const row of document.querySelectorAll("#deck .row")) {
      const active = same(Number(row.dataset.start), S.start) && same(Number(row.dataset.end), S.end);
      row.classList.toggle("is-active", active);
    }
  }

  function playHere(start, end) {
    send({ cmd: "setLoop", start, end, enabled: true });
    send({ cmd: "seek", time: start });
  }

  // Runs every frame so the playhead moves smoothly between the page's updates.
  function frame() {
    requestAnimationFrame(frame);
    if (!S?.videoId || !dur()) return;
    const d = dur();
    const elapsed = clock.paused ? 0 : ((performance.now() - clock.at) / 1000) * clock.rate;
    let t = clock.t + elapsed;
    const r = S.enabled ? resolveLoop(S, d) : null;
    if (r && t > r.end) t = r.end;
    t = clamp(t, 0, d);

    $("playhead").style.left = `${(t / d) * 100}%`;
    $("play").classList.toggle("is-playing", !clock.paused);
    const second = Math.floor(t);
    if (second === shownSecond) return;
    shownSecond = second;
    $("now").textContent = fmt(second);

    const tracks = S.tracks ?? [];
    const current = tracks.findLastIndex((track) => track.start <= t);
    if (current !== shownTrack) {
      shownTrack = current;
      [...$("tracks-list").children].forEach((row, i) => row.classList.toggle("is-current", i === current));
    }
  }

  // ---- Editing the loop ----------------------------------------------------

  function invalid(input, message) {
    input.setAttribute("aria-invalid", "true");
    say(message, { error: true });
  }

  function commit(edge, enable) {
    if (!S) return;
    const input = $(edge);
    const raw = input.value.trim();
    const value = raw === "" ? null : parseTime(raw);
    if (raw !== "" && value == null) return invalid(input, "Use a time like 1:30, 1:05:00 or 90.");
    if (value != null && dur() && value > dur()) {
      return invalid(input, `This video is ${fmt(Math.floor(dur()))} long.`);
    }
    const next = { start: S.start, end: S.end, [edge]: value };
    if (next.start == null && next.end == null) return send({ cmd: "clear" });
    if (!resolveLoop(next, dur())) return invalid(input, "Start must be before end.");
    input.removeAttribute("aria-invalid");
    say("");
    send({ cmd: "setLoop", ...next, ...(enable ? { enabled: true } : {}) });
  }

  // Moves one side of the loop, then plays the part that changed so the edit can be heard.
  function nudge(edge, step) {
    if (!S || !dur()) return;
    const base = S[edge] ?? (edge === "start" ? 0 : dur());
    const value = Math.round(clamp(base + step, 0, dur()) * 10) / 10;
    const next = { start: S.start, end: S.end, [edge]: value };
    if (!resolveLoop(next, dur())) return say("Start must be before end.", { error: true });
    say("");
    send({ cmd: "setLoop", ...next });
    if (S.enabled) audition(edge, next);
  }

  function audition(edge, { start, end }) {
    const from = start ?? 0;
    send({ cmd: "seek", time: edge === "start" ? from : Math.max(from, (end ?? dur()) - 2) });
  }

  function timeAt(e) {
    const rect = $("track").getBoundingClientRect();
    return Math.round(clamp((e.clientX - rect.left) / rect.width, 0, 1) * dur());
  }

  function onPointerDown(e) {
    if (!S || !dur() || e.button) return;
    const handle = e.target.closest(".tl-handle");
    $("track").setPointerCapture(e.pointerId);
    if (handle) {
      drag = { edge: handle.dataset.edge, handle, draft: { start: S.start, end: S.end }, sent: 0, moved: false };
      handle.classList.add("is-dragging");
    } else {
      drag = { seek: true, sent: performance.now() };
      send({ cmd: "seek", time: timeAt(e) });
    }
  }

  function onPointerMove(e) {
    if (!drag) return;
    const now = performance.now();
    const due = now - drag.sent > 110;
    if (drag.seek) {
      if (due) {
        drag.sent = now;
        send({ cmd: "seek", time: timeAt(e) });
      }
      return;
    }
    const d = dur();
    const t = timeAt(e);
    const { draft, edge } = drag;
    if (edge === "start") draft.start = clamp(t, 0, Math.max(0, (draft.end ?? d) - 1));
    else draft.end = clamp(t, Math.min(d, (draft.start ?? 0) + 1), d);
    drag.moved = true;
    renderRegion();
    if (due) {
      drag.sent = now;
      send({ cmd: "setLoop", ...draft });
    }
  }

  function onPointerUp() {
    if (!drag) return;
    const { edge, draft, moved, handle } = drag;
    handle?.classList.remove("is-dragging");
    drag = null;
    if (edge && moved) {
      send({ cmd: "setLoop", ...draft });
      if (S?.enabled) audition(edge, draft);
    }
    if (S) renderRegion();
  }

  // ---- Saved loops ---------------------------------------------------------

  const keyOf = (videoId) => `loops:${videoId}`;

  async function readEntry(videoId) {
    return (await chrome.storage.local.get(keyOf(videoId)))[keyOf(videoId)] ?? null;
  }

  async function writeEntry(entry) {
    if (!entry.loops.length) return chrome.storage.local.remove(keyOf(entry.videoId));
    entry.loops.sort((a, b) => a.start - b.start);
    entry.updatedAt = Date.now();
    return chrome.storage.local.set({ [keyOf(entry.videoId)]: entry });
  }

  async function refreshLibrary() {
    const all = await chrome.storage.local.get(null);
    const next = Object.entries(all)
      .filter(([key]) => key.startsWith("loops:"))
      .map(([, entry]) => entry)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const sig = JSON.stringify(next);
    if (sig === librarySig) return;
    librarySig = sig;
    library = next;
    renderLibrary();
  }

  async function saveLoop() {
    const r = S && resolveLoop(S, dur());
    if (!r) return;
    const entry = (await readEntry(S.videoId)) ?? { videoId: S.videoId, loops: [] };
    let loop = entry.loops.find((l) => same(l.start, r.start) && same(l.end, r.end));
    if (loop) {
    } else {
      const track = (S.tracks ?? []).find((t) => same(t.start, r.start) && same(t.end ?? dur(), r.end));
      loop = {
        id: crypto.randomUUID(),
        name: track?.title ?? `Loop ${entry.loops.length + 1}`,
        start: r.start,
        end: r.end,
        createdAt: Date.now(),
      };
      entry.loops.push(loop);
      Object.assign(entry, { title: S.title, author: S.author, duration: dur() });
      await writeEntry(entry);
      await refreshLibrary();
    }
    // Offer the next step: the loop can be named in the Library.
    const added = loop.id;
    say(`Saved "${loop.name}" to your Library.`, {
      action: "Rename",
      onAction: () => {
        show("library");
        const name = document.querySelector(`#library-list [data-id="${added}"] .row-name`);
        name?.scrollIntoView({ block: "nearest" });
        name?.focus();
        name?.select();
      },
    });
  }

  // A loop saved before the page had told us its title gets the title once it is known.
  async function fillTitle(videoId, title, author) {
    const entry = await readEntry(videoId);
    if (!entry || entry.title) return;
    Object.assign(entry, { title, author });
    await writeEntry(entry);
  }

  async function renameLoop(videoId, loopId, name) {
    const entry = await readEntry(videoId);
    const loop = entry?.loops.find((l) => l.id === loopId);
    if (!loop || loop.name === name) return;
    loop.name = name;
    await writeEntry(entry);
  }

  async function deleteLoop(videoId, loopId) {
    const entry = await readEntry(videoId);
    const loop = entry?.loops.find((l) => l.id === loopId);
    if (!loop) return;
    entry.loops = entry.loops.filter((l) => l.id !== loopId);
    await writeEntry(entry);
    const { title, author, duration } = entry;
    undo = { videoId, title, author, duration, loop };
    say(`Deleted "${loop.name}".`, { action: "Undo", onAction: restoreLoop });
  }

  async function restoreLoop() {
    if (!undo) return;
    const { loop, ...video } = undo;
    undo = null;
    const entry = (await readEntry(video.videoId)) ?? { ...video, loops: [] };
    entry.loops.push(loop);
    await writeEntry(entry);
    say("Restored.");
  }

  // Small marks for where a loop is from. Drawn here so the extension ships no image files for them.
  const SITE_ICON = {
    YouTube:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="1" y="5" width="22" height="14" rx="4.5" fill="#ff0033"/><path d="M10 8.8l5.4 3.2-5.4 3.2z" fill="#fff"/></svg>',
    SoundCloud:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#ff5500" d="M1 17v-3.5h1.4V17zm2.6 0v-5.5H5V17zm2.6 0V9.5h1.4V17zm2.6 0V8c.9-.6 2-.9 3.2-.9 2.9 0 5.300 2.100 5.700 4.900.3-.1.700-.200 1.100-.200 1.800 0 3.200 1.200 3.200 2.600S21.600 17 19.800 17z"/></svg>',
    Bandcamp:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#1da0c3" d="M7.6 6H23l-6.600 12H1z"/></svg>',
  };

  // One saved loop: play, name (edits in place, and wraps instead of being cut short),
  // where it is from, its times. Rename and delete take the place of the times on hover.
  function savedRow(entry, loop, onGo) {
    const go = el("button", { type: "button", className: "row-go is-saved", title: "Play this loop" });
    go.setAttribute("aria-label", `Play ${loop.name}`);
    go.addEventListener("click", onGo);

    const name = el("input", { type: "text", className: "row-name", value: loop.name, maxLength: 80, spellcheck: false });
    name.setAttribute("aria-label", "Loop name");
    name.addEventListener("change", () => {
      const next = name.value.replace(/\s+/g, " ").trim() || loop.name;
      name.value = next;
      renameLoop(entry.videoId, loop.id, next);
    });
    name.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        name.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        name.value = loop.name;
        name.blur();
      }
    });

    const site = { sc: "SoundCloud", bc: "Bandcamp" }[entry.videoId.split(":")[0]] ?? "YouTube";
    const icon = el("span", { className: "row-site", title: site, innerHTML: SITE_ICON[site] });
    icon.setAttribute("role", "img");
    icon.setAttribute("aria-label", site);

    const whole = (t) => fmt(Math.round(t));
    const range = el("span", { className: "row-range", textContent: `${whole(loop.start)} – ${whole(loop.end)}` });
    const rename = el("button", { type: "button", className: "row-edit", title: "Rename" });
    rename.setAttribute("aria-label", `Rename ${loop.name}`);
    rename.addEventListener("click", () => {
      name.focus();
      name.select();
    });
    const del = el("button", { type: "button", className: "row-del", textContent: "×", title: "Delete" });
    del.setAttribute("aria-label", `Delete ${loop.name}`);
    del.addEventListener("click", () => deleteLoop(entry.videoId, loop.id));
    const end = el("span", { className: "row-end" }, range, el("span", { className: "row-actions" }, rename, del));

    const li = el("li", { className: "row saved", title: [entry.title, entry.author, site].filter(Boolean).join(" · ") }, go, name, icon, end);
    Object.assign(li.dataset, { id: loop.id, video: entry.videoId, start: loop.start, end: loop.end });
    return li;
  }

  // Marks the saved loop that this tab is looping right now, if it is one of them.
  function markLive() {
    for (const row of document.querySelectorAll("#library-list .row.saved")) {
      const live =
        Boolean(S?.enabled) &&
        row.dataset.video === S.videoId &&
        same(Number(row.dataset.start), S.start) &&
        same(Number(row.dataset.end), S.end);
      row.classList.toggle("is-live", live);
      row.classList.toggle("is-paused", live && clock.paused);
      if (live) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
    }
  }

  function renderLibrary() {
    const total = library.reduce((n, entry) => n + entry.loops.length, 0);
    const query = $("search").value.trim().toLowerCase();
    const count = $("library-count");
    count.hidden = !total;
    count.textContent = total;
    $("search").hidden = total < 7;
    $("library-empty").hidden = total > 0;

    const rows = library.flatMap((entry) =>
      entry.loops
        .filter((loop) => !query || `${loop.name} ${entry.title} ${entry.author}`.toLowerCase().includes(query))
        .map((loop) =>
          savedRow(entry, loop, () => {
            chrome.runtime.sendMessage({ type: "open", videoId: entry.videoId, start: loop.start, end: loop.end });
            say(`Opening "${loop.name}"…`);
          })
        )
    );
    $("library-list").replaceChildren(
      rows.length
        ? el("ul", { className: "rows card" }, ...rows)
        : total
          ? el("p", { className: "status", textContent: "No saved loops match that search." })
          : ""
    );
    markLive();
  }

  // ---- Chrome around the two views ----------------------------------------

  $("theme").addEventListener("click", () => YTLooperTheme.toggle());

  function show(next) {
    // The Library opens at the height the other view had, so the popup does not jump.
    const now = $("view-now");
    if (next === "library" && !now.hidden && !$("deck").hidden) {
      $("view-library").style.height = `${now.getBoundingClientRect().height}px`;
      $("view-library").classList.add("is-sized");
    }
    view = next;
    for (const name of ["now", "library"]) {
      $(`view-${name}`).hidden = name !== view;
      $(`tab-${name}`).setAttribute("aria-selected", String(name === view));
    }
  }

  function say(text, { error = false, action, onAction } = {}) {
    const box = view === "now" ? $("status") : $("library-status");
    clearTimeout(statusTimer);
    box.classList.toggle("is-error", error);
    box.replaceChildren(text);
    if (action) {
      const button = el("button", { type: "button", textContent: action });
      button.addEventListener("click", onAction);
      box.append(" ", button);
    }
    if (text) statusTimer = setTimeout(() => box.replaceChildren(), action ? 7000 : 4000);
  }

  function bind() {
    $("tab-now").addEventListener("click", () => show("now"));
    $("tab-library").addEventListener("click", () => show("library"));
    $("toggle").addEventListener("click", () => send({ cmd: "toggle" }));
    $("clear").addEventListener("click", () => send({ cmd: "clear" }));
    $("save").addEventListener("click", saveLoop);
    $("play").addEventListener("click", () => send({ cmd: "playPause" }));
    $("search").addEventListener("input", renderLibrary);
    const savePrefs = () =>
      chrome.storage.local.set({ prefs: { fade: Number($("fade").value) } });
    $("fade").addEventListener("change", savePrefs);
    $("fade").addEventListener("input", () => {
      const fade = Number($("fade").value);
      $("fade-value").textContent = fade > 0 ? `${fade}s` : "none";
    });

    for (const edge of EDGES) {
      const input = $(edge);
      input.addEventListener("change", () => commit(edge, false));
      input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit(edge, true);
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          const size = e.shiftKey ? 10 : e.altKey ? 0.1 : 1;
          input.blur();
          nudge(edge, e.key === "ArrowUp" ? size : -size);
          input.focus();
        } else if (e.key === "Escape" && S) {
          e.preventDefault();
          input.value = fmt(S[edge]);
          input.blur();
        }
      });

      const point = document.querySelector(`.point[data-edge="${edge}"]`);
      for (const button of point.querySelectorAll(".nudge")) {
        button.addEventListener("click", () => nudge(edge, Number(button.dataset.step)));
      }
      const capture = point.querySelector(".capture");
      capture.addEventListener("click", () => send({ cmd: capture.dataset.cmd }));

      document.querySelector(`.tl-handle[data-edge="${edge}"]`).addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        nudge(edge, (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 10 : 1));
      });
    }

    const track = $("track");
    track.addEventListener("pointerdown", onPointerDown);
    track.addEventListener("pointermove", onPointerMove);
    track.addEventListener("pointerup", onPointerUp);
    track.addEventListener("pointercancel", onPointerUp);
  }

  init();
})();

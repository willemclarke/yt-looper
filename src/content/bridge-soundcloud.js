// Runs in SoundCloud's own JavaScript world, before SoundCloud's code.
//
// Two things on SoundCloud can only be done from in here:
//
// 1. Finding the player. SoundCloud plays through audio elements that it
//    creates and never puts on the page, so nothing can look them up. This
//    notes each one as it is made and tells the content script which one is
//    playing. A DOM node cannot be sent between the page and the content
//    script as data, but an event's relatedTarget can carry one.
//
// 2. Seamless looping. SoundCloud already sends each audio element through
//    its own audio graph, and an element can be routed only once. So the loop
//    worklet has to be placed inside SoundCloud's graph, straight after the
//    element. Audio nodes cannot cross to the content script at all, so the
//    seamless engine (seamless.js) runs here and takes its orders by event.
(() => {
  if (window.__ytLooperSoundCloud) return;
  window.__ytLooperSoundCloud = true;

  const MEDIA_EVENTS = ["seeking", "seeked", "play", "playing", "pause", "waiting", "ratechange", "volumechange", "emptied"];
  const seen = new WeakSet();
  const routed = new WeakMap(); // audio element -> SoundCloud's source node for it
  let playing = null;
  let seam = null;

  const announce = (el) => {
    playing = el;
    document.dispatchEvent(new MouseEvent("ytlooper:media", { relatedTarget: el }));
  };
  const watch = (el) => {
    if (seen.has(el)) return;
    seen.add(el);
    el.addEventListener("playing", () => announce(el));
    for (const type of MEDIA_EVENTS) {
      el.addEventListener(type, () => {
        if (seam && el === seam.media) seam.onMedia(type);
      });
    }
  };

  const createElement = Document.prototype.createElement;
  Document.prototype.createElement = function (tag, ...rest) {
    const el = createElement.call(this, tag, ...rest);
    if (typeof tag === "string" && /^(audio|video)$/i.test(tag)) watch(el);
    return el;
  };

  // Catches elements made before this script was put into an already-open tab.
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    watch(this);
    return play.apply(this, args);
  };

  // Remember where SoundCloud connects each element, so the worklet can be put in between.
  const createSource = AudioContext.prototype.createMediaElementSource;
  AudioContext.prototype.createMediaElementSource = function (el) {
    const source = createSource.call(this, el);
    const entry = { ctx: this, source, node: null, outputs: [], connect: source.connect.bind(source) };
    routed.set(el, entry);
    source.connect = (destination, ...rest) => {
      entry.outputs.push([destination, rest]);
      if (entry.node) return entry.node.connect(destination, ...rest);
      return entry.connect(destination, ...rest);
    };
    return source;
  };

  // element -> worklet -> everything SoundCloud had connected to the element.
  // SoundCloud's own volume control comes after this point, so it keeps working.
  async function route(el, loadWorklet, newNode) {
    const entry = routed.get(el);
    if (!entry) return null; // not routed by SoundCloud: seamless.js routes it itself
    await loadWorklet(entry.ctx);
    if (!entry.node) {
      const node = newNode(entry.ctx);
      AudioNode.prototype.disconnect.call(entry.source);
      entry.connect(node);
      for (const [destination, rest] of entry.outputs) node.connect(destination, ...rest);
      entry.node = node;
    }
    return { ctx: entry.ctx, node: entry.node, gain: null };
  }

  const tell = (msg) => document.dispatchEvent(new CustomEvent("ytlooper:seam-out", { detail: JSON.stringify(msg) }));

  // Orders from the content script.
  document.addEventListener("ytlooper:seam-in", (e) => {
    const msg = JSON.parse(e.detail);
    if (!seam) {
      if (!msg.workletUrl || !window.YTLooper?.createSeamless) return;
      seam = window.YTLooper.createSeamless({
        workletUrl: msg.workletUrl,
        route,
        onChange: () => tell({ type: "state", state: seam.state, problem: seam.problem }),
        onWrap: (pos) => tell({ type: "wrap", pos }),
      });
    }
    if (msg.cmd === "disarm") seam.disarm();
    else if (!playing) return;
    else if (msg.cmd === "prepare") seam.prepare(playing);
    else if (msg.cmd === "arm") seam.arm(playing, msg.start, msg.end, msg.fade);
  });

  // The content script starts later than this one and asks what is playing.
  document.addEventListener("ytlooper:whois", () => {
    if (playing) announce(playing);
  });
})();

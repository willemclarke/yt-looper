// Seamless looping: routes the player's sound through the loop worklet
// (loop-worklet.js) and tells it when to record and when to let go.
//
// The plain loop engine in content.js keeps working exactly as before. This
// only replaces what is heard: once a pass of the loop has been recorded, the
// recording plays gaplessly, crossfading from the loop's end into its start,
// and the player is seeked along for the picture.
//
// This file runs in the content script's world on YouTube and Bandcamp, and in
// the page's own world on SoundCloud (see bridge-soundcloud.js for why).
(() => {
  const HEADROOM_SECONDS = 1.5; // recording starts a little before the loop start is located
  const SHORT_FADE = 0.05; // below this the fade only hides the join; above it, it is heard as a fade
  const ABORT_WHILE_RECORDING = ["pause", "waiting", "seeking", "volumechange", "emptied"];

  // `route`, when given, lets a site place the worklet in an audio graph the
  // site has already built: route(media, loadWorklet) -> { ctx, node } or null.
  function createSeamless({ workletUrl, onWrap, onChange, route }) {
    // An element can be routed only once for the life of the page, but this
    // script can be put into the page again (when the extension is reloaded).
    // So the routes are kept on the global object, where the next copy finds them.
    const shared = (globalThis.__ytLooperAudio ??= { graphs: new WeakMap(), modules: new WeakMap(), ctx: null });
    const graphs = shared.graphs; // media element -> { ctx, node, gain }
    const modules = shared.modules; // audio context -> promise of the worklet module
    const building = new WeakSet();
    const refused = new WeakSet();
    let graph = null;
    let sampler = 0;
    let samples = [];
    let offset = null; // player time minus audio-context time, while a pass records
    let strikes = 0;
    let startLevel = 1;
    let wrapSeek = false;

    // `problem` says why seamless looping cannot be used on this page, when it cannot.
    const self = { state: "off", problem: "", media: null, start: 0, end: 0, fade: 0, prepare, arm, disarm, onMedia };

    const level = (media) => (media.muted ? 0 : media.volume);
    const setState = (state) => {
      if (self.state === state) return;
      self.state = state;
      onChange();
    };
    const setProblem = (problem) => {
      if (self.problem === problem) return;
      self.problem = problem;
      onChange();
    };
    const loadWorklet = (ctx) => {
      if (!modules.has(ctx)) modules.set(ctx, ctx.audioWorklet.addModule(workletUrl));
      return modules.get(ctx);
    };
    const newNode = (ctx) =>
      new AudioWorkletNode(ctx, "ytlooper-loop", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });

    // Routes the element through an audio context of our own. Routing an
    // element is permanent for the page, so every check comes first.
    async function ownRoute(media) {
      const src = media.currentSrc || media.src || "";
      // Audio from another origin goes silent when routed, unless it was loaded
      // with CORS (see bridge-bandcamp.js). Leave such players alone.
      if (!src.startsWith("blob:") && new URL(src, location.href).origin !== location.origin) {
        if (media.crossOrigin == null) {
          setProblem("cross-origin audio");
          return null;
        }
        if (media.readyState === 0) return null; // CORS not proven to work yet: try again later
      }
      const ownCtx = (shared.ctx ??= new AudioContext());
      if (ownCtx.state !== "running") {
        await Promise.race([ownCtx.resume(), new Promise((r) => setTimeout(r, 400))]);
      }
      if (ownCtx.state !== "running") {
        setProblem("audio is blocked until the page is clicked");
        return null; // try again later
      }
      await loadWorklet(ownCtx);
      const node = newNode(ownCtx);
      // The element's volume is applied before the worklet, so the recording is
      // made at one volume. This gain follows the volume control from there.
      const gain = ownCtx.createGain();
      node.connect(gain).connect(ownCtx.destination);
      ownCtx.createMediaElementSource(media).connect(node);
      return { ctx: ownCtx, node, gain };
    }

    // Builds the audio route for a media element, ahead of the first pass.
    async function prepare(media) {
      if (graphs.has(media) || building.has(media) || refused.has(media)) return;
      building.add(media);
      try {
        const made = (await route?.(media, loadWorklet, newNode)) ?? (await ownRoute(media));
        if (!made) return;
        graphs.set(media, made);
        setProblem("");
      } catch (error) {
        // Another extension already routed this element, or the worklet was blocked.
        refused.add(media);
        setProblem(String(error?.message ?? error));
      } finally {
        building.delete(media);
      }
    }

    // Call when the player has just been seeked to the loop start and is playing.
    // `fade` is the length of the crossfade from the loop's end into its start.
    function arm(media, start, end, fade) {
      const ready = graphs.get(media);
      if (!ready) return void prepare(media);
      if (self.state !== "off" || ready.ctx.state !== "running") return;
      if (media.playbackRate !== 1 || level(media) < 0.02) return;

      const rate = ready.ctx.sampleRate;
      const n = Math.round((end - start) * rate);
      const x = Math.max(1, Math.round(fade * rate));
      Object.assign(self, { media, start, end, fade });
      graph = ready;
      graph.node.port.onmessage = (e) => onNode(media, e.data); // this copy of the script now listens
      startLevel = level(media);
      offset = null;
      samples = [];
      strikes = 0;
      wrapSeek = false;
      if (graph.gain) {
        graph.gain.gain.cancelScheduledValues(graph.ctx.currentTime);
        graph.gain.gain.value = 1;
      }
      graph.node.port.postMessage({
        cmd: "arm",
        n,
        x,
        power: fade > SHORT_FADE,
        capacity: n + x + Math.round(HEADROOM_SECONDS * rate),
      });
      clearInterval(sampler);
      sampler = setInterval(sample, 40);
      setState("recording");
    }

    // While a pass records, the player's clock and the audio clock must move
    // together. Their difference locates the loop start in the recording, and
    // a change in it means the player stalled and the pass is spoiled.
    function sample() {
      const media = self.media;
      if (self.state !== "recording" || !media) return clearInterval(sampler);
      const now = media.currentTime - graph.ctx.currentTime;
      if (offset == null) {
        samples.push(now);
        if (samples.length < 6) return;
        const sorted = [...samples].sort((a, b) => a - b);
        if (sorted[sorted.length - 1] - sorted[0] > 0.04) return void samples.shift();
        offset = sorted[sorted.length >> 1];
        graph.node.port.postMessage({ cmd: "mark", frame: Math.round((self.start - offset) * graph.ctx.sampleRate) });
      } else if (Math.abs(now - offset) > 0.06) {
        if (++strikes >= 2) disarm();
      } else {
        strikes = 0;
      }
    }

    function onNode(media, msg) {
      if (media !== self.media || self.state === "off") return;
      if (msg.type === "looping") {
        clearInterval(sampler);
        setState("looping");
      } else if (msg.type === "wrap") {
        // The recording is `pos` frames into the loop. The player should be there too.
        wrapSeek = true;
        onWrap(msg.pos / graph.ctx.sampleRate);
      } else if (msg.type === "fail") {
        disarm();
      }
    }

    function disarm() {
      if (self.state === "off") return;
      clearInterval(sampler);
      graph.node.port.postMessage({ cmd: "disarm" });
      graph.gain?.gain.setTargetAtTime(1, graph.ctx.currentTime, 0.01);
      self.media = null;
      graph = null;
      setState("off");
    }

    // Media events of the element being looped.
    function onMedia(type) {
      const media = self.media;
      if (self.state === "off" || !media) return;
      if (type === "ratechange" && media.playbackRate !== 1) return disarm();
      if (self.state === "recording") {
        if (ABORT_WHILE_RECORDING.includes(type)) disarm();
        return;
      }
      const post = (msg) => graph.node.port.postMessage(msg);
      if (type === "pause") post({ cmd: "pause", paused: true });
      else if (type === "play" || type === "playing") post({ cmd: "pause", paused: media.paused });
      else if (type === "emptied") disarm();
      else if (type === "volumechange") {
        graph.gain?.gain.setTargetAtTime(level(media) / startLevel, graph.ctx.currentTime, 0.015);
      } else if (type === "seeked") {
        if (wrapSeek) return void (wrapSeek = false);
        const at = media.currentTime - self.start;
        if (at >= 0 && at < self.end - self.start) post({ cmd: "pos", pos: Math.round(at * graph.ctx.sampleRate) });
      }
    }

    return self;
  }

  globalThis.YTLooper = Object.assign(globalThis.YTLooper ?? {}, { createSeamless });
})();

// Runs in Bandcamp's own JavaScript world, before Bandcamp's code.
//
// Bandcamp streams from another domain (bcbits.com), and Chrome silences audio
// from another domain when it is routed through an audio graph, which seamless
// looping has to do. It is allowed when the audio is requested with CORS. That
// takes two halves: the header rule in src/rules/bandcamp.json lets the
// streams be read, and this asks for them that way. It has to be asked before
// the element loads anything, so it is done as each element is made.
(() => {
  if (window.__ytLooperBandcamp) return;
  window.__ytLooperBandcamp = true;

  const createElement = Document.prototype.createElement;
  Document.prototype.createElement = function (tag, ...rest) {
    const el = createElement.call(this, tag, ...rest);
    if (typeof tag === "string" && /^audio$/i.test(tag)) request(el);
    return el;
  };

  // If the streams cannot be read after all, playing matters more than looping
  // seamlessly. The first error may only be an expired link, which Bandcamp
  // renews by itself. On a second one, go back to an ordinary request, and
  // Bandcamp's next retry plays. Once anything has loaded this never happens:
  // the element may be routed by then, and would go silent.
  function request(el) {
    el.crossOrigin = "anonymous";
    let errors = 0;
    const settled = new AbortController();
    const { signal } = settled;
    el.addEventListener("loadedmetadata", () => settled.abort(), { signal });
    el.addEventListener(
      "error",
      () => {
        if (++errors < 2) return;
        el.removeAttribute("crossorigin");
        settled.abort();
      },
      { signal }
    );
  }
})();

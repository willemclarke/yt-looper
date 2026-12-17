// Finds a tracklist in a video description: the lines of timestamps that
// uploaders of long mixes write ("12:30 Artist - Song"). Each track becomes a
// one-click loop.
(() => {
  const TS = String.raw`(?:(\d{1,2}):)?(\d{1,2}):(\d{2})`;
  const OPEN = String.raw`[\[(]?`;
  const CLOSE = String.raw`[\])]?`;
  const NUMBERING = String.raw`(?:\d{1,3}[.)]\s+|[-•*▶►]\s*)?`;

  // "12:30 Title", "[12:30] Title", "3. 12:30 - Title", "12:30 - 15:10 Title"
  const LEADING = new RegExp(
    String.raw`^\s*${NUMBERING}${OPEN}${TS}${CLOSE}(?:\s*[-–—~]\s*${OPEN}(?:\d{1,2}:)?\d{1,2}:\d{2}${CLOSE})?\s*(.*)$`
  );
  // "Title 12:30", "Title - (12:30)"
  const TRAILING = new RegExp(String.raw`^\s*${NUMBERING}(.*?)\s*${OPEN}${TS}${CLOSE}\s*$`);

  const toSeconds = (h, m, s) => Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s);
  const cleanTitle = (t) => t.replace(/^[\s\-–—:|·.~]+|[\s\-–—:|·~]+$/g, "");

  function parseLine(line) {
    let m = LEADING.exec(line);
    if (m) {
      const title = cleanTitle(m[4]);
      if (title && Number(m[3]) < 60) return { start: toSeconds(m[1], m[2], m[3]), title };
    }
    m = TRAILING.exec(line);
    if (m) {
      const title = cleanTitle(m[1]);
      if (title && Number(m[4]) < 60) return { start: toSeconds(m[2], m[3], m[4]), title };
    }
    return null;
  }

  // Returns [{ title, start, end }]. `end` is the next track's start; the last
  // track ends with the video (null when the duration is not known).
  function parseTracks(description, duration) {
    const hasDuration = Number.isFinite(duration) && duration > 0;
    const found = String(description ?? "")
      .split(/\r?\n/)
      .map(parseLine)
      .filter((t) => t && (!hasDuration || t.start < duration));

    // A description can mention a stray timestamp ("drop at 41:10"). The
    // tracklist is the longest run of timestamps that keep going up.
    let best = [];
    let run = [];
    for (const t of found) {
      if (run.length && t.start <= run[run.length - 1].start) run = [];
      run.push(t);
      if (run.length > best.length) best = run;
    }
    if (best.length < 2) return [];

    return best.map((t, i) => ({
      title: t.title,
      start: t.start,
      end: best[i + 1]?.start ?? (hasDuration ? duration : null),
    }));
  }

  globalThis.YTLooper = Object.assign(globalThis.YTLooper ?? {}, { parseTracks });
})();

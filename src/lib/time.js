// Time parsing and formatting, shared by the popup, the content script and the tests.
(() => {
  const MIN_LOOP = 0.5; // seconds; anything shorter is a stutter, not a loop

  const round = (n) => Math.round(n * 100) / 100;
  const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

  // Accepts "90", "1:30", "1:05:00", "1:30.5", "1m30s", "1h5m". Returns seconds, or null.
  function parseTime(input) {
    const s = String(input ?? "").trim().toLowerCase().replace(/\s+/g, "");
    if (!s) return null;

    if (/^\d+(\.\d+)?$/.test(s)) return round(Number(s));

    if (s.includes(":")) {
      const parts = s.split(":");
      if (parts.length > 3) return null;
      const last = parts.length - 1;
      const ok = parts.every((p, i) =>
        i === last ? /^\d{1,2}(\.\d+)?$/.test(p) : /^\d+$/.test(p)
      );
      if (!ok) return null;
      const n = parts.map(Number);
      const sec = n.pop();
      const min = n.pop() ?? 0;
      const hr = n.pop() ?? 0;
      if (sec >= 60 || (parts.length === 3 && min >= 60)) return null;
      return round(hr * 3600 + min * 60 + sec);
    }

    const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(s);
    if (!m || (m[1] == null && m[2] == null && m[3] == null)) return null;
    return round(Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0));
  }

  // 75 -> "1:15", 3900 -> "1:05:00", 75.5 -> "1:15.5". Tenths show only when they are not zero.
  function formatTime(seconds) {
    if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "";
    const tenthsTotal = Math.round(seconds * 10);
    const whole = Math.floor(tenthsTotal / 10);
    const tenths = tenthsTotal % 10;
    const h = Math.floor(whole / 3600);
    const m = Math.floor((whole % 3600) / 60);
    const s = String(whole % 60).padStart(2, "0");
    const base = h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
    return tenths ? `${base}.${tenths}` : base;
  }

  // A loop may have one open side: no start means the beginning of the video,
  // no end means the end of the video. Returns the real region, or null when
  // there is nothing valid to loop yet.
  function resolveLoop({ start, end }, duration) {
    if (start == null && end == null) return null;
    const hasDuration = Number.isFinite(duration) && duration > 0;
    if (end == null && !hasDuration) return null;
    const s = start ?? 0;
    const e = hasDuration ? Math.min(end ?? duration, duration) : end;
    return e - s >= MIN_LOOP ? { start: s, end: e } : null;
  }

  globalThis.YTLooper = Object.assign(globalThis.YTLooper ?? {}, {
    MIN_LOOP,
    round,
    clamp,
    parseTime,
    formatTime,
    resolveLoop,
  });
})();

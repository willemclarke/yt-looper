// Runs in the page's own JavaScript world, where YouTube's player object is
// reachable. The content script cannot see that object, so it asks here for
// the title, duration and description of the video that is playing.
(() => {
  if (window.__ytLooperBridge) return;
  window.__ytLooperBridge = true;

  document.addEventListener("ytlooper:req", (e) => {
    const out = { id: e.detail };
    try {
      const player = document.getElementById("movie_player");
      const data = player?.getVideoData?.() ?? {};
      const details = player?.getPlayerResponse?.()?.videoDetails ?? {};
      out.videoId = data.video_id ?? details.videoId ?? null;
      out.title = data.title ?? details.title ?? "";
      out.author = data.author ?? details.author ?? "";
      out.duration = Number(details.lengthSeconds) || Number(player?.getDuration?.()) || 0;
      out.isLive = Boolean(data.isLive ?? details.isLive);
      out.description = details.shortDescription ?? "";
    } catch {
      // The player API changed or is not ready. The content script falls back to the page title.
    }
    document.dispatchEvent(new CustomEvent("ytlooper:res", { detail: JSON.stringify(out) }));
  });
})();

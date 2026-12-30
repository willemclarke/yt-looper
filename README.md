# YouTube Looper

Loop any part of a YouTube video, a SoundCloud track or a Bandcamp track, with no gap at the join.

I'm the type where I listen to a big youtube mix just to find one little song I want to repeatedly loop. This Chrome extension is for that.

<p>
  <img src="docs/popup-light.png" width="330" alt="The Looper popup, light" />
  <img src="docs/popup-dark.png" width="330" alt="The Looper popup, dark" />
</p>

## What it does

- **Seamless loops.** After one pass, the loop plays from a recording of itself, so there is no gap or click where it joins. The end crossfades into the start; the Crossfade slider sets how long that takes (0 to 5 seconds). It is always on. It works for loops from 1 second to 5 minutes, at normal playback speed.
- **YouTube, SoundCloud and Bandcamp.** On SoundCloud and Bandcamp, press play on a track and open Looper. On Bandcamp it works on track and album pages at `bandcamp.com` addresses, not on artists' own domains or in embedded players.
- **Mark a loop while you listen.** Press "Set to now" for the start (A) and the end (B). Setting the end starts the loop.
- **Or type the times.** `1:30`, `1:05:00`, `90` and `1m30s` all work. Press Enter to start.
- **Fine-tune it.** Drag the A and B handles, press − / +, or use the arrow keys in a time field (Shift for 10 seconds, Alt for a tenth). After each change the video plays the part you changed.
- **One-click tracks.** On YouTube, when the description has a tracklist with timestamps, every track is listed. Click one to loop it.
- **Save loops.** Name the ones you like. The Library tab lists them for every video and opens any of them, already looping.
- **See it on the page.** The loop is drawn on the site's own progress bar, and the toolbar icon shows a badge while a loop is on.
- **It remembers.** The loop survives a reload. A different video starts clean, and coming back to a video brings its A and B points back.

The loop is released when you press "Stop loop" or close the tab.

## Install

1. Clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Press **Load unpacked** and choose this folder.

The extension has no build step and no runtime dependencies. It asks for access to `youtube.com`, `music.youtube.com`, `soundcloud.com`, `bandcamp.com` and `bcbits.com` (where Bandcamp keeps its audio) only, and keeps everything in the browser's local storage.

## Develop

```
npm install
npm test            # unit tests: time parsing, tracklist parsing
npm run test:e2e    # loads the extension into Chromium and drives it end to end,
                    # then measures the sound of a seamless loop sample by sample,
                    # then checks Bandcamp against a local stand-in (needs openssl)
npm run icons       # renders src/icons/icon.svg to the PNG sizes
```

The first `test:e2e` run needs `npx playwright install chromium`.

```
src/
  background/background.js   badge, opening saved loops
  content/content.js         the loop itself, the progress-bar marker, one adapter per site
  content/seamless.js        seamless looping: decides when to record a pass and when to let go
  content/loop-worklet.js    the audio-thread part: records the pass, replays it, crossfades the join
  content/bridge.js          reads title and description from YouTube's player
  content/bridge-soundcloud.js  finds SoundCloud's hidden audio element and hosts seamless looping there
  content/bridge-bandcamp.js  asks for Bandcamp's audio in the way seamless looping needs
  rules/bandcamp.json        lets Bandcamp's audio be read that way
  lib/time.js                parse and format times
  lib/tracks.js              find a tracklist in a description
  popup/                     the popup
```

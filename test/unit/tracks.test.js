import test from "node:test";
import assert from "node:assert/strict";
import "../../src/lib/tracks.js";

const { parseTracks } = globalThis.YTLooper;

test("reads a plain tracklist", () => {
  const tracks = parseTracks("Great mix!\n\n0:00 Intro\n3:45 Artist - Song\n1:02:10 Closer\n\nSubscribe", 4000);
  assert.deepEqual(tracks, [
    { title: "Intro", start: 0, end: 225 },
    { title: "Artist - Song", start: 225, end: 3730 },
    { title: "Closer", start: 3730, end: 4000 },
  ]);
});

test("reads numbered, bracketed, ranged and trailing timestamps", () => {
  const cases = {
    "01. 0:00 One\n02. 4:00 Two": ["One", "Two"],
    "[0:00] One\n[4:00] Two": ["One", "Two"],
    "(0:00) - One\n(4:00) - Two": ["One", "Two"],
    "0:00 - 4:00 One\n4:00 - 8:00 Two": ["One", "Two"],
    "One 0:00\nTwo - 4:00": ["One", "Two"],
    "- 0:00 | One\n- 4:00 | Two": ["One", "Two"],
    "1. One (0:00)\n2. Two (4:00)": ["One", "Two"],
  };
  for (const [description, titles] of Object.entries(cases)) {
    const tracks = parseTracks(description, 600);
    assert.deepEqual(tracks.map((t) => t.title), titles, description);
    assert.deepEqual(tracks.map((t) => t.start), [0, 240], description);
  }
});

test("an hour mark is not mistaken for list numbering", () => {
  const tracks = parseTracks("59:00 Late\n1:05:00 Later", 5000);
  assert.deepEqual(tracks.map((t) => t.start), [3540, 3900]);
});

test("keeps the tracklist and drops a stray timestamp", () => {
  const tracks = parseTracks("The drop at 41:10 is wild\n0:00 A\n5:00 B\n9:00 C", 900);
  assert.deepEqual(tracks.map((t) => t.title), ["A", "B", "C"]);
});

test("returns nothing when there is no tracklist", () => {
  assert.deepEqual(parseTracks("Just a description.\nFilmed at 10:30 in the morning", 600), []);
  assert.deepEqual(parseTracks("", 600), []);
  assert.deepEqual(parseTracks(undefined, 600), []);
});

test("ignores timestamps past the end and leaves the last end open without a duration", () => {
  assert.deepEqual(parseTracks("0:00 A\n5:00 B\n50:00 C", 600).map((t) => t.title), ["A", "B"]);
  assert.equal(parseTracks("0:00 A\n5:00 B", 0)[1].end, null);
});

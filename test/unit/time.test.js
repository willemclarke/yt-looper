import test from "node:test";
import assert from "node:assert/strict";
import "../../src/lib/time.js";

const { parseTime, formatTime, resolveLoop } = globalThis.YTLooper;

test("parseTime reads the formats people type", () => {
  assert.equal(parseTime("5:00"), 300);
  assert.equal(parseTime("1:05:00"), 3900);
  assert.equal(parseTime("90"), 90);
  assert.equal(parseTime("1:30.5"), 90.5);
  assert.equal(parseTime("1m30s"), 90);
  assert.equal(parseTime("1h5m"), 3900);
  assert.equal(parseTime(" 2 : 03 "), 123);
  assert.equal(parseTime("100:00"), 6000);
  assert.equal(parseTime("0"), 0);
});

test("parseTime rejects what is not a time", () => {
  for (const bad of ["", "abc", "1:75", "1:61:00", "-5", "1:2:3:4", "1:", ":30", "5x", null, undefined]) {
    assert.equal(parseTime(bad), null, String(bad));
  }
});

test("formatTime writes times the way YouTube does", () => {
  assert.equal(formatTime(0), "0:00");
  assert.equal(formatTime(75), "1:15");
  assert.equal(formatTime(3900), "1:05:00");
  assert.equal(formatTime(75.5), "1:15.5");
  assert.equal(formatTime(59.97), "1:00");
  assert.equal(formatTime(null), "");
});

test("formatTime and parseTime agree with each other", () => {
  for (const t of [0, 7, 61, 599.5, 3600, 86399.9]) {
    assert.equal(parseTime(formatTime(t)), t);
  }
});

test("resolveLoop fills the open side and refuses bad regions", () => {
  assert.deepEqual(resolveLoop({ start: 10, end: 20 }, 100), { start: 10, end: 20 });
  assert.deepEqual(resolveLoop({ start: 10, end: null }, 100), { start: 10, end: 100 });
  assert.deepEqual(resolveLoop({ start: null, end: 20 }, 100), { start: 0, end: 20 });
  assert.deepEqual(resolveLoop({ start: 10, end: 500 }, 100), { start: 10, end: 100 });
  assert.equal(resolveLoop({ start: null, end: null }, 100), null);
  assert.equal(resolveLoop({ start: 20, end: 10 }, 100), null);
  assert.equal(resolveLoop({ start: 10, end: 10.2 }, 100), null);
  assert.equal(resolveLoop({ start: 10, end: null }, 0), null);
  assert.deepEqual(resolveLoop({ start: 10, end: 20 }, 0), { start: 10, end: 20 });
});

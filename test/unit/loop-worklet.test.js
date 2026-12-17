import test from "node:test";
import assert from "node:assert/strict";

// The worklet runs on the audio thread. Stand in for that environment.
let Processor;
const messages = [];
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = { postMessage: (m) => messages.push(m.type), onmessage: null };
  }
};
globalThis.registerProcessor = (_name, cls) => (Processor = cls);
await import("../../src/content/loop-worklet.js");

const BLOCK = 128;

// Feeds the node a signal whose value at every frame is the frame number, so
// each output sample says exactly which moment of the input it came from.
function run(node, fromFrame, blocks, onBlock) {
  const out = [];
  for (let b = 0; b < blocks; b++) {
    const start = fromFrame + b * BLOCK;
    globalThis.currentFrame = start;
    onBlock?.(start);
    const input = Float32Array.from({ length: BLOCK }, (_, i) => start + i);
    const outputs = [[new Float32Array(BLOCK), new Float32Array(BLOCK)]];
    node.process([[input, input]], outputs);
    out.push(...outputs[0][0]);
  }
  return out;
}

test("passes sound straight through until armed", () => {
  const node = new Processor();
  assert.deepEqual(run(node, 0, 2), Array.from({ length: 256 }, (_, i) => i));
});

test("records one pass, then repeats it with no gap and no jump", () => {
  messages.length = 0;
  const node = new Processor();
  const n = 1000; // loop length
  const x = 48; // crossfade length
  const first = 300; // frame at which the loop starts
  node.port.onmessage({ data: { cmd: "arm", n, x, capacity: n + x + 2000 } });
  const out = run(node, 0, 40, (frame) => {
    if (frame === 512) node.port.onmessage({ data: { cmd: "mark", frame: first } });
  });

  // The whole first pass is the live sound, untouched.
  for (let f = 0; f < first + n; f++) assert.equal(out[f], f, `frame ${f} passes through`);

  // After that, every sample comes from the recorded pass, round and round.
  for (let f = first + n; f < out.length; f++) {
    const p = (f - first - n) % n;
    if (p >= x) assert.equal(out[f], first + p, `frame ${f} replays loop position ${p}`);
  }

  // The join: it starts on the sample that would have played anyway (no click),
  // then moves smoothly from the audio after the loop end to the loop start.
  assert.equal(out[first + n], first + n);
  for (let p = 1; p < x; p++) {
    const sample = out[first + n + p];
    assert.ok(sample > first && sample < first + n + p + 1, `crossfade sample ${p} is between tail and head`);
    assert.ok(sample < out[first + n + p - 1], `crossfade moves steadily from tail to head at ${p}`);
  }
  // The second join is the same as the first: the loop is periodic.
  for (let p = 0; p < x; p++) {
    assert.ok(Math.abs(out[first + 2 * n + p] - out[first + n + p]) < 1e-3, `join repeats at position ${p}`);
  }

  assert.equal(messages[0], "looping");
  assert.ok(messages.filter((m) => m === "wrap").length >= 3, "reports each time it wraps");
});

test("pausing holds the place and resuming continues from it", () => {
  const node = new Processor();
  const n = 1000;
  node.port.onmessage({ data: { cmd: "arm", n, x: 48, capacity: n + 48 + 2000 } });
  node.port.onmessage({ data: { cmd: "mark", frame: 0 } });
  run(node, 0, 12); // into loop mode
  node.port.onmessage({ data: { cmd: "pause", paused: true } });
  const paused = run(node, 12 * BLOCK, 6);
  assert.ok(paused.slice(-BLOCK).every((s) => s === 0), "silent while paused");
  const held = node.pos;
  run(node, 18 * BLOCK, 2);
  assert.equal(node.pos, held, "position does not move while paused");
  node.port.onmessage({ data: { cmd: "pause", paused: false } });
  const resumed = run(node, 20 * BLOCK, 4);
  assert.ok(resumed.at(-1) !== 0, "sound returns");
});

test("gives up cleanly when the loop start is never located", () => {
  messages.length = 0;
  const node = new Processor();
  node.port.onmessage({ data: { cmd: "arm", n: 100, x: 10, capacity: 300 } });
  const out = run(node, 0, 4);
  assert.deepEqual(out, Array.from({ length: 512 }, (_, i) => i), "sound keeps passing through");
  assert.deepEqual(messages, ["fail"]);
  assert.equal(node.mode, "pass");
});

test("disarm returns to the live sound", () => {
  const node = new Processor();
  node.port.onmessage({ data: { cmd: "arm", n: 200, x: 10, capacity: 2000 } });
  node.port.onmessage({ data: { cmd: "mark", frame: 0 } });
  run(node, 0, 4);
  assert.equal(node.mode, "loop");
  node.port.onmessage({ data: { cmd: "disarm" } });
  assert.deepEqual(run(node, 512, 1), Array.from({ length: BLOCK }, (_, i) => 512 + i));
});

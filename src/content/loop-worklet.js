// Runs on the audio thread. The player's sound passes through this node.
//
// Seeking a media element always leaves a short silence, so a loop made of
// seeks can never be gapless. Instead, this node records one pass of the loop
// as it plays, and from the end of that pass it plays the recording round and
// round, sample-exact, and ignores the player. The join is a crossfade: the
// audio that followed the loop's end fades out under the loop's start.
//
// Modes: "pass" (sound goes straight through), "rec" (straight through, and
// recorded), "loop" (the recording plays; the input is ignored).
class LoopProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.mode = "pass";
    this.rec = null;
    this.level = 1; // output gain, ramped so pausing never clicks
    this.target = 1;
    this.port.onmessage = (e) => this.command(e.data);
  }

  command(msg) {
    switch (msg.cmd) {
      case "arm": // start recording now; where the loop begins is not known yet
        this.rec = [new Float32Array(msg.capacity), new Float32Array(msg.capacity)];
        this.capacity = msg.capacity;
        this.n = msg.n; // loop length in frames
        this.x = msg.x; // crossfade length in frames
        this.power = Boolean(msg.power); // equal-power curve, for a fade long enough to hear
        this.origin = -1; // context frame of rec[0]
        this.base = -1; // index in rec of the loop's first frame
        this.pos = 0;
        this.tailing = false;
        this.level = this.target = 1;
        this.mode = "rec";
        break;
      case "mark": // the context frame at which the player was at the loop start
        if (this.mode === "rec" && this.base < 0) this.markFrame = msg.frame;
        break;
      case "disarm":
        this.mode = "pass";
        this.rec = null;
        this.level = this.target = 1;
        break;
      case "pause":
        this.target = msg.paused ? 0 : 1;
        break;
      case "pos": // the listener seeked inside the loop
        if (this.mode === "loop") {
          this.pos = Math.min(Math.max(0, msg.pos), this.n - 1);
          this.tailing = false;
          this.level = 0; // fade back in from the new place
        }
        break;
    }
  }

  fail() {
    this.mode = "pass";
    this.rec = null;
    this.port.postMessage({ type: "fail" });
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const outL = outputs[0][0];
    const outR = outputs[0][1] ?? outL;
    const inL = input[0];
    const inR = input[1] ?? inL;
    const frames = outL.length;
    let wrapped = false;

    for (let i = 0; i < frames; i++) {
      const a = inL ? inL[i] : 0;
      const b = inR ? inR[i] : 0;

      if (this.mode === "pass") {
        outL[i] = a;
        outR[i] = b;
        continue;
      }

      const frame = currentFrame + i;
      const [recL, recR] = this.rec;

      if (this.mode === "rec") {
        if (this.origin < 0) this.origin = frame;
        const index = frame - this.origin;
        if (index >= this.capacity) {
          this.fail();
          outL[i] = a;
          outR[i] = b;
          continue;
        }
        if (this.base < 0 && this.markFrame != null) {
          this.base = Math.max(this.markFrame - this.origin, 0);
          this.markFrame = null;
          // The loop and its crossfade tail must fit, and its end must still be ahead.
          if (this.base + this.n + this.x > this.capacity || index >= this.base + this.n) {
            this.fail();
            outL[i] = a;
            outR[i] = b;
            continue;
          }
        }
        if (this.base < 0 || index < this.base + this.n) {
          recL[index] = a;
          recR[index] = b;
          outL[i] = a;
          outR[i] = b;
          continue;
        }
        // The pass is complete: this frame is the first one played from the recording.
        this.mode = "loop";
        this.pos = 0;
        this.tailing = true;
        this.port.postMessage({ type: "looping" });
      }

      const p = this.pos;
      const k = this.base + p;
      if (this.tailing) {
        // The player is still running past the loop end. Keep that audio: it is what the
        // crossfade fades out of, on this join and on every later one.
        recL[k + this.n] = a;
        recR[k + this.n] = b;
        if (p + 1 >= this.x) {
          this.tailing = false;
          wrapped = true;
        }
      }
      let l = recL[k];
      let r = recR[k];
      if (p < this.x) {
        // A short fade only hides the join. There the tail and the head are nearly the
        // same sound, so their gains add to one. A long fade mixes two different
        // passages, which keeps a steady loudness only on the equal-power curve.
        const w = p / this.x;
        const head = this.power ? Math.sin((w * Math.PI) / 2) : w;
        const tail = this.power ? Math.cos((w * Math.PI) / 2) : 1 - w;
        l = l * head + recL[k + this.n] * tail;
        r = r * head + recR[k + this.n] * tail;
      }

      if (this.level !== this.target) {
        const step = 1 / 256;
        this.level += Math.min(Math.max(this.target - this.level, -step), step);
      }
      outL[i] = l * this.level;
      outR[i] = r * this.level;
      if (this.level === 0 && this.target === 0) continue; // paused: hold the position
      if (++this.pos >= this.n) {
        this.pos = 0;
        wrapped = true;
      }
    }

    if (wrapped) this.port.postMessage({ type: "wrap", pos: this.pos });
    return true;
  }
}

registerProcessor("ytlooper-loop", LoopProcessor);

/*
 * Videcutto — a black H.264 picture without an encoder (no dependencies).
 *
 * BlackVideo.make(seconds) returns the frames of a black 1280×720 video, written
 * directly as H.264 bits (Constrained Baseline): a full picture every 5 seconds
 * (one block of plain pixels, all others copy it) and, in between, frames that
 * only say "nothing changed" (about 10 bytes). No time is spent encoding, and an
 * hour takes about 3 MB.
 */
(function (global) {
  'use strict';

  const W = 1280, H = 720, FPS = 10, KEY = 50, MBS = (W / 16) * (H / 16);

  class Bits {
    constructor() { this.b = []; this.n = 0; }
    u(v, n) { for (let i = n - 1; i >= 0; i--) { if (!(this.n & 7)) this.b.push(0); if ((v >> i) & 1) this.b[this.b.length - 1] |= 0x80 >> (this.n & 7); this.n++; } }
    ue(v) { const x = v + 1, n = 32 - Math.clz32(x); this.u(0, n - 1); this.u(x, n); }
    align() { while (this.n & 7) this.u(0, 1); }
    // The finished NAL unit: stop bit, then 0x03 wherever the bytes could look like a start code.
    nal(head) {
      this.u(1, 1); this.align();
      const o = [head];
      let zeros = 0;
      for (const x of this.b) {
        if (zeros >= 2 && x <= 3) { o.push(3); zeros = 0; }
        o.push(x);
        zeros = x ? 0 : zeros + 1;
      }
      return Uint8Array.from(o);
    }
  }
  const sized = (nal) => { const o = new Uint8Array(4 + nal.length); new DataView(o.buffer).setUint32(0, nal.length); o.set(nal, 4); return o; };

  function parameterSets() {
    const s = new Bits();
    s.u(66, 8); s.u(0xC0, 8); s.u(31, 8); // Constrained Baseline, level 3.1
    s.ue(0); s.ue(0); // id, 4-bit frame numbers
    s.ue(2); s.ue(1); s.u(0, 1); // shown in the order they are stored; one reference frame
    s.ue(W / 16 - 1); s.ue(H / 16 - 1);
    s.u(1, 1); s.u(1, 1); s.u(0, 1); s.u(0, 1); // frames only, 8x8 inference, no cropping, no VUI
    const p = new Bits();
    p.ue(0); p.ue(0); p.u(0, 1); p.u(0, 1); p.ue(0); p.ue(0); p.ue(0); p.u(0, 1); p.u(0, 2);
    p.ue(0); p.ue(0); p.ue(0); p.u(1, 1); p.u(0, 1); p.u(0, 1); // QP 26, deblocking can be switched off
    return { sps: s.nal(0x67), pps: p.nal(0x68) };
  }

  // Full picture: block 0 as plain pixels, every other block predicted from its neighbours.
  function keyFrame(idrId) {
    const b = new Bits();
    b.ue(0); b.ue(7); b.ue(0); b.u(0, 4); b.ue(idrId); b.u(0, 2); b.ue(0); b.ue(1);
    b.ue(25); b.align(); // I_PCM
    for (let i = 0; i < 256; i++) b.u(16, 8);
    for (let i = 0; i < 128; i++) b.u(128, 8);
    for (let m = 1; m < MBS; m++) {
      b.ue(3); b.ue(0); b.ue(0); // 16×16 average prediction, no residual
      // "No coefficients" has another code next to the plain block (right of it and below it).
      if (m === 1 || m === W / 16) b.u(3, 6); else b.u(1, 1);
    }
    return sized(b.nal(0x65));
  }
  // The same picture again: every block skipped.
  function sameFrame(num) {
    const b = new Bits();
    b.ue(0); b.ue(5); b.ue(0); b.u(num & 15, 4); b.u(0, 1); b.u(0, 1); b.u(0, 1); b.ue(0); b.ue(1);
    b.ue(MBS);
    return sized(b.nal(0x41));
  }

  let cache = null;
  /** { width, height, fps, codecString, description (avcC), frames: [{ data, pts, dur, key }], bytes } */
  function make(seconds) {
    if (!cache) {
      const { sps, pps } = parameterSets();
      cache = {
        description: Uint8Array.from([1, sps[1], sps[2], sps[3], 0xFF, 0xE1, 0, sps.length, ...sps, 1, 0, pps.length, ...pps]),
        keys: [keyFrame(0), keyFrame(1)], // two in a row must differ in their number
        same: Array.from({ length: 16 }, (_, i) => sameFrame(i)),
      };
    }
    const n = Math.max(1, Math.ceil(seconds * FPS - 1e-6)), frames = new Array(n);
    let bytes = 0;
    for (let i = 0; i < n; i++) {
      const k = i % KEY, data = k ? cache.same[k & 15] : cache.keys[(i / KEY) & 1];
      frames[i] = { data, pts: i / FPS, dur: i + 1 < n ? 1 / FPS : Math.max(0.001, seconds - i / FPS), key: !k };
      bytes += data.length;
    }
    return { width: W, height: H, fps: FPS, codecString: 'avc1.42C01F', description: cache.description, frames, bytes };
  }

  global.BlackVideo = { make };
})(typeof window !== 'undefined' ? window : globalThis);

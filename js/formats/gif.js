/*
 * Videcutto — animated GIF writer (no dependencies).
 *
 * GIF.Encoder takes RGBA frames and writes a GIF89a:
 *  - every frame gets its own 255-colour palette (median cut over a 15-bit
 *    histogram) and light ordered dithering, so gradients don't band badly;
 *  - pixels that hardly changed since the last frame become transparent and
 *    only the changed rectangle is stored — static parts cost almost nothing;
 *  - frames without any change only lengthen the previous frame's delay.
 */
(function (global) {
  'use strict';

  const TRANSPARENT = 255; // palette index used for "unchanged"
  const KEEP = 6;          // a pixel this close (per channel) to what is shown stays as it is
  const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((b) => (b / 16 - 0.5) * 8);

  class Bytes {
    constructor(n = 1 << 16) { this.a = new Uint8Array(n); this.n = 0; }
    grow(k) { if (this.n + k > this.a.length) { const b = new Uint8Array(Math.max(this.a.length * 2, this.n + k)); b.set(this.a.subarray(0, this.n)); this.a = b; } }
    u8(v) { this.grow(1); this.a[this.n++] = v; }
    u16(v) { this.grow(2); this.a[this.n++] = v & 255; this.a[this.n++] = (v >> 8) & 255; }
    bytes(b) { this.grow(b.length); this.a.set(b, this.n); this.n += b.length; }
    str(s) { for (let i = 0; i < s.length; i++) this.u8(s.charCodeAt(i)); }
    out() { return this.a.slice(0, this.n); }
  }

  // --- Palette: median cut over 5-bit-per-channel bins ----------------------
  function palette(rgba, max) {
    const count = new Uint32Array(32768), sr = new Float64Array(32768), sg = new Float64Array(32768), sb = new Float64Array(32768);
    for (let i = 0; i < rgba.length; i += 4) {
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      count[k]++; sr[k] += r; sg[k] += g; sb[k] += b;
    }
    const bins = [];
    for (let k = 0; k < 32768; k++) if (count[k]) bins.push(k);
    const ch = (k, c) => (c === 0 ? k >> 10 : c === 1 ? (k >> 5) & 31 : k & 31);
    const boxOf = (list) => {
      let n = 0, best = 0, bestC = 0;
      for (const k of list) n += count[k];
      for (let c = 0; c < 3; c++) {
        let lo = 31, hi = 0;
        for (const k of list) { const v = ch(k, c); if (v < lo) lo = v; if (v > hi) hi = v; }
        if (hi - lo > best) { best = hi - lo; bestC = c; }
      }
      return { list, n, range: best, c: bestC };
    };
    const boxes = [boxOf(bins)];
    while (boxes.length < max) {
      let bi = -1, score = 0;
      boxes.forEach((b, i) => { const s = b.range * Math.sqrt(b.n); if (b.list.length > 1 && b.range > 0 && s > score) { score = s; bi = i; } });
      if (bi < 0) break;
      const b = boxes[bi];
      b.list.sort((x, y) => ch(x, b.c) - ch(y, b.c));
      let half = b.n / 2, acc = 0, cut = 1;
      for (let i = 0; i < b.list.length - 1; i++) { acc += count[b.list[i]]; if (acc >= half) { cut = i + 1; break; } }
      boxes.splice(bi, 1, boxOf(b.list.slice(0, cut)), boxOf(b.list.slice(cut)));
    }
    const pal = new Uint8Array(256 * 3);
    boxes.forEach((b, i) => {
      let r = 0, g = 0, bl = 0;
      for (const k of b.list) { r += sr[k]; g += sg[k]; bl += sb[k]; }
      pal[i * 3] = Math.round(r / b.n); pal[i * 3 + 1] = Math.round(g / b.n); pal[i * 3 + 2] = Math.round(bl / b.n);
    });
    return { pal, size: boxes.length };
  }

  // --- LZW (GIF variant, LSB-first bit packing, 255-byte sub-blocks) --------
  const dict = new Int32Array(4096 * 256); // prefix*256 + byte -> code + 1
  function lzw(idx, out) {
    const MIN = 8, CLEAR = 256, EOI = 257;
    let size = MIN + 1, next = EOI + 1;
    const used = [];
    const blk = new Bytes(Math.max(1024, idx.length));
    let acc = 0, bits = 0;
    const emit = (code) => {
      acc |= code << bits; bits += size;
      while (bits >= 8) { blk.u8(acc & 255); acc >>>= 8; bits -= 8; }
    };
    const reset = () => { for (const k of used) dict[k] = 0; used.length = 0; size = MIN + 1; next = EOI + 1; };
    emit(CLEAR);
    let prefix = idx[0];
    for (let i = 1; i < idx.length; i++) {
      const k = idx[i], key = prefix * 256 + k, c = dict[key];
      if (c) { prefix = c - 1; continue; }
      emit(prefix);
      if (next === 4096) { emit(CLEAR); reset(); } else {
        if (next >= 1 << size) size++;
        dict[key] = next + 1; used.push(key); next++;
      }
      prefix = k;
    }
    emit(prefix);
    emit(EOI);
    if (bits > 0) blk.u8(acc & 255);
    reset();
    out.u8(MIN);
    const data = blk.out();
    for (let p = 0; p < data.length; p += 255) { const n = Math.min(255, data.length - p); out.u8(n); out.bytes(data.subarray(p, p + n)); }
    out.u8(0);
  }

  class Encoder {
    /** @param {object} opts { width, height, loop: true = endless } */
    constructor(opts) {
      this.w = opts.width; this.h = opts.height;
      this.out = new Bytes(1 << 20);
      this.shown = new Uint32Array(this.w * this.h); // RGB currently on screen
      this.first = true;
      this.pending = null; // the last frame, written once its delay is known
      const o = this.out;
      o.str('GIF89a'); o.u16(this.w); o.u16(this.h); o.u8(0); o.u8(0); o.u8(0);
      if (opts.loop !== false) { o.u8(0x21); o.u8(0xff); o.u8(11); o.str('NETSCAPE2.0'); o.u8(3); o.u8(1); o.u16(0); o.u8(0); }
    }

    /** @param rgba Uint8ClampedArray (width × height × 4) @param delay centiseconds */
    addFrame(rgba, delay) {
      const w = this.w, h = this.h, shown = this.shown;
      // What changed? (the first frame: everything)
      let x0 = w, y0 = h, x1 = -1, y1 = -1;
      const changed = new Uint8Array(w * h);
      for (let y = 0, p = 0; y < h; y++) {
        for (let x = 0; x < w; x++, p++) {
          const i = p * 4, s = shown[p];
          if (!this.first && Math.abs(rgba[i] - (s >>> 16)) <= KEEP && Math.abs(rgba[i + 1] - ((s >>> 8) & 255)) <= KEEP && Math.abs(rgba[i + 2] - (s & 255)) <= KEEP) continue;
          changed[p] = 1;
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
      if (x1 < 0) { if (this.pending) this.pending.delay += delay; return; } // nothing changed
      this._flush();
      const rw = x1 - x0 + 1, rh = y1 - y0 + 1;
      // Palette from the changed pixels only.
      const sub = new Uint8ClampedArray(rw * rh * 4);
      let q = 0;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const p = y * w + x; if (!changed[p]) continue; const i = p * 4; sub[q++] = rgba[i]; sub[q++] = rgba[i + 1]; sub[q++] = rgba[i + 2]; sub[q++] = 255; }
      const { pal, size } = palette(sub.subarray(0, q), this.first ? 256 : 255);
      const cache = new Int16Array(32768).fill(-1);
      const nearest = (r, g, b) => {
        const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        let c = cache[k];
        if (c >= 0) return c;
        let best = 1e9;
        const cr = (r & 0xf8) | 4, cg = (g & 0xf8) | 4, cb = (b & 0xf8) | 4;
        for (let j = 0; j < size; j++) {
          const dr = pal[j * 3] - cr, dg = pal[j * 3 + 1] - cg, db = pal[j * 3 + 2] - cb;
          const d = dr * dr * 3 + dg * dg * 4 + db * db * 2;
          if (d < best) { best = d; c = j; }
        }
        cache[k] = c;
        return c;
      };
      const idx = new Uint8Array(rw * rh);
      let transparent = false;
      for (let y = y0, o = 0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++, o++) {
          const p = y * w + x;
          if (!changed[p]) { idx[o] = TRANSPARENT; transparent = true; continue; }
          const i = p * 4, d = BAYER[((y & 3) << 2) | (x & 3)];
          const c = nearest(Math.min(255, Math.max(0, rgba[i] + d)), Math.min(255, Math.max(0, rgba[i + 1] + d)), Math.min(255, Math.max(0, rgba[i + 2] + d)));
          idx[o] = c;
          shown[p] = (pal[c * 3] << 16) | (pal[c * 3 + 1] << 8) | pal[c * 3 + 2];
        }
      }
      this.pending = { x0, y0, rw, rh, pal, idx, transparent, delay };
      this.first = false;
    }

    _flush() {
      const f = this.pending;
      if (!f) return;
      this.pending = null;
      const o = this.out;
      // Graphic control: keep the previous picture (disposal 1), delay, transparency.
      o.u8(0x21); o.u8(0xf9); o.u8(4); o.u8((1 << 2) | (f.transparent ? 1 : 0)); o.u16(Math.max(2, Math.min(65535, Math.round(f.delay)))); o.u8(TRANSPARENT); o.u8(0);
      o.u8(0x2c); o.u16(f.x0); o.u16(f.y0); o.u16(f.rw); o.u16(f.rh); o.u8(0x80 | 7);
      o.bytes(f.pal);
      lzw(f.idx, o);
    }

    finalize() {
      this._flush();
      this.out.u8(0x3b);
      return new Blob([this.out.out()], { type: 'image/gif' });
    }
  }

  global.GIF = { Encoder };
})(typeof window !== 'undefined' ? window : globalThis);

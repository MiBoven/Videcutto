/*
 * Videcutto — Ogg Opus writer (RFC 7845, no dependencies).
 *
 * OGG.OpusMuxer takes Opus packets from WebCodecs' AudioEncoder and writes an
 * .ogg file: page 1 OpusHead, page 2 OpusTags, then the audio in pages of
 * about one second. OGG.page / OGG.opusTags write single pages (Just cut it:
 * Opus sound copied into an .opus file).
 */
(function (global) {
  'use strict';

  const te = new TextEncoder();
  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let r = i << 24;
      for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
      t[i] = r >>> 0;
    }
    return t;
  })();
  function crc32(parts) {
    let c = 0;
    for (const p of parts) for (let i = 0; i < p.length; i++) c = ((c << 8) ^ CRC[((c >>> 24) ^ p[i]) & 255]) >>> 0;
    return c >>> 0;
  }

  /**
   * One Ogg page: header + the packets (each whole on this page). Returns the
   * parts in file order. flags: 2 = first page, 4 = last page.
   */
  function page(serial, packets, granule, flags, seq) {
    // Lacing: every packet is split into 255-byte segments plus a final shorter one.
    const lacing = [];
    for (const p of packets) {
      let n = p.length;
      while (n >= 255) { lacing.push(255); n -= 255; }
      lacing.push(n);
    }
    return rawPage(serial, lacing, packets, granule, flags, seq);
  }
  // The same from ready lacing values (packets may go on over several pages; flag 1 = continued).
  function rawPage(serial, lacing, packets, granule, flags, seq) {
    const h = new Uint8Array(27 + lacing.length);
    const v = new DataView(h.buffer);
    h.set(te.encode('OggS'));
    h[4] = 0; h[5] = flags;
    v.setBigInt64(6, BigInt(granule), true);
    v.setUint32(14, serial, true);
    v.setUint32(18, seq, true);
    h[26] = lacing.length;
    h.set(lacing, 27);
    v.setUint32(22, crc32([h, ...packets]), true);
    return [h, ...packets];
  }
  /**
   * Writes packets of any size as Ogg pages of about a second: add(packet, granule)
   * (the sample position after it), flush() ends a page, end(granule) the stream.
   */
  class Pager {
    constructor(serial, push, perPage) { Object.assign(this, { serial, push, perPage, seq: 0, lac: [], body: [], gran: -1, from: 0, cont: false }); }
    async _page(last) {
      const flags = (this.cont ? 1 : 0) | (this.seq === 0 ? 2 : 0) | (last ? 4 : 0);
      this.cont = this.lac.length > 0 && this.lac[this.lac.length - 1] === 255;
      for (const x of rawPage(this.serial, this.lac, this.body, this.gran, flags, this.seq++)) await this.push(x);
      this.lac = []; this.body = []; this.from = Math.max(this.from, this.gran); this.gran = -1;
    }
    async add(u8, granule) {
      if (this.gran >= 0 && this.gran - this.from >= this.perPage) await this._page(false);
      for (let o = 0; ;) {
        if (this.lac.length === 255) await this._page(false);
        const room = 255 - this.lac.length, left = u8.length - o, full = Math.min(room, Math.floor(left / 255));
        for (let i = 0; i < full; i++) this.lac.push(255);
        let n = full * 255;
        const done = full < room;
        if (done) { this.lac.push(left - n); n = left; }
        if (n) this.body.push(u8.subarray(o, o + n));
        o += n;
        if (done) break;
      }
      this.gran = granule;
    }
    async flush() { if (this.lac.length) await this._page(false); }
    async end(granule) { this.gran = granule; await this._page(true); }
  }
  // OpusTags with just the vendor string.
  function opusTags(vendorName = 'Videcutto') {
    const vendor = te.encode(vendorName);
    const tags = new Uint8Array(8 + 4 + vendor.length + 4);
    tags.set(te.encode('OpusTags'));
    new DataView(tags.buffer).setUint32(8, vendor.length, true);
    tags.set(vendor, 12);
    return tags;
  }

  class OpusMuxer {
    /** @param {object} opts { channels, sampleRate (of the input, for the header), vendor } */
    constructor(opts) {
      this.channels = opts.channels || 2;
      this.inputRate = opts.sampleRate || 48000;
      this.packets = []; // { data, samples }
      this.head = null;
      this.serial = (Math.random() * 0xffffffff) >>> 0;
    }
    addAudio(data, pts, dur, description) {
      if (description && !this.head) {
        const d = new Uint8Array(description);
        if (d.length >= 19 && String.fromCharCode(...d.subarray(0, 8)) === 'OpusHead') this.head = d;
      }
      this.packets.push({ data, samples: Math.max(0, Math.round((dur || 0.02) * 48000)) });
    }
    _opusHead() {
      if (this.head) return this.head;
      const b = new Uint8Array(19);
      b.set(te.encode('OpusHead'));
      const v = new DataView(b.buffer);
      b[8] = 1; b[9] = this.channels; v.setUint16(10, 312, true); v.setUint32(12, this.inputRate, true); v.setInt16(16, 0, true); b[18] = 0;
      return b;
    }
    _page(packets, granule, flags, seq) { return page(this.serial, packets, granule, flags, seq); }
    /** @param {number} duration seconds of real sound (trims the encoder's padding at the end) */
    finalize(duration) {
      const head = this._opusHead();
      const preSkip = head[10] | (head[11] << 8);
      const tags = opusTags();
      const out = [];
      let seq = 0;
      out.push(...this._page([head], 0, 0x02, seq++));
      out.push(...this._page([tags], 0, 0, seq++));
      const total = this.packets.reduce((s, p) => s + p.samples, 0);
      const end = duration ? Math.min(total, Math.round(duration * 48000)) + preSkip : total + preSkip;
      let page = [], segs = 0, samples = 0, pageSamples = 0;
      const flush = (last) => {
        if (!page.length) return;
        const g = last ? end : Math.min(end, preSkip + samples);
        out.push(...this._page(page, g, last ? 0x04 : 0, seq++));
        page = []; segs = 0; pageSamples = 0;
      };
      this.packets.forEach((p, i) => {
        const need = Math.floor(p.data.length / 255) + 1;
        if (segs + need > 255 || pageSamples >= 48000) flush(false);
        page.push(p.data); segs += need;
        samples += p.samples; pageSamples += p.samples;
        if (i === this.packets.length - 1) flush(true);
      });
      if (!this.packets.length) out.push(...this._page([], end, 0x04, seq++));
      return new Blob(out, { type: 'audio/ogg' });
    }
  }

  global.OGG = { OpusMuxer, Pager, page, opusTags };
})(typeof window !== 'undefined' ? window : globalThis);

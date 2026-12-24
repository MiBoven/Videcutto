/*
 * mp4.js — minimal ISO-BMFF (MP4 / MOV) demuxer and muxer for Videcutto.
 *
 * Demuxer: reads only the boxes and sample ranges it needs straight from the
 * File/Blob (never loads the whole video into memory). Supports progressive
 * and fragmented MP4/MOV (moof/trun, e.g. streaming downloads, Safari or OBS
 * recordings) with H.264, HEVC, VP9, AV1 video and AAC / Opus audio — that
 * covers virtually every phone and camera recording.
 *
 * Muxer: writes a progressive "fast start" MP4 (moov before mdat) from
 * encoded WebCodecs chunks — H.264 or HEVC video, AAC or Opus audio.
 */
(function (global) {
  'use strict';

  // ---------------------------------------------------------------------------
  // Byte helpers
  // ---------------------------------------------------------------------------
  const td = new TextDecoder('latin1');
  const fourcc = (u8, o) => td.decode(u8.subarray(o, o + 4));
  const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

  function dv(u8) { return new DataView(u8.buffer, u8.byteOffset, u8.byteLength); }

  // Windowed reader: serves small reads from a cached slice of the Blob so that
  // reading thousands of consecutive samples doesn't hit the disk thousands of times.
  class BlobReader {
    constructor(blob, windowSize = 8 * 1024 * 1024) {
      this.blob = blob;
      this.size = blob.size;
      this.windowSize = windowSize;
      this.start = 0;
      this.buf = null;
    }
    async read(offset, length) {
      if (this.buf && offset >= this.start && offset + length <= this.start + this.buf.length) {
        return this.buf.subarray(offset - this.start, offset - this.start + length);
      }
      const end = Math.min(this.size, offset + Math.max(length, this.windowSize));
      this.buf = new Uint8Array(await this.blob.slice(offset, end).arrayBuffer());
      this.start = offset;
      if (this.buf.length < length) throw new Error('Unexpected end of file');
      return this.buf.subarray(0, length);
    }
    // Large one-off read that bypasses (and doesn't evict) the window.
    async readDirect(offset, length) {
      return new Uint8Array(await this.blob.slice(offset, offset + length).arrayBuffer());
    }
  }

  /**
   * Streams a file made of parts to write(u8) in 4 MB pieces. A part is a
   * Uint8Array or a lazy part { lazy: true, length, ref: { t: track, i } } whose
   * bytes are read from `blob` at track.samples.offsets[i] (sizes[i] bytes), one
   * with ref: { read } (an async function returning the bytes), or
   * { lazy: true, length, at } for a plain byte range at `at`.
   */
  async function writeParts(parts, blob, write, onProgress = () => {}) {
    const total = parts.reduce((s, x) => s + x.length, 0);
    const reader = new BlobReader(blob);
    const BUF = 4 * 1024 * 1024;
    const buf = new Uint8Array(BUF);
    let fill = 0, written = 0;
    const flush = async () => { if (fill) { await write(buf.slice(0, fill)); written += fill; fill = 0; onProgress(written / total); } };
    const push = async (u8) => {
      if (u8.length > BUF) { await flush(); await write(u8); written += u8.length; return; }
      if (fill + u8.length > BUF) await flush();
      buf.set(u8, fill); fill += u8.length;
    };
    for (const x of parts) {
      if (!x.lazy) { await push(x); continue; }
      if (x.at != null) { await push(await reader.read(x.at, x.length)); continue; }
      if (x.ref.read) { await push(await x.ref.read()); continue; }
      const s = x.ref.t.samples;
      await push(await reader.read(s.offsets[x.ref.i], s.sizes[x.ref.i]));
    }
    await flush();
    return total;
  }

  // Iterate child boxes inside a buffer region.
  function* boxes(u8, start = 0, end = u8.length) {
    const v = dv(u8);
    let p = start;
    while (p + 8 <= end) {
      let size = v.getUint32(p);
      const type = fourcc(u8, p + 4);
      let header = 8;
      if (size === 1) {
        size = Number(v.getBigUint64(p + 8));
        header = 16;
      } else if (size === 0) {
        size = end - p;
      }
      if (size < header || p + size > end) break;
      yield { type, start: p, size, data: p + header, end: p + size };
      p += size;
    }
  }

  function findBox(u8, type, start, end) {
    for (const b of boxes(u8, start, end)) if (b.type === type) return b;
    return null;
  }

  function findPath(u8, path, start = 0, end = u8.length) {
    let box = { data: start, end };
    for (const t of path) {
      box = findBox(u8, t, box.data, box.end);
      if (!box) return null;
    }
    return box;
  }

  // ---------------------------------------------------------------------------
  // Demuxer
  // ---------------------------------------------------------------------------
  async function readTopLevel(reader) {
    const out = [];
    let p = 0;
    while (p + 8 <= reader.size) {
      const h = await reader.readDirect(p, 16);
      const v = dv(h);
      let size = v.getUint32(0);
      const type = fourcc(h, 4);
      if (size === 1) size = Number(v.getBigUint64(8));
      else if (size === 0) size = reader.size - p;
      if (size < 8) break;
      out.push({ type, start: p, size });
      p += size;
    }
    return out;
  }

  function parseMatrixRotation(v, o) {
    // Matrix is 9 x 32-bit values; a, b are 16.16 fixed point.
    const a = v.getInt32(o) / 65536;
    const b = v.getInt32(o + 4) / 65536;
    let deg = Math.round(Math.atan2(b, a) * 180 / Math.PI);
    deg = ((deg % 360) + 360) % 360;
    // Normalise to multiples of 90
    return (Math.round(deg / 90) * 90) % 360;
  }

  function reverseBits32(n) {
    let r = 0;
    for (let i = 0; i < 32; i++) { r = (r << 1) | (n & 1); n >>>= 1; }
    return r >>> 0;
  }

  function hevcCodecString(prefix, c) {
    const space = c[1] >> 6;
    const tier = (c[1] >> 5) & 1;
    const profile = c[1] & 0x1f;
    const compat = (c[2] << 24 | c[3] << 16 | c[4] << 8 | c[5]) >>> 0;
    const level = c[12];
    let s = `${prefix}.${['', 'A', 'B', 'C'][space]}${profile}.${reverseBits32(compat).toString(16).toUpperCase()}.${tier ? 'H' : 'L'}${level}`;
    const cons = Array.from(c.subarray(6, 12));
    while (cons.length && cons[cons.length - 1] === 0) cons.pop();
    for (const b of cons) s += '.' + hex2(b);
    return s;
  }

  function parseEsds(u8, b) {
    // Full box: skip version/flags
    let p = b.data + 4;
    const readLen = () => {
      let len = 0;
      for (let i = 0; i < 4; i++) {
        const x = u8[p++];
        len = (len << 7) | (x & 0x7f);
        if (!(x & 0x80)) break;
      }
      return len;
    };
    const result = { objectType: 0, asc: null };
    while (p < b.end) {
      const tag = u8[p++];
      const len = readLen();
      if (tag === 0x03) {
        p += 2; // ES_ID
        const flags = u8[p++];
        if (flags & 0x80) p += 2;
        if (flags & 0x40) p += 1 + u8[p];
        if (flags & 0x20) p += 2;
        continue; // descend
      } else if (tag === 0x04) {
        result.objectType = u8[p];
        p += 13;
        continue; // descend into DecSpecificInfo
      } else if (tag === 0x05) {
        result.asc = u8.slice(p, p + len);
        break;
      } else {
        p += len;
      }
    }
    return result;
  }

  function searchBox(u8, type, start, end) {
    // Depth-first search for a box type (used for esds inside QuickTime 'wave').
    for (const b of boxes(u8, start, end)) {
      if (b.type === type) return b;
      if (b.type === 'wave' || b.type === 'mp4a') {
        const r = searchBox(u8, type, b.data, b.end);
        if (r) return r;
      }
    }
    return null;
  }

  function parseStsd(u8, b, handler) {
    const v = dv(u8);
    const entry = boxes(u8, b.data + 8, b.end).next().value;
    if (!entry) return null;
    const type = entry.type;
    // Raw sample entry, used to copy streams losslessly (any codec) when remuxing.
    const info = { format: type, rawEntry: u8.slice(entry.start, entry.end) };
    if (handler === 'vide') {
      info.codedWidth = v.getUint16(entry.data + 24);
      info.codedHeight = v.getUint16(entry.data + 26);
      const childStart = entry.data + 78;
      for (const c of boxes(u8, childStart, entry.end)) {
        const payload = u8.slice(c.data, c.end);
        if (c.type === 'avcC') {
          info.codec = 'avc';
          info.codecString = `${type === 'avc3' ? 'avc3' : 'avc1'}.${hex2(payload[1])}${hex2(payload[2])}${hex2(payload[3])}`;
          info.description = payload;
        } else if (c.type === 'hvcC') {
          info.codec = 'hevc';
          info.codecString = hevcCodecString(type === 'hev1' ? 'hev1' : 'hvc1', payload);
          info.description = payload;
        } else if (c.type === 'vpcC') {
          info.codec = 'vp9';
          // full box: 4 bytes version/flags
          const prof = payload[4], lvl = payload[5], depth = payload[6] >> 4;
          info.codecString = `vp09.${String(prof).padStart(2, '0')}.${String(lvl).padStart(2, '0')}.${String(depth).padStart(2, '0')}`;
        } else if (c.type === 'av1C') {
          info.codec = 'av1';
          const prof = payload[1] >> 5, lvl = payload[1] & 0x1f;
          const tier = payload[2] >> 7, high = (payload[2] >> 6) & 1, twelve = (payload[2] >> 5) & 1;
          const depth = high ? (twelve ? 12 : 10) : 8;
          info.codecString = `av01.${prof}.${String(lvl).padStart(2, '0')}${tier ? 'H' : 'M'}.${String(depth).padStart(2, '0')}`;
        }
      }
      if (!info.codec) info.codec = 'unsupported';
    } else if (handler === 'soun') {
      const version = v.getUint16(entry.data + 8);
      info.channels = v.getUint16(entry.data + 16);
      info.sampleRate = v.getUint32(entry.data + 24) >>> 16;
      let childStart = entry.data + 28;
      if (version === 1) childStart += 16;
      if (version === 2) {
        info.sampleRate = Math.round(v.getFloat64(entry.data + 32));
        info.channels = v.getUint32(entry.data + 40);
        childStart += 36;
      }
      if (type === 'mp4a') {
        const esds = searchBox(u8, 'esds', childStart, entry.end);
        if (esds) {
          const e = parseEsds(u8, esds);
          if (e.objectType === 0x40 && e.asc) {
            let aot = e.asc[0] >> 3;
            if (aot === 31) aot = 32 + (((e.asc[0] & 7) << 3) | (e.asc[1] >> 5));
            info.codec = 'aac';
            info.codecString = 'mp4a.40.' + aot;
            info.description = e.asc;
          } else if (e.objectType === 0x6B || e.objectType === 0x69) {
            info.codec = 'mp3';
            info.codecString = 'mp3';
          }
        }
      } else if (type === 'Opus') {
        info.codec = 'opus';
        info.codecString = 'opus';
        info.sampleRate = 48000;
      }
      if (!info.codec) info.codec = 'unsupported';
    }
    return info;
  }

  function buildSampleTable(u8, stbl) {
    const v = dv(u8);
    const get = (t) => findBox(u8, t, stbl.data, stbl.end);

    // sizes
    let sizes;
    const stsz = get('stsz');
    const stz2 = get('stz2');
    if (stsz) {
      const fixed = v.getUint32(stsz.data + 4);
      const count = v.getUint32(stsz.data + 8);
      sizes = new Uint32Array(count);
      if (fixed) sizes.fill(fixed);
      else for (let i = 0; i < count; i++) sizes[i] = v.getUint32(stsz.data + 12 + i * 4);
    } else if (stz2) {
      const field = u8[stz2.data + 7];
      const count = v.getUint32(stz2.data + 8);
      sizes = new Uint32Array(count);
      for (let i = 0; i < count; i++) {
        const o = stz2.data + 12;
        if (field === 16) sizes[i] = v.getUint16(o + i * 2);
        else if (field === 8) sizes[i] = u8[o + i];
        else sizes[i] = (i & 1) ? (u8[o + (i >> 1)] & 0xf) : (u8[o + (i >> 1)] >> 4);
      }
    } else {
      sizes = new Uint32Array(0);
    }
    const n = sizes.length;

    // chunk offsets
    let chunkOffsets;
    const stco = get('stco');
    const co64 = get('co64');
    if (stco) {
      const c = v.getUint32(stco.data + 4);
      chunkOffsets = new Float64Array(c);
      for (let i = 0; i < c; i++) chunkOffsets[i] = v.getUint32(stco.data + 8 + i * 4);
    } else if (co64) {
      const c = v.getUint32(co64.data + 4);
      chunkOffsets = new Float64Array(c);
      for (let i = 0; i < c; i++) chunkOffsets[i] = Number(v.getBigUint64(co64.data + 8 + i * 8));
    } else {
      chunkOffsets = new Float64Array(0);
    }

    // sample -> chunk
    const offsets = new Float64Array(n);
    const stsc = get('stsc');
    if (stsc) {
      const entries = v.getUint32(stsc.data + 4);
      let s = 0;
      for (let e = 0; e < entries; e++) {
        const base = stsc.data + 8 + e * 12;
        const firstChunk = v.getUint32(base) - 1;
        const perChunk = v.getUint32(base + 4);
        const nextFirst = e + 1 < entries ? v.getUint32(base + 12) - 1 : chunkOffsets.length;
        for (let c = firstChunk; c < nextFirst && s < n; c++) {
          let off = chunkOffsets[c];
          for (let k = 0; k < perChunk && s < n; k++) {
            offsets[s] = off;
            off += sizes[s];
            s++;
          }
        }
      }
    }

    // decode timestamps
    const dts = new Float64Array(n);
    const durations = new Float64Array(n);
    const stts = get('stts');
    if (stts) {
      const entries = v.getUint32(stts.data + 4);
      let s = 0, t = 0;
      for (let e = 0; e < entries; e++) {
        const count = v.getUint32(stts.data + 8 + e * 8);
        const delta = v.getUint32(stts.data + 12 + e * 8);
        for (let k = 0; k < count && s < n; k++) {
          dts[s] = t; durations[s] = delta; t += delta; s++;
        }
      }
    }

    // composition offsets
    const cts = Float64Array.from(dts);
    const ctts = get('ctts');
    if (ctts) {
      const version = u8[ctts.data];
      const entries = v.getUint32(ctts.data + 4);
      let s = 0;
      for (let e = 0; e < entries; e++) {
        const count = v.getUint32(ctts.data + 8 + e * 8);
        const off = version === 1 ? v.getInt32(ctts.data + 12 + e * 8) : v.getUint32(ctts.data + 12 + e * 8);
        for (let k = 0; k < count && s < n; k++) { cts[s] += off; s++; }
      }
    }

    // sync samples
    const sync = new Uint8Array(n);
    const stss = get('stss');
    if (stss) {
      const entries = v.getUint32(stss.data + 4);
      for (let e = 0; e < entries; e++) {
        const idx = v.getUint32(stss.data + 8 + e * 4) - 1;
        if (idx < n) sync[idx] = 1;
      }
    } else {
      sync.fill(1);
    }

    return { count: n, offsets, sizes, dts, cts, durations, sync };
  }

  /**
   * Fragmented MP4: collect the samples of all moof/traf/trun boxes into
   * ordinary sample tables (one per track id), so the rest works unchanged.
   */
  async function readFragments(reader, top, moov) {
    const v = dv(moov);
    const trex = new Map(); // track id -> defaults
    const mvex = findBox(moov, 'mvex', 8, moov.length);
    if (mvex) {
      for (const b of boxes(moov, mvex.data, mvex.end)) {
        if (b.type !== 'trex') continue;
        trex.set(v.getUint32(b.data + 4), { dur: v.getUint32(b.data + 12), size: v.getUint32(b.data + 16), flags: v.getUint32(b.data + 20) });
      }
    }
    const tables = new Map(); // track id -> { offsets, sizes, dts, cts, durations, sync, next }
    const tableFor = (id) => {
      let t = tables.get(id);
      if (!t) { t = { offsets: [], sizes: [], dts: [], cts: [], durations: [], sync: [], next: 0 }; tables.set(id, t); }
      return t;
    };
    for (const box of top) {
      if (box.type !== 'moof') continue;
      const m = await reader.readDirect(box.start, box.size);
      const mv = dv(m);
      const hdr = mv.getUint32(0) === 1 ? 16 : 8;
      for (const traf of boxes(m, hdr, m.length)) {
        if (traf.type !== 'traf') continue;
        const tfhd = findBox(m, 'tfhd', traf.data, traf.end);
        if (!tfhd) continue;
        const tf = mv.getUint32(tfhd.data) & 0xffffff;
        const id = mv.getUint32(tfhd.data + 4);
        const def = trex.get(id) || { dur: 0, size: 0, flags: 0 };
        let p = tfhd.data + 8;
        let base = box.start; // default-base-is-moof (and the usual case without a base offset)
        if (tf & 0x01) { base = Number(mv.getBigUint64(p)); p += 8; }
        if (tf & 0x02) p += 4;
        let dDur = def.dur, dSize = def.size, dFlags = def.flags;
        if (tf & 0x08) { dDur = mv.getUint32(p); p += 4; }
        if (tf & 0x10) { dSize = mv.getUint32(p); p += 4; }
        if (tf & 0x20) { dFlags = mv.getUint32(p); p += 4; }
        const t = tableFor(id);
        const tfdt = findBox(m, 'tfdt', traf.data, traf.end);
        if (tfdt) t.next = m[tfdt.data] === 1 ? Number(mv.getBigUint64(tfdt.data + 4)) : mv.getUint32(tfdt.data + 4);
        let dataPos = base;
        for (const trun of boxes(m, traf.data, traf.end)) {
          if (trun.type !== 'trun') continue;
          const fl = mv.getUint32(trun.data) & 0xffffff;
          const count = mv.getUint32(trun.data + 4);
          let q = trun.data + 8;
          if (fl & 0x01) { dataPos = base + mv.getInt32(q); q += 4; }
          let firstFlags = null;
          if (fl & 0x04) { firstFlags = mv.getUint32(q); q += 4; }
          for (let i = 0; i < count; i++) {
            const dur = fl & 0x100 ? mv.getUint32(q) : dDur; if (fl & 0x100) q += 4;
            const size = fl & 0x200 ? mv.getUint32(q) : dSize; if (fl & 0x200) q += 4;
            let flags = fl & 0x400 ? mv.getUint32(q) : dFlags; if (fl & 0x400) q += 4;
            if (i === 0 && firstFlags !== null) flags = firstFlags;
            const off = fl & 0x800 ? mv.getInt32(q) : 0; if (fl & 0x800) q += 4;
            t.offsets.push(dataPos); t.sizes.push(size);
            t.dts.push(t.next); t.cts.push(t.next + off); t.durations.push(dur);
            t.sync.push((flags & 0x10000) ? 0 : 1); // sample_is_non_sync_sample
            t.next += dur;
            dataPos += size;
          }
        }
      }
    }
    const out = new Map();
    for (const [id, t] of tables) {
      out.set(id, {
        count: t.sizes.length,
        offsets: Float64Array.from(t.offsets), sizes: Uint32Array.from(t.sizes),
        dts: Float64Array.from(t.dts), cts: Float64Array.from(t.cts), durations: Float64Array.from(t.durations),
        sync: Uint8Array.from(t.sync),
      });
    }
    return out;
  }

  function parseTrak(u8, trak, movieTimescale, fragments) {
    const v = dv(u8);
    const tkhd = findBox(u8, 'tkhd', trak.data, trak.end);
    const mdia = findBox(u8, 'mdia', trak.data, trak.end);
    if (!tkhd || !mdia) return null;
    const mdhd = findBox(u8, 'mdhd', mdia.data, mdia.end);
    const hdlr = findBox(u8, 'hdlr', mdia.data, mdia.end);
    const stbl = findPath(u8, ['minf', 'stbl'], mdia.data, mdia.end);
    if (!mdhd || !hdlr || !stbl) return null;
    const handler = fourcc(u8, hdlr.data + 8);
    if (handler !== 'vide' && handler !== 'soun') return null;

    const tkVersion = u8[tkhd.data];
    const tkBase = tkhd.data + (tkVersion === 1 ? 36 : 24);
    // tkBase points at reserved(8) layer(2) altgroup(2) volume(2) reserved(2) matrix(36) width height
    const matrixOff = tkBase + 16;
    const rotation = parseMatrixRotation(v, matrixOff);
    const tkWidth = v.getUint32(matrixOff + 36) / 65536;
    const tkHeight = v.getUint32(matrixOff + 40) / 65536;
    const trackId = v.getUint32(tkhd.data + (tkVersion === 1 ? 20 : 12));

    const mdVersion = u8[mdhd.data];
    const timescale = v.getUint32(mdhd.data + (mdVersion === 1 ? 20 : 12));

    const stsd = findBox(u8, 'stsd', stbl.data, stbl.end);
    const info = stsd ? parseStsd(u8, stsd, handler) : null;
    if (!info) return null;
    // Language (ISO 639-2, packed; QuickTime's old numeric codes < 0x400 are skipped) and a track name that isn't a handler's default.
    const lc = v.getUint16(mdhd.data + (mdVersion === 1 ? 32 : 20));
    const lang = lc >= 0x400 ? String.fromCharCode(((lc >> 10) & 31) + 0x60, ((lc >> 5) & 31) + 0x60, (lc & 31) + 0x60) : '';
    let hname = td.decode(u8.subarray(hdlr.data + 24, hdlr.end)).replace(/\0[\s\S]*$/, '').replace(/[\x00-\x1f]/g, '').trim();
    if (/handler|core media|^(gpac|l-smash|iso media)/i.test(hname)) hname = '';
    let table = buildSampleTable(u8, stbl);
    if (!table.count && fragments && fragments.has(trackId)) table = fragments.get(trackId);

    // Edit list: shift presentation times (common with B-frames / iPhone files).
    let shift = 0; // in media timescale units, subtracted from cts
    let emptyLead = 0; // seconds of empty edit at the start
    const elst = findPath(u8, ['edts', 'elst'], trak.data, trak.end);
    if (elst) {
      const ver = u8[elst.data];
      const entries = v.getUint32(elst.data + 4);
      let p = elst.data + 8;
      for (let e = 0; e < entries; e++) {
        const segDur = ver === 1 ? Number(v.getBigUint64(p)) : v.getUint32(p);
        const mediaTime = ver === 1 ? Number(v.getBigInt64(p + 8)) : v.getInt32(p + 4);
        p += ver === 1 ? 20 : 12;
        if (mediaTime === -1) { emptyLead += segDur / movieTimescale; continue; }
        shift = mediaTime;
        break;
      }
    }

    const pts = new Float64Array(table.count);
    let minPts = Infinity, maxEnd = 0;
    for (let i = 0; i < table.count; i++) {
      pts[i] = (table.cts[i] - shift) / timescale + emptyLead;
      if (pts[i] < minPts) minPts = pts[i];
      const end = pts[i] + table.durations[i] / timescale;
      if (end > maxEnd) maxEnd = end;
    }

    const track = {
      id: trackId,
      type: handler === 'vide' ? 'video' : 'audio',
      timescale,
      ...info,
      samples: {
        count: table.count,
        offsets: table.offsets,
        sizes: table.sizes,
        pts,
        dur: Float64Array.from(table.durations, (d) => d / timescale),
        sync: table.sync,
      },
      duration: table.count ? maxEnd : 0,
      start: table.count ? minPts : 0,
    };
    if (/^[a-z]{3}$/.test(lang) && lang !== 'und') track.lang = lang;
    if (hname) track.name = hname;
    if (track.type === 'video') {
      track.rotation = rotation;
      // Display size before rotation is applied (tkhd may include pixel aspect).
      const w = Math.round(tkWidth) || info.codedWidth;
      const h = Math.round(tkHeight) || info.codedHeight;
      // tkhd width/height of a rotated track are usually already swapped in some
      // writers and not in others; we normalise to un-rotated dimensions here.
      const rotated = rotation === 90 || rotation === 270;
      const swapped = rotated && Math.abs(w / h - info.codedHeight / info.codedWidth) < 0.02 && w !== h;
      track.width = swapped ? h : w;
      track.height = swapped ? w : h;
      track.frameRate = track.duration > 0 ? table.count / (track.duration - track.start || track.duration) : 30;
    }
    return track;
  }

  // ---------------------------------------------------------------------------
  // Metadata: recording date, place, camera, title … (QuickTime/Android udta,
  // iTunes-style ilst and Apple "mdta" keys). Result (all optional):
  //   { utc, tz, lat, lon, alt, make, model, software, title, description, author,
  //     extra: [{ k, t, d }] }  — utc in ms, tz = offset in minutes (null = unknown),
  //   extra = other mdta keys copied as they are (d = base64 value).
  // ---------------------------------------------------------------------------
  const MAC_EPOCH = 2082844800; // seconds from 1904-01-01 to 1970-01-01
  const utf8 = new TextDecoder('utf-8');
  const te = new TextEncoder();
  const b64 = (u8) => { let x = ''; for (let i = 0; i < u8.length; i++) x += String.fromCharCode(u8[i]); return btoa(x); };
  const unb64 = (str) => { const x = atob(str); const u = new Uint8Array(x.length); for (let i = 0; i < x.length; i++) u[i] = x.charCodeAt(i); return u; };
  function parseIso6709(str) {
    const m = /([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?/.exec(str || '');
    if (!m) return null;
    const lat = +m[1], lon = +m[2];
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
    return { lat, lon, alt: m[3] != null ? +m[3] : null };
  }
  /** '2026-11-05T17:55:25+0100' (also with ':' / 'Z' / no zone = local time) → { utc, tz } */
  function parseDate(str) {
    const m = /^(\d{4})[-:](\d{2})[-:](\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?/.exec(String(str || '').trim());
    if (!m) return null;
    const p = m.slice(1, 7).map(Number);
    if (p[0] < 1971) return null;
    if (!m[7]) return { utc: new Date(p[0], p[1] - 1, p[2], p[3], p[4], p[5]).getTime(), tz: null };
    const tz = m[7] === 'Z' ? 0 : (m[7][0] === '-' ? -1 : 1) * (parseInt(m[7].slice(1, 3), 10) * 60 + parseInt(m[7].slice(-2), 10));
    return { utc: Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4], p[5]) - tz * 60000, tz };
  }
  const pad = (n, w = 2) => String(Math.floor(Math.abs(n))).padStart(w, '0');
  /** Local wall time of meta (in its own zone if known) as 'YYYY-MM-DDTHH:MM:SS' + zone '+0100'. */
  function formatDate(meta, colon) {
    const tz = meta.tz != null ? meta.tz : -new Date(meta.utc).getTimezoneOffset();
    const d = new Date(meta.utc + tz * 60000);
    const z = (tz < 0 ? '-' : '+') + pad(Math.abs(tz) / 60) + (colon ? ':' : '') + pad(Math.abs(tz) % 60);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${z}`;
  }
  function iso6709(meta) {
    const f = (v, w) => (v < 0 ? '-' : '+') + Math.abs(v).toFixed(4).padStart(w + 5, '0');
    return f(meta.lat, 2) + f(meta.lon, 3) + (meta.alt != null && isFinite(meta.alt) ? (meta.alt < 0 ? '-' : '+') + Math.abs(meta.alt).toFixed(3) : '') + '/';
  }
  const KEY_FIELDS = {
    'com.apple.quicktime.make': 'make', '©mak': 'make',
    'com.apple.quicktime.model': 'model', '©mod': 'model',
    'com.apple.quicktime.software': 'software', '©swr': 'software',
    'com.apple.quicktime.title': 'title', '©nam': 'title',
    'com.apple.quicktime.description': 'description', '©des': 'description', '©cmt': 'description',
    'com.apple.quicktime.author': 'author', 'com.apple.quicktime.artist': 'author', '©ART': 'author', '©aut': 'author',
  };
  function readMeta(u8) {
    const m = {}, extra = [];
    const v = dv(u8);
    const mvhd = findBox(u8, 'mvhd', 8, u8.length);
    if (mvhd) {
      const secs = u8[mvhd.data] === 1 ? Number(v.getBigUint64(mvhd.data + 4)) : v.getUint32(mvhd.data + 4);
      if (secs > MAC_EPOCH + 86400 * 365) { m.utc = (secs - MAC_EPOCH) * 1000; m.tz = null; m.dateFromHeader = true; }
    }
    const take = (name, type, val, mdta) => {
      const text = type === 1 || type === 0 ? utf8.decode(val).replace(/\0+$/, '').trim() : null;
      if (name === 'com.apple.quicktime.location.ISO6709' || name === '©xyz') {
        const loc = parseIso6709(text);
        if (loc && m.lat == null) Object.assign(m, loc);
      } else if (name === 'com.apple.quicktime.creationdate' || name === '©day') {
        const d = parseDate(text);
        if (d && (m.dateFromHeader || m.utc == null)) { m.utc = d.utc; m.tz = d.tz; m.dateFromHeader = false; }
      } else if (name.startsWith('world.michels.videcutto.camera.')) {
        const f = name.slice(31);
        if (text) m[f] = /^-?[\d.]+$/.test(text) ? +text : text;
      } else if (KEY_FIELDS[name]) {
        if (text && m[KEY_FIELDS[name]] == null) m[KEY_FIELDS[name]] = text;
      } else if (mdta && name.includes('.') && val.length <= 4096) extra.push({ k: name, t: type, d: b64(val) }); // namespaced keys only (skips encoder notes like major_brand)
    };
    const ilst = (box, names) => {
      for (const it of boxes(u8, box.data, box.end)) {
        const d = findBox(u8, 'data', it.data, it.end);
        if (!d || d.end - d.data < 8) continue;
        const name = names ? names[v.getUint32(it.start + 4) - 1] : it.type;
        if (name) take(name, v.getUint32(d.data) & 0xffffff, u8.subarray(d.data + 8, d.end), !!names);
      }
    };
    // meta is a full box in MP4 but a plain box in QuickTime
    const metaBox = (b) => {
      const start = fourcc(u8, b.data + 4) === 'hdlr' ? b.data : b.data + 4;
      const keys = findBox(u8, 'keys', start, b.end);
      const list = findBox(u8, 'ilst', start, b.end);
      if (!list) return;
      let names = null;
      if (keys) {
        names = [];
        let p = keys.data + 8;
        const n = v.getUint32(keys.data + 4);
        for (let i = 0; i < n && p + 8 <= keys.end; i++) { const sz = v.getUint32(p); if (sz < 8) break; names.push(utf8.decode(u8.subarray(p + 8, p + sz))); p += sz; }
      }
      ilst(list, names);
    };
    for (const b of boxes(u8, 8, u8.length)) {
      if (b.type === 'meta') metaBox(b);
      if (b.type !== 'udta') continue;
      for (const c of boxes(u8, b.data, b.end)) {
        if (c.type === 'meta') { metaBox(c); continue; }
        if (c.type.charCodeAt(0) !== 0xa9 || c.end - c.data < 4) continue;
        if (fourcc(u8, c.data + 4) === 'data') { const d = { data: c.data + 8, end: c.data + v.getUint32(c.data) }; take(c.type, v.getUint32(d.data) & 0xffffff, u8.subarray(d.data + 8, d.end)); continue; }
        const len = v.getUint16(c.data);
        take(c.type, 1, u8.subarray(c.data + 4, Math.min(c.end, c.data + 4 + len)));
      }
    }
    delete m.dateFromHeader;
    if (extra.length) m.extra = extra;
    return m;
  }

  /** udta + meta boxes for the muxer (see readMeta for the fields). */
  function metaBoxes(meta) {
    const out = [];
    const udta = [];
    const qt = (type, str) => { const b = te.encode(str); const w = new Writer(); w.u16(b.length); w.u16(0x15c7); w.bytes(b); return box(type, w.toU8()); };
    const keys = [];
    const key = (k, str) => keys.push({ k, t: 1, val: te.encode(str) });
    const hasLoc = meta.lat != null && meta.lon != null;
    if (hasLoc) { udta.push(qt('©xyz', iso6709(meta))); key('com.apple.quicktime.location.ISO6709', iso6709(meta)); }
    if (meta.utc != null) { udta.push(qt('©day', formatDate(meta, false))); key('com.apple.quicktime.creationdate', formatDate(meta, false)); }
    const text = [['make', '©mak', 'make'], ['model', '©mod', 'model'], ['software', '©swr', 'software'], ['title', '©nam', 'title'], ['description', '©des', 'description'], ['author', '©ART', 'author']];
    for (const [f, qtType, apple] of text) if (meta[f]) { udta.push(qt(qtType, meta[f])); key('com.apple.quicktime.' + apple, meta[f]); }
    // Camera settings (from photos): lens and 35 mm focal length have Apple keys;
    // the rest has no standard place in videos and is kept under our own keys.
    const has = (k) => (meta.extra || []).some((e) => e.k === k);
    if (meta.lens && !has('com.apple.quicktime.camera.lens_model')) key('com.apple.quicktime.camera.lens_model', String(meta.lens));
    if (meta.focal35 && !has('com.apple.quicktime.camera.focal_length.35mm_equivalent')) key('com.apple.quicktime.camera.focal_length.35mm_equivalent', String(meta.focal35));
    for (const f of ['iso', 'fnumber', 'exposure', 'ev', 'focal']) if (meta[f] != null && meta[f] !== '') key('world.michels.videcutto.camera.' + f, String(meta[f]));
    for (const e of meta.extra || []) {
      if (!hasLoc && /location/i.test(e.k)) continue;
      try { keys.push({ k: e.k, t: e.t, val: unb64(e.d) }); } catch (er) { /* skip broken entry */ }
    }
    if (udta.length) out.push(box('udta', ...udta));
    if (keys.length) {
      const hdlr = fullBox('hdlr', 0, 0, (w) => { w.u32(0); w.str('mdta'); w.zeros(12); w.u8(0); });
      const kb = fullBox('keys', 0, 0, (w) => { w.u32(keys.length); for (const e of keys) { const n = te.encode(e.k); w.u32(8 + n.length); w.str('mdta'); w.bytes(n); } });
      const items = keys.map((e, i) => {
        const dw = new Writer(); dw.u32(e.t); dw.u32(0); dw.bytes(e.val);
        const data = box('data', dw.toU8());
        const w = new Writer(); w.u32(8 + data.length); w.u32(i + 1); w.bytes(data);
        return w.toU8();
      });
      out.push(box('meta', hdlr, kb, box('ilst', ...items)));
    }
    return out;
  }

  // iTunes tags (title, artist, cover …) of an M4A as the raw 'meta' box — without
  // the gapless data (iTunSMPB), which holds the length of the whole file.
  function itunesMeta(moov) {
    const m = findPath(moov, ['udta', 'meta'], 8, moov.length);
    if (!m) return null;
    const kids = [];
    let any = false;
    for (const b of boxes(moov, m.data + 4, m.end)) {
      if (b.type === 'hdlr') kids.push(moov.slice(b.start, b.end));
      if (b.type !== 'ilst') continue;
      const items = [...boxes(moov, b.data, b.end)].filter((x) => !(x.type === '----' && td.decode(moov.subarray(x.data, x.end)).includes('iTunSMPB')));
      any = items.length > 0;
      kids.push(box('ilst', ...items.map((x) => moov.slice(x.start, x.end))));
    }
    return any ? box('meta', new Uint8Array(4), ...kids) : null;
  }

  // opts.audioOnly: a sound file (M4A) — pictures in it (chapter images) don't count as video.
  async function demux(blob, opts = {}) {
    const reader = new BlobReader(blob);
    const top = await readTopLevel(reader);
    const moovInfo = top.find((b) => b.type === 'moov');
    if (!moovInfo) {
      const isWebm = top.length === 0;
      throw new Error(isWebm ? 'Not an MP4/MOV file' : 'No movie header found');
    }
    const moov = await reader.readDirect(moovInfo.start, moovInfo.size);
    // Fragmented MP4: the samples are described in moof boxes after the moov.
    const fragments = top.some((b) => b.type === 'moof') ? await readFragments(reader, top, moov) : null;
    const inner = { data: 8, end: moov.length };
    const mvhd = findBox(moov, 'mvhd', inner.data, inner.end);
    const mv = dv(moov);
    const movieTimescale = mvhd ? mv.getUint32(mvhd.data + (moov[mvhd.data] === 1 ? 20 : 12)) : 1000;

    let video = null;
    const audios = []; // every sound track (Just cut it: sound only)
    for (const b of boxes(moov, inner.data, inner.end)) {
      if (b.type !== 'trak') continue;
      const t = parseTrak(moov, b, movieTimescale, fragments);
      if (!t || t.samples.count === 0) continue;
      if (t.type === 'video' && !video) video = t;
      if (t.type === 'audio') audios.push(t);
    }
    const audio = audios[0] || null;
    if (opts.audioOnly) video = null;
    if (!video && !(opts.audioOnly && audio)) throw new Error(opts.audioOnly ? 'No sound track found' : 'No video track found');
    const duration = Math.max(video ? video.duration : 0, audio ? audio.duration : 0);
    let meta = {};
    try { meta = readMeta(moov); } catch (e) { meta = {}; }
    const d = { reader, video, audio, audios, duration, blob, fragmented: !!fragments, meta };
    if (!video) try { d.itunes = itunesMeta(moov); } catch (e) { d.itunes = null; }
    return d;
  }

  // Index of the last sample (in decode order) whose pts <= t. Samples are in
  // decode order, so we scan pts with a binary search on dts-ordered data
  // approximated by sorting once.
  function presentationOrder(track) {
    if (track._order) return track._order;
    const idx = Array.from({ length: track.samples.count }, (_, i) => i);
    idx.sort((a, b) => track.samples.pts[a] - track.samples.pts[b]);
    track._order = idx;
    return idx;
  }

  // Decode-order index of the keyframe to start decoding from to show time t.
  function keyframeBefore(track, t) {
    const s = track.samples;
    let best = 0;
    for (let i = 0; i < s.count; i++) {
      if (s.sync[i] && s.pts[i] <= t + 1e-6) best = i;
    }
    return best;
  }

  async function readSample(reader, track, i) {
    return reader.read(track.samples.offsets[i], track.samples.sizes[i]);
  }

  // ---------------------------------------------------------------------------
  // Muxer
  // ---------------------------------------------------------------------------
  class Writer {
    constructor() { this.parts = []; this.length = 0; }
    bytes(u8) { this.parts.push(u8); this.length += u8.length; }
    u8(n) { this.bytes(Uint8Array.of(n & 0xff)); }
    u16(n) { const b = new Uint8Array(2); dv(b).setUint16(0, n); this.bytes(b); }
    i16(n) { const b = new Uint8Array(2); dv(b).setInt16(0, n); this.bytes(b); }
    u24(n) { this.bytes(Uint8Array.of((n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff)); }
    u32(n) { const b = new Uint8Array(4); dv(b).setUint32(0, n >>> 0); this.bytes(b); }
    i32(n) { const b = new Uint8Array(4); dv(b).setInt32(0, n); this.bytes(b); }
    u64(n) { const b = new Uint8Array(8); dv(b).setBigUint64(0, BigInt(Math.round(n))); this.bytes(b); }
    str(s) { for (let i = 0; i < s.length; i++) this.u8(s.charCodeAt(i)); }
    zeros(n) { this.bytes(new Uint8Array(n)); }
    toU8() {
      const out = new Uint8Array(this.length);
      let p = 0;
      for (const part of this.parts) { out.set(part, p); p += part.length; }
      return out;
    }
  }

  function box(type, ...children) {
    const w = new Writer();
    let len = 8;
    const parts = children.map((c) => (c instanceof Uint8Array ? c : c.toU8 ? c.toU8() : c));
    for (const p of parts) len += p.length;
    w.u32(len); w.str(type);
    for (const p of parts) w.bytes(p);
    return w.toU8();
  }
  function fullBox(type, version, flags, build) {
    const w = new Writer();
    w.u8(version); w.u24(flags);
    build(w);
    return box(type, w.toU8());
  }

  const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
  // Display matrix for a clockwise rotation (0/90/180/270), inverse of parseMatrixRotation.
  function rotationMatrix(deg) {
    const r = ((deg || 0) % 360 + 360) % 360;
    const cos = Math.round(Math.cos(r * Math.PI / 180)), sin = Math.round(Math.sin(r * Math.PI / 180));
    return [cos * 0x10000, sin * 0x10000, 0, -sin * 0x10000, cos * 0x10000, 0, 0, 0, 0x40000000].map((x) => x >>> 0);
  }

  function descriptor(tag, payload) {
    const w = new Writer();
    w.u8(tag);
    // 4-byte length encoding (widely compatible)
    const len = payload.length;
    w.u8(0x80 | ((len >> 21) & 0x7f)); w.u8(0x80 | ((len >> 14) & 0x7f)); w.u8(0x80 | ((len >> 7) & 0x7f)); w.u8(len & 0x7f);
    w.bytes(payload);
    return w.toU8();
  }

  function buildAsc(sampleRate, channels) {
    const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    const idx = Math.max(0, rates.indexOf(sampleRate));
    return Uint8Array.of((2 << 3) | (idx >> 1), ((idx & 1) << 7) | (channels << 3));
  }

  class Muxer {
    /**
     * @param {object} opts
     *   video: { codec: 'avc'|'hevc', width, height, description }
     *   audio: { codec: 'aac'|'opus'|'pcm', sampleRate, channels, description } | null
     *          ('pcm': little-endian interleaved blocks, 16-bit or as in bits / float, for QuickTime)
     *          also 'mp3', 'ac3' / 'eac3' (description: the dac3 / dec3 payload), 'flac' (STREAMINFO block)
     *   qt:    true for a QuickTime .mov (brand "qt  ")
     */
    constructor(opts) {
      this.tracks = [];
      this.qt = !!opts.qt;
      this.meta = opts.meta || null; // see readMeta()
      this.itunes = opts.itunes || null; // raw iTunes 'meta' box, written instead of meta's fields
      if (opts.video) {
        this.tracks.push({ kind: 'video', id: 1, timescale: 90000, cfg: opts.video, samples: [] });
      }
      if (opts.audio) {
        this.tracks.push({ kind: 'audio', id: this.tracks.length + 1, timescale: opts.audio.sampleRate, cfg: opts.audio, samples: [] });
      }
    }
    get video() { return this.tracks.find((t) => t.kind === 'video'); }
    get audio() { return this.tracks.find((t) => t.kind === 'audio'); }

    addVideo(data, pts, dur, key, description) {
      const t = this.video;
      if (description && !t.cfg.description) t.cfg.description = new Uint8Array(description);
      t.samples.push({ data, size: data.length, pts, dur, key });
    }
    addAudio(data, pts, dur, description) {
      const t = this.audio;
      if (description && !t.cfg.description) t.cfg.description = new Uint8Array(description);
      t.samples.push({ data, size: data.length, pts, dur, key: true });
    }
    // Sample whose bytes are fetched later (see layout()); `ref` is passed back to the caller.
    addLazy(kind, size, pts, dur, key, ref) {
      this[kind].samples.push({ data: null, size, pts, dur, key, ref });
    }

    _prepare(t) {
      // Convert seconds into integer ticks, derive decode timestamps and
      // composition offsets (handles encoders that emit B-frames).
      const ts = t.timescale;
      const s = t.samples;
      const n = s.length;
      if (t.cfg.codec === 'pcm') {
        // Uncompressed: every block holds many samples of 1 tick each (4 bytes: 16-bit stereo).
        const frames = s.map((x) => x.size / (((t.cfg.bits || 16) / 8) * t.cfg.channels));
        const dtsT = [];
        let acc = 0;
        for (const f of frames) { dtsT.push(acc); acc += f; }
        t.prep = { pcm: true, frames, ptsT: dtsT, dtsT, durT: frames, ctts: frames.map(() => 0), shift: 0, needCtts: false, mediaStart: 0, mediaDuration: acc };
        return;
      }
      const ptsT = s.map((x) => Math.round(x.pts * ts));
      const sorted = ptsT.slice().sort((a, b) => a - b);
      let shift = 0;
      for (let i = 0; i < n; i++) shift = Math.max(shift, sorted[i] - ptsT[i]);
      const dtsT = sorted.map((x) => x - shift);
      const durT = new Array(n);
      for (let i = 0; i < n; i++) {
        durT[i] = i + 1 < n ? dtsT[i + 1] - dtsT[i] : Math.max(1, Math.round(s[i].dur * ts));
      }
      const ctts = ptsT.map((p, i) => p - dtsT[i]);
      t.prep = { ptsT, dtsT, durT, ctts, shift, needCtts: ctts.some((c) => c !== 0) };
      const first = n ? sorted[0] : 0;
      t.prep.mediaStart = first; // media time of first presented sample
      t.prep.mediaDuration = n ? (sorted[n - 1] + Math.max(1, Math.round(s[s.length - 1].dur * ts))) - first : 0;
    }

    _sampleEntry(t) {
      const c = t.cfg;
      if (c.rawEntry) return c.rawEntry; // lossless passthrough
      if (t.kind === 'video' && (c.codec === 'vp9' || c.codec === 'av1')) throw new Error('MP4 here holds H.264/HEVC only');
      if (t.kind === 'video') {
        const w = new Writer();
        w.zeros(6); w.u16(1); // reserved + data_reference_index
        w.u16(0); w.u16(0); w.zeros(12);
        w.u16(c.width); w.u16(c.height);
        w.u32(0x00480000); w.u32(0x00480000); w.u32(0); w.u16(1);
        w.zeros(32); w.u16(0x18); w.i16(-1);
        const cfgBox = box(c.codec === 'hevc' ? 'hvcC' : 'avcC', c.description || new Uint8Array(0));
        w.bytes(cfgBox);
        return box(c.codec === 'hevc' ? 'hvc1' : 'avc1', w.toU8());
      }
      const w = new Writer();
      w.zeros(6); w.u16(1);
      if (c.codec === 'pcm' && (c.float || (c.bits || 16) !== 16)) {
        // Other uncompressed sound: QuickTime's version 2 description.
        const f = new Uint8Array(8);
        dv(f).setFloat64(0, c.sampleRate);
        w.u16(2); w.u16(0); w.u32(0); w.u16(3); w.u16(16); w.i16(-2); w.u16(0); w.u32(65536); w.u32(72);
        w.bytes(f); w.u32(c.channels); w.u32(0x7F000000); w.u32(c.bits); w.u32(c.float ? 1 | 8 : c.bits > 8 ? 4 | 8 : 8); w.u32((c.bits / 8) * c.channels); w.u32(1);
        return box('lpcm', w.toU8());
      }
      w.zeros(8);
      w.u16(c.channels); w.u16(16); w.u16(0); w.u16(0);
      w.u32(c.codec === 'opus' ? 48000 * 65536 : c.sampleRate > 65535 ? 0 : c.sampleRate * 65536);
      if (c.codec === 'pcm') return box('sowt', w.toU8());
      if (c.codec === 'ac3' || c.codec === 'eac3') { w.bytes(box(c.codec === 'ac3' ? 'dac3' : 'dec3', c.description)); return box(c.codec === 'ac3' ? 'ac-3' : 'ec-3', w.toU8()); }
      if (c.codec === 'flac') { w.bytes(fullBox('dfLa', 0, 0, (x) => x.bytes(c.description))); return box('fLaC', w.toU8()); }
      if (c.codec === 'opus') {
        // dOps (big-endian). Pre-skip from OpusHead if the encoder provided it.
        let preSkip = 312;
        const d = c.description;
        if (d && d.length >= 12 && td.decode(d.subarray(0, 8)) === 'OpusHead') preSkip = d[10] | (d[11] << 8);
        const o = new Writer();
        o.u8(0); o.u8(c.channels); o.u16(preSkip); o.u32(c.sampleRate); o.i16(0); o.u8(0);
        w.bytes(box('dOps', o.toU8()));
        return box('Opus', w.toU8());
      }
      // MP3 in MP4: object type 0x6B, no decoder-specific info.
      const mp3 = c.codec === 'mp3';
      const asc = mp3 ? null : c.description && c.description.length ? c.description : buildAsc(c.sampleRate, c.channels);
      const dcdW = new Writer();
      dcdW.u8(mp3 ? 0x6B : 0x40); dcdW.u8(0x15); dcdW.u24(0); dcdW.u32(c.bitrate || 128000); dcdW.u32(c.bitrate || 128000);
      if (asc) dcdW.bytes(descriptor(0x05, asc));
      const dcd = descriptor(0x04, dcdW.toU8());
      const sl = descriptor(0x06, Uint8Array.of(0x02));
      const esW = new Writer();
      esW.u16(1); esW.u8(0); esW.bytes(dcd); esW.bytes(sl);
      const es = descriptor(0x03, esW.toU8());
      const esds = fullBox('esds', 0, 0, (x) => x.bytes(es));
      w.bytes(esds);
      return box('mp4a', w.toU8());
    }

    // Creation time (seconds since 1904): the recording date if known, else now.
    _time() {
      const ms = this.meta && this.meta.utc != null ? this.meta.utc : Date.now();
      return Math.max(0, Math.min(0xffffffff, Math.round(ms / 1000) + MAC_EPOCH));
    }

    _trak(t, movieTs, chunkOffsets, chunks) {
      const p = t.prep;
      const durMovie = Math.round(p.mediaDuration / t.timescale * movieTs);
      const isV = t.kind === 'video';
      const when = this._time();
      const tkhd = fullBox('tkhd', 0, 3, (w) => {
        w.u32(when); w.u32(when); w.u32(t.id); w.u32(0); w.u32(durMovie);
        w.zeros(8); w.u16(0); w.u16(0); w.u16(isV ? 0 : 0x0100); w.u16(0);
        for (const m of (isV ? rotationMatrix(t.cfg.rotation) : MATRIX)) w.u32(m);
        w.u32(isV ? t.cfg.width * 65536 : 0); w.u32(isV ? t.cfg.height * 65536 : 0);
      });
      // Edit list so the first presented sample starts at 0.
      const elst = fullBox('elst', 0, 0, (w) => {
        w.u32(1); w.u32(durMovie); w.i32(p.shift); w.u16(1); w.u16(0);
      });
      const edts = box('edts', elst);
      const mdhd = fullBox('mdhd', 0, 0, (w) => {
        w.u32(when); w.u32(when); w.u32(t.timescale); w.u32(p.dtsT.length ? p.dtsT[p.dtsT.length - 1] + p.durT[p.durT.length - 1] - p.dtsT[0] : 0);
        w.u16(0x55c4); w.u16(0);
      });
      const hdlr = fullBox('hdlr', 0, 0, (w) => {
        w.u32(0); w.str(isV ? 'vide' : 'soun'); w.zeros(12); w.str(isV ? 'VideoHandler' : 'SoundHandler'); w.u8(0);
      });
      const mhd = isV ? fullBox('vmhd', 0, 1, (w) => { w.u16(0); w.zeros(6); }) : fullBox('smhd', 0, 0, (w) => { w.u16(0); w.u16(0); });
      const dinf = box('dinf', fullBox('dref', 0, 0, (w) => { w.u32(1); w.bytes(fullBox('url ', 0, 1, () => {})); }));
      const stsd = fullBox('stsd', 0, 0, (w) => { w.u32(1); w.bytes(this._sampleEntry(t)); });
      // stts (run-length)
      const sttsRuns = [];
      if (p.pcm) sttsRuns.push([p.mediaDuration, 1]);
      else for (const d of p.durT) {
        const last = sttsRuns[sttsRuns.length - 1];
        if (last && last[1] === d) last[0]++; else sttsRuns.push([1, d]);
      }
      const stts = fullBox('stts', 0, 0, (w) => { w.u32(sttsRuns.length); for (const [c, d] of sttsRuns) { w.u32(c); w.u32(d); } });
      const parts = [stsd, stts];
      if (isV) {
        const keys = [];
        t.samples.forEach((s, i) => { if (s.key) keys.push(i + 1); });
        parts.push(fullBox('stss', 0, 0, (w) => { w.u32(keys.length); for (const k of keys) w.u32(k); }));
      }
      if (p.needCtts) {
        const runs = [];
        for (const c of p.ctts) {
          const last = runs[runs.length - 1];
          if (last && last[1] === c) last[0]++; else runs.push([1, c]);
        }
        parts.push(fullBox('ctts', 1, 0, (w) => { w.u32(runs.length); for (const [c, o] of runs) { w.u32(c); w.i32(o); } }));
      }
      // stsc
      const stscRuns = [];
      chunks.forEach((ch, i) => {
        const last = stscRuns[stscRuns.length - 1];
        if (!last || last[1] !== ch.count) stscRuns.push([i + 1, ch.count]);
      });
      parts.push(fullBox('stsc', 0, 0, (w) => { w.u32(stscRuns.length); for (const [f, c] of stscRuns) { w.u32(f); w.u32(c); w.u32(1); } }));
      if (p.pcm) parts.push(fullBox('stsz', 0, 0, (w) => { w.u32(((t.cfg.bits || 16) / 8) * t.cfg.channels); w.u32(p.mediaDuration); }));
      else parts.push(fullBox('stsz', 0, 0, (w) => { w.u32(0); w.u32(t.samples.length); for (const s of t.samples) w.u32(s.size); }));
      parts.push(fullBox('co64', 0, 0, (w) => { w.u32(chunkOffsets.length); for (const o of chunkOffsets) w.u64(o); }));
      const stbl = box('stbl', ...parts);
      const minf = box('minf', mhd, dinf, stbl);
      const mdia = box('mdia', mdhd, hdlr, minf);
      return box('trak', tkhd, edts, mdia);
    }

    // Computes the file layout. Returns the header bytes (ftyp + moov + mdat
    // header) and the samples in the order their bytes must follow.
    // opts.external: size of a file that follows as it is; its samples lie at sample.at.
    layout(opts = {}) {
      const tracks = this.tracks.filter((t) => t.samples.length);
      for (const t of tracks) this._prepare(t);

      // Interleave: chunks of ~0.5 s per track, ordered by start time.
      const chunkList = [];
      for (const t of tracks) {
        t.chunks = [];
        let cur = null;
        const pcm = t.prep.pcm;
        t.samples.forEach((s, i) => {
          const time = t.prep.dtsT[i] / t.timescale;
          if (!cur || pcm || time - cur.time >= 0.5 || (opts.external && s.at !== cur.at + cur.size)) {
            cur = { track: t, time, at: s.at, first: i, count: 0, items: 0, size: 0 };
            t.chunks.push(cur);
            chunkList.push(cur);
          }
          cur.count += pcm ? t.prep.frames[i] : 1; // samples in the chunk (PCM: one per tick)
          cur.items++;
          cur.size += s.size;
        });
      }
      chunkList.sort((a, b) => a.time - b.time || a.track.id - b.track.id);

      const movieTs = 1000;
      const buildMoov = (offsetsFor) => {
        let dur = 0;
        for (const t of tracks) dur = Math.max(dur, Math.round(t.prep.mediaDuration / t.timescale * movieTs));
        const when = this._time();
        const mvhd = fullBox('mvhd', 0, 0, (w) => {
          w.u32(when); w.u32(when); w.u32(movieTs); w.u32(dur);
          w.u32(0x00010000); w.u16(0x0100); w.zeros(10);
          for (const m of MATRIX) w.u32(m);
          w.zeros(24); w.u32(tracks.length + 1);
        });
        const traks = tracks.map((t) => this._trak(t, movieTs, offsetsFor(t), t.chunks));
        return box('moov', mvhd, ...traks, ...(this.itunes ? [box('udta', this.itunes)] : this.meta ? metaBoxes(this.meta) : []));
      };

      const ftyp = this.qt ? box('ftyp', (() => { const w = new Writer(); w.str('qt  '); w.u32(0x200); w.str('qt  '); return w.toU8(); })())
        : !this.video ? box('ftyp', (() => { const w = new Writer(); w.str('M4A '); w.u32(0x200); w.str('M4A '); w.str('isom'); w.str('mp42'); return w.toU8(); })())
        : box('ftyp', (() => { const w = new Writer(); w.str('isom'); w.u32(0x200); w.str('isom'); w.str('iso2'); w.str(this.video && this.video.cfg.codec === 'hevc' ? 'hvc1' : 'avc1'); w.str('mp41'); return w.toU8(); })());

      // First pass to learn moov size (co64 entries are fixed-width).
      const placeholder = buildMoov((t) => new Array(t.chunks.length).fill(0));
      let mdatPayload = 0;
      for (const c of chunkList) mdatPayload += c.size;
      if (opts.external) mdatPayload = opts.external;
      const large = mdatPayload + 8 > 0xffffffff;
      const mdatHeader = large ? 16 : 8;
      let pos = ftyp.length + placeholder.length + mdatHeader;
      for (const c of chunkList) { if (opts.external) c.offset = pos + c.at; else { c.offset = pos; pos += c.size; } }
      const moov = buildMoov((t) => t.chunks.map((c) => c.offset));

      const hw = new Writer();
      if (large) { hw.u32(1); hw.str('mdat'); hw.u64(mdatPayload + 16); } else { hw.u32(mdatPayload + 8); hw.str('mdat'); }
      const header = new Uint8Array(ftyp.length + moov.length + hw.length);
      header.set(ftyp, 0); header.set(moov, ftyp.length); header.set(hw.toU8(), ftyp.length + moov.length);
      const order = [];
      for (const c of chunkList) {
        for (let i = c.first; i < c.first + c.items; i++) order.push(c.track.samples[i]);
      }
      return { header, order };
    }

    finalize() {
      const { header, order } = this.layout();
      return new Blob([header, ...order.map((s) => s.data)], { type: this.qt ? 'video/quicktime' : 'video/mp4' });
    }
  }

  /**
   * Losslessly copy the part [tIn, tOut] of a demuxed file into a new MP4,
   * streaming the bytes to `write(u8)` (nothing is held in memory). The cut
   * starts at the keyframe before tIn, so the copy may begin slightly earlier.
   * @returns {Promise<{ base: number, duration: number }>} base = source time of the copy's t=0
   */
  // opts.exactEnd: stop right after the last frame before tOut (not at the next keyframe);
  // opts.meta: metadata for the new file (see readMeta).
  async function remuxRange(d, tIn, tOut, write, onProgress = () => {}, opts = {}) {
    const v = d.video, a = d.audio;
    const vs = v.samples;
    const k0 = keyframeBefore(v, tIn);
    let k1 = vs.count;
    if (opts.exactEnd) {
      // Every frame shown before tOut, plus frames it depends on that come earlier in decode order.
      let last = k0;
      for (let i = k0; i < vs.count; i++) { if (vs.pts[i] < tOut - 1e-6) last = i; else if (vs.sync[i] && vs.pts[i] >= tOut) break; }
      k1 = last + 1;
    } else for (let i = k0 + 1; i < vs.count; i++) if (vs.sync[i] && vs.pts[i] >= tOut) { k1 = i; break; }
    let base = Infinity, end = 0;
    for (let i = k0; i < k1; i++) { base = Math.min(base, vs.pts[i]); end = Math.max(end, vs.pts[i] + vs.dur[i]); }

    const mux = new Muxer({
      video: { rawEntry: v.rawEntry, width: v.width, height: v.height, rotation: v.rotation },
      // AAC/Opus entries are rebuilt (QuickTime v1/v2 sound entries aren't valid in MP4); others are copied.
      audio: a ? (a.codec === 'aac' || a.codec === 'opus'
        ? { codec: a.codec, sampleRate: a.sampleRate, channels: a.channels, description: a.description }
        : { rawEntry: a.rawEntry, sampleRate: a.timescale, channels: a.channels }) : null,
      meta: opts.meta || null,
    });
    if (opts.exactEnd) end = Math.min(end, Math.max(tOut, base + 0.04));
    for (let i = k0; i < k1; i++) mux.addLazy('video', vs.sizes[i], vs.pts[i] - base, vs.dur[i], !!vs.sync[i], { t: 'v', i });
    if (a) {
      const as = a.samples;
      for (let i = 0; i < as.count; i++) {
        const t = as.pts[i] - base;
        if (t < -1e-6 || as.pts[i] >= end) continue;
        mux.addLazy('audio', as.sizes[i], t, as.dur[i], true, { t: 'a', i });
      }
      if (!mux.audio.samples.length) mux.tracks = mux.tracks.filter((t) => t.kind !== 'audio');
    }
    const { header, order } = mux.layout();
    const total = header.length + order.reduce((s, x) => s + x.size, 0);
    const reader = new BlobReader(d.blob);
    const BUF = 4 * 1024 * 1024;
    let buf = new Uint8Array(BUF), fill = 0, written = 0;
    const flush = async () => { if (fill) { await write(buf.slice(0, fill)); written += fill; fill = 0; onProgress(written / total); } };
    const push = async (u8) => {
      if (u8.length > BUF) { await flush(); await write(u8); written += u8.length; return; }
      if (fill + u8.length > BUF) await flush();
      buf.set(u8, fill); fill += u8.length;
    };
    await push(header);
    for (const s of order) {
      const tr = s.ref.t === 'v' ? v : a;
      await push(await reader.read(tr.samples.offsets[s.ref.i], tr.samples.sizes[s.ref.i]));
    }
    await flush();
    return { base, duration: end - base };
  }

  global.MP4 = { demux, Muxer, BlobReader, writeParts, keyframeBefore, presentationOrder, readSample, remuxRange, hevcCodecString, readMeta, parseDate, parseIso6709, formatDate, iso6709 };
})(typeof window !== 'undefined' ? window : globalThis);

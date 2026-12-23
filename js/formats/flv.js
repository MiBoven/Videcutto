/*
 * Videcutto — FLV reader and writer for Just cut it (no dependencies).
 *
 * FLV.demux reads the tag headers of a Flash Video file (classic FLV and
 * "Enhanced FLV" with HEVC / AV1 / VP9 / Opus …) and indexes the first video
 * and audio stream in the same shape as MP4.demux. FLV.remuxRange copies a
 * range of tags 1:1 into a new FLV with fresh onMetaData (duration, size and a
 * keyframe table for seeking) and the codec configuration tags in front.
 */
(function (global) {
  'use strict';

  const td = new TextDecoder('latin1');
  const utf8d = new TextDecoder('utf-8');
  const te = new TextEncoder();
  const str4 = (u8, o) => td.decode(u8.subarray(o, o + 4));
  const u24 = (u8, o) => (u8[o] << 16) | (u8[o + 1] << 8) | u8[o + 2];
  const si24 = (u8, o) => { const v = u24(u8, o); return v & 0x800000 ? v - 0x1000000 : v; };
  const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

  // --- AMF0 (script data) ------------------------------------------------------
  function amfRead(u8, p, end) {
    const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const key = () => { const n = v.getUint16(p); p += 2; const s = utf8d.decode(u8.subarray(p, p + n)); p += n; return s; };
    const props = (o) => { while (p + 3 <= end && !(u8[p] === 0 && u8[p + 1] === 0 && u8[p + 2] === 9)) { const k = key(); o[k] = val(); } p += 3; return o; };
    const val = () => {
      const t = u8[p++];
      switch (t) {
        case 0: { const x = v.getFloat64(p); p += 8; return x; }
        case 1: return u8[p++] !== 0;
        case 2: return key();
        case 3: return props({});
        case 5: case 6: return null;
        case 8: p += 4; return props({});
        case 10: { const n = v.getUint32(p); p += 4; const a = []; for (let i = 0; i < n; i++) a.push(val()); return a; }
        case 11: { const x = v.getFloat64(p); p += 10; return new Date(x); }
        case 12: { const n = v.getUint32(p); p += 4; const s = utf8d.decode(u8.subarray(p, p + n)); p += n; return s; }
        default: throw new Error('AMF type ' + t);
      }
    };
    return { value: val(), p };
  }
  function amfWrite(value, top) {
    const out = [];
    const num = (x) => { const b = new Uint8Array(9); b[0] = 0; new DataView(b.buffer).setFloat64(1, x); out.push(b); };
    const s16 = (s) => { const e = te.encode(s); const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, e.length); out.push(b, e); };
    const w = (x, isTop) => {
      if (typeof x === 'number') num(x);
      else if (typeof x === 'boolean') out.push(Uint8Array.of(1, x ? 1 : 0));
      else if (typeof x === 'string') { out.push(Uint8Array.of(2)); s16(x); }
      else if (x instanceof Date) { num(+x); out[out.length - 1][0] = 11; out.push(Uint8Array.of(0, 0)); }
      else if (Array.isArray(x)) { const b = new Uint8Array(5); b[0] = 10; new DataView(b.buffer).setUint32(1, x.length); out.push(b); for (const y of x) w(y); }
      else if (x && typeof x === 'object') {
        const keys = Object.keys(x);
        if (isTop) { const b = new Uint8Array(5); b[0] = 8; new DataView(b.buffer).setUint32(1, keys.length); out.push(b); } else out.push(Uint8Array.of(3));
        for (const k of keys) { s16(k); w(x[k]); }
        out.push(Uint8Array.of(0, 0, 9));
      } else out.push(Uint8Array.of(5));
    };
    w(value, top);
    return out;
  }
  const concat = (arr) => { const o = new Uint8Array(arr.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of arr) { o.set(x, p); p += x.length; } return o; };

  const V_IDS = { 2: 'h263', 3: 'screen', 4: 'vp6', 5: 'vp6a', 6: 'screen2', 7: 'avc', 12: 'hevc' };
  const V_FOURCC = { avc1: 'avc', hvc1: 'hevc', av01: 'av1', vp09: 'vp9', vp08: 'vp8' };
  const A_IDS = { 0: 'pcm', 1: 'adpcm', 2: 'mp3', 3: 'pcm', 4: 'nellymoser', 5: 'nellymoser', 6: 'nellymoser', 7: 'alaw', 8: 'ulaw', 10: 'aac', 11: 'speex', 14: 'mp3' };
  const A_FOURCC = { mp4a: 'aac', '.mp3': 'mp3', Opus: 'opus', fLaC: 'flac', 'ac-3': 'ac3', 'ec-3': 'eac3' };

  /**
   * @param {Blob} blob
   * @param {(f: number) => void} [onProgress]
   */
  async function demux(blob, onProgress = () => {}) {
    const R = new global.MP4.BlobReader(blob, 16 * 1024 * 1024);
    const size = blob.size;
    if (size < 13) throw new Error('Not an FLV file');
    const h = await R.read(0, 9);
    if (h[0] !== 0x46 || h[1] !== 0x4C || h[2] !== 0x56) throw new Error('Not an FLV file');
    const dataOffset = new DataView(h.buffer, h.byteOffset, 9).getUint32(5);

    const V = { off: [], size: [], dts: [], cts: [], key: [], hl: [], configs: [] };
    const A = { off: [], size: [], dts: [], hl: [], configs: [] };
    let vCodec = null, aCodec = null, aInfo = null, meta = null, metaRaw = null;
    let lastReport = 0;
    for (let pos = dataOffset + 4; pos + 11 <= size;) {
      const x = await R.read(pos, Math.min(24, size - pos));
      const type = x[0] & 0x1F, len = u24(x, 1), ts = (u24(x, 4) | (x[7] << 24)) >>> 0;
      const data = pos + 11;
      if (data + len > size) break; // cut-off file: stop at the last whole tag
      const b = x.subarray(11);
      if (x[0] & 0x20) { /* encrypted: skip */ } else if (type === 9 && len > 0) {
        const b0 = b[0];
        let frameType, pkt, hl, cts = 0, codec;
        if (b0 & 0x80) { // Enhanced FLV
          frameType = (b0 >> 4) & 7; pkt = b0 & 0x0F;
          codec = V_FOURCC[str4(b, 1)] || str4(b, 1);
          hl = 5;
          if (pkt === 1 && (codec === 'avc' || codec === 'hevc')) { cts = si24(b, 5); hl = 8; }
          if (pkt === 0 || pkt === 5) pkt = 'config'; else if (pkt === 1 || pkt === 3) pkt = 'frame'; else pkt = 'other';
        } else {
          frameType = b0 >> 4; codec = V_IDS[b0 & 0x0F] || 'unknown';
          if (codec === 'avc' || codec === 'hevc') { pkt = b[1] === 0 ? 'config' : b[1] === 1 ? 'frame' : 'other'; cts = si24(b, 2); hl = 5; } else { pkt = 'frame'; hl = 1; }
        }
        if (frameType === 5) pkt = 'other'; // command frame
        if (!vCodec && pkt !== 'other') vCodec = codec;
        if (codec === vCodec) {
          if (pkt === 'config') V.configs.push({ at: data, length: len, hl, ts, off: data });
          else if (pkt === 'frame') { V.off.push(data); V.size.push(len); V.dts.push(ts); V.cts.push(cts); V.key.push(frameType === 1 || frameType === 4 ? 1 : 0); V.hl.push(hl); }
        }
      } else if (type === 8 && len > 0) {
        const b0 = b[0], fmt = b0 >> 4;
        let pkt = 'frame', hl = 1, codec;
        if (fmt === 9) { codec = A_FOURCC[str4(b, 1)] || str4(b, 1); hl = 5; pkt = (b0 & 0x0F) === 0 ? 'config' : (b0 & 0x0F) === 1 ? 'frame' : 'other'; } else {
          codec = A_IDS[fmt] || 'unknown';
          if (fmt === 10) { hl = 2; pkt = b[1] === 0 ? 'config' : 'frame'; }
        }
        if (!aCodec && pkt !== 'other') { aCodec = codec; aInfo = { fmt, rate: [5512, 11025, 22050, 44100][(b0 >> 2) & 3], bits: (b0 >> 1) & 1 ? 16 : 8, channels: (b0 & 1) + 1 }; }
        if (codec === aCodec) {
          if (pkt === 'config') A.configs.push({ at: data, length: len, hl, ts, off: data });
          else if (pkt === 'frame') { A.off.push(data); A.size.push(len); A.dts.push(ts); A.hl.push(hl); }
        }
      } else if (type === 18 && !meta && len < 4 * 1024 * 1024) {
        try {
          const u8 = await R.readDirect(data, len);
          const name = amfRead(u8, 0, u8.length);
          if (name.value === 'onMetaData') { meta = amfRead(u8, name.p, u8.length).value; metaRaw = u8; }
        } catch (e) { /* broken metadata: ignore */ }
      }
      pos = data + len + 4;
      if (pos - lastReport > 64 * 1024 * 1024) { lastReport = pos; onProgress(pos / size); await new Promise((r) => setTimeout(r, 0)); }
    }
    if (!V.off.length) throw new Error('No video track found');
    meta = meta && typeof meta === 'object' ? meta : {};

    // Codec configuration (avcC / hvcC / AudioSpecificConfig …) of the first config tag.
    const cfgBytes = async (c) => (c ? (await R.readDirect(c.at, c.length)).slice(c.hl) : null);
    const vDesc = await cfgBytes(V.configs[0]);
    const aDesc = await cfgBytes(A.configs[0]);

    const build = (L, isVideo) => {
      const n = L.off.length;
      const dts = Float64Array.from(L.dts, (t) => t / 1000);
      const pts = isVideo ? Float64Array.from(L.dts, (t, i) => (t + L.cts[i]) / 1000) : Float64Array.from(dts);
      const order = Array.from({ length: n }, (_, i) => i).sort((p, q) => pts[p] - pts[q]);
      const dur = new Float64Array(n);
      let sum = 0, cnt = 0;
      for (let k = 0; k + 1 < n; k++) { const d = pts[order[k + 1]] - pts[order[k]]; dur[order[k]] = d; if (d > 0) { sum += d; cnt++; } }
      if (n) dur[order[n - 1]] = cnt ? sum / cnt : 0.04;
      const sync = isVideo ? Uint8Array.from(L.key) : new Uint8Array(n).fill(1);
      if (isVideo && !sync.some((k) => k)) sync[0] = 1;
      return {
        samples: { count: n, offsets: Float64Array.from(L.off), sizes: Uint32Array.from(L.size), pts, dts, dur, sync, hl: Uint8Array.from(L.hl) },
        configs: L.configs, start: n ? pts[order[0]] : 0, duration: n ? pts[order[n - 1]] + dur[order[n - 1]] : 0,
      };
    };
    const video = Object.assign(build(V, true), { id: 1, type: 'video', codec: vCodec, description: vDesc, rotation: 0 });
    if (vCodec === 'avc' && vDesc && vDesc.length > 3) video.codecString = `avc1.${hex2(vDesc[1])}${hex2(vDesc[2])}${hex2(vDesc[3])}`;
    else if (vCodec === 'hevc' && vDesc && vDesc.length > 12) video.codecString = global.MP4.hevcCodecString('hvc1', vDesc);
    video.width = video.codedWidth = Math.round(+meta.width || 0);
    video.height = video.codedHeight = Math.round(+meta.height || 0);
    video.frameRate = +meta.framerate || +meta.videoframerate || (video.samples.count / Math.max(0.001, video.duration - video.start));
    let audio = null;
    if (A.off.length) {
      audio = Object.assign(build(A, false), { id: 2, type: 'audio', codec: aCodec, description: aDesc, flvFormat: aInfo.fmt });
      audio.sampleRate = aCodec === 'aac' && aDesc && aDesc.length >= 2 ? [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350][((aDesc[0] & 7) << 1) | (aDesc[1] >> 7)] || 44100 : +meta.audiosamplerate || aInfo.rate;
      audio.channels = aCodec === 'aac' && aDesc && aDesc.length >= 2 ? ((aDesc[1] >> 3) & 0x0F) || 2 : aInfo.channels;
      audio.bits = aInfo.bits;
    }
    onProgress(1);
    return { container: 'flv', reader: R, video, audio, duration: Math.max(video.duration, audio ? audio.duration : 0), blob, meta: {}, flvMeta: meta, metaRaw };
  }

  // Tag: 11-byte header + body (lazy) + PreviousTagSize.
  function tagHead(type, len, ts) {
    const b = new Uint8Array(11);
    b[0] = type; b[1] = len >> 16; b[2] = (len >> 8) & 255; b[3] = len & 255;
    b[4] = (ts >> 16) & 255; b[5] = (ts >> 8) & 255; b[6] = ts & 255; b[7] = (ts >>> 24) & 255;
    return b;
  }
  const tail = (len) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, len + 11); return b; };
  const DROP_META = /^(duration|filesize|keyframes|lasttimestamp|lastkeyframetimestamp|lastkeyframelocation|datasize|videosize|audiosize|hasKeyframes|hasMetadata|canSeekToEnd|canseekontime|times|filepositions)$/i;

  /**
   * Losslessly copy [tIn, tOut] of a demuxed FLV into a new FLV, streaming the
   * bytes to write(u8). Same rules as the other formats: start at the keyframe
   * before tIn, end right after the last frame shown before tOut.
   */
  async function remuxRange(d, tIn, tOut, write, onProgress = () => {}) {
    const v = d.video, a = d.audio, vs = v.samples;
    const k0 = global.MP4.keyframeBefore(v, tIn);
    let last = k0;
    for (let i = k0; i < vs.count; i++) { if (vs.pts[i] < tOut - 1e-6) last = i; else if (vs.sync[i] && vs.pts[i] >= tOut) break; }
    const k1 = last + 1;
    let base = Infinity, end = 0;
    for (let i = k0; i < k1; i++) { base = Math.min(base, vs.pts[i]); end = Math.max(end, vs.pts[i] + vs.dur[i]); }
    end = Math.min(end, Math.max(tOut, base + 0.04));
    const baseDts = Math.round(vs.dts[k0] * 1000);
    const startOff = vs.offsets[k0];

    // Tags of the range in file order; the codec configuration valid at the start goes first.
    const tags = [];
    const cfgBefore = (configs) => { let c = null; for (const x of configs) if (x.off < startOff) c = x; return c || configs[0] || null; };
    const vCfg = cfgBefore(v.configs), aCfg = a ? cfgBefore(a.configs) : null;
    for (let i = k0; i < k1; i++) tags.push({ type: 9, at: vs.offsets[i], length: vs.sizes[i], ts: Math.round(vs.dts[i] * 1000) - baseDts, key: !!vs.sync[i], time: vs.pts[i] - base });
    for (const c of v.configs) if (c !== vCfg && c.off > startOff && c.off < vs.offsets[k1 - 1]) tags.push({ type: 9, at: c.at, length: c.length, ts: c.ts - baseDts });
    if (a) {
      const as = a.samples;
      for (let i = 0; i < as.count; i++) if (as.pts[i] >= base - 1e-6 && as.pts[i] < end) tags.push({ type: 8, at: as.offsets[i], length: as.sizes[i], ts: Math.round(as.dts[i] * 1000) - baseDts });
      for (const c of a.configs) if (c !== aCfg && c.off > startOff && c.off < vs.offsets[k1 - 1]) tags.push({ type: 8, at: c.at, length: c.length, ts: c.ts - baseDts });
    }
    tags.sort((x, y) => x.at - y.at);
    const hasAudio = tags.some((t) => t.type === 8);
    const head = [];
    if (vCfg) head.push({ type: 9, at: vCfg.at, length: vCfg.length, ts: 0 });
    if (aCfg && hasAudio) head.push({ type: 8, at: aCfg.at, length: aCfg.length, ts: 0 });
    const all = head.concat(tags);
    for (const t of all) t.ts = Math.max(0, t.ts);

    const keys = all.filter((t) => t.key);
    const metaFor = (fileSize, positions) => {
      const m = {};
      for (const [k, x] of Object.entries(d.flvMeta || {})) if (!DROP_META.test(k) && (typeof x === 'number' || typeof x === 'string' || typeof x === 'boolean')) m[k] = x;
      m.duration = end - base;
      m.filesize = fileSize;
      m.hasKeyframes = true;
      m.keyframes = { times: keys.map((t) => t.ts / 1000), filepositions: positions };
      return concat([...amfWrite('onMetaData'), ...amfWrite(m, true)]);
    };
    const flvHead = Uint8Array.of(0x46, 0x4C, 0x56, 1, (hasAudio ? 4 : 0) | 1, 0, 0, 0, 9, 0, 0, 0, 0);
    // Metadata has a fixed size (all numbers are 8 bytes), so positions can be computed first.
    const metaLen = metaFor(0, keys.map(() => 0)).length;
    let pos = flvHead.length + 11 + metaLen + 4;
    for (const t of all) { t.pos = pos; pos += 11 + t.length + 4; }
    const metaBody = metaFor(pos, keys.map((t) => t.pos));

    const parts = [flvHead, tagHead(18, metaBody.length, 0), metaBody, tail(metaBody.length)];
    for (const t of all) parts.push(tagHead(t.type, t.length, t.ts), { lazy: true, length: t.length, at: t.at }, tail(t.length));
    await global.MP4.writeParts(parts, d.blob, write, onProgress);
    return { base, duration: end - base };
  }

  global.FLV = { demux, remuxRange, amfRead, amfWrite };
})(typeof window !== 'undefined' ? window : globalThis);

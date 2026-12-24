/*
 * Videcutto — readers for plain sound files, for Just cut it (no dependencies).
 *
 * AudioFile.sniff(file) tells the kind of a sound file by its bytes:
 *   mp3 (also MP2) · aac (ADTS) · ac3 (also E-AC-3) · dts · flac · wav (also RF64) · aiff · ogg
 * AudioFile.demux(file, kind, onProgress) lists its sound frames — reading the
 * file once, piece by piece — in the same shape as the other demuxers
 * ({ container: 'audio', video: null, audio, audios, duration, blob, meta }).
 * M4A and Matroska / WebM sound are read by mp4.js and mkv.js.
 *
 * Also here: what is needed to write a cut of these files (fresh Xing/Info
 * header for MP3, renumbered FLAC frames, ID3 tag without old times), and
 * AudioFile.playable(d): the file with an exact index around it, so that the
 * browser finds every position (MP3 with varying bitrate, plain AAC).
 */
(function (global) {
  'use strict';

  const td = new TextDecoder('latin1');
  const te = new TextEncoder();
  const str = (u8, o, n) => td.decode(u8.subarray(o, o + n));
  const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  function concat(list) {
    const out = new Uint8Array(list.reduce((s, x) => s + x.length, 0));
    let o = 0;
    for (const x of list) { out.set(x, o); o += x.length; }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Frame headers: parse(u8 with at least 16 bytes) → { size, samples, rate, … } or null
  // ---------------------------------------------------------------------------
  const MPEG_RATES = [44100, 48000, 32000];
  const BR = {
    '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  };
  BR['2-3'] = BR['2-2'];
  function mpegFrame(b) {
    if (b[0] !== 0xFF || (b[1] & 0xE0) !== 0xE0) return null;
    const ver = (b[1] >> 3) & 3, layer = 4 - ((b[1] >> 1) & 3); // ver: 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
    const bi = b[2] >> 4, ri = (b[2] >> 2) & 3;
    if (ver === 1 || layer === 4 || bi === 0 || bi === 15 || ri === 3) return null;
    const v1 = ver === 3;
    const rate = MPEG_RATES[ri] / (v1 ? 1 : ver === 2 ? 2 : 4);
    const kbps = BR[`${v1 ? 1 : 2}-${layer}`][bi], pad = (b[2] >> 1) & 1;
    const samples = layer === 1 ? 384 : layer === 3 && !v1 ? 576 : 1152;
    const size = layer === 1 ? (Math.floor((12000 * kbps) / rate) + pad) * 4 : Math.floor((samples * 125 * kbps) / rate) + pad;
    return { size, samples, rate, channels: (b[3] >> 6) === 3 ? 1 : 2, kbps, codec: layer === 3 ? 'mp3' : 'mp2', same: `${ver}-${layer}-${ri}` };
  }

  const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  function adtsFrame(b) {
    if (b[0] !== 0xFF || (b[1] & 0xF6) !== 0xF0) return null;
    const fi = (b[2] >> 2) & 15, size = ((b[3] & 3) << 11) | (b[4] << 3) | (b[5] >> 5), head = b[1] & 1 ? 7 : 9;
    if (fi > 12 || size <= head) return null;
    const ch = ((b[2] & 1) << 2) | (b[3] >> 6), blocks = (b[6] & 3) + 1;
    return { size, samples: 1024 * blocks, rate: AAC_RATES[fi], channels: ch === 7 ? 8 : ch || 2, codec: 'aac', head, blocks, asc: Uint8Array.of((((b[2] >> 6) + 1) << 3) | (fi >> 1), ((fi & 1) << 7) | (ch << 3)), same: `${fi}-${head}` };
  }

  const AC3_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];
  const AC3_CH = [2, 1, 2, 3, 3, 4, 4, 5];
  function ac3Frame(b) {
    if (b[0] !== 0x0B || b[1] !== 0x77) return null;
    const bsid = b[5] >> 3;
    if (bsid <= 10) {
      const fscod = b[4] >> 6, code = b[4] & 63;
      if (fscod === 3 || code > 37) return null;
      const k = AC3_KBPS[code >> 1], acmod = b[6] >> 5;
      const words = fscod === 0 ? k * 2 : fscod === 1 ? Math.floor((320 * k) / 147) + (code & 1) : k * 3;
      // The LFE bit follows optional 2-bit fields.
      const skip = 3 + ((acmod & 1) && acmod !== 1 ? 2 : 0) + (acmod & 4 ? 2 : 0) + (acmod === 2 ? 2 : 0);
      const lfe = (((b[6] << 8) | b[7]) >> (15 - skip)) & 1;
      const rate = [48000, 44100, 32000][fscod];
      const box = Uint8Array.of((fscod << 6) | (bsid << 1) | ((b[5] & 7) >> 2), ((b[5] & 3) << 6) | (acmod << 3) | (lfe << 2) | (code >> 1 >> 3), ((code >> 1) & 7) << 5);
      return { size: words * 2, samples: 1536, rate: bsid > 8 ? rate >> (bsid - 8) : rate, channels: AC3_CH[acmod] + lfe, codec: 'ac3', box, same: `a${fscod}` };
    }
    if (bsid > 16) return null;
    const type = b[2] >> 6, sub = (b[2] >> 3) & 7, size = ((((b[2] & 7) << 8) | b[3]) + 1) * 2;
    if (type === 3) return null;
    const fscod = b[4] >> 6, two = (b[4] >> 4) & 3, acmod = (b[4] >> 1) & 7, lfe = b[4] & 1;
    if (fscod === 3 && two === 3) return null;
    const rate = fscod === 3 ? [24000, 22050, 16000][two] : [48000, 44100, 32000][fscod];
    const samples = 256 * (fscod === 3 ? 6 : [1, 2, 3, 6][two]);
    const kbps = Math.min(8191, Math.round((size * 8 * rate) / samples / 1000));
    const box = Uint8Array.of(kbps >> 5, (kbps & 31) << 3, (fscod << 6) | (bsid << 1), (acmod << 1) | lfe, 0);
    // Dependent and further substreams belong to the frame before them.
    return { size, samples, rate, channels: AC3_CH[acmod] + lfe, codec: 'eac3', box, attach: type === 1 || sub > 0, same: `e${rate}` };
  }

  const DTS_RATES = [0, 8000, 16000, 32000, 0, 0, 11025, 22050, 44100, 0, 0, 12000, 24000, 48000, 0, 0];
  const DTS_CH = [1, 2, 2, 2, 2, 3, 3, 4, 4, 5, 6, 6, 6, 7, 8, 8];
  function dtsFrame(b) {
    const sync = view(b).getUint32(0);
    if (sync === 0x64582025) {
      // DTS-HD extension: belongs to the core frame before it.
      const wide = (b[5] >> 5) & 1;
      const bits = (at, n) => { let v = 0; for (let i = at; i < at + n; i++) v = v * 2 + ((b[i >> 3] >> (7 - (i & 7))) & 1); return v; };
      return { size: (wide ? bits(55, 20) : bits(51, 16)) + 1, samples: 0, attach: true };
    }
    if (sync !== 0x7FFE8001) return null;
    const rate = DTS_RATES[(b[8] >> 2) & 15], size = (((b[5] & 3) << 12) | (b[6] << 4) | (b[7] >> 4)) + 1;
    if (!rate || size < 96) return null;
    const amode = ((b[7] & 15) << 2) | (b[8] >> 6), lfe = (b[10] >> 1) & 3;
    return { size, samples: ((((b[4] & 1) << 6) | (b[5] >> 2)) + 1) * 32, rate, channels: (DTS_CH[amode] || 2) + (lfe === 1 || lfe === 2 ? 1 : 0), codec: 'dts', same: `${rate}` };
  }

  const PARSERS = { mp3: mpegFrame, aac: adtsFrame, ac3: ac3Frame, dts: dtsFrame };

  // ---------------------------------------------------------------------------
  // FLAC frame header (needs up to 16 bytes); CRC-8 checked.
  // ---------------------------------------------------------------------------
  const CRC8 = Uint8Array.from({ length: 256 }, (_, i) => { let c = i; for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 255 : c << 1; return c; });
  const CRC16 = Uint16Array.from({ length: 256 }, (_, i) => { let c = i << 8; for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x8005) & 0xFFFF : (c << 1) & 0xFFFF; return c; });
  const crc8 = (u8, n) => { let c = 0; for (let i = 0; i < n; i++) c = CRC8[c ^ u8[i]]; return c; };
  const crc16 = (u8) => { let c = 0; for (let i = 0; i < u8.length; i++) c = ((c << 8) & 0xFF00) ^ CRC16[(c >> 8) ^ u8[i]]; return c; };
  function flacFrame(b) {
    if (b[0] !== 0xFF || (b[1] & 0xFE) !== 0xF8) return null;
    const bs = b[2] >> 4, sr = b[2] & 15, ch = b[3] >> 4, bps = (b[3] >> 1) & 7;
    if (!bs || sr === 15 || ch > 10 || bps === 3 || (b[3] & 1)) return null;
    let n = 0;
    if (b[4] & 0x80) { while (n < 8 && b[4] & (0x80 >> n)) n++; if (n < 2 || n > 7) return null; } else n = 1;
    let num = n === 1 ? b[4] : b[4] & (0x7F >> n);
    for (let i = 1; i < n; i++) { if ((b[4 + i] & 0xC0) !== 0x80) return null; num = num * 64 + (b[4 + i] & 63); }
    let p = 4 + n;
    const extra = p;
    let samples = bs === 1 ? 192 : bs < 6 ? 576 << (bs - 2) : 256 << (bs - 8);
    if (bs === 6) samples = b[p++] + 1; else if (bs === 7) { samples = ((b[p] << 8) | b[p + 1]) + 1; p += 2; }
    if (sr === 12) p++; else if (sr > 12) p += 2;
    if (p >= b.length || crc8(b, p) !== b[p]) return null;
    return { num, numLen: n, samples, variable: b[1] & 1, extra, head: p + 1 };
  }
  // The number of a frame (UTF-8 style, up to 36 bits).
  function flacNumber(v) {
    if (v < 0x80) return Uint8Array.of(v);
    let n = 2;
    while (n < 7 && v >= 2 ** (5 * n + 1)) n++;
    const o = new Uint8Array(n);
    for (let i = n - 1; i > 0; i--) { o[i] = 0x80 | (v % 64); v = Math.floor(v / 64); }
    o[0] = ((0xFF00 >> n) & 0xFF) | v;
    return o;
  }
  /** The same FLAC frame with another number (a cut starts at 0 again): only its header and checksums change. */
  function flacRenumber(u8, num) {
    const f = flacFrame(u8.subarray(0, 16));
    if (!f || f.num === num) return u8;
    const nb = flacNumber(num), d = nb.length - f.numLen;
    const o = new Uint8Array(u8.length + d);
    o.set(u8.subarray(0, 4)); o.set(nb, 4); o.set(u8.subarray(f.extra), 4 + nb.length);
    const h = f.head + d;
    o[h - 1] = crc8(o, h - 1);
    const c = crc16(o.subarray(0, o.length - 2));
    o[o.length - 2] = c >> 8; o[o.length - 1] = c & 255;
    return o;
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------
  const id3Size = (b) => (str(b, 0, 3) === 'ID3' && b[3] < 0xFF && !((b[6] | b[7] | b[8] | b[9]) & 0x80) ? 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]) + (b[5] & 0x10 ? 10 : 0) : 0);
  // The next place from p on where two frames follow each other (or one ends exactly at the end).
  async function findSync(R, p, end, parse, same, limit = Infinity) {
    const stop = Math.min(end, p + limit), W = 64 * 1024;
    while (p + 16 <= stop) {
      const w = (await R.read(p, Math.min(W, end - p))).slice();
      for (let i = 0; i + 16 <= w.length && p + i < stop; i++) {
        const c = w[i];
        if (c !== 0xFF && c !== 0x0B && c !== 0x7F) continue;
        const f = parse(w.subarray(i, i + 16));
        if (!f || f.attach || (same && f.same !== same)) continue;
        const q = p + i + f.size;
        if (q === end) return p + i;
        if (q + 16 > end) continue;
        const g = parse(await R.read(q, 16));
        if (g && (g.attach || g.same === f.same)) return p + i;
      }
      if (p + w.length >= end) break;
      p += w.length - 15;
    }
    return -1;
  }

  /** 'mp3', 'aac', 'ac3', 'dts', 'flac', 'wav', 'aiff', 'ogg' or null (not a sound file known here). */
  async function sniff(file) {
    if (file.size < 16) return null;
    const R = new global.MP4.BlobReader(file, 256 * 1024);
    let p = 0, b = await R.read(0, 16);
    const s = str(b, 0, 4), t = str(b, 8, 4);
    if (s === 'OggS') return 'ogg';
    if ((s === 'RIFF' || s === 'RF64' || s === 'BW64') && t === 'WAVE') return 'wav';
    if (s === 'FORM' && (t === 'AIFF' || t === 'AIFC')) return 'aiff';
    if (s === '#!AM') throw new Error('AMR files aren\'t supported');
    if (view(b).getUint32(0) === 0x3026B275) throw new Error('WMA / WMV files aren\'t supported');
    if (str(b, 4, 4) === 'ftyp' || view(b).getUint32(0) === 0x1A45DFA3 || s === 'RIFF' || s.startsWith('FLV')) return null;
    for (let n; (n = id3Size(b)) && p + n + 16 <= file.size;) { p += n; b = await R.read(p, 16); }
    if (str(b, 0, 4) === 'fLaC') return 'flac';
    // Plain frames: right here, or (files named like one) after some leading bytes.
    for (const k of ['aac', 'mp3', 'ac3', 'dts']) if (await findSync(R, p, file.size, PARSERS[k], null, 1) === p) return k;
    const ext = (/\.(\w+)$/.exec(file.name || '') || [])[1] || '';
    const k = { mp3: 'mp3', mp2: 'mp3', mpga: 'mp3', aac: 'aac', ac3: 'ac3', eac3: 'ac3', ec3: 'ac3', dts: 'dts' }[ext.toLowerCase()] || (p ? 'mp3' : null);
    return k && await findSync(R, p, file.size, PARSERS[k], null, 256 * 1024) >= 0 ? k : null;
  }

  // One sound track from its frame lists (durations in samples).
  function track(props, F, rate) {
    const n = F.off.length;
    if (!n) throw new Error('No sound found in this file');
    const pts = new Float64Array(n), dur = new Float64Array(n);
    let t = F.start || 0;
    for (let i = 0; i < n; i++) { pts[i] = t / rate; dur[i] = F.dur[i] / rate; t += F.dur[i]; }
    return {
      id: 1, type: 'audio', sampleRate: rate, timescale: rate, start: 0, duration: t / rate, ...props,
      samples: { count: n, offsets: Float64Array.from(F.off), sizes: Uint32Array.from(F.size), pts, dur, sync: new Uint8Array(n).fill(1) },
    };
  }

  // MP3, MP2, AAC (ADTS), AC-3, E-AC-3, DTS: frame after frame.
  async function readFrames(blob, R, kind, onProgress) {
    const parse = PARSERS[kind], end = blob.size, F = { off: [], size: [], dur: [] };
    let p = 0, id3 = null;
    for (;;) {
      if (p + 16 > end) break;
      const n = id3Size(await R.read(p, 16));
      if (!n) break;
      if (!id3 && p + n <= end) id3 = await R.readDirect(p, n);
      p += n;
    }
    p = await findSync(R, p, end, parse, null);
    if (p < 0) throw new Error('No sound found in this file');
    const first = parse(await R.read(p, 16));
    // MP3: the first frame may only be an index (Xing / Info / VBRI), without sound.
    if (first.codec === 'mp3' && p + first.size <= end) {
      const u8 = await R.read(p, first.size);
      if (/Xing|Info|VBRI/.test(str(u8, 4, Math.min(48, u8.length - 4)))) p += first.size;
    }
    let count = 0, channels = first.channels, blocks = 1, attached = false;
    while (p + 8 <= end) {
      let h = await R.read(p, Math.min(16, end - p));
      if (h.length < 16) h = concat([h, new Uint8Array(16 - h.length)]);
      const f = parse(h);
      if (!f || (!f.attach && f.same !== first.same)) {
        // Something else in between (or damaged): on to the next frames.
        p = await findSync(R, p + 1, end, parse, first.same);
        if (p < 0) break;
        continue;
      }
      if (p + f.size > end) break; // cut off at the end
      const k = F.off.length - 1;
      if (f.attach) {
        attached = true;
        if (k >= 0 && F.off[k] + F.size[k] === p) F.size[k] += f.size;
      } else {
        F.off.push(p); F.size.push(f.size); F.dur.push(f.samples);
        channels = Math.max(channels, f.channels); blocks = Math.max(blocks, f.blocks || 1);
      }
      p += f.size;
      if ((++count & 8191) === 0) onProgress(p / end);
    }
    const ext = first.codec, mime = { mp3: 'audio/mpeg', mp2: 'audio/mpeg', aac: 'audio/aac', ac3: 'audio/ac3', eac3: 'audio/eac3', dts: 'audio/vnd.dts' }[ext];
    const props = { codec: first.codec, channels, out: { how: ext === 'mp3' ? 'mp3' : 'raw', ext, mime } };
    if (ext === 'mp3') props.out.id3 = cutId3(id3);
    if (ext === 'aac') Object.assign(props, { adts: true, asc: first.asc, adtsHead: first.head, multi: blocks > 1 });
    if (first.box) props.ac3Box = attached ? null : first.box; // more substreams: no plain MP4 description
    return track(props, F, first.rate);
  }

  // ID3v2 tag for a cut: title, artist, picture … stay; chapters and lengths of the original go.
  function cutId3(tag) {
    if (!tag || tag[3] < 3 || tag[3] > 4 || tag[5]) return tag; // older or unusual tags: as they are
    const v4 = tag[3] === 4, v = view(tag), keep = [];
    for (let p = 10; p + 10 <= tag.length;) {
      const id = str(tag, p, 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const n = v4 ? (tag[p + 4] << 21) | (tag[p + 5] << 14) | (tag[p + 6] << 7) | tag[p + 7] : v.getUint32(p + 4);
      if (p + 10 + n > tag.length) break;
      if (!/^(CHAP|CTOC|TLEN|MLLT|ETCO|SYLT|SYTC|POSS|SEEK|ASPI)$/.test(id)) keep.push(tag.subarray(p, p + 10 + n));
      p += 10 + n;
    }
    const body = concat(keep), n = body.length;
    if (!n) return null;
    return concat([tag.subarray(0, 6), Uint8Array.of((n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127), body]);
  }

  /** Index frame for an MP3 (Xing / Info): players then know its length and find every place. head: first 4 bytes of a frame. */
  function xingFrame(head, sizes) {
    const h = head.slice(0, 4);
    h[1] |= 1; h[2] &= 0xFD; // no checksum, no padding
    const f0 = mpegFrame(h), side = (h[1] & 8) ? (f0.channels === 1 ? 17 : 32) : (f0.channels === 1 ? 9 : 17);
    let f = f0;
    for (let bi = 1; bi < 15; bi++) { h[2] = (h[2] & 0x0F) | (bi << 4); f = mpegFrame(h); if (f.size >= 4 + side + 120) break; }
    const o = new Uint8Array(f.size), v = view(o), n = sizes.length;
    let total = f.size, same = true;
    for (let i = 0; i < n; i++) { total += sizes[i]; if (Math.abs(sizes[i] - sizes[0]) > 1) same = false; }
    o.set(h);
    let p = 4 + side;
    o.set(te.encode(same ? 'Info' : 'Xing'), p); v.setUint32(p + 4, 7); v.setUint32(p + 8, n); v.setUint32(p + 12, total);
    p += 16;
    for (let k = 0, i = 0, at = f.size; k < 100; k++) {
      const want = Math.floor((k * n) / 100);
      while (i < want) at += sizes[i++];
      o[p + k] = Math.min(255, Math.floor((at * 256) / total));
    }
    return o;
  }

  async function readFlac(blob, R, onProgress) {
    let p = 0;
    const end = blob.size;
    for (let n; (n = id3Size(await R.read(p, 16)));) p += n;
    const start = p;
    p += 4;
    const blocks = [];
    let si = null;
    for (;;) {
      const h = await R.read(p, 4), type = h[0] & 127, last = h[0] & 128, len = (h[1] << 16) | (h[2] << 8) | h[3];
      if (p + 4 + len > end) throw new Error('Damaged FLAC file');
      // Padding, seek table and cue sheet don't fit a cut any more.
      if (type !== 1 && type !== 3 && type !== 5) blocks.push(await R.readDirect(p, 4 + len));
      if (type === 0) si = blocks[blocks.length - 1].subarray(4);
      p += 4 + len;
      if (last) break;
    }
    if (!si || p <= start) throw new Error('Damaged FLAC file');
    const v = view(si), rate = v.getUint32(10) >>> 12, channels = ((si[12] >> 1) & 7) + 1, bits = (((si[12] & 1) << 4) | (si[13] >> 4)) + 1;
    const minFrame = Math.max(10, (si[4] << 16) | (si[5] << 8) | si[6]);
    const F = { off: [], size: [], dur: [] };
    // Frames carry no size: look for the next header with the right checksum and number.
    const W = 4 * 1024 * 1024;
    let next = -1, maxSize = 1 << 20, tail = end;
    if (end - p > 128 && str(await R.readDirect(end - 128, 3), 0, 3) === 'TAG') tail = end - 128;
    let from = p;
    for (let at = p; at < tail;) {
      const w = await R.readDirect(at, Math.min(W, tail - at));
      const lastPart = at + w.length >= tail;
      let i = Math.max(0, from - at);
      for (;;) {
        i = w.indexOf(0xFF, i);
        if (i < 0 || (i + 16 > w.length && !lastPart)) { if (i < 0) i = w.length; break; }
        const f = (w[i + 1] & 0xFE) === 0xF8 ? flacFrame(w.subarray(i, i + 16)) : null;
        if (!f || (next >= 0 && f.num !== next)) { i++; continue; }
        const k = F.off.length - 1;
        if (k >= 0) F.size.push(at + i - F.off[k]);
        F.off.push(at + i); F.dur.push(f.samples);
        next = f.num + (f.variable ? f.samples : 1);
        maxSize = Math.max(1 << 16, f.samples * channels * ((bits >> 3) + 2) * 2);
        i += minFrame;
      }
      const k = F.off.length - 1;
      if (at + w.length - (k >= 0 ? F.off[k] : p) > maxSize + W) throw new Error('Damaged FLAC file');
      if (lastPart) break;
      from = at + i;
      at = Math.min(at + i, at + w.length); // go on right at the unfinished place
      onProgress(at / end);
    }
    if (F.off.length) F.size.push(tail - F.off[F.off.length - 1]);
    const priv = concat([te.encode('fLaC'), ...blocks]);
    return track({ codec: 'flac', channels, bits, priv, out: { how: 'flac', ext: 'flac', mime: 'audio/flac' } }, F, rate);
  }

  // Uncompressed (and other fixed-size) sound: listed in pieces of about a second.
  function pieces(props, at, size, align, perSec, rate) {
    const n = Math.floor(size / align) * align, step = Math.max(align, Math.round(perSec / align) * align);
    const F = { off: [], size: [], dur: [] };
    for (let o = 0; o < n; o += step) { const z = Math.min(step, n - o); F.off.push(at + o); F.size.push(z); F.dur.push((z / perSec) * rate); }
    return track(props, F, rate);
  }
  async function readWav(blob, R) {
    const end = blob.size;
    let p = 12, fmt = null, big = 0;
    while (p + 8 <= end) {
      const h = await R.read(p, 8), id = str(h, 0, 4);
      let len = view(h).getUint32(4, true);
      if (id === 'ds64') big = Number(view(await R.readDirect(p + 8, 16)).getBigUint64(8, true));
      if (id === 'fmt ') fmt = await R.readDirect(p + 8, Math.min(len, 1024));
      if (id === 'data') {
        if (!fmt || fmt.length < 16) break;
        if (len === 0xFFFFFFFF && big) len = big;
        // Recordings that were never finished: length 0 or too long.
        if (!len || p + 8 + len > end) len = end - p - 8;
        const v = view(fmt);
        let tag = v.getUint16(0, true);
        if (tag === 0xFFFE && fmt.length >= 26) tag = v.getUint16(24, true);
        const channels = v.getUint16(2, true), rate = v.getUint32(4, true), align = v.getUint16(12, true) || 1, bits = v.getUint16(14, true);
        const plain = tag === 1 || tag === 3;
        // ADPCM: samples per block (the bytes per second in the header are often wrong).
        const perBlock = (tag === 2 || tag === 0x11) && fmt.length >= 20 ? v.getUint16(18, true) : 0;
        const perSec = plain ? rate * align : perBlock ? (rate * align) / perBlock : v.getUint32(8, true);
        if (!rate || !perSec) break;
        const codec = { 1: 'pcm', 3: 'pcmf', 6: 'alaw', 7: 'ulaw', 2: 'adpcm', 0x11: 'adpcm', 0x55: 'mp3' }[tag] || 'unknown';
        return pieces({ codec, channels, bits: plain ? (align / channels) * 8 : bits, out: { how: 'wav', ext: 'wav', mime: 'audio/wav', fmt, align, swap: 0 } }, p + 8, len, align, perSec, rate);
      }
      p += 8 + len + (len & 1);
    }
    throw new Error('Damaged WAV file');
  }
  async function readAiff(blob, R) {
    const end = blob.size;
    let p = 12, c = null, data = null;
    while (p + 8 <= end) {
      const h = await R.read(p, 8), id = str(h, 0, 4), len = view(h).getUint32(4);
      if (id === 'COMM') c = await R.readDirect(p + 8, Math.min(len, 64));
      if (id === 'SSND') { const o = view(await R.readDirect(p + 8, 8)).getUint32(0); data = { at: p + 16 + o, size: Math.min(len - 8 - o, end - p - 16 - o) }; }
      p += 8 + len + (len & 1);
    }
    if (!c || !data) throw new Error('Damaged AIFF file');
    const v = view(c), channels = v.getUint16(0), bits = v.getUint16(6);
    // The sample rate is an 80-bit float.
    const rate = Math.round(v.getUint32(10) * 2 ** ((v.getUint16(8) & 0x7FFF) - 16383 - 31));
    const type = c.length >= 22 ? str(c, 18, 4) : 'NONE';
    const float = /^fl(32|64)$/i.test(type), little = type === 'sowt';
    if (!(type === 'NONE' || type === 'twos' || type === 'in24' || type === 'in32' || float || little)) throw new Error(`This AIFF holds compressed sound (${type.trim()}), which isn't supported`);
    const bytes = float ? +type.slice(2) / 8 : Math.ceil(bits / 8);
    if (bytes < 2) throw new Error('8-bit AIFF files aren\'t supported');
    const align = bytes * channels;
    const fmt = new Uint8Array(16), f = view(fmt);
    f.setUint16(0, float ? 3 : 1, true); f.setUint16(2, channels, true); f.setUint32(4, rate, true); f.setUint32(8, rate * align, true); f.setUint16(12, align, true); f.setUint16(14, bytes * 8, true);
    return pieces({ codec: float ? 'pcmf' : 'pcm', channels, bits: bytes * 8, out: { how: 'wav', ext: 'wav', mime: 'audio/wav', fmt, align, swap: little ? 0 : bytes } }, data.at, data.size, align, rate * align, rate);
  }

  // ---------------------------------------------------------------------------
  // Ogg: Opus, Vorbis, FLAC
  // ---------------------------------------------------------------------------
  // Block sizes of a Vorbis stream → function (first byte(s) of a packet) → its block size.
  // The modes are the last thing in the setup header, so they are read from its end.
  function vorbisBlocks(id, setup) {
    const size = [1 << (id[28] & 15), 1 << (id[28] >> 4)];
    const n = setup.length * 8;
    const bit = (i) => (setup[setup.length - 1 - (i >> 3)] >> (7 - (i & 7))) & 1; // backwards
    const bits = (i, k) => { let v = 0; for (let j = 0; j < k; j++) v = v * 2 + bit(i + j); return v; };
    let p = 0;
    while (p < n && !bit(p)) p++;
    const start = ++p; // after the framing bit
    let count = 0;
    for (let c = 0, q = start; q + 97 <= n && c < 64;) {
      if (bits(q, 8) > 63 || bits(q + 8, 16) || bits(q + 24, 16)) break;
      q += 41; c++;
      if (bits(q, 6) + 1 === c) count = c;
    }
    if (!count) throw new Error('Damaged Vorbis header');
    const long = [];
    for (let i = count - 1, q = start; i >= 0; i--, q += 41) long[i] = bit(q + 40);
    let mb = 0;
    while (count - 1 >> mb) mb++;
    return (b) => (b & 1 ? 0 : size[long[(b >> 1) & ((1 << mb) - 1)] ? 1 : 0]);
  }

  async function readOgg(blob, R, onProgress) {
    const end = blob.size;
    let p = 0, serial = null, codec = null, need = 0, sawData = false, pages = 0, lastGran = -1;
    const heads = [], F = { off: [], size: [], dur: [] }, split = new Map();
    let cur = []; // pieces [offset, length] of the packet being read
    let blockOf = null, prevBlock = 0, rate = 48000, channels = 2, bits = 0, priv = null, preSkip = 0;
    const packet = async (spans) => {
      const bytes = async () => concat(await Promise.all(spans.map(([o, l]) => R.readDirect(o, l))));
      if (heads.length < need) {
        const h = await bytes();
        heads.push(h);
        if (codec === 'flac' && heads.length === 1) need = 1 + (((h[7] << 8) | h[8]) || 1);
        if (codec === 'vorbis' && heads.length === 3) blockOf = vorbisBlocks(heads[0], h);
        return;
      }
      sawData = true;
      const size = spans.reduce((s, x) => s + x[1], 0);
      if (!size) return;
      const h = spans[0][1] >= 16 || spans.length === 1 ? await R.read(spans[0][0], Math.min(16, spans[0][1])) : await bytes();
      let dur = 0;
      if (codec === 'opus') dur = global.SoundCut.opusSamples(h);
      else if (codec === 'vorbis') { const b = blockOf(h[0]); if (!b) return; dur = prevBlock ? (prevBlock + b) / 4 : 0; prevBlock = b; } else { const f = flacFrame(h); if (!f) return; dur = f.samples; }
      if (spans.length > 1) split.set(F.off.length, spans);
      F.off.push(spans[0][0]); F.size.push(size); F.dur.push(dur);
    };
    while (p + 27 <= end) {
      const hl = Math.min(282, end - p), h = (await R.read(p, hl)).slice();
      if (str(h, 0, 4) !== 'OggS') { p++; continue; } // damaged: on to the next page
      const segs = h[26], id = view(h).getUint32(14, true), flags = h[5];
      let body = 0;
      for (let i = 0; i < segs; i++) body += h[27 + i];
      const at = p + 27 + segs;
      if (at + body > end) break;
      if (flags & 2) {
        const s = await R.read(at, Math.min(body, 40));
        const kind = str(s, 0, 8) === 'OpusHead' ? 'opus' : str(s, 1, 6) === 'vorbis' && s[0] === 1 ? 'vorbis' : str(s, 1, 4) === 'FLAC' && s[0] === 0x7F ? 'flac' : null;
        if (str(s, 1, 6) === 'theora') throw new Error('Ogg files with video aren\'t supported');
        if (kind && sawData) throw new Error('This Ogg file is several recordings in one, which isn\'t supported');
        if (str(s, 0, 5) === 'Speex') throw new Error('Speex sound isn\'t supported');
        if (kind && serial == null) {
          serial = id; codec = kind; need = { opus: 2, vorbis: 3, flac: 2 }[kind];
          if (kind === 'opus') { channels = s[9]; preSkip = s[10] | (s[11] << 8); } else if (kind === 'vorbis') { channels = s[11]; rate = view(s).getUint32(12, true); } else {
            const si = s.subarray(17); // 0x7F FLAC, version, count, "fLaC", block header
            rate = view(si.slice()).getUint32(10) >>> 12; channels = ((si[12] >> 1) & 7) + 1; bits = (((si[12] & 1) << 4) | (si[13] >> 4)) + 1;
          }
        }
      }
      if (id === serial) {
        if (!(flags & 1)) cur = [];
        let o = at, from = at;
        for (let i = 0; i < segs; i++) {
          o += h[27 + i];
          if (h[27 + i] === 255) continue;
          cur.push([from, o - from]);
          const spans = cur.filter((x, k) => x[1] || k === 0);
          cur = []; from = o;
          await packet(spans);
        }
        if (o > from) cur.push([from, o - from]);
        const g = Number(view(h).getBigInt64(6, true));
        if (g > 0 && sawData) lastGran = g;
      }
      p = at + body;
      if ((++pages & 1023) === 0) onProgress(p / end);
    }
    if (!codec) throw new Error('No Opus, Vorbis or FLAC sound found in this Ogg file');
    if (heads.length < need || !F.off.length) throw new Error('No sound found in this file');
    if (codec === 'opus') { F.start = -preSkip; priv = heads[0]; } else if (codec === 'flac') { priv = heads[0].slice(9); priv[4] |= 0x80; } else {
      const l = (n) => { const a = new Uint8Array(Math.floor(n / 255) + 1).fill(255); a[a.length - 1] = n % 255; return a; };
      priv = concat([Uint8Array.of(2), l(heads[0].length), l(heads[1].length), ...heads]); // as Matroska wants it
    }
    const t = track({ codec, channels, bits, priv, serial, description: codec === 'opus' ? priv : null, out: { how: 'ogg', ext: codec === 'opus' ? 'opus' : 'ogg', mime: 'audio/ogg', heads, preSkip } }, F, rate);
    if (/\.og[ga]$/i.test(blob.name || '')) t.out.ext = 'ogg';
    t.samples.split = split;
    // The end can lie inside the last packet.
    const total = (lastGran - preSkip) / rate;
    if (total > 0 && total < t.duration && t.duration - total < 1) t.duration = total;
    return t;
  }

  async function demux(file, kind, onProgress = () => {}) {
    const R = new global.MP4.BlobReader(file);
    const t = kind === 'flac' ? await readFlac(file, R, onProgress) : kind === 'wav' ? await readWav(file, R) : kind === 'aiff' ? await readAiff(file, R)
      : kind === 'ogg' ? await readOgg(file, R, onProgress) : await readFrames(file, R, kind, onProgress);
    onProgress(1);
    return { container: 'audio', kind, reader: R, video: null, audio: t, audios: [t], duration: t.duration, blob: file, meta: {} };
  }

  /** MP3 / plain AAC as an MP4 around the untouched file (nothing is copied): exact positions in the preview. Else null. */
  function playable(d) {
    const t = d.audio;
    if (d.container !== 'audio' || (d.kind !== 'mp3' && d.kind !== 'aac') || t.multi) return null;
    const mux = new global.MP4.Muxer({ audio: { codec: d.kind, sampleRate: t.sampleRate, channels: t.channels, description: t.asc || null } });
    const s = t.samples, hl = t.adtsHead || 0;
    for (let i = 0; i < s.count; i++) { mux.addLazy('audio', s.sizes[i] - hl, s.pts[i], s.dur[i], true, i); mux.audio.samples[i].at = s.offsets[i] + hl; }
    return new Blob([mux.layout({ external: d.blob.size }).header, d.blob], { type: 'audio/mp4' });
  }

  global.AudioFile = { sniff, demux, playable, xingFrame, flacRenumber, flacFrame, flacNumber };
})(typeof window !== 'undefined' ? window : globalThis);

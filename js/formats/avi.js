/*
 * Videcutto — AVI reader and writer for Just cut it (no dependencies).
 *
 * AVI.demux indexes the first video stream and every audio stream of an AVI file from its
 * index — OpenDML (indx → ix##), else idx1, else by scanning the movi lists —
 * in the same shape as MP4.demux, so the cut logic works the same.
 * AVI.remuxRange copies a range of chunks 1:1 into a new AVI: AVI 1.0 with
 * idx1 for old players, plus OpenDML (AVI 2.0: RIFF AVIX, indx, ix##) so the
 * result may be bigger than 1 GB. Codecs are never decoded.
 */
(function (global) {
  'use strict';

  const td = new TextDecoder('latin1');
  const te = new TextEncoder();
  const fcc = (u8, o) => td.decode(u8.subarray(o, o + 4));
  const dvOf = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  // Child chunks of a buffer: { id, list, data, size, start, end } (offsets in u8).
  function* chunks(u8, start = 0, end = u8.length) {
    const v = dvOf(u8);
    let p = start;
    while (p + 8 <= end) {
      const id = fcc(u8, p), size = v.getUint32(p + 4, true), data = p + 8;
      if (data + size > end) break;
      yield { id, list: id === 'LIST' && size >= 4 ? fcc(u8, data) : null, data, size, start: p, end: data + size };
      p = data + size + (size & 1);
    }
  }

  const VIDEO_FCC = [
    [/^(h264|x264|avc1|davc|vssh|h\.264)$/i, 'avc'],
    [/^(hevc|h265|x265|hvc1|hev1)$/i, 'hevc'],
    [/^(mjpg|avrn|ljpg|jpgl|dmb1|mjls|jpeg)$/i, 'mjpeg'],
    [/^(xvid|divx|dx50|fmp4|mp4v|3iv2|xvix|blz0|dxgm|m4s2|mp4s)$/i, 'mpeg4'],
    [/^(div3|div4|mp43|mp42|mpg4)$/i, 'msmpeg4'],
  ];
  const AUDIO_TAGS = {
    0x0001: 'pcm', 0x0003: 'pcmf', 0x0050: 'mp2', 0x0055: 'mp3', 0x2000: 'ac3', 0x2001: 'dts',
    0x00FF: 'aac', 0x1600: 'aac', 0x1601: 'aac', 0x706D: 'aac', 0x4143: 'aac',
    0x0161: 'wma', 0x0162: 'wma', 0x0002: 'adpcm', 0x0011: 'adpcm', 0x0006: 'alaw', 0x0007: 'ulaw', 0x674F: 'vorbis', 0x6750: 'vorbis',
  };
  const videoCodec = (s) => {
    for (const name of [s.fourcc, s.handler]) {
      const n = (name || '').replace(/[\0 ]+$/, '');
      for (const [re, c] of VIDEO_FCC) if (re.test(n)) return c;
    }
    return (s.fourcc || s.handler || 'unknown').replace(/[\0 ]+$/, '').toLowerCase() || 'raw';
  };

  // Without an index: is this frame a keyframe? (looks at its first bytes)
  function guessKey(codec, b) {
    if (codec === 'mjpeg' || codec === 'raw') return true;
    for (let i = 0; i + 4 < b.length; i++) {
      if (b[i] !== 0 || b[i + 1] !== 0 || b[i + 2] !== 1) continue;
      const x = b[i + 3];
      if (codec === 'avc') { const t = x & 0x1F; if (t === 5) return true; if (t === 1) return false; }
      else if (codec === 'hevc') { const t = (x >> 1) & 0x3F; if (t >= 16 && t <= 21) return true; if (t < 16) return false; }
      else if (codec === 'mpeg4') { if (x === 0xB6) return (b[i + 4] >> 6) === 0; }
    }
    if (codec === 'msmpeg4') return (b[0] & 0xC0) === 0;
    return codec !== 'avc' && codec !== 'hevc' && codec !== 'mpeg4';
  }

  /**
   * @param {Blob} blob
   * @param {(f: number) => void} [onProgress]
   */
  async function demux(blob, onProgress = () => {}) {
    const R = new global.MP4.BlobReader(blob, 8 * 1024 * 1024);
    const size = blob.size;
    if (size < 64) throw new Error('Not an AVI file');
    const h = await R.read(0, 12);
    if (fcc(h, 0) !== 'RIFF' || fcc(h, 8) !== 'AVI ') throw new Error('Not an AVI file');

    // RIFF 'AVI ' and the RIFF 'AVIX' after it (OpenDML), each with its movi list.
    const riffs = [];
    for (let p = 0; p + 12 <= size;) {
      const x = await R.read(p, 12);
      if (fcc(x, 0) !== 'RIFF') break;
      const len = dvOf(x).getUint32(4, true);
      riffs.push({ type: fcc(x, 8), data: p + 12, end: Math.min(size, p + 8 + len) });
      p += 8 + len + (len & 1);
    }
    let hdrl = null, idx1 = null;
    const movis = [];
    for (const r of riffs) {
      for (let q = r.data; q + 12 <= r.end;) {
        const x = await R.read(q, 12);
        const id = fcc(x, 0), len = dvOf(x).getUint32(4, true), list = id === 'LIST' ? fcc(x, 8) : null;
        if (list === 'hdrl' && !hdrl) hdrl = await R.readDirect(q + 12, Math.min(len - 4, r.end - q - 12));
        else if (list === 'movi') movis.push({ pos: q + 8, data: q + 12, end: Math.min(r.end, q + 8 + len) });
        else if (id === 'idx1' && r === riffs[0]) idx1 = { data: q + 8, size: Math.min(len, r.end - q - 8) };
        if (!/^[\x20-\x7E]{4}$/.test(id)) break; // garbage: stop
        q += 8 + len + (len & 1);
      }
    }
    if (!hdrl) throw new Error('No AVI header found');
    if (!movis.length) throw new Error('No AVI data found');

    let avih = null, odml = false;
    const streams = [];
    for (const c of chunks(hdrl)) {
      if (c.id === 'avih') avih = hdrl.slice(c.data, c.end);
      else if (c.list === 'odml') odml = true;
      else if (c.list === 'strl') {
        const s = { index: streams.length, raw: [] };
        for (const k of chunks(hdrl, c.data + 4, c.end)) {
          const body = hdrl.slice(k.data, k.end);
          if (k.id === 'strh') s.strh = body;
          else if (k.id === 'strf') s.strf = body;
          else if (k.id === 'indx') s.indx = body;
          else if (k.id === 'strn' || k.id === 'vprp' || k.id === 'strd') s.raw.push({ id: k.id, body });
        }
        streams.push(s);
      }
    }
    for (const s of streams) {
      if (!s.strh || s.strh.length < 48) continue;
      const v = dvOf(s.strh);
      s.type = fcc(s.strh, 0); s.handler = fcc(s.strh, 4);
      s.scale = v.getUint32(20, true) || 1; s.rate = v.getUint32(24, true) || 1;
      s.start = v.getUint32(28, true); s.sampleSize = v.getUint32(44, true);
      if (s.type === 'vids' && s.strf && s.strf.length >= 40) {
        const f = dvOf(s.strf);
        s.width = f.getInt32(4, true); s.height = Math.abs(f.getInt32(8, true));
        s.fourcc = fcc(s.strf, 16);
        s.extra = s.strf.length > 40 ? s.strf.slice(40) : null;
        s.codec = videoCodec(s);
      } else if (s.type === 'auds' && s.strf && s.strf.length >= 14) {
        const f = dvOf(s.strf);
        s.formatTag = f.getUint16(0, true); s.channels = f.getUint16(2, true); s.sampleRate = f.getUint32(4, true);
        s.avgBytes = f.getUint32(8, true); s.blockAlign = f.getUint16(12, true);
        s.bits = s.strf.length >= 16 ? f.getUint16(14, true) : 16;
        const cb = s.strf.length >= 18 ? f.getUint16(16, true) : 0;
        s.extra = cb && s.strf.length >= 18 + cb ? s.strf.slice(18, 18 + cb) : null;
        let tag = s.formatTag;
        if (tag === 0xFFFE && s.extra && s.extra.length >= 8) tag = s.extra[6] | (s.extra[7] << 8); // WAVE_FORMAT_EXTENSIBLE
        s.codec = AUDIO_TAGS[tag] || 'unknown';
      }
    }
    const vS = streams.find((s) => s.type === 'vids' && s.codec);
    // Every sound stream is indexed (Just cut it: sound only); the first one goes into a cut video.
    const auds = streams.filter((s) => s.type === 'auds' && s.codec);
    if (!vS) throw new Error('No video track found');
    const want = new Map([vS, ...auds].map((s) => [s.index, { off: [], size: [], key: [], hasKey: false }]));
    const ckStream = (ck) => (/^\d\d(dc|db|wb)$/.test(ck) ? +ck.slice(0, 2) : -1);

    // 1. OpenDML index: indx (index of indexes) → ix## (index of chunks).
    let indexed = false;
    try {
      for (const s of [vS, ...auds]) {
        if (!s || !s.indx || s.indx.length < 24) continue;
        const v = dvOf(s.indx);
        if (v.getUint16(0, true) !== 4 || s.indx[3] !== 0) continue;
        const L = want.get(s.index);
        const n = v.getUint32(4, true);
        for (let e = 0; e < n && 24 + e * 16 + 16 <= s.indx.length; e++) {
          const off = Number(v.getBigUint64(24 + e * 16, true));
          if (!off || off + 8 > size) continue;
          const ixLen = dvOf(await R.read(off, 8)).getUint32(4, true);
          const ix = await R.readDirect(off + 8, Math.min(ixLen, size - off - 8));
          const w = dvOf(ix);
          if (ix.length < 24 || w.getUint16(0, true) !== 2 || ix[3] !== 1) continue;
          const m = w.getUint32(4, true), base = Number(w.getBigUint64(12, true));
          s.suffix = s.suffix || fcc(ix, 8).slice(2);
          for (let k = 0; k < m && 24 + k * 8 + 8 <= ix.length; k++) {
            const o = w.getUint32(24 + k * 8, true), sz = w.getUint32(28 + k * 8, true);
            L.off.push(base + o); L.size.push(sz & 0x7FFFFFFF);
            const key = !(sz & 0x80000000);
            L.key.push(key ? 1 : 0); if (key) L.hasKey = true;
          }
        }
      }
      indexed = want.get(vS.index).off.length > 0;
    } catch (e) { indexed = false; }
    if (!indexed) for (const L of want.values()) { L.off = []; L.size = []; L.key = []; L.hasKey = false; }

    // 2. idx1 (covers the first RIFF only).
    let covered = indexed ? movis.length : 0;
    if (!indexed && idx1 && idx1.size >= 16) {
      const u8 = await R.readDirect(idx1.data, idx1.size);
      const v = dvOf(u8);
      // Offsets count from the 'movi' fourcc, or (some writers) from the file start.
      let base = movis[0].pos;
      for (let o = 0; o + 16 <= u8.length; o += 16) {
        const ck = fcc(u8, o);
        if (ckStream(ck) < 0) continue;
        const off = v.getUint32(o + 8, true);
        const atRel = movis[0].pos + off + 8 <= size ? fcc(await R.read(movis[0].pos + off, 4), 0) : '';
        if (atRel !== ck && off + 8 <= size && fcc(await R.read(off, 4), 0) === ck) base = 0;
        break;
      }
      for (let o = 0; o + 16 <= u8.length; o += 16) {
        const ck = fcc(u8, o), L = want.get(ckStream(ck));
        if (!L) continue;
        const s = streams[ckStream(ck)];
        s.suffix = s.suffix || ck.slice(2);
        const key = (v.getUint32(o + 4, true) & 0x10) !== 0;
        L.off.push(base + v.getUint32(o + 8, true) + 8); L.size.push(v.getUint32(o + 12, true)); L.key.push(key ? 1 : 0);
        if (key) L.hasKey = true;
      }
      if (want.get(vS.index).off.length) covered = 1;
      else for (const L of want.values()) { L.off = []; L.size = []; L.key = []; L.hasKey = false; }
    }

    // 3. Scan what no index covers (no index, or AVIX parts without OpenDML index).
    const total = movis.slice(covered).reduce((s, m) => s + (m.end - m.data), 0);
    let done = 0, lastReport = 0;
    for (const m of movis.slice(covered)) {
      for (let q = m.data; q + 8 <= m.end;) {
        const x = await R.read(q, Math.min(12, size - q));
        const id = fcc(x, 0), len = dvOf(x).getUint32(4, true);
        if (id === 'LIST') { q += 12; continue; } // 'rec ' groups: look inside
        if (!/^[\x20-\x7E]{4}$/.test(id)) break;
        const L = want.get(ckStream(id));
        if (L) {
          const s = streams[ckStream(id)];
          s.suffix = s.suffix || id.slice(2);
          L.off.push(q + 8); L.size.push(len);
          const key = s === vS ? (len > 0 && guessKey(s.codec, await R.read(q + 8, Math.min(len, 256)))) : true;
          L.key.push(key ? 1 : 0); if (key) L.hasKey = true;
        }
        q += 8 + len + (len & 1);
        done = q - m.data;
        if (done - lastReport > 64 * 1024 * 1024) { lastReport = done; onProgress(done / total); await new Promise((r) => setTimeout(r, 0)); }
      }
    }

    // An index without keyframe flags: look at the frames themselves.
    const VL = want.get(vS.index);
    if (VL.off.length && !VL.hasKey) {
      for (let i = 0; i < VL.off.length; i++) VL.key[i] = VL.size[i] > 0 && guessKey(vS.codec, await R.read(VL.off[i], Math.min(VL.size[i], 256))) ? 1 : 0;
    }

    const build = (s, isVideo) => {
      const L = s && want.get(s.index);
      if (!L || !L.off.length) return null;
      const n = L.off.length, unit = s.scale / s.rate;
      const pts = new Float64Array(n), dur = new Float64Array(n);
      const sync = Uint8Array.from(L.key);
      if (isVideo) {
        for (let i = 0; i < n; i++) { pts[i] = (s.start + i) * unit; dur[i] = unit; }
        for (let i = 0; i < n; i++) if (!L.size[i]) sync[i] = 0; // dropped frames
        if (!sync.some((k) => k)) sync[0] = 1;
      } else if (s.sampleSize > 0) {
        // Constant bitrate: time follows the bytes.
        let bytes = 0;
        for (let i = 0; i < n; i++) { pts[i] = (s.start + bytes / s.sampleSize) * unit; dur[i] = (L.size[i] / s.sampleSize) * unit; bytes += L.size[i]; }
      } else {
        for (let i = 0; i < n; i++) { pts[i] = (s.start + i) * unit; dur[i] = unit; }
      }
      const track = {
        id: s.index, type: isVideo ? 'video' : 'audio', codec: s.codec, stream: s,
        samples: { count: n, offsets: Float64Array.from(L.off), sizes: Uint32Array.from(L.size), pts, dur, sync },
        start: n ? pts[0] : 0, duration: n ? pts[n - 1] + dur[n - 1] : 0,
      };
      if (isVideo) {
        Object.assign(track, { width: s.width || 0, height: s.height || 0, codedWidth: s.width || 0, codedHeight: s.height || 0, rotation: 0, frameRate: s.rate / s.scale });
        if (s.codec === 'avc' && s.extra && s.extra[0] === 1 && s.extra.length > 6) { track.description = s.extra; track.nal = 'avcc'; }
        else if (s.codec === 'hevc' && s.extra && s.extra[0] === 1 && s.extra.length > 22) { track.description = s.extra; track.nal = 'hvcc'; }
        else track.nal = 'annexb';
      } else {
        Object.assign(track, { sampleRate: s.sampleRate || 48000, channels: s.channels || 2, bits: s.bits, blockAlign: s.blockAlign, description: s.codec === 'aac' ? s.extra : null });
        const strn = s.raw.find((r) => r.id === 'strn');
        if (strn) { const n = td.decode(strn.body).replace(/\0[\s\S]*$/, '').trim(); if (n) track.name = n; }
      }
      return track;
    };
    const video = build(vS, true), audios = auds.map((s) => build(s, false)).filter(Boolean), audio = audios[0] || null;
    if (!video) throw new Error('No video frames found');
    onProgress(1);
    return { container: 'avi', reader: R, video, audio, audios, duration: Math.max(video.duration, audio ? audio.duration : 0), blob, meta: {}, avih, odml };
  }

  // --- Writer ----------------------------------------------------------------
  const u32 = (a, o, v) => dvOf(a).setUint32(o, v >>> 0, true);
  const u16 = (a, o, v) => dvOf(a).setUint16(o, v, true);
  function chunk(id, body) {
    const out = new Uint8Array(8 + body.length + (body.length & 1));
    out.set(te.encode(id), 0); u32(out, 4, body.length); out.set(body, 8);
    return out;
  }
  const concat = (arr) => { const out = new Uint8Array(arr.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of arr) { out.set(x, o); o += x.length; } return out; };
  const list = (type, ...kids) => chunk('LIST', concat([te.encode(type), ...kids]));


  /**
   * Writes an AVI from items in file order: { s: 0|1 (output stream), length, part, key, t }.
   * streams: [{ src (source stream), frames|units, start }] — returns the parts.
   */
  function buildAvi(d, outStreams, items) {
    const ck = outStreams.map((o, i) => String(i).padStart(2, '0') + (o.src.type === 'vids' ? (o.src.suffix === 'db' ? 'db' : 'dc') : 'wb'));
    // Segments (RIFF AVI, then RIFF AVIX …)
    const segs = [];
    let cur = null;
    for (const it of items) {
      const sz = 8 + it.length + (it.length & 1);
      if (!cur || (cur.bytes + sz > api.segLimit && cur.items.length)) { cur = { items: [], bytes: 0 }; segs.push(cur); }
      cur.items.push(it); cur.bytes += sz;
    }
    if (!segs.length) segs.push({ items: [], bytes: 0 });
    const units = (o, its) => its.reduce((s, it) => s + (o.src.type === 'auds' && o.src.sampleSize > 0 ? it.length / o.src.sampleSize : 1), 0);
    const videoIdx = outStreams.findIndex((o) => o.src.type === 'vids');
    const maxChunk = (i) => items.reduce((m, it) => (it.s === i ? Math.max(m, it.length) : m), 0);

    const makeHdrl = (ixPos) => {
      const av = new Uint8Array(56);
      if (d.avih && d.avih.length >= 56) av.set(d.avih.subarray(0, 56));
      const v0 = outStreams[videoIdx].src;
      u32(av, 0, Math.round(1e6 * v0.scale / v0.rate));
      u32(av, 12, (dvOf(av).getUint32(12, true) | 0x10 | 0x100) & ~0x20); // HASINDEX, ISINTERLEAVED
      u32(av, 16, segs[0].items.filter((it) => it.s === videoIdx).length);
      u32(av, 20, 0); u32(av, 24, outStreams.length);
      u32(av, 28, Math.max(...outStreams.map((o, i) => maxChunk(i))) + 8);
      u32(av, 32, v0.width || 0); u32(av, 36, v0.height || 0);
      const strls = outStreams.map((o, i) => {
        const sh = new Uint8Array(Math.max(56, o.src.strh.length));
        sh.set(o.src.strh);
        u32(sh, 28, o.start || 0);
        u32(sh, 32, Math.round(units(o, items.filter((it) => it.s === i))));
        u32(sh, 36, maxChunk(i));
        // indx: one entry per segment, pointing at its ix## chunk.
        const ix = new Uint8Array(24 + 16 * segs.length);
        u16(ix, 0, 4); ix[2] = 0; ix[3] = 0; u32(ix, 4, segs.length); ix.set(te.encode(ck[i]), 8);
        segs.forEach((g, k) => {
          const its = g.items.filter((it) => it.s === i);
          dvOf(ix).setBigUint64(24 + k * 16, BigInt(ixPos ? ixPos[k][i] : 0), true);
          u32(ix, 32 + k * 16, 8 + 24 + 8 * its.length);
          u32(ix, 36 + k * 16, Math.round(units(o, its)));
        });
        const kids = [chunk('strh', sh), chunk('strf', o.src.strf)];
        for (const r of o.src.raw) if (r.id === 'strd') kids.push(chunk('strd', r.body));
        kids.push(chunk('indx', ix));
        for (const r of o.src.raw) if (r.id !== 'strd') kids.push(chunk(r.id, r.body));
        return list('strl', ...kids);
      });
      const dmlh = new Uint8Array(248);
      u32(dmlh, 0, items.filter((it) => it.s === videoIdx).length);
      return list('hdrl', chunk('avih', av), ...strls, list('odml', chunk('dmlh', dmlh)));
    };

    // Layout pass: positions of every chunk, ix## and idx1.
    const hdrlLen = makeHdrl(null).length;
    let pos = 0;
    const layout = segs.map((g, k) => {
      const L = { riff: pos };
      pos += 12;
      if (k === 0) pos += hdrlLen;
      L.movi = pos; pos += 12;
      for (const it of g.items) { it.pos = pos; pos += 8 + it.length + (it.length & 1); }
      L.ix = outStreams.map((o, i) => { const p = pos; pos += 8 + 24 + 8 * g.items.filter((it) => it.s === i).length; return p; });
      L.moviEnd = pos;
      if (k === 0) pos += 8 + 16 * g.items.length;
      L.end = pos;
      return L;
    });
    const hdrl = makeHdrl(layout.map((L) => L.ix));

    const parts = [];
    segs.forEach((g, k) => {
      const L = layout[k];
      const rh = new Uint8Array(12);
      rh.set(te.encode('RIFF'), 0); u32(rh, 4, L.end - L.riff - 8); rh.set(te.encode(k === 0 ? 'AVI ' : 'AVIX'), 8);
      parts.push(rh);
      if (k === 0) parts.push(hdrl);
      const mh = new Uint8Array(12);
      mh.set(te.encode('LIST'), 0); u32(mh, 4, L.moviEnd - L.movi - 8); mh.set(te.encode('movi'), 8);
      parts.push(mh);
      for (const it of g.items) {
        const ch = new Uint8Array(8);
        ch.set(te.encode(ck[it.s]), 0); u32(ch, 4, it.length);
        parts.push(ch);
        if (it.length) parts.push(it.part);
        if (it.length & 1) parts.push(new Uint8Array(1));
      }
      outStreams.forEach((o, i) => {
        const its = g.items.filter((it) => it.s === i);
        const ix = new Uint8Array(24 + 8 * its.length);
        u16(ix, 0, 2); ix[2] = 0; ix[3] = 1; u32(ix, 4, its.length); ix.set(te.encode(ck[i]), 8);
        dvOf(ix).setBigUint64(12, BigInt(L.movi), true);
        its.forEach((it, j) => { u32(ix, 24 + j * 8, it.pos + 8 - L.movi); u32(ix, 28 + j * 8, (it.length & 0x7FFFFFFF) | (it.key ? 0 : 0x80000000)); });
        parts.push(chunk('ix' + String(i).padStart(2, '0'), ix));
      });
      if (k === 0) {
        const idx = new Uint8Array(16 * g.items.length);
        g.items.forEach((it, j) => {
          idx.set(te.encode(ck[it.s]), j * 16);
          u32(idx, j * 16 + 4, it.key ? 0x10 : 0);
          u32(idx, j * 16 + 8, it.pos - (L.movi + 8));
          u32(idx, j * 16 + 12, it.length);
        });
        parts.push(chunk('idx1', idx));
      }
    });
    return parts;
  }

  /**
   * Losslessly copy [tIn, tOut] of a demuxed AVI into a new AVI, streaming the
   * bytes to write(u8). Starts at the keyframe before tIn, ends right after the
   * last frame before tOut. Uncompressed sound is cut to the sample; other sound
   * starts with its first chunk after the cut and is delayed to match (dwStart).
   */
  async function remuxRange(d, tIn, tOut, write, onProgress = () => {}) {
    const v = d.video, a = d.audio, vs = v.samples;
    const k0 = global.MP4.keyframeBefore(v, tIn);
    let k1 = k0 + 1;
    while (k1 < vs.count && vs.pts[k1] < tOut - 1e-6) k1++;
    const base = vs.pts[k0];
    const end = vs.pts[k1 - 1] + vs.dur[k1 - 1];
    const items = [];
    for (let i = k0; i < k1; i++) items.push({ s: 0, length: vs.sizes[i], part: { lazy: true, length: vs.sizes[i], ref: { t: v, i } }, key: !!vs.sync[i], t: vs.pts[i] - base });
    const outStreams = [{ src: v.stream, start: 0 }];
    if (a) {
      const as = a.samples, src = a.stream;
      const pcm = (a.codec === 'pcm' || a.codec === 'pcmf') && src.sampleSize > 0 && a.blockAlign > 0;
      const aud = [];
      let first = null;
      for (let i = 0; i < as.count; i++) {
        let s0 = as.pts[i], len = as.sizes[i], at = as.offsets[i];
        const e0 = s0 + as.dur[i];
        if (pcm) {
          // Cut uncompressed sound to the exact sample (block) at both ends.
          if (e0 <= base + 1e-9 || s0 >= end) continue;
          const bps = len / Math.max(1e-9, as.dur[i]);
          const skip = s0 < base ? Math.round(((base - s0) * bps) / a.blockAlign) * a.blockAlign : 0;
          const cutEnd = e0 > end ? Math.round(((e0 - end) * bps) / a.blockAlign) * a.blockAlign : 0;
          at += skip; len -= skip + cutEnd; s0 = Math.max(s0, base);
          if (len <= 0) continue;
        } else if (s0 < base - 1e-6 || s0 >= end) continue;
        if (first == null) first = s0;
        aud.push({ s: 1, length: len, part: { lazy: true, length: len, at }, key: true, t: s0 - base });
      }
      if (aud.length) {
        const delay = Math.max(0, first - base);
        outStreams.push({ src, start: Math.round((delay * src.rate) / src.scale) });
        // Interleave by time; video first on ties.
        const all = [];
        for (let i = 0, j = 0; i < items.length || j < aud.length;) {
          if (j >= aud.length || (i < items.length && items[i].t <= aud[j].t)) all.push(items[i++]); else all.push(aud[j++]);
        }
        items.length = 0; items.push(...all);
      }
    }
    const parts = buildAvi(d, outStreams, items);
    await global.MP4.writeParts(parts, d.blob, write, onProgress);
    return { base, duration: end - base };
  }

  // segLimit: data per RIFF — below 1 GiB for old players (changeable for tests).
  const api = { demux, remuxRange, guessKey, segLimit: 1000 * 1024 * 1024 };
  global.AVI = api;
})(typeof window !== 'undefined' ? window : globalThis);

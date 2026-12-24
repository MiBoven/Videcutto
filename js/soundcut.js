/*
 * Videcutto — Just cut it, sound only (no dependencies).
 *
 * SoundCut.list(d) lists the sound tracks of a demuxed MP4/MOV, MKV/WebM, AVI
 * or FLV file and how each one is saved on its own — always without re-encoding:
 *   AAC → M4A · MP3, MP2, AC-3, E-AC-3, DTS, TrueHD → the plain stream (.mp3 …)
 *   Opus → Ogg Opus (.opus) · FLAC → .flac · PCM, A-law, µ-law (and all AVI sound) → WAV
 *   anything else stays in its container: Matroska audio (.mka / .webm) or MOV.
 * Plain sound files (see formats/audio.js) keep their format. Files without video
 * can also be saved as a video with a black picture (entry.video, see videoPlan):
 *   MP4 where it can hold the sound, MOV for PCM, else MKV.
 * SoundCut.write(d, entry, tIn, tOut, write, onProgress) copies [tIn, tOut] of
 * one track, streaming the bytes to write(u8). Sound has no keyframes, so the
 * cut is exact to the sound frame (PCM: to the sample).
 */
(function (global) {
  'use strict';

  const td = new TextDecoder('latin1');
  const te = new TextEncoder();

  const NAMES = {
    aac: 'AAC', mp3: 'MP3', mp2: 'MP2', ac3: 'AC-3', eac3: 'E-AC-3', dts: 'DTS', truehd: 'TrueHD', opus: 'Opus', vorbis: 'Vorbis',
    flac: 'FLAC', pcm: 'PCM', 'pcm-be': 'PCM', pcmf: 'PCM (float)', alaw: 'A-law', ulaw: 'µ-law', adpcm: 'ADPCM', wma: 'WMA', alac: 'ALAC',
    nellymoser: 'Nellymoser', speex: 'Speex',
  };
  // Codecs whose frames, simply put one after the other, are a playable file.
  const RAW = { mp3: ['mp3', 'audio/mpeg'], mp2: ['mp2', 'audio/mpeg'], ac3: ['ac3', 'audio/ac3'], eac3: ['eac3', 'audio/eac3'], dts: ['dts', 'audio/vnd.dts'], truehd: ['thd', 'audio/vnd.dolby.mlp'] };
  const PCM = new Set(['pcm', 'pcm-be', 'pcmf']);

  // One name per codec, whichever container it came from.
  function kindOf(t) {
    const id = (t.codecId || '').toUpperCase(), c = (t.codec || '').toLowerCase(), f = t.format || '';
    if (c === 'aac' || id.startsWith('A_AAC')) return 'aac';
    if (c === 'mp3' || id === 'A_MPEG/L3') return 'mp3';
    if (c === 'mp2' || id === 'A_MPEG/L2' || id === 'A_MPEG/L1') return 'mp2';
    if (c === 'eac3' || id === 'A_EAC3' || f === 'ec-3') return 'eac3';
    if (c === 'ac3' || id.startsWith('A_AC3') || f === 'ac-3') return 'ac3';
    if (c === 'dts' || id.startsWith('A_DTS')) return 'dts';
    if (id === 'A_TRUEHD') return 'truehd';
    if (c === 'opus' || id === 'A_OPUS') return 'opus';
    if (c === 'flac' || id === 'A_FLAC' || f === 'fLaC') return 'flac';
    if (c === 'vorbis' || id === 'A_VORBIS') return 'vorbis';
    if (id === 'A_ALAC' || f === 'alac') return 'alac';
    if (c === 'pcm' || id === 'A_PCM/INT/LIT') return 'pcm';
    if (id === 'A_PCM/INT/BIG') return 'pcm-be';
    if (c === 'pcmf' || id === 'A_PCM/FLOAT/IEEE') return 'pcmf';
    return c === 'unsupported' ? (f || 'unknown').trim().toLowerCase() : c || 'unknown';
  }

  // Payload of a box (after its 8-byte head) somewhere inside an MP4 sample entry.
  function subBox(entry, type) {
    if (!entry) return null;
    for (let i = 4; i + 4 <= entry.length; i++) {
      if (td.decode(entry.subarray(i, i + 4)) !== type) continue;
      const size = new DataView(entry.buffer, entry.byteOffset + i - 4, 4).getUint32(0);
      if (size >= 8 && i - 4 + size <= entry.length) return entry.subarray(i + 4, i - 4 + size);
    }
    return null;
  }

  // OpusHead (RFC 7845) from Matroska / FLV codec data or MP4's dOps box.
  function opusHead(t) {
    const d = t.description || t.priv;
    if (d && d.length >= 19 && td.decode(d.subarray(0, 8)) === 'OpusHead') return d;
    const o = subBox(t.rawEntry, 'dOps');
    const h = new Uint8Array(o && o.length >= 11 ? 8 + o.length : 19);
    h.set(te.encode('OpusHead'));
    h[8] = 1;
    if (o && o.length >= 11) {
      // dOps is big-endian, OpusHead little-endian.
      h[9] = o[1]; h[10] = o[3]; h[11] = o[2];
      h[12] = o[7]; h[13] = o[6]; h[14] = o[5]; h[15] = o[4];
      h[16] = o[9]; h[17] = o[8];
      h.set(o.subarray(10), 18);
    } else {
      const v = new DataView(h.buffer);
      h[9] = t.channels || 2; v.setUint16(10, 312, true); v.setUint32(12, t.sampleRate || 48000, true);
    }
    return h;
  }
  // Samples (at 48 kHz) in one Opus packet, from its TOC byte.
  function opusSamples(p) {
    if (!p.length) return 0;
    const cfg = p[0] >> 3, c = p[0] & 3;
    const fs = cfg < 12 ? [480, 960, 1920, 2880][cfg & 3] : cfg < 16 ? [480, 960][cfg & 1] : [120, 240, 480, 960][cfg & 3];
    return fs * (c === 0 ? 1 : c < 3 ? 2 : p.length > 1 ? p[1] & 0x3F : 0);
  }

  // "fLaC" + metadata blocks, from Matroska's CodecPrivate or MP4's dfLa box. The
  // length and checksum in STREAMINFO would be wrong for a cut: set to "unknown";
  // a seek table would point to the wrong places: dropped.
  function flacHeader(t) {
    let h = null;
    const d = t.priv || t.description;
    if (d && d.length > 8 && td.decode(d.subarray(0, 4)) === 'fLaC') h = d;
    else {
      const b = subBox(t.rawEntry, 'dfLa');
      if (b && b.length > 8) { h = new Uint8Array(b.length); h.set(te.encode('fLaC')); h.set(b.subarray(4), 4); }
    }
    if (!h) return null;
    const blocks = [];
    for (let p = 4; p + 4 <= h.length;) {
      const type = h[p] & 0x7F, last = h[p] & 0x80, len = (h[p + 1] << 16) | (h[p + 2] << 8) | h[p + 3];
      if (p + 4 + len > h.length) break;
      if (type !== 3) blocks.push(h.slice(p, p + 4 + len));
      p += 4 + len;
      if (last) break;
    }
    if (!blocks.length || (blocks[0][0] & 0x7F) !== 0 || blocks[0].length < 38) return null;
    const si = blocks[0];
    si[4 + 13] &= 0xF0; si.fill(0, 4 + 14, 4 + 34);
    blocks.forEach((b, i) => { b[0] = (b[0] & 0x7F) | (i === blocks.length - 1 ? 0x80 : 0); });
    return concat([te.encode('fLaC'), ...blocks]);
  }

  function concat(list) {
    const out = new Uint8Array(list.reduce((s, x) => s + x.length, 0));
    let o = 0;
    for (const x of list) { out.set(x, o); o += x.length; }
    return out;
  }

  // WAVE format chunk: AVI's own (any codec), else plain PCM / float / A-law / µ-law.
  function wavFmt(t, k) {
    if (t.stream && t.stream.strf && t.stream.strf.length >= 16) return t.stream.strf;
    let tag = 1, bits = t.bits || 16;
    if (k === 'pcmf') { tag = 3; bits = t.bits || 32; } else if (k === 'alaw') { tag = 6; bits = 8; } else if (k === 'ulaw') { tag = 7; bits = 8; }
    const ch = t.channels || 2, rate = t.sampleRate || 48000, align = (ch * bits) >> 3;
    const f = new Uint8Array(16), v = new DataView(f.buffer);
    v.setUint16(0, tag, true); v.setUint16(2, ch, true); v.setUint32(4, rate, true); v.setUint32(8, rate * align, true); v.setUint16(12, align, true); v.setUint16(14, bits, true);
    return f;
  }

  /** How a track is saved: { how, ext, mime, … } or null (no file of its own possible). */
  function plan(d, t) {
    const k = kindOf(t), c = d.container || 'mp4';
    const keep = c === 'mkv' ? { how: 'mka', ext: d.webm ? 'webm' : 'mka', mime: d.webm ? 'audio/webm' : 'audio/x-matroska' }
      : c === 'mp4' ? (k === 'alac' ? { how: 'mp4', ext: 'm4a', mime: 'audio/mp4' } : { how: 'mp4', ext: 'mov', mime: 'video/quicktime', qt: true })
        : null;
    // Matroska blocks packed with zlib & co. (or encrypted) are only copied as they are.
    if (t.comp && (t.comp.encrypted || t.comp.algo !== 3)) return keep;
    if (c === 'audio') return t.out;
    if (k === 'aac') return t.adts ? { how: 'raw', ext: 'aac', mime: 'audio/aac' } : { how: 'm4a', ext: 'm4a', mime: 'audio/mp4' };
    if (RAW[k]) return { how: 'raw', ext: RAW[k][0], mime: RAW[k][1] };
    if (k === 'opus') return { how: 'opus', ext: 'opus', mime: 'audio/ogg' };
    if (k === 'flac') { const head = flacHeader(t); return head ? { how: 'raw', ext: 'flac', mime: 'audio/flac', head } : keep; }
    const pcm = PCM.has(k);
    if ((c === 'avi' && t.stream && t.stream.strf) || ((pcm || k === 'alaw' || k === 'ulaw') && c !== 'mp4')) {
      const fmt = wavFmt(t, k);
      const align = pcm ? new DataView(fmt.buffer, fmt.byteOffset).getUint16(12, true) : 0;
      return { how: 'wav', ext: 'wav', mime: 'audio/wav', fmt, align, swap: k === 'pcm-be' ? (t.bits || 16) >> 3 : 0 };
    }
    return keep;
  }

  /** How a sound track is saved as a video with a black picture: { how: 'black', ext, mime, … } or null. */
  function videoPlan(d, t) {
    const k = kindOf(t), as = (ext, audio, more) => ({ how: 'black', ext, mime: { mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska' }[ext], audio, ...more });
    if (t.comp && (t.comp.encrypted || t.comp.algo !== 3)) return null;
    const base = { sampleRate: t.sampleRate || 48000, channels: t.channels || 2 };
    const raw = d.container === 'mkv' && t.raw ? as('mkv', { raw: t.raw, n: 2 }, { asIs: true }) : null;
    const desc = t.description && t.description.length ? t.description : t.asc || null;
    if (k === 'aac') return t.multi ? null : desc || !t.adts ? as('mp4', { ...base, codec: 'aac', description: desc }) : raw;
    if (k === 'mp3' || k === 'mp2') return as('mp4', { ...base, codec: 'mp3' });
    if ((d.container || 'mp4') === 'mp4') return t.rawEntry && k !== 'opus' ? as('mp4', { rawEntry: t.rawEntry, sampleRate: t.timescale, channels: t.channels }) : k === 'opus' && base.channels <= 2 ? as('mp4', { ...base, codec: 'opus', description: opusHead(t) }) : null;
    if ((k === 'ac3' || k === 'eac3') && t.ac3Box) return as('mp4', { ...base, codec: k, description: t.ac3Box });
    if (k === 'opus' && base.channels <= 2) return as('mp4', { ...base, codec: 'opus', description: opusHead(t) });
    if (k === 'flac') {
      const h = flacHeader(t);
      if (h) { const si = h.slice(4, 42); si[0] = 0x80; return as('mp4', { ...base, codec: 'flac', description: si }); }
    }
    if (PCM.has(k)) {
      const o = t.out || plan(d, t);
      const bits = o && o.align ? (o.align / base.channels) * 8 : 0;
      return o && o.how === 'wav' && bits % 8 === 0 ? as('mov', { ...base, codec: 'pcm', bits, float: k === 'pcmf' }, { align: o.align, swap: o.swap }) : raw;
    }
    if (raw) return raw;
    const id = { opus: 'A_OPUS', vorbis: 'A_VORBIS', ac3: 'A_AC3', eac3: 'A_EAC3', dts: 'A_DTS' }[k];
    return id ? as('mkv', { ...base, codecId: id, priv: t.priv || null }) : null;
  }

  const LANG = (() => { try { return new Intl.DisplayNames(['en'], { type: 'language' }); } catch (e) { return null; } })();
  function langName(code) {
    if (!code || code === 'und') return '';
    try { const n = LANG && LANG.of(code); if (n && n !== code) return n; } catch (e) { /* not a known code */ }
    return code;
  }
  const chName = (n) => (n === 1 ? 'mono' : n === 2 ? 'stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : n ? `${n} ch` : '');

  /**
   * The sound tracks of a demuxed file: [{ key, n, track, codec, lang, langName,
   * name, channels, sampleRate, isDefault, plan, bps }] — bps: bits per second, if known.
   */
  async function list(d) {
    const tracks = d.soundTracks || d.audios || (d.audio ? [d.audio] : []);
    const out = [];
    for (const t of tracks) {
      // The blocks themselves: Matroska lists its tracks apart from the indexed blocks.
      const real = d.container === 'mkv' ? [d.audio, ...(d.others || [])].find((x) => x && x.id === t.id) || null : t;
      const s = real && real.samples;
      const k = kindOf(t);
      if (k === 'aac' && !(t.description && t.description.length) && s && s.count) {
        // AAC without its config: most likely ADTS frames (they carry it themselves).
        const off = s.offsets[0] + (s.hl ? s.hl[0] : 0);
        const b = new Uint8Array(await d.blob.slice(off, off + 2).arrayBuffer());
        t.adts = b[0] === 0xFF && (b[1] & 0xF6) === 0xF0;
      }
      let bps = 0;
      if (s && s.count) {
        let bytes = 0;
        for (let i = 0; i < s.count; i++) bytes += s.sizes[i];
        bps = (bytes * 8) / Math.max(0.1, real.duration - real.start);
      }
      const n = out.length + 1;
      out.push({
        key: `s${t.id}-${n}`, n, track: t, kind: k, codec: NAMES[k] || k.toUpperCase(), lang: t.lang || '', langName: langName(t.lang),
        name: t.name || '', channels: t.channels || 0, chName: chName(t.channels), sampleRate: t.sampleRate || 0, isDefault: t.isDefault !== false,
        plan: plan(d, t), video: d.video ? null : videoPlan(d, real || t), bps,
      });
    }
    return out;
  }

  // The track with its blocks for [tIn, tOut]: Matroska files opened via their
  // Cues are indexed just for the part (shared by all tracks of one part via cache).
  async function load(d, t, tIn, tOut, cache, onProgress) {
    if (d.container !== 'mkv') return t;
    let idx = d;
    if (d.sparse) {
      idx = cache && cache.idx;
      if (!idx) { idx = await global.MKV.indexRange(d, tIn, tOut, onProgress); if (cache) cache.idx = idx; }
    }
    const found = [idx.audio, ...(idx.others || [])].find((x) => x && x.id === t.id);
    if (!found || !found.samples.count) throw new Error('This sound track has no sound in this part');
    return found;
  }

  // Reads many small pieces of a file: neighbours (up to 256 KB apart, 8 MB at most)
  // are fetched in one go, so only the sound — not the video between it — is read.
  function reader(blob, offs, lens) {
    const n = offs.length, spanOf = new Int32Array(n), spans = [];
    for (let i = 0; i < n; i++) {
      const o = offs[i], e = o + lens[i], cur = spans[spans.length - 1];
      if (cur && o >= cur.s && o - cur.e <= 256 * 1024 && e - cur.s <= 8 * 1024 * 1024) cur.e = Math.max(cur.e, e);
      else spans.push({ s: o, e });
      spanOf[i] = spans.length - 1;
    }
    let at = -1, buf = null;
    return async (i) => {
      const k = spanOf[i];
      if (k !== at) { buf = new Uint8Array(await blob.slice(spans[k].s, spans[k].e).arrayBuffer()); at = k; }
      const o = offs[i] - spans[k].s;
      return buf.subarray(o, o + lens[i]);
    };
  }

  // Matroska lacing (several frames in one block): { head, sizes }.
  function unlace(u8, lacing) {
    const n = u8[0] + 1, sizes = [];
    let p = 1;
    if (lacing === 2) { const each = Math.floor((u8.length - 1) / n); for (let k = 0; k < n; k++) sizes.push(each); return { head: 1, sizes }; }
    if (n > 1 && lacing === 1) {
      for (let k = 0; k < n - 1; k++) { let v = 0, b; do { b = u8[p++]; v += b; } while (b === 255 && p < u8.length); sizes.push(v); }
    } else if (n > 1) {
      const rd = () => {
        const b = u8[p];
        let len = 1;
        while (len <= 8 && !(b & (0x80 >> (len - 1)))) len++;
        let v = b & (0xFF >> len);
        for (let i = 1; i < len; i++) v = v * 256 + u8[p + i];
        p += len;
        return { v, len };
      };
      let prev = rd().v;
      sizes.push(prev);
      for (let k = 1; k < n - 1; k++) { const r = rd(); prev += r.v - (2 ** (7 * r.len - 1) - 1); sizes.push(prev); }
    }
    sizes.push(u8.length - p - sizes.reduce((x, y) => x + y, 0));
    if (sizes.some((z) => z < 0)) throw new Error('Broken laced block');
    return { head: p, sizes };
  }

  // The frames of [tIn, tOut]: { off, size, pts, dur } arrays (file positions of the bare frames).
  async function frameList(d, t, tIn, tOut, p) {
    const s = t.samples;
    const F = { off: [], size: [], pts: [], dur: [], idx: [] };
    let at = 0;
    const push = (o, z, a, du) => { F.off.push(o); F.size.push(z); F.pts.push(a); F.dur.push(du); F.idx.push(at); };
    const sel = [];
    for (let i = 0; i < s.count; i++) if (s.pts[i] + s.dur[i] > tIn + 1e-6 && s.pts[i] < tOut - 1e-6) sel.push(i);
    const laced = s.flags && sel.some((i) => s.flags[i] & 0x06);
    const read = laced ? reader(d.blob, sel.map((i) => s.offsets[i]), sel.map((i) => s.sizes[i])) : null;
    for (let j = 0; j < sel.length; j++) {
      const i = at = sel[j], hl = s.hl ? s.hl[i] : 0;
      let off = s.offsets[i] + hl, len = s.sizes[i] - hl;
      let a = s.pts[i], du = s.dur[i];
      if (laced && (s.flags[i] & 0x06)) {
        const L = unlace(await read(j), (s.flags[i] >> 1) & 3), fd = du / L.sizes.length;
        let o = off + L.head;
        L.sizes.forEach((z, k) => { const ft = a + k * fd; if (ft + fd > tIn + 1e-6 && ft < tOut - 1e-6) push(o, z, ft, fd); o += z; });
        continue;
      }
      if (p.align && du > 0) {
        // Uncompressed: cut to the exact sample at both ends.
        const bps = len / du;
        const skip = a < tIn ? Math.round(((tIn - a) * bps) / p.align) * p.align : 0;
        const cut = a + du > tOut ? Math.round(((a + du - tOut) * bps) / p.align) * p.align : 0;
        off += skip; len -= skip + cut;
        if (len <= 0) continue;
        a += skip / bps; du = len / bps;
      }
      push(off, len, a, du);
    }
    return F;
  }

  // Bytes of single frames; Ogg packets can lie in several pieces (samples.split).
  function frameReader(blob, t, F) {
    const read = reader(blob, F.off, F.size), split = t.samples.split;
    if (!split || !split.size) return read;
    const R = new global.MP4.BlobReader(blob);
    return async (i) => {
      const spans = split.get(F.idx[i]);
      if (!spans) return read(i);
      const out = [];
      for (const [o, l] of spans) out.push((await R.read(o, l)).slice());
      return concat(out);
    };
  }

  // Ogg file → Ogg file. Opus and the end of all are exact to the sample (header and
  // last page say what to skip); Vorbis and FLAC start on the packet (a few ms).
  async function writeOgg(d, t, tIn, tOut, writeFn, onProgress) {
    const s = t.samples, k = kindOf(t), rate = t.sampleRate, o = t.out, OGG = global.OGG;
    const end = Math.min(tOut, t.duration);
    let first = 0, last = s.count - 1;
    while (first < last && s.pts[first] + s.dur[first] <= tIn + 1e-6) first++;
    while (last > first && s.pts[last] >= end - 1e-6) last--;
    const heads = o.heads.map((h) => h.slice());
    let from = first, base = s.pts[first], gran = 0, total;
    if (k === 'opus') {
      // Decoders need about 80 ms to settle: put in front and skipped.
      while (from > 0 && s.pts[from] > tIn - 0.08) from--;
      base = Math.max(0, tIn);
      const skip = Math.round((base - s.pts[from]) * rate);
      new DataView(heads[0].buffer).setUint16(10, skip, true);
      total = skip + Math.round((end - base) * rate);
    } else {
      // Vorbis: a packet only sounds together with the one before it.
      if (k === 'vorbis' && from > 0) from--;
      if (k === 'flac') { heads[0][17 + 13] &= 0xF0; heads[0].fill(0, 17 + 14, 17 + 34); }
      total = Math.round((end - base) * rate);
    }
    const F = { off: [], size: [], idx: [] };
    let data = heads.reduce((a, h) => a + h.length, 0);
    for (let i = from; i <= last; i++) { F.off.push(s.offsets[i]); F.size.push(s.sizes[i]); F.idx.push(i); data += s.sizes[i]; }
    // Reading in one go only works for packets in one piece.
    if (s.split) F.idx.forEach((i, j) => { const x = s.split.get(i); if (x) F.size[j] = x[0][1]; });
    const read = frameReader(d.blob, t, F);
    const out = sink(writeFn, data * 1.01 + 4096, onProgress);
    const pg = new OGG.Pager((Math.random() * 0xffffffff) >>> 0, out.push, rate);
    for (let i = 0; i < heads.length; i++) { await pg.add(heads[i], 0); if (i === 0 || i === heads.length - 1) await pg.flush(); }
    let num = 0;
    for (let j = 0; j < F.off.length; j++) {
      const i = from + j;
      let u8 = (await read(j)).slice();
      if (k === 'flac') { u8 = global.AudioFile.flacRenumber(u8, u8[1] & 1 ? gran : num); num++; }
      if (k === 'opus' || i >= first) gran += Math.round(s.dur[i] * rate);
      await pg.add(u8, Math.min(gran, total));
    }
    await pg.end(Math.min(gran, total));
    await out.flush();
    return { base, duration: end - base };
  }

  // Buffered output with progress (share of `total` bytes written).
  function sink(write, total, onProgress) {
    const BUF = 4 * 1024 * 1024;
    const buf = new Uint8Array(BUF);
    let fill = 0, done = 0;
    const flush = async () => { if (fill) { await write(buf.slice(0, fill)); done += fill; fill = 0; onProgress(Math.min(1, done / total)); } };
    const push = async (u8) => {
      if (u8.length > BUF) { await flush(); await write(u8); done += u8.length; return; }
      if (fill + u8.length > BUF) await flush();
      buf.set(u8, fill); fill += u8.length;
    };
    return { push, flush };
  }

  /**
   * Copy [tIn, tOut] of one sound track (an entry from list) into a file of its
   * own, streaming the bytes to write(u8).
   * opts.cache: an object shared by the tracks of one part (Matroska index);
   * opts.meta: metadata for M4A / MOV (see MP4.readMeta);
   * opts.black: as a video with a black picture (entry.video).
   */
  async function write(d, x, tIn, tOut, writeFn, onProgress = () => {}, opts = {}) {
    const p = opts.black ? x.video : x.plan;
    if (!p) throw new Error(`${x.codec} sound can't be saved on its own`);
    const indexing = d.container === 'mkv' && d.sparse && !(opts.cache && opts.cache.idx);
    const share = indexing ? 0.4 : 0;
    const t = await load(d, x.track, tIn, tOut, opts.cache, (f) => onProgress(f * share));
    const prog = (f) => onProgress(share + f * (1 - share));
    if (p.how === 'mka') return global.MKV.remuxSound(d, t, tIn, tOut, writeFn, prog);

    if (p.how === 'ogg') return writeOgg(d, t, tIn, tOut, writeFn, prog);

    const F = await frameList(d, t, tIn, tOut, p);
    const n = F.off.length;
    if (!n) throw new Error('This sound track has no sound in this part');
    // Matroska header stripping: the stripped bytes go back in front of every frame.
    const pre = !p.asIs && t.comp && t.comp.algo === 3 && t.comp.settings && t.comp.settings.length ? t.comp.settings : null;
    const preLen = pre ? pre.length : 0;
    const base = F.pts[0];
    // Plain AAC inside an MP4: without the header of every frame.
    if (p.how === 'black' && t.adtsHead) for (let i = 0; i < n; i++) { F.off[i] += t.adtsHead; F.size[i] -= t.adtsHead; }
    const whole = F.size.slice();
    if (t.samples.split) F.idx.forEach((i, j) => { const s = t.samples.split.get(i); if (s) F.size[j] = s[0][1]; });
    let data = 0;
    for (let i = 0; i < n; i++) data += whole[i] + preLen;
    const read = frameReader(d.blob, t, F);
    const bytes = async (i) => {
      let u8 = await read(i);
      if (p.swap > 1) {
        // Big-endian PCM → little-endian for WAV.
        u8 = u8.slice();
        for (let o = 0; o + p.swap <= u8.length; o += p.swap) u8.subarray(o, o + p.swap).reverse();
      }
      return pre ? concat([pre, u8]) : u8;
    };
    const frame = async (i, out) => out.push(await bytes(i));
    const last = n - 1;
    const result = { base, duration: F.pts[last] + F.dur[last] - base };

    if (p.how === 'black') {
      const v = global.BlackVideo.make(result.duration);
      const meta = opts.meta && Object.keys(opts.meta).length ? opts.meta : null;
      const video = { codec: 'avc', codecString: v.codecString, width: v.width, height: v.height, fps: v.fps, description: v.description };
      if (p.ext === 'mkv') {
        const mux = new global.MKV.Muxer({ video, audio: p.audio });
        mux.video.description = v.description;
        for (const f of v.frames) mux.addVideo(f.data, f.pts, f.dur, f.key);
        for (let i = 0; i < n; i++) mux.addLazy('audio', whole[i], F.pts[i] - base, F.dur[i], true, { read: () => bytes(i) });
        await global.MP4.writeParts(mux.build().parts, d.blob, writeFn, prog);
        return result;
      }
      const mux = new global.MP4.Muxer({ video, audio: p.audio, qt: p.ext === 'mov', meta, itunes: d.itunes });
      for (const f of v.frames) mux.addVideo(f.data, f.pts, f.dur, f.key);
      for (let i = 0; i < n; i++) mux.addLazy('audio', whole[i] + preLen, F.pts[i] - base, F.dur[i], true, i);
      const { header, order } = mux.layout();
      const out = sink(writeFn, header.length + v.bytes + data, prog);
      await out.push(header);
      for (const smp of order) if (smp.data) await out.push(smp.data); else await frame(smp.ref, out);
      await out.flush();
      return result;
    }

    if (p.how === 'mp3') {
      // Fresh index in front (length, places), the original's tag before it.
      const head = concat([p.id3 || new Uint8Array(0), global.AudioFile.xingFrame(await read(0), F.size)]);
      const out = sink(writeFn, head.length + data, prog);
      await out.push(head);
      for (let i = 0; i < n; i++) await frame(i, out);
      await out.flush();
      return result;
    }

    if (p.how === 'flac') {
      // Frames are numbered from 0 again; the header gets the new length.
      const head = flacHeader(t), v = new DataView(head.buffer);
      const total = Math.round(result.duration * t.sampleRate);
      head[4 + 4 + 13] = (head[4 + 4 + 13] & 0xF0) | (Math.floor(total / 2 ** 32) & 15); v.setUint32(4 + 4 + 14, total >>> 0);
      const out = sink(writeFn, head.length + data, prog);
      await out.push(head);
      for (let i = 0, at = 0; i < n; i++) {
        const u8 = await bytes(i);
        await out.push(global.AudioFile.flacRenumber(u8, u8[1] & 1 ? at : i));
        at += Math.round(F.dur[i] * t.sampleRate);
      }
      await out.flush();
      return result;
    }

    if (p.how === 'raw') {
      const head = p.head || new Uint8Array(0);
      const out = sink(writeFn, head.length + data, prog);
      await out.push(head);
      for (let i = 0; i < n; i++) await frame(i, out);
      await out.flush();
      return result;
    }

    if (p.how === 'wav') {
      const fmt = p.fmt, pad = fmt.length & 1;
      const hl = 12 + 8 + fmt.length + pad + 8;
      if (hl + data + (data & 1) > 0xFFFFFFFF) throw new Error('This sound is bigger than 4 GB — too big for a WAV file. Cut a shorter part.');
      const h = new Uint8Array(hl), v = new DataView(h.buffer);
      h.set(te.encode('RIFF')); v.setUint32(4, hl - 8 + data + (data & 1), true); h.set(te.encode('WAVEfmt '), 8);
      v.setUint32(16, fmt.length, true); h.set(fmt, 20);
      h.set(te.encode('data'), 20 + fmt.length + pad); v.setUint32(24 + fmt.length + pad, data, true);
      const out = sink(writeFn, hl + data, prog);
      await out.push(h);
      for (let i = 0; i < n; i++) await frame(i, out);
      if (data & 1) await out.push(new Uint8Array(1));
      await out.flush();
      return result;
    }

    if (p.how === 'm4a' || p.how === 'mp4') {
      const meta = opts.meta && Object.keys(opts.meta).length ? opts.meta : null;
      const mux = new global.MP4.Muxer(p.how === 'm4a'
        ? { audio: { codec: 'aac', sampleRate: t.sampleRate || 48000, channels: t.channels || 2, description: t.description && t.description.length ? t.description : null }, meta, itunes: d.itunes }
        : { audio: { rawEntry: t.rawEntry, sampleRate: t.timescale, channels: t.channels }, qt: p.qt, meta, itunes: d.itunes });
      for (let i = 0; i < n; i++) mux.addLazy('audio', F.size[i] + preLen, F.pts[i] - base, F.dur[i], true, i);
      const { header, order } = mux.layout();
      const out = sink(writeFn, header.length + data, prog);
      await out.push(header);
      for (const smp of order) await frame(smp.ref, out);
      await out.flush();
      return result;
    }

    if (p.how === 'opus') {
      // Ogg pages of about a second; granule = samples so far + the pre-skip.
      const OGG = global.OGG, head = opusHead(t), preSkip = head[10] | (head[11] << 8);
      const serial = (Math.random() * 0xffffffff) >>> 0;
      const out = sink(writeFn, data + Math.ceil(data / 255) + n + 4096, prog);
      let seq = 0;
      for (const part of OGG.page(serial, [head], 0, 0x02, seq++)) await out.push(part);
      for (const part of OGG.page(serial, [OGG.opusTags()], 0, 0, seq++)) await out.push(part);
      let page = [], segs = 0, gran = preSkip, pageSamples = 0;
      const flushPage = async (flags) => {
        for (const part of OGG.page(serial, page, gran, flags, seq++)) await out.push(part);
        page = []; segs = 0; pageSamples = 0;
      };
      for (let i = 0; i < n; i++) {
        let pk = (await read(i)).slice();
        if (pre) pk = concat([pre, pk]);
        const need = Math.floor(pk.length / 255) + 1;
        if (page.length && (segs + need > 255 || pageSamples >= 48000)) await flushPage(0);
        page.push(pk); segs += need;
        const ns = opusSamples(pk);
        gran += ns; pageSamples += ns;
      }
      await flushPage(0x04);
      await out.flush();
      return result;
    }
    throw new Error('Unknown way to save the sound');
  }

  global.SoundCut = { list, write, kindOf, plan, videoPlan, opusSamples };
})(typeof window !== 'undefined' ? window : globalThis);

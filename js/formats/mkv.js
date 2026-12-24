/*
 * Videcutto — Matroska / WebM writer (no dependencies).
 *
 * MKV.Muxer collects encoded video and audio chunks (from WebCodecs) and
 * writes one Matroska file (DocType "matroska") or WebM file (DocType "webm",
 * only VP8/VP9/AV1 + Opus). Layout:
 *   EBML header · Segment { SeekHead · Info · Tracks · Cluster … · Cues }
 * Sizes are known at the end, so every element gets its exact size; the
 * chunks' bytes are handed to the Blob without copying.
 *
 * MKV.demux / MKV.remuxRange (Just cut it): index the blocks of a Matroska /
 * WebM file and copy a range of them 1:1 into a new file.
 */
(function (global) {
  'use strict';

  const te = new TextEncoder();

  // --- EBML primitives -------------------------------------------------------
  function idBytes(id) {
    const a = [];
    while (id > 0) { a.unshift(id & 255); id = Math.floor(id / 256); }
    return Uint8Array.from(a);
  }
  // Element data size as a variable-length integer (shortest form).
  function vsize(n) {
    for (let len = 1; len <= 8; len++) {
      if (n < 2 ** (7 * len) - 1) {
        const b = new Uint8Array(len);
        let v = n;
        for (let i = len - 1; i >= 0; i--) { b[i] = v % 256; v = Math.floor(v / 256); }
        b[0] |= 1 << (8 - len);
        return b;
      }
    }
    throw new Error('EBML element too large');
  }
  function uintBytes(v) {
    const a = [];
    do { a.unshift(v % 256); v = Math.floor(v / 256); } while (v > 0);
    return Uint8Array.from(a);
  }
  function floatBytes(v) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v); return b; }

  // An element is { parts: Uint8Array[], size } — parts are only joined in the final Blob.
  function el(id, ...kids) {
    const parts = [];
    let size = 0;
    for (const k of kids) {
      if (!k) continue;
      // Uint8Array, or a lazy part { lazy: true, length, ref } whose bytes are read while writing.
      if (k instanceof Uint8Array || k.lazy) { parts.push(k); size += k.length; } else { for (const p of k.parts) parts.push(p); size += k.size; }
    }
    const head = new Uint8Array([...idBytes(id), ...vsize(size)]);
    parts.unshift(head);
    return { parts, size: size + head.length };
  }
  const uEl = (id, v) => el(id, uintBytes(v));
  const fEl = (id, v) => el(id, floatBytes(v));
  const sEl = (id, s) => el(id, te.encode(s));
  const bEl = (id, b) => el(id, b instanceof Uint8Array ? b : new Uint8Array(b));

  // Element IDs
  const ID = {
    EBML: 0x1A45DFA3, EBMLVersion: 0x4286, EBMLReadVersion: 0x42F7, EBMLMaxIDLength: 0x42F2, EBMLMaxSizeLength: 0x42F3,
    DocType: 0x4282, DocTypeVersion: 0x4287, DocTypeReadVersion: 0x4285,
    Segment: 0x18538067, SeekHead: 0x114D9B74, Seek: 0x4DBB, SeekID: 0x53AB, SeekPosition: 0x53AC,
    Info: 0x1549A966, TimestampScale: 0x2AD7B1, Duration: 0x4489, MuxingApp: 0x4D80, WritingApp: 0x5741, DateUTC: 0x4461,
    Tracks: 0x1654AE6B, TrackEntry: 0xAE, TrackNumber: 0xD7, TrackUID: 0x73C5, TrackType: 0x83, FlagLacing: 0x9C,
    CodecID: 0x86, CodecPrivate: 0x63A2, CodecDelay: 0x56AA, SeekPreRoll: 0x56BB, DefaultDuration: 0x23E383,
    Video: 0xE0, PixelWidth: 0xB0, PixelHeight: 0xBA, Audio: 0xE1, SamplingFrequency: 0xB5, Channels: 0x9F,
    Cluster: 0x1F43B675, Timestamp: 0xE7, SimpleBlock: 0xA3,
    Cues: 0x1C53BB6B, CuePoint: 0xBB, CueTime: 0xB3, CueTrackPositions: 0xB7, CueTrack: 0xF7, CueClusterPosition: 0xF1,
    BlockGroup: 0xA0, Block: 0xA1, ReferenceBlock: 0xFB, BlockDuration: 0x9B, Title: 0x7BA9,
    DisplayWidth: 0x54B0, DisplayHeight: 0x54BA, DisplayUnit: 0x54B2, Tags: 0x1254C367, Chapters: 0x1043A770, Attachments: 0x1941A469,
    Language: 0x22B59C, LanguageBCP47: 0x22B59D, Name: 0x536E, FlagDefault: 0x88, BitDepth: 0x6264,
    ContentEncodings: 0x6D80, ContentEncoding: 0x6240, ContentCompression: 0x5034, ContentCompAlgo: 0x4254, ContentCompSettings: 0x4255, ContentEncryption: 0x5035,
    EditionEntry: 0x45B9, EditionFlagOrdered: 0x45DD, ChapterAtom: 0xB6, ChapterTimeStart: 0x91, ChapterTimeEnd: 0x92,
  };

  const VIDEO_IDS = { vp8: 'V_VP8', vp9: 'V_VP9', av1: 'V_AV1', avc: 'V_MPEG4/ISO/AVC', hevc: 'V_MPEGH/ISO/HEVC' };
  const AUDIO_IDS = { opus: 'A_OPUS', aac: 'A_AAC' };

  // OpusHead (RFC 7845) when the encoder gives none.
  function opusHead(channels, preSkip, rate) {
    const b = new Uint8Array(19);
    b.set(te.encode('OpusHead'));
    const v = new DataView(b.buffer);
    b[8] = 1; b[9] = channels; v.setUint16(10, preSkip, true); v.setUint32(12, rate, true); v.setInt16(16, 0, true); b[18] = 0;
    return b;
  }
  const opusPreSkip = (d) => (d && d.length >= 12 && String.fromCharCode(...d.subarray(0, 8)) === 'OpusHead' ? d[10] | (d[11] << 8) : 312);
  // av1C from a codec string like av01.0.08M.08 (profile, level, tier, bit depth; 4:2:0).
  function av1C(codec) {
    const m = /^av01\.(\d)\.(\d\d)([MH])\.(\d\d)/.exec(codec || '') || [0, '0', '08', 'M', '08'];
    const prof = +m[1], lvl = +m[2], tier = m[3] === 'H' ? 1 : 0, high = +m[4] > 8 ? 1 : 0;
    return Uint8Array.of(0x81, (prof << 5) | lvl, (tier << 7) | (high << 6) | 0x0C, 0);
  }

  class Muxer {
    /**
     * @param {object} opts
     *   video: { codec: 'vp8'|'vp9'|'av1'|'avc'|'hevc', codecString, width, height, fps } | null
     *   audio: { codec: 'opus'|'aac', sampleRate, channels } | null
     *   webm:  true for a WebM file (DocType "webm")
     */
    constructor(opts) {
      this.webm = !!opts.webm;
      this.video = opts.video ? { n: 1, ...opts.video, blocks: [], description: null } : null;
      this.audio = opts.audio ? { n: opts.video ? 2 : 1, ...opts.audio, blocks: [], description: null } : null;
      // Further copied tracks (Just cut it): more sound tracks, subtitles … each { raw, n }.
      this.others = (opts.others || []).map((t) => ({ ...t, blocks: [] }));
      this.meta = opts.meta || null;
    }
    addVideo(data, pts, dur, key, description) {
      if (description && !this.video.description) this.video.description = new Uint8Array(description);
      this.video.blocks.push({ data, pts, dur, key });
    }
    addAudio(data, pts, dur, description) {
      if (description && !this.audio.description) this.audio.description = new Uint8Array(description);
      this.audio.blocks.push({ data, pts, dur, key: true });
    }

    // Sample whose bytes are read from the source while writing (see remuxRange);
    // flags = the source block's lacing / invisible / discardable bits.
    // kind: 'video', 'audio' or a track from this.others; bd: the source's BlockDuration (s) or -1.
    addLazy(kind, size, pts, dur, key, ref, flags = 0, bd = -1) {
      (typeof kind === 'string' ? this[kind] : kind).blocks.push({ data: { lazy: true, length: size, ref }, pts, dur, key, flags, bd });
    }

    _trackEntry(t, video) {
      // Copied track (Just cut it): the source's TrackEntry children, with a new track number.
      if (t.raw) return el(ID.TrackEntry, uEl(ID.TrackNumber, t.n), t.raw);
      const kids = [uEl(ID.TrackNumber, t.n), uEl(ID.TrackUID, t.n), uEl(ID.TrackType, video ? 1 : 2), uEl(ID.FlagLacing, 0)];
      if (video) {
        kids.push(sEl(ID.CodecID, VIDEO_IDS[t.codec]));
        const priv = t.codec === 'av1' ? av1C(t.codecString) : (t.codec === 'avc' || t.codec === 'hevc') ? t.description : null;
        if (priv && priv.length) kids.push(bEl(ID.CodecPrivate, priv));
        if (t.fps) kids.push(uEl(ID.DefaultDuration, Math.round(1e9 / t.fps)));
        kids.push(el(ID.Video, uEl(ID.PixelWidth, t.width), uEl(ID.PixelHeight, t.height)));
      } else {
        kids.push(sEl(ID.CodecID, t.codecId || AUDIO_IDS[t.codec]));
        if (t.codecId) { // any codec with its data as given
          if (t.priv) kids.push(bEl(ID.CodecPrivate, t.priv));
        } else if (t.codec === 'opus') {
          const d = t.description && t.description.length >= 19 ? t.description : opusHead(t.channels, opusPreSkip(t.description), t.sampleRate);
          kids.push(bEl(ID.CodecPrivate, d));
          kids.push(uEl(ID.CodecDelay, Math.round((opusPreSkip(d) / 48000) * 1e9)));
          kids.push(uEl(ID.SeekPreRoll, 80000000));
        } else {
          // AudioSpecificConfig (AAC-LC, 48 kHz index 3 or 44.1 kHz index 4) when the encoder gives none.
          const fi = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000].indexOf(t.sampleRate);
          const asc = t.description && t.description.length ? t.description : Uint8Array.of((2 << 3) | ((fi < 0 ? 3 : fi) >> 1), (((fi < 0 ? 3 : fi) & 1) << 7) | (t.channels << 3));
          kids.push(bEl(ID.CodecPrivate, asc));
        }
        kids.push(el(ID.Audio, fEl(ID.SamplingFrequency, t.codec === 'opus' ? 48000 : t.sampleRate), uEl(ID.Channels, t.channels)));
      }
      return el(ID.TrackEntry, ...kids);
    }

    finalize() {
      const { parts, type } = this.build();
      return new Blob(parts, { type });
    }

    // All bytes of the file as parts (Uint8Arrays and, from addLazy, lazy parts).
    build() {
      const ms = (s) => Math.round(s * 1000);
      // Merge all tracks by time; each keeps its own order (video: decode order).
      const all = [this.video, this.audio, ...this.others].filter((t) => t && t.blocks.length);
      const at = all.map(() => 0), order = [];
      for (;;) {
        let best = -1;
        for (let k = 0; k < all.length; k++) if (at[k] < all[k].blocks.length && (best < 0 || all[k].blocks[at[k]].pts < all[best].blocks[at[best]].pts)) best = k;
        if (best < 0) break;
        order.push([all[best], all[best].blocks[at[best]++]]);
      }
      let duration = 0;
      for (const [, b] of order) duration = Math.max(duration, b.pts + (b.dur || 0));

      // Clusters: a new one at every video keyframe (or every 5 s without video),
      // and whenever a block's time would not fit the 16-bit offset.
      const clusters = [];
      let cur = null;
      for (const [t, b] of order) {
        const time = ms(b.pts);
        const startNew = !cur || (t === this.video && b.key && time !== cur.time) ||
          (!this.video && time - cur.time >= 5000) || time - cur.time > 32000 || time < cur.time;
        if (startNew) { cur = { time, blocks: [], cue: t === this.video && b.key }; clusters.push(cur); }
        cur.blocks.push([t, b, time - cur.time]);
      }
      const clusterEls = clusters.map((c) => el(ID.Cluster, uEl(ID.Timestamp, c.time), ...c.blocks.map(([t, b, rel]) => {
        const h = new Uint8Array(4);
        h[0] = 0x80 | t.n; // track number as a 1-byte vint
        new DataView(h.buffer).setInt16(1, rel);
        // A keyframe with a duration (subtitles) stays a BlockGroup with its BlockDuration.
        if (b.bd >= 0 && b.key) {
          h[3] = (b.flags || 0) & 0x0E;
          return el(ID.BlockGroup, el(ID.Block, h, b.data), uEl(ID.BlockDuration, ms(b.bd)));
        }
        h[3] = (b.key ? 0x80 : 0) | ((b.flags || 0) & 0x0F);
        return el(ID.SimpleBlock, h, b.data);
      })));

      // infoExtra / tags: raw elements copied from a source file (date, title, tags).
      const info = el(ID.Info, uEl(ID.TimestampScale, 1000000), fEl(ID.Duration, duration * 1000), sEl(ID.MuxingApp, 'Videcutto'), sEl(ID.WritingApp, 'Videcutto'), this.infoExtra);
      const entries = [[this.video, true], [this.audio, false], ...this.others.map((t) => [t, false])].filter(([t]) => t).sort((x, y) => x[0].n - y[0].n);
      const tracks = el(ID.Tracks, ...entries.map(([t, video]) => this._trackEntry(t, video)));
      const tags = this.tags || null, chapters = this.chapters || null;

      // Positions are relative to the start of the Segment's data. The SeekHead
      // has a fixed size (8-byte positions), so it can be built before knowing them.
      const seekEntry = (id, pos) => el(ID.Seek, bEl(ID.SeekID, idBytes(id)), el(ID.SeekPosition, (() => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(pos)); return b; })()));
      const seekHead = (pInfo, pTracks, pCues, pChapters) => el(ID.SeekHead, seekEntry(ID.Info, pInfo), seekEntry(ID.Tracks, pTracks), seekEntry(ID.Cues, pCues), chapters && seekEntry(ID.Chapters, pChapters));
      const shSize = seekHead(0, 0, 0, 0).size;
      const pInfo = shSize, pTracks = pInfo + info.size;
      const pChapters = pTracks + tracks.size + (tags ? tags.length : 0);
      let pos = pChapters + (chapters ? chapters.length : 0);
      const cuePoints = [];
      clusters.forEach((c, i) => {
        if (c.cue || (!this.video && i % 2 === 0)) cuePoints.push(el(ID.CuePoint, uEl(ID.CueTime, c.time), el(ID.CueTrackPositions, uEl(ID.CueTrack, (this.video || this.audio).n), uEl(ID.CueClusterPosition, pos))));
        pos += clusterEls[i].size;
      });
      const cues = el(ID.Cues, ...cuePoints);
      const segment = el(ID.Segment, seekHead(pInfo, pTracks, pos, pChapters), info, tracks, tags, chapters, ...clusterEls, cues);

      const header = el(ID.EBML, uEl(ID.EBMLVersion, 1), uEl(ID.EBMLReadVersion, 1), uEl(ID.EBMLMaxIDLength, 4), uEl(ID.EBMLMaxSizeLength, 8),
        sEl(ID.DocType, this.webm ? 'webm' : 'matroska'), uEl(ID.DocTypeVersion, 4), uEl(ID.DocTypeReadVersion, 2));
      const type = this.webm ? (this.video ? 'video/webm' : 'audio/webm') : 'video/x-matroska';
      return { parts: [...header.parts, ...segment.parts], type };
    }
  }

  // ---------------------------------------------------------------------------
  // Demuxer (for Just cut it): indexes every block of the first video and audio
  // track straight from the File — offsets, sizes, times, keyframes — in the same
  // shape as MP4.demux, so the cut logic works the same. Lacing, codec private
  // data and header compression are left as they are: blocks are copied 1:1.
  // ---------------------------------------------------------------------------
  const utf8 = new TextDecoder('utf-8');
  const LEVEL1 = new Set([ID.SeekHead, ID.Info, ID.Tracks, ID.Cluster, ID.Cues, ID.Tags, ID.Chapters, ID.Attachments, ID.EBML, ID.Segment]);
  const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

  // Reads a variable-length integer at u8[p]. id: keep the length marker (element IDs).
  function vint(u8, p, id) {
    const b = u8[p];
    let len = 1;
    while (len <= 8 && !(b & (0x80 >> (len - 1)))) len++;
    if (len > 8) throw new Error('Broken Matroska file');
    let v = id ? b : b & (0xFF >> len), allOnes = v === (0xFF >> len);
    for (let i = 1; i < len; i++) { v = v * 256 + u8[p + i]; if (u8[p + i] !== 0xFF) allOnes = false; }
    return { v: !id && allOnes ? -1 : v, len };
  }
  // Child elements of a buffer: { id, data, size, start, end } (offsets in u8).
  function* children(u8, start = 0, end = u8.length) {
    let p = start;
    while (p < end) {
      const a = vint(u8, p, true), b = vint(u8, p + a.len, false);
      const data = p + a.len + b.len, size = b.v < 0 ? end - data : b.v;
      if (data + size > end) break;
      yield { id: a.v, data, size, start: p, end: data + size };
      p = data + size;
    }
  }
  const uintOf = (u8, e) => { let v = 0; for (let i = 0; i < e.size; i++) v = v * 256 + u8[e.data + i]; return v; };
  const floatOf = (u8, e) => { const d = new DataView(u8.buffer, u8.byteOffset + e.data, e.size); return e.size === 4 ? d.getFloat32(0) : e.size === 8 ? d.getFloat64(0) : 0; };
  const strOf = (u8, e) => utf8.decode(u8.subarray(e.data, e.end)).replace(/\0+$/, '');

  function parseTrack(u8, entry) {
    const t = { number: 0, type: 0, codecId: '', priv: null, defaultDuration: 0, raw: [], isDefault: true };
    let lang = 'eng', lang47 = ''; // Language defaults to English (Matroska spec)
    for (const e of children(u8, entry.data, entry.end)) {
      if (e.id !== ID.TrackNumber) t.raw.push(u8.slice(e.start, e.end));
      if (e.id === ID.TrackNumber) t.number = uintOf(u8, e);
      else if (e.id === ID.TrackType) t.type = uintOf(u8, e);
      else if (e.id === ID.CodecID) t.codecId = strOf(u8, e);
      else if (e.id === ID.CodecPrivate) t.priv = u8.slice(e.data, e.end);
      else if (e.id === ID.DefaultDuration) t.defaultDuration = uintOf(u8, e) / 1e9;
      else if (e.id === ID.Language) lang = strOf(u8, e);
      else if (e.id === ID.LanguageBCP47) lang47 = strOf(u8, e);
      else if (e.id === ID.Name) t.name = strOf(u8, e).trim();
      else if (e.id === ID.FlagDefault) t.isDefault = !!uintOf(u8, e);
      else if (e.id === ID.ContentEncodings) {
        // Header stripping (algo 3) can be undone by putting the bytes back; zlib, bzip, LZO or encryption can't (here).
        for (const ce of children(u8, e.data, e.end)) {
          if (ce.id !== ID.ContentEncoding) continue;
          for (const x of children(u8, ce.data, ce.end)) {
            if (x.id === ID.ContentEncryption) t.comp = { encrypted: true };
            else if (x.id === ID.ContentCompression && !(t.comp && t.comp.encrypted)) {
              const c = { algo: 0, settings: null };
              for (const y of children(u8, x.data, x.end)) {
                if (y.id === ID.ContentCompAlgo) c.algo = uintOf(u8, y);
                else if (y.id === ID.ContentCompSettings) c.settings = u8.slice(y.data, y.end);
              }
              t.comp = c;
            }
          }
        }
      }
      else if (e.id === ID.Video) {
        for (const c of children(u8, e.data, e.end)) {
          if (c.id === ID.PixelWidth) t.width = uintOf(u8, c);
          else if (c.id === ID.PixelHeight) t.height = uintOf(u8, c);
          else if (c.id === ID.DisplayWidth) t.dispW = uintOf(u8, c);
          else if (c.id === ID.DisplayHeight) t.dispH = uintOf(u8, c);
          else if (c.id === ID.DisplayUnit) t.dispUnit = uintOf(u8, c);
        }
      } else if (e.id === ID.Audio) {
        for (const c of children(u8, e.data, e.end)) {
          if (c.id === ID.SamplingFrequency) t.sampleRate = Math.round(floatOf(u8, c));
          else if (c.id === ID.Channels) t.channels = uintOf(u8, c);
          else if (c.id === ID.BitDepth) t.bits = uintOf(u8, c);
        }
      }
    }
    t.lang = lang47 || lang;
    // Codec as WebCodecs names it (only informative here: blocks are copied, not decoded).
    const p = t.priv, id = t.codecId;
    if (id === 'V_MPEG4/ISO/AVC') { t.codec = 'avc'; t.codecString = p && p.length > 3 ? `avc1.${hex2(p[1])}${hex2(p[2])}${hex2(p[3])}` : 'avc1.640028'; t.description = p; }
    else if (id === 'V_MPEGH/ISO/HEVC') { t.codec = 'hevc'; t.codecString = p && p.length > 12 ? global.MP4.hevcCodecString('hvc1', p) : 'hvc1.1.6.L120.B0'; t.description = p; }
    else if (id === 'V_VP9') { t.codec = 'vp9'; t.codecString = 'vp09.00.10.08'; }
    else if (id === 'V_VP8') { t.codec = 'vp8'; t.codecString = 'vp8'; }
    else if (id === 'V_AV1') {
      t.codec = 'av1';
      t.codecString = p && p.length > 2 ? `av01.${p[1] >> 5}.${String(p[1] & 0x1f).padStart(2, '0')}${p[2] >> 7 ? 'H' : 'M'}.${(p[2] >> 6) & 1 ? ((p[2] >> 5) & 1 ? '12' : '10') : '08'}` : 'av01.0.08M.08';
    } else if (id === 'A_AAC' || /^A_AAC\//.test(id)) { t.codec = 'aac'; t.codecString = 'mp4a.40.2'; t.description = p; }
    else if (id === 'A_OPUS') { t.codec = 'opus'; t.codecString = 'opus'; t.description = p; }
    else t.codec = id.replace(/^[AV]_/, '').toLowerCase() || 'unknown';
    return t;
  }

  // Chapters moved onto the cut [base, end] (seconds): times shift by -base, chapters
  // outside the cut go, the first one starts at 0. Ordered editions (segment linking)
  // can't be moved safely: then no chapters. Returns the whole Chapters element, or null.
  function cutChapters(u8, base, end, srcDuration) {
    const NS = 1e9, b = Math.round(base * NS), e = Math.round(end * NS);
    const bigBytes = (v) => uintBytes(Math.max(0, Math.round(v)));
    // Atoms of one level: { c: element, s: start, t: ChapterTimeEnd or null, end: t, else the next start, else parentEnd } (ns).
    const atoms = (from, to, parentEnd) => {
      const list = [];
      for (const c of children(u8, from, to)) {
        if (c.id !== ID.ChapterAtom) continue;
        let s = 0, t = null;
        for (const x of children(u8, c.data, c.end)) {
          if (x.id === ID.ChapterTimeStart) s = uintOf(u8, x);
          else if (x.id === ID.ChapterTimeEnd) t = uintOf(u8, x);
        }
        list.push({ c, s, t });
      }
      list.forEach((a, i) => { a.end = a.t != null ? a.t : i + 1 < list.length ? list[i + 1].s : parentEnd; });
      return list;
    };
    const cutAtom = (a) => {
      if (!(a.end > b && a.s < e)) return null;
      const kids = [];
      for (const x of children(u8, a.c.data, a.c.end)) {
        if (x.id === ID.ChapterTimeStart) kids.push(el(ID.ChapterTimeStart, bigBytes(Math.max(a.s, b) - b)));
        else if (x.id === ID.ChapterTimeEnd) kids.push(el(ID.ChapterTimeEnd, bigBytes(Math.min(a.end, e) - b)));
        else if (x.id === ID.ChapterAtom) continue; // nested: below
        else kids.push(u8.slice(x.start, x.end));
      }
      for (const n of atoms(a.c.data, a.c.end, a.end)) { const k = cutAtom(n); if (k) kids.push(k); }
      return el(ID.ChapterAtom, ...kids);
    };
    const editions = [];
    for (const ed of children(u8)) {
      if (ed.id !== ID.EditionEntry) continue;
      const kids = [];
      let n = 0;
      for (const x of children(u8, ed.data, ed.end)) {
        if (x.id === ID.EditionFlagOrdered && uintOf(u8, x)) return null;
        if (x.id !== ID.ChapterAtom) kids.push(u8.slice(x.start, x.end));
      }
      for (const a of atoms(ed.data, ed.end, Math.round(srcDuration * NS))) { const k = cutAtom(a); if (k) { kids.push(k); n++; } }
      if (n) editions.push(el(ID.EditionEntry, ...kids));
    }
    if (!editions.length) return null;
    const t = el(ID.Chapters, ...editions);
    const r = new Uint8Array(t.size);
    let o = 0;
    for (const p of t.parts) { r.set(p, o); o += p.length; }
    return r;
  }

  // Tags without the statistics muxers write per track (DURATION, NUMBER_OF_FRAMES,
  // BPS …): they'd be wrong for a cut. Returns the whole Tags element, or null.
  const TAG = { Tag: 0x7373, SimpleTag: 0x67C8, TagName: 0x45A3 };
  const STAT_TAGS = /^(DURATION|NUMBER_OF_FRAMES|NUMBER_OF_BYTES|BPS|_STATISTICS_.*)(-[a-z]+)?$/i;
  function filterTags(u8) {
    const out = [];
    for (const tag of children(u8)) {
      if (tag.id !== TAG.Tag) continue;
      const kids = [];
      let simple = 0;
      for (const c of children(u8, tag.data, tag.end)) {
        if (c.id === TAG.SimpleTag) {
          let name = '';
          for (const x of children(u8, c.data, c.end)) if (x.id === TAG.TagName) name = strOf(u8, x);
          if (STAT_TAGS.test(name)) continue;
          simple++;
        }
        kids.push(u8.slice(c.start, c.end));
      }
      if (simple) out.push(el(TAG.Tag, ...kids));
    }
    if (!out.length) return null;
    const t = el(ID.Tags, ...out);
    const r = new Uint8Array(t.size);
    let o = 0;
    for (const p of t.parts) { r.set(p, o); o += p.length; }
    return r;
  }

  // Reading helpers over one file: element heads, block heads and the cluster scan.
  // win: read window — small for headers and Cues, big for scanning clusters.
  function opener(blob, win = 16 * 1024 * 1024) {
    const R = new global.MP4.BlobReader(blob, win);
    const size = blob.size;
    const head = async (pos) => {
      const u8 = await R.read(pos, Math.min(16, size - pos));
      const a = vint(u8, 0, true), b = vint(u8, a.len, false);
      return { id: a.v, size: b.v, data: pos + a.len + b.len };
    };
    // Block / SimpleBlock header: track number, 16-bit time offset, flags.
    const blockHead = async (pos, len) => {
      const u8 = await R.read(pos, Math.min(len, 12));
      const tn = vint(u8, 0, false);
      const hl = tn.len + 3;
      return { track: tn.v, rel: (u8[tn.len] << 24 >> 16) | u8[tn.len + 1], flags: u8[tn.len + 2], off: pos + hl, len: len - hl };
    };
    /**
     * Indexes the blocks of all clusters between `from` and `to` (top-level
     * positions) into blocks: Map(track number → { off, size, ts, flags, key }).
     * Other top-level elements go to onOther(head, pos). Returns where it stopped.
     */
    const scanClusters = async (from, to, blocks, onProgress = () => {}, onOther = null) => {
      const add = (track, off, len, ts, flags, key, bd = -1) => {
        const b = blocks.get(track);
        if (!b) return;
        b.off.push(off); b.size.push(len); b.ts.push(ts); b.flags.push(flags); b.key.push(key ? 1 : 0); b.bd.push(bd);
      };
      let q = from, lastReport = from;
      while (q + 2 < to) {
        const h = await head(q);
        const end = h.size < 0 ? to : h.data + h.size;
        if (h.id === ID.Cluster) {
          // Children: Timestamp, SimpleBlock, BlockGroup … An unknown-size cluster
          // (live recordings) ends where the next top-level element begins.
          let c = h.data, clusterTs = 0;
          while (c + 2 < end) {
            const e = await head(c);
            if (h.size < 0 && LEVEL1.has(e.id)) break;
            if (e.size < 0) throw new Error('Broken Matroska cluster');
            if (e.id === ID.Timestamp) clusterTs = uintOf(await R.read(e.data, e.size), { data: 0, size: e.size });
            else if (e.id === ID.SimpleBlock) {
              const b = await blockHead(e.data, e.size);
              add(b.track, b.off, b.len, clusterTs + b.rel, b.flags & 0x0F, b.flags & 0x80);
            } else if (e.id === ID.BlockGroup) {
              let blk = null, ref = false, bd = -1;
              for (let g = e.data; g + 2 < e.data + e.size;) {
                const x = await head(g);
                if (x.size < 0) break;
                if (x.id === ID.Block) blk = await blockHead(x.data, x.size);
                else if (x.id === ID.ReferenceBlock) ref = true;
                else if (x.id === ID.BlockDuration) bd = uintOf(await R.read(x.data, x.size), { data: 0, size: x.size });
                g = x.data + x.size;
              }
              if (blk) add(blk.track, blk.off, blk.len, clusterTs + blk.rel, blk.flags & 0x0E, !ref, bd);
            }
            c = e.data + e.size;
          }
          q = c;
          if (q - lastReport > 64 * 1024 * 1024) { lastReport = q; onProgress((q - from) / Math.max(1, to - from)); await new Promise((r) => setTimeout(r, 0)); }
          if (h.size < 0) continue;
        } else if (onOther && h.size >= 0) await onOther(h, q);
        if (h.size < 0) break; // another unknown-size element: nothing after it can be found
        q = end;
      }
      return q;
    };
    return { R, size, head, blockHead, scanClusters };
  }
  const newBlocks = (tracks) => new Map(tracks.filter(Boolean).map((t) => [t.number, { off: [], size: [], ts: [], flags: [], key: [], bd: [] }]));

  // A demuxed track from its parsed TrackEntry and its indexed blocks.
  function buildTrack(t, b, tsScale, isVideo) {
    if (!t || !b || !b.off.length) return null;
    // Subtitles: only shown for their BlockDuration, not up to the next one.
    if (t.type === 17) {
      const pts = Float64Array.from(b.ts, (x) => (x * tsScale) / 1e9);
      const bd = Float64Array.from(b.bd, (x) => (x < 0 ? -1 : (x * tsScale) / 1e9));
      const n = b.off.length;
      return trackInfo(t, false, {
        type: 'subtitle',
        samples: { count: n, offsets: Float64Array.from(b.off), sizes: Uint32Array.from(b.size), pts, dur: Float64Array.from(bd, (x) => Math.max(0, x)), sync: new Uint8Array(n).fill(1), flags: Uint8Array.from(b.flags), bd },
        start: pts[0], duration: 0,
      });
    }
    const n = b.off.length;
    const pts = Float64Array.from(b.ts, (x) => (x * tsScale) / 1e9);
    // Durations: up to the next block in presentation order.
    const order = Array.from({ length: n }, (_, i) => i).sort((x, y) => pts[x] - pts[y]);
    const dur = new Float64Array(n);
    let gaps = 0, gapN = 0;
    for (let k = 0; k + 1 < n; k++) { const d = pts[order[k + 1]] - pts[order[k]]; dur[order[k]] = d; if (d > 0) { gaps += d; gapN++; } }
    dur[order[n - 1]] = t.defaultDuration || (gapN ? gaps / gapN : 0.04);
    const start = pts[order[0]], endT = pts[order[n - 1]] + dur[order[n - 1]];
    return trackInfo(t, isVideo, {
      samples: { count: n, offsets: Float64Array.from(b.off), sizes: Uint32Array.from(b.size), pts, dur, sync: Uint8Array.from(isVideo ? b.key : b.key.map(() => 1)), flags: Uint8Array.from(b.flags), bd: Float64Array.from(b.bd, (x) => (x < 0 ? -1 : (x * tsScale) / 1e9)) },
      start, duration: endT,
    });
  }
  // Codec, size, raw entry … of a track (samples given by the caller).
  function trackInfo(t, isVideo, extra) {
    const track = {
      id: t.number, type: isVideo ? 'video' : 'audio', codec: t.codec, codecString: t.codecString, codecId: t.codecId, description: t.description,
      priv: t.priv, lang: t.lang, name: t.name, isDefault: t.isDefault, comp: t.comp, bits: t.bits,
      raw: (() => { const len = t.raw.reduce((s, x) => s + x.length, 0); const r = new Uint8Array(len); let o = 0; for (const x of t.raw) { r.set(x, o); o += x.length; } return r; })(),
      ...extra,
    };
    if (isVideo) {
      track.rotation = 0;
      track.codedWidth = t.width || 0; track.codedHeight = t.height || 0;
      // Display size (DisplayUnit 0 = pixels) carries the pixel aspect ratio.
      const dw = !t.dispUnit && t.dispW, dh = !t.dispUnit && t.dispH;
      track.width = dw && dh && t.height ? Math.round(t.height * dw / dh) : t.width || 0;
      track.height = t.height || 0;
      const n = track.samples.count;
      track.frameRate = t.defaultDuration ? 1 / t.defaultDuration : n > 1 && !track.keyframesOnly ? n / Math.max(0.001, track.duration - track.start) : 30;
    } else {
      track.sampleRate = t.sampleRate || 48000;
      track.channels = t.channels || 2;
    }
    return track;
  }

  /**
   * @param {Blob} blob
   * @param {(f: number) => void} [onProgress] share of the file read (0…1)
   * @param {{ full?: boolean, audioOk?: boolean }} [opts] full: always index every block (no Cues shortcut);
   *   audioOk: a file with sound only is fine too (video: null)
   * @returns {Promise<{ container: 'mkv', webm, reader, video, audio, duration, blob, meta, infoExtra, tags, chapters, sparse? }>}
   *
   * Fast path: a finished file has Cues (keyframe times + cluster positions).
   * Then only the headers and the Cues are read, and the video track holds just
   * the keyframes (`sparse`); remuxRange indexes the needed clusters itself.
   */
  async function demux(blob, onProgress = () => {}, opts = {}) {
    const F = opener(blob, 256 * 1024);
    const { R, size, head } = F;
    if (size < 16) throw new Error('Not a Matroska/WebM file');
    const h0 = await head(0);
    if (h0.id !== ID.EBML) throw new Error('Not a Matroska/WebM file');
    const ebml = await R.readDirect(h0.data, h0.size);
    let docType = 'matroska';
    for (const e of children(ebml)) if (e.id === ID.DocType) docType = strOf(ebml, e);
    let p = h0.data + h0.size;
    let seg = await head(p);
    while (seg.id !== ID.Segment) { // skip Void / anything before the Segment
      if (seg.size < 0) throw new Error('No Matroska segment found');
      p = seg.data + seg.size;
      if (p >= size) throw new Error('No Matroska segment found');
      seg = await head(p);
    }
    const segStart = seg.data;
    const segEnd = seg.size < 0 ? size : Math.min(size, seg.data + seg.size);

    let tsScale = 1e6, infoDuration = 0, infoExtra = null, tags = null, chapters = null, tracks = [];
    const seeks = new Map(); // element id → absolute position (from SeekHeads)
    const readSeekHead = async (pos) => {
      const h = await head(pos);
      if (h.id !== ID.SeekHead || h.size < 0 || h.size > 1024 * 1024) return;
      const u8 = await R.readDirect(h.data, h.size);
      for (const e of children(u8)) {
        if (e.id !== ID.Seek) continue;
        let id = 0, at = -1;
        for (const x of children(u8, e.data, e.end)) {
          if (x.id === ID.SeekID) id = uintOf(u8, x);
          else if (x.id === ID.SeekPosition) at = uintOf(u8, x);
        }
        if (id && at >= 0 && !seeks.has(id)) seeks.set(id, segStart + at);
      }
    };
    // Header elements: Info, Tracks, Chapters, Tags (+ SeekHeads).
    const readHeader = async (h, pos) => {
      if (h.id === ID.Info) {
        const u8 = await R.readDirect(h.data, h.size);
        const keep = [];
        for (const e of children(u8)) {
          if (e.id === ID.TimestampScale) tsScale = uintOf(u8, e) || 1e6;
          else if (e.id === ID.Duration) infoDuration = floatOf(u8, e);
          else if (e.id === ID.DateUTC || e.id === ID.Title) keep.push(u8.slice(e.start, e.end));
        }
        if (keep.length) { infoExtra = new Uint8Array(keep.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of keep) { infoExtra.set(x, o); o += x.length; } }
      } else if (h.id === ID.Tracks && !tracks.length) {
        const u8 = await R.readDirect(h.data, h.size);
        for (const e of children(u8)) if (e.id === ID.TrackEntry) tracks.push(parseTrack(u8, e));
      } else if (h.id === ID.Chapters && !chapters && h.size >= 0 && h.size < 4 * 1024 * 1024) {
        chapters = await R.readDirect(h.data, h.size);
      } else if (h.id === ID.Tags && !tags && h.size >= 0 && h.size < 4 * 1024 * 1024) {
        tags = filterTags(await R.readDirect(h.data, h.size));
      } else if (h.id === ID.SeekHead) await readSeekHead(pos);
    };

    // Everything before the first cluster.
    let q = seg.data;
    while (q + 2 < segEnd) {
      const h = await head(q);
      if (h.id === ID.Cluster) break;
      if (h.size < 0) throw new Error('Broken Matroska file');
      await readHeader(h, q);
      q = h.data + h.size;
    }
    const firstCluster = q;
    const vT = tracks.find((t) => t.type === 1), aT = tracks.find((t) => t.type === 2);
    if (!vT && !(opts.audioOk && aT)) throw new Error('No video track found');
    // All other tracks are copied too: more sound tracks (languages, commentary), subtitles, more video.
    const oT = tracks.filter((t) => t !== vT && t !== aT && (t.type === 1 || t.type === 2 || t.type === 17));
    const result = (video, audio, duration, sparse, others = []) => {
      onProgress(1);
      // All sound tracks as they are listed (Just cut it: sound only); their blocks come from audio/others or indexRange.
      const soundTracks = tracks.filter((t) => t.type === 2).map((t) => trackInfo(t, false, { samples: { count: 0 }, start: 0, duration: 0 }));
      return { container: 'mkv', webm: docType === 'webm', reader: R, video, audio, others, soundTracks, trackCount: (vT ? 1 : 0) + (aT ? 1 : 0) + oT.length, duration, blob, meta: {}, infoExtra, tags, chapters, tsScale, sparse };
    };
    const buildOthers = (blocks) => oT.map((t) => buildTrack(t, blocks.get(t.number), tsScale, t.type === 1)).filter(Boolean);

    // Fast path: Cues.
    if (vT && !opts.full && seeks.has(ID.Cues)) {
      try {
        // A second SeekHead (mkvmerge puts one at the end) can list more.
        if (seeks.has(ID.SeekHead)) await readSeekHead(seeks.get(ID.SeekHead));
        for (const id of [ID.Chapters, ID.Tags]) {
          if (!seeks.has(id)) continue;
          const at = seeks.get(id), h = await head(at);
          if (h.id === id) await readHeader(h, at);
        }
        const ch = await head(seeks.get(ID.Cues));
        if (ch.id !== ID.Cues || ch.size < 0) throw new Error('no cues');
        const u8 = await R.readDirect(ch.data, ch.size);
        const cues = [];
        for (const cp of children(u8)) {
          if (cp.id !== ID.CuePoint) continue;
          let time = -1;
          for (const x of children(u8, cp.data, cp.end)) {
            if (x.id === ID.CueTime) time = uintOf(u8, x);
            else if (x.id === ID.CueTrackPositions && time >= 0) {
              let track = 0, pos = -1;
              for (const y of children(u8, x.data, x.end)) {
                if (y.id === ID.CueTrack) track = uintOf(u8, y);
                else if (y.id === ID.CueClusterPosition) pos = uintOf(u8, y);
              }
              if (track === vT.number && pos >= 0) cues.push({ t: (time * tsScale) / 1e9, pos: segStart + pos });
            }
          }
        }
        cues.sort((x, y) => x.t - y.t);
        const keys = cues.filter((c, i) => i === 0 || c.t > cues[i - 1].t + 1e-9);
        if (keys.length >= 2 && keys.every((c, i) => i === 0 || c.pos >= keys[i - 1].pos)) {
          // Length: from Info, else from the last clusters.
          let duration = (infoDuration * tsScale) / 1e9;
          if (!(duration > keys[keys.length - 1].t)) {
            const blocks = newBlocks([vT, aT]);
            await F.scanClusters(keys[keys.length - 1].pos, segEnd, blocks);
            const lv = buildTrack(vT, blocks.get(vT.number), tsScale, true), la = aT ? buildTrack(aT, blocks.get(aT.number), tsScale, false) : null;
            duration = Math.max(lv ? lv.duration : 0, la ? la.duration : 0, keys[keys.length - 1].t);
          }
          const n = keys.length;
          const pts = Float64Array.from(keys, (c) => c.t);
          const dur = Float64Array.from(keys, (c, i) => (i + 1 < n ? keys[i + 1].t : duration) - c.t);
          const video = trackInfo(vT, true, {
            samples: { count: n, offsets: Float64Array.from(keys, (c) => c.pos), sizes: new Uint32Array(n), pts, dur, sync: new Uint8Array(n).fill(1), flags: new Uint8Array(n) },
            start: Math.max(0, pts[0]), duration, keyframesOnly: true,
          });
          const audio = aT ? trackInfo(aT, false, { samples: { count: 0, offsets: new Float64Array(0), sizes: new Uint32Array(0), pts: new Float64Array(0), dur: new Float64Array(0), sync: new Uint8Array(0), flags: new Uint8Array(0) }, start: 0, duration }) : null;
          return result(video, audio, duration, { vT, aT, oT, firstCluster, segEnd });
        }
      } catch (e) { /* no usable Cues: read everything */ }
    }

    // Full scan: every block of the file.
    const blocks = newBlocks([vT, aT, ...oT]);
    // Tags / Chapters may come after the clusters.
    await opener(blob).scanClusters(firstCluster, segEnd, blocks, onProgress, readHeader);
    const video = vT ? buildTrack(vT, blocks.get(vT.number), tsScale, true) : null;
    const audio = aT ? buildTrack(aT, blocks.get(aT.number), tsScale, false) : null;
    if (vT ? !video : !audio) throw new Error(vT ? 'No video track found' : 'No sound found');
    return result(video, audio, Math.max(video ? video.duration : 0, audio ? audio.duration : 0), null, buildOthers(blocks));
  }

  /**
   * Losslessly copy [tIn, tOut] of a demuxed Matroska/WebM file into a new one,
   * streaming the bytes to `write(u8)`. Same rules as MP4.remuxRange: the copy
   * starts at the keyframe before tIn; with opts.exactEnd it ends right after the
   * last frame before tOut. Tracks, codec data, date, title and tags are kept.
   */
  /**
   * Only keyframes known (Cues, `d.sparse`): index the blocks of every track in the
   * clusters around [tIn, tOut] — from one keyframe before the start (sound) to a
   * second past the end (reordered frames). Returns { video, audio, others }.
   */
  async function indexRange(d, tIn, tOut, onProgress = () => {}) {
    const S = d.sparse, ks = d.video.samples;
    let i0 = global.MP4.keyframeBefore(d.video, tIn);
    i0 = Math.max(0, i0 - 1);
    let i1 = i0 + 1;
    while (i1 < ks.count && ks.pts[i1] < tOut + 1) i1++;
    const to = i1 < ks.count ? ks.offsets[i1] : S.segEnd;
    const F = opener(d.blob);
    const blocks = newBlocks([S.vT, S.aT, ...S.oT]);
    await F.scanClusters(ks.offsets[i0], to, blocks, onProgress);
    const video = buildTrack(S.vT, blocks.get(S.vT.number), d.tsScale, true);
    const audio = S.aT ? buildTrack(S.aT, blocks.get(S.aT.number), d.tsScale, false) : null;
    const others = S.oT.map((t) => buildTrack(t, blocks.get(t.number), d.tsScale, t.type === 1)).filter(Boolean);
    return { video, audio, others };
  }

  async function remuxRange(d, tIn, tOut, write, onProgress = () => {}) {
    if (d.sparse) {
      const { video, audio, others } = await indexRange(d, tIn, tOut, (f) => onProgress(f * 0.2));
      if (!video) throw new Error('No video frames in this part');
      return remuxRange({ ...d, video, audio, others, sparse: null }, tIn, tOut, write, (f) => onProgress(0.2 + f * 0.8));
    }
    const v = d.video, a = d.audio, vs = v.samples;
    const k0 = global.MP4.keyframeBefore(v, tIn);
    let last = k0;
    for (let i = k0; i < vs.count; i++) { if (vs.pts[i] < tOut - 1e-6) last = i; else if (vs.sync[i] && vs.pts[i] >= tOut) break; }
    const k1 = last + 1;
    let base = Infinity, end = 0;
    for (let i = k0; i < k1; i++) { base = Math.min(base, vs.pts[i]); end = Math.max(end, vs.pts[i] + vs.dur[i]); }
    end = Math.min(end, Math.max(tOut, base + 0.04));

    // Tracks keep their order from the source file, numbered 1, 2, 3 …
    const others = (d.others || []).filter((t) => t.samples.count);
    const num = new Map([v, a, ...others].filter(Boolean).sort((x, y) => x.id - y.id).map((t, i) => [t, i + 1]));
    const mux = new Muxer({ webm: d.webm, video: { raw: v.raw, n: num.get(v) }, audio: a ? { raw: a.raw, n: num.get(a) } : null, others: others.map((t) => ({ raw: t.raw, n: num.get(t) })) });
    mux.infoExtra = d.infoExtra;
    mux.tags = d.tags;
    mux.chapters = d.chapters ? cutChapters(d.chapters, base, end, d.duration) : null;
    for (let i = k0; i < k1; i++) mux.addLazy('video', vs.sizes[i], vs.pts[i] - base, vs.dur[i], !!vs.sync[i], { t: v, i }, vs.flags[i]);
    if (a) {
      const as = a.samples;
      for (let i = 0; i < as.count; i++) {
        if (as.pts[i] < base - 1e-6 || as.pts[i] >= end) continue;
        mux.addLazy('audio', as.sizes[i], as.pts[i] - base, as.dur[i], true, { t: a, i }, as.flags[i]);
      }
      if (!mux.audio.blocks.length) mux.audio = null;
    }
    others.forEach((t, k) => {
      const s = t.samples, mt = mux.others[k];
      for (let i = 0; i < s.count; i++) {
        if (s.pts[i] < base - 1e-6 || s.pts[i] >= end) continue;
        const bd = s.bd && s.bd[i] >= 0 ? Math.min(s.bd[i], end - s.pts[i]) : -1;
        mux.addLazy(mt, s.sizes[i], s.pts[i] - base, t.type === 'subtitle' ? Math.max(0, bd) : s.dur[i], t.type === 'video' ? !!s.sync[i] : true, { t, i }, s.flags[i], bd);
      }
    });
    mux.others = mux.others.filter((t) => t.blocks.length);
    const { parts } = mux.build();
    await global.MP4.writeParts(parts, d.blob, write, onProgress);
    return { base, duration: end - base };
  }

  /**
   * Just cut it, sound only: copy the blocks of one sound track `t` (with its
   * blocks indexed) in [tIn, tOut] 1:1 into a Matroska / WebM file of its own —
   * for codecs that have no plainer file of their own (Vorbis, ALAC …).
   * Date, title, tags and the chapters of the cut are kept.
   */
  async function remuxSound(d, t, tIn, tOut, write, onProgress = () => {}) {
    const s = t.samples;
    const mux = new Muxer({ webm: d.webm, video: null, audio: { raw: t.raw, n: 1 } });
    let base = null, end = 0;
    for (let i = 0; i < s.count; i++) {
      if (s.pts[i] + s.dur[i] <= tIn + 1e-6 || s.pts[i] >= tOut - 1e-6) continue;
      if (base == null) base = s.pts[i];
      mux.addLazy('audio', s.sizes[i], s.pts[i] - base, s.dur[i], true, { t, i }, s.flags[i]);
      end = Math.max(end, s.pts[i] + s.dur[i]);
    }
    if (base == null) throw new Error('No sound in this part');
    mux.infoExtra = d.infoExtra;
    mux.tags = d.tags;
    mux.chapters = d.chapters ? cutChapters(d.chapters, base, end, d.duration) : null;
    const { parts } = mux.build();
    await global.MP4.writeParts(parts, d.blob, write, onProgress);
    return { base, duration: end - base };
  }

  global.MKV = { Muxer, demux, remuxRange, indexRange, remuxSound, cutChapters };
})(typeof window !== 'undefined' ? window : globalThis);

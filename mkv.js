/*
 * Videcutto — Matroska / WebM writer (no dependencies).
 *
 * MKV.Muxer collects encoded video and audio chunks (from WebCodecs) and
 * writes one Matroska file (DocType "matroska") or WebM file (DocType "webm",
 * only VP8/VP9/AV1 + Opus). Layout:
 *   EBML header · Segment { SeekHead · Info · Tracks · Cluster … · Cues }
 * Sizes are known at the end, so every element gets its exact size; the
 * chunks' bytes are handed to the Blob without copying.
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
      if (k instanceof Uint8Array) { parts.push(k); size += k.length; } else { for (const p of k.parts) parts.push(p); size += k.size; }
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
      this.video = opts.video ? { ...opts.video, n: 1, blocks: [], description: null } : null;
      this.audio = opts.audio ? { ...opts.audio, n: opts.video ? 2 : 1, blocks: [], description: null } : null;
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

    _trackEntry(t, video) {
      const kids = [uEl(ID.TrackNumber, t.n), uEl(ID.TrackUID, t.n), uEl(ID.TrackType, video ? 1 : 2), uEl(ID.FlagLacing, 0)];
      if (video) {
        kids.push(sEl(ID.CodecID, VIDEO_IDS[t.codec]));
        const priv = t.codec === 'av1' ? av1C(t.codecString) : (t.codec === 'avc' || t.codec === 'hevc') ? t.description : null;
        if (priv && priv.length) kids.push(bEl(ID.CodecPrivate, priv));
        if (t.fps) kids.push(uEl(ID.DefaultDuration, Math.round(1e9 / t.fps)));
        kids.push(el(ID.Video, uEl(ID.PixelWidth, t.width), uEl(ID.PixelHeight, t.height)));
      } else {
        kids.push(sEl(ID.CodecID, AUDIO_IDS[t.codec]));
        if (t.codec === 'opus') {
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
      const ms = (s) => Math.round(s * 1000);
      // Merge both tracks by time; video keeps its decode order.
      const v = this.video ? this.video.blocks : [], a = this.audio ? this.audio.blocks : [];
      const order = [];
      for (let i = 0, j = 0; i < v.length || j < a.length;) {
        if (j >= a.length || (i < v.length && v[i].pts <= a[j].pts)) order.push([this.video, v[i++]]);
        else order.push([this.audio, a[j++]]);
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
        h[3] = b.key ? 0x80 : 0;
        return el(ID.SimpleBlock, h, b.data);
      })));

      const info = el(ID.Info, uEl(ID.TimestampScale, 1000000), fEl(ID.Duration, duration * 1000), sEl(ID.MuxingApp, 'Videcutto'), sEl(ID.WritingApp, 'Videcutto'));
      const tracks = el(ID.Tracks, this.video && this._trackEntry(this.video, true), this.audio && this._trackEntry(this.audio, false));

      // Positions are relative to the start of the Segment's data. The SeekHead
      // has a fixed size (8-byte positions), so it can be built before knowing them.
      const seekEntry = (id, pos) => el(ID.Seek, bEl(ID.SeekID, idBytes(id)), el(ID.SeekPosition, (() => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(pos)); return b; })()));
      const seekHead = (pInfo, pTracks, pCues) => el(ID.SeekHead, seekEntry(ID.Info, pInfo), seekEntry(ID.Tracks, pTracks), seekEntry(ID.Cues, pCues));
      const shSize = seekHead(0, 0, 0).size;
      const pInfo = shSize, pTracks = pInfo + info.size;
      let pos = pTracks + tracks.size;
      const cuePoints = [];
      clusters.forEach((c, i) => {
        if (c.cue || (!this.video && i % 2 === 0)) cuePoints.push(el(ID.CuePoint, uEl(ID.CueTime, c.time), el(ID.CueTrackPositions, uEl(ID.CueTrack, (this.video || this.audio).n), uEl(ID.CueClusterPosition, pos))));
        pos += clusterEls[i].size;
      });
      const cues = el(ID.Cues, ...cuePoints);
      const segment = el(ID.Segment, seekHead(pInfo, pTracks, pos), info, tracks, ...clusterEls, cues);

      const header = el(ID.EBML, uEl(ID.EBMLVersion, 1), uEl(ID.EBMLReadVersion, 1), uEl(ID.EBMLMaxIDLength, 4), uEl(ID.EBMLMaxSizeLength, 8),
        sEl(ID.DocType, this.webm ? 'webm' : 'matroska'), uEl(ID.DocTypeVersion, 4), uEl(ID.DocTypeReadVersion, 2));
      const type = this.webm ? (this.video ? 'video/webm' : 'audio/webm') : 'video/x-matroska';
      return new Blob([...header.parts, ...segment.parts], { type });
    }
  }

  global.MKV = { Muxer };
})(typeof window !== 'undefined' ? window : globalThis);

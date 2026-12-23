/*
 * Videcutto — preview players for Just cut it.
 *
 * CutPreview.native(video): the browser plays the file itself (MP4, MOV, MKV, WebM).
 * CutPreview.legacy(demux, video, canvas): AVI and FLV, which browsers can't play:
 *   - H.264 / H.265 the browser can decode: windows of the file are repacked into
 *     MP4 in memory (no re-encoding) and played in the <video>, window after window;
 *   - MJPEG: the frames are drawn one by one on the <canvas>, with the sound;
 *   - anything else (Xvid/DivX, VP6 …): no picture, only the sound.
 *   The sound (MP3, AAC, PCM …) is made into small files decodeAudioData knows.
 * Both players offer: time, paused, seek(t), play(), pause(), destroy(), onupdate.
 */
(function (global) {
  'use strict';

  const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');
  const concat = (arr) => { const o = new Uint8Array(arr.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of arr) { o.set(x, p); p += x.length; } return o; };

  // ---------------------------------------------------------------------------
  // Native: the <video> element plays the file.
  // ---------------------------------------------------------------------------
  function native(video) {
    const p = {
      mode: 'native', hint: '', onupdate: null,
      get time() { return video.currentTime; },
      get paused() { return video.paused; },
      seek(t) { if (video.fastSeek && Math.abs(video.currentTime - t) > 2) video.fastSeek(t); else video.currentTime = t; },
      play() { video.muted = false; return video.play(); },
      pause() { video.pause(); },
      destroy() { video.removeEventListener('seeked', onSeeked); },
    };
    const onSeeked = () => { if (p.onupdate) p.onupdate(); };
    video.addEventListener('seeked', onSeeked);
    return p;
  }

  // ---------------------------------------------------------------------------
  // H.264 / H.265 from AVI (Annex B) → length-prefixed samples + avcC / hvcC
  // ---------------------------------------------------------------------------
  function nalUnits(u8) {
    const out = [];
    let start = -1;
    for (let i = 0; i + 2 < u8.length; i++) {
      if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1) {
        if (start >= 0) { let e = i; while (e > start && u8[e - 1] === 0) e--; out.push(u8.subarray(start, e)); }
        start = i + 3; i += 2;
      }
    }
    if (start >= 0 && start < u8.length) out.push(u8.subarray(start));
    return out;
  }
  const isAnnexB = (u8) => u8.length > 4 && u8[0] === 0 && u8[1] === 0 && (u8[2] === 1 || (u8[2] === 0 && u8[3] === 1));
  function toLengthPrefixed(u8, hevc) {
    const nals = nalUnits(u8).filter((n) => n.length && (hevc ? ((n[0] >> 1) & 0x3F) !== 35 : (n[0] & 0x1F) !== 9)); // drop access unit delimiters
    const out = new Uint8Array(nals.reduce((s, n) => s + 4 + n.length, 0));
    const v = new DataView(out.buffer);
    let p = 0;
    for (const n of nals) { v.setUint32(p, n.length); out.set(n, p + 4); p += 4 + n.length; }
    return out;
  }
  const rbsp = (n) => { const o = []; for (let i = 0; i < n.length; i++) { if (i >= 2 && n[i] === 3 && n[i - 1] === 0 && n[i - 2] === 0) continue; o.push(n[i]); } return Uint8Array.from(o); };
  function avcC(sps, pps) {
    return concat([Uint8Array.of(1, sps[1], sps[2], sps[3], 0xFF, 0xE1, sps.length >> 8, sps.length & 255), sps, Uint8Array.of(1, pps.length >> 8, pps.length & 255), pps]);
  }
  function hvcC(vps, sps, pps) {
    const r = rbsp(sps); // r[0..1] NAL header, r[2] vps id/sub layers, r[3..] profile_tier_level
    const head = Uint8Array.of(1, r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12], r[13], r[14], 0xF0, 0x00, 0xFC, 0xFD, 0xF8, 0xF8, 0, 0, 0x0F, 3);
    const arr = (type, n) => concat([Uint8Array.of(0x80 | type, 0, 1, n.length >> 8, n.length & 255), n]);
    return concat([head, arr(32, vps), arr(33, sps), arr(34, pps)]);
  }

  // Video configuration for the MP4 windows: { codec, description, codecString, prep(u8) }.
  async function videoConfig(d, reader) {
    const v = d.video, hevc = v.codec === 'hevc';
    if (v.codec !== 'avc' && !hevc) return null;
    if (d.container === 'flv' || v.nal === 'avcc' || v.nal === 'hvcc') {
      const desc = v.description;
      if (!desc) return null;
      const codecString = hevc ? global.MP4.hevcCodecString('hvc1', desc) : `avc1.${hex2(desc[1])}${hex2(desc[2])}${hex2(desc[3])}`;
      return { codec: v.codec, description: desc, codecString, prep: (u8) => u8 };
    }
    // Annex B: find the parameter sets in the first keyframes.
    const s = v.samples;
    let vps = null, sps = null, pps = null;
    for (let i = 0, seen = 0; i < s.count && seen < 5 && !(sps && pps && (vps || !hevc)); i++) {
      if (!s.sync[i] || !s.sizes[i]) continue;
      seen++;
      for (const n of nalUnits(await reader.read(s.offsets[i], s.sizes[i]))) {
        const t = hevc ? (n[0] >> 1) & 0x3F : n[0] & 0x1F;
        if (hevc ? t === 32 : false) vps = vps || n.slice();
        if (t === (hevc ? 33 : 7)) sps = sps || n.slice();
        if (t === (hevc ? 34 : 8)) pps = pps || n.slice();
      }
    }
    if (!sps || !pps || (hevc && !vps)) return null;
    const description = hevc ? hvcC(vps, sps, pps) : avcC(sps, pps);
    const codecString = hevc ? global.MP4.hevcCodecString('hvc1', description) : `avc1.${hex2(sps[1])}${hex2(sps[2])}${hex2(sps[3])}`;
    return { codec: v.codec, description, codecString, prep: (u8) => (isAnnexB(u8) ? toLengthPrefixed(u8, hevc) : u8) };
  }

  // ---------------------------------------------------------------------------
  // Sound: samples → a small file decodeAudioData understands.
  // ---------------------------------------------------------------------------
  const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  function adts(frame, asc, sampleRate, channels) {
    let obj = 2, fi = AAC_RATES.indexOf(sampleRate), ch = channels;
    if (asc && asc.length >= 2) { obj = asc[0] >> 3; fi = ((asc[0] & 7) << 1) | (asc[1] >> 7); ch = (asc[1] >> 3) & 0x0F; }
    if (fi < 0) fi = 4;
    const len = frame.length + 7;
    const h = Uint8Array.of(0xFF, 0xF1, ((Math.max(1, Math.min(4, obj)) - 1) << 6) | (fi << 2) | ((ch >> 2) & 1), ((ch & 3) << 6) | (len >> 11), (len >> 3) & 0xFF, ((len & 7) << 5) | 0x1F, 0xFC);
    return concat([h, frame]);
  }
  function wav(data, rate, channels, bits, format) {
    const h = new Uint8Array(44), v = new DataView(h.buffer);
    h.set([0x52, 0x49, 0x46, 0x46]); v.setUint32(4, 36 + data.length, true); h.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6D, 0x74, 0x20], 8);
    v.setUint32(16, 16, true); v.setUint16(20, format, true); v.setUint16(22, channels, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * channels * (bits >> 3), true); v.setUint16(32, channels * (bits >> 3), true); v.setUint16(34, bits, true);
    h.set([0x64, 0x61, 0x74, 0x61], 36); v.setUint32(40, data.length, true);
    return concat([h, data]);
  }
  // Can this sound be previewed? Returns a function (samples' bytes → file bytes) or null.
  function audioPacker(d) {
    const a = d.audio;
    if (!a) return null;
    const flvPcm = d.container === 'flv' && a.codec === 'pcm';
    if (a.codec === 'mp3' || a.codec === 'mp2') return (frames) => concat(frames);
    if (a.codec === 'aac') return (frames) => concat(frames.map((f) => (f[0] === 0xFF && (f[1] & 0xF0) === 0xF0 ? f : adts(f, a.description, a.sampleRate, a.channels))));
    if (a.codec === 'pcm' || flvPcm) return (frames) => wav(concat(frames), a.sampleRate, a.channels, a.bits || 16, 1);
    if (a.codec === 'pcmf') return (frames) => wav(concat(frames), a.sampleRate, a.channels, a.bits || 32, 3);
    if (a.codec === 'alaw' || a.codec === 'ulaw') return (frames) => wav(concat(frames), a.sampleRate, a.channels, 8, a.codec === 'alaw' ? 6 : 7);
    return null;
  }
  // Payload of a sample (FLV: without the tag's codec header).
  async function payload(reader, track, i) {
    const s = track.samples;
    const u8 = await reader.read(s.offsets[i], s.sizes[i]);
    return (s.hl ? u8.subarray(s.hl[i]) : u8).slice();
  }
  const lastAtOrBefore = (pts, n, t) => { let lo = 0, hi = n - 1, r = 0; while (lo <= hi) { const m = (lo + hi) >> 1; if (pts[m] <= t + 1e-6) { r = m; lo = m + 1; } else hi = m - 1; } return r; };

  // Plays the sound from time t on, in chunks of ~15 s scheduled back to back.
  class SoundPlayer {
    constructor(d, reader) { this.d = d; this.reader = reader; this.pack = audioPacker(d); this.ctx = null; this.nodes = []; this.gen = 0; }
    async check() {
      if (!this.pack) return false;
      try { const c = await this._chunk(this.d.audio.start || 0, 2); return !!(c && c.buffer.duration > 0); } catch (e) { return false; }
    }
    _context() { if (!this.ctx) this.ctx = new (global.AudioContext || global.webkitAudioContext)(); return this.ctx; }
    async _chunk(t, len) {
      const a = this.d.audio, s = a.samples;
      let i = lastAtOrBefore(s.pts, s.count, t);
      if (s.pts[i] > t + 1 && i > 0) i--;
      const start = s.pts[i], frames = [];
      let j = i;
      for (; j < s.count && s.pts[j] < t + len; j++) frames.push(await payload(this.reader, a, j));
      if (!frames.length) return null;
      const bytes = this.pack(frames);
      const buffer = await this._context().decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
      return { start, end: j < s.count ? s.pts[j] : start + buffer.duration, buffer };
    }
    // Starts at time t; returns the AudioContext time that matches t.
    async play(t) {
      this.stop();
      const gen = ++this.gen;
      const ctx = this._context();
      if (ctx.state === 'suspended') await ctx.resume();
      const first = await this._chunk(t, 15);
      if (!first || gen !== this.gen) return null;
      const t0 = ctx.currentTime + 0.05;
      const startNode = (c, at, offset) => { const n = ctx.createBufferSource(); n.buffer = c.buffer; n.connect(ctx.destination); n.start(at, Math.max(0, offset)); this.nodes.push(n); };
      startNode(first, t0, t - first.start);
      // Following chunks, each prepared while the one before plays.
      (async () => {
        let c = first;
        while (gen === this.gen && c.end < this.d.audio.duration - 0.01) {
          const next = await this._chunk(c.end, 15).catch(() => null);
          if (!next || gen !== this.gen) return;
          startNode(next, t0 + (next.start - t), 0);
          c = next;
          while (gen === this.gen && ctx.currentTime < t0 + (c.start - t) - 5) await new Promise((r) => setTimeout(r, 500));
        }
      })();
      return t0;
    }
    stop() { this.gen++; for (const n of this.nodes) { try { n.stop(); } catch (e) { /* ignore */ } } this.nodes = []; }
    destroy() { this.stop(); if (this.ctx) this.ctx.close().catch(() => {}); this.ctx = null; }
  }

  // ---------------------------------------------------------------------------
  // MJPEG: some cameras leave out the Huffman tables (standard ones are implied).
  // ---------------------------------------------------------------------------
  const DHT = (() => {
    const t = (cls, bits, vals) => [cls, ...bits, ...vals];
    const dcL = t(0x00, [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const dcC = t(0x01, [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const acL = t(0x10, [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7D], [
      0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xA1, 0x08,
      0x23, 0x42, 0xB1, 0xC1, 0x15, 0x52, 0xD1, 0xF0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0A, 0x16, 0x17, 0x18, 0x19, 0x1A, 0x25, 0x26, 0x27, 0x28,
      0x29, 0x2A, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3A, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4A, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
      0x5A, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6A, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7A, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
      0x8A, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9A, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7, 0xA8, 0xA9, 0xAA, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6,
      0xB7, 0xB8, 0xB9, 0xBA, 0xC2, 0xC3, 0xC4, 0xC5, 0xC6, 0xC7, 0xC8, 0xC9, 0xCA, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8, 0xD9, 0xDA, 0xE1, 0xE2,
      0xE3, 0xE4, 0xE5, 0xE6, 0xE7, 0xE8, 0xE9, 0xEA, 0xF1, 0xF2, 0xF3, 0xF4, 0xF5, 0xF6, 0xF7, 0xF8, 0xF9, 0xFA]);
    const acC = t(0x11, [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77], [
      0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
      0xA1, 0xB1, 0xC1, 0x09, 0x23, 0x33, 0x52, 0xF0, 0x15, 0x62, 0x72, 0xD1, 0x0A, 0x16, 0x24, 0x34, 0xE1, 0x25, 0xF1, 0x17, 0x18, 0x19, 0x1A, 0x26,
      0x27, 0x28, 0x29, 0x2A, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3A, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4A, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
      0x59, 0x5A, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6A, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7A, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
      0x88, 0x89, 0x8A, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9A, 0xA2, 0xA3, 0xA4, 0xA5, 0xA6, 0xA7, 0xA8, 0xA9, 0xAA, 0xB2, 0xB3, 0xB4,
      0xB5, 0xB6, 0xB7, 0xB8, 0xB9, 0xBA, 0xC2, 0xC3, 0xC4, 0xC5, 0xC6, 0xC7, 0xC8, 0xC9, 0xCA, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8, 0xD9, 0xDA,
      0xE2, 0xE3, 0xE4, 0xE5, 0xE6, 0xE7, 0xE8, 0xE9, 0xEA, 0xF2, 0xF3, 0xF4, 0xF5, 0xF6, 0xF7, 0xF8, 0xF9, 0xFA]);
    const body = [...dcL, ...acL, ...dcC, ...acC];
    return Uint8Array.from([0xFF, 0xC4, (body.length + 2) >> 8, (body.length + 2) & 255, ...body]);
  })();
  function withHuffman(jpg) {
    if (jpg[0] !== 0xFF || jpg[1] !== 0xD8) return jpg;
    for (let i = 2; i + 3 < jpg.length;) {
      if (jpg[i] !== 0xFF) break;
      const m = jpg[i + 1];
      if (m === 0xC4) return jpg; // has its own tables
      if (m === 0xDA) break; // start of scan without tables
      i += 2 + ((jpg[i + 2] << 8) | jpg[i + 3]);
    }
    return concat([jpg.subarray(0, 2), DHT, jpg.subarray(2)]);
  }

  // ---------------------------------------------------------------------------
  // Legacy player (AVI / FLV)
  // ---------------------------------------------------------------------------
  const CODEC_NAMES = { mpeg4: 'MPEG-4 (Xvid/DivX)', msmpeg4: 'MS-MPEG-4 (DivX 3)', h263: 'Sorenson H.263', vp6: 'VP6', vp6a: 'VP6', screen: 'Screen Video', screen2: 'Screen Video 2', hevc: 'H.265', avc: 'H.264', av1: 'AV1', vp9: 'VP9' };
  const AUDIO_NAMES = { ac3: 'AC-3', eac3: 'E-AC-3', dts: 'DTS', wma: 'WMA', adpcm: 'ADPCM', vorbis: 'Vorbis', nellymoser: 'Nellymoser', speex: 'Speex', opus: 'Opus', flac: 'FLAC' };

  async function legacy(d, video, canvas) {
    const v = d.video, a = d.audio, vs = v.samples;
    const reader = new global.MP4.BlobReader(d.blob);
    const sound = new SoundPlayer(d, reader);
    const fmt = d.container === 'avi' ? 'AVI' : 'FLV';
    const p = { mode: 'none', hint: '', onupdate: null, t: Math.max(0, v.start), playing: false };
    const update = () => { if (p.onupdate) p.onupdate(); };

    // Which preview is possible?
    let vcfg = null;
    try { vcfg = await videoConfig(d, reader); } catch (e) { vcfg = null; }
    if (vcfg && global.Render && await global.Render.canDecodeVideo({ codecString: vcfg.codecString, codedWidth: v.codedWidth || 1280, codedHeight: v.codedHeight || 720, description: vcfg.description })) p.mode = 'mp4';
    else if (v.codec === 'mjpeg') p.mode = 'mjpeg';
    // Sound inside the MP4 windows: AAC and MP3; otherwise played separately (or not at all).
    const muxAudio = p.mode === 'mp4' && a && (a.codec === 'aac' || a.codec === 'mp3');
    // Sound the MP4 windows can't hold (PCM …) plays alongside, as in the other modes.
    const soundOk = a && !muxAudio ? await sound.check() : false;
    const vName = CODEC_NAMES[v.codec] || v.codec.toUpperCase();
    const aName = a ? AUDIO_NAMES[a.codec] || a.codec.toUpperCase() : '';
    if (p.mode === 'mp4') p.hint = a && !muxAudio && !soundOk ? `Preview without sound: this browser can't play ${aName} sound. The cut keeps it.` : '';
    else if (p.mode === 'mjpeg') p.hint = `Browsers can't play ${fmt} files, so the preview shows the pictures one by one${soundOk ? ' with the sound' : a ? ` (no sound: ${aName} can't be played here)` : ''}. Cutting works anyway.`;
    else p.hint = `Browsers can't play ${fmt} files with ${vName} video, so there's no picture in the preview${soundOk ? ' — but you can hear the sound' : ''}. Cutting works anyway.`;
    p.canPlay = p.mode === 'mp4' || p.mode === 'mjpeg' || soundOk;

    video.hidden = p.mode !== 'mp4';
    canvas.hidden = p.mode === 'mp4';
    const cx = canvas.getContext('2d');
    canvas.width = v.width || 640; canvas.height = v.height || 360;
    const blank = (text) => {
      cx.fillStyle = '#1b1d22'; cx.fillRect(0, 0, canvas.width, canvas.height);
      cx.fillStyle = '#9aa0aa'; cx.font = `${Math.round(canvas.height / 14)}px system-ui, sans-serif`; cx.textAlign = 'center'; cx.textBaseline = 'middle';
      cx.fillText(text, canvas.width / 2, canvas.height / 2);
    };

    // --- Clock for the canvas modes (sound or wall clock) --------------------
    let clock = null; // { t, at, ctx? } — time t at context/wall time `at`
    const now = () => (clock && clock.ctx ? clock.ctx.currentTime : performance.now() / 1000);
    const clockTime = () => (clock ? clock.t + Math.max(0, now() - clock.at) : p.t);

    // --- MJPEG frames -----------------------------------------------------------
    let shown = -1, drawing = false, wantFrame = -1;
    const drawFrame = async (i) => {
      wantFrame = i;
      if (drawing) return;
      drawing = true;
      try {
        while (wantFrame !== shown) {
          const k = wantFrame;
          let j = k;
          while (j > 0 && !vs.sizes[j]) j--; // dropped frames repeat the one before
          const bmp = await createImageBitmap(new Blob([withHuffman(await payload(reader, v, j))], { type: 'image/jpeg' })).catch(() => null);
          if (bmp) { cx.drawImage(bmp, 0, 0, canvas.width, canvas.height); bmp.close(); } else blank('Picture can\'t be shown');
          shown = k;
        }
      } finally { drawing = false; }
    };

    // --- MP4 windows (H.264 / H.265) ------------------------------------------
    let win = null, next = null, building = null, pendingSeek = null;
    const buildWindow = async (t, len) => {
      const k0 = global.MP4.keyframeBefore(v, t);
      let k1 = k0 + 1;
      while (k1 < vs.count && !(vs.sync[k1] && vs.pts[k1] >= Math.max(t, vs.pts[k0]) + len)) k1++;
      let base = Infinity;
      for (let i = k0; i < k1; i++) base = Math.min(base, vs.pts[i]);
      const end = k1 < vs.count ? vs.pts[k1] : d.duration;
      const mux = new global.MP4.Muxer({
        video: { codec: vcfg.codec, width: v.width || 1280, height: v.height || 720, description: vcfg.description },
        audio: muxAudio ? { codec: a.codec, sampleRate: a.sampleRate, channels: a.channels, description: a.codec === 'aac' ? a.description : null } : null,
      });
      for (let i = k0; i < k1; i++) {
        if (!vs.sizes[i]) continue;
        mux.addVideo(vcfg.prep(await payload(reader, v, i)), vs.pts[i] - base, vs.dur[i], !!vs.sync[i]);
      }
      if (muxAudio) {
        const as = a.samples;
        for (let i = lastAtOrBefore(as.pts, as.count, base); i < as.count && as.pts[i] < end; i++) {
          if (as.pts[i] < base - 1e-6) continue;
          let f = await payload(reader, a, i);
          if (a.codec === 'aac' && f[0] === 0xFF && (f[1] & 0xF0) === 0xF0) f = f.subarray((f[1] & 1) ? 7 : 9); // ADTS → raw
          mux.addAudio(f, as.pts[i] - base, as.dur[i]);
        }
        if (!mux.audio.samples.length) mux.tracks = mux.tracks.filter((x) => x.kind !== 'audio');
      }
      return { base, end, url: URL.createObjectURL(mux.finalize()) };
    };
    const useWindow = (w, at, play) => new Promise((resolve) => {
      if (win && win !== w) URL.revokeObjectURL(win.url);
      win = w;
      video.src = w.url;
      video.addEventListener('loadedmetadata', () => {
        video.currentTime = Math.max(0, at - w.base);
        if (play) video.play().catch(() => {});
        resolve();
      }, { once: true });
    });
    const inWin = (w, t) => w && t >= w.base - 1e-6 && t < w.end - 0.02;

    // --- Common API -----------------------------------------------------------
    Object.defineProperty(p, 'time', {
      get() {
        if (p.mode === 'mp4' && win) return win.base + video.currentTime;
        return p.playing ? clockTime() : p.t;
      },
    });
    Object.defineProperty(p, 'paused', { get() { return !p.playing; } });

    p.seek = async (t) => {
      p.t = t;
      if (p.mode === 'mp4') {
        if (inWin(win, t)) { video.currentTime = t - win.base; return; }
        pendingSeek = t;
        if (building) return;
        while (pendingSeek != null) {
          const target = pendingSeek; pendingSeek = null;
          building = buildWindow(target, 1);
          try { await useWindow(await building, target, false); } catch (e) { /* ignore */ }
          building = null;
        }
        update();
      } else if (p.mode === 'mjpeg') {
        await drawFrame(lastAtOrBefore(vs.pts, vs.count, t));
        update();
      } else update();
    };

    let raf = 0;
    const tick = async () => {
      if (!p.playing) return;
      if (p.mode === 'mp4' && win) {
        const t = win.base + video.currentTime;
        // Prepare the next window ahead of time; switch at the end.
        if (!next && win.end < d.duration - 0.05 && win.end - t < 8) next = buildWindow(win.end, 20);
        if (next && (video.ended || t >= win.end - 0.03)) {
          const n = await next; next = null;
          if (p.playing) await useWindow(n, n.base, true);
        } else if (!next && video.ended) { p.pause(); update(); return; }
      } else if (p.mode === 'mjpeg') {
        const t = clockTime();
        if (t >= d.duration) { p.pause(); update(); return; }
        drawFrame(lastAtOrBefore(vs.pts, vs.count, t));
      } else if (clockTime() >= d.duration) { p.pause(); update(); return; }
      raf = requestAnimationFrame(tick);
    };
    p.play = async () => {
      if (!p.canPlay) return;
      p.playing = true;
      if (p.mode === 'mp4') {
        const t = win ? win.base + video.currentTime : p.t;
        // Playback needs a longer window than seeking.
        if (!win || win.end - t < 5) await useWindow(await buildWindow(t, 20), t, false);
        video.muted = !muxAudio;
        if (soundOk) await sound.play(t);
        await video.play().catch(() => {});
      } else {
        const t = p.t;
        const at = soundOk ? await sound.play(t) : null;
        clock = at != null ? { t, at, ctx: sound.ctx } : { t, at: performance.now() / 1000 };
      }
      raf = requestAnimationFrame(tick);
    };
    p.pause = () => {
      if (!p.playing) return;
      p.t = p.time;
      p.playing = false;
      cancelAnimationFrame(raf);
      if (p.mode === 'mp4') video.pause();
      sound.stop(); clock = null;
    };
    p.destroy = () => {
      p.pause();
      sound.destroy();
      if (win) URL.revokeObjectURL(win.url);
      if (next) next.then((n) => URL.revokeObjectURL(n.url)).catch(() => {});
      win = next = null;
      video.hidden = false; canvas.hidden = true;
    };

    const onSeeked = () => update();
    video.addEventListener('seeked', onSeeked);
    const destroy0 = p.destroy;
    p.destroy = () => { video.removeEventListener('seeked', onSeeked); destroy0(); };

    // First picture.
    if (p.mode === 'none') blank(a && soundOk ? '♪ Sound only — no picture in the preview' : 'No preview for this video');
    await p.seek(p.t);
    return p;
  }

  // No preview at all (fallback): only a playhead.
  function none(t, hint) {
    const p = { mode: 'none', hint, canPlay: false, onupdate: null, t, time: t, paused: true, play() {}, pause() {}, destroy() {} };
    p.seek = (x) => { p.time = p.t = x; if (p.onupdate) p.onupdate(); };
    return p;
  }

  global.CutPreview = { native, legacy, none, _test: { nalUnits, toLengthPrefixed, avcC, hvcC, adts, wav, withHuffman, DHT, videoConfig } };
})(typeof window !== 'undefined' ? window : globalThis);

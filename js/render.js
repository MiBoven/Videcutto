/*
 * render.js — Videcutto's export engine.
 *
 * Decodes the clips of the timeline with WebCodecs (hardware-accelerated where
 * the device supports it), composes every frame onto a canvas (fit with black
 * bars or a blurred background, rotation applied), encodes to H.264 or HEVC
 * plus AAC (Opus as fallback) and muxes everything into an MP4 via mp4.js.
 */
(function (global) {
  'use strict';

  const MP4 = global.MP4;
  const OUT_RATE = 48000;
  const OUT_CHANNELS = 2;

  // ---------------------------------------------------------------------------
  // Quality
  // ---------------------------------------------------------------------------
  // Bits per pixel per frame for the quality presets (at 30 fps).
  const QUALITY = { small: 0.05, standard: 0.08, high: 0.14 };

  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const isVideo = (s) => s && (s.kind === 'video' || !s.kind);

  // Display (rotation-applied) size of a source.
  function displaySize(src) {
    const r = src.rotation === 90 || src.rotation === 270;
    return r ? { w: src.height, h: src.width } : { w: src.width, h: src.height };
  }

  // 60 fps needs more bits than 30 fps, but not twice as many.
  const fpsFactor = (fps) => (fps <= 30 ? fps : 30 + (fps - 30) * 0.5);

  /** Bitrate a quality preset uses for a given size and frame rate. */
  function presetBitrate(quality, w, h, fps) {
    return Math.round(w * h * fpsFactor(fps) * (QUALITY[quality] || QUALITY.standard));
  }

  /**
   * Work out the final output parameters.
   * @param settings { width, height, fps, quality: small|standard|high|custom|target, bitrateMbps, targetMB, lockRes }
   * @param sources  all sources used on the timeline (videos and images)
   * @param duration timeline duration in seconds
   */
  // Frame rates: '23.976' / '29.97' / '59.94' are the exact NTSC rates (24000/1001 …).
  const NTSC = { '23.976': 24000 / 1001, '29.97': 30000 / 1001, '59.94': 60000 / 1001 };
  const fpsValue = (v) => NTSC[v] || Number(v) || 30;

  // Export formats: container, the video codecs it can hold (first = default), audio.
  const FORMATS = {
    mp4: { video: ['avc', 'hevc'], audio: ['aac', 'opus'] },
    mov: { video: ['avc', 'hevc'], audio: ['aac', 'pcm'] },
    mkv: { video: ['avc', 'hevc', 'vp9', 'av1'], audio: ['aac', 'opus'] },
    webm: { video: ['vp9', 'av1', 'vp8'], audio: ['opus'] },
    gif: { video: ['gif'], audio: [] },
    mp3: { video: [], audio: ['mp3'] },
    ogg: { video: [], audio: ['opus'] },
  };
  const GIF_MAX = 60; // seconds
  // Sound-only exports: bitrate from the quality setting.
  function audioOnlyBitrate(settings, duration) {
    const q = settings.quality;
    let b = q === 'small' ? 96_000 : q === 'high' ? 256_000 : 160_000;
    if (q === 'custom') b = (settings.bitrateMbps || 0.16) * 1e6;
    if (q === 'target') b = ((Math.max(0.2, settings.targetMB || 25) * 8e6 * 0.97) / Math.max(0.5, duration));
    const steps = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320].map((k) => k * 1000);
    if (settings.format === 'mp3') return steps.filter((x) => x <= b).pop() || 32_000; // MP3 knows fixed rates only
    return Math.round(Math.min(256_000, Math.max(32_000, b)));
  }

  function computeOutput(settings, sources, duration) {
    const vids = sources.filter(isVideo);
    const maxFps = vids.length ? Math.max(...vids.map((s) => s.frameRate || 30)) : 30;
    let fps;
    if (settings.fps === 'original') fps = Math.min(60, Math.round(maxFps));
    else fps = fpsValue(settings.fps);
    // Don't invent frames the sources don't have (stills are fine at any rate).
    if (vids.length && settings.fps !== 'original') fps = Math.min(fps, Math.max(24, Math.round(maxFps)));

    let w = even(settings.width || 1920), h = even(settings.height || 1080);
    let audioBitrate = 128_000;
    let bitrate;
    let scaled = false;
    let tooSmall = false; // the target file size can't be reached: the video needs a minimum bitrate

    if (settings.quality === 'custom') {
      bitrate = Math.round(Math.min(100, Math.max(0.1, settings.bitrateMbps || 5)) * 1e6);
    } else if (settings.quality === 'target') {
      const totalBits = Math.max(0.2, settings.targetMB || 25) * 8e6 * 0.96;
      const perSec = totalBits / Math.max(0.5, duration);
      audioBitrate = perSec > 1_000_000 ? 128_000 : perSec > 400_000 ? 96_000 : 64_000;
      tooSmall = perSec - audioBitrate < 120_000;
      bitrate = Math.max(120_000, perSec - audioBitrate);
      if (!settings.lockRes) {
        // Too few bits for this many pixels looks blocky — a smaller picture with
        // enough bits looks better. Keep at least ~0.06 bits per pixel.
        const need = w * h * fpsFactor(fps) * 0.06;
        if (bitrate < need) {
          const f = Math.max(Math.sqrt(bitrate / need), 240 / Math.min(w, h));
          w = even(w * f); h = even(h * f);
          scaled = true;
        }
      }
    } else {
      bitrate = presetBitrate(settings.quality, w, h, fps);
    }

    // Never spend more bits than the source videos have: re-encoding an already
    // compressed video (e.g. from Instagram or WhatsApp) at a higher bitrate
    // only makes the file bigger without improving quality.
    let capped = false;
    if (settings.quality !== 'custom') {
      const withRate = vids.filter((s) => s.videoBitrate > 0);
      const onlyVideos = withRate.length && withRate.length === sources.filter((x) => x.kind !== 'audio').length;
      if (onlyVideos) {
        const cap = Math.max(...withRate.map((s) => {
          const d = displaySize(s);
          const px = Math.min(1, (w * h) / (d.w * d.h));
          const fr = Math.min(1, fps / Math.max(1, s.frameRate || fps));
          return s.videoBitrate * Math.pow(px, 0.75) * Math.pow(fr, 0.5) * 0.75;
        }));
        if (cap < bitrate) { bitrate = Math.max(250_000, Math.round(cap)); capped = true; }
      }
    }
    const srcAudio = Math.max(0, ...vids.map((s) => s.audioBitrate || 0));
    if (srcAudio > 0 && !sources.some((x) => x.kind === 'audio')) audioBitrate = Math.min(audioBitrate, Math.max(64_000, Math.ceil(srcAudio / 32_000) * 32_000));

    const fmt = settings.format || 'mp4';
    if (fmt === 'mp3' || fmt === 'ogg') { audioBitrate = audioOnlyBitrate(settings, duration); bitrate = 0; tooSmall = false; scaled = false; capped = false; }
    if (fmt === 'gif') { bitrate = 0; audioBitrate = 0; tooSmall = false; capped = false; }
    return { width: w, height: h, fps, bitrate, audioBitrate, capped, scaled, tooSmall };
  }

  function estimateSize(out, duration, withAudio, format) {
    if (format === 'gif') return out.width * out.height * out.fps * duration * 0.12; // very rough: depends on how much moves
    if (format === 'mp3' || format === 'ogg') return (out.audioBitrate * duration) / 8 * 1.01;
    const audio = withAudio ? (format === 'mov' && out.pcm ? OUT_RATE * OUT_CHANNELS * 16 : out.audioBitrate) : 0;
    return ((out.bitrate + audio) * duration) / 8 * 1.02;
  }

  // ---------------------------------------------------------------------------
  // Drawing (shared by preview and export)
  // ---------------------------------------------------------------------------
  let blurCanvas = null;
  function getBlurCanvas() {
    if (!blurCanvas) {
      blurCanvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(32, 32) : document.createElement('canvas');
    }
    return blurCanvas;
  }

  // ---------------------------------------------------------------------------
  // Per-clip transform: crop, size, anchor + offset, rotation, flip
  // ---------------------------------------------------------------------------
  // crop: normalised rect in the source's display space (after its rotation metadata).
  // fit: 'fit' (whole clip visible) | 'fill' (canvas covered) | 'free' (scale × fit size).
  // anchor: which point of the clip sits on the same point of the canvas.
  // dx, dy: extra offset as a fraction of the canvas width/height.
  // sx, sy: extra stretch of width/height (free size, 1 = none).
  // rotMode — how a turn that isn't a multiple of 90° behaves:
  //   'free'  the picture keeps its size; whatever turns out of the canvas is cut off (default)
  //   'fit'   it gets smaller so the whole turned picture stays inside the canvas (before 0.13)
  //   'frame' it turns inside its own frame and zooms in, the corners are cut off (Crop tab)
  //   (rotFill: true from 0.13.0 = 'frame'.)
  const DEFAULT_TF = Object.freeze({
    crop: Object.freeze({ x: 0, y: 0, w: 1, h: 1 }), cropRatio: null,
    fit: 'fit', scale: 1, anchor: 'c', dx: 0, dy: 0, rot: 0, flipH: false, flipV: false,
    sx: 1, sy: 1, rotFill: false, rotMode: null, rotBase: null,
  });
  const rotModeOf = (t) => t.rotMode || (t.rotFill ? 'frame' : 'fit');
  const ANCHORS = { tl: [0, 0], t: [0.5, 0], tr: [1, 0], l: [0, 0.5], c: [0.5, 0.5], r: [1, 0.5], bl: [0, 1], b: [0.5, 1], br: [1, 1] };
  const tfOf = (tf) => (tf ? { ...DEFAULT_TF, ...tf, crop: { ...DEFAULT_TF.crop, ...(tf.crop || {}) } } : { ...DEFAULT_TF, crop: { ...DEFAULT_TF.crop } });

  /**
   * Where a clip lands on a W×H canvas. cw/ch: size of the cropped picture in
   * source pixels. Returns the centre (cx, cy), the drawn size of the picture
   * (dw, dh), the scale and the axis-aligned bounding box size (bbW, bbH).
   */
  function clipLayout(cw, ch, W, H, tfIn) {
    const t = tfOf(tfIn);
    // Size and anchoring follow the 90° part only (except 'fit'); 'frame' turns the rest inside the frame.
    const mode = rotModeOf(t);
    let outer = t.rot, fine = 0;
    if (mode !== 'fit') { outer = t.rotBase != null ? t.rotBase : Math.round(t.rot / 90) * 90; fine = t.rot - outer; }
    let rad = outer * Math.PI / 180;
    const c = Math.abs(Math.cos(rad)), s = Math.abs(Math.sin(rad));
    const free = t.fit === 'free' || t.fit === 'abs';
    const sx = free ? t.sx || 1 : 1, sy = free ? t.sy || 1 : 1;
    const bw0 = cw * c + ch * s, bh0 = cw * s + ch * c;
    const fitS = Math.min(W / bw0, H / bh0);
    const fillS = Math.max(W / bw0, H / bh0);
    // 'abs': the picture already has its size for an output width of absW (text).
    const sc = t.fit === 'abs' ? (W / (t.absW || W)) * t.scale : t.fit === 'fill' ? fillS : t.fit === 'free' ? fitS * t.scale : fitS;
    const dw = cw * sc * sx, dh = ch * sc * sy;
    const bbW = dw * c + dh * s, bbH = dw * s + dh * c;
    const [ax, ay] = ANCHORS[t.anchor] || ANCHORS.c;
    // Zoom that makes the turned picture cover its (unturned) frame.
    let fr = fine * Math.PI / 180;
    const fc = Math.abs(Math.cos(fr)), fs = Math.abs(Math.sin(fr));
    let k = fine ? Math.max((dw * fc + dh * fs) / dw, (dw * fs + dh * fc) / dh) : 1;
    if (mode === 'free') { rad += fr; fr = 0; k = 1; } // the whole frame turns, same size
    return {
      cx: ax * (W - bbW) + bbW / 2 + t.dx * W,
      cy: ay * (H - bbH) + bbH / 2 + t.dy * H,
      dw, dh, s: sc, sx, sy, bbW, bbH, fitS, fillS, rad, fineRad: fr, k, t,
    };
  }

  /**
   * Draw one clip onto the canvas (background first).
   * src: VideoFrame / <video> / ImageBitmap / canvas; rawW/rawH its size;
   * metaRot: rotation stored in the file (clockwise degrees).
   * bgMode: 'blur' or anything else for the plain color bg.
   * shift: moves the picture inside its frame ({ x, y }, share of the picture; see holdShift).
   */
  function drawClip(ctx, src, rawW, rawH, metaRot, W, H, tfIn, bgMode, bg, fx, shift) {
    const r = ((metaRot || 0) % 360 + 360) % 360;
    const rotated = r === 90 || r === 270;
    const sw = rotated ? rawH : rawW, sh = rotated ? rawW : rawH;
    const g = clipLayout(sw * tfOf(tfIn).crop.w, sh * tfOf(tfIn).crop.h, W, H, tfIn);
    const t = g.t;

    ctx.save();
    if (bg !== null) { // null: draw only the clip (a layer of a composition)
      ctx.fillStyle = bg || '#000';
      ctx.fillRect(0, 0, W, H);
      if (bgMode === 'blur') drawBlurBg(ctx, src, rawW, rawH, r, sw, sh, W, H);
    }

    ctx.translate(g.cx, g.cy);
    if (fx) { // animation: offset (share of the canvas), turn, scale and blur
      if (fx.s <= 0.001) { ctx.restore(); return; }
      ctx.translate(fx.dx * W, fx.dy * H);
      ctx.rotate(fx.rot);
      ctx.scale(fx.s, fx.s);
      if (fx.blur > 0 && canFilter(ctx)) ctx.filter = `blur(${(fx.blur * 0.03 * Math.max(W, H)).toFixed(1)}px)`;
    }
    ctx.rotate(g.rad);
    ctx.scale(t.flipH ? -1 : 1, t.flipV ? -1 : 1);
    ctx.beginPath();
    ctx.rect(-g.dw / 2, -g.dh / 2, g.dw, g.dh);
    ctx.clip();
    if (g.fineRad) { ctx.rotate(g.fineRad); ctx.scale(g.k, g.k); } // straightened: turn inside the frame
    if (g.sx !== 1 || g.sy !== 1) ctx.scale(g.sx, g.sy);           // free size: stretch
    // Full (uncropped) picture positioned so that the crop rect fills the clip.
    const fw = sw * g.s, fh = sh * g.s;
    const x0 = -g.dw / g.sx / 2 - t.crop.x * fw, y0 = -g.dh / g.sy / 2 - t.crop.y * fh;
    ctx.translate(x0 + fw / 2 + (shift ? shift.x * fw : 0), y0 + fh / 2 + (shift ? shift.y * fh : 0));
    ctx.rotate(r * Math.PI / 180);
    ctx.imageSmoothingEnabled = true;
    // The expensive filter only pays off when the picture is really scaled.
    const zoom = g.s * g.k * (fx ? fx.s : 1);
    const same = Math.abs(zoom * g.sx - 1) < 0.01 && Math.abs(zoom * g.sy - 1) < 0.01;
    ctx.imageSmoothingQuality = same ? 'low' : 'high';
    ctx.drawImage(src, -rawW * g.s / 2, -rawH * g.s / 2, rawW * g.s, rawH * g.s);
    ctx.restore();
  }

  /** The other way round: which point of the picture (0…1, before the shift) is at p on the canvas? */
  function sourcePoint(sw, sh, W, H, tfIn, p) {
    const t = tfOf(tfIn), g = clipLayout(sw * t.crop.w, sh * t.crop.h, W, H, t);
    const turn = (x, y, a) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
    let [x, y] = turn(p.x - g.cx, p.y - g.cy, -g.rad);
    if (t.flipH) x = -x;
    if (t.flipV) y = -y;
    if (g.fineRad) { [x, y] = turn(x, y, -g.fineRad); x /= g.k; y /= g.k; }
    return { x: (x + g.dw / 2) / g.sx / (sw * g.s) + t.crop.x, y: (y + g.dh / 2) / g.sy / (sh * g.s) + t.crop.y };
  }

  /**
   * "Keep a point in place": how far the picture is shifted in the frame shown at media time t.
   * hold: { ref: { x, y } where the point stays, t: [], x: [], y: [] its place in every frame, … }
   */
  function holdShift(hold, t) {
    if (!hold || !hold.t.length) return null;
    let lo = 0, hi = hold.t.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (hold.t[m] <= t + 0.002) lo = m; else hi = m - 1; }
    return { x: hold.ref.x - hold.x[lo], y: hold.ref.y - hold.y[lo] };
  }

  // Cheap, universally supported blur: draw tiny, then scale up smoothly.
  function drawBlurBg(ctx, src, rawW, rawH, r, sw, sh, W, H) {
    const bc = getBlurCanvas();
    const small = 24;
    const bw = W >= H ? small : Math.max(4, Math.round(small * W / H));
    const bh = W >= H ? Math.max(4, Math.round(small * H / W)) : small;
    bc.width = bw; bc.height = bh;
    const bctx = bc.getContext('2d');
    const cover = Math.max(bw / sw, bh / sh);
    bctx.save();
    bctx.translate(bw / 2, bh / 2);
    bctx.rotate(r * Math.PI / 180);
    bctx.drawImage(src, -rawW * cover / 2, -rawH * cover / 2, rawW * cover, rawH * cover);
    bctx.restore();
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bc, -W * 0.05, -H * 0.05, W * 1.1, H * 1.1);
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }

  // ---------------------------------------------------------------------------
  // Capability checks
  // ---------------------------------------------------------------------------
  function hasWebCodecs() {
    return typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
  }

  function videoDecoderConfig(track) {
    const cfg = { codec: track.codecString, codedWidth: track.codedWidth, codedHeight: track.codedHeight };
    if (track.description) cfg.description = track.description;
    return cfg;
  }

  async function canDecodeVideo(track) {
    if (!hasWebCodecs() || !track.codecString) return false;
    try { return (await VideoDecoder.isConfigSupported(videoDecoderConfig(track))).supported === true; } catch (e) { return false; }
  }

  function audioDecoderConfig(track) {
    const cfg = { codec: track.codecString, sampleRate: track.sampleRate, numberOfChannels: track.channels };
    if (track.description && track.codec === 'aac') cfg.description = track.description;
    return cfg;
  }

  async function canDecodeAudio(track) {
    if (typeof AudioDecoder === 'undefined' || !track || !track.codecString) return false;
    try { return (await AudioDecoder.isConfigSupported(audioDecoderConfig(track))).supported === true; } catch (e) { return false; }
  }

  // H.264 level selection by frame size and macroblock rate.
  const AVC_LEVELS = [
    [0x1f, 3600, 108000], [0x20, 5120, 216000], [0x28, 8192, 245760], [0x2a, 8704, 522240],
    [0x32, 22080, 589824], [0x33, 36864, 983040], [0x34, 36864, 2073600],
  ];
  const HEVC_LEVELS = [ // level_idc, max luma samples, max luma rate
    [93, 983040, 33177600], [120, 2228224, 66846720], [123, 2228224, 133693440],
    [150, 8912896, 267386880], [153, 8912896, 534773760], [156, 8912896, 1069547520],
  ];

  function avcCodecs(w, h, fps) {
    const mbs = Math.ceil(w / 16) * Math.ceil(h / 16);
    const lvl = (AVC_LEVELS.find(([, fs, rate]) => mbs <= fs && mbs * fps <= rate) || AVC_LEVELS[AVC_LEVELS.length - 1])[0];
    const L = lvl.toString(16).toUpperCase().padStart(2, '0');
    return [`avc1.6400${L}`, `avc1.4D00${L}`, `avc1.4200${L}`, `avc1.42E0${L}`];
  }
  function hevcCodecs(w, h, fps) {
    const lum = w * h;
    const lvl = (HEVC_LEVELS.find(([, fs, rate]) => lum <= fs && lum * fps <= rate) || HEVC_LEVELS[HEVC_LEVELS.length - 1])[0];
    return [`hvc1.1.6.L${lvl}.B0`, `hev1.1.6.L${lvl}.B0`];
  }

  // VP9 profile 0 (8 bit) and AV1 main profile, level by picture size and rate.
  function vp9Codecs(w, h, fps) {
    const r = w * h * fps, lum = w * h;
    const lvl = lum <= 552960 && r <= 29491200 ? '31' : lum <= 2228224 && r <= 133693440 ? '41' : lum <= 8912896 && r <= 534773760 ? '51' : '61';
    return [`vp09.00.${lvl}.08`, 'vp09.00.10.08'];
  }
  function av1Codecs(w, h, fps) {
    const lum = w * h, r = lum * fps;
    const lvl = lum <= 665856 && r <= 24969600 ? '05' : lum <= 2359296 && r <= 66846720 ? '08' : lum <= 2359296 ? '09' : lum <= 8912896 && r <= 267386880 ? '12' : '13';
    return [`av01.0.${lvl}M.08`];
  }
  const softCodec = (codec) => codec === 'vp8' || codec === 'vp9' || codec === 'av1';
  const codecKind = (s) => (/^avc/.test(s) ? 'avc' : /^(hvc|hev)/.test(s) ? 'hevc' : /^vp09/.test(s) ? 'vp9' : /^av01/.test(s) ? 'av1' : s === 'vp8' ? 'vp8' : s);

  async function pickVideoEncoder(codec, w, h, fps, bitrate) {
    const list = codec === 'hevc' ? hevcCodecs(w, h, fps) : codec === 'vp9' ? vp9Codecs(w, h, fps) : codec === 'av1' ? av1Codecs(w, h, fps) : codec === 'vp8' ? ['vp8'] : avcCodecs(w, h, fps);
    // Hardware first with every profile: a hardware encoder that only does
    // Main or Baseline is much faster than software with High.
    for (const hw of ['prefer-hardware', 'no-preference']) {
      for (const c of list) {
        // VP8/VP9/AV1 mostly run in software: their "quality" mode is many times slower.
        const cfg = { codec: c, width: w, height: h, bitrate, framerate: fps, bitrateMode: 'variable', latencyMode: softCodec(codec) ? 'realtime' : 'quality', hardwareAcceleration: hw };
        if (codec === 'hevc') cfg.hevc = { format: 'hevc' }; else if (codec === 'avc') cfg.avc = { format: 'avc' };
        try {
          const r = await VideoEncoder.isConfigSupported(cfg);
          if (r.supported) return r.config || cfg;
        } catch (e) { /* try next */ }
      }
    }
    return null;
  }

  /** Can this browser encode the codec (avc, hevc, vp8, vp9, av1) at all? */
  async function canEncodeVideo(codec) {
    if (!hasWebCodecs()) return false;
    return !!(await pickVideoEncoder(codec, 1280, 720, 30, 2_000_000));
  }
  async function canEncodeHevc() {
    if (!hasWebCodecs()) return false;
    return !!(await pickVideoEncoder('hevc', 1280, 720, 30, 2_000_000));
  }

  async function pickAudioEncoder(bitrate, allowed = ['aac', 'opus']) {
    if (typeof AudioEncoder === 'undefined') return null;
    const candidates = [
      { kind: 'aac', cfg: { codec: 'mp4a.40.2', sampleRate: OUT_RATE, numberOfChannels: OUT_CHANNELS, bitrate, aac: { format: 'aac' } } },
      { kind: 'aac', cfg: { codec: 'mp4a.40.2', sampleRate: OUT_RATE, numberOfChannels: OUT_CHANNELS, bitrate } },
      { kind: 'opus', cfg: { codec: 'opus', sampleRate: OUT_RATE, numberOfChannels: OUT_CHANNELS, bitrate: Math.min(bitrate, allowed.length === 1 ? 256_000 : 128_000) } },
    ].filter((c) => allowed.includes(c.kind));
    for (const c of candidates) {
      try {
        const r = await AudioEncoder.isConfigSupported(c.cfg);
        if (r.supported) return { kind: c.kind, cfg: r.config || c.cfg };
      } catch (e) { /* next */ }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Export
  // ---------------------------------------------------------------------------
  const aborted = () => new DOMException('Aborted', 'AbortError');

  /**
   * Wakes up whoever waits as soon as something happens (a decoder delivered a
   * frame, an encoder took one off its queue …) instead of checking on a timer:
   * timers are slow (≥ 4 ms, on Windows often 16 ms) and nearly stop in
   * background tabs, while these events are not throttled.
   */
  class Notifier {
    constructor() { this._arm(); }
    _arm() { this.p = new Promise((r) => { this.r = r; }); }
    notify() { const r = this.r; this._arm(); r(); }
    /** Resolves at the next notify(), on abort, or after maxMs as a safety net. */
    wait(signal, maxMs = 250) {
      if (signal && signal.aborted) return Promise.reject(aborted());
      return new Promise((resolve, reject) => {
        let timer = null;
        const onAbort = () => { done(); reject(aborted()); };
        const done = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
        timer = setTimeout(() => { done(); resolve(); }, maxMs);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        this.p.then(() => { done(); resolve(); });
      });
    }
  }

  async function waitFor(cond, notifier, signal) {
    while (!cond()) await notifier.wait(signal);
  }

  function makeCanvas(w, h) {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  /**
   * Draw one frame of the composition: background, optional blur from the main
   * track's picture, then every layer bottom to top with its track opacity.
   * layers: [{ drawable, w, h, rot, tf, opacity, alpha, isMain, isColor }]
   *   or a transition between two clips of one track:
   *   { trans: { a: layer, b: layer, type, dir, p }, opacity, isMain }
   */
  function composite(ctx, W, H, layers, bgMode, bg) {
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.fillStyle = bg || '#000';
    ctx.fillRect(0, 0, W, H);
    let main = layers.find((l) => l.isMain);
    if (main && main.trans) main = main.trans.p < 0.5 ? main.trans.a : main.trans.b;
    if (bgMode === 'blur' && main && !main.isColor) {
      const r = ((main.rot || 0) % 360 + 360) % 360;
      const rotated = r === 90 || r === 270;
      drawBlurBg(ctx, main.drawable, main.w, main.h, r, rotated ? main.h : main.w, rotated ? main.w : main.h, W, H);
    }
    for (const l of layers) {
      if (l.trans) { drawTransition(ctx, W, H, l, bg, bgMode); continue; }
      ctx.globalAlpha = (l.opacity == null ? 1 : l.opacity) * (l.alpha == null ? 1 : l.alpha);
      drawClip(ctx, l.drawable, l.w, l.h, l.rot, W, H, l.tf, 'none', null, l.fx, l.shift);
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------------------
  // Transitions: both clips are drawn into their own canvas, then combined.
  // ---------------------------------------------------------------------------
  const TRANSITIONS = ['fade', 'black', 'white', 'wipe', 'slide', 'zoom', 'circle', 'blur'];
  const transCanvases = [null, null];
  function transCanvas(i, W, H) {
    let c = transCanvases[i];
    if (!c || c.width !== W || c.height !== H) { c = makeCanvas(W, H); transCanvases[i] = c; }
    const x = c.getContext('2d');
    x.setTransform(1, 0, 0, 1, 0, 0);
    x.globalAlpha = 1;
    x.clearRect(0, 0, W, H);
    return c;
  }
  // Main track: each clip of a transition carries its own background (color or blur).
  function paintLayer(c, l, W, H, bg, bgMode) {
    if (!l) return;
    const x = c.getContext('2d');
    if (bg != null) {
      x.fillStyle = bg || '#000';
      x.fillRect(0, 0, W, H);
      if (bgMode === 'blur' && !l.isColor) {
        const r = ((l.rot || 0) % 360 + 360) % 360;
        const rotated = r === 90 || r === 270;
        drawBlurBg(x, l.drawable, l.w, l.h, r, rotated ? l.h : l.w, rotated ? l.w : l.h, W, H);
      }
    }
    x.globalAlpha = l.alpha == null ? 1 : l.alpha;
    drawClip(x, l.drawable, l.w, l.h, l.rot, W, H, l.tf, 'none', null, l.fx, l.shift);
    x.globalAlpha = 1;
  }
  const smooth = (p) => p * p * (3 - 2 * p);
  let filterOk = null;
  const canFilter = (ctx) => { if (filterOk === null) filterOk = typeof ctx.filter === 'string'; return filterOk; };
  function drawTransition(ctx, W, H, l, bg, bgMode) {
    const { a, b, type, dir } = l.trans;
    const p = Math.min(1, Math.max(0, l.trans.p));
    const e = smooth(p);
    const op = l.opacity == null ? 1 : l.opacity;
    const ta = transCanvas(0, W, H), tb = transCanvas(1, W, H);
    paintLayer(ta, a, W, H, l.isMain ? bg : null, bgMode);
    paintLayer(tb, b, W, H, l.isMain ? bg : null, bgMode);
    const draw = (c, alpha, dx = 0, dy = 0, scale = 1) => {
      if (alpha <= 0) return;
      ctx.save();
      ctx.globalAlpha = op * Math.min(1, alpha);
      if (scale !== 1) { ctx.translate(W / 2, H / 2); ctx.scale(scale, scale); ctx.translate(-W / 2, -H / 2); }
      ctx.drawImage(c, dx, dy);
      ctx.restore();
    };
    ctx.save();
    switch (type) {
      case 'black': case 'white': {
        // Over the main track through a color; overlays fade through transparency.
        const col = type === 'black' ? '#000' : '#fff';
        if (p < 0.5) {
          draw(ta, l.isMain ? 1 : 1 - p * 2);
          if (l.isMain) { ctx.globalAlpha = op * Math.min(1, p * 2); ctx.fillStyle = col; ctx.fillRect(0, 0, W, H); }
        } else {
          draw(tb, l.isMain ? 1 : p * 2 - 1);
          if (l.isMain) { ctx.globalAlpha = op * Math.min(1, (1 - p) * 2); ctx.fillStyle = col; ctx.fillRect(0, 0, W, H); }
        }
        break;
      }
      case 'wipe': {
        draw(ta, 1);
        ctx.save();
        ctx.beginPath();
        if (dir === 'right') ctx.rect(0, 0, W * e, H);
        else if (dir === 'up') ctx.rect(0, H * (1 - e), W, H * e);
        else if (dir === 'down') ctx.rect(0, 0, W, H * e);
        else ctx.rect(W * (1 - e), 0, W * e, H); // left: the edge moves to the left
        ctx.clip();
        draw(tb, 1);
        ctx.restore();
        break;
      }
      case 'slide': {
        const v = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }[dir] || [-1, 0];
        draw(ta, 1, v[0] * e * W, v[1] * e * H);
        draw(tb, 1, -v[0] * (1 - e) * W, -v[1] * (1 - e) * H);
        break;
      }
      case 'zoom': {
        if (dir === 'out') { draw(ta, 1 - e, 0, 0, 1 - 0.3 * e); draw(tb, e, 0, 0, 1.6 - 0.6 * e); }
        else { draw(ta, 1 - e, 0, 0, 1 + 0.6 * e); draw(tb, e, 0, 0, 0.7 + 0.3 * e); }
        break;
      }
      case 'circle': {
        draw(ta, 1);
        ctx.save();
        ctx.beginPath();
        ctx.arc(W / 2, H / 2, e * Math.hypot(W, H) / 2, 0, Math.PI * 2);
        ctx.clip();
        draw(tb, 1);
        ctx.restore();
        break;
      }
      case 'blur': {
        if (filterOk === null) filterOk = typeof ctx.filter === 'string';
        if (filterOk) {
          const amt = Math.sin(Math.PI * p) * Math.max(4, W * 0.025);
          ctx.filter = `blur(${amt.toFixed(1)}px)`;
        }
        draw(ta, l.isMain ? 1 : 1 - e);
        draw(tb, e);
        ctx.filter = 'none';
        break;
      }
      default: // fade (cross-dissolve)
        draw(ta, l.isMain ? 1 : 1 - e);
        draw(tb, e);
    }
    ctx.restore();
  }

  // Clip of a track that is visible at time t (tracks keep clips sorted by start).
  function clipAtTime(trackClips, t) {
    for (const c of trackClips) if (t >= c.start - 1e-6 && t < c.start + (c.out - c.in) - 1e-6) return c;
    return null;
  }
  // All clips of a track at time t (two during a transition).
  function clipsAtTime(trackClips, t) {
    return trackClips.filter((c) => t >= c.start - 1e-6 && t < c.start + (c.out - c.in) - 1e-6);
  }

  /**
   * Decodes one video clip forward and hands out the frame for a given time.
   * It decodes ahead on its own (a few frames, so hardware decoders that hold
   * frames back never stall the export) and can be started before its clip
   * begins: the frames from the keyframe up to the in-point are decoded and
   * dropped in the meantime, so the cut itself costs no time.
   */
  const VIDEO_AHEAD = 4;  // decoded frames kept ready
  const VIDEO_QUEUE = 8;  // chunks handed to the decoder but not yet decoded
  class VideoReader {
    constructor(clip, from = clip.in) {
      this.clip = clip;
      this.track = clip.source.demux.video;
      this.reader = new MP4.BlobReader(clip.source.file);
      this.s = this.track.samples;
      this.i = MP4.keyframeBefore(this.track, from);
      this.floor = from; // frames at or before this time only replace this.cur
      this.pending = [];
      this.cur = null;
      this.ended = false;
      this.closed = false;
      this.err = null;
      this.note = new Notifier();
      this.decoder = new VideoDecoder({
        output: (f) => { this.take(f); this.note.notify(); },
        error: (e) => { this.err = e; this.note.notify(); },
      });
      this.decoder.addEventListener('dequeue', () => this.note.notify());
      this.decoder.configure(videoDecoderConfig(this.track));
      this.ctl = new AbortController();
      this.run().catch((e) => { if (!this.closed && !this.err) this.err = e; this.note.notify(); });
    }
    take(f) {
      if (this.closed) { f.close(); return; }
      if (!this.pending.length && f.timestamp / 1e6 <= this.floor + 1e-4) {
        if (this.cur) this.cur.close();
        this.cur = f;
      } else this.pending.push(f);
    }
    async run() {
      const s = this.s, signal = this.ctl.signal;
      while (this.i < s.count && s.pts[this.i] < this.clip.out + 0.5) {
        await waitFor(() => this.closed || this.err || (this.pending.length < VIDEO_AHEAD && this.decoder.decodeQueueSize < VIDEO_QUEUE), this.note, signal);
        if (this.closed || this.err) return;
        const k = this.i++;
        const data = await this.reader.read(s.offsets[k], s.sizes[k]);
        if (this.closed) return;
        this.decoder.decode(new EncodedVideoChunk({ type: s.sync[k] ? 'key' : 'delta', timestamp: Math.round(s.pts[k] * 1e6), duration: Math.round(s.dur[k] * 1e6), data }));
      }
      if (this.closed) return;
      await this.decoder.flush();
      this.ended = true;
      this.note.notify();
    }
    /** Latest frame at or before t (file time). */
    async frameAt(t, signal) {
      this.floor = Math.max(this.floor, t);
      for (;;) {
        if (this.err) throw this.err;
        let moved = false;
        while (this.pending.length && this.pending[0].timestamp / 1e6 <= t + 1e-4) {
          if (this.cur) this.cur.close();
          this.cur = this.pending.shift();
          moved = true;
        }
        if (moved) this.note.notify(); // room to decode ahead again
        if (this.pending.length || this.ended) return this.cur || this.pending[0] || null;
        await this.note.wait(signal);
      }
    }
    close() {
      this.closed = true;
      this.ctl.abort();
      for (const f of this.pending) f.close();
      this.pending = [];
      if (this.cur) { this.cur.close(); this.cur = null; }
      if (this.decoder.state !== 'closed') this.decoder.close();
      this.note.notify();
    }
  }

  /** Decodes one clip's audio and mixes it, resampled to 48 kHz stereo, into buffers. */
  class AudioReader {
    constructor(clip) {
      this.clip = clip;
      this.track = clip.source.demux.audio;
      this.reader = new MP4.BlobReader(clip.source.file);
      this.rate = this.track.sampleRate;
      this.step = this.rate / OUT_RATE;
      this.queue = [];
      this.buf = null; // [Float32Array L, Float32Array R]
      this.pos = 0;    // fractional read position in buf (source samples)
      this.err = null;
      this.flushed = false;
      const s = this.track.samples;
      this.i = 0;
      for (let k = 0; k < s.count; k++) if (s.pts[k] <= clip.in) this.i = k; else break;
      this.note = new Notifier();
      this.decoder = new AudioDecoder({ output: (d) => { this.queue.push(d); this.note.notify(); }, error: (e) => { this.err = e; this.note.notify(); } });
      this.decoder.addEventListener('dequeue', () => this.note.notify());
      this.decoder.configure(audioDecoderConfig(this.track));
    }
    async more(signal) {
      // Decode until at least one block of samples is available. Returns false at the end.
      for (;;) {
        if (this.err) throw this.err;
        if (this.queue.length) break;
        const s = this.track.samples;
        let n = 0;
        while (n < 8 && this.i < s.count && s.pts[this.i] <= this.clip.out + 0.1) {
          const k = this.i++;
          const data = await this.reader.read(s.offsets[k], s.sizes[k]);
          this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(s.pts[k] * 1e6), duration: Math.round(s.dur[k] * 1e6), data }));
          n++;
        }
        if (!n) {
          if (this.flushed) return false;
          this.flushed = true;
          await this.decoder.flush();
          continue;
        }
        await waitFor(() => this.decoder.decodeQueueSize < 8 || this.queue.length > 0 || this.err, this.note, signal);
      }
      while (this.queue.length) {
        const ad = this.queue.shift();
        const n = ad.numberOfFrames;
        const L = new Float32Array(n), R = new Float32Array(n);
        ad.copyTo(L, { planeIndex: 0, format: 'f32-planar' });
        if (ad.numberOfChannels > 1) ad.copyTo(R, { planeIndex: 1, format: 'f32-planar' }); else R.set(L);
        const ts = ad.timestamp / 1e6;
        ad.close();
        if (!this.buf) {
          this.buf = [L, R];
          this.pos = (this.clip.in - ts) * this.rate; // where the in-point lies in the decoded data
        } else {
          const keep = this.buf[0].length;
          const nl = new Float32Array(keep + n), nr = new Float32Array(keep + n);
          nl.set(this.buf[0]); nl.set(L, keep);
          nr.set(this.buf[1]); nr.set(R, keep);
          this.buf = [nl, nr];
        }
      }
      return true;
    }
    /** Add n output samples (from the current position) × gain into L/R starting at off. */
    async mixInto(L, R, off, n, gain, signal) {
      let produced = 0;
      while (produced < n) {
        if (this.buf) {
          const [bl, br] = this.buf;
          const len = bl.length;
          while (produced < n && this.pos + 1 < len) {
            if (this.pos >= 0) {
              const i = Math.floor(this.pos), f = this.pos - i;
              L[off + produced] += (bl[i] + (bl[i + 1] - bl[i]) * f) * gain;
              R[off + produced] += (br[i] + (br[i + 1] - br[i]) * f) * gain;
            }
            this.pos += this.step;
            produced++;
          }
          // Drop consumed samples, keep one for interpolation.
          const drop = Math.max(0, Math.floor(this.pos) - 1);
          if (drop > 0) { this.buf = [bl.slice(drop), br.slice(drop)]; this.pos -= drop; }
        }
        if (produced >= n) break;
        if (!(await this.more(signal))) break; // no more sound: the rest stays silent
      }
    }
    close() {
      for (const d of this.queue) d.close();
      this.queue = [];
      if (this.decoder.state !== 'closed') this.decoder.close();
    }
  }

  /** Reads an audio file that was decoded beforehand (48 kHz stereo PCM in source.pcm). */
  class PcmReader {
    constructor(clip) {
      this.pcm = clip.source.pcm;
      this.pos = Math.max(0, Math.round(clip.in * OUT_RATE));
    }
    async mixInto(L, R, off, n, gain) {
      const [pl, pr] = this.pcm;
      const end = Math.min(n, pl.length - this.pos);
      for (let i = 0; i < end; i++) { L[off + i] += pl[this.pos + i] * gain; R[off + i] += pr[this.pos + i] * gain; }
      this.pos += n;
    }
    close() {}
  }

  // Smooth fade curve (0 → 1).
  const fadeCurve = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : (1 - Math.cos(Math.PI * u)) / 2);
  /** Gain of a clip at local time x (seconds since the clip starts): volume × fades. */
  function clipGain(c, x) {
    const len = c.out - c.in;
    let g = c.volume == null ? 1 : c.volume;
    if (c.fadeIn > 0 && x < c.fadeIn) g *= fadeCurve(x / c.fadeIn);
    if (c.fadeOut > 0 && x > len - c.fadeOut) g *= fadeCurve((len - x) / c.fadeOut);
    // Transitions: the sound crosses over (equal power), or cuts hard in the middle.
    if (c.tIn && c.tIn.dur > 0) {
      const d = c.tIn.dur;
      if (c.tIn.audio === false) { if (x < d / 2) g = 0; } else if (x < d) g *= Math.sin((Math.max(0, x) / d) * Math.PI / 2);
    }
    if (c.tOut && c.tOut.dur > 0) {
      const d = c.tOut.dur, r = len - x;
      if (c.tOut.audio === false) { if (r <= d / 2) g = 0; } else if (r < d) g *= Math.sin((Math.max(0, r) / d) * Math.PI / 2);
    }
    return g;
  }
  // ---------------------------------------------------------------------------
  // Animations (Animate tab). Durations: c.vFadeIn / c.vFadeOut; effects in
  // c.animIn / c.animOut — combinable: fade, zoom ('in'|'out'), slide (direction
  // of the motion), spin, blur, pop; text clips can also animate line by line,
  // word by word, letter by letter or like a typewriter (text: 'lines' …).
  // ---------------------------------------------------------------------------
  const DEFAULT_ANIM = { fade: true, zoom: '', slide: '', spin: false, blur: false, pop: false, text: 'whole' };
  const animOf = (a) => ({ ...DEFAULT_ANIM, ...(a || {}) });
  const DIRV = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] };
  const backOut = (t) => { const k = 1.70158, u = t - 1; return 1 + (k + 1) * u * u * u + k * u * u; };
  /**
   * The effect of animation a at linear progress p (0…1) of a phase ('in': appearing,
   * 'out': disappearing). dx/dy: offset in units of the travel distance, rot in radians,
   * s: scale, blur: 0…1, alpha: opacity.
   */
  function fxAt(a, phase, p) {
    p = Math.min(1, Math.max(0, p));
    const inP = phase === 'in';
    const vis = inP ? p : 1 - p;
    const e = inP ? 1 - Math.pow(1 - p, 3) : 1 - p * p * p;
    const q = 1 - e;
    const f = { alpha: a.fade ? fadeCurve(vis) : 1, s: 1, rot: 0, dx: 0, dy: 0, blur: 0 };
    if (a.zoom) f.s = (inP === (a.zoom === 'in')) ? 0.3 + 0.7 * e : 1 + q;
    if (a.pop) f.s *= Math.max(0, backOut(inP ? p : 1 - p));
    if (a.slide && DIRV[a.slide]) { const sg = inP ? -1 : 1; f.dx = sg * DIRV[a.slide][0] * q; f.dy = sg * DIRV[a.slide][1] * q; }
    if (a.spin) f.rot = (inP ? -1 : 1) * q * Math.PI * 2;
    if (a.blur) f.blur = q;
    return f;
  }
  const IDLE = { alpha: 1, fx: null, units: null };
  /**
   * Animation state of clip c at local time x: { alpha, fx (whole picture) | null,
   * units: { a, phase, p } for text animated piece by piece | null }.
   */
  function animState(c, x) {
    const len = c.out - c.in;
    let phase = null, p = 0, a = null;
    if (c.vFadeIn > 0 && x < c.vFadeIn) { phase = 'in'; p = x / c.vFadeIn; a = animOf(c.animIn); }
    else if (c.vFadeOut > 0 && x > len - c.vFadeOut) { phase = 'out'; p = 1 - (len - x) / c.vFadeOut; a = animOf(c.animOut); }
    if (!phase) return IDLE;
    if (c.kind === 'text' && a.text && a.text !== 'whole') return { alpha: 1, fx: null, units: { a, phase, p } };
    const f = fxAt(a, phase, p);
    const moved = f.s !== 1 || f.rot || f.dx || f.dy || f.blur;
    return { alpha: f.alpha, fx: moved ? f : null, units: null };
  }
  /** Opacity of a clip's picture at local time x (fade part of the animation). */
  const pictureAlpha = (c, x) => animState(c, x).alpha;
  // Soft limiter: quiet signals pass unchanged, peaks above 0.9 are bent smoothly towards 1.
  const limit = (x) => {
    const a = Math.abs(x);
    if (a <= 0.9) return x;
    return Math.sign(x) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1));
  };
  // Does a clip contribute sound?
  const hasSound = (c) => !c.muted && c.source && (c.volume == null || c.volume > 0) && (
    (c.source.kind === 'audio' && !!c.source.pcm) ||
    (c.source.kind === 'video' && c.source.audioDecodable && !!c.source.demux.audio));

  /**
   * @param opts {
   *   tracks: [{ kind ('video'|'audio'), hidden, opacity, muted, volume, clips: [{ kind, source, start, in, out, muted, volume, fadeIn, fadeOut, tf, still }] }]
   *     — visual tracks first (main track first), audio tracks after them. Audio-file sources carry
   *     their decoded sound in source.pcm ([L, R] at 48 kHz).
   *     — bottom (main) track first; clip in/out are in the file's time, start in timeline time
   *   duration, settings: { width, height, fps, quality, …, codec, muteAll, fit, bg },
   *   onProgress(fraction, label), signal
   * }
   * @returns { blob, warnings, out, audioCodec, videoCodec }
   */
  async function exportTimeline(opts) {
    const { tracks, settings, onProgress = () => {}, signal } = opts;
    const warnings = [];
    if (!hasWebCodecs()) throw new Error('This browser does not support WebCodecs video encoding.');
    const all = tracks.flatMap((t) => t.clips);
    if (!all.length) throw new Error('The timeline is empty.');
    const sources = [...new Set(all.map((c) => c.source).filter(Boolean))];
    const duration = opts.duration || Math.max(...all.map((c) => c.start + (c.out - c.in)));
    const out = computeOutput(settings, sources, duration);

    const format = FORMATS[settings.format] ? settings.format : 'mp4';
    const F = FORMATS[format];
    const audioOnly = !F.video.length, gif = format === 'gif';
    if (gif && duration > GIF_MAX + 0.05) throw new Error(`A GIF can be at most ${GIF_MAX} seconds long — mark or select a shorter part.`);

    // Video encoder (not for GIF and sound-only files)
    let vcfg = null, vcodec = null;
    if (!audioOnly && !gif) {
      vcodec = F.video.includes(settings.codec) ? settings.codec : F.video[0];
      vcfg = await pickVideoEncoder(vcodec, out.width, out.height, out.fps, out.bitrate);
      // Fallbacks within what the container can hold.
      for (const alt of F.video) {
        if (vcfg) break;
        const name = { avc: 'H.264', hevc: 'HEVC', vp8: 'VP8', vp9: 'VP9', av1: 'AV1' };
        vcfg = await pickVideoEncoder(alt, out.width, out.height, out.fps, out.bitrate);
        if (vcfg) { warnings.push(`${name[vcodec]} encoding is not available here — exported as ${name[alt]} instead.`); vcodec = alt; }
      }
      if (!vcfg) throw new Error(`No video encoder available for ${format.toUpperCase()} at ${out.width}×${out.height}.`);
    }

    // Audio: encoder, or raw samples for MP3 (lamejs) and uncompressed MOV
    const audible = (t) => !settings.muteAll && !t.muted && (t.volume == null || t.volume > 0);
    const anyAudio = tracks.some((t) => audible(t) && t.clips.some(hasSound));
    if (audioOnly && !anyAudio) throw new Error('There is no sound to export (all clips are muted or have no sound).');
    let acfg = null, akind = null;
    if (anyAudio && F.audio.length) {
      if (format === 'mp3') {
        await loadLame();
        akind = 'mp3';
      } else {
        acfg = await pickAudioEncoder(out.audioBitrate, F.audio.filter((k) => k !== 'pcm'));
        akind = acfg ? acfg.kind : null;
        if (!acfg && format === 'mov') akind = 'pcm';
        if (!akind) {
          if (audioOnly) throw new Error('This browser cannot encode Opus audio.');
          warnings.push('This browser cannot encode audio — the video was exported without sound.');
        } else if (akind === 'pcm') warnings.push('AAC encoding is not available in this browser — the sound was stored uncompressed (plays everywhere, but the file is bigger).');
        else if (akind === 'opus' && format !== 'webm' && format !== 'ogg') warnings.push('AAC encoding is not available in this browser — audio was encoded as Opus instead (plays everywhere except some older Apple devices).');
      }
    }
    if (gif && anyAudio) warnings.push('GIFs have no sound — it was left out.');

    // Container
    const meta = settings.meta || null; // recording date, place, camera … (export modal → Metadata)
    const aOpts = akind && akind !== 'mp3' ? { codec: akind, sampleRate: OUT_RATE, channels: OUT_CHANNELS, bitrate: out.audioBitrate } : null;
    let muxer = null, gifEnc = null, mp3 = null;
    if (format === 'mp4' || format === 'mov') muxer = new MP4.Muxer({ video: { codec: vcodec, width: out.width, height: out.height }, audio: aOpts, meta, qt: format === 'mov' });
    else if (format === 'mkv' || format === 'webm') muxer = new MKV.Muxer({ webm: format === 'webm', video: { codec: vcodec, codecString: vcfg.codec, width: out.width, height: out.height, fps: out.fps }, audio: aOpts });
    else if (format === 'ogg') muxer = new OGG.OpusMuxer({ channels: OUT_CHANNELS, sampleRate: OUT_RATE });
    else if (gif) gifEnc = new GIF.Encoder({ width: out.width, height: out.height, loop: settings.gifLoop !== false });
    else if (format === 'mp3') mp3 = { enc: new global.lamejs.Mp3Encoder(OUT_CHANNELS, OUT_RATE, Math.round(out.audioBitrate / 1000)), parts: [] };

    // GIF: every drawn frame is read back and added; delays in 1/100 s, rounded without drifting.
    const gifSink = gif ? (ctx, k) => {
      const delay = Math.round(((k + 1) * 100) / out.fps) - Math.round((k * 100) / out.fps);
      gifEnc.addFrame(ctx.getImageData(0, 0, out.width, out.height).data, delay);
    } : null;
    // Raw sound: MP3 (16-bit for lamejs) or uncompressed MOV (16-bit little-endian, interleaved).
    let pcmPos = 0;
    const toI16 = (x) => Math.max(-32768, Math.min(32767, Math.round(x * 32767)));
    const pcmSink = akind === 'mp3' ? (L, R) => {
      const l = new Int16Array(L.length), r = new Int16Array(R.length);
      for (let i = 0; i < L.length; i++) { l[i] = toI16(L[i]); r[i] = toI16(R[i]); }
      for (let i = 0; i < l.length; i += 1152) {
        const b = mp3.enc.encodeBuffer(l.subarray(i, i + 1152), r.subarray(i, i + 1152));
        if (b.length) mp3.parts.push(new Uint8Array(b.buffer, b.byteOffset, b.length).slice());
      }
    } : akind === 'pcm' ? (L, R) => {
      const d = new Uint8Array(L.length * 4), v = new DataView(d.buffer);
      for (let i = 0; i < L.length; i++) { v.setInt16(i * 4, toI16(L[i]), true); v.setInt16(i * 4 + 2, toI16(R[i]), true); }
      muxer.addAudio(d, pcmPos / OUT_RATE, L.length / OUT_RATE);
      pcmPos += L.length;
    } : null;

    // Picture and sound are encoded at the same time; if one fails, the other stops too.
    const withVideo = !audioOnly, withAudio = !!akind;
    const audioShare = !withVideo ? 1 : withAudio ? 0.12 : 0;
    let vf = withVideo ? 0 : 1, af = 0;
    const report = () => onProgress(vf * (1 - audioShare) + af * audioShare, vf < 1 ? 'video' : 'audio');
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    if (signal) { if (signal.aborted) ctl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const t0 = performance.now();
    const stats = { decode: 0, draw: 0, frame: 0, encWait: 0, encode: 0, flush: 0, t0, stalls: [] };
    let parts = 1;
    const jobs = [];
    if (withVideo) jobs.push(encodeVideo({ tracks, settings, out, vcfg, muxer, stats, signal: ctl.signal, duration, sink: gifSink, onProgress: (f) => { vf = f; report(); } }).then((n) => { parts = n; }));
    if (withAudio) jobs.push(encodeAudio({ tracks, settings, acfg, muxer, signal: ctl.signal, duration, audible, pcmSink, onProgress: (f) => { af = f; report(); } }));
    const results = await Promise.allSettled(jobs.map((j) => j.catch((e) => { ctl.abort(); throw e; })));
    if (signal) signal.removeEventListener('abort', onAbort);
    const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (failed.length) throw failed.find((e) => !e || e.name !== 'AbortError') || failed[0];
    const secs = (performance.now() - t0) / 1000;
    const what = gif ? 'GIF' : audioOnly ? `${format.toUpperCase()} sound` : `${vcfg.codec} (${vcfg.hardwareAcceleration === 'prefer-hardware' ? 'hardware' : 'software/any'}), ${(out.bitrate / 1e6).toFixed(2)} Mbit/s, ${parts} part${parts > 1 ? 's' : ''} at once`;
    console.info(`[Videcutto] export ${format}: ${duration.toFixed(1)} s, ${audioOnly ? '' : `${out.width}×${out.height} @ ${+out.fps.toFixed(3)} fps, `}${what}, in ${secs.toFixed(1)} s — ${audioOnly ? '' : `${(Math.round(duration * out.fps) / secs).toFixed(0)} frames/s, `}${(duration / secs).toFixed(1)}× realtime`);
    if (withVideo && !gif) {
      // Where the time went (seconds, added up over all parts): waiting for decoded frames, drawing, copying the canvas into a frame, waiting for the encoder, flushing at the end.
      const { longest = 0, longestAt = 0, t0: _t0, stalls, ...split } = stats;
      console.info('[Videcutto] export time split (s):', Object.fromEntries(Object.entries(split).map(([k, v]) => [k, +(v / 1000).toFixed(1)])));
      console.info(`[Videcutto] longest wait for the encoder: ${(longest / 1000).toFixed(2)} s at ${longestAt.toFixed(1)} s of the video`);
      if (stalls.length) {
        const mem = performance.memory ? `; page memory ${Math.round(performance.memory.usedJSHeapSize / 1048576)} MB` : '';
        console.warn(`[Videcutto] encoder waits over 1 s (part: video time, wait, from … s into the export)${mem}:\n` +
          stalls.map((x) => `  part ${x.part}: ${x.at.toFixed(1)} s, ${x.s.toFixed(1)} s, from ${x.wall.toFixed(1)} s`).join('\n'));
      }
    }
    onProgress(1, 'finalizing');
    let blob;
    if (gif) blob = gifEnc.finalize();
    else if (format === 'mp3') { const end = mp3.enc.flush(); if (end.length) mp3.parts.push(new Uint8Array(end.buffer, end.byteOffset, end.length).slice()); blob = new Blob(mp3.parts, { type: 'audio/mpeg' }); }
    else if (format === 'ogg') blob = muxer.finalize(duration);
    else blob = muxer.finalize();
    return { blob, warnings, out, format, audioCodec: akind, videoCodec: gif ? 'gif' : vcodec };
  }

  // lamejs (vendor/lame.min.js, LGPL) is loaded only for MP3 exports.
  let lamePromise = null;
  function loadLame() {
    if (global.lamejs && global.lamejs.Mp3Encoder) return Promise.resolve();
    if (!lamePromise) {
      lamePromise = new Promise((res, rej) => {
        const sc = document.createElement('script');
        sc.src = 'vendor/lame.min.js';
        sc.onload = () => (global.lamejs && global.lamejs.Mp3Encoder ? res() : rej(new Error('The MP3 encoder could not be started.')));
        sc.onerror = () => { lamePromise = null; rej(new Error('The MP3 encoder could not be loaded (offline?).')); };
        document.head.appendChild(sc);
      });
    }
    return lamePromise;
  }

  // Frames handed to the encoder at once: hardware encoders (NVENC …) only run
  // at full speed when they always have enough frames waiting.
  const ENC_QUEUE = 16;
  const PREFETCH = 1.5; // seconds: decoders of upcoming clips start this early

  // Longer videos are cut into parts that are encoded at the same time, each
  // with its own encoder (and decoders): a hardware encoder is only partly busy
  // with one stream, and software encoders get more CPU cores this way. Every
  // part starts with a keyframe, so the parts are simply put one after another.
  const partsFor = (duration, soft) => {
    if (duration < 20) return 1;
    if (soft) return Math.max(2, Math.min(6, Math.floor((navigator.hardwareConcurrency || 4) / 3)));
    return duration >= 120 ? 3 : 2;
  };

  const u8 = (b) => (b instanceof Uint8Array ? b : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
  const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  /** Parameter sets (SPS/PPS, for HEVC also VPS) in an avcC/hvcC box and the NAL length size. */
  function paramSets(desc, hevc) {
    const d = desc, nals = [];
    const take = (p) => { const l = (d[p] << 8) | d[p + 1]; nals.push(d.subarray(p + 2, p + 2 + l)); return p + 2 + l; };
    if (hevc) {
      let p = 23;
      for (let a = 0, na = d[22]; a < na; a++) { const n = (d[p + 1] << 8) | d[p + 2]; p += 3; for (let i = 0; i < n; i++) p = take(p); }
      return { lsz: (d[21] & 3) + 1, nals };
    }
    let p = 5;
    for (let i = 0, n = d[p++] & 31; i < n; i++) p = take(p);
    for (let i = 0, n = d[p++]; i < n; i++) p = take(p);
    return { lsz: (d[4] & 3) + 1, nals };
  }
  /** The NAL units as length-prefixed sample data. */
  function inbandBytes(nals, lsz) {
    const out = new Uint8Array(nals.reduce((s, n) => s + lsz + n.length, 0));
    let p = 0;
    for (const n of nals) {
      for (let b = lsz - 1; b >= 0; b--) out[p++] = (n.length >>> (8 * b)) & 255;
      out.set(n, p); p += n.length;
    }
    return out;
  }

  /**
   * Put the encoded parts into the muxer. A part whose encoder chose other
   * parameter sets than the first carries them in its keyframes (in-band).
   * Returns false if the parts can't be joined (then they are encoded again as one).
   */
  function joinParts(parts, muxer, hevc, plain) {
    const first = parts.find((p) => p.description);
    const base = first ? first.description : null;
    if (plain) { // VP8/VP9/AV1: every keyframe carries what a decoder needs
      for (const p of parts) for (const c of p.chunks) muxer.addVideo(c.data, c.pts, c.dur, c.key, base);
      return true;
    }
    const baseInfo = base ? paramSets(base, hevc) : null;
    const prefix = [];
    for (const p of parts) {
      if (!base || !p.description || sameBytes(p.description, base)) { prefix.push(null); continue; }
      const ps = paramSets(p.description, hevc);
      if (ps.lsz !== baseInfo.lsz) return false;
      prefix.push(inbandBytes(ps.nals, ps.lsz));
    }
    if (prefix.some(Boolean)) console.info('[Videcutto] export: the parts use different parameter sets — they are carried in-band');
    parts.forEach((p, i) => {
      for (const c of p.chunks) {
        let data = c.data;
        if (prefix[i] && c.key) { const d = new Uint8Array(prefix[i].length + data.length); d.set(prefix[i]); d.set(data, prefix[i].length); data = d; }
        muxer.addVideo(data, c.pts, c.dur, c.key, base);
      }
    });
    return true;
  }

  /** Encode the picture; returns the number of parts used. */
  async function encodeVideo(opts) {
    const { out, duration, muxer, signal, onProgress, vcfg } = opts;
    const nFrames = Math.max(1, Math.round(duration * out.fps));
    const kind = opts.sink ? 'gif' : codecKind(vcfg.codec);
    const hevc = kind === 'hevc', plain = kind !== 'avc' && kind !== 'hevc';
    // GIF frames go one after another into one writer; software encoders get more parts (CPU cores).
    let n = opts.sink ? 1 : partsFor(duration, softCodec(kind) && vcfg.hardwareAcceleration !== 'prefer-hardware');
    for (;;) {
      const bounds = Array.from({ length: n + 1 }, (_, i) => Math.round((nFrames * i) / n));
      const done = new Array(n).fill(0);
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      if (signal) { if (signal.aborted) ctl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
      let results;
      // Watchdog: when no frame got done for 5 s, the console says what each part waits for.
      const live = [];
      let lastSum = -1, still = 0;
      const dog = setInterval(() => {
        const sum = done.reduce((a, b) => a + b, 0);
        if (sum !== lastSum) { lastSum = sum; still = 0; return; }
        still += 5;
        console.warn(`[Videcutto] export: no progress for ${still} s (${n} part${n > 1 ? 's' : ''}, tab ${document.visibilityState})\n` + live.filter(Boolean).map((me) => describePart(me, out.fps)).join('\n'));
      }, 5000);
      try {
        results = await Promise.allSettled(bounds.slice(0, -1).map((k0, i) => encodePart({
          ...opts, k0, k1: bounds[i + 1], part: i + 1, signal: ctl.signal, live,
          onFrames: (f) => { done[i] = f; onProgress(Math.min(0.999, done.reduce((a, b) => a + b, 0) / nFrames)); },
        }).catch((e) => { ctl.abort(); throw e; })));
      } finally {
        clearInterval(dog);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
      if (signal && signal.aborted) throw aborted();
      const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
      if (!failed.length && (opts.sink || joinParts(results.map((r) => r.value), muxer, hevc, plain))) { onProgress(1); return n; }
      const err = failed.find((e) => !e || e.name !== 'AbortError') || failed[0];
      if (n === 1) throw err;
      console.warn('[Videcutto] export: encoding in parts failed, encoding again in one piece', err || '');
      n = 1;
    }
  }

  // One line per part for the watchdog: where it is, what it waits for, its decoders and encoder.
  function describePart(me, fps) {
    const enc = me.encoder ? ` · encoder ${me.encoder.state}, queue ${me.encoder.encodeQueueSize}` : '';
    const rs = [...me.readers].map(([c, r]) => `\n    clip at ${c.start.toFixed(2)} s (${(c.source && c.source.name) || c.kind}): sample ${r.i}/${r.s.count}, ready ${r.pending.length}, decoder ${r.decoder.state} queue ${r.decoder.decodeQueueSize}${r.ended ? ', ended' : ''}${r.err ? ', error ' + r.err : ''}`).join('');
    return `  part ${me.part}: frame ${me.k - me.k0}/${me.k1 - me.k0} (${(me.k / fps).toFixed(2)} s) · ${me.phase}${enc} · ${me.readers.size} decoder(s)${rs}`;
  }

  /** Encode frames k0 … k1-1 with an encoder of their own; returns { chunks, description }. */
  // sink(ctx, k, t): called with every drawn frame instead of encoding it (GIF).
  async function encodePart({ tracks, settings, out, vcfg, stats = {}, signal, k0, k1, part = 1, onFrames, sink, live = [] }) {
    const canvas = makeCanvas(out.width, out.height);
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: !!sink });
    let encError = null;
    const note = new Notifier();
    const chunks = [];
    let description = null;
    const encoder = sink ? null : new VideoEncoder({
      output: (chunk, meta) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        chunks.push({ data, pts: chunk.timestamp / 1e6, dur: (chunk.duration || 0) / 1e6, key: chunk.type === 'key' });
        const d = meta && meta.decoderConfig && meta.decoderConfig.description;
        if (d && !description) description = new Uint8Array(u8(d));
        note.notify();
      },
      error: (e) => { encError = e; note.notify(); },
    });
    if (encoder) {
      encoder.addEventListener('dequeue', () => note.notify());
      encoder.configure(vcfg);
    }

    const frameDur = 1 / out.fps;
    const keyEvery = 2; // seconds
    let lastKeyAt = -Infinity; // the first frame of every part is a keyframe
    const readers = new Map(); // clip -> VideoReader
    const bgMode = settings.fit === 'blur' ? 'blur' : 'bars';
    const me = live[part - 1] = { part, k0, k1, k: k0, phase: 'start', encoder, readers };

    try {
      for (let k = k0; k < k1; k++) {
        if (signal && signal.aborted) throw aborted();
        if (encError) throw encError;
        const t = k * frameDur;
        me.k = k; me.phase = 'waiting for decoded frames';
        let tm = performance.now();
        const lap = (key) => { const n = performance.now(); stats[key] = (stats[key] || 0) + n - tm; tm = n; };
        const layers = [];
        for (let ti = 0; ti < tracks.length; ti++) {
          const tr = tracks[ti];
          if (tr.kind === 'audio' || tr.hidden || tr.opacity === 0) continue;
          const cs = clipsAtTime(tr.clips, t);
          if (!cs.length) continue;
          const opacity = tr.opacity == null ? 1 : tr.opacity, isMain = ti === 0;
          const layerOf = async (c) => {
            const st = animState(c, t - c.start);
            const base = { tf: c.tf, opacity, isMain, alpha: st.alpha * (c.opacity == null ? 1 : c.opacity), fx: st.fx };
            if (c.kind === 'video') {
              let r = readers.get(c);
              // A part can begin in the middle of a clip: start decoding there.
              if (!r) { r = new VideoReader(c, Math.max(c.in, c.in + (t - c.start))); readers.set(c, r); }
              const f = await r.frameAt(c.in + (t - c.start), signal);
              return f ? { ...base, drawable: f, w: f.displayWidth, h: f.displayHeight, rot: c.source.rotation, isColor: false, shift: holdShift(c.hold, f.timestamp / 1e6 + (c.source.base || 0)) } : null;
            }
            if (c.still && st.units && c.still.frameAt) return { ...base, drawable: c.still.frameAt(st.units), w: c.still.w, h: c.still.h, rot: 0, isColor: false };
            if (c.still) return { ...base, drawable: c.still.drawable, w: c.still.w, h: c.still.h, rot: 0, isColor: c.still.isColor };
            return null;
          };
          const b = cs[cs.length - 1];
          if (cs.length > 1 && b.tIn) {
            const la = await layerOf(cs[cs.length - 2]), lb = await layerOf(b);
            if (la && lb) layers.push({ trans: { a: la, b: lb, type: b.tIn.type, dir: b.tIn.dir, p: (t - b.start) / b.tIn.dur }, opacity, isMain });
            else if (la || lb) layers.push(la || lb);
          } else {
            const l = await layerOf(b);
            if (l) layers.push(l);
          }
        }
        lap('decode');
        me.phase = 'drawing';
        composite(ctx, out.width, out.height, layers, bgMode, settings.bg);
        lap('draw');
        // Free decoders of clips that are over.
        for (const [c, r] of readers) if (t + frameDur >= c.start + (c.out - c.in) - 1e-6) { r.close(); readers.delete(c); }
        // Start the decoders of clips that begin soon (within this part), so they are ready at the cut.
        const tEnd = k1 * frameDur;
        for (const tr of tracks) {
          if (tr.kind === 'audio' || tr.hidden || tr.opacity === 0) continue;
          for (const c of tr.clips) {
            if (c.kind === 'video' && c.start > t && c.start <= t + PREFETCH && c.start < tEnd && !readers.has(c)) readers.set(c, new VideoReader(c));
          }
        }
        if (sink) {
          await sink(ctx, k, t);
          lap('encode');
          if ((k - k0) % 5 === 0) onFrames(k - k0);
          continue;
        }
        tm = performance.now();
        const vf = new VideoFrame(canvas, { timestamp: Math.round(t * 1e6), duration: Math.round(frameDur * 1e6) });
        lap('frame');
        const key = t - lastKeyAt >= keyEvery - 1e-6;
        if (key) lastKeyAt = t;
        const tw = performance.now();
        me.phase = 'waiting for the encoder';
        await waitFor(() => encoder.encodeQueueSize < ENC_QUEUE || encError, note, signal);
        const waited = performance.now() - tw;
        if (waited > (stats.longest || 0)) { stats.longest = waited; stats.longestAt = t; }
        // Waits over 1 s, to tell a stall of the whole machine (all parts at once) from one encoder's.
        if (waited > 1000 && stats.stalls) stats.stalls.push({ part, at: t, s: waited / 1000, wall: (tw - stats.t0) / 1000 });
        lap('encWait');
        if (encError) { vf.close(); throw encError; }
        encoder.encode(vf, { keyFrame: key });
        lap('encode');
        vf.close();
        if ((k - k0) % 5 === 0) onFrames(k - k0);
      }
      if (encoder) {
        const tf = performance.now();
        me.phase = 'finishing (encoder flush)';
        await encoder.flush();
        stats.flush = (stats.flush || 0) + performance.now() - tf;
      }
      if (encError) throw encError;
    } finally {
      for (const r of readers.values()) r.close();
      if (encoder && encoder.state !== 'closed') encoder.close();
    }
    onFrames(k1 - k0);
    return { chunks, description };
  }

  // pcmSink(L, R): gets the mixed sound in 0.1 s blocks instead of an encoder (MP3, uncompressed MOV).
  async function encodeAudio({ tracks, acfg, muxer, signal, duration, audible, onProgress, pcmSink }) {
    let encError = null;
    const note = new Notifier();
    const encoder = pcmSink ? null : new AudioEncoder({
      output: (chunk, meta) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        muxer.addAudio(data, chunk.timestamp / 1e6, (chunk.duration || 0) / 1e6, meta && meta.decoderConfig && meta.decoderConfig.description);
      },
      error: (e) => { encError = e; note.notify(); },
    });
    if (encoder) {
      encoder.addEventListener('dequeue', () => note.notify());
      encoder.configure(acfg.cfg);
    }

    const BLOCK = 4800; // 0.1 s
    const total = Math.round(duration * OUT_RATE);
    const readers = new Map(); // clip -> AudioReader
    const items = [];
    for (const tr of tracks) {
      if (!audible(tr)) continue;
      const gain = tr.volume == null ? 1 : tr.volume;
      for (const c of tr.clips) {
        if (!(c.kind === 'video' || c.kind === 'audio') || !hasSound(c)) continue;
        items.push({ c, gain, s0: Math.round(c.start * OUT_RATE), s1: Math.round((c.start + (c.out - c.in)) * OUT_RATE) });
      }
    }

    try {
      for (let b = 0; b < total; b += BLOCK) {
        if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (encError) throw encError;
        const n = Math.min(BLOCK, total - b);
        const L = new Float32Array(n), R = new Float32Array(n);
        for (const it of items) {
          const from = Math.max(b, it.s0), to = Math.min(b + n, it.s1);
          if (to <= from) continue;
          let r = readers.get(it.c);
          if (!r) { r = it.c.source.kind === 'audio' ? new PcmReader(it.c) : new AudioReader(it.c); readers.set(it.c, r); }
          const m = to - from;
          const tl = new Float32Array(m), tr2 = new Float32Array(m);
          await r.mixInto(tl, tr2, 0, m, 1, signal);
          // Volume and fades, evaluated every 64 samples (smooth enough, cheap).
          for (let i = 0; i < m; i += 64) {
            const g = it.gain * clipGain(it.c, (from + i - it.s0) / OUT_RATE);
            const e = Math.min(m, i + 64);
            for (let j = i; j < e; j++) { L[from - b + j] += tl[j] * g; R[from - b + j] += tr2[j] * g; }
          }
          if (to >= it.s1) { r.close(); readers.delete(it.c); }
        }
        if (pcmSink) {
          for (let i = 0; i < n; i++) { L[i] = limit(L[i]); R[i] = limit(R[i]); }
          await pcmSink(L, R);
          onProgress(Math.min(0.999, (b + n) / total));
          continue;
        }
        const data = new Float32Array(n * OUT_CHANNELS);
        for (let i = 0; i < n; i++) {
          data[i] = limit(L[i]);
          data[n + i] = limit(R[i]);
        }
        const ad = new AudioData({ format: 'f32-planar', sampleRate: OUT_RATE, numberOfFrames: n, numberOfChannels: OUT_CHANNELS, timestamp: Math.round((b / OUT_RATE) * 1e6), data });
        await waitFor(() => encoder.encodeQueueSize < 10 || encError, note, signal);
        if (encError) { ad.close(); throw encError; }
        encoder.encode(ad);
        ad.close();
        onProgress(Math.min(0.999, (b + n) / total));
      }
      if (encoder) await encoder.flush();
      if (encError) throw encError;
    } finally {
      for (const r of readers.values()) r.close();
      if (encoder && encoder.state !== 'closed') encoder.close();
    }
    onProgress(1);
  }

  /**
   * Loudness overview of a video's sound for the waveform display: `perSec`
   * peak values (0–255) per second between the file times inT and outT.
   */
  async function audioPeaks(source, inT, outT, perSec, signal) {
    const r = new AudioReader({ source, in: inT, out: outT });
    const step = Math.round(OUT_RATE / perSec);
    const n = Math.max(1, Math.ceil((outT - inT) * perSec));
    const peaks = new Uint8Array(n);
    try {
      const L = new Float32Array(step), R = new Float32Array(step);
      for (let k = 0; k < n; k++) {
        if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
        L.fill(0); R.fill(0);
        await r.mixInto(L, R, 0, step, 1, signal);
        let m = 0;
        for (let i = 0; i < step; i++) { const a = Math.max(Math.abs(L[i]), Math.abs(R[i])); if (a > m) m = a; }
        peaks[k] = Math.min(255, Math.round(m * 255));
      }
    } finally { r.close(); }
    return peaks;
  }

  global.Render = {
    QUALITY, presetBitrate, computeOutput, estimateSize, drawClip, composite, clipAtTime, clipLayout, tfOf, DEFAULT_TF, ANCHORS, displaySize,
    hasWebCodecs, canDecodeVideo, canDecodeAudio, canEncodeHevc, canEncodeVideo, exportTimeline, FORMATS, GIF_MAX, fpsValue, audioPeaks, clipGain, pictureAlpha, rotModeOf, animState, fxAt, animOf, clipsAtTime, TRANSITIONS, VideoReader, sourcePoint, holdShift,
  };
})(typeof window !== 'undefined' ? window : globalThis);

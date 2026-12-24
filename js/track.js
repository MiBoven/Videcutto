/*
 * Videcutto — follows one point of a video from frame to frame ("Keep a point in place").
 *
 * Round patches around the point are compared with every frame: a rough search on a quarter-size
 * picture when needed, then a fine fit (position, size, turn; Gauss-Newton) that is exact to a
 * fraction of a pixel. Samples that don't fit (a background moving differently) count little.
 * Patches are only renewed when the picture has changed too much, so the position hardly drifts.
 * While the point is outside the picture, a bigger patch next to it carries it along; once it is
 * back, it is looked for again and the difference is spread over the time it was away.
 * Between two points set by hand it is followed from both sides.
 */
(function (global) {
  'use strict';

  const WORK = 1280;            // long side of the picture that is searched
  const R = 15;                 // a patch has (2R+1)² samples
  const N = 2 * R + 1;
  const CHUNK_BYTES = 96e6;     // decoded pictures kept while following backwards
  const FINE = 1, WIDE = 2.5, BODY = 5; // distance of the samples in pixels: the point, its surroundings, the object
  const GOOD = 0.85;            // below: renew the patch
  const LOST = 0.6;             // below: not found in this frame

  // Weight of each sample: strongest in the middle, nothing in the corners.
  const WEIGHT = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const d2 = ((i - R) ** 2 + (j - R) ** 2) / (R * R);
    WEIGHT[j * N + i] = d2 > 1 ? 0 : Math.exp(-1.5 * d2);
  }

  /** Picture with half- and quarter-size copies (made when first needed). */
  class Picture {
    constructor(d, w, h) { this.w = w; this.h = h; this.levels = [{ d, w, h }]; }
    level(n) {
      while (this.levels.length <= n) {
        const { d, w: W, h: H } = this.levels[this.levels.length - 1];
        const w = W >> 1, h = H >> 1, o = new Uint8Array(w * h);
        for (let y = 0; y < h; y++) for (let x = 0, a = y * 2 * W, k = y * w; x < w; x++, a += 2, k++) o[k] = (d[a] + d[a + 1] + d[a + W] + d[a + W + 1] + 2) >> 2;
        this.levels.push({ d: o, w, h });
      }
      return this.levels[n];
    }
  }

  // A pose { x, y, s, a } says where the point is and how the object is sized and turned there.
  // A patch { T, u, v, step } sits at (u, v) next to the point, in units of the object.
  const at = (q, u, v) => { const c = Math.cos(q.a) * q.s, s = Math.sin(q.a) * q.s; return { x: q.x + c * u - s * v, y: q.y + s * u + c * v }; };
  const levelFor = (d) => (d >= 4 ? 2 : d >= 2 ? 1 : 0);

  /** Samples patch p at pose q; samples outside the picture: -1. */
  function sample(im, q, p, out, lv = levelFor(q.s * p.step), stride = 1) {
    const f = 1 << lv, m = at(q, p.u, p.v), L = im.level(lv), { d, w, h } = L;
    const cx = (m.x + 0.5) / f - 0.5, cy = (m.y + 0.5) / f - 0.5;
    const c = Math.cos(q.a) * q.s * p.step / f, s = Math.sin(q.a) * q.s * p.step / f;
    for (let j = 0; j < N; j += stride) for (let i = 0; i < N; i += stride) {
      const k = j * N + i;
      if (!WEIGHT[k]) { out[k] = -1; continue; }
      const x = cx + c * (i - R) - s * (j - R), y = cy + s * (i - R) + c * (j - R);
      const x0 = Math.floor(x), y0 = Math.floor(y);
      if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) { out[k] = -1; continue; }
      const fx = x - x0, fy = y - y0, o = y0 * w + x0;
      out[k] = (d[o] * (1 - fx) + d[o + 1] * fx) * (1 - fy) + (d[o + w] * (1 - fx) + d[o + w + 1] * fx) * fy;
    }
    return out;
  }

  /** Weighted correlation (−1 … 1) with the numbers the fit needs; null: too little to compare. */
  function correlate(A, B, robust, stride = 1) {
    let w = 0, a = 0, b = 0, aa = 0, bb = 0, ab = 0, all = 0;
    for (let j = 0; j < N; j += stride) for (let i = 0; i < N; i += stride) {
      const k = j * N + i;
      all += WEIGHT[k];
      if (A[k] < 0 || B[k] < 0) continue;
      const g = robust ? WEIGHT[k] * robust[k] : WEIGHT[k], x = A[k], y = B[k];
      w += g; a += g * x; b += g * y; aa += g * x * x; bb += g * y * y; ab += g * x * y;
    }
    if (w < all * 0.25) return null;
    a /= w; b /= w;
    const va = Math.sqrt(Math.max(1e-6, aa / w - a * a)), vb = Math.sqrt(Math.max(1e-6, bb / w - b * b));
    if (va < 1.5 || vb < 1.5) return null; // a plain surface has nothing to hold on to
    return { score: (ab / w - a * b) / (va * vb), a, b, va, vb };
  }

  /** Solves the 4×4 system M·x = v; null if it can't be solved. */
  function solve4(M, v) {
    const m = M.map((r, i) => [...r, v[i]]);
    for (let i = 0; i < 4; i++) {
      let p = i;
      for (let r = i + 1; r < 4; r++) if (Math.abs(m[r][i]) > Math.abs(m[p][i])) p = r;
      if (Math.abs(m[p][i]) < 1e-9) return null;
      [m[i], m[p]] = [m[p], m[i]];
      for (let r = 0; r < 4; r++) {
        if (r === i) continue;
        const f = m[r][i] / m[i][i];
        for (let c = i; c < 5; c++) m[r][c] -= f * m[i][c];
      }
    }
    return m.map((r, i) => r[4] / r[i]);
  }

  const cur = new Float32Array(N * N), rob = new Float32Array(N * N);
  const lim = (x, l) => Math.max(-l, Math.min(l, x));
  /** Fine fit of patch p, starting at pose q0 (moveOnly: size and turn stay; noTurn: the turn stays). @returns { q, score } or null */
  function refine(im, p, q0, moveOnly, noTurn) {
    const T = p.T;
    let q = q0, best = null;
    rob.fill(1);
    for (let it = 0; it < 14; it++) {
      sample(im, q, p, cur, levelFor(q0.s * p.step));
      const c = correlate(cur, T, rob);
      if (!c) break;
      if (!best || c.score > best.score) best = { q, score: c.score };
      const M = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]], v = [0, 0, 0, 0];
      for (let j = 1; j < N - 1; j++) for (let i = 1; i < N - 1; i++) {
        const k = j * N + i;
        if (cur[k] < 0 || T[k] < 0) continue;
        const r = (T[k] - c.b) / c.vb - (cur[k] - c.a) / c.va;
        rob[k] = 1 / (1 + r * r * 4);
        if (cur[k - 1] < 0 || cur[k + 1] < 0 || cur[k - N] < 0 || cur[k + N] < 0) continue;
        const g = WEIGHT[k] * rob[k];
        const gx = (cur[k + 1] - cur[k - 1]) / (2 * c.va), gy = (cur[k + N] - cur[k - N]) / (2 * c.va);
        const u = i - R, w = j - R, J2 = gx * u + gy * w, J3 = gy * u - gx * w;
        v[0] += g * gx * r; v[1] += g * gy * r; v[2] += g * J2 * r; v[3] += g * J3 * r;
        M[0][0] += g * gx * gx; M[0][1] += g * gx * gy; M[0][2] += g * gx * J2; M[0][3] += g * gx * J3;
        M[1][1] += g * gy * gy; M[1][2] += g * gy * J2; M[1][3] += g * gy * J3;
        M[2][2] += g * J2 * J2; M[2][3] += g * J2 * J3; M[3][3] += g * J3 * J3;
      }
      for (let m = 0; m < 4; m++) { for (let n = 0; n < m; n++) M[m][n] = M[n][m]; M[m][m] *= 1.001; }
      if (moveOnly) M[2][2] = 1e12;
      if (moveOnly || noTurn) M[3][3] = 1e12;
      const d = solve4(M, v);
      if (!d) break;
      // Move the patch's middle, then work out where the point is from there.
      const du = lim(d[0], 3), dv = lim(d[1], 3), m = at(q, p.u + du * p.step, p.v + dv * p.step);
      const n = { x: 0, y: 0, s: q.s * Math.exp(lim(d[2], 0.1)), a: q.a + lim(d[3], 0.1) }, o = at(n, p.u, p.v);
      q = { ...n, x: m.x - o.x, y: m.y - o.y };
      if (Math.abs(d[0]) + Math.abs(d[1]) < 0.004 && Math.abs(d[2]) + Math.abs(d[3]) < 0.0005) {
        const e = correlate(sample(im, q, p, cur, levelFor(q0.s * p.step)), T, rob);
        if (e && e.score > best.score) best = { q, score: e.score };
        break;
      }
    }
    return best;
  }

  const rough = new Float32Array(N * N);
  /** Rough search for patch p around pose q, `reach` pixels each way. */
  function search(im, p, q, reach) {
    const lv = q.s * p.step < 2 ? 1 : 2, d = 1 << lv, n = Math.ceil(reach / d);
    let best = null;
    for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) {
      const t = { ...q, x: q.x + i * d, y: q.y + j * d };
      const c = correlate(sample(im, t, p, rough, lv, 3), p.T, null, 3);
      if (!c) continue;
      const score = c.score - 0.1 * Math.hypot(i, j) / (n || 1); // nearby is more likely
      if (!best || score > best.score) best = { score, q: t };
    }
    return best && best.q;
  }

  /** Follows the point through frames handed over one by one (forwards or backwards). */
  class Follower {
    constructor(im, x, y) {
      this.q = { x, y, s: 1, a: 0 };
      this.v = { x: 0, y: 0 };
      this.fine = [this.cut(im, this.q, FINE)];
      this.wide = [this.cut(im, this.q, WIDE)];
      this.body = null;     // patch that carries the point while it is outside
      this.away = false;
      this.inside = 0;
      this.last = im;       // the last frame in which something was found (pose: this.q)
      this.miss = 0;
    }
    cut(im, q, px, u = 0, v = 0) {
      const p = { T: null, u, v, step: px / q.s, s: q.s };
      p.T = sample(im, q, p, new Float32Array(N * N));
      return p;
    }
    // Middle of the big patch: straight inwards from the edges the point is near to.
    cutBody(im, q) {
      const r = Math.min(BODY * R, Math.min(im.w, im.h) * 0.3), inX = Math.max(r, Math.min(im.w - r, q.x)), inY = Math.max(r, Math.min(im.h - r, q.y));
      const dx = (inX - q.x) / q.s, dy = (inY - q.y) / q.s, c = Math.cos(-q.a), s = Math.sin(-q.a);
      return this.cut(im, q, r / R, c * dx - s * dy, s * dx + c * dy);
    }
    /** Fits the patches of a list (oldest first: least drift) at pose q. */
    fit(im, list, q, moveOnly) {
      let best = null;
      for (const p of list) {
        const h = refine(im, p, q, moveOnly);
        if (h && (!best || h.score > best.score)) best = h;
        if (best && best.score >= GOOD) break;
      }
      return best;
    }
    /** Adds a patch from the last frame in which the point was found. */
    renew(list, px) {
      list.push(this.cut(this.last, this.q, px));
      if (list.length > 4) list.splice(1, 1); // the first stays
    }
    /**
     * The point itself, near pose q. The small patch gives the exact place (size and turn are
     * those of q: a small round light shows neither); the bigger one tells look-alikes apart.
     */
    findPoint(im, q, reach, fresh) {
      const ratio = (l) => { const r = q.s / l[l.length - 1].s; return r > 1.25 || r < 0.8; };
      let w = this.fit(im, this.wide, q);
      const around = (h) => {
        let best = 0;
        for (const p of this.wide.slice(-2)) { const c = correlate(sample(im, h.q, p, cur), p.T); if (c) best = Math.max(best, c.score); }
        return best;
      };
      let f = null;
      const attempt = (t) => {
        const h = this.fit(im, this.fine, t, true);
        if (!h) return;
        h.around = around(h);
        h.sum = h.score + h.around - (fresh || !this.away ? 0.15 : 0.5) * Math.hypot(h.q.x - q.x, h.q.y - q.y) / reach;
        if (!f || h.sum > f.sum) f = h;
      };
      attempt(q);
      if (fresh && (!f || f.around < GOOD || ratio(this.wide))) {
        this.renew(this.wide, WIDE);
        w = this.fit(im, this.wide.slice(-1), q) || w;
        f = null;
        attempt(q);
      }
      if (w && w.score > LOST) attempt({ ...q, x: w.q.x, y: w.q.y });
      if (!f || f.score < GOOD || f.around < 0.7) {
        for (const p of new Set([this.fine[this.fine.length - 1], this.fine[0], this.wide[this.wide.length - 1]])) {
          const t = search(im, p, q, reach);
          if (t) attempt(t);
        }
      }
      if (fresh && f && (f.score < GOOD || ratio(this.fine))) { this.renew(this.fine, FINE); attempt(f.q); }
      return f && f.score >= LOST && f.sum > 1.1 ? f : null;
    }
    accept(im, q) {
      this.v = this.miss ? { x: 0, y: 0 } : { x: q.x - this.q.x, y: q.y - this.q.y };
      this.q = q;
      this.last = im;
      this.miss = 0;
    }
    /** How the object around the point has moved since the last frame: big patch p, near pose q. */
    fitBody(im, p, q, reach, enough = GOOD, noTurn = true) {
      let h = refine(im, p, q, false, noTurn);
      if (!h || h.score < enough) {
        const f = search(im, p, q, reach), g = f && refine(im, p, f, false, noTurn);
        if (g && (!h || g.score > h.score)) h = g;
      }
      return h;
    }
    /**
     * @returns { x, y, away, jump } or null when nothing is found. away: the point itself isn't
     * visible, its place is estimated; jump: correction when it is visible again.
     */
    next(im, mayReturn = true) {
      const k = Math.min(this.miss, 5) + 1, reach = Math.min(160, 60 * k);
      const pred = { ...this.q, x: this.q.x + this.v.x * k, y: this.q.y + this.v.y * k };
      const within = (q, m) => q.x >= m && q.y >= m && q.x < im.w - m && q.y < im.h - m;
      if (!this.away) {
        // The big patch says where to look; so a look-alike nearby isn't taken for the point.
        const b = this.fitBody(im, this.cutBody(this.last, this.q), pred, 88, 0.95, false); // from one frame to the next hardly anything changes
        const sure = b && b.score > 0.75, from = sure ? b.q : pred;
        const hit = within(from, 3) ? this.findPoint(im, from, sure ? 14 : 40, true) : null;
        if (hit && hit.around > 0.6 && Math.hypot(hit.q.x - from.x, hit.q.y - from.y) < (sure ? 10 : 60)) { this.accept(im, hit.q); return { x: hit.q.x, y: hit.q.y }; }
        this.away = true;
        this.inside = 0;
        this.body = this.cutBody(this.last, this.q);
      }
      let h = this.fitBody(im, this.body, pred, reach);
      if ((!h || h.score < GOOD) && !this.miss) {
        const p = this.cutBody(this.last, this.q), e = this.fitBody(im, p, pred, 88, 0.95);
        if (e && (!h || e.score > h.score)) { h = e; this.body = p; }
      }
      if (!h || h.score < LOST) { this.miss++; return null; }
      this.accept(im, h.q);
      if (mayReturn && within(h.q, 8)) {
        // Back in the picture: look for the point itself.
        const hit = this.findPoint(im, h.q, 30 + 4 * Math.min(20, this.inside), false);
        if (hit && hit.score > 0.75 && hit.around > 0.5) {
          this.away = false;
          const jump = { x: hit.q.x - h.q.x, y: hit.q.y - h.q.y };
          this.q = hit.q;
          return { x: hit.q.x, y: hit.q.y, jump };
        }
        this.inside++;
      }
      return { x: h.q.x, y: h.q.y, away: true };
    }
  }

  /** Spreads the corrections over the frames in which the point was away. order: indices as followed. */
  function smoothReturns(res, order) {
    for (let e = 0; e < order.length; e++) {
      const r = res[order[e]];
      if (!r || !r.jump) continue;
      let b = e - 1;
      while (b >= 0 && (!res[order[b]] || res[order[b]].away)) b--;
      for (let j = b + 1; j < e; j++) {
        const p = res[order[j]], u = (j - b) / (e - b);
        if (p) { p.x += r.jump.x * u; p.y += r.jump.y * u; }
      }
    }
  }

  /**
   * @param o { source, from, to (file time), picks: [{ t, x, y }] — points set by hand, x/y as a
   *   share of the displayed picture —, signal, onProgress(fraction) }
   * @returns { ts, xs, ys, lost, away } position in every frame; lists of [t0, t1]:
   *   lost: not found; away: outside the picture without a point set by hand on both sides (estimated,
   *   and look-alikes can be mistaken for it when it comes back)
   */
  async function trackPoint({ source, from, to, picks, signal, onProgress }) {
    const Render = global.Render;
    const track = source.demux.video;
    const all = Float64Array.from(track.samples.pts).sort();
    const floorIdx = (t) => { let lo = 0, hi = all.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (all[m] <= t + 1e-4) lo = m; else hi = m - 1; } return lo; };
    const i0 = floorIdx(from);
    const pts = all.subarray(i0, Math.max(i0, floorIdx(to - 1e-3)) + 1);
    const n = pts.length;

    const size = Render.displaySize(source);
    const k = Math.min(1, WORK / Math.max(size.w, size.h));
    const W = Math.max(16, Math.round(size.w * k)), H = Math.max(16, Math.round(size.h * k));
    const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : Object.assign(document.createElement('canvas'), { width: W, height: H });
    const ctx = cv.getContext('2d', { alpha: false }); // scaling on the GPU and reading back is far quicker than the other way round
    const picture = (f) => {
      Render.drawClip(ctx, f, f.displayWidth, f.displayHeight, source.rotation, W, H, { fit: 'fill' }, 'none', '#000');
      const px = ctx.getImageData(0, 0, W, H).data, d = new Uint8Array(W * H);
      for (let i = 0, o = 0; i < d.length; i++, o += 4) d[i] = (px[o] * 77 + px[o + 1] * 150 + px[o + 2] * 29) >> 8;
      return new Picture(d, W, H);
    };
    /** Calls fn(index, picture) for the frames a … b in order. */
    const eachFrame = async (a, b, fn) => {
      const r = new Render.VideoReader({ source, in: pts[a], out: pts[b] }, pts[a]);
      try {
        for (let i = a; i <= b; i++) {
          if (signal && signal.aborted) throw new DOMException('Cancelled', 'AbortError');
          const f = await r.frameAt(pts[i], signal);
          if (f) fn(i, picture(f));
        }
      } finally { r.close(); }
    };

    const marks = [...new Map(picks.map((p) => [Math.max(0, Math.min(n - 1, floorIdx(p.t) - i0)), p])).entries()]
      .map(([i, p]) => ({ i, x: p.x * W, y: p.y * H })).sort((a, b) => a.i - b.i);
    const last = marks.length - 1;
    const total = Math.max(1, (n - 1 - marks[0].i) + marks[last].i);
    let done = 0;
    const tick = () => { if (onProgress && ++done % 5 === 0) onProgress(done / total); };

    // Forwards from each point set by hand to the next one (or the end).
    const fwd = new Array(n).fill(null), bwd = new Array(n).fill(null);
    let fo = null;
    await eachFrame(marks[0].i, n - 1, (i, im) => {
      const m = marks.find((q) => q.i === i);
      if (m) { fo = new Follower(im, m.x, m.y); fwd[i] = { x: m.x, y: m.y, score: 1 }; } else fwd[i] = fo.next(im, i > marks[last].i);
      tick();
    });
    // Backwards, in pieces that fit into memory.
    const piece = Math.max(8, Math.floor(CHUNK_BYTES / (W * H)));
    fo = null;
    for (let b = marks[last].i; b >= 0; b -= piece) {
      const a = Math.max(0, b - piece + 1), ims = [];
      await eachFrame(a, b, (i, im) => { ims[i - a] = im; });
      for (let i = b; i >= a; i--) {
        const im = ims[i - a];
        ims[i - a] = null;
        const m = marks.find((q) => q.i === i);
        if (m && im) { fo = new Follower(im, m.x, m.y); bwd[i] = { x: m.x, y: m.y, score: 1 }; } else if (fo && im) bwd[i] = fo.next(im, i < marks[0].i);
        tick();
      }
      await new Promise((r) => setTimeout(r));
    }

    const idx = [...Array(n).keys()];
    smoothReturns(fwd, idx);
    smoothReturns(bwd, idx.reverse());

    const res = new Array(n).fill(null);
    for (let i = 0; i < marks[0].i; i++) res[i] = bwd[i];
    for (let i = marks[last].i; i < n; i++) res[i] = fwd[i];
    // Between two points set by hand: each direction is right until the point leaves the picture;
    // from there to where the other one is right again, one passes smoothly into the other.
    for (let m = 0; m < last; m++) {
      const l = marks[m].i, r = marks[m + 1].i;
      let a = l, b = r;
      while (a + 1 < r && fwd[a + 1] && !fwd[a + 1].away) a++;
      while (b - 1 > l && bwd[b - 1] && !bwd[b - 1].away) b--;
      if (a >= b - 1) { a = l; b = r; } // never away
      for (let i = l; i <= r; i++) {
        const f = fwd[i], g = bwd[i], u = (i - a) / (b - a);
        if (i <= a) res[i] = f;
        else if (i >= b) res[i] = g;
        else if (f && g) res[i] = { x: f.x + (g.x - f.x) * u, y: f.y + (g.y - f.y) * u };
      }
    }
    const away = [];
    for (let i = 0; i < n; i++) {
      if (!res[i] || !res[i].away) continue;
      let e = i;
      while (e + 1 < n && res[e + 1] && res[e + 1].away) e++;
      away.push([pts[i], pts[e]]);
      i = e;
    }
    // Frames without a result: a straight line between the neighbours.
    const lost = [];
    for (let i = 0; i < n; i++) {
      if (res[i]) continue;
      let e = i;
      while (e + 1 < n && !res[e + 1]) e++;
      const p = res[i - 1], q = res[e + 1];
      for (let j = i; j <= e; j++) {
        const u = p && q ? (j - i + 1) / (e - i + 2) : p ? 0 : 1;
        const A = p || q, B = q || p;
        res[j] = { x: A.x + (B.x - A.x) * u, y: A.y + (B.y - A.y) * u };
      }
      lost.push([pts[i], pts[e]]);
      i = e;
    }
    return { ts: Array.from(pts), xs: res.map((p) => p.x / W), ys: res.map((p) => p.y / H), lost, away };
  }

  global.Track = { trackPoint };
})(typeof window !== 'undefined' ? window : globalThis);

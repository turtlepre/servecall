// Night and dusk: a ball smeared into a streak by a slow shutter, and when
// to look for streaks instead of round yellow blobs.
//
// Under court lights (and at dusk) the camera exposes each frame for 1/120
// or 1/60 s, and a ball in flight is drawn as a streak several times longer
// than it is wide. Each pixel of the streak sees the ball for only a part of
// the exposure, so its colour is a mix of ball and court. The day detector
// (detector.js) measures yellowness as max(0, min(R, G) - B), clipped at
// zero: over a blue court the ball must cover a pixel for more than half of
// the exposure before anything shows, and most streaks vanish.
//
// NightDetector instead uses a feature that is linear in how long the ball
// covered a pixel, sets its threshold from the noise it measures, keeps a
// blob only if it holds a ball's worth of colour change in total (which
// smearing does not change), and describes it by its moments: centre, axis,
// length and width. FrameNormalizer evens out lamp flicker and exposure
// steps before any frames are compared. NightAuto decides from what is seen
// whether the night path is needed. The pipeline (pipeline.js) wires them in
// only when asked (its night setting); by default nothing here runs.

// Exposure (s) from which the day path misses balls: 1/250 s still works by
// day (test/scenarios.js test 6), 1/180 s does not.
export const DAY_MAX_EXPOSURE = 1 / 240;
// Exposure (s) from which the night path, too, misses many balls. Measured
// in the sim (test/night.js --full): at 1/60 s it meets its targets; at
// 1/30 s (30 fps) it judges all strokes but 85-100 % of serves at the
// recommended spots, landing 1.5-4 times as far off as by day; at 1/20 s
// (20 fps) 8 of 20 serves, at 1/15 s none. The limit lies between 1/60 and
// 1/30 s.
export const NIGHT_MAX_EXPOSURE = 1 / 45;
export const NIGHT_SETTINGS = Object.freeze(['auto', 'on', 'off']);

// The tuning of the night detector (a mode profile's night block may
// change any of these, modes.js):
//   k, kLo: seed and growth thresholds, in noise sigmas above the feature's
//     median; tMin: at least this far above it (seed; growth half of it),
//     in units of the 0-255 colour scale
//   kappaUp, kappaDown: luminance penalties of the feature (see below)
//   ink: a blob must hold this many times (pi/4) dMin^2 of feature, a ball's
//     worth at the smallest size the watched volume shows
//   half: work at half resolution (2x2 binning, itself a matched filter)
//   refine: ... and take each blob's centre at full resolution (over the
//     pixels of the blob, from frames kept as they came): binning puts a
//     streak 1.5-2 binned pixels wide on too few pixels across, and its
//     centre then leans towards the middle of a pixel
//   bands, refTau: flicker bands and the time constant (s) of their reference
//   minGapMs: compared frames lie at least the exposure plus this apart, so
//     that one frame's streak never touches the next one's
//   edgeShake: shake tolerance at strong edges (0: off; see _edgeMap)
//   growEither: a blob grows into pixels new against either compared frame
//     (its seeds must be new against both; see process)
//   minPixels: the processing size below which the night path loses balls
//     (reported to the app as light.minPixels, a floor for its speed control)
export const NIGHT_DEFAULTS = Object.freeze({
  k: 4.5, kLo: 2.5, tMin: 4, kappaUp: 0.5, kappaDown: 1, ink: 25, half: true, refine: true, bands: 16, refTau: 0.4, minGapMs: 2, edgeShake: 1, growEither: true, minPixels: 0,
});

// The median of a[0..n) (values in 4x units, about -1024 to 1023), by a
// histogram of whole units, interpolated within the bin; hist: scratch
// Uint32Array(2048).
function median(a, n, hist) {
  hist.fill(0);
  for (let i = 0; i < n; i++) {
    let b = Math.floor(a[i]) + 1024;
    if (b < 0) b = 0; else if (b > 2047) b = 2047;
    hist[b]++;
  }
  const half = n / 2;
  let c = 0;
  for (let b = 0; b < 2048; b++) {
    const k = hist[b];
    if (c + k >= half) return b - 1024 + (k ? (half - c) / k : 0);
    c += k;
  }
  return 0;
}

// (The penalty kU * max(0, d) + kD * max(0, -d) is written a |d| + b d, and
// min and max of two values as half their sum less or plus half their
// distance: under noise the signs are random, and branches on them cost
// more than the arithmetic. With quarter units the results are exact.)

// The feature at every step-th pixel (the noise sample): G, the smaller of
// the two differences (the feature), G2 the larger. Returns the count.
function gridPass(n, step, Yc, Lc, Y1, L1, Y2, L2, kU, kD, G, G2) {
  const a = 0.5 * (kU + kD), b = 0.5 * (kU - kD);
  let m = 0;
  for (let i = step >> 1; i < n; i += step) {
    const yc = Yc[i], lc = Lc[i], d1 = lc - L1[i], d2 = lc - L2[i];
    const f1 = yc - Y1[i] - a * Math.abs(d1) - b * d1, f2 = yc - Y2[i] - a * Math.abs(d2) - b * d2;
    const sm = 0.5 * (f1 + f2), df = 0.5 * Math.abs(f1 - f2);
    G[m] = sm - df;
    G2[m++] = sm + df;
  }
  return m;
}

// The feature of every pixel (F: the larger difference with either, else
// the smaller), its seeds (both differences above hi: M 2, listed in seeds
// while there is room) and growth pixels (F above lo: M 1). At the pixels
// of the edge map E (or none: null; never set on the border), a seed must
// also be new against the compared frames' largest yellowness in its 3x3
// neighbourhood (see NightDetector._edgeMap; w: the row length). Returns the
// number of seeds.
function featurePass(n, Yc, Lc, Y1, L1, Y2, L2, kU, kD, hi, lo, either, F, M, seeds, E, w) {
  const a = 0.5 * (kU + kD), b = 0.5 * (kU - kD), e = either ? 1 : -1;
  const cap = seeds.length;
  let ns = 0;
  for (let i = 0; i < n; i++) {
    const yc = Yc[i], lc = Lc[i], d1 = lc - L1[i], d2 = lc - L2[i];
    const p1 = a * Math.abs(d1) + b * d1, p2 = a * Math.abs(d2) + b * d2;
    const f1 = yc - Y1[i] - p1, f2 = yc - Y2[i] - p2;
    const sm = 0.5 * (f1 + f2), df = 0.5 * Math.abs(f1 - f2);
    const g = sm + e * df;
    F[i] = g;
    if (sm - df > hi && (E === null || !E[i] || (yc - max3x3(Y1, i, w) - p1 > hi && yc - max3x3(Y2, i, w) - p2 > hi))) { M[i] = 2; if (ns < cap) seeds[ns] = i; ns++; } else M[i] = g > lo ? 1 : 0;
  }
  return ns;
}

// The largest of Y in the 3x3 neighbourhood of pixel i (not on the border)
// of an image w wide.
function max3x3(Y, i, w) {
  let m = Y[i];
  for (let k = i - w - 1; k <= i + w + 1; k += w) {
    if (Y[k] > m) m = Y[k];
    if (Y[k + 1] > m) m = Y[k + 1];
    if (Y[k + 2] > m) m = Y[k + 2];
  }
  return m;
}

// ---- Lamp flicker ------------------------------------------------------------

// Mains-powered lamps flicker at twice the mains frequency. Integrated over
// an exposure of whole flicker periods (1/120 or 1/60 s at 60 Hz, what a
// phone's anti-banding picks) it cancels; over other exposures it is left as
// a brightness that changes from frame to frame and, with a rolling shutter,
// as bands down the frame. The ball is lit by it like everything else.
//
// FrameNormalizer measures, for each of `bands` horizontal bands of the
// region and each colour channel, the frame's mean against a slow reference
// (exponential, time constant tau seconds) and gives the gains by which each
// row's pixels are to be divided, before any two frames are compared. Moving
// players and balls must not count as flicker: each band's mean is taken
// twice, the second time over the samples within 10 % of the first.
export class FrameNormalizer {
  constructor({ bands = 16, tau = 0.4 } = {}) {
    this.bands = bands;
    this.tau = tau;
    this.reset();
  }

  reset() {
    this.ref = null;
    this.level = 0;
    this.gains = null;
  }

  configure({ bands, tau } = {}) {
    if (bands !== undefined && bands !== this.bands) { this.bands = bands; this.reset(); }
    if (tau !== undefined) this.tau = tau;
  }

  // rgba: w x h pixels; fps: frames per second (for tau). Returns the gains,
  // Float64Array(3 * bands): g[3 b + c] for band b (from the top), channel c.
  measure(rgba, w, h, fps = 30) {
    const B = this.bands, S = new Float64Array(3 * B);
    const step = 4;
    for (let b = 0; b < B; b++) {
      const y0 = Math.floor(b * h / B), y1 = Math.floor((b + 1) * h / B);
      for (let c = 0; c < 3; c++) {
        // first mean, then the mean of the samples within 10 % of it
        let s = 0, n = 0;
        for (let y = y0 + 1; y < y1; y += step) for (let i = (y * w + 2) * 4 + c, e = (y * w + w) * 4; i < e; i += 4 * step) { s += rgba[i]; n++; }
        if (!n) { S[3 * b + c] = NaN; continue; }
        const m = s / n, lo = 0.9 * m, hi = 1.1 * m;
        let s2 = 0, n2 = 0;
        for (let y = y0 + 1; y < y1; y += step) {
          for (let i = (y * w + 2) * 4 + c, e = (y * w + w) * 4; i < e; i += 4 * step) {
            const v = rgba[i];
            if (v >= lo && v <= hi) { s2 += v; n2++; }
          }
        }
        S[3 * b + c] = n2 >= 0.25 * n ? s2 / n2 : m;
      }
    }
    const g = new Float64Array(3 * B);
    if (!this.ref) this.ref = Float64Array.from(S);
    for (let i = 0; i < 3 * B; i++) g[i] = this.ref[i] > 0 && S[i] > 0 ? S[i] / this.ref[i] : 1;
    const a = 1 - Math.exp(-1 / (Math.max(0.05, this.tau) * Math.max(1, fps)));
    for (let i = 0; i < 3 * B; i++) if (Number.isFinite(S[i])) this.ref[i] = Number.isFinite(this.ref[i]) ? this.ref[i] + a * (S[i] - this.ref[i]) : S[i];
    // the flicker level: the root-mean-square deviation of the bands'
    // brightness from the reference, smoothed over about a second
    let q = 0;
    for (let b = 0; b < B; b++) {
      const d = (g[3 * b] + g[3 * b + 1] + g[3 * b + 2]) / 3 - 1;
      q += d * d;
    }
    const lv = Math.sqrt(q / B), al = 1 - Math.exp(-1 / Math.max(1, fps));
    this.level = this.level ? this.level + al * (lv - this.level) : lv;
    this.gains = g;
    return g;
  }
}

// ---- Streak detection ------------------------------------------------------

// Same interface as detector.js Detector: configure, reset, rescale,
// process(rgba, w, h) -> candidates (processed px, centres at pixel
// centres), stride, lastSkipped, lastChangeFrac.
//
// Per frame (by default at half resolution, 2x2 binned):
//   Y = min(R, G) - B (yellowness, not clipped) and L = (R + G + B) / 3,
//   after the flicker gains, kept for the frames `s` and `2s` back, with
//   s = max(stride, ceil((exposure + minGap) * fps)).
//   The feature f = min over those two of
//     (Y - Y_j) - kappaUp * max(0, L - L_j) - kappaDown * max(0, L_j - L):
//   linear in how long the ball covered the pixel; kappaUp keeps out white
//   things moving over a blue court (shirts, shoes), kappaDown the ball's own
//   shadow (a shadow over a blue court raises min(R, G) - B).
//   Noise: the median and MAD of f on a sparse grid (around the median: the
//   minimum of two differences and the penalties make it negative).
//   Blobs: 8-connected, seeded above median + max(tMin, k sigma) (at strong
//   edges also against the compared frames' 3x3 maxima: camera shake, see
//   _edgeMap), grown above median + max(tMin / 2, kLo sigma) against either
//   compared frame (growEither); kept when they hold a ball's worth of
//   feature ("ink"), are no wider than a ball can look (2.5 dMax + 2) and no
//   longer than maxSpan.
//   Candidate: the weighted centre (refine: at full resolution, from the
//   frames as they came); area pi/4 wid^2, the ball's own size
//   (pipeline.js _bornNear compares areas with a ball's); weight: the ink;
//   streak { len, wid, ax, ay, ends, bent, peak } from the weighted moments
//   (len = sqrt(12 (l1 - l2)): for a disc swept along a segment exactly the
//   segment's length; wid = 4 sqrt(l2): the disc's diameter). bent: the
//   middle third lies off the line through the outer two by half a width or
//   more (the ball bounced during this exposure). ends: not measured yet (null).
//   Every blob carries it, a round one (len <= 1.2 wid: a ball moving
//   slowly, or a short shutter) too: NightAuto measures the shutter from
//   the lengths of all of them (a short one is what turns 'auto' back to
//   day), and the bounce fit weighs every sample by them (streakSamples:
//   for a round blob along an axis that means little, at most twice as much
//   across it as along; the night matrix was measured so). Only the drawing
//   (app.js, 분석 보기) tells a streak, longer than 1.2 widths, from a ball
//   seen round.
// Internally values are 4x the 0-255 scale (sums over a 2x2 bin).
export class NightDetector {
  constructor() {
    this.w = 0;
    this.h = 0;
    this.frames = 0;
    this.cur = 0;
    this.threshold = 30; // (the day detector's; not used here)
    this.maxChangeFrac = 0.03;
    this.minArea = 2;
    this.maxArea = Infinity;
    this.maxSpan = 400;
    this.maxCands = 12;
    this.stride = 1; // the pipeline's pacing (as detector.js)
    this.exposure = null; // s, null when not known
    this.fps = 30;
    this.dMin = 2; // ball diameter over the watched volume, processed px
    this.dMax = 12;
    Object.assign(this, NIGHT_DEFAULTS);
    this.lastChangeFrac = 0;
    this.lastSkipped = false;
    this.sigma = 0; // noise of the feature, 0-255 units (smoothed)
    this.median = 0;
    this.normalizer = new FrameNormalizer({ bands: this.bands, tau: this.refTau });
    this.stats = { frames: 0, candidates: 0, rejectedInk: 0, skipped: 0 };
    this._s = 1;
    this._sig4 = 0;
    this._med4 = 0;
  }

  configure(o) {
    for (const k of ['threshold', 'maxChangeFrac', 'minArea', 'maxArea', 'maxSpan', 'maxCands', 'dMin', 'dMax', 'k', 'kLo', 'tMin', 'kappaUp', 'kappaDown', 'ink', 'minGapMs', 'edgeShake', 'growEither', 'refine', 'minPixels']) {
      if (o[k] !== undefined) this[k] = o[k];
    }
    if (o.half !== undefined && !!o.half !== !!this.half) { this.half = !!o.half; this.Y = null; }
    if (o.bands !== undefined || o.refTau !== undefined) {
      if (o.bands !== undefined) this.bands = o.bands;
      if (o.refTau !== undefined) this.refTau = o.refTau;
      this.normalizer.configure({ bands: this.bands, tau: this.refTau });
    }
    if (o.exposure !== undefined) this.exposure = o.exposure;
    if (o.fps !== undefined && o.fps > 0) this.fps = o.fps;
    if (o.stride !== undefined) this.stride = Math.max(1, Math.round(o.stride));
    const s = this._strideFor();
    if (s !== this._s) {
      this._s = s;
      // (the frames remembered are kept, as detector.js does)
      if (this.Y && this.Y.length < 2 * s + 1) this._grow(2 * s + 1);
    }
  }

  // Frames between the compared ones: the pacing stride, or more when one
  // exposure lasts nearly a frame period (consecutive streaks touch end to
  // end and must not be compared with each other). An unknown exposure is
  // taken as the longest the frame rate allows.
  _strideFor() {
    const E = this.exposure > 0 ? this.exposure : 1 / this.fps;
    return Math.max(this.stride, Math.ceil((E + this.minGapMs / 1000) * this.fps - 1e-6));
  }

  get compareStride() {
    return this._s;
  }

  // Frames the detector needs before it finds anything.
  get warmup() {
    return 2 * this._s + 1;
  }

  reset() {
    this.frames = 0;
    this.rawFrames = 0;
    this.normalizer.reset();
    this._sig4 = 0;
    this._med4 = 0;
  }

  _bin() {
    return this.half ? 2 : 1;
  }

  _alloc(w, h, N = 2 * this._s + 1) {
    const B = this._bin(), bw = Math.max(1, Math.floor(w / B)), bh = Math.max(1, Math.floor(h / B)), n = bw * bh;
    this.w = w;
    this.h = h;
    this.bw = bw;
    this.bh = bh;
    this.Y = Array.from({ length: N }, () => new Int16Array(n));
    this.L = Array.from({ length: N }, () => new Int16Array(n));
    this.F = new Float32Array(n);
    this.M = new Uint8Array(n);
    this.stack = new Int32Array(n);
    this.list = new Int32Array(n);
    this.seeds = new Int32Array(Math.max(16, Math.ceil(this.maxChangeFrac * n) + 1));
    this.grid = new Float32Array(Math.ceil(n / this._gridStep(n)) + 2);
    this.grid2 = new Float32Array(this.grid.length);
    this.hist = new Uint32Array(2048);
    // the frames as they came, and their gains (for the centres at full resolution)
    this.P = new Array(N).fill(null);
    this.Pg = new Array(N).fill(null);
    this.rawFrames = 0;
    this.edge = null;
    this.frames = 0;
    this.cur = 0;
  }

  _gridStep(n) {
    return Math.max(1, Math.round(n / 6000)) | 1;
  }

  // A memory of N frames holding the frames remembered so far.
  _grow(N) {
    const { Y, L, P, Pg, cur } = this, N0 = Y.length, n = this.bw * this.bh;
    const keep = Math.min(this.frames, N0);
    const Y2 = new Array(N), L2 = new Array(N), P2 = new Array(N).fill(null), G2 = new Array(N).fill(null);
    for (let j = 1; j <= N; j++) {
      if (j <= keep) {
        const i = (cur + N0 - j) % N0;
        Y2[N - j] = Y[i];
        L2[N - j] = L[i];
        P2[N - j] = P[i];
        G2[N - j] = Pg[i];
      } else {
        Y2[N - j] = new Int16Array(n);
        L2[N - j] = new Int16Array(n);
      }
    }
    this.Y = Y2;
    this.L = L2;
    this.P = P2;
    this.Pg = G2;
    this.rawFrames = Math.min(this.rawFrames, keep);
    this.cur = 0;
    this.frames = keep;
  }

  // The same region at a new processing size: the frames remembered are
  // resampled (as detector.js does), so the ball is not lost meanwhile.
  rescale(w, h) {
    if (!this.Y || (w === this.w && h === this.h)) return;
    const { bw: w0, bh: h0, frames, cur } = this;
    const Y0 = this.Y, L0 = this.L;
    this._alloc(w, h, Y0.length);
    const { bw, bh } = this, kx = w0 / bw, ky = h0 / bh;
    for (let b = 0; b < Y0.length; b++) {
      for (const [src, dst] of [[Y0[b], this.Y[b]], [L0[b], this.L[b]]]) {
        for (let y = 0; y < bh; y++) {
          const fy = Math.min(h0 - 1.001, Math.max(0, (y + 0.5) * ky - 0.5));
          const y0 = Math.floor(fy), wy = fy - y0;
          for (let x = 0; x < bw; x++) {
            const fx = Math.min(w0 - 1.001, Math.max(0, (x + 0.5) * kx - 0.5));
            const x0 = Math.floor(fx), wx = fx - x0, i = y0 * w0 + x0, j = i + w0;
            dst[y * bw + x] = Math.round((src[i] * (1 - wx) + src[i + 1] * wx) * (1 - wy) + (src[j] * (1 - wx) + src[j + 1] * wx) * wy);
          }
        }
      }
    }
    this.frames = frames;
    this.cur = cur;
    // (the frames as they came are of the old size: none until refilled)
    this.rawFrames = 0;
  }

  // Bins the frame, evens out the light and stores Y and L (4x units).
  _store(rgba, w, h, Yc, Lc, g) {
    const { bw, bh, bands: NB } = this;
    const B = this._bin();
    for (let y = 0; y < bh; y++) {
      // the gains at this row, between the band centres
      const yc = B * y + B / 2;
      const fb = yc * NB / h - 0.5;
      let b0 = Math.floor(fb), a = fb - b0;
      if (b0 < 0) { b0 = 0; a = 0; }
      if (b0 >= NB - 1) { b0 = NB - 1; a = 0; }
      const b1 = Math.min(NB - 1, b0 + 1);
      const ir = 1 / ((1 - a) * g[3 * b0] + a * g[3 * b1]);
      const ig = 1 / ((1 - a) * g[3 * b0 + 1] + a * g[3 * b1 + 1]);
      const ib = 1 / ((1 - a) * g[3 * b0 + 2] + a * g[3 * b1 + 2]);
      if (B === 2) {
        const r0 = 2 * y * w * 4, r1 = r0 + w * 4;
        for (let x = 0, o = y * bw, p = r0, q = r1; x < bw; x++, o++, p += 8, q += 8) {
          const R = (rgba[p] + rgba[p + 4] + rgba[q] + rgba[q + 4]) * ir;
          const G = (rgba[p + 1] + rgba[p + 5] + rgba[q + 1] + rgba[q + 5]) * ig;
          const Bl = (rgba[p + 2] + rgba[p + 6] + rgba[q + 2] + rgba[q + 6]) * ib;
          Yc[o] = (R < G ? R : G) - Bl;
          Lc[o] = (R + G + Bl) / 3;
        }
      } else {
        for (let x = 0, o = y * bw, p = y * w * 4; x < bw; x++, o++, p += 4) {
          const R = 4 * rgba[p] * ir, G = 4 * rgba[p + 1] * ig, Bl = 4 * rgba[p + 2] * ib;
          Yc[o] = (R < G ? R : G) - Bl;
          Lc[o] = (R + G + Bl) / 3;
        }
      }
    }
  }

  // Camera shake. At strong edges of the picture (court lines, the net tape,
  // balls lying still), a fraction of a pixel of shake changes a pixel's
  // yellowness as much as a ball does, and the pixels along such an edge
  // would seed blobs that the tracker can link into chance balls. So at the
  // pixels of an edge map, a seed must also be new against the compared
  // frames' largest yellowness in its 3x3 neighbourhood: something that only
  // moved a little is not new. Only seeds are tested so: a ball's streak that
  // reaches over a line keeps all its pixels (growth and the centre use the
  // plain feature), and everywhere else nothing changes (a dilated reference
  // everywhere would raise the noise floor). The edge map (3x3 range of the
  // yellowness above edgeShake times the seed threshold) is taken once a
  // second from the newer compared frame.
  _edgeMap(Yj) {
    const { bw, bh } = this, n = bw * bh;
    if (this.edge && this.edge.length === n && this._edgeAge-- > 0) return;
    const E = this.edge && this.edge.length === n ? this.edge : new Uint8Array(n);
    E.fill(0);
    const lim = this.edgeShake * Math.max(4 * this.tMin, this.k * this._sig4);
    for (let y = 1; y < bh - 1; y++) {
      for (let x = 1, i = y * bw + 1; x < bw - 1; x++, i++) {
        let lo = Yj[i], hi = lo;
        for (let dy = -bw; dy <= bw; dy += bw) {
          for (let k = i + dy - 1; k <= i + dy + 1; k++) { const v = Yj[k]; if (v < lo) lo = v; else if (v > hi) hi = v; }
        }
        if (hi - lo > lim) E[i] = 1;
      }
    }
    this.edge = E;
    this._edgeAge = Math.round(this.fps);
  }

  process(rgba, w, h) {
    if (w !== this.w || h !== this.h || !this.Y) this._alloc(w, h);
    const { bw, bh } = this, n = bw * bh, N = this.Y.length, s = this._s;
    const Yc = this.Y[this.cur], Lc = this.L[this.cur];
    const g = this.normalizer.measure(rgba, w, h, this.fps);
    this._store(rgba, w, h, Yc, Lc, g);
    const keepRaw = this.half && this.refine;
    if (keepRaw) {
      const P = this.P[this.cur] && this.P[this.cur].length === rgba.length ? this.P[this.cur] : (this.P[this.cur] = new Uint8ClampedArray(rgba.length));
      P.set(rgba);
      this.Pg[this.cur] = g;
      this.rawFrames++;
    }
    this.frames++;
    this.stats.frames++;
    let cands = [];
    this.lastSkipped = false;
    if (this.frames >= 2 * s + 1) {
      const j1 = (this.cur + N - s) % N, j2 = (this.cur + N - 2 * s) % N;
      const L1 = this.L[j1], L2 = this.L[j2];
      const Y1 = this.Y[j1], Y2 = this.Y[j2];
      let E = null;
      if (this.edgeShake) {
        this._edgeMap(Y1);
        E = this.edge;
      }
      const kU = this.kappaUp, kD = this.kappaDown;
      // noise, on a sparse grid: of the feature, and of the larger of its two
      // parts (growEither)
      const G = this.grid, G2 = this.grid2;
      const m = gridPass(n, this._gridStep(n), Yc, Lc, Y1, L1, Y2, L2, kU, kD, G, G2);
      const H = this.hist;
      const med = median(G, m, H), medMax = median(G2, m, H);
      for (let i = 0; i < m; i++) G[i] = Math.abs(G[i] - med);
      const sig = 1.4826 * median(G, m, H);
      const first = !(this.frames > 2 * s + 1);
      this._sig4 = this._sig4 ? 0.9 * this._sig4 + 0.1 * sig : sig;
      this._med4 = first ? med : 0.9 * this._med4 + 0.1 * med;
      this._medMax4 = first ? medMax : 0.9 * this._medMax4 + 0.1 * medMax;
      this.sigma = this._sig4 / 4;
      this.median = this._med4 / 4;
      // Seeds: new against both frames compared with. Growth: against either
      // of them (growEither). A ball's streak just after its bounce lies
      // partly where its streak was before the bounce, in one of those
      // frames: against both, that part is cut off, and the centre of what is
      // left lies off by up to half the missing length. A pixel the ball has
      // just left is new against neither, and noise passes the growth
      // threshold only next to a seed.
      const either = !!this.growEither;
      const base = either ? this._medMax4 : this._med4;
      const hi = this._med4 + Math.max(4 * this.tMin, this.k * this._sig4), lo = base + Math.max(2 * this.tMin, this.kLo * this._sig4);
      // the feature, seeds and growth mask
      const ns = featurePass(n, Yc, Lc, Y1, L1, Y2, L2, kU, kD, hi, lo, either, this.F, this.M, this.seeds, E, bw);
      this.lastChangeFrac = ns / n;
      const full = keepRaw && this.rawFrames >= 2 * s + 1 ? { cur: this.P[this.cur], g0: g, r1: this.P[j1], g1: this.Pg[j1], r2: this.P[j2], g2: this.Pg[j2] } : null;
      if (ns > this.maxChangeFrac * n) { this.lastSkipped = true; this.stats.skipped++; } else if (ns > 0) cands = this._components(ns, base, full);
      this.stats.candidates += cands.length;
    }
    this.cur = (this.cur + 1) % N;
    return cands;
  }

  _components(ns, base, full = null) {
    const { bw, bh, F, M, stack, list, seeds } = this;
    const B = this._bin();
    const inkMin = 4 * this.ink * Math.PI / 4 * (this.dMin / B) ** 2;
    const widMax = 2.5 * this.dMax / B + 2, spanMax = this.maxSpan / B;
    const out = [];
    for (let si = 0; si < ns; si++) {
      const i0 = seeds[si];
      if (M[i0] !== 2) continue; // already part of a blob
      let sp = 0, np = 0;
      stack[sp++] = i0;
      M[i0] = 0;
      const y0r = (i0 / bw) | 0, x0r = i0 - y0r * bw; // (moments about the seed)
      let sw = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, peak = -Infinity;
      let minx = bw, maxx = -1, miny = bh, maxy = -1;
      while (sp > 0) {
        const i = stack[--sp];
        list[np++] = i;
        const y = (i / bw) | 0, x = i - y * bw;
        const v = F[i], wt = v - base, dx = x - x0r, dy = y - y0r;
        sw += wt; sx += wt * dx; sy += wt * dy; sxx += wt * dx * dx; syy += wt * dy * dy; sxy += wt * dx * dy;
        if (v > peak) peak = v;
        if (x < minx) minx = x;
        if (x > maxx) maxx = x;
        if (y < miny) miny = y;
        if (y > maxy) maxy = y;
        const ya = y > 0 ? y - 1 : 0, yb = y < bh - 1 ? y + 1 : bh - 1;
        const xa = x > 0 ? x - 1 : 0, xb = x < bw - 1 ? x + 1 : bw - 1;
        for (let yy = ya; yy <= yb; yy++) {
          for (let xx = xa, k = yy * bw + xa; xx <= xb; xx++, k++) {
            if (M[k]) { M[k] = 0; stack[sp++] = k; }
          }
        }
      }
      if (np < this.minArea / (B * B) || sw <= 0) continue;
      // a ball's worth of colour change, however far it was smeared
      if (sw < inkMin) { this.stats.rejectedInk++; continue; }
      const mx = sx / sw, my = sy / sw;
      const cxx = sxx / sw - mx * mx + 1 / 12, cyy = syy / sw - my * my + 1 / 12, cxy = sxy / sw - mx * my;
      const tr = cxx + cyy, dd = Math.sqrt(Math.max(0, tr * tr / 4 - (cxx * cyy - cxy * cxy)));
      const l1 = tr / 2 + dd, l2 = Math.max(1 / 12, tr / 2 - dd);
      const th = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
      const len = Math.sqrt(12 * Math.max(0, l1 - l2)), wid = 4 * Math.sqrt(l2);
      const bwx = maxx - minx + 1, bhy = maxy - miny + 1;
      if (wid > widMax || Math.max(bwx, bhy) > spanMax) continue;
      const ax = Math.cos(th), ay = Math.sin(th);
      const cx = x0r + mx, cy = y0r + my;
      let bent = false;
      if (len > 2 * wid && np >= 9) bent = this._bent(list, np, cx, cy, ax, ay, len, wid, base);
      let x = (cx + 0.5) * B, y = (cy + 0.5) * B;
      if (full) {
        const c = this._fullCentre(list, np, base, full);
        if (c) { x = c[0]; y = c[1]; }
      }
      out.push({
        x, y, area: Math.PI / 4 * (wid * B) ** 2, w: bwx * B, h: bhy * B, weight: sw,
        streak: { len: len * B, wid: wid * B, ax, ay, ends: null, bent, peak: peak / 4 },
      });
    }
    out.sort((a, b) => b.weight - a.weight);
    return out.length > this.maxCands ? out.slice(0, this.maxCands) : out;
  }

  // The centre of a blob (half resolution: its pixels list[0..np)) at full
  // resolution: the feature at each of its pixels' four pixels, from the
  // frames as they came (full: { cur, g0, r1, g1, r2, g2 }: the current
  // frame, the two compared with, and their gains), weighted as the blob's
  // moments are. Returns [x, y] (processed px, pixel centres) or null.
  _fullCentre(list, np, base, full) {
    const { w, h, bw, bands: NB } = this, either = !!this.growEither;
    const a = 0.5 * (this.kappaUp + this.kappaDown), b = 0.5 * (this.kappaUp - this.kappaDown);
    const { cur: P0, g0, r1: P1, g1, r2: P2, g2 } = full;
    // 4 / gain of each channel of the three frames at row yy (between band centres)
    const k = new Float64Array(9);
    let kRow = -1;
    const gains = (yy) => {
      const fb = (yy + 0.5) * NB / h - 0.5;
      let b0 = Math.floor(fb), t = fb - b0;
      if (b0 < 0) { b0 = 0; t = 0; }
      if (b0 >= NB - 1) { b0 = NB - 1; t = 0; }
      const b1 = Math.min(NB - 1, b0 + 1);
      let j = 0;
      for (const g of [g0, g1, g2]) for (let c = 0; c < 3; c++) k[j++] = 4 / ((1 - t) * g[3 * b0 + c] + t * g[3 * b1 + c]);
      kRow = yy;
    };
    let sw = 0, sx = 0, sy = 0;
    for (let q = 0; q < np; q++) {
      const bi = list[q], by = (bi / bw) | 0, bx = bi - by * bw;
      for (let dy = 0; dy < 2; dy++) {
        const yy = 2 * by + dy;
        if (yy >= h) continue;
        if (yy !== kRow) gains(yy);
        for (let dx = 0; dx < 2; dx++) {
          const xx = 2 * bx + dx;
          if (xx >= w) continue;
          const i = (yy * w + xx) * 4;
          let R = P0[i] * k[0], G = P0[i + 1] * k[1], B = P0[i + 2] * k[2];
          const yc = (R < G ? R : G) - B, lc = (R + G + B) / 3;
          R = P1[i] * k[3]; G = P1[i + 1] * k[4]; B = P1[i + 2] * k[5];
          const d1 = lc - (R + G + B) / 3, f1 = yc - ((R < G ? R : G) - B) - a * Math.abs(d1) - b * d1;
          R = P2[i] * k[6]; G = P2[i + 1] * k[7]; B = P2[i + 2] * k[8];
          const d2 = lc - (R + G + B) / 3, f2 = yc - ((R < G ? R : G) - B) - a * Math.abs(d2) - b * d2;
          const wt = (either ? (f1 < f2 ? f2 : f1) : (f1 < f2 ? f1 : f2)) - base;
          sw += wt; sx += wt * (xx + 0.5); sy += wt * (yy + 0.5);
        }
      }
    }
    return sw > 0 ? [sx / sw, sy / sw] : null;
  }

  // Does the blob bend (the ball bounced during the exposure)? Its middle
  // third, along the axis, lies off the line through its outer thirds by
  // half a width or more.
  _bent(list, np, cx, cy, ax, ay, len, wid, base) {
    const { bw, F } = this;
    const h = len / 6;
    const acc = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let k = 0; k < np; k++) {
      const i = list[k], y = (i / bw) | 0, x = i - y * bw, wt = F[i] - base;
      const t = (x - cx) * ax + (y - cy) * ay;
      const part = t < -h ? 0 : t > h ? 2 : 1;
      acc[part][0] += wt; acc[part][1] += wt * x; acc[part][2] += wt * y;
    }
    if (!(acc[0][0] > 0 && acc[1][0] > 0 && acc[2][0] > 0)) return false;
    const p = acc.map((a) => [a[1] / a[0], a[2] / a[0]]);
    const ux = p[2][0] - p[0][0], uy = p[2][1] - p[0][1], ul = Math.hypot(ux, uy);
    if (!(ul > 0)) return false;
    const off = Math.abs((p[1][0] - p[0][0]) * uy - (p[1][1] - p[0][1]) * ux) / ul;
    return off >= 0.5 * wid;
  }
}

// ---- When to look for streaks -------------------------------------------------

// NightAuto watches the balls the tracker follows and measures how far each
// is stretched along its own motion: the exposure that stretch implies,
//   E_s = stretch / image speed.
// On the day path the stretch comes from the day detector's blob moments
// (Detector configured with moments: true; only the streak's core passes its
// threshold there, so E_s reads low, about 0.7 of the shutter: dayGain
// makes it a shutter); on the night path from the streak length (nightGain).
// A ball counts with the median of at least minSamples samples taken while
// it moved at vMin processed px per second or faster, times the gain: the
// shutter the ball shows. Rules (setting 'auto'):
//   - a fresh camera reading slower than DAY_MAX_EXPOSURE turns night on;
//     one of fastCamera or faster raises the bar for the frames, until the
//     frames contradict it (contradicts; pipeline.js then sets it aside)
//   - inRow balls in a row showing onExposure or slower turn night on
//     (raisedInRow after a fast camera reading), and so do darkInRow balls
//     in a row showing darkExposure or slower (not after a fast reading)
//   - on the night path, inRow balls in a row showing offExposure or
//     faster turn it off
//   - at least `dwell` seconds between switches made from the frames
// The pipeline makes a switch only between balls (pipeline.js).
//
// onExposure lies a little above DAY_MAX_EXPOSURE, where the day path
// starts to lose serves (in the sim, the ball drawn as a continuous streak,
// 20 serves: 1/250 s all judged, 1/220 s 17-18, 1/200 s 15-17, 1/180 s 11-13;
// strokes, which fly slower, all 20 down to 1/180 s). The stretch varies
// from ball to ball and with the camera's spot (a camera low at the side
// reads 10 % longer): at 1/250 s three balls in a row show up to 4.1 ms. So
// the bar sits at 1/217 s: serves at 1/200 s and slower are taken up within
// three to six balls, while between 1/240 and about 1/215 s the day path
// may stay and lose a few serves (test/night.js --margins and the matrix's
// 'auto' cases). darkExposure: under lights (1/133 s or slower) two balls
// in a row suffice (at 1/60 s the day path sees only some of the balls, in
// fragments, and most of those show 8-18 ms; daytime balls, two in a row,
// at most 3.9 ms).
export const NIGHT_AUTO = Object.freeze({
  minSamples: 5, vMin: 600, inRow: 3, onExposure: 0.0046, darkExposure: 0.0075, darkInRow: 2, offExposure: 0.0025,
  fastCamera: 1 / 500, raisedInRow: 5, dwell: 20,
  // read stretch -> shutter (measured in the sim: the day detector sees
  // about 0.7 of a streak, the night detector all of it)
  dayGain: 1.4, nightGain: 1.0,
  window: 5, // balls the estimate is the median of
  keep: 50, // balls kept (the last ones; a session runs to hundreds)
});

export class NightAuto {
  constructor(o = {}) {
    Object.assign(this, NIGHT_AUTO, o);
    this.reset();
  }

  // Forgets the balls seen (a new camera stream or video file).
  reset() {
    this.open = new Map(); // track -> { e: [E_s samples], night, t }
    this.balls = []; // { t, e, night, n } (per-ball medians, oldest first; the last `keep`)
    this.runOn = 0;
    this.runDark = 0;
    this.runOff = 0;
    this.raised = false;
    this.seen = 0; // balls[0 .. seen - 1] are taken into account by decide()
  }

  // One frame: t, the tracker's tracks, the frame's candidates (full px; on
  // the day path with mom: second moments in processed px^2; on the night
  // path with streak), k: full px per processed px, night: which path made
  // the candidates.
  observe(t, tracks, cands, k, night) {
    const live = new Set();
    for (const tr of tracks) {
      live.add(tr);
      const P = tr.pts, n = P.length;
      if (n < 3) continue;
      const b = P[n - 1];
      if (b.t !== t) continue;
      const a = P[n - 2], dt = b.t - a.t;
      if (!(dt > 0)) continue;
      const vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt, v = Math.hypot(vx, vy);
      if (v / k < this.vMin) continue;
      let c = null;
      for (const q of cands) if (q.x === b.x && q.y === b.y) { c = q; break; }
      if (!c) continue;
      let e = null;
      if (night) {
        if (c.streak) e = c.streak.len / v;
      } else if (c.mom) {
        const ux = vx / v, uy = vy / v, M = c.mom;
        const along = ux * ux * M.xx + 2 * ux * uy * M.xy + uy * uy * M.yy;
        const across = uy * uy * M.xx - 2 * ux * uy * M.xy + ux * ux * M.yy;
        e = Math.sqrt(12 * Math.max(0, along - across)) * k / v;
      }
      if (e === null || !Number.isFinite(e)) continue;
      let rec = this.open.get(tr);
      if (!rec || rec.night !== night) this.open.set(tr, rec = { e: [], night, t });
      rec.e.push(e);
      rec.t = t;
    }
    // a track that is gone: its ball is complete
    for (const [tr, rec] of this.open) {
      if (live.has(tr)) continue;
      this.open.delete(tr);
      this._ball(rec);
    }
  }

  _ball(rec) {
    if (rec.e.length < this.minSamples) return;
    const s = [...rec.e].sort((x, y) => x - y);
    this.balls.push({ t: rec.t, e: s[s.length >> 1], night: rec.night, n: s.length });
    // (seen counts from the oldest ball kept: it moves back with each one
    // dropped, else decide() would take no new ball into account once
    // `keep` balls had been measured since the camera started, and 'auto'
    // could no longer follow the light as the sun sets during play)
    if (this.balls.length > this.keep) {
      this.balls.shift();
      if (this.seen > 0) this.seen--;
    }
  }

  // The camera's reading (s, or null: none, or set aside): a fast one raises
  // the bar.
  camera(exposure) {
    this.raised = exposure !== null && exposure <= this.fastCamera;
  }

  // The shutter a ball shows (s): its stretch times the gain of its path.
  shown(b) {
    return b.e * (b.night ? this.nightGain : this.dayGain);
  }

  // Do the frames contradict a camera reading (s)? The camera tells its
  // shutter only when it starts, and the light can change during play: over
  // a full window of balls the frames show at least twice its shutter and
  // slower than DAY_MAX_EXPOSURE, or (on the night path, whose estimate is
  // close to the shutter) at most half of a reading slower than it. (The day
  // path's estimate cannot tell 1/500 s from 1/2000 s: the stretch is then
  // smaller than the ball.)
  contradicts(reading, night) {
    const e = this.estimate(night);
    if (!(reading > 0) || e.n < this.window) return false;
    return (e.exposure > 2 * reading && e.exposure > DAY_MAX_EXPOSURE) || (night && 2 * e.exposure < reading && reading > DAY_MAX_EXPOSURE);
  }

  // The frames' estimate of the exposure: the median of the last `window`
  // balls of the path in use, each scaled from stretch to shutter; until
  // that path has measured inRow balls, of the last balls of both (so that
  // an estimate made on the day path stays sure across a change of path).
  // { exposure, sure, n }.
  estimate(night) {
    let list = this.balls.filter((b) => b.night === night);
    if (list.length < this.inRow) list = this.balls;
    list = list.slice(-this.window);
    if (!list.length) return { exposure: null, sure: false, n: 0 };
    const s = list.map((b) => this.shown(b)).sort((x, y) => x - y);
    return { exposure: s[s.length >> 1], sure: list.length >= this.inRow, n: list.length };
  }

  // What the frames say, given the path in use: true (night), false (day)
  // or null (nothing to change). Balls are counted in a row from the last
  // switch on. (Judged on the runs as they stand, so that a bar lowered
  // between balls - a fast reading set aside - counts at once.)
  decide(night) {
    for (; this.seen < this.balls.length; this.seen++) {
      const b = this.balls[this.seen];
      if (b.night !== night) continue;
      const s = this.shown(b);
      if (!night) {
        this.runOn = s >= this.onExposure ? this.runOn + 1 : 0;
        this.runDark = s >= this.darkExposure ? this.runDark + 1 : 0;
      } else this.runOff = s <= this.offExposure ? this.runOff + 1 : 0;
    }
    if (night) return this.runOff >= this.inRow ? false : null;
    return this.runOn >= (this.raised ? this.raisedInRow : this.inRow) || (!this.raised && this.runDark >= this.darkInRow) ? true : null;
  }

  // After a switch: counting starts again.
  switched() {
    this.runOn = 0;
    this.runDark = 0;
    this.runOff = 0;
  }
}

// ---- Bounce-fit samples from streaks ------------------------------------------

// The samples refine.js fits a bounce to, from track points on the night
// path. A streak's centre is the ball's mean position over the exposure, at
// the frame time plus E/2 for every sample alike (so the frame times can be
// used as they are). Its error along the streak grows with the length (the
// ends of a faint streak fade into the noise), across it it stays small:
// each sample gets its own axis (ax, ay) and weights wa = sig0 / sigma_along,
// wc = sig0 / sigma_across, sigma_along = max(alongMin, alongK * len),
// sigma_across = across (px). The frame whose exposure holds the bounce,
// |t - tKink| < E / 2, is left out: its streak is bent, and its centre lies
// off both flights. Points without a streak are kept as they are.
// Returns the new list (the points themselves are not changed).
// (across: measured in the sim, the centres lie 0.05-0.08 px off the true
// ones across the streak (median), 0.13-0.36 px rms, against 0.1-0.27 px and
// 0.2-1.0 px along it; with 0.15 instead of 0.3 the fit follows the across
// direction more closely: stroke FENCE30 1/60 s, 30 serves, 90 % of the
// landing errors 4.7 -> 2.4 cm. A rolling shutter shifts a streak along the
// ball's motion, not across it.)
export const STREAK_SIGMA = Object.freeze({ sig0: 0.5, alongMin: 0.3, alongK: 0.025, across: 0.15 });

//
// pts are the samples of one side of the bounce. A streak whose shape is
// not the ball's is left out too: narrower than widMin times the side's
// median width, or longer than lenMax times its median length plus a width
// (with three streaks or more on the side). Such a blob is the ball joined
// to something else, most often its own shadow in the frame just after the
// bounce, and its centre can lie several pixels off: one such sample (8 px
// off) turned a serve 34 cm inside into a call 47 cm away, out.
export const STREAK_SHAPE = Object.freeze({ widMin: 0.6, lenMax: 1.6 });

export function streakSamples(pts, E, tKink, sig = STREAK_SIGMA, shape = STREAK_SHAPE) {
  const kept = pts.filter((p) => !p.s || Math.abs(p.t - tKink) >= E / 2);
  const S = kept.filter((p) => p.s);
  let medLen = 0, medWid = 0;
  if (S.length >= 3) {
    const ls = S.map((p) => p.s.len).sort((a, b) => a - b), ws = S.map((p) => p.s.wid).sort((a, b) => a - b);
    medLen = ls[ls.length >> 1];
    medWid = ws[ws.length >> 1];
  }
  const out = [];
  for (const p of kept) {
    if (!p.s) { out.push(p); continue; }
    if (medWid > 0 && (p.s.wid < shape.widMin * medWid || p.s.len > shape.lenMax * medLen + medWid)) continue;
    const along = Math.max(sig.alongMin, sig.alongK * p.s.len);
    out.push({ t: p.t, x: p.x, y: p.y, ax: p.s.ax, ay: p.s.ay, wa: sig.sig0 / along, wc: sig.sig0 / sig.across });
  }
  return out;
}

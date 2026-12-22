// The toss-ball detector ([토스] mode, phase C).
//
// src/detector.js finds a ball by comparing each pixel with the frames one
// and two strides back. A tossed ball near its apex moves less than its own
// size per frame for about 0.4 s either side of it, so there it shows only a
// crescent or nothing at all (47 % of apex frames found at 60 fps, tracking
// §3). Here a pixel is compared with a BACKGROUND instead: the per-pixel
// median of the yellowness of 5 samples taken 0.2 s apart by frame time (one
// second). A ball in flight is in at most one or two of those samples at any
// pixel, so the median never holds it, also where it hangs at the apex; balls
// lying on the court, a ball held still, lamps and lines are in it, and so are
// never found.
//   yellowness Y = max(0, min(R, G) - B)
//   a ball pixel: Y > thrY, Y - background > thrD and Y >= ratio max(R, G)
//   (the last is a chroma test that does not depend on the brightness: the
//   ball 0.62 in sun or shade, skin 0.16, hair 0.14, clay 0.19, a sodium lamp
//   0.39; a yellow-green shirt passes it, 0.55, see `big`)
// Pixels join 8-connected blobs; a blob of minArea..maxArea px whose span is
// at most maxSpan is kept when it is round (minor / major axis >= round) or a
// streak at most maxStreak diameters long (a night shutter's smear). Its
// centre weights each pixel of its box plus 2 px by its coverage, (Y - bg) /
// (Ypeak - bg), so a partly covered rim counts as much as it is covered (the
// plain centroid is pulled toward the brighter side).
//
// The median is a sorting network spread over the frames between two
// samples (12 at 60 fps, 6 at 30 fps or stride 2), a slice of rows per frame,
// so that no frame costs much more than another.
//
// Blobs too big for a ball (a ball-coloured shirt moving, a yellow sign
// uncovered) are listed in `big`, so the tracker can refuse a free flight
// that starts on one (tracking §4.10).
//
// Candidates are in processing-frame px with pixel centres at +0.5:
// { x, y, r, area, cover, streak, len, wid, peak }.

export const TOSS_DET = Object.freeze({
  thrD: 20, thrY: 20, ratio: 0.33,
  bgEvery: 0.2, bgN: 5,
  // blob limits at a 640 px long side, scaled with the processed size
  minArea: 3, maxArea: 900, maxSpan: 60,
  round: 0.45, maxStreak: 8, maxChangeFrac: 0.03, maxCands: 12, maxBig: 8,
});

// Median of five without branches: of four values the two middle ones are
// max(min(a, b), min(c, d)) and min(max(a, b), max(c, d)); the median of the
// five is the median of those two and the fifth.
function med5(a, b, c, d, e) {
  const lo1 = a < b ? a : b, hi1 = a < b ? b : a;
  const lo2 = c < d ? c : d, hi2 = c < d ? d : c;
  const f = lo1 > lo2 ? lo1 : lo2, g = hi1 < hi2 ? hi1 : hi2;
  const mn = f < g ? f : g, mx = f < g ? g : f;
  const m2 = mx < e ? mx : e;
  return mn > m2 ? mn : m2;
}

export class TossDetector {
  constructor(o = {}) {
    this.cfg = { ...TOSS_DET };
    this.configure(o);
    this.w = 0; this.h = 0;
    this.Y = null;
    this.reset();
  }

  configure(o = {}) {
    Object.assign(this.cfg, o);
  }

  // Forgets the background (a new picture, a seek): the next frame starts it again.
  reset() {
    this.samples = 0;
    this.lastSample = -Infinity;
    this.pass = null; // the median pass in progress: { row, perFrame }
    this.lastT = undefined;
    this.dts = [];
    this.period = 1 / 30;
    this.big = [];
    this.lastChangeFrac = 0;
    this.lastSkipped = false;
  }

  _alloc(w, h) {
    const n = w * h, c = this.cfg;
    this.w = w; this.h = h;
    this.Y = new Uint8Array(n);
    this.ring = Array.from({ length: c.bgN }, () => new Uint8Array(n));
    this.bg = new Uint8Array(n);
    this.M = new Uint8Array(n);
    this.stack = new Int32Array(n);
    this.list = new Int32Array(n);
    const k = Math.max(w, h) / 640;
    this.minArea = Math.max(2, Math.round(c.minArea * k * k));
    this.maxArea = Math.round(c.maxArea * k * k);
    this.maxSpan = Math.round(c.maxSpan * k);
    this.reset();
  }

  // Median rows [y0, y1) of the samples so far (1: itself; 2: the smaller;
  // 3: the median; 4: the mean of the middle two; 5: the median).
  _bgRows(y0, y1) {
    const { ring, bg, w } = this, k = Math.min(this.samples, this.cfg.bgN);
    const a0 = y0 * w, a1 = y1 * w;
    if (k <= 0) return;
    if (k === 1) { bg.set(ring[0].subarray(a0, a1), a0); return; }
    if (k === 2) { const A = ring[0], B = ring[1]; for (let i = a0; i < a1; i++) bg[i] = A[i] < B[i] ? A[i] : B[i]; return; }
    if (k === 3) {
      const A = ring[0], B = ring[1], C = ring[2];
      for (let i = a0; i < a1; i++) {
        const a = A[i], b = B[i], c = C[i];
        const lo = a < b ? a : b, hi = a < b ? b : a;
        bg[i] = c < lo ? lo : c > hi ? hi : c;
      }
      return;
    }
    if (k === 4) {
      const A = ring[0], B = ring[1], C = ring[2], D = ring[3];
      for (let i = a0; i < a1; i++) {
        const a = A[i], b = B[i], c = C[i], d = D[i];
        const lo1 = a < b ? a : b, hi1 = a < b ? b : a, lo2 = c < d ? c : d, hi2 = c < d ? d : c;
        const f = lo1 > lo2 ? lo1 : lo2, g = hi1 < hi2 ? hi1 : hi2;
        bg[i] = (f + g) >> 1;
      }
      return;
    }
    const A = ring[0], B = ring[1], C = ring[2], D = ring[3], E = ring[4];
    for (let i = a0; i < a1; i++) bg[i] = med5(A[i], B[i], C[i], D[i], E[i]);
  }

  _period(t) {
    if (this.lastT !== undefined) {
      const d = t - this.lastT;
      if (d > 0 && d < 0.5) {
        this.dts.push(d);
        if (this.dts.length > 15) this.dts.shift();
        const s = [...this.dts].sort((a, b) => a - b);
        this.period = s[s.length >> 1];
      }
    }
    this.lastT = t;
  }

  // Candidates of one frame (processing size w x h, frame time t).
  process(rgba, w, h, t) {
    if (w !== this.w || h !== this.h || !this.Y) this._alloc(w, h);
    const c = this.cfg;
    this._period(t);
    const n = w * h, Y = this.Y, M = this.M, bg = this.bg;
    const have = this.samples > 0;
    const thrD = c.thrD, thrY = c.thrY, ratio = c.ratio;
    let changed = 0;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const r = rgba[j], g = rgba[j + 1], b = rgba[j + 2];
      const lo = r < g ? r : g, hi = r < g ? g : r;
      const y = lo > b ? lo - b : 0;
      Y[i] = y;
      if (have && y > thrY && y - bg[i] > thrD && y >= ratio * hi) { M[i] = 1; changed++; } else M[i] = 0;
    }
    this.lastChangeFrac = changed / n;
    // a frame that changed everywhere (the picture moved, the exposure jumped) is not searched
    this.lastSkipped = changed > c.maxChangeFrac * n;
    this.big = [];
    let cands = [];
    if (have && changed && !this.lastSkipped) cands = this._components();
    else if (changed) M.fill(0);
    // a new background sample (after the search: a frame is not compared with itself)
    if (t - this.lastSample >= c.bgEvery - 1e-6 || t < this.lastSample) {
      this.ring[this.samples % c.bgN].set(Y);
      this.samples++;
      this.lastSample = t;
      if (this.samples === 1) bg.set(Y);
      else {
        const per = Math.max(1, Math.min(12, Math.round(c.bgEvery / Math.max(1e-3, this.period))));
        this.pass = { row: 0, perFrame: Math.ceil(h / per) };
      }
    }
    // this frame's slice of the median
    if (this.pass) {
      const y0 = this.pass.row, y1 = Math.min(h, y0 + this.pass.perFrame);
      this._bgRows(y0, y1);
      this.pass.row = y1;
      if (y1 >= h) this.pass = null;
    }
    return cands;
  }

  _components() {
    const { w, h, M, stack, list, Y, bg } = this, c = this.cfg;
    const n = w * h, out = [];
    for (let i0 = 0; i0 < n; i0++) {
      if (!M[i0]) continue;
      let sp = 0, np = 0;
      stack[sp++] = i0; M[i0] = 0;
      let minx = w, maxx = -1, miny = h, maxy = -1, sw = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      while (sp > 0) {
        const i = stack[--sp];
        list[np++] = i;
        const y = (i / w) | 0, x = i - y * w;
        const d = Y[i] - bg[i];
        sw += d; sx += d * x; sy += d * y; sxx += d * x * x; syy += d * y * y; sxy += d * x * y;
        if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
        const ya = y > 0 ? y - 1 : 0, yb = y < h - 1 ? y + 1 : h - 1, xa = x > 0 ? x - 1 : 0, xb = x < w - 1 ? x + 1 : w - 1;
        for (let yy = ya; yy <= yb; yy++) for (let xx = xa, k = yy * w + xa; xx <= xb; xx++, k++) if (M[k]) { M[k] = 0; stack[sp++] = k; }
      }
      const bw = maxx - minx + 1, bh = maxy - miny + 1;
      if (np > this.maxArea || Math.max(bw, bh) > this.maxSpan) {
        // too big for a ball: remembered for the tracker
        if (this.big.length < c.maxBig) this.big.push({ x: sx / sw + 0.5, y: sy / sw + 0.5, x0: minx, y0: miny, x1: maxx + 1, y1: maxy + 1, area: np });
        continue;
      }
      if (np < this.minArea) continue;
      const mx = sx / sw, my = sy / sw;
      const cxx = sxx / sw - mx * mx + 1 / 12, cyy = syy / sw - my * my + 1 / 12, cxy = sxy / sw - mx * my;
      const tr = cxx + cyy, dd = Math.sqrt(Math.max(0, tr * tr / 4 - (cxx * cyy - cxy * cxy)));
      const l1 = tr / 2 + dd, l2 = Math.max(1 / 12, tr / 2 - dd);
      const elong = Math.sqrt(l2 / l1); // 1 round, toward 0 a line
      const len = Math.sqrt(12 * Math.max(0, l1 - l2)), wid = 4 * Math.sqrt(l2);
      const streak = elong < c.round;
      if (streak && (len > c.maxStreak * wid || wid < 1.5)) continue;
      // the ball's own yellowness: the mean of the top quarter of the blob
      const ys = new Array(np);
      for (let q = 0; q < np; q++) ys[q] = Y[list[q]];
      ys.sort((a, b) => b - a);
      let top = 0;
      const nt = Math.max(1, np >> 2);
      for (let q = 0; q < nt; q++) top += ys[q];
      top /= nt;
      // coverage-weighted centre over the box plus 2 px
      const x0 = Math.max(0, minx - 2), x1 = Math.min(w - 1, maxx + 2), y0 = Math.max(0, miny - 2), y1 = Math.min(h - 1, maxy + 2);
      let cw = 0, cx = 0, cy = 0;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0, i = y * w + x0; x <= x1; x++, i++) {
          const span = top - bg[i];
          if (span < 15) continue;
          const cv = (Y[i] - bg[i]) / span;
          if (cv < 0.12) continue;
          const wt = cv > 1 ? 1 : cv;
          cw += wt; cx += wt * x; cy += wt * y;
        }
      }
      const ctr = cw >= 1 ? { x: cx / cw + 0.5, y: cy / cw + 0.5 } : { x: mx + 0.5, y: my + 0.5 };
      out.push({ x: ctr.x, y: ctr.y, r: streak ? wid / 2 : Math.sqrt(Math.max(cw, 1) / Math.PI), area: np, cover: cw, w: bw, h: bh, weight: sw, elong, peak: top, streak, len, wid });
    }
    out.sort((a, b) => b.weight - a.weight);
    return out.length > c.maxCands ? out.slice(0, c.maxCands) : out;
  }
}

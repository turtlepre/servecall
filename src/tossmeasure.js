// Calibration and measurement for toss mode ([토스], phase C).
//
// Everything here works in the SET-UP POSE: the picture as the camera saw it
// when setup() was called (the pipeline de-rotates later frames into it by
// the tilt the motion sensor has reported since, see PoseTracker). Picture
// points are full-frame px. A point is measured in the RECTIFIED picture of
// the beliefs (pitch, roll: tossfit.js `rectifier`), where the camera is
// level and roll-free:
//   - a flight's own gravity gives its scale s (px/m) at each moment, so its
//     height above the ground is Z = Hc - (y_r - cy) / s with Hc the camera
//     height (geometry §4.2: never the foot's row, which is at another depth);
//   - the ball in the level camera frame is P = ((x_r - cx)/s, (y_r - cy)/s,
//     f/s); the baseline's two picture points are on the ground, so
//     k = Hc / (q_y - cy) puts them at ((q_x - cx) k, Hc, f k), and front/back
//     is P's signed distance from that ground line, + into the court;
//   - Hc comes from a dropped ball's bounce: the incoming and outgoing curves
//     meet at the vertex, Hc = (y_v - cy) / s_in + zVertex, with the ball's
//     dip while it is squashed on the court (bounce.js `bounceParams`, about
//     1.5 cm; without it every height is 1.5 cm high).
// The roll belief is refined from every flight's gravity direction, the
// pitch comes from the sensor or from two drops at different distances.

import { rectifier, fitFlight, apexOf, stateAt, sdOf, trimFor, findRelease, releaseTime, bounceVertex, fitQuad, DRAG_K, G } from './tossfit.js';
import { bounceParams } from './bounce.js';

export const TOSS_MEASURE = Object.freeze({
  epsSd: 0.05, // /s: the prior on the depth drift
  minFree60: 12, minFree30: 8, minSpan: 0.35, // free points (at 60 / 30 fps) and their span (s)
  maxRms: 1.2, // px at a 1280 px long side: a worse fit is not a free flight
  maxRun: 0.4, // longest run of same-sign residuals, as a share of the points
  runFloor: 0.02, // px rms at 1280: below it a fit is exact and its residuals' signs mean nothing
  outCut: 0.4, // m: an apex this far above the picture is not measured
  scaleLo: 0.6, scaleHi: 1.6, // the toss's scale against the scale at the tap's depth
  maxRho: 3, // deg: a flight's gravity this far from the picture's vertical (after the roll refinement)
  maxEps: 0.15, // /s
  maxSdZ: 0.05, maxSdY: 0.08, // m: less precise than this is not measured
  far: 1.5, // m: an apex farther than this from the baseline is not at the serving spot
  floorZ: 0.015, floorY: 0.01, baseSd: 0.008, // m: systematic floors (pitch, lens; the line)
  hcOut: 0.05, hcAgree: 0.03, // m: a camera-height value off by more than hcOut needs a second within hcAgree
  minRebound: 0.45, // a drop's rebound against its fall (vertical speeds): 0.65-0.85 off a court, up to 0.32 in a low hand
  vouch: 0.2, // a toss measured with its scale this near (as a share) to the tapped spot's by Hc says that Hc is about right
  rollJump: 0.5, rollAgree: 0.3, // deg: two flights in a row off by more than rollJump that agree: a bump
  disagree: 1.5, // deg: sensor against flights / drops
  pitchDepth: 1.0, // m: two drops at least this far apart in depth solve the pitch
  enteredSd: 0.03, priorSd: 0.01,
});

const DEG = Math.PI / 180;
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

// ---- the reported tilt (E5 "set-up pose") ---------------------------------------------

// Per axis (pitch, roll) the tilt the sensor has reported since the pose
// reference, without its noise and slow drift: Δ. A reading within T of the
// level moves the level (a running mean, at least 1/100 of the way: drift);
// one farther starts a TILT, followed reading by reading until two readings
// in a row agree within A; their mean then becomes the level if it is more
// than T from the old one (a real tilt), else the tilt was noise and Δ goes
// back. T = max(0.2, 4 s), A = max(0.05, 1.5 s) with s the readings' own
// noise (the median step over the last 30, 0.1 until there are 10).
export class PoseTracker {
  constructor() { this.reset(null); }

  reset(reading) {
    this.ref = reading ? [reading.pitch, reading.roll] : null;
    this.level = this.ref ? this.ref.slice() : null;
    this.prev = this.ref ? this.ref.slice() : null;
    this.delta = [0, 0];
    this.tilt = [null, null];
    this.steps = [[], []];
    this.s = [0.1, 0.1];
    this.n = 0;
    // every reading of this set-up: { t (frame time it arrived after), v, tilting, s }
    this.log = reading ? [{ t: -Infinity, v: this.ref.slice(), tilting: false, s: 0.1, setup: true }] : [];
  }

  get tilting() { return !!(this.tilt[0] || this.tilt[1]); }

  // A reading { pitch, roll } that arrived after the frame at time t.
  // Returns 'ref' when it became the pose reference.
  add(reading, t) {
    const v = [reading.pitch, reading.roll];
    if (!this.ref) {
      this.ref = v.slice(); this.level = v.slice(); this.prev = v.slice();
      this.log.push({ t, v, tilting: false, s: 0.1, ref: true });
      return 'ref';
    }
    this.n++;
    for (let a = 0; a < 2; a++) {
      const s = this.s[a];
      const T = Math.max(0.2, 4 * s), A = Math.max(0.05, 1.5 * s);
      const x = v[a], tl = this.tilt[a];
      if (!tl) {
        if (Math.abs(x - this.level[a]) <= T) this._toward(a, x);
        else {
          this.tilt[a] = { level: this.level[a], before: this.delta[a], last: x };
          this.delta[a] = x - this.level[a] + this.delta[a];
        }
      } else if (Math.abs(x - tl.last) <= A) {
        const m = (x + tl.last) / 2;
        if (Math.abs(m - tl.level) > T) { this.level[a] = m; this.delta[a] = m - tl.level + tl.before; }
        else { this.delta[a] = tl.before; this._toward(a, m); }
        this.tilt[a] = null;
      } else {
        this.delta[a] = x - tl.level + tl.before;
        tl.last = x;
      }
      const st = this.steps[a];
      st.push(Math.abs(x - this.prev[a]));
      if (st.length > 30) st.shift();
      this.s[a] = st.length >= 10 ? median(st) : 0.1;
    }
    this.prev = v;
    this.log.push({ t, v, tilting: this.tilting, s: Math.max(this.s[0], this.s[1]) });
    return null;
  }

  _toward(a, x) {
    const k = Math.max(1 / (this.n + 1), 0.01);
    this.level[a] += k * (x - this.level[a]);
  }

  // The last reading that arrived before the frame at time t (null: none).
  before(t) {
    let out = null;
    for (const e of this.log) if (e.t < t) out = e;
    return out;
  }
}

// ---- the calibration of one set-up ------------------------------------------------

export class TossCalib {
  // { W, H, f, line: [[x, y], [x, y]] (set-up pose), tap: [x, y], from, courtSide,
  //   sensor: { pitch, roll } | null, lensHeight, prior }
  constructor(o) {
    this.W = o.W; this.H = o.H; this.f = o.f;
    this.cx = o.W / 2; this.cy = o.H / 2;
    this.L = Math.max(o.W, o.H);
    this.px = this.L / 1280;
    this.courtSide = o.courtSide;
    this.line = o.line; this.tap = o.tap; this.from = o.from;
    this.sensor = o.sensor ? { pitch: o.sensor.pitch, roll: o.sensor.roll } : null;
    this.pitch = this.sensor ? this.sensor.pitch : 0;
    this.pitchFrom = this.sensor ? 'sensor' : 'assumed';
    this.roll = this.sensor ? this.sensor.roll : 0;
    this.rollFrom = this.sensor ? 'sensor' : 'assumed';
    this.flights = []; // accepted per-flight roll values { r, sd }
    this.pendingRoll = null; // one flight off by more than rollJump, until the next
    this.drops = []; // calibrating drops kept for the pitch solve: { pts, out, tLo, tHi, depth }
    this.dropPitch = null; // the pitch two drops gave
    this.values = []; // measured camera heights this Hc rests on: { Hc, sd, from }
    this.pendingHc = null;
    this.Hc = null; this.sdHc = null; this.hcFrom = null;
    if (o.lensHeight) { this.Hc = o.lensHeight; this.sdHc = TOSS_MEASURE.enteredSd; this.hcFrom = 'entered'; }
    else if (o.prior && o.prior.Hc) { this.Hc = o.prior.Hc; this.sdHc = o.prior.sdHc ?? TOSS_MEASURE.priorSd; this.hcFrom = 'prior'; }
    this.armed = true; // the next good drop replaces Hc outright
    this.vouched = false; // a toss since then was measured at the tapped spot's scale
    this.disagreed = { roll: false, pitch: false };
    this._ground = null;
  }

  get n() { return this.values.length; }
  get ready() { return this.Hc !== null; }

  // The first-drop rule again: the next good drop replaces Hc outright.
  rearm() { this.armed = true; this.vouched = false; }
  // May the Hc in use be far off? It was typed (a slip of a digit, the wrong
  // thing measured), or kept from the last set-up, or measured before a bump,
  // and no toss has vouched for it yet.
  get hcDoubt() { return this.Hc !== null && this.armed && !this.vouched; }

  rect(pitch = this.pitch, roll = this.roll) {
    return rectifier({ f: this.f, cx: this.cx, cy: this.cy, pitch, roll });
  }

  // The baseline's two ground points in the level camera frame (m), or null.
  // (Hc here and below: the camera height to go by, the one in use unless given.)
  ground(Hc = this.Hc) {
    if (Hc === null) return null;
    const key = `${Hc}|${this.pitch}|${this.roll}|${this.line[0]}|${this.line[1]}`;
    if (this._ground && this._ground.key === key) return this._ground.g;
    const rc = this.rect();
    const g = this.line.map((p) => {
      const [x, y] = rc.to(p[0], p[1]);
      if (!(y - this.cy > 0.5)) return null;
      const k = Hc / (y - this.cy);
      return [(x - this.cx) * k, Hc, this.f * k];
    });
    this._ground = { key, g: g[0] && g[1] ? g : null };
    return this._ground.g;
  }

  // Front/back (m, + into the court) of a point P = [lateral, down, depth] in the level frame.
  frontBack(P, Hc = this.Hc) {
    const g = this.ground(Hc);
    if (!g) return null;
    const [A, B] = g;
    const dx = B[0] - A[0], dz = B[2] - A[2], L = Math.hypot(dx, dz);
    if (!(L > 1e-6)) return null;
    let nx = dz / L, nz = -dx / L;
    if (nx < 0) { nx = -nx; nz = -nz; } // toward the picture's right
    return this.courtSide * ((P[0] - A[0]) * nx + (P[2] - A[2]) * nz);
  }

  // The scale (px/m) at the tap's ground depth: the reference of the scale gate.
  refScale(Hc = this.Hc) {
    if (Hc === null) return null;
    const [, y] = this.rect().to(this.tap[0], this.tap[1]);
    return y - this.cy > 0.5 ? (y - this.cy) / Hc : null;
  }

  // Overlay marks in the set-up pose (E6 calib.marks), full-frame px points:
  // { base, ground, ticks: [{ h, p }], top36: p } (the pipeline maps them
  // into the current picture and keeps the y of ticks and top36).
  marks() {
    const rc = this.rect();
    const out = { base: this.line.map((p) => p.slice()), ground: null, ticks: [], top36: null };
    const s = this.refScale();
    if (s === null) return out;
    const [xt, yt] = rc.to(this.tap[0], this.tap[1]);
    out.ground = [rc.from(xt - s, yt), rc.from(xt + s, yt)];
    out.ticks = [1, 2, 3].map((h) => ({ h, p: rc.from(xt, yt - h * s) }));
    // 3.6 m up at the nearest toss depth, 0.6 m nearer the phone than the tap
    const d = this.f / s - 0.6;
    if (d > 0.3) {
      const sn = this.f / d;
      out.top36 = rc.from(this.cx + (xt - this.cx) * sn / s, this.cy + sn * (this.Hc - 3.6));
    }
    return out;
  }

  // ---- roll from flights --------------------------------------------------------

  // A flight's estimate of the set-up's roll (deg) with its sd. Returns
  // { accepted, jump } (jump: two flights in a row agreed on a roll more than
  // rollJump from the belief: the camera was bumped; the belief restarts from them).
  addRoll(r, sd) {
    const c = TOSS_MEASURE;
    sd = Math.max(sd || 0.05, 0.01);
    let jump = false, accepted = false;
    // A flight counts as off the belief only when the difference is also
    // more than the two uncertainties allow: a belief that rests on one poor
    // 30 fps flight (sd 0.3 deg) must not turn a good drop (sd 0.04) away.
    const lim = Math.max(c.rollJump, 3 * Math.hypot(sd, this.rollSd()));
    if (!this.flights.length || Math.abs(r - this.roll) <= lim) {
      this.flights.push({ r, sd }); accepted = true; this.pendingRoll = null;
    } else if (this.pendingRoll && Math.abs(r - this.pendingRoll.r) <= c.rollAgree) {
      this.flights = [this.pendingRoll, { r, sd }];
      this.pendingRoll = null; accepted = true; jump = true;
    } else {
      this.pendingRoll = { r, sd };
    }
    if (accepted) this._rollBelief();
    return { accepted, jump };
  }

  // The roll belief's sd (deg): the flights' weights plus the reading's 1 deg.
  rollSd() {
    let sw = 0;
    for (const fl of this.flights) sw += 1 / (fl.sd * fl.sd);
    if (this.sensor && !this.disagreed.roll) sw += 1;
    return sw > 0 ? 1 / Math.sqrt(sw) : Infinity;
  }

  // The roll from the flights (weighted), with the set-up's reading as a weak start.
  flightRoll() {
    let sw = 0, sr = 0;
    for (const fl of this.flights) { const w = 1 / (fl.sd * fl.sd); sw += w; sr += w * fl.r; }
    return sw > 0 ? sr / sw : null;
  }

  _rollBelief() {
    let sw = 0, sr = 0;
    for (const fl of this.flights) { const w = 1 / (fl.sd * fl.sd); sw += w; sr += w * fl.r; }
    if (this.sensor && !this.disagreed.roll) { sw += 1; sr += this.sensor.roll; } // 1 deg sd
    if (sw > 0) this.roll = sr / sw;
    if (!this.sensor && this.flights.length) this.rollFrom = 'flights';
    this._ground = null;
  }

  // ---- camera height ------------------------------------------------------------

  // A measured camera height from a drop (or dribble). Returns what changed:
  // { used, replaced, prev } (prev: { Hc, from } before, or null).
  addHeight(Hc, sd, from = 'drop') {
    const c = TOSS_MEASURE;
    const prev = this.Hc === null ? null : { Hc: this.Hc, from: this.hcFrom };
    if (this.armed || this.Hc === null || this.hcFrom === 'entered' || this.hcFrom === 'prior' || !this.values.length) {
      this.values = [{ Hc, sd, from }];
      this.pendingHc = null;
      this.armed = false;
      this._height(from);
      return { used: true, replaced: true, prev };
    }
    if (Math.abs(Hc - this.Hc) <= c.hcOut) {
      this.values.push({ Hc, sd, from });
      this.pendingHc = null;
      this._height(from);
      return { used: true, replaced: false, prev };
    }
    if (this.pendingHc && Math.abs(Hc - this.pendingHc.Hc) <= c.hcAgree) {
      // the camera moved: the two agreeing values replace the old ones
      this.values = [this.pendingHc, { Hc, sd, from }];
      this.pendingHc = null;
      this._height(from);
      return { used: true, replaced: true, prev };
    }
    this.pendingHc = { Hc, sd, from };
    return { used: false, replaced: false, prev };
  }

  _height(from) {
    let sw = 0, sh = 0;
    for (const v of this.values) { const w = 1 / (v.sd * v.sd); sw += w; sh += w * v.Hc; }
    this.Hc = sh / sw;
    this.sdHc = Math.sqrt(1 / sw);
    this.hcFrom = from;
    this._ground = null;
  }

  // ---- pitch from two drops ------------------------------------------------------

  // The calibrating drops kept for the pitch: the two farthest apart in depth,
  // at least pitchDepth apart. Returns the solved pitch or null.
  solvePitch(sigma) {
    const c = TOSS_MEASURE;
    if (this.drops.length < 2) return null;
    let a = null, b = null, best = 0;
    for (let i = 0; i < this.drops.length; i++) for (let j = i + 1; j < this.drops.length; j++) {
      const d = Math.abs(this.drops[i].depth - this.drops[j].depth);
      if (d > best) { best = d; a = this.drops[i]; b = this.drops[j]; }
    }
    if (!(best >= c.pitchDepth)) return null;
    const F = (p) => {
      const ha = dropHeight(this, a, sigma, p), hb = dropHeight(this, b, sigma, p);
      return ha && hb ? ha.Hc - hb.Hc : null;
    };
    let pA = this.pitch, pB = this.pitch + 1, fA = F(pA), fB = F(pB);
    if (fA === null || fB === null) return null;
    for (let k = 0; k < 8 && Math.abs(fB) > 1e-5; k++) {
      if (fB === fA) break;
      const pC = pB - fB * (pB - pA) / (fB - fA);
      pA = pB; fA = fB; pB = Math.max(-45, Math.min(45, pC)); fB = F(pB);
      if (fB === null) return null;
    }
    return Math.abs(fB) < 0.003 ? pB : null;
  }
}

// ---- one flight --------------------------------------------------------------------

// Flight-model options for a window of points.
function flightOpts(cal, sigma, span) {
  const useEps = span > 0.45; // drag alone on short windows (geometry §5.1)
  return { K: DRAG_K, cx: cal.cx, cy: cal.cy, useEps, epsPrior: useEps ? { sd: TOSS_MEASURE.epsSd, sigmaPx: sigma } : null };
}

// Drops the points off by more than 3 rms and refits, twice (the robust final fit).
function robustFit(win, opts) {
  let fit = fitFlight(win, opts);
  for (let k = 0; fit && k < 2; k++) {
    const res = fit.residuals();
    const keep = win.filter((p, i) => Math.hypot(res[i][0], res[i][1]) <= 3 * Math.max(fit.rms, 0.05));
    if (keep.length === win.length || keep.length < 6) break;
    win = keep;
    fit = fitFlight(win, { ...opts, start: fit.th });
  }
  return fit;
}

// The longest run of same-sign residuals along the picture's vertical, as a share of n.
function longestRun(fit) {
  const r = fit.residuals();
  let best = 0, run = 0, sign = 0;
  for (const [, ry] of r) {
    const s = Math.sign(ry);
    if (s !== 0 && s === sign) run++; else { run = 1; sign = s; }
    if (run > best) best = run;
  }
  return best / r.length;
}

// The roll of the set-up a flight shows: its gravity direction rho in the
// rectified picture of the belief is the belief's roll error (geometry
// §4.3; sensor convention: true roll = belief - rho).
export function flightRoll(cal, pts, sigma) {
  const rc = cal.rect();
  const rp = pts.map((p) => { const [x, y] = rc.to(p.x, p.y); return { t: p.t, x, y }; });
  if (rp.length < 8) return null;
  const span = rp[rp.length - 1].t - rp[0].t;
  const fit = fitFlight(rp, { ...flightOpts(cal, sigma, span), maxIter: 30 });
  if (!fit || !(fit.rms <= 3 * TOSS_MEASURE.maxRms * cal.px)) return null;
  const sd = sdOf(fit, (th) => th[5]);
  return { r: cal.roll - fit.rho / DEG, sd: sd === null ? 0.1 : sd / DEG, rho: fit.rho / DEG };
}

// Measures one toss hand-off of the tracker (tosstrack.js `_result`) in the
// set-up pose. opts: { sigma (full-frame px), period (s), fps }.
// Returns { ok, why, flags, fit, apex: { t, Z, Y, x, y, sc }, contact, dt,
// fall, release, toss, sd, rho, eps, rms, n, curve(dt), px(t) } (ok false:
// `why` says why; apex may still be set).
export function measureFlight(cal, res, { sigma = 0.5, period = 1 / 60, fps = 60 } = {}) {
  const c = TOSS_MEASURE;
  const out = { ok: false, why: null, flags: [], apex: null, contact: null, dt: null, fall: null, release: null, toss: null, sd: null };
  const rc = cal.rect();
  const P = res.pts.filter((p) => p.phase === 'carry' || p.phase === 'free' || p.phase === 'fall');
  const rp = P.map((p) => { const [x, y] = rc.to(p.x, p.y); return { t: p.t, x, y, pk: p.pk }; });
  const i0 = Math.min(res.i0, rp.length - 1);
  const free = rp.slice(i0);
  const minFree = fps >= 45 ? c.minFree60 : c.minFree30;
  const span = free.length ? free[free.length - 1].t - free[0].t : 0;
  if (free.length < minFree || span < c.minSpan) { out.why = 'short'; return out; }
  // the release (geometry §5.1) and the fit window from it plus the trim
  const fr = findRelease(rp, { sigma, cx: cal.cx, cy: cal.cy, epsPrior: { sd: c.epsSd, sigmaPx: sigma } });
  if (!fr || !fr.fit) { out.why = 'fit'; return out; }
  const start = Math.min(fr.start, i0 + 2);
  const tStart = rp[start].t, trim = trimFor(sigma);
  let win = rp.slice(start).filter((p) => p.t >= tStart + trim);
  if (win.length < minFree - 2) win = rp.slice(start);
  const wspan = win[win.length - 1].t - win[0].t;
  let fit = robustFit(win, flightOpts(cal, sigma, wspan));
  if (!fit) { out.why = 'fit'; return out; }
  // A frame a millisecond or two after the contact still lies within the
  // tracker's reach of the toss's curve and becomes the last free point; at
  // the end of the window it bends the fit (apex time and height) toward it.
  // Left out and predicted from the others, the hit ball is far off: it is
  // then the hit ball's first sighting.
  let hit0 = null;
  if (res.end === 'contact' && win.length > minFree) {
    const last = win[win.length - 1], w2 = win.slice(0, -1);
    const f2 = robustFit(w2, flightOpts(cal, sigma, w2[w2.length - 1].t - w2[0].t));
    if (f2) {
      const m = f2.model([last.t]);
      if (Math.hypot(m[0] - last.x, m[1] - last.y) > Math.max(6 * f2.rms, 3 * sigma * cal.px)) { fit = f2; win = w2; hit0 = last; }
    }
  }
  // the release (approximate: shown on screen only when its change point was
  // found). When the window still reaches back to it, fit again from just
  // after it: the hand's last frames (its jerk, the fingers over the ball)
  // bend a window that ends soon after the apex.
  let rl = releaseTime(rp, fit, rp[i0].t, period, { sigma });
  if (rl.how === 'kink' && fit.pts[0].t < rl.t + period / 2) {
    const win2 = win.filter((p) => p.t >= rl.t + period / 2);
    if (win2.length >= minFree - 2 && win2[win2.length - 1].t - win2[0].t >= c.minSpan) {
      const f2 = robustFit(win2, flightOpts(cal, sigma, win2[win2.length - 1].t - win2[0].t));
      if (f2) { fit = f2; rl = releaseTime(rp, fit, rp[i0].t, period, { sigma }); }
    }
  }
  out.fit = fit; out.rms = fit.rms; out.n = fit.n; out.rho = fit.rho / DEG; out.eps = fit.eps;
  const ap = apexOf(fit);
  if (!ap) { out.why = 'fit'; return out; }
  const locate = (st) => ({ Z: cal.Hc === null ? null : cal.Hc - st.V, Y: cal.frontBack([st.U, st.V, cal.f / st.sc]) });
  const A = locate(ap);
  out.apex = { t: ap.t, Z: A.Z, Y: A.Y, x: ap.x, y: ap.y, sc: ap.sc };
  // the curve and points back in the set-up picture (debug)
  out.px = (t) => { const st = stateAt(fit, t); return rc.from(st.x, st.y); };
  out.curve = (step = 0.02) => {
    const t0 = rp[start].t, t1 = res.end === 'contact' ? Math.max(rp[rp.length - 1].t, (res.tHi ?? rp[rp.length - 1].t)) : rp[rp.length - 1].t;
    const o = [];
    for (let t = t0; t <= t1 + 1e-9; t += step) o.push(out.px(t));
    return o;
  };
  const stR = stateAt(fit, rl.t), R = locate(stR);
  out.release = { t: rl.t, Z: R.Z, Y: R.Y, how: rl.how, x: stR.x, y: stR.y };
  if (rl.how !== 'kink') out.flags.push('releaseHalf');
  // the contact (geometry §5.4)
  let tc = null, half = 0, from = null;
  if (res.end === 'contact') {
    const tLast = hit0 ? win[win.length - 1].t : res.tLo ?? rp[rp.length - 1].t;
    const hits = (hit0 ? [{ t: hit0.t, x: hit0.x, y: hit0.y }] : []).concat((res.hits || []).map((h) => { const [x, y] = rc.to(h.x, h.y); return { t: h.t, x, y }; }));
    if (hits.length >= 2) {
      // a straight line through the hit ball's sightings meets the toss's curve
      const n = hits.length, mt = hits.reduce((s, h) => s + h.t, 0) / n;
      let stt = 0, sx = 0, sy = 0, mx = 0, my = 0;
      for (const h of hits) { mx += h.x / n; my += h.y / n; }
      for (const h of hits) { const d = h.t - mt; stt += d * d; sx += d * (h.x - mx); sy += d * (h.y - my); }
      const vx = stt > 0 ? sx / stt : 0, vy = stt > 0 ? sy / stt : 0;
      const gap = (t) => { const m = fit.model([t]); return Math.hypot(m[0] - (mx + vx * (t - mt)), m[1] - (my + vy * (t - mt))); };
      let bt = tLast, bd = Infinity;
      for (let t = tLast; t <= hits[0].t + 1e-9; t += 0.0005) { const d = gap(t); if (d < bd) { bd = d; bt = t; } }
      tc = bt; half = 0.001; from = 'extrapolated';
    } else if (hits.length === 1) {
      // one sighting: the contact is somewhere between the last free point and
      // it. Geometry §5.4's t_next - period/2 assumes the frame before the
      // sighting saw the ball; when the racket hid it there (or the frame was
      // dropped) the middle of the whole unseen span is the better guess.
      tc = (tLast + hits[0].t) / 2; half = (hits[0].t - tLast) / 2; from = 'gap';
      if (hits[0].t - tLast > 1.5 * period) out.flags.push('contactGap');
    } else {
      tc = tLast + period / 2; half = period / 2; from = 'track-end';
    }
    if (tc < tLast) tc = tLast;
    const st = stateAt(fit, tc), C = locate(st);
    out.contact = { t: tc, Z: C.Z, Y: C.Y, seen: hits.length > 0, from, x: st.x, y: st.y, half, vz: st.Vv };
    out.dt = tc - ap.t;
    out.fall = A.Z === null || C.Z === null ? null : A.Z - C.Z;
  }
  out.toss = rl.how === 'kink' && A.Z !== null && R.Z !== null ? A.Z - R.Z : null;
  // uncertainties (geometry §5.6) with the systematic floors
  const sdHc = cal.sdHc ?? 0;
  const apexV = (th) => { const a = apexOf(fit, th); return a ? a.V : null; };
  const sZ = sdOf(fit, apexV) ?? 0.05;
  const apexFB = (th) => { const a = apexOf(fit, th); return a ? cal.frontBack([a.U, a.V, cal.f / a.sc]) : null; };
  const sY = cal.ground() ? (sdOf(fit, apexFB) ?? 0.05) : null;
  const sTa = sdOf(fit, (th) => { const a = apexOf(fit, th); return a ? a.t : null; }) ?? 0.01;
  out.sd = {
    apexZ: Math.hypot(sZ, sdHc, c.floorZ),
    apexY: sY === null ? null : Math.hypot(sY, c.baseSd, c.floorY),
    contactZ: null, contactY: null, dt: null, toss: null,
  };
  if (out.contact) {
    const t = out.contact.t;
    const sVc = sdOf(fit, (th) => stateAt(fit, t, th).V) ?? 0.05;
    const sYc = cal.ground() ? (sdOf(fit, (th) => { const s2 = stateAt(fit, t, th); return cal.frontBack([s2.U, s2.V, cal.f / s2.sc]); }) ?? 0.05) : null;
    const timing = Math.abs(out.contact.vz) * half / Math.sqrt(3);
    out.sd.contactZ = Math.hypot(sVc, timing, sdHc, c.floorZ);
    out.sd.contactY = sYc === null ? null : Math.hypot(sYc, c.baseSd, c.floorY);
    out.sd.dt = Math.hypot(sTa, half / Math.sqrt(3));
  }
  if (out.toss !== null) out.sd.toss = Math.hypot(sZ, Math.abs(stR.Vv) * period / Math.sqrt(12), 0.03);
  // gates (geometry §5.5) -> why
  const cut = out.px ? -out.px(ap.t)[1] / ap.sc : 0; // m above the top of the picture
  const sRef = cal.refScale();
  const dark = free.filter((p) => p.pk !== undefined);
  if (cut > c.outCut) out.why = 'out';
  // (the residual runs only of a fit that is not exact: noise-free points
  // leave residuals of a thousandth of a pixel whose signs follow the
  // integration step, not the flight)
  else if (!(fit.rms <= c.maxRms * cal.px * Math.max(1, sigma / (0.5 * cal.px))) || (fit.rms > c.runFloor * cal.px && longestRun(fit) > c.maxRun)) out.why = 'fit';
  else if (sRef !== null && !res.calibrating && (ap.sc < c.scaleLo * sRef || ap.sc > c.scaleHi * sRef)) out.why = 'sideways';
  else if (Math.abs(fit.eps) > c.maxEps) out.why = 'sideways';
  else if (A.Y !== null && Math.abs(A.Y) > c.far) out.why = 'far';
  else if (out.sd.apexZ > c.maxSdZ + Math.hypot(sdHc, c.floorZ) || (out.sd.apexY !== null && out.sd.apexY > c.maxSdY)) out.why = 'fit';
  else if (dark.length >= 5 && median(dark.map((p) => p.pk)) < 28) out.why = 'dark';
  if (cut > 0 && !out.why) out.flags.push('apexAbove');
  const after = free.filter((p) => p.t > ap.t).length;
  if (after < 4) out.flags.push('fewAfterApex');
  out.ok = !out.why;
  return out;
}

// ---- drops ----------------------------------------------------------------------------

// What a drop keeps for its camera height: its incoming points (set-up pose,
// from the release), outgoing points and the frames either side of the bounce.
export function dropData(res) {
  const B = res.bounce;
  if (!B || !B.bounced || B.outPts.length < 3) return null;
  const inPts = res.pts.filter((p) => p.phase === 'free' || p.phase === 'fall');
  if (inPts.length < 8) return null;
  return { pts: inPts, out: B.outPts, tLo: inPts[inPts.length - 1].t, tHi: B.outPts[0].t };
}

// The camera height a kept drop gives under a pitch belief: { Hc, sd, depth,
// rho, vertex } or null. The incoming flight is fitted from its first free
// point plus the trim to the last frame before the bounce, the outgoing one
// as a quadratic; they meet at the vertex (geometry §4.1).
export function dropHeight(cal, d, sigma, pitch = cal.pitch, roll = cal.roll) {
  const rc = cal.rect(pitch, roll);
  const R = (p) => { const [x, y] = rc.to(p.x, p.y); return { t: p.t, x, y }; };
  const rp = d.pts.map(R);
  const trim = trimFor(sigma);
  const win = rp.filter((p) => p.t >= rp[0].t + trim);
  if (win.length < 8) return null;
  const span = win[win.length - 1].t - win[0].t;
  const fitIn = robustFit(win, flightOpts(cal, sigma, span));
  if (!fitIn) return null;
  const op = d.out.map(R);
  const fitOut = fitQuad(op, 0, op.length - 1, op[0].t);
  if (!fitOut) return null;
  const v = bounceVertex(fitIn, fitOut, d.tLo, d.tHi);
  if (!v) return null;
  const z = bounceParams(v.vIn, v.vOut).zVertex;
  const Hc = (v.y - cal.cy) / v.sc + z;
  const sV = sdOf(fitIn, (th) => { const st = stateAt(fitIn, v.t, th); return st.V; }) ?? 0.01;
  return { Hc, sd: Math.hypot(sV, 0.004), depth: cal.f / v.sc, rho: fitIn.rho / DEG, vertex: v, zVertex: z, fit: fitIn };
}

// ---- lines ----------------------------------------------------------------------------

// The one-tap line: through the tap and the picture's vertical vanishing
// point (from the beliefs; straight up the picture when level): exact when
// the phone stands on the baseline's line, since the baseline then lies in
// the vertical plane through the camera and the tap.
export function oneTapLine(f, W, H, tap, pitch = 0, roll = 0) {
  const rc = rectifier({ f, cx: W / 2, cy: H / 2, pitch, roll });
  const [x, y] = rc.to(tap[0], tap[1]);
  const cy = H / 2;
  // a second point between the tap and the horizon, on the same rectified column
  const y2 = y > cy + 2 ? cy + 0.5 * (y - cy) : y - 0.2 * H;
  return [tap.slice(), rc.from(x, y2)];
}

export { G };

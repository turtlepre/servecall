// Frame-by-frame processing: calibration -> region of interest -> detection ->
// tracking -> bounce -> court position -> call.
//
// Everything that depends on what is being practised (serve or groundstrokes:
// the tapped corners, the judged zone, the watched region, the timers that
// tell one ball from the next, the judgement itself) comes from the mode
// profile (modes.js). Court coordinates are the active mode's.

import { homography, invert3, applyH, cameraFromHomography, isConvexQuad, solve } from './geometry.js';
import { BALL_R } from './court.js';
import { bounceParams, contactMark, nominalMark, VERTEX_HEIGHT_DEFAULT } from './bounce.js';
import { Detector } from './detector.js';
import { Tracker, TRACKER_DEFAULTS } from './tracker.js';
import { refineBounceBest, arcBack, arcBackSpin, hopFrom, RUNAWAY } from './refine.js';
import { FrameClock } from './timing.js';
import { getMode } from './modes.js';
import { NightDetector, NightAuto, NIGHT_DEFAULTS, NIGHT_SETTINGS, DAY_MAX_EXPOSURE, NIGHT_MAX_EXPOSURE, streakSamples } from './night.js';

export { FrameClock, TimeSource } from './timing.js';
export { DAY_MAX_EXPOSURE, NIGHT_MAX_EXPOSURE, NIGHT_SETTINGS } from './night.js';

// How much of what the mode needs to see is inside the picture, from the
// exact ground mapping H (court -> image) of a W x Hh frame; uv: the tapped
// corners in court coordinates (they are certainly in front of the camera).
//   frac:   share of the view zone's ground area inside the frame (10 cm grid)
//   behind: metres past the far edge of the judged zone (stroke: the
//           baseline; serve: the service line) over which the zone's whole
//           width stays in the frame, up to 4 (0 when that edge itself is cut)
//   wideL, wideR: metres beyond the zone's -u and +u side lines (stroke: the
//           hitter's left and right singles sidelines, or doubles sidelines
//           for the doubles lines; serve: the centre line and the singles
//           sideline) that stay in the frame along mode.cover.wideV, up to 2
//   ok:     stroke: frac >= 0.98 and behind >= 2.5 (doubles: and wideL and
//           wideR both at least mode.cover.minWide); serve: the whole view
//           zone (the box plus 1 m) is in the frame
// (With the doubles lines the zone is the doubles court, so behind is taken
// across the alleys too, the view zone runs a metre beyond the doubles
// sidelines, and the room beside them is asked for on its own: modes.js.)
export function viewCoverage(H, W, Hh, mode, uv) {
  const cu = uv.reduce((a, p) => a + p[0], 0) / uv.length, cv = uv.reduce((a, p) => a + p[1], 0) / uv.length;
  const front = Math.sign(H[6] * cu + H[7] * cv + H[8]);
  const seen = (u, v) => {
    const w = H[6] * u + H[7] * v + H[8];
    if (!(w * front > 0)) return false; // behind the camera
    const x = (H[0] * u + H[1] * v + H[2]) / w, y = (H[3] * u + H[4] * v + H[5]) / w;
    return x >= 0 && x <= W && y >= 0 && y <= Hh;
  };
  const V = mode.viewZone, Z = mode.zone, C = mode.cover;
  const nu = Math.max(1, Math.round((V.uMax - V.uMin) / 0.1)), nv = Math.max(1, Math.round((V.vMax - V.vMin) / 0.1));
  let inside = 0;
  for (let i = 0; i < nu; i++) {
    const u = V.uMin + (V.uMax - V.uMin) * (i + 0.5) / nu;
    for (let j = 0; j < nv; j++) if (seen(u, V.vMin + (V.vMax - V.vMin) * (j + 0.5) / nv)) inside++;
  }
  const frac = inside / (nu * nv);
  // What the camera sees of the ground is convex, so a straight segment is
  // in the frame when both its ends are, and one moved outwards stays in up
  // to some distance and then leaves for good.
  const reach = (fits, max) => {
    if (!fits(0)) return 0;
    if (fits(max)) return max;
    let lo = 0, hi = max;
    for (let it = 0; it < 30; it++) {
      const m = (lo + hi) / 2;
      if (fits(m)) lo = m; else hi = m;
    }
    return lo;
  };
  const behind = reach((d) => seen(Z.uMin, Z.vMax + d) && seen(Z.uMax, Z.vMax + d), 4);
  const [a, b] = C.wideV;
  const wideL = reach((w) => seen(Z.uMin - w, a) && seen(Z.uMin - w, b), 2);
  const wideR = reach((w) => seen(Z.uMax + w, a) && seen(Z.uMax + w, b), 2);
  const ok = C.full
    ? seen(V.uMin, V.vMin) && seen(V.uMax, V.vMin) && seen(V.uMax, V.vMax) && seen(V.uMin, V.vMax)
    : frac >= C.minFrac && behind >= C.minBehind && (C.minWide === undefined || Math.min(wideL, wideR) >= C.minWide);
  return { frac, behind, wideL, wideR, ok };
}

// Joins detections that belong to one ball. Against a white line or the net
// tape the ball can come out as a main blob plus a few stray pixels beside
// it; left separate, the stray blob can steal the track.
// (A streak from the night path takes in only what lies on it, along its
// axis within its length and across within its width: its box can be many
// times the ball, and another ball inside it is no part of it. Its area
// stays the ball's own, night.js.)
function mergeNear(cands) {
  if (cands.length < 2) return cands;
  const out = [];
  const used = new Array(cands.length).fill(false);
  for (let i = 0; i < cands.length; i++) { // cands are sorted heaviest first
    if (used[i]) continue;
    const a = cands[i];
    let sw = a.weight, sx = a.x * a.weight, sy = a.y * a.weight, area = a.area;
    const reach = 1.2 * Math.max(4, a.w, a.h);
    const st = a.streak;
    for (let j = i + 1; j < cands.length; j++) {
      if (used[j]) continue;
      const b = cands[j];
      if (st ? onStreak(st, b.x - a.x, b.y - a.y) : Math.hypot(b.x - a.x, b.y - a.y) <= reach) {
        used[j] = true;
        sw += b.weight; sx += b.x * b.weight; sy += b.y * b.weight;
        if (!st) area += b.area;
      }
    }
    out.push({ ...a, x: sx / sw, y: sy / sw, area, weight: sw });
  }
  return out;
}

// Does the offset (dx, dy) from a streak's centre lie on the streak?
function onStreak(st, dx, dy) {
  const u = dx * st.ax + dy * st.ay, v = dy * st.ax - dx * st.ay;
  return Math.abs(u) <= st.len / 2 + st.wid && Math.abs(v) <= st.wid;
}

// px: an arc fitted with its spin (arcBackSpin) is used only when it fits
// the samples this closely, or as closely as their own jitter allows (see
// jitterOf); worse means the window holds something else (a racket, another
// bounce, a ball picked up wrongly).
const SPIN_FIT_RMS = 2.0;
// A spin fit that misses its samples by more than NOT_ONE_ARC times that, or
// that cannot be fitted to SPIN_MIN samples or more at all, shows a window
// that is not one flight (9-15 px seen at 2 px allowed; the flights of two
// balls joined half way 2.3 times what is allowed or more). True first
// bounces miss by 1.7 px at most with 0.5 px of noise on the samples, and
// by 1.35 times what is allowed at most with 1 px. Short of that, or with
// too few samples for a spin fit, a plain arc stands in for it when its
// ball arrived at ARC_VMAX (m/s) or slower: no groundstroke comes down
// faster.
const NOT_ONE_ARC = 2, SPIN_MIN = 5, ARC_VMAX = 40;

// m/s: no groundstroke hops on from its bounce faster than this (when the
// speed it came in at is not known).
const HOP_MAX = 30;

// A ball first seen this many times larger in area than any ball at the net
// can look, and at least NEAR_MIN processed px, is nearer than the net
// (_bornNear): half as far away or less. (Shutter blur stretches a fast ball
// by at most half its size on a bright day.)
const NEAR_AREA = 4, NEAR_MIN = 20;

// m beyond the judged zone's sideline (with the doubles lines: beyond the
// doubles sideline) from which a ball was struck on the court next door
// (_struckBeside): 2 m, halfway to a next court 4 m away, so 7.485 m from
// the centre line.
const STRUCK_BESIDE = 2.0;

// Pixel jitter of a run of samples, per axis: the spread of their third
// differences, which a flight's steady bending in the picture cancels
// (median based, so a kink in the run does not count).
function jitterOf(pts) {
  const d = [];
  for (let i = 3; i < pts.length; i++) {
    for (const k of ['x', 'y']) d.push(Math.abs(pts[i][k] - 3 * pts[i - 1][k] + 3 * pts[i - 2][k] - pts[i - 3][k]));
  }
  if (d.length < 4) return 0;
  d.sort((a, b) => a - b);
  return 1.4826 * d[d.length >> 1] / Math.sqrt(20);
}

export const DEFAULT_SETTINGS = {
  threshold: 30, // detector sensitivity (lower = more sensitive)
  maxPixels: 520000, // region larger than this is downscaled before processing
  fallbackHfov: 67,
};

// What the app is told about the light (Pipeline.light): a plain object the
// engine alone writes.
function newLight() {
  return {
    setting: 'off', // 'auto' | 'on' | 'off'
    night: false, // the night path is in use
    why: null, // what made the last change of `night`: 'switch' (the setting), 'camera', 'frames'
    exposure: null, // s in use: the camera's reading (unless the frames have contradicted it since), else the frames' estimate when sure
    exposureFrom: null, // 'camera' | 'frames' | null
    estimate: { exposure: null, sure: false, n: 0 }, // from the frames ('auto', 'on'): n balls
    slow: false, // exposure > DAY_MAX_EXPOSURE: the day path misses balls
    tooSlow: false, // exposure > NIGHT_MAX_EXPOSURE: the night path misses many too
    flicker: null, // { level, bands }: the brightness variation evened out (0.06: 6 %)
    changedAt: null, // frame time of the last change of `night`
    minPixels: 0, // processing size the night path needs at least (the app's speed control)
    noise: null, // noise of the night detector's feature (0-255 units)
    stats: { frames: 0, candidates: 0, rejectedInk: 0, skipped: 0 }, // the night detector's
  };
}

export class Pipeline {
  // settings.mode: 'serve' (default) or 'stroke' (or a profile, see
  // getMode); settings.lines (stroke): 'singles' (default) or 'doubles'. The
  // active profile is this.mode (this.mode.lines: the stroke lines), neither
  // is part of this.s. settings.night: 'off' (default), 'auto' or 'on', see
  // setNight; not part of this.s either.
  constructor({ mode, lines, night = 'off', ...settings } = {}) {
    this.s = { ...DEFAULT_SETTINGS, ...settings };
    this.detector = new Detector();
    this.tracker = new Tracker();
    this.calib = null;
    this.lastCands = [];
    this.stats = { frames: 0, skipped: 0 };
    this.clock = new FrameClock();
    // The night path (night.js): its detector (replaceable by tests, as
    // this.detector is), the light the app is told about, the camera's
    // reading. While the setting is 'off' none of it runs (this._nt null).
    this.nightDetector = new NightDetector();
    this.light = newLight();
    this._camera = null;
    this._nt = null;
    this._cold = true; // nothing followed yet: a change of path can be made at once
    // The frame time of the last change of path as the frames' rules count
    // it (the night marks on events, the dwell): light.changedAt, as long as
    // the frame times that follow it run on from it (see _afterFrame).
    this._changeT = null;
    this.mode = getMode(mode, { lines }); // the active profile
    this._applyMode();
    this.setNight(night);
  }

  // Detector and tracker settings that belong to the practice mode. (What
  // one mode sets and the other leaves alone goes back to its default, so
  // that serve practice after groundstrokes is serve practice as ever.)
  _applyMode() {
    this.detector.configure({ shakeRadius: 2, stride: 1, ...this.mode.detector });
    this.tracker.configure({ keep: TRACKER_DEFAULTS.keep, ...this.mode.tracker });
    const night = { ...NIGHT_DEFAULTS, ...(this.mode.night || {}) };
    this.nightDetector.configure({ maxCands: this.mode.detector.maxCands, ...night });
    this.light.minPixels = night.minPixels || 0;
  }

  // ---- Night and dusk (night.js) ----
  //
  // setting 'off': the day path only, exactly as ever (the engine's default).
  // 'on': the night path always. 'auto': the day path, and the night path
  // while the camera's reading or the frames show a slow shutter (night.js
  // NightAuto). The setting takes effect at once (light.setting); a change
  // of path waits until no ball is in flight and the detector taken over
  // has seen enough frames to find a ball (2s + 1, run beside the other one
  // meanwhile), so that no ball loses frames to it. The calibration, the
  // tracks, the stats and what was reported are kept.
  setNight(setting = 'off') {
    if (!NIGHT_SETTINGS.includes(setting)) throw new TypeError(`night must be one of ${NIGHT_SETTINGS.join(', ')}, not ${setting}`);
    this.light.setting = setting;
    if (setting === 'off' && !this._nt) { this._lightNow(); return; }
    const N = this._nt || (this._nt = { active: false, want: false, why: null, warm: 0, auto: null, framesWant: null, frameNight: false, skipped: false, E: null, switched: false });
    if (setting === 'off') {
      N.auto = null;
      this._want(false, 'switch');
      if (!N.active) this._nt = null; // (already on the day path)
    } else {
      if (!N.auto) {
        N.auto = new NightAuto();
        N.auto.camera(this._reading());
      }
      if (setting === 'on') this._want(true, 'switch');
      // (auto: as the camera's reading says; without one, or with one the
      // frames have contradicted since, the path in use stays until the
      // frames say otherwise)
      else if (this._reading() !== null) this._want(this._camera.exposure > DAY_MAX_EXPOSURE, 'camera');
      else if (N.want !== N.active) this._want(N.active, N.why);
    }
    // (the day detector measures how stretched its blobs are only for 'auto')
    this.detector.configure({ moments: setting === 'auto' });
    if (this._cold) this._switchNow(null);
    this._lightNow();
  }

  // The camera's reading of its exposure, seconds (null: none): one fresh
  // reading per camera start (a snapshot, not followed live), at any time,
  // also after judging has started. { from: 'camera', at }: where and when
  // it was read.
  setExposure(seconds, { from = 'camera', at = null } = {}) {
    const ok = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0;
    this._camera = ok ? { exposure: seconds, from, at, aside: false } : null;
    const N = this._nt;
    if (N && N.auto) N.auto.camera(ok ? seconds : null);
    if (N && ok && this.light.setting === 'auto' && seconds > DAY_MAX_EXPOSURE) this._want(true, 'camera');
    if (N && this._cold) this._switchNow(null);
    this._lightNow();
  }

  // A new camera stream or video file: the camera's reading and what the
  // frames have shown are forgotten. The setting and the path in use stay
  // (a camera that is opened again under the same lights). The time of the
  // last change, as the frames' rules count it, is forgotten too: the new
  // frames' times need not run on from the old ones (those of a file start
  // again near 0). light.changedAt keeps it.
  resetLight() {
    this._camera = null;
    const N = this._nt;
    if (N && N.auto) { N.auto.reset(); N.framesWant = null; }
    this.nightDetector.normalizer.reset();
    this._changeT = null;
    this._lightNow();
  }

  _want(want, why) {
    const N = this._nt;
    if (N.want !== want) { N.want = want; N.why = why; N.warm = 0; }
  }

  // The camera's reading (s) while it holds, else null. It is a snapshot
  // from when the camera started; when the frames have shown a shutter far
  // from it since (NightAuto.contradicts), or have changed the path against
  // it, the light has changed: the reading is set aside until the next one.
  // From then on the frames' estimate is the exposure in use (the night
  // detector's spacing, the bounce fit, light.exposure, slow and tooSlow),
  // the reading no longer raises the frames' bar, and 'auto' chosen again
  // does not go back to it.
  _reading() {
    const C = this._camera;
    return C && !C.aside ? C.exposure : null;
  }

  _setAside() {
    this._camera.aside = true;
    if (this._nt && this._nt.auto) this._nt.auto.camera(null);
  }

  // Changes the path now (nothing is being followed).
  _switchNow(t) {
    const N = this._nt;
    if (N && N.want !== N.active) this._switch(t);
  }

  _switch(t) {
    const N = this._nt, L = this.light;
    N.active = N.want;
    N.warm = 0;
    N.framesWant = null;
    N.switched = true;
    if (N.auto) N.auto.switched();
    L.night = N.active;
    L.why = N.why;
    L.changedAt = t;
    this._changeT = t;
    // (the frames have taken the path the reading speaks against)
    if (N.why === 'frames' && this._reading() !== null && N.active !== (this._camera.exposure > DAY_MAX_EXPOSURE)) this._setAside();
    // ('off' and back on the day path: nothing of the night path is left)
    if (L.setting === 'off' && !N.active) this._nt = null;
  }

  // The exposure in use (s): the camera's reading while it holds, else the
  // frames' estimate when sure, else null.
  _exposureNow() {
    const r = this._reading();
    if (r !== null) return r;
    const N = this._nt;
    if (N && N.auto) {
      const e = this.light.estimate;
      if (e && e.sure) return e.exposure;
    }
    return null;
  }

  // Brings light up to date.
  _lightNow() {
    const L = this.light, N = this._nt, nd = this.nightDetector;
    L.night = !!(N && N.active);
    L.estimate = N && N.auto ? N.auto.estimate(N.active) : { exposure: null, sure: false, n: 0 };
    const r = this._reading();
    if (r !== null) { L.exposure = r; L.exposureFrom = 'camera'; }
    else if (L.estimate.sure) { L.exposure = L.estimate.exposure; L.exposureFrom = 'frames'; }
    else { L.exposure = null; L.exposureFrom = null; }
    L.slow = L.exposure !== null && L.exposure > DAY_MAX_EXPOSURE;
    L.tooSlow = L.exposure !== null && L.exposure > NIGHT_MAX_EXPOSURE;
    const running = !!N && (N.active || N.want) && nd.frames > 0;
    L.flicker = running && nd.normalizer.gains ? { level: nd.normalizer.level, bands: nd.normalizer.bands } : null;
    L.noise = running && nd.sigma > 0 ? nd.sigma : null;
    L.stats = { ...nd.stats };
  }

  // A copy of light (for the frame on which the path changed).
  _lightCopy() {
    const L = this.light;
    return { ...L, estimate: { ...L.estimate }, flicker: L.flicker && { ...L.flicker }, stats: { ...L.stats } };
  }

  // The detection of one frame while the night machinery is on: the
  // detector of the path in use, plus the other one while a change of path
  // waits (it is reset when that begins, and must see 2s + 1 frames).
  _detectNight(rgba, w, h) {
    const N = this._nt, nd = this.nightDetector;
    N.E = this._exposureNow();
    nd.configure({ stride: this.detector.stride, exposure: N.E, fps: 1 / this.tracker.period });
    if (this._cold && N.want !== N.active) this._switch(null);
    this._cold = false;
    N.frameNight = N.active;
    let raw;
    if (N.active) { raw = nd.process(rgba, w, h); N.skipped = nd.lastSkipped; }
    else { raw = this.detector.process(rgba, w, h); N.skipped = this.detector.lastSkipped; }
    if (N.want !== N.active) {
      const other = N.active ? this.detector : nd;
      if (N.warm === 0) other.reset();
      other.process(rgba, w, h);
      N.warm++;
    } else N.warm = 0;
    return raw;
  }

  // A night candidate in full-frame px: as a day one, and its streak with it
  // (length, width and ends scaled, the axis turned as the scaling turns it,
  // and its two ends x0, y0, x1, y1 for drawing).
  _mapStreak(b, sx, sy) {
    const r = this.calib.roi, st = b.streak, hl = st.len / 2;
    const x0 = r.x + (b.x - hl * st.ax) * sx, y0 = r.y + (b.y - hl * st.ay) * sy;
    const x1 = r.x + (b.x + hl * st.ax) * sx, y1 = r.y + (b.y + hl * st.ay) * sy;
    const len = Math.hypot(x1 - x0, y1 - y0), k = Math.sqrt(sx * sy);
    const ax = len > 0 ? (x1 - x0) / len : st.ax, ay = len > 0 ? (y1 - y0) / len : st.ay;
    return {
      ...b, x: r.x + b.x * sx, y: r.y + b.y * sy, w: b.w * sx, h: b.h * sy,
      streak: { ...st, len, wid: st.wid * k, ax, ay, ends: st.ends ? st.ends.map((v) => v * k) : null, x0, y0, x1, y1 },
    };
  }

  // After a frame while the night machinery is on: the night marks on its
  // events, what the frames say ('auto'), light, and a change of path when
  // one waits and may be made now (no ball in flight, the other detector
  // ready). res.light: a copy of light on the frame where the path changed.
  _afterFrame(res) {
    const N = this._nt, c = this.calib;
    if (!N || !c) return res;
    const t = this.lastT;
    // (an event is marked by the path its ball was followed on: the frame's,
    // unless the ball was seen before the last change of path - a ball lost
    // on the day path can be announced a moment after the change. A frame
    // from before that change - a seek back, another file, a camera clock
    // started again - begins another run of frame times, and the tracks
    // have been reset since (resetState, or _frame when the time went
    // back): no ball from before the change is left, and the change no
    // longer counts. Else the calls of a second file, whose times start
    // again near 0, would take the path of before the change in the first
    // one until their times passed it.)
    if (this._changeT !== null && t < this._changeT) this._changeT = null;
    const ch = this._changeT;
    for (const e of res.events) if (ch !== null && e.t <= ch ? !N.frameNight : N.frameNight) this._markNight(e);
    if (N.auto && res.cands === this.lastCands) {
      N.auto.observe(t, this.tracker.tracks, this.lastCands, c.roi.w / c.roi.outW, N.frameNight);
      if (this._reading() !== null && N.auto.contradicts(this._camera.exposure, N.active)) this._setAside();
      const say = N.auto.decide(N.active);
      if (say !== null) N.framesWant = say;
      // (a change the frames ask for: at least `dwell` seconds after the last
      // change, in this run of frame times)
      const since = this._changeT === null ? Infinity : t - this._changeT;
      if (this.light.setting === 'auto' && N.framesWant !== null && N.framesWant !== N.want && since >= N.auto.dwell) this._want(N.framesWant, 'frames');
    }
    if (N.want !== N.active) {
      const need = N.active ? 2 * this.detector.stride + 1 : this.nightDetector.warmup;
      if (N.warm >= need && !this.tracker.busy()) this._switch(t);
    }
    this._lightNow();
    if (N.switched) {
      N.switched = false;
      if (this.light.changedAt === null) this.light.changedAt = t;
      if (this._changeT === null) this._changeT = t;
      res = { ...res, light: this._lightCopy() };
    }
    return res;
  }

  // An event made on the night path: night, and for a call the exposure
  // used (s) and how many streak samples its bounce fit had (as _locate
  // takes them).
  _markNight(e) {
    e.night = true;
    if (e.type !== 'bounce') return;
    const E = this._bentSpan();
    e.exposure = E;
    let n = 0;
    for (const p of streakSamples(e.pre, E, e.t)) if (p.wa !== undefined) n++;
    for (const p of streakSamples(e.post, E, e.t)) if (p.wa !== undefined) n++;
    e.streaks = n;
  }

  // The exposure taken for the night path's bounce fit (s): the one in use,
  // or, when unknown, the longest the frame rate allows.
  _bentSpan() {
    const N = this._nt;
    return N && N.E > 0 ? N.E : this.tracker.period;
  }

  // Switches the practice mode (opts.lines: the stroke lines, as for
  // getMode). The corners mean other lines in the other mode, so the
  // calibration is dropped, and with it everything that was being followed;
  // so it is when only the lines change (the court to watch is another).
  setMode(key, opts) {
    this.mode = getMode(key, opts);
    this.calib = null;
    this._applyMode();
    this.resetState();
    this.lastCands = [];
    return this.mode;
  }

  setThreshold(thr) {
    this.s.threshold = thr;
    this.detector.configure({ threshold: thr });
  }

  // Forget motion history (after a seek, a pause or a camera hiccup).
  resetState() {
    this.detector.reset();
    this.nightDetector.reset();
    this._cold = true;
    this.tracker.reset();
    this.clock.reset();
    this.pendingLost = null;
    this.lostHigh = null;
    this.lastEventT = -Infinity;
    this.lastT = undefined;
    this._forgetBalls();
  }

  // Per-ball bookkeeping (mode.flags.perBall, see _perBall): balls lost a
  // moment ago, balls lost while still high, the spots of recent calls, and
  // the bounces of called balls (which hop on from there).
  _forgetBalls() {
    this.losses = [];
    this.highs = [];
    this.holds = [];
    this.landings = [];
    this.recent = []; // tracks that ended within the last second
    this.live = new Set(); // the tracks of the previous frame
  }

  // Is a ball seen at this image point certainly on the receiver's side of
  // the net, whatever its height? One camera cannot tell how far away a
  // ball is, but the ball is somewhere on the line of sight, above the
  // ground and below a ceiling:
  //  - if the line of sight meets the ground before it gets back to the net,
  //    the ball is in front of that ground point (the point must lie in the
  //    lane of this court, or the ball may belong to the court next door);
  //  - if at the net the line of sight is higher than any ball flies there
  //    (`ceiling`), the ball is nearer than the net.
  // The ceiling has two jobs with different needs (see _bornPast), so the
  // profile gives one value for each: unsure.pastCeiling is the default,
  // used as the evidence that a ball is past the net.
  // anyLane: the question is only "past the net or not", on whichever court.
  _pastNet(x, y, anyLane = false, ceiling = this.mode.unsure.pastCeiling) {
    const c = this.calib, U = this.mode.unsure, L = this.mode.plausible;
    const [cu, cv, ch] = c.cam.C;
    if (!(cv > U.pastNet)) return false; // the camera itself must stand on the receiver's side
    const d = c.cam.ray(x, y);
    const g = d[2] < 0 ? -ch / d[2] : NaN; // along the line of sight to the ground
    const gu = cu + g * d[0];
    const inLane = d[2] < 0 && (anyLane || (gu > L.uMin && gu < L.uMax));
    if (!(d[1] < 0)) return inLane; // looking away from the net: all of this line of sight is past it
    const zAtNet = ch + ((U.pastNet - cv) / d[1]) * d[2];
    if (zAtNet > ceiling) return true;
    return zAtNet < 0 && inLane;
  }

  // Was this track first seen on the receiver's side of the net? A serve is
  // first seen far away or high up, where that cannot be said. A ball first
  // seen low on this side (of this court or the next) is another ball, or
  // one that has bounced, or one coming back from the fence. (Uses
  // unsure.bornCeiling: a lob seen high over the hitter's side has a line of
  // sight that crosses the net high up, and must not count as born past it.)
  _bornPast(tr) {
    if (tr.bornPast === undefined) tr.bornPast = !!tr.first && (this._pastNet(tr.first.x, tr.first.y, true, this.mode.unsure.bornCeiling) || (!!this.mode.flags.sizePast && this._bornNear(tr)));
    return tr.bornPast;
  }

  // Was this track first seen much nearer to the camera than the net
  // (mode.flags.sizePast)? Its first blobs cover NEAR_AREA times the area or
  // more that a ball has at the nearest point of the net (as high as a ball
  // flies there): it was at most half as far away, so past the net, wherever
  // the line of sight points. From a low camera a ball rebounding from the
  // back fence or hopping past is seen at the camera's height, where the
  // line of sight crosses the net low and proves nothing.
  _bornNear(tr) {
    const c = this.calib, U = this.mode.unsure, PL = this.mode.plausible;
    if (!tr.pts || !tr.pts.length || tr.pts[0].t !== tr.born) return false; // its first samples are gone
    const [cu, cv, ch] = c.cam.C;
    const dist = Math.hypot(Math.max(0, PL.uMin - cu, cu - PL.uMax), cv - U.pastNet, Math.max(0, ch - U.bornCeiling));
    const d = c.f * c.roi.scale * 2 * BALL_R / dist; // the ball's diameter there, processed px
    const a = tr.pts.slice(0, 3).map((p) => p.a).sort((x, y) => x - y);
    return a[a.length >> 1] >= Math.max(NEAR_MIN, NEAR_AREA * Math.PI / 4 * d * d);
  }

  // How this track moved: fast and long enough to be a served ball, how far
  // it advanced away from the net (ground points of its samples), and
  // whether it was seen certainly past the net.
  _motion(tr) {
    const c = this.calib, P = tr.pts, U = this.mode.unsure;
    const out = { fast: false, advance: 0, past: false };
    if (tr.count < U.minSamples || P.length < U.minSamples) return out;
    const dur = P[P.length - 1].t - P[0].t;
    if (!(dur > 0)) return out;
    let len = 0;
    for (let i = 1; i < P.length; i++) len += Math.hypot(P[i].x - P[i - 1].x, P[i].y - P[i - 1].y);
    out.fast = len / dur >= U.speedFactor * this.tracker.o.vMin;
    let vFirst = null, vBest = -Infinity;
    for (const p of P) {
      if (!out.past && this._pastNet(p.x, p.y)) out.past = true;
      const w = c.Hinv[6] * p.x + c.Hinv[7] * p.y + c.Hinv[8];
      if (Math.sign(w) !== c.wSign) continue;
      const v = applyH(c.Hinv, p.x, p.y)[1];
      if (vFirst === null) vFirst = v;
      if (v > vBest) vBest = v;
    }
    if (vFirst !== null) out.advance = vBest - vFirst;
    return out;
  }

  // Did this track look like a serve that reached the receiver's side? It
  // must have been first seen where a serve is first seen, be fast and long
  // enough, have travelled away from the net, and at some point have been
  // certainly past the net.
  _serveLike(tr) {
    if (tr.foreign || this._bornPast(tr)) return false;
    const m = this._motion(tr);
    return m.fast && m.past && m.advance >= this.mode.unsure.advance;
  }

  // The same, but for a ball lost before it was certainly past the net:
  // still high over the court, or stopped by the net. Which of the two
  // cannot be told from this track alone.
  _approach(tr) {
    if (tr.foreign || this._bornPast(tr)) return false;
    const m = this._motion(tr);
    return m.fast && m.advance >= this.mode.unsure.advance;
  }

  // Does this track belong to a ball that has already been reported (called,
  // or announced as not judged)? Tracks that existed when that ball bounced
  // or was lost follow the same ball, and so does one that appears within
  // the next unsure.sameBall seconds (1.5 for serves), while that ball is
  // still flying on to its second bounce. (The next serve cannot be in view
  // that soon; a ball hopping on or coming back from the fence later than
  // that is told apart by where it is first seen and by its arc.)
  _reported(tr) {
    return tr.born - this.lastEventT < this.mode.unsure.sameBall;
  }

  // points: 4 image points [x, y] in the mode's tap order (mode.corners),
  // frame size in pixels. The court coordinates of the points come from
  // mode.resolveCorners (stroke mode tells from the taps which side the
  // camera is on); calib.uv and calib.side record what was used, and
  // calib.coverage how much of the view zone the frame shows. In stroke mode
  // a camera that could not have seen the taps this way is refused: throws
  // an Error with a message for the player and err.code (see
  // strokeCameraProblem), and the previous calibration stays.
  // opts.cameraEnd (stroke): the end of the judged back court the camera
  // stands at, 'back' (default: behind or beside the back half, the
  // recommended spot) or 'net' (beside the net or the service line). The
  // taps cannot tell a camera from its twin at the other end, so this
  // decides which of the two is believed (stroke.js); calib.cameraEnd keeps it.
  setCalibration(points, frameW, frameH, { cameraEnd = 'back' } = {}) {
    if (!points || points.length !== 4 || !isConvexQuad(points)) throw new Error('코너 4개가 볼록한 사각형을 이루지 않습니다.');
    const mode = this.mode;
    const { uv, side } = mode.resolveCorners(points);
    const H = homography(uv, points);
    if (!H) throw new Error('코너 위치로 코트를 계산할 수 없습니다.');
    const Hinv = invert3(H);
    const cam = cameraFromHomography(H, frameW, frameH, this.s.fallbackHfov);
    if (!cam) throw new Error('카메라 위치를 계산할 수 없습니다.');
    const problem = mode.checkCamera ? mode.checkCamera(cam, { side, pastNet: mode.unsure.pastNet, end: cameraEnd }) : null;
    if (problem) throw Object.assign(new Error(problem.message), { code: problem.code });
    const roi = this._roi(H, cam, frameW, frameH);
    const f = cam.f;
    // Expected ball diameter (px) over the watched volume.
    let dMin = Infinity, dMax = 0;
    if (mode.flags.sizeInFrame) [dMin, dMax] = this._ballSizes(cam, frameW, frameH);
    else {
      for (const p of roi.corners3d) {
        const q = cam.project(p[0], p[1], p[2]);
        if (!q) continue;
        const d = f * 2 * BALL_R / q[2];
        dMin = Math.min(dMin, d);
        dMax = Math.max(dMax, d);
      }
    }
    if (!Number.isFinite(dMin)) { dMin = 2; dMax = 12; }
    // Sign of the inverse mapping's denominator for points on the court;
    // image points above the horizon have the opposite sign.
    const Z = mode.zone;
    const zu = (Z.uMin + Z.uMax) / 2, zv = (Z.vMin + Z.vMax) / 2; // middle of the judged zone
    const centre = applyH(H, zu, zv);
    const wSign = Math.sign(Hinv[6] * centre[0] + Hinv[7] * centre[1] + Hinv[8]) || 1;
    const coverage = viewCoverage(H, frameW, frameH, mode, uv);
    this.calib = { points, frameW, frameH, H, Hinv, cam, roi, f, dMin, dMax, wSign, uv, side, coverage, cameraEnd };
    this.pendingLost = null;
    this.lostHigh = null;
    this.lastEventT = -Infinity;
    this._forgetBalls();
    this._sizeLimits();
    this.detector.reset();
    this.nightDetector.reset();
    this._cold = true;
    // Image-speed thresholds scale with the focal length (px per radian).
    const k = f / 1000;
    // Which way is up in the picture, at the middle of the judged zone.
    let up = [0, -1];
    const g0 = cam.project(zu, zv, 0), g1 = cam.project(zu, zv, 1);
    if (g0 && g1) {
      const n = Math.hypot(g1[0] - g0[0], g1[1] - g0[1]);
      if (n > 1e-6) up = [(g1[0] - g0[0]) / n, (g1[1] - g0[1]) / n];
    }
    this.tracker.configure({
      gateMin: Math.max(4, 6 * k),
      vMax: TRACKER_DEFAULTS.vMax * k,
      vMinLink: TRACKER_DEFAULTS.vMinLink * k,
      vMin: TRACKER_DEFAULTS.vMin * k,
      jAbs: TRACKER_DEFAULTS.jAbs * k,
      up,
    });
    this.tracker.reset();
    return this.calib;
  }

  // Smallest and largest ball (diameter, px) the picture can show within the
  // watched volume (mode.roi): its points on a half-metre grid that are in
  // the frame and at least 3 m in front of the camera. (The corners of the
  // volume alone can lie beside the camera, outside the picture, where a
  // ball would look enormous: from a back-fence corner the volume reaches to
  // within 4 m of the camera.)
  _ballSizes(cam, W, Hh) {
    const m = this.mode.roi;
    let dMin = Infinity, dMax = 0;
    const nu = Math.ceil((m.uMax - m.uMin) / 0.5), nv = Math.ceil((m.vMax - m.vMin) / 0.5), nz = Math.ceil(m.height / 0.5);
    for (let i = 0; i <= nu; i++) {
      const u = m.uMin + (m.uMax - m.uMin) * i / nu;
      for (let j = 0; j <= nv; j++) {
        const v = m.vMin + (m.vMax - m.vMin) * j / nv;
        for (let k = 0; k <= nz; k++) {
          const q = cam.project(u, v, m.height * k / nz);
          if (!q || q[2] < 3 || q[0] < 0 || q[0] > W || q[1] < 0 || q[1] > Hh) continue;
          const d = cam.f * 2 * BALL_R / q[2];
          if (d < dMin) dMin = d;
          if (d > dMax) dMax = d;
        }
      }
    }
    return [dMin, dMax];
  }

  // The detector's ball-size limits, in processed pixels: from the largest
  // ball the watched volume can show and the processing scale.
  _sizeLimits() {
    const c = this.calib;
    const dm = Math.max(2, c.dMax * c.roi.scale);
    this.detector.configure({
      threshold: this.s.threshold,
      minArea: 2,
      maxArea: Math.max(60, Math.round(14 * dm * dm)),
      maxSpan: Math.max(18, Math.round(7 * dm)),
    });
    // (a streak is longer than a ball: up to a third of the region)
    this.nightDetector.configure({
      dMin: Math.max(1, c.dMin * c.roi.scale), dMax: dm,
      maxSpan: Math.max(18, Math.round(0.35 * Math.max(c.roi.outW, c.roi.outH))),
    });
  }

  // Changes the processing resolution (for a phone that cannot keep up).
  // Unlike a new calibration this keeps everything being followed (tracks,
  // a ball lost a moment ago, the last report), because during groundstroke
  // practice there is always a ball in play. Only the region's scale and the
  // ball-size limits change; the region itself and the court stay where they
  // are, and the detector's remembered frames are resampled to the new size.
  setMaxPixels(n) {
    this.s.maxPixels = n;
    const c = this.calib;
    if (!c) return;
    c.roi = this._roi(c.H, c.cam, c.frameW, c.frameH);
    this._sizeLimits();
    this.detector.rescale(c.roi.outW, c.roi.outH);
    this.nightDetector.rescale(c.roi.outW, c.roi.outH);
  }

  // The watched volume (mode.roi, court metres and height) as a region of
  // the frame, with the processing scale that keeps it under maxPixels.
  _roi(H, cam, W, Hh) {
    const m = this.mode.roi;
    const us = [m.uMin, m.uMax], vs = [m.vMin, m.vMax], zs = [0, m.height];
    const corners3d = [];
    for (const u of us) for (const v of vs) for (const z of zs) corners3d.push([u, v, z]);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    let behind = false;
    for (const [u, v, z] of corners3d) {
      const p = cam.project(u, v, z);
      if (!p) { behind = true; continue; }
      x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
      y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
    }
    // The ground quad from the homography itself is exact; make sure it is inside.
    for (const u of us) for (const v of vs) {
      const [x, y] = applyH(H, u, v);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
    }
    if (behind || !Number.isFinite(x0)) { x0 = 0; y0 = 0; x1 = W; y1 = Hh; }
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(W, Math.ceil(x1)); y1 = Math.min(Hh, Math.ceil(y1));
    const w = Math.max(8, x1 - x0), h = Math.max(8, y1 - y0);
    const scale = Math.min(1, Math.sqrt(this.s.maxPixels / (w * h)));
    return {
      x: x0, y: y0, w, h, scale,
      outW: Math.max(8, Math.round(w * scale)),
      outH: Math.max(8, Math.round(h * scale)),
      corners3d,
    };
  }

  // Image point of the ball centre at the bounce vertex -> the point on the
  // court below it, in court metres. z is the height of the ball centre there.
  imageToCourt(x, y, z = VERTEX_HEIGHT_DEFAULT) {
    const c = this.calib;
    const [ug, vg] = applyH(c.Hinv, x, y);
    // The viewing ray meets the ground beyond the ball; walk back along it.
    const [cu, cv, ch] = c.cam.C;
    const k = ch > z ? z / ch : 0;
    return { u: ug + (cu - ug) * k, v: vg + (cv - vg) * k, uRaw: ug, vRaw: vg };
  }

  // Court point -> image point (for drawing).
  courtToImage(u, v) {
    return applyH(this.calib.H, u, v);
  }

  // Where a bounce was: the court point under the kink, refined by the 3D
  // flight fit when that fits the samples well. Returns
  // { flat, court, method, fit3d, mark, zVertex }.
  _locate(b) {
    const c = this.calib;
    const flat = this.imageToCourt(b.x, b.y);
    let court = flat, method = '2d', fit3d = null, mark = null, zVertex = VERTEX_HEIGHT_DEFAULT;
    if (this.s.refine3d !== false) {
      const accept = (f) => f && f.rms <= Math.max(1.5, 2 * b.rms) && Math.hypot(f.u - flat.u, f.v - flat.v) < 1.0;
      // (samples from the night path: the streaks' centres, weighted along
      // and across each streak, without the frame whose exposure holds the
      // bounce; night.js streakSamples. With fewer than two left on a side
      // there is no flight fit: the frame left out is no evidence of where
      // the ball went.)
      let pre = b.pre, post = b.post;
      if (this._nt && (pre.some((p) => p.s) || post.some((p) => p.s))) {
        const E = this._bentSpan();
        pre = streakSamples(pre, E, b.t);
        post = streakSamples(post, E, b.t);
      }
      let fit = refineBounceBest(c.cam, pre, post, { t: b.t, u: flat.u, v: flat.v }, zVertex);
      if (accept(fit)) {
        // The vertex height depends on how hard the ball came down; refit
        // once with the height implied by the fitted velocities.
        const z2 = bounceParams(fit.v1, fit.v2).zVertex;
        if (Math.abs(z2 - zVertex) > 0.0015) {
          const again = refineBounceBest(c.cam, pre, post, { t: fit.t, u: fit.u, v: fit.v }, z2);
          if (accept(again)) { fit = again; zVertex = z2; }
        }
        // Use the 3D fit to find where the ball was in the image at the
        // vertex; the court position then comes from the exact corner
        // mapping, which the idealised camera model deviates from slightly.
        const q = c.cam.project(fit.u, fit.v, zVertex);
        if (q) {
          fit3d = fit;
          court = this.imageToCourt(q[0], q[1], zVertex);
          mark = contactMark(court.u, court.v, fit.v1, fit.v2);
          method = '3d';
        }
      }
    }
    return { flat, court, method, fit3d, mark, zVertex };
  }

  // Where did the arc that ends at this bounce leave the ground? A ball that
  // came over the net was above the ground there, so its arc, followed back,
  // reaches the ground beyond the net. An arc that may have started on this
  // side can be the ball's second bounce, or some other ball. An arc that
  // runs towards the net belongs to no serve at all.
  // (The ball must have been watched for a while before the bounce: over a
  // few frames its speed along the line of sight cannot be told, and a slow
  // hop can pass for a fast flight.) ok: the bounce lies in the plausible
  // region (else there is no arc to follow). Returns { tb, seen, arc, proof }.
  // (mode.flags.arcSpin, groundstrokes: the flight is fitted with its spin,
  // refine.js arcBackSpin, and that answer is used when it fits the samples.
  // proof is the arc a call may rest on: that fit when it fits, and only
  // when its shortest flight, followed back, came down somewhere. When it
  // misses its samples badly or cannot be fitted to them (NOT_ONE_ARC), they
  // are not one clean arc, and the plain answer, which takes them as one
  // anyway, can put the start of the arc anywhere: 30-1000 m back, with an
  // arrival at 50 m/s; then there is no proof. When it misses them a
  // little, or there were too few samples for it (four: a ball that came
  // into the frame late), the plain answer stands in if it is one a
  // groundstroke can give: arriving at ARC_VMAX or slower, its shortest
  // flight coming down. Without the flag proof is arc.)
  _arcOf(tr, ok, flat, fit3d, zVertex, tKink) {
    const U = this.mode.unsure;
    const tb = fit3d ? fit3d.t : tKink;
    const seen = ok ? tr.pts.filter((p) => p.t < tb - 1e-6 && p.t > tb - U.arcSpan) : [];
    const B = fit3d ? [fit3d.u, fit3d.v, zVertex] : [flat.u, flat.v, zVertex];
    let arc = seen.length && tb - seen[0].t >= U.arcMin ? arcBack(this.calib.cam, B, tb, seen) : null, proof = arc;
    if (arc && this.mode.flags.arcSpin) {
      const spun = arcBackSpin(this.calib.cam, B, tb, seen);
      const lim = Math.max(SPIN_FIT_RMS, 1.6 * Math.SQRT2 * jitterOf(seen));
      const fits = !!spun && spun.rms <= lim;
      if (fits) proof = spun.runaway ? null : spun;
      else if (spun ? spun.rms > NOT_ONE_ARC * lim : seen.length >= SPIN_MIN) proof = null;
      else proof = arc.near < RUNAWAY && Math.hypot(...arc.v) <= ARC_VMAX ? arc : null;
      if (fits) arc = spun;
    }
    return { tb, seen, arc, proof };
  }

  // rgba: pixels of the region (roi.outW x roi.outH), tRaw: seconds (the
  // start of the frame's exposure).
  // opts.trusted: the timestamp is accurate as given (video files, steady
  // camera clocks) and must not be moved onto a regular grid.
  // Returns { events, cands } (and light, on a frame where the night path
  // was taken up or left).
  process(tRaw, rgba, w, h, opts = {}) {
    if (!this._nt) return this._frame(tRaw, rgba, w, h, opts);
    return this._afterFrame(this._frame(tRaw, rgba, w, h, opts));
  }

  _frame(tRaw, rgba, w, h, opts) {
    const c = this.calib;
    if (!c) return { events: [], cands: [] };
    const mode = this.mode, U = mode.unsure, PL = mode.plausible;
    const t = opts.trusted || this.s.dejitter === false ? tRaw : this.clock.map(tRaw);
    this.stats.frames++;
    // (mode.detector.pace: compare frames about 1/pace s apart, by the frame
    // period measured so far. A frame rate between two strides - a 45 fps
    // camera, or a 60 fps one of whose frames a slow phone processes only
    // some - keeps the stride it has: it changes only when the period calls
    // for another one by a margin, 1 to 2 above 1.7 frames per 1/pace s
    // and back below 1.3.)
    const pace = mode.detector.pace;
    if (pace) {
      const x = 1 / (pace * this.tracker.period);
      if (Math.abs(x - this.detector.stride) > 0.7) this.detector.configure({ stride: Math.max(1, Math.min(4, Math.round(x))) });
    }
    const raw = this._nt ? this._detectNight(rgba, w, h) : this.detector.process(rgba, w, h);
    this._cold = false;
    if (this._nt ? this._nt.skipped : this.detector.lastSkipped) this.stats.skipped++;
    // A frame whose time cannot be told apart from the one before it: the
    // detector has seen it (it compares neighbouring frames), the tracker
    // does not get it.
    if (t === null || t === this.lastT) return { events: [], cands: [] };
    // Time went backwards: the clock has started again, and nothing that
    // was being followed can be compared with what comes now.
    if (t < this.lastT) {
      this.tracker.reset();
      this.pendingLost = null;
      this.lostHigh = null;
      this.lastEventT = -Infinity;
      this._forgetBalls();
    }
    this.lastT = t;
    const sx = c.roi.w / w, sy = c.roi.h / h;
    const cands = mergeNear(raw.map((b) => (b.streak ? this._mapStreak(b, sx, sy) : ({ ...b, x: c.roi.x + b.x * sx, y: c.roi.y + b.y * sy, w: b.w * sx, h: b.h * sy }))));
    this.lastCands = cands;
    const bounces = this.tracker.update(t, cands);
    // Note when a track starts to look like a serve, while its early samples
    // are still held; later only its most recent samples remain.
    for (const tr of this.tracker.tracks) {
      if (!tr.done && !tr.serveLike && tr.count >= U.minSamples && this._serveLike(tr)) { tr.serveLike = true; tr.serveT = t; }
    }
    if (mode.flags.perBall) return { events: this._perBall(t, bounces), cands };
    // A ball was lost while still high (see below). If a ball now appears
    // low over this side of the net, it did come down here: a serve that
    // will not be judged unless its bounce still turns up.
    if (this.lostHigh && t - this.lostHigh.t > U.rejoin) this.lostHigh = null;
    if (this.lostHigh && !this.pendingLost) {
      for (const tr of this.tracker.tracks) {
        if (tr.born !== t || !this._bornPast(tr)) continue;
        this.pendingLost = { t: this.lostHigh.t, due: t + U.delay, why: 'rejoin' };
        this.lostHigh = null;
        break;
      }
    }
    const events = [];
    const calls = [];
    let unjudged = null; // time of a serve that was seen but cannot be judged
    for (const b of bounces) {
      const tr = b.track;
      const loc = this._locate(b);
      const { flat, court, method, fit3d, zVertex } = loc;
      let { mark } = loc;
      const ok = court.u >= PL.uMin && court.u <= PL.uMax && court.v >= PL.vMin && court.v <= PL.vMax;
      // Has this ball bounced on this side before, on this same track?
      const landedBefore = !!tr.landed;
      if (ok) tr.landed = true;
      const { tb, arc } = this._arcOf(tr, ok, flat, fit3d, zVertex, b.t);
      const fromFar = !!arc && court.v - arc.near < U.arcFrom;
      if (arc && arc.far <= 0) tr.foreign = true;
      // A serve was lost a moment ago and this track appeared afterwards:
      // the same ball, picked up again.
      const pl0 = this.pendingLost;
      const afterLost = !!pl0 && b.born >= pl0.t - 0.02 && b.t - pl0.t < U.sameBall;
      // If this bounce is not called: does it belong to a serve, which then
      // goes unjudged? Not when that ball has been reported already, or runs
      // towards the net, or was first seen low over this side. Otherwise
      // yes if this could be a serve's first bounce (the longest arc the
      // samples allow reaches beyond the net), or if the track looked like
      // a serve and the ball is still travelling away from the net (a later
      // bounce of a serve whose first one was missed).
      const own = afterLost || (!tr.foreign && !this._bornPast(tr));
      const possible = !!arc && court.v - arc.far < U.pastNet && arc.fwd > 1; // (a ball dropped on the spot, or crossing the court, is no serve)
      const onward = !arc || arc.near > 0;
      // (a bounce whose arc clearly began on this side, soon after a report:
      // the reported ball hopping on, not a serve that was missed)
      const hopping = !!arc && court.v - arc.far > U.pastNet && tb - this.lastEventT < U.hopping;
      const wasServe = !this._reported(tr) && own && !hopping && (possible || ((!!tr.serveLike || afterLost) && onward));
      // keepOpen: this was no bounce on this court at all; the tracker had
      // closed the track, let it go on looking.
      const reject = (keepOpen) => { if (wasServe) unjudged = b.t; else if (keepOpen) tr.done = false; };
      if (!ok) { reject(true); continue; }
      // A serve is called only at the first bounce of its track, and only
      // when even the shortest arc the samples allow reaches back beyond
      // the net. Without such proof (too few samples included) there is no
      // call.
      if (landedBefore || !fromFar) { reject(false); continue; }
      // No flight fit: the spot is rough. With the ball seen for less than
      // two 30 fps frames after the bounce the kink is too loosely placed to
      // call, and a bounce found late on a long-followed track is not the
      // first one.
      const after = b.post[b.post.length - 1].t - b.post[0].t;
      if (!fit3d && (b.post.length < 3 || after < 0.045 || b.t - b.born > U.flatAge)) { unjudged = b.t; continue; }
      // The ball was out of sight for several frames just when it bounced.
      if (b.loose) { unjudged = b.t; continue; }
      if (!mark) mark = nominalMark(court.u, court.v, mode.bounce);
      const call = mode.judge(mark, court);
      // Without the flight fit the point is rougher: widen the "close" band.
      if (method === '2d') call.near = Math.abs(call.gap) < 2 * mode.nearBand;
      const { track, ...rest } = b;
      calls.push({ type: 'bounce', ...rest, mode: mode.key, court, flat, method, fit3d, mark, zVertex, call });
    }
    if (calls.length) {
      // Two tracks can follow one ball (a stray blob beside it); the ball
      // gets one call, from the better-supported reading.
      const rank = (e) => (e.method === '3d' ? 0 : 1000) + (e.fit3d ? e.fit3d.rms : e.rms) - e.samples;
      calls.sort((p, q) => rank(p) - rank(q));
      events.push(calls[0]);
    }
    // Serves that were followed but not judged.
    // (why: which rule spoke, for the test harness and the debug overlay)
    // (Not within unsure.second of a report, two seconds for serves: no
    // other ball can have come over the net and down that soon; it is the
    // reported ball again, back from a high bounce.)
    const flag = (tEvent, why) => {
      this.pendingLost = null;
      if (tEvent - this.lastEventT > U.second) events.push({ type: 'unsure', t: tEvent, why, mode: mode.key });
    };
    if (events.length) this.pendingLost = null;
    else if (unjudged !== null) flag(unjudged, 'bounce');
    else {
      // A serve whose track ended without a bounce ...
      for (const tr of this.tracker.ended) {
        if (this._reported(tr) || tr.foreign) continue;
        const tEnd = tr.pts[tr.pts.length - 1].t;
        if (tr.serveLike || this._serveLike(tr)) { this.pendingLost = { t: tEnd, due: t + U.delay }; break; }
        // ... or a ball lost while still high: stopped by the net, or over
        // the court and out of sight. Remember it for a moment.
        if (this._approach(tr)) this.lostHigh = { t: tEnd };
      }
      // ... is announced after a short wait, in case the ball is picked up
      // again in time for its bounce to be found. Only a track from around
      // the moment of the loss can be that ball; the next serve must not
      // hold the announcement back.
      const pl = this.pendingLost;
      if (pl && t >= pl.due && (t >= pl.t + U.wait || !this.tracker.busy(pl.t + 0.5))) flag(pl.t, pl.why || 'lost');
      else if (!pl) {
        // A serve still being followed long after it came down over the
        // court: its bounce was not recognised.
        for (const tr of this.tracker.tracks) {
          if (tr.done || !tr.serveLike || tr.foreign || this._reported(tr)) continue;
          if (t - tr.serveT > Math.max(U.overdue, 20 * this.tracker.period)) { tr.done = true; flag(tr.serveT, 'overdue'); break; }
        }
      }
    }
    if (events.length) {
      // One report per ball: ignore further bounces for a while, and treat
      // every track that was in flight at the time, or appears soon after,
      // as this same ball. (Counted from when the ball bounced or was lost,
      // not from when that is announced, which can be a second later.)
      const last = events[events.length - 1];
      this.tracker.holdUntil((last.type === 'bounce' ? last.t : t) + this.tracker.o.refractory);
      this.lastEventT = Math.max(this.lastEventT, last.t);
    }
    return { events, cands };
  }

  // ---- Several balls in play (mode.flags.perBall: groundstroke practice) ----
  //
  // A ball every two or three seconds, and a lob still in the air when the
  // next ball is hit: the next ball is often in flight when one is reported.
  // So nothing here is decided by time alone. A report claims the tracks that
  // follow its ball (tr.claim); further bounces of a claimed track are not
  // called; balls lost a moment ago and balls lost while still high are kept
  // in lists, each with its own track. (Serve practice has one ball in play
  // at a time and keeps the rules above.)

  // Does this track follow a ball that has been reported? (A track that
  // takes up a reported ball after its own track lost it is claimed when it
  // starts, see _continues.)
  _claimed(tr) {
    return !!tr.claim;
  }

  // Where track tr's ball would be at time t (image px) if it flew on as
  // over its last fifth of a second (a parabola: gravity bends the picture
  // of a flight too; only samples after the track's bounce, if it had one),
  // and how far off that guess may be.
  _predict(tr, t) {
    const P = tr.pts, last = P[P.length - 1], dt = t - last.t;
    let vx = tr.vx, vy = tr.vy, ax = 0, ay = 0;
    const since = tr.landT === undefined ? -Infinity : tr.landT;
    const S = P.filter((p) => p.t >= last.t - 0.2 && p.t > since);
    if (S.length >= 2 && S.length < 4) {
      const a = S[S.length - 2], b = S[S.length - 1];
      vx = (b.x - a.x) / (b.t - a.t); vy = (b.y - a.y) / (b.t - a.t);
    }
    if (S.length >= 4) {
      const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bx = [0, 0, 0], by = [0, 0, 0];
      for (const p of S) {
        const tau = p.t - last.t, row = [1, tau, 0.5 * tau * tau];
        for (let i = 0; i < 3; i++) {
          for (let j = 0; j < 3; j++) A[i][j] += row[i] * row[j];
          bx[i] += row[i] * p.x; by[i] += row[i] * p.y;
        }
      }
      const cx = solve(A.map((r) => r.slice()), bx), cy = solve(A.map((r) => r.slice()), by);
      if (cx && cy) { vx = cx[1]; vy = cy[1]; ax = cx[2]; ay = cy[2]; }
    }
    return {
      x: last.x + vx * dt + 0.5 * ax * dt * dt,
      y: last.y + vy * dt + 0.5 * ay * dt * dt,
      vx: vx + ax * dt,
      vy: vy + ay * dt,
      err: Math.min(200, 3 * this.tracker.o.gateMin + 0.3 * Math.hypot(vx, vy) * dt + 0.25 * Math.hypot(ax, ay) * dt * dt),
    };
  }

  // Does track tr, over its first samples, move as the ball of track C would
  // by then? (A ball that only happens to appear where C's ball was heading
  // moves another way.) null while tr has fewer than three samples.
  _movesAs(tr, C) {
    const P = tr.pts;
    if (P.length < 3) return null;
    const a = P[0], b = P[Math.min(P.length, 4) - 1];
    if (!(b.t > a.t)) return null;
    const vx = (b.x - a.x) / (b.t - a.t), vy = (b.y - a.y) / (b.t - a.t);
    const p = this._predict(C, (a.t + b.t) / 2);
    const sp = Math.hypot(p.vx, p.vy), s = Math.hypot(vx, vy);
    const cos = sp > 1 && s > 1 ? (vx * p.vx + vy * p.vy) / (sp * s) : 1;
    return Math.hypot(vx - p.vx, vy - p.vy) <= 0.5 * sp + 200 && cos >= 0.5;
  }

  // A track that starts where the ball of a track that lost it a moment
  // before (out of the frame, out of sight for a few frames, or a jump the
  // track could not follow) would be now: the same ball, taken up again.
  // Of the candidate tracks `list`, returns the one it continues, or null.
  _continues(tr, list) {
    const f = tr.first || tr.pts[0];
    let best = null, bestD = Infinity;
    for (const C of list) {
      if (C === tr || C.count < 3) continue;
      const end = C.pts[C.pts.length - 1].t;
      if (!(tr.born > end) || tr.born - end > 0.8) continue;
      const p = this._predict(C, tr.born);
      const d = Math.hypot(f.x - p.x, f.y - p.y);
      if (d <= p.err && d < bestD) { best = C; bestD = d; }
    }
    return best;
  }

  // tr continues the ball of C: it stays the ball it was (reported or not,
  // first seen where it was first seen, of the court next door or not).
  _inherit(tr, C) {
    tr.parent = C;
    C.child = tr;
    tr.bornPast = this._bornPast(C);
    if (C.claim) tr.claim = C.claim;
    if (C.foreign) tr.foreign = true;
    if (C.landed) tr.landed = true;
    if (C.serveLike && !tr.serveLike) { tr.serveLike = true; tr.serveT = C.serveT; }
  }

  // Do tracks a and b follow one ball (a stray blob beside the ball, or the
  // ball split in two)? At the moments both saw something, it was within a
  // few pixels.
  _together(a, b) {
    const lim = Math.max(8, 2 * this.tracker.o.gateMin);
    let n = 0, close = 0;
    for (const p of a.pts) {
      const q = b.pts.find((x) => Math.abs(x.t - p.t) < 1e-6);
      if (!q) continue;
      n++;
      if (Math.hypot(p.x - q.x, p.y - q.y) <= lim) close++;
    }
    return n >= 2 && close >= 0.75 * n;
  }

  // Reports ball `tr` (a call or a "not judged" at time tEvent): it and every
  // track following the same ball are claimed (one beside it, or one that
  // took the ball up from it before the report was made). at: the image
  // point of a call; another bounce close to it within the refractory time
  // is that same ball read again.
  _report(tEvent, tr, at = null) {
    const ball = { t: tEvent };
    if (tr) {
      tr.claim = ball;
      for (const o of this.tracker.tracks) if (o !== tr && !o.claim && this._together(o, tr)) o.claim = ball;
      for (let c = tr.child; c; c = c.child) if (!c.claim) c.claim = ball;
    }
    if (at) this.holds.push({ until: tEvent + this.tracker.o.refractory, x: at[0], y: at[1], ball });
    this.lastEventT = Math.max(this.lastEventT, tEvent);
  }

  // Is track tr a called ball hopping on from its bounce, picked up by a new
  // track long after its own track lost it (a lob's high hop coming back
  // into the frame, a hop passing close to the camera)? Seen high, or near
  // the camera, such a track cannot be told from a ball that came over the
  // net by where it was first seen. Its samples must fit a flight that left
  // one of the bounces called in the last unsure.hopping seconds at that
  // moment (refine.js hopFrom, as closely as the spin fit of _arcOf must),
  // no faster than the ball came in. (A track that lost its ball at its next
  // bounce ends with a sample or two after it: the fit may leave the last
  // two out.) In simulation such hops fit within a pixel, any other ball's
  // track 4 px or worse, and then 8-40 times faster than the ball came.
  // Returns that bounce (this.landings) or null.
  _hopOf(tr) {
    const U = this.mode.unsure, P = tr.pts;
    if (P.length < U.minSamples || !this.landings.length) return null;
    const lim = Math.max(SPIN_FIT_RMS, 1.6 * Math.SQRT2 * jitterOf(P));
    let best = null;
    for (const L of this.landings) {
      if (!(tr.born > L.t) || tr.born - L.t > U.hopping) continue;
      let fit = null;
      for (let k = 0; k <= 2 && P.length - k >= U.minSamples && !(fit && fit.rms <= lim); k++) {
        const f = hopFrom(this.calib.cam, L.B, L.t, k ? P.slice(0, P.length - k) : P);
        if (f && (!fit || f.rms < fit.rms)) fit = f;
      }
      if (!fit || fit.rms > lim || (best && fit.rms >= best.rms)) continue;
      if (Math.hypot(...fit.v) > (L.vin ? 1.1 * Math.hypot(...L.vin) + 2 : HOP_MAX)) continue;
      best = { L, rms: fit.rms };
    }
    return best ? best.L : null;
  }

  // Claims track tr for the called ball whose hop it follows (_hopOf).
  // Returns whether it did.
  _claimHop(tr) {
    const L = this._hopOf(tr);
    if (L) tr.claim = L.ball;
    return !!L;
  }

  // When this track's ball began to be followed: its own birth, or that of
  // the track it continues (see _inherit).
  _followedSince(tr) {
    let r = tr;
    for (let k = 0; r.parent && k < 100; k++) r = r.parent;
    return r.born;
  }

  // Takes a lost ball off the list. (Two readings of one frame can name the
  // same lost ball; the second must not take another ball off instead.)
  _dropLoss(L) {
    const i = this.losses.indexOf(L);
    if (i >= 0) this.losses.splice(i, 1);
  }

  // A lost ball (list entry with its track) that track tr can be: tr was
  // first seen after the loss, soon enough (within `within` seconds), close
  // to where the lost ball would be by then. The nearest one wins.
  _lostAs(list, tr, within) {
    const f = tr.first || tr.pts[0];
    let best = null, bestD = Infinity;
    for (const L of list) {
      const dt = tr.born - L.t;
      if (dt < -0.02 || dt > within) continue;
      const p = this._predict(L.tr, tr.born);
      const d = Math.hypot(f.x - p.x, f.y - p.y);
      if (d <= p.err && d < bestD && this._movesAs(tr, L.tr) !== false) { best = L; bestD = d; }
    }
    return best;
  }

  // Is this court point (outside the plausible region) beside the court,
  // where the court next door is?
  _beside(court) {
    const PL = this.mode.plausible;
    return court.u < PL.uMin - 1 || court.u > PL.uMax + 1;
  }

  // Could a bounce found here (outside the plausible region) be one of this
  // court's balls? Not one before the net (the hitter's own side), nor one
  // well beside the court (the court next door). One further long, or a
  // metre wider, was ours and is announced as not judged.
  _ownLane(court) {
    return court.v >= this.mode.plausible.vMin && !this._beside(court);
  }

  // Was the ball of a bounce beyond the judged zone's sidelines struck beside
  // the court, where the court next door is (mode.flags.fromBeside)? With the
  // doubles lines, balls of this court are judged up to 2 m beyond the
  // doubles sidelines, and the next court's doubles line can be 3 m from
  // ours: that court's wide balls land there too, and are its balls. A ball
  // beside one sideline can only be the next court's on that side, and came
  // from further out on that side. Where it was struck is taken where its
  // ground track, followed back from the bounce along the arc's velocity
  // there (arc: the proof of _arcOf), meets the hitter's baseline (as far
  // before the net as the far baseline is past it); it is that court's when
  // that point lies more than STRUCK_BESIDE (2 m) beyond the sideline it
  // landed beside. The track is straight: drag slows a ball, and gravity and
  // topspin bend it within its vertical plane. In simulation (ideal
  // detections, 0.5 px of noise, 30 and 60 fps, five spots), for hitters at
  // the baseline, that point came within 0.1 m of the racket for half of the
  // balls, within 0.3-0.6 m for 90 % and 3 m at worst (from the net side).
  // Wide balls of ours struck from up to 1 m outside our doubles line were
  // put at 7.15 m from the centre at most from the back-fence corner (7.54 m
  // once from the net side, of 20-25 balls per spot), and the next court's
  // put within 7.485 m were 6 of 153 of balls struck on its doubles line 3 m
  // from ours, 12 of 142 struck 0.5 m outside it, and 9 of 146 struck 1 m
  // outside a line 3.66 m away. (The edge of this court's lane, 8.5 m, let
  // most of those through.) Balls struck from 1.5 m outside our doubles line
  // were put beyond it 0-3 times in 17-25. From a hitter inside the
  // baseline the point lies further along the track than the racket: for a
  // ball from beside the court, further out on its own side, which errs
  // towards the next court (its net player's wide volleys: read nearer the
  // racket, where the flight followed back past its top was 1 m high, the
  // next court's balls struck 2-6 m inside its baseline 1 m outside its
  // doubles line 3 m from ours were called 10 times in 16 instead of 4);
  // for a ball struck across the court, beyond the other sideline, which
  // tells nothing about the side it landed on. (When either side counted,
  // our wide cross-court balls struck from inside the baseline passed in
  // silence: near our doubles sideline most of them from 3-4 m inside it,
  // near our singles sideline most from 5 m, and all from 6 m.)
  _struckBeside(court, arc) {
    const Z = this.mode.zone;
    if (court.u >= Z.uMin && court.u <= Z.uMax) return false;
    const [vu, vv] = arc.v;
    if (!(vv > 0)) return false;
    const u = court.u - (vu / vv) * (court.v + Z.vMax);
    return court.u < Z.uMin ? u < Z.uMin - STRUCK_BESIDE : u > Z.uMax + STRUCK_BESIDE;
  }

  // process() with several balls in play, from the tracker's bounces of this
  // frame (time t) on. Returns the events.
  _perBall(t, bounces) {
    const mode = this.mode, U = mode.unsure, PL = mode.plausible;
    // (every event says which practice it belongs to; a stroke one also
    // which lines its ball was judged on)
    const tag = mode.lines ? { mode: mode.key, lines: mode.lines } : { mode: mode.key };
    const events = [];
    this.holds = this.holds.filter((h) => t < h.until);
    this.landings = this.landings.filter((L) => t - L.t <= U.hopping + this.tracker.o.keep);
    // A ball taken up again by a new track (a lob's high hop coming back
    // into the frame, a ball out of sight for a few frames) stays the ball
    // it was: reported or not, first seen where it was first seen (a
    // machine's feed caught again over the hitter's side is still a feed),
    // of the court next door or not.
    // (A new track can also start a frame or two before the old one gives
    // up the ball: tracks that end now are matched with the young ones.
    // Every track that ended counts, also one that gave a bounce, which the
    // tracker does not hand on.)
    const live = new Set(this.tracker.tracks), gone = [];
    for (const C of this.live) if (!live.has(C)) gone.push(C);
    this.live = live;
    this.recent = this.recent.filter((C) => t - C.pts[C.pts.length - 1].t <= 1.0);
    this.recent.push(...gone);
    // (Decided once the new track has moved a little: it must also move as
    // that ball would, not only appear where it was heading.)
    for (const tr of this.tracker.tracks) {
      if (tr.parent || t - tr.born > 0.8) continue;
      if (!tr.cand) tr.cand = this._continues(tr, tr.born === t ? this.recent : gone);
      if (!tr.cand) continue;
      const same = this._movesAs(tr, tr.cand);
      if (same) this._inherit(tr, tr.cand);
      else if (same === false) tr.cand = null;
    }
    // A ball lost while still high, and now a ball appears low over this
    // side of the net where that one could have come down: it did come down
    // here, and will not be judged unless its bounce still turns up.
    // (Not when its own ball has been taken up again by a new track.)
    this.highs = this.highs.filter((h) => t - h.t <= U.rejoin && !this._claimed(h.tr) && !h.tr.child);
    for (const tr of this.tracker.tracks) {
      if (!this.highs.length) break;
      // (low over this court: a ball coming down on the court next door is not ours)
      if (tr.born !== t || !this._pastNet(tr.first.x, tr.first.y)) continue;
      const h = this._lostAs(this.highs, tr, U.rejoin);
      if (!h) continue;
      this.highs.splice(this.highs.indexOf(h), 1);
      this.losses.push({ t: h.t, due: t + U.delay, why: 'rejoin', tr: h.tr, also: tr });
    }
    const calls = [], unjudged = [];
    for (const b of bounces) {
      const tr = b.track;
      // The ball just reported, read again (by its own track or another one
      // following it, at the same spot): no new ball.
      // (a track reading it again follows that ball: it is claimed too)
      // (The same bounce, so at the same moment, give or take the gap
      // between the samples around this kink: a later ball landing near the
      // same spot within the refractory time - a drive bouncing half a
      // second after a lob - is a ball of its own. Later bounces of the
      // reported ball are its claimed tracks' and fail the arc proof.)
      const slack = 0.15 + (b.post[0].t - b.pre[b.pre.length - 1].t);
      const held = this.holds.find((h) => b.t < h.until && Math.abs(b.t - h.ball.t) < slack && Math.hypot(b.x - h.x, b.y - h.y) < 3 * this.tracker.o.gateMin);
      if ((tr.claim && b.t - tr.claim.t < this.tracker.o.refractory) || held) { if (held && !tr.claim) tr.claim = held.ball; tr.landT = b.t; continue; }
      // A bounce well beside the court or before the net (the court next
      // door, the hitter's side) is no ball of this court, whatever the
      // flight fit would say: it moves a point by less than a metre. So the
      // fit, the costliest work a frame can bring, is left out for it.
      const rough = this.imageToCourt(b.x, b.y);
      if (rough.u < PL.uMin - 2 || rough.u > PL.uMax + 2 || rough.v < PL.vMin - 1) { tr.foreign = true; tr.done = false; continue; }
      const loc = this._locate(b);
      const { flat, court, method, fit3d, zVertex } = loc;
      let { mark } = loc;
      const ok = court.u >= PL.uMin && court.u <= PL.uMax && court.v >= PL.vMin && court.v <= PL.vMax;
      const lane = ok || this._ownLane(court);
      const landedBefore = !!tr.landed;
      if (lane) { tr.landed = true; tr.landT = b.t; }
      // (a bounce further long than the plausible region is still followed
      // back: a reported ball's high second hop must not count as a ball
      // whose first bounce was missed)
      const { tb, arc, proof } = this._arcOf(tr, lane, flat, fit3d, zVertex, b.t);
      // (called only when even the shortest arc began before unsure.arcFrom:
      // a hop from a bounce just behind the net that went unseen must not
      // pass for a ball that came over it)
      const fromFar = !!proof && court.v - proof.near < U.arcFrom;
      if (arc && arc.far <= 0) tr.foreign = true;
      // (a ball that landed beyond the sidelines, struck on the court next
      // door: that court's, called never and not announced either)
      if (mode.flags.fromBeside && proof && this._struckBeside(court, proof)) { tr.foreign = true; tr.done = false; continue; }
      // a ball lost a moment ago, picked up again by this track
      const lost = this._lostAs(this.losses, tr, U.sameBall);
      const own = !!lost || (!tr.foreign && !this._bornPast(tr));
      const possible = !!arc && court.v - arc.far < U.pastNet && arc.fwd > 1;
      const onward = !arc || arc.near > 0;
      // (a bounce whose arc clearly began on this side, soon after a report:
      // a reported ball hopping on, picked up by some other track. Not when
      // this track was following its ball before that arc can have begun:
      // that ball came over the net, its first bounce went unseen, and it has
      // not been reported. The arc lasted at most far / fwd: drag slows a
      // ball along the court all through a hop, so it lands at its slowest.)
      const arcT = arc && arc.fwd > 0.5 ? 1.1 * arc.far / arc.fwd : Infinity;
      const hopping = !!arc && court.v - arc.far > U.pastNet && tb - this.lastEventT < U.hopping && !(this._followedSince(tr) < tb - arcT);
      const claimed = this._claimed(tr);
      const wasBall = !claimed && own && !hopping && (possible || ((!!tr.serveLike || !!lost) && onward));
      // (hop: a ball whose first bounce is not shown to lie here may be a
      // called ball hopping on, _hopOf)
      const unjudge = (hop = false) => unjudged.push({ t: b.t, tr, lost, hop });
      const reject = (keepOpen) => { if (wasBall) unjudge(true); else if (keepOpen) tr.done = false; };
      // (a bounce beside the court is a ball of the court next door, one
      // before the net a ball on the hitter's side, a machine's feed:
      // whatever these do later, they are no balls of this court)
      if (!ok) { if (lane) reject(true); else { tr.foreign = true; tr.done = false; } continue; }
      if (landedBefore || !fromFar) { reject(false); continue; }
      const after = b.post[b.post.length - 1].t - b.post[0].t;
      if ((!fit3d && (b.post.length < 3 || after < 0.045 || b.t - b.born > U.flatAge)) || b.loose) { if (!claimed) unjudge(); continue; }
      if (!mark) mark = nominalMark(court.u, court.v, mode.bounce);
      const call = mode.judge(mark, court);
      if (method === '2d') call.near = Math.abs(call.gap) < 2 * mode.nearBand;
      const { track, ...rest } = b;
      calls.push({ e: { type: 'bounce', ...rest, ...tag, court, flat, method, fit3d, mark, zVertex, call }, tr, lost });
    }
    // Two tracks can follow one ball (a stray blob beside it): calls on
    // spots close together in one frame are one ball, called once, from the
    // better-supported reading.
    const rank = (x) => (x.e.method === '3d' ? 0 : 1000) + (x.e.fit3d ? x.e.fit3d.rms : x.e.rms) - x.e.samples;
    calls.sort((p, q) => rank(p) - rank(q));
    const called = [];
    for (const x of calls) {
      const same = called.find((y) => Math.hypot(y.e.court.u - x.e.court.u, y.e.court.v - x.e.court.v) < 1.0);
      if (same) { x.tr.claim = x.tr.claim || same.tr.claim; continue; }
      called.push(x);
      events.push(x.e);
      this._report(x.e.t, x.tr, [x.e.x, x.e.y]);
      if (x.lost) this._dropLoss(x.lost);
      // where and when it hopped on from, as _arcOf followed its arc back
      const f = x.e.fit3d, z = x.e.zVertex;
      this.landings.push({ t: f ? f.t : x.e.t, B: f ? [f.u, f.v, z] : [x.e.flat.u, x.e.flat.v, z], vin: f ? f.v1 : null, ball: x.tr.claim });
    }
    // Balls that were followed but cannot be judged ("놓쳤어요"), once each.
    const flag = (tEvent, why, tr, also = null) => {
      events.push({ type: 'unsure', t: tEvent, why, ...tag });
      this._report(tEvent, tr);
      if (also) also.claim = tr.claim;
    };
    for (const u of unjudged) {
      if (this._claimed(u.tr) || (u.hop && this._claimHop(u.tr))) continue;
      if (u.lost) this._dropLoss(u.lost);
      flag(u.t, 'bounce', u.tr);
    }
    // A ball whose track ended without a bounce: remember it for a moment
    // (it may be picked up again in time for its bounce to be found); or a
    // ball lost while still high: stopped by the net, or over the court and
    // out of sight.
    // (Not a track whose ball has bounced on this court already: that bounce
    // was dealt with; nor a called ball hopping on, _hopOf.)
    for (const tr of this.tracker.ended) {
      if (this._claimed(tr) || tr.foreign || tr.landed) continue;
      const tEnd = tr.pts[tr.pts.length - 1].t;
      const lost = tr.serveLike || this._serveLike(tr), high = !lost && this._approach(tr);
      if ((lost || high) && this._claimHop(tr)) continue;
      if (lost) this.losses.push({ t: tEnd, due: t + U.delay, tr });
      else if (high) this.highs.push({ t: tEnd, tr });
    }
    // ... announced after a short wait. Only a track from around the moment
    // of the loss can be that ball; the next ball must not hold it back.
    // (Dropped once that ball has been reported, or taken up again by a new
    // track, which then speaks for it.)
    for (const L of [...this.losses]) {
      if (this._claimed(L.tr) || L.tr.child) { this._dropLoss(L); continue; }
      if (t >= L.due && (t >= L.t + U.wait || !this.tracker.busy(L.t + 0.5))) {
        this._dropLoss(L);
        flag(L.t, L.why || 'lost', L.tr, L.also);
      }
    }
    // A ball still followed long after it came down over the court: its
    // bounce was not recognised.
    for (const tr of this.tracker.tracks) {
      if (tr.done || !tr.serveLike || tr.foreign || tr.landed || this._claimed(tr)) continue;
      if (t - tr.serveT > Math.max(U.overdue, 20 * this.tracker.period)) {
        tr.done = true;
        if (!this._claimHop(tr)) flag(tr.serveT, 'overdue', tr);
      }
    }
    return events;
  }
}

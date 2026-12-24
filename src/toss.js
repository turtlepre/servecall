// TossPipeline: serve toss analysis from one phone beside the server
// ([토스] mode, phase C). The contract the app codes against is spec E6; this
// file implements it on top of the toss detector (tossdet.js), the toss
// tracker (tosstrack.js), the fits (tossfit.js) and the calibration and
// measurement (tossmeasure.js).
//
// Units: m, s, deg. Image points are full-frame px of the picture as
// displayed. Court axes: Z up from the ground at the serving spot; Y + into
// the court from the centre of the white baseline. Times are the frame times
// passed to process() (untrusted ones through this.clock). The engine never
// touches the DOM or storage and never reads a clock.
//
// The set-up pose. Everything kept from a set-up (the line, the drops, the
// beliefs, the flights' rolls) is in the camera pose of that set-up. When the
// motion sensor reports a tilt since (PoseTracker, Δ), each frame's points
// are de-rotated into that pose before tracking: x_setup =
// rect(beliefs).from(rect(beliefs + Δ).to(x)). The Δ in use changes only on
// frames where no toss is being followed or settled, so a track is
// de-rotated with one Δ; a track during which the readings moved is not
// measured ('fit').

import { FrameClock } from './timing.js';
import { TossDetector } from './tossdet.js';
import { TossTracker, TOSS_TRACK } from './tosstrack.js';
import { focalFor, rectifier, apexOf } from './tossfit.js';
import { TossCalib, PoseTracker, measureFlight, flightRoll, dropData, dropHeight, oneTapLine, TOSS_MEASURE } from './tossmeasure.js';
import { snapSideLine } from './snap.js';

const OUT_LONG = 640; // the processing size's long side
const KINDS = { contact: 'hit', catch: 'catch', drop: 'drop', unknown: 'unknown', lost: null };
// Ranges of whiteness for the baseline (snapSideLine's `white`): for its shaded
// parts under a blue sky; for a pale court.
const WHITE = Object.freeze([[0.5, 0.75], [0.7, 1]]);
const WATCH = Object.freeze({ every: 2, near: 40, shift: 4, agree: 3, follow: 12, tint: 0.15, drift: 0.05, bright: 0.1 }); // s, px at 1280, shares of blue over red, of its brightness beyond the court's
const UNSEEN = Object.freeze({ looks: 6, for: 12, back: 3, again: 300 }); // looks and s without the line, looks with it, s between two notices

// Do two looks (snapSideLine) find one line? In even light its brightness and
// its whiteness put it up to a tenth of its width apart, at either end.
const sameLine = (p, q) => ['a', 'b'].every((e, k) => Math.hypot(p[e][0] - q[e][0], p[e][1] - q[e][1]) < 0.15 * Math.max(4, q.width[k]));

export class TossPipeline {
  constructor({ fps = 60, view = 'side', cam = 0 } = {}) {
    this.fps = fps; this.view = view; this.cam = cam;
    this.clock = new FrameClock();
    this.detector = new TossDetector();
    this.pose = new PoseTracker();
    this.stride = 1;
    this.cal = null;
    this.nextId = 1;
    this.tracker = null;
    // Tests only (not part of the contract): when set, called with each
    // flight's measurement (measureFlight's result, its fit included) and the
    // tracker's hand-off, before the serve event is made.
    this.onMeasure = null;
    this._clearRun();
  }

  // What resetState forgets (and setup, with more).
  _clearRun() {
    this.lastT = undefined;
    this.pending = [];
    this.frameNo = 0;
    this.lastCheck = -Infinity;
    this.watchPend = null;
    this.watchLost = null;
    this.dts = [];
    this.period = 1 / this.fps;
    if (this.tracker) this.tracker.reset();
  }

  // ---- set-up ---------------------------------------------------------------------

  setup({ W, H, frame = null, taps, courtSide = 1, lensHeight = null, sensor = null, hfov = null, prior = null } = {}) {
    const fail = (why) => ({ ok: false, line: null, from: null, need: null, why });
    if (!taps || !taps.length || taps.some((p) => !(p.x >= 0 && p.x <= W && p.y >= 0 && p.y <= H))) return fail('offPicture');
    if (frame && Math.abs((frame.w / frame.h) / (W / H) - 1) > 0.01) return fail('size');
    const f = focalFor(W, H, hfov ?? 67);
    const sens = sensor && Number.isFinite(sensor.pitch) && Number.isFinite(sensor.roll) ? { pitch: sensor.pitch, roll: sensor.roll } : null;
    const tap = [taps[0].x, taps[0].y];
    let line = null, from = null, need = null, why = null, look = null;
    if (taps.length >= 2) { line = [tap, [taps[1].x, taps[1].y]]; from = 'taps'; }
    else {
      const one = oneTapLine(f, W, H, tap, sens?.pitch ?? 0, sens?.roll ?? 0);
      if (frame) {
        const s = frame.w / W;
        const sn = this._snapSetup({ data: frame.rgba, width: frame.w, height: frame.h }, tap.map((v) => v * s), one, s);
        if (sn) { line = [sn.a.map((v) => v / s), sn.b.map((v) => v / s)]; from = 'snap'; look = { tint: sn.tint, width: sn.width.map((v) => v / s), white: sn.white ?? null, paint: sn.paint, bright: sn.bright[1] }; }
      }
      if (!line) { line = one; from = 'one-tap'; need = 'tap2'; why = 'noLine'; }
    }
    // A tap at the horizon or above it (the fence, the sky) is not on the
    // ground: nothing could be measured from it, so it is asked for again.
    const lev = rectifier({ f, cx: W / 2, cy: H / 2, pitch: sens?.pitch ?? 0, roll: sens?.roll ?? 0 });
    if ([tap, ...line].some((p) => !(lev.to(p[0], p[1])[1] - H / 2 > 0.5))) return fail('noLine');
    // a snapped line starts at the tap's foot on it
    this.cal = new TossCalib({ W, H, f, line, tap: from === 'snap' ? line[0] : tap, from, courtSide: courtSide >= 0 ? 1 : -1, sensor: sens, lensHeight: lensHeight || null, prior: lensHeight ? null : prior });
    this.W = W; this.H = H; this.f = f;
    this.pose.reset(sens);
    this.dUse = [0, 0];
    this.bumpRef = sens ? [sens.pitch, sens.roll] : null;
    this.bumpHold = null;
    this.stopped = false;
    this.watchFrom = from === 'snap';
    this.watchLook = look; // the line's own colour, widths, whiteness and brightness (_watch)
    this.unseen = { t: -Infinity, back: 0 }; // the last 'unseen', the looks to go before another (_lineLost)
    this.lastNowT = -Infinity;
    this.slowSince = this.stride === 2 ? -Infinity : null;
    this.sigmas = [];
    this.setupEvent = this.cal.ready ? { from: this.cal.hcFrom } : null;
    this.tracker = new TossTracker({ W, H, f, ground: this.cal.tap, courtSide: this.cal.courtSide, geo: { tail: (pts, q) => this._tailGeo(pts, q), offScale: (k) => this._offScale(k), refScale: () => this.cal.refScale() } });
    this.detector.reset();
    this._clearRun();
    return { ok: true, line: line.map((p) => ({ x: p[0], y: p[1] })), from, need, why };
  }

  // The set-up snap (E5): from the tap down the picture toward the camera
  // along the one-tap line's direction (or up when the tap is near the bottom),
  // that direction swept 20 deg each way when nothing is found. Up, at most to
  // the one-tap line's second point, half-way to the horizon: about there (twice
  // the tap's distance) the baseline ends, and a phone tilted up has its horizon
  // low in the picture. A line that ended above it would have no ground under it.
  _snapSetup(img, tapS, one, s) {
    const dx = one[0][0] - one[1][0], dy = one[0][1] - one[1][1], n = Math.hypot(dx, dy) || 1;
    const room = img.height - 4 - tapS[1];
    const len = room > 0.12 * img.height ? Math.min(room, 0.35 * img.height) : -Math.min(0.3 * img.height, n * s);
    const b = [tapS[0] + dx / n * len, tapS[1] + dy / n * len];
    // A finger can land 6 mm beside the line (60 px of a 720p picture), and a
    // low lens sees the line toward the phone about as wide as the window (0.7
    // m: 40 of 640 px): when nothing is found, one more look, in a wider one.
    // Without a line the player taps it twice, which costs the line watch and
    // some front/back (over 6 cm in one toss of ten, for a finger 0.8 mm off).
    const look = (r, white = null) => snapSideLine(img, tapS, b, { radius: r * Math.max(img.width, img.height) / OUT_LONG, sweep: 20, white });
    const found = look(20) ?? look(32);
    // The watch knows the line by its width, and judges each band by what lies
    // beside it (`width` at snapSideLine), so that is how it is measured. Between
    // a pale court and a dark ground the looks here make it up to 1.5 times as wide.
    const own = (line, white) => ({ ...line, width: (snapSideLine(img, line.a, line.b, { radius: 4 + Math.max(...line.width), width: line.width, within: 0.6, white }) ?? line).width });
    // In sun and shade brightness misleads: a strip of sun on the court is as
    // straight and as bright as the line, and the middle of a half-lit line is
    // drawn to its lit half (one simulated set-up in seven was 3-48 cm off).
    // Whiteness knows neither: where it puts the line elsewhere it has the word,
    // if what it finds is paint. A court without colour is as white as its lines;
    // there brightness alone finds them.
    //   A leg is half white too, and somebody may stand at the spot, where the
    // look runs up the picture in landscape or with the phone tilted up. A leg is
    // as wide at both ends and runs into the line when it stands close, so the
    // narrow windows come first, and what is found must widen toward the phone
    // about as fast as a line does (its vanishing point is 2 n s px up from the tap).
    // And there what brightness finds keeps the word if it is such a line itself.
    const least = found ? Math.max(0.3, Math.min(0.4, 1.5 * found.paint)) : 0.4, grow = len / (2 * n * s);
    const isLine = ({ paint, width: [w0, w1] }) => { const g = (w1 - w0) / w0 / grow; return paint > least && g > 0.5 && g < 1.6; };
    const keep = len < 0 && found && isLine(found);
    for (const r of [20, 32]) for (const white of WHITE) {
      const line = look(r, white);
      if (!line || !isLine(line)) continue;
      const same = found && sameLine(found, line);
      if (same || !keep) return { ...(same ? own(found) : own(line, white)), white, paint: line.paint, bright: line.bright };
    }
    return found && own(found);
  }

  setSensor(sensor) {
    if (!sensor || !Number.isFinite(sensor.pitch) || !Number.isFinite(sensor.roll) || !this.cal) return;
    const t = this.lastT ?? -Infinity;
    const was = this.pose.add(sensor, t);
    if (was === 'ref') { this.bumpRef = [sensor.pitch, sensor.roll]; return; }
    // a held change of more than 1 deg from the bump reference re-arms the first-drop rule
    const v = [sensor.pitch, sensor.roll];
    if (this.bumpRef && Math.max(Math.abs(v[0] - this.bumpRef[0]), Math.abs(v[1] - this.bumpRef[1])) > 1) {
      // (t: the frame time it counts from, null until the next reading with one;
      // held: the seconds it had before the times last jumped)
      const h = this.bumpHold ??= { t: null, held: 0 };
      if (h.t === null) h.t = this.lastT ?? null;
      else if (h.held + t - h.t >= 2 - 1e-6) { this.cal.rearm(); this.bumpRef = v; this.bumpHold = null; }
    } else this.bumpHold = null;
  }

  setCourtSide(courtSide) {
    if (this.cal) { this.cal.courtSide = courtSide >= 0 ? 1 : -1; this.tracker.courtSide = this.cal.courtSide; }
  }

  remeasureHeight() { if (this.cal) this.cal.rearm(); }

  resetState() {
    this._timesJumped();
    this.detector.reset();
    this.clock.reset();
    this._clearRun();
  }

  // The frame times go on somewhere else (another clock, a reopened camera, a
  // seek), and those before do not compare with them. What is kept across the
  // jump counts as before every frame to come: the level's readings, the last
  // frame on the display clock, the start of the slow stride, the last 'unseen'.
  // A bump hold keeps the seconds it had.
  _timesJumped() {
    for (const e of this.pose.log) e.t = -Infinity;
    this.lastNowT = -Infinity;
    if (this.unseen) this.unseen.t = -Infinity;
    if (this.slowSince !== null) this.slowSince = -Infinity;
    const h = this.bumpHold;
    if (h && h.t !== null) { h.held += this.lastT - h.t; h.t = null; }
  }

  setStride(stride) {
    const s = stride === 2 ? 2 : 1;
    if (s === 2 && this.stride !== 2) this.slowSince = this.lastT ?? -Infinity;
    if (s === 1) this.slowSince = null;
    this.stride = s;
  }

  get calib() {
    const c = this.cal;
    if (!c) return null;
    const W = this.W, H = this.H, L = Math.max(W, H);
    const outW = Math.round(W * OUT_LONG / L), outH = Math.round(H * OUT_LONG / L);
    const cur = this._toCurrent(this.dUse);
    const xy = (p) => { const q = cur(p[0], p[1]); return { x: q[0], y: q[1] }; };
    const m = c.marks();
    return {
      roi: { x: 0, y: 0, w: W, h: H, outW, outH },
      // (hcDoubt: this height may be far off, tossmeasure.js; not in E6's list)
      W, H, ready: c.ready, Hc: c.Hc, sdHc: c.sdHc, hcFrom: c.hcFrom, hcDoubt: c.hcDoubt,
      pitch: c.pitch + this.dUse[0], pitchFrom: c.pitchFrom, roll: c.roll + this.dUse[1], rollFrom: c.rollFrom,
      courtSide: c.courtSide, line: c.line.map(xy), from: c.from,
      marks: {
        base: m.base.map(xy),
        ground: m.ground ? m.ground.map(xy) : null,
        ticks: m.ticks.map((k) => ({ h: k.h, y: xy(k.p).y })),
        top36: m.top36 ? xy(m.top36).y : null,
      },
    };
  }

  // ---- pose -------------------------------------------------------------------------

  // Set-up pose px -> the current picture under the tilt d, and back.
  _toCurrent(d) {
    const c = this.cal;
    if (!d[0] && !d[1]) return (x, y) => [x, y];
    const a = c.rect(), b = c.rect(c.pitch + d[0], c.roll + d[1]);
    return (x, y) => { const q = a.to(x, y); return b.from(q[0], q[1]); };
  }

  _toSetup(d) {
    const c = this.cal;
    if (!d[0] && !d[1]) return (x, y) => [x, y];
    const a = c.rect(), b = c.rect(c.pitch + d[0], c.roll + d[1]);
    return (x, y) => { const q = b.to(x, y); return a.from(q[0], q[1]); };
  }

  // Is a tail's scale (px/m) outside the measurement's scale gate? A ball on
  // the next court, or far along the line: measured 'sideways' at best, so the
  // tracker may leave it for a toss in the server's plane. False until Hc is
  // known. (Hc: the camera height to go by, the one in use unless given.)
  _offScale(k, Hc = this.cal.Hc) {
    const sRef = this.cal.refScale(Hc);
    return sRef !== null && k > 0 && (k < TOSS_MEASURE.scaleLo * sRef || k > TOSS_MEASURE.scaleHi * sRef);
  }

  // Is a drop (h: its dropHeight) away from the serving spot? A ball far along
  // the line, its scale outside the measurement's gate at the bounce or at the
  // apex (a lob from the next court), or one whose apex was far in front of or
  // behind the baseline, by the drop's own flight (the gate's estimate rests on
  // the short tail at the gate, whose scale, and so depth, can be a third off).
  // That goes by the camera height in use. While the first-drop rule is armed
  // that height was typed, or kept from the last set-up, or the phone was
  // bumped since: it can be far off, and this drop is there to replace it
  // whatever the difference (E5). So the drop is away only when the height it
  // gives itself says so too (that comes to the row it bounced on against the
  // tapped row: how far away it landed, whatever the height).
  _awayDrop(h) {
    const c = this.cal, apx = apexOf(h.fit);
    const away = (Hc) => {
      if (this._offScale(h.vertex.sc, Hc) || (apx && this._offScale(apx.sc, Hc))) return true;
      const fb = apx ? c.frontBack([apx.U, apx.V, c.f / apx.sc], Hc) : null;
      return fb !== null && Math.abs(fb) > TOSS_MEASURE.far;
    };
    return away(c.Hc) && !(c.armed && !away(h.Hc));
  }

  // The tracker's gate geometry for a free tail (E3): heights and front/back
  // from Hc and the tail's own scale in the rectified picture once Hc is known,
  // else from the tap's ground row and the line. While the Hc in use may be far
  // off, the latter too (`alt`; its lens: the camera height that would put the
  // tail at the tapped spot).
  _tailGeo(pts) {
    const c = this.cal, rc = c.rect();
    const rp = pts.map((p) => { const q = rc.to(p.x, p.y); return { t: p.t, x: q[0], y: q[1] }; });
    if (rp.length < 4) return null;
    // the scale from the tail's gravity in the rectified picture
    let sw = 0, st = 0;
    for (const p of rp) { sw++; st += p.t; }
    const tm = st / sw;
    let a00 = 0, a01 = 0, a02 = 0, a11 = 0, a12 = 0, a22 = 0, b0 = 0, b1 = 0, b2 = 0, e0 = 0, e1 = 0, e2 = 0;
    for (const p of rp) {
      const s = p.t - tm, s2 = s * s;
      a00 += 1; a01 += s; a02 += s2; a11 += s2; a12 += s2 * s; a22 += s2 * s2;
      b0 += p.y; b1 += s * p.y; b2 += s2 * p.y; e0 += p.x; e1 += s * p.x; e2 += s2 * p.x;
    }
    const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const A = [[a00, a01, a02], [a01, a11, a12], [a02, a12, a22]], D = det3(A);
    if (!D) return null;
    const c2 = (b) => det3([[A[0][0], A[0][1], b[0]], [A[1][0], A[1][1], b[1]], [A[2][0], A[2][1], b[2]]]) / D;
    const ay = 2 * c2([b0, b1, b2]), ax = 2 * c2([e0, e1, e2]);
    const k = Math.hypot(ax, ay) / 9.81;
    if (!(k > 0)) return null;
    const conv = (x, y) => rc.to(x, y);
    const [gx, gy] = conv(c.tap[0], c.tap[1]);
    // kk: a better scale for the same ball when the caller has one (the tail at
    // the gate is short and its gravity rough)
    const tap = { k, lens: (gy - c.cy) / k, z: (x, y, kk = k) => (gy - conv(x, y)[1]) / kk, fb: (x, y) => c.courtSide * (conv(x, y)[0] - gx) / k };
    if (c.Hc === null) return tap;
    return {
      k, alt: c.hcDoubt ? tap : null,
      z: (x, y, kk = k) => c.Hc - (conv(x, y)[1] - c.cy) / kk,
      fb: (x, y) => { const q = conv(x, y); const fbv = c.frontBack([(q[0] - c.cx) / k, (q[1] - c.cy) / k, c.f / k]); return fbv ?? 0; },
    };
  }

  // ---- frames -----------------------------------------------------------------------

  process(tRaw, rgba, w, h, { trusted = false, clock = null } = {}) {
    if (!this.cal) return { events: [], cands: [] };
    const t = trusted ? tRaw : this.clock.map(tRaw);
    if (t === null || t === undefined) return { events: [], cands: [] };
    this.frameNo++;
    if (this.stride === 2 && this.frameNo % 2 === 0) return { events: [], cands: [] };
    const events = [];
    if (this.lastT !== undefined && t < this.lastT) { this._timesJumped(); this.tracker.reset(); this.pending = []; this.detector.reset(); this.lastCheck = -Infinity; this.watchPend = null; this.watchLost = null; }
    if (this.lastT !== undefined && t > this.lastT && t - this.lastT < 0.5) {
      this.dts.push(t - this.lastT);
      if (this.dts.length > 15) this.dts.shift();
      const s = [...this.dts].sort((a, b) => a - b);
      this.period = s[s.length >> 1];
    }
    if (this.setupEvent) { events.push(this._calibEvent(t, { ok: true, from: this.setupEvent.from, prev: null, why: null })); this.setupEvent = null; }
    if (clock === 'now') this.lastNowT = t;
    if (this.stride === 2 && this.slowSince === null) this.slowSince = t;
    // the tilt in use changes only between tosses
    if (!this.tracker.busy(t)) this.dUse = this.pose.delta.slice();
    const raw = this.detector.process(rgba, w, h, t) || [];
    const big = this.detector.big || [];
    const sx = this.W / w, sy = this.H / h;
    const toS = this._toSetup(this.dUse);
    const cands = raw.map((cd) => ({ ...cd, x: cd.x * sx, y: cd.y * sy, r: (cd.r ?? 0) * sx }));
    const cs = cands.map((cd) => { const q = toS(cd.x, cd.y); return { ...cd, x: q[0], y: q[1] }; });
    const bs = big.map((b) => {
      const q0 = toS(b.x0 * sx, b.y0 * sy), q1 = toS(b.x1 * sx, b.y1 * sy);
      return { x0: Math.min(q0[0], q1[0]), y0: Math.min(q0[1], q1[1]), x1: Math.max(q0[0], q1[0]), y1: Math.max(q0[1], q1[1]) };
    });
    const outs = this.tracker.update(t, cs, bs);
    for (const o of outs) { this._pend(o, t); this._settle(o, t); }
    if (rgba) this._watch(t, rgba, w, h, events);
    this.lastT = t;
    this._decideDue(t, events);
    return { events, cands: cands.map((cd) => ({ x: cd.x, y: cd.y, r: cd.r })) };
  }

  // A tracker hand-off waits for its decision (0.3-1.0 s after the end, and the
  // first sensor reading after its last frame, at most 1.0 s).
  _pend(res, t) {
    const pts = res.pts;
    const t0 = pts[0].t;
    let tLast = pts[pts.length - 1].t;
    for (const p of pts) tLast = Math.max(tLast, p.t);
    const tRef = res.tEnd ?? tLast;
    const ref = this.pose.before(t0);
    this.pending.push({
      res, t0, tLast, tRef, d: this.dUse.slice(), ref,
      tiltAtStart: !!(ref && ref.tilting), sAtStart: ref ? ref.s : 0.1,
      slow: this.slowSince !== null && this.slowSince <= tLast,
    });
  }

  // A drop away from the serving spot (a lob from the next court landing) is
  // not the player's ball: its rebound is no reason for the 1.5 s settle after
  // a drop (the rebound fix), which would miss a toss meanwhile. So the settle
  // is cut at the drop's end (its decision can take a second more). A drop
  // released from a hand ('kink') is the player's, wherever they stand (a spot
  // 3.5 m along the baseline is 'sideways'), and keeps the settle: its
  // rebound, judged in the server's plane by the gate's rough scale, would
  // otherwise start a second flight and a second event (E6). A lob has no hand
  // phase before its free flight, so its release is 'half'. So does a drop that
  // landed at the spot by its own height, while the height in use may be far
  // off (_awayDrop): 'sideways' is then that height's fault.
  _settle(res, t) {
    if (res.end !== 'drop' || !this.cal.ready) return;
    if (this.cal.armed) {
      const d = dropData(res), h = d && dropHeight(this.cal, d, this._sigma());
      if (h && h.Hc > 0.2 && h.Hc < 4 && !this._awayDrop(h)) return;
    }
    const m = measureFlight(this.cal, res, { sigma: this._sigma(), period: this.period, fps: 1 / (this.period || 1 / this.fps) });
    if ((m.why === 'sideways' || m.why === 'far') && !(m.release && m.release.how === 'kink')) this.tracker.quietUntil = Math.min(this.tracker.quietUntil, t);
  }

  _decideDue(t, events) {
    // (without readings from setSensor nothing waits for one)
    const readings = this.pose.log.some((e) => !e.setup);
    while (this.pending.length) {
      const p = this.pending[0];
      if (t < p.tRef + 0.3) break;
      const gotReading = this.pose.log.some((e) => e.t >= p.tLast);
      if (readings && !gotReading && t < Math.min(p.tLast, p.tRef) + 1.0) break;
      this.pending.shift();
      this._decide(p, t, events);
    }
  }

  // Did the readings move during this track (E5 de-rotation)?
  _poseMoved(p) {
    if (p.tiltAtStart) return true;
    if (!p.ref) return false;
    const lim = Math.max(0.3, 4 * p.sAtStart);
    for (const e of this.pose.log) {
      if (e.t < p.t0) continue;
      if (Math.abs(e.v[0] - p.ref.v[0]) > lim || Math.abs(e.v[1] - p.ref.v[1]) > lim) return true;
    }
    return false;
  }

  _sigma() {
    const c = this.cal, base = 0.5 * c.px;
    if (this.sigmas.length < 3) return base;
    const s = [...this.sigmas].sort((a, b) => a - b);
    return Math.max(0.2 * c.px, Math.min(2 * c.px, s[s.length >> 1]));
  }

  _decide(p, t, events) {
    const c = this.cal, res = p.res;
    const kind = KINDS[res.end] ?? null;
    const clockNow = this.lastNowT >= p.t0 - 1e-9;
    const moved = this.stopped;
    const poseMoved = this._poseMoved(p);
    const fps = 1 / (this.period || 1 / this.fps);
    const sigma = this._sigma();
    const flagsExtra = [];
    if (this.watchPend) flagsExtra.push('moved');
    if (p.slow) flagsExtra.push('slow');
    const unmeasured = (why, k = kind, apex = null) => events.push({
      type: 'toss-unmeasured', t, id: this.nextId++, view: this.view, cam: this.cam, why, kind: k,
      apex: apex ? { Z: apex.Z, Y: apex.Y } : null, debug: this._debug(res, p.d, null),
    });
    if (clockNow) return unmeasured('clock');
    if (moved) return unmeasured('moved');
    // ---- a drop: the camera height first (its toss-calib comes before its serve event)
    if (res.end === 'drop') {
      const hcBefore = c.ready;
      this._calibrate(p, t, sigma, poseMoved, events);
      if (!hcBefore) return; // a drop while Hc is unknown gives only its toss-calib
    }
    if (!c.ready) return unmeasured('height');
    if (res.end === 'lost') return unmeasured(res.why === 'out' ? 'out' : 'hidden');
    if (poseMoved) return unmeasured('fit');
    // the roll from this flight's gravity (not for drops: _calibrate did it)
    let rollHat = null;
    if (res.end !== 'drop') {
      const free = res.pts.filter((q) => q.phase === 'free');
      const fp = free.filter((q) => q.t >= free[0].t + 0.03);
      const fr = flightRoll(c, fp, sigma);
      if (fr) {
        rollHat = fr.r;
        const a = c.addRoll(fr.r, fr.sd);
        if (a.jump) c.rearm();
        if (a.accepted) {
          // twice: again with the refined belief
          const fr2 = flightRoll(c, fp, sigma);
          if (fr2) { c.flights[c.flights.length - 1] = { r: fr2.r, sd: fr2.sd }; c._rollBelief(); rollHat = fr2.r; }
        }
      }
    }
    const m = measureFlight(c, res, { sigma, period: this.period, fps });
    if (this.onMeasure) this.onMeasure(m, res);
    // The gate judged the apex front/back on the early tail's scale, which
    // can be a third off: a flight whose whole fit puts its apex farther than
    // maxOff from the baseline is no serve after all (E3), and gives no event.
    if (m.why === 'far' && m.apex && m.apex.Y !== null && Math.abs(m.apex.Y) > TOSS_TRACK.maxOff) return;
    if (m.fit && m.ok) {
      this.sigmas.push(m.rms); if (this.sigmas.length > 15) this.sigmas.shift();
      // at the tapped spot by the Hc in use, as a server's tosses are
      if (Math.abs(c.refScale() / m.apex.sc - 1) <= TOSS_MEASURE.vouch) c.vouched = true;
    }
    let why = m.why;
    if (!why && rollHat !== null && Math.abs(rollHat - c.roll) > TOSS_MEASURE.maxRho) why = 'tilt';
    if (why) return unmeasured(why, kind, m.apex);
    const flags = [...m.flags, ...flagsExtra];
    if (res.quality.streak) flags.push('streak');
    if (res.yellowNear) flags.push('yellowNear');
    if (c.pitchFrom === 'assumed') flags.push('assumedLevel');
    const hit = kind === 'hit';
    const sd = { ...m.sd };
    if (!hit) { sd.contactZ = null; sd.contactY = null; sd.dt = null; }
    events.push({
      type: 'toss', t, id: this.nextId++, view: this.view, cam: this.cam, kind,
      apex: { t: m.apex.t, Z: m.apex.Z, Y: m.apex.Y },
      contact: hit && m.contact ? { t: m.contact.t, Z: m.contact.Z, Y: m.contact.Y, seen: m.contact.seen, from: m.contact.from } : null,
      dt: hit ? m.dt : null, fall: hit ? m.fall : null,
      release: m.release ? { t: m.release.t, Z: m.release.Z, Y: m.release.Y, how: m.release.how } : null,
      toss: m.toss, sd,
      quality: { fps: Math.round(fps * 10) / 10, n: m.n, rms: m.rms, flags },
      exitDir: hit ? res.exitDir : 0,
      debug: this._debug(res, p.d, m),
    });
  }

  // A drop's camera height (E5 Sources). Returns 'replaced' | 'used' | null.
  _calibrate(p, t, sigma, poseMoved, events) {
    const c = this.cal, res = p.res, M = TOSS_MEASURE;
    const armed = c.armed || !c.ready;
    const prevNow = () => (c.Hc === null ? null : { Hc: c.Hc, from: c.hcFrom });
    const fail = (why) => { if (armed) events.push(this._calibEvent(t, { ok: false, from: 'drop', prev: prevNow(), why })); return null; };
    if (poseMoved) return fail('fit');
    // before Hc is known the gate measured front/back from the tapped point
    // and the line, near enough at the spot the first drop is asked at
    const gate = res.gate || {};
    if (c.Hc === null && gate.fbA !== undefined && Math.abs(gate.fbA) > M.far) return fail('far');
    const d = dropData(res);
    if (!d) return fail('fit');
    // the roll from the drop's flight, twice, before its height
    const dp = d.pts.filter((q) => q.t >= d.pts[0].t + 0.03);
    const fr = flightRoll(c, dp, sigma);
    if (!fr) return fail('fit');
    const a = c.addRoll(fr.r, fr.sd);
    if (a.jump) c.rearm();
    // A drop off the belief by a jump that no second flight has confirmed yet
    // (a bump, or a stray flight) gives its height under its own roll: 'tilt'
    // is only for a gravity more than 3 deg off the vertical (E6). It is not
    // kept for the pitch solve, whose drops share the belief's pose.
    const own = !a.accepted;
    if (own) {
      if (Math.abs(fr.r - c.roll) > M.maxRho) return fail('tilt');
    } else {
      const fr2 = flightRoll(c, dp, sigma);
      if (fr2) { c.flights[c.flights.length - 1] = { r: fr2.r, sd: fr2.sd }; c._rollBelief(); }
      if (fr2 && Math.abs(fr2.r - c.roll) > M.maxRho) return fail('tilt');
    }
    const rollOf = () => (own ? fr.r : c.roll);
    let h = dropHeight(c, d, sigma, c.pitch, rollOf());
    if (!h || !(h.Hc > 0.2 && h.Hc < 4)) return fail('fit');
    // a ball that hardly comes up was caught low, not bounced: its height above
    // the court would be missing from Hc
    if (!(h.vertex.vOut[2] >= M.minRebound * -h.vertex.vIn[2])) return fail('fit');
    // (before Hc is known the gate's front/back above has to do)
    if (c.Hc !== null && this._awayDrop(h)) return fail('far');
    d.depth = h.depth;
    if (!own) c.drops.push(d);
    if (c.drops.length > 6) c.drops.shift();
    let why = null;
    // pitch from two drops at different depths: the solve, and the sensor's check
    const pd = own ? null : c.solvePitch(sigma);
    if (pd !== null) {
      c.dropPitch = pd;
      if (!c.sensor) { c.pitch = pd; c.pitchFrom = 'drops'; c._ground = null; }
      else if (Math.abs(pd - c.sensor.pitch) > M.disagree) { c.pitch = pd; c.pitchFrom = 'drops'; c.disagreed.pitch = true; c._ground = null; why = 'disagree'; }
      if (c.pitchFrom === 'drops') {
        h = dropHeight(c, d, sigma) || h;
        // the earlier drops' heights again with the solved pitch
        const vals = c.drops.map((x) => dropHeight(c, x, sigma)).filter(Boolean);
        if (vals.length && c.values.length && c.hcFrom !== 'entered' && c.hcFrom !== 'prior') {
          c.values = vals.slice(-c.values.length).map((v) => ({ Hc: v.Hc, sd: v.sd, from: 'drop' }));
          c._height('drop');
        }
      }
    }
    if (c.sensor && !c.disagreed.roll) {
      const off = (r) => Math.abs(r - c.sensor.roll) > M.disagree, fl = c.flightRoll();
      if (fl !== null && off(fl)) {
        if (own && !off(fr.r)) {
          // This drop agrees with the reading: the toss before it was off, not
          // the sensor (one hit at its apex shows only its way up, and can put
          // the roll 2 deg wrong). The belief starts again from the drop.
          c.flights = [c.pendingRoll]; c.pendingRoll = null; c._rollBelief();
        } else {
          c.disagreed.roll = true; c.rollFrom = 'flights'; c._rollBelief(); why = 'disagree';
          h = dropHeight(c, d, sigma, c.pitch, rollOf()) || h;
        }
      }
    }
    const wasArmed = armed;
    const r = c.addHeight(h.Hc, h.sd, 'drop');
    if (!r.used && !wasArmed && why === null) {
      // kept out (more than 5 cm off, waiting for a second): it still gave a value
      events.push(this._calibEvent(t, { ok: true, from: 'drop', prev: r.prev, why: null }));
      return 'used';
    }
    events.push(this._calibEvent(t, { ok: true, from: 'drop', prev: r.prev, why }));
    return r.replaced ? 'replaced' : 'used';
  }

  _calibEvent(t, { ok, from, prev, why }) {
    const c = this.cal;
    return {
      type: 'toss-calib', t, ok, Hc: c.Hc, sdHc: c.sdHc,
      pitch: c.pitch + this.dUse[0], pitchFrom: c.pitchFrom, roll: c.roll + this.dUse[1], rollFrom: c.rollFrom,
      from, n: c.n, prev, why,
    };
  }

  // Debug px of an event in the displayed picture: re-projected by the Δ the
  // track was de-rotated with.
  _debug(res, d, m) {
    const cur = this._toCurrent(d);
    const xy = (x, y) => { const q = cur(x, y); return { x: q[0], y: q[1] }; };
    const out = {
      pts: res.pts.map((q) => ({ t: q.t, ...xy(q.x, q.y), phase: q.phase })),
      curve: [], apexPx: null, contactPx: null, releasePx: null,
    };
    if (m && m.fit) {
      const rc = this.cal.rect();
      const back = (x, y) => { const q = rc.from(x, y); return xy(q[0], q[1]); };
      out.curve = m.curve(0.02).map((q) => xy(q[0], q[1]));
      if (m.apex) out.apexPx = back(m.apex.x, m.apex.y);
      if (m.contact) out.contactPx = back(m.contact.x, m.contact.y);
      if (m.release) out.releasePx = back(m.release.x, m.release.y);
    }
    return out;
  }

  // ---- the line watch (E5, Decision 15) --------------------------------------------

  _watch(t, rgba, w, h, events) {
    const c = this.cal;
    if (!this.watchFrom || this.stopped || this.tracker.busy(t)) return;
    if (t - this.lastCheck < WATCH.every) return;
    this.lastCheck = t;
    const s = w / this.W, k = Math.max(this.W, this.H) / 1280;
    const img = { data: rgba, width: w, height: h };
    const cur = this._toCurrent(this.dUse);
    const a = cur(c.line[0][0], c.line[0][1]).map((v) => v * s), b = cur(c.line[1][0], c.line[1][1]).map((v) => v * s);
    const toS = this._toSetup(this.dUse), near = { radius: WATCH.near * k * s };
    // the new line's x at the stored foot row, against the stored line's
    const yf = c.line[0][1];
    const xAt = (p, q) => (Math.abs(q[1] - p[1]) < 1e-6 ? p[0] : p[0] + (q[0] - p[0]) * (yf - p[1]) / (q[1] - p[1]));
    const { white, paint, bright } = this.watchLook;
    // how many times as bright as its darker side a line found elsewhere must be
    const least = Math.min(1 + WATCH.bright * (bright - 1), (1 - WATCH.bright) * bright);
    const at = (o) => {
      const sn = snapSideLine(img, a, b, o);
      if (!sn) return null;
      const na = toS(sn.a[0] / s, sn.a[1] / s), nb = toS(sn.b[0] / s, sn.b[1] / s);
      const shift = (xAt(na, nb) - xAt(c.line[0], c.line[1])) / k;
      return { sn, na, nb, shift, tint: sn.tint, still: Math.abs(shift) <= WATCH.shift };
    };
    // Sun and shade that wander over the line draw its brightness aside, as at
    // the set-up: where its whiteness finds it in place it has not moved, and
    // where that finds paint elsewhere it has moved there. Where that finds
    // neither, its brightness counts. (A black racket or post beside the leg that
    // hides the line is as colourless as the line, but darker than its darker side
    // or hardly brighter. The line stands out from the court by at least a tenth
    // of what it did at the set-up, even if the picture is washed out by now; an
    // old one that hardly stood out then, or was darker than the court, is still
    // nine tenths as bright. Over the whole picture whiteness alone is asked: that
    // look is the longest, and of 963 phones moved on courts of any colour and
    // light brightness would have told one a little sooner and none more.)
    const look = (o) => {
      const now = white && o.wide ? null : at(o);
      if (now?.still || !white) return now;
      const line = at({ ...o, white });
      return line && (line.still || (line.sn.paint > 0.5 * paint && line.sn.bright[0] > least && !(now && sameLine(now.sn, line.sn)))) ? line : now;
    };
    let now = look(near), whole = false;
    if (!now?.still) {
      // Moved or hidden. Where the line runs up the picture behind the server
      // (the tap near the bottom: landscape, a phone tilted up) the legs cover
      // it, and a leg beside it is a straight bright band as well: from here on
      // only bands of the line's own colour and width count.
      const own = { tint: [this.watchLook.tint, WATCH.tint], width: this.watchLook.width.map((v) => v * s) };
      now = look({ ...near, ...own });
      if (!now) { now = look({ wide: true, sweep: 20, ...own }); whole = !!now; }
      if (!now) { this._lineLost(t, events, false); return; } // the body or the shoes over the line
    }
    if (now.still) {
      this.watchPend = null;
      this.watchLost = null;
      if (this.unseen.back > 0) this.unseen.back--;
      // its colour follows the light, slowly: a leg may lie just in its place
      const own = this.watchLook, d = WATCH.drift * own.tint;
      own.tint += Math.min(d, Math.max(-d, now.tint - own.tint));
      return;
    }
    const { na, nb, shift } = now;
    if (this.watchPend && Math.abs(shift - this.watchPend.shift) <= WATCH.agree) {
      const big = whole || this.watchPend.whole || Math.abs(shift) > WATCH.follow;
      this.watchPend = null;
      this.watchLost = null;
      const prev = c.Hc === null ? null : { Hc: c.Hc, from: c.hcFrom };
      if (!big) {
        // follow: the new line (de-rotated into the set-up pose), from the foot on
        const fa = [xAt(na, nb), yf];
        c.line = [fa, nb]; c._ground = null;
        events.push(this._calibEvent(t, { ok: true, from: 'line', prev, why: 'moved' }));
      } else {
        this.stopped = true;
        events.push(this._calibEvent(t, { ok: false, from: 'line', prev, why: 'moved' }));
      }
      return;
    }
    this._lineLost(t, events, true);
    this.watchPend = { shift, whole, t };
  }

  // A look that did not find the line in its place: it found nothing, or a line
  // elsewhere that the look before did not see there. After a while of that the
  // phone may have moved and nobody knows, and every toss since would be told
  // front/back wrong: the app is to say so, once, until the line has been back in
  // its place. (elsewhere: the next look may yet confirm that line, and then the
  // phone has moved, which is said instead: this look counts from the next one on.)
  _lineLost(t, events, elsewhere) {
    const u = this.unseen, l = this.watchLost ??= { looks: 0, since: t };
    if (u.back > 0) u.back = UNSEEN.back; // in a row
    if (!elsewhere) l.looks++;
    if (l.looks >= UNSEEN.looks && t - l.since >= UNSEEN.for - 1e-6 && !u.back && t - u.t >= UNSEEN.again) {
      this.unseen = { t, back: UNSEEN.back };
      const c = this.cal;
      events.push(this._calibEvent(t, { ok: true, from: 'line', prev: c.Hc === null ? null : { Hc: c.Hc, from: c.hcFrom }, why: 'unseen' }));
    }
    if (elsewhere) l.looks++;
  }
}

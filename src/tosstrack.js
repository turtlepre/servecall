// The toss tracker ([토스] mode, phase C).
//
// Positions are full-frame picture px (in the set-up pose: the pipeline
// de-rotates them first), times in s. All candidates feed short tracks
// (nearest neighbour). A track that was just extended is tested for a FREE
// TAIL: its last points (at least minFree spanning minFreeTime) fit a
// quadratic within fitTol px with an acceleration down the picture (within
// downTol) whose size is gravity seen from 1.8-10 m. The tail grows
// backwards while each earlier point lies within max(addTol, 4 rms) of it.
// A free tail is a TOSS when it rose from the hand (rising at its first free
// point, that point at least minStart above the ground, an extrapolated apex
// at least minApex up and minRise above its start) with its apex within
// maxOff of the baseline front/back (1.5-3 m off is measured as 'far' by
// the pipeline; farther is not a serve). The longest tail wins.
//
// States: IDLE -> TOSS (followed on its own fit, bridging up to maxGap
// unseen, longer while above the picture) -> an END (contact seen or unseen,
// catch, drop with its bounce, unknown, lost) handed to measurement -> SETTLE
// (0.4 s, tracks cleared; 1.5 s after a drop with the tracks kept, so that a
// rebound is seen coming up from the ground and refused) -> IDLE.
//
// Heights and front/back for the gate come from `geo.tail(points)` (the
// pipeline: from Hc once it is known, with the tail's own scale in the
// rectified picture; before that from the tapped point's ground row, and from
// it as well (`alt`) while the Hc in use may be far off). Without a geo the
// tapped point's row is the ground, as in the prototype. While no toss has
// borne out the Hc in use, a flight that a faster fall goes over into is no
// toss either: a ball that bounced, by whatever height (_fromFall).

import { fitQuad, posAt, velAt, accOf } from './tossfit.js';

// px values are at a 1280 px long side and scale with the picture.
export const TOSS_TRACK = Object.freeze({
  gNear: 1.8, gFar: 10, // m: distances whose gravity a free tail may show
  downTol: 25, // deg from the picture's down
  fitTol: 1.5, // px rms per axis of a free tail
  addTol: 3.5, // px: an earlier point joins a tail within max(addTol, 4 rms)
  minFree: 5, minFreeTime: 0.13,
  minApex: 1.5, minRise: 0.3, minStart: 0.6, // m
  maxOff: 3.0, // m: apex front/back beyond this is not a serve
  maxLens: 1.8, // m: no camera stands higher: a ball that would need one to be at the tapped spot is farther away
  maxGap: 0.3, endWait: 0.12, topWait: 2.0,
  hitSpeed: 10, hitReach: 2.5, // m/s, m
  vMax: 14, maxTracks: 16,
  settle: 0.4, settleDrop: 1.5,
  rebound: 0.5, reboundWindow: 0.3, reboundSide: 0.2, reboundAbove: 0.3, // m, s, m, m: a tail that came up from the ground
  catchUp: 0.6, catchSide: 0.35, // m: where a slowed ball is a caught one
  catchTop: 2.6, // m: no hand catches a ball higher above the court
  catchAir: 0.5, // m: a dropped ball stopped higher above the court (by its prediction) was caught
  bounceUp: 0.4, // ... unless the height may be wrong and it comes up at this share of the fall's speed
  follow: 0.3, // s of points the prediction is fitted on
  trim: 0.05, // s: the start of a free tail left out of the gate (the hand)
  bounceAfter: 6, bounceWait: 0.35, // points (s) after a drop's bounce
  onRebound: 25, // px: a new track this near the way the last drop rebounded is that ball
  fallMin: 3, fallNear: 0.3, fallSlack: 0.02, // sightings, m, s: a ball seen coming down, and how near a flight it must meet that one
});

const DEG = Math.PI / 180;

export class TossTracker {
  // { W, H (full frame), f (px), ground: [x, y] (the tapped point), courtSide,
  //   geo (optional, see the top) }
  constructor({ W, H, f, ground = null, courtSide = 1, geo = null, ...o }) {
    this.cfg = { ...TOSS_TRACK, ...o };
    this.W = W; this.H = H; this.f = f;
    this.ground = ground; this.courtSide = courtSide;
    this.geo = geo;
    this.px = Math.max(W, H) / 1280;
    this.gMin = 9.81 * f / this.cfg.gFar; this.gMax = 9.81 * f / this.cfg.gNear;
    this.reset();
  }

  reset() {
    this.tracks = [];
    this.toss = null;
    this.nextId = 1;
    this.quietUntil = -Infinity;
    this.settleDrop = false;
    // where the last dropped ball was last seen { t, x, y, k, off (its scale outside the gate), way (its rebound's path) }
    this.dropEnd = null;
    this.lastT = undefined;
    this.period = 1 / 30;
    this.dts = [];
    this.bigHist = [];
    // how balls were coming down when they were lost, see fallsOf
    this.falls = [];
  }

  // Is a toss being followed, or are we settling after one?
  busy(t) { return !!(this.toss && !this.toss.done) || t < this.quietUntil; }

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

  // gravity in px/m of a quadratic, or 0 when it is not a free flight
  _gravity(f) {
    const [ax, ay] = accOf(f), a = Math.hypot(ax, ay);
    if (!(ay > 0) || Math.atan2(Math.abs(ax), ay) / DEG > this.cfg.downTol) return 0;
    if (a < this.gMin || a > this.gMax) return 0;
    return a / 9.81;
  }

  // The same for a flight that has its points: outside the distances a new
  // tail must show too (a lob 11-13 m away, whose fit is no gravity there).
  _kFit(f) {
    const [ax, ay] = accOf(f);
    return ay > 0 && Math.atan2(Math.abs(ax), ay) / DEG <= this.cfg.downTol ? Math.hypot(ax, ay) / 9.81 : 0;
  }

  // The free flight at the end of a track, or null.
  _freeTail(tr) {
    const c = this.cfg, P = tr.pts, n = P.length;
    if (n < c.minFree) return null;
    let i0 = n - c.minFree;
    while (i0 > 0 && P[n - 1].t - P[i0].t < c.minFreeTime) i0--;
    if (P[n - 1].t - P[i0].t < c.minFreeTime) return null;
    const tol = c.fitTol * this.px, add = c.addTol * this.px;
    let f = fitQuad(P, i0, n - 1, P[n - 1].t);
    if (!f || f.rms > tol || !this._gravity(f)) return null;
    while (i0 > 0) {
      const p = P[i0 - 1];
      // a free flight does not start on a ball-coloured region (a shirt)
      if (p.onBig) break;
      const q = posAt(f, p.t);
      if (Math.hypot(p.x - q[0], p.y - q[1]) > Math.max(add, 4 * f.rms)) break;
      const g = fitQuad(P, i0 - 1, n - 1, P[n - 1].t);
      if (!g || g.rms > tol) break;
      i0--; f = g;
    }
    return this._gravity(f) ? f : null;
  }

  // Geometry of a tail: { k (px/m), z(x, y) height (m), fb(x, y) front/back (m) }.
  _geo(tr, f) {
    if (this.geo) {
      const g = this.geo.tail(tr.pts.slice(f.i0, f.i1 + 1), f);
      if (g) return g;
    }
    const k = this._gravity(f);
    const [gx, gy] = this.ground || [this.W / 2, this.H];
    return { k, z: (x, y, kk = k) => (gy - y) / kk, fb: (x) => this.courtSide * (x - gx) / k };
  }

  // Is a free tail a toss? { ok, k, hA, h0, fbA, g, tA, apex, from (the first
  // point of the track that is the ball's) }
  _classify(tr, fIn) {
    const c = this.cfg, P = tr.pts, p0 = P[fIn.i0];
    // The first 13-46 ms of a free tail still ride the hand (geometry §3.3),
    // which pulls a short tail's gravity, and so every height, far off: the
    // gate is measured on the tail after its first trim s.
    let j0 = fIn.i0;
    while (j0 < fIn.i1 && P[j0].t < p0.t + c.trim) j0++;
    if (fIn.i1 - j0 + 1 < c.minFree || P[fIn.i1].t - P[j0].t < c.minFreeTime) return { ok: false };
    const f = fitQuad(P, j0, fIn.i1, P[fIn.i1].t);
    if (!f || !this._gravity(f)) return { ok: false };
    const g = this._geo(tr, f);
    if (!g || !(g.k > 0)) return { ok: false };
    const ay = f.y[2];
    if (!(ay > 0)) return { ok: false };
    const cl = this._judge(tr, fIn, f, j0, g);
    // While the camera height in use may be far off (typed 0.6 m too low, every
    // toss starts under minStart, or the hand at the hip seems a bounce), the
    // tail is judged by the tapped ground row too, as before a height is known:
    // else the drop that is to correct that height would go unheard, as would
    // the serves. Not a ball that only a very high camera could see at the
    // tapped spot: that row is no ground for it (a lob's rebound on the next
    // court would seem to start from a hand).
    const alt = !cl.ok && g.alt && g.alt.lens <= c.maxLens ? this._judge(tr, fIn, f, j0, g.alt) : null;
    const best = alt && alt.ok ? alt : cl;
    // By then neither height is sure to put a rebound's start near the court: a
    // ball that bounces hard 1.5-3 m farther away than the tapped spot starts a
    // hand's height above its row by the rough scale of a short tail, and any
    // rebound does under a height typed too high. How the ball came there tells.
    if (g.alt && best.ok && this._fromFall(tr, fIn.i0, f, g.k)) best.ok = false;
    return best;
  }

  // Did the ball come up from the court? A bounce takes speed: true when a ball
  // was seen coming down until at most reboundWindow before the flight f (tr
  // from its point i0 on) and its fall goes over into the flight, faster there
  // than the flight goes up. A hand that dips before a toss is far slower.
  _fromFall(tr, i0, f, k) {
    const c = this.cfg, P = tr.pts, near = c.fallNear * k, g = 2 * f.y[2];
    // the flight's first point can be before its tail's: a long rise bends away
    // from the one parabola
    let i = i0;
    while (i > 0) { const q = posAt(f, P[i - 1].t); if (Math.hypot(P[i - 1].x - q[0], P[i - 1].y - q[1]) > near) break; i--; }
    const t0 = P[i].t;
    return [...fallsOf(P, i, c.fallMin), ...this.falls].some((q) => {
      const dt = t0 - q.t;
      if (!(dt > 0 && dt <= c.reboundWindow)) return false;
      // under the same gravity they are at one height s after the last sighting
      const v = velAt(f, q.t)[1], s = (posAt(f, q.t)[1] - q.y) / (q.vy - v);
      return s >= -c.fallSlack && s <= dt + c.fallSlack
        && q.vy + g * s > -(v + g * s)
        && Math.abs(q.x + q.vx * s - posAt(f, q.t + s)[0]) <= near;
    });
  }

  // The same by the heights and the front/back of g (f: the tail's fit from
  // its point j0 on).
  _judge(tr, fIn, f, j0, g) {
    const c = this.cfg, P = tr.pts, p0 = P[fIn.i0];
    const tA = f.tref - f.y[1] / (2 * f.y[2]), a = posAt(f, tA);
    const hA = g.z(a[0], a[1]), h0 = g.z(p0.x, p0.y), fbA = g.fb(a[0], a[1]);
    const rising = velAt(f, p0.t)[1] < 0;
    let ok = rising && h0 >= c.minStart && hA >= c.minApex && hA - h0 >= c.minRise && Math.abs(fbA) <= c.maxOff;
    // The rebound of a dropped ball: a point near the ground just before the
    // tail, on the way the tail came (a ball that bounced comes up straight in
    // the picture's x). One off to the side is not the ball: at night specks
    // of noise along the server's legs chain into a short track that the ball
    // then joins. Nor did the ball bounce when a low point lies well above the
    // flight extended back: the track was down there already when a ball
    // coming up from the court was still far under it (the specks again, now
    // in the ball's way), or the ball rode a hand, slower than its flight. (A
    // ball on its way down to the bounce is above the flight extended back
    // too, but only as far above the court as that is below it.) The track
    // before the ball's own points is cut (`from`): the specks refused the
    // server's toss without a word, and would mislead the release.
    let from = 0;
    if (ok) {
      const wx = lineX(P, j0, fIn.i1), aside = (p) => Math.abs(p.x - wx(p.t)) > c.reboundSide * g.k;
      let low = -1; // the newest point near the ground
      for (let i = fIn.i0 - 1; i >= 0 && P[i].t >= p0.t - c.reboundWindow; i--) {
        const p = P[i], z = g.z(p.x, p.y);
        if (z >= c.rebound) continue;
        if (low < 0) {
          low = i;
          if (aside(p)) { from = i + 1; while (from < fIn.i0 && aside(P[from])) from++; break; }
          ok = false;
        }
        const q = posAt(f, p.t), zq = g.z(q[0], q[1]);
        if (z - zq > c.reboundAbove && !(zq < 0 && z >= -0.5 * zq)) { ok = true; from = low + 1; break; }
      }
    }
    return { ok, k: g.k, hA, h0, fbA, g, tA, apex: a, from };
  }

  // The prediction of the toss at time t: a quadratic on its last `follow` s.
  _predict(T, t) {
    const P = T.tr.pts, n = P.length, c = this.cfg;
    let i0 = n - 1;
    while (i0 > T.i0 && P[n - 1].t - P[i0 - 1].t <= c.follow) i0--;
    if (n - i0 >= 5) {
      const f = fitQuad(P, i0, n - 1, P[n - 1].t);
      if (f) return { q: posAt(f, t), v: velAt(f, t), rms: f.rms };
    }
    return { q: posAt(T.fit, t), v: velAt(T.fit, t), rms: T.fit.rms };
  }

  // big: the detector's too-big yellow blobs of this frame (full-frame px boxes).
  update(t, cands, big = []) {
    const prev = this.lastT;
    this._period(t);
    const c = this.cfg, px = this.px;
    const out = [];
    const used = new Set();
    this.bigHist.push({ t, big });
    while (this.bigHist.length && this.bigHist[0].t < t - 1.5) this.bigHist.shift();
    const mark = (cd) => {
      let on = false, near = Infinity;
      for (const b of big) {
        const dx = Math.max(b.x0 - cd.x, 0, cd.x - b.x1), dy = Math.max(b.y0 - cd.y, 0, cd.y - b.y1);
        const d = Math.hypot(dx, dy);
        if (d <= (cd.r || 3 * px)) on = true;
        near = Math.min(near, d);
      }
      return { on, near };
    };
    const point = (cd) => { const m = mark(cd); return { t, x: cd.x, y: cd.y, r: cd.r ?? 0, a: cd.area ?? 0, c: cd.cover ?? 0, streak: !!cd.streak, pk: cd.peak, onBig: m.on, nearBig: m.near }; };
    const T = this.toss;
    if (T && !T.done) {
      if (T.state === 'bounce') this._followBounce(T, t, cands, used, point, out);
      else this._follow(T, t, cands, used, point, out);
    }
    // other tracks: nearest neighbour with a constant-acceleration guess
    const pairs = [];
    const gAcc = 9.81 * this.f / 4.5;
    for (const tr of this.tracks) {
      const P = tr.pts, last = P[P.length - 1], dt = t - last.t;
      if (dt <= 0) continue;
      let q, gate;
      if (P.length >= 4) {
        const f = fitQuad(P, Math.max(0, P.length - 8), P.length - 1, last.t);
        q = f ? posAt(f, t) : [last.x, last.y];
        const v = f ? velAt(f, t) : [0, 0];
        gate = 5 * px + (f ? 3 * f.rms : 10 * px) + 0.3 * Math.hypot(v[0], v[1]) * dt;
      } else if (P.length >= 2) {
        const a = P[P.length - 2], vx = (last.x - a.x) / (last.t - a.t), vy = (last.y - a.y) / (last.t - a.t);
        q = [last.x + vx * dt, last.y + vy * dt + 0.5 * gAcc * dt * dt];
        gate = 8 * px + 0.5 * Math.hypot(vx, vy) * dt + 0.5 * gAcc * dt * dt;
      } else {
        q = [last.x, last.y];
        gate = c.vMax * this.f / 3 * dt;
      }
      cands.forEach((cd, i) => {
        if (used.has(i)) return;
        const d = Math.hypot(cd.x - q[0], cd.y - q[1]);
        if (d <= gate) pairs.push({ tr, i, s: (d / gate) ** 2 + (P.length < 2 ? 1 : 0) });
      });
    }
    pairs.sort((a, b) => a.s - b.s);
    const takenT = new Set();
    for (const p of pairs) {
      if (used.has(p.i) || takenT.has(p.tr)) continue;
      used.add(p.i); takenT.add(p.tr);
      p.tr.pts.push(point(cands[p.i]));
      if (p.tr.pts.length > 150) p.tr.pts.shift();
    }
    cands.forEach((cd, i) => { if (!used.has(i)) this.tracks.push({ id: this.nextId++, born: t, pts: [point(cd)] }); });
    // a ball that bounces mostly comes up in a new track (its turn is no way
    // the old one can go on): how it came down is kept, for as long as a flight
    // may wait for the gate (the settle after a drop)
    for (const tr of this.tracks) if (tr.pts[tr.pts.length - 1].t === prev) this.falls.push(...fallsOf(tr.pts, tr.pts.length, c.fallMin));
    while (this.falls.length && this.falls[0].t < t - c.settleDrop - c.reboundWindow) this.falls.shift();
    const keepGap = Math.max(0.1, 3.2 * this.period);
    this.tracks = this.tracks.filter((tr) => t - tr.pts[tr.pts.length - 1].t <= (tr.pts.length === 1 ? 1.6 * this.period : keepGap));
    if (this.tracks.length > c.maxTracks) this.tracks = this.tracks.sort((a, b) => b.pts.length - a.pts.length).slice(0, c.maxTracks);
    // a track becomes the toss; while the toss followed is off the server's
    // plane (its scale outside the measurement's gate: a ball flown on the
    // next court), a toss in that plane takes over (the server's toss that
    // went up meanwhile would be missed otherwise). The scale is the one of
    // the fit so far: at the gate a short tail's gravity is too rough for it
    // (25-50 % at 5-8 points). Also while that ball comes down to the court
    // (state 'bounce'): a lob takes 0.4-0.5 s for that, a whole toss's time.
    const cur = this.toss && !this.toss.done ? this.toss : null;
    const off = (k) => !!(this.geo && this.geo.offScale && this.geo.offScale(k));
    const offOnly = !!(cur && cur.tr.pts.length - cur.i0 >= 12 && off(this._kFit(cur.fit)));
    if ((!cur || offOnly) && t >= this.quietUntil) {
      let best = null, others = 0;
      const D = this.dropEnd;
      for (const tr of this.tracks) {
        if (tr.pts[tr.pts.length - 1].t !== t) continue;
        // The rebound of the last drop: a track that begins where that ball
        // was last seen, soon after (its bounce is in the drop's own track,
        // so the ground check on this track's points cannot see it). After a
        // ball that landed off the server's plane (a lob) the server's toss
        // can begin there too, beside it in the picture: _isRebound tells
        // the two apart, so its rebound may come up later there (a bounce
        // hidden behind the server).
        const p0 = tr.pts[0];
        const fromDrop = !!(D && p0.t > D.t && p0.t - D.t < (D.off ? 0.6 : 0.3) && Math.hypot(p0.x - D.x, p0.y - D.y) < D.k * (0.3 + 6 * (p0.t - D.t)));
        if (fromDrop && !D.off) continue;
        const f = this._freeTail(tr);
        if (!f) continue;
        const cl = this._classify(tr, f);
        if (!cl.ok || (offOnly && off(cl.k))) continue;
        if (fromDrop && (off(cl.k) || this._isRebound(tr, D, t, cl.k))) continue;
        others++;
        // a tail in the server's plane before one off it (a lob beside the
        // spot in the picture), else the longest
        const o = off(cl.k);
        if (!best || (o !== best.o ? !o : f.n > best.f.n)) best = { tr, f, cl, o };
      }
      if (best) {
        if (cur) {
          // the far flight is dropped here without an event (not the
          // server's ball: a lob beside the spot, or a second ball moved by
          // the hand), and without the settle that would hold the toss back
          cur.done = true;
        }
        const from = best.cl.from; // specks before the ball's own points
        if (from) best.tr.pts.splice(0, from);
        this.toss = {
          tr: best.tr, fit: best.f, i0: best.f.i0 - from, k: best.cl.k, cl: best.cl, misses: 0, slowed: [], hits: [], done: false,
          start: t, others: others - 1, state: 'follow', gaps: 0, maxGap: 0, lastSeen: t,
        };
        this.tracks = this.tracks.filter((x) => x !== best.tr);
      }
    }
    return out;
  }

  // One frame of following the toss on its fit.
  _follow(T, t, cands, used, point, out) {
    const c = this.cfg, px = this.px, P = T.tr.pts;
    const last = P[P.length - 1], gap = t - last.t;
    const pr = this._predict(T, t);
    const gate = 4 * px + 3 * pr.rms + 40 * px * gap;
    // Back from above the picture, the whole free flight's curve predicts
    // better than its last points' (their curvature, x's above all, is rough
    // over the time unseen): a candidate near either is the toss ball.
    const full = T.above !== undefined ? posAt(T.fit, t) : null;
    let best = -1, bd = gate;
    cands.forEach((cd, i) => {
      let d = Math.hypot(cd.x - pr.q[0], cd.y - pr.q[1]);
      if (full) d = Math.min(d, Math.hypot(cd.x - full[0], cd.y - full[1]));
      if (d < bd) { bd = d; best = i; }
    });
    const k = this._gravity(T.fit) || T.k;
    // a slow first sighting not yet followed by a fast one (below) does not
    // stop the toss being followed: it was not the hit ball
    const tentative = T.hits.length === 1 && T.hits[0].slow;
    if (best >= 0 && (!T.hits.length || tentative) && T.slowed.length === 0) {
      if (tentative) T.hits = [];
      used.add(best);
      P.push(point(cands[best]));
      if (gap > 1.5 * this.period) { T.gaps++; T.maxGap = Math.max(T.maxGap, gap); }
      const g = fitQuad(P, T.i0, P.length - 1, T.fit.tref);
      if (g && g.rms <= c.fitTol * px * 1.5) T.fit = g;
      T.misses = 0;
      T.lastSeen = t;
    } else {
      T.misses++;
      const v = velAt(T.fit, t);
      // Unseen while its prediction is already under the court: it was
      // dropped and the bounce is hidden (a ball can be hidden from above the
      // drop rule's height down to the court). What shows up next is the
      // rebound rising, which would pass for a slowed (caught) ball and end
      // the toss with the short settle, after which the rebound becomes a
      // toss of its own. The bounce rules take it from here: a rebound seen
      // within their window, else a drop with its bounce unseen.
      if (v[1] > 0 && T.cl.g && T.cl.g.z(pr.q[0], pr.q[1], this._gravity(T.fit) || T.k) < 0) {
        T.state = 'bounce';
        T.bounce = { inPts: [], outPts: [], bounced: false, tDecided: t };
        return this._followBounce(T, t, cands, used, point, out);
      }
      // a caught ball: slowed, above the parabola, beside it, while falling,
      // and not above the last free point by more than catchUp (from the
      // parabola that would grow with the frames missed: at 15 fps the hand
      // is too far above it a frame later). The hit ball's first sighting can
      // look the same: it may still be taken as that below, and the next
      // frame tells them apart.
      // A hand catches no higher than catchTop above the court. And once the
      // hit ball was seen twice, nothing beside the fall is the toss ball (a
      // lob passing there made a catch of the hit), unless the first of the
      // two was where a caught ball would be, or a ball is seen there by now:
      // a caught ball with a stray detection beside it looks like that too.
      const hitSeen = T.hits.length >= 2 && !T.hits[0].slowed && !T.slowed.length;
      const slowedNow = new Set();
      cands.forEach((cd, i) => {
        if (used.has(i) || hitSeen) return;
        const dy = cd.y - pr.q[1], dx = cd.x - pr.q[0];
        const reach = !T.cl.g || T.cl.g.z(cd.x, cd.y, k) <= c.catchTop;
        if (Math.abs(dx) <= c.catchSide * k && dy < -gate * 0.5 && cd.y >= last.y - c.catchUp * k && v[1] > 0 && reach) {
          T.slowed.push({ t, x: cd.x, y: cd.y }); used.add(i); slowedNow.add(i);
        }
      });
      // the hit ball: far from the parabola, as fast as a hit; the first
      // sighting within hitReach of the last free point (up to 3 frames
      // hidden by the racket before the contact), each later one on the
      // straight line of the ones before (one per frame)
      const H = T.hits, prevH = H.length ? H[H.length - 1] : null;
      let bi = -1, bs = Infinity, bsp = 0, slow = false;
      cands.forEach((cd, i) => {
        if (used.has(i) && !(slowedNow.has(i) && !prevH)) return;
        if (!prevH) {
          const d = Math.hypot(cd.x - last.x, cd.y - last.y), sp = d / Math.max(1e-3, t - last.t) / k;
          if (d > c.hitReach * k || t - last.t > 4.5 * this.period) return;
          if (sp >= c.hitSpeed) { if (slow || d < bs) { bs = d; bi = i; bsp = sp; slow = false; } return; }
          // Slower than a hit from the last free point: a contact just
          // before this frame leaves the hit ball near the point of contact,
          // and frames hidden by the racket before the contact add time but
          // no distance. It counts only once a fast second sighting follows
          // on its line (a lone one is dropped).
          if (best < 0 && (bi < 0 || slow) && d < bs) { bs = d; bi = i; bsp = sp; slow = true; }
          return;
        }
        if (t - prevH.t > 2.5 * this.period) return;
        const dx = cd.x - prevH.x, dy = cd.y - prevH.y, d = Math.hypot(dx, dy);
        const sp = d / Math.max(1e-3, t - prevH.t) / k;
        if (sp < c.hitSpeed || d > c.hitReach * k) return;
        let e;
        if (H.length === 1) {
          // the second sighting: on from the first, within 45 deg of the way
          // the ball went from the last free point (that step mixes the toss
          // before the contact with the hit after it, so only its direction).
          // After a slow first sighting that step is the toss's own fall
          // while the racket hid it, which says nothing of the hit's way: the
          // speed alone confirms it.
          if (!prevH.slow) {
            const ux = prevH.x - last.x, uy = prevH.y - last.y, un = Math.hypot(ux, uy);
            if (!(un > 0) || (dx * ux + dy * uy) / (d * un) < Math.SQRT1_2) return;
            // and at least as fast as that step (0.8 of it for the hit
            // ball's depth changing): the step holds the slow toss before
            // the contact, so the hit ball beats it; another ball crossing
            // the way (a lob behind) need not
            if (d / Math.max(1e-3, t - prevH.t) < 0.8 * un / Math.max(1e-3, prevH.t - last.t)) return;
          }
          e = d;
        } else {
          const from = H[H.length - 2];
          const vx = (prevH.x - from.x) / Math.max(1e-3, prevH.t - from.t), vy = (prevH.y - from.y) / Math.max(1e-3, prevH.t - from.t);
          const qx = prevH.x + vx * (t - prevH.t), qy = prevH.y + vy * (t - prevH.t);
          e = Math.hypot(cd.x - qx, cd.y - qy);
          if (e > 0.3 * k + 0.35 * Math.hypot(vx, vy) * (t - prevH.t)) return;
        }
        if (e < bs) { bs = e; bi = i; bsp = sp; }
      });
      if (bi >= 0) {
        const cd = cands[bi];
        const dx = (cd.x - pr.q[0]) / k, dy = (cd.y - pr.q[1]) / k;
        H.push({ t, x: cd.x, y: cd.y, sp: bsp, streak: !!cd.streak, slow, off: Math.hypot(dx, dy), dx, dy, slowed: slowedNow.has(bi) });
        used.add(bi);
        // a second sighting on the line: the first was the hit ball, not a slowed one
        if (H.length === 2) T.slowed = T.slowed.filter((q) => q.t !== H[0].t);
      } else this._settleLone(T, t);
    }
    this._decide(T, t, out);
  }

  // After a drop: the ball's way to the court and back up, for the camera height.
  _followBounce(T, t, cands, used, point, out) {
    const c = this.cfg, px = this.px, B = T.bounce, k = T.k;
    const P = T.tr.pts;
    const lastIn = B.inPts.length ? B.inPts[B.inPts.length - 1] : P[P.length - 1];
    if (!B.bounced) {
      // the fall predicted from a quadratic on its last 0.3 s (perspective
      // bends a long fall away from one parabola, more so on a tilted phone)
      const F = B.inPts.length ? P.concat(B.inPts) : P;
      let j = F.length - 1;
      while (j > 0 && F[F.length - 1].t - F[j - 1].t <= c.follow) j--;
      const g = F.length - j >= 5 ? fitQuad(F, j, F.length - 1, F[F.length - 1].t) : null;
      const f = g || T.fit;
      const pr = posAt(f, t), v = velAt(f, t);
      const gate = 6 * px + 3 * f.rms + 40 * px * (t - lastIn.t);
      // Still well above the court (by its prediction), a ball cannot have
      // bounced: one that stopped above its fall was caught low, after the
      // drop rule took it for dropped (a catch 0.4 m or more below the first
      // free point).
      const air = !!(T.cl.g && T.cl.g.z(pr[0], pr[1], this._gravity(T.fit) || k) > c.catchAir);
      let best = -1, bd = gate, up = -1, ud = Infinity, sl = -1, sd = Infinity;
      cands.forEach((cd, i) => {
        const d = Math.hypot(cd.x - pr[0], cd.y - pr[1]);
        if (d < bd) { bd = d; best = i; }
        const dx = Math.abs(cd.x - lastIn.x), rise = lastIn.y - cd.y;
        if (air) {
          // the catch rule of the free flight: beside the fall, above it,
          // and not above the last sighting by more than catchUp
          if (cd.y < pr[1] - gate && Math.abs(cd.x - pr[0]) <= c.catchSide * k && cd.y >= lastIn.y - c.catchUp * k && d < sd) { sd = d; sl = i; }
          return;
        }
        // a sighting above the fall's prediction near the last one: it
        // bounced between frames. It may still be below the last sighting
        // (a bounce just before this frame), and it is no higher above it
        // than a rebound gets in the time (a ball held still near the ground,
        // as a second ball in the hand, is not taken for it).
        if (cd.y < pr[1] - gate && dx < 0.6 * k && rise < 0.9 * v[1] * (t - lastIn.t) + 0.1 * k) {
          const s = dx + Math.abs(rise);
          if (s < ud) { ud = s; up = i; }
        }
      });
      if (best >= 0) { used.add(best); B.inPts.push({ ...point(cands[best]), phase: 'fall' }); }
      else if (up >= 0) { used.add(up); B.bounced = true; B.tBounce = t; B.outPts.push({ ...point(cands[up]), phase: 'out' }); }
      else if (sl >= 0) {
        used.add(sl);
        T.slowed.push({ t, x: cands[sl].x, y: cands[sl].y });
        if (T.slowed.length >= 2) {
          // While the camera height in use may be far off (one typed 0.7 m too
          // high puts the court itself above catchAir), a ball last seen near
          // the tapped ground row that comes up fast has bounced: a rebound
          // keeps 0.7 of the fall's speed, a hand that caught the ball stops it.
          const [a, b] = T.slowed, alt = T.cl.g.alt, kg = this._gravity(T.fit) || k;
          if (!(alt && alt.z(lastIn.x, lastIn.y, kg) <= c.catchAir && a.y - b.y >= c.bounceUp * v[1] * (b.t - a.t))) {
            return this._end(T, t, out, 'catch', { tEnd: a.t - this.period / 2, tLo: lastIn.t, tHi: a.t, seen: true });
          }
          B.bounced = true; B.tBounce = a.t;
          for (const p of T.slowed) B.outPts.push({ ...p, r: 0, phase: 'out' });
          T.slowed = [];
        }
      }
    } else {
      const O = B.outPts, lo = O[O.length - 1];
      let q;
      if (O.length >= 2) { const a = O[O.length - 2], dt = lo.t - a.t; q = [lo.x + (lo.x - a.x) / dt * (t - lo.t), lo.y + (lo.y - a.y) / dt * (t - lo.t) + 0.5 * 9.81 * k * (t - lo.t) ** 2]; }
      else {
        // the first frame after the bounce: going up at about 0.75 of the
        // incoming speed, a frame's travel from the first sighting
        const I = B.inPts.length >= 2 ? B.inPts : P;
        const a = I[I.length - 2], b = I[I.length - 1], vy = (b.y - a.y) / Math.max(1e-3, b.t - a.t);
        q = [lo.x, lo.y - 0.75 * Math.abs(vy) * (t - lo.t)];
      }
      const gate = 8 * px + (O.length >= 2 ? 60 * px : 0.5 * Math.abs(q[1] - lo.y) / Math.max(1e-3, t - lo.t)) * (t - lo.t);
      let best = -1, bd = gate;
      cands.forEach((cd, i) => { if (used.has(i)) return; const d = Math.hypot(cd.x - q[0], cd.y - q[1]); if (d < bd) { bd = d; best = i; } });
      if (best >= 0) { used.add(best); O.push({ ...point(cands[best]), phase: 'out' }); }
    }
    const lastAny = B.outPts.length ? B.outPts[B.outPts.length - 1] : (B.inPts.length ? B.inPts[B.inPts.length - 1] : P[P.length - 1]);
    const done = (B.bounced && (B.outPts.length >= c.bounceAfter || t - B.tBounce >= c.bounceWait)) || t - lastAny.t > 0.15 || t - B.tDecided > 1.0;
    if (done) this._end(T, t, out, 'drop', { tEnd: B.bounced ? (B.inPts.length ? B.inPts[B.inPts.length - 1].t : lastIn.t) : null, seen: B.bounced });
  }

  // The end rules (tracking §4.5), in order.
  _decide(T, t, out) {
    const c = this.cfg, f = T.fit, k = this._gravity(f) || T.k, P = T.tr.pts, last = P[P.length - 1];
    const pr = this._predict(T, t);
    const q = pr.q, v = velAt(f, last.t);
    const inView = q[0] >= 0 && q[0] < this.W && q[1] >= 0 && q[1] < this.H;
    const dh = (P[T.i0].y - last.y) / k; // the last point's height above the first free one
    // 1. a caught ball: two slowed sightings
    if (T.slowed.length >= 2) return this._end(T, t, out, 'catch', { tEnd: T.slowed[0].t - this.period / 2, tLo: last.t, tHi: T.slowed[0].t, seen: true });
    // 2. falling well below the release: dropped (the bounce is followed next)
    if (v[1] > 0 && dh < -0.4) {
      T.state = 'bounce';
      T.bounce = { inPts: [], outPts: [], bounced: false, tDecided: t };
      return;
    }
    const gap = t - last.t;
    // 3. above the picture (or at its top edge, where a ball is not found
    // yet): wait
    if (q[1] < 8 * this.px) {
      T.above = t;
      if (gap > c.topWait) this._end(T, t, out, 'lost', { why: 'out' });
      return;
    }
    // the time unseen, counted from the return into the picture: a ball back
    // from above the top gets the same time to be found again as one hidden
    // in the picture (ended at once, a high toss was lost as it came back)
    const unseen = T.above !== undefined ? t - Math.max(last.t, T.above) : gap;
    // 4. nothing more until it has been unseen for a moment (at least as
    // long as a first hit sighting is looked for)
    if (unseen < Math.max(c.endWait, 4.5 * this.period)) return;
    // 5. contact, seen (a lone slow sighting waits for its second one)
    if (T.hits.length === 1 && T.hits[0].slow) {
      if (t - T.hits[0].t <= 2.5 * this.period) return;
      this._settleLone(T, t);
    }
    if (T.hits.length) return this._end(T, t, out, 'contact', { seen: true, tEnd: (last.t + T.hits[0].t) / 2, tLo: last.t, tHi: T.hits[0].t });
    const tNext = last.t + this.period;
    // 6. contact, unseen: falling with the last point well above the release
    if (v[1] > 0 && dh >= 0.15) return this._end(T, t, out, 'contact', { seen: false, tEnd: (last.t + tNext) / 2, tLo: last.t, tHi: tNext });
    // 7. it left the picture: below (a drop) or to a side (unknown)
    if (!inView) return this._end(T, t, out, q[1] >= this.H ? 'drop' : 'unknown', { tEnd: null, seen: false });
    // 8. hidden too long (not found again after leaving the top: out)
    if (unseen >= c.maxGap) {
      const after = P.slice(T.i0).filter((p) => p.t > f.tref - f.y[1] / (2 * f.y[2])).length;
      if (v[1] > 0 && after >= 3) return this._end(T, t, out, 'unknown', { tEnd: null, seen: false });
      // last seen still rising but within 0.15 s of its apex, well above the
      // release: a free ball would be back in sight by now (it falls 0.4 m
      // from the apex in this time, the prediction is in the picture), so it
      // was hit before its apex and the hit ball went unseen
      if (T.above === undefined && v[1] <= 0 && -v[1] / k < 1.5 && dh >= 0.15) return this._end(T, t, out, 'contact', { seen: false, tEnd: (last.t + tNext) / 2, tLo: last.t, tHi: tNext });
      this._end(T, t, out, 'lost', { why: T.above !== undefined && last.t < T.above ? 'out' : 'hidden' });
    }
  }

  // A slow first hit sighting no second one followed (the ball left the
  // picture): kept as the hit's one sighting when it is well off the toss's
  // way and not where a caught one would be: 0.15 m or more from where the
  // toss ball would be (the hit ball 4 ms after the contact, with the racket
  // hiding the frames before it, was 0.18 m off), or nearer but gone toward
  // the court more than up or down (a serve's way: 0.13-0.15 m off a few ms
  // after the contact at 30 fps); dropped otherwise.
  _settleLone(T, t) {
    const H = T.hits;
    if (H.length !== 1 || !H[0].slow || t - H[0].t <= 2.5 * this.period) return;
    const h = H[0], court = this.courtSide * (h.dx ?? 0);
    if (!h.slowed && (h.off >= 0.15 || (court >= 0.06 && court >= 2 * Math.abs(h.dy ?? 0)))) h.slow = false;
    else T.hits = [];
  }

  _end(T, t, out, end, extra) {
    const c = this.cfg;
    T.done = true;
    const drop = end === 'drop';
    this.quietUntil = t + (drop ? c.settleDrop : c.settle);
    if (drop) {
      const B = T.bounce, P = T.tr.pts, k = this._kFit(T.fit) || T.k;
      const lp = B && B.outPts.length ? B.outPts[B.outPts.length - 1] : B && B.inPts.length ? B.inPts[B.inPts.length - 1] : P[P.length - 1];
      this.dropEnd = { t: lp.t, x: lp.x, y: lp.y, k, off: !!(this.geo && this.geo.offScale && this.geo.offScale(k)), way: this._reboundWay(B ? B.outPts : [], T.fit) };
    }
    // after a drop the tracks are kept (a rebound must be seen rising from the court)
    if (!drop) this.tracks = [];
    out.push(this._result(T, end, t, extra));
  }

  // The way a dropped ball rebounds, t -> [x, y], from its sightings after the
  // bounce: a parabola with the gravity of its fall (the few sightings cannot
  // give their own). Null with fewer than two.
  _reboundWay(out, fall) {
    const n = out.length;
    if (n < 2) return null;
    const t0 = out[n - 1].t, [ax, ay] = accOf(fall), h = 0.5 * Math.hypot(ax, ay);
    let st = 0, stt = 0, sx = 0, sy = 0, stx = 0, sty = 0;
    for (const p of out) {
      const d = p.t - t0, y = p.y - h * d * d;
      st += d; stt += d * d; sx += p.x; sy += y; stx += d * p.x; sty += d * y;
    }
    const D = n * stt - st * st;
    if (!(D > 0)) return null;
    const vx = (n * stx - st * sx) / D, vy = (n * sty - st * sy) / D, x0 = (sx - vx * st) / n, y0 = (sy - vy * st) / n;
    return (t) => { const d = t - t0; return [x0 + vx * d, y0 + vy * d + h * d * d]; };
  }

  // Is a track that began where a ball that landed off the server's plane (a
  // lob, D) was last seen that ball's rebound, and not the server's toss
  // beside it? Its scale tells (k, at the gate): a rebound keeps the lob's or,
  // coming nearer, gets a third of the way to the spot's at most, and a toss
  // at the spot is 0.8 of the way there or more: a rebound below halfway. The
  // scale of a track younger than 0.3 s is too rough for that (0.8 of the way
  // for some rebounds): it is the rebound too unless it left the way the drop
  // rebounded (9 of 10 rebounds stay within 16 px of it for 0.5 s; not known
  // after a bounce not seen).
  _isRebound(tr, D, t, k) {
    if (Math.log(k / D.k) / Math.log(this.geo.refScale() / D.k) < 0.5) return true;
    if (t - tr.pts[0].t > 0.3) return false;
    return !D.way || tr.pts.every((p) => { const q = D.way(p.t); return Math.hypot(p.x - q[0], p.y - q[1]) <= this.cfg.onRebound * this.px; });
  }

  // The hand-off to measurement (tracking §4.7).
  _result(T, end, t, extra) {
    const P = T.tr.pts, i0 = T.i0, f = T.fit, k = this._gravity(f) || T.k;
    const i1 = P.length - 1;
    const tA = f.tref - f.y[1] / (2 * f.y[2]);
    const free = P.slice(i0, i1 + 1);
    const pts = P.map((p, i) => ({ ...p, phase: i < i0 ? 'carry' : 'free' }));
    if (T.bounce) for (const p of [...T.bounce.inPts, ...T.bounce.outPts]) pts.push({ ...p });
    for (const h of T.hits) pts.push({ t: h.t, x: h.x, y: h.y, r: 0, phase: 'post', streak: h.streak });
    // exitDir: the picture x direction the hit ball left in
    let exitDir = 0;
    if (end === 'contact' && T.hits.length) {
      const H = T.hits, dx = H.length >= 2 ? H[H.length - 1].x - H[0].x : H[0].x - P[i1].x;
      exitDir = Math.abs(dx) > 2 * this.px ? Math.sign(dx) : 0;
    }
    // a ball-coloured region near the start of the flight or the contact
    const diam = 2 * Math.max(1, median(free.map((p) => p.r).filter((r) => r > 0)) || 0.067 * k / 2);
    const nearAt = (p, win) => this.bigHist.some((h) => Math.abs(h.t - p.t) <= win && h.big.some((b) => {
      const dx = Math.max(b.x0 - p.x, 0, p.x - b.x1), dy = Math.max(b.y0 - p.y, 0, p.y - b.y1);
      return Math.hypot(dx, dy) <= 3 * diam;
    }));
    const startNear = P[i0].nearBig <= 3 * diam || (i0 > 0 && P[i0 - 1].nearBig <= 3 * diam);
    const yellowNear = startNear || (end === 'contact' && (P[i1].nearBig <= 3 * diam || nearAt(P[i1], 2 * this.period)));
    return {
      type: 'flight', end, t, why: extra.why || null,
      tEnd: extra.tEnd ?? null, tLo: extra.tLo ?? null, tHi: extra.tHi ?? null, seen: extra.seen ?? null,
      pts, i0, i1, fit: { ...f, k, apexT: tA },
      release: { i: i0, t: P[i0].t, tLo: i0 > 0 ? P[i0 - 1].t : P[i0].t - this.cfg.maxGap, tHi: P[i0].t },
      hits: T.hits, slowed: T.slowed, bounce: T.bounce || null,
      exitDir, yellowNear, period: this.period, gate: { hA: T.cl.hA, h0: T.cl.h0, fbA: T.cl.fbA },
      quality: { n: free.length, before: free.filter((p) => p.t < tA).length, after: free.filter((p) => p.t > tA).length, others: T.others, gaps: T.gaps, maxGap: T.maxGap, streak: free.some((p) => p.streak) },
      start: T.start,
    };
  }
}

// How a ball was coming down at the end of the points P[0..n - 1]: [{ t, x, y,
// vx, vy }], at its last sighting and at the one before (the last can be the
// first after a bounce, near where the fall would have gone on), each with at
// least min sightings; [] when it was not.
function fallsOf(P, n, min) {
  const out = [];
  for (let e = n - 1; e >= Math.max(min - 1, n - 2); e--) {
    const a = P[e];
    let i = e - 1;
    while (i > 0 && a.t - P[i].t < 0.03) i--;
    const b = P[i], d = a.t - b.t;
    if (d > 0 && a.y > b.y) out.push({ t: a.t, x: a.x, y: a.y, vx: (a.x - b.x) / d, vy: (a.y - b.y) / d });
  }
  return out;
}

// The straight line t -> x through points i0..i1 of P (least squares).
function lineX(P, i0, i1) {
  const n = i1 - i0 + 1, t0 = P[i0].t;
  let st = 0, stt = 0, sx = 0, stx = 0;
  for (let i = i0; i <= i1; i++) { const d = P[i].t - t0; st += d; stt += d * d; sx += P[i].x; stx += d * P[i].x; }
  const v = (n * stx - st * sx) / (n * stt - st * st);
  return (t) => (sx - v * st) / n + v * (t - t0);
}

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
}

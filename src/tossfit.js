// Pure fitting functions for toss mode ([토스], phase C): the rectifier, the
// quadratic fits the tracker follows a ball with, the flight model a toss is
// measured with, the release, the apex and the bounce vertex.
//
// The flight model (geometry §5.3). A ball in free flight is fitted in a
// RECTIFIED picture: the picture a level, roll-free camera with the same
// focal length and centre would see (the phone's pitch and roll undone).
// There the ball moves in metres (U, V) across and down the picture's plane
// at a reference depth D0 = f / s, under gravity of 9.81 m/s^2 along the
// picture direction rho (0 = straight down) and quadratic air drag K |v| v,
// and its distance from the camera drifts by eps per second (a ball flying
// toward or away from the phone grows or shrinks):
//   x_r(t) = cx + s U(t) / (1 + eps (t - tc)),  y_r(t) = cy + s V(t) / (1 + eps (t - tc))
// Its 7 parameters [U0, V0, U'0, V'0, s, rho, eps] are those at tc, the
// middle of the fitted window; U and V are integrated forward and backward
// from tc with the midpoint rule in 4 ms steps (as refine.js does). Each toss
// thus gives its own scale s from gravity: no court has to be measured, and
// the ball's distance from the phone does not bias its height. A pure
// parabola, or no drift, gives apex heights twice as noisy (geometry §3).
//
// Angles here follow the app's sensor convention (src/level.js): pitch > 0
// when the optical axis points above the horizon; roll is the angle from the
// picture's up to the world's up, + toward the picture's right.

import { solve } from './geometry.js';
import { BALL_R } from './court.js';

export const G = 9.81;
// Air drag per metre (as refine.js and the sims): 0.5 rho Cd A / m.
export const DRAG_K = 0.5 * 1.21 * 0.55 * Math.PI * BALL_R * BALL_R / 0.0577;
const DEG = Math.PI / 180;
const STEP = 0.004; // integration step (s)

// The focal length (px) of a picture W x H whose long side spans hfov degrees.
export function focalFor(W, H, hfov = 67) {
  return (Math.max(W, H) / 2) / Math.tan((hfov ?? 67) * DEG / 2);
}

// Maps picture points of a camera with the given pitch and roll (sensor
// convention, degrees) to the picture of a level, roll-free camera with the
// same f, cx, cy (to), and back (from). The rotation is built as the camera
// itself is: its forward axis pitched up, its right and down axes turned
// about it by the roll.
export function rectifier({ f, cx, cy, pitch = 0, roll = 0 }) {
  const p = pitch * DEG;
  // The camera's roll about its optical axis: the sensor's roll is the angle
  // of the world's up in the picture, so the camera turned the other way.
  const r = -roll * DEG;
  const cp = Math.cos(p), sp = Math.sin(p), cr = Math.cos(r), sr = Math.sin(r);
  // camera axes in the level frame (x right, y down, z forward)
  const R0 = cr, R1 = cp * sr, R2 = sp * sr; // right
  const D0 = -sr, D1 = cp * cr, D2 = sp * cr; // down
  const F0 = 0, F1 = -sp, F2 = cp; // forward
  return {
    f, cx, cy, pitch, roll,
    to(x, y) {
      const u = (x - cx) / f, v = (y - cy) / f;
      const d0 = R0 * u + D0 * v + F0, d1 = R1 * u + D1 * v + F1, d2 = R2 * u + D2 * v + F2;
      return [cx + f * d0 / d2, cy + f * d1 / d2];
    },
    from(xr, yr) {
      const a = (xr - cx) / f, b = (yr - cy) / f;
      const xc = R0 * a + R1 * b + R2, yc = D0 * a + D1 * b + D2, zc = F0 * a + F1 * b + F2;
      return [cx + f * xc / zc, cy + f * yc / zc];
    },
  };
}

// ---- quadratics --------------------------------------------------------------------

// Least-squares quadratic in time of x and y of points P[i0..i1] ({ t, x, y,
// w? }) about tref. Returns { tref, x: [c0, c1, c2], y: [...], rms, worst, n }
// or null; rms is per axis.
export function fitQuad(P, i0, i1, tref) {
  let a00 = 0, a01 = 0, a02 = 0, a11 = 0, a12 = 0, a22 = 0, bx0 = 0, bx1 = 0, bx2 = 0, by0 = 0, by1 = 0, by2 = 0;
  for (let i = i0; i <= i1; i++) {
    const p = P[i], w = p.w ?? 1, s = p.t - tref, s2 = s * s;
    a00 += w; a01 += w * s; a02 += w * s2; a11 += w * s2; a12 += w * s2 * s; a22 += w * s2 * s2;
    bx0 += w * p.x; bx1 += w * s * p.x; bx2 += w * s2 * p.x;
    by0 += w * p.y; by1 += w * s * p.y; by2 += w * s2 * p.y;
  }
  const A = [[a00, a01, a02], [a01, a11, a12], [a02, a12, a22]];
  const cx = solve(A, [bx0, bx1, bx2]), cy = solve(A, [by0, by1, by2]);
  if (!cx || !cy) return null;
  const f = { tref, x: cx, y: cy, i0, i1 };
  let ss = 0, n = 0, worst = 0;
  for (let i = i0; i <= i1; i++) {
    const p = P[i], q = posAt(f, p.t), e = Math.hypot(p.x - q[0], p.y - q[1]);
    ss += e * e; n++; if (e > worst) worst = e;
  }
  f.rms = Math.sqrt(ss / Math.max(1, 2 * n - 6));
  f.worst = worst;
  f.n = n;
  return f;
}
export const posAt = (f, t) => { const s = t - f.tref; return [f.x[0] + f.x[1] * s + f.x[2] * s * s, f.y[0] + f.y[1] * s + f.y[2] * s * s]; };
export const velAt = (f, t) => { const s = t - f.tref; return [f.x[1] + 2 * f.x[2] * s, f.y[1] + 2 * f.y[2] * s]; };
export const accOf = (f) => [2 * f.x[2], 2 * f.y[2]];

// ---- the flight model --------------------------------------------------------------

// Positions of the model th at times ts (any order) into out (Float64Array of
// 2 n), and, with vel, the metric state at each time.
function integrate(th, ts, tc, K, cx, cy, useEps, out, states = null) {
  const U0 = th[0], V0 = th[1], s = th[4], eps = useEps ? th[6] : 0;
  const gx = G * Math.sin(th[5]), gy = G * Math.cos(th[5]);
  const n = ts.length;
  const idx = ts.map((t, i) => i).sort((a, b) => ts[a] - ts[b]);
  let first = 0;
  while (first < n && ts[idx[first]] < tc) first++;
  const emit = (i, pu, pv, wu, wv) => {
    const z = 1 + eps * (ts[i] - tc);
    out[2 * i] = cx + s * pu / z;
    out[2 * i + 1] = cy + s * pv / z;
    if (states) states[i] = { U: pu, V: pv, Uv: wu, Vv: wv, sc: s / z };
  };
  for (const dir of [1, -1]) {
    let pu = U0, pv = V0, wu = th[2], wv = th[3], t = tc;
    const list = dir > 0 ? idx.slice(first) : idx.slice(0, first).reverse();
    for (const i of list) {
      const ti = ts[i];
      while (dir > 0 ? ti - t > 1e-12 : t - ti > 1e-12) {
        const h = dir > 0 ? Math.min(STEP, ti - t) : -Math.min(STEP, t - ti);
        let sp = K ? Math.sqrt(wu * wu + wv * wv) : 0;
        const a1u = gx - K * sp * wu, a1v = gy - K * sp * wv;
        const mu = wu + a1u * h / 2, mv = wv + a1v * h / 2;
        sp = K ? Math.sqrt(mu * mu + mv * mv) : 0;
        const a2u = gx - K * sp * mu, a2v = gy - K * sp * mv;
        pu += mu * h; pv += mv * h;
        wu += a2u * h; wv += a2v * h;
        t += h;
      }
      emit(i, pu, pv, wu, wv);
    }
  }
  return out;
}

const STEPS = [1e-5, 1e-5, 1e-5, 1e-5, 1e-3, 1e-6, 1e-5];

// Levenberg-Marquardt fit of the flight model to points [{ t, x, y }]
// (rectified picture px). opts: { K (0: no drag), useEps, epsPrior: { sd,
// sigmaPx } (a weak prior eps ~ N(0, sd): one extra residual sigmaPx eps /
// sd), cx, cy, tc, start (parameters to start from, e.g. a neighbouring
// window's fit), rhoFree (default true), maxIter (50) }.
// Returns { th, tc, s, rho, eps, rms, n, cost, free, cov, model(ts), stateAt(t), ... } or null.
export function fitFlight(pts, opts = {}) {
  const n = pts.length;
  if (n < 4) return null;
  const { K = DRAG_K, useEps = false, cx = 0, cy = 0, rhoFree = true, maxIter = 50 } = opts;
  const pri = useEps ? opts.epsPrior ?? null : null;
  const ts = pts.map((p) => p.t);
  const tc = opts.tc ?? (ts[0] + ts[n - 1]) / 2;
  let th;
  if (opts.start) {
    th = opts.start.slice();
    if (!useEps) th[6] = 0;
  } else {
    // start from quadratics: s0 = |a| / g, rho0 = atan2(ax, ay)
    const q = fitQuad(pts, 0, n - 1, tc);
    if (!q) return null;
    const ax = 2 * q.x[2], ay = 2 * q.y[2];
    const s = Math.hypot(ax, ay) / G;
    if (!(s > 0)) return null;
    th = [(q.x[0] - cx) / s, (q.y[0] - cy) / s, q.x[1] / s, q.y[1] / s, s, rhoFree ? Math.atan2(ax, ay) : 0, 0];
  }
  const free = [0, 1, 2, 3, 4];
  if (rhoFree) free.push(5);
  if (useEps) free.push(6);
  const m = free.length, nr = 2 * n + (pri ? 1 : 0);
  const buf = new Float64Array(2 * n);
  const resid = (t2, r) => {
    integrate(t2, ts, tc, K, cx, cy, useEps, buf);
    for (let i = 0; i < n; i++) { r[2 * i] = buf[2 * i] - pts[i].x; r[2 * i + 1] = buf[2 * i + 1] - pts[i].y; }
    if (pri) r[2 * n] = pri.sigmaPx * t2[6] / pri.sd;
    return r;
  };
  const sq = (r) => { let c = 0; for (let i = 0; i < r.length; i++) c += r[i] * r[i]; return c; };
  let r = resid(th, new Float64Array(nr)), cost = sq(r), lambda = 1e-3;
  const J = free.map(() => new Float64Array(nr));
  const r2 = new Float64Array(nr);
  let A = null;
  const jacobian = () => {
    for (let a = 0; a < m; a++) {
      const j = free[a], t2 = th.slice();
      t2[j] += STEPS[j];
      resid(t2, r2);
      for (let i = 0; i < nr; i++) J[a][i] = (r2[i] - r[i]) / STEPS[j];
    }
    A = Array.from({ length: m }, () => new Array(m).fill(0));
    for (let a = 0; a < m; a++) {
      for (let b = 0; b <= a; b++) { let t = 0; for (let i = 0; i < nr; i++) t += J[a][i] * J[b][i]; A[a][b] = A[b][a] = t; }
    }
  };
  let it = 0;
  for (; it < maxIter; it++) {
    jacobian();
    const g = new Array(m).fill(0);
    for (let a = 0; a < m; a++) for (let i = 0; i < nr; i++) g[a] -= J[a][i] * r[i];
    let improved = false, done = false;
    for (let tries = 0; tries < 10; tries++) {
      const d = solve(A.map((row, i) => row.map((x, j) => (i === j ? x * (1 + lambda) + 1e-12 : x))), g);
      if (!d) { lambda *= 10; continue; }
      const t2 = th.slice();
      free.forEach((j, k) => { t2[j] += d[k]; });
      if (!(t2[4] > 0)) { lambda *= 10; continue; }
      resid(t2, r2);
      const c2 = sq(r2);
      if (c2 < cost) {
        if ((cost - c2) / cost < 1e-10) done = true;
        th = t2; r.set(r2); cost = c2; lambda = Math.max(1e-9, lambda / 5); improved = true;
        break;
      }
      lambda *= 10;
    }
    if (!improved || done) break;
  }
  jacobian();
  // per-axis rms of the points (the prior residual left out)
  let ss = 0;
  for (let i = 0; i < 2 * n; i++) ss += r[i] * r[i];
  const rms = Math.sqrt(ss / Math.max(1, 2 * n - m));
  // covariance of the free parameters: sigma^2 (J'J)^-1
  let cov = null;
  const inv = invert(A);
  if (inv) {
    const s2 = rms * rms;
    cov = inv.map((row) => row.map((x) => x * s2));
  }
  const fit = { th, tc, s: th[4], rho: th[5], eps: useEps ? th[6] : 0, rms, n, cost, free, cov, K, cx, cy, useEps, iters: it, pts };
  fit.model = (tt) => { const arr = Array.isArray(tt) ? tt : [tt]; const o = new Float64Array(2 * arr.length); integrate(th, arr, tc, K, cx, cy, useEps, o); return o; };
  fit.stateAt = (t) => stateAt(fit, t);
  fit.residuals = () => { const o = new Float64Array(2 * n); integrate(th, ts, tc, K, cx, cy, useEps, o); return pts.map((p, i) => [p.x - o[2 * i], p.y - o[2 * i + 1]]); };
  return fit;
}

function invert(A) {
  const m = A.length, out = Array.from({ length: m }, () => new Array(m).fill(0));
  for (let j = 0; j < m; j++) {
    const e = new Array(m).fill(0); e[j] = 1;
    const c = solve(A, e);
    if (!c) return null;
    for (let i = 0; i < m; i++) out[i][j] = c[i];
  }
  return out;
}

// The model's state at time t: { x, y (rectified px), U, V (m), Uv, Vv (m/s), sc (px/m) }.
export function stateAt(fit, t, th = fit.th) {
  const o = new Float64Array(2), st = [];
  integrate(th, [t], fit.tc, fit.K, fit.cx, fit.cy, fit.useEps, o, st);
  return { x: o[0], y: o[1], ...st[0] };
}

// The apex: where the velocity along -g is zero. Returns { t, x, y, U, V, sc } or null.
export function apexOf(fit, th = fit.th) {
  const g0 = Math.sin(th[5]), g1 = Math.cos(th[5]);
  const vUp = (t) => { const s = stateAt(fit, t, th); return -(s.Uv * g0 + s.Vv * g1); };
  // the vertical speed changes by about 9.81 m/s per second: start from the linear guess
  let a = fit.tc, va = vUp(a);
  let b = a + va / G;
  let vb = vUp(b);
  for (let k = 0; k < 6 && va * vb > 0; k++) { b += vb / G + Math.sign(vb) * 0.01; vb = vUp(b); }
  if (va * vb > 0) return null;
  if (a > b) { [a, b] = [b, a]; [va, vb] = [vb, va]; }
  for (let i = 0; i < 40 && b - a > 1e-6; i++) {
    const m = (a + b) / 2, vm = vUp(m);
    if ((vm > 0) === (va > 0)) { a = m; va = vm; } else { b = m; vb = vm; }
  }
  const t = (a + b) / 2;
  return { t, ...stateAt(fit, t, th) };
}

// Standard deviation of a derived quantity fn(th) from the fit's covariance
// (numeric gradient over the free parameters). fn returns a number or null.
export function sdOf(fit, fn) {
  if (!fit.cov) return null;
  const v0 = fn(fit.th);
  if (v0 === null || !Number.isFinite(v0)) return null;
  const g = fit.free.map((j) => {
    const t2 = fit.th.slice();
    const h = STEPS[j] * 10;
    t2[j] += h;
    const v = fn(t2);
    return v === null || !Number.isFinite(v) ? 0 : (v - v0) / h;
  });
  let s = 0;
  for (let a = 0; a < g.length; a++) for (let b = 0; b < g.length; b++) s += g[a] * fit.cov[a][b] * g[b];
  return Math.sqrt(Math.max(0, s));
}

// ---- release --------------------------------------------------------------------

// The fit's start after the detected first free point (geometry §3.3): the
// free tail reaches 13-46 ms back into the hand phase, so the measuring fit
// starts trim = 30 ms (sigma / 0.5 px)^(1/3) later (20-70 ms).
export function trimFor(sigma) {
  return Math.min(0.070, Math.max(0.020, 0.030 * Math.cbrt(Math.max(1e-6, sigma) / 0.5)));
}

// findRelease (geometry §5.1): the free flight grown backward from [apex -
// preApex, end] one point at a time while each point lies within k max(sigma,
// 0.3 px) sqrt(2) of the fit (sigma in full-frame px); two misses in a row
// stop it. rp: rectified points (time order). Returns { start, fit } with
// start the index of the first free point.
export function findRelease(rp, { k = 3, sigma = 0.5, preApex = 0.3, cx, cy, epsPrior = null, K = DRAG_K } = {}) {
  const n = rp.length;
  let ia = 0;
  for (let i = 1; i < n; i++) if (rp[i].y < rp[ia].y) ia = i;
  let start = ia;
  while (start > 0 && rp[ia].t - rp[start - 1].t <= preApex) start--;
  const model = (s) => (rp[n - 1].t - rp[s].t > 0.45);
  const fitFrom = (s, prev) => fitFlight(rp.slice(s), { K, cx, cy, useEps: model(s), epsPrior: model(s) ? epsPrior : null, start: prev ? prev.th : null, maxIter: prev ? 15 : 50 });
  let fit = fitFrom(start, null);
  if (!fit) return null;
  const tol = k * Math.max(sigma, 0.3) * Math.SQRT2;
  let misses = 0;
  for (let i = start - 1; i >= 0; i--) {
    const m = fit.model([rp[i].t]);
    const e = Math.hypot(m[0] - rp[i].x, m[1] - rp[i].y);
    if (e > tol) { misses++; if (misses >= 2) break; continue; }
    misses = 0;
    const f2 = fitFrom(i, fit);
    if (!f2) break;
    start = i;
    fit = f2;
  }
  return { start, fit };
}

// The release time by a change point (tracking §4.6, with the hand of
// geometry §3.3): the ball rides the hand until the hand decelerates faster
// than g, so position, velocity and acceleration are continuous at release
// and the ball departs from its free flight before it by only c (tR - t)^3
// (the jerk). Held, part of the ball is hidden by the fingers, which moves
// its centroid by a constant b >= 0 (above the curve). The reference is the
// flight's own fit (`fit`, drag model) extrapolated back; tR, c >= 0 and b
// are fitted to the deviations along gravity of the samples from `before` s
// before the fit window to `after` s into it. A kink needs 2 samples before
// tR and the cubic's deviation at the earliest one of at least minDev sigma;
// otherwise the release is half a period before the first free sample
// (tFirst; 'half'). (The quadratic of tracking §4.6 was made for a hand whose
// acceleration jumps at release; on this hand it read the release about
// 45 ms early, the toss height 25 cm low.)
export function releaseTime(pts, fit, tFirst, period, { sigma = 0.5, before = 0.2, after = 0.05, minDev = 4 } = {}) {
  const fallback = { t: tFirst - period / 2, how: 'half' };
  if (!fit || !fit.pts || !fit.pts.length) return fallback;
  const t0 = fit.pts[0].t;
  const dn = [Math.sin(fit.rho), Math.cos(fit.rho)]; // down in the rectified picture
  const S = [];
  for (const p of pts) {
    if (p.t < t0 - before || p.t > t0 + after) continue;
    const m = fit.model([p.t]);
    S.push({ t: p.t, d: (m[0] - p.x) * dn[0] + (m[1] - p.y) * dn[1] }); // > 0: above the curve
  }
  if (S.length < 4 || S[0].t >= t0) return fallback;
  let best = null;
  for (let tR = S[0].t; tR <= t0 + after + 1e-9; tR += 0.001) {
    // least squares in c and b: d = c w + b u, w = (tR - t)^3 before tR, u = [t < tR]
    let sww = 0, swd = 0, suu = 0, sud = 0, swu = 0;
    for (const x of S) {
      const w = x.t < tR ? (tR - x.t) ** 3 : 0, u = x.t < tR ? 1 : 0;
      sww += w * w; swd += w * x.d; suu += u; sud += u * x.d; swu += w * u;
    }
    let c = sww > 0 ? swd / sww : 0, b = 0;
    const det = sww * suu - swu * swu;
    if (suu > 1 && det > 1e-18) {
      const c2 = (swd * suu - swu * sud) / det, b2 = (sww * sud - swu * swd) / det;
      if (b2 >= 0) { c = c2; b = b2; }
    }
    if (c < 0) { c = 0; b = suu > 0 ? Math.max(0, sud / suu) : 0; }
    let e = 0;
    for (const x of S) { const rr = x.d - (x.t < tR ? c * (tR - x.t) ** 3 + b : 0); e += rr * rr; }
    if (!best || e < best.e) best = { tR, c, b, e };
  }
  const nBefore = S.filter((x) => x.t < best.tR).length;
  if (nBefore < 2 || best.c * (best.tR - S[0].t) ** 3 < minDev * sigma) return fallback;
  return { t: best.tR, how: 'kink', c: best.c, b: best.b };
}

// ---- the bounce vertex ------------------------------------------------------------

// Where an incoming flight (fitIn, the flight model) and an outgoing one
// (fitOut, a quadratic in rectified px) meet: their rows cross between tLo
// (the last point before the bounce) and tHi (the first after it). Returns
// { t, x, y, sc, vIn: [u, v, zUp] (m/s), vOut } or null.
export function bounceVertex(fitIn, fitOut, tLo, tHi) {
  const yIn = (t) => fitIn.model([t])[1];
  const yOut = (t) => posAt(fitOut, t)[1];
  const d = (t) => yIn(t) - yOut(t);
  let a = tLo - 0.02, b = tHi + 0.02, da = d(a), db = d(b);
  if (!(da < 0 && db > 0)) {
    // widen a little (a bounce between two frames, fits slightly off)
    a = tLo - 0.05; b = tHi + 0.05; da = d(a); db = d(b);
    if (!(da < 0 && db > 0)) return null;
  }
  for (let i = 0; i < 50 && b - a > 1e-7; i++) {
    const m = (a + b) / 2, dm = d(m);
    if (dm < 0) { a = m; da = dm; } else { b = m; db = dm; }
  }
  const t = (a + b) / 2;
  const st = stateAt(fitIn, t);
  const vo = velAt(fitOut, t);
  // the outgoing speed in m/s at the incoming fit's scale there
  return { t, x: st.x, y: st.y, sc: st.sc, vIn: [st.Uv, 0, -st.Vv], vOut: [vo[0] / st.sc, 0, -vo[1] / st.sc] };
}

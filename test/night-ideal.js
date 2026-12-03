// Streak detections for the event harnesses (events.js and stroke-events.js
// with --streak): what a perfect night detector (src/night.js) would report
// for a ball smeared over a slow exposure, with errors of the kind measured
// for NightDetector in the sim. The detections go to pipe.nightDetector
// (night 'on'), so the night path's bounce fit (weights along and across
// each streak, the bent frame left out) is what the event logic sees.
import { ballAt, BALL_R } from './sim.js';

// The ball of trajectory traj exposed from tl for E seconds, as the picture
// shows it: project(P) -> [x, y, z] | null (full-frame px; z: depth). The
// centre is the mean of K points over the exposure (a streak's centroid),
// the ends are the first and last, the width the ball's diameter at the
// middle. bent: the middle lies half a width or more off the line between
// the ends (the ball bounced during this exposure). null when any point is
// behind the camera.
export function streakOf(project, traj, tl, E, K = 16) {
  let sx = 0, sy = 0;
  const pts = [];
  for (let i = 0; i < K; i++) {
    const q = project(ballAt(traj, tl + E * (i + 0.5) / K));
    if (!q) return null;
    pts.push(q);
    sx += q[0]; sy += q[1];
  }
  const a = project(ballAt(traj, tl)), b = project(ballAt(traj, tl + E)), m = project(ballAt(traj, tl + E / 2));
  if (!a || !b || !m) return null;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ax = len > 1e-9 ? (b[0] - a[0]) / len : 1, ay = len > 1e-9 ? (b[1] - a[1]) / len : 0;
  const wid = Math.max(1.5, 2 * BALL_R * project.f / m[2]);
  const off = Math.abs((m[0] - a[0]) * ay - (m[1] - a[1]) * ax);
  return { x: sx / K, y: sy / K, len, wid, ax, ay, bent: len > 2 * wid && off >= 0.5 * wid, a, b };
}

// A detection for the pipeline (processed px of roi, sx/sy full px per
// processed px) from a streak (streakOf): its centre with gaussian noise of
// sigma px plus along px per px of its length along its axis.
export function streakCandidate(st, roi, sx, sy, rn, { sigma = 0.25, along = 0.02 } = {}) {
  const k = rn.gauss() * along * st.len;
  const x = st.x + k * st.ax + rn.gauss() * sigma, y = st.y + k * st.ay + rn.gauss() * sigma;
  const w = Math.abs(st.b[0] - st.a[0]) + st.wid, h = Math.abs(st.b[1] - st.a[1]) + st.wid;
  const d = st.wid / sx;
  return {
    x: (x - roi.x) / sx, y: (y - roi.y) / sy, area: Math.PI / 4 * d * d, w: w / sx, h: h / sy, weight: 100 * d * d,
    streak: { len: st.len / sx, wid: d, ax: st.ax, ay: st.ay, ends: null, bent: st.bent, peak: 40 },
  };
}

// project() for a sim camera (sim.js makeCamera), optionally mirrored left
// to right (a camera on the other side, as stroke-events.js does).
export function projector(cam, mirror = false) {
  const p = mirror
    ? (P) => { const q = cam.project([-P[0], P[1], P[2]]); return q && [cam.W - q[0], q[1], q[2]]; }
    : (P) => cam.project(P);
  p.f = cam.f;
  return p;
}

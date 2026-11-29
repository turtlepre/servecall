// Refines the tapped box corners by locating the white lines in the frame.
//
// For the centre service line, the singles sideline and the service line,
// brightness profiles are sampled across the line at many points along it.
// Every bright band in a profile is a candidate; straight lines are then
// fitted through the candidates robustly. The line's centre comes from the
// brightness-weighted centroid, and its outer edge (the side away from the
// box, which is the in/out boundary) lies half a line width (2.5 cm) beyond.
// Corners are intersections of the fitted lines; the net side has no painted
// line, so those two corners are only moved onto their fitted lines.
//
// The singles sideline has a neighbour: the doubles sideline 1.37 m outside
// it, which low cameras see only a few pixels away. Of two parallel lines the
// inner one is taken, and a line found alone is checked for a partner on its
// inner side before it is trusted.
//
// snapBackCourt (below) does the same for stroke mode, whose taps are the
// back-court corners: four painted line crossings.

import { homography, invert3, applyH, solve } from './geometry.js';
import { CORNERS, BOX_W, BOX_L } from './court.js';

const LUMA = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

// Bilinear luminance at continuous image coordinates; pixel j covers
// [j, j+1), so its value sits at j + 0.5.
function sampler(img) {
  const { data, width: w, height: h } = img;
  return (xc, yc) => {
    const x = xc - 0.5, y = yc - 0.5;
    if (x < 0 || y < 0 || x > w - 1.001 || y > h - 1.001) return NaN;
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const i = (y0 * w + x0) * 4;
    const a = LUMA(data, i), b = LUMA(data, i + 4);
    const c = LUMA(data, i + w * 4), d = LUMA(data, i + w * 4 + 4);
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  };
}

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
};

// All bright bands in a brightness profile: [{ pos, width, contrast }], with
// `pos` the brightness-weighted centre in profile steps. Lines are often only
// 1-3 px wide, where edge detectors are biased; the centroid is not.
function bands(profIn) {
  const n = profIn.length;
  const valid = profIn.filter((v) => !Number.isNaN(v));
  if (valid.length < 0.7 * n) return [];
  const fill = median(valid);
  const prof = profIn.map((v) => (Number.isNaN(v) ? fill : v));
  const sorted = [...prof].sort((a, b) => a - b);
  const lo = sorted[Math.floor(n * 0.3)], hi = sorted[n - 1];
  if (hi - lo < 25) return []; // no visible line
  const level = lo + 0.4 * (hi - lo);
  const out = [];
  let i = 0;
  while (i < n) {
    if (prof[i] <= level) { i++; continue; }
    let j = i;
    while (j < n - 1 && prof[j + 1] > level) j++;
    if (i > 3 && j < n - 4) {
      const side = [...prof.slice(Math.max(0, i - 10), i - 3), ...prof.slice(j + 4, Math.min(n, j + 11))];
      const bg = median(side);
      let sw = 0, sp = 0, peak = 0;
      for (let k = i - 3; k <= j + 3; k++) {
        const w = prof[k] - bg;
        if (w > 0) { sw += w; sp += w * k; }
        if (prof[k] - bg > peak) peak = prof[k] - bg;
      }
      if (sw > 0 && peak >= 20) out.push({ pos: sp / sw, width: j - i + 1, contrast: peak });
    }
    i = j + 1;
  }
  return out;
}

// Total-least-squares line through points: { px, py, nx, ny } (unit normal).
function fitLine(pts) {
  let mx = 0, my = 0;
  for (const p of pts) { mx += p.x; my += p.y; }
  mx /= pts.length; my /= pts.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of pts) {
    const dx = p.x - mx, dy = p.y - my;
    sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
  }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy); // direction of largest spread
  return { px: mx, py: my, nx: -Math.sin(ang), ny: Math.cos(ang) };
}

const dist = (L, x, y) => (x - L.px) * L.nx + (y - L.py) * L.ny;

// Best straight line through candidate points { x, y, i } where i is the
// profile a point came from; each profile supports a line at most once. The
// line must run within about 15 degrees of `dir` (minCos: the cosine of the
// largest angle allowed).
function bestLine(points, dir, minSupport, tol = 0.8, minCos = 0.966) {
  const closest = (L) => {
    const seen = new Map();
    for (const p of points) {
      const d = Math.abs(dist(L, p.x, p.y));
      if (d > tol) continue;
      const cur = seen.get(p.i);
      if (!cur || d < cur.d) seen.set(p.i, { p, d });
    }
    return seen;
  };
  let best = null;
  for (let a = 0; a < points.length; a++) {
    for (let b = a + 1; b < points.length; b++) {
      const P = points[a], Q = points[b];
      if (P.i === Q.i) continue;
      const dx = Q.x - P.x, dy = Q.y - P.y;
      const len = Math.hypot(dx, dy);
      if (len < 4) continue;
      if (Math.abs((dx * dir[0] + dy * dir[1]) / len) < minCos) continue;
      const seen = closest({ px: P.x, py: P.y, nx: -dy / len, ny: dx / len });
      if (!best || seen.size > best.size) best = seen;
    }
  }
  if (!best || best.size < minSupport) return null;
  let line = fitLine([...best.values()].map((e) => e.p));
  let inl = closest(line);
  if (inl.size < minSupport) return null;
  line = fitLine([...inl.values()].map((e) => e.p));
  inl = closest(line);
  if (inl.size < minSupport) return null;
  const pts = [...inl.values()].map((e) => e.p);
  const rms = Math.sqrt(pts.reduce((s, p) => s + dist(line, p.x, p.y) ** 2, 0) / pts.length);
  return { line, points: pts, support: pts.length, rms, contrast: median(pts.map((p) => p.contrast)) };
}

function intersect(A, B) {
  // A: nx*x + ny*y = nx*px + ny*py
  const ca = A.nx * A.px + A.ny * A.py, cb = B.nx * B.px + B.ny * B.py;
  const det = A.nx * B.ny - A.ny * B.nx;
  if (Math.abs(det) < 1e-9) return null;
  return [(ca * B.ny - A.ny * cb) / det, (A.nx * cb - ca * B.nx) / det];
}

function lineThrough(p, q) {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  const len = Math.hypot(dx, dy);
  return { px: p[0], py: p[1], nx: -dy / len, ny: dx / len };
}

// Line geometry in box coordinates: each line's outer edge is the boundary;
// the line itself is 5 cm wide and lies inside it.
const LINE_HALF = 0.025;
const DOUBLES_GAP = 1.37; // singles to doubles sideline, metres
// Where the singles sideline lies in a box whose sideline corners were tapped
// on the doubles sideline: that box is stretched by (BOX_W + gap) / BOX_W.
const SINGLES_IN = BOX_W * BOX_W / (BOX_W + DOUBLES_GAP);

// pts: 4 tapped corners in CORNERS order (net-centre, net-side, service-side,
// service-centre). radius: how far (video px) a line may be from the taps.
// Returns { pts, found, snapped, movedSide, moved }:
//   found:     which of 'center' | 'side' | 'service' were located
//   snapped:   per corner, whether it now sits on fitted lines
//   movedSide: the sideline corners were tapped on the doubles sideline and
//              have been moved in to the singles sideline
export function snapCorners(img, pts, { radius = 14, samples = 28 } = {}) {
  const get = sampler(img);
  const inside = [(pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) / 4, (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) / 4];
  const H0 = homography(CORNERS.map((c) => c.uv), pts);
  const H0inv = H0 && invert3(H0);
  if (!H0inv) return { pts: pts.map((p) => [...p]), found: [], snapped: [false, false, false, false], movedSide: false, moved: [0, 0, 0, 0] };
  const step = 0.5;

  // Candidate edge points for the line from p to q: band centres shifted out
  // by half a line width. `outSign`/`axis` say which way is outwards in box
  // coordinates for that line.
  function candidates(p, q, axis, outSign, R) {
    const dx = q[0] - p[0], dy = q[1] - p[1];
    const len = Math.hypot(dx, dy);
    if (len < 20) return null;
    let nx = -dy / len, ny = dx / len;
    const mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2;
    if ((inside[0] - mx) * nx + (inside[1] - my) * ny > 0) { nx = -nx; ny = -ny; } // outwards
    const nS = Math.round((2 * R) / step) + 1;
    const points = [];
    for (let k = 0; k < samples; k++) {
      const f = 0.12 + 0.76 * k / (samples - 1);
      const cx = p[0] + dx * f, cy = p[1] + dy * f;
      const prof = new Array(nS);
      for (let i = 0; i < nS; i++) {
        const s = -R + i * step;
        prof[i] = get(cx + nx * s, cy + ny * s);
      }
      for (const b of bands(prof)) {
        const sc = -R + b.pos * step;
        const ex = cx + nx * sc, ey = cy + ny * sc;
        // half a line width towards the outer edge, in pixels along the normal
        const [u, v] = applyH(H0inv, ex, ey);
        const [x2, y2] = axis === 'u' ? applyH(H0, u + outSign * LINE_HALF, v) : applyH(H0, u, v + outSign * LINE_HALF);
        const hw = (x2 - ex) * nx + (y2 - ey) * ny;
        if (!(hw > 0 && hw < 10)) continue;
        points.push({ x: ex + nx * hw, y: ey + ny * hw, i: k, contrast: b.contrast });
      }
    }
    return { points, dir: [dx / len, dy / len], n: [nx, ny], mid: [mx, my] };
  }

  const minSupport = Math.max(6, Math.round(samples * 0.45));

  function single(p, q, axis, outSign) {
    const c = candidates(p, q, axis, outSign, radius);
    if (!c) return null;
    const fit = bestLine(c.points, c.dir, minSupport);
    return fit && fit.rms <= 1.0 ? fit : null;
  }

  // Sideline: the inner of two parallel lines when both are in reach.
  function sideline() {
    const c = candidates(pts[1], pts[2], 'u', +1, radius);
    if (!c) return null;
    const first = bestLine(c.points, c.dir, minSupport);
    if (!first || first.rms > 1.0) return null;
    const used = new Set(first.points);
    const second = bestLine(c.points.filter((p) => !used.has(p)), c.dir, minSupport);
    const outPos = (fit) => dist(fit.line, c.mid[0], c.mid[1]) * (fit.line.nx * c.n[0] + fit.line.ny * c.n[1]);
    // dist(line, mid) is the midpoint's offset from the line along the line's
    // normal; flip to the outward normal and negate to get the line's offset
    // from the midpoint (positive = further out).
    if (second && second.rms <= 1.0 && second.contrast >= 0.4 * first.contrast) {
      return -outPos(first) <= -outPos(second) ? first : second;
    }
    return first;
  }

  // Is there a parallel painted line where the singles sideline would be if
  // `fit` were the doubles sideline? If so, return the fit of that line.
  function innerPartner(fit) {
    const a = fit.points[0], b = fit.points[fit.points.length - 1];
    const along = Math.hypot(b.x - a.x, b.y - a.y);
    if (along < 20) return null;
    // outward normal of the fitted line
    let nx = fit.line.nx, ny = fit.line.ny;
    if ((inside[0] - fit.line.px) * nx + (inside[1] - fit.line.py) * ny > 0) { nx = -nx; ny = -ny; }
    const points = [];
    let tried = 0;
    for (let k = 0; k < samples; k++) {
      const f = k / (samples - 1);
      const x = a.x + (b.x - a.x) * f, y = a.y + (b.y - a.y) * f;
      const [u, v] = applyH(H0inv, x, y);
      // The tapped box is stretched if its side is the doubles line, so the
      // partner lies between 0.9 and 1.5 "box metres" in. Look across that
      // zone at right angles to the fitted line.
      const far = applyH(H0, u - 1.5, v), near = applyH(H0, u - 0.9, v);
      const sFar = (far[0] - x) * nx + (far[1] - y) * ny, sNear = (near[0] - x) * nx + (near[1] - y) * ny;
      if (!(sFar < sNear && sNear < -2 && sFar > -400)) continue;
      tried++;
      const pad = Math.max(6, 0.4 * (sNear - sFar));
      const s0 = sFar - pad, s1 = Math.min(-1.5, sNear + pad);
      const nS = Math.round((s1 - s0) / step) + 1;
      const prof = new Array(nS);
      for (let i = 0; i < nS; i++) {
        const sv = s0 + i * step;
        prof[i] = get(x + nx * sv, y + ny * sv);
      }
      for (const bd of bands(prof)) {
        if (bd.contrast < 0.4 * fit.contrast) continue;
        const sv = s0 + bd.pos * step;
        if (sv < sFar - 1 || sv > sNear + 1) continue;
        const ex = x + nx * sv, ey = y + ny * sv;
        const [eu, ev] = applyH(H0inv, ex, ey);
        const [x2, y2] = applyH(H0, eu + LINE_HALF, ev);
        const hw = (x2 - ex) * nx + (y2 - ey) * ny;
        if (!(hw > 0 && hw < 10)) continue;
        points.push({ x: ex + nx * hw, y: ey + ny * hw, i: k, contrast: bd.contrast });
      }
    }
    if (tried < minSupport) return null;
    const dir = [(b.x - a.x) / along, (b.y - a.y) / along];
    const partner = bestLine(points, dir, Math.max(6, Math.round(tried * 0.55)));
    return partner && partner.rms <= 1.0 ? partner : null;
  }

  const fits = {
    center: single(pts[0], pts[3], 'u', -1),
    side: sideline(),
    service: single(pts[3], pts[2], 'v', +1),
  };
  // How far this player's taps are off (per axis): the tap where two fitted
  // lines cross, and the distance of taps from lines they lie on whichever
  // sideline was tapped. (No such evidence: a few pixels, a careful tap.)
  function tapError() {
    const offs = [];
    if (fits.center) offs.push(dist(fits.center.line, pts[0][0], pts[0][1]));
    if (fits.service) offs.push(dist(fits.service.line, pts[2][0], pts[2][1]));
    const c4 = fits.center && fits.service ? intersect(fits.center.line, fits.service.line) : null;
    if (c4) offs.push(c4[0] - pts[3][0], c4[1] - pts[3][1]);
    return offs.length ? Math.max(3, Math.sqrt(offs.reduce((a, x) => a + x * x, 0) / offs.length)) : 6;
  }

  // Were the sideline corners tapped on the doubles sideline? The evidence is
  // weighed against this player's tap error (log odds, each part capped: a
  // finger can land far off now and then):
  //   corner 3, where two fitted lines cross: is the crossing nearer the tap
  //     (singles) or where a tap on the doubles line puts the singles corner,
  //     an alley along the service line? This is the strong part.
  //   corner 2: a tap on the doubles line lies an alley outside the fitted
  //     sideline. Weak: from low down or from beside the court that is a few
  //     pixels, no more than a finger's error.
  // Without clear evidence the singles line the player was asked to tap is
  // assumed.
  const alley2 = applyH(H0, SINGLES_IN, 0), alley3 = applyH(H0, SINGLES_IN, BOX_L);
  let movedSide = false;
  if (fits.side) {
    const partner = innerPartner(fits.side);
    if (partner) fits.side = partner;
    const sigma = Math.max(4, tapError()), twoVar = 2 * sigma * sigma;
    const cap = (x, m) => Math.max(-m, Math.min(m, x));
    const outward = -Math.sign(dist(fits.side.line, inside[0], inside[1])) || 1;
    const sq = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
    const c3 = intersect(fits.side.line, fits.service ? fits.service.line : lineThrough(pts[3], pts[2]));
    const e3 = c3 ? cap((sq(c3, pts[2]) - sq(c3, alley3)) / twoVar, 4) : 0;
    const d2 = outward * dist(fits.side.line, pts[1][0], pts[1][1]);
    const da = outward * dist(fits.side.line, alley2[0], alley2[1]);
    const e2 = cap((d2 * d2 - da * da) / twoVar, 1);
    movedSide = e2 + e3 > Math.log(9); // (9 to 1 for the singles line)
  }

  const L = {
    center: fits.center ? fits.center.line : lineThrough(pts[0], pts[3]),
    side: fits.side ? fits.side.line : lineThrough(pts[1], pts[2]),
    service: fits.service ? fits.service.line : lineThrough(pts[3], pts[2]),
  };
  // Net-side corners have no crossing line. Slide each tap onto its fitted
  // line instead of intersecting with the tapped net line, which would
  // magnify tap error where the lines meet at a shallow angle. A net-side
  // tap on the doubles line first goes an alley along the tapped net edge.
  const project = (Ln, p) => {
    const d = dist(Ln, p[0], p[1]);
    return [p[0] - d * Ln.nx, p[1] - d * Ln.ny];
  };
  const from2 = movedSide ? alley2 : pts[1];
  const cand = [
    fits.center ? project(L.center, pts[0]) : null,
    fits.side ? project(L.side, from2) : null,
    fits.side || fits.service ? intersect(L.side, L.service) : null,
    fits.center || fits.service ? intersect(L.center, L.service) : null,
  ];
  // A corner fixed by two fitted lines is trusted as far as lines can be
  // found; one that still leans on a tapped line may only move a little.
  // After a tap on the doubles line: an alley's width more.
  const far = (a, p) => Math.hypot(a[0] - p[0], a[1] - p[1]);
  const reach = [radius, movedSide ? far(alley2, pts[1]) + radius : radius, movedSide ? far(alley3, pts[2]) + 2 * radius : 2 * radius, 2 * radius];
  const both = [true, true, !!(fits.side && fits.service), !!(fits.center && fits.service)];
  const snapped = [false, false, false, false];
  const took = [false, false, false, false];
  const out = pts.map((p, i) => {
    const c = cand[i];
    if (!c) return [p[0], p[1]];
    const limit = both[i] ? reach[i] : Math.min(reach[i], radius);
    if (far(c, p) > limit) return [p[0], p[1]];
    snapped[i] = both[i];
    took[i] = true;
    return c;
  });
  // One end of the sideline (or centre line) on the fitted line and the other
  // still on its tap would skew the box: the net-side corner follows the
  // service-line corner onto the line, or, far off, both keep their taps.
  for (const [n, sv, key, src] of [[1, 2, 'side', from2], [0, 3, 'center', pts[0]]]) {
    if (!took[sv] || took[n] || !fits[key]) continue;
    const c = project(L[key], src);
    if (far(c, pts[n]) <= reach[n] + 2 * radius) {
      out[n] = c;
      snapped[n] = took[n] = true;
    } else {
      out[sv] = [pts[sv][0], pts[sv][1]];
      snapped[sv] = took[sv] = false;
    }
  }
  return {
    pts: out,
    found: ['center', 'side', 'service'].filter((k) => fits[k]),
    snapped,
    movedSide,
    moved: out.map((c, i) => Math.hypot(c[0] - pts[i][0], c[1] - pts[i][1])),
  };
}

// ---- Back court (stroke mode) ----------------------------------------------
//
// Stroke calibration taps the far back court where the baseline and the
// service line meet the two singles sidelines. All four corners are crossings
// of painted lines, so unlike the service box each one comes from two fitted
// lines and no tap position along a line is kept. Court coordinates (u, v):
// u across the court, v from the net. Lines count with their outer edges, the
// service line with its back edge (the side facing the baseline), where the
// back court begins. These constants are kept here so that snapping does not
// depend on the mode profiles; the caller's `uv` says which tap is which.
const SINGLES_U = 4.115; // singles sideline, outer edge
const DOUBLES_U = 5.485; // doubles sideline, outer edge
const BASE_V = 11.885; // baseline, outer edge
const SERVICE_V = 6.40; // service line, back edge
const ALLEY = DOUBLES_U - SINGLES_U; // 1.37 m
const BACK_UV = [[SINGLES_U, BASE_V], [-SINGLES_U, BASE_V], [-SINGLES_U, SERVICE_V], [SINGLES_U, SERVICE_V]];
// A sideline whose baseline corner was tapped on the doubles line (the
// court's outer corner) and whose service-line corner on the singles line
// runs up to about 30 degrees off the singles line on screen.
const SIDE_COS = Math.cos(40 * Math.PI / 180);

// Bright bands in a profile like bands(), each judged against its own
// surroundings. bands() puts its level between the profile's 30th percentile
// and its brightest sample, so a profile that runs on into a large dark area
// (the fence behind a far line, a shadow) loses every line in it. Here the
// background is the profile with every bright stretch narrower than
// 2 * half + 1 samples taken out (a grey-level opening); each band runs where
// the profile stands above it by 40% of the band's own peak.
function ridges(profIn, half) {
  const n = profIn.length;
  const valid = profIn.filter((v) => !Number.isNaN(v));
  if (valid.length < 0.7 * n) return [];
  const fill = median(valid);
  const prof = profIn.map((v) => (Number.isNaN(v) ? fill : v));
  // sliding minimum (sign 1) or maximum (sign -1) over i - half .. i + half
  const slide = (a, sign) => {
    const res = new Array(n), q = new Int32Array(n);
    let h = 0, t = 0, next = 0;
    for (let i = 0; i < n; i++) {
      for (const end = Math.min(n - 1, i + half); next <= end; next++) {
        while (t > h && sign * a[q[t - 1]] >= sign * a[next]) t--;
        q[t++] = next;
      }
      while (q[h] < i - half) h++;
      res[i] = a[q[h]];
    }
    return res;
  };
  const bg = slide(slide(prof, 1), -1);
  const e = prof.map((v, i) => v - bg[i]);
  const peaks = [];
  for (let i = 1; i < n - 1; i++) if (e[i] >= 20 && e[i] >= e[i - 1] && e[i] >= e[i + 1]) peaks.push(i);
  peaks.sort((a, b) => e[b] - e[a]);
  const taken = new Uint8Array(n);
  const out = [];
  for (const p of peaks) {
    if (taken[p]) continue;
    let i = p, j = p;
    while (i > 0 && e[i - 1] > 0.4 * e[p]) i--;
    while (j < n - 1 && e[j + 1] > 0.4 * e[p]) j++;
    taken.fill(1, i, j + 1);
    if (!(i > 3 && j < n - 4)) continue;
    // centre and contrast as in bands(), against the samples beside the band
    const bgSide = median([...prof.slice(Math.max(0, i - 10), i - 3), ...prof.slice(j + 4, Math.min(n, j + 11))]);
    let sw = 0, sp = 0, peak = 0;
    for (let k = i - 3; k <= j + 3; k++) {
      const w = prof[k] - bgSide;
      if (w > 0) { sw += w; sp += w * k; }
      if (w > peak) peak = w;
    }
    if (sw > 0 && peak >= 20) out.push({ pos: sp / sw, width: j - i + 1, contrast: peak, area: sw });
  }
  return out;
}

// The affine court-to-screen mapping closest to four corners (least squares).
function affineFit(uv, pts) {
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bx = [0, 0, 0], by = [0, 0, 0];
  for (let i = 0; i < uv.length; i++) {
    const r = [uv[i][0], uv[i][1], 1];
    for (let a = 0; a < 3; a++) {
      for (let b = 0; b < 3; b++) M[a][b] += r[a] * r[b];
      bx[a] += r[a] * pts[i][0];
      by[a] += r[a] * pts[i][1];
    }
  }
  const x = solve(M, bx), y = solve(M, by);
  return x && y ? [...x, ...y, 0, 0, 1] : null;
}

// The court-to-screen mapping through four corners: { H, Hinv }. Corners a
// finger's width off at a grazing view can put the mapping's horizon (where
// the far distance of the court plane lands on screen) on the court itself,
// with scales of any size and sign around it. Then the affine mapping closest
// to the corners stands in: wrong by the perspective, but sane everywhere.
function courtMapping(uv, quad) {
  const H = quad.every(Boolean) ? homography(uv, quad) : null;
  const Hinv = H && invert3(H);
  if (Hinv) {
    // signed distance (px) of screen points from the horizon
    const [a, b, c] = [Hinv[6], Hinv[7], Hinv[8]];
    const n = Math.hypot(a, b);
    let side = 0, clear = true;
    for (let k = 0; k < 4 && clear && n > 1e-12; k++) {
      const p = quad[k], q = quad[(k + 1) % 4];
      for (let t = 0; t <= 10; t++) {
        const d = (a * (p[0] + (q[0] - p[0]) * t / 10) + b * (p[1] + (q[1] - p[1]) * t / 10) + c) / n;
        if (!side) side = Math.sign(d) || 1;
        if (side * d < 10) { clear = false; break; }
      }
    }
    if (clear) return { H, Hinv };
  }
  const A = quad.every(Boolean) ? affineFit(uv, quad) : null;
  const Ainv = A && invert3(A);
  return Ainv ? { H: A, Hinv: Ainv } : null;
}

// pts: the 4 tapped corners. uv: their court coordinates in the same order
// (the mode's tap order: baseNear, baseFar, serviceFar, serviceNear, with u
// mirrored for a camera on the -u side). radius: how far (video px) a line may
// be from the taps; no corner moves further than that from its tap, except
// in to the singles line from a tap on the doubles line.
// Returns { pts, found, snapped, moved, movedSide, movedSides }:
//   found:      which of 'base' | 'sideNear' | 'sideFar' | 'service' were located
//   snapped:    per corner, whether it now sits on two fitted lines
//   moved:      per corner, how far it moved (px)
//   movedSide:  sideline corners were tapped on the doubles sideline and have
//               been moved in to the singles sideline
//   movedSides: the sidelines that happened to ('sideNear' | 'sideFar')
export function snapBackCourt(img, pts, { uv = BACK_UV, radius = 14, samples = 28 } = {}) {
  const taps = pts.map((p) => [p[0], p[1]]);
  const unchanged = { pts: taps.map((p) => [...p]), found: [], snapped: [false, false, false, false], moved: [0, 0, 0, 0], movedSide: false, movedSides: [] };
  // uv must go round a court rectangle: its edges alternately along u and v.
  const along = (k) => {
    const a = uv[k], b = uv[(k + 1) % 4];
    return Math.abs(a[1] - b[1]) < 1e-6 ? 'u' : Math.abs(a[0] - b[0]) < 1e-6 ? 'v' : null;
  };
  if (uv.length !== 4 || ![0, 1, 2, 3].every((k) => along(k) && along(k) !== along((k + 1) % 4))) return unchanged;
  // Court <-> screen mapping, through the taps at first and through the
  // fitted corners once there are some.
  let map = courtMapping(uv, taps);
  if (!map) return unchanged;
  let est = taps; // the corners as known so far
  const get = sampler(img);
  const step = 0.5;
  const toImg = (u, v) => applyH(map.H, u, v);
  const toCourt = (x, y) => applyH(map.Hinv, x, y);
  const inside = [(taps[0][0] + taps[1][0] + taps[2][0] + taps[3][0]) / 4, (taps[0][1] + taps[1][1] + taps[2][1] + taps[3][1]) / 4];
  const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  // Line k runs from corner k to corner k + 1. `axis` is the court
  // coordinate that is constant along it; `dir` points from the middle of the
  // paint to the edge that counts (outwards, except on the service line).
  const lines = [0, 1, 2, 3].map((k) => {
    const a = uv[k], b = uv[(k + 1) % 4];
    const axis = Math.abs(a[1] - b[1]) < 1e-6 ? 'v' : 'u';
    const value = axis === 'v' ? a[1] : a[0];
    const role = axis === 'v'
      ? (Math.abs(value - BASE_V) <= Math.abs(value - SERVICE_V) ? 'base' : 'service')
      : (Math.abs(value - uv[0][0]) < 1e-6 ? 'sideNear' : 'sideFar');
    return { k, a: k, b: (k + 1) % 4, axis, role, side: axis === 'u', dir: axis === 'v' ? 1 : Math.sign(value) || 1, width: 2 * LINE_HALF, fit: null };
  });
  if (new Set(lines.map((L) => L.role)).size !== 4) return unchanged;
  const nbrs = (L) => [lines[(L.k + 3) % 4], lines[(L.k + 1) % 4]];
  // A court point moved by d metres across line L, towards its counted edge.
  const across = (L, [u, v], d) => (L.axis === 'v' ? [u, v + L.dir * d] : [u + L.dir * d, v]);
  // The line as known so far: its fitted counted edge, or the tapped edge.
  const current = (L) => (L.fit ? L.fit.line : lineThrough(taps[L.a], taps[L.b]));

  // Narrows the stretch [lo, hi] of the profile c + s*n to the court side of
  // a fitted neighbouring line A, clear of A's paint (which lies inside the
  // counted edge, except on the service line). Near a corner the neighbour
  // crosses the profile, and from a low camera it meets this line at a
  // shallow angle: unmasked, it could pass for this line or its partner.
  function clearOf(T, A, c, n, lo, hi) {
    if (!A.fit) return [lo, hi];
    // The service line ends at the singles sidelines: where it meets one at
    // an obtuse angle on screen, its paint lies behind the sideline's
    // profiles and only its (unpainted) extension crosses them, out where
    // the doubles line runs.
    if (T.side && A.role === 'service') {
      const k = T.a === A.a || T.a === A.b ? T.a : T.b;
      const p = est[(k + 3) % 4], q = est[(k + 1) % 4], o = est[k];
      if ((p[0] - o[0]) * (q[0] - o[0]) + (p[1] - o[1]) * (q[1] - o[1]) <= 0) return [lo, hi];
    }
    const LA = A.fit.line;
    let mx = LA.nx, my = LA.ny;
    if (dist(LA, inside[0], inside[1]) < 0) { mx = -mx; my = -my; }
    const k = n[0] * mx + n[1] * my;
    const d0 = (c[0] - LA.px) * mx + (c[1] - LA.py) * my;
    let wpx = 0;
    if (A.role !== 'service') {
      const s = Math.abs(k) > 1e-6 ? -d0 / k : 0; // where the profile meets A
      const x = c[0] + n[0] * s, y = c[1] + n[1] * s;
      const q2 = toImg(...across(A, toCourt(x, y), -A.width));
      wpx = Math.min(40, Math.abs((q2[0] - x) * mx + (q2[1] - y) * my)) || 0;
    }
    const margin = wpx + 2;
    if (k > 1e-6) return [Math.max(lo, (margin - d0) / k), hi];
    if (k < -1e-6) return [lo, Math.min(hi, (margin - d0) / k)];
    return d0 >= margin ? [lo, hi] : [lo, lo - 1];
  }

  // Candidate points on the counted edge of line L: brightness profiles
  // across its tapped edge, every bright band in them shifted by half the
  // paint width. `inward`: how far (metres) the profiles reach further in,
  // where the singles line lies if the doubles line was tapped.
  function candidates(L, inward) {
    const p = taps[L.a], q = taps[L.b];
    const dx = q[0] - p[0], dy = q[1] - p[1];
    const len = Math.hypot(dx, dy);
    if (len < 20) return null;
    let nx = -dy / len, ny = dx / len; // +n: towards the counted edge
    const mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    const m2 = toImg(...across(L, toCourt(...mid), 0.1));
    if ((m2[0] - mid[0]) * nx + (m2[1] - mid[1]) * ny < 0) { nx = -nx; ny = -ny; }
    const n = [nx, ny];
    const points = [];
    let usable = 0;
    for (let k = 0; k < samples; k++) {
      const f = 0.12 + 0.76 * k / (samples - 1);
      const c = [p[0] + dx * f, p[1] + dy * f];
      const cuv = toCourt(c[0], c[1]);
      const px = (d) => { const e = toImg(...across(L, cuv, d)); return (e[0] - c[0]) * nx + (e[1] - c[1]) * ny; };
      const wpx = px(L.role === 'base' ? 0.11 : 0.06); // the widest paint expected
      const inPx = inward ? -px(-inward) : 0;
      if (!(wpx > 0 && wpx < 60 && inPx >= 0 && inPx < 800)) continue;
      let lo = -(radius + wpx + inPx + 8), hi = radius + 8;
      for (const A of nbrs(L)) [lo, hi] = clearOf(L, A, c, n, lo, hi);
      if (!(hi - lo >= 12)) continue;
      usable++;
      const nS = Math.floor((hi - lo) / step) + 1;
      const prof = new Array(nS);
      for (let t = 0; t < nS; t++) prof[t] = get(c[0] + nx * (lo + t * step), c[1] + ny * (lo + t * step));
      // (the opening must clear the widest paint, even where a stand-in
      // mapping underestimates it)
      const found = ridges(prof, Math.ceil(Math.max(wpx + 3, 8) / step));
      for (const bd of found) {
        const s = lo + bd.pos * step;
        const ex = c[0] + nx * s, ey = c[1] + ny * s;
        // Half the paint width further along the profile lies the counted
        // edge. The court's cross direction runs obliquely on screen (along
        // the line, nearly, at a shallow corner) and the profile need not be
        // square to the line, so step to where the profile meets the edge.
        const euv = toCourt(ex, ey);
        const e2 = toImg(...across(L, euv, L.width / 2));
        const t = toImg(L.axis === 'v' ? euv[0] + 0.1 : euv[0], L.axis === 'u' ? euv[1] + 0.1 : euv[1]);
        const tx = t[0] - ex, ty = t[1] - ey;
        const hw = ((e2[0] - ex) * ty - (e2[1] - ey) * tx) / (nx * ty - ny * tx);
        if (!(hw > 0 && hw < 30)) continue;
        if (s + hw < -(radius + inPx + 2) || s + hw > radius + 2) continue;
        points.push({
          x: ex + nx * hw, y: ey + ny * hw, i: k, contrast: bd.contrast,
          ppm: hw / (L.width / 2), wide: (bd.area * step) / bd.contrast,
        });
      }
    }
    return { points, usable, dir: [dx / len, dy / len], n, mid };
  }

  // Where along the profile through the tapped edge's middle a fitted line
  // lies (+ = towards the counted edge).
  const offset = (c, fit) => -dist(fit.line, c.mid[0], c.mid[1]) / (fit.line.nx * c.n[0] + fit.line.ny * c.n[1]);

  function locate(L) {
    // A sideline is looked for an alley further in (and at a steeper angle)
    // only between a fitted baseline and service line, which mask off
    // everything else that could pass for a second sideline.
    const fenced = L.side && nbrs(L).every((A) => A.fit);
    const c = candidates(L, fenced ? 1.5 : 0);
    if (!c || c.usable < 8) return null;
    const need = Math.max(6, Math.round(c.usable * 0.45));
    if (!L.side) {
      const fit = bestLine(c.points, c.dir, need);
      return fit && fit.rms <= 1.0 ? fit : null;
    }
    // Sideline: the singles line is the inner of two parallel lines, the
    // doubles line 1.37 m outside it.
    const cos = fenced ? SIDE_COS : 0.966;
    const first = bestLine(c.points, c.dir, need, 0.8, cos);
    if (!first || first.rms > 1.0) return null;
    // The partner may show in fewer profiles: far sidelines are a fraction
    // of a pixel wide, and the pair below is evidence enough.
    const used = new Set(first.points);
    const second = bestLine(c.points.filter((pt) => !used.has(pt)), c.dir, Math.max(6, Math.round(c.usable * 0.3)), 0.8, cos);
    if (!second || second.rms > 1.0 || second.contrast < 0.4 * first.contrast) return first; // unpaired
    // Spread along the stretch, not bunched at one end. (A singles line found
    // from doubles taps is cut short by the baseline: where the profiles
    // start, near the doubles corner, it has not begun yet.)
    const ks = second.points.map((pt) => pt.i);
    if (Math.max(...ks) - Math.min(...ks) < 0.3 * samples) return first;
    // Both must look like the two sidelines of one side: nearly parallel on
    // screen and roughly an alley apart. (In tapped metres at first, which
    // far taps a finger's width off can stretch twofold.)
    if (Math.abs(first.line.nx * second.line.nx + first.line.ny * second.line.ny) < 0.966) return first;
    for (const f of [0.2, 0.8]) {
      const p = taps[L.a], q = taps[L.b];
      const x = p[0] + (q[0] - p[0]) * f, y = p[1] + (q[1] - p[1]) * f;
      const on = (fit) => { const d = dist(fit.line, x, y); return toCourt(x - d * fit.line.nx, y - d * fit.line.ny); };
      const gap = Math.abs(on(first)[0] - on(second)[0]);
      if (!(gap > 0.5 && gap < 3)) return first;
    }
    const [inner, outer] = offset(c, first) <= offset(c, second) ? [first, second] : [second, first];
    inner.paired = true;
    inner.partner = outer.line;
    return inner;
  }

  // Baselines may be up to 10 cm wide (the other lines 5 cm), and the
  // counted edge is half the paint width out from the paint's middle. The
  // brightness a line adds across a profile, summed, is its width times its
  // contrast, however blurred. Where some paint is wide enough on screen to
  // show its full contrast (2.5 px or more), that contrast turns the
  // baseline's summed brightness into its width.
  function paintWidth(L) {
    const wide = lines.filter((A) => A.fit).flatMap((A) => A.fit.points).filter((pt) => pt.wide >= 2.5);
    if (wide.length < 4) return L.width;
    const contrast = median(wide.map((pt) => pt.contrast));
    const w = L.fit.points.map((pt) => (pt.wide * pt.contrast) / contrast / pt.ppm);
    return Math.max(0.025, Math.min(0.11, median(w)));
  }

  // Corner k is where lines k - 1 and k cross. With one of them not found:
  // where the found sideline crosses the tapped line (baseline and service
  // line taps lie on those lines even when meant for the doubles corner), or
  // the tap slid square onto the found baseline or service line (crossing
  // the tapped sideline instead would magnify the tap error where the two
  // meet at a shallow angle).
  const pair = (k) => [lines[(k + 3) % 4], lines[k]];
  const corner = (k) => {
    const [A, B] = pair(k);
    const V = A.side ? B : A, S = A.side ? A : B;
    if (V.fit && !S.fit) {
      const L = V.fit.line, d = dist(L, taps[k][0], taps[k][1]);
      return [taps[k][0] - d * L.nx, taps[k][1] - d * L.ny];
    }
    return intersect(current(A), current(B));
  };
  const corners = () => [0, 1, 2, 3].map(corner);

  const vLines = lines.filter((L) => !L.side), sLines = lines.filter((L) => L.side);
  // Each round looks for the lines afresh, the court mapped through the
  // corners of the round before: taps a finger off, or on the doubles line,
  // distort the tapped mapping (and so the paint widths and the reach of the
  // search). Until the corners settle, three rounds at most.
  // A line found in one round but missed in the next (a far line a fraction
  // of a pixel wide shows in some profiles only) keeps its earlier fit.
  for (let round = 0; round < 3; round++) {
    for (const L of vLines) {
      L.fit = locate(L) || L.fit;
      if (L.fit && L.role === 'base') {
        const w = paintWidth(L);
        if (Math.abs(w - L.width) > 0.004) { L.width = w; L.fit = locate(L) || L.fit; }
      }
    }
    for (const L of sLines) L.fit = locate(L) || L.fit;
    const next = corners();
    if (!lines.some((L) => L.fit) || !next.every(Boolean)) break;
    const settled = next.every((c, k) => far(c, est[k]) < 0.05);
    est = next;
    if (settled) break;
    map = courtMapping(uv, est) || map;
  }
  if (!lines.some((L) => L.fit)) return unchanged;

  // A sideline found on its own could be the doubles line with the singles
  // line too faint to see. If the taps lie where the singles line would then
  // be (an alley in from the line found), it is not trusted: those corners
  // keep to the tapped sideline.
  const at = (u) => {
    const c = corners();
    const Hf = c.every(Boolean) && homography(uv, c);
    return Hf ? uv.map(([cu, v]) => applyH(Hf, Math.sign(cu) * u, v)) : null;
  };
  const sq = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
  for (const S of sLines) {
    if (!S.fit || S.fit.paired || !corners().every(Boolean)) continue;
    const c = corners(), inner = at(SINGLES_U - ALLEY), outer = at(DOUBLES_U);
    if (!inner || !outer) continue;
    const e = (P) => sq(taps[S.a], P[S.a]) + sq(taps[S.b], P[S.b]);
    if (e(inner) < e(c) && e(inner) < e(outer)) S.fit = null;
  }
  if (!lines.some((L) => L.fit)) return unchanged;

  est = corners();
  // Where the doubles sideline meets the other line at each corner: a tap
  // there was meant for this corner, on the wrong sideline. The doubles line
  // itself where it was found, else an alley out through the fitted corners.
  const viaH = at(DOUBLES_U) || [null, null, null, null];
  const dbl = [0, 1, 2, 3].map((k) => {
    const [A, B] = pair(k);
    const S = A.side ? A : B, V = A.side ? B : A;
    return S.fit && S.fit.partner ? intersect(S.fit.partner, current(V)) : viaH[k];
  });
  const out = taps.map((p) => [...p]);
  const snapped = [false, false, false, false], took = [false, false, false, false], movedIn = [false, false, false, false];
  for (let k = 0; k < 4; k++) {
    const [A, B] = pair(k);
    const nFit = (A.fit ? 1 : 0) + (B.fit ? 1 : 0);
    if (!est[k] || !nFit) continue;
    const S = A.side ? A : B;
    const dS = far(est[k], taps[k]);
    const dD = S.fit && dbl[k] ? far(dbl[k], taps[k]) : Infinity;
    if (Math.min(dS, dD) > radius) continue;
    out[k] = est[k];
    took[k] = true;
    snapped[k] = nFit === 2;
    movedIn[k] = dD < dS;
  }
  // A sideline moved in from the doubles line at one end, its other end left
  // on the doubles line (that tap beyond reach), would skew the court by an
  // alley: then both of its corners keep their taps.
  const onDoubles = (k) => dbl[k] && est[k] && far(dbl[k], taps[k]) < far(est[k], taps[k]);
  for (const S of sLines) {
    if ((movedIn[S.a] && !took[S.b] && onDoubles(S.b)) || (movedIn[S.b] && !took[S.a] && onDoubles(S.a))) {
      for (const k of [S.a, S.b]) { out[k] = [...taps[k]]; took[k] = snapped[k] = movedIn[k] = false; }
    }
  }
  // Reported when the two taps together lie nearer the doubles line, or one
  // of them clearly does (the baseline corner tapped at the court's outer
  // corner, say): not for a finger merely leaning that way.
  const nearer = (S) => dbl[S.a] && dbl[S.b] && sq(taps[S.a], dbl[S.a]) + sq(taps[S.b], dbl[S.b]) < sq(taps[S.a], est[S.a]) + sq(taps[S.b], est[S.b]);
  const clearly = (k) => movedIn[k] && 3 * far(dbl[k], taps[k]) < far(est[k], taps[k]);
  const movedSides = sLines.filter((S) => (movedIn[S.a] || movedIn[S.b]) && (nearer(S) || clearly(S.a) || clearly(S.b))).map((S) => S.role);
  return {
    pts: out,
    found: ['base', 'sideNear', 'sideFar', 'service'].filter((r) => lines.some((L) => L.role === r && L.fit)),
    snapped,
    moved: out.map((c, k) => far(c, taps[k])),
    movedSide: movedSides.length > 0,
    movedSides,
  };
}

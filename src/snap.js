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
// Which of the lines along a side is its singles sideline (rather than the
// doubles line, the next court's or another sport's line) is read from the
// paint around them, not from where the taps are: see "Which sideline is
// which" below.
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
// in to the singles line from a tap on the doubles line, and only where the
// paint shows which of the two lines is which.
// Returns { pts, found, snapped, moved, movedSide, movedSides, onDoubles }:
//   found:      which of 'base' | 'sideNear' | 'sideFar' | 'service' were
//               located and used for at least one corner
//   snapped:    per corner, whether it now sits on two fitted lines
//   moved:      per corner, how far it moved (px)
//   movedSide:  sideline corners were tapped on the doubles sideline and have
//               been moved in to the singles sideline
//   movedSides: the sidelines that happened to ('sideNear' | 'sideFar')
//   onDoubles:  sidelines whose taps lie on the doubles line while the
//               singles line could not be found: their corners stay where
//               tapped (slid onto the baseline or service line)
export function snapBackCourt(img, pts, { uv = BACK_UV, radius = 14, samples = 28 } = {}) {
  const taps = (Array.isArray(pts) ? pts : []).map((p) => (p ? [p[0], p[1]] : [NaN, NaN]));
  const unchanged = { pts: taps.map((p) => [...p]), found: [], snapped: [false, false, false, false], moved: [0, 0, 0, 0], movedSide: false, movedSides: [], onDoubles: [] };
  if (taps.length !== 4 || !taps.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) return unchanged;
  // uv must go round a court rectangle: its edges alternately along u and v.
  const along = (k) => {
    const a = uv[k], b = uv[(k + 1) % 4];
    return Math.abs(a[1] - b[1]) < 1e-6 ? 'u' : Math.abs(a[0] - b[0]) < 1e-6 ? 'v' : null;
  };
  if (!Array.isArray(uv) || uv.length !== 4 || !uv.every((q) => q && Number.isFinite(q[0]) && Number.isFinite(q[1]))) return unchanged;
  if (![0, 1, 2, 3].every((k) => along(k) && along(k) !== along((k + 1) % 4))) return unchanged;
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
    return { k, a: k, b: (k + 1) % 4, axis, value, role, side: axis === 'u', dir: axis === 'v' ? 1 : Math.sign(value) || 1, width: 2 * LINE_HALF, fit: null, onDoubles: false };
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
    const cos = fenced ? SIDE_COS : 0.966;
    const first = bestLine(c.points, c.dir, need, 0.8, cos);
    if (!first || first.rms > 1.0) {
      // One corner tapped on each sideline, the tapped edge runs across the
      // alley, and from close beside it at a steep angle to both lines (up to
      // 80 degrees on screen): then neither runs along enough of the profiles
      // across it. Between a fitted baseline and service line, the lines are
      // looked for along the court, at any angle.
      if (!fenced) return null;
      const all = sweep(L, { toImg, toCourt }, SINGLES_U - 2.0, SINGLES_U + 0.75, SINGLES_U, 3, 0);
      return all.length ? chooseSide(L, all, c) : null;
    }
    // Every other line in reach: the doubles line, another sport's lines, the
    // next court's. They may show in fewer profiles (far sidelines are a
    // fraction of a pixel wide), but each must run along most of the stretch,
    // not bunch at one end.
    const all = [first];
    let rest = c.points;
    for (let n = 0, last = first; n < 4 && rest.length; n++) {
      const used = new Set(last.points);
      rest = rest.filter((pt) => !used.has(pt));
      last = bestLine(rest, c.dir, Math.max(6, Math.round(c.usable * 0.3)), 0.8, cos);
      if (!last) break;
      const ks = last.points.map((pt) => pt.i);
      if (last.rms <= 1.0 && last.contrast >= 0.4 * first.contrast && Math.max(...ks) - Math.min(...ks) >= 0.3 * samples) all.push(last);
    }
    return chooseSide(L, all, c);
  }

  // ---- Which sideline is which -----------------------------------------------
  //
  // The singles and doubles sidelines look alike, and so do other sports'
  // lines and the next court's. The paint around them does not: the service
  // line ends at the singles sidelines, the baseline runs on to the doubles
  // sidelines. Whether the baseline and the service line show just inside and
  // just outside a sideline tells which line it is:
  //                              baseline in/out   service line in/out
  //   singles sideline               yes / yes           yes / no
  //   doubles sideline               yes / no            no  / no
  //   a line inside the singles      yes / yes           yes / yes
  //   a line beyond the doubles      no  / no            no  / no
  const vLine = (role) => lines.find((L) => L.role === role);

  // The court mapped through line X as side S's sideline, at |u| = atU (the
  // other lines as they stand): { toImg, toCourt }, or null. Distances near X
  // are then right to within the other sideline's error, however far off the
  // taps (and so the mapping of the round) are.
  function mapWith(S, X, atU = SINGLES_U) {
    const keep = S.fit;
    S.fit = X;
    const c = corners();
    S.fit = keep;
    if (!c.every(Boolean)) return null;
    const uvX = uv.map(([u, v], k) => (k === S.a || k === S.b ? [Math.sign(u) * atU, v] : [u, v]));
    const Hh = homography(uvX, c);
    const Hi = Hh && invert3(Hh);
    return Hi ? { toImg: (u, v) => applyH(Hh, u, v), toCourt: (x, y) => applyH(Hi, x, y) } : null;
  }

  // Paint of the fitted v-line V along it, from `from` to `to` metres beyond
  // line X (negative: inside it), side sign sg, court mapping M: 1 if it
  // shows in most of 8 short profiles across V, 0 if in hardly any, null if
  // too few could be looked at. From low cameras the sidelines cross V at
  // shallow angles: a profile that one of the `masks` crosses at the paint is
  // skipped (the sideline would pass for the paint), and a side of the
  // profile it crosses is not used as the background.
  function paintAlong(V, X, sg, from, to, masks, M) {
    const LV = V.fit.line, nx = LV.nx, ny = LV.ny;
    const P = intersect(X.line, LV);
    if (!P) return null;
    const uX = M.toCourt(P[0], P[1])[0];
    const thr = Math.max(10, 0.35 * V.fit.contrast);
    let n = 0, hits = 0;
    for (let i = 0; i < 8; i++) {
      const q = M.toImg(uX + sg * (from + ((to - from) * i) / 7), V.value);
      const d = dist(LV, q[0], q[1]);
      const e = [q[0] - d * nx, q[1] - d * ny]; // on the fitted edge
      const c = M.toImg(...across(V, M.toCourt(e[0], e[1]), -V.width / 2)); // the paint's middle
      const wpx = 2 * Math.abs((c[0] - e[0]) * nx + (c[1] - e[1]) * ny);
      if (!(wpx < 30)) continue;
      const h = Math.max(4, wpx + 3), tol = 1 + wpx / 2;
      let useL = true, useR = true, skip = false;
      for (const K of masks) {
        const mx = -K.ny, my = K.nx; // along K
        const cr = nx * my - ny * mx;
        if (Math.abs(cr) < 1e-6) {
          if (Math.abs(dist(K, c[0], c[1])) < h + K.hw + 1) { skip = true; break; }
          continue;
        }
        const s = ((K.px - c[0]) * my - (K.py - c[1]) * mx) / cr; // where K crosses the profile
        if (Math.abs(s) > h + K.hw + 1) continue;
        // (sidelines end at the baseline: beyond it there is no paint)
        if (V.role === 'base' && M.toCourt(c[0] + nx * s, c[1] + ny * s)[1] > BASE_V + 0.02) continue;
        if (Math.abs(s) <= tol + K.hw + 0.5) { skip = true; break; }
        if (s < 0) useL = false; else useR = false;
      }
      if (skip || !(useL || useR)) continue;
      let ctr = -Infinity, bad = false;
      const left = [], right = [];
      for (let s = -h; s <= h + 1e-9; s += 0.5) {
        const val = get(c[0] + nx * s, c[1] + ny * s);
        if (Number.isNaN(val)) { bad = true; break; }
        if (Math.abs(s) <= tol) ctr = Math.max(ctr, val);
        else if (s <= -(wpx / 2 + 1.5)) left.push(val);
        else if (s >= wpx / 2 + 1.5) right.push(val);
      }
      if (bad || !left.length || !right.length) continue;
      const bg = useL && useR ? Math.max(median(left), median(right)) : median(useL ? left : right);
      n++;
      if (ctr - bg >= thr) hits++;
    }
    if (n < 3) return null;
    return hits >= 0.6 * n ? 1 : hits <= 0.25 * n ? 0 : null;
  }

  // Line X of side S as a mask for paintAlong: its counted edge, with its
  // paint's width on screen (px) either side of it. `d` shifts it d metres
  // out (court mapping M), to mask where a partner would be.
  function maskOf(S, X, M, d = 0) {
    const ends = vLines.map((V) => intersect(X.line, current(V)));
    if (!M || !ends.every(Boolean)) return null;
    const q = ends.map((p) => {
      const [u, v] = M.toCourt(p[0], p[1]);
      return [M.toImg(u + S.dir * d, v), M.toImg(u + S.dir * (d - S.width), v)];
    });
    const K = lineThrough(q[0][0], q[1][0]);
    if (!Number.isFinite(K.nx)) return null;
    const hw = Math.max(...q.map(([a, b]) => Math.abs((b[0] - a[0]) * K.nx + (b[1] - a[1]) * K.ny)));
    return Number.isFinite(hw) ? { ...K, hw: Math.min(20, Math.max(0.5, hw)) } : null;
  }

  // What the paint around line X (a candidate for side S's singles line)
  // says, the court mapped through X (or M). `masks`: lines found on that
  // side. useV: whether the service line may be asked.
  function classify(S, X, masks, M = mapWith(S, X), useV = true) {
    const r = { bi: null, bo: null, si: null, so: null, deep: null };
    if (M) {
      const B = vLine('base'), V = vLine('service'), sg = S.dir;
      const own = [...masks, maskOf(S, X, M, -ALLEY), maskOf(S, X, M, ALLEY)].filter(Boolean);
      if (B.fit) {
        r.bi = paintAlong(B, X, sg, -0.9, -0.15, own, M);
        r.bo = paintAlong(B, X, sg, 0.15, 0.9, own, M);
      }
      if (V.fit && useV) {
        r.si = paintAlong(V, X, sg, -0.9, -0.15, own, M);
        r.so = paintAlong(V, X, sg, 0.15, 0.9, own, M);
        // (no service line just inside X counts only where it shows further in)
        if (r.si === 0) r.deep = paintAlong(V, X, sg, -2.4, -1.6, own, M);
      }
    }
    // not the doubles line: the baseline runs on past it, or the service
    // line reaches it
    r.notD = r.bo === 1 || r.si === 1;
    // the doubles line: the baseline ends at it, or the service line ends an
    // alley before it
    r.isD = !r.notD && ((r.bo === 0 && r.bi === 1) || (r.si === 0 && r.deep === 1));
    // the singles line: the service line ends at it
    r.isS = r.si === 1 && r.so === 0 && r.bo !== 0;
    // not the singles line: the doubles line, a line the service line runs
    // on past, or one beyond the end of the baseline. (Where the baseline and
    // the service line disagree, something covers one of them: no verdict.)
    r.notS = r.isD || r.so === 1 || (r.bi === 0 && r.bo !== 1 && r.si !== 1) || (r.si === 0 && r.deep === 1 && r.bo !== 1);
    return r;
  }

  // How far line O lies outside line I (m) where it crosses the baseline and
  // where it crosses the service line, with the court mapped through I as
  // side S's singles line. (Off by a sixth at most while the other sideline
  // is still the doubles line.)
  function gapOf(S, I, O) {
    const M = mapWith(S, I);
    if (!M) return null;
    return vLines.map((V) => {
      const p = intersect(O.line, current(V));
      return p ? S.dir * M.toCourt(p[0], p[1])[0] - SINGLES_U : NaN;
    });
  }
  // About an alley (1.37 m) apart and parallel: the other sideline still
  // being the doubles line shrinks the gap by a sixth.
  const alleyApart = (g) => !!g && g.every((x) => x >= 1.0 && x <= 1.8) && Math.abs(g[0] - g[1]) <= 0.4;

  // Lines along side S looked for with profiles along the court's cross
  // direction (court mapping M), between the service line and the baseline,
  // from |u| = u0 to u1: none of them crosses those lines or is cut short to
  // mask them (as profiles across the tapped edge near the service line are
  // from low down), and each can see a sideline wherever it is not covered.
  // Up to n lines, each running within acos(minCos) of a sideline at
  // |u| = uRef.
  function sweep(S, M, u0, u1, uRef, n, minCos) {
    const sg = S.dir, points = [];
    let usable = 0;
    for (let k = 0; k < samples; k++) {
      const v = SERVICE_V + 0.3 + ((BASE_V - SERVICE_V - 0.6) * k) / (samples - 1);
      const p = M.toImg(sg * u0, v), q = M.toImg(sg * u1, v);
      const len = far(p, q);
      if (!(len >= 8 && len < 1200)) continue;
      const nx = (q[0] - p[0]) / len, ny = (q[1] - p[1]) / len;
      const w = far(M.toImg(sg * uRef, v), M.toImg(sg * (uRef - S.width), v)); // the paint along the profile
      const prof = new Array(Math.floor(len / step) + 1);
      for (let t = 0; t < prof.length; t++) prof[t] = get(p[0] + nx * t * step, p[1] + ny * t * step);
      usable++;
      for (const bd of ridges(prof, Math.ceil(Math.max(w + 3, 8) / step))) {
        const s = bd.pos * step;
        const e = M.toImg(M.toCourt(p[0] + nx * s, p[1] + ny * s)[0] + (sg * S.width) / 2, v); // its outer edge
        points.push({ x: e[0], y: e[1], i: k, contrast: bd.contrast });
      }
    }
    if (usable < 8) return [];
    const a = M.toImg(sg * uRef, SERVICE_V), b = M.toImg(sg * uRef, BASE_V);
    const len = far(a, b);
    if (!(len > 0)) return [];
    const dir = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    const out = [];
    let rest = points;
    for (let m = 0; m < n && rest.length; m++) {
      const fit = bestLine(rest, dir, Math.max(6, Math.round(usable * 0.45)), 0.8, minCos);
      if (!fit) break;
      const used = new Set(fit.points);
      rest = rest.filter((pt) => !used.has(pt));
      if (fit.rms <= 1.0) out.push(fit);
    }
    return out;
  }

  // Side S's singles line looked for directly, an alley inside line D (taken
  // for the doubles line).
  function innerOf(S, D) {
    const M = mapWith(S, D, DOUBLES_U);
    return M ? sweep(S, M, DOUBLES_U - 0.75, DOUBLES_U - 2.05, SINGLES_U, 2, SIDE_COS) : [];
  }

  // Side S's singles line among lines C (every line found across its tapped
  // edge, strongest first; c: those profiles). Returns its fit with `how`:
  //   'pair'    the doubles line lies an alley outside it (`partner`: its
  //             counted edge), and the paint says which of the two is which
  //   'singles' the service line ends at it
  //   'line'    it is not the doubles line (the baseline runs on past it, or
  //             the service line reaches it)
  //   'none'    no evidence either way (the paint around it not visible)
  // or { doubles: true } when the line at the taps is the doubles line and no
  // singles line can be found inside it, or null.
  function chooseSide(S, C0, c) {
    // A sideline crosses the baseline and the service line within reach of
    // the taps, give or take an alley (the far end of a line at a steep
    // angle, another sport's line across the court, may cross them anywhere).
    const alleyPx = (k) => far(toImg(...uv[k]), toImg(uv[k][0] + S.dir * ALLEY, uv[k][1]));
    const C = C0.filter((X) => [S.a, S.b].every((k) => {
      const p = intersect(X.line, current(lines.find((L) => !L.side && (L.a === k || L.b === k))));
      return p && far(p, taps[k]) <= radius + 2.5 * alleyPx(k);
    }));
    if (!C.length) return null;
    const maps = new Map(C.map((X) => [X, mapWith(S, X)]));
    const masks = C.map((X) => maskOf(S, X, maps.get(X))).filter(Boolean);
    let info = new Map(C.map((X) => [X, classify(S, X, masks, maps.get(X))]));
    // A service line that runs on past every line found here (where it can
    // be seen) is not the service line (another sport's line across the
    // court, taken for it while the taps were far off): it is not asked this
    // round. The next looks for it again, with the sidelines masked and the
    // court remapped.
    let useV = true;
    if (C.some((X) => info.get(X).so !== null) && C.every((X) => info.get(X).so !== 0)) {
      useV = false;
      info = new Map(C.map((X) => [X, classify(S, X, masks, maps.get(X), false)]));
    }
    const gapErr = (g) => Math.abs((g[0] + g[1]) / 2 - ALLEY);
    // Pairs an alley apart. A line with one an alley outside it that is not
    // the doubles line cannot be the singles line.
    let best = null;
    const ruledOut = new Set();
    for (const I of C) {
      for (const O of C) {
        if (I === O || offset(c, I) >= offset(c, O)) continue; // I inside O
        const g = gapOf(S, I, O);
        if (!alleyApart(g)) continue;
        const a = info.get(I), b = info.get(O);
        if (a.notS || b.notD) { ruledOut.add(I); continue; }
        if ((b.isD || a.isS) && (!best || gapErr(g) < best.err)) best = { I, O, err: gapErr(g) };
      }
    }
    if (best) return Object.assign(best.I, { how: 'pair', partner: best.O.line });
    // The line at the taps is the doubles line: look for its partner inside.
    const atTaps = (X) => [S.a, S.b].some((k) => Math.abs(dist(X.line, taps[k][0], taps[k][1])) <= radius);
    const D = C.find((X) => info.get(X).isD && atTaps(X));
    if (D) {
      let pick = null;
      for (const I of innerOf(S, D)) {
        const g = gapOf(S, I, D);
        if (!alleyApart(g)) continue;
        const MI = mapWith(S, I);
        if (classify(S, I, [...masks, maskOf(S, I, MI)].filter(Boolean), MI, useV).notS) continue;
        if (!pick || gapErr(g) < pick.err) pick = { I, err: gapErr(g) };
      }
      if (pick) return Object.assign(pick.I, { how: 'pair', partner: D.line });
      // No singles line to be seen: the side is not found, and it is said so
      // if the taps lie nearer the doubles line than an alley inside it.
      const inner = maskOf(S, D, mapWith(S, D, DOUBLES_U), -ALLEY);
      const off = (K) => [S.a, S.b].reduce((t, k) => t + dist(K, taps[k][0], taps[k][1]) ** 2, 0);
      return inner && off(D.line) < off(inner) ? { doubles: true } : null;
    }
    // Without a pair to go by, only a line at the taps: one further off moves
    // no corner, but would distort the next round's mapping.
    const pool = C.filter((X) => !info.get(X).notS && !ruledOut.has(X) && atTaps(X));
    if (!pool.length) return null;
    // Two lines an alley apart with nothing to tell which is which: the inner
    // one (from low down the doubles line often shows the stronger). Else the
    // line nearest the taps.
    let pick = null;
    for (const I of pool) {
      if (pool.some((O) => O !== I && offset(c, I) < offset(c, O) && alleyApart(gapOf(S, I, O))) && (!pick || offset(c, I) < offset(c, pick))) pick = I;
    }
    pick ||= pool.reduce((a, b) => (Math.abs(offset(c, a)) <= Math.abs(offset(c, b)) ? a : b));
    // A doubles line too faint to fit (far ones are a fraction of a pixel
    // wide) still ends the baseline: if, an alley outside the line picked,
    // the baseline shows just inside and not just outside, that is where the
    // doubles line runs.
    const M = maps.get(pick);
    const virt = maskOf(S, pick, M, ALLEY);
    if (virt && classify(S, { line: virt }, masks, M, useV).isD) return Object.assign(pick, { how: 'pair', partner: virt });
    const r = info.get(pick);
    return Object.assign(pick, { how: r.isS ? 'singles' : r.notD ? 'line' : 'none', partner: null });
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
    for (const L of sLines) {
      const r = locate(L);
      if (r && r.doubles) { L.fit = null; L.onDoubles = true; }
      else if (r) { L.fit = r; L.onDoubles = false; }
    }
    const next = corners();
    if (!lines.some((L) => L.fit) || !next.every(Boolean)) break;
    const settled = next.every((c, k) => far(c, est[k]) < 0.05);
    est = next;
    if (settled) break;
    map = courtMapping(uv, est) || map;
  }
  const onDoubles = () => sLines.filter((S) => S.onDoubles && !S.fit).map((S) => S.role);
  if (!lines.some((L) => L.fit)) return { ...unchanged, onDoubles: onDoubles() };

  // A sideline found on its own with nothing in the paint to say which line
  // it is could be the doubles line with the singles line too faint to see.
  // If the taps lie where the singles line would then be (an alley in from
  // the line found), it is not trusted: those corners keep to the taps.
  const at = (u) => {
    const c = corners();
    const Hf = c.every(Boolean) && homography(uv, c);
    return Hf ? uv.map(([cu, v]) => applyH(Hf, Math.sign(cu) * u, v)) : null;
  };
  const sq = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
  for (const S of sLines) {
    if (!S.fit || S.fit.how !== 'none' || !corners().every(Boolean)) continue;
    const c = corners(), inner = at(SINGLES_U - ALLEY), outer = at(DOUBLES_U);
    if (!inner || !outer) continue;
    const e = (P) => sq(taps[S.a], P[S.a]) + sq(taps[S.b], P[S.b]);
    if (e(inner) < e(c) && e(inner) < e(outer)) S.fit = null;
  }
  if (!lines.some((L) => L.fit)) return { ...unchanged, onDoubles: onDoubles() };

  est = corners();
  // Where the doubles sideline meets the other line at each corner: a tap
  // there was meant for this corner, on the wrong sideline. Only where the
  // paint showed which line is which and the other line was found (a
  // crossing with a tapped line can lie far along a sideline that meets it
  // at a shallow angle): the doubles line itself where it was found an alley
  // outside, else an alley out through the fitted corners from a singles
  // line the service line was seen to end at.
  const viaH = at(DOUBLES_U) || [null, null, null, null];
  const dbl = [0, 1, 2, 3].map((k) => {
    const [A, B] = pair(k);
    const S = A.side ? A : B, V = A.side ? B : A;
    if (!S.fit || !V.fit) return null;
    if (S.fit.partner) return intersect(S.fit.partner, V.fit.line);
    return S.fit.how === 'singles' ? viaH[k] : null;
  });
  const out = taps.map((p) => [...p]);
  const snapped = [false, false, false, false], took = [false, false, false, false];
  for (let k = 0; k < 4; k++) {
    const [A, B] = pair(k);
    const nFit = (A.fit ? 1 : 0) + (B.fit ? 1 : 0);
    if (!est[k] || !nFit) continue;
    const dS = far(est[k], taps[k]);
    const dD = dbl[k] ? far(dbl[k], taps[k]) : Infinity;
    if (Math.min(dS, dD) > radius) continue;
    out[k] = est[k];
    took[k] = true;
    snapped[k] = nFit === 2;
  }
  // One end of a sideline on the fitted line and the other left at its tap
  // (beyond reach) on the other sideline of the alley would skew the court
  // by an alley: then neither of its corners moves. That is: one end moved
  // in from the doubles line and the other tap nearer the doubles corner, or,
  // on a line the paint said nothing about, the other tap within reach of
  // where the corner would be an alley inside or outside.
  const alleyIn = at(SINGLES_U - ALLEY);
  for (const S of sLines) {
    if (!S.fit || took[S.a] === took[S.b]) continue;
    const [j, k] = took[S.a] ? [S.a, S.b] : [S.b, S.a]; // j on the line, k at its tap
    const near = (P) => !!(P && P[k]) && far(P[k], taps[k]) <= radius;
    const dk = dbl[k] || viaH[k]; // (the other line at k may be missing)
    const skew = S.fit.how === 'none'
      ? near(alleyIn) || near(viaH)
      : far(est[j], taps[j]) > radius && !!dk && !!est[k] && far(dk, taps[k]) < far(est[k], taps[k]);
    if (skew) for (const i of [S.a, S.b]) { out[i] = [...taps[i]]; took[i] = snapped[i] = false; }
  }
  // Reported when the taps make it likely that a sideline was tapped on the
  // doubles line: at both its corners, or at its baseline corner (the
  // court's outer corner, an easy slip; the service line does not reach the
  // doubles line), against 9 to 1 for the singles line, and with this
  // player's tap error from the taps' distances to the baseline and the
  // service line (which they lie on whichever sideline was tapped). A finger
  // leaning towards a narrow far alley is not reported; the corner is the
  // same either way. (Four distances say little: the error is taken to be
  // at least what the search radius allows for, a finger's reach.)
  const offs = [];
  for (const V of vLines) if (V.fit) for (const k of [V.a, V.b]) offs.push(dist(V.fit.line, taps[k][0], taps[k][1]));
  const rms = offs.length ? Math.sqrt(offs.reduce((s, x) => s + x * x, 0) / offs.length) : 6;
  const sigma = Math.max(3, radius / 2.5, rms);
  const odds = (k) => (dbl[k] && est[k] ? Math.max(-8, Math.min(8, (sq(taps[k], est[k]) - sq(taps[k], dbl[k])) / (2 * sigma * sigma))) : -Infinity);
  const B = vLine('base');
  const movedSides = sLines.filter((S) => {
    if (!(took[S.a] && dbl[S.a]) && !(took[S.b] && dbl[S.b])) return false;
    const kb = [S.a, S.b].find((k) => k === B.a || k === B.b);
    // prior odds: 0.05 for each mistake against 0.9 for none, wanted 9:1 after
    return Math.exp(odds(S.a) + odds(S.b)) + Math.exp(odds(kb)) > 162;
  }).map((S) => S.role);
  const used = new Set();
  for (let k = 0; k < 4; k++) if (took[k]) for (const L of pair(k)) if (L.fit) used.add(L.role);
  return {
    pts: out,
    found: ['base', 'sideNear', 'sideFar', 'service'].filter((r) => used.has(r)),
    snapped,
    moved: out.map((c, k) => far(c, taps[k])),
    movedSide: movedSides.length > 0,
    movedSides,
    onDoubles: onDoubles(),
  };
}

// snapSideLine (toss mode, phase C): the centre line of one straight painted
// line seen from beside it, as the toss camera sees the baseline it stands on
// the extension of: the line runs from the bottom of the picture up toward
// its vanishing point, widening toward the camera (a 10 cm line is about 20
// px wide at the processing size near the bottom). Brightness profiles are
// sampled across the segment a..b (picture px of img) at `samples` points,
// `radius` px each way; every bright band's weighted centre is a candidate
// (the line's centre, not an edge: front/back is measured from the middle of
// the baseline). The best straight line through them must run within about
// 15 degrees of a..b; when none does and `sweep` (deg) is given, the segment
// is turned about a in steps of 10 degrees up to sweep each way. `wide`:
// profiles across the whole picture width (the line searched for anywhere).
// `tint`: [value, tolerance], only bands of this colour count (blue over red
// in the band's middle, within that share of the value): a leg beside the line
// is a straight band as well, but redder than the white line under any lamp.
// `width`: the line's width in px at a and at b, only bands within 30 % plus 1
// px of it count (`within`), and only a line that is itself as wide at both ends:
// the line narrows toward its vanishing point, a leg in white trousers does not.
// At a it may be narrower by two thirds of that share only (0.8 of it): a leg over
// one side of the line leaves a strip, and the middle of that is not the line's.
// `white`: [none, full], profiles of whiteness between these two shares (see
// there) instead of brightness: sun and shade on the court do not show in them.
// Returns { a, b, rms, support, turned, tint, width, paint, bright } with a and
// b the projections of the given points onto the found line, tint its own
// colour, width its own widths there, paint and bright as paintOf and brightOf
// say, or null.
export function snapSideLine(img, a, b, { radius = 20, samples = 28, sweep = 0, wide = false, maxRms = 1.0, tint = null, width = null, within = 0.3, white = null } = {}) {
  const get = white ? whiteness(img, white) : sampler(img);
  const step = wide ? 1 : 0.5; // px (the whole width at half the cost)
  const minSupport = Math.max(6, Math.round(samples * 0.45));
  const tryDir = (ang) => {
    const c = Math.cos(ang), s = Math.sin(ang);
    const dx0 = b[0] - a[0], dy0 = b[1] - a[1];
    const q = [a[0] + c * dx0 - s * dy0, a[1] + s * dx0 + c * dy0];
    const dx = q[0] - a[0], dy = q[1] - a[1], len = Math.hypot(dx, dy);
    if (len < 20) return null;
    const ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
    const points = [];
    for (let k = 0; k < samples; k++) {
      const f = k / (samples - 1);
      const px = a[0] + dx * f, py = a[1] + dy * f;
      // the whole width: from the left edge to the right one along the normal
      let s0 = -radius, s1 = radius;
      if (wide) {
        const lim = (v, d, hi) => (Math.abs(d) < 1e-9 ? [-Infinity, Infinity] : [(0 - v) / d, (hi - v) / d].sort((x, y) => x - y));
        const [ax0, ax1] = lim(px, nx, img.width), [ay0, ay1] = lim(py, ny, img.height);
        s0 = Math.max(ax0, ay0) + 1; s1 = Math.min(ax1, ay1) - 1;
        if (!(s1 - s0 > 10)) continue;
      }
      const nS = Math.round((s1 - s0) / step) + 1;
      const prof = new Array(nS);
      for (let i = 0; i < nS; i++) prof[i] = get(px + nx * (s0 + i * step), py + ny * (s0 + i * step));
      const want = width ? width[0] + (width[1] - width[0]) * f : 0;
      // A profile may cross the court and the ground around it. Where the darker
      // (or more colourful) of the two fills more than 30 % of it, the other can
      // lie above the level of bands() and melt with the line into one band. So
      // with a known width each band is judged by what lies beside it.
      for (const bd of width ? ridges(prof, Math.ceil(0.8 * want / step) + 2) : bands(prof)) {
        const sc = s0 + bd.pos * step, across = bd.width * step;
        if (width && Math.abs(across - want) > within * want + 1) continue;
        let red = 0, blue = 0;
        for (let q = -bd.width / 4; q <= bd.width / 4; q++) {
          const o = 4 * (Math.floor(py + ny * (sc + q * step)) * img.width + Math.floor(px + nx * (sc + q * step)));
          red += img.data[o] || 0; blue += img.data[o + 2] || 0;
        }
        const col = blue / Math.max(1, red);
        if (tint && Math.abs(col - tint[0]) > tint[1] * tint[0]) continue;
        points.push({ x: px + nx * sc, y: py + ny * sc, i: k, contrast: bd.contrast, tint: col, width: across });
      }
    }
    const fit = bestLine(points, [ux, uy], minSupport);
    if (fit && width) {
      const own = endWidths(fit.points, samples);
      if (own[0] < (1 - within / 1.5) * width[0] || own.some((v, i) => Math.abs(v - width[i]) > within * width[i] + 1)) return null;
    }
    return fit && fit.rms <= maxRms ? fit : null;
  };
  const DEG = Math.PI / 180;
  const angles = [0];
  for (let d = 10; d <= sweep + 1e-9; d += 10) angles.push(d * DEG, -d * DEG);
  let best = null, turned = 0;
  for (const ang of angles) {
    const fit = tryDir(ang);
    if (fit && (!best || fit.support > best.support)) { best = fit; turned = ang / DEG; }
    if (best && ang === 0) break; // the prior's direction found it
  }
  if (!best) return null;
  const L = best.line, ux = L.ny, uy = -L.nx;
  const onLine = (p) => { const s = (p[0] - L.px) * ux + (p[1] - L.py) * uy; return [L.px + ux * s, L.py + uy * s]; };
  return { a: onLine(a), b: onLine(b), rms: best.rms, support: best.support, turned, tint: median(best.points.map((p) => p.tint)), width: endWidths(best.points, samples), paint: paintOf(img, best), bright: brightOf(img, best) };
}

// How white the picture is about a place (3 x 3 px), 0 to 255: its weakest
// colour as a share of its strongest one, `none` and less counting as nothing,
// `full` and more as white. Sun and shade take the same share from all three
// colours, but for the blue of the sky, which leaves a white line in the shade
// 0.7-0.8 white.
function whiteness({ data, width: w, height: h }, [none, full]) {
  const seen = new Float32Array(w * h).fill(-1); // the profiles share many places
  return (x, y) => {
    const X = Math.floor(x), Y = Math.floor(y), k = Y * w + X;
    if (!(X > 0 && Y > 0 && X < w - 1 && Y < h - 1)) return NaN;
    if (seen[k] < 0) {
      const [r, g, b] = sum9(data, w, k);
      seen[k] = 255 * Math.max(0, Math.min(1, (Math.min(r, g, b) / Math.max(1, r, g, b) - none) / (full - none)));
    }
    return seen[k];
  };
}
const sum9 = (data, w, k) => {
  let r = 0, g = 0, b = 0;
  for (const o of [k - w, k, k + w]) for (let p = 4 * (o - 1); p < 4 * (o + 2); p += 4) { r += data[p]; g += data[p + 1]; b += data[p + 2]; }
  return [r, g, b];
};

// How far a found line's colour is from what lies on either side of it (the
// nearer of the two), in natural logarithms of red and of blue over green. A
// white line is 0.5-0.7 from a coloured court, in the sun and in the shade. A
// strip of sun on the court is up to 0.4 from the bluer shade beside it, and so
// is the sunlit piece of a line, which has the rest of the line beside it.
function paintOf({ data, width: w, height: h }, { line, points }) {
  const hue = (x, y) => {
    const X = Math.floor(x), Y = Math.floor(y);
    if (!(X > 0 && Y > 0 && X < w - 1 && Y < h - 1)) return null;
    const [r, g, b] = sum9(data, w, Y * w + X).map((v) => v / 9 + 4); // (+ 4: dark places say little)
    return [Math.log(r / g), Math.log(b / g)];
  };
  const own = [];
  for (const p of points) {
    const off = p.width / 2 + 4, [c, ...by] = [0, off, -off].map((q) => hue(p.x + q * line.nx, p.y + q * line.ny));
    const d = c ? by.filter(Boolean).map((v) => Math.hypot(v[0] - c[0], v[1] - c[1])) : [];
    if (d.length) own.push(Math.min(...d));
  }
  return own.length ? median(own) : Infinity;
}

// How many times as bright a found line is as the darker one of its two sides,
// and as the brighter one (sun or shade may lie on one side only), at the
// brightest quarter of its points (the shadow of a pole may lie along the rest).
// Whiteness finds every colourless band, a black racket or a grey post as well.
function brightOf({ data, width: w, height: h }, { line, points }) {
  const light = (x, y) => {
    const X = Math.floor(x), Y = Math.floor(y);
    if (!(X > 0 && Y > 0 && X < w - 1 && Y < h - 1)) return null;
    const [r, g, b] = sum9(data, w, Y * w + X);
    return 0.299 * r + 0.587 * g + 0.114 * b + 1;
  };
  const own = [];
  for (const p of points) {
    const off = p.width / 2 + 4, [c, ...by] = [0, off, -off].map((q) => light(p.x + q * line.nx, p.y + q * line.ny));
    const v = by.filter((q) => q !== null);
    if (c !== null && v.length) own.push([c / Math.min(...v), c / Math.max(...v)]);
  }
  return [0, 1].map((i) => own.map((q) => q[i]).sort((p, q) => p - q)[Math.floor(0.75 * own.length)] ?? 0);
}

// The width of a line at its two ends, from its bands ({ i, width }): a
// straight line through them by the median of the pairwise slopes (far up the
// picture the line fades, and a band there may belong to something else).
function endWidths(P, samples) {
  const slopes = [];
  for (const p of P) for (const q of P) if (q.i > p.i) slopes.push((q.width - p.width) / (q.i - p.i));
  const m = median(slopes), at0 = median(P.map((p) => p.width - m * p.i));
  return [at0, at0 + m * (samples - 1)];
}

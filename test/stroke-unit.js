// Stroke mode unit tests: node test/stroke-unit.js
//
// Mode profiles (and checked variants of them), the stroke judgement and its
// words, telling the camera side from the taps, refusing every tap order that
// gives a wrong court (and the camera end that decides the half turn), view
// coverage, the two ceilings of the past-the-net test, and a handful of ideal
// groundstrokes (projected ball positions instead of the detector) through
// the pipeline in stroke mode, with and without the flight fit. Then the
// doubles lines: the profile and its checks, the judgement and words of
// alley balls and wide doubles outs, the doubles coverage of the camera
// spots, ideal strokes on both lines, and next-court balls landing between
// the courts.
//
// Stroke coordinates: u = world X of test/sim.js (positive to the hitter's
// right), v = Y - NET_Y (metres past the net).

import { Pipeline, viewCoverage } from '../src/pipeline.js';
import { MODES, MODE_KEYS, getMode } from '../src/modes.js';
import {
  judgeStroke, judgeStrokePoint, phraseStroke, labelStroke, depthWords, resolveStrokeCorners, quadSignedArea,
  strokeCameraProblem, STROKE_CORNERS, STROKE_ZONE, STROKE_MID, CAMERA_ENDS, BASELINE, SERVICE_LINE,
  STROKE_LINES, STROKE_DOUBLES_ZONE, STROKE_DOUBLES_VIEW_ZONE, STROKE_DEPTH_MARKS, STROKE_DOUBLES_DEPTH_MARKS, DOUBLES_HALF,
} from '../src/stroke.js';
import { CORNERS, GUIDE_LINES, NEAR_BAND, BOX_W, BOX_L, CONTACT_RADIUS, judgeMark, phrase, label, rectSignedDistance } from '../src/court.js';
import { contactMark, nominalMark, NOMINAL_SERVE } from '../src/bounce.js';
import { applyH, homography } from '../src/geometry.js';
import { arcBack, arcBackSpin } from '../src/refine.js';
import { Detector } from '../src/detector.js';
import { makeCamera, aimServe, aimStroke, ballAt, rng, boxToWorld, strokeTruth, NET_Y, BALL_R } from './sim.js';
import { makeServes } from './accuracy.js';
import { makeStrokes as makeStrokeMix } from './stroke-accuracy.js';

let failed = 0, passed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.error(`✗ ${name} ${detail}`); }
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hasHangul = (s) => /[가-힣]/.test(s);
const W = 1280, H = 720;
const strokeToWorld = (u, v) => [u, NET_Y + v];

// Camera spots for the stroke court, camera on the hitter's right (X > 0);
// each is also run mirrored. FENCE: the recommended back-fence corner, about
// 6 m behind the far baseline and 3.5 m outside the doubles line, aimed
// diagonally at the opposite singles sideline 1 m behind the service line,
// about 14 degrees down. end: the camera end the player gives (stroke.js);
// 'back' unless said.
const SPOTS = {
  FENCE30: { pos: [9.0, 29.8, 3.0], target: [-3.5, 19, -1] },
  FENCE25: { pos: [9.0, 29.8, 2.5], target: [-3.5, 19, -1] },
  FENCE16: { pos: [9.0, 29.8, 1.6], target: [-3.5, 19, -1] },
  FENCE13: { pos: [9.0, 29.8, 1.3], target: [-3.5, 19, -1] },
  FENCE35: { pos: [9.0, 29.8, 3.5], target: [-3.5, 19, -1] },
  FENCE30_5M: { pos: [9.0, 28.8, 3.0], target: [-3.5, 19, -1] }, // 5 m behind the baseline (a shorter run-back)
  SIDEBASE30: { pos: [9.0, 27.3, 3.0], target: [-2.0, 19.5, -1] }, // side fence 3.5 m behind the baseline extension
  SIDEBASE16: { pos: [9.0, 27.3, 1.6], target: [-2.0, 19.5, -1] },
  A25: { pos: [6.5, 25.3, 2.5], target: [1.5, 21.25, -0.5] }, // serve spot A
  NETSIDE30: { pos: [9.0, 13.4, 3.0], target: [-1.0, 21.0, -1], end: 'net' }, // side fence 1.5 m past the net
  NETSIDE16: { pos: [9.0, 13.4, 1.6], target: [-1.0, 21.0, -1], end: 'net' },
  SERVICEEXT25: { pos: [9.5, 18.3, 2.5], target: [-1.0, 21.0, -0.8], end: 'net' }, // service-line extension (serve spot B)
  BASEEXT20: { pos: [9.0, 23.77, 2.0], target: [-1.0, 19.5, -0.5] }, // baseline extension
  BACK2_16: { pos: [2.5, 29.8, 1.6], target: [-0.5, 19, -1] },
  BACKC30: { pos: [0.0, 29.8, 3.0], target: [0, 19, -1] }, // behind the baseline centre
  // (lower down, a 66-degree lens holds both baseline corners only from further back)
  BACKC16: { pos: [0.0, 30.8, 1.6], target: [0, 15, -2] },
  BACKC13: { pos: [0.0, 31.3, 1.3], target: [0, 18, -1] },
};
function camera(spot, mirror = 1) {
  const s = SPOTS[spot];
  return makeCamera({ pos: [s.pos[0] * mirror, s.pos[1], s.pos[2]], target: [s.target[0] * mirror, s.target[1], s.target[2]], W, H, hfov: 66 });
}
// The corners as a player tapping the profile's order would: "near" is the
// sideline on the camera's side (either one from behind the centre).
function tapsFor(cam, nearSide) {
  return STROKE_CORNERS.map((c) => cam.project([...strokeToWorld(nearSide * c.uv[0], c.uv[1]), 0]).slice(0, 2));
}
const rotate = (pts, k) => [0, 1, 2, 3].map((i) => pts[(i + k) % 4]);
const endOf = (spot) => SPOTS[spot].end || 'back';
// Calibrates; returns null, or the refusal (an Error: message, code).
const tryCalib = (pipe, pts, cameraEnd) => {
  try { pipe.setCalibration(pts, W, H, cameraEnd ? { cameraEnd } : undefined); return null; } catch (err) { return err; }
};
const why = (err) => (err ? `${err.code || ''} ${err.message}` : 'accepted');
// How far off the calibrated court is: court points seen by the camera,
// mapped back through the calibration (m, the worst of a few).
function courtError(pipe, cam) {
  let worst = 0;
  for (const [u, v] of [[1, 9], [-3, 11], [3.5, 7], [0, 12.5]]) {
    const q = cam.project([...strokeToWorld(u, v), 0]);
    const g = applyH(pipe.calib.Hinv, q[0], q[1]);
    worst = Math.max(worst, Math.hypot(g[0] - u, g[1] - v));
  }
  return worst;
}
// The 8 tap orders (start corner x direction), as the true corner each tap
// lands on. Once resolveStrokeCorners has fixed left and right: (0,+) is
// correct; (1,-) gives the same court with near and far named the other way
// round; (2,+) and (3,-) turn the court half a turn (the picture of a twin
// camera at the other end); the other 4 relabel it by a quarter turn.
const ORDERS = [];
for (const dir of [1, -1]) for (let k = 0; k < 4; k++) ORDERS.push({ name: `(${k},${dir > 0 ? '+' : '-'})`, idx: [0, 1, 2, 3].map((i) => ((k + dir * i) % 4 + 4) % 4) });
const NATURE = { '(0,+)': 'correct', '(1,-)': 'renamed', '(2,+)': 'halfTurn', '(3,-)': 'halfTurn', '(1,+)': 'quarterTurn', '(3,+)': 'quarterTurn', '(0,-)': 'quarterTurn', '(2,-)': 'quarterTurn' };
const inOrder = (taps, o) => o.idx.map((i) => taps[i]);

// --- profiles: the contract the screens code against
{
  check('mode keys', same(MODE_KEYS, ['serve', 'stroke']));
  check('getMode', getMode('stroke') === MODES.stroke && getMode('serve') === MODES.serve);
  check('unknown mode is serve', getMode('rally') === MODES.serve && getMode(undefined) === MODES.serve && getMode('toString') === MODES.serve);
  check('a built-in profile passed for a key', getMode(MODES.stroke) === MODES.stroke && getMode(MODES.serve) === MODES.serve);
  // a variant for tuning: every field and nothing else, used as a frozen copy
  const variant = { ...MODES.stroke, nearBand: 0.15, unsure: { ...MODES.stroke.unsure, overdue: 2.5 } };
  const vm = getMode(variant);
  check('a complete variant is used', vm !== variant && vm.key === 'stroke' && vm.nearBand === 0.15 && vm.unsure.overdue === 2.5 && vm.unsure.sameBall === MODES.stroke.unsure.sameBall
    && Object.isFrozen(vm) && Object.isFrozen(vm.unsure) && Object.isFrozen(vm.corners[0].uv) && vm.judge === MODES.stroke.judge);
  const throwsType = (f) => { try { f(); return false; } catch (e) { return e instanceof TypeError; } };
  check('an incomplete or misspelt variant throws', throwsType(() => getMode({ key: 'stroke' })) && throwsType(() => getMode({})) && throwsType(() => getMode({ ...MODES.stroke, nearband: 0.15 }))
    && throwsType(() => getMode({ ...MODES.stroke, unsure: { overdue: 2.5 } })) && throwsType(() => getMode({ ...MODES.stroke, key: 'rally' })) && throwsType(() => getMode({ ...MODES.stroke, nearBand: NaN }))
    && throwsType(() => getMode({ ...MODES.serve, judge: null })) && throwsType(() => getMode({ ...MODES.stroke, corners: MODES.stroke.corners.slice(1) })));
  // the variant's near band is the one its judgement uses
  const nmk = [{ u: 3, v: 11.78, a: CONTACT_RADIUS }];
  check('a variant judges with its own near band', vm.judge(nmk, { u: 3, v: 11.78 }).near && !MODES.stroke.judge(nmk, { u: 3, v: 11.78 }).near);
  const sv = getMode({ ...MODES.serve, nearBand: 0.25 }), smk = [{ u: 2, v: 6.2, a: CONTACT_RADIUS }];
  check('a serve variant too; the built-in serve judgement stays court.js', sv.judge(smk, { u: 2, v: 6.2 }).near && !MODES.serve.judge(smk, { u: 2, v: 6.2 }).near
    && same(MODES.serve.judge(smk, { u: 2, v: 6.2 }), judgeMark(smk, { u: 2, v: 6.2 })));
  const pv = new Pipeline({ mode: variant });
  check('a pipeline runs a variant; the mode is not kept as a setting', pv.mode.nearBand === 0.15 && pv.s.mode === undefined && new Pipeline({ mode: 'stroke' }).s.mode === undefined);
  for (const key of MODE_KEYS) {
    const m = MODES[key];
    check(`${key}: key and name`, m.key === key && typeof m.name === 'string' && hasHangul(m.name));
    check(`${key}: four corners`, m.corners.length === 4 && m.corners.every((c) => typeof c.key === 'string' && hasHangul(c.label) && c.uv.length === 2 && c.uv.every(Number.isFinite)));
    check(`${key}: four edge names`, m.edgeNames.length === 4 && m.edgeNames.every(hasHangul));
    const seg = (s) => s.length === 2 && s.every((p) => p.length === 2 && p.every(Number.isFinite));
    check(`${key}: overlay segments`, m.guideLines.length > 0 && m.guideLines.every(seg) && Array.isArray(m.depthMarks) && m.depthMarks.every(seg));
    const rect = (r) => r.uMin < r.uMax && r.vMin < r.vMax;
    check(`${key}: zones`, rect(m.zone) && rect(m.viewZone) && rect(m.roi) && rect(m.plausible) && m.roi.height > 0);
    check(`${key}: functions`, ['judge', 'phrase', 'label', 'resolveCorners'].every((f) => typeof m[f] === 'function'));
    const U = ['minSamples', 'speedFactor', 'pastNet', 'advance', 'bornCeiling', 'pastCeiling', 'delay', 'wait', 'overdue', 'sameBall', 'hopping', 'rejoin', 'arcSpan', 'arcMin', 'arcFrom', 'second', 'flatAge'];
    check(`${key}: timers`, U.every((k) => Number.isFinite(m.unsure[k])), JSON.stringify(m.unsure));
    check(`${key}: frozen`, Object.isFrozen(m) && Object.isFrozen(m.unsure) && Object.isFrozen(m.corners) && Object.isFrozen(m.corners[0].uv) && Object.isFrozen(m.zone));
  }
  // serve: today's values, exactly
  const s = MODES.serve;
  check('serve corners are court.js CORNERS', same(s.corners, CORNERS));
  check('serve guide lines are court.js GUIDE_LINES', same(s.guideLines, GUIDE_LINES) && s.depthMarks.length === 0);
  check('serve edge names', same(s.edgeNames, ['네트', '사이드라인', '서비스라인', '센터라인']));
  check('serve zone is the box', same(s.zone, { uMin: 0, uMax: BOX_W, vMin: 0, vMax: BOX_L }) && s.nearBand === NEAR_BAND);
  // (arcFrom: the first-bounce proof's line, which was pastNet for serves)
  check('serve timers unchanged', same(s.unsure, { minSamples: 5, speedFactor: 1.0, pastNet: 0.5, advance: 1.0, bornCeiling: 4.5, pastCeiling: 4.5, delay: 0.25, wait: 1.0, overdue: 0.8, sameBall: 1.5, hopping: 6.0, rejoin: 0.35, arcSpan: 0.45, arcMin: 0.12, arcFrom: 0.5, second: 2.0, flatAge: 1.4 }) && s.unsure.arcFrom === s.unsure.pastNet);
  check('serve engine values unchanged', same(s.roi, { uMin: -2.5, uMax: BOX_W + 2.5, vMin: -3.5, vMax: BOX_L + 5.6, height: 2.4 })
    && same(s.plausible, { uMin: -5, uMax: BOX_W + 5, vMin: -0.3, vMax: BOX_L + 6 })
    && s.tracker.refractory === 1.2 && s.detector.maxCands === 12 && same(s.bounce, { v1: [0, 28, -6.5], v2: [0, 18, 4.9] }));
  check('serve resolveCorners uses the taps as given', same(s.resolveCorners([[1, 2], [3, 4], [5, 7], [0, 9]]), { uv: CORNERS.map((c) => c.uv), side: 1 }));
  const r = rng(3);
  let agree = true;
  for (let k = 0; k < 200; k++) {
    const mk = contactMark(r.range(-0.5, 4.6), r.range(-0.4, 7), [r.range(-3, 3), r.range(15, 40), -r.range(3, 9)], [r.range(-2, 2), r.range(10, 25), r.range(2, 6)]);
    const ref = { u: r.range(0, 4), v: r.range(0, 6) };
    const a = s.judge(mk, ref), b = judgeMark(mk, ref);
    if (!same(a, b) || s.phrase(a) !== phrase(b) || !same(s.label(a), label(b))) agree = false;
  }
  check('serve judge, phrase and label are court.js', agree);
  // stroke: the values of the spec, as tuned in simulation
  const t = MODES.stroke;
  check('stroke corners', same(t.corners.map((c) => [c.key, c.label, c.uv]), [
    ['baseNear', '베이스라인 · 가까운 사이드라인', [4.115, 11.885]],
    ['baseFar', '베이스라인 · 먼 사이드라인', [-4.115, 11.885]],
    ['serviceFar', '서비스라인 · 먼 사이드라인', [-4.115, 6.40]],
    ['serviceNear', '서비스라인 · 가까운 사이드라인', [4.115, 6.40]],
  ]));
  check('stroke edge names', same(t.edgeNames, ['베이스라인', '먼 사이드라인', '서비스라인', '가까운 사이드라인']));
  check('stroke zones', same(t.zone, { uMin: -4.115, uMax: 4.115, vMin: 0, vMax: 11.885 }) && same(t.viewZone, { uMin: -5.1, uMax: 5.1, vMin: 5.0, vMax: 14.885 }) && t.nearBand === 0.10);
  check('stroke depth marks 1, 2 and 3 m past the baseline', t.depthMarks.length > 0 && same([...new Set(t.depthMarks.map((m) => +(m[0][1] - BASELINE).toFixed(3)))].sort(), [1, 2, 3]));
  check('stroke engine values', same(t.roi, { uMin: -6.1, uMax: 6.1, vMin: -2.5, vMax: 15.9, height: 4.0 })
    && same(t.plausible, { uMin: -6.5, uMax: 6.5, vMin: -0.3, vMax: 16.0 })
    && same(t.tracker, { refractory: 0.7, keep: 0.9 }) && same(t.detector, { maxCands: 20, shakeRadius: 2, pace: 30 })
    && same(t.flags, { perBall: true, arcSpin: true, sizeInFrame: true, sizePast: true }) && same(MODES.serve.flags, {}));
  // (tuned in simulation, stage E2: flatAge 1.4 -> 2.5 s, as a stroke is followed from the racket;
  // arcFrom -2 m: a groundstroke's arc must begin 2 m before the net, see modes.js)
  check('stroke timers', same(t.unsure, { minSamples: 5, speedFactor: 1.0, pastNet: 0.5, advance: 1.0, bornCeiling: 9.0, pastCeiling: 4.5, delay: 0.25, wait: 1.0, overdue: 1.9, sameBall: 0.7, hopping: 3.0, rejoin: 0.35, arcSpan: 0.6, arcMin: 0.12, arcFrom: -2.0, second: 0.9, flatAge: 2.5 }));
}

// --- stroke judgement
{
  const disc = (u, v, a = CONTACT_RADIUS) => [{ u, v, a }];
  const j = (u, v, a) => judgeStroke(disc(u, v, a), { u, v });
  const c1 = j(0.5, 9);
  check('middle of the court is in', c1.in && c1.dir === null && !c1.near && !c1.short && c1.side === 'right' && near(c1.depth, BASELINE - 9 - CONTACT_RADIUS, 1e-9), JSON.stringify(c1));
  check('call fields', same(Object.keys(c1).sort(), ['depth', 'dir', 'gap', 'in', 'near', 'short', 'side', 'u', 'v']));
  check('left half', j(-2, 9).side === 'left' && j(0, 9).side === null);
  const touch = j(1, BASELINE + 0.02);
  check('touching the baseline is in, close, depth 0', touch.in && touch.near && touch.depth === 0, JSON.stringify(touch));
  const long5 = j(1, BASELINE + 0.075);
  check('5 cm long is out, long', !long5.in && long5.dir === 'long' && near(long5.gap, 0.05, 1e-9) && long5.near && long5.depth === null && !long5.short);
  const wideR = j(4.115 + 0.3, 9), wideL = j(-4.115 - 0.3, 9);
  check('wide right', !wideR.in && wideR.dir === 'wide' && wideR.side === 'right' && near(wideR.gap, 0.275, 1e-9));
  check('wide left', !wideL.in && wideL.dir === 'wide' && wideL.side === 'left');
  const corner = j(4.4, 12.5);
  check('out both ways: the larger miss names it', !corner.in && corner.dir === 'long' && near(corner.gap, Math.hypot(0.285, 0.615) - CONTACT_RADIUS, 1e-9));
  check('wide beats long when it is the larger miss', j(-5.2, 12.0).dir === 'wide');
  check('out both ways by nearly the same: still the larger miss', j(4.115 + 0.30, BASELINE + 0.31).dir === 'long' && j(4.115 + 0.31, BASELINE + 0.30).dir === 'wide' && j(-4.115 - 0.31, BASELINE + 0.30).dir === 'wide');
  check('short: before the back edge of the service line', j(1, 5.0).short && j(1, SERVICE_LINE - 0.01).short && !j(1, SERVICE_LINE + 0.01).short);
  check('close inside the baseline', j(3, 11.83).near && !j(3, 11.80).near);
  check('close inside a sideline', j(4.05, 8).near && j(-4.05, 8).near && !j(3.9, 8).near);
  check('landing before the net is "net"', j(1, -0.3).dir === 'net');
  check('single point', same(judgeStrokePoint(2, 10), judgeStroke(disc(2, 10))));
  check('near band can be passed', judgeStroke(disc(3, 11.70), { u: 3, v: 11.70 }, 0.25).near && !judgeStroke(disc(3, 11.70), { u: 3, v: 11.70 }).near);
  // contact marks (a typical groundstroke bounce)
  const v1 = [0, 20, -7], v2 = [0, 14, 5];
  const late = judgeStroke(contactMark(1, BASELINE + 0.015, v1, v2), { u: 1, v: BASELINE + 0.015 });
  check('vertex past the baseline, mark starts on it: in', late.in && late.depth === 0, JSON.stringify(late));
  const mk = contactMark(-1.5, 10.0, v1, v2);
  const deep = judgeStroke(mk, { u: -1.5, v: 10.0 });
  check('depth from the deepest point of the mark', deep.in && near(deep.depth, BASELINE - Math.max(...mk.map((d) => d.v + d.a)), 1e-12) && deep.depth < BASELINE - 10.0, `${deep.depth}`);
  const gapOk = (m) => near(judgeStroke(m).gap, Math.min(...m.map((d) => rectSignedDistance(d.u, d.v, STROKE_ZONE) - d.a)), 1e-12);
  check('gap is the signed distance of the mark', gapOk(mk) && gapOk(contactMark(4.3, 9, v1, v2)) && gapOk(contactMark(0, 12.4, v1, v2)));
  check('profile judge is judgeStroke', same(MODES.stroke.judge(mk, { u: -1.5, v: 10 }), deep));
}

// --- spoken depth, phrases and labels
{
  const cases = [[0, '10센티'], [0.04, '10센티'], [0.149, '10센티'], [0.7, '70센티'], [0.94, '90센티'], [0.96, '1미터'], [0.99, '1미터'], [1.0, '1미터'],
    [1.5, '1미터 50'], [2.94, '2미터 90'], [2.96, '3미터'], [3.3, '3미터 50'], [3.74, '3미터 50'], [3.76, '4미터'], [4.0, '4미터'], [5.4, '5미터 50']];
  const bad = cases.filter(([m, w]) => depthWords(m) !== w).map(([m, w]) => `${m}: ${depthWords(m)} (want ${w})`);
  check('depth words', bad.length === 0, bad.join(', '));
  check('never "100센티"', [0.95, 0.951, 0.96, 0.97, 0.99].every((m) => !/100센티/.test(depthWords(m))));
  const call = (o) => ({ in: true, dir: null, gap: -1, near: false, short: false, depth: 1.5, side: 'right', u: 1, v: 10, ...o });
  check('phrase: in, close', phraseStroke(call({ near: true })) === '인. 라인 근처');
  check('phrase: close beats short', phraseStroke(call({ near: true, short: true })) === '인. 라인 근처');
  check('phrase: short', phraseStroke(call({ short: true, depth: 6.2 })) === '인. 짧아요');
  check('phrase: depth', phraseStroke(call({ depth: 1.5 })) === '인. 1미터 50 안쪽' && phraseStroke(call({ depth: 0.72 })) === '인. 70센티 안쪽' && phraseStroke(call({ depth: 3.8 })) === '인. 4미터 안쪽');
  const out = (dir, gap) => call({ in: false, dir, gap, depth: null });
  check('phrase: long out', phraseStroke(out('long', 0.30)) === '아웃. 길게 30센티', phraseStroke(out('long', 0.30)));
  check('phrase: wide out', phraseStroke(out('wide', 1.32)) === '아웃. 옆으로 1미터 30', phraseStroke(out('wide', 1.32)));
  check('phrase: far out', phraseStroke(out('long', 3.4)) === '아웃. 길게 3미터 이상');
  check('label: in, close', same(labelStroke(call({ near: true })), { main: 'IN', sub: '라인 근처' }));
  check('label: short', same(labelStroke(call({ short: true })), { main: 'IN', sub: '짧음 (서비스라인 앞)' }));
  check('label: depth', same(labelStroke(call({ depth: 1.46 })), { main: 'IN', sub: '베이스라인 1.5m 안쪽' }));
  check('label: long out in cm', same(labelStroke(out('long', 0.4)), { main: 'OUT', sub: '길게 40cm' }));
  check('label: wide out in cm', same(labelStroke(out('wide', 0.3)), { main: 'OUT', sub: '옆으로 30cm' }));
  check('label: metres from 1 m', same(labelStroke(out('long', 1.24)), { main: 'OUT', sub: '길게 1.2m' }) && labelStroke(out('long', 0.996)).sub === '길게 1.0m' && labelStroke(out('wide', 0.004)).sub === '옆으로 5cm');
  check('label: the depth as spoken (tenths, at least 0.1 m)', labelStroke(call({ depth: 0.013 })).sub === '베이스라인 0.1m 안쪽' && labelStroke(call({ depth: 0 })).sub === '베이스라인 0.1m 안쪽'
    && labelStroke(call({ depth: 0.96 })).sub === '베이스라인 1.0m 안쪽' && labelStroke(call({ depth: 2.94 })).sub === '베이스라인 2.9m 안쪽');
  // The screen says what the voice says: 37 cm out is "35cm" with "35센티",
  // 3.4 m out "3m 이상" with "3미터 이상", 3.3 m deep "3.5m" with "3미터 50".
  check('label: an out as spoken', labelStroke(out('long', 0.37)).sub === '길게 35cm' && phraseStroke(out('long', 0.37)) === '아웃. 길게 35센티'
    && labelStroke(out('long', 3.4)).sub === '길게 3m 이상' && labelStroke(out('wide', 2.96)).sub === '옆으로 3.0m', `${labelStroke(out('long', 0.37)).sub} ${labelStroke(out('long', 3.4)).sub}`);
  check('label: a depth from 3 m as spoken', labelStroke(call({ depth: 3.3 })).sub === '베이스라인 3.5m 안쪽' && phraseStroke(call({ depth: 3.3 })) === '인. 3미터 50 안쪽' && labelStroke(call({ depth: 3.2 })).sub === '베이스라인 3.0m 안쪽');
  {
    // every distance: the number on the screen is the number spoken
    const spoken = (w) => {
      if (w.endsWith('이상')) return 'over3';
      const m = w.match(/^(?:(\d+)미터)?\s*(\d+)?(센티)?$/);
      if (!m) return NaN;
      return m[3] ? Number(m[2]) / 100 : Number(m[1] || 0) + Number(m[2] || 0) / 100;
    };
    const shown = (s) => (s.endsWith('이상') ? 'over3' : s.endsWith('cm') ? Number(s.slice(0, -2)) / 100 : Number(s.slice(0, -1)));
    let bad = '';
    for (let g = 0.001; g < 4.2 && !bad; g += 0.0037) {
      const a = shown(labelStroke(out('long', g)).sub.replace('길게 ', '')), b = spoken(phraseStroke(out('long', g)).replace('아웃. 길게 ', ''));
      if (!(a === b || Math.abs(a - b) < 1e-9)) bad = `out ${g.toFixed(4)}: ${a} vs ${b}`;
    }
    for (let d = 0; d < 6 && !bad; d += 0.0037) {
      const a = shown(labelStroke(call({ depth: d })).sub.replace('베이스라인 ', '').replace(' 안쪽', '')), b = spoken(phraseStroke(call({ depth: d })).replace('인. ', '').replace(' 안쪽', ''));
      if (!(Math.abs(a - b) < 1e-9)) bad = `depth ${d.toFixed(4)}: ${a} vs ${b}`;
    }
    check('label and voice give the same distance for every out and depth', !bad, bad);
  }
  // a mark that reaches the baseline from 13 cm inside: not "close", depth 0
  const edge = judgeStroke(contactMark(1.0, 11.81, [0, 29, -7], [0, 20, 5]), { u: 1.0, v: 11.81 });
  check('label and voice agree for a mark that ends on the baseline', edge.in && !edge.near && edge.depth < 0.05 && labelStroke(edge).sub === '베이스라인 0.1m 안쪽' && phraseStroke(edge) === '인. 10센티 안쪽',
    `${JSON.stringify(labelStroke(edge))} ${phraseStroke(edge)}`);
  check('profile phrase and label', MODES.stroke.phrase === phraseStroke && MODES.stroke.label === labelStroke);
}

// --- which side the camera is on, and the camera recovered from the taps
{
  let n = 0;
  for (const spot of Object.keys(SPOTS)) {
    const centre = SPOTS[spot].pos[0] === 0;
    for (const mirror of centre ? [1] : [1, -1]) {
      const cam = camera(spot, mirror);
      // behind the centre either sideline may be called near; elsewhere the one on the camera's side
      for (const nearSide of centre ? [1, -1] : [mirror]) {
        const taps = tapsFor(cam, nearSide);
        const res = resolveStrokeCorners(taps);
        const label = `${spot}${mirror < 0 ? ' mirrored' : ''}${centre ? ` (near ${nearSide > 0 ? 'right' : 'left'})` : ''}`;
        check(`all four corners can be tapped, ${label}`, taps.every(([x, y]) => x > 0 && x < W && y > 0 && y < H), JSON.stringify(taps.map((p) => p.map(Math.round))));
        check(`side from the taps, ${label}`, res.side === nearSide && same(res.uv, STROKE_CORNERS.map((c) => [nearSide * c.uv[0], c.uv[1]])), `${res.side}`);
        check(`winding sign, ${label}`, Math.sign(quadSignedArea(taps)) === -nearSide);
        check(`side does not change when the tap list is rotated, ${label}`, [1, 2, 3].every((k) => resolveStrokeCorners(rotate(taps, k)).side === nearSide));
        const pipe = new Pipeline({ mode: 'stroke' });
        const err = tryCalib(pipe, taps, endOf(spot));
        check(`calibration accepted, ${label}`, !err, why(err));
        if (err) continue;
        const c = pipe.calib, P = cam.C;
        check(`calib side, uv and camera end, ${label}`, c.side === nearSide && same(c.uv, res.uv) && c.cameraEnd === endOf(spot));
        check(`camera position, ${label}`, near(c.cam.C[0], P[0], 0.03) && near(c.cam.C[1], P[1] - NET_Y, 0.03) && near(c.cam.C[2], P[2], 0.03) && c.cam.estimated && near(c.cam.hfov, 66, 0.3), `${c.cam.C.map((x) => x.toFixed(3))} vs ${[P[0], P[1] - NET_Y, P[2]].map((x) => x.toFixed(3))}`);
        // a ball centre 2 cm above the court maps back to the point below it
        let worst = 0;
        for (const [u, v] of [[0, 9], [3.9, 11.7], [-4.0, 6.5], [2, 12.8], [-4.4, 10]]) {
          const q = cam.project([...strokeToWorld(u, v), 0.02]);
          const g = pipe.imageToCourt(q[0], q[1], 0.02);
          worst = Math.max(worst, Math.hypot(g.u - u, g.v - v));
        }
        check(`court coordinates, ${label}`, worst < 0.005, `${(worst * 100).toFixed(2)}cm`);
        n++;
      }
    }
  }
  check('camera spots covered', n >= 25, `${n}`);
}

// --- tap orders no camera could have seen are refused; correct ones never
{
  // every order from every spot, exact taps: only orders that give the true
  // court may be accepted, and the correct one always is
  for (const spot of Object.keys(SPOTS)) {
    const centre = SPOTS[spot].pos[0] === 0;
    for (const mirror of centre ? [1] : [1, -1]) {
      const cam = camera(spot, mirror);
      const taps = tapsFor(cam, mirror);
      const label = `${spot}${mirror < 0 ? ' mirrored' : ''}`;
      const pipe = new Pipeline({ mode: 'stroke' });
      check(`correct order accepted with the true court, ${label}`, !tryCalib(pipe, taps, endOf(spot)) && courtError(pipe, cam) < 0.01);
      const good = pipe.calib;
      for (const o of ORDERS.slice(1)) {
        const p = new Pipeline({ mode: 'stroke' });
        const err = tryCalib(p, inOrder(taps, o), endOf(spot));
        const nature = NATURE[o.name];
        if (!err) check(`order ${o.name} (${nature}) accepted only with the true court, ${label}`, courtError(p, cam) < 0.01, `court ${courtError(p, cam).toFixed(2)} m off`);
        if (nature === 'renamed') {
          // from the side the camera then comes out on the side called far
          check(`order ${o.name}: near and far swapped, ${label}`, Math.abs(SPOTS[spot].pos[0]) > 4 ? !!err && err.code === 'farSide' : !err, why(err));
        } else {
          check(`order ${o.name} (${nature}) refused, ${label}`, !!err && hasHangul(err.message) && (nature === 'halfTurn' ? ['end', 'inCourt', 'pastNet', 'farSide'] : ['shape', 'fov']).includes(err.code), why(err));
        }
        if (o.name === '(1,+)') check(`a refused calibration keeps the previous one, ${label}`, !!tryCalib(pipe, inOrder(taps, o), endOf(spot)) && pipe.calib === good);
      }
    }
  }
  // tap error: correct taps pass, wrong orders are still refused
  const r = rng(11);
  for (const [spot, sigma] of [['FENCE30', 1], ['FENCE16', 1], ['SIDEBASE30', 1], ['A25', 1], ['NETSIDE30', 1], ['SERVICEEXT25', 1], ['BASEEXT20', 1], ['BACKC30', 1], ['FENCE30', 2], ['FENCE30_5M', 2], ['A25', 2], ['BACKC30', 2], ['SERVICEEXT25', 2]]) {
    const cam = camera(spot);
    const taps = tapsFor(cam, 1);
    let refused = 0, missed = 0;
    const N = 60;
    for (let k = 0; k < N; k++) {
      const noisy = taps.map(([x, y]) => [x + r.gauss() * sigma, y + r.gauss() * sigma]);
      if (tryCalib(new Pipeline({ mode: 'stroke' }), noisy, endOf(spot))) refused++;
      for (const o of ORDERS.slice(1)) {
        const p = new Pipeline({ mode: 'stroke' });
        if (!tryCalib(p, inOrder(noisy, o), endOf(spot)) && courtError(p, cam) > 0.3) missed++;
      }
    }
    check(`${sigma} px tap error, ${spot}: correct taps accepted, no wrong court`, refused === 0 && missed === 0, `refused ${refused}/${N}, wrong courts accepted ${missed}/${7 * N}`);
  }
  // Randomized spots (both sides), as a phone sees them: aim off by up to a
  // metre, roll up to 5 degrees, principal point up to 20 px off, some lens
  // distortion, 1.3-3.5 m high, 1-2 px tap error. Away from the middle of
  // the back court and 2.5 m or more past the net, correct taps always pass,
  // and no order that turns the court is accepted.
  {
    const rr = rng(23);
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const unit = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l); };
    const phone = ({ pos, target, hfov, roll, ppx, ppy, k1 }) => {
      const f = (W / 2) / Math.tan(hfov * Math.PI / 360);
      const fwd = unit(sub(target, pos));
      const r0 = unit([fwd[1], -fwd[0], 0]), d0 = [fwd[1] * r0[2] - fwd[2] * r0[1], fwd[2] * r0[0] - fwd[0] * r0[2], fwd[0] * r0[1] - fwd[1] * r0[0]];
      const right = r0.map((x, i) => Math.cos(roll) * x + Math.sin(roll) * d0[i]), down = d0.map((x, i) => -Math.sin(roll) * r0[i] + Math.cos(roll) * x);
      return {
        project(P) {
          const d = sub(P, pos), z = dot(fwd, d);
          if (z <= 1e-6) return null;
          let x = dot(right, d) / z, y = dot(down, d) / z;
          const k = 1 + k1 * (x * x + y * y);
          return [W / 2 + ppx + f * x * k, H / 2 + ppy + f * y * k, z];
        },
      };
    };
    const FAMILIES = {
      'back-fence corner': { x: [6, 9.1], y: [27.0, 30.1], end: 'back' },
      'behind the centre': { x: [-1.2, 1.2], y: [27.5, 30.1], end: 'back' },
      'side fence behind the baseline': { x: [7.5, 9.1], y: [23.0, 27.5], end: 'back' },
      'side fence at the service line': { x: [7.5, 9.1], y: [15.5, 19.5], end: 'net' },
      'side fence 2.5-4 m past the net': { x: [7.5, 9.1], y: [14.4, 15.9], end: 'net' },
    };
    for (const [fam, F] of Object.entries(FAMILIES)) {
      let made = 0, refused = 0, wrong = 0, renamedOk = 0;
      for (let guard = 0; made < 40 && guard < 4000; guard++) {
        const mirror = rr() < 0.5 ? 1 : -1;
        const pos = [rr.range(...F.x) * mirror, rr.range(...F.y), rr.range(1.3, 3.5)];
        const cam = phone({ pos, target: [rr.range(-2.5, 1.0) * mirror, NET_Y + rr.range(6, 10), rr.range(-1.2, 0.2)], hfov: rr.range(58, 75), roll: rr.range(-5, 5) * Math.PI / 180, ppx: rr.range(-20, 20), ppy: rr.range(-20, 20), k1: rr.range(-0.03, 0.02) });
        const nearSide = Math.abs(pos[0]) < 1.5 ? (rr() < 0.5 ? 1 : -1) : Math.sign(pos[0]);
        const truth = STROKE_CORNERS.map((c) => cam.project([...strokeToWorld(nearSide * c.uv[0], c.uv[1]), 0]));
        if (!truth.every((q) => q && q[0] > 8 && q[0] < W - 8 && q[1] > 8 && q[1] < H - 8)) continue;
        made++;
        for (const sigma of [1, 2]) {
          const noisy = truth.map((q) => [q[0] + rr.gauss() * sigma, q[1] + rr.gauss() * sigma]);
          for (const o of ORDERS) {
            const p = new Pipeline({ mode: 'stroke' });
            const err = tryCalib(p, inOrder(noisy, o), F.end);
            if (o.name === '(0,+)' && err) refused++;
            if (!err && (NATURE[o.name] === 'halfTurn' || NATURE[o.name] === 'quarterTurn')) wrong++; // (a court 2 m or more off)
            if (!err && o.name === '(1,-)') renamedOk++;
          }
        }
      }
      check(`random spots, ${fam}: correct taps accepted, no wrong court`, made === 40 && refused === 0 && wrong === 0, `cameras ${made}, correct refused ${refused}/${2 * made}, wrong courts accepted ${wrong}`);
      if (fam === 'behind the centre') check('random spots behind the centre: either sideline may be called near', renamedOk === 2 * made, `${renamedOk}/${2 * made}`);
    }
  }
  // The half turn cannot be told from the taps: a camera beside the net,
  // started at the near service-line corner and going along the service
  // line, gives exactly the picture of a back-fence camera on the other side
  // tapped correctly. Which end the camera is at decides.
  {
    const spot = 'NETSIDE30';
    const cam = camera(spot), taps = tapsFor(cam, 1), P = cam.C;
    const slip = inOrder(taps, ORDERS.find((o) => o.name === '(3,-)'));
    const asNet = tryCalib(new Pipeline({ mode: 'stroke' }), slip, 'net');
    check('net-side camera: the half-turn order is refused when the camera is said to be at the net', !!asNet && asNet.code === 'end', why(asNet));
    const p = new Pipeline({ mode: 'stroke' });
    const asBack = tryCalib(p, slip, 'back');
    // (known limit, pinned: given the wrong end, this order is believed)
    check('net-side camera said to be at the back: the twin camera is believed', !asBack && near(p.calib.cam.C[0], -P[0], 0.03) && near(p.calib.cam.C[1], 2 * STROKE_MID - (P[1] - NET_Y), 0.03) && near(p.calib.cam.C[2], P[2], 0.03) && courtError(p, cam) > 1.5,
      `${why(asBack)} ${p.calib ? p.calib.cam.C.map((x) => x.toFixed(2)) : ''}`);
    const correctAsBack = tryCalib(new Pipeline({ mode: 'stroke' }), taps, 'back');
    check('net-side camera said to be at the back: the correct order is refused, naming the end', !!correctAsBack && correctAsBack.code === 'end' && /서비스라인에 가까운/.test(correctAsBack.message), why(correctAsBack));
    const halfA = tryCalib(new Pipeline({ mode: 'stroke' }), inOrder(taps, ORDERS.find((o) => o.name === '(2,+)')), 'back');
    check('net-side camera said to be at the back: the other half-turn order is refused (far side)', !!halfA && halfA.code === 'farSide', why(halfA));
    const fence = camera('FENCE30', -1);
    const fenceAsNet = tryCalib(new Pipeline({ mode: 'stroke' }), tapsFor(fence, -1), 'net');
    check('back-fence camera said to be at the net is refused', !!fenceAsNet && fenceAsNet.code === 'end' && /베이스라인에 가까운/.test(fenceAsNet.message), why(fenceAsNet));
    // (the camera end first: re-tapping with the lines swapped, which the
    // message used to suggest first, is exactly the order then accepted)
    const endFirst = (e) => !!e && e.message.indexOf('"카메라를 둔 쪽"') >= 0 && e.message.indexOf('"카메라를 둔 쪽"') < e.message.indexOf('①②');
    check('a camera-end refusal names the camera end before the lines', endFirst(correctAsBack) && endFirst(fenceAsNet), why(correctAsBack));
    let threw = false;
    try { new Pipeline({ mode: 'stroke' }).setCalibration(taps, W, H, { cameraEnd: 'side' }); } catch (e) { threw = e instanceof TypeError; }
    check('an unknown camera end is a programming error', threw);
    check('serve mode ignores the camera end', !tryCalib(new Pipeline(), CORNERS.map((c) => camera('A25').project([...boxToWorld(c.uv[0], c.uv[1]), 0]).slice(0, 2)), 'net'));
  }
  // the camera check on its own: each rule, and what it is given
  {
    const cam = (C, o = {}) => ({ C, estimated: true, hfov: 66, residual: { angle: 1, ratio: 0.01 }, ...o });
    const code = (c, o) => { const pr = strokeCameraProblem(c, o); return pr ? pr.code : null; };
    check('camera check: a good back camera', code(cam([9, 17.9, 3]), { side: 1 }) === null && code(cam([-9, 17.9, 3]), { side: -1 }) === null);
    check('camera check: no camera', code(null) === 'camera');
    check('camera check: the shape', code(cam([9, 17.9, 3], { estimated: false })) === 'shape' && code(cam([9, 17.9, 3], { residual: { angle: 16, ratio: 0 } })) === 'shape'
      && code(cam([9, 17.9, 3], { residual: { angle: 0, ratio: 0.16 } })) === 'shape' && code(cam([9, 17.9, 3], { residual: { angle: 14.9, ratio: 0.149 } })) === null);
    check('camera check: the field of view', code(cam([9, 17.9, 3], { hfov: 44 })) === 'fov' && code(cam([9, 17.9, 3], { hfov: 101 })) === 'fov' && code(cam([9, 17.9, 3], { hfov: 46 })) === null);
    check('camera check: past the net', code(cam([9, 0.4, 3]), { end: 'net' }) === 'pastNet' && code(cam([9, 0.6, 3]), { end: 'net' }) === null && code(cam([9, 0.6, 3]), { end: 'net', pastNet: 0.7 }) === 'pastNet');
    check('camera check: on the court', code(cam([2, 11.0, 3])) === 'inCourt' && code(cam([2, 12.0, 3])) === null);
    check('camera check: the end, with a margin around the middle', code(cam([9, STROKE_MID + 0.7, 3])) === 'end' && code(cam([9, STROKE_MID + 0.8, 3])) === null
      && code(cam([9, STROKE_MID - 0.7, 3]), { end: 'net' }) === 'end' && code(cam([9, STROKE_MID - 0.8, 3]), { end: 'net' }) === null && same(CAMERA_ENDS, ['back', 'net']));
    check('camera check: the side called far', code(cam([9, 17.9, 3]), { side: -1 }) === 'farSide' && code(cam([3.9, 17.9, 3]), { side: -1 }) === null);
    check('camera check: the height', code(cam([9, 17.9, 0.2])) === 'height' && code(cam([9, 17.9, 12.5])) === 'height' && code(cam([9, 17.9, 11.5])) === null);
    // a real camera 14 m up (on a building behind the court)
    const high = makeCamera({ pos: [9, 29.8, 14], target: [-2, 17, 0], W, H, hfov: 66 });
    const e = tryCalib(new Pipeline({ mode: 'stroke' }), tapsFor(high, 1));
    check('a camera 14 m up is refused (height)', !!e && e.code === 'height', why(e));
  }
  // a camera behind the hitter cannot see a ball come over the net
  const behind = makeCamera({ pos: [5, -6, 3], target: [0, 18, 0], W, H, hfov: 66 });
  const err = tryCalib(new Pipeline({ mode: 'stroke' }), tapsFor(behind, 1));
  check('camera behind the hitter is refused', !!err && /네트/.test(err.message), why(err));
  // serve mode keeps accepting what it always accepted (it warns on screen instead)
  const a25 = makeCamera({ pos: [6.5, 25.3, 2.5], target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  const box = CORNERS.map((c) => a25.project([...boxToWorld(c.uv[0], c.uv[1]), 0]).slice(0, 2));
  check('serve mode does not refuse a wrong corner order', !tryCalib(new Pipeline(), rotate(box, 1)) && !tryCalib(new Pipeline(), rotate(box, 3)));
}

// --- view coverage
// the same definitions, worked out with the simulated camera instead of the homography
function expected(cam, mode) {
  const inFrame = (u, v) => {
    const q = cam.project([...(mode.key === 'serve' ? boxToWorld(u, v) : strokeToWorld(u, v)), 0]);
    return !!q && q[0] >= 0 && q[0] <= W && q[1] >= 0 && q[1] <= H;
  };
  const V = mode.viewZone, Z = mode.zone;
  const nu = Math.round((V.uMax - V.uMin) / 0.1), nv = Math.round((V.vMax - V.vMin) / 0.1);
  let n = 0;
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) if (inFrame(V.uMin + (V.uMax - V.uMin) * (i + 0.5) / nu, V.vMin + (V.vMax - V.vMin) * (j + 0.5) / nv)) n++;
  const reach = (fits, max) => {
    if (!fits(0)) return 0;
    let lo = 0, hi = max;
    if (fits(max)) return max;
    for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; if (fits(m)) lo = m; else hi = m; }
    return lo;
  };
  const [a, b] = mode.cover.wideV;
  return {
    frac: n / (nu * nv),
    behind: reach((d) => inFrame(Z.uMin, Z.vMax + d) && inFrame(Z.uMax, Z.vMax + d), 4),
    wideL: reach((w) => inFrame(Z.uMin - w, a) && inFrame(Z.uMin - w, b), 2),
    wideR: reach((w) => inFrame(Z.uMax + w, a) && inFrame(Z.uMax + w, b), 2),
  };
}
{
  const got = {};
  for (const [spot, mirror] of [['FENCE30', 1], ['FENCE30', -1], ['FENCE16', 1], ['SIDEBASE30', 1], ['A25', 1], ['NETSIDE30', 1], ['BACKC30', 1]]) {
    const cam = camera(spot, mirror);
    const pipe = new Pipeline({ mode: 'stroke' });
    pipe.setCalibration(tapsFor(cam, mirror), W, H, { cameraEnd: endOf(spot) });
    const cov = pipe.calib.coverage, e = expected(cam, MODES.stroke);
    const label = `${spot}${mirror < 0 ? ' mirrored' : ''}`;
    got[label] = cov;
    check(`coverage fields, ${label}`, same(Object.keys(cov).sort(), ['behind', 'frac', 'ok', 'wideL', 'wideR']));
    check(`coverage matches the camera, ${label}`, near(cov.frac, e.frac, 0.002) && near(cov.behind, e.behind, 0.01) && near(cov.wideL, e.wideL, 0.01) && near(cov.wideR, e.wideR, 0.01),
      `${JSON.stringify(cov)} vs ${JSON.stringify(e)}`);
    check(`coverage ok rule, ${label}`, cov.ok === (cov.frac >= 0.98 && cov.behind >= 2.5));
  }
  const r2 = (x) => (typeof x === 'number' ? +x.toFixed(2) : x);
  console.log(`stroke coverage: ${Object.entries(got).map(([k, c]) => `${k} frac ${r2(c.frac)} behind ${r2(c.behind)} wideL ${r2(c.wideL)} wideR ${r2(c.wideR)}${c.ok ? ' ok' : ' NOT ok'}`).join(' | ')}`);
  const f = got.FENCE30, fm = got['FENCE30 mirrored'];
  check('back-fence corner sees the whole zone and 4 m past the baseline', f.ok && f.frac === 1 && f.behind === 4, JSON.stringify(f));
  check('mirrored camera: the same numbers, left and right swapped', near(fm.frac, f.frac, 1e-9) && near(fm.behind, f.behind, 1e-6) && near(fm.wideL, f.wideR, 1e-3) && near(fm.wideR, f.wideL, 1e-3), `${JSON.stringify(fm)}`);
  check('serve spot A misses long balls', !got.A25.ok && got.A25.behind < 2.5, JSON.stringify(got.A25));
  // serve: the box plus 1 m
  const a25 = makeCamera({ pos: [6.5, 25.3, 2.5], target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  const sp = new Pipeline();
  const sc = sp.setCalibration(CORNERS.map((c) => a25.project([...boxToWorld(c.uv[0], c.uv[1]), 0]).slice(0, 2)), W, H);
  const se = expected(a25, MODES.serve);
  // around the thresholds of "ok" (frac 0.98 and 2.5 m past the baseline)
  for (const [label, pos, target, ok, inRange] of [
    ['almost all of the zone, 2.3 m past the baseline', [6, 30, 2.5], [-1, 20, -1], false, (c) => c.frac >= 0.98 && c.behind >= 2.0 && c.behind < 2.5],
    ['93 % of the zone, 2.7 m past the baseline', [4.5, 30, 2], [-3, 19, -1], false, (c) => c.frac >= 0.9 && c.frac < 0.98 && c.behind >= 2.5],
    ['99 % of the zone, 2.7 m past the baseline', [5.5, 30, 2.5], [-1, 21, -1], true, (c) => c.frac >= 0.98 && c.behind >= 2.5 && c.behind < 3],
  ]) {
    const cam = makeCamera({ pos, target, W, H, hfov: 66 });
    const pipe = new Pipeline({ mode: 'stroke' });
    pipe.setCalibration(tapsFor(cam, 1), W, H);
    const cov = pipe.calib.coverage, e = expected(cam, MODES.stroke);
    check(`coverage near the thresholds: ${label}`, cov.ok === ok && inRange(cov) && near(cov.frac, e.frac, 0.002) && near(cov.behind, e.behind, 0.01), JSON.stringify(cov));
  }
  // ground behind the camera is never in view (a homography alone would
  // put it in the sky, mirrored): a camera on the court looking up
  {
    const cam = makeCamera({ pos: [0, NET_Y + 6, 1.0], target: [0, NET_Y - 10, 2.0], W, H, hfov: 66 });
    const quad = [[-2, 1], [2, 1], [2, 4], [-2, 4]];
    const cov = viewCoverage(homography(quad, quad.map(([u, v]) => cam.project([...strokeToWorld(u, v), 0]).slice(0, 2))), W, H, MODES.stroke, quad);
    check('coverage counts nothing behind the camera', cov.frac === expected(cam, MODES.stroke).frac && cov.frac === 0 && cov.behind === 0 && !cov.ok, JSON.stringify(cov));
  }
  check('serve coverage: box plus 1 m in view from spot A', sc.coverage.ok && sc.coverage.frac === 1 && near(sc.coverage.behind, se.behind, 0.01) && near(sc.coverage.wideL, se.wideL, 0.01) && near(sc.coverage.wideR, se.wideR, 0.01), JSON.stringify(sc.coverage));
  check('serve calib uv and side', same(sc.uv, CORNERS.map((c) => c.uv)) && sc.side === 1);
}

// --- ideal groundstrokes through the pipeline
// The detector is replaced by the projected ball position plus 0.3 px of
// noise. Strokes are launched from the hitter's baseline at 0.7-1.1 m with
// sim.js aimServe (60-130 km/h, slice to topspin) and flown on through their
// second bounce; the whole flight is visible, from the racket.
function makeStrokes(n, seed) {
  const r = rng(seed);
  const out = [];
  for (let guard = 0; out.length < n && guard < 60 * n; guard++) {
    const kind = r();
    let u, v;
    if (kind < 0.45) { u = r.range(-3.8, 3.8); v = r.range(8.5, 11.6); } // deep
    else if (kind < 0.6) { u = r.range(-3.8, 3.8); v = r.range(4.0, 8.5); } // mid court and short
    else if (kind < 0.8) { u = r.range(-3.8, 3.8); v = r.range(12.1, 14.5); } // long
    else { u = (r() < 0.5 ? -1 : 1) * r.range(4.3, 5.2); v = r.range(6.5, 11.5); } // wide
    const traj = aimServe({
      start: [r.range(-3, 3), r.range(-0.8, 0), r.range(0.7, 1.1)], X: u, Y: NET_Y + v,
      speed: r.range(17, 36), spin: r() < 0.2 ? -r.range(3, 8) : r.range(0, 25),
      e: r.range(0.7, 0.85), mu: r.range(0.55, 0.75), tauC: r.range(0.0035, 0.0055), tMax: 3.5,
    });
    if (!traj || traj.netClear < 0.05) continue;
    const c = traj.contact;
    let gap = Infinity, reach = -Infinity;
    for (const d of c.mark) {
      gap = Math.min(gap, rectSignedDistance(d.X, d.Y - NET_Y, STROKE_ZONE) - d.a);
      reach = Math.max(reach, d.Y - NET_Y + d.a);
    }
    out.push({ traj, u: c.X, v: c.Y - NET_Y, gap, depth: gap <= 0 ? Math.max(0, BASELINE - reach) : null });
  }
  return out;
}

// One continuous stream: a ball every `gap` seconds; hide(i, tl) hides ball i
// at time tl of its flight. Returns the events and, per ball, its call.
function runStrokes({ spot = 'FENCE30', mirror = 1, fps = 30, strokes, gap = 4, sigma = 0.3, hide = null, onFrame = null, settings = {} }) {
  const cam = camera(spot, mirror);
  const pipe = new Pipeline({ mode: 'stroke', ...settings });
  pipe.setCalibration(tapsFor(cam, mirror), W, H, { cameraEnd: endOf(spot) });
  let cur = [];
  pipe.detector.process = () => cur;
  const rn = rng(17);
  const events = [];
  const tEnd = 0.5 + strokes.length * gap + 3;
  for (let k = 0, tg = 0; tg < tEnd; tg = ++k / fps) {
    const roi = pipe.calib.roi, sx = roi.w / roi.outW, sy = roi.h / roi.outH;
    cur = [];
    strokes.forEach((s, i) => {
      const tl = tg - (0.5 + i * gap), T = s.traj.T;
      if (tl < 0 || tl > T[T.length - 1] || (hide && hide(i, tl, s))) return;
      const q = cam.project(ballAt(s.traj, tl));
      if (q && q[0] >= 0 && q[0] < W && q[1] >= 0 && q[1] < H) {
        cur.push({ x: (q[0] + rn.gauss() * sigma - roi.x) / sx, y: (q[1] + rn.gauss() * sigma - roi.y) / sy, area: 6, w: 3, h: 3, weight: 300 });
      }
    });
    for (const e of pipe.process(tg, null, roi.outW, roi.outH, { trusted: true }).events) events.push(e);
    if (onFrame) onFrame(pipe, tg);
  }
  const calls = strokes.map((s, i) => events.find((e) => e.type === 'bounce' && Math.abs(e.t - (0.5 + i * gap + s.traj.contact.t)) < 0.15) || null);
  return { pipe, events, calls };
}

function summarize(strokes, res) {
  const o = { n: strokes.length, called: 0, unsure: res.events.filter((e) => e.type === 'unsure').length, extra: 0, wrongClear: 0, sideWrong: 0, err: [], depthErr: [], modeOk: true };
  o.extra = res.events.filter((e) => e.type === 'bounce').length - res.calls.filter(Boolean).length;
  strokes.forEach((s, i) => {
    const e = res.calls[i];
    if (!e) return;
    o.called++;
    if (e.mode !== 'stroke') o.modeOk = false;
    o.err.push(Math.hypot(e.court.u - s.u, e.court.v - s.v));
    if (Math.abs(s.gap) > 0.15) {
      if (e.call.in !== (s.gap <= 0)) o.wrongClear++;
      if (Math.abs(s.u) > 0.3 && e.call.side !== (s.u > 0 ? 'right' : 'left')) o.sideWrong++;
    }
    if (e.call.in && s.depth !== null) o.depthErr.push(Math.abs(e.call.depth - s.depth));
  });
  o.err.sort((a, b) => a - b);
  o.median = o.err.length ? o.err[o.err.length >> 1] : NaN;
  o.max = o.err.length ? o.err[o.err.length - 1] : NaN;
  o.depthMax = o.depthErr.length ? Math.max(...o.depthErr) : 0;
  return o;
}
const cm = (m) => `${(m * 100).toFixed(1)}cm`;
const show = (o) => `called ${o.called}/${o.n}, "not judged" ${o.unsure}, extra calls ${o.extra}, clear in/out wrong ${o.wrongClear}, side wrong ${o.sideWrong}, landing error median ${cm(o.median)} max ${cm(o.max)}, depth error max ${cm(o.depthMax)}`;

// The same strokes hit to the other side (the court and the flight are symmetric).
const mirrorStroke = (s) => ({
  ...s,
  u: -s.u,
  traj: {
    T: s.traj.T,
    P: s.traj.P.map(([x, y, z]) => [-x, y, z]),
    contact: { ...s.traj.contact, X: -s.traj.contact.X, mark: s.traj.contact.mark.map((d) => ({ ...d, X: -d.X })) },
  },
});

const strokes = makeStrokes(16, 7);
check('strokes generated', strokes.length === 16 && strokes.some((s) => s.gap > 0.15) && strokes.some((s) => s.gap < -0.15) && strokes.some((s) => s.traj.contact.second));
for (const [spot, mirror, fps] of [['FENCE30', 1, 30], ['FENCE30', -1, 60], ['FENCE25', 1, 60]]) {
  // the mirrored camera sees the same strokes, mirrored
  const set = mirror > 0 ? strokes : strokes.map(mirrorStroke);
  const o = summarize(set, runStrokes({ spot, mirror, fps, strokes: set }));
  const label = `${spot}${mirror < 0 ? ' mirrored' : ''} ${fps} fps`;
  console.log(`stroke e2e ${label}: ${show(o)}`);
  check(`every stroke called once, at its first bounce, ${label}`, o.called === o.n && o.unsure === 0 && o.extra === 0 && o.modeOk, show(o));
  check(`calls right, ${label}`, o.wrongClear === 0 && o.sideWrong === 0, show(o));
  check(`landing spot and depth, ${label}`, o.median < 0.03 && o.max < 0.10 && o.depthMax < 0.10, show(o));
}

// a bounce out of sight: announced as not judged, never silent, never guessed
{
  const set = makeStrokes(12, 9);
  const hidden = (i) => i % 3 === 1;
  const res = runStrokes({ strokes: set, gap: 4, hide: (i, tl, s) => hidden(i) && Math.abs(tl - s.traj.contact.t) < 0.05 });
  let unsure = 0, wrong = 0, calledVisible = 0;
  set.forEach((s, i) => {
    const t0 = 0.5 + i * 4;
    const mine = res.events.filter((e) => e.t >= t0 && e.t < t0 + 4);
    if (hidden(i)) {
      if (mine.some((e) => e.type === 'bounce')) wrong++;
      if (mine.some((e) => e.type === 'unsure')) unsure++;
    } else if (res.calls[i]) calledVisible++;
  });
  const nh = set.filter((s, i) => hidden(i)).length;
  console.log(`stroke e2e bounce out of sight: "not judged" ${unsure}/${nh}, called anyway ${wrong}, visible balls called ${calledVisible}/${set.length - nh}`);
  check('a bounce out of sight is announced as not judged', unsure === nh && wrong === 0 && calledVisible === set.length - nh, `${unsure}/${nh}, wrong ${wrong}, visible ${calledVisible}`);
}

// strokes stopped by the net say nothing
{
  const set = makeStrokes(10, 10).map((s) => {
    const k = s.traj.P.findIndex((p) => p[1] >= NET_Y - 0.05);
    const T = s.traj.T.slice(0, k), P = s.traj.P.slice(0, k);
    const p0 = P[k - 1], t0 = T[k - 1];
    for (let t = 0.002; t < 1; t += 0.002) {
      const z = p0[2] - 4.905 * t * t;
      if (z < BALL_R) break;
      T.push(t0 + t);
      P.push([p0[0], p0[1] - 0.05 - 0.3 * t, z]);
    }
    return { ...s, traj: { T, P, contact: s.traj.contact } };
  });
  const res = runStrokes({ strokes: set, gap: 3 });
  check('strokes into the net are silent', res.events.length === 0, `${res.events.length} events`);
}

// processing resolution changed mid-flight: the ball is still followed and called
{
  const set = makeStrokes(1, 12);
  const s = set[0];
  const tMid = 0.5 + s.traj.contact.t - 0.3;
  let before = null, after = null;
  const res = runStrokes({
    strokes: set, gap: 4, fps: 30,
    onFrame: (pipe, tg) => {
      if (before || tg < tMid) return;
      const tr = pipe.tracker.tracks.find((x) => x.count > 10);
      pipe.pendingLost = { t: tg - 5, due: tg + 100 }; // stand-ins: must survive untouched
      pipe.lostHigh = { t: tg - 6 };
      pipe.lastEventT = tg - 7;
      const balls = { losses: pipe.losses, highs: pipe.highs, holds: pipe.holds, recent: pipe.recent, live: pipe.live };
      before = { id: tr && tr.id, count: tr && tr.count, roi: { ...pipe.calib.roi }, maxArea: pipe.detector.maxArea, pending: pipe.pendingLost, lostHigh: pipe.lostHigh, last: pipe.lastEventT, calib: pipe.calib, balls };
      pipe.setMaxPixels(300000);
      const tr2 = pipe.tracker.tracks.find((x) => x.id === before.id);
      after = { count: tr2 && tr2.count, roi: pipe.calib.roi, maxArea: pipe.detector.maxArea, pending: pipe.pendingLost, lostHigh: pipe.lostHigh, last: pipe.lastEventT, calib: pipe.calib,
        balls: { losses: pipe.losses, highs: pipe.highs, holds: pipe.holds, recent: pipe.recent, live: pipe.live } };
      pipe.pendingLost = null;
      pipe.lostHigh = null;
      pipe.lastEventT = -Infinity;
    },
  });
  const b = before, a = after;
  check('setMaxPixels keeps the track and the report state', b && b.id && a.count === b.count && a.pending === b.pending && a.lostHigh === b.lostHigh && a.last === b.last && a.calib === b.calib
    && Object.keys(b.balls).every((k) => a.balls[k] === b.balls[k]),
    JSON.stringify({ b: b && { id: b.id, count: b.count }, a: a && { count: a.count } }));
  check('setMaxPixels rescales the region only', a && a.roi.scale < b.roi.scale && a.roi.x === b.roi.x && a.roi.y === b.roi.y && a.roi.w === b.roi.w && a.roi.h === b.roi.h && a.roi.outW * a.roi.outH <= 300000 * 1.01 && a.maxArea < b.maxArea,
    JSON.stringify({ b: b && b.roi, a: a && a.roi }));
  check('ball still called after the change', !!res.calls[0] && res.events.filter((e) => e.type === 'bounce').length === 1);
}

// the two ceilings: first seen high over the hitter's side is not "born
// past the net" (bornCeiling), while seen past the net is (pastCeiling)
{
  const cam = camera('FENCE30');
  const pipe = new Pipeline({ mode: 'stroke' });
  pipe.setCalibration(tapsFor(cam, 1), W, H);
  const U = MODES.stroke.unsure;
  // a lob 7 m up, 5 m before the net: its line of sight crosses the net between the two ceilings
  const q = cam.project([...strokeToWorld(0, -5), 7]);
  const C = pipe.calib.cam.C, d = pipe.calib.cam.ray(q[0], q[1]);
  const zAtNet = C[2] + ((U.pastNet - C[1]) / d[1]) * d[2];
  check('a lob over the hitter\'s side crosses the net between the two ceilings', U.pastCeiling < zAtNet && zAtNet < U.bornCeiling, zAtNet.toFixed(2));
  check('stroke: seen there, it is past the net (pastCeiling)', pipe._pastNet(q[0], q[1]) === true);
  check('stroke: first seen there, it was not born past the net (bornCeiling)', pipe._bornPast({ first: { x: q[0], y: q[1] } }) === false);
  // serve: one ceiling for both, as before
  const sc = makeCamera({ pos: [6.5, 25.3, 2.5], target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  const sp = new Pipeline();
  sp.setCalibration(CORNERS.map((c) => sc.project([...boxToWorld(c.uv[0], c.uv[1]), 0]).slice(0, 2)), W, H);
  const sq = sc.project([...boxToWorld(2, -5), 7]);
  const sC = sp.calib.cam.C, sd = sp.calib.cam.ray(sq[0], sq[1]);
  const sz = sC[2] + ((MODES.serve.unsure.pastNet - sC[1]) / sd[1]) * sd[2];
  check('serve: the same ball counts as born past the net (both ceilings 4.5 m)', sz > 4.5 && sz < 9 && sp._bornPast({ first: { x: sq[0], y: sq[1] } }) === true && sp._pastNet(sq[0], sq[1]) === true, sz.toFixed(2));
}

// without the flight fit (the 2D path): the stroke nominal mark, the doubled
// "close" band
{
  // balls aimed 5-20 cm from the lines, and some anywhere
  const r = rng(31);
  const set = makeStrokes(10, 33);
  for (let guard = 0; set.length < 22 && guard < 400; guard++) {
    const line = r();
    const off = (r() < 0.5 ? -1 : 1) * r.range(0.05, 0.2);
    const u = line < 0.5 ? (r() < 0.5 ? -1 : 1) * (4.115 + off) : r.range(-3.5, 3.5), v = line < 0.5 ? r.range(7.5, 11) : BASELINE + off;
    const traj = aimServe({ start: [r.range(-2, 2), r.range(-0.8, 0), r.range(0.8, 1.0)], X: u, Y: NET_Y + v, speed: r.range(20, 30), spin: r.range(5, 20), e: 0.78, mu: 0.65, tauC: 0.0045, tMax: 3.5 });
    if (!traj || traj.netClear < 0.05) continue;
    let gap = Infinity, reach = -Infinity;
    for (const dd of traj.contact.mark) { gap = Math.min(gap, rectSignedDistance(dd.X, dd.Y - NET_Y, STROKE_ZONE) - dd.a); reach = Math.max(reach, dd.Y - NET_Y + dd.a); }
    set.push({ traj, u: traj.contact.X, v: traj.contact.Y - NET_Y, gap, depth: gap <= 0 ? Math.max(0, BASELINE - reach) : null });
  }
  const res = runStrokes({ strokes: set, settings: { refine3d: false } });
  const calls = res.events.filter((e) => e.type === 'bounce');
  const o = summarize(set, res);
  console.log(`stroke e2e 2D path (no flight fit) FENCE30 30 fps: ${show(o)}`);
  check('2D path: calls made without the flight fit', set.length === 22 && o.called >= 18 && o.extra === 0 && calls.every((e) => e.method === '2d' && e.fit3d === null && e.mode === 'stroke'), show(o));
  check('2D path: calls right', o.wrongClear === 0 && o.sideWrong === 0, show(o));
  const sMark = (e) => nominalMark(e.court.u, e.court.v, MODES.stroke.bounce);
  check('2D path: the mark is the typical groundstroke\'s (not a serve\'s)', calls.every((e) => same(e.mark, sMark(e))) && calls.some((e) => !same(sMark(e), nominalMark(e.court.u, e.court.v, NOMINAL_SERVE))));
  const band = calls.filter((e) => Math.abs(e.call.gap) >= MODES.stroke.nearBand && Math.abs(e.call.gap) < 2 * MODES.stroke.nearBand);
  check('2D path: "close" within twice the near band', calls.every((e) => e.call.near === (Math.abs(e.call.gap) < 2 * MODES.stroke.nearBand)) && band.length > 0 && band.every((e) => e.call.near), `${band.length} calls between one and two bands`);
}

// switching modes
{
  const cam = camera('FENCE30');
  const pipe = new Pipeline({ mode: 'stroke' });
  check('mode option', pipe.mode === MODES.stroke && pipe.detector.maxCands === 20 && pipe.tracker.o.refractory === 0.7);
  check('default mode is serve', new Pipeline().mode === MODES.serve && new Pipeline({ threshold: 20 }).mode.key === 'serve');
  pipe.setCalibration(tapsFor(cam, 1), W, H);
  pipe.tracker.update(1, [{ x: 100, y: 100, area: 4 }]);
  pipe.pendingLost = { t: 1, due: 2 };
  pipe.lostHigh = { t: 1 };
  pipe.lastEventT = 1;
  // at 60 frames a second the detector compares frames two apart
  const roi60 = pipe.calib.roi;
  for (let i = 0; i < 8; i++) pipe.process(2 + i / 60, new Uint8ClampedArray(roi60.outW * roi60.outH * 4), roi60.outW, roi60.outH, { trusted: true });
  check('stroke mode at 60 fps compares frames 1/30 s apart', pipe.detector.stride === 2 && pipe.tracker.o.keep === 0.9, `stride ${pipe.detector.stride}`);
  Object.assign(pipe, { losses: [{ t: 1 }], highs: [{ t: 1 }], holds: [{ until: 9 }], recent: [{}], live: new Set([{}]) }); // stand-ins
  const m = pipe.setMode('serve');
  check('setMode clears the calibration and every ball', m === MODES.serve && pipe.mode === MODES.serve && pipe.calib === null && pipe.tracker.tracks.length === 0
    && pipe.pendingLost === null && pipe.lostHigh === null && pipe.lastEventT === -Infinity
    && pipe.losses.length === 0 && pipe.highs.length === 0 && pipe.holds.length === 0 && pipe.recent.length === 0 && pipe.live.size === 0);
  check('setMode applies the detector and tracker values', pipe.detector.maxCands === 12 && pipe.tracker.o.refractory === 1.2);
  check('... and puts back what stroke mode changed', pipe.detector.stride === 1 && pipe.detector.shakeRadius === 2 && pipe.tracker.o.keep === 0.6);
  check('nothing is processed without a calibration', pipe.process(2, null, 10, 10, { trusted: true }).events.length === 0);
  pipe.setMode('stroke');
  check('back to stroke', pipe.mode.key === 'stroke' && pipe.detector.maxCands === 20 && pipe.tracker.o.refractory === 0.7);
  check('serve mode takes any four corners as box corners (no camera checks)', (() => { pipe.setMode('serve'); return !tryCalib(pipe, tapsFor(cam, 1)) && pipe.calib.side === 1; })());
}

// serve calls carry their mode too
{
  const cam = makeCamera({ pos: [6.5, 25.3, 2.5], target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  const pipe = new Pipeline();
  const roi = pipe.setCalibration(CORNERS.map((c) => cam.project([...boxToWorld(c.uv[0], c.uv[1]), 0]).slice(0, 2)), W, H).roi;
  let cur = [];
  pipe.detector.process = () => cur;
  const serves = makeServes(4, 24);
  const events = [];
  const rn = rng(2);
  let k = 0, slot = 0.5;
  for (const s of serves) {
    const tc = s.traj.contact.t, T = s.traj.T, end = slot + 4;
    for (let tg = k / 30; tg < end; tg = ++k / 30) {
      cur = [];
      const tl = tg - slot + (tc - 0.55);
      if (tl >= T[0] && tl <= T[T.length - 1]) {
        const q = cam.project(ballAt(s.traj, tl));
        if (q && q[0] > roi.x && q[0] < roi.x + roi.w && q[1] > roi.y && q[1] < roi.y + roi.h) cur = [{ x: (q[0] + rn.gauss() * 0.25 - roi.x) * roi.outW / roi.w, y: (q[1] + rn.gauss() * 0.25 - roi.y) * roi.outH / roi.h, area: 12, w: 4, h: 4, weight: 600 }];
      }
      events.push(...pipe.process(tg, null, roi.outW, roi.outH, { trusted: true }).events);
    }
    slot = end;
  }
  check('serve calls carry mode "serve" and today\'s call fields', events.length === 4 && events.every((e) => e.type === 'bounce' && e.mode === 'serve' && same(Object.keys(e.call).sort(), ['dir', 'gap', 'in', 'near', 'u', 'v'])), `${events.length} events`);
}

// --- the first-bounce proof with the spin fitted (refine.js arcBackSpin):
// balls landing near the camera's sideline fly almost straight at a low
// corner camera, and arcBack, allowing any spin, cannot prove they came over
// the net; with the spin fitted the arc is pinned down. Their second bounces
// are never proved.
{
  const cam = camera('FENCE16');
  const pipe = new Pipeline({ mode: 'stroke' });
  pipe.setCalibration(tapsFor(cam, 1), W, H);
  const C = pipe.calib.cam, rn = rng(5);
  let oldProved = 0, proved = 0, second = 0, bracket = 0;
  const cases = [[5.3, 6.5, 25, 17], [4.4, 5.7, 29, 13], [5.5, 6.3, 23, 11], [4.3, 7.2, 27, 23]];
  for (const [X, v, speed, spin] of cases) {
    const s = aimStroke({ start: [0.8, -0.6, 0.9], X, Y: NET_Y + v, speed, spin, e: 0.78, mu: 0.65 });
    const c = s.contact, B = [c.X, c.Y - NET_Y, c.zVertex];
    const pts = (t0, t1) => {
      const out = [];
      for (let t = t0; t < t1 - 1e-6; t += 1 / 30) { const q = cam.project(ballAt(s, t)); out.push({ t, x: q[0] + rn.gauss() * 0.3, y: q[1] + rn.gauss() * 0.3 }); }
      return out;
    };
    const p1 = pts(c.t - 0.6, c.t);
    const a = arcBack(C, B, c.t, p1), b = arcBackSpin(C, B, c.t, p1);
    if (a && B[1] - a.near < 0.5) oldProved++;
    if (b && B[1] - b.near < 0.5 && b.rms < 1) proved++;
    const b2 = s.bounces[1], B2 = [b2.X, b2.Y - NET_Y, BALL_R];
    const sp = arcBackSpin(C, B2, b2.t, pts(Math.max(c.t + 0.01, b2.t - 0.6), b2.t));
    if (sp && B2[1] - sp.near < 0.5) second++;
    if (sp && sp.near <= B2[1] - B[1] + 0.05 && sp.far >= B2[1] - B[1] - 0.05) bracket++;
  }
  check('arcBackSpin proves camera-side first bounces arcBack cannot', proved === cases.length && oldProved < cases.length, `spin fit ${proved}, arcBack ${oldProved} of ${cases.length}`);
  check('arcBackSpin never proves a second bounce, and brackets its arc', second === 0 && bracket === cases.length, `proved ${second}, bracketed ${bracket}`);
  check('stroke mode uses it; serve does not', MODES.stroke.flags.arcSpin === true && !MODES.serve.flags.arcSpin);
}

// --- a call rests on the spin fit (pipeline _arcOf proof). A window of
// samples that is not one flight (a track that took up another ball half
// way, a ball hitting the back fence, a bounce that went unseen) is taken
// as one by the plain arc, which can then put its start anywhere, up to
// 980 m before the net (from the net-side spot with 1 px of noise, 60 such
// later bounces "proved" in 480 balls). The spin fit cannot fit it, and
// then there is no proof. Here: the last 0.6 s before a first bounce, with
// its first half taken from another ball's flight. The first bounces of
// clean windows keep their proof.
{
  const cam = camera('FENCE30');
  const pipe = new Pipeline({ mode: 'stroke' });
  pipe.setCalibration(tapsFor(cam, 1), W, H);
  const rn = rng(17), list = makeStrokeMix(80, 913, { tMax: 4.5 });
  const from = MODES.stroke.unsure.arcFrom;
  const samples = (s, t0, t1, shift = 0) => {
    const out = [];
    for (let t = Math.ceil((t0 + shift) * 60) / 60; t < t1 + shift - 1e-6; t += 1 / 60) {
      const q = cam.project(ballAt(s.traj, t - shift));
      if (q && q[0] >= 0 && q[0] < W && q[1] >= 0 && q[1] < H) out.push({ t, x: q[0] + rn.gauss() * 0.5, y: q[1] + rn.gauss() * 0.5 });
    }
    return out;
  };
  let firsts = 0, firstProved = 0, glued = 0, plainPassed = 0, proofPassed = 0;
  for (let i = 0; i < list.length; i++) {
    const s = list[i], o = list[(i + 7) % list.length];
    const c = s.traj.contact, co = o.traj.contact;
    const B = { u: c.X, v: c.Y - NET_Y };
    const r1 = pipe._arcOf({ pts: samples(s, c.t - 0.7, c.t) }, true, B, null, c.zVertex, c.t);
    if (r1.arc) { firsts++; if (r1.proof && B.v - r1.proof.near < from) firstProved++; }
    // the other ball's flight from 0.6 to 0.3 s before its bounce, at the same moments
    const pts = [...samples(o, co.t - 0.6, co.t - 0.3, c.t - co.t), ...samples(s, c.t - 0.3, c.t)];
    const r2 = pipe._arcOf({ pts }, true, B, null, c.zVertex, c.t);
    if (!r2.arc) continue;
    glued++;
    if (B.v - r2.arc.near < from) plainPassed++;
    if (r2.proof && B.v - r2.proof.near < from) proofPassed++;
  }
  check('a window that is not one flight proves nothing; clean first bounces keep their proof', glued >= 40 && plainPassed > 0 && proofPassed === 0 && firstProved >= 0.97 * firsts,
    `glued windows ${glued}: the plain arc "proved" ${plainPassed}, the proof ${proofPassed}; first bounces proved ${firstProved}/${firsts}`);
}

// --- ball-size limits from the part of the watched volume in the picture
// (the volume's corners can lie beside the camera, outside the frame)
{
  for (const [spot, lo, hi] of [['FENCE30', 12, 21], ['NETSIDE30', 12, 30], ['SIDEBASE30', 12, 30]]) {
    const pipe = new Pipeline({ mode: 'stroke' });
    pipe.setCalibration(tapsFor(camera(spot), 1), W, H, { cameraEnd: endOf(spot) });
    check(`ball size limits, ${spot}`, pipe.calib.dMax >= lo && pipe.calib.dMax <= hi && pipe.calib.dMin > 2 && pipe.calib.dMin < 4, `dMin ${pipe.calib.dMin.toFixed(1)} dMax ${pipe.calib.dMax.toFixed(1)}`);
  }
}

// --- a new processing size keeps the detector's remembered frames: a moving
// ball is found on the very first frame at the new size, and nothing that
// stands still appears
{
  const frame = (w, h, cx, cy, r) => {
    const px = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, inBall = (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r;
      const line = x % 37 < 2; // white lines, which a resampled memory blurs
      px[i] = inBall ? 214 : line ? 236 : 48; px[i + 1] = inBall ? 228 : line ? 238 : 95; px[i + 2] = inBall ? 72 : line ? 240 : 140; px[i + 3] = 255;
    }
    return px;
  };
  const run = (rescale) => {
    const d = new Detector();
    d.configure({ maxArea: 400, maxSpan: 40 });
    const W0 = 200, H0 = 120, W1 = 160, H1 = 96, k = W1 / W0;
    for (let i = 0; i < 3; i++) d.process(frame(W0, H0, 40 + 12 * i, 60, 3), W0, H0);
    if (rescale) d.rescale(W1, H1);
    return d.process(frame(W1, H1, (40 + 36) * k, 60 * k, 3 * k), W1, H1);
  };
  const kept = run(true), lost = run(false);
  check('Detector.rescale: the ball is found at once at the new size', kept.length === 1 && Math.abs(kept[0].x - 76 * 0.8) < 1 && lost.length === 0, JSON.stringify({ kept, lost: lost.length }));
  const pipe = new Pipeline({ mode: 'stroke' });
  pipe.setCalibration(tapsFor(camera('FENCE30'), 1), W, H);
  const roi = pipe.calib.roi;
  for (let i = 0; i < 3; i++) pipe.process(i / 30, new Uint8ClampedArray(roi.outW * roi.outH * 4), roi.outW, roi.outH, { trusted: true });
  pipe.setMaxPixels(300000);
  check('setMaxPixels resamples the detector memory', pipe.detector.frames === 3 && pipe.detector.w === pipe.calib.roi.outW && pipe.detector.h === pipe.calib.roi.outH);

  // A new stride keeps the frames remembered: a ball moving 4 px a frame is
  // found on every frame across changes 1 -> 2 -> 1 -> 2 (the memory grows
  // once, for stride 2, and keeps that size), and rescaling a memory larger
  // than the stride needs keeps it all.
  {
    const d = new Detector();
    d.configure({ maxArea: 400, maxSpan: 40 });
    const W0 = 200, H0 = 120;
    const found = [];
    for (let i = 0; i < 20; i++) {
      if (i === 6) d.configure({ stride: 2 });
      if (i === 10) d.configure({ stride: 1 });
      if (i === 14) d.configure({ stride: 2 });
      const c = d.process(frame(W0, H0, 20 + 4 * i, 60, 3), W0, H0);
      found.push(c.length === 1 && Math.abs(c[0].x - (20 + 4 * i)) < 1);
    }
    // (frames 0-1: no two earlier frames yet; frame 6, the first at stride
    // 2: the frame 4 back was not in the memory of 3)
    const missed = found.map((f, i) => (f ? -1 : i)).filter((i) => i >= 0);
    check('Detector: a new stride keeps the remembered frames', same(missed, [0, 1, 6]) && d.feat.length === 5, `missed ${missed.join(',')} memory ${d.feat.length}`);
    d.rescale(160, 96);
    const c = d.process(frame(160, 96, (20 + 4 * 20) * 0.8, 60 * 0.8, 2.4), 160, 96);
    check('Detector: rescaling keeps a memory larger than the stride needs', d.feat.length === 5 && c.length === 1, JSON.stringify(c));
  }
  // The stride follows the frame rate with a margin: a 45 fps camera keeps
  // the stride it has (1/(30 x period) = 1.5 calls for neither), a steady
  // 60 fps one goes to 2, and back to 1 at 30 fps.
  {
    const strideAt = (fps, n, p = new Pipeline({ mode: 'stroke' })) => {
      if (!p.calib) p.setCalibration(tapsFor(camera('FENCE30'), 1), W, H);
      const r = p.calib.roi, px = new Uint8ClampedArray(r.outW * r.outH * 4);
      const t0 = p.lastT === undefined ? 0 : p.lastT + 1;
      const seen = new Set();
      for (let i = 0; i < n; i++) { p.process(t0 + i / fps, px, r.outW, r.outH, { trusted: true }); seen.add(p.detector.stride); }
      return { p, stride: p.detector.stride, seen: [...seen] };
    };
    const a45 = strideAt(45, 60), a60 = strideAt(60, 30);
    const back = strideAt(30, 40, a60.p);
    check('stride: 45 fps keeps 1, 60 fps goes to 2, 30 fps back to 1', same(a45.seen, [1]) && a60.stride === 2 && back.stride === 1, JSON.stringify([a45.seen, a60.stride, back.stride]));
  }
}

// --- several balls in play: the next ball is in flight when one is reported
// (serve rules would take it for the reported ball and stay silent when its
// bounce cannot be judged)
{
  const set = makeStrokes(10, 21);
  const hidden = (i) => i % 2 === 1;
  const lands = set.map((s, i) => 0.5 + i * 1.0 + s.traj.contact.t);
  const tallyHidden = (settings) => {
    const res = runStrokes({ strokes: set, gap: 1.0, settings, hide: (i, tl, s) => hidden(i) && Math.abs(tl - s.traj.contact.t) < 0.05 });
    const o = { unsure: 0, wrong: 0, called: 0 };
    set.forEach((s, i) => {
      const mine = res.events.filter((e) => Math.abs(e.t - lands[i]) < 0.2);
      if (hidden(i)) { if (mine.some((e) => e.type === 'unsure')) o.unsure++; if (mine.some((e) => e.type === 'bounce')) o.wrong++; } else if (res.calls[i]) o.called++;
    });
    return o;
  };
  const o = tallyHidden({});
  const one = tallyHidden({ mode: { ...MODES.stroke, flags: { ...MODES.stroke.flags, perBall: false } } });
  check('a ball every second: each hidden bounce is announced, each visible one called', o.unsure === 5 && o.wrong === 0 && o.called === 5, `"not judged" ${o.unsure}/5, called anyway ${o.wrong}, visible called ${o.called}/5`);
  check('... which the one-ball rules of serve practice miss', one.unsure + one.called < 10 && one.wrong === 0, JSON.stringify(one));
}

// --- a ball dropping just behind the net (a mishit) whose first bounce goes
// unseen (it came down from above the picture, or frames were lost), and a
// high hop after it: the hop's landing is not a first bounce and must never
// be called; the ball is announced as not judged. Serve's proof line (0.5 m
// past the net) called a third of these hops; unsure.arcFrom (2 m before
// the net) calls none. (A first bounce that was seen is not affected: a
// groundstroke's arc meets the ground about 14 m before the net.)
{
  const r = rng(31), balls = [];
  for (let g = 0; balls.length < 24 && g < 2000; g++) {
    const s = aimStroke({
      start: [r.range(-2, 3), r.range(-1, 0), r.range(0.8, 1.1)], X: r.range(-3.5, 3.8), Y: NET_Y + r.range(0.45, 1.0),
      elevation: r.range(60, 72), spin: r.range(-6, 6), e: r.range(0.78, 0.86), mu: 0.65, tauC: 0.0045, tMax: 5,
    });
    if (s && s.bounces[1] && s.bounces[1].Y - NET_Y >= 3 && s.bounces[1].Y - NET_Y <= 11.5) balls.push({ traj: s });
  }
  const unseen = (i, tl, s) => tl < s.traj.contact.t + 0.1;
  const old = { ...MODES.stroke, unsure: { ...MODES.stroke.unsure, arcFrom: MODES.stroke.unsure.pastNet } };
  for (const [spot, fps] of [['FENCE25', 60], ['FENCE16', 30]]) {
    const count = (mode) => {
      const ev = runStrokes({ spot, fps, strokes: balls, gap: 4, settings: { mode }, hide: unseen }).events;
      return { calls: ev.filter((e) => e.type === 'bounce').length, unsure: ev.filter((e) => e.type === 'unsure').length };
    };
    const now = count(MODES.stroke), before = count(old);
    check(`hop after an unseen bounce just behind the net never called, ${spot} ${fps} fps`, balls.length === 24 && now.calls === 0 && now.unsure === balls.length && before.calls > 0,
      `calls ${now.calls}, "not judged" ${now.unsure} of ${balls.length}; with the line 0.5 m past the net: calls ${before.calls}`);
  }
}

// ===== The doubles lines (getMode('stroke', { lines: 'doubles' })) =====
// Only the side boundary moves, out to the doubles sidelines (the alleys
// are in); the corners, the words, the timers and the rules are those of
// singles. What the camera must see, and the lane where balls of this court
// may land, widen with it; a ball landing beyond the doubles sidelines that
// was struck beside the court is the next court's (pipeline.js _struckBeside).
const DBL = getMode('stroke', { lines: 'doubles' });
const throwsTypeD = (f) => { try { f(); return false; } catch (e) { return e instanceof TypeError; } };
{
  const S = MODES.stroke;
  check('doubles: the lines choice', same(STROKE_LINES, ['singles', 'doubles']) && DBL.key === 'stroke' && DBL.lines === 'doubles' && S.lines === 'singles');
  check('doubles: singles is the default', getMode('stroke') === S && getMode('stroke', { lines: 'singles' }) === S && getMode('stroke', { lines: null }) === S && getMode('stroke', {}) === S && getMode('stroke', null) === S && getMode('stroke', { lines: 'doubles' }) === DBL);
  check('doubles: serve ignores the lines', getMode('serve', { lines: 'doubles' }) === MODES.serve && getMode('serve', { lines: 'triple' }) === MODES.serve && getMode('rally', { lines: 'doubles' }) === MODES.serve && !('lines' in MODES.serve));
  check('doubles: other lines are a programming error', throwsTypeD(() => getMode('stroke', { lines: 'triple' })) && throwsTypeD(() => getMode('stroke', { lines: 'Doubles' })) && throwsTypeD(() => getMode('stroke', { lines: 'toString' }))
    && throwsTypeD(() => new Pipeline({ mode: 'stroke', lines: 2 })) && throwsTypeD(() => new Pipeline().setMode('stroke', { lines: 'mixed' })));
  check('doubles: the options are an object ({ lines }), not the lines alone', throwsTypeD(() => getMode('stroke', 'doubles')) && throwsTypeD(() => new Pipeline().setMode('stroke', 'doubles'))
    && throwsTypeD(() => getMode('serve', 'doubles')) && getMode('stroke', undefined) === S && new Pipeline().setMode('stroke', undefined) === S);
  check('doubles: zone (doubles sidelines; baseline as singles)', same(DBL.zone, { uMin: -5.485, uMax: 5.485, vMin: 0, vMax: 11.885 }) && DBL.zone === STROKE_DOUBLES_ZONE && DOUBLES_HALF === 5.485);
  check('doubles: view zone, the alleys and a metre beyond them', same(DBL.viewZone, { uMin: -6.5, uMax: 6.5, vMin: 5.0, vMax: 14.885 }) && DBL.viewZone === STROKE_DOUBLES_VIEW_ZONE && DBL.viewZone.vMin === S.viewZone.vMin && DBL.viewZone.vMax === S.viewZone.vMax);
  const marks = (m) => [...new Set(m.map((s) => `${+((s[0][0] + s[1][0]) / 2).toFixed(3)}@${+(s[0][1] - BASELINE).toFixed(3)}`))].sort();
  check('doubles: depth marks 1, 2 and 3 m past the baseline at the doubles sidelines and the centre', DBL.depthMarks === STROKE_DOUBLES_DEPTH_MARKS && S.depthMarks === STROKE_DEPTH_MARKS
    && same(marks(DBL.depthMarks), ['-5.485@1', '-5.485@2', '-5.485@3', '0@1', '0@2', '0@3', '5.485@1', '5.485@2', '5.485@3']) && DBL.depthMarks.every((s) => near(s[1][0] - s[0][0], 0.5, 1e-9) && s[0][1] === s[1][1]), JSON.stringify(marks(DBL.depthMarks)));
  check('doubles: lane and watched volume 2 m beyond the doubles sidelines', same(DBL.plausible, { uMin: -7.5, uMax: 7.5, vMin: -0.3, vMax: 16.0 }) && same(DBL.roi, { uMin: -7.5, uMax: 7.5, vMin: -2.5, vMax: 15.9, height: 4.0 })
    && same(DBL.flags, { ...S.flags, fromBeside: true }) && same(S.flags, { perBall: true, arcSpin: true, sizeInFrame: true, sizePast: true }));
  check('doubles: the coverage check also asks for 0.75 m beyond each doubles sideline', same(DBL.cover, { ...S.cover, minWide: 0.75 }) && !('minWide' in S.cover)
    && same(S.cover, { wideV: [6.4, 11.885], minFrac: 0.98, minBehind: 2.5 }), JSON.stringify(DBL.cover));
  const sameAsSingles = ['name', 'corners', 'edgeNames', 'guideLines', 'nearBand', 'phrase', 'label', 'resolveCorners', 'unsure', 'tracker', 'detector', 'bounce', 'checkCamera'];
  check('doubles: everything else as singles', sameAsSingles.every((k) => DBL[k] === S[k]) && same(Object.keys(DBL).sort(), Object.keys(S).sort()) && DBL.judge !== S.judge);
  check('doubles: frozen', Object.isFrozen(DBL) && Object.isFrozen(DBL.zone) && Object.isFrozen(DBL.viewZone) && Object.isFrozen(DBL.plausible) && Object.isFrozen(DBL.roi) && Object.isFrozen(DBL.flags) && Object.isFrozen(DBL.cover) && Object.isFrozen(DBL.depthMarks[0][0]));
  // profile objects and variants
  const dv = getMode({ ...DBL, nearBand: 0.15 });
  const nmk = [{ u: 5.4, v: 9, a: CONTACT_RADIUS }];
  check('doubles: a variant of the doubles profile judges on its lines with its own band', dv !== DBL && dv.lines === 'doubles' && dv.zone.uMax === 5.485 && dv.judge(nmk, { u: 5.4, v: 9 }).near && !DBL.judge(nmk, { u: 5.4, v: 9 }).near && Object.isFrozen(dv.flags));
  check('doubles: a profile object and the lines given with it must agree', getMode(DBL) === DBL && getMode(DBL, { lines: 'doubles' }) === DBL && getMode(S, { lines: 'singles' }) === S
    && throwsTypeD(() => getMode(DBL, { lines: 'singles' })) && throwsTypeD(() => getMode(S, { lines: 'doubles' })) && throwsTypeD(() => getMode(dv, { lines: 'singles' })) && getMode(MODES.serve, { lines: 'doubles' }) === MODES.serve);
  check('doubles: a stroke variant must say its lines, a serve one must not', throwsTypeD(() => getMode({ ...S, lines: undefined })) && throwsTypeD(() => getMode({ ...S, lines: 'triple' })) && throwsTypeD(() => getMode({ ...MODES.serve, lines: 'doubles' }))
    && throwsTypeD(() => getMode({ ...DBL, flags: S.flags })) && throwsTypeD(() => getMode({ ...DBL, cover: S.cover })) && throwsTypeD(() => getMode({ ...S, cover: DBL.cover })));
  // the pipeline
  const p = new Pipeline({ mode: 'stroke', lines: 'doubles' });
  check('doubles: pipeline option', p.mode === DBL && p.mode.lines === 'doubles' && p.s.lines === undefined && p.s.mode === undefined && p.detector.maxCands === 20 && p.tracker.o.refractory === 0.7 && p.tracker.o.keep === 0.9);
  check('doubles: a serve pipeline given lines is serve', new Pipeline({ mode: 'serve', lines: 'doubles' }).mode === MODES.serve && new Pipeline({ lines: 'doubles' }).mode === MODES.serve);
  check('doubles: a pipeline runs a doubles variant', new Pipeline({ mode: dv }).mode.nearBand === 0.15 && new Pipeline({ mode: dv, lines: 'doubles' }).mode.lines === 'doubles' && throwsTypeD(() => new Pipeline({ mode: dv, lines: 'singles' })));
  p.setCalibration(tapsFor(camera('FENCE30'), 1), W, H);
  p.tracker.update(1, [{ x: 100, y: 100, area: 4 }]);
  Object.assign(p, { pendingLost: { t: 1, due: 2 }, lostHigh: { t: 1 }, lastEventT: 1, losses: [{ t: 1 }], highs: [{ t: 1 }], holds: [{ until: 9 }], recent: [{}], live: new Set([{}]) });
  const cleared = (q) => q.calib === null && q.tracker.tracks.length === 0 && q.pendingLost === null && q.lostHigh === null && q.lastEventT === -Infinity && q.losses.length === 0 && q.highs.length === 0 && q.holds.length === 0 && q.recent.length === 0 && q.live.size === 0;
  const m1 = p.setMode('stroke');
  check('doubles: setMode to the singles lines clears the calibration and every ball', m1 === S && p.mode === S && p.mode.lines === 'singles' && cleared(p));
  p.setCalibration(tapsFor(camera('FENCE30'), 1), W, H);
  const m2 = p.setMode('stroke', { lines: 'doubles' });
  check('doubles: ... and back to the doubles lines', m2 === DBL && p.mode === DBL && cleared(p));
  check('doubles: calibration as for singles (same corners, camera checks and court)', (() => {
    const cam = camera('FENCE30');
    const a = new Pipeline({ mode: 'stroke' }), b = new Pipeline({ mode: 'stroke', lines: 'doubles' });
    a.setCalibration(tapsFor(cam, 1), W, H); b.setCalibration(tapsFor(cam, 1), W, H);
    return same(a.calib.H, b.calib.H) && same(a.calib.cam.C, b.calib.cam.C) && a.calib.side === b.calib.side && a.calib.wSign === b.calib.wSign
      && !!tryCalib(new Pipeline({ mode: 'stroke', lines: 'doubles' }), rotate(tapsFor(cam, 1), 1));
  })());
}

// --- doubles judgement and words
{
  const S = MODES.stroke;
  const disc = (u, v, a = CONTACT_RADIUS) => [{ u, v, a }];
  const jd = (u, v) => DBL.judge(disc(u, v), { u, v }), js = (u, v) => S.judge(disc(u, v), { u, v });
  const a = jd(5.0, 9), as = js(5.0, 9);
  check('doubles: a ball in the alley is in, with its depth', a.in && a.dir === null && near(a.gap, -(5.485 - 5.0) - CONTACT_RADIUS, 1e-9) && near(a.depth, BASELINE - 9 - CONTACT_RADIUS, 1e-9) && !a.short && !a.near && a.side === 'right', JSON.stringify(a));
  check('doubles: ... out wide on the singles lines', !as.in && as.dir === 'wide' && near(as.gap, 5.0 - 4.115 - CONTACT_RADIUS, 1e-9) && as.side === 'right' && as.depth === null, JSON.stringify(as));
  check('doubles: alley ball words', DBL.phrase(a) === '인. 2미터 90 안쪽' && same(DBL.label(a), { main: 'IN', sub: '베이스라인 2.9m 안쪽' }) && S.phrase(as) === '아웃. 옆으로 85센티' && same(S.label(as), { main: 'OUT', sub: '옆으로 85cm' }),
    `${DBL.phrase(a)} / ${S.phrase(as)}`);
  check('doubles: the left alley', jd(-5.0, 9).in && jd(-5.0, 9).side === 'left' && !js(-5.0, 9).in && js(-5.0, 9).side === 'left');
  check('doubles: call fields as for singles', same(Object.keys(a).sort(), Object.keys(as).sort()) && same(Object.keys(a).sort(), ['depth', 'dir', 'gap', 'in', 'near', 'short', 'side', 'u', 'v']));
  const touch = jd(5.485 + 0.02, 9), out5 = jd(5.485 + 0.05 + CONTACT_RADIUS, 9), wide = jd(-5.485 - 1.32 - CONTACT_RADIUS, 8);
  check('doubles: touching the doubles sideline is in, close', touch.in && touch.near && DBL.phrase(touch) === '인. 라인 근처', JSON.stringify(touch));
  check('doubles: 5 cm beyond it is out wide, close', !out5.in && out5.dir === 'wide' && out5.near && near(out5.gap, 0.05, 1e-9) && DBL.phrase(out5) === '아웃. 옆으로 5센티');
  check('doubles: 1.3 m beyond it', !wide.in && wide.dir === 'wide' && wide.side === 'left' && near(wide.gap, 1.32, 1e-9) && DBL.phrase(wide) === '아웃. 옆으로 1미터 30' && same(DBL.label(wide), { main: 'OUT', sub: '옆으로 1.3m' }), DBL.phrase(wide));
  check('doubles: close inside the singles sideline is not close on the doubles lines', js(4.05, 8).near && !jd(4.05, 8).near && jd(5.43, 8).near && !js(5.43, 8).in);
  check('doubles: out both ways, the larger miss names it', jd(5.485 + 0.30, BASELINE + 0.31).dir === 'long' && jd(5.485 + 0.31, BASELINE + 0.30).dir === 'wide' && jd(-5.485 - 0.31, BASELINE + 0.30).dir === 'wide');
  const sh = jd(5.0, 5.0), lng = jd(-5.2, BASELINE + 0.37 + CONTACT_RADIUS);
  check('doubles: short in the alley; long behind it', sh.in && sh.short && DBL.phrase(sh) === '인. 짧아요' && !lng.in && lng.dir === 'long' && lng.side === 'left' && near(lng.gap, 0.37, 1e-9) && DBL.phrase(lng) === '아웃. 길게 35센티', DBL.phrase(lng));
  check('doubles: judgeStroke and judgeStrokePoint with the doubles zone', same(judgeStroke(disc(5, 9), { u: 5, v: 9 }, 0.10, STROKE_DOUBLES_ZONE), a) && judgeStrokePoint(5, 9, STROKE_DOUBLES_ZONE).in && !judgeStrokePoint(5, 9).in);
  const { judge } = DBL;
  check('doubles: the judge called on its own keeps the doubles zone', judge(disc(5, 9), { u: 5, v: 9 }).in && !S.judge.call(undefined, disc(5, 9), { u: 5, v: 9 }).in);
  // contact marks anywhere: the gap is the mark's signed distance from the
  // doubles court; inside the singles court in/depth/short/side are singles'
  const r = rng(41);
  let bad = '';
  for (let k = 0; k < 400 && !bad; k++) {
    const mk = contactMark(r.range(-8, 8), r.range(-0.4, 15), [r.range(-4, 4), r.range(12, 30), -r.range(3, 9)], [r.range(-3, 3), r.range(8, 20), r.range(2, 6)]);
    const ref = mk[mk.length >> 1];
    const d = DBL.judge(mk, ref), s = S.judge(mk, ref);
    const g = Math.min(...mk.map((x) => rectSignedDistance(x.u, x.v, STROKE_DOUBLES_ZONE) - x.a));
    if (!near(d.gap, g, 1e-12) || d.in !== (g <= 0)) bad = `gap ${JSON.stringify(d)}`;
    else if (mk.every((x) => Math.abs(x.u) < 4.115 - 0.3) && (d.in !== s.in || d.depth !== s.depth || d.short !== s.short || d.side !== s.side || d.dir !== s.dir)) bad = `inside singles ${JSON.stringify([d, s])}`;
    else if (s.in && !d.in) bad = `in on singles, out on doubles ${JSON.stringify([d, s])}`;
  }
  check('doubles: judgement of any mark', !bad, bad);
}

// --- doubles coverage: alleys and a metre beyond the doubles sidelines
{
  const S = MODES.stroke;
  const got = {};
  for (const [spot, mirror] of [['FENCE30', 1], ['FENCE30', -1], ['FENCE25', 1], ['FENCE16', 1], ['SIDEBASE30', 1], ['NETSIDE30', 1], ['A25', 1], ['BACKC30', 1]]) {
    const cam = camera(spot, mirror);
    const pd = new Pipeline({ mode: 'stroke', lines: 'doubles' }), ps = new Pipeline({ mode: 'stroke' });
    pd.setCalibration(tapsFor(cam, mirror), W, H, { cameraEnd: endOf(spot) });
    ps.setCalibration(tapsFor(cam, mirror), W, H, { cameraEnd: endOf(spot) });
    const cov = pd.calib.coverage, e = expected(cam, DBL);
    const label = `${spot}${mirror < 0 ? ' mirrored' : ''}`;
    got[label] = { d: cov, s: ps.calib.coverage };
    check(`doubles coverage matches the camera, ${label}`, same(Object.keys(cov).sort(), ['behind', 'frac', 'ok', 'wideL', 'wideR']) && near(cov.frac, e.frac, 0.002) && near(cov.behind, e.behind, 0.01) && near(cov.wideL, e.wideL, 0.01) && near(cov.wideR, e.wideR, 0.01),
      `${JSON.stringify(cov)} vs ${JSON.stringify(e)}`);
    check(`doubles coverage ok rule, ${label}`, cov.ok === (cov.frac >= 0.98 && cov.behind >= 2.5 && cov.wideL >= 0.75 && cov.wideR >= 0.75));
  }
  const r2 = (x) => +x.toFixed(3);
  console.log(`doubles coverage: ${Object.entries(got).map(([k, { d }]) => `${k} frac ${r2(d.frac)} behind ${r2(d.behind)} wideL ${r2(d.wideL)} wideR ${r2(d.wideR)}${d.ok ? ' ok' : ' NOT ok'}`).join(' | ')}`);
  // From the recommended back-fence corner, aimed as for singles: 98-99 % of
  // the view zone is in the frame, but the near doubles sideline is seen only
  // 0.25-0.4 m beyond (the frame's edge that limits the singles sideline at
  // 1.6-1.8 m), too little for the wide outs on that side: the check fails
  // there (the far one is seen 2 m beyond, and 3.2-4 m behind the baseline
  // across the alleys too).
  for (const spot of ['FENCE30', 'FENCE25', 'FENCE16']) {
    const { d, s } = got[spot];
    check(`doubles coverage from the recommended corner, aimed as for singles, fails on the near side only, ${spot}`, !d.ok && d.frac >= 0.98 && d.frac < 0.99 && d.behind >= 3.0 && d.wideL === 2 && d.wideR > 0.2 && d.wideR < 0.45 && near(d.wideR, s.wideR - 1.37, 0.005) && s.ok,
      `${JSON.stringify(d)} (singles wideR ${s.wideR.toFixed(3)})`);
  }
  // Around the side margin: the same corner aimed between the singles and
  // the doubles aim (the far half's point 0.7 m behind the service line,
  // 3.0 and 2.5 m from the centre line): 0.60-0.67 m fails, 0.86-0.93 m passes.
  for (const [h, ut, ok] of [[3.0, -3.0, false], [2.5, -3.0, false], [3.0, -2.5, true], [2.5, -2.5, true]]) {
    const cam = makeCamera({ pos: [9.0, 29.8, h], target: [ut, 19, -1], W, H, hfov: 66 });
    const pd = new Pipeline({ mode: 'stroke', lines: 'doubles' });
    const err = tryCalib(pd, tapsFor(cam, 1));
    const d = pd.calib && pd.calib.coverage;
    check(`doubles coverage near the side margin: ${h} m high, aimed ${-ut} m from the centre line`, !err && d.ok === ok && d.frac >= 0.98 && d.behind >= 2.5 && d.wideL === 2 && (ok ? d.wideR >= 0.85 && d.wideR < 0.95 : d.wideR > 0.55 && d.wideR < 0.7),
      `${why(err)} ${JSON.stringify(d)}`);
  }
  const f = got.FENCE30.d, fm = got['FENCE30 mirrored'].d;
  check('doubles coverage: mirrored camera, left and right swapped', near(fm.frac, f.frac, 1e-9) && near(fm.behind, f.behind, 1e-6) && near(fm.wideL, f.wideR, 1e-3) && near(fm.wideR, f.wideL, 1e-3));
  // From beside the court the near alley behind the baseline is out of the
  // picture: these spots do not pass for doubles (they do for singles).
  for (const spot of ['SIDEBASE30', 'NETSIDE30']) {
    const { d, s } = got[spot];
    check(`doubles coverage: ${spot} misses the near alley behind the baseline`, !d.ok && d.behind < 2.5 && s.ok, `${JSON.stringify(d)}`);
  }
  check('doubles coverage: spot A and behind the centre fail as for singles', !got.A25.d.ok && !got.BACKC30.d.ok && !got.A25.s.ok && !got.BACKC30.s.ok);
  // The same corner turned about 4 degrees towards the near side (aimed at
  // the far half's point 2 m from the centre line, 0.7 m behind the service
  // line, instead of 3.5 m): the near doubles sideline is seen a metre and
  // more beyond, the view zone all but whole, and the singles check passes too.
  for (const [h, label] of [[3.0, '3.0 m'], [2.5, '2.5 m'], [1.6, '1.6 m']]) {
    const cam = makeCamera({ pos: [9.0, 29.8, h], target: [-2.0, 19, -1], W, H, hfov: 66 });
    const pd = new Pipeline({ mode: 'stroke', lines: 'doubles' }), ps = new Pipeline({ mode: 'stroke' });
    const ed = tryCalib(pd, tapsFor(cam, 1)), es = tryCalib(ps, tapsFor(cam, 1));
    const d = pd.calib && pd.calib.coverage, s = ps.calib && ps.calib.coverage;
    check(`doubles coverage, the corner turned towards the near side, ${label}`, !ed && !es && d.ok && d.frac >= 0.995 && d.wideR >= 1.0 && d.wideL === 2 && d.behind >= 3.0 && s.ok && s.frac >= 0.999,
      `${why(ed)} ${JSON.stringify(d)} singles ${JSON.stringify(s)}`);
  }
}

// --- ideal strokes through the pipeline on the doubles lines: alley balls,
// wide outs up to 1.9 m beyond the doubles sidelines (beyond the singles
// lane), long balls behind the alleys; every one called once and right. The
// same balls on the singles lines: an alley ball is out wide.
function makeDoublesStrokes(n, seed, cam) {
  const r = rng(seed), out = [];
  const seen = (P) => { const q = cam.project(P); return !!q && q[0] > 30 && q[0] < W - 30 && q[1] > 30 && q[1] < H - 30; };
  const KINDS = ['alley', 'beyond', 'court', 'long'];
  for (let guard = 0; out.length < n && guard < 400 * n; guard++) {
    const kind = KINDS[out.length % 4], side = r() < 0.5 ? -1 : 1;
    let u, v;
    if (kind === 'alley') { u = side * r.range(4.3, 5.3); v = r.range(6.6, 11.5); }
    else if (kind === 'beyond') { u = side * r.range(5.75, 7.35); v = r.range(6.6, 11.5); }
    else if (kind === 'court') { u = r.range(-4, 4); v = r.range(6.6, 11.5); }
    else { u = r.range(-5.3, 5.3); v = r.range(12.1, 14.2); }
    const traj = aimStroke({ start: [r.range(-3, 3), r.range(-1, 0), r.range(0.8, 1.05)], X: u, Y: NET_Y + v, speed: r.range(22, 32), spin: r.range(0, 20), e: 0.78, mu: 0.65, tauC: 0.0045, tMax: 3.5 });
    if (!traj || !traj.contact) continue;
    const c = traj.contact;
    if (![-0.15, 0, 0.15].every((dt) => seen(ballAt(traj, c.t + dt)))) continue;
    const d = strokeTruth(c, 'doubles');
    out.push({ traj, kind, u: d.u, v: d.v, gap: d.gap, depth: d.depth, singles: strokeTruth(c) });
  }
  return out;
}
{
  for (const [spot, mirror, fps] of [['FENCE30', 1, 30], ['FENCE30', -1, 60], ['FENCE25', 1, 60]]) {
    const cam = camera(spot, mirror);
    const set = makeDoublesStrokes(24, 61 + fps, cam);
    const label = `${spot}${mirror < 0 ? ' mirrored' : ''} ${fps} fps`;
    const res = runStrokes({ spot, mirror, fps, strokes: set, settings: { lines: 'doubles' } });
    const o = summarize(set, res);
    const of = (k) => set.map((s, i) => [s, res.calls[i]]).filter(([s]) => s.kind === k);
    const alleyIn = of('alley').every(([s, e]) => e && e.call.in === (s.gap <= 0) && (Math.abs(s.gap) < 0.15 || e.call.in));
    const beyondOut = of('beyond').every(([s, e]) => e && !e.call.in && e.call.dir === 'wide');
    console.log(`doubles e2e ${label}: ${show(o)}`);
    check(`doubles: every stroke called once, at its first bounce, ${label}`, set.length === 24 && o.called === o.n && o.unsure === 0 && o.extra === 0 && o.modeOk && res.events.every((e) => e.lines === 'doubles'), show(o));
    check(`doubles: calls right, alley balls in, beyond the doubles lines out wide, ${label}`, o.wrongClear === 0 && o.sideWrong === 0 && alleyIn && beyondOut, show(o));
    check(`doubles: landing spot and depth, ${label}`, o.median < 0.03 && o.max < 0.10 && o.depthMax < 0.10, show(o));
    check(`doubles: the alley balls are worded as in, ${label}`, of('alley').filter(([s]) => s.gap < -0.15).every(([, e]) => /^인\. /.test(DBL.phrase(e.call))));
    // the same balls judged on the singles lines
    const rs = runStrokes({ spot, mirror, fps, strokes: set });
    const setS = set.map((s) => ({ ...s, gap: s.singles.gap, depth: s.singles.depth }));
    const os = summarize(setS, rs);
    const alleyOut = of('alley').map(([s]) => [s, rs.calls[set.indexOf(s)]]).every(([s, e]) => e && (s.singles.gap < 0.15 || (!e.call.in && e.call.dir === 'wide')));
    // (beyond the singles lane, 6.5 m from the centre, nothing is called)
    const beyondLane = set.map((s, i) => [s, rs.calls[i]]).filter(([s]) => Math.abs(s.u) > 6.5 + 0.1).every(([, e]) => !e);
    check(`doubles: the same balls on the singles lines, alley balls out wide, ${label}`, os.wrongClear === 0 && os.extra === 0 && alleyOut && beyondLane && rs.events.every((e) => e.lines === 'singles'), show(os));
  }
}

// --- a ball of the court next door (3 m from our doubles line to its own,
// played as doubles) that lands between the courts, beyond our doubles
// sideline: never called, nor announced; a ball of ours landing on the very
// same spot is called (out wide). Without the struck-beside rule the doubles
// lane took the next court's ball for ours.
{
  const r = rng(71), ours = [], theirs = [];
  const cam = camera('FENCE30');
  const seen = (P) => { const q = cam.project(P); return !!q && q[0] > 30 && q[0] < W - 30 && q[1] > 30 && q[1] < H - 30; };
  for (let g = 0; theirs.length < 10 && g < 4000; g++) {
    const X = -r.range(6.0, 7.4), v = r.range(6.6, 11.0);
    const mine = aimStroke({ start: [r.range(-3, 3), r.range(-1, 0), 0.95], X, Y: NET_Y + v, speed: r.range(22, 30), spin: r.range(0, 15), tMax: 3.5 });
    const next = aimStroke({ start: [-13.97 + r.range(-3, 3), r.range(-1, 0), 0.95], X, Y: NET_Y + v, speed: r.range(22, 30), spin: r.range(0, 15), tMax: 3.5 });
    if (!mine || !next || !mine.contact || !next.contact) continue;
    if (![mine, next].every((s) => [-0.15, 0, 0.15].every((dt) => seen(ballAt(s, s.contact.t + dt))))) continue;
    ours.push({ traj: mine, u: X, v, gap: strokeTruth(mine.contact, 'doubles').gap, depth: null });
    theirs.push({ traj: next, u: X, v, gap: strokeTruth(next.contact, 'doubles').gap, depth: null });
  }
  const mixd = ours.flatMap((s, i) => [s, theirs[i]]);
  const run = (mode) => runStrokes({ strokes: mixd, gap: 4, settings: { mode } });
  const tally = (res) => {
    const o = { oursCalled: 0, oursRight: 0, theirsCalled: 0, unsure: res.events.filter((e) => e.type === 'unsure').length };
    mixd.forEach((s, i) => {
      const e = res.calls[i];
      if (i % 2 === 0) { if (e) { o.oursCalled++; if (!e.call.in && e.call.dir === 'wide') o.oursRight++; } } else if (e) o.theirsCalled++;
    });
    return o;
  };
  const now = tally(run(DBL)), without = tally(run({ ...DBL, flags: { ...DBL.flags, fromBeside: false } }));
  console.log(`doubles next-court balls between the courts: ours called ${now.oursCalled}/${ours.length} (out wide ${now.oursRight}), theirs called ${now.theirsCalled}/${theirs.length}, "not judged" ${now.unsure}; without the rule theirs called ${without.theirsCalled}`);
  check('doubles: a next-court ball landing between the courts is never called; ours on the same spot is', ours.length === 10 && now.oursCalled === 10 && now.oursRight === 10 && now.theirsCalled === 0 && now.unsure === 0 && without.theirsCalled > 0,
    JSON.stringify({ now, without }));
}

// --- the same where the two hitters come nearest: the next court's on its
// own doubles sideline (3 m from ours, 8.485 m from our centre line), ours
// 1 m outside our doubles sideline (6.485 m). The rule's line lies between,
// 2 m beyond our doubles sideline (the edge of our lane, 8.5 m, did not).
{
  const r = rng(72), ours = [], theirs = [];
  const cam = camera('FENCE30');
  const seen = (P) => { const q = cam.project(P); return !!q && q[0] > 30 && q[0] < W - 30 && q[1] > 30 && q[1] < H - 30; };
  for (let g = 0; theirs.length < 10 && g < 4000; g++) {
    const X = -r.range(6.0, 7.4), v = r.range(6.6, 11.0);
    const mine = aimStroke({ start: [-6.485 + r.range(-0.3, 0.3), r.range(-1, 0), 0.95], X, Y: NET_Y + v, speed: r.range(22, 30), spin: r.range(0, 15), tMax: 3.5 });
    const next = aimStroke({ start: [-8.485 + r.range(-0.3, 0.3), r.range(-1, 0), 0.95], X, Y: NET_Y + v, speed: r.range(22, 30), spin: r.range(0, 15), tMax: 3.5 });
    if (!mine || !next || !mine.contact || !next.contact) continue;
    if (![mine, next].every((s) => [-0.15, 0, 0.15].every((dt) => seen(ballAt(s, s.contact.t + dt))))) continue;
    ours.push({ traj: mine, u: X, v, gap: strokeTruth(mine.contact, 'doubles').gap, depth: null });
    theirs.push({ traj: next, u: X, v, gap: strokeTruth(next.contact, 'doubles').gap, depth: null });
  }
  const mixd = ours.flatMap((s, i) => [s, theirs[i]]);
  const res = runStrokes({ strokes: mixd, gap: 4, settings: { mode: DBL } });
  let oursCalled = 0, oursRight = 0, theirsCalled = 0;
  mixd.forEach((s, i) => {
    const e = res.calls[i];
    if (i % 2 === 0) { if (e) { oursCalled++; if (!e.call.in && e.call.dir === 'wide') oursRight++; } } else if (e) theirsCalled++;
  });
  const unsure = res.events.filter((e) => e.type === 'unsure').length;
  console.log(`doubles next-court hitter on its doubles line, ours 1 m outside ours: ours called ${oursCalled}/${ours.length} (out wide ${oursRight}), theirs called ${theirsCalled}/${theirs.length}, "not judged" ${unsure}`);
  check('doubles: struck on the next court\'s doubles line, never called; ours struck 1 m outside our doubles line, called', ours.length === 10 && oursCalled === 10 && oursRight === 10 && theirsCalled === 0 && unsure === 0,
    JSON.stringify({ oursCalled, oursRight, theirsCalled, unsure }));
}

// --- wide balls of ours struck across the court from 3-6 m inside the
// baseline, from our singles sideline or alley on the camera's side, landing
// beyond the far doubles sideline: called (out wide). Their ground track
// meets the hitter's baseline beyond the camera's doubles sideline, for most
// of them more than 2 m beyond it, which says nothing about the side they
// landed on (pipeline.js _struckBeside counts only that side).
{
  const r = rng(73), ours = [];
  const cam = camera('FENCE30');
  const seen = (P) => { const q = cam.project(P); return !!q && q[0] > 30 && q[0] < W - 30 && q[1] > 30 && q[1] < H - 30; };
  let far = 0; // (their ground track more than 2 m beyond the camera's doubles sideline at the baseline)
  for (let g = 0; ours.length < 10 && g < 4000; g++) {
    const X = -r.range(5.7, 7.0), v = r.range(5, 9.5), start = [r.range(4.1, 5.4), r.range(3, 6), 0.95];
    const mine = aimStroke({ start, X, Y: NET_Y + v, speed: r.range(20, 28), spin: r.range(0, 15), tMax: 3.5 });
    if (!mine || !mine.contact) continue;
    if (![-0.15, 0, 0.15].every((dt) => seen(ballAt(mine, mine.contact.t + dt)))) continue;
    ours.push({ traj: mine, u: X, v, gap: strokeTruth(mine.contact, 'doubles').gap, depth: null });
    if (X - (X - start[0]) / (NET_Y + v - start[1]) * (NET_Y + v) > 5.485 + 2) far++;
  }
  const res = runStrokes({ strokes: ours, gap: 4, settings: { mode: DBL } });
  const called = res.calls.filter(Boolean).length, right = res.calls.filter((e) => e && !e.call.in && e.call.dir === 'wide').length;
  const unsure = res.events.filter((e) => e.type === 'unsure').length;
  console.log(`doubles cross-court wide balls of ours struck 3-6 m inside the baseline: called ${called}/${ours.length} (out wide ${right}), "not judged" ${unsure}; ground track more than 2 m beyond the other doubles line at the baseline ${far}`);
  check('doubles: wide cross-court balls of ours struck from inside the baseline are called', ours.length === 10 && called === 10 && right === 10 && unsure === 0 && far >= 5,
    JSON.stringify({ called, right, unsure, far }));
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

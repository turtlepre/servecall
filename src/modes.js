// Practice modes. Everything that differs between serve practice (the far
// service box) and groundstroke practice (the far half court) lives in one
// frozen profile per mode, which the pipeline and the screens read.
//
// Fields the screens may use:
//   key, name, corners (tap order: { key, label, uv }), edgeNames (edgeNames[i]
//   names the edge from corner i to corner i + 1), guideLines and depthMarks
//   (dashed overlay segments in mode coordinates), zone (judged rectangle),
//   viewZone (what the camera should see), nearBand, judge(mark, ref) -> call,
//   phrase(call), label(call), resolveCorners(points) -> { uv, side },
//   lines (stroke only: 'singles' | 'doubles', the lines the far court is
//   judged on; see getMode).
// Engine-only fields (the screens must not depend on them): roi, plausible,
// unsure, tracker, detector, bounce, cover, checkCamera, flags, night.
//
// The serve profile carries the values the app has always used; serve
// behaviour must not change. The stroke values are starting points, to be
// tuned in simulation.

import { CORNERS, GUIDE_LINES, BOX_W, BOX_L, NEAR_BAND, judgeMark, phrase, label } from './court.js';
import { NOMINAL_SERVE } from './bounce.js';
import {
  STROKE_CORNERS, STROKE_EDGE_NAMES, STROKE_GUIDE_LINES, STROKE_DEPTH_MARKS, STROKE_ZONE, STROKE_VIEW_ZONE,
  STROKE_NEAR_BAND, SERVICE_LINE, BASELINE, judgeStroke, phraseStroke, labelStroke, resolveStrokeCorners,
  strokeCameraProblem, STROKE_LINES, STROKE_DOUBLES_ZONE, STROKE_DOUBLES_VIEW_ZONE, STROKE_DOUBLES_DEPTH_MARKS,
} from './stroke.js';

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

const serve = {
  key: 'serve',
  name: '서브',
  // Box coordinates (court.js): u from the far edge of the centre service
  // line to the outer edge of the singles sideline, v from the net.
  corners: CORNERS.map((c) => ({ ...c, uv: [...c.uv] })),
  edgeNames: ['네트', '사이드라인', '서비스라인', '센터라인'],
  guideLines: GUIDE_LINES.map((seg) => seg.map((p) => [...p])),
  depthMarks: [],
  zone: { uMin: 0, uMax: BOX_W, vMin: 0, vMax: BOX_L },
  viewZone: { uMin: -1, uMax: BOX_W + 1, vMin: -1, vMax: BOX_L + 1 }, // the box plus 1 m
  nearBand: NEAR_BAND,
  // (A tuning variant with another nearBand gets its own "close" band; the
  // built-in profile returns court.js judgeMark untouched.)
  judge(mark, ref) {
    const call = judgeMark(mark, ref);
    if (this && this.nearBand !== NEAR_BAND) call.near = Math.abs(call.gap) < this.nearBand;
    return call;
  },
  phrase,
  label,
  // The deuce and the ad box are tapped with the same names and opposite
  // windings; the camera model accepts both, so the taps are used as given.
  resolveCorners: () => ({ uv: CORNERS.map((c) => [...c.uv]), side: 1 }),

  // Region watched for the ball (mode coordinates, metres; height in metres):
  // the box plus 2.5 m at the centre and the side, 3.5 m before the net and
  // 5.6 m behind (to the baseline), 2.4 m up.
  roi: { uMin: -2.5, uMax: BOX_W + 2.5, vMin: -3.5, vMax: BOX_L + 5.6, height: 2.4 },
  // Bounces outside this area are ignored as false detections; its u range
  // is also "this court's lane" for the past-the-net test.
  plausible: { uMin: -5, uMax: BOX_W + 5, vMin: -0.3, vMax: BOX_L + 6 },
  // A ball that was followed but whose bounce could not be found is reported
  // as "unsure", so that silence normally means nothing came over the net.
  unsure: {
    minSamples: 5, speedFactor: 1.0, pastNet: 0.5, advance: 1.0, // what counts as a ball over the net (see _serveLike)
    bornCeiling: 4.5, // m: near the net no ball is higher; a track first seen whose line of sight crosses the net higher than this was born past the net
    pastCeiling: 4.5, // m: ... and a ball seen on such a line of sight is past the net
    delay: 0.25, // s to wait after a ball was lost, in case its bounce still turns up
    wait: 1.0, // ... at most this long when the ball was picked up again
    overdue: 0.8, // s a ball may be followed low over the court without a bounce being found
    sameBall: 1.5, // s after a report during which a new track is the same ball, not a new one
    hopping: 6.0, // s after a report during which a bounce that is clearly not a first one belongs to that ball, still hopping on
    rejoin: 0.35, // s within which a ball lost while still high may reappear low over the court
    arcSpan: 0.45, // s of flight before a bounce used to follow its arc back
    arcMin: 0.12, // ... and at least this much of it must have been seen
    arcFrom: 0.5, // m past the net (negative: before it) where even the shortest arc the samples allow must meet the ground for a call
    second: 2.0, // s after a report within which no other ball can have come over the net
    flatAge: 1.4, // s: a bounce without a flight fit is called only on a track younger than this
  },
  tracker: { refractory: 1.2 }, // s after a call during which further bounces are ignored
  detector: { maxCands: 12 }, // heaviest blobs kept per frame
  bounce: NOMINAL_SERVE, // velocities of a typical ball, for a mark without a flight fit
  // Coverage of the view zone (calib.coverage): side lines for wideL/wideR
  // are followed over wideV; ok = the whole view zone is in the frame.
  cover: { wideV: [0, BOX_L], full: true },
  checkCamera: null, // serve warns on screen instead of refusing a calibration
  flags: {},
  // The night path's detector (night.js NightDetector; read only while the
  // night path is in use, pipeline.js): its tuning, and minPixels, the
  // processing size below which it loses balls (light.minPixels). (Measured
  // in the sim at 1/60 s: serve A25 at 220k px 20/20 judged, 1.7/3.2 cm;
  // stroke FENCE30 at 300k px 20/20 in each of three runs, 0.8-1.1 cm median
  // and 2.4-7.8 cm 90 %, against 0.7-1.0 / 2.1-3.0 cm at 520k: the app's own
  // floors hold.)
  night: { k: 4.5, kLo: 2.5, tMin: 4, kappaUp: 0.5, kappaDown: 1, ink: 25, half: true, refine: true, bands: 16, refTau: 0.4, minGapMs: 2, edgeShake: 1, growEither: true, minPixels: 220000 },
};

// A stroke profile judges against its own zone with its own near band (a
// tuning variant's too); called on its own, against the zone it was made for.
const strokeJudge = (zone) => function judge(mark, ref) {
  return judgeStroke(mark, ref, this ? this.nearBand : STROKE_NEAR_BAND, this ? this.zone : zone);
};

const stroke = {
  key: 'stroke',
  name: '스트로크',
  lines: 'singles',
  corners: STROKE_CORNERS,
  edgeNames: STROKE_EDGE_NAMES,
  guideLines: STROKE_GUIDE_LINES,
  depthMarks: STROKE_DEPTH_MARKS,
  zone: STROKE_ZONE,
  viewZone: STROKE_VIEW_ZONE,
  nearBand: STROKE_NEAR_BAND,
  judge: strokeJudge(STROKE_ZONE),
  phrase: phraseStroke,
  label: labelStroke,
  resolveCorners: resolveStrokeCorners,

  // Topspin balls cross the net 1-3 m high and lobs far higher, and long
  // balls land up to 4 m past the baseline.
  roi: { uMin: -6.1, uMax: 6.1, vMin: -2.5, vMax: 15.9, height: 4.0 },
  plausible: { uMin: -6.5, uMax: 6.5, vMin: -0.3, vMax: 16.0 },
  unsure: {
    minSamples: 5, speedFactor: 1.0, pastNet: 0.5, advance: 1.0,
    // A lob 5-8 m high on the hitter's side must not count as born past the
    // net; the evidence that a ball high over this side is past the net
    // stays as for serves. (One number did both jobs before.)
    bornCeiling: 9.0,
    pastCeiling: 4.5,
    delay: 0.25,
    wait: 1.0,
    overdue: 1.9, // slow topspin balls and lobs take up to 1.5 s from the net to the bounce
    // With several balls in play (flags.perBall) what belongs to a reported
    // ball is told by its tracks, not by time: sameBall is only how long a
    // ball lost before its bounce may still be picked up again; hopping only
    // spares a track that took a ball up during the arc in question (one that
    // followed its ball since before the arc began had its first bounce go
    // unseen, see pipeline.js); second is not used.
    sameBall: 0.7,
    hopping: 3.0,
    rejoin: 0.35,
    arcSpan: 0.6,
    arcMin: 0.12,
    // A ball that came over the net, followed back, meets the ground behind
    // the hitter: in simulation even the shortest arc the samples allow does
    // so 6 m or more before the net (all but 6 readings of steep mishits in
    // 3,000 first bounces). A ball hopping on from a bounce that went unseen
    // meets it near where it bounced, past the net: for mishits that bounced
    // just behind the net, serve's line 0.5 m past the net called a quarter
    // of such hops, and the estimate came to 1.5 m before the net from a low
    // camera at 30 fps. So a groundstroke is called only when its arc began
    // at least 2 m before the net; one between that and 0.5 m past it is
    // announced as not judged.
    arcFrom: -2.0,
    second: 0.9,
    // A stroke is followed from the racket, a second or more before it lands
    // (a lob 2.5 s), so a track's age at the bounce says less than for a serve.
    flatAge: 2.5,
  },
  // two balls can bounce less than 1.2 s apart; a bounce is decided a few
  // frames after it happened, and the 0.6 s of flight before it must still
  // be held then (unsure.arcSpan)
  tracker: { refractory: 0.7, keep: 0.9 },
  // the far court fills with rolling balls; shakeRadius: processed px of
  // tripod tremble tolerated (detector.js); pace: frames are compared about
  // 1/pace s apart however fast they come (detector.js stride; a ball
  // heading at a corner camera moves only a pixel or two per frame at
  // 60 frames a second), 0 = always the previous two frames
  detector: { maxCands: 20, shakeRadius: 2, pace: 30 },
  bounce: { v1: [0, 20, -7], v2: [0, 14, 5] }, // a typical groundstroke
  cover: { wideV: [SERVICE_LINE, BASELINE], minFrac: 0.98, minBehind: 2.5 },
  checkCamera: strokeCameraProblem,
  // perBall: several balls are in play at once; reports are kept per ball
  // (pipeline.js _perBall), not by the one-ball timers.
  // arcSpin: the first-bounce proof fits the flight with its spin
  // (refine.js arcBackSpin); topspin bends a groundstroke as much as drag.
  // A call rests on that fit: when it shows that the samples are not one
  // clean flight, there is no proof (pipeline.js _arcOf).
  // sizeInFrame: the detector's ball-size limits come from the part of the
  // watched volume that is in the picture (pipeline.js _ballSizes).
  // sizePast: a ball first seen far larger than a ball at the net can look
  // was nearer than the net, so past it (pipeline.js _bornNear): from a low
  // camera, a ball rebounding from the back fence at the camera's height.
  flags: { perBall: true, arcSpin: true, sizeInFrame: true, sizePast: true },
  night: { k: 4.5, kLo: 2.5, tMin: 4, kappaUp: 0.5, kappaDown: 1, ink: 25, half: true, refine: true, bands: 16, refTau: 0.4, minGapMs: 2, edgeShake: 1, growEither: true, minPixels: 300000 },
};

// Stroke practice judged on the doubles lines: the same practice, the same
// corners, timers and rules; the far court is 2.74 m wider (the alleys are
// in), so the side boundary, what the camera must see and where balls of
// this court can land move out with it.
const strokeDoubles = {
  ...stroke,
  lines: 'doubles',
  depthMarks: STROKE_DOUBLES_DEPTH_MARKS,
  zone: STROKE_DOUBLES_ZONE,
  viewZone: STROKE_DOUBLES_VIEW_ZONE,
  judge: strokeJudge(STROKE_DOUBLES_ZONE),
  // Wide outs land up to about 2 m beyond the doubles sidelines and are
  // judged there, as singles ones are up to 2.4 m beyond the singles
  // sidelines; a bounce further out is no ball of this court (pipeline.js:
  // up to a metre further, announced as not judged; beyond that, the court
  // next door, whose doubles line is 3-4 m from ours).
  roi: { ...stroke.roi, uMin: -7.5, uMax: 7.5 },
  plausible: { ...stroke.plausible, uMin: -7.5, uMax: 7.5 },
  // minWide: the room the picture must show beyond each doubles sideline,
  // from the service line to the baseline (calib.coverage wideL, wideR). The
  // 2 % of the view zone that may be missing is a strip a metre wide beside
  // the near doubles sideline, just where the back-fence corner aimed as for
  // singles cuts it (98.2-98.5 % of the zone in the frame, yet only
  // 0.25-0.4 m seen beyond that line near the service line); so the room is
  // asked for on its own. Measured (stroke-events scenes, ideal detections,
  // 30 and 60 fps, 2.5 and 3.0 m high), camera-side balls struck from the
  // middle: aimed as for singles (0.35-0.42 m) wide outs 0.4-0.8 m beyond
  // the near doubles sideline were judged 16 of 24, 0.8-1.9 m 3-6 of 24, and
  // balls in that alley before the service line 11-12 of 20; with 0.73-0.80 m
  // 22, 6-13 and 18-19; aimed for doubles (1.1-1.2 m) 24, 14-20 and 20.
  // The corner aimed for doubles passes with 1.0-1.2 m at 1.6-3 m high, and
  // of its aims within 2 degrees 80-100 % (stroke-unit.js).
  cover: { ...stroke.cover, minWide: 0.75 },
  // fromBeside: the next court's wide balls land there too, beyond the
  // doubles sidelines, and are told apart by where they were struck
  // (pipeline.js _struckBeside).
  flags: { ...stroke.flags, fromBeside: true },
};

export const MODE_KEYS = Object.freeze(['serve', 'stroke']);
export const MODES = Object.freeze({ serve: deepFreeze(serve), stroke: deepFreeze(stroke) });
// The stroke profile for each choice of lines (MODES.stroke is singles).
const STROKE_BY_LINES = Object.freeze({ singles: MODES.stroke, doubles: deepFreeze(strokeDoubles) });

// Throws unless `value` has exactly the shape of `like`: the same keys at
// every level, arrays of the same length, numbers that are finite, and
// functions, strings, booleans and nulls where `like` has them.
function checkShape(like, value, path) {
  const fail = (why) => { throw new TypeError(`mode profile ${path}: ${why}`); };
  if (like === null) { if (value !== null) fail('must be null'); return; }
  if (typeof like === 'function') { if (typeof value !== 'function') fail('must be a function'); return; }
  if (typeof like === 'number') { if (typeof value !== 'number' || !Number.isFinite(value)) fail('must be a finite number'); return; }
  if (typeof like !== 'object') { if (typeof value !== typeof like) fail(`must be a ${typeof like}`); return; }
  if (Array.isArray(like)) {
    if (!Array.isArray(value) || value.length !== like.length) fail(`must be an array of ${like.length}`);
    like.forEach((x, i) => checkShape(x, value[i], `${path}[${i}]`));
    return;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('must be an object');
  for (const k of Object.keys(value)) if (!Object.hasOwn(like, k)) fail(`unknown field ${k}`);
  for (const k of Object.keys(like)) checkShape(like[k], value[k], `${path}.${k}`);
}

// A copy of plain objects and arrays (functions are kept as they are).
const copy = (o) => (Array.isArray(o) ? o.map(copy) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, copy(v)])) : o);

const linesError = (lines) => new TypeError(`stroke lines must be one of ${STROKE_LINES.join(', ')}, not ${lines}`);

// The profile for a mode key ('serve' | 'stroke'); any other key is serve.
// opts.lines (stroke): 'singles' (the default, also for null) or 'doubles',
// the lines the far court is judged on; serve ignores it (the box is the same
// in doubles). Any other value is a programming error (TypeError), and so is
// opts that is not an object (getMode('stroke', 'doubles') would otherwise
// judge on the singles lines without a word).
// A profile object is accepted too: a built-in one as it is, or a variant
// of one for tuning in simulation (e.g. { ...MODES.stroke, nearBand: 0.15 },
// or { ...getMode('stroke', { lines: 'doubles' }), nearBand: 0.15 }), which
// must have every field of the built-in profile of its key and lines and
// nothing else (checkShape); it is used as a frozen copy. Any other object
// throws, so that a variant with a missing or misspelt field never runs on
// the built-in values unnoticed. A profile object says which lines it judges
// on: opts.lines, if given with it, must say the same.
export function getMode(key, opts = {}) {
  if (opts != null && typeof opts !== 'object') throw new TypeError(`mode options must be an object such as { lines: 'doubles' }, not ${opts}`);
  const lines = opts ? opts.lines : undefined;
  if (key && typeof key === 'object') {
    if (!MODE_KEYS.includes(key.key)) throw new TypeError(`mode profile key must be one of ${MODE_KEYS.join(', ')}`);
    if (key.key === 'stroke') {
      if (!STROKE_LINES.includes(key.lines)) throw linesError(key.lines);
      if (lines != null && lines !== key.lines) throw new TypeError(`a ${key.lines} stroke profile was given with lines ${lines}`);
    }
    if (key === MODES.serve || key === STROKE_BY_LINES.singles || key === STROKE_BY_LINES.doubles) return key;
    checkShape(key.key === 'stroke' ? STROKE_BY_LINES[key.lines] : MODES.serve, key, key.key);
    return deepFreeze(copy(key));
  }
  if (key !== 'stroke') return MODE_KEYS.includes(key) ? MODES[key] : MODES.serve;
  if (lines == null) return MODES.stroke;
  if (!STROKE_LINES.includes(lines)) throw linesError(lines);
  return STROKE_BY_LINES[lines];
}

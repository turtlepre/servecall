// Stroke mode: groundstroke practice, judged on the far half court.
//
// The player hits from their own baseline (self-feed or a ball machine). Every
// ball that comes over the net is judged at its first bounce against the far
// singles court (or, with the doubles lines chosen, the far doubles court),
// and the voice says how deep it landed (distance inside the far baseline) or
// how far out it was.
//
// Stroke coordinates (metres): u across the court, positive to the hitter's
// RIGHT as they face the net; v along the court from the net (0) to the far
// baseline. A ball touching a line is in, so the judged zone runs to the outer
// edges of the singles sidelines (u = +-4.115; doubles: of the doubles
// sidelines, u = +-5.485) and of the baseline (v = 11.885). v means what it
// means for the serve box (metres past the net, growing away from the
// hitter), so the first-bounce proof, the past-the-net test and the flight
// model work unchanged.

import { distanceWords, rectSignedDistance, CONTACT_RADIUS } from './court.js';

export const SINGLES_HALF = 4.115; // court centre to the outer edge of a singles sideline
export const DOUBLES_HALF = 5.485; // ... of a doubles sideline
export const BASELINE = 11.885; // net to the outer edge of the far baseline
export const SERVICE_LINE = 6.40; // net to the back edge of the service line
// m: a call this close to a line is "close" ("인. 라인 근처"). Chosen from the
// simulated landing error (test/stroke-accuracy.js: taps 1.5 px off and
// snapped, 5 % of frames lost): 90 % of calls fall within 1.7-3.7 cm from
// the recommended back-fence corner 2.5-3 m high and within 4.4 cm from a
// 1.6 m tripod, and within 4-7 cm with 0.5 px of noise on every detection
// (test/stroke-events.js). Real courts add lens distortion, wind and poorer
// light, so the band is about three times the recommended spot's 90 %
// error, as serve's 10 cm is.
export const STROKE_NEAR_BAND = 0.10;

export const STROKE_ZONE = Object.freeze({ uMin: -SINGLES_HALF, uMax: SINGLES_HALF, vMin: 0, vMax: BASELINE });
// What the camera has to see: from 1.4 m before the service line to 3 m past
// the baseline, and a metre beyond each sideline (where outs land).
export const STROKE_VIEW_ZONE = Object.freeze({ uMin: -5.1, uMax: 5.1, vMin: 5.0, vMax: 14.885 });

// Which lines the far court is judged on (modes.js getMode('stroke', { lines })).
// Doubles moves only the side boundary, out to the doubles sidelines: the
// alleys are in. Length, depth, short, the words and the tapped corners (on
// the singles lines) stay as they are.
export const STROKE_LINES = Object.freeze(['singles', 'doubles']);
export const STROKE_DOUBLES_ZONE = Object.freeze({ uMin: -DOUBLES_HALF, uMax: DOUBLES_HALF, vMin: 0, vMax: BASELINE });
// The alleys and, as for singles, a metre beyond the sidelines (here the
// doubles sidelines). Measured with the coverage check (pipeline.js
// viewCoverage) from the recommended back-fence corner, 1.6-3 m high, 66
// degree lens: aimed as for singles, 98.2-98.5 % of this zone is in the
// frame, but the near doubles sideline is seen only 0.25-0.4 m beyond, too
// little for the wide outs on that side (the check asks for 0.75 m on each
// side as well: modes.js cover.minWide); turned about 4 degrees towards the
// near side (at the far half's point 2 m from the centre line, 0.7 m behind
// the service line, instead of 3.5 m) it shows 1.0-1.3 m beyond the near
// doubles sideline and 99.8-99.9 % of the zone, and 80-100 % of the aims
// within 2 degrees pass. A 1.5 m margin fails the singles aim at every
// height, 2 m nearly every aim; a 60 degree lens fails 1 m with nearly every
// aim (3 of 3,849).
export const STROKE_DOUBLES_VIEW_ZONE = Object.freeze({ uMin: -6.5, uMax: 6.5, vMin: 5.0, vMax: 14.885 });

// Tap order, written for a camera on the hitter's right (+u); "near" and
// "far" are as seen from the camera. resolveStrokeCorners mirrors every u
// when the taps show the camera on the other side. Each corner is a crossing
// of two painted lines, at their outer edges (the service line's back edge),
// and the first is the one players start at by themselves: the corner nearest
// a camera behind the far baseline.
export const STROKE_CORNERS = Object.freeze([
  Object.freeze({ key: 'baseNear', label: '베이스라인 · 가까운 사이드라인', uv: Object.freeze([SINGLES_HALF, BASELINE]) }),
  Object.freeze({ key: 'baseFar', label: '베이스라인 · 먼 사이드라인', uv: Object.freeze([-SINGLES_HALF, BASELINE]) }),
  Object.freeze({ key: 'serviceFar', label: '서비스라인 · 먼 사이드라인', uv: Object.freeze([-SINGLES_HALF, SERVICE_LINE]) }),
  Object.freeze({ key: 'serviceNear', label: '서비스라인 · 가까운 사이드라인', uv: Object.freeze([SINGLES_HALF, SERVICE_LINE]) }),
]);
// edgeNames[i] names the edge from corner i to corner i + 1.
export const STROKE_EDGE_NAMES = Object.freeze(['베이스라인', '먼 사이드라인', '서비스라인', '가까운 사이드라인']);

// Centre lines of the painted lines the taps do not cover, in stroke
// coordinates, drawn dashed over the picture: if they sit on the real lines,
// the corners are right.
export const STROKE_GUIDE_LINES = Object.freeze([
  [[-4.09, 0], [-4.09, SERVICE_LINE]], // singles sidelines between the net and the service line
  [[4.09, 0], [4.09, SERVICE_LINE]],
  [[-5.46, 0], [-5.46, BASELINE]], // doubles sidelines
  [[5.46, 0], [5.46, BASELINE]],
  [[0, 0], [0, SERVICE_LINE]], // centre service line
  [[-DOUBLES_HALF, 0], [DOUBLES_HALF, 0]], // the court under the net
  [[-5.46, BASELINE - 0.025], [5.46, BASELINE - 0.025]], // baseline, across the alleys too
  [[0, BASELINE - 0.15], [0, BASELINE - 0.025]], // baseline centre mark
].map((seg) => Object.freeze(seg.map((p) => Object.freeze(p)))));

// Short dashes 1, 2 and 3 m past the baseline (at both sideline extensions
// and the centre), so the player can see whether long balls stay in frame.
// (Doubles: at the doubles sidelines' extensions, where the long balls of the
// alleys land.)
const depthMarks = (half) => Object.freeze([1, 2, 3].flatMap((d) => [-half, 0, half].map((u) => Object.freeze([
  Object.freeze([u - 0.25, BASELINE + d]), Object.freeze([u + 0.25, BASELINE + d]),
]))));
export const STROKE_DEPTH_MARKS = depthMarks(SINGLES_HALF);
export const STROKE_DOUBLES_DEPTH_MARKS = depthMarks(DOUBLES_HALF);

// Judges a contact mark, given as discs { u, v, a } (centre and radius, m),
// against the far court: the singles court, or the zone given (doubles:
// STROKE_DOUBLES_ZONE, whose sidelines alone differ). The ball is in when any
// disc touches it.
// Returns { in, dir, gap, near, u, v, depth, short, side }:
//   gap:   metres between the mark and the court (> 0 = out by that much;
//          for an in-ball, minus the distance of its innermost point from
//          the nearest boundary, as for serves)
//   dir:   'long' | 'wide' | 'net' | null, the side it missed on (the larger
//          miss when out both ways; 'net' would need a landing before the net)
//   near:  |gap| < nearBand
//   depth: in-balls: metres from the deepest point of the mark to the outer
//          edge of the baseline; null for outs
//   short: an in-ball whose reference point lies before the back edge of the
//          service line
//   side:  'left' | 'right' (hitter's view): where a wide ball went out, or
//          for every other call the half of the court the reference point is
//          on (null on the centre line itself)
//   u, v:  the reference point passed in (where the call is drawn)
export function judgeStroke(mark, ref = mark[mark.length >> 1], nearBand = STROKE_NEAR_BAND, zone = STROKE_ZONE) {
  const Z = zone;
  let gap = Infinity, at = mark[0], reach = -Infinity;
  for (const m of mark) {
    const g = rectSignedDistance(m.u, m.v, Z) - m.a;
    if (g < gap) { gap = g; at = m; }
    if (m.v + m.a > reach) reach = m.v + m.a;
  }
  const isIn = gap <= 0;
  let dir = null;
  if (!isIn) {
    const sides = [['long', at.v - Z.vMax], ['wide', Math.max(at.u - Z.uMax, Z.uMin - at.u)], ['net', Z.vMin - at.v]];
    let worst = -Infinity;
    for (const [d, val] of sides) if (val > worst) { worst = val; dir = d; }
  }
  const su = dir === 'wide' ? at.u : ref.u;
  return {
    in: isIn,
    dir,
    gap,
    near: Math.abs(gap) < nearBand,
    u: ref.u,
    v: ref.v,
    depth: isIn ? Math.max(0, Z.vMax - reach) : null,
    short: isIn && ref.v < SERVICE_LINE,
    side: su > 0 ? 'right' : su < 0 ? 'left' : null,
  };
}

// Judges a single landing point (zone: as for judgeStroke).
export function judgeStrokePoint(u, v, zone = STROKE_ZONE) {
  return judgeStroke([{ u, v, a: CONTACT_RADIUS }], undefined, STROKE_NEAR_BAND, zone);
}

// How deep inside the baseline a ball landed, as spoken: tens of centimetres
// up to 3 m (at least "10센티"), then half metres. Depth runs to about 5.5 m
// before a ball counts as short, so there is no cap.
export function depthWords(m) {
  const dm = Math.round(m * 10);
  if (dm < 10) return `${Math.max(1, dm) * 10}센티`;
  if (dm < 30) {
    const whole = Math.floor(dm / 10), rest = dm % 10;
    return rest ? `${whole}미터 ${rest * 10}` : `${whole}미터`;
  }
  const half = Math.round(m * 2), whole = Math.floor(half / 2);
  return half % 2 ? `${whole}미터 50` : `${whole}미터`;
}

const DIR_WORDS = { long: '길게', wide: '옆으로', net: '네트 앞' };

// Short phrase spoken in the earphones. Balls come every few seconds and
// the next call cuts the previous one off, so it stays short.
export function phraseStroke(j) {
  if (j.in) {
    if (j.near) return '인. 라인 근처';
    if (j.short) return '인. 짧아요';
    return `인. ${depthWords(j.depth)} 안쪽`;
  }
  return `아웃. ${DIR_WORDS[j.dir]} ${distanceWords(j.gap)}`;
}

// How far out, for the screen, rounded as the voice says it (court.js
// distanceWords): 5 cm steps below a metre (at least 5 cm), tenths of a
// metre below 3 m, then "3m 이상".
function outText(m) {
  const cm = Math.max(5, Math.round(m * 100 / 5) * 5);
  if (cm < 100) return `${cm}cm`;
  if (m >= 3) return '3m 이상';
  return `${(Math.round(m * 10) / 10).toFixed(1)}m`;
}

// How deep, for the screen, rounded as depthWords says it: tenths of a metre
// (at least 0.1 m) below 3 m, then half metres.
function depthText(m) {
  const dm = Math.max(1, Math.round(m * 10));
  return dm < 30 ? `${(dm / 10).toFixed(1)}m` : `${(Math.round(m * 2) / 2).toFixed(1)}m`;
}

// Short label for the screen, with the distances rounded as the voice says
// them, so that the two always agree: for a ball whose mark reaches the
// baseline but starts well inside it (not "close", depth 0) "0.1m" with
// "10센티", never "0.0m"; "35cm" with "35센티", never "37cm".
export function labelStroke(j) {
  if (j.in) return { main: 'IN', sub: j.near ? '라인 근처' : j.short ? '짧음 (서비스라인 앞)' : `베이스라인 ${depthText(j.depth)} 안쪽` };
  return { main: 'OUT', sub: `${DIR_WORDS[j.dir]} ${outText(j.gap)}` };
}

// Signed area of a polygon in image pixels (y pointing down): positive when
// it runs clockwise on the screen, negative when counter-clockwise.
export function quadSignedArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

// Which side the camera is on, from the taps. A camera above the court sees
// the ground the right way round (never mirrored), so the corners tapped as
// "near baseline, far baseline, far service line, near service line" run one
// way round on the screen when the near sideline is the hitter's right, and
// the other way when it is the hitter's left. With the camera on the right
// (+u) they run counter-clockwise on the screen (negative signed area; checked
// with simulated cameras on both sides, from the corners, the side fences,
// beside the net and behind the baseline centre, 1.3-3.5 m high). For a
// camera behind the centre either sideline can be called near: the side
// then only says which one was, and the court comes out right either way.
// A tap list rotated by a corner keeps its winding, so this answer does not
// change when the player renumbers the corners.
// points: 4 image points in tap order. Returns { uv: [[u, v] x4], side }.
export function resolveStrokeCorners(points) {
  const valid = !!points && points.length === 4 && points.every((p) => p && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  const side = valid && quadSignedArea(points) > 0 ? -1 : 1;
  return { uv: STROKE_CORNERS.map((c) => [side * c.uv[0], c.uv[1]]), side };
}

const ORDER_HINT = '①은 베이스라인과 카메라에 가까운 사이드라인이 만나는 모서리, ②는 그 베이스라인의 먼 쪽 끝입니다.';
// (the camera end first: with the wrong end chosen, the lines tapped the
// other way round are accepted, the court turned half round)
const END_HINT = '먼저 홈 화면의 "카메라를 둔 쪽"이 카메라를 실제로 둔 쪽과 맞는지 확인하세요. 잘못 고른 채로 모서리를 바꿔 찍으면 코트가 반 바퀴 돌아간 채로 받아져 판정이 모두 틀립니다. 맞게 골랐다면 ①②를 베이스라인의 두 끝에, ③④를 서비스라인의 두 끝에 찍었는지 확인하세요.';

// The middle of the judged back court, between the service line and the
// baseline. A camera and its "twin" (below) always stand on opposite sides
// of it.
export const STROKE_MID = (SERVICE_LINE + BASELINE) / 2;
// Which end of the judged back court the camera stands at (the player says
// so; four taps cannot): 'back', nearer the far baseline than the service
// line (the back fence, a side fence behind the middle of the back court;
// the default and the recommended spot), or 'net', nearer the service line
// (beside the net, the service-line extension).
export const CAMERA_ENDS = Object.freeze(['back', 'net']);
const END_MARGIN = 0.75; // m either side of STROKE_MID where neither end is safe
const FIT_ANGLE = 15, FIT_RATIO = 0.15; // camera residual bounds: degrees off perpendicular, |ln| of the length ratio
const HFOV_MIN = 45, HFOV_MAX = 100; // degrees; a phone's 1x lens is 55-80

// Could a camera have seen the court this way? Four taps fix the ground
// mapping and a camera (cameraFromHomography), but not which corner the
// player started at or which way round they went. Of the 8 tap orders,
// once resolveStrokeCorners has fixed left and right:
//  - the correct one;
//  - the same court with the near and far sidelines named the other way
//    round (① at the far baseline corner, then along the baseline towards
//    the camera). The camera comes out on the side called far; from a side
//    camera this is refused, because exactly the same taps come from a
//    camera at the other end started at the far service-line corner (the
//    half turn below). (From behind the centre either sideline may be near.)
//  - 4 that relabel the court by a quarter turn. The 8.23 x 5.485 m
//    rectangle is not square, so no camera with square pixels sees it so:
//    the focal length cannot be solved, or the rotation's columns come out
//    far from perpendicular or of unequal length (cam.residual: at least 22
//    degrees or a ratio of e^0.22 in the sweep below, against at most 10
//    degrees and e^0.08 for correct taps with 2 px of error), or, from behind
//    the centre, where the picture is symmetric and the residual vanishes,
//    the field of view comes out at 38-40 degrees;
//  - 2 that turn the court half a turn about its middle (baseline and
//    service line swapped: started at the far service-line corner and went
//    on to the near one, or started at the near service-line corner and
//    went along the service line). They are exactly what a camera at the
//    twin point (-u, 2 * STROKE_MID - v, same height) would see, so no check
//    on the four points can catch them: a back-fence corner and a spot
//    beside the net on the other side give the same picture. Only the end
//    the camera stands at tells them apart, so a camera computed at the
//    other end from the one given (`end`), or within END_MARGIN of the
//    middle, is refused. If `end` is wrong, the correct order is refused and
//    the second of these two orders is accepted, with the court turned half
//    round about its middle: baseline and service line swapped, and left
//    and right. Every call is then wrong: a ball landing at (u, v) is judged
//    at (-u, 2 * STROKE_MID - v), metres away (1.7-8.3 m for landings across
//    the back court, up to 12.5 m for court points further off). So the
//    refusal ('end') names the camera end first, before the lines:
//    re-tapping with the lines swapped is exactly that order. The default
//    is the spot the app recommends.
// Measured (8 families of spots on both sides: back-fence corner, middle
// and centre, side fence behind the baseline, level with the back court,
// level with the service line, just past the net; 1.3-3.5 m high, field of
// view 55-80 degrees, aim jitter, roll up to 6 degrees, principal point up
// to 25 px off, radial distortion, 1-4 px tap error; the end given right):
// no wrong court accepted in 153,600 wrong-order trials. Correct taps are
// refused (1) from a camera within about 1 m of the middle (END_MARGIN plus
// tap error); (2) at 3-4 px from a low corner camera (1.6 m: 1-2.5 %, field
// of view or residual); (3) from a camera close to the net, which can then
// come out on or past the net line, where nothing could be judged anyway:
// 1 m past the net 2-10 % at 1 px and 12-29 % at 2 px, 1.5 m past it up to
// 7 % at 2 px and 17 % at 3 px, from 2.5 m none at 3 px or less. At the
// other spots none at 1-3 px and at most 0.5 % at 4 px. Snapping keeps real
// taps near 1 px.
// cam: from cameraFromHomography (camera C in stroke coordinates); side: from
// resolveStrokeCorners; pastNet: the pipeline's past-the-net margin (m);
// end: one of CAMERA_ENDS. Returns { code, message } (a message for the
// player) or null. code: 'camera' | 'shape' | 'fov' | 'pastNet' | 'inCourt'
// | 'end' | 'farSide' | 'height'.
export function strokeCameraProblem(cam, { side = 1, pastNet = 0.5, end = 'back' } = {}) {
  if (!CAMERA_ENDS.includes(end)) throw new TypeError(`camera end must be one of ${CAMERA_ENDS.join(', ')}, not ${end}`);
  const no = (code, message) => ({ code, message });
  if (!cam) return no('camera', '카메라 위치를 계산할 수 없습니다.');
  const [cu, cv, ch] = cam.C;
  const fit = cam.residual;
  if (!cam.estimated || (fit && !(fit.angle <= FIT_ANGLE && fit.ratio <= FIT_RATIO))) return no('shape', `모서리 네 점이 코트 모양과 맞지 않습니다. 모서리를 찍은 순서와 위치를 확인하세요. ${ORDER_HINT}`);
  if (!(cam.hfov >= HFOV_MIN && cam.hfov <= HFOV_MAX)) return no('fov', `모서리로 계산한 카메라 화각이 약 ${Math.round(cam.hfov)}°로 휴대폰 1배 렌즈와 맞지 않습니다. 줌을 1배로 두고 모서리를 찍은 순서를 확인하세요. ${ORDER_HINT}`);
  if (!(cv > pastNet)) return no('pastNet', `카메라가 네트 위나 그 너머에 있는 것으로 계산됩니다. 모서리를 찍은 순서를 확인하고 확대창으로 정확히 맞추세요. ${ORDER_HINT} 카메라를 네트 바로 옆에 두었다면 네트를 2.5~3m 지난 곳으로 옮기세요.`);
  if (Math.abs(cu) < 5.0 && cv < BASELINE - 0.5) return no('inCourt', `카메라가 공이 떨어지는 코트 안에 있는 것으로 계산됩니다. 모서리를 찍은 순서를 확인하세요. ${ORDER_HINT}`);
  if (end === 'back' && !(cv > STROKE_MID + END_MARGIN)) return no('end', `카메라가 베이스라인보다 서비스라인에 가까운 쪽에 있는 것으로 계산됩니다. ${END_HINT} 카메라가 코트 옆 가운데쯤(네트에서 8~10m)에 있다면 그 자리는 쓸 수 없으니 코트 뒤쪽이나 네트 쪽으로 옮기세요.`);
  if (end === 'net' && !(cv < STROKE_MID - END_MARGIN)) return no('end', `카메라가 서비스라인보다 베이스라인에 가까운 쪽에 있는 것으로 계산됩니다. ${END_HINT} 카메라가 코트 옆 가운데쯤(네트에서 8~10m)에 있다면 그 자리는 쓸 수 없으니 코트 뒤쪽이나 네트 쪽으로 옮기세요.`);
  if (Math.abs(cu) > 4.0 && Math.sign(cu) !== side) return no('farSide', `카메라가 '먼' 사이드라인 쪽에 있는 것으로 계산됩니다. 모서리를 거꾸로 돌며 찍었다면 처음부터 다시 찍으세요. ${ORDER_HINT}`);
  if (ch < 0.3 || ch > 12) return no('height', `카메라 높이가 약 ${ch.toFixed(1)}m로 계산됩니다. 모서리 위치를 확인하세요.`);
  return null;
}

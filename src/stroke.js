// Stroke mode: groundstroke practice, judged on the far half court.
//
// The player hits from their own baseline (self-feed or a ball machine). Every
// ball that comes over the net is judged at its first bounce against the far
// singles court, and the voice says how deep it landed (distance inside the
// far baseline) or how far out it was.
//
// Stroke coordinates (metres): u across the court, positive to the hitter's
// RIGHT as they face the net; v along the court from the net (0) to the far
// baseline. A ball touching a line is in, so the judged zone runs to the outer
// edges of the singles sidelines (u = +-4.115) and of the baseline
// (v = 11.885). v means what it means for the serve box (metres past the net,
// growing away from the hitter), so the first-bounce proof, the past-the-net
// test and the flight model work unchanged.

import { distanceWords, rectSignedDistance, CONTACT_RADIUS } from './court.js';

export const SINGLES_HALF = 4.115; // court centre to the outer edge of a singles sideline
export const DOUBLES_HALF = 5.485; // ... of a doubles sideline
export const BASELINE = 11.885; // net to the outer edge of the far baseline
export const SERVICE_LINE = 6.40; // net to the back edge of the service line
export const STROKE_NEAR_BAND = 0.10; // m: a call this close to a line is "close"

export const STROKE_ZONE = Object.freeze({ uMin: -SINGLES_HALF, uMax: SINGLES_HALF, vMin: 0, vMax: BASELINE });
// What the camera has to see: from 1.4 m before the service line to 3 m past
// the baseline, and a metre beyond each sideline (where outs land).
export const STROKE_VIEW_ZONE = Object.freeze({ uMin: -5.1, uMax: 5.1, vMin: 5.0, vMax: 14.885 });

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
export const STROKE_DEPTH_MARKS = Object.freeze([1, 2, 3].flatMap((d) => [-SINGLES_HALF, 0, SINGLES_HALF].map((u) => Object.freeze([
  Object.freeze([u - 0.25, BASELINE + d]), Object.freeze([u + 0.25, BASELINE + d]),
]))));

// Judges a contact mark, given as discs { u, v, a } (centre and radius, m),
// against the far singles court. The ball is in when any disc touches it.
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
export function judgeStroke(mark, ref = mark[mark.length >> 1], nearBand = STROKE_NEAR_BAND) {
  const Z = STROKE_ZONE;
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

// Judges a single landing point.
export function judgeStrokePoint(u, v) {
  return judgeStroke([{ u, v, a: CONTACT_RADIUS }]);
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

// Distance for the screen: centimetres below a metre, else metres with one decimal.
function lengthText(m) {
  const cm = Math.max(1, Math.round(m * 100));
  return cm < 100 ? `${cm}cm` : `${m.toFixed(1)}m`;
}

// Short label for the screen. The depth is rounded as depthWords rounds it
// below 3 m (tenths, at least 0.1 m), so the screen and the voice agree for
// a ball whose mark reaches the baseline but starts well inside it (not
// "close", depth 0): "0.1m" with "10센티", never "0.0m".
export function labelStroke(j) {
  if (j.in) return { main: 'IN', sub: j.near ? '라인 근처' : j.short ? '짧음 (서비스라인 앞)' : `베이스라인 ${(Math.max(1, Math.round(j.depth * 10)) / 10).toFixed(1)}m 안쪽` };
  return { main: 'OUT', sub: `${DIR_WORDS[j.dir]} ${lengthText(j.gap)}` };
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

// Could a camera have seen the court this way? The taps fix left and right
// (resolveStrokeCorners), but not which corner came first, and a tap list
// started at the wrong corner still outlines the court and gives some camera.
// Measured with simulated cameras (back-fence corner, side fence, serve spot
// A, beside the net, baseline extension, behind the baseline centre, 1.3-3.5 m
// high, both sides):
//  - started one corner off either way, the focal length cannot be solved,
//    or the field of view comes out at 17-31 degrees;
//  - started at the opposite corner, the camera comes out at the court's
//    mirror point: past the net, on the court where the balls land, or on the
//    side of the sideline that was called far.
// Correct taps with up to 2 px of error almost never fail these checks; the
// exception is a camera within about 1.5 m of the net, which can come out on
// the net line, where no ball could be judged anyway. The bounds are wide on
// purpose: from a far corner 2-4 px of tap error moves the field of view by
// +-20 %, and a correct calibration must not be refused. (One wrong start is
// not caught: from the service-line extension, starting at the near
// service-line corner gives a believable camera behind the baseline; the line
// names on the screen show it.)
// cam: from cameraFromHomography (camera C in stroke coordinates); side: from
// resolveStrokeCorners; pastNet: the pipeline's past-the-net margin (m).
// Returns a message for the player, or null.
export function strokeCameraProblem(cam, side, pastNet = 0.5) {
  if (!cam) return '카메라 위치를 계산할 수 없습니다.';
  const [cu, cv, ch] = cam.C;
  if (!cam.estimated) return `모서리 네 점이 코트 모양과 맞지 않습니다. 모서리를 찍은 순서와 위치를 확인하세요. ${ORDER_HINT}`;
  if (cam.hfov < 38 || cam.hfov > 100) return `모서리로 계산한 카메라 화각이 약 ${Math.round(cam.hfov)}°로 휴대폰 1배 렌즈와 맞지 않습니다. 줌을 1배로 두고 모서리를 찍은 순서를 확인하세요. ${ORDER_HINT}`;
  if (!(cv > pastNet)) return `카메라가 네트 위나 그 너머에 있는 것으로 계산됩니다. 모서리를 찍은 순서를 확인하고 확대창으로 정확히 맞추세요. ${ORDER_HINT} 카메라를 네트 바로 옆에 두었다면 네트에서 2m 넘게 떨어진 곳으로 옮기세요.`;
  if (Math.abs(cu) < 5.0 && cv < BASELINE - 0.5) return `카메라가 공이 떨어지는 코트 안에 있는 것으로 계산됩니다. 모서리를 찍은 순서를 확인하세요. ${ORDER_HINT}`;
  if (Math.abs(cu) > 4.0 && Math.sign(cu) !== side) return `카메라가 '먼' 사이드라인 쪽에 있는 것으로 계산됩니다. 모서리를 찍은 순서를 확인하세요. ${ORDER_HINT}`;
  if (ch < 0.3 || ch > 12) return `카메라 높이가 약 ${ch.toFixed(1)}m로 계산됩니다. 모서리 위치를 확인하세요.`;
  return null;
}

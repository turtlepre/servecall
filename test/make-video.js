// Writes synthetic videos (Y4M, and WebM when ffmpeg is available) plus the
// ground truth, for the browser end-to-end test:
//   serves.y4m, serves.webm, truth.json     serve practice, camera at spot A
//   strokes.y4m, strokes.webm, truth-stroke.json
//                                           groundstrokes, camera at the far back-fence corner
//   coverage.webm (truth in truth-stroke.json)
//                                           a still court from a camera that cannot see past the baseline
//   portrait.webm (truth in truth-stroke.json)
//                                           the stroke spot through a phone held upright
//   node test/make-video.js [outDir]

import { openSync, writeSync, closeSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { CORNERS } from '../src/court.js';
import { STROKE_CORNERS, judgeStroke, phraseStroke } from '../src/stroke.js';
import { Pipeline } from '../src/pipeline.js';
import { makeCamera, renderBackground, FrameRenderer, aimServe, aimStroke, exposurePositions, boxToWorld, worldToBox, markGap, NET_Y } from './sim.js';

const W = 960, H = 540, FPS = 30;
// A serve every 3.6 s: about as fast as anyone can serve from a basket.
const IDLE = 2.0, SLOT = 3.6, LEAD = 0.55;
// Clear-cut targets (box metres): in, long, in, wide, in, centre side.
const TARGETS = [[2.0, 5.6], [1.5, 6.9], [3.6, 4.0], [4.6, 3.5], [0.8, 6.1], [-0.4, 4.5]];

export function makeVideo(outDir) {
  mkdirSync(outDir, { recursive: true });
  const cam = makeCamera({ pos: [6.5, 25.3, 2.5], target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  const fr = new FrameRenderer(cam, renderBackground(cam), { seed: 9, chroma: false });
  const corners = CORNERS.map((c) => { const [X, Y] = boxToWorld(...c.uv); return cam.project([X, Y, 0]).slice(0, 2); });
  const serves = TARGETS.map(([u, v], i) => {
    const [X, Y] = boxToWorld(u, v);
    for (const speed of [40, 36, 32, 28]) {
      const traj = aimServe({ start: [0.8, 0, 2.6], X, Y, speed, spin: 6, e: 0.75, mu: 0.65 });
      if (traj && traj.netClear > 0.05) {
        const [tu, tv] = worldToBox(traj.contact.X, traj.contact.Y);
        const tBounce = IDLE + i * SLOT + LEAD;
        return { traj, u: tu, v: tv, in: markGap(traj.contact) <= 0, gap: markGap(traj.contact), tBounce };
      }
    }
    throw new Error(`cannot aim serve ${i}`);
  });
  const total = IDLE + serves.length * SLOT + 0.5;
  const nFrames = Math.round(total * FPS);
  const y4m = join(outDir, 'serves.y4m');
  const full = { x: 0, y: 0, w: W, h: H };
  writeY4M(y4m, nFrames, (k) => {
    const t = k / FPS;
    let pos = [];
    const i = Math.floor((t - IDLE) / SLOT);
    if (i >= 0 && i < serves.length) {
      const s = serves[i];
      const local = t - s.tBounce + s.traj.contact.t;
      pos = exposurePositions(s.traj, local, 1 / 1000);
    }
    return fr.render(full, pos);
  });
  const webm = toWebM(y4m, join(outDir, 'serves.webm'));
  const truth = {
    W, H, fps: FPS, corners, idle: IDLE, slot: SLOT, frames: nFrames,
    serves: serves.map((s) => ({ u: s.u, v: s.v, in: s.in, gap: s.gap, tBounce: s.tBounce })),
  };
  writeFileSync(join(outDir, 'truth.json'), JSON.stringify(truth, null, 2));
  return { y4m, webm, truth };
}

// Frames (RGBA from frameAt(k)) as a Y4M file, BT.601 limited range, 4:2:0.
// (W x H unless another size is given)
function writeY4M(path, nFrames, frameAt, [w, h] = [W, H]) {
  const fd = openSync(path, 'w');
  writeSync(fd, `YUV4MPEG2 W${w} H${h} F${FPS}:1 Ip A1:1 C420\n`);
  const Y = new Uint8Array(w * h), U = new Uint8Array((w / 2) * (h / 2)), V = new Uint8Array((w / 2) * (h / 2));
  for (let k = 0; k < nFrames; k++) {
    const rgba = frameAt(k);
    for (let p = 0, j = 0; p < w * h; p++, j += 4) {
      Y[p] = Math.max(16, Math.min(235, 16 + 0.257 * rgba[j] + 0.504 * rgba[j + 1] + 0.098 * rgba[j + 2]));
    }
    for (let by = 0; by < h / 2; by++) {
      for (let bx = 0; bx < w / 2; bx++) {
        let r = 0, g = 0, b = 0;
        for (const [ox, oy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
          const j = ((by * 2 + oy) * w + bx * 2 + ox) * 4;
          r += rgba[j]; g += rgba[j + 1]; b += rgba[j + 2];
        }
        r /= 4; g /= 4; b /= 4;
        const q = by * (w / 2) + bx;
        U[q] = Math.max(16, Math.min(240, 128 - 0.148 * r - 0.291 * g + 0.439 * b));
        V[q] = Math.max(16, Math.min(240, 128 + 0.439 * r - 0.368 * g - 0.071 * b));
      }
    }
    writeSync(fd, 'FRAME\n');
    writeSync(fd, Y); writeSync(fd, U); writeSync(fd, V);
  }
  closeSync(fd);
}

// The same video as WebM (for the file test), or null without ffmpeg.
function toWebM(y4m, webm) {
  try {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', y4m, '-c:v', 'libvpx', '-b:v', '8M', '-crf', '4', '-qmin', '0', '-qmax', '20', '-auto-alt-ref', '0', webm]);
    return webm;
  } catch {
    return null;
  }
}

// ---- stroke practice
// Stroke coordinates: u across the court (+ = the hitter's right), v from the
// net towards the far baseline; world X = u, Y = NET_Y + v.
// The recommended spot: the far back-fence corner on the hitter's right,
// 6 m behind the baseline and 3.5 m outside the doubles line, 3 m up, aimed
// diagonally at the far singles sideline just behind the service line.
const STROKE_CAM = { pos: [9.0, 29.8, 3.0], target: [-3.5, 19, -1] };
// A ball every 3 s, after 3 s with none (time to place the corners). Each
// ball flies on for S_FLIGHT s from the racket: past its first bounce to
// the next ones, the back or side fence and rolling, so the one before is
// still about when the next comes over the net, as in practice.
const S_IDLE = 3.0, S_SLOT = 3.0, S_LEAD = 1.5, S_FLIGHT = 4.5;
// Groundstrokes (sim.js aimStroke: drag, spin, the net, the contact mark)
// struck just behind the hitter's baseline, 0.8-0.95 m up. Clear-cut, and
// each spoken depth or distance in the middle of its rounding step: a deep
// drive, a long ball, wide on the side away from the camera, a short ball,
// heavy topspin (clears the net by 2.3 m), wide on the camera's side, a
// slice.
//   [shot, [u, v] of the bounce, km/h at the racket, spin (sim.js: m/s^2 at
//   45 m/s, negative = slice), the racket contact [x, y, z] (world)]
const STROKE_TARGETS = [
  ['deep drive', [-1.0, 10.915], 105, 6, [-0.6, -0.6, 0.95]],
  ['long', [1.4, 12.59], 110, 8, [0.4, -0.5, 0.9]],
  ['wide, far side', [-4.83, 9.0], 95, 12, [1.0, -0.4, 0.85]],
  ['short', [0.9, 4.6], 70, 22, [-0.3, -0.5, 0.8]],
  ['topspin', [2.7, 10.125], 90, 30, [0.8, -0.7, 0.9]],
  ['wide, near side', [4.78, 10.0], 100, 10, [-1.0, -0.4, 0.9]],
  ['slice', [-2.3, 8.32], 85, -7, [0.2, -0.5, 0.85]],
];

// The tapped corners in stroke order, as projected (camera on the +u side).
const strokeCorners = (cam) => STROKE_CORNERS.map((c) => cam.project([c.uv[0], NET_Y + c.uv[1], 0]).slice(0, 2));

export function makeStrokeVideo(outDir) {
  mkdirSync(outDir, { recursive: true });
  const cam = makeCamera({ ...STROKE_CAM, W, H, hfov: 66 });
  const fr = new FrameRenderer(cam, renderBackground(cam), { seed: 11, chroma: false });
  const strokes = STROKE_TARGETS.map(([shot, [u, v], kmh, spin, start], i) => {
    const traj = aimStroke({ start, X: u, Y: NET_Y + v, speed: kmh / 3.6, spin, e: 0.78, mu: 0.65, tMax: S_FLIGHT });
    if (!traj) throw new Error(`cannot aim stroke ${i} (${shot})`);
    const c = traj.contact;
    // the true call: the contact mark judged as the app judges it
    const call = judgeStroke(c.mark.map((m) => ({ u: m.X, v: m.Y - NET_Y, a: m.a })), { u: c.X, v: c.Y - NET_Y });
    return { traj, shot, kmh, call, tBounce: S_IDLE + i * S_SLOT + S_LEAD };
  });
  const nFrames = Math.round((S_IDLE + strokes.length * S_SLOT + 0.5) * FPS);
  const y4m = join(outDir, 'strokes.y4m');
  const full = { x: 0, y: 0, w: W, h: H };
  writeY4M(y4m, nFrames, (k) => {
    const t = k / FPS;
    // (each ball drawn on its own: two can be in the picture at once)
    return fr.renderBalls(full, strokes.map((s) => exposurePositions(s.traj, t - s.tBounce + s.traj.contact.t, 1 / 1000)));
  });
  const webm = toWebM(y4m, join(outDir, 'strokes.webm'));
  const truth = {
    W, H, fps: FPS, corners: strokeCorners(cam), camera: { ...STROKE_CAM, hfov: 66 }, cameraEnd: 'back', idle: S_IDLE, slot: S_SLOT, frames: nFrames,
    strokes: strokes.map((s) => ({ ...s.call, shot: s.shot, kmh: s.kmh, phrase: phraseStroke(s.call), tBounce: s.tBounce })),
    coverage: makeCoverageClip(outDir),
    portrait: makePortraitClip(outDir),
  };
  writeFileSync(join(outDir, 'truth-stroke.json'), JSON.stringify(truth, null, 2));
  return { y4m, webm, truth };
}

// A still court from serve spot A (1.5 m behind the baseline) aimed at the
// back court: the corners are all in the picture, but it reaches only 0.3 m
// past the baseline. As WebM, for the file mode; the truth is the corners and
// the coverage the pipeline computes from them.
const COVER_CAM = { pos: [6.5, 25.3, 2.5], target: [2.0, 21.5, -0.2] };
function makeCoverageClip(outDir) {
  const cam = makeCamera({ ...COVER_CAM, W, H, hfov: 66 });
  const fr = new FrameRenderer(cam, renderBackground(cam), { seed: 12, chroma: false });
  const y4m = join(outDir, 'coverage.y4m');
  const full = { x: 0, y: 0, w: W, h: H };
  writeY4M(y4m, Math.round(1.5 * FPS), () => fr.render(full, []));
  const webm = toWebM(y4m, join(outDir, 'coverage.webm'));
  unlinkSync(y4m); // (a browser plays only the WebM)
  const corners = strokeCorners(cam);
  const pipe = new Pipeline({ mode: 'stroke' });
  const cov = pipe.setCalibration(corners, W, H, { cameraEnd: 'back' }).coverage;
  return { webm: webm ? 'coverage.webm' : null, camera: COVER_CAM, corners, ...cov };
}

// A still from the stroke spot through a phone held upright: the same 1x
// lens, 66 degrees across the picture held sideways, is about 40 degrees
// across it upright, and the back court does not fit. As WebM, for the file
// mode; the truth is the corners as projected (not all in the picture) and
// why the pipeline refuses them.
const PORTRAIT = { W: 540, H: 960, hfov: (2 * Math.atan(Math.tan((33 * Math.PI) / 180) * (540 / 960)) * 180) / Math.PI };
function makePortraitClip(outDir) {
  const cam = makeCamera({ ...STROKE_CAM, W: PORTRAIT.W, H: PORTRAIT.H, hfov: PORTRAIT.hfov });
  const fr = new FrameRenderer(cam, renderBackground(cam), { seed: 13, chroma: false });
  const y4m = join(outDir, 'portrait.y4m');
  const full = { x: 0, y: 0, w: PORTRAIT.W, h: PORTRAIT.H };
  writeY4M(y4m, Math.round(1.5 * FPS), () => fr.render(full, []), [PORTRAIT.W, PORTRAIT.H]);
  const webm = toWebM(y4m, join(outDir, 'portrait.webm'));
  unlinkSync(y4m); // (a browser plays only the WebM)
  const corners = strokeCorners(cam);
  let refused = null;
  try {
    new Pipeline({ mode: 'stroke' }).setCalibration(corners, PORTRAIT.W, PORTRAIT.H, { cameraEnd: 'back' });
  } catch (err) {
    refused = err.code || err.message;
  }
  return { webm: webm ? 'portrait.webm' : null, camera: { ...STROKE_CAM, hfov: PORTRAIT.hfov }, W: PORTRAIT.W, H: PORTRAIT.H, corners, refused };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = process.argv[2] || new URL('./out/', import.meta.url).pathname;
  const r = makeVideo(out);
  console.log(`wrote ${r.y4m}${r.webm ? ' and ' + r.webm : ''} (${r.truth.frames} frames)`);
  for (const s of r.truth.serves) console.log(`  t=${s.tBounce.toFixed(2)}s (${s.u.toFixed(2)}, ${s.v.toFixed(2)}) ${s.in ? 'IN' : 'OUT'}`);
  const st = makeStrokeVideo(out);
  console.log(`wrote ${st.y4m}${st.webm ? ' and ' + st.webm : ''} (${st.truth.frames} frames)`);
  for (const s of st.truth.strokes) console.log(`  t=${s.tBounce.toFixed(2)}s (${s.u.toFixed(2)}, ${s.v.toFixed(2)}) ${s.shot}, ${s.kmh} km/h ${s.in ? 'IN' : 'OUT'}  "${s.phrase}"`);
  const cv = st.truth.coverage;
  console.log(`wrote ${cv.webm ? join(out, cv.webm) : '(no WebM: ffmpeg missing)'}: sees ${cv.behind.toFixed(2)} m past the baseline, ${(cv.frac * 100).toFixed(0)}% of the view zone`);
  const pt = st.truth.portrait;
  console.log(`wrote ${pt.webm ? join(out, pt.webm) : '(no WebM: ffmpeg missing)'}: ${pt.W}x${pt.H}, ${pt.camera.hfov.toFixed(1)} degrees across, corners refused: ${pt.refused || 'no'}`);
  if (!existsSync(out)) process.exit(1);
}

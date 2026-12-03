// Replays a video file through the pipeline frame by frame, as the app's
// file mode does, and logs what the night path sees: for tuning on real
// footage (the player's night video).
//
//   node test/replay.js <video> --calib <taps.json> [--night on|auto|off] [--exposure s]
//        [--max-pixels 520000] [--log frames.jsonl] [--overlay out.webm|out.mp4|out.y4m]
//        [--from s] [--to s] [--quiet]
//   node test/replay.js --selftest [--dir outDir] [--keep]
//        makes a short night clip in the simulator (streaks at 1/100 s with a
//        flicker residue, the night palette, a warm cast, more noise), with its
//        taps and truth, replays it with night 'on' and 'auto' and checks the
//        calls (default dir test/out/replay; the clip is deleted afterwards
//        unless --keep, the logs and an overlay video stay)
//
// taps.json: { "corners": [[x, y], ...4] (frame px, in the mode's tap order),
//   "mode": "serve" | "stroke", "lines": "singles" | "doubles", "cameraEnd": "back" | "net",
//   "frame": [W, H] (the size the corners were tapped at; scaled to the video's size) }
//
// ffmpeg decodes the frames (RGBA, each at the file's own timestamp: none
// dropped or repeated), the watched region is cut out and scaled to the
// processing size (bilinear, like the app's canvas), and the frame goes to
// pipe.process with its timestamp ({ trusted: true }).
// The log has one JSON line per frame: t; night, why, setting; noise and
// flicker; exposure in use (and where from) and the frames' estimate;
// candidates [{ x, y, len, wid }] (full px); ink-rejected and skipped so
// far; tracks followed; events (calls and 놓쳤어요) with where and why.
// At the end: a summary of the calls, the 놓쳤어요 and the night path.
//
// Compressed video (a phone's recording, a WebM) is what to look at first:
// the encoder smooths the camera's noise, so the night detector's noise
// (the MAD of its feature) reads low, while the encoder's block artifacts,
// which change from frame to frame, have a heavy tail and pass the seed
// threshold all over the region. The UI's night stroke clip (make-video.js:
// 1/120 s, 100 Hz flicker bands, noise 5) gives 6 calls and no 놓쳤어요 as
// y4m, but as an 8 Mbit/s VP8 WebM noise 1.6 instead of 4.7, 12.8 candidates
// a frame instead of 1.1, and 23 (auto) to 51 (on) false 놓쳤어요: the 99.5 %
// point of |feature - median| lies at 5.2 noise sigmas there, at 2.9 in the
// y4m (2.8 for gaussian noise). Taking the noise from that tail as well
// (sigma at least the 99.9 % point / 3.29) gave 6 calls and no 놓쳤어요 on
// this clip with night 'on' (and on the serve clip), but it would rise just
// the same whenever a large moving object
// (a player inside the watched region) covers 0.1 % of it, which the sim
// does not have: left for tuning on the player's footage. (The live camera
// stream is not compressed.)

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Pipeline } from '../src/pipeline.js';

const args = process.argv.slice(2);
const flag = (k) => args.includes(k);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };

// ---- video in and out ----------------------------------------------------------

export function probe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate', '-of', 'json', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffprobe failed on ${file}: ${r.stderr}`);
  const st = JSON.parse(r.stdout).streams[0];
  const f = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', file], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (f.status !== 0) throw new Error(`ffprobe failed on ${file}: ${f.stderr}`);
  const times = f.stdout.split('\n').map((x) => parseFloat(x)).filter(Number.isFinite);
  const [a, b] = (st.avg_frame_rate || '30/1').split('/').map(Number);
  return { W: st.width, H: st.height, fps: b ? a / b : a, times };
}

// Calls onFrame(rgba, k) for every frame of the file, in order; resolves when done.
export function decode(file, W, H, onFrame) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { stdio: ['ignore', 'pipe', 'inherit'] });
    const size = W * H * 4;
    let buf = Buffer.alloc(0), k = 0;
    p.stdout.on('data', (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= size) {
        onFrame(new Uint8ClampedArray(buf.buffer.slice(buf.byteOffset, buf.byteOffset + size)), k++);
        buf = buf.subarray(size);
      }
    });
    p.on('close', (code) => (code === 0 ? resolve(k) : reject(new Error(`ffmpeg exited ${code}`))));
  });
}

// An encoder fed RGBA frames: .write(rgba), .end() -> Promise.
export function encoder(file, W, H, fps) {
  const ext = path.extname(file).toLowerCase();
  const out = ext === '.y4m' ? ['-f', 'yuv4mpegpipe', '-pix_fmt', 'yuv420p'] : ext === '.webm' ? ['-c:v', 'libvpx', '-b:v', '4M', '-pix_fmt', 'yuv420p'] : ['-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p'];
  const p = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(fps), '-i', '-', ...out, file], { stdio: ['pipe', 'inherit', 'inherit'] });
  return {
    write: (rgba) => new Promise((res) => (p.stdin.write(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength)) ? res() : p.stdin.once('drain', res))),
    end: () => new Promise((res) => { p.on('close', res); p.stdin.end(); }),
  };
}

// The region of a W x H frame (RGBA) scaled to dw x dh, bilinear.
export function cutOut(src, W, roi, dw, dh) {
  const out = new Uint8ClampedArray(dw * dh * 4), kx = roi.w / dw, ky = roi.h / dh;
  for (let y = 0; y < dh; y++) {
    const fy = Math.min(roi.h - 1.001, Math.max(0, (y + 0.5) * ky - 0.5)), y0 = Math.floor(fy), wy = fy - y0;
    for (let x = 0; x < dw; x++) {
      const fx = Math.min(roi.w - 1.001, Math.max(0, (x + 0.5) * kx - 0.5)), x0 = Math.floor(fx), wx = fx - x0;
      const a = ((roi.y + y0) * W + roi.x + x0) * 4, d = a + W * 4, o = (y * dw + x) * 4;
      for (let c = 0; c < 3; c++) out[o + c] = (src[a + c] * (1 - wx) + src[a + 4 + c] * wx) * (1 - wy) + (src[d + c] * (1 - wx) + src[d + 4 + c] * wx) * wy;
      out[o + 3] = 255;
    }
  }
  return out;
}

// ---- drawing the overlay ----------------------------------------------------------

function put(img, W, H, x, y, c) {
  x = Math.round(x); y = Math.round(y);
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  img[i] = c[0]; img[i + 1] = c[1]; img[i + 2] = c[2];
}
function seg(img, W, H, x0, y0, x1, y1, c) {
  const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
  for (let i = 0; i <= n; i++) put(img, W, H, x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n, c);
}
function ring(img, W, H, x, y, r, c) {
  for (let a = 0; a < 64; a++) put(img, W, H, x + r * Math.cos(a * Math.PI / 32), y + r * Math.sin(a * Math.PI / 32), c);
}

// The frame with the region, the candidates (streaks as segments), the
// tracks and this frame's events drawn on it.
function overlay(rgba, W, H, pipe, res, marks) {
  const img = Uint8ClampedArray.from(rgba), r = pipe.calib.roi;
  const night = pipe.light.night;
  for (const [x0, y0, x1, y1] of [[r.x, r.y, r.x + r.w, r.y], [r.x + r.w, r.y, r.x + r.w, r.y + r.h], [r.x + r.w, r.y + r.h, r.x, r.y + r.h], [r.x, r.y + r.h, r.x, r.y]]) {
    seg(img, W, H, x0, y0, x1, y1, night ? [90, 90, 255] : [200, 200, 200]);
  }
  for (const tr of pipe.tracker.tracks) {
    const P = tr.pts;
    for (let i = 1; i < P.length; i++) seg(img, W, H, P[i - 1].x, P[i - 1].y, P[i].x, P[i].y, [255, 160, 0]);
  }
  for (const c of res.cands) {
    if (c.streak) seg(img, W, H, c.streak.x0, c.streak.y0, c.streak.x1, c.streak.y1, [0, 255, 0]);
    else ring(img, W, H, c.x, c.y, 4, [0, 255, 0]);
  }
  for (const m of marks) ring(img, W, H, m.x, m.y, m.type === 'bounce' ? 10 : 16, m.type === 'bounce' ? (m.in ? [0, 255, 255] : [255, 0, 0]) : [255, 0, 255]);
  return img;
}

// ---- replay ---------------------------------------------------------------------------

// Replays `file` with taps `calib` (taps.json contents). opts: night,
// exposure, maxPixels, log (path), overlay (path), from, to, quiet.
// Returns { frames, events, light, summary }.
export async function replay(file, calib, { night = 'on', exposure = null, maxPixels = null, log = null, overlay: ovPath = null, from = -Infinity, to = Infinity, quiet = false } = {}) {
  const { W, H, fps, times } = probe(file);
  const kx = calib.frame ? W / calib.frame[0] : 1, ky = calib.frame ? H / calib.frame[1] : 1;
  const pipe = new Pipeline({ mode: calib.mode || 'serve', ...(calib.lines ? { lines: calib.lines } : {}), night, ...(maxPixels ? { maxPixels } : {}) });
  pipe.setCalibration(calib.corners.map(([x, y]) => [x * kx, y * ky]), W, H, { cameraEnd: calib.cameraEnd || 'back' });
  if (exposure) pipe.setExposure(exposure, { from: 'camera', at: 0 });
  const roi = pipe.calib.roi;
  const logFd = log ? fs.openSync(log, 'w') : null;
  const enc = ovPath ? encoder(ovPath, W, H, fps) : null;
  const events = [], marks = [];
  let frames = 0, pending = Promise.resolve();
  await decode(file, W, H, (rgba, k) => {
    const t = times[k] ?? k / fps;
    if (t < from || t > to) return;
    frames++;
    const res = pipe.process(t, cutOut(rgba, W, roi, roi.outW, roi.outH), roi.outW, roi.outH, { trusted: true });
    const L = pipe.light;
    for (const e of res.events) {
      events.push(e);
      if (!quiet) console.log(`${t.toFixed(3)}s ${e.type === 'bounce' ? `call ${e.call.in ? 'IN' : 'OUT'} at (${e.court.u.toFixed(2)}, ${e.court.v.toFixed(2)}) m${e.night ? `, night, ${e.streaks} streaks, ${(e.exposure * 1000).toFixed(1)} ms` : ''}` : `놓쳤어요 (${e.why})${e.night ? ', night' : ''}`}`);
      if (e.type === 'bounce') marks.push({ type: 'bounce', x: e.x, y: e.y, in: e.call.in, until: t + 1 });
      else marks.push({ type: 'unsure', x: roi.x + roi.w / 2, y: roi.y + roi.h / 2, until: t + 1 });
    }
    if (res.light && !quiet) console.log(`${t.toFixed(3)}s night path ${res.light.night ? 'on' : 'off'} (${res.light.why})`);
    if (logFd !== null) {
      fs.writeSync(logFd, JSON.stringify({
        t: +t.toFixed(4), setting: L.setting, night: L.night, why: L.why, noise: L.noise === null ? null : +L.noise.toFixed(2),
        flicker: L.flicker && { level: +L.flicker.level.toFixed(4), bands: L.flicker.bands },
        exposure: L.exposure, exposureFrom: L.exposureFrom, estimate: L.estimate,
        cands: res.cands.map((c) => ({ x: +c.x.toFixed(1), y: +c.y.toFixed(1), ...(c.streak ? { len: +c.streak.len.toFixed(1), wid: +c.streak.wid.toFixed(1), bent: c.streak.bent } : { area: c.area }) })),
        rejectedInk: L.stats.rejectedInk, skipped: pipe.stats.skipped, tracks: pipe.tracker.tracks.length,
        events: res.events.map((e) => (e.type === 'bounce' ? { type: e.type, t: e.t, u: e.court.u, v: e.court.v, in: e.call.in, method: e.method, night: !!e.night, streaks: e.streaks } : { type: e.type, t: e.t, why: e.why, night: !!e.night })),
      }) + '\n');
    }
    if (enc) {
      const live = marks.filter((m) => m.until > t);
      const img = overlay(rgba, W, H, pipe, res, live);
      pending = pending.then(() => enc.write(img));
    }
  });
  await pending;
  if (enc) await enc.end();
  if (logFd !== null) fs.closeSync(logFd);
  const calls = events.filter((e) => e.type === 'bounce'), unsure = events.filter((e) => e.type === 'unsure');
  const L = pipe.light;
  const summary = `${frames} frames: ${calls.length} calls (${calls.filter((e) => e.night).length} on the night path), ${unsure.length} 놓쳤어요 | ` +
    `night ${L.night ? 'on' : 'off'} (${L.setting}, why ${L.why}) exposure ${L.exposure === null ? '-' : `${(L.exposure * 1000).toFixed(2)} ms (${L.exposureFrom})`} ` +
    `estimate ${L.estimate.exposure === null ? '-' : `${(L.estimate.exposure * 1000).toFixed(2)} ms${L.estimate.sure ? ' sure' : ''}`} noise ${L.noise === null ? '-' : L.noise.toFixed(2)} ` +
    `flicker ${L.flicker ? `${(100 * L.flicker.level).toFixed(1)}%` : '-'} | night detector: ${L.stats.candidates} candidates, ${L.stats.rejectedInk} rejected for ink, ${L.stats.skipped} frames skipped`;
  return { frames, events, light: { ...L }, summary };
}

// ---- self test: a night clip from the simulator ----------------------------------------

async function selftest(dir) {
  const sim = await import('./sim.js');
  const acc = await import('./accuracy.js');
  const { CORNERS } = await import('../src/court.js');
  fs.mkdirSync(dir, { recursive: true });
  const W = 960, H = 540, FPS = 30, E = 1 / 100, SLOT = 3.5, LEAD = 0.8;
  const cam = sim.makeCamera({ pos: acc.CONFIGS.A25.pos, target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  sim.setLighting('night');
  const bg = sim.renderBackground(cam);
  sim.setLighting('day');
  const fr = new sim.FrameRenderer(cam, bg, { seed: 5, noise: 4, light: { depth: 0.5, hz: 120, readout: 0.02, exposure: E }, tint: [1.05, 1.0, 0.85] });
  const serves = acc.makeServes(5, 41);
  const nFrames = Math.round((0.5 + serves.length * SLOT) * FPS);
  const truth = serves.map((s, i) => ({ t: 0.5 + i * SLOT + LEAD, u: s.u, v: s.v, in: sim.markGap(s.traj.contact) <= 0 }));
  const clip = path.join(dir, 'night-serves.y4m');
  const enc = encoder(clip, W, H, FPS);
  for (let k = 0; k < nFrames; k++) {
    const t = k / FPS, i = Math.floor((t - 0.5) / SLOT);
    let pos = [];
    if (i >= 0 && i < serves.length) {
      const s = serves[i], local = t - truth[i].t + s.traj.contact.t;
      pos = sim.exposurePath(s.traj, local, E, cam);
    }
    await enc.write(fr.render({ x: 0, y: 0, w: W, h: H }, pos, null, t));
  }
  await enc.end();
  const taps = { corners: CORNERS.map((c) => cam.project([...sim.boxToWorld(...c.uv), 0]).slice(0, 2)), mode: 'serve', frame: [W, H] };
  fs.writeFileSync(path.join(dir, 'night-serves.json'), JSON.stringify(taps, null, 1));
  fs.writeFileSync(path.join(dir, 'night-serves-truth.json'), JSON.stringify({ exposure: E, fps: FPS, serves: truth }, null, 1));
  let failed = 0;
  for (const [night, exposure] of [['on', E], ['on', null], ['auto', E]]) {
    const r = await replay(clip, taps, { night, exposure, quiet: true, log: path.join(dir, `night-serves-${night}${exposure ? '-reading' : ''}.jsonl`), overlay: night === 'on' && exposure ? path.join(dir, 'night-serves-overlay.webm') : null });
    const calls = r.events.filter((e) => e.type === 'bounce');
    let ok = 0, wrong = 0;
    for (const s of truth) {
      const c = calls.find((e) => Math.abs(e.t - s.t) < 0.15 && Math.hypot(e.court.u - s.u, e.court.v - s.v) < 0.3);
      if (c) { ok++; if (c.call.in !== s.in) wrong++; }
    }
    const good = ok === truth.length && calls.length === truth.length && wrong === 0;
    if (!good) failed++;
    console.log(`${good ? 'ok  ' : 'FAIL'} replay of a night clip (1/100 s, flicker, night palette, warm cast, noise 4), night '${night}'${exposure ? ' with the reading' : ''}: ` +
      `${ok}/${truth.length} serves called right where they landed (${wrong} in/out wrong), ${calls.length} calls in all\n     ${r.summary}`);
  }
  // (the clip is about 400 MB: kept only when asked)
  if (!flag('--keep')) fs.unlinkSync(clip);
  console.log(failed ? `\n${failed} replay check(s) FAILED` : '\nreplay checks passed');
  process.exit(failed ? 1 : 0);
}

async function main() {
  if (flag('--selftest')) return selftest(opt('--dir', path.join(path.dirname(new URL(import.meta.url).pathname), 'out', 'replay')));
  const file = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && !['--quiet'].includes(args[i - 1])));
  if (!file || !opt('--calib')) {
    console.error('usage: node test/replay.js <video> --calib taps.json [--night on|auto|off] [--exposure s] [--log f.jsonl] [--overlay f.webm]');
    process.exit(2);
  }
  const calib = JSON.parse(fs.readFileSync(opt('--calib'), 'utf8'));
  const exposure = opt('--exposure', null);
  const r = await replay(file, calib, {
    night: opt('--night', 'on'), exposure: exposure === null ? null : exposure.includes('/') ? Number(exposure.split('/')[0]) / Number(exposure.split('/')[1]) : Number(exposure),
    maxPixels: opt('--max-pixels', null) ? Number(opt('--max-pixels')) : null, log: opt('--log', null), overlay: opt('--overlay', null),
    from: Number(opt('--from', -Infinity)), to: Number(opt('--to', Infinity)), quiet: flag('--quiet'),
  });
  console.log(r.summary);
}

if (import.meta.url === `file://${process.argv[1]}`) main();

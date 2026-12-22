// The phone's tilt from its motion sensor (v3.3, toss mode): the level on
// the set-up screen, the reading toss mode passes to its engine, and a
// picture lying on its side.
//
// From `devicemotion`'s accelerationIncludingGravity, which on a tripod at
// rest is the gravity-up vector in the device's axes (x right, y top, z out
// of the screen; flat, screen up, reads z = +9.81). Not `deviceorientation`'s
// beta/gamma: those Euler angles are singular exactly at the tripod pose.
//
// Convention (the engine's contract): pitch > 0 when the camera's optical
// axis points above the horizon (the back camera looks along -z); roll is the
// angle from the picture's up direction to the world's up direction, + toward
// the picture's right. Degrees.

// Every browser on an iPhone or iPad runs on WebKit, which hands on Core
// Motion's gravity: the opposite sign (flat, screen up, reads z = -9.81). An
// iPad calls itself a Mac, but no Mac has a touch screen.
export const isIOS = (nav = globalThis.navigator) => /iP(hone|ad|od)/.test(nav?.userAgent ?? '')
  || (/Mac/.test(nav?.platform ?? '') && nav?.maxTouchPoints > 1);

// g: { x, y, z } (m/s^2); angle: screen.orientation.angle (0, 90, 180, 270);
// ios: the reading comes from an iPhone or iPad. The picture's axes in device
// coordinates: up V = (sin θ, cos θ, 0), right R = (cos θ, -sin θ, 0). null
// without a usable reading (a missing axis, or the phone moving: |g| outside
// 7-12.5 m/s^2).
export function tiltOf(g, angle = 0, ios = false) {
  if (!g || ![g.x, g.y, g.z].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const th = ((Number(angle) || 0) * Math.PI) / 180;
  let n = Math.hypot(g.x, g.y, g.z);
  if (n < 7 || n > 12.5) return null;
  // There a picture that reads upside down has the other sign. (Only there: on
  // Android it is a phone standing on its head. Told by the reading and not by
  // the phone alone, it stays right should WebKit ever follow the standard.)
  if (ios && g.x * Math.sin(th) + g.y * Math.cos(th) < 0) n = -n;
  const u = { x: g.x / n, y: g.y / n, z: g.z / n };
  const up = u.x * Math.sin(th) + u.y * Math.cos(th);
  const right = u.x * Math.cos(th) - u.y * Math.sin(th);
  return {
    pitch: (Math.asin(-u.z) * 180) / Math.PI,
    roll: (Math.atan2(right, up) * 180) / Math.PI,
    // gravity across the picture: the picture lies on its side
    sideways: Math.abs(up) < Math.cos((45 * Math.PI) / 180),
  };
}

export const RING_MS = 1000;   // the mean is over the last second
export const NONE_MS = 1500;   // no valid reading for this long: 'none'

// Watches the sensor while toss mode needs it. mean() is the mean of the
// valid readings of the last second ({ pitch, roll, n, at }, at: Date.now()
// of the newest), or null; state() is what the set-up screen shows.
// `now` (ms, monotonic), `wall` (ms since 1970), `angle` and `ios` can be
// given for tests.
export class LevelWatch {
  constructor({ now = () => performance.now(), wall = () => Date.now(), angle = () => (globalThis.screen?.orientation?.angle ?? globalThis.orientation ?? 0), ios = isIOS() } = {}) {
    this.now = now;
    this.wall = wall;
    this.angle = angle;
    this.ios = ios;
    this.ring = [];
    this.on = false;
    this.since = 0;       // when watching began
    this.lastValid = -Infinity;
    this.target = null;
    this.events = 0;      // devicemotion events seen (for the analysis view)
    this.onMotion = (e) => {
      this.events++;
      this.push(e && e.accelerationIncludingGravity, this.angle());
    };
  }

  // Listens on `target` (window). Asking for permission is the caller's
  // (it needs the tap's gesture, and its answer is not waited for).
  start(target = globalThis) {
    if (this.on) return;
    this.on = true;
    this.ring = [];
    this.since = this.now();
    this.lastValid = -Infinity;
    this.target = target;
    target?.addEventListener?.('devicemotion', this.onMotion);
  }

  stop() {
    if (!this.on) return;
    this.on = false;
    this.target?.removeEventListener?.('devicemotion', this.onMotion);
    this.target = null;
  }

  // One reading (also from tests): kept when valid.
  push(g, angle = 0) {
    const t = tiltOf(g, angle, this.ios);
    const at = this.now();
    if (!t) return null;
    this.lastValid = at;
    this.ring.push({ at, wall: this.wall(), ...t });
    while (this.ring.length && this.ring[0].at < at - RING_MS) this.ring.shift();
    return t;
  }

  _recent() {
    const now = this.now();
    while (this.ring.length && this.ring[0].at < now - RING_MS) this.ring.shift();
    return this.ring;
  }

  mean() {
    const r = this._recent();
    if (!r.length) return null;
    let p = 0, q = 0;
    for (const x of r) { p += x.pitch; q += x.roll; }
    return { pitch: p / r.length, roll: q / r.length, n: r.length, at: r[r.length - 1].wall };
  }

  // { status: 'ok' | 'wait' | 'none' | 'off', pitch, roll, n, sideways }
  state() {
    if (!this.on) return { status: 'off', pitch: null, roll: null, n: 0, sideways: false };
    const m = this.mean();
    if (m) return { status: 'ok', pitch: m.pitch, roll: m.roll, n: m.n, sideways: this.ring[this.ring.length - 1].sideways };
    const quiet = this.now() - Math.max(this.since, Number.isFinite(this.lastValid) ? this.lastValid : -Infinity);
    return { status: quiet >= NONE_MS ? 'none' : 'wait', pitch: null, roll: null, n: 0, sideways: false };
  }
}

// The bump check while judging: a change of more than 1 degree in pitch or
// roll from the reference, held for 2 s, is a bump (once per bump). The
// reference is the set-up's reading, or the first reading after it when it
// had none; after a bump, the reading that completed its 2 s hold.
// step(m, t): m the mean reading (or null), t ms; returns true on a bump.
export const BUMP_DEG = 1, BUMP_HOLD_MS = 2000;
export class BumpWatch {
  constructor(ref = null) { this.reset(ref); }
  reset(ref = null) {
    this.ref = ref ? { pitch: ref.pitch, roll: ref.roll } : null;
    this.off = null; // when the reading first left the reference
  }
  step(m, t) {
    if (!m) { this.off = null; return false; }
    if (!this.ref) { this.ref = { pitch: m.pitch, roll: m.roll }; return false; }
    const d = Math.max(Math.abs(m.pitch - this.ref.pitch), Math.abs(m.roll - this.ref.roll));
    if (d <= BUMP_DEG) { this.off = null; return false; }
    if (this.off === null) { this.off = t; return false; }
    if (t - this.off < BUMP_HOLD_MS) return false;
    this.ref = { pitch: m.pitch, roll: m.roll };
    this.off = null;
    return true;
  }
}

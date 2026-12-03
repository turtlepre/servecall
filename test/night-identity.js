// For the identity checks of the night machinery: preloaded with
//   SERVECALL_NIGHT=auto [SERVECALL_EXPOSURE=0.001] node --import ./test/night-identity.js test/<harness>.js ...
// every Pipeline any harness makes gets that night setting and (with
// SERVECALL_EXPOSURE, seconds) that camera reading before it is first used,
// as the app's pipeline does. A daytime harness must then print exactly what
// it prints without it (pipeline.js: 'auto' only reads while the day path
// runs). Also works for scripts outside test/ that import src/pipeline.js
// from this tree (the event fingerprint).
import { Pipeline } from '../src/pipeline.js';

const setting = process.env.SERVECALL_NIGHT || 'auto';
const exposure = process.env.SERVECALL_EXPOSURE ? Number(process.env.SERVECALL_EXPOSURE) : null;
const done = new WeakSet();
const prepare = (pipe) => {
  if (done.has(pipe)) return;
  done.add(pipe);
  pipe.setNight(setting);
  if (exposure) pipe.setExposure(exposure, { from: 'camera', at: 0 });
};
for (const name of ['setCalibration', 'setMode', 'setMaxPixels', 'process']) {
  const orig = Pipeline.prototype[name];
  Pipeline.prototype[name] = function (...args) {
    prepare(this);
    return orig.apply(this, args);
  };
}
// (a summary at the end, on stderr: how many pipelines, and whether any of
// them ever took the night path)
const all = [];
const origNight = Pipeline.prototype.setNight;
Pipeline.prototype.setNight = function (...args) {
  if (!all.includes(this)) all.push(this);
  return origNight.apply(this, args);
};
process.on('exit', () => {
  const used = all.filter((p) => p.light.night || p.light.changedAt !== null).length;
  process.stderr.write(`night-identity: ${all.length} pipelines on '${setting}'${exposure ? ` with a reading of ${exposure} s` : ''}, ${used} took the night path\n`);
});

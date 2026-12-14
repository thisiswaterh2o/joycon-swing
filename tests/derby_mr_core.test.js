// Run with: node --test tests/derby_mr_core.test.js
const test = require('node:test');
const assert = require('node:assert');
const C = require('../derby_mr_core.js');

// A right-handed swing turning at `omega` rad/s that squares up at the plate
// when the pitch gets there. `under` is how far below the ball it passes (ft).
// Frames land at whatever phase `phase` (0..1) says, as they would on a headset.
function swingAt(presetName, { omega = 35, under = 0.06, lateMs = 0, fps = 90, phase = 0, hands = 5 } = {}) {
  const preset = C.PRESETS[presetName];
  const target = { x: 0, y: 2.5, z: C.PLATE_Z };
  const plan = C.simulatePitch(target, preset.speed, () => 0.5);
  const pose = t => {
    const tau = t - plan.flightSec - lateMs / 1000;
    const th = Math.max(-2, Math.min(1.5, omega * tau));
    const zMove = Math.max(-1, Math.min(1, hands * 3.28 * tau));
    return {
      p: { x: -1.75, y: target.y - under, z: C.PLATE_Z - zMove },
      d: { x: Math.cos(th), y: 0, z: -Math.sin(th) }
    };
  };
  const dt = 1 / fps;
  let closest = { gap: Infinity };
  for (let t = plan.flightSec - 0.3 + phase * dt; t < plan.flightSec + 0.2; t += dt) {
    const a = C.sampleAt(plan.points, t), b = C.sampleAt(plan.points, t + dt);
    const sweep = C.sweepContact(pose(t), pose(t + dt), a, b, preset.assist);
    if (sweep.closest.gap < closest.gap) closest = sweep.closest;
    if (sweep.hit) {
      const v = { x: (b.x - a.x) * C.M_PER_FT / dt, y: (b.y - a.y) * C.M_PER_FT / dt, z: (b.z - a.z) * C.M_PER_FT / dt };
      const launch = C.resolveContact(sweep.hit, pose(t), pose(t + dt), v, dt, preset.power);
      if (launch) return { launch, hit: C.simulateHit(launch, sweep.hit.ball) };
    }
  }
  return { launch: null, closest };
}

test('every pitch crosses the plate where it was aimed', () => {
  for (const name of C.PRESET_ORDER) for (const zone of C.ZONES) for (const body of [0.65, 1, 1.15]) {
    const target = C.zoneTarget(zone, body);
    const plan = C.simulatePitch(target, C.PRESETS[name].speed);
    const p = C.sampleAt(plan.points, plan.flightSec);
    assert.ok(Math.hypot(p.x - target.x, p.y - target.y) < 0.02, `${name} missed: ${JSON.stringify({ p, target })}`);
  }
});

test('a squared-up hard swing is hit hard, fair and forward at every speed', () => {
  for (const name of C.PRESET_ORDER) {
    const r = swingAt(name);
    assert.ok(r.launch, `${name}: no contact`);
    assert.ok(r.launch.mph > 75 && r.launch.mph < 135, `${name}: ${r.launch.mph} mph`);
    assert.ok(Math.abs(r.launch.sprayDeg) < 45, `${name}: spray ${r.launch.sprayDeg}`);
  }
});

test('contact never tunnels between frames, whatever the frame timing', () => {
  for (const fps of [72, 90, 120]) for (let i = 0; i < 20; i++) {
    assert.ok(swingAt('hard', { fps, phase: i / 20, omega: 42 }).launch, `fps ${fps} phase ${i}`);
  }
});

test('result does not depend much on frame rate or phase', () => {
  const speeds = [];
  for (const fps of [72, 90, 120]) for (let i = 0; i < 10; i++) speeds.push(swingAt('medium', { fps, phase: i / 10 }).launch.mph);
  assert.ok(Math.max(...speeds) - Math.min(...speeds) < 8, `spread ${Math.min(...speeds)}..${Math.max(...speeds)}`);
});

test('swinging under lifts the ball with backspin, over drives it down', () => {
  const under = swingAt('medium', { under: 0.12 }).launch, over = swingAt('medium', { under: -0.12 }).launch;
  assert.ok(under.launchDeg > 15 && under.backspinRpm > 500, JSON.stringify(under));
  assert.ok(over.launchDeg < 0 && over.backspinRpm < 0, JSON.stringify(over));
});

test('early pulls, late goes the other way', () => {
  const early = swingAt('easy', { lateMs: -12 }).launch, late = swingAt('easy', { lateMs: 12 }).launch;
  assert.ok(early.sprayDeg < late.sprayDeg, `${early.sprayDeg} vs ${late.sprayDeg}`);
});

test('a harder swing gives more exit speed, and a full one can leave the park', () => {
  const soft = swingAt('medium', { omega: 14, hands: 1 }).launch, hard = swingAt('medium', { omega: 42 }).launch;
  assert.ok(hard.mph > soft.mph + 20, `${soft.mph} vs ${hard.mph}`);
  const best = [0.04, 0.08, 0.12, 0.16].map(under => swingAt('medium', { omega: 42, under }).hit);
  assert.ok(best.some(h => h.clearsWall), best.map(h => `${h.label} ${h.carryFt}`).join(', '));
});

test('a badly timed or badly aimed swing misses, with usable advice', () => {
  const early = swingAt('medium', { lateMs: -150 });
  assert.equal(early.launch, null);
  const low = swingAt('hard', { under: 0.5 });
  assert.equal(low.launch, null);
  assert.match(C.missAdvice(low.closest, 10), /in under it/);
  assert.match(C.missAdvice(low.closest, -90), /90 ms early/);
});

test('holding the bat still is a bunt, not a rocket', () => {
  const r = swingAt('medium', { omega: 0, hands: 0, under: 0 });
  assert.ok(r.launch && r.launch.mph < 30, JSON.stringify(r.launch));
});

test('a tracking glitch cannot launch an impossible hit', () => {
  for (const name of C.PRESET_ORDER) {
    const r = swingAt(name, { omega: 300, phase: 0.5, hands: 60 });
    if (r.launch) assert.ok(r.launch.mph < 135, `${name}: ${r.launch.mph} mph`);
  }
});

test('foul balls never count as home runs', () => {
  const from = { x: 0, y: 3, z: 1.5 };
  assert.equal(C.simulateHit({ mph: 115, launchDeg: 28, sprayDeg: 0, backspinRpm: 2200 }, from).label, 'Home run');
  const foul = C.simulateHit({ mph: 115, launchDeg: 28, sprayDeg: 50, backspinRpm: 2200 }, from);
  assert.equal(foul.label, 'Foul ball');
  assert.equal(foul.clearsWall, false);
});

test('Joy-Con scoring respects the timing window', () => {
  const center = C.ZONES[4];
  assert.equal(C.scoreJoyconSwing(95, 2000, C.PRESETS.medium, center), null);
  assert.ok(C.scoreJoyconSwing(5, 2000, C.PRESETS.medium, center).mph > 90);
});

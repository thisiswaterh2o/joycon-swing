/* Physics and scoring for the mixed-reality derby. No DOM, no three.js, so it
   runs in Node too (see tests/derby_mr_core.test.js).

   Coordinates match derby_ui.html: feet, x right, y up, outfield toward -z,
   the pitch travelling toward +z. Velocities inside the solver are m/s.

   The pitch solver and batted-ball flight are the ones from derby_ui.html.
   New here: the bat is a tracked object, so contact comes from sweeping the
   bat against the ball instead of from swing timing. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DerbyCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FT_PER_M = 3.28084, M_PER_FT = 0.3048, MPH = 0.44704;

  /* speed: pitch mph. window: timing window (ms) for Joy-Con scoring.
     assist: multiplies the bat + ball contact radius. power: multiplies bat
     speed, since a 150 g controller is not swung like a 900 g bat. */
  var PRESETS = {
    lob:    { label: 'Lob',    speed: 40, window: 260, assist: 2.2, power: 1.7 },
    easy:   { label: 'Easy',   speed: 55, window: 220, assist: 1.9, power: 1.65 },
    medium: { label: 'Medium', speed: 75, window: 140, assist: 1.5, power: 1.5 },
    hard:   { label: 'Hard',   speed: 95, window: 80,  assist: 1.0, power: 1.45 }
  };
  var PRESET_ORDER = ['lob', 'easy', 'medium', 'hard'];

  var PLATE_Z = 1.5;
  var RELEASE = { x: -1.6, y: 5.8, z: -54 };
  var BALL_RADIUS_FT = 0.121;

  var ZONE_W = 1.66, ZONE_BOTTOM = 1.60, ZONE_TOP = 3.42;
  var CELL_W = ZONE_W / 3, CELL_H = (ZONE_TOP - ZONE_BOTTOM) / 3;
  var ZONES = [];
  for (var row = 0; row < 3; row++) {
    for (var col = 0; col < 3; col++) {
      var edges = (row !== 1 ? 1 : 0) + (col !== 1 ? 1 : 0);
      ZONES.push({ row: row, col: col, tier: ['center', 'edge', 'corner'][edges], windowMult: [1.3, 1.0, 0.65][edges] });
    }
  }
  /* bodyScale fits the strike zone to the player's height. */
  function zoneCenter(zone, bodyScale) {
    return {
      x: (zone.col - 1) * CELL_W,
      y: ((ZONE_TOP + ZONE_BOTTOM) / 2 + (1 - zone.row) * CELL_H) * (bodyScale || 1),
      z: PLATE_Z
    };
  }
  function zoneTarget(zone, bodyScale, rng) {
    rng = rng || Math.random;
    var c = zoneCenter(zone, bodyScale);
    return { x: c.x + (rng() - 0.5) * CELL_W * 0.72, y: c.y + (rng() - 0.5) * CELL_H * 0.72, z: PLATE_Z };
  }

  /* ---- Vectors ---- */
  function add(a, b, k) { k = k === undefined ? 1 : k; return { x: a.x + b.x * k, y: a.y + b.y * k, z: a.z + b.z * k }; }
  function sub(a, b) { return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }; }
  function dot(a, b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
  function cross(a, b) { return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x }; }
  function scale(a, k) { return { x: a.x * k, y: a.y * k, z: a.z * k }; }
  function len(a) { return Math.sqrt(dot(a, a)); }
  function lerp(a, b, u) { return add(a, sub(b, a), u); }
  function unit(a) { var l = len(a) || 1; return scale(a, 1 / l); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /* ---- Flight ---- */
  var GRAVITY = 9.81, AIR_DENSITY = 1.225, BALL_MASS = 0.145, BALL_R = 0.0369;
  var BALL_AREA = Math.PI * BALL_R * BALL_R, DRAG_CD = 0.40, DT = 0.01;

  function airStep(pos, vel, omega) {
    var speed = Math.max(0.005, len(vel));
    var drag = 0.5 * AIR_DENSITY * DRAG_CD * BALL_AREA * speed / BALL_MASS;
    var spin = BALL_R * omega / speed;
    var cl = spin > 0 ? 1 / (2 + 1 / spin) : 0;
    var lift = 0.5 * AIR_DENSITY * cl * BALL_AREA * speed * speed / BALL_MASS * 0.55;
    vel.x -= drag * vel.x * DT;
    vel.y += (-drag * vel.y - GRAVITY + lift) * DT;
    vel.z -= drag * vel.z * DT;
    pos.x += vel.x * DT; pos.y += vel.y * DT; pos.z += vel.z * DT;
  }

  function integratePitch(dir, speedMph, spinRpm) {
    var vel = scale(unit(dir), speedMph * MPH);
    var pos = scale(RELEASE, M_PER_FT);
    var omega = spinRpm * Math.PI / 30;
    var points = [{ x: RELEASE.x, y: RELEASE.y, z: RELEASE.z }];
    var crossing = null;
    for (var i = 0; i < 900; i++) {
      var prev = points[points.length - 1];
      airStep(pos, vel, omega);
      var cur = scale(pos, FT_PER_M);
      points.push(cur);
      if (!crossing && prev.z < PLATE_Z && cur.z >= PLATE_Z) {
        var f = (PLATE_Z - prev.z) / (cur.z - prev.z);
        crossing = lerp(prev, cur, f);
        crossing.t = (i + f) * DT;
      }
      if (cur.z > PLATE_Z + 14 || cur.y < 0) break;
    }
    return { points: points, crossing: crossing };
  }

  /* Aim, throw, see where it crosses the plate, correct, repeat. */
  function simulatePitch(target, speedMph, rng) {
    var spinRpm = 2100 + (rng || Math.random)() * 350;
    var dist = PLATE_Z - RELEASE.z;
    var t = dist / (speedMph * 1.46667);
    var aim = { x: target.x, y: target.y + 0.5 * 32.174 * t * t * 0.72 };
    var sim = null;
    for (var k = 0; k < 14; k++) {
      sim = integratePitch({ x: aim.x - RELEASE.x, y: aim.y - RELEASE.y, z: dist }, speedMph, spinRpm);
      if (!sim.crossing) { aim.y += 2; continue; }
      var ex = target.x - sim.crossing.x, ey = target.y - sim.crossing.y;
      if (Math.abs(ex) < 0.005 && Math.abs(ey) < 0.005) break;
      aim.x += ex; aim.y += ey;
    }
    return { points: sim.points, flightSec: sim.crossing ? sim.crossing.t : t };
  }

  /* Points are evenly spaced DT apart, so sampling is an index, not a search. */
  function sampleAt(points, tSec) {
    var i = clamp(tSec / DT, 0, points.length - 1);
    var a = Math.floor(i), b = Math.min(points.length - 1, a + 1);
    return lerp(points[a], points[b], i - a);
  }

  /* ---- Batted ball ---- */
  var WALL_HEIGHT = 8, WALL_ANGLE = 45;
  function wallDistance(angleDeg) {
    var t = clamp(angleDeg / WALL_ANGLE, -1, 1);
    return 330 + 70 * (1 - Math.pow(Math.abs(t), 1.8));
  }

  /* launch: { mph, launchDeg, sprayDeg, backspinRpm }. Points are absolute
     field positions starting at `from`. */
  function simulateHit(launch, from) {
    var v0 = launch.mph * MPH;
    var th = launch.launchDeg * Math.PI / 180, ph = launch.sprayDeg * Math.PI / 180;
    var vel = { x: v0 * Math.cos(th) * Math.sin(ph), y: v0 * Math.sin(th), z: -v0 * Math.cos(th) * Math.cos(ph) };
    var pos = { x: 0, y: from.y * M_PER_FT, z: 0 };
    var omega = launch.backspinRpm * Math.PI / 30;
    var points = [{ x: from.x, y: from.y, z: from.z }];
    var bounces = [], rolling = false, carryFt = null, landIndex = null;
    var clearsWall = false, hitsWall = null, wallChecked = false;
    var foul = Math.abs(launch.sprayDeg) > WALL_ANGLE;

    for (var i = 1; i < 1800; i++) {
      if (rolling) {
        var hs = Math.sqrt(vel.x * vel.x + vel.z * vel.z);
        var k = hs > 0.01 ? Math.max(0, hs - 6.5 * DT) / hs : 0;
        vel.x *= k; vel.z *= k; vel.y = 0;
        pos.x += vel.x * DT; pos.z += vel.z * DT;
      } else {
        airStep(pos, vel, omega);
      }
      var x = pos.x * FT_PER_M, y = pos.y * FT_PER_M, z = pos.z * FT_PER_M;
      var dist = Math.sqrt(x * x + z * z), ang = Math.atan2(x, -z) * 180 / Math.PI;

      if (!wallChecked && Math.abs(ang) <= WALL_ANGLE && dist >= wallDistance(ang)) {
        wallChecked = true;
        if (y > WALL_HEIGHT) {
          clearsWall = !foul && carryFt === null;
        } else {
          hitsWall = { t: i * DT };
          var nx = x / dist, nz = z / dist, vr = vel.x * nx + vel.z * nz;
          vel.x -= 1.4 * vr * nx; vel.z -= 1.4 * vr * nz; vel.y *= 0.6;
          pos.x = (wallDistance(ang) - 1.5) * nx * M_PER_FT;
          pos.z = (wallDistance(ang) - 1.5) * nz * M_PER_FT;
          x = pos.x * FT_PER_M; z = pos.z * FT_PER_M;
        }
      }
      if (pos.y <= 0 && !rolling) {
        pos.y = 0; y = 0;
        if (carryFt === null) { carryFt = dist; landIndex = i; }
        var impact = Math.abs(vel.y);
        bounces.push({ t: i * DT, x: from.x + x, z: from.z + z, strength: Math.min(1, impact / 12) });
        if (impact < 1.2 || bounces.length > 6) { rolling = true; vel.y = 0; }
        else { vel.y = impact * 0.38; vel.x *= 0.55; vel.z *= 0.55; omega *= 0.4; }
      }
      points.push({ x: from.x + x, y: y, z: from.z + z });
      if (rolling && Math.sqrt(vel.x * vel.x + vel.z * vel.z) < 0.15) break;
    }
    if (carryFt === null) { carryFt = dist; landIndex = points.length - 1; }

    var label;
    if (foul) label = 'Foul ball';
    else if (clearsWall) label = 'Home run';
    else if (hitsWall) label = 'Off the wall';
    else if (launch.launchDeg < 10) label = 'Ground ball';
    else if (launch.launchDeg < 25) label = 'Line drive';
    else if (launch.launchDeg < 50) label = 'Fly ball';
    else label = 'Pop up';

    return {
      points: points, bounces: bounces, endSec: (points.length - 1) * DT, landSec: landIndex * DT,
      carryFt: Math.round(carryFt), foul: foul, clearsWall: clearsWall, hitsWall: hitsWall, label: label
    };
  }

  /* ---- Tracked bat ----
     A bat pose is { p, d }: p is where the hand grips it (feet, field space),
     d the unit direction from hand to barrel. Distances along the bat are feet
     from the hand. 33 in bat, held 6 in above the knob. */
  var MAX_BAT_SPEED = 42;            // m/s. Anything faster is a tracking glitch, or too much assist
  var BAT = { knob: -0.5, tip: 2.25, sweet: 1.75 };
  function batRadius(s) {            // feet
    return 0.042 + (0.108 - 0.042) * clamp((s - 0.3) / 1.0, 0, 1);
  }

  /* Rotate the barrel along its arc rather than cutting the corner: a hard
     swing turns 30 degrees or more between headset frames. */
  function batPoseAt(a, b, u) {
    var c = clamp(dot(a.d, b.d), -1, 1), ang = Math.acos(c);
    var d = ang < 1e-4 ? unit(lerp(a.d, b.d, u))
      : unit(add(scale(a.d, Math.sin((1 - u) * ang)), scale(b.d, Math.sin(u * ang))));
    return { p: lerp(a.p, b.p, u), d: d };
  }

  function tipSpeed(a, b, dt) {      // m/s
    return len(sub(add(b.p, b.d, BAT.tip), add(a.p, a.d, BAT.tip))) * M_PER_FT / dt;
  }

  /* Sweep bat and ball together across one frame. Returns the first contact
     (or null in .hit) plus the closest approach, used for miss feedback. */
  function sweepContact(batA, batB, ballA, ballB, assist) {
    var travel = len(sub(ballB, ballA)) + len(sub(add(batB.p, batB.d, BAT.tip), add(batA.p, batA.d, BAT.tip)));
    var steps = clamp(Math.ceil(travel / 0.02), 1, 400);
    var closest = { gap: Infinity }, hit = null;
    for (var i = 0; i <= steps; i++) {
      var u = i / steps;
      var bat = batPoseAt(batA, batB, u), ball = lerp(ballA, ballB, u);
      var s = clamp(dot(sub(ball, bat.p), bat.d), BAT.knob, BAT.tip);
      var offset = sub(ball, add(bat.p, bat.d, s)), dist = len(offset);
      var gap = dist - (BALL_RADIUS_FT + batRadius(s)) * assist;
      if (gap < closest.gap) closest = { gap: gap, dist: dist, dy: offset.y, u: u, s: s };
      if (gap <= 0 && dist > 1e-6) {
        hit = { u: u, s: s, ball: ball, normal: scale(offset, 1 / dist) };
        break;
      }
    }
    return { hit: hit, closest: closest };
  }

  /* Rigid-ish collision at the contact point. Along the line of contact the
     ball leaves at q*(closing speed) + bat speed, with q peaking at the sweet
     spot; sideways, friction grabs the ball and puts backspin on an undercut.
     Returns null if bat and ball are already separating. */
  function resolveContact(hit, batA, batB, ballVel, dt, power) {
    var e = 0.02;
    var before = batPoseAt(batA, batB, hit.u - e), after = batPoseAt(batA, batB, hit.u + e);
    var batVel = scale(sub(add(after.p, after.d, hit.s), add(before.p, before.d, hit.s)), M_PER_FT / (2 * e * dt));
    var sp = len(batVel);
    batVel = scale(batVel, Math.min(power, MAX_BAT_SPEED / (sp || 1)));

    var n = hit.normal, rel = sub(ballVel, batVel), relN = dot(rel, n);
    if (relN >= 0) return null;
    var off = (hit.s - BAT.sweet) / 1.1;
    var q = Math.max(-0.2, 0.21 * (1 - off * off));
    var relT = sub(rel, scale(n, relN));
    var grab = Math.min(2 / 7, 0.4 * (1 + q) * -relN / (len(relT) || 1));
    var dvT = scale(relT, -grab);
    var out = add(add(ballVel, n, -(1 + q) * relN), dvT);

    var speed = len(out), flat = unit({ x: out.x, y: 0, z: out.z });
    var omega = scale(cross(n, dvT), -2.5 / BALL_R);
    var backspin = dot(omega, cross(flat, { x: 0, y: 1, z: 0 })) * 30 / Math.PI;
    return {
      mph: speed / MPH,
      launchDeg: Math.asin(clamp(out.y / (speed || 1), -1, 1)) * 180 / Math.PI,
      sprayDeg: Math.atan2(out.x, -out.z) * 180 / Math.PI,
      backspinRpm: clamp(backspin, -3200, 3200),
      batMph: sp / MPH
    };
  }

  /* One line telling the player what to change. Times in ms; early is < 0. */
  function missAdvice(closest, timingMs) {
    var parts = [];
    if (Math.abs(timingMs) > 40) parts.push(Math.round(Math.abs(timingMs)) + ' ms ' + (timingMs < 0 ? 'early' : 'late'));
    if (Math.abs(timingMs) < 150 && Math.abs(closest.dy) > 0.15) {
      parts.push(Math.round(Math.abs(closest.dy) * 12) + ' in ' + (closest.dy > 0 ? 'under it' : 'over it'));
    }
    return parts.length ? parts.join(', ') : 'Missed by ' + Math.max(1, Math.round(closest.gap * 12)) + ' in';
  }

  /* ---- Joy-Con scoring: timing and power only, as in derby_ui.html ---- */
  function idealContactMs(speedMph) { return 1600 * 75 / speedMph; }   // must match derby_bridge_server.py

  function scoreJoyconSwing(offsetMs, peakGyro, preset, zone, rng) {
    rng = rng || Math.random;
    var half = preset.window * zone.windowMult / 2;
    if (Math.abs(offsetMs) > half) return null;
    var timing = 1 - Math.abs(offsetMs) / half;
    var power = clamp((peakGyro - 785) / (2433 - 785), 0, 1);
    var miss = 1 - timing;
    return {
      mph: (60 + power * 55) * (0.85 + 0.15 * timing),
      launchDeg: clamp(25 + [5, 0, -4][zone.row] + (offsetMs < 0 ? -1 : 1) * miss * 34 + (rng() - 0.5) * 6, -10, 60),
      sprayDeg: clamp((zone.col - 1) * 16 - offsetMs * 0.05 * (1 + miss) + (rng() - 0.5) * 6, -60, 60),
      backspinRpm: 1800 + power * 800 + (rng() - 0.5) * 200,
      batMph: null
    };
  }

  return {
    FT_PER_M: FT_PER_M, M_PER_FT: M_PER_FT, PRESETS: PRESETS, PRESET_ORDER: PRESET_ORDER,
    PLATE_Z: PLATE_Z, RELEASE: RELEASE, BALL_RADIUS_FT: BALL_RADIUS_FT, ZONES: ZONES, CELL_W: CELL_W, CELL_H: CELL_H,
    BAT: BAT, MAX_BAT_SPEED: MAX_BAT_SPEED, batPoseAt: batPoseAt, batRadius: batRadius, WALL_HEIGHT: WALL_HEIGHT, WALL_ANGLE: WALL_ANGLE, wallDistance: wallDistance,
    zoneCenter: zoneCenter, zoneTarget: zoneTarget, simulatePitch: simulatePitch, sampleAt: sampleAt,
    simulateHit: simulateHit, tipSpeed: tipSpeed, sweepContact: sweepContact, resolveContact: resolveContact,
    missAdvice: missAdvice, idealContactMs: idealContactMs, scoreJoyconSwing: scoreJoyconSwing
  };
});

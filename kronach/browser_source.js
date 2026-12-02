// Fully in-browser simulation source for the sim3d client: the PufferDrive engine as WebAssembly
// (engine.js / drive.wasm) driven by the policy, also WebAssembly (policy_infer.c, in Web Workers). Mirrors sim3d/world.py (World.step,
// World.frame), sim3d/lights.py (LightController) and the control commands of sim3d/server.py.
import { DriveEngine, ENGINE_FRAME, unpackPolicy } from "./engine.js";

const STATE_RED = 1, STATE_YELLOW = 2, STATE_GREEN = 3, STATE_OFF = 4;
const MIN_SPEED = 0.1, MAX_SPEED = 16;

// ---------------------------------------------------------------- traffic lights (sim3d/lights.py)
class LightController {
  constructor(layout, dt) {
    Object.assign(this, layout);
    this.dt = dt;
    this.count = layout.is_light.length;
    this.offset = layout.offset.slice();
  }

  get isActive() { return this.mode !== "training" && this.count > 0 && this.is_light.some(Boolean); }

  // New per-junction offsets for a new seed (same distribution as the Python controller).
  reseed(random) {
    const junctionOffsets = new Map();
    for (let i = 0; i < this.count; i++) {
      const cycle = this.phase_count[i] * this.slot_length;
      const junction = this.junction_of[i];
      if (junction >= 0) {
        if (!junctionOffsets.has(junction)) junctionOffsets.set(junction, Math.floor(random() * cycle));
        this.offset[i] = junctionOffsets.get(junction);
      } else {
        this.offset[i] = Math.floor(random() * cycle);
      }
    }
  }

  states(timestep) {
    const states = new Int32Array(this.count), remaining = new Float32Array(this.count);
    for (let i = 0; i < this.count; i++) {
      if (!this.is_light[i]) continue;
      if (this.mode === "green") { states[i] = STATE_GREEN; continue; }
      if (this.mode === "off") { states[i] = STATE_OFF; continue; }
      const cycle = this.phase_count[i] * this.slot_length;
      const cycleStep = (((timestep + this.offset[i]) % cycle) + cycle) % cycle;
      const slotStep = cycleStep % this.slot_length;
      const ownSlot = Math.floor(cycleStep / this.slot_length) === this.phase_idx[i];
      const green = ownSlot && slotStep < this.steps_green;
      const yellow = ownSlot && !green && slotStep < this.steps_green + this.steps_yellow;
      states[i] = green ? STATE_GREEN : yellow ? STATE_YELLOW : STATE_RED;
      if (yellow) remaining[i] = Math.fround((this.steps_green + this.steps_yellow - slotStep) * this.dt);
    }
    return { states, remaining };
  }
}

// ---------------------------------------------------------------- observation decoding (scene.decode_observation)
function decodeObservation(obs, layout) {
  const s = layout.scale, r = (v) => Math.round(v * 100) / 100;
  const slots = ([start, count, features]) => Array.from({ length: count }, (_, k) => obs.subarray(start + k * features, start + (k + 1) * features));
  const counts = Array.from(obs.subarray(layout.counts[0], layout.counts[0] + layout.counts[1]), (v) => Math.trunc(v));
  const [laneValid, boundaryValid, partnerValid, trafficValid] = [...counts, 0, 0, 0, 0];
  const nonzero = (rows, valid) => (valid ? rows.slice(0, Math.max(valid, 0)) : rows).filter((row) => row.some((v) => v !== 0));
  const ego = obs.subarray(layout.ego[0], layout.ego[1]);
  return {
    speed: r(ego[0] * s.obs_norm_speed_mps),
    ego: Array.from(ego, (v) => Math.round(v * 1000) / 1000),
    goals: slots(layout.goals).filter((g) => g.some((v) => v !== 0)).map((g) => [r(g[0] * s.obs_norm_goal_offset_m), r(g[1] * s.obs_norm_goal_offset_m)]),
    partners: nonzero(slots(layout.partners), partnerValid).map((p) => [r(p[0] * s.obs_norm_xy_offset_m), r(p[1] * s.obs_norm_xy_offset_m), r(p[3] * s.obs_norm_veh_length_m), r(p[4] * s.obs_norm_veh_width_m), Math.round(Math.atan2(p[6], p[5]) * 1000) / 1000]),
    lanes: nonzero(slots(layout.lanes), laneValid).map((l) => [r(l[0] * s.obs_norm_xy_offset_m), r(l[1] * s.obs_norm_xy_offset_m), r(l[3] * s.obs_norm_road_seg_length_m), Math.round(l[4] * 1000) / 1000, Math.round(l[5] * 1000) / 1000, r(l[6] * s.obs_norm_road_seg_width_m)]),
    boundaries: nonzero(slots(layout.boundaries), boundaryValid).map((b) => [r(b[0] * s.obs_norm_xy_offset_m), r(b[1] * s.obs_norm_xy_offset_m), r(b[3] * s.obs_norm_road_seg_length_m), Math.round(b[4] * 1000) / 1000, Math.round(b[5] * 1000) / 1000]),
    traffic: nonzero(slots(layout.traffic), trafficValid).map((t) => [r(t[0] * s.obs_norm_xy_offset_m), r(t[1] * s.obs_norm_xy_offset_m), r(t[2] * s.obs_norm_xy_offset_m), r(t[3] * s.obs_norm_xy_offset_m), Math.round(t[t.length - 2]), Math.round(t[t.length - 1])]),
    counts,
  };
}

// ---------------------------------------------------------------- stalls (sim3d/world.py STALL_* / UNSTICK_*)
const STALL = { s: 1.5, speed: 0.2, deadband: 1.5, jerkLong: [-15, -4, 0, 4], jerkLat: [-4, 0, 4] };
// rerouting (sim3d/world.py _reroute): a slow car whose next goal is not reachable along the lane graph from its lane
const REROUTE = { speed: 1.0, everySteps: 5, reachM: 160, aheadM: 28, cooldownS: 6 };
// passing (sim3d/world.py _pass_blockers / _drive_passes): scripted overtaking of a car that stands with a free road
// head-on (see headOnOf): a car coming at a policy car in its lane makes it pull aside (dodge); one standing nose to
// nose with it for DODGE.headOnStillS is passed like a parked car
const DODGE = { lookM: 60, ttcS: 4, closingMps: 1.5, offsets: [2.4, 2.0, 1.6, 1.2, 0.8], rampM: 6, speed: 4, giveUpS: 12, headOnStillS: 1.5, headOnWaitS: 2 };
const PASS = { stillS: 4, lookM: 30, aheadM: 20, giveUpS: 25, speed: 4, minGapM: 2.5, clearAfterM: 4,
  offsets: [3.2, 2.8, 3.8], laneSnapM: 1.6, oncomingM: 35, queueM: 14, junctionClearM: 20 };
// recovery (see World._start_recoveries): a car standing RECOVER.stillS alone (no car ahead, no red light), mostly
// across its lanes after cutting a bulb or overshooting a turn, is driven back onto the best lane in front of it;
// the manoeuvre is simulated first and must not cross a road edge or touch another car
const RECOVER = { stillS: 6, speed: 2, giveUpS: 15, cooldownS: 20, searchM: 14, pathM: 26, doneM: 7, trafficM: 14, reverseM: 4, reverseSpeed: 1.2, stuckMoveM: 2 };
function cumulative(path) {
  const cum = [0];
  for (let j = 1; j < path.length; j++) cum.push(cum[j - 1] + Math.hypot(path[j][0] - path[j - 1][0], path[j][1] - path[j - 1][1]));
  return cum;
}

// true if segment p-q properly crosses segment a-b
function segmentsCross(px, py, qx, qy, ax, ay, bx, by) {
  const o = (ux, uy, vx, vy, wx, wy) => (vx - ux) * (wy - uy) - (vy - uy) * (wx - ux);
  return o(ax, ay, bx, by, px, py) * o(ax, ay, bx, by, qx, qy) < 0 && o(px, py, qx, qy, ax, ay) * o(px, py, qx, qy, bx, by) < 0;
}

const UNSTICK = { queueM: 16, respawnNearS: 90, goalS: 10, respawnS: 25, aheadM: 60, clearanceM: 14, hiddenM: 120, lightAheadM: 60, lightConeCos: 0.8 };
// deterministic uniform in [0, 1) from (step, agent): the same doubles as sim3d/world.py stall_uniform
const stallUniform = (step, agent) => { const x = Math.sin(step * 12.9898 + agent * 78.233) * 43758.5453; return x - Math.floor(x); };

// ---------------------------------------------------------------- the human car
// A compact front-wheel-drive hatchback: dynamic single-track (bicycle) model with saturating tyres
// (simplified Pacejka), load transfer front/rear, a 6-speed automatic with torque curve and engine braking,
// aerodynamic drag and rolling resistance, ABS-limited brakes, and grip that drops on wet roads. Below walking
// pace the model blends into the kinematic one (the dynamic one is singular at standstill), and reversing is
// kinematic. Integrated at 500 Hz every animation frame.
const MANUAL = {
  spawnBehind: 12.0, length: 4.4, width: 1.85, wheelbase: 2.65, lf: 1.05, lr: 1.6, cgHeight: 0.55,
  mass: 1350, inertia: 2100, corneringFront: 78000, corneringRear: 88000, shape: 1.3,
  wheelRadius: 0.31, gears: [3.55, 2.05, 1.38, 1.03, 0.84, 0.69], reverseGear: 3.3, finalDrive: 3.9, efficiency: 0.9,
  idleRpm: 850, upshiftRpm: 5400, kickdownRpm: 4200, downshiftRpm: 1700, redlineRpm: 6400, shiftTime: 0.22,
  dragArea: 0.66, rolling: 0.013, maxBrake: 12500, brakeFront: 0.65, maxReverse: 7.0, maxSteer: 0.6, steerRate: 2.4,
  substep: 0.002, maxSpeed: 52, maxLateralAccel: 7.0, // maxLateralAccel kept for the old keyboard steer cap
};
const G = 9.81;
const clampValue = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth01 = (a, b, x) => { const t = clampValue((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
// engine torque (N m) over rpm: a turbo petrol, ~250 N m plateau
const engineTorque = (rpm) => rpm < 1400 ? 150 + (rpm - 800) * 0.17 : rpm < 4500 ? 250 : Math.max(0, 250 - (rpm - 4500) * 0.075);
// Road-wheel angle the keyboard may ask for: what the tyres can hold at this speed (+ a little to provoke a slide)
const steerLimit = (speed, grip = 1) => clampValue(Math.atan((MANUAL.wheelbase * grip * G * 1.12) / Math.max(speed * speed, 1e-3)) + 0.015, 0.06, MANUAL.maxSteer);
// lateral tyre force (N) for slip angle alpha (rad) and load fz (N): peak ~ mu fz near 7 deg, falls off slightly past it
function tyreForce(alpha, fz, cornering, mu) {
  const D = mu * fz, C = MANUAL.shape, B = cornering / Math.max(C * D, 1);
  return D * Math.sin(C * Math.atan(B * alpha));
}

class ManualVehicle {
  constructor(x, y, z, heading) {
    // vx, vy: velocity in the car frame (forward, left); yawRate: CCW
    Object.assign(this, { x, y, z, heading, vx: 0, vy: 0, yawRate: 0, steer: 0, accel: 0, latAccel: 0 });
    Object.assign(this, { gear: 1, rpm: MANUAL.idleRpm, shiftTimer: 0, slip: 0, impact: 0, impactCount: 0, accelInst: 0, latAccelAvg: 0 });
    this.input = { throttle: 0, brake: 0, steer: 0, reverse: false, grip: 1, analog: false };
  }

  get speed() { return this.vx; }

  integrate(dt, groundHeight, collide) {
    const substeps = Math.max(1, Math.ceil(dt / MANUAL.substep)), h = dt / substeps;
    const startVx = this.vx;
    let latSum = 0;
    for (let i = 0; i < substeps; i++) {
      this.step(h);
      latSum += this.latAccel;
    }
    if (collide) collide(this);   // once per frame: at most ~25 cm of travel between checks
    this.accel = (this.vx - startVx) / dt;
    this.latAccelAvg = latSum / substeps;
    this.z = groundHeight(this.x, this.y, this.z);
  }

  step(h) {
    const P = MANUAL, input = this.input, mu = clampValue(input.grip ?? 1, 0.3, 1.2);
    const speed = Math.hypot(this.vx, this.vy);
    // steering: rate-limited towards the request; the keyboard request is capped to what the tyres can hold
    // analog (gamepad): speed-sensitive ratio, like a real rack plus a driver's smaller inputs at speed;
    // keyboard: capped to what the tyres can hold
    const request = clampValue(input.steer, -1, 1) * (input.analog ? Math.max(P.maxSteer * clampValue(1 - speed / 28, 0, 1), 1.6 * steerLimit(Math.abs(this.vx), mu)) : steerLimit(Math.abs(this.vx), mu));
    this.steer += clampValue(request - this.steer, -P.steerRate * h, P.steerRate * h);
    const reverse = input.reverse;
    // gearbox
    const ratio = reverse ? P.reverseGear : P.gears[this.gear - 1];
    const wheelRpm = Math.abs(this.vx) / P.wheelRadius * 60 / (2 * Math.PI);
    const throttle = clampValue(input.throttle, 0, 1);
    this.rpm = Math.max(P.idleRpm + throttle * (this.vx * (reverse ? -1 : 1) < 2 ? 2200 : 0), wheelRpm * ratio * P.finalDrive);
    this.rpm = Math.min(this.rpm, P.redlineRpm + 200);
    if (this.shiftTimer > 0) this.shiftTimer -= h;
    else if (!reverse) {
      const up = throttle > 0.85 ? P.upshiftRpm + 600 : P.upshiftRpm - 1200 * (1 - throttle);
      if (this.rpm > up && this.gear < P.gears.length) { this.gear++; this.shiftTimer = P.shiftTime; }
      else if (this.gear > 1 && (this.rpm < P.downshiftRpm || (throttle > 0.9 && this.rpm < P.kickdownRpm - 1800))) { this.gear--; this.shiftTimer = P.shiftTime * 0.6; }
    }
    if (reverse) this.gear = 1;
    // longitudinal forces (car frame, + forward)
    const direction = reverse ? -1 : 1;
    let drive = 0;
    if (this.shiftTimer <= 0 && this.rpm < P.redlineRpm) drive = direction * throttle * engineTorque(this.rpm) * ratio * P.finalDrive * P.efficiency / P.wheelRadius;
    if (reverse && this.vx < -P.maxReverse) drive = 0;
    const engineBrake = throttle < 0.05 && Math.abs(this.vx) > 0.5 ? (18 + this.rpm * 0.012) * ratio * P.finalDrive / P.wheelRadius : 0;
    const resist = 0.5 * 1.2 * P.dragArea * this.vx * Math.abs(this.vx) + Math.sign(this.vx) * P.rolling * P.mass * G + Math.sign(this.vx) * engineBrake;
    // load transfer from the last step's acceleration
    const L = P.lf + P.lr;
    const fzf = clampValue(P.mass * G * P.lr / L - P.mass * this.accelInst * P.cgHeight / L, 0.2 * P.mass * G, 0.8 * P.mass * G);
    const fzr = Math.max(0, P.mass * G - fzf);
    // brakes, anti-lock: never more than the tyres can transmit
    const brakeCmd = clampValue(input.brake, 0, 1) * P.maxBrake;
    let brakeF = Math.min(brakeCmd * P.brakeFront, mu * fzf * 0.98), brakeR = Math.min(brakeCmd * (1 - P.brakeFront), mu * fzr * 0.98);
    // front-wheel drive: traction limited by the front tyres
    drive = clampValue(drive, -mu * fzf, mu * fzf);
    const sgn = Math.sign(this.vx) || 0;
    let fxFront = drive - sgn * brakeF, fxRear = -sgn * brakeR;
    if (Math.abs(this.vx) < 0.3 && brakeCmd > 0 && Math.abs(drive) < brakeCmd) { fxFront = 0; fxRear = 0; this.vx *= Math.max(0, 1 - 30 * h); }
    // lateral: dynamic bicycle model above walking pace
    const vxAbs = Math.max(Math.abs(this.vx), 0.5);
    const alphaF = this.steer - Math.atan2(this.vy + P.lf * this.yawRate, vxAbs);
    const alphaR = -Math.atan2(this.vy - P.lr * this.yawRate, vxAbs);
    const frontCap = Math.sqrt(Math.max(0, (mu * fzf) ** 2 - fxFront ** 2)), rearCap = Math.sqrt(Math.max(0, (mu * fzr) ** 2 - fxRear ** 2));
    let fyF = tyreForce(alphaF, fzf, P.corneringFront, mu), fyR = tyreForce(alphaR, fzr, P.corneringRear, mu);
    fyF = clampValue(fyF, -frontCap, frontCap); fyR = clampValue(fyR, -rearCap, rearCap);
    const cs = Math.cos(this.steer), sn = Math.sin(this.steer);
    const fx = fxFront * cs - fyF * sn + fxRear - resist;
    const fy = fyF * cs + fxFront * sn + fyR;
    const ax = fx / P.mass + this.yawRate * this.vy;
    const ay = fy / P.mass - this.yawRate * this.vx;
    const yawAcc = (P.lf * (fyF * cs + fxFront * sn) - P.lr * fyR) / P.inertia;
    let vx = this.vx + ax * h;
    // braking or rolling resistance never pushes the car backwards through zero
    if (Math.sign(vx) !== Math.sign(this.vx) && this.vx !== 0 && Math.sign(drive) !== Math.sign(vx)) vx = 0;
    if (this.vx === 0 && Math.abs(drive) < 1e-6) vx = 0;
    let vy = this.vy + ay * h, r = this.yawRate + yawAcc * h;
    // blend into the kinematic model at low speed and when reversing
    const w = vx > 0 ? smooth01(2.0, 5.0, vx) : 0;
    const rKin = vx * Math.tan(this.steer) / L, vyKin = rKin * P.lr;
    r = w * r + (1 - w) * rKin; vy = w * vy + (1 - w) * vyKin;
    // stability control: past ~10 deg of body slip it brakes the yaw (as ESP does by braking single wheels)
    const beta = Math.atan2(vy, Math.max(Math.abs(vx), 1));
    if (Math.abs(beta) > 0.17 && vx > 4) { r *= Math.max(0, 1 - 6 * h); vy *= Math.max(0, 1 - 2.5 * h); }
    this.accelInst = ax;
    this.latAccel = (vx * r) + (vy - this.vy) / h * w;
    this.vx = clampValue(vx, -P.maxReverse - 0.5, P.maxSpeed); this.vy = vy; this.yawRate = r;
    // how hard the tyres are working past their grip (drives the squeal): slip angles beyond ~6 deg, ABS braking
    this.slip = w * Math.max(0, Math.max(Math.abs(alphaR), Math.abs(alphaF)) - 0.1) * 4 + (brakeCmd * 0.95 > mu * (fzf + fzr) && Math.abs(this.vx) > 3 ? 0.35 : 0);
    // pose
    this.heading = Math.atan2(Math.sin(this.heading + r * h), Math.cos(this.heading + r * h));
    const c = Math.cos(this.heading), s2 = Math.sin(this.heading);
    this.x += (this.vx * c - this.vy * s2) * h;
    this.y += (this.vx * s2 + this.vy * c) * h;
    if (this.impact > 0) this.impact = Math.max(0, this.impact - h * 3);
  }

  // velocity in the world frame
  worldVelocity() {
    const c = Math.cos(this.heading), s = Math.sin(this.heading);
    return [this.vx * c - this.vy * s, this.vx * s + this.vy * c];
  }

  setWorldVelocity(wx, wy) {
    const c = Math.cos(this.heading), s = Math.sin(this.heading);
    this.vx = wx * c + wy * s; this.vy = -wx * s + wy * c;
  }
}

// ---------------------------------------------------------------- collisions for the human car
// Walls (from the real building meshes: vertical wall triangles project to segments), tree trunks and lamp
// posts, and the other vehicles (from the newest engine frame). Separating-axis tests against the car's
// rectangle; the car is pushed out and loses the velocity into the obstacle (a little bounce, scrubbing).
class Obstacles {
  constructor(scene, cell = 10) {
    this.cell = cell; this.grid = new Map(); this.others = [];
    this.laneNear = Obstacles.laneIndex(scene);
    const real = scene.city?.real;
    if (real) {
      const [ox, oy] = real.offset;
      for (const entry of real.walls) {
        const bytes = Uint8Array.from(atob(entry.pos), (ch) => ch.charCodeAt(0));
        const pos = new Float32Array(bytes.buffer);
        for (let t = 0; t < pos.length; t += 9) {
          const pts = [[pos[t] - ox, pos[t + 1] - oy], [pos[t + 3] - ox, pos[t + 4] - oy], [pos[t + 6] - ox, pos[t + 7] - oy]];
          let best = null, bestLen = 0.3;
          for (let a = 0; a < 3; a++) for (let b = a + 1; b < 3; b++) {
            const len = Math.hypot(pts[a][0] - pts[b][0], pts[a][1] - pts[b][1]);
            if (len > bestLen) { bestLen = len; best = [pts[a], pts[b]]; }
          }
          // a house corner reaching into the carriageway (narrow old-town streets, imprecise footprints) does not
          // close the road: walls inside a lane (0.4 m in from its edges) are not obstacles
          if (!best) continue;
          const [[ax, ay], [bx, by]] = best;
          const inLane = [0, 0.25, 0.5, 0.75, 1].some((t) => this.laneNear(ax + (bx - ax) * t, ay + (by - ay) * t, -0.4));
          if (!inLane) this.add({ kind: "seg", a: best[0], b: best[1] });
        }
      }
    }
    for (const [x, y, , size] of scene.city?.trees || []) this.add({ kind: "circle", c: [x, y], r: 0.22 * size });
    for (const [x, y] of scene.city?.lamps || []) this.add({ kind: "circle", c: [x, y], r: 0.12 });
    this.addFeatures(scene);
  }

  // Scenery from sim3d/osmfeatures.py: river banks (except where a road crosses: the bridges), bridge parapets,
  // city / fortress / garden walls and platform edges. Your car stops at them instead of driving into the river.
  // (x, y, margin) -> whether the point lies within margin of a lane's edge (inside the carriageway for margin < 0)
  static laneIndex(scene) {
    const lanePts = new Map(), cell = 6;
    for (const lane of scene.lanes || []) {
      const half = Math.max(...(Array.isArray(lane.w) ? lane.w : [lane.w])) / 2;
      for (let i = 0; i + 1 < lane.pts.length; i++) {
        const [ax, ay] = lane.pts[i], [bx, by] = lane.pts[i + 1], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 1.5));
        for (let k = 0; k <= n; k++) {
          const x = ax + (bx - ax) * k / n, y = ay + (by - ay) * k / n, key = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
          if (!lanePts.has(key)) lanePts.set(key, []);
          lanePts.get(key).push(x, y, half);
        }
      }
    }
    return (x, y, margin) => {
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const list = lanePts.get(`${cx + dx},${cy + dy}`) || [];
        for (let k = 0; k < list.length; k += 3) if (Math.hypot(list[k] - x, list[k + 1] - y) < list[k + 2] + margin) return true;
      }
      return false;
    };
  }

  addFeatures(scene) {
    const features = scene.features;
    if (!features) return;
    const nearLane = this.laneNear;
    const polyline = (pts, closed, skipNearLanes) => {
      const ring = closed ? [...pts, pts[0]] : pts;
      for (let i = 0; i + 1 < ring.length; i++) {
        const [ax, ay] = ring[i], [bx, by] = ring[i + 1], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 3));
        for (let k = 0; k < n; k++) {
          const a = [ax + (bx - ax) * k / n, ay + (by - ay) * k / n], b = [ax + (bx - ax) * (k + 1) / n, ay + (by - ay) * (k + 1) / n];
          if (skipNearLanes && nearLane((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, 3.0)) continue;
          this.add({ kind: "seg", a, b });
        }
      }
    };
    for (const area of features.water || []) for (const ring of [area.outer, ...(area.holes || [])]) polyline(ring, true, true);
    for (const bridge of features.bridges || []) for (const line of bridge.parapets) polyline(line, false, false);
    for (const wall of features.walls || []) polyline(wall.pts, false, false);
    for (const landmark of features.landmarks || []) if (landmark.kind === "castle") for (const area of landmark.areas) polyline(area.outer, true, true);
    for (const area of features.platforms || []) polyline(area.outer, true, false);
  }

  add(shape) {
    const pts = shape.kind === "seg" ? [shape.a, shape.b]
      : shape.corners ? [[Math.min(...shape.corners.map((p) => p[0])), Math.min(...shape.corners.map((p) => p[1]))], [Math.max(...shape.corners.map((p) => p[0])), Math.max(...shape.corners.map((p) => p[1]))]]
      : [[shape.c[0] - shape.r, shape.c[1] - shape.r], [shape.c[0] + shape.r, shape.c[1] + shape.r]];
    const x0 = Math.floor(Math.min(pts[0][0], pts[1][0]) / this.cell), x1 = Math.floor(Math.max(pts[0][0], pts[1][0]) / this.cell);
    const y0 = Math.floor(Math.min(pts[0][1], pts[1][1]) / this.cell), y1 = Math.floor(Math.max(pts[0][1], pts[1][1]) / this.cell);
    for (let i = x0; i <= x1; i++) for (let j = y0; j <= y1; j++) {
      const key = i * 100003 + j;
      if (!this.grid.has(key)) this.grid.set(key, []);
      this.grid.get(key).push(shape);
    }
  }

  near(x, y) {
    const i = Math.floor(x / this.cell), j = Math.floor(y / this.cell), out = new Set();
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) for (const shape of this.grid.get((i + di) * 100003 + j + dj) || []) out.add(shape);
    return out;
  }

  // Minimum translation (sim frame) that moves the car rectangle out of the shape, or null.
  static separate(cx, cy, heading, halfL, halfW, shape) {
    const ux = Math.cos(heading), uy = Math.sin(heading), vx = -uy, vy = ux;
    const local = (p) => [(p[0] - cx) * ux + (p[1] - cy) * uy, (p[0] - cx) * vx + (p[1] - cy) * vy];
    if (shape.kind === "circle") {
      const [px, py] = local(shape.c);
      const qx = clampValue(px, -halfL, halfL), qy = clampValue(py, -halfW, halfW);
      const dx = px - qx, dy = py - qy, d = Math.hypot(dx, dy);
      if (d >= shape.r) return null;
      if (d < 1e-6) return null;
      const depth = shape.r - d, nx = -dx / d, ny = -dy / d;   // push the car away from the circle
      return [(nx * ux + ny * vx) * depth, (nx * uy + ny * vy) * depth];
    }
    const polygon = shape.kind === "seg" ? [local(shape.a), local(shape.b)] : shape.corners.map(local);
    const rect = [[halfL, halfW], [-halfL, halfW], [-halfL, -halfW], [halfL, -halfW]];
    const axes = [[1, 0], [0, 1]];
    for (let k = 0; k < polygon.length; k++) {
      const a = polygon[k], b = polygon[(k + 1) % polygon.length];
      const ex = b[0] - a[0], ey = b[1] - a[1], len = Math.hypot(ex, ey);
      if (len > 1e-6) axes.push([-ey / len, ex / len]);
      if (polygon.length === 2) break;
    }
    let best = null;
    for (const [ax, ay] of axes) {
      const project = (pts) => { let lo = Infinity, hi = -Infinity; for (const [x, y] of pts) { const d = x * ax + y * ay; lo = Math.min(lo, d); hi = Math.max(hi, d); } return [lo, hi]; };
      const [r0, r1] = project(rect), [p0, p1] = project(polygon);
      if (r1 <= p0 || p1 <= r0) return null;            // a separating axis: no contact
      // shortest way out along this axis (works for zero-width shapes such as a wall segment)
      const outNeg = r1 - p0, outPos = p1 - r0;
      const overlap = Math.min(outNeg, outPos), sign = outNeg < outPos ? -1 : 1;
      if (!best || overlap < best.overlap) best = { overlap, ax: ax * sign, ay: ay * sign };
    }
    return [(best.ax * ux + best.ay * vx) * best.overlap, (best.ax * uy + best.ay * vy) * best.overlap];
  }

  // resolve against everything near the car; car in global coordinates, offset = sim -> global
  resolve(car, offset) {
    const cx = car.x - offset[0], cy = car.y - offset[1];
    const halfL = MANUAL.length / 2, halfW = MANUAL.width / 2;
    let hit = 0;
    const shapes = [...this.near(cx, cy), ...this.others.filter((o) => Math.abs(o.cx - cx) < 8 && Math.abs(o.cy - cy) < 8)];
    for (const shape of shapes) {
      const mtv = Obstacles.separate(car.x - offset[0], car.y - offset[1], car.heading, halfL, halfW, shape);
      if (!mtv) continue;
      const depth = Math.hypot(mtv[0], mtv[1]);
      if (depth < 1e-5) continue;
      const nx = mtv[0] / depth, ny = mtv[1] / depth;
      car.x += mtv[0]; car.y += mtv[1];
      const [wx, wy] = car.worldVelocity();
      const into = wx * nx + wy * ny;
      if (into < 0) {
        const tx = wx - into * nx, ty = wy - into * ny;
        const restitution = shape.kind === "car" ? 0.1 : 0.2;
        car.setWorldVelocity(tx * 0.8 - restitution * into * nx, ty * 0.8 - restitution * into * ny);
        car.yawRate *= 0.6;
        hit = Math.max(hit, -into);
      }
    }
    if (hit > 0.8) { car.impact = Math.min(1, Math.max(car.impact, hit / 12)); car.impactCount++; }
  }

  // other vehicles as rectangles from an engine frame (sim frame), skipping the human car's slot
  setOthers(agents, skipSlot) {
    this.others = [];
    for (const a of agents) {
      if (a.slot === skipSlot || a.removed || a.x > 1e5 || a.type === 2) continue;
      const ux = Math.cos(a.h), uy = Math.sin(a.h), hl = a.l / 2, hw = a.w / 2;
      const corner = (sl, sw) => [a.x + ux * sl * hl - uy * sw * hw, a.y + uy * sl * hl + ux * sw * hw];
      this.others.push({ kind: "car", cx: a.x, cy: a.y, corners: [corner(1, 1), corner(-1, 1), corner(-1, -1), corner(1, -1)] });
    }
  }
}

// Nearest-lane-point ground height (sim3d/scene.py SceneHeightIndex), sim frame.
class HeightIndex {
  constructor(scene, cell = 8, ring = 2) {
    this.cell = cell; this.ring = ring; this.cells = new Map(); this.points = [];
    for (const lane of scene.lanes || []) {
      const pts = lane.pts || [];
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[i + 1];
        if (!b) { this.add(a); continue; }
        const n = Math.max(1, Math.floor(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
        for (let k = 0; k < n; k++) this.add([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n, a[2] + (b[2] - a[2]) * k / n]);
      }
    }
  }
  key(x, y) { return `${Math.floor(x / this.cell)},${Math.floor(y / this.cell)}`; }
  add(p) { const k = this.key(p[0], p[1]); if (!this.cells.has(k)) this.cells.set(k, []); this.cells.get(k).push(this.points.push(p) - 1); }
  height(x, y, fallback) {
    const cx = Math.floor(x / this.cell), cy = Math.floor(y / this.cell), near = [];
    for (let dx = -this.ring; dx <= this.ring; dx++) for (let dy = -this.ring; dy <= this.ring; dy++) {
      for (const i of this.cells.get(`${cx + dx},${cy + dy}`) || []) { const p = this.points[i]; near.push([Math.hypot(p[0] - x, p[1] - y), p[2]]); }
    }
    if (!near.length) return fallback;
    near.sort((a, b) => a[0] - b[0]);
    let sum = 0, weights = 0;
    for (const [d, z] of near.slice(0, 4)) { const w = 1 / (d + 0.5); sum += z * w; weights += w; }
    return sum / weights;
  }
}

function random63() {
  const words = new Uint32Array(2);
  crypto.getRandomValues(words);
  return (BigInt(words[0] & 0x7fffffff) << 32n) | BigInt(words[1]);
}

function mulberry(seed) {
  let a = Number(seed & 0xffffffffn) >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---------------------------------------------------------------- policy (policy_infer.c in Web Workers)
// The agents are split across workers, each with its own WebAssembly instance and copy of the weights; plain
// workers need no cross-origin isolation, so this also runs multi-core on a static host or a sandboxed page.
class PolicyPool {
  static async load(wasmBytes, policyBytes, numObs, progress) {
    progress("loading the policy network…");
    // the wide layers run on 16-bit integers by default (about 2x faster; actions within 0.01 of float, same traffic
    // in closed loop); ?exact keeps the float reference
    const quantized = !new URLSearchParams(globalThis.location?.search || "").has("exact");
    const cores = navigator.hardwareConcurrency || 2;
    const count = Math.max(1, Math.min(6, cores - 1));   // leave a core for the page (render) and the engine
    const workers = [];
    // compiled once here and shared with the workers (one compile instead of one per worker)
    let module = null;
    try { module = await WebAssembly.compile(wasmBytes.slice(0)); } catch (error) { console.warn("compiling drive.wasm once failed:", error); }
    try {
      for (let i = 0; i < count; i++) {
        const worker = new Worker(new URL("./policy_worker.js", import.meta.url), { type: "module" });
        await new Promise((resolve, reject) => {
          worker.onmessage = ({ data }) => (data.type === "ready" ? resolve() : reject(new Error(data.message)));
          worker.onerror = (event) => reject(new Error(event.message || "worker failed to start"));
          worker.postMessage(module ? { type: "init", module, policy: policyBytes.slice(0), quantized } : { type: "init", wasm: wasmBytes.slice(0), policy: policyBytes.slice(0), quantized });
        });
        workers.push(worker);
      }
      const pool = new PolicyPool(workers, numObs, null);
      pool.quantized = quantized;
      return pool;
    } catch (error) {
      console.warn("policy workers unavailable, running the policy on the page thread:", error);
      workers.forEach((worker) => worker.terminate());
      const { DriveEngine, WasmPolicy } = await import("./engine.js");
      const local = await WasmPolicy.load(await DriveEngine.load(wasmBytes.slice(0)), policyBytes);
      const pool = new PolicyPool([], numObs, local);
      pool.quantized = quantized && local.setQuantized(true);
      return pool;
    }
  }

  constructor(workers, numObs, local) {
    this.workers = workers;
    this.numObs = numObs;
    this.local = local;
    this.threads = workers.length || 1;
    this.nextId = 0;
    this.pending = new Map();
    for (const worker of workers) {
      worker.onmessage = ({ data }) => {
        const job = this.pending.get(data.id);
        if (!job) return;
        this.pending.delete(data.id);
        if (data.type === "error") job.reject(new Error(data.message));
        else job.resolve(data);
      };
    }
  }

  async act(observations, numAgents) {
    if (this.local) return this.local.act(observations, numAgents);
    const chunk = Math.ceil(numAgents / this.workers.length);
    const jobs = this.workers.map((worker, k) => {
      const first = k * chunk, count = Math.max(0, Math.min(chunk, numAgents - first));
      if (!count) return Promise.resolve(null);
      const id = this.nextId++;
      const slice = observations.slice(first * this.numObs, (first + count) * this.numObs);
      return new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        worker.postMessage({ type: "act", id, observations: slice, count }, [slice.buffer]);
      }).then((result) => ({ ...result, first, count }));
    });
    const results = (await Promise.all(jobs)).filter(Boolean);
    const numActions = results[0].numActions;
    const actions = new Float32Array(numAgents * 2), probs = new Float32Array(numAgents * numActions);
    for (const r of results) { actions.set(r.actions, r.first * 2); probs.set(r.probs, r.first * numActions); }
    return { actions, probs, numActions };
  }
}

// ---------------------------------------------------------------- the source the client consumes
export class BrowserSource {
  // solid scenery the client places itself (parked cars): rectangles as 4 corners in the sim frame
  addObstacles(list) {
    if (this.obstacles) for (const corners of list) this.obstacles.add({ kind: "poly", corners });
    else (this.pendingObstacles ||= []).push(...list);
  }

  constructor(configUrl) {
    this.mode = "live";
    this.browser = true;
    this.configUrl = configUrl;
    this.base = new URL(configUrl, location.href);  // blob: in a single-file page; assets then come from SIM3D_ASSETS
    this.listeners = [];
    this.paused = new URLSearchParams(globalThis.location?.search || "").has("paused");
    this.speedFactor = 1;
    this.focus = 0;
    this.pendingSteps = 0;
    this.stepMs = 0;
  }

  // Single-file pages (sim3d/site.py single_file) hand every asset over as a blob URL.
  url(path) { return globalThis.SIM3D_ASSETS?.[path] || new URL(path, this.base).href; }

  async init() {
    const progress = (text) => { const el = document.getElementById("loading"); if (el) el.textContent = text; };
    progress("loading configuration…");
    this.config = await (await fetch(this.configUrl)).json();
    const config = this.config;
    // ?agents=N runs fewer policy cars than the site was baked with (slower machines: the policy is most of a step)
    const wanted = parseInt(new URLSearchParams(location.search).get("agents") || "", 10);
    if (wanted > 0 && wanted < config.num_agents) {
      config.num_agents = wanted;
      config.kwargs = { ...config.kwargs, max_agents: wanted, max_agents_per_env: wanted };
      config.info = { ...config.info, num_agents: wanted };
    }
    this.info = { ...config.info, mode: "browser" };
    const files = config.files;
    // every download at once, with a running byte count: on a slow line the page otherwise sits silent for a minute
    let loaded = 0, shown = 0;
    const download = async (url) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
      if (!response.body) return new Uint8Array(await response.arrayBuffer());
      const reader = response.body.getReader(), chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); size += value.length; loaded += value.length;
        if (loaded - shown > 2e5) { shown = loaded; progress(`downloading the town and the driver… ${(loaded / 1e6).toFixed(1)} MB`); }
      }
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
      return bytes;
    };
    const wantedPolicy = new URLSearchParams(location.search).get("policy"), extra = files.policies?.[wantedPolicy];
    progress("downloading the town and the driver…");
    const [sceneBytes, mapBytes, wasmBytes, packedPolicy] = await Promise.all(
      [files.scene, files.map, files.wasm, extra ? extra.file : files.policy].map((name) => download(this.url(name))));
    const scene = JSON.parse(new TextDecoder().decode(sceneBytes)), map = mapBytes.buffer, wasm = wasmBytes.buffer;
    this.scene = scene;
    progress("starting the PufferDrive engine (WebAssembly)…");
    await new Promise((resolve) => setTimeout(resolve, 30)); // let the message paint: map init blocks for seconds
    this.engine = await DriveEngine.load(wasm);
    this.engine.create({ kwargs: config.kwargs, seed: BigInt(config.init_seed), map: new Uint8Array(map), numAgents: config.num_agents, numObs: config.num_obs, actionDim: config.action_dim });
    // ?policy=seed2000 picks another checkpoint baked into the site (same observation and action layout)
    if (extra) this.info.checkpoint = `${extra.name}/final_model.pt`;
    const policyBytes = await unpackPolicy(packedPolicy);   // once here (float16 -> float32), not in every worker
    this.policy = await PolicyPool.load(new Uint8Array(wasm), policyBytes, config.num_obs, progress);
    this.info.runtime = `wasm engine · policy ×${this.policy.threads} thread${this.policy.threads > 1 ? "s" : ""}${this.policy.quantized ? " · int16" : " · float"}`;
    this.lights = new LightController(config.lights, config.dt);
    this.manualEnabled = !!config.manual;
    this.worldOffset = scene.world_offset || [0, 0, 0];
    this.heights = new HeightIndex(scene);
    this.obstacles = new Obstacles(scene);
    for (const corners of this.pendingObstacles || []) this.obstacles.add({ kind: "poly", corners });
    progress("spawning traffic…");
    await this.reset(BigInt(config.reset_seed), false);
    this.first = this.frame();
    this.loop();
  }

  onFrame(fn) { this.listeners.push(fn); }

  publish(frame) {
    if (this.obstacles && frame.agents) this.obstacles.setOthers(frame.agents, this.manualSlot);
    frame.paused = this.paused;
    frame.speed_factor = this.speedFactor;
    frame.step_ms = Math.round(this.stepMs * 100) / 100;
    this.listeners.forEach((fn) => fn(frame));
  }

  writeLights() {
    if (!this.lights.isActive) return;
    const { states, remaining } = this.lights.states(this.stepCount);
    this.engine.setTrafficLights(states, remaining);
  }

  async reset(seed, newOffsets = true) {
    this.engine.reset(seed);
    if (newOffsets) this.lights.reseed(mulberry(seed));
    this.stepCount = 0;
    this.simTime = 0;
    this.activeIndices = this.engine.activeIndices();
    this.writeLights();
    this.focus = this.centralAgent();   // camera and your car start near the middle of the map
    this.stallSeconds = null; this.unstickStage = null; this.stillSeconds = null; this.passing = new Map();
    this.manual = null;
    this.manualSlot = null;
    if (this.manualEnabled) {
      this.manualSlot = this.engine.staticIndices()[0] ?? null;
      if (this.manualSlot === null) throw new Error("the baked engine has no partner slot for the manual car");
      // driving when the world resets: you start again at the start, not parked off the map with the camera on you
      if (this.manualWanted) { this.manualParked = true; this.spawnManual(this.manualStartSpot("start")); this.manualParked = false; }
      else this.parkManual();
    }
    this.engine.recomputeObservations(); // as World.reset
    this.output = await this.act();
  }

  async act() {
    const { num_agents: n, num_obs: numObs } = this.config;
    return this.policy.act(this.engine.observations(), n);
  }

  async step() {
    const started = performance.now();
    const output = this.output;
    this.lastActions = this.driveRecoveries(this.driveDodges(this.drivePasses(this.breakStalls(output))));
    this.engine.step(this.lastActions);
    this.trackStuck();
    this.unstick();
    this.stepCount += 1;
    this.simTime += this.config.dt;
    this.passBlockers();
    this.startDodges();
    this.startRecoveries();
    this.reroute();
    this.writeLights();
    if (this.manual) {
      // The car is advanced every animation frame (advanceManual); here only the remainder of this step, if the
      // page did not render (hidden tab, headless), so its clock never falls behind the engine's.
      if (this.manualClock < this.config.dt) this.integrateManual(this.config.dt - this.manualClock);
      this.manualClock -= this.config.dt;
      this.writeManual();
    }
    if (this.manual || this.lights.isActive) this.engine.recomputeObservations();
    this.lastOutput = output;
    this.output = await this.act();
    this.stepMs = performance.now() - started;
  }

  // Same rules as sim3d/world.py (_break_stalls / _unstick); see there for the why.
  // 1) Mean actions + the eval standstill deadband (1.5 m/s^3) can park a car for good although its policy leans
  //    towards pulling away: after STALL.s at a standstill such a car samples its longitudinal action instead.
  // 2) Standoffs the policy cannot resolve: a goal straight ahead after 30 s, a free spot (away from the
  //    camera) after 75 s.
  breakStalls(output) {
    const n = this.config.num_agents, F = ENGINE_FRAME.F32, { f32 } = this.engine.frame();
    if (!this.stallSeconds || this.stallSeconds.length !== n) this.stallSeconds = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const speed = Math.abs(f32[this.activeIndices[i] * F + 6]);
      this.stallSeconds[i] = speed < STALL.speed ? this.stallSeconds[i] + this.config.dt : 0;
    }
    const probs = output.probs, k = output.numActions;
    if (!probs || k !== STALL.jerkLong.length * STALL.jerkLat.length || this.config.action_dim !== 2) return output.actions;
    let actions = output.actions;
    for (let i = 0; i < n; i++) {
      if (this.stallSeconds[i] < STALL.s) continue;
      const a = actions[2 * i];
      const longJerk = a * (a > 0 ? STALL.jerkLong[STALL.jerkLong.length - 1] : -STALL.jerkLong[0]);
      if (!(longJerk > 0 && longJerk < STALL.deadband)) continue;
      const o = this.activeIndices[i] * F;
      if (this.lightAhead(f32[o], f32[o + 1], f32[o + 3])) continue;   // waiting at red: no push over the stop line
      if (actions === output.actions) actions = Float32Array.from(output.actions);
      const rows = STALL.jerkLong.length, cols = STALL.jerkLat.length, rowProbs = [];
      let total = 0;
      for (let r = 0; r < rows; r++) { let p = 0; for (let c = 0; c < cols; c++) p += probs[i * k + r * cols + c]; rowProbs.push(p); total += p; }
      let u = stallUniform(this.stepCount, i) * total, row = 0;
      while (row < rows - 1 && u >= rowProbs[row]) { u -= rowProbs[row]; row++; }
      const jerk = STALL.jerkLong[row];
      actions[2 * i] = jerk === 0 ? 0 : jerk / (jerk > 0 ? STALL.jerkLong[rows - 1] : -STALL.jerkLong[0]);
    }
    return actions;
  }

  // stuckSeconds: how long each car has stayed within RECOVER.stuckMoveM of where it was. A car can be stuck
  // while moving: one pushed against a road edge rocked at ~1 m/s on the spot for minutes
  trackStuck() {
    const n = this.config.num_agents, F = ENGINE_FRAME.F32, { f32 } = this.engine.frame();
    if (!this.stuckAnchor || this.stuckAnchor.length !== 2 * n) {
      this.stuckAnchor = new Float64Array(2 * n); this.stuckSeconds = new Float64Array(n);
      for (let i = 0; i < n; i++) { const o = this.activeIndices[i] * F; this.stuckAnchor[2 * i] = f32[o]; this.stuckAnchor[2 * i + 1] = f32[o + 1]; }
      return;
    }
    for (let i = 0; i < n; i++) {
      const o = this.activeIndices[i] * F, x = f32[o], y = f32[o + 1];
      if (Math.hypot(x - this.stuckAnchor[2 * i], y - this.stuckAnchor[2 * i + 1]) > RECOVER.stuckMoveM) {
        this.stuckAnchor[2 * i] = x; this.stuckAnchor[2 * i + 1] = y; this.stuckSeconds[i] = 0;
      } else this.stuckSeconds[i] += this.config.dt;
    }
  }

  unstick() {
    const stall = this.stuckSeconds;
    if (!stall) return;
    this.unstickStage = this.unstickStage || new Map();
    let any = false;
    for (let i = 0; i < stall.length; i++) if (stall[i] >= UNSTICK.goalS) { any = true; break; }
    if (!any) { this.unstickStage.clear(); return; }
    const F = ENGINE_FRAME.F32, { f32 } = this.engine.frame(), [ox, oy, oz] = this.worldOffset;
    const cars = this.carList();
    for (let i = 0; i < stall.length; i++) {
      const slot = this.activeIndices[i];
      if (stall[i] < UNSTICK.goalS) { this.unstickStage.delete(slot); continue; }
      if (this.carInFront(i, cars, UNSTICK.queueM) >= 0) continue;   // queueing: only the head of a queue gets help
      let x = f32[slot * F], y = f32[slot * F + 1], z = f32[slot * F + 2], h = f32[slot * F + 3];
      const stage = this.unstickStage.get(slot) || 0;
      const fs = this.activeIndices[Math.min(Math.max(this.focus, 0), this.config.num_agents - 1)];
      const nearCamera = Math.hypot(f32[fs * F] - x, f32[fs * F + 1] - y) < UNSTICK.hiddenM;   // would vanish in view
      if (stall[i] >= (nearCamera ? UNSTICK.respawnNearS : UNSTICK.respawnS) && stage < 2 && !this.lightAhead(x, y, h)) {
        const spot = this.freeLanePoint(f32);
        if (spot) {
          [x, y, z, h] = spot;
          this.engine.setAgentState(slot, { x: x + ox, y: y + oy, z: z + oz, heading: h, vx: 0, vy: 0, yawRate: 0, accel: 0, steering: 0 });
          stall[i] = 0;
          this.respawnCount = (this.respawnCount || 0) + 1;
          this.stuckAnchor[2 * i] = x; this.stuckAnchor[2 * i + 1] = y;
        }
        this.unstickStage.set(slot, 2);
      } else if (stage < 1 && !this.lightAhead(x, y, h)) this.unstickStage.set(slot, 1);   // waiting at a red light is not a stall
      else continue;
      this.engine.setAgentGoal(slot, x + ox + Math.cos(h) * UNSTICK.aheadM, y + oy + Math.sin(h) * UNSTICK.aheadM, z + oz, Math.cos(h), Math.sin(h));
    }
  }

  // ------------------------------------------------------------------ rerouting (see World._reroute)
  laneGraph() {
    if (this._graph) return this._graph;
    // lanes marked "manual" are roads for your car only (scene.add_manual_roads): never for the policy cars
    const lanes = (this.scene.lanes || []).filter((l) => l.pts.length >= 2 && !l.manual), index = new Map(lanes.map((l, k) => [l.id, k]));
    const cell = 4, grid = new Map(), out = [];
    lanes.forEach((lane, k) => {
      const cum = [0];
      for (let j = 1; j < lane.pts.length; j++) cum.push(cum[j - 1] + Math.hypot(lane.pts[j][0] - lane.pts[j - 1][0], lane.pts[j][1] - lane.pts[j - 1][1]));
      out.push({ pts: lane.pts, cum, length: cum[cum.length - 1], exits: (lane.exits || []).map((e) => index.get(e)).filter((e) => e !== undefined) });
      for (let j = 0; j + 1 < lane.pts.length; j++) {
        const [ax, ay] = lane.pts[j], [bx, by] = lane.pts[j + 1], len = Math.hypot(bx - ax, by - ay), n = Math.max(1, Math.ceil(len / 0.7)), h = Math.atan2(by - ay, bx - ax);
        for (let t = 0; t < n; t++) {
          const x = ax + (bx - ax) * t / n, y = ay + (by - ay) * t / n, key = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push(x, y, h, k, cum[j] + len * t / n);
        }
      }
    });
    const near = (x, y, radius, h) => {   // [[lane, arc, distance]] of lane samples within radius (along h if given)
      const res = [], cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const list = grid.get(`${cx + dx},${cy + dy}`) || [];
        for (let i = 0; i < list.length; i += 5) {
          const d = Math.hypot(list[i] - x, list[i + 1] - y);
          if (d < radius && (h === undefined || Math.cos(list[i + 2] - h) >= 0.6)) res.push([list[i + 3], list[i + 4], d]);
        }
      }
      return res;
    };
    const samples = (x, y, radius) => {   // [lane, arc, x, y, heading] of every lane sample within radius
      const res = [], r = Math.ceil(radius / cell), cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        const list = grid.get(`${cx + dx},${cy + dy}`) || [];
        for (let i = 0; i < list.length; i += 5) if (Math.hypot(list[i] - x, list[i + 1] - y) < radius) res.push([list[i + 3], list[i + 4], list[i], list[i + 1], list[i + 2]]);
      }
      return res;
    };
    // road edges, gridded by segment midpoint
    const eCell = 8, eGrid = new Map();
    let eHalf = 0;
    for (const edge of this.scene.edges || []) {
      for (let j = 0; j + 1 < (edge.pts || []).length; j++) {
        const [ax, ay] = edge.pts[j], [bx, by] = edge.pts[j + 1], key = `${Math.floor((ax + bx) / 2 / eCell)},${Math.floor((ay + by) / 2 / eCell)}`;
        eHalf = Math.max(eHalf, Math.hypot(bx - ax, by - ay) / 2);
        if (!eGrid.has(key)) eGrid.set(key, []);
        eGrid.get(key).push(ax, ay, bx, by);
      }
    }
    const edgesNear = (x, y, radius) => {
      const res = [], rr = radius + eHalf, r = Math.ceil(rr / eCell), cx = Math.floor(x / eCell), cy = Math.floor(y / eCell);
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        const list = eGrid.get(`${cx + dx},${cy + dy}`) || [];
        for (let i = 0; i < list.length; i += 4) res.push(list.slice(i, i + 4));
      }
      return res;
    };
    return (this._graph = { lanes: out, near, samples, edgesNear });
  }

  reroute() {
    if (this.stepCount % REROUTE.everySteps) return;
    const g = this.laneGraph();
    if (!g.lanes.length || !g.lanes.some((l) => l.exits.length)) return;
    const F = ENGINE_FRAME.F32, { f32 } = this.engine.frame(), [ox, oy, oz] = this.worldOffset;
    this.rerouteUntil ||= new Map();
    for (let i = 0; i < this.config.num_agents; i++) {
      const slot = this.activeIndices[i], o = slot * F;
      const x = f32[o], y = f32[o + 1], z = f32[o + 2], h = f32[o + 3], v = f32[o + 6], gx = f32[o + 9], gy = f32[o + 10];
      if (Math.abs(v) > REROUTE.speed || (this.rerouteUntil.get(slot) ?? -1) > this.simTime || Math.hypot(gx - x, gy - y) < 6) continue;
      const here = g.near(x, y, 2.5, h).sort((a, b) => a[2] - b[2])[0];
      if (!here) continue;
      const [lane, s] = here, goalLanes = new Set(g.near(gx, gy, 3.0).map((e) => e[0]));
      let reachable = goalLanes.has(lane);
      const frontier = [[lane, g.lanes[lane].length - s]], seen = new Set([lane]);
      while (frontier.length && !reachable) {
        const [k, used] = frontier.shift();
        for (const e of g.lanes[k].exits) {
          if (seen.has(e) || used > REROUTE.reachM) continue;
          if (goalLanes.has(e)) { reachable = true; break; }
          seen.add(e); frontier.push([e, used + g.lanes[e].length]);
        }
      }
      if (reachable) continue;
      // a goal REROUTE.aheadM down the lane graph from here (random exits)
      let k = lane, ahead = REROUTE.aheadM + s;
      while (ahead > g.lanes[k].length && g.lanes[k].exits.length) { ahead -= g.lanes[k].length; k = g.lanes[k].exits[Math.floor(stallUniform(this.stepCount, slot + k) * g.lanes[k].exits.length)]; }
      const L = g.lanes[k]; ahead = Math.min(ahead, L.length);
      let j = 0; while (j < L.pts.length - 2 && L.cum[j + 1] < ahead) j++;
      const t = clampValue((ahead - L.cum[j]) / Math.max(L.cum[j + 1] - L.cum[j], 1e-6), 0, 1);
      const px = L.pts[j][0] + (L.pts[j + 1][0] - L.pts[j][0]) * t, py = L.pts[j][1] + (L.pts[j + 1][1] - L.pts[j][1]) * t;
      const dl = Math.hypot(L.pts[j + 1][0] - L.pts[j][0], L.pts[j + 1][1] - L.pts[j][1]) || 1;
      this.engine.setAgentGoal(slot, px + ox, py + oy, z + oz, (L.pts[j + 1][0] - L.pts[j][0]) / dl, (L.pts[j + 1][1] - L.pts[j][1]) / dl);
      this.rerouteUntil.set(slot, this.simTime + REROUTE.cooldownS);
      this.rerouteCount = (this.rerouteCount || 0) + 1;
    }
  }

  // ------------------------------------------------------------------ passing (see World._pass_blockers)
  // The policy mostly waits behind a car that stands still and closes up to half a metre; a car within PASS.lookM
  // behind a car that has stood PASS.stillS with its own road clear (no queue, no red light) is steered around it
  // on a pure-pursuit path in the lane beside it (left first) when no car comes the other way, then handed back.
  carList() {
    const F = ENGINE_FRAME.F32, { f32 } = this.engine.frame(), n = this.config.num_agents, cars = [];
    for (let i = 0; i < n; i++) {
      const o = this.activeIndices[i] * F;
      // the WASM frame carries no lateral acceleration: the engine sets it to v^2 * curvature of the steering angle
      const v = f32[o + 6], len = f32[o + 4], aLat = v * v * Math.tan(f32[o + 7]) / (0.6 * len);
      cars.push({ x: f32[o], y: f32[o + 1], h: f32[o + 3], v, len, wid: f32[o + 5], aLong: f32[o + 8], aLat });
    }
    const m = this.manualPose();
    if (m) cars.push({ x: m.x, y: m.y, h: m.h, v: Math.abs(m.v), len: MANUAL.length, wid: MANUAL.width, aLong: 0, aLat: 0 });
    return cars;
  }

  laneSegments() {
    if (!this._segments) {
      const segs = [];
      for (const lane of this.scene.lanes || []) if (!lane.manual) for (let k = 0; k + 1 < (lane.pts || []).length; k++) segs.push(lane.pts[k][0], lane.pts[k][1], lane.pts[k + 1][0], lane.pts[k + 1][1]);
      this._segments = Float64Array.from(segs);
    }
    return this._segments;
  }

  // within PASS.laneSnapM of a lane centre line running parallel to heading (either way)
  nearLane(x, y, heading) {
    const seg = this.laneSegments(), snap2 = PASS.laneSnapM * PASS.laneSnapM, hc = Math.cos(heading), hs = Math.sin(heading);
    for (let k = 0; k < seg.length; k += 4) {
      const ax = seg[k], ay = seg[k + 1], dx = seg[k + 2] - ax, dy = seg[k + 3] - ay;
      if (Math.abs(x - ax) > 80 || Math.abs(y - ay) > 80) continue;
      if (Math.abs(dx * hc + dy * hs) <= 0.9 * Math.hypot(dx, dy)) continue;
      const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / Math.max(dx * dx + dy * dy, 1e-9)));
      const ex = ax + t * dx - x, ey = ay + t * dy - y;
      if (ex * ex + ey * ey < snap2) return true;
    }
    return false;
  }

  // branch and merge points of the lane graph plus stop lines, yield lines and lights
  junctionPoints() {
    if (!this._junctions) {
      const ends = new Map(), pts = [];
      for (const lane of this.scene.lanes || []) {
        if (!lane.pts || lane.pts.length < 2 || lane.manual) continue;
        for (const q of [lane.pts[0], lane.pts[lane.pts.length - 1]]) {
          const key = `${Math.round(q[0])},${Math.round(q[1])}`;
          ends.set(key, (ends.get(key) || 0) + 1);
        }
      }
      for (const [key, count] of ends) if (count >= 3) pts.push(key.split(",").map(Number));
      for (const element of this.scene.traffic || []) { const l = element.line; pts.push([(l[0] + l[3]) / 2, (l[1] + l[4]) / 2]); }
      this._junctions = pts;
    }
    return this._junctions;
  }

  nearJunction(x, y) {
    return this.junctionPoints().some(([jx, jy]) => Math.hypot(jx - x, jy - y) < PASS.junctionClearM);
  }

  blockerOf(i, cars) {
    const me = cars[i], c = Math.cos(me.h), s = Math.sin(me.h);
    let best = -1, bestLon = Infinity;
    for (let j = 0; j < cars.length; j++) {
      if (j === i) continue;
      const rx = cars[j].x - me.x, ry = cars[j].y - me.y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
      if (lon > 1 && lon < PASS.lookM + me.len && Math.abs(lat) <= (me.wid + cars[j].wid) / 2 + 0.6 && lon < bestLon) { best = j; bestLon = lon; }
    }
    if (best < 0) return -1;
    const b = cars[best];
    if (Math.cos(b.h - me.h) < 0) return -1;   // nose to nose: a standoff, not a parked car
    const bc = Math.cos(b.h), bs = Math.sin(b.h);
    for (let k = 0; k < cars.length; k++) {
      if (k === best) continue;
      const rx = cars[k].x - b.x, ry = cars[k].y - b.y, lon = rx * bc + ry * bs, lat = -rx * bs + ry * bc;
      if (lon > 1 && lon < PASS.queueM && Math.abs(lat) < 2.2) return -1;   // a queue
    }
    if (this.lightAhead(b.x, b.y, b.h) || this.nearJunction(b.x, b.y) || this.nearJunction(me.x, me.y)) return -1;   // waiting at a junction
    return best;
  }

  // poses of the pass path of car i around car j (the profile drivePasses follows)
  passPoses(i, j, offset, cars) {
    const me = cars[i], b = cars[j], c = Math.cos(b.h), s = Math.sin(b.h);
    const lon0 = (me.x - b.x) * c + (me.y - b.y) * s, rear = -(me.len + b.len) / 2, front = b.len / 2 + PASS.clearAfterM;
    const start = Math.min(lon0, rear - PASS.minGapM), rampEnd = Math.max(rear - 0.5, start + 5.5);
    const lateral = (at) => {
      if (at >= front) return offset * Math.max(0, 1 - (at - front) / 16);   // the policy merges back gently
      const u = Math.min(Math.max((at - start) / Math.max(rampEnd - start, 1e-3), 0), 1);
      return offset * u * u * (3 - 2 * u);
    };
    const pts = [], back = 0.3 * me.len;   // the path of the rear axle (rolloutClear pivot 0.3): it starts behind the centre
    for (let a = start; a < front + 16; a += 0.5) pts.push([b.x + c * (a - back) - s * lateral(a), b.y + s * (a - back) + c * lateral(a)]);
    const poses = [];
    for (let k = 0; k + 1 < pts.length; k++) poses.push([pts[k][0], pts[k][1], Math.atan2(pts[k + 1][1] - pts[k][1], pts[k + 1][0] - pts[k][0])]);
    return poses;
  }

  passingOffset(j, cars, i, squeeze = false) {
    const b = cars[j], c = Math.cos(b.h), s = Math.sin(b.h);
    for (const side of [1, -1]) {
      for (const off of PASS.offsets) {
        const lx = -s * side * off, ly = c * side * off;
        if (!(this.nearLane(b.x + lx, b.y + ly, b.h) && this.nearLane(b.x + c * PASS.aheadM + lx, b.y + s * PASS.aheadM + ly, b.h)
          && this.nearLane(b.x - c * 8 + lx, b.y - s * 8 + ly, b.h))) continue;
        for (let k = 0; k < cars.length; k++) {
          if (k === j) continue;
          const rx = cars[k].x - b.x, ry = cars[k].y - b.y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
          if (Math.abs(lat - side * off) < 2.2 && lon > -10 && lon < PASS.oncomingM) return null;   // busy: wait
        }
        // the car body must stay off every road edge on the way out and back (narrow streets)
        if (i !== undefined && !this.rolloutClear(0, this.passPoses(i, j, side * off, cars), [cars[i]], this.laneGraph(), true, 0.3)) continue;
        return side * off;
      }
    }
    // squeeze (around your car standing nose to nose in a single-lane street): over the kerb if need be, as a
    // driver would, clear of houses, trees, lamp posts and water; the other side's traffic still has to be clear
    if (squeeze && i !== undefined) {
      for (const side of [1, -1]) {
        for (const off of [2.6, 2.2, 1.9]) {
          const busy = cars.some((o, k) => {
            if (k === j || k === i) return false;
            const rx = o.x - b.x, ry = o.y - b.y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
            return Math.abs(lat - side * off) < 2.2 && lon > -10 && lon < PASS.oncomingM;
          });
          if (busy) continue;
          const poses = this.passPoses(i, j, side * off, cars);
          if (this.posesFree(poses.slice(1), cars[i].len, cars[i].wid, 0.3)) return side * off;
        }
      }
    }
    return null;
  }

  // the nearest car ahead in car i's path that faces it (more than 120 deg off): -1 if none
  headOnOf(i, cars, reach = DODGE.lookM) {
    const me = cars[i], c = Math.cos(me.h), s = Math.sin(me.h);
    let best = -1, bestLon = Infinity;
    for (let j = 0; j < cars.length; j++) {
      if (j === i) continue;
      const rx = cars[j].x - me.x, ry = cars[j].y - me.y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
      // on a collision course only: the bodies overlap sideways. With the old +0.5 m margin ordinary oncoming
      // traffic in the next lane of a narrow street (centres 2.5-3 m apart) counted as head-on and set off dodges.
      if (lon > 1 && lon < reach + me.len && Math.abs(lat) <= (me.wid + cars[j].wid) / 2 - 0.1 && lon < bestLon) { best = j; bestLon = lon; }
    }
    // only your car: policy cars meeting each other are the policy's own business (scripting them made crashes)
    return best >= this.config.num_agents && Math.cos(cars[best].h - me.h) < -0.5 ? best : -1;
  }

  // cars with car j turned to face the way car i drives: a car standing nose to nose is passed like a parked car
  turnedFor(cars, j, h) {
    const copy = cars.slice();
    copy[j] = { ...cars[j], h };
    return copy;
  }

  passBlockers() {
    const cars = this.carList(), n = this.config.num_agents, dt = this.config.dt;
    if (!this.stillSeconds || this.stillSeconds.length !== cars.length) { this.stillSeconds = new Float64Array(cars.length); this.passing = new Map(); }
    for (let k = 0; k < cars.length; k++) this.stillSeconds[k] = Math.abs(cars[k].v) < 0.3 ? this.stillSeconds[k] + dt : 0;
    if (!this.headOnSeconds || this.headOnSeconds.length !== n) this.headOnSeconds = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      // how long a standing car has faced car i in its path (the policy stops, or backs away slowly, and waits forever)
      const h = this.headOnOf(i, cars, PASS.lookM);
      this.headOnSeconds[i] = h >= 0 && this.stillSeconds[h] >= DODGE.headOnStillS ? this.headOnSeconds[i] + dt : 0;
    }
    for (let i = 0; i < n; i++) {
      if (this.passing.has(i) || (this.dodging && this.dodging.has(i))) continue;
      let j = this.blockerOf(i, cars), view = cars, faceH = null;
      if (j < 0 || this.stillSeconds[j] < PASS.stillS || this.passing.has(j)) {
        // a car standing nose to nose (the manual car, or one gone the wrong way): pass it after a short wait
        j = this.headOnOf(i, cars, PASS.lookM);
        if (j < 0 || this.headOnSeconds[i] < DODGE.headOnWaitS || Math.abs(cars[i].v) > 2.5 || this.passing.has(j)) continue;
        if (this.nearJunction(cars[i].x, cars[i].y) || this.lightAhead(cars[i].x, cars[i].y, cars[i].h)) continue;
        faceH = cars[i].h; view = this.turnedFor(cars, j, faceH);
      }
      const offset = this.passingOffset(j, view, i, faceH !== null);
      if (offset === null) continue;
      const b = view[j], lon = (cars[i].x - b.x) * Math.cos(b.h) + (cars[i].y - b.y) * Math.sin(b.h);
      this.passing.set(i, { blocker: j, offset, start: lon, t0: this.simTime, reverse: lon > -(cars[i].len + b.len) / 2 - PASS.minGapM, faceH });
      this.passCount = (this.passCount || 0) + 1;
    }
  }

  // ------------------------------------------------------------------ dodging (see DODGE)
  startDodges() {
    const cars = this.carList(), n = this.config.num_agents, g = this.laneGraph();
    this.dodging ||= new Map();
    for (let i = 0; i < n; i++) {
      if (this.dodging.has(i) || (this.passing && this.passing.has(i)) || (this.recovering && this.recovering.has(i))) continue;
      const j = this.headOnOf(i, cars);
      if (j < 0) continue;
      const me = cars[i], o = cars[j], c = Math.cos(me.h), s = Math.sin(me.h);
      const closing = me.v - o.v * Math.cos(o.h - me.h);   // speed at which the gap shrinks
      const lon = (o.x - me.x) * c + (o.y - me.y) * s, gap = lon - (me.len + o.len) / 2;
      if (Math.abs(o.v) < 1 || closing < DODGE.closingMps || gap / closing > DODGE.ttcS) continue;
      // to the right only, clear of kerbs and of every other car: swerving left put cars into the oncoming lane.
      // No room on the right: no dodge, the policy brakes as it would anyway.
      const others = cars.map((car, k) => (k === j ? { ...car, x: 1e9, y: 1e9 } : car));
      // as a driver would: onto the pavement if need be (kerbs may be crossed), but clear of houses, trees, lamp
      // posts, walls and water (your car's obstacles) and of every other car
      const off = DODGE.offsets.find((d) => {
        const poses = this.dodgePoses(me, -d);
        return this.rolloutClear(i, poses, others, g, false, 0.3) && this.posesFree(poses, me.len, me.wid, 0.3);
      });
      if (off !== undefined) {
        this.dodging.set(i, { other: j, offset: -off, x0: me.x, y0: me.y, h0: me.h, t0: this.simTime });
        this.dodgeCount = (this.dodgeCount || 0) + 1;
      }
    }
  }

  // poses pulling aside by `offset` (left +) from car me's current pose over DODGE.rampM and holding it 6 m more
  // Rear-axle poses [x, y, h] (sim frame) whose body (centre pivot * len ahead) touches none of the static obstacles
  // of the human car: walls of the buildings, tree trunks, lamp posts, river banks, parapets, platforms.
  posesFree(poses, len, wid, pivot = 0) {
    if (!this.obstacles) return true;
    for (const [x, y, h] of poses) {
      const cx = x + Math.cos(h) * pivot * len, cy = y + Math.sin(h) * pivot * len;
      for (const shape of this.obstacles.near(cx, cy)) if (Obstacles.separate(cx, cy, h, len / 2 + 0.2, wid / 2 + 0.15, shape)) return false;
    }
    return true;
  }

  dodgePoses(me, offset) {
    const c = Math.cos(me.h), s = Math.sin(me.h), lat = (a) => offset * Math.min(1, a / DODGE.rampM) ** 2 * (3 - 2 * Math.min(1, a / DODGE.rampM));
    const poses = [];
    const back = 0.3 * me.len;   // the path of the rear axle (rolloutClear pivot 0.3)
    for (let a = 0.5; a <= DODGE.rampM + 6; a += 0.5) {
      const l0 = lat(a), l1 = lat(a + 0.5);
      poses.push([me.x + c * (a - back) - s * l0, me.y + s * (a - back) + c * l0, me.h + Math.atan2(l1 - l0, 0.5)]);
    }
    return poses;
  }

  driveDodges(actions) {
    if (!this.dodging || !this.dodging.size) return actions;
    const cars = this.carList(), dt = this.config.dt;
    let out = actions;
    for (const [i, d] of [...this.dodging]) {
      if (i >= cars.length || d.other >= cars.length || this.simTime - d.t0 > DODGE.giveUpS) { this.dodging.delete(i); continue; }
      const me = cars[i], o = cars[d.other], c = Math.cos(d.h0), s = Math.sin(d.h0);
      const myLon = (me.x - d.x0) * c + (me.y - d.y0) * s, oLon = (o.x - d.x0) * c + (o.y - d.y0) * s;
      // done when the other car is past (behind our rear) or has stopped coming
      if (oLon < myLon - (me.len + o.len) / 2 || (Math.abs(o.v) < 0.3 && this.simTime - d.t0 > 2)) { this.dodging.delete(i); continue; }
      const ramp = (a) => { const u = Math.min(1, Math.max(0, a / DODGE.rampM)); return d.offset * u * u * (3 - 2 * u); };
      const at = myLon + Math.max(4, 1.6 * Math.abs(me.v)), L = ramp(at);
      const dx = d.x0 + c * at - s * L - me.x, dy = d.y0 + s * at + c * L - me.y;
      const ly = -dx * Math.sin(me.h) + dy * Math.cos(me.h), kMax = Math.tan(0.55) / (0.6 * me.len);
      const kappa = Math.max(-kMax, Math.min(kMax, 2 * ly / Math.max(dx * dx + dy * dy, 1)));
      const myLat = -(me.x - d.x0) * s + (me.y - d.y0) * c;   // where the car actually is (the target point leads it)
      const pulledOver = Math.abs(myLat) >= 0.85 * Math.abs(d.offset);
      const targetV = pulledOver || this.somethingAhead(i, d.other, cars) ? 0 : DODGE.speed;   // aside, then wait for it to pass
      const jLat = Math.max(-4, Math.min(4, (kappa * Math.max(Math.abs(me.v), 1) ** 2 - me.aLat) / dt));
      const aTarget = Math.max(-5, Math.min(1.5, 1.5 * (targetV - me.v)));
      let jLong = Math.max(-15, Math.min(4, (aTarget - me.aLong) / Math.max(dt, 0.05)));
      if (me.v < 0.2 && targetV > 0 && jLong < 1.6) jLong = 1.6;
      if (out === actions) out = Float32Array.from(actions);
      out[2 * i] = jLong < 0 ? jLong / 15 : jLong / 4;
      out[2 * i + 1] = jLat / 4;
    }
    return out;
  }

  // another car (not the blocker) within 6 m ahead of the passing car's nose, in its path
  somethingAhead(i, j, cars) {
    const me = cars[i], c = Math.cos(me.h), s = Math.sin(me.h);
    for (let k = 0; k < cars.length; k++) {
      if (k === i || k === j) continue;
      const rx = cars[k].x - me.x, ry = cars[k].y - me.y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
      if (lon > 0 && lon < me.len / 2 + cars[k].len / 2 + 6 && Math.abs(lat) < (me.wid + cars[k].wid) / 2 + 0.3) return true;
    }
    return false;
  }

  oncoming(i, j, offset, cars) {
    const me = cars[i], b = cars[j], c = Math.cos(b.h), s = Math.sin(b.h);
    const myLon = (me.x - b.x) * c + (me.y - b.y) * s;
    for (let k = 0; k < cars.length; k++) {
      if (k === i || k === j) continue;
      const rx = cars[k].x - b.x, ry = cars[k].y - b.y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
      if (Math.abs(lat - offset) < 2.2 && lon > myLon && lon < myLon + PASS.oncomingM && (Math.cos(cars[k].h - b.h) < 0 || lon < myLon + 10)) return true;
    }
    return false;
  }

  drivePasses(actions) {
    if (!this.passing || !this.passing.size) return actions;
    const cars = this.carList(), dt = this.config.dt;
    let out = actions;
    for (const [i, p] of [...this.passing]) {
      const j = p.blocker;
      if (i >= cars.length || j >= cars.length || this.simTime - p.t0 > PASS.giveUpS) { this.passing.delete(i); continue; }
      if (p.faceH !== null && p.faceH !== undefined && Math.abs(cars[j].v) > 0.5) { this.passing.delete(i); continue; }   // it drives off
      const view = p.faceH !== null && p.faceH !== undefined ? this.turnedFor(cars, j, p.faceH) : cars;
      const me = cars[i], b = view[j], c = Math.cos(b.h), s = Math.sin(b.h);
      const lon = (me.x - b.x) * c + (me.y - b.y) * s;
      const rear = -(me.len + b.len) / 2, front = b.len / 2 + PASS.clearAfterM;
      if (lon > front) { this.passing.delete(i); this.passDone = (this.passDone || 0) + 1; continue; }   // past: the policy pulls back into its lane
      let targetV, kappa;
      if (p.reverse && lon > rear - PASS.minGapM) { targetV = -1.5; kappa = 0; }   // too close to steer out: back off
      else {
        if (p.reverse) { p.reverse = false; p.start = lon; }
        const look = Math.max(5, 1.6 * Math.abs(me.v)), rampEnd = Math.max(rear - 0.5, p.start + 5.5);
        const lateral = (at) => {
          if (at >= front) return p.offset * Math.max(0, 1 - (at - front) / 8);
          const u = Math.min(Math.max((at - p.start) / Math.max(rampEnd - p.start, 1e-3), 0), 1);
          return p.offset * u * u * (3 - 2 * u);
        };
        const at = lon + look, L = lateral(at);
        const dx = b.x + c * at - s * L - me.x, dy = b.y + s * at + c * L - me.y;
        const ly = -dx * Math.sin(me.h) + dy * Math.cos(me.h);
        kappa = 2 * ly / Math.max(dx * dx + dy * dy, 1);
        targetV = this.oncoming(i, j, p.offset, view) || this.somethingAhead(i, j, cars) ? 0 : PASS.speed;
      }
      const kMax = Math.tan(0.55) / (0.6 * me.len);
      kappa = Math.max(-kMax, Math.min(kMax, kappa));
      const aLatTarget = kappa * Math.max(Math.abs(me.v), 1) ** 2 * (me.v >= 0 ? 1 : -1);
      const jLat = Math.max(-4, Math.min(4, (aLatTarget - me.aLat) / dt));
      const aTarget = Math.max(-4, Math.min(2, 1.2 * (targetV - me.v)));
      let jLong = Math.max(-15, Math.min(4, (aTarget - me.aLong) / Math.max(dt, 0.05)));
      if (me.v < 0.2 && targetV > 0 && jLong < 1.6) jLong = 1.6;   // out of the standstill deadband
      if (me.v > -0.2 && targetV < 0 && jLong > -1.6) jLong = -1.6;
      if (out === actions) out = Float32Array.from(actions);
      out[2 * i] = jLong < 0 ? jLong / 15 : jLong / 4;
      out[2 * i + 1] = jLat / 4;
    }
    return out;
  }

  // ------------------------------------------------------------------ recovery (see RECOVER)
  startRecoveries() {
    if (!this.stillSeconds) return;
    this.recovering ||= new Map(); this.recoverUntil ||= new Map();
    const cars = this.carList(), n = this.config.num_agents, g = this.laneGraph();
    for (let i = 0; i < n; i++) {
      if ((this.stuckSeconds ? this.stuckSeconds[i] : this.stillSeconds[i]) < RECOVER.stillS || this.recovering.has(i) || (this.passing && this.passing.has(i))) continue;
      const slot = this.activeIndices[i];
      if ((this.recoverUntil.get(slot) ?? -1) > this.simTime) continue;
      const me = cars[i];
      if (this.lightAhead(me.x, me.y, me.h) || this.trafficNear(i, cars)) continue;
      const front = this.carInFront(i, cars, 12);
      // a queue (or a car moving off) ahead: wait; a car facing this one that stands too: a standoff, recover
      if (front >= 0 && (Math.cos(cars[front].h - me.h) > Math.cos(Math.PI / 4) || this.stillSeconds[front] < RECOVER.stillS)) continue;
      this.recoverUntil.set(slot, this.simTime + RECOVER.cooldownS);
      const plan = this.planRecovery(i, me, cars, g);
      if (plan) {
        this.recovering.set(i, { ...plan, cum: cumulative(plan.path), t0: this.simTime, slot, start: [me.x, me.y] });
        this.recoverCount = (this.recoverCount || 0) + 1;
      }
    }
  }

  // forward onto a lane if possible, else back up RECOVER.reverseM straight first
  planRecovery(i, me, cars, g) {
    for (const path of this.recoveryPaths(me, g)) {
      const poses = this.rollout(me, path);
      if (poses && this.rolloutClear(i, poses.slice(1), cars, g)) return { path, poses, rev: null };
    }
    const rev = [[me.x, me.y, me.h]];
    for (let d = 0.4; d <= RECOVER.reverseM + 1e-6; d += 0.4) rev.push([me.x - Math.cos(me.h) * d, me.y - Math.sin(me.h) * d, me.h]);
    if (!this.rolloutClear(i, rev.slice(1), cars, g)) return null;
    const [rx, ry, rh] = rev[rev.length - 1], moved = { ...me, x: rx, y: ry, h: rh };
    for (const path of this.recoveryPaths(moved, g)) {
      const poses = this.rollout(moved, path);
      if (poses && this.rolloutClear(i, poses.slice(1), cars, g)) return { path, poses, rev };
    }
    return null;
  }

  // index of the nearest car in front within reach (corridor of 2.6 m either side), or -1
  carInFront(i, cars, reach) {
    const me = cars[i], c = Math.cos(me.h), s = Math.sin(me.h);
    let best = -1, bestLon = Infinity;
    for (let k = 0; k < cars.length; k++) {
      if (k === i) continue;
      const rx = cars[k].x - me.x, ry = cars[k].y - me.y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
      if (lon > 1 && lon < reach && Math.abs(lat) < 2.6 && lon < bestLon) { best = k; bestLon = lon; }
    }
    return best;
  }

  // another car within gap of car i's nose (the real car lags the planned manoeuvre)
  noseContact(i, cars, gap = 1.5) {
    const me = cars[i], c = Math.cos(me.h), s = Math.sin(me.h);
    for (let k = 0; k < cars.length; k++) {
      if (k === i) continue;
      const rx = cars[k].x - me.x, ry = cars[k].y - me.y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
      if (lon > 0 && lon < (me.len + cars[k].len) / 2 + gap && Math.abs(lat) < (me.wid + cars[k].wid) / 2 + 0.2) return true;
    }
    return false;
  }

  // a moving car close by: the standing car may be yielding to it
  trafficNear(i, cars) {
    const me = cars[i];
    return cars.some((car, k) => k !== i && Math.abs(car.v) > 1 && Math.hypot(car.x - me.x, car.y - me.y) < RECOVER.trafficM);
  }

  // lane polylines from the lane points in front of the car that are cheapest to steer onto, best first, one per lane
  recoveryPaths(me, g, tries = 6) {
    const c = Math.cos(me.h), s = Math.sin(me.h), cands = [];
    for (const [lane, arc, px, py, ph] of g.samples(me.x, me.y, RECOVER.searchM)) {
      const rx = px - me.x, ry = py - me.y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
      const dh = Math.atan2(Math.sin(ph - me.h), Math.cos(ph - me.h));
      if (lon < me.len / 2 + 2 || Math.abs(dh) > 110 * Math.PI / 180 || Math.abs(lat) > 1 + lon * 0.9) continue;
      cands.push([Math.abs(lat) + 5 * (1 - Math.cos(dh)) + 0.15 * Math.abs(lon - 9), lane, arc]);
    }
    cands.sort((a, b) => a[0] - b[0]);
    const seen = new Set(), paths = [];
    for (const [, lane0, arc0] of cands) {
      if (seen.has(lane0)) continue;
      seen.add(lane0);
      let lane = lane0, arc = arc0, need = RECOVER.pathM;
      const pts = [];
      while (need > 0) {
        const L = g.lanes[lane];
        L.pts.forEach((p, j) => { if (L.cum[j] >= arc && L.cum[j] <= arc + need) pts.push([p[0], p[1]]); });
        need -= Math.min(L.length - arc, need);
        if (need <= 0 || !L.exits.length) break;
        lane = L.exits[Math.floor(stallUniform(this.stepCount, lane + 7) * L.exits.length)]; arc = 0;
      }
      if (pts.length >= 3) paths.push(pts);
      if (seen.size >= tries) break;
    }
    return paths;
  }

  // [curvature, nearest index, its distance, heading error, arc there] of pure pursuit along a path
  pursuit(x, y, h, v, path, cum) {
    let j = 0, d = Infinity;
    path.forEach((p, k) => { const e = Math.hypot(p[0] - x, p[1] - y); if (e < d) { d = e; j = k; } });
    let t = j; const want = cum[j] + Math.max(4, 1.5 * Math.abs(v));
    while (t < path.length - 1 && cum[t] < want) t++;
    const dx = path[t][0] - x, dy = path[t][1] - y, ly = -dx * Math.sin(h) + dy * Math.cos(h);
    const a = path[Math.max(j - 1, 0)], b = path[Math.min(j + 1, path.length - 1)], ph = Math.atan2(b[1] - a[1], b[0] - a[0]);
    return [2 * ly / Math.max(dx * dx + dy * dy, 1), j, d, Math.abs(Math.atan2(Math.sin(ph - h), Math.cos(ph - h))), cum[j]];
  }

  // poses of a kinematic car pursuing the path at RECOVER.speed until it is on the lane, or null
  rollout(me, path) {
    const cum = cumulative(path), kMax = Math.tan(0.55) / (0.6 * me.len), dt = 0.2, poses = [[me.x, me.y, me.h]];
    let x = me.x, y = me.y, h = me.h;
    for (let n = 0; n < RECOVER.giveUpS / dt; n++) {
      const [k, j, d, herr, along] = this.pursuit(x, y, h, RECOVER.speed, path, cum);
      if ((along >= RECOVER.doneM && d < 1 && herr < 15 * Math.PI / 180) || j >= path.length - 2) return j < path.length - 2 || d < 1.5 ? poses : null;
      const step = RECOVER.speed * dt;
      h += Math.max(-kMax, Math.min(kMax, k)) * step; x += Math.cos(h) * step; y += Math.sin(h) * step;
      poses.push([x, y, h]);
    }
    return null;
  }

  // no road edge crossed by the car's outline (with margin) and no other car touched along the poses
  // pivot: the poses are the path of a point `pivot * len` behind the body centre (0.3: the rear axle, about which a
  // car turns; a path for the centre rotated the body about its middle and swung the rear over the curb)
  rolloutClear(i, poses, cars, g, edges = true, pivot = 0) {
    const me = cars[i], circles = (x, y, h, len) => [-len / 3, 0, len / 3].map((o) => [x + Math.cos(h) * o, y + Math.sin(h) * o]);
    for (const [px, py, h] of poses) {
      const x = px + Math.cos(h) * pivot * me.len, y = py + Math.sin(h) * pivot * me.len;
      if (edges) {
        const c = Math.cos(h), s = Math.sin(h), hl = me.len / 2 + 0.1, hw = me.wid / 2 + 0.1;
        const q = [[hl, hw], [hl, -hw], [-hl, -hw], [-hl, hw]].map(([a, b]) => [x + c * a - s * b, y + s * a + c * b]);
        for (const [ax, ay, bx, by] of g.edgesNear(x, y, me.len / 2 + 0.5)) {
          for (let k = 0; k < 4; k++) if (segmentsCross(q[k][0], q[k][1], q[(k + 1) % 4][0], q[(k + 1) % 4][1], ax, ay, bx, by)) return false;
        }
      }
      const mine = circles(x, y, h, me.len), r1 = me.wid / 2 + 0.25;
      for (let k = 0; k < cars.length; k++) {
        const o = cars[k];
        if (k === i || Math.hypot(o.x - x, o.y - y) > (me.len + o.len) / 2 + 1) continue;
        const theirs = circles(o.x, o.y, o.h, o.len), r2 = o.wid / 2 + 0.25;
        for (const [ax, ay] of mine) for (const [bx, by] of theirs) if (Math.hypot(ax - bx, ay - by) < r1 + r2) return false;
      }
    }
    return true;
  }

  driveRecoveries(actions) {
    if (!this.recovering || !this.recovering.size) return actions;
    const cars = this.carList(), dt = this.config.dt, g = this.laneGraph(), [ox, oy, oz] = this.worldOffset;
    let out = actions;
    for (const [i, r] of [...this.recovering]) {
      if (i >= this.config.num_agents || this.simTime - r.t0 > RECOVER.giveUpS || (this.passing && this.passing.has(i))) { this.recovering.delete(i); continue; }
      const me = cars[i], P = r.path;
      if (r.rev) {
        if (Math.hypot(me.x - r.start[0], me.y - r.start[1]) < RECOVER.reverseM - 0.3) {
          let q = 0, best = Infinity;
          r.rev.forEach((p, k) => { const e = Math.hypot(p[0] - me.x, p[1] - me.y); if (e < best) { best = e; q = k; } });
          const targetV = this.rolloutClear(i, r.rev.slice(q + 1, q + 8), cars, g, false) ? -RECOVER.reverseSpeed : 0;
          const jLat = Math.max(-4, Math.min(4, (0 - me.aLat) / dt));
          const aTarget = Math.max(-2, Math.min(2, 1.2 * (targetV - me.v)));
          let jLong = Math.max(-15, Math.min(4, (aTarget - me.aLong) / Math.max(dt, 0.05)));
          if (me.v > -0.2 && targetV < 0 && jLong > -1.6) jLong = -1.6;
          if (out === actions) out = Float32Array.from(actions);
          out[2 * i] = jLong < 0 ? jLong / 15 : jLong / 4;
          out[2 * i + 1] = jLat / 4;
          continue;
        }
        r.rev = null;   // backed up: now forward onto the lane
      }
      let [kappa, j, d, herr, along] = this.pursuit(me.x, me.y, me.h, me.v, P, r.cum);
      if (!r.track) {
        // steer along the simulated manoeuvre (feasible for a car), then on along the lane
        const last = r.poses[r.poses.length - 1];
        let kEnd = 0, best = Infinity;
        P.forEach((p, k) => { const e = Math.hypot(p[0] - last[0], p[1] - last[1]); if (e < best) { best = e; kEnd = k; } });
        r.track = [...r.poses.map((p) => [p[0], p[1]]), ...P.slice(kEnd + 1)];
        r.trackCum = cumulative(r.track);
      }
      kappa = this.pursuit(me.x, me.y, me.h, Math.min(Math.abs(me.v), 2), r.track, r.trackCum)[0];
      if ((along >= RECOVER.doneM && d < 1 && herr < 15 * Math.PI / 180) || j >= P.length - 2) {
        // on the lane: back to the policy, with a goal at the end of the path
        const { f32 } = this.engine.frame(), z = f32[r.slot * ENGINE_FRAME.F32 + 2];
        const a = P[P.length - 2], b = P[P.length - 1], n = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        this.engine.setAgentGoal(r.slot, b[0] + ox, b[1] + oy, z + oz, (b[0] - a[0]) / n, (b[1] - a[1]) / n);
        this.recovering.delete(i); this.recoverDone = (this.recoverDone || 0) + 1;
        continue;
      }
      // the next ~2.5 s of the planned manoeuvre must be free of other cars (they move)
      let q = 0, best = Infinity;
      r.poses.forEach((p, k) => { const e = Math.hypot(p[0] - me.x, p[1] - me.y); if (e < best) { best = e; q = k; } });
      const targetV = this.rolloutClear(i, r.poses.slice(q + 1, q + 14), cars, g, false) && !this.noseContact(i, cars) ? RECOVER.speed : 0;
      const kMax = Math.tan(0.55) / (0.6 * me.len);
      kappa = Math.max(-kMax, Math.min(kMax, kappa));
      const jLat = Math.max(-4, Math.min(4, (kappa * Math.max(Math.abs(me.v), 1) ** 2 - me.aLat) / dt));
      const aTarget = Math.max(-4, Math.min(1.5, 1.2 * (targetV - me.v)));
      let jLong = Math.max(-15, Math.min(4, (aTarget - me.aLong) / Math.max(dt, 0.05)));
      if (me.v < 0.2 && targetV > 0 && jLong < 1.6) jLong = 1.6;
      if (out === actions) out = Float32Array.from(actions);
      out[2 * i] = jLong < 0 ? jLong / 15 : jLong / 4;
      out[2 * i + 1] = jLat / 4;
    }
    return out;
  }

  // a red or yellow light's stop line within lightAheadM ahead: the car (or its queue) is waiting, leave it
  lightAhead(x, y, heading) {
    const traffic = this.scene.traffic || [];
    if (!traffic.length) return false;
    const states = this.engine.trafficStates(), cx = Math.cos(heading), cy = Math.sin(heading);
    for (const element of traffic) {
      if (element.type !== 1 || !(states[element.id] === 1 || states[element.id] === 2)) continue;
      const [x1, y1, , x2, y2] = element.line;
      const dx = (x1 + x2) / 2 - x, dy = (y1 + y2) / 2 - y, dist = Math.hypot(dx, dy);
      if (dist < UNSTICK.lightAheadM && (dist < 3 || (dx * cx + dy * cy) / dist > UNSTICK.lightConeCos)) return true;
    }
    return false;
  }

  // policy agent nearest to the map centre (or the scene's "start" point)
  centralAgent() {
    const [x0, y0, x1, y1] = this.scene.bounds || [0, 0, 0, 0];
    const [tx, ty] = this.scene.start || [(x0 + x1) / 2, (y0 + y1) / 2];
    const F = ENGINE_FRAME.F32, { f32 } = this.engine.frame();
    let best = 0, bestD = Infinity;
    for (let i = 0; i < this.config.num_agents; i++) {
      const s = this.activeIndices[i], d = Math.hypot(f32[s * F] - tx, f32[s * F + 1] - ty);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  // a lane point with room around it and out of sight of the camera (focused car and your car)
  freeLanePoint(f32) {
    const F = ENGINE_FRAME.F32, n = this.config.num_agents;
    const lanes = (this.scene.lanes || []).filter((lane) => lane.pts && lane.pts.length >= 2 && !lane.manual);
    if (!lanes.length) return null;
    const watched = [this.activeIndices[Math.min(Math.max(this.focus, 0), n - 1)]].map((s) => [f32[s * F], f32[s * F + 1]]);
    const manual = this.manualPose();
    if (manual) watched.push([manual.x, manual.y]);
    for (let attempt = 0; attempt < 60; attempt++) {
      const lane = lanes[Math.floor(stallUniform(this.stepCount + attempt, 7) * lanes.length)];
      const k = Math.floor(stallUniform(this.stepCount + attempt, 11) * (lane.pts.length - 1));
      const [x0, y0, z0] = lane.pts[k], [x1, y1] = lane.pts[k + 1];
      if (watched.some(([wx, wy]) => Math.hypot(wx - x0, wy - y0) < UNSTICK.hiddenM)) continue;
      let clear = true;
      for (let i = 0; i < n && clear; i++) { const s = this.activeIndices[i]; if (Math.hypot(f32[s * F] - x0, f32[s * F + 1] - y0) < UNSTICK.clearanceM) clear = false; }
      if (clear) return [x0, y0, z0, Math.atan2(y1 - y0, x1 - x0)];
    }
    return null;
  }

  integrateManual(dt) {
    const [ox, oy, oz] = this.worldOffset;
    this.manual.integrate(dt, (x, y, z) => this.heights.height(x - ox, y - oy, z - oz) + oz, (car) => this.obstacles?.resolve(car, this.worldOffset));
    this.manualClock += dt;
  }

  // Called by the client every animation frame: your car moves in real time, not in 0.3 s policy steps.
  // It may run at most half a step ahead of the engine (if the policy is slower than real time, it waits).
  advanceManual(realDt) {
    if (!this.manual || this.paused) return;
    const budget = 1.5 * this.config.dt - this.manualClock;
    const dt = Math.min(realDt * this.speedFactor, budget);
    if (dt > 1e-4) this.integrateManual(dt);
  }

  // Live pose of your car in the sim frame, for rendering between engine steps.
  manualPose() {
    if (!this.manual) return null;
    const [ox, oy, oz] = this.worldOffset, car = this.manual;
    return {
      slot: this.manualSlot, x: car.x - ox, y: car.y - oy, z: car.z - oz, h: car.heading, v: car.speed, st: car.steer,
      gear: car.input.reverse ? "R" : car.gear, rpm: car.rpm, slip: car.slip, impact: car.impact, impacts: car.impactCount,
      ax: car.accel, ay: car.latAccelAvg, vy: car.vy, throttle: car.input.throttle, brake: car.input.brake,
    };
  }

  // Your car stays out of the town until you take the wheel: standing in a lane it is an obstacle the traffic
  // queues behind and swings into the oncoming lane to pass. Parked far off the map, nobody sees it.
  parkManual() {
    this.spawnManual({ x: 1e4, y: 1e4, h: 0 });
    this.manualParked = true;
  }

  // Where your car appears: when you take the wheel, at the site's start (config.manual_start, baked with
  // --manual-start: the old town) or else near the car the camera follows; P puts it back near where it is.
  manualStartSpot(near = "start") {
    const start = this.config.manual_start;
    if (near === "start" && start) return this.gapNear(start[0], start[1], 0, 260, true);
    if (near === "here" && this.manual && !this.manualParked) {
      const [ox, oy] = this.worldOffset;
      return this.gapNear(this.manual.x - ox, this.manual.y - oy, 0, 120);
    }
    const n = this.config.num_agents, focus = this.carList()[Math.min(Math.max(this.focus, 0), n - 1)];
    return focus ? this.gapNear(focus.x, focus.y, 15, 120) : null;
  }

  // The nearest free stretch of lane from (px, py) within [minD, maxD] m, away from junctions, with nobody within
  // 30 m behind or 12 m ahead (they would drive into a car that pops up in front of them). null: none.
  gapNear(px, py, minD, maxD, facing = false) {
    const cars = this.carList().slice(0, this.config.num_agents);
    const candidates = [];
    for (const lane of this.scene.lanes || []) {
      const pts = lane.pts || [];
      // not on a junction connector (short) and not in the first or last 8 m of a lane: the junction check below
      // knows only the policy map's junctions, not those of the roads for your car only
      const arc = [0];
      for (let k = 1; k < pts.length; k++) arc.push(arc[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
      const total = arc[arc.length - 1];
      if (total < 20) continue;
      for (let k = 0; k + 1 < pts.length; k++) {
        if (arc[k] < 8 || total - arc[k] < 8) continue;
        const d = Math.hypot(pts[k][0] - px, pts[k][1] - py);
        if (d < minD || d > maxD) continue;
        const h = Math.atan2(pts[k + 1][1] - pts[k][1], pts[k + 1][0] - pts[k][0]);
        // facing: rather a lane that drives towards the spot (you see the station ahead) than one leaving it
        const away = facing && d > 20 && Math.cos(h - Math.atan2(py - pts[k][1], px - pts[k][0])) < 0 ? 60 : 0;
        candidates.push([d + away, pts[k][0], pts[k][1], h]);
      }
    }
    candidates.sort((a, b) => a[0] - b[0]);
    for (const [, x, y, h] of candidates) {
      if (this.nearJunction(x, y)) continue;
      const c = Math.cos(h), s = Math.sin(h);
      const busy = cars.some((o) => {
        const rx = o.x - x, ry = o.y - y, lon = rx * c + ry * s, lat = -rx * s + ry * c;
        return Math.hypot(rx, ry) < 7 || (Math.abs(lat) < 2.5 && lon > -30 && lon < 12);
      });
      if (!busy) return { x, y, h };
    }
    return null;
  }

  spawnManual(at = null) {
    const { f32 } = this.engine.frame();
    const F = ENGINE_FRAME.F32, slot = this.activeIndices[Math.min(Math.max(this.focus, 0), this.config.num_agents - 1)];
    const heading = at ? at.h : f32[slot * F + 3];
    const x = at ? at.x : f32[slot * F] - MANUAL.spawnBehind * Math.cos(heading), y = at ? at.y : f32[slot * F + 1] - MANUAL.spawnBehind * Math.sin(heading);
    const z = this.heights.height(x, y, f32[slot * F + 2]);
    const [ox, oy, oz] = this.worldOffset;
    const input = this.manual?.input;
    this.manual = new ManualVehicle(x + ox, y + oy, z + oz, heading);
    if (input) this.manual.input = input;
    this.manualClock = 0;
    this.manualWritten = { speed: 0, heading, time: this.simTime ?? 0 };
    this.engine.setAgentSize(this.config.num_agents, MANUAL.length, MANUAL.width); // static slots follow the active agents
    this.writeManual();
  }

  writeManual() {
    const car = this.manual, last = this.manualWritten, now = this.simTime;
    const span = now - last.time > 1e-6 ? now - last.time : this.config.dt;
    const accel = now > last.time ? (car.speed - last.speed) / span : car.accel;
    const yawRate = now > last.time ? Math.atan2(Math.sin(car.heading - last.heading), Math.cos(car.heading - last.heading)) / span : car.yawRate;
    const [wvx, wvy] = car.worldVelocity();
    this.engine.setAgentState(this.config.num_agents, {
      x: car.x, y: car.y, z: car.z, heading: car.heading, vx: wvx, vy: wvy,
      yawRate, accel, steering: car.steer,
    });
    this.manualWritten = { speed: car.speed, heading: car.heading, time: now };
  }

  frame() {
    const { count, f32, i32 } = this.engine.frame();
    const F = ENGINE_FRAME.F32, I = ENGINE_FRAME.I32, round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;
    const agents = [];
    for (let slot = 0; slot < count; slot++) {
      const f = f32.subarray(slot * F, slot * F + F), n = i32.subarray(slot * I, slot * I + I);
      if (!n[1]) continue;
      const idx = n[2] ? n[5] : -1;
      agents.push({
        slot, id: slot, type: n[0], ctrl: slot === this.manualSlot ? "manual" : idx >= 0 ? "policy" : "static", idx,
        x: round(f[0], 3), y: round(f[1], 3), z: round(f[2], 3), h: round(f[3], 4), l: round(f[4], 2), w: round(f[5], 2),
        v: round(f[6], 2), st: round(f[7], 3), a: round(f[8], 2), stopped: n[3], removed: n[4],
        col: n[6], off: n[7], red: n[8], goal: n[9],
      });
    }
    const focus = Math.min(Math.max(this.focus, 0), this.config.num_agents - 1);
    const focusSlot = this.activeIndices[focus];
    const focusInfo = { agent: focus, slot: focusSlot, goals: this.engine.goals(focusSlot).map(([x, y]) => [round(x, 2), round(y, 2)]) };
    const output = this.output;
    if (output) {
      const k = output.numActions, probs = Array.from(output.probs.subarray(focus * k, (focus + 1) * k), (p) => round(p, 4));
      focusInfo.probs = probs;
      focusInfo.action = probs.indexOf(Math.max(...probs));
      const d = this.config.action_dim;
      focusInfo.env_action = Array.from(output.actions.subarray(focus * d, (focus + 1) * d), (v) => round(v, 4));
    }
    const numObs = this.config.num_obs;
    focusInfo.obs = decodeObservation(this.engine.observations().subarray(focus * numObs, (focus + 1) * numObs), this.config.obs_layout);
    const manual = this.manual ? { slot: this.manualSlot, v: round(this.manual.speed, 2), steer: round(this.manual.steer, 3), reverse: this.manual.input.reverse } : null;
    return { step: this.stepCount, t: round(this.simTime, 3), agents, lights: this.engine.trafficStates(), focus: focusInfo, manual };
  }

  async loop() {
    for (;;) {
      const shouldStep = !this.paused || this.pendingSteps > 0;
      const started = performance.now();
      if (shouldStep) {
        this.pendingSteps = Math.max(0, this.pendingSteps - 1);
        try {
          await this.step();
          this.publish(this.frame());
        } catch (error) {
          console.error(error);
          this.paused = true;
          const frame = this.frame();
          frame.error = `${error.name}: ${error.message}`;
          this.publish(frame);
        }
      }
      const period = shouldStep ? (1000 * this.config.dt) / this.speedFactor : 50;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, period - (performance.now() - started))));
    }
  }

  async control(command) {
    let republish = false;
    const action = command.cmd;
    if (command.manual && this.manual) {
      const m = command.manual;
      this.manual.input = {
        throttle: Number(m.throttle || 0), brake: Number(m.brake || 0), steer: Number(m.steer || 0), reverse: !!m.reverse,
        grip: Number(m.grip ?? 1), analog: !!m.analog,
      };
    }
    if (action === "pause") { this.paused = true; republish = true; }
    else if (action === "resume") this.paused = false;
    else if (action === "toggle_pause") { this.paused = !this.paused; republish = true; }
    else if (action === "step") { this.paused = true; this.pendingSteps += 1; }
    else if (action === "speed") { this.speedFactor = Math.min(MAX_SPEED, Math.max(MIN_SPEED, Number(command.value ?? 1))); republish = true; }
    else if (action === "focus") { this.focus = ((Number(command.value) % this.config.num_agents) + this.config.num_agents) % this.config.num_agents; republish = true; }
    else if ((action === "respawn_manual" || (action === "take_manual" && this.manualParked)) && this.manualEnabled) {
      this.spawnManual(this.manualStartSpot(action === "respawn_manual" ? "here" : "start"));
      this.manualParked = false;
      this.manualWanted = true;
      this.engine.recomputeObservations();
      republish = true;
    } else if (action === "park_manual" && this.manualEnabled) {
      this.parkManual();
      this.manualWanted = false;
      this.engine.recomputeObservations();
      republish = true;
    } else if (action === "reset") {
      await this.reset(random63());
      const frame = this.frame();
      frame.reset = true;
      this.publish(frame);
    }
    if (republish) this.publish(this.frame());
    return { ok: true, paused: this.paused, speed_factor: this.speedFactor };
  }
}

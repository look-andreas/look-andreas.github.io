// PufferDrive engine (drive.h) compiled to WebAssembly: see sim3d/wasm/build.py and wasm_api.c.
// Works in browsers and in Node (tests). The engine needs only six WASI calls; they are shimmed here.

const FRAME_F32 = 12, FRAME_I32 = 10;

function wasiShim(getMemory, log) {
  let pending = "";
  const flush = (text) => {
    pending += text;
    let newline;
    while ((newline = pending.indexOf("\n")) >= 0) { log(pending.slice(0, newline)); pending = pending.slice(newline + 1); }
  };
  return {
    fd_write(fd, iovs, iovsLength, writtenPtr) {
      const memory = getMemory();
      const view = new DataView(memory.buffer);
      let written = 0, text = "";
      for (let i = 0; i < iovsLength; i++) {
        const pointer = view.getUint32(iovs + 8 * i, true), length = view.getUint32(iovs + 8 * i + 4, true);
        text += new TextDecoder().decode(new Uint8Array(memory.buffer, pointer, length));
        written += length;
      }
      flush(text);
      view.setUint32(writtenPtr, written, true);
      return 0;
    },
    fd_close: () => 0,
    fd_seek: () => 70, // ESPIPE: only fmemopen streams are used, and they never reach WASI
    fd_fdstat_get(fd, statPtr) {
      const view = new DataView(getMemory().buffer);
      view.setUint8(statPtr, 2); // character device
      view.setUint16(statPtr + 2, 0, true);
      view.setBigUint64(statPtr + 8, 0n, true);
      view.setBigUint64(statPtr + 16, 0n, true);
      return 0;
    },
    fd_filestat_get: () => 8, // EBADF: the engine only stats its in-memory map stream
    proc_exit(code) { throw new Error(`engine exited with code ${code}`); },
    random_get(pointer, length) {
      const bytes = new Uint8Array(getMemory().buffer, pointer, length);
      for (let i = 0; i < length; i++) bytes[i] = (Math.random() * 256) | 0;
      return 0;
    },
  };
}

export class DriveEngine {
  static async load(wasmSource, { log = (line) => console.warn(`[drive.wasm] ${line}`) } = {}) {
    let instance;
    const imports = { wasi_snapshot_preview1: wasiShim(() => instance.exports.memory, log) };
    if (wasmSource instanceof WebAssembly.Module) {
      instance = await WebAssembly.instantiate(wasmSource, imports);   // compiled once, shared with the workers
    } else {
      const bytes = wasmSource instanceof ArrayBuffer || ArrayBuffer.isView(wasmSource) ? wasmSource : await (await fetch(wasmSource)).arrayBuffer();
      ({ instance } = await WebAssembly.instantiate(bytes, imports));
    }
    instance.exports._initialize?.();
    return new DriveEngine(instance);
  }

  constructor(instance) {
    this.x = instance.exports;
    this.encoder = new TextEncoder();
  }

  get memory() { return this.x.memory.buffer; }

  writeString(pointer, text, capacity) {
    const bytes = this.encoder.encode(text);
    if (capacity && bytes.length >= capacity) throw new Error(`string too long: ${text}`);
    new Uint8Array(this.memory, pointer, bytes.length + 1).set([...bytes, 0]);
  }

  allocString(text) {
    const bytes = this.encoder.encode(text);
    const pointer = this.x.wasm_malloc(bytes.length + 1);
    this.writeString(pointer, text);
    return pointer;
  }

  // kwargs: the Drive(**kwargs) dict sim3d passes to binding.env_init (numbers, booleans, strings).
  create({ kwargs, seed, map, numAgents, numObs, actionDim }) {
    for (const [key, value] of Object.entries(kwargs)) {
      if (value === null || value === undefined) continue;
      this.writeString(this.x.wasm_kw_key_buffer(), key, 64);
      if (typeof value === "string") {
        const pointer = this.allocString(value);
        this.x.wasm_kw_set_string(pointer);
        this.x.wasm_free(pointer);
      } else {
        this.x.wasm_kw_set(typeof value === "boolean" ? Number(value) : value);
      }
    }
    this.x.wasm_kw_set_seed(BigInt.asUintN(64, BigInt(seed)));
    const mapBytes = map instanceof Uint8Array ? map : new Uint8Array(map);
    const mapPointer = this.x.wasm_malloc(mapBytes.length); // kept: the engine reads the map on every reset
    new Uint8Array(this.memory, mapPointer, mapBytes.length).set(mapBytes);
    this.x.wasm_set_map(mapPointer, mapBytes.length);
    if (this.x.wasm_env_create(numAgents, numObs, actionDim) !== 0) throw new Error("engine init failed (see console)");
    this.numAgents = numAgents;
    this.numObs = numObs;
    this.actionDim = actionDim;
    this.capacity = 0;
  }

  reset(seed) {
    this.x.wasm_env_reset(BigInt.asUintN(64, BigInt(seed)));
    this.ensureFrameBuffers();
  }

  step(actions) {
    if (actions) this.actions().set(actions);
    this.x.wasm_env_step();
  }

  recomputeObservations() { this.x.wasm_env_recompute_observations(); }

  // Views into wasm memory: re-create after any call that may grow memory.
  observations() { return new Float32Array(this.memory, this.x.wasm_env_observations(), this.numAgents * this.numObs); }
  actions() { return new Float32Array(this.memory, this.x.wasm_env_actions(), this.numAgents * this.actionDim); }
  terminals() { return new Uint8Array(this.memory, this.x.wasm_env_terminals(), this.numAgents); }
  truncations() { return new Uint8Array(this.memory, this.x.wasm_env_truncations(), this.numAgents); }
  timestep() { return this.x.wasm_env_timestep(); }
  numTrafficElements() { return this.x.wasm_env_num_traffic_elements(); }
  activeIndices() {
    const count = this.x.wasm_env_active_count();
    return Array.from(new Int32Array(this.memory, this.x.wasm_env_active_indices(), count));
  }

  staticIndices() {
    const count = this.x.wasm_env_static_count();
    return count > 0 ? Array.from(new Int32Array(this.memory, this.x.wasm_env_static_indices(), count)) : [];
  }

  setAgentState(index, { x, y, z, heading, vx, vy, yawRate, accel, steering }) {
    if (this.x.wasm_env_set_agent_state(index, x, y, z, heading, vx, vy, yawRate, accel, steering) !== 0) throw new Error("engine rejected the manual car state");
  }

  // one goal, world frame, snapped by the engine to the nearest lane along (dx, dy)
  setAgentGoal(index, gx, gy, gz, dx, dy) {
    return this.x.wasm_env_set_agent_goal ? this.x.wasm_env_set_agent_goal(index, gx, gy, gz, dx, dy) : -1;
  }

  setAgentSize(index, length, width) {
    if (this.x.wasm_env_set_agent_size(index, length, width) !== 0) throw new Error("engine rejected the manual car size");
  }

  ensureFrameBuffers() {
    const total = this.x.wasm_env_num_total_agents();
    const traffic = Math.max(1, this.numTrafficElements());
    if (total <= this.capacity && this.trafficCapacity >= traffic) return;
    if (this.capacity) { this.x.wasm_free(this.f32Pointer); this.x.wasm_free(this.i32Pointer); this.x.wasm_free(this.trafficPointer); this.x.wasm_free(this.lightPointer); this.x.wasm_free(this.yellowPointer); this.x.wasm_free(this.goalPointer); }
    this.capacity = Math.max(total, 1);
    this.trafficCapacity = traffic;
    this.f32Pointer = this.x.wasm_malloc(4 * FRAME_F32 * this.capacity);
    this.i32Pointer = this.x.wasm_malloc(4 * FRAME_I32 * this.capacity);
    this.trafficPointer = this.x.wasm_malloc(2 * traffic);
    this.lightPointer = this.x.wasm_malloc(4 * traffic);
    this.yellowPointer = this.x.wasm_malloc(4 * traffic);
    this.goalPointer = this.x.wasm_malloc(4 * 2 * 64);
  }

  // Engine state of every agent: { count, f32 (FRAME_F32 per agent), i32 (FRAME_I32 per agent) }.
  frame() {
    this.ensureFrameBuffers();
    const count = this.x.wasm_env_frame(this.f32Pointer, this.i32Pointer, this.capacity);
    return {
      count,
      f32: new Float32Array(this.memory, this.f32Pointer, FRAME_F32 * this.capacity).slice(0, FRAME_F32 * count),
      i32: new Int32Array(this.memory, this.i32Pointer, FRAME_I32 * this.capacity).slice(0, FRAME_I32 * count),
    };
  }

  goals(agent, maxGoals = 64) {
    const count = this.x.wasm_env_goals(agent, this.goalPointer, maxGoals);
    const flat = new Float32Array(this.memory, this.goalPointer, 2 * count);
    return Array.from({ length: count }, (_, k) => [flat[2 * k], flat[2 * k + 1]]);
  }

  trafficStates() {
    const count = this.x.wasm_env_traffic_states(this.trafficPointer, this.trafficCapacity);
    return Array.from(new Int16Array(this.memory, this.trafficPointer, count));
  }

  setTrafficLights(states, yellowRemaining) {
    const count = this.numTrafficElements();
    new Int32Array(this.memory, this.lightPointer, count).set(states);
    new Float32Array(this.memory, this.yellowPointer, count).set(yellowRemaining);
    if (this.x.wasm_env_set_traffic_lights(this.lightPointer, this.yellowPointer) !== 0) throw new Error("engine rejected traffic light states");
  }
}

// float16 bits -> float32
function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * f * 5.960464477539063e-8;   // 2^-24
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1 + f / 1024) * 2 ** (e - 15);
}

// PDPOL002 (sim3d/wasm/export_policy.py: pack_half) -> PDPOL001: gunzip, join the byte planes, widen float16.
export async function unpackPolicy(bytes) {
  if (new TextDecoder().decode(bytes.subarray(0, 8)) !== "PDPOL002") return bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const head = 12 + 4 * view.getInt32(8, true), count = view.getInt32(head, true);
  const stream = new Blob([bytes.subarray(head + 4)]).stream().pipeThrough(new DecompressionStream("gzip"));
  const planes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (planes.length !== 2 * count) throw new Error(`policy file: ${planes.length} bytes for ${count} weights`);
  const table = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) table[h] = halfToFloat(h);
  const out = new Uint8Array(head + 4 * count);
  out.set(bytes.subarray(0, head));
  out.set(new TextEncoder().encode("PDPOL001"), 0);
  const weights = new Float32Array(out.buffer, head, count);
  for (let i = 0; i < count; i++) weights[i] = table[planes[i] | (planes[count + i] << 8)];
  return out;
}

// Built-in policy inference (policy_infer.c): policy.bin = "PDPOL001", int32 spec length, int32 spec, float32 weights
// (or PDPOL002, the same packed as float16; see unpackPolicy).
export class WasmPolicy {
  static async load(wasmSource, policySource) {
    const engine = wasmSource instanceof DriveEngine ? wasmSource : await DriveEngine.load(wasmSource);
    const bytes = policySource instanceof ArrayBuffer || ArrayBuffer.isView(policySource) ? new Uint8Array(policySource.buffer ? policySource.buffer.slice(policySource.byteOffset, policySource.byteOffset + policySource.byteLength) : policySource) : new Uint8Array(await (await fetch(policySource)).arrayBuffer());
    return new WasmPolicy(engine, await unpackPolicy(bytes));
  }

  constructor(engine, bytes) {
    const magic = new TextDecoder().decode(bytes.subarray(0, 8));
    if (magic !== "PDPOL001") throw new Error(`not a sim3d policy file (${magic})`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const specLength = view.getInt32(8, true);
    const specBytes = bytes.subarray(12, 12 + 4 * specLength), weightBytes = bytes.subarray(12 + 4 * specLength);
    this.engine = engine;
    this.x = engine.x;
    this.numObs = view.getInt32(12, true);
    this.numActions = view.getInt32(12 + 4 * (specLength - 1), true); // spec ends with head_hidden, num_actions
    this.specPointer = this.x.wasm_malloc(specBytes.length);
    new Uint8Array(engine.memory, this.specPointer, specBytes.length).set(specBytes);
    this.weightPointer = this.x.wasm_malloc(weightBytes.length);
    new Uint8Array(engine.memory, this.weightPointer, weightBytes.length).set(weightBytes);
    const used = this.x.wasm_policy_init(this.specPointer, this.weightPointer);
    if (used * 4 !== weightBytes.length) throw new Error(`policy.bin holds ${weightBytes.length / 4} floats, the network uses ${used}`);
    this.capacity = 0;
  }

  // observations: Float32Array [n * numObs] -> { actions [n*2], probs [n*numActions], numActions }
  // 16-bit integer path for the wide layers (policy_infer.c: wasm_policy_set_quantized); false = float reference
  setQuantized(on) {
    if (!this.x.wasm_policy_set_quantized) return false;
    return this.x.wasm_policy_set_quantized(on ? 1 : 0) === 1;
  }

  act(observations, n) {
    if (n > this.capacity) {
      if (this.capacity) for (const p of [this.obsPointer, this.actionPointer, this.probPointer]) this.x.wasm_free(p);
      this.capacity = n;
      this.obsPointer = this.x.wasm_malloc(4 * n * this.numObs);
      this.actionPointer = this.x.wasm_malloc(4 * n * 2);
      this.probPointer = this.x.wasm_malloc(4 * n * this.numActions);
    }
    new Float32Array(this.engine.memory, this.obsPointer, n * this.numObs).set(observations.subarray(0, n * this.numObs));
    if (this.x.wasm_policy_act(this.obsPointer, n, this.actionPointer, this.probPointer) !== 0) throw new Error("policy not initialised");
    const numActions = this.numActions;
    return {
      actions: new Float32Array(this.engine.memory, this.actionPointer, n * 2).slice(),
      probs: new Float32Array(this.engine.memory, this.probPointer, n * numActions).slice(),
      numActions,
    };
  }
}

export const ENGINE_FRAME = { F32: FRAME_F32, I32: FRAME_I32 };

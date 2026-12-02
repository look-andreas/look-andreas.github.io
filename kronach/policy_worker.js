// Policy worker for sim3d's in-browser mode: one WebAssembly instance running policy_infer.c on a slice of agents.
import { DriveEngine, WasmPolicy } from "./engine.js";

let policy = null;
self.onmessage = async ({ data }) => {
  try {
    if (data.type === "init") {
      policy = await WasmPolicy.load(await DriveEngine.load(data.module || data.wasm), data.policy);
      if (data.quantized) policy.setQuantized(true);
      self.postMessage({ type: "ready" });
    } else if (data.type === "act") {
      const { actions, probs, numActions } = policy.act(data.observations, data.count);
      self.postMessage({ type: "result", id: data.id, actions, probs, numActions }, [actions.buffer, probs.buffer]);
    }
  } catch (error) {
    self.postMessage({ type: "error", id: data.id, message: `${error.name}: ${error.message}` });
  }
};

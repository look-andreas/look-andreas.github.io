// All numbers shown on the page. Update this file when final results arrive; the page re-renders from it.
// Sources (state 2026-11-10):
//   nuScenes: classical_planners/docs/nuscenes_val_table.md (commit 078d7e2), docs/nuscenes_val_bevplanner_metrics.md,
//             docs/nuscenes_val_collision_decomposition.md (frozen configs, full val, run once)
//   nuPlan:   v1 = $NUPLAN_EXP_ROOT/exp/cplan_<bench>_classical_<combo>_final_final_{0e825cf,fa317df,315a998};
//             route fix = ..._final_rr_b544e8e (frozen v1 configs + route_repair=true, no re-tuning);
//             tables: classical_planners/jobs/bench_table.py <tag>. PDM-Closed: same setup.
//   HUGSIM:   classical_planners/worktrees/hugsim-655396a/scripts/hugsim_summary.py (2026-11-11);
//             UniAD = v2_fixed_rot0 (+_rep16), UniAD v2.0 through our fixed client, same simulator and scenarios.
//             Published rows: DriveZero, arXiv 2609.06055, Table 6 (protocol not fully specified, see text).
window.BLOG_DATA = {
  // nuScenes open loop, UniAD metric, main config (lambda1 winner) per combination
  nuscenes_l2: [
    { name: "refline + lattice", l2: 0.735 },
    { name: "hybrid A* + lattice", l2: 0.783 },
    { name: "RRT* + lattice", l2: 0.790 },
    { name: "A* + lattice", l2: 0.832 },
    { name: "RRT* + optim", l2: 0.858 },
    { name: "UniAD pre-optimiser", l2: 0.867, ref: true },
    { name: "hybrid A* + optim", l2: 0.871 },
    { name: "refline + optim", l2: 0.893 },
    { name: "A* + optim", l2: 0.912 },
    { name: "UniAD (end-to-end)", l2: 0.947, ref: true },
    { name: "refline + ST", l2: 0.949 },
    { name: "A* + ST", l2: 1.140 },
    { name: "hybrid A* + ST", l2: 1.156 },
    { name: "constant velocity", l2: 1.161, ref: true },
    { name: "RRT* + ST", l2: 1.226 },
    { name: "refline + DWA", l2: 1.273 },
    { name: "A* + DWA", l2: 1.341 },
    { name: "RRT* + DWA", l2: 1.350 },
    { name: "hybrid A* + DWA", l2: 1.528 },
  ],

  // nuScenes val, all 16 main configs (docs/nuscenes_val_table.md): UniAD metric L2 / col %, BEV-Planner metric L2 / col % / curb %
  nuscenes_table: {
    refs: [
      { name: "UniAD (final plan)", v: [0.947, 0.277, 0.648, 0.534, 7.59] },
      { name: "UniAD before its optimiser", v: [0.867, 0.615, 0.545, 0.553, 1.67] },
      { name: "constant velocity", v: [1.161, 0.543, 0.670, 0.807, 6.23] },
    ],
    rows: [
      { name: "refline + lattice",   v: [0.735, 0.753, 0.430, 0.137, 2.13] },
      { name: "refline + optim",     v: [0.893, 0.797, 0.507, 0.267, 2.81] },
      { name: "refline + ST",        v: [0.949, 0.941, 0.540, 0.260, 1.26] },
      { name: "refline + DWA",       v: [1.273, 1.119, 0.782, 0.527, 1.67] },
      { name: "A* + lattice",        v: [0.832, 0.836, 0.507, 0.241, 3.09] },
      { name: "A* + optim",          v: [0.912, 0.781, 0.533, 0.247, 4.38] },
      { name: "A* + ST",             v: [1.140, 0.897, 0.694, 0.241, 5.18] },
      { name: "A* + DWA",            v: [1.341, 1.069, 0.817, 0.527, 1.96] },
      { name: "hybrid A* + lattice", v: [0.783, 0.366, 0.481, 0.182, 2.98] },
      { name: "hybrid A* + optim",   v: [0.871, 0.792, 0.498, 0.241, 3.28] },
      { name: "hybrid A* + ST",      v: [1.156, 0.354, 0.697, 0.273, 5.37] },
      { name: "hybrid A* + DWA",     v: [1.528, 1.141, 0.936, 0.521, 1.95] },
      { name: "RRT* + lattice",      v: [0.790, 0.653, 0.467, 0.150, 2.89] },
      { name: "RRT* + optim",        v: [0.858, 0.742, 0.490, 0.234, 2.19] },
      { name: "RRT* + ST",           v: [1.226, 0.731, 0.705, 0.228, 3.30] },
      { name: "RRT* + DWA",          v: [1.350, 1.058, 0.831, 0.462, 1.54] },
    ],
  },

  // Collision rate (%) of refline+lattice (main config) vs UniAD: official metric and the BEV-Planner metric
  nuscenes_collision: [
    { metric: "Official (0.5 m grid)", ours: 0.753, uniad: 0.277 },
    { metric: "BEV-Planner (real box, 0.1 m)", ours: 0.137, uniad: 0.534 },
  ],

  // nuScenes open loop, published rows on UniAD's metric (L2 avg of 1/2/3 s [m], box collision avg [%]).
  // Sources: PARA-Drive (CVPR 2024) Tables 1/8 (re-runs under UniAD's protocol), ReAL-AD, DualAD, FusionAD, VLP, VLM-AD
  // (as quoted in ReAL-AD); read 2026-11-04 (memory uniad-metric-literature). note: * metric inferred, not stated.
  nuscenes_lit: [
    { name: "refline + lattice", l2: 0.735, col: 0.753, ours: true },
    { name: "ReAL-AD (Qwen-VL)", l2: 0.74, col: 0.17 },
    { name: "VLP-UniAD *", l2: 0.74, col: 0.16 },
    { name: "ReAL-AD (MiniCPM-V)", l2: 0.77, col: 0.17 },
    { name: "FusionAD (+ lidar)", l2: 0.81, col: 0.12 },
    { name: "PARA-Drive", l2: 0.83, col: 0.30 },
    { name: "VLM-AD *", l2: 0.88, col: 0.19 },
    { name: "UniAD (our eval.)", l2: 0.947, col: 0.277, ref: true },
    { name: "DualAD", l2: 1.03, col: 0.17 },
    { name: "UniAD (paper)", l2: 1.03, col: 0.31 },
    { name: "VAD", l2: 1.07, col: 0.38 },
  ],

  // nuPlan closed-loop literature (Diffusion Planner, ICLR 2025, Table 1); Test14 = Test14-random.
  nuplan_lit: {
    columns: ["Val14", "Test14-hard", "Test14-random"],
    rows: [
      { name: "route + lattice (ours)", type: "rule-based", v: [[90.0, 90.4], [75.3, 79.3], [88.8, 89.6]], ours: true },
      { name: "Diffusion Planner + refinement", type: "hybrid", v: [[94.26, 92.90], [78.87, 82.00], [94.80, 91.75]] },
      { name: "PLUTO (with post-processing)", type: "hybrid", v: [[92.88, 76.88], [80.08, 76.88], [92.23, 90.29]] },
      { name: "PDM-Closed", type: "rule-based", v: [[92.84, 92.12], [65.08, 75.19], [90.05, 91.63]] },
      { name: "PDM-Hybrid", type: "hybrid", v: [[92.77, 92.11], [65.99, 76.07], [90.10, 91.28]] },
      { name: "Diffusion Planner", type: "learned", v: [[89.87, 82.80], [75.99, 69.22], [89.19, 82.93]] },
      { name: "PLUTO (no post-processing)", type: "learned", v: [[88.89, 78.11], [70.03, 59.74], [89.90, 78.62]] },
      { name: "PlanTF", type: "learned", v: [[84.27, 76.95], [69.70, 61.61], [85.62, 79.58]] },
      { name: "GameFormer", type: "hybrid", v: [[79.94, 79.78], [68.70, 67.05], [83.88, 82.05]] },
      { name: "IDM", type: "rule-based", v: [[75.60, 77.33], [56.15, 62.26], [70.39, 74.42]] },
      { name: "UrbanDriver", type: "learned", v: [[68.57, 64.11], [50.40, 49.95], [51.83, 67.15]] },
    ],
  },

  // nuPlan closed loop, LQR controller. Each benchmark: [non-reactive, reactive]; interPlan: reactive only.
  // v1 = frozen configs; fix = same configs + route repair (adapter bug fix, no re-tuning).
  nuplan: {
    columns: ["Val14", "Test14-hard", "Test14-random", "interPlan", "interPlan-LC"],
    ref: { name: "PDM-Closed", v: [[92.8, 92.1], [65.1, 75.2], [90.1, 91.6], 41.7, 62.6] },
    rows: [
      { name: "route + lattice",       v1: [[90.0, 90.4], [75.3, 79.3], [88.8, 89.6], 33.9, 46.1], fix: [[89.5, 90.0], [75.5, 79.7], [88.7, 89.5], 34.4, 48.7] },
      { name: "route + DWA",           v1: [[87.7, 89.2], [71.3, 76.8], [90.1, 91.3], 41.1, 68.7], fix: [[87.1, 89.0], [72.0, 77.0], [90.3, 91.3], 38.4, 61.4] },
      { name: "route + ST",            v1: [[82.4, 82.9], [65.8, 70.4], [83.9, 84.4], 29.2, 59.8], fix: [[82.4, 82.9], [65.9, 70.3], [82.7, 83.4], 13.1, 17.2] },
      { name: "route + optim",         v1: [[86.6, 86.4], [71.1, 74.8], [85.5, 86.8], 36.1, 70.6], fix: [[86.4, 86.4], [71.9, 74.8], [86.1, 87.2], 15.0, 14.4] },
      { name: "A* + DWA",              v1: [[87.2, 88.2], [69.1, 76.6], [86.4, 89.0], 49.1, 69.7], fix: [[87.0, 88.1], [69.5, 77.3], [86.7, 89.5], 46.1, 62.7] },
      { name: "A* + lattice",          v1: [[76.0, 76.4], [62.6, 62.6], [78.5, 78.5], 44.6, 56.4], fix: [[76.4, 76.8], [63.9, 63.9], [78.4, 78.5], 41.2, 51.1] },
      { name: "A* + ST",               v1: [[75.0, 75.3], [59.6, 62.8], [75.3, 75.9], 29.7, 54.5], fix: [[75.7, 75.8], [60.0, 63.5], [75.4, 76.0], 28.6, 55.5] },
      { name: "A* + optim",            v1: [[81.0, 81.5], [62.5, 68.2], [80.4, 83.2], 44.8, 61.3], fix: [[80.9, 82.1], [62.8, 69.7], [81.1, 83.5], 44.7, 58.3] },
      { name: "hybrid A* + DWA",       v1: [[83.3, 86.1], [65.3, 74.7], [84.1, 86.4], 26.4, 26.2], fix: [[83.3, 85.8], [66.1, 75.3], [84.9, 86.5], 39.7, 59.4] },
      { name: "hybrid A* + lattice",   v1: [[78.5, 77.8], [62.6, 66.5], [77.2, 79.0], 23.6, 0.5],  fix: [[78.5, 78.3], [63.4, 67.5], [77.6, 79.7], 41.1, 46.5] },
      { name: "hybrid A* + ST",        v1: [[74.6, 76.0], [58.3, 60.7], [71.2, 73.7], 26.4, 47.8], fix: [[74.9, 76.2], [59.4, 61.1], [71.5, 73.7], 30.4, 57.6] },
      { name: "hybrid A* + optim",     v1: [[81.6, 84.0], [65.6, 72.9], [80.8, 84.4], 33.7, 45.1], fix: [[81.4, 84.2], [66.4, 73.7], [80.8, 84.6], 42.8, 69.7] },
      { name: "RRT* + DWA",            v1: [[83.4, 85.6], [64.2, 74.8], [86.2, 87.7], 44.0, 69.6], fix: [[83.2, 85.6], [64.1, 74.9], [86.4, 87.9], 36.3, 42.3] },
      { name: "RRT* + lattice",        v1: [[82.8, 84.9], [71.7, 75.9], [85.5, 86.3], 51.1, 62.7], fix: [[82.5, 84.9], [72.5, 75.8], [85.9, 86.4], 52.1, 62.8] },
      { name: "RRT* + ST",             v1: [[83.6, 84.5], [67.7, 70.6], [82.9, 81.9], 36.8, 62.1], fix: [[83.3, 84.8], [68.6, 71.0], [83.9, 82.3], 36.2, 58.7] },
      { name: "RRT* + optim",          v1: [[81.1, 84.7], [65.9, 74.8], [79.9, 83.0], 52.3, 70.6], fix: [[80.8, 84.9], [66.0, 75.2], [81.2, 83.5], 51.5, 67.7] },
    ],
  },

  // HUGSIM closed loop on UniAD perception (436 scenarios).
  hugsim: {
    // All averages use HUGSIM's convention (as in the HUGSIM paper and papers comparing on it): mean over the 4 difficulty
    // tiers of the mean over the 4 datasets of the scenario mean (x100). tiers = the 4 tier values (hd = their mean).
    // paired = the same average of per-scenario differences to UniAD on common scenarios, ± standard error.
    uniad: { name: "UniAD (its own planner)", n: 436, hd: 32.0, tiers: [63.2, 33.5, 21.7, 9.6],
             nc: 0.633, dac: 0.902, ttc: 0.483, com: 0.587, rc: 0.488 },
    runs: [
      { name: "hybrid A* + optim",    n: 435, partial: true, hd: 41.8, tiers: [71.0, 48.3, 34.8, 13.0], paired: "+9.7 ± 1.4",
        nc: 0.716, dac: 0.922, ttc: 0.622, com: 0.976, rc: 0.531 },
      { name: "RRT* + optim",         n: 436, hd: 41.0, tiers: [74.8, 46.9, 31.8, 10.6], paired: "+9.0 ± 1.4" },
      { name: "A* + lattice",         n: 436, hd: 35.9, tiers: [65.2, 43.7, 22.8, 12.0], paired: "+3.9 ± 1.4" },
      { name: "A* + DWA",             n: 436, hd: 35.7, tiers: [67.2, 43.9, 23.1, 8.7],  paired: "+3.7 ± 1.4" },
      { name: "refline + optim",      n: 436, hd: 35.6, tiers: [66.3, 41.8, 25.1, 9.3],  paired: "+3.6 ± 1.5" },
      { name: "hybrid A* + lattice",  n: 436, hd: 35.1, tiers: [65.0, 41.1, 23.1, 11.2], paired: "+3.1 ± 1.5" },
      { name: "refline + lattice",    n: 435, partial: true, hd: 34.9, tiers: [62.1, 40.5, 22.4, 14.4], paired: "+2.8 ± 1.4" },
      { name: "hybrid A* + DWA",      n: 436, hd: 33.9, tiers: [61.4, 39.4, 21.9, 13.1], paired: "+1.9 ± 1.4" },
      { name: "A* + optim",           n: 436, hd: 33.8, tiers: [61.5, 43.6, 21.6, 8.5],  paired: "+1.8 ± 1.6" },
      { name: "refline + DWA",        n: 436, hd: 31.5, tiers: [61.7, 36.1, 19.4, 8.6],  paired: "−0.5 ± 1.5" },
      { name: "RRT* + ST",            n: 436, hd: 31.2, tiers: [57.4, 38.9, 20.6, 8.1],  paired: "−0.8 ± 1.4" },
      { name: "hybrid A* + ST",       n: 436, hd: 30.7, tiers: [55.4, 38.8, 21.1, 7.4],  paired: "−1.3 ± 1.4" },
      { name: "RRT* + lattice",       n: 436, hd: 30.7, tiers: [56.5, 32.9, 19.2, 14.2], paired: "−1.3 ± 1.4" },
      { name: "refline + ST",         n: 436, hd: 29.5, tiers: [56.0, 37.0, 18.6, 6.3],  paired: "−2.5 ± 1.4" },
      { name: "RRT* + DWA",           n: 436, hd: 28.0, tiers: [53.6, 30.4, 18.8, 9.2],  paired: "−4.0 ± 1.4" },
      { name: "A* + ST",              n: 436, hd: 26.2, tiers: [47.5, 34.0, 17.6, 5.8],  paired: "−5.8 ± 1.4" },
    ],
    // UniAD's own plan sent through our planner-swapping wrapper (checks that the wrapper changes little)
    uniad_client: { n: 436, hd: 31.3, paired: "−0.7 ± 0.6" },
    // DriveZero paper (arXiv 2609.06055, Table 6): rows as published.
    // TerraTransfer++ (arXiv 2610.30319, Table 1, closed-loop HD-Score = its headline metric, student): per-dataset tier
    // values averaged our way (mean over tiers of the mean over the 4 datasets) -> 54.7 (paper's pooled value: 54.8).
    // Its native score (52.8) scores a braking stand-in plan, not the policy's own, so the closed-loop value is used.
    published: [
      { name: "UniAD (DriveZero paper)", hd: 32.7, tiers: [64.9, 45.8, 20.6, 6.6] },
      { name: "UniAD (TerraTransfer++ paper)", hd: 25.7, tiers: [45.5, 24.7, 23.3, 9.2] },
      { name: "DrivoR-Scale (scaled data)", hd: 38.1, tiers: [64.8, 50.3, 16.8, 25.8] },
      { name: "GigaPixel", hd: 38.5, tiers: [67.4, 51.9, 19.1, 21.6] },
      { name: "DriveZero", hd: 39.4, tiers: [78.5, 47.2, 16.0, 28.7] },
      { name: "DriveZero-Scale (+ sim data)", hd: 46.6, tiers: [81.9, 60.5, 24.7, 27.6] },
      { name: "TerraTransfer++", hd: 54.7, tiers: [82.1, 71.2, 49.3, 16.1] },
    ],
  },
};

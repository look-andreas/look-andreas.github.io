// sim3d web client: renders a live PufferDrive simulation (server stream) or a recorded replay in 3D.
// World frame: sim (x, y, z) maps to three.js (x, z, -y); headings rotate about +Y.
const THREE = await import(window.SIM3D_THREE_URL || "/static/three.module.min.js");
// three.js addons (post-processing, Sky) bundled against the same three module; render.js is the look (sky, AO, night).
const ADDONS = await import(window.SIM3D_ADDONS_URL || new URL("./three_addons.js", import.meta.url).href);
const RENDER = await import(window.SIM3D_RENDER_URL || new URL("./render.js", import.meta.url).href);
let LOOK = null;  // the App's RENDER.Look; materials built before it exists register through nightDriven()
const nightDriven = (material, prop, day, night) => (LOOK ? LOOK.nightDriven(material, prop, day, night) : material);
const nightOnly = (object) => (LOOK ? LOOK.nightOnly(object) : object);

const COLORS = {
  skyTop: 0x4f7fc4, skyHorizon: 0xcfdbe6, skyGround: 0x9aa39a, ground: 0x6f7f52, asphalt: 0x4a4b4d,
  curb: 0xc4c0b8, white: 0xe9e9e4, yellow: 0xd9b23c, focus: 0xffffff,
  obsLane: 0x29d3ff, obsBoundary: 0xff4fd8, obsPartner: 0xffe14d, obsGoal: 0x5fd068,
};
// German fleet: mostly greys, black, white and silver, some dark blue, a few colours
const CAR_PAINTS = [0xf2f2f0, 0xd8d9db, 0x9a9da1, 0x5b5f64, 0x1d1f22, 0x14213d, 0x2c4a6b, 0x6b1d1d, 0xa8a090, 0x3d4f3a, 0xe8e4da, 0x2e2e33, 0x0f0f10, 0x7d8085, 0xb9bcc0, 0x1c2a4a, 0x8c1c1c, 0x3a5f8a];
const MANUAL_PAINT = 0xb3121b;
const CLOTHES = [0x283044, 0x6b2d2d, 0x2f4f4f, 0x8a7a5a, 0x1f1f1f, 0x4a5a7a, 0x7a3e65, 0xbcb6a8, 0x335c3b];
const SKIN = [0xe0b48f, 0xc68e63, 0x8d5a3b, 0xf1c9a5, 0x5c3a24];
const LIGHT_COLORS = { 1: 0xff2a1a, 2: 0xffb300, 3: 0x34ff7a };
const BROKEN_LINES = new Set([11, 14, 15]);
const DOUBLE_LINES = new Set([13, 15, 17, 18]);
const YELLOW_LINES = new Set([14, 15, 16, 17, 18]);
const ROAD_LIFT = 0.03, LINE_LIFT = 0.055, OVERLAY_LIFT = 0.25, CURB_HEIGHT = 0.15;
const DASH_ON_M = 3.0, DASH_OFF_M = 6.0;
const VEHICLE = 1, PEDESTRIAN = 2, CYCLIST = 3;
const MANUAL_SEND_INTERVAL_MS = 100;
const FACADE_BAY_M = 3.5, FACADE_FLOOR_M = 3.3;
const AMBIENT_WALKER_SPACING_M = 9, AMBIENT_WALKER_MAX = 700, AMBIENT_VISIBLE_M = 85;
const TRUCK_LENGTH_M = 6.5;

const toV3 = (x, y, z) => new THREE.Vector3(x, z, -y);
const lerp = (a, b, t) => a + (b - a) * t;
const lerpAngle = (a, b, t) => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * t;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const hashInt = (n) => { let x = (n + 0x9e3779b9) | 0; x = Math.imul(x ^ (x >>> 16), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); return (x ^ (x >>> 16)) >>> 0; };
const pick = (list, seed) => list[hashInt(seed) % list.length];
function mulberry(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// ------------------------------------------------------------------ data sources
class LiveSource {
  constructor() { this.listeners = []; this.mode = "live"; }
  async init() {
    this.info = await (await fetch("/api/info")).json();
    this.scene = await (await fetch("/api/scene")).json();
    this.first = await (await fetch("/api/frame")).json();
    this.events = new EventSource("/api/stream");
    this.events.onmessage = (event) => { const frame = JSON.parse(event.data); this.listeners.forEach((fn) => fn(frame)); };
    this.events.onerror = () => showBanner("Lost connection to the simulator server — is it still running?");
    this.events.onopen = () => hideBanner();
  }
  onFrame(fn) { this.listeners.push(fn); }
  async control(body) {
    const response = await fetch("/api/control", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return response.json();
  }
}

class ReplaySource {
  constructor(data) { this.mode = "replay"; this.info = data.info; this.scene = data.scene; this.frames = data.frames; this.first = data.frames[0]; }
  async init() {}
  onFrame() {}
  async control() { return {}; }
}

// ------------------------------------------------------------------ procedural textures
function canvasTexture(size, draw, repeat = true) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  draw(canvas.getContext("2d"), size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  if (repeat) texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 8;
  return texture;
}

function speckle(ctx, size, count, colors, maxRadius, seed) {
  const rand = mulberry(seed);
  for (let i = 0; i < count; i++) {
    ctx.fillStyle = colors[Math.floor(rand() * colors.length)];
    ctx.globalAlpha = 0.25 + 0.5 * rand();
    const r = 0.4 + rand() * maxRadius;
    ctx.fillRect(rand() * size, rand() * size, r, r);
  }
  ctx.globalAlpha = 1;
}

function blotches(ctx, size, count, color, alpha, maxRadius, seed) {
  const rand = mulberry(seed);
  for (let i = 0; i < count; i++) {
    const x = rand() * size, y = rand() * size, r = maxRadius * (0.3 + rand());
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, r);
    gradient.addColorStop(0, color); gradient.addColorStop(1, "rgba(0,0,0,0)");
    ctx.globalAlpha = alpha * rand();
    ctx.fillStyle = gradient; ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  ctx.globalAlpha = 1;
}

const TEXTURES = {};
function textures() {
  if (TEXTURES.asphalt) return TEXTURES;
  TEXTURES.asphalt = canvasTexture(1024, (ctx, s) => {
    ctx.fillStyle = "#4d4e50"; ctx.fillRect(0, 0, s, s);
    blotches(ctx, s, 60, "#424345", 0.25, 160, 1);
    blotches(ctx, s, 40, "#5d5d5b", 0.16, 120, 2);
    speckle(ctx, s, 110000, ["#2a2b2d", "#6e6e6b", "#59595a", "#3c3d3f", "#7c7b77"], 2.0, 3);
    ctx.strokeStyle = "rgba(25,25,27,0.35)"; ctx.lineWidth = 1.2;
    const rand = mulberry(4);
    for (let i = 0; i < 6; i++) { ctx.beginPath(); let x = rand() * s, y = rand() * s; ctx.moveTo(x, y); for (let k = 0; k < 8; k++) { x += (rand() - 0.5) * 40; y += (rand() - 0.5) * 40; ctx.lineTo(x, y); } ctx.stroke(); }
  });
  TEXTURES.grass = canvasTexture(512, (ctx, s) => {
    ctx.fillStyle = "#677a49"; ctx.fillRect(0, 0, s, s);
    blotches(ctx, s, 60, "#5a6f3e", 0.35, 80, 5);
    blotches(ctx, s, 40, "#86885a", 0.18, 60, 6);
    speckle(ctx, s, 30000, ["#4b5f32", "#7d8f55", "#5e7240", "#8f9a62"], 1.8, 7);
  });
  // Concrete pavers in running bond: courtyards, forecourts and squares between the buildings.
  TEXTURES.pavers = canvasTexture(512, (ctx, s) => {
    ctx.fillStyle = "#4f4c47"; ctx.fillRect(0, 0, s, s);
    const rows = 16, cols = 8, h = s / rows, w = s / cols;
    for (let r = 0; r < rows; r++) {
      for (let c = -1; c < cols; c++) {
        const x = (c + (r % 2) * 0.5) * w, k = hashInt(r * 97 + c * 13 + 5) % 100;
        ctx.fillStyle = `hsl(${25 + k % 14}, ${5 + k % 7}%, ${38 + (k % 15) - 6}%)`;
        ctx.fillRect(x + 1.5, r * h + 1.5, w - 3, h - 3);
      }
    }
    speckle(ctx, s, 14000, ["#6d6a63", "#86827a", "#4f4c46"], 1.1, 7);
    blotches(ctx, s, 25, "#3e3b37", 0.18, 70, 9);
  });
  // Sidewalk: 30 cm grey concrete slabs (10 x 10 per 3 m tile), each a slightly different shade, with joints.
  TEXTURES.concrete = canvasTexture(512, (ctx, s) => {
    ctx.fillStyle = "#8d8a84"; ctx.fillRect(0, 0, s, s);
    const n = 10, cell = s / n, rand = mulberry(8);
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      const shade = 168 + Math.floor((rand() - 0.5) * 26), warm = Math.floor(rand() * 6);
      ctx.fillStyle = `rgb(${shade + warm},${shade + warm - 2},${shade - 4})`;
      ctx.fillRect(c * cell + 1.5, r * cell + 1.5, cell - 3, cell - 3);
    }
    speckle(ctx, s, 26000, ["#9c9890", "#c6c2ba", "#adaaa2", "#8f8b84"], 1.1, 9);
    blotches(ctx, s, 14, "#8f8b83", 0.18, 60, 8);
    ctx.fillStyle = "rgba(70,68,64,0.6)";
    for (let k = 0; k <= n; k++) { ctx.fillRect(0, k * cell - 1.5, s, 3); ctx.fillRect(k * cell - 1.5, 0, 3, s); }
  });
  TEXTURES.roof = canvasTexture(256, (ctx, s) => {
    ctx.fillStyle = "#5d5e60"; ctx.fillRect(0, 0, s, s);
    speckle(ctx, s, 12000, ["#4a4b4d", "#707173", "#555658"], 1.5, 10);
  });
  TEXTURES.roofTile = canvasTexture(256, (ctx, s) => {
    ctx.fillStyle = "#8e4a36"; ctx.fillRect(0, 0, s, s);
    const rows = 8, cols = 6;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const x = (c + (r % 2) * 0.5) * s / cols, y = r * s / rows, h = hashInt(r * 31 + c * 7) % 100;
        ctx.fillStyle = `hsl(${10 + h % 9}, ${30 + h % 12}%, ${27 + (h % 11)}%)`;   // aged clay: browner, less saturated
        ctx.beginPath(); ctx.ellipse(x, y + s / rows * 0.55, s / cols * 0.48, s / rows * 0.62, 0, 0, Math.PI); ctx.fill();
        ctx.fillStyle = "rgba(0,0,0,0.22)"; ctx.fillRect(x - s / cols * 0.5, y, 1.5, s / rows);
      }
      ctx.fillStyle = "rgba(0,0,0,0.25)"; ctx.fillRect(0, (r + 1) * s / rows - 2, s, 2);
    }
    speckle(ctx, s, 4000, ["#6e3a2a", "#a45a40", "#5a3024"], 1.2, 6);
  });
  TEXTURES.facades = [facadeGlass(), facadeWindows("#cfc6b5", "#a9a090", 11), facadeBrick(), facadeWindows("#e4ddd0", "#c8bfae", 12), facadeFachwerk(), facadeShutters(), facadeSandstone(), facadeChurch()];
  const glassMask = maskTexture(256, (ctx, s) => { ctx.fillStyle = "rgb(0,20,200)"; ctx.fillRect(0, 0, s, s); ctx.fillStyle = "rgb(0,120,140)"; for (let k = 0; k <= 4; k++) { ctx.fillRect(k * s / 4 - 2, 0, 4, s); ctx.fillRect(0, k * s / 4 - 3, s, 6); } });
  const churchMask = maskTexture(256, (ctx, s) => { ctx.fillStyle = "rgb(0,235,0)"; ctx.fillRect(0, 0, s, s); const [x, y, w, h] = CHURCH_WINDOW; ctx.fillStyle = "rgb(0,40,90)"; ctx.fillRect(x, y, w, h); });
  TEXTURES.facadeMasks = [glassMask, facadeMask([22, 26, 50]), facadeMask([28, 22, 46]), facadeMask([22, 26, 50]), facadeMask([36, 30, 60]), facadeMask([34, 28, 54]), facadeMask([40, 34, 74]), churchMask];
  const RN = RENDER;
  TEXTURES.asphaltNormal = RN.normalMapFrom(THREE, TEXTURES.asphalt, 2.2);
  TEXTURES.paversNormal = RN.normalMapFrom(THREE, TEXTURES.pavers, 3.0);
  TEXTURES.concreteNormal = RN.normalMapFrom(THREE, TEXTURES.concrete, 1.5);
  TEXTURES.roofTileNormal = RN.normalMapFrom(THREE, TEXTURES.roofTile, 3.5);
  TEXTURES.facadeNormals = TEXTURES.facades.map((t, i) => RN.normalMapFrom(THREE, t, i === 2 ? 3.0 : i === 4 ? 1.6 : i >= 6 ? 2.6 : 0.5));
  const glassPanes = (s) => { const r = []; for (let bx = 0; bx < 4; bx++) for (let fy = 0; fy < 4; fy++) r.push([bx * s / 4 + 3, fy * s / 4 + 4, s / 4 - 6, s / 4 - 8]); return r; };
  TEXTURES.facadeLights = [
    RN.windowLightMap(THREE, glassPanes, 21, 0.3),
    RN.windowLightMap(THREE, (s) => windowRects(s, [22, 26, 50]), 22),
    RN.windowLightMap(THREE, (s) => windowRects(s, [28, 22, 46]), 23),
    RN.windowLightMap(THREE, (s) => windowRects(s, [22, 26, 50]), 24),
    RN.windowLightMap(THREE, (s) => windowRects(s, [36, 30, 60]), 25, 0.4),
    RN.windowLightMap(THREE, (s) => windowRects(s, [34, 28, 54]), 26),
    RN.windowLightMap(THREE, (s) => windowRects(s, [40, 34, 74]), 27, 0.15),
    RN.windowLightMap(THREE, () => [CHURCH_WINDOW], 28, 0.5),
  ];
  // Foliage: thousands of small leaves in light/dark greens; the normal map makes the crown read as clumps.
  const leafMap = canvasTexture(512, (ctx, s) => {
    ctx.fillStyle = "#56653a"; ctx.fillRect(0, 0, s, s);
    let state = 99;
    const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
    for (let i = 0; i < 9000; i++) {
      const x = rand() * s, y = rand() * s, r = 2 + rand() * 4.5, l = 26 + rand() * 40;
      ctx.fillStyle = `hsl(${78 + rand() * 30}, ${28 + rand() * 25}%, ${l}%)`;
      ctx.beginPath(); ctx.ellipse(x, y, r, r * 0.55, rand() * Math.PI, 0, Math.PI * 2); ctx.fill();
    }
  });
  leafMap.repeat.set(3, 3);
  const cardCanvas = document.createElement("canvas");
  cardCanvas.width = cardCanvas.height = 256;
  {
    const ctx = cardCanvas.getContext("2d");
    const rand = mulberry(31);
    ctx.strokeStyle = "rgba(70,52,35,1)"; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.moveTo(128, 250); ctx.quadraticCurveTo(120, 160, 128, 40); ctx.stroke();
    for (let i = 0; i < 150; i++) {
      const a = rand() * Math.PI * 2, r = Math.sqrt(rand()) * 105;
      const x = 128 + Math.cos(a) * r, y = 128 + Math.sin(a) * r * 0.95;
      const len = 9 + rand() * 9, angle = rand() * Math.PI * 2, l = 30 + rand() * 32;
      ctx.fillStyle = `hsl(${82 + rand() * 26}, ${35 + rand() * 25}%, ${l}%)`;
      ctx.save(); ctx.translate(x, y); ctx.rotate(angle);
      ctx.beginPath(); ctx.ellipse(0, 0, len, len * 0.45, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = `hsla(90, 30%, ${l + 14}%, 0.5)`; ctx.fillRect(-len * 0.8, -0.6, len * 1.6, 1.2);
      ctx.restore();
    }
  }
  const cards = new THREE.CanvasTexture(cardCanvas);
  cards.colorSpace = THREE.SRGBColorSpace; cards.anisotropy = 4;
  TEXTURES.leaves = { map: leafMap, normal: RN.normalMapFrom(THREE, leafMap, 4.0), cards };
  TEXTURES.shadow = canvasTexture(128, (ctx, s) => {
    const gradient = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    gradient.addColorStop(0, "rgba(0,0,0,0.55)"); gradient.addColorStop(0.6, "rgba(0,0,0,0.35)"); gradient.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = gradient; ctx.fillRect(0, 0, s, s);
  }, false);
  return TEXTURES;
}

function maskTexture(size, draw) {
  const texture = canvasTexture(size, draw);
  texture.colorSpace = THREE.NoColorSpace;
  return texture;
}

// one texture tile = 2 bays x 2 floors; *Mask: green = roughness, blue = metalness (glass reflects)
function windowRects(s, inset) {
  const rects = [];
  for (let bx = 0; bx < 2; bx++) for (let fy = 0; fy < 2; fy++) rects.push([bx * s / 2 + inset[0], fy * s / 2 + inset[1], s / 2 - 2 * inset[0], s / 2 - inset[2]]);
  return rects;
}

function facadeMask(inset) {
  return maskTexture(256, (ctx, s) => {
    ctx.fillStyle = "rgb(0,220,0)"; ctx.fillRect(0, 0, s, s);
    ctx.fillStyle = "rgb(0,18,170)";
    for (const [x, y, w, h] of windowRects(s, inset)) ctx.fillRect(x, y, w, h);
  });
}

function facadeWindows(wall, trim, seed) {
  return canvasTexture(256, (ctx, s) => {
    ctx.fillStyle = wall; ctx.fillRect(0, 0, s, s);
    speckle(ctx, s, 4000, [trim, "#ffffff", "#9a9284"], 1.2, seed);
    const rand = mulberry(seed + 1);
    for (let bx = 0; bx < 2; bx++) for (let fy = 0; fy < 2; fy++) {
      const x = bx * s / 2 + 22, y = fy * s / 2 + 26, w = s / 2 - 44, h = s / 2 - 50;
      ctx.fillStyle = trim; ctx.fillRect(x - 5, y - 5, w + 10, h + 12);
      const lit = rand() < 0.05;
      const glass = ctx.createLinearGradient(x, y, x + w, y + h);
      glass.addColorStop(0, lit ? "#c9bb92" : "#1d2630"); glass.addColorStop(1, lit ? "#a8996e" : "#3a4855");
      ctx.fillStyle = glass; ctx.fillRect(x, y, w, h);
      ctx.fillStyle = "rgba(240,240,240,0.85)"; ctx.fillRect(x + w / 2 - 2, y, 4, h); ctx.fillRect(x, y + h * 0.35, w, 3);
      ctx.fillStyle = "rgba(0,0,0,0.25)"; ctx.fillRect(x - 5, y + h + 4, w + 10, 4);
    }
  });
}

// Franconian half-timbering (Fachwerk): dark oak posts, sills and rails around light lime-plaster infill, with
// diagonal braces in the narrow panels beside each window. 1 tile = 2 bays x 2 floors.
function facadeFachwerk() {
  return canvasTexture(256, (ctx, s) => {
    ctx.fillStyle = "#ece6d8"; ctx.fillRect(0, 0, s, s);
    speckle(ctx, s, 5000, ["#ddd5c4", "#f6f2e8", "#cfc6b4"], 1.3, 41);
    const rand = mulberry(42);
    const timber = (x, y, w, h) => {
      ctx.fillStyle = "#4a3324"; ctx.fillRect(x, y, w, h);
      ctx.fillStyle = "rgba(255,230,200,0.08)";
      for (let k = 0; k < 3; k++) ctx.fillRect(x + rand() * w, y, 1, h);   // grain
    };
    const brace = (x0, y0, x1, y1) => {
      ctx.strokeStyle = "#4a3324"; ctx.lineWidth = 7; ctx.lineCap = "butt";
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
    };
    for (let bx = 0; bx < 2; bx++) for (let fy = 0; fy < 2; fy++) {
      const cx = bx * 128, cy = fy * 128;
      brace(cx + 4, cy + 120, cx + 30, cy + 64);            // braces left / right of the window
      brace(cx + 124, cy + 120, cx + 98, cy + 64);
      brace(cx + 4, cy + 8, cx + 30, cy + 44);
      brace(cx + 124, cy + 8, cx + 98, cy + 44);
      timber(cx, cy + 118, 128, 10);                        // sill beam (floor line)
      timber(cx, cy, 128, 8);                               // head beam
      timber(cx, cy, 8, 128);                               // corner / bay post
      timber(cx + 28, cy, 7, 128); timber(cx + 93, cy, 7, 128);   // window posts
      timber(cx + 28, cy + 99, 72, 6);                      // rail under the window
      timber(cx + 28, cy + 24, 72, 6);                      // rail over the window
      const x = cx + 36, y = cy + 30, w = 56, h = 68;
      ctx.fillStyle = "#f2efe6"; ctx.fillRect(x - 2, y - 2, w + 4, h + 4);
      const glass = ctx.createLinearGradient(x, y, x + w, y + h);
      glass.addColorStop(0, "#1c2530"); glass.addColorStop(1, "#3a4855");
      ctx.fillStyle = glass; ctx.fillRect(x, y, w, h);
      ctx.fillStyle = "#f2efe6"; ctx.fillRect(x + w / 2 - 2, y, 4, h); ctx.fillRect(x, y + h * 0.4, w, 3);
    }
  });
}

// Plaster facade with louvred shutters either side of tall windows (green, brown or grey per tile column).
function facadeShutters() {
  return canvasTexture(256, (ctx, s) => {
    ctx.fillStyle = "#efe8da"; ctx.fillRect(0, 0, s, s);
    speckle(ctx, s, 4000, ["#e2dac9", "#faf6ee", "#d6cdbb"], 1.2, 51);
    const shutterColors = ["#3f5a3c"];   // one colour per house: the tile repeats across the whole facade
    for (let bx = 0; bx < 2; bx++) for (let fy = 0; fy < 2; fy++) {
      const x = bx * 128 + 34, y = fy * 128 + 28, w = 60, h = 74;
      ctx.fillStyle = "#ddd4c2"; ctx.fillRect(x - 5, y - 6, w + 10, 6);           // lintel band
      ctx.fillStyle = "#d4cab6"; ctx.fillRect(x - 6, y + h, w + 12, 6);            // sill
      const color = shutterColors[0];
      for (const sx of [x - 19, x + w + 1]) {
        ctx.fillStyle = color; ctx.fillRect(sx, y, 18, h);
        ctx.fillStyle = "rgba(0,0,0,0.28)";
        for (let k = 4; k < h - 2; k += 5) ctx.fillRect(sx + 2, y + k, 14, 1.5);  // louvres
        ctx.fillStyle = "rgba(255,255,255,0.12)"; ctx.fillRect(sx, y, 2, h);
      }
      ctx.fillStyle = "#f4f2ec"; ctx.fillRect(x - 2, y - 2, w + 4, h + 4);
      const glass = ctx.createLinearGradient(x, y, x + w, y + h);
      glass.addColorStop(0, "#1d2630"); glass.addColorStop(1, "#3a4855");
      ctx.fillStyle = glass; ctx.fillRect(x, y, w, h);
      ctx.fillStyle = "#f4f2ec"; ctx.fillRect(x + w / 2 - 2, y, 4, h); ctx.fillRect(x, y + h * 0.3, w, 3);
    }
  });
}

function facadeGlass() {
  return canvasTexture(256, (ctx, s) => {
    const rand = mulberry(13);
    for (let bx = 0; bx < 4; bx++) for (let fy = 0; fy < 4; fy++) {
      const shade = 70 + Math.floor(rand() * 35);
      const glass = ctx.createLinearGradient(0, fy * s / 4, 0, (fy + 1) * s / 4);
      glass.addColorStop(0, `rgb(${shade - 20},${shade + 5},${shade + 30})`); glass.addColorStop(1, `rgb(${shade + 25},${shade + 45},${shade + 60})`);
      ctx.fillStyle = glass; ctx.fillRect(bx * s / 4, fy * s / 4, s / 4, s / 4);
    }
    ctx.fillStyle = "#c9ccd0";
    for (let k = 0; k <= 4; k++) { ctx.fillRect(k * s / 4 - 2, 0, 4, s); ctx.fillRect(0, k * s / 4 - 3, s, 6); }
  });
}

function facadeBrick() {
  return canvasTexture(256, (ctx, s) => {
    ctx.fillStyle = "#8a4a36"; ctx.fillRect(0, 0, s, s);
    const rand = mulberry(14);
    for (let row = 0; row < 32; row++) for (let col = 0; col < 9; col++) {
      const shade = 0.85 + rand() * 0.3;
      ctx.fillStyle = `rgb(${Math.floor(138 * shade)},${Math.floor(70 * shade)},${Math.floor(52 * shade)})`;
      ctx.fillRect(col * 32 - (row % 2) * 16, row * 8, 30, 6.5);
    }
    for (let bx = 0; bx < 2; bx++) for (let fy = 0; fy < 2; fy++) {
      const x = bx * s / 2 + 28, y = fy * s / 2 + 22, w = s / 2 - 56, h = s / 2 - 46;
      ctx.fillStyle = "#e8e2d6"; ctx.fillRect(x - 6, y - 6, w + 12, h + 14);
      ctx.fillStyle = "#33404c"; ctx.fillRect(x, y, w, h);
      ctx.fillStyle = "#e8e2d6"; ctx.fillRect(x + w / 2 - 2, y, 4, h); ctx.fillRect(x, y + h / 2 - 2, w, 4);
    }
  });
}

// Ashlar sandstone, as in Kronach's old town and the Rosenberg fortress: courses of squared blocks in warm
// yellow-to-reddish sandstone, weathered darker in patches. 1 tile = 7 m x 6.6 m = 18 courses.
function ashlar(ctx, s, seed, palette) {
  const rand = mulberry(seed);
  ctx.fillStyle = "#9d8a72"; ctx.fillRect(0, 0, s, s);   // mortar
  const rows = 18, rh = s / rows;
  for (let r = 0; r < rows; r++) {
    let x = -rand() * 40;
    while (x < s) {
      const w = 26 + rand() * 38, [h, sat, l] = palette(rand);
      ctx.fillStyle = `hsl(${h}, ${sat}%, ${l}%)`;
      ctx.fillRect(x + 1, r * rh + 1, w - 2, rh - 2);
      ctx.fillStyle = "rgba(255,255,255,0.08)"; ctx.fillRect(x + 1, r * rh + 1, w - 2, 1.5);
      ctx.fillStyle = "rgba(0,0,0,0.10)"; ctx.fillRect(x + 1, r * rh + rh - 2.5, w - 2, 1.5);
      if (x < 0) { ctx.fillStyle = `hsl(${h}, ${sat}%, ${l}%)`; ctx.fillRect(x + s + 1, r * rh + 1, w - 2, rh - 2); }
      x += w;
    }
  }
  speckle(ctx, s, 9000, ["rgba(90,70,50,0.5)", "rgba(230,215,190,0.4)", "rgba(120,100,80,0.4)"], 1.1, seed + 1);
  blotches(ctx, s, 10, "#4a4238", 0.12, 50, seed + 2);
}

function facadeSandstone() {
  return canvasTexture(256, (ctx, s) => {
    ashlar(ctx, s, 61, (r) => [28 + r() * 12, 30 + r() * 18, 50 + r() * 14]);
    for (const [x, y, w, h] of windowRects(s, [40, 34, 74])) {
      ctx.fillStyle = "#d9c6a4"; ctx.fillRect(x - 6, y - 7, w + 12, h + 15);   // dressed stone frame
      ctx.fillStyle = "#b9a17c"; ctx.fillRect(x - 8, y + h + 4, w + 16, 5);    // sill
      const glass = ctx.createLinearGradient(x, y, x + w, y + h);
      glass.addColorStop(0, "#1b2229"); glass.addColorStop(1, "#38434d");
      ctx.fillStyle = glass; ctx.fillRect(x, y, w, h);
      ctx.fillStyle = "rgba(230,225,215,0.8)"; ctx.fillRect(x + w / 2 - 1.5, y, 3, h); ctx.fillRect(x, y + h * 0.4, w, 2.5);
    }
  });
}

// Church: sandstone ashlar with one tall pointed (lancet) window per tile, leaded glass, buttress-like piers.
const CHURCH_WINDOW = [100, 24, 56, 216];   // x, y, w, h in the 256 px tile
function facadeChurch() {
  return canvasTexture(256, (ctx, s) => {
    ashlar(ctx, s, 71, (r) => [26 + r() * 14, 22 + r() * 18, 56 + r() * 12]);
    ctx.fillStyle = "rgba(60,45,30,0.18)"; ctx.fillRect(0, 0, 14, s); ctx.fillRect(s - 14, 0, 14, s);   // pier shadow
    const [x, y, w, h] = CHURCH_WINDOW;
    ctx.fillStyle = "#e0cfae"; ctx.fillRect(x - 8, y + 10, w + 16, h);   // tracery frame
    ctx.fillStyle = "#c9b58e"; ctx.fillRect(x - 12, y + h + 4, w + 24, 8);
    const arch = (inset) => {
      ctx.beginPath();
      ctx.moveTo(x + inset, y + h);
      ctx.lineTo(x + inset, y + w * 0.9);
      ctx.quadraticCurveTo(x + inset, y + inset * 0.5, x + w / 2, y + inset);
      ctx.quadraticCurveTo(x + w - inset, y + inset * 0.5, x + w - inset, y + w * 0.9);
      ctx.lineTo(x + w - inset, y + h);
      ctx.closePath();
    };
    arch(-6); ctx.fillStyle = "#e0cfae"; ctx.fill();
    arch(0);
    const glass = ctx.createLinearGradient(x, y, x, y + h);
    glass.addColorStop(0, "#233040"); glass.addColorStop(0.5, "#2e2a3e"); glass.addColorStop(1, "#1d2a33");
    ctx.fillStyle = glass; ctx.fill();
    ctx.save(); arch(0); ctx.clip();
    const rand = mulberry(72);
    for (let gy = y; gy < y + h; gy += 9) for (let gx = x; gx < x + w; gx += 9) {   // leaded quarries, a few coloured
      const c = rand();
      ctx.fillStyle = c < 0.08 ? "rgba(150,40,40,0.5)" : c < 0.14 ? "rgba(40,70,150,0.5)" : c < 0.18 ? "rgba(170,140,40,0.45)" : "rgba(120,140,150,0.12)";
      ctx.fillRect(gx + 1, gy + 1, 7, 7);
    }
    ctx.fillStyle = "rgba(20,20,20,0.7)";
    for (let gx = x; gx < x + w; gx += 9) ctx.fillRect(gx, y, 1, h);
    ctx.fillStyle = "#d8c7a6"; ctx.fillRect(x + w / 2 - 2.5, y + 14, 5, h - 14);   // mullion
    for (const t of [0.42, 0.72]) ctx.fillRect(x, y + h * t, w, 3);                // transoms
    ctx.restore();
  });
}

// ------------------------------------------------------------------ geometry helpers
function polylineNormals(points) {
  const normals = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(points.length - 1, i + 1)];
    let dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    normals.push([-dy / len, dx / len]);
  }
  return normals;
}

class MeshBuilder {
  constructor(uvScale = 1) { this.positions = []; this.uvs = []; this.indices = []; this.uvScale = uvScale; this.lateral = []; this.currentLateral = 99; }
  vertex(x, y, z, u, v) { this.positions.push(x, z, -y); this.uvs.push(u ?? x * this.uvScale, v ?? y * this.uvScale); this.lateral.push(this.currentLateral); return this.positions.length / 3 - 1; }
  quad(a, b, c, d) { this.indices.push(a, b, c, a, c, d); }
  ribbon(points, halfWidthAt, lift, offset = 0) {
    if (points.length < 2) return;
    const normals = polylineNormals(points);
    const ids = [];
    for (let i = 0; i < points.length; i++) {
      const [x, y, z] = points[i], [nx, ny] = normals[i], half = halfWidthAt(i), cx = x + nx * offset, cy = y + ny * offset;
      this.currentLateral = half;
      const left = this.vertex(cx + nx * half, cy + ny * half, z + lift);
      this.currentLateral = -half;
      ids.push([left, this.vertex(cx - nx * half, cy - ny * half, z + lift)]);
      this.currentLateral = 99;
    }
    for (let i = 0; i < ids.length - 1; i++) this.quad(ids[i][0], ids[i][1], ids[i + 1][1], ids[i + 1][0]);
  }
  polygon(pts, lift) {
    if (pts.length < 3) return;
    let area = 0;
    for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; area += p[0] * q[1] - q[0] * p[1]; }
    const ordered = area >= 0 ? pts : [...pts].reverse();  // counter-clockwise in sim xy = upward normal in three
    const base = ordered.map(([x, y, z]) => this.vertex(x, y, z + lift));
    for (let i = 1; i < ordered.length - 1; i++) this.indices.push(base[0], base[i], base[i + 1]);
  }
  // any simple polygon with holes (ear clipping), flat at height z: [[x, y], ...] rings in the sim frame
  shape(outer, holes, z) {
    const contour = outer.map(([x, y]) => new THREE.Vector2(x, y)), holeVecs = (holes || []).map((h) => h.map(([x, y]) => new THREE.Vector2(x, y)));
    const all = [...contour, ...holeVecs.flat()];
    const base = all.map((p) => this.vertex(p.x, p.y, z));
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, holeVecs)) this.indices.push(base[a], base[b], base[c]);
  }
  mesh(material, { castShadow = false, receiveShadow = true } = {}) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(this.uvs, 2));
    geometry.setAttribute("roadLateral", new THREE.Float32BufferAttribute(this.lateral, 1));
    geometry.setIndex(this.indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = castShadow; mesh.receiveShadow = receiveShadow;
    return mesh;
  }
}

function dashSegments(points) {
  const out = [];
  let current = [points[0]], drawn = 0, on = true;
  for (let i = 1; i < points.length; i++) {
    let [ax, ay, az] = current[current.length - 1];
    const [bx, by, bz] = points[i];
    let remaining = Math.hypot(bx - ax, by - ay);
    while (remaining > 1e-6) {
      const limit = (on ? DASH_ON_M : DASH_OFF_M) - drawn, step = Math.min(limit, remaining), t = step / remaining;
      const p = [ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t];
      if (on) current.push(p);
      drawn += step; remaining -= step; [ax, ay, az] = p;
      if (drawn >= (on ? DASH_ON_M : DASH_OFF_M) - 1e-6) {
        if (on && current.length > 1) out.push(current);
        on = !on; drawn = 0; current = [p];
      } else if (!on) current = [p];
    }
  }
  if (on && current.length > 1) out.push(current);
  return out;
}

// ------------------------------------------------------------------ static world
// Road paint, worn: tyres scrub it away in patches (holes where noise is low) and the rest is dirtied a little.
function paintMaterial(color) {
  const material = new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, side: THREE.DoubleSide });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vPaintXY;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvPaintXY = (modelMatrix * vec4(position, 1.0)).xz;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>
varying vec2 vPaintXY;
float paintHash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 15731.743); }
float paintNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(paintHash(i), paintHash(i + vec2(1, 0)), u.x), mix(paintHash(i + vec2(0, 1)), paintHash(i + vec2(1, 1)), u.x), u.y);
}`)
      .replace("#include <color_fragment>", `#include <color_fragment>
{
  float wear = 0.6 * paintNoise(vPaintXY * 1.3) + 0.4 * paintNoise(vPaintXY * 7.0);
  if (wear < 0.24) discard;
  diffuseColor.rgb *= mix(0.72, 1.0, smoothstep(0.24, 0.6, wear));
}`);
  };
  material.customProgramCacheKey = () => "road-paint";
  return wettable(material, 0.8, 0.25);
}

// ---- aerial photo (sim3d/orthophoto.py): one texture over the map, sampled by position on every ground-facing
// surface. The procedural textures stay underneath as fine detail (the photo is ~0.2-0.34 m per pixel), and the
// photo fades out towards its edges. Y toggles it.
const ORTHO = {
  map: { value: new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1) },
  rect: { value: new THREE.Vector4(0, 0, 1, 1) },     // sim-frame x0, y0, x1, y1
  weight: { value: 0 },
};
ORTHO.map.value.needsUpdate = true;
const ORTHO_GLSL = `
uniform sampler2D orthoMap;
uniform vec4 orthoRect;
uniform float orthoWeight;
float orthoCoverage(vec2 simXY) {
  vec2 lo = simXY - orthoRect.xy, hi = orthoRect.zw - simXY;
  return orthoWeight * smoothstep(0.0, 25.0, min(min(lo.x, lo.y), min(hi.x, hi.y)));
}
vec3 orthoColor(vec2 simXY) { return texture2D(orthoMap, (simXY - orthoRect.xy) / (orthoRect.zw - orthoRect.xy)).rgb; }
// photo colour with the procedural texture's light/dark grain on top (detail = procedural / its typical value)
// gain: the photo is an image of sunlit surfaces (light already in it); scaled down to an albedo
// chroma: how much of the photo's colour to keep, except on vegetation (green stays): parked cars in the photo
// leave red and blue smears on roads and pavement, so those keep little; roofs keep it all
vec3 orthoBlend(vec3 procedural, vec2 simXY, float typical, float detailAmount, float strength, float gain, float chroma) {
  float w = orthoCoverage(simXY) * strength;
  if (w <= 0.0) return procedural;
  float detail = clamp(dot(procedural, vec3(0.333)) / typical, 0.5, 1.6);
  vec3 photo = orthoColor(simXY);
  float plant = smoothstep(0.01, 0.06, photo.g - max(photo.r, photo.b));
  photo = mix(vec3(dot(photo, vec3(0.2126, 0.7152, 0.0722))), photo, mix(chroma, 1.0, plant));
  photo = pow(photo, vec3(0.82)) * 0.9;   // lift the photo's own shadows: the renderer adds today's shadows on top
  photo = mix(vec3(dot(photo, vec3(0.2126, 0.7152, 0.0722))), photo, 1.15) * vec3(1.03, 1.0, 0.95);   // a touch more colour, less haze-blue
  photo *= gain * mix(1.0, detail, detailAmount) * diffuse;
  return mix(procedural, photo, w);
}`;
function useOrtho(shader) { shader.uniforms.orthoMap = ORTHO.map; shader.uniforms.orthoRect = ORTHO.rect; shader.uniforms.orthoWeight = ORTHO.weight; }

// Drape the photo over a material that has no shader hook of its own (sidewalks, roofs): applied after the vertex
// colour, so a roof's random tint gives way to its real colour where the photo covers it.
function orthoDrape(material, key, typical, detailAmount = 0.35, strength = 1, gain = 0.75, chroma = 1) {
  material.onBeforeCompile = (shader) => {
    useOrtho(shader);
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vOrthoXY;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvOrthoXY = (modelMatrix * vec4(position, 1.0)).xz;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vOrthoXY;\n" + ORTHO_GLSL)
      .replace("#include <color_fragment>", `#include <color_fragment>
diffuseColor.rgb = orthoBlend(diffuseColor.rgb, vec2(vOrthoXY.x, -vOrthoXY.y), ${typical.toFixed(3)}, ${detailAmount.toFixed(3)}, ${strength.toFixed(3)}, ${gain.toFixed(3)}, ${chroma.toFixed(3)});`);
  };
  material.customProgramCacheKey = () => `ortho-${key}-${chroma}`;
  return material;
}

// Rain on other surfaces: darker and glossier (water film); asphalt does its own puddles in the shader.
function wettable(material, darken = 0.62, wetRoughness = 0.35) {
  if (!LOOK) return material;
  const baseColor = material.color.clone(), baseRoughness = material.roughness;
  LOOK.onWeather((wet) => {
    material.color.copy(baseColor).multiplyScalar(1 - (1 - darken) * wet);
    material.roughness = baseRoughness + (wetRoughness - baseRoughness) * wet;
  });
  return material;
}

// Asphalt wear in the shader: darker, slightly polished tyre tracks ~0.85 m either side of each lane centre
// (from the ribbon's lateral coordinate), an oil stripe down the middle, and large-scale patches so the
// procedural texture does not visibly tile.
function wearAsphalt(material) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float roadLateral;\nvarying float vRoadLateral;\nvarying vec2 vRoadXY;")
      .replace("#include <uv_vertex>", "#include <uv_vertex>\nvRoadLateral = roadLateral;\nvRoadXY = (modelMatrix * vec4(position, 1.0)).xz;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>
${ORTHO_GLSL}
uniform float roadWet;
float roadPuddle = 0.0;
varying float vRoadLateral;
varying vec2 vRoadXY;
float roadHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float roadNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(roadHash(i), roadHash(i + vec2(1, 0)), u.x), mix(roadHash(i + vec2(0, 1)), roadHash(i + vec2(1, 1)), u.x), u.y);
}
float roadTrack = 0.0;`)
      .replace("#include <map_fragment>", `#include <map_fragment>
{
  float lat = abs(vRoadLateral);
  float onLane = step(lat, 50.0);
  float jitter = 0.12 * (roadNoise(vRoadXY * 0.15) - 0.5);
  roadTrack = onLane * exp(-pow((lat - 0.85 + jitter) / 0.3, 2.0));
  float oil = onLane * exp(-pow(lat / 0.35, 2.0)) * 0.6;
  float macro = roadNoise(vRoadXY * 0.035) * 0.6 + roadNoise(vRoadXY * 0.11) * 0.4;
  float patchy = smoothstep(0.62, 0.66, roadNoise(vRoadXY * 0.06 + 17.0));
  diffuseColor.rgb *= mix(0.86, 1.1, macro) * (1.0 - 0.13 * roadTrack - 0.07 * oil) * mix(1.0, 0.8, patchy);
  diffuseColor.rgb = orthoBlend(diffuseColor.rgb, vec2(vRoadXY.x, -vRoadXY.y), 0.28, 0.5, 0.85, 0.5, 0.2);
  // rain: water darkens the surface and pools in the wheel ruts and dips
  roadPuddle = roadWet * clamp(smoothstep(0.5, 0.58, 0.65 * roadNoise(vRoadXY * 0.17 + 3.7) + 0.35 * roadNoise(vRoadXY * 0.6)) + 0.65 * roadTrack * smoothstep(0.45, 0.6, roadNoise(vRoadXY * 0.5)), 0.0, 1.0);
  diffuseColor.rgb *= mix(1.0, 0.55, roadWet) * mix(1.0, 0.7, roadPuddle);
}`)
      .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor - 0.16 * roadTrack, 0.4, 1.0);\nroughnessFactor = mix(roughnessFactor, 0.3, roadWet);\nroughnessFactor = mix(roughnessFactor, 0.025, roadPuddle);")
      .replace("#include <normal_fragment_maps>", "#include <normal_fragment_maps>\nnormal = normalize(mix(normal, nonPerturbedNormal, roadPuddle));");
    shader.uniforms.roadWet = LOOK ? LOOK.wetUniform : { value: 0 };
    useOrtho(shader);
  };
  material.customProgramCacheKey = () => "asphalt-wear";
}

// Granite setts (Kopfsteinpflaster): rows of small rounded grey stones with dark joints. 1 tile = 3 m.
function settsTexture() {
  if (TEXTURES.setts) return TEXTURES.setts;
  TEXTURES.setts = canvasTexture(512, (ctx, s) => {
    ctx.fillStyle = "#3e3c39"; ctx.fillRect(0, 0, s, s);
    const rand = mulberry(97), rows = 26, rh = s / rows;
    for (let r = 0; r < rows; r++) {
      let x = -rand() * 20;
      while (x < s) {
        const w = rh * (0.85 + rand() * 0.5), l = 38 + rand() * 18, t = rand() * 12;
        ctx.fillStyle = `hsl(${30 + t}, ${6 + rand() * 6}%, ${l}%)`;
        ctx.beginPath(); ctx.ellipse(x + w / 2, r * rh + rh / 2, w / 2 - 1.2, rh / 2 - 1.2, 0, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.08)"; ctx.beginPath(); ctx.ellipse(x + w / 2 - 1, r * rh + rh / 2 - 1.5, w / 3, rh / 4, 0, 0, Math.PI * 2); ctx.fill();
        x += w;
      }
    }
    blotches(ctx, s, 10, "#2a2826", 0.15, 70, 98);
  });
  TEXTURES.settsNormal = RENDER.normalMapFrom(THREE, TEXTURES.setts, 4.0);
  return TEXTURES.setts;
}

function insideRing(ring, x, y) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}

// Convex hull of the mapped city wall, grown by margin metres: the old town. null without a city wall.
function cityWallHull(features, margin) {
  const pts = [];
  for (const wall of features?.walls || []) if (wall.kind === "city_wall") pts.push(...wall.pts);
  if (pts.length < 6) return null;
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  for (const p of [...pts].reverse()) { while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  const cx = hull.reduce((a, p) => a + p[0], 0) / hull.length, cy = hull.reduce((a, p) => a + p[1], 0) / hull.length;
  return hull.map(([x, y]) => { const d = Math.hypot(x - cx, y - cy) || 1; return [x + (x - cx) / d * margin, y + (y - cy) / d * margin]; });
}

function buildRoads(sceneData) {
  const tex = textures();
  const group = new THREE.Group();
  const asphaltMap = tex.asphalt.clone(); asphaltMap.needsUpdate = true;
  const asphalt = new THREE.MeshStandardMaterial({ color: 0xffffff, map: asphaltMap, normalMap: tex.asphaltNormal, normalScale: new THREE.Vector2(0.9, 0.9), roughness: 0.86, metalness: 0, side: THREE.DoubleSide });
  const lanes = new MeshBuilder(1 / 6), cobbles = new MeshBuilder(1 / 3);
  // Old town: the streets inside the city walls (convex hull of the mapped city wall, +15 m) are cobbled
  const oldTown = cityWallHull(sceneData.features, 15);
  for (const lane of sceneData.lanes) {
    const widths = lane.w, mid = lane.pts[Math.floor(lane.pts.length / 2)];
    const builder = oldTown && insideRing(oldTown, mid[0], mid[1]) ? cobbles : lanes;
    builder.ribbon(lane.pts, (i) => 0.5 * (Array.isArray(widths) ? (widths[i] || 3.7) : widths) + 0.15, ROAD_LIFT);
  }
  if (cobbles.positions.length) {
    const setts = new THREE.MeshStandardMaterial({ map: settsTexture(), normalMap: TEXTURES.settsNormal, normalScale: new THREE.Vector2(1.2, 1.2), roughness: 0.92, side: THREE.DoubleSide });
    wearAsphalt(setts);   // same wear, puddles and photo drape as the asphalt
    setts.userData.noSnow = true;
    LOOK?.onWeather((wet) => { setts.envMapIntensity = 1 + 1.4 * wet; });
    group.add(cobbles.mesh(setts));
  }
  for (const [px0, py0, px1, py1, z] of sceneData.city?.paving || []) {
    lanes.polygon([[px0, py0, z], [px1, py0, z], [px1, py1, z], [px0, py1, z]], ROAD_LIFT - 0.012);
  }
  // car parks (OSM amenity=parking): asphalt under the parked cars, the aerial photo shows through where there is one
  for (const lot of (sceneData.features?.landuse || []).filter((l) => l.kind === "parking")) {
    for (const area of lot.areas) {
      const ccw = (ring) => ring.reduce((a, p, i) => { const q = ring[(i + 1) % ring.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0) > 0;
      const outer = ccw(area.outer) ? area.outer : [...area.outer].reverse();
      lanes.shape(outer, (area.holes || []).map((h) => (ccw(h) ? [...h].reverse() : h)), (sceneData.z_ground ?? 0) + 0.035);
    }
  }
  wearAsphalt(asphalt);
  asphalt.userData.noSnow = true;   // plowed
  LOOK?.onWeather((wet) => { asphalt.envMapIntensity = 1 + 1.6 * wet; });   // a water film mirrors the sky
  group.add(lanes.mesh(asphalt));

  const white = new MeshBuilder(), yellow = new MeshBuilder();
  for (const line of sceneData.lines) {
    // Real (European) cities: the converter writes CARLA's yellow centre-line types for the policy, painted white
    const builder = YELLOW_LINES.has(line.type) && !sceneData.city?.real ? yellow : white;
    const pieces = BROKEN_LINES.has(line.type) ? dashSegments(line.pts) : [line.pts];
    const offsets = DOUBLE_LINES.has(line.type) ? [-0.1, 0.1] : [0];
    for (const piece of pieces) for (const offset of offsets) builder.ribbon(piece, () => 0.06, LINE_LIFT, offset);
  }
  group.add(white.mesh(paintMaterial(COLORS.white)), yellow.mesh(paintMaterial(COLORS.yellow)));

  const stripes = new MeshBuilder();
  for (const walk of sceneData.crosswalks) {
    const { c, dir, len, wid } = walk;
    const across = [-dir[1], dir[0]];
    const count = Math.max(1, Math.floor(len / 1.0));
    const half = Math.max(0.6, wid / 2 - 0.15);
    for (let k = 0; k < count; k++) {
      const s = -len / 2 + (k + 0.5) * (len / count);
      const corner = (along, side) => [c[0] + dir[0] * along + across[0] * side, c[1] + dir[1] * along + across[1] * side, c[2]];
      stripes.polygon([corner(s - 0.25, -half), corner(s + 0.25, -half), corner(s + 0.25, half), corner(s - 0.25, half)], LINE_LIFT);
    }
  }
  group.add(stripes.mesh(paintMaterial(COLORS.white)));

  const bumps = new MeshBuilder();
  for (const bump of sceneData.speed_bumps) bumps.polygon(bump.pts, LINE_LIFT);
  group.add(bumps.mesh(paintMaterial(COLORS.yellow)));

  const curbs = new MeshBuilder();
  // the granite kerb stands 1.5 cm proud of the pavement: level with it, the two surfaces z-fight into a jagged seam
  for (const edge of sceneData.edges) curbs.ribbon(edge.pts, () => 0.15, CURB_HEIGHT + 0.015);
  group.add(curbs.mesh(wettable(new THREE.MeshStandardMaterial({ color: COLORS.curb, roughness: 0.85 }), 0.7, 0.4), { castShadow: true }));
  return group;
}

function buildSidewalks(city, groundZ) {
  const tex = textures();
  const top = new MeshBuilder(1 / 3), faces = new MeshBuilder(1 / 3);
  for (const walk of city.sidewalks) {
    const inner = walk.in, outer = walk.out;
    const ids = inner.map((p, i) => [top.vertex(p[0], p[1], p[2] + CURB_HEIGHT), top.vertex(outer[i][0], outer[i][1], outer[i][2] + CURB_HEIGHT)]);
    for (let i = 0; i < ids.length - 1; i++) top.quad(ids[i][0], ids[i + 1][0], ids[i + 1][1], ids[i][1]);
    for (const [line, bottom] of [[inner, (z) => z], [outer, (z) => Math.min(z, groundZ) - 0.05]]) {
      let distance = 0;
      const cols = line.map((p, i) => {
        if (i) distance += Math.hypot(p[0] - line[i - 1][0], p[1] - line[i - 1][1]);
        return [faces.vertex(p[0], p[1], bottom(p[2]), distance / 3, 0), faces.vertex(p[0], p[1], p[2] + CURB_HEIGHT, distance / 3, 0.05)];
      });
      for (let i = 0; i < cols.length - 1; i++) faces.quad(cols[i][0], cols[i + 1][0], cols[i + 1][1], cols[i][1]);
    }
  }
  const material = orthoDrape(wettable(new THREE.MeshStandardMaterial({ map: tex.concrete, normalMap: tex.concreteNormal, roughness: 0.9, side: THREE.DoubleSide }), 0.62, 0.32), "sidewalk", 0.6, 0.4, 0.8, 0.62, 0.3);
  const group = new THREE.Group();
  group.add(top.mesh(material), faces.mesh(new THREE.MeshStandardMaterial({ color: 0xc9c5bd, roughness: 0.85, side: THREE.DoubleSide }), { castShadow: true }));
  return group;
}

function buildBuildings(city, groundZ) {
  const tex = textures();
  const styles = tex.facades.map(() => ({ walls: new MeshBuilder(), roofs: new MeshBuilder(1 / 8) }));
  for (const [x, y, z, width, depth, height, yaw, style] of city.buildings) {
    const { walls, roofs } = styles[style];
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const corner = (u, v) => [x + c * u - s * v, y + s * u + c * v];
    const pts = [corner(-width / 2, -depth / 2), corner(width / 2, -depth / 2), corner(width / 2, depth / 2), corner(-width / 2, depth / 2)];
    const base = Math.min(z, groundZ) - 0.3, top = z + height;
    for (let i = 0; i < 4; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % 4];
      const length = Math.hypot(bx - ax, by - ay);
      const uMax = Math.round(length / FACADE_BAY_M) / 2 || 0.5, vBase = (base - z) / (2 * FACADE_FLOOR_M), vTop = height / (2 * FACADE_FLOOR_M);
      const a = walls.vertex(ax, ay, base, 0, vBase), b = walls.vertex(bx, by, base, uMax, vBase);
      const cTop = walls.vertex(bx, by, top, uMax, vTop), d = walls.vertex(ax, ay, top, 0, vTop);
      walls.quad(a, d, cTop, b);
    }
    const roofIds = pts.map(([px, py]) => roofs.vertex(px, py, top));
    roofs.quad(roofIds[0], roofIds[3], roofIds[2], roofIds[1]);
    if (height > 18) {
      const hvac = [corner(-width * 0.2, -depth * 0.15), corner(width * 0.15, -depth * 0.15), corner(width * 0.15, depth * 0.2), corner(-width * 0.2, depth * 0.2)];
      const hTop = top + 2.2;
      const hv = hvac.map(([px, py]) => [roofs.vertex(px, py, top), roofs.vertex(px, py, hTop)]);
      for (let i = 0; i < 4; i++) roofs.quad(hv[i][0], hv[(i + 1) % 4][0], hv[(i + 1) % 4][1], hv[i][1]);
      roofs.quad(hv[0][1], hv[1][1], hv[2][1], hv[3][1]);
    }
  }
  const group = new THREE.Group();
  const roofMaterial = new THREE.MeshStandardMaterial({ map: tex.roof, roughness: 0.95, side: THREE.DoubleSide });
  styles.forEach(({ walls, roofs }, style) => {
    if (!walls.indices.length) return;
    const mask = tex.facadeMasks[style];
    const material = facadeMaterial(style);
    group.add(walls.mesh(material, { castShadow: true }), roofs.mesh(roofMaterial, { castShadow: true }));
  });
  return group;
}

// Windows with depth, in the shader: inside a window rectangle the view ray is marched ~20 cm into the wall
// (screen-space derivatives give the wall's uv gradients, so no tangents are needed). Where the ray still lands
// on the glass we show the glass there (it shifts with parallax); otherwise we are looking at the reveal (the
// side wall of the opening), shaded by which side it is. Tile = 2 bays x 2 floors = 256 px.
const WINDOW_LAYOUT = {
  0: { cell: 64, inset: [3, 4, 8], depth: 0.07 },     // curtain wall: shallow mullions
  1: { cell: 128, inset: [22, 26, 50], depth: 0.22 },
  2: { cell: 128, inset: [28, 22, 46], depth: 0.26 },  // brick: deeper reveals
  3: { cell: 128, inset: [22, 26, 50], depth: 0.22 },
  4: { cell: 128, inset: [36, 30, 60], depth: 0.16 },  // half-timber: small windows set in the timber frame
  5: { cell: 128, inset: [34, 28, 54], depth: 0.22 },  // plaster with shutters
  6: { cell: 128, inset: [40, 34, 74], depth: 0.45 },  // sandstone: small windows in thick walls
  7: { cell: 256, inset: [100, 24, 40], depth: 0.5 },  // church: one tall lancet per tile, deep reveals
};
function recessWindows(material, style, tinted = false, weathered = false) {
  const layout = WINDOW_LAYOUT[style];
  material.onBeforeCompile = (shader) => {
    if (weathered) {
      shader.defines = { ...(shader.defines || {}), WEATHERED: "" };
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nattribute float wallH;\nvarying float vWallH;\nvarying vec3 vWorldP;")
        .replace("#include <project_vertex>", "#include <project_vertex>\nvWallH = wallH;\nvWorldP = (modelMatrix * vec4(transformed, 1.0)).xyz;");
    }
    shader.uniforms.winCell = { value: layout.cell };
    shader.uniforms.winInset = { value: new THREE.Vector3(...layout.inset) };
    shader.uniforms.winDepth = { value: layout.depth };
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>
uniform float winCell, winDepth;
uniform vec3 winInset;
float winReveal = 0.0, winGlass = 0.0;
vec3 winLit = vec3(1.0);
// window rectangle of the cell containing px (canvas pixels, y down): xy min, zw max
vec4 winRect(vec2 px) {
  vec2 cell = floor(px / winCell) * winCell;
  return vec4(cell.x + winInset.x, cell.y + winInset.y, cell.x + winCell - winInset.x, cell.y + winInset.y + winCell - winInset.z);
}
bool inRect(vec2 px, vec4 r) { return px.x > r.x && px.x < r.z && px.y > r.y && px.y < r.w; }
#ifdef WEATHERED
varying float vWallH;
varying vec3 vWorldP;
float wHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float wNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(wHash(i), wHash(i + vec2(1, 0)), f.x), mix(wHash(i + vec2(0, 1)), wHash(i + vec2(1, 1)), f.x), f.y);
}
#endif`)
      .replace("#include <map_fragment>", `
{
  vec2 uv0 = vMapUv;
  vec2 px = vec2(fract(uv0.x), 1.0 - fract(uv0.y)) * 256.0;
  vec4 rect = winRect(px);
  vec4 texel = texture2D(map, uv0);
  if (inRect(px, rect)) {
    // at night about half the windows are lit, each its own brightness and warmth, a different pattern per house
    vec2 cellId = floor(vec2(uv0.x, -uv0.y) * 256.0 / winCell);
    #if defined(USE_COLOR)
    cellId += floor(vColor.rg * 97.0) * 13.0;
    #endif
    float hv = fract(sin(dot(cellId, vec2(12.9898, 78.233))) * 43758.5453);
    float on = step(hv, 0.5) * (0.55 + 0.9 * fract(hv * 17.13));
    winLit = on * mix(vec3(1.0, 0.86, 0.66), vec3(0.85, 0.92, 1.0), step(0.82, fract(hv * 31.7)));
    vec3 pos = -vViewPosition;
    vec3 dp1 = dFdx(pos), dp2 = dFdy(pos);
    vec2 duv1 = dFdx(uv0), duv2 = dFdy(uv0);
    vec3 n = normalize(cross(dp1, dp2));
    vec3 viewDir = normalize(vViewPosition);
    if (dot(n, viewDir) < 0.0) n = -n;
    vec3 dp2perp = cross(dp2, n), dp1perp = cross(n, dp1);
    float det = dot(dp1, dp2perp);
    vec3 gradU = (dp2perp * duv1.x + dp1perp * duv2.x) / det;
    vec3 gradV = (dp2perp * duv1.y + dp1perp * duv2.y) / det;
    float facing = max(dot(viewDir, n), 0.05);
    // at grazing angles the parallax offset explodes into smeared stripes: fade the recess out there
    vec3 lateral = -(viewDir - n * dot(viewDir, n)) * (winDepth * smoothstep(0.12, 0.35, facing) / max(facing, 0.25));
    vec2 hitUv = uv0 + vec2(dot(lateral, gradU), dot(lateral, gradV));
    vec2 hitPx = px + (vec2(hitUv.x, -hitUv.y) - vec2(uv0.x, -uv0.y)) * 256.0;
    if (inRect(hitPx, rect)) {
      texel = texture2D(map, hitUv);
      // glass: a metal mirrors in its own (near-black) colour, so the panes read as holes; tinted dielectric glass
      // instead, grey-blue face on, the sky at an angle (bars and frames in the texture stay as they are)
      float dark = 1.0 - smoothstep(0.18, 0.32, dot(texel.rgb, vec3(0.333)));
      winGlass = dark;
      texel.rgb = mix(texel.rgb, vec3(0.30, 0.35, 0.41), 0.65 * dark);
    } else {
      // which reveal we see: the side the ray left the rectangle through
      vec2 over = max(rect.xy - hitPx, hitPx - rect.zw) / (abs(hitPx - px) + 1e-3);
      float shade = over.y > over.x ? (hitPx.y < rect.y ? 0.42 : 0.92) : 0.66;  // head (shadowed), sill, jambs
      texel = vec4(vec3(0.78, 0.76, 0.72) * shade, 1.0);
      winReveal = 1.0;
    }
  }
  diffuseColor *= texel;
#ifdef WEATHERED
  if (winGlass < 0.5) {
    // years of weather: a darker splash zone at the foot, rain streaks running down from sills and eaves,
    // and large soft blotches so no two stretches of plaster are the same shade
    float along = vWorldP.x + vWorldP.z;
    float splash = 1.0 - smoothstep(0.0, 0.9 + 0.5 * wNoise(vec2(along * 0.6, 3.1)), vWallH);
    float streak = smoothstep(0.55, 0.95, wNoise(vec2(along * 2.3, vWorldP.y * 0.12))) * (0.6 + 0.4 * wNoise(vec2(along * 0.4, vWorldP.y * 0.7)));
    float blotch = wNoise(vWorldP.xz * 0.11 + vWorldP.y * 0.05) * 0.6 + wNoise(vWorldP.xz * 0.43 + vWorldP.y * 0.31) * 0.4;
    float grime = 0.28 * splash + 0.13 * streak + 0.1 * (blotch - 0.5);
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.78, 0.75, 0.69), clamp(grime * 2.2, 0.0, 1.0));
    diffuseColor.rgb *= 1.0 - 0.5 * max(grime, 0.0);
  }
#endif
}`)
      .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\nif (winReveal > 0.5) roughnessFactor = 0.9;\nroughnessFactor = mix(roughnessFactor, 0.07, winGlass);")
      .replace("#include <metalnessmap_fragment>", "#include <metalnessmap_fragment>\nif (winReveal > 0.5) metalnessFactor = 0.0;\nmetalnessFactor = mix(metalnessFactor, 0.35, winGlass);")
      .replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\ntotalEmissiveRadiance *= (1.0 - winReveal) * winLit;");
  };
  material.customProgramCacheKey = () => `facade-${style}-${tinted}-${weathered}`;
}

// Facade: colour + roughness/metalness mask (glass reflects the sky) + relief + windows that light up at night.
const FACADE_MATERIALS = {};
function facadeMaterial(style, tinted = false, weathered = false) {
  const cacheKey = `${style}:${tinted}:${weathered}`;
  if (FACADE_MATERIALS[cacheKey]) return FACADE_MATERIALS[cacheKey];
  const tex = textures();
  const mask = tex.facadeMasks[style];
  const material = new THREE.MeshStandardMaterial({
    map: tex.facades[style], roughnessMap: mask, metalnessMap: mask, roughness: 1, metalness: 1, envMapIntensity: 1.3,
    normalMap: tex.facadeNormals[style], normalScale: new THREE.Vector2(0.6, 0.6),
    emissiveMap: tex.facadeLights[style], emissive: 0xffffff, emissiveIntensity: 0, side: THREE.DoubleSide,
    vertexColors: tinted,   // real buildings carry a per-building plaster / brick tint
  });
  nightDriven(material, "emissiveIntensity", 0, 0.95);
  recessWindows(material, style, tinted, weathered);
  return (FACADE_MATERIALS[cacheKey] = material);
}

function decodeFloat32(b64) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Float32Array(bytes.buffer);
}

// Real buildings (LoD2 CityGML / OSM footprints, see sim3d.realcity): triangle soups in the map frame,
// shifted into the sim frame by real.offset and converted to three's y-up axes.
function buildRealBuildings(real) {
  const tex = textures();
  const [ox, oy, oz] = real.offset;
  const TILE_M = 200;
  // One mesh per 200 m tile so frustum culling and the camera-occlusion raycast skip far buildings.
  const tiledGeometries = (entry, wallHeights = false) => {
    const pos = decodeFloat32(entry.pos), uv = decodeFloat32(entry.uv);
    const col = entry.col ? Uint8Array.from(atob(entry.col), (c) => c.charCodeAt(0)) : null;
    const tiles = new Map();
    for (let t = 0; t < pos.length; t += 9) {
      const key = `${Math.floor((pos[t] - ox) / TILE_M)},${Math.floor((pos[t + 1] - oy) / TILE_M)}`;
      let list = tiles.get(key);
      if (!list) tiles.set(key, (list = []));
      list.push(t / 9);
    }
    return [...tiles.values()].map((triangles) => {
      const out = new Float32Array(triangles.length * 9), outUv = new Float32Array(triangles.length * 6);
      const outCol = col ? new Uint8Array(triangles.length * 9) : null;
      triangles.forEach((tri, k) => {
        for (let v = 0; v < 3; v++) {
          const i = tri * 9 + v * 3, o = k * 9 + v * 3;
          out[o] = pos[i] - ox; out[o + 1] = pos[i + 2] - oz; out[o + 2] = -(pos[i + 1] - oy);
          if (outCol) { outCol[o] = col[i]; outCol[o + 1] = col[i + 1]; outCol[o + 2] = col[i + 2]; }
          outUv[k * 6 + v * 2] = uv[tri * 6 + v * 2]; outUv[k * 6 + v * 2 + 1] = uv[tri * 6 + v * 2 + 1];
        }
      });
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(out, 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(outUv, 2));
      if (outCol) geometry.setAttribute("color", new THREE.BufferAttribute(outCol, 3, true));
      if (wallHeights) {
        // height above the wall's foot (the lowest corner of each triangle: wall quads split into two triangles
        // that both touch the ground), for the splash-zone grime in facadeMaterial
        const h = new Float32Array(out.length / 3);
        for (let t = 0; t < out.length; t += 9) {
          const foot = Math.min(out[t + 1], out[t + 4], out[t + 7]);
          for (let v = 0; v < 3; v++) h[t / 3 + v] = out[t + 1 + v * 3] - foot;
        }
        geometry.setAttribute("wallH", new THREE.BufferAttribute(h, 1));
      }
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      return geometry;
    });
  };
  const group = new THREE.Group();
  const addMeshes = (entry, material, wallHeights = false) => {
    for (const geometry of tiledGeometries(entry, wallHeights)) {
      const mesh = new THREE.Mesh(geometry, material);
      mesh.castShadow = mesh.receiveShadow = true;
      group.add(mesh);
    }
  };
  for (const entry of real.walls) {
    addMeshes(entry, facadeMaterial(entry.style, !!entry.col, true), true);
  }
  // Brick chimneys on pitched roofs (sim3d/realcity.py puts them on the ridge): stack + concrete cap
  const chimneys = real.chimneys || [];
  if (chimneys.length) {
    const count = chimneys.length / 4;
    const brick = wettable(new THREE.MeshStandardMaterial({ map: tex.facades[2], roughness: 0.9 }), 0.7, 0.4);
    const stack = new THREE.InstancedMesh(new THREE.BoxGeometry(0.62, 2.4, 0.5).translate(0, -1.2, 0), brick, count);
    const cap = new THREE.InstancedMesh(new THREE.BoxGeometry(0.78, 0.1, 0.66), new THREE.MeshStandardMaterial({ color: 0x8b8a86, roughness: 0.8 }), count);
    const matrix = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), up = new THREE.Vector3(0, 1, 0);
    for (let k = 0; k < count; k++) {
      const [x, y, z, yaw] = chimneys.slice(4 * k, 4 * k + 4);
      q.setFromAxisAngle(up, yaw);
      const position = new THREE.Vector3(x - ox, z - oz, -(y - oy));
      stack.setMatrixAt(k, matrix.compose(position, q, one));
      cap.setMatrixAt(k, matrix.compose(position.clone().setY(position.y + 0.05), q, one));
    }
    stack.castShadow = cap.castShadow = true; stack.receiveShadow = true;
    group.add(stack, cap);
  }
  for (const entry of real.roofs) {
    addMeshes(entry, orthoDrape(wettable(new THREE.MeshStandardMaterial({ map: entry.kind === "tile" ? tex.roofTile : tex.roof, normalMap: entry.kind === "tile" ? tex.roofTileNormal : null, roughness: entry.kind === "tile" ? 0.78 : 0.95, side: THREE.DoubleSide, vertexColors: !!entry.col }), 0.7, 0.3), `roof-${entry.kind}`, entry.kind === "tile" ? 0.35 : 0.3, 0.25, 1.0, 0.72));
  }
  return group;
}

// Blend the lawn with pavers wherever the city's ground mask says the ground is built up (see city.py).
function applyUrbanGround(material, mask) {
  const urban = new THREE.TextureLoader().load(`data:image/png;base64,${mask.png}`);
  urban.flipY = false;
  urban.colorSpace = THREE.NoColorSpace;
  urban.magFilter = urban.minFilter = THREE.LinearFilter;
  urban.generateMipmaps = false;
  const uniforms = {
    urbanMask: { value: urban },
    paveMap: { value: textures().pavers },
    maskOrigin: { value: new THREE.Vector2(mask.x0, mask.y0) },
    maskSize: { value: new THREE.Vector2(mask.width * mask.cell, mask.height * mask.cell) },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    useOrtho(shader);
    useWater(shader);
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vGroundXY;")
      .replace("#include <project_vertex>", "#include <project_vertex>\nvGroundXY = (modelMatrix * vec4(transformed, 1.0)).xz;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>
varying vec2 vGroundXY;
uniform sampler2D urbanMask;
uniform sampler2D paveMap;
uniform vec2 maskOrigin;
uniform vec2 maskSize;
${ORTHO_GLSL}
${WATER_GLSL}
float groundHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float groundNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(groundHash(i), groundHash(i + vec2(1, 0)), u.x), mix(groundHash(i + vec2(0, 1)), groundHash(i + vec2(1, 1)), u.x), u.y);
}`)
      .replace("#include <map_fragment>", `
        vec2 simXY = vec2(vGroundXY.x, -vGroundXY.y);
        if (waterAt(simXY) > 0.5) discard;   // the river bed lies below
        vec2 maskUv = (simXY - maskOrigin) / maskSize;
        float paved = texture2D(urbanMask, clamp(maskUv, 0.0, 1.0)).r;
        if (any(lessThan(maskUv, vec2(0.0))) || any(greaterThan(maskUv, vec2(1.0)))) paved = 0.0;
        vec4 lawn = texture2D(map, vMapUv);
        // break the tiling: large patches of drier, yellower grass and darker lush grass; stained paving
        float patchA = groundNoise(simXY * 0.025) * 0.65 + groundNoise(simXY * 0.09) * 0.35;
        float patchB = groundNoise(simXY * 0.05 + 31.0);
        lawn.rgb *= mix(0.78, 1.12, patchA);
        lawn.rgb = mix(lawn.rgb, lawn.rgb * vec3(1.18, 1.08, 0.72), smoothstep(0.55, 0.8, patchB) * 0.6);
        vec4 pavers = texture2D(paveMap, simXY / 4.0);
        pavers.rgb *= mix(0.85, 1.1, groundNoise(simXY * 0.07 + 7.0));
        // a soft, slightly irregular lawn edge
        float edge = smoothstep(0.3, 0.7, paved + (groundNoise(simXY * 0.8) - 0.5) * 0.25);
        diffuseColor *= mix(lawn, pavers, edge);
        diffuseColor.rgb = orthoBlend(diffuseColor.rgb, simXY, 0.3, 0.3, 1.0, 0.68, 0.35);`);
  };
  material.customProgramCacheKey = () => "urban-ground";
}

// ================================================================== OSM features (sim3d/osmfeatures.py)
// Rivers sunk 2 m below the ground between stone embankments, bridge decks and parapets where roads cross them,
// supports under elevated roads, the railway (ballast, sleepers, rails, catenary, platforms), city walls, and a
// regional train that runs through the station. All of it is scenery: the policy never sees it.

const WATER = { map: { value: null }, rect: { value: new THREE.Vector4(0, 0, 1, 1) }, on: { value: 0 } };
const FEATURE_TIME = { value: 0 };

// Water areas rasterised (0.5 m/px) into a mask: the ground shader cuts its hole with it, the scenery tests it.
function rasterWater(features) {
  const polys = features.water || [];
  if (!polys.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of polys) for (const [x, y] of p.outer) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const res = Math.max(0.5, Math.max(x1 - x0, y1 - y0) / 4096);
  const w = Math.ceil((x1 - x0) / res) + 2, h = Math.ceil((y1 - y0) / res) + 2;
  const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#fff";
  const px = ([x, y]) => [(x - x0) / res + 1, (y - y0) / res + 1];   // row 0 = y0 (texture flipY off)
  for (const p of polys) {
    ctx.beginPath();
    for (const ring of [p.outer, ...(p.holes || [])]) ring.forEach((pt, i) => { const [u, v] = px(pt); i ? ctx.lineTo(u, v) : ctx.moveTo(u, v); });
    ctx.fill("evenodd");
  }
  const data = ctx.getImageData(0, 0, w, h).data;
  const texture = new THREE.CanvasTexture(canvas);
  texture.flipY = false; texture.colorSpace = THREE.NoColorSpace; texture.generateMipmaps = false;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  const ox = x0 - res, oy = y0 - res;
  return {
    texture, rect: new THREE.Vector4(ox, oy, w * res, h * res),
    test: (x, y) => { const i = Math.floor((x - ox) / res), j = Math.floor((y - oy) / res); return i >= 0 && j >= 0 && i < w && j < h && data[(j * w + i) * 4] > 127; },
  };
}

const WATER_GLSL = `
uniform sampler2D waterMask;
uniform vec4 waterRect;
uniform float waterOn;
float waterAt(vec2 simXY) {
  vec2 uv = (simXY - waterRect.xy) / waterRect.zw;
  if (waterOn < 0.5 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return 0.0;
  return texture2D(waterMask, uv).r;
}`;
function useWater(shader) { shader.uniforms.waterMask = WATER.map; shader.uniforms.waterRect = WATER.rect; shader.uniforms.waterOn = WATER.on; }

// Stone for embankments, parapets, walls and piers: plain ashlar (the sandstone facade without windows).
function stoneTexture() {
  if (TEXTURES.stone) return TEXTURES.stone;
  TEXTURES.stone = canvasTexture(256, (ctx, s) => ashlar(ctx, s, 81, (r) => [28 + r() * 12, 22 + r() * 16, 46 + r() * 14]));
  TEXTURES.stoneNormal = RENDER.normalMapFrom(THREE, TEXTURES.stone, 2.6);
  return TEXTURES.stone;
}
function stoneMaterial(tint = 0xffffff) {
  return wettable(new THREE.MeshStandardMaterial({ map: stoneTexture(), normalMap: TEXTURES.stoneNormal, normalScale: new THREE.Vector2(0.8, 0.8), color: tint, roughness: 0.92 }), 0.7, 0.45);
}

// Vertical strip along a polyline: two faces, a top and end caps. uv in metres / tile size (7 m x 6.6 m).
function addWallStrip(builder, pts, zBottom, zTop, thickness, zAt = null) {
  if (pts.length < 2) return;
  const normals = polylineNormals(pts);
  let arc = 0;
  const rows = [];
  for (let i = 0; i < pts.length; i++) {
    if (i) arc += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const [x, y] = pts[i], [nx, ny] = normals[i], half = thickness / 2, base = zAt ? zAt(i) : 0;
    rows.push({ x, y, nx, ny, half, arc, b: zBottom + base, t: zTop + base });
  }
  const U = 7, V = 6.6;
  for (const side of [1, -1]) {
    let prev = null;
    for (const r of rows) {
      const x = r.x + side * r.nx * r.half, y = r.y + side * r.ny * r.half;
      const lo = builder.vertex(x, y, r.b, r.arc / U, r.b / V), hi = builder.vertex(x, y, r.t, r.arc / U, r.t / V);
      if (prev) side > 0 ? builder.quad(prev[0], lo, hi, prev[1]) : builder.quad(prev[0], prev[1], hi, lo);
      prev = [lo, hi];
    }
  }
  let prev = null;
  for (const r of rows) {   // top
    const a = builder.vertex(r.x + r.nx * r.half, r.y + r.ny * r.half, r.t, r.arc / U, 0);
    const b = builder.vertex(r.x - r.nx * r.half, r.y - r.ny * r.half, r.t, r.arc / U, thickness / V);
    if (prev) builder.quad(prev[0], prev[1], b, a);
    prev = [a, b];
  }
  for (const [r, s] of [[rows[0], -1], [rows[rows.length - 1], 1]]) {   // end caps
    const a = builder.vertex(r.x + r.nx * r.half, r.y + r.ny * r.half, r.b, 0, r.b / V), b = builder.vertex(r.x - r.nx * r.half, r.y - r.ny * r.half, r.b, thickness / U, r.b / V);
    const c = builder.vertex(r.x - r.nx * r.half, r.y - r.ny * r.half, r.t, thickness / U, r.t / V), d = builder.vertex(r.x + r.nx * r.half, r.y + r.ny * r.half, r.t, 0, r.t / V);
    s > 0 ? builder.quad(a, b, c, d) : builder.quad(a, d, c, b);
  }
}

// Snow cover (weather "snow"): every lit material in the world gets white on its upward-facing parts, scaled by
// LOOK.snowUniform; roads stay dark (plowed, slushy), water stays water. Wraps the material's own shader hook.
const SNOW_WRAPPED = new WeakSet();
function snowCover(material) {
  if (!LOOK || SNOW_WRAPPED.has(material) || !material.isMeshStandardMaterial || material.userData.noSnow) return;
  SNOW_WRAPPED.add(material);
  const previous = material.onBeforeCompile, key = material.customProgramCacheKey();
  material.onBeforeCompile = (shader, renderer) => {
    previous?.call(material, shader, renderer);
    shader.uniforms.snowAmount = LOOK.snowUniform;
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float snowAmount;")
      .replace("#include <emissivemap_fragment>", `
if (snowAmount > 0.0) {
  vec3 worldNormal = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
  float cover = snowAmount * smoothstep(0.3, 0.72, worldNormal.y);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.9, 0.92, 0.95), cover);
  roughnessFactor = mix(roughnessFactor, 0.75, cover);
  metalnessFactor = mix(metalnessFactor, 0.0, cover);
}
#include <emissivemap_fragment>`);
  };
  material.customProgramCacheKey = () => `${key}|snow`;
}

// ExtrudeGeometry uvs in metres: caps tiled by capTile metres, sides as stone courses (7 m x 6.6 m tiles)
function metricUv(geometry, capTile) {
  const uv = geometry.attributes.uv, pos = geometry.attributes.position, normal = geometry.attributes.normal;
  for (let i = 0; i < uv.count; i++) {
    if (Math.abs(normal.getY(i)) > 0.5) uv.setXY(i, pos.getX(i) / capTile, pos.getZ(i) / capTile);
    else uv.setXY(i, (pos.getX(i) + pos.getZ(i)) / 7, pos.getY(i) / 6.6);
  }
  return geometry;
}

function shapeFrom(area) {
  const shape = new THREE.Shape(area.outer.map(([x, y]) => new THREE.Vector2(x, y)));
  for (const hole of area.holes || []) shape.holes.push(new THREE.Path(hole.map(([x, y]) => new THREE.Vector2(x, y))));
  return shape;
}

function waterMaterial() {
  // a river is dark olive-brown seen from above; the bright look comes from the sky it mirrors at grazing angles
  const material = new THREE.MeshStandardMaterial({ color: 0x23291f, roughness: 0.1, metalness: 0.0, envMapIntensity: 1.0 });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.waterTime = FEATURE_TIME;
    shader.uniforms.waterWet = LOOK ? LOOK.wetUniform : { value: 0 };
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec2 vWaterXY;")
      .replace("#include <project_vertex>", "#include <project_vertex>\nvWaterXY = (modelMatrix * vec4(transformed, 1.0)).xz;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", `#include <common>
varying vec2 vWaterXY;
uniform float waterTime, waterWet;
vec2 waveGrad(vec2 p, vec2 dir, float k, float speed, float amp) {
  float phase = dot(p, dir) * k + waterTime * speed;
  return dir * cos(phase) * k * amp;
}`)
      .replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
{
  vec2 p = vWaterXY;
  // short waves fade out with distance before they alias into white speckle (a mirror at sub-pixel scale)
  float dist = length(vViewPosition), nearW = exp(-dist / 25.0), midW = exp(-dist / 70.0);
  vec2 g = waveGrad(p, normalize(vec2(1.0, 0.31)), 0.9, 1.3, 0.030) + waveGrad(p, normalize(vec2(-0.42, 1.0)), 1.7, 1.9, 0.018 * midW)
         + waveGrad(p, normalize(vec2(0.8, -0.6)), 3.7, 2.7, 0.008 * midW) + waveGrad(p, normalize(vec2(-0.9, -0.2)), 7.1, 3.6, (0.004 + 0.012 * waterWet) * nearW)
         + waveGrad(p, normalize(vec2(0.15, 0.99)), 12.3, 5.1, (0.002 + 0.008 * waterWet) * nearW);
  g /= 1.0 + dist / 120.0;
  vec3 bumped = normalize(vec3(-g.x, 1.0, -g.y));
  normal = normalize((viewMatrix * vec4(bumped, 0.0)).xyz);
}`)
      .replace("#include <color_fragment>", `#include <color_fragment>
diffuseColor.rgb *= 0.9 + 0.2 * sin(vWaterXY.x * 0.07 + vWaterXY.y * 0.05);`);
  };
  material.customProgramCacheKey = () => "river-water";
  material.userData.noSnow = true;
  return material;
}

// Lane points on a 4 m hash grid: "is this point on / near a road?" for rails, walls, poles and piers.
function laneIndex(sceneData) {
  const cell = 4, grid = new Map();
  for (const lane of sceneData.lanes) {
    const pts = lane.pts, half = Math.max(...(Array.isArray(lane.w) ? lane.w : [lane.w])) / 2;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [ax, ay, az] = pts[i], [bx, by, bz] = pts[i + 1], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 1.5));
      for (let k = 0; k <= n; k++) {
        const x = ax + (bx - ax) * k / n, y = ay + (by - ay) * k / n, z = az + (bz - az) * k / n, key = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
        let list = grid.get(key); if (!list) grid.set(key, (list = []));
        list.push(x, y, half, z);
      }
    }
  }
  return {
    // distance from (x, y) to the nearest lane surface (edge), up to ~8 m; and that lane's height
    near(x, y, margin) {
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
        const list = grid.get(`${cx + dx},${cy + dy}`); if (!list) continue;
        for (let k = 0; k < list.length; k += 4) if (Math.hypot(list[k] - x, list[k + 1] - y) < list[k + 2] + margin) return list[k + 3];
      }
      return null;
    },
  };
}

function buildFeatures(sceneData, app) {
  const features = sceneData.features, group = new THREE.Group();
  const groundZ = sceneData.z_ground ?? 0, waterZ = features.water_z ?? groundZ - 2;
  const lanes = laneIndex(sceneData);
  const stone = stoneMaterial(), darkStone = stoneMaterial(0xc8bfb4);

  // ---- water, embankments
  if (features.water?.length) {
    const geometries = features.water.map((area) => new THREE.ShapeGeometry(shapeFrom(area)).rotateX(-Math.PI / 2).translate(0, waterZ, 0));
    for (const geometry of geometries) {
      const mesh = new THREE.Mesh(geometry, app.waterMaterial || (app.waterMaterial = waterMaterial()));
      mesh.receiveShadow = true;
      group.add(mesh);
    }
    const banks = new MeshBuilder();
    for (const area of features.water) for (const ring of [area.outer, ...(area.holes || [])]) {
      const pts = [...ring, ring[0]];
      // embankment wall: from under the water line to the ground, skipped where a road runs along / over it
      let run = [];
      const flush = () => { if (run.length >= 2) addWallStrip(banks, run, waterZ - 0.4, groundZ + 0.12, 0.5); run = []; };
      for (const p of pts) { if (lanes.near(p[0], p[1], 0.5) !== null) flush(); else run.push(p); }
      flush();
    }
    group.add(banks.mesh(darkStone, { receiveShadow: true }));
  }

  // ---- bridge decks at road level over the rivers, with parapets
  const decks = new MeshBuilder(), parapets = new MeshBuilder();
  const deckGeometries = [];
  for (const bridge of features.bridges || []) {
    for (const area of bridge.deck) {
      const geometry = new THREE.ExtrudeGeometry(shapeFrom(area), { depth: 0.85, bevelEnabled: false }).rotateX(-Math.PI / 2).translate(0, bridge.z - 0.86, 0);
      deckGeometries.push(geometry);
    }
    for (const line of bridge.parapets) addWallStrip(parapets, line, bridge.z, bridge.z + 1.05, 0.38);
  }
  const paverTop = wettable(new THREE.MeshStandardMaterial({ map: textures().pavers, color: 0xd8d4cc, roughness: 0.9 }), 0.7, 0.4);
  for (const geometry of deckGeometries) {
    metricUv(geometry, 4);   // top: pavers, sides: stone
    const mesh = new THREE.Mesh(geometry, [paverTop, darkStone]);
    mesh.receiveShadow = true; mesh.castShadow = true;
    group.add(mesh);
  }
  if (parapets.positions.length) group.add(parapets.mesh(stone, { castShadow: true }));

  // ---- elevated roads (layer bridges and their ramps): a slab under every raised lane, parapets on the curbs, piers
  const slab = new MeshBuilder(), raisedParapets = new MeshBuilder(), piers = [];
  for (const lane of sceneData.lanes) {
    const pts = lane.pts, widths = Array.isArray(lane.w) ? lane.w : [lane.w];
    let run = [];
    const flush = () => {
      if (run.length >= 2) {
        const normals = polylineNormals(run), half = Math.max(...widths) / 2 + 0.4;
        const rows = run.map(([x, y, z], i) => {
          const [nx, ny] = normals[i];
          return [slab.vertex(x + nx * half, y + ny * half, z - 0.02), slab.vertex(x + nx * half, y + ny * half, z - 0.95),
                  slab.vertex(x - nx * half, y - ny * half, z - 0.95), slab.vertex(x - nx * half, y - ny * half, z - 0.02)];
        });
        for (let i = 0; i + 1 < rows.length; i++) {
          const [a0, a1, a2, a3] = rows[i], [b0, b1, b2, b3] = rows[i + 1];
          slab.quad(a0, b0, b1, a1); slab.quad(a1, b1, b2, a2); slab.quad(a2, b2, b3, a3);
        }
        let arc = 0, nextPier = 6;
        for (let i = 1; i < run.length; i++) {
          const seg = Math.hypot(run[i][0] - run[i - 1][0], run[i][1] - run[i - 1][1]);
          while (arc + seg >= nextPier) {
            const t = (nextPier - arc) / seg, x = lerp(run[i - 1][0], run[i][0], t), y = lerp(run[i - 1][1], run[i][1], t), z = lerp(run[i - 1][2], run[i][2], t);
            if (z - groundZ > 2.2) piers.push([x, y, z - 0.95]);
            nextPier += 16;
          }
          arc += seg;
        }
      }
      run = [];
    };
    for (const p of pts) { if (p[2] - groundZ > 0.45) run.push(p); else { if (run.length) { run.push(p); } flush(); } }
    flush();
  }
  for (const edge of sceneData.edges) {
    let run = [];
    const flush = () => { if (run.length >= 2) addWallStrip(raisedParapets, run.map(([x, y]) => [x, y]), 0, 1.0, 0.3, (i) => run[i][2]); run = []; };
    for (const p of edge.pts) { if (p[2] - groundZ > 0.8) run.push(p); else flush(); }
    flush();
  }
  if (slab.positions.length) {
    const concrete = wettable(new THREE.MeshStandardMaterial({ map: textures().concrete, normalMap: textures().concreteNormal, color: 0xbab6ae, roughness: 0.9, side: THREE.DoubleSide }), 0.7, 0.45);
    group.add(slab.mesh(concrete, { castShadow: true }));
    if (raisedParapets.positions.length) group.add(raisedParapets.mesh(concrete, { castShadow: true }));
    if (piers.length) {
      const pier = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.55, 0.65, 1, 14).translate(0, 0.5, 0), concrete, piers.length);
      const m = new THREE.Matrix4();
      piers.forEach(([x, y, top], k) => { const ground = app.waterMask?.test(x, y) ? waterZ : groundZ; m.makeScale(1, top - ground, 1).setPosition(x, ground, -y); pier.setMatrixAt(k, m); });
      pier.castShadow = true; pier.receiveShadow = true;
      group.add(pier);
    }
  }

  // ---- railway
  const rails = (features.rails || []).map((r) => ({ ...r, pts: r.pts }));
  if (rails.length) {
    const ballast = new MeshBuilder(0.5), steel = new MeshBuilder(), sleeperPos = [];
    const segmentsOff = (pts) => {   // split where the track runs over a road (crossings, underpasses)
      const out = []; let run = [];
      for (const p of pts) { if (lanes.near(p[0], p[1], 1.6) !== null) { if (run.length >= 2) out.push(run); run = []; } else run.push(p); }
      if (run.length >= 2) out.push(run);
      return out;
    };
    const densify = (pts, step) => {
      const out = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i], n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
        for (let k = 1; k <= n; k++) out.push([ax + (bx - ax) * k / n, ay + (by - ay) * k / n]);
      }
      return out;
    };
    const RAIL_TOP = 0.42, GAUGE_HALF = 0.7175;
    for (const rail of rails) {
      for (const run of segmentsOff(densify(rail.pts, 2.0))) {
        const pts3 = run.map(([x, y]) => [x, y, groundZ]);
        // ballast bed: a low trapezoid (flat top 2.6 m, foot 3.8 m)
        const normals = polylineNormals(pts3);
        const rows = pts3.map(([x, y, z], i) => {
          const [nx, ny] = normals[i];
          return [ballast.vertex(x + nx * 1.9, y + ny * 1.9, z + 0.02), ballast.vertex(x + nx * 1.3, y + ny * 1.3, z + 0.24),
                  ballast.vertex(x - nx * 1.3, y - ny * 1.3, z + 0.24), ballast.vertex(x - nx * 1.9, y - ny * 1.9, z + 0.02)];
        });
        for (let i = 0; i + 1 < rows.length; i++) for (let k = 0; k < 3; k++) ballast.quad(rows[i][k], rows[i][k + 1], rows[i + 1][k + 1], rows[i + 1][k]);
        // rails: a narrow head on a web, both sides
        for (const side of [1, -1]) {
          for (const [off, z0, z1] of [[0.0, 0.32, RAIL_TOP]]) {
            const rowsR = pts3.map(([x, y, z], i) => {
              const [nx, ny] = normals[i], cx = x + nx * side * (GAUGE_HALF + off), cy = y + ny * side * (GAUGE_HALF + off);
              return [steel.vertex(cx + nx * 0.035, cy + ny * 0.035, z + z0, 0, 0), steel.vertex(cx + nx * 0.035, cy + ny * 0.035, z + z1, 0, 0.5),
                      steel.vertex(cx - nx * 0.035, cy - ny * 0.035, z + z1, 0, 1), steel.vertex(cx - nx * 0.035, cy - ny * 0.035, z + z0, 0, 0.5)];
            });
            for (let i = 0; i + 1 < rowsR.length; i++) for (let k = 0; k < 3; k++) steel.quad(rowsR[i][k], rowsR[i][k + 1], rowsR[i + 1][k + 1], rowsR[i + 1][k]);
          }
        }
        for (const [x, y] of densify(run, 0.65)) sleeperPos.push(x, y);
      }
    }
    const gravel = textures().gravel || (TEXTURES.gravel = canvasTexture(256, (ctx, s) => {
      ctx.fillStyle = "#77716a"; ctx.fillRect(0, 0, s, s);
      speckle(ctx, s, 30000, ["#5f5a54", "#8d877f", "#9b958c", "#4d4945", "#6f5d4c"], 2.4, 91);
    }));
    TEXTURES.gravelNormal = TEXTURES.gravelNormal || RENDER.normalMapFrom(THREE, gravel, 3.0);
    group.add(ballast.mesh(wettable(new THREE.MeshStandardMaterial({ map: gravel, normalMap: TEXTURES.gravelNormal, roughness: 1 }), 0.75, 0.6)));
    group.add(steel.mesh(new THREE.MeshStandardMaterial({ color: 0x8c8780, metalness: 0.75, roughness: 0.35 }), { castShadow: false }));
    // concrete sleepers, instanced and oriented along the track
    const count = sleeperPos.length / 2;
    if (count) {
      const sleeper = new THREE.InstancedMesh(new THREE.BoxGeometry(0.26, 0.16, 2.6), new THREE.MeshStandardMaterial({ map: textures().concrete, color: 0x9a968e, roughness: 0.95 }), count);
      const m = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), up = new THREE.Vector3(0, 1, 0);
      for (let k = 0; k < count; k++) {
        const x = sleeperPos[2 * k], y = sleeperPos[2 * k + 1];
        const j = k + 1 < count ? k + 1 : k - 1, dx = sleeperPos[2 * j] - x, dy = sleeperPos[2 * j + 1] - y;
        q.setFromAxisAngle(up, Math.atan2(dy, dx) * (j > k ? 1 : 1));
        sleeper.setMatrixAt(k, m.compose(new THREE.Vector3(x, groundZ + 0.29, -y), q, one));
      }
      sleeper.receiveShadow = true;
      group.add(sleeper);
    }
    const railPoints = [];
    for (const rail of rails) for (const p of densify(rail.pts, 2.0)) railPoints.push(p);
    // catenary: masts every ~55 m beside electrified tracks (clear of the other tracks), contact wire at 5.5 m
    const masts = [], wire = [];
    const clearOfTracks = (x, y) => { for (let k = 0; k < railPoints.length; k++) if (Math.hypot(railPoints[k][0] - x, railPoints[k][1] - y) < 2.3) return false; return true; };
    for (const rail of rails) {
      if (!rail.electrified) continue;
      const pts = densify(rail.pts, 3.0);
      let arc = 0, next = 20 + (hashInt(pts.length) % 30), prevWire = null;
      for (let i = 1; i < pts.length; i++) {
        arc += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
        const [x, y] = pts[i];
        if (lanes.near(x, y, 1.0) !== null) { prevWire = null; continue; }
        if (prevWire) wire.push(toV3(prevWire[0], prevWire[1], groundZ + 5.6), toV3(x, y, groundZ + 5.6));
        prevWire = [x, y];
        if (arc >= next) {
          const dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1], len = Math.hypot(dx, dy) || 1, nx = -dy / len, ny = dx / len;
          for (const side of [1, -1]) {
            const mx = x + nx * side * 3.1, my = y + ny * side * 3.1;
            if (clearOfTracks(mx, my) && lanes.near(mx, my, 1.0) === null) { masts.push([mx, my, Math.atan2(-ny * side, -nx * side)]); break; }
          }
          next = arc + 55;
        }
      }
    }
    if (masts.length) {
      const metal = new THREE.MeshStandardMaterial({ color: 0x6f7377, metalness: 0.6, roughness: 0.5 });
      const mast = new THREE.InstancedMesh(new THREE.BoxGeometry(0.28, 7.2, 0.28).translate(0, 3.6, 0), metal, masts.length);
      const arm = new THREE.InstancedMesh(new THREE.BoxGeometry(3.3, 0.09, 0.09).translate(1.65, 6.0, 0), metal, masts.length);
      const m = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), up = new THREE.Vector3(0, 1, 0);
      masts.forEach(([x, y, yaw], k) => { q.setFromAxisAngle(up, yaw); m.compose(new THREE.Vector3(x, groundZ, -y), q, one); mast.setMatrixAt(k, m); arm.setMatrixAt(k, m); });
      mast.castShadow = true;
      group.add(mast, arm);
    }
    if (wire.length) group.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(wire), new THREE.LineBasicMaterial({ color: 0x2a2a2a, transparent: true, opacity: 0.7 })));
  }

  // ---- platforms: raised 0.76 m, paved top with a white safety line, a canopy over the middle
  for (const area of features.platforms || []) {
    const geometry = new THREE.ExtrudeGeometry(shapeFrom(area), { depth: 0.76, bevelEnabled: false }).rotateX(-Math.PI / 2).translate(0, groundZ, 0);
    metricUv(geometry, 3);
    const mesh = new THREE.Mesh(geometry, [paverTop, wettable(new THREE.MeshStandardMaterial({ map: textures().concrete, color: 0xb0aca4, roughness: 0.9 }), 0.7, 0.45)]);
    mesh.receiveShadow = true; mesh.castShadow = true;
    group.add(mesh);
    const edge = new MeshBuilder();
    const ring = [...area.outer, area.outer[0]].map(([x, y]) => [x, y, groundZ]);
    edge.ribbon(ring, () => 0.08, 0.775, 0);   // white line along the outline
    group.add(edge.mesh(new THREE.MeshStandardMaterial({ color: 0xf0f0ea, roughness: 0.7 })));
  }

  // ---- city walls (sandstone, crenellated) and garden / yard walls
  const walls = new MeshBuilder(), lowWalls = new MeshBuilder(), merlons = [];
  for (const wall of features.walls || []) {
    if (wall.kind === "city_wall") {
      addWallStrip(walls, wall.pts, groundZ - 0.2, groundZ + wall.height, wall.thickness);
      const pts = wall.pts;
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i], len = Math.hypot(bx - ax, by - ay);
        for (let d = 0.6; d < len - 0.3; d += 1.6) merlons.push([ax + (bx - ax) * d / len, ay + (by - ay) * d / len, Math.atan2(by - ay, bx - ax), wall.height, wall.thickness]);
      }
    } else {
      addWallStrip(lowWalls, wall.pts, groundZ - 0.2, groundZ + Math.min(wall.height, 2.0), Math.max(wall.thickness, 0.3));
    }
  }
  // the fortress: its outline (OSM historic=castle area, the bastions) as a 9 m sandstone curtain wall, open at gates
  for (const landmark of features.landmarks || []) {
    if (landmark.kind !== "castle") continue;
    for (const area of landmark.areas) {
      let run = [];
      const flush = () => { if (run.length >= 2) addWallStrip(walls, run, groundZ - 0.3, groundZ + 9, 2.4); run = []; };
      const ring = [...area.outer, area.outer[0]];
      for (let i = 0; i < ring.length; i++) {
        const [x, y] = ring[i];
        if (lanes.near(x, y, 2.5) !== null) { flush(); continue; }
        if (i && run.length) {   // densify long sides so the gate test above sees the roads crossing them
          const [px, py] = run[run.length - 1], n = Math.ceil(Math.hypot(x - px, y - py) / 3);
          for (let k = 1; k < n; k++) { const q = [px + (x - px) * k / n, py + (y - py) * k / n]; if (lanes.near(q[0], q[1], 2.5) !== null) { flush(); break; } run.push(q); }
        }
        run.push([x, y]);
      }
      flush();
    }
  }
  if (walls.positions.length) group.add(walls.mesh(stone, { castShadow: true }));
  if (lowWalls.positions.length) group.add(lowWalls.mesh(darkStone, { castShadow: true }));
  if (merlons.length) {
    const merlon = new THREE.InstancedMesh(new THREE.BoxGeometry(0.8, 0.7, 1).translate(0, 0.35, 0), stone, merlons.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
    merlons.forEach(([x, y, yaw, h, t], k) => { q.setFromAxisAngle(up, yaw); merlon.setMatrixAt(k, m.compose(new THREE.Vector3(x, groundZ + h, -y), q, new THREE.Vector3(1, 1, t))); });
    merlon.castShadow = true;
    group.add(merlon);
  }
  return group;
}



// ------------------------------------------------------------------ shopfronts
// Old-town ground floors along the streets get shop signs and striped awnings: wall bottoms of the real buildings
// that face a lane within a few metres, inside the city walls. Signs light up at night.
const SHOP_NAMES = ["Bäckerei", "Café", "Apotheke", "Metzgerei", "Buchhandlung", "Optik", "Blumen", "Eisdiele", "Friseur", "Weinstube", "Gasthaus", "Mode"];
function shopSignTexture(name, seed) {
  const colors = ["#2f4a3a", "#5b2626", "#23324f", "#4a3b26", "#3a2f4a", "#1f3d42"];
  return canvasTexture(256, (ctx, s) => {
    ctx.fillStyle = colors[seed % colors.length]; ctx.fillRect(0, 0, s, s);
    ctx.strokeStyle = "#d9c08a"; ctx.lineWidth = 6; ctx.strokeRect(8, 8, s - 16, s - 16);
    ctx.fillStyle = "#f3e7c9"; ctx.font = `bold ${name.length > 9 ? 34 : 44}px Georgia, serif`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(name, s / 2, s / 2 + 2);
  }, false);
}

function buildShopfronts(real, sceneData) {
  const hull = cityWallHull(sceneData.features, 25);
  if (!hull || !real?.walls) return null;
  const lanes = laneIndex(sceneData), [ox, oy, oz] = real.offset;
  const seen = new Set(), shops = [];
  for (const entry of real.walls) {
    if (entry.style === 0 || entry.style === 7) continue;   // no shops in glass offices or churches
    const pos = decodeFloat32(entry.pos);
    for (let t = 0; t < pos.length; t += 9) {
      const v = [0, 1, 2].map((k) => [pos[t + 3 * k] - ox, pos[t + 3 * k + 1] - oy, pos[t + 3 * k + 2] - oz]);
      const zMin = Math.min(v[0][2], v[1][2], v[2][2]);
      for (let a = 0; a < 3; a++) {
        const b = (a + 1) % 3, p = v[a], q = v[b];
        if (Math.abs(p[2] - zMin) > 0.4 || Math.abs(q[2] - zMin) > 0.4) continue;
        const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
        if (len < 3.2) continue;
        const key = [p, q].map((r) => `${Math.round(r[0] * 2)},${Math.round(r[1] * 2)}`).sort().join("|");
        if (seen.has(key)) continue;
        seen.add(key);
        const mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2;
        if (!insideRing(hull, mx, my)) continue;
        const ux = (q[0] - p[0]) / len, uy = (q[1] - p[1]) / len;
        for (const side of [1, -1]) {   // the street side: a lane within ~7 m in front of the wall
          const nx = -uy * side, ny = ux * side;
          if (lanes.near(mx + nx * 5, my + ny * 5, 2.5) === null) continue;
          for (let d = len < 8 ? len / 2 : 2.5; d <= len - 1.4; d += 8) {
            const x = p[0] + ux * d, y = p[1] + uy * d, h = hashInt(Math.round(x * 10) * 7919 + Math.round(y * 10));
            if (h % 3 === 0) continue;   // not every bay is a shop
            shops.push({ x: x + nx * 0.12, y: y + ny * 0.12, z: zMin, yaw: Math.atan2(ny, nx), h });
          }
          break;
        }
      }
    }
  }
  if (!shops.length) return null;
  const group = new THREE.Group();
  group.name = "shops";
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), one = new THREE.Vector3(1, 1, 1);
  // signs: one instanced mesh per shop name (its own texture)
  const signGeometry = new THREE.PlaneGeometry(2.4, 0.6).rotateY(Math.PI / 2);   // faces +x: rotated to the wall normal below
  SHOP_NAMES.forEach((name, k) => {
    const mine = shops.filter((shop) => shop.h % SHOP_NAMES.length === k);
    if (!mine.length) return;
    const map = shopSignTexture(name, k);
    const material = new THREE.MeshStandardMaterial({ map, emissiveMap: map, emissive: 0xffffff, emissiveIntensity: 0, roughness: 0.6 });
    nightDriven(material, "emissiveIntensity", 0, 0.55);
    const mesh = new THREE.InstancedMesh(signGeometry, material, mine.length);
    mine.forEach((shop, i) => mesh.setMatrixAt(i, m.compose(new THREE.Vector3(shop.x, shop.z + 3.25, -shop.y), q.setFromAxisAngle(up, shop.yaw), one)));
    mesh.computeBoundingSphere();
    group.add(mesh);
  });
  // awnings: a striped canvas sloping out from the wall over the shop window (some shops have none)
  const awningShops = shops.filter((shop) => (shop.h >> 4) % 3 !== 0);
  if (awningShops.length) {
    const stripes = canvasTexture(128, (ctx, s) => { ctx.fillStyle = "#f2efe8"; ctx.fillRect(0, 0, s, s); ctx.fillStyle = "#ffffff"; for (let x = 0; x < s; x += 32) ctx.fillRect(x, 0, 16, s); }, true);
    const awning = new THREE.BoxGeometry(1.25, 0.04, 2.8).translate(0.62, 0, 0).rotateZ(-0.32);
    const mesh = new THREE.InstancedMesh(awning, new THREE.MeshStandardMaterial({ map: stripes, roughness: 0.9, side: THREE.DoubleSide }), awningShops.length);
    const color = new THREE.Color(), palette = [0x8c2b2b, 0x2d5a3d, 0x2b3f6b, 0x7a5a2a, 0x5d2d5a, 0x8a6f3a];
    awningShops.forEach((shop, i) => {
      mesh.setMatrixAt(i, m.compose(new THREE.Vector3(shop.x, shop.z + 2.75, -shop.y), q.setFromAxisAngle(up, shop.yaw), one));
      mesh.setColorAt(i, color.setHex(palette[(shop.h >> 7) % palette.length]));
    });
    mesh.castShadow = true;
    mesh.computeBoundingSphere();
    group.add(mesh);
  }
  return group;
}

// ------------------------------------------------------------------ parked cars
// Rows of parked cars on the mapped car parks (OSM amenity=parking), off every lane: scenery the policy does not
// see, so none stands where a policy car can drive. Two instanced meshes (painted body, dark glass and tyres).
function parkedCarGeometries() {
  const profile = new THREE.Shape();   // side profile, x along the car (4.4 m), y up
  profile.moveTo(-2.2, 0.3); profile.lineTo(2.2, 0.3); profile.quadraticCurveTo(2.25, 0.75, 2.05, 0.82);
  profile.lineTo(1.0, 0.9); profile.lineTo(0.35, 1.42); profile.lineTo(-1.45, 1.44); profile.lineTo(-2.05, 0.95);
  profile.quadraticCurveTo(-2.25, 0.85, -2.2, 0.3);
  const body = new THREE.ExtrudeGeometry(profile, { depth: 1.8, bevelEnabled: false, curveSegments: 3 }).translate(0, 0, -0.9);
  const glassShape = new THREE.Shape();
  glassShape.moveTo(0.92, 0.93); glassShape.lineTo(0.33, 1.38); glassShape.lineTo(-1.4, 1.4); glassShape.lineTo(-1.95, 0.97); glassShape.closePath();
  // the windows sit a hair outside the body so they show on the sides and on the windscreen slopes
  const glass = new THREE.ExtrudeGeometry(glassShape, { depth: 1.9, bevelEnabled: false }).translate(0.5, -1.15, -0.95).scale(1.02, 1.03, 1).translate(-0.5, 1.15, 0);
  const tyres = [];
  for (const x of [-1.35, 1.35]) for (const z of [-0.74, 0.74]) tyres.push(new THREE.CylinderGeometry(0.31, 0.31, 0.2, 8).rotateX(Math.PI / 2).translate(x, 0.31, z).toNonIndexed());
  return { body, dark: ADDONS.mergeGeometries([glass, ...tyres]) };
}

function buildParkedCars(sceneData, app) {
  const lots = (sceneData.features?.landuse || []).filter((l) => l.kind === "parking");
  if (!lots.length) return null;
  const lanes = laneIndex(sceneData), groundZ = sceneData.z_ground ?? 0;
  const inside = (ring, x, y) => { let c = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [xi, yi] = ring[i], [xj, yj] = ring[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
  const spots = [];
  for (const lot of lots) for (const area of lot.areas) {
    const ring = area.outer;
    if (ring.length < 3) continue;
    // main axis: the longest edge of the outline
    let best = 0, axis = 0;
    for (let i = 0; i < ring.length; i++) { const [ax, ay] = ring[i], [bx, by] = ring[(i + 1) % ring.length], d = Math.hypot(bx - ax, by - ay); if (d > best) { best = d; axis = Math.atan2(by - ay, bx - ax); } }
    const ux = Math.cos(axis), uy = Math.sin(axis), vx = -uy, vy = ux;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, y] of ring) { const u = x * ux + y * uy, v = x * vx + y * vy; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    // bays 2.6 m wide along the axis, rows of 5 m with a 6 m aisle after every second row (nose to nose)
    let row = 0;
    for (let v = v0 + 2.8; v < v1 - 2.4; v += row % 2 === 0 ? 5.0 : 11.0, row++) {
      for (let u = u0 + 1.6; u < u1 - 1.3; u += 2.6) {
        const x = u * ux + v * vx, y = u * uy + v * vy;
        const corners = [[-2.3, -1.0], [2.3, -1.0], [2.3, 1.0], [-2.3, 1.0]].map(([a, b]) => [x + vx * a + ux * b, y + vy * a + uy * b]);
        if (!corners.every(([cx, cy]) => inside(ring, cx, cy)) || (area.holes || []).some((h) => inside(h, x, y))) continue;
        if (lanes.near(x, y, 2.8) !== null || app.waterMask?.test(x, y)) continue;
        const h = hashInt(Math.round(x * 7) * 131 + Math.round(y * 7));
        if (h % 100 < 22) continue;   // free bays
        spots.push([x, y, axis + Math.PI / 2 + (row % 2 ? Math.PI : 0) + ((h >> 8) % 7 - 3) * 0.012, h]);
        if (spots.length >= 900) break;
      }
    }
  }
  if (!spots.length) return null;
  const { body, dark } = parkedCarGeometries();
  const paint = new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.35, metalness: 0.45, clearcoat: 0.8, clearcoatRoughness: 0.1 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x15191d, roughness: 0.15, metalness: 0.6 });
  const footprints = spots.map(([x, y, yaw]) => {
    const ux = Math.cos(yaw), uy = Math.sin(yaw);   // rotation about three's +y by yaw = sim-frame heading yaw
    return [[-2.2, -0.9], [2.2, -0.9], [2.2, 0.9], [-2.2, 0.9]].map(([a, b]) => [x + ux * a - uy * b, y + uy * a + ux * b]);
  });
  // one instanced pair per 250 m tile, so the car parks out of view are culled
  const tiles = new Map();
  for (const spot of spots) { const key = `${Math.floor(spot[0] / 250)},${Math.floor(spot[1] / 250)}`; if (!tiles.has(key)) tiles.set(key, []); tiles.get(key).push(spot); }
  const group = new THREE.Group();
  group.name = "parked";
  group.userData.footprints = footprints;
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), color = new THREE.Color();
  for (const list of tiles.values()) {
    const bodies = new THREE.InstancedMesh(body, paint, list.length), darks = new THREE.InstancedMesh(dark, glass, list.length);
    list.forEach(([x, y, yaw, h], k) => {
      const scale = 0.92 + ((h >> 12) % 20) / 100;
      m.compose(new THREE.Vector3(x, groundZ, -y), q.setFromAxisAngle(up, yaw), new THREE.Vector3(scale, 1, 1));
      bodies.setMatrixAt(k, m); darks.setMatrixAt(k, m);
      bodies.setColorAt(k, color.setHex(CAR_PAINTS[(h >> 4) % CAR_PAINTS.length]));
    });
    bodies.castShadow = true; bodies.receiveShadow = true;
    bodies.computeBoundingSphere(); darks.computeBoundingSphere();
    group.add(bodies, darks);
  }
  return group;
}

// ------------------------------------------------------------------ the train
// A three-car regional electric multiple unit on the longest track through the station: it runs in, stops at the
// platform for ~40 s, runs out, waits off-map and comes back the other way. Pure scenery on a fixed timetable.
function trainPath(features) {
  const rails = (features.rails || []).filter((r) => !r.service);
  const station = (features.pois || []).find((p) => p.kind === "station");
  if (!rails.length || !station) return null;
  // join rail pieces end to end (OSM splits tracks at switches and bridges) into chains
  const key = ([x, y]) => `${Math.round(x)},${Math.round(y)}`;
  const pieces = rails.map((r) => r.pts.slice());
  const chains = [];
  while (pieces.length) {
    let chain = pieces.shift(), grown = true;
    while (grown) {
      grown = false;
      for (let k = 0; k < pieces.length; k++) {
        const p = pieces[k];
        if (key(p[0]) === key(chain[chain.length - 1])) chain = chain.concat(p.slice(1));
        else if (key(p[p.length - 1]) === key(chain[chain.length - 1])) chain = chain.concat(p.slice(0, -1).reverse());
        else if (key(p[p.length - 1]) === key(chain[0])) chain = p.slice(0, -1).concat(chain);
        else if (key(p[0]) === key(chain[0])) chain = p.slice(1).reverse().concat(chain);
        else continue;
        pieces.splice(k, 1); grown = true; break;
      }
    }
    chains.push(chain);
  }
  const length = (c) => c.reduce((s, p, i) => s + (i ? Math.hypot(p[0] - c[i - 1][0], p[1] - c[i - 1][1]) : 0), 0);
  // stop beside the platform nearest the station building (its middle), else at the building
  const area = (r) => Math.abs(r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
  const platforms = (features.platforms || []).map((p) => p.outer).filter((r) => area(r) > 80)
    .map((r) => ({ x: r.reduce((s, p) => s + p[0], 0) / r.length, y: r.reduce((s, p) => s + p[1], 0) / r.length }))
    .sort((a, b) => Math.hypot(a.x - station.x, a.y - station.y) - Math.hypot(b.x - station.x, b.y - station.y));
  const target = platforms.length && Math.hypot(platforms[0].x - station.x, platforms[0].y - station.y) < 150 ? platforms[0] : station;
  const distTo = (c, p) => {   // point to polyline (segments, the OSM vertices are far apart on straight track)
    let best = Infinity;
    for (let i = 1; i < c.length; i++) {
      const [ax, ay] = c[i - 1], [bx, by] = c[i], dx = bx - ax, dy = by - ay;
      const t = clamp(((p.x - ax) * dx + (p.y - ay) * dy) / Math.max(dx * dx + dy * dy, 1e-9), 0, 1);
      best = Math.min(best, Math.hypot(ax + t * dx - p.x, ay + t * dy - p.y));
    }
    return best;
  };
  const nearStation = (c) => distTo(c, target);
  const candidates = chains.filter((c) => nearStation(c) < 60 && length(c) > 300);
  if (!candidates.length) return null;
  const pts = candidates.sort((a, b) => nearStation(a) - nearStation(b))[0];   // the main track along that platform
  const arcs = [0];
  for (let i = 1; i < pts.length; i++) arcs.push(arcs[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  let stop = 0, best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i], dx = bx - ax, dy = by - ay;
    const t = clamp(((target.x - ax) * dx + (target.y - ay) * dy) / Math.max(dx * dx + dy * dy, 1e-9), 0, 1);
    const d = Math.hypot(ax + t * dx - target.x, ay + t * dy - target.y);
    if (d < best) { best = d; stop = arcs[i - 1] + t * (arcs[i] - arcs[i - 1]); }
  }
  const at = (s) => {
    s = clamp(s, 0, arcs[arcs.length - 1]);
    let i = 1; while (i < arcs.length - 1 && arcs[i] < s) i++;
    const t = (s - arcs[i - 1]) / Math.max(arcs[i] - arcs[i - 1], 1e-6);
    return [lerp(pts[i - 1][0], pts[i][0], t), lerp(pts[i - 1][1], pts[i][1], t)];
  };
  return { at, length: arcs[arcs.length - 1], stop };
}

function trainCarGeometry(cab) {
  // side profile extruded across the car width: a tall box with a sloped, rounded nose on cab cars
  const L = 26, H = 3.9, shape = new THREE.Shape();
  shape.moveTo(-L / 2, 0.85); shape.lineTo(L / 2 - (cab ? 2.2 : 0), 0.85);
  if (cab) { shape.quadraticCurveTo(L / 2, 0.9, L / 2, 2.0); shape.quadraticCurveTo(L / 2 - 0.2, 3.4, L / 2 - 1.7, H); }
  else shape.lineTo(L / 2, H);
  shape.lineTo(-L / 2, H); shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: 2.85, bevelEnabled: true, bevelThickness: 0.12, bevelSize: 0.12, bevelSegments: 3, curveSegments: 8 }).translate(0, 0, -1.425);
  return geometry;
}

function trainLivery() {
  return canvasTexture(512, (ctx, s) => {
    ctx.fillStyle = "#e9e9e6"; ctx.fillRect(0, 0, s, s);
    // uv of ExtrudeGeometry sides = shape coords: x along the car (-13..13 m), y height (0..4 m) -> tiled per metre
    ctx.fillStyle = "#c8102e"; ctx.fillRect(0, s * 0.62, s, s * 0.38);                 // red lower body
    ctx.fillStyle = "#1c2329"; ctx.fillRect(0, s * 0.18, s, s * 0.3);                  // window band
    ctx.fillStyle = "rgba(255,255,255,0.12)"; ctx.fillRect(0, s * 0.19, s, s * 0.04);
    ctx.fillStyle = "#9da3a8"; for (let x = 0; x < s; x += s / 4) ctx.fillRect(x, s * 0.18, 4, s * 0.3);   // window posts
  }, true);
}

class Train {
  constructor(path, groundZ, parent) {
    this.path = path; this.z = groundZ; this.cars = [];
    const tex = trainLivery();
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    const lit = canvasTexture(512, (ctx, s) => {   // warm cabin light through the window band at night
      ctx.fillStyle = "#000"; ctx.fillRect(0, 0, s, s);
      ctx.fillStyle = "#ffe2b0"; ctx.fillRect(0, s * 0.2, s, s * 0.26);
      ctx.fillStyle = "#000"; for (let x = 0; x < s; x += s / 4) ctx.fillRect(x, s * 0.18, 6, s * 0.3);
    }, true);
    lit.wrapS = lit.wrapT = THREE.RepeatWrapping;
    const body = new THREE.MeshStandardMaterial({ map: tex, emissiveMap: lit, emissive: 0xffffff, emissiveIntensity: 0, roughness: 0.35, metalness: 0.2, envMapIntensity: 1.2 });
    nightDriven(body, "emissiveIntensity", 0, 1.1);
    body.onBeforeCompile = (shader) => {   // the livery runs along the car: uv.x = metres / 4, uv.y = height / 4
      shader.vertexShader = shader.vertexShader.replace("#include <uv_vertex>", "#include <uv_vertex>\n#ifdef USE_MAP\nvMapUv = vec2(position.x / 4.0, position.y / 4.1);\n#endif\n#ifdef USE_EMISSIVEMAP\nvEmissiveMapUv = vec2(position.x / 4.0, position.y / 4.1);\n#endif");
    };
    body.customProgramCacheKey = () => "train-body";
    const dark = new THREE.MeshStandardMaterial({ color: 0x1d1f22, roughness: 0.8 });
    for (let k = 0; k < 3; k++) {
      const car = new THREE.Group();
      const cab = k === 0 || k === 2;
      const shell = new THREE.Mesh(trainCarGeometry(cab), body);
      if (k === 2) shell.rotation.y = Math.PI;
      shell.castShadow = true; shell.receiveShadow = true;
      car.add(shell);
      for (const bx of [-9, 9]) { const bogie = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.75, 2.4), dark); bogie.position.set(bx, 0.55, 0); car.add(bogie); }
      const roof = new THREE.Mesh(new THREE.BoxGeometry(6, 0.35, 1.6), dark); roof.position.set(k === 1 ? 0 : 0, 4.1, 0); car.add(roof);
      if (k === 1) {   // pantograph
        const arm = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.06, 0.06), dark); arm.position.set(0, 4.9, 0); arm.rotation.z = 0.5; car.add(arm);
        const head = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.08, 1.8), dark); head.position.set(0.9, 5.45, 0); car.add(head);
      }
      car.visible = false;
      parent.add(car);
      this.cars.push(car);
    }
    this.cycle = 0;
  }
  // timetable: in (cruise, then brake to the platform), dwell, out (accelerate, cruise), off-map pause; then the
  // same the other way. Travel coordinate u runs from the start of this run's direction.
  phases(forward) {
    const { length, stop } = this.path, vmax = 16, a = 0.55, dwell = 40, pause = 70;
    const stopU = (forward ? stop : length - stop) + 40, brake = vmax * vmax / (2 * a), tBrake = vmax / a;
    const inDist = stopU + 60, outDist = length - stopU + 60;
    const tIn = Math.max(0, inDist - brake) / vmax + tBrake, tOut = tBrake + Math.max(0, outDist - brake) / vmax;
    return { stopU, inDist, tIn, tOut, dwell, pause, vmax, a, brake, tBrake, total: tIn + dwell + tOut + pause };
  }
  update(simTime) {
    const f = this.phases(true), b = this.phases(false), cycle = f.total + b.total;
    let t = ((simTime + 25) % cycle + cycle) % cycle;
    const forward = t < f.total, p = forward ? f : b;
    if (!forward) t -= f.total;
    let u;
    const tCruise = p.tIn - p.tBrake;
    if (t < p.tIn) u = p.stopU - (t < tCruise ? p.brake + p.vmax * (tCruise - t) : 0.5 * p.a * (p.tIn - t) ** 2);
    else if (t < p.tIn + p.dwell) u = p.stopU;
    else if (t < p.tIn + p.dwell + p.tOut) { const w = t - p.tIn - p.dwell; u = p.stopU + (w < p.tBrake ? 0.5 * p.a * w * w : p.brake + p.vmax * (w - p.tBrake)); }
    else u = Infinity;
    const { length } = this.path, dir = forward ? 1 : -1;
    this.moving = Number.isFinite(u) && Math.abs(u - p.stopU) > 0.01;
    for (let k = 0; k < 3; k++) {
      const car = this.cars[k], centreU = u - 13 - k * 26.6, centre = forward ? centreU : length - centreU;
      if (!Number.isFinite(u) || centre < 13 || centre > length - 13) { car.visible = false; continue; }
      const [fx, fy] = this.path.at(centre + dir * 9), [rx, ry] = this.path.at(centre - dir * 9);
      car.visible = true;
      car.position.set((fx + rx) / 2, this.z + 0.42, -(fy + ry) / 2);
      car.rotation.set(0, Math.atan2(fy - ry, fx - rx), 0);
    }
  }
}

// Benches, litter bins and bike stands along the building side of the sidewalks (every ~35 m, alternating).
// Scenery only: placed on the sidewalk, never on a lane.
// Distant landscape: a ring of rolling, wooded hills from the edge of the ground plane out to ~5.5 km, so the
// town sits in a valley (as Kronach does, below the Frankenwald) instead of on an endless flat lawn. Fields
// and meadows low down, forest on the slopes and crests; the scene fog blends it into the sky.
function buildLandscape(cx, cy, inner, z0) {
  const rings = 36, sectors = 160, outer = 5600;
  const positions = [], colors = [], indices = [];
  const noise = (a, b) => Math.sin(a * 1.7 + b * 0.9) * 0.5 + Math.sin(a * 3.1 - b * 1.3 + 1.7) * 0.3 + Math.sin(a * 7.3 + b * 2.9 + 4.1) * 0.2;
  const field = new THREE.Color(0x7d8f4e), meadow = new THREE.Color(0x6d8448), forest = new THREE.Color(0x2f4428), dark = new THREE.Color(0x24361f), c = new THREE.Color();
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    const r = inner * 0.98 + (outer - inner * 0.98) * Math.pow(t, 1.6);
    for (let j = 0; j < sectors; j++) {
      const theta = (j / sectors) * Math.PI * 2;
      const rise = smoothstep(inner, inner + 900, r);
      const ridge = 0.5 + 0.5 * noise(theta * 3.0, r / 900);
      const height = rise * (40 + 170 * ridge * smoothstep(inner + 200, inner + 2500, r)) + rise * 25 * noise(theta * 11, r / 300);
      const x = cx + Math.cos(theta) * r, y = cy + Math.sin(theta) * r;
      positions.push(x, z0 - 0.6 + height, -y);
      const wooded = smoothstep(35, 70, height + 30 * noise(theta * 17, r / 200));
      c.copy(noise(theta * 23, r / 150) > 0 ? field : meadow).lerp(noise(theta * 5, r / 500) > 0.3 ? dark : forest, wooded);
      colors.push(c.r, c.g, c.b);
    }
  }
  for (let i = 0; i < rings; i++) for (let j = 0; j < sectors; j++) {
    const a = i * sectors + j, b = i * sectors + (j + 1) % sectors, d = (i + 1) * sectors + j, e = (i + 1) * sectors + (j + 1) % sectors;
    indices.push(a, b, e, a, e, d);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const material = wettable(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, side: THREE.DoubleSide }), 0.85, 0.8);
  // aerial perspective over kilometres, not the street-scale fog (which would wash the hills out completely)
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace("#include <fog_fragment>", `
#ifdef USE_FOG
  float haze = 0.82 * (1.0 - exp(-vFogDepth / 4200.0));
  gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, haze);
#endif`);
  };
  material.customProgramCacheKey = () => "landscape";
  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = false;
  return mesh;
}

function buildStreetFurniture(city) {
  const group = new THREE.Group();
  const spots = { bench: [], bin: [], stand: [] };
  const kinds = ["bin", "bench", "bin", "stand"];
  let n = 0;
  for (const walk of city.sidewalks || []) {
    const inner = walk.in, outer = walk.out;
    let travelled = 17;
    for (let i = 1; i < inner.length; i++) {
      const [x0, y0] = inner[i - 1], [x1, y1] = inner[i];
      const seg = Math.hypot(x1 - x0, y1 - y0);
      travelled += seg;
      if (travelled < 35 || seg < 0.5) continue;
      travelled = 0;
      const ox = outer[i][0] - inner[i][0], oy = outer[i][1] - inner[i][1], width = Math.hypot(ox, oy);
      if (width < 2.2) continue;   // narrow sidewalk: leave room to walk
      const kind = kinds[n++ % kinds.length];
      const inset = kind === "bin" ? 0.45 : 0.75;
      const t = (width - inset) / width;
      let yaw = Math.atan2(y1 - y0, x1 - x0);
      if (Math.sin(yaw) * ox - Math.cos(yaw) * oy < 0) yaw += Math.PI;   // local +z (bench back) towards the buildings
      spots[kind].push([inner[i][0] + ox * t, inner[i][1] + oy * t, inner[i][2] + CURB_HEIGHT, yaw]);
    }
  }
  const metal = new THREE.MeshStandardMaterial({ color: 0x2f3a33, roughness: 0.5, metalness: 0.6 });
  const wood = new THREE.MeshStandardMaterial({ color: 0x7a5534, roughness: 0.8 });
  const steel = new THREE.MeshStandardMaterial({ color: 0x9da2a6, roughness: 0.35, metalness: 0.85 });
  const benchSeat = ADDONS.mergeGeometries([
    new THREE.BoxGeometry(1.8, 0.05, 0.42).translate(0, 0.45, 0),
    new THREE.BoxGeometry(1.8, 0.32, 0.05).translate(0, 0.72, 0.2).rotateX(0),
  ]);
  const benchLegs = ADDONS.mergeGeometries([-0.75, 0.75].map((x) => new THREE.BoxGeometry(0.06, 0.45, 0.4).translate(x, 0.225, 0)));
  const binBody = new THREE.CylinderGeometry(0.26, 0.24, 0.8, 16).translate(0, 0.4, 0);
  const binLid = new THREE.CylinderGeometry(0.28, 0.28, 0.06, 16).translate(0, 0.83, 0);
  const stand = ADDONS.mergeGeometries([-0.6, 0, 0.6].map((x) => new THREE.TorusGeometry(0.38, 0.025, 6, 16, Math.PI).translate(x, 0.02, 0).rotateY(Math.PI / 2).translate(0, 0, 0)));
  const place = (geometry, material, list, yawOffset = 0) => {
    if (!list.length) return;
    const mesh = new THREE.InstancedMesh(geometry, material, list.length);
    const matrix = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), up = new THREE.Vector3(0, 1, 0);
    list.forEach(([x, y, z, yaw], k) => mesh.setMatrixAt(k, matrix.compose(toV3(x, y, z), q.setFromAxisAngle(up, yaw + yawOffset), one)));
    mesh.castShadow = true; mesh.receiveShadow = true;
    group.add(mesh);
  };
  place(benchSeat, wood, spots.bench); place(benchLegs, metal, spots.bench);
  place(binBody, metal, spots.bin); place(binLid, metal, spots.bin);
  place(stand, steel, spots.stand);
  return group;
}

// ~90 leaf-cluster quads spread through a unit sphere (biased to its outer shell), shared by every lobe.
let LEAF_CARDS = null;
function leafCardsGeometry() {
  if (LEAF_CARDS) return LEAF_CARDS;
  const rand = mulberry(77);
  const parts = [];
  const quat = new THREE.Quaternion(), euler = new THREE.Euler(), matrix = new THREE.Matrix4();
  for (let i = 0; i < 90; i++) {
    const dir = new THREE.Vector3(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).normalize();
    const radius = 0.55 + 0.45 * Math.sqrt(rand());
    const center = dir.clone().multiplyScalar(radius);
    const size = 0.55 + rand() * 0.35;
    const quad = new THREE.PlaneGeometry(size, size);
    quat.setFromEuler(euler.set(rand() * Math.PI, rand() * Math.PI, rand() * Math.PI));
    quad.applyMatrix4(matrix.compose(center, quat, new THREE.Vector3(1, 1, 1)));
    // spherical normals: light the card like the crown surface it belongs to, not like a flat sheet
    const normals = quad.attributes.normal, positions = quad.attributes.position, v = new THREE.Vector3();
    for (let k = 0; k < normals.count; k++) {
      v.fromBufferAttribute(positions, k).normalize();
      normals.setXYZ(k, v.x, v.y, v.z);
    }
    parts.push(quad);
  }
  LEAF_CARDS = ADDONS.mergeGeometries(parts);
  return LEAF_CARDS;
}

// "weights/opengigaflow_v_1_0_0_seed_1000/final_model.pt" -> "PufferDrive v1.0.0 · seed 1000" (the checkpoints keep
// their release names on disk; the page calls the driver by its project name)
function policyLabel(checkpoint) {
  const dir = String(checkpoint || "").split("/").slice(-2, -1)[0] || "";
  const m = dir.match(/v_(\d+)_(\d+)_(\d+)_seed_(\d+)/);
  return m ? `PufferDrive v${m[1]}.${m[2]}.${m[3]} · seed ${m[4]}` : dir || "—";
}

// A real crown is dark inside and underneath (leaves shade each other) and bright only on the sunlit top and
// rim: darken foliage whose outward normal points down, before lighting, so shadow and sky light both see it.
function foliageShading(material, key) {
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace("#include <lights_physical_fragment>", `
{
  vec3 worldN = inverseTransformDirection(normal, viewMatrix);
  diffuseColor.rgb *= mix(0.42, 1.08, smoothstep(-0.7, 0.75, worldN.y));
}
#include <lights_physical_fragment>`);
  };
  material.customProgramCacheKey = () => `foliage-${key}`;
  return material;
}

function buildVegetationAndLamps(city) {
  const group = new THREE.Group();
  const allTrees = city.trees;
  if (allTrees.length) {
    const trunkGeometry = new THREE.CylinderGeometry(0.12, 0.2, 3.2, 7);
    const trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x5a4632, roughness: 0.95 });
    // inner core: a cheap lumpy blob that keeps the crown from looking hollow behind the leaf cards
    const crownGeometry = new THREE.IcosahedronGeometry(1, 1);   // the leaf cards carry the detail
    const position = crownGeometry.attributes.position;
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
      const bump = 0.86 + 0.14 * Math.sin(5.1 * x + 2.3) * Math.sin(4.3 * y + 1.1) * Math.sin(4.7 * z + 0.7) + 0.08 * Math.sin(11 * x * y + 3 * z);
      position.setXYZ(i, x * bump, y * bump * 0.92, z * bump);
    }
    crownGeometry.computeVertexNormals();
    const leaves = textures().leaves;
    const crownMaterial = new THREE.MeshStandardMaterial({ color: 0xffffff, map: leaves.map, normalMap: leaves.normal, normalScale: new THREE.Vector2(1.6, 1.6), roughness: 0.82 });
    const LOBES = 4;
    // Leaf cards: a cloud of alpha-tested leaf-cluster quads on each lobe, with normals pointing out of the
    // crown so it shades like foliage, and holes you can see sky and branches through.
    const cardMaterial = foliageShading(new THREE.MeshStandardMaterial({ color: 0xffffff, map: leaves.cards, alphaTest: 0.42, side: THREE.DoubleSide, roughness: 0.78 }), "cards");
    foliageShading(crownMaterial, "crown");
    const cardGeometry = leafCardsGeometry();
    // One set of instanced meshes per 150 m tile: an InstancedMesh is culled as a whole, so a single city-wide
    // mesh would draw every tree in town every frame.
    const TILE = 150;
    const tiles = new Map();
    allTrees.forEach((tree, index) => {
      const key = `${Math.floor(tree[0] / TILE)},${Math.floor(tree[1] / TILE)}`;
      if (!tiles.has(key)) tiles.set(key, []);
      tiles.get(key).push([tree, index]);
    });
    const matrix = new THREE.Matrix4(), q = new THREE.Quaternion(), scale = new THREE.Vector3(), color = new THREE.Color();
    // far level of detail: one lumpy low-poly blob per tree, no trunk, no leaf cards, no shadow
    const farGeometry = new THREE.IcosahedronGeometry(1, 1);
    group.userData.treeTiles = [];
    for (const trees of tiles.values()) {
      const far = new THREE.InstancedMesh(farGeometry, crownMaterial, trees.length);
      let cx = 0, cy = 0;
      trees.forEach(([[x, y, z, size], i], j) => {
        cx += x / trees.length; cy += y / trees.length;
        const h = 3.2 * size;
        far.setMatrixAt(j, matrix.compose(toV3(x, y, z + h + 1.6 * size), q.identity(), scale.set(2.5 * size, 2.3 * size, 2.5 * size)));
        far.setColorAt(j, color.setHSL(0.21 + (hashInt(i * 5 + 1) % 100) / 1100, 0.42, 0.22 + (hashInt(i * 3 + 2) % 100) / 1000));
      });
      far.computeBoundingSphere(); far.receiveShadow = true; far.visible = false;
      group.add(far);
      const trunk = new THREE.InstancedMesh(trunkGeometry, trunkMaterial, trees.length);
      const crowns = new THREE.InstancedMesh(crownGeometry, crownMaterial, trees.length * LOBES);
      const cards = new THREE.InstancedMesh(cardGeometry, cardMaterial, trees.length * LOBES);
      trees.forEach(([[x, y, z, size], i], j) => {
        const h = 3.2 * size;
        matrix.compose(toV3(x, y, z + h / 2), q.identity(), scale.set(size, size, size)); trunk.setMatrixAt(j, matrix);
        const hue = 0.21 + (hashInt(i * 5 + 1) % 100) / 1100, light = 0.27 + (hashInt(i * 3 + 2) % 100) / 800;
        for (let k = 0; k < LOBES; k++) {
          // one big central lobe plus three smaller ones around and above it: an irregular, clumpy crown
          const angle = (hashInt(i * 11 + k) % 360) * Math.PI / 180;
          const r = size * (k === 0 ? 2.1 : 1.25 + (hashInt(i * 13 + k) % 50) / 100);
          const spread = k === 0 ? 0 : 1.35 * size;
          const center = toV3(x + Math.cos(angle) * spread, y + Math.sin(angle) * spread, z + h + 1.2 * size + (k === 0 ? 0.6 * size : (hashInt(i + k * 17) % 100) / 100 * 1.6 * size));
          q.setFromEuler(new THREE.Euler(0, angle, 0));
          cards.setMatrixAt(LOBES * j + k, matrix.compose(center, q, scale.set(r, r * 0.88, r)));
          cards.setColorAt(LOBES * j + k, color.setHSL(hue + k * 0.004, 0.34, 0.3 + light * 0.32 + (k ? 0.03 : 0)));
          crowns.setMatrixAt(LOBES * j + k, matrix.compose(center, q, scale.set(r * 0.72, r * 0.64, r * 0.72)));
          crowns.setColorAt(LOBES * j + k, color.setHSL(hue + k * 0.004, 0.42, light * 0.8));
        }
      });
      for (const mesh of [trunk, crowns, cards]) { mesh.computeBoundingSphere(); mesh.castShadow = mesh !== cards; mesh.receiveShadow = mesh !== trunk; }
      group.add(trunk, crowns, cards);
      group.userData.treeTiles.push({ x: cx, y: cy, near: [trunk, crowns, cards], far, cards, isNear: true });
    }
  }
  const lamps = city.lamps;
  if (lamps.length) {
    const metal = new THREE.MeshStandardMaterial({ color: 0x3c4046, roughness: 0.5, metalness: 0.6 });
    const pole = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.07, 0.11, 7.5, 8), metal, lamps.length);
    const arm = new THREE.InstancedMesh(new THREE.BoxGeometry(1.8, 0.08, 0.08), metal, lamps.length);
    const headMaterial = nightDriven(new THREE.MeshStandardMaterial({ color: 0xdedbd0, emissive: 0xffe2b0, emissiveIntensity: 0.25, roughness: 0.4 }), "emissiveIntensity", 0.25, 9);
    const head = new THREE.InstancedMesh(new THREE.BoxGeometry(0.6, 0.12, 0.3), headMaterial, lamps.length);
    // Night: a pool of light on the street under every lamp (additive decal, no real light per lamp). The decal
    // adds light regardless of the surface, so it stays faint: lit asphalt reflects only ~10% of it.
    const poolMaterial = new THREE.MeshBasicMaterial({ map: RENDER.radialTexture(THREE), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.075, fog: true });
    const pool = new THREE.InstancedMesh(new THREE.PlaneGeometry(16, 16).rotateX(-Math.PI / 2), poolMaterial, lamps.length);
    pool.renderOrder = 2;
    const matrix = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1);
    lamps.forEach(([x, y, z, yaw], i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
      matrix.compose(toV3(x, y, z + CURB_HEIGHT + 3.75), q, one); pole.setMatrixAt(i, matrix);
      const fx = Math.cos(yaw), fy = Math.sin(yaw);
      matrix.compose(toV3(x + fx * 0.85, y + fy * 0.85, z + CURB_HEIGHT + 7.4), q, one); arm.setMatrixAt(i, matrix);
      matrix.compose(toV3(x + fx * 1.75, y + fy * 1.75, z + CURB_HEIGHT + 7.33), q, one); head.setMatrixAt(i, matrix);
      matrix.compose(toV3(x + fx * 2.6, y + fy * 2.6, z + 0.09), q, one); pool.setMatrixAt(i, matrix);
    });
    pole.castShadow = true;
    group.add(pole, arm, head, nightOnly(pool));
  }
  return group;
}

function buildTraffic(sceneData) {
  const group = new THREE.Group();
  const lamps = [];
  const metal = new THREE.MeshStandardMaterial({ color: 0x4a4d52, roughness: 0.45, metalness: 0.7 });
  const housing = new THREE.MeshStandardMaterial({ color: 0x23262a, roughness: 0.6, metalness: 0.2 });
  const stopLines = new MeshBuilder();
  const poles = [];
  for (const element of sceneData.traffic) {
    const [x1, y1, z1, x2, y2, z2] = element.line;
    if (element.type === 1 || element.type === 2) stopLines.ribbon([[x1, y1, z1], [x2, y2, z2]], () => 0.2, LINE_LIFT);
    const h = element.h, right = [Math.sin(h), -Math.cos(h)], mid = [(x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2];
    const end = ((x1 - mid[0]) * right[0] + (y1 - mid[1]) * right[1]) > 0 ? [x1, y1, z1] : [x2, y2, z2];
    const px = end[0] + right[0] * 1.2, py = end[1] + right[1] * 1.2, pz = end[2];
    if (element.type === 1) {
      let pole = poles.find((candidate) => Math.hypot(candidate.x - px, candidate.y - py) < 3.0);
      if (!pole) { pole = { x: px, y: py, z: pz, h, heads: [] }; poles.push(pole); }
      pole.heads.push({ id: element.id, x: mid[0], y: mid[1], z: mid[2], h });
    } else if (element.type === 2 || element.type === 3) {
      const sign = new THREE.Group();
      sign.position.copy(toV3(px, py, pz)); sign.rotation.y = h + Math.PI;
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 2.3, 8), metal);
      post.position.y = 1.15; post.castShadow = true;
      const face = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 0.03, element.type === 2 ? 8 : 3), new THREE.MeshStandardMaterial({ color: element.type === 2 ? 0xb3121b : 0xf4f4f4, roughness: 0.45 }));
      face.rotation.z = Math.PI / 2; face.rotation.x = Math.PI / 8; face.position.set(0.05, 2.35, 0); face.castShadow = true;
      const rim = new THREE.Mesh(new THREE.CylinderGeometry(0.43, 0.43, 0.02, element.type === 2 ? 8 : 3), new THREE.MeshStandardMaterial({ color: 0xf2f2f2 }));
      rim.rotation.copy(face.rotation); rim.position.set(0.035, 2.35, 0);
      sign.add(post, face, rim);
      group.add(sign);
    }
  }
  for (const pole of poles) {
    const far = pole.heads.reduce((best, head) => Math.max(best, Math.hypot(head.x - pole.x, head.y - pole.y)), 0);
    const armLength = clamp(far, 2.5, 11);
    const mount = new THREE.Group();
    mount.position.copy(toV3(pole.x, pole.y, pole.z));
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.17, 6.2, 12), metal);
    post.position.y = 3.1; post.castShadow = true; mount.add(post);
    const towardRoad = Math.atan2(pole.heads[0].y - pole.y, pole.heads[0].x - pole.x);
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.09, armLength, 8), metal);
    arm.rotation.z = Math.PI / 2; arm.position.set(armLength / 2, 5.9, 0);
    const armPivot = new THREE.Group(); armPivot.rotation.y = towardRoad; armPivot.add(arm); arm.castShadow = true;
    mount.add(armPivot);
    group.add(mount);
    pole.heads.forEach((head, k) => {
      const along = Math.min(armLength - 0.4, Math.hypot(head.x - pole.x, head.y - pole.y));
      const hx = pole.x + Math.cos(towardRoad) * along, hy = pole.y + Math.sin(towardRoad) * along;
      const signal = new THREE.Group();
      signal.position.copy(toV3(hx, hy, pole.z + 5.25 - (k % 2) * 0.02));
      signal.rotation.y = head.h + Math.PI;
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.32, 1.05, 0.34), housing);
      const plate = new THREE.Mesh(new THREE.BoxGeometry(0.03, 1.35, 0.56), housing);
      plate.position.x = -0.18; box.castShadow = true;
      signal.add(box, plate);
      const lampSet = {};
      for (const [state, offset] of [[1, 0.33], [2, 0], [3, -0.33]]) {
        const mat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, emissive: 0x000000, emissiveIntensity: 3.0, roughness: 0.3 });
        const lamp = new THREE.Mesh(new THREE.CircleGeometry(0.11, 16), mat);
        lamp.position.set(0.171, offset, 0); lamp.rotation.y = Math.PI / 2;
        const visor = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.13, 0.14, 12, 1, true, 0, Math.PI), housing);
        visor.rotation.z = Math.PI / 2; visor.rotation.x = Math.PI / 2; visor.position.set(0.24, offset + 0.02, 0);
        signal.add(lamp, visor);
        lampSet[state] = mat;
      }
      lamps.push({ id: head.id, lampSet });
      group.add(signal);
    });
  }
  group.add(stopLines.mesh(paintMaterial(COLORS.white)));
  return { group, lamps };
}

// ------------------------------------------------------------------ actors
// Tyre with a rounded shoulder (torus + tread), dark rim well and a five-spoke alloy on both faces.
function wheel(radius, width, rubber, rim, instanced = false) {
  const spinner = new THREE.Group();
  const key = `${radius.toFixed(3)}:${width.toFixed(3)}`;
  if (instanced) {   // car wheels: drawn for all cars at once by WheelInstances (2 draw calls in total, not 8 per car)
    wheel(radius, width, rubber, rim).clear();   // builds and caches the geometry for this size
    spinner.userData.wheelKey = key;
    return spinner;
  }
  const g = WHEEL_GEOMETRY.get(key) || (() => {
    const tread = new THREE.CylinderGeometry(radius * 0.97, radius * 0.97, width * 0.8, 20, 1, true).rotateX(Math.PI / 2);
    const shoulder = new THREE.TorusGeometry(radius * 0.86, radius * 0.12, 6, 20);
    const well = new THREE.CylinderGeometry(radius * 0.66, radius * 0.66, width * 0.9, 20).rotateX(Math.PI / 2);
    const spokes = [];
    for (let k = 0; k < 5; k++) {
      const spoke = new THREE.BoxGeometry(radius * 0.58, radius * 0.13, 0.03).translate(radius * 0.3, 0, 0).rotateZ((k * 2 * Math.PI) / 5);
      spokes.push(spoke);
    }
    const ring = new THREE.TorusGeometry(radius * 0.63, radius * 0.04, 6, 24);
    const cap = new THREE.CylinderGeometry(radius * 0.12, radius * 0.12, 0.04, 12).rotateX(Math.PI / 2);
    const face = ADDONS.mergeGeometries([...spokes, ring, cap]);
    // two draw calls per wheel: everything dark (tread, both shoulders, rim well) and both alloy faces
    const dark = ADDONS.mergeGeometries([tread, shoulder.clone().translate(0, 0, width * 0.38), shoulder.clone().translate(0, 0, -width * 0.38), well]);
    const faces = ADDONS.mergeGeometries([face.clone().translate(0, 0, width * 0.42), face.clone().translate(0, 0, -width * 0.42)]);
    const value = { dark, faces };
    WHEEL_GEOMETRY.set(key, value);
    return value;
  })();
  const tire = new THREE.Mesh(g.dark, rubber); tire.castShadow = true;
  spinner.add(tire, new THREE.Mesh(g.faces, rim));
  return spinner;
}
const WHEEL_GEOMETRY = new Map();
const WHEEL_RUBBER = new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.92 });
const WHEEL_RIM = new THREE.MeshStandardMaterial({ color: 0xb9bcc0, roughness: 0.25, metalness: 0.9 });

// All car wheels as instanced meshes, one pair (tyre, alloy) per wheel size: each frame the wheel transforms of
// the visible cars are copied in. Saves ~8 draw calls per car in every pass (shadow, ambient occlusion, colour).
class WheelInstances {
  constructor(scene) { this.scene = scene; this.pools = new Map(); this.matrix = new THREE.Matrix4(); }
  pool(key) {
    let pool = this.pools.get(key);
    if (!pool) {
      const g = WHEEL_GEOMETRY.get(key), capacity = 1024;
      const dark = new THREE.InstancedMesh(g.dark, WHEEL_RUBBER, capacity), faces = new THREE.InstancedMesh(g.faces, WHEEL_RIM, capacity);
      for (const mesh of [dark, faces]) { mesh.frustumCulled = false; mesh.count = 0; mesh.name = "wheels"; mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage); this.scene.add(mesh); }
      dark.castShadow = true;
      pool = { dark, faces, n: 0 };
      this.pools.set(key, pool);
    }
    return pool;
  }
  update(actors, camera) {
    for (const pool of this.pools.values()) pool.n = 0;
    const cam = camera.position;
    for (const actor of actors) {
      if (!actor.group.visible || !actor.wheels.length || !actor.wheels[0].spinner.userData.wheelKey) continue;
      if (actor.group.position.distanceToSquared(cam) > 160 * 160) continue;   // wheels are invisible that far out
      actor.group.updateMatrixWorld(true);
      for (const wheel of actor.wheels) {
        const pool = this.pool(wheel.spinner.userData.wheelKey);
        if (pool.n >= pool.dark.instanceMatrix.count) continue;
        pool.dark.setMatrixAt(pool.n, wheel.spinner.matrixWorld); pool.faces.setMatrixAt(pool.n, wheel.spinner.matrixWorld);
        pool.n++;
      }
    }
    for (const pool of this.pools.values()) {
      pool.dark.count = pool.faces.count = pool.n;
      pool.dark.instanceMatrix.needsUpdate = pool.faces.instanceMatrix.needsUpdate = true;
    }
  }
}

// Registration plates: EU strip, district codes from around Kronach (KC Kronach, CO Coburg, LIF Lichtenfels,
// KU Kulmbach, BA Bamberg). 16 shared textures, picked per car.
const PLATE_TEXTURES = [];
function plateTexture(seed) {
  if (!PLATE_TEXTURES.length) {
    const districts = ["KC", "KC", "KC", "KC", "CO", "LIF", "KU", "BA"];
    const rand = mulberry(2026);
    for (let k = 0; k < 16; k++) {
      const canvas = document.createElement("canvas");
      canvas.width = 256; canvas.height = 56;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#f4f4f0"; ctx.fillRect(0, 0, 256, 56);
      ctx.fillStyle = "#1f3f9a"; ctx.fillRect(0, 0, 26, 56);
      ctx.fillStyle = "#e8c330"; ctx.font = "bold 9px sans-serif"; ctx.fillText("D", 9, 48);
      ctx.strokeStyle = "#111"; ctx.lineWidth = 3; ctx.strokeRect(1.5, 1.5, 253, 53);
      const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
      const text = `${districts[k % districts.length]}-${letters[Math.floor(rand() * letters.length)]}${letters[Math.floor(rand() * letters.length)]} ${100 + Math.floor(rand() * 899)}`;
      ctx.fillStyle = "#151515"; ctx.font = "bold 36px 'DIN Alternate', 'Arial Narrow', sans-serif"; ctx.textBaseline = "middle";
      ctx.fillText(text, 34, 30, 214);
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace; texture.anisotropy = 4;
      PLATE_TEXTURES.push(new THREE.MeshStandardMaterial({ map: texture, roughness: 0.35, metalness: 0.2 }));
    }
  }
  return PLATE_TEXTURES[seed % PLATE_TEXTURES.length];
}
const PLATE_GEOMETRY = new THREE.PlaneGeometry(0.52, 0.114).rotateY(Math.PI / 2);

function extrudeProfile(points, depth, material, bevel) {
  const shape = new THREE.Shape(points.map(([x, y]) => new THREE.Vector2(x, y)));
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: depth - 2 * bevel, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: 4 });
  geometry.translate(0, 0, -(depth - 2 * bevel) / 2);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.castShadow = true; mesh.receiveShadow = true;
  return mesh;
}

// Shared by every car: headlight lenses brighten after dusk, and a soft beam lies on the road ahead.
let HEAD_MATERIAL = null;
function vehicleHeadMaterial() {
  if (!HEAD_MATERIAL) HEAD_MATERIAL = nightDriven(new THREE.MeshStandardMaterial({ color: 0xf4f4f0, emissive: 0xfff6e0, emissiveIntensity: 0.5, roughness: 0.15, metalness: 0.3 }), "emissiveIntensity", 0.5, 12);
  return HEAD_MATERIAL;
}
const BEAM = {
  get geometry() { return this._g || (this._g = new THREE.PlaneGeometry(22, 7).rotateX(-Math.PI / 2).rotateY(Math.PI / 2).translate(11, 0, 0)); },
  get material() { return this._m || (this._m = new THREE.MeshBasicMaterial({ map: RENDER.beamTexture(THREE), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.045 })); },
};

// ---- smooth car bodies: lofted cross-sections (superellipse rings) instead of flat extrusions
const CAR_STYLES = ["sedan", "hatch", "suv", "estate", "van"];
function carStyle(length, hash) {
  if (length < 4.15) return hash % 4 === 0 ? "suv" : "hatch";
  if (length >= 4.9 && hash % 3 === 0) return "van";   // delivery and family vans among the long ones
  return ["sedan", "sedan", "suv", "estate", "hatch"][hash % 5];
}

const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// Ring of n points: superellipse in (y, z) with half-width hw, z from z0 to z1; tumble narrows the top.
function superRing(n, hw, z0, z1, exponent, tumble) {
  const ring = [];
  const zc = (z0 + z1) / 2, hh = Math.max((z1 - z0) / 2, 1e-4);
  for (let k = 0; k < n; k++) {
    const theta = (2 * Math.PI * k) / n;
    const c = Math.cos(theta), s = Math.sin(theta);
    const cy = Math.sign(c) * Math.pow(Math.abs(c), 2 / exponent), cz = Math.sign(s) * Math.pow(Math.abs(s), 2 / exponent);
    ring.push([cy * hw * (1 - tumble * (cz + 1) / 2), zc + cz * hh, cz]);
  }
  return ring;
}

// sections: [{ x, ring }] (same ring size, ordered along x); faceGroup(i, k) -> material index per quad.
function loft(sections, faceGroup = null) {
  const n = sections[0].ring.length;
  const positions = [];
  for (const { x, ring } of sections) for (const [y, z] of ring) positions.push(x, z, y);
  const buckets = [[], []];
  for (let i = 0; i < sections.length - 1; i++) {
    for (let k = 0; k < n; k++) {
      const a = i * n + k, b = i * n + (k + 1) % n, c = (i + 1) * n + (k + 1) % n, d = (i + 1) * n + k;
      buckets[faceGroup ? faceGroup(i, k) : 0].push(a, d, c, a, c, b);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex([...buckets[0], ...buckets[1]]);
  geometry.addGroup(0, buckets[0].length, 0);
  if (buckets[1].length) geometry.addGroup(buckets[0].length, buckets[1].length, 1);
  geometry.computeVertexNormals();
  return geometry;
}

const CAR_SHAPES = new Map();
function carShape(L, W, style) {
  const key = `${style}:${L.toFixed(2)}:${W.toFixed(2)}`;
  if (CAR_SHAPES.has(key)) return CAR_SHAPES.get(key);
  const P = {
    sedan:  { bottom: 0.27, nose: 0.6, hood: 0.86, belt: 0.95, deck: 0.93, tail: 0.74, roof: 1.43, ws: 0.24, roofF: 0.03, roofR: -0.2, rear: -0.34, wheel: 0.33 },
    hatch:  { bottom: 0.27, nose: 0.6, hood: 0.84, belt: 0.95, deck: 0.98, tail: 0.8, roof: 1.47, ws: 0.2, roofF: 0.0, roofR: -0.36, rear: -0.47, wheel: 0.31 },
    suv:    { bottom: 0.36, nose: 0.74, hood: 1.0, belt: 1.08, deck: 1.1, tail: 0.95, roof: 1.68, ws: 0.24, roofF: 0.05, roofR: -0.4, rear: -0.47, wheel: 0.37 },
    estate: { bottom: 0.27, nose: 0.6, hood: 0.86, belt: 0.95, deck: 0.97, tail: 0.8, roof: 1.45, ws: 0.24, roofF: 0.03, roofR: -0.4, rear: -0.48, wheel: 0.33 },
    van:    { bottom: 0.34, nose: 0.82, hood: 1.04, belt: 1.12, deck: 1.22, tail: 1.08, roof: 2.02, ws: 0.36, roofF: 0.27, roofR: -0.47, rear: -0.49, wheel: 0.34 },
  }[style];
  const half = L / 2, hw = W / 2;
  const plan = (x) => Math.pow(Math.max(0, 1 - Math.pow(Math.abs(x / half), 5)), 1 / 5);   // rounded corners seen from above
  // shoulder height along the car: nose -> hood -> belt -> deck -> tail
  const shoulder = (x) => {
    const t = x / L;
    if (t > 0.3) return lerp(P.hood, P.nose, smoothstep(0.3, 0.5, t));
    if (t > P.ws) return lerp(P.belt, P.hood, smoothstep(P.ws, 0.3, t));
    if (t > P.rear + 0.04) return P.belt;
    if (t > P.rear) return lerp(P.deck, P.belt, (t - P.rear) / 0.04);
    return lerp(P.deck, P.tail, smoothstep(P.rear, -0.5, t));
  };
  const floor = (x) => P.bottom + 0.12 * smoothstep(0.4, 0.5, Math.abs(x / L));
  const xs = [];
  const M = 34;
  for (let i = 0; i <= M; i++) xs.push(-half * Math.cos((Math.PI * i) / M));   // denser at the ends
  const ring = 28;
  const lower = loft(xs.map((x) => ({ x, ring: superRing(ring, Math.max(hw * plan(x), 0.01), floor(x), Math.max(shoulder(x), floor(x) + 0.02), 4.5, 0.05) })));
  // Greenhouse: windscreen ramp, roof, rear-window ramp; roof faces are painted, the rest is glass.
  const xf = P.ws * L, xr = P.rear * L, rf = P.roofF * L, rr = P.roofR * L;
  const top = (x) => {
    if (x >= rf) return lerp(P.roof, shoulder(xf) - 0.02, smoothstep(rf, xf, x));
    if (x <= rr) return lerp(P.roof, shoulder(xr) - 0.02, smoothstep(rr, xr, x));
    return P.roof;
  };
  const gx = [];
  const G = 26;
  for (let i = 0; i <= G; i++) gx.push(xr + (xf - xr) * i / G);
  const gring = 24;
  const sections = gx.map((x) => {
    const base = shoulder(x) - 0.04;
    return { x, ring: superRing(gring, hw * plan(x) * 0.93, base - 0.12, Math.max(top(x), base + 0.01), 3.2, 0.2) };
  });
  const greenhouse = loft(sections, (i, k) => {
    const x = (gx[i] + gx[i + 1]) / 2;
    const cz = (sections[i].ring[k][2] + sections[i].ring[(k + 1) % gring][2]) / 2;
    return cz > 0.82 && x < rf - 0.05 && x > rr + 0.05 ? 1 : 0;
  });
  const shape = {
    lower, greenhouse, bottom: P.bottom, belt: P.belt, roof: P.roof, bPillarX: lerp(xr, xf, 0.47),
    // outer half-width of the greenhouse at x and height z (for parts that sit on the glass)
    halfWidthAt: (x, z) => {
      const base = shoulder(x) - 0.16, t = clamp((z - base) / Math.max(top(x) - base, 0.01), 0, 1);
      return hw * plan(x) * 0.93 * (1 - 0.2 * t) + 0.012;
    }, wheelRadius: clamp(P.wheel * L / 4.5, 0.29, P.wheel + 0.02),
    axles: [0.33 * L, -0.31 * L], mirrorX: xf - 0.12,
    lamps: { headX: half * 0.94, headZ: lerp(P.nose, P.hood, 0.45), tailX: -half * 0.95, tailZ: lerp(P.tail, P.deck, 0.5) },
  };
  CAR_SHAPES.set(key, shape);
  return shape;
}

// One mesh per material for the parts of a car that never move relative to it (body panels, trim, lamps,
// plates): a car drops from ~35 draw calls to ~12, which is most of the CPU cost of a busy street.
function mergeStaticParts(group, keep) {
  group.updateMatrixWorld(true);
  const inverse = new THREE.Matrix4().copy(group.matrixWorld).invert();
  const buckets = new Map();
  group.traverse((object) => {
    if (!object.isMesh || keep.has(object) || Array.isArray(object.material)) return;
    if (object.parent !== group && !object.parent?.userData.body) return;   // wheels live deeper (pivot/spinner)
    const list = buckets.get(object.material) || [];
    list.push(object);
    buckets.set(object.material, list);
  });
  for (const [material, meshes] of buckets) {
    if (meshes.length < 2) continue;
    const parts = meshes.map((mesh) => {
      const geometry = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
      for (const name of Object.keys(geometry.attributes)) if (!["position", "normal", "uv"].includes(name)) geometry.deleteAttribute(name);
      if (!geometry.attributes.uv) geometry.setAttribute("uv", new THREE.Float32BufferAttribute(new Float32Array(geometry.attributes.position.count * 2), 2));
      return geometry.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inverse, mesh.matrixWorld));
    });
    const merged = ADDONS.mergeGeometries(parts);
    if (!merged) continue;
    const mesh = new THREE.Mesh(merged, material);
    mesh.castShadow = meshes.some((m) => m.castShadow); mesh.receiveShadow = meshes.some((m) => m.receiveShadow);
    for (const old of meshes) old.parent.remove(old);
    group.add(mesh);
  }
}

function makeVehicle(agent, paintColor) {
  const tex = textures();
  const group = new THREE.Group();
  const L = Math.max(agent.l, 1.5), W = Math.max(agent.w, 0.9);
  const paint = new THREE.MeshPhysicalMaterial({ color: paintColor, roughness: 0.32, metalness: 0.45, clearcoat: 1.0, clearcoatRoughness: 0.06 });
  // tinted dielectric glass: a metal mirrors in its own near-black colour (the windows read as black holes)
  const glass = new THREE.MeshPhysicalMaterial({ color: 0x1e2731, roughness: 0.05, metalness: 0.3, envMapIntensity: 1.8, clearcoat: 1, clearcoatRoughness: 0.04 });
  const trim = new THREE.MeshStandardMaterial({ color: 0x151618, roughness: 0.6 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.92 });
  const rim = new THREE.MeshStandardMaterial({ color: 0xb9bcc0, roughness: 0.25, metalness: 0.9 });
  const truck = L > TRUCK_LENGTH_M;
  const carShapeInfo = truck ? null : carShape(L, W, carStyle(L, hashInt((agent.slot ?? 0) * 31 + 7)));
  const radius = truck ? 0.5 : Math.round(carShapeInfo.wheelRadius * 50) / 50;   // 2 cm steps: few wheel sizes to instance
  const body = new THREE.Group();
  if (truck) {
    const cabLength = 2.3, height = 3.2;
    const cab = extrudeProfile([[L / 2 - cabLength, 0.55], [L / 2, 0.55], [L / 2, 1.9], [L / 2 - 0.35, 2.75], [L / 2 - cabLength, 2.75]], W, paint, 0.06);
    const windshield = extrudeProfile([[L / 2 - 0.42, 1.95], [L / 2 - 0.04, 1.92], [L / 2 - 0.36, 2.62], [L / 2 - 0.7, 2.62]], W * 0.9, glass, 0);
    windshield.position.x = 0.02;
    const cargo = new THREE.Mesh(new THREE.BoxGeometry(L - cabLength - 0.25, height - 0.6, W * 1.02), new THREE.MeshStandardMaterial({ color: 0xe9e9e6, roughness: 0.6 }));
    cargo.position.set(-cabLength / 2 - 0.12, 0.6 + (height - 0.6) / 2, 0); cargo.castShadow = true; cargo.receiveShadow = true;
    const chassis = new THREE.Mesh(new THREE.BoxGeometry(L * 0.98, 0.35, W * 0.8), trim);
    chassis.position.y = 0.6;
    body.add(cab, windshield, cargo, chassis);
  } else {
    const style = carStyle(L, hashInt((agent.slot ?? 0) * 31 + 7));
    const shape = carShape(L, W, style);
    const lowerMesh = new THREE.Mesh(shape.lower, paint);
    const greenhouse = new THREE.Mesh(shape.greenhouse, [glass, paint]);
    lowerMesh.castShadow = greenhouse.castShadow = true; lowerMesh.receiveShadow = greenhouse.receiveShadow = true;
    body.add(lowerMesh, greenhouse);
    const sill = new THREE.Mesh(new THREE.BoxGeometry(L * 0.62, 0.09, W * 0.985), trim);
    sill.position.set(0, shape.bottom + 0.06, 0);
    body.add(sill);
    for (const side of [-1, 1]) {
      const mirror = new THREE.Mesh(new THREE.SphereGeometry(0.1, 10, 8).scale(0.9, 0.7, 0.75), paint);
      mirror.position.set(shape.mirrorX, shape.belt + 0.07, side * (W / 2 + 0.03));
      body.add(mirror);
    }
    const plate = plateTexture(hashInt((agent.slot ?? 0) * 53 + 11));
    const front = new THREE.Mesh(PLATE_GEOMETRY, plate); front.position.set(L / 2 + 0.012, shape.bottom + 0.2, 0); body.add(front);
    const rear = new THREE.Mesh(PLATE_GEOMETRY, plate); rear.position.set(-L / 2 - 0.012, shape.lamps.tailZ - 0.2, 0); rear.rotation.y = Math.PI; body.add(rear);
    // Black wheel-arch liners: show as a dark band above each tyre where the body covers it.
    for (const fx of shape.axles) for (const side of [-1, 1]) {
      const arch = new THREE.Mesh(new THREE.CylinderGeometry(shape.wheelRadius + 0.05, shape.wheelRadius + 0.05, 0.2, 20, 1, false, 0, Math.PI), trim);
      arch.rotation.x = Math.PI / 2; arch.rotation.y = Math.PI;
      arch.position.set(fx, shape.wheelRadius, side * (W / 2 - 0.17));
      body.add(arch);
    }
  }
  body.userData.body = true;
  group.add(body);
  const wheels = [];
  const axle = truck ? [L / 2 - 1.3, -L / 2 + 1.4] : carShapeInfo.axles;
  for (const [fx, front] of [[axle[0], true], [axle[1], false]]) {
    for (const side of [-1, 1]) {
      const pivot = new THREE.Group();
      // tyre faces just inside the body side (it is rounded at wheel height): tucked into the arches, not standing
      // out of them like a toy car's
      pivot.position.set(fx, radius, side * (W / 2 - (truck ? 0.08 : 0.21)));
      const spinner = wheel(radius, 0.22, rubber, rim, true);
      pivot.add(spinner); group.add(pivot);
      wheels.push({ pivot, spinner, front });
    }
  }
  const brakeMat = new THREE.MeshStandardMaterial({ color: 0x5a0000, emissive: 0xff1010, emissiveIntensity: 0.2, roughness: 0.3 });
  const headMat = vehicleHeadMaterial();
  for (const side of [-1, 1]) {
    if (truck) {
      const brake = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.1, W * 0.2), brakeMat);
      brake.position.set(-L / 2 - 0.035, 0.95, side * W * 0.36); group.add(brake);
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.09, W * 0.2), headMat);
      head.position.set(L / 2 + 0.01, 0.91, side * W * 0.35); group.add(head);
      continue;
    }
    const lamps = carShapeInfo.lamps;
    // Lamps sit on the rounded nose / tail: thin lenses angled with the body corner.
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.1, W * 0.22), headMat);
    head.position.set(lamps.headX, lamps.headZ, side * W * 0.33); head.rotation.y = -side * 0.35; group.add(head);
    const brake = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.09, W * 0.24), brakeMat);
    brake.position.set(lamps.tailX, lamps.tailZ, side * W * 0.34); brake.rotation.y = side * 0.35; group.add(brake);
  }
  const beam = new THREE.Mesh(BEAM.geometry, BEAM.material);
  beam.scale.set(W / 1.9, 1, 1); beam.position.set(L / 2 + 0.2, 0.08, 0); beam.renderOrder = 2;
  group.add(nightOnly(beam));
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(L * 1.15, W * 1.35), new THREE.MeshBasicMaterial({ map: tex.shadow, transparent: true, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.02; shadow.renderOrder = 1;
  group.add(shadow);
  mergeStaticParts(group, new Set([beam, shadow]));
  return { group, paint, brakeMat, wheels, radius, baseColor: new THREE.Color(paintColor), spin: 0 };
}

// People: jointed figures (hip-knee, shoulder-elbow), shaped torso, shoes, a few hair styles, coats, skirts,
// bags and the odd hat. Geometries are shared and materials cached by colour, so a crowd stays cheap to build.
const PERSON_GEOMETRY = {};
function personGeometry(name, make) { return PERSON_GEOMETRY[name] || (PERSON_GEOMETRY[name] = make()); }
const PERSON_MATERIALS = new Map();
function personMaterial(color, roughness = 0.85) {
  const key = `${color}:${roughness}`;
  if (!PERSON_MATERIALS.has(key)) PERSON_MATERIALS.set(key, new THREE.MeshStandardMaterial({ color, roughness }));
  return PERSON_MATERIALS.get(key);
}
const TOPS = [0x283044, 0x6b2d2d, 0x2f4f4f, 0x8a7a5a, 0x1f1f1f, 0x4a5a7a, 0x7a3e65, 0xbcb6a8, 0x335c3b, 0xd9d4c7, 0x9c6b3e, 0x5d6d7e, 0xb03a2e, 0x2e86ab];
const BOTTOMS = [0x1f2a44, 0x2b2b2b, 0x4a4a4a, 0x3b3f58, 0x6b5b4b, 0x22304a, 0x8c8577];
const HAIR = [0x1c1410, 0x3b2a1a, 0x8a6a3a, 0x555555, 0xb8a27a, 0x6b3a1e, 0xcfcfcf];
const SHOES = [0x1a1a1a, 0x3a2a1e, 0xe8e8e8, 0x2b2f3a];

// Pose between two frames along a cubic Hermite curve: positions and the velocities (speed along heading) at
// both ends, so speed and direction change smoothly through each 0.1-0.3 s step instead of kinking at every
// frame. Heading follows the curve's tangent while moving. Past the newest frame (s > 1): dead reckoning.
function interpolatePose(A, B, s, span) {
  if (s > 1) {
    const ahead = (s - 1) * span;
    return { x: B.x + Math.cos(B.h) * B.v * ahead, y: B.y + Math.sin(B.h) * B.v * ahead, z: B.z, h: B.h, v: B.v };
  }
  const vax = Math.cos(A.h) * A.v * span, vay = Math.sin(A.h) * A.v * span;
  const vbx = Math.cos(B.h) * B.v * span, vby = Math.sin(B.h) * B.v * span;
  const dist = Math.hypot(B.x - A.x, B.y - A.y);
  // reversing, or velocities that disagree with the actual displacement (teleports, spawns): stay linear
  const consistent = A.v >= 0 && B.v >= 0 && Math.abs(Math.hypot(vax, vay) + Math.hypot(vbx, vby) - 2 * dist) < 0.6 * dist + 0.4;
  if (!consistent) return { x: lerp(A.x, B.x, s), y: lerp(A.y, B.y, s), z: lerp(A.z, B.z, s), h: lerpAngle(A.h, B.h, s), v: lerp(A.v, B.v, s) };
  const s2 = s * s, s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
  const x = h00 * A.x + h10 * vax + h01 * B.x + h11 * vbx;
  const y = h00 * A.y + h10 * vay + h01 * B.y + h11 * vby;
  const d00 = 6 * s2 - 6 * s, d10 = 3 * s2 - 4 * s + 1, d01 = -6 * s2 + 6 * s, d11 = 3 * s2 - 2 * s;
  const tx = d00 * A.x + d10 * vax + d01 * B.x + d11 * vbx, ty = d00 * A.y + d10 * vay + d01 * B.y + d11 * vby;
  const moving = Math.hypot(tx, ty) > 0.05 * span + 1e-3 && Math.min(A.v, B.v) > 0.4;
  const h = moving ? Math.atan2(ty, tx) : lerpAngle(A.h, B.h, s);
  return { x, y, z: lerp(A.z, B.z, s), h, v: lerp(A.v, B.v, s) };
}

function makePedestrian(seed) {
  const h = (k) => hashInt(seed * 977 + k * 131);
  const group = new THREE.Group();
  const coat = h(1) % 4 === 0, skirt = h(2) % 6 === 0, longHair = h(3) % 3 === 0, hat = h(4) % 9 === 0, bag = h(5) % 4 === 0;
  const top = personMaterial(pick(TOPS, h(6)));
  const pants = personMaterial(pick(BOTTOMS, h(7)), 0.9);
  const skin = personMaterial(pick(SKIN, h(8)), 0.65);
  const hair = personMaterial(pick(HAIR, h(9)), 0.9);
  const shoe = personMaterial(pick(SHOES, h(10)), 0.6);
  const scale = 0.9 + (h(11) % 100) / 500;
  const build = 0.92 + (h(12) % 100) / 600;          // shoulder width
  const cap = (r, len) => personGeometry(`cap${r}:${len}`, () => new THREE.CapsuleGeometry(r, len, 4, 10));
  const limbs = {};
  for (const side of [-1, 1]) {
    // leg: hip -> thigh -> knee -> shin -> foot
    const hip = new THREE.Group(); hip.position.set(0, 0.93, side * 0.1);
    const thigh = new THREE.Mesh(cap(0.092, 0.3), pants); thigh.position.y = -0.22; thigh.castShadow = true;
    const knee = new THREE.Group(); knee.position.y = -0.44;
    const shin = new THREE.Mesh(cap(0.072, 0.32), skirt ? skin : pants); shin.position.y = -0.21; shin.castShadow = true;
    const foot = new THREE.Mesh(personGeometry("foot", () => new THREE.BoxGeometry(0.24, 0.08, 0.1).translate(0.05, 0, 0)), shoe);
    foot.position.y = -0.44;
    knee.add(shin, foot); hip.add(thigh, knee);
    // arm: shoulder -> upper arm -> elbow -> forearm -> hand
    const shoulder = new THREE.Group(); shoulder.position.set(0, 1.44, side * 0.215 * build);
    const upper = new THREE.Mesh(cap(0.06, 0.22), top); upper.position.y = -0.16; upper.castShadow = true;
    const elbow = new THREE.Group(); elbow.position.y = -0.31;
    const fore = new THREE.Mesh(cap(0.05, 0.2), coat ? top : skin); fore.position.y = -0.14;
    const hand = new THREE.Mesh(personGeometry("hand", () => new THREE.SphereGeometry(0.045, 8, 6)), skin); hand.position.y = -0.29;
    elbow.add(fore, hand); shoulder.add(upper, elbow);
    group.add(hip, shoulder);
    limbs[side] = { hip, knee, shoulder, elbow };
  }
  // torso: chest + waist/hips, shaped by scaling capsules; coats reach down over the thighs, skirts flare
  const chest = new THREE.Mesh(cap(0.17, 0.24), top); chest.position.y = 1.28; chest.scale.set(0.78, 1, 1.28 * build); chest.castShadow = true;
  const waist = new THREE.Mesh(cap(0.16, 0.12), coat ? top : pants); waist.position.y = 1.0; waist.scale.set(0.78, 1, 1.15); waist.castShadow = true;
  group.add(chest, waist);
  if (coat) {
    const hem = new THREE.Mesh(personGeometry("coat", () => new THREE.CylinderGeometry(0.17, 0.21, 0.42, 14, 1, true)), top);
    hem.position.y = 0.84; hem.scale.set(0.8, 1, 1.1); hem.castShadow = true; group.add(hem);
  }
  if (skirt) {
    const flare = new THREE.Mesh(personGeometry("skirt", () => new THREE.CylinderGeometry(0.16, 0.25, 0.42, 14, 1, true)), pants);
    flare.position.y = 0.76; flare.scale.set(0.85, 1, 1.05); flare.castShadow = true; group.add(flare);
  }
  const neck = new THREE.Mesh(personGeometry("neck", () => new THREE.CylinderGeometry(0.048, 0.055, 0.1, 8)), skin); neck.position.y = 1.56;
  const head = new THREE.Mesh(personGeometry("head", () => new THREE.SphereGeometry(0.105, 16, 12).scale(1, 1.18, 0.92)), skin);
  head.position.set(0.01, 1.7, 0); head.castShadow = true;
  const hairCap = new THREE.Mesh(personGeometry("hair", () => new THREE.SphereGeometry(0.113, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.55).scale(1.02, 1.15, 0.97)), hair);
  hairCap.position.set(-0.005, 1.72, 0); hairCap.rotation.z = 0.25;
  group.add(neck, head, hairCap);
  if (longHair) {
    const back = new THREE.Mesh(personGeometry("longhair", () => new THREE.CapsuleGeometry(0.09, 0.16, 4, 8).scale(0.7, 1, 1.15)), hair);
    back.position.set(-0.07, 1.6, 0); group.add(back);
  }
  if (hat) {
    const brim = new THREE.Mesh(personGeometry("hat", () => new THREE.CylinderGeometry(0.12, 0.12, 0.09, 14)), personMaterial(pick([0x2b2b2b, 0x6b5b4b, 0x7a1f1f], h(13))));
    brim.position.y = 1.8; group.add(brim);
  }
  if (bag) {
    const backpack = h(14) % 2 === 0;
    const pack = new THREE.Mesh(personGeometry(backpack ? "backpack" : "handbag", () => backpack ? new THREE.BoxGeometry(0.14, 0.34, 0.26) : new THREE.BoxGeometry(0.22, 0.18, 0.07)), personMaterial(pick([0x1f1f1f, 0x5a3a22, 0x2f4f6f, 0x8a2b2b], h(15)), 0.7));
    if (backpack) pack.position.set(-0.17, 1.27, 0);
    else pack.position.set(0, -0.3, 0.06), limbs[1].shoulder.add(pack);
    if (backpack) group.add(pack);
  }
  group.scale.setScalar(scale);
  // shadows from the big parts only (torso, legs, head): small parts double draw calls for invisible detail
  group.traverse((object) => { if (object.isMesh) object.castShadow = object === chest || object === head || object.geometry === cap(0.092, 0.3); });
  return { group, paint: top, wheels: [], baseColor: top.color.clone(), spin: 0, limbs, walkPhase: 0, torso: [chest, waist] };
}

// Walk cycle: legs swing from the hip with the knee bending on the forward swing, arms counter-swing with a
// slight elbow bend.
function animateWalk(actor, distance) {
  if (!actor.limbs) return;
  actor.walkPhase += distance * 2.6;
  const amount = Math.min(1, distance * 30);
  const phase = actor.walkPhase;
  for (const side of [-1, 1]) {
    const p = phase + (side > 0 ? 0 : Math.PI);
    const limb = actor.limbs[side];
    limb.hip.rotation.z = Math.sin(p) * 0.5 * amount;
    limb.knee.rotation.z = -Math.max(0, Math.sin(p + 1.2)) * 0.75 * amount;
    limb.shoulder.rotation.z = -Math.sin(p) * 0.42 * amount;
    limb.elbow.rotation.z = (0.18 + 0.22 * Math.max(0, -Math.sin(p))) * amount;
  }
}

function makeCyclist(agent, seed) {
  const rider = makePedestrian(seed);
  const frame = new THREE.MeshStandardMaterial({ color: pick([0x1d3557, 0x9b2226, 0x333333], seed), roughness: 0.4, metalness: 0.5 });
  const bike = new THREE.Mesh(new THREE.BoxGeometry(Math.max(agent.l, 1.6) * 0.7, 0.05, 0.05), frame);
  bike.position.y = 0.6;
  const rubber = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 });
  const wheels = [];
  for (const fx of [0.55, -0.55]) {
    const pivot = new THREE.Group(); pivot.position.set(fx, 0.34, 0);
    const spinner = new THREE.Group();
    const tire = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.03, 8, 24), rubber);
    spinner.add(tire); pivot.add(spinner); rider.group.add(pivot);
    wheels.push({ pivot, spinner, front: fx > 0 });
  }
  rider.group.add(bike);
  rider.limbs = null; rider.wheels = wheels; rider.radius = 0.34;
  return rider;
}
// ------------------------------------------------------------------ driving sound (Web Audio, synthesised)
// Engine: two detuned sawtooth oscillators at the firing frequency of a 4-cylinder (rpm / 30 Hz) and its
// half-order, through a low-pass that opens with throttle. Tyres: band-passed noise that rises with slip.
// Impacts: a short filtered noise burst. Started by the key press that enters driving (browsers require one).
class DriveSound {
  constructor() {
    const Context = window.AudioContext || window.webkitAudioContext;
    this.ctx = Context ? new Context() : null;
    if (!this.ctx) return;
    const ctx = this.ctx;
    this.master = ctx.createGain(); this.master.gain.value = 0; this.master.connect(ctx.destination);
    this.filter = ctx.createBiquadFilter(); this.filter.type = "lowpass"; this.filter.frequency.value = 600; this.filter.Q.value = 2;
    this.engineGain = ctx.createGain(); this.engineGain.gain.value = 0.18;
    this.filter.connect(this.engineGain); this.engineGain.connect(this.master);
    this.oscillators = [0, 7, -5].map((detune, i) => {
      const osc = ctx.createOscillator(); osc.type = i === 2 ? "triangle" : "sawtooth"; osc.detune.value = detune;
      const gain = ctx.createGain(); gain.gain.value = i === 2 ? 0.6 : 0.35;
      osc.connect(gain); gain.connect(this.filter); osc.start();
      return osc;
    });
    const noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    this.noise = noise;
    const tyres = ctx.createBufferSource(); tyres.buffer = noise; tyres.loop = true;
    this.tyreFilter = ctx.createBiquadFilter(); this.tyreFilter.type = "bandpass"; this.tyreFilter.frequency.value = 1400; this.tyreFilter.Q.value = 6;
    this.tyreGain = ctx.createGain(); this.tyreGain.gain.value = 0;
    tyres.connect(this.tyreFilter); this.tyreFilter.connect(this.tyreGain); this.tyreGain.connect(this.master); tyres.start();
    const road = ctx.createBufferSource(); road.buffer = noise; road.loop = true;
    this.roadFilter = ctx.createBiquadFilter(); this.roadFilter.type = "lowpass"; this.roadFilter.frequency.value = 350;
    this.roadGain = ctx.createGain(); this.roadGain.gain.value = 0;
    road.connect(this.roadFilter); this.roadFilter.connect(this.roadGain); this.roadGain.connect(this.master); road.start();
    this.enabled = true;
  }

  setEnabled(on) {
    this.enabled = on;
    if (!this.ctx) return;
    if (on && this.ctx.state === "suspended") this.ctx.resume();
    this.master.gain.setTargetAtTime(on ? 0.9 : 0, this.ctx.currentTime, 0.05);
  }

  update(pose, driving) {
    if (!this.ctx || !this.enabled) return;
    const t = this.ctx.currentTime, on = driving ? 1 : 0;
    const rpm = clamp(pose.rpm || 800, 700, 6800), throttle = clamp(pose.throttle || 0, 0, 1);
    const fire = rpm / 30;
    this.oscillators[0].frequency.setTargetAtTime(fire, t, 0.03);
    this.oscillators[1].frequency.setTargetAtTime(fire * 1.002, t, 0.03);
    this.oscillators[2].frequency.setTargetAtTime(fire / 2, t, 0.03);
    this.filter.frequency.setTargetAtTime(350 + throttle * 1500 + rpm * 0.12, t, 0.05);
    this.engineGain.gain.setTargetAtTime(on * (0.1 + 0.12 * throttle + rpm / 60000), t, 0.05);
    const speed = Math.abs(pose.v || 0);
    this.tyreGain.gain.setTargetAtTime(on * clamp((pose.slip || 0) - 0.05, 0, 0.6) * clamp(speed / 6, 0, 1) * 0.5, t, 0.04);
    this.roadGain.gain.setTargetAtTime(on * clamp(speed / 30, 0, 1) * 0.35, t, 0.1);
    this.roadFilter.frequency.setTargetAtTime(200 + speed * 15, t, 0.1);
  }

  crash(strength) {
    if (!this.ctx || !this.enabled) return;
    const ctx = this.ctx, src = ctx.createBufferSource(), gain = ctx.createGain(), filter = ctx.createBiquadFilter();
    src.buffer = this.noise; filter.type = "lowpass"; filter.frequency.value = 500 + 1500 * strength;
    gain.gain.setValueAtTime(0.9 * clamp(strength * 2, 0.2, 1), ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
    src.connect(filter); filter.connect(gain); gain.connect(this.master); src.start(); src.stop(ctx.currentTime + 0.6);
  }
}

// ------------------------------------------------------------------ app
let banner, toast;
function showBanner(text) { banner.textContent = text; banner.style.display = "block"; }
function hideBanner() { banner.style.display = "none"; }
let toastTimer = null;
function showToast(text) { toast.textContent = text; toast.style.display = "block"; clearTimeout(toastTimer); toastTimer = setTimeout(() => (toast.style.display = "none"), 1600); }

class App {
  constructor(source) {
    this.source = source;
    this.info = source.info;
    this.cameraMode = "chase";
    this.cameraModes = ["chase", "orbit", "top", "driver", "cinema"];
    this.showObs = false;
    this.showCity = true;
    // visitors first see the town, not the research panels: ?panels=1 (or key I) brings the details back
    const query = new URLSearchParams(location.search);
    this.showDetails = query.get("panels") === "1";
    this.showHelp = query.has("help") || this.showDetails;
    document.body.classList.toggle("simple", !this.showDetails);
    this.manualDrive = false;
    this.followManual = false;
    this.actors = new Map();
    this.prev = null; this.curr = null; this.currArrival = 0; this.framePeriodMs = 1000 * this.info.dt;
    this.history = [];          // last few frames, oldest first: the playback clock interpolates inside them
    this.playClock = null;      // sim time being drawn
    this.keys = new Set();
    this.manualState = { throttle: 0, brake: 0, steer: 0, reverse: false };
    this.lastManualSend = 0;
    this.orbit = { yaw: -2.4, pitch: 0.45, radius: 38, panX: 0, panZ: 0 };
    if (this.source.scene?.city?.real) this.orbit.pitch = 0.72;  // real towns: orbit above the roofs, not through them
    this.replayTime = 0; this.replayPlaying = true; this.replaySpeed = 1;
  }

  async start() {
    const root = document.getElementById("app");
    root.innerHTML = "";
    this.renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));   // render scale is adapted at run time
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // AgX (Blender's view transform): highlights roll off to white instead of ACES' oversaturated hues, so sky,
    // foliage and paint read like a photograph. ?tm=aces brings the old look back.
    const aces = new URLSearchParams(location.search).get("tm") === "aces";
    this.renderer.toneMapping = aces ? THREE.ACESFilmicToneMapping : THREE.AgXToneMapping;
    this.exposureGain = aces ? 1 : 1.5;
    this.renderer.toneMappingExposure = 1.05 * this.exposureGain;
    this.renderer.domElement.className = "view";
    this.renderer.domElement.tabIndex = 0;
    root.appendChild(this.renderer.domElement);
    this.scene3d = new THREE.Scene();
    this.scene3d.matrixAutoUpdate = false;   // the root never moves; with auto update it forces every node's world matrix each frame
    this.scene3d.fog = new THREE.Fog(COLORS.skyHorizon, 180, 1300);
    this.camera = new THREE.PerspectiveCamera(55, 1, 0.3, 6000);
    this.sunDirection = new THREE.Vector3(0.45, 0.62, 0.35).normalize();
    this.hemi = new THREE.HemisphereLight(0xdbe8f5, 0x5a5a48, 0.55);
    this.sun = new THREE.DirectionalLight(0xfff0dc, 2.6);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    Object.assign(this.sun.shadow.camera, { left: -110, right: 110, top: 110, bottom: -110, near: 1, far: 500 });
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.03;
    this.scene3d.add(this.hemi, this.sun, this.sun.target);
    this.look = LOOK = new RENDER.Look(THREE, ADDONS, this);
    this.look.init();
    this.buildUi(root);
    this.buildWorld(this.source.scene);
    this.overlay = new THREE.Group(); this.scene3d.add(this.overlay);
    this.goalGroup = new THREE.Group(); this.scene3d.add(this.goalGroup);
    this.focusRing = new THREE.Mesh(new THREE.RingGeometry(3.0, 3.12, 64), new THREE.MeshBasicMaterial({ color: COLORS.focus, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }));
    this.focusRing.rotation.x = -Math.PI / 2; this.scene3d.add(this.focusRing);
    this.ingest(this.source.first);
    this.ingest(this.source.first);
    this.source.onFrame((frame) => this.ingest(frame));
    this.bindInput();
    window.addEventListener("resize", () => this.resize());
    this.resize();
    this.clock = new THREE.Clock();
    this.renderer.setAnimationLoop(() => this.tick());
    document.getElementById("loading")?.remove();
  }

  buildWorld(sceneData) {
    if (this.worldGroup) { this.scene3d.remove(this.worldGroup); }
    this.worldGroup = new THREE.Group();
    const [x0, y0, x1, y1] = sceneData.bounds;
    const size = Math.max(x1 - x0, y1 - y0) + 1200;
    const grass = textures().grass.clone(); grass.needsUpdate = true; grass.repeat.set(size / 9, size / 9);
    // Tessellated (~40 m cells) and pushed back in depth: one km-sized quad sitting a few cm under the asphalt
    // loses depth precision and z-fights through the road, which flickers frame to frame.
    const segments = Math.min(256, Math.max(1, Math.ceil(size / 40)));
    const groundMaterial = new THREE.MeshStandardMaterial({ map: grass, roughness: 1, polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 8 });
    this.waterMask = sceneData.features ? rasterWater(sceneData.features) : null;
    if (this.waterMask) { WATER.map.value = this.waterMask.texture; WATER.rect.value.copy(this.waterMask.rect); WATER.on.value = 1; }
    if (sceneData.city?.ground_mask) applyUrbanGround(groundMaterial, sceneData.city.ground_mask);
    wettable(groundMaterial, 0.68, 0.45);
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(size, size, segments, segments), groundMaterial);
    ground.rotation.x = -Math.PI / 2;
    ground.position.copy(toV3((x0 + x1) / 2, (y0 + y1) / 2, sceneData.z_ground ?? sceneData.z_min - 0.35));
    ground.receiveShadow = true;
    this.worldGroup.add(ground);
    this.loadOrtho(sceneData.ortho);
    this.worldGroup.add(buildLandscape((x0 + x1) / 2, (y0 + y1) / 2, size / 2, sceneData.z_ground ?? sceneData.z_min - 0.35));
    const roads = buildRoads(sceneData); roads.name = "roads";
    this.worldGroup.add(roads);
    if (sceneData.features) {
      const features = buildFeatures(sceneData, this); features.name = "features";
      this.worldGroup.add(features);
      const path = trainPath(sceneData.features);
      this.train = path ? new Train(path, sceneData.z_ground ?? 0, this.worldGroup) : null;
      this.pois = sceneData.features.pois || [];
      const parked = buildParkedCars(sceneData, this);
      if (parked) {
        this.worldGroup.add(parked);
        this.source.addObstacles?.(parked.userData.footprints);   // your car bumps into them
      }
    }
    const traffic = buildTraffic(sceneData);
    traffic.group.name = "signals";
    this.lamps = traffic.lamps;
    this.worldGroup.add(traffic.group);
    const groundZ = sceneData.z_ground ?? sceneData.z_min;
    this.cityGroup = new THREE.Group();
    if (sceneData.city) {
      this.occluders = sceneData.city.real ? buildRealBuildings(sceneData.city.real) : buildBuildings(sceneData.city, groundZ);
      const shops = sceneData.city.real && sceneData.features ? buildShopfronts(sceneData.city.real, sceneData) : null;
      if (shops) this.cityGroup.add(shops);
      const named = (object, name) => { object.name = name; return object; };   // names: for the draw-call profiler
      this.cityGroup.add(named(buildSidewalks(sceneData.city, groundZ), "sidewalks"), named(this.occluders, "buildings"),
        named(buildVegetationAndLamps(sceneData.city), "vegetation"), named(buildStreetFurniture(sceneData.city), "furniture"));
      this.treeTiles = this.cityGroup.getObjectByName("vegetation").userData.treeTiles || [];
      this.buildAmbientWalkers(sceneData.city);
    }
    this.cityGroup.visible = this.showCity;
    this.worldGroup.add(this.cityGroup);
    this.worldGroup.traverse((object) => { if (object.isMesh) for (const m of [].concat(object.material)) snowCover(m); });
    this.scene3d.add(this.worldGroup);
    this.sceneData = sceneData;
    this.buildMinimap(sceneData);
  }

  // ---------------------------------------------------------------- UI
  buildUi(root) {
    root.insertAdjacentHTML("beforeend", `
      <div id="hud" class="panel">
        <div class="title"><h1>PufferDrive · sim3d</h1><span id="modeBadge" class="badge live">LIVE</span></div>
        <div class="kv" id="metaKv"></div>
        <div class="section"><div class="title"><span class="muted" id="focusTitle">Focus agent</span><span class="badge" id="ctrlBadge">policy</span></div>
          <div class="speed" id="speed">0<small>km/h</small></div>
          <div class="kv" id="focusKv"></div>
          <div class="flags" id="flags"></div></div>
        <div class="section" id="policySection"><div class="muted">Policy output (prob. per discrete action)</div><div class="grid" id="probGrid"></div>
          <div class="kv" id="policyKv" style="margin-top:6px"></div></div>
        <div class="section" id="fleetSection"><div class="muted">Fleet (since start)</div><div class="kv" id="fleetKv"></div></div>
        <div class="warnlist" id="warnings"></div>
      </div>
      <div id="help" class="panel"></div>
      <div id="welcome" class="panel hidden"><h2>Kronach, driven by AI</h2>
        <p>Every car in this old town is steered by a reinforcement-learning driving policy (PufferDrive), running
        live in your browser. Take the wheel and share the road with it, or sit back and watch.</p>
        <div class="choices"><button data-welcome="m" class="primary">Drive yourself</button><button data-welcome="5">Watch</button><button data-welcome="">Look around</button></div>
        <p class="muted small">Keys: WASD or arrows to drive, C camera, H help, I details · touch and gamepad work too</p></div>
      <div id="minimap" class="panel"><canvas width="220" height="220"></canvas></div>
      <div id="timeline" class="panel hidden"><button id="playBtn">❚❚</button><input id="scrub" type="range" min="0" max="0" step="0.01" value="0"><span id="timeLabel" class="muted">0.0 s</span><button id="speedBtn">1×</button></div>
      <div id="banner" class="panel"></div>
      <div id="toast" class="panel"></div>
      <div id="cinemaFade"></div>
      <div id="toolbar">${[["c", "Camera"], ["5", "Cinema"], ["l", "Tour"], ["t", "Time"], ["v", "Weather"], ["m", "Drive"], ["i", "Info"], ["h", "Help"]]
        .map(([k, label]) => `<button data-key="${k}" title="key ${k.toUpperCase()}">${label}</button>`).join("")}</div>
      <div id="drivepad"><div><button data-hold="a">◀</button><button data-hold="d">▶</button></div><div><button data-hold="s" class="brake">Brake</button><button data-hold="w" class="gas">Gas</button></div></div>
      <div id="manualhint" class="panel">MANUAL DRIVE · W throttle · S brake / reverse · A/D steer · X gear · M exit</div>`);
    banner = document.getElementById("banner");
    toast = document.getElementById("toast");
    const info = this.info;
    const meta = [
      ["map", info.map], ["policy", policyLabel(info.checkpoint)], ["dt", `${info.dt.toFixed(3)} s`],
      ["agents", `${info.num_agents} policy${info.manual ? " + 1 manual" : ""}`], ["actions", `${info.dynamics_model} · ${info.action_selection}`], ["lights", info.lights], ["obs dim", info.num_obs],
      ...(info.runtime ? [["runtime", info.runtime]] : []),
    ];
    document.getElementById("metaKv").innerHTML = meta.map(([k, v]) => `<span class="k">${k}</span><span class="v" title="${v}">${v}</span>`).join("") +
      `<span class="k">time</span><span class="v" id="simTime">0.0 s</span><span class="k">step</span><span class="v" id="simStep">0</span>`;
    if (info.warnings && info.warnings.length) document.getElementById("warnings").textContent = "⚠ " + info.warnings.join("\n⚠ ");
    // other checkpoints baked into the site (?policy=): a toolbar button cycles through them (reloads the page)
    const policies = this.source.config?.files?.policies;
    if (policies && !document.getElementById("policyBtn")) {
      const names = ["", ...Object.keys(policies)], params = new URLSearchParams(location.search);
      const current = Math.max(0, names.indexOf(params.get("policy") || ""));
      const button = document.createElement("button");
      button.id = "policyBtn";
      button.textContent = `Policy ${names[current] || "seed1000"}`;
      button.title = "switch to the next policy checkpoint baked into this site (reloads)";
      button.addEventListener("click", () => {
        const next = names[(current + 1) % names.length];
        if (next) params.set("policy", next); else params.delete("policy");
        location.search = params.toString();
      });
      document.getElementById("toolbar")?.appendChild(button);
    }
    this.renderHelp();
    this.showWelcome();
    if (this.source.mode === "replay") {
      const badge = document.getElementById("modeBadge"); badge.textContent = "REPLAY"; badge.className = "badge";
      const timeline = document.getElementById("timeline"); timeline.classList.remove("hidden");
      const scrub = document.getElementById("scrub");
      scrub.max = String(this.source.frames.length - 1);
      scrub.addEventListener("input", () => { this.replayTime = parseFloat(scrub.value); this.replayPlaying = false; this.updatePlayButton(); });
      document.getElementById("playBtn").addEventListener("click", () => { this.replayPlaying = !this.replayPlaying; this.updatePlayButton(); });
      document.getElementById("speedBtn").addEventListener("click", () => this.cycleReplaySpeed());
    }
  }

  // A short card for first-time visitors of a live page: what this is, and three ways in.
  showWelcome() {
    const card = document.getElementById("welcome");
    if (!card || this.source.mode !== "live" || new URLSearchParams(location.search).has("nowelcome")) return;
    if (!this.info.manual) card.querySelector('[data-welcome="m"]')?.remove();
    card.classList.remove("hidden");
    const close = () => card.classList.add("hidden");
    for (const button of card.querySelectorAll("button")) {
      button.addEventListener("click", () => {
        close();
        const key = button.dataset.welcome;
        if (key) { this.onKey({ key, preventDefault() {} }, true); this.onKey({ key, preventDefault() {} }, false); }
        this.renderer.domElement.focus();
      });
    }
    window.addEventListener("keydown", close, { once: true });
  }

  renderHelp() {
    const live = this.source.mode === "live";
    const rows = [
      ["C / 1-5", "camera: chase · orbit · top · driver · cinema"],
      ...(live ? [["Tab / ⇧Tab", "next / previous agent"]] : []),
      ["O", "toggle what the policy sees"],
      ["Space", live ? "pause / resume" : "play / pause"],
      [live ? "N" : "← →", live ? "single step (paused)" : "step frame"],
      ["+ / −", "sim speed"],
      ...(live ? [["R", "reset world (new seed)"], ...(this.info.manual ? [["M", "drive the manual car"], ["P", "put your car back on the road (while driving)"]] : [])] : []),
      ["drag / wheel", "orbit · zoom (orbit/top); on touch screens drag and pinch"],
      ...(live && this.info.manual ? [["gamepad", "Start drive · left stick steer · RT gas · LT brake · Y respawn · B camera · Back help"]] : []),
      ["T", "time of day: day · golden hour · night"],
      ["L", "landmark tour of the town's sights"],
      ["5", "cinema: self-running shots (chase, roadside, drone, flyover, train), panels hidden"],
      ["Q", "graphics: auto · high · medium · low (auto lowers resolution / effects to keep it fluid)"],
      ["V", "weather: dry · rain (wet roads, puddles, overcast) · snow (white roofs and ground, falling flakes)"],
      ["G", "city decor on / off"],
      ["K", "engine / tyre sound on / off (while driving)"],
      ["Y", "aerial photo on roads, roofs and ground on / off"],
      ["H", "hide this help"],
      ["URL", "?agents=24 fewer cars (slow CPU) · ?q=low graphics · ?tod=night · ?weather=snow · ?policy=seed2000 / seed3000 (other release seeds) · ?exact float policy (default: 16-bit, 2x faster)"],
    ];
    const help = document.getElementById("help");
    help.innerHTML = rows.map(([k, v]) => `<div class="row"><span><kbd>${k}</kbd></span><span>${v}</span></div>`).join("");
    help.classList.toggle("hidden", !this.showHelp);
  }

  updatePlayButton() { document.getElementById("playBtn").textContent = this.replayPlaying ? "❚❚" : "▶"; }
  cycleReplaySpeed() {
    const speeds = [0.25, 0.5, 1, 2, 4, 8];
    this.replaySpeed = speeds[(speeds.indexOf(this.replaySpeed) + 1) % speeds.length];
    document.getElementById("speedBtn").textContent = `${this.replaySpeed}×`;
  }

  buildMinimap(sceneData) {
    const canvas = document.querySelector("#minimap canvas");
    this.minimapCanvas = canvas;
    const [x0, y0, x1, y1] = sceneData.bounds;
    const span = Math.max(x1 - x0, y1 - y0) || 1;
    const scale = (canvas.width - 10) / span;
    this.minimapTransform = (x, y) => [5 + (x - x0) * scale, canvas.height - 5 - (y - y0) * scale];
    const base = document.createElement("canvas"); base.width = canvas.width; base.height = canvas.height;
    const ctx = base.getContext("2d");
    ctx.fillStyle = "#1b2026"; ctx.fillRect(0, 0, base.width, base.height);
    for (const area of sceneData.features?.water || []) {
      ctx.beginPath();
      for (const ring of [area.outer, ...(area.holes || [])]) ring.forEach(([x, y], i) => { const [u, v] = this.minimapTransform(x, y); i ? ctx.lineTo(u, v) : ctx.moveTo(u, v); });
      ctx.fillStyle = "#24476b"; ctx.fill("evenodd");
    }
    ctx.strokeStyle = "#3a3f46"; ctx.lineWidth = 1;
    for (const rail of sceneData.features?.rails || []) {
      ctx.beginPath(); rail.pts.forEach(([x, y], i) => { const [u, v] = this.minimapTransform(x, y); i ? ctx.lineTo(u, v) : ctx.moveTo(u, v); }); ctx.stroke();
    }
    ctx.strokeStyle = "#59616b"; ctx.lineWidth = 2.2; ctx.lineCap = "round";
    for (const lane of sceneData.lanes) {
      ctx.beginPath();
      lane.pts.forEach(([x, y], i) => { const [u, v] = this.minimapTransform(x, y); i ? ctx.lineTo(u, v) : ctx.moveTo(u, v); });
      ctx.stroke();
    }
    this.minimapBase = base;
  }

  drawMinimap(frame, focusPose) {
    const ctx = this.minimapCanvas.getContext("2d");
    ctx.drawImage(this.minimapBase, 0, 0);
    for (const agent of frame.agents) {
      if (agent.removed) continue;
      const [u, v] = this.minimapTransform(agent.x, agent.y);
      ctx.fillStyle = agent.ctrl === "manual" ? "#e63946" : agent.col || agent.off ? "#ff5a5f" : "#8fb8de";
      ctx.fillRect(u - 1.5, v - 1.5, 3, 3);
    }
    if (focusPose) {
      const [u, v] = this.minimapTransform(focusPose.x, focusPose.y);
      ctx.strokeStyle = "#ff9f1c"; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(u, v, 5, 0, Math.PI * 2); ctx.stroke();
    }
  }

  // ---------------------------------------------------------------- frames
  ingest(frame) {
    if (frame.reset) showToast("world reset");
    if (frame.error) showBanner(`Simulation stopped: ${frame.error}`);
    this.prev = this.curr && !frame.reset ? this.curr : frame;
    this.curr = frame;
    this.currArrival = performance.now();
    frame.arrival = this.currArrival;
    if (frame.reset || !this.history.length || frame.t < this.history[this.history.length - 1].t) {
      this.history = [frame]; this.playClock = frame.t;
    } else if (frame.t > this.history[this.history.length - 1].t) {
      this.history.push(frame);
      if (this.history.length > 8) this.history.shift();
    } else this.history[this.history.length - 1] = frame;   // same step republished (pause, focus change)
    this.framePeriodMs = (1000 * this.info.dt) / (frame.speed_factor || 1);
    if (frame.paused !== undefined) {
      const badge = document.getElementById("modeBadge");
      badge.textContent = frame.paused ? "PAUSED" : this.source.browser ? "IN-BROWSER" : "LIVE";
      badge.className = `badge ${frame.paused ? "paused" : "live"}`;
    }
  }

  replayFrames() {
    const frames = this.source.frames;
    const t = clamp(this.replayTime, 0, frames.length - 1);
    const i = Math.floor(t);
    return [frames[i], frames[Math.min(frames.length - 1, i + 1)], t - i];
  }

  // ---------------------------------------------------------------- actors
  actorColor(agent) {
    return agent.ctrl === "manual" ? MANUAL_PAINT : pick(CAR_PAINTS, agent.slot * 7919 + 17);
  }

  buildAmbientWalkers(city) {
    if (this.walkerGroup) this.scene3d.remove(this.walkerGroup);
    this.walkerGroup = new THREE.Group();
    this.walkerGroup.name = "walkers";
    this.walkerGroup.matrixAutoUpdate = false;   // never moves: so it does not force a transform update of all 19k parts
    this.walkers = [];
    const paths = (city.walk_paths || []).map((pts) => {
      const arc = [0];
      for (let i = 1; i < pts.length; i++) arc.push(arc[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      return { pts, arc, length: arc[arc.length - 1] };
    }).filter((path) => path.length > 8);
    const total = paths.reduce((sum, path) => sum + path.length, 0);
    const count = Math.min(AMBIENT_WALKER_MAX, Math.floor(total / AMBIENT_WALKER_SPACING_M));
    const rand = mulberry(99);
    for (let k = 0; k < count; k++) {
      let target = rand() * total, path = paths[0];
      for (const candidate of paths) { if (target <= candidate.length) { path = candidate; break; } target -= candidate.length; }
      const actor = makePedestrian(1000 + k);
      this.walkerGroup.add(actor.group);
      this.walkers.push({ actor, path, start: target, speed: 1.05 + 0.5 * rand(), dir: rand() < 0.5 ? -1 : 1, lateral: (rand() - 0.5) * 0.9, lastS: null, attached: true });
    }
    this.walkerGroup.visible = this.showCity;
    this.scene3d.add(this.walkerGroup);
  }

  updateWalkers(simTime) {
    if (!this.walkers || !this.showCity) return;
    const cam = this.camera.position;
    for (const walker of this.walkers) {
      const { path, actor } = walker;
      const travelled = walker.start + walker.dir * walker.speed * simTime;
      const period = 2 * path.length, m = ((travelled % period) + period) % period;
      const s = m <= path.length ? m : period - m;
      const heading = (m <= path.length) === (walker.dir > 0) ? 0 : Math.PI;
      let i = 1; while (i < path.arc.length - 1 && path.arc[i] < s) i++;
      const a = path.pts[i - 1], b = path.pts[i], f = clamp((s - path.arc[i - 1]) / Math.max(1e-6, path.arc[i] - path.arc[i - 1]), 0, 1);
      const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
      const x = lerp(a[0], b[0], f) - dy / len * walker.lateral, y = lerp(a[1], b[1], f) + dx / len * walker.lateral, z = lerp(a[2], b[2], f) + CURB_HEIGHT;
      const distance = Math.hypot(x - cam.x, -y - cam.z), visible = distance < AMBIENT_VISIBLE_M;
      if (walker.attached !== visible) {
        // hidden people leave the scene graph: three.js would still update the transforms of all their ~27 parts
        // every frame (19k nodes for 700 people, ~2.5 ms per frame)
        if (visible) this.walkerGroup.add(actor.group); else this.walkerGroup.remove(actor.group);
        walker.attached = visible;
      }
      actor.group.visible = visible;
      if (!visible) continue;
      const shadow = distance < 35;   // people further away cast no sun shadow (four shadow draws each)
      if (walker.shadow !== shadow) {
        walker.shadow = shadow;
        if (!walker.casters) { walker.casters = []; actor.group.traverse((o) => { if (o.isMesh && o.castShadow) walker.casters.push(o); }); }
        for (const mesh of walker.casters) mesh.castShadow = shadow;
      }
      actor.group.position.copy(toV3(x, y, z));
      actor.group.rotation.set(0, Math.atan2(dy, dx) + heading, 0);
      const step = walker.lastS === null ? 0 : Math.abs(s - walker.lastS);
      walker.lastS = s;
      animateWalk(actor, Math.min(step, 0.5));
    }
  }

  actorFor(agent) {
    let actor = this.actors.get(agent.slot);
    if (actor && actor.kind === agent.type && actor.ctrl === agent.ctrl) return actor;
    if (actor) this.scene3d.remove(actor.group);
    actor = agent.type === PEDESTRIAN ? makePedestrian(agent.slot) : agent.type === CYCLIST ? makeCyclist(agent, agent.slot) : makeVehicle(agent, this.actorColor(agent));
    actor.kind = agent.type; actor.ctrl = agent.ctrl; actor.pitch = 0; actor.lastPos = null;
    actor.group.name = actor.group.name || "actors";
    this.scene3d.add(actor.group);
    this.actors.set(agent.slot, actor);
    return actor;
  }

  updateActors(a, b, t, dtSeconds) {
    const prevBySlot = new Map(a.agents.map((agent) => [agent.slot, agent]));
    const seen = new Set();
    const focusSlot = this.focusSlot(b);
    let focusPose = null;
    const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 120);
    for (const agentB of b.agents) {
      const agentA = prevBySlot.get(agentB.slot) || agentB;
      const actor = this.actorFor(agentB);
      seen.add(agentB.slot);
      const jumped = Math.hypot(agentB.x - agentA.x, agentB.y - agentA.y) > 25;
      // While you drive in-browser, your car is drawn at the engine's latest time plus real time; draw the other
      // cars on the same clock (one step extrapolated) instead of one 0.3 s step behind it.
      const s = jumped ? 1 : clamp(t, 0, 3);
      let pose = interpolatePose(agentA, agentB, s, Math.max(b.t - a.t, 1e-3));
      const live = agentB.ctrl === "manual" ? this.source.manualPose?.() : null;
      if (live) pose = { x: live.x, y: live.y, z: live.z, h: live.h, v: Math.abs(live.v) };
      actor.group.visible = !agentB.removed && agentB.x < 1e5;
      actor.group.position.copy(toV3(pose.x, pose.y, pose.z));
      const moved = Math.hypot(agentB.x - agentA.x, agentB.y - agentA.y);
      const targetPitch = moved > 0.3 && !jumped ? Math.atan2(agentB.z - agentA.z, moved) : actor.pitch;
      actor.pitch = lerp(actor.pitch, clamp(targetPitch, -0.18, 0.18), 1 - Math.exp(-dtSeconds * 2));
      actor.group.rotation.set(0, pose.h, 0);
      actor.group.rotateZ(actor.pitch);
      if (live) {
        // suspension feel: the body pitches under braking / acceleration and rolls out of the turn (spring-damper)
        const body = actor.suspension || (actor.suspension = { pitch: 0, pitchRate: 0, roll: 0, rollRate: 0 });
        const spring = (angle, rate, target) => { const acc = 80 * (target - angle) - 2 * 0.45 * 9 * rate; return [angle + (rate + acc * dtSeconds) * dtSeconds, rate + acc * dtSeconds]; };
        [body.pitch, body.pitchRate] = spring(body.pitch, body.pitchRate, clamp((live.ax || 0) * 0.006, -0.05, 0.04));
        [body.roll, body.rollRate] = spring(body.roll, body.rollRate, clamp((live.ay || 0) * 0.011, -0.07, 0.07));
        actor.group.rotateZ(body.pitch);
        actor.group.rotateX(body.roll);
      }
      actor.spin += (pose.v * dtSeconds) / (actor.radius || 0.34);
      actor.lastSpeed = Math.abs(pose.v);
      for (const wheel of actor.wheels) {
        wheel.pivot.rotation.y = wheel.front ? (live ? live.st : lerp(agentA.st, agentB.st, s)) : 0;
        wheel.spinner.rotation.z = -actor.spin;
      }
      if (actor.brakeMat) actor.brakeMat.emissiveIntensity = agentB.a < -0.6 || agentB.v < 0.1 ? 2.6 : (LOOK?.preset?.night > 0.5 ? 1.1 : 0.2);
      animateWalk(actor, Math.abs(pose.v) * dtSeconds);
      const flagged = agentB.col || agentB.off;
      actor.paint.emissive.set(flagged ? (agentB.col ? 0xff0000 : 0xff8800) : 0x000000);
      actor.paint.emissiveIntensity = flagged ? 0.15 + 0.35 * pulse : 0;
      if (agentB.slot === focusSlot) {
        focusPose = { ...pose, agent: agentB };
        if (this.cameraMode === "driver") actor.group.visible = false;
      }
    }
    for (const [slot, actor] of this.actors) if (!seen.has(slot)) { this.scene3d.remove(actor.group); this.actors.delete(slot); }
    (this.wheelInstances ||= new WheelInstances(this.scene3d)).update(this.actors.values(), this.camera);
    return focusPose;
  }

  focusSlot(frame) {
    if (this.followManual && frame.manual) return frame.manual.slot;
    return frame.focus ? frame.focus.slot : 0;
  }

  updateLights(frame) {
    if (!this.lamps) return;
    for (const { id, lampSet } of this.lamps) {
      const state = frame.lights[id] ?? 0;
      for (const [lampState, mat] of Object.entries(lampSet)) {
        const on = Number(lampState) === state;
        mat.color.set(on ? LIGHT_COLORS[lampState] : 0x222222);
        mat.emissive.set(on ? LIGHT_COLORS[lampState] : 0x000000);
      }
    }
  }

  updateGoals(frame) {
    this.goalGroup.clear();
    const focus = frame.focus;
    const agent = frame.agents.find((candidate) => candidate.slot === focus.slot);
    if (!agent || this.followManual || !this.showObs) return;
    focus.goals.forEach(([gx, gy], i) => {
      const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 10, 20, 1, true), new THREE.MeshBasicMaterial({ color: COLORS.obsGoal, transparent: true, opacity: i === 0 ? 0.3 : 0.12, side: THREE.DoubleSide, depthWrite: false }));
      beam.position.copy(toV3(gx, gy, agent.z + 5));
      this.goalGroup.add(beam);
    });
  }

  updateObservationOverlay(frame) {
    this.overlay.clear();
    if (!this.showObs || this.followManual) return;
    const obs = frame.focus.obs;
    const agent = frame.agents.find((candidate) => candidate.slot === frame.focus.slot);
    if (!obs || !agent) return;
    const c = Math.cos(agent.h), s = Math.sin(agent.h), z = agent.z + OVERLAY_LIFT;
    const world = (x, y) => toV3(agent.x + c * x - s * y, agent.y + s * x + c * y, z);
    const segments = (rows, color) => {
      const points = [];
      for (const [x, y, half, dx, dy] of rows) points.push(world(x - dx * half, y - dy * half), world(x + dx * half, y + dy * half));
      if (!points.length) return;
      this.overlay.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(points), new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 })));
    };
    segments(obs.lanes, COLORS.obsLane);
    segments(obs.boundaries, COLORS.obsBoundary);
    const boxes = [];
    for (const [x, y, l, w, h] of obs.partners) {
      const hc = Math.cos(h), hs = Math.sin(h);
      const corner = (u, v) => world(x + hc * u - hs * v, y + hs * u + hc * v);
      const k = [corner(l / 2, w / 2), corner(l / 2, -w / 2), corner(-l / 2, -w / 2), corner(-l / 2, w / 2)];
      boxes.push(k[0], k[1], k[1], k[2], k[2], k[3], k[3], k[0], k[0], k[2]);
    }
    if (boxes.length) this.overlay.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(boxes), new THREE.LineBasicMaterial({ color: COLORS.obsPartner, depthTest: false })));
    for (const [x1, y1, x2, y2, type, state] of obs.traffic) {
      const color = LIGHT_COLORS[state] || 0xffffff;
      this.overlay.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([world(x1, y1), world(x2, y2)]), new THREE.LineBasicMaterial({ color, depthTest: false })));
    }
    const goalPts = [];
    for (const [x, y] of obs.goals) goalPts.push(world(x - 1.5, y), world(x + 1.5, y), world(x, y - 1.5), world(x, y + 1.5));
    if (goalPts.length) this.overlay.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(goalPts), new THREE.LineBasicMaterial({ color: COLORS.obsGoal, depthTest: false })));
    this.overlay.renderOrder = 10;
    this.overlay.children.forEach((child) => (child.renderOrder = 10));
  }

  // ---------------------------------------------------------------- HUD
  // fleet statistics of the policy cars: how the policy is doing, and how often sim3d helps it out
  updateFleet(frame) {
    const f = (this.fleet ||= { km: 0, t: frame.t, col: 0, off: 0, goals: 0, prev: new Map(), shown: -1 });
    if (frame.reset || frame.t < f.t) Object.assign(f, { km: 0, t: frame.t, col: 0, off: 0, goals: 0, prev: new Map() });
    const dt = Math.max(0, frame.t - f.t);
    f.t = frame.t;
    let n = 0, moving = 0, speed = 0;
    for (const a of frame.agents) {
      if (a.ctrl !== "policy") continue;
      n++; speed += Math.abs(a.v); if (Math.abs(a.v) > 0.3) moving++;
      f.km += Math.abs(a.v) * dt / 1000;
      const p = f.prev.get(a.slot) || {};
      if (a.col && !p.col) f.col++;
      if (a.off && !p.off) f.off++;
      if (a.goal && !p.goal) f.goals++;
      f.prev.set(a.slot, { col: a.col, off: a.off, goal: a.goal });
    }
    if (performance.now() - f.shown < 500 || !n) return;
    f.shown = performance.now();
    const src = this.source || {}, per100 = (k) => (f.km > 0.5 ? (100 * k / f.km).toFixed(1) : "–");
    document.getElementById("fleetKv").innerHTML = [
      ["moving", `${moving} / ${n} · ${(3.6 * speed / n).toFixed(0)} km/h`], ["driven", `${f.km.toFixed(1)} km · ${f.goals} goals`],
      ["per 100 km", `${per100(f.col)} col · ${per100(f.off)} off-road`],
      ["assists", `${src.recoverDone || 0} rec · ${src.passCount || 0} pass · ${src.respawnCount || 0} resp.`],
    ].map(([k, v]) => `<span class="k">${k}</span><span class="v">${v}</span>`).join("");
  }

  updateHud(frame) {
    this.updateFleet(frame);
    document.getElementById("simTime").textContent = `${frame.t.toFixed(1)} s`;
    document.getElementById("simStep").textContent = frame.speed_factor && frame.speed_factor !== 1 ? `${frame.step} · ${frame.speed_factor}×` : String(frame.step);
    const slot = this.focusSlot(frame);
    const agent = frame.agents.find((candidate) => candidate.slot === slot);
    const manual = this.followManual && frame.manual;
    document.getElementById("focusTitle").textContent = manual ? "Manual car" : `Policy agent #${frame.focus.agent}`;
    document.getElementById("ctrlBadge").textContent = manual ? (frame.manual.reverse ? "manual · R" : "manual") : "policy";
    if (!agent) return;
    document.getElementById("speed").innerHTML = `${(agent.v * 3.6).toFixed(0)}<small>km/h</small>`;
    document.getElementById("focusKv").innerHTML = [
      ["accel", `${agent.a.toFixed(2)} m/s²`], ["steering", `${(agent.st * 57.2958).toFixed(1)}°`], ["size", `${agent.l.toFixed(1)} × ${agent.w.toFixed(1)} m`],
    ].map(([k, v]) => `<span class="k">${k}</span><span class="v">${v}</span>`).join("");
    const flags = [["collision", agent.col], ["offroad", agent.off], ["red light", agent.red], ["stopped", agent.stopped]];
    document.getElementById("flags").innerHTML = flags.map(([k, on]) => `<span class="${on ? "on" : ""}">${k}</span>`).join("") +
      `<span class="goal ${agent.goal ? "on" : ""}">goal</span>`;
    const policySection = document.getElementById("policySection");
    policySection.classList.toggle("hidden", !!manual);
    if (manual) return;
    const focus = frame.focus;
    const grid = this.info.action_grid;
    const gridEl = document.getElementById("probGrid");
    if (focus.probs && grid) {
      const nLat = grid.lat.length;
      gridEl.style.gridTemplateColumns = `48px repeat(${nLat}, 1fr)`;
      let html = `<span class="lab"></span>` + grid.lat.map((v) => `<span class="lab">lat ${v > 0 ? "+" : ""}${v}</span>`).join("");
      grid.long.forEach((longValue, li) => {
        html += `<span class="lab">${longValue > 0 ? "+" : ""}${longValue}</span>`;
        for (let lj = 0; lj < nLat; lj++) {
          const k = li * nLat + lj, p = focus.probs[k] || 0;
          html += `<span class="cell ${k === focus.action ? "chosen" : ""}" style="background: rgba(255,159,28,${(0.08 + 0.92 * Math.sqrt(p)).toFixed(3)})">${(100 * p).toFixed(0)}</span>`;
        }
      });
      gridEl.innerHTML = html;
    } else {
      gridEl.innerHTML = `<span class="muted">continuous policy</span>`;
    }
    const rows = [["value V(s)", focus.value?.toFixed(3)], ["env action", (focus.env_action || []).map((v) => v.toFixed(2)).join(", ")]];
    if (focus.obs) rows.push(["seen", `${focus.obs.counts[0]} lanes · ${focus.obs.counts[2]} cars`]);
    if (frame.step_ms !== undefined) rows.push(["step cost", `${frame.step_ms} ms`]);
    document.getElementById("policyKv").innerHTML = rows.map(([k, v]) => `<span class="k">${k}</span><span class="v">${v ?? "–"}</span>`).join("");
  }

  // ---------------------------------------------------------------- camera
  updateCamera(focusPose, dtSeconds) {
    if (!focusPose) return;
    if (this.viewTarget && this.cameraMode === "orbit") focusPose = { ...focusPose, ...this.viewTarget };   // a landmark tour stop
    const target = toV3(focusPose.x, focusPose.y, focusPose.z);
    const forward = new THREE.Vector3(Math.cos(focusPose.h), 0, -Math.sin(focusPose.h));
    const smooth = 1 - Math.exp(-dtSeconds * 4);
    this.camera.up.set(0, 1, 0);
    if (this.cameraMode === "cinema" && this.cinemaCamera(dtSeconds)) {
      const target = this.cinema.focus || this.camera.position;
      const shadowCenter = this.snapToShadowTexels(target);
      this.sun.position.copy(shadowCenter).addScaledVector(this.sunDirection, 200);
      this.sun.target.position.copy(shadowCenter);
      this.look.follow(this.camera.position);
      return;
    }
    if (this.cameraMode === "chase") {
      if (this.chaseYaw === undefined || this.chasePos === null) this.chaseYaw = focusPose.h;
      this.chasePos = true;
      this.chaseYaw = lerpAngle(this.chaseYaw, focusPose.h, 1 - Math.exp(-dtSeconds * 3));
      const along = new THREE.Vector3(Math.cos(this.chaseYaw), 0, -Math.sin(this.chaseYaw));
      const back = 8.5 + Math.min(Math.abs(focusPose.v), 25) * 0.2;
      this.camera.position.copy(target).addScaledVector(along, -back).add(new THREE.Vector3(0, 3.0, 0));
      if (this.manualDrive && this.followManual) {
        // driving: a wider view as speed builds, and a short shake on impacts
        const fov = 55 + clamp(Math.abs(focusPose.v) - 8, 0, 25) * 0.45;
        if (Math.abs(this.camera.fov - fov) > 0.05) { this.camera.fov += (fov - this.camera.fov) * (1 - Math.exp(-dtSeconds * 2)); this.camera.updateProjectionMatrix(); }
        if (this.shake > 0.01) {
          const t = performance.now() / 1000, amp = this.shake * 0.35;
          this.camera.position.add(new THREE.Vector3(Math.sin(t * 61) * amp, Math.sin(t * 47 + 1) * amp * 0.6, Math.sin(t * 53 + 2) * amp));
          this.shake *= Math.exp(-dtSeconds * 6);
        }
      } else if (this.camera.fov !== 55) { this.camera.fov = 55; this.camera.updateProjectionMatrix(); }
      this.lookTarget = target.clone().addScaledVector(along, 8).add(new THREE.Vector3(0, 1.0, 0));
      this.camera.lookAt(this.lookTarget);
    } else if (this.cameraMode === "driver") {
      const eye = target.clone().addScaledVector(forward, 0.3).add(new THREE.Vector3(0, 1.25, 0));
      this.camera.position.copy(eye);
      this.camera.lookAt(eye.clone().addScaledVector(forward, 20).add(new THREE.Vector3(0, -0.6, 0)));
    } else if (this.cameraMode === "orbit") {
      const { yaw, pitch, radius } = this.orbit;
      const offset = new THREE.Vector3(Math.cos(pitch) * Math.cos(yaw), Math.sin(pitch), Math.cos(pitch) * Math.sin(yaw)).multiplyScalar(radius);
      this.camera.position.copy(target).add(offset);
      this.lookTarget = target.clone();
      this.camera.lookAt(target);
    } else if (this.cameraMode === "top") {
      this.camera.position.set(target.x + this.orbit.panX, target.y + this.orbit.radius * 3, target.z + this.orbit.panZ + 0.01);
      this.camera.lookAt(target.x + this.orbit.panX, target.y, target.z + this.orbit.panZ);
    }
    this.avoidOcclusion(target, dtSeconds);
    const shadowCenter = this.snapToShadowTexels(target);
    this.sun.position.copy(shadowCenter).addScaledVector(this.sunDirection, 200);
    this.sun.target.position.copy(shadowCenter);
    this.look.follow(this.camera.position);
    this.focusRing.position.copy(target).add(new THREE.Vector3(0, 0.06, 0));
    this.focusRing.visible = this.cameraMode !== "driver";
  }

  // The bigger photo where the GPU takes 8k textures (desktop), else the 4k one.
  loadOrtho(ortho) {
    ORTHO.weight.value = 0;
    if (!ortho || !ortho.files || !this.source.url) return;
    const mobile = /Mobi|Android/i.test(navigator.userAgent);
    const sizes = Object.keys(ortho.files).map(Number).sort((a, b) => b - a);
    const size = sizes.find((s) => s <= this.renderer.capabilities.maxTextureSize && !(mobile && s > 4096)) || sizes[sizes.length - 1];
    ORTHO.rect.value.set(ortho.x0, ortho.y0, ortho.x1, ortho.y1);
    new THREE.TextureLoader().load(this.source.url(ortho.files[String(size)]), (texture) => {
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      ORTHO.map.value = texture;
      ORTHO.weight.value = this.showOrtho === false ? 0 : 1;
      this.orthoLoaded = true;
    });
    this.hasOrtho = true;
  }

  snapToShadowTexels(point) {
    if (!this.shadowBasis) {
      const forward = this.sunDirection.clone().negate();
      const up = Math.abs(forward.y) > 0.99 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
      this.shadowBasis = new THREE.Matrix4().lookAt(new THREE.Vector3(), forward, up);
      this.shadowBasisInverse = this.shadowBasis.clone().invert();
      const camera = this.sun.shadow.camera;
      this.shadowTexel = (camera.right - camera.left) / this.sun.shadow.mapSize.x;
    }
    const local = point.clone().applyMatrix4(this.shadowBasisInverse);
    local.x = Math.round(local.x / this.shadowTexel) * this.shadowTexel;
    local.y = Math.round(local.y / this.shadowTexel) * this.shadowTexel;
    return local.applyMatrix4(this.shadowBasis);
  }

  // Pull the camera in front of buildings that hide the focus car. Rays go to the car body and the roof line;
  // the camera moves in quickly and eases back out, so a ray grazing an eave cannot make it pop in and out.
  avoidOcclusion(target, dtSeconds = 1 / 30) {
    const reset = () => { this.occlusionFraction = 1; this.occlusionFresh = true; };
    if (!this.occluders || !this.showCity || this.cameraMode === "driver" || this.cameraMode === "top" || this.viewTarget) return reset();
    if (this.occlusionMode !== this.cameraMode || !this.chaseInitialized) { this.occlusionMode = this.cameraMode; reset(); }
    this.chaseInitialized = true;
    const anchor = target.clone().add(new THREE.Vector3(0, 1.5, 0));
    const offset = this.camera.position.clone().sub(anchor);
    const length = offset.length();
    if (length < 1e-3) return;
    this.raycaster = this.raycaster || new THREE.Raycaster();
    let fraction = 1;
    for (const height of [0.5, 1.5]) {
      const origin = target.clone().add(new THREE.Vector3(0, height, 0));
      const toCamera = this.camera.position.clone().sub(origin);
      const distance = toCamera.length();
      this.raycaster.set(origin, toCamera.divideScalar(distance));
      this.raycaster.far = distance;
      const hit = this.raycaster.intersectObject(this.occluders, true)[0];
      if (hit) fraction = Math.min(fraction, Math.max(1.0, hit.distance - 0.8) / distance);
    }
    const current = this.occlusionFraction ?? 1;
    const rate = fraction < current ? 12 : 2;  // in fast, out slowly
    // A new shot (first frame, camera switch) starts at the right distance instead of easing out of a wall.
    this.occlusionFraction = this.occlusionFresh ? fraction : current + (fraction - current) * (1 - Math.exp(-dtSeconds * rate));
    this.occlusionFresh = false;
    if (this.occlusionFraction > 0.999) return;
    this.camera.position.copy(anchor).addScaledVector(offset, this.occlusionFraction);
    this.camera.lookAt(this.lookTarget || target);
  }

  resize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
    this.look?.resize();
  }

  // ---------------------------------------------------------------- input
  bindInput() {
    const canvas = this.renderer.domElement;
    let dragging = null;
    // two fingers pinch to zoom (phones and tablets have no wheel); one finger or the mouse drags the view
    const touches = new Map();
    let pinch = 0;
    const spread = () => { const [a, b] = [...touches.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    canvas.addEventListener("pointerdown", (e) => {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) { pinch = spread(); dragging = null; }
      else dragging = { x: e.clientX, y: e.clientY, button: e.button };
      try { canvas.setPointerCapture(e.pointerId); } catch (error) { /* pointer already gone */ }
      canvas.focus();
    });
    const lift = (e) => { touches.delete(e.pointerId); dragging = null; pinch = 0; };
    canvas.addEventListener("pointerup", lift);
    canvas.addEventListener("pointercancel", lift);
    canvas.addEventListener("pointermove", (e) => {
      if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2 && pinch > 0) {
        const now = spread();
        if (now > 0) this.orbit.radius = clamp(this.orbit.radius * pinch / now, 5, 400);
        pinch = now;
        return;
      }
      if (!dragging) return;
      const dx = e.clientX - dragging.x, dy = e.clientY - dragging.y;
      dragging.x = e.clientX; dragging.y = e.clientY;
      if (this.cameraMode === "top" || dragging.button === 2) { this.orbit.panX -= dx * 0.08 * this.orbit.radius / 30; this.orbit.panZ -= dy * 0.08 * this.orbit.radius / 30; return; }
      if (this.cameraMode !== "orbit") this.setCamera("orbit");
      this.orbit.yaw += dx * 0.006; this.orbit.pitch = clamp(this.orbit.pitch + dy * 0.005, 0.05, 1.5);
    });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener("wheel", (e) => { e.preventDefault(); this.orbit.radius = clamp(this.orbit.radius * Math.exp(e.deltaY * 0.001), 5, 400); }, { passive: false });
    window.addEventListener("keydown", (e) => this.onKey(e, true));
    window.addEventListener("keyup", (e) => this.onKey(e, false));
    // on-screen buttons (phones and tablets have no keyboard): the toolbar presses keys, the drive pad holds them
    const press = (key, down) => this.onKey({ key, preventDefault() {} }, down);
    for (const button of document.querySelectorAll("#toolbar button")) button.addEventListener("click", () => { press(button.dataset.key, true); press(button.dataset.key, false); });
    for (const button of document.querySelectorAll("#drivepad button")) {
      const hold = (down) => (e) => { e.preventDefault(); press(button.dataset.hold, down); button.classList.toggle("held", down); };
      button.addEventListener("pointerdown", hold(true));
      for (const type of ["pointerup", "pointercancel", "pointerleave"]) button.addEventListener(type, hold(false));
    }
  }

  // Trees: full crowns (trunk, core, leaf cards) within ~130 m of the camera, one blob per tree beyond.
  updateTreeLod() {
    const cam = this.camera.position, nearM = this.look?.quality === "low" ? 70 : 130;
    for (const tile of this.treeTiles || []) {
      const near = Math.hypot(tile.x - cam.x, -tile.y - cam.z) < nearM + 75;   // tile centre to camera, tiles are 150 m
      if (near === tile.isNear) continue;
      tile.isNear = near;
      for (const mesh of tile.near) mesh.visible = near;
      tile.far.visible = !near;
    }
  }

  // Objects left out of the ambient-occlusion pass (see Look.buildComposer); returns what it hid.
  hideForAo() {
    const hidden = [];
    const hide = (object) => { if (object?.visible) { object.visible = false; hidden.push(object); } };
    for (const actor of this.actors.values()) hide(actor.group);
    hide(this.walkerGroup);
    for (const pool of this.wheelInstances?.pools.values() || []) { hide(pool.dark); hide(pool.faces); }
    for (const tile of this.treeTiles || []) hide(tile.cards);   // leaf cards: the crown cores still occlude
    return hidden;
  }

  // ------------------------------------------------------------------ cinema camera (C / 5)
  // A self-running camera for showing the simulator: every 9-14 s it cuts (with a short fade) to a new shot:
  // a low chase behind a moving car, a tripod at the roadside that pans as a car passes, a drone orbiting a
  // landmark, a high flyover along a street, or the train from beside the tracks while it runs.
  movingActors() {
    const out = [];
    for (const [slot, actor] of this.actors) if (actor.group.visible && actor.wheels.length && (actor.lastSpeed || 0) > 3) out.push(actor);
    return out;
  }

  newCinemaShot() {
    const kinds = ["chase", "tripod", "drone", "flyover", "chase", "tripod"];
    if (this.train?.moving && this.train.cars[0].visible) kinds.push("train", "train");
    const previous = this.cinema?.kind;
    for (let attempt = 0; attempt < 12; attempt++) {
      const kind = kinds[Math.floor(Math.random() * kinds.length)];
      if (kind === previous && attempt < 6) continue;
      const shot = { kind, start: this.sceneryTime || 0, length: 9 + Math.random() * 5 };
      const movers = this.movingActors(), actor = movers[Math.floor(Math.random() * movers.length)];
      if ((kind === "chase" || kind === "tripod") && !actor) continue;
      if (kind === "chase") Object.assign(shot, { actor, side: Math.random() < 0.5 ? -1 : 1, height: 1.1 + Math.random() * 1.4, back: 6 + Math.random() * 4 });
      if (kind === "tripod") {
        // stand 4-6 s ahead of the car, beside its path, where the view to the car is not blocked by a building
        const p = actor.group.position, yaw = actor.group.rotation.y, ahead = Math.max(actor.lastSpeed, 6) * (4 + Math.random() * 2);
        const fx = Math.cos(yaw), fz = -Math.sin(yaw);
        let spot = null;
        for (const side of [1, -1]) for (const off of [6.5, 9, 5]) {
          const c = new THREE.Vector3(p.x + fx * ahead - fz * side * off, p.y + 1.5, p.z + fz * ahead + fx * side * off);
          this.raycaster = this.raycaster || new THREE.Raycaster();
          const to = p.clone().add(new THREE.Vector3(0, 1, 0)).sub(c), d = to.length();
          this.raycaster.set(c, to.divideScalar(d)); this.raycaster.far = d;
          if (!spot && this.occluders && !this.raycaster.intersectObject(this.occluders, true).length) spot = c;
        }
        if (!spot) continue;
        Object.assign(shot, { actor, spot, length: 7 + Math.random() * 3 });
      }
      if (kind === "drone") {
        const pois = (this.pois || []).filter((q) => q.kind !== "museum");
        const poi = pois.length && Math.random() < 0.6 ? pois[Math.floor(Math.random() * pois.length)] : null;
        const centre = poi ? toV3(poi.x, poi.y, 0) : (actor ? actor.group.position.clone() : this.camera.position.clone().setY(0));
        Object.assign(shot, { centre, radius: poi?.kind === "castle" ? 190 : 70 + Math.random() * 60, height: 30 + Math.random() * 40, yaw: Math.random() * 6.28, spin: (Math.random() < 0.5 ? -1 : 1) * (0.05 + Math.random() * 0.04), name: poi?.name });
      }
      if (kind === "flyover") {
        const lanes = this.sceneData.lanes.filter((l) => l.pts.length >= 2);
        const lane = lanes[Math.floor(Math.random() * lanes.length)], [x0, y0] = lane.pts[0], [x1, y1] = lane.pts[lane.pts.length - 1];
        const yaw = Math.atan2(y1 - y0, x1 - x0);
        Object.assign(shot, { origin: toV3(x0 - Math.cos(yaw) * 60, y0 - Math.sin(yaw) * 60, 0), dir: new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw)), height: 45 + Math.random() * 30, speed: 9 + Math.random() * 6 });
      }
      if (kind === "train") Object.assign(shot, { side: Math.random() < 0.5 ? -1 : 1 });
      this.cinema = shot;
      const fade = document.getElementById("cinemaFade");
      if (fade) { fade.style.transition = "none"; fade.style.opacity = "1"; requestAnimationFrame(() => { fade.style.transition = "opacity 0.6s"; fade.style.opacity = "0"; }); }
      if (shot.name) showToast(shot.name);
      return;
    }
    this.cinema = { kind: "drone", start: this.sceneryTime || 0, length: 10, centre: this.camera.position.clone().setY(0), radius: 90, height: 45, yaw: 0, spin: 0.06 };
  }

  // positions the camera for the current shot; false when there is nothing to show (falls back to chase)
  cinemaCamera(dt) {
    const now = this.sceneryTime || 0;
    if (!this.cinema || now - this.cinema.start > this.cinema.length || (this.cinema.actor && !this.cinema.actor.group.visible)) this.newCinemaShot();
    const shot = this.cinema, t = now - shot.start, cam = this.camera;
    if (cam.fov !== (shot.kind === "drone" || shot.kind === "flyover" ? 50 : 42)) { cam.fov = shot.kind === "drone" || shot.kind === "flyover" ? 50 : 42; cam.updateProjectionMatrix(); }
    if (shot.kind === "chase") {
      const p = shot.actor.group.position, yaw = shot.actor.group.rotation.y;
      const along = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw)), across = new THREE.Vector3(along.z, 0, -along.x);
      const want = p.clone().addScaledVector(along, -shot.back).addScaledVector(across, shot.side * 1.6).add(new THREE.Vector3(0, shot.height, 0));
      shot.pos = shot.pos ? shot.pos.lerp(want, 1 - Math.exp(-dt * 3)) : want;
      cam.position.copy(shot.pos);
      cam.lookAt(p.clone().addScaledVector(along, 6).add(new THREE.Vector3(0, 0.9, 0)));
      this.avoidOcclusion(p, dt);   // never behind a wall
      shot.focus = p;
    } else if (shot.kind === "tripod") {
      const p = shot.actor.group.position;
      cam.position.copy(shot.spot);
      shot.look = shot.look ? shot.look.lerp(p.clone().add(new THREE.Vector3(0, 0.8, 0)), 1 - Math.exp(-dt * 5)) : p.clone();
      cam.lookAt(shot.look);
      shot.focus = shot.spot;
    } else if (shot.kind === "drone") {
      const yaw = shot.yaw + shot.spin * t;
      cam.position.set(shot.centre.x + Math.cos(yaw) * shot.radius, shot.height, shot.centre.z + Math.sin(yaw) * shot.radius);
      cam.lookAt(shot.centre.x, 4, shot.centre.z);
      shot.focus = shot.centre;
    } else if (shot.kind === "flyover") {
      const p = shot.origin.clone().addScaledVector(shot.dir, shot.speed * t);
      cam.position.set(p.x, shot.height, p.z);
      cam.lookAt(p.x + shot.dir.x * 70, 0, p.z + shot.dir.z * 70);
      shot.focus = p;
    } else if (shot.kind === "train") {
      const car = this.train?.cars[1];
      if (!car?.visible) { this.newCinemaShot(); return this.cinemaCamera(dt); }
      const yaw = car.rotation.y, across = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
      if (!shot.spot) shot.spot = car.position.clone().addScaledVector(across, shot.side * 14).add(new THREE.Vector3(0, 2.2, 0)).addScaledVector(new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw)), 35);
      cam.position.copy(shot.spot);
      cam.lookAt(car.position.clone().add(new THREE.Vector3(0, 2, 0)));
      shot.focus = shot.spot;
    }
    return true;
  }

  // Landmark tour (L): orbit the station, the churches, the town hall and the fortress in turn, then back.
  nextTourStop() {
    const pois = (this.pois || []).filter((p) => ["station", "church", "townhall", "castle", "museum"].includes(p.kind));
    if (!pois.length) { showToast("no landmarks in this map"); return; }
    this.tourIndex = ((this.tourIndex ?? -1) + 1) % (pois.length + 1);
    if (this.tourIndex === pois.length) { this.setCamera("chase"); showToast("tour end: back to the car"); return; }
    const poi = pois[this.tourIndex], radius = { castle: 230, station: 130, townhall: 90 }[poi.kind] || 75;
    this.setCamera("orbit");
    this.viewTarget = { x: poi.x, y: poi.y, z: (this.sceneData?.z_ground ?? 0) + 6 };
    Object.assign(this.orbit, { radius, pitch: poi.kind === "castle" ? 0.5 : 0.35 });
    showToast(`${this.tourIndex + 1}/${pois.length}: ${poi.name}`);
  }

  setCamera(mode) { this.viewTarget = null; this.cinema = null; document.body.classList.toggle("cinema", mode === "cinema"); this.cameraMode = mode; this.chasePos = null; if (mode !== "top") { this.orbit.panX = 0; this.orbit.panZ = 0; } showToast(`camera: ${mode}`); }

  async onKey(e, down) {
    const key = e.key.toLowerCase();
    const driveKeys = ["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright"];
    if (this.manualDrive && driveKeys.includes(key)) { e.preventDefault(); down ? this.keys.add(key) : this.keys.delete(key); return; }
    if (!down) return;
    const live = this.source.mode === "live";
    if (key === "c") this.setCamera(this.cameraModes[(this.cameraModes.indexOf(this.cameraMode) + 1) % this.cameraModes.length]);
    else if (["1", "2", "3", "4", "5"].includes(key)) this.setCamera(this.cameraModes[Number(key) - 1]);
    else if (key === "o") { this.showObs = !this.showObs; this.lastHudFrame = null; showToast(this.showObs ? "observation overlay on: cyan lanes · magenta boundaries · yellow cars · green goals" : "observation overlay off"); }
    else if (key === "h") { this.showHelp = !this.showHelp; this.renderHelp(); }
    else if (key === "i") { this.showDetails = !this.showDetails; document.body.classList.toggle("simple", !this.showDetails); showToast(this.showDetails ? "details on" : "details off"); }
    else if (key === "l") this.nextTourStop();
    else if (key === "t") showToast(`time of day: ${this.look.cycleTimeOfDay()}`);
    else if (key === "v") showToast(`weather: ${this.look.cycleWeather()}`);
    else if (key === "y" && this.hasOrtho) { this.showOrtho = !(this.showOrtho ?? true); ORTHO.weight.value = this.showOrtho ? 1 : 0; showToast(this.showOrtho ? "aerial photo on" : "aerial photo off (procedural)"); }
    else if (key === "k") { this.soundOn = !(this.soundOn ?? true); this.sound?.setEnabled(this.soundOn); showToast(this.soundOn ? "sound on" : "sound off"); }
    else if (key === "q" && !this.manualDrive) showToast(`graphics: ${this.look.cycleQuality()}`);
    else if (key === "g") { this.showCity = !this.showCity; this.cityGroup.visible = this.showCity; if (this.walkerGroup) this.walkerGroup.visible = this.showCity; showToast(this.showCity ? "city on" : "city off (roads only)"); }
    else if (key === "tab") {
      e.preventDefault();
      this.followManual = false;
      const n = this.info.num_agents, current = (this.curr?.focus?.agent ?? 0);
      const next = ((current + (e.shiftKey ? -1 : 1)) % n + n) % n;
      if (live) await this.source.control({ cmd: "focus", value: next });
      else showToast("replays follow the agent chosen at record time (--focus)");
    } else if (key === " ") {
      e.preventDefault();
      if (live) await this.source.control({ cmd: "toggle_pause" });
      else { this.replayPlaying = !this.replayPlaying; this.updatePlayButton(); }
    } else if (key === "n" && live) await this.source.control({ cmd: "step" });
    else if ((key === "arrowright" || key === "arrowleft") && !live) { this.replayPlaying = false; this.replayTime = clamp(Math.round(this.replayTime) + (key === "arrowright" ? 1 : -1), 0, this.source.frames.length - 1); this.updatePlayButton(); }
    else if (key === "+" || key === "=" || key === "-" || key === "_") {
      if (live) { const factor = (this.curr?.speed_factor || 1) * (key === "-" || key === "_" ? 0.5 : 2); await this.source.control({ cmd: "speed", value: factor }); showToast(`speed ${clamp(factor, 0.1, 16)}×`); }
      else this.cycleReplaySpeed();
    } else if (key === "r" && live) { await this.source.control({ cmd: "reset", value: "next" }); }
    else if (key === "m" && live && this.info.manual) {
      this.manualDrive = !this.manualDrive; this.followManual = this.manualDrive;
      if (this.manualDrive && !this.sound) { this.sound = new DriveSound(); this.sound.setEnabled(this.soundOn ?? true); }
      document.getElementById("manualhint").style.display = this.manualDrive ? "block" : "none";
      document.body.classList.toggle("driving", this.manualDrive);
      // your car joins the traffic in a free gap near the camera when you take the wheel, and leaves it when you
      // stop driving (a parked car in a lane makes the traffic swing into the oncoming lane)
      if (this.manualDrive) await this.source.control({ cmd: "take_manual" });
      else { this.keys.clear(); this.manualState = { throttle: 0, brake: 0, steer: 0, reverse: false }; await this.source.control({ manual: this.manualState, cmd: "park_manual" }); }
      showToast(this.manualDrive ? "manual drive: you are the red car" : "manual drive off: your car left the road");
    } else if (key === "x" && this.manualDrive) { this.manualState.reverse = !this.manualState.reverse; showToast(this.manualState.reverse ? "reverse gear" : "drive gear"); }
    else if (key === "p" && live && this.info.manual && this.manualDrive) await this.source.control({ cmd: "respawn_manual" });
  }

  // Gamepad buttons that work without the keyboard: Start gets in or out of the car (key M), B switches the camera
  // (key C), Back opens the help (key H). Pressed edges only.
  pollPadButtons() {
    const pad = [...(navigator.getGamepads?.() || [])].find((g) => g && g.connected);
    if (!pad) return;
    this.padHeld = this.padHeld || {};
    for (const [index, key] of [[9, "m"], [1, "c"], [8, "h"]]) {
      const pressed = !!pad.buttons[index]?.pressed;
      if (pressed && !this.padHeld[index]) { this.onKey({ key, preventDefault() {} }, true); this.onKey({ key, preventDefault() {} }, false); }
      this.padHeld[index] = pressed;
    }
  }

  // Inputs for your car, every frame. Keyboard pedals ramp in (~0.25 s) instead of switching on/off; a gamepad
  // (standard mapping: left stick steers, right trigger throttle, left trigger brake) gives analog control.
  // Automatic gearbox: brake while rolling forward, then reverse once stopped; throttle does the mirror.
  pumpManual(dtSeconds) {
    this.pollPadButtons();
    if (!this.manualDrive) return;
    const k = this.keys;
    const pose = this.source.manualPose?.();
    const speed = pose?.v ?? this.curr?.manual?.v ?? 0;
    let up = k.has("w") || k.has("arrowup") ? 1 : 0, dn = k.has("s") || k.has("arrowdown") ? 1 : 0;
    const left = k.has("a") || k.has("arrowleft"), right = k.has("d") || k.has("arrowright");
    let steerTarget = (left ? 1 : 0) - (right ? 1 : 0), analog = false;
    const pad = [...(navigator.getGamepads?.() || [])].find((g) => g && g.connected);
    if (pad) {
      const stick = pad.axes[0] || 0, rt = pad.buttons[7]?.value || 0, lt = pad.buttons[6]?.value || 0;
      const dead = (v, d) => (Math.abs(v) < d ? 0 : (v - Math.sign(v) * d) / (1 - d));
      if (Math.abs(stick) > 0.08 || rt > 0.05 || lt > 0.05) {
        analog = true;
        steerTarget = -Math.sign(dead(stick, 0.08)) * Math.pow(Math.abs(dead(stick, 0.08)), 1.6);   // finer near centre
        up = Math.max(up, dead(rt, 0.04)); dn = Math.max(dn, dead(lt, 0.04));
      }
      if (pad.buttons[3]?.pressed && !this.padY) this.source.control?.({ cmd: "respawn_manual" });
      this.padY = !!pad.buttons[3]?.pressed;
    }
    if (analog) this.manualState.steer = steerTarget;
    else {
      const rate = steerTarget === 0 ? 3.0 : Math.sign(steerTarget) !== Math.sign(this.manualState.steer) ? 3.2 : 1.7;
      this.manualState.steer += clamp(steerTarget - this.manualState.steer, -rate * dtSeconds, rate * dtSeconds);
    }
    let throttle = 0, brake = 0;
    if (up > 0 && dn === 0) {
      if (this.manualState.reverse && speed < -0.3) brake = up;
      else { this.manualState.reverse = false; throttle = up; }
    } else if (dn > 0 && up === 0) {
      if (!this.manualState.reverse && speed > 0.3) brake = dn;
      else if (Math.abs(speed) < 0.3 || this.manualState.reverse) { this.manualState.reverse = true; throttle = dn; }
    } else if (up > 0 && dn > 0) brake = dn;
    const ramp = (value, target, upRate, downRate) => value + clamp(target - value, -downRate * dtSeconds, upRate * dtSeconds);
    this.manualState.throttle = analog ? throttle : ramp(this.manualState.throttle || 0, throttle, 3.5, 6);
    this.manualState.brake = analog ? brake : ramp(this.manualState.brake || 0, brake, 5, 8);
    this.manualState.analog = analog;
    this.manualState.grip = 1 - 0.3 * (LOOK?.wetUniform.value || 0);   // wet roads: ~0.7 of the dry grip
    const now = performance.now();
    if (this.source.browser || now - this.lastManualSend > MANUAL_SEND_INTERVAL_MS) { this.lastManualSend = now; this.source.control({ manual: { ...this.manualState } }); }
    this.updateDriveFeedback(pose, dtSeconds);
  }

  // Speedometer / gear / rev bar, engine and tyre sound, and impact shake for your car.
  updateDriveFeedback(pose, dtSeconds) {
    if (!pose) return;
    if (!this.driveHud) {
      this.driveHud = document.createElement("div");
      this.driveHud.id = "driveHud";
      this.driveHud.innerHTML = `<div class="speed"><span id="dhSpeed">0</span><small>km/h</small></div><div class="gear" id="dhGear">1</div><div class="revs"><div id="dhRevs"></div></div><div class="hint">W/S or triggers · A/D or stick · X gear · M exit · K sound</div>`;
      document.body.appendChild(this.driveHud);
    }
    this.driveHud.style.display = this.manualDrive ? "block" : "none";
    const now = performance.now();
    if (!this.lastDriveHud || now - this.lastDriveHud > 50) {
      this.lastDriveHud = now;
      document.getElementById("dhSpeed").textContent = String(Math.round(Math.abs(pose.v) * 3.6));
      document.getElementById("dhGear").textContent = String(pose.gear ?? "");
      const revs = document.getElementById("dhRevs");
      revs.style.width = `${clamp((pose.rpm - 800) / 5600, 0, 1) * 100}%`;
      revs.className = pose.rpm > 5600 ? "red" : "";
    }
    if (pose.impacts !== this.lastImpacts) {
      if (this.lastImpacts !== undefined && pose.impact > 0.05) { this.shake = Math.max(this.shake || 0, pose.impact); this.sound?.crash(pose.impact); }
      this.lastImpacts = pose.impacts;
    }
    this.sound?.update(pose, this.manualDrive);
  }

  // ---------------------------------------------------------------- main loop
  // Playback clock: draw the simulation slightly in the past (~1.3 steps) so there is always a next frame to
  // interpolate towards, and steer the clock rate gently (0.6x-1.4x) to hold that lag. A late or bunched frame
  // then bends the clock a little instead of freezing every car and making it jump. While you drive, the target
  // is "now" (your car is live), and the other cars are dead-reckoned a little past the newest frame.
  playback(dtSeconds) {
    const frames = this.history;
    if (!frames.length) return [null, null, 0];
    const newest = frames[frames.length - 1], dt = this.info.dt;
    const speed = newest.speed_factor || 1;
    if (this.playClock === null) this.playClock = newest.t;
    const sinceArrival = Math.min((performance.now() - this.currArrival) / 1000 * speed, dt);
    const target = this.manualDrive && this.source.browser ? newest.t + sinceArrival : newest.t - 1.8 * dt + sinceArrival;
    if (newest.paused) this.playClock += (newest.t - this.playClock) * Math.min(1, dtSeconds * 8);
    else {
      // If the machine simulates slower than real time, play at the rate frames actually arrive (smooth slow
      // motion) rather than at real time with a stop at every frame.
      const first = frames[0], spanReal = (newest.arrival - first.arrival) / 1000;
      const measured = frames.length >= 3 && spanReal > 0.2 ? (newest.t - first.t) / spanReal : speed;
      const rate = clamp(measured, 0.15, speed);
      const error = target - this.playClock;
      if (Math.abs(error) > 6 * dt) this.playClock = target;   // way off (tab was hidden, sim stalled): snap
      else this.playClock += dtSeconds * rate * clamp(1 + error / (2 * dt), 0.45, 1.3);
    }
    const limit = newest.t + (this.manualDrive && this.source.browser ? 2 * dt : 0);
    this.playClock = clamp(this.playClock, frames[0].t, limit);
    let k = frames.length - 1;
    while (k > 0 && frames[k - 1].t > this.playClock) k--;
    const b = frames[Math.max(k, 1)] || newest, a = frames[Math.max(k, 1) - 1] || newest;
    const span = Math.max(b.t - a.t, 1e-6);
    return [a, b, a === b ? 1 : (this.playClock - a.t) / span];
  }

  tick() {
    const dtSeconds = Math.min(this.clock.getDelta(), 0.5);
    let a, b, t;
    if (this.source.mode === "replay") {
      if (this.replayPlaying) this.replayTime += (dtSeconds * this.replaySpeed) / this.info.dt;
      if (this.replayTime >= this.source.frames.length - 1) { this.replayTime = this.source.frames.length - 1; this.replayPlaying = false; this.updatePlayButton(); }
      [a, b, t] = this.replayFrames();
      document.getElementById("scrub").value = String(this.replayTime);
      document.getElementById("timeLabel").textContent = `${(this.replayTime * this.info.dt).toFixed(1)} s`;
    } else {
      [a, b, t] = this.playback(dtSeconds);
      this.pumpManual(dtSeconds);
      this.source.advanceManual?.(dtSeconds);  // in-browser: your car moves every frame, not every 0.3 s step
    }
    if (!a || !b) return;
    const focusPose = this.updateActors(a, b, t, dtSeconds);
    if (b !== this.lastHudFrame) {
      this.lastHudFrame = b;
      this.updateLights(b); this.updateGoals(b); this.updateObservationOverlay(b); this.updateHud(b);
    }
    this.sceneryTime = (this.sceneryTime || 0) + dtSeconds;
    FEATURE_TIME.value = this.sceneryTime;
    this.train?.update(this.sceneryTime);
    if (this.viewTarget && this.cameraMode === "orbit" && !this.dragging) this.orbit.yaw += dtSeconds * 0.06;   // tour: slow orbit
    this.updateCamera(focusPose, dtSeconds);
    this.updateTreeLod();
    this.updateWalkers(this.source.mode === "replay" ? lerp(a.t, b.t, t) : this.playClock ?? b.t);
    const now = performance.now();
    if (!this.lastMinimap || now - this.lastMinimap > 66) { this.lastMinimap = now; this.drawMinimap(b, focusPose); }
    this.look.adapt(dtSeconds);
    this.look.render();
  }
}

// ------------------------------------------------------------------ boot
document.getElementById("app").innerHTML = `<div id="loading">loading simulator…</div>`;
try {
  let source;
  if (window.SIM3D_REPLAY) source = new ReplaySource(window.SIM3D_REPLAY);
  else if (window.SIM3D_BROWSER) {
    // Fully in-browser: engine as WebAssembly + policy in onnxruntime-web (see sim3d/site.py).
    const { BrowserSource } = await import(new URL("./browser_source.js", import.meta.url).href);
    source = new BrowserSource(window.SIM3D_BROWSER);
  } else source = new LiveSource();
  await source.init();
  const app = new App(source);
  window.sim3d = app;
  await app.start();
} catch (error) {
  console.error(error);
  document.getElementById("app").innerHTML = `<div id="loading">sim3d failed to start: ${error.message}</div>`;
}

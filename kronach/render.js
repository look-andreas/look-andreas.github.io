// Look of the 3D view: physical sky + time of day, image-based lighting, post-processing (AO, bloom, SMAA),
// normal maps for the procedural textures and the night lighting (lit windows, lamp and headlight pools).
// app.js owns the scene; this module only builds materials, lights and passes and switches them per mode.

export const TIMES_OF_DAY = ["day", "golden", "night"];
export const QUALITIES = ["high", "medium", "low"];
export const WEATHERS = ["dry", "rain", "snow"];

// Overcast rain: the same time of day under a low grey deck, with less direct sun and closer haze.
function rainy(p, name) {
  const night = name === "night";
  return {
    ...p,
    turbidity: 10, rayleigh: p.rayleigh * 0.55, mie: night ? p.mie : 0.012,
    sunIntensity: p.sunIntensity * (night ? 0.8 : 0.28), hemi: Math.max(p.hemi * 1.5, night ? 0.3 : 0.75),
    hemiSky: night ? 0x262d40 : name === "golden" ? 0x9a948e : 0xa9b1b9,
    fog: night ? 0x141821 : name === "golden" ? 0x8c8784 : 0x98a1aa, fogNear: p.fogNear * 0.35, fogFar: p.fogFar * 0.42,
    exposure: p.exposure * (night ? 1.0 : 1.12), env: p.env * 0.9, skyGain: 1, skySaturation: 0.5,
    clouds: { coverage: 0.16, lit: p.clouds.lit.map((c) => c * 0.7), shade: p.clouds.shade.map((c) => c * 0.75), brightness: p.clouds.brightness * 0.75 },
  };
}

// Snow: the overcast of rain, but the white ground lifts the shade and the haze is pale.
function snowy(p, name) {
  const r = rainy(p, name), night = name === "night";
  return {
    ...r, sunIntensity: p.sunIntensity * (night ? 0.8 : 0.4), hemi: Math.max(p.hemi * 1.7, night ? 0.35 : 0.95),
    hemiSky: night ? 0x2c3448 : 0xc4ccd6, fog: night ? 0x1a1f2a : name === "golden" ? 0xb0aaa6 : 0xc2c8cf,
    fogNear: p.fogNear * 0.3, fogFar: p.fogFar * 0.36, exposure: p.exposure * (night ? 1.05 : 1.0),
  };
}

// Snowflakes: soft round points in a 60 x 30 x 60 m box that wraps around the camera, drifting as they fall.
const SNOW_VERTEX = `
attribute vec3 offset;
uniform float time;
uniform vec3 camPos;
void main() {
  vec3 box = vec3(60.0, 30.0, 60.0);
  float phase = offset.x * 0.37 + offset.z * 0.71;
  vec3 p = offset + vec3(sin(time * 0.7 + phase) * 0.8 + time * 0.5, -time * 1.1, cos(time * 0.6 + phase) * 0.8);
  p = camPos - box * 0.5 + mod(p - (camPos - box * 0.5), box);
  vec4 mv = viewMatrix * vec4(p, 1.0);
  gl_PointSize = clamp(55.0 / -mv.z, 1.0, 9.0);
  gl_Position = projectionMatrix * mv;
}`;
const SNOW_FRAGMENT = `
uniform float opacity;
void main() {
  float d = length(gl_PointCoord - 0.5);
  gl_FragColor = vec4(vec3(0.97), opacity * smoothstep(0.5, 0.15, d));
}`;

// Rain: line-segment drops in a 70 x 35 x 70 m box that wraps around the camera, animated in the vertex shader.
const RAIN_VERTEX = `
attribute vec3 offset;
attribute float tip;
uniform float time;
uniform vec3 camPos;
varying float vTip;
void main() {
  vec3 box = vec3(70.0, 35.0, 70.0);
  vec3 p = offset + vec3(time * 1.2, -time * 11.0, time * 0.4);
  p = camPos - box * 0.5 + mod(p - (camPos - box * 0.5), box);
  p += vec3(0.06, 0.6, 0.02) * tip;
  vTip = tip;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`;
const RAIN_FRAGMENT = `
uniform float opacity;
varying float vTip;
void main() { gl_FragColor = vec4(vec3(0.82, 0.85, 0.9), opacity * (0.35 + 0.65 * vTip)); }`;

// Sun elevation / azimuth in degrees; sky scattering per the Preetham model in three's Sky addon.
const PRESETS = {
  day: {
    elevation: 40, azimuth: 150, turbidity: 1.6, rayleigh: 3.6, mie: 0.002, mieG: 0.8,
    // sunlit vs shade ~4:1 as on a clear day (was ~2:1: shadows washed out); haze from 40 m for aerial perspective
    sun: 0xfff1de, sunIntensity: 3.5, hemiSky: 0xbcd3ee, hemiGround: 0x4d4a40, hemi: 0.26,
    env: 0.38, exposure: 0.52, fog: 0xc3d0de, fogNear: 40, fogFar: 1700, night: 0, bloom: 0, bloomThreshold: 6, skyGain: 0.55, skySaturation: 2.1, clouds: { coverage: 0.5, lit: [1.0, 0.98, 0.95], shade: [0.36, 0.4, 0.5], brightness: 7.5 },
  },
  golden: {
    elevation: 11, azimuth: 235, turbidity: 4.5, rayleigh: 2.6, mie: 0.005, mieG: 0.85,
    sun: 0xffb877, sunIntensity: 3.0, hemiSky: 0xaab8d8, hemiGround: 0x4f4034, hemi: 0.26,
    env: 0.42, exposure: 0.62, fog: 0xc9ae95, fogNear: 40, fogFar: 1400, night: 0.15, bloom: 0, bloomThreshold: 4, skyGain: 0.9, skySaturation: 1.25, clouds: { coverage: 0.52, lit: [1.0, 0.72, 0.45], shade: [0.42, 0.38, 0.45], brightness: 6 },
  },
  night: {
    elevation: -12, azimuth: 235, turbidity: 2, rayleigh: 1, mie: 0.003, mieG: 0.8,
    sun: 0x9fb4ff, sunIntensity: 0.35, hemiSky: 0x2c3d6a, hemiGround: 0x15151a, hemi: 0.34,
    env: 0.3, exposure: 1.0, fog: 0x0d1220, fogNear: 80, fogFar: 800, night: 1, bloom: 0.5, bloomThreshold: 1.1, clouds: { coverage: 0.55, lit: [0.16, 0.18, 0.26], shade: [0.05, 0.06, 0.09], brightness: 1 },
  },
};

function canvas(size) {
  const element = document.createElement("canvas");
  element.width = element.height = size;
  return element;
}

// Tangent-space normal map from the luminance of a colour texture's canvas (Sobel), so the procedural asphalt,
// pavers, bricks and tiles catch the low sun instead of looking printed on.
export function normalMapFrom(THREE, colorTexture, strength = 2.0, invert = false) {
  const source = colorTexture.image;
  const size = source.width;
  const ctx = source.getContext("2d");
  const pixels = ctx.getImageData(0, 0, size, size).data;
  const height = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++) height[i] = (0.299 * pixels[4 * i] + 0.587 * pixels[4 * i + 1] + 0.114 * pixels[4 * i + 2]) / 255;
  const out = canvas(size);
  const octx = out.getContext("2d");
  const image = octx.createImageData(size, size);
  const at = (x, y) => height[((y + size) % size) * size + ((x + size) % size)];
  const sign = invert ? -1 : 1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1)) - (at(x - 1, y - 1) + 2 * at(x - 1, y) + at(x - 1, y + 1));
      const dy = (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1)) - (at(x - 1, y - 1) + 2 * at(x, y - 1) + at(x + 1, y - 1));
      let nx = -dx * strength * sign, ny = dy * strength * sign, nz = 1;
      const length = Math.hypot(nx, ny, nz);
      nx /= length; ny /= length; nz /= length;
      const o = 4 * (y * size + x);
      image.data[o] = (nx * 0.5 + 0.5) * 255; image.data[o + 1] = (ny * 0.5 + 0.5) * 255; image.data[o + 2] = (nz * 0.5 + 0.5) * 255; image.data[o + 3] = 255;
    }
  }
  octx.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(out);
  texture.colorSpace = THREE.NoColorSpace;
  texture.wrapS = colorTexture.wrapS; texture.wrapT = colorTexture.wrapT;
  texture.repeat.copy(colorTexture.repeat);
  texture.anisotropy = 8;
  return texture;
}

// Warm window light for night facades: one tile = the same 2 bays x 2 floors as the colour tile; a share of the
// windows is lit, the rest stays black. glassGrid: curtain-wall tiles are 4 x 4 panes.
export function windowLightMap(THREE, rects, seed, litShare = 0.3) {
  const size = 256;
  const element = canvas(size);
  const ctx = element.getContext("2d");
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, size, size);
  let state = seed >>> 0;
  const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  for (const [x, y, w, h] of rects(size)) {
    if (rand() > litShare) continue;
    const warm = rand();
    const gradient = ctx.createLinearGradient(x, y, x, y + h);
    const top = warm < 0.7 ? "rgb(255,196,120)" : warm < 0.9 ? "rgb(255,232,190)" : "rgb(170,200,255)";
    gradient.addColorStop(0, top); gradient.addColorStop(1, "rgb(120,80,40)");
    ctx.fillStyle = gradient; ctx.globalAlpha = 0.55 + 0.45 * rand();
    ctx.fillRect(x, y, w, h);
  }
  ctx.globalAlpha = 1;
  const texture = new THREE.CanvasTexture(element);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  return texture;
}

export function radialTexture(THREE, inner = "rgba(255,238,214,0.9)", mid = "rgba(255,226,190,0.3)", stretch = 1) {
  const element = canvas(128);
  const ctx = element.getContext("2d");
  ctx.save(); ctx.scale(1, stretch);
  const gradient = ctx.createRadialGradient(64, 64 / stretch, 0, 64, 64 / stretch, 64);
  gradient.addColorStop(0, inner); gradient.addColorStop(0.45, mid); gradient.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = gradient; ctx.fillRect(0, 0, 128, 128 / stretch);
  ctx.restore();
  const texture = new THREE.CanvasTexture(element);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// Headlight beam on the road: a long soft cone, bright near the car.
export function beamTexture(THREE) {
  const element = canvas(128);
  const ctx = element.getContext("2d");
  const image = ctx.createImageData(128, 128);
  for (let y = 0; y < 128; y++) {
    for (let x = 0; x < 128; x++) {
      const along = y / 127;                       // 0 at the bumper, 1 at the far end
      const across = Math.abs(x - 63.5) / 63.5;
      const width = 0.25 + 0.75 * along;
      const lateral = Math.max(0, 1 - across / width);
      const falloff = Math.pow(1 - along, 1.6) * (0.35 + 0.65 * Math.min(1, along * 6));
      const value = Math.pow(lateral, 1.5) * falloff;
      const o = 4 * (y * 128 + x);
      image.data[o] = 255; image.data[o + 1] = 236; image.data[o + 2] = 200; image.data[o + 3] = Math.min(255, value * 255);
    }
  }
  ctx.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(element);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function nightSkyTexture(THREE) {
  const width = 1024, height = 512;
  const element = document.createElement("canvas");
  element.width = width; element.height = height;
  const ctx = element.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, "#02040b"); gradient.addColorStop(0.32, "#071026"); gradient.addColorStop(0.47, "#1b2442");
  gradient.addColorStop(0.5, "#3a3240"); gradient.addColorStop(0.53, "#121218"); gradient.addColorStop(1, "#060608");
  ctx.fillStyle = gradient; ctx.fillRect(0, 0, width, height);
  let state = 7;
  const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  for (let i = 0; i < 900; i++) {
    const y = Math.pow(rand(), 1.6) * height * 0.44;
    ctx.globalAlpha = 0.25 + 0.75 * rand() * (1 - y / (height * 0.5));
    ctx.fillStyle = "#fff"; ctx.fillRect(rand() * width, y, rand() < 0.1 ? 1.6 : 1, rand() < 0.1 ? 1.6 : 1);
  }
  ctx.globalAlpha = 1;
  const texture = new THREE.CanvasTexture(element);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// Cloud deck ~1.4 km up: fbm noise, shaded towards / away from the sun, fading out towards the horizon.
const CLOUD_VERTEX = `
varying vec3 vWorld;
void main() { vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`;
const CLOUD_FRAGMENT = `
uniform float time, coverage, brightness;
uniform vec3 sunDir, lit, shade, camPos;
varying vec3 vWorld;
float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n(vec2 p) { vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(h(i), h(i + vec2(1, 0)), u.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), u.x), u.y); }
float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 6; i++) { v += a * n(p); p = p * 2.03 + vec2(17.1, 9.2); a *= 0.5; } return v; }
void main() {
  // The deck is drawn on a dome inside the far plane: march the view ray to the cloud altitude.
  vec3 dir = normalize(vWorld - camPos);
  if (dir.y < 0.015) discard;
  vec3 hit = camPos + dir * ((900.0 - camPos.y) / dir.y);
  vec2 p = hit.xz / 2600.0 + vec2(time * 0.004, time * 0.0015);
  float base = fbm(p);
  float density = smoothstep(coverage, coverage + 0.16, base);
  if (density < 0.01) discard;
  float towardSun = fbm(p + normalize(sunDir.xz + 1e-4) * 0.04);
  float light = clamp(0.35 + (base - towardSun) * 9.0 + 0.35 * smoothstep(0.75, 0.95, base), 0.0, 1.0);
  vec3 color = mix(shade, lit, light) * brightness;
  float d = length(hit.xz - camPos.xz);
  float fade = 1.0 - smoothstep(6000.0, 17000.0, d);
  gl_FragColor = vec4(color, density * 0.97 * fade);
}`;

// The Preetham sky comes out pale after ACES (bright values desaturate): grade it before tone mapping.
function gradeSky(sky) {
  sky.material.uniforms.skyGain = { value: 1 };
  sky.material.uniforms.skySaturation = { value: 1 };
  sky.material.fragmentShader = sky.material.fragmentShader
    .replace("void main() {", "uniform float skyGain;\nuniform float skySaturation;\nvoid main() {")
    .replace("gl_FragColor = vec4( retColor, 1.0 );", "float skyLum = dot(retColor, vec3(0.2126, 0.7152, 0.0722));\n\t\t\tretColor = max(mix(vec3(skyLum), retColor, skySaturation), 0.0) * skyGain;\n\t\t\tgl_FragColor = vec4( retColor, 1.0 );");
  sky.material.needsUpdate = true;
  return sky;
}

export class Look {
  constructor(THREE, addons, app) {
    this.THREE = THREE; this.addons = addons; this.app = app;
    this.nightMaterials = [];   // { material, prop, day, night } scaled by the preset's night factor
    this.nightObjects = [];     // shown only after dusk
    this.dayObjects = [];
    this.timeOfDay = "day";
    this.quality = "high";
    this.weather = "dry";
    // automatic quality: render scale first, then post-processing, to hold ~50+ fps
    this.auto = true;
    this.renderScale = 1;
    this.frameMs = 16.7;
    this.slowFor = 0; this.fastFor = 0;
    this.wetUniform = { value: 0 };   // shared by shaders that react to rain (asphalt puddles)
    this.snowUniform = { value: 0 };  // snow cover on upward-facing surfaces (see snowCover in app.js)
    this.weatherListeners = [];
  }

  static params() {
    const query = new URLSearchParams(window.location.search);
    const tod = query.get("tod"), quality = query.get("q"), weather = query.get("weather");
    return { tod: TIMES_OF_DAY.includes(tod) ? tod : null, quality: QUALITIES.includes(quality) ? quality : null, weather: WEATHERS.includes(weather) ? weather : null };
  }

  init() {
    const { THREE, addons, app } = this;
    const sky = gradeSky(new addons.Sky());
    sky.scale.setScalar(4500);
    sky.material.depthWrite = false;
    sky.frustumCulled = false;
    sky.renderOrder = -1;
    app.scene3d.add(sky);
    this.sky = sky;
    this.clouds = new THREE.Mesh(new THREE.SphereGeometry(4000, 48, 24), new THREE.ShaderMaterial({
      vertexShader: CLOUD_VERTEX, fragmentShader: CLOUD_FRAGMENT, transparent: true, depthWrite: false, side: THREE.BackSide,
      uniforms: { time: { value: 0 }, coverage: { value: 0.5 }, brightness: { value: 8 }, sunDir: { value: new THREE.Vector3(0, 1, 0) },
        lit: { value: new THREE.Color() }, shade: { value: new THREE.Color() }, camPos: { value: new THREE.Vector3() } },
    }));
    this.clouds.frustumCulled = false;
    this.clouds.renderOrder = -0.5;
    app.scene3d.add(this.clouds);
    this.sunDirection = new THREE.Vector3(0, 1, 0);
    // Environment capture scene: the same sky above a dark ground, so reflections show a horizon.
    this.envScene = new THREE.Scene();
    this.envSky = gradeSky(new addons.Sky()); this.envSky.scale.setScalar(1000); this.envScene.add(this.envSky);
    this.envGround = new THREE.Mesh(new THREE.CircleGeometry(900, 32), new THREE.MeshBasicMaterial({ color: 0x3b3a36 }));
    this.envGround.rotation.x = -Math.PI / 2; this.envGround.position.y = -2;
    this.envScene.add(this.envGround);
    this.pmrem = new THREE.PMREMGenerator(app.renderer);
    const params = Look.params();
    this.quality = params.quality || Look.startQuality(app.renderer);
    this.auto = !params.quality;
    this.upgrades = 0;
    this.buildRain();
    this.buildSnow();
    this.buildComposer();
    this.weather = params.weather || "dry";
    this.setTimeOfDay(params.tod || "day");
    this.setWeather(this.weather);
  }

  buildComposer() {
    const { THREE, addons, app } = this;
    this.composer?.dispose?.();
    this.composer = null;
    const shadowSize = this.quality === "high" ? 4096 : 2048;
    // normal offset ~1.5 shadow texels (frustum 220 m): less and kerbs and steps show striped self-shadowing
    app.sun.shadow.normalBias = shadowSize >= 4096 ? 0.08 : 0.16;
    if (app.sun.shadow.mapSize.x !== shadowSize) {
      app.sun.shadow.mapSize.set(shadowSize, shadowSize);
      app.sun.shadow.map?.dispose(); app.sun.shadow.map = null;
      app.shadowBasis = null;
    }
    if (this.quality === "low") return;
    const size = new THREE.Vector2();
    app.renderer.getDrawingBufferSize(size);
    const target = new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: 0 });
    const composer = new addons.EffectComposer(app.renderer, target);
    composer.addPass(new addons.RenderPass(app.scene3d, app.camera));
    if (this.quality === "high") {
      const ao = new addons.GTAOPass(app.scene3d, app.camera, size.x, size.y);
      ao.updateGtaoMaterial({ radius: 1.6, distanceExponent: 1.4, thickness: 1.5, scale: 1.0, samples: 12 });
      ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 12 });
      ao.blendIntensity = 0.85;
      // small moving things (cars, wheels, people) are left out of the ambient-occlusion pass: they cost a draw
      // call each and their contact darkening comes from the sun shadow and the blob under every car anyway
      const aoRender = ao.render.bind(ao);
      ao.render = (...args) => { const hidden = app.hideForAo?.(); aoRender(...args); for (const object of hidden || []) object.visible = true; };
      composer.addPass(ao);
      this.ao = ao;
    } else this.ao = null;
    this.bloom = new addons.UnrealBloomPass(new THREE.Vector2(size.x / 2, size.y / 2), 0.15, 0.55, 0.92);
    composer.addPass(this.bloom);
    composer.addPass(new addons.OutputPass());
    // Camera look after tone mapping (display space): soft S-curve, slight vignette, faint film grain
    this.grade = new addons.ShaderPass({
      uniforms: { tDiffuse: { value: null }, time: { value: 0 }, vignette: { value: 0.28 }, contrast: { value: app.renderer.toneMapping === THREE.AgXToneMapping ? 0.3 : 0.12 }, grain: { value: 0.018 } },
      vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: `
        uniform sampler2D tDiffuse; uniform float time, vignette, contrast, grain; varying vec2 vUv;
        void main() {
          vec4 c = texture2D(tDiffuse, vUv);
          vec3 s = clamp(c.rgb, 0.0, 1.0);
          s = mix(s, s * s * (3.0 - 2.0 * s), contrast);
          float d = distance(vUv, vec2(0.5));
          s *= 1.0 - vignette * smoothstep(0.35, 0.85, d);
          float n = fract(sin(dot(vUv * 1000.0 + time, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
          gl_FragColor = vec4(s + n * grain, c.a);
        }`,
    });
    composer.addPass(this.grade);
    composer.addPass(new addons.SMAAPass(size.x, size.y));
    this.composer = composer;
    this.applyBloom();
  }

  // First guess before any frame is timed: phones and software renderers start low, integrated laptop GPUs
  // medium, the rest high; adapt() corrects it within seconds either way.
  static startQuality(renderer) {
    if (/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) return "low";
    let gpu = "";
    try {
      const gl = renderer.getContext(), info = gl.getExtension("WEBGL_debug_renderer_info");
      gpu = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    } catch (error) { /* unknown GPU: assume a decent one */ }
    if (/SwiftShader|llvmpipe|Software|Microsoft Basic/i.test(gpu)) return "low";
    if (/Intel|Mali|Adreno|PowerVR|Apple GPU/i.test(gpu) && !/Arc/i.test(gpu)) return "medium";
    return "high";
  }

  // Called every frame with the frame time. Smoothed frame time above ~20 ms for a second: lower the render
  // scale (down to 60 %), then drop a quality step (high -> medium -> low, each back at full scale). Comfortably
  // fast for a few seconds: scale back up, and at full scale try one step up again (at most twice, no seesaw).
  adapt(dtSeconds) {
    if (!this.auto || dtSeconds <= 0 || dtSeconds > 0.25) return;
    this.frameMs += (dtSeconds * 1000 - this.frameMs) * 0.05;
    if (this.frameMs > 20.5) { this.slowFor += dtSeconds; this.fastFor = 0; }
    else if (this.frameMs < 13.5) { this.fastFor += dtSeconds; this.slowFor = 0; }
    else { this.slowFor = 0; this.fastFor = 0; }
    if (this.slowFor > 1.0) {
      this.slowFor = 0;
      if (this.renderScale > 0.62) this.setRenderScale(this.renderScale - 0.13);
      else if (this.quality !== "low") {
        this.quality = this.quality === "high" ? "medium" : "low";
        this.buildComposer(); this.setRenderScale(1);
        this.upgrades = 2;   // came down under load: do not climb back and stutter again
      }
      this.frameMs = 16.7;
    } else if (this.fastFor > 4.0) {
      this.fastFor = 0;
      if (this.renderScale < 1) this.setRenderScale(Math.min(1, this.renderScale + 0.13));
      else if (this.quality !== "high" && this.upgrades < 2) {
        this.upgrades++;
        this.quality = this.quality === "low" ? "medium" : "high";
        this.buildComposer(); this.resize();
        this.frameMs = 16.7;
      }
    }
  }

  setRenderScale(scale) {
    this.renderScale = scale;
    const base = Math.min(window.devicePixelRatio || 1, 1.5);
    this.app.renderer.setPixelRatio(base * scale);
    this.composer?.setPixelRatio?.(base * scale);
    this.app.resize?.();
    this.resize();
  }

  setQuality(quality) {
    this.auto = false;   // picked by hand: stop adapting
    this.quality = quality;
    this.buildComposer();
    this.resize();
  }

  // auto -> high -> medium -> low -> auto
  cycleQuality() {
    if (this.auto) { this.setRenderScale(1); this.setQuality("high"); return "high (fixed)"; }
    if (this.quality === "low") {
      this.quality = "high"; this.buildComposer(); this.setRenderScale(1); this.auto = true; this.frameMs = 16.7;
      return "auto (adapts to your GPU)";
    }
    this.setQuality(QUALITIES[QUALITIES.indexOf(this.quality) + 1]);
    return this.quality;
  }
  cycleTimeOfDay() { this.setTimeOfDay(TIMES_OF_DAY[(TIMES_OF_DAY.indexOf(this.timeOfDay) + 1) % TIMES_OF_DAY.length]); return this.timeOfDay; }

  buildRain() {
    const { THREE } = this;
    const drops = 9000;
    const offsets = new Float32Array(drops * 6), tips = new Float32Array(drops * 2);
    let state = 5;
    const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
    for (let i = 0; i < drops; i++) {
      const x = rand() * 70, y = rand() * 35, z = rand() * 70;
      offsets.set([x, y, z, x, y, z], i * 6);
      tips[i * 2 + 1] = 1;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(drops * 6), 3));
    geometry.setAttribute("offset", new THREE.BufferAttribute(offsets, 3));
    geometry.setAttribute("tip", new THREE.BufferAttribute(tips, 1));
    this.rain = new THREE.LineSegments(geometry, new THREE.ShaderMaterial({
      vertexShader: RAIN_VERTEX, fragmentShader: RAIN_FRAGMENT, transparent: true, depthWrite: false,
      uniforms: { time: { value: 0 }, camPos: { value: new THREE.Vector3() }, opacity: { value: 0.32 } },
    }));
    this.rain.frustumCulled = false;
    this.rain.visible = false;
    this.app.scene3d.add(this.rain);
  }

  buildSnow() {
    const { THREE } = this;
    const flakes = 14000, offsets = new Float32Array(flakes * 3);
    let state = 11;
    const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
    for (let i = 0; i < flakes; i++) offsets.set([rand() * 60, rand() * 30, rand() * 60], i * 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(flakes * 3), 3));
    geometry.setAttribute("offset", new THREE.BufferAttribute(offsets, 3));
    this.snow = new THREE.Points(geometry, new THREE.ShaderMaterial({
      vertexShader: SNOW_VERTEX, fragmentShader: SNOW_FRAGMENT, transparent: true, depthWrite: false,
      uniforms: { time: this.rain.material.uniforms.time, camPos: this.rain.material.uniforms.camPos, opacity: { value: 0.85 } },
    }));
    this.snow.frustumCulled = false;
    this.snow.visible = false;
    this.app.scene3d.add(this.snow);
  }

  setWeather(name) {
    this.weather = name;
    const wet = name === "rain" ? 1 : name === "snow" ? 0.5 : 0;   // snow: slushy, wet-looking roads
    this.wetUniform.value = wet;
    this.snowUniform.value = name === "snow" ? 1 : 0;
    this.rain.visible = name === "rain";
    if (this.snow) this.snow.visible = name === "snow";
    this.setTimeOfDay(this.timeOfDay);
    for (const listener of this.weatherListeners) listener(wet, this.snowUniform.value);
  }

  cycleWeather() { this.setWeather(WEATHERS[(WEATHERS.indexOf(this.weather) + 1) % WEATHERS.length]); return this.weather; }

  // callback(wet in 0..1) on every weather change, and once now
  onWeather(listener) { this.weatherListeners.push(listener); listener(this.wetUniform.value); }

  setTimeOfDay(name) {
    const { THREE, app } = this;
    const p = this.weather === "rain" ? rainy(PRESETS[name], name) : this.weather === "snow" ? snowy(PRESETS[name], name) : PRESETS[name];
    this.timeOfDay = name; this.preset = p;
    const phi = THREE.MathUtils.degToRad(90 - p.elevation), theta = THREE.MathUtils.degToRad(p.azimuth);
    this.sunDirection.setFromSphericalCoords(1, phi, theta);
    for (const sky of [this.sky, this.envSky]) {
      const u = sky.material.uniforms;
      u.turbidity.value = p.turbidity; u.rayleigh.value = p.rayleigh; u.mieCoefficient.value = p.mie; u.mieDirectionalG.value = p.mieG;
      u.sunPosition.value.copy(this.sunDirection);
      // the visible sky gets the full grade; the lighting copy only a little, or shade turns blue
      const share = sky === this.sky ? 1 : 0.25;
      u.skyGain.value = 1 + ((p.skyGain ?? 1) - 1) * share; u.skySaturation.value = 1 + ((p.skySaturation ?? 1) - 1) * share;
    }
    // Light comes from the sun while it is up; at night the "sun" is a faint moon high in the opposite sky.
    const lightDir = p.elevation > 2 ? this.sunDirection.clone() : new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(50), theta + Math.PI);
    app.sunDirection.copy(lightDir);
    app.shadowBasis = null;
    app.sun.color.set(p.sun); app.sun.intensity = p.sunIntensity;
    app.hemi.color.set(p.hemiSky); app.hemi.groundColor.set(p.hemiGround); app.hemi.intensity = p.hemi;
    app.scene3d.fog.color.set(p.fog); app.scene3d.fog.near = p.fogNear; app.scene3d.fog.far = p.fogFar;
    app.renderer.toneMappingExposure = p.exposure * (app.exposureGain || 1);
    this.envGround.material.color.set(name === "night" ? 0x101014 : 0x45433d);
    // Below the horizon the scattering model turns muddy: night gets a painted sky (navy, town glow, stars).
    const night = name === "night";
    this.nightSky = this.nightSky || nightSkyTexture(THREE);
    this.sky.visible = this.envSky.visible = !night;
    app.scene3d.background = night ? this.nightSky : null;
    this.envScene.background = night ? this.nightSky : null;
    const env = this.pmrem.fromScene(this.envScene, 0.0, 0.1, 1000);
    this.envTarget?.dispose();
    this.envTarget = env;
    app.scene3d.environment = env.texture;
    app.scene3d.environmentIntensity = p.env;
    const cu = this.clouds.material.uniforms;
    cu.coverage.value = p.clouds.coverage; cu.brightness.value = p.clouds.brightness;
    cu.lit.value.setRGB(...p.clouds.lit); cu.shade.value.setRGB(...p.clouds.shade);
    cu.sunDir.value.copy(this.sunDirection);
    this.rain.material.uniforms.opacity.value = name === "night" ? 0.16 : 0.3;
    for (const entry of this.nightMaterials) entry.material[entry.prop] = entry.day + (entry.night - entry.day) * p.night;
    for (const object of this.nightObjects) object.visible = p.night > 0.5;
    for (const object of this.dayObjects) object.visible = p.night <= 0.5;
    this.applyBloom();
  }

  // The bloom pass sees linear HDR (before tone mapping): only the sun, lamps and lights should exceed the threshold.
  // By day the sun disc alone (thousands in HDR) would smear over the whole frame, so bloom is a night effect.
  applyBloom() {
    if (!this.bloom || !this.preset) return;
    this.bloom.enabled = this.preset.bloom > 0;
    this.bloom.strength = this.preset.bloom; this.bloom.threshold = this.preset.bloomThreshold;
  }

  // material[prop] goes from day to night value with the time of day (emissive windows, lamps, headlights)
  nightDriven(material, prop, day, night) {
    const entry = { material, prop, day, night };
    this.nightMaterials.push(entry);
    if (this.preset) material[prop] = day + (night - day) * this.preset.night;
    return material;
  }

  nightOnly(object) { this.nightObjects.push(object); object.visible = (this.preset?.night ?? 0) > 0.5; return object; }

  resize() {
    if (!this.composer) return;
    const size = new this.THREE.Vector2();
    this.app.renderer.getDrawingBufferSize(size);
    this.composer.setSize(size.x / this.app.renderer.getPixelRatio(), size.y / this.app.renderer.getPixelRatio());
  }

  follow(cameraPosition) {
    this.sky.position.copy(cameraPosition);
    this.clouds.position.copy(cameraPosition);
    const u = this.clouds.material.uniforms;
    u.camPos.value.copy(cameraPosition);
    u.time.value = performance.now() / 1000;
    if (this.rain?.visible || this.snow?.visible) {   // the snow shares these two uniforms
      this.rain.material.uniforms.time.value = u.time.value;
      this.rain.material.uniforms.camPos.value.copy(cameraPosition);
    }
  }

  render() {
    if (this.grade) this.grade.uniforms.time.value = (performance.now() / 1000) % 100;
    if (this.composer) this.composer.render();
    else this.app.renderer.render(this.app.scene3d, this.app.camera);
  }
}

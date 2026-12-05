import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

// ============================================================================
// COLOR, AO & HTML ESCAPING UTILITIES
// ============================================================================
const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

// Baked 4-level 26-neighbor VoxelAO curve (exact match to `chargen/voxel/mesher.py` & `lookdev.py`)
const AO_LEVEL_VALUES = new Float32Array([0.46, 0.68, 0.85, 1.0]);

function escHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escAttr(val) {
  return escHtml(val);
}

// ============================================================================
// CANONICAL 12-MATERIAL PHYSICAL PBR CATALOG (MATCHING BLENDER 5.2 LOOKDEV)
// ============================================================================
const NUM_PBR_MATS = 12;
const NUM_BUCKETS = NUM_PBR_MATS * 2; // 0..11 = Character, 12..23 = VFX (same 12 PBR materials!)
const MAX_BUILT_FRAMES = 5;           // Bounded LRU GPU frame pool (~15-25 MB peak vs 2.4 GB!)
const MAX_CACHED_CLIPS = 6;           // Bounded CPU decoded VFA stream cache

const MAT_NAMES = [
  'matte', 'metal', 'skin', 'emissive',
  'leather', 'wood', 'satin', 'gold',
  'obsidian', 'crystal', 'plasma', 'void',
];

const MAT_NAME_ALIASES = {
  matte: 0, cloth: 0,
  metal: 1, steel: 1,
  skin: 2,
  emissive: 3, rune: 3,
  leather: 4,
  wood: 5,
  satin: 6, velvet: 6,
  gold: 7, silver: 7,
  obsidian: 8, enamel: 8,
  crystal: 9, glass: 9, ice: 9,
  plasma: 10, fire: 10,
  void: 11, unlit: 11,
};

const MAT_IS_EMISSIVE_OR_VOID = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1]);
const MAT_AO_WEIGHT = new Float32Array([1.0, 1.0, 1.0, 0.0, 1.0, 1.0, 1.0, 1.0, 1.0, 0.35, 0.0, 0.0]);

function createVoxelPbrMaterials() {
  const hdrEmissive = new THREE.Color().setRGB(2.65, 2.65, 2.65);
  const hdrPlasma = new THREE.Color().setRGB(5.8, 5.8, 5.8);
  const unlitVoid = new THREE.Color().setRGB(1.0, 1.0, 1.0);

  return [
    // 0: matte / cloth (pure velvety diffuse — zero untinted white sheen haze on dark cloth/hair!)
    new THREE.MeshPhysicalMaterial({
      name: 'vox_matte',
      vertexColors: true,
      metalness: 0.0,
      roughness: 0.84,
    }),
    // 1: metal / brushed iron & steel
    new THREE.MeshPhysicalMaterial({
      name: 'vox_metal',
      vertexColors: true,
      metalness: 0.95,
      roughness: 0.28,
      clearcoat: 0.08,
      clearcoatRoughness: 0.22,
    }),
    // 2: skin (warm sculpted shading with soft dermal sheen)
    new THREE.MeshPhysicalMaterial({
      name: 'vox_skin',
      vertexColors: true,
      metalness: 0.0,
      roughness: 0.50,
      sheen: 0.24,
      sheenRoughness: 0.65,
      sheenColor: new THREE.Color(0xffb48c),
      clearcoat: 0.06,
      clearcoatRoughness: 0.32,
    }),
    // 3: emissive / controlled glowing rune (HDR > 1.15 -> selective UnrealBloomPass + AgX!)
    new THREE.MeshBasicMaterial({
      name: 'vox_emissive',
      vertexColors: true,
      color: hdrEmissive,
      toneMapped: true,
    }),
    // 4: leather
    new THREE.MeshPhysicalMaterial({
      name: 'vox_leather',
      vertexColors: true,
      metalness: 0.0,
      roughness: 0.52,
      clearcoat: 0.14,
      clearcoatRoughness: 0.36,
    }),
    // 5: wood
    new THREE.MeshStandardMaterial({
      name: 'vox_wood',
      vertexColors: true,
      metalness: 0.0,
      roughness: 0.62,
    }),
    // 6: satin / royal velvet & silk
    new THREE.MeshPhysicalMaterial({
      name: 'vox_satin',
      vertexColors: true,
      metalness: 0.0,
      roughness: 0.62,
      sheen: 0.85,
      sheenRoughness: 0.40,
      sheenColor: new THREE.Color(0xe2dcff),
    }),
    // 7: gold / polished silver
    new THREE.MeshPhysicalMaterial({
      name: 'vox_gold',
      vertexColors: true,
      metalness: 1.0,
      roughness: 0.15,
      clearcoat: 0.20,
      clearcoatRoughness: 0.06,
    }),
    // 8: obsidian / lacquered dark enamel clearcoat
    new THREE.MeshPhysicalMaterial({
      name: 'vox_obsidian',
      vertexColors: true,
      metalness: 0.18,
      roughness: 0.28,
      clearcoat: 0.85,
      clearcoatRoughness: 0.06,
      ior: 1.58,
    }),
    // 9: crystal / transmissive glass & ice
    new THREE.MeshPhysicalMaterial({
      name: 'vox_crystal',
      vertexColors: true,
      metalness: 0.0,
      roughness: 0.05,
      ior: 1.54,
      transmission: 0.82,
      thickness: 0.18,
      transparent: true,
      opacity: 0.90,
      clearcoat: 0.55,
      clearcoatRoughness: 0.04,
    }),
    // 10: plasma / HDR incandescent fire & magic core
    new THREE.MeshBasicMaterial({
      name: 'vox_plasma',
      vertexColors: true,
      color: hdrPlasma,
      toneMapped: true,
    }),
    // 11: void / pitch unlit cosmic abyss (<= 1.0 so zero bloom & zero specular washout!)
    new THREE.MeshBasicMaterial({
      name: 'vox_void',
      vertexColors: true,
      color: unlitVoid,
      toneMapped: true,
    }),
  ];
}

function resolveMaterialIdFromName(name) {
  if (!name) return null;
  let base = String(name).toLowerCase().split('.')[0];
  for (const pref of ['hero_', 'rival_', 'gltf_', 'up_']) {
    if (base.startsWith(pref)) base = base.slice(pref.length);
  }
  const head = base.split('__')[0];
  const stripped = head.startsWith('vox_') ? head.slice(4) : head;
  if (Object.prototype.hasOwnProperty.call(MAT_NAME_ALIASES, stripped)) {
    return MAT_NAME_ALIASES[stripped];
  }
  for (const mname of MAT_NAMES) {
    if (base.includes(`vox_${mname}`)) return MAT_NAME_ALIASES[mname];
  }
  return null;
}

// ============================================================================
// GLOBAL APP STATE
// ============================================================================
const state = {
  manifest: null,
  iterations: [],
  activeTab: 'characters',
  weaponFilter: 'all',
  mode: null, // 'character' | 'weapon'
  charObj: null,
  classObj: null,
  weaponStyle: null, // active weapon_type when class has multiple weapon_styles
  weaponObj: null,
  mediaTab: '3d',
  selectedClip: null, // null = Static 3D Rig (Live Weapon Swap), '_poses' = 5 Anchor Poses, or clip object
  loadout: { weapon_r: null, shield_l: null },
  showVfx: true,
  silhouette: false,
  showFloor: true,
  autoSpin: false,
  playing: true,
  speed: 1.0,
  frameIdx: 0,
  frameAccum: 0,
  vfaClip: null,
  glbCache: new Map(),
  vfaCache: new Map(),
  pollTimer: null,
};

// Monotonic async load token + fetch AbortController to eliminate rapid-click races!
let loadToken = 0;
let activeFetchAbort = null;

function beginAsyncLoad() {
  if (activeFetchAbort) {
    try { activeFetchAbort.abort(); } catch (_) { /* ignore */ }
  }
  activeFetchAbort = new AbortController();
  const token = ++loadToken;
  return { token, signal: activeFetchAbort.signal };
}

// ============================================================================
// THREE.JS WEBGL2 STUDIO ENGINE (IBL + SOFT SHADOWS + AGX + SELECTIVE BLOOM)
// ============================================================================
let renderer, scene, camera, controls, floorGroup, stageRoot, gltfLoader;
let composer = null;
let renderPass = null;
let bloomPass = null;
let outputPass = null;
let envRT = null;
let studioLights = null;
let vfaGroup = null;
let vfaMeshes = null; // Array(NUM_BUCKETS) of THREE.Mesh
let sharedEmptyGeo = null;
let lastTime = performance.now();
let currentBounds = { center: new THREE.Vector3(0, 1.2, 0), height: 2.4, radius: 1.6 };

const SIL_MAT = new THREE.MeshBasicMaterial({ color: 0x0b0e14, toneMapped: false });
const ORIG_MATS = new WeakMap();
const VFA_MATS = createVoxelPbrMaterials();
const BG_NORMAL = new THREE.Color(0x111622);
const BG_SIL = new THREE.Color(0xdce2ec);

function buildProceduralStoneArenaFloor() {
  const group = new THREE.Group();
  const size = 512;

  // Deterministic lightweight hash noise for honed dark-slate stone slabs & mortar relief
  function hash2(ix, iy) {
    let n = (ix * 374761393 + iy * 668265263) | 0;
    n = (n ^ (n >> 13)) * 1274126177;
    return ((n ^ (n >> 16)) >>> 0) / 4294967295;
  }
  function valueNoise(x, y) {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const a = hash2(ix, iy);
    const b = hash2(ix + 1, iy);
    const c = hash2(ix, iy + 1);
    const d = hash2(ix + 1, iy + 1);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  }

  const colCanvas = document.createElement('canvas');
  colCanvas.width = size; colCanvas.height = size;
  const colCtx = colCanvas.getContext('2d');
  const colImg = colCtx.createImageData(size, size);

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size; roughCanvas.height = size;
  const roughCtx = roughCanvas.getContext('2d');
  const roughImg = roughCtx.createImageData(size, size);

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size; bumpCanvas.height = size;
  const bumpCtx = bumpCanvas.getContext('2d');
  const bumpImg = bumpCtx.createImageData(size, size);

  const tiles = 10.0;
  const mortarHalf = 0.028;
  // Studio backdrop RGB (#111622) for smooth outer-rim vignette melt
  const bgR = 17, bgG = 22, bgB = 34;

  for (let py = 0; py < size; py++) {
    const v = (py + 0.5) / size;
    const dy = (v - 0.5) * 2.0;
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / size;
      const dx = (u - 0.5) * 2.0;
      const rNorm = Math.min(1.0, Math.hypot(dx, dy));
      // Smooth quadratic radial vignette fading out into studio slate
      const vig = Math.max(0.0, 1.0 - rNorm * rNorm);
      const vigSmooth = vig * vig * (3.0 - 2.0 * vig);

      const tx = u * tiles;
      const ty = v * tiles;
      const ix = Math.floor(tx), iy = Math.floor(ty);
      const fx = tx - ix, fy = ty - iy;

      // Recessed mortar mask (smooth transition at tile edges)
      const edgeDist = Math.min(fx, 1.0 - fx, fy, 1.0 - fy);
      const mortarFac = edgeDist < mortarHalf ? 1.0 : (edgeDist < mortarHalf * 2.1 ? 1.0 - (edgeDist - mortarHalf) / (mortarHalf * 1.1) : 0.0);

      // Multi-octave mineral grain + subtle slab-to-slab tonal variation
      const slabVar = hash2(ix + 17, iy + 53);
      const grain = 0.65 * valueNoise(u * 28.0, v * 28.0) + 0.35 * valueNoise(u * 64.0 + 7.1, v * 64.0 + 3.4);
      const grainMul = 0.84 + 0.32 * grain;

      // Dark-slate slab colors matching Blender `build_studio_floor`
      let sr = (26 + slabVar * 12) * grainMul;
      let sg = (32 + slabVar * 14) * grainMul;
      let sb = (46 + slabVar * 18) * grainMul;
      // Darken mortar joints
      sr = sr * (1.0 - mortarFac) + 12 * mortarFac;
      sg = sg * (1.0 - mortarFac) + 15 * mortarFac;
      sb = sb * (1.0 - mortarFac) + 23 * mortarFac;

      // Radial vignette blend toward backdrop
      const outR = Math.round(bgR + (sr - bgR) * vigSmooth);
      const outG = Math.round(bgG + (sg - bgG) * vigSmooth);
      const outB = Math.round(bgB + (sb - bgB) * vigSmooth);

      // Variable roughness: honed slabs (0.48..0.76) vs recessed mortar (0.94) vs outer rim (0.95)
      const slabRough = 0.48 + 0.28 * grain;
      const roughVal = (slabRough * (1.0 - mortarFac) + 0.94 * mortarFac) * vigSmooth + 0.95 * (1.0 - vigSmooth);
      const roughByte = Math.max(0, Math.min(255, Math.round(roughVal * 255)));

      // Bump height: recessed mortar + subtle mineral relief
      const bumpVal = ((1.0 - mortarFac) * 0.78 + grain * 0.22) * vigSmooth + 0.5 * (1.0 - vigSmooth);
      const bumpByte = Math.max(0, Math.min(255, Math.round(bumpVal * 255)));

      const o = (py * size + px) * 4;
      colImg.data[o] = outR; colImg.data[o + 1] = outG; colImg.data[o + 2] = outB; colImg.data[o + 3] = 255;
      roughImg.data[o] = roughByte; roughImg.data[o + 1] = roughByte; roughImg.data[o + 2] = roughByte; roughImg.data[o + 3] = 255;
      bumpImg.data[o] = bumpByte; bumpImg.data[o + 1] = bumpByte; bumpImg.data[o + 2] = bumpByte; bumpImg.data[o + 3] = 255;
    }
  }

  colCtx.putImageData(colImg, 0, 0);
  roughCtx.putImageData(roughImg, 0, 0);
  bumpCtx.putImageData(bumpImg, 0, 0);

  const colTex = new THREE.CanvasTexture(colCanvas);
  colTex.colorSpace = THREE.SRGBColorSpace;
  colTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());

  const roughTex = new THREE.CanvasTexture(roughCanvas);
  roughTex.anisotropy = colTex.anisotropy;

  const bumpTex = new THREE.CanvasTexture(bumpCanvas);
  bumpTex.anisotropy = colTex.anisotropy;

  const discGeo = new THREE.CircleGeometry(7.2, 72);
  discGeo.rotateX(-Math.PI / 2);
  const discMat = new THREE.MeshStandardMaterial({
    map: colTex,
    roughnessMap: roughTex,
    bumpMap: bumpTex,
    bumpScale: 0.009,
    roughness: 1.0,
    metalness: 0.04,
  });
  const disc = new THREE.Mesh(discGeo, discMat);
  // Placed at y = -0.001 m (exact match to Blender z = -0.001 m -> zero grounded boot Z-fighting!)
  disc.position.y = -0.001;
  disc.receiveShadow = true;
  disc.castShadow = false;
  group.add(disc);
  return group;
}

function updateStudioRigForBounds() {
  if (!studioLights) return;
  const { center, height, radius } = currentBounds;
  const s = Math.max(1.2, height);

  // Blender Z-up (x, y, z) -> Three.js Y-up (x, z, -y) exact 4-point museum sculpture rig (~4:1 key/fill)
  studioLights.key.position.set(center.x - 2.1 * s, center.y + 2.9 * s, center.z + 2.5 * s);
  studioLights.key.target.position.copy(center);
  studioLights.key.target.updateMatrixWorld();

  const ext = Math.max(2.2, radius * 1.95);
  const sc = studioLights.key.shadow.camera;
  sc.left = -ext;
  sc.right = ext;
  sc.top = ext;
  sc.bottom = -ext;
  sc.near = Math.max(0.2, s * 0.4);
  sc.far = Math.max(18.0, s * 9.0 + ext * 2.0);
  sc.updateProjectionMatrix();

  studioLights.fill.position.set(center.x + 2.6 * s, center.y + 1.3 * s, center.z + 2.0 * s);
  studioLights.fill.target.position.copy(center);
  studioLights.fill.target.updateMatrixWorld();

  studioLights.rimWarm.position.set(center.x - 2.1 * s, center.y + 2.1 * s, center.z - 2.3 * s);
  studioLights.rimWarm.target.position.copy(center);
  studioLights.rimWarm.target.updateMatrixWorld();

  studioLights.rimCool.position.set(center.x + 2.2 * s, center.y + 1.8 * s, center.z - 2.4 * s);
  studioLights.rimCool.target.position.copy(center);
  studioLights.rimCool.target.updateMatrixWorld();
}

function initComposer(w, h) {
  try {
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples: renderer.capabilities.isWebGL2 ? 4 : 0,
    });
    composer = new EffectComposer(renderer, rt);
    composer.setPixelRatio(renderer.getPixelRatio());
    composer.setSize(w, h);
    renderPass = new RenderPass(scene, camera);
    // Selective HDR Bloom: threshold 1.15 -> ONLY glowing emissive/plasma & specular glints bloom!
    bloomPass = new UnrealBloomPass(new THREE.Vector2(w, h), 0.32, 0.44, 1.15);
    outputPass = new OutputPass();
    composer.addPass(renderPass);
    composer.addPass(bloomPass);
    composer.addPass(outputPass);
  } catch (err) {
    console.warn('[showcase] EffectComposer unavailable, falling back to direct renderer:', err);
    composer = null;
    renderPass = null;
    bloomPass = null;
    outputPass = null;
  }
}

function initThree() {
  const canvas = document.getElementById('webgl-canvas');
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  scene = new THREE.Scene();
  scene.background = BG_NORMAL.clone();

  // Procedural Studio Softbox IBL via PMREM RoomEnvironment (zero network assets!)
  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();
    envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envRT.texture;
    if ('environmentIntensity' in scene) {
      scene.environmentIntensity = 0.65;
    }
    pmrem.dispose();
  } catch (err) {
    console.warn('[showcase] PMREM RoomEnvironment init skipped:', err);
  }

  camera = new THREE.PerspectiveCamera(36, 1, 0.05, 120);
  camera.position.set(-2.6, 2.3, 4.4);

  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = 0.6;
  controls.maxDistance = 18;
  controls.target.set(0, 1.2, 0);

  // Blender-matched 4-light museum studio rig + restrained hemisphere bounce
  const hemi = new THREE.HemisphereLight(0xc8dcff, 0x201d24, 0.34);
  scene.add(hemi);

  const key = new THREE.DirectionalLight(0xfff4e6, 2.75);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.bias = -0.00035;
  key.shadow.normalBias = 0.018;
  key.shadow.radius = 2.6;
  scene.add(key);
  scene.add(key.target);

  const fill = new THREE.DirectionalLight(0xc2deff, 0.68);
  scene.add(fill);
  scene.add(fill.target);

  const rimWarm = new THREE.DirectionalLight(0xffe0b8, 1.05);
  scene.add(rimWarm);
  scene.add(rimWarm.target);

  const rimCool = new THREE.DirectionalLight(0xb8e6ff, 0.95);
  scene.add(rimCool);
  scene.add(rimCool.target);

  studioLights = { hemi, key, fill, rimWarm, rimCool };
  updateStudioRigForBounds();

  // Procedural honed dark-slate vignetted stone arena floor matching Blender ArenaFloor
  floorGroup = buildProceduralStoneArenaFloor();
  scene.add(floorGroup);

  stageRoot = new THREE.Group();
  scene.add(stageRoot);

  sharedEmptyGeo = new THREE.BufferGeometry();

  // GLTF + Draco loader
  gltfLoader = new GLTFLoader();
  const draco = new DRACOLoader();
  draco.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
  gltfLoader.setDRACOLoader(draco);

  const wrap = document.getElementById('media-3d');
  const w = Math.max(200, wrap?.clientWidth || 800);
  const h = Math.max(200, wrap?.clientHeight || 600);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  initComposer(w, h);

  window.addEventListener('resize', resizeViewport);
  requestAnimationFrame(animateLoop);
}

function resizeViewport() {
  const wrap = document.getElementById('media-3d');
  if (!wrap || !renderer) return;
  const w = Math.max(200, wrap.clientWidth);
  const h = Math.max(200, wrap.clientHeight);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  if (composer) {
    composer.setPixelRatio(renderer.getPixelRatio());
    composer.setSize(w, h);
  }
  if (bloomPass) {
    bloomPass.resolution.set(w, h);
  }
}

function setLoading(show, text = 'Loading 3D asset…') {
  const el = document.getElementById('vp-loading');
  el.style.display = show ? 'flex' : 'none';
  document.getElementById('vp-loading-text').textContent = text;
}

// ============================================================================
// SAFE GPU MEMORY MANAGEMENT (ZERO LEAKS & ZERO USE-AFTER-DISPOSE!)
// ============================================================================
function disposeBuiltFrame(built) {
  if (!built || !built.geos) return;
  for (let b = 0; b < built.geos.length; b++) {
    const g = built.geos[b];
    if (g && g !== sharedEmptyGeo) {
      g.dispose();
    }
  }
  built.geos = null;
}

function disposeClipGeometries(clip) {
  if (!clip || !clip.frames) return;
  for (let i = 0; i < clip.frames.length; i++) {
    const fr = clip.frames[i];
    if (fr && fr.built) {
      disposeBuiltFrame(fr.built);
      fr.built = null;
    }
  }
  if (clip.lru) clip.lru.length = 0;
}

function disposeObjectTree(root) {
  if (!root) return;
  const seenGeo = new Set();
  const seenMat = new Set();
  const seenTex = new Set();
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    if (obj.geometry && obj.geometry !== sharedEmptyGeo && !seenGeo.has(obj.geometry)) {
      seenGeo.add(obj.geometry);
      obj.geometry.dispose();
    }
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (!m || m === SIL_MAT || VFA_MATS.includes(m) || seenMat.has(m)) continue;
      seenMat.add(m);
      for (const val of Object.values(m)) {
        if (val && val.isTexture && !seenTex.has(val)) {
          seenTex.add(val);
          val.dispose();
        }
      }
      m.dispose();
    }
  });
}

function clearAssetCaches() {
  for (const clip of state.vfaCache.values()) {
    disposeClipGeometries(clip);
  }
  state.vfaCache.clear();
  for (const glbScene of state.glbCache.values()) {
    disposeObjectTree(glbScene);
  }
  state.glbCache.clear();
}

function clearStage() {
  // Detach active VFA meshes FIRST, then cleanly dispose ALL built GPU frames of the outgoing clip
  // (never leaving a stale non-null `fr.built` pointing at disposed BufferGeometries!)
  if (vfaMeshes) {
    for (let b = 0; b < vfaMeshes.length; b++) {
      vfaMeshes[b].geometry = sharedEmptyGeo;
    }
    vfaMeshes = null;
  }
  vfaGroup = null;
  if (state.vfaClip) {
    disposeClipGeometries(state.vfaClip);
    state.vfaClip = null;
  }
  while (stageRoot.children.length > 0) {
    stageRoot.remove(stageRoot.children[0]);
  }
}

// ============================================================================
// GLB MATERIAL CALIBRATION (PRESERVES STAGE 3 PBR & COLORED EMISSIONS!)
// ============================================================================
function upgradeSingleGlbMaterial(mat, hasVertexColors) {
  if (!mat) return mat;
  if (hasVertexColors && 'vertexColors' in mat) {
    mat.vertexColors = true;
  }

  const mid = resolveMaterialIdFromName(mat.name);
  if (mid === 3 || mid === 10 || mid === 11) {
    // Stage 3 v2 multi-color 1D emissiveTexture: keep intact with crisp NearestFilter!
    if (mat.emissiveMap) {
      mat.emissiveMap.minFilter = THREE.NearestFilter;
      mat.emissiveMap.magFilter = THREE.NearestFilter;
      mat.emissiveMap.generateMipmaps = false;
      mat.emissiveMap.needsUpdate = true;
      if (mat.color) mat.color.setRGB(0, 0, 0);
      if (mid === 3 && (!mat.emissiveIntensity || mat.emissiveIntensity < 1.5)) mat.emissiveIntensity = 2.65;
      if (mid === 10 && (!mat.emissiveIntensity || mat.emissiveIntensity < 3.0)) mat.emissiveIntensity = 5.8;
      if (mid === 11) mat.emissiveIntensity = 1.0;
      return mat;
    }
    // Stage 3 v2 single-color constant emission (non-white): keep intact!
    const em = mat.emissive;
    const isBlownWhite = em && em.r >= 0.99 && em.g >= 0.99 && em.b >= 0.99;
    const hasConstColor = em && !isBlownWhite && (Math.max(em.r, em.g, em.b) > 0.0005 || mid === 11);
    if (hasConstColor) {
      if (mat.color) mat.color.setRGB(0, 0, 0);
      return mat;
    }
    // Legacy v1 blown-out white GLB emissive -> restore colored HDR emission from COLOR_0!
    if (hasVertexColors) {
      return VFA_MATS[mid];
    }
  }

  // Do NOT clobber physical PBR values exported by Stage 3 Blender 5.2!
  // Only gently enhance crystal transmission / sheen if exported with minimal glTF defaults.
  if (mid === 9 && mat.isMeshPhysicalMaterial && mat.transmission === 0) {
    mat.transmission = 0.82;
    mat.ior = 1.54;
    mat.roughness = Math.min(mat.roughness, 0.08);
  }
  return mat;
}

function calibrateImportedMaterials(root) {
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const hasVCol = Boolean(obj.geometry?.attributes?.color);
    let isEmOrVoidOrVfx = Boolean(obj.userData.isVfx) || /vfx/i.test(obj.name || '');

    if (Array.isArray(obj.material)) {
      obj.material = obj.material.map((m) => {
        const mid = resolveMaterialIdFromName(m?.name);
        if (mid === 3 || mid === 10 || mid === 11) isEmOrVoidOrVfx = true;
        return upgradeSingleGlbMaterial(m, hasVCol);
      });
    } else if (obj.material) {
      const mid = resolveMaterialIdFromName(obj.material.name);
      if (mid === 3 || mid === 10 || mid === 11) isEmOrVoidOrVfx = true;
      obj.material = upgradeSingleGlbMaterial(obj.material, hasVCol);
    }

    obj.castShadow = !isEmOrVoidOrVfx;
    obj.receiveShadow = !isEmOrVoidOrVfx;
    ORIG_MATS.set(obj, obj.material);
  });
}

function updateVfxToggleVisibility() {
  const btnVfx = document.getElementById('btn-vfx');
  if (!btnVfx) return;
  const hasVfa3d = state.mode === 'character' && state.selectedClip !== null && Boolean(state.vfaClip);
  btnVfx.style.display = hasVfa3d ? '' : 'none';
}

function applySilhouetteAndToggles() {
  scene.background = state.silhouette ? BG_SIL : BG_NORMAL;
  scene.environment = state.silhouette ? null : (envRT ? envRT.texture : null);
  floorGroup.visible = state.showFloor && !state.silhouette && state.mode !== 'weapon';
  if (bloomPass) {
    bloomPass.enabled = !state.silhouette;
  }
  updateVfxToggleVisibility();

  stageRoot.traverse((obj) => {
    if (!obj.isMesh) return;
    if (obj.userData.isVfx) {
      const hasGeo = obj.geometry !== sharedEmptyGeo;
      obj.visible = hasGeo && state.showVfx && !state.silhouette;
    }
    if (!ORIG_MATS.has(obj)) {
      ORIG_MATS.set(obj, obj.material);
    }
    obj.material = state.silhouette ? SIL_MAT : ORIG_MATS.get(obj);
  });
}

function setCameraPreset(preset) {
  const { center, height, radius } = currentBounds;
  const d = Math.max(1.8, radius * 3.15);
  let az = -35, el = 14, dist = d, tgt = center.clone();
  if (preset === 'front') { az = 0; el = 8; }
  else if (preset === 'threequarter') { az = -35; el = 14; }
  else if (preset === 'side_r') { az = -90; el = 8; }
  else if (preset === 'side_l') { az = 90; el = 8; }
  else if (preset === 'back') { az = 180; el = 12; }
  else if (preset === 'head') {
    az = -18; el = 8; dist = Math.max(1.15, height * 0.65);
    tgt = new THREE.Vector3(center.x, center.y + height * 0.30, center.z);
  }
  const azR = THREE.MathUtils.degToRad(az);
  const elR = THREE.MathUtils.degToRad(el);
  // Three.js Y-up: Front is +Z, Right (-X) is -X, Left (+X) is +X
  camera.position.set(
    tgt.x + dist * Math.cos(elR) * Math.sin(azR),
    tgt.y + dist * Math.sin(elR),
    tgt.z + dist * Math.cos(elR) * Math.cos(azR),
  );
  controls.target.copy(tgt);
  controls.update();
}

function computeObjectBounds(obj) {
  const box = new THREE.Box3().setFromObject(obj);
  if (box.isEmpty()) return;
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  box.getCenter(center);
  box.getSize(size);
  currentBounds = {
    center,
    height: Math.max(0.5, size.y),
    radius: Math.max(0.5, size.length() * 0.5),
  };
  updateStudioRigForBounds();
}

async function loadGLB(url) {
  if (state.glbCache.has(url)) {
    const clone = state.glbCache.get(url).clone(true);
    calibrateImportedMaterials(clone);
    return clone;
  }
  const gltf = await gltfLoader.loadAsync(url + '?v=' + encodeURIComponent(state.manifest?.updated_at || '1'));
  calibrateImportedMaterials(gltf.scene);
  state.glbCache.set(url, gltf.scene);
  const clone = gltf.scene.clone(true);
  calibrateImportedMaterials(clone);
  return clone;
}

// ============================================================================
// VFA2 & LEGACY VFA1 BINARY DECODER + BOUNDED LRU INDEXED WEBGL2 PLAYER
// ============================================================================
async function loadVfaAnim(url, signal) {
  if (state.vfaCache.has(url)) {
    // Refresh LRU order in vfaCache
    const cached = state.vfaCache.get(url);
    state.vfaCache.delete(url);
    state.vfaCache.set(url, cached);
    return cached;
  }

  const resp = await fetch(url + '?v=' + encodeURIComponent(state.manifest?.updated_at || '1'), { signal });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${url}`);

  const rawBuf = await resp.arrayBuffer();
  const hdr = new Uint8Array(rawBuf, 0, 4);
  let arrayBuf = rawBuf;
  if (hdr[0] === 0x1f && hdr[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Browser lacks DecompressionStream(gzip) support');
    }
    const ds = new DecompressionStream('gzip');
    const decomp = new Blob([rawBuf]).stream().pipeThrough(ds);
    arrayBuf = await new Response(decomp).arrayBuffer();
  }

  const dv = new DataView(arrayBuf);
  const u8 = new Uint8Array(arrayBuf);
  const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);

  let clip;
  if (magic === 'VFA2') {
    const version = u8[4];
    const fps = u8[5] || 24;
    const flags = u8[6];
    const nFrames = dv.getUint16(8, true);
    const hitstopFrame = dv.getInt16(10, true);
    const hitstopMs = dv.getUint16(12, true);
    const endHoldMs = dv.getUint16(14, true);
    const voxelM = dv.getFloat32(16, true);
    const palLen = dv.getUint16(20, true);

    const isLoop = (flags & 0x01) !== 0;
    const hasAo = (flags & 0x02) !== 0;
    const hasEdgeConvex = (flags & 0x04) !== 0;
    const centeredXy = (flags & 0x08) !== 0;

    let off = 22;
    const palLin = new Float32Array(palLen * 3);
    for (let i = 0; i < palLen; i++) {
      palLin[i * 3] = SRGB_TO_LIN[u8[off++]];
      palLin[i * 3 + 1] = SRGB_TO_LIN[u8[off++]];
      palLin[i * 3 + 2] = SRGB_TO_LIN[u8[off++]];
    }

    const frames = new Array(nFrames);
    for (let fi = 0; fi < nFrames; fi++) {
      const nq = dv.getUint32(off, true); off += 4;
      const ox = dv.getInt16(off, true); off += 2;
      const oy = dv.getInt16(off, true); off += 2;
      const oz = dv.getInt16(off, true); off += 2;
      const fflags = u8[off++];
      const useU8Xyz = (fflags & 0x01) !== 0;
      const useU8Pal = (fflags & 0x02) !== 0;

      if (nq === 0) {
        frames[fi] = {
          nq: 0, ox, oy, oz,
          axisFlags: null, matId: null, ao4: null,
          xArr: null, yArr: null, zArr: null,
          duArr: null, dvArr: null, palIdx: null,
          built: null, bounds: null,
        };
        continue;
      }

      const axisFlags = u8.subarray(off, off + nq); off += nq;
      const matId = u8.subarray(off, off + nq); off += nq;
      const ao4 = hasAo ? u8.subarray(off, off + nq) : null;
      if (hasAo) off += nq;
      if (hasEdgeConvex) off += nq; // reserved for future shader micro-bevel

      let xArr, yArr, zArr;
      if (useU8Xyz) {
        xArr = u8.subarray(off, off + nq); off += nq;
        yArr = u8.subarray(off, off + nq); off += nq;
        zArr = u8.subarray(off, off + nq); off += nq;
      } else {
        xArr = new Int16Array(nq); for (let i = 0; i < nq; i++) { xArr[i] = dv.getInt16(off, true); off += 2; }
        yArr = new Int16Array(nq); for (let i = 0; i < nq; i++) { yArr[i] = dv.getInt16(off, true); off += 2; }
        zArr = new Int16Array(nq); for (let i = 0; i < nq; i++) { zArr[i] = dv.getInt16(off, true); off += 2; }
      }
      const duArr = u8.subarray(off, off + nq); off += nq;
      const dvArr = u8.subarray(off, off + nq); off += nq;

      let palIdx;
      if (useU8Pal) {
        palIdx = u8.subarray(off, off + nq); off += nq;
      } else {
        palIdx = new Uint16Array(nq); for (let i = 0; i < nq; i++) { palIdx[i] = dv.getUint16(off, true); off += 2; }
      }

      frames[fi] = {
        nq, ox, oy, oz,
        axisFlags, matId, ao4,
        xArr, yArr, zArr, duArr, dvArr, palIdx,
        built: null, bounds: null,
      };
    }

    clip = {
      version,
      fps,
      voxelM,
      nFrames,
      isLoop,
      hasAo,
      centeredXy,
      hitstopFrame,
      hitstopMs,
      endHoldMs,
      palLin,
      frames,
      lru: [],
    };
  } else if (magic === 'VFA1') {
    const flags = u8[5];
    const fps = u8[6] || 16;
    const voxelM = dv.getFloat32(8, true);
    const ox = dv.getInt16(12, true);
    const oy = dv.getInt16(14, true);
    const oz = dv.getInt16(16, true);
    const nFrames = dv.getUint16(18, true);
    const palLen = dv.getUint16(20, true);
    const useU8Xyz = (flags & 1) !== 0;
    const useU8Pal = (flags & 2) !== 0;
    const isLoop = (flags & 4) !== 0;

    let off = 22;
    const palLin = new Float32Array(palLen * 3);
    for (let i = 0; i < palLen; i++) {
      palLin[i * 3] = SRGB_TO_LIN[u8[off++]];
      palLin[i * 3 + 1] = SRGB_TO_LIN[u8[off++]];
      palLin[i * 3 + 2] = SRGB_TO_LIN[u8[off++]];
    }

    const frames = new Array(nFrames);
    for (let fi = 0; fi < nFrames; fi++) {
      const nq = dv.getUint32(off, true); off += 4;
      const meta = u8.subarray(off, off + nq); off += nq;
      let xArr, yArr, zArr;
      if (useU8Xyz) {
        xArr = u8.subarray(off, off + nq); off += nq;
        yArr = u8.subarray(off, off + nq); off += nq;
        zArr = u8.subarray(off, off + nq); off += nq;
      } else {
        xArr = new Uint16Array(nq); for (let i = 0; i < nq; i++) { xArr[i] = dv.getUint16(off, true); off += 2; }
        yArr = new Uint16Array(nq); for (let i = 0; i < nq; i++) { yArr[i] = dv.getUint16(off, true); off += 2; }
        zArr = new Uint16Array(nq); for (let i = 0; i < nq; i++) { zArr[i] = dv.getUint16(off, true); off += 2; }
      }
      const duArr = u8.subarray(off, off + nq); off += nq;
      const dvArr = u8.subarray(off, off + nq); off += nq;
      let palIdx;
      if (useU8Pal) {
        palIdx = u8.subarray(off, off + nq); off += nq;
      } else {
        palIdx = new Uint16Array(nq); for (let i = 0; i < nq; i++) { palIdx[i] = dv.getUint16(off, true); off += 2; }
      }
      frames[fi] = {
        nq, ox, oy, oz,
        meta,
        xArr, yArr, zArr, duArr, dvArr, palIdx,
        built: null, bounds: null,
      };
    }

    clip = {
      version: 1,
      fps,
      voxelM,
      nFrames,
      isLoop,
      hasAo: false,
      centeredXy: false,
      hitstopFrame: -1,
      hitstopMs: 0,
      endHoldMs: isLoop ? 0 : 260,
      palLin,
      frames,
      lru: [],
    };
  } else {
    throw new Error(`Invalid VFA magic: ${magic}`);
  }

  // Enforce bounded CPU decoded-clip cache (disposing any GPU geometries on evicted clip!)
  if (state.vfaCache.size >= MAX_CACHED_CLIPS) {
    const oldestKey = state.vfaCache.keys().next().value;
    if (oldestKey !== undefined) {
      const evicted = state.vfaCache.get(oldestKey);
      if (evicted && evicted !== state.vfaClip) {
        disposeClipGeometries(evicted);
        state.vfaCache.delete(oldestKey);
      }
    }
  }
  state.vfaCache.set(url, clip);
  return clip;
}

// Int8 normalized normal lookup in Three.js Y-up space for Blender axes 0..5:
// (+X, -X, +Y, -Y, +Z, -Z) -> (+X, -X, -Z, +Z, +Y, -Y)
const AXIS_NORM_I8 = [
  [127, 0, 0],
  [-127, 0, 0],
  [0, 0, -127],
  [0, 0, 127],
  [0, 127, 0],
  [0, -127, 0],
];

function touchClipLru(clip, frameIdx) {
  const lru = clip.lru;
  const pos = lru.indexOf(frameIdx);
  if (pos >= 0) lru.splice(pos, 1);
  lru.push(frameIdx);

  // Evict oldest built frames beyond MAX_BUILT_FRAMES (never evicting active frameIdx!)
  while (lru.length > MAX_BUILT_FRAMES) {
    let evIdxPos = 0;
    if (lru[evIdxPos] === frameIdx || lru[evIdxPos] === state.frameIdx) {
      evIdxPos = lru.findIndex((fi) => fi !== frameIdx && fi !== state.frameIdx);
      if (evIdxPos < 0) break;
    }
    const evFrameIdx = lru.splice(evIdxPos, 1)[0];
    const evFr = clip.frames[evFrameIdx];
    if (evFr && evFr.built) {
      disposeBuiltFrame(evFr.built);
      evFr.built = null;
    }
  }
}

function buildVfaFrameBuckets(clip, frameIdx) {
  const fr = clip.frames[frameIdx];
  if (fr.built) {
    touchClipLru(clip, frameIdx);
    return fr.built;
  }

  const nq = fr.nq;
  const geos = new Array(NUM_BUCKETS).fill(sharedEmptyGeo);
  if (nq === 0) {
    fr.built = { geos, bounds: null };
    touchClipLru(clip, frameIdx);
    return fr.built;
  }

  const isV2 = clip.version >= 2;
  const { voxelM, palLin, hasAo, centeredXy } = clip;
  const { ox, oy, oz, xArr, yArr, zArr, duArr, dvArr, palIdx } = fr;
  const xyShift = centeredXy ? -0.5 : 0.0;

  // Count quads across all 24 buckets (0..11 char, 12..23 VFX)
  const counts = new Int32Array(NUM_BUCKETS);
  if (isV2) {
    const { axisFlags, matId } = fr;
    for (let i = 0; i < nq; i++) {
      const m = matId[i] < NUM_PBR_MATS ? matId[i] : 0;
      const vfxOff = (axisFlags[i] & 0x08) !== 0 ? NUM_PBR_MATS : 0;
      counts[vfxOff + m]++;
    }
  } else {
    const { meta } = fr;
    for (let i = 0; i < nq; i++) {
      const rawM = meta[i] >> 3;
      const isVfx = rawM >= 4;
      const m = isVfx ? ((rawM - 4) & 3) : (rawM & 3);
      counts[(isVfx ? NUM_PBR_MATS : 0) + m]++;
    }
  }

  // Allocate compact indexed 4-vertex buffers ONLY for non-empty buckets!
  const posArr = new Array(NUM_BUCKETS);
  const nrmArr = new Array(NUM_BUCKETS);
  const colArr = new Array(NUM_BUCKETS);
  const idxArr = new Array(NUM_BUCKETS);
  const vCurs = new Int32Array(NUM_BUCKETS);
  const iCurs = new Int32Array(NUM_BUCKETS);

  for (let b = 0; b < NUM_BUCKETS; b++) {
    const c = counts[b];
    if (c === 0) continue;
    posArr[b] = new Float32Array(c * 12);
    nrmArr[b] = new Int8Array(c * 12);
    colArr[b] = new Uint16Array(c * 12);
    idxArr[b] = (c * 4 <= 65535) ? new Uint16Array(c * 6) : new Uint32Array(c * 6);
  }

  let minX = 1e9, minY = 1e9, minZ = 1e9;
  let maxX = -1e9, maxY = -1e9, maxZ = -1e9;

  const axisFlagsV2 = isV2 ? fr.axisFlags : null;
  const matIdV2 = isV2 ? fr.matId : null;
  const ao4V2 = (isV2 && hasAo) ? fr.ao4 : null;
  const metaV1 = isV2 ? null : fr.meta;

  for (let i = 0; i < nq; i++) {
    let ax, mat, isVfx, aoFlip;
    if (isV2) {
      const af = axisFlagsV2[i];
      ax = af & 7;
      isVfx = (af & 0x08) !== 0;
      aoFlip = (af & 0x10) !== 0;
      mat = matIdV2[i] < NUM_PBR_MATS ? matIdV2[i] : 0;
    } else {
      const m = metaV1[i];
      ax = m & 7;
      const rawM = m >> 3;
      isVfx = rawM >= 4;
      mat = isVfx ? ((rawM - 4) & 3) : (rawM & 3);
      aoFlip = false;
    }

    const b = (isVfx ? NUM_PBR_MATS : 0) + mat;
    const bx = xArr[i] + ox + xyShift;
    const by = yArr[i] + oy + xyShift;
    const bz = zArr[i] + oz;
    const du = duArr[i];
    const dv = dvArr[i];

    // Exact CCW outward-winding quad corners in Blender Z-up space:
    // - VFA2 matches `chargen/voxel/mesher.py` `_FACE_SPECS` exact (u, v) axes
    // - VFA1 preserves legacy VFA1 (u, v) axes for 100% backward compatibility
    let x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3;
    if (isV2) {
      if (ax === 0) { // +X: u=+Y, v=+Z
        x0 = x1 = x2 = x3 = bx;
        y0 = by; y1 = by + du; y2 = by + du; y3 = by;
        z0 = bz; z1 = bz; z2 = bz + dv; z3 = bz + dv;
      } else if (ax === 1) { // -X: u=+Z, v=+Y
        x0 = x1 = x2 = x3 = bx;
        y0 = by; y1 = by; y2 = by + dv; y3 = by + dv;
        z0 = bz; z1 = bz + du; z2 = bz + du; z3 = bz;
      } else if (ax === 2) { // +Y: u=+Z, v=+X
        y0 = y1 = y2 = y3 = by;
        x0 = bx; x1 = bx; x2 = bx + dv; x3 = bx + dv;
        z0 = bz; z1 = bz + du; z2 = bz + du; z3 = bz;
      } else if (ax === 3) { // -Y: u=+X, v=+Z
        y0 = y1 = y2 = y3 = by;
        x0 = bx; x1 = bx + du; x2 = bx + du; x3 = bx;
        z0 = bz; z1 = bz; z2 = bz + dv; z3 = bz + dv;
      } else if (ax === 4) { // +Z: u=+X, v=+Y
        z0 = z1 = z2 = z3 = bz;
        x0 = bx; x1 = bx + du; x2 = bx + du; x3 = bx;
        y0 = by; y1 = by; y2 = by + dv; y3 = by + dv;
      } else { // -Z: u=+Y, v=+X
        z0 = z1 = z2 = z3 = bz;
        x0 = bx; x1 = bx; x2 = bx + dv; x3 = bx + dv;
        y0 = by; y1 = by + du; y2 = by + du; y3 = by;
      }
    } else {
      if (ax === 0) {
        x0 = x1 = x2 = x3 = bx;
        y0 = by; y1 = by + du; y2 = by + du; y3 = by;
        z0 = bz; z1 = bz; z2 = bz + dv; z3 = bz + dv;
      } else if (ax === 1) {
        x0 = x1 = x2 = x3 = bx;
        y0 = by; y1 = by; y2 = by + du; y3 = by + du;
        z0 = bz; z1 = bz + dv; z2 = bz + dv; z3 = bz;
      } else if (ax === 2) {
        y0 = y1 = y2 = y3 = by;
        x0 = bx; x1 = bx; x2 = bx + du; x3 = bx + du;
        z0 = bz; z1 = bz + dv; z2 = bz + dv; z3 = bz;
      } else if (ax === 3) {
        y0 = y1 = y2 = y3 = by;
        x0 = bx; x1 = bx + du; x2 = bx + du; x3 = bx;
        z0 = bz; z1 = bz; z2 = bz + dv; z3 = bz + dv;
      } else if (ax === 4) {
        z0 = z1 = z2 = z3 = bz;
        x0 = bx; x1 = bx + du; x2 = bx + du; x3 = bx;
        y0 = by; y1 = by; y2 = by + dv; y3 = by + dv;
      } else {
        z0 = z1 = z2 = z3 = bz;
        x0 = bx; x1 = bx; x2 = bx + du; x3 = bx + du;
        y0 = by; y1 = by + dv; y2 = by + dv; y3 = by;
      }
    }

    // Proper rotation Blender Z-up (x, y, z) -> Three.js Y-up (x*vm, z*vm, -y*vm) (det = +1!)
    const p0x = x0 * voxelM, p0y = z0 * voxelM, p0z = -y0 * voxelM;
    const p1x = x1 * voxelM, p1y = z1 * voxelM, p1z = -y1 * voxelM;
    const p2x = x2 * voxelM, p2y = z2 * voxelM, p2z = -y2 * voxelM;
    const p3x = x3 * voxelM, p3y = z3 * voxelM, p3z = -y3 * voxelM;

    // Exact character bounding box (fixing inverted Z sign flip: min/max of p0 & p2!)
    if (!isVfx) {
      const xLo = p0x < p2x ? p0x : p2x;
      const xHi = p0x > p2x ? p0x : p2x;
      const yLo = p0y < p2y ? p0y : p2y;
      const yHi = p0y > p2y ? p0y : p2y;
      const zLo = p0z < p2z ? p0z : p2z;
      const zHi = p0z > p2z ? p0z : p2z;
      if (xLo < minX) minX = xLo; if (xHi > maxX) maxX = xHi;
      if (yLo < minY) minY = yLo; if (yHi > maxY) maxY = yHi;
      if (zLo < minZ) minZ = zLo; if (zHi > maxZ) maxZ = zHi;
    }

    const pArr = posArr[b];
    const nArr = nrmArr[b];
    const cArr = colArr[b];
    const iArr = idxArr[b];
    const vBase = vCurs[b];
    const o = vBase * 3;
    const io = iCurs[b];

    // Write 4 indexed vertices
    pArr[o] = p0x; pArr[o + 1] = p0y; pArr[o + 2] = p0z;
    pArr[o + 3] = p1x; pArr[o + 4] = p1y; pArr[o + 5] = p1z;
    pArr[o + 6] = p2x; pArr[o + 7] = p2y; pArr[o + 8] = p2z;
    pArr[o + 9] = p3x; pArr[o + 10] = p3y; pArr[o + 11] = p3z;

    const nrm = AXIS_NORM_I8[ax];
    nArr[o] = nrm[0]; nArr[o + 1] = nrm[1]; nArr[o + 2] = nrm[2];
    nArr[o + 3] = nrm[0]; nArr[o + 4] = nrm[1]; nArr[o + 5] = nrm[2];
    nArr[o + 6] = nrm[0]; nArr[o + 7] = nrm[1]; nArr[o + 8] = nrm[2];
    nArr[o + 9] = nrm[0]; nArr[o + 10] = nrm[1]; nArr[o + 11] = nrm[2];

    const pi3 = palIdx[i] * 3;
    const cr = palLin[pi3];
    const cg = palLin[pi3 + 1];
    const cb = palLin[pi3 + 2];

    // Multiply baked 4-corner 26-neighbor VoxelAO into linear vertex colors on AO-receiving materials!
    const aoW = MAT_AO_WEIGHT[mat];
    let ao0 = 1.0, ao1 = 1.0, ao2 = 1.0, ao3 = 1.0;
    if (ao4V2 && aoW > 0.0 && !isVfx) {
      const a = ao4V2[i];
      if (a !== 0xff) {
        if (aoW >= 0.999) {
          ao0 = AO_LEVEL_VALUES[a & 3];
          ao1 = AO_LEVEL_VALUES[(a >> 2) & 3];
          ao2 = AO_LEVEL_VALUES[(a >> 4) & 3];
          ao3 = AO_LEVEL_VALUES[(a >> 6) & 3];
        } else {
          const invW = 1.0 - aoW;
          ao0 = invW + aoW * AO_LEVEL_VALUES[a & 3];
          ao1 = invW + aoW * AO_LEVEL_VALUES[(a >> 2) & 3];
          ao2 = invW + aoW * AO_LEVEL_VALUES[(a >> 4) & 3];
          ao3 = invW + aoW * AO_LEVEL_VALUES[(a >> 6) & 3];
        }
      }
    }

    cArr[o] = Math.round(cr * ao0 * 65535);
    cArr[o + 1] = Math.round(cg * ao0 * 65535);
    cArr[o + 2] = Math.round(cb * ao0 * 65535);

    cArr[o + 3] = Math.round(cr * ao1 * 65535);
    cArr[o + 4] = Math.round(cg * ao1 * 65535);
    cArr[o + 5] = Math.round(cb * ao1 * 65535);

    cArr[o + 6] = Math.round(cr * ao2 * 65535);
    cArr[o + 7] = Math.round(cg * ao2 * 65535);
    cArr[o + 8] = Math.round(cb * ao2 * 65535);

    cArr[o + 9] = Math.round(cr * ao3 * 65535);
    cArr[o + 10] = Math.round(cg * ao3 * 65535);
    cArr[o + 11] = Math.round(cb * ao3 * 65535);

    // AO-anisotropy diagonal split: pick brighter diagonal cleanly!
    if (aoFlip) {
      iArr[io] = vBase + 1; iArr[io + 1] = vBase + 2; iArr[io + 2] = vBase + 3;
      iArr[io + 3] = vBase + 1; iArr[io + 4] = vBase + 3; iArr[io + 5] = vBase;
    } else {
      iArr[io] = vBase; iArr[io + 1] = vBase + 1; iArr[io + 2] = vBase + 2;
      iArr[io + 3] = vBase; iArr[io + 4] = vBase + 2; iArr[io + 5] = vBase + 3;
    }

    vCurs[b] = vBase + 4;
    iCurs[b] = io + 6;
  }

  for (let b = 0; b < NUM_BUCKETS; b++) {
    if (counts[b] === 0) continue;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(posArr[b], 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nrmArr[b], 3, true));
    g.setAttribute('color', new THREE.BufferAttribute(colArr[b], 3, true));
    g.setIndex(new THREE.BufferAttribute(idxArr[b], 1));
    geos[b] = g;
  }

  const bounds = minX < maxX ? {
    center: new THREE.Vector3(0.5 * (minX + maxX), 0.5 * (minY + maxY), 0.5 * (minZ + maxZ)),
    height: Math.max(0.8, maxY - minY),
    radius: Math.max(0.8, 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ)),
  } : null;

  fr.bounds = bounds;
  fr.built = { geos, bounds };
  touchClipLru(clip, frameIdx);
  return fr.built;
}

function getVfaFrameDurationSec(clip, frameIdx) {
  const baseSec = 1.0 / Math.max(1, clip.fps || 24);
  if (clip.hitstopFrame >= 0 && frameIdx === clip.hitstopFrame && clip.hitstopMs > 0) {
    return clip.hitstopMs / 1000.0;
  }
  if (!clip.isLoop && frameIdx === clip.nFrames - 1 && clip.endHoldMs > 0) {
    return clip.endHoldMs / 1000.0;
  }
  return baseSec;
}

function showVfaFrame(idx) {
  const clip = state.vfaClip;
  if (!clip || !vfaMeshes || clip.nFrames <= 0) return;
  const f = ((idx % clip.nFrames) + clip.nFrames) % clip.nFrames;
  state.frameIdx = f;
  const built = buildVfaFrameBuckets(clip, f);
  for (let b = 0; b < NUM_BUCKETS; b++) {
    const g = built.geos[b] || sharedEmptyGeo;
    const mesh = vfaMeshes[b];
    mesh.geometry = g;
    const isVfx = b >= NUM_PBR_MATS;
    const hasGeo = g !== sharedEmptyGeo;
    mesh.visible = hasGeo && (!isVfx || (state.showVfx && !state.silhouette));
  }
  const scrubber = document.getElementById('frame-scrubber');
  scrubber.value = String(f);
  const activeStyle = getActiveWeaponStyleObj();
  const poseNames = state.selectedClip === '_poses' ? (activeStyle?.poses?.pose_names || state.classObj?.poses?.pose_names || []) : null;
  const label = poseNames && poseNames[f]
    ? `${poseNames[f]} (${f + 1}/${clip.nFrames})`
    : `f${String(f).padStart(2, '0')} / ${clip.nFrames - 1}`;
  document.getElementById('frame-readout').textContent = label;
}

function isViewportVisible() {
  if (document.hidden) return false;
  if (state.mediaTab !== '3d') return false;
  const studio = document.getElementById('view-studio');
  return Boolean(studio && studio.classList.contains('active'));
}

function renderViewport() {
  if (state.silhouette || !composer) {
    const prevTM = renderer.toneMapping;
    if (state.silhouette) renderer.toneMapping = THREE.NoToneMapping;
    renderer.render(scene, camera);
    renderer.toneMapping = prevTM;
  } else {
    composer.render();
  }
}

function animateLoop(now) {
  requestAnimationFrame(animateLoop);
  const dt = Math.min(0.1, Math.max(0, (now - lastTime) / 1000));
  lastTime = now;

  // Pause 3D rendering completely when Studio or 3D viewport is hidden (saves GPU/battery!)
  if (!isViewportVisible()) return;

  if (state.autoSpin) {
    stageRoot.rotation.y += dt * 0.65;
  }

  if (state.vfaClip && state.playing && state.vfaClip.nFrames > 1) {
    state.frameAccum += dt * state.speed;
    let steps = 0;
    while (steps < 4) {
      const fDur = getVfaFrameDurationSec(state.vfaClip, state.frameIdx);
      if (state.frameAccum < fDur) break;
      state.frameAccum -= fDur;
      showVfaFrame(state.frameIdx + 1);
      steps++;
    }
    if (steps >= 4) state.frameAccum = 0;
  }

  controls.update();
  renderViewport();
}

// ============================================================================
// SCENE LOADING: STATIC RIG + LIVE WEAPON SWAP vs 3D VFA2 ANIMATION vs WEAPON
// ============================================================================
async function loadCharacterStaticRig(resetCam = false, loadCtx = null) {
  const cl = state.classObj;
  if (!cl) return;
  const { token } = loadCtx || beginAsyncLoad();
  setLoading(true, 'Loading 3D Voxel Character Rig…');
  document.getElementById('anim-transport').style.display = 'none';
  document.getElementById('media-3d').classList.add('no-transport');

  try {
    const useBody = Boolean(cl.body_glb);
    const rootUrl = useBody ? cl.body_glb : cl.mounted_glb;
    if (!rootUrl) throw new Error('No 3D GLB exported yet for this character');

    const bodyScene = await loadGLB(rootUrl);
    if (token !== loadToken) return;

    // Preload chosen weapons before mutating stage (eliminating half-mounted flashes!)
    const mountedAttachments = [];
    if (useBody) {
      for (const slot of ['weapon_r', 'shield_l']) {
        const wId = state.loadout[slot];
        if (!wId) continue;
        const wObj = state.manifest.weapons.find((w) => w.id === wId);
        if (wObj?.glb) {
          setLoading(true, `Mounting ${wObj.name}…`);
          const wScene = await loadGLB(wObj.glb);
          if (token !== loadToken) return;
          mountedAttachments.push({ slot, wScene });
        }
      }
    }

    clearStage();
    stageRoot.rotation.y = 0;
    stageRoot.add(bodyScene);

    if (useBody) {
      for (const slot of ['weapon_r', 'shield_l']) {
        const sockNode = bodyScene.getObjectByName(slot);
        if (!sockNode) continue;
        while (sockNode.children.length > 0) sockNode.remove(sockNode.children[0]);
      }
      for (const { slot, wScene } of mountedAttachments) {
        const sockNode = bodyScene.getObjectByName(slot);
        if (sockNode) sockNode.add(wScene);
      }
    }

    computeObjectBounds(bodyScene);
    applySilhouetteAndToggles();
    if (resetCam) setCameraPreset('threequarter');
    const eqNames = [state.loadout.weapon_r, state.loadout.shield_l]
      .filter(Boolean)
      .map((id) => state.manifest.weapons.find((w) => w.id === id)?.name || id)
      .join(' + ');
    document.getElementById('hud-mode-label').textContent = `3D Rig · ${eqNames || 'Unarmed'}`;
  } catch (err) {
    if (token !== loadToken || err?.name === 'AbortError') return;
    document.getElementById('hud-mode-label').textContent = `Load error: ${err.message}`;
  } finally {
    if (token === loadToken) setLoading(false);
  }
}

async function loadCharacterVfaClip(vfanimUrl, label, isPoses = false, resetCam = false, loadCtx = null) {
  const { token, signal } = loadCtx || beginAsyncLoad();
  setLoading(true, `Streaming 3D Volumetric Animation (${label})…`);
  try {
    const clip = await loadVfaAnim(vfanimUrl, signal);
    if (token !== loadToken) return;

    clearStage();
    stageRoot.rotation.y = 0;
    state.vfaClip = clip;
    state.frameIdx = 0;
    state.frameAccum = 0;
    state.playing = !isPoses;

    vfaGroup = new THREE.Group();
    vfaMeshes = new Array(NUM_BUCKETS);
    for (let b = 0; b < NUM_BUCKETS; b++) {
      const matIdx = b % NUM_PBR_MATS;
      const isVfx = b >= NUM_PBR_MATS;
      const mat = VFA_MATS[matIdx];
      const mesh = new THREE.Mesh(sharedEmptyGeo, mat);
      const isEmOrVoid = MAT_IS_EMISSIVE_OR_VOID[matIdx] === 1;
      mesh.castShadow = !isVfx && !isEmOrVoid;
      mesh.receiveShadow = !isEmOrVoid;
      mesh.userData.isVfx = isVfx;
      mesh.visible = false;
      ORIG_MATS.set(mesh, mat);
      vfaMeshes[b] = mesh;
      vfaGroup.add(mesh);
    }
    stageRoot.add(vfaGroup);

    const scrubber = document.getElementById('frame-scrubber');
    scrubber.min = '0';
    scrubber.max = String(Math.max(0, clip.nFrames - 1));
    document.getElementById('anim-transport').style.display = 'flex';
    document.getElementById('media-3d').classList.remove('no-transport');
    document.getElementById('btn-play').textContent = state.playing ? '⏸' : '▶';

    showVfaFrame(0);
    const b0 = clip.frames[0]?.bounds;
    if (b0) {
      currentBounds = b0;
      updateStudioRigForBounds();
    }
    applySilhouetteAndToggles();
    if (resetCam) setCameraPreset('threequarter');
    const verTag = clip.version >= 2 ? 'VFA2' : 'VFA1';
    document.getElementById('hud-mode-label').textContent = `3D ${verTag} · ${label} (${clip.nFrames}f @ ${clip.fps}fps)`;
  } catch (err) {
    if (token !== loadToken || err?.name === 'AbortError') return;
    document.getElementById('hud-mode-label').textContent = `3D anim unavailable: ${err.message}`;
  } finally {
    if (token === loadToken) setLoading(false);
  }
}

async function loadStandaloneWeapon(wObj) {
  const { token } = beginAsyncLoad();
  setLoading(true, `Loading ${wObj.name}…`);
  document.getElementById('anim-transport').style.display = 'none';
  document.getElementById('media-3d').classList.add('no-transport');
  try {
    if (!wObj.glb) throw new Error('No 3D GLB available yet');
    const wScene = await loadGLB(wObj.glb);
    if (token !== loadToken) return;

    clearStage();
    stageRoot.rotation.y = 0;
    stageRoot.add(wScene);
    computeObjectBounds(wScene);
    applySilhouetteAndToggles();
    setCameraPreset('threequarter');
    document.getElementById('hud-mode-label').textContent = `3D Weapon · ${wObj.name}`;
  } catch (err) {
    if (token !== loadToken || err?.name === 'AbortError') return;
    document.getElementById('hud-mode-label').textContent = `Load error: ${err.message}`;
  } finally {
    if (token === loadToken) setLoading(false);
  }
}

// ============================================================================
// UI RENDERING: ROSTERS, STUDIO, MEDIA TABS & BLIND CRITIC DRAWER (HTML-SAFE!)
// ============================================================================
function getActiveWeaponStyleObj() {
  const cl = state.classObj;
  if (!cl) return null;
  const styles = cl.weapon_styles;
  if (Array.isArray(styles) && styles.length > 0) {
    return styles.find((s) => s.weapon_type === state.weaponStyle) || styles[0];
  }
  return {
    weapon_type: cl.clips?.[0]?.weapon_type || cl.allowed_weapon_types?.[0] || '',
    poses: cl.poses || null,
    clips: cl.clips || [],
    progress: cl.progress || { approved_clips: 0, total_clips: 22 },
  };
}

function verdictBadgeHtml(crit) {
  if (!crit) return `<span class="badge badge-neutral">Pending</span>`;
  if (crit.approved) return `<span class="badge badge-green">✓ ${Number(crit.average_score || 0).toFixed(1)}</span>`;
  return `<span class="badge badge-amber">WIP ${Number(crit.average_score || 0).toFixed(1)}</span>`;
}

function renderCharactersGrid() {
  const grid = document.getElementById('characters-grid');
  grid.innerHTML = '';
  for (const ch of state.manifest.characters) {
    const cl = ch.classes[0];
    const prog = cl?.progress || { approved_clips: 0, total_clips: 22 };
    const pct = Math.min(100, Math.round((100 * prog.approved_clips) / Math.max(1, prog.total_clips)));
    const card = document.createElement('div');
    card.className = 'roster-card';
    const isPixel = ch.thumbnail && ch.thumbnail.includes('/portraits/');
    card.innerHTML = `
      <div class="card-thumb">
        ${ch.thumbnail ? `<img src="${escAttr(ch.thumbnail)}" class="${isPixel ? 'pixel-art' : ''}" alt="${escAttr(ch.name)}" />` : '<span class="muted">No preview</span>'}
        <div class="card-badges">
          ${prog.model_approved ? '<span class="badge badge-green">Model ✓</span>' : '<span class="badge badge-amber">Model WIP</span>'}
          ${prog.portrait_approved ? '<span class="badge badge-green">Portraits ✓</span>' : ''}
        </div>
      </div>
      <div class="card-body">
        <div class="card-title">${escHtml(ch.name)}</div>
        <div class="card-sub">${escHtml(ch.archetype || cl?.class_id || '')}</div>
        <div class="card-desc">${escHtml(ch.summary || '')}</div>
        <div class="progress-bar-wrap">
          <div class="progress-bar-row">
            <span>Battle Animations Approved</span>
            <strong>${Number(prog.approved_clips || 0)} / ${Number(prog.total_clips || 0)} (${pct}%)</strong>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
        </div>
      </div>
    `;
    card.onclick = () => openCharacterStudio(ch.id);
    grid.appendChild(card);
  }
}

function renderWeaponsGrid() {
  const filtersEl = document.getElementById('weapon-type-filters');
  const types = ['all', ...new Set(state.manifest.weapons.map((w) => w.weapon_type))];
  filtersEl.innerHTML = '';
  for (const t of types) {
    const btn = document.createElement('button');
    btn.className = `pill ${state.weaponFilter === t ? 'active' : ''}`;
    btn.textContent = t === 'all' ? 'All Types' : t;
    btn.onclick = () => { state.weaponFilter = t; renderWeaponsGrid(); };
    filtersEl.appendChild(btn);
  }

  const grid = document.getElementById('weapons-grid');
  grid.innerHTML = '';
  const items = state.manifest.weapons.filter((w) => state.weaponFilter === 'all' || w.weapon_type === state.weaponFilter);
  for (const w of items) {
    const card = document.createElement('div');
    card.className = 'roster-card';
    card.innerHTML = `
      <div class="card-thumb">
        ${w.turnaround ? `<img src="${escAttr(w.turnaround)}" alt="${escAttr(w.name)}" />` : '<span class="muted">3D Weapon</span>'}
        <div class="card-badges">
          <span class="badge badge-neutral">${escHtml(w.weapon_type)}</span>
          ${verdictBadgeHtml(w.critique)}
        </div>
      </div>
      <div class="card-body">
        <div class="card-title">${escHtml(w.name)}</div>
        <div class="card-sub">Socket: <code>${escHtml(w.socket)}</code></div>
        <div class="card-desc">${escHtml(w.summary || '')}</div>
      </div>
    `;
    card.onclick = () => openWeaponStudio(w.id);
    grid.appendChild(card);
  }
}

function renderIterationsFeed() {
  const list = document.getElementById('iterations-list');
  list.innerHTML = '';
  if (!state.iterations.length) {
    list.innerHTML = '<div class="muted">No iterations pushed yet.</div>';
    return;
  }
  for (const it of state.iterations) {
    const row = document.createElement('div');
    row.className = 'feed-item';
    const dt = new Date(it.timestamp).toLocaleString();
    row.innerHTML = `
      <div>
        <div class="feed-note">${escHtml(it.note)}</div>
        <div class="feed-meta">${escHtml(dt)} · stage <code>${escHtml(it.stage || 'sync')}</code> · Global Approved Clips: <strong>${escHtml(it.approved_clips ?? '—')}/${escHtml(it.total_clips ?? '—')}</strong></div>
      </div>
      ${it.character ? `<button class="btn btn-ghost">Inspect →</button>` : ''}
    `;
    if (it.character) {
      row.querySelector('button').onclick = () => openCharacterStudio(it.character, it.clip || null);
    }
    list.appendChild(row);
  }
}

function renderCriticDrawer(stageLabel, crit) {
  document.getElementById('critic-stage-label').textContent = stageLabel;
  const badge = document.getElementById('critic-badge');
  const hero = document.getElementById('critic-score-hero');
  const bars = document.getElementById('critic-bars');
  const sum = document.getElementById('critic-summary');
  const meta = document.getElementById('critic-meta');
  const issues = document.getElementById('critic-issues');
  const strengths = document.getElementById('critic-strengths');

  if (!crit) {
    badge.className = 'verdict-pill badge-neutral';
    badge.textContent = 'NO VERDICT YET';
    hero.innerHTML = '';
    bars.innerHTML = '';
    sum.textContent = 'Not yet evaluated by the Blind Critic panel.';
    meta.innerHTML = '';
    issues.innerHTML = '';
    strengths.innerHTML = '';
    return;
  }

  badge.className = `verdict-pill ${crit.approved ? 'badge-green' : 'badge-amber'}`;
  badge.textContent = crit.approved ? '✓ APPROVED' : 'NEEDS REVISION';
  hero.innerHTML = `<span class="score-big">${Number(crit.average_score || 0).toFixed(1)}</span><span class="score-outof">/ 10</span>`;

  const ic = crit.issue_counts || {};
  meta.innerHTML = `
    <span>Critical: <strong>${Number(ic.critical || 0)}</strong></span>
    <span>Major: <strong>${Number(ic.major || 0)}</strong></span>
    <span>Minor: <strong>${Number(ic.minor || 0)}</strong></span>
    ${crit.inspected_views_count ? `<span>Free-Cam Views: <strong>${Number(crit.inspected_views_count)}</strong></span>` : ''}
  `;

  bars.innerHTML = '';
  for (const [k, val] of Object.entries(crit.scores || {})) {
    const numVal = Number(val || 0);
    const pct = Math.max(0, Math.min(100, numVal * 10));
    const col = numVal >= 8 ? '#4ade80' : (numVal >= 6 ? '#fbbf24' : '#f87171');
    const r = document.createElement('div');
    r.className = 'bar-row';
    r.innerHTML = `
      <div class="bar-lbl"><span>${escHtml(k.replace(/_/g, ' '))}</span><strong>${escHtml(numVal)}/10</strong></div>
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${col}"></div></div>
    `;
    bars.appendChild(r);
  }

  sum.textContent = crit.summary || '';

  issues.innerHTML = '';
  for (const iss of (crit.issues || [])) {
    const box = document.createElement('div');
    box.className = `issue-box ${iss.severity === 'minor' ? 'minor' : ''}`;
    const hdrText = `[${String(iss.severity || '').toUpperCase()}${iss.panel ? ' · ' + iss.panel : ''}] ${iss.location || iss.target || ''}`;
    box.innerHTML = `
      <div class="issue-hdr">${escHtml(hdrText)}</div>
      <div>${escHtml(iss.problem || '')}</div>
      ${iss.fix ? `<div class="issue-fix"><strong>Fix:</strong> ${escHtml(iss.fix)}</div>` : ''}
    `;
    issues.appendChild(box);
  }

  strengths.innerHTML = '';
  for (const st of (crit.strengths || [])) {
    const li = document.createElement('li');
    li.textContent = st;
    strengths.appendChild(li);
  }
}

function renderActiveCriticDrawer() {
  if (state.mode === 'weapon' && state.weaponObj) {
    renderCriticDrawer(`Weapon: ${state.weaponObj.name}`, state.weaponObj.critique);
    return;
  }
  const cl = state.classObj;
  const ch = state.charObj;
  if (!cl || !ch) return;

  if (state.mediaTab === 'portraits') {
    const nEmo = ch.portraits?.emotions?.length || 12;
    renderCriticDrawer(`2D Pixel Portraits (${nEmo} Emotions)`, ch.portraits?.critique || null);
    return;
  }

  const activeStyle = getActiveWeaponStyleObj();
  if (state.selectedClip === null) {
    renderCriticDrawer(`Battle 3D Model (${cl.class_id})`, cl.model_critique);
  } else if (state.selectedClip === '_poses') {
    const posesObj = activeStyle?.poses || cl.poses;
    renderCriticDrawer('5 Canonical Anchor Poses', posesObj?.critique || null);
  } else if (typeof state.selectedClip === 'object') {
    const c = state.selectedClip;
    renderCriticDrawer(`Clip: ${c.name} (${c.start_pose} → ${c.end_pose})`, c.critique);
  }
}

function populateVariantSelects() {
  const ch = state.charObj;
  const cl = state.classObj;
  const card = document.getElementById('variant-card');
  const clGroup = document.getElementById('class-select-group');
  const wsGroup = document.getElementById('wstyle-select-group');
  const selCl = document.getElementById('sel-char-class');
  const selWs = document.getElementById('sel-weapon-style');
  if (!card || !ch || !cl) return;

  const hasMultiClass = ch.classes.length > 1;
  const styles = Array.isArray(cl.weapon_styles) ? cl.weapon_styles : [];
  const hasMultiStyle = styles.length > 1;

  card.style.display = (hasMultiClass || hasMultiStyle) ? 'block' : 'none';
  clGroup.style.display = hasMultiClass ? 'block' : 'none';
  wsGroup.style.display = hasMultiStyle ? 'block' : 'none';

  if (hasMultiClass) {
    selCl.innerHTML = '';
    for (const c of ch.classes) {
      const o = document.createElement('option');
      o.value = c.class_id;
      o.textContent = c.class_id;
      selCl.appendChild(o);
    }
    selCl.value = cl.class_id;
  }
  if (hasMultiStyle) {
    selWs.innerHTML = '';
    for (const st of styles) {
      const o = document.createElement('option');
      o.value = st.weapon_type;
      o.textContent = `${st.weapon_type} (${st.progress?.approved_clips || 0}/${st.progress?.total_clips || 22})`;
      selWs.appendChild(o);
    }
    selWs.value = state.weaponStyle || styles[0].weapon_type;
  }
}

function populateEquipmentSelects() {
  const cl = state.classObj;
  const selR = document.getElementById('sel-weapon-r');
  const selL = document.getElementById('sel-shield-l');
  const allowed = new Set(cl.allowed_weapon_types || []);

  function fillSelect(sel, socketName, currentId) {
    sel.innerHTML = '';
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = socketName === 'weapon_r' ? '— Unarmed (Body Only) —' : '— None —';
    sel.appendChild(noneOpt);

    const compat = state.manifest.weapons.filter((w) => w.socket === socketName && (socketName === 'shield_l' || allowed.has(w.weapon_type)));
    const other = state.manifest.weapons.filter((w) => !compat.includes(w) && w.socket === socketName);

    if (compat.length) {
      const grp = document.createElement('optgroup');
      grp.label = 'Compatible for Character';
      compat.forEach((w) => {
        const o = document.createElement('option');
        o.value = w.id; o.textContent = `${w.name} (${w.weapon_type})`;
        grp.appendChild(o);
      });
      sel.appendChild(grp);
    }
    if (other.length) {
      const grp = document.createElement('optgroup');
      grp.label = 'Other Armory Weapons';
      other.forEach((w) => {
        const o = document.createElement('option');
        o.value = w.id; o.textContent = `${w.name} (${w.weapon_type})`;
        grp.appendChild(o);
      });
      sel.appendChild(grp);
    }
    sel.value = currentId || '';
  }

  fillSelect(selR, 'weapon_r', state.loadout.weapon_r);
  fillSelect(selL, 'shield_l', state.loadout.shield_l);
}

function renderAnimationList() {
  const cl = state.classObj;
  const activeStyle = getActiveWeaponStyleObj();
  const list = document.getElementById('anim-list');
  list.innerHTML = '';
  const prog = activeStyle?.progress || cl.progress;
  document.getElementById('studio-progress-badge').textContent =
    `${prog.approved_clips}/${prog.total_clips} ✓`;

  // Entry 1: Static 3D Rig (Live Modular Weapon Swap)
  const rigBtn = document.createElement('button');
  rigBtn.className = `anim-item ${state.selectedClip === null ? 'active' : ''}`;
  rigBtn.innerHTML = `
    <span class="anim-name"><span class="dot ${cl.model_critique?.approved ? 'dot-green' : 'dot-amber'}"></span>Static 3D Rig (Weapon Swap)</span>
    <span class="anim-score">${cl.model_critique ? Number(cl.model_critique.average_score || 0).toFixed(1) : '3D'}</span>
  `;
  rigBtn.onclick = () => selectCharacterClip(null);
  list.appendChild(rigBtn);

  // Entry 2: 5 Canonical Anchor Poses
  const posesObj = activeStyle?.poses || cl.poses;
  if (posesObj && (posesObj.vfanim || posesObj.sheet)) {
    const pBtn = document.createElement('button');
    const pCrit = posesObj.critique;
    pBtn.className = `anim-item ${state.selectedClip === '_poses' ? 'active' : ''}`;
    pBtn.innerHTML = `
      <span class="anim-name"><span class="dot ${pCrit?.approved ? 'dot-green' : (pCrit ? 'dot-amber' : 'dot-gray')}"></span>5 Anchor Poses</span>
      <span class="anim-score">${pCrit ? Number(pCrit.average_score || 0).toFixed(1) : '—'}</span>
    `;
    pBtn.onclick = () => selectCharacterClip('_poses');
    list.appendChild(pBtn);
  }

  // Group battle clips for the active weapon style
  const groups = new Map();
  for (const clip of (activeStyle?.clips || cl.clips || [])) {
    const g = clip.group || 'combat';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(clip);
  }

  for (const [gName, items] of groups.entries()) {
    const hdr = document.createElement('div');
    hdr.className = 'anim-group-hdr';
    hdr.textContent = gName;
    list.appendChild(hdr);
    for (const clip of items) {
      const btn = document.createElement('button');
      const isAct = state.selectedClip
        && typeof state.selectedClip === 'object'
        && state.selectedClip.name === clip.name
        && (state.selectedClip.weapon_type || '') === (clip.weapon_type || '');
      btn.className = `anim-item ${isAct ? 'active' : ''}`;
      const cr = clip.critique;
      const dotCls = cr?.approved ? 'dot-green' : (cr ? 'dot-amber' : 'dot-gray');
      const tag3d = clip.vfanim ? '' : ' (GIF)';
      btn.innerHTML = `
        <span class="anim-name"><span class="dot ${dotCls}"></span>${escHtml(clip.name)}${escHtml(tag3d)}</span>
        <span class="anim-score">${cr ? Number(cr.average_score || 0).toFixed(1) : '—'}</span>
      `;
      btn.onclick = () => selectCharacterClip(clip);
      list.appendChild(btn);
    }
  }
}

function updateMediaViews() {
  const cl = state.classObj;
  const ch = state.charObj;
  const w = state.weaponObj;

  ['3d', 'gif', 'sheet', 'turnaround', 'portraits'].forEach((m) => {
    const el = document.getElementById(`media-${m}`);
    if (el) el.style.display = state.mediaTab === m ? (m === '3d' ? 'block' : 'flex') : 'none';
  });
  document.querySelectorAll('#media-switcher .pill').forEach((btn) => {
    const m = btn.dataset.media;
    btn.classList.toggle('active', m === state.mediaTab);
    if (state.mode === 'weapon') {
      btn.style.display = (m === '3d' || m === 'turnaround') ? '' : 'none';
    } else {
      btn.style.display = '';
    }
  });

  if (state.mediaTab === '3d') {
    resizeViewport();
  }
  updateVfxToggleVisibility();

  if (state.mode === 'weapon' && w) {
    document.getElementById('img-turnaround').src = w.turnaround || '';
    return;
  }

  if (!cl || !ch) return;
  document.getElementById('img-turnaround').src = cl.turnaround || '';

  const activeStyle = getActiveWeaponStyleObj();
  const posesObj = activeStyle?.poses || cl.poses;
  const clipObj = (state.selectedClip && typeof state.selectedClip === 'object') ? state.selectedClip : null;
  if (clipObj) {
    document.getElementById('img-gif').src = clipObj.gif || '';
    document.getElementById('cap-gif').textContent = clipObj.gif
      ? `${ch.name} — ${clipObj.name} (${clipObj.start_pose} → ${clipObj.end_pose})`
      : 'No Blender GIF rendered for this clip yet.';
    document.getElementById('img-sheet').src = clipObj.sheet || '';
  } else if (state.selectedClip === '_poses') {
    document.getElementById('img-gif').src = posesObj?.sheet || '';
    document.getElementById('cap-gif').textContent = '5 Canonical Anchor Poses';
    document.getElementById('img-sheet').src = posesObj?.sheet || '';
  } else {
    document.getElementById('img-gif').src = cl.turnaround || '';
    document.getElementById('cap-gif').textContent = 'Select an animation clip on the left to view its Blender HD GIF.';
    document.getElementById('img-sheet').src = cl.turnaround || '';
  }

  // Portraits tab (HTML-escaped!)
  const pGrid = document.getElementById('portraits-grid');
  pGrid.innerHTML = '';
  for (const emo of (ch.portraits?.emotions || [])) {
    const tile = document.createElement('div');
    tile.className = 'portrait-tile';
    tile.innerHTML = `<img src="${escAttr(emo.path)}" alt="${escAttr(emo.name)}" /><span>${escHtml(emo.name)}</span>`;
    pGrid.appendChild(tile);
  }
  const dlg = document.getElementById('img-dialogue-preview');
  if (ch.portraits?.dialogue) {
    dlg.src = ch.portraits.dialogue;
    dlg.style.display = 'block';
  } else {
    dlg.style.display = 'none';
  }
}

async function selectCharacterClip(clipChoice, resetCam = false) {
  const loadCtx = beginAsyncLoad();
  state.selectedClip = clipChoice;
  renderAnimationList();
  updateMediaViews();
  renderActiveCriticDrawer();

  const cl = state.classObj;
  const activeStyle = getActiveWeaponStyleObj();
  const posesObj = activeStyle?.poses || cl.poses;

  if (clipChoice === null) {
    await loadCharacterStaticRig(resetCam, loadCtx);
  } else if (clipChoice === '_poses') {
    if (posesObj?.vfanim) {
      await loadCharacterVfaClip(posesObj.vfanim, '5 Anchor Poses', true, resetCam, loadCtx);
    } else {
      state.mediaTab = 'sheet';
      updateMediaViews();
    }
  } else {
    if (clipChoice.vfanim) {
      await loadCharacterVfaClip(clipChoice.vfanim, clipChoice.name, false, resetCam, loadCtx);
    } else if (clipChoice.gif) {
      state.mediaTab = 'gif';
      updateMediaViews();
    }
  }
}

async function openCharacterStudio(charId, initialClipName = null, initialClassId = null, initialStyle = null) {
  const ch = state.manifest.characters.find((c) => c.id === charId);
  if (!ch || !ch.classes.length) return;
  const cl = (initialClassId ? ch.classes.find((c) => c.class_id === initialClassId) : null) || ch.classes[0];
  const styles = Array.isArray(cl.weapon_styles) ? cl.weapon_styles : [];

  state.mode = 'character';
  state.charObj = ch;
  state.classObj = cl;
  state.weaponStyle = initialStyle || styles[0]?.weapon_type || cl.allowed_weapon_types?.[0] || null;
  state.weaponObj = null;
  state.mediaTab = '3d';
  state.loadout = { ...(cl.default_loadout || { weapon_r: null, shield_l: null }) };

  showSection('studio');
  document.getElementById('studio-title').textContent = ch.name;
  document.getElementById('studio-subtitle').textContent = `${ch.archetype || ''} · ${cl.rig_summary?.total_voxels ? cl.rig_summary.total_voxels.toLocaleString() + ' voxels' : 'HD Voxel 3D'}`;
  document.getElementById('equipment-card').style.display = 'block';
  document.getElementById('animations-card').style.display = 'block';
  document.getElementById('weapon-meta-card').style.display = 'none';

  populateVariantSelects();
  populateEquipmentSelects();

  // Support `_poses` deep-linking from Live Iterations Feed as well as named battle clips!
  let startChoice = null;
  if (initialClipName === '_poses') {
    startChoice = '_poses';
  } else if (initialClipName) {
    const activeStyleObj = getActiveWeaponStyleObj();
    startChoice = (activeStyleObj?.clips || []).find((c) => c.name === initialClipName)
      || cl.clips.find((c) => c.name === initialClipName)
      || null;
    if (startChoice && startChoice.weapon_type) {
      state.weaponStyle = startChoice.weapon_type;
      populateVariantSelects();
    }
  }
  await selectCharacterClip(startChoice, true);
}

async function openWeaponStudio(weaponId) {
  const w = state.manifest.weapons.find((x) => x.id === weaponId);
  if (!w) return;
  state.mode = 'weapon';
  state.weaponObj = w;
  state.charObj = null;
  state.classObj = null;
  state.weaponStyle = null;
  state.selectedClip = null;
  state.mediaTab = '3d';

  showSection('studio');
  document.getElementById('studio-title').textContent = w.name;
  document.getElementById('studio-subtitle').textContent = `Modular ${w.weapon_type} · Socket: ${w.socket}`;
  document.getElementById('variant-card').style.display = 'none';
  document.getElementById('equipment-card').style.display = 'none';
  document.getElementById('animations-card').style.display = 'none';
  document.getElementById('weapon-meta-card').style.display = 'block';
  document.getElementById('weapon-meta-body').innerHTML = `
    <p style="margin-bottom:8px">${escHtml(w.summary || '')}</p>
    <div class="muted">Type: <code>${escHtml(w.weapon_type)}</code> · ID: <code>${escHtml(w.weapon_id)}</code> · Socket: <code>${escHtml(w.socket)}</code></div>
  `;

  updateMediaViews();
  renderActiveCriticDrawer();
  await loadStandaloneWeapon(w);
}

function showSection(which) {
  document.querySelectorAll('.view-section').forEach((s) => s.classList.remove('active'));
  document.getElementById('view-studio').classList.remove('active');
  if (which === 'studio') {
    document.getElementById('view-studio').classList.add('active');
    resizeViewport();
  } else {
    state.activeTab = which;
    document.getElementById(`view-${which}`).classList.add('active');
    document.querySelectorAll('.nav-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === which));
  }
}

// ============================================================================
// BOOTSTRAP & LIVE MANIFEST POLLING
// ============================================================================
async function fetchPipelineData(silent = false, forceReloadScene = false) {
  const bust = '?t=' + Date.now();
  const [mResp, iResp] = await Promise.all([
    fetch('manifest.json' + bust),
    fetch('iterations.json' + bust).catch(() => null),
  ]);
  if (!mResp.ok) throw new Error('Failed to load manifest.json');
  const nextManifest = await mResp.json();
  const nextIters = iResp && iResp.ok ? await iResp.json() : [];

  const prevUpdated = state.manifest?.updated_at;
  state.manifest = nextManifest;
  state.iterations = Array.isArray(nextIters) ? nextIters : [];

  document.getElementById('count-chars').textContent = String(state.manifest.characters.length);
  document.getElementById('count-weapons').textContent = String(state.manifest.weapons.length);
  document.getElementById('count-iters').textContent = String(state.iterations.length);

  const dt = new Date(state.manifest.updated_at).toLocaleTimeString();
  document.getElementById('sync-status').textContent = `Updated ${dt} · ${state.manifest.latest_note || 'Live'}`;

  renderCharactersGrid();
  renderWeaponsGrid();
  renderIterationsFeed();

  const shouldReload = forceReloadScene || (silent && prevUpdated && prevUpdated !== nextManifest.updated_at);
  if (shouldReload && state.mode === 'character' && state.charObj) {
    const activeClipChoice = state.selectedClip;
    const prevClassId = state.classObj?.class_id;
    clearStage();
    clearAssetCaches();
    const updatedCh = state.manifest.characters.find((c) => c.id === state.charObj.id);
    if (updatedCh && updatedCh.classes.length) {
      state.charObj = updatedCh;
      state.classObj = updatedCh.classes.find((c) => c.class_id === prevClassId) || updatedCh.classes[0];
      populateVariantSelects();
      renderAnimationList();
      if (activeClipChoice === '_poses') {
        await selectCharacterClip('_poses', false);
      } else if (activeClipChoice && typeof activeClipChoice === 'object') {
        const refreshed = state.classObj.clips.find(
          (c) => c.name === activeClipChoice.name && (c.weapon_type || '') === (activeClipChoice.weapon_type || '')
        );
        await selectCharacterClip(refreshed || null, false);
      } else {
        await selectCharacterClip(null, false);
      }
    }
  } else if (shouldReload && state.mode === 'weapon' && state.weaponObj) {
    const prevWeaponId = state.weaponObj.id;
    clearStage();
    clearAssetCaches();
    const updatedW = state.manifest.weapons.find((w) => w.id === prevWeaponId);
    if (updatedW) {
      await openWeaponStudio(updatedW.id);
    }
  }
}

function wireEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.onclick = () => showSection(btn.dataset.tab);
  });

  document.getElementById('btn-back').onclick = () => {
    showSection(state.mode === 'weapon' ? 'weapons' : 'characters');
  };

  document.getElementById('btn-refresh').onclick = () => {
    fetchPipelineData(true, true);
  };

  document.getElementById('auto-poll-chk').onchange = (e) => {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (e.target.checked) {
      state.pollTimer = setInterval(() => fetchPipelineData(true), 30000);
    }
  };

  document.querySelectorAll('#media-switcher .pill').forEach((btn) => {
    btn.onclick = () => {
      state.mediaTab = btn.dataset.media;
      updateMediaViews();
      // Always sync Critic Drawer: shows Portraits critique on Portraits tab, restores active clip/model critique on leaving!
      renderActiveCriticDrawer();
    };
  });

  const selClass = document.getElementById('sel-char-class');
  if (selClass) {
    selClass.onchange = async (e) => {
      if (!state.charObj) return;
      await openCharacterStudio(state.charObj.id, null, e.target.value, null);
    };
  }
  const selStyle = document.getElementById('sel-weapon-style');
  if (selStyle) {
    selStyle.onchange = async (e) => {
      state.weaponStyle = e.target.value || null;
      await selectCharacterClip(null, false);
    };
  }

  document.getElementById('sel-weapon-r').onchange = async (e) => {
    state.loadout.weapon_r = e.target.value || null;
    state.mediaTab = '3d';
    await selectCharacterClip(null, false);
  };
  document.getElementById('sel-shield-l').onchange = async (e) => {
    state.loadout.shield_l = e.target.value || null;
    state.mediaTab = '3d';
    await selectCharacterClip(null, false);
  };

  document.querySelectorAll('.cam-btn[data-cam]').forEach((btn) => {
    btn.onclick = () => setCameraPreset(btn.dataset.cam);
  });

  document.getElementById('btn-spin').onclick = (e) => {
    state.autoSpin = !state.autoSpin;
    e.currentTarget.classList.toggle('active', state.autoSpin);
  };
  document.getElementById('btn-silhouette').onclick = (e) => {
    state.silhouette = !state.silhouette;
    e.currentTarget.classList.toggle('active', state.silhouette);
    applySilhouetteAndToggles();
  };
  document.getElementById('btn-vfx').onclick = (e) => {
    state.showVfx = !state.showVfx;
    e.currentTarget.classList.toggle('active', state.showVfx);
    applySilhouetteAndToggles();
  };
  document.getElementById('btn-floor').onclick = (e) => {
    state.showFloor = !state.showFloor;
    e.currentTarget.classList.toggle('active', state.showFloor);
    applySilhouetteAndToggles();
  };

  document.getElementById('btn-play').onclick = () => {
    state.playing = !state.playing;
    state.frameAccum = 0;
    document.getElementById('btn-play').textContent = state.playing ? '⏸' : '▶';
  };
  document.getElementById('frame-scrubber').oninput = (e) => {
    state.playing = false;
    state.frameAccum = 0;
    document.getElementById('btn-play').textContent = '▶';
    showVfaFrame(parseInt(e.target.value, 10) || 0);
  };
  document.getElementById('sel-speed').onchange = (e) => {
    state.speed = parseFloat(e.target.value) || 1.0;
    state.frameAccum = 0;
  };

  // Keyboard shortcuts for smooth 3D inspection (Space=Play/Pause, Left/Right=Step Frame, R=Reset Camera)
  window.addEventListener('keydown', (e) => {
    if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
    if (!isViewportVisible()) return;
    if (e.code === 'Space' && state.vfaClip) {
      e.preventDefault();
      state.playing = !state.playing;
      state.frameAccum = 0;
      document.getElementById('btn-play').textContent = state.playing ? '⏸' : '▶';
    } else if (e.code === 'ArrowRight' && state.vfaClip) {
      e.preventDefault();
      state.playing = false;
      state.frameAccum = 0;
      document.getElementById('btn-play').textContent = '▶';
      showVfaFrame(state.frameIdx + 1);
    } else if (e.code === 'ArrowLeft' && state.vfaClip) {
      e.preventDefault();
      state.playing = false;
      state.frameAccum = 0;
      document.getElementById('btn-play').textContent = '▶';
      showVfaFrame(state.frameIdx - 1);
    } else if (e.key === 'r' || e.key === 'R') {
      setCameraPreset('threequarter');
    }
  });
}

initThree();
wireEvents();
fetchPipelineData(false).catch((err) => {
  document.getElementById('sync-status').textContent = `Error: ${err.message}`;
});

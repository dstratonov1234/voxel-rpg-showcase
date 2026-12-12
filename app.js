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
const BUCKET_VFX_OFF = NUM_PBR_MATS;          // 12..23 = VFX
const BUCKET_WEAPON_R_OFF = NUM_PBR_MATS * 2; // 24..35 = Baked Right-Hand Weapon (slot=1)
const BUCKET_SHIELD_L_OFF = NUM_PBR_MATS * 3; // 36..47 = Baked Left-Hand Shield (slot=2)
const NUM_BUCKETS = NUM_PBR_MATS * 4;         // 0..11 Body, 12..23 VFX, 24..35 WeaponR, 36..47 ShieldL
const MAX_BUILT_FRAMES = 5;           // Bounded LRU GPU frame pool (~15-25 MB peak vs 2.4 GB!)
const MAX_CACHED_CLIPS = 24;          // Bounded CPU decoded VFA stream cache (holds full 22-clip scenario hot!)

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
// COMBAT SCENARIOS CATALOG & ROOT-MOTION CONTINUITY SPECS
// ============================================================================
const CLIP_SHORT_LABELS = {
  bound_left: 'Bound L', bound_right: 'Bound R',
  turn_left: 'Turn L', turn_right: 'Turn R',
  turn_left_small: 'Turn L 15°', turn_right_small: 'Turn R 15°',
  approach_step: 'Advance', approach_stop: 'Brake', ready_close: 'Ready',
  recover_break: 'Recover', training_defeat: 'Yield', victory: 'Victory',
  idle_far: 'Idle',
  idle_close: 'Guard',
  idle_broken: 'Broken',
  approach_run_start: 'Launch',
  approach_run: 'Charge',
  approach_attack: 'Dash Strike',
  reposition_step: 'Step',
  retreat_backstep: 'Backstep',
  attack_1: 'Slash 1',
  attack_2_followup: 'Combo 2',
  attack_3_combo: 'Finisher 3',
  attack_heavy_smash: 'Heavy Smash',
  skill: 'Skill',
  crit: 'CRIT',
  attack_ranged: 'Ranged',
  dodge_evade: 'Evade',
  dodge_to_counter: 'Dodge Counter',
  guard_clang: 'Guard Clang',
  parry_deflect: 'Parry',
  parry_counter: 'Riposte',
  clash_recoil: 'Clash',
  hurt_light: 'Hit',
  hurt_heavy_break: 'Guard Break',
};

// Net root motion in meters (at voxelM = 0.01, Three.js +Z = forward toward enemy).
// Clips with baked root motion carry `endZ` to the following step; in-place run loops glide smoothly.
const CLIP_ROOT_MOTION = {
  approach_run_start: { endZ: 0.61 },
  approach_run: { glidePerLoopZ: 1.80 },
  approach_attack: { endZ: 0.80 },
  reposition_step: { autoCamOrMeasure: true },
  retreat_backstep: { autoCamOrMeasure: true, fallbackEndZ: -1.30 },
  dodge_evade: { autoCamOrMeasure: true },
  hurt_heavy_break: { endZ: -0.28, toBrokenEndZ: -0.16 },
};

const LOOPABLE_SCENARIO_CLIPS = new Set(['idle_far', 'idle_close', 'idle_broken', 'approach_run']);

const COMBAT_SCENARIOS = [
  {
    id: 'full_combo',
    name: '⚔️ Full 3-Hit Combo',
    desc: 'Sprint straight into a momentum-carrying dash cleave, chain the 3-hit combo, and disengage.',
    steps: [
      { clipName: 'idle_far', loops: 1 },
      { clipName: 'approach_run', loops: 1 },
      { clipName: 'approach_attack', loops: 1 },
      { clipName: 'attack_1', loops: 1 },
      { clipName: 'attack_2_followup', loops: 1 },
      { clipName: 'attack_3_combo', loops: 1 },
      { clipName: 'retreat_backstep', loops: 1 },
      { clipName: 'idle_far', loops: 1 },
    ],
  },
  {
    id: 'charge_smash',
    name: '🏃 Battle Charge & Smash',
    desc: 'Full-speed sprint charge into a dash cleave and a ground-shattering overhead smash.',
    steps: [
      { clipName: 'idle_far', loops: 1 },
      { clipName: 'approach_run', loops: 1 },
      { clipName: 'approach_attack', loops: 1 },
      { clipName: 'attack_heavy_smash', loops: 1 },
      { clipName: 'retreat_backstep', loops: 1 },
      { clipName: 'idle_far', loops: 1 },
    ],
  },
  {
    id: 'ultimate_showcase',
    name: '🔥 Ultimate: Skill → Crit',
    desc: 'Signature elemental skill chained directly into a Fire Emblem cinematic critical finisher.',
    steps: [
      { clipName: 'idle_close', loops: 1 },
      { clipName: 'skill', loops: 1 },
      { clipName: 'reposition_step', loops: 1 },
      { clipName: 'crit', loops: 1 },
      { clipName: 'idle_close', loops: 1 },
    ],
  },
  {
    id: 'duel_counters',
    name: '🛡️ Duel & Counter-Play',
    desc: 'Absorb a blow on guard, dash clear of a slash, slip-counter, then parry and riposte.',
    steps: [
      { clipName: 'idle_close', loops: 1 },
      { clipName: 'guard_clang', loops: 1 },
      { clipName: 'dodge_evade', loops: 1 },
      { clipName: 'dodge_to_counter', loops: 1 },
      { clipName: 'parry_deflect', loops: 1 },
      { clipName: 'parry_counter', loops: 1 },
      { clipName: 'idle_close', loops: 1 },
    ],
  },
  {
    id: 'guard_break',
    name: '💥 Clash & Guard Break',
    desc: 'Blade clash recoil, light hit stagger, and heavy guard break collapsing into broken stance.',
    steps: [
      { clipName: 'idle_close', loops: 1 },
      { clipName: 'attack_1', loops: 1 },
      { clipName: 'clash_recoil', loops: 1 },
      { clipName: 'hurt_light', loops: 1 },
      { clipName: 'hurt_heavy_break', loops: 1 },
      { clipName: 'idle_broken', loops: 2 },
    ],
  },
  {
    id: 'ranged_engage',
    name: '🏹 Ranged Harass → Engage',
    desc: 'Open from distance with a ranged strike, sprint in for a dash cleave & smash, then backstep.',
    steps: [
      { clipName: 'idle_far', loops: 1 },
      { clipName: 'attack_ranged', loops: 1 },
      { clipName: 'approach_run', loops: 1 },
      { clipName: 'approach_attack', loops: 1 },
      { clipName: 'attack_heavy_smash', loops: 1 },
      { clipName: 'retreat_backstep', loops: 1 },
      { clipName: 'idle_far', loops: 1 },
    ],
  },
  {
    id: 'full_reel',
    name: '🎬 Full Combat Reel',
    desc: 'End-to-end showcase: sprint charge, 3-hit combo, counters, skill, and cinematic crit.',
    steps: [
      { clipName: 'idle_far', loops: 1 },
      { clipName: 'approach_run', loops: 2 },
      { clipName: 'approach_attack', loops: 1 },
      { clipName: 'attack_1', loops: 1 },
      { clipName: 'attack_2_followup', loops: 1 },
      { clipName: 'attack_3_combo', loops: 1 },
      { clipName: 'dodge_to_counter', loops: 1 },
      { clipName: 'parry_counter', loops: 1 },
      { clipName: 'skill', loops: 1 },
      { clipName: 'crit', loops: 1 },
      { clipName: 'retreat_backstep', loops: 1 },
      { clipName: 'idle_far', loops: 1 },
    ],
  },
];

const ARENA_FOOTWORK = {
  id: 'arena_footwork',
  name: 'Arena · Mounted Footwork',
  desc: 'Sidestep, counter, recover the line and break away on the opposite side.',
  steps: ['ready_close', 'bound_right', 'approach_step', 'dodge_to_counter', 'reposition_step',
    'turn_right_small', 'guard_clang', 'bound_left', 'attack_1', 'victory'].map(clipName => ({clipName})),
};

// approach_attack includes its own launch. Longer runs use the authored
// gallop start and stop to reach the first close-stance attack.
function arenaPreset(preset) {
  if (preset.id === 'charge_smash' || preset.id === 'ranged_engage') {
    return {...preset, steps: preset.steps.filter(s => s.clipName !== 'approach_run')};
  }
  if (preset.id === 'full_combo' || preset.id === 'full_reel') {
    const steps = preset.steps.map(s => s.clipName === 'approach_attack' ? {clipName: 'approach_stop'} : s);
    const desc = preset.id === 'full_combo'
      ? 'Gallop into close range, chain three attacks and disengage.'
      : 'Charge, strike, counter and finish with a critical hit.';
    return {...preset, steps, desc};
  }
  return preset;
}

const ARCHER_DRILL = {
  id: 'archer_duel',
  name: 'Arena · Seven shots',
  desc: 'Solo sequence from the filmed duel. Watch the full fight with both characters above.',
  steps: ['approach_run_start', 'approach_run', 'approach_run', 'approach_stop', 'hurt_light',
    'dodge_to_counter', 'attack_3_combo', 'bound_left', 'turn_right', 'retreat_backstep',
    'attack_ranged', 'ready_close', 'turn_left', 'skill', 'approach_step', 'guard_clang',
    'crit', 'victory'].map(clipName => ({clipName})),
};

function archerPreset(preset) {
  const titles = {
    arena_footwork: ['Arena · Footwork', preset.desc],
    full_combo: ['Closing volley', 'Run in, chain two shots into a three-shot volley and step back.'],
    charge_smash: ['Running shot', 'Close the distance and follow the opening shot with a heavy shot.'],
    ultimate_showcase: ['Skill → Crit', 'Chain the skill into a critical finish.'],
    duel_counters: ['Duel & Counter-Play', 'Evade, counter and recover after a parry.'],
    guard_break: ['Clash & Guard Break', 'Recoil, stagger and fall into a broken stance.'],
    ranged_engage: ['Ranged → Engage', 'Open at range, close the gap and disengage.'],
    full_reel: ['Full Combat Reel', 'Run in, fire a volley, counter and finish with a critical hit.'],
  };
  const [name, desc] = titles[preset.id] || [preset.name, preset.desc];
  return {...preset, name, desc};
}

const ARCHER_LABELS = {
  approach_run: 'Run', approach_attack: 'Running shot', attack_1: 'Shot',
  attack_2_followup: 'Follow-up', attack_3_combo: 'Volley', attack_heavy_smash: 'Heavy shot',
};

function getClipShortLabel(clipName, loops = 1) {
  const label = state.classObj?.archer_motion && ARCHER_LABELS[clipName];
  const base = label || CLIP_SHORT_LABELS[clipName] || clipName.replace(/_/g, ' ');
  return loops > 1 ? `${base} ×${loops}` : base;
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
  selectedClip: null, // null = Static 3D Rig (Live Weapon Swap), or clip object
  animTab: 'clips',   // 'clips' | 'scenarios'
  scenario: null,     // Active multi-clip combat scenario runtime (or null in single-clip mode)
  scenarioLoop: true,
  customSeq: [],      // User-constructed [{ clipName, loops }] sequence
  loadout: { weapon_r: null, shield_l: null },
  showVfx: true,
  silhouette: false,
  showFloor: true,
  autoSpin: false,
  cineCam: true,
  cineCamPref: true,
  playing: true,
  speed: 1.0,
  frameIdx: 0,
  frameAccum: 0,
  vfaClip: null,
  camTrack: null,
  glbCache: new Map(),
  vfaCache: new Map(),
  camTrackCache: new Map(),
  assetMirrors: [],
  preferredMirrorIdx: 0,
  charsRendered: false,
  weaponsRendered: false,
  feedRendered: false,
  portraitsRenderedCharId: null,
  routeBootApplied: false,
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
let vfaLiveSockets = null; // { weapon_r: THREE.Group, shield_l: THREE.Group }
let vfaExtraSockets = null; // { weapon_r: THREE.Group, shield_l: THREE.Group } — pooled clones for flying/fanned arrows!
let vfaMountedIds = { weapon_r: null, shield_l: null };
let vfaSlotMeta = { weapon_r: null, shield_l: null }; // { glbUrl, minY, maxY, bowDeformer }
let sharedEmptyGeo = null;
let lastTime = performance.now();
let currentBounds = { center: new THREE.Vector3(0, 1.2, 0), height: 2.4, radius: 1.6 };
let currentCamRollDeg = 0;
const camBlend = {
  active: false,
  elapsed: 0,
  duration: 0.26,
  fromPos: new THREE.Vector3(),
  fromTgt: new THREE.Vector3(),
  fromFov: 36,
  fromRoll: 0,
};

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
  const offX = stageRoot ? stageRoot.position.x : 0;
  const offZ = stageRoot ? stageRoot.position.z : 0;
  const cx = center.x + offX;
  const cy = center.y;
  const cz = center.z + offZ;
  const s = Math.max(1.2, height);

  // Blender Z-up (x, y, z) -> Three.js Y-up (x, z, -y) exact 4-point museum sculpture rig (~4:1 key/fill)
  studioLights.key.position.set(cx - 2.1 * s, cy + 2.9 * s, cz + 2.5 * s);
  studioLights.key.target.position.set(cx, cy, cz);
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

  studioLights.fill.position.set(cx + 2.6 * s, cy + 1.3 * s, cz + 2.0 * s);
  studioLights.fill.target.position.set(cx, cy, cz);
  studioLights.fill.target.updateMatrixWorld();

  studioLights.rimWarm.position.set(cx - 2.1 * s, cy + 2.1 * s, cz - 2.3 * s);
  studioLights.rimWarm.target.position.set(cx, cy, cz);
  studioLights.rimWarm.target.updateMatrixWorld();

  studioLights.rimCool.position.set(cx + 2.2 * s, cy + 1.8 * s, cz - 2.4 * s);
  studioLights.rimCool.target.position.set(cx, cy, cz);
  studioLights.rimCool.target.updateMatrixWorld();
}

function setStageOffsetXZ(nextX, nextZ) {
  if (!stageRoot) return;
  const dx = nextX - stageRoot.position.x;
  const dz = nextZ - stageRoot.position.z;
  stageRoot.position.x = nextX;
  stageRoot.position.z = nextZ;
  if (Math.abs(dx) > 1e-6 || Math.abs(dz) > 1e-6) {
    updateStudioRigForBounds();
  }
}

function getStepCharWorldXZ(step, localFrame, subFrac = 0) {
  if (!step) return { x: 0, z: 0 };
  const prog = Math.min(1, Math.max(0, (localFrame + subFrac) / Math.max(1, step.frameCount)));
  let u = prog * prog * (3.0 - 2.0 * prog);
  if (step.clipName === 'approach_run_start') {
    u = Math.pow(prog, 1.65);
  } else if (step.clipName === 'approach_attack') {
    const a = Math.min(1, prog / 0.50);
    u = 1.0 - (1.0 - a) * (1.0 - a);
  }
  const x = (step.baseX || 0) + (step.bakedEndX || 0) * u;
  const z = (step.baseZ || 0) + (step.glideZ || 0) * prog + (step.bakedEndZ || 0) * u;
  return { x, z };
}

function syncManualOrbitToWorldXZ(worldX, worldZ, applyDelta = true) {
  const scen = state.scenario;
  if (!scen) return;
  if (applyDelta && !isCineCamActive() && camera && controls && scen.lastCharWorldZ !== null) {
    const dx = worldX - (scen.lastCharWorldX ?? 0);
    const dz = worldZ - scen.lastCharWorldZ;
    if (Math.abs(dx) > 1e-6 || Math.abs(dz) > 1e-6) {
      camera.position.x += dx;
      controls.target.x += dx;
      camera.position.z += dz;
      controls.target.z += dz;
    }
  }
  scen.lastCharWorldX = worldX;
  scen.lastCharWorldZ = worldZ;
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
  controls.addEventListener('start', () => {
    if (isCineCamActive()) {
      disengageCineCam(false);
    }
  });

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
  gltfLoader.setCrossOrigin('anonymous');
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
  if (isCineCamActive()) {
    applyCineCamFrame(state.frameIdx);
  }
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
  arenaCache?.rig.dispose();
  arenaCache = null;
  for (const clip of state.vfaCache.values()) {
    disposeClipGeometries(clip);
  }
  state.vfaCache.clear();
  for (const glbScene of state.glbCache.values()) {
    disposeObjectTree(glbScene);
  }
  state.glbCache.clear();
  state.camTrackCache.clear();
}

function clearStage() {
  if (state.vfaClip?.arena && controls) {
    floorGroup.scale.setScalar(1);
    camera.position.sub(stageRoot.position);
    controls.target.sub(stageRoot.position);
  }
  // Detach active VFA meshes FIRST, then cleanly dispose ALL built GPU frames of the outgoing clip
  // (never leaving a stale non-null `fr.built` pointing at disposed BufferGeometries!)
  if (vfaMeshes) {
    for (let b = 0; b < vfaMeshes.length; b++) {
      vfaMeshes[b].geometry = sharedEmptyGeo;
    }
    vfaMeshes = null;
  }
  disposeVfaLiveBowDeformers();
  vfaLiveSockets = null;
  vfaExtraSockets = null;
  vfaMountedIds = { weapon_r: null, shield_l: null };
  vfaSlotMeta = { weapon_r: null, shield_l: null };
  vfaGroup = null;
  if (state.vfaClip) {
    disposeClipGeometries(state.vfaClip);
    state.vfaClip = null;
  }
  if (state.scenario && Array.isArray(state.scenario.steps)) {
    for (const s of state.scenario.steps) {
      if (s.clip) disposeClipGeometries(s.clip);
    }
  }
  state.camTrack = null;
  state.cineCam = false;
  camBlend.active = false;
  currentCamRollDeg = 0;
  if (stageRoot) {
    stageRoot.position.set(0, 0, 0);
  }
  if (camera && Math.abs(camera.fov - 36) > 0.05) {
    camera.fov = 36;
    camera.up.set(0, 1, 0);
    camera.updateProjectionMatrix();
  }
  updateCineCamUI();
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

function snapshotCameraForBlend(duration = 0.26) {
  if (!camera || !controls) return;
  camBlend.active = true;
  camBlend.elapsed = 0;
  camBlend.duration = duration;
  camBlend.fromPos.copy(camera.position);
  camBlend.fromTgt.copy(controls.target);
  camBlend.fromFov = camera.fov || 36;
  camBlend.fromRoll = currentCamRollDeg || 0;
}

function hasCineCamTrack() {
  if (state.camTrack && Array.isArray(state.camTrack.frames) && state.camTrack.frames.length > 0) {
    return true;
  }
  return Boolean(state.scenario && state.scenario.hasAnyCamTrack);
}

function isCineCamActive() {
  return Boolean(state.cineCam && state.vfaClip && hasCineCamTrack());
}

function updateCineCamUI() {
  const btn = document.getElementById('btn-cinecam');
  const stats = document.getElementById('hud-stats');
  const hasTrack = Boolean(
    state.mode === 'character'
    && state.vfaClip
    && hasCineCamTrack()
  );
  if (btn) {
    btn.style.display = hasTrack ? '' : 'none';
    btn.classList.toggle('active', hasTrack && state.cineCam);
  }
  if (stats) {
    if (hasTrack && state.cineCam) {
      stats.textContent = state.scenario
        ? '🎬 Scenario Cine Cam · Drag to take manual control'
        : '🎬 Cine Cam active · Drag to take manual control';
    } else if (hasTrack) {
      stats.textContent = 'Manual orbit · Press C or Cine Cam for dynamic view';
    } else {
      stats.textContent = 'Drag to orbit · Scroll to zoom';
    }
  }
}

function disengageCineCam(updatePref = false) {
  state.cineCam = false;
  camBlend.active = false;
  currentCamRollDeg = 0;
  if (updatePref) state.cineCamPref = false;
  if (camera) {
    camera.up.set(0, 1, 0);
    if (Math.abs(camera.fov - 36) > 0.05) {
      camera.fov = 36;
      camera.updateProjectionMatrix();
    }
    camera.lookAt(controls.target);
  }
  updateCineCamUI();
  if (state.scenario && state.mediaTab !== 'portraits') {
    renderScenarioDirectorDrawer();
  }
}

function applyCineCamFrame(frameFloat, dt = 0) {
  if (!isCineCamActive() || !camera || !controls) return;
  const offX = stageRoot ? stageRoot.position.x : 0;
  const offZ = stageRoot ? stageRoot.position.z : 0;

  let px, py, pz, tx, ty, tz, lens, rollDeg;
  const hasNativeTrack = Boolean(state.camTrack && Array.isArray(state.camTrack.frames) && state.camTrack.frames.length > 0);

  if (hasNativeTrack) {
    const frames = state.camTrack.frames;
    const n = frames.length;
    const ff = Math.max(0, Math.min(n - 1, frameFloat));
    const i0 = Math.floor(ff);
    const i1 = Math.min(n - 1, i0 + 1);
    const u = ff - i0;
    const a = frames[i0];
    const b = frames[i1];

    const dist = (a.dist ?? 9.35) + ((b.dist ?? a.dist ?? 9.35) - (a.dist ?? 9.35)) * u;
    const azDeg = (a.az_deg ?? -38) + ((b.az_deg ?? a.az_deg ?? -38) - (a.az_deg ?? -38)) * u;
    const elDeg = (a.el_deg ?? 17.5) + ((b.el_deg ?? a.el_deg ?? 17.5) - (a.el_deg ?? 17.5)) * u;
    lens = (a.lens ?? 46) + ((b.lens ?? a.lens ?? 46) - (a.lens ?? 46)) * u;
    rollDeg = (a.roll_deg ?? 0) + ((b.roll_deg ?? a.roll_deg ?? 0) - (a.roll_deg ?? 0)) * u;
    const ta = a.target || [0, -0.46, 1.62];
    const tb = b.target || ta;
    // Blender Z-up (bx, by, bz) -> Three.js Y-up (bx, bz, -by) (exact det=+1 match to VFA2 mesh!)
    const bx = ta[0] + (tb[0] - ta[0]) * u;
    const by = ta[1] + (tb[1] - ta[1]) * u;
    const bz = ta[2] + (tb[2] - ta[2]) * u;

    let shX = 0, shY = 0, shZ = 0;
    const shakeMap = state.camTrack.shake;
    if (shakeMap) {
      const s0 = shakeMap[String(i0)];
      const s1 = shakeMap[String(i1)];
      const s0x = s0 ? s0[0] : 0, s0y = s0 ? s0[2] : 0, s0z = s0 ? -s0[1] : 0;
      const s1x = s1 ? s1[0] : 0, s1y = s1 ? s1[2] : 0, s1z = s1 ? -s1[1] : 0;
      shX = s0x + (s1x - s0x) * u;
      shY = s0y + (s1y - s0y) * u;
      shZ = s0z + (s1z - s0z) * u;
    }

    const tgtX = bx + offX;
    const tgtY = bz;
    const tgtZ = -by + offZ;

    const azR = THREE.MathUtils.degToRad(azDeg);
    const elR = THREE.MathUtils.degToRad(elDeg);
    px = tgtX + dist * Math.cos(elR) * Math.sin(azR) + shX;
    py = Math.max(0.35, tgtY + dist * Math.sin(elR) + shY);
    pz = tgtZ + dist * Math.cos(elR) * Math.cos(azR) + shZ;
    tx = tgtX + shX * 0.4;
    ty = tgtY + shY * 0.4;
    tz = tgtZ + shZ * 0.4;
  } else {
    // Dynamic establishing chase camera for scenario steps without an authored cam_json.
    // Anchored at universal `CAM_WIDE` (`dist=9.35, az=-38, el=17.5, lens=46, tgt=[0, 1.62, offZ+0.46]`)
    // at prog=0 and prog=1 so EVERY clip-to-clip seam across all 7 scenarios has 0.00m camera discontinuity!
    const scen = state.scenario;
    const step = scen?.steps?.[scen.stepIdx];
    const clipName = step?.clipName || '';
    const subDelta = Math.max(0, frameFloat - Math.floor(frameFloat));
    const prog = step ? Math.min(1, (scen.localFrame + subDelta) / Math.max(1, step.frameCount)) : 0;
    const wave = Math.sin(prog * Math.PI);
    const smooth = prog * prog * (3.0 - 2.0 * prog);

    let dist = 9.35;
    let azDeg = -38.0 + 2.5 * wave;
    let elDeg = 17.5;
    lens = 46;
    rollDeg = 0;
    let baseTgtY = 1.62;
    let baseTgtZ = 0.46;

    if (clipName === 'approach_run') {
      dist = 8.15 - 0.20 * prog;
      azDeg = -46.0 + 12.0 * prog;
      elDeg = 14.5 - 1.0 * prog;
      baseTgtY = 1.44;
      baseTgtZ = 0.45;
    } else if (clipName === 'retreat_backstep') {
      dist = 9.35 + 0.35 * wave;
      azDeg = -38.0 - 3.0 * wave;
      elDeg = 17.5;
      baseTgtY = 1.62;
      baseTgtZ = 0.46 + (step?.bakedEndZ || -0.483) * smooth;
    } else if (clipName === 'hurt_heavy_break') {
      dist = 9.35 - 1.10 * smooth;
      azDeg = -38.0;
      elDeg = 17.5 - 2.0 * smooth;
      baseTgtY = 1.62 - 0.40 * smooth;
      baseTgtZ = 0.46 + (step?.bakedEndZ || -0.168) * smooth - 0.21 * smooth;
    } else if (clipName === 'idle_broken') {
      dist = 8.25;
      azDeg = -38.0 + 3.0 * wave;
      elDeg = 15.5;
      baseTgtY = 1.22;
      baseTgtZ = 0.25;
    } else if (clipName === 'guard_clang' || clipName === 'parry_deflect' || clipName === 'clash_recoil') {
      dist = 9.35 - 0.85 * wave;
      azDeg = -38.0 - 4.0 * wave;
      elDeg = 17.5 - 1.5 * wave;
      baseTgtY = 1.62 - 0.08 * wave;
      baseTgtZ = 0.46;
    }

    tx = offX;
    ty = baseTgtY;
    tz = offZ + baseTgtZ;
    const azR = THREE.MathUtils.degToRad(azDeg);
    const elR = THREE.MathUtils.degToRad(elDeg);
    px = tx + dist * Math.cos(elR) * Math.sin(azR);
    py = Math.max(0.35, ty + dist * Math.sin(elR));
    pz = tz + dist * Math.cos(elR) * Math.cos(azR);
  }

  // Match Blender 36mm square vertical FOV on desktop; expand gently on narrow portrait viewports
  const safeAspect = Math.min(1.0, Math.max(0.45, camera.aspect || 1.0));
  const halfH = (18.0 / Math.max(12.0, lens)) / safeAspect;
  let nextFov = THREE.MathUtils.radToDeg(2.0 * Math.atan(halfH));

  // Smooth cubic step-to-step camera transition blend inside multi-clip scenarios
  if (camBlend.active) {
    camBlend.elapsed += Math.max(0, dt);
    const t = Math.min(1, camBlend.elapsed / Math.max(0.05, camBlend.duration));
    const s = t * t * (3 - 2 * t);
    px = camBlend.fromPos.x + (px - camBlend.fromPos.x) * s;
    py = camBlend.fromPos.y + (py - camBlend.fromPos.y) * s;
    pz = camBlend.fromPos.z + (pz - camBlend.fromPos.z) * s;
    tx = camBlend.fromTgt.x + (tx - camBlend.fromTgt.x) * s;
    ty = camBlend.fromTgt.y + (ty - camBlend.fromTgt.y) * s;
    tz = camBlend.fromTgt.z + (tz - camBlend.fromTgt.z) * s;
    nextFov = camBlend.fromFov + (nextFov - camBlend.fromFov) * s;
    rollDeg = camBlend.fromRoll + (rollDeg - camBlend.fromRoll) * s;
    if (t >= 1) camBlend.active = false;
  }

  if (Math.abs(camera.fov - nextFov) > 0.01) {
    camera.fov = nextFov;
    camera.updateProjectionMatrix();
  }

  camera.position.set(px, py, pz);
  controls.target.set(tx, ty, tz);
  camera.up.set(0, 1, 0);
  camera.lookAt(controls.target);
  if (Math.abs(rollDeg) > 1e-4) {
    camera.rotateZ(THREE.MathUtils.degToRad(rollDeg));
  }
  currentCamRollDeg = rollDeg;
}

// ============================================================================
// MULTI-CDN ASSET FETCHER (STALL TIMEOUT, HEDGED FAILOVER, LIVE PROGRESS)
// ============================================================================
function extractAssetsSubpath(url) {
  if (!url || typeof url !== 'string') return null;
  const clean = url.split('?')[0].split('#')[0];
  if (clean.startsWith('assets/')) return clean;
  const idx = clean.indexOf('/assets/');
  if (idx >= 0) return clean.slice(idx + 1);
  return null;
}

function mirrorShortLabel(url) {
  if (!url) return '';
  if (url.includes('cdn.jsdelivr.net')) return 'jsDelivr CDN';
  if (url.includes('raw.githubusercontent.com')) return 'GitHub Raw';
  return 'local';
}

function buildMirrorUrlList(url) {
  if (!url) return [];
  const mirrors = Array.isArray(state.assetMirrors) ? state.assetMirrors : [];
  if (mirrors.length > 0) {
    const sub = extractAssetsSubpath(url);
    if (sub) {
      const pref = Math.max(0, Math.min(state.preferredMirrorIdx || 0, mirrors.length - 1));
      const ordered = [];
      // The Pages bundle includes the approved archer kit for same-origin
      // loading. Keep both commit-pinned mirrors as network fallbacks.
      if (/^assets\/characters\/03_valaris_archer\/valaris_archer\/(arena\.rig|motion\.json)$/.test(sub)) {
        ordered.push({url: sub + '?v=' + encodeURIComponent(state.manifest?.updated_at || '1'), mirrorIdx: -1});
      }
      for (let i = 0; i < mirrors.length; i++) {
        const idx = (pref + i) % mirrors.length;
        ordered.push({ url: mirrors[idx] + sub, mirrorIdx: idx });
      }
      return ordered;
    }
  }
  // Localhost / non-mirror URL: append manifest updated_at cache-buster
  const sep = url.includes('?') ? '&' : '?';
  return [{ url: url + sep + 'v=' + encodeURIComponent(state.manifest?.updated_at || '1'), mirrorIdx: -1 }];
}

function concatChunks(chunks, totalLen) {
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return out.buffer;
}

async function readResponseWithStallWatchdog(resp, targetUrl, { responseType, stallTimeoutMs, onProgress, abortCtrl }) {
  if (responseType === 'json') {
    let stallTimer = setTimeout(() => abortCtrl.abort(new Error('Response body stall timeout')), stallTimeoutMs);
    try {
      return await resp.json();
    } finally {
      clearTimeout(stallTimer);
    }
  }

  const totalBytes = parseInt(resp.headers.get('content-length') || '0', 10) || 0;
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    let stallTimer = setTimeout(() => abortCtrl.abort(new Error('Response body stall timeout')), stallTimeoutMs);
    try {
      const buf = await resp.arrayBuffer();
      if (onProgress) onProgress(buf.byteLength, totalBytes || buf.byteLength, mirrorShortLabel(targetUrl));
      return buf;
    } finally {
      clearTimeout(stallTimer);
    }
  }

  const reader = resp.body.getReader();
  const chunks = [];
  let received = 0;
  const label = mirrorShortLabel(targetUrl);
  let stallTimer = null;
  const resetStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      try { abortCtrl.abort(new Error('Download stalled')); } catch (_) { /* ignore */ }
    }, stallTimeoutMs);
  };
  resetStall();
  try {
    if (onProgress) onProgress(0, totalBytes, label);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetStall();
      chunks.push(value);
      received += value.byteLength;
      if (onProgress) onProgress(received, totalBytes, label);
    }
    return concatChunks(chunks, received);
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    try { reader.releaseLock(); } catch (_) { /* ignore */ }
  }
}

function makeLinkedAbortController(outerSignal) {
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort(outerSignal?.reason || new DOMException('Aborted', 'AbortError'));
  if (outerSignal) {
    if (outerSignal.aborted) {
      onOuterAbort();
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  return {
    ctrl,
    cleanup: () => {
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
    },
  };
}

async function fetchAssetWithFallback(url, {
  signal = null,
  hedgeDelayMs = 3500,
  headerTimeoutMs = 12000,
  stallTimeoutMs = 12000,
  responseType = 'arrayBuffer',
  onProgress = null,
} = {}) {
  const candidates = buildMirrorUrlList(url);
  if (candidates.length === 0) throw new Error(`Invalid asset URL: ${url}`);

  // Helper: fetch headers from one candidate mirror with headerTimeoutMs
  const startCandidate = (cand) => {
    const { ctrl, cleanup } = makeLinkedAbortController(signal);
    const hdrTimer = setTimeout(() => {
      try { ctrl.abort(new Error(`Timeout connecting to ${mirrorShortLabel(cand.url)}`)); } catch (_) { /* ignore */ }
    }, headerTimeoutMs);
    const promise = fetch(cand.url, { signal: ctrl.signal, mode: 'cors' })
      .then((resp) => {
        clearTimeout(hdrTimer);
        if (!resp.ok) {
          try { resp.body?.cancel(); } catch (_) { /* ignore */ }
          throw new Error(`HTTP ${resp.status} from ${mirrorShortLabel(cand.url)}`);
        }
        return { resp, cand, ctrl, cleanup };
      })
      .catch((err) => {
        clearTimeout(hdrTimer);
        cleanup();
        throw err;
      });
    return { promise, ctrl, cleanup, cand };
  };

  let lastErr = null;
  let idx = 0;

  // Try hedged race between primary and secondary mirror when >= 2 mirrors exist
  if (candidates.length >= 2) {
    const first = startCandidate(candidates[0]);
    let second = null;
    let hedgeTimer = null;

    try {
      const winner = await new Promise((resolve, reject) => {
        let settled = false;
        let firstFailed = false;
        let secondFailed = false;
        let err1 = null;
        let err2 = null;

        const finishWin = (res, loser) => {
          if (settled) {
            try { res.resp.body?.cancel(); } catch (_) { /* ignore */ }
            res.cleanup();
            return;
          }
          settled = true;
          if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
          if (loser) {
            try { loser.ctrl.abort(new Error('Lost mirror race')); } catch (_) { /* ignore */ }
            loser.cleanup();
          }
          resolve(res);
        };

        const launchSecond = () => {
          if (settled || second || signal?.aborted) return;
          second = startCandidate(candidates[1]);
          second.promise.then(
            (res) => finishWin(res, first),
            (err) => {
              secondFailed = true;
              err2 = err;
              if (firstFailed && !settled) {
                settled = true;
                reject(err2 || err1);
              }
            }
          );
        };

        hedgeTimer = setTimeout(launchSecond, hedgeDelayMs);

        first.promise.then(
          (res) => finishWin(res, second),
          (err) => {
            firstFailed = true;
            err1 = err;
            if (signal?.aborted) {
              settled = true;
              if (hedgeTimer) clearTimeout(hedgeTimer);
              reject(err);
              return;
            }
            if (!second) {
              if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
              launchSecond();
            } else if (secondFailed && !settled) {
              settled = true;
              reject(err1 || err2);
            }
          }
        );
      });

      try {
        const data = await readResponseWithStallWatchdog(winner.resp, winner.cand.url, {
          responseType,
          stallTimeoutMs,
          onProgress,
          abortCtrl: winner.ctrl,
        });
        if (winner.cand.mirrorIdx >= 0) {
          state.preferredMirrorIdx = winner.cand.mirrorIdx;
        }
        return data;
      } catch (bodyErr) {
        if (signal?.aborted) throw bodyErr;
        lastErr = bodyErr;
        // Body stalled/errored on winner — retry cleanly on the other mirror!
        const fallbackCand = candidates.find((c) => c.mirrorIdx !== winner.cand.mirrorIdx);
        if (fallbackCand) {
          const retry = startCandidate(fallbackCand);
          try {
            const r = await retry.promise;
            try {
              const data = await readResponseWithStallWatchdog(r.resp, r.cand.url, {
                responseType,
                stallTimeoutMs,
                onProgress,
                abortCtrl: r.ctrl,
              });
              if (r.cand.mirrorIdx >= 0) state.preferredMirrorIdx = r.cand.mirrorIdx;
              return data;
            } finally {
              r.cleanup();
            }
          } catch (retryErr) {
            lastErr = retryErr;
          }
        }
        throw lastErr;
      } finally {
        winner.cleanup();
      }
    } catch (raceErr) {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      if (signal?.aborted) throw raceErr;
      lastErr = raceErr;
      idx = 2; // fall through to any additional mirrors
    }
  }

  // Sequential fallback for single candidate (localhost) or remaining mirrors
  for (; idx < candidates.length; idx++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const attempt = startCandidate(candidates[idx]);
    try {
      const r = await attempt.promise;
      try {
        const data = await readResponseWithStallWatchdog(r.resp, r.cand.url, {
          responseType,
          stallTimeoutMs,
          onProgress,
          abortCtrl: r.ctrl,
        });
        if (r.cand.mirrorIdx >= 0) state.preferredMirrorIdx = r.cand.mirrorIdx;
        return data;
      } finally {
        r.cleanup();
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
    }
  }

  throw lastErr || new Error(`Failed to load ${url}`);
}

async function loadCamTrack(url, signal) {
  if (!url) return null;
  if (state.camTrackCache.has(url)) {
    return state.camTrackCache.get(url);
  }
  const data = await fetchAssetWithFallback(url, {
    signal,
    responseType: 'json',
    hedgeDelayMs: 3000,
    headerTimeoutMs: 10000,
    stallTimeoutMs: 10000,
  });
  if (!data || !Array.isArray(data.frames) || data.frames.length === 0) return null;
  state.camTrackCache.set(url, data);
  return data;
}

function updateVfxToggleVisibility() {
  const btnVfx = document.getElementById('btn-vfx');
  if (!btnVfx) return;
  const hasVfa3d = state.mode === 'character' && state.selectedClip !== null && Boolean(state.vfaClip);
  btnVfx.style.display = hasVfa3d ? '' : 'none';
  updateCineCamUI();
  if (state.scenario && state.mediaTab !== 'portraits') {
    renderScenarioDirectorDrawer();
  }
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
  if (state.vfaClip && vfaMeshes) {
    syncVfaFrameEquipment(state.frameIdx);
  }
}

function setCameraPreset(preset) {
  if (isCineCamActive()) {
    disengageCineCam(false);
  }
  const { center, height, radius } = currentBounds;
  const off = stageRoot ? stageRoot.position.clone() : new THREE.Vector3();
  if (state.scenario && state.scenario.lastCharWorldZ !== null) {
    off.x = state.scenario.lastCharWorldX ?? off.x;
    off.z = state.scenario.lastCharWorldZ;
  }
  const d = Math.max(1.8, radius * 3.15);
  let az = -35, el = 14, dist = d, tgt = center.clone().add(off);
  if (preset === 'front') { az = 0; el = 8; }
  else if (preset === 'threequarter') { az = state.classObj?.arena_rig ? -55 : -35; el = 14; }
  else if (preset === 'side_r') { az = -90; el = 8; }
  else if (preset === 'side_l') { az = 90; el = 8; }
  else if (preset === 'back') { az = 180; el = 12; }
  else if (preset === 'head') {
    az = -18; el = 8; dist = Math.max(1.15, height * 0.65);
    tgt = new THREE.Vector3(center.x + off.x, center.y + height * 0.30, center.z + off.z);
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

async function loadGLB(url, signal = null) {
  if (state.glbCache.has(url)) {
    const clone = state.glbCache.get(url).clone(true);
    calibrateImportedMaterials(clone);
    return clone;
  }
  const rawBuf = await fetchAssetWithFallback(url, {
    signal,
    responseType: 'arrayBuffer',
    hedgeDelayMs: 3500,
    headerTimeoutMs: 12000,
    stallTimeoutMs: 12000,
  });
  const gltf = await gltfLoader.parseAsync(rawBuf, '');
  calibrateImportedMaterials(gltf.scene);
  state.glbCache.set(url, gltf.scene);
  const clone = gltf.scene.clone(true);
  calibrateImportedMaterials(clone);
  return clone;
}

// ============================================================================
// VFA2 & LEGACY VFA1 BINARY DECODER + BOUNDED LRU INDEXED WEBGL2 PLAYER
// ============================================================================
async function loadVfaAnim(url, signal, onProgress = null) {
  if (state.vfaCache.has(url)) {
    // Refresh LRU order in vfaCache
    const cached = state.vfaCache.get(url);
    state.vfaCache.delete(url);
    state.vfaCache.set(url, cached);
    return cached;
  }

  const rawBuf = await fetchAssetWithFallback(url, {
    signal,
    responseType: 'arrayBuffer',
    hedgeDelayMs: 3500,
    headerTimeoutMs: 12000,
    stallTimeoutMs: 15000,
    onProgress,
  });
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
    const hasEquipSlots = (flags & 0x10) !== 0;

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
      hasEquipSlots,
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

  // Enforce bounded CPU decoded-clip cache (never evicting active clip or active scenario clips!)
  if (state.vfaCache.size >= MAX_CACHED_CLIPS) {
    const protectedClips = new Set();
    if (state.vfaClip) protectedClips.add(state.vfaClip);
    if (state.scenario?.steps) {
      for (const s of state.scenario.steps) {
        if (s.clip) protectedClips.add(s.clip);
      }
    }
    for (const [k, evicted] of state.vfaCache.entries()) {
      if (!protectedClips.has(evicted)) {
        disposeClipGeometries(evicted);
        state.vfaCache.delete(k);
        break;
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

  // Count quads across all 48 buckets (0..11 body, 12..23 VFX, 24..35 weapon_r, 36..47 shield_l)
  const counts = new Int32Array(NUM_BUCKETS);
  if (isV2) {
    const { axisFlags, matId } = fr;
    for (let i = 0; i < nq; i++) {
      const af = axisFlags[i];
      const m = matId[i] < NUM_PBR_MATS ? matId[i] : 0;
      const offB = (af & 0x08) !== 0
        ? BUCKET_VFX_OFF
        : (((af >> 5) & 3) === 1 ? BUCKET_WEAPON_R_OFF : (((af >> 5) & 3) === 2 ? BUCKET_SHIELD_L_OFF : 0));
      counts[offB + m]++;
    }
  } else {
    const { meta } = fr;
    for (let i = 0; i < nq; i++) {
      const rawM = meta[i] >> 3;
      const isVfx = rawM >= 4;
      const m = isVfx ? ((rawM - 4) & 3) : (rawM & 3);
      counts[(isVfx ? BUCKET_VFX_OFF : 0) + m]++;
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
    let ax, mat, isVfx, aoFlip, eqSlot = 0;
    if (isV2) {
      const af = axisFlagsV2[i];
      ax = af & 7;
      isVfx = (af & 0x08) !== 0;
      aoFlip = (af & 0x10) !== 0;
      eqSlot = (af >> 5) & 3;
      mat = matIdV2[i] < NUM_PBR_MATS ? matIdV2[i] : 0;
    } else {
      const m = metaV1[i];
      ax = m & 7;
      const rawM = m >> 3;
      isVfx = rawM >= 4;
      mat = isVfx ? ((rawM - 4) & 3) : (rawM & 3);
      aoFlip = false;
    }

    const offB = isVfx
      ? BUCKET_VFX_OFF
      : (eqSlot === 1 ? BUCKET_WEAPON_R_OFF : (eqSlot === 2 ? BUCKET_SHIELD_L_OFF : 0));
    const b = offB + mat;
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

function getLiveEquipSlotPolicy(slotName, clip = state.vfaClip, camTrack = state.camTrack) {
  const cl = state.classObj;
  const ws = getActiveWeaponStyleObj();
  const defId = (ws?.default_loadout?.[slotName] ?? cl?.default_loadout?.[slotName]) || null;
  const curId = state.loadout[slotName] || null;
  const track = camTrack?.sockets?.[slotName];
  const hasTrack = Array.isArray(track) && track.length > 0;
  if (!hasTrack) {
    return { supported: false, hideBaked: false, mountId: null };
  }
  if (curId === defId) {
    // Exact default loadout -> render native baked VFA2 voxel equipment for maximum baked AO quality
    return { supported: Boolean(clip?.hasEquipSlots || defId === null), hideBaked: false, mountId: null };
  }
  if (defId === null) {
    // Character has no baked equipment in this slot -> any chosen GLB can mount cleanly on live socket!
    return { supported: true, hideBaked: false, mountId: curId };
  }
  if (!clip?.hasEquipSlots) {
    // Legacy VFA2 clip without baked weapon/shield slot mask cannot hide baked equipment yet
    return { supported: false, hideBaked: false, mountId: null };
  }
  return { supported: true, hideBaked: true, mountId: curId };
}

function canLiveSwapInCurrentVfa(slotName) {
  if (!state.vfaClip) return false;
  const clip = state.vfaClip;
  const camTrack = state.camTrack;
  const cl = state.classObj;
  const ws = getActiveWeaponStyleObj();
  const defId = (ws?.default_loadout?.[slotName] ?? cl?.default_loadout?.[slotName]) || null;
  const hasTrack = Array.isArray(camTrack?.sockets?.[slotName]) && camTrack.sockets[slotName].length > 0;
  if (!hasTrack) return false;
  return defId === null || Boolean(clip.hasEquipSlots);
}

const _BOW_UP_AXIS = new THREE.Vector3(0, 1, 0);
const _BOW_TMP_A = new THREE.Vector3();
const _BOW_TMP_B = new THREE.Vector3();
const _BOW_TMP_C = new THREE.Vector3();
const _BOW_TMP_DIR = new THREE.Vector3();
const _BOW_TMP_MID = new THREE.Vector3();
const _BOW_TMP_PTOP = new THREE.Vector3();
const _BOW_TMP_PBOT = new THREE.Vector3();
const _BOW_TMP_PNOCK = new THREE.Vector3();

function disposeLiveBowDeformer(deformer) {
  if (!deformer) return;
  for (const limb of deformer.limbs || []) {
    if (limb.geo) limb.geo.dispose();
  }
  if (deformer.stringGeo) deformer.stringGeo.dispose();
  if (deformer.serveGeo) deformer.serveGeo.dispose();
  if (deformer.stringMat) deformer.stringMat.dispose();
  if (deformer.serveMat) deformer.serveMat.dispose();
}

function disposeVfaLiveBowDeformers() {
  for (const slotName of ['weapon_r', 'shield_l']) {
    if (vfaSlotMeta[slotName]?.bowDeformer) {
      disposeLiveBowDeformer(vfaSlotMeta[slotName].bowDeformer);
      vfaSlotMeta[slotName].bowDeformer = null;
    }
  }
}

/**
 * Auto-detect any handheld bow GLB mounted on `shield_l`, split its static resting string
 * triangles from the flexing wooden/metallic limbs (on cloned BufferGeometries so glbCache stays
 * untouched), and attach a crisp 3D 2-segment V-bowstring + nock serving driven every frame by
 * `camTrack.sockets.shield_l[f].bd / bn / br`!
 */
function prepareLiveBowDeformer(wScene) {
  if (!wScene) return null;
  wScene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(wScene);
  if (box.isEmpty()) return null;
  const h = box.max.y - box.min.y;
  const w = box.max.x - box.min.x;
  const d = box.max.z - box.min.z;
  if (h < 0.78 || w > 0.18 || d < 0.08) return null;

  const invRoot = new THREE.Matrix4().copy(wScene.matrixWorld).invert();
  const meshes = [];
  wScene.traverse((obj) => {
    if (obj.isMesh && obj.geometry?.attributes?.position) {
      meshes.push(obj);
    }
  });
  if (meshes.length === 0) return null;

  const zStrLim = box.min.z + 0.024;
  const yTipMargin = 0.028;
  const yMinCut = box.min.y + yTipMargin;
  const yMaxCut = box.max.y - yTipMargin;

  let strTriTotal = 0;
  let strYMin = Infinity;
  let strYMax = -Infinity;
  let strZSum = 0;
  let strVertCnt = 0;
  let colRSum = 0, colGSum = 0, colBSum = 0, colCnt = 0;
  let hasEmissiveStr = false;
  const meshInfo = [];

  for (const mesh of meshes) {
    const geo = mesh.geometry;
    const pos = geo.attributes.position;
    const colAttr = geo.attributes.color || null;
    const idx = geo.index;
    const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    const mToRoot = new THREE.Matrix4().multiplyMatrices(invRoot, mesh.matrixWorld);
    const isMatEm = Boolean(
      mesh.material && mesh.material.emissive
      && (mesh.material.emissive.r + mesh.material.emissive.g + mesh.material.emissive.b) > 0.15
    );
    const isStringTri = new Uint8Array(triCount);
    let mStrTris = 0;

    for (let t = 0; t < triCount; t++) {
      const i0 = idx ? idx.getX(t * 3) : (t * 3);
      const i1 = idx ? idx.getX(t * 3 + 1) : (t * 3 + 1);
      const i2 = idx ? idx.getX(t * 3 + 2) : (t * 3 + 2);
      _BOW_TMP_A.fromBufferAttribute(pos, i0).applyMatrix4(mToRoot);
      _BOW_TMP_B.fromBufferAttribute(pos, i1).applyMatrix4(mToRoot);
      _BOW_TMP_C.fromBufferAttribute(pos, i2).applyMatrix4(mToRoot);
      const okA = _BOW_TMP_A.z <= zStrLim && Math.abs(_BOW_TMP_A.x) <= 0.022 && _BOW_TMP_A.y >= yMinCut && _BOW_TMP_A.y <= yMaxCut;
      const okB = _BOW_TMP_B.z <= zStrLim && Math.abs(_BOW_TMP_B.x) <= 0.022 && _BOW_TMP_B.y >= yMinCut && _BOW_TMP_B.y <= yMaxCut;
      const okC = _BOW_TMP_C.z <= zStrLim && Math.abs(_BOW_TMP_C.x) <= 0.022 && _BOW_TMP_C.y >= yMinCut && _BOW_TMP_C.y <= yMaxCut;
      if (okA && okB && okC) {
        isStringTri[t] = 1;
        mStrTris++;
        strTriTotal++;
        for (const v of [_BOW_TMP_A, _BOW_TMP_B, _BOW_TMP_C]) {
          if (v.y < strYMin) strYMin = v.y;
          if (v.y > strYMax) strYMax = v.y;
          strZSum += v.z;
          strVertCnt++;
        }
        if (isMatEm) hasEmissiveStr = true;
        if (colAttr) {
          for (const vi of [i0, i1, i2]) {
            colRSum += colAttr.getX(vi);
            colGSum += colAttr.getY(vi);
            colBSum += colAttr.getZ(vi);
            colCnt++;
          }
        }
      }
    }
    meshInfo.push({ mesh, mToRoot, isStringTri, mStrTris, triCount });
  }

  if (strTriTotal === 0 || (strYMax - strYMin) < 0.60 * h) {
    return null;
  }

  const zStr0 = strZSum / Math.max(1, strVertCnt);
  const yTipHi = strYMax + 0.012;
  const yTipLo = strYMin - 0.012;
  const yHalf = Math.max(0.12, 0.5 * (yTipHi - yTipLo) - 0.168);

  const limbs = [];
  for (const info of meshInfo) {
    const { mesh, mToRoot, isStringTri, mStrTris, triCount } = info;
    const clonedGeo = mesh.geometry.clone();
    mesh.geometry = clonedGeo;

    if (mStrTris > 0) {
      const idx = clonedGeo.index;
      if (idx) {
        const keep = [];
        for (let t = 0; t < triCount; t++) {
          if (!isStringTri[t]) {
            keep.push(idx.getX(t * 3), idx.getX(t * 3 + 1), idx.getX(t * 3 + 2));
          }
        }
        clonedGeo.setIndex(keep);
      } else {
        const posA = clonedGeo.attributes.position;
        const keepIdx = [];
        for (let t = 0; t < triCount; t++) {
          if (!isStringTri[t]) {
            keepIdx.push(t * 3, t * 3 + 1, t * 3 + 2);
          }
        }
        clonedGeo.setIndex(keepIdx);
        if (posA) posA.needsUpdate = true;
      }
    }

    const posAttr = clonedGeo.attributes.position;
    const restRoot = new Float32Array(posAttr.count * 3);
    const mFromRoot = new THREE.Matrix4().copy(mToRoot).invert();
    for (let i = 0; i < posAttr.count; i++) {
      _BOW_TMP_A.fromBufferAttribute(posAttr, i).applyMatrix4(mToRoot);
      restRoot[i * 3] = _BOW_TMP_A.x;
      restRoot[i * 3 + 1] = _BOW_TMP_A.y;
      restRoot[i * 3 + 2] = _BOW_TMP_A.z;
    }
    limbs.push({ mesh, geo: clonedGeo, posAttr, restRoot, mFromRoot });
  }

  // Crisp 3D voxel-profile V-bowstring matching the swapped bow's extracted string color & material!
  const strColor = colCnt > 0
    ? new THREE.Color(colRSum / colCnt, colGSum / colCnt, colBSum / colCnt)
    : new THREE.Color(0xc8bba2);
  const stringMat = new THREE.MeshStandardMaterial({
    color: strColor,
    roughness: hasEmissiveStr ? 0.32 : 0.80,
    metalness: hasEmissiveStr ? 0.15 : 0.03,
    emissive: hasEmissiveStr ? strColor.clone() : new THREE.Color(0x000000),
    emissiveIntensity: hasEmissiveStr ? 0.55 : 0.0,
  });
  const serveMat = new THREE.MeshStandardMaterial({
    color: hasEmissiveStr ? strColor.clone().multiplyScalar(1.1) : new THREE.Color(0x4a3829),
    roughness: 0.72,
    metalness: 0.05,
  });

  const stringGeo = new THREE.BoxGeometry(0.014, 1.0, 0.018);
  const serveGeo = new THREE.BoxGeometry(0.017, 0.044, 0.020);
  const segTop = new THREE.Mesh(stringGeo, stringMat);
  const segBot = new THREE.Mesh(stringGeo, stringMat);
  const nockServe = new THREE.Mesh(serveGeo, serveMat);
  segTop.castShadow = !hasEmissiveStr;
  segBot.castShadow = !hasEmissiveStr;
  nockServe.castShadow = true;
  ORIG_MATS.set(segTop, stringMat);
  ORIG_MATS.set(segBot, stringMat);
  ORIG_MATS.set(nockServe, serveMat);

  const strGroup = new THREE.Group();
  strGroup.name = 'vfa_live_bowstring';
  strGroup.add(segTop, segBot, nockServe);
  wScene.add(strGroup);

  const deformer = {
    limbs,
    strGroup,
    segTop,
    segBot,
    nockServe,
    stringGeo,
    serveGeo,
    stringMat,
    serveMat,
    zStr0,
    yTipHi,
    yTipLo,
    yHalf,
    lastBd: Number.NaN,
    lastNx: Number.NaN,
    lastNy: Number.NaN,
    lastBr: Number.NaN,
  };
  applyLiveBowDeform(deformer, { bd: 0, bn: [0, 0.082], br: Math.abs(zStr0) });
  return deformer;
}

function orientBowStringHalf(mesh, pEnd, pNock) {
  _BOW_TMP_DIR.subVectors(pEnd, pNock);
  const len = _BOW_TMP_DIR.length();
  if (len < 1e-4) {
    mesh.visible = false;
    return;
  }
  mesh.visible = true;
  _BOW_TMP_MID.addVectors(pEnd, pNock).multiplyScalar(0.5);
  mesh.position.copy(_BOW_TMP_MID);
  _BOW_TMP_DIR.divideScalar(len);
  mesh.quaternion.setFromUnitVectors(_BOW_UP_AXIS, _BOW_TMP_DIR);
  mesh.scale.set(1, len, 1);
}

function applyLiveBowDeform(deformer, xf) {
  if (!deformer) return;
  const bd = Number(xf?.bd || 0);
  const bn = Array.isArray(xf?.bn) && xf.bn.length >= 2 ? xf.bn : [-0.021, 0.082];
  const br = Number(xf?.br || 0);
  if (
    Math.abs(bd - deformer.lastBd) < 1e-5
    && Math.abs(bn[0] - deformer.lastNx) < 1e-5
    && Math.abs(bn[1] - deformer.lastNy) < 1e-5
    && Math.abs(br - deformer.lastBr) < 1e-5
  ) {
    return;
  }
  deformer.lastBd = bd;
  deformer.lastNx = bn[0];
  deformer.lastNy = bn[1];
  deformer.lastBr = br;

  const absBd = Math.abs(bd);
  const yHalf = deformer.yHalf;

  // 1) Flex upper & lower bow limbs smoothly backward (-Z in glTF) under draw tension
  for (const limb of deformer.limbs) {
    const { posAttr, restRoot, mFromRoot } = limb;
    const arr = posAttr.array;
    const n = posAttr.count;
    for (let i = 0; i < n; i++) {
      const i3 = i * 3;
      const rx = restRoot[i3];
      const ry = restRoot[i3 + 1];
      const rz = restRoot[i3 + 2];
      const uL = Math.max(0, Math.min(1, (Math.abs(ry) - 0.168) / yHalf));
      const u2 = uL * uL;
      _BOW_TMP_A.set(
        rx,
        ry - Math.sign(ry) * (0.075 * absBd) * u2,
        rz - (0.20 * bd) * u2
      );
      _BOW_TMP_A.applyMatrix4(mFromRoot);
      arr[i3] = _BOW_TMP_A.x;
      arr[i3 + 1] = _BOW_TMP_A.y;
      arr[i3 + 2] = _BOW_TMP_A.z;
    }
    posAttr.needsUpdate = true;
    limb.geo.computeBoundingSphere();
  }

  // 2) Update live 2-segment V-bowstring & nock serving collar
  const dzTip = 0.20 * bd;
  const dyTip = 0.075 * absBd;
  _BOW_TMP_PTOP.set(0, deformer.yTipHi - dyTip, deformer.zStr0 - dzTip);
  _BOW_TMP_PBOT.set(0, deformer.yTipLo + dyTip, deformer.zStr0 - dzTip);

  let nx = 0;
  let ny = Math.max(deformer.yTipLo + 0.08, Math.min(deformer.yTipHi - 0.08, bn[1]));
  let nz = deformer.zStr0;
  if (bd > 0.001) {
    // Smoothly bridge any brace-height delta for shorter hunting/crescent bows so the V-string
    // locks right into the archer's drawing fingers & swapped arrow nock throughout the draw!
    const ramp = Math.min(1, bd / 0.10);
    const extraBrace = br > 0 ? Math.max(0, br - Math.abs(deformer.zStr0)) * ramp : 0;
    nz = deformer.zStr0 - bd - extraBrace;
    nx = bn[0] * Math.min(1, bd / 0.05);
  } else if (bd < -0.001) {
    // Release twang overshoot forward past resting brace line!
    nz = deformer.zStr0 - bd;
    nx = 0;
  }
  _BOW_TMP_PNOCK.set(nx, ny, nz);

  orientBowStringHalf(deformer.segTop, _BOW_TMP_PTOP, _BOW_TMP_PNOCK);
  orientBowStringHalf(deformer.segBot, _BOW_TMP_PNOCK, _BOW_TMP_PBOT);
  deformer.nockServe.position.copy(_BOW_TMP_PNOCK);
  deformer.nockServe.visible = true;
}

function ensureExtraSocketClones(slotName, needCount) {
  if (!vfaExtraSockets || !vfaExtraSockets[slotName]) return;
  const pool = vfaExtraSockets[slotName];
  const meta = vfaSlotMeta[slotName];
  if (!meta?.glbUrl) return;
  const cached = state.glbCache.get(meta.glbUrl);
  if (!cached) return;
  while (pool.children.length < needCount) {
    const holder = new THREE.Group();
    holder.visible = false;
    const inner = new THREE.Group();
    const wClone = cached.clone(true);
    calibrateImportedMaterials(wClone);
    wClone.traverse((obj) => {
      if (!obj.isMesh) return;
      ORIG_MATS.set(obj, obj.material);
      if (state.silhouette) obj.material = SIL_MAT;
    });
    inner.add(wClone);
    holder.add(inner);
    holder.userData.inner = inner;
    pool.add(holder);
  }
}

async function syncVfaLiveEquipmentMeshes(token = null) {
  if (!vfaLiveSockets || !state.vfaClip) return;
  for (const slotName of ['weapon_r', 'shield_l']) {
    const grp = vfaLiveSockets[slotName];
    const extraPool = vfaExtraSockets?.[slotName] || null;
    if (!grp) continue;
    const pol = getLiveEquipSlotPolicy(slotName);
    const wantId = pol.mountId;
    if (vfaMountedIds[slotName] === wantId) {
      // Clip might have switched (e.g., inside a scenario) to one needing more extra projectile clones
      if (wantId && extraPool && vfaSlotMeta[slotName]?.glbUrl) {
        const extraTrack = state.camTrack?.extra_sockets?.[slotName];
        if (Array.isArray(extraTrack)) {
          let maxN = 0;
          for (const frInsts of extraTrack) {
            if (Array.isArray(frInsts) && frInsts.length > maxN) maxN = frInsts.length;
          }
          if (maxN > extraPool.children.length) {
            ensureExtraSocketClones(slotName, maxN);
          }
        }
      }
      continue;
    }
    if (vfaSlotMeta[slotName]?.bowDeformer) {
      disposeLiveBowDeformer(vfaSlotMeta[slotName].bowDeformer);
    }
    while (grp.children.length > 0) grp.remove(grp.children[0]);
    if (extraPool) {
      while (extraPool.children.length > 0) extraPool.remove(extraPool.children[0]);
    }
    vfaMountedIds[slotName] = wantId;
    vfaSlotMeta[slotName] = null;
    if (!wantId) continue;
    const wObj = state.manifest?.weapons?.find((w) => w.id === wantId);
    if (!wObj?.glb) continue;
    try {
      const wScene = await loadGLB(wObj.glb);
      if (token !== null && token !== loadToken) return;
      if (!vfaLiveSockets || vfaLiveSockets[slotName] !== grp || vfaMountedIds[slotName] !== wantId) return;
      wScene.updateMatrixWorld(true);
      const wBox = new THREE.Box3().setFromObject(wScene);
      const bowDeformer = slotName === 'shield_l' ? prepareLiveBowDeformer(wScene) : null;
      vfaSlotMeta[slotName] = {
        glbUrl: wObj.glb,
        minY: wBox.isEmpty() ? 0 : wBox.min.y,
        maxY: wBox.isEmpty() ? 0 : wBox.max.y,
        bowDeformer,
      };
      grp.add(wScene);
      if (extraPool) {
        const extraTrack = state.camTrack?.extra_sockets?.[slotName];
        let maxN = 0;
        if (Array.isArray(extraTrack)) {
          for (const frInsts of extraTrack) {
            if (Array.isArray(frInsts) && frInsts.length > maxN) maxN = frInsts.length;
          }
        }
        if (maxN > 0) {
          ensureExtraSocketClones(slotName, maxN);
        }
      }
    } catch (err) {
      console.warn(`Live VFA mount failed for ${wantId}:`, err);
    }
  }
  applySilhouetteAndToggles();
}

function syncVfaFrameEquipment(frameIdx) {
  const clip = state.vfaClip;
  const camTrack = state.camTrack;
  if (!clip || !vfaMeshes) return;
  const polR = getLiveEquipSlotPolicy('weapon_r', clip, camTrack);
  const polL = getLiveEquipSlotPolicy('shield_l', clip, camTrack);
  for (let b = BUCKET_WEAPON_R_OFF; b < BUCKET_SHIELD_L_OFF; b++) {
    const mesh = vfaMeshes[b];
    mesh.visible = (mesh.geometry !== sharedEmptyGeo) && !polR.hideBaked;
  }
  for (let b = BUCKET_SHIELD_L_OFF; b < NUM_BUCKETS; b++) {
    const mesh = vfaMeshes[b];
    mesh.visible = (mesh.geometry !== sharedEmptyGeo) && !polL.hideBaked;
  }
  if (!vfaLiveSockets) return;
  for (const [slotName, pol] of [['weapon_r', polR], ['shield_l', polL]]) {
    const grp = vfaLiveSockets[slotName];
    if (!grp) continue;
    const track = camTrack?.sockets?.[slotName];
    if (!pol.mountId || !Array.isArray(track) || track.length === 0) {
      grp.visible = false;
    } else {
      const fi = Math.max(0, Math.min(track.length - 1, frameIdx));
      const xf = track[fi];
      if (!xf || xf.v === 0) {
        grp.visible = false;
      } else {
        grp.position.set(xf.p[0], xf.p[1], xf.p[2]);
        grp.quaternion.set(xf.q[0], xf.q[1], xf.q[2], xf.q[3]);
        grp.visible = true;
        if (slotName === 'shield_l' && vfaSlotMeta.shield_l?.bowDeformer) {
          applyLiveBowDeform(vfaSlotMeta.shield_l.bowDeformer, xf);
        }
      }
    }

    // Sync extra live weapon instances (e.g. swapped flying arrows, fanned triple arrows, parabolic volleys!)
    const extraPool = vfaExtraSockets?.[slotName];
    if (extraPool) {
      const extraTrack = camTrack?.extra_sockets?.[slotName];
      const meta = vfaSlotMeta[slotName];
      if (!pol.mountId || !meta || !Array.isArray(extraTrack) || extraTrack.length === 0) {
        for (const ch of extraPool.children) ch.visible = false;
      } else {
        const fi = Math.max(0, Math.min(extraTrack.length - 1, frameIdx));
        const insts = Array.isArray(extraTrack[fi]) ? extraTrack[fi] : [];
        if (insts.length > extraPool.children.length) {
          ensureExtraSocketClones(slotName, insts.length);
        }
        for (let i = 0; i < extraPool.children.length; i++) {
          const holder = extraPool.children[i];
          if (i < insts.length) {
            const exf = insts[i];
            holder.position.set(exf.p[0], exf.p[1], exf.p[2]);
            holder.quaternion.set(exf.q[0], exf.q[1], exf.q[2], exf.q[3]);
            const inner = holder.userData.inner;
            if (inner) {
              if (exf.a === 'tip') {
                inner.position.set(0, -meta.maxY, 0);
              } else if (exf.a === 'nock') {
                inner.position.set(0, -meta.minY, 0);
              } else {
                inner.position.set(0, 0, 0);
              }
            }
            holder.visible = true;
          } else {
            holder.visible = false;
          }
        }
      }
    }
  }
}

let arenaCache = null;

async function loadArenaRig(token, signal) {
  const url = state.classObj.arena_rig;
  const digest = state.classObj.sha256;
  if (arenaCache?.url === url && arenaCache.digest === digest) return arenaCache.rig;
  const motion = state.classObj.archer_motion;
  const [{decodeArenaRig}, bytes, player, data] = await Promise.all([
    import('./arena.js?v=arena-archer-1'),
    fetchAssetWithFallback(url, {signal, responseType: 'arrayBuffer', stallTimeoutMs: 15000}),
    motion ? import('./arena-archer.js?v=1') : null,
    motion ? fetchAssetWithFallback(motion, {signal, responseType: 'json'}) : null,
  ]);
  if (token !== loadToken) return null;
  const rig = await decodeArenaRig(bytes, player?.createArcherPlayer.bind(null, data));
  if (token !== loadToken) { rig.dispose(); return null; }
  arenaCache?.rig.dispose();
  arenaCache = {url, rig, digest};
  return rig;
}

async function openArenaClip(meta, resetCam, {token, signal}) {
  setLoading(true, 'Loading arena model…');
  try {
    const rig = await loadArenaRig(token, signal);
    if (!rig || token !== loadToken) return;
    const clip = rig.tracks.get(meta?.name || 'idle_far');
    if (!clip) throw new Error('Missing arena clip');
    clearStage();
    stageRoot.rotation.y = 0;
    stageRoot.add(rig.root);
    state.vfaClip = meta ? {...clip, arena: rig} : null;
    state.frameIdx = state.frameAccum = 0;
    state.playing = Boolean(meta);
    const oldBounds = currentBounds;
    const bounds = rig.bounds(clip);
    currentBounds = {...bounds, radius: bounds.radius * Math.max(1, 1.08 / camera.aspect)};
    rig.show(clip, 0);
    if (!meta && state.classObj.archer_motion) rig.updateEffects(0, false);
    if (!resetCam) {
      const dir = camera.position.clone().sub(controls.target);
      controls.target.add(currentBounds.center).sub(oldBounds.center);
      camera.position.copy(controls.target).addScaledVector(dir, currentBounds.radius / oldBounds.radius);
    }
    updateStudioRigForBounds();
    applySilhouetteAndToggles();
    if (resetCam) setCameraPreset('threequarter');
    document.getElementById('anim-transport').style.display = meta ? 'flex' : 'none';
    document.getElementById('media-3d').classList.toggle('no-transport', !meta);
    document.getElementById('btn-play').textContent = meta ? '⏸' : '▶';
    const scrubber = document.getElementById('frame-scrubber');
    scrubber.min = '0';
    scrubber.max = String(clip.nFrames - 1);
    if (meta) showVfaFrame(0);
    document.getElementById('hud-mode-label').textContent = meta
      ? `Arena · ${clip.name} · ${clip.nFrames}f @ ${clip.fps} fps`
      : `Arena · ${rig.tracks.size} clips`;
  } catch (error) {
    if (token === loadToken && !signal.aborted)
      document.getElementById('hud-mode-label').textContent = 'Load error: ' + error.message;
  } finally {
    if (token === loadToken) setLoading(false);
  }
}

function showVfaFrame(idx) {
  const track = state.vfaClip;
  if (track?.arena) {
    const f = ((idx % track.nFrames) + track.nFrames) % track.nFrames;
    state.frameIdx = f;
    const pos = track.arena.show(track, f).applyQuaternion(stageRoot.quaternion);
    const delta = pos.clone().sub(stageRoot.position);
    camera.position.add(delta);
    controls.target.add(delta);
    setStageOffsetXZ(pos.x, pos.z);
    document.getElementById('frame-scrubber').value = String(f);
    document.getElementById('frame-readout').textContent = `f${f} / ${track.nFrames - 1}`;
    return;
  }
  const clip = state.vfaClip;
  if (!clip || !vfaMeshes || clip.nFrames <= 0) return;
  const f = ((idx % clip.nFrames) + clip.nFrames) % clip.nFrames;
  state.frameIdx = f;
  const built = buildVfaFrameBuckets(clip, f);
  for (let b = 0; b < NUM_BUCKETS; b++) {
    const g = built.geos[b] || sharedEmptyGeo;
    const mesh = vfaMeshes[b];
    mesh.geometry = g;
    const isVfx = b >= BUCKET_VFX_OFF && b < BUCKET_WEAPON_R_OFF;
    const hasGeo = g !== sharedEmptyGeo;
    mesh.visible = hasGeo && (!isVfx || (state.showVfx && !state.silhouette));
  }
  syncVfaFrameEquipment(f);
  const scrubber = document.getElementById('frame-scrubber');
  scrubber.value = String(f);
  const label = `f${String(f).padStart(2, '0')} / ${clip.nFrames - 1}`;
  document.getElementById('frame-readout').textContent = label;
  if (isCineCamActive()) {
    applyCineCamFrame(f);
  }
}

function isViewportVisible() {
  if (document.hidden || filmDialog.open) return false;
  if (state.mediaTab !== '3d') return false;
  const studio = document.getElementById('view-studio');
  return Boolean(studio && studio.classList.contains('active'));
}

function renderViewport() {
  state.vfaClip?.arena?.updateEffects(state.playing ? state.frameAccum : 0, state.showVfx && !state.silhouette);
  if (state.silhouette || !composer) {
    const prevTM = renderer.toneMapping;
    if (state.silhouette) renderer.toneMapping = THREE.NoToneMapping;
    renderer.render(scene, camera);
    renderer.toneMapping = prevTM;
  } else {
    composer.render();
  }
}

function createVfaStageMeshes() {
  vfaGroup = new THREE.Group();
  vfaMeshes = new Array(NUM_BUCKETS);
  for (let b = 0; b < NUM_BUCKETS; b++) {
    const matIdx = b % NUM_PBR_MATS;
    const isVfx = b >= BUCKET_VFX_OFF && b < BUCKET_WEAPON_R_OFF;
    const mat = VFA_MATS[matIdx];
    const mesh = new THREE.Mesh(sharedEmptyGeo, mat);
    const isEmOrVoid = MAT_IS_EMISSIVE_OR_VOID[matIdx] === 1;
    mesh.castShadow = !isVfx && !isEmOrVoid;
    mesh.receiveShadow = !isEmOrVoid;
    mesh.userData.isVfx = isVfx;
    mesh.userData.equipSlot = b >= BUCKET_WEAPON_R_OFF && b < BUCKET_SHIELD_L_OFF
      ? 'weapon_r'
      : (b >= BUCKET_SHIELD_L_OFF ? 'shield_l' : null);
    mesh.visible = false;
    ORIG_MATS.set(mesh, mat);
    vfaMeshes[b] = mesh;
    vfaGroup.add(mesh);
  }
  vfaLiveSockets = {
    weapon_r: new THREE.Group(),
    shield_l: new THREE.Group(),
  };
  vfaExtraSockets = {
    weapon_r: new THREE.Group(),
    shield_l: new THREE.Group(),
  };
  vfaLiveSockets.weapon_r.name = 'vfa_live_weapon_r';
  vfaLiveSockets.shield_l.name = 'vfa_live_shield_l';
  vfaExtraSockets.weapon_r.name = 'vfa_extra_weapon_r';
  vfaExtraSockets.shield_l.name = 'vfa_extra_shield_l';
  vfaLiveSockets.weapon_r.visible = false;
  vfaLiveSockets.shield_l.visible = false;
  vfaMountedIds = { weapon_r: null, shield_l: null };
  vfaSlotMeta = { weapon_r: null, shield_l: null };
  vfaGroup.add(vfaLiveSockets.weapon_r);
  vfaGroup.add(vfaLiveSockets.shield_l);
  vfaGroup.add(vfaExtraSockets.weapon_r);
  vfaGroup.add(vfaExtraSockets.shield_l);
  stageRoot.add(vfaGroup);
}

function getScenarioFrameDurationSec(scen, step, localFrame, clipFrame) {
  const clip = step.clip;
  const baseSec = 1.0 / Math.max(1, clip.fps || 24);
  if (clip.hitstopFrame >= 0 && clipFrame === clip.hitstopFrame && clip.hitstopMs > 0) {
    return clip.hitstopMs / 1000.0;
  }
  // Skip intermediate endHoldMs so combo steps chain seamlessly; add a clean breather at scenario end
  if (step.index === scen.steps.length - 1 && localFrame === step.frameCount - 1) {
    return Math.max(baseSec, 0.36);
  }
  return baseSec;
}

function updateScenarioBarProgress() {
  const scen = state.scenario;
  if (!scen || !scen.stepEls) return;
  for (let i = 0; i < scen.steps.length; i++) {
    const el = scen.stepEls[i];
    if (!el) continue;
    const fill = el.querySelector('.scen-step-fill');
    if (i < scen.stepIdx) {
      el.classList.add('done');
      el.classList.remove('active');
      if (fill) fill.style.width = '100%';
    } else if (i === scen.stepIdx) {
      el.classList.remove('done');
      el.classList.add('active');
      const step = scen.steps[i];
      const pct = Math.min(100, Math.max(4, Math.round(((scen.localFrame + 1) / Math.max(1, step.frameCount)) * 100)));
      if (fill) fill.style.width = `${pct}%`;
    } else {
      el.classList.remove('done', 'active');
      if (fill) fill.style.width = '0%';
    }
  }
}

function updateScenarioHudAndDirector(stepChanged = false) {
  const scen = state.scenario;
  if (!scen) return;
  const step = scen.steps[scen.stepIdx];
  if (!step) return;
  const camTag = step.camTrack ? ' · 🎬 Cine Cam' : (scen.hasAnyCamTrack && state.cineCam ? ' · 🎬 Tracking' : '');
  document.getElementById('hud-mode-label').textContent =
    `${scen.name} · [${scen.stepIdx + 1}/${scen.steps.length}] ${step.shortLabel}${camTag}`;

  if (stepChanged) {
    renderScenarioDirectorDrawer();
    const activePill = scen.stepEls?.[scen.stepIdx];
    if (activePill && typeof activePill.scrollIntoView === 'function') {
      activePill.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' });
    }
  }
}

function showScenarioGlobalFrame(gIdx, opts = {}) {
  const scen = state.scenario;
  if (!scen || (!scen.arena && !vfaMeshes) || scen.totalFrames <= 0) return;
  const { fromUser = false, blendCam = true, trackManualOrbit = true } = opts;

  const total = scen.totalFrames;
  const g = ((gIdx % total) + total) % total;

  // Locate target step
  let targetStepIdx = scen.steps.length - 1;
  for (let i = 0; i < scen.steps.length; i++) {
    const s = scen.steps[i];
    if (g >= s.startFrame && g < s.startFrame + s.frameCount) {
      targetStepIdx = i;
      break;
    }
  }

  const step = scen.steps[targetStepIdx];
  const localFrame = g - step.startFrame;
  const clipFrame = localFrame % Math.max(1, step.cycleLen || step.clip.nFrames);
  const stepChanged = targetStepIdx !== scen.stepIdx || state.vfaClip !== step.clip;

  if (stepChanged) {
    if (isCineCamActive() && blendCam && !fromUser && scen.stepIdx >= 0) {
      snapshotCameraForBlend(0.36);
    }
    const prevClip = state.vfaClip;
    if (!scen.arena && prevClip && prevClip !== step.clip) {
      for (let b = 0; b < NUM_BUCKETS; b++) {
        vfaMeshes[b].geometry = sharedEmptyGeo;
      }
      disposeClipGeometries(prevClip);
    }
    scen.stepIdx = targetStepIdx;
    state.vfaClip = step.clip;
    state.camTrack = step.camTrack || null;
    state.selectedClip = step.clipMeta;
  }

  scen.globalFrame = g;
  scen.localFrame = localFrame;
  state.frameIdx = clipFrame;

  if (scen.arena) {
    const origin = step.origins[Math.floor(localFrame / step.cycleLen)];
    const pos = scen.arena.show(step.clip, clipFrame, origin).applyQuaternion(stageRoot.quaternion);
    setStageOffsetXZ(pos.x, pos.z);
    syncManualOrbitToWorldXZ(pos.x, pos.z, trackManualOrbit);
  } else {
    const glideFrac = step.glideZ !== 0 ? (localFrame / Math.max(1, step.frameCount)) : 0;
    setStageOffsetXZ(step.baseX || 0, step.baseZ + step.glideZ * glideFrac);
    const wPos = getStepCharWorldXZ(step, localFrame, 0);
    syncManualOrbitToWorldXZ(wPos.x, wPos.z, trackManualOrbit);

    const built = buildVfaFrameBuckets(step.clip, clipFrame);
    for (let b = 0; b < NUM_BUCKETS; b++) {
      const gBuf = built.geos[b] || sharedEmptyGeo;
      const mesh = vfaMeshes[b];
      mesh.geometry = gBuf;
      const isVfx = b >= BUCKET_VFX_OFF && b < BUCKET_WEAPON_R_OFF;
      const hasGeo = gBuf !== sharedEmptyGeo;
      mesh.visible = hasGeo && (!isVfx || (state.showVfx && !state.silhouette));
    }
    if (stepChanged) {
      void syncVfaLiveEquipmentMeshes();
    }
    syncVfaFrameEquipment(clipFrame);
  }

  const scrubber = document.getElementById('frame-scrubber');
  scrubber.value = String(g);
  document.getElementById('frame-readout').textContent =
    `${targetStepIdx + 1}/${scen.steps.length} · f${String(g).padStart(3, '0')}/${total - 1}`;

  updateScenarioBarProgress();
  if (stepChanged) {
    updateScenarioHudAndDirector(true);
    updateCineCamUI();
  }
  if (isCineCamActive()) {
    applyCineCamFrame(clipFrame, 0);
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

  if (state.scenario && state.vfaClip) {
    const scen = state.scenario;
    if (state.playing && scen.totalFrames > 1) {
      state.frameAccum += dt * state.speed;
      let steps = 0;
      const maxSteps = scen.arena ? 16 : 4;
      while (steps < maxSteps) {
        const curStep = scen.steps[scen.stepIdx];
        const fDur = getScenarioFrameDurationSec(scen, curStep, scen.localFrame, state.frameIdx);
        if (state.frameAccum < fDur) break;
        state.frameAccum -= fDur;
        const nextG = scen.globalFrame + 1;
        if (nextG >= scen.totalFrames) {
          if (state.scenarioLoop) {
            showScenarioGlobalFrame(0, { fromUser: false, blendCam: true });
          } else {
            state.playing = false;
            state.frameAccum = 0;
            document.getElementById('btn-play').textContent = '▶';
            updateScenarioDirectorLiveBadge();
            break;
          }
        } else {
          showScenarioGlobalFrame(nextG, { fromUser: false, blendCam: true });
        }
        steps++;
      }
      if (steps >= maxSteps) state.frameAccum = 0;
    }

    const curStep = scen.steps[scen.stepIdx];
    const fDur = curStep ? getScenarioFrameDurationSec(scen, curStep, scen.localFrame, state.frameIdx) : (1 / 24);
    const subFrac = (state.playing && fDur > 1e-4) ? Math.max(0, Math.min(1, state.frameAccum / fDur)) : 0;

    // 60 FPS sub-frame root-motion glide & continuous 2D (X, Z) manual-orbit tracking (ZERO 1-frame seam teleports!)
    if (!scen.arena && curStep && state.playing) {
      if (curStep.glideZ !== 0) {
        const glideFrac = Math.min(1, (scen.localFrame + subFrac) / Math.max(1, curStep.frameCount));
        setStageOffsetXZ(curStep.baseX || 0, curStep.baseZ + curStep.glideZ * glideFrac);
      }
      const wPos = getStepCharWorldXZ(curStep, scen.localFrame, subFrac);
      syncManualOrbitToWorldXZ(wPos.x, wPos.z, true);
    }

    if (isCineCamActive()) {
      let fFloat = state.frameIdx;
      if (state.playing && state.vfaClip.nFrames > 1 && (state.frameIdx < state.vfaClip.nFrames - 1 || state.vfaClip.isLoop)) {
        fFloat = state.frameIdx + subFrac;
      }
      applyCineCamFrame(fFloat, dt);
    } else {
      controls.update();
    }
    renderViewport();
    return;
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

  if (isCineCamActive()) {
    let fFloat = state.frameIdx;
    if (state.playing && state.vfaClip && state.vfaClip.nFrames > 1) {
      const fDur = getVfaFrameDurationSec(state.vfaClip, state.frameIdx);
      const frac = fDur > 1e-4 ? Math.max(0, Math.min(1, state.frameAccum / fDur)) : 0;
      // Smoothly glide between frames during active playback (including wrap seam on loops; hold cleanly on non-loop final frame)
      if (state.frameIdx < state.vfaClip.nFrames - 1 || state.vfaClip.isLoop) {
        fFloat = state.frameIdx + frac;
      }
    }
    applyCineCamFrame(fFloat, dt);
  } else {
    controls.update();
  }
  renderViewport();
}

// ============================================================================
// SCENE LOADING: STATIC RIG + LIVE WEAPON SWAP vs 3D VFA2 ANIMATION vs WEAPON
// ============================================================================
async function loadCharacterStaticRig(resetCam = false, loadCtx = null) {
  const cl = state.classObj;
  if (!cl) return;
  const { token, signal } = loadCtx || beginAsyncLoad();
  setLoading(true, 'Loading 3D Voxel Character Rig…');
  document.getElementById('anim-transport').style.display = 'none';
  document.getElementById('media-3d').classList.add('no-transport');

  try {
    const useBody = Boolean(cl.body_glb);
    const rootUrl = useBody ? cl.body_glb : cl.mounted_glb;
    if (!rootUrl) throw new Error('No 3D GLB exported yet for this character');

    const bodyScene = await loadGLB(rootUrl, signal);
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
          const wScene = await loadGLB(wObj.glb, signal);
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

async function loadCharacterVfaClip(vfanimUrl, label, isPoses = false, resetCam = false, loadCtx = null, camJsonUrl = null) {
  const { token, signal } = loadCtx || beginAsyncLoad();
  setLoading(true, `Streaming 3D Volumetric Animation (${label})…`);
  let lastProgressTs = 0;
  const onProgress = (loaded, total, mirrorName) => {
    if (token !== loadToken) return;
    const now = performance.now();
    if (now - lastProgressTs < 80 && loaded < total) return;
    lastProgressTs = now;
    const mb = (loaded / 1048576).toFixed(1);
    const suffix = total > 0 ? `${mb} / ${(total / 1048576).toFixed(1)} MB` : `${mb} MB`;
    const via = mirrorName ? ` · ${mirrorName}` : '';
    setLoading(true, `Streaming ${label}… ${suffix}${via}`);
  };
  try {
    const [clip, camTrack] = await Promise.all([
      loadVfaAnim(vfanimUrl, signal, onProgress),
      camJsonUrl ? loadCamTrack(camJsonUrl, signal).catch(() => null) : Promise.resolve(null),
    ]);
    if (token !== loadToken) return;

    clearStage();
    stageRoot.rotation.y = 0;
    state.vfaClip = clip;
    state.camTrack = camTrack;
    state.cineCam = Boolean(camTrack && state.cineCamPref);
    if (state.cineCam && state.autoSpin) {
      state.autoSpin = false;
      document.getElementById('btn-spin')?.classList.remove('active');
    }
    state.frameIdx = 0;
    state.frameAccum = 0;
    state.playing = !isPoses;

    createVfaStageMeshes();
    await syncVfaLiveEquipmentMeshes(token);
    if (token !== loadToken) return;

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
    if (isCineCamActive()) {
      applyCineCamFrame(0);
    } else if (resetCam) {
      setCameraPreset('threequarter');
    }
    const verTag = clip.version >= 2 ? 'VFA2' : 'VFA1';
    const camTag = state.camTrack ? ' · 🎬 Cine Cam' : '';
    const swapTag = (
      getLiveEquipSlotPolicy('weapon_r').mountId
      || getLiveEquipSlotPolicy('shield_l').mountId
      || getLiveEquipSlotPolicy('weapon_r').hideBaked
      || getLiveEquipSlotPolicy('shield_l').hideBaked
    ) ? ' · ⚔ Live Swap' : '';
    document.getElementById('hud-mode-label').textContent = `3D ${verTag} · ${label} (${clip.nFrames}f @ ${clip.fps}fps)${camTag}${swapTag}`;
  } catch (err) {
    if (token !== loadToken || err?.name === 'AbortError') return;
    document.getElementById('hud-mode-label').textContent = `3D anim unavailable: ${err.message}`;
  } finally {
    if (token === loadToken) setLoading(false);
  }
}

async function loadStandaloneWeapon(wObj) {
  const { token, signal } = beginAsyncLoad();
  setLoading(true, `Loading ${wObj.name}…`);
  document.getElementById('anim-transport').style.display = 'none';
  document.getElementById('media-3d').classList.add('no-transport');
  try {
    if (!wObj.glb) throw new Error('No 3D GLB available yet');
    const wScene = await loadGLB(wObj.glb, signal);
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
// COMBAT SCENARIOS ENGINE: PRELOADER, TIMELINE, CUSTOM BUILDER & DIRECTOR UI
// ============================================================================
function getStyle3dClipMap() {
  const activeStyle = getActiveWeaponStyleObj();
  const clips = activeStyle?.clips || state.classObj?.clips || [];
  const map = new Map();
  for (const c of clips) {
    if (c && (c.vfanim || state.classObj?.arena_rig) && !map.has(c.name)) {
      map.set(c.name, c);
    }
  }
  return map;
}

function getAvailableScenariosForStyle() {
  const clipMap = getStyle3dClipMap();
  const out = [];
  let catalog = state.classObj?.arena_rig
    ? [ARENA_FOOTWORK, ...COMBAT_SCENARIOS.map(arenaPreset)] : COMBAT_SCENARIOS;
  if (state.classObj?.archer_motion) catalog = [ARCHER_DRILL, ...catalog.map(archerPreset)];
  for (const preset of catalog) {
    const validSteps = [];
    for (const st of preset.steps) {
      const meta = clipMap.get(st.clipName);
      if (meta) {
        validSteps.push({ clipName: st.clipName, loops: Math.max(1, st.loops || 1), clipMeta: meta });
      }
    }
    if (validSteps.length >= 2) {
      const hasCam = validSteps.some((s) => Boolean(s.clipMeta.cam_json));
      out.push({
        id: preset.id,
        name: preset.name,
        desc: preset.desc,
        steps: state.classObj?.arena_rig ? arenaSteps(validSteps, clipMap) : validSteps,
        hasCam,
      });
    }
  }
  return out;
}

function setAnimModeTab(tab) {
  state.animTab = tab === 'scenarios' ? 'scenarios' : 'clips';
  document.getElementById('tab-anim-clips')?.classList.toggle('active', state.animTab === 'clips');
  document.getElementById('tab-anim-scenarios')?.classList.toggle('active', state.animTab === 'scenarios');
  const animList = document.getElementById('anim-list');
  const scenPanel = document.getElementById('scenario-panel');
  if (animList) animList.style.display = state.animTab === 'clips' ? 'flex' : 'none';
  if (scenPanel) scenPanel.style.display = state.animTab === 'scenarios' ? 'flex' : 'none';
}

function renderScenarioBar() {
  const bar = document.getElementById('scenario-bar');
  const stepsWrap = document.getElementById('scenario-bar-steps');
  const loopBtn = document.getElementById('btn-scen-loop');
  const scen = state.scenario;
  if (!bar || !stepsWrap) return;

  if (!scen) {
    bar.style.display = 'none';
    stepsWrap.innerHTML = '';
    return;
  }

  bar.style.display = 'flex';
  if (loopBtn) loopBtn.classList.toggle('active', state.scenarioLoop);
  stepsWrap.innerHTML = '';
  scen.stepEls = [];

  for (let i = 0; i < scen.steps.length; i++) {
    const st = scen.steps[i];
    const btn = document.createElement('button');
    btn.className = 'scen-step';
    btn.title = `${i + 1}. ${st.clipName} (${st.clipMeta.start_pose} → ${st.clipMeta.end_pose}) · Click to jump`;
    const camDot = st.camTrack ? ' 🎬' : '';
    btn.innerHTML = `<span class="scen-step-fill"></span><span class="scen-step-lbl">${i + 1}. ${escHtml(st.shortLabel)}${camDot}</span>`;
    btn.onclick = () => {
      state.frameAccum = 0;
      if (state.scenario && !state.playing && state.scenario.globalFrame >= state.scenario.totalFrames - 1) {
        state.playing = true;
        document.getElementById('btn-play').textContent = '⏸';
        updateScenarioDirectorLiveBadge();
      }
      showScenarioGlobalFrame(st.startFrame, { fromUser: true, blendCam: false });
    };
    stepsWrap.appendChild(btn);
    scen.stepEls.push(btn);
  }
  updateScenarioBarProgress();
}

function updateScenarioDirectorLiveBadge() {
  const scen = state.scenario;
  if (!scen || state.mediaTab === 'portraits') return;
  const badge = document.getElementById('critic-badge');
  if (!badge) return;
  badge.className = `verdict-pill ${state.playing ? 'badge-green' : 'badge-amber'}`;
  badge.textContent = state.playing ? 'LIVE REEL' : 'PAUSED';
}

function renderScenarioDirectorDrawer() {
  const scen = state.scenario;
  if (!scen) return;
  const titleEl = document.querySelector('.critic-card .panel-title');
  if (titleEl) titleEl.textContent = '🎬 Scenario Director';

  const step = scen.steps[scen.stepIdx] || scen.steps[0];
  document.getElementById('critic-stage-label').textContent =
    `${scen.name} · Step ${scen.stepIdx + 1}/${scen.steps.length} · ~${scen.totalSec.toFixed(1)}s`;
  updateScenarioDirectorLiveBadge();

  const hero = document.getElementById('critic-score-hero');
  const curCrit = step?.clipMeta?.critique;
  if (curCrit && typeof curCrit.average_score === 'number') {
    hero.innerHTML = `<span class="score-big">${Number(curCrit.average_score).toFixed(1)}</span><span class="score-outof">/ 10 · ${escHtml(step.clipName)}</span>`;
  } else {
    hero.innerHTML = `<span class="score-big">${scen.stepIdx + 1}<span style="opacity:0.45">/${scen.steps.length}</span></span><span class="score-outof">${escHtml(step?.clipName || '')}</span>`;
  }

  const meta = document.getElementById('critic-meta');
  const cineText = scen.hasAnyCamTrack ? (state.cineCam ? 'Active' : 'Manual') : 'Orbit';
  meta.innerHTML = `
    <span>Steps: <strong>${scen.steps.length}</strong></span>
    <span>Frames: <strong>${scen.totalFrames}</strong></span>
    <span>Camera: <strong>${cineText}</strong></span>
    <span>Loop: <strong>${state.scenarioLoop ? 'ON' : 'OFF'}</strong></span>
  `;

  const bars = document.getElementById('critic-bars');
  bars.innerHTML = '';
  const listWrap = document.createElement('div');
  listWrap.className = 'director-steps';
  for (let i = 0; i < scen.steps.length; i++) {
    const st = scen.steps[i];
    const row = document.createElement('button');
    row.className = `director-step ${i === scen.stepIdx ? 'active' : ''}`;
    const camBadge = st.camTrack ? ' 🎬' : '';
    row.innerHTML = `
      <span>${i + 1}. ${escHtml(st.shortLabel)}${camBadge}</span>
      <span class="director-step-pose">${escHtml(st.clipMeta.start_pose || '')}→${escHtml(st.clipMeta.end_pose || '')}</span>
    `;
    row.onclick = () => {
      state.frameAccum = 0;
      showScenarioGlobalFrame(st.startFrame, { fromUser: true, blendCam: false });
    };
    listWrap.appendChild(row);
  }
  bars.appendChild(listWrap);

  const sum = document.getElementById('critic-summary');
  sum.textContent = curCrit?.summary
    ? `${scen.desc} — Active clip (${step.clipName}): ${curCrit.summary}`
    : scen.desc;

  document.getElementById('critic-issues').innerHTML = '';
  const strengths = document.getElementById('critic-strengths');
  strengths.innerHTML = '';
  for (const st of (curCrit?.strengths || []).slice(0, 4)) {
    const li = document.createElement('li');
    li.textContent = st;
    strengths.appendChild(li);
  }
}

function renderScenariosPanel() {
  const list = document.getElementById('scenario-list');
  const countEl = document.getElementById('count-scenarios');
  if (!list) return;

  const presets = getAvailableScenariosForStyle();
  if (countEl) countEl.textContent = String(presets.length);
  list.innerHTML = '';

  if (presets.length === 0) {
    list.innerHTML = '<div class="muted" style="font-size:12px;padding:6px">Not enough 3D VFA clips exported yet to chain combat scenarios.</div>';
    return;
  }

  for (const preset of presets) {
    const isAct = Boolean(state.scenario && state.scenario.id === preset.id);
    const card = document.createElement('div');
    card.className = `scenario-card ${isAct ? 'active' : ''}`;
    card.setAttribute('role', 'button');
    card.tabIndex = 0;

    const chainHtml = preset.steps
      .map((s) => `<span class="scen-mini-chip">${escHtml(getClipShortLabel(s.clipName, s.loops))}</span>`)
      .join('<span class="scen-arrow">→</span>');

    const camPill = preset.hasCam ? ' · 🎬' : '';
    card.innerHTML = `
      <div class="scenario-card-top">
        <span class="scenario-title">${escHtml(preset.name)}</span>
        <div class="scenario-card-btns">
          <span class="scenario-meta-pill">${preset.steps.length} clips${camPill}</span>
          <button type="button" class="btn-edit-scen" title="Clone preset into Custom Sequence Builder">✎</button>
        </div>
      </div>
      <div class="scenario-desc">${escHtml(preset.desc)}</div>
      <div class="scenario-chain">${chainHtml}</div>
    `;

    card.onclick = () => startScenario(preset, true);
    card.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        startScenario(preset, true);
      }
    };
    const editBtn = card.querySelector('.btn-edit-scen');
    if (editBtn) {
      editBtn.onclick = (e) => {
        e.stopPropagation();
        state.customSeq = preset.steps.map((s) => ({ clipName: s.clipName, loops: s.loops }));
        renderCustomBuilder();
        document.getElementById('custom-builder')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      };
    }
    list.appendChild(card);
  }
}

function renderCustomBuilder() {
  const sel = document.getElementById('sel-builder-clip');
  const chipsWrap = document.getElementById('builder-chips');
  const playBtn = document.getElementById('btn-builder-play');
  if (!sel || !chipsWrap || !playBtn) return;

  const clipMap = getStyle3dClipMap();
  const prevVal = sel.value;
  sel.innerHTML = '';

  const groups = new Map();
  for (const clip of clipMap.values()) {
    const g = clip.group || 'combat';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(clip);
  }
  for (const [gName, items] of groups.entries()) {
    const grp = document.createElement('optgroup');
    grp.label = gName.toUpperCase();
    for (const c of items) {
      const o = document.createElement('option');
      o.value = c.name;
      o.textContent = `${getClipShortLabel(c.name)} (${c.name})${c.cam_json ? ' 🎬' : ''}`;
      grp.appendChild(o);
    }
    sel.appendChild(grp);
  }
  if (prevVal && clipMap.has(prevVal)) {
    sel.value = prevVal;
  }

  // Prune any custom sequence steps unavailable on the active style
  state.customSeq = state.customSeq.filter((s) => clipMap.has(s.clipName));

  chipsWrap.innerHTML = '';
  if (state.customSeq.length === 0) {
    chipsWrap.innerHTML = '<span class="muted builder-empty">Pick clips above or click ✎ on a preset</span>';
  } else {
    state.customSeq.forEach((item, idx) => {
      const chip = document.createElement('span');
      chip.className = 'builder-chip';
      const loopable = LOOPABLE_SCENARIO_CLIPS.has(item.clipName);
      chip.title = loopable
        ? `${item.clipName} · Click label to toggle ×1 / ×2 loops`
        : item.clipName;

      const lbl = document.createElement('span');
      lbl.textContent = getClipShortLabel(item.clipName, item.loops);
      if (loopable) {
        lbl.style.cursor = 'pointer';
        lbl.onclick = () => {
          item.loops = item.loops >= 2 ? 1 : 2;
          renderCustomBuilder();
        };
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '×';
      del.title = 'Remove step';
      del.onclick = () => {
        state.customSeq.splice(idx, 1);
        renderCustomBuilder();
      };
      chip.appendChild(lbl);
      chip.appendChild(del);
      chipsWrap.appendChild(chip);
    });
  }

  playBtn.disabled = state.customSeq.length === 0;
  playBtn.textContent = state.customSeq.length > 0
    ? `▶ Play Custom Sequence (${state.customSeq.length})`
    : '▶ Play Custom Sequence';
}

function measureVfaCharMeanXZ(clip, frameIdx) {
  const fr = clip?.frames?.[frameIdx];
  if (!fr || !fr.nq || !fr.xArr || !fr.yArr) return null;
  const vm = clip.voxelM || 0.01;
  const isV2 = clip.version >= 2;
  const af = isV2 ? fr.axisFlags : null;
  const meta = isV2 ? null : fr.meta;
  let sx = 0, sy = 0, cnt = 0;
  const step = Math.max(1, Math.floor(fr.nq / 8000));
  for (let i = 0; i < fr.nq; i += step) {
    const isVfx = isV2 ? ((af[i] & 0x08) !== 0) : ((meta[i] >> 3) >= 4);
    if (isVfx) continue;
    sx += fr.xArr[i] + fr.ox;
    sy += fr.yArr[i] + fr.oy;
    cnt++;
  }
  if (cnt === 0) return null;
  return { x: (sx / cnt) * vm, z: -(sy / cnt) * vm };
}

function resolveBakedRootDeltaXZ(stepDef, nextName) {
  // 0) Explicit authored 2D root-motion delta in `cam_json` (`[dx_m, dz_m]` in Three.js meters) is exact to 0.0001 m!
  const rd = stepDef.camTrack?.root_delta;
  if (Array.isArray(rd) && rd.length >= 2 && Number.isFinite(rd[0]) && Number.isFinite(rd[1])) {
    return { x: rd[0], z: rd[1] };
  }
  const rm = CLIP_ROOT_MOTION[stepDef.clipName] || null;
  const scale = (stepDef.clip?.voxelM || 0.01) / 0.01;
  let endX = 0;
  let endZ = 0;

  if (rm?.autoCamOrMeasure) {
    // 1) If clip has an authored camTrack returning to the same orbit anchor, its target delta is exact to 0.0001 m!
    const frames = stepDef.camTrack?.frames;
    if (Array.isArray(frames) && frames.length >= 2) {
      const f0 = frames[0];
      const f1 = frames[frames.length - 1];
      if (f0?.target && f1?.target && Math.abs((f1.dist ?? 0) - (f0.dist ?? 0)) < 0.05 && Math.abs((f1.az_deg ?? 0) - (f0.az_deg ?? 0)) < 0.5) {
        return {
          x: f1.target[0] - f0.target[0],
          z: -(f1.target[1] - f0.target[1]),
        };
      }
    }
    // 2) Otherwise (e.g., Spearman without cam_json), auto-measure actual baked character voxel delta!
    const m0 = measureVfaCharMeanXZ(stepDef.clip, 0);
    const m1 = measureVfaCharMeanXZ(stepDef.clip, (stepDef.clip?.nFrames || 1) - 1);
    if (m0 && m1) {
      const dx = m1.x - m0.x;
      const dz = m1.z - m0.z;
      return {
        x: Math.abs(dx) >= 0.12 ? dx : 0,
        z: Math.abs(dz) >= 0.12 ? dz : 0,
      };
    }
    if (typeof rm.fallbackEndZ === 'number') endZ = rm.fallbackEndZ * scale;
    return { x: endX, z: endZ };
  }

  if (rm && typeof rm.endX === 'number') endX = rm.endX * scale;
  if (rm && typeof rm.endZ === 'number') {
    const rawEnd = (stepDef.clipName === 'hurt_heavy_break' && nextName === 'idle_broken' && typeof rm.toBrokenEndZ === 'number')
      ? rm.toBrokenEndZ
      : rm.endZ;
    endZ = rawEnd * scale;
  } else if (stepDef.clipName === 'idle_broken' && nextName && nextName !== 'idle_broken') {
    endZ = -0.12 * scale;
  }
  return { x: endX, z: endZ };
}

function computeScenarioTimeline(stepDefs) {
  let cursorFrame = 0;
  let cursorX = 0;
  let cursorZ = 0;
  let minX = 0;
  let maxX = 0;
  let minZ = 0;
  let maxZ = 0;
  let totalSec = 0;

  const builtSteps = stepDefs.map((s, idx) => {
    const loops = Math.max(1, s.loops || 1);
    const nextStep = stepDefs[idx + 1] || null;
    const nextName = nextStep?.clipName || '';
    // VFA2 already strips duplicate closing frames on loop clips (`nFrames` is exact cycle length!).
    // For non-loop clips whose final frame shares the exact boundary pose of the next step (e.g. `approach_run_start -> approach_run`
    // or `IDLE_CLOSE -> IDLE_CLOSE` combo chains), trim the single overlapping end frame for silky 24 FPS cadence!
    const samePoseBridge = !s.clip.isLoop && Boolean(nextStep) && s.clip.nFrames > 2 && (
      (s.clipName === 'approach_run_start' && nextName === 'approach_run')
      || Boolean(s.clipMeta?.end_pose && nextStep.clipMeta?.start_pose && s.clipMeta.end_pose === nextStep.clipMeta.start_pose)
    );
    const cycleLen = samePoseBridge ? (s.clip.nFrames - 1) : Math.max(1, s.clip.nFrames);
    const frameCount = cycleLen * loops;
    const scale = (s.clip.voxelM || 0.01) / 0.01;
    const rm = CLIP_ROOT_MOTION[s.clipName] || null;
    const baseX = cursorX;
    const baseZ = cursorZ;
    const glidePerLoop = (typeof s.camTrack?.glide_per_loop_z === 'number' && Number.isFinite(s.camTrack.glide_per_loop_z))
      ? s.camTrack.glide_per_loop_z
      : (rm?.glidePerLoopZ ? rm.glidePerLoopZ * scale : 0);
    const glideZ = glidePerLoop * loops;

    const delta = resolveBakedRootDeltaXZ(s, nextName);
    const bakedEndX = delta.x;
    const bakedEndZ = delta.z;

    minX = Math.min(minX, baseX, baseX + bakedEndX);
    maxX = Math.max(maxX, baseX, baseX + bakedEndX);
    minZ = Math.min(minZ, baseZ, baseZ + glideZ, baseZ + glideZ + bakedEndZ);
    maxZ = Math.max(maxZ, baseZ, baseZ + glideZ, baseZ + glideZ + bakedEndZ);

    const startFrame = cursorFrame;
    cursorFrame += frameCount;
    cursorX = baseX + bakedEndX;
    cursorZ = baseZ + glideZ + bakedEndZ;

    // Estimate playback duration for Director readout
    const baseStepSec = frameCount / Math.max(1, s.clip.fps || 24);
    const hitstopExtra = (s.clip.hitstopFrame >= 0 && s.clip.hitstopMs > 0)
      ? ((s.clip.hitstopMs / 1000) - 1 / Math.max(1, s.clip.fps || 24)) * loops
      : 0;
    totalSec += baseStepSec + Math.max(0, hitstopExtra);

    return {
      index: idx,
      clipName: s.clipName,
      shortLabel: getClipShortLabel(s.clipName, loops),
      clipMeta: s.clipMeta,
      clip: s.clip,
      camTrack: s.camTrack || null,
      loops,
      cycleLen,
      frameCount,
      startFrame,
      baseX,
      baseZ,
      glideZ,
      bakedEndX,
      bakedEndZ,
    };
  });

  // Center the entire 2D (X, Z) root-motion path cleanly on the 7.2m circular stone arena
  const centerShiftX = Math.max(-2.4, Math.min(2.4, -0.5 * (minX + maxX)));
  const centerShiftZ = Math.max(-2.8, Math.min(2.8, -0.5 * (minZ + maxZ)));
  for (const st of builtSteps) {
    st.baseX += centerShiftX;
    st.baseZ += centerShiftZ;
  }

  return {
    steps: builtSteps,
    totalFrames: cursorFrame,
    totalSec: totalSec + 0.36,
  };
}

// Only use transitions recorded on the horse. Arbitrary custom sequences
// never insert an extra attack or invent a hit to reach a broken pose.
function arenaSteps(requested, clipMap) {
  const bridges = {
    FC: ['ready_close'], FG: ['approach_run_start'], GC: ['approach_stop'],
    CF: ['retreat_backstep'], BC: ['recover_break'],
    GF: ['approach_stop', 'retreat_backstep'], BF: ['recover_break', 'retreat_backstep'],
    CG: ['retreat_backstep', 'approach_run_start'],
    BG: ['recover_break', 'retreat_backstep', 'approach_run_start'],
  };
  const steps = [];
  function append(clipName, loops = 1) {
    const clipMeta = clipMap.get(clipName);
    if (clipMeta) steps.push({clipName, clipMeta, loops, shortLabel: getClipShortLabel(clipName, loops)});
  }
  for (const step of requested) {
    const meta = clipMap.get(step.clipName);
    if (!meta) continue;
    const last = steps.at(-1)?.clipMeta;
    if (last) {
      for (const bridge of bridges[last.end_pose + meta.start_pose] || []) append(bridge);
    }
    append(step.clipName, Math.max(1, step.loops || 1));
  }
  return steps;
}

function vfaSteps(presetOrCustom, clipMap) {
  const activeStyle = getActiveWeaponStyleObj();
  const runStartMeta = activeStyle?.transitions?.approach_run_start || state.classObj?.transitions?.approach_run_start || null;
  const rawSteps = [];
  for (const st of (presetOrCustom.steps || [])) {
    const meta = st.clipMeta || clipMap.get(st.clipName);
    if (meta && meta.vfanim) {
      // Automatically bridge `IDLE_FAR -> approach_run` with the seamless `approach_run_start` acceleration clip when available!
      if (st.clipName === 'approach_run' && runStartMeta?.vfanim && rawSteps.length > 0) {
        const prev = rawSteps[rawSteps.length - 1];
        const prevEndsIdleFar = prev.clipName === 'idle_far'
          || prev.clipName === 'attack_ranged'
          || prev.clipName === 'retreat_backstep'
          || prev.clipMeta?.end_pose === 'IDLE_FAR';
        if (prevEndsIdleFar && prev.clipName !== 'approach_run_start') {
          rawSteps.push({ clipName: 'approach_run_start', loops: 1, clipMeta: runStartMeta });
        }
      }
      rawSteps.push({ clipName: st.clipName, loops: Math.max(1, st.loops || 1), clipMeta: meta });
    }
  }
  return rawSteps;
}

async function loadVfaTimeline(presetOrCustom, rawSteps, token, signal) {
  // Deduplicate unique clips to preload in parallel (zero stutter during scenario playback!)
  const uniqueMetaMap = new Map();
  for (const s of rawSteps) {
    if (!uniqueMetaMap.has(s.clipMeta.vfanim)) {
      uniqueMetaMap.set(s.clipMeta.vfanim, s.clipMeta);
    }
  }
  const uniqueMetas = Array.from(uniqueMetaMap.values());
  let loadedCount = 0;
  setLoading(true, `Preloading ${presetOrCustom.name} (0/${uniqueMetas.length} clips)…`);

  const loadedClips = new Map();
  const loadedCams = new Map();

  // Bounded concurrency (3 workers) so remote networks don't stall under 12 parallel binary streams
  const queue = uniqueMetas.slice();
  const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
    while (queue.length > 0) {
      if (signal.aborted || token !== loadToken) return;
      const meta = queue.shift();
      const [clip, camTrack] = await Promise.all([
        loadVfaAnim(meta.vfanim, signal),
        meta.cam_json ? loadCamTrack(meta.cam_json, signal).catch(() => null) : Promise.resolve(null),
      ]);
      loadedClips.set(meta.vfanim, clip);
      loadedCams.set(meta.vfanim, camTrack);
      loadedCount++;
      if (token === loadToken) {
        setLoading(true, `Preloading ${presetOrCustom.name} (${loadedCount}/${uniqueMetas.length} clips)…`);
      }
    }
  });
  await Promise.all(workers);

  if (token !== loadToken) return;

  const resolvedDefs = rawSteps.map((s) => ({
    clipName: s.clipName,
    loops: s.loops,
    clipMeta: s.clipMeta,
    clip: loadedClips.get(s.clipMeta.vfanim),
    camTrack: loadedCams.get(s.clipMeta.vfanim) || null,
  }));

  return computeScenarioTimeline(resolvedDefs);
}

async function startScenario(presetOrCustom, resetCam = false) {
  const clipMap = getStyle3dClipMap();
  const isArena = Boolean(state.classObj?.arena_rig);
  const rawSteps = isArena ? arenaSteps(presetOrCustom.steps, clipMap) : vfaSteps(presetOrCustom, clipMap);
  if (rawSteps.length === 0) return;

  const { token, signal } = beginAsyncLoad();
  if (state.mediaTab !== '3d') {
    state.mediaTab = '3d';
    updateMediaViews();
  }

  try {
    let arena = null, timeline;
    if (isArena) {
      setLoading(true, 'Loading arena sequence…');
      arena = await loadArenaRig(token, signal);
      if (!arena || token !== loadToken) return;
      timeline = arena.timeline(rawSteps);
      for (const step of timeline.steps) step.clip = {...step.clip, arena};
    } else {
      timeline = await loadVfaTimeline(presetOrCustom, rawSteps, token, signal);
      if (!timeline || token !== loadToken) return;
    }
    const hasAnyCamTrack = timeline.steps.some((s) => Boolean(s.camTrack));

    clearStage();
    stageRoot.rotation.y = 0;

    state.scenario = {
      arena,
      id: presetOrCustom.id || 'custom',
      name: presetOrCustom.name || '🎬 Combat Scenario',
      desc: presetOrCustom.desc || 'Multi-clip combat sequence.',
      steps: timeline.steps,
      totalFrames: timeline.totalFrames,
      totalSec: timeline.totalSec,
      hasAnyCamTrack,
      stepIdx: -1,
      globalFrame: 0,
      localFrame: 0,
      lastCharWorldX: null,
      lastCharWorldZ: null,
      stepEls: [],
    };
    state.vfaClip = timeline.steps[0].clip;
    state.camTrack = timeline.steps[0].camTrack;
    state.selectedClip = timeline.steps[0].clipMeta;
    state.cineCam = Boolean(hasAnyCamTrack && state.cineCamPref);
    if (state.cineCam && state.autoSpin) {
      state.autoSpin = false;
      document.getElementById('btn-spin')?.classList.remove('active');
    }
    state.frameIdx = 0;
    state.frameAccum = 0;
    state.playing = true;

    if (arena) {
      stageRoot.add(arena.root);
      floorGroup.scale.setScalar(timeline.floorScale);
    } else {
      createVfaStageMeshes();
      await syncVfaLiveEquipmentMeshes(token);
      if (token !== loadToken) return;
    }

    const scrubber = document.getElementById('frame-scrubber');
    scrubber.min = '0';
    scrubber.max = String(Math.max(0, timeline.totalFrames - 1));
    scrubber.value = '0';
    document.getElementById('anim-transport').style.display = 'flex';
    document.getElementById('media-3d').classList.remove('no-transport');
    document.getElementById('btn-play').textContent = '⏸';

    syncRouteHash();
    setAnimModeTab('scenarios');
    renderScenarioBar();
    renderAnimationList();
    renderScenariosPanel();

    showScenarioGlobalFrame(0, { fromUser: false, blendCam: false, trackManualOrbit: false });
    const b0 = arena
      ? {...timeline.bounds, radius: timeline.bounds.radius * Math.max(1, 1.08 / camera.aspect)}
      : timeline.steps[0].clip.frames[0]?.bounds;
    if (b0) {
      currentBounds = b0;
      updateStudioRigForBounds();
    }
    applySilhouetteAndToggles();
    if (isCineCamActive()) {
      applyCineCamFrame(0, 0);
    } else if (resetCam || arena) {
      setCameraPreset('threequarter');
    }
    updateCineCamUI();
  } catch (err) {
    if (token !== loadToken || err?.name === 'AbortError') return;
    document.getElementById('hud-mode-label').textContent = `Scenario error: ${err.message}`;
  } finally {
    if (token === loadToken) setLoading(false);
  }
}

async function exitScenarioMode() {
  if (!state.scenario) return;
  const activeStepMeta = state.scenario.steps?.[state.scenario.stepIdx]?.clipMeta || null;
  state.scenario = null;
  setAnimModeTab('clips');
  renderScenarioBar();
  renderScenariosPanel();
  await selectCharacterClip(activeStepMeta || null, false);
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
    transitions: cl.transitions || {},
    progress: cl.progress || { approved_clips: 0, total_clips: 22 },
  };
}

function verdictBadgeHtml(crit) {
  if (!crit) return `<span class="badge badge-neutral">Pending</span>`;
  if (crit.approved) return `<span class="badge badge-green">✓ ${Number(crit.average_score || 0).toFixed(1)}</span>`;
  return `<span class="badge badge-amber">WIP ${Number(crit.average_score || 0).toFixed(1)}</span>`;
}

function renderCharactersGrid() {
  state.charsRendered = true;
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
        ${ch.thumbnail ? `<img src="${escAttr(ch.thumbnail)}" loading="lazy" decoding="async" class="${isPixel ? 'pixel-art' : ''}" alt="${escAttr(ch.name)}" />` : '<span class="muted">No preview</span>'}
        <div class="card-badges">
          ${prog.model_approved ? `<span class="badge badge-green">${cl?.model_critique?.user_approved ? '✓ Модель принята' : 'Model ✓'}</span>` : '<span class="badge badge-amber">Model WIP</span>'}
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
  state.weaponsRendered = true;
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
        ${w.turnaround ? `<img src="${escAttr(w.turnaround)}" loading="lazy" decoding="async" alt="${escAttr(w.name)}" />` : '<span class="muted">3D Weapon</span>'}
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
  state.feedRendered = true;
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

  if (crit.user_approved) {
    badge.className = 'verdict-pill badge-green';
    badge.textContent = '✓ ПРИНЯТО';
    hero.innerHTML = `<span class="user-approved-hero">✓ Принято пользователем</span>`;
    meta.innerHTML = '';
    bars.innerHTML = '';
  } else {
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
  const titleEl = document.querySelector('.critic-card .panel-title');
  if (state.mode === 'weapon' && state.weaponObj) {
    if (titleEl) titleEl.textContent = 'Blind Critic Verdict';
    renderCriticDrawer(`Weapon: ${state.weaponObj.name}`, state.weaponObj.critique);
    return;
  }
  const cl = state.classObj;
  const ch = state.charObj;
  if (!cl || !ch) return;

  if (state.mediaTab === 'portraits') {
    if (titleEl) titleEl.textContent = 'Blind Critic Verdict';
    const nEmo = ch.portraits?.emotions?.length || 12;
    renderCriticDrawer(`2D Pixel Portraits (${nEmo} Emotions)`, ch.portraits?.critique || null);
    return;
  }

  if (state.scenario) {
    renderScenarioDirectorDrawer();
    return;
  }

  if (titleEl) titleEl.textContent = 'Blind Critic Verdict';
  if (state.selectedClip === null) {
    renderCriticDrawer(`Battle 3D Model (${cl.class_id})`, cl.model_critique);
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

  const films = document.getElementById('arena-films');
  for (const link of films.querySelectorAll('[data-film]')) {
    const path = cl.films?.[link.dataset.film];
    link.hidden = !path;
    if (path) link.href = path + '?v=' + encodeURIComponent(cl.sha256);
    else link.removeAttribute('href');
  }
  const hasFilms = Boolean(films.querySelector('a[href]'));
  films.style.display = hasFilms ? 'flex' : 'none';
  card.style.display = (hasMultiClass || hasMultiStyle || hasFilms) ? 'block' : 'none';
  clGroup.style.display = hasMultiClass ? 'block' : 'none';
  wsGroup.style.display = hasMultiStyle ? 'block' : 'none';

  if (hasMultiClass) {
    selCl.innerHTML = '';
    for (const c of ch.classes) {
      const o = document.createElement('option');
      o.value = c.class_id;
      o.textContent = c.display_name || c.class_id;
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
  const rigApproved = Boolean(cl.model_critique?.approved);
  rigBtn.className = `anim-item ${rigApproved ? 'approved' : ''} ${state.selectedClip === null ? 'active' : ''}`;
  const rigRight = cl.model_critique?.user_approved
    ? '<span class="approved-pill">✓ Принято</span>'
    : `<span class="anim-score">${cl.model_critique ? Number(cl.model_critique.average_score || 0).toFixed(1) : '3D'}</span>`;
  rigBtn.innerHTML = `
    <span class="anim-name"><span class="dot ${rigApproved ? 'dot-green' : 'dot-amber'}"></span>${cl.arena_rig ? 'Arena · 3D model' : 'Static 3D Rig (Weapon Swap)'}</span>
    ${rigRight}
  `;
  rigBtn.onclick = () => selectCharacterClip(null);
  list.appendChild(rigBtn);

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
      const cr = clip.critique;
      const isApp = Boolean(cr?.approved);
      btn.className = `anim-item ${isApp ? 'approved' : ''} ${isAct ? 'active' : ''}`;
      const dotCls = isApp ? 'dot-green' : (cr ? 'dot-amber' : 'dot-gray');
      const tag3d = cl.arena_rig || clip.vfanim ? '' : ' (GIF)';
      const camIcon = clip.cam_json ? ' 🎬' : '';
      const scoreHtml = cr?.user_approved
        ? '<span class="approved-pill">✓ Принято</span>'
        : `<span class="anim-score">${cr ? Number(cr.average_score || 0).toFixed(1) : '—'}</span>`;
      btn.innerHTML = `
        <span class="anim-name"><span class="dot ${dotCls}"></span>${escHtml(clip.name)}${escHtml(tag3d)}${camIcon}</span>
        ${scoreHtml}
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

  const arena = state.mode === 'character' && cl?.arena_rig;
  if (arena && !['3d', 'portraits'].includes(state.mediaTab)) state.mediaTab = '3d';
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
      btn.style.display = arena && !['3d', 'portraits'].includes(m) ? 'none' : '';
    }
  });

  if (state.mediaTab === '3d') {
    resizeViewport();
    updateVfxToggleVisibility();
    // Do NOT eagerly fetch hidden GIF (3+ MB), Contact Sheet (1.5 MB), Turnaround (1+ MB), or 12 Portraits while in 3D mode!
    return;
  }
  updateVfxToggleVisibility();

  if (state.mode === 'weapon' && w) {
    if (state.mediaTab === 'turnaround') {
      document.getElementById('img-turnaround').src = w.turnaround || '';
    }
    return;
  }

  if (!cl || !ch) return;

  if (state.mediaTab === 'turnaround') {
    document.getElementById('img-turnaround').src = cl.turnaround || '';
    return;
  }

  const clipObj = (state.selectedClip && typeof state.selectedClip === 'object') ? state.selectedClip : null;
  if (state.mediaTab === 'gif') {
    if (clipObj) {
      document.getElementById('img-gif').src = clipObj.gif || '';
      document.getElementById('cap-gif').textContent = clipObj.gif
        ? `${ch.name} — ${clipObj.name} (${clipObj.start_pose} → ${clipObj.end_pose})`
        : 'No Blender GIF rendered for this clip yet.';
    } else {
      document.getElementById('img-gif').src = cl.turnaround || '';
      document.getElementById('cap-gif').textContent = 'Select an animation clip on the left to view its Blender HD GIF.';
    }
    return;
  }

  if (state.mediaTab === 'sheet') {
    document.getElementById('img-sheet').src = (clipObj ? clipObj.sheet : cl.turnaround) || '';
    return;
  }

  if (state.mediaTab === 'portraits') {
    if (state.portraitsRenderedCharId !== ch.id) {
      state.portraitsRenderedCharId = ch.id;
      const pGrid = document.getElementById('portraits-grid');
      pGrid.innerHTML = '';
      for (const emo of (ch.portraits?.emotions || [])) {
        const tile = document.createElement('div');
        tile.className = 'portrait-tile';
        tile.innerHTML = `<img src="${escAttr(emo.path)}" loading="lazy" decoding="async" alt="${escAttr(emo.name)}" /><span>${escHtml(emo.name)}</span>`;
        pGrid.appendChild(tile);
      }
      const dlg = document.getElementById('img-dialogue-preview');
      if (ch.portraits?.dialogue) {
        dlg.src = ch.portraits.dialogue;
        dlg.style.display = 'block';
      } else {
        dlg.removeAttribute('src');
        dlg.style.display = 'none';
      }
    }
  }
}

// Use native media controls for seeking, audio and fullscreen. The links
// still open the original MP4 on a modified click or without dialog support.
const filmDialog = document.getElementById('arena-cinema');
const filmPlayer = filmDialog.querySelector('video');
let resumeStudio = false;
function openArenaFilm(link) {
  resumeStudio = state.playing;
  state.playing = false;
  filmDialog.dataset.film = link.dataset.film;
  filmDialog.querySelector('h2').textContent = link.title;
  filmPlayer.src = link.href;
  filmDialog.showModal();
  filmPlayer.play().catch(() => {}); // Deep links may need a user gesture.
  syncRouteHash();
}
document.querySelectorAll('#arena-films a').forEach(link => link.addEventListener('click', event => {
  if (!filmDialog.showModal || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  openArenaFilm(link);
}));
filmDialog.addEventListener('close', () => {
  filmPlayer.pause();
  filmPlayer.removeAttribute('src');
  filmPlayer.load();
  state.playing = resumeStudio;
  syncRouteHash();
});

function parseRouteHash() {
  const raw = (window.location.hash || '').replace(/^#/, '');
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const charId = params.get('char');
  const weaponId = params.get('weapon');
  if (!charId && !weaponId) return null;
  return {
    char: charId || null,
    clip: params.get('clip') || null,
    scenario: params.get('scenario') || null,
    film: params.get('film') || null,
    cls: params.get('class') || null,
    style: params.get('style') || null,
    media: params.get('media') || null,
    weapon: weaponId || null,
  };
}

function syncRouteHash() {
  try {
    let nextHash = '';
    if (state.mode === 'character' && state.charObj) {
      const p = new URLSearchParams();
      p.set('char', state.charObj.id);
      if (filmDialog.open) p.set('film', filmDialog.dataset.film);
      if (state.charObj.classes.length > 1 && state.classObj !== state.charObj.classes[0])
        p.set('class', state.classObj.class_id);
      if (state.scenario && state.scenario.id !== 'custom') {
        p.set('scenario', state.scenario.id);
      } else if (!state.scenario && state.selectedClip?.name) {
        p.set('clip', state.selectedClip.name);
      }
      if (state.mediaTab && state.mediaTab !== '3d') {
        p.set('media', state.mediaTab);
      }
      nextHash = '#' + p.toString();
    } else if (state.mode === 'weapon' && state.weaponObj) {
      nextHash = '#weapon=' + encodeURIComponent(state.weaponObj.id);
    }
    if (window.location.hash !== nextHash) {
      history.replaceState(null, '', nextHash || (window.location.pathname + window.location.search));
    }
  } catch (_) { /* ignore history API restrictions */ }
}

async function selectCharacterClip(clipChoice, resetCam = false) {
  const loadCtx = beginAsyncLoad();
  state.scenario = null;
  renderScenarioBar();
  state.selectedClip = clipChoice;
  syncRouteHash();
  renderAnimationList();
  renderScenariosPanel();
  updateMediaViews();
  renderActiveCriticDrawer();

  if (state.classObj.arena_rig) {
    await openArenaClip(clipChoice, resetCam, loadCtx);
  } else if (clipChoice === null) {
    await loadCharacterStaticRig(resetCam, loadCtx);
  } else {
    if (clipChoice.vfanim) {
      await loadCharacterVfaClip(clipChoice.vfanim, clipChoice.name, false, resetCam, loadCtx, clipChoice.cam_json || null);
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
  state.scenario = null;
  state.customSeq = [];
  state.mediaTab = '3d';
  state.loadout = { ...(cl.default_loadout || { weapon_r: null, shield_l: null }) };

  showSection('studio');
  document.getElementById('studio-title').textContent = ch.name;
  document.getElementById('studio-subtitle').textContent = `${ch.archetype || ''} · ${cl.rig_summary?.total_voxels ? cl.rig_summary.total_voxels.toLocaleString() + ' voxels' : 'HD Voxel 3D'}`;
  document.getElementById('equipment-card').style.display = cl.arena_rig ? 'none' : 'block';
  if (cl.arena_rig) document.getElementById('studio-subtitle').textContent = `Arena · ${cl.clips.length} clips`;
  document.getElementById('animations-card').style.display = 'block';
  document.getElementById('weapon-meta-card').style.display = 'none';

  setAnimModeTab('clips');
  renderScenarioBar();
  populateVariantSelects();
  populateEquipmentSelects();
  renderScenariosPanel();
  renderCustomBuilder();

  let startChoice = null;
  if (initialClipName && initialClipName !== '_poses') {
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
  state.scenario = null;
  state.mediaTab = '3d';
  syncRouteHash();
  renderScenarioBar();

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
    state.mode = null;
    syncRouteHash();
    document.getElementById(`view-${which}`).classList.add('active');
    document.querySelectorAll('.nav-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === which));
    if (state.manifest) {
      if (which === 'characters' && !state.charsRendered) renderCharactersGrid();
      else if (which === 'weapons' && !state.weaponsRendered) renderWeaponsGrid();
      else if (which === 'feed' && !state.feedRendered) renderIterationsFeed();
    }
  }
}

// ============================================================================
// BOOTSTRAP & LIVE MANIFEST POLLING
// ============================================================================
function resolveRemoteAssetMirrors(deployMeta) {
  const out = [];
  const pushNorm = (u) => {
    if (typeof u !== 'string' || !u) return;
    const norm = u.endsWith('/') ? u : u + '/';
    if (!out.includes(norm)) out.push(norm);
  };
  if (deployMeta && Array.isArray(deployMeta.asset_mirrors)) {
    for (const m of deployMeta.asset_mirrors) pushNorm(m);
  }
  if (deployMeta && typeof deployMeta.asset_base === 'string' && deployMeta.asset_base) {
    pushNorm(deployMeta.asset_base);
    // Synthesize jsDelivr CDN mirror alongside raw.githubusercontent.com
    const rawMatch = deployMeta.asset_base.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/?$/);
    if (rawMatch) {
      pushNorm(`https://cdn.jsdelivr.net/gh/${rawMatch[1]}/${rawMatch[2]}@${rawMatch[3]}/`);
    }
  }
  if (out.length === 0) {
    const host = window.location.hostname || '';
    if (host.endsWith('.github.io')) {
      const owner = host.slice(0, -'.github.io'.length);
      const repo = (window.location.pathname || '').split('/').filter(Boolean)[0];
      if (owner && repo) {
        const ref = (deployMeta && typeof deployMeta.ref === 'string' && deployMeta.ref) ? deployMeta.ref : 'main';
        pushNorm(`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/`);
        pushNorm(`https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}/`);
      }
    }
  }
  const qCdn = new URLSearchParams(window.location.search || '').get('cdn');
  if (qCdn === 'jsdelivr') {
    out.sort((a, b) => (b.includes('cdn.jsdelivr.net') ? 1 : 0) - (a.includes('cdn.jsdelivr.net') ? 1 : 0));
  }
  return out;
}

function rewriteAssetUrlsInPlace(node, assetBase) {
  if (!assetBase || !node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const v = node[i];
      if (typeof v === 'string' && v.startsWith('assets/')) {
        node[i] = assetBase + v;
      } else if (v && typeof v === 'object') {
        rewriteAssetUrlsInPlace(v, assetBase);
      }
    }
  } else {
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (typeof v === 'string' && v.startsWith('assets/')) {
        node[k] = assetBase + v;
      } else if (v && typeof v === 'object') {
        rewriteAssetUrlsInPlace(v, assetBase);
      }
    }
  }
  return node;
}

async function fetchPipelineData(silent = false, forceReloadScene = false) {
  const bust = '?t=' + Date.now();
  const [mResp, iResp, dResp] = await Promise.all([
    fetch('manifest.json' + bust),
    fetch('iterations.json' + bust).catch(() => null),
    fetch('deploy_meta.json' + bust).catch(() => null),
  ]);
  if (!mResp.ok) throw new Error('Failed to load manifest.json');
  const nextManifest = await mResp.json();
  const nextIters = iResp && iResp.ok ? await iResp.json() : [];
  const deployMeta = dResp && dResp.ok ? await dResp.json().catch(() => null) : null;
  state.assetMirrors = resolveRemoteAssetMirrors(deployMeta);
  const assetBase = state.assetMirrors[state.preferredMirrorIdx] || state.assetMirrors[0] || '';
  if (assetBase) {
    rewriteAssetUrlsInPlace(nextManifest, assetBase);
    rewriteAssetUrlsInPlace(nextIters, assetBase);
  }

  const prevUpdated = state.manifest?.updated_at;
  state.manifest = nextManifest;
  state.iterations = Array.isArray(nextIters) ? nextIters : [];

  document.getElementById('count-chars').textContent = String(state.manifest.characters.length);
  document.getElementById('count-weapons').textContent = String(state.manifest.weapons.length);
  document.getElementById('count-iters').textContent = String(state.iterations.length);

  const dt = new Date(state.manifest.updated_at).toLocaleTimeString();
  document.getElementById('sync-status').textContent = `Updated ${dt} · ${state.manifest.latest_note || 'Live'}`;

  // Lazy-render ONLY the currently visible tab (eliminates 16+ MB hidden weapon turnaround flood on boot!)
  state.charsRendered = false;
  state.weaponsRendered = false;
  state.feedRendered = false;
  state.portraitsRenderedCharId = null;

  const initialRoute = (!state.routeBootApplied && !silent) ? parseRouteHash() : null;
  if (!state.routeBootApplied) state.routeBootApplied = true;

  if (initialRoute?.char) {
    await openCharacterStudio(initialRoute.char, initialRoute.clip, initialRoute.cls, initialRoute.style);
    if (initialRoute.scenario && state.charObj?.id === initialRoute.char) {
      const preset = getAvailableScenariosForStyle().find(p => p.id === initialRoute.scenario);
      if (preset) await startScenario(preset, true);
    }
    if (initialRoute.film && filmDialog.showModal) {
      const link = [...document.querySelectorAll('#arena-films a[href]')]
        .find(a => a.dataset.film === initialRoute.film);
      if (link) openArenaFilm(link);
    }
    if (initialRoute.media && ['3d', 'gif', 'sheet', 'turnaround', 'portraits'].includes(initialRoute.media)) {
      state.mediaTab = initialRoute.media;
      updateMediaViews();
      renderActiveCriticDrawer();
    }
    return;
  }
  if (initialRoute?.weapon) {
    await openWeaponStudio(initialRoute.weapon);
    return;
  }

  if (!state.mode) {
    if (state.activeTab === 'characters') renderCharactersGrid();
    else if (state.activeTab === 'weapons') renderWeaponsGrid();
    else if (state.activeTab === 'feed') renderIterationsFeed();
  }

  const shouldReload = forceReloadScene || (silent && prevUpdated && prevUpdated !== nextManifest.updated_at);
  if (shouldReload && state.mode === 'character' && state.charObj) {
    const activeClipChoice = state.selectedClip;
    const prevScenarioId = state.scenario?.id || null;
    const prevCustomSeq = state.customSeq.map((s) => ({ ...s }));
    const prevClassId = state.classObj?.class_id;
    state.scenario = null;
    clearStage();
    clearAssetCaches();
    const updatedCh = state.manifest.characters.find((c) => c.id === state.charObj.id);
    if (updatedCh && updatedCh.classes.length) {
      state.charObj = updatedCh;
      state.classObj = updatedCh.classes.find((c) => c.class_id === prevClassId) || updatedCh.classes[0];
      state.customSeq = prevCustomSeq;
      populateVariantSelects();
      renderAnimationList();
      renderScenariosPanel();
      renderCustomBuilder();
      if (prevScenarioId) {
        if (prevScenarioId === 'custom' && state.customSeq.length > 0) {
          await startScenario({
            id: 'custom',
            name: '🛠️ Custom Sequence',
            desc: 'User-authored custom combat sequence.',
            steps: state.customSeq,
          }, false);
        } else {
          const matched = getAvailableScenariosForStyle().find((p) => p.id === prevScenarioId);
          if (matched) {
            await startScenario(matched, false);
          } else {
            await selectCharacterClip(null, false);
          }
        }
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
      syncRouteHash();
      updateMediaViews();
      // Always sync Critic Drawer: shows Portraits critique on Portraits tab, restores active clip/model critique on leaving!
      renderActiveCriticDrawer();
    };
  });

  // Automatic <img> mirror failover (raw.githubusercontent.com <-> cdn.jsdelivr.net)
  document.addEventListener('error', (ev) => {
    const img = ev.target;
    if (!img || img.tagName !== 'IMG' || !img.src) return;
    const mirrors = Array.isArray(state.assetMirrors) ? state.assetMirrors : [];
    if (mirrors.length < 2) return;
    const tried = parseInt(img.dataset.mirrorTry || '0', 10);
    if (tried >= mirrors.length - 1) return;
    const sub = extractAssetsSubpath(img.src);
    if (!sub) return;
    const curIdx = mirrors.findIndex((m) => img.src.startsWith(m));
    const nextIdx = (curIdx >= 0 ? curIdx + 1 : 1) % mirrors.length;
    img.dataset.mirrorTry = String(tried + 1);
    img.src = mirrors[nextIdx] + sub;
  }, true);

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
      renderScenariosPanel();
      renderCustomBuilder();
      await selectCharacterClip(null, false);
    };
  }

  // Animations vs Combat Scenarios sub-tabs + Custom Sequence Builder + Viewport Timeline Bar
  document.getElementById('tab-anim-clips')?.addEventListener('click', () => setAnimModeTab('clips'));
  document.getElementById('tab-anim-scenarios')?.addEventListener('click', () => {
    setAnimModeTab('scenarios');
    renderScenariosPanel();
    renderCustomBuilder();
  });

  document.getElementById('btn-builder-add')?.addEventListener('click', () => {
    const sel = document.getElementById('sel-builder-clip');
    const clipName = sel?.value;
    if (!clipName) return;
    state.customSeq.push({ clipName, loops: clipName === 'approach_run' ? 2 : 1 });
    renderCustomBuilder();
  });
  document.getElementById('btn-builder-clear')?.addEventListener('click', () => {
    state.customSeq = [];
    renderCustomBuilder();
  });
  document.getElementById('btn-builder-play')?.addEventListener('click', () => {
    if (state.customSeq.length === 0) return;
    startScenario({
      id: 'custom',
      name: '🛠️ Custom Sequence',
      desc: 'User-authored custom combat sequence.',
      steps: state.customSeq.map((s) => ({ clipName: s.clipName, loops: s.loops })),
    }, true);
  });

  document.getElementById('btn-scen-loop')?.addEventListener('click', (e) => {
    state.scenarioLoop = !state.scenarioLoop;
    e.currentTarget.classList.toggle('active', state.scenarioLoop);
    if (state.scenario) renderScenarioDirectorDrawer();
  });
  document.getElementById('btn-scen-exit')?.addEventListener('click', () => {
    exitScenarioMode();
  });

  document.getElementById('sel-weapon-r').onchange = async (e) => {
    state.loadout.weapon_r = e.target.value || null;
    state.mediaTab = '3d';
    if (state.vfaClip && canLiveSwapInCurrentVfa('weapon_r')) {
      await syncVfaLiveEquipmentMeshes();
      const hint = document.getElementById('equip-hint');
      if (hint) hint.textContent = 'Live 3D weapon swap active directly inside playing VFA2 animation!';
      return;
    }
    await selectCharacterClip(null, false);
  };
  document.getElementById('sel-shield-l').onchange = async (e) => {
    state.loadout.shield_l = e.target.value || null;
    state.mediaTab = '3d';
    if (state.vfaClip && canLiveSwapInCurrentVfa('shield_l')) {
      await syncVfaLiveEquipmentMeshes();
      const hint = document.getElementById('equip-hint');
      if (hint) hint.textContent = 'Live 3D offhand swap active directly inside playing VFA2 animation!';
      return;
    }
    await selectCharacterClip(null, false);
  };

  document.querySelectorAll('.cam-btn[data-cam]').forEach((btn) => {
    btn.onclick = () => setCameraPreset(btn.dataset.cam);
  });

  document.getElementById('btn-cinecam').onclick = () => {
    if (!hasCineCamTrack() || !state.vfaClip) return;
    if (state.cineCam) {
      disengageCineCam(true);
    } else {
      snapshotCameraForBlend(0.22);
      state.cineCam = true;
      state.cineCamPref = true;
      if (state.autoSpin) {
        state.autoSpin = false;
        document.getElementById('btn-spin')?.classList.remove('active');
      }
      stageRoot.rotation.y = 0;
      applyCineCamFrame(state.frameIdx, 0);
      updateCineCamUI();
    }
    if (state.scenario) renderScenarioDirectorDrawer();
  };

  document.getElementById('btn-spin').onclick = (e) => {
    state.autoSpin = !state.autoSpin;
    if (state.autoSpin && isCineCamActive()) {
      disengageCineCam(false);
    }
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

  function togglePlayback() {
    if (state.scenario && !state.playing && state.scenario.globalFrame >= state.scenario.totalFrames - 1) {
      showScenarioGlobalFrame(0, { fromUser: true, blendCam: false });
    }
    state.playing = !state.playing;
    state.frameAccum = 0;
    document.getElementById('btn-play').textContent = state.playing ? '⏸' : '▶';
    if (state.scenario) updateScenarioDirectorLiveBadge();
  }

  document.getElementById('btn-play').onclick = togglePlayback;
  document.getElementById('frame-scrubber').oninput = (e) => {
    state.playing = false;
    state.frameAccum = 0;
    document.getElementById('btn-play').textContent = '▶';
    const val = parseInt(e.target.value, 10) || 0;
    if (state.scenario) {
      updateScenarioDirectorLiveBadge();
      showScenarioGlobalFrame(val, { fromUser: true, blendCam: false });
    } else {
      showVfaFrame(val);
    }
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
      togglePlayback();
    } else if (e.code === 'ArrowRight' && state.vfaClip) {
      e.preventDefault();
      state.playing = false;
      state.frameAccum = 0;
      document.getElementById('btn-play').textContent = '▶';
      if (state.scenario) {
        updateScenarioDirectorLiveBadge();
        showScenarioGlobalFrame(state.scenario.globalFrame + 1, { fromUser: true, blendCam: false });
      } else {
        showVfaFrame(state.frameIdx + 1);
      }
    } else if (e.code === 'ArrowLeft' && state.vfaClip) {
      e.preventDefault();
      state.playing = false;
      state.frameAccum = 0;
      document.getElementById('btn-play').textContent = '▶';
      if (state.scenario) {
        updateScenarioDirectorLiveBadge();
        showScenarioGlobalFrame(state.scenario.globalFrame - 1, { fromUser: true, blendCam: false });
      } else {
        showVfaFrame(state.frameIdx - 1);
      }
    } else if (e.key === 'c' || e.key === 'C') {
      document.getElementById('btn-cinecam')?.click();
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

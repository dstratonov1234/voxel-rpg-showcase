// Arena preview. The game chooses outcomes at runtime. Here the selected
// animation supplies a representative outcome, anchored at its VAR2 markers.
import * as T from 'three';

const up = new T.Vector3(0, 1, 0);
const zero = new T.Vector3();
const smooth = x => T.MathUtils.smoothstep(x, 0, 1);
const copper = [1, .19, .009], ice = [.015, .57, 1], ivory = [1, .86, .58];
const gold = [1,.49,.028], ember = [1,.068,.005], steel = [.46,.86,1];
const earth = [.53, .36, .19], air = [.58, .8, 1];
const GLOW = 0, FLASH = 1, RING = 2, CLOUD = 3, SPARK = 4, STROKE = 5, THREAD = 6;

// A single dynamic batch. Billboard offsets are in view space, so orbiting
// the paused scene doesn't turn the arcs or particles edge-on.
const vertexShader = `
  attribute vec4 stamp;
  attribute vec4 ink;
  attribute vec4 shift;
  varying vec4 vStamp;
  varying vec4 vInk;
  void main() {
    vec4 center = modelViewMatrix * vec4(position, 1.);
    if (stamp.z > 4.5) {
      vec2 axis = (modelViewMatrix * vec4(shift.xyz,0.)).xy;
      center.xy += vec2(-axis.y,axis.x) * (shift.w * inversesqrt(max(dot(axis,axis),1e-8)));
    } else {
      float direction = (modelViewMatrix * vec4(shift.z, 0., shift.w, 0.)).x;
      center.xy += vec2(direction < 0. ? -shift.x : shift.x, shift.y);
    }
    gl_Position = projectionMatrix * center;
    vStamp = stamp;
    vInk = ink;
  }
`;

// Linear HDR colors and premultiplied alpha, matching ArenaInk in Unity.
const fragmentShader = `
  varying vec4 vStamp;
  varying vec4 vInk;
  float grain(vec2 p) {
    vec3 h = fract(p.xyx * vec3(.117, .119, .103));
    h += dot(h, h.yzx + 33.33);
    return fract((h.x + h.y) * h.z);
  }
  float noise2D(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f*f*(3.-2.*f);
    return mix(mix(grain(i), grain(i + vec2(1., 0.)), f.x),
               mix(grain(i + vec2(0., 1.)), grain(i + 1.), f.x), f.y);
  }
  void main() {
    vec2 p = vStamp.xy;
    float kind = vStamp.z, t = vStamp.w, a;
    vec3 tint = vInk.rgb;
    float r2 = dot(p,p);
    if (kind < .5) {
      a = exp2(-7.7*r2) * max(0., 1.-r2);
      tint *= 1.35;
    } else if (kind < 1.5) {
      float theta = atan(p.y, p.x) - .21;
      float rays = .52*pow(abs(cos(3.*theta)),28.) + .39*pow(abs(cos(5.*theta+.07)),39.);
      float d = length(p) / (.082 + rays);
      a = 1. - smoothstep(.43, 1., d);
      tint = mix(vec3(4.8,3.9,3.), tint, min(1., d));
    } else if (kind < 2.5) {
      float theta = atan(p.x, p.y) - t;
      float f = sin(7.*theta) + cos(11.*theta);
      float r = length(p), d = abs(r - .83 + .014*f);
      float arc = 1. - smoothstep(0., .056, d);
      a = (arc*smoothstep(-1.2,.63,f) + .3*exp2(-13.*d)) * (1.-smoothstep(.92,1.,r));
      tint *= 1. + 2.8*arc;
    } else if (kind < 3.5) {
      vec2 q = p * vec2(3.6,1.7) - vec2(1.8,1.)*t;
      float n = .6*noise2D(q) + .28*noise2D(2.6*q) + .12*noise2D(6.8*q);
      float f = .58 - .86*r2 + (n - .49)*1.35 - .24*t;
      float edge = 1. - smoothstep(.015,.16,abs(f));
      tint *= .54 + .27*p.y + .46*n + .31*edge;
      a = smoothstep(-.28,.26,f) * (1.-smoothstep(.64,1.,r2));
    } else if (kind < 4.5) {
      float d = abs(p.y) + abs(p.x-.23)*(p.x > .23 ? 1.3 : .82);
      tint = mix(tint,vec3(2.2,1.8,1.3),1.-smoothstep(.04,.67,d));
      a = 1.-smoothstep(.42,1.,d);
    } else if (kind < 5.5) {
      // World-space shards with a sharp core, asymmetric taper and soft edge.
      float u = p.x, width = max(.001,min(u*1.55,(1.-u)*2.82));
      float v = abs(p.y)/width;
      a = (1.-smoothstep(.48,1.,v))*smoothstep(0.,.065,width);
      tint = mix(tint*1.35,vec3(3.65,3.15,2.45),.87*(1.-smoothstep(.03,.42,v)));
    } else {
      float n = noise2D(vec2(15.*p.x - 8.*t, 4.*p.y + 2.*t));
      float d = abs(p.y - .12*sin(21.*p.x + 4.*t));
      float thread = 1.-smoothstep(.012,.07,abs(p.y + .33 - .22*n));
      float core = 1.-smoothstep(.015,.19,d);
      float glow = exp2(-6.*d*d) * (.3 + .6*n);
      tint = mix(tint*1.7,vec3(3.9,3.15,2.1),max(core,thread));
      a = (1.-smoothstep(.62,1.,abs(p.y))) * min(1.,glow+core+thread*.66);
    }
    gl_FragColor = vec4(tint, clamp(a * vInk.a, 0., 1.));
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    gl_FragColor.rgb *= gl_FragColor.a;
  }
`;

function buildBatch() {
  const capacity = 256;
  const geometry = new T.BufferGeometry();
  function attribute(name, size) {
    const attr = new T.BufferAttribute(new Float32Array(capacity*4*size), size);
    geometry.setAttribute(name, attr.setUsage(T.DynamicDrawUsage));
    return attr;
  }
  const position = attribute('position', 3), stamp = attribute('stamp', 4);
  const ink = attribute('ink', 4), shift = attribute('shift', 4);
  const indices = [];
  for (let i=0; i<capacity*4; i+=4) indices.push(i,i+1,i+2,i+2,i+1,i+3);
  geometry.setIndex(indices);
  geometry.setDrawRange(0, 0);
  const material = new T.ShaderMaterial({
    vertexShader, fragmentShader, transparent:true, premultipliedAlpha:true,
    side:T.DoubleSide, depthWrite:false, forceSinglePass:true
  });
  const mesh = new T.Mesh(geometry, material);
  mesh.name = 'Arena effects';
  mesh.frustumCulled = false;
  mesh.renderOrder = 12;
  mesh.userData.isVfx = true;
  let count = 0, dx = 0, dz = 0;
  function orient(heading) {
    dx = Math.sin(heading);
    dz = Math.cos(heading);
  }

  function mark(p, type, color, alpha, t, w, h, angle=0, x=0, y=0) {
    if (alpha < .008 || count >= capacity*4) return;
    const c = Math.cos(angle), s = Math.sin(angle);
    for (let i=0; i<4; i++) {
      const u = (i&1)*2-1, v = (i&2)-1;
      position.setXYZ(count,p.x,p.y,p.z);
      shift.setXYZW(count,x+c*w*u-s*h*v,y+s*w*u+c*h*v,dx,dz);
      stamp.setXYZW(count,u,v,type,t);
      ink.setXYZW(count,...color,alpha);
      count++;
    }
  }

  function stroke(a, b, width, color, alpha) {
    if (alpha < .008 || count >= capacity*4) return;
    for (const p of [a,b]) {
      for (const side of [-1,1]) {
        position.setXYZ(count,p.x,p.y,p.z);
        shift.setXYZW(count,b.x-a.x,b.y-a.y,b.z-a.z,side*width);
        stamp.setXYZW(count,p === a ? 0 : 1,side,STROKE,0);
        ink.setXYZW(count,...color,alpha);
        count++;
      }
    }
  }

  // Neighboring segments share tangents at both ends. The shader expands
  // each pair perpendicular to the projected path, including on a paused orbit.
  function thread(points, width, alpha, age, color) {
    const tangent = new T.Vector3();
    const n = points.length-1;
    for (let i=0; i<n && count<capacity*4; i++) {
      for (const j of [i,i+1]) {
        const p = points[j], u = j/n;
        tangent.subVectors(points[Math.min(n,j+1)],points[Math.max(0,j-1)]);
        for (const side of [-1,1]) {
          position.setXYZ(count,p.x,p.y,p.z);
          shift.setXYZW(count,tangent.x,tangent.y,tangent.z,side*width*(.12+.88*u));
          stamp.setXYZW(count,u,side,THREAD,age);
          ink.setXYZW(count,...color,alpha*smooth(2.5*u));
          count++;
        }
      }
    }
  }

  function flush() {
    geometry.setDrawRange(0, count*1.5);
    if (count) for (const attr of [position,stamp,ink,shift]) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, count*attr.itemSize);
      attr.needsUpdate = true;
    }
    count = 0;
  }

  return {mesh, mark, orient, thread, stroke, flush, dispose() { geometry.dispose(); material.dispose(); }};
}

// VAR2 stores skin matrices without joint names. The three combo contacts
// describe one rigid point in three different poses. Inverse-transform the
// markers to identify its joint on this rig, independent of joint ordering.
function motionSampler(tracks, joints) {
  const combo = tracks.get('attack_3_combo');
  const q = new T.Quaternion(), translation = new T.Vector3();
  function transform(track, frame, joint, point, inverse) {
    const i = (frame*joints + joint)*7;
    translation.fromArray(track.poses,i);
    q.fromArray(track.poses,i+3);
    return inverse ? point.clone().sub(translation).applyQuaternion(q.invert())
      : point.clone().applyQuaternion(q).add(translation);
  }
  const bind = (track, hit, joint) => transform(track,hit.frame,joint,hit.point,true);
  if (!combo || combo.contacts.length < 2) return () => null;
  let joint = 0;
  for (; joint<joints; joint++) {
    const rest = bind(combo,combo.contacts[0],joint);
    if (combo.contacts.every(c => bind(combo,c,joint).distanceTo(rest) < .001)) break;
  }
  if (joint === joints) return () => null;

  return (track, hit) => {
    const f = hit.frame;
    if (!f) return null;
    const before = transform(track,f-1,joint,bind(track,hit,joint),false);
    // Express the incoming displacement in the actor's contact-frame axes.
    const step = new T.Vector3(track.travel[2*f]-track.travel[2*f-2],0,
      track.travel[2*f+1]-track.travel[2*f-1]);
    const now = T.MathUtils.degToRad(track.yaw[f]);
    before.applyAxisAngle(up,T.MathUtils.degToRad(track.yaw[f-1])-now);
    return hit.point.clone().sub(before).add(step.applyAxisAngle(up,-now));
  };
}

// Each row corresponds to one marker in animation order. The lifetime includes
// the afterglow. In a chain, leave at least one clean pose before the next hit.
const profiles = {
  approach_attack:   [['charge',.38,1.05]],
  attack_1:          [['thrust',.26,.8]],
  attack_2_followup: [['lift',.34,.92]],
  attack_3_combo:    [['jab',.21,.64], ['reverse',.27,.82], ['finish',.43,1.13]],
  attack_heavy_smash:[['smash',.52,1.32]],
  skill:             [['solar',.62,1.12]],
  crit:              [['thunder',.65,1.5]],
  attack_ranged:     [['cast',.58,1]],
  dodge_to_counter:  [['counter',.32,.96]],
  guard_clang:       [['guard',.41,.9]],
  parry_deflect:     [['deflect',.28,.78]],
  parry_counter:     [['deflect',.24,.72], ['riposte',.35,1.04]],
  clash_recoil:      [['clash',.36,1]],
  hurt_light:        [['hurt',.23,.48]],
  hurt_heavy_break:  [['break',.46,1.18]]
};
const reactions = new Set(['guard','deflect','clash','hurt','break']);

export function prepareArenaCues(tracks, joints) {
  const sample = motionSampler(tracks,joints);
  for (const track of tracks.values()) {
    const {name, feet, peak, contacts, fps} = track;
    const cues = track.cues = [];
    track.hasStrike = false;
    if (name.startsWith('bound_')) {
      const touch = feet.find(step => step.frame > peak);
      if (touch) cues.push({frame:touch.frame, point:zero, type:'land', duration:.61, power:1, variant:0});
    } else {
      feet.forEach((foot,i) => cues.push({...foot, type:'hoof', duration:.31, variant:i}));
    }
    if (name === 'dodge_evade') {
      cues.push({frame:peak, point:new T.Vector3(.35,1.83,.78), type:'miss', duration:.19, power:1});
    }
    contacts.forEach((hit,i) => {
      const [type,life,power] = profiles[name]?.[i] ?? ['thrust',.3,1];
      const next = contacts[i+1];
      const duration = next ? Math.min(life,(next.frame-hit.frame-1)/fps) : life;
      const strike = !reactions.has(type);
      if (strike) track.hasStrike = true;
      const delta = strike ? sample(track,hit) : null;
      const direction = delta?.lengthSq() > 1e-8 ? delta.normalize() : new T.Vector3(0,0,1);
      cues.push({...hit, type, duration, power, direction, variant:i});
    });
  }
}

function drawDust(mark, point, cue, t, size, heading) {
  const land = cue.type === 'land';
  const radius = size*(land ? .65 : .24), fade = (1-t)*(land ? .6 : .39);
  const span = radius*(.17+.23*t);
  const p = new T.Vector3();
  for (let i=0; i<(land ? 12 : 4); i++) {
    const a = 2.4*i+.85*cue.variant;
    const spread = radius*(.55+.31*Math.cos(1.9*i))*(.15+t);
    p.set(Math.cos(a)-.3*Math.sin(heading),0,Math.sin(a)-.3*Math.cos(heading));
    p.multiplyScalar(spread).add(point);
    p.y += .018;
    mark(p,SPARK,ivory,fade*(1-3*t),t,span,.014,Math.sin(a)*.2);
    p.y += span*(.28+.65*t);
    mark(p,CLOUD,earth,fade,t,1.55*span,span);
  }
}

function drawMiss(mark, p, t) {
  const x = .68*(t-.56);
  mark(p,SPARK,air,.43*(1-t),t,.64,.044,.15,x,0);
  mark(p,SPARK,air,.68*(1-t),t,.47,.017,.15,x,.095);
}

const along = (p,v,d) => p.clone().addScaledVector(v,d);
const fade = (t,life) => 1-smooth(t/life);
function hash(i) {
  const n = Math.sin(78.233*i+12.9898)*43758.5453;
  return n-Math.floor(n);
}

// Travel is in the rig's 3D space. Only the thickness of a shard faces
// the camera. Its two endpoints stay on the same line during an orbit.
function scatter(batch,p,axis,side,t,seed,n,color,reach,spread,lift) {
  const normal = new T.Vector3().crossVectors(side,axis).normalize();
  for (let i=0; i<n; i++) {
    const k = seed*113+i*7;
    const delay = i%2 === 0 ? 0 : hash(k)*.1;
    const age = (t-delay)/(.58+hash(k+1)*(.42-delay));
    if (age < 0 || age >= 1) continue;
    const a = 2.4*i+hash(k+2)*.6;
    const v = along(axis,normal,spread*Math.sin(a)).addScaledVector(side,spread*Math.cos(a));
    v.y += lift;
    v.normalize().multiplyScalar(reach*(.38+.69*hash(k+3)));
    const length = (.17+.23*hash(k+4))*(1-age);
    const distance = .06+age*(2-age);
    const start = along(p,v,distance);
    const end = along(start,v,length);
    start.y -= .51*age*age;
    end.y -= .51*age*age+.47*length*age;
    if (start.y < .012) continue;
    end.y = Math.max(.012,end.y);
    batch.stroke(start,end,(i%4 ? .018 : .036)*(1-.56*age),i%3 ? color : ivory,1-age*age);
  }
}

// The critical is a short, branching discharge. Fixed node positions prevent
// the forks from skipping around when paused, slowed down or scrubbed.
function thunder(batch,p,forward,side,t) {
  const alpha = fade(t,.37);
  if (!alpha) return;
  const branch = (root,height,drift,width,seed,n) => {
    const path = [];
    for (let i=n; i>=0; i--) {
      const u = i/n;
      const v = along(root,up,u*height);
      v.addScaledVector(forward,drift*u+height*.18*(hash(seed+i)-.5)*Math.min(1,5*u));
      v.addScaledVector(side,height*.095*(hash(seed-i)-.5)*Math.min(1,6*u));
      path.push(v);
    }
    batch.thread(path,width,alpha,t,gold);
    return path;
  };
  const main = branch(p,1.96,.08,.113,19,13);
  branch(main[6],.78,.57,.057,57,7);
  branch(main[9],.61,-.39,.044,94,6);
  branch(main[10],.29,.5,.034,35,5);
}

// The golden vortex opens outwards from contact. The launch uses one moving
// point, with no burst at the destination in a preview without a target.
function magic(batch,p,forward,side,t,cast) {
  const alpha = fade(t*t,1);
  const turns = cast ? 1 : 3;
  for (let arm=0; arm<turns; arm++) {
    const path = [];
    for (let i=0; i<=32; i++) {
      const u = Math.max(0,t-(1-i/32)*.38);
      const point = p.clone();
      if (cast) {
        point.addScaledVector(forward,u*2.08);
        point.y += .065*Math.sin(u*5.2)+.092*u;
        point.addScaledVector(side,.37*u);
      } else {
        const a = u*8.1+arm*2*Math.PI/3;
        const r = .74*Math.sin(u*2.39);
        point.addScaledVector(forward,r*Math.cos(a)).addScaledVector(side,r*Math.sin(a));
        point.y += u*1.16+.19*Math.sin(a)*Math.min(u*8,1);
      }
      path.push(point);
    }
    const head = path.at(-1);
    if (t > 0) batch.thread(path,cast ? .118 : .073,alpha,t,gold);
    const r = cast ? .24 : .11;
    batch.mark(head,GLOW,gold,alpha,t,r,r);
    if (cast) batch.stroke(along(head,forward,-.22),along(head,forward,.23),.046,ivory,alpha);
    else batch.mark(head,FLASH,ivory,alpha,t,.16,.16);
  }
}

function drawContact(batch,p,cue,t,size,heading) {
  const {type,frame} = cue;
  const {mark,stroke} = batch;
  const forward = new T.Vector3(Math.sin(heading),0,Math.cos(heading));
  const side = new T.Vector3(forward.z,0,-forward.x);
  const axis = cue.direction.clone().applyAxisAngle(up,heading);
  const normal = new T.Vector3().crossVectors(axis,side).normalize();
  const light = (color,r,alpha) => mark(p,GLOW,color,alpha,t,r*size,r*size);
  const line = (base,dir,from,to,w,color,alpha) =>
    stroke(along(base,dir,from*size),along(base,dir,to*size),w*size,color,alpha);
  const sparks = (dir,n,color,d,spread,lift=0) =>
    scatter(batch,p,dir,side,t,frame,n,color,d*size,spread,lift);
  const flash = fade(t,.29);
  const cut = fade(t,.43);

  switch (type) {
    case 'thrust':
    case 'jab': {
      light(copper,.42,flash);
      const jab = type === 'jab';
      line(p,axis,jab ? -.23 : -.52,.38+t*.62,.044,gold,cut);
      line(p,normal,-.17,.15,.016,ivory,flash);
      sparks(axis,jab ? 6 : 10,copper,jab ? .49 : .72,1.05,.36);
      break;
    }
    case 'charge':
    case 'counter':
    case 'riposte': {
      const color = type === 'counter' ? ice : type === 'charge' ? copper : gold;
      light(color,.53,flash);
      const tail = type === 'charge' ? 1.17 : .74;
      line(p,axis,-tail,.58+.65*t,.046,color,cut);
      for (const k of [-1,1]) {
        const base = along(p,normal,k*(.073+.17*t));
        line(base,axis,-tail*(k>0 ? .75 : .55),.18,.017,color,cut);
      }
      if (type === 'riposte') line(p,normal,-.31,.32,.028,steel,flash);
      sparks(axis,13,color,.9,.7,.16);
      break;
    }
    case 'lift':
    case 'reverse': {
      const reverse = type === 'reverse';
      const color = reverse ? ice : gold;
      light(color,.46,flash);
      const top = .64+.74*t;
      line(p,axis,-.47,top,.066,color,cut);
      const other = along(axis,normal,reverse ? -.44 : .26).normalize();
      line(along(p,normal,-.065),other,-.26,top*.82,.024,ivory,cut);
      sparks(axis,12,color,.8,1.3);
      break;
    }
    case 'finish':
    case 'smash': {
      const heavy = type === 'smash';
      light(ember,heavy ? .67 : .51,flash);
      line(p,axis,-.86,Math.min(.42,p.y/size),.082,copper,cut);
      if (!heavy) line(p,normal,-.47,.54,.046,ember,flash);
      sparks(up,heavy ? 22 : 16,copper,.81,1.72);
      if (heavy) {
        const ground = p.clone();
        ground.y = .025;
        const land = Math.min(1,t*1.2);
        // A fan travels along the ground below the marker. Its first
        // fragments lift off behind the downward flash, then fall back.
        const spread = 1-(1-land)**3;
        for (let i=0; i<9; i++) {
          const a = i*2.4;
          const radial = forward.clone().multiplyScalar(Math.cos(a)).addScaledVector(side,Math.sin(a));
          const offset = (.65+.45*hash(19+i))*spread;
          const end = along(ground,radial,.31+offset);
          const start = along(ground,radial,offset*.84);
          batch.stroke(start,end,.036,copper,fade(land,.7));
          end.y += (.17+.41*hash(28+i))*4*land*(1-land);
          batch.stroke(along(end,radial,-.14),end,.044,earth,fade(land,1));
        }
        drawDust(mark,ground,{type:'land',variant:2},land,1.55,heading);
      }
      break;
    }
    case 'thunder':
      light(copper,.81,flash);
      thunder(batch,p,forward,side,t);
      line(p,axis,-.65,.43,.077,gold,flash);
      line(p,normal,-.72,.71,.036,gold,cut);
      mark(p,FLASH,ivory,flash,t,.81,.81);
      sparks(up,28,gold,1,2.1);
      break;
    case 'solar':
      light(gold,.65,flash);
      mark(p,FLASH,gold,flash,t,.57,.57);
      sparks(up,16,gold,.73,1.55);
      magic(batch,p,forward,side,t,false);
      break;
    case 'cast':
      light(gold,.28,flash);
      magic(batch,p,forward,side,t,true);
      break;
    case 'guard': {
      light(ice,.54,flash);
      const r = .21+.54*(1-(1-t)**4);
      mark(p,RING,ice,1-t,t,r*.56,r);
      sparks(forward,14,steel,.59,1.7,.25);
      break;
    }
    case 'deflect':
    case 'clash': {
      const clash = type === 'clash';
      light(ice,.45,flash);
      const rising = along(up,forward,.74).normalize();
      const falling = along(forward,up,-.85).normalize();
      line(p,rising,-.29,.62,.039,ice,cut);
      line(p,falling,-.5,.36,.031,clash ? copper : steel,flash);
      sparks(rising,10,steel,.66,.78);
      if (clash) sparks(rising.negate(),10,copper,.66,.78);
      break;
    }
    case 'hurt':
    case 'break': {
      const heavy = type === 'break';
      light(ember,heavy ? .43 : .28,flash);
      sparks(along(forward,up,.44).negate(),heavy ? 16 : 6,ember,heavy ? .61 : .43,1.32);
      if (heavy) line(p,up,-.45,.36,.048,ember,cut);
      break;
    }
  }
}

export function createArenaEffects(motion) {
  const batch = buildBatch();
  const {mesh, mark} = batch;
  let active = null, lastTime = -1;

  function setFrame(track, frame, origin, position) {
    active = {track, frame, origin, position:position.clone()};
    lastTime = -1;
    batch.flush();
  }

  function draw(track, origin, seconds, frame) {
    for (const cue of track.cues) {
      // Never advance into the future pose, including on a slow animation tick.
      if (cue.frame > frame) continue;
      const t = (seconds-cue.frame/track.fps)/cue.duration;
      if (t < 0 || t >= 1) continue;
      const {offset, heading} = motion(track,cue.frame,origin?.heading || 0);
      // Offsets in the viewer are already mirrored. Convert their difference
      // back to rig space exactly once to leave dust and sparks at contact.
      offset.add(origin?.position || zero).sub(active.position);
      offset.x *= -1;
      batch.orient(heading);
      const point = cue.point.clone().applyAxisAngle(up,heading).add(offset);
      const size = Math.sqrt(T.MathUtils.clamp(cue.power,.12,1.6))/.88;
      if (cue.type === 'hoof' || cue.type === 'land') drawDust(mark,point,cue,t,size,heading);
      else if (cue.type === 'miss') drawMiss(mark,point,t);
      else drawContact(batch,point,cue,t,size,heading);
    }
  }

  function update(elapsed) {
    if (!active || !mesh.visible || elapsed === lastTime) return;
    lastTime = elapsed;
    const {track, frame, origin} = active;
    const seconds = frame/track.fps + elapsed;
    const prev = origin?.previous;
    if (prev && seconds < .67) draw(prev.track,prev.origin,seconds+prev.track.nFrames/prev.track.fps,prev.track.nFrames);
    draw(track,origin,seconds,frame);
    batch.flush();
  }
  return {mesh, setFrame, update, dispose:batch.dispose};
}

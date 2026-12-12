// Arena preview. The game chooses outcomes at runtime. Here the selected
// animation supplies a representative outcome, anchored at its VAR2 markers.
import * as T from 'three';

const up = new T.Vector3(0, 1, 0);
const zero = new T.Vector3();
const smooth = x => T.MathUtils.smoothstep(x, 0, 1);
const copper = [1, .19, .009], ice = [.015, .57, 1], ivory = [1, .86, .58];
const earth = [.53, .36, .19], air = [.58, .8, 1];
const GLOW = 0, FLASH = 1, RING = 2, CLOUD = 3, SPARK = 4, RIBBON = 5, THREAD = 6;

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
    if (stamp.z > 5.5) {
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
      float width = max(0., 1.-p.x*p.x);
      float y = (p.y - (.59-.21*t)*(1.-width) + .16) / (.11+.89*width);
      float edge = 1.-smoothstep(.015,.055,abs(y-.21));
      float core = 1.-smoothstep(.02,.18,abs(y));
      float n = noise2D(vec2(p.x*8.-6.*t,y*14.));
      float tail = 1.-smoothstep(.02,.86,abs(y+.27)+.59*n);
      tint = mix(vec3(.93,.068,.007),tint*1.72,tail);
      tint = mix(tint,vec3(3.9,2.3,.57),max(edge,core));
      a = min(1.,core+edge+tail*.82) * smoothstep(0.,.16,width);
    } else {
      float n = noise2D(vec2(15.*p.x - 8.*t, 4.*p.y + 2.*t));
      float d = abs(p.y - .12*sin(21.*p.x + 4.*t));
      float thread = 1.-smoothstep(.012,.07,abs(p.y + .33 - .22*n));
      float core = 1.-smoothstep(.015,.19,d);
      float glow = exp2(-6.*d*d) * (.3 + .6*n);
      tint = mix(tint*vec3(2.,1.2,.8),vec3(4.,2.3,.7),max(core,thread));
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

  // Neighboring segments share tangents at both ends. The shader expands
  // each pair perpendicular to the projected path, including on a paused orbit.
  function thread(points, width, alpha, age) {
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
          ink.setXYZW(count,...copper,alpha*smooth(2.5*u));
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

  return {mesh, mark, orient, thread, flush, dispose() { geometry.dispose(); material.dispose(); }};
}

// Frames are relative to the sampled pose. A lead time starts the swing
// before contact without moving its anchor with the next pose.
export function arenaCues(track, hits, feet) {
  const {name, peak} = track;
  const cues = [];
  function add(point, type, duration, power=1, lead=0, variant=0) {
    cues.push({...point, type, duration, power, lead, variant});
  }
  if (name.startsWith('bound_')) {
    const touch = feet.find(step => step.frame > peak);
    if (touch) add({frame:touch.frame, point:zero}, 'land', .61);
  } else {
    feet.forEach((foot,i) => add(foot,'hoof',.31,foot.power,0,i));
  }
  if (name === 'dodge_evade') {
    add({frame:peak, point:new T.Vector3(.35,1.83,.78)},'miss',.19);
  }
  hits.forEach((hit,i) => {
    const guard = name === 'guard_clang' || name === 'parry_deflect' ||
      name === 'clash_recoil' || (name === 'parry_counter' && i === 0);
    const crit = name === 'crit';
    const strength = name === 'attack_3_combo' ? [.59,.72,1.02][i] :
      ({attack_heavy_smash:1.32, hurt_light:.48, hurt_heavy_break:1.19, skill:1.12})[name];
    if (name === 'skill') add(hit,'solar',30/track.fps,1,24/track.fps);
    if (name === 'attack_ranged') add(hit,'cast',14/track.fps);
    if (!guard && !name.startsWith('hurt_')) {
      const down = crit || name === 'attack_heavy_smash' || name === 'skill';
      add(hit,'swing',.225,crit ? 1.25 : .85,.125,down ? 1 : i);
    }
    add(hit,guard ? 'guard' : crit ? 'crit' : 'hit',crit ? .67 : .41,strength,0,i+1);
  });
  return cues;
}

function drawImpact(mark, point, cue, t, size) {
  const critical = cue.type === 'crit', guard = cue.type === 'guard';
  const tint = guard ? ice : copper;
  size *= critical ? 1.34 : .94;
  const fade = 1-t*(critical ? 3.8 : 3.2);
  const r = size*(.47+.23*fade);
  mark(point,GLOW,tint,fade,t,r,r);
  mark(point,FLASH,tint,fade,t,r,r*.72);
  if (critical || guard) {
    const rim = size*(.16+.58*(1-(1-t)**4));
    mark(point,RING,tint,1-t,t,guard ? .48*rim : rim,rim);
  }
  for (let i=0; i<(critical ? 28 : 15); i++) {
    const a = i*2.39996+.71*cue.variant, speed = .64+.29*Math.sin(3.8*i);
    const x = Math.cos(a)+.23, y = Math.sin(a)+.36;
    const travel = size*speed*(.035+t*(2-t));
    const angle = Math.atan2(y*speed*(1-t)-.87*t,x*speed*(1-t));
    const length = size*(1-t)*(.055+.085*speed);
    mark(point,SPARK,i%3 ? tint : ivory,1-t,t,length,size*(i%4 ? .012 : .026),
      angle,x*travel,y*travel-size*.87*t*t);
  }
}

function drawSweep(mark, point, cue, t, size) {
  const miss = cue.type === 'miss';
  const angle = Math.atan(miss ? .15 : cue.variant%2 ? -.78 : .85);
  const r = size*(miss ? .55 : .82);
  const x = Math.cos(angle)*r*(t-.56), y = Math.sin(angle)*r*(t-.56);
  if (miss) {
    mark(point,SPARK,air,.43*(1-t),t,r,.044,angle,x,y);
    mark(point,SPARK,air,.68*(1-t),t,.72*r,.017,angle,x,y+.095);
  } else {
    mark(point,RIBBON,copper,Math.sin(Math.PI*t),t,r,.38*r,angle,x,y);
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

// Authored charge path in rig coordinates. The spiral joins a cubic that
// ends at the actual contact, so the same path works after a turn.
function solarPath(q, end) {
  const a = Math.min(.64,q)*10.65-3.74;
  const r = (93-25*Math.min(.64,q))*.014;
  const start = new T.Vector3(-Math.sin(a)*.69*r,(21+178*Math.min(q,.64))*.014,Math.cos(a)*r);
  if (q <= .64) return start;
  const u = (q-.64)/.36, v = 1-u;
  return start.multiplyScalar(v*v*v)
    .addScaledVector(new T.Vector3(77,195,-82),.014*3*u*v*v)
    .addScaledVector(new T.Vector3(91,325,108),.014*3*u*u*v)
    .addScaledVector(end,u*u*u);
}

function drawLight(batch, cue, dt, heading, origin) {
  const cast = cue.type === 'cast';
  const alpha = cast ? smooth(dt/2)*smooth((14-dt)/6) : smooth((dt+24)/6)*smooth((6-dt)/7);
  const q = (dt+24)/24, span = cast ? Math.min(6,dt)*smooth((14-dt)/4) : Math.min(.54,q)*smooth((6-dt)/6);
  const points = [];
  for (let i=64; i>=0; i--) {
    const tail = i/64, g = (cast ? dt : Math.min(q,1))-tail*span;
    const p = cast ? new T.Vector3(g*1.9,4*Math.sin(.37*g)+.47*g,g*10.6).multiplyScalar(.014).add(cue.point)
      : solarPath(g,cue.point);
    points.push(p.applyAxisAngle(up,heading).add(origin));
  }
  const head = points.at(-1);
  batch.thread(points,cast ? .17 : .135,alpha,q);
  batch.mark(head,GLOW,copper,alpha,q,.23,.23);
  batch.mark(head,FLASH,ivory,alpha,q,.26,.26);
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

  function draw(track, origin, seconds) {
    for (const cue of track.cues) {
      const dt = seconds-cue.frame/track.fps;
      const t = (dt+cue.lead)/cue.duration;
      if (t < 0 || t >= 1) continue;
      const {offset, heading} = motion(track,cue.frame,origin?.heading || 0);
      // Offsets in the viewer are already mirrored. Convert their difference
      // back to rig space exactly once to leave dust and sparks at contact.
      offset.add(origin?.position || zero).sub(active.position);
      offset.x *= -1;
      batch.orient(heading);
      if (cue.type === 'solar' || cue.type === 'cast') {
        drawLight(batch,cue,dt*track.fps,heading,offset);
        continue;
      }
      const point = cue.point.clone().applyAxisAngle(up,heading).add(offset);
      const size = Math.sqrt(T.MathUtils.clamp(cue.power,.12,1.6))/.88;
      if (cue.type === 'hoof' || cue.type === 'land') drawDust(mark,point,cue,t,size,heading);
      else if (cue.type === 'swing' || cue.type === 'miss') drawSweep(mark,point,cue,t,size);
      else drawImpact(mark,point,cue,t,size);
    }
  }

  function update(elapsed) {
    if (!active || !mesh.visible || elapsed === lastTime) return;
    lastTime = elapsed;
    const {track, frame, origin} = active;
    const seconds = frame/track.fps + elapsed;
    const prev = origin?.previous;
    if (prev && seconds < .67) draw(prev.track,prev.origin,seconds+prev.track.nFrames/prev.track.fps);
    draw(track,origin,seconds);
    batch.flush();
  }
  return {mesh, setFrame, update, dispose:batch.dispose};
}

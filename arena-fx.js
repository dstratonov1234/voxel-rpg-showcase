// VFX1 is one animation library shared by Unity and the browser.
// Tracks own the event clock. Every sample is a closed set of voxel surfaces.
import * as T from 'three';
import packed from './arena-voxels.js?v=2';

const up = new T.Vector3(0,1,0), zero = new T.Vector3();
const oriented = new Set(['thrust','charge','lift','jab','reverse','finish','smash','counter','riposte']);
const shades = [.84,.84,1,.68,.93,.93];
// Six stops per material, in linear light. Wind and dust reflect ambient light.
const radiance = [.55,.85,1.55,3,6,10];
const faces = shades.map((_, face) => {
  const axis = face >> 1, sign = face%2 === 0 ? 1 : -1;
  const corners = [];
  for (let i=0; i<4; i++) {
    const v = [0,0,0];
    v[axis] = sign*.5;
    v[(axis+1)%3] = i&1 ? .5 : -.5;
    v[(axis+2)%3] = (i&2 ? .5 : -.5)*sign;
    corners.push(v);
  }
  return corners;
});

let library;
export function loadVoxelEffects() {
  return library ??= readAtlas();
}
async function readAtlas() {
  const gzip = Uint8Array.from(atob(packed), c => c.charCodeAt(0));
  const source = new Blob([gzip]).stream().pipeThrough(new DecompressionStream('gzip'));
  const buffer = await new Response(source).arrayBuffer();
  const data = new DataView(buffer);
  let cursor = 0;
  const byte = () => data.getUint8(cursor++);
  const str = n => { const s=new TextDecoder().decode(new Uint8Array(buffer,cursor,n)); cursor+=n; return s; };
  const float = () => { cursor+=4; return data.getFloat32(cursor-4,true); };
  if (str(4) !== 'VFX1') throw Error('Unknown Arena effect library');
  const count = byte(), colors = byte(), atlas = new Map();
  const palette = Array.from({length:colors}, (_,i) => {
    const r=byte(), g=byte(), b=byte();
    const intensity=i>=24 && i<36 ? 1 : radiance[i%6];
    return shades.map(m => new T.Color().setRGB(r*m/255,g*m/255,b*m/255,T.SRGBColorSpace)
      .multiplyScalar(intensity));
  });
  for (let i=0; i<count; i++) {
    const name = str(byte()), duration=float(), pitch=float(), length=byte();
    if (!name || length < 2 || atlas.has(name) || !(duration>0 && duration<=4 && pitch>0 && pitch<=.1))
      throw Error('Invalid Arena effect '+name);
    const frames = [];
    for (let j=0; j<length; j++) {
      const n = data.getUint16(cursor,true);
      cursor+=2;
      if (!n || n>4096) throw Error('Invalid cell count');
      const cells = new Int8Array(buffer,cursor,n*5);
      cursor += cells.length;
      let faceCount = 0, energy=0, red=0, green=0, blue=0;
      for (let k=0; k<cells.length; k+=5) {
        const mask=cells[k+4];
        if (mask<=0 || mask>=64 || !palette[cells[k+3]&255]) throw Error('Invalid voxel');
        for (let m=mask; m; m&=m-1) faceCount++;
        const {r,g,b}=palette[cells[k+3]&255][2];
        const hot=Math.max(0,Math.max(r,g,b)-1);
        energy+=hot;
        red+=r*hot;green+=g*hot;blue+=b*hot;
      }
      const peak=Math.max(red,green,blue,1);
      frames.push({cells,faceCount,energy:energy*pitch*pitch,
        tint:new T.Color(red/peak,green/peak,blue/peak)});
    }
    atlas.set(name,{duration,pitch,frames});
  }
  if (cursor!==buffer.byteLength) throw Error('Unexpected VFX1 payload length');
  return {atlas,palette};
}

// Only exposed square faces are uploaded. One dynamic opaque batch per actor.
// The six face templates rotate with the cue in world space, independently of the camera.
export function buildVoxelBatch({atlas,palette}) {
  const geometry=new T.BufferGeometry();
  const material=new T.MeshBasicMaterial({vertexColors:true});
  const mesh=new T.Mesh(geometry,material);
  mesh.name='Arena effects';
  mesh.userData.isVfx=true;
  mesh.frustumCulled=false;
  mesh.renderOrder=12;
  const bounce=new T.PointLight(0xffffff,0,2.7,2);
  mesh.add(bounce);
  let capacity=0, position, color, required=0;
  const commands=[];
  const right=new T.Vector3(), top=new T.Vector3();
  const offsets=new Float32Array(6*4*3);
  function allocate(n) {
    if (capacity) geometry.dispose();
    capacity=T.MathUtils.ceilPowerOfTwo(n);
    position=new T.BufferAttribute(new Float32Array(capacity*12),3).setUsage(T.DynamicDrawUsage);
    color=new T.BufferAttribute(new Float32Array(capacity*12),3).setUsage(T.DynamicDrawUsage);
    geometry.setAttribute('position',position);
    geometry.setAttribute('color',color);
    const index=new Uint32Array(capacity*6);
    for (let j=0; j<capacity; j++) {
      const v=j*4, k=j*6;
      index[k]=v;index[k+1]=v+1;index[k+2]=v+2;
      index[k+3]=v+2;index[k+4]=v+1;index[k+5]=v+3;
    }
    geometry.setIndex(new T.BufferAttribute(index,1));
  }
  allocate(4096);
  geometry.setDrawRange(0,0);

  function add(type, point, axis, t, scale) {
    if (scale<.065 || t<0 || t>=1) return;
    const {pitch,frames}=atlas.get(type);
    const {cells,faceCount,tint,energy}=frames[Math.floor(t*frames.length)];
    required+=faceCount;
    commands.push({cells,axis,point,size:pitch*scale,tint,energy:energy*scale*scale});
  }
  function flush() {
    if (required>capacity) allocate(required);
    const pos=position.array, rgb=color.array;
    let v=0;
    bounce.intensity=0;
    for (const {cells,axis,point,size,tint,energy} of commands) {
      const intensity=Math.min(3.2,energy*7);
      if(intensity>bounce.intensity){
        bounce.intensity=intensity;
        bounce.position.copy(point);
        bounce.color.copy(tint);
      }
      right.crossVectors(up,axis);
      if (right.lengthSq()<1e-8) right.set(1,0,0);
      right.normalize();
      top.crossVectors(axis,right);
      let idx=0;
      for (const face of faces) for (const [x,y,z] of face) {
        offsets[idx++]=size*(x*right.x+y*top.x+z*axis.x);
        offsets[idx++]=size*(x*right.y+y*top.y+z*axis.y);
        offsets[idx++]=size*(x*right.z+y*top.z+z*axis.z);
      }
      for (let i=0; i<cells.length; i+=5) {
        const x=cells[i]*size, y=cells[i+1]*size, z=cells[i+2]*size;
        const a=point.x+x*right.x+y*top.x+z*axis.x;
        const b=point.y+x*right.y+y*top.y+z*axis.y;
        const c=point.z+x*right.z+y*top.z+z*axis.z;
        const dye=palette[cells[i+3]&255], mask=cells[i+4];
        for (let f=0; f<6; f++) {
          if (!(mask & (1<<f))) continue;
          const ink=dye[f];
          for (let j=f*12; j<f*12+12; j+=3) {
            pos[v]=a+offsets[j]; rgb[v++]=ink.r;
            pos[v]=b+offsets[j+1]; rgb[v++]=ink.g;
            pos[v]=c+offsets[j+2]; rgb[v++]=ink.b;
          }
        }
      }
    }
    geometry.setDrawRange(0,required*6);
    if (v) for (const attr of [position,color]) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(0,v);
      attr.needsUpdate=true;
    }
    commands.length=required=0;
  }
  return {mesh, add, flush, dispose() { geometry.dispose(); material.dispose(); }};
}

// The rig stores skin matrices without joint names. The three combo contacts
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
  if (!combo || combo.contacts.length < 2) return {joint:null, sample:() => null};
  let joint = 0;
  for (; joint<joints; joint++) {
    const rest = bind(combo,combo.contacts[0],joint);
    if (combo.contacts.every(c => bind(combo,c,joint).distanceTo(rest) < .001)) break;
  }
  if (joint === joints) return {joint:null, sample:() => null};

  function sample(track, hit) {
    const f = hit.frame;
    if (!f) return null;
    const before = transform(track,f-1,joint,bind(track,hit,joint),false);
    // Express the incoming displacement in the actor's contact-frame axes.
    const step = new T.Vector3(track.travel[2*f]-track.travel[2*f-2],0,
      track.travel[2*f+1]-track.travel[2*f-1]);
    const now = T.MathUtils.degToRad(track.yaw[f]);
    before.applyAxisAngle(up,T.MathUtils.degToRad(track.yaw[f-1])-now);
    return hit.point.clone().sub(before).add(step.applyAxisAngle(up,-now));
  }
  return {joint, sample};
}

// Each row corresponds to one marker in animation order. The lifetime includes
// the afterglow. In a chain, leave at least one clean pose before the next hit.
const profiles = {
  approach_attack:   [['charge',1.05]],
  attack_1:          [['thrust',.8]],
  attack_2_followup: [['lift',.92]],
  attack_3_combo:    [['jab',.64], ['reverse',.82], ['finish',1.13]],
  attack_heavy_smash:[['smash',1.32]],
  skill:             [['solar',1.12]],
  crit:              [['thunder',1.5]],
  attack_ranged:     [['cast',1]],
  dodge_to_counter:  [['counter',.96]],
  guard_clang:       [['guard',.9]],
  parry_deflect:     [['deflect',.78]],
  parry_counter:     [['deflect',.72], ['riposte',1.04]],
  clash_recoil:      [['clash',1]],
  hurt_light:        [['hurt',.48]],
  hurt_heavy_break:  [['break',1.18]]
};
const reactions = new Set(['guard','deflect','clash','hurt','break']);

export function prepareArenaCues(tracks, joints, atlas) {
  const {joint, sample} = motionSampler(tracks,joints);
  for (const track of tracks.values()) {
    const {name, feet, peak, contacts, fps} = track;
    const cues = track.cues = [];
    track.hasStrike = false;
    if (name.startsWith('bound_')) {
      const touch = feet.find(step => step.frame > peak);
      if (touch) cues.push({frame:touch.frame, point:zero, type:'land', duration:atlas.get('land').duration, power:1, variant:0});
    } else {
      feet.forEach((foot,i) => cues.push({...foot, type:'hoof', duration:atlas.get('hoof').duration, variant:i}));
    }
    if (name === 'dodge_evade') {
      cues.push({frame:peak, point:new T.Vector3(.35,1.83,.78), type:'miss', duration:atlas.get('miss').duration, power:1});
    }
    contacts.forEach((hit,i) => {
      const [type,power] = profiles[name]?.[i] ?? ['thrust',1];
      const life = atlas.get(type).duration;
      const next = contacts[i+1];
      const duration = next ? Math.min(life,(next.frame-hit.frame-1)/fps) : life;
      const strike = !reactions.has(type);
      if (strike) track.hasStrike = true;
      const delta = strike ? sample(track,hit) : null;
      const direction = delta?.lengthSq() > 1e-8 ? delta.normalize() : new T.Vector3(0,0,1);
      cues.push({...hit, type, duration, power, direction, variant:i});
    });
  }
  return joint;
}

export function createArenaEffects(motion, prop, decoded) {
  const batch=buildVoxelBatch(decoded);
  const {mesh}=batch;
  let active=null, lastTime=-1;

  function setFrame(track, frame, origin, position) {
    active={track,frame,origin,position:position.clone()};
    lastTime=-1;
    batch.flush();
  }

  function draw(track, origin, seconds, frame) {
    for (const cue of track.cues) {
      if (cue.frame>frame) continue;
      const t=(seconds-cue.frame/track.fps)/cue.duration;
      if (t<0 || t>=1) continue;
      const {offset,heading}=motion(track,cue.frame,origin?.heading || 0);
      // Leave the effect at the world-space contact, even after a step or a turn.
      offset.add(origin?.position || zero).sub(active.position);
      offset.x*=-1;
      const forward=new T.Vector3(Math.sin(heading),0,Math.cos(heading));
      const axis=oriented.has(cue.type) ? cue.direction.clone().applyAxisAngle(up,heading) : forward;
      const point=cue.point.clone().applyAxisAngle(up,heading).add(offset);
      const size=Math.sqrt(T.MathUtils.clamp(cue.power,.12,1.6))/.88;
      if (cue.type==='cast' && prop) {
        if (track!==active.track) continue;
        for (const light of prop.lights) {
          const p=light.point.clone().applyAxisAngle(up,heading).add(offset);
          batch.add('cast',p,forward,t,light.radius*4.3*Math.sqrt(light.strength));
        }
      } else {
        batch.add(cue.type,point,axis,t,size);
        if (cue.type==='smash') batch.add('ground',point.clone().setY(0),forward,t,size);
      }
    }
  }

  function update(elapsed) {
    if (!active || !mesh.visible || elapsed===lastTime) return;
    lastTime=elapsed;
    const {track,frame,origin}=active;
    const seconds=frame/track.fps+elapsed;
    const prev=origin?.previous;
    if (prev && seconds<.71) draw(prev.track,prev.origin,seconds+prev.track.nFrames/prev.track.fps,prev.track.nFrames);
    draw(track,origin,seconds,frame);
    batch.flush();
  }
  return {mesh,setFrame,update,dispose:batch.dispose};
}

// The Valaris prop lives inside the skinned mesh. Partition its faces once,
// so flight, progressive disappearance, shadows and silhouette share the
// same geometry. No duplicate object is left in the character's hand.
import * as T from 'three';
import { createGlovePose } from './arena-glove.js?v=1';

const X = new T.Vector3(1,0,0);
const grip = new T.Vector3(36,124,2).multiplyScalar(.014); // Valaris rig bind point
const silk = new T.Vector3(39,173,111).multiplyScalar(.014);
const fly = new T.Vector3(39,161,102).multiplyScalar(.014);
const smooth = x => T.MathUtils.smoothstep(x,0,1);
const clamp = x => T.MathUtils.clamp(x,0,1);
const unit = 4*.014; // Four original voxel cells at preview scale.

function noise(i) {
  const v = Math.sin(i*93.713+47.1)*43758.545;
  return v-Math.floor(v);
}

// VAR2 stores independent, inverse-bound transforms. After blending rotations
// the joint's bind point must still coincide on the two adjacent segments.
const offset = new T.Vector3();
function pin(child,parent,pivot) {
  child.position.copy(pivot).applyQuaternion(parent.quaternion).add(parent.position)
    .sub(offset.copy(pivot).applyQuaternion(child.quaternion));
}

function createRiderPlayback(track,bones,joint,baked) {
  // Valaris layout from arena_rig/report.json and solve.py. In this action
  // the pelvis stays seated throughout, including the follow-through.
  if (joint!==53 || (baked ? bones.length<61 : bones.length!==61)) return null;
  const {poses,nFrames,contacts} = track;
  const release = contacts[0].frame;
  const stride = bones.length*7;
  const joints = [
    [46,1,0,114,0],
    [47,46,-15,151,9], [48,47,-19,136,16], [49,48,-6,127,28],
    [50,46,18,152,-8], [51,50,29,137,-17], [52,51,36,124,2],
    [56,46,0,164,1]
  ].map(([id,parent,...p]) => ({id,parent,pivot:new T.Vector3(...p).multiplyScalar(.014)}));
  const v = new T.Vector3(), q = new T.Quaternion(), r = new T.Quaternion();
  const handDelta = new T.Vector3(), farGrip = joints.find(j=>j.id===49).pivot;
  const load = (source,frame,t=0) => {
    let i = frame*stride;
    for (const bone of bones) {
      bone.position.fromArray(source,i);
      bone.quaternion.fromArray(source,i+3);
      if (t) {
        bone.position.lerp(v.fromArray(source,i+stride),t);
        bone.quaternion.slerp(q.fromArray(source,i+stride+3),t);
      }
      i += 7;
    }
  };
  function connect() {
    const head = bones[56], hand = bones[49];
    // Preserve the authored blink relative to the face.
    for (let j=57; j<=60; j++) bones[j].position.sub(head.position);
    for (const {id,parent,pivot} of joints) pin(bones[id],bones[parent],pivot);
    for (let j=57; j<=60; j++) {
      bones[j].position.add(head.position);
      bones[j].quaternion.copy(head.quaternion);
    }
    // Carry the last stations of both reins along with the far glove.
    handDelta.copy(farGrip).applyQuaternion(hand.quaternion).add(hand.position)
      .sub(v.copy(farGrip).applyQuaternion(bones[32].quaternion).add(bones[32].position));
    for (const end of [32,45]) {
      for (let k=0; k<6; k++) bones[end-k].position.addScaledVector(handDelta,smooth(1-k/6));
    }
    pin(bones[53],bones[52],grip);
    pin(bones[54],bones[53],silk);
    pin(bones[55],bones[54],fly);
  }

  if (!baked) {
    // Feather out the old cast hold in orientation space. Keep the horse's
    // footfalls, prop orientation, action endpoints and event times untouched.
    const base = release * stride + joint*7;
    const before = new T.Vector3().fromArray(poses,base);
    for (let pass=0; pass<2; pass++) {
      const source = poses.slice();
      for (let f=Math.max(1,release-6); f<=Math.min(nFrames-2,release+7); f++) {
        load(source,f);
        const weight = .5 * smooth((7.5-Math.abs(f-release-.5))/3);
        for (const {id} of joints) {
          const i = f*stride+id*7+3;
          q.fromArray(source,i-stride).slerp(r.fromArray(source,i+stride),.5);
          bones[id].quaternion.slerp(q,weight);
        }
        connect();
        for (let id=20; id<bones.length; id++) {
          const i = f*stride+id*7;
          bones[id].position.toArray(poses,i);
          bones[id].quaternion.toArray(poses,i+3);
        }
      }
    }
    // Keep the event clock, hoof tracks and all timeline endpoints in place.
    // Retime the existing upper-body action locally across its old hold.
    const keyposes = poses.slice();
    const sampled = new T.Quaternion();
    const poseAt = (out,id,time) => {
      const t = Math.floor(time), i = t*stride+id*7+3;
      return out.fromArray(keyposes,i).slerp(sampled.fromArray(keyposes,i+stride),time-t);
    };
    for(let f=release-6;f<=release+7;f++){
      load(keyposes,f);
      const dt = f-release;
      const envelope = smooth((dt+6)/5)*(1-smooth((dt-1)/6));
      for(const {id} of joints){
        const delay = id>=50 && id<=52 ? .79 : .44;
        const ramp = id>=50 && id<=52 ? 1.04 * smooth((dt+6)/4.2)*(1-smooth((dt+1.8)/2.4)) : 0;
        poseAt(bones[id].quaternion,id,f-delay*envelope-ramp);
        if(id>=50 && id<=52){
          const arc = smooth((dt+1.5)/1.8)*(1-smooth((dt-.3)/3.5));
          const drag = smooth((dt+4)/2.4)*(1-smooth((dt+1.6)/1.6));
          r.setFromEuler(new T.Euler(-.15*arc,.04*arc,-.31*drag+.28*arc));
          bones[id].quaternion.premultiply(r);
        }
      }
      connect();
      for(let id=20;id<bones.length;id++){
        const i=f*stride+id*7;
        bones[id].position.toArray(poses,i);
        bones[id].quaternion.toArray(poses,i+3);
      }
    }
    contacts[0].point.add(v.fromArray(poses,base).sub(before));
    // Ease the wrist out of the closed pose, then blend back to the authored grip.
    for (let f=release+1; f<Math.min(release+11,nFrames); f++) {
      const dt = f-release;
      const relax = smooth(dt/2.8)*(1-smooth((dt-5)/5));
      load(poses,f);
      bones[52].quaternion.premultiply(q.setFromAxisAngle(X,-.26*relax));
      pin(bones[52],bones[51],grip);
      const i = f*stride+52*7;
      bones[52].position.toArray(poses,i);
      bones[52].quaternion.toArray(poses,i+3);
    }
  }
  // Spherical cubic interpolation keeps the angular motion flowing through
  // each key, including at quarter speed. No state depends on the last seek.
  for (const link of joints) {
    link.controls = Array.from({length:nFrames},(_,frame) => {
      const i = frame*stride + link.id*7+3;
      const control = new T.Quaternion().fromArray(poses,i);
      if (!frame || frame===nFrames-1) return control;
      q.fromArray(poses,i-stride).slerp(r.fromArray(poses,i+stride),.5);
      // Half of the rotation away from the neighbours' midpoint. Avoid
      // negative slerp weights, which some Three versions clamp to zero.
      r.copy(q).invert().multiply(control);
      return control.multiply(q.identity().slerp(r,.5)).normalize();
    });
  }
  return (frame,t) => {
    load(poses,frame,frame+1<nFrames ? t : 0);
    if (t && frame+1<nFrames) {
      for (const {id,controls} of joints) {
        q.slerpQuaternions(controls[frame],controls[frame+1],t);
        bones[id].quaternion.slerp(q,2*t*(1-t));
      }
      connect();
    }
  };
}

// In VAR3 the control follows the glove even while the exported islands fly
// away. Remove the baked island motion before interpolating a panel, then
// compose it with the live subframe pose. This also avoids blending across
// the jump back to the glove while the prop is invisible.
function createClothPlayback(track,joint,drivers,panels) {
  if (!panels.length) return null;
  const mount = drivers.findIndex((driver,id) => driver===joint && id!==joint);
  if (mount<0) throw Error('Missing baked pennant mount');
  const {poses,nFrames} = track;
  const stride = panels.length*7;
  const local = new Float32Array(nFrames*stride);
  const anchor = new T.Vector3(), inverse = new T.Quaternion();
  const v = new T.Vector3(), q = new T.Quaternion(), center = new T.Vector3();
  for (let f=0; f<nFrames; f++) {
    const base = f*drivers.length*7, k = base+mount*7;
    anchor.fromArray(poses,k);
    inverse.fromArray(poses,k+3).normalize().invert();
    let i = f*stride;
    for (const {id,pivot} of panels) {
      const j = base+id*7;
      q.fromArray(poses,j+3).premultiply(inverse).normalize().toArray(local,i+3);
      // VAR3 includes inverse bind. Interpolate the panel's actual center:
      // a rotation about the distant rig origin would pull the seams apart.
      v.fromArray(poses,j).sub(anchor).applyQuaternion(inverse)
        .add(center.copy(pivot).applyQuaternion(q)).toArray(local,i);
      i += 7;
    }
  }
  return (pose,time) => {
    const root = pose[joint], frame = Math.min(Math.floor(time),nFrames-1);
    const t = frame+1<nFrames ? time-frame : 0;
    let i = frame*stride;
    for (const {id,pivot} of panels) {
      const {position,quaternion} = pose[id];
      position.fromArray(local,i);
      quaternion.fromArray(local,i+3);
      if (t) {
        position.lerp(v.fromArray(local,i+stride),t);
        quaternion.slerp(q.fromArray(local,i+stride+3),t);
      }
      quaternion.premultiply(root.quaternion).normalize();
      position.applyQuaternion(root.quaternion).add(root.position)
        .sub(center.copy(pivot).applyQuaternion(quaternion));
      i += 7;
    }
  };
}

// VAR2 uses connected skin weights. VAR3 provides explicit panel IDs.
function partition(geometry, joint, baked, clothJoints) {
  const {skinIndex:ids, skinWeight:weight, position, color} = geometry.attributes;
  const indices = geometry.index.array;
  const group = new Set(baked ? [joint,joint+1,joint+2,...clothJoints] : [joint]);
  const edges = new Set();
  const bounds = new Map(Array.from(clothJoints,id=>[id,new T.Box3()]));
  const vertex = new T.Vector3();
  for (let i=0; i<ids.count; i++) {
    if (weight.getY(i)>0) edges.add(ids.getX(i)*256+ids.getY(i));
    bounds.get(ids.getX(i))?.expandByPoint(vertex.fromBufferAttribute(position,i));
  }
  const panels = Array.from(bounds,([id,box])=>({id,pivot:box.getCenter(new T.Vector3())}));
  let size;
  do {
    size = group.size;
    for (const edge of edges) {
      const a = edge>>8, b = edge&255;
      if (group.has(a) || group.has(b)) { group.add(a); group.add(b); }
    }
  } while (size !== group.size);

  const cells = new Map();
  const center = new T.Vector3();
  const body = new Uint32Array(indices.length);
  let count = 0, back = 0, front = 0;
  for (let i=0; i<indices.length; i+=3) {
    const a = indices[i], b = indices[i+1], c = indices[i+2];
    if (!group.has(ids.getX(a))) {
      body[count++] = a;
      body[count++] = b;
      body[count++] = c;
      continue;
    }
    center.fromBufferAttribute(position,a).add(vertex.fromBufferAttribute(position,b))
      .add(vertex.fromBufferAttribute(position,c)).multiplyScalar(1/3);
    // Neighbouring panels overlap along their seams. Each flake must
    // follow the same transform as its own faces, even in a shared cell.
    const id = ids.getX(a);
    const cellKey = [center.x,center.y,center.z].map(x=>Math.floor(x/unit)).join(',');
    const k = clothJoints.has(id) ? id+':'+cellKey : cellKey;
    let cell = cells.get(k);
    if (!cell) {
      cell = {faces:[], p:new T.Vector3(), tint:new T.Color(0,0,0), a:ids.getX(a),
        b:ids.getY(a), mix:weight.getY(a), seed:cells.size*11};
      cells.set(k,cell);
    }
    cell.faces.push(a,b,c);
    cell.p.add(center);
    cell.tint.r += color.getX(a);
    cell.tint.g += color.getY(a);
    cell.tint.b += color.getZ(a);
    back = Math.max(back,grip.z-center.z);
    front = Math.max(front,center.z-grip.z);
  }
  if (!back || !front) return null;

  const parts = Array.from(cells.values());
  for (const cell of parts) {
    const w = 3/cell.faces.length;
    cell.p.multiplyScalar(w);
    cell.tint.multiplyScalar(w);
    const z = cell.p.z-grip.z;
    const radius = z>0 ? z/front : -z/back;
    // Break from both ends inwards, rebuild from the glove outwards.
    cell.order = clamp(radius+.16*(noise(cell.seed)-.5));
  }
  parts.sort((a,b)=>a.order-b.order);
  const bodyCount = count;
  for (const cell of parts) {
    body.set(cell.faces,count);
    count += cell.faces.length;
    cell.end = count;
    delete cell.faces;
  }
  indices.set(body);
  geometry.setDrawRange(0,indices.length);
  return {parts, group, bodyCount, panels};
}

// Replace the low cast gesture with a higher arm motion. VAR2 uses independent
// skin transforms, so rotate each segment about its animated joint in rig
// space. Only the in-memory copy of this clip changes, never the source rig.
function poseThrow(track, joint, group, count) {
  const shoulder = new T.Vector3(18,152,-8).multiplyScalar(.014);
  const elbow = new T.Vector3(29,137,-17).multiplyScalar(.014);
  const release = track.contacts[0];
  const data = track.poses;
  const index = (id,f) => (f*count+id)*7;
  const at = (p,i) => p.clone().applyQuaternion(new T.Quaternion().fromArray(data,i+3))
    .add(new T.Vector3().fromArray(data,i));
  // The three preceding transforms in this rig are the upper arm, lower arm
  // and glove. Verify their bind pivots before applying the Valaris gesture.
  if (joint<3) return;
  for (const p of [0,release.frame]) {
    for (const [id,pivot] of [[joint-3,elbow],[joint-2,grip],[joint-1,grip]]) {
      if (at(pivot,index(id,p)).distanceTo(at(pivot,index(id+1,p))) > .001) return;
    }
  }
  const turn = (i,from,to,q) => {
    new T.Vector3().fromArray(data,i).sub(from).applyQuaternion(q).add(to).toArray(data,i);
    new T.Quaternion().fromArray(data,i+3).premultiply(q).toArray(data,i+3);
  };
  const align = (a,b) => new T.Quaternion().setFromUnitVectors(a.normalize(),b.normalize());
  for (let f=0; f<track.nFrames; f++) {
    const dt = f-release.frame;
    const rise = smooth((dt+17)/10)*(1-smooth(dt/5));
    if (!rise) continue;
    const tuck = 1-smooth((dt+3)/3);
    const arm = index(joint-3,f), wrist = index(joint-2,f);
    const a = at(shoulder,arm), e = at(elbow,wrist), h = at(grip,index(joint,f));
    const target = new T.Vector3(-.08*tuck,.395+.108*tuck,.078-.11*tuck).multiplyScalar(rise).add(h);
    const upper = e.distanceTo(a), lower = h.distanceTo(e);
    const distance = Math.min(target.distanceTo(a),upper+lower-.005);
    const axis = target.sub(a).normalize();
    const reach = a.clone().addScaledVector(axis,distance);
    const plane = e.clone().sub(a).applyQuaternion(align(h.clone().sub(a),axis.clone()));
    plane.addScaledVector(axis,-plane.dot(axis)).normalize();
    const along = (upper*upper-lower*lower+distance*distance)/(2*distance);
    const bend = a.clone().addScaledVector(axis,along)
      .addScaledVector(plane,Math.sqrt(Math.max(0,upper*upper-along*along)));
    const q = align(h.clone().sub(e),reach.clone().sub(bend));
    turn(arm,a,a,align(e.clone().sub(a),bend.clone().sub(a)));
    turn(wrist,e,bend,q);
    turn(index(joint-1,f),h,reach,q);
    const angle = new T.Quaternion().setFromAxisAngle(X,.54*rise*tuck);
    for (const id of group) turn(index(id,f),h,reach,angle);
    if (dt===0) release.point.sub(h).applyQuaternion(angle).add(reach);
  }
}

export function createRangedProp(skin, bones, track, joint, drivers = null, clothJoints = new Set()) {
  if (!track?.contacts.length || joint == null) return null;
  const baked = !!drivers;
  const split = partition(skin.geometry,joint,baked,clothJoints);
  if (!split) return null;
  const {parts, group, bodyCount} = split;
  if (!baked) poseThrow(track,joint,group,bones.length);
  const sampleRider = createRiderPlayback(track,bones,joint,baked);
  const sampleCloth = createClothPlayback(track,joint,drivers,split.panels);
  const setOpen = !baked && sampleRider ? createGlovePose(skin,joint) : null;
  const release = track.contacts[0].frame;
  const full = skin.geometry.index.count;
  const pieces = new T.InstancedMesh(new T.BoxGeometry(),new T.MeshStandardMaterial({
    metalness:.12, roughness:.53, envMapIntensity:.45
  }),parts.length*2);
  pieces.name = 'Ranged fragments';
  pieces.userData.isVfx = true;
  pieces.instanceMatrix.setUsage(T.DynamicDrawUsage);
  pieces.frustumCulled = false;
  pieces.count = 0;
  pieces.setColorAt(0,new T.Color());
  pieces.instanceColor.setUsage(T.DynamicDrawUsage);
  skin.add(pieces);

  // The release pose is immutable. Seeking into the middle of a throw
  // must give the same result as playing from the beginning.
  const start = [];
  for (const id of group) {
    const i = (release*bones.length+id)*7;
    start[id] = {position:new T.Vector3().fromArray(track.poses,i),
      quaternion:new T.Quaternion().fromArray(track.poses,i+3)};
  }
  function posed(out,p,bone) {
    return out.copy(p).applyQuaternion(bone.quaternion).add(bone.position);
  }
  const v = new T.Vector3(), other = new T.Vector3();
  function cellPoint(out,c,pose) {
    posed(out,c.p,pose[c.a]);
    if (c.mix) out.lerp(posed(other,c.p,pose[c.b]),c.mix);
    return out;
  }
  const origin = posed(new T.Vector3(),grip,start[joint]);
  // Match the tangent of the incoming animation at the cut. The correction
  // fades back to the original stylised animation before the dissolve.
  const correction = new T.Vector3();
  const spinBlend = new T.Quaternion(), turnDelta = new T.Quaternion();
  if(sampleRider){
    const h=1/128;
    sampleRider(release-1,1-h);
    posed(v,grip,bones[joint]);
    turnDelta.copy(bones[joint].quaternion).invert().premultiply(start[joint].quaternion).normalize();
    correction.copy(origin).sub(v).multiplyScalar(1/h);
    sampleRider(release,0);
  }
  const rotation = new T.Quaternion(), shift = new T.Vector3();
  const wave = new T.Quaternion(), angles = new T.Euler();
  const released = start.map(() => ({position:new T.Vector3(),quaternion:new T.Quaternion()}));
  function flight(f,pose) {
    rotation.setFromAxisAngle(X,.045*f);
    if (sampleRider && f<2.5){
      const k=f*(1-f/2.5)**3;
      const size=Math.hypot(turnDelta.x,turnDelta.y,turnDelta.z);
      rotation.setFromAxisAngle(X,.045*(f-k));
      if(size>1e-7){
        v.set(turnDelta.x,turnDelta.y,turnDelta.z).normalize();
        spinBlend.setFromAxisAngle(v,256*k*Math.atan2(size,turnDelta.w));
        rotation.premultiply(spinBlend);
      }
    }
    shift.copy(origin).sub(v.copy(origin).applyQuaternion(rotation));
    shift.x += .042*f;
    shift.y += f*(.146-.018*f);
    shift.z += f*(.56-.016*f);
    if(sampleRider && f<2.5) {
      const k = f*(1-f/2.5)**3;
      shift.x += k*(correction.x-.042);
      shift.y += k*(correction.y-.146);
      shift.z += k*(correction.z-.56);
    }
    for (const id of group) {
      if (clothJoints.has(id)) continue;
      pose[id].quaternion.multiplyQuaternions(rotation,start[id].quaternion);
      pose[id].position.copy(start[id].position).applyQuaternion(rotation).add(shift);
    }
    // Used both during playback and when caching individual flake origins.
    sampleCloth?.(pose,release+f);
    if (!sampleRider) return;
    // Legacy controls for the two-section pennant in VAR2.
    // Start from the exact captured shape on every seek, including subframes.
    const root = pose[joint], mid = pose[joint+1], end = pose[joint+2];
    const swell = 1-Math.exp(-.84*f);
    angles.set(.09*swell+.12*Math.sin(1.38*f), .12*Math.sin(.84*f), .18*Math.sin(1.1*f));
    wave.setFromEuler(angles);
    mid.quaternion.premultiply(wave);
    end.quaternion.premultiply(wave);
    const lag = Math.max(0,f-.88);
    angles.set(.17*swell+.33*Math.sin(1.42*lag), .18*Math.sin(lag), -.23*Math.sin(1.18*lag));
    end.quaternion.premultiply(wave.setFromEuler(angles));
    pin(mid,root,silk);
    pin(end,mid,fly);
  }

  for (const c of parts) {
    c.leave = 4.15+4.4*(1-c.order);
    c.arrive = 10.55+6.1*c.order;
    flight(c.leave,released);
    c.source = cellPoint(new T.Vector3(),c,released);
    const k = c.seed;
    c.spin = new T.Vector3(noise(k+1)-.5,noise(k+2)-.5,noise(k+3)-.5).normalize();
    c.radius = unit*(.28+.58*noise(k+4));
    c.drift = new T.Vector3((noise(k+5)-.5)*.95,noise(k+6)*1.15-.38,.15+.76*noise(k+7));
    c.life = 2.35+1.68*noise(k+8);
    c.heat = noise(k+9);
  }

  const matrix = new T.Matrix4(), q = new T.Quaternion(), scale = new T.Vector3();
  const tint = new T.Color(), sun = new T.Color(8.8,2.07,.21);
  const pos = new T.Vector3();
  function fragment(c,u,incoming) {
    if (u<0 || u>=1) return;
    if (incoming) {
      // Each fragment converges onto its current skinned destination, including
      // the moving cloth, instead of a stationary copy of the release pose.
      cellPoint(pos,c,bones);
      pos.addScaledVector(c.spin,.52*u).addScaledVector(c.drift,.30*u*u);
      pos.y += .17*Math.sin(Math.PI*u);
    } else {
      pos.copy(c.source).addScaledVector(c.drift,u);
      pos.y -= .38*u*u;
    }
    q.setFromAxisAngle(c.spin,u*(2+5*c.heat));
    scale.setScalar(c.radius*(1-smooth((u-.19)/.81)));
    tint.copy(c.tint).lerp(sun,(.08+.92*c.heat**2)*(.24+.76*Math.sin(u*Math.PI)));
    pieces.setMatrixAt(pieces.count,matrix.compose(pos,q,scale));
    pieces.setColorAt(pieces.count++,tint);
  }

  const lights = [];
  function glint(point,radius,strength) {
    if (strength>.01) lights.push({point, radius, strength});
  }
  let frame = -1, last = -1;
  function update(elapsed) {
    if (frame<0 || elapsed === last) return;
    last = elapsed;
    const t = Math.min(.99999,elapsed*track.fps);
    sampleRider?.(frame,t);
    const f = frame-release+t;
    if (f<0 || f>=9) sampleCloth?.(bones,frame+t);
    setOpen?.(smooth(f/1.06)*(1-.2*smooth((f-2)/4))*(1-smooth((f-7)/3.65)));
    lights.length = pieces.count = 0;
    if (f<0 || f>=17) return;
    if (f<9) {
      flight(f,bones);
      glint(origin,.24,1-smooth(f/2.2));
      const tip = track.contacts[0].point.clone().applyQuaternion(rotation).add(shift);
      glint(tip,.16,.74*(1-smooth((f-3.5)/1.6)));
    }
    if (f<4.15) {
      skin.geometry.setDrawRange(0,full);
      return;
    }
    // The body is always drawn. A prefix of the sorted cells supplies
    // both the disappearing surface and the grip-first reconstruction.
    const building = f>=9;
    let draw = bodyCount;
    let left = null, right = null;
    for (const c of parts) {
      const visible = f<c.leave || f>=c.arrive;
      if (visible) {
        draw = c.end;
        if (c.p.z < grip.z) left = c;
        else right = c;
      } else {
        fragment(c,(f-c.leave)/c.life,false);
        if (building) fragment(c,(c.arrive-f)/Math.min(3.05,c.arrive-9),true);
      }
    }
    skin.geometry.setDrawRange(0,draw);
    pieces.instanceMatrix.needsUpdate = pieces.instanceColor.needsUpdate = true;
    const edge = building ? 1-smooth((f-15.7)/1.05) : smooth((f-4.15)/.65);
    for (const c of [left,right]) {
      if (c) glint(cellPoint(new T.Vector3(),c,bones),.19,.8*edge);
    }
    if (building) {
      glint(posed(new T.Vector3(),grip,bones[joint]),.31,1-smooth(Math.abs(f-10.55)/1.65));
    }
  }

  function setFrame(clip,index) {
    frame = clip.name === track.name ? index : -1;
    last = -1;
    lights.length = pieces.count = 0;
    skin.geometry.setDrawRange(0,full);
    if (frame<0) setOpen?.(0);
    update(0);
  }
  function dispose() {
    pieces.dispose();
    pieces.geometry.dispose();
    pieces.material.dispose();
  }
  return {setFrame,update,lights,dispose};
}

// The Valaris prop lives inside the skinned mesh. Partition its faces once,
// so flight, progressive disappearance, shadows and silhouette share the
// same geometry. No duplicate object is left in the character's hand.
import * as T from 'three';

const X = new T.Vector3(1,0,0);
const grip = new T.Vector3(36,124,2).multiplyScalar(.014); // Valaris rig bind point
const smooth = x => T.MathUtils.smoothstep(x,0,1);
const clamp = x => T.MathUtils.clamp(x,0,1);
const unit = 4*.014; // Four original voxel cells at preview scale.

function noise(i) {
  const v = Math.sin(i*93.713+47.1)*43758.545;
  return v-Math.floor(v);
}

// Follow blended skin weights from the contact joint into both cloth bones.
// The prop and the hand have no shared triangles or mixed weights.
function partition(geometry, joint) {
  const {skinIndex:ids, skinWeight:weight, position, color} = geometry.attributes;
  const indices = geometry.index.array;
  const group = new Set([joint]);
  const edges = new Set();
  for (let i=0; i<ids.count; i++) {
    if (weight.getY(i)>0) edges.add(ids.getX(i)*256+ids.getY(i));
  }
  let size;
  do {
    size = group.size;
    for (const edge of edges) {
      const a = edge>>8, b = edge&255;
      if (group.has(a) || group.has(b)) { group.add(a); group.add(b); }
    }
  } while (size !== group.size);

  const cells = new Map();
  const center = new T.Vector3(), vertex = new T.Vector3();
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
    const k = [center.x,center.y,center.z].map(x=>Math.floor(x/unit)).join(',');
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
  return {parts, group, bodyCount};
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

export function createRangedProp(skin, bones, track, joint) {
  if (!track?.contacts.length || joint == null) return null;
  const split = partition(skin.geometry,joint);
  if (!split) return null;
  const {parts, group, bodyCount} = split;
  poseThrow(track,joint,group,bones.length);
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
  const rotation = new T.Quaternion(), shift = new T.Vector3();
  function flight(f) {
    rotation.setFromAxisAngle(X,.045*f);
    shift.copy(origin).sub(v.copy(origin).applyQuaternion(rotation));
    shift.x += .042*f;
    shift.y += f*(.146-.018*f);
    shift.z += f*(.56-.016*f);
  }

  for (const c of parts) {
    c.leave = 4.15+4.4*(1-c.order);
    c.arrive = 10.55+6.1*c.order;
    flight(c.leave);
    c.source = cellPoint(new T.Vector3(),c,start).applyQuaternion(rotation).add(shift);
    const k = c.seed;
    c.spin = new T.Vector3(noise(k+1)-.5,noise(k+2)-.5,noise(k+3)-.5).normalize();
    c.radius = unit*(.56+.86*noise(k+4));
    c.drift = new T.Vector3((noise(k+5)-.5)*.95,noise(k+6)*1.15-.38,.15+.76*noise(k+7));
    c.life = 2.35+1.68*noise(k+8);
    c.heat = noise(k+9);
  }

  const matrix = new T.Matrix4(), q = new T.Quaternion(), scale = new T.Vector3();
  const tint = new T.Color(), sun = new T.Color(4.8,1.74,.21);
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
    tint.copy(c.tint).lerp(sun,(.08+.92*c.heat**3)*(.24+.76*Math.sin(u*Math.PI)));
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
    const f = frame + Math.min(.99999,elapsed*track.fps);
    lights.length = pieces.count = 0;
    if (f<9) {
      flight(f);
      for (const id of group) {
        const b = bones[id];
        b.quaternion.multiplyQuaternions(rotation,start[id].quaternion);
        b.position.copy(start[id].position).applyQuaternion(rotation).add(shift);
      }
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
    frame = clip.name === track.name && index>=release && index<release+17 ? index-release : -1;
    last = -1;
    lights.length = pieces.count = 0;
    skin.geometry.setDrawRange(0,full);
    update(0);
  }
  function dispose() {
    pieces.dispose();
    pieces.geometry.dispose();
    pieces.material.dispose();
  }
  return {setFrame,update,lights,dispose};
}

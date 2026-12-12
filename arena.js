// Unity VAR2 and rigid-volume VAR3, with inverse bind already applied to every joint sample.
import * as T from 'three';
import { prepareArenaCues, createArenaEffects, loadVoxelEffects } from './arena-fx.js?v=voxel-fx-2';
import { createRangedProp } from './arena-throw.js?v=cloth-1';

export async function decodeArenaRig(raw, setupArcher = null) {
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
  const buffer = await new Response(stream).arrayBuffer();
  const data = new DataView(buffer);
  let p = 0;
  const byte = () => data.getUint8(p++);
  const short = () => { const v = data.getUint16(p, true); p += 2; return v; };
  const uint = () => { const v = data.getUint32(p, true); p += 4; return v; };
  const float = () => { const v = data.getFloat32(p, true); p += 4; return v; };
  const str = len => {
    const bytes = new Uint8Array(buffer, p, len);
    p += len;
    return new TextDecoder().decode(bytes);
  };
  const floats = count => {
    const result = new Float32Array(count);
    for (let i = 0; i < count; i++) result[i] = float();
    return result;
  };
  const format = str(4);
  if (format !== 'VAR2' && format !== 'VAR3') throw new Error('Expected an arena rig');
  const count = uint(), joints = uint(), nv = uint(), ni = uint();
  if (!count || count > 256 || !joints || joints > 255 || nv > 1e6 || ni > nv * 12)
    throw new Error('Invalid rig dimensions');

  const drivers = format === 'VAR3' ? Array.from({length:joints},byte) : null;
  if (drivers?.some(i => i >= joints)) throw new Error('Invalid volume driver');
  const pos = new Float32Array(3 * nv), normal = new Int8Array(3 * nv);
  const color = new Uint16Array(3 * nv), surface = new Uint8Array(2 * nv);
  const bones = new Uint8Array(4 * nv), weights = new Float32Array(4 * nv);
  for (let i = 0; i < nv; i++) {
    for (let j = 0; j < 3; j++) pos[i * 3 + j] = float();
    for (let j = 0; j < 3; j++) normal[i * 3 + j] = data.getInt8(p++);
    surface[2 * i] = byte();
    surface[2 * i + 1] = byte();
    for (let j = 0; j < 3; j++) color[i * 3 + j] = short();
    bones[4 * i] = byte();
    bones[4 * i + 1] = byte();
    weights[4 * i] = float();
    weights[4 * i + 1] = 1 - weights[4 * i];
    if (drivers && (weights[4*i] !== 1 || bones[4*i] >= joints || bones[4*i+1] !== 0))
      throw new Error('Invalid rigid volume');
  }
  const indices = new Uint32Array(ni);
  for (let i = 0; i < ni; i++) indices[i] = uint();
  if (drivers) {
    for (let i=0; i<ni; i+=3) {
      const id=bones[4*indices[i]];
      if (id===undefined || id!==bones[4*indices[i+1]] || id!==bones[4*indices[i+2]])
        throw new Error('Mixed joints on a voxel face');
    }
  }
  const tracks = new Map();
  for (let i = 0; i < count; i++) {
    const name = str(byte()), fps = uint(), nFrames = uint(), isLoop = !!uint();
    const peak = uint(), hits = uint(), steps = uint();
    if (!fps || !nFrames || nFrames > 4096 || peak >= nFrames || hits > nFrames || steps > nFrames * 4)
      throw new Error('Invalid arena clip ' + name);
    // VAR2 stores both frame arrays before either marker payload.
    const hitFrames = Array.from({length:hits}, uint);
    const stepFrames = Array.from({length:steps}, uint);
    if ([...hitFrames,...stepFrames].some(f => f >= nFrames))
      throw new Error('Invalid cue frame in ' + name);
    const contacts = hitFrames.map(frame => ({frame, point:new T.Vector3(float(),float(),float())}));
    const feet = stepFrames.map(frame => ({frame, point:new T.Vector3(float(),0,float()), power:float()}));
    const land = stepFrames[0] || 0;
    const travel = floats(2 * (nFrames + 1)), yaw = floats(nFrames + 1);
    const poses = floats(nFrames * joints * 7);
    let visibility = null, subdivisions = 1;
    if (drivers) {
      subdivisions=byte();
      if (subdivisions!==1 && subdivisions!==8) throw new Error('Invalid voxel sampling rate');
      visibility=new Uint8Array(buffer,p,nFrames*joints*subdivisions);
      p+=visibility.length;
      if (visibility.some(x=>x>1)) throw new Error('Invalid volume mask');
    }
    tracks.set(name, { name, visibility, subdivisions, fps, nFrames, isLoop, peak, land, travel, yaw, poses, contacts, feet });
  }
  if (p !== data.byteLength) throw new Error('Unexpected VAR2 payload length');

  const voxels = setupArcher ? null : await loadVoxelEffects();
  const propJoint = setupArcher ? null : prepareArenaCues(tracks, joints, voxels.atlas);

  // Only the solid islands share a transform. The pennant's driver IDs
  // identify its panels, each of which has its own baked motion.
  const clothJoints = new Set();
  if (drivers && propJoint!=null) {
    drivers.forEach((driver,id) => {
      if (id!==driver && (driver===propJoint+1 || driver===propJoint+2)) clothJoints.add(id);
    });
    for (let i=0;i<nv;i++) {
      if (drivers[bones[i*4]]===propJoint) bones[i*4]=propJoint;
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.BufferAttribute(pos, 3));
  geometry.setAttribute('normal', new T.BufferAttribute(normal, 3));
  geometry.setAttribute('color', new T.BufferAttribute(color, 3, true));
  geometry.setAttribute('surface', new T.BufferAttribute(surface, 2, true));
  geometry.setAttribute('skinIndex', new T.BufferAttribute(bones, 4));
  geometry.setAttribute('skinWeight', new T.BufferAttribute(weights, 4));
  geometry.setIndex(new T.BufferAttribute(indices, 1));
  const material = new T.MeshStandardMaterial({ vertexColors: true, color: 0xd4d1cb, envMapIntensity: .38 });
  material.onBeforeCompile = shader => {
    shader.vertexShader = 'attribute vec2 surface; varying vec2 pbr;\n' + shader.vertexShader
      .replace('#include <begin_vertex>', '#include <begin_vertex>\npbr = surface;');
    shader.fragmentShader = 'varying vec2 pbr;\n' + shader.fragmentShader
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = pbr.x;')
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = max(.23, 1. - pbr.y);');
  };
  const skin = new T.SkinnedMesh(geometry, material);
  skin.castShadow = skin.receiveShadow = true;
  skin.frustumCulled = false;
  const links = Array.from({length: joints}, () => new T.Bone());
  skin.add(...links);
  skin.bind(new T.Skeleton(links));
  // The web studio presents +Z as front and -X as anatomical right.
  const root = new T.Group();
  // The archer is already authored in this space, like the duel.
  root.scale.x = setupArcher ? 1 : -1;
  root.add(skin);

  const smooth = t => T.MathUtils.smoothstep(t, 0, 1);
  const up = new T.Vector3(0, 1, 0);
  function motion(track, frame, heading) {
    const { name, peak, land, travel, yaw, nFrames } = track;
    let x = travel[frame * 2], z = travel[frame * 2 + 1];
    let angle = T.MathUtils.degToRad(yaw[frame]);
    if (!setupArcher && name.startsWith('bound_') && land > peak) {
      // Solo preview uses the standard mounted duel distance at stage scale .88.
      const endX = travel[nFrames * 2], endZ = travel[nFrames * 2 + 1];
      const target = Math.atan2(-endX, 2.72 / .88 - endZ);
      const off = 2 * peak - land;
      angle = target * smooth((frame - off) / (land - off));
      const brake = smooth((frame - peak) / (land - peak));
      const dx = x - endX, dz = z - endZ;
      x += brake * ((Math.cos(target) - 1) * dx + Math.sin(target) * dz);
      z += brake * ((Math.cos(target) - 1) * dz - Math.sin(target) * dx);
    }
    // Carry the same handedness through each root offset and accumulated yaw.
    const sign = root.scale.x;
    const offset = new T.Vector3(sign * x, 0, z).applyAxisAngle(up, sign * heading);
    return {offset, heading: heading + angle};
  }

  const prop = createRangedProp(skin, links, tracks.get('attack_ranged'), propJoint, drivers, clothJoints);
  let active = null, frameIndex = 0, activeOrigin = null;
  function volumes(track, frame, elapsed) {
    if (!track?.visibility) return;
    const sample = Math.min(track.subdivisions-1, Math.floor(Math.max(0,elapsed)*track.fps*track.subdivisions));
    const offset = (frame*track.subdivisions+sample)*joints;
    // The web dissolve uses drawRange. Applying the Unity island mask as
    // well would remove whole panels while fragments are still attached.
    for (let i=0;i<joints;i++) {
      links[i].scale.setScalar(prop && clothJoints.has(i) ? 1 : track.visibility[offset+i]);
    }
  }
  skin.userData.drivers=drivers;
  const archer = setupArcher ? await setupArcher(tracks, links, skin) : null;
  const effects = archer ? null : createArenaEffects(motion, prop, voxels);
  if (effects) root.add(effects.mesh);

  const tmp = new T.Vector3(), q = new T.Quaternion();
  function pose(track, frame, origin, fraction = 0) {
    const {poses} = track;
    let k = frame * joints * 7;
    for (const bone of links) {
      bone.position.fromArray(poses, k);
      bone.quaternion.fromArray(poses, k + 3);
      if (fraction && frame + 1 < track.nFrames) {
        const next = k + joints * 7;
        bone.position.lerp(tmp.fromArray(poses, next), fraction);
        bone.quaternion.slerp(q.fromArray(poses, next + 3), fraction);
      }
      k += 7;
    }
    volumes(track, frame, fraction / track.fps);
    const sample = motion(track, frame, origin?.heading || 0);
    skin.rotation.y = sample.heading;
    if (archer) {
      // The stage owns the whole-frame root. Add only the remaining
      // subframe displacement in the local coordinates of the root.
      if (fraction) {
        const next = motion(track, frame + 1, origin?.heading || 0);
        skin.rotation.y = T.MathUtils.lerp(sample.heading, next.heading, fraction);
        skin.position.copy(next.offset).sub(sample.offset).multiplyScalar(fraction);
        skin.position.x *= root.scale.x;
      } else skin.position.set(0, 0, 0);
      archer.pose(track, frame + fraction);
    }
    return origin ? sample.offset.add(origin.position) : sample.offset;
  }

  function show(track, frame, origin = null) {
    active=track; frameIndex=frame; activeOrigin=origin;
    const position = pose(track, frame, origin);
    prop?.setFrame(track, frame);
    effects?.setFrame(track, frame, origin, position);
    return position;
  }

  function updateEffects(elapsed, enabled = true) {
    if (archer) {
      if (!active) return;
      const fraction = T.MathUtils.clamp(elapsed * active.fps, 0, .999999);
      pose(active, frameIndex, activeOrigin, fraction);
      archer.effects(active, frameIndex + fraction, enabled);
      return;
    }
    prop?.update(elapsed);
    if (active?.subdivisions>1) volumes(active,frameIndex,elapsed);
    effects.update(elapsed);
  }

  // Each repetition has a persistent origin so random seeks and normal playback match.
  function timeline(defs) {
    const extents = new T.Box3();
    let position = new T.Vector3(), heading = 0, totalSec = 0, totalFrames = 0;
    let height = 0, radius = 0, previous = null;
    const steps = defs.map((def, index) => {
      const clip = tracks.get(def.clipName);
      if (!clip) throw new Error('Missing arena clip ' + def.clipName);
      const size = bounds(clip);
      height = Math.max(height, size.height);
      radius = Math.max(radius, size.radius);
      const origins = [];
      for (let r = 0; r < def.loops; r++) {
        const origin = {position, heading, previous};
        origins.push(origin);
        previous = {track:clip, origin};
        for (let i = 0; i < clip.nFrames; i++) {
          extents.expandByPoint(motion(clip, i, heading).offset.add(position));
        }
        const end = motion(clip, clip.nFrames, heading);
        position = end.offset.add(position);
        heading = end.heading;
        extents.expandByPoint(position);
      }
      const startFrame = totalFrames;
      const frameCount = def.loops * clip.nFrames;
      totalFrames += frameCount;
      totalSec += frameCount / clip.fps;
      return {...def, index, clip, origins, startFrame, frameCount, cycleLen: clip.nFrames};
    });
    const mid = extents.getCenter(new T.Vector3());
    for (const step of steps) for (const origin of step.origins) origin.position.sub(mid);
    const floorScale = Math.max(1, (mid.distanceTo(extents.max) + 2.8) / 7.2);
    // Leave space for the step bar and the orbit controls below the hooves.
    radius = Math.max(radius, height * .76);
    const last = steps[steps.length - 1].clip;
    totalSec += Math.max(0, .36 - 1 / last.fps);
    const reach = steps.some(step => step.clip.hasStrike);
    if (archer) return {steps, totalFrames, totalSec, floorScale,
      bounds: {center: new T.Vector3(0, .97, reach ? 1.09 : 0), height, radius}};
    const ranged = steps.some(step => step.clip.name === 'attack_ranged');
    return {steps, totalFrames, totalSec, floorScale,
      bounds: {center: new T.Vector3(0, height * .33, ranged ? 1.5 : reach ? .42 : 0), height, radius}};
  }
  // Sample the moving silhouette once per clip so high poses fit the camera.
  function bounds(track) {
    if (track.bounds) return track.bounds;
    if (archer) {
      const high = track.name === 'skill' || track.name === 'victory' || track.name.startsWith('bound_');
      const center = new T.Vector3(0, high ? 1.02 : .90, track.hasStrike ? (track.name === 'attack_ranged' ? 1.15 : .97) : .04);
      return track.bounds = {center, height: 1.87, radius: track.hasStrike ? 1.67 : high ? 1.46 : 1.27};
    }
    const box = new T.Box3(), v = new T.Vector3();
    for (let f = 0; f < track.nFrames; f += 2) {
      pose(track, f);
      root.updateMatrixWorld(true);
      for (let j = 0; j < nv; j += 157) {
        skin.getVertexPosition(j, v);
        box.expandByPoint(v.applyMatrix4(skin.matrixWorld));
      }
    }
    const size = box.getSize(new T.Vector3());
    const center = box.getCenter(new T.Vector3());
    center.x = center.z = 0;
    let radius = Math.max(1.86, size.y * .71, Math.hypot(size.x, size.z) * .5);
    // Include the contact area even with effects off, so the toggle never
    // reframes the preview. Keep low impacts above the playback controls.
    if (track.hasStrike) {
      const ranged = track.name === 'attack_ranged';
      center.set(-.2, size.y * .35, ranged ? 1.83 : .78);
      radius = Math.max(radius, ranged ? 3.92 : 3.2);
    }
    return track.bounds = { center, height: size.y, radius };
  }

  function dispose() {
    prop?.dispose();
    effects?.dispose();
    archer?.dispose();
    skin.skeleton.dispose();
    geometry.dispose();
    material.dispose();
  }
  return { tracks, root, show, bounds, timeline, updateEffects, dispose };
}

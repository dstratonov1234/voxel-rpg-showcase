// VAR3 inverse-bind transforms. These two anchors are P(-1,1,142) from
// space.py and P(0,0,145) from art.py, in the archer's local metre space.
import {Vector3, Quaternion, MathUtils} from 'three';
const vec=(...v)=>new Vector3(...v), quat=()=>new Quaternion();
const waist=vec(-.007,.9975,-.007);
const rear=vec(0,1.0185,0),tip=vec(0,1.0185,.735);
const y=vec(0,1,0),z=vec(0,0,1);
const rad=Math.PI/180;
const apply=(pose,point)=>point.clone().applyQuaternion(pose.quaternion).add(pose.position);
const swing=(pose,pivot,q)=>{
  pose.position.sub(pivot).applyQuaternion(q).add(pivot);
  pose.quaternion.premultiply(q);
};
function atFrame(track,names,name,f){
  const index=names.indexOf(name);
  if(index<0)throw Error('Missing '+name);
  const i=(f*names.length+index)*7;
  return {position:vec().fromArray(track.poses,i),quaternion:quat().fromArray(track.poses,i+3).normalize()};
}

// Aim the rigid upper body as a unit. The origin moves with this rotation,
// so solve for the ray from the rotated pose, not from the old tip.
export function planFlight(beat,flight,names,location,target,stop,arc){
  const {start,end}=flight,span=end-start;
  const base=location(beat,start);
  const to=target.clone().sub(base.p).applyAxisAngle(y,-base.yaw*rad);
  const pivot=apply(atFrame(beat.track,names,'Doublet',start),waist);
  const pose=atFrame(beat.track,names,'Flight',start);
  const origin=apply(pose,tip);
  if(origin.distanceTo(vec(...flight.points[0]))>1e-4)
    throw Error('Flight marker differs from the VAR3 rig for '+beat.name);
  const axis=z.clone().applyQuaternion(pose.quaternion);
  const rel=origin.sub(pivot),goal=to.clone().sub(pivot);
  goal.y+=4*arc;
  // |rel + axis * distance| = |goal|. The shortest swing transports
  // roll too, so all voxel vertices agree at ownership transfer.
  const dot=rel.dot(axis);
  const distance=Math.sqrt(dot*dot+goal.lengthSq()-rel.lengthSq())-dot;
  if(!(distance>0))throw Error('Invalid flight length for '+beat.name);
  const aim=quat().setFromUnitVectors(rel.addScaledVector(axis,distance).normalize(),goal.normalize());
  swing(pose,pivot,aim);
  const from=apply(pose,tip);
  const delta=to.sub(from);
  axis.applyQuaternion(aim);

  function sample(f){
    const t=(f-start)/span;
    // Accelerate during the first authored interval. The end stays on
    // the exact contact marker, including between 30 Hz pose samples.
    const ramp=1/span;
    const u=(t<ramp?t*t/(2*ramp):t-ramp/2)/(1-ramp/2);
    const point=from.clone().addScaledVector(delta,u);
    point.y+=4*arc*u*(1-u);
    const tangent=delta.clone();
    tangent.y+=4*arc*(1-2*u);
    const rotation=quat().setFromUnitVectors(axis,tangent.normalize()).multiply(pose.quaternion);
    // From the frozen launch frame back to the current actor's local frame.
    const live=location(beat,f);
    point.applyAxisAngle(y,base.yaw*rad).add(base.p).sub(live.p).applyAxisAngle(y,-live.yaw*rad);
    rotation.premultiply(quat().setFromAxisAngle(y,(base.yaw-live.yaw)*rad));
    return {point,rotation};
  }
  flight.aim=aim;
  flight.sample=sample;
  flight.end=stop;
  // The gallery VFX samples uniformly in time. Oversample the same path
  // to include the curved motion and the first few subframes of release.
  flight.points=Array.from({length:8*(stop-start)+1},(_,i)=>sample(start+i/8).point.toArray());
}

function aimAt(f,shots,frames){
  const first=shots[0],last=shots.at(-1);
  const ease=MathUtils.smoothstep;
  if(f<=first.start){
    return quat().slerp(first.aim,ease(f,Math.max(0,first.start-15),first.start-2));
  }
  for(let i=1;i<shots.length;i++){
    const a=shots[i-1],b=shots[i];
    if(f<=b.start)return a.aim.clone().slerp(b.aim,ease(f,a.start+2,b.start-2));
  }
  return last.aim.clone().slerp(quat(),ease(f,last.start+2,Math.min(last.start+14,frames-1)));
}

// Part names, not numerical IDs. The sleeves keep their visible fold
// variants and neither the pelvis nor the planted feet receive the aim.
const upper=/^(Doublet|Fastenings|Cowl|Throat|Nape|Hood|Portrait|Skullcap|Rivets|Fringe|LidsOpen|LidsRest|GloveGather|Bow|Flight|Thread_\d+|Mantle\.[LR]|(?:Roll|Sleeve|Elbow|Forearm|Bracer|Wrist|Glove|Grip|Cuff)_[LR](?:_Fold|_Tuck)?)$/;
export function flightPlayer(names,bones){
  const torso=bones[names.indexOf('Doublet')],arrow=bones[names.indexOf('Flight')];
  const threads=bones.filter((_,i)=>names[i].startsWith('Thread_'));
  const parts=bones.filter((_,i)=>upper.test(names[i]));
  return (b,f)=>{
    const shots=b.fx.flights;
    if(!shots.length)return;
    const pivot=apply(torso,waist),aim=aimAt(f,shots,b.track.nFrames);
    for(const bone of parts)swing(bone,pivot,aim);
    for(const shot of shots){
      if(f<shot.start)break;
      if(f>=shot.end){
        if(f<shot.end+1)arrow.scale.setScalar(0);
        continue;
      }
      const {point,rotation}=shot.sample(f);
      arrow.scale.setScalar(1);
      arrow.quaternion.copy(rotation);
      arrow.position.copy(point).sub(tip.clone().applyQuaternion(rotation));
      break;
    }
    // The baked mask holds each shape for a whole 30 Hz frame. Select
    // the closest existing rigid form at film subframes so it follows the
    // visible prop, including during the slowed-down review.
    if(arrow.scale.x&&shots.some(s=>f>=s.start-12&&f<=s.start+2)){
      const anchor=apply(threads[0],rear);
      const depth=apply(arrow,rear).sub(anchor).dot(z.clone().applyQuaternion(threads[0].quaternion));
      const active=Math.round((threads.length-1)*MathUtils.clamp((depth-.164)/.356,0,1));
      threads.forEach((bone,i)=>bone.scale.setScalar(i===active?1:0));
    }
  };
}

// Test the actual renderer pose and masks on both sides of every cutover,
// including the ranged clip whose VAR3 visibility ends at the game marker.
export function checkReleases(actor,display){
  const skin=actor.rig.root.children.find(o=>o.isSkinnedMesh);
  const arrow=skin.skeleton.bones[actor.report.bones.indexOf('Flight')];
  const checks=[];
  for(const b of actor.entries)for(const shot of b.fx.flights){
    const {start,end,points}=shot;
    function read(f,visible=true){
      const s=actor.sample(b.at(f));
      display(s);
      if(s.b!==b||Boolean(arrow.scale.x)!==visible)throw Error('Flight visibility at '+b.name+' '+f);
      return {tail:rear.clone().applyMatrix4(arrow.matrixWorld),
        head:tip.clone().applyMatrix4(arrow.matrixWorld),q:arrow.quaternion.clone()};
    }
    const before=read(start-1e-5),after=read(start+1e-5);
    const head=before.head.distanceTo(after.head),tail=before.tail.distanceTo(after.tail);
    const angle=before.q.normalize().angleTo(after.q.normalize());
    const initial=read(start+.025).head.sub(before.head);
    const tangent=initial.angleTo(before.head.clone().sub(before.tail));
    let drift=0;
    for(let i=0;i<points.length-1;i++){
      const f=start+(end-start)*i/(points.length-1);
      const {head}=read(f);
      drift=Math.max(drift,head.distanceTo(actor.rig.root.localToWorld(vec(...points[i]))));
    }
    read(end+.001,false);
    if(!(Math.max(head,tail,drift)<.00001&&angle<.0001&&tangent<.005))
      throw Error('Discontinuous release for '+b.name+' at '+start);
    checks.push({clip:b.name,frame:start,tipMM:head*1000,rearMM:tail*1000,
      rollAndSwingDeg:angle/rad,departureDeg:tangent/rad,trailMM:drift*1000});
  }
  if(checks.length!==7)throw Error('Missing duel releases');
  return checks;
}

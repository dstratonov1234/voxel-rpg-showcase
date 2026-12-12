/* Valaris archer. Motion samples and event times are in frames, distances in
 * metres. All effects are closed coloured cells with real depth. Sampling a
 * single instant has no dependency on elapsed time or the previous clip. */
import {loadVoxelEffects,buildVoxelBatch} from './arena-fx.js';

const TAU = 2 * Math.PI;
const clamp = (x, lo=0, hi=1) => Math.min(hi, Math.max(lo,x));
const mix = (a,b,t) => a+(b-a)*t;
function hash(seed) {
  let k=Math.imul(seed^0x73ae2505,0x9e3779b9);
  k=Math.imul(k^(k>>>16),0x85ebca6b);
  return ((k^(k>>>13))>>>0)/4294967296;
}
function interpolate(points, index) {
  const f=clamp(index,0,points.length-1), i=Math.floor(f);
  const a=points[i], b=points[i+1] || a, t=f-i;
  return [mix(a[0],b[0],t),mix(a[1],b[1],t),mix(a[2]||0,b[2]||0,t)];
}

// Carry a sample from the source pose through its root transform, then back
// into the live actor. A planted footprint stays at its point of emission.
function spaceAt(clip, frame, travel) {
  const path=clip.path;
  const active=travel && path?.length;
  const live=active ? interpolate(path,frame) : [0,0,0];
  const angle=live[2]*TAU/360, c=Math.cos(angle),s=Math.sin(angle);
  return (sample, [x,y,z], vector=false) => {
    if (!active || sample===frame) return [x,y,z];
    const [u,v,deg]=interpolate(path,sample);
    const a=deg*TAU/360, ca=Math.cos(a),sa=Math.sin(a);
    const dx=ca*x+sa*z+(vector?0:u-live[0]);
    const dz=ca*z-sa*x+(vector?0:v-live[1]);
    return [c*dx-s*dz,y,s*dx+c*dz];
  };
}

// The leading edge has a white-hot centre. Its coloured edges cool through
// bronze, jade or amethyst and separate into tiny drifting sparks.
const hues={
  amber:[0x9b3823,0xd96524,0xff9d38,0xffcd68,0xffe4a8,0xfffae1],
  jade:[0x1e5651,0x258880,0x36cdb1,0x77f6cb,0xc0ffe0,0xf5fff0],
  solar:[0x5c387a,0x8662c8,0x9883fe,0xaab7ff,0xcee9ff,0xf3faff],
  gold:[0xd84414,0xff6721,0xffac20,0xffd957,0xffeb93,0xfffee2]
};
function filaments(T, root) {
  const limit=2600;
  const geometry=new T.BoxGeometry(1,1,1);
  const normal=geometry.getAttribute('normal');
  const shades=new Float32Array(3*normal.count);
  for (let i=0;i<normal.count;i++) {
    const k=.80+.19*normal.getY(i)+.09*Math.abs(normal.getZ(i));
    shades.fill(k,3*i,3*i+3);
  }
  geometry.setAttribute('color',new T.BufferAttribute(shades,3));
  const mesh=new T.InstancedMesh(geometry,new T.MeshBasicMaterial({vertexColors:true}),limit);
  mesh.name='VFX • Wake';
  mesh.frustumCulled=false;
  mesh.userData.isVfx=true;
  mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  mesh.count=0;
  root.add(mesh);
  const mat=new T.Matrix4(), seen=new Set();
  const ramps=Object.fromEntries(Object.entries(hues).map(([key,stops])=>
    [key,stops.map((rgb,k)=>new T.Color(rgb).multiplyScalar([.55,.85,1.42,2.35,3.3,4.7][k]))]));
  function dot(x,y,z,pitch,ramp,heat) {
    if (mesh.count>=limit || y<pitch*.5) return;
    const i=Math.round(x/pitch),j=Math.round(y/pitch),k=Math.round(z/pitch);
    const key=i*16777216+j*4096+k;
    if (seen.has(key)) return;
    seen.add(key);
    mat.makeScale(pitch,pitch,pitch).setPosition(i*pitch,j*pitch,k*pitch);
    mesh.setMatrixAt(mesh.count,mat);
    mesh.setColorAt(mesh.count++,ramp[clamp(Math.round(heat),0,5)]);
  }
  function wake(name,clip,flight,frame,space,outfit,index) {
    const {start,end,points}=flight;
    if (!points?.length || !(end>start) || frame<start) return;
    const charged=name==='crit' || name==='skill';
    const pitch=charged ? .008 : .0065;
    const life=clip.fps*(charged ? .148 : .088);
    if (frame>=end+life) return;
    const ramp=ramps[name==='skill'?'solar':name==='crit'?'gold':outfit==='explorer'?'jade':'amber'];
    const first=Math.max(start,frame-life),last=Math.min(frame,end);
    if (last<=first) return;
    const at=t=>space(t,interpolate(points,(t-start)*(points.length-1)/(end-start)));
    const p=at(first),q=at(last);
    const dx=q[0]-p[0],dy=q[1]-p[1],dz=q[2]-p[2];
    const length=Math.hypot(dx,dy,dz);
    if (length<2*pitch) return;
    const stepCount=Math.ceil(length/(.56*pitch));
    const axis = new T.Vector3(dx,dy,dz).normalize();
    const right = new T.Vector3(0,1,0).cross(axis);
    if (right.lengthSq()<1.e-5) right.set(1,0,0);
    right.normalize();
    const top = new T.Vector3().crossVectors(axis,right);
    const bands=charged?3:2;
    const seed=271*index + (start|0)*97;
    // Split wisps wind around the true sampled path, leaving the centre free
    // for the animated prop. Erosion is attached to the distance travelled.
    for(let i=stepCount;i>=0;i--) {
      const t=mix(first,last,i/stepCount);
      const age=(frame-t)/life, travel=(t-start)/(end-start);
      const [x,y,z]=at(t);
      const station=Math.floor(110*travel);
      for (let b=0;b<bands;b++) {
        const key=seed+b*503+station;
        const noise=hash(key);
        if (age>.61+.38*noise || (age>.22 && hash(key+790)<age*.28)) continue;
        const phase=b*TAU/bands+index*1.76+travel*(charged?10.4:3.1)+age*1.75;
        const radius=(charged ? .014 : .008)+age*(charged ? .058 : .027)*(.8+.25*Math.sin(phase*1.7));
        const a=radius*Math.cos(phase),h=radius*Math.sin(phase);
        const px=x+a*right.x+h*top.x, py=y+a*right.y+h*top.y-.025*age*age;
        const pz=z+a*right.z+h*top.z;
        const light=4.5-4.1*age-.8*b+.49*noise;
        dot(px,py,pz,pitch,ramp,light);
        if (charged && b===0 && age<.55) {
          dot(px+pitch*top.x,py+pitch*top.y,pz+pitch*top.z,pitch,ramp,light-.84);
        }
        if (noise>.845 && age>.22) {
          const d=1.4+age*2*hash(key+12);
          dot(x+d*(px-x),y+d*(py-y),z+d*(pz-z),pitch,ramp,light-.58);
        }
      }
    }
  }

  // Each night-sky skill has its own volume and clock. The stars fall in
  // several staggered planes around the arrival, with shorter silver cores.
  function rain([x,y,z],t) {
    if (t<0 || t>=1) return;
    const ink=ramps.solar, step=.008;
    for (let i=0;i<16;i++) {
      const seed=47+31*i;
      const u=(t-.38*hash(seed))/(.39+.21*hash(seed+1));
      if (u<=0 || u>=1) continue;
      const phase=2.4*i, r=.07+.27*hash(seed+2);
      const ax=x+r*Math.cos(phase),az=z+r*Math.sin(phase);
      const start=.22+.185*hash(seed+3), span=start+.17+hash(seed+4)*.24;
      const reach=span*u*(.66+.34*u);
      const dx=.078*Math.sin(phase),dz=.11*Math.cos(phase);
      const tail=Math.min(reach,(.076+.17*hash(seed+5))*Math.sin(Math.PI*u));
      const count=Math.ceil(tail/(.6*step));
      for(let j=0;j<=count;j++){
        const f=j/count,d=reach-f*tail;
        const a=ax+dx*d,b=y+start-d,c=az+dz*d;
        dot(a,b,c,step,ink,5-3.35*f-u*1.42);
        if(f<.21 && u<.71 && i%3===0){
          dot(a+step,b,c,step,ink,3.75-u);
          dot(a,b,c-step,step,ink,3.85-u);
        }
      }
      if (i%2 && u>.31 && u<.66) {
        // A four-tipped glint in a different plane for each stellar shard.
        const k=Math.sin(Math.PI*(u-.31)/.35);
        const a=ax+dx*reach,b=y+start-reach,c=az+dz*reach;
        for (let j=-5;j<=5;j++){
          const off=j*k*step;
          dot(a+off*Math.cos(phase),b,c+off*Math.sin(phase),step,ink,5-.83*Math.abs(j));
          dot(a,b+off*.81,c,step,ink,4.7-.76*Math.abs(j));
        }
      }
    }
  }

  // Facets of a tilted solar corona drift apart, leaving a dark central gap.
  // Broken spokes in front and behind the solar column retain depth on orbit.
  function eclipse([x,y,z],t) {
    if (t<0 || t>=1) return;
    const ink=ramps.gold, step=.008;
    const r=.067+.282*(1-(1-t)**4);
    for (let i=0;i<19;i++) {
      const seed=i*327+5;
      const life=.40+.55*hash(seed);
      const u=t/life;
      if (u>=1) continue;
      const base=i*TAU/19+.48*t;
      const offset=r*(.83+.31*hash(seed+1));
      const length=(.024+.145*hash(seed+2))*(1-u*u);
      const sway=.14*Math.sin(3*base+.42)+.125*(hash(seed+5)-.5);
      const w=1-u;
      for(let j=-3;j<=3;j++){
        const a=base+j*.035*w;
        for(let k=0;k<length*(1-Math.abs(j)*.285);k+=step*.77) {
          const d=offset+k, h=k/(length+.0001);
          if(Math.abs(j)>1 && hash(seed+Math.round(83*k))<.61*u) continue;
          const b=a+.16*h;
          const aa=d*Math.cos(b),bb=d*Math.sin(b);
          dot(x+.81*aa-.55*sway, y+bb-.16*t*t, z+.55*aa+.81*sway,step,ink,
            5-3.4*u-1.9*h-.56*Math.abs(j));
        }
      }
    }
  }
  return {
    rain, eclipse,
    begin(){ mesh.count=0; seen.clear(); },
    wake,
    dispose(){root.remove(mesh);geometry.dispose();mesh.material.dispose();mesh.dispose();},
    finish(){
      mesh.visible=mesh.count>0;
      if (mesh.count) {
        for (const a of [mesh.instanceMatrix,mesh.instanceColor]) {
          a.clearUpdateRanges();
          a.addUpdateRange(0,mesh.count*a.itemSize);
          a.needsUpdate=true;
        }
      }
    }
  };
}

// The Arena VFX1 atlas drives each beat. Amplitudes are in human scale.
const profiles={
  approach_attack:    [['charge',.61]],
  attack_1:           [['thrust',.62]],
  attack_2_followup:  [['lift',.66]],
  attack_3_combo:     [['jab',.55],['reverse',.63],['finish',.77]],
  attack_heavy_smash: [['smash',.83]],
  attack_ranged:      [['counter',.59]],
  skill:              [['counter',.71]],
  crit:               [['solar',.70]],
  dodge_to_counter:   [['counter',.72]],
  guard_clang:        [['guard',.78]],
  parry_deflect:      [['deflect',.71]],
  parry_counter:      [['deflect',.63],['riposte',.78]],
  clash_recoil:       [['clash',.76]],
  hurt_light:         [['hurt',.60]],
  hurt_heavy_break:   [['break',.87]]
};
const reactive = new Set(['guard','deflect','clash','hurt','break']);
const forward=[0,0,1];
const airDirection=[-.51,.025,-.86];
const stepPower = (name,strength) => {
  if (/^idle|^turn|ready_close/.test(name)) return 0;
  const multiplier=name.startsWith('bound_') ? .84 :
    name==='approach_stop'||name==='retreat_backstep' ? .74 : .58;
  return multiplier*Math.sqrt(clamp(strength,.08,1.6));
};
function makeContacts(name,clip) {
  const rows=profiles[name] || [['thrust',.6]];
  return (clip.contacts||[]).map((frame,i)=>{
    const [type,power]=rows[Math.min(i,rows.length-1)];
    let point=clip.hits?.[i];
    // A launch or wind-up is never itself a target flash.
    const flight=reactive.has(type) ? null : clip.flights?.find(f=>f.end===frame);
    let direction=forward;
    if(flight && flight.points?.length>1){
      const p=flight.points;
      const position=p[p.length-1], before=p[p.length-2];
      direction=position.map((v,k)=>v-before[k]);
      if(!point) point=position;
    }
    return {frame,type,power,point,direction};
  }).filter(c=>c.point?.length===3).sort((a,b)=>a.frame-b.frame);
}

export async function createVFX(THREE,actorRoot) {
  const fx=await loadVoxelEffects(), batch=buildVoxelBatch(fx);
  const halo=batch.mesh;
  halo.name='VFX • Arena';
  actorRoot.add(halo);
  const trail=filaments(THREE,actorRoot);
  const cache=new WeakMap();
  const vec=(xyz)=>new THREE.Vector3(...xyz);
  function update(name,clip,frame,enabled=true,loadout='valaris',hasTravel=true) {
    trail.begin();
    halo.visible=Boolean(enabled);
    if(!enabled || !clip || frame<0 || (!clip.loop && frame>=clip.frames)){
      batch.flush();
      trail.finish();
      return;
    }
    if(clip.loop && clip.frames>0) frame=frame%clip.frames;
    const fps=clip.fps || 30;
    const space=spaceAt(clip,frame,hasTravel);
    const axisAt=(at,dir)=>{
      const v=vec(space(at,dir,true));
      return v.lengthSq()>1.e-8 ? v.normalize() : vec(forward);
    };
    // Age is entirely marker-driven. Limit each flare to its own beat
    // and leave a quiet frame before the next contact and the clip exit.
    function emit(type,at,position,power,axis=forward,until=clip.frames) {
      if(frame<at || power<=.03) return;
      const life=fx.atlas.get(type).duration*fps;
      const duration=clip.loop ? life : Math.min(life,until-at);
      if(duration<=0 || frame>=at+duration) return;
      const u=(frame-at)/duration;
      const origin=space(at,position);
      if (at<0 && hasTravel && clip.path?.length) {
        const finish=clip.path[clip.path.length-1];
        origin[0]-=finish[0];
        origin[2]-=finish[1];
      }
      batch.add(type,vec(origin),axisAt(at,axis),u,power);
    }
    const steps=clip.steps||[];
    const jump=name==='bound_left'||name==='bound_right';
    let landed=false;
    for (let i=0;i<steps.length;i++) {
      const sample=clip.cues?.[i];
      if(!sample) continue;
      const [x,z,strength=1]=sample, start=steps[i];
      const scale=stepPower(name,strength);
      if(scale<.1) continue;
      const landing=jump && start>clip.peak && !landed;
      if(landing) landed=true;
      const type=landing?'land':'hoof';
      const power=scale*(landing ? .82 : jump ? .57 : 1);
      // The atlas curls dust behind the foot. Follow the authored heading
      // for lateral landings and backsteps, including in-place previews.
      const [dx,dz]=clip.travel || [0,0], distance=Math.hypot(dx,dz);
      const side=x<0?-.32:.32;
      const axis=distance>.01 ? [dx+side*dz,0,dz-side*dx] : [side,0,1];
      emit(type,start,[x,0,z],power,axis);
      if(clip.loop) emit(type,start-clip.frames,[x,0,z],power,axis);
    }
    if(name==='dodge_evade') {
      emit('miss',clip.peak,[.09,1.43,.19],.73,airDirection);
    }
    const bare=loadout==='bare';
    if(!bare) {
      for(const [i,f] of (clip.flights||[]).entries()){
        trail.wake(name,clip,f,frame,space,loadout,i);
      }
    }
    if(!cache.has(clip)) cache.set(clip,makeContacts(name,clip));
    const contacts=cache.get(clip);
    for (let i=0;i<contacts.length;i++){
      const {frame:at,type,power,point,direction}=contacts[i];
      if(bare && !reactive.has(type)) continue;
      if(frame<at) break;
      const next=contacts.slice(i+1).find(c=>c.frame>at);
      const until=next ? Math.max(at+1,next.frame-1) : clip.frames;
      emit(type,at,point,power,direction,until);
      const phase=(frame-at)/Math.min(.64*fps,until-at);
      if (name==='skill') trail.rain(space(at,point),phase);
      if (name==='crit') trail.eclipse(space(at,point),phase);
      if(type==='smash') {
        // A fractured vertical spine outlasts the initial red burst.
        emit('thunder',at,point,.47,forward,until);
        if (point[1]<.61) emit('ground',at,[point[0],0,point[2]],.66,forward,until);
      }
    }
    batch.flush();
    trail.finish();
  }
  update.dispose=()=>{
    actorRoot.remove(halo);
    batch.dispose();
    trail.dispose();
  };
  return update;
}

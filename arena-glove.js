// The Valaris VAR2 glove is one rigid island. Preserve its existing leather
// and cuff, flatten the palm and unfold the digits from inside the fist.
// Coordinates below are in sculpt cells relative to Hand.Near's bind pivot.
import * as T from 'three';

export function createGlovePose(skin, joint) {
  const {position, skinIndex} = skin.geometry.attributes;
  const hand = skin.skeleton.bones[joint-1];
  const cell = .014;
  let first = -1, last = -1;
  for (let i=0; i<skinIndex.count; i++) {
    if (skinIndex.getX(i)!==joint-1) continue;
    if (first<0) first=i;
    if (last>=0 && last+1!==i) return () => {};
    last=i;
  }
  if (!hand || first<0) return () => {};
  const start = first*3;
  const rest = position.array.slice(start,(last+1)*3);
  const squash = new Float32Array(rest.length/3);
  for (let i=0; i<rest.length; i+=3) {
    const x = rest[i]/cell-36, y = rest[i+1]/cell-124, z = rest[i+2]/cell-2;
    // An affine change keeps every merged voxel face planar. The wrist
    // centre (-4,4,-5) stays on the fixed plane at the edge of the cuff.
    squash[i/3] = -.46*cell*(x+.65*y-.28*z);
  }

  const material = new T.MeshStandardMaterial({color:skin.material.color, roughness:.8, envMapIntensity:.38});
  const fingers = new T.InstancedMesh(new T.BoxGeometry(),material,14);
  fingers.name = 'Valaris glove';
  fingers.visible = fingers.frustumCulled = false;
  fingers.castShadow = fingers.receiveShadow = true;
  fingers.instanceMatrix.setUsage(T.DynamicDrawUsage);
  fingers.position.set(36,124,2).multiplyScalar(cell);
  hand.add(fingers);
  function dispose() {
    skin.geometry.removeEventListener('dispose',dispose);
    hand.remove(fingers);
    fingers.dispose();
    fingers.geometry.dispose();
    material.dispose();
  }
  skin.geometry.addEventListener('dispose',dispose);

  const light = new T.Color(.144,.063,.041), dark = new T.Color(.087,.036,.026);
  for (let i=0; i<fingers.count; i++) fingers.setColorAt(i,i%3===1 ? dark : light);
  const a = new T.Vector3(), b = new T.Vector3(), dir = new T.Vector3();
  const block = new T.Object3D();
  const forward = new T.Vector3(0,0,1);
  const lengths = [7.4,9.2,10.05,9.6];
  let k, prev = 0;
  // Slanted rows follow the diagonal knuckle seam of the original sculpt.
  function point(out,x,length,across) {
    return out.set(x,-.8*length+.6*across,.6*length+.8*across);
  }
  function segment(x,length,across,width) {
    point(b,x,length,across);
    dir.subVectors(b,a);
    block.position.lerpVectors(a,b,.5);
    block.scale.set(width,width,dir.length()+.64);
    block.quaternion.setFromUnitVectors(forward,dir.normalize());
    block.updateMatrix();
    fingers.setMatrixAt(k++,block.matrix);
    a.copy(b);
  }

  return function setOpen(t) {
    if (prev===t) return;
    prev=t;
    for (let i=0; i<rest.length; i+=3) position.array[start+i]=rest[i]+t*squash[i/3];
    if (!position.updateRanges.some(r => r.start===start && r.count===rest.length))
      position.addUpdateRange(start,rest.length);
    position.needsUpdate=true;
    fingers.visible=t>0;
    if (!fingers.visible) return;
    // Keep all of the extra geometry inside the closed glove on the first
    // subframe so it never pops in when the camera looks into the palm.
    fingers.scale.setScalar(cell*(.64+.36*T.MathUtils.smoothstep(t,0,.37)));
    k=0;
    for (let i=0; i<4; i++) {
      const row = (i-1.5)*2.12;
      const u = t*(1+(1-t)*(.15*i-.22));
      const reach = lengths[i]*u;
      point(a,2.05,1.65,row);
      segment(1.5+1.26*u,2.75+.32*reach,row*(1+.15*u),2.1);
      segment(.6+1.85*u,2.3+.72*reach,row*(1+.38*u),1.96);
      segment(-.35+(1.25+.19*i)*u,1.65+reach,row*(1+.57*u),1.74);
    }
    point(a,.7,.4,3.2);
    segment(.5-.95*t,.8+.42*t,4.3+2.15*t,2.54);
    segment(.45-1.84*t,1.2+2.65*t,4.4+4.73*t,2.26);
    fingers.instanceMatrix.needsUpdate=true;
  };
}

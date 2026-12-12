// Same VAR3 release and voxel effects as the approved duel. The interactive
// gallery measures each target in the clip's space instead of the opponent's.
import * as T from 'three';
import {planFlight, flightPlayer} from './arena-flight.js?v=1';
import {createVFX} from './arena-archer-vfx.js?v=1';

const up = new T.Vector3(0, 1, 0);
function location({track}, frame) {
  const {travel, yaw} = track;
  const i = Math.floor(frame), j = Math.min(i + 1, track.nFrames);
  const lerp = (a, b) => T.MathUtils.lerp(a, b, frame - i);
  const p = new T.Vector3(lerp(travel[2*i], travel[2*j]), 0, lerp(travel[2*i+1], travel[2*j+1]));
  return {p, yaw: lerp(yaw[i], yaw[j])};
}

export async function createArcherPlayer(data, tracks, links, skin) {
  const {bones, clips} = data;
  if (links.length !== bones.length) throw Error('Archer rig and motion joint count mismatch');
  const beats = new Map();
  for (const [name, track] of tracks) {
    const fx = clips[name];
    if (!fx || fx.frames !== track.nFrames || fx.fps !== track.fps)
      throw Error('Missing or mismatched archer motion for ' + name);
    const beat = {name, track, fx};
    beats.set(name, beat);
    // attack_ranged only stores the game's handoff marker. Here the gallery
    // carries the same visible volume through the shot until the impact.
    track.peak = fx.peak;
    track.contacts = fx.contacts.map((frame, i) => ({frame, point: new T.Vector3(...fx.hits[i])}));
    track.hasStrike = fx.flights.length > 0;
    for (const shot of fx.flights) {
      const end = location(beat, shot.end);
      const target = new T.Vector3(...shot.points.at(-1))
        .applyAxisAngle(up, T.MathUtils.degToRad(end.yaw)).add(end.p);
      planFlight(beat, shot, bones, location, target, shot.end, name === 'skill' ? .39 : .032);
    }
  }
  skin.material.color.setHex(0xfefbf8);
  const release = flightPlayer(bones, links);
  const layer = new T.Group();
  skin.add(layer);
  const draw = await createVFX(T, layer);
  return {
    pose(track, frame) { release(beats.get(track.name), frame); },
    effects(track, frame, enabled) {
      layer.visible = enabled;
      draw(track.name, clips[track.name], frame, enabled);
    },
    dispose() { draw.dispose(); skin.remove(layer); },
  };
}

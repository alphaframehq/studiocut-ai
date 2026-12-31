/** Portable bounded procedural scene, authored in project-rate source frames. */
export type Vec3 = [number, number, number];
export type MeshKind = 'box' | 'sphere' | 'cone' | 'torus';
export type SceneTransform = { position: Vec3; rotation: Vec3; scale: Vec3 };
export type TransformKeyframe = SceneTransform & { frame: number };
export type SceneObject = SceneTransform & {
  id: string; name: string; mesh: MeshKind; color: string; keyframes: TransformKeyframe[];
};
export type SceneCamera = { position: Vec3; target: Vec3; fov: number };
export type SceneLight = { position: Vec3; color: string; intensity: number };
export type Scene3D = {
  version: 1; durationFrames: number; objects: SceneObject[];
  camera: SceneCamera; light: SceneLight; background: string | null;
};
export const SCENE_MAX_FRAMES = 300;
export const SCENE_MAX_OBJECTS = 16;
export const SCENE_MAX_KEYS = 64;
const uuid = (v: unknown): v is string => typeof v==='string' && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(v);
const exact = (v:unknown, fields:string[]): v is Record<string,unknown> =>
  !!v && typeof v==='object' && !Array.isArray(v) &&
  fields.every(k=>Object.prototype.hasOwnProperty.call(v,k)) &&
  Object.keys(v).length===fields.length;
const finite = (v:unknown,min:number,max:number): v is number => typeof v==='number' && Number.isFinite(v) && v>=min && v<=max;
const vec = (v:unknown,min:number,max:number): v is Vec3 => Array.isArray(v) && v.length===3 && [0,1,2].every(i=>finite(v[i],min,max));
const color = (v:unknown): v is string => typeof v==='string' && /^#[\da-f]{6}$/i.test(v);
const transform = (v:Record<string,unknown>) =>
  vec(v.position,-100,100) && vec(v.rotation,-3600,3600) && vec(v.scale,.01,100);
export const trimSceneName = (v:string) => v.replace(/^[\p{White_Space}\uFEFF]+|[\p{White_Space}\uFEFF]+$/gu,'');
export const validSceneName = (v:unknown,max=120): v is string =>
  typeof v==='string' && v.length<=max && !!trimSceneName(v) && !/[\u0000-\u001f\u007f]/u.test(v);

/** Exact validation, mirrored in Rust; returns the unchanged validated value. */
export function validateScene3D(value:unknown): Scene3D {
  if (!exact(value,['version','durationFrames','objects','camera','light','background']) ||
    value.version!==1 || !finite(value.durationFrames,1,SCENE_MAX_FRAMES) || !Number.isInteger(value.durationFrames) ||
    !Array.isArray(value.objects) || value.objects.length>SCENE_MAX_OBJECTS ||
    (value.background!==null && !color(value.background))) throw new Error('Invalid Scene3D version, duration, object count or background.');
  const camera=value.camera;
  if (!exact(camera,['position','target','fov']) || !vec(camera.position,-100,100) || !vec(camera.target,-100,100) ||
      !finite(camera.fov,10,120) || Math.hypot(...camera.position.map((n,i)=>n-(camera.target as Vec3)[i]))<.001)
    throw new Error('Invalid Scene3D camera. Choose a different position and target, and 10–120° field of view.');
  const light=value.light;
  if (!exact(light,['position','color','intensity']) || !vec(light.position,-100,100) || !color(light.color) || !finite(light.intensity,0,10))
    throw new Error('Invalid Scene3D light.');
  const ids=new Set<string>();
  for (const object of value.objects) {
    if (!exact(object,['id','name','mesh','color','position','rotation','scale','keyframes']) ||
      !uuid(object.id) || ids.has(object.id.toLowerCase()) || !validSceneName(object.name,80) ||
      (typeof object.mesh!=='string' || !['box','sphere','cone','torus'].includes(object.mesh)) || !color(object.color) ||
      !transform(object) || !Array.isArray(object.keyframes) || object.keyframes.length>SCENE_MAX_KEYS)
      throw new Error('Invalid Scene3D object or transform.');
    ids.add(object.id.toLowerCase());
    let previous=-1;
    for (const key of object.keyframes) {
      if (!exact(key,['frame','position','rotation','scale']) || !finite(key.frame,0,value.durationFrames-1) ||
        !Number.isInteger(key.frame) || key.frame<=previous || !transform(key)) throw new Error('Invalid or unordered Scene3D transform keyframe.');
      previous=key.frame;
    }
  }
  return value as unknown as Scene3D;
}

/** Equality of portable JSON values, independent of object key order.
 * Rust serde structs compare semantically, so UI history and locked-scene
 * checks must not treat reordered JSON fields as geometry edits. */
export function sameSceneValue(a:unknown,b:unknown):boolean {
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object')return false;
  if(Array.isArray(a)||Array.isArray(b))
    return Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>sameSceneValue(v,b[i]));
  const aa=a as Record<string,unknown>,bb=b as Record<string,unknown>;
  const ka=Object.keys(aa),kb=Object.keys(bb);
  return ka.length===kb.length&&ka.every(k=>Object.prototype.hasOwnProperty.call(bb,k)&&sameSceneValue(aa[k],bb[k]));
}

export function defaultScene3D(durationFrames=120): Scene3D {
  return validateScene3D({
    version:1,durationFrames,background:null,
    camera:{position:[4,3,5],target:[0,0,0],fov:45},
    light:{position:[3,5,4],color:'#FFFFFF',intensity:2},
    objects:[{id:crypto.randomUUID(),name:'Box',mesh:'box',color:'#67C5E8',position:[0,0,0],rotation:[0,0,0],scale:[1,1,1],keyframes:[]}],
  });
}

const lerp = (a:Vec3,b:Vec3,w:number):Vec3 => a.map((v,i)=>v+(b[i]-v)*w) as Vec3;
const copyTransform = (value:SceneTransform): SceneTransform => ({
  position:[...value.position],rotation:[...value.rotation],scale:[...value.scale],
});
/** Y-up, degrees XYZ Euler, source-frame interpolation; no renderer dependencies. */
export function sampleTransform(object:SceneObject, sourceFrame:number):SceneTransform {
  const frame=Number.isFinite(sourceFrame)?Math.max(0,sourceFrame):0;
  let before:SceneTransform=object, start=0;
  for(const key of object.keyframes){
    if(key.frame<=frame){ before=key;start=key.frame;continue; }
    const weight=(frame-start)/(key.frame-start);
    return {position:lerp(before.position,key.position,weight),rotation:lerp(before.rotation,key.rotation,weight),scale:lerp(before.scale,key.scale,weight)};
  }
  return copyTransform(before);
}

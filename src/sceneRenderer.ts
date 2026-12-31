import * as THREE from 'three';
import { validateScene3D, sampleTransform, type Scene3D, type SceneObject, type Vec3 } from './scene3d';

export { sampleTransform as scenePoseAt } from './scene3d';
function geometry(mesh: SceneObject['mesh']):THREE.BufferGeometry {
  switch(mesh){
    case 'box':return new THREE.BoxGeometry(1,1,1);
    case 'sphere':return new THREE.SphereGeometry(.5,32,20);
    case 'cone':return new THREE.ConeGeometry(.5,1,32);
    case 'torus':return new THREE.TorusGeometry(.36,.14,16,40);
  }
}
/** The one scene engine for live program layers, inspector, and deterministic PNG delivery. */
export class SceneRenderer {
  readonly canvas:HTMLCanvasElement;
  private renderer:THREE.WebGLRenderer;
  private ownsCanvas:boolean;
  private scene=new THREE.Scene();
  private camera=new THREE.PerspectiveCamera(45,1,.01,500);
  private meshes:THREE.Mesh<THREE.BufferGeometry,THREE.MeshStandardMaterial>[]=[];
  private spec!:Scene3D;
  private disposed=false;
  private lost=false;
  private onLost=(e:Event)=>{e.preventDefault();this.lost=true;};
  constructor(scene:Scene3D,canvas?:HTMLCanvasElement){
    validateScene3D(scene);
    this.ownsCanvas=!canvas;
    this.canvas=canvas??document.createElement('canvas');
    this.renderer=new THREE.WebGLRenderer({canvas:this.canvas,alpha:true,antialias:true,preserveDrawingBuffer:true,premultipliedAlpha:false,powerPreference:'default'});
    this.canvas.addEventListener('webglcontextlost',this.onLost);
    this.renderer.setPixelRatio(1);this.renderer.outputColorSpace=THREE.SRGBColorSpace;
    this.renderer.toneMapping=THREE.NoToneMapping;this.renderer.shadowMap.enabled=false;
    this.renderer.debug.onShaderError=(gl,program)=>{throw new Error(`3D scene shader failed: ${gl.getProgramInfoLog(program)||'WebGL shader compilation error'}`);};
    try{this.setScene(scene);}catch(error){this.dispose();throw error;}
  }
  private requireReady(){if(this.disposed)throw new Error('3D renderer has been disposed.');if(this.lost||this.renderer.getContext().isContextLost())throw new Error('WebGL context lost; reopen the 3D scene.');}
  private clearScene(){
    for(const mesh of this.meshes){mesh.geometry.dispose();mesh.material.dispose();}
    this.meshes=[];this.scene.clear();
  }
  setScene(scene:Scene3D){
    this.requireReady();validateScene3D(scene);
    const spec=structuredClone(scene);
    this.clearScene();this.spec=spec;
    this.renderer.setClearColor(spec.background??'#000000',spec.background===null?0:1);
    this.camera.position.set(...spec.camera.position);this.camera.fov=spec.camera.fov;
    this.camera.up.set(0,1,0);this.camera.lookAt(...spec.camera.target);
    const ambient=new THREE.AmbientLight('#ffffff',.35);
    const light=new THREE.DirectionalLight(spec.light.color,spec.light.intensity);
    light.position.set(...spec.light.position);
    this.scene.add(ambient,light,light.target);
    for(const object of spec.objects){
      const mesh=new THREE.Mesh(geometry(object.mesh),new THREE.MeshStandardMaterial({color:object.color,roughness:.72,metalness:0}));
      mesh.rotation.order='XYZ';mesh.name=object.name;
      this.meshes.push(mesh);this.scene.add(mesh);
    }
  }
  renderFrame(frame:number,width:number,height:number):void{
    this.requireReady();
    if(!Number.isFinite(frame)||frame<0||frame>=this.spec.durationFrames)throw new Error('Requested 3D source frame is outside the scene.');
    if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||width>8192||height>8192||width*height>33_554_432)throw new Error('Invalid 3D render dimensions.');
    const gl=this.renderer.getContext();
    const max=gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number;
    const viewport=gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array;
    if(width>max||height>max||width>viewport[0]||height>viewport[1])throw new Error('3D render exceeds the WebGL device limits.');
    if(this.canvas.width!==width||this.canvas.height!==height)this.renderer.setSize(width,height,false);
    this.camera.aspect=width/height;this.camera.updateProjectionMatrix();
    this.spec.objects.forEach((object,i)=>{
      const pose=sampleTransform(object,frame),mesh=this.meshes[i];
      mesh.position.set(...pose.position);mesh.rotation.set(...pose.rotation.map(THREE.MathUtils.degToRad) as Vec3,'XYZ');mesh.scale.set(...pose.scale);
    });
    this.renderer.render(this.scene,this.camera);
    if(gl.isContextLost()||gl.getError()!==gl.NO_ERROR)throw new Error('WebGL failed to draw the 3D scene.');
  }
  /** Raw PNG base64; alpha is preserved and the caller chooses the requested output dimensions. */
  renderFramePng(frame:number,width:number,height:number):string{
    this.renderFrame(frame,width,height);
    const prefix='data:image/png;base64,';
    const encoded=this.canvas.toDataURL('image/png');
    if(!encoded.startsWith(prefix)||encoded.length<=prefix.length)throw new Error('WebGL could not encode the 3D source frame.');
    return encoded.slice(prefix.length);
  }
  dispose(){
    if(this.disposed)return;
    this.disposed=true;this.canvas.removeEventListener('webglcontextlost',this.onLost);
    this.clearScene();this.renderer.dispose();
    // External canvases may be remounted by React StrictMode; only a private export canvas can be lost intentionally.
    if(this.ownsCanvas)this.renderer.forceContextLoss();
  }
}

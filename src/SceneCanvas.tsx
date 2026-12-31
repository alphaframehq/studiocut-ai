import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { Scene3D } from './scene3d';
import type { SceneRenderer } from './sceneRenderer';
import './scene3d.css';

export function SceneCanvas({scene,frame,width,height,label='Live 3D scene',canvasRef,onFailure}: {
  scene:Scene3D;frame:number;width:number;height:number;label?:string;canvasRef?:RefObject<HTMLCanvasElement|null>;
  onFailure?:(message:string)=>void;
}){
  const internal=useRef<HTMLCanvasElement>(null),canvas=canvasRef??internal;
  const instance=useRef<SceneRenderer|null>(null),lastScene=useRef<Scene3D|null>(null),lastFailure=useRef('');
  const failureHandler=useRef(onFailure);failureHandler.current=onFailure;
  const [error,setError]=useState('');
  const [Renderer,setRenderer]=useState<typeof SceneRenderer|null>(null);
  useLayoutEffect(()=>{
    let live=true;
    void import('./sceneRenderer').then(module=>{if(live)setRenderer(()=>module.SceneRenderer);}).catch(e=>{if(live){const message=`3D renderer unavailable: ${String(e)}`;setError(message);failureHandler.current?.(message);}});
    return()=>{live=false;instance.current?.dispose();instance.current=null;lastScene.current=null;};
  },[]);
  useLayoutEffect(()=>{
    if(!Renderer||!canvas.current||width<1||height<1)return;
    try{
      if(!instance.current){instance.current=new Renderer(scene,canvas.current);lastScene.current=scene;}
      else if(lastScene.current!==scene){instance.current.setScene(scene);lastScene.current=scene;}
      instance.current.renderFrame(frame,width,height);lastFailure.current='';setError('');
    }catch(e){
      const message=`3D renderer unavailable: ${String(e)}`;setError(message);
      if(lastFailure.current!==message){lastFailure.current=message;failureHandler.current?.(message);}
    }
  },[Renderer,scene,frame,width,height,canvas]);
  return <div className="scene-canvas-host"><canvas ref={canvas} aria-label={label} style={{visibility:error||!Renderer?'hidden':'visible'}}/>{!Renderer&&!error&&<span className="scene-loading" role="status">Loading live 3D renderer…</span>}<span className="scene-render-error" role="alert" hidden={!error}>{error}</span></div>;
}

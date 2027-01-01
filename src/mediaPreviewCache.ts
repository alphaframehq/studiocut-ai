import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { Asset } from './project';
import { native } from './store';
import { browserPoster } from './footage';
import { attachedFile, mediaUrl } from './playback';

export const assetFingerprint = (asset: Asset) => JSON.stringify([asset.id,asset.sourcePath,asset.sizeBytes,asset.modifiedNs]);
type CachedPreview = {image?:string;peaks?:number[];error?:string};
const previews = new Map<string,Promise<CachedPreview>>();
function boundedSet<T>(map:Map<string,T>,key:string,value:T,limit:number) {
  map.set(key,value); if(map.size>limit)map.delete(map.keys().next().value!);
  return value;
}
function touch<T>(map:Map<string,T>,key:string) {const item=map.get(key);if(item!==undefined){map.delete(key);map.set(key,item);}return item;}
function jpegData(bytes:number[]) {
  if(!bytes.length||bytes.length>512*1024)return undefined;
  const chunks:string[]=[];
  const typed=Uint8Array.from(bytes);
  for(let i=0;i<typed.length;i+=8192)chunks.push(String.fromCharCode(...typed.subarray(i,i+8192)));
  return `data:image/jpeg;base64,${btoa(chunks.join(''))}`;
}
/** One fingerprint-keyed preview request shared by bins and all timeline instances. */
export function cachedMediaPreview(asset:Asset):Promise<CachedPreview> {
  if(asset.kind==='scene3d'||(!native&&!attachedFile(asset.id)))return Promise.resolve({});
  const key=assetFingerprint(asset);
  if(!native)return touch(previews,key)??boundedSet(previews,key,browserPoster(asset).catch(()=>({error:'Preview unavailable'})),128);
  return touch(previews,key)??boundedSet(previews,key,invoke<{thumbnail:number[]|null;peaks:number[]|null}>('media_preview',{id:asset.id}).then(data=>({
    image:Array.isArray(data?.thumbnail)?jpegData(data.thumbnail):undefined,
    peaks:Array.isArray(data?.peaks)&&data.peaks.length>0&&data.peaks.length<=2000&&data.peaks.every(v=>Number.isFinite(v)&&v>=0&&v<=1)?data.peaks:undefined,
  })).catch(e=>({error:String(e)})),128);
}
export function useCachedMediaPreview(asset:Asset,enabled=true) {
  const key=assetFingerprint(asset);
  const [version,refresh]=useState(0);
  useEffect(()=>{
    if(native)return;
    const change=(e:Event)=>{if((e as CustomEvent).detail===asset.id) refresh(v=>v+1);};
    window.addEventListener('studiocut-media-attached',change);
    return ()=>window.removeEventListener('studiocut-media-attached',change);
  },[asset.id]);
  const [record,setRecord]=useState<{key:string;data:CachedPreview}|null>(null);
  useEffect(()=>{if(!enabled)return;let live=true;void cachedMediaPreview(asset).then(data=>{if(live)setRecord({key,data});});return()=>{live=false;};},[key,enabled,version]);
  return record?.key===key?record.data:{};
}

// Time-indexed frames are local WebView seeks, not backend extraction calls. The native
// cached first frame remains the explicitly labelled fallback for unsupported codecs.
const urls=new Map<string,Promise<string>>();
const frames=new Map<string,Promise<string|null>>();
let attachmentGeneration=0;
if(typeof window!=='undefined')window.addEventListener('studiocut-media-attached',()=>{if(!native){attachmentGeneration++;previews.clear();urls.clear();frames.clear();}});
export function frameGeneration(){return attachmentGeneration;}
const jobs:Array<()=>Promise<void>>=[];
let decoding=0;
function pump(){while(decoding<2&&jobs.length){decoding++;void jobs.shift()!().finally(()=>{decoding--;pump();});}}
function waitForVideo(video:HTMLVideoElement,event:'loadeddata'|'seeked',action:()=>void){
  return new Promise<void>((resolve,reject)=>{
    let timer:ReturnType<typeof setTimeout>;
    const cleanup=()=>{clearTimeout(timer);video.removeEventListener(event,done);video.removeEventListener('error',fail);};
    const done=()=>{cleanup();resolve();};const fail=()=>{cleanup();reject(new Error('Source thumbnail decode unavailable.'));};
    video.addEventListener(event,done,{once:true});video.addEventListener('error',fail,{once:true});timer=setTimeout(fail,3000);
    try{action();}catch{fail();}
  });
}
export function sampleSourceFrames(asset:Asset,seconds:number[],generation=frameGeneration()):Promise<(string|null)[]> {
  if(asset.kind==='scene3d')return Promise.resolve(seconds.map(()=>null));
  const base=assetFingerprint(asset)+':'+generation;
  const pending:Array<{time:number;done:(value:string|null)=>void}> = [];
  // Only queue bounded groups of visible tiles. Excess requests remain honestly unavailable.
  const canQueue=jobs.length<8;
  const promises=seconds.map(time=>{
    const key=`${base}:${time.toFixed(3)}`;
    const known=touch(frames,key); if(known)return known;
    if(!canQueue)return Promise.resolve(null);
    return boundedSet(frames,key,new Promise<string|null>(done=>pending.push({time,done})),256);
  });
  if(pending.length){jobs.push(async()=>{
    const video=document.createElement('video');video.muted=true;video.preload='auto';video.playsInline=true;
    let index=0;
    try{
      const url=await(touch(urls,base)??boundedSet(urls,base,mediaUrl(asset),64));
      if(!url)throw new Error('No playable source URL.');
      await waitForVideo(video,'loadeddata',()=>{video.src=url;video.load();});
      if(!video.videoWidth||!video.videoHeight)throw new Error('Source contains no decodable picture.');
      const canvas=document.createElement('canvas');canvas.width=96;canvas.height=54;
      const ctx=canvas.getContext('2d');if(!ctx)throw new Error('Thumbnail canvas unavailable.');
      for(;index<pending.length;index++){
        const {time,done}=pending[index];
        const actual=Math.max(0,Math.min(time,Number.isFinite(video.duration)?Math.max(0,video.duration-0.001):time));
        if(Math.abs(video.currentTime-actual)>0.001)await waitForVideo(video,'seeked',()=>{video.currentTime=actual;});
        ctx.fillStyle='#101010';ctx.fillRect(0,0,96,54);
        const scale=Math.min(96/video.videoWidth,54/video.videoHeight);
        const w=video.videoWidth*scale,h=video.videoHeight*scale;
        ctx.drawImage(video,(96-w)/2,(54-h)/2,w,h);
        done(canvas.toDataURL('image/jpeg',0.65));
      }
    }catch{for(;index<pending.length;index++)pending[index].done(null);}
    finally{video.pause();video.removeAttribute('src');video.load();}
  });pump();}
  return Promise.all(promises);
}

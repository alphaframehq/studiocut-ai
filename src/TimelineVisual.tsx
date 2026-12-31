import { useEffect, useRef, useState } from 'react';
import type { Asset } from './project';
import type { Clip } from './timeline';
import { assetFingerprint, frameGeneration, sampleSourceFrames, useCachedMediaPreview } from './mediaPreviewCache';

/** Actual import peak envelope, normalized to the probed media duration (not exact sample timing). */
export function cropPeakEnvelope(peaks:number[], totalSeconds:number, startSeconds:number, endSeconds:number, count:number) {
  if(!peaks.length||!(totalSeconds>0)||!(endSeconds>startSeconds)||count<=0)return [];
  return Array.from({length:count},(_,i)=>{
    const from=Math.max(0,Math.min(peaks.length,(startSeconds+(endSeconds-startSeconds)*i/count)/totalSeconds*peaks.length));
    const to=Math.max(from,Math.min(peaks.length,(startSeconds+(endSeconds-startSeconds)*(i+1)/count)/totalSeconds*peaks.length));
    const lo=Math.floor(from),hi=Math.min(peaks.length,Math.max(lo+1,Math.ceil(to-1e-9)));
    return hi>lo?Math.max(...peaks.slice(lo,hi)):0;
  });
}
type Props={asset:Asset;clip:Clip;kind:'video'|'audio';fps:number;zoom:number;clipWidth:number;left:number;right:number};
export function TimelineVisual({asset,clip,kind,fps,zoom,clipWidth,left,right}:Props){
  const ref=useRef<HTMLDivElement>(null);
  const [visible,setVisible]=useState(false);
  const [generation,setGeneration]=useState(frameGeneration);
  useEffect(()=>{
    const element=ref.current,root=element?.closest('.timeline-scroll');if(!element||!root)return;
    const observer=new IntersectionObserver(entries=>setVisible(entries.some(e=>e.isIntersecting)),{root});observer.observe(element);return()=>observer.disconnect();
  },[]);
  useEffect(()=>{const update=()=>setGeneration(frameGeneration());window.addEventListener('studiocut-media-attached',update);return()=>window.removeEventListener('studiocut-media-attached',update);},[]);
  const preview=useCachedMediaPreview(asset,visible);
  const speed=clip.effects?.finishing?.speed??1;
  const sourceStart=(clip.sourceIn+left/zoom*fps*speed)/fps;
  const sourceEnd=(clip.sourceIn+right/zoom*fps*speed)/fps;
  const width=Math.max(1,right-left);
  const count=Math.min(160,Math.max(1,Math.floor(width/3)));
  const peaks=kind==='audio'&&visible&&preview.peaks&&asset.duration?cropPeakEnvelope(preview.peaks,asset.duration,sourceStart,sourceEnd,count):[];
  // Stable sample positions on the clip's own pixel grid. Viewport scrolling does not re-seek each pixel.
  const tileSize=64;
  const first=Math.floor(left/tileSize), last=Math.min(Math.ceil(clipWidth/tileSize)-1,Math.ceil(right/tileSize)-1);
  const tiles=kind==='video'&&asset.kind==='video'&&visible?Array.from({length:Math.max(0,Math.min(12,last-first+1))},(_,n)=>{
    const x=(first+n)*tileSize,mid=Math.min(clipWidth-0.001,x+tileSize/2);
    const seconds=(clip.sourceIn+mid/zoom*fps*speed)/fps;
    return {x,seconds:Math.round(seconds*1000)/1000};
  }):[];
  const key=JSON.stringify([assetFingerprint(asset),generation,tiles.map(t=>t.seconds)]);
  const [samples,setSamples]=useState<{key:string;frames:(string|null)[]}|null>(null);
  useEffect(()=>{if(!tiles.length)return;let live=true;void sampleSourceFrames(asset,tiles.map(t=>t.seconds),generation).then(frames=>{if(live)setSamples({key,frames});});return()=>{live=false;};},[key]);
  const decoded=samples?.key===key?samples.frames:[];
  return <div ref={ref} className={`timeline-visual ${kind==='audio'?'timeline-wave':'timeline-thumbs'}`} style={{left,width}} data-source-start={sourceStart.toFixed(4)} data-source-end={sourceEnd.toFixed(4)}>
    {asset.kind==='scene3d'?<span className="visual-note">Live 3D scene</span>:kind==='audio' ? peaks.length ? <svg role="img" aria-label={`Source waveform, approximately ${sourceStart.toFixed(2)}–${sourceEnd.toFixed(2)} seconds`} viewBox={`0 0 ${peaks.length*3} 40`} preserveAspectRatio="none">{peaks.map((peak,i)=><rect key={i} data-peak={peak} x={i*3} y={20-Math.max(.5,peak*19)} width="2" height={Math.max(1,peak*38)}/>)}</svg> : <span className="visual-note">Waveform unavailable</span> :
      asset.kind==='image'&&preview.image ? <div className="still-strip" role="img" aria-label="Still image thumbnail" style={{backgroundImage:`url(${preview.image})`}}/> :
      decoded.some(Boolean) ? tiles.map((tile,i)=>decoded[i]?<img key={tile.seconds} className="source-thumb" style={{left:tile.x-left,width:Math.min(tileSize,clipWidth-tile.x)}} src={decoded[i]!} alt={`Source thumbnail at ${tile.seconds.toFixed(2)} seconds`}/>:null) : preview.image ? <><img className="source-thumb representative" src={preview.image} alt="Representative first-frame thumbnail, not source-time matched"/><span className="visual-note">First frame only</span></> : <span className="visual-note">Thumbnails unavailable</span>}
  </div>;
}

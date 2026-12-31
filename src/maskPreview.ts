import type { CSSProperties } from 'react';
import type { ClipMask } from './finishing';

/** Mask lives in the fitted/zoomed output canvas, before finishing transforms.
 * Geometry matches normalized alpha expressions in filtergraph.rs. */
export function maskStyle(mask: ClipMask | null | undefined): CSSProperties {
  if (!mask) return {};
  const percent = (value: number) => (value * 100).toFixed(6) + '%';
  let image: string;
  if (mask.shape === 'ellipse') {
    image = `radial-gradient(ellipse ${percent(mask.width/2)} ${percent(mask.height/2)} at ${percent(mask.x)} ${percent(mask.y)}, #000 ${percent(1-mask.feather)}, transparent 100%)`;
  } else {
    const axis=(direction:string,center:number,size:number)=>{
      const half=size/2, edge=half*mask.feather;
      return `linear-gradient(${direction}, transparent ${percent(center-half)}, #000 ${percent(center-half+edge)}, #000 ${percent(center+half-edge)}, transparent ${percent(center+half)})`;
    };
    image = axis('to right',mask.x,mask.width)+', '+axis('to bottom',mask.y,mask.height);
  }
  return {
    maskImage:image, WebkitMaskImage:image,
    maskRepeat:'no-repeat', WebkitMaskRepeat:'no-repeat',
    ...(mask.shape==='rectangle' ? {maskComposite:'intersect',WebkitMaskComposite:'source-in'} : {}),
  };
}

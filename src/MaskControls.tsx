import { useState } from 'react';
import { defaultMask, validateMask, type ClipMask } from './finishing';

export function MaskControls({ mask, onApply }: { mask?: ClipMask | null; onApply: (mask: ClipMask | null) => void }) {
  const [draft, setDraft]=useState<ClipMask|null>(()=>mask ? {...mask} : null);
  const [error,setError]=useState('');
  function apply() {
    try { if (draft) validateMask(draft); setError(''); onApply(draft); }
    catch (e) {setError(String(e));}
  }
  const same=JSON.stringify(draft)===JSON.stringify(mask??null);
  return <details open={!!mask || !!draft}>
    <summary>Clip mask {mask ? '· '+mask.shape : ''}</summary>
    <p className="finish-note">Reveal the layers underneath. Geometry uses the fitted/zoomed canvas before clip transforms. Feather fades inward from the edge. Check the export canvas if you change its aspect ratio.</p>
    <label>Mask shape<select value={draft?.shape??'none'} onChange={e=>{
      const shape=e.target.value;
      setDraft(shape==='none' ? null : {...(draft??defaultMask()),shape:shape as ClipMask['shape']});
      setError('');
    }}><option value="none">None</option><option value="rectangle">Rectangle</option><option value="ellipse">Ellipse</option></select></label>
    {draft && <div className="finish-grid">
      {([['x','Center X (%)',0,100],['y','Center Y (%)',0,100],['width','Mask width (%)',5,100],['height','Mask height (%)',5,100],['feather','Feather (%)',0,50]] as const).map(([key,label,min,max])=>
        <label key={key}>{label}<input type="number" min={min} max={max} step={1} value={Number((draft[key]*100).toFixed(4))} onChange={e=>setDraft({...draft,[key]:Number(e.target.value)/100})} /></label>)}
    </div>}
    <button type="button" className="button secondary" disabled={same} onClick={apply}>Apply clip mask</button>
    {error && <p role="alert" className="error">{error}</p>}
  </details>;
}

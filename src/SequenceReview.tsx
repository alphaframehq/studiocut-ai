import { useMemo } from 'react';
import { ArrowRight, Bookmark, CheckCheck, Film, Volume2, Captions } from 'lucide-react';
import { useProject } from './store';
import { inspectSequence, timecode } from './sequence';

export function SequenceReview() {
  const project = useProject((s) => s.project);
  const seek = useProject((s) => s.seek);
  const report = useMemo(() => project && inspectSequence(project), [project]);
  if (!project || !report) return null;
  const tc = (frame: number) => timecode(frame, project.settings.fps);
  return (
    <section className="review-sheet" aria-label="Sequence checks">
      <div className="panel-title">
        <CheckCheck size={18} />
        <h2>Sequence checks</h2>
        <code>{tc(report.end)}</code>
      </div>
      <div className="coverage">
        <span>
          <Film size={15} />
          {report.picture} video
        </span>
        <span>
          <Volume2 size={15} />
          {report.sound} audio
        </span>
        <span>
          <Captions size={15} />
          {report.captions} captions
        </span>
      </div>
      {!report.end ? (
        <p>
          <a href="#/media">Add footage</a> to check the cut.
        </p>
      ) : (
        <>
          <p>
            {report.count} / 128 active media clips. Counts reflect mute and solo. Check levels and rendered
            frames separately.
          </p>
          {report.limit && (
            <p className="error" role="alert">
              {report.limit}
            </p>
          )}
          <h3>Coverage gaps · {report.issues.length}</h3>
          {!report.issues.length && <p>Picture and sound tracks cover the full sequence.</p>}
          {report.issues.map((i) => (
            <button key={i.label + i.start} onClick={() => seek(i.start)}>
              <code>{tc(i.start)}</code>
              <span>
                {i.label} · {i.end - i.start}f
              </span>
              <ArrowRight size={14} />
            </button>
          ))}
          <h3>Markers · {project.markers.length}</h3>
          {project.markers.map((m) => (
            <button key={m.id} onClick={() => seek(m.frame)}>
              <code>{tc(m.frame)}</code>
              <span>{m.label}</span>
              <Bookmark size={14} />
            </button>
          ))}
          {!project.markers.length && <p>Press M to mark a frame for review.</p>}
        </>
      )}
    </section>
  );
}

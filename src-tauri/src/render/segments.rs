//! Export-only hard-cut partitioning. The project is never modified. A segment
//! must contain complete enabled clips, so source-frame curves, clip-local
//! filters, timing, and track order are not reset halfway through a clip.
use crate::{filtergraph, Project};
use std::ops::Range;

pub const LIMIT: usize = 128;
const TARGET: usize = 32;
pub fn plan(project: &Project, output_fps: u32) -> Result<Vec<Range<u32>>, String> {
    let end = project
        .tracks
        .iter()
        .flat_map(|t| &t.clips)
        .map(|c| c.start + c.duration)
        .max()
        .unwrap_or(0);
    let mut intervals: Vec<(u32, u32, usize)> = project
        .tracks
        .iter()
        .filter(|t| filtergraph::enabled(t, &project.tracks))
        .flat_map(|t| {
            t.clips.iter().map(|c| {
                (
                    c.start,
                    c.start + c.duration,
                    usize::from(t.kind != "caption"),
                )
            })
        })
        .collect();
    let total = intervals.iter().map(|i| i.2).sum::<usize>();
    if total <= LIMIT {
        return Ok(vec![0..end]);
    }
    if output_fps != project.settings.fps {
        return Err("Long-form export requires the project frame rate; convert the finished master separately.".into());
    }
    if project
        .tracks
        .iter()
        .filter(|t| t.kind == "audio" && filtergraph::enabled(t, &project.tracks))
        .flat_map(|t| &t.clips)
        .any(|c| {
            c.effects
                .as_ref()
                .and_then(|e| e.finishing.as_ref())
                .is_some_and(|f| f.auto_duck)
        })
    {
        return Err("Long-form export cannot preserve continuous automatic sidechain ducking yet. Use explicit clip gain automation or export a shorter section.".into());
    }
    // ASS caption times are centiseconds. Rebase only at whole-centisecond
    // boundaries when captions are enabled, preserving their rounding.
    let captions = intervals.iter().any(|i| i.2 == 0);
    let aligned = |frame: u32| !captions || (u64::from(frame) * 100) % u64::from(output_fps) == 0;
    intervals.sort_unstable();
    let mut blocks: Vec<(u32, u32, usize)> = Vec::new();
    for (start, end, weight) in intervals {
        if let Some(last) = blocks.last_mut() {
            let boundary = (last.1..=start)
                .rev()
                .take(output_fps as usize + 1)
                .find(|&frame| aligned(frame));
            if let Some(boundary) = boundary {
                blocks.push((boundary, end, weight));
            } else {
                last.1 = last.1.max(end);
                last.2 += weight;
            }
        } else {
            blocks.push((0, end, weight));
        }
    }
    let mut result = Vec::new();
    let mut start = 0;
    let mut count = 0;
    for (boundary, _, weight) in blocks {
        if weight > LIMIT {
            return Err("Long-form export found more than 128 enabled media entries with no safe cut between them. Split long overlapping clips or use shorter independent scenes; no effects were dropped.".into());
        }
        if count > 0 && weight > 0 && count + weight > TARGET {
            result.push(start..boundary);
            start = boundary;
            count = 0;
        }
        count += weight;
    }
    result.push(start..end);
    // Verify coverage independently of the greedy partition: every enabled
    // clip (including captions) belongs to exactly one complete section.
    // A planner defect must fail before rendering, never conceal missing clips.
    for track in project
        .tracks
        .iter()
        .filter(|t| filtergraph::enabled(t, &project.tracks))
    {
        for clip in &track.clips {
            if result
                .iter()
                .filter(|range| {
                    clip.start >= range.start && clip.start + clip.duration <= range.end
                })
                .count()
                != 1
            {
                return Err(
                    "Long-form range plan does not cover every enabled clip exactly once".into(),
                );
            }
        }
    }
    Ok(result)
}

pub fn section(project: &Project, range: &Range<u32>) -> Project {
    let mut section = project.clone();
    for track in &mut section.tracks {
        if !filtergraph::enabled(track, &project.tracks) {
            track.clips.clear();
            continue;
        }
        track
            .clips
            .retain(|c| c.start >= range.start && c.start + c.duration <= range.end);
        for c in &mut track.clips {
            c.start -= range.start;
            // Pair links do not change rendering; an excluded/muted partner
            // may be absent in the temporary section, never in the project.
            c.link_id = None;
        }
    }
    section.markers.clear();
    section
}

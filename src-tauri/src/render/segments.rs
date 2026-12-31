//! Export-only partitioning. Picture, captions and stateful audio must remain
//! whole. An eligible crossing bed renders once separately, never restarted
//! at scene boundaries. The durable project is untouched.
use crate::{filtergraph, timeline::Clip, Project};
use std::{collections::HashSet, ops::Range};
use uuid::Uuid;

pub const LIMIT: usize = 128;
const TARGET: usize = 32;
const MAX_CONTINUOUS_BEDS: usize = 32;

#[derive(Debug)]
pub struct Plan {
    pub ranges: Vec<Range<u32>>,
    pub beds: HashSet<Uuid>,
}

#[derive(Clone, Copy)]
struct Interval {
    id: Uuid,
    start: u32,
    end: u32,
    media: bool,
    bed: bool,
}

/// Keep initial isolated-bed scope deliberately narrow. Source-frame gain
/// curves are supported because the complete clip is rendered once.
fn eligible_bed(clip: &Clip) -> bool {
    clip.effects
        .as_ref()
        .and_then(|e| e.finishing.as_ref())
        .is_none_or(|f| f.speed == 1.0 && !f.denoise && !f.level && !f.auto_duck)
}

pub fn plan(project: &Project, output_fps: u32) -> Result<Plan, String> {
    let end = project
        .tracks
        .iter()
        .flat_map(|t| &t.clips)
        .map(|c| c.start + c.duration)
        .max()
        .unwrap_or(0);
    let intervals: Vec<Interval> = project
        .tracks
        .iter()
        .filter(|t| filtergraph::enabled(t, &project.tracks))
        .flat_map(|t| {
            t.clips.iter().map(|c| Interval {
                id: c.id,
                start: c.start,
                end: c.start + c.duration,
                media: t.kind != "caption",
                bed: t.kind == "audio" && eligible_bed(c),
            })
        })
        .collect();
    let total = intervals.iter().filter(|i| i.media).count();
    if total <= LIMIT {
        return Ok(Plan {
            ranges: vec![0..end],
            beds: HashSet::new(),
        });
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
    let captions = intervals.iter().any(|i| !i.media);
    let aligned = |frame: u32| !captions || (u64::from(frame) * 100) % u64::from(output_fps) == 0;
    let safe = |frame: u32| {
        !intervals
            .iter()
            .any(|i| !i.bed && i.start < frame && frame < i.end)
    };
    // Candidate boundaries come from clip edges; when captions are enabled
    // prefer centisecond-aligned positions within any available gap.
    let mut candidates = vec![end];
    for edge in intervals.iter().flat_map(|i| [i.start, i.end]) {
        for p in [
            (edge.saturating_sub(output_fps)..=edge)
                .rev()
                .find(|&f| aligned(f)),
            (edge..=edge.saturating_add(output_fps).min(end)).find(|&f| aligned(f)),
        ]
        .into_iter()
        .flatten()
        {
            if p > 0 && p < end && safe(p) {
                candidates.push(p);
            }
        }
    }
    candidates.sort_unstable();
    candidates.dedup();
    // Count even eligible bed intersections conservatively: the independent
    // bed graph reduces range input count further, never increases it.
    let mut ranges: Vec<Range<u32>> = Vec::new();
    let mut start = 0;
    while start < end {
        let mut preferred = None;
        let mut fallback = None;
        for boundary in candidates.iter().copied().filter(|&p| p > start) {
            let count = intervals
                .iter()
                .filter(|i| i.media && i.start < boundary && i.end > start)
                .count();
            if count > LIMIT {
                break;
            }
            fallback.get_or_insert(boundary);
            if count <= TARGET {
                preferred = Some(boundary);
            } else if preferred.is_some() {
                break;
            }
        }
        let boundary=preferred.or(fallback).ok_or("Long-form export found more than 128 enabled media entries with no safe cut between them. Split overlapping picture/caption/stateful audio clips, or use shorter independent scenes; no effects were dropped.")?;
        ranges.push(start..boundary);
        start = boundary;
    }
    let mut beds = HashSet::new();
    for i in intervals {
        let intersections = ranges
            .iter()
            .filter(|r| i.start < r.end && i.end > r.start)
            .count();
        let contained = ranges
            .iter()
            .filter(|r| i.start >= r.start && i.end <= r.end)
            .count();
        if contained == 1 && intersections == 1 {
            continue;
        }
        if i.bed && intersections > 1 && contained == 0 {
            beds.insert(i.id);
        } else {
            return Err(
                "Long-form range plan does not cover every enabled clip exactly once".into(),
            );
        }
    }
    if beds.len() > MAX_CONTINUOUS_BEDS {
        return Err("Long-form export supports at most 32 independent continuous audio beds; consolidate your bed tracks first.".into());
    }
    Ok(Plan { ranges, beds })
}

fn select(project: &Project, keep: impl Fn(&Clip) -> bool, offset: u32) -> Project {
    let mut section = project.clone();
    for track in &mut section.tracks {
        if !filtergraph::enabled(track, &project.tracks) {
            track.clips.clear();
            continue;
        }
        track.clips.retain(&keep);
        for clip in &mut track.clips {
            clip.start -= offset;
            clip.link_id = None; // temporary render graph, not durable edit
        }
    }
    section.markers.clear();
    section
}

pub fn section(project: &Project, range: &Range<u32>, beds: &HashSet<Uuid>) -> Project {
    select(
        project,
        |c| !beds.contains(&c.id) && c.start >= range.start && c.start + c.duration <= range.end,
        range.start,
    )
}
pub fn bed_project(project: &Project, beds: &HashSet<Uuid>) -> Project {
    select(project, |c| beds.contains(&c.id), 0)
}

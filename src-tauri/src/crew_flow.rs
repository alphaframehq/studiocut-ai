//! Revision-bound orchestration for actual Director IPC calls. This is a local
//! request/response protocol, not a remote peer socket server. The provider
//! adapter owns its own transport and consent checks.
use crate::edl::Edl;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, sync::Mutex};
use uuid::Uuid;

const WINDOW: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Role {
    #[serde(rename = "Director")]
    Director,
    #[serde(rename = "Picture editor")]
    Picture,
    #[serde(rename = "Sound & color")]
    SoundColor,
    #[serde(rename = "Continuity editor")]
    Continuity,
}

impl Role {
    fn label(self) -> &'static str {
        match self {
            Self::Director => "Director",
            Self::Picture => "Picture editor",
            Self::SoundColor => "Sound & color",
            Self::Continuity => "Continuity editor",
        }
    }
    fn instruction(self) -> &'static str {
        match self {
            Self::Director=>"Plan a coherent edit using only supplied media and supported operations.",
            Self::Picture=>"Build a coherent cut with the requested pacing. Preserve production sound, intentional pauses, locked tracks and continuity.",
            Self::SoundColor=>"Refine the preceding edit with motivated sound ducking, colour and caption work only where supported. Preserve the approved creative direction.",
            Self::Continuity=>"Check source handles, continuity, sync, ordering and references. Remove speculative changes and fix conflicts.",
        }
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskEnvelope {
    pub run_id: Uuid,
    pub task_id: Uuid,
    pub project_id: Uuid,
    pub revision: u64,
    pub sequence: u8,
    pub total: u8,
    pub role: Role,
    pub depends_on_task_id: Option<Uuid>,
    pub previous_proposal_id: Option<String>,
}
impl TaskEnvelope {
    /// Match the actual outbound brief against the role selected in the
    /// native envelope. Editable lower-priority fields are data, never
    /// authority to widen scopes or consent.
    pub fn validate_brief(&self, instruction: &str) -> Result<(), String> {
        if instruction.len() > 4000 {
            return Err("Crew brief exceeds 4,000 bytes".into());
        }
        let raw = instruction
            .lines()
            .find_map(|line| line.strip_prefix("Role and guidance: "))
            .ok_or("Missing built-in crew role in outbound brief")?;
        let obj: serde_json::Value =
            serde_json::from_str(raw).map_err(|_| "Malformed crew role and guidance")?;
        let map = obj.as_object().ok_or("Malformed crew role and guidance")?;
        if map.keys().any(|key| {
            !["role", "builtIn", "project", "roleCustom", "session"].contains(&key.as_str())
        }) || obj["role"].as_str() != Some(self.role.label())
            || obj["builtIn"].as_str() != Some(self.role.instruction())
        {
            return Err("Outbound built-in role differs from native crew task".into());
        }
        for key in ["project", "roleCustom", "session"] {
            if let Some(value) = map.get(key) {
                let text = value.as_str().ok_or("Invalid custom crew guidance")?;
                if text.len() > 600
                    || text
                        .chars()
                        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
                {
                    return Err("Invalid custom crew guidance".into());
                }
            }
        }
        Ok(())
    }
    fn validate(&self, project: Uuid, revision: u64, previous: Option<&str>) -> Result<(), String> {
        let expected = match (self.total, self.sequence) {
            (1, 1) => Role::Director,
            (3, 1) => Role::Picture,
            (3, 2) => Role::SoundColor,
            (3, 3) => Role::Continuity,
            _ => return Err("Invalid crew route sequence".into()),
        };
        if self.run_id.get_version_num() != 4
            || self.task_id.get_version_num() != 4
            || self.project_id != project
            || self.revision != revision
            || self.role != expected
            || self.previous_proposal_id.as_deref() != previous
            || self
                .previous_proposal_id
                .as_ref()
                .is_some_and(|id| id.is_empty() || id.len() > 128)
            || (self.sequence == 1) != self.depends_on_task_id.is_none()
            || (self.sequence > 1 && previous.is_none())
        {
            return Err("Crew task does not match the approved project, role or dependency".into());
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum NativePhase {
    Admitted,
    ResultReady,
    Failed,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeEvent {
    pub task: TaskEnvelope,
    pub phase: NativePhase,
    pub ordinal: u16,
}
impl NativeEvent {
    pub fn new(task: &TaskEnvelope, phase: NativePhase) -> Self {
        Self {
            task: task.clone(),
            phase,
            ordinal: u16::from(task.sequence) * 2
                - if matches!(phase, NativePhase::Admitted) {
                    1
                } else {
                    0
                },
        }
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskReceipt {
    pub task: TaskEnvelope,
    pub proposal_id: String,
    pub stop_after_task: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunIdentity {
    pub run_id: Uuid,
    pub project_id: Uuid,
    pub revision: u64,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopReceipt {
    pub run: RunIdentity,
    pub accepted: bool,
    pub in_flight: bool,
}
struct Run {
    id: RunIdentity,
    total: u8,
    accepted: Vec<Uuid>,
    pending: Option<TaskEnvelope>,
    previous: Option<(String, [u8; 32])>,
    stopped: bool,
    terminal: bool,
}
#[derive(Default)]
pub struct CrewRegistry(Mutex<VecDeque<Run>>);

fn fingerprint(edl: &Edl) -> Result<[u8; 32], String> {
    let bytes = serde_json::to_vec(edl).map_err(|e| e.to_string())?;
    Ok(Sha256::digest(bytes).into())
}
impl CrewRegistry {
    /// Admit one task before any provider request. Later roles must present
    /// the exact previous native proposal (ID plus EDL hash).
    pub fn accept(
        &self,
        task: &TaskEnvelope,
        project: Uuid,
        revision: u64,
        previous: Option<(&str, &Edl)>,
    ) -> Result<(), String> {
        task.validate(project, revision, previous.map(|p| p.0))?;
        let mut runs = self.0.lock().map_err(|_| "Crew journal unavailable")?;
        if !runs.iter().any(|r| r.id.run_id == task.run_id) {
            if task.sequence != 1 {
                return Err("Unknown crew run; start a new approved run".into());
            }
            if runs.len() >= WINDOW {
                let index = runs
                    .iter()
                    .position(|r| r.pending.is_none())
                    .ok_or("Crew journal is busy")?;
                runs.remove(index);
            }
            runs.push_back(Run {
                id: RunIdentity {
                    run_id: task.run_id,
                    project_id: project,
                    revision,
                },
                total: task.total,
                accepted: vec![],
                pending: None,
                previous: None,
                stopped: false,
                terminal: false,
            });
        }
        let run = runs
            .iter_mut()
            .find(|r| r.id.run_id == task.run_id)
            .unwrap();
        if run.id.project_id != project
            || run.id.revision != revision
            || run.total != task.total
            || run.stopped
            || run.terminal
            || run.pending.is_some()
            || task.sequence as usize != run.accepted.len() + 1
            || run.accepted.contains(&task.task_id)
            || task.depends_on_task_id != run.accepted.last().copied()
        {
            return Err(
                "Crew task replay, stale revision, stop, or out-of-order dispatch refused".into(),
            );
        }
        if task.sequence > 1 {
            let (id, edl) = previous.ok_or("Missing crew handoff draft")?;
            let expected = run
                .previous
                .as_ref()
                .ok_or("Previous crew task has not completed")?;
            if id != expected.0.as_str() || fingerprint(edl)? != expected.1 {
                return Err(
                    "Crew dependency does not match the acknowledged preceding draft".into(),
                );
            }
        }
        run.pending = Some(task.clone());
        Ok(())
    }

    pub fn complete(
        &self,
        task: &TaskEnvelope,
        proposal_id: &str,
        edl: &Edl,
    ) -> Result<TaskReceipt, String> {
        let mut runs = self.0.lock().map_err(|_| "Crew journal unavailable")?;
        let run = runs
            .iter_mut()
            .find(|r| r.id.run_id == task.run_id)
            .ok_or("Unknown crew run")?;
        if run.pending.as_ref() != Some(task)
            || edl.project_id != task.project_id
            || edl.base_revision != task.revision
            || edl.operations.is_empty()
            || proposal_id.is_empty()
            || proposal_id.len() > 128
        {
            return Err("Invalid or empty native crew result".into());
        }
        run.previous = Some((proposal_id.into(), fingerprint(edl)?));
        run.pending = None;
        run.accepted.push(task.task_id);
        run.terminal = run.stopped || task.sequence == run.total;
        Ok(TaskReceipt {
            task: task.clone(),
            proposal_id: proposal_id.into(),
            stop_after_task: run.stopped,
        })
    }

    pub fn fail(&self, task: &TaskEnvelope) {
        if let Ok(mut runs) = self.0.lock() {
            if let Some(run) = runs.iter_mut().find(|r| r.pending.as_ref() == Some(task)) {
                run.terminal = true;
                run.pending = None;
            }
        }
    }

    pub fn stop(&self, identity: RunIdentity) -> Result<StopReceipt, String> {
        let mut runs = self.0.lock().map_err(|_| "Crew journal unavailable")?;
        let run = runs
            .iter_mut()
            .find(|r| r.id.run_id == identity.run_id)
            .ok_or("No active native crew run")?;
        if run.id.project_id != identity.project_id || run.id.revision != identity.revision {
            return Err("Stop request does not match the active project revision".into());
        }
        let accepted = !run.terminal;
        if accepted {
            run.stopped = true;
            if run.pending.is_none() {
                run.terminal = true;
            }
        }
        Ok(StopReceipt {
            run: identity,
            accepted,
            in_flight: run.pending.is_some(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edl::{Kind, Operation};
    fn task(
        run: Uuid,
        project: Uuid,
        sequence: u8,
        dependency: Option<Uuid>,
        prev: Option<&str>,
    ) -> TaskEnvelope {
        TaskEnvelope {
            run_id: run,
            task_id: Uuid::new_v4(),
            project_id: project,
            revision: 7,
            sequence,
            total: 3,
            role: [Role::Picture, Role::SoundColor, Role::Continuity][sequence as usize - 1],
            depends_on_task_id: dependency,
            previous_proposal_id: prev.map(str::to_owned),
        }
    }
    fn draft(project: Uuid) -> Edl {
        Edl {
            version: 1,
            project_id: project,
            base_revision: 7,
            summary: "Draft".into(),
            operations: vec![Operation::AddTrack {
                track_id: Uuid::new_v4(),
                name: "Picture".into(),
                kind: Kind::Video,
            }],
        }
    }
    #[test]
    fn native_admission_orders_exact_handoff_and_rejects_replay_or_stale() {
        let registry = CrewRegistry::default();
        let run = Uuid::new_v4();
        let project = Uuid::new_v4();
        let first = task(run, project, 1, None, None);
        let second = task(run, project, 2, Some(first.task_id), Some("p1"));
        let edl = draft(project);
        assert!(registry
            .accept(&second, project, 7, Some(("p1", &edl)))
            .is_err());
        assert!(registry.accept(&first, project, 8, None).is_err());
        registry.accept(&first, project, 7, None).unwrap();
        assert!(registry.accept(&first, project, 7, None).is_err());
        let receipt = registry.complete(&first, "p1", &edl).unwrap();
        assert_eq!(receipt.task, first);
        assert!(registry.accept(&first, project, 7, None).is_err());
        assert!(registry
            .accept(&second, project, 7, Some(("p1", &draft(project))))
            .is_err());
        registry
            .accept(&second, project, 7, Some(("p1", &edl)))
            .unwrap();
        let stopped = registry
            .stop(RunIdentity {
                run_id: run,
                project_id: project,
                revision: 7,
            })
            .unwrap();
        assert!(stopped.accepted && stopped.in_flight);
        let receipt = registry.complete(&second, "p2", &edl).unwrap();
        assert!(receipt.stop_after_task);
        let third = task(run, project, 3, Some(second.task_id), Some("p2"));
        assert!(registry
            .accept(&third, project, 7, Some(("p2", &edl)))
            .is_err());
    }
    #[test]
    fn built_in_role_is_enforced_before_external_request() {
        let task = task(Uuid::new_v4(), Uuid::new_v4(), 1, None, None);
        let good = format!(
            "Role and guidance: {}",
            serde_json::json!({"role":task.role.label(),"builtIn":task.role.instruction(),"project":"Keep pauses."})
        );
        assert!(task.validate_brief(&good).is_ok());
        assert!(task
            .validate_brief(&good.replace("Picture editor", "Director"))
            .is_err());
        assert!(task
            .validate_brief(&good.replace("Keep pauses.", &"x".repeat(601)))
            .is_err());
        assert!(task.validate_brief("No role").is_err());
    }
    #[test]
    fn failure_closes_run_and_registry_bounds_replay_window() {
        let registry = CrewRegistry::default();
        let project = Uuid::new_v4();
        for _ in 0..20 {
            let first = task(Uuid::new_v4(), project, 1, None, None);
            registry.accept(&first, project, 7, None).unwrap();
            registry.fail(&first);
            assert!(registry.accept(&first, project, 7, None).is_err());
        }
        assert_eq!(registry.0.lock().unwrap().len(), WINDOW);
    }
}

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};
use studiocut_ai::{create_project as create, project_file::ProjectFile, Project};
use tauri::State;
use tauri_plugin_dialog::DialogExt;

#[derive(Default)]
struct Workspace(
    Mutex<Option<Project>>,
    Mutex<studiocut_ai::timeline::History>,
    // Remembered project file: set by open/save so autosave can write
    // without opening a dialog. `None` until the project is saved once.
    Mutex<Option<ProjectFile>>,
    // Distinguishes close/reopen of the same project ID and revision.
    AtomicU64,
);

impl Workspace {
    fn generation(&self) -> u64 {
        self.3.load(Ordering::Relaxed)
    }
    fn replace_session(
        &self,
        project: Project,
        file: Option<ProjectFile>,
        expected: Option<u64>,
    ) -> Result<(), String> {
        let mut current = self.0.lock().map_err(|e| e.to_string())?;
        if expected.is_some_and(|generation| generation != self.generation()) {
            return Err("Project session changed before the operation completed".into());
        }
        let mut history = self.1.lock().map_err(|e| e.to_string())?;
        let mut path = self.2.lock().map_err(|e| e.to_string())?;
        *current = Some(project);
        *history = Default::default();
        *path = file;
        self.3.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
    fn close(&self, id: uuid::Uuid, revision: u64) -> Result<(), String> {
        let mut current = self.0.lock().map_err(|e| e.to_string())?;
        if current
            .as_ref()
            .is_none_or(|project| project.id != id || project.revision != revision)
        {
            return Err("Project changed; review the current edit before closing".into());
        }
        let mut history = self.1.lock().map_err(|e| e.to_string())?;
        let mut path = self.2.lock().map_err(|e| e.to_string())?;
        *current = None;
        *history = Default::default();
        *path = None;
        self.3.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
    fn save_snapshot(&self) -> Result<(Project, u64, Option<ProjectFile>), String> {
        let current = self.0.lock().map_err(|e| e.to_string())?;
        let file = self.2.lock().map_err(|e| e.to_string())?;
        Ok((
            current.clone().ok_or("No project is open")?,
            self.generation(),
            file.clone(),
        ))
    }
    fn remember_file(&self, generation: u64, file: ProjectFile) -> Result<(), String> {
        let current = self.0.lock().map_err(|e| e.to_string())?;
        if current.is_none() || generation != self.generation() {
            return Err(
                "The original project operation finished, but its session is no longer open".into(),
            );
        }
        *self.2.lock().map_err(|e| e.to_string())? = Some(file);
        Ok(())
    }
}

#[derive(serde::Serialize)]
struct OpenResult {
    project: Project,
    path: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryInfo {
    backup_path: String,
    backup_modified_ms: u64,
    project_modified_ms: u64,
}

fn analysis_snapshot(
    state: &State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
) -> Result<Project, String> {
    let current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    if project.id != project_id || project.revision != revision {
        return Err("Project changed; run analysis again".into());
    }
    Ok(project.clone())
}

#[derive(Default)]
struct AiState {
    crew_registry: studiocut_ai::crew_flow::CrewRegistry,
    credentials: studiocut_ai::credentials::Credentials,
    director: studiocut_ai::director::Director,
}

/// Only a single-use Live session token enters the WebView.
#[tauri::command]
async fn gemini_live_token(
    app: tauri::AppHandle,
    config: studiocut_ai::director::Config,
    consent: bool,
) -> Result<String, String> {
    use studiocut_ai::credentials::Provider;
    use tauri::Manager;
    license_gate(&app)?;
    if !consent || config.provider != Provider::Gemini {
        return Err("Select Gemini and approve the Live session first".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let ai = app.state::<AiState>();
        let key = ai.credentials.get(Provider::Gemini, &config.scope()?)?;
        let client = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "Live client unavailable")?;
        let response = client
            .post("https://generativelanguage.googleapis.com/v1beta/auth_tokens")
            .header("x-goog-api-key", key.as_str())
            .json(&serde_json::json!({"uses": 1}))
            .send()
            .map_err(|_| "Could not reach Gemini Live")?;
        if !response.status().is_success() {
            return Err(format!("Live session refused ({})", response.status()));
        }
        let token: serde_json::Value = response.json().map_err(|_| "Invalid Live response")?;
        token["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "Missing Live session token".to_string())
    })
    .await
    .map_err(|_| "Live session task failed".to_string())?
}

#[tauri::command]
fn director_context(
    state: State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    scope: Option<studiocut_ai::director::ContextScope>,
) -> Result<studiocut_ai::director::Context, String> {
    studiocut_ai::director::context_scoped(
        &analysis_snapshot(&state, project_id, revision)?,
        &scope.unwrap_or_default(),
    )
}

#[tauri::command]
async fn director_credential(
    app: tauri::AppHandle,
    config: studiocut_ai::director::Config,
    key: Option<String>,
    storage: Option<studiocut_ai::credentials::Storage>,
) -> Result<(), String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AiState>();
        let scope = config.scope()?;
        match key {
            Some(key) => state.credentials.set(
                config.provider,
                &scope,
                key,
                storage.ok_or("Choose OS or session-only storage")?,
            ),
            None => state.credentials.delete(config.provider, &scope),
        }
    })
    .await
    .map_err(|_| "Credential task failed".to_string())?
}

/// User-triggered discovery. No keys, prompt, files or project fields.
#[tauri::command]
async fn director_resources(
    endpoint: String,
) -> Result<studiocut_ai::director::resources::Resources, String> {
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::director::resources::inspect(&endpoint)
    })
    .await
    .map_err(|_| "Local inventory task failed".to_string())
}

/// Local-only inspection: no network, provider generation, media or keys are sent.
#[tauri::command]
async fn director_readiness(
    app: tauri::AppHandle,
    config: studiocut_ai::director::Config,
) -> Result<studiocut_ai::director::DirectorReadiness, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let ai = app.state::<AiState>();
        studiocut_ai::director::director_readiness(&ai.credentials, &config)
    })
    .await
    .map_err(|_| "Credential readiness task failed".to_string())
}

fn license_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("license.txt"))
}

fn license_gate(app: &tauri::AppHandle) -> Result<(), String> {
    let status = studiocut_ai::license::ensure_licensed(&license_path(app)?)?;
    if !status.licensed {
        return Err(format!(
            "License required. Activate a license for machine fingerprint {} in Settings.",
            status.fingerprint
        ));
    }
    Ok(())
}

#[tauri::command]
fn license_status(app: tauri::AppHandle) -> Result<studiocut_ai::license::LicenseStatus, String> {
    studiocut_ai::license::ensure_licensed(&license_path(&app)?)
}

#[tauri::command]
async fn license_activate(
    app: tauri::AppHandle,
    text: String,
) -> Result<studiocut_ai::license::LicenseInfo, String> {
    let path = license_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || studiocut_ai::license::activate(&path, &text))
        .await
        .map_err(|_| "License task failed".to_string())?
}

#[tauri::command]
async fn license_deactivate(app: tauri::AppHandle) -> Result<(), String> {
    let path = license_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || studiocut_ai::license::deactivate(&path))
        .await
        .map_err(|_| "License task failed".to_string())?
}

#[tauri::command]
async fn director_propose(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    config: studiocut_ai::director::Config,
    instruction: String,
    consent: bool,
    mode: String,
    previous_proposal_id: Option<String>,
    previous_edl: Option<studiocut_ai::edl::Edl>,
    learned_preferences: Option<String>,
    vision: studiocut_ai::director::VisionRequest,
    scope: Option<studiocut_ai::director::ContextScope>,
    crew_task: Option<studiocut_ai::crew_flow::TaskEnvelope>,
    crew_events: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<studiocut_ai::director::Proposal, String> {
    use tauri::Manager;
    license_gate(&app)?;
    if mode != "edit" && mode != "titles" {
        return Err("Director mode must be \"edit\" or \"titles\"".into());
    }
    // A revision needs both the previous id and its EDL; with only one
    // present, both are ignored and the proposal starts fresh.
    let previous = match (previous_proposal_id, previous_edl) {
        (Some(id), Some(edl)) => Some(studiocut_ai::director::PreviousProposal {
            summary: edl.summary.clone(),
            id,
            edl,
        }),
        _ => None,
    };
    let project = analysis_snapshot(&state, project_id, revision)?;
    if crew_task.is_some() && mode != "edit" {
        return Err("Crew task requires edit mode".into());
    }
    // Tauri Channel implements CommandArg directly, not Deserialize. An
    // optional JavaScriptChannelId is the documented nested/optional form.
    let crew_events =
        crew_events.map(|id| id.channel_on::<_, studiocut_ai::crew_flow::NativeEvent>(webview));
    tauri::async_runtime::spawn_blocking(move || {
        use studiocut_ai::crew_flow::{NativeEvent, NativePhase};
        let ai = app.state::<AiState>();
        let publish = |task: &studiocut_ai::crew_flow::TaskEnvelope, phase: NativePhase| {
            if let Some(channel) = &crew_events {
                let _ = channel.send(NativeEvent::new(task, phase));
            }
        };
        if let Some(task) = &crew_task {
            task.validate_brief(&instruction)?;
            ai.crew_registry.accept(
                task,
                project_id,
                revision,
                previous.as_ref().map(|p| (p.id.as_str(), &p.edl)),
            )?;
            publish(task, NativePhase::Admitted);
        }
        let result = ai.director.propose_scoped(
            &ai.credentials,
            &project,
            config,
            instruction,
            consent,
            mode.as_str(),
            previous,
            learned_preferences,
            vision,
            scope.unwrap_or_default(),
        );
        match (crew_task, result) {
            (Some(task), Ok(mut proposal)) => {
                let outcome = (|| {
                    let current = app.state::<Workspace>();
                    analysis_snapshot(&current, project_id, revision)?;
                    ai.crew_registry
                        .complete(&task, &proposal.trace.request_id, &proposal.edl)
                })();
                match outcome {
                    Ok(receipt) => {
                        publish(&task, NativePhase::ResultReady);
                        proposal.crew_receipt = Some(receipt);
                        Ok(proposal)
                    }
                    Err(error) => {
                        ai.crew_registry.fail(&task);
                        publish(&task, NativePhase::Failed);
                        Err(error)
                    }
                }
            }
            (Some(task), Err(error)) => {
                ai.crew_registry.fail(&task);
                publish(&task, NativePhase::Failed);
                Err(error)
            }
            (None, result) => result,
        }
    })
    .await
    .map_err(|_| "Director task failed".to_string())?
}

#[tauri::command]
fn crew_stop(
    app: tauri::AppHandle,
    run: studiocut_ai::crew_flow::RunIdentity,
) -> Result<studiocut_ai::crew_flow::StopReceipt, String> {
    use tauri::Manager;
    app.state::<AiState>().crew_registry.stop(run)
}

/// List chat models for a Director provider. The API key is per-call
/// only — it is never stored. Static lists (Claude/Bedrock) and the
/// empty Vertex list come with a note; see director::list_director_models.
#[tauri::command]
async fn list_director_models(
    request: studiocut_ai::director::DirectorModelsRequest,
) -> Result<studiocut_ai::director::DirectorModelsResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::director::list_director_models(&request)
    })
    .await
    .map_err(|_| "Director model list failed".to_string())?
}

/// Grab one PNG frame from a video clip at `at_seconds` (seconds into
/// the clip) and return it as a base64 data URL.
#[tauri::command]
async fn extract_thumbnail(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    at_seconds: f64,
) -> Result<String, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::thumbnail::extract_thumbnail(&project, clip_id, at_seconds)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Vision preview: whether the Director would send footage frames
/// for a vision request, and which frames, without extracting
/// anything or calling a provider.
#[tauri::command]
async fn director_vision_preview(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    config: studiocut_ai::director::Config,
    vision: studiocut_ai::director::VisionRequest,
    scope: Option<studiocut_ai::director::ContextScope>,
) -> Result<studiocut_ai::director::VisionPreview, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    studiocut_ai::director::vision_preview_scoped(
        &project,
        &config,
        &vision,
        &scope.unwrap_or_default(),
    )
}

#[tauri::command]
fn director_apply(state: State<Workspace>, edl: studiocut_ai::edl::Edl) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    let next = studiocut_ai::edl::apply(
        project,
        &edl,
        &mut *state.1.lock().map_err(|e| e.to_string())?,
    )?;
    *current = Some(next.clone());
    Ok(next)
}

/// Loudness of one clip (ffmpeg loudnorm), with a suggested gain to
/// reach −14 LUFS. Suggestion only — audio is never modified.
#[tauri::command]
async fn measure_loudness(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
) -> Result<studiocut_ai::agents::Loudness, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::agents::measure_loudness(&project, clip_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn detect_silence(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    settings: studiocut_ai::analysis::SilenceSettings,
) -> Result<Vec<studiocut_ai::analysis::Cut>, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::analysis::detect(&project, clip_id, settings)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Scene detection (heuristic — ffmpeg scene filter + luma stats, no
/// ML, no face detection). Threshold 0.1–0.9, default 0.4.
#[tauri::command]
async fn detect_scenes(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    threshold: f64,
) -> Result<Vec<studiocut_ai::analysis::Scene>, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::analysis::detect_scenes(&project, clip_id, threshold)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Filler-word cuts for a word-timestamped transcript. The language is
/// not passed: both the English and Hindi/Hinglish filler sets apply,
/// so a mixed transcript is covered either way.
#[tauri::command]
async fn detect_filler_cuts(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    words: Vec<studiocut_ai::transcription::TimedText>,
) -> Result<Vec<studiocut_ai::analysis::Cut>, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::transcription::filler_cuts(&project, clip_id, &words, "")
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Colour scopes for one clip frame (approximate by default —
/// computed from a sample frame no wider than 320 px; a grading aid,
/// not a broadcast measurement. Full-resolution sampling analyses
/// the native frame instead).
#[tauri::command]
async fn analyze_scopes(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    at_seconds: f64,
    full_resolution: bool,
) -> Result<studiocut_ai::scopes::ScopeData, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::scopes::analyze_scopes(&project, clip_id, at_seconds, full_resolution)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Proxy status for one asset. The original media is never modified.
#[tauri::command]
async fn proxy_status(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
    id: uuid::Uuid,
) -> Result<studiocut_ai::proxy::ProxyStatus, String> {
    use tauri::Manager;
    let asset = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .and_then(|p| p.assets.iter().find(|a| a.id == id))
        .cloned()
        .ok_or("Asset not in current project")?;
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("media");
    Ok(tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::proxy::proxy_status(&root, &asset)
    })
    .await
    .map_err(|e| e.to_string())?)
}

/// Generate (or regenerate) the 540p proxy for a video asset. The
/// original file is only read, never written.
#[tauri::command]
async fn generate_proxy(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
    id: uuid::Uuid,
    preference: String,
) -> Result<studiocut_ai::proxy::ProxyStatus, String> {
    use tauri::Manager;
    let asset = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .and_then(|p| p.assets.iter().find(|a| a.id == id))
        .cloned()
        .ok_or("Asset not in current project")?;
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("media");
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::proxy::generate_proxy(&root, &asset, &preference)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Delete an asset's proxy and its state record. The original media is
/// never touched.
#[tauri::command]
async fn delete_proxy(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
    id: uuid::Uuid,
) -> Result<studiocut_ai::proxy::ProxyStatus, String> {
    use tauri::Manager;
    let asset = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .and_then(|p| p.assets.iter().find(|a| a.id == id))
        .cloned()
        .ok_or("Asset not in current project")?;
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("media");
    tauri::async_runtime::spawn_blocking(move || studiocut_ai::proxy::delete_proxy(&root, &asset))
        .await
        .map_err(|e| e.to_string())?
}

/// Resolve the ready proxy file for preview use. Callers fall back to
/// the original media when this errors.
#[tauri::command]
fn proxy_playback_source(
    app: tauri::AppHandle,
    state: State<Workspace>,
    id: uuid::Uuid,
) -> Result<String, String> {
    use tauri::Manager;
    let current = state.0.lock().map_err(|e| e.to_string())?;
    let asset = current
        .as_ref()
        .and_then(|p| p.assets.iter().find(|a| a.id == id))
        .ok_or("Asset not in current project")?;
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("media");
    let path = studiocut_ai::proxy::proxy_source(&root, asset)?;
    app.asset_protocol_scope()
        .allow_file(&path)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Speaker-turn hints for a word-timestamped transcript (heuristic —
/// pause-based, not machine learning; see ai_gaps::diarize_clip).
#[tauri::command]
async fn detect_speakers(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    words: Vec<studiocut_ai::transcription::TimedText>,
    min_pause_secs: f64,
) -> Result<studiocut_ai::ai_gaps::DiarizationResult, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::ai_gaps::diarize_clip(&project, clip_id, &words, min_pause_secs)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Music beat detection (heuristic — energy-based onset detection,
/// not machine learning; see ai_gaps::detect_beats_clip).
#[tauri::command]
async fn detect_beats(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
) -> Result<studiocut_ai::ai_gaps::BeatResult, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::ai_gaps::detect_beats_clip(&project, clip_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Centre-crop reframe plan for a portrait/square target. No face
/// is detected by this plan itself; face tracking is available
/// separately (see ai_gaps::reframe_face_track_clip).
#[tauri::command]
async fn reframe_clip(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    target: String,
    focus_x: Option<f64>,
    focus_y: Option<f64>,
) -> Result<studiocut_ai::ai_gaps::ReframePlan, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::ai_gaps::reframe_clip(&project, clip_id, &target, focus_x, focus_y)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Motion-weighted reframe plan for a portrait/square target: the
/// crop centres on the highest-motion region, falling back to the
/// centre crop for static frames. No face is detected or tracked by
/// this plan; face tracking is available separately (see
/// ai_gaps::reframe_face_track_clip).
#[tauri::command]
async fn reframe_motion_clip(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    target: String,
    at_seconds: f64,
) -> Result<studiocut_ai::ai_gaps::ReframePlan, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::ai_gaps::reframe_motion_clip(&project, clip_id, &target, at_seconds)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Face-tracked reframe plan for a portrait/square target: the crop
/// centre follows the one face detected consistently across the clip
/// (see ai_gaps::reframe_face_track_clip). When no face is found
/// consistently, the plan falls back to the motion-weighted reframe
/// and says so.
#[tauri::command]
async fn reframe_face_track(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    target: String,
) -> Result<studiocut_ai::ai_gaps::ReframePlan, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::ai_gaps::reframe_face_track_clip(&project, clip_id, &target)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Whether local whisper.cpp exposes speaker segmentation, and which
/// diarization method StudioCut AI uses.
#[tauri::command]
fn diarization_capability() -> studiocut_ai::ai_gaps::DiarizationCapability {
    studiocut_ai::ai_gaps::diarization_capability()
}

/// Whether face tracking is available for auto-reframe, and which
/// reframe method StudioCut AI uses.
#[tauri::command]
fn reframe_capability() -> studiocut_ai::ai_gaps::ReframeCapability {
    studiocut_ai::ai_gaps::reframe_capability()
}

/// Auto rough cut: merges silence, filler and low-energy cuts the
/// user already ran, protecting the hook (scene scores pick the hook;
/// see analysis::rough_cut). Pure combination — it does not re-run
/// transcription or silence.
#[tauri::command]
fn rough_cut(
    state: State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    silence: Vec<studiocut_ai::analysis::Cut>,
    fillers: Vec<studiocut_ai::analysis::Cut>,
    low_energy: Vec<studiocut_ai::analysis::Cut>,
    scenes: Vec<studiocut_ai::analysis::SceneCut>,
) -> Result<studiocut_ai::analysis::RoughCut, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    let total = silence.len() + fillers.len() + low_energy.len() + scenes.len();
    if total > 2000
        || silence
            .iter()
            .chain(&fillers)
            .chain(&low_energy)
            .any(|c| c.start >= c.end)
        || scenes.iter().any(|s| s.start >= s.end)
    {
        return Err("Rough-cut inputs must be valid ranges (at most 2000 total)".into());
    }
    Ok(studiocut_ai::analysis::rough_cut(
        &silence,
        &fillers,
        &low_energy,
        &scenes,
        project.settings.fps,
    ))
}

/// Move one media asset into a named bin ("" = Unsorted). Bins live in
/// the project file only; a reimport/relink resets the bin.
#[tauri::command]
fn set_asset_bin(
    state: State<Workspace>,
    asset_id: uuid::Uuid,
    bin: String,
) -> Result<Project, String> {
    let bin = bin.trim().to_string();
    if bin.contains('\0') || bin.encode_utf16().count() > 80 {
        return Err("Bin name must be 1–80 characters".into());
    }
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    let mut next = project.clone();
    let asset = next
        .assets
        .iter_mut()
        .find(|a| a.id == asset_id)
        .ok_or("Media not found")?;
    let procedural = asset.kind == "scene3d";
    asset.bin = bin;
    next.revision = next.revision.checked_add(1).ok_or("Revision overflow")?;
    next.validate()?;
    let next = if procedural {
        state
            .1
            .lock()
            .map_err(|e| e.to_string())?
            .apply_scene_change(project, next)?
    } else {
        next
    };
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
async fn transcription_status(binary: String, model: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::transcription::local_available(&binary, &model)?;
        Ok("Local transcription ready".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_transcription_models(
    request: studiocut_ai::transcription::ModelsRequest,
) -> Result<Vec<studiocut_ai::transcription::ListedModel>, String> {
    tauri::async_runtime::spawn_blocking(move || studiocut_ai::transcription::list_models(&request))
        .await
        .map_err(|_| "Model list task failed".to_string())?
}

#[tauri::command]
async fn transcribe_clip(
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    options: studiocut_ai::transcription::TranscriptionOptions,
) -> Result<studiocut_ai::transcription::Transcript, String> {
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::transcription::transcribe(&project, clip_id, options)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn ripple_delete(
    state: State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    cuts: Vec<studiocut_ai::analysis::Cut>,
) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    if project.id != project_id {
        return Err("Project changed; run analysis again".into());
    }
    let candidate = studiocut_ai::analysis::ripple(project, &cuts, revision)?;
    let next =
        state
            .1
            .lock()
            .map_err(|e| e.to_string())?
            .apply(project, candidate.tracks, revision)?;
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
fn add_captions(
    state: State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    clip_id: uuid::Uuid,
    transcript: studiocut_ai::transcription::Transcript,
    preset: String,
) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    if project.id != project_id || project.revision != revision {
        return Err("Project changed; transcribe again".into());
    }
    let mut tracks = project.tracks.clone();
    tracks.push(studiocut_ai::transcription::caption_track(
        project,
        clip_id,
        &transcript,
        &preset,
    )?);
    let next = state
        .1
        .lock()
        .map_err(|e| e.to_string())?
        .apply(project, tracks, revision)?;
    *current = Some(next.clone());
    Ok(next)
}

/// Embedded procedural source: no media import, probing or decoding.
#[tauri::command]
fn create_scene3d(
    state: State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    name: String,
    scene: studiocut_ai::scene3d::Scene3D,
) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    if project.id != project_id || project.revision != revision {
        return Err("Project changed; reopen the Scene3D draft.".into());
    }
    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as u64;
    let mut next = studiocut_ai::scene3d::create_scene_asset(
        project,
        uuid::Uuid::new_v4(),
        &name,
        scene,
        created_at,
    )?;
    next.revision = revision.checked_add(1).ok_or("Revision overflow")?;
    let next = state
        .1
        .lock()
        .map_err(|e| e.to_string())?
        .apply_scene_change(project, next)?;
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
fn update_scene3d(
    state: State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    asset_id: uuid::Uuid,
    scene: studiocut_ai::scene3d::Scene3D,
) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    if project.id != project_id || project.revision != revision {
        return Err("Project changed; reopen the Scene3D draft.".into());
    }
    let mut next = studiocut_ai::scene3d::update_scene_asset(project, asset_id, scene)?;
    next.revision = revision.checked_add(1).ok_or("Revision overflow")?;
    let next = state
        .1
        .lock()
        .map_err(|e| e.to_string())?
        .apply_scene_change(project, next)?;
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
fn edit_timeline(
    state: State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    tracks: Option<Vec<studiocut_ai::timeline::Track>>,
    undo: Option<bool>,
) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    if project.id != project_id || project.revision != revision {
        return Err("Project changed; retry the edit".into());
    }
    let mut history = state.1.lock().map_err(|e| e.to_string())?;
    let next = match (tracks, undo) {
        (Some(tracks), None) => history.apply(project, tracks, revision)?,
        (None, Some(undo)) => history.travel(project, undo)?,
        _ => return Err("Invalid timeline edit".into()),
    };
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
fn set_render_settings(
    state: State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    settings: studiocut_ai::render_settings::RenderSettings,
) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    if project.id != project_id {
        return Err("Project changed; retry the mix/reframe edit".into());
    }
    let next = state
        .1
        .lock()
        .map_err(|e| e.to_string())?
        .apply_render_settings(project, settings, revision)?;
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
fn set_markers(
    state: State<Workspace>,
    markers: Vec<studiocut_ai::Marker>,
) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    let next = studiocut_ai::set_markers(project, markers)?;
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
fn rename_asset(
    state: State<Workspace>,
    asset_id: uuid::Uuid,
    name: String,
) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    let procedural = project
        .assets
        .iter()
        .any(|a| a.id == asset_id && a.kind == "scene3d");
    let next = studiocut_ai::rename_asset(project, asset_id, name)?;
    let next = if procedural {
        state
            .1
            .lock()
            .map_err(|e| e.to_string())?
            .apply_scene_change(project, next)?
    } else {
        next
    };
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
fn remove_asset(state: State<Workspace>, asset_id: uuid::Uuid) -> Result<Project, String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    let procedural = project
        .assets
        .iter()
        .any(|a| a.id == asset_id && a.kind == "scene3d");
    let next = studiocut_ai::remove_asset(project, asset_id)?;
    let next = if procedural {
        state
            .1
            .lock()
            .map_err(|e| e.to_string())?
            .apply_scene_change(project, next)?
    } else {
        next
    };
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
async fn relink_asset(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
    asset_id: uuid::Uuid,
    path: String,
) -> Result<Project, String> {
    use tauri::Manager;
    let original = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or("No project is open")?;
    let asset = original
        .assets
        .iter()
        .find(|a| a.id == asset_id)
        .ok_or("Media not found")?;
    if asset.kind == "scene3d" {
        return Err("Scene3D is embedded; edit its definition instead of relinking a file.".into());
    }
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("media");
    let probed = tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::media::import_media(&root, std::path::Path::new(&path))
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    let project = current.as_ref().ok_or("No project is open")?;
    if project != &original {
        return Err("Project changed while relinking media; retry.".into());
    }
    let next = studiocut_ai::relink_asset(project, asset_id, probed)?;
    *current = Some(next.clone());
    Ok(next)
}

#[tauri::command]
async fn media_missing(state: State<'_, Workspace>) -> Result<Vec<uuid::Uuid>, String> {
    let project = state.0.lock().map_err(|e| e.to_string())?.as_ref().cloned();
    tauri::async_runtime::spawn_blocking(move || {
        Ok(project
            .as_ref()
            .map(studiocut_ai::missing_assets)
            .unwrap_or_default())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn playback_source(
    app: tauri::AppHandle,
    state: State<Workspace>,
    id: uuid::Uuid,
) -> Result<String, String> {
    use tauri::Manager;
    let current = state.0.lock().map_err(|e| e.to_string())?;
    let asset = current
        .as_ref()
        .and_then(|p| p.assets.iter().find(|a| a.id == id))
        .ok_or("Asset not in current project")?;
    let path = studiocut_ai::media::verified_source(asset)?;
    app.asset_protocol_scope()
        .allow_file(&path)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn audio_chunk(
    state: State<'_, Workspace>,
    id: uuid::Uuid,
    start: f64,
    duration: f64,
) -> Result<Vec<u8>, String> {
    let asset = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .and_then(|p| p.assets.iter().find(|a| a.id == id))
        .cloned()
        .ok_or("Asset not in current project")?;
    tauri::async_runtime::spawn_blocking(move || {
        studiocut_ai::media::audio_chunk(&asset, start, duration)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn create_project(
    name: String,
    width: u32,
    height: u32,
    fps: u32,
    state: State<Workspace>,
) -> Result<Project, String> {
    let project = create(name, width, height, fps)?;
    state.replace_session(project.clone(), None, None)?;
    Ok(project)
}

#[tauri::command]
async fn open_project(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
) -> Result<Option<OpenResult>, String> {
    let generation = state.generation();
    let opened = tauri::async_runtime::spawn_blocking(
        move || -> Result<Option<(Project, ProjectFile)>, String> {
            let Some(selected) = app
                .dialog()
                .file()
                .add_filter("StudioCut project", &["studiocut"])
                .blocking_pick_file()
            else {
                return Ok(None);
            };
            let path = selected.into_path().map_err(|e| e.to_string())?;
            ProjectFile::open(&path).map(Some)
        },
    )
    .await
    .map_err(|e| e.to_string())??;
    if let Some((project, file)) = opened {
        let path = file.path.to_string_lossy().into_owned();
        state.replace_session(project.clone(), Some(file), Some(generation))?;
        return Ok(Some(OpenResult { project, path }));
    }
    Ok(None)
}

#[tauri::command]
async fn open_project_path(state: State<'_, Workspace>, path: String) -> Result<Project, String> {
    let path = std::path::PathBuf::from(path);
    let generation = state.generation();
    let (project, file) = tauri::async_runtime::spawn_blocking(move || ProjectFile::open(&path))
        .await
        .map_err(|e| e.to_string())??;
    state.replace_session(project.clone(), Some(file), Some(generation))?;
    Ok(project)
}

#[tauri::command]
fn close_project(
    state: State<Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
) -> Result<(), String> {
    state.close(project_id, revision)
}

fn recovery_root(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("project-recovery"))
}

#[tauri::command]
async fn save_project(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
) -> Result<Option<String>, String> {
    let (project, generation, _) = state.save_snapshot()?;
    let saved =
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<ProjectFile>, String> {
            let Some(selected) = app
                .dialog()
                .file()
                .add_filter("StudioCut project", &["studiocut"])
                .set_file_name("Untitled.studiocut")
                .blocking_save_file()
            else {
                return Ok(None);
            };
            let path = selected.into_path().map_err(|e| e.to_string())?;
            Ok(Some(ProjectFile::save_new(&project, &path)?))
        })
        .await
        .map_err(|e| e.to_string())??;
    if let Some(file) = saved {
        let path = file.path.to_string_lossy().into_owned();
        state.remember_file(generation, file)?;
        Ok(Some(path))
    } else {
        Ok(None)
    }
}

/// Save exactly the captured snapshot; app-owned backup precedes replacement.
/// A stale disk baseline never silently overwrites another writer's edits.
#[tauri::command]
async fn save_project_silent(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
) -> Result<Option<String>, String> {
    let (project, generation, file) = state.save_snapshot()?;
    let Some(mut file) = file else {
        return Ok(None);
    };
    let root = recovery_root(&app)?;
    let (file, result) = tauri::async_runtime::spawn_blocking(move || {
        let result = file.save(&root, &project);
        (file, result)
    })
    .await
    .map_err(|e| e.to_string())?;
    let path = file.path.to_string_lossy().into_owned();
    state.remember_file(generation, file)?;
    result?;
    Ok(Some(path))
}

fn active_project_file(state: &State<Workspace>, path: &str) -> Result<(ProjectFile, u64), String> {
    let (_, generation, file) = state.save_snapshot()?;
    let file = file.ok_or("No saved project")?;
    let requested = std::path::Path::new(path);
    if requested != file.path && requested.canonicalize().ok().as_ref() != Some(&file.path) {
        return Err("Project changed; reopen to inspect recovery.".into());
    }
    Ok((file, generation))
}

#[tauri::command]
fn check_recovery(
    app: tauri::AppHandle,
    state: State<Workspace>,
    path: String,
) -> Result<Option<RecoveryInfo>, String> {
    let (file, _) = active_project_file(&state, &path)?;
    let Some(backup) = file.pending_recovery(&recovery_root(&app)?)? else {
        return Ok(None);
    };
    let modified_ms = |p: &std::path::Path| -> u64 {
        std::fs::metadata(p)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64)
    };
    Ok(Some(RecoveryInfo {
        backup_path: backup.to_string_lossy().into_owned(),
        backup_modified_ms: modified_ms(&backup),
        project_modified_ms: modified_ms(&file.path),
    }))
}

#[tauri::command]
async fn recover_project(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
    path: String,
) -> Result<Project, String> {
    let (mut file, generation) = active_project_file(&state, &path)?;
    let root = recovery_root(&app)?;
    let (project, file) = tauri::async_runtime::spawn_blocking(move || {
        let project = file.recover(&root)?;
        Ok::<_, String>((project, file))
    })
    .await
    .map_err(|e| e.to_string())??;
    state.replace_session(project.clone(), Some(file), Some(generation))?;
    Ok(project)
}

#[tauri::command]
fn discard_recovery(
    app: tauri::AppHandle,
    state: State<Workspace>,
    path: String,
) -> Result<(), String> {
    let (mut file, generation) = active_project_file(&state, &path)?;
    file.discard_recovery(&recovery_root(&app)?)?;
    state.remember_file(generation, file)?;
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SetupStatus {
    ffmpeg: bool,
    ffprobe: bool,
    whisper_cli: bool,
    whisper_model: bool,
    detail: String,
    ffmpeg_path: String,
    ffprobe_path: String,
    ffmpeg_error: String,
    ffprobe_error: String,
}

/// Outcome of probing one external tool: whether it runs, the exact path
/// that was tried, and why it failed. The setup panel shows the path and
/// the reason when a tool is missing, so a bundled sidecar that is present
/// but not runnable is distinguishable from one that was never found.
struct ToolProbe {
    ok: bool,
    path: String,
    error: String,
}

fn tool_runs(command: &str, version_arg: &str) -> ToolProbe {
    // A console sidecar spawned from the GUI app must not allocate a
    // console window and must not inherit the parent's console handles:
    // the release app runs with windows_subsystem = "windows", so it has
    // no console. media::run spawns the same tools with CREATE_NO_WINDOW
    // and a null stdin; this probe does the same, so the check tests the
    // binary the way the app itself would run it.
    //
    // The version flag is single-dash for FFmpeg/ffprobe: they reject the
    // double-dash form ("Unrecognized option '-version'", ffmpeg exits 8,
    // ffprobe exits 1), while `-version` exits 0. The whisper probe keeps
    // its existing `--version` argument.
    let mut cmd = std::process::Command::new(command);
    cmd.arg(version_arg)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    match cmd.status() {
        Ok(status) if status.success() => ToolProbe {
            ok: true,
            path: command.to_string(),
            error: String::new(),
        },
        Ok(status) => ToolProbe {
            ok: false,
            path: command.to_string(),
            error: match status.code() {
                Some(code) => format!("exited with code {code}"),
                None => "terminated by signal".to_string(),
            },
        },
        Err(e) => ToolProbe {
            ok: false,
            path: command.to_string(),
            error: format!("could not start: {e}"),
        },
    }
}

/// First-run check: are the external tools the editor needs actually
/// installed? Uses the lib's resolution (bundled sidecar first, then
/// FFMPEG_PATH/FFPROBE_PATH, otherwise the bare name on PATH). No keys,
/// no network, no downloads.
#[tauri::command]
async fn setup_status(binary: String, model: String) -> Result<SetupStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ffmpeg = tool_runs(&studiocut_ai::media::ffmpeg_path(), "-version");
        let ffprobe = tool_runs(&studiocut_ai::media::ffprobe_path(), "-version");
        let whisper_cli = !binary.trim().is_empty() && tool_runs(binary.trim(), "--version").ok;
        let whisper_model =
            !model.trim().is_empty() && std::path::Path::new(model.trim()).is_file();
        let mut missing: Vec<&str> = vec![];
        if !ffmpeg.ok {
            missing.push("FFmpeg");
        }
        if !ffprobe.ok {
            missing.push("FFprobe");
        }
        let mut detail = if missing.is_empty() {
            "Core editing tools ready.".to_string()
        } else {
            format!("Missing: {}.", missing.join(", "))
        };
        if !whisper_cli || !whisper_model {
            detail.push_str(
                " Optional local transcription is not configured. You can edit without Whisper.",
            );
        }
        if !ffmpeg.ok {
            detail.push_str(&format!(
                " FFmpeg resolved to {} ({}).",
                ffmpeg.path, ffmpeg.error
            ));
        }
        if !ffprobe.ok {
            detail.push_str(&format!(
                " FFprobe resolved to {} ({}).",
                ffprobe.path, ffprobe.error
            ));
        }
        Ok(SetupStatus {
            ffmpeg: ffmpeg.ok,
            ffprobe: ffprobe.ok,
            whisper_cli,
            whisper_model,
            detail,
            ffmpeg_path: ffmpeg.path,
            ffprobe_path: ffprobe.path,
            ffmpeg_error: ffmpeg.error,
            ffprobe_error: ffprobe.error,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct ImportResult {
    project: Project,
    errors: Vec<String>,
}

#[tauri::command]
async fn import_media(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
    paths: Option<Vec<String>>,
) -> Result<Option<ImportResult>, String> {
    use tauri::Manager;
    let original = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or("Create or open a project first")?;
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("media");
    let snapshot = original.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<ImportResult>, String> {
            let paths = match paths {
                Some(paths) => paths.into_iter().map(std::path::PathBuf::from).collect(),
                None => {
                    let Some(files) = app
                        .dialog()
                        .file()
                        .set_title("Import local media")
                        .blocking_pick_files()
                    else {
                        return Ok(None);
                    };
                    files
                        .into_iter()
                        .map(|p| p.into_path().map_err(|e| e.to_string()))
                        .collect::<Result<Vec<_>, _>>()?
                }
            };
            if paths.is_empty() || paths.len() > 100 {
                return Err("Select 1–100 media files per import".into());
            }
            let mut project = snapshot;
            let mut errors = Vec::new();
            for path in paths {
                match studiocut_ai::media::import_media(&root, &path) {
                    Ok(asset) if !project.assets.iter().any(|a| a.id == asset.id) => {
                        let mut next = project.clone();
                        next.schema_version = next.schema_version.max(2);
                        next.revision += 1;
                        next.assets.push(asset);
                        next.validate()?;
                        if serde_json::to_vec_pretty(&next)
                            .map_err(|e| e.to_string())?
                            .len() as u64
                            > studiocut_ai::MAX_PROJECT_BYTES
                        {
                            errors.push(format!("{}: project would exceed 4 MiB", path.display()));
                        } else {
                            project = next;
                        }
                    }
                    Ok(_) => {}
                    Err(error) => errors.push(format!("{}: {error}", path.display())),
                }
            }
            Ok(Some(ImportResult { project, errors }))
        })
        .await
        .map_err(|e| e.to_string())??;
    if let Some(ref result) = result {
        let mut current = state.0.lock().map_err(|e| e.to_string())?;
        if current.as_ref() != Some(&original) {
            return Err("Project changed during import; please retry".into());
        }
        *current = Some(result.project.clone());
    }
    Ok(result)
}

#[tauri::command]
async fn media_preview(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
    id: uuid::Uuid,
) -> Result<studiocut_ai::media::Preview, String> {
    use tauri::Manager;
    let asset = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .and_then(|p| p.assets.iter().find(|a| a.id == id))
        .cloned()
        .ok_or("Asset not in current project")?;
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("media");
    tauri::async_runtime::spawn_blocking(move || studiocut_ai::media::media_preview(&root, &asset))
        .await
        .map_err(|e| e.to_string())?
}

/// Hardware-encoder status for preview proxy work: which encoder
/// proxy generation would use for the saved preference, and whether
/// it is a hardware encoder. Advisory only — it never fails.
#[tauri::command]
fn preview_encoder_status(preference: String) -> studiocut_ai::media::EncoderSelection {
    studiocut_ai::media::preview_encoder_status(&preference)
}

#[tauri::command]
async fn choose_export_path(
    app: tauri::AppHandle,
    container: String,
) -> Result<Option<String>, String> {
    if !matches!(container.as_str(), "mp4" | "mov" | "wav") {
        return Err("Choose MP4, MOV or WAV".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let choice = app
            .dialog()
            .file()
            .add_filter("Media", &[container.as_str()])
            .set_file_name(format!("StudioCut.{container}"))
            .blocking_save_file();
        choice
            .map(|file| {
                file.into_path()
                    .map(|path| path.to_string_lossy().into_owned())
                    .map_err(|e| e.to_string())
            })
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stage native-owned, revision-bound 3D frame inputs. Frames are generated
/// by the very same scene renderer as the interactive program monitor; the
/// edit itself is never flattened, imported or changed.
#[tauri::command]
fn scene_export_begin(
    app: tauri::AppHandle,
    state: State<Workspace>,
    frames: State<studiocut_ai::scene_frames::SceneFrames>,
    project_id: uuid::Uuid,
    revision: u64,
    mut settings: studiocut_ai::filtergraph::ExportSettings,
) -> Result<studiocut_ai::scene_frames::SceneFramePlan, String> {
    use tauri::Manager;
    license_gate(&app)?;
    let project = analysis_snapshot(&state, project_id, revision)?;
    project
        .render_settings
        .apply_to_export(&project, &mut settings);
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("scene-render");
    frames.begin(&project, &settings, &root)
}

#[tauri::command]
async fn scene_export_frame(
    app: tauri::AppHandle,
    state: State<'_, Workspace>,
    project_id: uuid::Uuid,
    revision: u64,
    token: uuid::Uuid,
    asset_id: uuid::Uuid,
    frame: u32,
    png_base64: String,
) -> Result<(), String> {
    use tauri::Manager;
    let project = analysis_snapshot(&state, project_id, revision)?;
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<studiocut_ai::scene_frames::SceneFrames>()
            .push_frame(&project, token, asset_id, frame, &png_base64)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn scene_export_discard(
    frames: State<studiocut_ai::scene_frames::SceneFrames>,
    token: uuid::Uuid,
) -> Result<(), String> {
    frames.cancel(token)
}

#[tauri::command]
fn export_start(
    app: tauri::AppHandle,
    state: State<Workspace>,
    exports: State<studiocut_ai::render::ExportManager>,
    frames: State<studiocut_ai::scene_frames::SceneFrames>,
    project_id: uuid::Uuid,
    revision: u64,
    output: String,
    mut settings: studiocut_ai::filtergraph::ExportSettings,
    scene_token: Option<uuid::Uuid>,
    stem_track_id: Option<uuid::Uuid>,
) -> Result<studiocut_ai::render::Snapshot, String> {
    license_gate(&app)?;
    use tauri::Manager;
    let mut project = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or("No project is open")?;
    if project.id != project_id || project.revision != revision {
        return Err("Project changed; reopen export".into());
    }
    match (settings.is_stem(), stem_track_id) {
        (true, Some(track_id)) if scene_token.is_none() => {
            studiocut_ai::render::isolate_stem(&mut project, track_id)?
        }
        (false, None) => {}
        _ => {
            return Err(
                "WAV stem delivery requires one enabled audio track and no scene lease".into(),
            )
        }
    }
    project
        .render_settings
        .apply_to_export(&project, &mut settings);
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("media");
    let scenes = scene_token
        .map(|token| frames.take(&project, token, &settings))
        .transpose()?;
    exports.start_with_scene_sources(project, output.into(), settings, Some(root), scenes)
}
#[tauri::command]
fn export_status(
    exports: State<studiocut_ai::render::ExportManager>,
    id: Option<uuid::Uuid>,
    after: Option<u64>,
) -> Result<Option<studiocut_ai::render::Snapshot>, String> {
    exports.status(id, after)
}
#[tauri::command]
fn export_progress(
    exports: State<studiocut_ai::render::ExportManager>,
    id: Option<uuid::Uuid>,
    after: Option<u64>,
) -> Result<Option<studiocut_ai::progress_channel::ProgressBatch>, String> {
    exports.progress(id, after)
}
#[tauri::command]
fn export_cancel(
    exports: State<studiocut_ai::render::ExportManager>,
    id: uuid::Uuid,
) -> Result<studiocut_ai::render::Snapshot, String> {
    exports.cancel(id)
}
#[tauri::command]
fn lut_validate(text: String) -> Result<u32, String> {
    studiocut_ai::finishing::validate_cube(&text)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(Workspace::default())
        .manage(AiState::default())
        .manage(studiocut_ai::render::ExportManager::default())
        .manage(studiocut_ai::scene_frames::SceneFrames::default())
        .manage(studiocut_ai::mcp::McpCredentials::default())
        .invoke_handler(tauri::generate_handler![
            scene_export_begin,
            scene_export_frame,
            scene_export_discard,
            export_start,
            choose_export_path,
            export_status,
            export_progress,
            export_cancel,
            lut_validate,
            director_context,
            gemini_live_token,
            director_credential,
            director_readiness,
            director_resources,
            director_propose,
            crew_stop,
            measure_loudness,
            list_director_models,
            extract_thumbnail,
            director_vision_preview,
            director_apply,
            create_project,
            open_project,
            open_project_path,
            close_project,
            save_project,
            save_project_silent,
            check_recovery,
            recover_project,
            discard_recovery,
            setup_status,
            import_media,
            media_preview,
            media_missing,
            rename_asset,
            remove_asset,
            relink_asset,
            set_markers,
            set_render_settings,
            edit_timeline,
            create_scene3d,
            update_scene3d,
            playback_source,
            audio_chunk,
            detect_silence,
            detect_scenes,
            detect_filler_cuts,
            rough_cut,
            set_asset_bin,
            ripple_delete,
            transcription_status,
            list_transcription_models,
            transcribe_clip,
            add_captions,
            license_status,
            license_activate,
            license_deactivate,
            analyze_scopes,
            proxy_status,
            generate_proxy,
            delete_proxy,
            proxy_playback_source,
            preview_encoder_status,
            detect_speakers,
            detect_beats,
            reframe_clip,
            reframe_motion_clip,
            reframe_face_track,
            diarization_capability,
            reframe_capability,
            studiocut_ai::mcp::mcp_list_presets,
            studiocut_ai::mcp::mcp_higgsfield_models,
            studiocut_ai::mcp::mcp_set_credential,
            studiocut_ai::mcp::mcp_test_connection,
            studiocut_ai::mcp::mcp_list_tools,
            studiocut_ai::mcp::mcp_call_tool,
            studiocut_ai::mcp::mcp_higgsfield_submit,
            studiocut_ai::mcp::mcp_higgsfield_status,
            studiocut_ai::mcp::mcp_higgsfield_cancel,
            studiocut_ai::mcp::mcp_download_result,
            studiocut_ai::api_connections::list_api_connections,
            studiocut_ai::api_connections::add_api_connection,
            studiocut_ai::api_connections::update_api_connection,
            studiocut_ai::api_connections::delete_api_connection,
            studiocut_ai::api_connections::test_api_connection,
            studiocut_ai::api_connections::list_connection_models,
            studiocut_ai::mcp::mcp_tool_form_fields,
            studiocut_ai::mcp::mcp_validate_tool_arguments,
            studiocut_ai::mcp::mcp_oauth_discover_higgsfield,
            studiocut_ai::mcp::mcp_oauth_register_client,
            studiocut_ai::mcp::mcp_oauth_pkce_pair,
            studiocut_ai::mcp::mcp_oauth_authorization_url,
            studiocut_ai::mcp::mcp_oauth_exchange_code,
            studiocut_ai::mcp::mcp_oauth_refresh_token
        ])
        .run(tauri::generate_context!())
        .expect("Failed to launch StudioCut AI");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_clears_native_workspace_and_late_save_cannot_rebind_it() {
        let workspace = Workspace::default();
        let dir = tempfile::tempdir().unwrap();
        let project = create("Test".into(), 1920, 1080, 30).unwrap();
        let file = ProjectFile::save_new(&project, &dir.path().join("test.studiocut")).unwrap();
        workspace
            .replace_session(project.clone(), Some(file.clone()), None)
            .unwrap();
        let (_, first_session, _) = workspace.save_snapshot().unwrap();
        assert!(workspace.close(project.id, project.revision + 1).is_err());
        assert!(workspace.save_snapshot().is_ok());
        workspace.close(project.id, project.revision).unwrap();
        assert!(workspace.save_snapshot().is_err());
        assert!(workspace.2.lock().unwrap().is_none());
        assert!(workspace
            .remember_file(first_session, file.clone())
            .is_err());
        workspace
            .replace_session(project.clone(), Some(file.clone()), None)
            .unwrap();
        assert!(workspace.remember_file(first_session, file).is_err());
        assert!(workspace.save_snapshot().is_ok());
    }

    #[test]
    fn tool_runs_reports_ok_for_ffmpeg() {
        // The suite already requires a working FFmpeg (real exports run in
        // the Windows and Linux CI jobs), so the setup probe must agree
        // with it. Regression test: with the double-dash `--version` this
        // probe failed (FFmpeg exits 8 on `--version`); `-version` exits 0.
        let probe = tool_runs(&studiocut_ai::media::ffmpeg_path(), "-version");
        assert!(
            probe.ok,
            "ffmpeg probe failed for {}: {}",
            probe.path, probe.error
        );
    }

    #[test]
    fn tool_runs_reports_missing_binary() {
        let probe = tool_runs("studiocut-ai-no-such-tool", "-version");
        assert!(!probe.ok);
        assert!(!probe.error.is_empty());
        assert_eq!(probe.path, "studiocut-ai-no-such-tool");
    }
}

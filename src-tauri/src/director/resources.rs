//! Read-only local inventory. A loopback server can also list cloud aliases.
use super::{director_models_endpoint, MAX_DIRECTOR_MODELS_JSON, NON_CHAT_MARKERS};
use serde::Serialize;
use serde_json::Value;
use std::{io::Read, time::Duration};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub name: String,
    pub bytes: u64,
    pub parameter_size: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resources {
    pub available_mib: Option<u64>,
    pub models: Vec<Installed>,
    pub error: Option<String>,
}

pub(super) fn local_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.is_empty()
        && name.len() <= 200
        && name.trim() == name
        && !name.chars().any(char::is_control)
        && !lower.contains("cloud")
        && !lower.contains('@')
        && !lower.contains("embed")
        && !NON_CHAT_MARKERS.iter().any(|marker| lower.contains(marker))
}

pub(super) fn local_entry(item: &Value) -> bool {
    let Some(name) = item["name"].as_str() else {
        return false;
    };
    // Older daemons omit capabilities. Explicit embedding-only entries are unusable for chat.
    local_name(name)
        && item["capabilities"]
            .as_array()
            .map_or(true, |caps| caps.iter().any(|cap| cap == "completion"))
        && ["remote_model", "remote_host"]
            .iter()
            .all(|key| item[*key].is_null() || item[*key].as_str() == Some(""))
        && (item["model"].is_null() || item["model"].as_str() == Some(name))
}

fn inventory(endpoint: &str) -> Result<Vec<Installed>, String> {
    let (url, _) = director_models_endpoint("ollama", endpoint)?;
    if url.path() != "/api/tags" {
        return Err("Choose the local Ollama chat endpoint.".into());
    }
    let response = reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(4))
        .build()
        .map_err(|_| "Local client unavailable.")?
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .map_err(|_| "Ollama not reachable. Start it locally or keep using the API.")?;
    if !response.status().is_success() {
        return Err("Ollama inventory unavailable.".into());
    }
    let mut data = Vec::new();
    response
        .take(MAX_DIRECTOR_MODELS_JSON + 1)
        .read_to_end(&mut data)
        .map_err(|_| "Could not read Ollama inventory.")?;
    if data.len() as u64 > MAX_DIRECTOR_MODELS_JSON {
        return Err("Ollama inventory exceeds 2 MB.".into());
    }
    let value: Value = serde_json::from_slice(&data).map_err(|_| "Invalid Ollama inventory.")?;
    let items = value["models"]
        .as_array()
        .ok_or("No Ollama inventory returned.")?;
    let mut models: Vec<_> = items
        .iter()
        .filter(|entry| local_entry(entry))
        .filter_map(|entry| {
            let bytes = entry["size"].as_u64()?;
            (bytes > 0).then(|| Installed {
                name: entry["name"].as_str().unwrap().to_owned(),
                bytes,
                parameter_size: entry["details"]["parameter_size"]
                    .as_str()
                    .filter(|s| s.len() <= 24)
                    .map(str::to_owned),
            })
        })
        .collect();
    models.sort_by_key(|m| m.bytes);
    Ok(models)
}

pub fn inspect(endpoint: &str) -> Resources {
    let (mut models, error) = match inventory(endpoint) {
        Ok(models) => (models, None),
        Err(reason) => (vec![], Some(reason)),
    };
    models.truncate(100);
    Resources {
        available_mib: available_mib(),
        models,
        error,
    }
}

/// Re-check immediately before submitting any project data, including manual
/// selections and titles. The operator still needs to trust the local server.
pub(super) fn require_installed(endpoint: &str, model: &str) -> Result<(), String> {
    let exact = if model.rsplit('/').next().unwrap_or("").contains(':') {
        model.to_owned()
    } else {
        format!("{model}:latest")
    };
    if inventory(endpoint)?
        .iter()
        .any(|m| m.name == model || m.name == exact)
    {
        Ok(())
    } else {
        Err("Select an installed local Ollama chat model. Missing models and cloud aliases cannot receive project data.".into())
    }
}

#[cfg(target_os = "linux")]
fn available_mib() -> Option<u64> {
    fn read(path: &str) -> Option<u64> {
        std::fs::read_to_string(path).ok()?.trim().parse().ok()
    }
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    let kib = info
        .lines()
        .find_map(|line| line.strip_prefix("MemAvailable:"))?
        .split_whitespace()
        .next()?
        .parse::<u64>()
        .ok()?;
    let host = kib / 1024;
    match (
        read("/sys/fs/cgroup/memory.max"),
        read("/sys/fs/cgroup/memory.current"),
    ) {
        (Some(limit), Some(used)) => Some(host.min(limit.saturating_sub(used) / 1_048_576)),
        _ => Some(host),
    }
}

#[cfg(target_os = "windows")]
fn available_mib() -> Option<u64> {
    // MEMORYSTATUSEX: two DWORDs followed by seven DWORDLONG counters.
    #[repr(C)]
    #[derive(Default)]
    struct Status {
        length: u32,
        load: u32,
        total_phys: u64,
        avail_phys: u64,
        remaining: [u64; 5],
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(status: *mut Status) -> i32;
    }
    let mut status = Status {
        length: std::mem::size_of::<Status>() as u32,
        ..Default::default()
    };
    // SAFETY: status is initialized with the required length, correctly aligned
    // and exclusively borrowed for the synchronous Windows API call.
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    (ok != 0).then_some(status.avail_phys / 1_048_576)
}

#[cfg(target_os = "macos")]
fn available_mib() -> Option<u64> {
    // Conservative headroom estimate. Exclude speculative/compressed pages.
    let result = std::process::Command::new("/usr/bin/vm_stat")
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    if !result.status.success() {
        return None;
    }
    let stats = std::str::from_utf8(&result.stdout).ok()?;
    let page = stats
        .split_once("page size of ")?
        .1
        .split_whitespace()
        .next()?
        .parse::<u64>()
        .ok()?;
    let count = |prefix: &str| {
        stats
            .lines()
            .find_map(|l| l.strip_prefix(prefix))?
            .trim()
            .trim_end_matches('.')
            .parse::<u64>()
            .ok()
    };
    Some(
        count("Pages free:")?
            .checked_add(count("Pages inactive:")?)?
            .checked_mul(page)?
            / 1_048_576,
    )
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
fn available_mib() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn local_inventory_rejects_indirect_and_remote_models() {
        for bad in [
            json!({"name":"alias","remote_host":"https://example.invalid"}),
            json!({"name":"x:1","model":"other"}),
            json!({"name":"x:cloud"}),
            json!({"name":"x:1-cloud"}),
            json!({"name":"x","remote_model":"private"}),
        ] {
            assert!(!local_entry(&bad));
        }
        assert!(local_entry(&json!({"name":"qwen3:4b","model":"qwen3:4b"})));
        assert!(inspect("https://example.invalid/api/chat").error.is_some());
        assert!(inspect("http://localhost:11434/other").error.is_some());
    }
}

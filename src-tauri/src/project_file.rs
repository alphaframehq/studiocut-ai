//! Native save coordination and app-owned crash recovery. No recovery path is
//! derived as a writable sibling of a user-selected project.
use crate::{load_project, Project, MAX_PROJECT_BYTES};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

#[derive(Clone)]
pub struct ProjectFile {
    pub path: PathBuf,
    expected: Project,
    recovery: Option<Project>,
}

#[derive(Serialize, Deserialize)]
struct RecoveryRecord {
    base: Project,
    draft: Project,
}

const CONFLICT: &str = "Project file changed or was removed outside this StudioCut session. Your edits are still open; use Save as to choose a new file, or reopen the disk version.";

fn safe_path(path: &Path) -> Result<(), String> {
    if path.extension().and_then(|s| s.to_str()) != Some("studiocut") {
        return Err("Use the .studiocut extension.".into());
    }
    if path
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink())
    {
        return Err("Refusing to follow a project symbolic link.".into());
    }
    Ok(())
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn atomic_write(
    path: &Path,
    bytes: &[u8],
    check: impl FnOnce() -> Result<(), String>,
    new: bool,
) -> Result<(), String> {
    let mut tmp = tempfile::NamedTempFile::new_in(parent(path)).map_err(|e| e.to_string())?;
    tmp.write_all(bytes).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    check()?;
    let tmp = tmp.into_temp_path();
    if new {
        tmp.persist_noclobber(path).map_err(|e| {
            format!("Save as needs a new filename; no existing file was replaced: {e}")
        })?;
    } else {
        tmp.persist(path).map_err(|e| e.to_string())?;
    }
    #[cfg(unix)]
    File::open(parent(path))
        .and_then(|f| f.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn project_bytes(project: &Project) -> Result<Vec<u8>, String> {
    project.validate()?;
    let bytes = serde_json::to_vec_pretty(project).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_PROJECT_BYTES {
        return Err("Project file exceeds 4 MiB".into());
    }
    Ok(bytes)
}

impl ProjectFile {
    pub fn open(path: &Path) -> Result<(Project, Self), String> {
        let path = path.canonicalize().map_err(|e| e.to_string())?;
        let project = load_project(&path)?;
        Ok((
            project.clone(),
            Self {
                path,
                expected: project,
                recovery: None,
            },
        ))
    }

    pub fn save_new(project: &Project, path: &Path) -> Result<Self, String> {
        safe_path(path)?;
        let path = parent(path)
            .canonicalize()
            .map_err(|e| e.to_string())?
            .join(path.file_name().ok_or("Choose a project filename")?);
        atomic_write(&path, &project_bytes(project)?, || Ok(()), true)?;
        Ok(Self {
            path,
            expected: project.clone(),
            recovery: None,
        })
    }

    fn key(&self) -> String {
        // Use lossless path encoding on the platform (not a lossy display path).
        format!(
            "{:x}",
            Sha256::digest(self.path.as_os_str().as_encoded_bytes())
        )
    }

    fn lock(&self, root: &Path) -> Result<File, String> {
        fs::create_dir_all(root).map_err(|e| format!("Cannot initialize recovery storage: {e}"))?;
        let f = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join(format!("{}.lock", self.key())))
            .map_err(|e| e.to_string())?;
        // OS lock is released on crash. Serializes cooperating instances
        // without leaving stale lock-file ownership behind.
        f.lock().map_err(|e| e.to_string())?;
        Ok(f)
    }

    fn recovery_path(&self, root: &Path) -> PathBuf {
        root.join(format!("{}-{}.json", self.key(), self.expected.id))
    }

    fn read_record(&self, root: &Path) -> Result<Option<RecoveryRecord>, String> {
        let path = self.recovery_path(root);
        let file = match File::open(&path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let mut bytes = Vec::new();
        file.take(2 * MAX_PROJECT_BYTES + 1024)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        let record: RecoveryRecord = serde_json::from_slice(&bytes)
            .map_err(|e| format!("Cannot read the recovery record: {e}"))?;
        record.base.validate()?;
        record.draft.validate()?;
        if record.base.id != self.expected.id || record.draft.id != self.expected.id {
            return Err("Recovery record belongs to a different project".into());
        }
        Ok(Some(record))
    }

    pub fn pending_recovery(&self, root: &Path) -> Result<Option<PathBuf>, String> {
        let _lock = self.lock(root)?;
        Ok(self
            .read_record(root)?
            .filter(|r| r.draft != self.expected)
            .map(|_| self.recovery_path(root)))
    }

    pub fn recover(&mut self, root: &Path) -> Result<Project, String> {
        let _lock = self.lock(root)?;
        let record = self.read_record(root)?.ok_or("No recovery record found")?;
        // Do not silently rebase a recovered draft over a changed disk file.
        // Saving will be refused unless the original baseline still matches.
        self.expected = record.base;
        self.recovery = Some(record.draft.clone());
        Ok(record.draft)
    }

    pub fn discard_recovery(&mut self, root: &Path) -> Result<(), String> {
        let _lock = self.lock(root)?;
        if self.read_record(root)?.is_some() {
            fs::remove_file(self.recovery_path(root)).map_err(|e| e.to_string())?;
        }
        self.recovery = None;
        Ok(())
    }

    pub fn save(&mut self, root: &Path, project: &Project) -> Result<(), String> {
        let _lock = self.lock(root)?;
        if project.id != self.expected.id {
            return Err("Project changed; reopen before saving.".into());
        }
        let check = || {
            if safe_path(&self.path).is_err()
                || load_project(&self.path).ok().as_ref() != Some(&self.expected)
            {
                Err(CONFLICT.into())
            } else {
                Ok(())
            }
        };
        check()?;
        let bytes = project_bytes(project)?;
        let backup = self.recovery_path(root);
        if let Some(existing) = self.read_record(root)? {
            if existing.draft != self.expected && self.recovery.as_ref() != Some(&existing.draft) {
                return Err(
                    "Another recovery draft exists. Reopen to review it or use Save as.".into(),
                );
            }
        }
        let record = RecoveryRecord {
            base: self.expected.clone(),
            draft: project.clone(),
        };
        let backup_bytes = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
        atomic_write(&backup, &backup_bytes, || Ok(()), false).map_err(|e| {
            format!("Recovery backup could not be saved; original project unchanged: {e}")
        })?;
        // A cooperating app holds the lock; detect external changes again
        // immediately before the atomic replace.
        let result = atomic_write(&self.path, &bytes, check, false);
        self.recovery = Some(project.clone());
        result?;
        self.expected = project.clone();
        // A stale backup equal to the saved project is not a pending recovery.
        if fs::remove_file(backup).is_ok() {
            self.recovery = None;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::create_project;

    #[test]
    fn interrupted_save_is_recoverable_but_external_change_is_not_overwritten() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("recovery");
        let path = directory.path().join("edit.studiocut");
        let base = create_project("Original".into(), 1920, 1080, 30).unwrap();
        let file = ProjectFile::save_new(&base, &path).unwrap();
        let mut draft = base.clone();
        draft.name = "Interrupted edit".into();
        let record = RecoveryRecord {
            base: base.clone(),
            draft: draft.clone(),
        };
        fs::create_dir_all(&root).unwrap();
        fs::write(
            file.recovery_path(&root),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        let (_, mut reopened) = ProjectFile::open(&path).unwrap();
        assert!(reopened.pending_recovery(&root).unwrap().is_some());
        assert_eq!(reopened.recover(&root).unwrap(), draft);
        reopened.save(&root, &draft).unwrap();
        assert_eq!(load_project(&path).unwrap(), draft);
        assert!(reopened.pending_recovery(&root).unwrap().is_none());

        // Model a second interruption followed by an independent disk edit.
        let mut next = draft.clone();
        next.name = "Another interrupted edit".into();
        let record = RecoveryRecord {
            base: draft.clone(),
            draft: next.clone(),
        };
        fs::write(
            reopened.recovery_path(&root),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        let mut external = draft;
        external.name = "External edit".into();
        crate::save_project(&external, &path).unwrap();
        let (_, mut reopened) = ProjectFile::open(&path).unwrap();
        assert!(reopened.pending_recovery(&root).unwrap().is_some());
        assert_eq!(reopened.recover(&root).unwrap(), next);
        assert!(reopened.save(&root, &next).unwrap_err().contains("outside"));
        assert_eq!(load_project(&path).unwrap(), external);
        assert!(reopened.pending_recovery(&root).unwrap().is_some());
    }
}

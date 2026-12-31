//! Settings shared by everyone who opens the project, in `.ai-ide/project.json`.

use crate::Result;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, path::Path};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ProjectSettings {
    /// Interpreter or virtual environment, absolute or relative to the root.
    pub python: String,
    /// The same for the subprojects that have their own, by folder.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub pythons: BTreeMap<String, String>,
    /// Terminals open without the environment.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub plain_terminal: bool,
}

pub fn settings(root: &Path) -> ProjectSettings {
    fs::read(root.join(".ai-ide/project.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn save(root: &Path, s: &ProjectSettings) -> Result<()> {
    fs::create_dir_all(root.join(".ai-ide"))?;
    let json = serde_json::to_string_pretty(s).map_err(std::io::Error::from)?;
    Ok(fs::write(root.join(".ai-ide/project.json"), json + "\n")?)
}

/// A short stable name for a project, for folders kept outside it.
pub fn key(root: &Path) -> String {
    // FNV-1a: unlike the standard hasher, guaranteed not to change between versions.
    let h = root.to_string_lossy().bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3));
    format!("{h:016x}")
}

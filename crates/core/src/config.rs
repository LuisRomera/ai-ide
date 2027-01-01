//! Per-user configuration: access token, settings and recent projects.

use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use std::{fs, path::{Path, PathBuf}, sync::Mutex};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Listen on every network interface instead of only this machine.
    pub lan: bool,
    pub port: u16,
}

impl Default for Settings {
    fn default() -> Self {
        Self { lan: false, port: 7117 }
    }
}

pub struct Config {
    dir: PathBuf,
    lock: Mutex<()>,
}

/// Something that nobody can guess.
pub fn secret() -> Result<String> {
    let mut raw = [0u8; 24];
    getrandom::fill(&mut raw).map_err(|e| Error::Invalid(format!("Sin fuente de aleatoriedad: {e}")))?;
    Ok(raw.iter().map(|b| format!("{b:02x}")).collect())
}

impl Config {
    pub fn load() -> Result<Self> {
        let base = dirs::config_dir()
            .ok_or_else(|| Error::Invalid("No se encuentra la carpeta de configuración del usuario".into()))?;
        Self::at(base.join("ai-ide"))
    }

    pub fn at(dir: PathBuf) -> Result<Self> {
        fs::create_dir_all(&dir)?;
        Ok(Self { dir, lock: Mutex::new(()) })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The access token, created on first use and readable only by its owner.
    pub fn token(&self) -> Result<String> {
        let path = self.dir.join("token");
        if let Ok(t) = fs::read_to_string(&path) {
            if t.trim().len() >= 32 {
                return Ok(t.trim().to_owned());
            }
        }
        let token = secret()?;
        self.write_private("token", &token)?;
        Ok(token)
    }

    /// Writes a file that only its owner can read.
    pub fn write_private(&self, name: &str, text: &str) -> Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        Ok(std::io::Write::write_all(&mut opts.open(self.dir.join(name))?, text.as_bytes())?)
    }

    pub fn settings(&self) -> Settings {
        self.read("settings.json").unwrap_or_default()
    }

    pub fn save_settings(&self, s: &Settings) -> Result<()> {
        self.write("settings.json", s)
    }

    pub fn recent(&self) -> Vec<String> {
        self.read::<Vec<String>>("recent.json")
            .unwrap_or_default()
            .into_iter()
            .filter(|p| Path::new(p).is_dir())
            .collect()
    }

    pub fn add_recent(&self, path: &str) -> Result<()> {
        let _guard = self.lock.lock().unwrap();
        let mut list = self.recent();
        list.retain(|p| p != path);
        list.insert(0, path.to_owned());
        list.truncate(15);
        self.write("recent.json", &list)
    }

    fn read<T: serde::de::DeserializeOwned>(&self, name: &str) -> Option<T> {
        serde_json::from_slice(&fs::read(self.dir.join(name)).ok()?).ok()
    }

    fn write<T: Serialize>(&self, name: &str, value: &T) -> Result<()> {
        let json = serde_json::to_vec_pretty(value).map_err(std::io::Error::from)?;
        Ok(fs::write(self.dir.join(name), json)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_is_stable_and_private() {
        let tmp = tempfile::tempdir().unwrap();
        let c = Config::at(tmp.path().join("c")).unwrap();
        let t = c.token().unwrap();
        assert_eq!(t.len(), 48);
        assert_eq!(t, c.token().unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(c.dir().join("token")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn recent_is_deduplicated_and_ordered() {
        let tmp = tempfile::tempdir().unwrap();
        let c = Config::at(tmp.path().join("c")).unwrap();
        let (a, b) = (tmp.path().join("a"), tmp.path().join("b"));
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        let (a, b) = (a.to_str().unwrap(), b.to_str().unwrap());
        for p in [a, b, a] {
            c.add_recent(p).unwrap();
        }
        assert_eq!(c.recent(), [a, b]);
    }
}

//! Local history: earlier versions of edited files, independent of Git.

use crate::{project, resolve, tools, Error, Result};
use serde::Serialize;
use std::{fs, io::{Read, Write}, path::{Path, PathBuf}, time::{SystemTime, UNIX_EPOCH}};

const EVERY_MS: u64 = 3 * 60 * 1000;
const KEEP: usize = 60;
const MAX_SIZE: usize = 2 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct Version {
    /// Milliseconds since 1970; also identifies the version.
    pub time: u64,
}

fn folder(root: &Path, rel: &str) -> PathBuf {
    let file = project::key(Path::new(rel));
    tools::data_dir().join("history").join(project::key(root)).join(file)
}

fn times(dir: &Path) -> Vec<u64> {
    let mut t: Vec<u64> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.strip_suffix(".gz")?.parse().ok())
        .collect();
    t.sort_unstable_by(|a, b| b.cmp(a));
    t
}

/// Keeps the text a save is about to replace, at most once every few minutes.
/// Never fails: losing history must not stop the user from saving.
pub fn record(root: &Path, rel: &str, before: &[u8]) {
    if cfg!(test) || times(&folder(root, rel)).first().is_some_and(|t| now().saturating_sub(*t) < EVERY_MS) {
        return;
    }
    keep(root, rel, before);
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

/// Keeps this text, however recent the last version is. False if it could not, or if it is not text.
pub fn keep(root: &Path, rel: &str, before: &[u8]) -> bool {
    if before.is_empty() {
        return true;
    }
    if before.len() > MAX_SIZE || std::str::from_utf8(before).is_err() {
        return false;
    }
    if cfg!(test) {
        return true;
    }
    let (dir, now) = (folder(root, rel), now());
    let old = times(&dir);
    (|| -> std::io::Result<()> {
        fs::create_dir_all(&dir)?;
        let mut gz = flate2::write::GzEncoder::new(fs::File::create(dir.join(format!("{now}.gz")))?, flate2::Compression::fast());
        gz.write_all(before)?;
        gz.finish()?;
        for t in old.iter().skip(KEEP - 1) {
            fs::remove_file(dir.join(format!("{t}.gz")))?;
        }
        Ok(())
    })()
    .is_ok()
}

pub fn list(root: &Path, rel: &str) -> Result<Vec<Version>> {
    resolve(root, rel)?;
    Ok(times(&folder(root, rel)).into_iter().map(|time| Version { time }).collect())
}

pub fn read(root: &Path, rel: &str, time: u64) -> Result<String> {
    resolve(root, rel)?;
    let file = fs::File::open(folder(root, rel).join(format!("{time}.gz"))).map_err(|_| Error::NotFound(rel.into()))?;
    let mut text = String::new();
    flate2::read::GzDecoder::new(file).read_to_string(&mut text)?;
    Ok(text)
}

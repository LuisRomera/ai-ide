use crate::{invalid, relative, resolve, Error, Result};
use serde::Serialize;
use std::{fs, io, path::Path, time::UNIX_EPOCH};

const MAX_FILE: u64 = 20 * 1024 * 1024;
const BOM: &str = "\u{feff}";

#[derive(Debug, Serialize)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
}

#[derive(Debug, Serialize)]
pub struct FileContent {
    pub content: String,
    /// Opaque version used to detect changes made outside the editor.
    pub version: String,
}

pub fn list(root: &Path, rel: &str) -> Result<Vec<Entry>> {
    let dir = resolve(root, rel)?;
    let mut out = Vec::new();
    for e in fs::read_dir(&dir).map_err(|e| not_found(e, rel))? {
        let Ok(e) = e else { continue };
        let name = e.file_name().to_string_lossy().into_owned();
        if name == ".git" || name.starts_with(".ai-ide-tmp-") {
            continue;
        }
        let path = e.path();
        // `is_dir` follows symlinks, so linked folders can be expanded.
        out.push(Entry { name, path: relative(root, &path), dir: path.is_dir() });
    }
    out.sort_by_cached_key(|e| (!e.dir, e.name.to_lowercase(), e.name.clone()));
    Ok(out)
}

/// A file as it is, such as an image.
pub fn bytes(root: &Path, rel: &str) -> Result<Vec<u8>> {
    let path = resolve(root, rel)?;
    let meta = fs::metadata(&path).map_err(|e| not_found(e, rel))?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return invalid(format!("No se puede leer: {rel}"));
    }
    Ok(fs::read(&path)?)
}

pub fn read(root: &Path, rel: &str) -> Result<FileContent> {
    let path = resolve(root, rel)?;
    let meta = fs::metadata(&path).map_err(|e| not_found(e, rel))?;
    if !meta.is_file() {
        return invalid(format!("No es un archivo: {rel}"));
    }
    if meta.len() > MAX_FILE {
        return invalid(format!("El archivo ocupa {} MB; el máximo es 20 MB", meta.len() >> 20));
    }
    let version = version(&meta);
    let bytes = fs::read(&path)?;
    if bytes.iter().take(8192).any(|b| *b == 0) {
        return invalid("Es un archivo binario");
    }
    // Decoding lossily would corrupt the file on the next save.
    let Ok(content) = String::from_utf8(bytes) else {
        return invalid("El archivo no está en UTF-8");
    };
    let content = content.strip_prefix(BOM).map(str::to_owned).unwrap_or(content);
    Ok(FileContent { content, version })
}

/// Saves a file. With `expected`, fails if the file changed since that version was read.
pub fn write(root: &Path, rel: &str, content: &str, expected: Option<&str>) -> Result<String> {
    // Follow symlinks so that saving edits the target instead of replacing the link.
    let path = resolve(root, rel)?;
    let path = fs::canonicalize(&path).unwrap_or(path);
    let current = fs::metadata(&path).ok();
    if let Some(expected) = expected {
        match &current {
            None => return Err(Error::Conflict("El archivo se ha borrado en el disco".into())),
            Some(m) if version(m) != expected => {
                return Err(Error::Conflict("El archivo ha cambiado en el disco".into()))
            }
            _ => {}
        }
    }
    let before = if current.is_some() { fs::read(&path).unwrap_or_default() } else { Vec::new() };
    let had_bom = before.starts_with(BOM.as_bytes());
    crate::history::record(root, rel, &before);
    let data = if had_bom { format!("{BOM}{content}") } else { content.to_owned() };

    // Write beside the target and rename, so a full disk cannot truncate the original.
    let Some(parent) = path.parent() else { return invalid("Ruta no válida") };
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let tmp = parent.join(format!(".ai-ide-tmp-{}-{name}", std::process::id()));
    let result = (|| {
        fs::write(&tmp, &data)?;
        if let Some(m) = &current {
            fs::set_permissions(&tmp, m.permissions())?;
        }
        fs::rename(&tmp, &path)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        // The folder may be read-only while the file itself is writable.
        if e.kind() != io::ErrorKind::PermissionDenied || current.is_none() {
            return Err(e.into());
        }
        fs::write(&path, &data)?;
    }
    Ok(version(&fs::metadata(&path)?))
}

pub fn create(root: &Path, rel: &str, dir: bool) -> Result<()> {
    let path = resolve(root, rel)?;
    if path.symlink_metadata().is_ok() {
        return Err(Error::Conflict(format!("Ya existe: {rel}")));
    }
    if dir {
        fs::create_dir_all(&path)?;
    } else {
        if let Some(p) = path.parent() {
            fs::create_dir_all(p)?;
        }
        fs::File::create_new(&path)?;
    }
    Ok(())
}

pub fn rename(root: &Path, from: &str, to: &str) -> Result<()> {
    let (a, b) = (resolve(root, from)?, resolve(root, to)?);
    if a == root || b == root {
        return invalid("No se puede mover la raíz del proyecto");
    }
    // A case-only rename finds "itself" on case-insensitive disks.
    let same = matches!((fs::canonicalize(&a), fs::canonicalize(&b)), (Ok(x), Ok(y)) if x == y);
    if b.symlink_metadata().is_ok() && !same {
        return Err(Error::Conflict(format!("Ya existe: {to}")));
    }
    if let Some(p) = b.parent() {
        fs::create_dir_all(p)?;
    }
    fs::rename(&a, &b).map_err(|e| not_found(e, from))
}

/// Moves to the system trash, so a mistake can be undone.
pub fn delete(root: &Path, rel: &str) -> Result<()> {
    let path = resolve(root, rel)?;
    if path == root {
        return invalid("No se puede borrar la raíz del proyecto");
    }
    if path.symlink_metadata().is_err() {
        return Err(Error::NotFound(rel.into()));
    }
    trash::delete(&path).map_err(|e| Error::Invalid(format!("No se pudo mover a la papelera: {e}")))
}

/// Folders inside an absolute path, for the "open project" dialog.
pub fn browse(path: &Path) -> Result<Vec<String>> {
    let mut dirs: Vec<String> = fs::read_dir(path)
        .map_err(|e| not_found(e, &path.to_string_lossy()))?
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    dirs.sort_by_cached_key(|n| n.to_lowercase());
    Ok(dirs)
}

fn version(m: &fs::Metadata) -> String {
    let t = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).unwrap_or_default();
    format!("{}-{}", t.as_nanos(), m.len())
}

fn not_found(e: io::Error, what: &str) -> Error {
    if e.kind() == io::ErrorKind::NotFound { Error::NotFound(what.into()) } else { Error::Io(e) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_detects_external_changes() {
        let t = tempfile::tempdir().unwrap();
        fs::write(t.path().join("a.txt"), "uno").unwrap();
        let f = read(t.path(), "a.txt").unwrap();
        let v = write(t.path(), "a.txt", "dos!", Some(&f.version)).unwrap();
        assert!(matches!(write(t.path(), "a.txt", "x", Some(&f.version)), Err(Error::Conflict(_))));
        write(t.path(), "a.txt", "tres..", Some(&v)).unwrap();
        assert_eq!(fs::read_to_string(t.path().join("a.txt")).unwrap(), "tres..");
        assert_eq!(fs::read_dir(t.path()).unwrap().count(), 1, "no temp files left");
    }

    #[test]
    fn keeps_bom_and_rejects_undecodable() {
        let t = tempfile::tempdir().unwrap();
        fs::write(t.path().join("b"), "\u{feff}hola").unwrap();
        let f = read(t.path(), "b").unwrap();
        assert_eq!(f.content, "hola");
        write(t.path(), "b", "adiós", Some(&f.version)).unwrap();
        assert_eq!(fs::read_to_string(t.path().join("b")).unwrap(), "\u{feff}adiós");
        fs::write(t.path().join("latin1"), b"a\xf1o").unwrap();
        fs::write(t.path().join("bin"), b"a\0b").unwrap();
        assert!(read(t.path(), "latin1").is_err());
        assert!(read(t.path(), "bin").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn save_keeps_mode_and_symlink() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let t = tempfile::tempdir().unwrap();
        let real = t.path().join("run.sh");
        fs::write(&real, "a").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&real, t.path().join("link")).unwrap();
        write(t.path(), "link", "b", None).unwrap();
        assert!(t.path().join("link").symlink_metadata().unwrap().is_symlink());
        assert_eq!(fs::read_to_string(&real).unwrap(), "b");
        assert_eq!(fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o755);
    }

    #[test]
    fn never_overwrites_on_create_or_rename() {
        let t = tempfile::tempdir().unwrap();
        create(t.path(), "d/a", false).unwrap();
        create(t.path(), "d/b", false).unwrap();
        assert!(create(t.path(), "d/a", false).is_err());
        assert!(rename(t.path(), "d/a", "d/b").is_err());
        rename(t.path(), "d/a", "e/c").unwrap();
        assert!(delete(t.path(), "").is_err());
        let names: Vec<_> = list(t.path(), "").unwrap().into_iter().map(|e| e.path).collect();
        assert_eq!(names, ["d", "e"]);
    }
}

//! Project-wide file listing and text search. Both honour `.gitignore`.

use crate::{relative, Error, Result};
use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};
use std::{path::Path, sync::{atomic::{AtomicUsize, Ordering}, Mutex}};

const MAX_FILES: usize = 100_000;
const MAX_HITS: usize = 2_000;
const MAX_SIZE: u64 = 4 * 1024 * 1024;
const PREVIEW: usize = 240;

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct Query {
    pub q: String,
    pub case: bool,
    pub word: bool,
    pub regex: bool,
}

/// Columns are 1-based UTF-16 units, as the editor counts them.
#[derive(Debug, Serialize)]
pub struct Hit {
    pub path: String,
    pub line: usize,
    pub col: usize,
    pub end: usize,
    /// The line, shortened around the match; the match is `text[from..to]` in UTF-16 units.
    pub text: String,
    pub from: usize,
    pub to: usize,
}

#[derive(Debug, Serialize)]
pub struct Results {
    pub hits: Vec<Hit>,
    pub truncated: bool,
}

fn walker(root: &Path) -> WalkBuilder {
    let mut w = WalkBuilder::new(root);
    // Dotfiles such as .env.example or .github are part of a project.
    w.hidden(false).require_git(false).filter_entry(|e| e.file_name() != ".git");
    w
}

pub fn files(root: &Path) -> Vec<String> {
    let out = Mutex::new(Vec::new());
    walker(root).build_parallel().run(|| {
        let mut batch = Batch { items: Vec::new(), out: &out };
        Box::new(move |entry| {
            let Ok(entry) = entry else { return WalkState::Continue };
            if entry.file_type().is_some_and(|t| t.is_file()) {
                batch.items.push(relative(root, entry.path()));
                if batch.items.len() >= 1024 && batch.flush() >= MAX_FILES {
                    return WalkState::Quit;
                }
            }
            WalkState::Continue
        })
    });
    let mut out = out.into_inner().unwrap();
    out.sort_unstable();
    out.truncate(MAX_FILES);
    out
}

/// Collects per thread, so the threads rarely wait for each other.
struct Batch<'a> {
    items: Vec<String>,
    out: &'a Mutex<Vec<String>>,
}

impl Batch<'_> {
    fn flush(&mut self) -> usize {
        let mut out = self.out.lock().unwrap();
        out.append(&mut self.items);
        out.len()
    }
}

impl Drop for Batch<'_> {
    fn drop(&mut self) {
        self.flush();
    }
}

fn compile(query: &Query) -> Result<regex::bytes::Regex> {
    let mut pattern = if query.regex { query.q.clone() } else { regex::escape(&query.q) };
    if query.word {
        pattern = format!(r"\b(?:{pattern})\b");
    }
    regex::bytes::RegexBuilder::new(&pattern)
        .case_insensitive(!query.case)
        .multi_line(true)
        .crlf(true)
        .build()
        .map_err(|e| Error::Invalid(format!("Expresión regular no válida: {e}")))
}

/// Replaces in these files, which the user has just seen in the results. With a regular
/// expression, `$1` and `${name}` insert its groups. Returns how many files changed.
pub fn replace(root: &Path, query: &Query, with: &str, paths: &[String]) -> Result<usize> {
    if query.q.is_empty() {
        return Ok(0);
    }
    let re = compile(query)?;
    let mut changed = 0;
    for path in paths {
        let file = crate::files::read(root, path)?;
        let old = file.content.as_bytes();
        let new = if query.regex { re.replace_all(old, with.as_bytes()) } else { re.replace_all(old, regex::bytes::NoExpand(with.as_bytes())) };
        if let std::borrow::Cow::Owned(new) = new {
            let new = String::from_utf8(new).map_err(|_| Error::Invalid(format!("El cambio dejaría {path} con texto no válido")))?;
            crate::files::write(root, path, &new, Some(&file.version))?;
            changed += 1;
        }
    }
    Ok(changed)
}

pub fn text(root: &Path, query: &Query) -> Result<Results> {
    if query.q.is_empty() {
        return Ok(Results { hits: vec![], truncated: false });
    }
    let re = compile(query)?;

    let hits = Mutex::new(Vec::new());
    let count = AtomicUsize::new(0);
    walker(root).max_filesize(Some(MAX_SIZE)).build_parallel().run(|| {
        let (re, hits, count) = (&re, &hits, &count);
        Box::new(move |entry| {
            if count.load(Ordering::Relaxed) >= MAX_HITS {
                return WalkState::Quit;
            }
            let Ok(entry) = entry else { return WalkState::Continue };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                return WalkState::Continue;
            }
            let Ok(content) = std::fs::read(entry.path()) else { return WalkState::Continue };
            if content.iter().take(8192).any(|b| *b == 0) {
                return WalkState::Continue;
            }
            let found = matches(re, &content, || relative(root, entry.path()));
            if !found.is_empty() {
                count.fetch_add(found.len(), Ordering::Relaxed);
                hits.lock().unwrap().extend(found);
            }
            WalkState::Continue
        })
    });
    let mut hits = hits.into_inner().unwrap();
    hits.sort_by(|a, b| (&a.path, a.line, a.col).cmp(&(&b.path, b.line, b.col)));
    let truncated = hits.len() >= MAX_HITS;
    hits.truncate(MAX_HITS);
    Ok(Results { hits, truncated })
}

/// Scans the file in one go, which is far faster than line by line when matches are rare,
/// and works out lines only around the matches.
fn matches(re: &regex::bytes::Regex, content: &[u8], path: impl Fn() -> String) -> Vec<Hit> {
    let mut found = Vec::new();
    let mut rel = None;
    let (mut line_no, mut line_start) = (1, 0);
    for m in re.find_iter(content).filter(|m| !m.is_empty()) {
        let before = &content[line_start..m.start()];
        line_no += before.iter().filter(|b| **b == b'\n').count();
        if let Some(nl) = before.iter().rposition(|b| *b == b'\n') {
            line_start += nl + 1;
        }
        let rest = &content[m.start()..];
        let mut line_end = m.start() + rest.iter().position(|b| *b == b'\n').unwrap_or(rest.len());
        if line_end > m.start() && content[line_end - 1] == b'\r' {
            line_end -= 1;
        }
        // A match may run over several lines; show its first one.
        let end = m.end().min(line_end);
        let Ok(line) = std::str::from_utf8(&content[line_start..line_end]) else { continue };
        let (start, end) = (m.start() - line_start, end - line_start);
        if end <= start || !line.is_char_boundary(start) || !line.is_char_boundary(end) {
            continue;
        }
        found.push(hit(rel.get_or_insert_with(&path), line_no, line, start, end));
        if found.len() >= MAX_HITS {
            break;
        }
    }
    found
}

fn hit(path: &str, line_no: usize, line: &str, start: usize, end: usize) -> Hit {
    let u16len = |s: &str| s.encode_utf16().count();
    let floor = |mut i: usize| {
        while !line.is_char_boundary(i) {
            i -= 1;
        }
        i
    };
    let trimmed = line.len() - line.trim_start().len();
    let from = if start - trimmed.min(start) > 80 { floor(start - 60) } else { trimmed.min(start) };
    let to = floor((from + PREVIEW).max(end.min(from + 4 * PREVIEW)).min(line.len()));
    let shown_end = end.min(to);
    let col = u16len(&line[..start]) + 1;
    let lead = u16len(&line[from..start]);
    Hit {
        path: path.to_owned(),
        line: line_no,
        col,
        end: col + u16len(&line[start..end]),
        text: line[from..to].to_owned(),
        from: lead,
        to: lead + u16len(&line[start..shown_end]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn q(s: &str) -> Query {
        Query { q: s.into(), ..Default::default() }
    }

    #[test]
    fn finds_text_and_honours_gitignore() {
        let t = tempfile::tempdir().unwrap();
        fs::write(t.path().join(".gitignore"), "out/\n").unwrap();
        fs::create_dir(t.path().join("out")).unwrap();
        fs::write(t.path().join("out/x.txt"), "Hola").unwrap();
        fs::write(t.path().join("a.txt"), "nada\n  😀 hola (mundo) holas").unwrap();
        assert_eq!(files(t.path()), [".gitignore", "a.txt"]);

        let r = text(t.path(), &q("HOLA")).unwrap();
        assert_eq!(r.hits.len(), 2);
        let h = &r.hits[0];
        assert_eq!((h.line, h.col, h.end), (2, 6, 10)); // the emoji is two UTF-16 units
        assert_eq!((h.from, h.to), (3, 7));

        assert_eq!(text(t.path(), &Query { word: true, ..q("hola") }).unwrap().hits.len(), 1);
        assert_eq!(text(t.path(), &Query { case: true, ..q("HOLA") }).unwrap().hits.len(), 0);
        assert_eq!(text(t.path(), &q("(mundo)")).unwrap().hits.len(), 1);
        assert_eq!(text(t.path(), &Query { regex: true, ..q("h.la") }).unwrap().hits.len(), 2);
        assert!(text(t.path(), &Query { regex: true, ..q("(") }).is_err());
    }

    #[test]
    fn lines_are_numbered_with_crlf_and_anchors() {
        let t = tempfile::tempdir().unwrap();
        fs::write(t.path().join("a"), "ab\r\n\r\nab ab\r\nxab").unwrap();
        let find = |s: &str| -> Vec<_> {
            let r = text(t.path(), &Query { regex: true, ..q(s) }).unwrap();
            r.hits.into_iter().map(|h| (h.line, h.col, h.end, h.text)).collect()
        };
        let row = |l, c, e, t: &str| (l, c, e, t.to_string());
        assert_eq!(find("ab"), [row(1, 1, 3, "ab"), row(3, 1, 3, "ab ab"), row(3, 4, 6, "ab ab"), row(4, 2, 4, "xab")]);
        assert_eq!(find("^ab$"), [row(1, 1, 3, "ab")]);
        assert_eq!(find(r"ab\s+ab"), [row(1, 1, 3, "ab")]); // spans lines 1 to 3
    }

    #[test]
    fn replaces_literally_or_with_groups() {
        let t = tempfile::tempdir().unwrap();
        fs::write(t.path().join("a"), "f(x) F(y)").unwrap();
        fs::write(t.path().join("b"), "nada").unwrap();
        let paths = ["a".to_string(), "b".to_string()];
        let read = || fs::read_to_string(t.path().join("a")).unwrap();
        assert_eq!(replace(t.path(), &q("f("), "$1(", &paths).unwrap(), 1);
        assert_eq!(read(), "$1(x) $1(y)");
        let re = Query { regex: true, ..q(r"\$1\((\w)\)") };
        replace(t.path(), &re, "g[$1]", &paths).unwrap();
        assert_eq!(read(), "g[x] g[y]");
    }

    #[test]
    fn long_lines_are_shortened_safely() {
        let line = format!("{}AGUJA{}", "ñ".repeat(5000), "é".repeat(5000));
        let start = line.find("AGUJA").unwrap();
        let h = hit("f", 1, &line, start, start + 5);
        assert!(h.text.len() <= PREVIEW + 4);
        let units: Vec<u16> = h.text.encode_utf16().collect();
        assert_eq!(String::from_utf16(&units[h.from..h.to]).unwrap(), "AGUJA");
        assert_eq!(h.col, 5001);
        let h = hit("f", 1, &line, 0, line.len()); // match longer than the preview
        assert!(h.to <= h.text.encode_utf16().count());
    }
}

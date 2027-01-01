//! Where a Python name can be imported from. The language server only offers it while completing.

use crate::{libraries, python, resolve, tools, Result};
use ignore::{WalkBuilder, WalkState};
use regex::Regex;
use serde::Serialize;
use std::{collections::{HashMap, HashSet}, fs, path::{Path, PathBuf}, sync::Mutex};

const MAX: usize = 20;
const MAX_SIZE: u64 = 3 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Project,
    Standard,
    Library,
}

/// `from module import name`, or `import module as alias` when there is no name.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Candidate {
    pub module: String,
    pub name: String,
    pub alias: String,
    pub source: Source,
}

/// The short names everybody gives to some modules.
const ALIASES: &[(&str, &str)] = &[
    ("np", "numpy"), ("pd", "pandas"), ("plt", "matplotlib.pyplot"), ("mpl", "matplotlib"), ("sns", "seaborn"), ("tf", "tensorflow"), ("nx", "networkx"),
    ("pl", "polars"), ("sp", "scipy"), ("sm", "statsmodels.api"), ("px", "plotly.express"), ("go", "plotly.graph_objects"), ("st", "streamlit"), ("jnp", "jax.numpy"),
    ("nn", "torch.nn"), ("F", "torch.nn.functional"), ("sa", "sqlalchemy"), ("pa", "pyarrow"), ("pq", "pyarrow.parquet"), ("dd", "dask.dataframe"), ("xr", "xarray"),
    ("tk", "tkinter"), ("ET", "xml.etree.ElementTree"), ("dt", "datetime"), ("mp", "multiprocessing"), ("gpd", "geopandas"), ("alt", "altair"), ("lgb", "lightgbm"), ("xgb", "xgboost"),
];

/// They have the names of others that are used far more.
const RARE: &[&str] = &["cmath", "cProfile", "profile", "pdb", "typing_extensions", "zipfile"];

struct Place {
    dir: PathBuf,
    source: Source,
    /// If not empty, only these of what is in the folder.
    only: Vec<String>,
}

impl Place {
    fn new(dir: PathBuf, source: Source) -> Self {
        Self { dir, source, only: vec![] }
    }
}

#[derive(Default)]
struct Found {
    /// Modules that define the name, or that are called like it.
    modules: Vec<(Source, String, bool)>,
    /// Packages that take the name from another module.
    given: Vec<(Source, String)>,
    /// Packages that take everything a module has: package, module.
    stars: HashSet<(String, String)>,
}

struct Patterns {
    define: Regex,
    assign: Regex,
    given: Regex,
    star: Regex,
    /// Said to be for others, in `__all__` or as `X as X`.
    public: Regex,
}

impl Patterns {
    fn new(name: &str) -> Self {
        let r = |s: String| Regex::new(&s).unwrap();
        Self {
            define: r(format!(r"(?m)^([ \t]*)(?:async[ \t]+def|def|class)[ \t]+{name}\b")),
            assign: r(format!(r"(?m)^([ \t]*){name}[ \t]*(?::[^=\n]+(?:=|$)|=[^=]|:[ \t]*\S)")),
            given: r(format!(r"(?m)^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]*(?:\([^)]*\b{name}\b[^)]*\)|[^(\n]*\b{name}\b)")),
            star: r(r"(?m)^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]*\*".into()),
            public: r(format!(r#"["']{name}["']|\b{name}[ \t]+as[ \t]+{name}\b"#)),
        }
    }

    /// Whether a package offers it. What it takes from elsewhere for its own use does not count.
    fn gives(&self, text: &str, package: &str, stub: bool) -> bool {
        let top = package.split('.').next();
        self.given.captures_iter(text).any(|c| c[1].starts_with('.') || c[1].split('.').next() == top) && !stub || self.given.is_match(text) && self.public.is_match(text)
    }

    /// Whether the text has it at the top: not within a class or function, but maybe within an `if`.
    fn defines(&self, text: &str) -> bool {
        self.define.captures_iter(text).chain(self.assign.captures_iter(text)).any(|c| {
            let mut indent = c[1].len();
            if indent == 0 {
                return true;
            }
            for line in text[..c.get(0).unwrap().start()].lines().rev().filter(|l| !l.trim().is_empty()) {
                let own = line.len() - line.trim_start().len();
                if own < indent {
                    let word = line.trim_start().split(|c: char| !c.is_alphanumeric()).next().unwrap_or_default();
                    if !["if", "else", "elif", "try", "except"].contains(&word) {
                        return false;
                    }
                    indent = own;
                }
                if indent == 0 {
                    return true;
                }
            }
            false
        })
    }
}

fn is_name(s: &str) -> bool {
    s.chars().next().is_some_and(|c| c.is_alphabetic() || c == '_') && s.chars().all(|c| c.is_alphanumeric() || c == '_')
}
fn private(module: &str) -> bool {
    module.split('.').any(|p| p.starts_with('_') && p != "__future__")
}
/// `.a` and `..a` as seen from a package.
fn absolute(package: &str, from: &str) -> String {
    let up = from.len() - from.trim_start_matches('.').len();
    if up == 0 {
        return from.to_string();
    }
    let mut parts: Vec<_> = package.split('.').collect();
    parts.truncate((parts.len() + 1).saturating_sub(up));
    parts.extend(from[up..].split('.').filter(|p| !p.is_empty()));
    parts.join(".")
}

fn scan(place: &Place, skip: &[PathBuf], name: &str, patterns: &Patterns, found: &Mutex<Found>) {
    let project = place.source == Source::Project;
    let mut walk = WalkBuilder::new(&place.dir);
    if !project {
        walk.standard_filters(false);
    }
    let (without, top, only) = (skip.to_vec(), place.dir.clone(), place.only.clone());
    walk.require_git(false).filter_entry(move |e| {
        let n = e.file_name().to_string_lossy();
        let folder = e.file_type().is_some_and(|t| t.is_dir());
        if e.path() == top {
            return true;
        }
        if e.depth() == 1 && !only.is_empty() && !only.iter().any(|o| n.split('.').next() == Some(o)) {
            return false;
        }
        if !folder {
            return true;
        }
        // Copies left by packing it.
        if project && ["build", "dist"].contains(&&*n) && ["setup.py", "pyproject.toml"].iter().any(|f| e.path().with_file_name(f).is_file()) {
            return false;
        }
        // An environment inside the project is not part of it.
        is_name(&n) && !["__pycache__", "node_modules", "site-packages"].contains(&&*n) && (project || !["tests", "test", "pip", "lib2to3", "idlelib"].contains(&&*n)) && !without.iter().any(|s| s == e.path()) && !e.path().join("pyvenv.cfg").exists()
    });
    walk.build_parallel().run(|| {
        Box::new(|entry| {
            let Ok(entry) = entry else { return WalkState::Continue };
            let path = entry.path();
            let stub = path.extension().is_some_and(|e| e == "pyi");
            if !(stub || path.extension().is_some_and(|e| e == "py")) || entry.metadata().is_ok_and(|m| m.len() > MAX_SIZE) || skip.iter().any(|s| s == path) {
                return WalkState::Continue;
            }
            let Ok(rel) = path.strip_prefix(&place.dir) else { return WalkState::Continue };
            let mut parts: Vec<String> = rel.with_extension("").components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
            let package = parts.last().is_some_and(|p| p == "__init__");
            if package {
                parts.pop();
            }
            if parts.is_empty() || !parts.iter().all(|p| is_name(p)) {
                return WalkState::Continue;
            }
            let module = parts.join(".");
            if parts.last().is_some_and(|p| p == name) {
                found.lock().unwrap().modules.push((place.source, module.clone(), true));
            }
            let Ok(text) = fs::read(path) else { return WalkState::Continue };
            let text = String::from_utf8_lossy(&text);
            let named = text.contains(name);
            if named && patterns.defines(&text) {
                found.lock().unwrap().modules.push((place.source, module.clone(), false));
            } else if named && package && patterns.gives(&text, &module, stub) {
                found.lock().unwrap().given.push((place.source, module.clone()));
            }
            if package && text.contains('*') {
                let stars: Vec<_> = patterns.star.captures_iter(&text).map(|c| (module.clone(), absolute(&module, &c[1]))).collect();
                if !stars.is_empty() {
                    found.lock().unwrap().stars.extend(stars);
                }
            }
            WalkState::Continue
        })
    });
}

/// The modules of the standard library that this version does not have.
fn missing(stubs: &Path, version: &str) -> Vec<PathBuf> {
    let number = |v: &str| { let mut n = v.split('.').map(|x| x.trim().parse::<u32>().unwrap_or(0)); (n.next().unwrap_or(0), n.next().unwrap_or(0)) };
    let own = number(version);
    let list = fs::read_to_string(stubs.join("VERSIONS")).unwrap_or_default();
    let absent = |range: &str| { let (from, to) = range.split_once('-').unwrap_or((range, "")); own.0 != 0 && (own < number(from) || !to.trim().is_empty() && own > number(to)) };
    list.lines().filter_map(|l| l.split('#').next()?.split_once(':')).filter(|(_, r)| absent(r.trim()))
        .flat_map(|(m, _)| { let p = stubs.join(m.trim().replace('.', "/")); [p.with_extension("pyi"), p] }).collect()
}

/// For a name in a file of the project, the likeliest first.
pub fn find(root: &Path, file: &str, name: &str) -> Result<Vec<Candidate>> {
    let path = resolve(root, file)?;
    if !is_name(name) {
        return Ok(vec![]);
    }
    let dir = path.parent().unwrap_or(root);
    // The same folders where its programs will look.
    let own: Vec<PathBuf> = {
        let mut all = python::own_paths(root, dir);
        // The innermost first: what is in `src` is not `src.x`.
        all.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
        all
    };
    let mut places: Vec<Place> = own.iter().map(|d| Place::new(d.clone(), Source::Project)).collect();
    let mut asked = HashMap::new();
    let mut skip = own.clone();
    skip.push(path.clone());
    if let Some((version, stdlib, paths)) = python::interpreter(root, dir).and_then(|exe| libraries::python_paths(root, &exe)) {
        // The stubs also have what is written in C.
        let stubs = tools::dir().join("pyright/node_modules/pyright/dist/typeshed-fallback/stdlib");
        if stubs.is_dir() {
            skip.extend(missing(&stubs, &version));
            places.push(Place::new(stubs, Source::Standard));
        } else {
            places.push(Place::new(stdlib.clone(), Source::Standard));
        }
        asked = python::asked(&paths);
        places.extend(python::linked(&paths).into_iter().filter(|l| !own.contains(&l.dir)).map(|l| Place { dir: l.dir, source: Source::Library, only: l.names }));
        places.extend(paths.into_iter().filter(|p| p.is_dir() && *p != stdlib && !p.ends_with("lib-dynload") && !own.contains(p)).map(|dir| Place::new(dir, Source::Library)));
    }
    let patterns = Patterns::new(name);
    let found = Mutex::new(Found::default());
    for p in &places {
        scan(p, &skip, name, &patterns, &found);
    }
    Ok(rank(name, found.into_inner().unwrap(), &places, &asked))
}

/// `asked` says which libraries come first: a project uses those, more than what they bring along.
fn rank(name: &str, found: Found, places: &[Place], asked: &HashMap<String, u8>) -> Vec<Candidate> {
    let mut all: Vec<(Source, String, bool)> = Vec::new();
    for (source, module, itself) in found.modules {
        if !itself {
            // A package that gives everything of a module is where one is meant to import it from.
            all.extend(found.stars.iter().filter(|(p, m)| *m == module && module.starts_with(&format!("{p}."))).map(|(p, _)| (source, p.clone(), false)));
        }
        all.push((source, module, itself));
    }
    all.extend(found.given.into_iter().map(|(s, m)| (s, m, false)));
    all.retain(|(s, m, _)| *s == Source::Project || !private(m));
    let shown: HashSet<_> = all.iter().filter(|a| !a.2).map(|(s, m, _)| (*s, m.clone())).collect();
    // The name is offered once for each library: from the package that gives it, not from its insides.
    all.retain(|(s, m, itself)| *s == Source::Project || *itself || !m.match_indices('.').any(|(i, _)| shown.contains(&(*s, m[..i].to_string()))));
    all.sort_by_cached_key(|(s, m, itself)| (*s, !(*itself && m == name), asked.get(m.split('.').next().unwrap_or_default()).copied().unwrap_or(2), RARE.contains(&m.as_str()), m.matches('.').count(), m.clone()));
    let exists = |module: &str| {
        let rel = module.replace('.', "/");
        places.iter().find(|p| ["/__init__.py", "/__init__.pyi", ".py", ".pyi"].iter().any(|e| p.dir.join(format!("{rel}{e}")).is_file())).map(|p| p.source)
    };
    let alias = ALIASES.iter().filter(|(a, _)| *a == name).filter_map(|(a, m)| Some(Candidate { module: m.to_string(), name: String::new(), alias: a.to_string(), source: exists(m)? }));
    let rest = all.into_iter().map(|(source, module, itself)| match module.rsplit_once('.') {
        Some((package, last)) if itself => Candidate { module: package.into(), name: last.into(), alias: String::new(), source },
        _ => Candidate { module, name: if itself { String::new() } else { name.into() }, alias: String::new(), source },
    });
    let mut each: HashMap<Source, usize> = HashMap::new();
    let mut out: Vec<Candidate> = Vec::new();
    for c in alias.chain(rest) {
        let n = each.entry(c.source).or_default();
        if *n < if c.source == Source::Library { 10 } else { 6 } && !out.contains(&c) {
            *n += 1;
            out.push(c);
        }
    }
    out.truncate(MAX);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_names_where_they_are_meant_to_be_imported() {
        let t = tempfile::tempdir().unwrap();
        let write = |p: &str, text: &str| { let p = t.path().join(p); fs::create_dir_all(p.parent().unwrap()).unwrap(); fs::write(p, text).unwrap() };
        write("app/modelos.py", "class Pedido:\n    def Otro(self): pass\n");
        write("app/uso.py", "Pedido()\n");
        write("lib/tienda/__init__.py", "from ._core import (\n    Caja,\n    Pedido as Pedido,\n)\nfrom ._cosas import *\nfrom .publico import Otra\n");
        write("lib/tienda/_core/a.py", "class Pedido: pass\nclass Caja: pass\n");
        write("lib/tienda/_cosas.py", "if True:\n    def suelta(): pass\nelse:\n    x = 1\n");
        write("lib/tienda/publico.py", "class Otra:\n    suelta = 1\n");
        write("lib/tienda/util.py", "");
        write("lib/a.py", "class Config: pass\n");
        write("lib/z/b/c.py", "class Config: pass\n");
        write("lib/build/d.py", "class Config: pass\n");
        write("app/setup.py", "");
        write("app/build/lib/modelos.py", "class Pedido: pass\n");
        let places = [Place::new(t.path().join("app"), Source::Project), Place { dir: t.path().join("lib"), source: Source::Library, only: vec!["tienda".into(), "a".into(), "z".into()] }];
        let of = |name: &str| {
            let found = Mutex::new(Found::default());
            places.iter().for_each(|p| scan(p, &[], name, &Patterns::new(name), &found));
            rank(name, found.into_inner().unwrap(), &places, &HashMap::from([("z".to_string(), 0)])).into_iter().map(|c| format!("{}:{}", c.module, c.name)).collect::<Vec<_>>()
        };
        assert_eq!(of("Pedido"), ["modelos:Pedido", "tienda:Pedido"]);
        // First that of the library somebody asked for.
        assert_eq!(of("Config"), ["z.b.c:Config", "a:Config"]);
        assert_eq!(of("Otro"), Vec::<String>::new());
        assert_eq!(of("suelta"), ["tienda:suelta"]);
        assert_eq!(of("Otra"), ["tienda:Otra"]);
        assert_eq!(of("util"), ["tienda:util"]);
        assert_eq!(of("tienda"), ["tienda:"]);
        assert_eq!((absolute("a.b", ".c"), absolute("a.b", "..c.d"), absolute("a", "x")), ("a.b.c".into(), "a.c.d".into(), "x".into()));
    }
}

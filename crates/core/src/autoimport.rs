//! Importing what is missing in languages whose server does not offer it, or that have none.
//! It reads the project and its libraries as text, so a new dependency counts as soon as it is there.

use crate::{imports::Source, resolve, tools, Result};
use ignore::{WalkBuilder, WalkState};
use regex::Regex;
use serde::Serialize;
use std::{collections::HashSet, fs, path::{Path, PathBuf}, sync::Mutex};

const MAX: usize = 8;
const MAX_SIZE: u64 = 2 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lang {
    Java,
    Kotlin,
    Scala,
    Groovy,
    CSharp,
    FSharp,
    Php,
    Go,
    C,
    Js,
    Ruby,
    Dart,
    Elixir,
    Haskell,
    Lua,
    Zig,
    Rust,
    Swift,
    Perl,
    Proto,
}
use Lang::*;

fn lang(file: &str) -> Option<Lang> {
    Some(match file.rsplit('.').next()?.to_lowercase().as_str() {
        "java" => Java,
        "kt" | "kts" => Kotlin,
        "scala" | "sc" => Scala,
        "groovy" => Groovy,
        "cs" => CSharp,
        "fs" | "fsx" => FSharp,
        "php" => Php,
        "go" => Go,
        "c" | "h" | "cc" | "cpp" | "cxx" | "hh" | "hpp" | "hxx" | "m" | "mm" => C,
        "js" | "jsx" | "ts" | "tsx" | "mjs" | "mts" | "vue" | "svelte" => Js,
        "rb" => Ruby,
        "dart" => Dart,
        "ex" | "exs" => Elixir,
        "hs" => Haskell,
        "lua" => Lua,
        "zig" => Zig,
        "rs" => Rust,
        "swift" => Swift,
        "pl" | "pm" => Perl,
        "proto" => Proto,
        _ => return None,
    })
}

impl Lang {
    fn exts(self) -> &'static [&'static str] {
        match self {
            Java => &["java"],
            Kotlin | Scala | Groovy => &["java", "kt", "scala", "groovy"],
            CSharp | FSharp => &["cs", "fs"],
            Php => &["php"],
            Go => &["go"],
            C => &["h", "hh", "hpp", "hxx"],
            Js => &["js", "jsx", "ts", "tsx", "mjs", "mts", "vue", "svelte"],
            Ruby => &["rb"],
            Dart => &["dart"],
            Elixir => &["ex", "exs"],
            Haskell => &["hs"],
            Lua => &["lua"],
            Zig => &["zig"],
            Rust => &["rs"],
            Swift => &["swift"],
            Perl => &["pm"],
            Proto => &["proto"],
        }
    }

    /// What declares a name so that others can use it.
    fn define(self, n: &str) -> Regex {
        let words = r"(?:(?:@\w+(?:\([^)\n]*\))?|public|protected|internal|abstract|final|sealed|non-sealed|open|data|static|strictfp|value|inline|case|implicit|lazy|suspend|operator|infix|annotation|expect|actual|tailrec|const|partial|readonly|unsafe|base|mixin|interface|new|file|ref)[ \t]+)*";
        let text = match self {
            Java => format!(r"(?m)^{words}(?:class|interface|enum|record|@interface)[ \t]+{n}\b"),
            Kotlin => format!(r"(?m)^{words}(?:(?:enum[ \t]+)?class|interface|enum|record|object|typealias|@interface|val|var)[ \t]+{n}\b|^{words}fun[ \t]+(?:<[^>\n]*>[ \t]*)?(?:[\w.<>?, *]+\.)?{n}[ \t]*[(<]"),
            Scala | Groovy => format!(r"(?m)^{words}(?:class|interface|enum|record|object|trait|@interface)[ \t]+{n}\b"),
            CSharp | FSharp => format!(r"(?m)^[ \t]*{words}(?:class|interface|struct|record(?:[ \t]+(?:struct|class))?|enum|delegate[ \t]+\S+|type)[ \t]+{n}\b"),
            Php => format!(r"(?m)^[ \t]*{words}(?:class|interface|trait|enum)[ \t]+{n}\b|^function[ \t]+&?{n}[ \t]*\("),
            Go => format!(r"(?m)^package[ \t]+{n}\b"),
            C => format!(r"(?m)^[ \t]*(?:typedef[ \t]+)?(?:class|struct|enum(?:[ \t]+class)?|union)[ \t]+(?:[A-Z_]+[ \t]+)?{n}\b[^;\n]*$|^[ \t]*#[ \t]*define[ \t]+{n}\b|^\}}[ \t]*{n}[ \t]*;|^[ \t]*using[ \t]+{n}[ \t]*=|^typedef[ \t].*\b{n}[ \t]*;|^[A-Za-z_][\w:<>,*& \t]*[ \t*&]{n}[ \t]*\("),
            Js => format!(r"(?m)^export[ \t]+(?:default[ \t]+)?(?:(?:declare|abstract|async)[ \t]+)*(?:class|function\*?|const(?:[ \t]+enum)?|let|var|interface|type|enum|namespace)[ \t]+{n}\b|^export[ \t]*(?:type[ \t]*)?\{{[^}}]*\b{n}\b[^}}]*\}}|^export[ \t]+default[ \t]+{n}\b"),
            Ruby => format!(r"(?m)^[ \t]*(?:class|module)[ \t]+(?:\w+::)*{n}\b"),
            Dart => format!(r"(?m)^{words}(?:class|mixin|enum|extension(?:[ \t]+type)?|typedef)[ \t]+{n}\b|^[A-Za-z][\w<>?, ]*[ \t]{n}[ \t]*(?:<[^>\n]*>)?\("),
            Elixir => format!(r"(?m)^[ \t]*defmodule[ \t]+[\w.]*\b{n}[ \t]+do"),
            Haskell => format!(r"(?m)^{n}[ \t]*::|^(?:data|newtype|type|class)[ \t]+(?:[^=\n]*=>[ \t]*)?{n}\b"),
            Rust => format!(r"(?m)^pub(?:\([^)\n]*\))?[ \t]+(?:(?:async|unsafe|const)[ \t]+)*(?:struct|enum|trait|fn|type|union|static|const)[ \t]+{n}\b"),
            Perl => format!(r"(?m)^package[ \t]+(?:\w+::)*{n}\b"),
            Proto => format!(r"(?m)^(?:message|enum)[ \t]+{n}\b"),
            // These import files, by their name.
            Lua | Zig | Swift => "$^".into(),
        };
        Regex::new(&text).unwrap()
    }

    /// Lines that import, and what goes before the first of them.
    fn layout(self) -> (&'static str, &'static str) {
        match self {
            Java | Kotlin | Scala | Groovy => (r"(?m)^import[ \t].*$", r"(?m)^package[ \t].*$"),
            CSharp => (r"(?m)^(?:global[ \t]+)?using[ \t]+[^(\n]*;.*$", "$^"),
            FSharp => (r"(?m)^open[ \t].*$", r"(?m)^(?:module|namespace)[ \t].*$"),
            Php => (r"(?m)^use[ \t][^;]*;.*$", r"(?m)^namespace[ \t].*;.*$|^declare\(.*$|^<\?php.*$"),
            Go => (r#"(?m)^import[ \t]+(?:\w+[ \t]+)?".*$"#, r"(?m)^package[ \t].*$"),
            C => (r"(?m)^#[ \t]*include[ \t<\x22].*$", r"(?m)^#pragma[ \t]+once.*$|\A(?:[ \t]*(?://.*|/\*(?s:.*?)\*/)?\n)*#[ \t]*ifndef[ \t]+\w+\s*\n#[ \t]*define[ \t]+\w+.*$"),
            Js => (r#"(?m)^[ \t]*import\b[^'"();]*['"][^'"\n]*['"][^\n]*$"#, r#"(?m)^['"]use \w+['"];?$"#),
            Ruby => (r"(?m)^require(?:_relative)?[ \t].*$", r"\A(?:#.*\n?)+"),
            Dart => (r"(?m)^(?:import|export)[ \t].*$", r"(?m)^library\b.*$"),
            Elixir => (r"(?m)^[ \t]+(?:alias|import|require|use)[ \t].*$", r"(?m)^[ \t]*defmodule[ \t].*$"),
            Haskell => (r"(?m)^import[ \t].*$", r"(?ms)^module[ \t].*?\bwhere\b"),
            Lua => (r"(?m)^local[ \t]+\w+[ \t]*=[ \t]*require\b.*$", "$^"),
            Zig => (r"(?m)^(?:pub[ \t]+)?const[ \t]+\w+[ \t]*=[ \t]*@import\(.*$", r"\A(?://!.*\n?)+"),
            Rust => (r"(?m)^(?:pub(?:\([^)\n]*\))?[ \t]+)?use[ \t][^;]*;.*$", r"(?m)\A(?:(?://!.*|#!\[.*\]|)\n)+"),
            Swift => (r"(?m)^(?:@\w+[ \t]+)?import[ \t].*$", "$^"),
            Perl => (r"(?m)^use[ \t].*$", r"(?m)^package[ \t].*$|\A#!.*$"),
            Proto => (r"(?m)^import[ \t].*$", r"(?m)\A(?s:.*)^(?:syntax|edition|package)\b.*$"),
        }
    }
}

/// Names everyone uses, whose place no text on this machine may tell.
#[rustfmt::skip]
const KNOWN: &[(Lang, &str, &str)] = &[
    (Rust, "std::collections", "HashMap HashSet BTreeMap BTreeSet VecDeque BinaryHeap"), (Rust, "std::sync", "Arc Mutex RwLock OnceLock LazyLock Condvar"), (Rust, "std::sync::atomic", "AtomicUsize AtomicBool AtomicU64 AtomicU32 AtomicI64 Ordering"),
    (Rust, "std::rc", "Rc Weak"), (Rust, "std::cell", "RefCell Cell OnceCell"), (Rust, "std::path", "Path PathBuf"), (Rust, "std::fs", "File OpenOptions"), (Rust, "std::io", "Read Write BufRead BufReader BufWriter Seek"),
    (Rust, "std::time", "Duration Instant SystemTime"), (Rust, "std::fmt", "Display Debug Formatter"), (Rust, "std::str", "FromStr"), (Rust, "std::process", "Command Stdio ExitCode"), (Rust, "std", "fs env io fmt thread mem process path time"),
    (Rust, "std::ops", "Deref DerefMut Add Sub Mul Div Index IndexMut Range"), (Rust, "std::borrow", "Cow"), (Rust, "std::error", "Error"), (Rust, "std::pin", "Pin"), (Rust, "std::future", "Future"), (Rust, "std::net", "TcpListener TcpStream IpAddr SocketAddr UdpSocket"),
    (Dart, "dart:convert", "jsonEncode jsonDecode utf8 base64 json LineSplitter"), (Dart, "dart:io", "File Directory Platform Process HttpServer HttpClient stdin stdout stderr"), (Dart, "dart:math", "Random min max pi sqrt pow sin cos Point"), (Dart, "dart:async", "Timer StreamController Completer StreamSubscription"), (Dart, "dart:typed_data", "Uint8List ByteData Float64List"),
    (Ruby, "json", "JSON"), (Ruby, "set", "Set"), (Ruby, "date", "Date DateTime"), (Ruby, "time", "Time"), (Ruby, "net/http", "Net"), (Ruby, "uri", "URI"), (Ruby, "fileutils", "FileUtils"), (Ruby, "securerandom", "SecureRandom"), (Ruby, "csv", "CSV"), (Ruby, "yaml", "YAML"), (Ruby, "erb", "ERB"), (Ruby, "logger", "Logger"), (Ruby, "tempfile", "Tempfile"), (Ruby, "pathname", "Pathname"), (Ruby, "digest", "Digest"), (Ruby, "open3", "Open3"), (Ruby, "ostruct", "OpenStruct"), (Ruby, "optparse", "OptionParser"), (Ruby, "benchmark", "Benchmark"), (Ruby, "bigdecimal", "BigDecimal"), (Ruby, "socket", "TCPServer TCPSocket"), (Ruby, "stringio", "StringIO"), (Ruby, "timeout", "Timeout"),
    (Swift, "Foundation", "Date URL Data JSONDecoder JSONEncoder FileManager UserDefaults DateFormatter URLSession URLRequest UUID NSObject Timer Bundle ProcessInfo NotificationCenter Locale Calendar"), (Swift, "SwiftUI", "View Text VStack HStack ZStack List NavigationStack Button Image Color State Binding ObservedObject StateObject EnvironmentObject App Scene"), (Swift, "UIKit", "UIViewController UIView UILabel UIButton UIImage UIColor UITableView UIApplication"), (Swift, "Combine", "AnyCancellable PassthroughSubject CurrentValueSubject Published ObservableObject"),
    (Haskell, "Data.Map (Map)", "Map"), (Haskell, "Data.Set (Set)", "Set"), (Haskell, "Data.Text (Text)", "Text"), (Haskell, "Data.Maybe", "fromMaybe catMaybes mapMaybe isJust isNothing fromJust"), (Haskell, "Data.List", "sort sortBy nub intercalate foldl' groupBy isPrefixOf"), (Haskell, "Control.Monad", "forM_ forM when unless void replicateM forever"), (Haskell, "Data.Char", "toUpper toLower isDigit isSpace isAlpha ord chr"),
    (Kotlin, "kotlinx.coroutines", "launch async runBlocking delay coroutineScope withContext Dispatchers"),
];
/// The headers of C, and those of C++.
#[rustfmt::skip]
const HEADERS: &[(&str, &str)] = &[
    ("stdio.h", "printf fprintf sprintf snprintf scanf fscanf sscanf FILE fopen fclose fread fwrite fgets fputs puts getchar putchar perror stdin stdout stderr EOF"), ("stdlib.h", "malloc calloc realloc free exit abort atoi atof strtol strtod rand srand qsort bsearch getenv system EXIT_SUCCESS EXIT_FAILURE"),
    ("string.h", "strlen strcpy strncpy strcmp strncmp strcat strchr strrchr strstr strtok strdup memcpy memset memmove memcmp"), ("stdint.h", "int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t intptr_t uintptr_t INT32_MAX UINT32_MAX INT64_MAX SIZE_MAX"), ("stdbool.h", "bool true false"), ("stddef.h", "size_t ptrdiff_t NULL offsetof"),
    ("math.h", "sqrt pow sin cos tan atan2 floor ceil fabs log log10 exp round fmod M_PI"), ("time.h", "time clock time_t clock_t localtime gmtime strftime difftime CLOCKS_PER_SEC"), ("ctype.h", "isalpha isdigit isspace isalnum toupper tolower"), ("assert.h", "assert"), ("errno.h", "errno ENOENT EINTR EAGAIN"), ("limits.h", "INT_MAX INT_MIN CHAR_BIT LONG_MAX UINT_MAX"),
    ("stdarg.h", "va_list va_start va_end va_arg"), ("signal.h", "signal raise SIGINT SIGTERM sigaction"), ("unistd.h", "read write close fork execvp getpid sleep usleep pipe dup2 unlink access"), ("pthread.h", "pthread_t pthread_create pthread_join pthread_mutex_t pthread_mutex_lock pthread_mutex_unlock"), ("fcntl.h", "open O_RDONLY O_WRONLY O_CREAT O_RDWR fcntl"),
];
#[rustfmt::skip]
const HEADERS_CPP: &[(&str, &str)] = &[
    ("iostream", "cout cin cerr endl clog"), ("string", "string to_string stoi stod getline wstring"), ("vector", "vector"), ("map", "map multimap"), ("unordered_map", "unordered_map"), ("set", "set multiset"), ("unordered_set", "unordered_set"), ("memory", "unique_ptr shared_ptr weak_ptr make_unique make_shared"),
    ("algorithm", "sort find find_if transform copy max min count_if any_of all_of reverse remove_if lower_bound for_each clamp"), ("numeric", "accumulate iota gcd lcm"), ("functional", "function bind hash"), ("utility", "pair move make_pair swap forward exchange"), ("tuple", "tuple make_tuple tie"), ("array", "array"), ("deque", "deque"), ("list", "list"), ("queue", "queue priority_queue"), ("stack", "stack"),
    ("optional", "optional nullopt"), ("variant", "variant visit holds_alternative monostate"), ("any", "any any_cast"), ("string_view", "string_view"), ("span", "span"), ("format", "format"), ("print", "print println"), ("sstream", "stringstream ostringstream istringstream"), ("fstream", "ifstream ofstream fstream"), ("iomanip", "setw setprecision setfill fixed"),
    ("thread", "thread jthread this_thread"), ("mutex", "mutex lock_guard unique_lock scoped_lock call_once"), ("condition_variable", "condition_variable"), ("atomic", "atomic atomic_bool atomic_int"), ("future", "future promise async"), ("chrono", "chrono"), ("random", "mt19937 random_device uniform_int_distribution uniform_real_distribution"), ("regex", "regex smatch regex_match regex_search regex_replace"),
    ("filesystem", "filesystem"), ("stdexcept", "runtime_error invalid_argument out_of_range logic_error"), ("exception", "exception"), ("limits", "numeric_limits"), ("cmath", "sqrt pow sin cos tan atan2 floor ceil fabs log log10 exp round fmod"), ("cstdio", "printf fprintf snprintf scanf FILE fopen fclose"), ("cstdlib", "malloc free exit getenv rand srand EXIT_SUCCESS EXIT_FAILURE"), ("cstring", "strlen strcmp strcpy memcpy memset memmove"),
    ("cstdint", "int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t"), ("cstddef", "size_t ptrdiff_t"), ("cassert", "assert"), ("ranges", "ranges views"), ("bitset", "bitset"), ("iterator", "back_inserter ostream_iterator istream_iterator"),
];

/// One way of importing a name: what to write, and where.
#[derive(Debug, Serialize)]
pub struct Offer {
    pub label: String,
    pub source: Source,
    /// From 1, in UTF-16 units, as the editor counts them.
    pub line: usize,
    pub column: usize,
    pub text: String,
}

/// Parts of a path without the extension.
fn stem(rel: &Path) -> String {
    slashes(&rel.with_extension(""))
}
fn slashes(p: &Path) -> String {
    p.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/")
}
/// How to go from a folder to a file.
fn from_to(dir: &Path, file: &Path) -> String {
    let (a, b): (Vec<_>, Vec<_>) = (dir.components().collect(), file.components().collect());
    let same = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    std::iter::repeat_n("..".to_string(), a.len() - same).chain(b[same..].iter().map(|c| c.as_os_str().to_string_lossy().into_owned())).collect::<Vec<_>>().join("/")
}
/// `active_support` and `active-support` as `ActiveSupport`.
fn camel(s: &str) -> String {
    s.split(['-', '_', '.']).map(|w| w.chars().next().map(|c| c.to_uppercase().chain(w.chars().skip(1)).collect::<String>()).unwrap_or_default()).collect()
}

struct Finder<'a> {
    root: &'a Path,
    path: PathBuf,
    dir: PathBuf,
    text: &'a str,
    name: &'a str,
    lang: Lang,
    define: Regex,
    found: Vec<(Source, String)>,
}

impl Finder<'_> {
    /// Reads files in parallel. `each` gives what to write to import the name from one, if it has it.
    fn scan(&mut self, dir: &Path, source: Source, depth: Option<usize>, each: impl Fn(&Path, &str) -> Option<String> + Sync) {
        let mut walk = WalkBuilder::new(dir);
        let project = source == Source::Project;
        if !project {
            walk.standard_filters(false).max_depth(depth);
        }
        walk.require_git(false).filter_entry(move |e| {
            let n = e.file_name().to_string_lossy();
            e.depth() == 0 || !e.file_type().is_some_and(|t| t.is_dir()) || !(n.starts_with('.') || ["testdata", "tests", "test", "examples"].contains(&&*n) && !project || ["node_modules", "vendor", "target", "build", "dist", "obj", "bin"].contains(&&*n) && project)
        });
        let (out, exts, own, name) = (Mutex::new(Vec::new()), self.lang.exts(), &self.path, self.name);
        walk.build_parallel().run(|| {
            Box::new(|entry| {
                let Ok(e) = entry else { return WalkState::Continue };
                let p = e.path();
                if !p.extension().is_some_and(|x| exts.iter().any(|o| x == *o)) || p == own || e.metadata().is_ok_and(|m| !m.is_file() || m.len() > MAX_SIZE) {
                    return WalkState::Continue;
                }
                let itself = p.file_stem().is_some_and(|s| s == name);
                let Ok(bytes) = fs::read(p) else { return WalkState::Continue };
                let text = String::from_utf8_lossy(&bytes);
                if itself || text.contains(name) {
                    if let Some(s) = each(p, &text) {
                        out.lock().unwrap().push(s);
                    }
                }
                WalkState::Continue
            })
        });
        let mut out = out.into_inner().unwrap();
        out.sort_by_cached_key(|s| (s.matches(['/', '.', '\\', ':']).count(), s.len(), s.clone()));
        self.found.extend(out.into_iter().map(|s| (source, s)));
    }

    fn known(&mut self) {
        let (lang, name) = (self.lang, self.name);
        for (_, place, names) in KNOWN.iter().filter(|k| k.0 == lang && k.2.split(' ').any(|n| n == name)) {
            let _ = names;
            self.found.push((Source::Standard, match lang {
                Rust => format!("use {place}::{name};"),
                Dart => format!("import '{place}';"),
                Ruby => format!("require '{place}'"),
                Swift => format!("import {place}"),
                Haskell if place.ends_with(')') => format!("import {place}"),
                Haskell => format!("import {place} ({name})"),
                _ => format!("import {place}.{name}"),
            }));
        }
    }

    fn run(&mut self) {
        let (root, name, lang) = (self.root.to_path_buf(), self.name.to_owned(), self.lang);
        let define = self.define.clone();
        let own_dir = self.dir.clone();
        let first = |re: &Regex, text: &str| re.captures(text).map(|c| c[1].to_string());
        match lang {
            Java | Kotlin | Scala | Groovy => {
                let package = Regex::new(r"(?m)^[ \t]*package[ \t]+([\w.]+)").unwrap();
                let own = first(&package, self.text).unwrap_or_default();
                let end = if lang == Java { ";" } else { "" };
                let line = |p: &str| (p != own && !p.is_empty()).then(|| format!("import {p}.{name}{end}"));
                self.scan(&root, Source::Project, None, |_, t| line(&define.find(t).and_then(|_| first(&package, t))?));
                let own_has = self.found.iter().any(|f| f.0 == Source::Project);
                for (source, p) in jvm(&root, &name, own_has) {
                    let given = p == "java.lang" || lang == Kotlin && ["kotlin", "kotlin.collections", "kotlin.io", "kotlin.text", "kotlin.sequences", "kotlin.ranges", "kotlin.comparisons"].contains(&p.as_str()) || lang == Scala && p == "scala";
                    self.found.extend(line(&p).filter(|_| !given).map(|l| (source, l)));
                }
                self.known();
            }
            CSharp | FSharp => {
                let space = Regex::new(r"(?m)^[ \t]*namespace[ \t]+([\w.]+)").unwrap();
                let own = first(&space, self.text).unwrap_or_default();
                let line = |n: &str| (own != n && !own.starts_with(&format!("{n}."))).then(|| if lang == CSharp { format!("using {n};") } else { format!("open {n}") });
                self.scan(&root, Source::Project, None, |_, t| line(&define.find(t).and_then(|_| first(&space, t))?));
                let member = Regex::new(&format!(r#"name="T:([\w.]+)\.{name}(?:`\d+)?""#)).unwrap();
                for (source, n) in dotnet(&root, &member) {
                    self.found.extend(line(&n).map(|l| (source, l)));
                }
            }
            Php => {
                let space = Regex::new(r"(?m)^[ \t]*namespace[ \t]+([\w\\]+)").unwrap();
                let own = first(&space, self.text).unwrap_or_default();
                let line = |_: &Path, t: &str| {
                    let what = if define.find(t)?.as_str().trim_start().starts_with("function") { "function " } else { "" };
                    first(&space, t).filter(|n| *n != own).map(|n| format!("use {what}{n}\\{name};"))
                };
                self.scan(&root, Source::Project, None, line);
                self.scan(&root.join("vendor"), Source::Library, None, line);
            }
            Go => {
                let line = |module: &str, dir: &Path, p: &Path| {
                    let rel = slashes(p.parent()?.strip_prefix(dir).ok()?);
                    (!rel.split('/').any(|s| s == "internal" && !module.is_empty() || s == "vendor" || s == "cmd") && !p.to_string_lossy().ends_with("_test.go")).then(|| format!("import \"{}\"", [module, &rel].iter().filter(|s| !s.is_empty()).map(|s| s.to_string()).collect::<Vec<_>>().join("/")))
                };
                let module = own_dir.ancestors().take_while(|d| d.starts_with(&root)).find(|d| d.join("go.mod").is_file()).map(Path::to_owned);
                let text = module.as_ref().and_then(|d| fs::read_to_string(d.join("go.mod")).ok()).unwrap_or_default();
                if let Some(d) = &module {
                    let path = text.lines().find_map(|l| l.strip_prefix("module ")).unwrap_or_default().trim().to_owned();
                    // Its own packages may use what is internal.
                    let rel_line = |p: &Path| { let rel = slashes(p.parent()?.strip_prefix(d).ok()?); (p.parent() != Some(&own_dir) && !p.to_string_lossy().ends_with("_test.go")).then(|| format!("import \"{}\"", if rel.is_empty() { path.clone() } else { format!("{path}/{rel}") })) };
                    self.scan(d, Source::Project, None, |p, t| define.find(t).and_then(|_| rel_line(p)));
                }
                let env = tools::which("go").and_then(|go| crate::command(&go).args(["env", "GOROOT", "GOMODCACHE"]).current_dir(&own_dir).envs(tools::env()).output().ok()).map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
                let mut env = env.lines().map(PathBuf::from);
                if let Some(std) = env.next().map(|d| d.join("src")).filter(|d| d.is_dir()) {
                    let internal = |p: &Path| p.strip_prefix(&std).is_ok_and(|r| r.components().any(|c| c.as_os_str() == "internal"));
                    self.scan(&std, Source::Standard, None, |p, t| (!internal(p)).then(|| define.find(t).and_then(|_| line("", &std, p)))?);
                }
                if let Some(cache) = env.next() {
                    for (path, version) in text.lines().map(|l| l.trim().trim_start_matches("require ")).filter_map(|l| { let mut w = l.split_whitespace(); Some((w.next()?, w.next()?)) }).filter(|(p, v)| p.contains('.') && v.starts_with('v')) {
                        // Capitals are written as `!a` there.
                        let folder: String = path.chars().flat_map(|c| if c.is_uppercase() { vec!['!', c.to_ascii_lowercase()] } else { vec![c] }).collect();
                        let dir = cache.join(format!("{folder}@{version}"));
                        self.scan(&dir, Source::Library, None, |p, t| define.find(t).and_then(|_| line(path, &dir, p)));
                    }
                }
            }
            C => {
                let cpp = !matches!(self.path.extension().and_then(|e| e.to_str()), Some("c" | "m")) && !(self.path.extension().is_some_and(|e| e == "h") && !self.text.contains("class ") && !self.text.contains("namespace ") && !self.text.contains("std::"));
                self.scan(&root, Source::Project, None, |p, t| {
                    define.find(t)?;
                    let rel = p.strip_prefix(&root).ok()?;
                    let parts: Vec<_> = rel.components().collect();
                    let shown = parts.iter().rposition(|c| c.as_os_str() == "include").map_or_else(|| from_to(&own_dir, p), |i| slashes(&parts[i + 1..].iter().collect::<PathBuf>()));
                    Some(format!("#include \"{shown}\""))
                });
                for (h, _) in if cpp { HEADERS_CPP } else { HEADERS }.iter().filter(|(_, names)| names.split(' ').any(|n| n == name)) {
                    self.found.push((Source::Standard, format!("#include <{h}>")));
                }
                if self.found.is_empty() {
                    for d in ["/usr/include", "/usr/local/include", "/opt/homebrew/include"].map(PathBuf::from) {
                        self.scan(&d, Source::Library, Some(3), |p, t| {
                            let rel = slashes(p.strip_prefix(&d).ok()?);
                            (!["bits/", "asm", "linux/", "c++/", "x86_64", "aarch64"].iter().any(|b| rel.starts_with(b)) && define.is_match(t)).then(|| format!("#include <{rel}>"))
                        });
                    }
                }
            }
            Js => self.js(),
            Ruby => {
                self.scan(&root, Source::Project, None, |p, t| define.find(t).map(|_| format!("require_relative '{}'", stem(Path::new(&from_to(&own_dir, p))))));
                self.known();
                let gem = Regex::new(r#"(?m)^[ \t]*gem[ \t(]+['"]([\w.-]+)['"]"#).unwrap();
                let list = fs::read_to_string(root.join("Gemfile")).unwrap_or_default();
                self.found.extend(gem.captures_iter(&list).filter(|c| camel(&c[1]).eq_ignore_ascii_case(&name)).map(|c| (Source::Library, format!("require '{}'", &c[1]))));
            }
            Dart => self.dart(),
            Elixir => {
                let module = Regex::new(&format!(r"(?m)^[ \t]*defmodule[ \t]+([\w.]+\.{name})[ \t]+do")).unwrap();
                let line = |_: &Path, t: &str| first(&module, t).map(|m| format!("alias {m}"));
                self.scan(&root, Source::Project, None, line);
                self.scan(&root.join("deps"), Source::Library, None, line);
            }
            Haskell => {
                let module = Regex::new(r"(?m)^module[ \t\n]+([\w.]+)").unwrap();
                self.scan(&root, Source::Project, None, |_, t| define.find(t).and_then(|_| first(&module, t)).filter(|m| m != "Main").map(|m| format!("import {m} ({name})")));
                self.known();
            }
            Lua => self.scan(&root, Source::Project, None, |p, _| {
                let rel = stem(p.strip_prefix(&root).ok()?);
                let rel = rel.strip_suffix("/init").unwrap_or(&rel);
                (rel.rsplit('/').next()? == name).then(|| format!("local {name} = require(\"{}\")", rel.trim_start_matches("src/").replace('/', ".")))
            }),
            Zig => {
                if ["std", "builtin"].contains(&name.as_str()) {
                    self.found.push((Source::Standard, format!("const {name} = @import(\"{name}\");")));
                }
                self.scan(&root, Source::Project, None, |p, _| (p.file_stem()? == name.as_str()).then(|| format!("const {name} = @import(\"{}\");", from_to(&own_dir, p))));
            }
            Rust => {
                self.scan(&root, Source::Project, None, |p, t| {
                    define.find(t)?;
                    let src = p.ancestors().find(|d| d.file_name().is_some_and(|n| n == "src"))?;
                    let mut parts: Vec<String> = stem(p.strip_prefix(src).ok()?).split('/').map(String::from).collect();
                    if parts.last().is_some_and(|l| ["mod", "lib", "main"].contains(&l.as_str())) {
                        parts.pop();
                    }
                    // From another crate of the workspace, by the name of its folder.
                    let top = if own_dir.starts_with(src) { "crate".into() } else { crate_name(src.parent()?)? };
                    Some(format!("use {};", [vec![top], parts, vec![name.clone()]].concat().join("::")))
                });
                self.known();
            }
            Swift => self.known(),
            Perl => {
                let package = Regex::new(&format!(r"(?m)^package[ \t]+((?:\w+::)*{name})\b")).unwrap();
                self.scan(&root, Source::Project, None, |_, t| first(&package, t).map(|p| format!("use {p};")));
            }
            Proto => self.scan(&root, Source::Project, None, |p, t| define.find(t).and_then(|_| Some(format!("import \"{}\";", slashes(p.strip_prefix(&root).ok()?))))),
        }
    }

    fn js(&mut self) {
        let (root, name, own_dir, define) = (self.root.to_path_buf(), self.name.to_owned(), self.dir.clone(), self.define.clone());
        // Written like the ones already there.
        let sample = Regex::new(r#"(?m)^[ \t]*import\b[^'"\n]*(['"])[^'"\n]*['"](;?)"#).unwrap().captures(self.text).map(|c| (c[1].to_string(), c[2].to_string()));
        let (q, end) = sample.unwrap_or_else(|| ("'".into(), ";".into()));
        let main = Regex::new(&format!(r"(?m)^export[ \t]+default[ \t]+(?:(?:abstract|async)[ \t]+)*(?:(?:class|function\*?)[ \t]+)?{name}\b")).unwrap();
        let line = |text: &str, from: &str| if main.is_match(text) { format!("import {name} from {q}{from}{q}{end}") } else { format!("import {{ {name} }} from {q}{from}{q}{end}") };
        self.scan(&root, Source::Project, None, |p, t| {
            let component = p.extension().is_some_and(|e| e == "vue" || e == "svelte");
            let rel = from_to(&own_dir, p);
            let rel = if rel.starts_with('.') { rel } else { format!("./{rel}") };
            if component {
                return (p.file_stem()? == name.as_str()).then(|| format!("import {name} from {q}{rel}{q}{end}"));
            }
            define.find(t)?;
            let rel = rel.rsplit_once('.').map_or(rel.as_str(), |(s, _)| s.trim_end_matches(".d"));
            Some(line(t, match rel.strip_suffix("/index") { Some(".") | None => rel, Some(d) => d }))
        });
        let Some(base) = own_dir.ancestors().take_while(|d| d.starts_with(&root)).find(|d| d.join("package.json").is_file()) else { return };
        let read = |p: PathBuf| fs::read_to_string(p).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
        let package = read(base.join("package.json")).unwrap_or_default();
        let inner = Regex::new(&format!(r"(?m)^[ \t]+(?:export[ \t]+)?(?:function|const|class|interface|type|let|var)[ \t]+{name}\b")).unwrap();
        for dep in ["dependencies", "peerDependencies", "devDependencies"].iter().filter_map(|k| package[*k].as_object()).flat_map(|o| o.keys()).filter(|d| !d.starts_with("@types/")) {
            let modules: Vec<_> = base.ancestors().map(|d| d.join("node_modules")).filter(|d| d.is_dir()).collect();
            let types = format!("@types/{}", dep.trim_start_matches('@').replace('/', "__"));
            let Some((dir, info)) = modules.iter().flat_map(|m| [m.join(&types), m.join(dep)]).find_map(|d| read(d.join("package.json")).map(|i| (d, i))) else { continue };
            let entry = info["types"].as_str().or(info["typings"].as_str()).or(info["exports"]["."]["types"].as_str()).unwrap_or("index.d.ts").to_owned();
            let text = [entry.clone(), format!("{entry}.d.ts"), info["main"].as_str().unwrap_or("index.js").to_owned()].iter().find_map(|f| fs::read_to_string(dir.join(f)).ok()).unwrap_or_default();
            // `export =` with everything within a namespace, as React does.
            if define.is_match(&text) || text.contains("export = ") && inner.is_match(&text) {
                self.found.push((Source::Library, line(&text, dep)));
            } else if camel(dep.rsplit('/').next().unwrap_or(dep)).eq_ignore_ascii_case(&name) {
                self.found.push((Source::Library, format!("import {name} from {q}{dep}{q}{end}")));
            }
        }
    }

    fn dart(&mut self) {
        let (root, own_dir, define) = (self.root.to_path_buf(), self.dir.clone(), self.define.clone());
        let base = own_dir.ancestors().take_while(|d| d.starts_with(&root)).find(|d| d.join("pubspec.yaml").is_file()).unwrap_or(&root).to_path_buf();
        let list = fs::read_to_string(base.join(".dart_tool/package_config.json")).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()).unwrap_or_default();
        let own = fs::read_to_string(base.join("pubspec.yaml")).unwrap_or_default();
        let own_name = own.lines().find_map(|l| l.strip_prefix("name:")).unwrap_or_default().trim().to_owned();
        self.scan(&base, Source::Project, None, |p, t| {
            define.find(t)?;
            Some(match p.strip_prefix(base.join("lib")) {
                Ok(rel) if !own_name.is_empty() => format!("import 'package:{own_name}/{}';", slashes(rel)),
                _ => format!("import '{}';", from_to(&own_dir, p)),
            })
        });
        self.known();
        // Only what the project asks for, not what comes with it.
        for p in list["packages"].as_array().into_iter().flatten() {
            let (Some(name), Some(uri)) = (p["name"].as_str(), p["rootUri"].as_str()) else { continue };
            if name == own_name || !own.lines().any(|l| l.trim_start().strip_prefix(name).is_some_and(|r| r.starts_with(':'))) {
                continue;
            }
            let dir = uri.strip_prefix("file://").map_or_else(|| base.join(".dart_tool").join(uri), PathBuf::from).join("lib");
            let tops: Vec<(String, String)> = fs::read_dir(&dir).into_iter().flatten().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "dart")).filter_map(|e| Some((e.file_name().to_string_lossy().into_owned(), fs::read_to_string(e.path()).ok()?))).collect();
            self.scan(&dir, Source::Library, None, |p, t| {
                define.find(t)?;
                let rel = slashes(p.strip_prefix(&dir).ok()?);
                // What is in `src` is offered by another file.
                let file = if rel.starts_with("src/") { tops.iter().find(|(_, t)| t.contains(&format!("export '{rel}'"))).or_else(|| tops.iter().find(|(f, _)| *f == format!("{name}.dart"))).map(|(f, _)| f.clone())? } else { rel };
                Some(format!("import 'package:{name}/{file}';"))
            });
        }
    }
}

fn crate_name(dir: &Path) -> Option<String> {
    let text = fs::read_to_string(dir.join("Cargo.toml")).ok()?;
    let name = text.lines().skip_while(|l| l.trim() != "[package]").find_map(|l| l.trim().strip_prefix("name")?.trim_start().strip_prefix('='))?;
    Some(name.trim().trim_matches('"').replace('-', "_"))
}

/// The packages with a class of that name, in the JDK and in the libraries that Maven and Gradle keep.
fn jvm(root: &Path, name: &str, enough: bool) -> Vec<(Source, String)> {
    let mut out = Vec::new();
    let homes = [std::env::var_os("JAVA_HOME").map(PathBuf::from), tools::which("javac").and_then(|p| fs::canonicalize(p).ok()?.parent()?.parent().map(Path::to_owned)), tools::java_for_ide().and_then(|p| p.parent()?.parent().map(Path::to_owned))];
    // Signatures of every class of Java, to compile for other versions.
    if let Some(zip) = homes.into_iter().flatten().map(|h| h.join("lib/ct.sym")).find(|p| p.is_file()).and_then(|p| fs::File::open(p).ok()).and_then(|f| zip::ZipArchive::new(std::io::BufReader::new(f)).ok()) {
        let end = format!("/{name}.sig");
        let all: HashSet<String> = zip.file_names().filter_map(|f| f.strip_suffix(&end)?.splitn(3, '/').nth(2).map(|p| p.replace('/', "."))).filter(|p| p.starts_with("java.") || p.starts_with("javax.")).collect();
        let mut all: Vec<_> = all.into_iter().collect();
        all.sort_by_key(|p| (!p.starts_with("java.util"), p.starts_with("java.awt") || p.starts_with("javax."), p.matches('.').count(), p.clone()));
        out.extend(all.into_iter().map(|p| (Source::Standard, p)));
    }
    let home = dirs::home_dir().unwrap_or_default();
    let mut jars = Vec::new();
    for base in [home.join(".m2/repository"), home.join(".gradle/caches/modules-2/files-2.1")] {
        jars.extend(WalkBuilder::new(base).standard_filters(false).build().flatten().map(|e| e.into_path()).filter(|p| p.extension().is_some_and(|e| e == "jar") && !p.to_string_lossy().ends_with("-sources.jar") && !p.to_string_lossy().ends_with("-javadoc.jar")));
    }
    let builds: String = WalkBuilder::new(root).max_depth(Some(4)).build().flatten().filter(|e| ["pom.xml", "build.gradle", "build.gradle.kts", "libs.versions.toml", "build.sbt"].iter().any(|n| e.file_name() == *n)).filter_map(|e| fs::read_to_string(e.path()).ok()).collect();
    // `artifact/version/artifact-version.jar`, with one more folder in Gradle.
    let asked = |p: &Path| p.ancestors().skip(2).take(2).filter_map(|d| d.file_name()).any(|a| a.len() > 2 && builds.contains(&*a.to_string_lossy()));
    let (direct, others): (Vec<_>, Vec<_>) = jars.into_iter().partition(|p| asked(p));
    let look = |jars: &[PathBuf]| -> Vec<String> {
        let end = format!("/{name}.class");
        let one = |jar: &PathBuf| -> Vec<String> {
            let zip = fs::File::open(jar).ok().and_then(|f| zip::ZipArchive::new(std::io::BufReader::new(f)).ok());
            zip.map(|z| z.file_names().filter_map(|f| f.strip_suffix(&end)).filter(|p| !p.starts_with("META-INF")).map(|p| p.replace('/', ".")).collect()).unwrap_or_default()
        };
        let mut found: Vec<String> = std::thread::scope(|s| jars.chunks(jars.len() / 8 + 1).map(|c| s.spawn(move || c.iter().flat_map(one).collect::<Vec<_>>())).collect::<Vec<_>>().into_iter().flat_map(|t| t.join().unwrap_or_default()).collect());
        found.sort_by_key(|p| (p.matches('.').count(), p.clone()));
        found.dedup();
        found
    };
    let mut libs = look(&direct);
    // What a dependency brings along, which may also be of another project.
    if libs.is_empty() && !enough && !builds.is_empty() {
        libs = look(&others);
    }
    out.extend(libs.into_iter().map(|p| (Source::Library, p)));
    out
}

/// The namespaces with a type of that name, from the documentation that comes with .NET and its packages.
fn dotnet(root: &Path, member: &Regex) -> Vec<(Source, String)> {
    let mut places = Vec::new();
    let homes = [std::env::var_os("DOTNET_ROOT").map(PathBuf::from), tools::which("dotnet").and_then(|p| fs::canonicalize(p).ok()?.parent().map(Path::to_owned)), Some("/usr/share/dotnet".into()), Some("/usr/lib/dotnet".into()), Some("/usr/local/share/dotnet".into())];
    if let Some(packs) = homes.into_iter().flatten().map(|h| h.join("packs")).find(|p| p.is_dir()) {
        places.push((Source::Standard, packs));
    }
    let reference = Regex::new(r#"<PackageReference[^>]*Include="([\w.-]+)""#).unwrap();
    let cache = std::env::var_os("NUGET_PACKAGES").map_or_else(|| dirs::home_dir().unwrap_or_default().join(".nuget/packages"), PathBuf::from);
    for e in WalkBuilder::new(root).max_depth(Some(4)).build().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "csproj" || x == "fsproj" || x == "props")) {
        let text = fs::read_to_string(e.path()).unwrap_or_default();
        places.extend(reference.captures_iter(&text).map(|c| (Source::Library, cache.join(c[1].to_lowercase()))));
    }
    let mut out = Vec::new();
    for (source, dir) in places {
        for e in WalkBuilder::new(dir).standard_filters(false).build().flatten().filter(|e| e.path().extension().is_some_and(|x| x == "xml")) {
            let text = fs::read_to_string(e.path()).unwrap_or_default();
            for c in member.captures_iter(&text) {
                let found = (source, c[1].to_string());
                if !out.contains(&found) {
                    out.push(found);
                }
            }
        }
    }
    out.sort_by_key(|(s, n)| (*s, n.matches('.').count(), n.clone()));
    out
}

/// Where a new import goes, and exactly what to write there.
fn place(lang: Lang, all: &str, statement: &str) -> (usize, String) {
    // Within the script of a component.
    let (from, to) = match Regex::new(r"(?m)^<script\b[^>]*>").unwrap().find(all) {
        Some(m) if lang == Js => (m.end(), all[m.end()..].find("</script>").map_or(all.len(), |i| m.end() + i)),
        _ => (0, all.len()),
    };
    let text = &all[from..to];
    let (imports, before) = lang.layout();
    if lang == Go {
        // A line of its own in the block, if there is one.
        if let Some(m) = Regex::new(r"(?ms)^import[ \t]*\(.*?^\)").unwrap().find(text) {
            return (from + m.end() - 1, format!("\t{}\n", statement.trim_start_matches("import ")));
        }
    }
    if lang == Js {
        let named = Regex::new(r#"^import \{ (\w+) \} from (['"][^'"]+['"])"#).unwrap();
        if let Some(c) = named.captures(statement) {
            let same = Regex::new(&format!(r"(?m)^[ \t]*import[ \t]+(?:\w+[ \t]*,[ \t]*)?\{{([^}}]*)\}}[ \t]*from[ \t]*{}", regex::escape(&c[2]))).unwrap();
            if let Some(names) = same.captures(text).and_then(|m| m.get(1)) {
                let kept = names.as_str().trim_end();
                let (at, more) = (from + names.start() + kept.len(), kept.ends_with(','));
                return (at, if more && names.as_str().contains('\n') { format!("\n  {},", &c[1]) } else { format!("{} {}", if more || kept.is_empty() { "" } else { "," }, &c[1]) });
            }
        }
    }
    if let Some(m) = Regex::new(imports).unwrap().find_iter(text).last() {
        let indent: String = m.as_str().chars().take_while(|c| *c == ' ' || *c == '\t').collect();
        return (from + m.end(), format!("\n{indent}{statement}"));
    }
    let after = |end: usize| from + text[..end].trim_end().len();
    if let Some(m) = Regex::new(before).unwrap().find(text).filter(|m| !m.as_str().trim().is_empty()) {
        if lang == Elixir {
            let indent: String = m.as_str().chars().take_while(|c| *c == ' ' || *c == '\t').collect();
            return (after(m.end()), format!("\n{indent}  {statement}\n"));
        }
        // PHP: what comes last of the opening, `declare` and `namespace`.
        let end = if lang == Php { Regex::new(before).unwrap().find_iter(text).last().map_or(m.end(), |l| l.end()) } else { m.end() };
        return (after(end), format!("\n\n{statement}{}", if text[end..].starts_with("\n\n") || text[end..].trim().is_empty() || text[..end].ends_with("\n") { "" } else { "\n" }));
    }
    if from > 0 {
        return (from, format!("\n{statement}"));
    }
    // After the notes at the top: a licence, or how to run it.
    let notes = Regex::new(r"\A(?:#!.*\n|/\*(?s:.*?)\*/\n|(?://|--).*\n)+").unwrap();
    let start = notes.find(text).map_or(0, |m| m.end());
    let rest = &text[start..];
    (start, format!("{}{statement}\n{}", if start > 0 { "\n" } else { "" }, if rest.starts_with('\n') || rest.is_empty() { "" } else { "\n" }))
}

/// `text` is the file as it is in the editor.
pub fn find(root: &Path, file: &str, name: &str, text: &str) -> Result<Vec<Offer>> {
    let path = resolve(root, file)?;
    let word = name.chars().next().is_some_and(|c| c.is_alphabetic() || c == '_') && name.chars().all(|c| c.is_alphanumeric() || c == '_');
    let Some(lang) = lang(file).filter(|_| word) else { return Ok(vec![]) };
    let define = lang.define(name);
    let used = Regex::new(&format!(r"\b{name}\b")).unwrap();
    // It is from here, or it is already imported.
    let imported = !matches!(lang, C | CSharp | FSharp | Ruby | Dart | Swift | Proto) && Regex::new(lang.layout().0).unwrap().find_iter(text).any(|m| used.is_match(m.as_str()));
    if imported || lang != Go && define.is_match(text) {
        return Ok(vec![]);
    }
    let mut f = Finder { root, dir: path.parent().unwrap_or(root).to_owned(), path, text, name, lang, define, found: vec![] };
    f.run();
    let mut seen = HashSet::new();
    let mut found = f.found;
    found.retain(|(_, s)| seen.insert(s.clone()));
    // Of these, one import gives many names, so having it is enough.
    let quoted = |s: &str| if lang == Go { s.trim_start_matches("import ").to_owned() } else { s.to_owned() };
    if found.iter().any(|(_, s)| text.lines().any(|l| l.trim() == quoted(s) || l.trim() == s)) {
        return Ok(vec![]);
    }
    found.truncate(MAX);
    Ok(found.into_iter().map(|(source, label)| {
        let (at, new) = place(lang, text, &label);
        let line = text[..at].matches('\n').count();
        let column = text[text[..at].rfind('\n').map_or(0, |i| i + 1)..at].encode_utf16().count();
        Offer { label, source, line: line + 1, column: column + 1, text: new }
    }).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Files of a project; the first is the one being edited. Gives it with the first import offered.
    fn after(files: &[(&str, &str)], name: &str) -> String {
        let t = tempfile::tempdir().unwrap();
        for (p, text) in files {
            let p = t.path().join(p);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
        let text = files[0].1;
        let Some(o) = find(t.path(), files[0].0, name, text).unwrap().into_iter().next() else { return "nothing".into() };
        let at: usize = text.split_inclusive('\n').take(o.line - 1).map(str::len).sum::<usize>() + o.column - 1;
        format!("{}{}{}", &text[..at], o.text, &text[at..])
    }

    #[test]
    fn imports_in_every_language() {
        let is = |files: &[(&str, &str)], name: &str, want: &str| assert_eq!(after(files, name), want, "{}", files[0].0);
        is(&[("a/A.java", "package a;\n\nclass A { Pedido p; }\n"), ("b/Pedido.java", "package b;\n\npublic final class Pedido {}\n")], "Pedido", "package a;\n\nimport b.Pedido;\n\nclass A { Pedido p; }\n");
        is(&[("A.kt", "package a\n\nimport x.Y\n\nval a = sumar(1)\n"), ("b/B.kt", "package b\n\nfun <T> List<T>.sumar(n: Int) = n\n")], "sumar", "package a\n\nimport x.Y\nimport b.sumar\n\nval a = sumar(1)\n");
        is(&[("A.scala", "object A { new Caja }\n"), ("B.scala", "package b.c\ncase class Caja()\n")], "Caja", "import b.c.Caja\n\nobject A { new Caja }\n");
        is(&[("A.cs", "using System;\n\nnamespace App;\nclass A { Caja c; }\n"), ("B.cs", "namespace App.Datos\n{\n    public partial class Caja {}\n}\n")], "Caja", "using System;\nusing App.Datos;\n\nnamespace App;\nclass A { Caja c; }\n");
        is(&[("a.php", "<?php\n\nnamespace App;\n\nnew Caja();\n"), ("vendor/x/Caja.php", "<?php\nnamespace X\\Y;\nfinal class Caja {}\n")], "Caja", "<?php\n\nnamespace App;\n\nuse X\\Y\\Caja;\n\nnew Caja();\n");
        is(&[("main.go", "package main\n\nimport (\n\t\"fmt\"\n)\n\nvar a = cajas.X\n"), ("go.mod", "module uno.com/app\n"), ("int/cajas/c.go", "package cajas\n")], "cajas", "package main\n\nimport (\n\t\"fmt\"\n\t\"uno.com/app/int/cajas\"\n)\n\nvar a = cajas.X\n");
        is(&[("main.go", "package main\n\nfunc main() { cajas.X() }\n"), ("go.mod", "module m\n"), ("cajas/c.go", "package cajas\n")], "cajas", "package main\n\nimport \"m/cajas\"\n\nfunc main() { cajas.X() }\n");
        is(&[("src/a.c", "int main() { printf(\"\"); }\n")], "printf", "#include <stdio.h>\n\nint main() { printf(\"\"); }\n");
        is(&[("src/a.cpp", "// Nota\n#include <map>\n\nstd::vector<int> v;\n")], "vector", "// Nota\n#include <map>\n#include <vector>\n\nstd::vector<int> v;\n");
        is(&[("src/a.cpp", "Caja c;\n"), ("include/uno/caja.hpp", "#pragma once\nclass Caja {\n};\n")], "Caja", "#include \"uno/caja.hpp\"\n\nCaja c;\n");
        is(&[("src/a.h", "#ifndef A_H\n#define A_H\n\nvoid f(caja *c);\n\n#endif\n"), ("src/caja.h", "typedef struct {\n  int a;\n} caja;\n")], "caja", "#ifndef A_H\n#define A_H\n\n#include \"caja.h\"\n\nvoid f(caja *c);\n\n#endif\n");
        is(&[("src/a.js", "import x from \"x\"\n\nsumar()\n"), ("lib/index.js", "export const sumar = 1\n")], "sumar", "import x from \"x\"\nimport { sumar } from \"../lib\"\n\nsumar()\n");
        is(&[("a.ts", "import { a } from './b';\nCaja;\n"), ("b.ts", "export abstract class Caja {}\n")], "Caja", "import { a, Caja } from './b';\nCaja;\n");
        is(&[("A.vue", "<template><Boton/></template>\n\n<script setup lang=\"ts\">\nconst a = 1\n</script>\n"), ("ui/Boton.vue", "<template/>\n")], "Boton", "<template><Boton/></template>\n\n<script setup lang=\"ts\">\nimport Boton from './ui/Boton.vue';\nconst a = 1\n</script>\n");
        is(&[("a.jsx", "useState()\n"), ("package.json", r#"{"dependencies":{"react":"1"}}"#), ("node_modules/@types/react/package.json", r#"{"types":"index.d.ts"}"#), ("node_modules/@types/react/index.d.ts", "export = React;\ndeclare namespace React {\n    function useState<S>(): S;\n}\n")], "useState", "import { useState } from 'react';\n\nuseState()\n");
        is(&[("a.rb", "# frozen_string_literal: true\n\nCaja.new\n"), ("lib/caja.rb", "module Uno\n  class Caja\n  end\nend\n")], "Caja", "# frozen_string_literal: true\n\nrequire_relative 'lib/caja'\n\nCaja.new\n");
        is(&[("lib/a.dart", "var c = Caja();\n"), ("pubspec.yaml", "name: app\n"), ("lib/src/caja.dart", "class Caja {}\n")], "Caja", "import 'package:app/src/caja.dart';\n\nvar c = Caja();\n");
        is(&[("a.ex", "defmodule A do\n  def f, do: Caja.x()\nend\n"), ("b.ex", "defmodule Uno.Caja do\nend\n")], "Caja", "defmodule A do\n  alias Uno.Caja\n\n  def f, do: Caja.x()\nend\n");
        is(&[("Main.hs", "module Main where\n\nmain = sumar 1\n"), ("Cosas.hs", "module Cosas where\n\nsumar :: Int -> Int\nsumar = id\n")], "sumar", "module Main where\n\nimport Cosas (sumar)\n\nmain = sumar 1\n");
        is(&[("a.lua", "print(cajas.x)\n"), ("src/uno/cajas.lua", "return {}\n")], "cajas", "local cajas = require(\"uno.cajas\")\n\nprint(cajas.x)\n");
        is(&[("a.zig", "pub fn main() void { std.debug.print(\"\", .{}); }\n")], "std", "const std = @import(\"std\");\n\npub fn main() void { std.debug.print(\"\", .{}); }\n");
        is(&[("src/main.rs", "//! Doc\n\nfn main() { HashMap::new(); }\n")], "HashMap", "//! Doc\n\nuse std::collections::HashMap;\n\nfn main() { HashMap::new(); }\n");
        is(&[("src/main.rs", "use a::b;\nfn main() { Caja; }\n"), ("src/uno/mod.rs", "pub struct Caja;\n")], "Caja", "use a::b;\nuse crate::uno::Caja;\nfn main() { Caja; }\n");
        is(&[("a.swift", "let d = Date()\n")], "Date", "import Foundation\n\nlet d = Date()\n");
        is(&[("a.proto", "syntax = \"proto3\";\npackage x;\n\nmessage A { Caja c = 1; }\n"), ("m/c.proto", "message Caja {}\n")], "Caja", "syntax = \"proto3\";\npackage x;\n\nimport \"m/c.proto\";\n\nmessage A { Caja c = 1; }\n");
        // Already there, or from here.
        is(&[("a.c", "#include <stdio.h>\nprintf();\n")], "printf", "nothing");
        is(&[("a/A.java", "package a;\nimport b.Pedido;\n"), ("b/Pedido.java", "package b;\npublic class Pedido {}\n")], "Pedido", "nothing");
        is(&[("a/A.java", "package a;\n"), ("a/Pedido.java", "package a;\npublic class Pedido {}\n")], "Pedido", "nothing");
        is(&[("a.xyz", "Caja\n")], "Caja", "nothing");
    }
}

//! Paths of the machine with the server, which may not be like this one: the app can run on a Mac and the server on
//! Windows, so `std::path` is of no use here.

/// Whether a whole path is one of Windows.
fn windows(path: &str) -> bool {
    path.starts_with("\\\\") || path.as_bytes().get(1) == Some(&b':')
}

pub fn join(root: &str, path: &str) -> String {
    if path.is_empty() {
        return root.to_owned();
    }
    if windows(root) {
        return format!("{}\\{}", root.trim_end_matches(['\\', '/']), path.replace('/', "\\"));
    }
    format!("{}/{path}", root.trim_end_matches('/'))
}

/// The part of `path` below `root`, with `/`.
pub fn inside(root: &str, path: &str) -> Option<String> {
    let (root, path) = if windows(root) { (root.replace('\\', "/"), path.replace('\\', "/")) } else { (root.to_owned(), path.to_owned()) };
    let root = root.trim_end_matches('/');
    let (start, rest) = path.split_at_checked(root.len())?;
    let same = if windows(&root.replace('/', "\\")) { start.eq_ignore_ascii_case(root) } else { start == root };
    if !same {
        return None;
    }
    if rest.is_empty() {
        return Some(String::new());
    }
    rest.strip_prefix('/').map(str::to_owned)
}

/// The address of a file, as language servers want it.
pub fn uri(path: &str) -> String {
    let path = if windows(path) { path.replace('\\', "/") } else { path.to_owned() };
    let (host, path) = match path.strip_prefix("//") {
        Some(shared) => (shared.split('/').next().unwrap_or_default().to_owned(), format!("/{}", shared.split_once('/').map_or("", |p| p.1))),
        None if path.starts_with('/') => (String::new(), path),
        None => (String::new(), format!("/{path}")),
    };
    let mut out = format!("file://{host}");
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'.' | b'_' | b'~' | b':' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// The path of a file from its address; nothing if it is not a file.
pub fn from_uri(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?;
    let (host, path) = rest.split_at(rest.find('/')?);
    let mut bytes = Vec::with_capacity(path.len());
    let mut left = path.as_bytes();
    while let [b, more @ ..] = left {
        let code = (*b == b'%').then(|| more.get(..2)).flatten().and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok());
        bytes.push(code.unwrap_or(*b));
        left = if code.is_some() { &more[2..] } else { more };
    }
    let path = String::from_utf8(bytes).ok()?;
    if !host.is_empty() && host != "localhost" {
        return Some(format!("\\\\{host}{}", path.replace('/', "\\")));
    }
    // `/c:/dir` is `C:\dir`.
    if path.as_bytes().get(2) == Some(&b':') {
        return Some(format!("{}{}", path[1..2].to_uppercase(), path[2..].replace('/', "\\")));
    }
    Some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn of_any_system() {
        assert_eq!(join("/home/a", "src/main.rs"), "/home/a/src/main.rs");
        assert_eq!(join("C:\\p", "src/main.rs"), "C:\\p\\src\\main.rs");
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(inside("/home/a", "/home/a/src/x"), Some("src/x".into()));
        assert_eq!(inside("/home/a", "/home/ab/x"), None);
        assert_eq!(inside("C:\\p", "c:\\P\\a\\b"), Some("a/b".into()));
        assert_eq!(inside("/home/ñ", "/home/"), None);
    }

    #[test]
    fn addresses_go_and_come_back() {
        for path in ["/home/a b/ñ#1.py", "/x/100%.rs", "C:\\Users\\Ana\\a b.py", "\\\\nas\\common\\a.txt"] {
            assert_eq!(from_uri(&uri(path)).as_deref(), Some(path), "{}", uri(path));
        }
        assert_eq!(uri("C:\\a b"), "file:///C:/a%20b");
        // As some servers write it.
        assert_eq!(from_uri("file:///c%3A/a/b.py").as_deref(), Some("C:\\a\\b.py"));
        assert_eq!(from_uri("jdt://contents/x"), None);
    }
}

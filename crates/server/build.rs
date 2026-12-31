//! The UI is embedded from `ui/dist`. Leave a placeholder so Rust builds without Node.
use std::{fs, path::Path};

fn main() {
    let dist = Path::new("../../ui/dist");
    if !dist.join("index.html").exists() {
        fs::create_dir_all(dist).unwrap();
        let html = "<meta charset=utf-8><p>Falta compilar la interfaz: <code>cd ui && npm ci && npm run build</code>";
        fs::write(dist.join("index.html"), html).unwrap();
    }
    println!("cargo:rerun-if-changed=../../ui/dist");
}

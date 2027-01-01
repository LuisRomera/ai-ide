//! Against a real server.

use aide_client::{address, term::Output, Project, Server};
use aide_core::config::Config;
use aide_server::{bind, Options};
use std::time::Duration;

async fn project() -> (tempfile::TempDir, Project) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("with space");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/ñ.py"), "print('hi')\n").unwrap();
    let config = Config::at(dir.path().join("config")).unwrap();
    let options = Options { host: [127, 0, 0, 1].into(), port: 0, any_port: true };
    let (app, serve) = bind(config, options).await.unwrap();
    tokio::spawn(serve);
    let runtime = tokio::runtime::Handle::current();
    let wrong = Server::new(&app.base(), Some("no"), runtime.clone()).unwrap();
    assert_eq!(wrong.info().await.unwrap_err().to_string(), "El token no es correcto.");
    let server = Server::new(&app.local_url(), None, runtime).unwrap();
    assert_eq!(server.info().await.unwrap().os, std::env::consts::OS);
    let project = server.open(&root.to_string_lossy()).await.unwrap();
    (dir, project)
}

#[test]
fn reads_addresses() {
    assert_eq!(address("192.168.1.5:7117").unwrap(), ("http://192.168.1.5:7117".into(), None));
    assert_eq!(address(" http://a:1/?token=x%2By ").unwrap(), ("http://a:1".into(), Some("x+y".into())));
    assert!(address("ftp://a").is_err());
    assert!(address("").is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn files() {
    let (_dir, p) = project().await;
    assert_eq!(p.name, "with space");
    let src = p.tree("src").await.unwrap();
    assert_eq!((src[0].name.as_str(), src[0].path.as_str(), src[0].dir), ("ñ.py", "src/ñ.py", false));
    let file = p.read("src/ñ.py").await.unwrap();
    assert_eq!(file.content, "print('hi')\n");
    let now = p.write("src/ñ.py", "print('later')\n", Some(&file.version)).await.unwrap();
    assert_eq!(p.read("src/ñ.py").await.unwrap().version, now);
    assert!(p.write("src/ñ.py", "lost", Some(&file.version)).await.is_err());
    assert!(p.read("no.py").await.is_err());
    assert_eq!(p.relative(&p.absolute("src/ñ.py")).as_deref(), Some("src/ñ.py"));
}

#[tokio::test(flavor = "multi_thread")]
async fn terminals() {
    let (_dir, p) = project().await;
    let all = tokio::time::timeout(Duration::from_secs(30), async {
        let t = p.start(Some("echo one-two && exit 3"), "test", (80, 24)).await.unwrap();
        let (input, mut output) = p.terminal(t.id).await.unwrap();
        let (mut said, mut drawn) = (Vec::new(), 0);
        loop {
            match output.recv().await.unwrap() {
                Output::Bytes(b) => {
                    drawn += b.len() as u64;
                    said.extend(b);
                    input.drawn(drawn);
                }
                end => return (String::from_utf8_lossy(&said).into_owned(), end),
            }
        }
    })
    .await
    .unwrap();
    assert!(all.0.contains("one-two"), "{all:?}");
    assert_eq!(all.1, Output::Exit(3));
}

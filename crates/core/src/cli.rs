//! Programs of others whose answers the IDE shows: `kubectl`, `docker`.

use crate::{tools, Error, Result};
use std::{io::{BufRead, BufReader, Read, Write}, process::{Child, Command, Stdio}, sync::{Arc, Mutex}, time::{Duration, Instant}};

/// These programs run others, like those to sign in, which have to end with them.
fn alone(c: &mut Command) -> &mut Command {
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(c, 0);
    c
}
fn stop(child: &mut Child) {
    // While it has not been waited for, nobody else can have its number.
    #[cfg(unix)]
    unsafe {
        libc::killpg(child.id() as i32, libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Runs something that ends by itself, but never waits for ever.
pub(crate) fn output(mut cmd: Command, input: Option<&str>, limit: Duration, explain: fn(&str) -> Error) -> Result<String> {
    let mut child = alone(&mut cmd).envs(tools::env()).stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let mut stdout = child.stdout.take().expect("piped");
    let out = std::thread::spawn(move || { let mut b = Vec::new(); let _ = stdout.read_to_end(&mut b); String::from_utf8_lossy(&b).into_owned() });
    // Read as it comes: it may be asking to sign in, and then it would not end.
    let (stderr, said) = (child.stderr.take().expect("piped"), Arc::new(Mutex::new(String::new())));
    let to = said.clone();
    let err = std::thread::spawn(move || for l in BufReader::new(stderr).lines().map_while(std::result::Result::ok) { let mut t = to.lock().unwrap(); t.push_str(&l); t.push('\n'); });
    if let (Some(text), Some(mut to)) = (input, child.stdin.take()) {
        let _ = to.write_all(text.as_bytes());
    }
    let start = Instant::now();
    let mut pause = 2;
    let status = loop {
        if let Some(s) = child.try_wait()? {
            break s;
        }
        let asks = asks_to_sign_in(&said.lock().unwrap());
        if asks || start.elapsed() > limit {
            stop(&mut child);
            return Err(if asks { Error::Invalid("sign-in|Hace falta iniciar sesión.".into()) } else { explain("No ha respondido a tiempo (deadline exceeded)") });
        }
        std::thread::sleep(Duration::from_millis(pause));
        pause = (pause + 2).min(25);
    };
    let out = out.join().unwrap_or_default();
    let _ = err.join();
    let err = said.lock().unwrap().clone();
    if status.success() { Ok(out) } else { Err(explain(if err.trim().is_empty() { &out } else { &err })) }
}

/// `kubelogin` and others write an address and a code, and wait for the user.
fn asks_to_sign_in(text: &str) -> bool {
    text.contains("devicelogin") || text.contains("/device") && text.contains("code")
}

/// A process that ends when nobody needs it.
pub struct Running(pub Child);
impl Drop for Running {
    fn drop(&mut self) {
        stop(&mut self.0);
    }
}

/// What it writes and its errors together, in the order they were written.
pub fn start_joined(mut c: Command) -> Result<(Running, std::io::PipeReader)> {
    c.envs(tools::env());
    start_joined_with(c)
}
/// The same, with the variables it already has.
pub fn start_joined_with(mut c: Command) -> Result<(Running, std::io::PipeReader)> {
    let (from, to) = std::io::pipe()?;
    let run = Running(alone(&mut c).stdin(Stdio::null()).stdout(to.try_clone()?).stderr(to).spawn()?);
    Ok((run, from))
}

/// For those with which there is a conversation: what it reads is open too.
pub fn start_talking(mut c: Command) -> Result<Running> {
    Ok(Running(alone(&mut c).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?))
}

pub fn start(mut c: Command) -> Result<Running> {
    Ok(Running(alone(&mut c).envs(tools::env()).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn helpers_end_too() {
        use std::fs;
        let t = tempfile::tempdir().unwrap();
        let file = t.path().join("pid");
        let mut c = Command::new("sh");
        c.arg("-c").arg(format!("sleep 60 & echo $! > '{0}.x'; mv '{0}.x' '{0}'; echo go to https://microsoft.com/devicelogin >&2; wait", file.display()));
        assert!(output(c, None, Duration::from_secs(20), |t| Error::Invalid(t.into())).unwrap_err().to_string().starts_with("sign-in|"));
        let pid: i32 = fs::read_to_string(&file).unwrap().trim().parse().unwrap();
        // It may take a moment for the system to collect it; a zombie has ended.
        let ended = || unsafe { libc::kill(pid, 0) } != 0 || fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| s.contains(") Z "));
        assert!((0..50).any(|_| { std::thread::sleep(Duration::from_millis(20)); ended() }));
    }

    #[test]
    fn knows_who_asks_to_sign_in() {
        assert!(asks_to_sign_in("To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABC") && !asks_to_sign_in("error code"));
    }
}

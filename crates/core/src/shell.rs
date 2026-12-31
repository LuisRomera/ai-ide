//! Terminals that open inside the Python environment of their folder, as if the user had
//! activated it. That happens after the user's own shell configuration, which could undo it.

use crate::python::{Env, Kind};
use portable_pty::CommandBuilder;
use std::{ffi::OsString, fs, io, path::{Path, PathBuf}};

/// The end of the bash and zsh start-up. `conda` is only there if the user's configuration has it.
const ENTER: &str = r#"
if [ -z "$AI_IDE_CONDA" ]; then . "$AI_IDE_ENV/bin/activate"
elif command -v conda >/dev/null 2>&1; then eval "$(conda "shell.$AI_IDE_CONDA" hook 2>/dev/null)"; conda activate "$AI_IDE_ENV"
else export PATH="$AI_IDE_ENV/bin:$PATH" CONDA_PREFIX="$AI_IDE_ENV"; fi
unset AI_IDE_ENV AI_IDE_CONDA
"#;

const BASH: &str = r#"# Written by AI IDE: the usual start-up of bash, and then the Python environment.
if [ -n "$AI_IDE_LOGIN" ]; then
  unset AI_IDE_LOGIN
  [ -r /etc/profile ] && . /etc/profile
  if [ -r ~/.bash_profile ]; then . ~/.bash_profile
  elif [ -r ~/.bash_login ]; then . ~/.bash_login
  elif [ -r ~/.profile ]; then . ~/.profile; fi
elif [ -r ~/.bashrc ]; then . ~/.bashrc; fi
"#;

/// zsh reads this first and goes on with the user's files; the rest runs before the first prompt.
const ZSH: (&str, &str) = (
    r#"# Written by AI IDE: enters the Python environment once zsh has started as usual.
if [ -n "$AI_IDE_ZDOTDIR" ]; then export ZDOTDIR="$AI_IDE_ZDOTDIR"; else unset ZDOTDIR; fi
unset AI_IDE_ZDOTDIR
_ai_ide_enter() {
  precmd_functions=(${precmd_functions:#_ai_ide_enter})
  unfunction _ai_ide_enter
"#,
    r#"}
typeset -ga precmd_functions
precmd_functions+=(_ai_ide_enter)
if [ -r "${ZDOTDIR:-$HOME}/.zshenv" ]; then . "${ZDOTDIR:-$HOME}/.zshenv"; fi
"#,
);

const FISH: &str = r#"if not set -q AI_IDE_CONDA; source "$AI_IDE_ENV/bin/activate.fish"; else if type -q conda; conda activate "$AI_IDE_ENV"; else; set -gx PATH "$AI_IDE_ENV/bin" $PATH; end; set -e AI_IDE_ENV; set -e AI_IDE_CONDA"#;

/// Scripts may be forbidden on Windows; then the same is done by hand.
const POWERSHELL: &str = r#"$e = $env:AI_IDE_ENV; $c = $env:AI_IDE_CONDA; Remove-Item Env:AI_IDE_ENV, Env:AI_IDE_CONDA -ErrorAction Ignore
try { if ($c) { conda activate $e } else { . "$e\Scripts\Activate.ps1" } } catch {
  $env:PATH = "$e\Scripts;$e;$env:PATH"; $env:VIRTUAL_ENV = $e
  $global:AiIdePrompt = $function:prompt; $global:AiIdeEnv = Split-Path $e -Leaf
  function global:prompt { "($global:AiIdeEnv) " + (& $global:AiIdePrompt) }
}
Remove-Variable e, c -ErrorAction Ignore"#;

fn file(dir: &Path, name: &str, text: &str) -> io::Result<PathBuf> {
    let path = dir.join(name);
    if fs::read(&path).ok().as_deref() != Some(text.as_bytes()) {
        fs::create_dir_all(path.parent().unwrap_or(dir))?;
        // Another terminal may be reading it.
        let new = path.with_extension(format!("{}.new", std::process::id()));
        fs::write(&new, text)?;
        fs::rename(new, &path)?;
    }
    Ok(path)
}

/// An interactive shell already inside an environment. `scripts` is a folder for the start-up files.
pub(crate) fn inside(shell: &str, login: bool, env: &Env, scripts: &Path) -> io::Result<CommandBuilder> {
    let mut b = CommandBuilder::new(shell);
    let name = Path::new(shell).file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
    let conda = env.kind == Kind::Conda;
    let known = match name.as_str() {
        "bash" if cfg!(unix) && (conda || env.dir.join("bin/activate").is_file()) => {
            b.arg("--rcfile");
            b.arg(file(scripts, "bashrc", &format!("{BASH}{ENTER}"))?);
            if login {
                b.env("AI_IDE_LOGIN", "1");
            }
            true
        }
        "zsh" if conda || env.dir.join("bin/activate").is_file() => {
            let rc = file(scripts, "zsh/.zshenv", &format!("{}{ENTER}{}", ZSH.0, ZSH.1))?;
            b.env("AI_IDE_ZDOTDIR", std::env::var_os("ZDOTDIR").unwrap_or_default());
            b.env("ZDOTDIR", rc.parent().unwrap_or(scripts));
            if login {
                b.arg("-l");
            }
            true
        }
        "fish" if conda || env.dir.join("bin/activate.fish").is_file() => {
            if login {
                b.arg("-l");
            }
            b.args(["-C", FISH]);
            true
        }
        "pwsh" | "powershell" if cfg!(windows) => {
            b.args(["-NoExit", "-Command", POWERSHELL]);
            true
        }
        _ => false,
    };
    if known {
        b.env("AI_IDE_ENV", &env.dir);
        if conda {
            b.env("AI_IDE_CONDA", name);
        }
    } else {
        if login {
            b.arg("-l");
        }
        for (k, v) in variables(env) {
            b.env(k, v);
        }
    }
    Ok(b)
}

/// What activating an environment changes, for programs that do not start from a shell of the user.
pub(crate) fn variables(env: &Env) -> Vec<(&'static str, OsString)> {
    let old = std::env::var_os("PATH").unwrap_or_default();
    let path = std::env::join_paths(env.programs().into_iter().chain(std::env::split_paths(&old))).unwrap_or(old);
    vec![("PATH", path), (if env.kind == Kind::Conda { "CONDA_PREFIX" } else { "VIRTUAL_ENV" }, env.dir.clone().into())]
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use portable_pty::{native_pty_system, PtySize};
    use std::io::{Read, Write};

    /// With each shell that is installed, and a user whose configuration puts another Python first.
    #[test]
    fn terminals_open_in_the_environment() {
        let t = tempfile::tempdir().unwrap();
        let home = fs::canonicalize(t.path()).unwrap().join("it's home");
        fs::create_dir_all(home.join(".config/fish")).unwrap();
        let made = std::process::Command::new("python3").args(["-m", "venv", "--without-pip"]).arg(home.join("mi env")).status();
        if !made.is_ok_and(|s| s.success()) {
            return;
        }
        let rc = "export PATH=\"/usr/bin:/bin:$PATH\"\nMARK=mine\nPS1='$ '\n";
        for f in [".bashrc", ".bash_profile", ".zshrc"] {
            fs::write(home.join(f), rc).unwrap();
        }
        fs::write(home.join(".config/fish/config.fish"), "set -gx PATH /usr/bin /bin $PATH\nset -g MARK mine\n").unwrap();
        crate::project::save(&home, &crate::project::ProjectSettings { python: "mi env".into(), ..Default::default() }).unwrap();
        let env = crate::python::for_terminal(&home, &home).unwrap();
        assert_eq!((env.kind, env.value.as_str()), (Kind::Venv, "mi env"));

        for (shell, login) in [("bash", false), ("bash", true), ("zsh", false), ("zsh", true), ("fish", false), ("sh", false)] {
            let Ok(program) = which::which(shell) else { continue };
            let mut b = inside(&program.to_string_lossy(), login, &env, &home.join("scripts")).unwrap();
            for (k, v) in [("HOME", home.as_os_str()), ("XDG_CONFIG_HOME", home.join(".config").as_os_str()), ("TERM", "dumb".as_ref())] {
                b.env(k, v);
            }
            b.cwd(&home);
            let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 400, pixel_width: 0, pixel_height: 0 }).unwrap();
            let mut child = pair.slave.spawn_command(b).unwrap();
            drop(pair.slave);
            let mut reader = pair.master.try_clone_reader().unwrap();
            let mut writer = pair.master.take_writer().unwrap();
            if shell == "fish" {
                // It asks what terminal this is, and waits for the answer.
                std::thread::sleep(std::time::Duration::from_millis(1500));
                writer.write_all(b"\x1b[?62;22c").unwrap();
                std::thread::sleep(std::time::Duration::from_millis(500));
            }
            writer.write_all(b"python -c 'import sys; print(\"IN\", sys.prefix)'; echo \"M=$MARK Z=$ZDOTDIR E=$AI_IDE_ENV.\"; exit\r").unwrap();
            let (done, finished) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let mut text = Vec::new();
                let _ = reader.read_to_end(&mut text);
                let _ = done.send(String::from_utf8_lossy(&text).into_owned());
            });
            let text = finished.recv_timeout(std::time::Duration::from_secs(20));
            let _ = child.kill();
            let text = text.unwrap_or_else(|_| panic!("{shell} does not end"));
            eprintln!("{shell} {login}: {text}");
            assert!(text.contains(&format!("IN {}", env.dir.display())), "{shell} {login}: {text}");
            assert!(text.contains("E=."), "{shell} {login}: {text}");
            if shell != "sh" {
                assert!(text.contains("M=mine Z= ") && text.contains("(mi env)"), "{shell} {login}: {text}");
            }
        }
    }
}

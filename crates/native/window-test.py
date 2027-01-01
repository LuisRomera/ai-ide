"""Opens the app built with `--features driver`, writes in a file, saves it and takes a picture.

Usage: window-test.py PROGRAM PICTURE"""
import json
import os
import pathlib
import queue
import subprocess
import sys
import tempfile
import threading
import time

program, picture = sys.argv[1:]
folder = pathlib.Path(tempfile.mkdtemp())
project = folder / "project"
project.mkdir()
(project / "notes.txt").write_text("one\n", encoding="utf-8")
home = {k: str(folder / k) for k in ("XDG_CONFIG_HOME", "XDG_DATA_HOME")}
app = subprocess.Popen([program, str(project)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
                       env={**os.environ, **home, "GPUI_KIT_DRIVER": "stdin", "GPUI_KIT_DRIVER_SIZE": "1200x760"})
answers = queue.Queue()
threading.Thread(target=lambda: [answers.put(line) for line in app.stdout], daemon=True).start()


def do(command):
    app.stdin.write(command + "\n")
    app.stdin.flush()
    return json.loads(answers.get(timeout=60))


def until(command, seconds=60):
    end = time.time() + seconds
    while time.time() < end:
        answer = do(command)
        if answer.get("ok"):
            return
        time.sleep(0.2)
    raise SystemExit(f"{command}: {answer}")


try:
    until("click label:notes.txt")
    time.sleep(2)
    save = "cmd-s" if sys.platform == "darwin" else "ctrl-s"
    for command in ("type two ñ 😀", f"key {save}"):
        answer = do(command)
        assert answer.get("ok"), answer
    end = time.time() + 20
    while (text := (project / "notes.txt").read_text(encoding="utf-8")) != "two ñ 😀one\n":
        assert time.time() < end, f"The file has {text!r}"
        time.sleep(0.2)
    print("It opened a file, wrote in it and saved it")
finally:
    try:
        do(f"screenshot {picture}")
    except Exception as e:  # the app may have ended
        print("No picture:", e)
    app.kill()

#!/usr/bin/env bash
# Opens the real app and checks what happens to what it is running when it is closed.
# Only for the machines of GitHub: it uses the settings of whoever runs it.
# Use: close-test.sh <the program, or on a Mac the .app>
set -euo pipefail
[ "${CI:-}" = true ] || { echo "Only for CI"; exit 1; }
app=$1
case "$(uname -s)" in
  Linux) config="${XDG_CONFIG_HOME:-$HOME/.config}/ai-ide" ;;
  Darwin) config="$HOME/Library/Application Support/ai-ide" ;;
  *) config="$(cygpath "$APPDATA")/ai-ide" ;;
esac
url=http://127.0.0.1:7117

fail() {
  echo "::error title=Closing::$*"
  [ -z "${DISPLAY:-}" ] || { wmctrl -l; import -window root closing.png; } || true
  cat app.log || true
  exit 1
}
step() { echo "== $*"; }
# within <seconds> <what should happen> <command…>
within() {
  local n=$(($1 * 4)) what=$2; shift 2
  for _ in $(seq "$n"); do "$@" && return; sleep .25; done
  fail "$what"
}
call() { curl -fsS -m 10 -H "Authorization: Bearer $(cat "$config/token")" -H 'Content-Type: application/json' "$@"; }
up() { [ -f "$config/token" ] && call "$url/api/info" -o /dev/null 2>/dev/null; }
down() { ! up; }
hidden() { [ -f "$config/background" ]; }
shown() { ! hidden; }
launch() {
  if [ "$(uname -s)" = Darwin ]; then open "$app"; else "$app" > app.log 2>&1 & fi
}
# What another copy does when one is in the background: call it, and end.
again() {
  if [ "$(uname -s)" = Darwin ]; then open "$app"; else timeout 20 "$app" || fail "The second copy did not end well ($?)"; fi
}
says() { call "$url/api/desktop" -d "{\"window\":\"main\",\"says\":\"$1\"}"; }
start_program() {
  # The program leaves a mark each second while it lives.
  rm -f beat; local dir; dir=$(pwd -W 2>/dev/null || pwd)
  local run='while true; do date > beat; sleep 1; done'
  [ "$(uname -s)" = Linux ] || [ "$(uname -s)" = Darwin ] || run='for /L %%i in (0,0,1) do (echo x>beat & ping -n 2 127.0.0.1 >nul)'
  call "$url/api/terms" -d "{\"root\":\"$dir\",\"title\":\"beat\",\"command\":\"$run\"}"; echo
  within 10 "The program did not start" test -f beat
}
beats() { rm -f beat; sleep 3; [ -f beat ]; }

step "Opens, and runs a program"
launch
within 60 "The app did not start" up
start_program

step "In the background, the program goes on"
# The server answers a little before there is a window.
within 15 "The window is not there" says hide 2>/dev/null
within 10 "It did not go to the background" hidden
beats || fail "The program stopped in the background"

step "Opening the app again shows it"
again
within 15 "It did not come back" shown
up || fail "The app ended"
beats || fail "The program stopped on coming back"

if [ "$(uname -s)" = Linux ]; then
  title='AI IDE'
  visible() { wmctrl -l | grep -q "$title"; }
  gone() { ! visible; }
  close_window() { wmctrl -a "$title"; sleep .5; wmctrl -c "$title"; sleep 2; }

  step "Closing the window asks, and Enter leaves it in the background"
  within 15 "The window is not there" visible
  sleep 5 # the page
  close_window
  visible || fail "It closed without asking"
  shown || fail "It hid without asking"
  xdotool key Return
  within 10 "Enter did not leave it in the background" hidden
  within 5 "The window is still there" gone
  beats || fail "The program stopped"
  again
  within 10 "The window did not come back" visible

  step "Cancel leaves everything as it was"
  close_window
  xdotool key Escape
  sleep 1
  visible && shown && up || fail "Cancelling did something"

  step "Stop and quit"
  close_window
  xdotool key shift+Tab
  sleep .3
  xdotool key Return
else
  step "Stop and quit"
  says quit || true
fi
within 15 "The app did not end" down
beats && fail "The program outlived the app"

if [ "$(uname -s)" = Linux ]; then
  step "With nothing running, it closes without asking"
  launch
  within 30 "The app did not start again" up
  within 15 "The window is not there" visible
  sleep 5
  close_window
  within 8 "It did not end" down
fi
echo "::notice title=Closing::What is running goes on in the background, and ends on quitting ($(uname -s))"

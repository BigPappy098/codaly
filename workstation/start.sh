#!/bin/bash
# Codaly agent computer.
#   RELAY_MODE=light   (default) headless Chromium only, no desktop, about 1/3 the memory
#   RELAY_MODE=desktop full desktop :1 → VNC → noVNC (6080), headed Chromium
# Both modes share the same Chromium profile (~/.chromium), so logins carry over.
# DevTools on 9222 is forwarded to 9223 for the orchestrator.
MODE="${RELAY_MODE:-light}"
# On stop: let Chromium exit cleanly so cookies/logins are flushed to disk.
trap 'pkill -TERM -x chromium; for i in $(seq 1 30); do pgrep -x chromium >/dev/null || break; sleep 0.2; done; exit 0' TERM INT
mkdir -p ~/Desktop ~/Downloads ~/.chromium
socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222 >/dev/null 2>&1 &
FLAGS=(--no-sandbox --test-type --no-first-run --no-default-browser-check --disable-dev-shm-usage
  --password-store=basic --remote-debugging-port=9222 --user-data-dir="$HOME/.chromium" --window-size=1440,900)

if [ "$MODE" = "desktop" ]; then
  rm -f /tmp/.X1-lock
  Xvfb :1 -screen 0 1440x900x24 -nolisten tcp >/dev/null 2>&1 &
  for i in $(seq 1 50); do [ -e /tmp/.X11-unix/X1 ] && break; sleep 0.1; done
  mkdir -p ~/.fluxbox && echo 'session.screen0.toolbar.visible: false' > ~/.fluxbox/init
  fluxbox >/dev/null 2>&1 &
  xsetroot -solid '#0d1018' 2>/dev/null
  x11vnc -display :1 -forever -shared -nopw -rfbport 5900 -quiet -noxdamage >/dev/null 2>&1 &
  websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
  FLAGS+=(--window-position=0,0 --start-maximized)
else
  FLAGS+=(--headless=new --disable-gpu --disable-extensions --disable-background-networking --renderer-process-limit=4)
fi

while true; do
  rm -f ~/.chromium/Singleton*
  chromium "${FLAGS[@]}" about:blank >/dev/null 2>&1 &
  wait $!
  sleep 2 & wait $!
done

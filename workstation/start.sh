#!/bin/bash
# Desktop :1 → VNC → noVNC (6080). Chromium with DevTools on 9222, forwarded to 9223.
rm -f /tmp/.X1-lock
Xvfb :1 -screen 0 1440x900x24 -nolisten tcp >/dev/null 2>&1 &
for i in $(seq 1 50); do [ -e /tmp/.X11-unix/X1 ] && break; sleep 0.1; done
mkdir -p ~/.fluxbox && echo 'session.screen0.toolbar.visible: false' > ~/.fluxbox/init
fluxbox >/dev/null 2>&1 &
xsetroot -solid '#0d1018' 2>/dev/null
x11vnc -display :1 -forever -shared -nopw -rfbport 5900 -quiet -noxdamage >/dev/null 2>&1 &
websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222 >/dev/null 2>&1 &
mkdir -p ~/Desktop ~/Downloads
while true; do
  rm -f ~/.chromium/Singleton*
  chromium --no-sandbox --test-type --no-first-run --no-default-browser-check --disable-dev-shm-usage \
    --password-store=basic --remote-debugging-port=9222 --user-data-dir="$HOME/.chromium" \
    --window-position=0,0 --window-size=1440,900 --start-maximized about:blank >/dev/null 2>&1
  sleep 2
done

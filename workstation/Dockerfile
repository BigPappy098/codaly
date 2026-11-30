# Codaly workstation: an isolated Linux desktop + browser for one agent.
FROM debian:bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 DISPLAY=:1
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb x11vnc fluxbox novnc websockify chromium socat xdotool imagemagick wmctrl xterm xclip \
      fonts-dejavu fonts-liberation fonts-noto-color-emoji fonts-noto-cjk \
      ca-certificates curl wget git jq unzip zip procps sudo nano less \
      python3 python3-pip python3-venv nodejs npm ffmpeg poppler-utils \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -s /bin/bash agent && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent
COPY start.sh /usr/local/bin/start.sh
RUN chmod +x /usr/local/bin/start.sh
USER agent
WORKDIR /home/agent
EXPOSE 6080 9223
CMD ["/usr/local/bin/start.sh"]

# Relay

**A self-hosted agent team with a live flow dashboard.** A Chief of Staff agent plans work, creates the specialist agents it needs, hands out tasks in parallel, and reports back. Every agent is a real [Claude Code](https://code.claude.com) process, and each can get its own isolated Linux computer with a browser that you can watch and take over.

> **Status:** early, personal project. Expect breaking changes.

## Features
- **Chief of Staff** that builds and manages its own team: standing specialists or one-off agents that retire when done.
- **Workflows (tabs):** separate teams, each with its own Chief, chat, flow and shared folder. They're isolated by default; add a **bridge** (two-way or one-way) to let one workflow's Chief hand work to another's.
- **Templates:** save a workflow's team as a template and start new workflows from it. Starter templates included.
- **Live flow view:** agents as nodes, with tasks and results traveling between them, live screen thumbnails, approvals and questions.
- **Agent computers:** each agent gets its own isolated Linux computer, light (headless browser, ~180 MB) or desktop (watch and take control), or works directly on the host machine.
- **Approvals:** risky actions wait for you (Allow / Always / Deny). Agents can also ask you questions.
- **Schedules:** recurring or one-time tasks for any agent.
- **Automatic capacity:** runs as many agents as the machine's free memory allows, and slows down when plan usage gets high.
- **Model control** per agent (Haiku, Sonnet, Opus, Fable), with automatic fallback when a model's allowance runs out.
- **Mobile-friendly UI:** bottom tabs, bottom sheets, pinch-zoom flow, and compact approvals.

## Requirements
- Linux with **Node.js 22.13+** and **Docker**
- **Claude Code** installed and logged in (`claude` works in your terminal)
- Optional: **Tailscale**, for private remote access from your phone

## Run
```bash
git clone <this repo> relay && cd relay
npm install
docker build -t relay-workstation:1 workstation/   # agent computer image, about 2.3 GB
npm start                                          # → http://127.0.0.1:4777
```
To run it as a service, see `deploy/relay.service`.

### Remote access (private)
Relay binds to `127.0.0.1` only. To reach it from your other devices, put it behind Tailscale. Use `serve`, never `funnel`:
```bash
sudo tailscale serve --bg --https=8446 http://127.0.0.1:4777
```
Relay only answers to the Tailscale login that owns the machine. Override this with `RELAY_OWNER`.

## How agents run
| | ◫ Light (default) | ▣ Desktop | ⌂ Host machine |
|---|---|---|---|
| Where | Own Docker container | Own Docker container | Your machine, in `workspaces/<id>/` |
| Browser | Headless Chromium | Chromium on a full desktop | Headless Chromium |
| Memory | ~180 MB | ~700 MB | – |
| Your files | Only through `/shared` | Only through `/shared` | Yes; edits and commands need approval unless the agent is Trusted |
| Live view | Browser thumbnails | Full screen, take control | – |

Agents (or you) can switch a computer between light and desktop at any time; files and browser logins carry over. Computers boot on an agent's first browser or desktop action and sleep when idle. Each workflow's shared folder (`workspaces/_shared…` on the host) is mounted at `/shared`.

## Configuration
Most settings are in the dashboard (⚙). Environment variables: `PORT` (4777), `HOST` (127.0.0.1), `MAX_AGENTS` (30), `CLAUDE_BIN` (claude), `RELAY_OWNER`, `PUBLIC_URL`.

## Usage and terms
Relay drives the Claude Code CLI using whatever authentication that CLI has. Use it for **your own** work, with **your own** account. Don't share a Pro/Max login with other people or offer Relay as a service on top of one. Anthropic's docs say products built on Claude Code should use API-key authentication. Before Relay ships publicly, it will support API keys as a first-class option.

## Tests
```bash
npm run test:ui       # dashboard on desktop, tablet and phone sizes (no AI usage)
npm run test:agents   # real agents on Haiku: light computers, workflows, bridges (small usage)
```
Both need Relay running. Screenshots land in `tests/output/`.

## Layout
```
server.js            orchestrator: agents, tasks, approvals, schedules, computers, HTTP + SSE
mcp-team.js          MCP server giving agents team tools (create, delegate, ask, schedule)
mcp-workstation.js   MCP server giving agents control of their computer (shell, files, screen, input)
public/              dashboard (vanilla JS, no build step)
workstation/         Docker image for agent computers
deploy/              systemd unit template
tests/               end-to-end tests (Playwright)
```

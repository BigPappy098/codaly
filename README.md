<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/wordmark-transparent.svg">
    <img src="brand/wordmark-on-light.svg" alt="Codaly" width="360">
  </picture>
</p>

<p align="center"><b>Your own team of Claude Code agents, start to finish.</b></p>

**A self-hosted agent team with a live flow dashboard.** The name comes from the *coda*, the closing section that brings a piece of music home. A Chief of Staff agent plans work, creates the specialist agents it needs, hands out tasks in parallel, and reports back. Every agent is a real [Claude Code](https://code.claude.com) process, and each can get its own isolated Linux computer with a browser that you can watch and take over.

> **Status:** early, personal project. Expect breaking changes.

## Features
- **Chief of Staff** that builds and manages its own team: standing specialists or one-off agents that retire when done.
- **Workflows (tabs):** separate teams, each with its own Chief, chat, flow and shared folder. They're isolated by default; add a **bridge** (two-way or one-way) to let one workflow's Chief hand work to another's.
- **Templates:** save a workflow's team as a template and start new workflows from it. Starter templates included.
- **Files in chat:** when an agent (or a cloud job) produces a file, it shows up as a card in the chat of whoever asked for it, up to the Chief: spreadsheets as tables, images inline, reports rendered, web pages in a sandboxed preview, PDFs, code. Open full screen or download. Copies stay in the workflow's shared folder.
- **Live flow view:** agents as nodes, with tasks and results traveling between them, live screen thumbnails, approvals and questions.
- **Agent computers:** each agent gets its own isolated Linux computer, light (headless browser, ~180 MB) or desktop (watch and take control), or works directly on the host machine.
- **Approvals:** risky actions wait for you (Allow / Always / Deny). Agents can also ask you questions.
- **Schedules:** recurring or one-time tasks for any agent.
- **Automatic capacity:** runs as many agents as the machine's free memory allows, and slows down when plan usage gets high.
- **☁ Cloud workers (optional):** the Chief can send heavy, self-contained jobs to Anthropic's cloud through a Claude Code routine, with live progress, questions and results coming straight back. A setup wizard walks you through it.
- **AI providers:** run Claude models on your own Claude Code login (default) or an Anthropic API key, and optionally add **OpenRouter** or **local models** (Ollama, LM Studio, llama.cpp, vLLM). You choose which models are available (and can limit any of them with a note); the Chief picks the right one for each job. Anthropic doesn't officially support non-Claude models in Claude Code.
- **Model control** per agent (Haiku, Sonnet, Opus, Fable), with automatic fallback when a model's allowance runs out.
- **Mobile-friendly UI:** bottom tabs, bottom sheets, pinch-zoom flow, and compact approvals.

## Requirements
- Linux with **Node.js 22.13+** and **Docker**
- **Claude Code** installed and logged in (`claude` works in your terminal)
- Optional: **Tailscale**, for private remote access from your phone

## Connectors
Give the Chief access to your apps with the 🔌 button:
- **Your Claude account's connectors** (Gmail, Google Calendar, Drive, Slack, Notion… connected at [claude.ai → Settings → Connectors](https://claude.ai/settings/connectors)) show up automatically. Turn on the ones the Chief may use.
- **The library** searches the official [MCP Registry](https://registry.modelcontextprotocol.io): every public MCP server. Add one with your key and Codaly tests it right away.
- **Add your own**: any MCP command or URL.

The Chief gets every connector that's on and gives them only to agents whose job needs them. Every other agent has none, not even your account's. Connector tools ask you first unless you choose "Allow without asking".

## Install the app (macOS)
1. Download `Codaly-x.y.z.dmg` from [Releases](../../releases), open it, and drag **Codaly** into **Applications**.
2. The app isn't signed yet, so the first time macOS says it can't verify the developer. Open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to Codaly. After that it opens normally.
3. Codaly checks the setup on first launch: **Claude Code** must be installed and signed in (or set up an API key / OpenRouter / local models). Docker and Tailscale are optional.

Codaly lives in the menu bar: closing the window keeps your agents running; **Quit Codaly** in the menu bar stops them. Data is kept in `~/Library/Application Support/Codaly`.

**Updates:** when a new release is out, Codaly shows a notice with a **Download** button. Open the new `.dmg` and drag Codaly into Applications to replace the old one. Your data stays put.

Linux: a portable `Codaly-x.y.z.AppImage` is built too. Windows builds are planned.

## Run from source
```bash
git clone <this repo> relay && cd relay
npm install
docker build -t relay-workstation:1 workstation/   # agent computer image, about 2.3 GB
npm start                                          # → http://127.0.0.1:4777
```
To run it as a service, see `deploy/relay.service`.

### Remote access (private)
Codaly binds to `127.0.0.1` only. To reach it from your other devices, put it behind Tailscale. Use `serve`, never `funnel`:
```bash
sudo tailscale serve --bg --https=8446 http://127.0.0.1:4777
```
Codaly only answers to the Tailscale login that owns the machine. Override this with `RELAY_OWNER`.

## How agents run
| | ◫ Light (default) | ▣ Desktop | ⌂ Host machine |
|---|---|---|---|
| Where | Own Docker container | Own Docker container | Your machine, in `workspaces/<id>/` |
| Browser | Headless Chromium | Chromium on a full desktop | Headless Chromium |
| Memory | ~180 MB | ~700 MB | – |
| Your files | Only through `/shared` | Only through `/shared` | Yes; edits and commands need approval unless the agent is Trusted |
| Live view | Browser thumbnails | Full screen, take control | – |

Agents (or you) can switch a computer between light and desktop at any time; files and browser logins carry over. Computers boot on an agent's first browser or desktop action and sleep when idle. Each workflow's shared folder (`workspaces/_shared…` on the host) is mounted at `/shared`.

## ☁ Cloud workers (optional)
Let the Chief hand heavy jobs (big research sweeps, scraping, data crunching, builds) to Anthropic's cloud instead of your machine. Each job gets a fresh cloud machine (4 CPU, 16 GB, Chrome).

- **Requires** a Claude plan with routines: **Pro, Max, Ultra, Team or Enterprise**. Cloud jobs count against that plan's usage. There's no separate machine charge.
- **Setup** takes about 5 minutes, once: **Settings → ☁ Cloud workers → Set up**. The wizard:
  1. opens a small public **inbox** on port **443** (Tailscale Funnel, or any HTTPS tunnel to `127.0.0.1:4790`). Anthropic's cloud can only reach HTTPS on port 443. It only accepts progress, questions and results for jobs Codaly sent, each with its own secret. The dashboard stays private.
  2. walks you through creating a **routine** on claude.ai with an **API trigger**. Creating the token is the one step only you can do.
  3. sends a live **test job** to confirm the round trip.
- **How it works:** nothing sits in your flow until it's needed. When a job calls for it, the Chief creates a ☁ cloud worker for that job (or you can, from *New agent*), and it retires itself when the job is done. Codaly fires the routine with the task plus a reporting protocol, and the cloud session reports progress, asks questions (answered in Codaly's approvals tray) and sends its result and files back. Files land in the workflow's shared folder under `cloud/`.
- **Limits:** 30 jobs an hour per routine. Cloud jobs start fresh every time and can't see your files. Anthropic's routines API is experimental and may change.

## AI providers
Settings → 🔌 AI providers. Every agent is a Claude Code process; this chooses what it talks to.

| Provider | How | Notes |
|---|---|---|
| Claude, your login (default) | Your installed Claude Code's sign-in | Uses your Claude plan |
| Claude, API key | Anthropic API key | Billed per use |
| OpenRouter | OpenRouter key + chosen models | Each model: use for anything, or limited, plus a note for the Chief |
| Local | Ollama / LM Studio / custom server address + chosen models | Same per-model limits; needs models with tool use and 64k+ context |

Keys stay on your machine and are never sent to the dashboard. Codaly strips any API key inherited from the environment, so an agent on your login never silently bills an API account. For non-Claude models Codaly points every Claude Code model slot at the chosen model and turns off Claude-only features (reasoning level, web search, pre-release betas, thinking requests).

## Configuration
Most settings are in the dashboard (⚙). Environment variables: `PORT` (4777), `HOST` (127.0.0.1), `MAX_AGENTS` (30), `CLAUDE_BIN` (claude), `RELAY_OWNER`, `PUBLIC_URL`.

## Usage and terms
Codaly drives the Claude Code CLI using whatever authentication that CLI has. Use it for **your own** work, with **your own** account. Don't share a Pro/Max login with other people or offer Codaly as a service on top of one. Anthropic's docs say products built on Claude Code should use API-key authentication. Before Codaly ships publicly, it will support API keys as a first-class option.

## Tests
```bash
npm run test:ui       # dashboard on desktop, tablet and phone sizes (no AI usage)
npm run test:agents   # real agents on Haiku: light computers, workflows, bridges (small usage)
npm run test:cloud    # cloud workers against a local mock of the routines API (no usage)
npm run test:providers # providers against a local mock model server (no usage)
```
All need Codaly running. For `test:cloud`, start Codaly with `RELAY_CLOUD_API=http://127.0.0.1:4799 RELAY_CLOUD_ALLOW_LOCAL=1` (test-only settings). Screenshots land in `tests/output/`.

## Layout
```
server.js            orchestrator: agents, tasks, approvals, schedules, computers, workflows, HTTP + SSE
cloud.js             optional cloud workers: routine firing, public job inbox, setup API
providers.js         AI providers: model catalog, per-agent backend setup, model lists, connection tests
platform.js          Linux/macOS differences: folders, finding Claude Code/Chrome/Tailscale, memory
mcp-team.js          MCP server giving agents team tools (create, delegate, ask, schedule)
mcp-workstation.js   MCP server giving agents control of their computer (shell, files, screen, input)
public/              dashboard (vanilla JS, no build step)
workstation/         Docker image for agent computers
desktop/             the Electron app (window, menu bar, updates)
deploy/              systemd unit template
tests/               end-to-end tests (Playwright)
```

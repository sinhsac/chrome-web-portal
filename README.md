# Chrome Web Portal — Self-Hosted Remote Browser Control, Screen Recorder & Auto-Screenshot Portal

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-4.21-000000?logo=express&logoColor=white)](https://expressjs.com/)
[![Google Chrome CDP](https://img.shields.io/badge/Google_Chrome-CDP_Headed-4285F4?logo=googlechrome&logoColor=white)](https://chromedevtools.github.io/devtools-protocol/)
[![FFmpeg](https://img.shields.io/badge/FFmpeg-H.264_%2B_Audio-007808?logo=ffmpeg&logoColor=white)](https://ffmpeg.org/)
[![Systemd Ready](https://img.shields.io/badge/Linux-Systemd_24%2F7-FCC624?logo=linux&logoColor=black)](scripts/install-systemd.sh)

**Chrome Web Portal** is a lightweight, self-hosted **remote Chrome browser management portal** for Linux servers, homelabs, and desktop workstations. Control a **real headed Google Chrome instance** (`1920x1080` X11 display) from any PC, tablet, or smartphone on your LAN through a sleek **chat-driven web UI** — complete with **live interactive remote control**, **detached background FFmpeg MP4 screen & audio recording**, **periodic auto-screenshot scheduling**, **1-click timelapse video generation**, and a built-in **media gallery**.

All browser tabs, recordings, and scheduled capture jobs run **100% detached in the background** on the host machine. Closing your remote browser or disconnecting from Wi-Fi never interrupts active sessions or recordings.

---

## Why Chrome Web Portal?

- **Headed Browser, Zero Monitor Required**: Runs real Google Chrome in **headed mode** on a dedicated `Xtigervnc` X11 display (`:99`, `1920x1080`, 24-bit color) with `xfwm4` — preserving full WebGL, extensions, media codecs, and authentic browser fingerprints without interfering with your physical display or XRDP sessions.
- **Multi-Profile Independent Chrome & Quick Server Switcher (`🧩 Profile / Server`)**: Create and switch between isolated Chrome profiles (separate cookies, history, extensions, and CDP ports `9229`, `9230`, ...) on the same host, plus register and quick-switch between multiple LAN Chrome Web Portal servers.
- **Single-Controller Remote Control Lock (`🔓 / 🎮 / 👁`)**: Prevents multi-user mouse, keyboard, and tab conflicts — one device holds exclusive control while all others stay in real-time **View-Only** mode with **Request Control**, **Force Takeover**, and idle auto-release.
- **Serialized Command Queue & Tab Health Detection**: FIFO async command queue (`Q`) with automatic retries/backoff eliminates racing CDP commands, while active tab probing detects `loading`, `interactive`, `complete`, `hung/timeout`, `error`, and renderer crash states in real time alongside live WebSocket RTT latency.
- **Resilient Pooled CDP Engine & Self-Healing Watchdog**: Maintains persistent per-tab multiplexed CDP WebSockets with 15s Ping/Pong keepalive, automatic socket retry on `ECONNRESET`, dual-stack `127.0.0.1` / `[::1]` failover, and a 4s background watchdog that auto-heals frozen or crashed Chrome processes without interrupting X11 or active recordings.
- **Mars Rover Telemetry & Smart Snapshot Architecture (`🛰️ Rover Snap`)**: Defaults to zero-bandwidth static `1920x1080` snapshots (auto-refreshing `+300ms` and `+1.15s` after every remote Click, Key, or Navigation) while streaming a 220-byte/sec **1Hz Mission Control Telemetry** heartbeat (`CPU`, `RAM`, FFmpeg live write `KB/s`, elapsed timer, mission countdown) for instant `0ms` command responsiveness over Wi-Fi.
- **Autonomous Segmented Recording Missions (`/auto`, `/mission`)**: Dispatch unattended server missions that open a URL, auto-play media, record in safe auto-split MP4 chunks (e.g. every 10–30 min), and automatically close the browser tab on completion to free RAM.

---

## Key Features

### 1. Chat-First Browser Command Center
- **Instant URL Launch**: Paste or type any domain or URL (e.g. `news.ycombinator.com`, `youtube.com`, `192.168.1.1:8080`) into the chat bar to open it on the host's Chrome browser and receive a rich **Session Card** with an automatic preview thumbnail.
- **Full Tab & Session Lifecycle**: Every visited URL is tracked with live `Open` / `Closed` state badges. Switch to an open tab, close a tab, bookmark it, or **reopen any previously closed session** with a single click — just like a desktop browser.
- **Slash Commands & Quick Chips**: Trigger `/snap`, `/fullsnap`, `/x11snap`, `/pdf`, `/rec 15m`, `/stop`, `/every 30s`, `/reopen`, `/tabs`, `/close`, `/reload`, or `/scroll` directly from chat.

### 2. Real-Time Interactive Live Screen, Remote Desktop Pinch-Zoom & Smart Login Assistant
- **Remote Desktop Multi-Touch Zoom & Pan (`100%–500%`)**: Pinch with 2 fingers (or use the floating `🔍 − / 100% / +` HUD or `Ctrl + Wheel`) to zoom and pan the `1920x1080` remote viewport up to `5x` **without zooming the webpage layout itself** — complete with 1-thumb viewport panning when zoomed and a live **Mini-Map Radar** in the corner.
- **Click, Scroll, Type & Paste Remotely (CDP + Native X11 `libXtst`)**: Stream the active Chrome tab over WebSocket (`CDP Screencast`) or switch to `X11 Full-Window` mode to click native Chrome tabs, extensions, OAuth popups, and "Save Password" dialogs with visual click-ripple feedback.
- **Always-Visible Remote Desktop Input & Login Dock**: Pinned at the thumb-zone bottom of Live View with live **Focused Input & Password Field Detection** (including Google/Facebook OAuth popup windows), masked password toggle (`👁`), **`Send`**, **`+Tab ⇥`** (type username & jump straight to password), **`+Enter ↵`** (type password & submit), virtual function keys (`Tab`, `Shift+Tab`, `Clear Input`, `Backspace`, `Esc`), and an expandable 2-field `User + Pass` macro drawer.
- **Side-by-Side Split View (`◫ Live & Login`)**: Watch and interact with Chrome live on the right pane while issuing chat commands on the left.

### 3. Background FFmpeg Screen + Audio Recorder with 8-Handle Precision ROI Crop
- **Interactive 8-Handle ROI Crop Canvas (`✂️ ROI Region`)**: Zoom in up to `500%` and drag or fine-tune any of the **8 touch-friendly corner/edge resize handles** directly on the live HTML5 `<canvas>` overlay (or pick `16:9`, `9:16 Shorts/TikTok`, `1:1` presets) to record or snapshot **only a specific widget, video player, or chart** instead of the full `1920x1080` screen — automatically aligned to even `YUV420p` H.264 macroblocks.
- **Manual or Timed Auto-Stop Recording**: Start unlimited background recording or set an automatic stop timer (`1m`, `5m`, `15m`, `30m`, `1h`, or custom duration via `/rec 10m`).
- **Isolated Virtual Browser Audio**: Creates a dedicated PipeWire / PulseAudio null sink (`mybrowser_sink`) so FFmpeg records clean browser audio alongside `1920x1080` X11 video without playing sound out of the server's physical speakers.
- **Studio-Grade MP4 Recording Priority Mode**: Automatically locks CDP `Emulation.setFocusEmulationEnabled` on the active tab (preventing adaptive streaming video players from downgrading HD bitrate), freezes background tabs (`Page.setWebLifecycleState('frozen')`) to dedicate 100% CPU to the recorded tab, disables Chrome occlusion/background throttling, and encodes `30 FPS CFR` `H.264 High Profile (CRF 17 Ultra / CRF 19 HQ)` with drift-compensated `48 kHz 192 kbps` stereo AAC (`aresample=async=1000`).

### 4. Periodic Auto-Capture Scheduler & 1-Click Timelapse
- **24/7 Background Visual Cron**: Schedule recurring screenshots every `10s`, `30s`, `1m`, `5m`, `15m`, `30m`, or `1h` targeting either the active tab or a specific URL (auto-reopens the URL if closed, with optional pre-capture page reload `F5`).
- **Multi-Mode Screenshots & PDF**: Capture **Tab Viewport**, **Full Long-Page (`captureBeyondViewport`)**, **Full X11 Desktop Window**, or **Print-to-PDF** (with automatic fallback to X11 capture on `chrome://` or self-signed SSL interstitials).
- **1-Click Timelapse MP4 Builder**: Stitch any scheduled screenshot series into a smooth `1080p H.264 MP4` timelapse video directly from the web UI.

### 5. Mobile-First PWA UI, Media Gallery & LAN Security
- **True Mobile-First & iOS/Android PWA (`manifest.webmanifest`)**: Dynamic `100dvh` + `window.visualViewport` virtual-keyboard sync, safe-area insets, anti-auto-zoom mobile inputs, thumb-zone Bottom Navigation Bar, floating scroll controls, and 1-tap Open Tabs pill strip right inside Chat.
- **Persistent Global Recording Control Banner & Floating Crop Quick-Bar**: An unmistakable red live recording banner stays pinned across all views with 1-tap **Stop & Save** and **Cancel/Discard**, paired with an on-canvas quick-action bar immediately after framing a crop region.
- **Built-in Cinema Player & Lightbox**: Filter saved recordings, timelapses, screenshots, and PDFs by type or domain; preview in-browser, download, or delete.
- **Auto-Retention Guard**: Configure maximum media age (days) or storage quota (GB) with real-time disk usage telemetry.
- **Strict Profile Isolation & Optional PIN Lock**: Static media routes expose only media subfolders (`recordings`, `screenshots`, `timelapses`, `pdfs`) — never exposing Chrome profile cookies — with optional SHA-256 PIN authentication for shared networks.

---

## Architecture

```mermaid
flowchart LR
    Client["LAN Web Client\n(Desktop / Mobile Browser)"] <-->|"HTTP REST + Range 206\n& WebSocket (/ws)"| Server["Node.js Express Portal\n(server.js)"]
    Server <-->|"CDP WebSocket\n(127.0.0.1:9229)"| Chrome["Headed Google Chrome\n(Single Persistent Profile)"]
    Chrome --- X11["Xtigervnc :99 + xfwm4\n(1920x1080x24 X11 Display)"]
    Chrome -->|"PULSE_SINK"| Audio["PipeWire / PulseAudio\nVirtual Sink (mybrowser_sink)"]
    X11 -->|"x11grab"| FFmpeg["FFmpeg Recorder &\nTimelapse Engine"]
    Audio -->|"pulse monitor"| FFmpeg
    FFmpeg --> Storage[("DATA_DIR\nrecordings / screenshots /\ntimelapses / pdfs / state")]
    Chrome --> Storage
```

---

## Quick Start

### 1. Prerequisites (Ubuntu / Debian)

Install Node.js (v20+), Google Chrome, FFmpeg, TigerVNC (`Xtigervnc`), `xfwm4`, and PulseAudio/PipeWire utilities:

```bash
sudo apt update
sudo apt install -y ffmpeg tigervnc-standalone-server xfwm4 x11-xserver-utils pulseaudio-utils
```

*(Ensure `google-chrome` is installed at `/usr/bin/google-chrome` and Node.js `>= 20` is available.)*

### 2. Clone & Configure

```bash
git clone https://github.com/sinhsac/chrome-web-portal.git
cd chrome-web-portal
npm install
cp .env.example .env
```

Edit `.env` to customize your port or storage path (e.g. an external SSD/HDD like `/media/DATA/mybrowser`):

```ini
HOST=0.0.0.0
PORT=3456
DATA_DIR=/media/DATA/mybrowser
DISPLAY_NUM=:99
SCREEN_WIDTH=1920
SCREEN_HEIGHT=1080
CDP_PORT=9229
PORTAL_PIN=
```

### 3. Run in Foreground or Install as a 24/7 Background Service

Run directly:

```bash
npm start
```

Or install as a persistent `systemd --user` background daemon (survives logouts and auto-starts on boot):

```bash
chmod +x scripts/install-systemd.sh
./scripts/install-systemd.sh
```

Then open **`http://<your-server-lan-ip>:3456`** from any device on your network!

---

## Chat Commands Cheat Sheet

| Command | Description |
| :--- | :--- |
| `<url>` (e.g. `github.com`) | Open URL in Chrome, capture preview snapshot, and create a Session Card |
| `/open <url>` | Force open URL in a new Chrome tab |
| `/here <url>` | Navigate the currently active Chrome tab to `<url>` |
| `/reopen` | Reopen the most recently closed URL session |
| `/tabs` | List all currently open Chrome tabs |
| `/close` / `/close all` | Close the active tab, or close all tabs and reset to a blank tab |
| `/snap` | Capture a viewport screenshot and post it to chat |
| `/fullsnap` | Capture a full-length scrolling webpage screenshot |
| `/x11snap` | Capture the entire `1920x1080` X11 Chrome window (including tab bar) |
| `/pdf` | Export the current webpage to a PDF document |
| `/auto 30m <url>` / `/mission 1h <url>` | Launch an **Autonomous Rover Mission** (open URL -> auto-split MP4 recording -> auto-close tab on done) |
| `/stop` | Stop active video recording and embed the MP4 player in chat |
| `/every 30s [url]` | Start a background periodic screenshot schedule (supports `s`, `m`, `h`) |
| `/every stop` | Pause all active periodic screenshot schedules |
| `/reload`, `/back`, `/forward` | Reload or navigate browser history on the active tab |
| `/scroll down` / `/scroll up` | Smooth-scroll the active webpage |
| `/clear` | Clear chat message history |
| `/help` | Show all available chat commands |

---

## API Overview

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/bootstrap` | Load full portal state, open Chrome tabs, active recording, schedules & disk stats |
| `POST` / `DELETE` | `/api/chat`, `/api/chat/:id` | Execute a URL/command, delete a single chat message, or clear chat history |
| `GET` / `POST` | `/api/tabs`, `/api/tabs/open`, `/api/tabs/close-all` | List open Chrome tabs, open a new tab, or close all tabs at once |
| `POST` / `DELETE` | `/api/tabs/:id/*` | Activate, navigate, reload, scroll, or close a specific Chrome tab |
| `POST` | `/api/sessions/:id/reopen` | Reopen a closed session or focus its active tab |
| `POST` | `/api/capture/screenshot` | Capture `viewport`, `fullpage`, or `x11` screenshot |
| `POST` | `/api/capture/pdf` | Print active tab to PDF |
| `POST` | `/api/browser/input` | Dispatch remote mouse, key, or 1-click `loginFill` (`User -> Tab -> Pass -> Enter`) |
| `POST` | `/api/record/region` | Set or clear the X11 Region-of-Interest (ROI) crop rectangle `{ x, y, width, height }` |
| `POST` | `/api/mission/start`, `/api/mission/stop` | Dispatch or stop an autonomous multi-segment recording & auto-cleanup mission |
| `GET` / `POST` | `/api/control/status`, `/acquire`, `/release`, `/request`, `/enabled` | Single-controller Remote Control Lock management |
| `GET` / `POST` / `DELETE` | `/api/profiles`, `/api/profiles/:id/switch`, `/stop` | Create, switch, stop, or delete independent Chrome profiles |
| `GET` / `POST` / `DELETE` | `/api/servers`, `/api/servers/:id` | Quick-switch registry for remote Chrome Web Portal LAN servers |
| `GET` | `/api/queue/status` | Inspect FIFO serialized command queue depth, retries, and active operation |
| `GET` | `/api/system/telemetry` | Read real-time CPU, RAM, FFmpeg write bitrate (`KB/s`), and active mission telemetry |
| `POST` | `/api/schedules` | Create a background periodic screenshot job |
| `POST` | `/api/timelapse` | Build an H.264 MP4 timelapse from a screenshot series |
| `GET` / `DELETE` | `/api/media`, `/api/media/:id` | List or delete saved recordings, screenshots, timelapses & PDFs |
| `WS` | `/ws` | Real-time state sync, live CDP/X11 frame stream & remote mouse/keyboard input |

---

## Project Structure

```text
chrome-web-portal/
├── server.js                  # Express HTTP API, Range media static router & WebSocket hub
├── .env.example               # Environment configuration template
├── scripts/
│   └── install-systemd.sh     # One-step Linux systemd --user 24/7 service installer
├── src/
│   ├── browserManager.js      # Xtigervnc :99, xfwm4, virtual audio sink & Chrome lifecycle
│   ├── x11InputWorker.py      # Native X11 XTest (libX11 + libXtst) mouse/key input bridge
│   ├── cdpClient.js           # Lightweight Chrome DevTools Protocol WebSocket client & screencast
│   ├── mediaService.js        # Screenshots, PDF export, FFmpeg H.264 recorder & timelapse builder
│   ├── schedulerService.js    # Persistent background periodic capture scheduler
│   └── stateStore.js          # Built-in SQLite 3.51 + WAL + FTS5 (diacritic-insensitive) state & search engine
└── public/
    ├── index.html             # Responsive SPA shell (Chat, Live View, Gallery, Schedules)
    ├── styles.css             # Modern Light & Dark theme system
    ├── app.js                 # Real-time WebSocket client, interactive canvas & media player
    └── icon.svg               # Portal vector icon
```

---

## Related Projects

- **[antigravity-web-portal](https://github.com/sinhsac/antigravity-web-portal)** — Self-hosted mobile-first web chat and multi-machine remote PC agent control portal for Antigravity CLI (`agy`).

---

## License

Released under the [MIT License](LICENSE).

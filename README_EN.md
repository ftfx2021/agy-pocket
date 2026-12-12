# AGY Pocket

[简体中文](./README.md) | **English**

> A self-hosted mobile remote cockpit for Google Antigravity 2.0.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-475569.svg)](#quick-start)

---

## Why AGY Pocket?

Official cloud remote control requires constant access to Google relay servers, while older community CDP tools target legacy VS Code `workbench.html` builds or stream tiny desktop screenshots that are hard to read on a phone.

**AGY Pocket** is purpose-built for **Google Antigravity 2.0**: it connects directly to your local Language Server, session transcripts, and CDP port to deliver a fast, native-feeling mobile PWA cockpit that you can self-host over LAN, Tailscale, or your own VPS.

---

## Features

- **Mobile-First PWA UI**: Crisp locally-bundled Lucide SVG icons (zero external CDN dependencies) and full-screen home-screen PWA support on iOS Safari and Android Chrome.
- **Smart Session Grouping**: Automatically filters out subagent and workflow noise, grouping main conversations cleanly into **Running** and **Idle** — while accurately tracking **active subagents** and **async background tasks** so waiting sessions are never mislabeled as idle.
- **Automatic Message Queue**: Send prompts while an agent or subagent is still running without losing messages. Messages enter a per-session FIFO queue (cancellable anytime) and auto-dispatch as soon as the session becomes idle.
- **Categorized Model Switcher**: Models are grouped by family (`Gemini`, `Claude / GPT`, `Orchestrator`) with inline reasoning-effort pills (`Low`, `Medium`, `High`, `XHigh`) and live quota badges.
- **Permission Presets & Live Approval Popups**: Switch between `Ask`, `Auto`, and `Turbo` presets from your phone; whenever desktop Antigravity pauses for command/tool approval, an interactive approval card pops up on your phone for one-tap Allow/Deny.
- **Artifacts, Git Diff & Live Logs**:
  - Browse and read session Markdown artifacts, code files, and images full-screen; clickable `file://` links inside chat messages open right in the mobile viewer.
  - Inspect workspace Git status and color-coded red/green diffs.
  - Tap any running subagent or background task card to inspect live steps and terminal logs.
- **Mobile Image Uploads**: Pick photos or error screenshots from your phone, upload them to your machine, and attach their paths directly to your prompt.
- **Quota Telemetry & Keep-Awake**: View 5-hour / weekly quota progress bars with reset countdowns, session / daily / 7-day token usage, and a one-tap macOS `caffeinate` keep-awake toggle.
- **Push Notifications**: Built-in support for **Bark (iOS)** and **Feishu / WeCom Webhooks** to notify you when long tasks finish or require approval.
- **Auto-Recovery on Restart**: Automatically discovers the live Language Server port and CSRF token from `~/.gemini/antigravity/daemon/hub_*.json` and `DevToolsActivePort` whenever Antigravity restarts.

---

## Prerequisites

1. **Node.js 18+**
2. **Google Antigravity 2.0** launched with CDP enabled:
   - **macOS**:
     ```bash
     open -a Antigravity --args --remote-debugging-port=0
     ```
   - **Windows (PowerShell)**:
     ```powershell
     & "$env:LOCALAPPDATA\Programs\Antigravity\Antigravity.exe" --remote-debugging-port=0
     ```

---

## Quick Start

### 1. Clone & Install

```bash
git clone https://github.com/ftfx2021/agy-pocket.git
cd agy-pocket
npm install
```

### 2. Configure

```bash
cp config.example.json config.json
```

Edit `config.json` and set a strong password:

```json
{
  "password": "your-strong-password",
  "port": 3563,
  "host": "127.0.0.1",
  "publicUrl": "https://your-domain.com/agy/",
  "notify": {
    "enabled": false,
    "barkUrl": "",
    "webhookUrl": ""
  }
}
```

- For **same Wi-Fi LAN** access, set `"host": "0.0.0.0"` and open `http://<your-computer-lan-ip>:3563` on your phone.
- For **public VPS / reverse proxy** access, keep `"host": "127.0.0.1"` and forward via SSH tunnel, frp, or Tailscale.

### 3. Start

```bash
npm start
```

---

## Self-Hosting Behind Nginx (HTTPS + SSH Reverse Tunnel)

### 1. Nginx Subpath Proxy

```nginx
location = /agy {
    return 301 /agy/;
}

location ^~ /agy/ {
    proxy_pass http://127.0.0.1:3563/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 1800s;
    proxy_buffering off;
}
```

Reload Nginx: `nginx -t && nginx -s reload`

### 2. Open Reverse SSH Tunnel on Your Workstation

```bash
ssh -N -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -R 3563:127.0.0.1:3563 root@your-server-ip
```

*(Tip: use macOS `LaunchAgent`, Linux `systemd`, or `frp` for automatic reconnection.)*

---

## Security Notes

- `config.json`, `uploads/`, and `logs/` are ignored by `.gitignore`. Never commit credentials.
- The file reader enforces home-directory scoping and blocks sensitive paths (`~/.ssh/`, `.env`, `*.pem`, `*.key`, etc.).
- Always serve behind **HTTPS** with a strong password when exposing to the public internet.

## License

[MIT](./LICENSE)

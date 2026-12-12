# AGY Pocket

**简体中文** | [English](./README_EN.md)

> 自托管的 Google Antigravity 2.0 手机远程控制台，随时随地用手机监控并调度电脑上的 AI 干活。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-475569.svg)](#快速开始)

---

## 为什么做 AGY Pocket？

Google Antigravity 2.0 官方网页版需要依赖 Google 云端中转，国内手机不开梯子经常连不上；而早期的社区 CDP 远控工具多半停留在 Antigravity 1.x（VS Code `workbench.html` 架构）或直接传桌面截图，在手机竖屏上几乎没法用。

**AGY Pocket** 专为 **Antigravity 2.0** 打造：直接读取本地 Language Server、会话记录与 CDP 调试接口，提供原生手机 PWA 聊天与控制体验，配合自己的公网服务器或局域网即可**免梯子直连**。

---

## 核心特性

- **原生手机 PWA 界面**：全套本地 Lucide 矢量图标（零外网 CDN 依赖），支持 iPhone Safari / Android Chrome「添加到主屏幕」全屏运行。
- **主会话分组与精准状态**：自动过滤子智能体与后台 workflow 噪音，按 **「执行中」/「空闲」** 清晰分组；精准识别**正在运行的子智能体**与**异步后台任务**，不会把等回调的会话误判为空闲。
- **消息自动排队防吞没**：主会话或子智能体正在执行时，手机发出的消息自动进入 FIFO「待发送队列」（支持随时取消），待空闲后自动按序发出。
- **模型分类切换**：按 `Gemini` / `Claude & GPT` / `Orchestrator` 分类展示，推理强度（`Low` / `Medium` / `High` / `XHigh`）横排一点即切，实时附带额度剩余角标。
- **Agent 权限模式 & 实时审批弹窗**：支持手机端切换 `Ask` / `Auto` / `Turbo` 权限档位；电脑端弹出命令/工具确认框时，手机端实时弹出审批卡片一键允许或拒绝。
- **会话文档、Git Diff & 实时日志**：
  - 顶部一键查看当前会话所有 Markdown Artifact / 代码 / 图片，对话内 `file://` 链接直接可点开阅读；
  - 内置 Git 变更列表与红绿高亮 Diff 审查；
  - 点击运行中的子智能体或后台任务卡片，直接查看实时步骤与终端日志。
- **手机相册传图**：直接从手机选图/报错截图上传到电脑并自动附带路径发给 Antigravity 分析。
- **额度遥测 & 主机防休眠**：5 小时 / 每周额度进度条与重置倒计时、当前会话 / 今日 / 近 7 天 Token 统计，macOS 支持一键 `caffeinate` 防休眠断网。
- **锁屏推送通知**：支持 **iPhone Bark** 与 **飞书 / 企业微信 Webhook**，任务完成或等待审批时自动推送到手机。
- **客户端重启自愈**：自动从 `~/.gemini/antigravity/daemon/hub_*.json` 与 `DevToolsActivePort` 发现最新端口和 CSRF Token，重启 Antigravity 无需重新配置。

---

## 前置要求

1. **Node.js 18+**
2. **Google Antigravity 2.0** 以开启 CDP 调试端口的方式启动：
   - **macOS**：
     ```bash
     open -a Antigravity --args --remote-debugging-port=0
     ```
   - **Windows (PowerShell)**：
     ```powershell
     & "$env:LOCALAPPDATA\Programs\Antigravity\Antigravity.exe" --remote-debugging-port=0
     ```
   - *(注：如果你安装了 `agy-powertools` 或 `agy-capsule` 并使用其启动器，调试端口已自动开启。)*

---

## 快速开始

### 1. 克隆并安装依赖

```bash
git clone https://github.com/ftfx2021/agy-pocket.git
cd agy-pocket
npm install
```

### 2. 配置密码

```bash
cp config.example.json config.json
```

编辑 `config.json`（务必修改默认密码）：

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

- 如果仅在**同一 Wi-Fi 局域网**内访问，可将 `"host"` 改为 `"0.0.0.0"`，手机访问 `http://<电脑局域网IP>:3563`。
- 如果通过**自己的公网服务器**访问，保持 `"host": "127.0.0.1"`，按下方配置反向隧道即可。

### 3. 启动服务

```bash
npm start
```

---

## 公网免梯子部署（推荐：SSH 反向隧道 + Nginx HTTPS）

如果你有一台国内公网服务器（如阿里云/腾讯云 ECS）和已配置 HTTPS 的域名，可以将 AGY Pocket 挂载到任意子路径（例如 `/agy/`）：

### 1. 在公网服务器 Nginx 中添加反代块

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

重载 Nginx：`nginx -t && nginx -s reload`

### 2. 在本地电脑建立反向隧道

```bash
ssh -N -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -R 3563:127.0.0.1:3563 root@your-server-ip
```

*(推荐在 macOS 上使用 `LaunchAgent`、在 Linux 上使用 `systemd`、在 Windows 上使用 `frp` / 计划任务保持隧道自动重连。)*

完成后，手机直接访问 `https://your-domain.com/agy/` 即可使用！

---

## 安全说明

- `config.json`、`uploads/` 与 `logs/` 已加入 `.gitignore`，切勿提交个人密码或密钥。
- 文件查看接口内置路径穿越防护，限制在当前用户主目录内，并自动拦截 `~/.ssh/`、`.env`、`*.pem`、`*.key` 等敏感文件。
- 强烈建议在公网部署时使用 **HTTPS** 并设置强密码。

## License

[MIT](./LICENSE)

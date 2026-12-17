import express from 'express';
import http from 'http';
import WebSocket from 'ws';
import { createHmac, randomBytes, randomUUID } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { execFileSync, spawn } from 'child_process';
import os from 'os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const configPath = join(__dirname, 'config.json');
const brainRoot = join(os.homedir(), '.gemini', 'antigravity', 'brain');
const daemonRoot = join(os.homedir(), '.gemini', 'antigravity', 'daemon');
const uploadsDir = join(__dirname, 'uploads');

function getLiveLsConnection() {
  if (existsSync(daemonRoot)) {
    try {
      const files = readdirSync(daemonRoot)
        .filter(f => /^hub_\d+\.json$/.test(f))
        .map(f => {
          const full = join(daemonRoot, f);
          return { full, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const item of files) {
        try {
          const d = JSON.parse(readFileSync(item.full, 'utf-8'));
          if (!d?.httpPort || !d?.csrfToken) continue;
          if (d.pid) {
            try { process.kill(Number(d.pid), 0); } catch { continue; }
          }
          return { lsAddr: `127.0.0.1:${d.httpPort}`, csrf: String(d.csrfToken), startedAt: item.mtime || 0 };
        } catch {}
      }
    } catch {}
  }
  return {
    lsAddr: process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387',
    csrf: process.env.ANTIGRAVITY_CSRF_TOKEN || '',
    startedAt: 0
  };
}

let userConfig = {};
if (existsSync(configPath)) {
  userConfig = JSON.parse(readFileSync(configPath, 'utf-8'));
}

const PORT = Number(process.env.AGY_POCKET_PORT || userConfig.port || 3563);
const HOST = String(process.env.AGY_POCKET_HOST || userConfig.host || '127.0.0.1');
const AUTH_PASSWORD = String(process.env.AGY_POCKET_PASSWORD || userConfig.password || 'antigravity');
if (!userConfig.authSecret) {
  userConfig.authSecret = randomBytes(32).toString('hex');
  try { writeFileSync(configPath, JSON.stringify(userConfig, null, 2)); } catch {}
}
const AUTH_SECRET = String(userConfig.authSecret);
const COOKIE_NAME = String(process.env.AGY_POCKET_COOKIE || userConfig.cookieName || 'agy2_chat_auth');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function signToken(ts) {
  const sig = createHmac('sha256', AUTH_SECRET).update(String(ts)).digest('hex');
  return `${ts}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const [ts, sig] = token.split('.');
  const expected = createHmac('sha256', AUTH_SECRET).update(ts).digest('hex');
  return sig === expected;
}

function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function getCdpPort() {
  const candidates = [
    join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
    process.env.APPDATA ? join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort') : '',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Antigravity', 'DevToolsActivePort') : '',
    join(os.homedir(), '.config', 'Antigravity', 'DevToolsActivePort')
  ].filter(Boolean);
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const line = readFileSync(p, 'utf-8').split(/\r?\n/)[0]?.trim();
      const port = Number.parseInt(line, 10);
      if (Number.isInteger(port) && port > 0 && port < 65536) return port;
    } catch {}
  }
  return 9000;
}

async function getActiveDesktopTarget() {
  try {
    const port = getCdpPort();
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const list = await res.json();
    const page = list.find(t => t.type === 'page' && typeof t.url === 'string' && /^https?:\/\/(127\.0\.0\.1|localhost):\d+/i.test(t.url));
    if (!page) return null;
    const m = page.url.match(/\/c\/([0-9a-f-]{36})/i);
    return {
      url: page.url,
      origin: new URL(page.url).origin,
      wsUrl: page.webSocketDebuggerUrl,
      title: page.title || '',
      conversationId: m ? m[1] : null
    };
  } catch {
    return null;
  }
}

async function cdpCall(wsUrl, actionsFn) {
  const ws = new WebSocket(wsUrl);
  let msgId = 1;
  const pending = new Map();

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('CDP 连接超时')); }, 3000);
    ws.on('open', () => { clearTimeout(timer); resolve(); });
    ws.on('error', err => { clearTimeout(timer); reject(err); });
    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
          else resolve(msg.result);
        }
      } catch {}
    });
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = msgId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 6000);
    pending.set(id, {
      resolve: v => { clearTimeout(timer); resolve(v); },
      reject: e => { clearTimeout(timer); reject(e); }
    });
    ws.send(JSON.stringify({ id, method, params }));
  });

  try {
    return await actionsFn(send);
  } finally {
    try { ws.close(); } catch {}
  }
}

function extractUserText(raw = '') {
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m) return m[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim();
}

function getTranscriptPath(id) {
  return join(brainRoot, id, '.system_generated', 'logs', 'transcript.jsonl');
}

function getFullTranscriptPath(id) {
  return join(brainRoot, id, '.system_generated', 'logs', 'transcript_full.jsonl');
}

const fullTranscriptCache = new Map(); // id -> { mtimeMs, size, lines }
function getFullTranscriptLines(id) {
  const fp = getFullTranscriptPath(id);
  if (!existsSync(fp)) return null;
  try {
    const st = statSync(fp);
    const cached = fullTranscriptCache.get(id);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.lines;
    }
    const lines = readFileSync(fp, 'utf-8').split('\n');
    if (fullTranscriptCache.size >= 5) {
      const oldestKey = fullTranscriptCache.keys().next().value;
      if (oldestKey) fullTranscriptCache.delete(oldestKey);
    }
    fullTranscriptCache.set(id, { mtimeMs: st.mtimeMs, size: st.size, lines });
    return lines;
  } catch {
    return null;
  }
}

function peekFirstUserMessage(id) {
  const p = getTranscriptPath(id);
  if (!existsSync(p)) return '';
  try {
    const head = readFileSync(p, 'utf-8').slice(0, 16384);
    for (const line of head.split('\n')) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      if (obj.type === 'USER_INPUT' && obj.content) {
        const t = extractUserText(obj.content).replace(/\s+/g, ' ');
        if (t) return t.slice(0, 48);
      }
    }
  } catch {}
  return '';
}

function parseWorkspacePath(uri) {
  if (!uri || typeof uri !== 'string') return null;
  try {
    return fileURLToPath(uri);
  } catch {
    try { return decodeURIComponent(uri.replace(/^file:\/\//, '')); } catch { return null; }
  }
}

function parseWorkspaceName(uri) {
  const abs = parseWorkspacePath(uri);
  return abs ? (basename(abs) || '独立会话') : '独立会话';
}

function detectActiveBackgroundTasks(id, lsStartedAt = 0) {
  const p = getTranscriptPath(id);
  if (!existsSync(p)) return [];
  try {
    const st = statSync(p);
    const now = Date.now();
    // If transcript hasn't changed since before the current Antigravity server started,
    // no background task from this transcript can still be running.
    if (lsStartedAt > 0 && st.mtimeMs < lsStartedAt - 5000) return [];
    // If transcript hasn't been touched in over 20 minutes, skip scanning stale sessions
    if (now - st.mtimeMs > 20 * 60 * 1000) return [];

    const raw = readFileSync(p, 'utf-8');
    const lines = raw.split('\n').filter(Boolean).slice(-120);
    const runningTasks = new Map();
    for (const l of lines) {
      let o;
      try { o = JSON.parse(l); } catch { continue; }
      const c = String(o.content || '');
      if (o.status === 'RUNNING') {
        const m = c.match(/task id:\s*([^\s\n]+)/i);
        if (m) {
          const startedMs = o.created_at ? Date.parse(o.created_at) : 0;
          runningTasks.set(m[1], {
            id: m[1],
            shortId: m[1].split('/').pop() || m[1],
            startedAt: o.created_at || '',
            startedMs
          });
        }
      }
      if (c.includes('All your background tasks have been stopped') || c.includes('All your subagents and background tasks have been stopped')) {
        runningTasks.clear();
      }
      for (const tid of Array.from(runningTasks.keys())) {
        const shortId = tid.split('/').pop() || tid;
        if (
          c.includes(`Task id "${tid}" finished`) ||
          c.includes(`Task id ${tid} finished`) ||
          (c.includes(tid) && /finished|killed|stopped|cancelled|terminated|exited/i.test(c)) ||
          (c.includes(shortId) && /Task id .* finished|killed|stopped|cancelled/i.test(c))
        ) {
          runningTasks.delete(tid);
        }
      }
    }

    // Filter out zombie tasks from before server restart or with stale task logs
    const live = [];
    for (const task of runningTasks.values()) {
      if (lsStartedAt > 0 && task.startedMs > 0 && task.startedMs < lsStartedAt - 5000) continue;
      const logPath = join(brainRoot, id, '.system_generated', 'tasks', `${task.shortId}.log`);
      if (existsSync(logPath)) {
        try {
          const lst = statSync(logPath);
          if (lsStartedAt > 0 && lst.mtimeMs < lsStartedAt - 5000) continue;
          if (now - lst.mtimeMs > 10 * 60 * 1000) continue;
        } catch {}
      } else if (task.startedMs > 0 && now - task.startedMs > 10 * 60 * 1000) {
        continue;
      }
      live.push({ id: task.id, shortId: task.shortId, startedAt: task.startedAt });
    }
    return live;
  } catch {
    return [];
  }
}

function isSubagentOrHidden(id, v) {
  const meta = v?.trajectoryMetadata;
  if (!meta) return false;
  if (meta.parentConversationId) return true;
  if (meta.subagentSpec) return true;
  if (meta.sourceMetadata?.hideFromConversationList) return true;
  if (Number(meta.nestingDepth || 0) > 0) return true;
  if (meta.rootConversationId && meta.rootConversationId !== id) return true;
  if (meta.interactionMode === 'INTERACTION_MODE_NON_INTERACTIVE') return true;
  return false;
}

let lastConvSessionsSnapshot = [];
let lastConvSessionsAt = 0;

async function listSessions() {
  const map = new Map();
  const hiddenIds = new Set();
  const subagentsByRoot = new Map();
  const { lsAddr, csrf, startedAt: lsStartedAt } = getLiveLsConnection();

  let lsLoaded = false;
  if (csrf) {
    // 1. Primary source: persistent interactive conversations from ConversationService/ListConversations
    try {
      const [convData, projectsList] = await Promise.all([
        lsRpc('product.v1.ConversationService', 'ListConversations', { pageSize: 100, includeArchived: false }, 5000),
        listProjectsInfo().catch(() => [])
      ]);
      const projById = new Map(projectsList.map(p => [p.id, p]));
      const convs = convData?.conversations || [];
      if (convs.length > 0) {
        lsLoaded = true;
        lastConvSessionsSnapshot = convs;
        lastConvSessionsAt = Date.now();
      }
      for (const c of convs) {
        const id = c?.id;
        if (!UUID_RE.test(id)) continue;
        if (c?.metadata?.parentConversationId) {
          hiddenIds.add(id);
          continue;
        }
        const tPath = getTranscriptPath(id);
        const hasTranscript = existsSync(tPath);
        const mtime = Date.parse(c?.state?.updateTime || c?.metadata?.createTime || 0) || (hasTranscript ? statSync(tPath).mtimeMs : 0);
        const title = (c?.annotations?.title || c?.state?.summary || '').trim() || (hasTranscript ? peekFirstUserMessage(id) : '') || `新会话 ${id.slice(0, 8)}`;
        const pid = c?.metadata?.projectId || '';
        const proj = projById.get(pid);
        const mainRunning = c?.state?.runState === 'RUN_STATE_RUNNING';
        const waitingForUser = /WAITING/i.test(String(c?.state?.runState || ''));
        const activeBgTasks = hasTranscript ? detectActiveBackgroundTasks(id, lsStartedAt) : [];
        map.set(id, {
          id,
          title,
          mainRunning,
          running: mainRunning || activeBgTasks.length > 0,
          waitingForUser,
          hasConvState: true,
          queueCount: getSessionQueue(id).length,
          activeSubagents: [],
          activeBgTasks,
          workspace: proj && !proj.isOutside ? proj.name : '独立会话',
          workspacePath: proj?.path || null,
          mtime,
          hasTranscript
        });
      }
    } catch {
      // Transient timeout while another session is busy: preserve recent session list so clients never lose currentId
      if (lastConvSessionsSnapshot.length > 0 && Date.now() - lastConvSessionsAt < 60 * 1000) {
        lsLoaded = true;
        for (const c of lastConvSessionsSnapshot) {
          const id = c?.id;
          if (!UUID_RE.test(id) || c?.metadata?.parentConversationId) continue;
          const tPath = getTranscriptPath(id);
          const hasTranscript = existsSync(tPath);
          const mtime = Date.parse(c?.state?.updateTime || c?.metadata?.createTime || 0) || (hasTranscript ? statSync(tPath).mtimeMs : 0);
          const title = (c?.annotations?.title || c?.state?.summary || '').trim() || (hasTranscript ? peekFirstUserMessage(id) : '') || `新会话 ${id.slice(0, 8)}`;
          map.set(id, {
            id,
            title,
            mainRunning: false,
            running: false,
            waitingForUser: false,
            hasConvState: false,
            queueCount: getSessionQueue(id).length,
            activeSubagents: [],
            activeBgTasks: [],
            workspace: '独立会话',
            workspacePath: null,
            mtime,
            hasTranscript
          });
        }
      }
    }

    // 2. Live enrichment: active trajectories & running subagents from GetAllCascadeTrajectories
    try {
      const res = await fetch(`http://${lsAddr}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrf },
        body: '{}',
        signal: AbortSignal.timeout(1500)
      });
      if (res.ok) {
        const data = await res.json();
        lsLoaded = true;
        const allEntries = Object.entries(data?.trajectorySummaries || {});
        for (const [id, v] of allEntries) {
          if (!UUID_RE.test(id)) continue;
          if (isSubagentOrHidden(id, v)) {
            hiddenIds.add(id);
            map.delete(id);
            if (v?.status === 'CASCADE_RUN_STATUS_RUNNING' && !v?.killed) {
              const subMtime = Date.parse(v?.lastModifiedTime || 0) || 0;
              const isFreshSub = (!subMtime || (Date.now() - subMtime < 20 * 60 * 1000 && (!lsStartedAt || subMtime >= lsStartedAt - 5000)));
              if (!isFreshSub) continue;
              const meta = v?.trajectoryMetadata || {};
              const rootId = meta.rootConversationId || meta.parentConversationId || meta.sourceMetadata?.tool?.conversationId || '';
              if (UUID_RE.test(rootId)) {
                if (!subagentsByRoot.has(rootId)) subagentsByRoot.set(rootId, []);
                const spec = meta.subagentSpec || {};
                const role = spec.role || meta.sourceMetadata?.tool?.title || (v?.summary || '').slice(0, 48) || `子智能体 ${id.slice(0, 6)}`;
                const typeName = spec.typeName || meta.agentScript?.name || 'subagent';
                subagentsByRoot.get(rootId).push({ id, role, typeName });
              }
            }
            continue;
          }
          const tPath = getTranscriptPath(id);
          const hasTranscript = existsSync(tPath);
          const mtime = Date.parse(v?.lastModifiedTime || 0) || (hasTranscript ? statSync(tPath).mtimeMs : 0);
          const wsUri = v?.workspaces?.[0]?.workspaceFolderAbsoluteUri || v?.trajectoryMetadata?.workspaceUris?.[0] || null;
          const wsAbsPath = parseWorkspacePath(wsUri);
          const mainRunning = v?.status === 'CASCADE_RUN_STATUS_RUNNING' && (!lsStartedAt || !mtime || mtime >= lsStartedAt - 5000);
          const waitingForUser = /WAITING/i.test(String(v?.status || ''));
          const activeBgTasks = hasTranscript ? detectActiveBackgroundTasks(id, lsStartedAt) : [];

          if (map.has(id)) {
            const existing = map.get(id);
            // Trust ConversationService runState when available; only fall back to trajectory status if absent
            if (!existing.hasConvState) {
              existing.mainRunning = existing.mainRunning || mainRunning;
            }
            existing.running = existing.mainRunning || activeBgTasks.length > 0 || existing.activeBgTasks.length > 0;
            existing.waitingForUser = existing.waitingForUser || waitingForUser;
            existing.queueCount = getSessionQueue(id).length;
            if (activeBgTasks.length > existing.activeBgTasks.length) existing.activeBgTasks = activeBgTasks;
            if (mtime > existing.mtime) existing.mtime = mtime;
            if (!existing.workspacePath && wsAbsPath) {
              existing.workspacePath = wsAbsPath;
              existing.workspace = parseWorkspaceName(wsUri);
            }
          } else {
            const title = (v?.annotations?.title || v?.summary || '').trim() || peekFirstUserMessage(id) || `会话 ${id.slice(0, 8)}`;
            map.set(id, {
              id,
              title,
              mainRunning,
              running: mainRunning || activeBgTasks.length > 0,
              activeSubagents: [],
              activeBgTasks,
              workspace: parseWorkspaceName(wsUri),
              workspacePath: wsAbsPath,
              mtime,
              hasTranscript
            });
          }
        }
        for (const [rootId, subs] of subagentsByRoot.entries()) {
          const parent = map.get(rootId);
          if (parent) {
            parent.activeSubagents = subs;
            if (subs.length > 0) parent.running = true;
          }
        }
      }
    } catch {}
  }

  if (!lsLoaded && existsSync(brainRoot)) {
    for (const name of readdirSync(brainRoot)) {
      if (!UUID_RE.test(name) || hiddenIds.has(name)) continue;
      const tPath = getTranscriptPath(name);
      if (!existsSync(tPath)) continue;
      const st = statSync(tPath);
      if (!map.has(name)) {
        map.set(name, {
          id: name,
          title: peekFirstUserMessage(name) || `会话 ${name.slice(0, 8)}`,
          mainRunning: false,
          running: false,
          activeSubagents: [],
          activeBgTasks: [],
          workspace: '独立会话',
          mtime: st.mtimeMs,
          hasTranscript: true
        });
      } else {
        const cur = map.get(name);
        if (st.mtimeMs > cur.mtime) cur.mtime = st.mtimeMs;
        cur.hasTranscript = true;
      }
    }
  }

  return Array.from(map.values())
    .sort((a, b) => (Number(b.running) - Number(a.running)) || (b.mtime - a.mtime))
    .slice(0, 60);
}

function parseToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(rawArgs)) {
      if (typeof v === 'string') {
        try { out[k] = JSON.parse(v); } catch { out[k] = v; }
      } else {
        out[k] = v;
      }
    }
    return out;
  }
  try { return JSON.parse(String(rawArgs)); } catch { return { raw: String(rawArgs) }; }
}

function summarizeTool(name, args) {
  if (name === 'run_command') return args.toolSummary || String(args.CommandLine || '').slice(0, 64);
  if (name === 'read_file' || name === 'write_file' || name === 'edit_file') return basename(String(args.Path || '')) || String(args.Path || '');
  if (name === 'search_web') return String(args.query || '').slice(0, 64);
  if (name === 'search_marketplace') return Array.isArray(args.queries) ? args.queries.join(', ') : '';
  if (name === 'invoke_subagent') return `${args.TypeName || 'subagent'}: ${args.Role || ''}`;
  return '';
}

function cleanGenericOutput(raw = '') {
  return String(raw)
    .replace(/^Created At:.*\n/gm, '')
    .replace(/^Completed At:.*\n/gm, '')
    .trim()
    .slice(0, 4000);
}

function readSessionMessages(id, limit = 160) {
  if (!UUID_RE.test(id)) return { messages: [], totalCount: 0, hasMore: false };
  const p = getTranscriptPath(id);
  if (!existsSync(p)) return { messages: [], totalCount: 0, hasMore: false };
  const lines = readFileSync(p, 'utf-8').split('\n');
  const parsed = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    if (!line.trim()) continue;
    try { parsed.push({ lineIdx, obj: JSON.parse(line) }); } catch {}
  }

  let fullLines = null;
  const resolveFullObj = (lineIdx, obj) => {
    const tf = Array.isArray(obj.truncated_fields) ? obj.truncated_fields : [];
    const hasTruncMarker =
      tf.includes('content') ||
      tf.includes('thinking') ||
      /<truncated \d+ bytes>/i.test(String(obj.content || '')) ||
      /<truncated \d+ bytes>/i.test(String(obj.thinking || ''));
    if (!hasTruncMarker) return obj;
    if (fullLines === null) fullLines = getFullTranscriptLines(id) || [];
    const rawFull = fullLines[lineIdx];
    if (!rawFull) return obj;
    try { return JSON.parse(rawFull); } catch { return obj; }
  };

  const items = [];
  const NOISE_TOOLS = new Set(['update_focus', 'update_steps']);

  for (let i = 0; i < parsed.length; i++) {
    const { lineIdx, obj: rawObj } = parsed[i];
    if (rawObj.type === 'USER_INPUT' && rawObj.content) {
      const obj = resolveFullObj(lineIdx, rawObj);
      const text = extractUserText(obj.content);
      if (text) items.push({ role: 'user', text, time: obj.created_at || '' });
    } else if (rawObj.type === 'PLANNER_RESPONSE') {
      const obj = resolveFullObj(lineIdx, rawObj);
      const thinking = (obj.thinking || '').trim();
      const text = (obj.content || '').trim();
      const rawCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];

      if (thinking) {
        items.push({ role: 'thinking', text: thinking, time: obj.created_at || '' });
      }

      if (rawCalls.length) {
        // Pair following GENERIC steps with these tool calls in order
        let gIdx = i + 1;
        for (const tc of rawCalls) {
          const name = tc?.name || tc?.function?.name || 'tool';
          const args = parseToolArgs(tc?.arguments || tc?.args);
          let output = '';
          if (gIdx < parsed.length && parsed[gIdx]?.obj?.type === 'GENERIC') {
            output = cleanGenericOutput(parsed[gIdx].obj.content || '');
            gIdx++;
          }
          if (NOISE_TOOLS.has(name)) continue;
          items.push({
            role: 'tool',
            name,
            summary: summarizeTool(name, args),
            args: JSON.stringify(args, null, 2).slice(0, 2000),
            output,
            time: obj.created_at || ''
          });
        }
      }

      if (text) {
        items.push({
          role: 'assistant',
          text,
          time: obj.created_at || '',
          model: obj.model || '',
          tokens: (obj.input_tokens || obj.output_tokens)
            ? { in: obj.input_tokens || 0, out: obj.output_tokens || 0, cache: obj.cache_read_tokens || 0 }
            : null
        });
      }
    }
  }
  const totalCount = items.length;
  const maxItems = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 5000) : 160;
  const sliced = totalCount > maxItems ? items.slice(-maxItems) : items;
  return { messages: sliced, totalCount, hasMore: totalCount > sliced.length };
}

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: false }));
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  next();
});

function requireAuth(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  if (verifyToken(cookies[COOKIE_NAME])) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  return res.redirect('./login');
}

app.get('/login', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  if (verifyToken(cookies[COOKIE_NAME])) return res.redirect('./');
  res.type('html').send(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="./manifest.json">
<title>Antigravity 远程控制台</title>
<style>
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; background:#090b10; color:#f0f6fc; display:flex; align-items:center; justify-content:center; min-height:100dvh; }
  .card { width:min(350px,88vw); background:#11151d; border:1px solid #262c36; border-radius:18px; padding:28px 22px; box-sizing:border-box; box-shadow:0 16px 40px rgba(0,0,0,.45); }
  .logo { width:44px; height:44px; border-radius:12px; background:linear-gradient(135deg,#3b82f6,#8b5cf6); display:flex; align-items:center; justify-content:center; font-size:22px; margin:0 auto 14px; }
  h1 { font-size:19px; margin:0 0 6px; text-align:center; }
  p { font-size:13px; color:#8b949e; text-align:center; margin:0 0 20px; }
  input { width:100%; box-sizing:border-box; padding:13px 14px; border-radius:10px; border:1px solid #30363d; background:#090b10; color:#fff; font-size:16px; margin-bottom:12px; outline:none; }
  input:focus { border-color:#3b82f6; }
  button { width:100%; padding:13px; border:0; border-radius:10px; background:linear-gradient(135deg,#2563eb,#3b82f6); color:#fff; font-size:16px; font-weight:600; cursor:pointer; }
  .err { color:#f87171; font-size:13px; margin-top:12px; text-align:center; }
</style>
</head>
<body>
  <form class="card" method="POST" action="./login">
    <div class="logo"><svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg></div>
    <h1>AGY Pocket</h1>
    <p>手机端实时监控与操控电脑会话</p>
    <input type="password" name="password" placeholder="输入访问密码" autofocus required />
    <button type="submit">进入控制台</button>
    ${req.query.err ? '<div class="err">密码错误，请重试</div>' : ''}
  </form>
</body>
</html>`);
});

app.post('/login', (req, res) => {
  if (req.body?.password === AUTH_PASSWORD) {
    res.cookie(COOKIE_NAME, signToken(Date.now()), { httpOnly: true, sameSite: 'lax', path: '/', maxAge: 14 * 86400 * 1000 });
    return res.redirect('./');
  }
  return res.redirect('./login?err=1');
});

app.get('/vendor/marked.min.js', (req, res) => {
  res.sendFile(join(__dirname, 'node_modules', 'marked', 'lib', 'marked.umd.js'));
});

app.get('/vendor/lucide.min.js', (req, res) => {
  res.sendFile(join(__dirname, 'node_modules', 'lucide', 'dist', 'umd', 'lucide.min.js'));
});

app.get('/api/sessions', requireAuth, async (req, res) => {
  try {
    const [sessions, active] = await Promise.all([listSessions(), getActiveDesktopTarget()]);
    res.json({
      ok: true,
      activeConversationId: active?.conversationId || null,
      desktopOnline: Boolean(active),
      sessions
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const queueStatePath = join(__dirname, 'queue-state.json');
const messageQueues = new Map(); // sessionId -> [{ id, text, createdAt }]
const queueCooldownUntil = new Map();
const queueIdleStreak = new Map();
const queueFlushing = new Set();

function loadQueueState() {
  try {
    if (!existsSync(queueStatePath)) return;
    const raw = JSON.parse(readFileSync(queueStatePath, 'utf-8'));
    if (raw && typeof raw === 'object') {
      for (const [id, arr] of Object.entries(raw)) {
        if (UUID_RE.test(id) && Array.isArray(arr) && arr.length) {
          messageQueues.set(id, arr.filter(x => x && typeof x.text === 'string' && x.text.trim()));
        }
      }
    }
  } catch {}
}

function saveQueueState() {
  try {
    const obj = {};
    for (const [id, arr] of messageQueues.entries()) {
      if (arr.length) obj[id] = arr;
    }
    writeFileSync(queueStatePath, JSON.stringify(obj, null, 2));
  } catch {}
}

loadQueueState();

function getSessionQueue(id) {
  return messageQueues.get(id) || [];
}

async function lsRpc(service, method, body = {}, timeoutMs = 8000) {
  const { lsAddr, csrf, startedAt: lsStartedAt } = getLiveLsConnection();
  const res = await fetch(`http://${lsAddr}/${service}/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { const j = JSON.parse(text); msg = j.message || j.error || text; } catch {}
    throw new Error(`LS ${method} (${res.status}): ${msg.slice(0, 200)}`);
  }
  try { return JSON.parse(text); } catch { return {}; }
}

async function listProjectsInfo() {
  const { projectIds = [] } = await lsRpc('exa.language_server_pb.LanguageServerService', 'ListProjects', {});
  const { projects = [] } = projectIds.length
    ? await lsRpc('exa.language_server_pb.LanguageServerService', 'ReadProjects', { ids: projectIds })
    : { projects: [] };
  const out = [];
  for (const p of projects) {
    if (!p?.id || p.sidecar) continue;
    const isOutside = p.id === 'outside-of-project';
    let folderPath = '';
    const res0 = p.projectResources?.resources?.[0];
    const uri = res0?.gitFolder?.folderUri || res0?.folder?.folderUri || '';
    if (uri) {
      try { folderPath = fileURLToPath(uri); } catch { folderPath = decodeURIComponent(uri.replace(/^file:\/\//, '')); }
    }
    out.push({
      id: p.id,
      name: isOutside ? '无项目 (Outside of Project)' : (p.name || (folderPath ? basename(folderPath) : p.id)),
      path: folderPath,
      isOutside
    });
  }
  if (!out.some(p => p.isOutside)) {
    out.push({ id: 'outside-of-project', name: '无项目 (Outside of Project)', path: '', isOutside: true });
  }
  out.sort((a, b) => (a.isOutside ? 1 : 0) - (b.isOutside ? 1 : 0) || a.name.localeCompare(b.name));
  return out;
}

async function sendPromptViaCdp(id, text, options = {}) {
  const force = Boolean(options?.force);
  const target = await getActiveDesktopTarget();
  if (!target?.wsUrl) throw new Error('电脑端 Antigravity 未开启 CDP 或未运行');
  await cdpCall(target.wsUrl, async send => {
    const evalVal = async expression => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true });
      return r?.result?.value;
    };

    if (target.conversationId !== id) {
      await send('Page.navigate', { url: `${target.origin}/c/${id}` });
    }
    for (let i = 0; i < 25; i++) {
      const ready = await evalVal(`Boolean(document.querySelector('[aria-label="Message input"], [data-testid="agent-input-box"] [contenteditable="true"], [contenteditable="true"], textarea'))`);
      if (ready) break;
      await new Promise(r => setTimeout(r, 200));
    }
    if (target.conversationId !== id) {
      await new Promise(r => setTimeout(r, 200));
    }

    // Guard: never inject text or report success if the agent is ALREADY running on this conversation (unless force-sending)
    if (!force) {
      const alreadyBusy = await evalVal(`Boolean(document.querySelector('[data-testid="input-cancel-button"], [data-testid="send-button-loading"], [data-testid="send-button-pending"]'))`);
      if (alreadyBusy) {
        throw new Error('AGENT_BUSY');
      }
    }

    const focused = await evalVal(`(() => {
      const el = document.querySelector('[aria-label="Message input"]')
        || document.querySelector('[data-testid="agent-input-box"] [contenteditable="true"]')
        || document.querySelector('[contenteditable="true"], textarea');
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      el.focus();
      if (el.isContentEditable) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return true;
    })()`);
    if (!focused) throw new Error('未找到电脑端消息输入框');

    await new Promise(r => setTimeout(r, 60));
    await send('Input.insertText', { text });

    // Wait for React to enable the Send button, then click it directly
    let clickedSend = false;
    for (let i = 0; i < 15; i++) {
      await new Promise(r => setTimeout(r, 100));
      const state = await evalVal(`(() => {
        const btn = document.querySelector('[data-testid="send-button"]')
          || document.querySelector('[data-testid="agent-input-box"] button[type="submit"]')
          || document.querySelector('button[aria-label="Send"], button[aria-label*="Send message"], button[aria-label*="Queue"]');
        if (btn && !btn.disabled) {
          btn.click();
          return 'clicked';
        }
        return btn ? 'disabled' : 'missing';
      })()`);
      if (state === 'clicked') { clickedSend = true; break; }
      if (force && state === 'missing' && i >= 3) break;
    }

    const checkSubmitted = async () => evalVal(`(() => {
      if (${!force} && document.querySelector('[data-testid="input-cancel-button"], [data-testid="send-button-loading"], [data-testid="send-button-pending"]')) {
        return true;
      }
      const el = document.querySelector('[aria-label="Message input"]')
        || document.querySelector('[data-testid="agent-input-box"] [contenteditable="true"]')
        || document.querySelector('[contenteditable="true"], textarea');
      const val = el ? (el.isContentEditable ? el.innerText : el.value) : '';
      return !val || !val.trim();
    })()`);

    let submitted = false;
    for (let i = 0; i < 12; i++) {
      await new Promise(r => setTimeout(r, 120));
      if (await checkSubmitted()) { submitted = true; break; }
    }

    // Fallback: dispatch full Enter sequence (rawKeyDown + char + keyUp)
    if (!submitted) {
      await evalVal(`(() => {
        const el = document.querySelector('[aria-label="Message input"]')
          || document.querySelector('[data-testid="agent-input-box"] [contenteditable="true"]')
          || document.querySelector('[contenteditable="true"], textarea');
        if (el) el.focus();
      })()`);
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 120));
        if (await checkSubmitted()) { submitted = true; break; }
      }
    }

    if (!submitted) {
      throw new Error(clickedSend ? '已点击发送但输入框未清空，请检查电脑端状态' : '消息已填入输入框但未找到可用的发送按钮');
    }
  });
  queueCooldownUntil.set(id, Date.now() + 5500);
}

async function drainMessageQueues() {
  if (!messageQueues.size) return;
  let sessions;
  try { sessions = await listSessions(); } catch { return; }
  const byId = new Map(sessions.map(s => [s.id, s]));
  const now = Date.now();
  for (const [id, q] of messageQueues.entries()) {
    if (!q.length || queueFlushing.has(id)) continue;
    if ((queueCooldownUntil.get(id) || 0) > now) { queueIdleStreak.set(id, 0); continue; }
    const meta = byId.get(id);
    if (!meta || meta.running || meta.mainRunning || (meta.activeSubagents?.length || 0) > 0 || (meta.activeBgTasks?.length || 0) > 0) {
      queueIdleStreak.set(id, 0);
      continue;
    }
    // Require 2 consecutive idle polls (~4s) to avoid draining during brief tool-call transitions
    const streak = (queueIdleStreak.get(id) || 0) + 1;
    queueIdleStreak.set(id, streak);
    if (streak < 2) continue;

    queueFlushing.add(id);
    const nextItem = q[0];
    try {
      await sendPromptViaCdp(id, nextItem.text);
      q.shift();
      if (!q.length) messageQueues.delete(id);
      queueIdleStreak.set(id, 0);
      saveQueueState();
    } catch (err) {
      // Keep item safely in queue to retry once agent is truly idle
      if (err?.message === 'AGENT_BUSY') {
        queueIdleStreak.set(id, 0);
        queueCooldownUntil.set(id, Date.now() + 3000);
      }
    } finally {
      queueFlushing.delete(id);
    }
  }
}

setInterval(drainMessageQueues, 2000);

app.get('/api/sessions/:id/messages', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ ok: false, error: 'Invalid session ID' });
  try {
    const reqLimit = Number.parseInt(String(req.query.limit || '160'), 10);
    const { messages, totalCount, hasMore } = readSessionMessages(id, Number.isFinite(reqLimit) && reqLimit > 0 ? reqLimit : 160);
    const sessions = await listSessions();
    const meta = sessions.find(s => s.id === id) || null;
    res.json({
      ok: true,
      id,
      running: Boolean(meta?.running),
      mainRunning: Boolean(meta?.mainRunning),
      activeSubagents: meta?.activeSubagents || [],
      activeBgTasks: meta?.activeBgTasks || [],
      queue: getSessionQueue(id),
      meta,
      totalCount,
      hasMore,
      messages
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/sessions/:id/send', requireAuth, async (req, res) => {
  const { id } = req.params;
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!UUID_RE.test(id) || !text) return res.status(400).json({ ok: false, error: '参数无效' });

  try {
    let wasRunning = false;
    try {
      const sessions = await listSessions();
      const meta = sessions.find(s => s.id === id);
      wasRunning = Boolean(meta?.running || (meta?.activeSubagents?.length || 0) > 0);
    } catch {}

    // Pass directly through to Antigravity's native input/queue (single unified queue)
    await sendPromptViaCdp(id, text, { force: true });
    res.json({ ok: true, queued: false, nativeQueued: wasRunning, queue: getSessionQueue(id) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/sessions/:id/queue/:msgId/force', requireAuth, async (req, res) => {
  const { id, msgId } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ ok: false, error: 'Invalid session ID' });
  const q = messageQueues.get(id);
  const item = q?.find(x => x.id === msgId);
  if (!item) return res.status(404).json({ ok: false, error: '排队消息不存在或已发送', queue: getSessionQueue(id) });
  if (queueFlushing.has(id)) {
    return res.status(409).json({ ok: false, error: '当前正在发送队列消息，请稍后再试', queue: getSessionQueue(id) });
  }

  queueFlushing.add(id);
  try {
    await sendPromptViaCdp(id, item.text, { force: true });
    const latest = messageQueues.get(id) || [];
    const next = latest.filter(x => x.id !== msgId);
    if (next.length) messageQueues.set(id, next);
    else messageQueues.delete(id);
    queueIdleStreak.set(id, 0);
    saveQueueState();
    res.json({ ok: true, sent: item, queue: getSessionQueue(id) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || '强制发送失败', queue: getSessionQueue(id) });
  } finally {
    queueFlushing.delete(id);
  }
});

app.delete('/api/sessions/:id/queue/:msgId', requireAuth, (req, res) => {
  const { id, msgId } = req.params;
  const q = messageQueues.get(id);
  if (!q) return res.json({ ok: true, queue: [] });
  const next = q.filter(item => item.id !== msgId);
  if (next.length) messageQueues.set(id, next);
  else messageQueues.delete(id);
  saveQueueState();
  res.json({ ok: true, queue: next });
});

app.post('/api/sessions/:id/stop', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ ok: false, error: 'Invalid session ID' });
  const target = await getActiveDesktopTarget();
  if (!target?.wsUrl) return res.status(503).json({ ok: false, error: '电脑端未在线' });
  try {
    const clicked = await cdpCall(target.wsUrl, async send => {
      if (target.conversationId !== id) {
        await send('Page.navigate', { url: `${target.origin}/c/${id}` });
        await new Promise(r => setTimeout(r, 1000));
      }
      const r = await send('Runtime.evaluate', {
        expression: `(() => {
          const btn = document.querySelector('[data-testid="input-cancel-button"]');
          if (btn) { btn.click(); return true; }
          return false;
        })()`,
        returnByValue: true
      });
      return Boolean(r?.result?.value);
    });
    res.json({ ok: true, stopped: clicked });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const READ_MODELS_EXPR = `(() => {
  const trigger = document.querySelector('button[data-testid="model-selector-trigger"]');
  if (!trigger) return JSON.stringify({ ok: false, error: '未找到模型选择器' });
  const key = Object.keys(trigger).find(k => k.startsWith('__reactFiber$'));
  let fiber = key ? trigger[key] : null;
  if (!fiber) return JSON.stringify({ ok: false, error: '无法读取 React 状态' });
  if (fiber.alternate) {
    let root = fiber;
    while (root.return) root = root.return;
    if (root.stateNode?.current && root !== root.stateNode.current) fiber = fiber.alternate;
  }
  let selector = null;
  for (let node = fiber; node; node = node.return) {
    const props = node.memoizedProps;
    if (!props || typeof props !== 'object') continue;
    const cand = props.value && typeof props.value === 'object' ? props.value : props;
    if (typeof cand.setSelectedModel === 'function' && cand.selectedModel && Array.isArray(cand.modelOptions)) {
      selector = cand;
      break;
    }
  }
  if (!selector) return JSON.stringify({ ok: false, error: '未找到模型控制器' });
  const models = [];
  const seen = new Set();
  for (const opt of selector.modelOptions) {
    if (!opt || opt.disabled || opt.isDisabled || opt.isAvailable === false || opt.isHidden) continue;
    if (typeof opt.label !== 'string' || !opt.label.trim() || seen.has(opt.label)) continue;
    seen.add(opt.label);
    models.push({ label: opt.label, tag: opt.tag || '' });
  }
  return JSON.stringify({ ok: true, selected: selector.selectedModel?.label || '', models });
})()`;

const ptDataRoot = join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');

function readQuotaGroups() {
  const snapPath = join(ptDataRoot, 'quota-snapshots.json');
  if (!existsSync(snapPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(snapPath, 'utf-8'));
    const entries = Object.values(raw || {}).filter(v => v && Array.isArray(v.groups));
    entries.sort((a, b) => (b.observedAt || 0) - (a.observedAt || 0));
    const latest = entries[0];
    if (!latest) return [];
    return latest.groups.map(g => ({
      name: g.displayName || 'Quota',
      buckets: (g.buckets || []).map(b => ({
        window: b.window || b.bucketId,
        remainingPercent: typeof b.remainingPercent === 'number'
          ? b.remainingPercent
          : (typeof b.remainingFraction === 'number' ? Math.round(b.remainingFraction * 1000) / 10 : null),
        resetTimeMs: b.resetTimeMs || b.resetAt || null
      }))
    }));
  } catch {
    return [];
  }
}

function readUsageSummary(conversationId = '') {
  const cachePath = join(ptDataRoot, 'usage-history-cache.json');
  const empty = { requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, cacheHitPercent: 0 };
  const result = { today: { ...empty }, week: { ...empty }, session: { ...empty, lastContextTokens: 0, lastTps: 0 } };
  if (!existsSync(cachePath)) return result;
  try {
    const rows = JSON.parse(readFileSync(cachePath, 'utf-8'));
    if (!Array.isArray(rows)) return result;
    const now = Date.now();
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const todayMs = startOfDay.getTime();
    const weekMs = now - 7 * 86400 * 1000;

    const add = (acc, r) => {
      const inp = Number(r.inputTokens || 0);
      const cache = Number(r.cacheReadTokens || 0);
      const out = Number(r.outputTokens || 0);
      acc.requests += 1;
      acc.inputTokens += inp;
      acc.cacheReadTokens += cache;
      acc.outputTokens += out;
      acc.totalTokens += inp + cache + out;
    };

    let lastSessionTs = 0;
    for (const r of rows) {
      if (!r || r.status === 'error') continue;
      const ts = Number(r.timestampMs || 0);
      if (ts >= todayMs) add(result.today, r);
      if (ts >= weekMs) add(result.week, r);
      if (conversationId && r.conversationId === conversationId) {
        add(result.session, r);
        if (ts >= lastSessionTs) {
          lastSessionTs = ts;
          result.session.lastContextTokens = Number(r.inputTokens || 0) + Number(r.cacheReadTokens || 0);
          result.session.lastTps = Number(r.tps || r.wholeTps || 0);
        }
      }
    }

    for (const bucket of [result.today, result.week, result.session]) {
      const denom = bucket.inputTokens + bucket.cacheReadTokens;
      bucket.cacheHitPercent = denom > 0 ? Math.round((bucket.cacheReadTokens / denom) * 1000) / 10 : 0;
    }
    return result;
  } catch {
    return result;
  }
}

function formatPermissionPreset(raw = '') {
  const s = String(raw || '').toUpperCase();
  if (s.includes('TURBO')) return 'Turbo';
  if (s.includes('AUTO')) return 'Auto';
  if (s.includes('ASK') || s.includes('SAFE') || s.includes('REVIEW') || s.includes('DEFAULT')) return 'Ask';
  return raw ? String(raw).replace(/^AGENT_PERMISSION_PRESET_/, '') : '';
}

app.get('/api/permissions', requireAuth, async (req, res) => {
  const convId = typeof req.query?.conversationId === 'string' ? req.query.conversationId : '';
  const target = await getActiveDesktopTarget();
  let preset = '';
  let lockedWhileRunning = false;

  if (target?.wsUrl) {
    try {
      const raw = await cdpCall(target.wsUrl, async send => {
        const r = await send('Runtime.evaluate', {
          expression: `(() => {
            const el = document.querySelector('button[data-testid="permissions-selector-trigger"]');
            if (!el) return JSON.stringify({ found: false });
            const aria = el.getAttribute('aria-label') || '';
            const m = aria.match(/preset:\\s*([^,]+)/i);
            const locked = /cannot be changed while|运行中|执行中/i.test(aria) || el.disabled === true;
            return JSON.stringify({ found: true, preset: m ? m[1].trim() : '', aria, locked });
          })()`,
          returnByValue: true
        });
        return r?.result?.value || '{}';
      });
      const parsed = JSON.parse(raw);
      if (parsed.preset) preset = parsed.preset;
      lockedWhileRunning = Boolean(parsed.locked);
    } catch {}
  }

  // Fallback from LS annotations if needed
  const { lsAddr, csrf, startedAt: lsStartedAt } = getLiveLsConnection();
  if (!preset && UUID_RE.test(convId) && csrf) {
    try {
      const r = await fetch(`http://${lsAddr}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrf },
        body: '{}',
        signal: AbortSignal.timeout(1500)
      });
      if (r.ok) {
        const data = await r.json();
        preset = formatPermissionPreset(data?.trajectorySummaries?.[convId]?.annotations?.permissionPreset || '');
      }
    } catch {}
  }

  res.json({
    ok: true,
    preset: preset || 'Unknown',
    lockedWhileRunning,
    presets: [
      { id: 'Ask', title: 'Ask / 安全询问', desc: '敏感命令和文件修改前弹窗确认' },
      { id: 'Auto', title: 'Auto / 智能自动', desc: '安全操作自动放行，高危操作再询问' },
      { id: 'Turbo', title: 'Turbo / 极速全自动', desc: '绝大多数命令与操作自动执行，减少打断' }
    ]
  });
});

app.post('/api/permissions/select', requireAuth, async (req, res) => {
  const preset = typeof req.body?.preset === 'string' ? req.body.preset.trim() : '';
  const conversationId = typeof req.body?.conversationId === 'string' ? req.body.conversationId : '';
  if (!preset) return res.status(400).json({ ok: false, error: '缺少权限模式' });
  const target = await getActiveDesktopTarget();
  if (!target?.wsUrl) return res.status(503).json({ ok: false, error: '电脑端未在线' });

  try {
    const raw = await cdpCall(target.wsUrl, async send => {
      if (UUID_RE.test(conversationId) && target.conversationId !== conversationId) {
        await send('Page.navigate', { url: `${target.origin}/c/${conversationId}` });
      }
      for (let i = 0; i < 25; i++) {
        const r = await send('Runtime.evaluate', { expression: `Boolean(document.querySelector('button[data-testid="permissions-selector-trigger"]'))`, returnByValue: true });
        if (r?.result?.value) break;
        await new Promise(r => setTimeout(r, 200));
      }
      const checkRes = await send('Runtime.evaluate', {
        expression: `(() => {
          const el = document.querySelector('button[data-testid="permissions-selector-trigger"]');
          if (!el) return JSON.stringify({ ok: false, error: '未找到权限切换按钮' });
          const aria = el.getAttribute('aria-label') || '';
          if (/cannot be changed while/i.test(aria) || el.disabled) {
            return JSON.stringify({ ok: false, error: '当前会话正在执行中，Antigravity 限制运行时无法切换权限模式，请等待空闲或先停止' });
          }
          el.click();
          return JSON.stringify({ ok: true });
        })()`,
        returnByValue: true
      });
      const check = JSON.parse(checkRes?.result?.value || '{}');
      if (!check.ok) return JSON.stringify(check);

      await new Promise(r => setTimeout(r, 260));

      const pickRes = await send('Runtime.evaluate', {
        expression: `((want) => {
          const patterns = {
            Ask: /^(request\\s*review|default|ask|safe|review|always\\s*ask|请求审核|默认|询问|安全|每次询问)/i,
            Auto: /^(auto|agent\\s*decides|自动|智能)/i,
            Turbo: /^(turbo|极速|全自动)/i
          };
          const re = patterns[want] || new RegExp(want, 'i');
          const items = Array.from(document.querySelectorAll('[role="menuitem"],[role="menuitemradio"],[role="option"],[role="menu"] button,[data-radix-popper-content-wrapper] button'));
          const hit = items.find(el => {
            const txt = (el.innerText || el.textContent || '').trim();
            return txt && re.test(txt);
          });
          if (!hit) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            return JSON.stringify({ ok: false, error: '未在权限菜单中找到选项: ' + want, found: items.map(e => (e.innerText||'').trim().slice(0,24)).filter(Boolean) });
          }
          hit.click();
          return JSON.stringify({ ok: true, selected: want });
        })(${JSON.stringify(preset)})`,
        returnByValue: true
      });
      return pickRes?.result?.value || '{}';
    });
    const data = JSON.parse(raw);
    if (!data.ok) return res.status(400).json(data);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const SCAN_APPROVALS_EXPR = `(() => {
  const EXCLUDE = '[data-agy-powertools-root],[data-agy-management-page],.surface-composer-card,.agy-composer-footer,nav,aside,header,[data-testid="agent-response"],[data-testid="user-input-step"]';
  const ALLOW_RE = /^(?:allow(?:\\s+(?:once|this\\s+time|always))?|yes[,，]\\s*(?:allow|and\\s+always|save\\s+rule|仅本次允许|允许|在本会话|始终允许)|允许|允许一次|仅本次允许|始终允许|批准|同意|run|proceed|accept|continue|继续)/i;
  const DENY_RE = /^(?:no(?:\\s*\\(|$)|deny|reject|decline|don't\\s+allow|cancel|dismiss|skip|否(?:\\s*[（(]|$)|拒绝|取消|跳过)/i;
  const SUBMIT_RE = /^(?:submit|提交|确认)(?:\\s*[↵↩⏎])?$/i;
  const DESTRUCTIVE_RE = /^(?:delete|uninstall|remove|sign\\s*out|log\\s*out|quit|删除|卸载|退出登录)/i;

  const isVisible = el => {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
  };

  // 1. Native Antigravity ask_question interactive popup
  const askOptions = Array.from(document.querySelectorAll('[data-testid="ask-question-option"]')).filter(isVisible);
  const askWritein = document.querySelector('[data-testid="ask-question-writein"]');
  if (askOptions.length > 0 || isVisible(askWritein)) {
    const headerEl = document.querySelector('[data-testid="ask-question-header-text"]');
    const progEl = document.querySelector('[data-testid="ask-question-progress"]');
    const dismissEl = document.querySelector('[data-testid="ask-question-dismiss-button"]');
    const title = '模型向你提问' + (progEl && progEl.innerText ? ' · ' + progEl.innerText.trim() : '');
    let summary = headerEl ? (headerEl.innerText || '').trim() : '';
    if (!summary && askOptions[0]) {
      const card = askOptions[0].closest('[role="dialog"], section, div.rounded-xl, div.border') || askOptions[0].parentElement?.parentElement;
      if (card) summary = (card.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 260);
    }
    const actions = askOptions.map((el, idx) => {
      const txtEl = el.querySelector('[data-testid="ask-question-option-text"]') || el;
      const label = (txtEl.innerText || txtEl.textContent || '').replace(/\\s+/g, ' ').trim();
      return { label: label || ('选项 ' + (idx + 1)), kind: 'allow', actionType: 'ask-option', index: idx };
    });
    if (isVisible(dismissEl)) {
      actions.push({ label: '跳过 / 关闭', kind: 'deny', actionType: 'ask-dismiss', index: -1 });
    }
    return JSON.stringify({
      ok: true,
      pending: {
        type: 'question',
        title,
        summary: summary || '请选择一个选项或输入自定义回答',
        allowCustom: isVisible(askWritein),
        hasSubmit: false,
        actions
      }
    });
  }

  // 2. Native Antigravity inline permission / computer confirmation cards
  const permCard = Array.from(document.querySelectorAll('[data-testid="inline-permission-in-chat"], [data-testid="computer-confirmation-card"]')).find(isVisible);
  if (permCard) {
    const btns = Array.from(permCard.querySelectorAll('button,[role="button"],[role="radio"],[role="option"]')).filter(el => isVisible(el) && !el.disabled);
    const actions = [];
    let hasSubmit = false;
    for (const b of btns) {
      const label = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!label || label.length > 90 || DESTRUCTIVE_RE.test(label)) continue;
      if (SUBMIT_RE.test(label)) { hasSubmit = true; continue; }
      actions.push({ label, kind: DENY_RE.test(label) ? 'deny' : 'allow', actionType: 'perm-btn' });
    }
    if (actions.length > 0) {
      const msgEl = permCard.querySelector('[data-testid="computer-confirmation-message"]') || permCard;
      const summary = (msgEl.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 420);
      return JSON.stringify({
        ok: true,
        pending: { type: 'approval', title: '模型请求确认审批', summary, allowCustom: false, hasSubmit, actions }
      });
    }
  }

  // 3. Generic Allow/Deny fallback
  const candidates = Array.from(document.querySelectorAll('button,[role="button"],[role="radio"],[role="option"]')).filter(el => {
    if (!isVisible(el) || el.disabled) return false;
    if (el.closest(EXCLUDE)) return false;
    const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!t || t.length > 90 || DESTRUCTIVE_RE.test(t)) return false;
    return ALLOW_RE.test(t) || DENY_RE.test(t);
  });

  if (!candidates.length) return JSON.stringify({ ok: true, pending: null });

  let box = candidates[0].parentElement;
  for (let i = 0; i < 6 && box && box !== document.body; i++) {
    const btns = Array.from(box.querySelectorAll('button,[role="button"],[role="radio"],[role="option"]'))
      .filter(el => isVisible(el) && !el.disabled && !el.closest(EXCLUDE));
    const hasAllow = btns.some(b => ALLOW_RE.test((b.innerText || '').replace(/\\s+/g, ' ').trim()));
    const hasDeny = btns.some(b => DENY_RE.test((b.innerText || '').replace(/\\s+/g, ' ').trim()));
    if (hasAllow && hasDeny) {
      const actions = [];
      let hasSubmit = false;
      for (const b of btns) {
        const label = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!label || label.length > 90) continue;
        if (SUBMIT_RE.test(label)) { hasSubmit = true; continue; }
        if (ALLOW_RE.test(label) || DENY_RE.test(label)) {
          actions.push({
            label,
            kind: DENY_RE.test(label) ? 'deny' : 'allow',
            actionType: 'generic',
            isOption: b.getAttribute('role') === 'radio' || b.getAttribute('role') === 'option'
          });
        }
      }
      if (actions.length >= 2) {
        const fullText = (box.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 420);
        return JSON.stringify({ ok: true, pending: { type: 'approval', title: '模型请求确认审批', summary: fullText, allowCustom: false, hasSubmit, actions } });
      }
    }
    box = box.parentElement;
  }
  return JSON.stringify({ ok: true, pending: null });
})()`;

app.post('/api/sessions/:id/focus', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ ok: false, error: 'Invalid session ID' });
  const target = await getActiveDesktopTarget();
  if (!target?.wsUrl) return res.status(503).json({ ok: false, error: '电脑端未在线' });
  try {
    if (target.conversationId !== id) {
      await cdpCall(target.wsUrl, async send => {
        await send('Page.navigate', { url: `${target.origin}/c/${id}` });
      });
    }
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/approvals', requireAuth, async (req, res) => {
  const target = await getActiveDesktopTarget();
  const sessions = await listSessions().catch(() => []);
  const byId = new Map(sessions.map(s => [s.id, s]));
  const waitingOthers = sessions.filter(s => s.waitingForUser && s.id !== target?.conversationId);

  if (!target?.wsUrl) {
    return res.json({ ok: true, pending: null, waitingSessions: waitingOthers.map(s => ({ id: s.id, title: s.title })) });
  }
  try {
    const raw = await cdpCall(target.wsUrl, async send => {
      const r = await send('Runtime.evaluate', { expression: SCAN_APPROVALS_EXPR, returnByValue: true });
      return r?.result?.value || '{"ok":true,"pending":null}';
    });
    const parsed = JSON.parse(raw);
    if (parsed.pending) {
      const curMeta = target.conversationId ? byId.get(target.conversationId) : null;
      parsed.pending.sessionId = target.conversationId || '';
      parsed.pending.sessionTitle = curMeta?.title || '';
    } else if (waitingOthers.length > 0) {
      const w = waitingOthers[0];
      parsed.pending = {
        id: `wait_${w.id}`,
        type: 'cross-session-waiting',
        title: '其他会话正在等你确认',
        summary: `会话「${w.title}」正在等待你的审批或回答`,
        sessionId: w.id,
        sessionTitle: w.title,
        allowCustom: false,
        hasSubmit: false,
        actions: [{ label: '切过去处理', kind: 'allow', actionType: 'jump-session', index: 0 }]
      };
    }
    parsed.waitingSessions = waitingOthers.map(s => ({ id: s.id, title: s.title }));
    res.json(parsed);
  } catch {
    res.json({ ok: true, pending: null, waitingSessions: waitingOthers.map(s => ({ id: s.id, title: s.title })) });
  }
});

app.post('/api/approvals/action', requireAuth, async (req, res) => {
  const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
  const actionType = typeof req.body?.actionType === 'string' ? req.body.actionType.trim() : '';
  const index = Number.isInteger(req.body?.index) ? req.body.index : Number(req.body?.index ?? -1);
  const customText = typeof req.body?.customText === 'string' ? req.body.customText.trim() : '';
  const hasSubmit = Boolean(req.body?.hasSubmit);
  if (!label && !customText && actionType !== 'ask-dismiss') return res.status(400).json({ ok: false, error: '缺少操作按钮' });
  const target = await getActiveDesktopTarget();
  if (!target?.wsUrl) return res.status(503).json({ ok: false, error: '电脑端未在线' });
  try {
    const raw = await cdpCall(target.wsUrl, async send => {
      if (actionType === 'ask-custom' && customText) {
        const focused = await send('Runtime.evaluate', {
          returnByValue: true,
          expression: `(() => {
            const el = document.querySelector('[data-testid="ask-question-writein"] input, [data-testid="ask-question-writein"] textarea, [data-testid="ask-question-writein"][contenteditable="true"], [data-testid="ask-question-writein"]');
            if (!el) return false;
            el.click();
            el.focus();
            return true;
          })()`
        });
        if (!focused?.result?.value) return JSON.stringify({ ok: false, error: '未找到自定义回答输入框' });
        await new Promise(r => setTimeout(r, 80));
        await send('Input.insertText', { text: customText });
        await new Promise(r => setTimeout(r, 120));
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
        await send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        return JSON.stringify({ ok: true });
      }

      const expr = `((wantLabel, aType, idx, needSubmit) => {
        const EXCLUDE = '[data-agy-powertools-root],[data-agy-management-page],.surface-composer-card,.agy-composer-footer,nav,aside,header,[data-testid="agent-response"],[data-testid="user-input-step"]';
        const SUBMIT_RE = /^(?:submit|提交|确认|continue|继续)(?:\\s*[↵↩⏎])?$/i;
        if (aType === 'ask-dismiss') {
          const btn = document.querySelector('[data-testid="ask-question-dismiss-button"]');
          if (!btn) return JSON.stringify({ ok: false, error: '提问弹窗已关闭' });
          btn.click();
          return JSON.stringify({ ok: true });
        }
        if (aType === 'ask-option') {
          const opts = Array.from(document.querySelectorAll('[data-testid="ask-question-option"]')).filter(el => {
            const r = el.getBoundingClientRect();
            return r.width >= 10 && r.height >= 10;
          });
          const hit = (idx >= 0 && opts[idx]) || opts.find(el => {
            const txtEl = el.querySelector('[data-testid="ask-question-option-text"]') || el;
            return (txtEl.innerText || txtEl.textContent || '').replace(/\\s+/g, ' ').trim() === wantLabel;
          });
          if (!hit) return JSON.stringify({ ok: false, error: '该选项已消失或已提交' });
          hit.click();
          setTimeout(() => {
            const sub = Array.from(document.querySelectorAll('button,[role="button"]')).find(b => !b.disabled && !b.closest(EXCLUDE) && SUBMIT_RE.test((b.innerText || '').trim()));
            if (sub) sub.click();
          }, 150);
          return JSON.stringify({ ok: true });
        }
        const permCard = document.querySelector('[data-testid="inline-permission-in-chat"], [data-testid="computer-confirmation-card"]');
        const scope = permCard || document;
        const els = Array.from(scope.querySelectorAll('button,[role="button"],[role="radio"],[role="option"]')).filter(el => {
          if (el.disabled || (!permCard && el.closest(EXCLUDE))) return false;
          const r = el.getBoundingClientRect();
          return r.width >= 10 && r.height >= 10;
        });
        const hit = els.find(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() === wantLabel);
        if (!hit) return JSON.stringify({ ok: false, error: '该审批按钮已消失或已处理' });
        hit.click();
        if (needSubmit) {
          setTimeout(() => {
            const sub = Array.from(scope.querySelectorAll('button,[role="button"]')).find(b => !b.disabled && SUBMIT_RE.test((b.innerText || '').trim()));
            if (sub) sub.click();
          }, 120);
        }
        return JSON.stringify({ ok: true });
      })(${JSON.stringify(label)}, ${JSON.stringify(actionType)}, ${JSON.stringify(index)}, ${JSON.stringify(hasSubmit)})`;
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
      return r?.result?.value || '{}';
    });
    const data = JSON.parse(raw);
    if (!data.ok) return res.status(400).json(data);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/usage', requireAuth, (req, res) => {
  const convId = typeof req.query?.conversationId === 'string' ? req.query.conversationId : '';
  try {
    res.json({
      ok: true,
      quotas: readQuotaGroups(),
      usage: readUsageSummary(UUID_RE.test(convId) ? convId : '')
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/models', requireAuth, async (req, res) => {
  const target = await getActiveDesktopTarget();
  if (!target?.wsUrl) return res.status(503).json({ ok: false, error: '电脑端未在线' });
  try {
    const raw = await cdpCall(target.wsUrl, async send => {
      const r = await send('Runtime.evaluate', { expression: READ_MODELS_EXPR, returnByValue: true });
      return r?.result?.value || '{}';
    });
    const data = JSON.parse(raw);
    if (!data.ok) return res.status(500).json(data);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/models/select', requireAuth, async (req, res) => {
  const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
  const conversationId = typeof req.body?.conversationId === 'string' ? req.body.conversationId : '';
  if (!label) return res.status(400).json({ ok: false, error: '缺少模型名称' });
  const target = await getActiveDesktopTarget();
  if (!target?.wsUrl) return res.status(503).json({ ok: false, error: '电脑端未在线' });

  try {
    const raw = await cdpCall(target.wsUrl, async send => {
      if (UUID_RE.test(conversationId) && target.conversationId !== conversationId) {
        await send('Page.navigate', { url: `${target.origin}/c/${conversationId}` });
      }
      for (let i = 0; i < 25; i++) {
        const r = await send('Runtime.evaluate', { expression: `Boolean(document.querySelector('button[data-testid="permissions-selector-trigger"]'))`, returnByValue: true });
        if (r?.result?.value) break;
        await new Promise(r => setTimeout(r, 200));
      }
      const expr = `((targetLabel) => {
        const trigger = document.querySelector('button[data-testid="model-selector-trigger"]');
        if (!trigger) return JSON.stringify({ ok: false, error: '未找到模型选择器' });
        const key = Object.keys(trigger).find(k => k.startsWith('__reactFiber$'));
        let fiber = key ? trigger[key] : null;
        if (!fiber) return JSON.stringify({ ok: false, error: '无法读取 React 状态' });
        if (fiber.alternate) {
          let root = fiber;
          while (root.return) root = root.return;
          if (root.stateNode?.current && root !== root.stateNode.current) fiber = fiber.alternate;
        }
        let selector = null;
        for (let node = fiber; node; node = node.return) {
          const props = node.memoizedProps;
          if (!props || typeof props !== 'object') continue;
          const cand = props.value && typeof props.value === 'object' ? props.value : props;
          if (typeof cand.setSelectedModel === 'function' && cand.selectedModel && Array.isArray(cand.modelOptions)) {
            selector = cand;
            break;
          }
        }
        if (!selector) return JSON.stringify({ ok: false, error: '未找到模型控制器' });
        const opt = selector.modelOptions.find(o => o && o.label === targetLabel);
        if (!opt) return JSON.stringify({ ok: false, error: '未找到指定模型: ' + targetLabel });
        selector.setSelectedModel(opt);
        return JSON.stringify({ ok: true, selected: opt.label });
      })(${JSON.stringify(label)})`;
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
      return r?.result?.value || '{}';
    });
    const data = JSON.parse(raw);
    if (!data.ok) return res.status(400).json(data);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const MD_EXTS = new Set(['.md', '.markdown']);
const BLOCKED_PATH_RE = /(\/\.ssh\/|\/\.env(\.|$)|\.pem$|\.key$|id_rsa|id_ed25519|authorized_keys)/i;

function classifyExt(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (MD_EXTS.has(ext)) return 'markdown';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (['.docx', '.pdf', '.zip', '.tar', '.gz', '.mp4', '.mov', '.dmg'].includes(ext)) return 'binary';
  return 'code';
}

function isAllowedFilePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim();
  // Strip markdown/editor line anchors (#L10-L20)
  cleaned = cleaned.replace(/#L\d+(-L?\d+)?$/i, '');
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      cleaned = decodeURIComponent(cleaned.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, ''));
      if (process.platform !== 'win32' && !cleaned.startsWith('/')) cleaned = '/' + cleaned;
    }
  } else {
    try { cleaned = decodeURIComponent(cleaned); } catch {}
    // Handle "/C:/path/to/file" produced by some URL parsers on Windows
    if (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(cleaned)) {
      cleaned = cleaned.slice(1);
    }
  }
  // Strip trailing :line or :line:col (without touching Windows drive letter C:)
  cleaned = cleaned.replace(/(?<=[^\\/:]):\d+(?::\d+)?$/, '');

  const abs = resolve(cleaned);
  const normalized = abs.replace(/\\/g, '/');
  if (BLOCKED_PATH_RE.test(normalized)) return null;

  if (process.platform === 'win32') {
    if (!/^[A-Za-z]:\//.test(normalized)) return null;
    if (/^[A-Za-z]:\/(Windows|Program Files|Program Files \(x86\)|ProgramData)\//i.test(normalized)) return null;
  } else {
    const home = resolve(os.homedir());
    const rel = relative(home, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) return null;
  }

  if (!existsSync(abs)) return null;
  const st = statSync(abs);
  if (!st.isFile()) return null;
  return { abs, st };
}

function listSessionDocs(id) {
  if (!UUID_RE.test(id)) return [];
  const root = join(brainRoot, id);
  if (!existsSync(root)) return [];
  const docs = [];
  const walk = (dir, depth = 0) => {
    if (depth > 2) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.name === '.system_generated' || ent.name === 'browser_evidence' || ent.name === 'browser_sandbox' || ent.name === '.user_uploaded') continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (ent.name.endsWith('.metadata.json') || /\.resolved(\.\d+)?$/.test(ent.name) || ent.name.startsWith('.')) continue;
        let st;
        try { st = statSync(full); } catch { continue; }
        const relPath = relative(root, full);
        const kind = classifyExt(full);
        docs.push({
          name: ent.name,
          relPath,
          path: full,
          size: st.size,
          mtime: st.mtimeMs,
          kind,
          isScratch: relPath.startsWith('scratch/')
        });
      }
    }
  };
  walk(root, 0);
  return docs.sort((a, b) => {
    if (a.isScratch !== b.isScratch) return a.isScratch ? 1 : -1;
    if ((a.kind === 'markdown') !== (b.kind === 'markdown')) return a.kind === 'markdown' ? -1 : 1;
    return b.mtime - a.mtime;
  });
}

app.get('/api/sessions/:id/docs', requireAuth, (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ ok: false, error: 'Invalid session ID' });
  try {
    res.json({ ok: true, id, docs: listSessionDocs(id) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/file', requireAuth, (req, res) => {
  const checked = isAllowedFilePath(req.query?.path);
  if (!checked) return res.status(404).json({ ok: false, error: '文件不存在或无权访问' });
  const { abs, st } = checked;
  const kind = classifyExt(abs);
  if (kind === 'image') {
    return res.json({ ok: true, name: basename(abs), path: abs, kind: 'image', size: st.size });
  }
  if (kind === 'binary') {
    return res.json({ ok: true, name: basename(abs), path: abs, kind: 'binary', size: st.size, content: '' });
  }
  const MAX_BYTES = 512 * 1024;
  const truncated = st.size > MAX_BYTES;
  const buf = readFileSync(abs);
  const content = (truncated ? buf.subarray(0, MAX_BYTES) : buf).toString('utf-8');
  res.json({ ok: true, name: basename(abs), path: abs, kind, size: st.size, truncated, content });
});

app.get('/api/file/raw', requireAuth, (req, res) => {
  const checked = isAllowedFilePath(req.query?.path);
  if (!checked) return res.status(404).end();
  if (req.query.download === '1') {
    const fname = basename(checked.abs);
    const fallback = fname.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
  }
  res.sendFile(checked.abs, { dotfiles: 'allow' });
});

/* === Feature 3: Mac caffeinate & system status === */
const IS_MAC = process.platform === 'darwin';
let caffeinateProc = null;

function isCaffeinateRunning() {
  if (!IS_MAC) return false;
  if (caffeinateProc && !caffeinateProc.killed) return true;
  try {
    const out = execFileSync('pgrep', ['-f', 'caffeinate -d -i'], { encoding: 'utf-8', timeout: 1000 }).trim();
    return Boolean(out);
  } catch {
    return false;
  }
}

function getBatterySummary() {
  if (!IS_MAC) return '';
  try {
    const out = execFileSync('pmset', ['-g', 'batt'], { encoding: 'utf-8', timeout: 1000 });
    const m = out.match(/(\d+%)\s*;\s*([^;]+)/);
    return m ? `${m[1]} (${m[2].trim()})` : '';
  } catch {
    return '';
  }
}

app.get('/api/system/status', requireAuth, (req, res) => {
  res.json({
    ok: true,
    platform: process.platform,
    caffeinateSupported: IS_MAC,
    caffeinate: isCaffeinateRunning(),
    loadAvg: Math.round(os.loadavg()[0] * 100) / 100,
    freeMemGB: Math.round((os.freemem() / 1073741824) * 10) / 10,
    totalMemGB: Math.round((os.totalmem() / 1073741824) * 10) / 10,
    battery: getBatterySummary()
  });
});

app.post('/api/system/caffeinate', requireAuth, (req, res) => {
  if (!IS_MAC) return res.status(400).json({ ok: false, error: '防休眠开关目前仅支持 macOS' });
  const enabled = Boolean(req.body?.enabled);
  try {
    if (enabled) {
      if (!isCaffeinateRunning()) {
        caffeinateProc = spawn('caffeinate', ['-d', '-i'], { detached: true, stdio: 'ignore' });
        caffeinateProc.unref();
      }
    } else {
      if (caffeinateProc) {
        try { caffeinateProc.kill(); } catch {}
        caffeinateProc = null;
      }
      try { execFileSync('pkill', ['-f', 'caffeinate -d -i'], { timeout: 1000 }); } catch {}
    }
    res.json({ ok: true, caffeinate: isCaffeinateRunning() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* === Feature 4: Mobile Image Upload === */
app.post('/api/upload', requireAuth, (req, res) => {
  const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : '';
  const rawName = typeof req.body?.filename === 'string' ? req.body.filename : 'image.png';
  const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i);
  if (!m) return res.status(400).json({ ok: false, error: '仅支持 PNG/JPG/WebP/GIF 图片' });
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 10 * 1024 * 1024) return res.status(400).json({ ok: false, error: '图片超过 10MB 限制' });
  mkdirSync(uploadsDir, { recursive: true });
  const safeBase = basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]+$/, '').slice(0, 40) || 'photo';
  const finalName = `${Date.now()}-${safeBase}.${ext}`;
  const fullPath = join(uploadsDir, finalName);
  writeFileSync(fullPath, buf);
  res.json({ ok: true, name: finalName, path: fullPath, size: buf.length });
});

/* === Feature 5: Push Notifications (Bark / Feishu / WeCom) === */
function getNotifyConfig() {
  const n = userConfig.notify || {};
  return {
    enabled: Boolean(n.enabled),
    barkUrl: String(n.barkUrl || ''),
    webhookUrl: String(n.webhookUrl || '')
  };
}

async function sendPushNotification(title, body) {
  const cfg = getNotifyConfig();
  if (!cfg.enabled) return { ok: false, reason: 'disabled' };
  const targetUrl = String(userConfig.publicUrl || '').trim();
  const tasks = [];

  if (cfg.barkUrl) {
    const base = cfg.barkUrl.replace(/\/+$/, '');
    const qs = targetUrl ? `?url=${encodeURIComponent(targetUrl)}&group=AGY-Pocket` : '?group=AGY-Pocket';
    const url = `${base}/${encodeURIComponent(title)}/${encodeURIComponent(body)}${qs}`;
    tasks.push(fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null));
  }
  if (cfg.webhookUrl) {
    const text = targetUrl ? `${title}\n${body}\n${targetUrl}` : `${title}\n${body}`;
    const isFeishu = /feishu|larksuite/i.test(cfg.webhookUrl);
    const payload = isFeishu
      ? { msg_type: 'text', content: { text } }
      : { msgtype: 'text', text: { content: text } };
    tasks.push(fetch(cfg.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000)
    }).catch(() => null));
  }
  await Promise.all(tasks);
  return { ok: true };
}

app.get('/api/notify/config', requireAuth, (req, res) => {
  res.json({ ok: true, config: getNotifyConfig() });
});

app.post('/api/notify/config', requireAuth, (req, res) => {
  userConfig.notify = {
    enabled: Boolean(req.body?.enabled),
    barkUrl: String(req.body?.barkUrl || '').trim(),
    webhookUrl: String(req.body?.webhookUrl || '').trim()
  };
  writeFileSync(configPath, JSON.stringify(userConfig, null, 4));
  res.json({ ok: true, config: getNotifyConfig() });
});

app.post('/api/notify/test', requireAuth, async (req, res) => {
  const cfg = getNotifyConfig();
  if (!cfg.barkUrl && !cfg.webhookUrl) return res.status(400).json({ ok: false, error: '请先填写 Bark 地址或飞书/企微 Webhook' });
  const prev = userConfig.notify?.enabled;
  if (!userConfig.notify) userConfig.notify = cfg;
  userConfig.notify.enabled = true;
  await sendPushNotification('Antigravity 远程测试', '推送配置正常，任务完成或待审批时会收到此提醒。');
  userConfig.notify.enabled = Boolean(prev);
  res.json({ ok: true });
});

const prevRunningState = new Map();
let lastNotifiedApproval = '';

async function watchForNotifications() {
  const cfg = getNotifyConfig();
  if (!cfg.enabled || (!cfg.barkUrl && !cfg.webhookUrl)) return;
  try {
    const sessions = await listSessions();
    for (const s of sessions) {
      const wasRunning = prevRunningState.get(s.id);
      if (wasRunning === true && !s.running) {
        void sendPushNotification('Antigravity 任务已完成', `${s.title}（${s.workspace}）已执行完毕`);
      }
      prevRunningState.set(s.id, Boolean(s.running));
    }
    const target = await getActiveDesktopTarget();
    if (target?.wsUrl) {
      const raw = await cdpCall(target.wsUrl, async send => {
        const r = await send('Runtime.evaluate', { expression: SCAN_APPROVALS_EXPR, returnByValue: true });
        return r?.result?.value || '{}';
      });
      const parsed = JSON.parse(raw);
      const pending = parsed?.pending;
      if (pending?.summary) {
        const key = pending.summary.slice(0, 120);
        if (key !== lastNotifiedApproval) {
          lastNotifiedApproval = key;
          void sendPushNotification('Antigravity 等待审批', pending.summary.slice(0, 140));
        }
      } else {
        lastNotifiedApproval = '';
      }
    }
  } catch {}
}
setInterval(watchForNotifications, 4500);

/* === Feature 6: Git Status & Diff Viewer === */
app.get('/api/sessions/:id/git', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ ok: false, error: 'Invalid session ID' });
  try {
    const sessions = await listSessions();
    const meta = sessions.find(s => s.id === id);
    const cwd = meta?.workspacePath;
    if (!cwd || !existsSync(cwd)) return res.json({ ok: true, isRepo: false, files: [], branch: '' });
    let branch = '';
    try { branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf-8', timeout: 2000 }).trim(); } catch {
      return res.json({ ok: true, isRepo: false, files: [], branch: '' });
    }
    const statusRaw = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf-8', timeout: 3000 });
    const files = statusRaw.split('\n').filter(Boolean).map(line => ({
      status: line.slice(0, 2).trim() || 'M',
      path: line.slice(3).trim().replace(/^"(.*)"$/, '$1')
    })).slice(0, 100);
    res.json({ ok: true, isRepo: true, branch, cwd, files });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/sessions/:id/git/diff', requireAuth, async (req, res) => {
  const { id } = req.params;
  const relFile = typeof req.query?.file === 'string' ? req.query.file.trim() : '';
  if (!UUID_RE.test(id) || !relFile || relFile.includes('..')) return res.status(400).json({ ok: false, error: '参数无效' });
  try {
    const sessions = await listSessions();
    const meta = sessions.find(s => s.id === id);
    const cwd = meta?.workspacePath;
    if (!cwd || !existsSync(cwd)) return res.status(404).json({ ok: false, error: '工作区不存在' });
    let diff = '';
    try {
      const unstaged = execFileSync('git', ['diff', '--', relFile], { cwd, encoding: 'utf-8', timeout: 3000, maxBuffer: 2 * 1024 * 1024 });
      const staged = execFileSync('git', ['diff', '--cached', '--', relFile], { cwd, encoding: 'utf-8', timeout: 3000, maxBuffer: 2 * 1024 * 1024 });
      diff = [staged, unstaged].filter(Boolean).join('\n');
    } catch {}
    if (!diff) {
      const abs = resolve(cwd, relFile);
      if (abs.startsWith(resolve(cwd) + '/') && existsSync(abs) && statSync(abs).isFile()) {
        const content = readFileSync(abs, 'utf-8').slice(0, 65536);
        diff = `--- /dev/null\n+++ b/${relFile}\n` + content.split('\n').map(l => '+' + l).join('\n');
      }
    }
    res.json({ ok: true, file: relFile, diff: diff.slice(0, 200000) || '(无文本差异)' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* === Feature 7: Background Task Live Log === */
app.get('/api/sessions/:id/task-log/:taskId', requireAuth, (req, res) => {
  const { id, taskId } = req.params;
  if (!UUID_RE.test(id) || !/^task-\d+$/.test(taskId)) return res.status(400).json({ ok: false, error: '参数无效' });
  const logPath = join(brainRoot, id, '.system_generated', 'tasks', `${taskId}.log`);
  if (!existsSync(logPath)) return res.status(404).json({ ok: false, error: '未找到该任务日志文件' });
  try {
    const buf = readFileSync(logPath);
    const maxBytes = 64 * 1024;
    const text = (buf.length > maxBytes ? buf.subarray(buf.length - maxBytes) : buf).toString('utf-8');
    res.json({ ok: true, taskId, size: buf.length, truncated: buf.length > maxBytes, content: text });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

async function selectModelViaCdp(label, conversationId = '') {
  const target = await getActiveDesktopTarget();
  if (!target?.wsUrl) throw new Error('电脑端未在线');
  const raw = await cdpCall(target.wsUrl, async send => {
    const evalVal = async expression => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true });
      return r?.result?.value;
    };
    if (UUID_RE.test(conversationId) && target.conversationId !== conversationId) {
      await send('Page.navigate', { url: `${target.origin}/c/${conversationId}` });
    }
    for (let i = 0; i < 25; i++) {
      const ready = await evalVal(`Boolean(document.querySelector('button[data-testid="model-selector-trigger"]'))`);
      if (ready) break;
      await new Promise(r => setTimeout(r, 200));
    }
    const expr = `((targetLabel) => {
      const trigger = document.querySelector('button[data-testid="model-selector-trigger"]');
      if (!trigger) return JSON.stringify({ ok: false, error: '未找到模型选择器' });
      const key = Object.keys(trigger).find(k => k.startsWith('__reactFiber$'));
      let fiber = key ? trigger[key] : null;
      if (!fiber) return JSON.stringify({ ok: false, error: '无法读取 React 状态' });
      if (fiber.alternate) {
        let root = fiber;
        while (root.return) root = root.return;
        if (root.stateNode?.current && root !== root.stateNode.current) fiber = fiber.alternate;
      }
      let selector = null;
      for (let node = fiber; node; node = node.return) {
        const props = node.memoizedProps;
        if (!props || typeof props !== 'object') continue;
        const cand = props.value && typeof props.value === 'object' ? props.value : props;
        if (typeof cand.setSelectedModel === 'function' && cand.selectedModel && Array.isArray(cand.modelOptions)) {
          selector = cand;
          break;
        }
      }
      if (!selector) return JSON.stringify({ ok: false, error: '未找到模型控制器' });
      const opt = selector.modelOptions.find(o => o && o.label === targetLabel);
      if (!opt) return JSON.stringify({ ok: false, error: '未找到指定模型: ' + targetLabel });
      selector.setSelectedModel(opt);
      return JSON.stringify({ ok: true, selected: opt.label });
    })(${JSON.stringify(label)})`;
    return (await evalVal(expr)) || '{}';
  });
  const data = JSON.parse(raw);
  if (!data.ok) throw new Error(data.error || '切换模型失败');
  return data;
}

app.get('/api/fs/dirs', requireAuth, (req, res) => {
  try {
    const home = os.homedir();
    const rawPath = typeof req.query.path === 'string' && req.query.path.trim() ? req.query.path.trim() : home;
    const expanded = rawPath === '~' || rawPath.startsWith('~/') ? join(home, rawPath.slice(1)) : rawPath;
    const current = resolve(expanded);
    if (!existsSync(current) || !statSync(current).isDirectory()) {
      return res.status(400).json({ ok: false, error: `目录不存在: ${current}` });
    }
    const showHidden = req.query.showHidden === '1';
    const entries = readdirSync(current, { withFileTypes: true });
    const dirs = [];
    for (const ent of entries) {
      if (!showHidden && ent.name.startsWith('.')) continue;
      const full = join(current, ent.name);
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) {
        try { isDir = statSync(full).isDirectory(); } catch { isDir = false; }
      }
      if (!isDir) continue;
      let isGit = false;
      try { isGit = existsSync(join(full, '.git')); } catch {}
      dirs.push({ name: ent.name, path: full, isGit });
    }
    dirs.sort((a, b) => Number(b.isGit) - Number(a.isGit) || a.name.localeCompare(b.name, 'zh-CN'));
    const parent = dirname(current) !== current ? dirname(current) : null;
    const quickCandidates = [
      { label: '主目录', path: home },
      { label: '桌面', path: join(home, 'Desktop') },
      { label: '文档', path: join(home, 'Documents') },
      { label: '开发', path: join(home, '开发') },
      { label: '学习', path: join(home, '学习') },
      { label: 'Projects', path: join(home, 'Projects') },
      { label: 'code', path: join(home, 'code') },
      { label: 'Scratch', path: join(home, '.gemini', 'antigravity', 'scratch') }
    ];
    const quickDirs = quickCandidates.filter(c => {
      try { return existsSync(c.path) && statSync(c.path).isDirectory(); } catch { return false; }
    });
    res.json({ ok: true, current, parent, home, quickDirs, dirs: dirs.slice(0, 200) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/projects', requireAuth, async (req, res) => {
  try {
    const projects = await listProjectsInfo();
    res.json({ ok: true, projects, homeDir: os.homedir() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/sessions/new', requireAuth, async (req, res) => {
  try {
    let projectId = typeof req.body?.projectId === 'string' ? req.body.projectId.trim() : '';
    const customPath = typeof req.body?.customPath === 'string' ? req.body.customPath.trim() : '';
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    const modelLabel = typeof req.body?.modelLabel === 'string' ? req.body.modelLabel.trim() : '';
    const model = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';

    if (customPath) {
      const expanded = customPath.startsWith('~/') || customPath === '~'
        ? join(os.homedir(), customPath.slice(1))
        : customPath;
      const absPath = resolve(expanded);
      if (!existsSync(absPath) || !statSync(absPath).isDirectory()) {
        return res.status(400).json({ ok: false, error: `目录不存在或不是文件夹: ${absPath}` });
      }
      const existing = await listProjectsInfo();
      const matched = existing.find(p => p.path && resolve(p.path) === absPath);
      if (matched) {
        projectId = matched.id;
      } else {
        const newProjId = randomUUID();
        const folderUri = pathToFileURL(absPath).href;
        const resource = existsSync(join(absPath, '.git'))
          ? { gitFolder: { folderUri } }
          : { folder: { folderUri } };
        await lsRpc('exa.language_server_pb.LanguageServerService', 'CreateProject', {
          project: {
            id: newProjId,
            name: basename(absPath) || absPath,
            projectResources: { resources: [resource] },
            isWorkspaceOnly: false
          }
        });
        projectId = newProjId;
      }
    }

    const useCdpForModel = Boolean(modelLabel);
    const body = {};
    if (projectId && projectId !== 'outside-of-project') body.projectId = projectId;
    if (title) body.title = title;
    if (!useCdpForModel && model) body.model = model;
    if (!useCdpForModel && prompt) body.prompt = [{ text: prompt }];

    const created = await lsRpc('product.v1.ConversationService', 'CreateConversation', body, 12000);
    const newId = created?.conversation?.id;
    if (!newId) throw new Error('未能获取到新会话 ID');

    let selectedModel = '';
    let sentPrompt = Boolean(!useCdpForModel && prompt);
    if (useCdpForModel) {
      try {
        const resModel = await selectModelViaCdp(modelLabel, newId);
        selectedModel = resModel.selected || modelLabel;
      } catch {}
      if (prompt) {
        await sendPromptViaCdp(newId, prompt);
        sentPrompt = true;
      }
    } else {
      // Best-effort sync desktop Hub to the newly created conversation
      try {
        const target = await getActiveDesktopTarget();
        if (target?.wsUrl) {
          await cdpCall(target.wsUrl, async send => {
            await send('Page.navigate', { url: `${target.origin}/c/${newId}` });
          });
        }
      } catch {}
    }

    res.json({ ok: true, id: newId, conversation: created.conversation, selectedModel, sentPrompt });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.use('/', requireAuth, express.static(join(__dirname, 'public')));

app.use((err, req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return res.status(err?.status || 500).json({ ok: false, error: err?.message || '服务器内部错误' });
  }
  next(err);
});

http.createServer(app).listen(PORT, HOST, () => {
  console.log(`🚀 AGY Pocket running on http://${HOST}:${PORT}`);
});

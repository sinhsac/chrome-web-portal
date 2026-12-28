'use strict';

require('dns').setDefaultResultOrder('ipv4first');
require('dotenv').config();
const fs = require('fs');
const http = require('http');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const WebSocket = require('ws');

const { StateStore } = require('./src/stateStore');
const { BrowserManager } = require('./src/browserManager');
const { MediaService } = require('./src/mediaService');
const { SchedulerService } = require('./src/schedulerService');
const { MissionService } = require('./src/missionService');
const { ControlLock } = require('./src/controlLock');
const { ProfileManager } = require('./src/profileManager');
const { OcrService } = require('./src/ocrService');
const portalAuth = require('./src/portalAuth');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT) || 3456;
const DATA_DIR = process.env.DATA_DIR || '/media/DATA/mybrowser';

const store = new StateStore(DATA_DIR);
if (process.env.PORTAL_PIN && !store.state.settings.pinHash) {
  store.state.settings.pinHash = crypto
    .createHash('sha256')
    .update(String(process.env.PORTAL_PIN))
    .digest('hex');
  store.saveNow();
}

const browserConfig = {
  displayNum: process.env.DISPLAY_NUM || ':99',
  vncPort: process.env.VNC_PORT || 5999,
  screenWidth: process.env.SCREEN_WIDTH || 1920,
  screenHeight: process.env.SCREEN_HEIGHT || 1080,
  cdpPort: process.env.CDP_PORT || 9229,
  chromeBin: process.env.CHROME_BIN || '/usr/bin/google-chrome',
  audioSinkName: process.env.AUDIO_SINK_NAME || 'mybrowser_sink',
};

let browser = new BrowserManager(browserConfig, store);
const profileManager = new ProfileManager(browserConfig, store, browser);
const controlLock = new ControlLock({ idleTimeoutSec: 180, disconnectGraceSec: 15 });

const mediaService = new MediaService(store, browser);
const scheduler = new SchedulerService(store, browser, mediaService);
const missionService = new MissionService(store, browser, mediaService);
const ocrService = new OcrService({ dataDir: DATA_DIR, stateStore: store });

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws' });

app.use(express.json({ limit: '4mb' }));

// ---- Helpers ----
function hashPin(pin) {
  return crypto.createHash('sha256').update(String(pin)).digest('hex');
}

function makeAuthToken(pinHash) {
  return crypto.createHmac('sha256', 'mybrowser-portal-key').update(pinHash).digest('hex');
}

function isPortalAuthEnabled() {
  return process.env.PORTAL_AUTH_ENABLED === 'true' || Boolean(store.state.settings.portalAuthEnabled);
}

function getAuthApiBase() {
  return portalAuth.normalizeBase(
    store.state.settings.authApiBase || process.env.AUTH_API_BASE || 'https://hotrogiaiphapso.info'
  );
}

function getAllowNonAdmin() {
  return process.env.ALLOW_REMOTE_USERS === 'true' || Boolean(store.state.settings.allowNonAdminUsers);
}

function getAuthMode() {
  if (isPortalAuthEnabled()) return 'portal';
  if (store.state.settings.pinHash) return 'pin';
  return 'none';
}

function isAuthRequired() {
  return getAuthMode() !== 'none';
}

function setAuthCookie(req, res, token) {
  const isHttps = req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https');
  const parts = [
    `mybrowser_auth=${encodeURIComponent(token || '')}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=604800',
  ];
  if (isHttps) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearAuthCookie(res) {
  res.setHeader('Set-Cookie', 'mybrowser_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

async function checkRequestAuthAsync(req) {
  const mode = getAuthMode();
  if (mode === 'none') return { ok: true, user: null, token: '', mode };
  if (mode === 'pin') {
    const expected = makeAuthToken(store.state.settings.pinHash);
    const headerToken = portalAuth.extractToken(req);
    return { ok: headerToken === expected, user: null, token: headerToken, mode };
  }
  const token = portalAuth.extractToken(req);
  if (!token) return { ok: false, status: 401, error: 'Vui lòng đăng nhập bằng tài khoản hotrogiaiphapso.info.', mode };
  const check = await portalAuth.verifyToken(token, {
    baseUrl: getAuthApiBase(),
    allowNonAdmin: getAllowNonAdmin(),
  });
  return { ok: check.valid, status: check.status, error: check.error, user: check.user || null, token, mode };
}

async function requireAuth(req, res, next) {
  const check = await checkRequestAuthAsync(req);
  if (check.ok) {
    req.user = check.user;
    req.authToken = check.token;
    return next();
  }
  const mode = check.mode || getAuthMode();
  return res.status(check.status || 401).json({
    error: check.error || (mode === 'portal' ? 'Vui lòng đăng nhập bằng tài khoản hotrogiaiphapso.info.' : 'Yêu cầu mã PIN truy cập'),
    authRequired: true,
    authMode: mode,
  });
}

function getLanAddresses() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const list of Object.values(nets)) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

function parseDurationToSeconds(str) {
  if (!str) return 0;
  const m = String(str)
    .trim()
    .toLowerCase()
    .match(/^(\d+(?:\.\d+)?)\s*(s|sec|giay|giây|m|min|phut|phút|h|hr|gio|giờ)?$/);
  if (!m) return 0;
  const val = parseFloat(m[1]);
  const unit = m[2] || 's';
  if (unit.startsWith('h') || unit.startsWith('g')) {
    return unit.startsWith('giay') || unit.startsWith('giây') ? Math.round(val) : Math.round(val * 3600);
  }
  if (unit.startsWith('m') || unit.startsWith('p')) return Math.round(val * 60);
  return Math.round(val);
}

// ---- Static Frontend & Safe Media Streaming (Supports HTTP 206 Video Range Seeking) ----
app.use(express.static(path.join(__dirname, 'public')));

const mediaStaticOpts = { maxAge: '7d', acceptRanges: true, immutable: true };

// High-speed LAN MP4 streaming & download handler (256KB chunks, HTTP 206 Range, TCP_NODELAY)
function serveFastVideoDir(baseDir) {
  return (req, res) => {
    const safeName = path.basename(decodeURIComponent(req.path || ''));
    if (!safeName || safeName === '.' || safeName === '..') {
      return res.status(404).end();
    }
    const filePath = path.join(baseDir, safeName);
    if (!filePath.startsWith(baseDir) || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Media file not found' });
    }

    const stat = fs.statSync(filePath);
    const total = stat.size;
    const ext = path.extname(safeName).toLowerCase();
    const contentType = ext === '.mp4' ? 'video/mp4' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'application/octet-stream';

    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.setHeader('X-Accel-Buffering', 'no');
    if (req.query.dl === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="${safeName.replace(/"/g, '')}"`);
    }

    const range = req.headers.range;
    if (range) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      if (!match) {
        return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      }
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
      if (isNaN(start) || isNaN(end) || start > end || start >= total) {
        return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', chunkSize);
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 256 * 1024 });
      req.on('close', () => stream.destroy());
      return stream.pipe(res);
    }

    res.status(200);
    res.setHeader('Content-Length', total);
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    req.on('close', () => stream.destroy());
    return stream.pipe(res);
  };
}

app.use('/media/recordings', requireAuth, serveFastVideoDir(store.dirs.recordings));
app.use('/media/timelapses', requireAuth, serveFastVideoDir(store.dirs.timelapses));
app.use('/media/screenshots', requireAuth, express.static(store.dirs.screenshots, mediaStaticOpts));
app.use('/media/pdfs', requireAuth, express.static(store.dirs.pdfs, mediaStaticOpts));

// ---- WebSocket Broadcast, Rover Smart Snapshot & Live Screen Streaming ----
let x11PollTimer = null;
let roverPollTimer = null;
let roverSnapBusy = false;

function broadcast(type, payload) {
  const raw = JSON.stringify({ type, payload });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.authed) {
      client.send(raw);
    }
  }
}

function getClientIdentity(req) {
  const clientId = String(req.headers['x-client-id'] || req.query.clientId || '').trim().slice(0, 64);
  const rawName = req.headers['x-client-name'] || req.query.clientName || '';
  let clientName = 'Thiết bị LAN';
  try {
    clientName = decodeURIComponent(String(rawName || '')).trim().slice(0, 40) || 'Thiết bị LAN';
  } catch {
    clientName = String(rawName || '').trim().slice(0, 40) || 'Thiết bị LAN';
  }
  return { clientId, clientName };
}

function requireControl(req, res, next) {
  const { clientId, clientName } = getClientIdentity(req);
  if (!clientId) return next(); // backward-compatible for curl/scripts without clientId
  const check = controlLock.touch(clientId, clientName);
  if (!check.allowed) {
    return res.status(423).json({
      error: check.error,
      locked: true,
      controlLock: check.status,
    });
  }
  return next();
}

function enqueueOp(name, fn, opts = {}) {
  return profileManager.getActiveQueue().enqueue(name, fn, opts);
}

function getSystemTelemetry() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = Math.max(0, totalMem - freeMem);
  const load1m = os.loadavg()[0] || 0;
  const cpuCount = os.cpus()?.length || 1;
  return {
    cpuPct: Math.min(100, Math.round((load1m / cpuCount) * 100)),
    load1m: Math.round(load1m * 100) / 100,
    ramUsedGB: Math.round((usedMem / (1024 ** 3)) * 10) / 10,
    ramTotalGB: Math.round((totalMem / (1024 ** 3)) * 10) / 10,
    ramPct: Math.round((usedMem / totalMem) * 100),
    cdp: browser.cdp.getHealth(),
    queue: profileManager.getActiveQueue().getStatus(),
    controlLock: controlLock.getStatus(),
    activeProfileId: profileManager.activeProfileId,
    activeProfileName: profileManager.getActive()?.meta?.name || 'Mặc định',
    viewersCount: wss.clients.size,
    recording: mediaService.getRecordingStatus(),
    mission: missionService.getStatus(),
    ts: Date.now(),
  };
}

// 1Hz Lightweight Mission Control Telemetry Heartbeat (~220 bytes/sec, zero video bloat!)
setInterval(() => {
  if (wss.clients.size === 0) return;
  broadcast('telemetry', getSystemTelemetry());
}, 1000);

async function pushRoverSnapshot(targetClient = null) {
  if (roverSnapBusy) return;
  const recipients = [];
  if (targetClient) {
    if (targetClient.readyState === WebSocket.OPEN && targetClient.authed) {
      recipients.push(targetClient);
    }
  } else {
    for (const c of wss.clients) {
      if (
        c.readyState === WebSocket.OPEN &&
        c.authed &&
        c.liveSubscribed &&
        (c.liveMode === 'rover' || c.liveMode === 'rover-3s')
      ) {
        recipients.push(c);
      }
    }
  }
  if (recipients.length === 0) return;

  roverSnapBusy = true;
  try {
    // Capture sharp 1920x1080 X11 frame (1:1 pixel match with FFmpeg x11grab & native X11 clicks!)
    const buf = await browser.captureX11JpegBuffer(3);
    const msg = JSON.stringify({
      type: 'liveFrame',
      payload: {
        mode: 'x11',
        rover: true,
        capturedAt: new Date().toISOString(),
        data: buf.toString('base64'),
        width: browser.width,
        height: browser.height,
        screenWidth: browser.width,
        screenHeight: browser.height,
        viewportBounds: { x: 0, y: 0, width: browser.width, height: browser.height },
      },
    });
    for (const c of recipients) {
      if (c.readyState === WebSocket.OPEN && c.bufferedAmount < 512 * 1024) {
        c.send(msg);
      }
    }
  } catch {
    // ignore transient capture error
  } finally {
    roverSnapBusy = false;
  }
}

function schedulePostActionRoverSnaps() {
  setTimeout(() => pushRoverSnapshot().catch(() => {}), 280);
  setTimeout(() => pushRoverSnapshot().catch(() => {}), 1100);
  setTimeout(async () => {
    try {
      const info = await browser.cdp.inspectActiveElement();
      broadcast('focusedElement', info);
    } catch {}
  }, 220);
}

function updateLiveStreamingDemand() {
  let wantCdp = 0;
  let wantX11 = 0;
  let wantRover3s = 0;
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.authed && client.liveSubscribed) {
      if (client.liveMode === 'cdp') wantCdp++;
      else if (client.liveMode === 'x11') wantX11++;
      else if (client.liveMode === 'rover-3s') wantRover3s++;
    }
  }

  if (wantCdp > 0) {
    browser.cdp.startScreencast().catch(() => {});
  } else {
    browser.cdp.stopScreencast().catch(() => {});
  }

  if (wantRover3s > 0 && !roverPollTimer) {
    roverPollTimer = setInterval(() => {
      for (const c of wss.clients) {
        if (c.readyState === WebSocket.OPEN && c.authed && c.liveSubscribed && c.liveMode === 'rover-3s') {
          pushRoverSnapshot(c).catch(() => {});
        }
      }
    }, 3000);
  } else if (wantRover3s === 0 && roverPollTimer) {
    clearInterval(roverPollTimer);
    roverPollTimer = null;
  }

  if (wantX11 > 0 && !x11PollTimer) {
    let busy = false;
    x11PollTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const buf = await browser.captureX11JpegBuffer(5);
        const data = buf.toString('base64');
        const msg = JSON.stringify({
          type: 'liveFrame',
          payload: {
            mode: 'x11',
            data,
            width: browser.width,
            height: browser.height,
            screenWidth: browser.width,
            screenHeight: browser.height,
            viewportBounds: { x: 0, y: 0, width: browser.width, height: browser.height },
          },
        });
        for (const client of wss.clients) {
          if (
            client.readyState === WebSocket.OPEN &&
            client.authed &&
            client.liveSubscribed &&
            client.liveMode === 'x11' &&
            client.bufferedAmount < 256 * 1024
          ) {
            client.send(msg);
          }
        }
      } catch {
        // ignore transient frame error
      } finally {
        busy = false;
      }
    }, 320);
  } else if (wantX11 === 0 && x11PollTimer) {
    clearInterval(x11PollTimer);
    x11PollTimer = null;
  }
}

function handleScreencastFrame(frame) {
  const now = Date.now();
  let msg = null;
  for (const client of wss.clients) {
    if (
      client.readyState === WebSocket.OPEN &&
      client.authed &&
      client.liveSubscribed &&
      client.liveMode === 'cdp'
    ) {
      // Backpressure & Wi-Fi saturation guard: skip frame if client socket buffer is congested or < 70ms since last frame
      if (client.bufferedAmount > 256 * 1024) continue;
      if (client._lastFrameTs && now - client._lastFrameTs < 70) continue;
      client._lastFrameTs = now;
      if (!msg) {
        msg = JSON.stringify({
          type: 'liveFrame',
          payload: {
            mode: 'cdp',
            targetId: frame.targetId,
            data: frame.data,
            width: frame.metadata?.deviceWidth || browser.viewportBounds.width || browser.width,
            height: frame.metadata?.deviceHeight || browser.viewportBounds.height || browser.height,
            screenWidth: browser.width,
            screenHeight: browser.height,
            viewportBounds: browser.viewportBounds,
          },
        });
      }
      client.send(msg);
    }
  }
}

function handleTabsUpdated(tabs) {
  broadcast('tabsUpdated', { tabs, sessions: store.state.sessions });
}

function bindActiveBrowserEvents(bm) {
  bm.off('screencastFrame', handleScreencastFrame);
  bm.off('tabsUpdated', handleTabsUpdated);
  bm.on('screencastFrame', handleScreencastFrame);
  bm.on('tabsUpdated', handleTabsUpdated);
}

bindActiveBrowserEvents(browser);

profileManager.on('activeProfileChanged', (entry) => {
  // Detach events from previous browser instance
  if (browser && browser !== entry.browser) {
    browser.cdp.stopScreencast().catch(() => {});
    browser.off('screencastFrame', handleScreencastFrame);
    browser.off('tabsUpdated', handleTabsUpdated);
  }
  browser = entry.browser;
  mediaService.browser = browser;
  scheduler.browser = browser;
  missionService.browser = browser;
  bindActiveBrowserEvents(browser);
  updateLiveStreamingDemand();
  broadcast('profileChanged', {
    activeProfileId: entry.meta.id,
    activeProfileName: entry.meta.name,
  });
  schedulePostActionRoverSnaps();
});

controlLock.on('changed', (status) => {
  broadcast('controlLock', status);
});

controlLock.on('request', (reqInfo) => {
  broadcast('controlRequest', reqInfo);
});

mediaService.on('recordingStatus', (status) => {
  broadcast('recordingStatus', status);
});

mediaService.on('mediaCreated', (media) => {
  broadcast('mediaCreated', { media, storage: store.getStorageStats() });
});

mediaService.on('chatMessage', (msg) => {
  broadcast('chatMessage', msg);
});

scheduler.on('schedulesUpdated', (schedules) => {
  broadcast('schedulesUpdated', schedules);
});

missionService.on('missionStatus', (status) => {
  broadcast('missionStatus', status);
});

wss.on('connection', (ws, req) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const cookies = portalAuth.parseCookies(req.headers?.cookie || '');
  const token = urlObj.searchParams.get('token') || cookies.mybrowser_auth || '';
  const mode = getAuthMode();
  ws.authed = mode === 'none';
  if (mode === 'pin') {
    ws.authed = token === makeAuthToken(store.state.settings.pinHash);
  } else if (mode === 'portal' && token) {
    portalAuth
      .verifyToken(token, { baseUrl: getAuthApiBase(), allowNonAdmin: getAllowNonAdmin() })
      .then((check) => {
        ws.authed = check.valid;
        if (!check.valid) {
          try {
            ws.close(4401, 'Unauthorized');
          } catch {}
        }
      })
      .catch(() => {
        ws.authed = false;
      });
  }
  ws.clientId = String(urlObj.searchParams.get('clientId') || '').trim().slice(0, 64) || null;
  ws.clientName = String(urlObj.searchParams.get('clientName') || 'Thiết bị LAN').trim().slice(0, 40) || 'Thiết bị LAN';
  ws.liveSubscribed = false;
  ws.liveMode = 'rover';

  if (!ws.authed) {
    ws.send(JSON.stringify({ type: 'authRequired' }));
    ws.close();
    return;
  }

  if (ws.clientId) controlLock.onClientConnected(ws.clientId);

  ws.send(
    JSON.stringify({
      type: 'hello',
      payload: {
        recording: mediaService.getRecordingStatus(),
        mission: missionService.getStatus(),
        controlLock: controlLock.getStatus(ws.clientId),
        telemetry: getSystemTelemetry(),
      },
    })
  );

  ws.on('message', async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: msg.ts || Date.now() }));
        return;
      }
      if (msg.type === 'subscribeLive') {
        ws.liveSubscribed = Boolean(msg.enabled);
        const allowed = ['rover', 'rover-3s', 'cdp', 'x11'];
        ws.liveMode = allowed.includes(msg.mode) ? msg.mode : 'rover';
        updateLiveStreamingDemand();
        if (ws.liveSubscribed && (ws.liveMode === 'rover' || ws.liveMode === 'rover-3s')) {
          pushRoverSnapshot(ws).catch(() => {});
        }
      } else if (msg.type === 'requestRoverSnap') {
        await pushRoverSnapshot(ws);
      } else if (msg.type === 'input' && msg.action) {
        if (ws.clientId) {
          const check = controlLock.touch(ws.clientId, ws.clientName);
          if (!check.allowed) {
            ws.send(
              JSON.stringify({
                type: 'controlDenied',
                payload: { error: check.error, controlLock: check.status },
              })
            );
            return;
          }
        }
        const isMove = msg.action.type === 'mouseMoved';
        await enqueueOp(
          isMove ? 'mouseMove' : `input:${msg.action.kind || 'event'}`,
          () => browser.dispatchUnifiedInput(msg.action),
          {
            retries: isMove ? 0 : 1,
            timeoutMs: 6000,
            coalesceKey: isMove ? 'mouseMoved' : null,
            silent: isMove,
          }
        );
        if (!isMove) {
          schedulePostActionRoverSnaps();
        }
      }
    } catch {
      // ignore
    }
  });

  ws.on('close', () => {
    if (ws.clientId) {
      let hasOther = false;
      for (const c of wss.clients) {
        if (c !== ws && c.readyState === WebSocket.OPEN && c.clientId === ws.clientId) {
          hasOther = true;
          break;
        }
      }
      controlLock.onClientDisconnected(ws.clientId, hasOther);
    }
    updateLiveStreamingDemand();
  });
});

// ---- Chat Command Engine ----
async function handleChatInput(rawInput, options = {}) {
  const text = String(rawInput || '').trim();
  if (!text) throw new Error('Nội dung trống');

  const lower = text.toLowerCase();

  // 0. Clear chat command (/clear)
  if (lower === '/clear' || lower === 'xoá chat' || lower === 'xóa chat') {
    const messages = store.clearMessages();
    broadcast('chatCleared', { messages, sessions: store.state.sessions });
    return { cleared: true };
  }

  const userMsg = store.addMessage({
    role: 'user',
    type: 'text',
    text,
  });
  broadcast('chatMessage', userMsg);

  // 1. Help command
  if (lower === '/help' || lower === 'help' || lower === 'trợ giúp') {
    const reply = store.addMessage({
      role: 'assistant',
      type: 'help',
      text: [
        '### 🧭 Bảng lệnh điều khiển nhanh trên Chat',
        '- **Gõ thẳng URL** (VD: `vnexpress.net`, `youtube.com`, `192.168.1.1`) → Mở trang trên Chrome máy chủ & tạo thẻ quản lý phiên.',
        '- `/open <url>` → Mở URL trên tab mới',
        '- `/here <url>` → Mở URL ngay trên tab hiện tại',
        '- `/reopen` → Mở lại phiên/tab vừa đóng gần nhất',
        '- `/tabs` → Xem danh sách các tab đang mở trên Chrome',
        '- `/close` hoặc `/close all` → Đóng tab hiện tại hoặc tất cả tab phụ',
        '- `/snap` → Chụp ảnh màn hình khung nhìn hiện tại',
        '- `/fullsnap` → Chụp ảnh toàn trang cuộn dài (Full-page)',
        '- `/x11snap` → Chụp toàn bộ cửa sổ Chrome trên màn hình X11',
        '- `/pdf` → Lưu trang hiện tại thành file PDF',
        '- `/rec` hoặc `/rec 5m` / `/rec 30s` → Quay video màn hình chạy ngầm (tự dừng nếu có thời lượng)',
        '- `/auto 15m <url>` hoặc `/mission 30m <url>` → **Giao Nhiệm vụ Tự hành** (Tự mở URL → Quay theo vùng ROI → Tự lưu MP4 & Đóng Tab)',
        '- `/stop` → Dừng quay video / nhiệm vụ tự hành & phát video ngay trong Chat',
        '- `/every 30s [url]` hoặc `/every 5m [url]` → Chụp ảnh định kỳ chạy ngầm',
        '- `/every stop` → Tạm dừng tất cả lịch chụp định kỳ',
        '- `/reload` | `/back` | `/forward` | `/scroll down` | `/scroll up` → Điều hướng trang hiện tại',
        '- `/clear` → Xoá nhanh lịch sử khung Chat',
      ].join('\n'),
    });
    broadcast('chatMessage', reply);
    return reply;
  }

  // 2. Screenshot commands
  if (lower === '/snap' || lower === 'chụp ảnh' || lower === 'chụp màn hình') {
    return mediaService.captureScreenshot({ mode: 'viewport', postToChat: true });
  }
  if (lower === '/fullsnap' || lower === 'chụp toàn trang') {
    return mediaService.captureScreenshot({ mode: 'fullpage', postToChat: true });
  }
  if (lower === '/x11snap') {
    return mediaService.captureScreenshot({ mode: 'x11', postToChat: true });
  }
  if (lower === '/pdf' || lower === 'xuất pdf') {
    return mediaService.capturePdf({ postToChat: true });
  }

  // 3. Video Recording commands
  if (lower === '/rec' || lower.startsWith('/rec ') || lower.startsWith('quay video')) {
    const arg = text.replace(/^(\/rec|quay video)\s*/i, '').trim();
    if (arg.toLowerCase() === 'stop') {
      const stopped = await mediaService.stopRecording();
      if (!stopped) {
        const msg = store.addMessage({ role: 'assistant', text: 'ℹ️ Hiện không có phiên quay video nào đang chạy.' });
        broadcast('chatMessage', msg);
      }
      return stopped;
    }
    const durSec = parseDurationToSeconds(arg);
    const status = await mediaService.startRecording({ maxDurationSec: durSec });
    const durLabel = durSec > 0 ? ` (tự động dừng sau **${durSec} giây**)` : ' (chạy ngầm cho tới khi bạn bấm **Dừng** hoặc gõ `/stop`)';
    const regLabel = status.region
      ? ` — **Vùng chọn: ${status.region.width}×${status.region.height}** tại (${status.region.x}, ${status.region.y})`
      : ' — **Toàn màn hình 1920×1080**';
    const reply = store.addMessage({
      role: 'assistant',
      type: 'text',
      text: `🔴 Đã bắt đầu quay video **${status.filename}** ở ${status.fps} FPS${regLabel}${durLabel}. Bạn có thể tắt trình duyệt trên máy này mà tiến trình quay vẫn chạy ngầm bình thường.`,
    });
    broadcast('chatMessage', reply);
    return reply;
  }

  // 3b. Autonomous Rover Mission commands (/auto 15m <url> | /mission 30m [url])
  if (lower.startsWith('/auto ') || lower.startsWith('/mission ')) {
    const rest = text.replace(/^\/(auto|mission)\s+/i, '').trim();
    if (rest.toLowerCase() === 'stop') {
      await missionService.stopMission();
      return { ok: true };
    }
    const parts = rest.split(/\s+/);
    let durSec = parseDurationToSeconds(parts[0]);
    let targetUrl = parts.slice(1).join(' ');
    if (!durSec) {
      durSec = 600; // default 10m if user typed /auto <url>
      targetUrl = rest;
    }
    const segSec = durSec >= 1800 ? 900 : 0; // auto-split into 15m chunks if >= 30m!
    return missionService.startMission({
      url: targetUrl,
      totalDurationSec: durSec,
      segmentSec: segSec,
      closeTabOnDone: true,
    });
  }

  if (lower === '/stop' || lower === 'dừng quay') {
    if (missionService.activeMission) {
      return missionService.stopMission();
    }
    const stopped = await mediaService.stopRecording();
    if (!stopped) {
      const msg = store.addMessage({
        role: 'assistant',
        type: 'text',
        text: 'ℹ️ Hiện không có phiên quay video nào đang chạy.',
      });
      broadcast('chatMessage', msg);
      return msg;
    }
    return stopped;
  }

  // 4. Periodic Auto-Capture commands (/every 30s [url] | /every stop)
  if (lower.startsWith('/every')) {
    const rest = text.slice(6).trim();
    if (!rest || rest.toLowerCase() === 'stop') {
      const stoppedCount = scheduler.stopAllJobs();
      const msg = store.addMessage({
        role: 'assistant',
        text: `⏸️ Đã tạm dừng **${stoppedCount}** tác vụ chụp định kỳ.`,
      });
      broadcast('chatMessage', msg);
      return msg;
    }
    const parts = rest.split(/\s+/);
    const sec = parseDurationToSeconds(parts[0]);
    if (!sec || sec < 5) {
      const msg = store.addMessage({
        role: 'assistant',
        text: '⚠️ Khoảng thời gian chụp định kỳ tối thiểu là **5 giây** (VD: `/every 30s` hoặc `/every 5m https://vnexpress.net`).',
      });
      broadcast('chatMessage', msg);
      return msg;
    }
    const targetUrl = parts[1] || '';
    const job = scheduler.createJob({
      url: targetUrl,
      intervalSec: sec,
      captureMode: 'viewport',
    });
    const msg = store.addMessage({
      role: 'assistant',
      text: `⏱️ Đã kích hoạt tác vụ chụp định kỳ chạy ngầm **${job.name}** (mỗi **${job.intervalSec}s**). Ảnh được lưu tự động vào \`/media/DATA/mybrowser/screenshots\` và có thể ghép **Timelapse MP4** bất kỳ lúc nào.`,
    });
    broadcast('chatMessage', msg);
    return msg;
  }

  // 5. Tab & Session lifecycle commands
  if (lower === '/tabs') {
    const tabs = await browser.syncTabs();
    const lines = tabs.map(
      (t, i) => `${i + 1}. ${t.active ? '🟢 **[Đang xem]** ' : '🔵 '}[${t.title || t.url}](${t.url})`
    );
    const msg = store.addMessage({
      role: 'assistant',
      text: `🗂️ **Đang mở ${tabs.length} tab trên Chrome:**\n${lines.join('\n') || '_Không có tab_'}`,
    });
    broadcast('chatMessage', msg);
    return msg;
  }

  if (lower === '/close' || lower === 'đóng tab') {
    const active = await browser.cdp.getActivePage();
    await browser.closeSessionOrTab({ targetId: active?.id });
    const msg = store.addMessage({
      role: 'assistant',
      text: `✕ Đã đóng tab **${active?.title || active?.url || ''}**. Bạn có thể mở lại bất cứ lúc nào từ thẻ phiên bên trên.`,
    });
    broadcast('chatMessage', msg);
    return msg;
  }

  if (lower === '/close all') {
    await browser.closeAllTabs();
    const msg = store.addMessage({
      role: 'assistant',
      text: '🧹 Đã đóng tất cả các tab và đưa Chrome về trang trắng sẵn sàng.',
    });
    broadcast('chatMessage', msg);
    return msg;
  }

  if (lower === '/reopen' || lower === 'mở lại') {
    const lastClosed = store.state.sessions.find((s) => s.status === 'closed');
    if (!lastClosed) {
      const msg = store.addMessage({
        role: 'assistant',
        text: 'ℹ️ Chưa có phiên đã đóng nào trong lịch sử để mở lại.',
      });
      broadcast('chatMessage', msg);
      return msg;
    }
    const { session } = await browser.reopenSession(lastClosed.id);
    let snapMedia = null;
    if (store.state.settings.autoSnapOnOpen) {
      try {
        snapMedia = await mediaService.captureScreenshot({ targetId: session.targetId, mode: 'viewport' });
      } catch {}
    }
    const msg = store.addMessage({
      role: 'assistant',
      type: 'session',
      text: `🔄 Đã mở lại phiên **[${session.title || session.url}](${session.url})**`,
      session,
      media: snapMedia,
    });
    broadcast('chatMessage', msg);
    return msg;
  }

  // 6. Quick Browser Navigation commands
  if (lower === '/reload' || lower === '/f5') {
    const active = await browser.cdp.getActivePage();
    if (active) await browser.cdp.reloadTab(active.id, true);
    const msg = store.addMessage({ role: 'assistant', text: `🔃 Đã tải lại trang **${active?.title || ''}**.` });
    broadcast('chatMessage', msg);
    return msg;
  }
  if (lower === '/back') {
    const active = await browser.cdp.getActivePage();
    if (active) await browser.cdp.navigateHistory(active.id, -1);
    const msg = store.addMessage({ role: 'assistant', text: '⬅️ Đã quay lại trang trước.' });
    broadcast('chatMessage', msg);
    return msg;
  }
  if (lower === '/forward') {
    const active = await browser.cdp.getActivePage();
    if (active) await browser.cdp.navigateHistory(active.id, 1);
    const msg = store.addMessage({ role: 'assistant', text: '➡️ Đã tiến tới trang tiếp theo.' });
    broadcast('chatMessage', msg);
    return msg;
  }
  if (lower.startsWith('/scroll')) {
    const dir = lower.includes('up') ? -700 : 700;
    const active = await browser.cdp.getActivePage();
    if (active) await browser.cdp.scrollTab(active.id, dir);
    const msg = store.addMessage({
      role: 'assistant',
      text: dir < 0 ? '⬆️ Đã cuộn trang lên.' : '⬇️ Đã cuộn trang xuống.',
    });
    broadcast('chatMessage', msg);
    return msg;
  }

  // 7. Default: Open URL (or /open <url>, /here <url>, or Google search fallback)
  let rawTarget = text;
  let forceNewTab = options.newTab ?? null;
  if (lower.startsWith('/open ')) {
    rawTarget = text.slice(6).trim();
    forceNewTab = true;
  } else if (lower.startsWith('/here ')) {
    rawTarget = text.slice(6).trim();
    forceNewTab = false;
  }

  const { session } = await browser.openUrl(rawTarget, { newTab: forceNewTab });
  let snapMedia = null;
  if (store.state.settings.autoSnapOnOpen) {
    try {
      snapMedia = await mediaService.captureScreenshot({
        targetId: session.targetId,
        mode: 'viewport',
        postToChat: false,
      });
    } catch {
      // ignore snapshot failure on heavy pages
    }
  }

  const reply = store.addMessage({
    role: 'assistant',
    type: 'session',
    text: `🌐 Đã mở **[${session.title || session.url}](${session.url})** trên Chrome máy chủ`,
    session,
    media: snapMedia,
  });
  broadcast('chatMessage', reply);
  broadcast('tabsUpdated', { tabs: await browser.cdp.listPages(), sessions: store.state.sessions });
  return reply;
}

// ---- Auth & Bootstrap Routes ----
app.get('/api/auth/check', async (req, res) => {
  const check = await checkRequestAuthAsync(req);
  res.json({
    authRequired: isAuthRequired(),
    authenticated: check.ok,
    authMode: getAuthMode(),
    portalAuthEnabled: isPortalAuthEnabled(),
    authApiBase: getAuthApiBase(),
    allowNonAdminUsers: getAllowNonAdmin(),
    user: check.user || null,
  });
});

app.post('/api/auth/login', async (req, res) => {
  const { pin, username, password } = req.body || {};
  const mode = getAuthMode();

  // Portal SSO login (hotrogiaiphapso.info JWT API)
  if ((username && password) || mode === 'portal') {
    const u = String(username || '').trim();
    const p = String(password || '');
    if (!u || !p) {
      return res.status(400).json({ error: 'Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu hotrogiaiphapso.info.' });
    }
    const baseUrl = getAuthApiBase();
    try {
      const upstream = await portalAuth.callAuthApi(baseUrl, '/login', {
        method: 'POST',
        body: { username: u, password: p },
      });
      if (!upstream.ok || !upstream.data?.token) {
        return res.status(upstream.status || 401).json({
          error: upstream.data?.error || 'Sai tên đăng nhập hoặc mật khẩu hotrogiaiphapso.info.',
          retry_after: upstream.data?.retry_after,
        });
      }
      const { token, expires_in, user } = upstream.data;
      if (!portalAuth.isUserAllowed(user, { allowNonAdmin: getAllowNonAdmin() })) {
        portalAuth.callAuthApi(baseUrl, '/logout', { method: 'POST', token }).catch(() => {});
        return res.status(403).json({
          error: 'Truy cập bị từ chối: Hệ thống hiện chỉ cho phép tài khoản quyền admin.',
        });
      }
      const check = await portalAuth.verifyToken(token, {
        baseUrl,
        allowNonAdmin: getAllowNonAdmin(),
        bypassCache: true,
      });
      if (!check.valid) {
        portalAuth.callAuthApi(baseUrl, '/logout', { method: 'POST', token }).catch(() => {});
        return res.status(check.status || 403).json({ error: check.error });
      }
      setAuthCookie(req, res, token);
      return res.json({
        ok: true,
        token,
        expires_in,
        user: check.user,
        authMode: 'portal',
      });
    } catch (err) {
      return res.status(502).json({
        error: `Không thể kết nối tới dịch vụ Auth (${baseUrl}): ${err.message}`,
      });
    }
  }

  // Legacy local PIN login
  if (!isAuthRequired()) {
    return res.json({ ok: true, token: '', authMode: 'none' });
  }
  const hashed = hashPin(pin || '');
  if (hashed !== store.state.settings.pinHash) {
    return res.status(401).json({ error: 'Mã PIN không chính xác' });
  }
  const token = makeAuthToken(store.state.settings.pinHash);
  setAuthCookie(req, res, token);
  return res.json({ ok: true, token, authMode: 'pin' });
});

app.post('/api/auth/logout', async (req, res) => {
  const token = portalAuth.extractToken(req);
  if (token && isPortalAuthEnabled()) {
    portalAuth.invalidateToken(token);
    portalAuth.callAuthApi(getAuthApiBase(), '/logout', { method: 'POST', token }).catch(() => {});
  }
  clearAuthCookie(res);
  res.json({ ok: true });
});

app.get('/api/bootstrap', requireAuth, async (req, res) => {
  try {
    const { clientId } = getClientIdentity(req);
    const status = await browser.getStatus();
    store.syncOpenTabs(status.tabs || []);
    res.json({
      lanIps: getLanAddresses(),
      port: PORT,
      status,
      recording: mediaService.getRecordingStatus(),
      mission: missionService.getStatus(),
      controlLock: controlLock.getStatus(clientId),
      queue: profileManager.getActiveQueue().getStatus(),
      profiles: await profileManager.listProfiles(),
      activeProfileId: profileManager.activeProfileId,
      servers: store.state.servers || [],
      telemetry: getSystemTelemetry(),
      storage: store.getStorageStats(),
      messages: store.state.messages,
      sessions: store.state.sessions,
      bookmarks: store.state.bookmarks,
      media: store.state.media,
      schedules: store.state.schedules,
      settings: {
        ...store.state.settings,
        pinEnabled: Boolean(store.state.settings.pinHash),
        pinHash: undefined,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Remote Control Lock Routes (Single Controller, Multi-Viewer) ----
app.get('/api/control/status', requireAuth, (req, res) => {
  const { clientId } = getClientIdentity(req);
  res.json(controlLock.getStatus(clientId));
});

app.post('/api/control/acquire', requireAuth, (req, res) => {
  const { clientId, clientName } = getClientIdentity(req);
  const result = controlLock.acquire(clientId, req.body?.name || clientName, {
    force: Boolean(req.body?.force),
  });
  if (!result.ok) return res.status(423).json(result);
  res.json(result);
});

app.post('/api/control/release', requireAuth, (req, res) => {
  const { clientId } = getClientIdentity(req);
  const result = controlLock.release(clientId, { force: Boolean(req.body?.force) });
  if (!result.ok) return res.status(403).json(result);
  res.json(result);
});

app.post('/api/control/request', requireAuth, (req, res) => {
  const { clientId, clientName } = getClientIdentity(req);
  res.json(controlLock.requestControl(clientId, req.body?.name || clientName));
});

app.post('/api/control/enabled', requireAuth, (req, res) => {
  res.json({ ok: true, controlLock: controlLock.setEnabled(Boolean(req.body?.enabled)) });
});

// ---- Operation Queue Status ----
app.get('/api/queue/status', requireAuth, (req, res) => {
  res.json(profileManager.getActiveQueue().getStatus());
});

// ---- Multi-Profile Independent Chrome Routes ----
app.get('/api/profiles', requireAuth, async (req, res) => {
  res.json({
    activeProfileId: profileManager.activeProfileId,
    profiles: await profileManager.listProfiles(),
  });
});

app.post('/api/profiles', requireAuth, requireControl, async (req, res) => {
  try {
    const profile = await profileManager.createProfile({
      name: req.body?.name,
      color: req.body?.color || '#10b981',
    });
    res.json({ ok: true, profile, profiles: await profileManager.listProfiles() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/profiles/:id/switch', requireAuth, requireControl, async (req, res) => {
  try {
    if (mediaService.recording) {
      return res.status(400).json({
        error: 'Hãy dừng phiên quay video MP4 hiện tại trước khi chuyển Profile Chrome.',
      });
    }
    const entry = await profileManager.switchProfile(req.params.id);
    const status = await entry.browser.getStatus();
    res.json({
      ok: true,
      activeProfileId: entry.meta.id,
      profiles: await profileManager.listProfiles(),
      status,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/profiles/:id/stop', requireAuth, requireControl, async (req, res) => {
  try {
    await profileManager.stopProfile(req.params.id);
    res.json({
      ok: true,
      activeProfileId: profileManager.activeProfileId,
      profiles: await profileManager.listProfiles(),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/profiles/:id', requireAuth, requireControl, async (req, res) => {
  try {
    await profileManager.deleteProfile(req.params.id);
    res.json({
      ok: true,
      activeProfileId: profileManager.activeProfileId,
      profiles: await profileManager.listProfiles(),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- Chrome Server Quick-Switcher Registry ----
app.get('/api/servers', requireAuth, (req, res) => {
  res.json({ servers: store.state.servers || [], lanIps: getLanAddresses(), port: PORT });
});

app.post('/api/servers', requireAuth, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 40);
  let url = String(req.body?.url || '').trim();
  if (!url) return res.status(400).json({ error: 'Thiếu địa chỉ URL máy chủ' });
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  url = url.replace(/\/+$/, '');
  const item = {
    id: store.genId('srv'),
    name: name || url.replace(/^https?:\/\//, ''),
    url,
    createdAt: new Date().toISOString(),
  };
  store.state.servers = store.state.servers || [];
  store.state.servers.push(item);
  store.saveNow();
  res.json({ ok: true, server: item, servers: store.state.servers });
});

app.delete('/api/servers/:id', requireAuth, (req, res) => {
  store.state.servers = (store.state.servers || []).filter((s) => s.id !== req.params.id);
  store.saveNow();
  res.json({ ok: true, servers: store.state.servers });
});

// ---- Chat Routes ----
app.post('/api/chat', requireAuth, requireControl, async (req, res) => {
  try {
    const reply = await enqueueOp('chat', () =>
      handleChatInput(req.body?.text, { newTab: req.body?.newTab })
    );
    res.json({ ok: true, reply });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/chat', requireAuth, (req, res) => {
  const includeClosedSessions =
    req.query.clearSessions === '1' || Boolean(req.body?.clearSessions);
  const messages = store.clearMessages({ includeClosedSessions });
  broadcast('chatCleared', { messages, sessions: store.state.sessions });
  res.json({ ok: true, messages, sessions: store.state.sessions });
});

app.delete('/api/chat/:id', requireAuth, (req, res) => {
  const ok = store.deleteMessage(req.params.id);
  if (ok) broadcast('chatMessageDeleted', { id: req.params.id });
  res.json({ ok });
});

app.delete('/api/sessions', requireAuth, (req, res) => {
  const sessions = store.clearClosedSessions();
  broadcast('tabsUpdated', { tabs: null, sessions });
  res.json({ ok: true, sessions });
});

// ---- Tabs & Sessions Routes ----
app.get('/api/tabs', requireAuth, async (req, res) => {
  const tabs = await browser.syncTabs();
  res.json({ tabs, sessions: store.state.sessions });
});

app.post('/api/tabs/open', requireAuth, requireControl, async (req, res) => {
  try {
    const result = await enqueueOp('tab:open', () =>
      browser.openUrl(req.body?.url || 'https://www.google.com', {
        newTab: req.body?.newTab ?? true,
      })
    );
    schedulePostActionRoverSnaps();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tabs/:id/activate', requireAuth, requireControl, async (req, res) => {
  try {
    const tabs = await enqueueOp('tab:activate', async () => {
      await browser.cdp.activateTab(req.params.id);
      return browser.syncTabs();
    });
    schedulePostActionRoverSnaps();
    res.json({ ok: true, tabs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tabs/:id/navigate', requireAuth, requireControl, async (req, res) => {
  try {
    const url = browser.normalizeUrl(req.body?.url) || req.body?.url;
    const { info, tabs } = await enqueueOp('tab:navigate', async () => {
      await browser.cdp.activateTab(req.params.id);
      const navInfo = await browser.cdp.navigateTab(req.params.id, url);
      const synced = await browser.syncTabs();
      return { info: navInfo, tabs: synced };
    });
    schedulePostActionRoverSnaps();
    res.json({ ok: true, info, tabs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tabs/:id/reload', requireAuth, requireControl, async (req, res) => {
  try {
    await enqueueOp('tab:reload', () =>
      browser.cdp.reloadTab(req.params.id, Boolean(req.body?.ignoreCache))
    );
    schedulePostActionRoverSnaps();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tabs/:id/history', requireAuth, requireControl, async (req, res) => {
  try {
    const delta = Number(req.body?.delta) || -1;
    await enqueueOp('tab:history', () => browser.cdp.navigateHistory(req.params.id, delta));
    setTimeout(() => browser.syncTabs().catch(() => {}), 800);
    schedulePostActionRoverSnaps();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tabs/:id/scroll', requireAuth, requireControl, async (req, res) => {
  try {
    await enqueueOp('tab:scroll', () =>
      browser.cdp.scrollTab(req.params.id, Number(req.body?.deltaY) || 600)
    );
    schedulePostActionRoverSnaps();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tabs/close-all', requireAuth, requireControl, async (req, res) => {
  try {
    const result = await enqueueOp('tab:closeAll', () => browser.closeAllTabs());
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/tabs/:id', requireAuth, requireControl, async (req, res) => {
  try {
    const result = await enqueueOp('tab:close', () =>
      browser.closeSessionOrTab({ targetId: req.params.id })
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sessions/:id/reopen', requireAuth, requireControl, async (req, res) => {
  try {
    const { session, reused } = await enqueueOp('session:reopen', () =>
      browser.reopenSession(req.params.id)
    );
    const msg = store.addMessage({
      role: 'assistant',
      type: 'session',
      text: reused
        ? `👁️ Đã chuyển sang tab đang mở **[${session.title || session.url}](${session.url})**`
        : `🔄 Đã mở lại phiên **[${session.title || session.url}](${session.url})**`,
      session,
    });
    broadcast('chatMessage', msg);
    res.json({ ok: true, session, reused });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sessions/:id/close', requireAuth, requireControl, async (req, res) => {
  try {
    const result = await enqueueOp('session:close', () =>
      browser.closeSessionOrTab({ sessionId: req.params.id })
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/sessions/:id', requireAuth, (req, res) => {
  store.deleteSession(req.params.id);
  broadcast('tabsUpdated', { tabs: [], sessions: store.state.sessions });
  res.json({ ok: true });
});

// ---- Bookmarks Routes ----
app.post('/api/bookmarks', requireAuth, (req, res) => {
  const url = browser.normalizeUrl(req.body?.url) || req.body?.url;
  if (!url) return res.status(400).json({ error: 'Thiếu URL' });
  const bm = store.addBookmark({ title: req.body?.title, url });
  res.json({ ok: true, bookmark: bm, bookmarks: store.state.bookmarks });
});

app.delete('/api/bookmarks/:id', requireAuth, (req, res) => {
  store.removeBookmark(req.params.id);
  res.json({ ok: true, bookmarks: store.state.bookmarks });
});

// ---- Screenshot, PDF, Video Recording & Timelapse Routes ----
app.post('/api/capture/screenshot', requireAuth, async (req, res) => {
  try {
    const media = await mediaService.captureScreenshot({
      targetId: req.body?.targetId || null,
      mode: req.body?.mode || 'viewport',
      region: req.body?.region || null,
      postToChat: req.body?.postToChat !== false,
    });
    res.json({ ok: true, media });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/browser/input', requireAuth, requireControl, async (req, res) => {
  try {
    await enqueueOp(
      `input:${req.body?.action?.kind || 'event'}`,
      () => browser.dispatchUnifiedInput(req.body?.action),
      { retries: 1, timeoutMs: 8000 }
    );
    schedulePostActionRoverSnaps();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/mission/status', requireAuth, (req, res) => {
  res.json(missionService.getStatus());
});

app.post('/api/mission/start', requireAuth, async (req, res) => {
  try {
    const status = await missionService.startMission(req.body || {});
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/mission/stop', requireAuth, async (req, res) => {
  try {
    const status = await missionService.stopMission({
      discardCurrent: Boolean(req.body?.discardCurrent),
    });
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/system/telemetry', requireAuth, (req, res) => {
  res.json(getSystemTelemetry());
});

app.post('/api/record/region', requireAuth, (req, res) => {
  const normalized = mediaService.normalizeRegion(req.body?.region || null);
  store.state.settings.recordRegion = normalized;
  store.saveNow();
  broadcast('regionUpdated', normalized);
  res.json({ ok: true, region: normalized });
});

app.post('/api/capture/pdf', requireAuth, async (req, res) => {
  try {
    const media = await mediaService.capturePdf({
      targetId: req.body?.targetId || null,
      postToChat: req.body?.postToChat !== false,
    });
    res.json({ ok: true, media });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/record/status', requireAuth, (req, res) => {
  res.json(mediaService.getRecordingStatus());
});

app.post('/api/record/start', requireAuth, async (req, res) => {
  try {
    if (mediaService.recording) {
      return res.status(409).json({
        error: 'Đang có phiên quay video đang chạy',
        alreadyRecording: true,
        status: mediaService.getRecordingStatus(),
      });
    }
    const status = await mediaService.startRecording({
      maxDurationSec: Number(req.body?.maxDurationSec) || 0,
      splitEverySec: Number(req.body?.splitEverySec) || 0,
      fps: req.body?.fps,
      withAudio: req.body?.withAudio,
      region: req.body?.region,
    });
    res.json({ ok: true, status });
  } catch (err) {
    res.status(400).json({ error: err.message, status: mediaService.getRecordingStatus() });
  }
});

app.post('/api/record/stop', requireAuth, async (req, res) => {
  try {
    const media = await mediaService.stopRecording();
    res.json({ ok: true, media, status: mediaService.getRecordingStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message, status: mediaService.getRecordingStatus() });
  }
});

app.post('/api/record/cancel', requireAuth, async (req, res) => {
  try {
    const result = await mediaService.cancelRecording();
    res.json({ ok: true, ...result, status: mediaService.getRecordingStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/timelapse', requireAuth, async (req, res) => {
  try {
    const media = await mediaService.buildTimelapse({
      seriesId: req.body?.seriesId || null,
      fps: Number(req.body?.fps) || 8,
    });
    res.json({ ok: true, media });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---- Schedules Routes ----
app.get('/api/schedules', requireAuth, (req, res) => {
  res.json({ schedules: scheduler.listJobs() });
});

app.post('/api/schedules', requireAuth, (req, res) => {
  try {
    const job = scheduler.createJob(req.body || {});
    res.json({ ok: true, job, schedules: scheduler.listJobs() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/schedules/stop-all', requireAuth, (req, res) => {
  const stopped = scheduler.stopAllJobs();
  res.json({ ok: true, stopped, schedules: scheduler.listJobs() });
});

app.post('/api/schedules/:id/toggle', requireAuth, (req, res) => {
  try {
    const job = scheduler.toggleJob(req.params.id, req.body?.enabled ?? null);
    res.json({ ok: true, job, schedules: scheduler.listJobs() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/schedules/:id/run', requireAuth, async (req, res) => {
  try {
    const media = await scheduler.runJobOnce(req.params.id);
    res.json({ ok: true, media, schedules: scheduler.listJobs() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/schedules/:id', requireAuth, (req, res) => {
  scheduler.deleteJob(req.params.id);
  res.json({ ok: true, schedules: scheduler.listJobs() });
});

// ---- Media & System Routes ----
app.get('/api/media', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  const type = String(req.query.type || 'all').trim();
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
  const media = q || type !== 'all' ? store.searchMedia(q, { type, limit }) : store.state.media;
  res.json({ media, fts5: store.ftsEnabled, storage: store.getStorageStats() });
});

app.get('/api/search', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  res.json({
    query: q,
    fts5: store.ftsEnabled,
    media: store.searchMedia(q, { limit: 50 }),
    sessions: store.searchSessions(q, 30),
    messages: store.searchMessages(q, 30),
  });
});

app.get('/api/system/db', requireAuth, (req, res) => {
  res.json(store.getDbStats());
});

// ---- Studio OCR Indexing & Lossless Video Trim Routes ----
app.get('/api/ocr/status', requireAuth, (_req, res) => {
  res.json(ocrService.getCapabilities());
});

app.get('/api/media/:id/ocr', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  const mediaId = req.params.id;
  const entries = q ? store.searchVideoOcr(mediaId, q, 200) : store.getVideoOcrIndex(mediaId);
  res.json({
    mediaId,
    query: q,
    fts5: store.ftsEnabled,
    capabilities: ocrService.getCapabilities(),
    job: ocrService.getJobStatus(mediaId),
    entries,
  });
});

app.post('/api/media/:id/ocr/index', requireAuth, (req, res) => {
  try {
    const { intervalSec, lang, roi } = req.body || {};
    const job = ocrService.startIndexJob(req.params.id, { intervalSec, lang, roi });
    res.json({ ok: true, job });
  } catch (err) {
    res.status(err.status || 500).json({
      error: err.message || 'Không thể bắt đầu index OCR',
      installCommand: err.installCommand || null,
    });
  }
});

app.post('/api/media/:id/ocr/cancel', requireAuth, (req, res) => {
  const job = ocrService.cancelJob(req.params.id);
  res.json({ ok: true, job });
});

app.delete('/api/media/:id/ocr', requireAuth, (req, res) => {
  store.deleteVideoOcrIndex(req.params.id);
  res.json({ ok: true });
});

app.post('/api/media/:id/trim', requireAuth, async (req, res) => {
  try {
    const { startSec, endSec, title, deleteOriginal } = req.body || {};
    const created = await ocrService.trimVideo(req.params.id, {
      startSec,
      endSec,
      title,
      deleteOriginal: Boolean(deleteOriginal),
    });
    res.json({
      ok: true,
      media: created,
      allMedia: store.state.media,
      storage: store.getStorageStats(),
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Cắt video thất bại' });
  }
});

app.delete('/api/media/:id', requireAuth, (req, res) => {
  const ok = store.deleteMedia(req.params.id);
  res.json({ ok, storage: store.getStorageStats() });
});

app.get('/api/system/status', requireAuth, async (req, res) => {
  res.json({
    status: await browser.getStatus(),
    recording: mediaService.getRecordingStatus(),
    storage: store.getStorageStats(),
  });
});

app.post('/api/system/restart-chrome', requireAuth, async (req, res) => {
  try {
    await browser.restartChrome();
    res.json({ ok: true, status: await browser.getStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings', requireAuth, (req, res) => {
  const body = req.body || {};
  const s = store.state.settings;
  if (body.openInNewTab !== undefined) s.openInNewTab = Boolean(body.openInNewTab);
  if (body.autoSnapOnOpen !== undefined) s.autoSnapOnOpen = Boolean(body.autoSnapOnOpen);
  if (body.defaultFps !== undefined) s.defaultFps = Math.max(5, Math.min(60, Number(body.defaultFps) || 30));
  if (body.videoQuality !== undefined && ['ultra', 'hq', 'standard'].includes(body.videoQuality)) {
    s.videoQuality = body.videoQuality;
  }
  if (body.recordAudio !== undefined) s.recordAudio = Boolean(body.recordAudio);
  if (body.retentionMaxGB !== undefined) s.retentionMaxGB = Math.max(0, Number(body.retentionMaxGB) || 0);
  if (body.retentionMaxDays !== undefined) s.retentionMaxDays = Math.max(0, Number(body.retentionMaxDays) || 0);
  if (body.portalAuthEnabled !== undefined) s.portalAuthEnabled = Boolean(body.portalAuthEnabled);
  if (body.allowNonAdminUsers !== undefined) s.allowNonAdminUsers = Boolean(body.allowNonAdminUsers);
  if (body.authApiBase !== undefined && String(body.authApiBase).trim()) {
    s.authApiBase = portalAuth.normalizeBase(body.authApiBase);
  }

  let newToken = null;
  if (body.newPin !== undefined) {
    const pinStr = String(body.newPin).trim();
    s.pinHash = pinStr ? hashPin(pinStr) : '';
    newToken = s.pinHash ? makeAuthToken(s.pinHash) : '';
  }

  store.saveNow();
  store.enforceRetention();

  res.json({
    ok: true,
    token: newToken,
    settings: {
      ...s,
      portalAuthEnabled: isPortalAuthEnabled(),
      authApiBase: getAuthApiBase(),
      allowNonAdminUsers: getAllowNonAdmin(),
      pinEnabled: Boolean(s.pinHash),
      pinHash: undefined,
    },
  });
});

// Strict 404 for unknown API or media paths (never fall through to SPA HTML)
app.use('/api/*', (req, res) => res.status(404).json({ error: 'API endpoint not found' }));
app.use('/media/*', (req, res) => res.status(404).json({ error: 'Media file not found' }));

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---- Startup & Graceful Shutdown ----
async function start() {
  console.log(`[MyBrowserPortal] Initializing X11 Display & Headed Chrome (Data: ${DATA_DIR})...`);
  await browser.init();
  scheduler.init();

  server.listen(PORT, HOST, () => {
    const ips = getLanAddresses();
    console.log(`[MyBrowserPortal] Listening on http://${HOST}:${PORT}`);
    for (const ip of ips) {
      console.log(`  -> LAN Access: http://${ip}:${PORT}`);
    }
  });
}

async function gracefulStop(sig) {
  console.log(`[MyBrowserPortal] Received ${sig}, shutting down cleanly...`);
  scheduler.shutdown();
  controlLock.shutdown();
  if (mediaService.recording) {
    await mediaService.stopRecording();
  }
  store.saveNow();
  await profileManager.shutdownAll();
  await browser.shutdown();
  process.exit(0);
}

process.on('SIGINT', () => gracefulStop('SIGINT'));
process.on('SIGTERM', () => gracefulStop('SIGTERM'));

start().catch((err) => {
  console.error('[MyBrowserPortal] Fatal startup error:', err);
  process.exit(1);
});

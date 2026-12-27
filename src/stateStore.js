'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

class StateStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.dirs = {
      profile: path.join(dataDir, 'profile'),
      recordings: path.join(dataDir, 'recordings'),
      screenshots: path.join(dataDir, 'screenshots'),
      timelapses: path.join(dataDir, 'timelapses'),
      pdfs: path.join(dataDir, 'pdfs'),
      state: path.join(dataDir, 'state'),
      logs: path.join(dataDir, 'logs'),
    };
    for (const dir of Object.values(this.dirs)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.stateFile = path.join(this.dirs.state, 'portal-state.json');
    this.state = this._load();
    this._saveTimer = null;
  }

  _defaultState() {
    return {
      messages: [
        {
          id: 'welcome-msg',
          role: 'assistant',
          type: 'welcome',
          text: 'Chào mừng đến với **MyBrowser Web Portal**! Gõ bất kỳ **URL** nào (ví dụ `vnexpress.net`, `youtube.com`) để mở trên Chrome có màn hình thật của máy chủ, hoặc dùng lệnh nhanh `/snap`, `/fullsnap`, `/rec 5m`, `/stop`, `/every 1m`, `/tabs`, `/help`.',
          createdAt: new Date().toISOString(),
        },
      ],
      sessions: [],
      bookmarks: [
        { id: 'bm-google', title: 'Google', url: 'https://www.google.com', createdAt: new Date().toISOString() },
        { id: 'bm-youtube', title: 'YouTube', url: 'https://www.youtube.com', createdAt: new Date().toISOString() },
        { id: 'bm-vnexpress', title: 'VnExpress', url: 'https://vnexpress.net', createdAt: new Date().toISOString() },
      ],
      media: [],
      schedules: [],
      profiles: [
        {
          id: 'default',
          name: 'Mặc định (Chính)',
          color: '#3b82f6',
          cdpPort: Number(process.env.CDP_PORT) || 9229,
          profileDir: path.join(this.dataDir, 'profile'),
          isDefault: true,
          createdAt: new Date().toISOString(),
        },
      ],
      activeProfileId: 'default',
      servers: [],
      settings: {
        openInNewTab: true,
        autoSnapOnOpen: true,
        defaultFps: 30,
        videoQuality: 'hq', // 'ultra' (CRF 17) | 'hq' (CRF 19) | 'standard' (CRF 23)
        recordAudio: true,
        recordRegion: null, // null = full 1920x1080, or { x, y, width, height } in X11 screen pixels
        liveViewMode: 'rover',
        retentionMaxGB: 0,
        retentionMaxDays: 0,
        pinHash: '',
      },
    };
  }

  _load() {
    try {
      if (fs.existsSync(this.stateFile)) {
        const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        const def = this._defaultState();
        const mergedSettings = { ...def.settings, ...(raw.settings || {}) };
        // Auto-upgrade legacy default 24fps to 30fps HQ once when videoQuality is introduced
        if (!raw.settings || !raw.settings.videoQuality) {
          mergedSettings.videoQuality = 'hq';
          if (mergedSettings.defaultFps === 24) mergedSettings.defaultFps = 30;
        }
        const profiles = Array.isArray(raw.profiles) && raw.profiles.length > 0
          ? raw.profiles
          : def.profiles;
        return {
          ...def,
          ...raw,
          profiles,
          activeProfileId: raw.activeProfileId || profiles[0].id || 'default',
          servers: Array.isArray(raw.servers) ? raw.servers : [],
          settings: mergedSettings,
        };
      }
    } catch (err) {
      console.error('[StateStore] Failed to load state file, starting fresh:', err.message);
    }
    return this._defaultState();
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    try {
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      console.error('[StateStore] Save error:', err.message);
    }
  }

  scheduleSave(delayMs = 250) {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, delayMs);
  }

  genId(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  }

  extractDomain(urlStr) {
    try {
      const u = new URL(urlStr);
      return u.hostname.replace(/^www\./, '') || 'local';
    } catch {
      return 'browser';
    }
  }

  // ---- Chat Messages ----
  addMessage(msg) {
    const entry = {
      id: msg.id || this.genId('msg'),
      role: msg.role || 'assistant',
      type: msg.type || 'text',
      text: msg.text || '',
      session: msg.session || null,
      media: msg.media || null,
      meta: msg.meta || null,
      createdAt: msg.createdAt || new Date().toISOString(),
    };
    this.state.messages.push(entry);
    if (this.state.messages.length > 500) {
      this.state.messages = this.state.messages.slice(-500);
    }
    this.scheduleSave();
    return entry;
  }

  deleteMessage(msgId) {
    const before = this.state.messages.length;
    this.state.messages = this.state.messages.filter((m) => m.id !== msgId);
    if (this.state.messages.length !== before) {
      this.saveNow();
      return true;
    }
    return false;
  }

  clearMessages({ includeClosedSessions = false } = {}) {
    this.state.messages = this._defaultState().messages;
    if (includeClosedSessions) {
      this.state.sessions = this.state.sessions.filter((s) => s.status === 'open');
    }
    this.saveNow();
    return this.state.messages;
  }

  clearClosedSessions() {
    this.state.sessions = this.state.sessions.filter((s) => s.status === 'open');
    this.saveNow();
    return this.state.sessions;
  }

  // ---- Sessions (URL visit & tab lifecycle history) ----
  upsertSession({ url, title, targetId, status = 'open', thumbnail = null, favicon = null }) {
    const now = new Date().toISOString();
    const domain = this.extractDomain(url);
    let existing = null;
    if (targetId) {
      existing = this.state.sessions.find((s) => s.targetId === targetId);
    }
    if (!existing && url) {
      existing = this.state.sessions.find((s) => s.url === url);
    }
    if (existing) {
      if (url) existing.url = url;
      if (url) existing.domain = domain;
      if (title) existing.title = title;
      if (targetId !== undefined) existing.targetId = targetId;
      if (status) existing.status = status;
      if (thumbnail) existing.thumbnail = thumbnail;
      if (favicon) existing.favicon = favicon;
      existing.lastUpdatedAt = now;
      if (status === 'open') {
        existing.lastOpenedAt = now;
      } else if (status === 'closed') {
        existing.closedAt = now;
        existing.targetId = null;
      }
      this.scheduleSave();
      return existing;
    }

    const session = {
      id: this.genId('ses'),
      url,
      domain,
      title: title || url,
      targetId: targetId || null,
      status,
      thumbnail,
      favicon,
      visitCount: 1,
      createdAt: now,
      lastOpenedAt: now,
      lastUpdatedAt: now,
      closedAt: null,
    };
    this.state.sessions.unshift(session);
    if (this.state.sessions.length > 300) {
      this.state.sessions = this.state.sessions.slice(0, 300);
    }
    this.scheduleSave();
    return session;
  }

  syncOpenTabs(tabs) {
    const openMap = new Map(tabs.map((t) => [t.id, t]));
    const now = new Date().toISOString();

    for (const ses of this.state.sessions) {
      if (ses.targetId && openMap.has(ses.targetId)) {
        const t = openMap.get(ses.targetId);
        ses.status = 'open';
        if (t.url && t.url !== 'about:blank') {
          ses.url = t.url;
          ses.domain = this.extractDomain(t.url);
        }
        if (t.title) ses.title = t.title;
        if (t.faviconUrl) ses.favicon = t.faviconUrl;
      } else if (ses.status === 'open') {
        ses.status = 'closed';
        ses.targetId = null;
        ses.closedAt = ses.closedAt || now;
      }
    }

    // Add newly opened tabs (e.g. opened by clicking links inside Live View)
    for (const t of tabs) {
      if (!t.url || t.url === 'about:blank' || t.url.startsWith('chrome://newtab')) continue;
      const tracked = this.state.sessions.find((s) => s.targetId === t.id);
      if (!tracked) {
        this.upsertSession({
          url: t.url,
          title: t.title || t.url,
          targetId: t.id,
          status: 'open',
          favicon: t.faviconUrl || null,
        });
      }
    }

    this.scheduleSave(1000);
    return this.state.sessions;
  }

  deleteSession(sessionId) {
    this.state.sessions = this.state.sessions.filter((s) => s.id !== sessionId);
    this.scheduleSave();
  }

  // ---- Bookmarks ----
  addBookmark({ title, url }) {
    const existing = this.state.bookmarks.find((b) => b.url === url);
    if (existing) {
      existing.title = title || existing.title;
      this.scheduleSave();
      return existing;
    }
    const bm = {
      id: this.genId('bm'),
      title: title || this.extractDomain(url),
      url,
      createdAt: new Date().toISOString(),
    };
    this.state.bookmarks.unshift(bm);
    this.scheduleSave();
    return bm;
  }

  removeBookmark(id) {
    this.state.bookmarks = this.state.bookmarks.filter((b) => b.id !== id);
    this.scheduleSave();
  }

  // ---- Media Index ----
  addMedia(item) {
    const entry = {
      id: item.id || this.genId('med'),
      type: item.type, // 'video' | 'screenshot' | 'timelapse' | 'pdf'
      filename: item.filename,
      relPath: item.relPath, // e.g. 'recordings/rec_2026...mp4'
      thumbRelPath: item.thumbRelPath || null,
      sizeBytes: item.sizeBytes || 0,
      durationSec: item.durationSec || null,
      width: item.width || 1920,
      height: item.height || 1080,
      url: item.url || '',
      domain: item.domain || this.extractDomain(item.url || ''),
      title: item.title || item.filename,
      seriesId: item.seriesId || null,
      captureMode: item.captureMode || null,
      withAudio: Boolean(item.withAudio),
      createdAt: item.createdAt || new Date().toISOString(),
    };
    this.state.media.unshift(entry);
    this.scheduleSave();
    this.enforceRetention();
    return entry;
  }

  deleteMedia(mediaId) {
    const idx = this.state.media.findIndex((m) => m.id === mediaId);
    if (idx === -1) return false;
    const item = this.state.media[idx];
    this.state.media.splice(idx, 1);
    try {
      const abs = path.join(this.dataDir, item.relPath);
      if (abs.startsWith(this.dataDir) && fs.existsSync(abs)) fs.unlinkSync(abs);
      if (item.thumbRelPath) {
        const thumbAbs = path.join(this.dataDir, item.thumbRelPath);
        if (thumbAbs.startsWith(this.dataDir) && fs.existsSync(thumbAbs)) fs.unlinkSync(thumbAbs);
      }
    } catch (err) {
      console.warn('[StateStore] Failed unlinking media file:', err.message);
    }
    this.saveNow();
    return true;
  }

  enforceRetention() {
    const { retentionMaxDays, retentionMaxGB } = this.state.settings;
    let changed = false;

    if (retentionMaxDays > 0) {
      const cutoff = Date.now() - retentionMaxDays * 86400 * 1000;
      const expired = this.state.media.filter((m) => new Date(m.createdAt).getTime() < cutoff);
      for (const m of expired) {
        this.deleteMedia(m.id);
        changed = true;
      }
    }

    if (retentionMaxGB > 0) {
      const maxBytes = retentionMaxGB * 1024 * 1024 * 1024;
      let total = this.state.media.reduce((acc, m) => acc + (m.sizeBytes || 0), 0);
      // Remove oldest items first
      while (total > maxBytes && this.state.media.length > 1) {
        const oldest = this.state.media[this.state.media.length - 1];
        total -= oldest.sizeBytes || 0;
        this.deleteMedia(oldest.id);
        changed = true;
      }
    }

    if (changed) this.scheduleSave();
  }

  getStorageStats() {
    let mediaBytes = 0;
    const counts = { video: 0, screenshot: 0, timelapse: 0, pdf: 0 };
    for (const m of this.state.media) {
      mediaBytes += m.sizeBytes || 0;
      if (counts[m.type] !== undefined) counts[m.type] += 1;
    }

    let diskTotalBytes = 0;
    let diskAvailBytes = 0;
    let diskUsedBytes = 0;
    try {
      const out = execFileSync('df', ['-B1', this.dataDir], { encoding: 'utf8' });
      const lines = out.trim().split('\n');
      if (lines.length >= 2) {
        const parts = lines[lines.length - 1].trim().split(/\s+/);
        diskTotalBytes = Number(parts[1]) || 0;
        diskUsedBytes = Number(parts[2]) || 0;
        diskAvailBytes = Number(parts[3]) || 0;
      }
    } catch {
      // ignore
    }

    return {
      dataDir: this.dataDir,
      mediaBytes,
      totalItems: this.state.media.length,
      counts,
      diskTotalBytes,
      diskUsedBytes,
      diskAvailBytes,
    };
  }
}

module.exports = { StateStore };

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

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

    this.legacyJsonFile = path.join(this.dirs.state, 'portal-state.json');
    this.dbFile = path.join(this.dirs.state, 'portal.db');
    this.db = new DatabaseSync(this.dbFile);
    this.ftsEnabled = false;
    this._saveTimer = null;

    this._initSchema();
    this._migrateLegacyJsonIfNeeded();
    this.state = this._loadFromDb();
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
        recordRegion: null,
        liveViewMode: 'rover',
        retentionMaxGB: 0,
        retentionMaxDays: 0,
        pinHash: '',
      },
    };
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL,
        type TEXT NOT NULL,
        text TEXT NOT NULL,
        session_json TEXT,
        media_json TEXT,
        meta_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        url TEXT NOT NULL,
        domain TEXT,
        title TEXT,
        target_id TEXT,
        status TEXT NOT NULL,
        thumbnail TEXT,
        favicon TEXT,
        visit_count INTEGER DEFAULT 1,
        created_at TEXT,
        last_opened_at TEXT,
        last_updated_at TEXT,
        closed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS bookmarks (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        title TEXT,
        url TEXT NOT NULL,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS media (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        type TEXT NOT NULL,
        filename TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        thumb_rel_path TEXT,
        size_bytes INTEGER DEFAULT 0,
        duration_sec REAL,
        width INTEGER DEFAULT 1920,
        height INTEGER DEFAULT 1080,
        url TEXT,
        domain TEXT,
        title TEXT,
        series_id TEXT,
        capture_mode TEXT,
        with_audio INTEGER DEFAULT 0,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS schedules (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS profiles (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS servers (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        data_json TEXT NOT NULL,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS video_ocr_index (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        media_id TEXT NOT NULL,
        time_sec REAL NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_media_type ON media(type);
      CREATE INDEX IF NOT EXISTS idx_media_created ON media(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
      CREATE INDEX IF NOT EXISTS idx_sessions_url ON sessions(url);
      CREATE INDEX IF NOT EXISTS idx_ocr_media_time ON video_ocr_index(media_id, time_sec);
    `);

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS media_fts USING fts5(
          id UNINDEXED,
          title,
          filename,
          domain,
          url,
          type,
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
          id UNINDEXED,
          title,
          domain,
          url,
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          id UNINDEXED,
          text,
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS video_ocr_fts USING fts5(
          media_id UNINDEXED,
          time_sec UNINDEXED,
          text,
          tokenize='unicode61 remove_diacritics 2'
        );
      `);
      this.ftsEnabled = true;
    } catch (err) {
      console.warn('[StateStore] FTS5 unavailable, falling back to LIKE search:', err.message);
      this.ftsEnabled = false;
    }
  }

  _hasAnyDbData() {
    const kvRow = this.db.prepare('SELECT COUNT(*) AS c FROM kv').get();
    const medRow = this.db.prepare('SELECT COUNT(*) AS c FROM media').get();
    const msgRow = this.db.prepare('SELECT COUNT(*) AS c FROM messages').get();
    return (kvRow?.c || 0) > 0 || (medRow?.c || 0) > 0 || (msgRow?.c || 0) > 0;
  }

  _migrateLegacyJsonIfNeeded() {
    if (this._hasAnyDbData()) return;
    const def = this._defaultState();
    let loaded = def;

    if (fs.existsSync(this.legacyJsonFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.legacyJsonFile, 'utf8'));
        const mergedSettings = { ...def.settings, ...(raw.settings || {}) };
        if (!raw.settings || !raw.settings.videoQuality) {
          mergedSettings.videoQuality = 'hq';
          if (mergedSettings.defaultFps === 24) mergedSettings.defaultFps = 30;
        }
        const profiles =
          Array.isArray(raw.profiles) && raw.profiles.length > 0 ? raw.profiles : def.profiles;
        loaded = {
          ...def,
          ...raw,
          profiles,
          activeProfileId: raw.activeProfileId || profiles[0].id || 'default',
          servers: Array.isArray(raw.servers) ? raw.servers : [],
          settings: mergedSettings,
        };
        const backupFile = `${this.legacyJsonFile}.bak`;
        if (!fs.existsSync(backupFile)) {
          fs.copyFileSync(this.legacyJsonFile, backupFile);
        }
        console.log(
          `[StateStore] Migrated legacy portal-state.json -> SQLite portal.db (${loaded.media.length} media, ${loaded.sessions.length} sessions, ${loaded.messages.length} messages)`
        );
      } catch (err) {
        console.error('[StateStore] Legacy JSON migration warning:', err.message);
      }
    }

    this.state = loaded;
    this._flushStateToDb();
  }

  _loadFromDb() {
    const def = this._defaultState();
    const getKv = (k, fallback) => {
      const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(k);
      if (!row) return fallback;
      try {
        return JSON.parse(row.value);
      } catch {
        return fallback;
      }
    };

    const settings = { ...def.settings, ...(getKv('settings', {}) || {}) };
    const activeProfileId = getKv('activeProfileId', 'default') || 'default';

    const messages = this.db
      .prepare('SELECT * FROM messages ORDER BY seq ASC')
      .all()
      .map((r) => ({
        id: r.id,
        role: r.role,
        type: r.type,
        text: r.text,
        session: r.session_json ? JSON.parse(r.session_json) : null,
        media: r.media_json ? JSON.parse(r.media_json) : null,
        meta: r.meta_json ? JSON.parse(r.meta_json) : null,
        createdAt: r.created_at,
      }));

    const sessions = this.db
      .prepare('SELECT * FROM sessions ORDER BY seq ASC')
      .all()
      .map((r) => ({
        id: r.id,
        url: r.url,
        domain: r.domain || this.extractDomain(r.url),
        title: r.title || r.url,
        targetId: r.target_id || null,
        status: r.status,
        thumbnail: r.thumbnail || null,
        favicon: r.favicon || null,
        visitCount: r.visit_count || 1,
        createdAt: r.created_at,
        lastOpenedAt: r.last_opened_at,
        lastUpdatedAt: r.last_updated_at,
        closedAt: r.closed_at || null,
      }));

    const bookmarks = this.db
      .prepare('SELECT * FROM bookmarks ORDER BY seq ASC')
      .all()
      .map((r) => ({
        id: r.id,
        title: r.title,
        url: r.url,
        createdAt: r.created_at,
      }));

    const media = this.db
      .prepare('SELECT * FROM media ORDER BY seq ASC')
      .all()
      .map((r) => ({
        id: r.id,
        type: r.type,
        filename: r.filename,
        relPath: r.rel_path,
        thumbRelPath: r.thumb_rel_path || null,
        sizeBytes: Number(r.size_bytes) || 0,
        durationSec: r.duration_sec !== null && r.duration_sec !== undefined ? Number(r.duration_sec) : null,
        width: r.width || 1920,
        height: r.height || 1080,
        url: r.url || '',
        domain: r.domain || this.extractDomain(r.url || ''),
        title: r.title || r.filename,
        seriesId: r.series_id || null,
        captureMode: r.capture_mode || null,
        withAudio: Boolean(r.with_audio),
        createdAt: r.created_at,
      }));

    const schedules = this.db
      .prepare('SELECT data_json FROM schedules ORDER BY seq ASC')
      .all()
      .map((r) => JSON.parse(r.data_json));

    const profilesRows = this.db
      .prepare('SELECT data_json FROM profiles ORDER BY seq ASC')
      .all()
      .map((r) => JSON.parse(r.data_json));
    const profiles = profilesRows.length > 0 ? profilesRows : def.profiles;

    const servers = this.db
      .prepare('SELECT data_json FROM servers ORDER BY seq ASC')
      .all()
      .map((r) => JSON.parse(r.data_json));

    return {
      messages: messages.length > 0 ? messages : def.messages,
      sessions,
      bookmarks,
      media,
      schedules,
      profiles,
      activeProfileId,
      servers,
      settings,
    };
  }

  _flushStateToDb() {
    if (!this.state) return;
    const s = this.state;
    const now = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const upsertKv = this.db.prepare(
        'INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      );
      upsertKv.run('settings', JSON.stringify(s.settings || {}));
      upsertKv.run('activeProfileId', JSON.stringify(s.activeProfileId || 'default'));

      // Messages + FTS5
      this.db.exec('DELETE FROM messages');
      const insMsg = this.db.prepare(
        'INSERT INTO messages(id, role, type, text, session_json, media_json, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      );
      if (this.ftsEnabled) this.db.exec('DELETE FROM messages_fts');
      const insMsgFts = this.ftsEnabled
        ? this.db.prepare('INSERT INTO messages_fts(id, text) VALUES (?, ?)')
        : null;
      for (const m of s.messages || []) {
        insMsg.run(
          m.id,
          m.role || 'assistant',
          m.type || 'text',
          m.text || '',
          m.session ? JSON.stringify(m.session) : null,
          m.media ? JSON.stringify(m.media) : null,
          m.meta ? JSON.stringify(m.meta) : null,
          m.createdAt || now
        );
        if (insMsgFts) insMsgFts.run(m.id, m.text || '');
      }

      // Sessions + FTS5
      this.db.exec('DELETE FROM sessions');
      const insSes = this.db.prepare(
        'INSERT INTO sessions(id, url, domain, title, target_id, status, thumbnail, favicon, visit_count, created_at, last_opened_at, last_updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      if (this.ftsEnabled) this.db.exec('DELETE FROM sessions_fts');
      const insSesFts = this.ftsEnabled
        ? this.db.prepare('INSERT INTO sessions_fts(id, title, domain, url) VALUES (?, ?, ?, ?)')
        : null;
      for (const x of s.sessions || []) {
        insSes.run(
          x.id,
          x.url || '',
          x.domain || '',
          x.title || '',
          x.targetId || null,
          x.status || 'closed',
          x.thumbnail || null,
          x.favicon || null,
          x.visitCount || 1,
          x.createdAt || now,
          x.lastOpenedAt || now,
          x.lastUpdatedAt || now,
          x.closedAt || null
        );
        if (insSesFts) insSesFts.run(x.id, x.title || '', x.domain || '', x.url || '');
      }

      // Bookmarks
      this.db.exec('DELETE FROM bookmarks');
      const insBm = this.db.prepare(
        'INSERT INTO bookmarks(id, title, url, created_at) VALUES (?, ?, ?, ?)'
      );
      for (const b of s.bookmarks || []) {
        insBm.run(b.id, b.title || '', b.url || '', b.createdAt || now);
      }

      // Media + FTS5
      this.db.exec('DELETE FROM media');
      const insMed = this.db.prepare(
        'INSERT INTO media(id, type, filename, rel_path, thumb_rel_path, size_bytes, duration_sec, width, height, url, domain, title, series_id, capture_mode, with_audio, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      if (this.ftsEnabled) this.db.exec('DELETE FROM media_fts');
      const insMedFts = this.ftsEnabled
        ? this.db.prepare('INSERT INTO media_fts(id, title, filename, domain, url, type) VALUES (?, ?, ?, ?, ?, ?)')
        : null;
      for (const m of s.media || []) {
        insMed.run(
          m.id,
          m.type || 'screenshot',
          m.filename || '',
          m.relPath || '',
          m.thumbRelPath || null,
          Number(m.sizeBytes) || 0,
          m.durationSec !== null && m.durationSec !== undefined ? Number(m.durationSec) : null,
          m.width || 1920,
          m.height || 1080,
          m.url || '',
          m.domain || '',
          m.title || '',
          m.seriesId || null,
          m.captureMode || null,
          m.withAudio ? 1 : 0,
          m.createdAt || now
        );
        if (insMedFts) {
          insMedFts.run(m.id, m.title || '', m.filename || '', m.domain || '', m.url || '', m.type || '');
        }
      }

      // Schedules, Profiles, Servers
      this.db.exec('DELETE FROM schedules');
      const insSched = this.db.prepare('INSERT INTO schedules(id, data_json, created_at) VALUES (?, ?, ?)');
      for (const j of s.schedules || []) {
        insSched.run(j.id, JSON.stringify(j), j.createdAt || now);
      }

      this.db.exec('DELETE FROM profiles');
      const insProf = this.db.prepare('INSERT INTO profiles(id, data_json, created_at) VALUES (?, ?, ?)');
      for (const p of s.profiles || []) {
        insProf.run(p.id, JSON.stringify(p), p.createdAt || now);
      }

      this.db.exec('DELETE FROM servers');
      const insSrv = this.db.prepare('INSERT INTO servers(id, data_json, created_at) VALUES (?, ?, ?)');
      for (const sv of s.servers || []) {
        insSrv.run(sv.id, JSON.stringify(sv), sv.createdAt || now);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      console.error('[StateStore] SQLite save error:', err.message);
    }
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._flushStateToDb();
  }

  scheduleSave(delayMs = 200) {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, delayMs);
  }

  // ---- SQLite FTS5 Full-Text Search (Vietnamese Diacritic-Insensitive) ----
  _toFtsQuery(raw) {
    const tokens = String(raw || '')
      .trim()
      .split(/\s+/)
      .map((t) => t.replace(/["'*:()^\\-]/g, '').trim())
      .filter((t) => t.length > 0);
    if (tokens.length === 0) return '';
    return tokens.map((t) => `"${t}"*`).join(' AND ');
  }

  searchMedia(query, { type = 'all', limit = 200 } = {}) {
    const q = String(query || '').trim();
    if (!q) {
      return this.state.media
        .filter((m) => type === 'all' || m.type === type)
        .slice(0, limit);
    }

    if (this.ftsEnabled) {
      const ftsQ = this._toFtsQuery(q);
      if (ftsQ) {
        try {
          const rows = this.db
            .prepare(
              'SELECT id FROM media_fts WHERE media_fts MATCH ? ORDER BY rank LIMIT ?'
            )
            .all(ftsQ, limit);
          const idSet = new Set(rows.map((r) => r.id));
          return this.state.media
            .filter((m) => idSet.has(m.id) && (type === 'all' || m.type === type))
            .slice(0, limit);
        } catch {
          // fallback below
        }
      }
    }

    const low = q.toLowerCase();
    return this.state.media
      .filter((m) => {
        if (type !== 'all' && m.type !== type) return false;
        return `${m.title} ${m.domain} ${m.url} ${m.filename}`.toLowerCase().includes(low);
      })
      .slice(0, limit);
  }

  searchSessions(query, limit = 50) {
    const q = String(query || '').trim();
    if (!q) return this.state.sessions.slice(0, limit);
    if (this.ftsEnabled) {
      const ftsQ = this._toFtsQuery(q);
      if (ftsQ) {
        try {
          const rows = this.db
            .prepare('SELECT id FROM sessions_fts WHERE sessions_fts MATCH ? ORDER BY rank LIMIT ?')
            .all(ftsQ, limit);
          const idSet = new Set(rows.map((r) => r.id));
          return this.state.sessions.filter((s) => idSet.has(s.id)).slice(0, limit);
        } catch {}
      }
    }
    const low = q.toLowerCase();
    return this.state.sessions
      .filter((s) => `${s.title} ${s.domain} ${s.url}`.toLowerCase().includes(low))
      .slice(0, limit);
  }

  searchMessages(query, limit = 50) {
    const q = String(query || '').trim();
    if (!q) return this.state.messages.slice(-limit);
    if (this.ftsEnabled) {
      const ftsQ = this._toFtsQuery(q);
      if (ftsQ) {
        try {
          const rows = this.db
            .prepare('SELECT id FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rank LIMIT ?')
            .all(ftsQ, limit);
          const idSet = new Set(rows.map((r) => r.id));
          return this.state.messages.filter((m) => idSet.has(m.id)).slice(0, limit);
        } catch {}
      }
    }
    const low = q.toLowerCase();
    return this.state.messages.filter((m) => String(m.text || '').toLowerCase().includes(low)).slice(0, limit);
  }

  getDbStats() {
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(this.dbFile).size;
      const wal = `${this.dbFile}-wal`;
      if (fs.existsSync(wal)) sizeBytes += fs.statSync(wal).size;
    } catch {}
    const version = this.db.prepare('SELECT sqlite_version() AS v').get()?.v || 'unknown';
    return {
      engine: 'sqlite',
      version,
      fts5: this.ftsEnabled,
      journalMode: this.db.prepare('PRAGMA journal_mode').get()?.journal_mode || 'wal',
      dbFile: this.dbFile,
      sizeBytes,
      counts: {
        media: this.state.media.length,
        sessions: this.state.sessions.length,
        messages: this.state.messages.length,
        bookmarks: this.state.bookmarks.length,
        schedules: this.state.schedules.length,
        profiles: this.state.profiles.length,
      },
    };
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

  // ---- Sessions ----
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
      type: item.type,
      filename: item.filename,
      relPath: item.relPath,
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
    this.deleteVideoOcrIndex(mediaId);
    this.saveNow();
    return true;
  }

  // ---- Per-Video OCR Index (SQLite + FTS5) ----
  replaceVideoOcrIndex(mediaId, entries = []) {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM video_ocr_index WHERE media_id = ?').run(mediaId);
      if (this.ftsEnabled) {
        this.db.prepare('DELETE FROM video_ocr_fts WHERE media_id = ?').run(mediaId);
      }
      const ins = this.db.prepare(
        'INSERT INTO video_ocr_index (media_id, time_sec, text, created_at) VALUES (?, ?, ?, ?)'
      );
      const insFts = this.ftsEnabled
        ? this.db.prepare('INSERT INTO video_ocr_fts (media_id, time_sec, text) VALUES (?, ?, ?)')
        : null;
      for (const e of entries) {
        const t = Number(e.timeSec) || 0;
        const txt = String(e.text || '').trim();
        if (!txt) continue;
        ins.run(mediaId, t, txt, now);
        if (insFts) insFts.run(mediaId, t, txt);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
    return this.getVideoOcrIndex(mediaId);
  }

  getVideoOcrIndex(mediaId) {
    return this.db
      .prepare('SELECT time_sec AS timeSec, text, created_at AS createdAt FROM video_ocr_index WHERE media_id = ? ORDER BY time_sec ASC')
      .all(mediaId);
  }

  searchVideoOcr(mediaId, query, limit = 120) {
    const q = String(query || '').trim();
    if (!q) return this.getVideoOcrIndex(mediaId).slice(0, limit);

    if (this.ftsEnabled) {
      const ftsQ = this._toFtsQuery(q);
      if (ftsQ) {
        try {
          return this.db
            .prepare(
              `SELECT time_sec AS timeSec, text
               FROM video_ocr_fts
               WHERE media_id = ? AND video_ocr_fts MATCH ?
               ORDER BY time_sec ASC
               LIMIT ?`
            )
            .all(mediaId, ftsQ, limit);
        } catch {}
      }
    }

    const like = `%${q}%`;
    return this.db
      .prepare(
        `SELECT time_sec AS timeSec, text
         FROM video_ocr_index
         WHERE media_id = ? AND text LIKE ?
         ORDER BY time_sec ASC
         LIMIT ?`
      )
      .all(mediaId, like, limit);
  }

  deleteVideoOcrIndex(mediaId) {
    try {
      this.db.prepare('DELETE FROM video_ocr_index WHERE media_id = ?').run(mediaId);
      if (this.ftsEnabled) {
        this.db.prepare('DELETE FROM video_ocr_fts WHERE media_id = ?').run(mediaId);
      }
    } catch {}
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
    } catch {}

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

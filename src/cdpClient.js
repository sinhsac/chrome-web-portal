'use strict';

const EventEmitter = require('events');
const WebSocket = require('ws');

class TabCDPConnection extends EventEmitter {
  constructor(wsUrl, targetId) {
    super();
    this.wsUrl = wsUrl;
    this.targetId = targetId;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.connected = false;
    this._connectPromise = null;
    this._pingTimer = null;
    this._awaitingPong = false;
    this.lastUsedAt = Date.now();
  }

  isOpen() {
    return Boolean(this.connected && this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  connect(timeoutMs = 6000) {
    if (this.isOpen()) {
      this.lastUsedAt = Date.now();
      return Promise.resolve(this);
    }
    if (this._connectPromise) {
      return this._connectPromise;
    }

    this._connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.wsUrl, {
        maxPayload: 100 * 1024 * 1024,
        handshakeTimeout: timeoutMs,
      });
      this.ws = ws;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this._connectPromise = null;
          try {
            ws.terminate();
          } catch {}
          reject(new Error(`CDP WS connect timeout for target ${this.targetId}`));
        }
      }, timeoutMs);

      ws.once('open', () => {
        clearTimeout(timer);
        this.connected = true;
        this.lastUsedAt = Date.now();
        this._awaitingPong = false;
        this._startKeepalive();
        if (!settled) {
          settled = true;
          this._connectPromise = null;
          resolve(this);
        }
      });

      ws.on('pong', () => {
        this._awaitingPong = false;
      });

      ws.on('message', (raw) => {
        this.lastUsedAt = Date.now();
        this._awaitingPong = false;
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.id) {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              clearTimeout(p.timer);
              if (msg.error) {
                p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
              } else {
                p.resolve(msg.result);
              }
            }
          } else if (msg.method) {
            this.emit('cdpEvent', msg.method, msg.params || {});
            this.emit(msg.method, msg.params || {});
          }
        } catch {
          // ignore malformed msg
        }
      });

      ws.on('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          this._connectPromise = null;
          reject(err);
        }
      });

      ws.once('close', () => {
        clearTimeout(timer);
        this._stopKeepalive();
        this.connected = false;
        this._connectPromise = null;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP connection closed'));
        }
        this.pending.clear();
        if (!settled) {
          settled = true;
          reject(new Error('CDP connection closed during handshake'));
        }
        this.emit('closed');
      });
    });

    return this._connectPromise;
  }

  _startKeepalive() {
    this._stopKeepalive();
    this._pingTimer = setInterval(() => {
      if (!this.isOpen()) {
        this._stopKeepalive();
        return;
      }
      if (this._awaitingPong) {
        // Stale half-open socket detected — terminate so pool can cleanly reconnect
        try {
          this.ws.terminate();
        } catch {}
        return;
      }
      try {
        this._awaitingPong = true;
        this.ws.ping();
      } catch {
        // ignore
      }
    }, 15000);
  }

  _stopKeepalive() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    this._awaitingPong = false;
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.isOpen()) {
      return Promise.reject(new Error('CDP WebSocket not open'));
    }
    this.lastUsedAt = Date.now();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout calling ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  close() {
    this._stopKeepalive();
    this._connectPromise = null;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.connected = false;
  }
}

class CDPClient extends EventEmitter {
  constructor({ host = '127.0.0.1', port = 9229 } = {}) {
    super();
    this.preferredHost = host;
    this.port = port;
    // Dual-stack candidates prevent connection loss if Chrome binds IPv6 [::1] or IPv4 127.0.0.1
    this.hosts = Array.from(new Set([host, '127.0.0.1', '[::1]']));
    this.activeHost = host;

    this.activeTargetId = null;
    this.pool = new Map(); // targetId -> TabCDPConnection (persistent warm connections)
    this.screencastConn = null;
    this.screencastTargetId = null;
    this.screencastWanted = false;
    this._screencastRetryTimer = null;
    this._screencastBackoffMs = 800;
    this.recordingLockTargetId = null; // Holds Focus Emulation & freezes background tabs during MP4 recording!

    this.recentlyClosed = new Map(); // targetId -> expireTimestampMs
    this.tabStates = new Map(); // targetId -> { loadState, hung, crashed, errorText, lastResponsiveAt }
    this.stats = {
      connected: false,
      reconnects: 0,
      retries: 0,
      lastOkAt: null,
      lastError: null,
    };
  }

  get baseUrl() {
    return `http://${this.activeHost}:${this.port}`;
  }

  async _fetchJson(pathname, method = 'GET', timeoutMs = 4000) {
    const orderedHosts = [
      this.activeHost,
      ...this.hosts.filter((h) => h !== this.activeHost),
    ];
    let lastErr = null;

    // 2 passes across dual-stack loopback with brief jitter for transient ECONNRESET resilience
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const h of orderedHosts) {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(`http://${h}:${this.port}${pathname}`, {
            method,
            signal: controller.signal,
          });
          const text = await res.text();
          if (this.activeHost !== h) {
            this.activeHost = h;
          }
          this._markHealthy();
          try {
            return JSON.parse(text);
          } catch {
            return text;
          }
        } catch (err) {
          lastErr = err;
        } finally {
          clearTimeout(t);
        }
      }
      if (attempt === 0) {
        this.stats.retries += 1;
        await new Promise((r) => setTimeout(r, 140));
      }
    }

    this.stats.connected = false;
    this.stats.lastError = lastErr ? lastErr.message : 'CDP HTTP unreachable';
    throw lastErr || new Error('CDP HTTP unreachable');
  }

  _markHealthy() {
    this.stats.connected = true;
    this.stats.lastOkAt = new Date().toISOString();
    this.stats.lastError = null;
  }

  async isReady() {
    try {
      const v = await this._fetchJson('/json/version', 'GET', 2000);
      return Boolean(v && v.webSocketDebuggerUrl);
    } catch {
      return false;
    }
  }

  async getVersion() {
    return this._fetchJson('/json/version', 'GET', 3000);
  }

  getHealth() {
    let openSockets = 0;
    for (const c of this.pool.values()) {
      if (c.isOpen()) openSockets++;
    }
    let loadingTabs = 0;
    let hungTabs = 0;
    let errorTabs = 0;
    for (const st of this.tabStates.values()) {
      if (st.loadState === 'loading') loadingTabs++;
      if (st.hung) hungTabs++;
      if (st.crashed || st.loadState === 'error') errorTabs++;
    }
    return {
      connected: this.stats.connected,
      host: `${this.activeHost}:${this.port}`,
      pooledSockets: openSockets,
      recordingLocked: Boolean(this.recordingLockTargetId),
      loadingTabs,
      hungTabs,
      errorTabs,
      reconnects: this.stats.reconnects,
      retries: this.stats.retries,
      lastOkAt: this.stats.lastOkAt,
      lastError: this.stats.lastError,
    };
  }

  _ensureTabState(targetId) {
    let st = this.tabStates.get(targetId);
    if (!st) {
      st = {
        loadState: 'complete',
        hung: false,
        crashed: false,
        errorText: null,
        lastResponsiveAt: Date.now(),
      };
      this.tabStates.set(targetId, st);
    }
    return st;
  }

  _bindPageHealthEvents(conn, targetId) {
    if (conn._healthEventsBound) return;
    conn._healthEventsBound = true;

    conn.on('Page.frameStartedLoading', () => {
      const st = this._ensureTabState(targetId);
      st.loadState = 'loading';
      st.errorText = null;
      this.emit('tabStateChanged', targetId, st);
    });

    conn.on('Page.domContentEventFired', () => {
      const st = this._ensureTabState(targetId);
      if (st.loadState !== 'complete') {
        st.loadState = 'interactive';
      }
      st.hung = false;
      st.lastResponsiveAt = Date.now();
      this.emit('tabStateChanged', targetId, st);
    });

    conn.on('Page.loadEventFired', () => {
      const st = this._ensureTabState(targetId);
      st.loadState = 'complete';
      st.hung = false;
      st.crashed = false;
      st.lastResponsiveAt = Date.now();
      this.emit('tabStateChanged', targetId, st);
    });

    conn.on('Page.frameNavigated', (params) => {
      const url = String(params?.frame?.url || '');
      if (params?.frame?.parentId) return; // main frame only
      const st = this._ensureTabState(targetId);
      if (url.startsWith('chrome-error://')) {
        st.loadState = 'error';
        st.errorText = 'Lỗi kết nối / không tải được trang';
      } else {
        st.errorText = null;
      }
      this.emit('tabStateChanged', targetId, st);
    });

    conn.on('Inspector.targetCrashed', () => {
      const st = this._ensureTabState(targetId);
      st.crashed = true;
      st.hung = false;
      st.loadState = 'error';
      st.errorText = 'Tab bị sập (Renderer Crashed)';
      this.emit('tabStateChanged', targetId, st);
    });
  }

  async probeTabHealth(targetId = null, timeoutMs = 1500) {
    const pages = await this.listPages();
    const page = targetId
      ? pages.find((p) => p.id === targetId)
      : pages.find((p) => p.active) || pages[0];
    if (!page) return null;

    const st = this._ensureTabState(page.id);
    if (String(page.url || '').startsWith('chrome-error://')) {
      st.loadState = 'error';
      st.errorText = 'Lỗi kết nối / chứng chỉ SSL / DNS';
      return { targetId: page.id, ...st };
    }

    try {
      const conn = await this._getPooledConnection(page, false);
      const res = await conn.send(
        'Runtime.evaluate',
        {
          expression: '({ readyState: document.readyState, href: location.href })',
          returnByValue: true,
        },
        timeoutMs
      );
      const val = res?.result?.value;
      st.hung = false;
      st.crashed = false;
      st.lastResponsiveAt = Date.now();
      if (val?.readyState) {
        st.loadState = val.readyState; // 'loading' | 'interactive' | 'complete'
      }
      if (val?.href && String(val.href).startsWith('chrome-error://')) {
        st.loadState = 'error';
        st.errorText = 'Lỗi kết nối trang web';
      } else if (st.loadState !== 'error') {
        st.errorText = null;
      }
    } catch (err) {
      const msg = String(err?.message || '');
      if (msg.includes('timeout') || msg.includes('Timeout')) {
        st.hung = true;
        st.loadState = 'hung';
        st.errorText = `Trang không phản hồi (>${timeoutMs}ms)`;
      } else if (msg.includes('closed') || msg.includes('not open')) {
        st.errorText = 'Mất kết nối CDP với tab';
      }
    }
    return { targetId: page.id, ...st };
  }

  async listPages() {
    const now = Date.now();
    for (const [id, exp] of this.recentlyClosed) {
      if (now > exp) this.recentlyClosed.delete(id);
    }
    const list = await this._fetchJson('/json/list', 'GET', 3000);
    if (!Array.isArray(list)) return [];
    const pages = list.filter(
      (t) =>
        t.type === 'page' &&
        !this.recentlyClosed.has(t.id) &&
        !String(t.url || '').startsWith('devtools://')
    );

    // Prune pooled connections & cached states for targets that no longer exist
    const validIds = new Set(pages.map((p) => p.id));
    for (const [tid, conn] of this.pool.entries()) {
      if (!validIds.has(tid)) {
        conn.close();
        this.pool.delete(tid);
      }
    }
    for (const tid of this.tabStates.keys()) {
      if (!validIds.has(tid)) this.tabStates.delete(tid);
    }

    if (pages.length > 0 && (!this.activeTargetId || !pages.some((p) => p.id === this.activeTargetId))) {
      this.activeTargetId = pages[0].id;
    }
    return pages.map((p) => {
      const st = this._ensureTabState(p.id);
      if (String(p.url || '').startsWith('chrome-error://')) {
        st.loadState = 'error';
        st.errorText = st.errorText || 'Lỗi kết nối / không tải được trang';
      }
      return {
        id: p.id,
        title: p.title || p.url || 'New Tab',
        url: p.url || 'about:blank',
        faviconUrl: p.faviconUrl || null,
        webSocketDebuggerUrl: p.webSocketDebuggerUrl,
        active: p.id === this.activeTargetId,
        loadState: st.loadState,
        hung: st.hung,
        crashed: st.crashed,
        errorText: st.errorText,
        lastResponsiveAt: st.lastResponsiveAt,
      };
    });
  }

  async getActivePage() {
    const pages = await this.listPages();
    if (pages.length === 0) return null;
    return pages.find((p) => p.id === this.activeTargetId) || pages[0];
  }

  async _getPooledConnection(page, forceReconnect = false) {
    if (!page || !page.webSocketDebuggerUrl) {
      throw new Error('Không tìm thấy WebSocket URL cho tab Chrome');
    }
    let existing = this.pool.get(page.id);
    if (existing && (forceReconnect || existing.wsUrl !== page.webSocketDebuggerUrl)) {
      existing.close();
      this.pool.delete(page.id);
      existing = null;
    }
    if (existing && existing.isOpen()) {
      return existing;
    }
    if (!existing) {
      existing = new TabCDPConnection(page.webSocketDebuggerUrl, page.id);
      existing.on('closed', () => {
        if (this.pool.get(page.id) === existing) {
          this.pool.delete(page.id);
        }
      });
      this.pool.set(page.id, existing);
    }
    await existing.connect(5000);
    this._bindPageHealthEvents(existing, page.id);
    existing.send('Page.enable', {}, 2000).catch(() => {});
    this._markHealthy();
    return existing;
  }

  _isRetriableWsError(err) {
    const m = String(err?.message || '');
    return (
      m.includes('not open') ||
      m.includes('closed') ||
      m.includes('ECONNRESET') ||
      m.includes('EPIPE') ||
      m.includes('handshake')
    );
  }

  async withPageConnection(targetId, fn) {
    const runAttempt = async (forceFresh) => {
      const pages = await this.listPages();
      const page = targetId
        ? pages.find((p) => p.id === targetId) || pages.find((p) => p.active) || pages[0]
        : pages.find((p) => p.active) || pages[0];
      if (!page || !page.webSocketDebuggerUrl) {
        throw new Error('Không tìm thấy tab Chrome phù hợp');
      }
      const conn = await this._getPooledConnection(page, forceFresh);
      return fn(conn, page);
    };

    try {
      return await runAttempt(false);
    } catch (err) {
      if (this._isRetriableWsError(err)) {
        this.stats.reconnects += 1;
        await new Promise((r) => setTimeout(r, 120));
        return runAttempt(true);
      }
      throw err;
    }
  }

  async getFocusedPage() {
    const pages = await this.listPages();
    if (pages.length === 0) return null;
    if (pages.length === 1) return pages[0];

    for (const p of pages) {
      if (!p.webSocketDebuggerUrl) continue;
      try {
        const conn = await this._getPooledConnection(p, false);
        const res = await conn.send(
          'Runtime.evaluate',
          {
            expression: `Boolean(document.hasFocus() || (document.activeElement && ['INPUT','TEXTAREA','SELECT'].includes(document.activeElement.tagName)))`,
            returnByValue: true,
          },
          1200
        );
        if (res?.result?.value === true) {
          return p;
        }
      } catch {
        // ignore unresponsive popup
      }
    }
    return pages.find((p) => p.id === this.activeTargetId) || pages[0];
  }

  async inspectActiveElement() {
    const page = await this.getFocusedPage();
    if (!page) return { editable: false };
    try {
      return await this.withPageConnection(page.id, async (conn) => {
        const res = await conn.send(
          'Runtime.evaluate',
          {
            expression: `(() => {
              let el = document.activeElement;
              while (el && el.shadowRoot && el.shadowRoot.activeElement) {
                el = el.shadowRoot.activeElement;
              }
              if (el && el.tagName === 'IFRAME') {
                try {
                  if (el.contentDocument && el.contentDocument.activeElement) {
                    el = el.contentDocument.activeElement;
                  }
                } catch {}
              }
              if (!el) return { editable: false };
              const tag = (el.tagName || '').toLowerCase();
              const type = (el.getAttribute?.('type') || el.type || '').toLowerCase();
              const editable =
                tag === 'input' ||
                tag === 'textarea' ||
                Boolean(el.isContentEditable) ||
                el.getAttribute?.('role') === 'textbox';
              if (!editable) return { editable: false, tag };
              const label =
                el.getAttribute?.('placeholder') ||
                el.getAttribute?.('aria-label') ||
                el.getAttribute?.('name') ||
                el.id ||
                type ||
                tag;
              return {
                editable: true,
                tag,
                inputType: type || 'text',
                isPassword: type === 'password',
                label: String(label || 'Ô nhập liệu').slice(0, 42),
              };
            })()`,
            returnByValue: true,
          },
          1500
        );
        return res?.result?.value || { editable: false };
      });
    } catch {
      return { editable: false };
    }
  }

  async createTab(url = 'about:blank', activate = true) {
    const encoded = encodeURIComponent(url);
    let created = null;
    try {
      created = await this._fetchJson(`/json/new?${encoded}`, 'PUT', 6000);
    } catch {
      // Fallback via browser-level WebSocket Target.createTarget
      const ver = await this.getVersion();
      if (ver && ver.webSocketDebuggerUrl) {
        const bConn = new TabCDPConnection(ver.webSocketDebuggerUrl, 'browser');
        try {
          await bConn.connect(4000);
          const res = await bConn.send('Target.createTarget', { url });
          if (res?.targetId) created = { id: res.targetId };
        } finally {
          bConn.close();
        }
      }
    }
    if (!created || !created.id) {
      throw new Error('Không thể tạo tab mới trên Chrome');
    }
    if (activate) {
      await this.activateTab(created.id);
    }
    return created;
  }

  async activateTab(targetId) {
    await this._fetchJson(`/json/activate/${targetId}`, 'GET', 4000);
    this.activeTargetId = targetId;
    try {
      await this.withPageConnection(targetId, async (conn) => {
        await conn.send('Page.bringToFront', {}, 2500);
      });
    } catch {
      // ignore
    }
    if (this.screencastWanted && this.screencastTargetId !== targetId) {
      this.startScreencast(targetId).catch(() => {});
    }
    this.emit('activeTabChanged', targetId);
    return targetId;
  }

  async closeTab(targetId) {
    if (!targetId) return this.listPages();
    const pages = await this.listPages();
    if (pages.length <= 1 && pages[0] && pages[0].id === targetId) {
      await this.createTab('about:blank', true);
    }
    this.recentlyClosed.set(targetId, Date.now() + 6000);

    // Cleanly evict pooled socket before closing target
    const pooled = this.pool.get(targetId);
    if (pooled) {
      pooled.close();
      this.pool.delete(targetId);
    }
    if (this.screencastTargetId === targetId) {
      await this._closeScreencastConn();
    }
    try {
      await this._fetchJson(`/json/close/${targetId}`, 'GET', 4000);
    } catch {
      // ignore if already closed
    }
    const remaining = await this.listPages();
    if (remaining.length > 0 && !remaining.some((p) => p.id === this.activeTargetId)) {
      await this.activateTab(remaining[0].id);
    } else if (this.screencastWanted && remaining.length > 0) {
      this.startScreencast(this.activeTargetId).catch(() => {});
    }
    return remaining;
  }

  async navigateTab(targetId, url, waitLoadMs = 5500) {
    return this.withPageConnection(targetId, async (conn) => {
      await conn.send('Page.enable');
      await conn.send('Page.bringToFront');
      const loadPromise = new Promise((resolve) => {
        let onFired;
        const timer = setTimeout(() => {
          conn.removeListener('Page.loadEventFired', onFired);
          resolve();
        }, waitLoadMs);
        onFired = () => {
          clearTimeout(timer);
          setTimeout(resolve, 400);
        };
        conn.once('Page.loadEventFired', onFired);
      });
      await conn.send('Page.navigate', { url });
      await loadPromise;
      const evalRes = await conn.send('Runtime.evaluate', {
        expression: '({ title: document.title, url: location.href })',
        returnByValue: true,
      });
      return (evalRes && evalRes.result && evalRes.result.value) || { title: url, url };
    });
  }

  async reloadTab(targetId, ignoreCache = false) {
    return this.withPageConnection(targetId, async (conn) => {
      await conn.send('Page.reload', { ignoreCache });
    });
  }

  async navigateHistory(targetId, delta = -1) {
    return this.withPageConnection(targetId, async (conn) => {
      const hist = await conn.send('Page.getNavigationHistory');
      if (!hist || !Array.isArray(hist.entries)) return false;
      const nextIdx = hist.currentIndex + delta;
      if (nextIdx < 0 || nextIdx >= hist.entries.length) return false;
      await conn.send('Page.navigateToHistoryEntry', { entryId: hist.entries[nextIdx].id });
      return true;
    });
  }

  async scrollTab(targetId, deltaY = 650) {
    return this.withPageConnection(targetId, async (conn) => {
      await conn.send('Runtime.evaluate', {
        expression: `window.scrollBy({ top: ${Number(deltaY) || 0}, behavior: 'smooth' })`,
      });
    });
  }

  async captureTabScreenshot(targetId, { fullPage = false, format = 'jpeg', quality = 88 } = {}) {
    return this.withPageConnection(targetId, async (conn, page) => {
      await conn.send('Page.enable');
      let width = 1920;
      let height = 1080;
      const params = { format };
      if (format === 'jpeg') params.quality = quality;

      if (fullPage) {
        const metrics = await conn.send('Page.getLayoutMetrics');
        const contentSize = metrics.cssContentSize || metrics.contentSize || { width: 1920, height: 1080 };
        width = Math.max(320, Math.min(3840, Math.ceil(contentSize.width || 1920)));
        height = Math.max(320, Math.min(14000, Math.ceil(contentSize.height || 1080)));
        params.captureBeyondViewport = true;
        params.clip = { x: 0, y: 0, width, height, scale: 1 };
      } else {
        try {
          const metrics = await conn.send('Page.getLayoutMetrics');
          const vp = metrics.cssLayoutViewport || metrics.layoutViewport;
          if (vp) {
            width = vp.clientWidth || width;
            height = vp.clientHeight || height;
          }
        } catch {
          // ignore
        }
      }

      const shot = await conn.send('Page.captureScreenshot', params, fullPage ? 15000 : 5000);
      if (!shot || !shot.data) throw new Error('Không nhận được dữ liệu ảnh từ Chrome');

      let currentInfo = { title: page.title, url: page.url };
      try {
        const evalRes = await conn.send('Runtime.evaluate', {
          expression: '({ title: document.title, url: location.href })',
          returnByValue: true,
        });
        if (evalRes?.result?.value) currentInfo = evalRes.result.value;
      } catch {
        // ignore
      }

      return {
        buffer: Buffer.from(shot.data, 'base64'),
        width,
        height,
        title: currentInfo.title || page.title,
        url: currentInfo.url || page.url,
      };
    });
  }

  async exportTabPdf(targetId) {
    return this.withPageConnection(targetId, async (conn, page) => {
      await conn.send('Page.enable');
      const pdf = await conn.send(
        'Page.printToPDF',
        {
          printBackground: true,
          preferCSSPageSize: true,
        },
        30000
      );
      return {
        buffer: Buffer.from(pdf.data, 'base64'),
        title: page.title,
        url: page.url,
      };
    });
  }

  // ---- MP4 Recording Priority Mode: Focus Emulation Lock + Background Tab Freeze ----
  async enterRecordingLock(targetId = null) {
    // Never waste Chrome CPU encoding CDP Screencast JPEGs while FFmpeg is recording an MP4!
    await this._closeScreencastConn();

    const pages = await this.listPages();
    const recPage = targetId
      ? pages.find((p) => p.id === targetId) || pages.find((p) => p.active) || pages[0]
      : pages.find((p) => p.active) || pages[0];
    if (!recPage) return;

    this.recordingLockTargetId = recPage.id;
    this.activeTargetId = recPage.id;

    // 1. Lock OS/DOM Focus & Active Web Lifecycle on the recorded tab so ABR video streams stay at max HD!
    try {
      const conn = await this._getPooledConnection(recPage, false);
      conn._focusLockApplied = true;
      await conn.send('Page.enable').catch(() => {});
      await conn.send('Page.bringToFront').catch(() => {});
      await conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      await conn.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    } catch {}

    // 2. Freeze non-recorded background tabs so 100% of CPU & bandwidth goes to the MP4 recording!
    for (const p of pages) {
      if (p.id === recPage.id) continue;
      try {
        const bgConn = await this._getPooledConnection(p, false);
        await bgConn.send('Page.setWebLifecycleState', { state: 'frozen' }).catch(() => {});
      } catch {}
    }
  }

  async ensureRecordingLock() {
    if (!this.recordingLockTargetId) return;
    try {
      const pages = await this.listPages();
      const recPage =
        pages.find((p) => p.id === this.recordingLockTargetId) || pages.find((p) => p.active) || pages[0];
      if (!recPage) return;
      this.recordingLockTargetId = recPage.id;
      const conn = await this._getPooledConnection(recPage, false);
      if (!conn._focusLockApplied) {
        conn._focusLockApplied = true;
        await conn.send('Page.bringToFront').catch(() => {});
        await conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        await conn.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
      }
    } catch {}
  }

  async exitRecordingLock() {
    this.recordingLockTargetId = null;
    try {
      const pages = await this.listPages();
      for (const p of pages) {
        try {
          const conn = this.pool.get(p.id);
          if (conn && conn.isOpen()) {
            conn._focusLockApplied = false;
            await conn.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
            await conn.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
          }
        } catch {}
      }
    } catch {}

    if (this.screencastWanted) {
      this.startScreencast().catch(() => {});
    }
  }

  // ---- Live Interactive Screencast with Exponential Backoff Reconnect ----
  async startScreencast(targetId = null) {
    this.screencastWanted = true;
    // Defer heavy CDP screencast while an MP4 recording holds priority lock
    if (this.recordingLockTargetId) return;
    if (this._screencastRetryTimer) {
      clearTimeout(this._screencastRetryTimer);
      this._screencastRetryTimer = null;
    }

    const page = targetId
      ? (await this.listPages()).find((p) => p.id === targetId) || (await this.getActivePage())
      : await this.getActivePage();

    if (!page || !page.webSocketDebuggerUrl) return;

    if (this.screencastConn && this.screencastConn.isOpen() && this.screencastTargetId === page.id) {
      return;
    }

    await this._closeScreencastConn();

    const conn = new TabCDPConnection(page.webSocketDebuggerUrl, page.id);
    await conn.connect();
    this.screencastConn = conn;
    this.screencastTargetId = page.id;
    this._screencastBackoffMs = 800;

    conn.on('Page.screencastFrame', (params) => {
      conn.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      this.emit('screencastFrame', {
        targetId: page.id,
        data: params.data,
        metadata: params.metadata,
      });
    });

    conn.on('closed', () => {
      if (this.screencastConn === conn) {
        this.screencastConn = null;
        this.screencastTargetId = null;
        if (this.screencastWanted && !this._screencastRetryTimer) {
          this.stats.reconnects += 1;
          const wait = this._screencastBackoffMs;
          this._screencastBackoffMs = Math.min(8000, Math.round(wait * 1.6));
          this._screencastRetryTimer = setTimeout(() => {
            this._screencastRetryTimer = null;
            if (this.screencastWanted) {
              this.startScreencast().catch(() => {});
            }
          }, wait);
        }
      }
    });

    await conn.send('Page.enable');
    await conn.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 72,
      maxWidth: 1600,
      maxHeight: 900,
      everyNthFrame: 1,
    });
  }

  async _closeScreencastConn() {
    if (this._screencastRetryTimer) {
      clearTimeout(this._screencastRetryTimer);
      this._screencastRetryTimer = null;
    }
    if (this.screencastConn) {
      const c = this.screencastConn;
      this.screencastConn = null;
      this.screencastTargetId = null;
      try {
        if (c.isOpen()) await c.send('Page.stopScreencast', {}, 1200);
      } catch {}
      c.close();
    }
  }

  async stopScreencast() {
    this.screencastWanted = false;
    await this._closeScreencastConn();
  }

  resetAllConnections() {
    for (const [, conn] of this.pool) {
      conn.close();
    }
    this.pool.clear();
    if (this.screencastConn) {
      this.screencastConn.close();
      this.screencastConn = null;
      this.screencastTargetId = null;
    }
  }

  async dispatchInput(action) {
    if (!action) return;

    const targetPage =
      action.kind === 'text' || action.kind === 'loginFill' || action.kind === 'key'
        ? await this.getFocusedPage()
        : await this.getActivePage();
    if (!targetPage) return;

    await this.withPageConnection(targetPage.id, async (conn) => {
      if (action.kind === 'mouse') {
        await conn.send('Input.dispatchMouseEvent', {
          type: action.type,
          x: Math.round(action.x || 0),
          y: Math.round(action.y || 0),
          button: action.button || 'left',
          buttons: action.buttons ?? (action.type === 'mousePressed' ? 1 : 0),
          clickCount: action.clickCount || 1,
          deltaX: action.deltaX || 0,
          deltaY: action.deltaY || 0,
          modifiers: action.modifiers || 0,
        });
      } else if (action.kind === 'text') {
        if (action.clearFirst) {
          await this._clearElementOnConn(conn);
          await new Promise((r) => setTimeout(r, 60));
        }
        if (action.text !== undefined && action.text !== '') {
          await conn.send('Input.insertText', { text: String(action.text) });
        }
        if (action.afterKey) {
          await new Promise((r) => setTimeout(r, 90));
          await this._sendKeyOnConn(conn, action.afterKey, 0);
        }
      } else if (action.kind === 'key') {
        if (action.key === 'ClearField' || action.key === 'Ctrl+A') {
          await this._clearElementOnConn(conn, action.key === 'ClearField');
          return;
        }
        const isShiftTab = action.key === 'Shift+Tab';
        const lookupKey = isShiftTab ? 'Tab' : action.key;
        const modifiers = isShiftTab ? 8 : action.modifiers || 0;
        await this._sendKeyOnConn(conn, lookupKey, modifiers);
      } else if (action.kind === 'loginFill') {
        if (action.username !== undefined && action.username !== '') {
          await this._clearElementOnConn(conn, true);
          await conn.send('Input.insertText', { text: String(action.username) });
          await new Promise((r) => setTimeout(r, 110));
        }
        if (action.tabToPassword !== false && action.password !== undefined && action.password !== '') {
          await this._sendKeyOnConn(conn, 'Tab', 0);
          await new Promise((r) => setTimeout(r, 140));
        }
        if (action.password !== undefined && action.password !== '') {
          await this._clearElementOnConn(conn, true);
          await conn.send('Input.insertText', { text: String(action.password) });
          await new Promise((r) => setTimeout(r, 110));
        }
        if (action.submit !== false) {
          await this._sendKeyOnConn(conn, 'Enter', 0);
        }
      }
    });
  }

  async _clearElementOnConn(conn, deleteValue = true) {
    await conn.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.activeElement;
        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
          if (typeof el.select === 'function') el.select();
          if (${Boolean(deleteValue)}) {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement?.prototype || {}, 'value')?.set
              || Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement?.prototype || {}, 'value')?.set;
            if (setter && !el.isContentEditable) {
              setter.call(el, '');
            } else if (el.isContentEditable) {
              el.textContent = '';
            } else {
              el.value = '';
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
      })()`,
    });
  }

  async _sendKeyOnConn(conn, lookupKey, modifiers = 0) {
    const keyMap = {
      Enter: { windowsVirtualKeyCode: 13, key: 'Enter', code: 'Enter', text: '\r' },
      Backspace: { windowsVirtualKeyCode: 8, key: 'Backspace', code: 'Backspace' },
      Tab: { windowsVirtualKeyCode: 9, key: 'Tab', code: 'Tab' },
      Escape: { windowsVirtualKeyCode: 27, key: 'Escape', code: 'Escape' },
      Delete: { windowsVirtualKeyCode: 46, key: 'Delete', code: 'Delete' },
      ArrowUp: { windowsVirtualKeyCode: 38, key: 'ArrowUp', code: 'ArrowUp' },
      ArrowDown: { windowsVirtualKeyCode: 40, key: 'ArrowDown', code: 'ArrowDown' },
      ArrowLeft: { windowsVirtualKeyCode: 37, key: 'ArrowLeft', code: 'ArrowLeft' },
      ArrowRight: { windowsVirtualKeyCode: 39, key: 'ArrowRight', code: 'ArrowRight' },
      PageUp: { windowsVirtualKeyCode: 33, key: 'PageUp', code: 'PageUp' },
      PageDown: { windowsVirtualKeyCode: 34, key: 'PageDown', code: 'PageDown' },
      Home: { windowsVirtualKeyCode: 36, key: 'Home', code: 'Home' },
      End: { windowsVirtualKeyCode: 35, key: 'End', code: 'End' },
      ' ': { windowsVirtualKeyCode: 32, key: ' ', code: 'Space', text: ' ' },
    };
    const mapped = keyMap[lookupKey];
    if (mapped) {
      await conn.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: mapped.key,
        code: mapped.code,
        windowsVirtualKeyCode: mapped.windowsVirtualKeyCode,
        nativeVirtualKeyCode: mapped.windowsVirtualKeyCode,
        modifiers,
      });
      if (mapped.text && !modifiers) {
        await conn.send('Input.dispatchKeyEvent', {
          type: 'char',
          text: mapped.text,
          key: mapped.key,
          code: mapped.code,
          modifiers,
        });
      }
      await conn.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: mapped.key,
        code: mapped.code,
        windowsVirtualKeyCode: mapped.windowsVirtualKeyCode,
        nativeVirtualKeyCode: mapped.windowsVirtualKeyCode,
        modifiers,
      });
    } else if (lookupKey && lookupKey.length === 1) {
      await conn.send('Input.insertText', { text: lookupKey });
    }
  }
}

module.exports = { CDPClient };

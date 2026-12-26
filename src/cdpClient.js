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
  }

  connect(timeoutMs = 6000) {
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this);
    }
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, { maxPayload: 100 * 1024 * 1024 });
      this.ws = ws;
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`CDP WS connect timeout for target ${this.targetId}`));
      }, timeoutMs);

      ws.once('open', () => {
        clearTimeout(timer);
        this.connected = true;
        resolve(this);
      });

      ws.on('message', (raw) => {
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

      ws.once('error', (err) => {
        clearTimeout(timer);
        if (!this.connected) reject(err);
      });

      ws.once('close', () => {
        this.connected = false;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP connection closed'));
        }
        this.pending.clear();
        this.emit('closed');
      });
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP WebSocket not open'));
    }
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
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
  }
}

class CDPClient extends EventEmitter {
  constructor({ host = '127.0.0.1', port = 9229 } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.baseUrl = `http://${host}:${port}`;
    this.activeTargetId = null;
    this.screencastConn = null;
    this.screencastTargetId = null;
    this.screencastWanted = false;
    this.recentlyClosed = new Map(); // targetId -> expireTimestampMs
  }

  async _fetchJson(pathname, method = 'GET', timeoutMs = 4000) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${pathname}`, {
        method,
        signal: controller.signal,
      });
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    } finally {
      clearTimeout(t);
    }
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
    if (pages.length > 0 && (!this.activeTargetId || !pages.some((p) => p.id === this.activeTargetId))) {
      this.activeTargetId = pages[0].id;
    }
    return pages.map((p) => ({
      id: p.id,
      title: p.title || p.url || 'New Tab',
      url: p.url || 'about:blank',
      faviconUrl: p.faviconUrl || null,
      webSocketDebuggerUrl: p.webSocketDebuggerUrl,
      active: p.id === this.activeTargetId,
    }));
  }

  async getActivePage() {
    const pages = await this.listPages();
    if (pages.length === 0) return null;
    return pages.find((p) => p.id === this.activeTargetId) || pages[0];
  }

  async getFocusedPage() {
    const pages = await this.listPages();
    if (pages.length === 0) return null;
    if (pages.length === 1) return pages[0];
    // Check if an OAuth popup or secondary tab currently holds DOM focus on X11
    for (const p of pages) {
      if (!p.webSocketDebuggerUrl) continue;
      const conn = new TabCDPConnection(p.webSocketDebuggerUrl, p.id);
      try {
        await conn.connect(1200);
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
        // ignore
      } finally {
        conn.close();
      }
    }
    return pages.find((p) => p.id === this.activeTargetId) || pages[0];
  }

  async inspectActiveElement() {
    const page = await this.getFocusedPage();
    if (!page || !page.webSocketDebuggerUrl) return { editable: false };
    const conn = new TabCDPConnection(page.webSocketDebuggerUrl, page.id);
    try {
      await conn.connect(1500);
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
    } catch {
      return { editable: false };
    } finally {
      conn.close();
    }
  }

  async withPageConnection(targetId, fn) {
    const pages = await this.listPages();
    const page = targetId ? pages.find((p) => p.id === targetId) : pages.find((p) => p.active) || pages[0];
    if (!page || !page.webSocketDebuggerUrl) {
      throw new Error('Không tìm thấy tab Chrome phù hợp');
    }
    const conn = new TabCDPConnection(page.webSocketDebuggerUrl, page.id);
    await conn.connect();
    try {
      return await fn(conn, page);
    } finally {
      conn.close();
    }
  }

  async createTab(url = 'about:blank', activate = true) {
    const encoded = encodeURIComponent(url);
    const created = await this._fetchJson(`/json/new?${encoded}`, 'PUT', 6000);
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
        await conn.send('Page.bringToFront');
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
    // Keep at least one blank tab open so Chrome headed window stays alive on X11
    if (pages.length <= 1 && pages[0] && pages[0].id === targetId) {
      await this.createTab('about:blank', true);
    }
    this.recentlyClosed.set(targetId, Date.now() + 6000);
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
        const timer = setTimeout(resolve, waitLoadMs);
        conn.once('Page.loadEventFired', () => {
          clearTimeout(timer);
          setTimeout(resolve, 450); // brief settle time for paints
        });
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

  // ---- Live Interactive Screencast & Input Forwarding ----
  async startScreencast(targetId = null) {
    this.screencastWanted = true;
    const page = targetId
      ? (await this.listPages()).find((p) => p.id === targetId) || (await this.getActivePage())
      : await this.getActivePage();

    if (!page || !page.webSocketDebuggerUrl) return;

    if (
      this.screencastConn &&
      this.screencastConn.connected &&
      this.screencastTargetId === page.id
    ) {
      return;
    }

    await this._closeScreencastConn();

    const conn = new TabCDPConnection(page.webSocketDebuggerUrl, page.id);
    await conn.connect();
    this.screencastConn = conn;
    this.screencastTargetId = page.id;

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
        if (this.screencastWanted) {
          setTimeout(() => {
            if (this.screencastWanted) this.startScreencast().catch(() => {});
          }, 1200);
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
    if (this.screencastConn) {
      const c = this.screencastConn;
      this.screencastConn = null;
      this.screencastTargetId = null;
      try {
        if (c.connected) await c.send('Page.stopScreencast', {}, 1500);
      } catch {
        // ignore
      }
      c.close();
    }
  }

  async stopScreencast() {
    this.screencastWanted = false;
    await this._closeScreencastConn();
  }

  async dispatchInput(action) {
    let conn = this.screencastConn;
    let tempConn = false;
    // For text/key/loginFill when screencast is off (e.g. Rover mode or OAuth popup), bind to focused page!
    if (!conn || !conn.connected || action.kind === 'text' || action.kind === 'loginFill') {
      const targetPage =
        action.kind === 'text' || action.kind === 'loginFill' || action.kind === 'key'
          ? await this.getFocusedPage()
          : await this.getActivePage();
      if (!targetPage) return;
      conn = new TabCDPConnection(targetPage.webSocketDebuggerUrl, targetPage.id);
      await conn.connect();
      tempConn = true;
    }

    try {
      if (action.kind === 'mouse') {
        await conn.send('Input.dispatchMouseEvent', {
          type: action.type, // mousePressed | mouseReleased | mouseMoved | mouseWheel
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
          await this.dispatchInput({ kind: 'key', key: 'ClearField' });
          await new Promise((r) => setTimeout(r, 60));
        }
        if (action.text !== undefined && action.text !== '') {
          await conn.send('Input.insertText', { text: String(action.text) });
        }
        if (action.afterKey) {
          await new Promise((r) => setTimeout(r, 90));
          await this.dispatchInput({ kind: 'key', key: action.afterKey });
        }
      } else if (action.kind === 'key') {
        if (action.key === 'ClearField' || action.key === 'Ctrl+A') {
          // Select all & optionally delete inside active DOM element cleanly (works across React/Vue/OAuth inputs)
          await conn.send('Runtime.evaluate', {
            expression: `(() => {
              const el = document.activeElement;
              if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
                if (typeof el.select === 'function') el.select();
                if (${JSON.stringify(action.key)} === 'ClearField') {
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
          return;
        }

        const isShiftTab = action.key === 'Shift+Tab';
        const lookupKey = isShiftTab ? 'Tab' : action.key;
        const modifiers = isShiftTab ? 8 : (action.modifiers || 0); // 8 = Shift in CDP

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
        } else if (action.key && action.key.length === 1) {
          await conn.send('Input.insertText', { text: action.key });
        }
      } else if (action.kind === 'loginFill') {
        // Smart 1-click Login sequence: Clear -> Username -> Tab -> Clear -> Password -> Optional Enter
        if (action.username !== undefined && action.username !== '') {
          await this.dispatchInput({ kind: 'key', key: 'ClearField' });
          await conn.send('Input.insertText', { text: String(action.username) });
          await new Promise((r) => setTimeout(r, 120));
        }
        if (action.tabToPassword !== false && action.password !== undefined && action.password !== '') {
          await this.dispatchInput({ kind: 'key', key: 'Tab' });
          await new Promise((r) => setTimeout(r, 150));
        }
        if (action.password !== undefined && action.password !== '') {
          await this.dispatchInput({ kind: 'key', key: 'ClearField' });
          await conn.send('Input.insertText', { text: String(action.password) });
          await new Promise((r) => setTimeout(r, 120));
        }
        if (action.submit !== false) {
          await this.dispatchInput({ kind: 'key', key: 'Enter' });
        }
      }
    } finally {
      if (tempConn) conn.close();
    }
  }
}

module.exports = { CDPClient };

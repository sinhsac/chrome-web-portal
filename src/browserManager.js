'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { spawn, execFileSync, execFile } = require('child_process');
const { CDPClient } = require('./cdpClient');

class BrowserManager extends EventEmitter {
  constructor(config, store) {
    super();
    this.config = config;
    this.store = store;
    this.display = config.displayNum || ':99';
    this.vncPort = Number(config.vncPort) || 5999;
    this.width = Number(config.screenWidth) || 1920;
    this.height = Number(config.screenHeight) || 1080;
    this.cdpPort = Number(config.cdpPort) || 9229;
    this.chromeBin = config.chromeBin || '/usr/bin/google-chrome';
    this.audioSinkName = config.audioSinkName || 'mybrowser_sink';
    this.profileDir = config.profileDir || store.dirs.profile;
    this.logsDir = store.dirs.logs;
    this.profileId = config.profileId || 'default';
    this.profileName = config.profileName || 'Mặc định';
    this.manageDisplay = config.manageDisplay !== false;
    this.startUrl = config.startUrl || 'https://www.google.com';

    this.cdp = new CDPClient({ host: '127.0.0.1', port: this.cdpPort });
    this.xvncProc = null;
    this.wmProc = null;
    this.chromeProc = null;
    this.x11InputProc = null;
    this.viewportBounds = { x: 0, y: 88, width: this.width, height: this.height - 88 };
    this.audioReady = false;
    this.shuttingDown = false;
    this._syncTimer = null;
    this._ensureChromePromise = null;
    this.cdpFailStreak = 0;
    this.autoHealCount = 0;
    this._watchdogBusy = false;
  }

  async init() {
    this.shuttingDown = false;
    if (this.manageDisplay) {
      await this.ensureDisplay();
      this._ensureX11InputWorker();
      await this.ensureAudioSink();
    } else {
      this._ensureX11InputWorker();
    }
    await this.ensureChrome();

    this.cdp.on('screencastFrame', (frame) => this.emit('screencastFrame', frame));
    this.cdp.on('activeTabChanged', () => this.syncTabs().catch(() => {}));

    this._syncTimer = setInterval(() => {
      this._watchdogTick().catch(() => {});
    }, 4000);

    await this.syncTabs();
  }

  async _watchdogTick() {
    if (this.shuttingDown || this._watchdogBusy) return;
    this._watchdogBusy = true;
    try {
      // 1. Ensure X11 display & input bridge are alive (primary manager owns X11 display)
      if (this.manageDisplay) {
        if (!this._isDisplayAlive()) {
          console.warn('[Watchdog] X11 display offline, restoring...');
          await this.ensureDisplay();
        } else {
          this._ensureX11InputWorker();
        }
      }

      // 2. Check CDP health & auto-heal frozen/crashed Chrome
      const ready = await this.cdp.isReady();
      if (!ready) {
        this.cdpFailStreak += 1;
        console.warn(`[Watchdog] CDP unreachable on profile '${this.profileId}' (streak=${this.cdpFailStreak})`);
        this.cdp.resetAllConnections();

        if (!this.chromeProc || this.cdpFailStreak >= 3) {
          console.warn(`[Watchdog] Auto-healing Chrome & CDP session for profile '${this.profileId}'...`);
          this.autoHealCount += 1;
          this.cdpFailStreak = 0;
          await this.restartChrome();
          return;
        }
        return;
      }

      this.cdpFailStreak = 0;
      if (this.cdp.recordingLockTargetId) {
        // Quiet Recording Guard Mode: keep Focus Emulation locked, avoid unnecessary DOM JS evaluations!
        await this.cdp.ensureRecordingLock();
        const tabs = await this.cdp.listPages();
        this.store.syncOpenTabs(tabs);
        this.emit('tabsUpdated', tabs);
        return;
      }

      const tabs = await this.syncTabs();
      // Probe active tab responsiveness & load state (detect hung/timeout/error pages)
      if (tabs.length > 0) {
        const active = tabs.find((t) => t.active) || tabs[0];
        if (active) {
          await this.cdp.probeTabHealth(active.id, 1500).catch(() => {});
        }
      }
      // Ensure at least 1 open window exists on X11 so headed Chrome never goes windowless
      if (tabs.length === 0 && !this._ensureChromePromise) {
        await this.cdp.createTab(this.startUrl, true);
        await this.syncTabs();
      }
    } finally {
      this._watchdogBusy = false;
    }
  }

  _isDisplayAlive() {
    const num = this.display.replace(':', '');
    const lockFile = `/tmp/.X${num}-lock`;
    if (!fs.existsSync(lockFile)) return false;
    try {
      const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
      if (pid > 0) {
        process.kill(pid, 0);
        return true;
      }
    } catch {
      // stale lock file
      try {
        fs.unlinkSync(lockFile);
      } catch {}
      try {
        fs.unlinkSync(`/tmp/.X11-unix/X${num}`);
      } catch {}
    }
    return false;
  }

  async ensureDisplay() {
    if (this._isDisplayAlive()) {
      this._configureX11Screen();
      this._ensureWindowManager();
      return;
    }

    const logFd = fs.openSync(path.join(this.logsDir, 'xtigervnc.log'), 'a');
    const args = [
      this.display,
      '-geometry',
      `${this.width}x${this.height}`,
      '-depth',
      '24',
      '-localhost',
      'yes',
      '-rfbport',
      String(this.vncPort),
      '-SecurityTypes',
      'None',
      '-AlwaysShared',
      '-AcceptSetDesktopSize=0',
    ];

    this.xvncProc = spawn('/usr/bin/Xtigervnc', args, {
      stdio: ['ignore', logFd, logFd],
      detached: false,
    });
    fs.closeSync(logFd);

    this.xvncProc.on('exit', (code) => {
      this.xvncProc = null;
      if (!this.shuttingDown) {
        console.warn(`[BrowserManager] Xtigervnc exited (${code}), restarting in 2s...`);
        setTimeout(() => this.ensureDisplay().catch(() => {}), 2000);
      }
    });

    // Wait up to 4 seconds for X11 socket
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (this._isDisplayAlive()) break;
    }

    this._configureX11Screen();
    this._ensureWindowManager();
    this._ensureX11InputWorker();
  }

  _ensureX11InputWorker() {
    if (this.x11InputProc && !this.x11InputProc.killed) return;
    if (!this._isDisplayAlive()) return;
    const scriptPath = path.join(__dirname, 'x11InputWorker.py');
    if (!fs.existsSync(scriptPath)) return;
    try {
      const logFd = fs.openSync(path.join(this.logsDir, 'x11-input.log'), 'a');
      this.x11InputProc = spawn('/usr/bin/python3', ['-u', scriptPath], {
        env: { ...process.env, DISPLAY: this.display },
        stdio: ['pipe', logFd, logFd],
      });
      fs.closeSync(logFd);
      this.x11InputProc.on('exit', () => {
        this.x11InputProc = null;
        if (!this.shuttingDown) {
          setTimeout(() => this._ensureX11InputWorker(), 1500);
        }
      });
    } catch (err) {
      console.warn('[BrowserManager] x11InputWorker spawn warning:', err.message);
    }
  }

  async refreshViewportBounds() {
    try {
      const active = await this.cdp.getActivePage();
      if (!active) return this.viewportBounds;
      const bounds = await this.cdp.withPageConnection(active.id, async (conn) => {
        const res = await conn.send(
          'Runtime.evaluate',
          {
            expression: `({
              x: Math.max(0, Number(window.screenX) || 0),
              y: Math.max(0, (Number(window.screenY) || 0) + Math.max(0, (Number(window.outerHeight) || 0) - (Number(window.innerHeight) || 0))),
              width: Number(window.innerWidth) || ${this.width},
              height: Number(window.innerHeight) || (${this.height} - 88)
            })`,
            returnByValue: true,
          },
          2000
        );
        return res?.result?.value || null;
      });
      if (bounds && bounds.width > 100 && bounds.height > 100) {
        this.viewportBounds = bounds;
      }
    } catch {
      // keep cached bounds
    }
    return this.viewportBounds;
  }

  async dispatchUnifiedInput(action) {
    if (!action) return;
    if (action.mode === 'x11' && (action.kind === 'mouse' || action.kind === 'key')) {
      this._ensureX11InputWorker();
      if (this.x11InputProc && this.x11InputProc.stdin && !this.x11InputProc.stdin.destroyed) {
        this.x11InputProc.stdin.write(`${JSON.stringify(action)}\n`);
        return;
      }
    }
    await this.cdp.dispatchInput(action);
  }

  _configureX11Screen() {
    try {
      execFileSync('/usr/bin/xset', ['-display', this.display, 's', 'off', '-dpms'], {
        stdio: 'ignore',
        timeout: 2000,
      });
    } catch {
      // ignore if DPMS extension unavailable on Xvnc
    }
  }

  _ensureWindowManager() {
    if (this.wmProc) return;
    if (!fs.existsSync('/usr/bin/xfwm4')) return;
    try {
      // Check if a WM is already running on this display
      const logFd = fs.openSync(path.join(this.logsDir, 'xfwm4.log'), 'a');
      this.wmProc = spawn('/usr/bin/xfwm4', ['--compositor=off'], {
        env: { ...process.env, DISPLAY: this.display },
        stdio: ['ignore', logFd, logFd],
      });
      fs.closeSync(logFd);
      this.wmProc.on('exit', () => {
        this.wmProc = null;
      });
    } catch {
      // ignore
    }
  }

  async ensureAudioSink() {
    try {
      const sinks = execFileSync('/usr/bin/pactl', ['list', 'short', 'sinks'], {
        encoding: 'utf8',
        timeout: 3000,
      });
      if (sinks.includes(this.audioSinkName)) {
        this.audioReady = true;
        return true;
      }
      execFileSync(
        '/usr/bin/pactl',
        [
          'load-module',
          'module-null-sink',
          `sink_name=${this.audioSinkName}`,
          'sink_properties=device.description=MyBrowserVirtualAudio',
        ],
        { encoding: 'utf8', timeout: 3000 }
      );
      this.audioReady = true;
      return true;
    } catch (err) {
      console.warn('[BrowserManager] Virtual audio sink unavailable:', err.message);
      this.audioReady = false;
      return false;
    }
  }

  _cleanChromeProfileBeforeLaunch() {
    // Remove stale SingletonLock files when Chrome is confirmed offline
    for (const lockName of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      const p = path.join(this.profileDir, lockName);
      try {
        if (fs.lstatSync(p)) fs.unlinkSync(p);
      } catch {
        // does not exist
      }
    }

    // Prevent "Chrome didn't shut down correctly" bubble
    const prefPath = path.join(this.profileDir, 'Default', 'Preferences');
    try {
      if (fs.existsSync(prefPath)) {
        const prefs = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
        prefs.profile = prefs.profile || {};
        prefs.profile.exit_type = 'Normal';
        prefs.profile.exited_cleanly = true;
        fs.writeFileSync(prefPath, JSON.stringify(prefs), 'utf8');
      }
    } catch {
      // ignore
    }
  }

  async ensureChrome() {
    if (await this.cdp.isReady()) return;
    if (this._ensureChromePromise) {
      return this._ensureChromePromise;
    }
    this._ensureChromePromise = this._launchChromeInternal().finally(() => {
      this._ensureChromePromise = null;
    });
    return this._ensureChromePromise;
  }

  async _launchChromeInternal() {
    if (await this.cdp.isReady()) return;
    try {
      await this.ensureDisplay();
      // Ensure any lingering previous Chrome instance using this profile has fully flushed & released port 9229
      for (let i = 0; i < 15; i++) {
        try {
          execFileSync('pgrep', ['-f', '--', `user-data-dir=${this.profileDir}`], { stdio: 'ignore' });
          if (i === 5) {
            try {
              execFileSync('pkill', ['-TERM', '-f', '--', `user-data-dir=${this.profileDir}`], { stdio: 'ignore' });
            } catch {}
          }
          await new Promise((r) => setTimeout(r, 250));
        } catch {
          break; // no lingering process
        }
      }
      this._cleanChromeProfileBeforeLaunch();

      const logFd = fs.openSync(path.join(this.logsDir, 'chrome.log'), 'a');
      const args = [
        `--user-data-dir=${this.profileDir}`,
        `--remote-debugging-port=${this.cdpPort}`,
        '--remote-debugging-address=127.0.0.1',
        '--remote-allow-origins=*',
        '--no-first-run',
        '--no-default-browser-check',
        '--password-store=basic',
        '--disable-infobars',
        '--disable-session-crashed-bubble',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-ipc-flooding-protection',
        '--disable-renderer-accessibility',
        '--disable-features=TranslateUI,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,HighEfficiencyModeAvailable,BatterySaverModeAvailable,BackForwardCache',
        '--autoplay-policy=no-user-gesture-required',
        '--window-position=0,0',
        `--window-size=${this.width},${this.height}`,
        '--start-maximized',
        'https://www.google.com',
      ];

      const env = {
        ...process.env,
        DISPLAY: this.display,
      };
      if (this.audioReady) {
        env.PULSE_SINK = this.audioSinkName;
      }

      this.chromeProc = spawn(this.chromeBin, args, {
        env,
        stdio: ['ignore', logFd, logFd],
      });
      fs.closeSync(logFd);

      this.chromeProc.on('exit', (code) => {
        this.chromeProc = null;
        this.cdp.resetAllConnections();
        this.emit('statusChanged');
        if (!this.shuttingDown) {
          console.warn(`[BrowserManager] Chrome exited (${code}), auto-restarting in 2s...`);
          setTimeout(() => this.ensureChrome().catch(() => {}), 2000);
        }
      });

      // Wait up to 12s for CDP ready
      for (let i = 0; i < 48; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (await this.cdp.isReady()) {
          break;
        }
      }
      this.emit('statusChanged');
    } catch (err) {
      console.error('[BrowserManager] Launch Chrome error:', err.message);
      throw err;
    }
  }

  async restartChrome() {
    this.cdp.resetAllConnections();
    if (this.chromeProc) {
      const p = this.chromeProc;
      this.chromeProc = null;
      try {
        p.kill('SIGTERM');
      } catch {}
      await new Promise((r) => setTimeout(r, 1200));
    } else {
      // Kill any external chrome holding our profile
      try {
        execFileSync('pkill', ['-f', '--', `user-data-dir=${this.profileDir}`], { stdio: 'ignore' });
      } catch {}
      await new Promise((r) => setTimeout(r, 1000));
    }
    await this.ensureChrome();
    await this.syncTabs();
  }

  normalizeUrl(rawInput) {
    let s = String(rawInput || '').trim();
    if (!s) return null;
    if (/^(https?:\/\/|file:\/\/|chrome:\/\/|about:)/i.test(s)) {
      return s;
    }
    // Check if looks like domain / IP:port / localhost
    if (
      /^localhost(:\d+)?(\/.*)?$/i.test(s) ||
      /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/.test(s)
    ) {
      return `http://${s}`;
    }
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(s) && !/\s/.test(s)) {
      return `https://${s}`;
    }
    return null;
  }

  async openUrl(rawUrl, { newTab = null } = {}) {
    await this.ensureChrome();
    const url = this.normalizeUrl(rawUrl) || `https://www.google.com/search?q=${encodeURIComponent(rawUrl)}`;
    const openInNew = newTab !== null ? newTab : Boolean(this.store.state.settings.openInNewTab);

    const pages = await this.cdp.listPages();
    let targetId = null;

    // Reuse single blank initial tab if present
    if (
      pages.length === 1 &&
      (pages[0].url === 'about:blank' || pages[0].url.startsWith('chrome://newtab'))
    ) {
      targetId = pages[0].id;
      await this.cdp.activateTab(targetId);
      await this.cdp.navigateTab(targetId, url);
    } else if (openInNew || pages.length === 0) {
      const created = await this.cdp.createTab(url, true);
      targetId = created.id;
      // Wait briefly for navigation title to settle
      await new Promise((r) => setTimeout(r, 1800));
    } else {
      const active = await this.cdp.getActivePage();
      targetId = active.id;
      await this.cdp.activateTab(targetId);
      await this.cdp.navigateTab(targetId, url);
    }

    const updatedTabs = await this.syncTabs();
    const tab = updatedTabs.find((t) => t.id === targetId) || (await this.cdp.getActivePage());
    const session = this.store.upsertSession({
      url: (tab && tab.url) || url,
      title: (tab && tab.title) || url,
      targetId,
      status: 'open',
      favicon: (tab && tab.faviconUrl) || null,
    });

    if (this.cdp.screencastWanted) {
      this.cdp.startScreencast(targetId).catch(() => {});
    }

    return { tab, session, tabs: updatedTabs };
  }

  async reopenSession(sessionId) {
    const ses = this.store.state.sessions.find((s) => s.id === sessionId);
    if (!ses) throw new Error('Không tìm thấy phiên duyệt web này');

    const tabs = await this.cdp.listPages();
    if (ses.targetId && tabs.some((t) => t.id === ses.targetId)) {
      await this.cdp.activateTab(ses.targetId);
      await this.syncTabs();
      return { session: ses, reused: true };
    }

    const created = await this.cdp.createTab(ses.url, true);
    await new Promise((r) => setTimeout(r, 1600));
    ses.targetId = created.id;
    ses.status = 'open';
    ses.visitCount = (ses.visitCount || 1) + 1;
    ses.lastOpenedAt = new Date().toISOString();
    await this.syncTabs();
    return { session: ses, reused: false };
  }

  async closeSessionOrTab({ sessionId = null, targetId = null } = {}) {
    await this.ensureChrome();
    const currentTabs = await this.cdp.listPages();
    let tid = targetId;
    let ses = null;

    if (sessionId) {
      ses = this.store.state.sessions.find((s) => s.id === sessionId);
      if (ses) {
        if (ses.targetId && currentTabs.some((t) => t.id === ses.targetId)) {
          tid = ses.targetId;
        } else if (ses.url) {
          const byUrl = currentTabs.find((t) => t.url === ses.url);
          if (byUrl) tid = byUrl.id;
        }
      }
    } else if (tid) {
      ses = this.store.state.sessions.find((s) => s.targetId === tid) || null;
    }

    if (!tid && !sessionId) {
      const active = await this.cdp.getActivePage();
      if (active) {
        tid = active.id;
        ses = this.store.state.sessions.find((s) => s.targetId === tid) || null;
      }
    }

    if (ses) {
      ses.status = 'closed';
      ses.targetId = null;
      ses.closedAt = new Date().toISOString();
    }

    if (tid) {
      await this.cdp.closeTab(tid);
      // Mark any other session pointing to tid as closed
      for (const other of this.store.state.sessions) {
        if (other.targetId === tid) {
          other.status = 'closed';
          other.targetId = null;
          other.closedAt = new Date().toISOString();
        }
      }
    }

    this.store.scheduleSave();
    const tabs = await this.syncTabs();
    return { tabs, session: ses, sessions: this.store.state.sessions };
  }

  async closeAllTabs() {
    await this.ensureChrome();
    const tabs = await this.cdp.listPages();
    const blank = await this.cdp.createTab('about:blank', true);
    for (const t of tabs) {
      if (t.id !== blank.id) {
        this.cdp.recentlyClosed.set(t.id, Date.now() + 6000);
        try {
          await this.cdp._fetchJson(`/json/close/${t.id}`, 'GET', 3000);
        } catch {}
      }
    }
    const now = new Date().toISOString();
    for (const ses of this.store.state.sessions) {
      if (ses.status === 'open') {
        ses.status = 'closed';
        ses.targetId = null;
        ses.closedAt = now;
      }
    }
    this.store.scheduleSave();
    const remaining = await this.syncTabs();
    return { tabs: remaining, sessions: this.store.state.sessions };
  }

  async syncTabs() {
    if (!(await this.cdp.isReady())) return [];
    const tabs = await this.cdp.listPages();
    this.store.syncOpenTabs(tabs);
    if (!this.cdp.recordingLockTargetId) {
      this.refreshViewportBounds().catch(() => {});
    }
    this.emit('tabsUpdated', tabs);
    return tabs;
  }

  parkMouseCursor() {
    this._ensureX11InputWorker();
    if (this.x11InputProc && this.x11InputProc.stdin && !this.x11InputProc.stdin.destroyed) {
      try {
        this.x11InputProc.stdin.write(
          `${JSON.stringify({ mode: 'x11', kind: 'mouse', type: 'mouseMoved', x: 1, y: 1 })}\n`
        );
      } catch {}
    }
  }

  captureX11JpegBuffer(quality = 4, region = null) {
    return new Promise((resolve, reject) => {
      const rx = region ? region.x : 0;
      const ry = region ? region.y : 0;
      const rw = region ? region.width : this.width;
      const rh = region ? region.height : this.height;
      const args = [
        '-loglevel',
        'error',
        '-f',
        'x11grab',
        '-draw_mouse',
        '1',
        '-video_size',
        `${rw}x${rh}`,
        '-i',
        `${this.display}.0+${rx},${ry}`,
        '-frames:v',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        '-q:v',
        String(quality),
        '-',
      ];
      execFile('/usr/bin/ffmpeg', args, { encoding: 'buffer', maxBuffer: 15 * 1024 * 1024, timeout: 6000 }, (err, stdout) => {
        if (err || !stdout || stdout.length === 0) {
          return reject(err || new Error('X11 capture empty'));
        }
        resolve(stdout);
      });
    });
  }

  async getStatus() {
    const cdpReady = await this.cdp.isReady();
    const tabs = cdpReady ? await this.cdp.listPages() : [];
    const activeTab = tabs.find((t) => t.active) || tabs[0] || null;
    return {
      display: this.display,
      displayAlive: this._isDisplayAlive(),
      resolution: `${this.width}x${this.height}`,
      chromeReady: cdpReady,
      cdpHealth: {
        ...this.cdp.getHealth(),
        failStreak: this.cdpFailStreak,
        autoHeals: this.autoHealCount,
      },
      audioReady: this.audioReady,
      audioSink: this.audioSinkName,
      profileDir: this.profileDir,
      openTabsCount: tabs.length,
      viewportBounds: this.viewportBounds,
      activeTab,
      tabs,
    };
  }

  async shutdown() {
    this.shuttingDown = true;
    if (this._syncTimer) clearInterval(this._syncTimer);
    await this.cdp.stopScreencast();
    this.cdp.resetAllConnections();
    if (this.x11InputProc) {
      try {
        this.x11InputProc.kill('SIGTERM');
      } catch {}
    }
    if (this.chromeProc) {
      const p = this.chromeProc;
      try {
        p.kill('SIGTERM');
      } catch {}
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 3000);
        p.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    if (this.manageDisplay && this.wmProc) {
      try {
        this.wmProc.kill('SIGTERM');
      } catch {}
    }
    if (this.manageDisplay && this.xvncProc) {
      try {
        this.xvncProc.kill('SIGTERM');
      } catch {}
    }
  }
}

module.exports = { BrowserManager };

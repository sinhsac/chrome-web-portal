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
    this.profileDir = store.dirs.profile;
    this.logsDir = store.dirs.logs;

    this.cdp = new CDPClient({ host: '127.0.0.1', port: this.cdpPort });
    this.xvncProc = null;
    this.wmProc = null;
    this.chromeProc = null;
    this.audioReady = false;
    this.shuttingDown = false;
    this._syncTimer = null;
    this._startingChrome = false;
  }

  async init() {
    this.shuttingDown = false;
    await this.ensureDisplay();
    await this.ensureAudioSink();
    await this.ensureChrome();

    this.cdp.on('screencastFrame', (frame) => this.emit('screencastFrame', frame));
    this.cdp.on('activeTabChanged', () => this.syncTabs().catch(() => {}));

    this._syncTimer = setInterval(() => {
      this.syncTabs().catch(() => {});
    }, 3500);

    await this.syncTabs();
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
    if (this._startingChrome) return;
    this._startingChrome = true;

    try {
      await this.ensureDisplay();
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
        '--disable-features=TranslateUI',
        '--autoplay-policy=no-user-gesture-required',
        '--window-position=0,0',
        `--window-size=${this.width},${this.height}`,
        '--start-maximized',
        '--disable-dev-shm-usage',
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
        this.emit('statusChanged');
        if (!this.shuttingDown) {
          console.warn(`[BrowserManager] Chrome exited (${code}), auto-restarting in 2.5s...`);
          setTimeout(() => this.ensureChrome().catch(() => {}), 2500);
        }
      });

      // Wait up to 10s for CDP ready
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (await this.cdp.isReady()) {
          break;
        }
      }
      this.emit('statusChanged');
    } finally {
      this._startingChrome = false;
    }
  }

  async restartChrome() {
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
        execFileSync('pkill', ['-f', `--user-data-dir=${this.profileDir}`], { stdio: 'ignore' });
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
    let tid = targetId;
    let ses = null;
    if (sessionId) {
      ses = this.store.state.sessions.find((s) => s.id === sessionId);
      if (ses && ses.targetId) tid = ses.targetId;
    }
    if (!tid) {
      const active = await this.cdp.getActivePage();
      if (active) tid = active.id;
    }
    if (tid) {
      await this.cdp.closeTab(tid);
    }
    if (ses) {
      ses.status = 'closed';
      ses.targetId = null;
      ses.closedAt = new Date().toISOString();
      this.store.scheduleSave();
    }
    const tabs = await this.syncTabs();
    return { tabs, session: ses };
  }

  async syncTabs() {
    if (!(await this.cdp.isReady())) return [];
    const tabs = await this.cdp.listPages();
    this.store.syncOpenTabs(tabs);
    this.emit('tabsUpdated', tabs);
    return tabs;
  }

  captureX11JpegBuffer(quality = 4) {
    return new Promise((resolve, reject) => {
      const args = [
        '-loglevel',
        'error',
        '-f',
        'x11grab',
        '-video_size',
        `${this.width}x${this.height}`,
        '-i',
        `${this.display}.0`,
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
      audioReady: this.audioReady,
      audioSink: this.audioSinkName,
      profileDir: this.profileDir,
      openTabsCount: tabs.length,
      activeTab,
      tabs,
    };
  }

  async shutdown() {
    this.shuttingDown = true;
    if (this._syncTimer) clearInterval(this._syncTimer);
    await this.cdp.stopScreencast();
    if (this.chromeProc) {
      try {
        this.chromeProc.kill('SIGTERM');
      } catch {}
    }
    if (this.wmProc) {
      try {
        this.wmProc.kill('SIGTERM');
      } catch {}
    }
    if (this.xvncProc) {
      try {
        this.xvncProc.kill('SIGTERM');
      } catch {}
    }
  }
}

module.exports = { BrowserManager };

'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { BrowserManager } = require('./browserManager');
const { CommandQueue } = require('./commandQueue');

/**
 * Manages multiple independent Chrome profiles sharing the headless X11 display
 * while isolating cookies, history, extensions, and CDP debugging ports (9229, 9230, ...).
 */
class ProfileManager extends EventEmitter {
  constructor(baseConfig, store, primaryBrowser) {
    super();
    this.baseConfig = baseConfig;
    this.store = store;
    this.profilesRoot = path.join(store.dataDir, 'profiles');
    fs.mkdirSync(this.profilesRoot, { recursive: true });

    this.instances = new Map(); // profileId -> { meta, browser, queue }
    this.activeProfileId = store.state.activeProfileId || 'default';

    // Register primary default browser
    const defaultMeta = this.store.state.profiles.find((p) => p.id === 'default') || {
      id: 'default',
      name: 'Mặc định (Chính)',
      color: '#3b82f6',
      cdpPort: Number(baseConfig.cdpPort) || 9229,
      profileDir: store.dirs.profile,
      isDefault: true,
    };
    this.instances.set('default', {
      meta: defaultMeta,
      browser: primaryBrowser,
      queue: new CommandQueue(),
    });

    if (!this.instances.has(this.activeProfileId)) {
      this.activeProfileId = 'default';
      this.store.state.activeProfileId = 'default';
    }
  }

  getActive() {
    return this.instances.get(this.activeProfileId) || this.instances.get('default');
  }

  getActiveBrowser() {
    return this.getActive().browser;
  }

  getActiveQueue() {
    return this.getActive().queue;
  }

  _nextCdpPort() {
    const used = new Set(this.store.state.profiles.map((p) => Number(p.cdpPort)));
    let port = (Number(this.baseConfig.cdpPort) || 9229) + 1;
    while (used.has(port)) port++;
    return port;
  }

  async listProfiles() {
    const results = [];
    for (const meta of this.store.state.profiles) {
      const inst = this.instances.get(meta.id);
      let running = false;
      let tabsCount = 0;
      if (inst) {
        try {
          running = await inst.browser.cdp.isReady();
          if (running) {
            const pages = await inst.browser.cdp.listPages();
            tabsCount = pages.length;
          }
        } catch {}
      }
      results.push({
        id: meta.id,
        name: meta.name,
        color: meta.color || '#3b82f6',
        cdpPort: meta.cdpPort,
        profileDir: meta.profileDir,
        isDefault: Boolean(meta.isDefault),
        active: meta.id === this.activeProfileId,
        running,
        tabsCount,
        queueDepth: inst ? inst.queue.queue.length : 0,
      });
    }
    return results;
  }

  _createInstance(meta) {
    if (this.instances.has(meta.id)) {
      return this.instances.get(meta.id);
    }
    fs.mkdirSync(meta.profileDir, { recursive: true });
    const bm = new BrowserManager(
      {
        ...this.baseConfig,
        profileId: meta.id,
        profileName: meta.name,
        profileDir: meta.profileDir,
        cdpPort: meta.cdpPort,
        manageDisplay: false, // shares :99 display & audio sink with default browser
      },
      this.store
    );
    const q = new CommandQueue();
    const entry = { meta, browser: bm, queue: q };
    this.instances.set(meta.id, entry);
    this.emit('instanceCreated', entry);
    return entry;
  }

  async createProfile({ name, color = '#10b981' }) {
    const cleanName = String(name || '').trim().slice(0, 40);
    if (!cleanName) throw new Error('Vui lòng nhập tên Profile mới.');
    const slug = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 20) || 'profile';
    const id = `${slug}_${Date.now().toString(36).slice(-4)}`;
    const cdpPort = this._nextCdpPort();
    const profileDir = path.join(this.profilesRoot, id);
    fs.mkdirSync(profileDir, { recursive: true });

    const meta = {
      id,
      name: cleanName,
      color,
      cdpPort,
      profileDir,
      isDefault: false,
      createdAt: new Date().toISOString(),
    };
    this.store.state.profiles.push(meta);
    this.store.saveNow();
    return meta;
  }

  async switchProfile(profileId) {
    const meta = this.store.state.profiles.find((p) => p.id === profileId);
    if (!meta) throw new Error('Không tìm thấy Profile Chrome này.');

    const entry = this._createInstance(meta);
    const wasRunning = await entry.browser.cdp.isReady();
    if (!wasRunning) {
      await entry.browser.init();
    } else {
      try {
        const activeTab = await entry.browser.cdp.getActivePage();
        if (activeTab) await entry.browser.cdp.activateTab(activeTab.id);
      } catch {}
    }

    this.activeProfileId = meta.id;
    this.store.state.activeProfileId = meta.id;
    this.store.saveNow();
    this.emit('activeProfileChanged', entry);
    return entry;
  }

  async stopProfile(profileId) {
    if (profileId === 'default') {
      throw new Error('Không thể tắt Profile mặc định.');
    }
    const inst = this.instances.get(profileId);
    if (!inst) return false;
    if (this.activeProfileId === profileId) {
      await this.switchProfile('default');
    }
    await inst.browser.shutdown();
    this.instances.delete(profileId);
    return true;
  }

  async deleteProfile(profileId) {
    if (profileId === 'default') {
      throw new Error('Không thể xoá Profile mặc định.');
    }
    const meta = this.store.state.profiles.find((p) => p.id === profileId);
    if (!meta) return false;
    await this.stopProfile(profileId);
    this.store.state.profiles = this.store.state.profiles.filter((p) => p.id !== profileId);
    this.store.saveNow();
    if (meta.profileDir && meta.profileDir.startsWith(this.profilesRoot)) {
      try {
        fs.rmSync(meta.profileDir, { recursive: true, force: true });
      } catch {}
    }
    return true;
  }

  async shutdownAll() {
    for (const [id, inst] of this.instances) {
      if (id !== 'default') {
        try {
          await inst.browser.shutdown();
        } catch {}
      }
    }
  }
}

module.exports = { ProfileManager };

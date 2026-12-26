'use strict';

const EventEmitter = require('events');

class SchedulerService extends EventEmitter {
  constructor(store, browser, mediaService) {
    super();
    this.store = store;
    this.browser = browser;
    this.mediaService = mediaService;
    this.timers = new Map();
    this.runningJobs = new Set();
  }

  init() {
    for (const job of this.store.state.schedules) {
      if (job.enabled) {
        this._armJob(job);
      }
    }
  }

  listJobs() {
    return this.store.state.schedules;
  }

  createJob({
    name,
    url = '',
    intervalSec = 60,
    captureMode = 'viewport', // 'viewport' | 'fullpage' | 'x11'
    reloadBeforeCapture = false,
    maxCaptures = 0, // 0 = unlimited
  }) {
    const safeInterval = Math.max(5, Math.min(86400, Number(intervalSec) || 60));
    const normalizedUrl = url ? this.browser.normalizeUrl(url) || url : '';
    const domain = normalizedUrl ? this.store.extractDomain(normalizedUrl) : 'active-tab';
    const seriesId = `series_${domain.replace(/[^a-z0-9]+/gi, '-')}_${Date.now().toString(36)}`;

    const job = {
      id: this.store.genId('job'),
      name: name || (normalizedUrl ? `Chụp ${domain} mỗi ${safeInterval}s` : `Chụp màn hình mỗi ${safeInterval}s`),
      url: normalizedUrl,
      intervalSec: safeInterval,
      captureMode,
      reloadBeforeCapture: Boolean(reloadBeforeCapture),
      maxCaptures: Math.max(0, Number(maxCaptures) || 0),
      capturedCount: 0,
      enabled: true,
      seriesId,
      lastRunAt: null,
      lastError: null,
      lastThumb: null,
      createdAt: new Date().toISOString(),
    };

    this.store.state.schedules.unshift(job);
    this.store.saveNow();
    this._armJob(job);
    // Trigger immediate first capture asynchronously
    this.runJobOnce(job.id).catch(() => {});
    this.emit('schedulesUpdated', this.store.state.schedules);
    return job;
  }

  toggleJob(jobId, enabled = null) {
    const job = this.store.state.schedules.find((j) => j.id === jobId);
    if (!job) throw new Error('Không tìm thấy lịch chụp định kỳ');
    job.enabled = enabled !== null ? Boolean(enabled) : !job.enabled;
    if (job.enabled) {
      if (job.maxCaptures > 0 && job.capturedCount >= job.maxCaptures) {
        job.capturedCount = 0; // reset if re-enabled after finishing
      }
      this._armJob(job);
    } else {
      this._disarmJob(job.id);
    }
    this.store.saveNow();
    this.emit('schedulesUpdated', this.store.state.schedules);
    return job;
  }

  stopAllJobs() {
    let count = 0;
    for (const job of this.store.state.schedules) {
      if (job.enabled) {
        job.enabled = false;
        this._disarmJob(job.id);
        count++;
      }
    }
    this.store.saveNow();
    this.emit('schedulesUpdated', this.store.state.schedules);
    return count;
  }

  deleteJob(jobId) {
    this._disarmJob(jobId);
    this.store.state.schedules = this.store.state.schedules.filter((j) => j.id !== jobId);
    this.store.saveNow();
    this.emit('schedulesUpdated', this.store.state.schedules);
  }

  _armJob(job) {
    this._disarmJob(job.id);
    const timer = setInterval(() => {
      this.runJobOnce(job.id).catch(() => {});
    }, job.intervalSec * 1000);
    this.timers.set(job.id, timer);
  }

  _disarmJob(jobId) {
    const t = this.timers.get(jobId);
    if (t) {
      clearInterval(t);
      this.timers.delete(jobId);
    }
  }

  async runJobOnce(jobId) {
    const job = this.store.state.schedules.find((j) => j.id === jobId);
    if (!job || !job.enabled) return null;
    if (this.runningJobs.has(jobId)) return null;
    this.runningJobs.add(jobId);

    try {
      await this.browser.ensureChrome();
      let targetId = null;

      if (job.url) {
        const tabs = await this.browser.cdp.listPages();
        let tab = tabs.find((t) => t.url === job.url || t.url.startsWith(job.url));
        if (!tab) {
          const opened = await this.browser.openUrl(job.url, { newTab: true });
          tab = opened.tab;
        } else if (job.captureMode === 'x11') {
          await this.browser.cdp.activateTab(tab.id);
        }
        targetId = tab ? tab.id : null;
      }

      if (job.reloadBeforeCapture) {
        const page = targetId ? { id: targetId } : await this.browser.cdp.getActivePage();
        if (page && page.id) {
          await this.browser.cdp.reloadTab(page.id);
          await new Promise((r) => setTimeout(r, 3200));
        }
      }

      const media = await this.mediaService.captureScreenshot({
        targetId,
        mode: job.captureMode,
        seriesId: job.seriesId,
        postToChat: false,
      });

      job.capturedCount = (job.capturedCount || 0) + 1;
      job.lastRunAt = new Date().toISOString();
      job.lastError = null;
      job.lastThumb = `/media/${media.thumbRelPath || media.relPath}`;

      if (job.maxCaptures > 0 && job.capturedCount >= job.maxCaptures) {
        job.enabled = false;
        this._disarmJob(job.id);
        const msg = this.store.addMessage({
          role: 'assistant',
          type: 'text',
          text: `✅ Tác vụ chụp định kỳ **${job.name}** đã hoàn thành đủ **${job.capturedCount} ảnh**. Bạn có thể vào mục **Tác vụ Ngầm** để ghép video **Timelapse MP4** chỉ với 1 click!`,
        });
        this.mediaService.emit('chatMessage', msg);
      }

      this.store.scheduleSave();
      this.emit('schedulesUpdated', this.store.state.schedules);
      return media;
    } catch (err) {
      job.lastError = err.message;
      job.lastRunAt = new Date().toISOString();
      this.store.scheduleSave();
      this.emit('schedulesUpdated', this.store.state.schedules);
      return null;
    } finally {
      this.runningJobs.delete(jobId);
    }
  }

  shutdown() {
    for (const [id] of this.timers) {
      this._disarmJob(id);
    }
  }
}

module.exports = { SchedulerService };

'use strict';

const EventEmitter = require('events');

class MissionService extends EventEmitter {
  constructor(store, browser, mediaService) {
    super();
    this.store = store;
    this.browser = browser;
    this.mediaService = mediaService;
    this.activeMission = null;
  }

  getStatus() {
    if (!this.activeMission) return { active: false };
    const m = this.activeMission;
    const elapsedSec = Math.max(0, Math.floor((Date.now() - m.startedAtMs) / 1000));
    const remainingSec = Math.max(0, m.totalDurationSec - elapsedSec);
    return {
      active: true,
      id: m.id,
      url: m.url,
      title: m.title,
      phase: m.phase, // 'opening' | 'recording' | 'Rotating segment' | 'finishing'
      totalDurationSec: m.totalDurationSec,
      segmentSec: m.segmentSec,
      currentPart: m.currentPart,
      totalParts: m.totalParts,
      closeTabOnDone: m.closeTabOnDone,
      elapsedSec,
      remainingSec,
      savedMediaIds: m.savedMediaIds,
      startedAt: m.startedAt,
    };
  }

  async startMission({
    url,
    totalDurationSec = 600, // default 10 minutes
    segmentSec = 0, // 0 = single file, >0 = split into safe MP4 chunks (e.g. 600s = 10m)
    closeTabOnDone = true,
    autoPlayMedia = true,
    region = undefined,
  } = {}) {
    if (this.activeMission) {
      throw new Error('Đang có một Nhiệm vụ Tự hành đang chạy. Hãy dừng nhiệm vụ hiện tại trước.');
    }
    if (this.mediaService.recording) {
      throw new Error('Máy chủ đang quay video thủ công. Hãy dừng quay trước khi giao Nhiệm vụ Tự hành.');
    }

    const safeTotal = Math.max(10, Math.min(6 * 3600, Number(totalDurationSec) || 600));
    const safeSeg = segmentSec > 0 ? Math.max(15, Math.min(safeTotal, Number(segmentSec))) : safeTotal;
    const totalParts = Math.max(1, Math.ceil(safeTotal / safeSeg));
    const targetUrl = url ? this.browser.normalizeUrl(url) || url : '';

    const mission = {
      id: this.store.genId('msn'),
      url: targetUrl,
      title: targetUrl || 'Tab hiện tại',
      phase: 'opening',
      totalDurationSec: safeTotal,
      segmentSec: safeSeg,
      currentPart: 1,
      totalParts,
      closeTabOnDone: Boolean(closeTabOnDone),
      autoPlayMedia: Boolean(autoPlayMedia),
      region,
      targetId: null,
      savedMediaIds: [],
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      aborted: false,
    };

    this.activeMission = mission;
    this.emit('missionStatus', this.getStatus());

    const startMsg = this.store.addMessage({
      role: 'assistant',
      type: 'text',
      text: `🛰️ **Robot bắt đầu Nhiệm vụ Tự hành**: ${
        targetUrl ? `Mở [${targetUrl}](${targetUrl}) → ` : ''
      }Quay **${Math.round(safeTotal / 60 * 10) / 10} phút**${
        totalParts > 1 ? ` (tự cắt an toàn **${totalParts} phần**)` : ''
      }${closeTabOnDone ? ' → Tự đóng Tab khi hoàn tất' : ''}. Bạn có thể tắt điện thoại hoàn toàn!`,
    });
    this.mediaService.emit('chatMessage', startMsg);

    this._executeMissionLoop(mission).catch((err) => {
      console.error('[MissionService] Error:', err.message);
    });

    return this.getStatus();
  }

  async _executeMissionLoop(mission) {
    try {
      // Phase 1: Open or focus URL & settle
      if (mission.url) {
        const opened = await this.browser.openUrl(mission.url, { newTab: true });
        mission.targetId = opened.tab?.id || opened.session?.targetId || null;
        mission.title = opened.session?.title || mission.url;
        this.emit('missionStatus', this.getStatus());
        await new Promise((r) => setTimeout(r, 3800));
      } else {
        const active = await this.browser.cdp.getActivePage();
        mission.targetId = active?.id || null;
        mission.title = active?.title || 'Active Tab';
      }

      if (mission.aborted) return;

      // Optional smart media unmute / play & popup Escape
      if (mission.autoPlayMedia && mission.targetId) {
        try {
          await this.browser.cdp.withPageConnection(mission.targetId, async (conn) => {
            await conn.send('Runtime.evaluate', {
              expression: `(() => {
                document.querySelectorAll('video').forEach(v => {
                  try { v.muted = false; v.play().catch(() => {}); } catch {}
                });
              })()`,
            });
          });
        } catch {}
      }

      // Phase 2: Segmented or single FFmpeg recording loop
      let remaining = mission.totalDurationSec;
      let part = 1;

      while (remaining > 0 && !mission.aborted) {
        const chunkSec = Math.min(remaining, mission.segmentSec);
        mission.currentPart = part;
        mission.phase = 'recording';
        this.emit('missionStatus', this.getStatus());

        await this.mediaService.startRecording({
          maxDurationSec: 0, // controlled cleanly by MissionService
          region: mission.region,
        });

        // Wait chunkSec in 500ms steps so abort responds quickly
        const chunkEndMs = Date.now() + chunkSec * 1000;
        while (Date.now() < chunkEndMs && !mission.aborted && this.mediaService.recording) {
          await new Promise((r) => setTimeout(r, 500));
          this.emit('missionStatus', this.getStatus());
        }

        if (this.mediaService.recording) {
          mission.phase = part < mission.totalParts && !mission.aborted ? 'rotating' : 'finishing';
          this.emit('missionStatus', this.getStatus());
          const saved = await this.mediaService.stopRecording();
          if (saved && saved.id) {
            mission.savedMediaIds.push(saved.id);
          }
        }

        remaining -= chunkSec;
        part += 1;
      }

      // Phase 3: Auto-close tab if configured
      if (mission.closeTabOnDone && mission.targetId) {
        try {
          await this.browser.closeSessionOrTab({ targetId: mission.targetId });
        } catch {}
      }

      const doneText = mission.aborted
        ? `⏹️ Đã dừng Nhiệm vụ Tự hành sớm (đã lưu an toàn **${mission.savedMediaIds.length} file MP4**${
            mission.closeTabOnDone ? ' & đóng Tab' : ''
          }).`
        : `✅ **Hoàn tất Nhiệm vụ Tự hành!** Đã lưu **${mission.savedMediaIds.length} video MP4** vào \`/media/DATA/mybrowser/recordings\`${
            mission.closeTabOnDone ? ' và tự động đóng Tab giải phóng RAM' : ''
          }.`;

      const doneMsg = this.store.addMessage({
        role: 'assistant',
        type: 'text',
        text: doneText,
      });
      this.mediaService.emit('chatMessage', doneMsg);
    } catch (err) {
      const errMsg = this.store.addMessage({
        role: 'assistant',
        type: 'text',
        text: `⚠️ Nhiệm vụ Tự hành gặp sự cố: ${err.message}`,
      });
      this.mediaService.emit('chatMessage', errMsg);
    } finally {
      this.activeMission = null;
      this.emit('missionStatus', { active: false });
    }
  }

  async stopMission({ discardCurrent = false } = {}) {
    if (!this.activeMission) return { active: false };
    this.activeMission.aborted = true;
    if (this.mediaService.recording) {
      if (discardCurrent) {
        await this.mediaService.cancelRecording();
      } else {
        await this.mediaService.stopRecording();
      }
    }
    return { active: false };
  }
}

module.exports = { MissionService };

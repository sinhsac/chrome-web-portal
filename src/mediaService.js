'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { spawn, execFile } = require('child_process');

class MediaService extends EventEmitter {
  constructor(store, browser) {
    super();
    this.store = store;
    this.browser = browser;
    this.recording = null; // active recording state
    this._tickTimer = null;
    this._stopTimer = null;
  }

  _timestampSlug() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(
      d.getMinutes()
    )}${pad(d.getSeconds())}`;
  }

  _safeSlug(str, maxLen = 32) {
    return (
      String(str || 'browser')
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, maxLen) || 'browser'
    );
  }

  _execFFmpeg(args, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      execFile('/usr/bin/ffmpeg', args, { timeout: timeoutMs }, (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        resolve({ stdout, stderr });
      });
    });
  }

  async _generateImageThumb(srcAbs, thumbAbs) {
    await this._execFFmpeg(
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        srcAbs,
        '-vf',
        "scale=480:-2:force_original_aspect_ratio=decrease,crop='min(iw,480)':'min(ih,360)':0:0",
        '-frames:v',
        '1',
        '-q:v',
        '5',
        thumbAbs,
      ],
      15000
    );
  }

  async _probeVideoDuration(fileAbs) {
    return new Promise((resolve) => {
      execFile(
        '/usr/bin/ffprobe',
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', fileAbs],
        { timeout: 8000 },
        (err, stdout) => {
          if (err) return resolve(null);
          const v = parseFloat(String(stdout || '').trim());
          resolve(Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
        }
      );
    });
  }

  normalizeRegion(region) {
    if (!region || typeof region !== 'object') return null;
    const maxW = this.browser.width || 1920;
    const maxH = this.browser.height || 1080;

    let x = Math.max(0, Math.min(maxW - 64, Math.floor(Number(region.x) || 0)));
    let y = Math.max(0, Math.min(maxH - 64, Math.floor(Number(region.y) || 0)));
    // Align to even pixel coordinates for crisp YUV420p H.264 blocks
    x -= x % 2;
    y -= y % 2;

    let width = Math.max(64, Math.min(maxW - x, Math.floor(Number(region.width) || 0)));
    let height = Math.max(64, Math.min(maxH - y, Math.floor(Number(region.height) || 0)));
    width -= width % 2;
    height -= height % 2;

    if (width < 64 || height < 64) return null;
    if (x === 0 && y === 0 && width >= maxW && height >= maxH) return null;

    return { x, y, width, height };
  }

  // ---- Screenshots (Viewport, Full-Page, Region, or Full X11 Display) ----
  async captureScreenshot({
    targetId = null,
    mode = 'viewport', // 'viewport' | 'fullpage' | 'x11' | 'region'
    region = null,
    seriesId = null,
    postToChat = false,
  } = {}) {
    await this.browser.ensureChrome();
    const active = targetId
      ? (await this.browser.cdp.listPages()).find((p) => p.id === targetId) ||
        (await this.browser.cdp.getActivePage())
      : await this.browser.cdp.getActivePage();

    const effectiveRegion =
      this.normalizeRegion(region) ||
      (mode === 'region' ? this.normalizeRegion(this.store.state.settings.recordRegion) : null);

    let buffer;
    let width = effectiveRegion ? effectiveRegion.width : this.browser.width;
    let height = effectiveRegion ? effectiveRegion.height : this.browser.height;
    let title = (active && active.title) || 'Chrome Screen';
    let url = (active && active.url) || '';

    if (effectiveRegion) {
      buffer = await this.browser.captureX11JpegBuffer(2, effectiveRegion);
    } else if (mode === 'x11' || !active) {
      buffer = await this.browser.captureX11JpegBuffer(2);
    } else {
      try {
        const shot = await this.browser.cdp.captureTabScreenshot(active.id, {
          fullPage: mode === 'fullpage',
          format: 'jpeg',
          quality: 90,
        });
        buffer = shot.buffer;
        width = shot.width;
        height = shot.height;
        title = shot.title || title;
        url = shot.url || url;
      } catch {
        // Instant fallback to X11 screen grab for chrome://, PDF viewer, or SSL interstitial tabs
        buffer = await this.browser.captureX11JpegBuffer(2);
      }
    }

    const domainSlug = this._safeSlug(this.store.extractDomain(url));
    const ts = this._timestampSlug();
    const suffix = Math.random().toString(36).slice(2, 6);
    const filename = `snap_${domainSlug}_${mode}_${ts}_${suffix}.jpg`;
    const thumbFilename = `thumb_${filename}`;
    const absPath = path.join(this.store.dirs.screenshots, filename);
    const thumbAbs = path.join(this.store.dirs.screenshots, thumbFilename);

    fs.writeFileSync(absPath, buffer);
    let thumbRelPath = `screenshots/${filename}`;
    try {
      await this._generateImageThumb(absPath, thumbAbs);
      thumbRelPath = `screenshots/${thumbFilename}`;
    } catch {
      // fallback to full image
    }

    const stat = fs.statSync(absPath);
    const media = this.store.addMedia({
      type: 'screenshot',
      filename,
      relPath: `screenshots/${filename}`,
      thumbRelPath,
      sizeBytes: stat.size,
      width,
      height,
      url,
      title,
      seriesId,
      captureMode: mode,
    });

    // Update session thumbnail if matching
    if (active) {
      this.store.upsertSession({
        url,
        title,
        targetId: active.id,
        status: 'open',
        thumbnail: `/media/${thumbRelPath}`,
      });
    }

    if (postToChat) {
      const modeLabel = effectiveRegion
        ? `Vùng chọn (${effectiveRegion.width}×${effectiveRegion.height})`
        : mode === 'fullpage'
        ? 'Toàn trang cuộn dài'
        : mode === 'x11'
        ? 'Toàn màn hình X11'
        : 'Khung nhìn Tab';
      const msg = this.store.addMessage({
        role: 'assistant',
        type: 'media',
        text: `📸 Đã chụp ảnh **${modeLabel}** — [${title || url}](${url || '#'})`,
        media,
      });
      this.emit('chatMessage', msg);
    }

    this.emit('mediaCreated', media);
    return media;
  }

  // ---- Export PDF ----
  async capturePdf({ targetId = null, postToChat = true } = {}) {
    await this.browser.ensureChrome();
    const res = await this.browser.cdp.exportTabPdf(targetId);
    const domainSlug = this._safeSlug(this.store.extractDomain(res.url));
    const ts = this._timestampSlug();
    const filename = `page_${domainSlug}_${ts}.pdf`;
    const absPath = path.join(this.store.dirs.pdfs, filename);

    fs.writeFileSync(absPath, res.buffer);
    const stat = fs.statSync(absPath);

    const media = this.store.addMedia({
      type: 'pdf',
      filename,
      relPath: `pdfs/${filename}`,
      sizeBytes: stat.size,
      url: res.url,
      title: res.title || filename,
    });

    if (postToChat) {
      const msg = this.store.addMessage({
        role: 'assistant',
        type: 'media',
        text: `📄 Đã xuất PDF cho trang **${res.title || res.url}**`,
        media,
      });
      this.emit('chatMessage', msg);
    }

    this.emit('mediaCreated', media);
    return media;
  }

  // ---- Background FFmpeg Video Recording ----
  getRecordingStatus() {
    if (!this.recording) {
      return { active: false };
    }
    const nowMs = Date.now();
    const elapsedSec = Math.max(0, Math.round((nowMs - this.recording.startedAtMs) / 1000));
    let currentBytes = 0;
    try {
      if (fs.existsSync(this.recording.absPath)) {
        currentBytes = fs.statSync(this.recording.absPath).size;
      }
    } catch {}

    let writeKbps = this.recording.lastKbps || 0;
    const dtSec = (nowMs - (this.recording.lastProbeMs || this.recording.startedAtMs)) / 1000;
    if (dtSec >= 0.9) {
      const dBytes = Math.max(0, currentBytes - (this.recording.lastProbeBytes || 0));
      writeKbps = Math.round(dBytes / 1024 / dtSec);
      this.recording.lastProbeMs = nowMs;
      this.recording.lastProbeBytes = currentBytes;
      this.recording.lastKbps = writeKbps;
    }

    return {
      active: true,
      id: this.recording.id,
      filename: this.recording.filename,
      fps: this.recording.fps,
      quality: this.recording.quality || 'hq',
      crf: this.recording.crf || 19,
      withAudio: this.recording.withAudio,
      startedAt: this.recording.startedAt,
      elapsedSec,
      maxDurationSec: this.recording.maxDurationSec,
      splitEverySec: this.recording.splitEverySec || 0,
      segmentIndex: this.recording.segmentIndex || 1,
      seriesId: this.recording.seriesId || null,
      currentBytes,
      writeKbps,
      region: this.recording.region || null,
      width: this.recording.width,
      height: this.recording.height,
      url: this.recording.url,
      title: this.recording.title,
    };
  }

  async startRecording({
    maxDurationSec = 0, // 0 = manual stop (unlimited, capped safely at 6 hours)
    splitEverySec = 0, // >0 = auto-rotate to a new MP4 file every N seconds (e.g., 300=5m, 600=10m)
    fps = null,
    quality = null, // 'ultra' (CRF 17) | 'hq' (CRF 19) | 'standard' (CRF 23)
    withAudio = null,
    region = undefined,
    _segmentIndex = 1,
    _seriesId = null,
  } = {}) {
    if (this.recording) {
      throw new Error('Đang có một phiên quay video đang chạy. Hãy bấm Dừng trước khi quay phiên mới.');
    }

    await this.browser.ensureChrome();
    this.browser.parkMouseCursor();
    const active = await this.browser.cdp.getActivePage();
    // Engage CDP Focus Emulation & freeze background tabs so Chrome renders video at max HD & steady FPS!
    await this.browser.cdp.enterRecordingLock(active?.id || null);

    const url = (active && active.url) || '';
    const title = (active && active.title) || 'Chrome Recording';
    const domainSlug = this._safeSlug(this.store.extractDomain(url));
    const ts = this._timestampSlug();

    const activeRegion =
      region !== undefined
        ? this.normalizeRegion(region)
        : this.normalizeRegion(this.store.state.settings.recordRegion);

    const recX = activeRegion ? activeRegion.x : 0;
    const recY = activeRegion ? activeRegion.y : 0;
    const recW = activeRegion ? activeRegion.width : this.browser.width;
    const recH = activeRegion ? activeRegion.height : this.browser.height;

    const filename = activeRegion
      ? `rec_${domainSlug}_${recW}x${recH}_${ts}.mp4`
      : `rec_${domainSlug}_${ts}.mp4`;
    const absPath = path.join(this.store.dirs.recordings, filename);

    const targetFps = Math.max(5, Math.min(60, Number(fps) || this.store.state.settings.defaultFps || 30));
    const qMode = quality || this.store.state.settings.videoQuality || 'hq';
    const crf = qMode === 'ultra' ? 17 : qMode === 'standard' ? 23 : 19;
    const audioBitrate = qMode === 'standard' ? '128k' : '192k';

    const wantAudio =
      withAudio !== null ? Boolean(withAudio) : Boolean(this.store.state.settings.recordAudio);
    const useAudio = wantAudio && this.browser.audioReady;

    const ffArgs = [
      '-y',
      '-loglevel',
      'warning',
      '-thread_queue_size',
      '2048',
      '-f',
      'x11grab',
      '-framerate',
      String(targetFps),
      '-video_size',
      `${recW}x${recH}`,
      '-draw_mouse',
      '0',
      '-i',
      `${this.browser.display}.0+${recX},${recY}`,
    ];

    if (useAudio) {
      ffArgs.push(
        '-thread_queue_size',
        '2048',
        '-f',
        'pulse',
        '-i',
        `${this.browser.audioSinkName}.monitor`
      );
    }

    ffArgs.push(
      '-fps_mode',
      'cfr',
      '-c:v',
      'libx264',
      '-preset',
      'superfast',
      '-crf',
      String(crf),
      '-profile:v',
      'high',
      '-level',
      '4.2',
      '-pix_fmt',
      'yuv420p',
      '-g',
      String(targetFps * 2),
      '-movflags',
      '+faststart'
    );

    if (useAudio) {
      ffArgs.push(
        '-c:a',
        'aac',
        '-b:a',
        audioBitrate,
        '-ar',
        '48000',
        '-ac',
        '2',
        '-af',
        'aresample=async=1000:first_pts=0'
      );
    }

    ffArgs.push(absPath);

    const logPath = path.join(this.store.dirs.logs, 'ffmpeg-record.log');
    const logFd = fs.openSync(logPath, 'a');

    const proc = spawn('/usr/bin/ffmpeg', ffArgs, {
      env: { ...process.env, DISPLAY: this.browser.display },
      stdio: ['pipe', logFd, logFd],
    });
    fs.closeSync(logFd);

    const recId = this.store.genId('rec');
    const safeMaxSec = maxDurationSec > 0 ? Math.min(maxDurationSec, 6 * 3600) : 0;
    const safeSplitSec = splitEverySec > 0 ? Math.max(30, Math.min(splitEverySec, 3600)) : 0;
    const seriesId = safeSplitSec > 0 ? _seriesId || this.store.genId('seg') : null;

    this.recording = {
      id: recId,
      proc,
      filename,
      absPath,
      fps: targetFps,
      quality: qMode,
      crf,
      withAudio: useAudio,
      region: activeRegion,
      width: recW,
      height: recH,
      url,
      title,
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      maxDurationSec: safeMaxSec,
      splitEverySec: safeSplitSec,
      segmentIndex: _segmentIndex,
      seriesId,
      _autoRotate: false,
      stopping: false,
    };

    proc.once('exit', (code, signal) => {
      this._finalizeRecording(code, signal).catch((err) => {
        console.error('[MediaService] Finalize recording error:', err.message);
      });
    });

    this._tickTimer = setInterval(() => {
      this.emit('recordingStatus', this.getRecordingStatus());
    }, 1000);

    if (this._splitTimer) {
      clearTimeout(this._splitTimer);
      this._splitTimer = null;
    }

    if (safeSplitSec > 0) {
      this._splitTimer = setTimeout(() => {
        if (this.recording && this.recording.id === recId && !this.recording.stopping && !this.recording.cancelled) {
          this.recording._autoRotate = true;
          this.stopRecording().catch(() => {});
        }
      }, safeSplitSec * 1000);
    }

    if (safeMaxSec > 0) {
      this._stopTimer = setTimeout(() => {
        this.stopRecording().catch(() => {});
      }, safeMaxSec * 1000);
    }

    this.emit('recordingStatus', this.getRecordingStatus());
    return this.getRecordingStatus();
  }

  async stopRecording() {
    if (!this.recording) {
      return null;
    }
    if (this.recording.stopping) {
      return this.recording.donePromise;
    }
    this.recording.stopping = true;
    const rec = this.recording;

    rec.donePromise = new Promise((resolve) => {
      rec.resolveStop = resolve;
    });

    try {
      // Send 'q' to ffmpeg stdin and SIGINT for clean MP4 trailer & +faststart finalization
      if (rec.proc.stdin && !rec.proc.stdin.destroyed) {
        rec.proc.stdin.write('q\n');
      }
      setTimeout(() => {
        if (this.recording && this.recording.id === rec.id) {
          try {
            rec.proc.kill('SIGINT');
          } catch {}
        }
      }, 600);
      setTimeout(() => {
        if (this.recording && this.recording.id === rec.id) {
          try {
            rec.proc.kill('SIGTERM');
          } catch {}
        }
      }, 6000);
    } catch {
      // ignore
    }

    return rec.donePromise;
  }

  async cancelRecording() {
    if (!this.recording) return { cancelled: false };
    const rec = this.recording;
    rec.cancelled = true;
    rec.stopping = true;
    try {
      rec.proc.kill('SIGKILL');
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
    try {
      if (fs.existsSync(rec.absPath)) fs.unlinkSync(rec.absPath);
    } catch {}
    return { cancelled: true };
  }

  async _finalizeRecording() {
    const rec = this.recording;
    if (!rec) return null;
    this.recording = null;

    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    if (this._stopTimer) {
      clearTimeout(this._stopTimer);
      this._stopTimer = null;
    }
    if (this._splitTimer) {
      clearTimeout(this._splitTimer);
      this._splitTimer = null;
    }

    // Release CDP Focus Emulation & unfreeze background tabs
    this.browser.cdp.exitRecordingLock().catch(() => {});

    this.emit('recordingStatus', { active: false });

    if (rec.cancelled) {
      try {
        if (fs.existsSync(rec.absPath)) fs.unlinkSync(rec.absPath);
      } catch {}
      if (rec.resolveStop) rec.resolveStop(null);
      return null;
    }

    if (!fs.existsSync(rec.absPath)) {
      if (rec.resolveStop) rec.resolveStop(null);
      return null;
    }

    const stat = fs.statSync(rec.absPath);
    if (stat.size < 1024) {
      try {
        fs.unlinkSync(rec.absPath);
      } catch {}
      if (rec.resolveStop) rec.resolveStop(null);
      return null;
    }

    const thumbFilename = `${rec.filename.replace(/\.mp4$/, '')}.jpg`;
    const thumbAbs = path.join(this.store.dirs.recordings, thumbFilename);
    let thumbRelPath = null;
    try {
      await this._execFFmpeg(
        [
          '-y',
          '-loglevel',
          'error',
          '-ss',
          '00:00:00.500',
          '-i',
          rec.absPath,
          '-frames:v',
          '1',
          '-vf',
          'scale=480:-2',
          '-q:v',
          '4',
          thumbAbs,
        ],
        15000
      );
      if (fs.existsSync(thumbAbs)) {
        thumbRelPath = `recordings/${thumbFilename}`;
      }
    } catch {
      // ignore
    }

    const probedDuration = await this._probeVideoDuration(rec.absPath);
    const fallbackDuration = Math.max(1, Math.round((Date.now() - rec.startedAtMs) / 1000));

    const segTag = rec.splitEverySec > 0 ? ` · Phần #${rec.segmentIndex}` : '';
    const media = this.store.addMedia({
      type: 'video',
      filename: rec.filename,
      relPath: `recordings/${rec.filename}`,
      thumbRelPath,
      sizeBytes: stat.size,
      durationSec: probedDuration || fallbackDuration,
      width: rec.width || this.browser.width,
      height: rec.height || this.browser.height,
      url: rec.url,
      title: rec.splitEverySec > 0 ? `${rec.title} (#${rec.segmentIndex})` : rec.title,
      seriesId: rec.seriesId || null,
      withAudio: rec.withAudio,
    });

    const regionTag = rec.region ? `, vùng ${rec.region.width}×${rec.region.height}` : '';
    const msg = this.store.addMessage({
      role: 'assistant',
      type: 'media',
      text: `🎬 Đã lưu video quay màn hình (**${media.durationSec}s**, ${(stat.size / (1024 * 1024)).toFixed(
        2
      )} MB${regionTag}${segTag}${rec.withAudio ? ', có âm thanh' : ''}) — **${rec.title}**`,
      media,
    });

    this.emit('mediaCreated', media);
    this.emit('chatMessage', msg);

    if (rec.resolveStop) rec.resolveStop(media);

    // Seamless auto-rotate to next MP4 segment when splitEverySec triggered
    if (rec._autoRotate && !rec.cancelled && rec.splitEverySec > 0) {
      this.startRecording({
        maxDurationSec: 0,
        splitEverySec: rec.splitEverySec,
        fps: rec.fps,
        quality: rec.quality,
        withAudio: rec.withAudio,
        region: rec.region,
        _segmentIndex: (rec.segmentIndex || 1) + 1,
        _seriesId: rec.seriesId,
      }).catch((err) => {
        console.error('[MediaService] Auto-rotate next segment failed:', err.message);
      });
    }

    return media;
  }

  // ---- 1-Click Timelapse MP4 Generator from Periodic Screenshots ----
  async buildTimelapse({ seriesId, fps = 8 } = {}) {
    const shots = this.store.state.media
      .filter((m) => m.type === 'screenshot' && (!seriesId || m.seriesId === seriesId))
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    if (shots.length < 2) {
      throw new Error('Cần ít nhất 2 ảnh chụp trong chuỗi để ghép video Timelapse.');
    }

    const validFiles = shots
      .map((s) => path.join(this.store.dataDir, s.relPath))
      .filter((p) => fs.existsSync(p));

    if (validFiles.length < 2) {
      throw new Error('Không tìm thấy đủ file ảnh trên ổ đĩa để ghép Timelapse.');
    }

    const safeFps = Math.max(1, Math.min(30, Number(fps) || 8));
    const frameDur = (1 / safeFps).toFixed(4);
    const ts = this._timestampSlug();
    const slug = this._safeSlug(seriesId || shots[0].domain || 'timelapse');
    const listFile = path.join(this.store.dirs.state, `concat_${ts}.txt`);
    const outFilename = `timelapse_${slug}_${ts}.mp4`;
    const outAbs = path.join(this.store.dirs.timelapses, outFilename);

    const lines = [];
    for (const f of validFiles) {
      const escaped = f.replace(/'/g, "'\\''");
      lines.push(`file '${escaped}'`);
      lines.push(`duration ${frameDur}`);
    }
    // Repeat last file per FFmpeg concat demuxer requirement
    lines.push(`file '${validFiles[validFiles.length - 1].replace(/'/g, "'\\''")}'`);
    fs.writeFileSync(listFile, lines.join('\n'), 'utf8');

    try {
      await this._execFFmpeg(
        [
          '-y',
          '-loglevel',
          'error',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          listFile,
          '-vf',
          'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '22',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          outAbs,
        ],
        180000
      );
    } finally {
      try {
        fs.unlinkSync(listFile);
      } catch {}
    }

    const stat = fs.statSync(outAbs);
    const thumbFilename = `${outFilename.replace(/\.mp4$/, '')}.jpg`;
    const thumbAbs = path.join(this.store.dirs.timelapses, thumbFilename);
    let thumbRelPath = shots[shots.length - 1].thumbRelPath || null;
    try {
      await this._generateImageThumb(validFiles[validFiles.length - 1], thumbAbs);
      thumbRelPath = `timelapses/${thumbFilename}`;
    } catch {}

    const durationSec = await this._probeVideoDuration(outAbs);
    const media = this.store.addMedia({
      type: 'timelapse',
      filename: outFilename,
      relPath: `timelapses/${outFilename}`,
      thumbRelPath,
      sizeBytes: stat.size,
      durationSec: durationSec || Math.round((validFiles.length / safeFps) * 10) / 10,
      width: 1920,
      height: 1080,
      url: shots[shots.length - 1].url || '',
      title: `Timelapse (${validFiles.length} ảnh @ ${safeFps}fps)`,
      seriesId: seriesId || 'all',
    });

    const msg = this.store.addMessage({
      role: 'assistant',
      type: 'media',
      text: `🎞️ Đã ghép xong video **Timelapse MP4** từ **${validFiles.length} ảnh** (${media.durationSec}s)`,
      media,
    });

    this.emit('mediaCreated', media);
    this.emit('chatMessage', msg);
    return media;
  }
}

module.exports = { MediaService };

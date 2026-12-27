'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const { EventEmitter } = require('events');

/**
 * Offline per-video OCR Indexer (Tesseract, low-CPU nice -n 15, single-thread)
 * + Lossless MP4 Trimmer (ffmpeg -c copy -movflags +faststart).
 *
 * Designed for Intel Ivy Bridge / non-AVX2 CPUs (e.g., i5-3570) with zero API cost
 * and zero interference with active recordings.
 */
class OcrService extends EventEmitter {
  constructor({ dataDir, stateStore }) {
    super();
    this.dataDir = dataDir;
    this.stateStore = stateStore;
    this.jobs = new Map(); // mediaId -> job status object
    this._cancels = new Set();
    this._detectCapabilities();
  }

  _detectCapabilities() {
    this.tesseractPath = null;
    this.languages = [];
    try {
      const bin = execFileSync('which', ['tesseract'], { encoding: 'utf8' }).trim();
      if (bin) {
        this.tesseractPath = bin;
        const langOut = execFileSync(bin, ['--list-langs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        this.languages = langOut
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s && !s.startsWith('List of available'));
      }
    } catch {
      this.tesseractPath = null;
      this.languages = [];
    }
  }

  getCapabilities() {
    this._detectCapabilities();
    const hasVie = this.languages.includes('vie');
    const hasEng = this.languages.includes('eng');
    const recommendedLang = hasVie && hasEng ? 'vie+eng' : hasVie ? 'vie' : hasEng ? 'eng' : this.languages[0] || 'eng';
    return {
      engine: 'tesseract',
      tesseractAvailable: Boolean(this.tesseractPath),
      tesseractPath: this.tesseractPath,
      languages: this.languages,
      recommendedLang,
      installCommand: 'sudo apt install -y tesseract-ocr tesseract-ocr-vie tesseract-ocr-eng',
    };
  }

  getJobStatus(mediaId) {
    return this.jobs.get(mediaId) || { mediaId, status: 'idle', done: 0, total: 0, percent: 0, found: 0 };
  }

  cancelJob(mediaId) {
    this._cancels.add(mediaId);
    const job = this.jobs.get(mediaId);
    if (job && job.status === 'running') {
      job.status = 'cancelling';
      this.emit('progress', { ...job });
    }
    return this.getJobStatus(mediaId);
  }

  _normalizeText(raw) {
    return String(raw || '')
      .replace(/\s+/g, ' ')
      .replace(/[^\p{L}\p{N}\s:.,/!?%()\-+'"@#&]/gu, '')
      .trim();
  }

  _dedupeKey(txt) {
    return txt.toLowerCase().replace(/[^a-z0-9\p{L}]/gu, '').slice(0, 120);
  }

  _probeDuration(absPath) {
    return new Promise((resolve) => {
      execFile(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', absPath],
        { timeout: 15000 },
        (err, stdout) => {
          if (err) return resolve(0);
          const d = parseFloat(String(stdout || '').trim());
          resolve(Number.isFinite(d) && d > 0 ? d : 0);
        }
      );
    });
  }

  _probeDimensions(absPath) {
    return new Promise((resolve) => {
      execFile(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height',
          '-of',
          'csv=s=x:p=0',
          absPath,
        ],
        { timeout: 15000 },
        (err, stdout) => {
          if (err) return resolve({ width: 1280, height: 720 });
          const [w, h] = String(stdout || '')
            .trim()
            .split('x')
            .map(Number);
          resolve({ width: w > 0 ? w : 1280, height: h > 0 ? h : 720 });
        }
      );
    });
  }

  _runFfmpegExtract(inputPath, outPattern, { intervalSec, roi }) {
    return new Promise((resolve, reject) => {
      const filters = [`fps=1/${intervalSec}`];
      if (roi && roi.w > 0 && roi.h > 0) {
        filters.push(`crop=${Math.round(roi.w)}:${Math.round(roi.h)}:${Math.max(0, Math.round(roi.x || 0))}:${Math.max(0, Math.round(roi.y || 0))}`);
      }
      // Scale down huge frames slightly to keep OCR fast & clean while keeping text readable
      filters.push("scale='min(1280,iw)':-2");
      filters.push('format=gray');

      const args = [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        inputPath,
        '-vf',
        filters.join(','),
        '-q:v',
        '4',
        outPattern,
      ];
      const proc = spawn('nice', ['-n', '15', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', (d) => (stderr += d.toString()));
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg extract failed (${code}): ${stderr.trim().slice(0, 240)}`));
      });
    });
  }

  _runTesseractFrame(imgPath, lang) {
    return new Promise((resolve) => {
      const proc = spawn(
        'nice',
        ['-n', '15', this.tesseractPath, imgPath, 'stdout', '-l', lang, '--psm', '6'],
        {
          env: { ...process.env, OMP_THREAD_LIMIT: '1' },
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      let out = '';
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {}
        resolve('');
      }, 20000);
      proc.stdout.on('data', (d) => (out += d.toString()));
      proc.on('error', () => {
        clearTimeout(timer);
        resolve('');
      });
      proc.on('close', () => {
        clearTimeout(timer);
        resolve(out);
      });
    });
  }

  startIndexJob(mediaId, { intervalSec = 15, lang = null, roi = null } = {}) {
    const caps = this.getCapabilities();
    if (!caps.tesseractAvailable) {
      const err = new Error(`Chưa cài Tesseract OCR. Chạy: ${caps.installCommand}`);
      err.status = 503;
      err.installCommand = caps.installCommand;
      throw err;
    }

    const existing = this.jobs.get(mediaId);
    if (existing && existing.status === 'running') {
      return existing;
    }

    const item = this.stateStore.state.media.find((m) => m.id === mediaId);
    if (!item || (item.type !== 'video' && item.type !== 'timelapse')) {
      const err = new Error('Không tìm thấy video hợp lệ để index OCR.');
      err.status = 404;
      throw err;
    }

    const absPath = path.join(this.dataDir, item.relPath);
    if (!absPath.startsWith(this.dataDir) || !fs.existsSync(absPath)) {
      const err = new Error('File video không tồn tại trên ổ đĩa.');
      err.status = 404;
      throw err;
    }

    const step = Math.max(2, Math.min(120, Math.round(Number(intervalSec) || 15)));
    const useLang = lang && caps.languages.length > 0 ? lang : caps.recommendedLang;

    this._cancels.delete(mediaId);
    const job = {
      mediaId,
      status: 'running',
      phase: 'extracting',
      intervalSec: step,
      lang: useLang,
      done: 0,
      total: 0,
      percent: 0,
      found: 0,
      currentSec: 0,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.jobs.set(mediaId, job);
    this.emit('progress', { ...job });

    // Run asynchronously in background
    this._executeIndexJob(job, absPath, step, useLang, roi).catch((err) => {
      job.status = 'error';
      job.error = err.message || String(err);
      job.finishedAt = new Date().toISOString();
      this.emit('progress', { ...job });
    });

    return job;
  }

  async _executeIndexJob(job, absPath, intervalSec, lang, roi) {
    const tmpDir = path.join(this.dataDir, 'logs', `ocr_tmp_${job.mediaId}_${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      const outPattern = path.join(tmpDir, 'frame_%05d.jpg');
      await this._runFfmpegExtract(absPath, outPattern, { intervalSec, roi });

      if (this._cancels.has(job.mediaId)) {
        job.status = 'cancelled';
        job.finishedAt = new Date().toISOString();
        this.emit('progress', { ...job });
        return;
      }

      const files = fs
        .readdirSync(tmpDir)
        .filter((f) => f.endsWith('.jpg'))
        .sort();

      job.phase = 'ocr';
      job.total = files.length;
      job.percent = files.length > 0 ? 5 : 100;
      this.emit('progress', { ...job });

      const entries = [];
      let prevKey = '';

      for (let i = 0; i < files.length; i += 1) {
        if (this._cancels.has(job.mediaId)) {
          job.status = 'cancelled';
          job.finishedAt = new Date().toISOString();
          this.emit('progress', { ...job });
          return;
        }

        const timeSec = i * intervalSec;
        const imgPath = path.join(tmpDir, files[i]);
        const raw = await this._runTesseractFrame(imgPath, lang);
        const text = this._normalizeText(raw);

        if (text.length >= 2) {
          const key = this._dedupeKey(text);
          if (key && key !== prevKey) {
            entries.push({ timeSec, text });
            prevKey = key;
          }
        }

        job.done = i + 1;
        job.currentSec = timeSec;
        job.found = entries.length;
        job.percent = Math.min(99, Math.round(((i + 1) / files.length) * 100));
        this.emit('progress', { ...job });
      }

      this.stateStore.replaceVideoOcrIndex(job.mediaId, entries);
      job.status = 'done';
      job.phase = 'done';
      job.percent = 100;
      job.found = entries.length;
      job.finishedAt = new Date().toISOString();
      this.emit('progress', { ...job });
    } finally {
      this._cancels.delete(job.mediaId);
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }

  async trimVideo(mediaId, { startSec = 0, endSec = null, title = '', deleteOriginal = false } = {}) {
    const item = this.stateStore.state.media.find((m) => m.id === mediaId);
    if (!item || (item.type !== 'video' && item.type !== 'timelapse')) {
      const err = new Error('Không tìm thấy video để cắt.');
      err.status = 404;
      throw err;
    }

    const inputAbs = path.join(this.dataDir, item.relPath);
    if (!inputAbs.startsWith(this.dataDir) || !fs.existsSync(inputAbs)) {
      const err = new Error('File video gốc không tồn tại trên ổ đĩa.');
      err.status = 404;
      throw err;
    }

    const fullDur = item.durationSec || (await this._probeDuration(inputAbs));
    const start = Math.max(0, Number(startSec) || 0);
    const end = endSec !== null && endSec !== undefined && endSec !== '' ? Number(endSec) : fullDur;
    if (!Number.isFinite(end) || end <= start + 0.5) {
      const err = new Error('Khoảng cắt không hợp lệ (Điểm cuối phải lớn hơn điểm đầu tối thiểu 0.5s).');
      err.status = 400;
      throw err;
    }

    const recDir = path.dirname(inputAbs);
    const ext = path.extname(item.filename) || '.mp4';
    const base = path.basename(item.filename, ext).replace(/_cut_\d+$/, '');
    const stamp = Math.floor(Date.now() / 1000).toString().slice(-6);
    const outName = `${base}_cut_${stamp}${ext}`;
    const outAbs = path.join(recDir, outName);
    const relDir = path.dirname(item.relPath);
    const outRel = path.posix.join(relDir.replace(/\\/g, '/'), outName);

    await new Promise((resolve, reject) => {
      const args = [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        String(start),
        '-to',
        String(end),
        '-i',
        inputAbs,
        '-c',
        'copy',
        '-avoid_negative_ts',
        'make_zero',
        '-movflags',
        '+faststart',
        outAbs,
      ];
      execFile('ffmpeg', args, { timeout: 120000 }, (err, _stdout, stderr) => {
        if (err) return reject(new Error(`Cắt video thất bại: ${(stderr || err.message).slice(0, 240)}`));
        resolve();
      });
    });

    const stat = fs.statSync(outAbs);
    const newDur = await this._probeDuration(outAbs);
    const dims = await this._probeDimensions(outAbs);

    // Generate preview thumbnail
    const thumbName = `${path.basename(outName, ext)}.jpg`;
    const thumbAbs = path.join(recDir, thumbName);
    let thumbRel = null;
    try {
      await new Promise((resolve) => {
        execFile(
          'ffmpeg',
          ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(Math.min(1, newDur / 2 || 0)), '-i', outAbs, '-frames:v', '1', '-q:v', '4', thumbAbs],
          { timeout: 15000 },
          () => resolve()
        );
      });
      if (fs.existsSync(thumbAbs)) {
        thumbRel = path.posix.join(relDir.replace(/\\/g, '/'), thumbName);
      }
    } catch {}

    const clipTitle = String(title || '').trim() || `${item.title || item.filename} (Cắt)`;
    const created = this.stateStore.addMedia({
      type: item.type,
      filename: outName,
      relPath: outRel,
      thumbRelPath: thumbRel,
      sizeBytes: stat.size,
      durationSec: Math.round((newDur || end - start) * 10) / 10,
      width: dims.width,
      height: dims.height,
      url: item.url,
      domain: item.domain,
      title: clipTitle,
      withAudio: item.withAudio,
    });

    if (deleteOriginal) {
      this.stateStore.deleteMedia(mediaId);
    }

    return created;
  }
}

module.exports = { OcrService };

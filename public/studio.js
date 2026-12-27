'use strict';

/**
 * Dedicated Studio Cut & OCR screen (?cut=<mediaId>).
 * Runs completely independent from the YouTube-style Watch Page so neither view feels crowded.
 */
(function () {
  const $ = (id) => document.getElementById(id);

  const st = {
    mediaId: null,
    item: null,
    duration: 0,
    startSec: 0,
    endSec: 0,
    entries: [],
    allEntries: [],
    pollTimer: null,
    apiFn: null,
    onMediaUpdated: null,
    onOpenWatch: null,
    toastFn: null,
    escFn: (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  };

  function fmtTime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = Math.floor(s % 60);
    const p = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
  }

  function parseTime(str) {
    const raw = String(str || '').trim();
    if (!raw) return NaN;
    if (/^\d+(\.\d+)?$/.test(raw)) return Number(raw);
    const parts = raw.split(':').map((x) => Number(x.trim()));
    if (parts.some((x) => !Number.isFinite(x) || x < 0)) return NaN;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return NaN;
  }

  function toast(msg) {
    if (typeof st.toastFn === 'function') st.toastFn(msg);
  }

  function renderTimeline() {
    const dur = st.duration || 0;
    const rangeFill = $('studioRangeFill');
    const markersEl = $('studioTimelineMarkers');
    const summaryEl = $('studioTrimSummary');

    if (rangeFill && dur > 0) {
      const leftPct = Math.max(0, Math.min(100, (st.startSec / dur) * 100));
      const rightPct = Math.max(leftPct, Math.min(100, (st.endSec / dur) * 100));
      rangeFill.style.left = `${leftPct}%`;
      rangeFill.style.width = `${Math.max(0.5, rightPct - leftPct)}%`;
    }

    if (markersEl && dur > 0) {
      markersEl.innerHTML = st.allEntries
        .map((e) => {
          const pct = Math.max(0, Math.min(100, (Number(e.timeSec) / dur) * 100));
          const title = `${fmtTime(e.timeSec)} — ${st.escFn(String(e.text || '').slice(0, 80))}`;
          return `<button type="button" class="studio-marker-dot" style="left:${pct}%" data-sec="${e.timeSec}" title="${title}"></button>`;
        })
        .join('');
    }

    if (summaryEl) {
      const cutLen = Math.max(0, st.endSec - st.startSec);
      summaryEl.textContent = `Cắt: ${fmtTime(st.startSec)} → ${fmtTime(st.endSec)} (dài ${fmtTime(cutLen)})`;
    }
  }

  function syncTrimInputs() {
    const sEl = $('studioStartInput');
    const eEl = $('studioEndInput');
    if (sEl) sEl.value = fmtTime(st.startSec);
    if (eEl) eEl.value = fmtTime(st.endSec);
    renderTimeline();
  }

  function seekTo(sec) {
    const v = $('studioVideo');
    if (!v) return;
    const clamped = Math.max(0, st.duration ? Math.min(st.duration, sec) : sec);
    v.currentTime = clamped;
    v.play().catch(() => {});
  }

  function renderCaps(caps) {
    const warn = $('studioTesseractWarn');
    const badge = $('studioEngineBadge');
    const idxBtn = $('studioStartIndexBtn');
    if (!caps) return;
    if (badge) {
      badge.textContent = caps.tesseractAvailable
        ? `Tesseract (${caps.recommendedLang})`
        : 'Chưa cài Tesseract';
      badge.classList.toggle('ok', Boolean(caps.tesseractAvailable));
      badge.classList.toggle('warn', !caps.tesseractAvailable);
    }
    if (warn) {
      warn.classList.toggle('hidden', Boolean(caps.tesseractAvailable));
      const cmdEl = $('studioInstallCmd');
      if (cmdEl && caps.installCommand) cmdEl.textContent = caps.installCommand;
    }
    if (idxBtn) idxBtn.disabled = !caps.tesseractAvailable;
  }

  function renderJob(job) {
    const wrap = $('studioJobWrap');
    const bar = $('studioJobBar');
    const txt = $('studioJobText');
    const startBtn = $('studioStartIndexBtn');
    const cancelBtn = $('studioCancelIndexBtn');
    if (!wrap || !job) return;

    const running = job.status === 'running' || job.status === 'cancelling';
    if (startBtn) startBtn.classList.toggle('hidden', running);
    if (cancelBtn) cancelBtn.classList.toggle('hidden', !running);

    if (job.status === 'idle') {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, job.percent || 0))}%`;
    if (txt) {
      if (job.status === 'running') {
        txt.textContent =
          job.phase === 'extracting'
            ? `Đang tách khung hình mỗi ${job.intervalSec}s...`
            : `Đang OCR: ${job.done}/${job.total} ảnh (${job.percent}%) · Tìm thấy ${job.found} mốc chữ`;
      } else if (job.status === 'cancelling') {
        txt.textContent = 'Đang huỷ tiến trình OCR...';
      } else if (job.status === 'done') {
        txt.textContent = `✅ Hoàn tất OCR: ${job.found} mốc chữ (${job.total} khung hình)`;
      } else if (job.status === 'cancelled') {
        txt.textContent = '⏹ Đã huỷ index OCR.';
      } else if (job.status === 'error') {
        txt.textContent = `⚠️ Lỗi OCR: ${job.error || 'Không rõ'}`;
      }
    }
  }

  function renderEntries(entries, query = '') {
    const list = $('studioOcrList');
    const countEl = $('studioOcrCount');
    if (countEl) countEl.textContent = String(entries.length);
    if (!list) return;

    if (!entries.length) {
      list.innerHTML = `<div class="muted-sm studio-empty">${
        query
          ? 'Không tìm thấy đoạn chữ khớp từ khoá này.'
          : 'Chưa có dữ liệu OCR cho video này. Bấm <b>Index chữ (OCR)</b> để tạo mục lục theo thời gian.'
      }</div>`;
      return;
    }

    list.innerHTML = entries
      .map(
        (e) => `
      <div class="studio-ocr-row" data-sec="${e.timeSec}">
        <div class="studio-ocr-head">
          <button type="button" class="studio-time-chip" data-act="jump" data-sec="${e.timeSec}">▶ ${fmtTime(e.timeSec)}</button>
          <div class="studio-row-acts">
            <button type="button" class="mini-btn" data-act="set-start" data-sec="${e.timeSec}" title="Đặt làm điểm đầu">Đầu</button>
            <button type="button" class="mini-btn" data-act="set-end" data-sec="${e.timeSec}" title="Đặt làm điểm cuối">Cuối</button>
            <button type="button" class="mini-btn" data-act="set-end-pad" data-sec="${e.timeSec}" title="Đặt làm điểm cuối +20s an toàn">+20s</button>
          </div>
        </div>
        <div class="studio-ocr-text">${st.escFn(e.text)}</div>
      </div>`
      )
      .join('');
  }

  async function loadOcrData(query = '') {
    if (!st.mediaId || !st.apiFn) return;
    const qs = query ? `?q=${encodeURIComponent(query)}` : '';
    const res = await st.apiFn(`/api/media/${encodeURIComponent(st.mediaId)}/ocr${qs}`);
    renderCaps(res.capabilities);
    renderJob(res.job);
    st.entries = res.entries || [];
    if (!query) st.allEntries = st.entries;
    renderEntries(st.entries, query);
    renderTimeline();

    if (res.job && (res.job.status === 'running' || res.job.status === 'cancelling')) {
      schedulePoll();
    } else {
      stopPoll();
    }
  }

  function stopPoll() {
    if (st.pollTimer) {
      clearTimeout(st.pollTimer);
      st.pollTimer = null;
    }
  }

  function schedulePoll() {
    stopPoll();
    st.pollTimer = setTimeout(async () => {
      if (!st.mediaId) return;
      try {
        await loadOcrData($('studioSearchInput')?.value.trim() || '');
      } catch {}
    }, 1200);
  }

  function close() {
    stopPoll();
    st.mediaId = null;
    const v = $('studioVideo');
    if (v) {
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch {}
    }
  }

  function open(item) {
    if (!item) return;
    st.mediaId = item.id;
    st.item = item;
    st.duration = Number(item.durationSec) || 0;
    st.startSec = 0;
    st.endSec = st.duration || 0;
    st.entries = [];
    st.allEntries = [];

    const titleEl = $('studioTitle');
    if (titleEl) titleEl.textContent = item.title || item.filename;
    const outTitle = $('studioOutTitle');
    if (outTitle) outTitle.value = `${item.title || item.filename} (Cắt)`;
    const delChk = $('studioDeleteOrig');
    if (delChk) delChk.checked = false;
    const searchEl = $('studioSearchInput');
    if (searchEl) searchEl.value = '';
    const resultEl = $('studioTrimResult');
    if (resultEl) {
      resultEl.classList.add('hidden');
      resultEl.innerHTML = '';
    }

    const v = $('studioVideo');
    if (v) {
      v.src = `/media/${item.relPath}`;
      v.poster = item.thumbRelPath ? `/media/${item.thumbRelPath}` : '';
      v.load();
    }

    syncTrimInputs();
    loadOcrData().catch((err) => toast(`⚠️ ${err.message || err}`));
  }

  window.StudioCutOcr = {
    init({ api, onMediaUpdated, onOpenWatch, onBack, toast: t, escapeHtml }) {
      st.apiFn = api;
      st.onMediaUpdated = onMediaUpdated;
      st.onOpenWatch = onOpenWatch;
      st.toastFn = t;
      if (escapeHtml) st.escFn = escapeHtml;

      const v = $('studioVideo');
      v?.addEventListener('loadedmetadata', () => {
        if (v.duration && Number.isFinite(v.duration)) {
          st.duration = v.duration;
          if (!st.endSec || st.endSec > st.duration) st.endSec = st.duration;
          syncTrimInputs();
        }
      });
      v?.addEventListener('timeupdate', () => {
        const nowEl = $('studioCurTime');
        if (nowEl) nowEl.textContent = `${fmtTime(v.currentTime)} / ${fmtTime(st.duration)}`;
        const head = $('studioPlayhead');
        if (head && st.duration > 0) {
          head.style.left = `${Math.max(0, Math.min(100, (v.currentTime / st.duration) * 100))}%`;
        }
      });

      $('studioBackBtn')?.addEventListener('click', () => {
        const mid = st.mediaId;
        close();
        if (typeof onBack === 'function') onBack(mid);
      });

      $('studioTimelineBar')?.addEventListener('click', (ev) => {
        if (ev.target.closest('.studio-marker-dot')) return;
        const rect = $('studioTimelineBar').getBoundingClientRect();
        if (!rect.width || !st.duration) return;
        const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        seekTo(ratio * st.duration);
      });

      $('studioTimelineMarkers')?.addEventListener('click', (ev) => {
        const dot = ev.target.closest('.studio-marker-dot');
        if (!dot) return;
        ev.stopPropagation();
        seekTo(Number(dot.dataset.sec) || 0);
      });

      $('studioSetStartNowBtn')?.addEventListener('click', () => {
        st.startSec = Math.max(0, Math.min(st.endSec || st.duration, v?.currentTime || 0));
        syncTrimInputs();
      });
      $('studioSetEndNowBtn')?.addEventListener('click', () => {
        st.endSec = Math.max(st.startSec + 0.5, Math.min(st.duration || 999999, v?.currentTime || 0));
        syncTrimInputs();
      });
      $('studioAdd10Btn')?.addEventListener('click', () => {
        st.endSec = Math.min(st.duration || 999999, (st.endSec || 0) + 10);
        syncTrimInputs();
      });
      $('studioAdd20Btn')?.addEventListener('click', () => {
        st.endSec = Math.min(st.duration || 999999, (st.endSec || 0) + 20);
        syncTrimInputs();
      });
      $('studioResetRangeBtn')?.addEventListener('click', () => {
        st.startSec = 0;
        st.endSec = st.duration || 0;
        syncTrimInputs();
      });

      $('studioStartInput')?.addEventListener('change', (ev) => {
        const t = parseTime(ev.target.value);
        if (Number.isFinite(t)) {
          st.startSec = Math.max(0, Math.min(st.duration || 999999, t));
          syncTrimInputs();
        }
      });
      $('studioEndInput')?.addEventListener('change', (ev) => {
        const t = parseTime(ev.target.value);
        if (Number.isFinite(t)) {
          st.endSec = Math.max(st.startSec + 0.5, Math.min(st.duration || 999999, t));
          syncTrimInputs();
        }
      });

      $('studioTrimBtn')?.addEventListener('click', async () => {
        if (!st.mediaId) return;
        const btn = $('studioTrimBtn');
        btn.disabled = true;
        btn.textContent = '⏳ Đang cắt lossless...';
        try {
          const res = await st.apiFn(`/api/media/${encodeURIComponent(st.mediaId)}/trim`, {
            method: 'POST',
            body: {
              startSec: st.startSec,
              endSec: st.endSec,
              title: $('studioOutTitle')?.value.trim() || '',
              deleteOriginal: Boolean($('studioDeleteOrig')?.checked),
            },
          });
          if (typeof st.onMediaUpdated === 'function') {
            st.onMediaUpdated(res.allMedia, res.storage);
          }
          const resultEl = $('studioTrimResult');
          if (resultEl && res.media) {
            resultEl.classList.remove('hidden');
            resultEl.innerHTML = `✅ Đã cắt xong: <b>${st.escFn(res.media.title)}</b> (${fmtTime(res.media.durationSec)})
              <button type="button" class="mini-btn" id="studioOpenTrimmedBtn" style="margin-left:8px">▶ Xem ngay</button>`;
            $('studioOpenTrimmedBtn')?.addEventListener('click', () => {
              close();
              if (typeof st.onOpenWatch === 'function') st.onOpenWatch(res.media.id);
            });
          }
          toast('✂️ Đã cắt MP4 lossless thành công!');
        } catch (err) {
          toast(`⚠️ ${err.message || err}`);
        } finally {
          btn.disabled = false;
          btn.textContent = '✂️ Cắt MP4 (Lossless -c copy)';
        }
      });

      $('studioStartIndexBtn')?.addEventListener('click', async () => {
        if (!st.mediaId) return;
        const intervalSec = Number($('studioIntervalSel')?.value) || 15;
        try {
          const res = await st.apiFn(`/api/media/${encodeURIComponent(st.mediaId)}/ocr/index`, {
            method: 'POST',
            body: { intervalSec },
          });
          renderJob(res.job);
          schedulePoll();
          toast('🔎 Đã bắt đầu quét OCR chạy nền...');
        } catch (err) {
          toast(`⚠️ ${err.message || err}`);
        }
      });

      $('studioCancelIndexBtn')?.addEventListener('click', async () => {
        if (!st.mediaId) return;
        const res = await st.apiFn(`/api/media/${encodeURIComponent(st.mediaId)}/ocr/cancel`, { method: 'POST' });
        renderJob(res.job);
      });

      $('studioClearOcrBtn')?.addEventListener('click', async () => {
        if (!st.mediaId) return;
        await st.apiFn(`/api/media/${encodeURIComponent(st.mediaId)}/ocr`, { method: 'DELETE' });
        st.allEntries = [];
        st.entries = [];
        renderEntries([], '');
        renderTimeline();
        toast('🗑 Đã xoá mục lục OCR của video này');
      });

      $('studioCopyInstallBtn')?.addEventListener('click', async () => {
        const cmd = $('studioInstallCmd')?.textContent || 'sudo apt install -y tesseract-ocr tesseract-ocr-vie tesseract-ocr-eng';
        try {
          await navigator.clipboard.writeText(cmd);
          toast('📋 Đã copy lệnh cài đặt!');
        } catch {
          toast(cmd);
        }
      });

      let searchTimer = null;
      $('studioSearchInput')?.addEventListener('input', (ev) => {
        clearTimeout(searchTimer);
        const q = ev.target.value.trim();
        searchTimer = setTimeout(() => {
          loadOcrData(q).catch(() => {});
        }, 180);
      });

      $('studioOcrList')?.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-act]');
        const sec = Number((btn || ev.target.closest('.studio-ocr-row'))?.dataset.sec);
        if (!Number.isFinite(sec)) return;
        const act = btn?.dataset.act || 'jump';
        if (act === 'jump') {
          seekTo(sec);
        } else if (act === 'set-start') {
          st.startSec = Math.max(0, Math.min(st.endSec || st.duration, sec));
          syncTrimInputs();
          seekTo(sec);
        } else if (act === 'set-end') {
          st.endSec = Math.max(st.startSec + 0.5, Math.min(st.duration || 999999, sec));
          syncTrimInputs();
        } else if (act === 'set-end-pad') {
          st.endSec = Math.max(st.startSec + 0.5, Math.min(st.duration || 999999, sec + 20));
          syncTrimInputs();
        }
      });
    },
    open,
    close,
  };
})();

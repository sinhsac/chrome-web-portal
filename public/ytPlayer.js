'use strict';

/**
 * Custom YouTube-style HTML5 Video Player for LAN Media Detail Page.
 * Supports red scrub bar + buffer + hover timestamp preview, double-tap ±10s,
 * playback speed, loop, PiP, Theater mode, Fullscreen, keyboard shortcuts & auto-hide controls.
 */
window.createYouTubePlayer = function createYouTubePlayer({
  container,
  src,
  poster = '',
  autoplay = true,
  onEnded = null,
  onNext = null,
  onToggleTheater = null,
}) {
  if (!container) return null;

  const fmt = (sec) => {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(rem)}` : `${m}:${p(rem)}`;
  };

  container.innerHTML = `
    <div class="ytp-root" tabindex="0">
      <video class="ytp-video" playsinline preload="auto"${poster ? ` poster="${poster.replace(/"/g, '&quot;')}"` : ''} src="${src.replace(/"/g, '&quot;')}"></video>

      <div class="ytp-center-flash" aria-hidden="true">▶</div>
      <div class="ytp-seek-badge left" aria-hidden="true">↺ 10s</div>
      <div class="ytp-seek-badge right" aria-hidden="true">10s ↻</div>
      <div class="ytp-spinner" aria-hidden="true"></div>

      <button type="button" class="ytp-big-play" aria-label="Phát video">
        <svg viewBox="0 0 68 48" width="68" height="48">
          <path d="M66.52 7.74c-.78-2.93-2.49-5.41-5.42-6.19C55.79.13 34 0 34 0S12.21.13 6.9 1.55C3.97 2.33 2.27 4.81 1.48 7.74.06 13.05 0 24 0 24s.06 10.95 1.48 16.26c.78 2.93 2.49 5.41 5.42 6.19C12.21 47.87 34 48 34 48s21.79-.13 27.1-1.55c2.93-.78 4.64-3.26 5.42-6.19C67.94 34.95 68 24 68 24s-.06-10.95-1.48-16.26z" fill="#ff0000"/>
          <path d="M45 24 27 14v20" fill="#fff"/>
        </svg>
      </button>

      <div class="ytp-chrome">
        <div class="ytp-progress-wrap" role="slider" aria-label="Thanh tua video">
          <div class="ytp-preview-time">0:00</div>
          <div class="ytp-progress-bg">
            <div class="ytp-progress-buffer"></div>
            <div class="ytp-progress-played"></div>
            <div class="ytp-progress-thumb"></div>
          </div>
        </div>

        <div class="ytp-controls-row">
          <div class="ytp-left-controls">
            <button type="button" class="ytp-btn" data-ytp="play" title="Phát / Tạm dừng (Space/K)">▶</button>
            ${onNext ? '<button type="button" class="ytp-btn" data-ytp="next" title="Video tiếp theo">⏭</button>' : ''}
            <button type="button" class="ytp-btn" data-ytp="back10" title="Lùi 10s (← / nhấp đúp trái)">↺10</button>
            <button type="button" class="ytp-btn" data-ytp="fwd10" title="Tiến 10s (→ / nhấp đúp phải)">10↻</button>
            <button type="button" class="ytp-btn" data-ytp="mute" title="Tắt / Bật tiếng (M)">🔊</button>
            <input type="range" class="ytp-volume ytp-hide-xs" min="0" max="1" step="0.05" value="1" aria-label="Âm lượng" />
            <span class="ytp-time"><b data-ytp="cur">0:00</b> / <span data-ytp="dur">0:00</span></span>
          </div>

          <div class="ytp-right-controls">
            <select class="ytp-speed" title="Tốc độ phát">
              <option value="0.5">0.5×</option>
              <option value="0.75">0.75×</option>
              <option value="1" selected>1×</option>
              <option value="1.25">1.25×</option>
              <option value="1.5">1.5×</option>
              <option value="2">2×</option>
              <option value="3">3×</option>
              <option value="4">4×</option>
              <option value="8">8×</option>
            </select>
            <button type="button" class="ytp-btn" data-ytp="loop" title="Phát lặp lại">🔁</button>
            <button type="button" class="ytp-btn ytp-hide-xs" data-ytp="pip" title="Hình trong hình (PiP)">⧉</button>
            <button type="button" class="ytp-btn ytp-hide-xs" data-ytp="theater" title="Chế độ rạp hát (T)">◫</button>
            <button type="button" class="ytp-btn" data-ytp="fs" title="Toàn màn hình (F)">⛶</button>
          </div>
        </div>
      </div>
    </div>
  `;

  const root = container.querySelector('.ytp-root');
  const video = container.querySelector('.ytp-video');
  const bigPlay = container.querySelector('.ytp-big-play');
  const playBtn = container.querySelector('[data-ytp="play"]');
  const muteBtn = container.querySelector('[data-ytp="mute"]');
  const volSlider = container.querySelector('.ytp-volume');
  const curEl = container.querySelector('[data-ytp="cur"]');
  const durEl = container.querySelector('[data-ytp="dur"]');
  const speedSel = container.querySelector('.ytp-speed');
  const loopBtn = container.querySelector('[data-ytp="loop"]');
  const progWrap = container.querySelector('.ytp-progress-wrap');
  const progBuf = container.querySelector('.ytp-progress-buffer');
  const progPlay = container.querySelector('.ytp-progress-played');
  const progThumb = container.querySelector('.ytp-progress-thumb');
  const previewTime = container.querySelector('.ytp-preview-time');
  const flashEl = container.querySelector('.ytp-center-flash');
  const seekLeft = container.querySelector('.ytp-seek-badge.left');
  const seekRight = container.querySelector('.ytp-seek-badge.right');
  const spinner = container.querySelector('.ytp-spinner');

  let hideTimer = null;
  let dragging = false;
  let lastTapTs = 0;
  let lastTapSide = null;
  let singleTapTimer = null;
  let seekAccumDir = 0;
  let seekAccumSec = 0;
  let seekAccumTimer = null;
  let destroyed = false;

  const savedVol = Number(localStorage.getItem('mybrowser_yt_vol'));
  if (!Number.isNaN(savedVol) && savedVol >= 0 && savedVol <= 1 && localStorage.getItem('mybrowser_yt_vol') !== null) {
    video.volume = savedVol;
    if (volSlider) volSlider.value = String(savedVol);
  }
  const savedSpeed = Number(localStorage.getItem('mybrowser_yt_speed'));
  if (savedSpeed && [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 8].includes(savedSpeed)) {
    video.playbackRate = savedSpeed;
    speedSel.value = String(savedSpeed);
  }

  function showControlsTemporarily() {
    root.classList.add('controls-visible');
    if (hideTimer) clearTimeout(hideTimer);
    if (!video.paused && !dragging) {
      hideTimer = setTimeout(() => {
        if (!video.paused && !dragging) {
          root.classList.remove('controls-visible');
        }
      }, 2600);
    }
  }

  function flashCenter(symbol) {
    flashEl.textContent = symbol;
    flashEl.classList.remove('show');
    void flashEl.offsetWidth;
    flashEl.classList.add('show');
  }

  function flashSeek(dir, labelSec = 10) {
    const el = dir < 0 ? seekLeft : seekRight;
    el.textContent = dir < 0 ? `↺ ${labelSec}s` : `${labelSec}s ↻`;
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
  }

  function updatePlayState() {
    const paused = video.paused;
    playBtn.textContent = paused ? '▶' : '❚❚';
    bigPlay.classList.toggle('hidden', !paused);
    root.classList.toggle('is-paused', paused);
    if (paused) {
      root.classList.add('controls-visible');
      if (hideTimer) clearTimeout(hideTimer);
    } else {
      showControlsTemporarily();
    }
  }

  function updateProgress() {
    const dur = video.duration || 0;
    const cur = video.currentTime || 0;
    curEl.textContent = fmt(cur);
    durEl.textContent = fmt(dur);
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    progPlay.style.width = `${pct}%`;
    progThumb.style.left = `${pct}%`;

    if (dur > 0 && video.buffered && video.buffered.length > 0) {
      const end = video.buffered.end(video.buffered.length - 1);
      progBuf.style.width = `${Math.min(100, (end / dur) * 100)}%`;
    }
  }

  function seekToClientX(clientX, showPreviewOnly = false) {
    const rect = progWrap.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
    const dur = video.duration || 0;
    const t = ratio * dur;
    previewTime.textContent = fmt(t);
    previewTime.style.left = `${ratio * 100}%`;
    if (!showPreviewOnly && dur > 0) {
      video.currentTime = t;
      updateProgress();
    }
  }

  function togglePlay() {
    if (video.paused) {
      video.play().catch(() => {});
      flashCenter('▶');
    } else {
      video.pause();
      flashCenter('❚❚');
    }
  }

  function seekBy(delta) {
    if (!video.duration) return;
    const dir = delta < 0 ? -1 : 1;
    if (seekAccumDir === dir && seekAccumTimer) {
      seekAccumSec += Math.abs(delta);
    } else {
      seekAccumDir = dir;
      seekAccumSec = Math.abs(delta);
    }
    if (seekAccumTimer) clearTimeout(seekAccumTimer);
    seekAccumTimer = setTimeout(() => {
      seekAccumDir = 0;
      seekAccumSec = 0;
      seekAccumTimer = null;
    }, 650);
    video.currentTime = Math.max(0, Math.min(video.duration, (video.currentTime || 0) + delta));
    flashSeek(delta, seekAccumSec);
    updateProgress();
    showControlsTemporarily();
  }

  function updateMuteIcon() {
    const muted = video.muted || video.volume === 0;
    muteBtn.textContent = muted ? '🔇' : video.volume < 0.5 ? '🔉' : '🔊';
  }

  // Events
  video.addEventListener('play', updatePlayState);
  video.addEventListener('pause', updatePlayState);
  video.addEventListener('timeupdate', updateProgress);
  video.addEventListener('progress', updateProgress);
  video.addEventListener('loadedmetadata', updateProgress);
  video.addEventListener('waiting', () => spinner.classList.add('show'));
  video.addEventListener('playing', () => spinner.classList.remove('show'));
  video.addEventListener('canplay', () => spinner.classList.remove('show'));
  video.addEventListener('ended', () => {
    updatePlayState();
    if (typeof onEnded === 'function') onEnded();
  });

  bigPlay.addEventListener('click', (ev) => {
    ev.stopPropagation();
    togglePlay();
  });

  // Tap/click video: YouTube-style double-tap left/right = ±10s (accumulates +10/+20/+30s without pausing!)
  video.addEventListener('click', (ev) => {
    const now = Date.now();
    const rect = video.getBoundingClientRect();
    const relX = (ev.clientX - rect.left) / (rect.width || 1);
    const side = relX < 0.38 ? 'left' : relX > 0.62 ? 'right' : 'center';

    // Continue rapid multi-tap seeking right away
    if (seekAccumDir !== 0 && ((side === 'left' && seekAccumDir < 0) || (side === 'right' && seekAccumDir > 0))) {
      if (singleTapTimer) {
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
      }
      seekBy(side === 'left' ? -10 : 10);
      lastTapTs = now;
      lastTapSide = side;
      return;
    }

    // Double-tap detected on same side within 340ms
    if (now - lastTapTs < 340 && lastTapSide === side && side !== 'center') {
      if (singleTapTimer) {
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
      }
      seekBy(side === 'left' ? -10 : 10);
      lastTapTs = 0;
      lastTapSide = null;
      return;
    }

    // Center tap toggles play/pause immediately; side single tap waits briefly so double-tap won't pause
    lastTapTs = now;
    lastTapSide = side;
    if (side === 'center') {
      if (singleTapTimer) {
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
      }
      togglePlay();
    } else {
      if (singleTapTimer) clearTimeout(singleTapTimer);
      singleTapTimer = setTimeout(() => {
        singleTapTimer = null;
        togglePlay();
      }, 260);
    }
  });

  root.addEventListener('mousemove', showControlsTemporarily);
  root.addEventListener('touchstart', showControlsTemporarily, { passive: true });

  // Progress bar scrub (mouse + touch)
  progWrap.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    dragging = true;
    progWrap.classList.add('active');
    progWrap.setPointerCapture?.(ev.pointerId);
    seekToClientX(ev.clientX, false);
    showControlsTemporarily();
  });
  progWrap.addEventListener('pointermove', (ev) => {
    seekToClientX(ev.clientX, !dragging);
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    progWrap.classList.remove('active');
    showControlsTemporarily();
  };
  progWrap.addEventListener('pointerup', endDrag);
  progWrap.addEventListener('pointercancel', endDrag);

  // Control buttons
  playBtn.addEventListener('click', togglePlay);
  container.querySelector('[data-ytp="next"]')?.addEventListener('click', () => {
    if (typeof onNext === 'function') onNext();
  });
  container.querySelector('[data-ytp="back10"]')?.addEventListener('click', () => seekBy(-10));
  container.querySelector('[data-ytp="fwd10"]')?.addEventListener('click', () => seekBy(10));
  muteBtn.addEventListener('click', () => {
    video.muted = !video.muted;
    updateMuteIcon();
  });
  volSlider?.addEventListener('input', (ev) => {
    const v = Number(ev.target.value);
    video.volume = v;
    video.muted = v === 0;
    localStorage.setItem('mybrowser_yt_vol', String(v));
    updateMuteIcon();
  });
  speedSel.addEventListener('change', (ev) => {
    const spd = Number(ev.target.value) || 1;
    video.playbackRate = spd;
    localStorage.setItem('mybrowser_yt_speed', String(spd));
  });
  loopBtn.addEventListener('click', () => {
    video.loop = !video.loop;
    loopBtn.classList.toggle('active', video.loop);
  });
  container.querySelector('[data-ytp="pip"]')?.addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture?.();
    } catch {}
  });
  container.querySelector('[data-ytp="theater"]')?.addEventListener('click', () => {
    if (typeof onToggleTheater === 'function') onToggleTheater();
  });
  container.querySelector('[data-ytp="fs"]')?.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      (root.requestFullscreen || video.webkitEnterFullscreen)?.call(root);
    } else {
      document.exitFullscreen?.();
    }
  });

  // Keyboard shortcuts while on Watch Page
  const onKeyDown = (ev) => {
    if (destroyed) return;
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    const k = ev.key.toLowerCase();
    if (k === ' ' || k === 'k') {
      ev.preventDefault();
      togglePlay();
    } else if (k === 'arrowleft' || k === 'j') {
      ev.preventDefault();
      seekBy(-10);
    } else if (k === 'arrowright' || k === 'l') {
      ev.preventDefault();
      seekBy(10);
    } else if (k === 'm') {
      video.muted = !video.muted;
      updateMuteIcon();
    } else if (k === 'f') {
      ev.preventDefault();
      if (!document.fullscreenElement) root.requestFullscreen?.();
      else document.exitFullscreen?.();
    } else if (k === 't') {
      if (typeof onToggleTheater === 'function') onToggleTheater();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  updateMuteIcon();
  updatePlayState();
  if (autoplay) {
    video.play().catch(() => {
      updatePlayState();
    });
  }

  return {
    destroy() {
      destroyed = true;
      window.removeEventListener('keydown', onKeyDown);
      if (hideTimer) clearTimeout(hideTimer);
      if (singleTapTimer) clearTimeout(singleTapTimer);
      if (seekAccumTimer) clearTimeout(seekAccumTimer);
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {}
    },
  };
};

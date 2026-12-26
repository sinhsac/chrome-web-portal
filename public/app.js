'use strict';

(function () {
  const state = {
    token: localStorage.getItem('mybrowser_token') || '',
    theme: localStorage.getItem('mybrowser_theme') || 'dark',
    currentView: 'chat',
    splitLive: false,
    liveMode: 'cdp',
    liveFrameWidth: 1920,
    liveFrameHeight: 1080,
    galleryFilter: 'all',
    gallerySearch: '',
    tabs: [],
    sessions: [],
    bookmarks: [],
    messages: [],
    media: [],
    schedules: [],
    recording: { active: false },
    storage: null,
    status: null,
    settings: {},
    ws: null,
  };

  // Apply saved theme
  document.documentElement.setAttribute('data-theme', state.theme);

  const $ = (id) => document.getElementById(id);

  function mediaUrl(relPath) {
    if (!relPath) return '';
    const clean = relPath.startsWith('/media/') ? relPath : `/media/${relPath}`;
    return state.token ? `${clean}?token=${encodeURIComponent(state.token)}` : clean;
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
    return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.toLocaleString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      day: '2-digit',
      month: '2-digit',
    });
  }

  function renderMarkdownLite(md) {
    let html = escapeHtml(md || '');
    html = html.replace(/^### (.+)$/gm, '<strong style="font-size:15px;display:block;margin-bottom:6px">$1</strong>');
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/`([^`]+)`/g, '<code style="background:var(--bg-panel);padding:2px 6px;border-radius:5px">$1</code>');
    html = html.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    html = html.replace(/\n/g, '<br/>');
    return html;
  }

  function toast(text) {
    const wrap = $('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    wrap.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  async function api(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (state.token) headers['x-portal-token'] = state.token;
    const res = await fetch(path, {
      ...opts,
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.authRequired) {
      $('authModal').classList.remove('hidden');
      throw new Error('Cần xác thực mã PIN');
    }
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  // ---- WebSocket & Live Streaming ----
  function syncLiveSubscription() {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    const liveVisible = state.currentView === 'live' || state.splitLive;
    state.ws.send(
      JSON.stringify({
        type: 'subscribeLive',
        enabled: liveVisible,
        mode: state.liveMode,
      })
    );
  }

  function connectWs() {
    if (state.ws) {
      try {
        state.ws.close();
      } catch {}
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/ws${state.token ? `?token=${encodeURIComponent(state.token)}` : ''}`;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.onopen = () => {
      syncLiveSubscription();
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'authRequired') {
          $('authModal').classList.remove('hidden');
          return;
        }
        if (msg.type === 'liveFrame') {
          const p = msg.payload;
          state.liveFrameWidth = p.width || 1920;
          state.liveFrameHeight = p.height || 1080;
          $('liveScreenImg').src = `data:image/jpeg;base64,${p.data}`;
          $('liveEmptyHint').classList.add('hidden');
        } else if (msg.type === 'chatMessage') {
          if (!state.messages.some((m) => m.id === msg.payload.id)) {
            state.messages.push(msg.payload);
            appendChatMessageDom(msg.payload, true);
          }
        } else if (msg.type === 'chatCleared') {
          state.messages = msg.payload || [];
          renderAllChatMessages();
        } else if (msg.type === 'tabsUpdated') {
          if (Array.isArray(msg.payload.tabs)) state.tabs = msg.payload.tabs;
          if (Array.isArray(msg.payload.sessions)) state.sessions = msg.payload.sessions;
          renderTabsAndSessions();
          refreshChatSessionBadges();
        } else if (msg.type === 'recordingStatus') {
          state.recording = msg.payload || { active: false };
          renderRecordingHeader();
        } else if (msg.type === 'mediaCreated') {
          const m = msg.payload.media;
          if (m && !state.media.some((x) => x.id === m.id)) {
            state.media.unshift(m);
          }
          if (msg.payload.storage) state.storage = msg.payload.storage;
          renderGallery();
          renderStorage();
        } else if (msg.type === 'schedulesUpdated') {
          state.schedules = msg.payload || [];
          renderSchedules();
        }
      } catch {
        // ignore
      }
    };

    ws.onclose = () => {
      setTimeout(() => {
        if (state.ws === ws) connectWs();
      }, 2200);
    };
  }

  // ---- View Navigation & Split View ----
  function switchView(viewName) {
    state.currentView = viewName;
    if (viewName !== 'chat') {
      state.splitLive = false;
      $('workspaceGrid').classList.remove('split-live');
      $('splitViewBtn').classList.remove('active');
    }
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    document.querySelectorAll('.view-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `view-${viewName}`);
    });
    syncLiveSubscription();
    closeMobileSidebar();
  }

  function toggleSplitLive() {
    if (state.currentView !== 'chat') {
      switchView('chat');
    }
    state.splitLive = !state.splitLive;
    $('workspaceGrid').classList.toggle('split-live', state.splitLive);
    $('splitViewBtn').classList.toggle('active', state.splitLive);
    syncLiveSubscription();
  }

  // ---- Renderers ----
  function renderRecordingHeader() {
    const btn = $('recToggleBtn');
    const lbl = $('recBtnLabel');
    const sel = $('recDurationSelect');
    if (state.recording && state.recording.active) {
      btn.classList.add('recording');
      const dur = formatDuration(state.recording.elapsedSec || 0);
      const max =
        state.recording.maxDurationSec > 0 ? `/${formatDuration(state.recording.maxDurationSec)}` : '';
      lbl.textContent = `Dừng REC ${dur}${max}`;
      sel.disabled = true;
    } else {
      btn.classList.remove('recording');
      lbl.textContent = 'Quay Video';
      sel.disabled = false;
    }
  }

  function renderTabsAndSessions() {
    $('openTabsCount').textContent = state.tabs.length;

    // Sidebar Open Tabs
    const sideTabs = $('sidebarTabsList');
    sideTabs.innerHTML =
      state.tabs
        .map(
          (t) => `
      <div class="side-item ${t.active ? 'active' : ''}" data-act="focus-tab" data-id="${escapeHtml(t.id)}">
        <span>${t.active ? '🟢' : '🔵'}</span>
        <div class="side-item-info">
          <div class="side-item-title">${escapeHtml(t.title || t.url)}</div>
          <div class="side-item-sub">${escapeHtml(t.url)}</div>
        </div>
        <div class="side-item-actions">
          <button class="mini-btn" data-act="reload-tab" data-id="${escapeHtml(t.id)}" title="Tải lại">↻</button>
          <button class="mini-btn danger" data-act="close-tab" data-id="${escapeHtml(t.id)}" title="Đóng tab">✕</button>
        </div>
      </div>`
        )
        .join('') || '<div class="muted-xs" style="padding:6px">Chưa có tab nào</div>';

    // Live View Chrome Tab Strip & URL bar
    const strip = $('liveTabStrip');
    strip.innerHTML = state.tabs
      .map(
        (t) => `
      <div class="chrome-tab ${t.active ? 'active' : ''}" data-act="focus-tab" data-id="${escapeHtml(t.id)}">
        <span class="chrome-tab-title">${escapeHtml(t.title || t.url)}</span>
        <button class="chrome-tab-close" data-act="close-tab" data-id="${escapeHtml(t.id)}" title="Đóng">✕</button>
      </div>`
      )
      .join('');

    const activeTab = state.tabs.find((t) => t.active) || state.tabs[0];
    if (activeTab && document.activeElement !== $('liveUrlInput')) {
      $('liveUrlInput').value = activeTab.url || '';
    }

    // Sidebar Bookmarks
    const bmEl = $('bookmarksList');
    bmEl.innerHTML = state.bookmarks
      .map(
        (b) => `
      <div class="side-item" data-act="open-bookmark" data-url="${escapeHtml(b.url)}">
        <span>⭐</span>
        <div class="side-item-info">
          <div class="side-item-title">${escapeHtml(b.title)}</div>
          <div class="side-item-sub">${escapeHtml(b.url)}</div>
        </div>
        <div class="side-item-actions">
          <button class="mini-btn danger" data-act="del-bookmark" data-id="${escapeHtml(b.id)}" title="Xoá">✕</button>
        </div>
      </div>`
      )
      .join('');

    // Sidebar Session History (Open or Reopen Closed!)
    const sesEl = $('sessionsList');
    sesEl.innerHTML =
      state.sessions
        .slice(0, 40)
        .map(
          (s) => `
      <div class="side-item" data-act="${s.status === 'open' ? 'reopen-session' : 'reopen-session'}" data-id="${escapeHtml(s.id)}">
        <span>${s.status === 'open' ? '🟢' : '⚪'}</span>
        <div class="side-item-info">
          <div class="side-item-title">${escapeHtml(s.title || s.domain || s.url)}</div>
          <div class="side-item-sub">${s.status === 'open' ? 'Đang mở' : 'Đã đóng'} · ${escapeHtml(s.domain || s.url)}</div>
        </div>
        <div class="side-item-actions">
          ${
            s.status === 'open'
              ? `<button class="mini-btn danger" data-act="close-session" data-id="${escapeHtml(s.id)}" title="Đóng phiên">Đóng</button>`
              : `<button class="mini-btn" data-act="reopen-session" data-id="${escapeHtml(s.id)}" title="Mở lại trên Chrome">Mở lại</button>`
          }
        </div>
      </div>`
        )
        .join('') || '<div class="muted-xs" style="padding:6px">Gõ URL vào khung Chat để bắt đầu</div>';
  }

  function buildSessionCardHtml(ses, mediaSnap) {
    const liveSes = state.sessions.find((x) => x.id === ses.id) || ses;
    const isOpen = liveSes.status === 'open';
    const thumbSrc = mediaSnap
      ? mediaUrl(mediaSnap.thumbRelPath || mediaSnap.relPath)
      : liveSes.thumbnail
      ? mediaUrl(liveSes.thumbnail)
      : '';

    return `
      <div class="session-card" data-session-card="${escapeHtml(liveSes.id)}">
        <div class="session-card-body">
          ${
            thumbSrc
              ? `<img class="session-thumb" src="${escapeHtml(thumbSrc)}" alt="preview" data-act="view-live-session" data-id="${escapeHtml(liveSes.id)}" />`
              : ''
          }
          <div class="session-meta">
            <div class="session-title-row">
              <span class="status-badge ${isOpen ? 'open' : 'closed'}">${
      isOpen ? '🟢 Đang mở' : '⚪ Đã đóng'
    }</span>
              <strong>${escapeHtml(liveSes.title || liveSes.domain || liveSes.url)}</strong>
            </div>
            <div class="session-url"><a href="${escapeHtml(liveSes.url)}" target="_blank" rel="noopener">${escapeHtml(
      liveSes.url
    )}</a></div>
          </div>
        </div>
        <div class="session-actions">
          <button class="mini-btn" data-act="view-live-session" data-id="${escapeHtml(liveSes.id)}">🖥️ Xem Live</button>
          <button class="mini-btn" data-act="reopen-session" data-id="${escapeHtml(liveSes.id)}">${
      isOpen ? '👁️ Chuyển tới Tab' : '🔄 Mở lại Tab'
    }</button>
          ${
            isOpen
              ? `<button class="mini-btn danger" data-act="close-session" data-id="${escapeHtml(liveSes.id)}">✕ Đóng Tab</button>`
              : ''
          }
          <button class="mini-btn" data-act="snap-now">📸 Chụp ảnh</button>
          <button class="mini-btn" data-act="rec-now">🔴 Quay video</button>
          <button class="mini-btn" data-act="sched-url" data-url="${escapeHtml(liveSes.url)}">⏱️ Chụp định kỳ</button>
          <button class="mini-btn" data-act="bookmark-url" data-url="${escapeHtml(liveSes.url)}" data-title="${escapeHtml(
      liveSes.title || ''
    )}">⭐ Lưu</button>
        </div>
      </div>`;
  }

  function buildChatMediaHtml(m) {
    const src = mediaUrl(m.relPath);
    const thumb = m.thumbRelPath ? mediaUrl(m.thumbRelPath) : src;
    if (m.type === 'video' || m.type === 'timelapse') {
      return `
        <div class="chat-media-box">
          <video controls preload="metadata" poster="${escapeHtml(thumb)}" src="${escapeHtml(src)}"></video>
          <div class="chat-media-bar">
            <span>${m.type === 'timelapse' ? '🎞️ Timelapse' : '🎬 Video MP4'} · ${formatBytes(m.sizeBytes)}</span>
            <div style="display:flex;gap:8px">
              <button class="mini-btn" data-act="open-viewer" data-id="${escapeHtml(m.id)}">⛶ Phóng to</button>
              <a class="mini-btn" href="${escapeHtml(src)}" download="${escapeHtml(m.filename)}">⬇ Tải về</a>
            </div>
          </div>
        </div>`;
    }
    if (m.type === 'screenshot') {
      return `
        <div class="chat-media-box">
          <img src="${escapeHtml(src)}" alt="${escapeHtml(m.title)}" data-act="open-viewer" data-id="${escapeHtml(m.id)}" />
          <div class="chat-media-bar">
            <span>📸 ${m.width || ''}x${m.height || ''} · ${formatBytes(m.sizeBytes)}</span>
            <a class="mini-btn" href="${escapeHtml(src)}" download="${escapeHtml(m.filename)}">⬇ Tải ảnh</a>
          </div>
        </div>`;
    }
    return `
      <div class="chat-media-box">
        <div class="chat-media-bar">
          <span>📄 ${escapeHtml(m.filename)} (${formatBytes(m.sizeBytes)})</span>
          <a class="mini-btn" href="${escapeHtml(src)}" target="_blank" download="${escapeHtml(m.filename)}">⬇ Tải PDF</a>
        </div>
      </div>`;
  }

  function appendChatMessageDom(msg, scroll = true) {
    const box = $('chatMessages');
    const row = document.createElement('div');
    row.className = `msg-row ${msg.role === 'user' ? 'user' : 'assistant'}`;
    row.dataset.msgId = msg.id;

    let extraHtml = '';
    if (msg.type === 'session' && msg.session) {
      extraHtml = buildSessionCardHtml(msg.session, msg.media);
    } else if (msg.media) {
      extraHtml = buildChatMediaHtml(msg.media);
    }

    row.innerHTML = `
      <div class="msg-bubble">
        <div>${renderMarkdownLite(msg.text)}</div>
        ${extraHtml}
      </div>
      <div class="msg-time">${formatTime(msg.createdAt)}</div>
    `;
    box.appendChild(row);
    if (scroll) {
      box.scrollTop = box.scrollHeight;
    }
  }

  function renderAllChatMessages() {
    const box = $('chatMessages');
    box.innerHTML = '';
    for (const m of state.messages) {
      appendChatMessageDom(m, false);
    }
    box.scrollTop = box.scrollHeight;
  }

  function refreshChatSessionBadges() {
    document.querySelectorAll('[data-session-card]').forEach((el) => {
      const sid = el.getAttribute('data-session-card');
      const ses = state.sessions.find((s) => s.id === sid);
      if (!ses) return;
      el.outerHTML = buildSessionCardHtml(ses, null);
    });
  }

  function renderGallery() {
    $('mediaCountBadge').textContent = state.media.length;
    const grid = $('mediaGrid');
    const q = state.gallerySearch.toLowerCase();

    const filtered = state.media.filter((m) => {
      if (state.galleryFilter !== 'all' && m.type !== state.galleryFilter) return false;
      if (q) {
        const hay = `${m.title || ''} ${m.domain || ''} ${m.url || ''} ${m.filename || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      grid.innerHTML =
        '<div class="muted" style="padding:24px">Chưa có video hoặc ảnh chụp nào khớp bộ lọc. Hãy bấm <b>Quay Video</b> hoặc <b>Chụp ảnh</b> ở thanh trên cùng!</div>';
      return;
    }

    const badgeMap = {
      video: '🎬 VIDEO MP4',
      timelapse: '🎞️ TIMELAPSE',
      screenshot: '📸 ẢNH CHỤP',
      pdf: '📄 PDF',
    };

    grid.innerHTML = filtered
      .map((m) => {
        const src = mediaUrl(m.relPath);
        const thumb = m.thumbRelPath ? mediaUrl(m.thumbRelPath) : src;
        return `
        <div class="media-card">
          <div class="media-thumb-wrap" data-act="open-viewer" data-id="${escapeHtml(m.id)}">
            ${
              m.type === 'pdf'
                ? '<div class="pdf-placeholder">📄</div>'
                : `<img src="${escapeHtml(thumb)}" alt="${escapeHtml(m.title)}" loading="lazy" />`
            }
            <span class="media-type-badge">${badgeMap[m.type] || m.type}</span>
            ${
              m.durationSec
                ? `<span class="media-dur-badge">${formatDuration(m.durationSec)}</span>`
                : ''
            }
          </div>
          <div class="media-card-body">
            <div class="media-card-title" title="${escapeHtml(m.title)}">${escapeHtml(m.title || m.filename)}</div>
            <div class="media-card-sub">
              <span>${escapeHtml(m.domain || 'Chrome')}</span>
              <span>${formatBytes(m.sizeBytes)} · ${formatTime(m.createdAt)}</span>
            </div>
            <div class="media-card-actions">
              <button class="mini-btn" data-act="open-viewer" data-id="${escapeHtml(m.id)}">${
          m.type === 'video' || m.type === 'timelapse' ? '▶ Phát video' : '🔍 Xem'
        }</button>
              <a class="mini-btn" href="${escapeHtml(src)}" download="${escapeHtml(m.filename)}">⬇ Tải</a>
              ${
                m.url
                  ? `<button class="mini-btn" data-act="open-bookmark" data-url="${escapeHtml(m.url)}">🌐 Mở URL</button>`
                  : ''
              }
              <button class="mini-btn danger" data-act="del-media" data-id="${escapeHtml(m.id)}">🗑</button>
            </div>
          </div>
        </div>`;
      })
      .join('');
  }

  function renderSchedules() {
    const activeCount = state.schedules.filter((s) => s.enabled).length;
    const badge = $('schedCountBadge');
    badge.textContent = activeCount;
    badge.classList.toggle('hidden', activeCount === 0);

    const box = $('schedulesList');
    if (state.schedules.length === 0) {
      box.innerHTML = '<div class="muted-sm">Chưa có tác vụ chụp định kỳ nào.</div>';
      return;
    }

    box.innerHTML = state.schedules
      .map(
        (j) => `
      <div class="sched-item">
        ${
          j.lastThumb
            ? `<img class="sched-thumb" src="${escapeHtml(mediaUrl(j.lastThumb))}" alt="thumb" />`
            : '<div class="sched-thumb" style="display:flex;align-items:center;justify-content:center">⏱️</div>'
        }
        <div class="sched-info">
          <div style="display:flex;align-items:center;gap:6px">
            <span class="status-badge ${j.enabled ? 'open' : 'closed'}">${
          j.enabled ? '🟢 Đang chạy ngầm' : '⏸ Đã dừng'
        }</span>
            <strong>${escapeHtml(j.name)}</strong>
          </div>
          <div class="muted-xs" style="margin-top:3px">
            Chu kỳ: <b>${j.intervalSec}s</b> · Đã chụp: <b>${j.capturedCount}${
          j.maxCaptures > 0 ? '/' + j.maxCaptures : ''
        } ảnh</b>
            ${j.lastRunAt ? ` · Lần cuối: ${formatTime(j.lastRunAt)}` : ''}
          </div>
          ${j.lastError ? `<div class="error-text">${escapeHtml(j.lastError)}</div>` : ''}
        </div>
        <div class="sched-actions">
          <button class="mini-btn" data-act="run-sched" data-id="${escapeHtml(j.id)}">📸 Chụp ngay</button>
          <button class="mini-btn" data-act="timelapse-sched" data-series="${escapeHtml(j.seriesId)}">🎞️ Ghép Timelapse</button>
          <button class="mini-btn" data-act="toggle-sched" data-id="${escapeHtml(j.id)}">${
          j.enabled ? '⏸ Tạm dừng' : '▶ Chạy tiếp'
        }</button>
          <button class="mini-btn danger" data-act="del-sched" data-id="${escapeHtml(j.id)}">🗑</button>
        </div>
      </div>`
      )
      .join('');
  }

  function renderStorage() {
    if (!state.storage) return;
    const st = state.storage;
    const pct = st.diskTotalBytes > 0 ? Math.round((st.diskUsedBytes / st.diskTotalBytes) * 100) : 0;
    $('diskMiniText').textContent = `/media/DATA/mybrowser · ${formatBytes(st.mediaBytes)} (Trống ${formatBytes(
      st.diskAvailBytes
    )})`;

    $('storageSummary').innerHTML = `
      <div style="display:flex;justify-content:space-between;font-size:13px;font-weight:600">
        <span>Thư mục: <code>${escapeHtml(st.dataDir)}</code></span>
        <span>Còn trống: ${formatBytes(st.diskAvailBytes)} / ${formatBytes(st.diskTotalBytes)}</span>
      </div>
      <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="muted-xs" style="display:flex;gap:14px;flex-wrap:wrap">
        <span>Tổng Media Portal: <b>${formatBytes(st.mediaBytes)}</b></span>
        <span>🎬 Video: <b>${st.counts.video}</b></span>
        <span>🎞️ Timelapse: <b>${st.counts.timelapse}</b></span>
        <span>📸 Ảnh: <b>${st.counts.screenshot}</b></span>
        <span>📄 PDF: <b>${st.counts.pdf}</b></span>
      </div>
    `;
  }

  function renderSettingsForm() {
    const s = state.settings || {};
    $('openNewTabCheck').checked = s.openInNewTab !== false;
    $('setFps').value = String(s.defaultFps || 24);
    $('setRetDays').value = s.retentionMaxDays || 0;
    $('setRetGB').value = s.retentionMaxGB || 0;
    $('setAudio').checked = s.recordAudio !== false;
    $('setAutoSnap').checked = s.autoSnapOnOpen !== false;
    $('setPin').placeholder = s.pinEnabled
      ? 'Đang BẬT mã PIN (nhập trống để tắt)'
      : 'Đang TẮT mã PIN (nhập để bật)';
  }

  // ---- Media Lightbox / Cinema Player ----
  function openMediaViewer(mediaId) {
    const item = state.media.find((m) => m.id === mediaId);
    if (!item) return;
    const src = mediaUrl(item.relPath);
    $('viewerTitle').textContent = item.title || item.filename;
    $('viewerMeta').textContent = `${item.filename} · ${formatBytes(item.sizeBytes)} · ${formatTime(item.createdAt)}`;
    $('viewerDownloadBtn').href = src;
    $('viewerDownloadBtn').setAttribute('download', item.filename);

    const body = $('viewerBody');
    if (item.type === 'video' || item.type === 'timelapse') {
      body.innerHTML = `<video controls autoplay playsinline src="${escapeHtml(src)}"></video>`;
    } else if (item.type === 'screenshot') {
      body.innerHTML = `<img src="${escapeHtml(src)}" alt="${escapeHtml(item.title)}" />`;
    } else {
      body.innerHTML = `<iframe src="${escapeHtml(src)}" style="width:100%;height:78vh;border:none;background:#fff"></iframe>`;
    }
    $('mediaModal').classList.remove('hidden');
  }

  function closeMediaViewer() {
    $('viewerBody').innerHTML = '';
    $('mediaModal').classList.add('hidden');
  }

  // ---- Interactive Live Screen Input Mapping ----
  function mapImgCoords(ev) {
    const img = $('liveScreenImg');
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const natW = state.liveFrameWidth || img.naturalWidth || 1920;
    const natH = state.liveFrameHeight || img.naturalHeight || 1080;

    // Account for object-fit: contain letterboxing
    const scale = Math.min(rect.width / natW, rect.height / natH);
    const drawnW = natW * scale;
    const drawnH = natH * scale;
    const offsetX = rect.left + (rect.width - drawnW) / 2;
    const offsetY = rect.top + (rect.height - drawnH) / 2;

    const x = Math.max(0, Math.min(natW, (ev.clientX - offsetX) / scale));
    const y = Math.max(0, Math.min(natH, (ev.clientY - offsetY) / scale));
    return { x, y };
  }

  function sendLiveInput(action) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'input', action }));
    }
  }

  function bindLiveScreenEvents() {
    const stage = $('liveStage');
    const img = $('liveScreenImg');
    let isDown = false;

    img.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      stage.focus();
      const pt = mapImgCoords(ev);
      if (!pt) return;
      isDown = true;
      const button = ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left';
      sendLiveInput({
        kind: 'mouse',
        type: 'mousePressed',
        x: pt.x,
        y: pt.y,
        button,
        buttons: 1,
        clickCount: ev.detail || 1,
      });
    });

    window.addEventListener('mouseup', (ev) => {
      if (!isDown) return;
      isDown = false;
      const pt = mapImgCoords(ev);
      if (!pt) return;
      const button = ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left';
      sendLiveInput({
        kind: 'mouse',
        type: 'mouseReleased',
        x: pt.x,
        y: pt.y,
        button,
        buttons: 0,
        clickCount: 1,
      });
    });

    let lastMoveTs = 0;
    img.addEventListener('mousemove', (ev) => {
      const now = Date.now();
      if (!isDown && now - lastMoveTs < 65) return;
      lastMoveTs = now;
      const pt = mapImgCoords(ev);
      if (!pt) return;
      sendLiveInput({
        kind: 'mouse',
        type: 'mouseMoved',
        x: pt.x,
        y: pt.y,
        buttons: isDown ? 1 : 0,
      });
    });

    img.addEventListener('contextmenu', (ev) => ev.preventDefault());

    stage.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const pt = mapImgCoords(ev) || { x: 960, y: 540 };
        sendLiveInput({
          kind: 'mouse',
          type: 'mouseWheel',
          x: pt.x,
          y: pt.y,
          deltaX: ev.deltaX,
          deltaY: ev.deltaY,
        });
      },
      { passive: false }
    );

    stage.addEventListener('keydown', (ev) => {
      if (document.activeElement !== stage) return;
      if (ev.ctrlKey || ev.metaKey) return; // allow browser paste
      ev.preventDefault();
      sendLiveInput({ kind: 'key', key: ev.key });
    });

    stage.addEventListener('paste', (ev) => {
      if (document.activeElement !== stage) return;
      const text = ev.clipboardData?.getData('text');
      if (text) {
        ev.preventDefault();
        sendLiveInput({ kind: 'text', text });
        toast('Đã dán văn bản vào Chrome từ xa');
      }
    });
  }

  function closeMobileSidebar() {
    $('sidebar').classList.remove('open');
    $('sidebarBackdrop').classList.add('hidden');
  }

  // ---- Bootstrap & Global Event Delegation ----
  async function bootstrap() {
    try {
      const data = await api('/api/bootstrap');
      $('authModal').classList.add('hidden');

      state.status = data.status;
      state.recording = data.recording || { active: false };
      state.storage = data.storage;
      state.messages = data.messages || [];
      state.sessions = data.sessions || [];
      state.bookmarks = data.bookmarks || [];
      state.media = data.media || [];
      state.schedules = data.schedules || [];
      state.settings = data.settings || {};
      state.tabs = data.status?.tabs || [];

      const lanIp = (data.lanIps && data.lanIps.find((ip) => ip.startsWith('192.168.'))) || data.lanIps?.[0] || location.hostname;
      $('lanHostBadge').textContent = `${lanIp}:${data.port}`;
      $('chromeHealthText').textContent = data.status?.chromeReady
        ? `Chrome ${data.status.display} (${data.status.resolution})`
        : 'Đang khởi động Chrome...';

      renderRecordingHeader();
      renderTabsAndSessions();
      renderAllChatMessages();
      renderGallery();
      renderSchedules();
      renderStorage();
      renderSettingsForm();
      connectWs();
    } catch (err) {
      console.warn('Bootstrap waiting for auth or server:', err.message);
    }
  }

  // Wire UI controls
  function bindUiEvents() {
    // Nav tabs
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    $('splitViewBtn').addEventListener('click', toggleSplitLive);

    // Mobile sidebar
    $('openSidebarBtn').addEventListener('click', () => {
      $('sidebar').classList.add('open');
      $('sidebarBackdrop').classList.remove('hidden');
    });
    $('closeSidebarBtn').addEventListener('click', closeMobileSidebar);
    $('sidebarBackdrop').addEventListener('click', closeMobileSidebar);

    // Theme toggle
    $('themeToggleBtn').addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      localStorage.setItem('mybrowser_theme', state.theme);
      document.documentElement.setAttribute('data-theme', state.theme);
      $('themeToggleBtn').textContent = state.theme === 'dark' ? '☀️' : '🌙';
    });
    $('themeToggleBtn').textContent = state.theme === 'dark' ? '☀️' : '🌙';

    // Auth Login
    $('authForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const res = await api('/api/auth/login', {
          method: 'POST',
          body: { pin: $('pinInput').value },
        });
        state.token = res.token || '';
        localStorage.setItem('mybrowser_token', state.token);
        $('authError').classList.add('hidden');
        $('pinInput').value = '';
        await bootstrap();
      } catch (err) {
        $('authError').textContent = err.message;
        $('authError').classList.remove('hidden');
      }
    });

    // Chat submit & Quick Chips
    $('chatForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const input = $('chatInput');
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      $('chatSendBtn').disabled = true;
      try {
        await api('/api/chat', {
          method: 'POST',
          body: { text, newTab: $('openNewTabCheck').checked },
        });
      } catch (err) {
        toast(`Lỗi: ${err.message}`);
      } finally {
        $('chatSendBtn').disabled = false;
        input.focus();
      }
    });

    document.querySelectorAll('.chip[data-cmd]').forEach((chip) => {
      chip.addEventListener('click', async () => {
        const cmd = chip.dataset.cmd;
        try {
          await api('/api/chat', { method: 'POST', body: { text: cmd } });
        } catch (err) {
          toast(`Lỗi: ${err.message}`);
        }
      });
    });

    // Topbar Quick Snap & Record
    $('quickSnapBtn').addEventListener('click', async () => {
      try {
        toast('📸 Đang chụp màn hình Chrome...');
        await api('/api/capture/screenshot', {
          method: 'POST',
          body: { mode: 'viewport', postToChat: true },
        });
        toast('✅ Đã lưu ảnh chụp vào /media/DATA/mybrowser/screenshots');
      } catch (err) {
        toast(`Lỗi chụp: ${err.message}`);
      }
    });

    $('recToggleBtn').addEventListener('click', async () => {
      try {
        if (state.recording && state.recording.active) {
          toast('⏹️ Đang hoàn tất & đóng gói file MP4...');
          await api('/api/record/stop', { method: 'POST' });
          toast('🎬 Video đã lưu vào Thư viện & khung Chat!');
        } else {
          const maxDurationSec = Number($('recDurationSelect').value) || 0;
          await api('/api/record/start', {
            method: 'POST',
            body: { maxDurationSec },
          });
          toast('🔴 Đang quay video màn hình Chrome chạy ngầm!');
        }
      } catch (err) {
        toast(err.message);
      }
    });

    // Sidebar & Live Tab Strip buttons
    $('sideNewTabBtn').addEventListener('click', async () => {
      await api('/api/tabs/open', { method: 'POST', body: { url: 'https://www.google.com', newTab: true } });
    });
    $('liveNewTabBtn').addEventListener('click', async () => {
      await api('/api/tabs/open', { method: 'POST', body: { url: 'https://www.google.com', newTab: true } });
    });
    $('addBookmarkBtn').addEventListener('click', async () => {
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (!active) return;
      const res = await api('/api/bookmarks', {
        method: 'POST',
        body: { title: active.title, url: active.url },
      });
      state.bookmarks = res.bookmarks;
      renderTabsAndSessions();
      toast('⭐ Đã lưu trang hiện tại vào Yêu thích');
    });

    // Live Browser Toolbar
    $('liveAddressForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const url = $('liveUrlInput').value.trim();
      if (!url) return;
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (active) {
        await api(`/api/tabs/${encodeURIComponent(active.id)}/navigate`, {
          method: 'POST',
          body: { url },
        });
      } else {
        await api('/api/tabs/open', { method: 'POST', body: { url, newTab: true } });
      }
    });

    $('navBackBtn').addEventListener('click', async () => {
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (active) await api(`/api/tabs/${encodeURIComponent(active.id)}/history`, { method: 'POST', body: { delta: -1 } });
    });
    $('navForwardBtn').addEventListener('click', async () => {
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (active) await api(`/api/tabs/${encodeURIComponent(active.id)}/history`, { method: 'POST', body: { delta: 1 } });
    });
    $('navReloadBtn').addEventListener('click', async () => {
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (active) await api(`/api/tabs/${encodeURIComponent(active.id)}/reload`, { method: 'POST', body: { ignoreCache: true } });
    });
    $('navScrollUpBtn').addEventListener('click', async () => {
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (active) await api(`/api/tabs/${encodeURIComponent(active.id)}/scroll`, { method: 'POST', body: { deltaY: -650 } });
    });
    $('navScrollDownBtn').addEventListener('click', async () => {
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (active) await api(`/api/tabs/${encodeURIComponent(active.id)}/scroll`, { method: 'POST', body: { deltaY: 650 } });
    });
    $('liveModeSelect').addEventListener('change', (ev) => {
      state.liveMode = ev.target.value;
      syncLiveSubscription();
    });
    $('liveFullSnapBtn').addEventListener('click', async () => {
      toast('📜 Đang chụp toàn trang cuộn dài...');
      await api('/api/capture/screenshot', { method: 'POST', body: { mode: 'fullpage', postToChat: true } });
      toast('✅ Đã chụp toàn trang!');
    });
    $('liveFullscreenBtn').addEventListener('click', () => {
      const el = $('view-live');
      if (!document.fullscreenElement) el.requestFullscreen?.();
      else document.exitFullscreen?.();
    });

    // Remote text typing bar
    $('remoteTextForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      const inp = $('remoteTextInput');
      if (!inp.value) return;
      sendLiveInput({ kind: 'text', text: inp.value });
      inp.value = '';
    });
    $('sendEnterKeyBtn').addEventListener('click', () => sendLiveInput({ kind: 'key', key: 'Enter' }));
    $('sendEscKeyBtn').addEventListener('click', () => sendLiveInput({ kind: 'key', key: 'Escape' }));
    $('sendBkspKeyBtn').addEventListener('click', () => sendLiveInput({ kind: 'key', key: 'Backspace' }));

    // Gallery filters & Timelapse
    document.querySelectorAll('.filter-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.galleryFilter = btn.dataset.filter;
        document.querySelectorAll('.filter-pill').forEach((b) => b.classList.toggle('active', b === btn));
        renderGallery();
      });
    });
    $('mediaSearchInput').addEventListener('input', (ev) => {
      state.gallerySearch = ev.target.value;
      renderGallery();
    });
    $('buildAllTimelapseBtn').addEventListener('click', async () => {
      try {
        toast('🎞️ Đang ghép các ảnh chụp thành video Timelapse MP4...');
        const res = await api('/api/timelapse', { method: 'POST', body: { fps: 6 } });
        toast('✅ Đã tạo xong video Timelapse!');
        openMediaViewer(res.media.id);
      } catch (err) {
        toast(err.message);
      }
    });

    // Schedule Form
    $('scheduleForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const res = await api('/api/schedules', {
          method: 'POST',
          body: {
            url: $('schedUrl').value.trim(),
            intervalSec: Number($('schedInterval').value) || 60,
            captureMode: $('schedMode').value,
            maxCaptures: Number($('schedMax').value) || 0,
            reloadBeforeCapture: $('schedReload').checked,
          },
        });
        state.schedules = res.schedules;
        renderSchedules();
        $('schedUrl').value = '';
        toast('⏱️ Đã kích hoạt lịch chụp ảnh định kỳ chạy ngầm!');
      } catch (err) {
        toast(err.message);
      }
    });

    $('stopAllSchedBtn').addEventListener('click', async () => {
      const res = await api('/api/schedules/stop-all', { method: 'POST' });
      state.schedules = res.schedules;
      renderSchedules();
      toast('⏸ Đã tạm dừng tất cả lịch chụp định kỳ');
    });

    // System & Settings
    $('restartChromeBtn').addEventListener('click', async () => {
      toast('🔄 Đang khởi động lại Chrome trên màn hình :99...');
      await api('/api/system/restart-chrome', { method: 'POST' });
      toast('✅ Chrome đã sẵn sàng!');
    });

    $('clearChatBtn').addEventListener('click', async () => {
      await api('/api/chat', { method: 'DELETE' });
      toast('🧹 Đã làm mới khung Chat');
    });

    $('settingsForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const pinVal = $('setPin').value;
      const body = {
        openInNewTab: $('openNewTabCheck').checked,
        autoSnapOnOpen: $('setAutoSnap').checked,
        defaultFps: Number($('setFps').value) || 24,
        recordAudio: $('setAudio').checked,
        retentionMaxDays: Number($('setRetDays').value) || 0,
        retentionMaxGB: Number($('setRetGB').value) || 0,
      };
      if (pinVal !== '') {
        body.newPin = pinVal === 'off' ? '' : pinVal;
      }
      const res = await api('/api/settings', { method: 'POST', body });
      state.settings = res.settings;
      if (res.token !== null && res.token !== undefined) {
        state.token = res.token;
        localStorage.setItem('mybrowser_token', state.token);
      }
      $('setPin').value = '';
      renderSettingsForm();
      toast('✅ Đã lưu cấu hình hệ thống!');
    });

    // Viewer Modal Close
    $('viewerCloseBtn').addEventListener('click', closeMediaViewer);
    $('mediaModal').addEventListener('click', (ev) => {
      if (ev.target === $('mediaModal')) closeMediaViewer();
    });

    // Delegated clicks for dynamic items
    document.body.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const id = btn.dataset.id;

      try {
        if (act === 'focus-tab') {
          ev.stopPropagation();
          await api(`/api/tabs/${encodeURIComponent(id)}/activate`, { method: 'POST' });
          closeMobileSidebar();
        } else if (act === 'reload-tab') {
          ev.stopPropagation();
          await api(`/api/tabs/${encodeURIComponent(id)}/reload`, { method: 'POST' });
          toast('↻ Đã tải lại tab');
        } else if (act === 'close-tab') {
          ev.stopPropagation();
          await api(`/api/tabs/${encodeURIComponent(id)}`, { method: 'DELETE' });
        } else if (act === 'reopen-session') {
          ev.stopPropagation();
          await api(`/api/sessions/${encodeURIComponent(id)}/reopen`, { method: 'POST' });
          closeMobileSidebar();
        } else if (act === 'view-live-session') {
          ev.stopPropagation();
          await api(`/api/sessions/${encodeURIComponent(id)}/reopen`, { method: 'POST' });
          if (window.innerWidth > 1024 && state.currentView === 'chat') {
            if (!state.splitLive) toggleSplitLive();
          } else {
            switchView('live');
          }
        } else if (act === 'close-session') {
          ev.stopPropagation();
          await api(`/api/sessions/${encodeURIComponent(id)}/close`, { method: 'POST' });
          toast('✕ Đã đóng tab của phiên này');
        } else if (act === 'open-bookmark') {
          ev.stopPropagation();
          await api('/api/chat', { method: 'POST', body: { text: btn.dataset.url } });
          closeMobileSidebar();
        } else if (act === 'del-bookmark') {
          ev.stopPropagation();
          const res = await api(`/api/bookmarks/${encodeURIComponent(id)}`, { method: 'DELETE' });
          state.bookmarks = res.bookmarks;
          renderTabsAndSessions();
        } else if (act === 'bookmark-url') {
          const res = await api('/api/bookmarks', {
            method: 'POST',
            body: { url: btn.dataset.url, title: btn.dataset.title },
          });
          state.bookmarks = res.bookmarks;
          renderTabsAndSessions();
          toast('⭐ Đã lưu vào Yêu thích');
        } else if (act === 'snap-now') {
          await api('/api/capture/screenshot', { method: 'POST', body: { mode: 'viewport', postToChat: true } });
          toast('📸 Đã chụp màn hình!');
        } else if (act === 'rec-now') {
          if (!state.recording.active) {
            await api('/api/record/start', { method: 'POST', body: { maxDurationSec: 0 } });
            toast('🔴 Đã bắt đầu quay video!');
          } else {
            switchView('live');
          }
        } else if (act === 'sched-url') {
          $('schedUrl').value = btn.dataset.url || '';
          switchView('schedules');
          $('schedUrl').focus();
        } else if (act === 'open-viewer') {
          openMediaViewer(id);
        } else if (act === 'del-media') {
          ev.stopPropagation();
          await api(`/api/media/${encodeURIComponent(id)}`, { method: 'DELETE' });
          state.media = state.media.filter((m) => m.id !== id);
          renderGallery();
          toast('🗑 Đã xoá file khỏi /media/DATA/mybrowser');
        } else if (act === 'toggle-sched') {
          const res = await api(`/api/schedules/${encodeURIComponent(id)}/toggle`, { method: 'POST' });
          state.schedules = res.schedules;
          renderSchedules();
        } else if (act === 'run-sched') {
          toast('📸 Đang chụp ảnh theo lịch...');
          const res = await api(`/api/schedules/${encodeURIComponent(id)}/run`, { method: 'POST' });
          state.schedules = res.schedules;
          renderSchedules();
          toast('✅ Đã chụp xong!');
        } else if (act === 'timelapse-sched') {
          toast('🎞️ Đang ghép chuỗi ảnh định kỳ thành Timelapse MP4...');
          const res = await api('/api/timelapse', {
            method: 'POST',
            body: { seriesId: btn.dataset.series, fps: 8 },
          });
          toast('✅ Đã tạo xong Timelapse MP4!');
          openMediaViewer(res.media.id);
        } else if (act === 'del-sched') {
          const res = await api(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
          state.schedules = res.schedules;
          renderSchedules();
        }
      } catch (err) {
        toast(`Lỗi: ${err.message}`);
      }
    });
  }

  bindLiveScreenEvents();
  bindUiEvents();
  bootstrap();
})();

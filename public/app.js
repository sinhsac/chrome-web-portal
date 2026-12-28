'use strict';

(function () {
  const getOrCreateClientId = () => {
    let cid = localStorage.getItem('mybrowser_client_id');
    if (!cid) {
      cid = `cl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem('mybrowser_client_id', cid);
    }
    return cid;
  };
  const guessDeviceName = () => {
    const saved = localStorage.getItem('mybrowser_client_name');
    if (saved) return saved;
    const ua = navigator.userAgent || '';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/Android/i.test(ua)) return 'Android';
    if (/Macintosh/i.test(ua)) return 'Mac';
    if (/Windows/i.test(ua)) return 'Windows PC';
    return 'Browser';
  };

  const state = {
    token: localStorage.getItem('mybrowser_token') || '',
    theme: localStorage.getItem('mybrowser_theme_v2') || 'light',
    clientId: getOrCreateClientId(),
    clientName: guessDeviceName(),
    wsConnected: false,
    wsRttMs: null,
    controlLock: { lockEnabled: true, locked: false, holder: null, isOwner: false, isLockedByOther: false, canControl: true },
    queueStatus: { depth: 0, running: null },
    profiles: [],
    activeProfileId: 'default',
    servers: [],
    currentView: 'chat',
    activeMediaId: null,
    splitLive: false,
    liveMode: 'rover', // 'rover' (0% stream, smart static snap) | 'rover-3s' | 'cdp' | 'x11'
    mission: { active: false },
    telemetry: null,
    canvasTool: 'interact', // 'interact' | 'pan' | 'crop'
    viewZoom: 1, // 1.0 .. 5.0 Remote Desktop viewport zoom
    viewPanX: 0, // CSS px pan offset from centered stage
    viewPanY: 0,
    liveFrameWidth: 1920,
    liveFrameHeight: 1080,
    screenWidth: 1920,
    screenHeight: 1080,
    viewportBounds: { x: 0, y: 88, width: 1920, height: 992 },
    recordRegion: null, // { x, y, width, height } in 1920x1080 X11 coords
    dragCropRect: null, // active drag preview in X11 coords
    clickRipples: [], // [{ stageX, stageY, ts }]
    galleryFilter: 'all',
    gallerySearch: '',
    tabs: [],
    sessions: [],
    bookmarks: [],
    messages: [],
    media: [],
    schedules: [],
    recording: { active: false },
    recAnchorMs: 0,
    recBusy: false,
    storage: null,
    status: null,
    settings: {},
    ws: null,
  };

  // Apply saved theme & sync mobile status-bar color
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'dark' ? '#121826' : '#ffffff');
    }
  }
  applyTheme(state.theme);

  // Dynamic VisualViewport Fix for iOS Safari & Android Virtual Keyboard
  function initMobileViewportFix() {
    const syncHeight = () => {
      const vv = window.visualViewport;
      const h = vv ? Math.round(vv.height) : window.innerHeight;
      document.documentElement.style.setProperty('--app-height', `${h}px`);

      const fullH = window.screen?.availHeight || window.innerHeight;
      const keyboardOpen = vv ? window.innerHeight - vv.height > 110 : fullH - window.innerHeight > 160;
      document.body.classList.toggle('keyboard-open', keyboardOpen);

      if (window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
      if (keyboardOpen && state.currentView === 'chat') {
        requestAnimationFrame(() => scrollChatToBottom());
      }
    };

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncHeight);
      window.visualViewport.addEventListener('scroll', syncHeight);
    }
    window.addEventListener('resize', syncHeight);
    window.addEventListener('orientationchange', () => setTimeout(syncHeight, 180));
    syncHeight();
  }

  function scrollChatToBottom() {
    const box = document.getElementById('chatMessages');
    if (box) box.scrollTop = box.scrollHeight;
  }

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
    const headers = {
      'Content-Type': 'application/json',
      'x-client-id': state.clientId,
      'x-client-name': encodeURIComponent(state.clientName || 'Thiết bị LAN'),
      ...(opts.headers || {}),
    };
    if (state.token) {
      headers['x-portal-token'] = state.token;
      headers.Authorization = `Bearer ${state.token}`;
    }
    const res = await fetch(path, {
      ...opts,
      credentials: 'same-origin',
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.authRequired) {
      showAuthModal(data.authMode || state.authMode || 'pin');
      throw new Error(data.error || 'Cần đăng nhập');
    }
    if (res.status === 423 && data.controlLock) {
      renderControlLock(data.controlLock);
    }
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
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

  let wsPingTimer = null;

  function renderLiveConnStatus(status, rttMs = null) {
    const dot = $('liveConnDot');
    const txt = $('liveConnText');
    if (!dot || !txt) return;
    dot.className = 'conn-dot';
    if (status === 'connected') {
      dot.classList.add('conn-ok');
      const rttLabel = rttMs !== null ? ` ${rttMs}ms` : '';
      const modeLabel =
        state.liveMode === 'rover' || state.liveMode === 'rover-3s' ? 'Rover' : 'Live';
      txt.textContent = `${modeLabel}${rttLabel}`;
    } else if (status === 'reconnecting') {
      dot.classList.add('conn-wait');
      txt.textContent = 'Đang nối lại...';
    } else {
      dot.classList.add('conn-err');
      txt.textContent = 'Mất kết nối';
    }
  }

  function connectWs() {
    if (state.ws) {
      try {
        state.ws.close();
      } catch {}
    }
    if (wsPingTimer) {
      clearInterval(wsPingTimer);
      wsPingTimer = null;
    }
    renderLiveConnStatus('reconnecting');
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams();
    if (state.token) qs.set('token', state.token);
    qs.set('clientId', state.clientId);
    qs.set('clientName', state.clientName);
    const wsUrl = `${proto}//${location.host}/ws?${qs.toString()}`;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.onopen = () => {
      state.wsConnected = true;
      renderLiveConnStatus('connected', state.wsRttMs);
      syncLiveSubscription();
      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      wsPingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        }
      }, 5000);
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'pong') {
          state.wsRttMs = Math.max(0, Date.now() - Number(msg.ts || Date.now()));
          renderLiveConnStatus('connected', state.wsRttMs);
          return;
        }
        if (msg.type === 'authRequired') {
          $('authModal').classList.remove('hidden');
          return;
        }
        if (msg.type === 'hello') {
          if (msg.payload?.recording) setRecordingState(msg.payload.recording);
          if (msg.payload?.mission) renderMissionStatus(msg.payload.mission);
          if (msg.payload?.controlLock) renderControlLock(msg.payload.controlLock);
          if (msg.payload?.telemetry) renderTelemetry(msg.payload.telemetry);
          return;
        }
        if (msg.type === 'controlLock') {
          renderControlLock(msg.payload);
          return;
        }
        if (msg.type === 'controlRequest') {
          if (state.controlLock?.isOwner && msg.payload?.clientId !== state.clientId) {
            toast(`✋ "${msg.payload.name}" đang xin quyền điều khiển Chrome.`);
          }
          return;
        }
        if (msg.type === 'controlDenied') {
          if (msg.payload?.controlLock) renderControlLock(msg.payload.controlLock);
          toast(`🔒 ${msg.payload?.error || 'Đang ở chế độ Chỉ xem.'}`);
          return;
        }
        if (msg.type === 'profileChanged') {
          state.activeProfileId = msg.payload?.activeProfileId || 'default';
          if ($('activeProfileBadge')) {
            $('activeProfileBadge').textContent = msg.payload?.activeProfileName || state.activeProfileId;
          }
          loadProfilesAndServers();
          return;
        }
        if (msg.type === 'telemetry') {
          renderTelemetry(msg.payload);
          return;
        }
        if (msg.type === 'missionStatus') {
          renderMissionStatus(msg.payload || { active: false });
          return;
        }
        if (msg.type === 'focusedElement') {
          renderFocusedFieldBadge(msg.payload);
          return;
        }
        if (msg.type === 'liveFrame') {
          const p = msg.payload;
          state.liveFrameWidth = p.width || 1920;
          state.liveFrameHeight = p.height || 1080;
          if (p.screenWidth) state.screenWidth = p.screenWidth;
          if (p.screenHeight) state.screenHeight = p.screenHeight;
          if (p.viewportBounds) state.viewportBounds = p.viewportBounds;
          $('liveScreenImg').src = `data:image/jpeg;base64,${p.data}`;
          $('liveEmptyHint').classList.add('hidden');
          drawOverlayCanvas();
        } else if (msg.type === 'regionUpdated') {
          state.recordRegion = msg.payload || null;
          renderRegionUi();
          drawOverlayCanvas();
        } else if (msg.type === 'chatMessage') {
          if (!state.messages.some((m) => m.id === msg.payload.id)) {
            state.messages.push(msg.payload);
            appendChatMessageDom(msg.payload, true);
          }
        } else if (msg.type === 'chatCleared') {
          if (Array.isArray(msg.payload)) {
            state.messages = msg.payload;
          } else {
            state.messages = msg.payload?.messages || [];
            if (Array.isArray(msg.payload?.sessions)) {
              state.sessions = msg.payload.sessions;
              renderTabsAndSessions();
            }
          }
          renderAllChatMessages();
        } else if (msg.type === 'chatMessageDeleted') {
          const delId = msg.payload?.id;
          if (delId) {
            state.messages = state.messages.filter((m) => m.id !== delId);
            document.querySelector(`.msg-row[data-msg-id="${CSS.escape(delId)}"]`)?.remove();
          }
        } else if (msg.type === 'tabsUpdated') {
          if (Array.isArray(msg.payload.tabs)) state.tabs = msg.payload.tabs;
          if (Array.isArray(msg.payload.sessions)) state.sessions = msg.payload.sessions;
          renderTabsAndSessions();
          refreshChatSessionBadges();
        } else if (msg.type === 'recordingStatus') {
          setRecordingState(msg.payload || { active: false });
          refreshChatSessionBadges();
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
      state.wsConnected = false;
      if (wsPingTimer) {
        clearInterval(wsPingTimer);
        wsPingTimer = null;
      }
      renderLiveConnStatus('reconnecting');
      setTimeout(() => {
        if (state.ws === ws) connectWs();
      }, 2200);
    };
  }

  // ---- View Navigation & Split View ----
  let activeYtPlayer = null;

  function stopDetailPlayer() {
    if (activeYtPlayer) {
      try {
        activeYtPlayer.destroy();
      } catch {}
      activeYtPlayer = null;
    }
    const stage = $('detailStage');
    if (stage) {
      const v = stage.querySelector('video');
      if (v) {
        try {
          v.pause();
          v.removeAttribute('src');
          v.load();
        } catch {}
      }
      stage.innerHTML = '';
    }
  }

  function openStudio(mediaId, { pushUrl = true } = {}) {
    const item = state.media.find((m) => m.id === mediaId);
    if (!item || (item.type !== 'video' && item.type !== 'timelapse')) return;
    if (pushUrl) {
      const url = new URL(location.href);
      url.searchParams.delete('media');
      url.searchParams.set('cut', item.id);
      history.pushState(null, '', url.pathname + url.search);
    }
    switchView('studio');
    window.StudioCutOcr?.open(item);
  }

  async function refreshGalleryFromServer() {
    try {
      const res = await api('/api/media');
      if (Array.isArray(res.media)) state.media = res.media;
      if (res.storage) state.storage = res.storage;
      renderGallery();
      renderStorage();
    } catch {}
  }

  function switchView(viewName, { fromHistory = false } = {}) {
    if (state.currentView === 'media-detail' && viewName !== 'media-detail') {
      stopDetailPlayer();
      state.activeMediaId = null;
      if (!fromHistory && viewName !== 'studio') {
        const url = new URL(location.href);
        if (url.searchParams.has('media')) {
          url.searchParams.delete('media');
          history.pushState(null, '', url.pathname + url.search);
        }
      }
    }
    if (state.currentView === 'studio' && viewName !== 'studio') {
      window.StudioCutOcr?.close();
      if (!fromHistory) {
        const url = new URL(location.href);
        if (url.searchParams.has('cut')) {
          url.searchParams.delete('cut');
          history.pushState(null, '', url.pathname + url.search);
        }
      }
    }
    state.currentView = viewName;
    if (viewName !== 'chat') {
      state.splitLive = false;
      $('workspaceGrid').classList.remove('split-live');
      $('splitViewBtn').classList.remove('active');
    }
    const navTarget = viewName === 'media-detail' || viewName === 'studio' ? 'gallery' : viewName;
    document.querySelectorAll('.nav-tab, .mob-nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === navTarget);
    });
    document.querySelectorAll('.view-panel').forEach((p) => {
      p.classList.toggle('active', p.id === `view-${viewName}`);
    });
    syncLiveSubscription();
    renderRecordingHeader();
    closeMobileSidebar();
    if (viewName === 'live') {
      requestAnimationFrame(() => {
        getStageImageMetrics();
        drawOverlayCanvas();
      });
    }
    if (viewName === 'schedules') {
      loadDbStats();
      syncSettingsQuickButtons();
    }
    if (viewName === 'gallery') {
      refreshGalleryFromServer();
    }
  }

  function toggleSplitLive() {
    if (state.currentView !== 'chat') {
      switchView('chat');
    }
    state.splitLive = !state.splitLive;
    $('workspaceGrid').classList.toggle('split-live', state.splitLive);
    $('splitViewBtn').classList.toggle('active', state.splitLive);
    syncLiveSubscription();
    if (state.splitLive) {
      requestAnimationFrame(() => {
        getStageImageMetrics();
        drawOverlayCanvas();
      });
    }
  }

  // ---- Renderers ----
  function renderFocusedFieldBadge(info) {
    const badge = $('liveFocusBadge');
    const inp = $('remoteTextInput');
    const maskBtn = $('toggleRemoteMaskBtn');
    if (!badge) return;

    if (info && info.editable) {
      badge.classList.toggle('focused', !info.isPassword);
      badge.classList.toggle('password', Boolean(info.isPassword));
      if (info.isPassword) {
        badge.textContent = `🔒 Ô mật khẩu: ${info.label}`;
        if (inp) inp.type = 'password';
        maskBtn?.classList.add('masked');
      } else {
        badge.textContent = `🟢 Đang chọn: ${info.label}`;
        if (inp && !maskBtn?.dataset.manualMask) {
          inp.type = 'text';
          maskBtn?.classList.remove('masked');
        }
      }
    } else {
      badge.classList.remove('focused', 'password');
      badge.textContent = '⚪ Chạm ô nhập trên màn hình';
    }
  }

  function renderControlLock(lock) {
    if (!lock) return;
    const holderId = lock.holder?.clientId || null;
    const isOwner = Boolean(holderId && holderId === state.clientId);
    const isLockedByOther = Boolean(lock.lockEnabled && holderId && holderId !== state.clientId);
    state.controlLock = {
      ...lock,
      isOwner,
      isLockedByOther,
      canControl: !isLockedByOther,
    };

    const btn = $('controlLockBtn');
    if (btn) {
      btn.classList.remove('owner', 'locked-other');
      if (!lock.lockEnabled) {
        btn.textContent = '🔓 Mở tự do';
      } else if (isOwner) {
        btn.classList.add('owner');
        btn.textContent = '🎮 Bạn điều khiển';
      } else if (isLockedByOther) {
        btn.classList.add('locked-other');
        btn.textContent = `👁 Chỉ xem (${lock.holder.name})`;
      } else {
        btn.textContent = '🔓 Tự do';
      }
    }

    const banner = $('viewOnlyBanner');
    if (banner) {
      banner.classList.toggle('hidden', !isLockedByOther);
      if (isLockedByOther && $('viewOnlyText')) {
        $('viewOnlyText').innerHTML = `👁 <b>Chỉ xem</b> — <b>${escapeHtml(
          lock.holder.name
        )}</b> đang giữ quyền điều khiển (tự nhả sau ${lock.holder.remainingSec ?? 180}s nhàn rỗi).`;
      }
    }

    const swSum = $('swLockSummary');
    if (swSum) {
      if (!lock.lockEnabled) swSum.textContent = 'Chế độ khoá đang TẮT (nhiều người cùng điều khiển)';
      else if (isOwner) swSum.textContent = `Bạn (${state.clientName}) đang giữ quyền điều khiển`;
      else if (isLockedByOther) swSum.textContent = `${lock.holder.name} đang giữ quyền điều khiển`;
      else swSum.textContent = 'Đang trống — ai thao tác trước sẽ giữ quyền';
    }
    if ($('swLockEnabledCheck')) {
      $('swLockEnabledCheck').checked = Boolean(lock.lockEnabled);
    }
  }

  function renderTelemetry(t) {
    if (!t) return;
    state.telemetry = t;
    if (state.wsConnected) {
      renderLiveConnStatus('connected', state.wsRttMs);
    }
    if ($('telemCpu')) $('telemCpu').textContent = `${t.cpuPct ?? 0}%`;
    if ($('telemRam')) $('telemRam').textContent = `${t.ramUsedGB ?? 0}/${t.ramTotalGB ?? 0}G`;
    if ($('telemCdp') && t.cdp) {
      const ok = Boolean(t.cdp.connected);
      const lockBadge = t.cdp.recordingLocked ? '·HQ' : '';
      $('telemCdp').textContent = ok ? `OK(${t.cdp.pooledSockets || 0}${lockBadge})` : 'WAIT';
      $('telemCdp').style.color = ok ? 'var(--green)' : 'var(--amber)';
    }
    if ($('telemTabState') && t.cdp) {
      const el = $('telemTabState');
      if (t.cdp.hungTabs > 0) {
        el.innerHTML = 'Tab: <b style="color:var(--red)">⚠️ Treo</b>';
      } else if (t.cdp.errorTabs > 0) {
        el.innerHTML = 'Tab: <b style="color:var(--red)">❌ Lỗi</b>';
      } else if (t.cdp.loadingTabs > 0) {
        el.innerHTML = 'Tab: <b style="color:var(--amber)">⏳ Đang tải</b>';
      } else {
        el.innerHTML = 'Tab: <b style="color:var(--green)">✓ Sẵn sàng</b>';
      }
    }
    if ($('telemQueue') && t.queue) {
      state.queueStatus = t.queue;
      const el = $('telemQueue');
      if (t.queue.running || t.queue.depth > 0) {
        el.innerHTML = `Q: <b style="color:var(--amber)">${t.queue.depth}${
          t.queue.running ? '·' + escapeHtml(t.queue.running.name) : ''
        }</b>`;
      } else {
        el.innerHTML = `Q: <b>0</b>`;
      }
    }
    if (t.controlLock) {
      renderControlLock(t.controlLock);
    }
    if (t.activeProfileName && $('activeProfileBadge')) {
      $('activeProfileBadge').textContent = t.activeProfileName;
    }
    if (t.recording) setRecordingState(t.recording);
    if (t.mission) renderMissionStatus(t.mission);
  }

  function tabStateIcon(t) {
    if (t.crashed) return '💥';
    if (t.hung) return '⚠️';
    if (t.loadState === 'error') return '❌';
    if (t.loadState === 'loading') return '⏳';
    return t.active ? '🟢' : '🔵';
  }

  async function loadProfilesAndServers() {
    try {
      const [pRes, sRes] = await Promise.all([api('/api/profiles'), api('/api/servers')]);
      state.profiles = pRes.profiles || [];
      state.activeProfileId = pRes.activeProfileId || 'default';
      state.servers = sRes.servers || [];
      const activeP = state.profiles.find((p) => p.id === state.activeProfileId);
      if (activeP && $('activeProfileBadge')) {
        $('activeProfileBadge').textContent = activeP.name;
      }
      renderSwitcherModalLists(sRes.lanIps || [], sRes.port || 3456);
    } catch {}
  }

  function renderSwitcherModalLists(lanIps = [], port = 3456) {
    const pList = $('profilesList');
    if (pList) {
      pList.innerHTML =
        state.profiles
          .map(
            (p) => `
        <div class="sw-item ${p.active ? 'active' : ''}">
          <div class="sw-item-meta">
            <span class="profile-dot" style="background:${escapeHtml(p.color || '#3b82f6')}"></span>
            <div style="min-width:0">
              <div style="font-size:13px;font-weight:600">${escapeHtml(p.name)} ${
                p.active ? '<span style="color:var(--green);font-size:11px">(Đang chọn)</span>' : ''
              }</div>
              <div class="muted-xs">CDP :${p.cdpPort} · ${p.running ? `🟢 ${p.tabsCount} tab` : '⚪ Đang tắt'}</div>
            </div>
          </div>
          <div style="display:flex;gap:5px">
            ${
              !p.active
                ? `<button type="button" class="mini-btn active-accent" data-act="switch-profile" data-id="${escapeHtml(p.id)}">Chuyển sang</button>`
                : ''
            }
            ${
              !p.isDefault && p.running
                ? `<button type="button" class="mini-btn" data-act="stop-profile" data-id="${escapeHtml(p.id)}">Tắt</button>`
                : ''
            }
            ${
              !p.isDefault
                ? `<button type="button" class="mini-btn danger" data-act="del-profile" data-id="${escapeHtml(p.id)}">🗑</button>`
                : ''
            }
          </div>
        </div>`
          )
          .join('') || '<div class="muted-xs">Chưa có Profile nào</div>';
    }

    const sList = $('serversList');
    if (sList) {
      const localIp = lanIps.find((ip) => ip.startsWith('192.168.')) || lanIps[0] || location.hostname;
      const localHtml = `
        <div class="sw-item active">
          <div class="sw-item-meta">
            <span>🟢</span>
            <div>
              <div style="font-size:13px;font-weight:600">Máy chủ này (Local)</div>
              <div class="muted-xs">http://${escapeHtml(localIp)}:${port}</div>
            </div>
          </div>
          <span class="status-badge open">Đang mở</span>
        </div>`;
      const remoteHtml = (state.servers || [])
        .map(
          (s) => `
        <div class="sw-item">
          <div class="sw-item-meta">
            <span>🖥️</span>
            <div style="min-width:0">
              <div style="font-size:13px;font-weight:600">${escapeHtml(s.name)}</div>
              <div class="muted-xs" style="overflow:hidden;text-overflow:ellipsis">${escapeHtml(s.url)}</div>
            </div>
          </div>
          <div style="display:flex;gap:5px">
            <a class="mini-btn active-accent" href="${escapeHtml(s.url)}" target="_self">Chuyển ↗</a>
            <button type="button" class="mini-btn danger" data-act="del-server" data-id="${escapeHtml(s.id)}">🗑</button>
          </div>
        </div>`
        )
        .join('');
      sList.innerHTML = localHtml + remoteHtml;
    }
  }

  function renderMissionStatus(msn) {
    state.mission = msn || { active: false };
    const pill = $('telemMissionPill');
    const txt = $('telemMissionText');
    const stopBtn = $('msnStopBtn');
    const startBtn = $('msnStartBtn');

    if (state.mission.active) {
      if (pill) pill.style.display = 'inline-flex';
      const partInfo =
        state.mission.totalParts > 1 ? `P${state.mission.currentPart}/${state.mission.totalParts} · ` : '';
      if (txt) {
        txt.textContent = `${partInfo}Còn ${formatDuration(state.mission.remainingSec || 0)}`;
        txt.style.color = '#fbbf24';
      }
      if (stopBtn) stopBtn.classList.remove('hidden');
      if (startBtn) startBtn.disabled = true;
    } else {
      if (pill) pill.style.display = 'none';
      if (stopBtn) stopBtn.classList.add('hidden');
      if (startBtn) startBtn.disabled = false;
    }
  }

  // ---- Unified Recording Actions & Local Precision Stopwatch ----
  let localRecTickTimer = null;
  let localRecPollTimer = null;

  function setRecordingState(rec) {
    const next = rec || { active: false };
    if (next.active) {
      const srvElapsed = Number(next.elapsedSec) || 0;
      if (!state.recAnchorMs || state.recording?.id !== next.id) {
        state.recAnchorMs = Date.now() - srvElapsed * 1000;
      } else {
        const localElapsed = Math.floor((Date.now() - state.recAnchorMs) / 1000);
        if (Math.abs(localElapsed - srvElapsed) > 2) {
          state.recAnchorMs = Date.now() - srvElapsed * 1000;
        }
      }
      state.recording = next;

      if (!localRecTickTimer) {
        localRecTickTimer = setInterval(() => {
          if (state.recording && state.recording.active) {
            renderRecordingHeader();
          }
        }, 500);
      }
      if (!localRecPollTimer) {
        localRecPollTimer = setInterval(async () => {
          if (!state.recording || !state.recording.active || state.recBusy) return;
          try {
            const latest = await api('/api/record/status');
            setRecordingState(latest);
          } catch {}
        }, 3000);
      }
    } else {
      state.recording = { active: false };
      state.recAnchorMs = 0;
      if (localRecTickTimer) {
        clearInterval(localRecTickTimer);
        localRecTickTimer = null;
      }
      if (localRecPollTimer) {
        clearInterval(localRecPollTimer);
        localRecPollTimer = null;
      }
    }
    renderRecordingHeader();
  }

  async function startRecordingFlow(customDurationSec = null, splitEverySec = 0) {
    if (state.recBusy) return;
    if (state.recording && state.recording.active) {
      if (splitEverySec > 0) {
        toast('ℹ️ Đang có phiên quay chạy — bấm "⏹ DỪNG & LƯU" trước khi quay tự cắt.');
        return;
      }
      return stopRecordingFlow();
    }
    state.recBusy = true;
    renderRecordingHeader();
    try {
      const maxDurationSec =
        splitEverySec > 0
          ? 0
          : customDurationSec !== null
          ? customDurationSec
          : Number($('recDurationSelect').value) || 0;
      const res = await api('/api/record/start', {
        method: 'POST',
        body: { maxDurationSec, splitEverySec },
      });
      setRecordingState(res.status || { active: true, elapsedSec: 0 });
      refreshChatSessionBadges();
      drawOverlayCanvas();
      const regMsg = state.recording.region
        ? `vùng ${state.recording.region.width}×${state.recording.region.height}`
        : 'toàn màn hình';
      const splitMsg = splitEverySec > 0 ? ` (tự cắt mỗi ${Math.round(splitEverySec / 60)} phút/file)` : '';
      toast(`🔴 Đang quay ${regMsg}${splitMsg}! Bấm "⏹ DỪNG & LƯU" trên thanh đỏ bất kỳ lúc nào.`);
    } catch (err) {
      if (err.data && err.data.status) {
        setRecordingState(err.data.status);
        refreshChatSessionBadges();
        toast('ℹ️ Đã đồng bộ phiên đang quay — bấm nút "⏹ DỪNG & LƯU" trên thanh đỏ để dừng!');
      } else {
        toast(`Lỗi quay: ${err.message}`);
      }
    } finally {
      state.recBusy = false;
      renderRecordingHeader();
    }
  }

  async function stopRecordingFlow() {
    if (state.recBusy) return;
    state.recBusy = true;
    const stopBtn = $('recBannerStopBtn');
    if (stopBtn) stopBtn.textContent = '⏳ Đang lưu MP4...';
    $('recBtnLabel').textContent = 'Đang lưu...';
    try {
      const res = await api('/api/record/stop', { method: 'POST' });
      setRecordingState(res.status || { active: false });
      refreshChatSessionBadges();
      drawOverlayCanvas();
      toast('🎬 Đã lưu video MP4 vào khung Chat & Thư viện!');
    } catch (err) {
      toast(`Lỗi dừng quay: ${err.message}`);
    } finally {
      state.recBusy = false;
      if (stopBtn) stopBtn.textContent = '⏹ DỪNG & LƯU';
      renderRecordingHeader();
    }
  }

  async function cancelRecordingFlow() {
    if (state.recBusy) return;
    state.recBusy = true;
    try {
      const res = await api('/api/record/cancel', { method: 'POST' });
      setRecordingState(res.status || { active: false });
      refreshChatSessionBadges();
      drawOverlayCanvas();
      toast('🗑 Đã huỷ phiên quay video');
    } catch (err) {
      toast(`Lỗi huỷ quay: ${err.message}`);
    } finally {
      state.recBusy = false;
      renderRecordingHeader();
    }
  }

  function renderRecordingHeader() {
    const btn = $('recToggleBtn');
    const lbl = $('recBtnLabel');
    const sel = $('recDurationSelect');
    const banner = $('activeRecBanner');
    const isRec = Boolean(state.recording && state.recording.active);

    if (isRec) {
      btn.classList.add('recording');
      const liveElapsedSec = state.recAnchorMs
        ? Math.max(0, Math.floor((Date.now() - state.recAnchorMs) / 1000))
        : state.recording.elapsedSec || 0;
      const dur = formatDuration(liveElapsedSec);
      const splitSec = state.recording.splitEverySec || 0;
      const max =
        splitSec > 0
          ? `/${Math.round(splitSec / 60)}p #${state.recording.segmentIndex || 1}`
          : state.recording.maxDurationSec > 0
          ? `/${formatDuration(state.recording.maxDurationSec)}`
          : '';
      lbl.textContent = state.recBusy ? 'Đang lưu...' : `⏹ Dừng ${dur}`;
      sel.disabled = true;
      $('recSplit5Btn')?.classList.add('hidden');
      $('recSplit10Btn')?.classList.add('hidden');

      if (banner) {
        banner.classList.remove('hidden');
        $('recBannerTimer').textContent = `ĐANG QUAY ${dur}${max}`;
        const regTxt = state.recording.region
          ? `✂ ${state.recording.region.width}×${state.recording.region.height}`
          : 'Full 1920×1080';
        const sizeTxt = state.recording.currentBytes ? ` · ${formatBytes(state.recording.currentBytes)}` : '';
        const rateTxt = state.recording.writeKbps > 0 ? ` (${state.recording.writeKbps} KB/s)` : '';
        const splitTxt = splitSec > 0 ? ` · ↻ Tự cắt ${Math.round(splitSec / 60)}p` : '';
        $('recBannerMeta').textContent = `${regTxt}${sizeTxt}${rateTxt}${splitTxt}`;
        $('recBannerViewBtn').classList.toggle('hidden', state.currentView === 'live');
      }
    } else {
      btn.classList.remove('recording');
      lbl.textContent = state.recordRegion ? 'Quay Vùng' : 'Quay';
      sel.disabled = false;
      $('recSplit5Btn')?.classList.remove('hidden');
      $('recSplit10Btn')?.classList.remove('hidden');
      if (banner) banner.classList.add('hidden');
    }
    renderRegionUi();
  }

  function renderRegionUi() {
    const r = state.dragCropRect || state.recordRegion;
    const badge = $('regionDimensionsBadge');
    const topBtn = $('topRegionBtn');
    const topLbl = $('topRegionLabel');
    const clearBtn = $('clearRegionBtn');
    const snapRegBtn = $('snapRegionBtn');
    const quickBar = $('cropQuickBar');
    const isRec = Boolean(state.recording && state.recording.active);

    if (r) {
      const txt = `Vùng: ${r.width}×${r.height} @ (${r.x},${r.y})`;
      if (badge) {
        badge.textContent = txt;
        badge.classList.add('cropped');
      }
      if (topBtn) topBtn.classList.add('region-active');
      if (topLbl) topLbl.textContent = `${r.width}×${r.height}`;
      if (clearBtn) clearBtn.classList.toggle('hidden', !state.recordRegion);
      if (snapRegBtn) snapRegBtn.classList.toggle('hidden', !state.recordRegion);

      if (quickBar) {
        // Show floating quick bar whenever a saved crop region exists and we aren't actively dragging
        const showQuick = Boolean(state.recordRegion && !state.dragCropRect && !isRec);
        quickBar.classList.toggle('hidden', !showQuick);
        if (showQuick && $('cropQuickLabel')) {
          $('cropQuickLabel').textContent = `✂ ${state.recordRegion.width}×${state.recordRegion.height}`;
        }
      }
    } else {
      if (badge) {
        badge.textContent = `Full ${state.screenWidth}×${state.screenHeight}`;
        badge.classList.remove('cropped');
      }
      if (topBtn) topBtn.classList.remove('region-active');
      if (topLbl) topLbl.textContent = 'Toàn màn hình';
      if (clearBtn) clearBtn.classList.add('hidden');
      if (snapRegBtn) snapRegBtn.classList.add('hidden');
      if (quickBar) quickBar.classList.add('hidden');
    }
  }

  function setCanvasTool(tool) {
    state.canvasTool = tool;
    $('modeInteractBtn')?.classList.toggle('active', tool === 'interact');
    $('modePanBtn')?.classList.toggle('pan-active', tool === 'pan');
    $('modeCropBtn')?.classList.toggle('crop-active', tool === 'crop');
    $('liveStage')?.classList.toggle('pan-mode', tool === 'pan');
    $('liveStage')?.classList.toggle('crop-mode', tool === 'crop');
    drawOverlayCanvas();
  }

  async function saveRecordRegion(region) {
    try {
      const res = await api('/api/record/region', {
        method: 'POST',
        body: { region },
      });
      state.recordRegion = res.region || null;
      renderRecordingHeader();
      drawOverlayCanvas();
      if (state.recordRegion) {
        toast(`✂️ Đã đặt vùng quay: ${state.recordRegion.width}×${state.recordRegion.height}`);
      } else {
        toast('🖥️ Đã chuyển về chế độ quay Toàn màn hình (1920×1080)');
      }
    } catch (err) {
      toast(`Lỗi lưu vùng quay: ${err.message}`);
    }
  }

  function renderTabsAndSessions() {
    $('openTabsCount').textContent = state.tabs.length;
    if ($('mobileTabsDot')) $('mobileTabsDot').textContent = state.tabs.length;

    // Chat Top Open Tabs Strip (1-Tap Close & Switch directly inside Chat!)
    const chatBar = $('chatOpenTabsBar');
    if (chatBar) {
      const meaningfulTabs = state.tabs.filter((t) => t.url && t.url !== 'about:blank');
      if (meaningfulTabs.length === 0) {
        chatBar.classList.add('hidden');
      } else {
        chatBar.classList.remove('hidden');
        chatBar.innerHTML =
          `<span class="chat-tabs-label">🟢 Tab (${meaningfulTabs.length}):</span>` +
          meaningfulTabs
            .map(
              (t) => `
            <div class="chat-tab-pill ${t.active ? 'active' : ''}" data-act="focus-tab-live" data-id="${escapeHtml(t.id)}" title="${escapeHtml(t.errorText || t.title || t.url)}">
              <span>${tabStateIcon(t)}</span>
              <span class="chat-tab-pill-title">${escapeHtml(t.title || t.url)}</span>
              <button type="button" class="tab-close-hit" data-act="close-tab" data-id="${escapeHtml(t.id)}" title="Đóng tab này">✕</button>
            </div>`
            )
            .join('') +
          (meaningfulTabs.length > 1
            ? `<button type="button" class="mini-btn danger" data-act="close-all-tabs" style="flex-shrink:0">🧹 Đóng hết</button>`
            : '');
      }
    }

    // Sidebar Open Tabs
    const sideTabs = $('sidebarTabsList');
    sideTabs.innerHTML =
      state.tabs
        .map(
          (t) => `
      <div class="side-item ${t.active ? 'active' : ''}" data-act="focus-tab" data-id="${escapeHtml(t.id)}" title="${escapeHtml(t.errorText || t.url)}">
        <span>${tabStateIcon(t)}</span>
        <div class="side-item-info">
          <div class="side-item-title">${escapeHtml(t.title || t.url)}</div>
          <div class="side-item-sub">${escapeHtml(t.url)}</div>
        </div>
        <div class="side-item-actions">
          <button type="button" class="mini-btn" data-act="reload-tab" data-id="${escapeHtml(t.id)}" title="Tải lại">↻</button>
          <button type="button" class="tab-close-hit" data-act="close-tab" data-id="${escapeHtml(t.id)}" title="Đóng tab">✕</button>
        </div>
      </div>`
        )
        .join('') || '<div class="muted-xs" style="padding:6px">Chưa có tab nào</div>';

    // Live View Chrome Tab Strip & URL bar
    const strip = $('liveTabStrip');
    strip.innerHTML = state.tabs
      .map(
        (t) => `
      <div class="chrome-tab ${t.active ? 'active' : ''}" data-act="focus-tab" data-id="${escapeHtml(t.id)}" title="${escapeHtml(t.errorText || t.url)}">
        <span>${tabStateIcon(t)}</span>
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
              ? `<button type="button" class="mini-btn danger" data-act="close-session" data-id="${escapeHtml(s.id)}" title="Đóng phiên">Đóng</button>`
              : `<button type="button" class="mini-btn" data-act="reopen-session" data-id="${escapeHtml(s.id)}" title="Mở lại trên Chrome">Mở lại</button>
                 <button type="button" class="mini-btn danger" data-act="del-session" data-id="${escapeHtml(s.id)}" title="Xoá khỏi lịch sử">🗑</button>`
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
          ${
            isOpen
              ? `<button type="button" class="mini-btn danger" data-act="close-session" data-id="${escapeHtml(liveSes.id)}">✕ Đóng Tab</button>`
              : `<button type="button" class="mini-btn active-accent" data-act="reopen-session" data-id="${escapeHtml(liveSes.id)}">🔄 Mở lại Tab</button>`
          }
          <button type="button" class="mini-btn" data-act="view-live-session" data-id="${escapeHtml(liveSes.id)}">🖱️ Click &amp; Login</button>
          <button type="button" class="mini-btn ${state.recording?.active ? 'danger' : ''}" data-act="rec-now">${
      state.recording?.active ? '⏹ Dừng & Lưu Video' : '🔴 Quay video'
    }</button>
          <button type="button" class="mini-btn" data-act="crop-live-session" data-id="${escapeHtml(liveSes.id)}">✂️ Chọn vùng</button>
          <button type="button" class="mini-btn" data-act="snap-now">📸 Chụp</button>
          <button type="button" class="mini-btn" data-act="mission-url" data-url="${escapeHtml(liveSes.url)}">⏱️ Hẹn giờ quay</button>
          <button type="button" class="mini-btn" data-act="sched-url" data-url="${escapeHtml(liveSes.url)}">⏱️ Định kỳ</button>
          <button type="button" class="mini-btn" data-act="bookmark-url" data-url="${escapeHtml(liveSes.url)}" data-title="${escapeHtml(
      liveSes.title || ''
    )}">⭐ Lưu</button>
        </div>
      </div>`;
  }

  function mediaDownloadUrl(relPath) {
    const base = mediaUrl(relPath);
    if (!base) return '';
    return base.includes('?') ? `${base}&dl=1` : `${base}?dl=1`;
  }

  function buildChatMediaHtml(m) {
    const src = mediaUrl(m.relPath);
    const dlSrc = mediaDownloadUrl(m.relPath);
    const thumb = m.thumbRelPath ? mediaUrl(m.thumbRelPath) : src;
    if (m.type === 'video' || m.type === 'timelapse') {
      return `
        <div class="chat-media-box">
          <video controls preload="none" playsinline poster="${escapeHtml(thumb)}" src="${escapeHtml(src)}"></video>
          <div class="chat-media-bar">
            <span>${m.type === 'timelapse' ? '🎞️ Timelapse' : '🎬 Video MP4'} · ${formatBytes(m.sizeBytes)}</span>
            <div style="display:flex;gap:8px">
              <button class="mini-btn" data-act="open-viewer" data-id="${escapeHtml(m.id)}">⛶ Phóng to</button>
              <a class="mini-btn" href="${escapeHtml(dlSrc)}" download="${escapeHtml(m.filename)}">⬇ Tải về</a>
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

    const canDel = msg.id && msg.id !== 'welcome-msg';
    row.innerHTML = `
      <div class="msg-bubble">
        <div>${renderMarkdownLite(msg.text)}</div>
        ${extraHtml}
      </div>
      <div class="msg-time">
        <span>${formatTime(msg.createdAt)}</span>
        ${canDel ? `<button type="button" class="msg-del-btn" data-act="del-chat-msg" data-id="${escapeHtml(msg.id)}" title="Xoá tin nhắn này">🗑 Xoá</button>` : ''}
      </div>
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
    if ($('mobMediaBadge')) $('mobMediaBadge').textContent = state.media.length;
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
      video: 'MP4',
      timelapse: 'TIMELAPSE',
      screenshot: 'ẢNH',
      pdf: 'PDF',
    };

    grid.className = 'media-grid yt-grid';
    grid.innerHTML = filtered
      .map((m) => {
        const src = mediaUrl(m.relPath);
        const thumb = m.thumbRelPath ? mediaUrl(m.thumbRelPath) : src;
        const avatarLetter = String(m.domain || 'M').replace(/^www\./, '').charAt(0).toUpperCase() || 'M';
        return `
        <article class="yt-card">
          <div class="yt-thumb-box" data-act="open-viewer" data-id="${escapeHtml(m.id)}">
            ${
              m.type === 'pdf'
                ? '<div class="pdf-placeholder" style="color:#fff">📄</div>'
                : `<img src="${escapeHtml(thumb)}" alt="${escapeHtml(m.title)}" loading="lazy" decoding="async" />`
            }
            ${m.type !== 'video' ? `<span class="yt-type-tag">${badgeMap[m.type] || m.type}</span>` : ''}
            ${m.durationSec ? `<span class="yt-duration">${formatDuration(m.durationSec)}</span>` : ''}
          </div>
          <div class="yt-card-row">
            <div class="yt-avatar">${escapeHtml(avatarLetter)}</div>
            <div class="yt-card-meta">
              <div class="yt-card-title" data-act="open-viewer" data-id="${escapeHtml(m.id)}" title="${escapeHtml(m.title)}">${escapeHtml(m.title || m.filename)}</div>
              <div class="yt-card-sub">${escapeHtml(m.domain || 'Chrome')} · ${formatBytes(m.sizeBytes)} · ${formatTime(m.createdAt)}</div>
              <div class="yt-card-quick">
                <a class="mini-btn" href="${escapeHtml(mediaDownloadUrl(m.relPath))}" download="${escapeHtml(m.filename)}">⬇ Tải</a>
                ${m.url ? `<button class="mini-btn" data-act="open-bookmark" data-url="${escapeHtml(m.url)}">🌐 URL</button>` : ''}
                <button class="mini-btn danger" data-act="del-media" data-id="${escapeHtml(m.id)}">🗑</button>
              </div>
            </div>
          </div>
        </article>`;
      })
      .join('');
  }

  function renderSchedules() {
    const activeCount = state.schedules.filter((s) => s.enabled).length;
    const badge = $('schedCountBadge');
    badge.textContent = activeCount;
    badge.classList.toggle('hidden', activeCount === 0);
    if ($('mobSchedBadge')) {
      $('mobSchedBadge').textContent = activeCount;
      $('mobSchedBadge').classList.toggle('hidden', activeCount === 0);
    }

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

  function showAuthModal(mode = 'pin') {
    state.authMode = mode;
    const isPortal = mode === 'portal';
    const portalFields = $('authPortalFields');
    const pinFields = $('authPinFields');
    const sub = $('authSubtitle');
    if (portalFields) portalFields.classList.toggle('hidden', !isPortal);
    if (pinFields) pinFields.classList.toggle('hidden', isPortal);
    if (sub) {
      sub.textContent = isPortal
        ? 'Đăng nhập bằng tài khoản hotrogiaiphapso.info (tương tự myai.hotrogiaiphapso.info)'
        : 'Nhập mã PIN để điều khiển trình duyệt Chrome máy chủ';
    }
    $('authError')?.classList.add('hidden');
    $('authModal')?.classList.remove('hidden');
  }

  function renderAuthUserRow(user) {
    const row = $('authSessionRow');
    if (!row) return;
    if (user && user.username) {
      row.classList.remove('hidden');
      if ($('authUserLabel')) $('authUserLabel').textContent = `👤 ${user.username}`;
      if ($('authUserRole')) $('authUserRole').textContent = `Quyền: ${user.role || 'user'} · hotrogiaiphapso.info`;
    } else if (state.authMode === 'pin' && state.token) {
      row.classList.remove('hidden');
      if ($('authUserLabel')) $('authUserLabel').textContent = '🔒 Đang dùng mã PIN LAN';
      if ($('authUserRole')) $('authUserRole').textContent = 'Chế độ xác thực cục bộ';
    } else {
      row.classList.add('hidden');
    }
  }

  function renderSettingsForm() {
    const s = state.settings || {};
    $('openNewTabCheck').checked = s.openInNewTab !== false;
    if ($('setVideoQuality')) $('setVideoQuality').value = s.videoQuality || 'hq';
    $('setFps').value = String(s.defaultFps || 30);
    $('setRetDays').value = s.retentionMaxDays || 0;
    $('setRetGB').value = s.retentionMaxGB || 0;
    $('setAudio').checked = s.recordAudio !== false;
    $('setAutoSnap').checked = s.autoSnapOnOpen !== false;
    if ($('setPortalAuth')) $('setPortalAuth').checked = Boolean(s.portalAuthEnabled);
    if ($('setAllowNonAdmin')) $('setAllowNonAdmin').checked = Boolean(s.allowNonAdminUsers);
    $('setPin').placeholder = s.pinEnabled
      ? 'Đang BẬT mã PIN (nhập trống để tắt)'
      : 'Đang TẮT mã PIN (nhập để bật)';
  }

  // ---- Dedicated Full-Page Media Detail & Cinema Player ----
  function openMediaViewer(mediaId, { pushUrl = true } = {}) {
    const idx = state.media.findIndex((m) => m.id === mediaId);
    if (idx === -1) return;
    const item = state.media[idx];
    state.activeMediaId = item.id;

    if (pushUrl) {
      const url = new URL(location.href);
      if (url.searchParams.get('media') !== item.id) {
        url.searchParams.set('media', item.id);
        history.pushState({ mediaId: item.id }, '', url.pathname + url.search);
      }
    }

    // Pause live screen WS frames while watching video so 100% of LAN Wi-Fi goes to playback
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'subscribeLive', enabled: false, mode: state.liveMode }));
    }

    const src = mediaUrl(item.relPath);
    const dlSrc = mediaDownloadUrl(item.relPath);
    const poster = item.thumbRelPath ? mediaUrl(item.thumbRelPath) : '';
    const typeLabels = {
      video: '🎬 VIDEO MP4',
      timelapse: '🎞️ TIMELAPSE',
      screenshot: '📸 ẢNH CHỤP',
      pdf: '📄 PDF',
    };

    const domainLabel = item.domain || 'MyBrowser';
    const avatarLetter = domainLabel.replace(/^www\./, '').charAt(0).toUpperCase() || 'M';
    $('detailTitle').textContent = item.title || item.filename;
    if ($('detailAvatar')) $('detailAvatar').textContent = avatarLetter;
    if ($('detailDomainName')) $('detailDomainName').textContent = domainLabel;
    if ($('detailSubStats')) {
      $('detailSubStats').textContent = `${formatBytes(item.sizeBytes)} · ${formatTime(item.createdAt)}`;
    }
    $('detailTypeBadge').textContent = typeLabels[item.type] || item.type.toUpperCase();
    $('detailFilename').textContent = item.relPath || item.filename;
    $('detailDownloadBtn').href = dlSrc;
    $('detailDownloadBtn').setAttribute('download', item.filename);

    const studioBtn = $('detailOpenStudioBtn');
    if (studioBtn) {
      const canCut = item.type === 'video' || item.type === 'timelapse';
      studioBtn.classList.toggle('hidden', !canCut);
      studioBtn.dataset.mediaId = item.id;
    }

    const openUrlBtn = $('detailOpenUrlBtn');
    if (item.url) {
      openUrlBtn.classList.remove('hidden');
      openUrlBtn.dataset.url = item.url;
    } else {
      openUrlBtn.classList.add('hidden');
    }

    const pills = [];
    if (item.durationSec) pills.push(`⏱ ${formatDuration(item.durationSec)}`);
    if (item.width && item.height) pills.push(`📐 ${item.width}×${item.height}`);
    pills.push(`💾 ${formatBytes(item.sizeBytes)}`);
    if (item.withAudio) pills.push('🔊 Âm thanh AAC');
    if (item.domain) pills.push(`🌐 ${item.domain}`);
    pills.push(`🕒 ${formatTime(item.createdAt)}`);
    $('detailMetaPills').innerHTML = pills
      .map((p) => `<span class="detail-pill">${escapeHtml(p)}</span>`)
      .join('');

    // Prev / Next buttons
    const prevBtn = $('detailPrevBtn');
    const nextBtn = $('detailNextBtn');
    prevBtn.disabled = idx <= 0;
    nextBtn.disabled = idx >= state.media.length - 1;
    const prevId = idx > 0 ? state.media[idx - 1].id : '';
    const nextId = idx < state.media.length - 1 ? state.media[idx + 1].id : '';
    prevBtn.dataset.targetId = prevId;
    nextBtn.dataset.targetId = nextId;

    // Render YouTube-style custom player stage
    const stage = $('detailStage');
    stopDetailPlayer();
    if ((item.type === 'video' || item.type === 'timelapse') && typeof window.createYouTubePlayer === 'function') {
      activeYtPlayer = window.createYouTubePlayer({
        container: stage,
        src,
        poster,
        autoplay: true,
        onNext: nextId ? () => openMediaViewer(nextId) : null,
        onEnded: () => {
          if ($('ytAutoplayNext')?.checked && nextId) {
            openMediaViewer(nextId);
          }
        },
        onToggleTheater: () => {
          $('detailLayout')?.classList.toggle('theater');
        },
      });
    } else if (item.type === 'video' || item.type === 'timelapse') {
      stage.innerHTML = `<video controls autoplay playsinline preload="auto"${
        poster ? ` poster="${escapeHtml(poster)}"` : ''
      } src="${escapeHtml(src)}"></video>`;
    } else if (item.type === 'screenshot') {
      stage.innerHTML = `<img src="${escapeHtml(src)}" alt="${escapeHtml(item.title)}" />`;
    } else {
      stage.innerHTML = `<iframe src="${escapeHtml(src)}"></iframe>`;
    }

    // YouTube Up Next sidebar (up to 20 recent items)
    const relList = $('detailRelatedList');
    relList.innerHTML = state.media
      .slice(0, 20)
      .map((m) => {
        const thumb = m.thumbRelPath ? mediaUrl(m.thumbRelPath) : mediaUrl(m.relPath);
        const isCurrent = m.id === item.id;
        return `
        <div class="yt-upnext-item ${isCurrent ? 'active' : ''}" data-act="open-viewer" data-id="${escapeHtml(m.id)}">
          <div class="yt-upnext-thumb-wrap">
            ${
              m.type === 'pdf'
                ? '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:24px;color:#fff">📄</div>'
                : `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" decoding="async" />`
            }
            ${m.durationSec ? `<span class="yt-duration">${formatDuration(m.durationSec)}</span>` : ''}
          </div>
          <div class="yt-upnext-info">
            <div class="yt-upnext-title">${escapeHtml(m.title || m.filename)}</div>
            <div class="yt-upnext-sub">${escapeHtml(m.domain || 'Chrome')}</div>
            <div class="yt-upnext-sub">${formatBytes(m.sizeBytes)} · ${formatTime(m.createdAt)}</div>
          </div>
        </div>`;
      })
      .join('');

    switchView('media-detail', { fromHistory: true });
    $('view-media-detail').querySelector('.detail-scroll')?.scrollTo({ top: 0 });
  }

  function closeMediaViewer() {
    switchView('gallery');
  }

  // ---- Remote Desktop Viewport Camera (Zoom, Pan, Multi-Touch Pinch & 8-Handle ROI Crop) ----
  function renderZoomHud() {
    const pctBtn = $('zoomResetBtn');
    if (!pctBtn) return;
    const pct = Math.round((state.viewZoom || 1) * 100);
    pctBtn.textContent = state.viewZoom > 1.02 ? `🔍 ${pct}% ↺` : '🔍 100%';
    pctBtn.classList.toggle('zoomed', state.viewZoom > 1.02);
  }

  function getStageImageMetrics() {
    const stage = $('liveStage');
    const img = $('liveScreenImg');
    if (!stage || !img) return null;
    const stageRect = stage.getBoundingClientRect();
    const stageW = stageRect.width;
    const stageH = stageRect.height;
    if (!stageW || !stageH) return null;

    const natW = state.liveFrameWidth || img.naturalWidth || 1920;
    const natH = state.liveFrameHeight || img.naturalHeight || 1080;
    const fitScale = Math.min(stageW / natW, stageH / natH);

    state.viewZoom = Math.max(1, Math.min(5, Number(state.viewZoom) || 1));
    const scale = fitScale * state.viewZoom;
    const drawnW = natW * scale;
    const drawnH = natH * scale;

    const maxPanX = Math.max(0, (drawnW - stageW) / 2);
    const maxPanY = Math.max(0, (drawnH - stageH) / 2);
    state.viewPanX = Math.max(-maxPanX, Math.min(maxPanX, state.viewPanX || 0));
    state.viewPanY = Math.max(-maxPanY, Math.min(maxPanY, state.viewPanY || 0));

    const offsetX = (stageW - drawnW) / 2 + state.viewPanX;
    const offsetY = (stageH - drawnH) / 2 + state.viewPanY;

    img.style.width = `${drawnW.toFixed(1)}px`;
    img.style.height = `${drawnH.toFixed(1)}px`;
    img.style.transform = `translate3d(${offsetX.toFixed(1)}px, ${offsetY.toFixed(1)}px, 0)`;

    return {
      stageRect,
      stageW,
      stageH,
      natW,
      natH,
      fitScale,
      scale,
      drawnW,
      drawnH,
      offsetX,
      offsetY,
    };
  }

  function zoomAtStagePoint(targetZoom, focalStageX = null, focalStageY = null) {
    const m0 = getStageImageMetrics();
    const clampedZoom = Math.max(1, Math.min(5, Number(targetZoom) || 1));
    if (!m0) {
      state.viewZoom = clampedZoom;
      if (clampedZoom <= 1.001) {
        state.viewPanX = 0;
        state.viewPanY = 0;
      }
      renderZoomHud();
      return;
    }

    const fxStage = focalStageX !== null ? focalStageX : m0.stageW / 2;
    const fyStage = focalStageY !== null ? focalStageY : m0.stageH / 2;
    const frameFocalX = (fxStage - m0.offsetX) / m0.scale;
    const frameFocalY = (fyStage - m0.offsetY) / m0.scale;

    state.viewZoom = clampedZoom;
    if (clampedZoom <= 1.001) {
      state.viewZoom = 1;
      state.viewPanX = 0;
      state.viewPanY = 0;
    } else {
      const s1 = m0.fitScale * state.viewZoom;
      const drawnW1 = m0.natW * s1;
      const drawnH1 = m0.natH * s1;
      const newOffsetX = fxStage - frameFocalX * s1;
      const newOffsetY = fyStage - frameFocalY * s1;
      state.viewPanX = newOffsetX - (m0.stageW - drawnW1) / 2;
      state.viewPanY = newOffsetY - (m0.stageH - drawnH1) / 2;
    }

    getStageImageMetrics();
    renderZoomHud();
    drawOverlayCanvas();
  }

  function clientToFrameAndScreen(clientX, clientY) {
    const m = getStageImageMetrics();
    if (!m) return null;
    const stageX = clientX - m.stageRect.left;
    const stageY = clientY - m.stageRect.top;

    const frameX = Math.max(0, Math.min(m.natW, (stageX - m.offsetX) / m.scale));
    const frameY = Math.max(0, Math.min(m.natH, (stageY - m.offsetY) / m.scale));

    let screenX = frameX;
    let screenY = frameY;
    const isX11Frame = state.liveMode !== 'cdp';
    if (!isX11Frame) {
      const vp = state.viewportBounds || { x: 0, y: 88, width: 1920, height: 992 };
      screenX = vp.x + frameX * ((vp.width || m.natW) / m.natW);
      screenY = vp.y + frameY * ((vp.height || m.natH) / m.natH);
    }
    screenX = Math.max(0, Math.min(state.screenWidth, Math.round(screenX)));
    screenY = Math.max(0, Math.min(state.screenHeight, Math.round(screenY)));

    return { stageX, stageY, frameX, frameY, screenX, screenY };
  }

  function screenRectToStageRect(rect, metrics = null) {
    const m = metrics || getStageImageMetrics();
    if (!m || !rect) return null;
    let fx = rect.x;
    let fy = rect.y;
    let fw = rect.width;
    let fh = rect.height;

    if (state.liveMode === 'cdp') {
      const vp = state.viewportBounds || { x: 0, y: 88, width: 1920, height: 992 };
      const scaleX = m.natW / (vp.width || m.natW);
      const scaleY = m.natH / (vp.height || m.natH);
      fx = (rect.x - vp.x) * scaleX;
      fy = (rect.y - vp.y) * scaleY;
      fw = rect.width * scaleX;
      fh = rect.height * scaleY;
    }

    return {
      x: m.offsetX + fx * m.scale,
      y: m.offsetY + fy * m.scale,
      w: fw * m.scale,
      h: fh * m.scale,
    };
  }

  function getCropHandles(sr) {
    const mx = sr.x + sr.w / 2;
    const my = sr.y + sr.h / 2;
    return [
      { id: 'nw', x: sr.x, y: sr.y },
      { id: 'ne', x: sr.x + sr.w, y: sr.y },
      { id: 'sw', x: sr.x, y: sr.y + sr.h },
      { id: 'se', x: sr.x + sr.w, y: sr.y + sr.h },
      { id: 'n', x: mx, y: sr.y },
      { id: 's', x: mx, y: sr.y + sr.h },
      { id: 'w', x: sr.x, y: my },
      { id: 'e', x: sr.x + sr.w, y: my },
    ];
  }

  function hitTestCropAction(stageX, stageY, rect) {
    if (!rect) return 'new';
    const sr = screenRectToStageRect(rect);
    if (!sr) return 'new';

    // 1. Prioritize big center move handle (✥) so dragging the whole ROI on mobile is effortless!
    const cx = sr.x + sr.w / 2;
    const cy = sr.y + sr.h / 2;
    if (Math.hypot(stageX - cx, stageY - cy) <= 28) {
      return 'move';
    }

    // 2. Corner & edge resize handles
    const hitRadius = Math.min(18, Math.max(12, Math.min(sr.w, sr.h) * 0.22));
    for (const h of getCropHandles(sr)) {
      if (Math.hypot(stageX - h.x, stageY - h.y) <= hitRadius) {
        return h.id;
      }
    }

    // 3. Anywhere else inside ROI moves the whole box
    if (stageX >= sr.x && stageX <= sr.x + sr.w && stageY >= sr.y && stageY <= sr.y + sr.h) {
      return 'move';
    }
    return 'new';
  }

  function drawOverlayCanvas() {
    const canvas = $('overlayCanvas');
    const stage = $('liveStage');
    if (!canvas || !stage) return;
    const m = getStageImageMetrics();
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (!w || !h) return;

    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const activeRect = state.dragCropRect || state.recordRegion;
    if (activeRect && m) {
      const sr = screenRectToStageRect(activeRect, m);
      if (sr && sr.w > 3 && sr.h > 3) {
        if (state.canvasTool === 'crop' || state.dragCropRect) {
          ctx.fillStyle = 'rgba(0, 0, 0, 0.52)';
          ctx.fillRect(0, 0, w, h);
          ctx.clearRect(sr.x, sr.y, sr.w, sr.h);
        }

        ctx.strokeStyle = state.recording?.active ? '#ef4444' : '#f59e0b';
        ctx.lineWidth = 2;
        ctx.setLineDash(state.canvasTool === 'crop' ? [] : [7, 5]);
        ctx.strokeRect(sr.x, sr.y, sr.w, sr.h);
        ctx.setLineDash([]);

        // 8 Touch-Friendly Resize Handles + Big Center Move Handle (✥) in crop mode
        if (state.canvasTool === 'crop' && !(state.recording && state.recording.active)) {
          for (const hPt of getCropHandles(sr)) {
            ctx.beginPath();
            ctx.arc(hPt.x, hPt.y, hPt.id.length === 2 ? 6.5 : 5, 0, Math.PI * 2);
            ctx.fillStyle = '#f59e0b';
            ctx.fill();
            ctx.lineWidth = 1.5;
            ctx.strokeStyle = '#0f172a';
            ctx.stroke();
          }

          // Center drag handle for effortless whole-ROI dragging on mobile
          const cx = sr.x + sr.w / 2;
          const cy = sr.y + sr.h / 2;
          ctx.beginPath();
          ctx.arc(cx, cy, 18, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(245, 158, 11, 0.88)';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#0f172a';
          ctx.stroke();
          ctx.fillStyle = '#0f172a';
          ctx.font = 'bold 16px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('✥', cx, cy + 1);
          ctx.textAlign = 'left';
          ctx.textBaseline = 'alphabetic';
        }

        // Dimensions label pill
        const label = `${state.recording?.active ? '● REC ' : '✂ '}${activeRect.width}×${activeRect.height}`;
        ctx.font = 'bold 12px monospace';
        const tw = ctx.measureText(label).width + 14;
        const lx = Math.max(4, Math.min(w - tw - 4, sr.x));
        const ly = Math.max(44, sr.y > 26 ? sr.y - 24 : sr.y + 6);
        ctx.fillStyle = state.recording?.active ? 'rgba(220, 38, 38, 0.9)' : 'rgba(245, 158, 11, 0.92)';
        ctx.fillRect(lx, ly, tw, 20);
        ctx.fillStyle = state.recording?.active ? '#fff' : '#0f172a';
        ctx.fillText(label, lx + 7, ly + 14);
      }
    } else if (state.canvasTool === 'crop') {
      const hint = '✂ Chụm 2 ngón để Zoom, kéo 1 ngón để khoanh vùng';
      ctx.font = '600 12.5px sans-serif';
      const tw = Math.min(w - 16, ctx.measureText(hint).width + 22);
      const lx = (w - tw) / 2;
      ctx.fillStyle = 'rgba(245, 158, 11, 0.92)';
      ctx.fillRect(lx, 46, tw, 26);
      ctx.fillStyle = '#0f172a';
      ctx.fillText(hint, lx + 11, 63);
    }

    // Remote Desktop Mini-Map Radar when Zoomed In (> 1.04x)
    if (m && state.viewZoom > 1.04) {
      const mapW = 92;
      const mapH = Math.round(mapW * (m.natH / m.natW));
      const mapX = w - mapW - 10;
      const mapY = 10;

      ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
      ctx.fillRect(mapX, mapY, mapW, mapH);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)';
      ctx.lineWidth = 1;
      ctx.strokeRect(mapX, mapY, mapW, mapH);

      // Active ROI box inside Mini-Map
      if (activeRect) {
        let rFx = activeRect.x;
        let rFy = activeRect.y;
        let rFw = activeRect.width;
        let rFh = activeRect.height;
        if (state.liveMode === 'cdp') {
          const vp = state.viewportBounds || { x: 0, y: 88, width: 1920, height: 992 };
          rFx = (activeRect.x - vp.x) * (m.natW / (vp.width || m.natW));
          rFy = (activeRect.y - vp.y) * (m.natH / (vp.height || m.natH));
          rFw = activeRect.width * (m.natW / (vp.width || m.natW));
          rFh = activeRect.height * (m.natH / (vp.height || m.natH));
        }
        ctx.strokeStyle = state.recording?.active ? '#ef4444' : '#f59e0b';
        ctx.lineWidth = 1.2;
        ctx.strokeRect(
          mapX + (rFx / m.natW) * mapW,
          mapY + (rFy / m.natH) * mapH,
          (rFw / m.natW) * mapW,
          (rFh / m.natH) * mapH
        );
      }

      // Visible Camera Viewport Box inside Mini-Map
      const visX = Math.max(0, -m.offsetX / m.scale);
      const visY = Math.max(0, -m.offsetY / m.scale);
      const visW = Math.min(m.natW - visX, w / m.scale);
      const visH = Math.min(m.natH - visY, h / m.scale);

      ctx.fillStyle = 'rgba(56, 189, 248, 0.22)';
      ctx.fillRect(
        mapX + (visX / m.natW) * mapW,
        mapY + (visY / m.natH) * mapH,
        (visW / m.natW) * mapW,
        (visH / m.natH) * mapH
      );
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(
        mapX + (visX / m.natW) * mapW,
        mapY + (visY / m.natH) * mapH,
        (visW / m.natW) * mapW,
        (visH / m.natH) * mapH
      );
    }

    // Visual click feedback ripples
    const now = Date.now();
    state.clickRipples = state.clickRipples.filter((r) => now - r.ts < 420);
    for (const r of state.clickRipples) {
      const p = (now - r.ts) / 420;
      ctx.beginPath();
      ctx.arc(r.stageX, r.stageY, 6 + p * 20, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(59, 130, 246, ${(1 - p).toFixed(2)})`;
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }
    if (state.clickRipples.length > 0) {
      requestAnimationFrame(drawOverlayCanvas);
    }

    ctx.restore();
  }

  function sendLiveInput(action) {
    const backendMode = state.liveMode === 'cdp' ? 'cdp' : 'x11';
    const enriched = { mode: backendMode, ...action };
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'input', action: enriched }));
    } else {
      api('/api/browser/input', { method: 'POST', body: { action: enriched } }).catch(() => {});
    }
  }

  function applyCropTransform(mode, origRect, startScreen, curScreen) {
    const sw = state.screenWidth || 1920;
    const sh = state.screenHeight || 1080;
    const dx = curScreen.x - startScreen.x;
    const dy = curScreen.y - startScreen.y;
    const even = (n) => n - (n % 2);

    if (mode === 'new') {
      const x1 = even(Math.max(0, Math.min(startScreen.x, curScreen.x)));
      const y1 = even(Math.max(0, Math.min(startScreen.y, curScreen.y)));
      const x2 = Math.min(sw, Math.max(startScreen.x, curScreen.x));
      const y2 = Math.min(sh, Math.max(startScreen.y, curScreen.y));
      return {
        x: x1,
        y: y1,
        width: Math.max(64, even(Math.min(sw - x1, x2 - x1))),
        height: Math.max(64, even(Math.min(sh - y1, y2 - y1))),
      };
    }

    if (mode === 'move') {
      const nx = even(Math.max(0, Math.min(sw - origRect.width, origRect.x + dx)));
      const ny = even(Math.max(0, Math.min(sh - origRect.height, origRect.y + dy)));
      return { x: nx, y: ny, width: origRect.width, height: origRect.height };
    }

    // Corner or edge resize (nw, ne, sw, se, n, s, w, e)
    let left = origRect.x;
    let top = origRect.y;
    let right = origRect.x + origRect.width;
    let bottom = origRect.y + origRect.height;

    if (mode.includes('w')) left = Math.max(0, Math.min(right - 64, origRect.x + dx));
    if (mode.includes('e')) right = Math.min(sw, Math.max(left + 64, origRect.x + origRect.width + dx));
    if (mode.includes('n')) top = Math.max(0, Math.min(bottom - 64, origRect.y + dy));
    if (mode.includes('s')) bottom = Math.min(sh, Math.max(top + 64, origRect.y + origRect.height + dy));

    const fx = even(Math.floor(left));
    const fy = even(Math.floor(top));
    const fw = Math.max(64, even(Math.floor(right - fx)));
    const fh = Math.max(64, even(Math.floor(bottom - fy)));
    return { x: fx, y: fy, width: Math.min(sw - fx, fw), height: Math.min(sh - fy, fh) };
  }

  function bindLiveScreenEvents() {
    const stage = $('liveStage');
    const canvas = $('overlayCanvas');
    const activePointers = new Map(); // pointerId -> { clientX, clientY }
    let pinchPrevDist = 0;
    let pinchPrevMid = null;
    let multiTouchSession = false;

    let mouseDownActive = false;
    let panDragLast = null;
    let pendingTouchTap = null;
    let lastPanTapTs = 0;
    let cropDragState = null; // { mode, origRect, startScreen }

    window.addEventListener('resize', () => {
      getStageImageMetrics();
      drawOverlayCanvas();
    });

    function getTwoPointers() {
      const pts = Array.from(activePointers.values());
      if (pts.length < 2) return null;
      const [p1, p2] = pts;
      const dist = Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY);
      const mid = {
        clientX: (p1.clientX + p2.clientX) / 2,
        clientY: (p1.clientY + p2.clientY) / 2,
      };
      return { dist, mid };
    }

    canvas.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      canvas.setPointerCapture?.(ev.pointerId);
      stage.focus();
      activePointers.set(ev.pointerId, { clientX: ev.clientX, clientY: ev.clientY });

      // 2-Finger Pinch-to-Zoom & Pan overrides any 1-finger action immediately!
      if (activePointers.size >= 2) {
        multiTouchSession = true;
        pendingTouchTap = null;
        panDragLast = null;
        if (cropDragState) {
          cropDragState = null;
          state.dragCropRect = null;
          renderRegionUi();
        }
        const two = getTwoPointers();
        if (two) {
          pinchPrevDist = two.dist;
          pinchPrevMid = two.mid;
        }
        drawOverlayCanvas();
        return;
      }

      multiTouchSession = false;
      const pt = clientToFrameAndScreen(ev.clientX, ev.clientY);
      if (!pt) return;

      // Mode 1: Pan / Zoom Remote Desktop camera
      if (state.canvasTool === 'pan' || ev.button === 1) {
        panDragLast = { clientX: ev.clientX, clientY: ev.clientY, moved: false };
        return;
      }

      // Mode 2: ROI Crop Draw / Move / 8-Handle Precision Resize
      if (state.canvasTool === 'crop') {
        if (state.recording && state.recording.active) {
          toast('⚠️ Hãy dừng phiên quay hiện tại trước khi đổi kích thước vùng quay.');
          return;
        }
        const baseRect = state.recordRegion;
        const mode = hitTestCropAction(pt.stageX, pt.stageY, baseRect);
        cropDragState = {
          mode,
          origRect: baseRect ? { ...baseRect } : null,
          startScreen: { x: pt.screenX, y: pt.screenY },
        };
        if (mode === 'new') {
          state.dragCropRect = { x: pt.screenX, y: pt.screenY, width: 64, height: 64 };
        } else {
          state.dragCropRect = { ...baseRect };
        }
        renderRegionUi();
        drawOverlayCanvas();
        return;
      }

      // Mode 3: Interactive Click & Login
      if (ev.pointerType === 'touch') {
        // Defer click until pointerup so 2-finger pinch or 1-thumb pan while zoomed never misfires a click!
        pendingTouchTap = {
          startClientX: ev.clientX,
          startClientY: ev.clientY,
          lastClientX: ev.clientX,
          lastClientY: ev.clientY,
          moved: false,
        };
        return;
      }

      // Desktop Mouse: immediate press
      mouseDownActive = true;
      state.clickRipples.push({ stageX: pt.stageX, stageY: pt.stageY, ts: Date.now() });
      drawOverlayCanvas();

      const button = ev.button === 2 ? 'right' : 'left';
      const targetX = state.liveMode === 'cdp' ? pt.frameX : pt.screenX;
      const targetY = state.liveMode === 'cdp' ? pt.frameY : pt.screenY;
      sendLiveInput({
        kind: 'mouse',
        type: 'mousePressed',
        x: targetX,
        y: targetY,
        button,
        buttons: 1,
        clickCount: ev.detail || 1,
      });
    });

    let lastMoveTs = 0;
    canvas.addEventListener('pointermove', (ev) => {
      if (activePointers.has(ev.pointerId)) {
        activePointers.set(ev.pointerId, { clientX: ev.clientX, clientY: ev.clientY });
      }

      // Handle 2-Finger Pinch-Zoom + Pan
      if (activePointers.size >= 2) {
        const two = getTwoPointers();
        const m = getStageImageMetrics();
        if (two && m && pinchPrevDist > 8 && pinchPrevMid) {
          const midStageX = two.mid.clientX - m.stageRect.left;
          const midStageY = two.mid.clientY - m.stageRect.top;
          const panDx = two.mid.clientX - pinchPrevMid.clientX;
          const panDy = two.mid.clientY - pinchPrevMid.clientY;
          state.viewPanX += panDx;
          state.viewPanY += panDy;
          const ratio = two.dist / pinchPrevDist;
          zoomAtStagePoint(state.viewZoom * ratio, midStageX, midStageY);
          pinchPrevDist = two.dist;
          pinchPrevMid = two.mid;
        }
        return;
      }

      if (multiTouchSession) return;

      // Dedicated Pan mode drag
      if (panDragLast) {
        const dx = ev.clientX - panDragLast.clientX;
        const dy = ev.clientY - panDragLast.clientY;
        if (Math.hypot(dx, dy) > 4) panDragLast.moved = true;
        panDragLast.clientX = ev.clientX;
        panDragLast.clientY = ev.clientY;
        state.viewPanX += dx;
        state.viewPanY += dy;
        getStageImageMetrics();
        drawOverlayCanvas();
        return;
      }

      const pt = clientToFrameAndScreen(ev.clientX, ev.clientY);
      if (!pt) return;

      // ROI Crop Drag / Resize / Move
      if (state.canvasTool === 'crop') {
        if (!cropDragState) return;
        state.dragCropRect = applyCropTransform(
          cropDragState.mode,
          cropDragState.origRect,
          cropDragState.startScreen,
          { x: pt.screenX, y: pt.screenY }
        );
        renderRegionUi();
        drawOverlayCanvas();
        return;
      }

      // Touch in Interact mode: 1-thumb drag pans camera smoothly when zoomed in!
      if (pendingTouchTap) {
        const totalDist = Math.hypot(
          ev.clientX - pendingTouchTap.startClientX,
          ev.clientY - pendingTouchTap.startClientY
        );
        if (totalDist > 9) {
          pendingTouchTap.moved = true;
        }
        if (pendingTouchTap.moved && state.viewZoom > 1.02) {
          const dx = ev.clientX - pendingTouchTap.lastClientX;
          const dy = ev.clientY - pendingTouchTap.lastClientY;
          state.viewPanX += dx;
          state.viewPanY += dy;
          getStageImageMetrics();
          drawOverlayCanvas();
        }
        pendingTouchTap.lastClientX = ev.clientX;
        pendingTouchTap.lastClientY = ev.clientY;
        return;
      }

      // Desktop mouse move
      const now = Date.now();
      if (!mouseDownActive && now - lastMoveTs < 65) return;
      lastMoveTs = now;
      const targetX = state.liveMode === 'cdp' ? pt.frameX : pt.screenX;
      const targetY = state.liveMode === 'cdp' ? pt.frameY : pt.screenY;
      sendLiveInput({
        kind: 'mouse',
        type: 'mouseMoved',
        x: targetX,
        y: targetY,
        buttons: mouseDownActive ? 1 : 0,
      });
    });

    async function handlePointerEnd(ev) {
      activePointers.delete(ev.pointerId);
      if (activePointers.size >= 2) {
        const two = getTwoPointers();
        if (two) {
          pinchPrevDist = two.dist;
          pinchPrevMid = two.mid;
        }
        return;
      }
      if (activePointers.size === 1 && multiTouchSession) {
        return;
      }
      if (multiTouchSession && activePointers.size === 0) {
        multiTouchSession = false;
        return;
      }

      const pt = clientToFrameAndScreen(ev.clientX, ev.clientY);

      if (panDragLast) {
        const wasMoved = panDragLast.moved;
        panDragLast = null;
        if (!wasMoved && pt) {
          const now = Date.now();
          if (now - lastPanTapTs < 320) {
            // Double-tap in Pan mode toggles 1x <-> 2.5x zoom at tap spot!
            zoomAtStagePoint(state.viewZoom > 1.2 ? 1 : 2.5, pt.stageX, pt.stageY);
            lastPanTapTs = 0;
          } else {
            lastPanTapTs = now;
          }
        }
        return;
      }

      if (state.canvasTool === 'crop' && cropDragState) {
        const wasNew = cropDragState.mode === 'new';
        const finalRect = state.dragCropRect;
        state.dragCropRect = null;
        cropDragState = null;
        if (finalRect && finalRect.width >= 64 && finalRect.height >= 64) {
          await saveRecordRegion(finalRect);
          // Keep in crop mode when fine-tuning handles while zoomed; switch to interact only if not zoomed on new box
          if (wasNew && state.viewZoom <= 1.05) {
            setCanvasTool('interact');
          }
        } else {
          renderRegionUi();
          drawOverlayCanvas();
        }
        return;
      }

      if (pendingTouchTap) {
        const tapInfo = pendingTouchTap;
        pendingTouchTap = null;
        if (!tapInfo.moved && pt) {
          state.clickRipples.push({ stageX: pt.stageX, stageY: pt.stageY, ts: Date.now() });
          drawOverlayCanvas();
          const targetX = state.liveMode === 'cdp' ? pt.frameX : pt.screenX;
          const targetY = state.liveMode === 'cdp' ? pt.frameY : pt.screenY;
          sendLiveInput({
            kind: 'mouse',
            type: 'mousePressed',
            x: targetX,
            y: targetY,
            button: 'left',
            buttons: 1,
            clickCount: 1,
          });
          setTimeout(() => {
            sendLiveInput({
              kind: 'mouse',
              type: 'mouseReleased',
              x: targetX,
              y: targetY,
              button: 'left',
              buttons: 0,
              clickCount: 1,
            });
          }, 35);
        }
        return;
      }

      if (mouseDownActive) {
        mouseDownActive = false;
        if (!pt) return;
        const button = ev.button === 2 ? 'right' : 'left';
        const targetX = state.liveMode === 'x11' ? pt.screenX : pt.frameX;
        const targetY = state.liveMode === 'x11' ? pt.screenY : pt.frameY;
        sendLiveInput({
          kind: 'mouse',
          type: 'mouseReleased',
          x: targetX,
          y: targetY,
          button,
          buttons: 0,
          clickCount: 1,
        });
      }
    }

    canvas.addEventListener('pointerup', handlePointerEnd);
    canvas.addEventListener('pointercancel', handlePointerEnd);
    canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());

    stage.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const pt = clientToFrameAndScreen(ev.clientX, ev.clientY);
        // Ctrl + Wheel or Trackpad Pinch -> Zoom Remote Desktop Viewport!
        if (ev.ctrlKey || ev.metaKey || state.canvasTool === 'pan') {
          const factor = ev.deltaY < 0 ? 1.18 : 1 / 1.18;
          zoomAtStagePoint(state.viewZoom * factor, pt ? pt.stageX : null, pt ? pt.stageY : null);
          return;
        }
        const targetX = pt ? (state.liveMode === 'cdp' ? pt.frameX : pt.screenX) : 960;
        const targetY = pt ? (state.liveMode === 'cdp' ? pt.frameY : pt.screenY) : 540;
        sendLiveInput({
          kind: 'mouse',
          type: 'mouseWheel',
          x: targetX,
          y: targetY,
          deltaX: ev.deltaX,
          deltaY: ev.deltaY,
        });
      },
      { passive: false }
    );

    stage.addEventListener('keydown', (ev) => {
      if (document.activeElement !== stage) return;
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'a') {
        ev.preventDefault();
        sendLiveInput({ kind: 'key', key: 'Ctrl+A' });
        return;
      }
      if (ev.ctrlKey || ev.metaKey) return; // allow browser native Ctrl+V paste event
      ev.preventDefault();
      if (ev.key === 'Tab' && ev.shiftKey) {
        sendLiveInput({ kind: 'key', key: 'Shift+Tab' });
      } else {
        sendLiveInput({ kind: 'key', key: ev.key });
      }
    });

    stage.addEventListener('paste', (ev) => {
      if (document.activeElement !== stage) return;
      const text = ev.clipboardData?.getData('text');
      if (text) {
        ev.preventDefault();
        sendLiveInput({ kind: 'text', text });
        toast('📋 Đã dán văn bản vào ô đang chọn trên Chrome');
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
      const check = await api('/api/auth/check');
      state.authMode = check.authMode || 'none';
      state.authUser = check.user || null;
      renderAuthUserRow(state.authUser);
      if (check.authRequired && !check.authenticated) {
        showAuthModal(check.authMode || 'pin');
        return;
      }
      const data = await api('/api/bootstrap');
      $('authModal').classList.add('hidden');

      state.status = data.status;
      setRecordingState(data.recording || { active: false });
      if (data.mission) renderMissionStatus(data.mission);
      if (data.controlLock) renderControlLock(data.controlLock);
      if (Array.isArray(data.profiles)) state.profiles = data.profiles;
      if (data.activeProfileId) state.activeProfileId = data.activeProfileId;
      if (Array.isArray(data.servers)) state.servers = data.servers;
      if (data.telemetry) renderTelemetry(data.telemetry);
      renderSwitcherModalLists(data.lanIps || [], data.port || 3456);
      state.storage = data.storage;
      state.messages = data.messages || [];
      state.sessions = data.sessions || [];
      state.bookmarks = data.bookmarks || [];
      state.media = data.media || [];
      state.schedules = data.schedules || [];
      state.settings = data.settings || {};
      state.recordRegion = data.settings?.recordRegion || null;
      if (data.status?.viewportBounds) state.viewportBounds = data.status.viewportBounds;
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

      // Restore dedicated Media Detail or Studio Cut & OCR Page if user refreshed or opened a direct link
      const params = new URLSearchParams(location.search);
      const cutId = params.get('cut');
      const mid = params.get('media');
      if (cutId && state.media.some((x) => x.id === cutId)) {
        openStudio(cutId, { pushUrl: false });
      } else if (mid && state.media.some((x) => x.id === mid)) {
        openMediaViewer(mid, { pushUrl: false });
      }
    } catch (err) {
      console.warn('Bootstrap waiting for auth or server:', err.message);
    }
  }

  // Wire UI controls
  function bindUiEvents() {
    // Desktop & Mobile Nav tabs
    document.querySelectorAll('.nav-tab, .mob-nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    // Chat scroll-to-bottom FAB
    const chatBox = $('chatMessages');
    const scrollBtn = $('scrollBottomBtn');
    if (chatBox && scrollBtn) {
      chatBox.addEventListener('scroll', () => {
        const dist = chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight;
        scrollBtn.classList.toggle('hidden', dist < 140);
      });
      scrollBtn.addEventListener('click', () => scrollChatToBottom());
    }

    // Mobile Live floating scroll buttons
    $('mobScrollUpBtn')?.addEventListener('click', async () => {
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (active) await api(`/api/tabs/${encodeURIComponent(active.id)}/scroll`, { method: 'POST', body: { deltaY: -550 } });
    });
    $('mobScrollDownBtn')?.addEventListener('click', async () => {
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (active) await api(`/api/tabs/${encodeURIComponent(active.id)}/scroll`, { method: 'POST', body: { deltaY: 550 } });
    });

    $('splitViewBtn').addEventListener('click', toggleSplitLive);

    $('topRegionBtn').addEventListener('click', () => {
      if (state.currentView !== 'live' && !state.splitLive) {
        if (window.innerWidth > 1024 && state.currentView === 'chat') {
          toggleSplitLive();
        } else {
          switchView('live');
        }
      }
      setCanvasTool('crop');
      toast('✂️ Kéo chuột trên khung hình Live để khoanh vùng cần Quay Video!');
    });

    // Canvas Mode Switcher, Remote Desktop Zoom HUD & Crop Presets
    $('modeInteractBtn').addEventListener('click', () => setCanvasTool('interact'));
    $('modePanBtn')?.addEventListener('click', () => {
      setCanvasTool('pan');
      toast('✋ Vuốt 1 ngón hoặc chụm 2 ngón để trượt & Zoom khung nhìn (chạm đúp để Zoom 2.5×)');
    });
    $('modeCropBtn').addEventListener('click', () => {
      setCanvasTool('crop');
      toast('✂️ Chụm 2 ngón để Zoom to, kéo 1 ngón để khoanh hoặc chỉnh 8 cạnh khung ROI');
    });

    $('roverSnapRefreshBtn')?.addEventListener('click', () => {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify({ type: 'requestRoverSnap' }));
        toast('📸 Đã cập nhật ảnh chụp mới nhất từ Server');
      }
    });

    // Autonomous Rover Mission Form
    $('missionForm')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const res = await api('/api/mission/start', {
          method: 'POST',
          body: {
            url: $('msnUrl').value.trim(),
            totalDurationSec: Number($('msnDuration').value) || 900,
            segmentSec: Number($('msnSegment').value) || 0,
            closeTabOnDone: $('msnCloseTab').checked,
            autoPlayMedia: true,
          },
        });
        renderMissionStatus(res.status);
        $('msnUrl').value = '';
        toast('▶️ Đã bật hẹn giờ quay video! Xem tiến độ ở thanh trên cùng & khung Chat.');
        switchView('chat');
      } catch (err) {
        toast(`Lỗi giao việc: ${err.message}`);
      }
    });

    $('msnStopBtn')?.addEventListener('click', async () => {
      await api('/api/mission/stop', { method: 'POST', body: {} });
      toast('⏹ Đã gửi lệnh kết thúc sớm & lưu an toàn các phần đã quay!');
    });

    $('zoomInBtn')?.addEventListener('click', () => {
      zoomAtStagePoint(Math.min(5, Math.round((state.viewZoom + 0.75) * 100) / 100));
    });
    $('zoomOutBtn')?.addEventListener('click', () => {
      zoomAtStagePoint(Math.max(1, Math.round((state.viewZoom - 0.75) * 100) / 100));
    });
    $('zoomResetBtn')?.addEventListener('click', () => {
      // Quick 1-tap toggle: 100% -> 225% -> 100%
      if (state.viewZoom > 1.05) {
        zoomAtStagePoint(1);
      } else {
        zoomAtStagePoint(2.25);
      }
    });
    $('clearRegionBtn').addEventListener('click', () => saveRecordRegion(null));
    $('snapRegionBtn').addEventListener('click', async () => {
      if (!state.recordRegion) return;
      toast('📸 Đang chụp riêng vùng đã chọn...');
      await api('/api/capture/screenshot', {
        method: 'POST',
        body: { mode: 'region', region: state.recordRegion, postToChat: true },
      });
      toast('✅ Đã chụp ảnh vùng chọn!');
    });

    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (state.recording && state.recording.active) {
          toast('⚠️ Hãy dừng phiên quay hiện tại trước khi đổi vùng quay.');
          return;
        }
        const p = btn.dataset.preset;
        const sw = state.screenWidth || 1920;
        const sh = state.screenHeight || 1080;
        let rw = 1280;
        let rh = 720;
        if (p === '9:16') {
          rw = 540;
          rh = 960;
        } else if (p === '1:1') {
          rw = 800;
          rh = 800;
        }
        const rx = Math.floor((sw - rw) / 2);
        const ry = Math.floor((sh - rh) / 2);
        await saveRecordRegion({ x: rx, y: ry, width: rw, height: rh });
      });
    });

    // Login Assistant & Toggle
    $('toggleLoginPanelBtn').addEventListener('click', () => {
      const panel = $('loginControlPanel');
      panel.classList.toggle('hidden');
      $('toggleLoginPanelBtn').classList.toggle('active-accent', !panel.classList.contains('hidden'));
      setTimeout(drawOverlayCanvas, 50);
    });

    $('togglePassVisBtn').addEventListener('click', () => {
      const inp = $('loginPassInp');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    });

    $('autoFillLoginBtn').addEventListener('click', async () => {
      const username = $('loginUserInp').value;
      const password = $('loginPassInp').value;
      if (!username && !password) {
        toast('⚠️ Nhập Tài khoản và Mật khẩu vào 2 ô trên trước, sau đó click vào ô User trên màn hình rồi bấm Tự điền!');
        $('loginUserInp').focus();
        return;
      }
      await api('/api/browser/input', {
        method: 'POST',
        body: {
          action: {
            kind: 'loginFill',
            username,
            password,
            tabToPassword: Boolean(username && password),
            submit: true,
          },
        },
      });
      toast('🔑 Đã tự động điền thông tin & gửi lệnh Đăng nhập!');
    });

    $('fillUserOnlyBtn').addEventListener('click', async () => {
      const username = $('loginUserInp').value;
      if (!username) return toast('Nhập Tài khoản trước khi bấm Điền User');
      await api('/api/browser/input', {
        method: 'POST',
        body: { action: { kind: 'loginFill', username, tabToPassword: false, submit: false } },
      });
      toast('👤 Đã điền Tài khoản vào ô đang chọn');
    });

    $('fillPassOnlyBtn').addEventListener('click', async () => {
      const password = $('loginPassInp').value;
      if (!password) return toast('Nhập Mật khẩu trước khi bấm Điền Pass');
      await api('/api/browser/input', {
        method: 'POST',
        body: { action: { kind: 'loginFill', password, tabToPassword: false, submit: false } },
      });
      toast('🔒 Đã điền Mật khẩu vào ô đang chọn');
    });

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
      localStorage.setItem('mybrowser_theme_v2', state.theme);
      applyTheme(state.theme);
      $('themeToggleBtn').textContent = state.theme === 'dark' ? '☀️' : '🌙';
    });
    $('themeToggleBtn').textContent = state.theme === 'dark' ? '☀️' : '🌙';

    // Auth Login
    $('authForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const submitBtn = $('authSubmitBtn');
      const errEl = $('authError');
      const isPortal =
        state.authMode === 'portal' ||
        ($('authPortalFields') && !$('authPortalFields').classList.contains('hidden'));
      if (errEl) errEl.classList.add('hidden');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = '⏳ Đang đăng nhập...';
      }
      try {
        const body = isPortal
          ? {
              username: $('authUsernameInput')?.value.trim() || '',
              password: $('authPasswordInput')?.value || '',
            }
          : { pin: $('pinInput')?.value || '' };
        const res = await api('/api/auth/login', {
          method: 'POST',
          body,
        });
        state.token = res.token || '';
        state.authUser = res.user || null;
        if (res.authMode) state.authMode = res.authMode;
        localStorage.setItem('mybrowser_token', state.token);
        if ($('pinInput')) $('pinInput').value = '';
        if ($('authPasswordInput')) $('authPasswordInput').value = '';
        renderAuthUserRow(state.authUser);
        await bootstrap();
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message || 'Đăng nhập thất bại';
          errEl.classList.remove('hidden');
        }
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Đăng nhập';
        }
      }
    });

    $('authLogoutBtn')?.addEventListener('click', async () => {
      try {
        await api('/api/auth/logout', { method: 'POST' });
      } catch {}
      state.token = '';
      state.authUser = null;
      localStorage.removeItem('mybrowser_token');
      renderAuthUserRow(null);
      showAuthModal(state.authMode || 'portal');
      toast('Đã đăng xuất');
    });

    // Chat submit & Quick Chips
    // Remote Control Lock & Profile/Server Switcher UI
    $('controlLockBtn')?.addEventListener('click', async () => {
      try {
        if (state.controlLock?.isOwner) {
          const res = await api('/api/control/release', { method: 'POST' });
          renderControlLock(res.status);
          toast('🔓 Đã nhả quyền điều khiển cho thiết bị khác.');
        } else if (state.controlLock?.isLockedByOther) {
          $('switcherModal')?.classList.remove('hidden');
          loadProfilesAndServers();
        } else {
          const res = await api('/api/control/acquire', { method: 'POST', body: { name: state.clientName } });
          renderControlLock(res.status);
          toast('🎮 Bạn đang giữ quyền điều khiển độc quyền!');
        }
      } catch (err) {
        toast(err.message);
      }
    });

    $('requestControlBtn')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/control/request', { method: 'POST', body: { name: state.clientName } });
        renderControlLock(res.status);
        toast('✋ Đã gửi yêu cầu xin quyền điều khiển.');
      } catch (err) {
        toast(err.message);
      }
    });

    $('takeoverControlBtn')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/control/acquire', { method: 'POST', body: { force: true, name: state.clientName } });
        renderControlLock(res.status);
        toast('⚡ Đã giành quyền điều khiển Chrome!');
      } catch (err) {
        toast(err.message);
      }
    });

    $('switcherModalBtn')?.addEventListener('click', () => {
      if ($('deviceNameInput')) $('deviceNameInput').value = state.clientName;
      $('switcherModal')?.classList.remove('hidden');
      loadProfilesAndServers();
    });
    $('closeSwitcherBtn')?.addEventListener('click', () => $('switcherModal')?.classList.add('hidden'));
    $('switcherModal')?.addEventListener('click', (ev) => {
      if (ev.target === $('switcherModal')) $('switcherModal').classList.add('hidden');
    });

    $('saveDeviceNameBtn')?.addEventListener('click', () => {
      const val = ($('deviceNameInput')?.value || '').trim().slice(0, 40);
      if (!val) return;
      state.clientName = val;
      localStorage.setItem('mybrowser_client_name', val);
      toast(`✅ Đã lưu tên thiết bị: ${val}`);
      connectWs();
    });

    $('swAcquireLockBtn')?.addEventListener('click', async () => {
      const res = await api('/api/control/acquire', { method: 'POST', body: { force: true, name: state.clientName } });
      renderControlLock(res.status);
      toast('🎮 Đã giữ quyền điều khiển!');
    });
    $('swReleaseLockBtn')?.addEventListener('click', async () => {
      const res = await api('/api/control/release', { method: 'POST', body: { force: true } });
      renderControlLock(res.status);
      toast('🔓 Đã nhả quyền điều khiển.');
    });
    $('swLockEnabledCheck')?.addEventListener('change', async (ev) => {
      const res = await api('/api/control/enabled', { method: 'POST', body: { enabled: ev.target.checked } });
      renderControlLock(res.controlLock);
    });

    $('createProfileForm')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const inp = $('newProfileName');
      const name = inp.value.trim();
      if (!name) return;
      try {
        const colors = ['#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4'];
        const color = colors[state.profiles.length % colors.length];
        await api('/api/profiles', { method: 'POST', body: { name, color } });
        inp.value = '';
        await loadProfilesAndServers();
        toast(`✅ Đã tạo Profile độc lập "${name}"`);
      } catch (err) {
        toast(err.message);
      }
    });

    $('addServerForm')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const name = $('newServerName').value.trim();
      const url = $('newServerUrl').value.trim();
      if (!url) return;
      try {
        await api('/api/servers', { method: 'POST', body: { name, url } });
        $('newServerName').value = '';
        $('newServerUrl').value = '';
        await loadProfilesAndServers();
        toast('✅ Đã thêm máy chủ Chrome vào danh sách chuyển nhanh!');
      } catch (err) {
        toast(err.message);
      }
    });

    $('openNewTabCheck').addEventListener('change', () => {});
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

    $('recToggleBtn').addEventListener('click', () => {
      if (state.recording && state.recording.active) stopRecordingFlow();
      else startRecordingFlow();
    });
    $('recSplit5Btn')?.addEventListener('click', () => startRecordingFlow(0, 300));
    $('recSplit10Btn')?.addEventListener('click', () => startRecordingFlow(0, 600));

    // Global Active Recording Banner buttons
    $('recBannerStopBtn')?.addEventListener('click', () => stopRecordingFlow());
    $('recBannerCancelBtn')?.addEventListener('click', () => cancelRecordingFlow());
    $('recBannerViewBtn')?.addEventListener('click', () => switchView('live'));

    // Floating Crop Quick-Action Bar buttons
    $('cropStartRecBtn')?.addEventListener('click', () => startRecordingFlow());
    $('cropStartRec5Btn')?.addEventListener('click', () => startRecordingFlow(0, 300));
    $('cropStartRec10Btn')?.addEventListener('click', () => startRecordingFlow(0, 600));
    $('cropSnapNowBtn')?.addEventListener('click', async () => {
      if (!state.recordRegion) return;
      toast('📸 Đang chụp ảnh vùng đã chọn...');
      await api('/api/capture/screenshot', {
        method: 'POST',
        body: { mode: 'region', region: state.recordRegion, postToChat: true },
      });
      toast('✅ Đã gửi ảnh vùng chọn vào khung Chat!');
    });
    $('cropRedrawBtn')?.addEventListener('click', () => {
      setCanvasTool('crop');
      toast('✥ Kéo tâm vàng để di chuyển cả khung, kéo 8 chấm tròn để đổi cỡ!');
    });
    $('cropClearQuickBtn')?.addEventListener('click', () => saveRecordRegion(null));

    // D-Pad nudge buttons to shift entire ROI precisely (ideal near mobile screen edges!)
    document.querySelectorAll('.nudge-btn[data-nudge]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!state.recordRegion) return;
        if (state.recording && state.recording.active) {
          return toast('⚠️ Hãy dừng quay trước khi dịch chuyển vùng ROI.');
        }
        const [dx, dy] = btn.dataset.nudge.split(',').map(Number);
        const r = state.recordRegion;
        const sw = state.screenWidth || 1920;
        const sh = state.screenHeight || 1080;
        const nx = Math.max(0, Math.min(sw - r.width, r.x + dx));
        const ny = Math.max(0, Math.min(sh - r.height, r.y + dy));
        const evenX = nx - (nx % 2);
        const evenY = ny - (ny % 2);
        state.recordRegion = { ...r, x: evenX, y: evenY };
        renderRegionUi();
        drawOverlayCanvas();
        await api('/api/record/region', { method: 'POST', body: { region: state.recordRegion } });
      });
    });

    // Re-sync recording & tabs whenever user unlocks phone or switches back to browser tab
    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState === 'visible') {
        try {
          const rec = await api('/api/record/status');
          setRecordingState(rec || { active: false });
          const tRes = await api('/api/tabs');
          if (tRes.tabs) state.tabs = tRes.tabs;
          if (tRes.sessions) state.sessions = tRes.sessions;
          renderTabsAndSessions();
          refreshChatSessionBadges();
        } catch {}
      }
    });

    // Sidebar & Live Tab Strip buttons
    $('sideCloseAllTabsBtn')?.addEventListener('click', async () => {
      const res = await api('/api/tabs/close-all', { method: 'POST' });
      if (res.tabs) state.tabs = res.tabs;
      if (res.sessions) state.sessions = res.sessions;
      renderTabsAndSessions();
      refreshChatSessionBadges();
      toast('🧹 Đã đóng tất cả các tab');
    });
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

    // Live Browser Toolbar (Full-width mobile URL bar w/ clear & auto-select)
    const liveUrlInp = $('liveUrlInput');
    liveUrlInp?.addEventListener('focus', () => {
      setTimeout(() => {
        try {
          liveUrlInp.select();
        } catch {}
      }, 20);
    });
    $('clearLiveUrlBtn')?.addEventListener('click', () => {
      if (!liveUrlInp) return;
      liveUrlInp.value = '';
      liveUrlInp.focus();
    });

    $('liveAddressForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const url = liveUrlInp.value.trim();
      if (!url) return;
      liveUrlInp.blur(); // hide mobile keyboard to immediately reveal page
      const active = state.tabs.find((t) => t.active) || state.tabs[0];
      if (active) {
        await api(`/api/tabs/${encodeURIComponent(active.id)}/navigate`, {
          method: 'POST',
          body: { url },
        });
      } else {
        await api('/api/tabs/open', { method: 'POST', body: { url, newTab: true } });
      }
      toast('🌐 Đang chuyển tới URL...');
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

    // Remote Desktop Bottom Input Dock: Send, Send+Tab, Send+Enter, Mask Toggle & Virtual Keys
    async function dispatchRemoteText(afterKey = null) {
      const inp = $('remoteTextInput');
      if (!inp) return;
      const val = inp.value;
      if (!val && afterKey) {
        sendLiveInput({ kind: 'key', key: afterKey });
        return;
      }
      if (!val) {
        inp.focus();
        return toast('Nhập thông tin cần gửi vào ô trước!');
      }
      inp.value = '';
      await api('/api/browser/input', {
        method: 'POST',
        body: {
          action: {
            kind: 'text',
            text: val,
            afterKey,
          },
        },
      });
      if (afterKey === 'Tab') {
        toast('⌨️ Đã gửi & nhấn Tab chuyển sang ô tiếp theo!');
        inp.focus();
      } else if (afterKey === 'Enter') {
        toast('🚀 Đã gửi & nhấn Enter đăng nhập!');
      } else {
        toast('⌨️ Đã gửi thông tin sang ô đang chọn trên Chrome!');
      }
    }

    $('remoteTextForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      dispatchRemoteText(null).catch((err) => toast(err.message));
    });
    $('sendTextAndTabBtn')?.addEventListener('click', () => {
      dispatchRemoteText('Tab').catch((err) => toast(err.message));
    });
    $('sendTextAndEnterBtn')?.addEventListener('click', () => {
      dispatchRemoteText('Enter').catch((err) => toast(err.message));
    });
    $('toggleRemoteMaskBtn')?.addEventListener('click', () => {
      const inp = $('remoteTextInput');
      const btn = $('toggleRemoteMaskBtn');
      if (!inp || !btn) return;
      const toPass = inp.type === 'text';
      inp.type = toPass ? 'password' : 'text';
      if (toPass) btn.dataset.manualMask = '1';
      else delete btn.dataset.manualMask;
      btn.classList.toggle('masked', toPass);
      inp.focus();
    });

    $('clearFieldBtn').addEventListener('click', () => sendLiveInput({ kind: 'key', key: 'ClearField' }));
    $('sendTabKeyBtn').addEventListener('click', () => sendLiveInput({ kind: 'key', key: 'Tab' }));
    $('sendShiftTabBtn').addEventListener('click', () => sendLiveInput({ kind: 'key', key: 'Shift+Tab' }));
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

    function syncSettingsQuickButtons() {
      $('setThemeLightBtn')?.classList.toggle('active', state.theme !== 'dark');
      $('setThemeDarkBtn')?.classList.toggle('active', state.theme === 'dark');
    }

    async function loadDbStats() {
      const box = $('dbSummary');
      if (!box) return;
      try {
        const db = await api('/api/system/db');
        const c = db.counts || {};
        box.innerHTML = `
          <div class="db-stats-grid">
            <div class="db-stat-pill"><span>Engine</span><b>SQLite ${escapeHtml(db.version || '')}</b></div>
            <div class="db-stat-pill"><span>Chế độ</span><b>${escapeHtml((db.journalMode || 'wal').toUpperCase())}</b></div>
            <div class="db-stat-pill"><span>Tìm kiếm</span><b>${db.fts5 ? 'FTS5 (Không dấu)' : 'Cơ bản'}</b></div>
            <div class="db-stat-pill"><span>Dung lượng DB</span><b>${formatBytes(db.sizeBytes || 0)}</b></div>
            <div class="db-stat-pill"><span>Media</span><b>${c.media ?? 0}</b></div>
            <div class="db-stat-pill"><span>Phiên URL</span><b>${c.sessions ?? 0}</b></div>
            <div class="db-stat-pill"><span>Tin nhắn</span><b>${c.messages ?? 0}</b></div>
            <div class="db-stat-pill"><span>Profiles</span><b>${c.profiles ?? 0}</b></div>
          </div>
          <div class="muted-xs" style="margin-top:8px">File: <code>${escapeHtml(db.dbFile || '')}</code></div>
        `;
      } catch (err) {
        box.textContent = 'Không đọc được thông tin database: ' + (err.message || err);
      }
    }

    $('refreshDbBtn')?.addEventListener('click', loadDbStats);
    $('setThemeLightBtn')?.addEventListener('click', () => {
      state.theme = 'light';
      localStorage.setItem('mybrowser_theme_v2', 'light');
      applyTheme('light');
      $('themeToggleBtn').textContent = '🌙';
      syncSettingsQuickButtons();
    });
    $('setThemeDarkBtn')?.addEventListener('click', () => {
      state.theme = 'dark';
      localStorage.setItem('mybrowser_theme_v2', 'dark');
      applyTheme('dark');
      $('themeToggleBtn').textContent = '☀️';
      syncSettingsQuickButtons();
    });
    $('setOpenSwitcherBtn')?.addEventListener('click', () => {
      $('switcherModalBtn')?.click();
    });
    $('setToggleLockBtn')?.addEventListener('click', () => {
      $('controlLockBtn')?.click();
    });

    // System & Settings
    $('restartChromeBtn').addEventListener('click', async () => {
      toast('🔄 Đang khởi động lại Chrome trên màn hình :99...');
      await api('/api/system/restart-chrome', { method: 'POST' });
      toast('✅ Chrome đã sẵn sàng!');
    });

    function openClearHistoryModal() {
      $('clearHistoryModal')?.classList.remove('hidden');
    }
    function closeClearHistoryModal() {
      $('clearHistoryModal')?.classList.add('hidden');
    }

    $('topClearChatBtn')?.addEventListener('click', openClearHistoryModal);
    $('clearChatBtn')?.addEventListener('click', openClearHistoryModal);
    $('cancelClearModalBtn')?.addEventListener('click', closeClearHistoryModal);
    $('clearHistoryModal')?.addEventListener('click', (ev) => {
      if (ev.target === $('clearHistoryModal')) closeClearHistoryModal();
    });

    $('confirmClearChatOnlyBtn')?.addEventListener('click', async () => {
      const res = await api('/api/chat', { method: 'DELETE' });
      state.messages = res.messages || [];
      renderAllChatMessages();
      closeClearHistoryModal();
      toast('🧹 Đã xoá sạch tin nhắn khung Chat!');
    });

    $('confirmClearChatAndSesBtn')?.addEventListener('click', async () => {
      const res = await api('/api/chat?clearSessions=1', { method: 'DELETE' });
      state.messages = res.messages || [];
      if (Array.isArray(res.sessions)) state.sessions = res.sessions;
      renderAllChatMessages();
      renderTabsAndSessions();
      closeClearHistoryModal();
      toast('🗑️ Đã xoá sạch lịch sử Chat & danh sách URL đã đóng!');
    });

    $('clearSessionsBtn')?.addEventListener('click', async () => {
      const res = await api('/api/sessions', { method: 'DELETE' });
      if (Array.isArray(res.sessions)) state.sessions = res.sessions;
      renderTabsAndSessions();
      toast('🧹 Đã dọn sạch lịch sử phiên URL đã đóng');
    });

    $('settingsForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const pinVal = $('setPin').value;
      const body = {
        openInNewTab: $('openNewTabCheck').checked,
        autoSnapOnOpen: $('setAutoSnap').checked,
        videoQuality: $('setVideoQuality') ? $('setVideoQuality').value : 'hq',
        defaultFps: Number($('setFps').value) || 30,
        recordAudio: $('setAudio').checked,
        retentionMaxDays: Number($('setRetDays').value) || 0,
        retentionMaxGB: Number($('setRetGB').value) || 0,
        portalAuthEnabled: Boolean($('setPortalAuth')?.checked),
        allowNonAdminUsers: Boolean($('setAllowNonAdmin')?.checked),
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

    // Dedicated Studio Cut & OCR screen init & button
    window.StudioCutOcr?.init({
      api,
      toast,
      escapeHtml,
      onMediaUpdated: (allMedia, storage) => {
        if (Array.isArray(allMedia)) state.media = allMedia;
        if (storage) state.storage = storage;
        renderGallery();
        renderStorage();
      },
      onOpenWatch: (id) => openMediaViewer(id),
      onBack: (id) => {
        if (id && state.media.some((m) => m.id === id)) openMediaViewer(id);
        else switchView('gallery');
      },
    });
    $('detailOpenStudioBtn')?.addEventListener('click', () => {
      const id = $('detailOpenStudioBtn').dataset.mediaId || state.activeMediaId;
      if (id) openStudio(id);
    });

    // Dedicated Media Detail Page controls & browser Back/Forward history
    $('detailBackBtn')?.addEventListener('click', () => switchView('gallery'));
    $('detailPrevBtn')?.addEventListener('click', () => {
      const tid = $('detailPrevBtn').dataset.targetId;
      if (tid) openMediaViewer(tid);
    });
    $('detailNextBtn')?.addEventListener('click', () => {
      const tid = $('detailNextBtn').dataset.targetId;
      if (tid) openMediaViewer(tid);
    });
    $('detailOpenUrlBtn')?.addEventListener('click', async () => {
      const url = $('detailOpenUrlBtn').dataset.url;
      if (!url) return;
      await api('/api/chat', { method: 'POST', body: { text: url } });
      switchView('chat');
    });
    $('detailDeleteBtn')?.addEventListener('click', async () => {
      const id = state.activeMediaId;
      if (!id) return;
      await api(`/api/media/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.media = state.media.filter((m) => m.id !== id);
      renderGallery();
      toast('🗑 Đã xoá file khỏi /media/DATA/mybrowser');
      switchView('gallery');
    });
    window.addEventListener('popstate', () => {
      const params = new URLSearchParams(location.search);
      const cutId = params.get('cut');
      const mid = params.get('media');
      if (cutId && state.media.some((x) => x.id === cutId)) {
        openStudio(cutId, { pushUrl: false });
        return;
      }
      if (mid && state.media.some((x) => x.id === mid)) {
        openMediaViewer(mid, { pushUrl: false });
        return;
      }
      if (state.currentView === 'media-detail' || state.currentView === 'studio') {
        switchView('gallery', { fromHistory: true });
      }
    });

    // Viewer Modal Close (legacy fallback)
    $('viewerCloseBtn')?.addEventListener('click', closeMediaViewer);
    $('mediaModal')?.addEventListener('click', (ev) => {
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
        } else if (act === 'focus-tab-live') {
          ev.stopPropagation();
          await api(`/api/tabs/${encodeURIComponent(id)}/activate`, { method: 'POST' });
          if (window.innerWidth > 1024 && state.currentView === 'chat') {
            if (!state.splitLive) toggleSplitLive();
          } else {
            switchView('live');
          }
        } else if (act === 'reload-tab') {
          ev.stopPropagation();
          await api(`/api/tabs/${encodeURIComponent(id)}/reload`, { method: 'POST' });
          toast('↻ Đã tải lại tab');
        } else if (act === 'close-tab') {
          ev.stopPropagation();
          // Optimistic instant UI removal
          state.tabs = state.tabs.filter((t) => t.id !== id);
          state.sessions.forEach((s) => {
            if (s.targetId === id) {
              s.status = 'closed';
              s.targetId = null;
            }
          });
          renderTabsAndSessions();
          refreshChatSessionBadges();
          const res = await api(`/api/tabs/${encodeURIComponent(id)}`, { method: 'DELETE' });
          if (res.tabs) state.tabs = res.tabs;
          if (res.sessions) state.sessions = res.sessions;
          renderTabsAndSessions();
          refreshChatSessionBadges();
          toast('✕ Đã đóng tab');
        } else if (act === 'close-all-tabs') {
          ev.stopPropagation();
          const res = await api('/api/tabs/close-all', { method: 'POST' });
          if (res.tabs) state.tabs = res.tabs;
          if (res.sessions) state.sessions = res.sessions;
          renderTabsAndSessions();
          refreshChatSessionBadges();
          toast('🧹 Đã đóng tất cả các tab');
        } else if (act === 'reopen-session') {
          ev.stopPropagation();
          const res = await api(`/api/sessions/${encodeURIComponent(id)}/reopen`, { method: 'POST' });
          if (res.session) {
            const idx = state.sessions.findIndex((s) => s.id === res.session.id);
            if (idx !== -1) state.sessions[idx] = res.session;
          }
          const tRes = await api('/api/tabs');
          if (tRes.tabs) state.tabs = tRes.tabs;
          if (tRes.sessions) state.sessions = tRes.sessions;
          renderTabsAndSessions();
          refreshChatSessionBadges();
          closeMobileSidebar();
        } else if (act === 'view-live-session') {
          ev.stopPropagation();
          await api(`/api/sessions/${encodeURIComponent(id)}/reopen`, { method: 'POST' });
          setCanvasTool('interact');
          if (window.innerWidth > 1024 && state.currentView === 'chat') {
            if (!state.splitLive) toggleSplitLive();
          } else {
            switchView('live');
          }
        } else if (act === 'crop-live-session') {
          ev.stopPropagation();
          await api(`/api/sessions/${encodeURIComponent(id)}/reopen`, { method: 'POST' });
          if (window.innerWidth > 1024 && state.currentView === 'chat') {
            if (!state.splitLive) toggleSplitLive();
          } else {
            switchView('live');
          }
          setCanvasTool('crop');
          toast('✂️ Kéo trên khung hình Live để khoanh vùng cần Quay Video!');
        } else if (act === 'close-session') {
          ev.stopPropagation();
          // Optimistic instant UI close
          const targetSes = state.sessions.find((s) => s.id === id);
          if (targetSes) {
            if (targetSes.targetId) {
              state.tabs = state.tabs.filter((t) => t.id !== targetSes.targetId);
            }
            targetSes.status = 'closed';
            targetSes.targetId = null;
          }
          renderTabsAndSessions();
          refreshChatSessionBadges();
          const res = await api(`/api/sessions/${encodeURIComponent(id)}/close`, { method: 'POST' });
          if (res.tabs) state.tabs = res.tabs;
          if (res.sessions) state.sessions = res.sessions;
          renderTabsAndSessions();
          refreshChatSessionBadges();
          toast('✕ Đã đóng tab');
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
          if (state.recording && state.recording.active) {
            await stopRecordingFlow();
          } else {
            await startRecordingFlow();
          }
        } else if (act === 'switch-profile') {
          toast('🔄 Đang chuyển Chrome Profile...');
          const res = await api(`/api/profiles/${encodeURIComponent(id)}/switch`, { method: 'POST' });
          state.activeProfileId = res.activeProfileId;
          state.profiles = res.profiles || [];
          state.tabs = res.status?.tabs || [];
          renderTabsAndSessions();
          await loadProfilesAndServers();
          $('switcherModal')?.classList.add('hidden');
          toast('✅ Đã chuyển sang Profile mới!');
        } else if (act === 'stop-profile') {
          await api(`/api/profiles/${encodeURIComponent(id)}/stop`, { method: 'POST' });
          await loadProfilesAndServers();
          toast('⏹ Đã tắt tiến trình Chrome của Profile phụ.');
        } else if (act === 'del-profile') {
          await api(`/api/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
          await loadProfilesAndServers();
          toast('🗑 Đã xoá Profile phụ.');
        } else if (act === 'del-server') {
          await api(`/api/servers/${encodeURIComponent(id)}`, { method: 'DELETE' });
          await loadProfilesAndServers();
          toast('🗑 Đã xoá máy chủ khỏi danh sách.');
        } else if (act === 'open-clear-modal') {
          $('clearHistoryModal')?.classList.remove('hidden');
        } else if (act === 'del-chat-msg') {
          ev.stopPropagation();
          state.messages = state.messages.filter((m) => m.id !== id);
          btn.closest('.msg-row')?.remove();
          await api(`/api/chat/${encodeURIComponent(id)}`, { method: 'DELETE' });
        } else if (act === 'del-session') {
          ev.stopPropagation();
          state.sessions = state.sessions.filter((s) => s.id !== id);
          renderTabsAndSessions();
          await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
        } else if (act === 'open-mission-tab') {
          switchView('schedules');
          $('msnUrl')?.focus();
        } else if (act === 'mission-url') {
          if ($('msnUrl')) $('msnUrl').value = btn.dataset.url || '';
          switchView('schedules');
          $('msnUrl')?.focus();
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

  initMobileViewportFix();
  bindLiveScreenEvents();
  bindUiEvents();
  bootstrap();
})();

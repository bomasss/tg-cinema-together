const tg = window.Telegram?.WebApp;

if (tg) {
  tg.ready();
  tg.expand();
  tg.disableVerticalSwipes?.();
  tg.setHeaderColor?.('#08090e');
  tg.setBackgroundColor?.('#08090e');
}

// Resolve Backend HTTP & WS URLs (supports both direct Render hosting and split GitHub Pages + Render)
const configuredBackend = (window.CINEMA_BACKEND_URL || '').trim().replace(/\/$/, '');
const API_BASE = configuredBackend || window.location.origin;
const WS_URL = API_BASE.replace(/^http/i, 'ws') + '/ws';

// Keep mobile viewport height accurate when iOS/Android virtual keyboard opens
function updateViewportHeight() {
  const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  document.documentElement.style.setProperty('--app-height', `${vh}px`);
}
window.visualViewport?.addEventListener('resize', updateViewportHeight);
window.addEventListener('resize', updateViewportHeight);
updateViewportHeight();

// DOM references
const els = {
  wakeupOverlay: document.getElementById('wakeupOverlay'),
  wakeupStatus: document.getElementById('wakeupStatus'),
  connDot: document.getElementById('connDot'),
  participantsBar: document.getElementById('participantsBar'),
  playlistCount: document.getElementById('playlistCount'),
  btnPlaylist: document.getElementById('btnPlaylist'),
  btnLandscape: document.getElementById('btnLandscape'),
  videoStage: document.getElementById('videoStage'),
  emptyVideoState: document.getElementById('emptyVideoState'),
  emptyHint: document.getElementById('emptyHint'),
  btnOpenAddModal: document.getElementById('btnOpenAddModal'),
  html5Player: document.getElementById('html5Player'),
  embedWrapper: document.getElementById('embedWrapper'),
  guestIframeShield: document.getElementById('guestIframeShield'),
  unlockOverlay: document.getElementById('unlockOverlay'),
  btnUnlockPlay: document.getElementById('btnUnlockPlay'),
  reactionsLayer: document.getElementById('reactionsLayer'),
  floatingMessages: document.getElementById('floatingMessages'),
  landscapeReplyBox: document.getElementById('landscapeReplyBox'),
  landscapeChatForm: document.getElementById('landscapeChatForm'),
  landscapeChatInput: document.getElementById('landscapeChatInput'),
  btnCloseLandscapeReply: document.getElementById('btnCloseLandscapeReply'),
  controlsOverlay: document.getElementById('controlsOverlay'),
  roleBadge: document.getElementById('roleBadge'),
  videoTitleLabel: document.getElementById('videoTitleLabel'),
  syncBadge: document.getElementById('syncBadge'),
  btnExitLandscape: document.getElementById('btnExitLandscape'),
  adminCenterControls: document.getElementById('adminCenterControls'),
  btnSeekBack: document.getElementById('btnSeekBack'),
  btnPlayPause: document.getElementById('btnPlayPause'),
  btnSeekFwd: document.getElementById('btnSeekFwd'),
  timeCurrent: document.getElementById('timeCurrent'),
  timeDuration: document.getElementById('timeDuration'),
  seekSlider: document.getElementById('seekSlider'),
  btnMute: document.getElementById('btnMute'),
  btnForceSync: document.getElementById('btnForceSync'),
  btnSpeed: document.getElementById('btnSpeed'),
  btnPartnerPausePerm: document.getElementById('btnPartnerPausePerm'),
  btnLandscapeQuickHeart: document.getElementById('btnLandscapeQuickHeart'),
  btnLandscapeOpenReply: document.getElementById('btnLandscapeOpenReply'),
  btnToggleFullscreen: document.getElementById('btnToggleFullscreen'),
  typingIndicator: document.getElementById('typingIndicator'),
  chatMessages: document.getElementById('chatMessages'),
  chatForm: document.getElementById('chatForm'),
  chatInput: document.getElementById('chatInput'),
  playlistDrawer: document.getElementById('playlistDrawer'),
  btnCloseDrawer: document.getElementById('btnCloseDrawer'),
  adminAddUrlPanel: document.getElementById('adminAddUrlPanel'),
  addUrlForm: document.getElementById('addUrlForm'),
  addUrlInput: document.getElementById('addUrlInput'),
  playlistItems: document.getElementById('playlistItems'),
};

// App State
const state = {
  ws: null,
  connected: false,
  me: { id: 0, firstName: 'Гость', isAdmin: false },
  playlist: [],
  currentVideoId: null,
  playback: { isPlaying: false, currentTime: 0, playbackRate: 1, allowPartnerPause: true },
  participants: [],
  audioUnlocked: false,
  manualLandscape: false,
  isScrubbing: false,
  applyingRemote: false,
  controlsHideTimer: null,
  typingClearTimer: null,
  lastTypingSentAt: 0,
  hlsInstance: null,
  activeAdapter: null,
  loadedVideoKey: null,
};

// Persistent local fallback profile when opened outside Telegram
function getFallbackUser() {
  const params = new URLSearchParams(window.location.search);
  const queryName = params.get('name');
  const queryUser = params.get('username');
  let stored = null;
  try {
    stored = JSON.parse(localStorage.getItem('cinema_guest_profile') || 'null');
  } catch {
    stored = null;
  }
  if (!stored) {
    stored = {
      id: Math.floor(100000 + Math.random() * 900000),
      firstName: queryName || 'Зритель',
      username: queryUser || '',
    };
    try {
      localStorage.setItem('cinema_guest_profile', JSON.stringify(stored));
    } catch {
      // ignore storage errors
    }
  } else {
    if (queryName) stored.firstName = queryName;
    if (queryUser) stored.username = queryUser;
  }
  return stored;
}

// ============================================================================
// Unified Multi-Source Video Player Adapter (HTML5 / HLS / YouTube / VK / Rutube)
// ============================================================================
class PlayerController {
  constructor() {
    this.type = 'none';
    this.ytPlayer = null;
    this.vkPlayer = null;
    this.rutubeIframe = null;
    this.rutubeTime = 0;
    this.rutubeDuration = 0;
    this.ready = false;

    window.addEventListener('message', (ev) => this.onWindowMessage(ev));
    this.bindHtml5Events();
  }

  bindHtml5Events() {
    const v = els.html5Player;

    v.addEventListener('timeupdate', () => {
      if (this.type !== 'html5' || state.isScrubbing) return;
      updateTimelineUI(v.currentTime, v.duration);
    });

    v.addEventListener('loadedmetadata', () => {
      if (this.type !== 'html5') return;
      this.ready = true;
      updateTimelineUI(v.currentTime, v.duration);
      applyPlaybackToAdapter(state.playback, true);
    });

    v.addEventListener('waiting', () => {
      if (this.type === 'html5') wsSend({ type: 'BUFFERING', isBuffering: true });
    });

    v.addEventListener('playing', () => {
      if (this.type === 'html5') wsSend({ type: 'BUFFERING', isBuffering: false });
    });

    v.addEventListener('canplay', () => {
      if (this.type === 'html5') wsSend({ type: 'BUFFERING', isBuffering: false });
    });

    v.addEventListener('ended', () => {
      if (this.type === 'html5' && state.me.isAdmin) {
        wsSend({ type: 'PAUSE', currentTime: v.duration || 0 });
      }
    });
  }

  destroyCurrent() {
    this.ready = false;
    if (state.hlsInstance) {
      state.hlsInstance.destroy();
      state.hlsInstance = null;
    }
    els.html5Player.pause();
    els.html5Player.removeAttribute('src');
    els.html5Player.load();
    els.html5Player.classList.add('hidden');

    els.embedWrapper.innerHTML = '';
    els.embedWrapper.classList.add('hidden');
    els.guestIframeShield.classList.add('hidden');

    this.ytPlayer = null;
    this.vkPlayer = null;
    this.rutubeIframe = null;
    this.rutubeTime = 0;
    this.rutubeDuration = 0;
    this.type = 'none';
  }

  async load(video) {
    this.destroyCurrent();

    if (!video) {
      els.emptyVideoState.classList.remove('hidden');
      els.unlockOverlay.classList.add('hidden');
      els.videoTitleLabel.textContent = 'Фильм не выбран';
      updateTimelineUI(0, 0);
      return;
    }

    els.emptyVideoState.classList.add('hidden');
    els.videoTitleLabel.textContent = video.title || 'Видео';

    if (!state.audioUnlocked) {
      els.unlockOverlay.classList.remove('hidden');
    }

    // 1. Telegram file or Direct video or HLS stream -> HTML5 <video playsinline>
    if (
      video.sourceType === 'telegram' ||
      video.sourceType === 'direct' ||
      video.sourceType === 'hls'
    ) {
      this.type = 'html5';
      els.html5Player.classList.remove('hidden');

      const streamSrc =
        video.sourceType === 'telegram'
          ? `${API_BASE}/api/stream/${encodeURIComponent(video.id)}`
          : video.url;

      if (video.sourceType === 'hls') {
        if (els.html5Player.canPlayType('application/vnd.apple.mpegurl')) {
          // Native HLS on iPhone / iOS WebKit!
          els.html5Player.src = streamSrc;
        } else if (window.Hls && window.Hls.isSupported()) {
          // hls.js on Android / Chromium
          state.hlsInstance = new window.Hls({ enableWorker: true });
          state.hlsInstance.loadSource(streamSrc);
          state.hlsInstance.attachMedia(els.html5Player);
          state.hlsInstance.on(window.Hls.Events.MANIFEST_PARSED, () => {
            this.ready = true;
            applyPlaybackToAdapter(state.playback, true);
          });
        } else {
          els.html5Player.src = streamSrc;
        }
      } else {
        els.html5Player.src = streamSrc;
      }
      return;
    }

    // Shield iframe from accidental non-admin touches so playback stays locked to Admin
    if (!state.me.isAdmin) {
      els.guestIframeShield.classList.remove('hidden');
    }

    // 2. YouTube
    if (video.sourceType === 'youtube') {
      this.type = 'youtube';
      els.embedWrapper.classList.remove('hidden');
      const holder = document.createElement('div');
      holder.id = 'ytPlayerMount';
      els.embedWrapper.appendChild(holder);

      await ensureYouTubeApi();
      this.ytPlayer = new window.YT.Player('ytPlayerMount', {
        videoId: video.videoId,
        playerVars: {
          playsinline: 1,
          controls: 0,
          rel: 0,
          modestbranding: 1,
          disablekb: 1,
        },
        events: {
          onReady: () => {
            this.ready = true;
            applyPlaybackToAdapter(state.playback, true);
          },
        },
      });
      return;
    }

    // 3. VK Video
    if (video.sourceType === 'vk') {
      this.type = 'vk';
      els.embedWrapper.classList.remove('hidden');
      const iframe = document.createElement('iframe');
      iframe.src = video.embedUrl;
      iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
      els.embedWrapper.appendChild(iframe);

      iframe.addEventListener('load', () => {
        if (window.VK?.VideoPlayer) {
          try {
            this.vkPlayer = window.VK.VideoPlayer(iframe);
            this.vkPlayer.on('inited', () => {
              this.ready = true;
              applyPlaybackToAdapter(state.playback, true);
            });
            this.vkPlayer.on('timeupdate', (st) => {
              if (!state.isScrubbing && st) {
                updateTimelineUI(st.time || 0, st.duration || 0);
              }
            });
          } catch {
            this.ready = true;
          }
        } else {
          this.ready = true;
        }
      });
      return;
    }

    // 4. Rutube
    if (video.sourceType === 'rutube') {
      this.type = 'rutube';
      els.embedWrapper.classList.remove('hidden');
      const iframe = document.createElement('iframe');
      iframe.src = video.embedUrl;
      iframe.allow = 'autoplay; encrypted-media; fullscreen';
      els.embedWrapper.appendChild(iframe);
      this.rutubeIframe = iframe;
      return;
    }
  }

  onWindowMessage(ev) {
    if (this.type !== 'rutube' || !this.rutubeIframe) return;
    let msg;
    try {
      msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
    } catch {
      return;
    }
    if (!msg?.type) return;

    if (msg.type === 'player:ready') {
      this.ready = true;
      applyPlaybackToAdapter(state.playback, true);
    } else if (msg.type === 'player:currentTime' && msg.data) {
      this.rutubeTime = Number(msg.data.time || 0);
      if (!state.isScrubbing) {
        updateTimelineUI(this.rutubeTime, this.rutubeDuration);
      }
    } else if (msg.type === 'player:durationChange' && msg.data) {
      this.rutubeDuration = Number(msg.data.duration || 0);
      updateTimelineUI(this.rutubeTime, this.rutubeDuration);
    }
  }

  postRutube(type, data = {}) {
    this.rutubeIframe?.contentWindow?.postMessage(JSON.stringify({ type, data }), '*');
  }

  play() {
    if (!state.audioUnlocked) {
      els.unlockOverlay.classList.remove('hidden');
      return;
    }
    if (this.type === 'html5') {
      els.html5Player.play().catch(() => {
        els.unlockOverlay.classList.remove('hidden');
      });
    } else if (this.type === 'youtube' && this.ytPlayer?.playVideo) {
      this.ytPlayer.playVideo();
    } else if (this.type === 'vk' && this.vkPlayer?.play) {
      this.vkPlayer.play();
    } else if (this.type === 'rutube') {
      this.postRutube('player:play');
    }
  }

  pause() {
    if (this.type === 'html5') {
      els.html5Player.pause();
    } else if (this.type === 'youtube' && this.ytPlayer?.pauseVideo) {
      this.ytPlayer.pauseVideo();
    } else if (this.type === 'vk' && this.vkPlayer?.pause) {
      this.vkPlayer.pause();
    } else if (this.type === 'rutube') {
      this.postRutube('player:pause');
    }
  }

  seek(seconds) {
    const t = Math.max(0, Number(seconds) || 0);
    if (this.type === 'html5') {
      if (Number.isFinite(els.html5Player.duration) && els.html5Player.readyState >= 1) {
        els.html5Player.currentTime = t;
      }
    } else if (this.type === 'youtube' && this.ytPlayer?.seekTo) {
      this.ytPlayer.seekTo(t, true);
    } else if (this.type === 'vk' && this.vkPlayer?.seek) {
      this.vkPlayer.seek(t);
    } else if (this.type === 'rutube') {
      this.postRutube('player:setCurrentTime', { time: t });
    }
  }

  setRate(rate) {
    const r = Number(rate) || 1;
    if (this.type === 'html5') {
      els.html5Player.playbackRate = r;
    } else if (this.type === 'youtube' && this.ytPlayer?.setPlaybackRate) {
      this.ytPlayer.setPlaybackRate(r);
    }
  }

  toggleMute() {
    if (this.type === 'html5') {
      els.html5Player.muted = !els.html5Player.muted;
      return els.html5Player.muted;
    }
    if (this.type === 'youtube' && this.ytPlayer) {
      if (this.ytPlayer.isMuted()) {
        this.ytPlayer.unMute();
        return false;
      }
      this.ytPlayer.mute();
      return true;
    }
    if (this.type === 'vk' && this.vkPlayer) {
      if (this.vkPlayer.isMuted?.()) {
        this.vkPlayer.unmute?.();
        return false;
      }
      this.vkPlayer.mute?.();
      return true;
    }
    return false;
  }

  getCurrentTime() {
    if (this.type === 'html5') return els.html5Player.currentTime || 0;
    if (this.type === 'youtube' && this.ytPlayer?.getCurrentTime) {
      return this.ytPlayer.getCurrentTime() || 0;
    }
    if (this.type === 'vk' && this.vkPlayer?.getCurrentTime) {
      return this.vkPlayer.getCurrentTime() || 0;
    }
    if (this.type === 'rutube') return this.rutubeTime || 0;
    return 0;
  }

  getDuration() {
    if (this.type === 'html5') return els.html5Player.duration || 0;
    if (this.type === 'youtube' && this.ytPlayer?.getDuration) {
      return this.ytPlayer.getDuration() || 0;
    }
    if (this.type === 'vk' && this.vkPlayer?.getDuration) {
      return this.vkPlayer.getDuration() || 0;
    }
    if (this.type === 'rutube') return this.rutubeDuration || 0;
    return 0;
  }
}

const player = new PlayerController();

function ensureYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve();
  return new Promise((resolve) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      resolve();
    };
    if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(s);
    }
  });
}

// Poll YouTube timeline while playing
setInterval(() => {
  if (player.type === 'youtube' && player.ready && !state.isScrubbing) {
    updateTimelineUI(player.getCurrentTime(), player.getDuration());
  }
}, 500);

// Admin periodic sync beacon every 3.5s while playing
setInterval(() => {
  if (
    state.connected &&
    state.me.isAdmin &&
    state.playback.isPlaying &&
    player.ready &&
    state.currentVideoId
  ) {
    wsSend({
      type: 'ADMIN_BEACON',
      isPlaying: true,
      currentTime: player.getCurrentTime(),
    });
  }
}, 3500);

// Keepalive heartbeat every 3.5 minutes so free Render container NEVER sleeps while watching!
setInterval(() => {
  if (state.connected) {
    wsSend({ type: 'PING_KEEPALIVE' });
  }
  fetch(`${API_BASE}/api/health`).catch(() => {});
}, 210000);

// ============================================================================
// WebSocket & Wakeup Connection Engine
// ============================================================================
async function wakeAndConnect() {
  try {
    els.wakeupStatus.textContent = 'Проверяем готовность кинозала...';
    await fetch(`${API_BASE}/api/health`, { signal: AbortSignal.timeout(8000) });
  } catch {
    els.wakeupStatus.textContent = 'Будим сервер после сна (около 20 сек)... 🍿';
  }
  connectWs();
}

function connectWs() {
  const ws = new WebSocket(WS_URL);
  state.ws = ws;

  ws.addEventListener('open', () => {
    state.connected = true;
    els.connDot.classList.remove('offline');
    els.wakeupOverlay.classList.add('hidden');

    wsSend({
      type: 'AUTH',
      initData: tg?.initData || '',
      fallbackUser: getFallbackUser(),
    });
  });

  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      handleServerEvent(msg);
    } catch {
      // ignore
    }
  });

  ws.addEventListener('close', () => {
    state.connected = false;
    els.connDot.classList.add('offline');
    els.syncBadge.textContent = 'Переподключение...';
    setTimeout(connectWs, 2500);
  });

  ws.addEventListener('error', () => {
    els.wakeupStatus.textContent = 'Сервер просыпается, секундочку... 🎬';
  });
}

function wsSend(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function handleServerEvent(data) {
  switch (data.type) {
    case 'ROOM_INIT': {
      state.me = data.me;
      state.playlist = data.playlist || [];
      state.currentVideoId = data.currentVideoId;
      state.playback = data.playback;
      state.participants = data.participants || [];

      renderRoleUI();
      renderParticipants();
      renderPlaylist();
      renderInitialMessages(data.messages || []);
      syncVideoSelection();
      applyPlaybackToAdapter(state.playback, true);
      break;
    }

    case 'PRESENCE': {
      state.participants = data.participants || [];
      renderParticipants();
      break;
    }

    case 'PLAYLIST_UPDATED': {
      state.playlist = data.playlist || [];
      state.currentVideoId = data.currentVideoId;
      state.playback = data.playback;
      renderPlaylist();
      syncVideoSelection();
      applyPlaybackToAdapter(state.playback, true);
      break;
    }

    case 'SYNC_STATE': {
      state.playback = data.playback;
      renderPartnerPermUI();
      applyPlaybackToAdapter(state.playback, data.action === 'SEEK' || data.action === 'FORCE_SYNC');
      showControlsTemporarily();
      break;
    }

    case 'SYNC_BEACON': {
      state.playback = data.playback;
      applyPlaybackToAdapter(state.playback, false);
      break;
    }

    case 'CHAT_MESSAGE': {
      appendChatMessage(data.message);
      if (isLandscapeMode()) {
        spawnFloatingToast(data.message);
      }
      break;
    }

    case 'TYPING': {
      els.typingIndicator.textContent = `${data.name} печатает...`;
      clearTimeout(state.typingClearTimer);
      state.typingClearTimer = setTimeout(() => {
        els.typingIndicator.textContent = '';
      }, 2400);
      break;
    }

    case 'REACTION': {
      spawnReactionEmoji(data.emoji);
      break;
    }

    case 'ERROR_TOAST': {
      spawnFloatingToast({ name: 'Система', text: data.message }, true);
      break;
    }
  }
}

// ============================================================================
// Sync & UI Rendering
// ============================================================================
function syncVideoSelection() {
  const current = state.playlist.find((v) => v.id === state.currentVideoId) || null;
  const nextKey = current ? `${current.id}:${current.url || current.embedUrl || current.tgFileId}` : 'empty';

  if (state.loadedVideoKey !== nextKey) {
    state.loadedVideoKey = nextKey;
    player.load(current);
  }
}

function applyPlaybackToAdapter(pb, forceExactSeek = false) {
  if (!pb) return;
  state.applyingRemote = true;

  els.btnPlayPause.textContent = pb.isPlaying ? '⏸' : '▶️';
  els.btnSpeed.textContent = `${pb.playbackRate || 1}x`;

  if (player.ready) {
    player.setRate(pb.playbackRate || 1);

    const localTime = player.getCurrentTime();
    const targetTime = pb.currentTime || 0;
    const drift = Math.abs(localTime - targetTime);

    if (forceExactSeek || drift > 1.8) {
      player.seek(targetTime);
      els.syncBadge.textContent = 'Синхронизировано ✨';
    } else {
      els.syncBadge.textContent = pb.isPlaying ? 'В эфире 🟢' : 'На паузе ⏸';
    }

    if (pb.isPlaying) {
      player.play();
    } else {
      player.pause();
    }
  }

  renderPartnerPermUI();
  state.applyingRemote = false;
}

function renderRoleUI() {
  const isAdmin = Boolean(state.me.isAdmin);
  els.roleBadge.textContent = isAdmin ? '👑 Админ' : '❤️ Зритель';
  els.roleBadge.classList.toggle('admin', isAdmin);

  els.btnSpeed.classList.toggle('hidden', !isAdmin);
  els.btnPartnerPausePerm.classList.toggle('hidden', !isAdmin);
  els.adminAddUrlPanel.classList.toggle('hidden', !isAdmin);
  els.btnOpenAddModal.classList.toggle('hidden', !isAdmin);

  // Seek slider & ±10s buttons are strictly Admin-controlled
  els.btnSeekBack.classList.toggle('hidden', !isAdmin);
  els.btnSeekFwd.classList.toggle('hidden', !isAdmin);
  els.seekSlider.disabled = !isAdmin;
  els.btnForceSync.classList.toggle('hidden', !isAdmin);

  if (!isAdmin) {
    els.emptyHint.textContent =
      'Подождите секунду — сейчас администратор закинет фильм или серию в диалог с ботом, и плеер включится автоматически! ❤️';
  }
  renderPartnerPermUI();
}

function renderPartnerPermUI() {
  const allowed = Boolean(state.playback.allowPartnerPause);
  els.btnPartnerPausePerm.classList.toggle('active-perm', allowed);
  els.btnPartnerPausePerm.textContent = allowed ? '🤝 Пауза вдвоём: Да' : '🔒 Пауза: Только я';

  // If viewer is not admin, show Pause button only when Admin enabled partner pause & video is playing
  if (!state.me.isAdmin) {
    const canPause = allowed && state.playback.isPlaying;
    els.adminCenterControls.classList.toggle('hidden', !canPause);
  } else {
    els.adminCenterControls.classList.remove('hidden');
  }
}

function renderParticipants() {
  els.participantsBar.innerHTML = '';
  for (const p of state.participants) {
    const pill = document.createElement('div');
    pill.className = `user-pill ${p.isAdmin ? 'admin' : ''}`;
    const icon = p.isBuffering ? '⏳' : p.isAdmin ? '👑' : '❤️';
    pill.textContent = `${icon} ${p.name}`;
    els.participantsBar.appendChild(pill);
  }
}

function renderPlaylist() {
  els.playlistCount.textContent = String(state.playlist.length);
  els.playlistItems.innerHTML = '';

  if (!state.playlist.length) {
    const empty = document.createElement('div');
    empty.className = 'chat-welcome';
    empty.textContent = 'Пока нет добавленных видео. Перешлите видеофайл или ссылку в диалог с ботом!';
    els.playlistItems.appendChild(empty);
    return;
  }

  for (const item of state.playlist) {
    const row = document.createElement('div');
    row.className = `playlist-row ${item.id === state.currentVideoId ? 'active' : ''}`;

    const info = document.createElement('div');
    info.className = 'playlist-info';
    const title = document.createElement('div');
    title.className = 'playlist-title';
    title.textContent = `${item.id === state.currentVideoId ? '▶️ ' : ''}${item.title}`;

    const sub = document.createElement('div');
    sub.className = 'playlist-sub';
    const sizeText = item.fileSize ? ` • ${(item.fileSize / (1024 * 1024)).toFixed(0)} МБ` : '';
    sub.textContent = `${item.sourceType.toUpperCase()}${sizeText}`;

    info.appendChild(title);
    info.appendChild(sub);

    if (state.me.isAdmin) {
      info.addEventListener('click', () => {
        wsSend({ type: 'SELECT_VIDEO', videoId: item.id });
        els.playlistDrawer.classList.add('hidden');
      });
    }

    row.appendChild(info);

    if (state.me.isAdmin) {
      const del = document.createElement('button');
      del.className = 'del-video-btn';
      del.type = 'button';
      del.textContent = '🗑';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        wsSend({ type: 'DELETE_VIDEO', videoId: item.id });
      });
      row.appendChild(del);
    }

    els.playlistItems.appendChild(row);
  }
}

function updateTimelineUI(current, duration) {
  const cur = Number.isFinite(current) ? Math.max(0, current) : 0;
  const dur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  els.timeCurrent.textContent = formatTime(cur);
  els.timeDuration.textContent = dur ? formatTime(dur) : '--:--';
  if (dur > 0) {
    els.seekSlider.max = String(Math.floor(dur));
    els.seekSlider.value = String(Math.min(dur, cur));
  } else {
    els.seekSlider.max = '100';
    els.seekSlider.value = '0';
  }
}

function formatTime(sec) {
  const s = Math.floor(sec || 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

// ============================================================================
// Chat & Landscape Ephemeral Floating Messages
// ============================================================================
function renderInitialMessages(list) {
  // Preserve welcome note
  const welcome = els.chatMessages.querySelector('.chat-welcome');
  els.chatMessages.innerHTML = '';
  if (welcome) els.chatMessages.appendChild(welcome);
  for (const m of list) {
    appendChatMessage(m, false);
  }
  scrollChatToBottom();
}

function appendChatMessage(msg, animateScroll = true) {
  if (!msg) return;
  const isMine = String(msg.userId) === String(state.me.id);
  const row = document.createElement('div');
  row.className = `msg-row ${isMine ? 'mine' : ''}`;

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const timeStr = new Date(msg.createdAt || Date.now()).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
  });
  meta.textContent = `${msg.isAdmin ? '👑 ' : ''}${msg.name} • ${timeStr}`;

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.textContent = msg.text;

  row.appendChild(meta);
  row.appendChild(bubble);
  els.chatMessages.appendChild(row);

  if (animateScroll) scrollChatToBottom();
}

function scrollChatToBottom() {
  requestAnimationFrame(() => {
    els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
  });
}

/**
 * Shows ephemeral floating bubble over the movie in Horizontal Mode for ~4.5s, then fades away.
 */
function spawnFloatingToast(msg, forceShow = false) {
  if (!forceShow && !isLandscapeMode()) return;

  // Keep max 3 stacked bubbles cleanly
  while (els.floatingMessages.children.length >= 3) {
    els.floatingMessages.firstElementChild?.remove();
  }

  const card = document.createElement('div');
  card.className = 'toast-msg';

  const author = document.createElement('span');
  author.className = 'toast-author';
  author.textContent = `${msg.name}:`;

  const body = document.createElement('span');
  body.textContent = msg.text;

  card.appendChild(author);
  card.appendChild(body);
  els.floatingMessages.appendChild(card);

  setTimeout(() => {
    card.classList.add('fade-out');
    setTimeout(() => card.remove(), 480);
  }, 4500);
}

function spawnReactionEmoji(emoji) {
  const el = document.createElement('div');
  el.className = 'floating-emoji';
  el.textContent = emoji;
  el.style.right = `${14 + Math.random() * 54}px`;
  els.reactionsLayer.appendChild(el);
  setTimeout(() => el.remove(), 2700);
}

// ============================================================================
// Orientation & Fullscreen Cinema Mode (iOS + Android Safe!)
// ============================================================================
function isNaturalLandscape() {
  // Ignore keyboard-induced height shrink while focused on vertical chat input
  if (document.activeElement === els.chatInput) return false;
  return window.innerWidth > window.innerHeight && window.innerHeight <= 580;
}

function isLandscapeMode() {
  return document.body.classList.contains('cinema-landscape');
}

function syncOrientationMode() {
  const shouldBeCinema = state.manualLandscape || isNaturalLandscape();
  document.body.classList.toggle('cinema-landscape', shouldBeCinema);
  if (!shouldBeCinema) {
    els.landscapeReplyBox.classList.add('hidden');
  } else {
    showControlsTemporarily();
  }
}

function enterManualLandscape() {
  state.manualLandscape = true;
  tg?.requestFullscreen?.();
  try {
    screen.orientation?.lock?.('landscape').catch(() => {});
  } catch {
    // iOS doesn't support orientation.lock — CSS cinema mode + rotating phone handles it cleanly
  }
  syncOrientationMode();
}

function exitManualLandscape() {
  state.manualLandscape = false;
  tg?.exitFullscreen?.();
  try {
    screen.orientation?.unlock?.();
  } catch {
    // ignore
  }
  syncOrientationMode();
}

window.addEventListener('resize', syncOrientationMode);
window.addEventListener('orientationchange', () => setTimeout(syncOrientationMode, 120));

// Auto-hide player controls after 3.2s when video is playing
function showControlsTemporarily() {
  els.controlsOverlay.classList.remove('auto-hidden');
  clearTimeout(state.controlsHideTimer);
  if (state.playback.isPlaying) {
    state.controlsHideTimer = setTimeout(() => {
      els.controlsOverlay.classList.add('auto-hidden');
    }, 3200);
  }
}

// ============================================================================
// UI Event Listeners
// ============================================================================
els.btnUnlockPlay.addEventListener('click', () => {
  state.audioUnlocked = true;
  els.unlockOverlay.classList.add('hidden');
  // Unlock HTML5 <video> element synchronously inside user tap gesture (critical for iPhone WebKit!)
  if (player.type === 'html5') {
    els.html5Player.muted = false;
    if (state.playback.isPlaying) {
      els.html5Player.play().catch(() => {});
    } else {
      // Brief play->pause unlocks the element for future WebSocket-driven play commands on iOS
      const p = els.html5Player.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (!state.playback.isPlaying) els.html5Player.pause();
        }).catch(() => {});
      }
    }
  }
  applyPlaybackToAdapter(state.playback, true);
  showControlsTemporarily();
});

els.videoStage.addEventListener('click', (e) => {
  if (
    e.target.closest('button') ||
    e.target.closest('input') ||
    e.target.closest('.landscape-reply-box')
  ) {
    showControlsTemporarily();
    return;
  }
  if (els.controlsOverlay.classList.contains('auto-hidden')) {
    showControlsTemporarily();
  } else if (state.playback.isPlaying) {
    els.controlsOverlay.classList.add('auto-hidden');
  }
});

els.btnPlayPause.addEventListener('click', () => {
  state.audioUnlocked = true;
  els.unlockOverlay.classList.add('hidden');
  const nextPlay = !state.playback.isPlaying;
  // Trigger local play/pause immediately inside user gesture so iOS/Android never blocks it
  if (player.type === 'html5') {
    els.html5Player.muted = false;
    if (nextPlay) {
      els.html5Player.play().catch(() => {});
    } else {
      els.html5Player.pause();
    }
  }
  wsSend({
    type: nextPlay ? 'PLAY' : 'PAUSE',
    currentTime: player.getCurrentTime(),
  });
});

els.btnSeekBack.addEventListener('click', () => {
  if (!state.me.isAdmin) return;
  const target = Math.max(0, player.getCurrentTime() - 10);
  player.seek(target);
  wsSend({ type: 'SEEK', currentTime: target });
});

els.btnSeekFwd.addEventListener('click', () => {
  if (!state.me.isAdmin) return;
  const dur = player.getDuration();
  const target = dur > 0 ? Math.min(dur, player.getCurrentTime() + 10) : player.getCurrentTime() + 10;
  player.seek(target);
  wsSend({ type: 'SEEK', currentTime: target });
});

els.seekSlider.addEventListener('input', () => {
  if (!state.me.isAdmin) return;
  state.isScrubbing = true;
  els.timeCurrent.textContent = formatTime(Number(els.seekSlider.value));
  showControlsTemporarily();
});

els.seekSlider.addEventListener('change', () => {
  if (!state.me.isAdmin) return;
  const target = Number(els.seekSlider.value);
  state.isScrubbing = false;
  player.seek(target);
  wsSend({ type: 'SEEK', currentTime: target });
});

els.btnMute.addEventListener('click', () => {
  const muted = player.toggleMute();
  els.btnMute.textContent = muted ? '🔇' : '🔊';
});

els.btnForceSync.addEventListener('click', () => {
  if (!state.me.isAdmin) return;
  wsSend({
    type: 'FORCE_SYNC',
    currentTime: player.getCurrentTime(),
    isPlaying: state.playback.isPlaying,
  });
});

const RATES = [1, 1.25, 1.5, 2, 0.75];
els.btnSpeed.addEventListener('click', () => {
  if (!state.me.isAdmin) return;
  const cur = state.playback.playbackRate || 1;
  const next = RATES[(RATES.indexOf(cur) + 1) % RATES.length];
  wsSend({ type: 'SET_RATE', playbackRate: next, currentTime: player.getCurrentTime() });
});

els.btnPartnerPausePerm.addEventListener('click', () => {
  if (!state.me.isAdmin) return;
  wsSend({ type: 'TOGGLE_PARTNER_PAUSE' });
});

els.btnLandscape.addEventListener('click', enterManualLandscape);
els.btnToggleFullscreen.addEventListener('click', () => {
  if (isLandscapeMode()) exitManualLandscape();
  else enterManualLandscape();
});
els.btnExitLandscape.addEventListener('click', exitManualLandscape);

// Chat submissions (Vertical & Horizontal)
function submitChatText(inputEl) {
  const text = inputEl.value.trim();
  if (!text) return;
  wsSend({ type: 'CHAT_MESSAGE', text });
  inputEl.value = '';
}

els.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  submitChatText(els.chatInput);
});

els.chatInput.addEventListener('input', () => {
  const now = Date.now();
  if (now - state.lastTypingSentAt > 1800) {
    state.lastTypingSentAt = now;
    wsSend({ type: 'TYPING' });
  }
});

els.btnLandscapeOpenReply.addEventListener('click', () => {
  els.landscapeReplyBox.classList.remove('hidden');
  els.landscapeChatInput.focus();
});

els.btnCloseLandscapeReply.addEventListener('click', () => {
  els.landscapeReplyBox.classList.add('hidden');
});

els.landscapeChatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  submitChatText(els.landscapeChatInput);
  els.landscapeReplyBox.classList.add('hidden');
});

els.btnLandscapeQuickHeart.addEventListener('click', () => {
  wsSend({ type: 'REACTION', emoji: '❤️' });
});

document.querySelectorAll('.react-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    wsSend({ type: 'REACTION', emoji: btn.dataset.emoji });
  });
});

// Playlist Drawer
els.btnPlaylist.addEventListener('click', () => {
  els.playlistDrawer.classList.remove('hidden');
});
els.btnOpenAddModal.addEventListener('click', () => {
  els.playlistDrawer.classList.remove('hidden');
  setTimeout(() => els.addUrlInput.focus(), 100);
});
els.btnCloseDrawer.addEventListener('click', () => {
  els.playlistDrawer.classList.add('hidden');
});
els.playlistDrawer.addEventListener('click', (e) => {
  if (e.target === els.playlistDrawer) els.playlistDrawer.classList.add('hidden');
});

els.addUrlForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const url = els.addUrlInput.value.trim();
  if (!url) return;
  wsSend({ type: 'ADD_URL', url });
  els.addUrlInput.value = '';
  els.playlistDrawer.classList.add('hidden');
});

// Boot!
wakeAndConnect();

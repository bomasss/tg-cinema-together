import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const DEFAULT_STATE = {
  adminId: process.env.ADMIN_ID ? Number(process.env.ADMIN_ID) : null,
  adminUsername: process.env.ADMIN_USERNAME
    ? process.env.ADMIN_USERNAME.replace(/^@/, '').trim()
    : null,
  subscribers: [], // [{ id, firstName, username, joinedAt }]
  playlist: [], // [{ id, title, sourceType, url, embedUrl, videoId, tgChatId, tgMessageId, tgFileId, fileSize, mimeType, duration, addedAt }]
  currentVideoId: null,
  playback: {
    isPlaying: false,
    baseTime: 0,
    updatedAt: Date.now(),
    playbackRate: 1,
    allowPartnerPause: true,
  },
  messages: [], // [{ id, userId, name, photoUrl, isAdmin, text, createdAt }]
};

class StateStore {
  constructor() {
    this.state = structuredClone(DEFAULT_STATE);
    this.saveTimer = null;
    this.gistSyncInFlight = false;
  }

  async init() {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    // 1. Load local disk state if available
    if (fs.existsSync(STATE_FILE)) {
      try {
        const raw = fs.readFileSync(STATE_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        this.mergeLoaded(parsed);
      } catch (err) {
        console.warn('[StateStore] Failed reading local state:', err.message);
      }
    }

    // 2. Load remote Gist backup if configured (survives ephemeral free-tier sleeps/redeploys)
    const gistId = process.env.STATE_GIST_ID;
    const ghToken = process.env.GITHUB_TOKEN;
    if (gistId && ghToken) {
      try {
        const res = await fetch(`https://api.github.com/gists/${gistId}`, {
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'tg-cinema-together',
          },
        });
        if (res.ok) {
          const gist = await res.json();
          const file = gist.files?.['cinema-state.json'];
          if (file?.content) {
            const parsed = JSON.parse(file.content);
            this.mergeLoaded(parsed);
            this.writeLocalSync();
            console.log('[StateStore] Restored state from GitHub Gist backup.');
          }
        }
      } catch (err) {
        console.warn('[StateStore] Gist restore skipped:', err.message);
      }
    }

    // Always honor explicit env overrides for Admin
    if (process.env.ADMIN_ID) {
      this.state.adminId = Number(process.env.ADMIN_ID);
    }
    if (process.env.ADMIN_USERNAME) {
      this.state.adminUsername = process.env.ADMIN_USERNAME.replace(/^@/, '').trim();
    }
  }

  mergeLoaded(parsed) {
    if (!parsed || typeof parsed !== 'object') return;
    this.state = {
      ...structuredClone(DEFAULT_STATE),
      ...parsed,
      playback: {
        ...DEFAULT_STATE.playback,
        ...(parsed.playback || {}),
        // Always start paused after cold server reboot so nobody advances silently
        isPlaying: false,
        updatedAt: Date.now(),
      },
      playlist: Array.isArray(parsed.playlist) ? parsed.playlist : [],
      subscribers: Array.isArray(parsed.subscribers) ? parsed.subscribers : [],
      messages: Array.isArray(parsed.messages) ? parsed.messages.slice(-100) : [],
    };
  }

  getState() {
    return this.state;
  }

  getEffectiveTime(now = Date.now()) {
    const p = this.state.playback;
    if (!p.isPlaying) return p.baseTime || 0;
    const elapsedSec = Math.max(0, (now - p.updatedAt) / 1000);
    return (p.baseTime || 0) + elapsedSec * (p.playbackRate || 1);
  }

  getCurrentVideo() {
    if (!this.state.currentVideoId) return null;
    return this.state.playlist.find((v) => v.id === this.state.currentVideoId) || null;
  }

  setAdmin(adminId, adminUsername) {
    this.state.adminId = Number(adminId);
    if (adminUsername) {
      this.state.adminUsername = String(adminUsername).replace(/^@/, '').trim();
    }
    this.scheduleSave();
  }

  upsertSubscriber(user) {
    if (!user || !user.id) return;
    const idx = this.state.subscribers.findIndex((s) => Number(s.id) === Number(user.id));
    const entry = {
      id: Number(user.id),
      firstName: user.firstName || user.first_name || 'Зритель',
      username: (user.username || '').replace(/^@/, ''),
      joinedAt: idx >= 0 ? this.state.subscribers[idx].joinedAt : Date.now(),
    };
    if (idx >= 0) {
      this.state.subscribers[idx] = entry;
    } else {
      this.state.subscribers.push(entry);
    }
    this.scheduleSave();
  }

  addVideo(videoItem, { autoSelect = true } = {}) {
    const now = Date.now();
    // Smart series batching: if another video was added within the last 12 seconds and is at 0:00,
    // keep the first episode selected and queue subsequent forwarded episodes in order!
    const currentVideo = this.getCurrentVideo();
    const recentlyAddedFirstEpisode =
      currentVideo &&
      now - (currentVideo.addedAt || 0) < 12000 &&
      !this.state.playback.isPlaying &&
      (this.state.playback.baseTime || 0) < 2;

    this.state.playlist.push(videoItem);
    if (this.state.playlist.length > 50) {
      this.state.playlist = this.state.playlist.slice(-50);
    }

    if (autoSelect && !recentlyAddedFirstEpisode) {
      this.state.currentVideoId = videoItem.id;
      this.state.playback = {
        ...this.state.playback,
        isPlaying: false,
        baseTime: 0,
        updatedAt: now,
      };
    } else if (!this.state.currentVideoId) {
      this.state.currentVideoId = videoItem.id;
    }

    this.scheduleSave(true);
    return {
      selected: this.state.currentVideoId === videoItem.id,
      currentVideoId: this.state.currentVideoId,
    };
  }

  selectVideo(videoId) {
    const found = this.state.playlist.find((v) => v.id === videoId);
    if (!found) return null;
    this.state.currentVideoId = found.id;
    this.state.playback = {
      ...this.state.playback,
      isPlaying: false,
      baseTime: 0,
      updatedAt: Date.now(),
    };
    this.scheduleSave(true);
    return found;
  }

  removeVideo(videoId) {
    const idx = this.state.playlist.findIndex((v) => v.id === videoId);
    if (idx === -1) return false;
    this.state.playlist.splice(idx, 1);
    if (this.state.currentVideoId === videoId) {
      const next = this.state.playlist[idx] || this.state.playlist[idx - 1] || null;
      this.state.currentVideoId = next ? next.id : null;
      this.state.playback = {
        ...this.state.playback,
        isPlaying: false,
        baseTime: 0,
        updatedAt: Date.now(),
      };
    }
    this.scheduleSave(true);
    return true;
  }

  clearPlaylist() {
    this.state.playlist = [];
    this.state.currentVideoId = null;
    this.state.playback = {
      ...this.state.playback,
      isPlaying: false,
      baseTime: 0,
      updatedAt: Date.now(),
    };
    this.scheduleSave(true);
  }

  updatePlayback({ isPlaying, currentTime, playbackRate, allowPartnerPause }) {
    const now = Date.now();
    const curEffective = this.getEffectiveTime(now);

    if (typeof currentTime === 'number' && Number.isFinite(currentTime) && currentTime >= 0) {
      this.state.playback.baseTime = currentTime;
    } else {
      this.state.playback.baseTime = curEffective;
    }

    if (typeof isPlaying === 'boolean') {
      this.state.playback.isPlaying = isPlaying;
    }

    if (typeof playbackRate === 'number' && playbackRate >= 0.25 && playbackRate <= 3) {
      this.state.playback.playbackRate = playbackRate;
    }

    if (typeof allowPartnerPause === 'boolean') {
      this.state.playback.allowPartnerPause = allowPartnerPause;
    }

    this.state.playback.updatedAt = now;
    this.scheduleSave();
    return this.getPlaybackSnapshot();
  }

  getPlaybackSnapshot() {
    const now = Date.now();
    return {
      isPlaying: this.state.playback.isPlaying,
      currentTime: this.getEffectiveTime(now),
      playbackRate: this.state.playback.playbackRate || 1,
      allowPartnerPause: Boolean(this.state.playback.allowPartnerPause),
      serverTime: now,
    };
  }

  addMessage(msg) {
    this.state.messages.push(msg);
    if (this.state.messages.length > 100) {
      this.state.messages = this.state.messages.slice(-100);
    }
    this.scheduleSave();
    return msg;
  }

  writeLocalSync() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      fs.writeFileSync(STATE_FILE, JSON.stringify(this.state, null, 2), 'utf8');
    } catch (err) {
      console.warn('[StateStore] Local write failed:', err.message);
    }
  }

  scheduleSave(syncRemote = false) {
    this.writeLocalSync();
    if (!process.env.STATE_GIST_ID || !process.env.GITHUB_TOKEN) return;

    const delay = syncRemote ? 1500 : 12000;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.pushToGist(), delay);
  }

  async pushToGist() {
    if (this.gistSyncInFlight) return;
    const gistId = process.env.STATE_GIST_ID;
    const ghToken = process.env.GITHUB_TOKEN;
    if (!gistId || !ghToken) return;

    this.gistSyncInFlight = true;
    try {
      await fetch(`https://api.github.com/gists/${gistId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'tg-cinema-together',
        },
        body: JSON.stringify({
          files: {
            'cinema-state.json': {
              content: JSON.stringify(this.state, null, 2),
            },
          },
        }),
      });
    } catch (err) {
      console.warn('[StateStore] Gist backup failed:', err.message);
    } finally {
      this.gistSyncInFlight = false;
    }
  }
}

export const stateStore = new StateStore();

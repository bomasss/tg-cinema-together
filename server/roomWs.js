import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { verifyTelegramInitData, checkAndBindAdmin } from './auth.js';
import { parseVideoLink } from './linkParser.js';

export class RoomManager {
  constructor(stateStore) {
    this.stateStore = stateStore;
    this.wss = null;
    this.clients = new Map(); // ws -> { connId, user, isAdmin, isBuffering }
  }

  attach(httpServer) {
    this.wss = new WebSocketServer({ server: httpServer, path: '/ws' });

    this.wss.on('connection', (ws) => {
      const connId = crypto.randomBytes(4).toString('hex');
      this.clients.set(ws, {
        connId,
        user: { id: 0, firstName: 'Зритель', username: '', photoUrl: '' },
        isAdmin: false,
        isBuffering: false,
      });

      ws.on('message', (raw) => {
        try {
          const data = JSON.parse(String(raw));
          this.handleMessage(ws, data);
        } catch {
          // ignore malformed JSON
        }
      });

      ws.on('close', () => {
        this.clients.delete(ws);
        this.broadcastPresence();
      });
    });

    // Periodic ping to keep mobile WebSockets alive
    setInterval(() => {
      if (!this.wss) return;
      for (const ws of this.wss.clients) {
        if (ws.readyState === 1) {
          ws.ping();
        }
      }
    }, 25000);
  }

  getParticipants() {
    const seen = new Map();
    for (const info of this.clients.values()) {
      if (!info.user) continue;
      const key = info.user.id ? `tg_${info.user.id}` : `anon_${info.connId}`;
      const existing = seen.get(key);
      seen.set(key, {
        id: info.user.id || info.connId,
        name: info.user.firstName || 'Зритель',
        username: info.user.username || '',
        photoUrl: info.user.photoUrl || '',
        isAdmin: Boolean(info.isAdmin || existing?.isAdmin),
        isBuffering: Boolean(info.isBuffering || existing?.isBuffering),
      });
    }
    return Array.from(seen.values());
  }

  buildInitPayload(clientInfo) {
    const st = this.stateStore.getState();
    return {
      type: 'ROOM_INIT',
      me: {
        ...clientInfo.user,
        isAdmin: clientInfo.isAdmin,
      },
      playlist: st.playlist,
      currentVideoId: st.currentVideoId,
      playback: this.stateStore.getPlaybackSnapshot(),
      messages: st.messages.slice(-60),
      participants: this.getParticipants(),
    };
  }

  async handleMessage(ws, data) {
    const client = this.clients.get(ws);
    if (!client || !data || typeof data.type !== 'string') return;

    switch (data.type) {
      case 'AUTH': {
        let verified = verifyTelegramInitData(data.initData, process.env.BOT_TOKEN?.trim());

        // Fallback guest identity when testing in local browser or if initData isn't signed
        if (!verified && data.fallbackUser) {
          const fb = data.fallbackUser;
          verified = {
            id: Number(fb.id) || Math.floor(100000 + Math.random() * 900000),
            firstName: String(fb.firstName || 'Гость').slice(0, 40),
            username: String(fb.username || '').replace(/^@/, '').slice(0, 40),
            photoUrl: String(fb.photoUrl || ''),
          };
        }

        if (verified) {
          client.user = verified;
          // Only grant admin via verified Telegram initData OR when BOT_TOKEN is not set (local test mode)
          const canCheckAdmin = Boolean(
            verifyTelegramInitData(data.initData, process.env.BOT_TOKEN?.trim()) ||
              !process.env.BOT_TOKEN
          );
          client.isAdmin = canCheckAdmin ? checkAndBindAdmin(verified, this.stateStore) : false;
          if (canCheckAdmin && verified.id) {
            this.stateStore.upsertSubscriber(verified);
          }
        }

        this.send(ws, this.buildInitPayload(client));
        this.broadcastPresence();
        break;
      }

      case 'PLAY':
      case 'PAUSE':
      case 'SEEK':
      case 'SET_RATE': {
        const allowPartnerPause = this.stateStore.getState().playback.allowPartnerPause;
        const partnerAllowedToPause = data.type === 'PAUSE' && allowPartnerPause;

        if (!client.isAdmin && !partnerAllowedToPause) {
          this.send(ws, {
            type: 'SYNC_STATE',
            playback: this.stateStore.getPlaybackSnapshot(),
          });
          return;
        }

        const update = {};
        if (data.type === 'PLAY') update.isPlaying = true;
        if (data.type === 'PAUSE') update.isPlaying = false;
        if (typeof data.currentTime === 'number') update.currentTime = data.currentTime;
        if (data.type === 'SET_RATE' && typeof data.playbackRate === 'number') {
          update.playbackRate = data.playbackRate;
        }

        const snapshot = this.stateStore.updatePlayback(update);
        this.broadcast({
          type: 'SYNC_STATE',
          action: data.type,
          actorName: client.user.firstName,
          actorConnId: client.connId,
          playback: snapshot,
        });
        break;
      }

      case 'ADMIN_BEACON': {
        if (!client.isAdmin) return;
        const snapshot = this.stateStore.updatePlayback({
          isPlaying: typeof data.isPlaying === 'boolean' ? data.isPlaying : undefined,
          currentTime: typeof data.currentTime === 'number' ? data.currentTime : undefined,
        });
        this.broadcastExcept(ws, {
          type: 'SYNC_BEACON',
          playback: snapshot,
        });
        break;
      }

      case 'FORCE_SYNC': {
        if (!client.isAdmin) return;
        const snapshot = this.stateStore.updatePlayback({
          currentTime: typeof data.currentTime === 'number' ? data.currentTime : undefined,
          isPlaying: typeof data.isPlaying === 'boolean' ? data.isPlaying : undefined,
        });
        this.broadcast({
          type: 'SYNC_STATE',
          action: 'FORCE_SYNC',
          actorName: client.user.firstName,
          playback: snapshot,
        });
        break;
      }

      case 'TOGGLE_PARTNER_PAUSE': {
        if (!client.isAdmin) return;
        const cur = this.stateStore.getState().playback.allowPartnerPause;
        const snapshot = this.stateStore.updatePlayback({ allowPartnerPause: !cur });
        this.broadcast({
          type: 'SYNC_STATE',
          action: 'PARTNER_PERMISSION',
          playback: snapshot,
        });
        break;
      }

      case 'SELECT_VIDEO': {
        if (!client.isAdmin) return;
        const selected = this.stateStore.selectVideo(data.videoId);
        if (selected) {
          this.broadcastPlaylistUpdate();
        }
        break;
      }

      case 'DELETE_VIDEO': {
        if (!client.isAdmin) return;
        if (this.stateStore.removeVideo(data.videoId)) {
          this.broadcastPlaylistUpdate();
        }
        break;
      }

      case 'ADD_URL': {
        if (!client.isAdmin || !data.url) return;
        const item = await parseVideoLink(String(data.url), String(data.title || ''));
        if (!item) {
          this.send(ws, {
            type: 'ERROR_TOAST',
            message: 'Не удалось распознать ссылку. Попробуй прямую ссылку, VK Видео, Rutube или YouTube.',
          });
          return;
        }
        this.stateStore.addVideo(item, { autoSelect: true });
        this.broadcastPlaylistUpdate();
        break;
      }

      case 'BUFFERING': {
        const nextVal = Boolean(data.isBuffering);
        if (client.isBuffering !== nextVal) {
          client.isBuffering = nextVal;
          this.broadcastPresence();
        }
        break;
      }

      case 'CHAT_MESSAGE': {
        const text = String(data.text || '').trim().slice(0, 800);
        if (!text) return;
        const msg = this.stateStore.addMessage({
          id: crypto.randomBytes(5).toString('hex'),
          userId: client.user.id || client.connId,
          name: client.user.firstName || 'Зритель',
          photoUrl: client.user.photoUrl || '',
          isAdmin: client.isAdmin,
          text,
          createdAt: Date.now(),
        });
        this.broadcast({
          type: 'CHAT_MESSAGE',
          message: msg,
        });
        break;
      }

      case 'TYPING': {
        this.broadcastExcept(ws, {
          type: 'TYPING',
          name: client.user.firstName || 'Партнёр',
        });
        break;
      }

      case 'REACTION': {
        const emoji = String(data.emoji || '❤️').slice(0, 8);
        this.broadcast({
          type: 'REACTION',
          emoji,
          name: client.user.firstName || 'Зритель',
        });
        break;
      }

      case 'PING_KEEPALIVE': {
        this.send(ws, {
          type: 'PONG_KEEPALIVE',
          serverTime: Date.now(),
        });
        break;
      }
    }
  }

  broadcastPlaylistUpdate() {
    const st = this.stateStore.getState();
    this.broadcast({
      type: 'PLAYLIST_UPDATED',
      playlist: st.playlist,
      currentVideoId: st.currentVideoId,
      playback: this.stateStore.getPlaybackSnapshot(),
    });
  }

  broadcastPresence() {
    this.broadcast({
      type: 'PRESENCE',
      participants: this.getParticipants(),
    });
  }

  send(ws, payload) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(payload));
    }
  }

  broadcast(payload) {
    if (!this.wss) return;
    const raw = JSON.stringify(payload);
    for (const ws of this.wss.clients) {
      if (ws.readyState === 1) {
        ws.send(raw);
      }
    }
  }

  broadcastExcept(senderWs, payload) {
    if (!this.wss) return;
    const raw = JSON.stringify(payload);
    for (const ws of this.wss.clients) {
      if (ws !== senderWs && ws.readyState === 1) {
        ws.send(raw);
      }
    }
  }
}

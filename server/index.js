import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';

import { stateStore } from './state.js';
import { RoomManager } from './roomWs.js';
import { handleVideoStream, isMtprotoConfigured } from './streamer.js';
import { initTelegramBot, handleTelegramUpdate, getBotUsername } from './telegramBot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

export async function createCinemaServer({ port = Number(process.env.PORT) || 10000 } = {}) {
  await stateStore.init();

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '2mb' }));

  const roomManager = new RoomManager(stateStore);

  // Health & wakeup endpoint
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      uptime: Math.round(process.uptime()),
      botUsername: getBotUsername(),
      mtproto: isMtprotoConfigured(),
      videosCount: stateStore.getState().playlist.length,
    });
  });

  // Public runtime metadata
  app.get('/api/config', (_req, res) => {
    res.json({
      botUsername: getBotUsername(),
      mtprotoEnabled: isMtprotoConfigured(),
    });
  });

  // Telegram Bot Webhook endpoint
  app.post('/api/telegram/webhook', async (req, res) => {
    res.status(200).json({ ok: true });
    try {
      await handleTelegramUpdate(req.body, stateStore, roomManager);
    } catch (err) {
      console.error('[Webhook] Error handling update:', err.message);
    }
  });

  // Video streaming endpoint with strict HTTP Range (206 Partial Content) support for iOS & Android
  app.get('/api/stream/:videoId', async (req, res) => {
    try {
      await handleVideoStream(req, res, stateStore);
    } catch (err) {
      console.error('[Stream] Unhandled error:', err.message);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Ошибка потокового воспроизведения' });
      }
    }
  });

  app.head('/api/stream/:videoId', async (req, res) => {
    try {
      await handleVideoStream(req, res, stateStore);
    } catch {
      if (!res.headersSent) res.status(500).end();
    }
  });

  // Static Mini App frontend
  app.use(express.static(PUBLIC_DIR));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  const server = http.createServer(app);
  roomManager.attach(server);

  await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve));
  console.log(`[CinemaServer] Listening on http://0.0.0.0:${port}`);

  await initTelegramBot(stateStore, roomManager);

  return { app, server, stateStore, roomManager };
}

// Run directly when executed as main entry
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  createCinemaServer().catch((err) => {
    console.error('[Fatal]', err);
    process.exit(1);
  });
}

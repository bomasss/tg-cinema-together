import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

process.env.ADMIN_USERNAME = 'cinema_admin';

const { createCinemaServer } = await import('../server/index.js');
const { registerTestBuffer } = await import('../server/streamer.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_PATH = path.join(__dirname, '..', 'data', 'state.json');

function waitForWsEvent(ws, type, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timeout waiting for WS event: ${type}`));
    }, timeoutMs);

    function onMsg(raw) {
      const parsed = JSON.parse(String(raw));
      if (parsed.type === type) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed);
      }
    }
    ws.on('message', onMsg);
  });
}

async function runTests() {
  if (fs.existsSync(STATE_PATH)) fs.unlinkSync(STATE_PATH);

  const PORT = 14567;
  const BASE = `http://127.0.0.1:${PORT}`;
  const { server } = await createCinemaServer({ port: PORT });

  try {
    // 1. Health & static UI assets check
    const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true, 'Health endpoint should return ok: true');

    const indexHtml = await fetch(`${BASE}/`).then((r) => r.text());
    assert.ok(indexHtml.includes('floatingMessages'), 'HTML must include horizontal floating messages layer');
    assert.ok(indexHtml.includes('chatSection'), 'HTML must include vertical chat dialog');

    // 2. iOS Safari & Android HTTP Range (206 Partial Content) byte-exact tests
    const totalLen = 102400;
    const sampleBuf = Buffer.alloc(totalLen);
    for (let i = 0; i < totalLen; i++) sampleBuf[i] = i % 251;
    registerTestBuffer('safari_test_vid', sampleBuf);

    // 2a. Safari initial 2-byte probe: bytes=0-1
    const probeRes = await fetch(`${BASE}/api/stream/safari_test_vid`, {
      headers: { Range: 'bytes=0-1' },
    });
    assert.equal(probeRes.status, 206, 'Safari 0-1 probe must return 206');
    assert.equal(probeRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(probeRes.headers.get('content-range'), `bytes 0-1/${totalLen}`);
    assert.equal(probeRes.headers.get('content-length'), '2');
    const probeBytes = Buffer.from(await probeRes.arrayBuffer());
    assert.deepEqual(probeBytes, sampleBuf.subarray(0, 2));

    // 2b. Unaligned mid-movie seek: bytes=12345-23456
    const midRes = await fetch(`${BASE}/api/stream/safari_test_vid`, {
      headers: { Range: 'bytes=12345-23456' },
    });
    assert.equal(midRes.status, 206);
    assert.equal(midRes.headers.get('content-range'), `bytes 12345-23456/${totalLen}`);
    const midBytes = Buffer.from(await midRes.arrayBuffer());
    assert.equal(midBytes.length, 23456 - 12345 + 1);
    assert.deepEqual(midBytes, sampleBuf.subarray(12345, 23457));

    // 2c. Tail range for MP4 moov atom at end: bytes=-512
    const tailRes = await fetch(`${BASE}/api/stream/safari_test_vid`, {
      headers: { Range: 'bytes=-512' },
    });
    assert.equal(tailRes.status, 206);
    const tailBytes = Buffer.from(await tailRes.arrayBuffer());
    assert.deepEqual(tailBytes, sampleBuf.subarray(totalLen - 512));

    console.log('✅ HTTP 206 Range streaming verified (iOS WebKit + Android compliant)');

    // 3. WebSocket Admin + Girlfriend Sync & Chat test
    const adminWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const guestWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    await Promise.all([
      new Promise((r) => adminWs.once('open', r)),
      new Promise((r) => guestWs.once('open', r)),
    ]);

    const adminInitP = waitForWsEvent(adminWs, 'ROOM_INIT');
    adminWs.send(
      JSON.stringify({
        type: 'AUTH',
        fallbackUser: { id: 1001, firstName: 'Админ', username: 'cinema_admin' },
      })
    );
    const adminInit = await adminInitP;
    assert.equal(adminInit.me.isAdmin, true, 'Admin must be recognized as admin');

    const guestInitP = waitForWsEvent(guestWs, 'ROOM_INIT');
    guestWs.send(
      JSON.stringify({
        type: 'AUTH',
        fallbackUser: { id: 2002, firstName: 'Девушка', username: 'girlfriend_user' },
      })
    );
    const guestInit = await guestInitP;
    assert.equal(guestInit.me.isAdmin, false, 'Partner must join as viewer');

    // 4. Simulate Admin dropping a video into the Telegram Bot dialog via webhook!
    const playlistUpdP = waitForWsEvent(guestWs, 'PLAYLIST_UPDATED');
    await fetch(`${BASE}/api/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        update_id: 1,
        message: {
          message_id: 55,
          chat: { id: 1001, type: 'private' },
          from: { id: 1001, first_name: 'Админ', username: 'cinema_admin' },
          caption: 'Интерстеллар (1080p)',
          video: {
            file_id: 'test_file_id_123',
            file_size: 5 * 1024 * 1024,
            mime_type: 'video/mp4',
            duration: 7200,
          },
        },
      }),
    });

    const playlistUpd = await playlistUpdP;
    assert.equal(playlistUpd.playlist.length, 1);
    assert.equal(playlistUpd.playlist[0].title, 'Интерстеллар (1080p)');
    console.log('✅ Bot dialog video ingestion -> live Mini App playlist update verified');

    // 5. Admin Play -> Seek -> Pause sync to Girlfriend
    const guestPlayP = waitForWsEvent(guestWs, 'SYNC_STATE');
    adminWs.send(JSON.stringify({ type: 'PLAY', currentTime: 120.5 }));
    const guestPlay = await guestPlayP;
    assert.equal(guestPlay.playback.isPlaying, true);
    assert.ok(Math.abs(guestPlay.playback.currentTime - 120.5) < 0.5);

    const guestPauseP = waitForWsEvent(guestWs, 'SYNC_STATE');
    adminWs.send(JSON.stringify({ type: 'PAUSE', currentTime: 185.0 }));
    const guestPause = await guestPauseP;
    assert.equal(guestPause.playback.isPlaying, false);
    assert.equal(guestPause.playback.currentTime, 185.0);
    console.log('✅ Real-time Admin Play / Pause / Seek sync verified');

    // 6. Live Chat between Girlfriend & Admin
    const adminChatP = waitForWsEvent(adminWs, 'CHAT_MESSAGE');
    guestWs.send(JSON.stringify({ type: 'CHAT_MESSAGE', text: 'Ого, какой крутой момент! ❤️' }));
    const chatEvt = await adminChatP;
    assert.equal(chatEvt.message.name, 'Девушка');
    assert.equal(chatEvt.message.text, 'Ого, какой крутой момент! ❤️');
    console.log('✅ Live Chat & Floating Message delivery verified');

    adminWs.close();
    guestWs.close();
  } finally {
    await new Promise((r) => server.close(r));
    if (fs.existsSync(STATE_PATH)) fs.unlinkSync(STATE_PATH);
  }
}

runTests()
  .then(() => {
    console.log('\n🎉 ALL SELFTESTS PASSED!');
    process.exit(0);
  })
  .catch((err) => {
    console.error('\n❌ SELFTEST FAILED:', err);
    process.exit(1);
  });

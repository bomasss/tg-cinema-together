import bigInt from 'big-integer';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';

const REQUEST_CHUNK_SIZE = 512 * 1024; // 512 KB per MTProto chunk (divides 1 MB evenly!)
const CHUNK_ALIGN = REQUEST_CHUNK_SIZE; // Aligning to 512 KB avoids GenericDownloadIter extra round-trips & 1MB boundary errors
// Cap open-ended browser range requests to 4 MB windows so initial start & seeking are lightning-fast
const MAX_OPEN_RANGE_WINDOW = 4 * 1024 * 1024;

let mtClient = null;
let mtConnecting = null;
const mediaCache = new Map(); // videoId -> Api.MessageMediaDocument
const botFileUrlCache = new Map(); // tgFileId -> { url, expiresAt }
const memoryBuffers = new Map(); // videoId -> Buffer (used for selftests)

// 16 MB LRU cache (32 x 512 KB chunks) + in-flight deduplication so both viewers share chunks instantly!
const MAX_CACHED_CHUNKS = 32;
const mtChunkCache = new Map(); // `${videoId}:${alignedBlockOffset}` -> Buffer
const mtInFlightChunks = new Map(); // `${videoId}:${alignedBlockOffset}` -> Promise<Buffer>

function getCachedChunk(key) {
  if (!mtChunkCache.has(key)) return null;
  const val = mtChunkCache.get(key);
  // Refresh LRU order
  mtChunkCache.delete(key);
  mtChunkCache.set(key, val);
  return val;
}

function setCachedChunk(key, buf) {
  if (mtChunkCache.has(key)) mtChunkCache.delete(key);
  mtChunkCache.set(key, buf);
  while (mtChunkCache.size > MAX_CACHED_CHUNKS) {
    const oldestKey = mtChunkCache.keys().next().value;
    mtChunkCache.delete(oldestKey);
  }
}

export function registerTestBuffer(videoId, buffer) {
  memoryBuffers.set(videoId, buffer);
}

export function isMtprotoConfigured() {
  return Boolean(
    process.env.BOT_TOKEN &&
      process.env.TG_API_ID &&
      process.env.TG_API_HASH &&
      Number(process.env.TG_API_ID) > 0
  );
}

/**
 * Parses HTTP Range header per RFC 9110 (strictly required for iOS Safari / WebKit <video>).
 */
export function parseHttpRange(rangeHeader, totalSize, capOpenEnded = false) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=') || totalSize <= 0) {
    return null;
  }

  const spec = rangeHeader.replace(/^bytes=/, '').split(',')[0].trim();
  const [startStr, endStr] = spec.split('-');

  let start;
  let end;

  if (startStr === '') {
    // Suffix byte-range-spec: bytes=-500 (last 500 bytes)
    const suffixLen = parseInt(endStr, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = parseInt(startStr, 10);
    if (!Number.isFinite(start) || start < 0 || start >= totalSize) {
      return { invalid: true };
    }
    if (endStr === '' || endStr === undefined) {
      end = capOpenEnded
        ? Math.min(totalSize - 1, start + MAX_OPEN_RANGE_WINDOW - 1)
        : totalSize - 1;
    } else {
      end = parseInt(endStr, 10);
      if (!Number.isFinite(end) || end < start) {
        return { invalid: true };
      }
      end = Math.min(end, totalSize - 1);
    }
  }

  return {
    start,
    end,
    length: end - start + 1,
  };
}

export async function getMtprotoClient(stateStore) {
  if (!isMtprotoConfigured()) return null;
  if (mtClient && mtClient.connected) return mtClient;
  if (mtConnecting) return mtConnecting;

  mtConnecting = (async () => {
    try {
      const state = stateStore.getState();
      const savedSession = state.mtprotoSession || '';
      const session = new StringSession(savedSession);
      const apiId = Number(process.env.TG_API_ID);
      const apiHash = String(process.env.TG_API_HASH).trim();

      const client = new TelegramClient(session, apiId, apiHash, {
        connectionRetries: 5,
        useWSS: false,
      });
      client.setLogLevel('error');

      await client.start({
        botAuthToken: process.env.BOT_TOKEN.trim(),
      });

      const newSessionStr = client.session.save();
      if (newSessionStr && newSessionStr !== savedSession) {
        state.mtprotoSession = newSessionStr;
        stateStore.scheduleSave(true);
      }

      mtClient = client;
      console.log('[MTProto] Connected successfully — large videos up to 2 GB enabled.');
      return client;
    } catch (err) {
      console.error('[MTProto] Connection error:', err.message);
      mtClient = null;
      return null;
    } finally {
      mtConnecting = null;
    }
  })();

  return mtConnecting;
}

async function resolveMtprotoMedia(videoItem, stateStore, forceRefresh = false) {
  if (!forceRefresh && mediaCache.has(videoItem.id)) {
    return mediaCache.get(videoItem.id);
  }

  const client = await getMtprotoClient(stateStore);
  if (!client) return null;

  const msgId = Number(videoItem.tgMessageId);
  const chatId = Number(videoItem.tgChatId);
  if (!msgId) return null;

  let message = null;

  // For positive chat IDs (private DM with bot) or basic groups, Bot global mailbox GetMessages works without peer access_hash!
  if (!chatId || chatId > 0) {
    try {
      const res = await client.invoke(
        new Api.messages.GetMessages({
          id: [new Api.InputMessageID({ id: msgId })],
        })
      );
      if (res?.messages?.length) {
        message = res.messages[0];
      }
    } catch (err) {
      console.warn('[MTProto] Direct GetMessages fallback:', err.message);
    }
  }

  if (!message && chatId) {
    try {
      const msgs = await client.getMessages(chatId, { ids: [msgId] });
      if (msgs?.length) message = msgs[0];
    } catch (err) {
      console.warn('[MTProto] Peer getMessages failed:', err.message);
    }
  }

  if (message?.media) {
    mediaCache.set(videoItem.id, message.media);
    return message.media;
  }

  return null;
}

async function resolveBotApiFileUrl(tgFileId) {
  const cached = botFileUrlCache.get(tgFileId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  const token = process.env.BOT_TOKEN?.trim();
  if (!token || !tgFileId) return null;

  const resp = await fetch(
    `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(tgFileId)}`
  );
  const data = await resp.json();
  if (!data.ok || !data.result?.file_path) {
    throw new Error(data.description || 'Не удалось получить файл через Bot API');
  }

  const url = `https://api.telegram.org/file/bot${token}/${data.result.file_path}`;
  // Bot API file links are valid for at least 1 hour; cache for 45 mins
  botFileUrlCache.set(tgFileId, {
    url,
    expiresAt: Date.now() + 45 * 60 * 1000,
    fileSize: data.result.file_size,
  });
  return url;
}

/**
 * Express route handler: GET /api/stream/:videoId
 * Supports iOS WebKit & Android WebView byte-range streaming (206 Partial Content).
 */
export async function handleVideoStream(req, res, stateStore) {
  const { videoId } = req.params;

  // 1. Check in-memory selftest buffer first
  if (memoryBuffers.has(videoId)) {
    const buf = memoryBuffers.get(videoId);
    const totalSize = buf.length;
    const rangeHeader = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'video/mp4');

    if (!rangeHeader) {
      res.setHeader('Content-Length', String(totalSize));
      res.status(200).end(req.method === 'HEAD' ? undefined : buf);
      return;
    }

    const range = parseHttpRange(rangeHeader, totalSize, false);
    if (!range || range.invalid) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      res.status(416).end();
      return;
    }

    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${totalSize}`);
    res.setHeader('Content-Length', String(range.length));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(buf.subarray(range.start, range.end + 1));
    return;
  }

  // 2. Lookup video in playlist
  const video = stateStore.getState().playlist.find((v) => v.id === videoId);
  if (!video) {
    res.status(404).json({ error: 'Видео не найдено в плейлисте' });
    return;
  }

  const mimeType = video.mimeType && video.mimeType.startsWith('video/')
    ? video.mimeType
    : 'video/mp4';

  const isSmallEnoughForBotApi = !video.fileSize || video.fileSize <= 19.5 * 1024 * 1024;

  // 3. Prefer Bot API fast CDN proxy for files < 20 MB (zero MTProto overhead),
  //    and use MTProto streaming for full-length movies/series > 20 MB (up to 2 GB+)!
  if (video.sourceType === 'telegram') {
    if (isSmallEnoughForBotApi && video.tgFileId && process.env.BOT_TOKEN) {
      try {
        const tgUrl = await resolveBotApiFileUrl(video.tgFileId);
        if (tgUrl) {
          await proxyHttpStream(req, res, tgUrl, mimeType, video.fileSize);
          return;
        }
      } catch (err) {
        console.warn('[Streamer] Bot API fallback to MTProto:', err.message);
      }
    }

    // Large file (>20 MB) or Bot API unavailable -> Stream via MTProto!
    if (isMtprotoConfigured()) {
      const media = await resolveMtprotoMedia(video, stateStore);
      if (media) {
        await streamViaMtproto(req, res, media, video, mimeType, stateStore);
        return;
      }
    }

    res.status(413).json({
      error:
        'Этот фильм больше 20 МБ. Для потокового просмотра больших файлов из Telegram нужны TG_API_ID и TG_API_HASH.',
    });
    return;
  }

  // 4. Optional proxy for direct external video URLs
  if (video.url) {
    await proxyHttpStream(req, res, video.url, mimeType, video.fileSize);
    return;
  }

  res.status(400).json({ error: 'Неподдерживаемый источник потока' });
}

async function proxyHttpStream(req, res, targetUrl, fallbackMime, knownSize) {
  const headers = {};
  if (req.headers.range) {
    headers.Range = req.headers.range;
  }

  const upstream = await fetch(targetUrl, {
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers,
    redirect: 'follow',
  });

  res.status(upstream.status);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader(
    'Content-Type',
    fallbackMime || upstream.headers.get('content-type') || 'video/mp4'
  );

  const contentRange = upstream.headers.get('content-range');
  if (contentRange) res.setHeader('Content-Range', contentRange);

  const contentLength = upstream.headers.get('content-length');
  if (contentLength) {
    res.setHeader('Content-Length', contentLength);
  } else if (!req.headers.range && knownSize) {
    res.setHeader('Content-Length', String(knownSize));
  }

  if (req.method === 'HEAD' || !upstream.body) {
    res.end();
    return;
  }

  const reader = upstream.body.getReader();
  let closed = false;
  req.on('close', () => {
    closed = true;
    reader.cancel().catch(() => {});
  });

  try {
    while (!closed) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.writableEnded) {
        const ok = res.write(Buffer.from(value));
        if (!ok) {
          await new Promise((resolve) => res.once('drain', resolve));
        }
      }
    }
    if (!res.writableEnded) res.end();
  } catch {
    if (!res.writableEnded) res.end();
  }
}

async function streamViaMtproto(req, res, media, video, mimeType, stateStore) {
  const client = await getMtprotoClient(stateStore);
  if (!client) {
    res.status(503).json({ error: 'MTProto клиент не подключён' });
    return;
  }

  const docSize = Number(media.document?.size || video.fileSize || 0);
  if (!docSize) {
    res.status(500).json({ error: 'Не удалось определить размер видеофайла' });
    return;
  }

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Cache-Control', 'no-cache');

  const rangeHeader = req.headers.range;
  let start = 0;
  let end = docSize - 1;

  if (rangeHeader) {
    // Cap open-ended ranges (e.g. bytes=0-) to 8 MB windows for fast seeking and low RAM,
    // while honoring exact ranges (like iOS Safari's initial bytes=0-1 probe!) verbatim.
    const range = parseHttpRange(rangeHeader, docSize, true);
    if (!range || range.invalid) {
      res.setHeader('Content-Range', `bytes */${docSize}`);
      res.status(416).end();
      return;
    }
    start = range.start;
    end = range.end;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${docSize}`);
    res.setHeader('Content-Length', String(range.length));
  } else {
    res.status(200);
    res.setHeader('Content-Length', String(docSize));
  }

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const totalToWrite = end - start + 1;
  const alignedOffset = Math.floor(start / CHUNK_ALIGN) * CHUNK_ALIGN;
  let skipLeading = start - alignedOffset;
  let remaining = totalToWrite;
  let aborted = false;

  req.on('close', () => {
    aborted = true;
  });

  try {
    const fetchAlignedBlock = async (blockOffset) => {
      const cacheKey = `${video.id}:${blockOffset}`;
      const hit = getCachedChunk(cacheKey);
      if (hit) return hit;

      if (mtInFlightChunks.has(cacheKey)) {
        return mtInFlightChunks.get(cacheKey);
      }

      const promise = (async () => {
        const pullOnce = async (targetMedia) => {
          const iter = client.iterDownload({
            file: targetMedia,
            offset: bigInt(blockOffset),
            requestSize: REQUEST_CHUNK_SIZE,
            limit: 1,
          });
          for await (const raw of iter) {
            return Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          }
          return Buffer.alloc(0);
        };

        let buf;
        try {
          buf = await pullOnce(media);
        } catch (innerErr) {
          if (String(innerErr?.errorMessage || innerErr?.message || '').includes('FILEREF')) {
            mediaCache.delete(video.id);
            const fresh = await resolveMtprotoMedia(video, stateStore, true);
            if (!fresh) throw innerErr;
            media = fresh;
            buf = await pullOnce(fresh);
          } else {
            throw innerErr;
          }
        }

        if (buf.length > 0) {
          setCachedChunk(cacheKey, buf);
        }
        return buf;
      })();

      mtInFlightChunks.set(cacheKey, promise);
      try {
        return await promise;
      } finally {
        mtInFlightChunks.delete(cacheKey);
      }
    };

    for (
      let blockOffset = alignedOffset;
      blockOffset <= end && !aborted && remaining > 0 && !res.writableEnded;
      blockOffset += REQUEST_CHUNK_SIZE
    ) {
      let chunk = await fetchAlignedBlock(blockOffset);
      if (!chunk || chunk.length === 0 || aborted || res.writableEnded) break;

      if (skipLeading > 0) {
        if (chunk.length <= skipLeading) {
          skipLeading -= chunk.length;
          continue;
        }
        chunk = chunk.subarray(skipLeading);
        skipLeading = 0;
      }

      if (chunk.length > remaining) {
        chunk = chunk.subarray(0, remaining);
      }

      remaining -= chunk.length;
      const canContinue = res.write(chunk);
      if (!canContinue && !aborted) {
        await new Promise((resolve) => res.once('drain', resolve));
      }
    }

    if (!res.writableEnded) {
      res.end();
    }
  } catch (err) {
    if (!aborted) {
      console.error('[MTProto Stream] Error while streaming chunk:', err.message);
    }
    if (!res.writableEnded) {
      res.end();
    }
  }
}

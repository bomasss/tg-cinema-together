import crypto from 'node:crypto';
import { checkAndBindAdmin } from './auth.js';
import { extractFirstUrl, parseVideoLink } from './linkParser.js';
import { isMtprotoConfigured, getMtprotoClient } from './streamer.js';

let botUsername = '';
let pollingActive = false;
let lastUpdateId = 0;

export function getBotUsername() {
  return botUsername;
}

function getMiniAppUrl() {
  return (
    process.env.MINI_APP_URL?.trim() ||
    process.env.PUBLIC_URL?.trim() ||
    ''
  );
}

async function tgApi(method, payload = {}) {
  const token = process.env.BOT_TOKEN?.trim();
  if (!token) return null;

  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

function buildCinemaKeyboard() {
  const miniAppUrl = getMiniAppUrl();
  if (!miniAppUrl || !miniAppUrl.startsWith('https://')) {
    return undefined;
  }

  const buttons = [
    [{ text: '🍿 Смотреть вместе', web_app: { url: miniAppUrl } }],
  ];

  if (botUsername) {
    buttons.push([
      {
        text: '💌 Отправить ссылку партнёру',
        url: `https://t.me/share/url?url=${encodeURIComponent(`https://t.me/${botUsername}`)}&text=${encodeURIComponent('Заходи в наш кинозал смотреть фильм вместе! 🍿❤️')}`,
      },
    ]);
  }

  return { inline_keyboard: buttons };
}

export async function initTelegramBot(stateStore, roomManager) {
  const token = process.env.BOT_TOKEN?.trim();
  if (!token) {
    console.log('[TelegramBot] BOT_TOKEN not set yet — running in standalone/local mode.');
    return;
  }

  try {
    const me = await tgApi('getMe');
    if (me?.ok && me.result?.username) {
      botUsername = me.result.username;
      console.log(`[TelegramBot] Authenticated as @${botUsername}`);
    }

    // Set helpful slash commands
    await tgApi('setMyCommands', {
      commands: [
        { command: 'start', description: 'Открыть кинозал 🍿' },
        { command: 'list', description: 'Список загруженных серий и фильмов 📚' },
        { command: 'clear', description: 'Очистить плейлист (только админ) 🗑' },
      ],
    });

    // Configure persistent Mini App Menu Button inside bot chat
    const miniAppUrl = getMiniAppUrl();
    if (miniAppUrl && miniAppUrl.startsWith('https://')) {
      await tgApi('setChatMenuButton', {
        menu_button: {
          type: 'web_app',
          text: '🍿 Кинозал',
          web_app: { url: miniAppUrl },
        },
      });
    }

    // Warm up MTProto if configured so first movie stream starts immediately
    if (isMtprotoConfigured()) {
      getMtprotoClient(stateStore).catch(() => {});
    }

    // Use Webhook if PUBLIC_URL is HTTPS, otherwise use Long Polling
    const publicUrl = process.env.PUBLIC_URL?.trim();
    if (publicUrl && publicUrl.startsWith('https://')) {
      const webhookUrl = `${publicUrl.replace(/\/$/, '')}/api/telegram/webhook`;
      const wh = await tgApi('setWebhook', {
        url: webhookUrl,
        allowed_updates: ['message', 'callback_query'],
      });
      console.log(`[TelegramBot] Webhook configured -> ${webhookUrl} (${wh?.ok ? 'OK' : wh?.description})`);
    } else {
      await tgApi('deleteWebhook');
      startPolling(stateStore, roomManager);
    }
  } catch (err) {
    console.error('[TelegramBot] Initialization error:', err.message);
  }
}

function startPolling(stateStore, roomManager) {
  if (pollingActive) return;
  pollingActive = true;
  console.log('[TelegramBot] Started getUpdates long-polling...');

  const loop = async () => {
    while (pollingActive && process.env.BOT_TOKEN) {
      try {
        const data = await tgApi('getUpdates', {
          offset: lastUpdateId + 1,
          timeout: 25,
          allowed_updates: ['message', 'callback_query'],
        });
        if (data?.ok && Array.isArray(data.result)) {
          for (const upd of data.result) {
            lastUpdateId = Math.max(lastUpdateId, upd.update_id);
            await handleTelegramUpdate(upd, stateStore, roomManager);
          }
        }
      } catch {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  };
  loop();
}

export async function handleTelegramUpdate(update, stateStore, roomManager) {
  const msg = update?.message;
  if (!msg || !msg.from) return;

  const chatId = msg.chat.id;
  const user = {
    id: msg.from.id,
    firstName: msg.from.first_name || 'Зритель',
    username: msg.from.username || '',
  };

  const isAdmin = checkAndBindAdmin(user, stateStore);
  stateStore.upsertSubscriber(user);

  const text = (msg.text || msg.caption || '').trim();

  // 1. Commands
  if (text.startsWith('/start')) {
    const current = stateStore.getCurrentVideo();
    const greeting = isAdmin
      ? `Привет, <b>${escapeHtml(user.firstName)}</b>! 👑 Ты — <b>администратор</b> кинозала.\n\n` +
        `<b>Как включить фильм или сериал:</b>\n` +
        `1️⃣ Просто <b>перешли или отправь сюда видеофайл</b> (любой фильм или серию прямо в этот диалог)\n` +
        `2️⃣ Или <b>скинь ссылку</b> на видео (VK Видео, Rutube, YouTube, прямая ссылка <code>.mp4</code> / <code>.m3u8</code>)\n\n` +
        `Нажми <b>«🍿 Смотреть вместе»</b> ниже, а девушке отправь ссылку на этого бота — когда она нажмёт /start, ей тоже будут приходить уведомления о начале сеанса!`
      : `Привет, <b>${escapeHtml(user.firstName)}</b>! ❤️ Добро пожаловать в ваш общий кинозал!\n\n` +
        (current
          ? `Сейчас в зале выбрано: <b>«${escapeHtml(current.title)}»</b> 🎬`
          : `Ждём, когда администратор включит фильм, или заходи в зал прямо сейчас!`) +
        `\n\nНажми кнопку ниже, чтобы смотреть синхронно и общаться в чате 👇`;

    await tgApi('sendMessage', {
      chat_id: chatId,
      text: greeting,
      parse_mode: 'HTML',
      reply_markup: buildCinemaKeyboard(),
    });
    return;
  }

  if (text.startsWith('/list')) {
    const playlist = stateStore.getState().playlist;
    const curId = stateStore.getState().currentVideoId;
    if (!playlist.length) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '📭 В плейлисте пока пусто. Администратор может скинуть видео или ссылку прямо в этот диалог!',
        reply_markup: buildCinemaKeyboard(),
      });
      return;
    }

    const lines = playlist.map(
      (v, idx) =>
        `${v.id === curId ? '▶️' : `${idx + 1}.`} <b>${escapeHtml(v.title)}</b> <i>(${formatSourceBadge(v)})</i>`
    );
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `📚 <b>Плейлист кинозала (${playlist.length}):</b>\n\n${lines.join('\n')}`,
      parse_mode: 'HTML',
      reply_markup: buildCinemaKeyboard(),
    });
    return;
  }

  if (text.startsWith('/clear')) {
    if (!isAdmin) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: 'Очищать плейлист может только администратор кинозала 👑',
      });
      return;
    }
    stateStore.clearPlaylist();
    roomManager.broadcastPlaylistUpdate();
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: '🧹 Плейлист очищен! Можешь закидывать новый фильм или сериал.',
    });
    return;
  }

  // 2. Video / Document / URL ingestion — strictly Admin only!
  const mediaDoc = extractTelegramVideoOrDoc(msg);
  const detectedUrl = !mediaDoc ? extractFirstUrl(text) : null;

  if (!mediaDoc && !detectedUrl) {
    return;
  }

  if (!isAdmin) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: '👑 Закидывать фильмы и сериалы в диалог может только администратор. Нажми кнопку ниже, чтобы зайти в кинозал!',
      reply_markup: buildCinemaKeyboard(),
    });
    return;
  }

  // Admin sent a Telegram video or video-document!
  if (mediaDoc) {
    const sizeMB = mediaDoc.fileSize ? (mediaDoc.fileSize / (1024 * 1024)).toFixed(1) : '?';

    if (mediaDoc.fileSize > 20 * 1024 * 1024 && !isMtprotoConfigured()) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `⚠️ Файл весит <b>${sizeMB} МБ</b> (больше лимита обычного Bot API в 20 МБ).\n` +
          `Чтобы смотреть большие видеофайлы до 2 ГБ прямо из Telegram, добавь <code>TG_API_ID</code> и <code>TG_API_HASH</code>, либо скинь ссылку на VK Видео / Rutube / YouTube / .mp4!`,
        parse_mode: 'HTML',
      });
      return;
    }

    const id = crypto.randomBytes(6).toString('hex');
    const captionTitle = (msg.caption || '').split('\n')[0].trim();
    const title =
      captionTitle ||
      cleanFileName(mediaDoc.fileName) ||
      `Видео от ${new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;

    const videoItem = {
      id,
      title,
      sourceType: 'telegram',
      tgChatId: chatId,
      tgMessageId: msg.message_id,
      tgFileId: mediaDoc.fileId,
      fileSize: mediaDoc.fileSize || 0,
      mimeType: mediaDoc.mimeType || 'video/mp4',
      duration: mediaDoc.duration || 0,
      addedAt: Date.now(),
    };

    const { selected } = stateStore.addVideo(videoItem, { autoSelect: true });
    roomManager.broadcastPlaylistUpdate();

    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `🎬 <b>${escapeHtml(title)}</b> (${sizeMB} МБ) ${selected ? 'уже включён в кинозале!' : 'добавлен в очередь серий!'}\n\n` +
        `Открывай плеер и нажимай Play 👇`,
      parse_mode: 'HTML',
      reply_markup: buildCinemaKeyboard(),
    });

    if (selected) {
      await notifyPartner(stateStore, user.id, title);
    }
    return;
  }

  // Admin sent a video URL!
  if (detectedUrl) {
    const customTitle = text.replace(detectedUrl, '').trim();
    const parsedItem = await parseVideoLink(detectedUrl, customTitle);

    if (!parsedItem) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          '🤔 Не удалось распознать видео по этой ссылке.\n\n' +
          'Поддерживаются:\n' +
          '• <b>Пересланные видеофайлы и фильмы</b> прямо в Telegram\n' +
          '• <b>VK Видео</b> (vk.com / vkvideo.ru)\n' +
          '• <b>Rutube</b>\n' +
          '• <b>YouTube</b>\n' +
          '• Прямые ссылки <code>.mp4</code> и потоки <code>.m3u8</code>',
        parse_mode: 'HTML',
      });
      return;
    }

    const { selected } = stateStore.addVideo(parsedItem, { autoSelect: true });
    roomManager.broadcastPlaylistUpdate();

    await tgApi('sendMessage', {
      chat_id: chatId,
      text:
        `🎬 <b>${escapeHtml(parsedItem.title)}</b> <i>(${formatSourceBadge(parsedItem)})</i> ${
          selected ? 'загружен в кинозал!' : 'добавлен в очередь!'
        }\n\nЖми кнопку ниже, чтобы начать совместный просмотр 👇`,
      parse_mode: 'HTML',
      reply_markup: buildCinemaKeyboard(),
    });

    if (selected) {
      await notifyPartner(stateStore, user.id, parsedItem.title);
    }
  }
}

async function notifyPartner(stateStore, adminUserId, videoTitle) {
  const subs = stateStore.getState().subscribers || [];
  const keyboard = buildCinemaKeyboard();
  for (const sub of subs) {
    if (Number(sub.id) === Number(adminUserId)) continue;
    try {
      await tgApi('sendMessage', {
        chat_id: sub.id,
        text: `🍿 <b>Начинаем смотреть!</b>\nВ кинозале включили: <b>«${escapeHtml(videoTitle)}»</b> ❤️\n\nЗаходи скорее 👇`,
        parse_mode: 'HTML',
        reply_markup: keyboard,
      });
    } catch {
      // ignore if user muted/blocked bot
    }
  }
}

function extractTelegramVideoOrDoc(msg) {
  if (msg.video) {
    return {
      fileId: msg.video.file_id,
      fileSize: msg.video.file_size || 0,
      mimeType: msg.video.mime_type || 'video/mp4',
      fileName: msg.video.file_name || '',
      duration: msg.video.duration || 0,
    };
  }

  if (msg.document) {
    const mime = (msg.document.mime_type || '').toLowerCase();
    const name = msg.document.file_name || '';
    const isVideoExt = /\.(mp4|mkv|mov|webm|m4v|avi)$/i.test(name);
    if (mime.startsWith('video/') || isVideoExt) {
      return {
        fileId: msg.document.file_id,
        fileSize: msg.document.file_size || 0,
        mimeType: mime.startsWith('video/') ? mime : 'video/mp4',
        fileName: name,
        duration: 0,
      };
    }
  }

  return null;
}

function cleanFileName(name) {
  if (!name) return '';
  return name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[._]+/g, ' ').trim();
}

function formatSourceBadge(item) {
  switch (item.sourceType) {
    case 'telegram':
      return 'Telegram Файл';
    case 'vk':
      return 'VK Видео';
    case 'rutube':
      return 'Rutube';
    case 'youtube':
      return 'YouTube';
    case 'hls':
      return 'HLS Поток';
    default:
      return 'Прямое видео';
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

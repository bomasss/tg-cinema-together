import crypto from 'node:crypto';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function extractFirstUrl(text) {
  if (!text || typeof text !== 'string') return null;
  const match = text.match(/https?:\/\/[^\s<>"]+/i);
  return match ? match[0].trim() : null;
}

/**
 * Parses a dropped video URL into a normalized playlist item supporting:
 * - Direct video files (.mp4, .webm, .mov, .mkv, .m4v)
 * - HLS streams (.m3u8)
 * - YouTube (watch, shorts, youtu.be, embed)
 * - VK Video / VK Clips (vk.com/video..., vkvideo.ru/video..., video_ext.php)
 * - Rutube (rutube.ru/video/..., rutube.ru/play/embed/...)
 * - Kinescope / generic direct video links
 */
export async function parseVideoLink(rawUrl, customTitle = '') {
  const cleanUrl = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;
  const id = crypto.randomBytes(6).toString('hex');

  // 1. YouTube
  if (
    host.includes('youtube.com') ||
    host === 'youtu.be' ||
    host.includes('youtube-nocookie.com')
  ) {
    let ytId = null;
    if (host === 'youtu.be') {
      ytId = pathname.split('/').filter(Boolean)[0];
    } else if (pathname.startsWith('/watch')) {
      ytId = parsed.searchParams.get('v');
    } else if (pathname.startsWith('/shorts/') || pathname.startsWith('/embed/') || pathname.startsWith('/live/')) {
      ytId = pathname.split('/').filter(Boolean)[1];
    }

    if (ytId && /^[a-zA-Z0-9_-]{6,15}$/.test(ytId)) {
      let title = customTitle || `YouTube • ${ytId}`;
      if (!customTitle) {
        try {
          const oembed = await fetch(
            `https://noembed.com/embed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${ytId}`)}`,
            { signal: AbortSignal.timeout(4000) }
          );
          if (oembed.ok) {
            const data = await oembed.json();
            if (data?.title) title = data.title;
          }
        } catch {
          // keep fallback title
        }
      }
      return {
        id,
        title,
        sourceType: 'youtube',
        videoId: ytId,
        url: cleanUrl,
        addedAt: Date.now(),
      };
    }
  }

  // 2. VK Video (vk.com / vkvideo.ru / vk.ru)
  if (host.includes('vk.com') || host.includes('vkvideo.ru') || host.includes('vk.ru')) {
    // Already an embed link?
    if (pathname.includes('video_ext.php')) {
      const embedObj = new URL(cleanUrl);
      embedObj.searchParams.set('js_api', '1');
      if (!embedObj.searchParams.get('hd')) embedObj.searchParams.set('hd', '2');
      return {
        id,
        title: customTitle || 'VK Видео',
        sourceType: 'vk',
        embedUrl: embedObj.toString(),
        url: cleanUrl,
        addedAt: Date.now(),
      };
    }

    // Extract video-OID_ID or clip-OID_ID
    const vkMatch = cleanUrl.match(/(?:video|clip)(-?\d+)_(\d+)/i);
    if (vkMatch) {
      const oid = vkMatch[1];
      const vid = vkMatch[2];
      let embedUrl = `https://vk.com/video_ext.php?oid=${oid}&id=${vid}&hd=2&js_api=1`;
      let title = customTitle || `VK Видео (${oid}_${vid})`;

      // Fetch page to discover embed hash & title
      try {
        const pageUrl = `https://vk.com/video${oid}_${vid}`;
        const resp = await fetch(pageUrl, {
          headers: {
            'User-Agent': BROWSER_UA,
            'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
          },
          signal: AbortSignal.timeout(6000),
        });
        if (resp.ok) {
          const html = await resp.text();
          const hashMatch =
            html.match(/video_ext\.php\?[^"'<>]*?[&?]hash=([a-zA-Z0-9_-]+)/i) ||
            html.match(/"embed_hash"\s*:\s*"([a-zA-Z0-9_-]+)"/i) ||
            html.match(/hash=([a-zA-Z0-9]{12,32})/i);
          if (hashMatch && hashMatch[1]) {
            embedUrl = `https://vk.com/video_ext.php?oid=${oid}&id=${vid}&hash=${hashMatch[1]}&hd=2&js_api=1`;
          }
          if (!customTitle) {
            const titleMatch = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
            if (titleMatch?.[1]) {
              title = decodeHtmlEntities(titleMatch[1]);
            }
          }
        }
      } catch {
        // Proceed with best-effort embedUrl
      }

      return {
        id,
        title,
        sourceType: 'vk',
        embedUrl,
        url: cleanUrl,
        addedAt: Date.now(),
      };
    }
  }

  // 3. Rutube
  if (host.includes('rutube.ru')) {
    const rtMatch =
      pathname.match(/\/(?:video|shorts|play\/embed)\/([a-f0-9]{20,40})/i) ||
      pathname.match(/\/video\/private\/([a-f0-9]{20,40})/i);
    if (rtMatch) {
      const rtId = rtMatch[1];
      const pKey = parsed.searchParams.get('p');
      const embedUrl = `https://rutube.ru/play/embed/${rtId}${pKey ? `?p=${encodeURIComponent(pKey)}` : ''}`;
      let title = customTitle || 'Rutube Видео';
      if (!customTitle) {
        try {
          const apiRes = await fetch(
            `https://rutube.ru/api/oembed/?url=${encodeURIComponent(cleanUrl)}&format=json`,
            { signal: AbortSignal.timeout(4000) }
          );
          if (apiRes.ok) {
            const info = await apiRes.json();
            if (info?.title) title = info.title;
          }
        } catch {
          // ignore
        }
      }
      return {
        id,
        title,
        sourceType: 'rutube',
        videoId: rtId,
        embedUrl,
        url: cleanUrl,
        addedAt: Date.now(),
      };
    }
  }

  // 4. HLS (.m3u8)
  if (/\.m3u8($|\?)/i.test(cleanUrl)) {
    return {
      id,
      title: customTitle || guessTitleFromPath(pathname, 'HLS Поток'),
      sourceType: 'hls',
      url: cleanUrl,
      addedAt: Date.now(),
    };
  }

  // 5. Direct video extensions (.mp4, .webm, .mov, .m4v, .mkv)
  if (/\.(mp4|webm|mov|m4v|mkv|ogv)($|\?)/i.test(cleanUrl)) {
    return {
      id,
      title: customTitle || guessTitleFromPath(pathname, 'Видео по ссылке'),
      sourceType: 'direct',
      url: cleanUrl,
      addedAt: Date.now(),
    };
  }

  // 6. Probe Content-Type via HEAD request in case URL is a redirect or CDN link without file extension
  try {
    const probe = await fetch(cleanUrl, {
      method: 'HEAD',
      headers: { 'User-Agent': BROWSER_UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(5000),
    });
    const ct = (probe.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('mpegurl') || ct.includes('m3u8')) {
      return {
        id,
        title: customTitle || guessTitleFromPath(pathname, 'HLS Видео'),
        sourceType: 'hls',
        url: probe.url || cleanUrl,
        addedAt: Date.now(),
      };
    }
    if (ct.startsWith('video/') || ct === 'application/octet-stream') {
      return {
        id,
        title: customTitle || guessTitleFromPath(pathname, 'Видео по ссылке'),
        sourceType: 'direct',
        url: probe.url || cleanUrl,
        addedAt: Date.now(),
      };
    }
  } catch {
    // ignore probe errors
  }

  return null;
}

function guessTitleFromPath(pathname, fallback) {
  try {
    const base = decodeURIComponent(pathname.split('/').filter(Boolean).pop() || '');
    const cleaned = base.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_-]+/g, ' ').trim();
    return cleaned || fallback;
  } catch {
    return fallback;
  }
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

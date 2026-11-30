import crypto from 'node:crypto';

/**
 * Validates Telegram Mini App initData using HMAC-SHA256 per Telegram WebApp docs.
 */
export function verifyTelegramInitData(initData, botToken) {
  if (!initData || typeof initData !== 'string') return null;

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  // If botToken is configured, strictly verify signature
  if (botToken) {
    const entries = [];
    for (const [key, value] of params.entries()) {
      if (key !== 'hash') {
        entries.push(`${key}=${value}`);
      }
    }
    entries.sort();
    const dataCheckString = entries.join('\n');

    const secretKey = crypto
      .createHmac('sha256', 'WebAppData')
      .update(botToken)
      .digest();

    const calculatedHash = crypto
      .createHmac('sha256', secretKey)
      .update(dataCheckString)
      .digest('hex');

    if (calculatedHash !== hash) {
      return null;
    }
  }

  const userRaw = params.get('user');
  if (!userRaw) return null;

  try {
    const user = JSON.parse(userRaw);
    return {
      id: Number(user.id),
      firstName: user.first_name || 'Гость',
      lastName: user.last_name || '',
      username: user.username ? String(user.username).replace(/^@/, '') : '',
      photoUrl: user.photo_url || '',
    };
  } catch {
    return null;
  }
}

/**
 * Determines whether a Telegram user is the room Administrator,
 * and auto-binds numeric adminId when adminUsername matches for the first time.
 */
export function checkAndBindAdmin(user, stateStore) {
  if (!user || !user.id) return false;
  const state = stateStore.getState();

  const envAdminId = process.env.ADMIN_ID ? Number(process.env.ADMIN_ID) : null;
  const envAdminUsername = process.env.ADMIN_USERNAME
    ? process.env.ADMIN_USERNAME.replace(/^@/, '').trim().toLowerCase()
    : null;

  if (envAdminId && user.id === envAdminId) {
    if (state.adminId !== user.id) {
      stateStore.setAdmin(user.id, user.username);
    }
    return true;
  }

  if (state.adminId && user.id === Number(state.adminId)) {
    return true;
  }

  const normalizedUsername = (user.username || '').replace(/^@/, '').trim().toLowerCase();
  if (normalizedUsername) {
    const targetUsername =
      envAdminUsername ||
      (state.adminUsername ? state.adminUsername.replace(/^@/, '').trim().toLowerCase() : null);

    if (targetUsername && normalizedUsername === targetUsername) {
      stateStore.setAdmin(user.id, user.username);
      return true;
    }
  }

  // If no admin is configured at all yet (neither env nor state), first person who claims / sends /start as setup
  if (!envAdminId && !envAdminUsername && !state.adminId && !state.adminUsername) {
    stateStore.setAdmin(user.id, user.username);
    return true;
  }

  return false;
}

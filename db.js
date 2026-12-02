const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const REDIS_KEY = 'faceit_overlay_db_v1';

function getUpstashConfig() {
  const url = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || '';
  return url && token ? { url, token } : null;
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadDb() {
  ensureDir();
  try {
    if (fs.existsSync(DB_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
      return {
        users: Array.isArray(parsed.users) ? parsed.users : [],
        codes: Array.isArray(parsed.codes) ? parsed.codes : [],
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      };
    }
  } catch (err) {
    console.error('[DB] Failed to load db.json:', err.message);
  }
  return { users: [], codes: [], sessions: {} };
}

const db = loadDb();
let remoteSyncTimer = null;

async function initRemoteDb() {
  const upstash = getUpstashConfig();
  if (!upstash) {
    console.log('[DB] Upstash Redis not configured — using local data/db.json');
    return;
  }
  try {
    const res = await fetch(`${upstash.url}/get/${REDIS_KEY}`, {
      headers: { Authorization: `Bearer ${upstash.token}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data && data.result) {
      const parsed = JSON.parse(data.result);
      db.users = Array.isArray(parsed.users) ? parsed.users : [];
      db.codes = Array.isArray(parsed.codes) ? parsed.codes : [];
      db.sessions = parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {};
      console.log(`[DB] Loaded ${db.users.length} users from Upstash Redis.`);
    } else {
      console.log('[DB] Upstash Redis connected (empty database).');
    }
  } catch (err) {
    console.error('[DB] Failed to load from Upstash Redis:', err.message);
  }
}

async function pushRemoteDb() {
  const upstash = getUpstashConfig();
  if (!upstash) return;
  try {
    const res = await fetch(upstash.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${upstash.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['SET', REDIS_KEY, JSON.stringify(db)]),
    });
    if (!res.ok) {
      console.error('[DB] Upstash save failed:', res.status);
    }
  } catch (err) {
    console.error('[DB] Upstash save error:', err.message);
  }
}

function saveDb() {
  ensureDir();
  const tmp = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DB_PATH);

  if (getUpstashConfig()) {
    clearTimeout(remoteSyncTimer);
    remoteSyncTimer = setTimeout(() => {
      pushRemoteDb();
    }, 250);
  }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, originalHex] = String(stored || '').split(':');
  if (!salt || !originalHex) return false;
  const candidate = crypto.scryptSync(String(password), salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (candidate.length !== original.length) return false;
  return crypto.timingSafeEqual(candidate, original);
}

function generateId(prefix = '') {
  return `${prefix}${crypto.randomBytes(12).toString('hex')}`;
}

function generateAccessCode() {
  const part = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `FC-${part()}-${part()}-${part()}`;
}

function defaultCustomOverlay(name = 'Основной оверлей') {
  return {
    id: generateId('ovl_'),
    name,
    design: 'clean_white', // 'clean_white' | 'dark_pill' | 'slate_pro' | 'minimal_bar'
    density: 'detailed',   // 'detailed' | 'compact'
    font: 'chakra',        // 'chakra' | 'rajdhani' | 'oxanium' | 'barlow' | 'teko'
    position: 'top-left',
    transparentBg: false,
    stats: {
      adr: true,
      avg: true,
      kd: true,
      kr: true,
      hs: true,
      wl: true,
    },
    showCountry: true,
    showRegion: true,
  };
}

function createUser({ username, password, faceitNickname }) {
  const cleanUser = String(username || '').trim().toLowerCase();
  if (!cleanUser || cleanUser.length < 3) {
    throw new Error('Логин должен быть минимум 3 символа');
  }
  if (!password || String(password).length < 4) {
    throw new Error('Пароль должен быть минимум 4 символа');
  }
  if (db.users.some((u) => u.username === cleanUser)) {
    throw new Error('Такой логин уже занят');
  }

  const user = {
    id: generateId('usr_'),
    username: cleanUser,
    passwordHash: hashPassword(password),
    faceitNickname: String(faceitNickname || '').trim(),
    theme: 'obsidian',
    widgets: {
      postMatch: true,
      matchRoster: true,
    },
    customOverlays: [defaultCustomOverlay('Основной оверлей')],
    overlayKey: generateId('ov_'),
    linkToken: generateId('tg_'),
    telegramId: null,
    telegramUsername: null,
    telegramVerified: false,
    pendingLinkTelegramId: null,
    subscription: {
      status: 'pending', // 'pending' | 'active' | 'revoked'
      plan: null, // '7d' | '30d' | 'lifetime'
      expiresAt: null,
    },
    faceitState: {
      playerId: null,
      lastMatchId: null,
      lastElo: null,
    },
    createdAt: Date.now(),
  };

  db.users.push(user);
  saveDb();
  return user;
}

function authenticateUser(username, password) {
  const cleanUser = String(username || '').trim().toLowerCase();
  const user = db.users.find((u) => u.username === cleanUser);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return null;
  }
  return user;
}

function createSession(userId) {
  const token = generateId('sess_');
  db.sessions[token] = { userId, createdAt: Date.now() };
  saveDb();
  return token;
}

function getUserBySession(token) {
  if (!token) return null;
  const sess = db.sessions[token];
  if (!sess) return null;
  return db.users.find((u) => u.id === sess.userId) || null;
}

function deleteSession(token) {
  if (token && db.sessions[token]) {
    delete db.sessions[token];
    saveDb();
  }
}

function getUserById(id) {
  return db.users.find((u) => u.id === id) || null;
}

function getUserByOverlayKey(key) {
  return db.users.find((u) => u.overlayKey === key) || null;
}

function getUserByLinkToken(token) {
  return db.users.find((u) => u.linkToken === token) || null;
}

function getUserByTelegramId(telegramId) {
  if (!telegramId) return null;
  return db.users.find((u) => String(u.telegramId) === String(telegramId)) || null;
}

function isSubscriptionActive(user) {
  if (!user || !user.subscription) return false;
  if (user.subscription.status !== 'active') return false;
  if (user.subscription.expiresAt && Date.now() > user.subscription.expiresAt) {
    user.subscription.status = 'revoked';
    saveDb();
    return false;
  }
  return true;
}

function grantSubscription(user, durationDays, planLabel) {
  const now = Date.now();
  const base =
    user.subscription.status === 'active' &&
    user.subscription.expiresAt &&
    user.subscription.expiresAt > now
      ? user.subscription.expiresAt
      : now;

  user.subscription = {
    status: 'active',
    plan: planLabel || (durationDays ? `${durationDays}d` : 'lifetime'),
    expiresAt: durationDays ? base + durationDays * 86400 * 1000 : null,
  };
  saveDb();
  return user.subscription;
}

function revokeSubscription(user) {
  user.subscription = {
    status: 'revoked',
    plan: null,
    expiresAt: null,
  };
  saveDb();
}

function resetOverlayKey(user) {
  user.overlayKey = generateId('ov_');
  saveDb();
  return user.overlayKey;
}

function createCode(durationDays, createdBy = 'admin') {
  const codeObj = {
    code: generateAccessCode(),
    durationDays: durationDays ? Number(durationDays) : null, // null = lifetime
    createdAt: Date.now(),
    createdBy,
    usedBy: null,
    usedAt: null,
  };
  db.codes.push(codeObj);
  saveDb();
  return codeObj;
}

function redeemCode(user, rawCode) {
  const clean = String(rawCode || '').trim().toUpperCase();
  const entry = db.codes.find((c) => c.code === clean && !c.usedBy);
  if (!entry) {
    throw new Error('Код не найден или уже использован');
  }
  entry.usedBy = user.id;
  entry.usedAt = Date.now();
  const label = entry.durationDays ? `${entry.durationDays}d` : 'lifetime';
  grantSubscription(user, entry.durationDays, label);
  saveDb();
  return entry;
}

function deleteCode(codeStr) {
  const idx = db.codes.findIndex((c) => c.code === codeStr);
  if (idx !== -1) {
    db.codes.splice(idx, 1);
    saveDb();
    return true;
  }
  return false;
}

function ensureUserOverlays(user) {
  if (!Array.isArray(user.customOverlays)) {
    user.customOverlays = [defaultCustomOverlay('Основной оверлей')];
    saveDb();
  }
  return user.customOverlays;
}

function sanitizeUser(user) {
  const active = isSubscriptionActive(user);
  const customOverlays = ensureUserOverlays(user);
  return {
    id: user.id,
    username: user.username,
    faceitNickname: user.faceitNickname,
    theme: user.theme || 'obsidian',
    widgets: {
      postMatch: true,
      matchRoster: true,
      ...(user.widgets || {}),
    },
    customOverlays,
    overlayKey: user.overlayKey,
    linkToken: user.linkToken,
    telegramVerified: Boolean(user.telegramVerified),
    telegramUsername: user.telegramUsername,
    subscription: {
      ...user.subscription,
      active,
    },
    lastElo: user.faceitState?.lastElo ?? null,
  };
}

module.exports = {
  db,
  initRemoteDb,
  saveDb,
  createUser,
  authenticateUser,
  createSession,
  getUserBySession,
  deleteSession,
  getUserById,
  getUserByOverlayKey,
  getUserByLinkToken,
  getUserByTelegramId,
  isSubscriptionActive,
  grantSubscription,
  revokeSubscription,
  resetOverlayKey,
  createCode,
  redeemCode,
  deleteCode,
  defaultCustomOverlay,
  ensureUserOverlays,
  sanitizeUser,
};

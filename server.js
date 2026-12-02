const http = require('http');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { startTelegramBot } = require('./telegram-bot');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const CONFIG_PATH = path.join(ROOT_DIR, 'config.json');
const STATE_PATH = path.join(ROOT_DIR, 'state.json');

const FACEIT_API_BASE = 'https://open.faceit.com/data/v4';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function loadConfig() {
  let fileCfg = {};
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    fileCfg = JSON.parse(raw);
  } catch (err) {
    console.error('[Config] Failed to read config.json:', err.message);
  }
  return {
    faceitApiKey: '',
    faceitNickname: '',
    port: 3000,
    pollIntervalSec: 20,
    displayDurationSec: 15,
    gsiEnabled: true,
    theme: 'obsidian',
    telegramBotToken: '',
    telegramBotUsername: '',
    telegramAdminId: '',
    publicBaseUrl: '',
    ...fileCfg,
    ...(process.env.FACEIT_API_KEY ? { faceitApiKey: process.env.FACEIT_API_KEY } : {}),
    ...(process.env.FACEIT_NICKNAME ? { faceitNickname: process.env.FACEIT_NICKNAME } : {}),
    ...(process.env.PORT ? { port: Number(process.env.PORT) } : {}),
    ...(process.env.OVERLAY_THEME ? { theme: process.env.OVERLAY_THEME } : {}),
    ...(process.env.TG_BOT_TOKEN ? { telegramBotToken: process.env.TG_BOT_TOKEN } : {}),
    ...(process.env.TG_BOT_USERNAME ? { telegramBotUsername: process.env.TG_BOT_USERNAME } : {}),
    ...(process.env.TG_ADMIN_ID ? { telegramAdminId: process.env.TG_ADMIN_ID } : {}),
    ...(process.env.PUBLIC_BASE_URL ? { publicBaseUrl: process.env.PUBLIC_BASE_URL } : {}),
  };
}

function defaultWidgets() {
  return {
    postMatch: true,
    liveWidget: false,
    liveStyle: 'dark_card',
    livePosition: 'top-left',
    matchRoster: true,
  };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
      return {
        playerId: null,
        lastMatchId: null,
        lastOngoingMatchId: null,
        lastElo: null,
        widgets: { ...defaultWidgets(), ...(parsed.widgets || {}) },
        sessionWins: parsed.sessionWins || 0,
        sessionLosses: parsed.sessionLosses || 0,
        sessionDelta: parsed.sessionDelta || 0,
        recentResults: Array.isArray(parsed.recentResults) ? parsed.recentResults : [],
        ...parsed,
      };
    }
  } catch (err) {
    console.warn('[State] Could not parse state.json, starting fresh:', err.message);
  }
  return {
    playerId: null,
    lastMatchId: null,
    lastOngoingMatchId: null,
    lastElo: null,
    widgets: defaultWidgets(),
    sessionWins: 0,
    sessionLosses: 0,
    sessionDelta: 0,
    recentResults: [],
  };
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.error('[State] Failed to save state.json:', err.message);
  }
}

const config = loadConfig();
const state = loadState();
const sseClients = new Set();

let lastGsiPhase = null;
let gsiCheckTimers = [];
let isCheckingMatch = false;

function broadcast(eventName, payload, targetKey = null) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    if (targetKey !== null && client.key !== targetKey) continue;
    if (targetKey === null && client.key !== null) continue;
    try {
      client.res.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

function getBaseUrl(req) {
  if (config.publicBaseUrl) return config.publicBaseUrl.replace(/\/+$/, '');
  if (req && req.headers?.host) {
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return `${proto}://${req.headers.host}`;
  }
  return `http://127.0.0.1:${config.port}`;
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

function getEmptyLiveStats(nickname) {
  return {
    nickname: nickname || 'Player',
    unranked: false,
    level: 0,
    elo: null,
    sessionDelta: 0,
    wins: 0,
    losses: 0,
    recent: [],
    recentWL: [],
    countryCode: '',
    region: 'EU',
    regionRank: null,
    countryRank: null,
    kd: '—',
    kr: '—',
    adr: '—',
    avgKills: '—',
    hsPercent: '—',
    winRate: '—',
  };
}

async function fetchRealLiveStats(nickname, sessionObj = {}) {
  const base = getEmptyLiveStats(nickname);
  base.wins = sessionObj.sessionWins || 0;
  base.losses = sessionObj.sessionLosses || 0;
  base.sessionDelta = sessionObj.sessionDelta || 0;
  base.recent = Array.isArray(sessionObj.recentResults) ? sessionObj.recentResults : [];

  if (!config.faceitApiKey || !nickname) return base;

  try {
    const player = await faceitFetch(
      `/players?nickname=${encodeURIComponent(nickname)}`
    );
    const cs2 = player.games?.cs2;
    base.nickname = player.nickname || nickname;
    base.countryCode = String(player.country || '').toLowerCase();
    base.region = String(cs2?.region || 'EU').toUpperCase();

    if (!cs2 || !cs2.skill_level || Number(cs2.skill_level) <= 0) {
      base.unranked = true;
      base.level = 0;
      base.elo = null;
    } else {
      base.unranked = false;
      base.level = Number(cs2.skill_level);
      base.elo = Number(cs2.faceit_elo) || 0;
    }

    if (player.player_id) {
      const [statsRes, regRes, ctryRes] = await Promise.allSettled([
        faceitFetch(`/players/${player.player_id}/stats/cs2`),
        faceitFetch(`/rankings/games/cs2/regions/${encodeURIComponent(base.region)}/players/${player.player_id}?limit=1`),
        base.countryCode
          ? faceitFetch(`/rankings/games/cs2/regions/${encodeURIComponent(base.region)}/players/${player.player_id}?country=${encodeURIComponent(base.countryCode)}&limit=1`)
          : Promise.resolve(null),
      ]);

      if (statsRes.status === 'fulfilled' && statsRes.value) {
        const lt = statsRes.value.lifetime || {};
        if (lt['Average K/D Ratio']) base.kd = String(lt['Average K/D Ratio']);
        if (lt['Average K/R Ratio']) base.kr = String(lt['Average K/R Ratio']);
        if (lt['Average Headshots %']) base.hsPercent = `${lt['Average Headshots %']}%`;
        if (lt['Win Rate %']) base.winRate = `${lt['Win Rate %']}%`;
        if (lt['ADR']) base.adr = String(lt['ADR']);
        if (lt['Average Kills']) base.avgKills = String(lt['Average Kills']);
        if (Array.isArray(lt['Recent Results'])) {
          base.recentWL = lt['Recent Results'].slice(0, 5).map((r) => (String(r) === '1' ? 'W' : 'L'));
        }

        // Compute AVG / KR / ADR from map segments if lifetime omits them
        const segs = Array.isArray(statsRes.value.segments) ? statsRes.value.segments : [];
        if (segs.length && (base.avgKills === '—' || base.kr === '—' || base.adr === '—')) {
          let totalM = 0;
          let sumKills = 0;
          let sumKr = 0;
          let sumAdr = 0;
          for (const seg of segs) {
            const st = seg.stats || {};
            const m = Number(st.Matches || 0);
            if (!m) continue;
            totalM += m;
            if (st['Average Kills']) sumKills += Number(st['Average Kills']) * m;
            if (st['Average K/R Ratio']) sumKr += Number(st['Average K/R Ratio']) * m;
            if (st.ADR) sumAdr += Number(st.ADR) * m;
          }
          if (totalM > 0) {
            if (base.avgKills === '—' && sumKills > 0) base.avgKills = String(Math.round(sumKills / totalM));
            if (base.kr === '—' && sumKr > 0) base.kr = (sumKr / totalM).toFixed(2);
            if (base.adr === '—' && sumAdr > 0) base.adr = (sumAdr / totalM).toFixed(1);
          }
        }
      }

      if (regRes.status === 'fulfilled' && regRes.value?.position) {
        base.regionRank = Number(regRes.value.position);
      }
      if (ctryRes.status === 'fulfilled' && ctryRes.value?.position) {
        base.countryRank = Number(ctryRes.value.position);
      }
    }
  } catch (err) {
    console.warn(`[FACEIT] fetchRealLiveStats(${nickname}):`, err.message);
  }
  return base;
}

async function fetchOngoingRoster(playerId) {
  try {
    const res = await fetch(
      `https://api.faceit.com/match/v2/match?entityId=${encodeURIComponent(playerId)}&entityType=player`
    );
    if (!res.ok) return null;
    const json = await res.json();
    const matches = Array.isArray(json.payload) ? json.payload : [];
    const active = matches.find((m) =>
      ['ONGOING', 'READY', 'VOTING', 'CONFIGURING'].includes(m.state)
    );
    if (!active || !active.teams) return null;

    const f1 = active.teams.faction1 || {};
    const f2 = active.teams.faction2 || {};
    const mapTeam = (faction) =>
      (faction.roster || []).map((p) => ({
        nickname: p.nickname,
        level: Number(p.gameSkillLevel || p.skillLevel || 1),
        elo: Number(p.elo || 0),
        isSelf: p.id === playerId,
      }));

    const t1 = mapTeam(f1);
    const t2 = mapTeam(f2);
    const inF1 = t1.some((p) => p.isSelf);
    return {
      matchId: active.id,
      map: active.voting?.map?.pick?.[0] || 'CS2 Match',
      allyTeamName: inF1 ? f1.name || 'Your Team' : f2.name || 'Your Team',
      enemyTeamName: inF1 ? f2.name || 'Enemy Team' : f1.name || 'Enemy Team',
      allies: inF1 ? t1 : t2,
      enemies: inF1 ? t2 : t1,
    };
  } catch {
    return null;
  }
}

function getSampleRoster(nickname) {
  return {
    matchId: `roster-test-${Date.now()}`,
    map: 'de_mirage',
    allyTeamName: `team_${nickname || 'Player'}`,
    enemyTeamName: 'team_opponent',
    displayDurationSec: 15,
    allies: [
      { nickname: nickname || 'You', level: 10, elo: 2145, isSelf: true },
      { nickname: 'm0NESY', level: 10, elo: 3420, isSelf: false },
      { nickname: 'b1t', level: 10, elo: 2890, isSelf: false },
      { nickname: 's1ren', level: 9, elo: 1940, isSelf: false },
      { nickname: 'magixx', level: 8, elo: 1680, isSelf: false },
    ],
    enemies: [
      { nickname: 'ZywOo', level: 10, elo: 3510, isSelf: false },
      { nickname: 'ropz', level: 10, elo: 2980, isSelf: false },
      { nickname: 'flameZ', level: 10, elo: 2410, isSelf: false },
      { nickname: 'apEX', level: 9, elo: 1875, isSelf: false },
      { nickname: 'mezii', level: 8, elo: 1710, isSelf: false },
    ],
  };
}

async function checkUserMatch(user) {
  if (!config.faceitApiKey || !user.faceitNickname || !db.isSubscriptionActive(user)) return;
  try {
    if (!user.faceitState.playerId || user.faceitState.lastElo === null) {
      const player = await faceitFetch(
        `/players?nickname=${encodeURIComponent(user.faceitNickname)}`
      );
      const cs2 = player.games?.cs2;
      if (!cs2) return;
      user.faceitState.playerId = player.player_id;
      user.faceitState.lastElo = Number(cs2.faceit_elo) || 0;
      const history = await faceitFetch(
        `/players/${user.faceitState.playerId}/history?game=cs2&limit=1`
      );
      user.faceitState.lastMatchId = history.items?.[0]?.match_id || null;
      db.saveDb();
      return;
    }

    const history = await faceitFetch(
      `/players/${user.faceitState.playerId}/history?game=cs2&limit=1`
    );
    const latestMatch = history.items?.[0];
    if (!latestMatch || latestMatch.match_id === user.faceitState.lastMatchId) return;

    await new Promise((r) => setTimeout(r, 2000));
    const [player, matchStats] = await Promise.all([
      faceitFetch(`/players/${user.faceitState.playerId}`),
      faceitFetch(`/matches/${latestMatch.match_id}/stats`),
    ]);
    const stats = extractPlayerMatchStats(matchStats, user.faceitState.playerId);
    if (!stats) return;

    const newElo = Number(player.games?.cs2?.faceit_elo ?? user.faceitState.lastElo ?? 0);
    const oldElo = user.faceitState.lastElo ?? newElo;
    const eloDelta = newElo - oldElo;
    user.faceitState.lastMatchId = latestMatch.match_id;
    user.faceitState.lastElo = newElo;
    user.faceitState.sessionWins = (user.faceitState.sessionWins || 0) + (stats.win ? 1 : 0);
    user.faceitState.sessionLosses = (user.faceitState.sessionLosses || 0) + (stats.win ? 0 : 1);
    user.faceitState.sessionDelta = (user.faceitState.sessionDelta || 0) + eloDelta;
    user.faceitState.recentResults = [
      { win: stats.win, delta: eloDelta },
      ...(user.faceitState.recentResults || []),
    ].slice(0, 5);
    db.saveDb();

    broadcast(
      'match_result',
      {
        matchId: latestMatch.match_id,
        nickname: player.nickname || user.faceitNickname,
        oldElo,
        newElo,
        eloDelta,
        displayDurationSec: config.displayDurationSec,
        ...stats,
      },
      user.overlayKey
    );

    const updatedLive = await fetchRealLiveStats(user.faceitNickname, user.faceitState);
    broadcast('live_stats', updatedLive, user.overlayKey);
  } catch (err) {
    console.error(`[UserPoll:${user.username}]`, err.message);
  }
}

async function faceitFetch(endpoint) {
  const res = await fetch(`${FACEIT_API_BASE}${endpoint}`, {
    headers: {
      Authorization: `Bearer ${config.faceitApiKey}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`FACEIT API ${res.status} on ${endpoint}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function ensurePlayer() {
  if (state.playerId && state.lastElo !== null) {
    return;
  }
  const player = await faceitFetch(
    `/players?nickname=${encodeURIComponent(config.faceitNickname)}`
  );
  const cs2 = player.games?.cs2;
  if (!cs2) {
    throw new Error(`CS2 profile not found for FACEIT user "${config.faceitNickname}"`);
  }
  state.playerId = player.player_id;
  if (state.lastElo === null) {
    state.lastElo = Number(cs2.faceit_elo) || 0;
  }
  if (!state.lastMatchId) {
    const history = await faceitFetch(
      `/players/${state.playerId}/history?game=cs2&limit=1`
    );
    state.lastMatchId = history.items?.[0]?.match_id || null;
  }
  saveState(state);
  console.log(
    `[FACEIT] Initialized ${config.faceitNickname} (ELO: ${state.lastElo}, lastMatch: ${state.lastMatchId || 'none'})`
  );
}

function extractPlayerMatchStats(matchStats, playerId) {
  const round = matchStats.rounds?.[0];
  if (!round) return null;

  const mapName = round.round_stats?.Map || 'Unknown';
  const score = round.round_stats?.Score || '';

  for (const team of round.teams || []) {
    const playerEntry = (team.players || []).find((p) => p.player_id === playerId);
    if (playerEntry) {
      const ps = playerEntry.player_stats || {};
      const win = team.team_stats?.['Team Win'] === '1';
      return {
        map: mapName,
        score,
        win,
        kills: Number(ps.Kills ?? 0),
        deaths: Number(ps.Deaths ?? 0),
        assists: Number(ps.Assists ?? 0),
        kd: ps['K/D Ratio'] ?? '0.00',
        hsPercent: Number(ps['Headshots %'] ?? 0),
        adr: Number(ps.ADR ?? 0),
      };
    }
  }
  return null;
}

function clearGsiTimers() {
  for (const t of gsiCheckTimers) clearTimeout(t);
  gsiCheckTimers = [];
}

async function checkForNewMatch(reason = 'poll') {
  if (!config.faceitApiKey || !config.faceitNickname) return false;
  if (isCheckingMatch) return false;

  isCheckingMatch = true;
  try {
    await ensurePlayer();

    const history = await faceitFetch(
      `/players/${state.playerId}/history?game=cs2&limit=1`
    );
    const latestMatch = history.items?.[0];
    if (!latestMatch || latestMatch.match_id === state.lastMatchId) {
      return false;
    }

    // Wait briefly so FACEIT finishes updating ELO after match history appears
    await new Promise((r) => setTimeout(r, 2500));

    const [player, matchStats] = await Promise.all([
      faceitFetch(`/players/${state.playerId}`),
      faceitFetch(`/matches/${latestMatch.match_id}/stats`),
    ]);

    const newElo = Number(player.games?.cs2?.faceit_elo ?? state.lastElo);
    const oldElo = state.lastElo ?? newElo;
    const eloDelta = newElo - oldElo;
    const stats = extractPlayerMatchStats(matchStats, state.playerId);

    if (!stats) {
      console.warn(`[FACEIT] Stats not ready yet for match ${latestMatch.match_id}`);
      return false;
    }

    state.lastMatchId = latestMatch.match_id;
    state.lastElo = newElo;
    saveState(state);
    clearGsiTimers();

    const payload = {
      matchId: latestMatch.match_id,
      nickname: player.nickname || config.faceitNickname,
      oldElo,
      newElo,
      eloDelta,
      displayDurationSec: config.displayDurationSec,
      ...stats,
    };

    console.log(
      `[FACEIT] (${reason}) Match finished: ${payload.map} (${payload.win ? 'WIN' : 'LOSS'} ${payload.score}) | ELO: ${oldElo} -> ${newElo} (${eloDelta >= 0 ? '+' : ''}${eloDelta})`
    );
    broadcast('match_result', payload);
    return true;
  } catch (err) {
    console.error(`[FACEIT] Check failed (${reason}):`, err.message);
    return false;
  } finally {
    isCheckingMatch = false;
  }
}

function scheduleGsiChecks() {
  clearGsiTimers();
  const delaysMs = [4000, 10000, 18000, 30000, 45000];
  for (const delay of delaysMs) {
    const timer = setTimeout(() => {
      checkForNewMatch(`gsi+${delay / 1000}s`);
    }, delay);
    gsiCheckTimers.push(timer);
  }
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, reqUrl) {
  let cleanPath = reqUrl.pathname;
  if (cleanPath === '/') {
    cleanPath = reqUrl.searchParams.has('key') ? '/index.html' : '/app.html';
  } else if (cleanPath === '/overlay' || cleanPath === '/overlay.html') {
    cleanPath = '/index.html';
  }
  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500);
      res.end(err.code === 'ENOENT' ? 'Not found' : 'Internal error');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if ((req.method === 'GET' || req.method === 'HEAD') && reqUrl.pathname === '/healthz') {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end();
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'GET' && reqUrl.pathname === '/events') {
    const key = reqUrl.searchParams.get('key') || null;
    if (key) {
      const user = db.getUserByOverlayKey(key);
      if (!user || !db.isSubscriptionActive(user)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"Subscription inactive or invalid key"}');
        return;
      }
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');
    const client = { res, key };
    sseClients.add(client);

    // Immediately sync widget toggles and real live stats to the connected overlay
    const initWidgets = key
      ? { ...defaultWidgets(), ...(db.getUserByOverlayKey(key)?.widgets || {}) }
      : state.widgets || defaultWidgets();
    const initUser = key ? db.getUserByOverlayKey(key) : null;
    const initNick = initUser ? initUser.faceitNickname || initUser.username : config.faceitNickname;

    res.write(`event: widgets_config\ndata: ${JSON.stringify(initWidgets)}\n\n`);
    if (initUser) {
      res.write(`event: custom_overlays\ndata: ${JSON.stringify(db.ensureUserOverlays(initUser))}\n\n`);
    }
    res.write(`event: live_stats\ndata: ${JSON.stringify(getEmptyLiveStats(initNick))}\n\n`);

    fetchRealLiveStats(initNick, initUser ? initUser.faceitState : state).then((realStats) => {
      if (sseClients.has(client)) {
        try {
          res.write(`event: live_stats\ndata: ${JSON.stringify(realStats)}\n\n`);
        } catch {}
      }
    });

    req.on('close', () => sseClients.delete(client));
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/gsi') {
    try {
      const body = await readJsonBody(req);
      const phase = body?.map?.phase || null;
      if (config.gsiEnabled && phase === 'gameover' && lastGsiPhase !== 'gameover') {
        console.log('[GSI] Match gameover detected, scheduling FACEIT check...');
        scheduleGsiChecks();
      }
      lastGsiPhase = phase;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/test') {
    try {
      const body = await readJsonBody(req);
      const payload = {
        matchId: `test-${Date.now()}`,
        nickname: config.faceitNickname || 'Player',
        oldElo: 1742,
        newElo: 1768,
        eloDelta: 26,
        map: 'de_mirage',
        score: '13 : 9',
        win: true,
        kills: 24,
        deaths: 14,
        assists: 6,
        kd: '1.71',
        hsPercent: 54,
        adr: 98.4,
        displayDurationSec: config.displayDurationSec,
        ...body,
      };
      broadcast('match_result', payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, clients: sseClients.size }));
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/hide') {
    broadcast('hide', {});
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/widgets') {
    try {
      const body = await readJsonBody(req);
      state.widgets = { ...defaultWidgets(), ...(state.widgets || {}), ...body };
      saveState(state);
      broadcast('widgets_config', state.widgets);
      sendJson(res, 200, { ok: true, widgets: state.widgets });
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad Request' });
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/test-roster') {
    const payload = getSampleRoster(config.faceitNickname);
    broadcast('match_roster', payload);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/player') {
    try {
      const body = await readJsonBody(req);
      const nickname = String(body.nickname || '').trim();
      const apiKey = body.apiKey !== undefined ? String(body.apiKey).trim() : null;

      if (!nickname) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Укажи никнейм FACEIT' }));
        return;
      }

      config.faceitNickname = nickname;
      if (apiKey) config.faceitApiKey = apiKey;
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');

      state.playerId = null;
      state.lastMatchId = null;
      state.lastElo = null;
      saveState(state);

      if (!config.faceitApiKey) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            error: 'Ник сохранён, но в config.json (или в поле API Key) не указан FACEIT API Key',
          })
        );
        return;
      }

      await ensurePlayer();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          nickname: config.faceitNickname,
          lastElo: state.lastElo,
          lastMatchId: state.lastMatchId,
        })
      );
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/check-latest') {
    try {
      if (!config.faceitApiKey || !config.faceitNickname) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Сначала укажи никнейм и FACEIT API Key' }));
        return;
      }
      await ensurePlayer();
      const history = await faceitFetch(
        `/players/${state.playerId}/history?game=cs2&limit=1`
      );
      const latestMatch = history.items?.[0];
      if (!latestMatch) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'У игрока нет завершённых матчей CS2' }));
        return;
      }

      const [player, matchStats] = await Promise.all([
        faceitFetch(`/players/${state.playerId}`),
        faceitFetch(`/matches/${latestMatch.match_id}/stats`),
      ]);
      const stats = extractPlayerMatchStats(matchStats, state.playerId);
      if (!stats) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Статистика последнего матча недоступна' }));
        return;
      }

      const newElo = Number(player.games?.cs2?.faceit_elo ?? state.lastElo ?? 1000);
      const approxDelta = stats.win ? 25 : -25;
      const oldElo = newElo - approxDelta;

      const payload = {
        matchId: latestMatch.match_id,
        nickname: player.nickname || config.faceitNickname,
        oldElo,
        newElo,
        eloDelta: approxDelta,
        displayDurationSec: config.displayDurationSec,
        ...stats,
      };
      broadcast('match_result', payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, payload }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/auth/register') {
    try {
      const body = await readJsonBody(req);
      const user = db.createUser(body);
      const sessToken = db.createSession(user.id);
      sendJson(
        res,
        200,
        { ok: true, user: db.sanitizeUser(user) },
        { 'Set-Cookie': `fc_session=${sessToken}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000` }
      );
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/auth/login') {
    try {
      const body = await readJsonBody(req);
      const user = db.authenticateUser(body.username, body.password);
      if (!user) {
        sendJson(res, 401, { ok: false, error: 'Неверный логин или пароль' });
        return;
      }
      const sessToken = db.createSession(user.id);
      sendJson(
        res,
        200,
        { ok: true, user: db.sanitizeUser(user) },
        { 'Set-Cookie': `fc_session=${sessToken}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000` }
      );
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/auth/logout') {
    const cookies = parseCookies(req);
    db.deleteSession(cookies.fc_session);
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'fc_session=; HttpOnly; Path=/; Max-Age=0' });
    return;
  }

  if (req.method === 'GET' && reqUrl.pathname === '/api/me') {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    sendJson(res, 200, {
      ok: true,
      user: user ? db.sanitizeUser(user) : null,
      botUsername: config.telegramBotUsername || null,
      baseUrl: getBaseUrl(req),
    });
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/me/settings') {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      if (body.faceitNickname !== undefined) {
        const nick = String(body.faceitNickname).trim();
        if (nick !== user.faceitNickname) {
          user.faceitNickname = nick;
          user.faceitState = { playerId: null, lastMatchId: null, lastElo: null };
        }
      }
      if (body.theme && ['obsidian', 'monochrome', 'steel'].includes(body.theme)) {
        user.theme = body.theme;
      }
      db.saveDb();
      if (user.faceitNickname) {
        fetchRealLiveStats(user.faceitNickname, user.faceitState).then((realStats) => {
          broadcast('live_stats', realStats, user.overlayKey);
        });
      }
      sendJson(res, 200, { ok: true, user: db.sanitizeUser(user) });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/me/redeem') {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      db.redeemCode(user, body.code);
      sendJson(res, 200, { ok: true, user: db.sanitizeUser(user) });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/me/test') {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    if (!db.isSubscriptionActive(user)) {
      sendJson(res, 403, { ok: false, error: 'Подписка не активна' });
      return;
    }
    broadcast(
      'match_result',
      {
        matchId: `user-test-${Date.now()}`,
        nickname: user.faceitNickname || user.username,
        oldElo: 1986,
        newElo: 2012,
        eloDelta: 26,
        map: 'de_mirage',
        score: '13 : 9',
        win: true,
        kills: 24,
        deaths: 14,
        assists: 6,
        kd: '1.71',
        hsPercent: 54,
        adr: 98.4,
        displayDurationSec: config.displayDurationSec,
      },
      user.overlayKey
    );
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/me/widgets') {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      user.widgets = { ...defaultWidgets(), ...(user.widgets || {}), ...body };
      db.saveDb();
      broadcast('widgets_config', user.widgets, user.overlayKey);
      sendJson(res, 200, { ok: true, widgets: user.widgets });
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad Request' });
    }
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/me/test-roster') {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    if (!db.isSubscriptionActive(user)) {
      sendJson(res, 403, { ok: false, error: 'Подписка не активна' });
      return;
    }
    broadcast('match_roster', getSampleRoster(user.faceitNickname || user.username), user.overlayKey);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/me/reset-key') {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    const oldKey = user.overlayKey;
    db.resetOverlayKey(user);
    for (const client of sseClients) {
      if (client.key === oldKey) {
        try {
          client.res.end();
        } catch {}
        sseClients.delete(client);
      }
    }
    sendJson(res, 200, { ok: true, user: db.sanitizeUser(user) });
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/me/overlays') {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const list = db.ensureUserOverlays(user);
      const item = db.defaultCustomOverlay(String(body.name || `Оверлей ${list.length + 1}`).trim() || 'Мой оверлей');
      if (body.design) item.design = body.design;
      if (body.density) item.density = body.density;
      list.push(item);
      db.saveDb();
      broadcast('custom_overlays', list, user.overlayKey);
      sendJson(res, 200, { ok: true, overlay: item, customOverlays: list });
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad Request' });
    }
    return;
  }

  if (req.method === 'PUT' && reqUrl.pathname.startsWith('/api/me/overlays/')) {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    const id = reqUrl.pathname.slice('/api/me/overlays/'.length);
    const list = db.ensureUserOverlays(user);
    const target = list.find((o) => o.id === id);
    if (!target) {
      sendJson(res, 404, { ok: false, error: 'Оверлей не найден' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      if (body.name !== undefined) target.name = String(body.name).trim() || target.name;
      if (body.design !== undefined) target.design = body.design;
      if (body.density !== undefined) target.density = body.density;
      if (body.font !== undefined) target.font = body.font;
      if (body.position !== undefined) target.position = body.position;
      if (body.transparentBg !== undefined) target.transparentBg = Boolean(body.transparentBg);
      if (body.showCountry !== undefined) target.showCountry = Boolean(body.showCountry);
      if (body.showRegion !== undefined) target.showRegion = Boolean(body.showRegion);
      if (body.stats && typeof body.stats === 'object') {
        target.stats = { ...target.stats, ...body.stats };
      }
      db.saveDb();
      broadcast('custom_overlays', list, user.overlayKey);
      sendJson(res, 200, { ok: true, overlay: target, customOverlays: list });
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad Request' });
    }
    return;
  }

  if (req.method === 'DELETE' && reqUrl.pathname.startsWith('/api/me/overlays/')) {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    const id = reqUrl.pathname.slice('/api/me/overlays/'.length);
    const list = db.ensureUserOverlays(user);
    const idx = list.findIndex((o) => o.id === id);
    if (idx !== -1) {
      list.splice(idx, 1);
      db.saveDb();
      broadcast('custom_overlays', list, user.overlayKey);
    }
    sendJson(res, 200, { ok: true, customOverlays: list });
    return;
  }

  if (req.method === 'POST' && reqUrl.pathname === '/api/me/test-scroll') {
    const cookies = parseCookies(req);
    const user = db.getUserBySession(cookies.fc_session);
    if (!user) {
      sendJson(res, 401, { ok: false, error: 'Требуется вход' });
      return;
    }
    if (!db.isSubscriptionActive(user)) {
      sendJson(res, 403, { ok: false, error: 'Подписка не активна' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const delta = Number(body.delta ?? 25);
      const baseStats = await fetchRealLiveStats(user.faceitNickname || user.username, user.faceitState);
      const baseElo = Number(baseStats.elo || 2796);
      const newElo = Math.max(100, baseElo + delta);
      user.faceitState.lastElo = newElo;
      user.faceitState.sessionWins = (user.faceitState.sessionWins || 0) + (delta >= 0 ? 1 : 0);
      user.faceitState.sessionLosses = (user.faceitState.sessionLosses || 0) + (delta < 0 ? 1 : 0);
      user.faceitState.sessionDelta = (user.faceitState.sessionDelta || 0) + delta;

      broadcast(
        'live_stats',
        {
          ...baseStats,
          unranked: false,
          level: newElo >= 2001 ? 10 : 9,
          elo: newElo,
          adr: baseStats.adr !== '—' ? (parseFloat(baseStats.adr) + (delta >= 0 ? 1.2 : -1.1)).toFixed(1) : '88.5',
          kd: baseStats.kd !== '—' ? (parseFloat(baseStats.kd) + (delta >= 0 ? 0.03 : -0.02)).toFixed(2) : '1.25',
          wins: user.faceitState.sessionWins,
          losses: user.faceitState.sessionLosses,
          sessionDelta: user.faceitState.sessionDelta,
        },
        user.overlayKey
      );
      sendJson(res, 200, { ok: true, elo: newElo });
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad Request' });
    }
    return;
  }

  if (req.method === 'GET' && reqUrl.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        configured: Boolean(config.faceitApiKey && config.faceitNickname),
        nickname: config.faceitNickname || null,
        lastElo: state.lastElo,
        lastMatchId: state.lastMatchId,
        theme: config.theme || 'obsidian',
        widgets: state.widgets || defaultWidgets(),
        clients: sseClients.size,
      })
    );
    return;
  }

  if (req.method === 'GET') {
    serveStatic(req, res, reqUrl);
    return;
  }

  res.writeHead(405);
  res.end('Method Not Allowed');
});

// Keep SSE connections alive without busy loops
setInterval(() => {
  for (const client of sseClients) {
    try {
      client.res.write(':heartbeat\n\n');
    } catch {
      sseClients.delete(client);
    }
  }
}, 25000).unref();

const host = process.env.PORT ? '0.0.0.0' : '127.0.0.1';
server.listen(config.port, host, async () => {
  await db.initRemoteDb();
  console.log(`[Server] Overlay URL (OBS):  http://127.0.0.1:${config.port}/`);
  console.log(`[Server] User Cabinet:       http://127.0.0.1:${config.port}/app.html`);
  console.log(`[Server] Preview / Test UI:  http://127.0.0.1:${config.port}/preview.html`);
  console.log(`[Server] CS2 GSI endpoint:   http://127.0.0.1:${config.port}/gsi`);

  startTelegramBot({
    getConfig: () => config,
    getBaseUrl: () => getBaseUrl(null),
  });

  if (!config.faceitApiKey || !config.faceitNickname) {
    console.warn(
      '[Config] faceitApiKey or faceitNickname is empty in config.json. Running in preview/test mode until configured.'
    );
  } else {
    try {
      await ensurePlayer();
    } catch (err) {
      console.error('[FACEIT] Initial setup failed:', err.message);
    }
  }

  const intervalMs = Math.max(10, Number(config.pollIntervalSec) || 20) * 1000;
  setInterval(async () => {
    await checkForNewMatch('poll');
    if (state.widgets?.matchRoster && state.playerId) {
      const roster = await fetchOngoingRoster(state.playerId);
      if (roster && roster.matchId !== state.lastOngoingMatchId) {
        state.lastOngoingMatchId = roster.matchId;
        saveState(state);
        broadcast('match_roster', { ...roster, displayDurationSec: config.displayDurationSec });
      }
    }
    const connectedKeys = new Set();
    for (const client of sseClients) {
      if (client.key) connectedKeys.add(client.key);
    }
    for (const user of db.db.users) {
      if (connectedKeys.has(user.overlayKey) && db.isSubscriptionActive(user) && user.faceitNickname) {
        await checkUserMatch(user);
        if (user.widgets?.matchRoster && user.faceitState?.playerId) {
          const roster = await fetchOngoingRoster(user.faceitState.playerId);
          if (roster && roster.matchId !== user.faceitState.lastOngoingMatchId) {
            user.faceitState.lastOngoingMatchId = roster.matchId;
            db.saveDb();
            broadcast(
              'match_roster',
              { ...roster, displayDurationSec: config.displayDurationSec },
              user.overlayKey
            );
          }
        }
      }
    }
  }, intervalMs).unref();
});

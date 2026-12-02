(function () {
  const RING_FULL = 2 * Math.PI * 41; // 257.611
  const ARC_TOTAL = RING_FULL * 0.75; // 193.208

  const root = document.getElementById('overlay-root');
  const mapNameEl = document.getElementById('map-name');
  const resultTextEl = document.getElementById('result-text');
  const matchScoreEl = document.getElementById('match-score');
  const eloProgressEl = document.getElementById('elo-progress');
  const levelNumberEl = document.getElementById('level-number');
  const eloValueEl = document.getElementById('elo-value');
  const eloDeltaEl = document.getElementById('elo-delta');
  const levelBannerEl = document.getElementById('level-up-banner');
  const statKdaEl = document.getElementById('stat-kda');
  const statKdEl = document.getElementById('stat-kd');
  const statHsEl = document.getElementById('stat-hs');
  const statAdrEl = document.getElementById('stat-adr');

  const liveWidgetEl = document.getElementById('live-widget');
  const rosterOverlayEl = document.getElementById('roster-overlay');
  const rosterMapEl = document.getElementById('roster-map');
  const rosterAlliesEl = document.getElementById('roster-allies');
  const rosterEnemiesEl = document.getElementById('roster-enemies');

  let widgetsConfig = {
    postMatch: true,
    matchRoster: true,
  };
  let customOverlaysList = [];
  let latestLiveStats = {
    nickname: 'Player',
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

  let hideTimer = null;
  let rosterTimer = null;
  let animFrameId = null;
  let phaseTimers = [];

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function buildFaceitMiniSvg(level, size = 38, unranked = false) {
    const fontSize = Math.round(size * 0.43);
    if (unranked || !level || level <= 0) {
      const full = 2 * Math.PI * 41;
      return `
        <div style="position:relative;width:${size}px;height:${size}px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;">
          <svg viewBox="0 0 120 120" style="width:100%;height:100%;display:block;">
            <circle cx="60" cy="60" r="58" fill="#181a1f" stroke="rgba(255,255,255,0.06)" stroke-width="1"/>
            <g style="transform-origin:60px 60px;transform:rotate(135deg);">
              <circle cx="60" cy="60" r="41" fill="none" stroke="#2c2f36" stroke-width="11" stroke-linecap="butt" stroke-dasharray="${(full * 0.75).toFixed(1)} ${full.toFixed(1)}"/>
            </g>
          </svg>
          <span style="position:absolute;font-size:${fontSize}px;font-weight:800;color:#8d95a3;line-height:1;">?</span>
        </div>
      `;
    }
    const info = window.FaceitLevels.getLevelInfo(
      level === 10 ? 2001 : level === 9 ? 1800 : level === 8 ? 1600 : level === 7 ? 1400 : level === 6 ? 1250 : level === 5 ? 1100 : level === 4 ? 950 : level === 3 ? 800 : level === 2 ? 600 : 300
    );
    const full = 2 * Math.PI * 41;
    const arc = full * 0.75 * info.arcRatio;
    return `
      <div style="position:relative;width:${size}px;height:${size}px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;">
        <svg viewBox="0 0 120 120" style="width:100%;height:100%;display:block;">
          <circle cx="60" cy="60" r="58" fill="#181a1f" stroke="rgba(255,255,255,0.06)" stroke-width="1"/>
          <g style="transform-origin:60px 60px;transform:rotate(135deg);">
            <circle cx="60" cy="60" r="41" fill="none" stroke="#2c2f36" stroke-width="11" stroke-linecap="butt" stroke-dasharray="${(full * 0.75).toFixed(1)} ${full.toFixed(1)}"/>
            <circle cx="60" cy="60" r="41" fill="none" stroke="${info.color}" stroke-width="11" stroke-linecap="butt" stroke-dasharray="${arc.toFixed(1)} ${full.toFixed(1)}"/>
          </g>
        </svg>
        <span style="position:absolute;font-size:${fontSize}px;font-weight:800;color:${info.color};line-height:1;">${info.level}</span>
      </div>
    `;
  }

  function renderLiveWidget() {
    const params = new URLSearchParams(window.location.search);
    const customId = params.get('overlay');
    const legacyWidget = params.get('widget');

    // Combo overlay (no &overlay= and no &widget=) does NOT render a persistent corner widget
    if (!customId && !legacyWidget) {
      liveWidgetEl.classList.add('hidden');
      liveWidgetEl.setAttribute('aria-hidden', 'true');
      return;
    }

    const customCfg = customId ? customOverlaysList.find((o) => o.id === customId) : null;
    if (customId && !customCfg) {
      liveWidgetEl.classList.add('hidden');
      liveWidgetEl.setAttribute('aria-hidden', 'true');
      return;
    }

    const s = latestLiveStats;
    const isUnranked = Boolean(s.unranked || s.elo === null);
    const lvlInfo = isUnranked ? { level: 0 } : window.FaceitLevels.getLevelInfo(s.elo);
    const eloDisplay = isUnranked ? 'Калибровка' : `${s.elo}`;
    const signDelta = s.sessionDelta >= 0 ? `+${s.sessionDelta}` : String(s.sessionDelta);

    const cfg = customCfg || {
      design: legacyWidget === 'mini' ? 'minimal_bar' : legacyWidget === 'dark_card' ? 'dark_pill' : 'slate_pro',
      density: legacyWidget === 'mini' ? 'compact' : 'detailed',
      font: 'chakra',
      position: 'top-left',
      stats: { adr: true, avg: true, kd: true, kr: true, hs: true, wl: true },
      showCountry: true,
      showRegion: true,
    };

    const eloTrendSvg = `<svg class="co-elo-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="2,14 7,9 11,12 18,5"/><polyline points="13,5 18,5 18,10"/></svg>`;

    const posClass = `pos-${cfg.position || 'top-left'}`;
    const fontClass = `font-${cfg.font || 'chakra'}`;
    liveWidgetEl.className = `live-widget ${posClass} ${fontClass}`;
    liveWidgetEl.setAttribute('aria-hidden', 'false');

    // Design: Dark Pill (reference #1)
    if (cfg.design === 'dark_pill') {
      const rankRow = [];
      if (cfg.density === 'detailed' && cfg.showRegion && s.regionRank) {
        rankRow.push(`<span class="co-rank-item"><span class="co-eu-badge">${escapeHtml(s.region || 'EU')}</span> #${s.regionRank}</span>`);
      }
      if (cfg.density === 'detailed' && cfg.showCountry && s.countryCode) {
        rankRow.push(`<span class="co-rank-item"><img class="co-flag" src="https://flagcdn.com/w40/${escapeHtml(s.countryCode)}.png" alt="" /> ${s.countryRank ? `#${s.countryRank}` : s.countryCode.toUpperCase()}</span>`);
      }
      liveWidgetEl.innerHTML = `
        <div class="co-stack">
          <div class="lw-dark-card" style="width:100%;justify-content:space-between;">
            <div style="display:flex;align-items:center;gap:12px;">
              ${buildFaceitMiniSvg(lvlInfo.level, 46, isUnranked)}
              <div class="lw-dc-info">
                <span class="lw-dc-nick">${escapeHtml(s.nickname)}</span>
                <span class="lw-dc-elo">${isUnranked ? 'Калибровка' : `${s.elo} ELO (${signDelta})`}</span>
              </div>
            </div>
            ${
              cfg.density === 'detailed'
                ? `<div class="lw-wl-boxes">
                    <div class="lw-wl-box win"><span class="lw-wl-num">${s.wins}</span><span class="lw-wl-lbl">wins</span></div>
                    <div class="lw-wl-box loss"><span class="lw-wl-num">${s.losses}</span><span class="lw-wl-lbl">losses</span></div>
                  </div>`
                : ''
            }
          </div>
          ${rankRow.length ? `<div class="lw-compact" style="width:100%;justify-content:space-between;font-size:12px;">${rankRow.join('')}</div>` : ''}
        </div>
      `;
      return;
    }

    // Design: Minimal Bar
    if (cfg.design === 'minimal_bar') {
      liveWidgetEl.innerHTML = `
        <div class="lw-mini">
          ${buildFaceitMiniSvg(lvlInfo.level, 44, isUnranked)}
          <span class="lw-mini-elo">${isUnranked ? '—' : s.elo}</span>
          ${cfg.density === 'detailed' ? `<span style="font-size:13px;font-weight:700;color:var(--label-color);">${escapeHtml(s.nickname)}</span>` : ''}
        </div>
      `;
      return;
    }

    // Design: Clean White (reference #3) or Slate Pro
    const designClass = cfg.design === 'slate_pro' ? 'co-slate-pro' : 'co-clean-white';
    const st = cfg.stats || {};
    const statItems = [];
    if (cfg.density === 'detailed') {
      if (st.adr) statItems.push(`<div class="co-stat"><span class="co-stat-val">${escapeHtml(s.adr)}</span><span class="co-stat-lbl">ADR</span></div>`);
      if (st.avg) statItems.push(`<div class="co-stat"><span class="co-stat-val">${escapeHtml(s.avgKills)}</span><span class="co-stat-lbl">AVG</span></div>`);
      if (st.kd) statItems.push(`<div class="co-stat"><span class="co-stat-val">${escapeHtml(s.kd)}</span><span class="co-stat-lbl">KD</span></div>`);
      if (st.kr) statItems.push(`<div class="co-stat"><span class="co-stat-val">${escapeHtml(s.kr)}</span><span class="co-stat-lbl">KR</span></div>`);
    }

    const bottomParts = [];
    if (cfg.density === 'detailed') {
      if (st.hs) bottomParts.push(`<span>HS: ${escapeHtml(s.hsPercent)}</span>`);
      if (cfg.showRegion && s.regionRank) {
        bottomParts.push(`<span class="co-rank-item"><span class="co-eu-badge">${escapeHtml(s.region || 'EU')}</span> #${s.regionRank}</span>`);
      }
      if (cfg.showCountry && s.countryCode) {
        bottomParts.push(`<span class="co-rank-item"><img class="co-flag" src="https://flagcdn.com/w40/${escapeHtml(s.countryCode)}.png" alt="" /> ${s.countryRank ? `#${s.countryRank}` : s.countryCode.toUpperCase()}</span>`);
      }
      if (st.wl) {
        const wlList = (s.recentWL && s.recentWL.length ? s.recentWL : ['W', 'W', 'W', 'L', 'L'])
          .map((x) => `<span class="${x === 'W' ? 'co-wl-w' : 'co-wl-l'}">${x}</span>`)
          .join('');
        bottomParts.push(`<span class="co-wl-strip">${wlList}</span>`);
      }
    }

    liveWidgetEl.innerHTML = `
      <div class="co-stack ${designClass}">
        <div class="co-top">
          <div style="display:flex;align-items:center;gap:12px;">
            ${buildFaceitMiniSvg(lvlInfo.level, 46, isUnranked)}
            <div>
              <div class="co-nick">${escapeHtml(s.nickname)}</div>
              <div class="co-elo-row">
                ${isUnranked ? '' : eloTrendSvg}
                <span class="co-elo">${isUnranked ? 'Калибровка' : eloDisplay}</span>
              </div>
            </div>
          </div>
          ${statItems.length ? `<div class="co-stats">${statItems.join('')}</div>` : ''}
        </div>
        ${
          bottomParts.length
            ? `<div class="co-bottom">${bottomParts.join('<span class="co-sep"></span>')}</div>`
            : ''
        }
      </div>
    `;
  }

  function showMatchRoster(data) {
    if (!widgetsConfig.matchRoster) return;
    clearTimeout(rosterTimer);

    rosterMapEl.textContent = window.FaceitLevels.formatMapName(data.map);
    const renderList = (players) =>
      (players || [])
        .map(
          (p) => `
        <div class="roster-player ${p.isSelf ? 'self' : ''}">
          <div class="roster-p-left">
            ${buildFaceitMiniSvg(p.level, 28)}
            <span class="roster-p-nick">${escapeHtml(p.nickname)}</span>
          </div>
          <span class="roster-p-elo">${p.elo ? `${p.elo} ELO` : `LVL ${p.level}`}</span>
        </div>
      `
        )
        .join('');

    rosterAlliesEl.innerHTML = renderList(data.allies);
    rosterEnemiesEl.innerHTML = renderList(data.enemies);

    rosterOverlayEl.classList.add('visible');
    rosterOverlayEl.setAttribute('aria-hidden', 'false');

    const sec = Math.max(5, Number(data.displayDurationSec) || 15);
    rosterTimer = setTimeout(() => {
      rosterOverlayEl.classList.remove('visible');
      rosterOverlayEl.setAttribute('aria-hidden', 'true');
    }, sec * 1000);
  }

  function clearTimers() {
    clearTimeout(hideTimer);
    for (const t of phaseTimers) clearTimeout(t);
    phaseTimers = [];
    if (animFrameId) {
      cancelAnimationFrame(animFrameId);
      animFrameId = null;
    }
  }

  function setArcRatio(ratio, instant = false) {
    const filled = ARC_TOTAL * Math.max(0, Math.min(1, ratio));
    if (instant) eloProgressEl.style.transition = 'none';
    eloProgressEl.style.strokeDasharray = `${filled.toFixed(2)} ${RING_FULL.toFixed(2)}`;
    if (instant) {
      void eloProgressEl.getBoundingClientRect();
      eloProgressEl.style.transition = '';
    }
  }

  function applyLevelTheme(info) {
    document.documentElement.style.setProperty('--level-color', info.color);
    levelNumberEl.textContent = String(info.level);
  }

  function animateEloNumber(fromElo, toElo, durationMs) {
    if (animFrameId) cancelAnimationFrame(animFrameId);
    const start = performance.now();
    const diff = toElo - fromElo;
    function tick(now) {
      const elapsed = now - start;
      const t = Math.min(1, elapsed / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      eloValueEl.textContent = String(Math.round(fromElo + diff * eased));
      if (t < 1) animFrameId = requestAnimationFrame(tick);
      else animFrameId = null;
    }
    animFrameId = requestAnimationFrame(tick);
  }

  function hideOverlay() {
    clearTimers();
    clearTimeout(rosterTimer);
    root.classList.remove('visible');
    root.setAttribute('aria-hidden', 'true');
    rosterOverlayEl.classList.remove('visible');
    rosterOverlayEl.setAttribute('aria-hidden', 'true');
  }

  function showMatchResult(data) {
    if (!widgetsConfig.postMatch) return;
    clearTimers();

    const oldElo = Number(data.oldElo ?? data.newElo ?? 1000);
    const newElo = Number(data.newElo ?? oldElo);
    const delta = Number.isFinite(Number(data.eloDelta)) ? Number(data.eloDelta) : newElo - oldElo;

    const oldInfo = window.FaceitLevels.getLevelInfo(oldElo);
    const newInfo = window.FaceitLevels.getLevelInfo(newElo);
    const levelChanged = newInfo.level !== oldInfo.level;

    mapNameEl.textContent = window.FaceitLevels.formatMapName(data.map);
    resultTextEl.className = `result-title ${data.win ? 'win' : 'loss'}`;
    resultTextEl.textContent = data.win ? 'WIN' : 'LOSS';
    matchScoreEl.textContent = data.score || '';

    statKdaEl.textContent = `${data.kills ?? 0} / ${data.deaths ?? 0} / ${data.assists ?? 0}`;
    statKdEl.textContent = data.kd ?? '0.00';
    statHsEl.textContent = `${Math.round(Number(data.hsPercent ?? 0))}%`;
    statAdrEl.textContent = Number(data.adr ?? 0).toFixed(1);

    eloDeltaEl.className = 'elo-delta';
    eloDeltaEl.textContent = `${delta > 0 ? '+' : ''}${delta} ELO`;
    levelBannerEl.classList.remove('show');
    levelBannerEl.textContent = '';

    eloValueEl.textContent = String(oldInfo.elo);
    applyLevelTheme(oldInfo);
    setArcRatio(oldInfo.arcRatio, true);

    root.classList.add('visible');
    root.setAttribute('aria-hidden', 'false');

    phaseTimers.push(
      setTimeout(() => {
        if (delta > 0) eloDeltaEl.classList.add('positive', 'show');
        else if (delta < 0) eloDeltaEl.classList.add('negative', 'show');
        else eloDeltaEl.classList.add('neutral', 'show');

        animateEloNumber(oldInfo.elo, newInfo.elo, 1150);

        if (levelChanged) {
          applyLevelTheme(newInfo);
          setArcRatio(newInfo.arcRatio, false);
          levelBannerEl.textContent =
            newInfo.level > oldInfo.level
              ? `LEVEL UP • LVL ${newInfo.level}`
              : `LEVEL DOWN • LVL ${newInfo.level}`;
          levelBannerEl.classList.add('show');
        }
      }, 420)
    );

    const displaySec = Math.max(5, Number(data.displayDurationSec) || 15);
    hideTimer = setTimeout(hideOverlay, displaySec * 1000);
  }

  function applyWidgetOverride(cfg) {
    const params = new URLSearchParams(window.location.search);
    const w = params.get('widget');
    if (!w) return cfg;
    if (w === 'postmatch') {
      return { ...cfg, postMatch: true, liveWidget: false, matchRoster: false };
    }
    if (w === 'roster') {
      return { ...cfg, postMatch: false, liveWidget: false, matchRoster: true };
    }
    if (['mini', 'dark_card', 'compact_bar', 'sync_pro'].includes(w)) {
      return { ...cfg, postMatch: false, liveWidget: true, liveStyle: w, matchRoster: false };
    }
    return cfg;
  }

  function connectSSE() {
    const params = new URLSearchParams(window.location.search);
    const key = params.get('key');
    const url = key ? `/events?key=${encodeURIComponent(key)}` : '/events';
    const source = new EventSource(url);

    source.addEventListener('widgets_config', (event) => {
      try {
        widgetsConfig = applyWidgetOverride({ ...widgetsConfig, ...JSON.parse(event.data) });
        renderLiveWidget();
      } catch {}
    });

    source.addEventListener('custom_overlays', (event) => {
      try {
        customOverlaysList = JSON.parse(event.data) || [];
        renderLiveWidget();
      } catch {}
    });

    source.addEventListener('live_stats', (event) => {
      try {
        latestLiveStats = { ...latestLiveStats, ...JSON.parse(event.data) };
        renderLiveWidget();
      } catch {}
    });

    source.addEventListener('match_roster', (event) => {
      try {
        showMatchRoster(JSON.parse(event.data));
      } catch {}
    });

    source.addEventListener('match_result', (event) => {
      try {
        const data = JSON.parse(event.data);
        latestLiveStats.elo = data.newElo ?? latestLiveStats.elo;
        renderLiveWidget();
        showMatchResult(data);
      } catch (err) {
        console.error('[Overlay] Bad match_result payload:', err);
      }
    });

    source.addEventListener('hide', hideOverlay);
  }

  function applyThemeFromUrlOrConfig() {
    const params = new URLSearchParams(window.location.search);
    const urlTheme = params.get('theme');
    if (urlTheme) {
      document.documentElement.setAttribute('data-theme', urlTheme);
      return;
    }
    fetch('/api/status')
      .then((r) => r.json())
      .then((s) => {
        if (s && s.theme) {
          document.documentElement.setAttribute('data-theme', s.theme);
        }
      })
      .catch(() => {});
  }

  applyThemeFromUrlOrConfig();
  connectSSE();
})();

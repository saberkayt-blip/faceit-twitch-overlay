(function (global) {
  const FACEIT_LEVELS = [
    { level: 1, min: 100, max: 500, color: '#EEEEEE' },
    { level: 2, min: 501, max: 750, color: '#1CE400' },
    { level: 3, min: 751, max: 900, color: '#1CE400' },
    { level: 4, min: 901, max: 1050, color: '#FFC800' },
    { level: 5, min: 1051, max: 1200, color: '#FFC800' },
    { level: 6, min: 1201, max: 1350, color: '#FFC800' },
    { level: 7, min: 1351, max: 1530, color: '#FFC800' },
    { level: 8, min: 1531, max: 1750, color: '#FF6309' },
    { level: 9, min: 1751, max: 2000, color: '#FF6309' },
    { level: 10, min: 2001, max: Infinity, color: '#FE1F00' },
  ];

  const MAP_NAMES = {
    de_mirage: 'Mirage',
    de_inferno: 'Inferno',
    de_nuke: 'Nuke',
    de_overpass: 'Overpass',
    de_vertigo: 'Vertigo',
    de_ancient: 'Ancient',
    de_anubis: 'Anubis',
    de_dust2: 'Dust II',
    de_train: 'Train',
  };

  function getLevelInfo(elo) {
    const numericElo = Math.max(100, Math.round(Number(elo) || 100));
    const tier =
      FACEIT_LEVELS.find((l) => numericElo >= l.min && numericElo <= l.max) ||
      FACEIT_LEVELS[FACEIT_LEVELS.length - 1];

    return {
      level: tier.level,
      color: tier.color,
      // Official FACEIT icon fills 1/10..10/10 of the 270deg horseshoe per level
      arcRatio: tier.level / 10,
      elo: numericElo,
    };
  }

  function formatMapName(rawMap) {
    if (!rawMap) return 'Unknown';
    const key = String(rawMap).toLowerCase();
    if (MAP_NAMES[key]) return MAP_NAMES[key];
    return key.replace(/^de_/, '').replace(/^\w/, (c) => c.toUpperCase());
  }

  global.FaceitLevels = {
    getLevelInfo,
    formatMapName,
  };
})(window);

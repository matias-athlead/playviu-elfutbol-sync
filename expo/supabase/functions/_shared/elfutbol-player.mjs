// Lectura de una ficha de jugador de elfutbol.co. Fuente única para el scraper (Node, scraper/) y la Edge Function
// elfutbol-link (Deno): JavaScript sin dependencias; quien llama pasa el $ de cheerio.
// Privacidad: solo se lee la ficha de un jugador que la ha conectado él mismo en PlayViu (consentimiento).

const BASE_URL = "https://elfutbol.co";
const ALLOWED_HOSTS = new Set(["elfutbol.co", "www.elfutbol.co"]);

/** Nombre → tokens sin acentos, en minúsculas y ordenados («Pérez López, Ana» = «Ana Pérez López»). */
export function nameTokens(s) {
  return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).sort();
}
export const normName = s => nameTokens(s).join(" ");

/**
 * ¿El nombre del perfil de PlayViu es el de la ficha? Todas las palabras del perfil (al menos 2) deben estar en la
 * ficha, y a la ficha solo le puede sobrar UNA: casi todo el mundo pone nombre y primer apellido, y la ficha lleva
 * los dos («Marc Estrada» = «Marc Estrada García»). Un nombre suelto o con palabras de más no basta (02/12/2026,
 * antes exigía las mismas palabras exactas). La edad de la categoría y una ficha por cuenta se siguen comprobando.
 */
export function namesMatch(profileName, efName) {
  const ef = new Set(nameTokens(efName));
  const mine = new Set(nameTokens(profileName));
  if (ef.size < 2 || mine.size < 2 || mine.size > ef.size || ef.size - mine.size > 1) return false;
  return [...mine].every(t => ef.has(t));
}

const CATEGORY_AGES = [[/benjam/i, 8, 9], [/alev/i, 10, 11], [/infantil/i, 12, 13], [/cadet/i, 14, 15], [/juvenil/i, 16, 18], [/amateur|s[eè]nior|aficionad|veteran/i, 18, 99]];

/**
 * Edades posibles (a 31/12 del primer año de la temporada) de la categoría de una ficha, con ±1 de margen.
 * «Cadete (S15)» → sub-15 → 14 años. Categoría desconocida → null (no se usa).
 */
export function categoryAgeRange(category) {
  const s = String(category || '');
  const sub = s.match(/\bS(\d{2})\b/);
  if (sub) { const n = Number(sub[1]) - 1; return [n - 1, n + 1]; }
  const hit = CATEGORY_AGES.find(([re]) => re.test(s));
  return hit ? [hit[1] - 1, hit[2] + 1] : null;
}

/** Edad a 31/12 del primer año de la temporada en curso (julio-junio). */
export function seasonAge(birthdate, now = new Date()) {
  const m = String(birthdate || '').match(/^(\d{4})-\d{2}-\d{2}/);
  if (!m) return null;
  const startYear = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return startYear - Number(m[1]);
}

/** «/es/player/nombre--123» o la URL completa → { path, id }. Cualquier otra cosa → null. */
export function parsePlayerUrl(input) {
  const m = String(input || "").trim().match(/^(?:https?:\/\/(?:www\.)?elfutbol\.co)?(\/es\/player\/[a-z0-9-]+--(\d{1,24}))\/?(?:[?#].*)?$/i);
  return m ? { path: m[1].toLowerCase(), id: m[2] } : null;
}

/** Clave seudónima (HMAC-SHA256 de «equipo|nombre», 32 hex) con WebCrypto: igual en Node 20+ y en Deno. */
export async function playerKeyAsync(secret, teamEfId, name) {
  const n = normName(name);
  if (!secret || !teamEfId || !n) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${teamEfId}|${n}`)));
  return [...sig].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

/** Claves de un jugador en todos los equipos de su ficha (actual + trayectoria). */
export async function playerKeysFor(secret, player) {
  const teams = new Set([player?.current_team?.ef_id, ...(player?.career || []).map(c => c.team_ef_id)].filter(Boolean));
  return (await Promise.all([...teams].map(t => playerKeyAsync(secret, t, player.name)))).filter(Boolean);
}

/** ¿robots.txt prohíbe /es/player/ a nuestro agente o a todos? Sin robots legible: no se lee la ficha. */
export function robotsAllowsPlayer(txt) {
  let applies = false, blocked = false, inGroupHeader = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const [k, ...rest] = line.split(':');
    const key = k?.trim().toLowerCase(), val = rest.join(':').trim();
    if (key === 'user-agent') {
      if (!inGroupHeader) applies = false;
      inGroupHeader = true;
      if (val === '*' || val.toLowerCase() === 'playviu-sync') applies = true;
      continue;
    }
    inGroupHeader = false;
    if (applies && key === 'disallow' && val && ('/es/player/'.startsWith(val) || val.startsWith('/es/player'))) blocked = true;
  }
  return !blocked;
}

/** Ficha leída → fila de ext_linked_player_stats (temporada actual + trayectoria, sin datos físicos). */
export function linkedStatsRow(userId, player, now = new Date().toISOString()) {
  const current = player.career?.find(c => c.current) ?? null;
  return {
    user_id: userId, team_name: player.current_team?.name ?? null, competition: player.current_competition ?? null,
    group_name: player.current_group ?? null, matches: player.matches_played ?? current?.pj ?? null, starts: player.starts ?? current?.starts ?? null,
    minutes: player.minutes ?? current?.minutes ?? null, goals: player.goals ?? current?.goals ?? null, cards: player.cards ?? current?.cards ?? null,
    career: (player.career || []).map(c => ({ season: c.season, team: c.team, competition: c.competition, group: c.group, pj: c.pj, goals: c.goals, minutes: c.minutes, cards: c.cards })),
    source: "elfutbol.co", source_url: player.url ?? null, updated_at: now,
  };
}

/**
 * Estado de una conexión con la ficha ya leída. Basta con que la ficha exista y el nombre completo coincida con
 * el del perfil (así el jugador entra con sus estadísticas al crear la cuenta). Una misma ficha solo puede estar
 * verificada en una cuenta (índice único en la base de datos).
 */
export function reviewLink({ player, profileName, birthdate, now = new Date() }) {
  if (!player?.found) return { status: "rejected", reason: "No encontramos esa ficha en elfutbol.co. Revisa el enlace." };
  if (!namesMatch(profileName, player.name)) return { status: "rejected", reason: "El nombre de la ficha no coincide con el de tu perfil: pon en tu perfil tu nombre y apellidos exactamente como en la ficha." };
  // La categoría de la ficha debe encajar con la fecha de nacimiento del perfil: evita que un adulto se quede la ficha de un menor.
  const range = categoryAgeRange(player.category), age = seasonAge(birthdate, now);
  if (range && (age == null || age < range[0] || age > range[1])) return { status: "rejected", reason: "La categoría de la ficha no encaja con tu fecha de nacimiento. Si es tu ficha, escríbenos desde Ayuda." };
  return { status: "verified", reason: null };
}

export const idFromUrl = url => (String(url || '').match(/--(\d+)$/) || [])[1] ?? null;

export function ldJsonBlocks($) {
  const out = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try { out.push(JSON.parse($(el).text())); } catch { /* bloque inválido: se ignora */ }
  });
  return out;
}

export function resolveStreamedSegments($) {
  for (let pass = 0; pass < 10; pass++) {
    const templates = $('template[id^="P:"]');
    if (!templates.length) break;
    let replaced = 0;
    templates.each((_, el) => {
      const t = $(el);
      const seg = $(`[id="S:${t.attr('id').slice(2)}"]`).first();
      if (!seg.length) return;
      const parentTag = t.parent().prop('tagName')?.toLowerCase();
      let nodes;
      if (seg.is('table')) {
        if (parentTag === 'tr') nodes = seg.find('td, th').first().parent().children();
        else if (parentTag === 'tbody' || parentTag === 'thead' || parentTag === 'tfoot') nodes = seg.find('tr');
        else nodes = seg.children();
      } else nodes = seg.contents();
      t.replaceWith(nodes.clone());
      seg.remove();
      replaced++;
    });
    if (!replaced) break;
  }
}

export const cleanText = s => String(s || '').replace(/\s+/g, ' ').trim();
export const numOrNull = s => {
  const m = cleanText(s).replace(',', '.').match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
};
const dashToNull = s => (/^[—–-]?$/.test(cleanText(s)) ? null : cleanText(s));
const splitCompetition = s => {
  const [competition, group] = cleanText(s).split(/\s+[—·]\s+/);
  return { competition: competition || null, group: group || null };
};

const PLAYER_STATS = {
  Jugados: 'matches_played', Titular: 'starts', Suplente: 'sub_appearances', Equipos: 'teams_count',
  'Minutos jugados': 'minutes', Goles: 'goals', 'Goles por partido': 'goals_per_match',
  'Partidos marcando': 'matches_scoring', 'Minuto medio 1er gol': 'avg_first_goal_minute',
  'Más goles en': 'top_scoring_window', 'Mejor racha goleadora': 'best_scoring_streak',
  'Minutos por gol': 'minutes_per_goal', 'Goles en casa': 'home_goals', 'Goles fuera': 'away_goals',
  Tarjetas: 'cards', 'Goles a favor (equipo)': 'team_goals_for', 'Goles en contra (equipo)': 'team_goals_against',
};
const TEXT_STATS = new Set(['top_scoring_window']);

export function parsePlayerPage($) {
  const player = {};
  for (const data of ldJsonBlocks($)) {
    if (data?.['@type'] !== 'Person') continue;
    player.name = data.name ?? null;
    player.url = data.url ?? null;
    player.ef_id = idFromUrl(player.url);
  }
  if (!player.name) return null;
  resolveStreamedSegments($);

  // Ficha: dorsal, posición, pie, categoría
  const datos = {};
  $('#datos span').each((_, el) => {
    const label = cleanText($(el).text()), value = $(el).next('span');
    if (value.length) datos[label] = dashToNull(value.text());
  });
  player.shirt_numbers = datos.Dorsal ? datos.Dorsal.split('·').map(s => s.replace('#', '').trim()).filter(Boolean) : [];
  player.position = datos['Posición'] ?? null;
  player.foot = datos['Pie dominante'] ?? null;
  player.category = datos['Categoría'] ?? null;

  // Competición y equipo actuales (tarjeta superior que enlaza al equipo)
  const current = $('a[href^="/es/team/"]').filter((_, a) => $(a).find('img[data-crest]').length && $(a).children('div').length).first();
  if (current.length) {
    const lines = current.children('div').first().children('div');
    const { competition, group } = splitCompetition($(lines[1]).text());
    player.current_team = { name: cleanText($(lines[0]).text()) || null, ef_id: idFromUrl(normalizePath(current.attr('href'))) };
    player.current_competition = competition;
    player.current_group = group;
  }

  // Bloques de estadísticas (h3 + pares etiqueta/valor)
  const stats = {};
  $('h3').each((_, h) => {
    if ($(h).closest('#datos').length) return;
    $(h).next('div').children('div').each((__, row) => {
      const spans = $(row).children('span');
      if (spans.length !== 2) return;
      const key = PLAYER_STATS[cleanText($(spans[0]).text())];
      if (!key) return;
      const raw = cleanText($(spans[1]).text());
      stats[key] = TEXT_STATS.has(key) ? dashToNull(raw) : numOrNull(raw);
      if (key === 'minutes' && raw.includes('≈')) stats.minutes_approx = true;
    });
  });
  Object.assign(player, stats);

  // Tabla "Estadísticas totales": una fila por temporada y equipo = trayectoria
  const table = $('h3').filter((_, h) => cleanText($(h).text()) === 'Estadísticas totales').closest('div').parent().find('table').first();
  const cols = table.find('thead th').map((_, th) => cleanText($(th).text())).get();
  const col = name => cols.indexOf(name);
  player.career = [];
  table.find('tbody tr').each((_, tr) => {
    const td = $(tr).children('td');
    if (td.length < cols.length) return;
    const cell = i => (i >= 0 ? $(td[i]) : null);
    const teamLink = cell(col('Equipo')).find('a[href^="/es/team/"]').first();
    const seasonCell = cell(col('Temp.'));
    const { competition, group } = splitCompetition(cell(col('Equipo')).find('div div').last().text());
    player.career.push({
      season: cleanText(seasonCell.clone().children().remove().end().text()) || null,
      current: /ACTUAL/i.test(seasonCell.text()),
      team: cleanText(teamLink.text()) || null,
      team_ef_id: idFromUrl(normalizePath(teamLink.attr('href'))),
      competition,
      group,
      pj: numOrNull(cell(col('PJ'))?.text()),
      goals: numOrNull(cell(col('Goles'))?.text()),
      goals_per_match: numOrNull(cell(col('G/P'))?.text()),
      starts: numOrNull(cell(col('Titular'))?.text()),
      sub_appearances: numOrNull(cell(col('Suplente'))?.text()),
      minutes: numOrNull(cell(col('Min ≈'))?.text()),
      cards: numOrNull(cell(col('Tarj'))?.text()),
    });
  });
  const total = table.find('tfoot tr td');
  if (total.length) {
    const t = total.map((_, el) => cleanText($(el).text())).get(); // [Total, PJ, G/P, Tit, Sup, Min, Tarj, Goles]
    player.career_totals = { pj: numOrNull(t[1]), goals_per_match: numOrNull(t[2]), starts: numOrNull(t[3]), sub_appearances: numOrNull(t[4]), minutes: numOrNull(t[5]), cards: numOrNull(t[6]), goals: numOrNull(t[7]) };
  }
  const seasons = new Set(player.career.map(c => c.season).filter(Boolean));
  player.seasons_count = seasons.size || null;

  const teams = new Map();
  for (const c of player.career) if (c.team_ef_id && !teams.has(c.team_ef_id)) teams.set(c.team_ef_id, { name: c.team, ef_id: c.team_ef_id });
  player.teams = [...teams.values()];

  const summary = $('p, div').filter((_, el) => /^Conoce a /.test(cleanText($(el).text())) && !$(el).children('p, div').length).first();
  if (summary.length) player.summary_text = cleanText(summary.text());
  return player;
}

export function normalizePath(href) {
  if (!href) return null;
  try {
    const u = new URL(href, BASE_URL);
    return ALLOWED_HOSTS.has(u.hostname) ? u.pathname : null;
  } catch { return null; }
}

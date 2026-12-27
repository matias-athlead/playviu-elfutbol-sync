#!/usr/bin/env node
// Importa la salida de scrape-elfutbol.mjs (output/elfutbol/) a Supabase, en las tablas que la app ya lee:
//   - ext_results               partidos (resultado, jornada, fecha) — se emparejan con los de la FCF ya guardados
//   - official_league_snapshots clasificación de cada grupo
//   - ext_match_events          hechos de partido SIN nombres (clave seudónima)
//   - stats_links / ext_linked_player_stats   solo jugadores que han conectado su ficha (consentimiento)
//
// Uso (desde scraper/, con SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en el entorno):
//   node import-elfutbol.mjs                     simulación: cuenta lo que haría, no escribe nada
//   node import-elfutbol.mjs --apply             escribe
//   node import-elfutbol.mjs --export-links F    escribe en F la lista de fichas conectadas (para --linked-players)
// Nunca contra producción sin el OK del fundador (AGENTS.md §5).
import { readdirSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { optionalNeonWriter, writeNeonGroup, neonRankings, publishRankings, pruneNeon } from './lib/neon-writer.mjs';
import { divisionSlug, madridToUtc, normTeam } from './elfutbol-parse.mjs';
import { linkedStatsRow, reviewLink } from '../expo/supabase/functions/_shared/elfutbol-player.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = join(ROOT, 'output', 'elfutbol');
const SOURCE = 'elfutbol.co';
const BASE_URL = 'https://elfutbol.co';
const CONSENT_SOURCE_NOTE = 'Datos: elfutbol.co';

const readJson = (f, fallback = null) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return fallback; } };
const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
const log = (...a) => process.stdout.write(`${a.join(' ')}\n`);

// ---------------------------------------------------------------------------------------------------------
// Transformaciones puras (exportadas para los tests)
// ---------------------------------------------------------------------------------------------------------

/** ¿Fila creada por este importador (partido que la FCF no tenía)? Sus ids empiezan por «ef-». */
const isOwnRow = r => String(r.id).startsWith('ef-');

/**
 * Índices del catálogo oficial ya guardado (FCF/RFEF): división por slug, equipos por grupo, partidos por grupo.
 * Las filas «ef-…» propias no entran: si no, un error anterior se emparejaría consigo mismo y se perpetuaría.
 */
export function buildCatalog(rows) {
  const divisions = new Map(), teams = new Map(), fixtures = new Map(), own = new Map();
  for (const r of rows) {
    const g = `${r.division}|${r.group_name}`;
    if (isOwnRow(r)) { if (!own.has(g)) own.set(g, []); own.get(g).push(r.id); continue; }
    if (r.division) divisions.set(divisionSlug(r.division), r.division);
    if (!teams.has(g)) teams.set(g, new Map());
    if (r.home_slug && r.home_name) teams.get(g).set(normTeam(r.home_name), r.home_slug);
    if (r.away_slug && r.away_name) teams.get(g).set(normTeam(r.away_name), r.away_slug);
    if (!fixtures.has(g)) fixtures.set(g, []);
    fixtures.get(g).push({ id: r.id, jornada: r.jornada, competition: r.competition ?? r.division, home_slug: r.home_slug, away_slug: r.away_slug });
  }
  let size = 0;
  for (const list of fixtures.values()) size += list.length;
  return { divisions, teams, fixtures, own, size };
}

/**
 * Partidos de elfutbol de un grupo sin repetidos: un aplazado aparece dos veces en la misma jornada (la fecha
 * original «sin resultado» y la nueva con resultado). Se queda el que tiene resultado o, si no, el de fecha más reciente.
 */
export function dedupeMatches(matches) {
  const best = new Map();
  const rank = m => [m.home_score != null && m.away_score != null && m.status !== 'no_result' ? 1 : 0, String(m.date || '')];
  for (const m of matches) {
    if (!m.match_ef_id || !m.home_team_ef_id || !m.away_team_ef_id || m.jornada == null) continue;
    const k = `${m.jornada}|${m.home_team_ef_id}|${m.away_team_ef_id}`;
    const cur = best.get(k);
    if (!cur) { best.set(k, { keep: m, dropped: [] }); continue; }
    const [a, b] = [rank(m), rank(cur.keep)];
    if (a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])) { cur.dropped.push(cur.keep); cur.keep = m; } else cur.dropped.push(m);
  }
  return [...best.values()];
}

/**
 * Equipos de elfutbol → slug de la FCF. Primero por nombre normalizado; los que no casan (nombres distintos en cada
 * web, p. ej. «Balaguer, C.F. B» vs. el nombre oficial) se deducen por el calendario: el equipo de la FCF que juega
 * contra los mismos rivales, en casa o fuera, en las mismas jornadas. Solo se acepta un candidato claro.
 */
export function mapTeams(matches, known, fixtures) {
  const map = new Map();
  const names = new Map();
  for (const m of matches) { names.set(m.home_team_ef_id, m.home_team); names.set(m.away_team_ef_id, m.away_team); }
  for (const [ef, name] of names) { const s = known.get(normTeam(name)); if (s) map.set(ef, s); }
  const taken = () => new Set(map.values());
  const fcfSlugs = new Set(fixtures.flatMap(f => [f.home_slug, f.away_slug]));
  for (let pass = 0; pass < 3; pass++) {
    let progress = false;
    for (const [ef] of names) {
      if (map.has(ef)) continue;
      const used = taken(), score = new Map();
      for (const m of matches) {
        const home = m.home_team_ef_id === ef, away = m.away_team_ef_id === ef;
        if (!home && !away) continue;
        const rival = map.get(home ? m.away_team_ef_id : m.home_team_ef_id);
        if (!rival) continue;
        for (const f of fixtures) {
          if (f.jornada !== m.jornada) continue;
          const cand = home && f.away_slug === rival ? f.home_slug : away && f.home_slug === rival ? f.away_slug : null;
          if (cand && fcfSlugs.has(cand) && !used.has(cand)) score.set(cand, (score.get(cand) || 0) + 1);
        }
      }
      const ranked = [...score].sort((a, b) => b[1] - a[1]);
      if (ranked.length && ranked[0][1] >= 3 && (ranked.length === 1 || ranked[0][1] >= 2 * ranked[1][1])) { map.set(ef, ranked[0][0]); progress = true; }
    }
    if (!progress) break;
  }
  return { map, names };
}

/** Un grupo de elfutbol (partidos + clasificación) → filas de ext_results y la instantánea de clasificación. */
export function mapGroup({ matchesFile, standingsFile, catalog, season, now = new Date().toISOString() }) {
  const competition = matchesFile.competition;
  const division = catalog.divisions.get(competition) ?? competition.toUpperCase().replace(/-/g, ' ');
  const group = String(matchesFile.group || '').toUpperCase();
  const key = `${division}|${group}`;
  const known = catalog.teams.get(key) ?? new Map();
  const official = catalog.fixtures.get(key) ?? [];
  const stats = { matched: 0, inserted: 0, duplicates: 0, unknownTeams: new Set() };
  const unique = dedupeMatches(matchesFile.matches || []);
  const partial = (matchesFile.matches || []).some(m => m.match_ef_id && m.jornada == null);
  const teamMap = mapTeams(unique.map(u => u.keep), known, official).map;
  const slugFor = (efId, name) => {
    const s = teamMap.get(efId);
    if (s) return s;
    stats.unknownTeams.add(name);
    return `ef${efId}`;
  };
  // Partidos oficiales por pareja local|visitante (en liga a doble vuelta, único; si hay más, el de la misma jornada).
  const byPair = new Map();
  for (const f of official) {
    const k = `${f.home_slug}|${f.away_slug}`;
    if (!byPair.has(k)) byPair.set(k, []);
    byPair.get(k).push(f);
  }
  const usedIds = new Set();
  const findOfficial = (home, away, jornada) => {
    const list = (byPair.get(`${home}|${away}`) ?? []).filter(f => !usedIds.has(f.id));
    if (!list.length) return null;
    return list.find(f => f.jornada === jornada)
      ?? list.sort((a, b) => Math.abs(a.jornada - jornada) - Math.abs(b.jornada - jornada))[0];
  };

  const results = [], fixtureByEf = new Map();
  for (const { keep: m, dropped } of unique) {
    const home = slugFor(m.home_team_ef_id, m.home_team), away = slugFor(m.away_team_ef_id, m.away_team);
    const existing = findOfficial(home, away, m.jornada);
    const id = existing?.id ?? `ef-${m.match_ef_id}`;
    usedIds.add(id);
    fixtureByEf.set(m.match_ef_id, id);
    for (const d of dropped) fixtureByEf.set(d.match_ef_id, id); // hechos leídos del duplicado → al mismo partido
    stats.duplicates += dropped.length;
    const played = m.home_score != null && m.away_score != null && m.status !== 'no_result';
    const row = { id, season, source: SOURCE, updated_at: now, played, home_goals: played ? m.home_score : null, away_goals: played ? m.away_score : null };
    const isoDate = /^\d{4}-\d{2}-\d{2}$/.test(m.date || '') ? m.date : null;
    if (isoDate && m.time) { row.kickoff_local = `${isoDate}T${m.time}:00`; row.kickoff_at = madridToUtc(isoDate, m.time); }
    if (existing) {
      // El upsert de Postgres valida los NOT NULL antes del ON CONFLICT: van las columnas obligatorias con su valor actual.
      Object.assign(row, { competition: existing.competition, home_slug: existing.home_slug, away_slug: existing.away_slug });
      stats.matched++;
    } else {
      stats.inserted++;
      Object.assign(row, {
        competition: division, division, group_name: group, jornada: m.jornada,
        home_slug: home, away_slug: away, home_name: m.home_team, away_name: m.away_team,
        kickoff_local: row.kickoff_local ?? isoDate, kickoff_at: row.kickoff_at ?? null,
      });
    }
    if (!row.competition || !row.home_slug || !row.away_slug) { stats.skipped = (stats.skipped ?? 0) + 1; continue; }
    results.push(row);
  }

  const standings = standingsFile?.standings ?? [];
  // Mismo límite que el CHECK de la tabla (2–40 equipos): fuera de él no se guarda, en vez de tumbar el import.
  const snapshot = standings.length >= 2 && standings.length <= 40 && /^\/es\//.test(standingsFile.path || '') ? {
    season, division, group_name: group, updated_at: now,
    source_url: `${BASE_URL}${standingsFile.path}`,
    rows: standings.map(s => ({
      teamId: slugFor(s.team_ef_id, s.team_name), name: s.team_name, crest: null, position: s.position,
      played: s.played ?? 0, won: s.won ?? 0, drawn: s.drawn ?? 0, lost: s.lost ?? 0,
      goalsFor: s.goals_for ?? 0, goalsAgainst: s.goals_against ?? 0, points: s.points ?? 0,
    })),
  } : null;
  return { key, division, group, results, snapshot, fixtureByEf, stats, partial };
}

/**
 * Filas «ef-…» que ya no corresponden a ningún partido leído (duplicados de importaciones anteriores). Se calcula
 * con todos los ficheros a la vez (hay divisiones con dos grupos del mismo nombre) y solo en grupos leídos enteros:
 * un grupo con filas sin jornada no borra nada, y uno vacío no cuenta.
 */
export function staleOwnRows(catalog, groups) {
  const current = new Map();
  for (const g of groups) {
    if (g.partial) { current.set(g.key, null); continue; } // filas sin jornada: no se sabe qué falta, no se borra
    if (!g.results.length) continue; // grupo homónimo vacío (p. ej. un segundo «Grup 17»): no aporta ni bloquea
    if (current.get(g.key) === null) continue;
    if (!current.has(g.key)) current.set(g.key, new Set());
    for (const r of g.results) current.get(g.key).add(r.id);
  }
  const stale = [];
  for (const [key, ids] of current) if (ids) for (const id of catalog.own?.get(key) ?? []) if (!ids.has(id)) stale.push(id);
  return stale;
}

/** Hechos de los partidos de un grupo → filas de ext_match_events (sin nombres). */
export function mapEvents(eventsFile, fixtureByEf, now = new Date().toISOString()) {
  const rows = [], fixtures = new Set(), seen = new Set();
  for (const [efId, match] of Object.entries(eventsFile?.matches || {})) {
    const fixture = fixtureByEf.get(efId);
    if (!fixture) continue;
    fixtures.add(fixture);
    for (const e of match.events || []) {
      if (!['goal', 'yellow', 'red'].includes(e.kind) || !['home', 'away'].includes(e.side)) continue;
      if (!Number.isInteger(e.ordinal) || e.ordinal < 0 || e.ordinal > 200) continue;
      const minute = Number.isInteger(e.minute) && e.minute >= 0 && e.minute <= 150 ? e.minute : null;
      if (seen.has(`${fixture}:${e.ordinal}`)) continue; // mismo id dos veces rompería el lote entero
      seen.add(`${fixture}:${e.ordinal}`);
      // Clave primaria (fixture_id, ordinal): sin id de texto ni columna source (migración 20261215120000).
      rows.push({ fixture_id: fixture, ordinal: e.ordinal, minute,
        side: e.side, kind: e.kind, player_key: /^[0-9a-f]{32}$/.test(e.player_key || '') ? e.player_key : null, updated_at: now });
    }
  }
  return { rows, fixtures: [...fixtures] };
}

/** Alineaciones de los partidos de un grupo → filas de ext_match_lineups (dorsal + apellido + clave; sin nombres). */
export function mapLineups(eventsFile, fixtureByEf, now = new Date().toISOString()) {
  const rows = [], fixtures = new Set(), seen = new Set(), refs = new Map();
  for (const [efId, match] of Object.entries(eventsFile?.matches || {})) {
    const fixture = fixtureByEf.get(efId);
    if (!fixture || !Array.isArray(match.lineup) || !match.lineup.length) continue;
    fixtures.add(fixture);
    for (const p of match.lineup) {
      if (!['home', 'away'].includes(p.side) || !['starter', 'sub', 'coach'].includes(p.role)) continue;
      if (!Number.isInteger(p.ordinal) || p.ordinal < 0 || p.ordinal > 60) continue;
      const id = `${fixture}:${p.side}:${p.role}:${p.ordinal}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const surname = typeof p.surname === 'string' && p.surname.trim() ? p.surname.trim().slice(0, 40) : null;
      // Clave primaria (fixture_id, side, role, ordinal): sin id de texto ni columna source (migración 20261215120000).
      rows.push({ fixture_id: fixture, side: p.side, role: p.role, ordinal: p.ordinal,
        shirt_number: Number.isInteger(p.number) && p.number >= 0 && p.number <= 99 ? p.number : null, surname,
        player_key: /^[0-9a-f]{32}$/.test(p.player_key || '') ? p.player_key : null, updated_at: now });
      // Clave seudónima → número de ficha (tabla solo de servidor, para que el jugador se conecte eligiéndose).
      if (p.role !== 'coach' && /^[0-9a-f]{32}$/.test(p.player_key || '') && /^[0-9]{1,24}$/.test(String(p.ef_player_id || ''))) {
        refs.set(p.player_key, { player_key: p.player_key, ef_player_id: String(p.ef_player_id), updated_at: now });
      }
    }
  }
  return { rows, fixtures: [...fixtures], refs: [...refs.values()] };
}


// ---------------------------------------------------------------------------------------------------------
// Import mínimo: no reescribir lo que no ha cambiado (antes, millones de UPDATE por noche sin ningún cambio)
// ---------------------------------------------------------------------------------------------------------
const IGNORED_ON_COMPARE = new Set(['updated_at']);
const sameValue = (a, b) => {
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === 'string' && typeof b === 'string' && a !== b && /^\d{4}-\d{2}-\d{2}T/.test(a) && /^\d{4}-\d{2}-\d{2}T/.test(b)) {
    const zone = v => /(Z|[+-]\d{2}:?\d{2})$/.test(v);
    if (zone(a) && zone(b)) return Date.parse(a) === Date.parse(b); // mismo instante con otro formato
  }
  return String(a) === String(b);
};
/** ¿La fila que se va a enviar cambia algo de la guardada? Solo cuentan las columnas que se envían. */
export function rowChanged(row, existing) {
  if (!existing) return true;
  for (const [k, v] of Object.entries(row)) if (!IGNORED_ON_COMPARE.has(k) && !sameValue(v, existing[k])) return true;
  return false;
}
/** Partidos nuevos o con algún dato distinto. */
export function changedRows(rows, currentById) {
  return rows.filter(r => rowChanged(r, currentById.get(r.id)));
}
/** Números de ficha nuevos o distintos (existing: clave → ef_player_id). */
export function changedRefs(refs, existing) {
  return refs.filter(r => existing.get(r.player_key) !== r.ef_player_id);
}

export { linkedStatsRow, reviewLink };

// ---------------------------------------------------------------------------------------------------------
// Supabase
// ---------------------------------------------------------------------------------------------------------
function client() {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Faltan SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en el entorno.');
  return createClient(url, key, { auth: { persistSession: false } });
}
const must = (res, what) => { if (res.error) throw new Error(`${what}: ${res.error.message}`); return res.data; };

const CATALOG_COLUMNS = 'id,season,source,competition,division,group_name,jornada,home_slug,away_slug,home_name,away_name,played,home_goals,away_goals,kickoff_local,kickoff_at';
async function loadCatalog(db, season) {
  // Paginación por clave (id > último), no por desplazamiento: con 150.000 filas, OFFSET agota el tiempo de la consulta.
  const rows = [];
  for (let last = ''; ;) {
    const data = must(await db.from('ext_results').select(CATALOG_COLUMNS)
      .eq('season', season).gt('id', last).order('id').limit(1000), 'Leer ext_results');
    rows.push(...data);
    if (data.length < 1000) break;
    last = data[data.length - 1].id;
  }
  return rows;
}

/** Upsert agrupando por columnas: una fila que no trae una columna nunca la pisa con null. */
async function upsertByShape(db, table, rows, onConflict) {
  const shapes = new Map();
  for (const r of rows) {
    const k = Object.keys(r).sort().join(',');
    if (!shapes.has(k)) shapes.set(k, []);
    shapes.get(k).push(r);
  }
  for (const group of shapes.values()) for (const part of chunks(group, 500)) must(await db.from(table).upsert(part, { onConflict }), `Upsert ${table}`);
}

async function exportLinks(db, file) {
  const data = must(await db.from('stats_links').select('ef_player_path').in('status', ['pending', 'verified']), 'Leer stats_links');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  log(`Fichas conectadas exportadas: ${data.length} → ${file}`);
}

async function importLinked(db, apply) {
  const players = readJson(join(OUT, 'linked-players.json'), null)?.players;
  if (!players) { log('Sin linked-players.json: no hay fichas conectadas que revisar.'); return; }
  const links = must(await db.from('stats_links').select('user_id,ef_player_id,status,verified_at').in('status', ['pending', 'verified']), 'Leer stats_links');
  const counts = { verified: 0, pending: 0, rejected: 0, skipped: 0 };
  const now = new Date().toISOString();
  for (const link of links) {
    const player = players[link.ef_player_id];
    if (!player) { counts.skipped++; continue; } // aún no leída: en la próxima ejecución
    const profile = must(await db.from('profiles').select('full_name,birthdate').eq('id', link.user_id).maybeSingle(), 'Leer perfil');
    const review = reviewLink({ player, profileName: profile?.full_name, birthdate: profile?.birthdate });
    counts[review.status]++;
    if (!apply) continue;
    const patch = { status: review.status, status_reason: review.reason, last_synced_at: now,
      player_keys: review.status === 'verified' ? player.player_keys : [], verified_at: review.status === 'verified' ? (link.verified_at ?? now) : null };
    const res = await db.from('stats_links').update(patch).eq('user_id', link.user_id);
    if (res.error?.code === '23505') { // otra cuenta ya tiene esta ficha verificada
      must(await db.from('stats_links').update({ status: 'rejected', status_reason: 'Esta ficha ya está conectada a otra cuenta.', player_keys: [], last_synced_at: now }).eq('user_id', link.user_id), 'Rechazar conexión');
      continue;
    }
    must(res, 'Actualizar conexión');
    if (review.status === 'verified') must(await db.from('ext_linked_player_stats').upsert(linkedStatsRow(link.user_id, player, now), { onConflict: 'user_id' }), 'Guardar estadísticas');
    else must(await db.from('ext_linked_player_stats').delete().eq('user_id', link.user_id), 'Quitar estadísticas');
  }
  log(`Conexiones: ${JSON.stringify(counts)}`);
}

/**
 * Conservación (decisión del fundador, 27/11/2026): los datos de competición de una temporada se borran cuando ha
 * terminado otra temporada completa. Se guardan la temporada en curso y la anterior; lo más antiguo se elimina
 * (los hechos de partido caen en cascada con ext_results). Las temporadas son códigos numéricos («22», «23»…).
 */
export function oldestSeasonKept(season) {
  return /^\d+$/.test(season) ? String(Number(season) - 1).padStart(season.length, '0') : null;
}

export async function purgeOldSeasons(db, season, apply) {
  const keepFrom = oldestSeasonKept(season);
  if (!keepFrom) return;
  // Casi siempre no hay nada antiguo: se mira una sola fila en vez de contar la tabla entera (agotaba los 8 s de la API, 27/12/2026).
  const some = must(await db.from('ext_results').select('id').eq('source', SOURCE).lt('season', keepFrom).limit(1), 'Buscar temporadas antiguas');
  if (!some?.length) return;
  const count = async query => { const { count: n, error } = await query; if (error || n == null) throw new Error('No se pudo contar antes de borrar: no se borra nada.'); return n; };
  const old = await count(db.from('ext_results').select('id', { count: 'exact', head: true }).eq('source', SOURCE).lt('season', keepFrom));
  const all = await count(db.from('ext_results').select('id', { count: 'exact', head: true }).eq('source', SOURCE));
  if (old / all > 0.7) { log(`Conservación: NO se borra (${old} de ${all} filas): revisa la temporada en football_calendar_state.`); return; }
  if (!apply) { log(`Conservación: se borrarían los datos de elfutbol.co anteriores a la temporada ${keepFrom}.`); return; }
  must(await db.from('ext_results').delete().eq('source', SOURCE).lt('season', keepFrom), 'Borrar temporadas antiguas');
  must(await db.from('official_league_snapshots').delete().like('source_url', `${BASE_URL}/%`).lt('season', keepFrom), 'Borrar clasificaciones antiguas');
  log(`Conservación: borrados los datos de elfutbol.co anteriores a la temporada ${keepFrom}.`);
}

/** Fail closed: no importar si el interruptor falta o no se puede consultar. */
export async function importsSuspended(db) {
  const { data, error } = await db.from('app_flags').select('enabled')
    .eq('key', 'elfutbol_import_suspended').maybeSingle();
  if (error) throw new Error('No se pudo comprobar la suspensión de importaciones.');
  return data?.enabled !== false;
}

export async function main(args = process.argv.slice(2), db = client()) {
  const apply = args.includes('--apply');
  if (await importsSuspended(db)) {
    log('Importaciones suspendidas: pendiente de autorización legal. No se escribe ningún dato.');
    return;
  }
  const exportAt = args.indexOf('--export-links');
  if (exportAt >= 0) return exportLinks(db, args[exportAt + 1] || join(ROOT, '.cache', 'elfutbol', 'linked-request.json'));

  const files = existsSync(join(OUT, 'matches')) ? readdirSync(join(OUT, 'matches')).filter(f => f.endsWith('.json')) : [];
  // Sin Neon y con NEON_ONLY no hay dónde guardar: se para antes de escribir nada, en vez de perder la noche a medias.
  if (apply && !process.env.NEON_DATABASE_URL && process.env.NEON_ONLY === 'true') throw new Error('NEON_ONLY=true sin NEON_DATABASE_URL: no se importa nada.');
  // Sin nada leído (la web no responde) no hay nada que guardar: ni leer el calendario ni recalcular y reescribir el ranking.
  if (!files.length) { log('No se ha leído ningún grupo: no se toca el catálogo.'); return importLinked(db, apply); }

  const state = must(await db.from('football_calendar_state').select('season').eq('id', true).maybeSingle(), 'Leer temporada');
  const season = String(state?.season || '');
  if (!season) throw new Error('Sin temporada en football_calendar_state.');
  const catalogRows = await loadCatalog(db, season);
  const catalog = buildCatalog(catalogRows);
  const currentById = new Map(catalogRows.map(r => [r.id, r]));
  catalogRows.length = 0;
  log(`${apply ? 'IMPORTANDO' : 'SIMULACIÓN (usa --apply para escribir)'} · temporada ${season} · ${catalog.size} partidos oficiales guardados · ${CONSENT_SOURCE_NOTE}`);

  const total = { groups: 0, matched: 0, inserted: 0, duplicates: 0, snapshots: 0, events: 0, lineups: 0, written: 0, unchanged: 0, refsWritten: 0, refsUnchanged: 0, unknownTeams: new Set() };
  const saved = []; // grupos guardados enteros: los únicos que pueden retirar filas «ef-…» sobrantes
  const now = new Date().toISOString();
  const failures = [];
  const neon = await optionalNeonWriter({ apply });
  // Mientras la app lea de Supabase (neon_stats apagado) se escribe en los dos sitios.
  // Solo con NEON_ONLY=true deja Supabase de recibir hechos, alineaciones y ranking.
  const neonOnly = Boolean(neon) && process.env.NEON_ONLY === 'true';
  try {
    for (const file of files) {
      const matchesFile = readJson(join(OUT, 'matches', file));
      if (!matchesFile) continue;
      const g = mapGroup({ matchesFile, standingsFile: readJson(join(OUT, 'standings', file)), catalog, season, now });
      const eventsFile = readJson(join(OUT, 'events', file));
      const ev = mapEvents(eventsFile, g.fixtureByEf, now);
      const lu = mapLineups(eventsFile, g.fixtureByEf, now);
      total.groups++; total.matched += g.stats.matched; total.inserted += g.stats.inserted; total.duplicates += g.stats.duplicates; total.events += ev.rows.length; total.lineups += lu.rows.length;
      g.stats.unknownTeams.forEach(t => total.unknownTeams.add(`${g.division} ${g.group}: ${t}`));
      if (g.snapshot) total.snapshots++;
      if (!apply) { saved.push(g); continue; }
      // Un grupo con datos raros no puede tumbar los demás: se anota y se sigue (cada paso por separado).
      const step = async (what, fn) => { try { await fn(); } catch (e) { failures.push(`${g.division} ${g.group} · ${what}: ${e.message}`); return false; } return true; };
      const toWrite = changedRows(g.results, currentById);
      total.written += toWrite.length; total.unchanged += g.results.length - toWrite.length;
      const resultsOk = await step('partidos', () => upsertByShape(db, 'ext_results', toWrite, 'id'));

      if (g.snapshot) await step('clasificación', async () => must(await db.from('official_league_snapshots').upsert(g.snapshot, { onConflict: 'season,division,group_name' }), 'Guardar clasificación'));
      const neonOk = resultsOk && (!neon || await step('catálogo Neon', () => writeNeonGroup(neon, {
        results: g.results.map(r => ({ ...currentById.get(r.id), ...r, division: g.division, group_name: g.group })), events: ev, lineups: lu,
      })));
      if (neonOk) saved.push(g);
      if (resultsOk && !neonOnly && ev.rows.length) await step('hechos', async () => {
        // Primero se guarda y después se borra lo que ya no está: un corte a mitad nunca deja el partido vacío.
        for (const part of chunks(ev.rows, 500)) must(await db.from('ext_match_events').upsert(part, { onConflict: 'fixture_id,ordinal' }), 'Guardar hechos');
        for (const part of chunks(ev.fixtures, 200)) must(await db.from('ext_match_events').delete().in('fixture_id', part).lt('updated_at', now), 'Borrar hechos antiguos');
      });
      if (resultsOk && !neonOnly && lu.rows.length) await step('alineaciones', async () => {
        // Primero se guarda y después se borra lo que ya no está: un corte a mitad nunca deja el partido vacío.
        for (const part of chunks(lu.rows, 500)) must(await db.from('ext_match_lineups').upsert(part, { onConflict: 'fixture_id,side,role,ordinal' }), 'Guardar alineaciones');
        for (const part of chunks(lu.fixtures, 200)) must(await db.from('ext_match_lineups').delete().in('fixture_id', part).lt('updated_at', now), 'Borrar alineaciones antiguas');
        const known = new Map();
        for (const part of chunks(lu.refs.map(r => r.player_key), 200)) {
          for (const r of must(await db.from('ext_player_refs').select('player_key,ef_player_id').in('player_key', part), 'Leer números de ficha')) known.set(r.player_key, r.ef_player_id);
        }
        const refs = changedRefs(lu.refs, known);
        total.refsWritten += refs.length; total.refsUnchanged += lu.refs.length - refs.length;
        for (const part of chunks(refs, 500)) must(await db.from('ext_player_refs').upsert(part, { onConflict: 'player_key' }), 'Guardar números de ficha');
      });
    }
    if (neon) {
      await pruneNeon(neon, staleOwnRows(catalog, saved), oldestSeasonKept(season));
      // El ranking se calcula siempre en Neon y Supabase solo recibe el resultado: recalcularlo allí agota su CPU.
      try {
        const rows = await neonRankings(neon);
        const seasons = [...new Set(rows.map(r => r.season))];
        if (seasons.length) await publishRankings(db, rows, seasons);
      } catch (e) { failures.push(`ranking: ${e.message}`); }
      // Tamaño de Neon para el aviso del 70 % del espacio gratis. Si falla, no afecta a la carga.
      try {
        const [size] = await neon.query('select pg_database_size(current_database())::text as bytes');
        const { error } = await db.rpc('neon_size_report', { p_bytes: Number(size.bytes) });
        if (error) throw error;
      } catch { log('No se pudo apuntar el tamaño de Neon.'); }
    }
  } finally { if (neon) await neon.close(); }
  log(`Escrituras: partidos ${total.written} (sin cambios, no se tocan: ${total.unchanged}) · números de ficha ${total.refsWritten} (sin cambios: ${total.refsUnchanged})`);
  log(`Grupos: ${total.groups} · partidos emparejados con FCF: ${total.matched} · nuevos: ${total.inserted} · aplazados repetidos: ${total.duplicates} · clasificaciones: ${total.snapshots} · hechos: ${total.events} · alineaciones: ${total.lineups}`);
  const stale = staleOwnRows(catalog, saved);
  log(`Filas «ef-…» sobrantes (duplicados de importaciones anteriores): ${stale.length}${apply ? ' → se borran' : ''}`);
  if (apply && stale.length) {
    try { for (const part of chunks(stale, 200)) must(await db.from('ext_results').delete().in('id', part).eq('source', SOURCE), 'Borrar duplicados'); }
    catch (e) { failures.push(`duplicados: ${e.message}`); }
  }
  if (total.unknownTeams.size) log(`Equipos sin pareja en la FCF (se guardan con id ef…): ${total.unknownTeams.size}. Ejemplos: ${[...total.unknownTeams].slice(0, 5).join(' · ')}`);
  // El ranking de goleadores y titulares (ext_player_totals) lo recalcula pg_cron cada mañana (migración
  // 20261205120000): desde aquí agotaba el tiempo de la API.
  for (const [what, fn] of [['conservación', () => purgeOldSeasons(db, season, apply)], ['fichas conectadas', () => importLinked(db, apply)]]) {
    try { await fn(); } catch (e) { failures.push(`${what}: ${e.message}`); }
  }
  for (const f of failures.slice(0, 30)) log(`::warning::${f}`);
  if (failures.length) log(`Fallos aislados: ${failures.length} (el resto se ha guardado).`);
  // Solo falla la ejecución si el problema es general (BD caída, esquema cambiado…), no por grupos sueltos.
  if (apply && total.groups && failures.length > Math.max(5, total.groups * 0.25)) {
    throw new Error(`Demasiados fallos (${failures.length} en ${total.groups} grupos): revisa el esquema o la conexión.`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(e => { process.stderr.write(`${e.message}\n`); process.exit(1); });
}

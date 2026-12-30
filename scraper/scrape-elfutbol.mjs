#!/usr/bin/env node
// Scraper de elfutbol.co (fútbol base Catalunya) para PlayViu / Athlead.
// Port a Node del scraper Python de referencia (elfutbol-reference.py), con las
// medidas anti-bloqueo de INSTRUCCIONES-ELFUTBOL.md.
//
// Reglas: User-Agent identificable, sin proxies, sin headless, sin fingerprinting.
// Si la web deniega (403 o 3 fallos seguidos en la misma URL), se para todo. Un bloqueo es un «no»:
// nunca se esquiva con proxies ni cambiando de IP (decisión del 27/11/2026).
// Jugadores (casi todos menores): NO se recorren goleadores ni fichas en masa. Los hechos de partido se
// guardan sin nombre, con una clave seudónima (elfutbol-parse.mjs); solo se lee la ficha de los jugadores
// que han conectado su perfil en PlayViu (--linked-players). Secreto de la clave: ELFUTBOL_KEY_SECRET.
//
// Uso:
//   node scrape-elfutbol.mjs --dry-run            robots.txt + cookie challenge, sin scrapear
//   node scrape-elfutbol.mjs [opciones]
// Opciones:
//   --respect-hours / --no-respect-hours   solo 2:00-6:00 hora de España (por defecto activado)
//   --max-requests N       requests de red por sesión (200). Al llegar, guarda progreso y sale con 0
//   --resume               retoma desde .cache/elfutbol/progress.json
//   --no-cache             ignora la cache de 24h al leer (sigue escribiéndola)
//   --categories a,b       slugs de categoría (por defecto: todo el fútbol base)
//   --max-groups N         grupos por categoría (200; juvenil-segona-divisio ya tiene 53)
//   --max-match-details N  fichas de partido jugadas (hechos: goles y tarjetas con minuto) por ejecución,
//                          las más recientes primero y sin repetir las que ya tienen acta (0)
//   --test                 1 categoría, 2 grupos, 2 fichas de partido
//   --linked-players FILE  solo lee las fichas listadas en FILE (jugadores que han dado su consentimiento;
//                          lo genera import-elfutbol.mjs --export-links) y sale
//   --verbose              log de depuración

import { createHash } from 'node:crypto';
import { siteChanged, hasNoActa, parseMatchEvents, parseMatchLineups, parsePlayerUrl, playerKey, rscJornadaByMatch, lineupLabelOf } from './elfutbol-parse.mjs';
import { idFromUrl, ldJsonBlocks, normalizePath, numOrNull, parsePlayerPage } from '../expo/supabase/functions/_shared/elfutbol-player.mjs';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, statSync, appendFileSync, rmSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';

// ---------------------------------------------------------------------------
// CONFIG
// ---------------------------------------------------------------------------
const ROOT = dirname(fileURLToPath(import.meta.url));
const BASE_URL = 'https://elfutbol.co';
const ALLOWED_HOSTS = new Set(['elfutbol.co', 'www.elfutbol.co']);
const USER_AGENT = 'PlayViu-Sync/1.0 (+https://playviu.app; data-sync)';
const ROBOTS_AGENT = 'playviu-sync';
// Cabeceras de navegador normal, pero con nuestro UA identificable.
// Connection: keep-alive no se puede fijar en fetch (cabecera prohibida); undici ya reutiliza la conexión.
const HEADERS = {
  'User-Agent': USER_AGENT,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-ES,es;q=0.9,ca;q=0.8',
  'Accept-Encoding': 'gzip, deflate, br',
};
const BASE_DELAY_MS = 2500;
const MAX_DELAY_MS = 10_000;
const JITTER_MS = 500;
const SUCCESS_STREAK_RESET = 20;
const MAX_ATTEMPTS_PER_URL = 3;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20_000;
const WINDOW_START_H = 2;
const WINDOW_END_H = 6;

const CACHE_DIR = join(ROOT, '.cache', 'elfutbol');
const PAGES_DIR = join(CACHE_DIR, 'pages');
const PROGRESS_FILE = join(CACHE_DIR, 'progress.json');
// Partidos con acta ya leída (persiste entre sesiones). v2 (02/12/2026): relectura de todas las actas para guardar
// «inicial. apellido» y el número de ficha; las de la lista antigua (v1) tienen acta seguro y se releen primero.
const EVENTS_DONE_FILE = join(CACHE_DIR, 'events-done-v2.json');
const LEGACY_DONE_FILE = join(CACHE_DIR, 'events-done.json');
// Partidos jugados sin acta publicada: se reintentan con espera creciente (1, 2, 4… días; máx. 6 intentos) en vez de
// pedirlos en cada carga (el 01/12 eran 2.800 de cada 3.000 peticiones).
const NO_ACTA_FILE = join(CACHE_DIR, 'no-acta.json');
const NO_ACTA_MAX_TRIES = 6;
const OUTPUT_DIR = join(ROOT, 'output', 'elfutbol');
const LOGS_DIR = join(ROOT, 'logs');

const FUTBOL_BASE_CATEGORIES = [
  // Juvenil
  'divisio-honor-juvenil', 'lliga-nacional-juvenil', 'preferent-juvenils',
  'juvenil-primera-divisio', 'juvenil-segona-divisio',
  // Cadete
  'divisio-honor-cadet-s16', 'divisio-honor-cadet-s15', 'preferent-cadet-s16', 'preferent-cadet-s15',
  'cadet-primera-divisio-s16', 'cadet-primera-divisio-s15', 'cadet-segona-divisio-s16', 'cadet-segona-divisio-s15',
  // Infantil
  'divisio-honor-infantil-s14', 'divisio-honor-infantil-s13', 'preferent-infantil-s14', 'preferent-infantil-s13',
  'infantil-primera-divisio-s14', 'infantil-primera-divisio-s13', 'infantil-segona-divisio-s14', 'infantil-segona-divisio-s13',
  // Campeonatos Catalunya
  'campionat-de-catalunya-juvenil', 'campionat-de-catalunya-infantil-s14', 'campionat-de-catalunya-infantil-s13',
  // Fútbol 7 (01/12/2026): alevín, benjamín y prebenjamín (página ?disc=futbol-7)
  'preferent-alevi-s12', 'preferent-alevi-s11', 'primera-divisio-alevi-s12', 'primera-divisio-alevi-s11',
  'segona-divisio-alevi-s12', 'segona-divisio-alevi-s11', 'tercera-divisio-alevi-s12', 'tercera-divisio-alevi-s11',
  'campionat-de-catalunya-alevi-s12', 'campionat-de-catalunya-alevi-s11',
  'preferent-benjami-s10', 'preferent-benjami-s9', 'primera-divisio-benjami-s10', 'primera-divisio-benjami-s9',
  'segona-divisio-benjami-s10', 'segona-divisio-benjami-s9', 'tercera-divisio-benjami-s10', 'tercera-divisio-benjami-s9',
  'campionat-de-catalunya-benjami-s10', 'campionat-de-catalunya-benjami-s9',
  'prebenjami-s8', 'prebenjami-s7',
  // Femenino de base, F11 y F7 (página ?disc=futbol-femeni)
  'preferent-femeni-juvenil', 'primera-divisio-femeni-juvenil', 'segona-divisio-femeni-juvenil', 'campionat-de-catalunya-femeni-juvenil',
  'primera-divisio-femeni-cadet-f11', 'segona-divisio-femeni-cadet-f11', 'campionat-de-catalunya-femeni-cadet-f11',
  'femeni-cadet-f7', 'campionat-de-catalunya-femeni-cadet-f7',
  'preferent-femeni-infantil', 'primera-divisio-femeni-infantil', 'segona-divisio-femeni-infantil', 'femeni-infantil-f11',
  'campionat-de-catalunya-femeni-infantil',
  'preferent-femeni-alevi', 'primera-divisio-femeni-alevi', 'segona-divisio-femeni-alevi', 'campionat-de-catalunya-femeni-alevi',
  'femeni-benjami', 'campionat-de-catalunya-femeni-benjami',
];
// La portada de Catalunya solo enlaza el fútbol 11 masculino; el F7 y el femenino salen con su filtro de disciplina.
const CATALUNYA_PAGES = ['/es/cataluna', '/es/cataluna?disc=futbol-7', '/es/cataluna?disc=futbol-femeni'];

// Rutas que scrapeamos (se comprueban contra robots.txt)
const SCRAPE_PATHS = ['/es/cataluna', '/es/competitions/', '/es/match/'];
const PLAYER_PATHS = ['/es/player/'];
const KEY_SECRET = process.env.ELFUTBOL_KEY_SECRET || '';

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    dryRun: false, verbose: false, respectHours: true, maxRequests: 200, resume: false, cache: true,
    categories: null, maxGroups: 200, maxMatchDetails: 0, test: false, linkedPlayers: null,
  };
  const num = (name, v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${name} necesita un entero >= 0`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--dry-run': opts.dryRun = true; break;
      case '--verbose': opts.verbose = true; break;
      case '--respect-hours': opts.respectHours = true; break;
      case '--no-respect-hours': opts.respectHours = false; break;
      case '--resume': opts.resume = true; break;
      case '--no-cache': opts.cache = false; break;
      case '--test': opts.test = true; break;
      case '--linked-players': opts.linkedPlayers = String(argv[++i] || ''); if (!opts.linkedPlayers) throw new Error('--linked-players necesita un archivo'); break;
      case '--max-requests': opts.maxRequests = num(a, argv[++i]); break;
      case '--max-groups': opts.maxGroups = num(a, argv[++i]); break;
      case '--max-match-details': opts.maxMatchDetails = num(a, argv[++i]); break;
      case '--categories': opts.categories = String(argv[++i] || '').split(',').map(s => s.trim()).filter(Boolean); break;
      default: throw new Error(`Opción desconocida: ${a}`);
    }
  }
  if (opts.test) {
    opts.categories = ['preferent-juvenils'];
    opts.maxGroups = 2;
    opts.maxMatchDetails = 2;
  }
  return opts;
}

// ---------------------------------------------------------------------------
// LOG
// ---------------------------------------------------------------------------
function madridParts(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(p => [p.type, p.value]));
  return { ...parts, hourNum: Number(parts.hour) };
}

function createLogger(verbose) {
  mkdirSync(LOGS_DIR, { recursive: true });
  const p = madridParts();
  const file = join(LOGS_DIR, `elfutbol-${p.year}-${p.month}-${p.day}.log`);
  const write = (level, raw) => {
    if (level === 'DEBUG' && !verbose) return;
    // Los registros de GitHub Actions son públicos: nunca la ficha de un jugador (diría quién tiene cuenta en PlayViu).
    const msg = String(raw).replace(/\/es\/player\/[^\s),]+/g, '/es/player/…');
    appendFileSync(file, `${new Date().toISOString()} [${level}] ${msg}\n`);
    const out = level === 'ERROR' || level === 'WARN' ? process.stderr : process.stdout;
    out.write(level === 'INFO' ? `${msg}\n` : `[${level}] ${msg}\n`);
  };
  return {
    file,
    debug: m => write('DEBUG', m),
    info: m => write('INFO', m),
    warn: m => write('WARN', m),
    error: m => write('ERROR', m),
  };
}

// ---------------------------------------------------------------------------
// ERRORES DE PARADA
// ---------------------------------------------------------------------------
class StopError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}
// kind: 'blocked' (exit 2) · 'down' = la web no responde (exit 3) · 'changed' = responde pero ya no se reconoce (exit 4) · 'limit' / 'hours' (exit 0)
// Todos dejan el progreso guardado y se retoman con --resume.
const DOWN_WAITS_MS = (process.env.ELFUTBOL_DOWN_WAITS_S || '60,300').split(',').map(s => Number(s) * 1000);
const RESUME_MAX_AGE_MS = 30 * 3600 * 1000;

// ---------------------------------------------------------------------------
// HTTP: cache 24h + rate limit adaptativo + jitter + límite + horario
// ---------------------------------------------------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms));

function isChallenge(body) {
  // Página de 337 bytes con "Cargando" que pone la cookie ef_h=1
  return body.length < 500 && body.includes('ef_h');
}

function inWindow() {
  const h = madridParts().hourNum;
  return h >= WINDOW_START_H && h < WINDOW_END_H;
}

function createClient({ log, maxRequests, respectHours, useCache }) {
  const cookies = new Map([['ef_h', '1']]);
  const state = {
    requests: 0, cacheHits: 0, delayMs: BASE_DELAY_MS, baseDelayMs: BASE_DELAY_MS,
    consecutive429: 0, successStreak: 0, lastRequestAt: 0, challenges: 0, robotsSkipped: 0,
  };
  let robotsRules = null;

  // Cache comprimida con gzip (las páginas de temporada completa pesan ~1,7 MB).
  const cacheBase = url => join(PAGES_DIR, createHash('sha1').update(url).digest('hex'));

  function readCache(url) {
    if (!useCache) return null;
    const gz = `${cacheBase(url)}.html.gz`, legacy = `${cacheBase(url)}.html`;
    const f = existsSync(gz) ? gz : existsSync(legacy) ? legacy : null;
    if (!f) return null;
    if (Date.now() - statSync(f).mtimeMs > CACHE_TTL_MS) return null;
    return f === gz ? gunzipSync(readFileSync(f)).toString('utf8') : readFileSync(f, 'utf8');
  }

  function writeCache(url, body) {
    mkdirSync(PAGES_DIR, { recursive: true });
    writeFileSync(`${cacheBase(url)}.html.gz`, gzipSync(body));
    rmSync(`${cacheBase(url)}.html`, { force: true }); // entrada antigua sin comprimir
  }

  async function throttle() {
    if (respectHours && !inWindow()) {
      throw new StopError('hours', `Fuera del horario permitido (${WINDOW_START_H}:00-${WINDOW_END_H}:00 hora de España).`);
    }
    if (state.requests >= maxRequests) {
      throw new StopError('limit', `Límite de ${maxRequests} requests alcanzado.`);
    }
    if (state.lastRequestAt) {
      const jitter = Math.round((Math.random() * 2 - 1) * JITTER_MS);
      const wait = state.lastRequestAt + state.delayMs + jitter - Date.now();
      if (wait > 0) await sleep(wait);
    }
    state.requests++;
    state.lastRequestAt = Date.now();
  }

  async function rawGet(url) {
    await throttle();
    log.debug(`GET ${url} (#${state.requests}, delay ${state.delayMs}ms)`);
    const res = await fetch(url, {
      headers: { ...HEADERS, Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
      redirect: 'follow',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const finalHost = new URL(res.url || url).hostname;
    if (!ALLOWED_HOSTS.has(finalHost)) {
      throw new StopError('blocked', `Redirección fuera de elfutbol.co (${finalHost}). Se para.`);
    }
    for (const c of res.headers.getSetCookie?.() || []) {
      const pair = c.split(';', 1)[0];
      const eq = pair.indexOf('=');
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return { status: res.status, body: await res.text(), retryAfter: Number(res.headers.get('retry-after')) };
  }

  function onSuccess() {
    state.consecutive429 = 0;
    state.successStreak++;
    if (state.successStreak >= SUCCESS_STREAK_RESET && state.delayMs !== state.baseDelayMs) {
      state.delayMs = state.baseDelayMs;
      state.successStreak = 0;
      log.info(`  ${SUCCESS_STREAK_RESET} requests correctos seguidos: delay vuelve a ${state.delayMs}ms`);
    }
  }

  function on429() {
    state.successStreak = 0;
    state.consecutive429++;
    if (state.consecutive429 >= 2) {
      state.delayMs = Math.min(state.delayMs * 2, MAX_DELAY_MS);
      state.consecutive429 = 0;
      log.warn(`  Dos 429 seguidos: delay base sube a ${state.delayMs}ms`);
    }
  }

  // Devuelve el HTML, o null si la página no existe (404/410). Lanza StopError ante denegación.
  async function get(path, { bypassCache = false } = {}) {
    const url = new URL(path, BASE_URL).href;
    if (!ALLOWED_HOSTS.has(new URL(url).hostname)) throw new Error(`URL fuera de elfutbol.co: ${url}`);
    const { pathname, search } = new URL(url);
    if (robotsRules && !isAllowed(robotsRules, pathname + search)) {
      state.robotsSkipped++;
      log.warn(`  robots.txt no permite ${pathname + search}: se omite`);
      return null;
    }
    if (!bypassCache) {
      const cached = readCache(url);
      if (cached != null) {
        state.cacheHits++;
        log.debug(`cache ${url}`);
        return cached;
      }
    }

    let lastReason = '', down = 0;
    // Web caída (5xx o sin red): dos esperas largas y se deja para otro intento; no se insiste.
    const waitDown = async () => {
      if (down >= DOWN_WAITS_MS.length) throw new StopError('down', `elfutbol.co no responde (${lastReason}) en ${url}. Se para y se retomará en el siguiente intento.`);
      const ms = DOWN_WAITS_MS[down++];
      log.warn(`  ${lastReason} en ${url}: espero ${Math.round(ms / 1000)} s (${down}/${DOWN_WAITS_MS.length})`);
      await sleep(ms);
    };
    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_URL; attempt++) {
      let res;
      try {
        res = await rawGet(url);
      } catch (e) {
        if (e instanceof StopError) throw e;
        lastReason = `error de red: ${e.message}`;
        await waitDown();
        attempt--;
        continue;
      }

      if (res.status === 200) {
        if (isChallenge(res.body)) {
          state.challenges++;
          log.debug(`  cookie challenge en ${url}; reintento con ef_h=1`);
          cookies.set('ef_h', '1');
          await sleep(1000);
          continue; // cuenta como intento; 3 challenges seguidos = bloqueo persistente
        }
        onSuccess();
        writeCache(url, res.body);
        return res.body;
      }
      if (res.status === 403 || res.status === 401) {
        throw new StopError('blocked', `HTTP ${res.status} en ${url}: acceso denegado. Se para el scraper.`);
      }
      if (res.status === 404 || res.status === 410) {
        onSuccess();
        log.warn(`  HTTP ${res.status} en ${url}`);
        return null;
      }
      if (res.status === 429) {
        on429();
        const backoff = Number.isFinite(res.retryAfter) && res.retryAfter > 0
          ? Math.min(res.retryAfter * 1000, 120_000)
          : Math.min(30_000, 5000 * attempt);
        lastReason = 'HTTP 429';
        log.warn(`  Rate limited (429), espero ${Math.round(backoff / 1000)}s... (intento ${attempt}/${MAX_ATTEMPTS_PER_URL})`);
        await sleep(backoff);
        continue;
      }
      lastReason = `HTTP ${res.status}`;
      if (res.status >= 500) { await waitDown(); attempt--; continue; }
      log.warn(`  ${lastReason} en ${url} (intento ${attempt}/${MAX_ATTEMPTS_PER_URL})`);
      await sleep(3000);
    }
    throw new StopError('blocked', `Bloqueo persistente: ${MAX_ATTEMPTS_PER_URL} intentos fallidos en ${url} (${lastReason || 'cookie challenge'}). Se para el scraper.`);
  }

  return {
    get, state,
    setBaseDelay(ms) { state.baseDelayMs = state.delayMs = ms; },
    setRobotsRules(rules) { robotsRules = rules; },
  };
}

// ---------------------------------------------------------------------------
// ROBOTS.TXT
// ---------------------------------------------------------------------------
function parseRobots(txt) {
  // Grupos {agents, rules[{allow, path}], crawlDelay}
  const groups = [];
  let cur = null, lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) { cur = { agents: [], rules: [], crawlDelay: null }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === 'allow' || key === 'disallow') {
      if (val) cur.rules.push({ allow: key === 'allow', path: val });
    } else if (key === 'crawl-delay') {
      const n = Number(val);
      if (Number.isFinite(n)) cur.crawlDelay = n;
    }
  }
  const specific = groups.filter(g => g.agents.some(a => a !== '*' && ROBOTS_AGENT.includes(a)));
  const chosen = specific.length ? specific : groups.filter(g => g.agents.includes('*'));
  return {
    rules: chosen.flatMap(g => g.rules),
    crawlDelay: chosen.map(g => g.crawlDelay).find(v => v != null) ?? null,
  };
}

function robotsPatternToRegex(p) {
  const anchored = p.endsWith('$');
  const body = (anchored ? p.slice(0, -1) : p).split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

function isAllowed(rules, path) {
  // La regla más larga gana; en empate, Allow.
  let best = null;
  for (const r of rules) {
    if (!robotsPatternToRegex(r.path).test(path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return best ? best.allow : true;
}

async function checkRobots(client, log, paths, { forceFresh = false } = {}) {
  log.info('Comprobando robots.txt...');
  let txt;
  try {
    txt = await client.get('/robots.txt', { bypassCache: forceFresh }); // cache 24h salvo en --dry-run
  } catch (e) {
    if (e instanceof StopError && e.kind === 'blocked') {
      throw new StopError('blocked', `No se puede leer robots.txt (${e.message}). Se aborta.`);
    }
    throw e;
  }
  if (txt == null) {
    log.info('  robots.txt no existe (404): sin restricciones declaradas.');
    return;
  }
  const { rules, crawlDelay } = parseRobots(txt);
  log.debug(`  robots.txt: ${rules.length} reglas aplicables${crawlDelay != null ? `, crawl-delay ${crawlDelay}s` : ''}`);
  const blocked = paths.filter(p => !isAllowed(rules, p));
  for (const p of paths) log.info(`  ${isAllowed(rules, p) ? 'permitido' : 'BLOQUEADO'}  ${p}`);
  if (blocked.length) {
    throw new StopError('blocked', `robots.txt bloquea rutas que necesitamos: ${blocked.join(', ')}. Se aborta.`);
  }
  client.setRobotsRules(rules); // a partir de aquí cada URL se comprueba antes de pedirla
  if (crawlDelay != null && crawlDelay * 1000 > BASE_DELAY_MS) {
    client.setBaseDelay(Math.min(crawlDelay * 1000, 60_000));
    log.info(`  Crawl-delay de robots.txt: delay base = ${crawlDelay}s`);
  }
}

// ---------------------------------------------------------------------------
// PARSERS (misma lógica que el Python, sobre cheerio)
// ---------------------------------------------------------------------------

function rscChunks($) {
  // self.__next_f.push([1,"..."]) → contenido de string JS decodificado
  const out = [];
  $('script').each((_, el) => {
    const txt = $(el).text();
    for (const m of txt.matchAll(/self\.__next_f\.push\(\[1,"(.*?)"\]\)/gs)) {
      try { out.push(JSON.parse(`"${m[1]}"`)); } catch { out.push(m[1]); }
    }
  });
  return out;
}

function parseStandings($) {
  const standings = [];
  for (const data of ldJsonBlocks($)) {
    if (data?.['@type'] !== 'ItemList') continue;
    for (const item of data.itemListElement || []) {
      const team = item.item || {};
      const teamUrl = team.url || '';
      standings.push({
        position: item.position ?? null,
        team_name: team.name ?? null,
        team_url: teamUrl,
        team_ef_id: idFromUrl(teamUrl),
      });
    }
  }
  // Tabla renderizada (Pos, Equipo, PJ, G, E, P, GF, GC, DG, Pts): añade los números por equipo
  const table = $('table').filter((_, t) => /Pts/.test($(t).find('thead').text())).first();
  const cols = table.find('thead th').map((_, th) => $(th).text().trim()).get();
  const keys = { PJ: 'played', G: 'won', E: 'drawn', P: 'lost', GF: 'goals_for', GC: 'goals_against', DG: 'goal_diff', Pts: 'points' };
  table.find('tbody tr').each((_, tr) => {
    const td = $(tr).children('td');
    const id = idFromUrl(normalizePath($(td[cols.indexOf('Equipo')]).find('a').attr('href')));
    let row = standings.find(s => s.team_ef_id === id);
    if (!row && id) {
      row = { position: numOrNull($(td[0]).text()), team_name: $(td[cols.indexOf('Equipo')]).text().trim() || null, team_url: null, team_ef_id: id };
      standings.push(row);
    }
    if (!row) return;
    for (const [col, key] of Object.entries(keys)) if (cols.includes(col)) row[key] = numOrNull($(td[cols.indexOf(col)]).text());
  });
  return standings;
}

function parseRscMatches($) {
  const matches = [];
  for (const decoded of rscChunks($)) {
    for (const m of decoded.matchAll(/\[(\{"away_logo".*?\}(?:,\{"away_logo".*?\})*)\]/g)) {
      let arr;
      try { arr = JSON.parse(`[${m[1]}]`); } catch { continue; }
      for (const x of arr) {
        matches.push({
          home_team: x.home_team ?? null,
          away_team: x.away_team ?? null,
          home_score: x.home_score ?? null,
          away_score: x.away_score ?? null,
          home_logo: x.home_logo ?? null,
          away_logo: x.away_logo ?? null,
          home_team_ef_id: x.home_team_public_id ?? null,
          away_team_ef_id: x.away_team_public_id ?? null,
          match_ef_id: x.match_public_id ?? null,
          match_path: x.match_path ?? null,
          jornada: x.jornada ?? null,
          status: x.status ?? null,
          result: x.result ?? null,
          date: x.day_date ?? null,
          time: x.time ?? null,
        });
      }
    }
  }
  return matches.length ? matches : parseRscMatchRows(rscChunks($).join(''));
}

// Formato actual de elfutbol.co (nov 2026): cada partido es un elemento RSC
// ["$","$Lxx","<id>",{homeSlug, awaySlug, href, starName, children:[...]}] bajo una cabecera
// "Jornada N". Partes de la fila pueden venir diferidas ("$L6e" → línea RSC "6e:[...]"), así que
// se recorta el elemento por corchetes, se resuelven las referencias y se recorre como árbol.
// El formato antiguo (arrays con away_logo) queda como primer intento.
function matchBracket(s, from) {
  let depth = 0, inStr = false;
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') { if (--depth === 0) return i; }
  }
  return -1;
}

function createRscResolver(rsc) {
  const lines = new Map();
  const lineAt = id => {
    if (!lines.has(id)) {
      const m = new RegExp(`(?:^|\\n)${id}:\\[`).exec(rsc);
      let val = null;
      if (m) {
        const start = m.index + m[0].length - 1, end = matchBracket(rsc, start);
        if (end > 0) { try { val = JSON.parse(rsc.slice(start, end + 1)); } catch { /* línea no JSON */ } }
      }
      lines.set(id, val);
    }
    return lines.get(id);
  };
  const resolve = (node, depth = 0) => {
    if (depth > 8) return node;
    if (typeof node === 'string') {
      const ref = node.match(/^\$L([0-9a-f]+)$/);
      const target = ref && lineAt(ref[1]);
      return target ? resolve(target, depth + 1) : node;
    }
    if (Array.isArray(node)) {
      // ["$", tipo, key, props]: el tipo ("$L48") es un componente cliente, no se resuelve
      if (node[0] === '$' && node.length === 4) return ['$', node[1], node[2], resolve(node[3], depth)];
      return node.map(n => resolve(n, depth));
    }
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, resolve(v, depth)]));
    }
    return node;
  };
  return resolve;
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    if (node[0] === '$' && node.length === 4) return textOf(node[3]?.children);
    return node.map(textOf).join('');
  }
  return '';
}

function walkElements(node, fn) {
  if (Array.isArray(node)) {
    if (node[0] === '$' && node.length === 4 && node[3] && typeof node[3] === 'object') {
      fn(node[3]);
      walkElements(node[3].children, fn);
      walkElements(node[3].fallback, fn);
    } else node.forEach(n => walkElements(n, fn));
  }
}

function parseRscMatchRows(rsc) {
  const matches = [];
  const resolve = createRscResolver(rsc);
  const jornadaOf = rscJornadaByMatch(rsc);
  const seen = new Set();
  for (const hm of rsc.matchAll(/"homeSlug":"\d+"/g)) {
    const start = rsc.lastIndexOf('["$","$L', hm.index);
    const end = start >= 0 ? matchBracket(rsc, start) : -1;
    if (end < 0) continue;
    let el;
    try { el = resolve(JSON.parse(rsc.slice(start, end + 1))); } catch { continue; }
    const props = el[3] || {};
    const href = props.href || null;
    if (!href?.startsWith('/es/match/') || seen.has(href)) continue;
    seen.add(href);

    const star = String(props.starName || '').split(' – ');
    const texts = [], scores = [];
    let noResult = false, label = null, dayMonth = null, rowJornada = null;
    const teamLogos = [null, null];
    walkElements(props.children, p => {
      if (/No tenemos el resultado/i.test(`${p.title || ''} ${p['aria-label'] || ''}`)) noResult = true;
      const cls = String(p.className || '');
      if (cls.includes('leading-tight') && (typeof p.children === 'number' || /^\d+$/.test(String(p.children)))) scores.push(Number(p.children));
      if (Array.isArray(p.children) && p.children[0] === 'J' && /^\d+$/.test(String(p.children[1]))) rowJornada = Number(p.children[1]);
      if (typeof p.children === 'string') texts.push(p.children);
      else if (Array.isArray(p.children) && p.children[0] !== '$') {
        for (const c of p.children) if (typeof c === 'string') texts.push(c); // p. ej. ["20:00", <span>15-12</span>]
      }
      // bloque de equipo: contiene el nombre y, si lo hay, el escudo
      const t = textOf(p.children);
      for (const i of [0, 1]) {
        if (star[i] && t.endsWith(star[i]) && t.length < star[i].length + 8 && !teamLogos[i]) {
          let src = null;
          walkElements(p.children, q => { if (!src && typeof q.src === 'string' && q.src.startsWith('https://media.elfutbol.co/')) src = q.src; });
          if (src) teamLogos[i] = src;
        }
      }
    });
    for (const t of texts) {
      if (!label && (/^(FT|HT|LIVE|APL|SUSP|POSP|AP)$/i.test(t) || /^\d{1,2}:\d{2}$/.test(t))) label = t;
      if (!dayMonth && /^\d{1,2}-\d{1,2}$/.test(t)) dayMonth = t;
    }
    const isTime = /^\d{1,2}:\d{2}$/.test(label || '');
    const season = props.season || null;
    let dateIso = null;
    const dm = (dayMonth || '').match(/^(\d{1,2})-(\d{1,2})$/);
    if (dm && season) {
      const month = Number(dm[2]);
      const year = 2000 + Number(month >= 7 ? String(season).slice(0, 2) : String(season).slice(2));
      dateIso = `${year}-${String(month).padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
    }
    const [hs, as] = scores.length >= 2 ? scores : [null, null];
    matches.push({
      home_team: star[0] || null,
      away_team: star[1] || null,
      home_score: noResult ? null : hs,
      away_score: noResult ? null : as,
      home_logo: teamLogos[0],
      away_logo: teamLogos[1],
      home_team_ef_id: props.homeSlug ?? null,
      away_team_ef_id: props.awaySlug ?? null,
      match_ef_id: idFromUrl(href),
      match_path: href,
      jornada: rowJornada ?? jornadaOf.get(idFromUrl(href)) ?? null,
      status: noResult ? 'no_result' : isTime ? 'scheduled' : (label ?? (hs != null ? 'played' : 'unscheduled')), // sin fecha ni resultado: la web solo muestra la jornada
      result: !noResult && hs != null && as != null ? `${hs}-${as}` : null,
      date: dateIso ?? dayMonth,
      time: isTime ? label : null,
    });
  }
  return matches;
}

function parseMatchDetail($) {
  for (const data of ldJsonBlocks($)) {
    if (data?.['@type'] !== 'SportsEvent') continue;
    const home = data.homeTeam || {}, away = data.awayTeam || {}, location = data.location || {};
    const score = String(data.description || '').match(/(\d+)-(\d+)/);
    return {
      name: data.name ?? null,
      url: data.url ?? null,
      start_date: data.startDate ?? null,
      home_team: home.name ?? null,
      home_team_url: home.url ?? null,
      away_team: away.name ?? null,
      away_team_url: away.url ?? null,
      home_score: score ? Number(score[1]) : null,
      away_score: score ? Number(score[2]) : null,
      stadium: location.name ?? null,
      stadium_url: location.url ?? null,
      region: location.address?.addressRegion ?? null,
    };
  }
  return null;
}

// Página de jugador (formato nov 2026). Se lee el HTML renderizado como árbol DOM:
// React entrega partes en streaming como <template id="P:x"> que rellena con segmentos ocultos
// id="S:x"; primero se recolocan esos segmentos y luego se leen las secciones.
// Por minimización NO se guardan altura ni país de nacimiento (datos personales de menores).


function parseMatchLinks($) {
  const links = new Set();
  $('a[href]').each((_, el) => {
    const p = normalizePath($(el).attr('href'));
    if (p?.startsWith('/es/match/')) links.add(p);
  });
  return [...links];
}

const titleCase = s => s.toLowerCase().replace(/(^|[^a-zà-ÿ])([a-zà-ÿ])/g, (_, a, b) => a + b.toUpperCase());

function parseCompetitionGroups($, categorySlug) {
  const prefix = `/es/competitions/${categorySlug}/`;
  const links = new Set();
  $('a[href]').each((_, el) => {
    const p = normalizePath($(el).attr('href'));
    if (p?.startsWith(prefix) && p.length > prefix.length) links.add(p);
  });
  return [...links].sort().map(path => {
    const last = path.split('/').filter(Boolean).pop();
    return {
      path,
      name: titleCase(last.replace(/--[^-]*$/, '').replace(/-/g, ' ')),
      ef_id: idFromUrl(last),
    };
  });
}

// ---------------------------------------------------------------------------
// PROGRESO Y SALIDA
// ---------------------------------------------------------------------------
const writeJson = (file, data) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
};
const readJson = (file, fallback) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
};
const fileSafe = s => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

const groupKey = path => { // «/es/competitions/<slug>/<grupo>» → nombre de archivo
  const [slug, ...rest] = path.slice('/es/competitions/'.length).split('/');
  return `${fileSafe(slug)}-${fileSafe(rest.join('_'))}`;
};

function loadProgress(resume, log) {
  const fresh = { started_at: new Date().toISOString(), updated_at: null, finished: false, completed_groups: [] };
  if (!resume) return fresh;
  const prev = readJson(PROGRESS_FILE, null);
  if (!prev) { log.info('Sin progreso previo: empieza una sesión nueva.'); return fresh; }
  if (prev.finished) { log.info('La sesión anterior terminó completa: empieza una sesión nueva.'); return fresh; }
  if (!(Date.now() - Date.parse(prev.started_at) < RESUME_MAX_AGE_MS)) { log.info('El progreso guardado es antiguo: empieza una sesión nueva.'); return fresh; }
  // Un grupo solo cuenta como hecho si su archivo sigue aquí: de él salen las actas pendientes.
  prev.completed_groups = (prev.completed_groups || []).filter(p => existsSync(join(OUTPUT_DIR, 'matches', `${groupKey(p)}.json`)));
  if (!prev.completed_groups.length) { log.info('Progreso sin archivos: empieza una sesión nueva.'); return fresh; }
  log.info(`Retomando sesión del ${prev.started_at}: ${prev.completed_groups.length} grupos ya hechos.`);
  return { ...fresh, ...prev };
}

function saveProgress(progress) {
  progress.updated_at = new Date().toISOString();
  writeJson(PROGRESS_FILE, progress);
}

function mergeTeams(teams, group) {
  const put = (id, data) => {
    if (!id) return;
    const key = String(id);
    const cur = teams[key] || { ef_id: key };
    for (const [k, v] of Object.entries(data)) if (v != null && v !== '' && cur[k] == null) cur[k] = v;
    teams[key] = cur;
  };
  for (const s of group.standings) put(s.team_ef_id, { name: s.team_name, url: s.team_url });
  for (const m of group.matches) {
    put(m.home_team_ef_id, { name: m.home_team, logo: m.home_logo });
    put(m.away_team_ef_id, { name: m.away_team, logo: m.away_logo });
  }
}

// ---------------------------------------------------------------------------
// SCRAPE
// ---------------------------------------------------------------------------
async function scrapeGroup(client, log, groupPath) {
  log.info(`  Clasificación: ${groupPath}`);
  const html = await client.get(groupPath);
  if (!html) return { standings: [], matches: [], match_links: [] };
  const $ = cheerio.load(html);
  const standings = parseStandings($);

  log.info('  Resultados...');
  const resultsHtml = await client.get(`${groupPath}?tab=results&results=all`); // temporada completa ("Ver todos")
  let matchLinks = [], matches = [];
  if (resultsHtml) {
    const $r = cheerio.load(resultsHtml);
    matchLinks = parseMatchLinks($r);
    matches = parseRscMatches($r);
  }
  if (!matches.length) matches = parseRscMatches($);
  return { standings, matches, match_links: matchLinks };
}

async function scrapeAll(client, log, opts, progress) {
  const categories = opts.categories?.length ? opts.categories : FUTBOL_BASE_CATEGORIES;
  log.info('Páginas de competiciones de Catalunya (F11, F7 y femenino)...');
  const catHtml = await client.get('/es/cataluna');
  if (!catHtml) throw new StopError('blocked', 'No se puede acceder a /es/cataluna.');
  // F7 y femenino: si su página falla, se sigue con lo demás (sus grupos salen vacíos ese día).
  const extra = [];
  for (const p of CATALUNYA_PAGES.slice(1)) { const h = await client.get(p); if (h) extra.push(h); else log.info(`  Sin respuesta: ${p}`); }
  const $cat = cheerio.load([catHtml, ...extra].join('\n'));

  const competitions = categories.map(slug => ({ slug, groups: parseCompetitionGroups($cat, slug) }));
  writeJson(join(OUTPUT_DIR, 'competitions.json'), {
    scraped_at: new Date().toISOString(), source: 'elfutbol.co', competitions,
  });

  const teamsFile = join(OUTPUT_DIR, 'teams.json');
  const teams = opts.resume ? readJson(teamsFile, {}).teams || {} : {};
  const done = new Set(progress.completed_groups);
  let scraped = 0, skipped = 0, empty = 0;
  // Una prueba corta (--category, --max-groups) no enseña todos los grupos: ahí no se compara el índice.
  const listed = competitions.reduce((n, c) => n + c.groups.length, 0);
  const checkSite = () => {
    const why = siteChanged({ listed, read: scraped, empty, expected: opts.categories?.length ? 0 : 100 });
    if (!why) return;
    progress.completed_groups = []; // se vuelve a leer entero cuando esté arreglado
    throw new StopError('changed', `elfutbol.co ha cambiado su web: ${why}. No se da el día por hecho y no se borra nada.`);
  };
  checkSite();

  try {
    for (const { slug, groups } of competitions) {
      log.info(`\n=== ${slug} ===`);
      if (!groups.length) { log.info('  Sin grupos'); continue; }
      log.info(`  ${groups.length} grupos`);

      for (const group of groups.slice(0, opts.maxGroups)) {
        if (done.has(group.path)) { skipped++; log.debug(`  ya hecho: ${group.path}`); continue; }
        log.info(`\n  --- ${group.name} ---`);
        const result = await scrapeGroup(client, log, group.path);

        const key = groupKey(group.path);
        const meta = { competition: slug, group: group.name, group_ef_id: group.ef_id, path: group.path, scraped_at: new Date().toISOString(), source: 'elfutbol.co' };
        writeJson(join(OUTPUT_DIR, 'standings', `${key}.json`), { ...meta, standings: result.standings });
        writeJson(join(OUTPUT_DIR, 'matches', `${key}.json`), {
          ...meta, match_count: result.match_links.length, matches: result.matches,
        });
        mergeTeams(teams, result);
        if (!result.matches.length && !result.standings.length) empty++;

        progress.completed_groups.push(group.path);
        done.add(group.path);
        saveProgress(progress);
        scraped++;
      }
    }
  } finally {
    writeJson(teamsFile, { updated_at: new Date().toISOString(), source: 'elfutbol.co', total: Object.keys(teams).length, teams });
    log.info(`\nGrupos scrapeados en esta ejecución: ${scraped} (saltados por progreso: ${skipped}). Equipos: ${Object.keys(teams).length}`);
  }
  checkSite();
  progress.groups_finished = true; // de aquí en adelante solo quedan actas
  saveProgress(progress);
  if (opts.maxMatchDetails > 0) await scrapeMatchEvents(client, log, opts);
}

// Hechos de partido (goles y tarjetas con minuto) de los partidos jugados, los más recientes primero.
// Se guardan SIN nombre: solo lado, minuto, tipo y la clave seudónima del jugador. Un partido sin acta se
// reintenta en otra ejecución; uno con acta no se vuelve a pedir (EVENTS_DONE_FILE).
async function scrapeMatchEvents(client, log, opts) {
  if (!KEY_SECRET) log.warn('Sin ELFUTBOL_KEY_SECRET: los hechos se guardan sin clave de jugador (nunca se podrán vincular).');
  const done = new Set(readJson(EVENTS_DONE_FILE, []));
  const legacy = new Set(readJson(LEGACY_DONE_FILE, []));
  const noActa = readJson(NO_ACTA_FILE, {});
  const nowMs = Date.now();
  const waiting = id => {
    const r = noActa[id];
    if (!r) return false;
    if (r.n >= NO_ACTA_MAX_TRIES) return true;
    return nowMs - Date.parse(r.at) < 86_400_000 * 2 ** Math.max(0, r.n - 1);
  };
  const matchesDir = join(OUTPUT_DIR, 'matches');
  const candidates = [];
  let backoff = 0;
  for (const file of existsSync(matchesDir) ? readdirSync(matchesDir) : []) {
    const group = readJson(join(matchesDir, file), null);
    for (const m of group?.matches || []) {
      const played = m.home_score != null && m.away_score != null && m.status !== 'no_result';
      if (!played || !m.match_ef_id || !m.match_path || done.has(m.match_ef_id)) continue;
      if (waiting(m.match_ef_id)) { backoff++; continue; }
      candidates.push({ ...m, file });
    }
  }
  // Primero las actas antiguas (tienen acta: relectura útil), después las más recientes.
  candidates.sort((a, b) => (legacy.has(b.match_ef_id) - legacy.has(a.match_ef_id)) || String(b.date || '').localeCompare(String(a.date || '')));
  const todo = candidates.slice(0, opts.maxMatchDetails);
  log.info(`\n=== Hechos de partido: ${todo.length} de ${candidates.length} pendientes ===`);
  log.info(`  Relectura pendiente: ${candidates.filter(m => legacy.has(m.match_ef_id)).length} · sin acta en espera: ${backoff}`);
  const byFile = new Map();
  try {
    for (const m of todo) {
      const html = await client.get(m.match_path);
      if (!html) continue;
      const $ = cheerio.load(html);
      if (hasNoActa($)) {
        log.debug(`  sin acta: ${m.match_ef_id}`);
        noActa[m.match_ef_id] = { n: (noActa[m.match_ef_id]?.n || 0) + 1, at: new Date().toISOString() };
        continue;
      }
      delete noActa[m.match_ef_id];
      const detail = parseMatchDetail($);
      const events = parseMatchEvents($).map(({ name, ...e }) => ({
        ...e, player_key: playerKey(KEY_SECRET, e.side === 'home' ? m.home_team_ef_id : m.away_team_ef_id, name),
      }));
      const out = byFile.get(m.file) || readJson(join(OUTPUT_DIR, 'events', m.file), null) || { source: 'elfutbol.co', matches: {} };
      // Alineación: dorsal + primer apellido + clave seudónima (la del jugador en ese equipo); el nombre completo no sale de aquí.
      const lineup = parseMatchLineups($).map(({ name, ...e }) => ({
        ...e, surname: lineupLabelOf(name), // «M. Ginés» (decisión 01/12/2026)
        player_key: e.role === 'coach' ? null : playerKey(KEY_SECRET, e.side === 'home' ? m.home_team_ef_id : m.away_team_ef_id, name),
      }));
      out.matches[m.match_ef_id] = {
        start_date: detail?.start_date ?? null, stadium: detail?.stadium ?? null, scraped_at: new Date().toISOString(), events, lineup,
      };
      byFile.set(m.file, out);
      done.add(m.match_ef_id);
    }
  } finally {
    for (const [file, out] of byFile) writeJson(join(OUTPUT_DIR, 'events', file), out);
    writeJson(EVENTS_DONE_FILE, [...done]);
    writeJson(NO_ACTA_FILE, noActa);
    log.info(`  Partidos con hechos leídos en esta ejecución: ${[...byFile.values()].reduce((n, o) => n + Object.keys(o.matches).length, 0)}`);
  }
}

// Fichas de los jugadores que han conectado su perfil en PlayViu (y solo de ellos). La lista la genera
// import-elfutbol.mjs --export-links desde Supabase. Se guarda nombre, estadísticas, trayectoria y las claves
// seudónimas de cada equipo, para que el importador verifique la conexión y una sus hechos de partido.
async function scrapeLinkedPlayers(client, log, opts) {
  if (!KEY_SECRET) throw new StopError('blocked', 'Falta ELFUTBOL_KEY_SECRET: sin él no se pueden unir los hechos del jugador.');
  const list = readJson(opts.linkedPlayers, null);
  if (!Array.isArray(list)) throw new StopError('blocked', `No se puede leer ${opts.linkedPlayers}.`);
  const out = {};
  for (const item of list) {
    const ref = parsePlayerUrl(item?.ef_player_path);
    if (!ref) continue;
    const html = await client.get(ref.path);
    const p = html && parsePlayerPage(cheerio.load(html));
    if (!p) { out[ref.id] = { found: false }; continue; }
    const teams = new Set([p.current_team?.ef_id, ...p.career.map(c => c.team_ef_id)].filter(Boolean));
    out[ref.id] = { found: true, ...p, player_keys: [...teams].map(t => playerKey(KEY_SECRET, t, p.name)).filter(Boolean) };
  }
  writeJson(join(OUTPUT_DIR, 'linked-players.json'), { updated_at: new Date().toISOString(), source: 'elfutbol.co', players: out });
  log.info(`  Fichas conectadas leídas: ${Object.keys(out).length}`);
}

async function dryRun(client, log, opts) {
  log.info('=== DRY RUN: robots.txt + cookie challenge (sin scrapear datos) ===');
  await checkRobots(client, log, [...SCRAPE_PATHS, ...PLAYER_PATHS], { forceFresh: true });
  log.info('Comprobando cookie challenge en /es/cataluna...');
  const html = await client.get('/es/cataluna', { bypassCache: true });
  if (!html) throw new StopError('blocked', '/es/cataluna no devuelve contenido.');
  const $ = cheerio.load(html);
  const groups = FUTBOL_BASE_CATEGORIES.reduce((n, slug) => n + parseCompetitionGroups($, slug).length, 0);
  log.info(`  OK: ${html.length} bytes; challenges superados: ${client.state.challenges}; enlaces de grupos de fútbol base detectados: ${groups}`);
  log.info(`  Horario: ahora son las ${madridParts().hour}:${madridParts().minute} en España; ventana ${WINDOW_START_H}:00-${WINDOW_END_H}:00 ${inWindow() ? '(dentro)' : '(fuera: una ejecución real con --respect-hours saldría sin scrapear)'}`);
}

// ---------------------------------------------------------------------------
// MAIN
// ---------------------------------------------------------------------------
async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (e) { process.stderr.write(`${e.message}\n`); process.exit(1); }

  const log = createLogger(opts.verbose);
  mkdirSync(PAGES_DIR, { recursive: true });
  mkdirSync(OUTPUT_DIR, { recursive: true });
  log.debug(`Opciones: ${JSON.stringify(opts)} · log: ${log.file}`);

  // El dry-run solo hace 2 requests de comprobación: no se limita por horario.
  if (!opts.dryRun && opts.respectHours && !inWindow()) {
    const p = madridParts();
    log.info(`Fuera del horario permitido (${WINDOW_START_H}:00-${WINDOW_END_H}:00 España; ahora ${p.hour}:${p.minute}). No se hace nada. Usa --no-respect-hours para forzar.`);
    return 0;
  }

  const client = createClient({ log, maxRequests: opts.maxRequests, respectHours: opts.respectHours && !opts.dryRun, useCache: opts.cache });
  // La lectura de fichas conectadas no toca el progreso de los grupos.
  const progress = opts.dryRun || opts.linkedPlayers ? null : loadProgress(opts.resume, log);
  const onSigint = () => {
    if (progress) saveProgress(progress);
    log.warn('Interrumpido. Progreso guardado; retoma con --resume.');
    process.exit(130);
  };
  process.on('SIGINT', onSigint);

  let code = 0;
  try {
    if (opts.dryRun) {
      await dryRun(client, log, opts);
    } else {
      await checkRobots(client, log, opts.linkedPlayers ? PLAYER_PATHS : SCRAPE_PATHS);
      if (opts.linkedPlayers) {
        await scrapeLinkedPlayers(client, log, opts);
      } else {
        await scrapeAll(client, log, opts, progress);
      }
      if (progress) { progress.finished = true; saveProgress(progress); }
      log.info('Sesión completa.');
    }
  } catch (e) {
    if (!(e instanceof StopError)) throw e;
    if (progress) saveProgress(progress);
    if (e.kind === 'blocked' || e.kind === 'down' || e.kind === 'changed') {
      log.error(e.message);
      code = e.kind === 'down' ? 3 : e.kind === 'changed' ? 4 : 2;
    } else {
      log.info(`${e.message} Progreso guardado en ${PROGRESS_FILE}. Retoma con: node scrape-elfutbol.mjs --resume`);
    }
  } finally {
    const s = client.state;
    log.info(`Requests de red: ${s.requests} · desde cache: ${s.cacheHits} · cookie challenges: ${s.challenges} · omitidas por robots: ${s.robotsSkipped} · log: ${log.file}`);
  }
  return code;
}

main().then(code => process.exit(code), e => {
  process.stderr.write(`Error inesperado: ${e.stack || e.message}\n`);
  process.exit(1);
});

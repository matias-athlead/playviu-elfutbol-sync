// Funciones puras de elfutbol.co compartidas por el scraper y el importador (testeadas en tests/elfutbol.test.mjs).
//
// Privacidad (decisión del 27/11/2026): los hechos de partido se guardan SIN nombres. Cada hecho lleva una
// clave seudónima del jugador = HMAC(secreto, id del equipo | nombre normalizado). Solo si ese jugador conecta
// su perfil en PlayViu (consentimiento) se calcula la misma clave a partir de su ficha y su nombre aparece.
import { createHmac } from 'node:crypto';
import { normName, parsePlayerUrl } from '../expo/supabase/functions/_shared/elfutbol-player.mjs';

export { nameTokens, normName, namesMatch, parsePlayerUrl } from '../expo/supabase/functions/_shared/elfutbol-player.mjs';

/** Clave seudónima de un jugador en un equipo. Sin secreto, equipo o nombre → null (el hecho queda anónimo). */
export function playerKey(secret, teamEfId, name) {
  const n = normName(name);
  if (!secret || !teamEfId || !n) return null;
  return createHmac('sha256', secret).update(`${teamEfId}|${n}`).digest('hex').slice(0, 32);
}

/** Nombre de equipo normalizado para emparejar elfutbol ↔ FCF («Santjoanenc, C.P. A» = «SANTJOANENC, C.P. A»). */
export const normTeam = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Slug de una división FCF («CADET PRIMERA DIVISIÓ S15» → «cadet-primera-divisio-s15»), como el de elfutbol. */
export const divisionSlug = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const ICON_KIND = { sports_soccer: 'goal' };

/**
 * Hechos de la sección «Eventos del partido» de una ficha de partido (formato nov 2026):
 * cada fila es una rejilla [local | minuto | visitante]; el lado con contenido es el del jugador.
 * Icono sports_soccer = gol; rectángulo de color = tarjeta (rojo si su clase lo indica, si no amarilla).
 * Devuelve [{ ordinal, minute, side, kind, name }] — `name` SOLO para calcular la clave; nunca se guarda.
 */
export function parseMatchEvents($) {
  const heading = $('h3').filter((_, h) => $(h).text().trim() === 'Eventos del partido').first();
  if (!heading.length) return [];
  const list = heading.parent().next();
  const events = [];
  list.find('div.grid').each((_, row) => {
    const cells = $(row).children();
    if (cells.length !== 3) return;
    const minute = Number($(cells[1]).text().trim().replace(/'.*$/, '').replace(/\+.*$/, ''));
    for (const [side, cell] of [['home', cells[0]], ['away', cells[2]]]) {
      const c = $(cell);
      if (!c.children().length) continue;
      const name = c.find('span[title]').first().text().trim();
      const icon = c.find('.material-symbols-outlined').first().text().trim();
      const card = c.find('span.inline-block').first();
      let kind = null;
      if (icon) kind = ICON_KIND[icon] ?? null;
      else if (card.length) kind = /red|error/i.test(card.attr('class') || '') ? 'red' : 'yellow';
      if (!kind) continue; // cambios y otros hechos: fuera
      events.push({ ordinal: events.length, minute: Number.isFinite(minute) ? minute : null, side, kind, name });
    }
  });
  return events;
}

/** ¿La ficha avisa de que la federación aún no ha publicado el acta? Entonces se reintenta otro día. */
export const hasNoActa = $ => /Este partido no tiene acta/.test($('body').text());

const SURNAME_PARTICLES = new Set(['de', 'del', 'la', 'las', 'los', 'el', 'van', 'von', 'der', 'da', 'di', 'do', 'dos', 'das', 'le', 'i', 'y', 'mac', 'st.']);

/**
 * Primer apellido de un nombre del acta («Ginés Mauri, Marc» → «Ginés»; «De la Fuente López, Juan» → «De la Fuente»).
 * Decisión del fundador (29/11/2026): sin cuenta, la alineación muestra dorsal + apellido; nunca el nombre de pila.
 * Sin coma no se sabe qué parte es el apellido (podría ser el nombre de pila, «Iker»): null y se muestra solo el dorsal.
 */
export function surnameOf(name) {
  const raw = String(name || '').trim().replace(/\s+/g, ' ');
  if (!raw || !raw.includes(',')) return null;
  const words = raw.split(',')[0].trim().split(' ').filter(Boolean);
  const out = [];
  for (const w of words) {
    out.push(w);
    if (!SURNAME_PARTICLES.has(w.toLowerCase())) break;
  }
  return out.join(' ').slice(0, 40) || null;
}

/**
 * Etiqueta pública de un jugador sin cuenta: inicial del nombre + primer apellido («Ginés Mauri, Marc» → «M. Ginés»).
 * Decisión del fundador (01/12/2026): en resumen, alineación y ranking, inicial y apellido en vez de «Jugador»; el
 * nombre de pila completo sigue sin guardarse. Sin nombre tras la coma, solo el apellido.
 */
export function lineupLabelOf(name) {
  const surname = surnameOf(name);
  if (!surname) return null;
  const first = String(name).split(',').slice(1).join(',').trim();
  const initial = first ? first.match(/\p{L}/u)?.[0]?.toUpperCase() : null;
  return (initial ? `${initial}. ${surname}` : surname).slice(0, 40);
}

/**
 * Alineaciones de la ficha de partido (formato nov 2026): rejilla de dos columnas (local | visitante); en cada una,
 * lista de titulares, «Suplentes» y «Cuerpo técnico». Cada jugador: dorsal en un span + nombre en un enlace.
 * Devuelve [{ side, role, ordinal, number, name }] — `name` SOLO para el apellido y la clave; nunca se guarda entero.
 */
export function parseMatchLineups($) {
  const heading = $('h2,h3').filter((_, h) => $(h).text().trim() === 'Alineaciones').first();
  if (!heading.length) return [];
  const grid = heading.parent().next();
  const out = [];
  grid.children().slice(0, 2).each((col, column) => {
    const side = col === 0 ? 'home' : 'away';
    let role = 'starter';
    const counters = { starter: 0, sub: 0, coach: 0 };
    $(column).children().each((_, el) => {
      const tag = el.tagName;
      const text = $(el).text().trim();
      if (tag === 'p' && /^Suplentes$/i.test(text)) { role = 'sub'; return; }
      if (tag === 'p' && /^Cuerpo t[eé]cnico$/i.test(text)) { role = 'coach'; return; }
      if (tag !== 'ul') return;
      $(el).children('li').each((__, li) => {
        const spans = $(li).children('span');
        const num = role === 'coach' ? null : Number($(spans[0]).text().trim());
        const link = role === 'coach' ? null : $(li).children('a').first();
        const name = role === 'coach' ? $(spans[spans.length - 1]).text().trim() : link.text().trim();
        if (!name) return;
        // Número de ficha de elfutbol (solo el número, nunca la parte del enlace con el nombre): permite que el propio
        // jugador se conecte eligiéndose en la app sin pegar el enlace.
        const efPlayerId = link ? parsePlayerUrl(link.attr('href'))?.id ?? null : null;
        out.push({ side, role, ordinal: counters[role]++, number: Number.isInteger(num) && num >= 0 && num <= 99 ? num : null, name, ef_player_id: efPlayerId });
      });
    });
  });
  return out;
}

/** Hora local de Madrid «YYYY-MM-DD» + «HH:MM» → instante UTC ISO (o null). */
export function madridToUtc(date, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^\d{2}:\d{2}$/.test(time || '')) return null;
  const guess = new Date(`${date}T${time}:00Z`);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(guess).map(p => [p.type, p.value]));
  const asMadrid = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  return new Date(guess.getTime() - (asMadrid - guess.getTime())).toISOString();
}

function closeOf(s, from) {
  let depth = 0, inStr = false;
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (ch === '\\') i++; else if (ch === '"') inStr = false; }
    else if (ch === '"') inStr = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') { if (--depth === 0) return i; }
  }
  return -1;
}

/**
 * Jornada de cada partido en la vista «temporada completa» (RSC de Next.js, nov 2026). Cada jornada es una tarjeta
 * ["$","div","<N>",{…"children":[cabecera "Jornada N", lista]}]; parte de sus filas viene diferida en otras líneas
 * RSC («"$L6e"» → línea «6e:[…]»). Se asigna a cada partido la tarjeta que lo contiene (directa o por referencia).
 * Antes se usaba «la última cabecera anterior en el texto», y como las filas diferidas van al final del documento
 * casi todo caía en la última jornada (bug del 28/11/2026: ~37.000 partidos duplicados en la jornada 30).
 * Devuelve Map(id de partido → jornada).
 */
export function rscJornadaByMatch(rsc) {
  const lineStart = new Map();
  for (const m of rsc.matchAll(/(?:^|\n)([0-9a-f]+):/g)) lineStart.set(m[1], m.index + m[0].length);
  const lineText = id => {
    const s = lineStart.get(id);
    if (s == null) return '';
    const e = rsc.indexOf('\n', s);
    return rsc.slice(s, e < 0 ? rsc.length : e);
  };
  const collect = (text, seen, out, depth) => {
    for (const m of text.matchAll(/"href":"\/es\/match\/[^"]*--(\d+)"/g)) out.push(m[1]);
    if (depth >= 4) return out;
    // referencias a hijos diferidos; las de tipo de componente (["$","$L48",…]) no son contenido
    for (const m of text.matchAll(/(?<!\["\$",)"\$L?([0-9a-f]+)"/g)) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      collect(lineText(m[1]), seen, out, depth + 1);
    }
    return out;
  };
  const map = new Map();
  for (const h of rsc.matchAll(/"children":\["Jornada"," ","(\d+)"\]/g)) {
    const start = rsc.lastIndexOf(`["$","div","${h[1]}",{`, h.index);
    const end = start >= 0 ? closeOf(rsc, start) : -1;
    if (end < h.index) continue; // sin tarjeta reconocible: mejor sin jornada que con una equivocada
    for (const id of collect(rsc.slice(start, end + 1), new Set(), [], 0)) if (!map.has(id)) map.set(id, Number(h[1]));
  }
  return map;
}

/**
 * ¿Ha cambiado la web? Responde bien, pero ya no se reconoce: casi ningún grupo en el índice (suele haber ~266) o más de
 * la mitad de los grupos leídos sin equipos ni partidos. Devuelve el motivo o null.
 */
export function siteChanged({ listed, read, empty, expected = 100 }) {
  if (expected && listed < expected) return `el índice solo enseña ${listed} grupos`;
  if (read >= 20 && empty / read > 0.5) return `${empty} de ${read} grupos salen vacíos`;
  return null;
}

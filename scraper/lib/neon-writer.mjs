// Opcional. No abre conexión ni carga un driver sin NEON_DATABASE_URL y --apply.
export async function optionalNeonWriter({ url = process.env.NEON_DATABASE_URL, apply = false, connect } = {}) {
  if (!url || !apply) return null;
  // El despliegue del importador debe aportar postgres 3.4.7 (sin instalar aquí).
  const factory = connect ?? (await import('postgres')).default;
  const sql = factory(url, { max:1, prepare:false, ssl:'require', connect_timeout:10, idle_timeout:20 });
  return {
    transaction: fn => sql.begin(async tx => {
      await tx.unsafe("set local statement_timeout='120s'");
      // Serializa importadores para impedir que dos cargas eliminen filas de la otra.
      await tx.unsafe('select pg_advisory_xact_lock(20261223)');
      return fn((text,params=[]) => tx.unsafe(text,params));
    }),
    query: (text,params=[]) => sql.unsafe(text,params),
    close: () => sql.end({timeout:5}),
  };
}

const fields = {
  ext_results: ['id','season','division','group_name','home_slug','away_slug','home_name','away_name','kickoff_at','played','source'],
  ext_match_lineups: ['fixture_id','side','role','ordinal','shirt_number','surname','player_key','updated_at'],
  ext_match_events: ['fixture_id','ordinal','minute','side','kind','player_key','updated_at'],
  ext_player_refs: ['player_key','ef_player_id','updated_at'],
};
async function upsert(query,table,rows,keys) {
  if (!rows.length) return;
  const cols = fields[table];
  const projected = rows.map(row => Object.fromEntries(cols.map(c => [c,row[c] ?? null])));
  for (let offset=0;offset<projected.length;offset+=500) {
    await query(`insert into sports.${table}(${cols.join(',')}) select ${cols.join(',')} from jsonb_populate_recordset(null::sports.${table},$1::text::jsonb)
      on conflict(${keys.join(',')}) do update set ${cols.filter(c=>!keys.includes(c)).map(c=>`${c}=excluded.${c}`).join(',')}`,[JSON.stringify(projected.slice(offset,offset+500))]);
  }
}

/** Un grupo entero: upsert antes de limpiar; un error revierte TODO el grupo. */
export async function writeNeonGroup(writer,{ results,events,lineups }) {
  if (results.some(r => r.source !== 'elfutbol.co')) throw new Error('Solo se admite elfutbol.');
  return writer.transaction(async query => {
    await upsert(query,'ext_results',results,['id']);
    await upsert(query,'ext_match_events',events.rows,['fixture_id','ordinal']);
    await upsert(query,'ext_match_lineups',lineups.rows,['fixture_id','side','role','ordinal']);
    await upsert(query,'ext_player_refs',lineups.refs,['player_key']);
    // Limpiar solo partidos cuyo detalle se ha leído; jamás un grupo parcial o ausente.
    await query(`delete from sports.ext_match_events e where fixture_id=any($1::text[]) and not exists(
      select 1 from jsonb_populate_recordset(null::sports.ext_match_events,$2::text::jsonb) n where n.fixture_id=e.fixture_id and n.ordinal=e.ordinal)`,[events.fixtures,JSON.stringify(events.rows)]);
    await query(`delete from sports.ext_match_lineups l where fixture_id=any($1::text[]) and not exists(
      select 1 from jsonb_populate_recordset(null::sports.ext_match_lineups,$2::text::jsonb) n where n.fixture_id=l.fixture_id and n.side=l.side and n.role=l.role and n.ordinal=l.ordinal)`,[lineups.fixtures,JSON.stringify(lineups.rows)]);
  });
}

/** Solo duplicados ef-* de grupos completos y temporadas fuera de la retención existente. */
export async function pruneNeon(writer,stale,keepFrom) {
  if (stale.some(id=>!id.startsWith('ef-'))) throw new Error('Referencia de limpieza no válida.');
  return writer.transaction(async query=>{
    const ids=(await query("select id from sports.ext_results where (id=any($1::text[]) or season<$2) and source='elfutbol.co'",[stale,keepFrom])).map(r=>r.id);
    await query('delete from sports.ext_match_events where fixture_id=any($1::text[])',[ids]);
    await query('delete from sports.ext_match_lineups where fixture_id=any($1::text[])',[ids]);
    await query('delete from sports.ext_results where id=any($1::text[])',[ids]);
    await query('delete from sports.ext_player_refs r where not exists(select 1 from sports.ext_match_lineups l where l.player_key=r.player_key)');
  });
}

/** Recalcula totales y top completo. Solo las columnas del ranking que conserva Supabase. */
export async function neonRankings(writer) {
  return writer.transaction(async query => {
    await query('select sports.refresh_totals()');
    return query(`with src as (
  select 'goals'::text as kind, season, division, player_key, surname, shirt_number, team_name, goals, starters
    from sports.ext_player_totals where goals > 0
  union all
  select 'starters', season, division, player_key, surname, shirt_number, team_name, goals, starters
    from sports.ext_player_totals where starters > 0
), agg as (
  select kind, season, division as scope, player_key, max(surname) as surname, max(shirt_number) as shirt_number,
         max(team_name) as team_name, sum(goals)::int as goals, sum(starters)::int as starters
    from src where division is not null group by kind, season, division, player_key
  union all
  select kind, season, '*', player_key, max(surname), max(shirt_number), max(team_name), sum(goals)::int, sum(starters)::int
    from src group by kind, season, player_key
), valued as (
  select a.*, case kind when 'goals' then goals else starters end as value,
         case kind when 'goals' then starters else goals end as tiebreak
    from agg a
), ordered as (
  select v.*, row_number() over (partition by kind, season, scope
                                 order by value desc, tiebreak desc, surname nulls last, player_key) as rn
    from valued v
)
select kind, season, scope, rn, player_key, surname, shirt_number, team_name, goals, starters, value, tiebreak
  from ordered where rn <= 50`);
  });
}

export async function publishRankings(db,rows,seasons) {
  const {error} = await db.rpc('neon_ranking_replace',{p_rows:rows,p_seasons:seasons});
  if (error) throw new Error('No se pudo actualizar el ranking en Supabase.');
}

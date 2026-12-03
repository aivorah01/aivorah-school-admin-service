// A small supabase-js stand-in backed by a real Postgres (PGlite), so route
// tests run the real SQL, constraints and RPC functions (aivorah-db migrations
// 0001-0040) instead of canned responses. Covers the query-builder calls the
// timetable routes use: select, eq/neq/in/is/gte/ilike/or, order, limit,
// range, insert, update, upsert, delete, maybeSingle/single, and rpc with
// named arguments. Embedded relations ("table!fk(cols)") are not supported.
// (Adapted from aivorah-school-admin-service tests/helpers/pgliteSupabase.js.)
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const ident = (name) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`pgliteSupabase: bad identifier ${name}`);
  return `"${name}"`;
};
const toParam = (v) => {
  if (Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object')) return v;
  return v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v;
};
const fromRow = (row) => {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Date ? v.toISOString() : v;
  return out;
};

function makeClient(db) {
  function builder(table) {
    const st = { op: 'select', cols: '*', filters: [], params: [], order: [], limit: null, offset: null,
      count: null, head: false, values: null, onConflict: null, ignoreDuplicates: false, single: null };
    const p = (v) => { st.params.push(toParam(v)); return `$${st.params.length}`; };

    const parseOr = (expr) => expr.split(',').map((part) => {
      const [col, op, ...rest] = part.split('.');
      const val = rest.join('.');
      if (op === 'ilike') return `${ident(col)} ilike ${p(val)}`;
      if (op === 'eq') return `${ident(col)} = ${p(val)}`;
      throw new Error(`pgliteSupabase: or() op ${op}`);
    }).join(' or ');

    const api = {
      select(cols = '*', opts = {}) {
        if (st.op === 'select') {
          st.cols = cols;
          st.count = opts.count || null;
          st.head = !!opts.head;
        } else st.returning = cols;
        return api;
      },
      insert(values) { st.op = 'insert'; st.values = values; return api; },
      update(values) { st.op = 'update'; st.values = values; return api; },
      upsert(values, opts = {}) { st.op = 'upsert'; st.values = values; st.onConflict = opts.onConflict || null; st.ignoreDuplicates = !!opts.ignoreDuplicates; return api; },
      delete() { st.op = 'delete'; return api; },
      eq(c, v) { st.filters.push(v === null ? `${ident(c)} is null` : `${ident(c)} = ${p(v)}`); return api; },
      neq(c, v) { st.filters.push(`${ident(c)} is distinct from ${p(v)}`); return api; },
      gte(c, v) { st.filters.push(`${ident(c)} >= ${p(v)}`); return api; },
      ilike(c, v) { st.filters.push(`${ident(c)} ilike ${p(v)}`); return api; },
      is(c, v) { st.filters.push(`${ident(c)} is ${v === null ? 'null' : v ? 'true' : 'false'}`); return api; },
      in(c, list) {
        if (!list.length) st.filters.push('false');
        else st.filters.push(`${ident(c)} in (${list.map((v) => p(v)).join(', ')})`);
        return api;
      },
      or(expr) { st.filters.push(`(${parseOr(expr)})`); return api; },
      order(c, opts = {}) { st.order.push(`${ident(c)} ${opts.ascending === false ? 'desc' : 'asc'}`); return api; },
      limit(n) { st.limit = n; return api; },
      range(from, to) { st.offset = from; st.limit = to - from + 1; return api; },
      maybeSingle() { st.single = 'maybe'; return run(); },
      single() { st.single = 'one'; return run(); },
      then(resolve, reject) { return run().then(resolve, reject); },
    };

    const where = () => (st.filters.length ? ` where ${st.filters.join(' and ')}` : '');

    async function run() {
      try {
        let sql;
        if (st.op === 'select') {
          const cols = st.cols.trim() === '*' ? '*' : st.cols.split(',').map((c) => c.trim()).filter(Boolean).map(ident).join(', ');
          if (st.head) {
            const r = await db.query(`select count(*)::int as n from ${ident(table)}${where()}`, st.params);
            return { data: null, error: null, count: r.rows[0].n };
          }
          sql = `select ${cols} from ${ident(table)}${where()}`;
          if (st.order.length) sql += ` order by ${st.order.join(', ')}`;
          if (st.limit != null) sql += ` limit ${Number(st.limit)}`;
          if (st.offset != null) sql += ` offset ${Number(st.offset)}`;
        } else if (st.op === 'insert' || st.op === 'upsert') {
          const rows = Array.isArray(st.values) ? st.values : [st.values];
          const keys = Object.keys(rows[0]);
          const vals = rows.map((r) => `(${keys.map((k) => p(r[k])).join(', ')})`).join(', ');
          sql = `insert into ${ident(table)} (${keys.map(ident).join(', ')}) values ${vals}`;
          if (st.op === 'upsert') {
            const target = st.onConflict ? st.onConflict.split(',').map((c) => ident(c.trim())) : null;
            const conflict = target ? `(${target.join(', ')})` : await primaryKey(table);
            if (st.ignoreDuplicates) sql += ` on conflict ${conflict} do nothing`;
            else sql += ` on conflict ${conflict} do update set ${keys.map((k) => `${ident(k)} = excluded.${ident(k)}`).join(', ')}`;
          }
          sql += ' returning *';
        } else if (st.op === 'update') {
          const sets = Object.entries(st.values).map(([k, v]) => `${ident(k)} = ${p(v)}`).join(', ');
          sql = `update ${ident(table)} set ${sets}${where()} returning *`;
        } else {
          sql = `delete from ${ident(table)}${where()} returning *`;
        }
        const r = await db.query(sql, st.params);
        const rows = r.rows.map(fromRow);
        const count = st.count ? rows.length : null;
        if (st.single === 'maybe') {
          if (rows.length > 1) return { data: null, error: { message: 'multiple rows', code: 'PGRST116' }, count };
          return { data: rows[0] || null, error: null, count };
        }
        if (st.single === 'one') {
          if (rows.length !== 1) return { data: null, error: { message: 'expected one row', code: 'PGRST116' }, count };
          return { data: rows[0], error: null, count };
        }
        return { data: st.op === 'select' || st.returning ? rows : null, error: null, count };
      } catch (e) {
        return { data: null, error: { message: e.message, code: e.code }, count: null };
      }
    }
    return api;
  }

  const pkCache = new Map();
  async function primaryKey(table) {
    if (!pkCache.has(table)) {
      const r = await db.query(`select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
        where i.indrelid = $1::regclass and i.indisprimary`, [table]);
      pkCache.set(table, `(${r.rows.map((x) => ident(x.attname)).join(', ')})`);
    }
    return pkCache.get(table);
  }

  return {
    from: (table) => builder(table),
    async rpc(fn, args = {}) {
      try {
        const keys = Object.keys(args);
        const sql = `select ${ident(fn)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(', ')}) as result`;
        const r = await db.query(sql, keys.map((k) => toParam(args[k])));
        return { data: r.rows[0]?.result ?? null, error: null };
      } catch (e) {
        return { data: null, error: { message: e.message, code: e.code } };
      }
    },
    db,
  };
}

// PGlite normally loads its wasm and data with a dynamic import, which Jest's
// module sandbox refuses; hand them over directly (compiled once per file).
let assets;
async function pgliteAssets() {
  if (!assets) {
    const dist = path.dirname(require.resolve('@electric-sql/pglite'));
    assets = {
      wasmModule: await WebAssembly.compile(fs.readFileSync(path.join(dist, 'pglite.wasm'))),
      fsBundle: new Blob([fs.readFileSync(path.join(dist, 'pglite.data'))]),
    };
  }
  return assets;
}

// Applies every aivorah-db migration in order, with stand-ins for what Supabase
// provides and PGlite lacks (roles, the auth schema, extensions).
async function createPgliteSupabase(migrationsDir) {
  const db = new PGlite(await pgliteAssets());
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema if not exists extensions; create schema if not exists auth;
    create table auth.users (id uuid primary key, email text);
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
    create function auth.jwt() returns jsonb language sql as $$ select '{}'::jsonb $$;
    create function auth.role() returns text language sql as $$ select 'service_role'::text $$;`);
  const files = fs.readdirSync(migrationsDir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  for (const f of files) {
    await db.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8').replace(/^create extension.*$/gim, ''));
  }
  return makeClient(db);
}

module.exports = { createPgliteSupabase, makeClient };

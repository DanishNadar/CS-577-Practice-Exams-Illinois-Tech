import { neon } from '@neondatabase/serverless';
import { mergeStates } from '../lib/merge.js';

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxBytes = 2_000_000;
const maxRetries = 4;
let tableReady = null;

// lazily connect and create the table once per warm instance
function database() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) return null;
  const sql = neon(url);
  tableReady ??= sql`create table if not exists study_state (
    id uuid primary key,
    data jsonb not null,
    version integer not null default 0,
    updated_at timestamptz not null default now()
  )`.catch(error => { tableReady = null; throw error; });
  return { sql, tableReady };
}

function isValidState(value) {
  return value && typeof value === 'object' && value.attempts && typeof value.attempts === 'object' && !Array.isArray(value.attempts);
}

// read-merge-write guarded by a version number so concurrent saves never drop attempts
async function mergeAndSave(sql, id, incoming) {
  for (let tries = 0; tries < maxRetries; tries++) {
    const rows = await sql`select data, version from study_state where id = ${id}`;
    const merged = mergeStates(rows[0]?.data, incoming);
    const text = JSON.stringify(merged);
    if (text.length > maxBytes) return { status: 413, body: { error: 'state too large' } };
    const written = rows.length
      ? await sql`update study_state set data = ${text}::jsonb, version = version + 1, updated_at = now() where id = ${id} and version = ${rows[0].version} returning id`
      : await sql`insert into study_state (id, data) values (${id}, ${text}::jsonb) on conflict (id) do nothing returning id`;
    if (written.length) return { status: 200, body: { data: merged } };
  }
  return { status: 409, body: { error: 'too many concurrent writes, retry' } };
}

export async function handleState(db, method, id, readBody) {
  if (!idPattern.test(id)) return { status: 400, body: { error: 'invalid study key' } };
  if (!db) return { status: 503, body: { error: 'database not configured' } };
  await db.tableReady;
  if (method === 'GET') {
    const rows = await db.sql`select data from study_state where id = ${id}`;
    return { status: 200, body: { data: rows[0]?.data || null } };
  }
  if (method !== 'PUT') return { status: 405, body: { error: 'method not allowed' } };
  let incoming;
  try { incoming = readBody(); } catch { return { status: 400, body: { error: 'invalid json' } }; }
  if (!isValidState(incoming)) return { status: 400, body: { error: 'invalid state' } };
  return mergeAndSave(db.sql, id, incoming);
}

export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  try {
    const readBody = () => (typeof req.body === 'string' ? JSON.parse(req.body) : req.body);
    const { status, body } = await handleState(database(), req.method, String(req.query.id || ''), readBody);
    res.status(status).json(body);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'database error' });
  }
}

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { seed, fail } from './domain.js';

/** Open either the Supabase JSONB store (when configured) or a local SQLite store. */
export async function openStore() {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_KEY?.trim();

  if (url || key) {
    if (!url || !key) {
      throw new Error('Both Supabase settings are required');
    }

    const endpoint = `${url.replace(/\/$/, '')}/rest/v1/scopelock_state`;
    const headers = {
      apikey: key,
      ...(key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` }),
      'Content-Type': 'application/json',
    };

    async function request(path = '', options = {}) {
      const response = await fetch(endpoint + path, {
        ...options,
        headers: { ...headers, ...options.headers },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const hint =
          response.status === 401 || response.status === 403
            ? ' — verify SUPABASE_URL and SUPABASE_SERVICE_KEY (use the legacy service_role JWT or sb_secret_ key, not anon)'
            : '';
        throw new Error(`Database request failed (${response.status})${hint}`);
      }
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    }

    await request('?on_conflict=id', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify({ id: 1, revision: 0, data: seed() }),
    });

    const readRow = async () => {
      const [row] = await request('?id=eq.1&select=revision,data');
      if (!row) throw new Error('Workspace missing');
      return row;
    };

    return {
      read: async () => (await readRow()).data,
      mutate: async (fn) => {
        for (let attempt = 0; attempt < 5; attempt++) {
          const row = await readRow();
          const result = fn(row.data);
          const updated = await request(`?id=eq.1&revision=eq.${row.revision}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({ revision: row.revision + 1, data: row.data }),
          });
          if (updated.length) return result;
        }
        fail('Workspace busy; retry', 409);
      },
      close() {},
    };
  }

  if (process.env.RENDER === 'true' && !process.env.DB_PATH) {
    throw new Error('Render requires Supabase or a persistent DB_PATH');
  }

  const dbPath = process.env.DB_PATH || 'data/scopelock.sqlite';
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, data TEXT NOT NULL)'
  );
  db.prepare('INSERT OR IGNORE INTO state VALUES (1, ?)').run(JSON.stringify(seed()));

  const readState = () => JSON.parse(db.prepare('SELECT data FROM state WHERE id=1').get().data);

  return {
    read: async () => readState(),
    mutate: async (fn) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const state = readState();
        const result = fn(state);
        db.prepare('UPDATE state SET data=? WHERE id=1').run(JSON.stringify(state));
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    close: () => db.close(),
  };
}

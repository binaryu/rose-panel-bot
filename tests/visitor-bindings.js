import { DatabaseSync } from 'node:sqlite';
import { VisitorStore } from '../src/worker/visitor-store.js';

// Use the production schema and transactions with an isolated SQLite database per fixture.
export function visitorBindings(kv) {
  const db = new DatabaseSync(':memory:');
  const storage = {
    sql: {
      exec(query, ...args) {
        if (query.startsWith('CREATE TABLE')) {
          db.exec(query);
          return [];
        }
        const stmt = db.prepare(query);
        if (stmt.columns().length) return stmt.all(...args);
        return { rowsWritten: stmt.run(...args).changes };
      },
    },
    transactionSync(fn) {
      db.exec('BEGIN');
      try {
        const value = fn();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const store = new VisitorStore({ storage }, { TOPIC_MAP: kv, BOT_TOKEN: 'local-fixture' });
  return {
    TOPIC_MAP: kv,
    VISITOR_STORE: {
      idFromName: name => name,
      get: () => ({ fetch: (url, init) => store.fetch(new Request(url, init)) }),
    },
  };
}

import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const migrationDirectory = new URL('../../drizzle/', import.meta.url);
const migrations = readdirSync(migrationDirectory).filter(name => name.endsWith('.sql')).sort();

export function openPresentationDatabase(filename = ':memory:') {
  const database = new DatabaseSync(filename);
  for (const name of migrations) database.exec(readFileSync(new URL(name, migrationDirectory), 'utf8'));

  function statement(sql, parameters = []) {
    const prepared = database.prepare(sql);
    return {
      bind(...values) { return statement(sql, values); },
      first() { return prepared.get(...parameters) ?? null; },
      execute() { return { results: prepared.all(...parameters) }; }
    };
  }

  return {
    prepare: statement,
    async batch(statements) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(item => item.execute());
        database.exec('COMMIT');
        return results;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    close() { database.close(); }
  };
}

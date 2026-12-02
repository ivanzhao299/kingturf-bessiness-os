import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/index.js';

const connection = process.env.DATABASE_URL;
if (!connection)
  throw new Error('DATABASE_URL required; idle-pool integration test may not be skipped');
const applicationName = `pool_idle_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
const targetUrl = new URL(connection);
targetUrl.searchParams.set('application_name', applicationName);
let admin: Database | undefined;
let target: Database | undefined;
function getAdmin(): Database {
  if (!admin) throw new Error('Test admin database is not initialized');
  return admin;
}

describe('PostgreSQL idle pool client failures', () => {
  beforeAll(() => {
    admin = new Database(connection);
    target = new Database(targetUrl.toString());
  });

  afterAll(async () => {
    if (target) await target.close();
    if (admin) await admin.close();
  });

  it('reports an idle socket failure and reconnects without swallowing query errors', async () => {
    const idleErrors: string[] = [];
    // A separate pool makes the listener observable without exposing pg Error
    // messages, connection details, or credentials in test output.
    await target?.close();
    target = new Database(targetUrl.toString(), (error) => {
      idleErrors.push('code' in error && typeof error.code === 'string' ? error.code : 'unknown');
    });
    await expect(target.query('SELECT 1')).resolves.toMatchObject({ rows: [{ '?column?': 1 }] });
    const terminated = await getAdmin().query<{ terminated: boolean }>(
      `SELECT pg_terminate_backend(pid) AS terminated
       FROM pg_stat_activity
       WHERE application_name=$1 AND pid<>pg_backend_pid()`,
      [applicationName],
    );
    expect(terminated.rows.some((row) => row.terminated)).toBe(true);
    for (let attempt = 0; attempt < 50 && idleErrors.length === 0; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(idleErrors).toHaveLength(1);
    await expect(target.query('SELECT 1')).resolves.toMatchObject({ rows: [{ '?column?': 1 }] });
    await expect(target.query('SELECT 1 / 0')).rejects.toBeDefined();
  });
});

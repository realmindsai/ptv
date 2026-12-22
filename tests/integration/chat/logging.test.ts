import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { createChatApp } from '../../../src/chat/server';
import { createWriter } from '../../../src/chat/log/writer';
import { makeLogger } from '../../../src/chat/log/logger';

const PG = process.env.PTV_CHAT_PG_URL;
// Writes go through the insert-only writer role, exactly as in production.
// Read-back and cleanup need SELECT/DELETE, which only ptv_chat_reader holds
// (src/chat/log/reader_role.sql). Its URL is an operator credential: it lives
// in 1Password and is exported as PTV_CHAT_PG_READ_URL by whoever runs this,
// never added to .env.sops, because the public ptv-chat container loads that
// whole file and must not be able to read the logs back (ptv-cjd).
const PG_READ = process.env.PTV_CHAT_PG_READ_URL;

// The fixture goes into the real ptv_chat database, so this suite runs only
// when it can also take the fixture out again. With the writer URL alone it
// used to write, fail the read-back with 42501, and leave its rows behind:
// 60 events had piled up under this id by 2026-12-22 (ptv-eby).
const conversationId = '99999999-9999-4999-8999-999999999990';
const clientId       = '99999999-9999-4999-8999-999999999991';

describe.skipIf(!PG || !PG_READ)('Postgres logging integration', () => {
  let pool: Pool;
  let readPool: Pool;

  // events rows go with the conversation (ON DELETE CASCADE).
  const removeFixture = () =>
    readPool.query('DELETE FROM conversations WHERE id = $1', [conversationId]);

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG!, max: 2 });
    readPool = new Pool({ connectionString: PG_READ!, max: 2 });
    await pool.query(`SELECT 1`);
    // Rows left by a run that died before its cleanup would fail this one.
    await removeFixture();
  });

  afterAll(async () => {
    // Here, not at the end of the test: a failed assertion must not strand rows.
    await removeFixture();
    await pool.end();
    await readPool.end();
  });

  it('writes user_msg, tool_call, tool_result, assistant_msg, turn_end', async () => {
    const fakeRunTurn = async function* () {
      yield { type: 'turn_start' };
      yield { type: 'tool_call',   id: 't1', name: 'plan', args: { from: 'A', to: 'B' } };
      yield { type: 'tool_result', id: 't1', ok: true, summary: '1 route' };
      yield { type: 'text_delta', delta: 'Here is ' };
      yield { type: 'text_delta', delta: 'your route.' };
      yield { type: 'turn_end' };
    };
    const writer = createWriter(pool, { intervalMs: 50, batchSize: 100 });
    const logger = makeLogger({ PTV_CHAT_PG_URL: PG } as any, writer);

    const app = createChatApp({
      logger: false,
      runTurnFn: fakeRunTurn as any,
      buildTools: () => ({}) as any,
      chatLogger: logger,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: {
        'x-ptv-conversation-id': conversationId,
        'x-ptv-client-id': clientId,
      },
      payload: { messages: [{ role: 'user', content: 'plan from A to B' }] },
    });
    expect(res.statusCode).toBe(200);
    await writer.flush();
    await app.close();

    const rows = await readPool.query(
      'SELECT type, payload FROM events WHERE conversation_id = $1 ORDER BY event_seq',
      [conversationId],
    );
    const types = rows.rows.map((r) => r.type);
    expect(types).toEqual([
      'user_msg', 'tool_call', 'tool_result', 'assistant_msg', 'turn_end',
    ]);
    expect(rows.rows[3].payload.content).toBe('Here is your route.');
  });
});

import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { runTurn } from '../../../src/chat/agent';
import type { SseEvent } from '../../../src/chat/types';
import { captureAgentLog } from '../llm/agent-log';

const log = captureAgentLog();

function streamFromChunks(chunks: object[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(ch)}\n\n`));
      c.enqueue(enc.encode('data: [DONE]\n\n'));
      c.close();
    },
  });
}

function fakeFetch(streams: ReadableStream<Uint8Array>[]): typeof fetch {
  let i = 0;
  return (async () => new Response(streams[i++], { status: 200 })) as any;
}

const echoTool = {
  name: 'echo',
  description: 'echo',
  schema: z.object({ msg: z.string() }),
  handler: async (a: { msg: string }) => ({ echoed: a.msg }),
};

describe('runTurn (OpenRouter)', () => {
  it('streams turn_start → text_delta → turn_end for a no-tool response', async () => {
    process.env.OPENROUTER_API_KEY = 'test';
    const events: SseEvent[] = [];
    for await (const ev of runTurn(
      { messages: [{ role: 'user', content: 'hi' }] },
      {
        tools: {
          geocode: echoTool, plan: echoTool, bike_route: echoTool,
          search_stops: echoTool, nearby_stops: echoTool, schedule: echoTool,
        },
        model: 'test/model',
        fetchImpl: fakeFetch([
          streamFromChunks([
            { choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] },
          ]),
        ]),
      } as any,
    )) events.push(ev);

    expect(events[0]).toEqual({ type: 'turn_start' });
    expect(events.find((e) => e.type === 'text_delta' && e.delta === 'hello')).toBeTruthy();
    expect(events[events.length - 1]).toEqual({ type: 'turn_end' });
    expect(log.lines()).toEqual([expect.objectContaining({ msg: 'ptv-chat:turn_summary', sdkMsgCount: 1, tools: {} })]);
  });

  it('errors cleanly when OPENROUTER_API_KEY is missing', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const events: SseEvent[] = [];
    for await (const ev of runTurn(
      { messages: [{ role: 'user', content: 'hi' }] },
      { tools: {} as any, model: 'test/model' } as any,
    )) events.push(ev);
    expect(events.find((e) => e.type === 'error')).toBeTruthy();
    // It stops before the agent loop starts, so nothing is logged.
    expect(log.lines()).toEqual([]);
  });
});

// ptv-4ml: the prompt tells the model which of the plan tool's fields are the trip's own times.
describe('runTurn: the system prompt', () => {
  it('names the plan fields for leaving the origin and reaching the destination', async () => {
    process.env.OPENROUTER_API_KEY = 'test';
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return new Response(streamFromChunks([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]), { status: 200 });
    }) as any;
    for await (const _ of runTurn(
      { messages: [{ role: 'user', content: 'hi' }] },
      {
        tools: { geocode: echoTool, plan: echoTool, bike_route: echoTool, search_stops: echoTool, nearby_stops: echoTool, schedule: echoTool },
        model: 'test/model', fetchImpl,
      } as any,
    )) { /* drain */ }
    const system = bodies[0].messages[0];
    expect(system.role).toBe('system');
    expect(system.content).toContain('leaveOriginByLocal');
    expect(system.content).toContain('arriveDestinationLocal');
    expect(system.content).not.toContain('tripArriveLocal');
    expect(log.lines()).toEqual([expect.objectContaining({ msg: 'ptv-chat:turn_summary' })]);
  });
});

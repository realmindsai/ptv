// ABOUTME: Captures the JSON log lines the agent loop writes to stderr (console.error),
// ABOUTME: so a test asserts them instead of printing them into the test run's output.
import { afterEach, beforeEach, vi } from 'vitest';

export type AgentLogLine = { level: number; msg: string; [key: string]: unknown };

/**
 * Call once at the top of a test file. Every test in the file then starts with an empty
 * capture; `lines()` returns what the code under test logged, parsed. A line that is not
 * one JSON string makes `lines()` throw, which fails the test that logged it.
 */
export function captureAgentLog(): { lines: () => AgentLogLine[] } {
  let raw: unknown[][] = [];
  let spy: ReturnType<typeof vi.spyOn> | undefined;
  beforeEach(() => {
    raw = [];
    spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { raw.push(args); });
  });
  afterEach(() => { spy?.mockRestore(); });
  return {
    lines: () => raw.map((args) => {
      if (args.length !== 1 || typeof args[0] !== 'string') {
        throw new Error(`not a single log line: ${JSON.stringify(args)}`);
      }
      return JSON.parse(args[0]) as AgentLogLine;
    }),
  };
}

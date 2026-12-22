// ABOUTME: Guard — every createChatApp() call in the test tree names its chatLogger.
// ABOUTME: Without one the app logs to PTV_CHAT_PG_URL, which is production (ptv-eby).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const TESTS_ROOT = join(__dirname, '..', '..');
const SELF = __filename;

function testFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return testFiles(path);
    return /\.(test|spec)\.ts$/.test(name) && path !== SELF ? [path] : [];
  });
}

/** The argument text of each createChatApp(...) call, parentheses balanced. */
function createChatAppCalls(source: string): string[] {
  const calls: string[] = [];
  const marker = 'createChatApp(';
  let at = source.indexOf(marker);
  while (at !== -1) {
    let depth = 1;
    let i = at + marker.length;
    while (i < source.length && depth > 0) {
      if (source[i] === '(') depth += 1;
      if (source[i] === ')') depth -= 1;
      i += 1;
    }
    calls.push(source.slice(at + marker.length, i - 1));
    at = source.indexOf(marker, i);
  }
  return calls;
}

describe('test tree', () => {
  it('finds the createChatApp calls it is meant to guard', () => {
    const total = testFiles(TESTS_ROOT)
      .map((f) => createChatAppCalls(readFileSync(f, 'utf8')).length)
      .reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(10);
  });

  it('passes chatLogger to every createChatApp call', () => {
    // createChatApp() with no chatLogger builds one from process.env. With
    // .env sourced that is the production ptv_chat database, and the
    // insert-only writer role cannot delete what a test run leaves there.
    const offenders = testFiles(TESTS_ROOT).flatMap((file) =>
      createChatAppCalls(readFileSync(file, 'utf8'))
        .filter((args) => !/\bchatLogger\b/.test(args))
        .map((args) => `${relative(TESTS_ROOT, file)}: createChatApp(${args.replace(/\s+/g, ' ').slice(0, 60)})`),
    );
    expect(offenders).toEqual([]);
  });
});

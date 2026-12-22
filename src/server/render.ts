import { readFileSync } from 'fs';
import { resolve } from 'path';

const TEMPLATES_DIR = resolve(__dirname, 'templates');
const cache = new Map<string, string>();

function load(name: string): string {
  let t = cache.get(name);
  if (!t) {
    t = readFileSync(resolve(TEMPLATES_DIR, name), 'utf8');
    cache.set(name, t);
  }
  return t;
}

export function render(template: string, ctx: Record<string, unknown>): string {
  return expand(load(template), ctx);
}

// One pass over the template: what a tag is replaced with is never scanned again. Three passes (loops,
// then raw, then escaped) read a value such as "{{{mapScript}}}" that a loop had just written as another
// tag, and put the outer context's raw value in its place.
const TAG = /{{#each\s+(\w+)}}([\s\S]*?){{\/each}}|{{{(\w+(?:\.\w+)*)}}}|{{(\w+(?:\.\w+)*)}}/g;

function expand(s: string, ctx: Record<string, unknown>): string {
  return s.replace(TAG, (_, each, body, rawPath, path) => {
    // {{#each items}}…{{/each}}
    if (each !== undefined) {
      const arr = ctx[each];
      if (!Array.isArray(arr)) return '';
      return arr.map((item) => expand(body, item as Record<string, unknown>)).join('');
    }
    // {{{var}}} raw (no escape)
    if (rawPath !== undefined) return String(get(ctx, rawPath) ?? '');
    // {{var}} escaped
    return escape(String(get(ctx, path) ?? ''));
  });
}

function get(ctx: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>(
    (acc, k) => (acc == null ? acc : (acc as Record<string, unknown>)[k]),
    ctx,
  );
}

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]!));
}

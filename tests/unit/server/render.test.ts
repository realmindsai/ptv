// The dependency-free template engine behind the web UI's HTML fragments (ptv-swm).
// Templates here are written to a temp folder and named by absolute path, which
// `render` resolves as it does the names of its own templates.
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { render } from '../../../src/server/render';

const dir = mkdtempSync(join(tmpdir(), 'ptv-render-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
// Each template gets its own file: render caches a template by name.
function tpl(text: string): string {
  const file = join(dir, `t${++n}.html`);
  writeFileSync(file, text);
  return file;
}

describe('render', () => {
  it('escapes {{var}} for HTML text and attributes', () => {
    expect(render(tpl('<p title="{{t}}">{{t}}</p>'), { t: `<b>"Tom" & 'Jerry'</b>` }))
      .toBe('<p title="&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;">&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;</p>');
  });

  it('inserts {{{var}}} as it is', () => {
    expect(render(tpl('<div>{{{html}}}</div>'), { html: '<b>&amp;</b>' })).toBe('<div><b>&amp;</b></div>');
  });

  it('turns numbers and booleans into text', () => {
    expect(render(tpl('{{n}} {{zero}} {{yes}} {{{raw}}}'), { n: 12.5, zero: 0, yes: false, raw: 7 })).toBe('12.5 0 false 7');
  });

  it('repeats an {{#each}} body once per item, with the item as the context', () => {
    const out = render(tpl('<ul>{{#each rows}}<li data-k="{{k}}">{{{v}}}</li>{{/each}}</ul>'),
      { rows: [{ k: 'a&b', v: '<i>1</i>' }, { k: 'c', v: '2' }] });
    expect(out).toBe('<ul><li data-k="a&amp;b"><i>1</i></li><li data-k="c">2</li></ul>');
  });

  it('renders nothing for an empty list, a missing list, or a value that is not a list', () => {
    const t = tpl('[{{#each rows}}x{{/each}}]');
    expect(render(t, { rows: [] })).toBe('[]');
    expect(render(t, {})).toBe('[]');
    expect(render(t, { rows: 'abc' })).toBe('[]');
  });

  it('handles two {{#each}} blocks in one template', () => {
    expect(render(tpl('{{#each a}}{{x}}{{/each}}|{{#each b}}{{x}}{{/each}}'), { a: [{ x: 1 }, { x: 2 }], b: [{ x: 3 }] })).toBe('12|3');
  });

  it('follows a dotted path, inside a loop too', () => {
    expect(render(tpl('{{a.b.c}} {{{a.b.c}}}'), { a: { b: { c: 'x<y' } } })).toBe('x&lt;y x<y');
    expect(render(tpl('{{#each rows}}{{at.lat}},{{at.lon}};{{/each}}'), { rows: [{ at: { lat: -37.8, lon: 144.9 } }] })).toBe('-37.8,144.9;');
  });

  it('renders a missing key, a missing step of a path, null and undefined as nothing', () => {
    expect(render(tpl('[{{gone}}][{{{gone}}}][{{a.gone.c}}][{{nil}}][{{undef}}]'), { a: {}, nil: null, undef: undefined })).toBe('[][][][][]');
  });

  it('leaves text that is not a tag alone', () => {
    const text = 'a { b } {{ spaced }} {single} }} {{';
    expect(render(tpl(text), { spaced: 'x', single: 'y' })).toBe(text);
  });

  // A value is data: braces in it are shown, not read as another tag. The engine used to scan the
  // output of a loop a second time, so a place named "{{label}}" came out blank, and a value of
  // "{{{mapScript}}}" would have pulled that raw value into the card.
  it('does not expand a value that looks like a tag', () => {
    expect(render(tpl('{{#each rows}}<li>{{label}}</li>{{/each}}<s>{{{secret}}}</s>'),
      { rows: [{ label: '{{secret}} {{{secret}}} {{label}}' }], secret: '<raw>' }))
      .toBe('<li>{{secret}} {{{secret}}} {{label}}</li><s><raw></s>');
    expect(render(tpl('{{{a}}}|{{b}}'), { a: '{{b}}', b: '{{{a}}}' })).toBe('{{b}}|{{{a}}}');
  });

  it('renders the real suggestion list template', () => {
    const out = render('geocode-suggest.html', { results: [{ lat: -37.7, lon: 145.0, label: 'Rosanna <station>' }] });
    expect(out).toContain('data-lat="-37.7" data-lon="145" data-label="Rosanna &lt;station&gt;"');
    expect(out).toContain('<span class="geocode-label">Rosanna &lt;station&gt;</span>');
    expect(render('geocode-suggest.html', { results: [] })).not.toContain('<li');
  });
});

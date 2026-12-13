import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTypeScript } from './helpers/load-typescript.mjs';

const mrkdwn = await loadTypeScript(new URL('../src/lib/slack/mrkdwn.ts', import.meta.url), {});
const notifications = await loadTypeScript(new URL('../src/lib/services/notificationService.ts', import.meta.url), {
  '@supabase/supabase-js': { SupabaseClient: class {} },
  '@/lib/slack/mrkdwn': mrkdwn,
});

const conversions = [
  ['headings become bold lines', '## What changed\n### Access **rules**', '*What changed*\n*Access rules*'],
  ['bold, italic, and strikethrough use Slack syntax', '**bold** and *italic* and ~~gone~~', '*bold* and _italic_ and ~gone~'],
  ['links use Slack link syntax with escaped URLs', '[docs](https://example.com/a?b=1&c=2)', '<https://example.com/a?b=1&amp;c=2|docs>'],
  ['inline code is left untouched', 'run `__init__` and `**x**`', 'run `__init__` and `**x**`'],
  ['tables become a bold header and bullet rows', '| Table | Read |\n|---|:---:|\n| `profiles` | **Signed-in** users |', '*Table  ·  Read*\n• `profiles`  ·  *Signed-in* users'],
  ['bullets keep their nesting', '- one\n  * two', '• one\n  • two'],
  ['task lists become checkboxes', '- [ ] todo\n- [x] done', '☐ todo\n☑ done'],
  ['quotes use Slack quote syntax', '> quoted', '>quoted'],
  ['code blocks drop the language tag and are not formatted', '```sql\nselect * from a where b < 1;\n```', '```\nselect * from a where b &lt; 1;\n```'],
  ['HTML comments and horizontal rules are removed', '<!-- template -->\nText\n\n---\n\nMore', 'Text\n\nMore'],
  ['angle brackets and ampersands in text are escaped', 'a < b & c > d', 'a &lt; b &amp; c &gt; d'],
];

for (const [name, input, expected] of conversions) {
  test(`githubMarkdownToSlack: ${name}`, () => {
    assert.equal(mrkdwn.githubMarkdownToSlack(input, 500), expected);
  });
}

for (const [name, input, max, expected] of [
  ['long bodies are cut at a line break, never mid-line', 'first line\nsecond line that is long', 20, 'first line\n…'],
  ['a cut inside a code block closes the block', 'intro\n```\nline one\nline two that pushes past', 30, 'intro\n```\nline one\n```\n…'],
  ['bodies under the limit are not marked as cut', 'short', 500, 'short'],
]) {
  test(`githubMarkdownToSlack: ${name}`, () => {
    assert.equal(mrkdwn.githubMarkdownToSlack(input, max), expected);
  });
}

test('notifySlack sends the PR description as converted Slack text', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
  await notifications.notifySlack('https://hooks.slack.test/abc', {
    action: 'pr_closed',
    taskName: 'Add row level security',
    taskNumber: 375,
    taskUrl: 'https://portal.test/board',
    projectName: 'Demo',
    description: '## What changed\n\nAdds **RLS** policies.',
  });

  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://hooks.slack.test/abc');
  const [title, description] = JSON.parse(init.body).attachments[0].blocks;
  assert.equal(title.text.text, '*#375 Add row level security*');
  assert.equal(description.text.text, '*What changed*\n\nAdds *RLS* policies.');
});

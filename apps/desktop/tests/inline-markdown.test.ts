import { expect, it } from 'vitest';
import { hastText, inlineTree } from '../src/inlineMarkdown';
import { parseChatMarkdown } from '../src/markdownCache';

const line = (text: string) => inlineTree(parseChatMarkdown(text));
const words = (text: string) => hastText(line(text)).replace(/\s+/g, ' ');
const tags = (text: string) =>
  line(text).children.flatMap((node) => (node.type === 'element' ? [node.tagName] : []));

it.each([
  ['a paragraph', 'Ask **again** about `pricing.md`', 'Ask again about pricing.md'],
  [
    'paragraphs',
    'The import stopped\n\nThree rows are left',
    'The import stopped. Three rows are left',
  ],
  ['an end mark', 'Done.\n\nShall I ship it?', 'Done. Shall I ship it?'],
  ['a heading', '## Before the release\n\nRun the tests', 'Before the release. Run the tests'],
  [
    'a list',
    'Check:\n\n- the page\n- the prices\n\nThen reply',
    'Check: the page · the prices. Then reply',
  ],
  ['numbers', '3. Open it\n4. Press **Export**', '3. Open it · 4. Press Export'],
  [
    'a nested list',
    '1. Open it\n   - on a phone\n2. Close it',
    '1. Open it · on a phone · 2. Close it',
  ],
  ['tasks', '- [x] Prices\n- [ ] Mail', '✓ Prices · Mail'],
  ['a quote', '> Row 118 is empty\n\nFix it', 'Row 118 is empty. Fix it'],
  ['a table', 'Numbers:\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nShip it?', 'Numbers: … Ship it?'],
  ['a table at the end', 'Numbers:\n\n| a | b |\n| - | - |\n| 1 | 2 |', 'Numbers: …'],
  ['one line of code', 'Run this:\n\n```sh\npnpm test\n```', 'Run this: pnpm test'],
  ['more code', 'It fails:\n\n```ts\na();\nb();\n```\n\nFix it', 'It fails: … Fix it'],
  ['a picture', 'The page:\n\n![New page](a.png)\n\nKeep it?', 'The page: … Keep it?'],
  [
    'a picture in a link',
    'The page:\n\n[![New](a.png)](https://a.example)\n\nKeep it?',
    'The page: … Keep it?',
  ],
  ['a picture in a sentence', 'See ![icon](a.png) here', 'See here'],
  [
    'a linked picture in a sentence',
    'Build [![badge](a.png)](https://a.example) is green',
    'Build is green',
  ],
  ['a picture at the start of an item', '- one\n- ![icon](a.png) two', 'one · two'],
  ['a line break in bold', '**One  \ntwo**', 'One two'],
  ['only code', '```sh\npnpm install\npnpm test\n```', 'pnpm install'],
  ['only a table', '| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |', '1, 2'],
  ['only a table head', '| a | b |\n| - | - |', 'a, b'],
  ['only a picture', '![New page](a.png)', 'New page'],
  ['only a picture with no description', '![](a.png)', ''],
  [
    'an item with only a picture',
    '1. Open it\n2. ![shot](a.png)\n\nThen reply',
    '1. Open it. Then reply',
  ],
  ['a ticked item with only a picture', '- [x] ![shot](a.png)\n\nShip it?', 'Ship it?'],
  ['a hard line break', 'One  \nTwo', 'One. Two'],
  ['a footnote', 'It **stopped**[^1]\n\n[^1]: At row 118', 'It stopped'],
  ['a loose list', '- one\n\n  more\n\n- two', 'one. more · two'],
  ['Japanese', '確認する\n\n- 一つ目\n- 二つ目\n\n終わり', '確認する。一つ目 · 二つ目。終わり'],
  ['a Japanese long vowel', 'サーバー\n\n次の行', 'サーバー。次の行'],
  ['a Hindi vowel sign', 'परीक्षण पूरा\n\nअगला', 'परीक्षण पूरा. अगला'],
  ['Arabic', 'اكتمل الاختبار؟\n\nنعم', 'اكتمل الاختبار؟ نعم'],
  ['look-alikes', '2 * 3 * 4, snake_case, C# and < 5 MB', '2 * 3 * 4, snake_case, C# and < 5 MB'],
])('puts %s on one line', (_, text, said) => {
  expect(words(text)).toBe(said);
});

it('keeps bold, code and links, and no block around them', () => {
  expect(tags('**Look** at `main`\n\n- [the report](https://example.com/118)')).toEqual([
    'strong',
    'code',
    'a',
  ]);
});

it('leaves the shared parsed tree as it was', () => {
  const text = 'See [![badge](a.png) the build](https://example.com)\n\n- one';
  const before = structuredClone(parseChatMarkdown(text));
  expect(words(text)).toBe('See the build. one');
  expect(parseChatMarkdown(text)).toEqual(before);
});

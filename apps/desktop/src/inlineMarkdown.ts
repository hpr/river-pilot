import type { Element, ElementContent, Root, RootContent } from 'hast';

/** Elements that are part of a line of text. Any other element is a block of its own. */
const INLINE = new Set('a b code del em i ins kbd mark s span strong sub sup time u'.split(' '));
/** Elements with nothing to say in a line, which leave a gap in it. */
const LEFT_OUT = new Set(['hr', 'img', 'pre', 'table', 'video']);

/** Whether a sentence that ends with this character still needs its end mark. */
const UNFINISHED = /[\p{Alphabetic}\p{N}\p{Pe}\p{Pf}"%]$/u;
/** Scripts whose sentences end with `。`; `ー` ends many Japanese words. */
const IDEOGRAPHIC = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]$/u;

export function hastText(node: Root | RootContent): string {
  if (node.type === 'text') return node.value;
  return 'children' in node ? node.children.map(hastText).join('') : '';
}

/**
 * `tree` as one flowing line, keeping its bold, code and links: paragraphs follow each other as
 * sentences, list items with a dot between them. Tables, pictures and code of more than one line
 * are left out; an ellipsis marks the gap after a colon. With nothing else to say, the line is
 * the first of the code, the table's first row or the picture's description. The daemon joins
 * the plain text of a system notification the same way (`notification_text.rs`).
 */
export function inlineTree(tree: Root): Root {
  const line: ElementContent[] = [];
  let said = '';
  let next: 'sentence' | 'item' | undefined;
  let gap = false;
  let marker = '';
  let lists = 0;
  let code = '';
  let row = '';
  let picture = '';

  function say(node: ElementContent) {
    const words = hastText(node);
    if (!words.trim()) {
      if (words && !next) line.push(node);
      return;
    }
    if (next && said) {
      const colon = /[:：]$/.test(said);
      let joint = ' ';
      if (colon && gap) joint = ' … ';
      // The space before the dot does not break, so no line starts with it.
      else if (next === 'item' && !colon) joint = '\u00a0· ';
      else if (IDEOGRAPHIC.test(said)) joint = '。';
      else if (UNFINISHED.test(said)) joint = '. ';
      const last = line.at(-1);
      if (last?.type === 'text') line[line.length - 1] = { ...last, value: last.value.trimEnd() };
      line.push(text(joint));
    }
    if (marker) line.push(text(marker));
    next = undefined;
    gap = false;
    marker = '';
    line.push(node);
    said = (said + words).trimEnd().slice(-2);
  }

  function leaveOut(node: Element) {
    if (node.tagName === 'pre') code ||= hastText(node).trim().split('\n')[0];
    if (node.tagName === 'table') row ||= firstRow(node);
    if (node.tagName === 'img') picture ||= String(node.properties.alt ?? '').trim();
    gap = true;
  }

  function walk(nodes: readonly RootContent[]) {
    for (const node of nodes) {
      if (node.type === 'text') say(node);
      if (node.type !== 'element' || isFootnote(node)) continue;
      const { tagName, children } = node;
      if (INLINE.has(tagName)) {
        const words = wordsOnly(node);
        if (hastText(words).trim()) say(words);
        else walk(children);
      } else if (tagName === 'img') leaveOut(node);
      else if (tagName === 'br') next ??= 'sentence';
      else if (tagName === 'input') marker += node.properties.checked ? '✓ ' : '';
      else if (tagName === 'ul' || tagName === 'ol') {
        let number = Number(node.properties.start ?? 1);
        let first = lists === 0;
        lists++;
        for (const item of children) {
          if (item.type !== 'element') continue;
          next = first ? 'sentence' : 'item';
          first = false;
          marker = tagName === 'ol' ? `${number++}. ` : '';
          walk(item.children);
          // An item that says nothing takes its number with it.
          marker = '';
        }
        lists--;
        next = 'sentence';
      } else {
        const block = tagName === 'pre' ? hastText(node).trim() : '';
        next ??= 'sentence';
        if (block && !block.includes('\n')) say(element('code', [text(block)]));
        else if (LEFT_OUT.has(tagName)) leaveOut(node);
        else walk(children);
        next = 'sentence';
      }
    }
  }

  walk(tree.children);
  if (!said) return { type: 'root', children: [text(code || row || picture)] };
  if (gap && /[:：]$/.test(said)) line.push(text(' …'));
  return { type: 'root', children: line };
}

function text(value: string): ElementContent {
  return { type: 'text', value };
}

function element(tagName: string, children: ElementContent[]): Element {
  return { type: 'element', tagName, properties: {}, children };
}

/** The footnotes under a message, or a mark that points at one. */
function isFootnote({ tagName, properties, children }: Element): boolean {
  if (tagName === 'section') return properties.dataFootnotes !== undefined;
  const [mark] = children;
  return (
    tagName === 'sup' && mark?.type === 'element' && mark.properties.dataFootnoteRef !== undefined
  );
}

/** `node` as words on one line: no pictures, footnote marks or line breaks in it. The parsed tree
 * is shared, so it is never changed. */
function wordsOnly(node: Element): Element {
  const children = node.children
    .filter(
      (child) => child.type !== 'element' || !(LEFT_OUT.has(child.tagName) || isFootnote(child)),
    )
    .map((child) => {
      if (child.type !== 'element') return child;
      return child.tagName === 'br' ? text(' ') : wordsOnly(child);
    });
  return { ...node, children };
}

/** The first row under a table's head, or the head when it has no other. */
function firstRow(table: Element): string {
  const rows: Element[] = [];
  const collect = (node: Element) => {
    for (const child of node.children) {
      if (child.type !== 'element') continue;
      if (child.tagName === 'tr') rows.push(child);
      else collect(child);
    }
  };
  collect(table);
  const cells = (rows[1] ?? rows[0])?.children.filter((cell) => cell.type === 'element') ?? [];
  return cells
    .map((cell) => hastText(cell).trim())
    .filter(Boolean)
    .join(', ');
}

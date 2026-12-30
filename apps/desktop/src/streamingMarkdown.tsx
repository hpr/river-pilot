import { Fragment, type ReactNode } from 'react';
import type { Root } from 'hast';
import type { PluggableList } from 'unified';
import { createMarkdownParser } from './markdownTree';
import { isImageOnlyHastParagraph } from './imageGallery';
import { escapeRegex } from './linkClassifier';

// Roughly 64 blocks plus the HAST newlines between them. Smaller groups mean
// more React siblings to reconcile; larger groups reparse more of the tail.
const MIN_NODES = 127;

// Character references can decode into `#`, `/`, `@`, or `:`, changing how
// repository references parse across blocks.
const encodedEntity = /&(?:#x[a-f\d]+|#\d+|[a-z][a-z\d]*);/i;

// `#N` PR references or lowercase 7–40 hex commit SHAs (both digit and letter,
// matching `prLinks.ts`), whose linking depends on message-wide repo/UUID context.
// `_` is omitted from lookarounds so `_dead1234_` emphasis still matches.
const crossBlockRef =
  /#\d|(?<![\p{L}\p{N}/@:#\\.-])(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,40}(?![\p{L}\p{N}/@#-]|(?:\.[\p{L}\p{N}]))/u;

// Message-wide repository or UUID context that can affect `#N` or commit SHAs
// in another block: GitHub URLs, `owner/repo` mentions (also covering
// `owner/repo#N` and `owner/repo@sha`), `word #N` / `word#N` (matched in linear
// time via the final repo char before `#N`), UUIDs, or `thread|brief|plan|artifact:` refs.
const repoDependency =
  /https:\/\/github\.com\/[a-z\d](?:[a-z\d-]*[a-z\d])?\/[a-z\d._-]*[a-z\d_-]|(?<![\p{L}\p{N}/.-])[a-z\d](?:[a-z\d-]*[a-z\d])?\/[a-z\d._-]*[a-z\d_-](?![\p{L}\p{N}/])|[a-z\d_-][ \t]?#[1-9]\d*|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:thread|brief|plan|artifact):[0-9a-f]{7,40}\b/iu;

const commonMarkEscapes = /\\([!-/:-@[-`{-~])/g;

/** One cache per mounted reply and plugin configuration. No previous revisions. */
export function streamingMarkdown(
  plugins: PluggableList,
  repository: boolean,
  render: (tree: Root) => ReactNode,
  otherRepoNames: readonly string[] = [],
) {
  const parse = createMarkdownParser(plugins, { keepBlockPositions: true });
  const blankLine = /\r?\n[ \t]*\r?\n/y;
  const otherRepoPattern =
    repository && otherRepoNames.length
      ? new RegExp(
          `(?<![\\p{L}\\p{N}/.-])(?:${otherRepoNames.map(escapeRegex).join('|')})(?![\\p{L}\\p{N}/-])`,
          'iu',
        )
      : undefined;
  const hasCrossBlockRef = (chunk: string) => {
    if (crossBlockRef.test(chunk)) return true;
    return chunk.includes('\\') && crossBlockRef.test(chunk.replace(commonMarkEscapes, '$1'));
  };
  const hasRepoDep = (chunk: string) => {
    if (repoDependency.test(chunk) || Boolean(otherRepoPattern?.test(chunk))) return true;
    if (!chunk.includes('\\')) return false;
    const unescaped = chunk.replace(commonMarkEscapes, '$1');
    return repoDependency.test(unescaped) || Boolean(otherRepoPattern?.test(unescaped));
  };
  let prefix = '';
  let resume = 0;
  let groups: ReactNode[] = [];
  let prefixHasRef = false;
  let prefixHasDep = false;
  return (text: string) => {
    // A definition or HTML entity can change earlier links, footnotes, or
    // encoded repository references across the whole message.
    const global = text.includes(']:') || (repository && encodedEntity.test(text));
    const reset = () => {
      prefix = '';
      resume = 0;
      groups = [];
      prefixHasRef = false;
      prefixHasDep = false;
    };
    if (global || !text.startsWith(prefix)) {
      reset();
    } else if (repository && resume > 0) {
      // Only invalidate sealed blocks when the unsealed tail actually interacts
      // with them across block boundaries (`remarkPrLinks` message-wide context).
      const tail = text.slice(resume);
      if ((prefixHasRef && hasRepoDep(tail)) || (prefixHasDep && hasCrossBlockRef(tail))) {
        reset();
      }
    }
    // Keep the separating blank line in the parser input. Restore the HAST
    // newline between blocks only if the tail contains a visible block.
    const { children } = parse(text.slice(resume));
    if (resume && children.length) children.unshift({ type: 'text', value: '\n' });
    const result = groups.slice();
    let start = 0;
    function emit(end: number) {
      const chunk = children.slice(start, end);
      result.push(
        <Fragment key={result.length}>{render({ type: 'root', children: chunk })}</Fragment>,
      );
      start = end;
    }
    // Only seal after a blank-line-terminated top-level paragraph. A blank
    // line alone can be inside an open list, fence, or other container. Use
    // the same fragment boundaries on a full parse to preserve selection.
    let last = 0;
    let boundary = 0;
    for (let i = MIN_NODES - 1; i < children.length; i++) {
      const node = children[i];
      if (node.type !== 'element' || node.tagName !== 'p' || isImageOnlyHastParagraph(node))
        continue;
      const end = node.position?.end.offset;
      if (end === undefined) continue;
      blankLine.lastIndex = resume + end;
      if (!blankLine.test(text)) continue;
      emit(i + 1);
      last = resume + end;
      boundary = blankLine.lastIndex;
      i += MIN_NODES - 1;
    }
    if (last && !global) {
      const sealedChunk = text.slice(resume, boundary);
      const nextHasRef = prefixHasRef || (repository && hasCrossBlockRef(sealedChunk));
      const nextHasDep = prefixHasDep || (repository && hasRepoDep(sealedChunk));
      const remainingTail = text.slice(last);
      const tailInteracts =
        repository &&
        ((nextHasRef && hasRepoDep(remainingTail)) ||
          (nextHasDep && hasCrossBlockRef(remainingTail)));
      if (!tailInteracts) {
        resume = last;
        prefix = text.slice(0, boundary);
        groups = result.slice();
        prefixHasRef = nextHasRef;
        prefixHasDep = nextHasDep;
      }
    }
    if (start < children.length) emit(children.length);
    return result;
  };
}

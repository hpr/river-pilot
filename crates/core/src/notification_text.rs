//! What a notification says of a message written in Markdown: its words, in
//! reading order, without the marks.

use std::ops::Range;

use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use unicode_segmentation::UnicodeSegmentation;

/// The most characters a notification says: four lines on an iPhone's lock screen.
const LIMIT: usize = 180;
/// The longest web address shown whole.
const ADDRESS_LIMIT: usize = 40;
/// The most bytes of Markdown examined, bounding time and memory on huge messages.
const INPUT_LIMIT: usize = 64 * 1024;
/// HTML tags that only lay text out: they go, and any other `<word>` is text.
const LAYOUT_TAGS: [&str; 24] = [
    "a", "b", "br", "center", "code", "del", "details", "div", "em", "h1", "h2", "h3", "hr", "i",
    "img", "ins", "kbd", "p", "s", "span", "strong", "sub", "summary", "sup",
];
/// Layout tags that separate blocks or lines, starting a new part.
const BLOCK_TAGS: [&str; 10] = [
    "br", "center", "details", "div", "h1", "h2", "h3", "hr", "p", "summary",
];

/// Punctuation stripped from the end of a word-cut prefix before appending `…`.
const CUT_TRIM: &str = "·,;:([{\"'/@#“‘«（「…";
/// ASCII bytes that terminate a bare web address.
const URL_STOP: &[u8] = b"<>\"'`[]{}";

/// What stands in for a message with no words of its own, best first.
#[derive(Default)]
struct Fallback {
    code: Option<String>,
    row: Option<String>,
    picture: Option<String>,
}

/// How a part of a message follows the one before it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Follows {
    /// As a new sentence.
    #[default]
    Text,
    /// As the next item of the same list.
    Item,
}

/// A paragraph, a heading, or a list item: words that belong together.
#[derive(Debug, Default)]
struct Part {
    follows: Follows,
    /// Something between this part and the one before was left out.
    after_gap: bool,
    text: String,
    /// Byte offset in `text` where the unshortened non-code tail starts.
    plain_from: usize,
}

impl Part {
    fn push(&mut self, text: &str, code: bool) {
        if code {
            self.shorten_plain_tail();
            self.text.push_str(text);
            self.plain_from = self.text.len();
        } else {
            self.text.push_str(text);
        }
    }

    fn finish(&mut self) {
        self.shorten_plain_tail();
        self.text.truncate(self.text.trim_end().len());
        self.plain_from = self.text.len();
    }

    fn shorten_plain_tail(&mut self) {
        if self.plain_from < self.text.len() {
            let tail = &self.text[self.plain_from..];
            if tail.contains("://") {
                let shortened = shorten_addresses(tail);
                self.text.truncate(self.plain_from);
                self.text.push_str(&shortened);
            }
            self.plain_from = self.text.len();
        }
    }
}

#[derive(Default)]
struct Words {
    parts: Vec<Part>,
    /// The next words start a new part, following this way.
    next: Option<Follows>,
    /// Something was left out since the last words.
    skipped: bool,
    /// The number or tick of the list item the next words start.
    marker: Option<String>,
}

impl Words {
    fn push(&mut self, text: &str, code: bool) {
        if self.next.is_some() || self.parts.is_empty() {
            let text = text.trim_start();
            if text.is_empty() {
                return;
            }
            if let Some(part) = self.parts.last_mut() {
                part.finish();
            }
            let mut part = Part {
                follows: self.next.take().unwrap_or_default(),
                after_gap: std::mem::take(&mut self.skipped),
                text: String::new(),
                plain_from: 0,
            };
            if let Some(marker) = self.marker.take() {
                part.push(&marker, false);
            }
            part.push(text, code);
            self.parts.push(part);
        } else if let Some(part) = self.parts.last_mut() {
            if !text.trim().is_empty() {
                self.skipped = false;
            }
            part.push(text, code);
        }
    }

    fn starts(&mut self, follows: Follows) {
        self.next = Some(follows);
    }

    /// The parts as one text.
    fn joined(self) -> String {
        let mut all = String::new();
        for part in self.parts {
            if !all.is_empty() {
                let last = last_base_char(&all).unwrap_or(' ');
                let gap = match last {
                    ':' | '：' if part.after_gap => " … ",
                    _ if part.follows == Follows::Item && last != ':' && last != '：' => " · ",
                    last if ideographic(last) => "。",
                    last if last.is_alphanumeric() || matches!(last, ')' | ']' | '"' | '%') => ". ",
                    _ => " ",
                };
                all.push_str(gap);
            }
            all.push_str(&part.text);
        }
        if self.skipped && matches!(last_base_char(&all), Some(':' | '：')) {
            all.push_str(" …");
        }
        all
    }
}

#[derive(Default)]
struct TableCapture {
    rows: usize,
    header: Vec<String>,
    row: Vec<String>,
    cell: String,
    struck: usize,
}

struct PictureCapture {
    depth: usize,
    struck: usize,
    alt: String,
}

/// Base character of the last grapheme cluster, so NFD combining marks do not
/// hide the letter or punctuation they attach to.
fn last_base_char(text: &str) -> Option<char> {
    text.graphemes(true).next_back()?.chars().next()
}

/// Whether `c` is of a script whose sentences end with `。`.
fn ideographic(c: char) -> bool {
    matches!(c, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{9fff}')
}

/// `markdown` as a notification says it: its words in reading order without the
/// marks, at most 180 characters. A longer message keeps its start and, if it
/// ends with a question, that question. Reads at most the first 64 KiB of
/// `markdown`, so a message over 64 KiB does not keep its closing question.
pub fn plain(markdown: &str) -> String {
    plain_within(markdown, LIMIT)
}

fn plain_within(markdown: &str, limit: usize) -> String {
    let markdown = &markdown[..markdown.floor_char_boundary(INPUT_LIMIT)];
    let words = words(markdown);
    let asks = question(&words).map(|asks| collapse_whitespace(&asks));
    let text = collapse_whitespace(&words.joined());
    match asks.and_then(|asks| Some((limit.checked_sub(asks.graphemes(true).count() + 1)?, asks))) {
        Some((room, asks))
            if text.graphemes(true).nth(limit).is_some() && room > 0 && room >= limit / 2 =>
        {
            format!("{} {asks}", cut(&text, room))
        }
        _ => cut(&text, limit),
    }
}

fn words(markdown: &str) -> Words {
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES;
    let mut words = Words::default();
    let mut fallback = Fallback::default();
    let mut lists: Vec<Option<u64>> = Vec::new();
    let mut list_start: Option<usize> = None;
    let mut struck = 0usize;
    let mut literal: Vec<Option<&str>> = Vec::new();
    let mut code: Option<String> = None;
    let mut table: Option<TableCapture> = None;
    let mut picture: Option<PictureCapture> = None;
    let mut footnote_depth = 0usize;
    let mut in_html_comment = false;

    for (event, range) in Parser::new_ext(markdown, options).into_offset_iter() {
        // Inside a table, a picture, a footnote definition, struck-out text, or
        // a code block nothing is said directly; tables, pictures, and code
        // blocks keep what may stand in for a message with no other words.
        if let Some(cap) = &mut table {
            match event {
                Event::Start(Tag::TableRow) => cap.rows += 1,
                Event::Start(Tag::TableCell) => cap.cell.clear(),
                Event::End(TagEnd::TableCell) if cap.rows <= 1 => {
                    let cell = cap.cell.trim();
                    if !cell.is_empty() {
                        (if cap.rows == 1 {
                            &mut cap.row
                        } else {
                            &mut cap.header
                        })
                        .push(cell.to_owned());
                    }
                    cap.cell.clear();
                }
                Event::End(TagEnd::Table) => {
                    let cells = if !cap.row.is_empty() {
                        &cap.row
                    } else {
                        &cap.header
                    };
                    if !cells.is_empty() {
                        fallback.row.get_or_insert_with(|| cells.join(", "));
                    }
                    table = None;
                    words.skipped = true;
                    words.starts(Follows::Text);
                }
                _ if cap.rows <= 1 => capture_inline(&event, &mut cap.struck, &mut cap.cell),
                _ => {}
            }
            continue;
        }
        if let Some(pic) = &mut picture {
            match event {
                Event::Start(Tag::Image { .. }) => pic.depth += 1,
                Event::End(TagEnd::Image) if pic.depth > 1 => pic.depth -= 1,
                Event::End(TagEnd::Image) => {
                    let alt = pic.alt.trim();
                    if !alt.is_empty() {
                        fallback.picture.get_or_insert_with(|| alt.to_owned());
                    }
                    picture = None;
                    words.skipped = true;
                }
                _ => capture_inline(&event, &mut pic.struck, &mut pic.alt),
            }
            continue;
        }
        if footnote_depth > 0 {
            match event {
                Event::Start(Tag::FootnoteDefinition(_)) => footnote_depth += 1,
                Event::End(TagEnd::FootnoteDefinition) => footnote_depth -= 1,
                _ => {}
            }
            continue;
        }
        if struck > 0 {
            match event {
                Event::Start(Tag::Strikethrough) => struck += 1,
                Event::End(TagEnd::Strikethrough) => struck -= 1,
                _ => {}
            }
            continue;
        }
        if let Some(block) = &mut code {
            match event {
                Event::Text(text) => block.push_str(&text),
                Event::End(TagEnd::CodeBlock) => {
                    let block = code.take().unwrap_or_default();
                    let mut lines = block.lines().map(str::trim).filter(|line| !line.is_empty());
                    words.starts(Follows::Text);
                    match (lines.next(), lines.next()) {
                        (Some(line), None) => words.push(line, true),
                        (Some(line), Some(_)) => {
                            fallback.code.get_or_insert_with(|| line.to_owned());
                            words.skipped = true;
                        }
                        (None, _) => {}
                    }
                    words.starts(Follows::Text);
                }
                _ => {}
            }
            continue;
        }

        match event {
            Event::Start(Tag::Table(_)) => table = Some(TableCapture::default()),
            Event::Start(Tag::Image { .. }) => {
                picture = Some(PictureCapture {
                    depth: 1,
                    struck: 0,
                    alt: String::new(),
                });
            }
            Event::Start(Tag::FootnoteDefinition(_)) => footnote_depth = 1,
            Event::Start(Tag::Strikethrough) => struck = 1,
            Event::Start(Tag::CodeBlock(_)) => code = Some(String::new()),
            Event::Start(Tag::List(first)) => {
                if lists.is_empty() {
                    list_start = Some(words.parts.len());
                }
                lists.push(first);
            }
            Event::End(TagEnd::List(_)) => {
                lists.pop();
                if lists.is_empty() {
                    list_start = None;
                }
                words.marker = None;
                words.starts(Follows::Text);
            }
            Event::Start(Tag::Item) => {
                words.starts(if list_start == Some(words.parts.len()) {
                    Follows::Text
                } else {
                    Follows::Item
                });
                words.marker = match lists.last_mut() {
                    Some(Some(next)) => {
                        let current = *next;
                        *next = next.saturating_add(1);
                        Some(format!("{current}. "))
                    }
                    _ => None,
                };
            }
            Event::End(TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::Item)
            | Event::Rule
            | Event::HardBreak => words.starts(Follows::Text),
            Event::End(TagEnd::HtmlBlock) => in_html_comment = false,
            Event::TaskListMarker(true) => words.marker = Some("✓ ".to_owned()),
            Event::Start(Tag::Strong | Tag::Emphasis) => {
                let width = 1 + usize::from(matches!(event, Event::Start(Tag::Strong)));
                let marks = markdown
                    .get(range.start..range.start.saturating_add(width))
                    .filter(|marks| part_of_a_path(markdown, &range, marks.starts_with('*')));
                if let Some(marks) = marks {
                    words.push(marks, false);
                }
                literal.push(marks);
            }
            Event::End(TagEnd::Strong | TagEnd::Emphasis) => {
                if let Some(marks) = literal.pop().flatten() {
                    words.push(marks, false);
                }
            }
            Event::Text(text) => words.push(&text, false),
            Event::Code(text) => words.push(&text, true),
            Event::SoftBreak => words.push(" ", false),
            Event::Html(html) => push_html(&html, &mut in_html_comment, &mut words),
            Event::InlineHtml(html) => push_html(&html, &mut false, &mut words),
            _ => {}
        }
    }

    if words.parts.is_empty() {
        let (text, is_code) = [
            fallback.code.map(|t| (t, true)),
            fallback.row.map(|t| (t, false)),
            fallback.picture.map(|t| (t, false)),
        ]
        .into_iter()
        .flatten()
        .find(|(text, _)| !text.is_empty())
        .unwrap_or_else(|| ("New message".to_owned(), false));
        words.push(&text, is_code);
    }
    if let Some(part) = words.parts.last_mut() {
        part.finish();
    }
    words
}

fn capture_inline(event: &Event<'_>, struck: &mut usize, dst: &mut String) {
    match event {
        Event::Start(Tag::Strikethrough) => *struck += 1,
        Event::End(TagEnd::Strikethrough) => *struck = struck.saturating_sub(1),
        _ if *struck > 0 => {}
        Event::Text(text) | Event::Code(text) => dst.push_str(text),
        Event::SoftBreak => dst.push(' '),
        Event::InlineHtml(tag) if !tag.starts_with("<!--") => match layout_tag(tag) {
            Some(name) if BLOCK_TAGS.contains(&name) => dst.push(' '),
            Some(_) => {}
            None => dst.push_str(tag),
        },
        _ => {}
    }
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The question a message ends with, if it ends with one.
fn question(words: &Words) -> Option<String> {
    let text = words.parts.last()?.text.as_str();
    let last = text.unicode_sentences().last()?.trim();
    last.ends_with(['?', '？', '؟']).then(|| last.to_owned())
}

/// The start of `text` in at most `limit` characters: up to the end of a
/// sentence when one ends in the second half, else up to a whole word.
fn cut(text: &str, limit: usize) -> String {
    if limit == 0 {
        return String::new();
    }
    if text.graphemes(true).nth(limit).is_none() {
        return text.to_owned();
    }
    let mut end = 0;
    let mut used = 0;
    for (at, sentence) in text.split_sentence_bound_indices() {
        used += sentence
            .graphemes(true)
            .take((limit + 2).saturating_sub(used))
            .count();
        let trimmed = sentence.trim_end();
        let trailing = usize::from(sentence.len() != trimmed.len());
        let kept_len = used.saturating_sub(trailing);
        if kept_len + 2 > limit {
            break;
        }
        if used >= limit / 2 && !trimmed.is_empty() && !ends_with_list_number(trimmed) {
            end = at + sentence.len();
        }
    }
    if end > 0 {
        let kept = text[..end].trim_end();
        return if kept.ends_with('…') {
            kept.to_owned()
        } else {
            format!("{kept} …")
        };
    }
    used = 0;
    for (at, word) in text.split_word_bound_indices() {
        used += word
            .graphemes(true)
            .take((limit + 1).saturating_sub(used))
            .count();
        if used + 1 > limit {
            break;
        }
        end = at + word.len();
    }
    let kept = text[..end].trim_end_matches(|c: char| c.is_whitespace() || CUT_TRIM.contains(c));
    if kept
        .chars()
        .any(|c| !c.is_ascii_punctuation() && !c.is_whitespace())
    {
        return format!("{kept}…");
    }
    // One word longer than the whole notification: nothing to keep whole.
    let end = text
        .grapheme_indices(true)
        .nth(limit - 1)
        .map_or(text.len(), |(at, _)| at);
    format!("{}…", text[..end].trim_end_matches('…'))
}

/// Whether `trimmed` ends with a numbered-list marker (`1.`, `· 2.`, `: 1.`)
/// rather than a sentence ending in a number (`#482.`, `v2.`, `18:00.`, `in 2026.`).
fn ends_with_list_number(trimmed: &str) -> bool {
    let Some(without_dot) = trimmed.strip_suffix('.') else {
        return false;
    };
    let before = without_dot.trim_end_matches(|c: char| c.is_ascii_digit());
    if before.len() == without_dot.len() {
        return false;
    }
    before.is_empty()
        || before.ends_with('。')
        || (before.ends_with(char::is_whitespace)
            && !before
                .trim_end()
                .chars()
                .next_back()
                .is_some_and(char::is_alphanumeric))
}

/// Whether the marks at `range` belong to a file path or glob rather than
/// formatting, as in `src/__tests__/a.ts`, `__init__.py`, and `src/**/*.ts`.
fn part_of_a_path(markdown: &str, range: &Range<usize>, star: bool) -> bool {
    let before = markdown
        .get(..range.start)
        .and_then(|s| s.chars().next_back());
    let mut after = markdown.get(range.end..).unwrap_or_default().chars();
    let next = after.next();
    let before_sep = matches!(before, Some('/' | '\\'));
    let after_path = matches!(next, Some('/' | '\\'))
        || (next == Some('.') && after.next().is_some_and(|c| c.is_ascii_alphabetic()));
    if star {
        before_sep && after_path
    } else {
        before_sep || after_path
    }
}

fn push_html(mut text: &str, in_comment: &mut bool, words: &mut Words) {
    while !text.is_empty() {
        if *in_comment {
            let Some(end) = text.find("-->") else {
                return;
            };
            *in_comment = false;
            text = &text[end + 3..];
            continue;
        }
        let Some(lt) = text.find('<') else {
            words.push(text, false);
            return;
        };
        if lt > 0 {
            words.push(&text[..lt], false);
            text = &text[lt..];
        }
        if text.starts_with("<!--") {
            if let Some(rest) = text
                .strip_prefix("<!-->")
                .or_else(|| text.strip_prefix("<!--->"))
            {
                text = rest;
            } else {
                *in_comment = true;
                text = &text[4..];
            }
            continue;
        }
        let Some(gt) = text.find('>') else {
            words.push(text, false);
            return;
        };
        if let Some(next_lt) = text[1..gt].find('<') {
            words.push(&text[..1 + next_lt], false);
            text = &text[1 + next_lt..];
            continue;
        }
        let tag = &text[..=gt];
        match layout_tag(tag) {
            Some(name) if BLOCK_TAGS.contains(&name) => words.starts(Follows::Text),
            Some(_) => {}
            None => words.push(tag, false),
        }
        text = &text[gt + 1..];
    }
}

fn layout_tag(tag: &str) -> Option<&'static str> {
    let rest = tag.strip_prefix('<')?;
    let rest = rest.strip_prefix('/').unwrap_or(rest);
    let end = rest
        .find(|c: char| !c.is_ascii_alphanumeric())
        .unwrap_or(rest.len());
    let name = &rest[..end];
    if !matches!(
        rest[end..].chars().next(),
        Some('>' | '/' | ' ' | '\t' | '\n' | '\r')
    ) {
        return None;
    }
    LAYOUT_TAGS.iter().copied().find(|&known| known == name)
}

fn shorten_addresses(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut pos = 0;
    while let Some(offset) = text[pos..].find("://") {
        let sep = pos + offset;
        let scheme_len = if text[pos..sep].ends_with("https") {
            5
        } else if text[pos..sep].ends_with("http") {
            4
        } else {
            out.push_str(&text[pos..sep + 3]);
            pos = sep + 3;
            continue;
        };
        let start = sep - scheme_len;
        let in_word = start > 0
            && (bytes[start - 1].is_ascii_alphanumeric()
                || matches!(bytes[start - 1], b'+' | b'-' | b'.'));
        if in_word {
            out.push_str(&text[pos..sep + 3]);
            pos = sep + 3;
            continue;
        }
        out.push_str(&text[pos..start]);
        let mut end = sep + 3;
        while end < bytes.len() {
            let b = bytes[end];
            if !b.is_ascii_graphic() || URL_STOP.contains(&b) {
                break;
            }
            if b == b','
                && (text[end + 1..].starts_with("http://")
                    || text[end + 1..].starts_with("https://"))
            {
                break;
            }
            end += 1;
        }
        let mut url = &text[start..end];
        let (open, mut close) = url.bytes().fold((0usize, 0usize), |(o, c), b| {
            (o + usize::from(b == b'('), c + usize::from(b == b')'))
        });
        loop {
            if let Some(trimmed) = url.strip_suffix(['.', ',', ';', ':', '!', '?']) {
                url = trimmed;
            } else if close > open
                && let Some(trimmed) = url.strip_suffix(')')
            {
                url = trimmed;
                close -= 1;
            } else {
                break;
            }
        }
        out.push_str(&address(url));
        pos = start + url.len();
    }
    out.push_str(&text[pos..]);
    out
}

/// A web address as people say it: a GitHub pull request or issue by its
/// repository and number, any other without its scheme and query.
fn address(url: &str) -> String {
    let short = url
        .split_once("://")
        .map_or(url, |(_, rest)| rest)
        .trim_start_matches("www.");
    let short = short.split(['?', '#']).next().unwrap_or(short);
    let short = short.trim_end_matches('/');
    if short.is_empty() {
        return url.to_owned();
    }
    let parts: Vec<&str> = short.split('/').collect();
    if let [
        "github.com",
        owner,
        repository,
        "pull" | "issues",
        number,
        ..,
    ] = parts[..]
        && !owner.is_empty()
        && !repository.is_empty()
        && !number.is_empty()
        && number.bytes().all(|b| b.is_ascii_digit())
    {
        return format!("{repository}#{number}");
    }
    if short.chars().count() <= ADDRESS_LIMIT || parts.len() == 1 {
        return short.to_owned();
    }
    format!("{}/…", parts[0])
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use unicode_segmentation::UnicodeSegmentation;

    use super::{INPUT_LIMIT, LIMIT, plain, plain_within, shorten_addresses};

    #[test]
    fn approved_fixtures_match_plain_output_exactly() {
        let cases = [
            (
                "arabic",
                "**زر التصدير يعمل الآن على الهاتف.** افتح `Reports` ثم اضغط على [تصدير](https://test.example.com/reports).",
                "زر التصدير يعمل الآن على الهاتف. افتح Reports ثم اضغط على تصدير.",
            ),
            (
                "bare",
                "Merged: https://github.com/acme/storefront/pull/482. The page is https://www.example.com/pricing?ref=mail and <https://test.example.com/a/very/long/path/that/never/ends/1234567890>",
                "Merged: storefront#482. The page is example.com/pricing and test.example.com/…",
            ),
            (
                "bigword",
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa…",
            ),
            (
                "bold",
                "**The export button works on phones again.** It was hidden behind the cookie bar on screens under 400 px.\n\n**To test:** open `Reports`, then tap *Export*.",
                "The export button works on phones again. It was hidden behind the cookie bar on screens under 400 px. To test: open Reports, then tap Export.",
            ),
            (
                "brief",
                "I wrote it up: [Checkout numbers](brief:5b0e9c1a). 🎉 See [`limits.ts`](src/cart/limits.ts#L12).",
                "I wrote it up: Checkout numbers. 🎉 See limits.ts.",
            ),
            ("cjkbold", "这是**重点**内容,请看。", "这是重点内容,请看。"),
            (
                "code",
                "The build failed because `MAX_ITEMS` was set twice:\n\n```ts\nconst MAX_ITEMS = 50;\nconst MAX_ITEMS = 100;\n```\n\nI kept `100`, as `src/cart/limits.ts` says.",
                "The build failed because MAX_ITEMS was set twice: … I kept 100, as src/cart/limits.ts says.",
            ),
            (
                "code_line",
                "Run this:\n\n```sh\npnpm test\n```",
                "Run this: pnpm test",
            ),
            (
                "code_only",
                "```sh\npnpm install\npnpm test\n```",
                "pnpm install",
            ),
            (
                "error",
                "## The nightly import stopped\n\n`orders_2026_12.csv` has **3 rows without a price**:\n\n> Row 118: price is empty\n\nThe other 2,140 rows are in.",
                "The nightly import stopped. orders_2026_12.csv has 3 rows without a price: Row 118: price is empty. The other 2,140 rows are in.",
            ),
            (
                "html",
                "Line one<br>line two <!-- note --> and <kbd>Esc</kbd>\n\n---\n\nEnd",
                "Line one. line two and Esc. End",
            ),
            (
                "japanese",
                "**書き出しボタンがスマートフォンでも使えます。** 確認するには`Reports`を開き、[書き出し](https://test.example.com/reports)を押してください。",
                "書き出しボタンがスマートフォンでも使えます。 確認するにはReportsを開き、書き出しを押してください。",
            ),
            (
                "link",
                "[storefront#482](https://github.com/acme/storefront/pull/482) is merged and on the test site. [@Release notes](thread:5b0e9c1a-7a41-4f0e-9a3d-2c1f6f0f7e55) has the text for the announcement.",
                "storefront#482 is merged and on the test site. @Release notes has the text for the announcement.",
            ),
            (
                "list",
                "**Three things are ready to check on the test site:**\n\n- The new checkout page\n- Prices in `€` and `kr`\n- A single confirmation mail instead of two\n\nNothing is live yet.",
                "Three things are ready to check on the test site: The new checkout page · Prices in € and kr · A single confirmation mail instead of two. Nothing is live yet.",
            ),
            (
                "long",
                "**Done.** The cart now keeps its contents when someone signs in, on every page and on phones. Before, it was emptied whenever the sign-in page opened in a new tab.\n\n### What changed\n\n- The cart is saved with the *account*, not only in the browser\n- Two carts are **merged**, and duplicates are counted once\n- Items that are sold out stay visible, in grey\n\n### How to test\n\n1. Put two things in the cart\n2. Sign in from a [private window](https://test.example.com/login)\n3. Open the cart: both are still there\n\nI also removed `legacyCart.ts`, which nothing used any more. All 212 tests pass. Can I put it live tonight?",
                "Done. The cart now keeps its contents when someone signs in, on every page and on phones. … Can I put it live tonight?",
            ),
            (
                "look1",
                "2 * 3 * 4 = 24, and snake_case_names, C# and a_b stay",
                "2 * 3 * 4 = 24, and snake_case_names, C# and a_b stay",
            ),
            (
                "look2",
                "I changed src/__tests__/cart_test.ts, src/**/*.ts and lib/**/*.ts, and __init__.py",
                "I changed src/__tests__/cart_test.ts, src/**/*.ts and lib/**/*.ts, and __init__.py",
            ),
            (
                "look3",
                "Vec<String> is < 5 MB & costs $5 or ~10 kr, was ~~12 kr~~, #5 in the list",
                "Vec<String> is < 5 MB & costs $5 or ~10 kr, was , #5 in the list",
            ),
            (
                "nested",
                "Steps:\n\n1. Open the page\n   - on a phone\n   - on a laptop\n2. Press **Export**",
                "Steps: 1. Open the page · on a phone · on a laptop · 2. Press Export",
            ),
            ("pic_none", "![](shots/checkout.png)", "New message"),
            (
                "pic_only",
                "![The new checkout page](shots/checkout.png)",
                "The new checkout page",
            ),
            (
                "pic_text",
                "Here is the page:\n\n![The new checkout page](shots/checkout.png)\n\nShall I keep the blue button?",
                "Here is the page: … Shall I keep the blue button?",
            ),
            (
                "question",
                "Which price should **new customers** see first?\n\n1. The [monthly price](https://shop.example.com/pricing#monthly)\n2. The *yearly* price, which is `20%` lower",
                "Which price should new customers see first? 1. The monthly price · 2. The yearly price, which is 20% lower",
            ),
            (
                "reminder",
                "Check the **release build** and the [crash report](https://test.example.com/crashes/118) before `main` is frozen at 18:00",
                "Check the release build and the crash report before main is frozen at 18:00",
            ),
            (
                "reminder2",
                "**Ask again** about the yearly price: see `pricing.md`",
                "Ask again about the yearly price: see pricing.md",
            ),
            (
                "reminder3",
                "Look at [storefront#482](https://github.com/acme/storefront/pull/482) once its tests are *green*",
                "Look at storefront#482 once its tests are green",
            ),
            (
                "table",
                "**Search is 3× faster.** Measured on the test site:\n\n| Page | Before | After |\n| --- | --- | --- |\n| Home | 1.8 s | 0.6 s |\n| Results | 2.4 s | 0.7 s |\n\nShould I turn it on for everyone?",
                "Search is 3× faster. Measured on the test site: … Should I turn it on for everyone?",
            ),
            (
                "table_only",
                "| Page | Before | After |\n| --- | --- | --- |\n| Home | 1.8 s | 0.6 s |\n| Results | 2.4 s | 0.7 s |",
                "Home, 1.8 s, 0.6 s",
            ),
            (
                "tablecolon_end",
                "The numbers:\n\n| a | b |\n|---|---|\n| 1 | 2 |",
                "The numbers: …",
            ),
            (
                "tasks",
                "- [x] Checkout page\n- [x] Prices\n- [ ] Mail",
                "✓ Checkout page · ✓ Prices · Mail",
            ),
        ];

        for (name, raw, expected) in cases {
            let actual = plain(raw);
            assert_eq!(actual, expected, "fixture `{name}`");
            assert!(
                actual.graphemes(true).count() <= LIMIT,
                "fixture `{name}` exceeded {LIMIT} graphemes"
            );
        }
    }

    #[test]
    fn formatting_paths_and_strikethrough_rules() {
        assert_eq!(
            plain("# Heading\n\n> Quoted **bold** and *italic* and `code`"),
            "Heading. Quoted bold and italic and code"
        );
        assert_eq!(plain("Keep ~~drop src/__tests__/a.ts~~ this"), "Keep this");
        assert_eq!(plain("~~only struck~~"), "New message");

        // Emphasis touching `/` or `.digit` in prose is stripped; globs and `__` paths stay.
        assert_eq!(plain("Use **GET**/**POST** here"), "Use GET/POST here");
        assert_eq!(plain("Works on *iOS*/*Android*"), "Works on iOS/Android");
        assert_eq!(plain("Choose **yes**/**no**"), "Choose yes/no");
        assert_eq!(plain("Released **v1**.2 today"), "Released v1.2 today");
        assert_eq!(plain("Path is foo/**bar**"), "Path is foo/bar");
        assert_eq!(plain("src/*.ts and lib/*.ts"), "src/*.ts and lib/*.ts");
        assert_eq!(plain("/**a**/ __b__ /***c***"), "/**a**/ b /c");
    }

    #[test]
    fn links_and_bare_addresses() {
        assert_eq!(
            plain(
                "See [issue](https://github.com/acme/app/issues/99), [thread](thread:123), [brief](brief:abc), [file](src/main.rs#L10)."
            ),
            "See issue, thread, brief, file."
        );
        assert_eq!(
            plain(
                "Issue https://github.com/acme/app/issues/99 and http://www.example.com/path?x=1#top"
            ),
            "Issue app#99 and example.com/path"
        );
        // Inline code preserves URLs verbatim.
        assert_eq!(
            plain(
                "Run `curl https://test.example.com/a/very/long/path/that/never/ends/1234567890`"
            ),
            "Run curl https://test.example.com/a/very/long/path/that/never/ends/1234567890"
        );
        // Non-numeric GitHub path is not treated as repo#N.
        assert_eq!(
            plain("Open https://github.com/acme/app/issues/new"),
            "Open github.com/acme/app/issues/new"
        );
        // CJK, Arabic, brackets, quotes, braces, em-dash, comma-joined URLs, balanced parens.
        assert_eq!(
            plain("詳細はhttps://github.com/acme/storefront/pull/482を確認してください。"),
            "詳細はstorefront#482を確認してください。"
        );
        assert_eq!(
            plain("詳細はhttps://www.example.com/pricing?ref=mailを確認してください。"),
            "詳細はexample.com/pricingを確認してください。"
        );
        assert_eq!(
            plain("リンクはhttps://github.com/acme/storefront/pull/482。"),
            "リンクはstorefront#482。"
        );
        assert_eq!(
            plain("راجع https://github.com/acme/storefront/pull/482، ثم أخبرني؟"),
            "راجع storefront#482، ثم أخبرني؟"
        );
        assert_eq!(
            plain("See [https://github.com/acme/storefront/pull/482]"),
            "See [storefront#482]"
        );
        assert_eq!(
            plain("See [https://test.example.com/a/very/long/path/that/never/ends/1234567890]"),
            "See [test.example.com/…]"
        );
        assert_eq!(
            plain("See [https://www.example.com/pricing?ref=mail]"),
            "See [example.com/pricing]"
        );
        assert_eq!(
            plain("See \"https://www.example.com/pricing?ref=mail\""),
            "See \"example.com/pricing\""
        );
        assert_eq!(
            plain("See {https://test.example.com/a/very/long/path/that/never/ends/1234567890}"),
            "See {test.example.com/…}"
        );
        assert_eq!(
            plain("PRs: https://github.com/acme/a/pull/1,https://github.com/acme/b/pull/2"),
            "PRs: a#1,b#2"
        );
        assert_eq!(
            plain("See https://www.example.com/pricing?ref=mail—done"),
            "See example.com/pricing—done"
        );
        assert_eq!(
            plain("See https://en.wikipedia.org/wiki/Rust_(programming_language)"),
            "See en.wikipedia.org/…"
        );
        assert_eq!(
            plain("(see https://en.wikipedia.org/wiki/Rust_(programming_language))."),
            "(see en.wikipedia.org/…)."
        );
        // Substring inside another scheme is not an address; long host without path has no `/…`.
        assert_eq!(
            plain("Protocol nothttp://example.com/a/very/long/path/that/never/ends/1234567890"),
            "Protocol nothttp://example.com/a/very/long/path/that/never/ends/1234567890"
        );
        assert_eq!(
            plain("Visit https://a-very-long-subdomain-hostname-over-forty-chars.example.com"),
            "Visit a-very-long-subdomain-hostname-over-forty-chars.example.com"
        );
        // Linear time across tens of thousands of repeated `https://` addresses (no `http://`).
        let many_urls = "https://example.com/a ".repeat(20_000);
        assert_eq!(
            shorten_addresses(&many_urls),
            "example.com/a ".repeat(20_000)
        );
        assert!(
            plain(&"https://example.com/a ".repeat(3_500))
                .starts_with("example.com/a example.com/a ")
        );
    }

    #[test]
    fn html_blocks_comments_and_inline_tags() {
        assert_eq!(plain("<div>Hello world</div>"), "Hello world");
        assert_eq!(plain("<div>\n<span>text</span>\n</div>"), "text");
        assert_eq!(plain("<p>Important notice</p>"), "Important notice");
        assert_eq!(
            plain("<h1>Release notes</h1>\n\nBody text"),
            "Release notes. Body text"
        );
        assert_eq!(plain("<!-- note --> real text here"), "real text here");
        assert_eq!(plain("<!-- line1\nline2\n-->\n\nVisible"), "Visible");
        assert_eq!(plain("<!-- line1\nline2 --> real text"), "real text");
        assert_eq!(
            plain("Before <!--> after\n\n<div>Visible?</div> and Vec<S>"),
            "Before after. Visible? and Vec<S>"
        );
        assert_eq!(plain("Before <!---> after"), "Before after");
        assert_eq!(
            plain("<div>Before <!--> middle <!---> after</div>"),
            "Before middle after"
        );
        assert_eq!(
            plain("<details><summary>Build failed</summary>\nStack trace\n</details>"),
            "Build failed. Stack trace"
        );
        assert_eq!(
            plain("Vec<S> Option<B> Result<A, I>"),
            "Vec<S> Option<B> Result<A, I>"
        );
        assert_eq!(plain("<!-- unclosed comment"), "New message");
    }

    #[test]
    fn skipped_gap_clears_on_next_non_blank_words() {
        assert_eq!(
            plain("See ![icon](a.png) these:\n\n- one\n- two"),
            "See these: one · two"
        );
        assert_eq!(plain("Look at ![a](a.png) this:"), "Look at this:");
        assert_eq!(
            plain("The page:\n\n[![New](a.png)](https://a.example)\n\nKeep it?"),
            "The page: … Keep it?"
        );
        assert_eq!(
            plain("1. Open it\n2. ![shot](a.png)\n\nThen reply"),
            "1. Open it. Then reply"
        );
        assert_eq!(plain("- [x] ![p](a.png)\n\nShip it?"), "Ship it?");
    }

    #[test]
    fn ideographic_nfd_empty_first_item_and_multilingual_questions() {
        assert_eq!(
            plain("設定を更新しました\n\n確認してください"),
            "設定を更新しました。確認してください"
        );
        assert_eq!(plain("更新完成\n\n请查看"), "更新完成。请查看");
        assert_eq!(
            plain("Updated the cafe\u{0301}\n\nNext step"),
            "Updated the cafe\u{0301}. Next step"
        );
        assert_eq!(plain("Intro\n\n- ~~old~~\n- real item"), "Intro. real item");
        assert_eq!(
            plain("Intro\n\n- ![](a.png)\n- real item"),
            "Intro. real item"
        );

        let filler = "The release candidate finished building on every target platform and passed the integration suite without regressions. ".repeat(3);
        let jp = plain(&format!("{filler}\n\n今夜公開しますか？"));
        assert!(jp.ends_with("今夜公開しますか？"), "{jp}");
        assert!(jp.graphemes(true).count() <= LIMIT);

        let ar = plain(&format!("{filler}\n\nهل أنشره الليلة؟"));
        assert!(ar.ends_with("هل أنشره الليلة؟"), "{ar}");
        assert!(ar.graphemes(true).count() <= LIMIT);
    }

    #[test]
    fn truncation_respects_sentence_word_grapheme_and_numbered_list_rules() {
        // Sentence boundary in second half keeps whole sentence + ` …`.
        let first = "First sentence is intentionally long enough to clear the halfway mark easily for our test.";
        let second = "Second sentence pushes the whole message well past the one hundred and eighty character notification limit when repeated here again and again.";
        let cut_sentence = plain(&format!("{first} {second}"));
        assert_eq!(cut_sentence, format!("{first} …"));
        assert!(cut_sentence.graphemes(true).count() <= LIMIT);

        // No sentence in second half cuts on a whole word with `…`.
        let words = "alpha ".repeat(40);
        let cut_word = plain(&words);
        assert!(cut_word.ends_with("alpha…"), "{cut_word}");
        assert!(cut_word.graphemes(true).count() <= LIMIT);

        // Numbered list markers (`: 1.`, `· 2.`) are never treated as sentence ends,
        // even when followed by a capitalized word that triggers a UAX #29 sentence break.
        let numbered = format!(
            "Steps to verify this release candidate on staging right now and confirm everything works properly: 1. {}",
            "Continuation word ".repeat(15)
        );
        let cut_num = plain(&numbered);
        assert!(
            !cut_num.ends_with("1. …"),
            "split at numbered list item: {cut_num}"
        );
        assert!(cut_num.graphemes(true).count() <= LIMIT);

        let numbered_second = format!(
            "Steps:\n\n1. Verify the full release candidate build across every platform and confirm the integration suite passes\n2. {}",
            "Continuation step ".repeat(15)
        );
        let cut_num2 = plain(&numbered_second);
        assert!(
            !cut_num2.ends_with("2. …"),
            "split at second numbered list item: {cut_num2}"
        );
        assert!(cut_num2.graphemes(true).count() <= LIMIT);

        // Sentences ending in numbers (`#482.`, `v2.`, `18:00.`, `in 2026.`) ARE sentence ends.
        let tail = "Follow-up details push the overall message well past the one hundred and eighty character notification limit so truncation must choose a cut point here.";
        for ending in [
            "The release candidate finished running every integration check on all platforms and merged storefront#482.",
            "The release candidate finished running every integration check on all platforms and shipped for v2.",
            "The release candidate finished running every integration check on all platforms and froze main at 18:00.",
            "The release candidate finished running every integration check on all platforms and launched in 2026.",
        ] {
            assert_eq!(plain(&format!("{ending} {tail}")), format!("{ending} …"));
        }

        // Japanese sentence boundary without trailing space never exceeds limit with ` …`.
        let jp_boundary = format!("{}。{}", "あ".repeat(178), "い".repeat(50));
        let cut_jp = plain(&jp_boundary);
        assert!(
            cut_jp.graphemes(true).count() <= LIMIT,
            "Japanese cut exceeded limit: {} ({cut_jp})",
            cut_jp.graphemes(true).count()
        );

        // Never splits inside a ZWJ emoji or combining grapheme cluster.
        let family = "👨‍👩‍👧‍👦";
        let emoji_out = plain(&family.repeat(210));
        assert_eq!(emoji_out.graphemes(true).count(), LIMIT);
        assert!(emoji_out.ends_with('…'));
        assert_eq!(emoji_out.matches(family).count(), LIMIT - 1);

        let accented = "e\u{0301}";
        let combined_out = plain(&accented.repeat(210));
        assert_eq!(combined_out.graphemes(true).count(), LIMIT);
        assert!(combined_out.ends_with('…'));
        assert_eq!(combined_out.matches(accented).count(), LIMIT - 1);

        // Leading punctuation before an oversized word produces full-width text, not `"[…"`,
        // and ellipsis never doubles into `"……"`.
        for prefix in ["(", "[", "\"", "/", "@"] {
            let out = plain(&format!("{prefix}{}", "a".repeat(220)));
            assert_eq!(
                out,
                format!("{prefix}{}…", "a".repeat(LIMIT - 2)),
                "prefix {prefix:?}"
            );
        }
        let colon_table_big = format!("A:\n\n| a |\n|-|\n| 1 |\n\n{}", "x".repeat(200));
        assert_eq!(plain(&colon_table_big), "A…");
        let ellipsis_word_cut = format!("{} word … {}", "alpha ".repeat(28), "extra ".repeat(10));
        assert_eq!(
            plain(&ellipsis_word_cut),
            format!("{}word…", "alpha ".repeat(28))
        );

        assert_eq!(plain_within("hello", 0), "");
        assert_eq!(plain_within("hello", 1), "…");
        assert_eq!(plain_within("a b?", 1), "…");
        assert_eq!(plain_within("a b?", 2), "a…");
    }

    #[test]
    fn fallback_priority_and_clean_captures() {
        let all_three = "```sh\nfirst line\nsecond line\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n![alt](a.png)";
        assert_eq!(plain(all_three), "first line");

        // Multi-line code fallback keeps URLs verbatim, matching inline code and 1-line blocks.
        let code_url = "```sh\ncurl https://test.example.com/a/very/long/path/that/never/ends/1234567890\necho done\n```";
        assert_eq!(
            plain(code_url),
            "curl https://test.example.com/a/very/long/path/that/never/ends/1234567890"
        );

        let table_and_pic = "| A | B |\n| - | - |\n| 1 | 2 |\n\n![alt](a.png)";
        assert_eq!(plain(table_and_pic), "1, 2");
        assert_eq!(plain("| A | B | C |\n| - | - | - |\n| 1 |   | 3 |"), "1, 3");
        assert_eq!(
            plain("| Type | Size |\n| - | - |\n| Vec<String> | 24 |"),
            "Vec<String>, 24"
        );
        assert_eq!(plain("| A | B |\n| - | - |\n| ~~old~~ new | 2 |"), "new, 2");
        assert_eq!(
            plain("| A | B |\n| - | - |\n| First<br>Second | 2 |"),
            "First Second, 2"
        );
        assert_eq!(
            plain("| Header A | Header B |\n| --- | --- |"),
            "Header A, Header B"
        );

        assert_eq!(plain("![line one\nline two](a.png)"), "line one line two");
        assert_eq!(plain("![First<br>Second](a.png)"), "First Second");
        assert_eq!(plain("![First<br/>Second](a.png)"), "First Second");
        assert_eq!(
            plain("![Vec<String> diagram](a.png)"),
            "Vec<String> diagram"
        );
        assert_eq!(plain("![~~old~~ new diagram](a.png)"), "new diagram");
        assert_eq!(
            plain("![](a.png)\n\n![Second picture](b.png)"),
            "Second picture"
        );

        assert_eq!(plain(""), "New message");
        assert_eq!(plain("   \n\t\r\n  "), "New message");
    }

    #[test]
    fn robust_against_odd_nested_and_oversized_inputs() {
        let odd_inputs = [
            "",
            " \n\t ",
            "***___~~~```[[[(((<<<",
            "**unclosed *and `nested ~~marks",
            "[![badge](a.png)](https://example.com)",
            "1. outer\n   - inner\n\n     | X | Y |\n     | - | - |\n     | 3 | 4 |\n\n2. next",
            "> - | A |\n>   | - |\n>   | 1 |\n> - after",
            "https:// http:// ftp://example.com",
            "[^1]: only footnote body\n",
            "18446744073709551615. big\n18446744073709551615. number",
        ];
        for input in odd_inputs {
            let out = plain(input);
            assert!(
                out.graphemes(true).count() <= LIMIT,
                "input {input:?} produced > {LIMIT} graphemes: {out:?}"
            );
            assert!(!out.is_empty(), "input {input:?} produced empty output");
        }
        assert_eq!(
            plain("- item one\n\n  | A | B |\n  | - | - |\n  | 1 | 2 |\n\n- item two"),
            "item one · item two"
        );
        assert_eq!(plain("![outer ![inner](b.png)](a.png)"), "outer inner");

        // Multi-byte boundary straddling the 64 KiB cap never panics, and closing question past
        // 64 KiB is intentionally omitted.
        let mut over_cap = "あ".repeat(INPUT_LIMIT / 3 + 10);
        over_cap.push_str("\n\nShould I ship tonight?");
        let over_out = plain(&over_cap);
        assert!(over_out.graphemes(true).count() <= LIMIT);
        assert!(!over_out.contains("Should I ship tonight?"), "{over_out}");

        // Bounded time on 1 MiB inputs (plain prose, many list items, adversarial marks, table).
        let big_prose = "The build finished cleanly on all targets. ".repeat(25_000);
        let big_list = "- item\n".repeat(150_000);
        let big_marks = "*_~[`<".repeat(180_000);
        let big_table = format!("| A | B |\n| - | - |\n{}", "| 1 | 2 |\n".repeat(110_000));
        for (label, input) in [
            ("prose", big_prose),
            ("list", big_list),
            ("marks", big_marks),
            ("table", big_table),
        ] {
            assert!(input.len() >= 1_000_000, "{label} must be >= 1 MiB");
            let start = Instant::now();
            let out = plain(&input);
            let elapsed = start.elapsed();
            assert!(out.graphemes(true).count() <= LIMIT, "{label}");
            assert!(
                elapsed.as_secs() < 5,
                "{label} took {elapsed:?} on {} bytes",
                input.len()
            );
        }
    }
}

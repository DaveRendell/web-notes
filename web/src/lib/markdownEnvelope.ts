import type { Root, Nodes, List } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { readBackgroundComment } from './blockBackground';
import { isCalendarWidgetComment, parseCalendarWidgetComment, transformCalendarWidgetComments } from './calendarWidget';

export type MarkdownEnvelope = {
  frontmatterSource: string;
  bodySource: string;
  lineEnding: '\n' | '\r\n';
  hasFinalNewline: boolean;
};

export type RichMarkdownCompatibility =
  | { compatible: true; envelope: MarkdownEnvelope }
  | { compatible: false; envelope: MarkdownEnvelope; reason: string };

const FRONTMATTER_PATTERN = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const parser = unified().use(remarkParse).use(remarkGfm).use(() => transformCalendarWidgetComments);

const SUPPORTED_NODE_TYPES = new Set([
  'root',
  'paragraph',
  'text',
  'heading',
  'emphasis',
  'strong',
  'delete',
  'inlineCode',
  'code',
  'blockquote',
  'thematicBreak',
  'break',
  'image',
  'link',
  'list',
  'listItem',
  'table',
  'tableRow',
  'tableCell',
  'calendarWidget',
]);

export function splitMarkdownEnvelope(markdown: string): MarkdownEnvelope {
  const frontmatterSource = markdown.match(FRONTMATTER_PATTERN)?.[0] ?? '';
  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n';

  return {
    frontmatterSource,
    bodySource: markdown.slice(frontmatterSource.length),
    lineEnding,
    hasFinalNewline: markdown.endsWith('\n'),
  };
}

export function joinMarkdownEnvelope(envelope: MarkdownEnvelope, body: string) {
  let normalizedBody = body.replace(/\r\n?|\n/g, envelope.lineEnding);

  if (envelope.hasFinalNewline) {
    normalizedBody = normalizedBody.replace(/(?:\r?\n)+$/, '') + envelope.lineEnding;
  } else {
    normalizedBody = normalizedBody.replace(/(?:\r?\n)+$/, '');
  }

  return envelope.frontmatterSource + normalizedBody;
}

export function checkRichMarkdownCompatibility(markdown: string): RichMarkdownCompatibility {
  const envelope = splitMarkdownEnvelope(markdown);

  try {
    const tree = parser.runSync(parser.parse(envelope.bodySource)) as Root;
    let unsupportedType: string | null = null;

    visit(tree, (node) => {
      if (node.type === 'html' && readBackgroundComment(node.value)) return;
      if (node.type === 'html' && isCalendarWidgetComment(node.value) && !parseCalendarWidgetComment(node.value)) {
        unsupportedType ??= 'invalid calendar widget';
        return;
      }
      if (!SUPPORTED_NODE_TYPES.has(node.type)) unsupportedType ??= node.type;
    });

    if (unsupportedType) {
      return {
        compatible: false,
        envelope,
        reason: `This note contains unsupported ${unsupportedType} Markdown.`,
      };
    }

    return { compatible: true, envelope };
  } catch (error) {
    return {
      compatible: false,
      envelope,
      reason: error instanceof Error ? error.message : 'This note could not be parsed safely.',
    };
  }
}

export function areMarkdownBodiesSemanticallyEquivalent(left: string, right: string) {
  try {
    const leftTree = parser.runSync(parser.parse(left)) as Root;
    const rightTree = parser.runSync(parser.parse(right)) as Root;
    return JSON.stringify(normalizeEmptyListRuns(stripParserMetadata(splitMixedTaskLists(leftTree))))
      === JSON.stringify(normalizeEmptyListRuns(stripParserMetadata(splitMixedTaskLists(rightTree))));
  } catch {
    return false;
  }
}

// Lexical needs separate check/bullet lists; CommonMark can represent the
// same items in one list. Compare those representations without overlooking
// checked states, item content, ordering, or loose spacing within a run.
function splitMixedTaskLists<T extends Nodes>(node: T): T {
  if (!('children' in node)) return node;
  const children = node.children.flatMap((child) => {
    const normalized = splitMixedTaskLists(child);
    if (normalized.type !== 'list' || normalized.ordered) return [normalized];
    const runs: List[] = [];
    for (const item of normalized.children) {
      const previous = runs.at(-1);
      const isTask = typeof item.checked === 'boolean';
      if (previous && (typeof previous.children[0].checked === 'boolean') === isTask) previous.children.push(item);
      else runs.push({ ...normalized, children: [item] });
    }
    if (runs.length < 2) return [normalized];
    return runs.map((run) => ({ ...run, spread: run.children.some((item, index) => item.spread
      || index > 0 && item.position && run.children[index - 1].position
        && item.position.start.line - run.children[index - 1].position!.end.line > 1) }));
  });
  // Different bullet markers can split two task groups into separate MDAST
  // lists. Lexical joins them with a blank line, retaining all item metadata.
  const grouped: typeof children = [];
  for (const child of children) {
    const previous = grouped.at(-1);
    if (previous?.type === 'list' && child.type === 'list' && !previous.ordered && !child.ordered
      && previous.children.every(item => typeof item.checked === 'boolean')
      && child.children.every(item => typeof item.checked === 'boolean')) {
      previous.children.push(...child.children);
      previous.spread = true;
    } else grouped.push(child);
  }
  return { ...node, children: grouped } as T;
}

// Report the nearest original source node, rather than a line in the editor's
// rewritten Markdown. Formatting-only changes are intentionally ignored.
export function describeMarkdownNormalizationChange(original: string, normalized: string, lineOffset = 0): string {
  try {
    const left = parser.runSync(parser.parse(original)) as Root;
    const right = parser.runSync(parser.parse(normalized)) as Root;
    const comparable = (node: Nodes) => JSON.stringify(normalizeEmptyListRuns(stripParserMetadata(node)));
    function firstDifference(a: Nodes, b: Nodes): Nodes {
      if (a.type === b.type && 'children' in a && 'children' in b) {
        for (let i = 0; i < a.children.length; i++) {
          const child = a.children[i];
          const other = b.children[i];
          if (!other) return child;
          if (comparable(child) !== comparable(other)) return firstDifference(child, other);
        }
      }
      return a;
    }
    const node = firstDifference(left, right);
    const line = (node.position?.start.line ?? 1) + lineOffset;
    const excerpt = original.split(/\r?\n/)[line - lineOffset - 1]?.trim().slice(0, 100);
    return `near line ${line} (${node.type})${excerpt ? `: “${excerpt}”` : ''}`;
  } catch {
    return 'at an unknown source position';
  }
}

// MDXEditor joins adjacent unordered lists even when differing source markers
// and blank lines made them separate MDAST lists. For non-empty lists that can
// affect intended grouping, so only fold list fragments made entirely of empty
// items into an adjacent unordered list. The item count is retained and
// therefore no user content is ignored.
function normalizeEmptyListRuns(value: unknown): unknown {
  if (Array.isArray(value)) {
    const children = value.map(normalizeEmptyListRuns);
    const result: unknown[] = [];
    for (const child of children) {
      const previous = result.at(-1);
      if (areCompatibleEmptyLists(previous, child)) {
        (previous as SemanticList).children.push(...(child as SemanticList).children);
      } else {
        result.push(child);
      }
    }
    return result;
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalizeEmptyListRuns(child)]));
}

type SemanticList = { type: 'list'; ordered: boolean; start: number | null; children: Array<{ type: 'listItem'; children: unknown[] }> };

function areCompatibleEmptyLists(left: unknown, right: unknown): left is SemanticList {
  if (!isList(left) || !isEmptyList(right)) return false;
  return !left.ordered && !right.ordered;
}

function isEmptyList(value: unknown): value is SemanticList {
  if (!isList(value)) return false;
  return value.children.length > 0
    && value.children.every((item) => item?.type === 'listItem' && Array.isArray(item.children) && item.children.length === 0);
}

function isList(value: unknown): value is SemanticList {
  if (!value || typeof value !== 'object') return false;
  const list = value as Partial<SemanticList>;
  return list.type === 'list'
    && Array.isArray(list.children)
    && list.children.every((item) => item?.type === 'listItem' && Array.isArray(item.children));
}

function stripParserMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripParserMetadata);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'position' && key !== 'data')
      .map(([key, child]) => [key, stripParserMetadata(child)]),
  );
}

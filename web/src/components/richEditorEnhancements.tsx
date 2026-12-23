import { $createHorizontalRuleNode, HorizontalRuleNode } from '@lexical/react/LexicalHorizontalRuleNode';
import { runMenuAction } from './richBlockDrag';
import {
  Cell,
  IS_BOLD,
  IS_CODE,
  IS_ITALIC,
  IS_STRIKETHROUGH,
  addComposerChild$,
  addExportVisitor$,
  addImportVisitor$,
  addLexicalNode$,
  addMdastExtension$,
  addNestedEditorChild$,
  addTableCellEditorChild$,
  addToMarkdownExtension$,
  createRootEditorSubscription$,
  realmPlugin,
  useCellValue,
  type LexicalExportVisitor,
  type MdastImportVisitor,
} from '@mdxeditor/editor';
import { $createLinkNode, $isLinkNode, $toggleLink, type LinkNode } from '@lexical/link';
import {
  INSERT_CHECK_LIST_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  REMOVE_LIST_COMMAND,
  $createListNode,
  $createListItemNode,
  $isListItemNode,
  $isListNode,
  type ListItemNode,
  type ListNode,
} from '@lexical/list';
import { $createHeadingNode, $createQuoteNode } from '@lexical/rich-text';
import { $setBlocksType } from '@lexical/selection';
import {
  LexicalTypeaheadMenuPlugin,
  MenuOption,
  type MenuRenderFn,
  type MenuTextMatch,
  type TriggerFn,
} from '@lexical/react/LexicalTypeaheadMenuPlugin';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import {
  $getState, createState,
  $createTextNode,
  $createParagraphNode,
  $findMatchingParent,
  $getSelection,
  $isRangeSelection,
  $isElementNode,
  COMMAND_PRIORITY_HIGH,
  $isParagraphNode,
  KEY_DOWN_COMMAND,
  PASTE_COMMAND,
  INSERT_PARAGRAPH_COMMAND,
  INSERT_LINE_BREAK_COMMAND,
  TextNode,
  type LexicalEditor,
} from 'lexical';
import type { Image, List, Parent, PhrasingContent, RootContent, Text } from 'mdast';
import type { Extension as FromMarkdownExtension } from 'mdast-util-from-markdown';
import type { Handle, Options as ToMarkdownExtension } from 'mdast-util-to-markdown';
import { gfmTaskListItemToMarkdown } from 'mdast-util-gfm-task-list-item';
import type { Literal } from 'unist';
import { useEffect, useMemo, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { searchEmoji } from '../lib/emojiCompletion';
import type { BlockBackground } from '../lib/blockBackground';
import { splitEmojiText } from '../lib/twemoji';
import { getNoteSuggestions, getNoteTitle } from '../lib/noteSearch';
import {
  getSlashCommandSuggestions,
  rememberSlashCommand,
  requestCalendarDialog,
  requestImageDialog,
  type SlashCommand,
  type SlashCommandId,
} from '../lib/slashCommands';
import { blockBackgroundState } from './richBlockBackground';
import { $setState } from 'lexical';
import type { VaultNode } from '../types/vault';
import { $createRichEmojiNode, $isRichEmojiNode, RichEmojiNode } from './RichEmojiNode';
import { $createRichImageNode, $isRichImageNode, RichImageNode } from './RichImageNode';
import { Twemoji, TwemojiText } from './Twemoji';

type WikiLinkMdastNode = Parent & {
  type: 'wikiLink';
  target: string;
  alias: string | null;
  children: Text[];
};

type EmojiMdastNode = Omit<Literal, 'data'> & {
  type: 'emoji';
  value: string;
  data?: Text['data'];
};

declare module 'mdast' {
  interface PhrasingContentMap {
    emoji: EmojiMdastNode;
    wikiLink: WikiLinkMdastNode;
  }

  interface RootContentMap {
    emoji: EmojiMdastNode;
    wikiLink: WikiLinkMdastNode;
  }
}

type RichEditorEnhancementsParams = {
  notes: VaultNode[];
  recentNotes: VaultNode[];
  slashCommandIds?: ReadonlySet<SlashCommandId>;
};

const notes$ = Cell<VaultNode[]>([]);
const recentNotes$ = Cell<VaultNode[]>([]);
const slashCommandIds$ = Cell<ReadonlySet<SlashCommandId> | null>(null);
const WIKILINK_URL_PREFIX = 'web-notes-wikilink:';
const MAX_RESULTS = 8;

export const richEditorEnhancementsPlugin = realmPlugin<RichEditorEnhancementsParams>({
  init(realm, params) {
    realm.pubIn({
      [notes$]: params?.notes ?? [],
      [recentNotes$]: params?.recentNotes ?? [],
      [slashCommandIds$]: params?.slashCommandIds ?? null,
      [addMdastExtension$]: wikiLinkFromMarkdownExtension,
      [addLexicalNode$]: [RichEmojiNode, RichImageNode],
      [addImportVisitor$]: [MdastWikiLinkVisitor, MdastEmojiVisitor, MdastImageVisitor, MdastTypedListVisitor],
      [addExportVisitor$]: [LexicalWikiLinkVisitor, LexicalEmojiVisitor, LexicalImageVisitor, LexicalNumberedListVisitor, TaskGapVisitor],
      [addToMarkdownExtension$]: wikiLinkToMarkdownExtension,
      [addComposerChild$]: RichEditorCompletions,
      [addNestedEditorChild$]: RichEditorCompletions,
      [addTableCellEditorChild$]: RichEditorCompletions,
      [createRootEditorSubscription$]: (editor: LexicalEditor) => {
        const unregisterKey = editor.registerCommand(KEY_DOWN_COMMAND,
          (event: KeyboardEvent) => handleChecklistShortcut(event, editor), COMMAND_PRIORITY_HIGH);
        const unregisterRule = editor.registerNodeTransform(TextNode, (node) => {
          // Ordinary browser/IME typing can bypass CONTROLLED_TEXT_INSERTION_COMMAND.
          // Inspect the updated text instead, only at the active caret in prose.
          if (editor.isComposing() || !editor.hasNodes([HorizontalRuleNode]) || node.hasFormat('code')) return;
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed() || selection.anchor.key !== node.getKey()
            || selection.anchor.offset !== 3 || node.getTextContent() !== '---') return;
          const paragraph = node.getParent();
          if (!$isParagraphNode(paragraph) || paragraph.getTextContent() !== '---') return;
          const rule = $createHorizontalRuleNode();
          paragraph.replace(rule);
          const next = $createParagraphNode();
          rule.insertAfter(next);
          next.selectStart();
        });
        const unregisterPaste = editor.registerCommand(PASTE_COMMAND, handleLinkPaste, COMMAND_PRIORITY_HIGH);
        let insertingParagraph = false;
        const insertWithoutFormatting = (insert: () => boolean) => {
          if (insertingParagraph) return false;
          insertingParagraph = true;
          try {
            // Let list/heading splitting finish before resetting the typing style.
            // Existing text moved into the new block keeps its own formatting.
            const handled = insert();
            const next = $getSelection();
            if (handled && $isRangeSelection(next) && next.isCollapsed()) {
              next.setFormat(0);
              next.setStyle('');
              const block = $findMatchingParent(next.anchor.getNode(), (node) => $isElementNode(node) && !node.isInline());
              if ($isElementNode(block)) block.setTextFormat(0).setTextStyle('');
            }
            return handled;
          } finally { insertingParagraph = false; }
        };
        const unregisterPlainText = editor.registerCommand(INSERT_PARAGRAPH_COMMAND,
          () => insertWithoutFormatting(() => editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined)), COMMAND_PRIORITY_HIGH);
        const unregisterPlainLineBreak = editor.registerCommand(INSERT_LINE_BREAK_COMMAND,
          (selectStart) => insertWithoutFormatting(() => editor.dispatchCommand(INSERT_LINE_BREAK_COMMAND, selectStart)), COMMAND_PRIORITY_HIGH);
        const unregisterParagraph = editor.registerCommand(INSERT_PARAGRAPH_COMMAND, () => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return false;
          const block = $findMatchingParent(selection.anchor.getNode(), (node) =>
            $isElementNode(node) && !node.isInline());
          if ($isListItemNode(block) && selection.isCollapsed() && block.getTextContentSize() > 0
            && selection.anchor.offset === 0
            && (selection.anchor.getNode().is(block) || selection.anchor.getNode().is(block.getFirstDescendant()!))
            && $isListNode(block.getParent()) && (block.getParent() as ListNode).getListType() === 'check') {
            // Splitting at the start must not transfer the checked state to the
            // newly inserted empty item. Leave the existing item and caret intact.
            block.insertBefore($createListItemNode(false));
            return true;
          }
          // Lists already implement their own Enter/exit behaviour.
          if (!$isElementNode(block) || $isListItemNode(block) || block.getIndent() === 0) return false;
          const indent = block.getIndent();
          const next = selection.insertParagraph();
          if (next) next.setIndent(indent);
          return true;
        }, COMMAND_PRIORITY_HIGH);
        return () => { unregisterKey(); unregisterRule(); unregisterPaste(); unregisterPlainText(); unregisterPlainLineBreak(); unregisterParagraph(); };
      },
    });
  },
  update(realm, params) {
    realm.pubIn({
      [notes$]: params?.notes ?? [],
      [recentNotes$]: params?.recentNotes ?? [],
      [slashCommandIds$]: params?.slashCommandIds ?? null,
    });
  },
});

const MdastWikiLinkVisitor: MdastImportVisitor<WikiLinkMdastNode> = {
  testNode: 'wikiLink',
  visitNode({ actions, mdastNode }) {
    actions.addAndStepInto($createLinkNode(encodeWikiLinkUrl(mdastNode.target, mdastNode.alias)));
  },
};

// Markdown allows task and ordinary items in one list. Lexical stores a type
// on the list itself, so split consecutive item types before visiting them.
// Also retain starting numbers, which the stock visitors omit.
// Lexical coalesces adjacent checklists. Keep the separator on the first
// task after each blank line so toggling a checkbox preserves group boundaries.
const taskGap = createState('taskGap', {
  parse: (value) => typeof value === 'number' && value > 0 ? value : 0,
  resetOnCopyNode: true,
});
const taskGaps = new WeakMap<object, number>();
const TaskGapVisitor: LexicalExportVisitor<ListItemNode, import('mdast').ListItem> = {
  priority: 200,
  testLexicalNode: (node): node is ListItemNode => $isListItemNode(node) && $getState(node, taskGap) > 0,
  visitLexicalNode({ lexicalNode, mdastParent, actions }) {
    actions.nextVisitor();
    const item = mdastParent?.children.at(-1);
    if (item?.type === 'listItem') taskGaps.set(item, $getState(lexicalNode, taskGap));
  },
};

const MdastTypedListVisitor: MdastImportVisitor<List> = {
  priority: 100,
  testNode: 'list',
  visitNode({ mdastNode, lexicalParent, actions }) {
    let nestedAnchor = lexicalParent;
    for (let index = 0; index < mdastNode.children.length;) {
      const first = index;
      const isTask = typeof mdastNode.children[index].checked === 'boolean';
      while (index < mdastNode.children.length && (typeof mdastNode.children[index].checked === 'boolean') === isTask) index++;
      const list = $createListNode(isTask ? 'check' : mdastNode.ordered ? 'number' : 'bullet', (mdastNode.start ?? 1) + first);
      if ($isListItemNode(lexicalParent)) {
        const wrapper = $createListItemNode().append(list);
        nestedAnchor.insertAfter(wrapper);
        nestedAnchor = wrapper;
      } else if ($isElementNode(lexicalParent)) {
        lexicalParent.append(list);
      }
      const items = mdastNode.children.slice(first, index);
      actions.visitChildren({ ...mdastNode, children: items }, list);
      if (isTask) {
        const rows = list.getChildren().filter(row => $isListItemNode(row) && !$isListNode(row.getFirstChild()));
        const previousList = list.getPreviousSibling();
        items.forEach((item, i) => {
          const end = items[i - 1]?.position?.end.line;
          const start = item.position?.start.line;
          const gap = start && end ? start - end - 1
            : i === 0 && $isListNode(previousList) && previousList.getListType() === 'check' ? 1 : 0;
          if (gap > 0 && rows[i]) $setState(rows[i], taskGap, gap);
        });
      }
    }
  },
};

const LexicalNumberedListVisitor: LexicalExportVisitor<ListNode, List> = {
  priority: 100,
  testLexicalNode: (node): node is ListNode => $isListNode(node) && node.getListType() === 'number',
  visitLexicalNode({ lexicalNode, actions }) {
    actions.addAndStepInto('list', { ordered: true, start: lexicalNode.getStart(), spread: false });
  },
};

const MdastEmojiVisitor: MdastImportVisitor<EmojiMdastNode> = {
  testNode: 'emoji',
  visitNode({ actions, mdastNode }) {
    actions.addAndStepInto($createRichEmojiNode(
      mdastNode.value,
      actions.getParentFormatting(),
      actions.getParentStyle(),
    ));
  },
};

const MdastImageVisitor: MdastImportVisitor<Image> = {
  testNode: 'image',
  visitNode({ actions, mdastNode }) {
    actions.addAndStepInto($createRichImageNode(mdastNode.url, mdastNode.alt ?? '', mdastNode.title ?? null));
  },
};

const LexicalWikiLinkVisitor: LexicalExportVisitor<LinkNode, WikiLinkMdastNode> = {
  priority: 100,
  testLexicalNode: (node): node is LinkNode => $isLinkNode(node) && node.getURL().startsWith(WIKILINK_URL_PREFIX),
  visitLexicalNode({ actions, lexicalNode }) {
    const parsed = decodeWikiLinkUrl(lexicalNode.getURL());
    if (!parsed) {
      actions.nextVisitor();
      return;
    }

    const visibleLabel = lexicalNode.getTextContent();
    const defaultLabel = getWikiLinkDefaultLabel(parsed.target);
    actions.addAndStepInto('wikiLink', {
      alias: parsed.alias ?? (visibleLabel !== defaultLabel ? visibleLabel : null),
      target: parsed.target,
    });
  },
};

const LexicalEmojiVisitor: LexicalExportVisitor<RichEmojiNode, RootContent> = {
  shouldJoin(previous, current) {
    return previous.type === current.type && ['text', 'emphasis', 'strong', 'delete'].includes(current.type);
  },
  join<T extends RootContent>(previous: T, current: T): T {
    if (previous.type === 'text' && current.type === 'text') {
      return { type: 'text', value: previous.value + current.value } as T;
    }
    if ('children' in previous && 'children' in current) {
      return { ...previous, children: [...previous.children, ...current.children] } as T;
    }
    return current;
  },
  testLexicalNode: $isRichEmojiNode,
  visitLexicalNode({ actions, lexicalNode, mdastParent }) {
    const format = lexicalNode.getFormat();
    let parent = mdastParent;
    if (format & IS_ITALIC) parent = actions.appendToParent(parent, { type: 'emphasis', children: [] }) as Parent;
    if (format & IS_BOLD) parent = actions.appendToParent(parent, { type: 'strong', children: [] }) as Parent;
    if (format & IS_STRIKETHROUGH) parent = actions.appendToParent(parent, { type: 'delete', children: [] }) as Parent;
    actions.appendToParent(parent, format & IS_CODE
      ? { type: 'inlineCode', value: lexicalNode.getEmoji() }
      : { type: 'text', value: lexicalNode.getEmoji() });
  },
};

const LexicalImageVisitor: LexicalExportVisitor<RichImageNode, Image> = {
  testLexicalNode: $isRichImageNode,
  visitLexicalNode({ actions, lexicalNode, mdastParent }) {
    actions.appendToParent(mdastParent, {
      type: 'image',
      url: lexicalNode.getSource(),
      alt: lexicalNode.getAltText(),
      title: lexicalNode.getTitle(),
    });
  },
};

const wikiLinkFromMarkdownExtension: FromMarkdownExtension = {
  transforms: [(tree) => {
    transformWikiLinkText(tree);
    transformEmojiText(tree);
    return tree;
  }],
};

function transformEmojiText(parent: Parent) {
  for (let index = 0; index < parent.children.length; index += 1) {
    const node = parent.children[index];
    if (node.type === 'text') {
      const parts = splitEmojiText(node.value);
      if (parts.some((part) => part.emoji)) {
        const replacements = parts.map((part): Text | EmojiMdastNode => ({
          type: part.emoji ? 'emoji' : 'text',
          value: part.text,
        }));
        parent.children.splice(index, 1, ...replacements);
        index += replacements.length - 1;
      }
      continue;
    }
    if ('children' in node && Array.isArray(node.children)) transformEmojiText(node);
  }
}

const wikiLinkHandler: Handle = (node: WikiLinkMdastNode) => {
  const alias = node.alias?.trim();
  return `[[${node.target}${alias ? `|${alias}` : ''}]]`;
};

const wikiLinkToMarkdownExtension: ToMarkdownExtension = {
  join: [(_left, right, parent) => parent.type === 'list' ? taskGaps.get(right) : undefined],
  handlers: {
    wikiLink: wikiLinkHandler,
    listItem(node, parent, state, info) {
      if (typeof node.checked === 'boolean' && (node.children.length === 0
        || node.children.length === 1 && node.children[0].type === 'paragraph'
          && node.children[0].children.every((child: PhrasingContent) => child.type === 'text' && !child.value.trim()))) {
        // GFM requires content after a checkbox. An encoded space survives the
        // editor's trimming and remains visually empty in other Markdown viewers.
        return `${state.options.bullet ?? '*'} [${node.checked ? 'x' : ' '}] &#x20;`;
      }
      return gfmTaskListItemToMarkdown().handlers!.listItem!(node, parent, state, info);
    },
  },
};

function transformWikiLinkText(parent: Parent, insideLink = false) {
  for (let index = 0; index < parent.children.length; index += 1) {
    const node = parent.children[index];
    if (node.type === 'text' && !insideLink) {
      const replacements = splitWikiLinkText(node);
      if (replacements) {
        parent.children.splice(index, 1, ...replacements);
        index += replacements.length - 1;
      }
      continue;
    }

    if ('children' in node && Array.isArray(node.children) && node.type !== 'wikiLink') {
      transformWikiLinkText(node, insideLink || node.type === 'link' || node.type === 'linkReference');
    }
  }
}

function splitWikiLinkText(node: Text) {
  const pattern = /\[\[([^\]\n]+)\]\]/g;
  const replacements: Array<Text | WikiLinkMdastNode> = [];
  let sourceIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(node.value))) {
    if (match.index > 0 && node.value[match.index - 1] === '!') continue;
    if (match.index > sourceIndex) replacements.push({ type: 'text', value: node.value.slice(sourceIndex, match.index) });

    const parsed = parseWikiLink(match[1]);
    replacements.push({
      type: 'wikiLink',
      target: parsed.target,
      alias: parsed.alias,
      children: [{ type: 'text', value: parsed.alias ?? getWikiLinkDefaultLabel(parsed.target) }],
    });
    sourceIndex = match.index + match[0].length;
  }

  if (!replacements.length) return null;
  if (sourceIndex < node.value.length) replacements.push({ type: 'text', value: node.value.slice(sourceIndex) });
  return replacements;
}

function parseWikiLink(value: string) {
  const pipeIndex = value.indexOf('|');
  const target = (pipeIndex === -1 ? value : value.slice(0, pipeIndex)).trim();
  const alias = pipeIndex === -1 ? null : value.slice(pipeIndex + 1).trim() || null;
  return { alias, target };
}

function getWikiLinkDefaultLabel(target: string) {
  const targetWithoutHeading = target.split('#', 1)[0];
  return targetWithoutHeading.slice(targetWithoutHeading.lastIndexOf('/') + 1) || targetWithoutHeading;
}

function encodeWikiLinkUrl(target: string, alias: string | null) {
  return `${WIKILINK_URL_PREFIX}${encodeURIComponent(target)}?alias=${alias === null ? '' : encodeURIComponent(alias)}`;
}

export function decodeWikiLinkUrl(url: string) {
  if (!url.startsWith(WIKILINK_URL_PREFIX)) return null;
  const encoded = url.slice(WIKILINK_URL_PREFIX.length);
  const separator = encoded.indexOf('?alias=');
  const targetPart = separator === -1 ? encoded : encoded.slice(0, separator);
  const aliasPart = separator === -1 ? '' : encoded.slice(separator + 7);
  return {
    target: decodeURIComponent(targetPart),
    alias: aliasPart ? decodeURIComponent(aliasPart) : null,
  };
}

class CompletionOption<T extends object> extends MenuOption {
  constructor(
    key: string,
    readonly item: T,
    readonly label: string,
    readonly detail?: string,
  ) {
    super(key);
  }
}

function RichEditorCompletions() {
  return (
    <>
      <WikiLinkTextTransform />
      <WikiLinkTypeahead />
      <EmojiTypeahead />
      <SlashCommandTypeahead />
      <EmojiTextTransform />
    </>
  );
}

function SlashCommandTypeahead() {
  const [editor] = useLexicalComposerContext();
  const allowedIds = useCellValue(slashCommandIds$);
  const [query, setQuery] = useState<string | null>(null);
  const [recentRevision, setRecentRevision] = useState(0);
  const options = useMemo(
    () => {
      void recentRevision;
      return query === null ? [] : getSlashCommandSuggestions(query)
        .filter(({ id }) => !allowedIds || allowedIds.has(id))
        .map((command) => (
          new CompletionOption(command.id, command, command.label, command.detail)
        ));
    },
    [allowedIds, query, recentRevision],
  );

  return (
    <LexicalTypeaheadMenuPlugin
      anchorClassName="rich-completion-anchor"
      menuRenderFn={renderCompletionMenu}
      onQueryChange={setQuery}
      onSelectOption={(option, queryNode, closeMenu) => {
        if (!queryNode) return;
        applyRichSlashCommand(editor, queryNode, option.item);
        rememberSlashCommand(option.item.id);
        setRecentRevision((value) => value + 1);
        closeMenu();
      }}
      options={options}
      parent={document.body}
      triggerFn={slashCommandTrigger}
    />
  );
}

function applyRichSlashCommand(editor: LexicalEditor, queryNode: TextNode, command: SlashCommand) {
  queryNode.setTextContent('');
  queryNode.selectStart();

  if (command.id === 'delete') {
    const target = $findMatchingParent(queryNode, $isListItemNode) ?? queryNode.getTopLevelElement();
    if (target) runMenuAction(editor, target.getKey(), 'delete', [target.getKey()]);
    return;
  }
  if (command.id === 'image') {
    window.requestAnimationFrame(() => requestImageDialog(editor.getRootElement()));
    return;
  }
  if (command.id === 'calendar') {
    window.requestAnimationFrame(() => requestCalendarDialog(editor.getRootElement()));
    return;
  }
  if (command.kind === 'background') {
    const listItem = $findMatchingParent(queryNode, $isListItemNode);
    const target = listItem ?? queryNode.getTopLevelElement();
    if (target) $setState(target, blockBackgroundState, command.id === 'clearBackground' ? null : command.id as BlockBackground);
    return;
  }

  const listCommands = {
    todo: 'check',
    bullet: 'bullet',
    numbered: 'number',
  } as const;
  if (command.id in listCommands) {
    const listItem = $findMatchingParent(queryNode, $isListItemNode);
    if (listItem) convertListItemType(listItem, listCommands[command.id as keyof typeof listCommands]);
    else {
      const insertCommands = {
        todo: INSERT_CHECK_LIST_COMMAND,
        bullet: INSERT_UNORDERED_LIST_COMMAND,
        numbered: INSERT_ORDERED_LIST_COMMAND,
      } as const;
      editor.dispatchCommand(insertCommands[command.id as keyof typeof insertCommands], undefined);
    }
    return;
  }

  if ($findMatchingParent(queryNode, $isListItemNode)) editor.dispatchCommand(REMOVE_LIST_COMMAND, undefined);
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return;
  if (command.id === 'paragraph') $setBlocksType(selection, () => $createParagraphNode());
  else if (command.id === 'quote') $setBlocksType(selection, () => $createQuoteNode());
  else if (command.id === 'heading') $setBlocksType(selection, () => $createHeadingNode('h1'));
  else if (command.id === 'heading2') $setBlocksType(selection, () => $createHeadingNode('h2'));
  else if (command.id === 'heading3') $setBlocksType(selection, () => $createHeadingNode('h3'));
}

function WikiLinkTypeahead() {
  const notes = useCellValue(notes$);
  const recentNotes = useCellValue(recentNotes$);
  const [query, setQuery] = useState<string | null>(null);
  const options = useMemo(
    () => query === null ? [] : getNoteSuggestions(notes, recentNotes, query, MAX_RESULTS).map((note) => (
      new CompletionOption(note.id, note, getNoteTitle(note), note.path)
    )),
    [notes, query, recentNotes],
  );

  return (
    <LexicalTypeaheadMenuPlugin
      anchorClassName="rich-completion-anchor"
      menuRenderFn={renderCompletionMenu}
      onQueryChange={setQuery}
      onSelectOption={(option, queryNode, closeMenu) => {
        if (!queryNode) return;
        const target = option.item.path.replace(/\.md$/i, '');
        const link = $createLinkNode(encodeWikiLinkUrl(target, null));
        link.append($createTextNode(getNoteTitle(option.item)));
        removeFollowingClosingText(queryNode, ']]');
        queryNode.replace(link);
        link.selectEnd();
        closeMenu();
      }}
      options={options}
      parent={document.body}
      triggerFn={wikiLinkTrigger}
    />
  );
}

function EmojiTypeahead() {
  const [query, setQuery] = useState<string | null>(null);
  const options = useMemo(
    () => query === null ? [] : searchEmoji(query, MAX_RESULTS).map((entry) => (
      new CompletionOption(entry.emoji, entry, `:${entry.name}:`)
    )),
    [query],
  );

  return (
    <LexicalTypeaheadMenuPlugin
      anchorClassName="rich-completion-anchor"
      menuRenderFn={renderCompletionMenu}
      onQueryChange={setQuery}
      onSelectOption={(option, queryNode, closeMenu) => {
        if (!queryNode) return;
        const emoji = $createRichEmojiNode(option.item.emoji);
        removeFollowingClosingText(queryNode, ':');
        queryNode.replace(emoji);
        emoji.selectEnd();
        closeMenu();
      }}
      options={options}
      parent={document.body}
      triggerFn={emojiTrigger}
    />
  );
}

function WikiLinkTextTransform() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => editor.registerNodeTransform(TextNode, (node) => {
    if ($findMatchingParent(node, $isLinkNode)) return;
    const value = node.getTextContent();
    const match = /\[\[([^\]\n]+)\]\]/.exec(value);
    if (!match || (match.index > 0 && value[match.index - 1] === '!')) return;

    const parsed = parseWikiLink(match[1]);
    if (!parsed.target) return;
    const matchEnd = match.index + match[0].length;
    const matchNode = match.index === 0
      ? node.splitText(matchEnd)[0]
      : node.splitText(match.index, matchEnd)[1];
    const link = $createLinkNode(encodeWikiLinkUrl(parsed.target, parsed.alias));
    const label = $createTextNode(parsed.alias ?? getWikiLinkDefaultLabel(parsed.target));
    label.setFormat(matchNode.getFormat());
    label.setStyle(matchNode.getStyle());
    link.append(label);
    matchNode.replace(link);
  }), [editor]);

  return null;
}

function EmojiTextTransform() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => editor.registerNodeTransform(TextNode, (node) => {
    if (editor.isComposing() || node.hasFormat('code')) return;
    const parts = splitEmojiText(node.getTextContent());
    if (!parts.some((part) => part.emoji)) return;

    const replacements = parts.map((part) => part.emoji
      ? $createRichEmojiNode(part.text, node.getFormat(), node.getStyle())
      : $createTextNode(part.text).setFormat(node.getFormat()).setStyle(node.getStyle()));
    node.replace(replacements[0]);
    for (let index = 1; index < replacements.length; index += 1) replacements[index - 1].insertAfter(replacements[index]);
  }), [editor]);

  return null;
}

function removeFollowingClosingText(queryNode: TextNode, closing: string) {
  const nextSibling = queryNode.getNextSibling();
  if (!(nextSibling instanceof TextNode)) return;
  const value = nextSibling.getTextContent();
  if (!value.startsWith(closing)) return;
  const remainder = value.slice(closing.length);
  if (remainder) nextSibling.setTextContent(remainder);
  else nextSibling.remove();
}

function renderCompletionMenu<T extends object>(
  anchorRef: RefObject<HTMLElement | null>,
  props: Parameters<MenuRenderFn<CompletionOption<T>>>[1],
) {
  if (!anchorRef.current || props.options.length === 0) return null;
  return createPortal(
    <div className="rich-completion-menu">
      {props.options.map((option, index) => (
        <button
          aria-selected={props.selectedIndex === index}
          className={props.selectedIndex === index ? 'active' : ''}
          key={option.key}
          onClick={() => props.selectOptionAndCleanUp(option)}
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => props.setHighlightedIndex(index)}
          ref={option.setRefElement}
          role="option"
          type="button"
        >
          <span>
            {'emoji' in option.item && typeof option.item.emoji === 'string' && <Twemoji emoji={option.item.emoji} hidden />}
            <TwemojiText text={option.label} />
          </span>
          {option.detail && <small>{option.detail}</small>}
        </button>
      ))}
    </div>,
    anchorRef.current,
  );
}

export const wikiLinkTrigger: TriggerFn = (text): MenuTextMatch | null => {
  const match = /\[\[([^\]\n|#]*)$/.exec(text);
  if (!match) return null;
  const leadOffset = match.index;
  if (leadOffset > 0 && text[leadOffset - 1] === '!') return null;
  return { leadOffset, matchingString: match[1], replaceableString: match[0] };
};

export const emojiTrigger: TriggerFn = (text): MenuTextMatch | null => {
  const match = /:([A-Za-z][A-Za-z0-9_+-]*)$/.exec(text);
  return match
    ? { leadOffset: match.index, matchingString: match[1], replaceableString: match[0] }
    : null;
};

export const slashCommandTrigger: TriggerFn = (text): MenuTextMatch | null => {
  const match = /(?:^|\s)(\/([A-Za-z0-9]*))$/.exec(text);
  return match
    ? { leadOffset: match.index + match[0].lastIndexOf('/'), matchingString: match[2], replaceableString: match[1] }
    : null;
};

export function handleLinkPaste(event: ClipboardEvent | InputEvent | KeyboardEvent) {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || selection.isCollapsed() || !selection.getTextContent()) return false;
  if (!('clipboardData' in event)) return false;
  const text = event.clipboardData?.getData('text/plain').trim();
  if (!text || !/^https?:\/\/\S+$/i.test(text)) return false;
  try { new URL(text); } catch { return false; }
  event.preventDefault();
  $toggleLink(text);
  return true;
}

function handleChecklistShortcut(event: KeyboardEvent, editor: LexicalEditor) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'l') return false;
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return false;
  event.preventDefault();

  const listItem = $findMatchingParent(selection.anchor.getNode(), $isListItemNode);
  const list = listItem?.getParent();

  if ($isListItemNode(listItem) && $isListNode(list) && list.getListType() === 'check') {
    listItem.toggleChecked();
  } else if ($isListItemNode(listItem) && $isListNode(list)) {
    convertListItemToChecklist(listItem);
  } else {
    const block = $findMatchingParent(selection.anchor.getNode(), (node) =>
      $isElementNode(node) && !node.isInline());
    if ($isElementNode(block) && block.getType() === 'paragraph' && block.isEmpty()) {
      // Lexical's list merge can relocate an element-anchored caret to the
      // preceding paragraph. Explicitly select the new item after merging.
      const item = $createListItemNode(false);
      const next = block.getNextSibling();
      const previous = block.getPreviousSibling();
      if ($isListNode(next) && next.getListType() === 'check') {
        next.splice(0, 0, [item]);
        block.remove();
      } else if ($isListNode(previous) && previous.getListType() === 'check') {
        previous.append(item);
        block.remove();
      } else {
        block.replace($createListNode('check').append(item));
      }
      item.selectStart();
      return true;
    }
    editor.dispatchCommand(INSERT_CHECK_LIST_COMMAND, undefined);
  }
  return true;
}

function convertListItemToChecklist(item: ListItemNode) {
  convertListItemType(item, 'check');
}

function convertListItemType(item: ListItemNode, targetType: 'bullet' | 'check' | 'number') {
  const sourceList = item.getParent();
  if (!$isListNode(sourceList)) return;
  if (sourceList.getListType() === targetType) return;
  const children = sourceList.getChildren();
  const itemIndex = children.indexOf(item);
  if (itemIndex === -1) return;

  const beforeItems = children.slice(0, itemIndex);
  const afterItems = children.slice(itemIndex + 1);
  if (beforeItems.length) {
    const beforeList = $createListNode(sourceList.getListType(), sourceList.getStart());
    sourceList.insertBefore(beforeList);
    beforeList.append(...beforeItems);
  }

  const convertedList = $createListNode(targetType);
  sourceList.insertBefore(convertedList);
  convertedList.append(item);
  item.setChecked(targetType === 'check' ? false : undefined);

  if (afterItems.length) {
    const afterStart = sourceList.getListType() === 'number'
      ? sourceList.getStart() + itemIndex + 1
      : sourceList.getStart();
    const afterList = $createListNode(sourceList.getListType(), afterStart);
    sourceList.insertBefore(afterList);
    afterList.append(...afterItems);
  }

  sourceList.remove();
}

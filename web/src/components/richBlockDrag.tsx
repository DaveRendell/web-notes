import { autoScrollForElements } from '@atlaskit/pragmatic-drag-and-drop-auto-scroll/element';
import { draggable, dropTargetForElements, monitorForElements } from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { $createListItemNode, $createListNode, $isListItemNode, $isListNode, type ListItemNode, type ListNode } from '@lexical/list';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { addComposerChild$, addImportVisitor$, createRootEditorSubscription$, Cell, realmPlugin, useCellValue, type MdastImportVisitor } from '@mdxeditor/editor';
import { Copy, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, GripVertical, Trash2 } from 'lucide-react';
import {
  $copyNode,
  $getNodeByKey,
  $createParagraphNode,
  $getState,
  $setState,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $findMatchingParent,
  COMMAND_PRIORITY_HIGH,
  KEY_DOWN_COMMAND,
  $isElementNode,
  $isParagraphNode,
  $isRootNode,
  INDENT_CONTENT_COMMAND,
  OUTDENT_CONTENT_COMMAND,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
} from 'lexical';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatedPopover } from './AnimatedPopover';
import { BLOCK_BACKGROUNDS } from '../lib/blockBackground';
import { blockBackgroundState } from './richBlockBackground';
import type { Paragraph } from 'mdast';

const RICH_BLOCK_DRAG_TYPE = 'web-notes-rich-block';
const GUTTER_TARGET_OVERSCAN = 36;
const disabled$ = Cell(false);

export type Placement = 'before' | 'after' | 'nest' | 'outdent';
export type Candidate = { element: HTMLElement; key: NodeKey; listItem: boolean; taskItem: boolean };
type DropState = { key: NodeKey; placement: Placement } | null;

export const richBlockDragPlugin = realmPlugin<{ disabled: boolean }>({
  init(realm, params) {
    realm.pubIn({
      [addComposerChild$]: RichBlockDrag,
      [addImportVisitor$]: NestedParagraphVisitor,
      [disabled$]: params?.disabled ?? false,
      [createRootEditorSubscription$]: (editor: LexicalEditor) => editor.registerCommand(
        KEY_DOWN_COMMAND,
        (event: KeyboardEvent) => {
          if (realm.getValue(disabled$) || event.isComposing) return false;
          if (handleDuplicateShortcut(event, editor)) return true;
          const deleteBlock = event.key === 'Delete' && event.shiftKey
            && !event.ctrlKey && !event.metaKey && !event.altKey;
          const moveBlock = event.altKey && (event.ctrlKey || event.metaKey)
            && !event.shiftKey && ['ArrowUp', 'ArrowDown'].includes(event.key);
          if (!deleteBlock && !moveBlock) return false;
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return false;
          const node = $findMatchingParent(selection.anchor.getNode(), (candidate) =>
            $isListItemNode(candidate) && !isListWrapper(candidate)
            || !$isListNode(candidate) && $isRootNode(candidate.getParent()))
            ?? $movableBlocks().find((block) => selection.getNodes().some((selected) => selected.is(block) || isAncestor(block, selected)));
          if (!node) return false;
          event.preventDefault();
          if (!deleteBlock || !event.repeat) {
            runMenuAction(editor, node.getKey(), deleteBlock ? 'delete' : event.key === 'ArrowUp' ? 'up' : 'down');
          }
          return true;
        },
        COMMAND_PRIORITY_HIGH,
      ),
    });
  },
  update(realm, params) {
    realm.pub(disabled$, params?.disabled ?? false);
  },
});

// ListItemNode normally flattens every ParagraphNode appended to it. Retain
// continuation paragraphs as actual blocks so a nested paragraph can round-trip
// instead of being concatenated with the list item's label.
const NestedParagraphVisitor: MdastImportVisitor<Paragraph> = {
  priority: 100,
  testNode: 'paragraph',
  visitNode({ actions, lexicalParent, mdastNode }) {
    if (!$isListItemNode(lexicalParent) || lexicalParent.getChildrenSize() === 0) {
      actions.nextVisitor();
      return;
    }
    const paragraph = $createParagraphNode();
    lexicalParent.splice(lexicalParent.getChildrenSize(), 0, [paragraph]);
    actions.visitChildren(mdastNode, paragraph);
  },
};

function RichBlockDrag() {
  const [editor] = useLexicalComposerContext();
  const disabled = useCellValue(disabled$);
  const [rootElement, setRootElement] = useState<HTMLElement | null>(null);
  const [revision, setRevision] = useState(0);
  const [hoveredKey, setHoveredKey] = useState<NodeKey | null>(null);
  const [dropState, setDropState] = useState<DropState>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const handleRef = useRef<HTMLButtonElement>(null);
  const handleContainerRef = useRef<HTMLDivElement>(null);
  const outdentTargetRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const draggedKeysRef = useRef<NodeKey[]>([]);
  const pendingDragRef = useRef<{ key: NodeKey; keys: NodeKey[] } | null>(null);
  const menuKeysRef = useRef<NodeKey[]>([]);

  const deleteMenuBlock = useCallback(() => {
    if (disabled || !hoveredKey) return;
    setIsMenuOpen(false);
    setHoveredKey(null);
    runMenuAction(editor, hoveredKey, 'delete', menuKeysRef.current);
    window.requestAnimationFrame(() => editor.focus());
  }, [disabled, editor, hoveredKey]);

  useEffect(() => editor.registerRootListener((nextRoot) => {
    setRootElement(nextRoot);
    setRevision((value) => value + 1);
  }), [editor]);

  useEffect(() => editor.registerUpdateListener(() => {
    window.requestAnimationFrame(() => setRevision((value) => value + 1));
  }), [editor]);

  const candidates = useMemo(
    () => {
      void revision;
      return rootElement ? getCandidates(editor) : [];
    },
    [editor, revision, rootElement],
  );
  const hovered = candidates.find((candidate) => candidate.key === hoveredKey) ?? null;

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = null;
  }, []);

  useEffect(() => {
    if (!rootElement) return;
    const editorShell = rootElement.closest('.rich-markdown-editor-shell');
    if (!(editorShell instanceof HTMLElement)) return;

    function handlePointerMove(event: PointerEvent) {
      if (isDragging || isMenuOpen) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (target instanceof Element && target.closest('.rich-block-controls')) {
        clearHideTimer();
        return;
      }
      const candidate = findCandidateForTarget(candidates, target)
        ?? findCandidateInGutter(candidates, event.clientX, event.clientY);
      if (!candidate) {
        scheduleHide();
        return;
      }
      clearHideTimer();
      setHoveredKey(candidate.key);
    }

    function scheduleHide() {
      if (isDragging || isMenuOpen) return;
      clearHideTimer();
      hideTimerRef.current = window.setTimeout(() => setHoveredKey(null), 80);
    }

    editorShell.addEventListener('pointermove', handlePointerMove);
    editorShell.addEventListener('pointerleave', scheduleHide);
    return () => {
      editorShell.removeEventListener('pointermove', handlePointerMove);
      editorShell.removeEventListener('pointerleave', scheduleHide);
      clearHideTimer();
    };
  }, [candidates, clearHideTimer, isDragging, isMenuOpen, rootElement]);

  useEffect(() => {
    if (!isMenuOpen) return;

    function handlePointerDown(event: PointerEvent) {
      if (!handleContainerRef.current?.contains(event.target as Node)) setIsMenuOpen(false);
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (disabled || event.defaultPrevented || event.isComposing || event.key !== 'Delete'
        || event.ctrlKey || event.metaKey || event.altKey) return;
      // Capture before Lexical so Delete targets the menu's block, not text at
      // a caret which may still be in another block.
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) deleteMenuBlock();
    }

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [deleteMenuBlock, disabled, isMenuOpen]);

  useLayoutEffect(() => {
    const container = handleContainerRef.current;
    if (!container || !hovered || !rootElement) return;
    const targetContainer = container;
    const targetCandidate = hovered;
    const targetElement = targetCandidate.element;
    const editorRoot = rootElement;

    function positionHandle() {
      const rect = getCandidateInteractionRect(targetCandidate);
      const gutterOffset = getGutterOffset(targetCandidate);
      const firstLineHeight = getFirstLineHeight(targetElement, rect.height);
      const taskOffset = targetCandidate.taskItem ? 4 : 0;
      const top = rect.top + Math.max(0, (firstLineHeight - 28) / 2) - taskOffset;
      const scrollElement = findScrollElement(editorRoot);
      const viewport = scrollElement?.getBoundingClientRect();
      const isVisible = !viewport || (
        rect.bottom > viewport.top
        && rect.top < viewport.bottom
        && top >= viewport.top
        && top + 28 <= viewport.bottom
      );
      targetContainer.style.visibility = isVisible ? 'visible' : 'hidden';
      targetContainer.style.pointerEvents = isVisible ? 'auto' : 'none';
      targetContainer.style.transform = `translate(${Math.max(4, rect.left - gutterOffset)}px, ${top}px)`;
    }

    positionHandle();
    window.addEventListener('resize', positionHandle);
    window.addEventListener('scroll', positionHandle, true);
    return () => {
      window.removeEventListener('resize', positionHandle);
      window.removeEventListener('scroll', positionHandle, true);
    };
  }, [hovered, rootElement]);

  useEffect(() => {
    const handle = handleRef.current;
    if (!hovered || !handle || disabled) return;
    return draggable({
      element: handle,
      dragHandle: handle,
      getInitialData: () => {
        const pending = pendingDragRef.current;
        const keys = pending?.key === hovered.key ? pending.keys : getSelectedBlockKeys(editor, hovered.key);
        pendingDragRef.current = null;
        draggedKeysRef.current = keys;
        return { type: RICH_BLOCK_DRAG_TYPE, key: hovered.key, keys };
      },
      onDragStart: () => {
        setIsDragging(true);
        setIsMenuOpen(false);
      },
      onDrop: () => { setIsDragging(false); draggedKeysRef.current = []; },
    });
  }, [disabled, editor, hovered]);

  useEffect(() => {
    const cleanups = candidates.map((candidate) => dropTargetForElements({
      element: candidate.element,
      canDrop: ({ source }) => canDropOnCandidate(editor, candidate, source.data),
      getData: ({ input, source }) => getCandidateDropData(editor, candidate, source.data, input.clientY),
    }));
    return () => cleanups.forEach((cleanup) => cleanup());
  }, [candidates, editor]);

  useEffect(() => monitorForElements({
    canMonitor: ({ source }) => getDragKey(source.data) !== null,
    onDrag: ({ location }) => setDropState(getDropState(location.current.dropTargets[0]?.data)),
    onDropTargetChange: ({ location }) => setDropState(getDropState(location.current.dropTargets[0]?.data)),
    onDrop: ({ source, location }) => {
      const sourceKey = getDragKey(source.data);
      const destination = getDropState(location.current.dropTargets[0]?.data);
      setDropState(null);
      setIsDragging(false);
      if (sourceKey && destination) moveRichBlock(editor, sourceKey, destination.key, destination.placement, getDragKeys(source.data));
    },
  }), [editor]);

  useEffect(() => {
    const element = outdentTargetRef.current;
    if (!element || !isDragging || !hoveredKey) return;
    return dropTargetForElements({
      element,
      canDrop: ({ source }) => getDragKey(source.data) === hoveredKey,
      getData: () => ({ type: RICH_BLOCK_DRAG_TYPE, key: hoveredKey, placement: 'outdent' }),
    });
  }, [hoveredKey, isDragging]);

  useEffect(() => {
    if (!rootElement) return;
    const scrollElement = findScrollElement(rootElement);
    if (!scrollElement) return;
    return autoScrollForElements({
      element: scrollElement,
      canScroll: ({ source }) => getDragKey(source.data) !== null,
      getAllowedAxis: () => 'vertical',
    });
  }, [rootElement]);

  useEffect(() => {
    for (const candidate of candidates) {
      candidate.element.classList.toggle('rich-block-dragging', isDragging && draggedKeysRef.current.includes(candidate.key));
      const placement = dropState?.key === candidate.key ? dropState.placement : null;
      candidate.element.classList.toggle('rich-block-drop-before', placement === 'before');
      candidate.element.classList.toggle('rich-block-drop-after', placement === 'after');
      candidate.element.classList.toggle('rich-block-drop-nest', placement === 'nest');
    }
    return () => candidates.forEach(({ element }) => element.classList.remove(
      'rich-block-dragging',
      'rich-block-drop-before',
      'rich-block-drop-after',
      'rich-block-drop-nest',
    ));
  }, [candidates, dropState, hoveredKey, isDragging]);

  const actions = hoveredKey ? getActions(editor, hoveredKey, isMenuOpen ? menuKeysRef.current : undefined) : EMPTY_ACTIONS;
  const portalHost = rootElement?.closest('.rich-markdown-editor-shell');
  if (!hovered || !portalHost || !rootElement) return null;

  function runAction(action: 'up' | 'down' | 'indent' | 'outdent' | 'delete' | 'duplicate') {
    if (!hoveredKey) return;
    if (action === 'delete') {
      deleteMenuBlock();
      return;
    }
    setIsMenuOpen(false);
    runMenuAction(editor, hoveredKey, action, menuKeysRef.current);
    window.requestAnimationFrame(() => handleRef.current?.focus());
  }

  return createPortal(
    <>
      <div
        className="rich-block-controls"
        ref={handleContainerRef}
        onMouseEnter={clearHideTimer}
        onMouseLeave={() => {
          if (!isMenuOpen && !isDragging) setHoveredKey(null);
        }}
      >
        <button
          aria-expanded={isMenuOpen}
          aria-haspopup="menu"
          aria-label="Move block"
          className="rich-block-handle"
          disabled={disabled}
          onMouseDown={() => {
            // Snapshot before button focus changes the editor selection, but
            // allow the default action: cancelling mousedown prevents native
            // HTML drag initiation in browsers.
            pendingDragRef.current = { key: hovered.key, keys: getSelectedBlockKeys(editor, hovered.key) };
          }}
          onClick={() => {
            if (!isMenuOpen) {
              const pending = pendingDragRef.current;
              menuKeysRef.current = pending?.key === hovered.key ? pending.keys : getSelectedBlockKeys(editor, hovered.key);
              pendingDragRef.current = null;
            }
            setIsMenuOpen((open) => !open);
          }}
          ref={handleRef}
          title={disabled ? 'Block movement is unavailable while this note is read-only' : 'Drag or choose how to move block'}
          type="button"
        >
          <GripVertical size={16} />
        </button>
        <AnimatedPopover className="markdown-block-menu rich-block-menu" isOpen={isMenuOpen} onEscape={() => setIsMenuOpen(false)} placementGap={2} role="menu">
          <RichBlockMenuContents editor={editor} blockKey={hovered.key} sourceKeys={menuKeysRef.current}
            disabled={disabled} onAction={runAction} onClose={() => {
              setIsMenuOpen(false);
              window.requestAnimationFrame(() => handleRef.current?.focus());
            }} />
        </AnimatedPopover>
      </div>
      {isDragging && actions.outdent && (
        <div
          className={`rich-block-outdent-target${dropState?.placement === 'outdent' ? ' active' : ''}`}
          ref={outdentTargetRef}
        >
          <ArrowLeft size={16} />
          Outdent
        </div>
      )}
      {isDragging && <RichBlockGutterRail candidates={candidates} editor={editor} rootElement={rootElement} />}
    </>,
    portalHost,
  );
}

function RichBlockGutterRail({ candidates, editor, rootElement }: {
  candidates: Candidate[];
  editor: LexicalEditor;
  rootElement: HTMLElement;
}) {
  const elementRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element || candidates.length === 0) return;

    function positionTarget() {
      const rootRect = rootElement.getBoundingClientRect();
      const handleBounds = candidates.map((candidate) => {
        const rect = getCandidateInteractionRect(candidate);
        const left = rect.left - getGutterOffset(candidate);
        return { left, right: left + 28 };
      });
      const left = Math.max(0, Math.min(...handleBounds.map((bounds) => bounds.left)) - GUTTER_TARGET_OVERSCAN);
      const right = Math.max(...handleBounds.map((bounds) => bounds.right)) + GUTTER_TARGET_OVERSCAN;
      element!.style.left = `${left}px`;
      element!.style.top = `${rootRect.top}px`;
      element!.style.width = `${right - left}px`;
      element!.style.height = `${Math.max(18, rootRect.height)}px`;
    }

    positionTarget();
    window.addEventListener('resize', positionTarget);
    window.addEventListener('scroll', positionTarget, true);
    return () => {
      window.removeEventListener('resize', positionTarget);
      window.removeEventListener('scroll', positionTarget, true);
    };
  }, [candidates, rootElement]);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    return dropTargetForElements({
      element,
      canDrop: ({ source }) => {
        const sourceKey = getDragKey(source.data);
        return Boolean(sourceKey && candidates.some((candidate) => canMove(editor, sourceKey, candidate.key, undefined, getDragKeys(source.data))));
      },
      getData: ({ input, source }) => {
        const candidate = findCandidateAtY(candidates, input.clientY);
        return candidate
          ? getCandidateDropData(editor, candidate, source.data, input.clientY, false)
          : { type: 'invalid-rich-block-target' };
      },
    });
  }, [candidates, editor]);

  return <div aria-hidden="true" className="rich-block-gutter-target rich-block-gutter-rail" ref={elementRef} />;
}

const EMPTY_ACTIONS = { up: false, down: false, indent: false, outdent: false };

export function getCandidates(editor: LexicalEditor): Candidate[] {
  return editor.getEditorState().read(() => {
    const result: Candidate[] = [];
    const addListItems = (node: LexicalNode) => {
      if ($isListItemNode(node) && !isListWrapper(node)) {
        const element = editor.getElementByKey(node.getKey());
        if (element) result.push({
          element,
          key: node.getKey(),
          listItem: true,
          taskItem: node.getChecked() !== undefined,
        });
      }
      if ($isElementNode(node)) node.getChildren().forEach(addListItems);
    };

    for (const node of $getRoot().getChildren()) {
      if ($isListNode(node)) {
        node.getChildren().forEach(addListItems);
      } else {
        if ($isParagraphNode(node) && node.getTextContentSize() === 0) continue;
        const element = editor.getElementByKey(node.getKey());
        if (element) result.push({ element, key: node.getKey(), listItem: false, taskItem: false });
      }
    }
    return result;
  });
}

function isListWrapper(node: LexicalNode | null) {
  if (!$isListItemNode(node)) return false;
  return node.getChildrenSize() === 1 && $isListNode(node.getFirstChild());
}

function getVisibleListItems(node: LexicalNode) {
  return $isElementNode(node)
    ? node.getChildren().filter((child): child is ListItemNode => $isListItemNode(child) && !isListWrapper(child))
    : [];
}

export function findCandidateForTarget(candidates: Candidate[], target: Node) {
  const element = target instanceof Element ? target : target.parentElement;
  if (!element) return null;
  const listItem = element.closest('li');
  if (listItem) {
    const match = candidates.find((candidate) => candidate.element === listItem);
    if (match) return match;
  }
  return candidates.find((candidate) => candidate.element === element || candidate.element.contains(element)) ?? null;
}

function findCandidateInGutter(candidates: Candidate[], pointerX: number, pointerY: number) {
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];
    const rect = getCandidateInteractionRect(candidate);
    const gutterOffset = getGutterOffset(candidate);
    if (pointerX >= rect.left - gutterOffset - GUTTER_TARGET_OVERSCAN
      && pointerX <= rect.left + GUTTER_TARGET_OVERSCAN
      && pointerY >= rect.top
      && pointerY <= rect.bottom) return candidate;
  }
  return null;
}

export function findCandidateAtY(candidates: Candidate[], pointerY: number) {
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];
    const rect = getCandidateInteractionRect(candidate);
    if (pointerY >= rect.top && pointerY <= rect.bottom) return candidate;
  }
  return candidates.reduce<{ candidate: Candidate | null; distance: number }>((closest, candidate) => {
    const rect = getCandidateInteractionRect(candidate);
    const distance = pointerY < rect.top ? rect.top - pointerY : pointerY - rect.bottom;
    return distance < closest.distance ? { candidate, distance } : closest;
  }, { candidate: null, distance: Number.POSITIVE_INFINITY }).candidate;
}

export function getPlacement(candidate: Candidate, pointerY: number, allowNesting = true): Placement {
  const rect = getCandidateInteractionRect(candidate);
  const ratio = rect.height ? (pointerY - rect.top) / rect.height : 0;
  if (allowNesting && candidate.listItem && ratio >= 0.42 && ratio <= 0.58) return 'nest';
  return ratio < 0.5 ? 'before' : 'after';
}

export function getCandidateInteractionRect(candidate: Candidate) {
  const rect = candidate.element.getBoundingClientRect();
  if (!candidate.listItem) return rect;
  const childList = Array.from(candidate.element.children).find((child) => child.matches('ul, ol'));
  if (!childList) return rect;
  const childRect = childList.getBoundingClientRect();
  const bottom = Math.max(rect.top, Math.min(rect.bottom, childRect.top));
  return {
    ...rect,
    bottom,
    height: bottom - rect.top,
  };
}

function getGutterOffset(candidate: Candidate) {
  if (!candidate.listItem) return 30;
  if (!candidate.taskItem) return 70;
  const style = getComputedStyle(candidate.element);
  const taskMargin = Number.parseFloat(style.marginInlineStart || style.marginLeft);
  return Math.max(30, 70 + (Number.isFinite(taskMargin) ? Math.min(0, taskMargin) : -16));
}

function getFirstLineHeight(element: HTMLElement, blockHeight: number) {
  const style = getComputedStyle(element);
  const lineHeight = Number.parseFloat(style.lineHeight);
  const fontSize = Number.parseFloat(style.fontSize);
  const resolvedLineHeight = Number.isFinite(lineHeight)
    ? lineHeight
    : (Number.isFinite(fontSize) ? fontSize * 1.2 : 28);
  return Math.min(blockHeight, resolvedLineHeight);
}

function canDropOnCandidate(editor: LexicalEditor, candidate: Candidate, data: Record<string, unknown>) {
  const sourceKey = getDragKey(data);
  return Boolean(sourceKey && sourceKey !== candidate.key && canMove(editor, sourceKey, candidate.key, undefined, getDragKeys(data)));
}

function getCandidateDropData(
  editor: LexicalEditor,
  candidate: Candidate,
  data: Record<string, unknown>,
  pointerY: number,
  allowNesting = true,
) {
  const sourceKey = getDragKey(data);
  const placement = getPlacement(candidate, pointerY, allowNesting);
  return sourceKey && canMove(editor, sourceKey, candidate.key, placement, getDragKeys(data))
    ? { type: RICH_BLOCK_DRAG_TYPE, key: candidate.key, placement }
    : { type: 'invalid-rich-block-target' };
}

function getDragKey(data: Record<string, unknown>): NodeKey | null {
  return data.type === RICH_BLOCK_DRAG_TYPE && typeof data.key === 'string' ? data.key : null;
}

function getDragKeys(data: Record<string, unknown>): NodeKey[] | undefined {
  return Array.isArray(data.keys) && data.keys.every((key) => typeof key === 'string') ? data.keys : undefined;
}

function $movableBlocks(): LexicalNode[] {
  const blocks: LexicalNode[] = [];
  function walk(node: LexicalNode) {
    if ($isListItemNode(node) && !isListWrapper(node)
      || !$isListNode(node) && $isRootNode(node.getParent())) blocks.push(node);
    if ($isElementNode(node)) node.getChildren().forEach(walk);
  }
  $getRoot().getChildren().forEach(walk);
  return blocks;
}

function $selectedBlockKeys(sourceKey: NodeKey): NodeKey[] {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || selection.isCollapsed()) return [sourceKey];
  const selectedNodes = selection.getNodes();
  const end = selection.isBackward() ? selection.anchor : selection.focus;
  function endsAtStart(block: LexicalNode) {
    if (end.offset !== 0) return false;
    let node: LexicalNode | null = end.getNode();
    while (node && !node.is(block)) {
      if (node.getPreviousSibling()) return false;
      node = node.getParent();
    }
    return Boolean(node);
  }
  const selected = $movableBlocks().filter((block) => !endsAtStart(block) && selectedNodes.some((node) =>
    node.is(block) || isAncestor(block, node)));
  // A list item owns its descendants, including Lexical's sibling wrappers.
  const roots = selected.filter((block) => !selected.some((other) => !other.is(block) && isLogicalAncestor(other, block)));
  const source = $getNodeByKey(sourceKey);
  return roots.some((block) => block.getKey() === sourceKey || source && isLogicalAncestor(block, source))
    ? roots.map((block) => block.getKey()) : [sourceKey];
}

export function getSelectedBlockKeys(editor: LexicalEditor, sourceKey: NodeKey) {
  return editor.getEditorState().read(() => $selectedBlockKeys(sourceKey));
}

function getDropState(data: Record<string, unknown> | undefined): DropState {
  if (!data || data.type !== RICH_BLOCK_DRAG_TYPE || typeof data.key !== 'string') return null;
  const placement = data.placement;
  return placement === 'before' || placement === 'after' || placement === 'nest' || placement === 'outdent'
    ? { key: data.key, placement }
    : null;
}

export function canMove(editor: LexicalEditor, sourceKey: NodeKey, targetKey: NodeKey, placement?: Placement, sourceKeys?: NodeKey[]) {
  return editor.getEditorState().read(() => {
    const sources = (sourceKeys ?? $selectedBlockKeys(sourceKey)).map((key) => $getNodeByKey(key));
    const target = $getNodeByKey(targetKey);
    if (!sources.length || !target || sources.some((source) => !source || source.is(target) || isLogicalAncestor(source, target))) return false;
    if (placement === 'nest') return $isListItemNode(target);
    return true;
  });
}

function isAncestor(possibleParent: LexicalNode, node: LexicalNode) {
  let parent = node.getParent();
  while (parent) {
    if (parent.is(possibleParent)) return true;
    parent = parent.getParent();
  }
  return false;
}

function isLogicalAncestor(possibleParent: LexicalNode, node: LexicalNode) {
  if (isAncestor(possibleParent, node)) return true;
  return $isListItemNode(possibleParent)
    && getNestedWrappers(possibleParent).some((wrapper) => wrapper.is(node) || isAncestor(wrapper, node));
}

export function moveRichBlock(editor: LexicalEditor, sourceKey: NodeKey, targetKey: NodeKey, placement: Placement, sourceKeys?: NodeKey[]) {
  editor.update(() => {
    $moveRichBlocks(editor, sourceKeys ?? $selectedBlockKeys(sourceKey), targetKey, placement);
  }, { tag: 'rich-block-move' });
}

function $moveRichBlocks(editor: LexicalEditor, keys: NodeKey[], targetKey: NodeKey, placement: Placement) {
  if (!keys.length || new Set(keys).size !== keys.length) return;
  const sources = keys.map((key) => $getNodeByKey(key));
  if (sources.some((node) => !node || !node.isAttached())) return;
  const blocks = sources as LexicalNode[];
  let target = $getNodeByKey(targetKey);
  const initialTarget = target;
  if (placement !== 'outdent' && (!initialTarget || blocks.some((source) => source.is(initialTarget) || isLogicalAncestor(source, initialTarget)))) return;
  if (placement === 'outdent' && blocks.some((source) => !$isListItemNode(source))) return;
  if ((placement === 'before' || placement === 'after') && $isListItemNode(target)
    && blocks.some((source) => !$isListItemNode(source))) target = getTopLevelList(target);
  // Inserting repeatedly after a fixed target requires reverse traversal.
  const ordered = placement === 'after' || placement === 'outdent' ? [...blocks].reverse() : blocks;
  for (const source of ordered) $moveSingleRichBlock(editor, source, target, placement);
}

function $moveSingleRichBlock(editor: LexicalEditor, source: LexicalNode, target: LexicalNode | null, placement: Placement) {
    if (placement === 'outdent') {
      if (!$isListItemNode(source)) return;
      source.selectStart();
      editor.dispatchCommand(OUTDENT_CONTENT_COMMAND, undefined);
      return;
    }
    if (!source || !target || source.is(target) || isLogicalAncestor(source, target)) return;

    if (placement === 'nest') {
      if (!$isListItemNode(target)) return;
      if ($isListItemNode(source)) nestListItemPreservingType(source, target);
      else target.splice(target.getChildrenSize(), 0, [source]);
      return;
    }

    const destination = !$isListItemNode(source) && $isListItemNode(target)
      ? getTopLevelList(target)
      : target;
    if (!destination) return;
    if ($isListItemNode(source) && !$isListItemNode(destination)) {
      const sourceList = source.getParent();
      if (!$isListNode(sourceList)) return;
      const fragment = detachListItemFragment(source, sourceList);
      if (placement === 'before') destination.insertBefore(fragment);
      else destination.insertAfter(fragment);
      removeEmptyList(sourceList);
    } else if ($isListItemNode(source) && $isListItemNode(destination)) {
      const sourceList = source.getParent();
      const destinationList = destination.getParent();
      if (
        $isListNode(sourceList)
        && $isListNode(destinationList)
        && sourceList.getListType() !== destinationList.getListType()
      ) {
        const fragment = detachListItemFragment(source, sourceList);
        insertListFragment(destinationList, destination, fragment, placement);
        removeEmptyList(sourceList);
      } else {
        moveListItemWithSubtree(source, destination, placement);
      }
    } else if (placement === 'before') destination.insertBefore(source);
    else destination.insertAfter(source);
}

function detachListItemFragment(source: ListItemNode, sourceList: ListNode) {
  const sourceType = sourceList.getListType();
  const fragment = $createListNode(sourceType, sourceType === 'number' ? source.getValue() : sourceList.getStart());
  const wrappers = getNestedWrappers(source);
  source.setChecked(sourceType === 'check' ? source.getChecked() ?? false : undefined);
  fragment.append(source, ...wrappers);
  return fragment;
}

function insertListFragment(
  destinationList: ListNode,
  target: ListItemNode,
  fragment: ListNode,
  placement: 'before' | 'after',
) {
  const children = destinationList.getChildren();
  const targetIndex = children.findIndex((child) => child.is(target));
  if (targetIndex === -1) return;
  const boundary = placement === 'before'
    ? targetIndex
    : targetIndex + 1 + getNestedWrappers(target).length;
  const container = destinationList.getParent();

  if (boundary === 0) {
    insertListBeside(destinationList, fragment, 'before');
    return;
  }
  if (boundary >= children.length) {
    insertListBeside(destinationList, fragment, 'after');
    return;
  }

  const afterList = $createListNode(destinationList.getListType(), getListStartAtBoundary(destinationList, boundary));
  afterList.append(...children.slice(boundary));
  if ($isListItemNode(container) && isListWrapper(container)) {
    const fragmentWrapper = $createListItemNode().append(fragment);
    const afterWrapper = $createListItemNode().append(afterList);
    container.insertAfter(afterWrapper);
    container.insertAfter(fragmentWrapper);
  } else {
    destinationList.insertAfter(afterList);
    destinationList.insertAfter(fragment);
  }
}

function moveListItemWithSubtree(source: ListItemNode, target: ListItemNode, placement: 'before' | 'after') {
  const nestedWrappers = getNestedWrappers(source);
  if (placement === 'before') target.insertBefore(source);
  else (getNestedWrappers(target).at(-1) ?? target).insertAfter(source);
  let anchor: LexicalNode = source;
  for (const wrapper of nestedWrappers) {
    anchor.insertAfter(wrapper);
    anchor = wrapper;
  }
}

function nestListItemPreservingType(source: ListItemNode, target: ListItemNode) {
  const sourceList = source.getParent();
  if (!$isListNode(sourceList)) return;
  const fragment = detachListItemFragment(source, sourceList);
  const wrapper = $createListItemNode().append(fragment);
  const existingWrappers = getNestedWrappers(target);
  const anchor = existingWrappers.at(-1) ?? target;
  anchor.insertAfter(wrapper);
  removeEmptyList(sourceList);
}

function getNestedWrappers(item: ListItemNode) {
  const wrappers: ListItemNode[] = [];
  let sibling = item.getNextSibling();
  while ($isListItemNode(sibling) && isListWrapper(sibling)) {
    wrappers.push(sibling);
    sibling = sibling.getNextSibling();
  }
  return wrappers;
}

function insertListBeside(reference: ListNode, list: ListNode, placement: 'before' | 'after') {
  const container = reference.getParent();
  if ($isListItemNode(container) && isListWrapper(container)) {
    const wrapper = $createListItemNode().append(list);
    if (placement === 'before') container.insertBefore(wrapper);
    else container.insertAfter(wrapper);
  } else if (placement === 'before') reference.insertBefore(list);
  else reference.insertAfter(list);
}

function getListStartAtBoundary(list: ListNode, boundary: number) {
  const precedingItems = list.getChildren().slice(0, boundary).filter((node) => $isListItemNode(node) && !isListWrapper(node)).length;
  return list.getListType() === 'number' ? list.getStart() + precedingItems : list.getStart();
}

function removeEmptyList(list: ListNode) {
  if (list.getChildrenSize() > 0) return;
  const wrapper = list.getParent();
  if ($isListItemNode(wrapper) && isListWrapper(wrapper)) wrapper.remove();
  else list.remove();
}

function getTopLevelList(node: ListItemNode): LexicalNode | null {
  let current: LexicalNode | null = node;
  while (current && !$isRootNode(current.getParent())) current = current.getParent();
  return current;
}

function getActions(editor: LexicalEditor, key: NodeKey, sourceKeys?: NodeKey[]): typeof EMPTY_ACTIONS {
  return editor.getEditorState().read(() => {
    const keys = sourceKeys ?? $selectedBlockKeys(key);
    if (keys.length > 1) {
      const all = keys.map((selectedKey) => getActions(editor, selectedKey, [selectedKey]));
      return { up: all[0].up, down: all.at(-1)!.down,
        indent: all.every((actions) => actions.indent), outdent: all.every((actions) => actions.outdent) };
    }
    const node = $getNodeByKey(key);
    if (!node) return EMPTY_ACTIONS;
    if ($isListItemNode(node)) {
      const siblings = node.getParent() ? getVisibleListItems(node.getParent()!) : [];
      const index = siblings.findIndex((sibling) => sibling.is(node));
      const parentList = node.getParent();
      const parentItem = parentList?.getParent();
      return {
        up: index > 0,
        down: index >= 0 && index < siblings.length - 1,
        indent: index > 0 && !isListWrapper(siblings[index - 1]),
        outdent: $isListNode(parentList) && $isListItemNode(parentItem),
      };
    }
    const siblings = $getRoot().getChildren();
    const index = siblings.findIndex((sibling) => sibling.is(node));
    return { up: index > 0, down: index >= 0 && index < siblings.length - 1, indent: false, outdent: false };
  });
}

export function runMenuAction(editor: LexicalEditor, key: NodeKey, action: 'up' | 'down' | 'indent' | 'outdent' | 'delete' | 'duplicate', sourceKeys?: NodeKey[]) {
  editor.update(() => {
    const node = $getNodeByKey(key);
    if (!node) return;
    const keys = sourceKeys ?? $selectedBlockKeys(key);
    const selected = keys.map((selectedKey) => $getNodeByKey(selectedKey));
    if (!selected.length || selected.some((block) => !block?.isAttached())) return;
    if (action === 'duplicate') {
      const groups = new Map<NodeKey, LexicalNode[]>();
      for (const block of selected as LexicalNode[]) {
        const parent = block.getParent();
        if (!parent) continue;
        const group = groups.get(parent.getKey()) ?? [];
        group.push(block, ...($isListItemNode(block) ? getNestedWrappers(block) : []));
        groups.set(parent.getKey(), group);
      }
      let firstCopy: LexicalNode | null = null;
      for (const originals of groups.values()) {
        let after = originals.at(-1)!;
        for (const original of originals) {
          const copy = copyBlockTree(original);
          after.insertAfter(copy); after = copy;
          firstCopy ??= copy;
        }
      }
      if ($isElementNode(firstCopy)) firstCopy.selectStart();
      return;
    }
    if (action === 'delete') {
      for (const block of selected as LexicalNode[]) {
        if ($isListItemNode(block)) getNestedWrappers(block).forEach((wrapper) => wrapper.remove());
        block.remove();
      }
      return;
    }
    if (action === 'indent' || action === 'outdent') {
      const blocks = action === 'outdent' ? [...selected].reverse() : selected;
      for (const block of blocks) {
        if (!$isListItemNode(block)) continue;
        block.selectStart();
        editor.dispatchCommand(action === 'indent' ? INDENT_CONTENT_COMMAND : OUTDENT_CONTENT_COMMAND, undefined);
      }
      return;
    }

    const blocks = selected as LexicalNode[];
    const siblings = $movableBlocks().filter((block) => !blocks.some((source) => !source.is(block) && isLogicalAncestor(source, block)));
    const indexes = blocks.map((block) => siblings.findIndex((sibling) => sibling.is(block)));
    const target = action === 'up' ? siblings[Math.min(...indexes) - 1] : siblings[Math.max(...indexes) + 1];
    if (!target) return;
    $moveRichBlocks(editor, keys, target.getKey(), action === 'up' ? 'before' : 'after');
  }, { tag: 'rich-block-menu' });
}

function findScrollElement(root: HTMLElement) {
  let current: HTMLElement | null = root;
  while (current) {
    if (current.scrollHeight > current.clientHeight && ['auto', 'scroll'].includes(getComputedStyle(current).overflowY)) return current;
    current = current.parentElement;
  }
  return null;
}

function MenuButton({ className = '', disabled, icon, label, onClick, shortcut }: {
  className?: string;
  disabled: boolean;
  icon: ReactNode;
  label: string;
  onClick: () => void;
  shortcut?: string;
}) {
  return (
    <button className={className} disabled={disabled} onClick={onClick} role="menuitem" type="button" aria-keyshortcuts={shortcut} title={shortcut ? `${label} (${shortcut})` : undefined}>
      {icon}
      <span>{label}</span>
    </button>
  );
}

export function RichBlockMenuContents({ editor, blockKey, sourceKeys, disabled = false, onAction, onClose }: {
  editor: LexicalEditor; blockKey: NodeKey; sourceKeys: NodeKey[]; disabled?: boolean;
  onAction: (action: 'up' | 'down' | 'indent' | 'outdent' | 'delete' | 'duplicate') => void;
  onClose: () => void;
}) {
  const actions = disabled ? EMPTY_ACTIONS : getActions(editor, blockKey, sourceKeys);
  return <>
          <MenuButton disabled={!actions.up} icon={<ArrowUp size={15} />} label="Move up" onClick={() => onAction('up')} />
          <MenuButton disabled={!actions.down} icon={<ArrowDown size={15} />} label="Move down" onClick={() => onAction('down')} />
          <MenuButton disabled={!actions.indent} icon={<ArrowRight size={15} />} label="Indent" onClick={() => onAction('indent')} />
          <MenuButton disabled={!actions.outdent} icon={<ArrowLeft size={15} />} label="Outdent" onClick={() => onAction('outdent')} />
          <MenuButton disabled={disabled} icon={<Copy size={15} />} label="Duplicate block" onClick={() => onAction('duplicate')} shortcut="Control+D Meta+D" />
          <MenuButton className="danger" disabled={disabled} icon={<Trash2 size={15} />} label="Delete block" onClick={() => onAction('delete')} shortcut="Delete" />
          <div className="block-background-label">Background colour</div>
          <div className="block-background-options">
            {[null, ...BLOCK_BACKGROUNDS].map((color) => (
              <button
                key={color ?? 'default'}
                type="button"
                role="menuitemradio"
                aria-label={color ? `${color} background` : 'Default background'}
                aria-checked={editor.getEditorState().read(() => {
                  const node = $getNodeByKey(blockKey);
                  return Boolean(node && $getState(node, blockBackgroundState) === color);
                })}
                title={color ?? 'Default'}
                data-block-background={color ?? undefined}
                disabled={disabled}
                onClick={() => {
                  editor.update(() => {
                    for (const key of sourceKeys) {
                      const node = $getNodeByKey(key);
                      if (node?.isAttached()) $setState(node, blockBackgroundState, color);
                    }
                  });
                  onClose();
                }}
              >{color ? '' : '×'}</button>
            ))}
          </div>
  </>;
}

function copyBlockTree(node: LexicalNode): LexicalNode {
  const copy = $copyNode(node, true);
  if ($isElementNode(node) && $isElementNode(copy)) copy.append(...node.getChildren().map(copyBlockTree));
  return copy;
}

export function handleDuplicateShortcut(event: KeyboardEvent, editor: LexicalEditor) {
  if (event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'd') return false;
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return false;
  const node = $findMatchingParent(selection.anchor.getNode(), (candidate) =>
    $isListItemNode(candidate) && !isListWrapper(candidate)
    || !$isListNode(candidate) && $isRootNode(candidate.getParent()));
  if (!node) return false;
  event.preventDefault();
  if (!event.repeat) runMenuAction(editor, node.getKey(), 'duplicate');
  return true;
}

import { KEY_DOWN_COMMAND, COMMAND_PRIORITY_HIGH, type LexicalEditor } from 'lexical';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { addComposerChild$, createRootEditorSubscription$, Cell, realmPlugin, useCellValue } from '@mdxeditor/editor';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  handleDuplicateShortcut,
  RichBlockMenuContents,
  runMenuAction,
  canMove,
  findCandidateAtY,
  findCandidateForTarget,
  getCandidates,
  getPlacement,
  moveRichBlock,
  type Candidate,
  type Placement,
} from './richBlockDrag';

const LONG_PRESS_MS = 450;
const TAP_SLOP_PX = 10;
const NEST_INTENT_PX = 28;
const SCROLL_EDGE_PX = 52;
const SCROLL_STEP_PX = 10;

type Drop = { candidate: Candidate; placement: Placement } | null;
const disabled$ = Cell(false);

// Android feasibility adapter. It leaves ordinary touches alone until a deliberate
// long press succeeds, then uses the same Lexical movement operation as the web UI.
export const richBlockTouchDragPlugin = realmPlugin<{ disabled?: boolean }>({
  init(realm, params) {
    realm.pubIn({ [createRootEditorSubscription$]: (editor: LexicalEditor) => editor.registerCommand(KEY_DOWN_COMMAND,
      (event: KeyboardEvent) => editor.isEditable() && handleDuplicateShortcut(event, editor), COMMAND_PRIORITY_HIGH),
      [addComposerChild$]: RichBlockTouchDrag, [disabled$]: params?.disabled ?? false });
  },
  update(realm, params) {
    realm.pub(disabled$, params?.disabled ?? false);
  },
});

function RichBlockTouchDrag() {
  const [editor] = useLexicalComposerContext();
  const disabled = useCellValue(disabled$);
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuKey) return;
    if (disabled) { setMenuKey(null); return; }
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); setMenuKey(null); }
      if (event.key === 'Tab') {
        const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        event.preventDefault();
        buttons[(index + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length]?.focus();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuKey, disabled]);

  useEffect(() => editor.registerRootListener((nextRoot) => setRoot(nextRoot)), [editor]);

  useEffect(() => {
    if (!root) return;
    let start: { x: number; y: number; key: string } | null = null;
    let pointer: { x: number; y: number } | null = null;
    let active = false;
    let moved = false;
    let pressTimer: number | null = null;
    let scrollFrame: number | null = null;
    let sourceElement: HTMLElement | null = null;
    let drop: Drop = null;

    function clearPressTimer() {
      if (pressTimer !== null) window.clearTimeout(pressTimer);
      pressTimer = null;
    }

    function showDrop(next: Drop) {
      if (drop?.candidate.element === next?.candidate.element && drop?.placement === next?.placement) return;
      if (drop) drop.candidate.element.classList.remove(`rich-touch-drop-${drop.placement}`);
      drop = next;
      if (drop) drop.candidate.element.classList.add(`rich-touch-drop-${drop.placement}`);
    }

    function updateDrop() {
      if (!active || !start || !pointer) return;
      const candidate = findCandidateAtY(getCandidates(editor), pointer.y);
      if (!candidate || candidate.key === start.key) {
        showDrop(null);
        return;
      }
      // Nesting requires a distinct rightward gesture. Vertical movement gets
      // the much larger before/after zones that are useful on a small screen.
      const placement = candidate.listItem && pointer.x - start.x >= NEST_INTENT_PX
        ? 'nest'
        : getPlacement(candidate, pointer.y, false);
      showDrop(canMove(editor, start.key, candidate.key, placement) ? { candidate, placement } : null);
    }

    function scrollWhileDragging() {
      if (!active || !pointer) return;
      const scrollElement = findScrollElement(root!);
      if (scrollElement && moved) {
        const bounds = scrollElement.getBoundingClientRect();
        const previousScrollTop = scrollElement.scrollTop;
        if (pointer.y < bounds.top + SCROLL_EDGE_PX) scrollElement.scrollTop -= SCROLL_STEP_PX;
        else if (pointer.y > bounds.bottom - SCROLL_EDGE_PX) scrollElement.scrollTop += SCROLL_STEP_PX;
        if (scrollElement.scrollTop !== previousScrollTop) updateDrop();
      }
      scrollFrame = window.requestAnimationFrame(scrollWhileDragging);
    }

    function reset() {
      clearPressTimer();
      if (scrollFrame !== null) window.cancelAnimationFrame(scrollFrame);
      scrollFrame = null;
      showDrop(null);
      sourceElement?.classList.remove('rich-touch-drag-source');
      sourceElement = null;
      root!.classList.remove('rich-touch-drag-pending');
      root!.classList.remove('rich-touch-drag-active');
      start = null;
      pointer = null;
      active = false;
      moved = false;
    }

    function onTouchStart(event: TouchEvent) {
      // A focused contenteditable has a caret. Leave long press alone so
      // Android's normal text-selection handles can appear.
      if (disabled || (root!.getAttribute('contenteditable') === 'true' && root!.contains(document.activeElement))) return;
      if (event.touches.length !== 1) {
        reset();
        return;
      }
      const target = event.target;
      if (!(target instanceof Node)) return;
      const element = target instanceof Element ? target : target.parentElement;
      if (element?.closest('a, button, input, textarea, select, [role="button"], .rich-image-placeholder')) return;
      const nonEditable = element?.closest('[contenteditable="false"]');
      if (nonEditable && nonEditable !== root) return;
      const candidate = findCandidateForTarget(getCandidates(editor), target);
      if (!candidate) return;
      reset();
      const touch = event.touches[0];
      start = { x: touch.clientX, y: touch.clientY, key: candidate.key };
      pointer = { x: touch.clientX, y: touch.clientY };
      sourceElement = candidate.element;
      // Android WebView starts native text selection on a held editable line.
      // Suppress that only while this touch could become a block drag.
      root!.classList.add('rich-touch-drag-pending');
      pressTimer = window.setTimeout(() => {
        if (!start) return;
        active = true;
        sourceElement?.classList.add('rich-touch-drag-source');
        root!.classList.add('rich-touch-drag-active');
        window.getSelection()?.removeAllRanges();
        scrollFrame = window.requestAnimationFrame(scrollWhileDragging);
      }, LONG_PRESS_MS);
    }

    function onTouchMove(event: TouchEvent) {
      if (!start) return;
      if (event.touches.length !== 1) {
        reset();
        return;
      }
      const touch = event.touches[0];
      pointer = { x: touch.clientX, y: touch.clientY };
      if (!active) {
        if (Math.hypot(pointer.x - start.x, pointer.y - start.y) > TAP_SLOP_PX) reset();
        return;
      }
      event.preventDefault();
      if (Math.hypot(pointer.x - start.x, pointer.y - start.y) > TAP_SLOP_PX) moved = true;
      if (moved) updateDrop();
    }

    function onTouchEnd(event: TouchEvent) {
      if (!start) return;
      if (active) {
        event.preventDefault();
        updateDrop();
        const sourceKey = start.key;
        const destination = drop;
        const openMenu = !moved;
        reset();
        if (openMenu) { setMenuKey(sourceKey); return; }
        if (destination && canMove(editor, sourceKey, destination.candidate.key, destination.placement)) {
          moveRichBlock(editor, sourceKey, destination.candidate.key, destination.placement);
        }
      } else reset();
    }

    function onContextMenu(event: MouseEvent) {
      if (start) event.preventDefault();
    }

    function onSelectStart(event: Event) {
      if (start) event.preventDefault();
    }

    root.addEventListener('touchstart', onTouchStart, { passive: true });
    root.addEventListener('touchmove', onTouchMove, { passive: false });
    root.addEventListener('touchend', onTouchEnd, { passive: false });
    root.addEventListener('touchcancel', reset);
    root.addEventListener('contextmenu', onContextMenu);
    root.addEventListener('selectstart', onSelectStart);
    return () => {
      root.removeEventListener('touchstart', onTouchStart);
      root.removeEventListener('touchmove', onTouchMove);
      root.removeEventListener('touchend', onTouchEnd);
      root.removeEventListener('touchcancel', reset);
      root.removeEventListener('contextmenu', onContextMenu);
      root.removeEventListener('selectstart', onSelectStart);
      reset();
    };
  }, [disabled, editor, root]);

  return <>
    {menuKey && !disabled && createPortal(
      <div className="rich-touch-menu-backdrop" onClick={(event) => {
        if (event.target === event.currentTarget) setMenuKey(null);
      }}>
        <div ref={menuRef} role="dialog" aria-modal="true" aria-label="Block options" className="rich-touch-menu">
          <RichBlockMenuContents editor={editor} blockKey={menuKey} sourceKeys={[menuKey]}
            onClose={() => setMenuKey(null)} onAction={(action) => {
              runMenuAction(editor, menuKey, action, [menuKey]);
              setMenuKey(null);
            }} />
          <button type="button" onClick={() => setMenuKey(null)}>Cancel</button>
        </div>
      </div>, document.body)}
  </>;
}

function findScrollElement(root: HTMLElement) {
  let current: HTMLElement | null = root;
  while (current) {
    const style = getComputedStyle(current);
    if (current.scrollHeight > current.clientHeight && ['auto', 'scroll'].includes(style.overflowY)) return current;
    current = current.parentElement;
  }
  return null;
}

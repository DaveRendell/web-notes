// Android may dismiss its IME while WebView leaves contenteditable focused.
// Clearing both focus and the DOM selection hides the caret and re-enables
// long-press block dragging without changing the editor's Markdown.
export function dismissEditorCaret(shell: HTMLElement) {
  const active = document.activeElement;
  if (active instanceof HTMLElement && shell.contains(active)) active.blur();
  const selection = window.getSelection();
  if (selection?.anchorNode && shell.contains(selection.anchorNode)) selection.removeAllRanges();
}

export function captureTapCaret(root: HTMLElement, x: number, y: number): Range | null {
  const document = root.ownerDocument;
  const caret = document.caretPositionFromPoint?.(x, y);
  const range = caret ? document.createRange() : document.caretRangeFromPoint?.(x, y);
  if (caret && range) { range.setStart(caret.offsetNode, caret.offset); range.collapse(true); }
  return range && root.contains(range.startContainer) ? range.cloneRange() : null;
}

export function restoreTapCaret(root: HTMLElement, range: Range | null) {
  if (!range || !root.contains(range.startContainer)) return;
  root.focus({ preventScroll: true });
  const selection = root.ownerDocument.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

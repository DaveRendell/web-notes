import { afterEach, expect, it, vi } from 'vitest';
import { captureTapCaret, restoreTapCaret } from '../editorFocus';
afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });
it('captures the text boundary before focus moves the viewport', () => {
  const root = document.createElement('div');
  root.tabIndex = 0; root.textContent = 'Clicked text'; document.body.append(root);
  const hitTest = vi.fn(() => ({ offsetNode: root.firstChild!, offset: 4 }));
  Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: hitTest });
  const range = captureTapCaret(root, 25, 500);
  const focus = vi.spyOn(root, 'focus').mockImplementation(() => { hitTest.mockImplementation(() => ({ offsetNode: root.firstChild!, offset: 0 })); });
  restoreTapCaret(root, range);
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(hitTest).toHaveBeenCalledOnce();
  expect(document.getSelection()?.anchorOffset).toBe(4);
});
it('does not focus a stale range after changing notes', () => {
  const root = document.createElement('div'); root.textContent = 'Old';
  const range = document.createRange(); range.setStart(root.firstChild!, 1);
  const replacement = document.createElement('div');
  const focus = vi.spyOn(replacement, 'focus');
  restoreTapCaret(replacement, range);
  expect(focus).not.toHaveBeenCalled();
});

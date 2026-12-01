import { expect, test } from '@playwright/test';
import { captureTapCaret, restoreTapCaret } from '../../android/editorFocus';

test('captures a dormant mobile editor caret before focus scrolls the page', async ({ page }) => {
  await page.setContent('<div id="editor" tabindex="0" contenteditable="false" style="user-select:none"><p style="height:1500px">Earlier text</p><p id="target">Tapped text here</p></div>');
  const result = await page.evaluate(({ capture, restore }) => {
    const captureCaret = new Function(`return (${capture})`)() as typeof captureTapCaret;
    const restoreCaret = new Function(`return (${restore})`)() as typeof restoreTapCaret;
    const root = document.getElementById('editor')!;
    const target = document.getElementById('target')!;
    target.scrollIntoView();
    const bounds = target.getBoundingClientRect();
    const range = captureCaret(root, bounds.left + 20, bounds.top + 8);
    root.contentEditable = 'true';
    root.style.userSelect = 'text';
    root.addEventListener('focus', () => window.scrollTo(0, 0));
    restoreCaret(root, range);
    return document.getSelection()?.anchorNode?.textContent;
  }, { capture: captureTapCaret.toString(), restore: restoreTapCaret.toString() });
  expect(result).toBe('Tapped text here');
});

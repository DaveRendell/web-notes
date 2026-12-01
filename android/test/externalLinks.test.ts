import { afterEach, expect, it, vi } from 'vitest';
import { interceptExternalLinks } from '../externalLinks';
afterEach(() => document.body.replaceChildren());
it('opens HTTP(S) links through the native browser bridge, leaving internal links alone', async () => {
  const open = vi.fn().mockResolvedValue(undefined);
  const remove = interceptExternalLinks(document, open, vi.fn());
  document.body.innerHTML = '<a href="https://example.com"><span>Web</span></a><a href="web-notes-wikilink:Note">Note</a>';
  const web = new MouseEvent('click', { bubbles: true, cancelable: true });
  document.querySelector('span')!.dispatchEvent(web);
  expect(web.defaultPrevented).toBe(true);
  expect(open).toHaveBeenCalledWith('https://example.com');
  document.querySelectorAll('a')[1].addEventListener('click', event => event.preventDefault());
  document.querySelectorAll('a')[1].click();
  expect(open).toHaveBeenCalledOnce();
  remove();
});
it('reports browser-opening failures instead of navigating the editor', async () => {
  const failure = new Error('No browser');
  const onError = vi.fn();
  const remove = interceptExternalLinks(document, async () => { throw failure; }, onError);
  document.body.innerHTML = '<a href="http://example.com">Web</a>';
  document.querySelector('a')!.click();
  await Promise.resolve();
  expect(onError).toHaveBeenCalledWith(failure);
  remove();
});

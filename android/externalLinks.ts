/** Keep ordinary note links out of the editor's WebView, including popup links. */
export function interceptExternalLinks(document: Document, open: (url: string) => Promise<void>, onError: (error: unknown) => void) {
  const onClick = (event: MouseEvent) => {
    const target = event.target;
    const link = target instanceof Element ? target.closest('a[href]') : null;
    const href = link?.getAttribute('href');
    if (!href || !/^https?:\/\//i.test(href)) return;
    event.preventDefault();
    event.stopPropagation();
    void open(href).catch(onError);
  };
  document.addEventListener('click', onClick, true);
  return () => document.removeEventListener('click', onClick, true);
}

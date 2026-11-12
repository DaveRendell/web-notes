import { MDXEditor, addComposerChild$, realmPlugin, type MDXEditorMethods } from '@mdxeditor/editor';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { $getRoot, type LexicalEditor } from 'lexical';
import { createRef, useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { richSelectionToolbarPlugin } from './richSelectionToolbar';
let editor: LexicalEditor;
function Capture() { const [value] = useLexicalComposerContext(); useEffect(() => { editor = value; }, [value]); return null; }
const capture = realmPlugin({ init(realm) { realm.pub(addComposerChild$, Capture); } });
afterEach(cleanup);
it('formats selected text and hides the controls when leaving editing', async () => {
  const ref = createRef<MDXEditorMethods>();
  render(<MDXEditor ref={ref} markdown="Words here" plugins={[richSelectionToolbarPlugin(), capture()]} />);
  expect(screen.queryByRole('toolbar')).toBeNull();
  await act(async () => editor.update(() => $getRoot().getAllTextNodes()[0].select(0, 5)));
  fireEvent.click(await screen.findByRole('button', { name: 'Bold' }));
  await waitFor(() => expect(ref.current?.getMarkdown()).toBe('**Words** here'));
  fireEvent.click(screen.getByRole('button', { name: 'Italic' }));
  await waitFor(() => expect(ref.current?.getMarkdown()).toContain('***Words***'));
  act(() => editor.setEditable(false));
  expect(screen.queryByRole('toolbar')).toBeNull();
});

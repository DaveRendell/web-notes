import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { addComposerChild$, realmPlugin } from '@mdxeditor/editor';
import { $getSelection, $isRangeSelection, $setSelection, FORMAT_TEXT_COMMAND, type RangeSelection } from 'lexical';
import { Bold, Italic } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

/** Mobile formatting controls complement the native selection/copy/paste menu. */
export const richSelectionToolbarPlugin = realmPlugin({
  init(realm) { realm.pub(addComposerChild$, RichSelectionToolbar); },
});

function RichSelectionToolbar() {
  const [editor] = useLexicalComposerContext();
  const selectionRef = useRef<RangeSelection | null>(null);
  const [formats, setFormats] = useState<{ bold: boolean; italic: boolean } | null>(null);
  useEffect(() => {
    const hide = () => { selectionRef.current = null; setFormats(null); };
    const unregisterUpdate = editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const selection = $getSelection();
        if (!editor.isEditable() || !$isRangeSelection(selection) || selection.isCollapsed() || !selection.getTextContent()) { hide(); return; }
        selectionRef.current = selection.clone();
        setFormats({ bold: selection.hasFormat('bold'), italic: selection.hasFormat('italic') });
      });
    });
    const unregisterEditable = editor.registerEditableListener((editable) => { if (!editable) hide(); });
    return () => { unregisterUpdate(); unregisterEditable(); };
  }, [editor]);
  if (!formats) return null;
  return <div className="rich-selection-toolbar" role="toolbar" aria-label="Selected text formatting"
    onPointerDown={(event) => event.preventDefault()}>
    {(['bold', 'italic'] as const).map((format) => <button key={format} type="button"
      aria-label={format === 'bold' ? 'Bold' : 'Italic'} aria-pressed={formats[format]}
      onClick={() => {
        const selection = selectionRef.current;
        if (!selection || !editor.isEditable()) return;
        editor.update(() => {
          $setSelection(selection.clone());
          editor.dispatchCommand(FORMAT_TEXT_COMMAND, format);
        });
      }}>{format === 'bold' ? <Bold size={20} /> : <Italic size={20} />}</button>)}
  </div>;
}

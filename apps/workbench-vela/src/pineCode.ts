import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';

// Styling only. Type checking and diagnostics belong to the optional compiler.
const pine = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match('//')) { stream.skipToEnd(); return 'comment'; }
    if (stream.match(/^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/)) return 'string';
    if (stream.match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/)) return 'number';
    if (stream.match(/^(?:var|varip|if|else|for|in|while|break|continue|switch|and|or|not|true|false|na|int|float|string|bool|color|type|import|export|method)\b/)) return 'keyword';
    if (stream.match(/^(?:open|high|low|close|volume|time|bar_index|barstate|syminfo|strategy|ta|input|math|request)\b/)) return 'variableName.special';
    if (stream.match(/^[a-zA-Z_]\w*/)) return stream.match(/^\s*\(/, false) ? 'variableName.function' : 'variableName';
    stream.next();
    return null;
  },
});

const colors = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--janus-accent)' },
  { tag: tags.function(tags.variableName), color: 'var(--janus-owner)' },
  { tag: tags.special(tags.variableName), color: 'var(--janus-loss)' },
  { tag: tags.number, color: 'var(--janus-warn)' },
  { tag: tags.string, color: 'var(--janus-live)' },
  { tag: tags.comment, color: 'var(--janus-muted)', fontStyle: 'italic' },
]);

export function mountCode(host: HTMLElement, source: string, change: (s: string) => void, save: () => void, run: () => void) {
  const view = new EditorView({
    parent: host, doc: source,
    extensions: [
      lineNumbers(), history(), bracketMatching(), highlightActiveLine(), pine, syntaxHighlighting(colors),
      EditorView.contentAttributes.of({ 'aria-label': 'Pine Script 源码', spellcheck: 'false' }),
      EditorView.updateListener.of(update => { if (update.docChanged) change(update.state.doc.toString()); }),
      EditorState.tabSize.of(4),
      keymap.of([
        { key: 'Mod-Enter', run: () => { run(); return true; } },
        { key: 'Mod-s', run: () => { save(); return true; } },
        ...defaultKeymap, ...historyKeymap, indentWithTab,
      ]),
    ],
  });
  return {
    focus() { view.requestMeasure(); view.focus(); },
    set(text: string) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 }, scrollIntoView: true });
      view.focus();
    },
    goTo(line: number) {
      if (line <= 0 || line > view.state.doc.lines) return;
      const { from, to } = view.state.doc.line(line);
      view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
      view.focus();
    },
    destroy() { view.destroy(); },
  };
}

// CodeMirror owns highlighting, inline deleted chunks and viewport virtualization.
// No editor commands are registered on the proposal itself.
export async function mountDiff(host: HTMLElement, original: string, proposed: string) {
  const { unifiedMergeView } = await import('@codemirror/merge');
  const view = new EditorView({
    parent: host, doc: proposed,
    extensions: [
      lineNumbers(), pine, syntaxHighlighting(colors),
      EditorState.readOnly.of(true), EditorView.editable.of(false),
      EditorView.contentAttributes.of({ 'aria-label': '脚本改动预览', tabindex: '0' }),
      unifiedMergeView({ original, mergeControls: false, diffConfig: { scanLimit: 500, timeout: 150 } }),
    ],
  });
  return () => view.destroy();
}

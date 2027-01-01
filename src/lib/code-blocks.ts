import type { Text } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import type { parser } from '@lezer/markdown';
import { codeLabel } from './code-languages';
import { native } from './storage';

export const codeTokens = [
  { tag: [tags.keyword, tags.modifier, tags.controlKeyword, tags.operatorKeyword], class: 'cm-syntax-keyword' },
  { tag: [tags.string, tags.regexp, tags.character, tags.special(tags.string)], class: 'cm-syntax-string' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.name)], class: 'cm-syntax-value' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.standard(tags.variableName), tags.tagName], class: 'cm-syntax-function' },
  { tag: [tags.definition(tags.variableName), tags.attributeName, tags.propertyName, tags.className, tags.typeName], class: 'cm-syntax-name' },
  { tag: [tags.operator, tags.special(tags.brace)], class: 'cm-syntax-operator' },
  { tag: tags.comment, class: 'cm-syntax-comment' },
];

type Tree = ReturnType<typeof parser.parse>;
type Block = {
  first: number; last: number; fenced: boolean; closed: boolean;
  label: string; infoFrom: number; infoTo: number; node: Tree['topNode'];
};

// Reuse the document's Markdown tree. Inner parsers may still be loading, or
// the fence may still be open. Neither should affect the editable boundaries.
export function codeLines(doc: Text, tree: Tree) {
  const lines = new Map<number, Block>();
  tree.iterate({ enter(ref) {
    const fenced = ref.name === 'FencedCode';
    if (!fenced && ref.name !== 'CodeBlock') return;
    const node = ref.node, info = node.getChild('CodeInfo');
    const first = doc.lineAt(ref.from).number, last = doc.lineAt(ref.to).number;
    const name = info ? doc.sliceString(info.from, info.to).split(/\s/, 1)[0] : '';
    const infoFrom = info?.from ?? doc.line(first).to;
    const block = {
      node, first, last, fenced, closed: node.getChildren('CodeMark').length === 2,
      label: codeLabel(name), infoFrom, infoTo: infoFrom + name.length,
    };
    for (let number = first; number <= last; number++) lines.set(number, block);
    return false;
  } });
  return lines;
}

const paths = {
  terminal: 'M4 5.5 10.5 12 4 18.5M12 18.5h8',
  code: 'm7 6-5 6 5 6m10-12 5 6-5 6M14 3l-4 18',
  copy: 'M9 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM4 16a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
  done: 'm4 12 5 5L20 6',
};
function icon(name: keyof typeof paths) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.classList.add('cm-icon-' + name);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}

class LanguageLabel extends WidgetType {
  constructor(readonly label: string, readonly infoFrom: number, readonly infoTo: number) { super(); }
  eq(other: LanguageLabel) {
    return other.label === this.label && other.infoFrom === this.infoFrom && other.infoTo === this.infoTo;
  }
  toDOM(view: EditorView) {
    const { label, infoFrom, infoTo } = this;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cm-language-label';
    button.disabled = view.state.readOnly;
    button.title = '言語名を編集';
    button.setAttribute('aria-label', label + ' の言語名を編集');
    const name = document.createElement('span');
    name.textContent = label;
    button.append(icon(/^(zsh|bash|ksh|shell|powershell)$/i.test(label) ? 'terminal' : 'code'), name);
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => {
      view.dispatch({ selection: { anchor: infoFrom, head: infoTo }, userEvent: 'select.pointer' });
      view.focus();
    };
    return button;
  }
}

export class CopyCode extends WidgetType {
  constructor(readonly lookup: (view: EditorView, position: number) => Block | undefined,
    readonly onError: (message: string) => void) { super(); }
  toDOM(view: EditorView) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'cm-copy-code';
    const feedback = (done: boolean) => {
      button.replaceChildren(icon(done ? 'done' : 'copy'));
      button.title = done ? 'コピーしました' : 'コードをコピー';
      button.setAttribute('aria-label', button.title);
      button.classList.toggle('is-copied', done);
    };
    feedback(false);
    button.onmousedown = event => event.preventDefault();
    button.onclick = async () => {
      // Reuse the header across edits, but always copy from the current document.
      const block = this.lookup(view, view.posAtDOM(button));
      if (!block) return;
      const text = block.node.getChildren('CodeText')
        .map(range => view.state.doc.sliceString(range.from, range.to)).join('');
      try {
        if (native) await (await import('@tauri-apps/plugin-clipboard-manager')).writeText(text);
        else await navigator.clipboard.writeText(text);
        if (!button.isConnected) return;
        feedback(true);
        clearTimeout(timer); timer = setTimeout(() => feedback(false), 1600);
      } catch { this.onError('コピーできませんでした。コードを選択してコピーしてください。'); }
    };
    return button;
  }
}

type Item = { from: number; to: number; decoration: Decoration };
export function decorateCodeLine(block: Block, line: ReturnType<Text['line']>, active: boolean,
  copyButton: Decoration, decorations: Item[]) {
  const { number, from, to } = line;
  const first = number === block.first, last = number === block.last;
  const header = first && block.fenced, footer = last && block.closed;
  const classes = ['cm-code-line'];
  if (first) classes.push('cm-code-first');
  if (last) classes.push('cm-code-last');
  if (header) classes.push('cm-code-header');
  else if (footer) classes.push('cm-code-footer');
  else {
    classes.push('cm-code-body');
    if (number === block.first + Number(block.fenced)) classes.push('cm-code-start');
  }
  decorations.push({ from, to: from, decoration: Decoration.line({ class: classes.join(' '), attributes: header ? { 'data-language': block.label } : {} }) });
  if (header) {
    if (!active) decorations.push({ from: block.node.from, to, decoration: Decoration.replace({ widget: new LanguageLabel(block.label, block.infoFrom, block.infoTo) }) });
    decorations.push({ from: to, to, decoration: copyButton });
  } else if (footer && !active) {
    decorations.push({ from: block.node.lastChild!.from, to, decoration: Decoration.replace({}) });
  }
}

import { StateField, type EditorState, type Text } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import { parser, Table } from '@lezer/markdown';
import { isExternalUrl, type Reference } from './transformer';

const tableParser = parser.configure(Table);
type MarkdownNode = ReturnType<typeof parser.parse>['topNode'];

function findTables(state: EditorState) {
  const source = state.doc.toString();
  const tables: MarkdownNode[] = [];
  if (source.includes('|')) tableParser.parse(source).iterate({ enter(node) {
    if (node.name === 'Table') { tables.push(node.node); return false; }
  } });
  return tables;
}

export const markdownTables = StateField.define<MarkdownNode[]>({
  create: findTables,
  update: (tables, tr) => tr.docChanged ? findTables(tr.state) : tables,
});

// Lezer emits delimiters even for empty cells. Keep their source positions so
// later columns stay aligned and a click can place the caret in an empty cell.
function rowCells(row: MarkdownNode) {
  const cells: { start: number; content: MarkdownNode | null }[] = [];
  let start = row.from, content: MarkdownNode | null = null;
  for (let child = row.firstChild; child; child = child.nextSibling) {
    if (child.name === 'TableCell') content = child;
    if (child.name === 'TableDelimiter') {
      if (content || child.prevSibling) cells.push({ start, content });
      start = child.to;
      content = null;
    }
  }
  if (content) cells.push({ start, content });
  return cells;
}

export class TableWidget extends WidgetType {
  constructor(
    private table: MarkdownNode, private doc: Text, private caption: string,
    private references: ReadonlyMap<number, Reference>, private onReference: (ref: Reference) => void,
  ) { super(); }

  eq(other: TableWidget) { return this.table === other.table; }

  private referenceButton(ref: Reference) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = ref.kind === 'url' ? 'cm-scrapbox-link' : 'cm-hashtag';
    button.textContent = ref.label ?? ref.value;
    button.addEventListener('click', event => { event.stopPropagation(); this.onReference(ref); });
    return button;
  }

  private renderCell(parent: HTMLElement, node: MarkdownNode) {
    const text = this.doc.sliceString(node.from, node.to);
    const ref = this.references.get(node.from);
    if (node.name === 'Link' && ref?.to === node.to) { parent.append(this.referenceButton(ref)); return; }
    if (node.name === 'Link' && node.getChild('URL')) {
      const url = node.getChild('URL')!;
      const marks = node.getChildren('LinkMark');
      const label = this.doc.sliceString(marks[0].to, marks[1].from);
      const value = this.doc.sliceString(url.from, url.to).replace(/^<|>$/g, '');
      if (isExternalUrl(value)) parent.append(this.referenceButton({ kind: 'url', value, label, from: node.from, to: node.to }));
      else parent.append(label);
      return;
    }
    if (node.name === 'Escape') { parent.append(text.slice(1)); return; }
    if (node.name === 'InlineCode') {
      const code = document.createElement('code');
      code.textContent = this.doc.sliceString(node.firstChild!.to, node.lastChild!.from).replaceAll('\\|', '|');
      parent.append(code); return;
    }
    if (node.name === 'EmphasisMark') return;
    if (!node.firstChild) { parent.append(text); return; }
    if (node.name === 'Emphasis' || node.name === 'StrongEmphasis') {
      const element = document.createElement(node.name === 'Emphasis' ? 'em' : 'strong');
      parent.append(element); parent = element;
    }
    let at = node.from;
    for (let child: MarkdownNode | null = node.firstChild; child; child = child.nextSibling) {
      parent.append(this.doc.sliceString(at, child.from));
      this.renderCell(parent, child);
      at = child.to;
    }
    parent.append(this.doc.sliceString(at, node.to));
  }

  toDOM(view: EditorView) {
    const container = document.createElement('div');
    container.className = 'cm-table-preview';
    const table = document.createElement('table');
    if (this.caption) table.setAttribute('aria-label', this.caption);
    const head = table.createTHead(), body = table.createTBody();
    const delimiter = this.table.getChild('TableDelimiter')!;
    const columns = this.doc.sliceString(delimiter.from, delimiter.to).trim().replace(/^\||\|$/g, '').split('|');
    for (let row = this.table.firstChild; row; row = row.nextSibling) {
      const header = row.name === 'TableHeader';
      if (!header && row.name !== 'TableRow') continue;
      const tr = (header ? head : body).insertRow();
      const cells = rowCells(row);
      for (const [index, spec] of columns.entries()) {
        const cell = document.createElement(header ? 'th' : 'td');
        const source = cells[index];
        if (header) cell.setAttribute('scope', 'col');
        cell.dataset.source = String(source?.content?.from ?? source?.start ?? row.to);
        const alignment = spec.trim();
        if (alignment.endsWith(':')) cell.style.textAlign = alignment.startsWith(':') ? 'center' : 'right';
        if (source?.content) this.renderCell(cell, source.content);
        tr.append(cell);
      }
    }
    container.append(table);
    if (!view.state.readOnly) {
      const edit = (position: number) => {
        view.dispatch({ selection: { anchor: position }, scrollIntoView: true, userEvent: 'select' });
        view.focus();
      };
      container.tabIndex = 0;
      container.addEventListener('keydown', event => {
        if (event.target === container && event.key === 'Enter') { event.preventDefault(); edit(this.table.from); }
      });
      container.addEventListener('mousedown', event => { if (event.button === 0) event.preventDefault(); });
      container.addEventListener('click', event => {
        const cell = event.target instanceof Element && event.target.closest<HTMLElement>('[data-source]');
        if (cell) edit(Number(cell.dataset.source));
      });
    }
    return container;
  }
  ignoreEvent() { return true; }
}

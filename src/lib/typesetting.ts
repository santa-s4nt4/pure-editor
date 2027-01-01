import { Prec, type EditorState, type Range } from '@codemirror/state';
import { Decoration, ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';
import { CharClass, LanguageClass } from '../vendor/palt-typesetting/util-text-classes';
import { middleDotsRegex } from '../vendor/palt-typesetting/util-regex';
import type { TextRange } from './transformer';

interface Run extends TextRange { className: string }
const words = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('ja', { granularity: 'word' }) : null;

// Use Palt's character classes on plain text. Rendering its HTML into a
// contenteditable would replace CodeMirror's DOM and disturb IME and selection.
function gap(left: Intl.SegmentData, right: Intl.SegmentData) {
  const a = left.segment, b = right.segment;
  if (/\s/.test(a) || /\s/.test(b)) return '';
  if (left.isWordLike && right.isWordLike) {
    return LanguageClass.shouldAddThinSpace(a, b) ? 'palt-gap' : '';
  }
  if (!CharClass.shouldAddThinSpace(a, b)) return '';
  return middleDotsRegex.test(a) || middleDotsRegex.test(b) ? 'palt-half-gap' : 'palt-gap';
}

/** Sparse, non-overlapping marks in the same UTF-16 coordinates as Markdown. */
export function typesetRuns(text: string): Run[] {
  if (!words || (!LanguageClass.isJapanese(text) && !CharClass.shouldNotBreak(text))) return [];
  const runs: Run[] = [];
  let previous: Intl.SegmentData | undefined;
  function add(current: Intl.SegmentData, next?: Intl.SegmentData) {
    const { index: from, segment } = current;
    const to = from + segment.length;
    const spacing = next ? gap(current, next) : '';
    const style = CharClass.shouldNotBreak(segment) ? 'palt-joined'
      : current.isWordLike && LanguageClass.isLatin(segment) && !LanguageClass.isJapanese(segment) ? 'palt-latin' : '';
    if (!spacing && !style) return;
    const last = runs.at(-1);
    if (style === 'palt-joined' && last?.className === style && last.to === from) {
      last.to = to;
      if (spacing) last.className += ' ' + spacing;
    } else {
      runs.push({ from, to, className: style && spacing ? style + ' ' + spacing : style || spacing });
    }
  }
  for (const word of words.segment(text)) {
    if (previous) add(previous, word);
    previous = word;
  }
  if (previous) add(previous);
  return runs;
}

interface Snapshot {
  text: string;
  excluded: readonly TextRange[];
  references: readonly TextRange[];
}

// Both lists from the Markdown analysis are sorted. Only visit the portion
// intersecting this viewport, including blocks which started above it.
function intersecting(ranges: readonly TextRange[], visible: TextRange) {
  let lo = 0, hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid].to <= visible.from) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < ranges.length && ranges[end].from < visible.to) end++;
  return ranges.slice(lo, end);
}

type Cache = Map<string, Run[]>;
export function typesetViewport(snapshot: Snapshot, visible: readonly TextRange[], previous?: Cache) {
  const cache: Cache = new Map();
  const marks: Range<Decoration>[] = [];
  function add(from: number, to: number) {
    for (const line of snapshot.text.slice(from, to).matchAll(/[^\n]+/g)) {
      const text = line[0], base = from + line.index!;
      const runs = cache.get(text) ?? previous?.get(text) ?? typesetRuns(text);
      cache.set(text, runs);
      for (const run of runs) {
        marks.push(Decoration.mark({ class: run.className }).range(base + run.from, base + run.to));
      }
    }
  }
  for (const range of visible) {
    let cursor = range.from;
    const skip = intersecting(snapshot.excluded, range).concat(intersecting(snapshot.references, range));
    for (const { from, to } of skip.sort((a, b) => a.from - b.from)) {
      if (cursor < from) add(cursor, from);
      cursor = Math.max(cursor, to);
    }
    if (cursor < range.to) add(cursor, range.to);
  }
  return { cache, decorations: Decoration.set(marks) };
}

export function japaneseTypesetting(snapshot: (state: EditorState) => Snapshot) {
  // Innermost marks keep a heading or completed task a single DOM target.
  return Prec.highest(ViewPlugin.fromClass(class {
    result: ReturnType<typeof typesetViewport>;
    constructor(view: EditorView) {
      this.result = typesetViewport(snapshot(view.state), view.visibleRanges);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.result = typesetViewport(snapshot(update.state), update.view.visibleRanges, this.result.cache);
      }
    }
  }, { decorations: plugin => plugin.result.decorations }));
}

import { describe, expect, it } from 'vitest';
import { typesetRuns, typesetViewport } from '../src/lib/typesetting';
import { protectedRanges, scanReferences } from '../src/lib/transformer';

function gaps(text: string, kind = 'palt-gap') {
  return typesetRuns(text).filter(run => run.className.split(' ').includes(kind)).map(run => run.to);
}

describe('Palt の和欧混植', () => {
  it('英文と数字の両側にアキを作り、入力済みの空白は重ねない', () => {
    expect(gaps('和Web文')).toEqual([1, 4]);
    expect(gaps('第12回')).toEqual([1, 3]);
    expect(gaps('和 Web　文')).toEqual([]);
    expect(gaps('和\tWeb\n文')).toEqual([]);
    expect(typesetRuns('   12. hello world')).toEqual([]);
  });

  it('中点の両側は半分、括弧は外側、連続する句読点の間には入れない', () => {
    expect(gaps('朝・夜', 'palt-half-gap')).toEqual([1, 2]);
    expect(gaps('朝「夜」昼')).toEqual([1, 4]);
    expect(gaps('朝、昼。夜。')).toEqual([2, 4]);
    expect(gaps('「話。」次')).toEqual([4]);
    const text = '文……末';
    const joined = typesetRuns(text).find(run => run.className === 'palt-joined');
    expect(joined && text.slice(joined.from, joined.to)).toBe('……');
  });

  it('絵文字や結合文字を分割せず元の文字列の範囲で装飾する', () => {
    const text = '🧑🏽‍💻「日本語とCafe\u0301の本」𠮷野';
    const boundaries = new Set([...new Intl.Segmenter('ja').segment(text)].map(part => part.index));
    boundaries.add(text.length);
    const runs = typesetRuns(text);
    expect(runs.some(run => text.slice(run.from, run.to) === 'Cafe\u0301')).toBe(true);
    let cursor = 0;
    for (const { from, to } of runs) {
      expect(from).toBeGreaterThanOrEqual(cursor);
      expect(to).toBeGreaterThan(from);
      expect(boundaries.has(from) && boundaries.has(to)).toBe(true);
      cursor = to;
    }
  });

  it('表示範囲からはみ出すコード、インラインコード、画像、タグ、リンクには装飾しない', () => {
    const text = [
      '前Front', '~~~zsh', '和Shell文', '~~~', '和Web文 `和Code文` [和Tag文] [https://example.org 和Link文]',
      '![和Image文](assets/a.webp)', '後End',
    ].join('\n');
    const snapshot = { text, excluded: protectedRanges(text, false), references: scanReferences(text) };
    const visible = [{ from: text.indexOf('和Shell'), to: text.indexOf('後End') }];
    const result = typesetViewport(snapshot, visible);
    const marked: string[] = [];
    result.decorations.between(0, text.length, (from, to) => { marked.push(text.slice(from, to)); });
    expect(marked).toEqual(['和', 'Web']);
    const next = typesetViewport(snapshot, [{ from: text.indexOf('和Web'), to: text.length }], result.cache);
    expect(next.cache.get('和Web文 ')).toBe(result.cache.get('和Web文 '));
    expect(next.cache.has('後End')).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { diskImagePaths } from '../src/lib/image-paths';
import { mediaLine } from '../src/lib/media';
import { firstPreviewMedia, localImagePath, mapImagePaths, noteTitle } from '../src/lib/transformer';

describe('記事の見出しとメディア', () => {
  it('コードを除いた最初の H1 をタイトルにする', () => {
    expect(noteTitle('```\n# code\n```\n\n# 記事の題名\n# 次の見出し', 'fallback')).toBe('記事の題名');
    expect(noteTitle('# \n\n本文', '無題')).toBe('無題');
    expect(noteTitle('## 小見出し\n本文', 'fallback')).toBe('fallback');
  });
  it('動画 URL とリンク、ネストした箇条書きの動画を認識する', () => {
    expect(mediaLine('- [https://youtu.be/M7lc1UVf-VE]')?.video?.title).toBe('YouTube 動画');
    expect(mediaLine('  - https://vimeo.com/123456')?.video?.title).toBe('Vimeo 動画');
    expect(mediaLine('[動画](https://vimeo.com/123456)')?.video?.title).toBe('Vimeo 動画');
    expect(mediaLine('普通の文章 https://vimeo.com/123456')).toBeNull();
  });
});
describe('別々の Markdown・画像フォルダ', () => {
  it('画像の相対パスを通常の Markdown として書き出し、共通キーに戻す', () => {
    const text = '![](assets/img.webp)';
    const disk = diskImagePaths(text, 'note.md', '/Notes', '/Pictures/pure', true);
    expect(disk).toBe('![](../Pictures/pure/img.webp)');
    expect(diskImagePaths(disk, 'note.md', '/Notes', '/Pictures/pure', false)).toBe(text);
  });
  it('階層と空白を含む保存先、コード内の記法を扱う', () => {
    const text = '![](assets/img.webp)\n`![](assets/img.webp)`';
    const disk = diskImagePaths(text, 'folder/note.md', '/Notes', '/My Pictures', true);
    expect(disk).toBe('![](../../My%20Pictures/img.webp)\n`![](assets/img.webp)`');
    expect(diskImagePaths(disk, 'folder/note.md', '/Notes', '/My Pictures', false)).toBe(text);
  });
});

describe('記事とタイトルプレビューの画像パス', () => {
  const convert = (text: string, writing: boolean) => diskImagePaths(text, 'sub/note.md', '/Notes', '/Notes/assets', writing);

  it.each([
    ['photo%20one.webp', 'photo one.webp'],
    ['photo%2520one.webp', 'photo%20one.webp'],
    ['photo%252Fone.webp', 'photo%2Fone.webp'],
    ['%E7%B5%B5%20%281%29%23.webp', '絵 (1)#.webp'],
    ['100%25.webp', '100%.webp'],
    ['100%25%20%25E7.webp', '100% %E7.webp'],
  ])('保存された %s を一度だけデコードし、再保存しても同じファイルを参照する', (encoded, name) => {
    const disk = '- ![作品](../assets/' + encoded + ' "説明文")';
    const editor = convert(disk, false);
    const path = 'assets/' + name;
    expect(mediaLine(editor)).toEqual({ prefix: '- ', image: { path, alt: '作品' } });
    expect(firstPreviewMedia('記事内の文章 ' + editor)).toEqual({ provider: 'local', path });
    const referenced: (string | null)[] = [];
    mapImagePaths(editor, raw => { referenced.push(localImagePath(raw)); return raw; });
    expect(referenced).toEqual([path]);
    expect(convert(editor, true)).toBe(disk);
  });

  it.each([
    ['![絵](<./assets/a b.webp> "青い 空")', '"青い 空"'],
    ["![絵](assets/a%20b.webp '青い 空')", "'青い 空'"],
    ['![絵](assets/a b.webp (青い 空))', '(青い 空)'],
    ['![絵](assets/a%20b.webp "青い \\"空\\"")', '"青い \\"空\\""'],
  ])('空白とキャプションを含む画像を扱う %s', (text, title) => {
    expect(mediaLine(text)?.image).toEqual({ path: 'assets/a b.webp', alt: '絵' });
    expect(firstPreviewMedia(text)).toEqual({ provider: 'local', path: 'assets/a b.webp' });
    expect(convert(text, true)).toBe('![絵](../assets/a%20b.webp ' + title + ')');
    expect(mediaLine(text + ' 続き')).toBeNull();
  });

  it('入力した % とファイル名の括弧、エスケープした代替テキストを保持する', () => {
    const text = '![写真\\]](assets/100% (1).webp)';
    const disk = convert(text, true);
    expect(disk).toBe('![写真\\]](../assets/100%25%20%281%29.webp)');
    expect(mediaLine(convert(disk, false))?.image).toEqual({ path: 'assets/100% (1).webp', alt: '写真]' });
  });

  it.each([
    '../other.webp', 'assets/../other.webp', 'assets/sub/image.webp', 'assets/.hidden.webp',
    'assets/sub/../other.webp', 'assets/../assets/other.webp', '../../Notes/assets/other.webp',
    'assets/%2e%2e%2fother.webp', 'assets/x%5Cother.webp', 'assets/x%00.webp', 'assets/a%3Ab.webp',
    'assets/%2e%2e/assets/other.webp', 'assets%2Fother.webp', 'assets/invalid)%20tail.webp',
  ])('不正なパスを画像として開かず次の画像を使う %s', destination => {
    const text = '![](' + destination + ')';
    expect(mediaLine(text)).toBeNull();
    expect(firstPreviewMedia(text + '\n![](assets/valid.webp)')).toEqual({ provider: 'local', path: 'assets/valid.webp' });
    expect(convert(text, true)).toBe(text);
    expect(diskImagePaths(text, 'note.md', '/Notes', '/Notes/assets', false)).toBe(text);
  });
});

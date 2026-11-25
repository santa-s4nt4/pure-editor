import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import sharp from 'sharp';
import { articleOutline } from '../src/lib/outline';
import { extractTags } from '../src/lib/transformer';

test('Scrapbox の単独行の強調は見出しにし、文中の強調とコードは保持する', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pure-scrapbox-'));
  try {
    const input = join(root, 'export.json');
    const output = join(root, 'md');
    const lines = [
      '記事', '[** 大見出し]', ' [* 小見出し]  ', '本文の[* 強調]です。 #タグ',
      'code:sample.js', ' [* コードの文字列]', ' #literal', '   indented',
    ];
    await writeFile(input, JSON.stringify({ name: 'example', pages: [{ title: '記事', lines }] }));
    execFileSync(process.execPath, ['--experimental-strip-types', 'scripts/import-scrapbox.ts', input, '-o', output]);
    const filename = (await readdir(output)).find(name => name.endsWith('.md'))!;
    const markdown = await readFile(join(output, filename), 'utf8');
    expect(articleOutline(markdown).map(({ level, title }) => [level, title])).toEqual([
      [1, '記事'], [1, '大見出し'], [2, '小見出し'],
    ]);
    expect(markdown).toContain('本文の**強調**です。 [タグ]');
    expect(extractTags(markdown)).toEqual(['タグ']);
    expect(markdown).toContain('```js\n[* コードの文字列]\n#literal\n  indented\n```');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('設定とユーザーページを除外しても、本文から参照するユーザーアイコンは保存する', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pure-scrapbox-'));
  try {
    const input = join(root, 'export.json'), output = join(root, 'md');
    await mkdir(join(root, 'assets'));
    await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toFile(join(root, 'assets', 'portrait.png'));
    await writeFile(input, JSON.stringify({ name: 'example', pages: [
      { title: 'settings', lines: ['settings', 'code:style.css'] },
      { title: 'user', lines: ['user', '[http://127.0.0.1:1/portrait.png]'] },
      { title: '本文', lines: ['本文', '[user.icon]'] },
    ] }));
    execFileSync(process.execPath, ['--experimental-strip-types', 'scripts/import-scrapbox.ts', input, '-o', output, '--exclude-page', 'settings', '--exclude-page', 'user']);
    const notes = (await readdir(output)).filter(name => name.endsWith('.md'));
    expect(notes).toHaveLength(1);
    const [asset] = await readdir(join(output, 'assets'));
    expect(asset).toMatch(/\.webp$/);
    expect(await readFile(join(output, notes[0]), 'utf8')).toBe(`# 本文\n\n![user](assets/${asset})\n`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

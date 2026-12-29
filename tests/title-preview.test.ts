import { afterEach, describe, expect, it, vi } from 'vitest';
import { firstPreviewMedia, fromMarkdown } from '../src/lib/transformer';
import { previewUrl } from '../src/lib/title-preview';

describe('タイトルのプレビュー', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('コード、コメント、エスケープと画像の alt の URL は除外する', () => {
    const text = [
      '# 記事', '`https://youtu.be/M7lc1UVf-VE`', '', '<!-- ![](assets/hidden.webp) -->', '',
      '```md', '![](assets/code.webp)', 'https://vimeo.com/123', '```', '',
      '\\![](assets/escaped.webp)', '[普通のリンク](https://example.com)', '',
    ].join('\n');
    expect(firstPreviewMedia(text)).toBeNull();
    expect(firstPreviewMedia(text + '\n- ![https://vimeo.com/123](assets/絵 1.webp)\n![](assets/2.webp)'))
      .toEqual({ provider: 'local', path: 'assets/絵 1.webp' });
  });

  it('リストや行内の先頭画像を使い、後ろの動画には接続しない', async () => {
    const imageUrl = vi.fn().mockResolvedValue('blob:first');
    vi.stubGlobal('fetch', vi.fn());
    const text = '本文 ![画像](assets/first.webp)\n- [https://vimeo.com/123]\n- ![](assets/second.webp)';
    expect(await previewUrl(text, { imageUrl }, new AbortController().signal)).toBe('blob:first');
    expect(imageUrl).toHaveBeenCalledWith('assets/first.webp');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['https://youtu.be/M7lc1UVf-VE', '- [https://www.youtube.com/watch?v=M7lc1UVf-VE&t=10]', '1. [動画](https://www.youtube.com/shorts/M7lc1UVf-VE)'])('先にある YouTube のリンクを認識する %s', async link => {
    const text = fromMarkdown(link) + '\n![](assets/last.webp)';
    const imageUrl = vi.fn();
    expect(await previewUrl(text, { imageUrl }, new AbortController().signal)).toBe('https://i.ytimg.com/vi/M7lc1UVf-VE/hqdefault.jpg');
    expect(imageUrl).not.toHaveBeenCalled();
  });

  it('Vimeo の限定リンクを保持し、サムネイルの配信元を確認する', async () => {
    const url = 'https://i.vimeocdn.com/video/987654.jpg';
    const request = vi.fn().mockResolvedValueOnce(Response.json({ thumbnail_url: url }))
      .mockResolvedValueOnce(Response.json({ thumbnail_url: 'https://i.vimeocdn.com.invalid/video/1' }));
    vi.stubGlobal('fetch', request);
    const signal = new AbortController().signal;
    const text = '[動画](https://player.vimeo.com/video/123?h=abc)\n![](assets/later.webp)';
    expect(await previewUrl(text, { imageUrl: vi.fn() }, signal)).toBe(url);
    expect(request.mock.calls[0][0].searchParams.get('url')).toBe('https://vimeo.com/123/abc');
    expect(await previewUrl(text, { imageUrl: vi.fn() }, signal)).toBeNull();
  });
});

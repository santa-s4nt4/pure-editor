import { describe, expect, it } from 'vitest';
import { markdown } from '@codemirror/lang-markdown';
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight';
import { codeLabel, codeLanguage } from '../src/lib/code-languages';

const highlighter = tagHighlighter([
  { tag: tags.standard(tags.variableName), class: 'command' },
  { tag: tags.definition(tags.variableName), class: 'definition' },
  { tag: tags.comment, class: 'comment' },
  { tag: tags.keyword, class: 'keyword' },
  { tag: tags.string, class: 'string' },
  { tag: tags.number, class: 'number' },
]);

async function tokens(info: string, body: string) {
  // The editor automatically requests a reparse when the grammar is available.
  await codeLanguage(info)?.load();
  const fence = '`'.repeat(3);
  const doc = [fence + info, body, fence, 'echo $HOME'].join('\n');
  const tree = markdown({ codeLanguages: codeLanguage }).language.parser.parse(doc);
  const spans: [string, string][] = [];
  highlightTree(tree, highlighter, (from, to, style) => spans.push([doc.slice(from, to), style]));
  return spans;
}

describe('Markdown のコードブロック', () => {
  it.each([
    ['zsh', 'Zsh', 'Shell'], ['BASH', 'Bash', 'Shell'], ['sh', 'Shell', 'Shell'],
    [' Python ', 'Python', 'Python'], ['py', 'Python', 'Python'], ['python3', 'Python', 'Python'],
    ['JS', 'JavaScript', 'JavaScript'], ['ts title="source.ts"', 'TypeScript', 'TypeScript'],
    ['language-css', 'CSS', 'CSS'], ['rs', 'Rust', 'Rust'], ['{.rust}', 'Rust', 'Rust'],
    ['C++', 'C++', 'C++'], ['yml', 'YAML', 'YAML'], ['swift', 'Swift', 'Swift'],
  ])('%s は %s と表示して対応する言語を選ぶ', (info, label, grammar) => {
    expect(codeLabel(info)).toBe(label);
    expect(codeLanguage(info)?.name).toBe(grammar);
  });

  it('言語なしとテキストは色分けせず、未知の名前は推測せずにそのまま残す', async () => {
    for (const info of ['', '  ', 'txt', 'text', 'plaintext']) {
      expect(codeLabel(info)).toBe('Plain text');
      expect(codeLanguage(info)).toBeNull();
    }
    expect(codeLabel('MyPythonDialect title=foo')).toBe('MyPythonDialect');
    expect(codeLanguage('MyPythonDialect')).toBeNull();
    expect(await tokens('MyPythonDialect', 'return 42')).toEqual([]);
  });

  it('Zsh のコマンド、変数、文字列、コメントだけをフェンス内で認識する', async () => {
    expect(await tokens('ZSH', '# note\nexport NAME="pure"\necho "$HOME"\ngit status')).toEqual([
      ['# note', 'comment'], ['export', 'keyword'], ['NAME', 'definition'], ['"pure"', 'string'],
      ['echo', 'command'], ['"', 'string'], ['$HOME', 'definition'], ['"', 'string'], ['git', 'command'],
    ]);
  });

  it('Python の関数、キーワード、コメント、数値を認識する', async () => {
    expect(codeLanguage('py')).toBe(codeLanguage('Python'));
    expect(await tokens('py title="example.py"', 'def answer():\n    # note\n    return 42')).toEqual([
      ['def', 'keyword'], ['answer', 'definition'], ['# note', 'comment'], ['return', 'keyword'], ['42', 'number'],
    ]);
  });
});

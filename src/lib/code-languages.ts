import type { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';

// Index only metadata. CodeMirror loads each bundled parser on its first fence.
// Prefer an explicit name or alias over another language's file extension.
const byName = new Map<string, LanguageDescription>();
for (const language of languages) {
  for (const extension of language.extensions) {
    const key = extension.toLowerCase();
    if (!byName.has(key)) byName.set(key, language);
  }
  for (const alias of language.alias) byName.set(alias, language);
}
const aliases = new Map([
  ['python3', 'python'], ['py3', 'python'], ['python2', 'python'], ['py2', 'python'],
  ['nodejs', 'javascript'], ['node.js', 'javascript'], ['golang', 'go'],
  ['shellscript', 'shell'], ['shell-session', 'shell'], ['console', 'shell'], ['pwsh', 'powershell'],
]);
const shellLabels = new Map([['zsh', 'Zsh'], ['bash', 'Bash'], ['ksh', 'Ksh']]);

function identify(info: string) {
  // Only the first token names the language. Ignore options and fence attributes.
  const token = info.match(/\S+/)?.[0] ?? '';
  const name = token.startsWith('{.') ? token.slice(2).replace(/\}$/, '') : token.replace(/^language-/i, '');
  const key = name.toLowerCase();
  // The language catalog also registers "text" as a LaTeX extension.
  if (!key || /^(?:plain|plaintext|text|txt|nohighlight|none)$/.test(key)) return { language: null, label: 'Plain text' };
  const language = byName.get(aliases.get(key) ?? key) ?? null;
  return { language, label: shellLabels.get(key) ?? language?.name ?? name };
}

export function codeLanguage(info: string): LanguageDescription | null {
  return identify(info).language;
}

export function codeLabel(info: string): string {
  return identify(info).label;
}

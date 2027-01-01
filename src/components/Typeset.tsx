import { createMemo, type JSX } from 'solid-js';
import { typesetRuns } from '../lib/typesetting';

/** Keep untrusted note titles as text nodes, including literal HTML. */
export function Typeset(props: { text: string }) {
  const content = createMemo(() => {
    const text = props.text;
    const parts: JSX.Element[] = [];
    let cursor = 0;
    for (const { from, to, className } of typesetRuns(text)) {
      if (cursor < from) parts.push(text.slice(cursor, from));
      parts.push(<span class={className}>{text.slice(from, to)}</span>);
      cursor = to;
    }
    if (cursor < text.length) parts.push(text.slice(cursor));
    return parts;
  });
  return <>{content()}</>;
}

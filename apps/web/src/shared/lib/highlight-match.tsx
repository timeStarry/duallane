import type { ReactNode } from "react";

export function highlightMatch(text: string, keyword: string, excerpt = false): ReactNode {
  const query = keyword.trim();
  if (!query) return text;
  const start = text.toLowerCase().indexOf(query.toLowerCase());
  if (start < 0) return text;
  // Bring a match near the end of a long message into the two-line preview.
  const from = excerpt ? Math.max(0, start - 12) : 0;
  const to = excerpt ? Math.min(text.length, start + query.length + 96) : text.length;
  const before = text.slice(from, start);
  const matched = text.slice(start, start + query.length);
  const after = text.slice(start + query.length, to);
  return (
    <>
      {from > 0 && "…"}{before}
      <mark className="rounded bg-accent-soft font-semibold text-inherit">{matched}</mark>
      {after}{to < text.length && "…"}
    </>
  );
}

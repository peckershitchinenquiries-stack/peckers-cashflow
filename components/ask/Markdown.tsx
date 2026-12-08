import * as React from "react";
import { cn } from "@/lib/utils";

// A small markdown renderer for model answers: headings, paragraphs, lists,
// tables, code, bold / italic / inline code and links. It builds React
// elements only — never HTML strings — so model text cannot inject markup.

type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "para"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "table"; header: string[]; align: Array<"left" | "right" | "center">; rows: string[][] }
  | { kind: "code"; text: string }
  | { kind: "rule" };

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s+(.*)$/;

function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s
    .replace(/\\\|/g, "\u0000")
    .split("|")
    .map((c) => c.trim().replace(/\u0000/g, "|"));
}

function parse(src: string): Block[] {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.trim().startsWith("```")) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) body.push(lines[i++]);
      i++;
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      blocks.push({ kind: "heading", level: h[1].length, text: h[2].replace(/\s*#+\s*$/, "") });
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ kind: "rule" });
      i++;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const header = cells(line);
      const align = cells(lines[i + 1]).map((c) => (c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : "left") as "left" | "right" | "center");
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      blocks.push({ kind: "table", header, align, rows });
      continue;
    }
    const li = LIST_ITEM.exec(line);
    if (li) {
      const ordered = /\d/.test(li[1]);
      const items: string[] = [];
      while (i < lines.length) {
        const m = LIST_ITEM.exec(lines[i]);
        if (m) {
          items.push(m[2]);
          i++;
        } else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) {
          items[items.length - 1] += ` ${lines[i].trim()}`;
          i++;
        } else break;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6})\s/.test(lines[i]) &&
      !lines[i].trim().startsWith("```") &&
      !LIST_ITEM.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]))
    ) {
      para.push(lines[i++]);
    }
    if (para.length) blocks.push({ kind: "para", text: para.join("\n") });
    else i++;
  }
  return blocks;
}

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\s][^*]*\*)|(_[^_\s][^_]*_)|(\[[^\]]+\]\([^)\s]+\))/;

function inline(text: string, keyBase = "i"): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let rest = text;
  let n = 0;
  while (rest) {
    const m = INLINE.exec(rest);
    if (!m) {
      out.push(rest);
      break;
    }
    if (m.index > 0) out.push(rest.slice(0, m.index));
    const tok = m[0];
    const key = `${keyBase}-${n++}`;
    if (tok.startsWith("`")) {
      out.push(<code key={key} className="px-1 py-0.5 rounded bg-surface-hover text-[0.85em] font-mono">{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith("**") || tok.startsWith("__")) {
      out.push(<strong key={key} className="font-semibold text-text-primary">{inline(tok.slice(2, -2), key)}</strong>);
    } else if (tok.startsWith("[")) {
      const lm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok);
      const href = lm?.[2] ?? "";
      if (lm && /^https?:\/\//i.test(href)) {
        out.push(
          <a key={key} href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-gold underline underline-offset-2">
            {lm[1]}
          </a>,
        );
      } else out.push(lm?.[1] ?? tok);
    } else {
      out.push(<em key={key}>{inline(tok.slice(1, -1), key)}</em>);
    }
    rest = rest.slice(m.index + tok.length);
  }
  return out;
}

function withBreaks(text: string, key: string): React.ReactNode[] {
  return text.split("\n").flatMap((ln, j, all) => [...inline(ln, `${key}-${j}`), j < all.length - 1 ? <br key={`${key}-br${j}`} /> : null]);
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = React.useMemo(() => parse(text), [text]);
  return (
    <div className={cn("text-sm leading-relaxed text-text-subtle space-y-3 break-words", className)}>
      {blocks.map((b, i) => {
        const k = `b${i}`;
        switch (b.kind) {
          case "heading": {
            const size = b.level <= 2 ? "text-base" : "text-sm";
            return (
              <p key={k} className={cn("font-semibold text-text-primary pt-1", size)} role="heading" aria-level={b.level}>
                {inline(b.text, k)}
              </p>
            );
          }
          case "para":
            return <p key={k}>{withBreaks(b.text, k)}</p>;
          case "rule":
            return <hr key={k} className="border-border" />;
          case "code":
            return (
              <pre key={k} className="rounded-lg bg-surface-hover p-3 overflow-x-auto text-xs font-mono text-text-primary whitespace-pre">
                {b.text}
              </pre>
            );
          case "list": {
            const Tag = b.ordered ? "ol" : "ul";
            return (
              <Tag key={k} className={cn("pl-5 space-y-1", b.ordered ? "list-decimal" : "list-disc")}>
                {b.items.map((it, j) => (
                  <li key={j}>{inline(it, `${k}-${j}`)}</li>
                ))}
              </Tag>
            );
          }
          case "table":
            return (
              <div key={k} className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full text-xs sm:text-sm border-collapse">
                  <thead className="bg-surface-hover">
                    <tr>
                      {b.header.map((h, j) => (
                        <th key={j} className="px-3 py-2 font-semibold text-text-primary whitespace-nowrap" style={{ textAlign: b.align[j] ?? "left" }}>
                          {inline(h, `${k}-h${j}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((r, ri) => (
                      <tr key={ri} className="border-t border-border">
                        {b.header.map((_, j) => (
                          <td key={j} className="px-3 py-1.5 tabular-nums whitespace-nowrap" style={{ textAlign: b.align[j] ?? "left" }}>
                            {inline(r[j] ?? "", `${k}-${ri}-${j}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </div>
  );
}

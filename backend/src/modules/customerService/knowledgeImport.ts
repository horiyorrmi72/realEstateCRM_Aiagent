import { parse as parseCsv } from "csv-parse/sync";
import path from "node:path";

/**
 * Turns an organization's own material into knowledge-base articles: the
 * only knowledge the customer-service AI is allowed to answer from.
 *
 *   .csv        one article per row: question/answer or title/content columns
 *   .md / .txt  split on markdown headings, then into ~2,000-char chunks on
 *               paragraph boundaries so retrieval returns focused passages
 */
export interface ArticleDraft {
  title: string;
  content: string;
  tags: string[];
}

const MAX_CHUNK = 2000;

const chunkText = (text: string): string[] => {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const p of paragraphs) {
    if (current && current.length + p.length + 2 > MAX_CHUNK) {
      chunks.push(current);
      current = "";
    }
    if (p.length > MAX_CHUNK) {
      // A single huge paragraph: hard-split on sentence ends.
      for (const piece of p.match(new RegExp(`[\\s\\S]{1,${MAX_CHUNK}}(?=\\s|$)`, "g")) ?? [p]) chunks.push(piece.trim());
      continue;
    }
    current = current ? `${current}\n\n${p}` : p;
  }
  if (current) chunks.push(current);
  return chunks;
};

export const fromText = (text: string, sourceName: string): ArticleDraft[] => {
  const base = path.parse(sourceName).name.replace(/[-_]+/g, " ").trim() || "Document";
  const tag = `source:${sourceName}`.slice(0, 50);
  // Sections start at markdown headings; text before the first heading belongs to the document title.
  const sections: { heading: string; body: string }[] = [];
  let heading = base;
  let body: string[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const m = line.match(/^#{1,6}\s+(.+)$/);
    if (m) {
      if (body.join("").trim()) sections.push({ heading, body: body.join("\n") });
      heading = m[1]!.trim();
      body = [];
    } else body.push(line);
  }
  if (body.join("").trim()) sections.push({ heading, body: body.join("\n") });

  return sections.flatMap(({ heading: h, body: b }) => {
    const chunks = chunkText(b);
    return chunks
      .filter((c) => c.length >= 10)
      .map((content, i) => ({
        title: (chunks.length > 1 ? `${h} (part ${i + 1})` : h).slice(0, 300),
        content,
        tags: [tag],
      }));
  });
};

export const fromCsv = (buffer: Buffer, sourceName: string): ArticleDraft[] => {
  const [header = [], ...records] = parseCsv(buffer, {
    skip_empty_lines: true,
    trim: true,
    bom: true,
    relax_column_count: true,
    relax_quotes: true,
  }) as string[][];
  const cols = header.map((c) => c.trim().toLowerCase());
  const answerCol = cols.findIndex((c) => c === "answer" || c === "content");
  const rows = records.map((rec) => {
    const r: Record<string, string> = {};
    cols.forEach((c, i) => (r[c] = rec[i] ?? ""));
    // Spreadsheet exports often leave commas in answers unquoted: give the overflow back to the answer.
    if (answerCol >= 0 && rec.length > cols.length) {
      r[cols[answerCol]!] = rec.slice(answerCol, answerCol + 1 + rec.length - cols.length).join(", ");
    }
    return r;
  });
  const tag = `source:${sourceName}`.slice(0, 50);
  return rows
    .map((r) => ({
      title: (r.question ?? r.title ?? "").slice(0, 300),
      content: r.answer ?? r.content ?? "",
      tags: [
        tag,
        ...(r.tags
          ? r.tags
              .split(/[;,]/)
              .map((t) => t.trim())
              .filter(Boolean)
          : []),
      ].slice(0, 30),
    }))
    .filter((a) => a.title.length >= 3 && a.content.length >= 10)
    .map((a) => ({ ...a, content: a.content.slice(0, 50_000) }));
};

export const SUPPORTED_EXTENSIONS = [".csv", ".md", ".markdown", ".txt"];

export const draftsFromFile = (file: { originalname: string; buffer: Buffer }): ArticleDraft[] => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext === ".csv") return fromCsv(file.buffer, file.originalname);
  return fromText(file.buffer.toString("utf8"), file.originalname);
};

import type { TranscriptTurn } from "./leadQualifier.schema";

/**
 * Parses "speaker: text" transcripts (any speaker labels, e.g. "assistant:",
 * "user:", "Agent:") into turns, merging consecutive lines by the same
 * speaker. Lines without a label continue the previous turn.
 */
export const parseTranscript = (raw: string | null | undefined): TranscriptTurn[] => {
  if (!raw) return [];
  const turns: TranscriptTurn[] = [];
  // Split before every "label:" that starts a line or follows whitespace.
  const parts = raw.split(/(?:^|\n|\s)(?=(?:assistant|user|agent|customer|ai|bot|human)\s*:)/i);
  for (const part of parts) {
    const m = part.match(/^\s*([A-Za-z]+)\s*:\s*([\s\S]*)$/);
    const speaker = m ? m[1]!.toLowerCase() : turns.at(-1)?.speaker;
    const message = (m ? m[2]! : part).trim();
    if (!speaker || !message) continue;
    const last = turns.at(-1);
    if (last && last.speaker === speaker) last.message = `${last.message} ${message}`;
    else turns.push({ speaker, message });
  }
  return turns;
};

export const transcriptToText = (turns: TranscriptTurn[]) => turns.map((t) => `${t.speaker}: ${t.message}`).join("\n");

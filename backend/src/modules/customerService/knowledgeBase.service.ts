import { and, desc, eq, sql } from "drizzle-orm";
import type { Tx } from "../../db/tenant";
import { knowledgeArticles } from "./customerService.schema";

/**
 * Retrieves the knowledge-base articles most relevant to a customer message
 * using Postgres full-text search (weighted title > content). Uses OR
 * semantics over the message's words so long, chatty messages still match.
 * Swap for embeddings/pgvector later behind this same function.
 */
export const searchArticles = async (tx: Tx, orgId: string, text: string, limit = 4) => {
  const words = text
    .toLowerCase()
    .match(/[\p{L}\p{N}]{3,}/gu)
    ?.slice(0, 30);
  if (!words?.length) return [];
  const tsQuery = sql`to_tsquery('simple', ${words.map((w) => `${w}:*`).join(" | ")})`;
  return tx
    .select({
      id: knowledgeArticles.id,
      title: knowledgeArticles.title,
      content: knowledgeArticles.content,
      rank: sql<number>`ts_rank(${knowledgeArticles.searchVector}, ${tsQuery})`,
    })
    .from(knowledgeArticles)
    .where(
      and(
        eq(knowledgeArticles.organizationId, orgId),
        eq(knowledgeArticles.isPublished, true),
        sql`${knowledgeArticles.searchVector} @@ ${tsQuery}`
      )
    )
    .orderBy(desc(sql`ts_rank(${knowledgeArticles.searchVector}, ${tsQuery})`))
    .limit(limit);
};

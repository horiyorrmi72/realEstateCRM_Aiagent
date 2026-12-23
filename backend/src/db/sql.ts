import { sql } from "drizzle-orm";

/**
 * A fully qualified reference to the outer query's `id` column, for use inside
 * raw correlated subqueries.
 *
 * Why: in single-table selects Drizzle renders `${table.id}` unqualified, as
 * "id". Inside `(select ... from other o where o.x = "id")` Postgres resolves
 * "id" to the *subquery's* table, silently breaking the correlation. Always
 * use outer("table_name") in correlated subqueries.
 */
export const outer = (table: string, column = "id") => {
  if (!/^[a-z_][a-z0-9_]*$/.test(table) || !/^[a-z_][a-z0-9_]*$/.test(column)) throw new Error("Invalid identifier");
  return sql.raw(`"${table}"."${column}"`);
};

/**
 * Searching what we have collected: rule candidates and promoted rules, by words.
 *
 * Uses the generated tsvector columns from migration 0026. `websearch_to_tsquery` accepts what people
 * type (quotes, "or", minus) and never raises on malformed input, which a raw `to_tsquery` does.
 * Results say which table they came from, because a candidate has not been reviewed and a policy has.
 */
import type { Pool } from "pg";

export interface SearchHit {
  kind: "candidate" | "policy";
  id: string;
  title: string;
  snippet: string;
  rank: number;
}

export async function searchRules(pool: Pool, query: string, limit = 20): Promise<SearchHit[]> {
  const text = query.trim();
  if (text === "") return [];
  const cap = Math.min(Math.max(Math.trunc(limit), 1), 100);

  const { rows } = await pool.query<{ kind: "candidate" | "policy"; id: string; title: string; snippet: string; rank: number }>(
    `SELECT * FROM (
       SELECT 'policy'::text AS kind, id::text, title,
              ts_headline('english', coalesce(impact_summary, title), q, 'MaxWords=30,MinWords=10') AS snippet,
              ts_rank(search_vector, q)::float8 AS rank
         FROM regulatory_policies, websearch_to_tsquery('english', $1::text) q
        WHERE search_vector @@ q
       UNION ALL
       SELECT 'candidate'::text, id::text, title,
              ts_headline('english', coalesce(abstract, title), q, 'MaxWords=30,MinWords=10'),
              ts_rank(search_vector, q)::float8
         FROM policy_candidates, websearch_to_tsquery('english', $1::text) q
        WHERE search_vector @@ q
     ) hits
     ORDER BY rank DESC, title
     LIMIT $2::int`,
    [text, cap],
  );
  return rows;
}

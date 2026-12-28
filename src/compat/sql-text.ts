import { type SqlToken, sqlTokens } from "../client/sql.js";
import { JSON_OUTPUT_SETTINGS } from "./render/formats.js";

/**
 * The SQL without its trailing semicolons, as @clickhouse/client's `removeTrailingSemi`: SQL of
 * only semicolons is left as it is.
 */
export function withoutTrailingSemi(sql: string): string {
  return sql.replace(/(?<=[^;]);+$/, "");
}

/**
 * The output setting the SQL names (case-insensitively), if any: one the JSON renderer follows,
 * or any `output_format_json*`.
 */
export function outputSettingIn(sql: string): string | undefined {
  const text = sql.toLowerCase();
  return (
    JSON_OUTPUT_SETTINGS.find((name) => text.includes(name)) ??
    /output_format_json\w*/.exec(text)?.[0]
  );
}

/** Leading statements that change the connection (lower case, as `sqlTokens` words). */
const STATEFUL: readonly (readonly string[])[] = [
  ["create", "temporary", "table"],
  ["create", "temporary", "view"],
  ["create", "or", "replace", "temporary", "table"],
  ["replace", "temporary", "table"],
  ["use"],
  ["set"],
];

/**
 * The statement the SQL starts with, in upper case (`SET`, `USE`, `CREATE TEMPORARY TABLE` …),
 * when it changes the connection it runs on; undefined otherwise. `SET DEFAULT ROLE` is access
 * control, not connection state.
 */
export function statefulStatement(sql: string): string | undefined {
  const words: string[] = [];
  for (const t of sqlTokens(sql)) {
    if (t.kind !== "word" || words.length === 5) break;
    words.push(t.text.toLowerCase());
  }
  if (words.slice(0, 3).join(" ") === "set default role") return undefined;
  return STATEFUL.find((s) => s.every((w, i) => words[i] === w))
    ?.join(" ")
    .toUpperCase();
}

/**
 * The format a FORMAT clause at the end of the SQL names (followed only by a SETTINGS clause and
 * semicolons), as the server reports it: the name as written, unquoted. Comments and literals are
 * not SQL; `ORDER BY format DESC` and the like are not a clause.
 */
export function formatClause(sql: string): string | undefined {
  const tokens = [...sqlTokens(sql)];
  // Whether the tokens from k + 2 on are all semicolons.
  let semicolons = true;
  for (let k = tokens.length - 2; k >= 0; k--) {
    const keyword = tokens[k] as SqlToken;
    const name = tokens[k + 1] as SqlToken;
    const next = tokens[k + 2];
    if (next !== undefined) semicolons &&= next.kind === "other" && next.text === ";";
    if (keyword.kind !== "word" || keyword.text.toLowerCase() !== "format") continue;
    if (name.kind === "word" && /^(?:asc|desc|ascending|descending)$/i.test(name.text)) continue;
    if (name.kind !== "word" && name.kind !== "quoted") continue;
    if (semicolons || (next?.kind === "word" && next.text.toLowerCase() === "settings")) {
      return name.text;
    }
  }
  return undefined;
}

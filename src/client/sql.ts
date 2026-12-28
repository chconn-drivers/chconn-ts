/**
 * Leading whitespace and comments (`-- …`, `# …`, `/* … *\/`). One whitespace character per
 * repetition: `(?:\s+)*` backtracks exponentially on a long run that does not match.
 */
const LEAD = String.raw`(?:\s|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|/\*(?:[^*]|\*(?!/))*\*/)*`;
const INSERT = new RegExp(`^${LEAD}INSERT\\b`, "i");

/**
 * @internal The statement starts with INSERT. Such a statement returns no result blocks, so a
 * data block in its reply is the insert header: the server is waiting for the data.
 */
export const isInsert = (sql: string): boolean => INSERT.test(sql);

const INSERT_OR_WITH = new RegExp(`^${LEAD}(?:INSERT|WITH)\\b`, "i");

/**
 * @internal The statement starts with INSERT or WITH (`WITH … INSERT INTO t` is valid): the HTTP
 * insert paths refuse any other statement before sending it, as it cannot take data.
 */
export const mayTakeData = (sql: string): boolean => INSERT_OR_WITH.test(sql);

/**
 * A trailing `VALUES` keyword: not the end of a dotted name such as `db.values`. A scan, not a
 * `(?<!\.\s*)` lookbehind, which rescans a whitespace run at each of its positions.
 */
function endsWithValues(body: string): boolean {
  const start = body.length - "VALUES".length;
  if (start < 0 || !/^values$/i.test(body.slice(start))) return false;
  if (start > 0 && /\w/.test(body[start - 1] as string)) return false;
  let i = start - 1;
  while (i >= 0 && /\s/.test(body[i] as string)) i--;
  return i < 0 || body[i] !== ".";
}
const TRAILING_FORMAT = /\bFORMAT\s+(\w+)$/i;

/**
 * `sql` without trailing whitespace and `;`. A backward scan: `/[\s;]+$/` retries from each
 * position of a run that does not reach the end.
 */
function trimEnd(sql: string): string {
  let end = sql.length;
  while (end > 0 && /[\s;]/.test(sql[end - 1] as string)) end--;
  return sql.slice(0, end);
}

const endsWithDataClause = (body: string): boolean =>
  endsWithValues(body) || TRAILING_FORMAT.test(body);

/**
 * @internal The INSERT ends with `VALUES` or `FORMAT <name>` (ignoring trailing whitespace and
 * `;`): it waits for its data. Over HTTP, `query()` refuses such a statement before sending it
 * (TCP learns it from the server's insert header); other INSERTs (`INSERT … SELECT`, inline
 * `VALUES (…)`) run.
 *
 * A text test, with known limits: a trailing alias (`INSERT INTO t SELECT 2 AS values`), an
 * `INSERT … SELECT … FORMAT <name>`, or a comment after the clause (`VALUES -- c`) is
 * misread, and `WITH … INSERT` is not seen as an INSERT.
 */
export const awaitsData = (sql: string): boolean =>
  isInsert(sql) && endsWithDataClause(trimEnd(sql));

/**
 * @internal The SQL `insert()` / `insertStream()` send: unchanged if it ends with `VALUES` or
 * `FORMAT <name>` (ignoring trailing whitespace and `;`), else with `\nFORMAT Native` appended
 * (`INSERT INTO t (a, b)` alone is a syntax error).
 */
export function insertSql(sql: string): string {
  const body = trimEnd(sql);
  return endsWithDataClause(body) ? sql : `${body}\nFORMAT Native`;
}

/**
 * @internal The SQL an HTTP insert sends: `insertSql`, with a trailing `VALUES` replaced (over TCP
 * the data goes as blocks whatever the clause; over HTTP the body is read in the named format).
 * A FORMAT other than Native throws RangeError.
 */
export function httpInsertSql(sql: string): string {
  const body = trimEnd(sql);
  const format = TRAILING_FORMAT.exec(body)?.[1];
  if (format !== undefined && format.toLowerCase() !== "native") {
    throw new RangeError(`insert() and insertStream() send Native data, not FORMAT ${format}`);
  }
  return endsWithValues(body) ? insertSql(body.slice(0, -"VALUES".length)) : insertSql(sql);
}

/**
 * @internal The SQL of a JSONEachRow insert, without a trailing `;`: `\nFORMAT JSONEachRow` is
 * appended when the statement has no FORMAT clause. VALUES, or a FORMAT other than JSONEachRow,
 * throws RangeError.
 */
export function jsonInsertSql(sql: string): string {
  const body = trimEnd(sql);
  if (endsWithValues(body)) {
    throw new RangeError("JSONEachRow values need FORMAT JSONEachRow, not VALUES");
  }
  const format = TRAILING_FORMAT.exec(body)?.[1];
  if (format === undefined) return `${body}\nFORMAT JSONEachRow`;
  if (format.toLowerCase() !== "jsoneachrow") {
    throw new RangeError(`insert() sends JSONEachRow values, not FORMAT ${format}`);
  }
  return body;
}

/** A bare, backquoted or double-quoted identifier (quotes escaped by doubling or a backslash). */
const IDENT = String.raw`(?:\x60(?:[^\x60\\]|\\.|\x60\x60)*\x60|"(?:[^"\\]|\\.|"")*"|[A-Za-z_]\w*)`;
const NAME = String.raw`${IDENT}(?:\s*\.\s*${IDENT})*`;
const COLUMN_LIST = new RegExp(
  String.raw`^${LEAD}INSERT\s+INTO\s+(?:TABLE\s+)?${NAME}\s*\(\s*(${NAME}(?:\s*,\s*${NAME})*)\s*\)`,
  "i",
);

/**
 * @internal The column names of `INSERT INTO t (a, b)`, unquoted (a dotted name joined by `.`),
 * or undefined when the statement has no plain column list. A quoted name with a backslash escape
 * throws RangeError (ClickHouse decodes `\t` and the like; this parser does not).
 */
export function insertColumnList(sql: string): string[] | undefined {
  const list = COLUMN_LIST.exec(sql)?.[1];
  if (list === undefined) return undefined;
  return Array.from(list.matchAll(new RegExp(`${NAME}`, "g")), ([name]) =>
    Array.from(name.matchAll(new RegExp(IDENT, "g")), ([part]) => unquote(part)).join("."),
  );
}

function unquote(ident: string): string {
  const q = ident[0];
  if (q !== "`" && q !== '"') return ident;
  if (ident.includes("\\")) {
    throw new RangeError(`column names with backslash escapes are not supported: ${ident}`);
  }
  return ident.slice(1, -1).replaceAll(q + q, q);
}

/**
 * The statement is an INSERT, also after a WITH clause (`WITH 1 AS y INSERT INTO t SELECT y`):
 * its first INSERT or SELECT keyword outside parentheses is INSERT.
 */
export function insertStatement(sql: string): boolean {
  let depth = 0;
  let first = true;
  // `insert` can be a name in a WITH: the keyword comes after a whole item.
  let item = true;
  for (const t of sqlTokens(sql)) {
    const word = t.kind === "word" ? t.text.toLowerCase() : "";
    if (first && word !== "insert" && word !== "with") return false;
    first = false;
    if (depth === 0) {
      if (word === "insert" && item) return true;
      if (word === "select") return false;
    }
    if (t.kind === "other" && t.text === "(") depth++;
    else if (t.kind === "other" && t.text === ")") depth--;
    item = t.kind === "other" ? t.text === ")" : word !== "with" && word !== "as";
  }
  return false;
}

/** The opening of a heredoc string, `$$` or `$tag$`. */
const heredocTag = /^\$\w*\$/;

export interface SqlToken {
  kind: "word" | "quoted" | "string" | "other";
  text: string;
}

/**
 * The SQL's tokens, as far as the checks here need them: whitespace and comments (`--` and `#` to
 * the end of the line, nested `/* … *\/`) left out; a string literal ('…') as one token; a quoted
 * identifier (`…` or "…") as its name; words; any other character on its own.
 */
export function* sqlTokens(sql: string): Generator<SqlToken> {
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i] as string;
    if (/\s/.test(c)) {
      i++;
    } else if (c === "#" || sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
    } else if (sql.startsWith("/*", i)) {
      let depth = 0;
      while (i < n) {
        if (sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          i += 2;
          if (--depth === 0) break;
        } else {
          i++;
        }
      }
    } else if (c === "'" || c === "`" || c === '"') {
      let text = "";
      i++;
      while (i < n) {
        const d = sql[i] as string;
        if (d === "\\" && i + 1 < n) {
          text += sql[i + 1];
          i += 2;
        } else if (d === c && sql[i + 1] === c) {
          text += c;
          i += 2;
        } else if (d === c) {
          i++;
          break;
        } else {
          text += d;
          i++;
        }
      }
      yield { kind: c === "'" ? "string" : "quoted", text };
    } else if (c === "$" && heredocTag.test(sql.slice(i, i + 258))) {
      // A heredoc string: $tag$ … $tag$.
      const tag = sql.slice(i, sql.indexOf("$", i + 1) + 1);
      const end = sql.indexOf(tag, i + tag.length);
      const stop = end < 0 ? n : end;
      yield { kind: "string", text: sql.slice(i + tag.length, stop) };
      i = end < 0 ? n : end + tag.length;
    } else {
      const word = /^[\p{L}\p{N}_$]+/u.exec(sql.slice(i, i + 256))?.[0];
      if (word === undefined) {
        yield { kind: "other", text: c };
        i++;
      } else {
        yield { kind: "word", text: word };
        i += word.length;
      }
    }
  }
}

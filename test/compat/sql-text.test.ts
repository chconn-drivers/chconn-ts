import { describe, expect, it } from "vitest";
import { insertStatement, type SqlToken, sqlTokens } from "../../src/client/sql.js";
import {
  formatClause,
  outputSettingIn,
  statefulStatement,
  withoutTrailingSemi,
} from "../../src/compat/sql-text.js";

const tokens = (sql: string): SqlToken[] => [...sqlTokens(sql)];

describe("sqlTokens", () => {
  it("leaves out whitespace and comments, nested ones included", () => {
    expect(tokens(" a -- b\n c # d\n e /* f /* g */ h */ i\t")).toEqual([
      { kind: "word", text: "a" },
      { kind: "word", text: "c" },
      { kind: "word", text: "e" },
      { kind: "word", text: "i" },
    ]);
    expect(tokens("a -- to the end")).toEqual([{ kind: "word", text: "a" }]);
    expect(tokens("a /* unclosed")).toEqual([{ kind: "word", text: "a" }]);
  });

  it("reads a string literal as one token, with its escapes", () => {
    expect(tokens("'it''s' 'a\\'b' '-- x' ''")).toEqual([
      { kind: "string", text: "it's" },
      { kind: "string", text: "a'b" },
      { kind: "string", text: "-- x" },
      { kind: "string", text: "" },
    ]);
  });

  it("reads a quoted identifier as its name", () => {
    expect(tokens('`a b` "c""d" `e\\`f`')).toEqual([
      { kind: "quoted", text: "a b" },
      { kind: "quoted", text: 'c"d' },
      { kind: "quoted", text: "e`f" },
    ]);
  });

  it("reads a heredoc as one string", () => {
    expect(tokens("$$ -- $$ $t$ it's $$ $t$ x")).toEqual([
      { kind: "string", text: " -- " },
      { kind: "string", text: " it's $$ " },
      { kind: "word", text: "x" },
    ]);
    expect(tokens("$$ unclosed")).toEqual([{ kind: "string", text: " unclosed" }]);
  });

  it("reads words (letters, digits, _ and $) and any other character on its own", () => {
    expect(tokens("é_1$x(a,b);")).toEqual([
      { kind: "word", text: "é_1$x" },
      { kind: "other", text: "(" },
      { kind: "word", text: "a" },
      { kind: "other", text: "," },
      { kind: "word", text: "b" },
      { kind: "other", text: ")" },
      { kind: "other", text: ";" },
    ]);
  });
});

describe("formatClause", () => {
  it("finds a FORMAT clause at the end, before a SETTINGS clause or semicolons", () => {
    for (const [sql, name] of [
      ["SELECT 1 AS x FORMAT CSV", "CSV"],
      ["SELECT 1 AS x FORMAT jsoneachrow;", "jsoneachrow"],
      ["SELECT 1 AS x format jsoneachrow; -- c", "jsoneachrow"],
      ["SELECT 1 AS x FORMAT TSV SETTINGS max_threads = 1 -- note", "TSV"],
      ["SELECT 1 AS x FORMAT CSV SETTINGS format_csv_delimiter=';'", "CSV"],
      ["SELECT 1 AS x FORMAT CSV ;; ;", "CSV"],
      ["SELECT 1 AS x FORMAT `CSV`", "CSV"],
      ['SELECT 1 AS x FORMAT "CSV"', "CSV"],
      ["SELECT 1 ORDER BY x FORMAT CSV", "CSV"],
      ["INSERT INTO t SELECT 8 FORMAT CSV", "CSV"],
    ]) {
      expect(formatClause(sql as string), sql).toBe(name);
    }
  });

  it("finds it past heredoc strings", () => {
    for (const sql of [
      "SELECT $$ -- $$ AS x FORMAT CSV",
      "SELECT $$it's$$ AS x FORMAT CSV",
      "SELECT $t$ it's $$ $t$ AS x FORMAT CSV",
    ]) {
      expect(formatClause(sql), sql).toBe("CSV");
    }
  });

  it("does not take comments, literals or a column named format for a clause", () => {
    for (const sql of [
      "SELECT 1 AS x",
      "SELECT 1 AS x -- output format csv",
      "SELECT 1 AS x # format csv",
      "SELECT 1 AS x /* format csv */",
      "SELECT 1 AS x /* a /* format csv */ */",
      "SELECT 'a FORMAT CSV' AS x",
      'SELECT 1 AS "x FORMAT CSV"',
      "SELECT $$ FORMAT CSV $$ AS x",
      "SELECT format FROM t",
      "SELECT x FROM t ORDER BY format",
      "SELECT x FROM t ORDER BY format DESC",
      "SELECT x FROM t ORDER BY format asc;",
      "SELECT x FROM t ORDER BY format Descending SETTINGS max_threads = 1",
      "SELECT 1 FORMAT 'CSV'",
      "SELECT 1 FORMAT CSV, 2",
    ]) {
      expect(formatClause(sql), sql).toBeUndefined();
    }
  });

  it("is linear in the number of `format <word>` pairs", () => {
    const sql = `SELECT ${"format x, ".repeat(80_000)}1`;
    const started = performance.now();
    expect(formatClause(sql)).toBeUndefined();
    // A scan quadratic in the pairs takes many seconds here; the bound leaves room for a loaded
    // machine.
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("outputSettingIn", () => {
  it("names the output setting the SQL names, case-insensitively", () => {
    for (const [sql, name] of [
      [
        "SELECT toUInt64(1) AS u SETTINGS output_format_json_quote_64bit_integers=1",
        "output_format_json_quote_64bit_integers",
      ],
      [
        "SELECT 1/3 AS f SETTINGS Output_Format_JSON_Quote_64bit_Floats=1",
        "output_format_json_quote_64bit_floats",
      ],
      [
        "SELECT toDateTime(0, 'UTC') AS t SETTINGS date_time_output_format='iso'",
        "date_time_output_format",
      ],
      ["SELECT toDateTime(0) AS t SETTINGS session_timezone='Asia/Tokyo'", "session_timezone"],
      ["SET output_format_json_something_new = 1", "output_format_json_something_new"],
    ]) {
      expect(outputSettingIn(sql as string), sql).toBe(name);
    }
  });

  it("is undefined when the SQL names none", () => {
    expect(outputSettingIn("SELECT 1 SETTINGS max_threads = 1")).toBeUndefined();
  });
});

describe("insertStatement", () => {
  it("is true for an INSERT, also after a WITH clause", () => {
    for (const sql of [
      "INSERT INTO t FORMAT CSV",
      "  insert into t values (1)",
      "INSERT INTO t SELECT 8 FORMAT CSV",
      "WITH 1 AS y INSERT INTO t SELECT y FORMAT CSV",
      "WITH 1 AS y INSERT INTO t FORMAT CSV",
      "WITH (SELECT 1) AS y INSERT INTO t SELECT y",
      "WITH a AS (SELECT 1) INSERT INTO t SELECT 1",
      "WITH 1 AS with INSERT INTO t SELECT 1",
      "/* a /* b */ c */ INSERT INTO t SELECT 1",
    ]) {
      expect(insertStatement(sql), sql).toBe(true);
    }
  });

  it("is false for any other statement", () => {
    for (const sql of [
      "SELECT 1",
      "WITH 1 AS y SELECT y",
      "WITH (SELECT 1) AS y SELECT y",
      "SELECT 'INSERT'",
      "WITH 1 AS insert SELECT insert",
      "WITH insert AS (SELECT 1) SELECT 1",
      "WITH 1 AS a, insert AS b SELECT 1",
      "WITH {insert:UInt64} AS n SELECT n",
      "WITH 1 AS insert, NOT insert AS x SELECT x",
      "CREATE TABLE t (x UInt8)",
    ]) {
      expect(insertStatement(sql), sql).toBe(false);
    }
  });
});

describe("statefulStatement", () => {
  it("names a leading SET, USE or CREATE TEMPORARY TABLE|VIEW", () => {
    for (const [sql, statement] of [
      ["SET max_threads = 1", "SET"],
      ["SET ROLE DEFAULT", "SET"],
      ["  /* c */ -- c\n# c\n use system", "USE"],
      ["create  temporary table tmp_refused (x UInt8)", "CREATE TEMPORARY TABLE"],
      ["create temporary table if not exists tmp_r2 (x UInt8)", "CREATE TEMPORARY TABLE"],
      ["CREATE TEMPORARY VIEW v AS SELECT 1", "CREATE TEMPORARY VIEW"],
      ["CREATE OR REPLACE TEMPORARY TABLE tmp_r2 (x UInt8)", "CREATE OR REPLACE TEMPORARY TABLE"],
      [
        "REPLACE TEMPORARY TABLE tmp_r2 (x UInt8) ENGINE = Memory AS SELECT 1",
        "REPLACE TEMPORARY TABLE",
      ],
    ]) {
      expect(statefulStatement(sql as string), sql).toBe(statement);
    }
  });

  it("is undefined for SET DEFAULT ROLE and statements that leave the connection as it is", () => {
    for (const sql of [
      "SET DEFAULT ROLE NONE TO u",
      "SELECT 1 SETTINGS max_threads = 1",
      "CREATE TABLE t (x UInt8)",
      "CREATE OR REPLACE TABLE t (x UInt8)",
      "settings_x",
      "'SET' x",
      "",
    ]) {
      expect(statefulStatement(sql), sql).toBeUndefined();
    }
  });
});

describe("withoutTrailingSemi", () => {
  it("drops trailing semicolons, but leaves SQL of only semicolons", () => {
    expect(withoutTrailingSemi("INSERT INTO t FORMAT CSV ;;")).toBe("INSERT INTO t FORMAT CSV ");
    expect(withoutTrailingSemi("SELECT 1;")).toBe("SELECT 1");
    expect(withoutTrailingSemi("SELECT 1; ")).toBe("SELECT 1; ");
    expect(withoutTrailingSemi(";;")).toBe(";;");
  });
});

// Workload definitions shared by the orchestrator and every client: the data each workload reads or
// writes, the checksum every client computes over it, and the SQL the server computes it with.

/** Rows per workload in a full run. */
export const FULL_ROWS = { select: 5_000_000, insert: 5_000_000, "wide-select": 100_000, "wide-insert": 100_000 };
export const WORKLOADS = Object.keys(FULL_ROWS);

/** DateTime values start here; sums stay exact in a float64 (5M rows sum to about 5e15 < 2^53). */
const BASE = 1_000_000_000;
const WIDE_COLUMNS = 200;
const KINDS = ["u64", "f64", "str", "nstr", "lcstr"];
const TYPES = {
  u64: "UInt64",
  f64: "Float64",
  str: "String",
  nstr: "Nullable(String)",
  lcstr: "LowCardinality(String)",
  dt: "DateTime('UTC')",
};

/**
 * A string of the number `v` (SQL), with a non-ASCII last character on every tenth value, so the
 * checksum's character counts and last code points differ from byte counts and last bytes, and a
 * client must decode its strings to match it. `text` is the same in JS.
 */
const textSql = (v) => `if(${v} % 10 = 3, concat(toString(${v}), 'é'), toString(${v}))`;
const text = (n) => (n % 10 === 3 ? `${n}é` : String(n));

/** The four-column schema of `select` and `insert`. */
export const NARROW = [
  { name: "id", kind: "u64", sql: "number" },
  { name: "s", kind: "str", sql: textSql("number") },
  { name: "f", kind: "f64", sql: "number / 4" },
  { name: "t", kind: "dt", sql: `toDateTime(${BASE} + number, 'UTC')` },
];

/** The 200-column schema of `wide-select` and `wide-insert`: 40 columns of each kind. */
export const WIDE = Array.from({ length: WIDE_COLUMNS }, (_, k) => {
  const kind = KINDS[k % KINDS.length];
  const v = `(number + ${k})`;
  const sql = {
    u64: v,
    f64: `${v} / 4`,
    str: textSql(v),
    nstr: `if(${v} % 10 = 0, NULL, ${textSql(v)})`,
    lcstr: `toLowCardinality(${textSql(`(${v} % 100)`)})`,
  }[kind];
  return { name: `c${k}`, kind, sql };
});

/** The JS value of row `i` of a column, as the SQL above produces it (DateTime as epoch seconds). */
export function value(col, k, i) {
  switch (col.kind) {
    case "u64":
      return i + k;
    case "f64":
      return (i + k) / 4;
    case "str":
      return text(i + k);
    case "nstr":
      return (i + k) % 10 === 0 ? null : text(i + k);
    case "lcstr":
      return text((i + k) % 100);
    case "dt":
      return BASE + i;
  }
  throw new Error(`unknown kind ${col.kind}`);
}

/** Column `k` of the narrow schema has offset 0 in `value`; the wide schema's column k has offset k. */
export const offset = (schema, k) => (schema === WIDE ? k : 0);

export const schemaOf = (workload) => (workload.startsWith("wide") ? WIDE : NARROW);

export const tableOf = (workload) =>
  ({
    select: "chconn_bench_select",
    insert: "chconn_bench_insert",
    "wide-select": "chconn_bench_wide",
    "wide-insert": "chconn_bench_wide_insert",
  })[workload];

/** The statement a select workload runs: it reads the table filled before the timed runs. */
export const selectSql = (workload) =>
  `SELECT ${schemaOf(workload).map((c) => c.name).join(", ")} FROM ${tableOf(workload)}`;

export const createTableSql = (table, schema) =>
  `CREATE TABLE ${table} (${schema.map((c) => `${c.name} ${TYPES[c.kind]}`).join(", ")}) ` +
  "ENGINE = Memory";

/**
 * The checksum every client computes over what it read or wrote: the row count and exact sums per
 * kind of value. All sums are of integers or multiples of 1/4 below 2^51, so they are exact in a
 * float64 whatever the order the rows arrive in.
 */
export class Checksum {
  rows = 0;
  u = 0; // UInt64 values
  f = 0; // Float64 values
  sl = 0; // string lengths in UTF-16 code units (all test characters are in the BMP)
  sc = 0; // code point of each string's last character
  nul = 0; // nulls
  t = 0; // DateTime epoch seconds

  str(s) {
    this.sl += s.length;
    if (s.length > 0) this.sc += s.charCodeAt(s.length - 1);
  }

  nstr(s) {
    if (s === null) this.nul++;
    else this.str(s);
  }

  toString() {
    return `${this.u}:${this.f}:${this.sl}:${this.sc}:${this.nul}:${this.t}`;
  }
}

/** `{ rows, checksum }` of `source` (a table or a subquery), computed by the server. */
export function checksumSql(source, schema) {
  const sum = (kinds, expr) => {
    const parts = schema.filter((c) => kinds.includes(c.kind)).map((c) => `sum(${expr(c.name)})`);
    return parts.length === 0 ? "toFloat64(0)" : `toFloat64(coalesce(${parts.join(" + ")}, 0))`;
  };
  // The last character's code point, decoded from its UTF-8 bytes (BMP only: up to 3 bytes).
  const last = (n) => {
    const c = `substringUTF8(${n}, -1)`;
    const b = (i) => `toUInt32(reinterpretAsUInt8(substring(${c}, ${i}, 1)))`;
    return (
      `multiIf(empty(${n}), 0, length(${c}) = 1, ${b(1)}, ` +
      `length(${c}) = 2, bitAnd(${b(1)}, 31) * 64 + bitAnd(${b(2)}, 63), ` +
      `bitAnd(${b(1)}, 15) * 4096 + bitAnd(${b(2)}, 63) * 64 + bitAnd(${b(3)}, 63))`
    );
  };
  const nulls = schema.filter((c) => c.kind === "nstr").map((c) => `countIf(isNull(${c.name}))`);
  return (
    "SELECT toFloat64(count()) AS rows, " +
    `${sum(["u64"], (n) => n)} AS u, ${sum(["f64"], (n) => n)} AS f, ` +
    `${sum(["str", "nstr", "lcstr"], (n) => `lengthUTF8(${n})`)} AS sl, ` +
    `${sum(["str", "nstr", "lcstr"], last)} AS sc, ` +
    `toFloat64(${nulls.length === 0 ? "0" : nulls.join(" + ")}) AS nul, ` +
    `${sum(["dt"], (n) => `toUInt32(${n})`)} AS t ` +
    `FROM (${source})`
  );
}

/**
 * Epoch seconds of a `YYYY-MM-DD hh:mm:ss` DateTime('UTC') as the JSON formats print it: what a JSON
 * client must do to use the value as a time, as the core reads the UInt32 directly.
 */
export function dtSeconds(s) {
  const d = (a, n) => {
    let v = 0;
    for (let i = a; i < a + n; i++) v = v * 10 + s.charCodeAt(i) - 48;
    return v;
  };
  return Date.UTC(d(0, 4), d(5, 2) - 1, d(8, 2), d(11, 2), d(14, 2), d(17, 2)) / 1000;
}

/** Parses `node bench/clients/<name>.mjs <workload> <url> [rows]`. */
export function clientArgs(argv) {
  const [workload, url, rows] = argv.slice(2);
  if (!WORKLOADS.includes(workload) || url === undefined) {
    throw new Error(`usage: <client>.mjs <${WORKLOADS.join("|")}> <url> [rows]`);
  }
  return { workload, url, rows: rows === undefined ? FULL_ROWS[workload] : Number(rows) };
}

/** Prints the one JSON line the orchestrator reads. `cpu` is a `process.cpuUsage()` delta. */
export function report(sum, ms, cpu) {
  process.stdout.write(
    `${JSON.stringify({
      rows: sum.rows,
      checksum: sum.toString(),
      ms,
      cpuMs: (cpu.user + cpu.system) / 1000,
      peakRssBytes: process.resourceUsage().maxRSS * 1024,
    })}\n`,
  );
}

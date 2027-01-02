import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../../src/compat/index.js";
import {
  type AggregateFunctionColumn,
  createColumn,
  createPool,
  type Pool,
  StringColumn,
  UInt8Column,
  UnsupportedTypeError,
} from "../../src/index.js";
import { TRANSPORTS, urlOf } from "./transports.js";

/** [function, its argument types, its argument]; `unread` for one whose states are not read. */
const FUNCTIONS: [string, string, string, "unread"?][] = [
  ["count", "String", "toString(number)"],
  ["sum", "Int32", "toInt32(number)"],
  ["sum", "Decimal(18, 3)", "toDecimal64(number, 3)"],
  ["sum", "Nullable(Float64)", "if(number % 3 = 0, NULL, number / 2)"],
  ["avg", "UInt128", "toUInt128(number)"],
  ["min", "DateTime", "toDateTime(number)"],
  ["max", "UUID", "toUUID(concat('61f0c404-5cb3-11e7-907b-a6006ad3dba', toString(number % 10)))"],
  ["any", "String", "repeat('x', number)"],
  ["anyLast", "Nullable(String)", "if(number % 3 = 0, NULL, repeat('y', number))"],
  ["uniq", "UInt64", "number", "unread"],
  ["quantiles(0.5, 0.9)", "UInt64", "number", "unread"],
  ["groupArray", "String", "toString(number)", "unread"],
];

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

describe.each(TRANSPORTS)("AggregateFunction over %s", (transport) => {
  let pool: Pool;
  beforeAll(() => {
    pool = createPool(urlOf(transport));
  });
  afterAll(() => pool.close());

  const texts = async (sql: string): Promise<string[]> => {
    const out: string[] = [];
    for await (const b of await pool.query(sql)) {
      const c = b.column("v", StringColumn);
      for (let i = 0; i < b.rows; i++) out.push(c.at(i));
    }
    return out;
  };

  it.each(FUNCTIONS)("inserts and reads the states of %s of %s", async (fn, arg, value, unread) => {
    const i = FUNCTIONS.findIndex((f) => f[0] === fn && f[1] === arg);
    const table = `ts_aggregate_function_${transport}_${i}`;
    const type = `AggregateFunction(${fn}, ${arg})`;
    const [name, params] = fn.split("(");
    const state = `${name}State${params === undefined ? "" : `(${params}`}(${value})`;
    const source = `SELECT toUInt8(number % 7) AS k, ${state} AS s FROM numbers(100) GROUP BY k`;
    await pool.exec(`DROP TABLE IF EXISTS ${table}`);
    await pool.exec(`CREATE TABLE ${table} (k UInt8, s ${type}, a Array(${type})) ENGINE = Memory`);
    try {
      const k = new UInt8Column();
      const s = createColumn(type);
      const a = createColumn(`Array(${type})`);
      const given: string[] = [];
      const sql = `SELECT k, CAST(s AS String) AS s FROM (${source}) ORDER BY k`;
      for await (const b of await pool.query(sql)) {
        const states = b.column("s", StringColumn);
        for (let row = 0; row < b.rows; row++) {
          const v = states.bytesAt(row);
          given.push(hex(v));
          k.append(b.column("k", UInt8Column).at(row));
          s.append(v);
          a.append([v, v]);
        }
      }
      expect(given).toHaveLength(7);
      await pool.insert(`INSERT INTO ${table} (k, s, a)`, { k, s, a });

      // The server has the values of the states it gave.
      const result = (from: string) =>
        texts(`SELECT toString((k, finalizeAggregation(s))) AS v FROM (${from}) ORDER BY k`);
      const want = await result(source);
      expect(await result(`SELECT k, s FROM ${table}`)).toEqual(want);
      expect(await result(`SELECT k, a[2] AS s FROM ${table}`)).toEqual(want);

      const got: string[] = [];
      const read = async () => {
        for await (const b of await pool.query(`SELECT s, a FROM ${table} ORDER BY k`)) {
          const states = b.column("s") as AggregateFunctionColumn;
          for (let row = 0; row < b.rows; row++) {
            const v = hex(states.at(row));
            got.push(v);
            expect((b.column("a").at(row) as Uint8Array[]).map(hex)).toEqual([v, v]);
          }
        }
      };
      if (unread) {
        await expect(read()).rejects.toThrow(UnsupportedTypeError);
        await expect(read()).rejects.toThrow(/CAST\(column AS String\)/);
      } else {
        await read();
        expect(got).toEqual(given);
      }
    } finally {
      await pool.exec(`DROP TABLE ${table}`);
    }
  });

  it("types untyped rows of an insertStream by the table", async () => {
    const table = `ts_aggregate_function_stream_${transport}`;
    const type = "AggregateFunction(uniq, UInt64)";
    await pool.exec(`DROP TABLE IF EXISTS ${table}`);
    await pool.exec(`CREATE TABLE ${table} (s ${type}) ENGINE = Memory`);
    try {
      const into = transport === "tcp" ? {} : { into: [createColumn(type)] };
      const ins = await pool.insertStream(`INSERT INTO ${table} (s)`, into);
      const sql = "SELECT CAST(uniqState(number) AS String) AS s FROM numbers(50)";
      for await (const b of await pool.query(sql)) {
        if (b.rows > 0) ins.append(b.column("s", StringColumn).bytesAt(0));
      }
      await ins.end();
      expect(await texts(`SELECT toString(uniqMerge(s)) AS v FROM ${table}`)).toEqual(["50"]);
    } finally {
      await pool.exec(`DROP TABLE ${table}`);
    }
  });
});

it("the compat layer prints states over TCP as the server does", async () => {
  const query = `SELECT countState(number) AS c, sumState(toNullable(number)) AS s,
    avgState(number) AS a, maxState(toString(number)) AS m, anyState(toFixedString('é"', 3)) AS f
    FROM numbers(300) GROUP BY number % 2 ORDER BY number % 2`;
  const texts: string[] = [];
  for (const transport of TRANSPORTS) {
    const client = createClient({ url: urlOf(transport) });
    try {
      for (const format of ["JSONEachRow", "JSONCompactEachRow"] as const) {
        texts.push(await (await client.query({ query, format })).text());
      }
    } finally {
      await client.close();
    }
  }
  expect(texts.slice(0, 2)).toEqual(texts.slice(2));
});

import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import type { Column } from "../../src/columns/column.js";
import { createColumn } from "../../src/columns/factory.js";
import { ConnectionError, DecodeError } from "../../src/errors.js";
import { TRANSPORTS, urlOf } from "./transports.js";

// Variant, Dynamic and JSON need no setting on 25.8, 26.3 or 26.8. At this client's protocol
// revision every server sends the Dynamic V1 and JSON V1 serializations, over TCP and HTTP.

const conns: Connection[] = [];

afterEach(async () => {
  for (const c of conns.splice(0)) await c.close();
});

async function rows(conn: Connection, sql: string, settings = {}): Promise<unknown[][]> {
  const out: unknown[][] = [];
  for await (const b of await conn.query(sql, { settings })) {
    for (let i = 0; i < b.rows; i++) out.push(b.columns.map((c) => c.at(i)));
  }
  return out;
}

function col(type: string, values: unknown[]): Column<unknown> {
  const c = createColumn(type);
  for (const v of values) c.append(v);
  return c;
}

describe.each(TRANSPORTS)("Variant, Dynamic and JSON over %s (integration)", (transport) => {
  async function open(): Promise<Connection> {
    const conn = await connect(parseConnectionUrl(urlOf(transport)));
    conns.push(conn);
    return conn;
  }

  it("selects Variant", async () => {
    const conn = await open();
    expect(
      await rows(
        conn,
        `SELECT CAST(v AS Variant(String, UInt64, Array(UInt8))) FROM VALUES('v Nullable(String)',
          NULL, 'hello', '18446744073709551615', '[1,2]') ORDER BY v NULLS FIRST`,
      ),
    ).toEqual([
      [null],
      [{ type: "UInt64", value: 18446744073709551615n }],
      [{ type: "Array(UInt8)", value: [1, 2] }],
      [{ type: "String", value: "hello" }],
    ]);
  });

  it("selects Dynamic, with values in the shared variant", async () => {
    const conn = await open();
    const t = `chconn_ts_dynamic_shared_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(`CREATE TABLE ${t} (id UInt8, d Dynamic(max_types=1)) ENGINE = Memory`);
    // One block of many types: those beyond the first are in the shared variant.
    await conn.exec(
      `INSERT INTO ${t} SELECT 0, 1::Int64::Dynamic UNION ALL SELECT 1, 'a'::Dynamic
        UNION ALL SELECT 2, [1.5, 2]::Array(Float64)::Dynamic UNION ALL SELECT 3, NULL::Dynamic
        UNION ALL SELECT 4, toDate('2020-01-02')::Dynamic
        UNION ALL SELECT 5, (1, 'b')::Tuple(a Int8, b String)::Dynamic
        UNION ALL SELECT 6, map('k', 2)::Map(String, UInt8)::Dynamic
        UNION ALL SELECT 7, toDecimal32(-1.25, 2)::Dynamic UNION ALL SELECT 8, toIPv4('1.2.3.4')::Dynamic`,
      { settings: { max_block_size: 100, max_insert_threads: 1 } },
    );
    const got = await rows(conn, `SELECT d FROM ${t} ORDER BY id`);
    expect(got.map((r) => r[0])).toEqual([
      { type: "Int64", value: 1n },
      { type: "String", value: "a" },
      { type: "Array(Float64)", value: [1.5, 2] },
      null,
      { type: "Date", value: new Date("2020-01-02T00:00:00Z") },
      { type: "Tuple(a Int8, b String)", value: { a: 1, b: "b" } },
      { type: "Map(String, UInt8)", value: new Map([["k", 2]]) },
      { type: "Decimal(9, 2)", value: "-1.25" },
      { type: "IPv4", value: "1.2.3.4" },
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("selects JSON with typed, dynamic and shared data paths", async () => {
    const conn = await open();
    const got = await rows(
      conn,
      `SELECT CAST(s AS JSON(a.b UInt32, max_dynamic_paths=1)) FROM VALUES('s String',
        '{"a":{"b":7},"c":"x","d":[1,2]}', '{"e":{"f":-1.5},"g":true}', '{}') ORDER BY s`,
    );
    expect(got).toEqual([
      [{ a: { b: 7 }, c: "x", d: [1n, 2n] }],
      [{ a: { b: 0 }, e: { f: -1.5 }, g: true }],
      [{ a: { b: 0 } }],
    ]);
  });

  it("keeps a JSON value and the paths below it, wherever the server stores them", async () => {
    const conn = await open();
    const doc = `'{"a":1,"a.b":2,"a.c":{"d":"x"}}'`;
    const want = { a: 1n, "a.b": 2n, "a.c.d": "x" };
    for (const type of ["JSON", "JSON(max_dynamic_paths=1)", "JSON(max_dynamic_paths=0)"]) {
      const got = await rows(
        conn,
        `SELECT ${doc}::${type}, ['{"o":${doc.slice(1, -1)}}']::Array(JSON)`,
      );
      expect(got).toEqual([[want, [{ o: want }]]]);
    }
  });

  it("selects the types nested in Array, Tuple and Map", async () => {
    const conn = await open();
    const got = await rows(
      conn,
      `SELECT [1::Variant(String, UInt8), 'a'::Variant(String, UInt8), NULL],
        (1, 'x')::Tuple(Int8, Dynamic),
        map('k', '{"p":1}')::Map(String, JSON), ['{"q":"r"}']::Array(JSON)`,
    );
    expect(got).toEqual([
      [
        [{ type: "UInt8", value: 1 }, { type: "String", value: "a" }, null],
        [1, { type: "String", value: "x" }],
        new Map([["k", { p: 1n }]]),
        [{ q: "r" }],
      ],
    ]);
  });

  it("inserts each type into a table and reads it back", async () => {
    const conn = await open();
    const t = `chconn_ts_vdj_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(
      `CREATE TABLE ${t} (id UInt8, v Variant(String, UInt64, Array(UInt8)), d Dynamic,
        dm Dynamic(max_types=1), j JSON(a.b UInt32, n Nullable(String)), av Array(Variant(String, Int8)),
        td Tuple(x Int8, y Dynamic), mj Map(String, JSON)) ENGINE = MergeTree ORDER BY id`,
    );
    const when = new Date("2024-05-06T07:08:09.123Z");
    await conn.insert(`INSERT INTO ${t} VALUES`, {
      id: col("UInt8", [0, 1, 2]),
      v: col("Variant(String, UInt64, Array(UInt8))", [
        null,
        { type: "String", value: "hello" },
        { type: "Array(UInt8)", value: [1, 2] },
      ]),
      d: col("Dynamic", [
        { type: "Int64", value: -1n },
        null,
        { type: "Map(String, Array(Nullable(Int32)))", value: new Map([["k", [1, null]]]) },
      ]),
      dm: col("Dynamic(max_types=1)", [
        { type: "String", value: "s" },
        { type: "Float64", value: 2.5 },
        { type: "Bool", value: true },
      ]),
      j: col("JSON(a.b UInt32, n Nullable(String))", [
        { a: { b: 7, c: "x" }, n: "y", big: 1n << 63n, when },
        {},
        { list: [1, 2.5], words: ["a", "b"], deep: { er: { est: false } }, skipped: null },
      ]),
      av: col("Array(Variant(String, Int8))", [
        [],
        [{ type: "Int8", value: -3 }, null, { type: "String", value: "z" }],
        [null],
      ]),
      td: col("Tuple(x Int8, y Dynamic)", [
        { x: 1, y: null },
        { x: 2, y: { type: "String", value: "q" } },
        { x: 3, y: { type: "UUID", value: "00000000-0000-0000-0000-000000000001" } },
      ]),
      mj: col("Map(String, JSON)", [
        new Map(),
        new Map([["k", { p: 1, q: { r: "s" } }]]),
        new Map([
          ["a", {}],
          ["b", { z: [] }],
        ]),
      ]),
    });
    const got = await rows(conn, `SELECT * EXCEPT id FROM ${t} ORDER BY id`);
    expect(got).toEqual([
      [
        null,
        { type: "Int64", value: -1n },
        { type: "String", value: "s" },
        { a: { b: 7, c: "x" }, n: "y", big: 1n << 63n, when },
        [],
        { x: 1, y: null },
        new Map(),
      ],
      [
        { type: "String", value: "hello" },
        null,
        { type: "Float64", value: 2.5 },
        { a: { b: 0 } },
        [{ type: "Int8", value: -3 }, null, { type: "String", value: "z" }],
        { x: 2, y: { type: "String", value: "q" } },
        new Map([["k", { p: 1n, q: { r: "s" } }]]),
      ],
      [
        { type: "Array(UInt8)", value: [1, 2] },
        { type: "Map(String, Array(Nullable(Int32)))", value: new Map([["k", [1, null]]]) },
        { type: "Bool", value: true },
        { a: { b: 0 }, list: [1, 2.5], words: ["a", "b"], deep: { er: { est: false } } },
        [null],
        { x: 3, y: { type: "UUID", value: "00000000-0000-0000-0000-000000000001" } },
        new Map([
          ["a", {}],
          ["b", { z: [] }],
        ]),
      ],
    ]);
    // The server's own view of what was stored.
    expect(
      await rows(
        conn,
        `SELECT variantType(v), dynamicType(d), dynamicType(dm),
          dynamicType(j.big), dynamicType(j.when), dynamicType(j.list), toJSONString(j)
          FROM ${t} ORDER BY id`,
      ),
    ).toEqual([
      [
        "None",
        "Int64",
        "String",
        "UInt64",
        "DateTime64(3)",
        "None",
        '{"a":{"b":7,"c":"x"},"big":9223372036854775808,"n":"y","when":"2024-05-06 07:08:09.123"}',
      ],
      ["String", "None", "Float64", "None", "None", "None", '{"a":{"b":0},"n":null}'],
      [
        "Array(UInt8)",
        "Map(String, Array(Nullable(Int32)))",
        "Bool",
        "None",
        "None",
        "Array(Float64)",
        '{"a":{"b":0},"deep":{"er":{"est":false}},"list":[1,2.5],"n":null,"words":["a","b"]}',
      ],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("reads blocks whose Dynamic types and JSON paths differ, also into reused columns", async () => {
    const conn = await open();
    const sql = `SELECT number::UInt8 AS n,
      multiIf(number = 0, 1::Int64::Dynamic, number = 1, 'a'::Dynamic, [1.5]::Array(Float64)::Dynamic) AS d,
      multiIf(number = 0, '{"a":1}', number = 1, '{"b":{"c":"x"}}', '{"a":"s","d":[1]}')::JSON AS j
      FROM numbers(3) ORDER BY n`;
    const settings = { max_block_size: 1 };
    const want = [
      [0, { type: "Int64", value: 1n }, { a: 1n }],
      [1, { type: "String", value: "a" }, { b: { c: "x" } }],
      [2, { type: "Array(Float64)", value: [1.5] }, { a: "s", d: [1n] }],
    ];
    expect(await rows(conn, sql, settings)).toEqual(want);
    const into = [createColumn("UInt8"), createColumn("Dynamic"), createColumn("JSON")];
    const got: unknown[][] = [];
    let blocks = 0;
    for await (const b of await conn.query(sql, { settings, into })) {
      blocks++;
      expect(b.columns).toEqual(into);
      for (let i = 0; i < b.rows; i++) got.push(b.columns.map((c) => c.at(i)));
    }
    expect(blocks).toBe(3);
    expect(got).toEqual(want);
  });

  it("selects JSON values held in JSON shared data and Dynamic shared variants", async () => {
    const conn = await open();
    expect(
      await rows(
        conn,
        `SELECT '{"a":[{"b":1},{"c":["x"]}],"d":{"e":1}}'::JSON(max_dynamic_paths=0),
          map('k', 'v'::Dynamic, 'n', NULL::Dynamic)::Dynamic(max_types=0)`,
      ),
    ).toEqual([
      [
        { a: [{ b: 1n }, { c: ["x"] }], d: { e: 1n } },
        {
          type: "Map(String, Dynamic)",
          value: new Map<string, unknown>([
            ["k", { type: "String", value: "v" }],
            ["n", null],
          ]),
        },
      ],
    ]);
  });

  it("inserts into a JSON typed path named SKIP, and infers integers past Int64", async () => {
    const conn = await open();
    const t = `chconn_ts_json_skip_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(`CREATE TABLE ${t} (j JSON(\`SKIP\` UInt8)) ENGINE = Memory`);
    const j = createColumn("JSON(`SKIP` UInt8)");
    expect(j.type).toBe("JSON(`SKIP` UInt8)");
    j.append({ SKIP: 3, big: 2 ** 63, huge: 1e20, list: [1, 2 ** 63] });
    await conn.insert(`INSERT INTO ${t} VALUES`, { j });
    expect(
      await rows(
        conn,
        `SELECT j, dynamicType(j.big), dynamicType(j.huge), dynamicType(j.list) FROM ${t}`,
      ),
    ).toEqual([
      [
        { SKIP: 3, big: 1n << 63n, huge: 1e20, list: [1n, 1n << 63n] },
        "UInt64",
        "Float64",
        "Array(UInt64)",
      ],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("throws DecodeError for the flattened and string serializations", async () => {
    // A decode error leaves the connection unusable: a fresh one for each query.
    const flat = { output_format_native_use_flattened_dynamic_and_json_serialization: 1 };
    for (const [sql, settings, message] of [
      ["SELECT 1::Dynamic", flat, /flattened Dynamic/],
      [`SELECT '{"a":1}'::JSON`, flat, /flattened JSON/],
      [`SELECT '{"a":1}'::JSON`, { output_format_native_write_json_as_string: 1 }, /JSON string/],
    ] as const) {
      let err = await rows(await open(), sql, settings).catch((e: unknown) => e);
      // HTTP reports a DecodeError met before the body ended as the cause of a ConnectionError.
      if (err instanceof ConnectionError) err = err.cause;
      expect(err).toBeInstanceOf(DecodeError);
      expect((err as Error).message).toMatch(message);
    }
  });

  it("rejects Nullable of these types, as the server does", async () => {
    const conn = await open();
    for (const type of ["Nullable(Variant(String))", "Nullable(Dynamic)", "Nullable(JSON)"]) {
      await expect(rows(conn, `SELECT CAST(NULL AS ${type})`)).rejects.toThrow();
      expect(() => createColumn(type)).toThrow(DecodeError);
    }
  });
});

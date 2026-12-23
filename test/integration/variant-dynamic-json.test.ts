import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "../../src/client/channel.js";
import { parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import type { Column } from "../../src/columns/column.js";
import { DynamicColumn } from "../../src/columns/dynamic.js";
import { createColumn } from "../../src/columns/factory.js";
import { inferJsonValue } from "../../src/columns/json.js";
import { encodeSharedValue, SharedVariantColumn } from "../../src/columns/shared-variant.js";
import { sharedValueWriter } from "../../src/columns/shared-write.js";
import { quote } from "../../src/columns/type-parser.js";
import type { VariantColumn } from "../../src/columns/variant.js";
import { ConnectionError, DecodeError } from "../../src/errors.js";
import { ByteReader, ByteWriter } from "../../src/internal/bytes.js";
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

const rowsOf = (c: Column<unknown>): unknown[] =>
  Array.from({ length: c.length }, (_, i) => c.at(i));

/** Row `i` of a JSON column: paths in every row, in some, and below another. */
function pastLimitRow(i: number): Record<string, unknown> {
  return {
    id: i,
    [`k${i % 7}`]: 0 - i, // no -0, which is a Float64
    ...(i % 2 === 0 && { s: ["x", 'y"q\\', "é"][i % 3] }),
    ...(i % 3 === 0 && { o: { f: i + 0.5, b: i % 2 === 1 } }),
    ...(i % 5 === 0 && { arr: [i, -1] }),
  };
}

async function expectSaneMemory(conn: Connection): Promise<void> {
  const got = await rows(conn, "SELECT value FROM system.metrics WHERE metric = 'MemoryTracking'");
  expect(got).toHaveLength(1);
  expect(Number(got[0]?.[0])).toBeLessThan(16 * 2 ** 30);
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

  it("round-trips geo and time members of a Variant and a Dynamic", async () => {
    const conn = await open();
    const ring = [
      [1.5, -2],
      [3, 4],
    ];
    const at = new Date("2024-02-03T04:05:06.789Z");
    const members: [type: string, value: unknown][] = [
      ["Point", [1.5, -2]],
      ["Ring", ring],
      ["LineString", ring.slice(1)],
      ["MultiLineString", [ring, []]],
      ["Polygon", [ring, [[0, 1]]]],
      ["MultiPolygon", [[ring], [[[5, 6]]]]],
      ["Array(Point)", ring],
      ["Tuple(Float64, Float64)", [7, 8]],
      ["Date", new Date("2024-02-03T00:00:00Z")],
      ["DateTime('UTC')", new Date("2024-02-03T04:05:06Z")],
      ["DateTime64(3, 'UTC')", at],
      ["Bool", true],
      ["Int64", 1n],
    ];
    // Each type twice, the second time in another order.
    const values = [...members, ...[...members].reverse()].map(([type, value]) => ({
      type,
      value,
    }));
    const t = `chconn_ts_geo_members_${transport}`;
    for (const type of [`Variant(${members.map(([m]) => m).join(", ")})`, "Dynamic"]) {
      await conn.exec(`DROP TABLE IF EXISTS ${t}`);
      await conn.exec(`CREATE TABLE ${t} (id UInt8, v ${type}) ENGINE = Memory`, {
        settings: { allow_suspicious_variant_types: 1 },
      });
      await conn.insert(`INSERT INTO ${t}`, {
        id: col("UInt8", [...values.keys()]),
        v: col(type, values),
      });
      const name = type === "Dynamic" ? "dynamicType(v)" : "toString(variantType(v))";
      expect(await rows(conn, `SELECT v, ${name} FROM ${t} ORDER BY id`)).toEqual(
        values.map((v) => [v, v.type]),
      );
      // The server's own reading of a member, not only this client's.
      expect(
        await rows(conn, `SELECT toString(v) FROM ${t} WHERE id IN (1, 4) ORDER BY id`),
      ).toEqual([["[(1.5,-2),(3,4)]"], ["[[(1.5,-2),(3,4)],[(0,1)]]"]]);
    }
    await conn.exec(`DROP TABLE ${t}`);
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

  // A server sorts the types by their names as it writes them, some names in back quotes.
  it.each([
    ["Variant(Tuple(a UInt8), Tuple(`table` UInt8), Tuple(z UInt8))"],
    ["Variant(Tuple(`Distinct` UInt8), Tuple(B UInt8), Array(Tuple(`all` UInt8)))"],
  ])("stores the values of %s as those of their types", async (type) => {
    const conn = await open();
    const t = `chconn_ts_quoted_${transport}`;
    const settings = { allow_suspicious_variant_types: 1 };
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(`CREATE TABLE ${t} (id UInt8, v ${type}) ENGINE = Memory`, { settings });
    const types = (createColumn(type) as VariantColumn).variants.map((c) => c.type);
    const values = [...types, ...types].map((type, i) => {
      const name = /(\w+)`? UInt8/.exec(type)?.[1] as string;
      const value = { [name]: i };
      return { type, value: type.startsWith("Array") ? [value] : value };
    });
    const ids = values.map((_, i) => i);
    await conn.insert(`INSERT INTO ${t}`, { id: col("UInt8", ids), v: col(type, values) });
    const sql = `SELECT CAST(variantType(v), 'String'), toString(v), v FROM ${t} ORDER BY id`;
    const got = await rows(conn, sql);
    expect(got.map((r) => r[0])).toEqual(values.map((v) => v.type));
    expect(got.map((r) => /\d+/.exec(r[1] as string)?.[0])).toEqual(ids.map(String));
    expect(got.map((r) => r[2])).toEqual(values);
    await conn.exec(`DROP TABLE ${t}`);
  });

  // Versions differ in the back quotes of `from`, `select` and `values`.
  it.each([
    [["Tuple(from UInt8)", "Tuple(a UInt8)"]],
    [["Tuple(a UInt8)", "Tuple(from UInt8)"]],
    [["Tuple(`select` UInt8)", "Tuple(a UInt8)", "Tuple(FROM UInt8)"]],
    [["Tuple(z Tuple(a UInt8))", "Tuple(z Tuple(Values UInt8))"]],
    [["Array(Variant(String, Tuple(from UInt8)))", "Array(Tuple(a UInt8))"]],
    [["Tuple(from UInt8)"]],
  ])("stores Dynamic values of types that versions order differently: %j", async (types) => {
    const conn = await open();
    const t = `chconn_ts_dynamic_order_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(`CREATE TABLE ${t} (id UInt8, v Dynamic) ENGINE = Memory`);
    const values = [...types, ...types].map((type, i) => {
      const name = /(\w+)`? UInt8/.exec(type)?.[1] as string;
      let value: unknown = { [name]: i };
      if (type.startsWith("Tuple(z")) value = { z: value };
      if (type.includes("Variant")) value = { type: "Tuple(from UInt8)", value };
      return { type, value: type.startsWith("Array") ? [value] : value };
    });
    const ids = values.map((_, i) => i);
    await conn.insert(`INSERT INTO ${t}`, { id: col("UInt8", ids), v: col("Dynamic", values) });
    const sql = `SELECT CAST(dynamicType(v), 'String'), toString(v), v FROM ${t} ORDER BY id`;
    const got = await rows(conn, sql);
    const bare = (type: unknown): string => (type as string).replaceAll("`", "");
    expect(got.map((r) => bare(r[0]))).toEqual(types.concat(types).map(bare));
    expect(got.map((r) => /\d+/.exec(r[1] as string)?.[0])).toEqual(ids.map(String));
    // The types as this driver names them.
    expect(got.map((r) => r[2])).toEqual(rowsOf(col("Dynamic", values)));
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("refuses a Dynamic block with the order of another server version", async () => {
    const conn = await open();
    const t = `chconn_ts_dynamic_sent_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(`CREATE TABLE ${t} (v Dynamic) ENGINE = Memory`);
    const { major, minor } = conn.serverInfo;
    /** Reads a block with these types, a value of each. */
    const block = (names: string[]): DynamicColumn => {
      const w = new ByteWriter();
      w.u64(1n);
      w.uvarint(2);
      w.uvarint(2);
      for (const n of names) w.string(n);
      w.u64(0n);
      w.bytes(Uint8Array.of(1, 2, 7, 8));
      const v = new DynamicColumn();
      const r = new ByteReader(w.finish());
      v.readPrefix(r);
      v.decode(r, 2);
      return v;
    };
    const old = block(["Tuple(a UInt8)", "Tuple(from UInt8)"]);
    const quoted = block(["Tuple(`from` UInt8)", "Tuple(a UInt8)"]);
    const [own, other] = major * 100 + minor >= 2608 ? [quoted, old] : [old, quoted];
    await conn.insert(`INSERT INTO ${t}`, { v: own });
    const got = await rows(
      conn,
      `SELECT v FROM ${t} ORDER BY toUInt8OrZero(extract(toString(v), '\\\\d'))`,
    );
    expect(got.flat()).toEqual(rowsOf(own));
    await expect(conn.insert(`INSERT INTO ${t}`, { v: other })).rejects.toThrow(
      /column "v": server .* orders these types differently/,
    );
  });

  // 24.8 writes the path without quotes, and reads that as the keyword.
  it("reads and writes back a typed JSON path skip", async () => {
    const conn = await open();
    const settings = { allow_experimental_json_type: 1 };
    const t = `chconn_ts_json_skip_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    const type = "JSON(`skip` UInt8, SKIP b)";
    await conn.exec(`CREATE TABLE ${t} (j ${type}) ENGINE = Memory`, { settings });
    const j = createColumn(type);
    j.append({ skip: 7, a: 1, b: 2 });
    await conn.insert(`INSERT INTO ${t}`, { j }, { settings });
    let read: Column<unknown> | undefined;
    for await (const b of await conn.query(`SELECT j FROM ${t}`, { settings })) read = b.columns[0];
    expect(read?.type).toBe(type);
    expect(read?.at(0)).toEqual({ skip: 7, a: 1n });
    await conn.insert(`INSERT INTO ${t}`, { j: read as Column<unknown> }, { settings });
    const got = await rows(conn, `SELECT toString((j.skip, j.a::Int64)) FROM ${t}`, settings);
    expect(got).toEqual([["(7,1)"], ["(7,1)"]]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("encodes shared data values as the server does", async () => {
    const conn = await open();
    for (const [expr, value] of [
      ["'é\\'x'", "é'x"],
      ["''", ""],
      ["true", true],
      ["CAST(-5 AS Int64)", -5],
      ["toUInt64('18446744073709551615')", (1n << 64n) - 1n],
      ["toFloat64(-2.25)", -2.25],
      ["toFloat64('-0')", -0],
      ["toDateTime64('2024-05-06 07:08:09.123', 3)", new Date("2024-05-06T07:08:09.123Z")],
      ["CAST([1, -2] AS Array(Int64))", [1, -2]],
      ["CAST([] AS Array(String))", []],
      ["CAST([['a'], [], ['b', 'c']] AS Array(Array(String)))", [["a"], [], ["b", "c"]]],
    ] as const) {
      const d = new DynamicColumn("Dynamic(max_types=0)");
      const sql = `SELECT CAST(${expr} AS Dynamic(max_types=0))`;
      for await (const b of await conn.query(sql, { into: [d] })) expect(b.rows).toBe(1);
      const shared = d.variant.variants.find((c) => c instanceof SharedVariantColumn);
      expect(shared?.length, expr).toBe(1);
      expect(shared?.inner.bytesAt(0), expr).toEqual(encodeSharedValue(inferJsonValue(value)));
    }
  });

  it("writes back a path that is not valid UTF-8 with its own bytes", async () => {
    const conn = await open();
    const t = `chconn_ts_json_bytes_${transport}`;
    const type = "JSON(max_dynamic_paths=1)";
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(`CREATE TABLE ${t} (j ${type}) ENGINE = Memory`);
    // The server refuses such a path in JSON text, not in Native: patch the bytes of valid ones.
    const w = new ByteWriter();
    const source = col(type, [{ aX: 1, bX: 2 }]);
    source.writePrefix(w);
    source.encode(w);
    const bytes = w.finish().map((b) => (b === 0x58 ? 0xff : b));
    const j = createColumn(type);
    const r = new ByteReader(bytes);
    j.readPrefix(r);
    j.decode(r, 1);
    await conn.insert(`INSERT INTO ${t} VALUES`, { j });
    const read = createColumn(type);
    for await (const b of await conn.query(`SELECT j FROM ${t}`, { into: [read] })) {
      expect(b.rows).toBe(1);
    }
    await conn.insert(`INSERT INTO ${t} VALUES`, { j: read });
    const paths = "SELECT arrayMap(p -> hex(p), arraySort(JSONAllPaths(j)))";
    const want = [["61FF", "62FF"]];
    expect(await rows(conn, `${paths} FROM ${t}`)).toEqual([want, want]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("moves values of every type to shared data as the server encodes them", async () => {
    const conn = await open();
    const point = "(1.5, 2)::Point";
    const settings = { enable_time_time64_type: 1, allow_suspicious_low_cardinality_types: 1 };
    for (const expr of [
      "[1, NULL]::Array(Nullable(Int32))",
      "['a', NULL, 'a', 'b']::Array(LowCardinality(Nullable(String)))",
      "['b', 'b']::Array(LowCardinality(String))",
      "map('k', [1, 2], 'l', [])::Map(String, Array(UInt8))",
      "(1, 'x')::Tuple(a Int8, `b c` String)",
      "(1, tuple())::Tuple(UInt64, Tuple())",
      "[(1, 'x')]::Nested(a Int8, b String)",
      point,
      `[${point}]::Ring`,
      `[${point}]::LineString`,
      `[[${point}]]::Polygon`,
      `[[[${point}]]]::MultiPolygon`,
      `[${point}]::Array(Point)`,
      "['v'::Variant(Int8, String), NULL]::Array(Variant(Int8, String))",
      "[1::Int8::Dynamic(max_types=3), NULL]::Array(Dynamic(max_types=3))",
      "'a'::Enum8('a' = -1, 'b' = 2)",
      "'a'::Enum16('a' = 300)",
      "toDecimal32(-1.25, 2)",
      "toDecimal64(-1.25, 2)",
      "toDecimal128(-1.25, 2)",
      "toDecimal256(-1.25, 2)",
      "toDateTime('2024-05-06 07:08:09')",
      "toDateTime('2024-05-06 07:08:09', 'Asia/Tokyo')",
      "toDateTime64('2024-05-06 07:08:09.123456789', 9)",
      "toDateTime64('2024-05-06 07:08:09.123456789', 9, 'Asia/Tokyo')",
      "toDate('2024-05-06')",
      "toDate32('1950-05-06')",
      "'12:13:14'::Time",
      "'12:13:14.123'::Time64(3)",
      "toFixedString('\\xff\\0a', 3)",
      "unhex('ff00')",
      "INTERVAL 3 DAY",
      "toInt256(-5)",
      "toUInt128(5)",
      "toFloat32(1.5)",
      "toBFloat16(1.5)",
      "toUUID('00112233-4455-6677-8899-aabbccddeeff')",
      "toIPv4('1.2.3.4')",
      "toIPv6('::1')",
      `'{"a":1,"b":{"c":"x"},"d":[1]}'::JSON(max_dynamic_paths=1, a UInt8, SKIP s, SKIP REGEXP '^r')`,
      `['{"b":1}', '{}']::Array(JSON(max_dynamic_types=3))`,
    ]) {
      const own = new DynamicColumn();
      const shared = new DynamicColumn("Dynamic(max_types=0)");
      const sql = `SELECT (${expr})::Dynamic, (${expr})::Dynamic(max_types=0)`;
      for await (const b of await conn.query(sql, { settings, into: [own, shared] })) {
        expect(b.rows).toBe(1);
      }
      const bytes = shared.variant.variants.find((c) => c instanceof SharedVariantColumn)?.inner;
      const w = new ByteWriter();
      sharedValueWriter(own)(w, 0);
      expect(Buffer.from(w.finish()).toString("hex"), expr).toBe(
        Buffer.from(bytes?.bytesAt(0) ?? []).toString("hex"),
      );
    }
  });

  it("writes Variant and Dynamic members with an Enum's values in any order", async () => {
    const conn = await open();
    const [a, b] = ["Enum8('a' = 1, 'b' = -2)", "Enum8('b' = 1, 'a' = -2)"];
    const [sortedA, sortedB] = ["Enum8('b' = -2, 'a' = 1)", "Enum8('a' = -2, 'b' = 1)"];
    const variant = `Variant(${a}, ${b})`;
    const values = [
      { type: a, value: "a" },
      { type: b, value: "a" },
      { type: b, value: "b" },
    ];
    // A path of such a Variant, past the limit of the JSON type it is written in.
    const path = col("Dynamic", [{ type: `Array(${variant})`, value: values }]);
    const w = new ByteWriter();
    w.u64(0n);
    w.uvarint(1);
    w.uvarint(1);
    w.string("p");
    path.writePrefix(w);
    path.encode(w);
    w.u64(0n);
    const one = createColumn("JSON(max_dynamic_paths=0)");
    const r = new ByteReader(w.finish().slice());
    one.readPrefix(r);
    one.decode(r, 1);
    const t = `chconn_ts_enum_order_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(
      `CREATE TABLE ${t} (v Array(${variant}), d Array(Dynamic), j JSON(max_dynamic_paths=0))
      ENGINE = Memory`,
      { settings: { allow_suspicious_variant_types: 1 } },
    );
    await conn.insert(`INSERT INTO ${t} VALUES`, {
      v: col(`Array(${variant})`, [values]),
      d: col("Array(Dynamic)", [values]),
      j: one,
    });
    const text = [
      ["a", sortedA],
      ["a", sortedB],
      ["b", sortedB],
    ];
    expect(
      await rows(
        conn,
        `SELECT arrayMap(x -> (toString(x), variantType(x)), v),
          arrayMap(x -> (toString(x), dynamicType(x)), d), toJSONString(j) FROM ${t}`,
      ),
    ).toEqual([[text, text, '{"p":["a","a","b"]}']]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  it("reads and writes a SimpleAggregateFunction as a shared value", async () => {
    const conn = await open();
    const uniq = "SimpleAggregateFunction(groupUniqArrayArray(300), Array(UInt8))";
    const sum = "SimpleAggregateFunction(sum, UInt64)";
    const read = await rows(
      conn,
      `SELECT CAST(CAST(3 AS ${sum}) AS Dynamic(max_types=0)), CAST(CAST([5] AS ${uniq}) AS Dynamic(max_types=0))`,
    );
    expect(read).toEqual([
      [
        { type: sum, value: 3n },
        { type: uniq, value: [5] },
      ],
    ]);
    // Paths read as the server would send them, past the limit of the type they are written in.
    const w = new ByteWriter();
    w.u64(0n);
    w.uvarint(2);
    w.uvarint(2);
    w.string("a");
    w.string("b");
    const paths = [col("Dynamic", [read[0]?.[0]]), col("Dynamic", [read[0]?.[1]])];
    for (const c of paths) c.writePrefix(w);
    for (const c of paths) c.encode(w);
    w.u64(0n);
    const j = createColumn("JSON(max_dynamic_paths=0)");
    const r = new ByteReader(w.finish().slice());
    j.readPrefix(r);
    j.decode(r, 1);
    const t = `chconn_ts_json_simple_aggregate_${transport}`;
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(
      `CREATE TABLE ${t} (j JSON(max_dynamic_paths=0)) ENGINE = MergeTree ORDER BY ()`,
    );
    await conn.insert(`INSERT INTO ${t} VALUES`, { j });
    expect(
      await rows(conn, `SELECT j, JSONAllPathsWithTypes(j), JSONSharedDataPaths(j) FROM ${t}`),
    ).toEqual([
      [
        { a: 3n, b: [5] },
        new Map([
          ["a", sum],
          ["b", uniq],
        ]),
        ["a", "b"],
      ],
    ]);
    await conn.exec(`DROP TABLE ${t}`);
  });

  for (const engine of ["Memory", "MergeTree ORDER BY id"]) {
    it.each([0, 1, 3, 1024])(
      `inserts blocks with more JSON paths than max_dynamic_paths=%i into ${engine}`,
      async (limit) => {
        const conn = await open();
        const type = limit === 1024 ? "JSON" : `JSON(max_dynamic_paths=${limit})`;
        const types = [
          "UInt32",
          type,
          `Array(${type})`,
          `Map(String, ${type})`,
          `Tuple(x ${type})`,
        ] as const;
        const t = `chconn_ts_json_past_${transport}`;
        for (const name of ["ours", "ref"]) {
          await conn.exec(`DROP TABLE IF EXISTS ${t}_${name}`);
          await conn.exec(
            `CREATE TABLE ${t}_${name} (id ${types[0]}, j ${types[1]}, a ${types[2]}, m ${types[3]},
            t ${types[4]}) ENGINE = ${engine}`,
          );
        }
        const ids = [...Array(120).keys()];
        const ins = await conn.insertStream(`INSERT INTO ${t}_ours VALUES`);
        for (const block of [ids.slice(0, 40), ids.slice(40, 80), ids.slice(80)]) {
          await ins.write({
            id: col(types[0], block),
            j: col(types[1], block.map(pastLimitRow)),
            a: col(
              types[2],
              block.map((i) => [pastLimitRow(i), pastLimitRow(i + 1000)]),
            ),
            m: col(
              types[3],
              block.map((i) => new Map([["k", pastLimitRow(i)]])),
            ),
            t: col(
              types[4],
              block.map((i) => ({ x: pastLimitRow(i + 1000) })),
            ),
          });
        }
        await ins.end();
        // The same rows as JSON text, which the server parses.
        await conn.exec(`DROP TABLE IF EXISTS ${t}_text`);
        await conn.exec(`CREATE TABLE ${t}_text (id UInt32, s String, s2 String) ENGINE = Memory`);
        await conn.insert(`INSERT INTO ${t}_text VALUES`, {
          id: col("UInt32", ids),
          s: col(
            "String",
            ids.map((i) => JSON.stringify(pastLimitRow(i))),
          ),
          s2: col(
            "String",
            ids.map((i) => JSON.stringify(pastLimitRow(i + 1000))),
          ),
        });
        await conn.exec(
          `INSERT INTO ${t}_ref SELECT id, s::${type}, [s::${type}, s2::${type}],
          map('k', s::${type}), tuple(s2::${type}) FROM ${t}_text`,
        );
        if (engine !== "Memory") {
          for (const name of ["ours", "ref"]) await conn.exec(`OPTIMIZE TABLE ${t}_${name} FINAL`);
        }
        const jsons = ["j", "a[1]", "a[2]", "m['k']", "t.x"];
        // The server reads every array as one of Nullable elements.
        const view = (name: string) =>
          rows(
            conn,
            `SELECT id, ${jsons.map((j) => `toJSONString(${j}), replaceAll(toString(JSONAllPathsWithTypes(${j})), 'Nullable(Int64)', 'Int64')`).join(", ")},
            arraySort(arrayConcat(JSONDynamicPaths(j), JSONSharedDataPaths(j)))
            FROM ${t}_${name} ORDER BY id`,
          );
        const ours = await view("ours");
        expect(ours).toHaveLength(120);
        expect(ours).toEqual(await view("ref"));
        const dynamic = await rows(conn, `SELECT max(length(JSONDynamicPaths(j))) FROM ${t}_ours`);
        expect(Number(dynamic[0]?.[0])).toBeLessThanOrEqual(limit);
        expect(await rows(conn, `SELECT j FROM ${t}_ours ORDER BY id`)).toEqual(
          await rows(conn, `SELECT j FROM ${t}_ref ORDER BY id`),
        );
        for (const name of ["ours", "ref", "text"]) await conn.exec(`DROP TABLE ${t}_${name}`);
        await expectSaneMemory(conn);
      },
    );

    it(`inserts blocks past the default max_dynamic_paths into ${engine}`, async () => {
      const conn = await open();
      const t = `chconn_ts_json_default_${transport}`;
      await conn.exec(`DROP TABLE IF EXISTS ${t}`);
      await conn.exec(`CREATE TABLE ${t} (id UInt8, j JSON) ENGINE = ${engine}`);
      const ins = await conn.insertStream(`INSERT INTO ${t} VALUES`);
      const want: string[] = [];
      for (let block = 0; block < 3; block++) {
        const row: Record<string, number> = {};
        for (let i = 0; i < 1500; i++) row[`p${block}_${String(i).padStart(4, "0")}`] = i;
        want.push(JSON.stringify(row));
        await ins.write({ id: col("UInt8", [block]), j: col("JSON", [row]) });
      }
      await ins.end();
      if (engine !== "Memory") await conn.exec(`OPTIMIZE TABLE ${t} FINAL`);
      const settings = { output_format_json_quote_64bit_integers: 0 };
      const got = await rows(
        conn,
        `SELECT toJSONString(j), arrayDistinct(mapValues(JSONAllPathsWithTypes(j)))
          FROM ${t} ORDER BY id`,
        settings,
      );
      expect(got).toEqual(want.map((w) => [w, ["Int64"]]));
      await conn.exec(`DROP TABLE ${t}`);
      await expectSaneMemory(conn);
    });

    it(`inserts blocks read with more JSON paths than the type's limit into ${engine}`, async () => {
      const conn = await open();
      const type = "JSON(max_dynamic_paths=2)";
      const t = `chconn_ts_json_over_${transport}`;
      await conn.exec(`DROP TABLE IF EXISTS ${t}`);
      await conn.exec(
        `CREATE TABLE ${t} (id UInt32, j ${type}, a Array(${type})) ENGINE = ${engine}`,
      );
      const over = (typeName: string, source: Column<unknown>): Column<unknown> => {
        const w = new ByteWriter();
        source.writePrefix(w);
        source.encode(w);
        const c = createColumn(typeName);
        const r = new ByteReader(w.finish().slice());
        c.readPrefix(r);
        c.decode(r, source.length);
        return c;
      };
      const ids = [...Array(60).keys()];
      const ins = await conn.insertStream(`INSERT INTO ${t} VALUES`);
      for (const block of [ids.slice(0, 30), ids.slice(30)]) {
        const j = over(type, col("JSON", block.map(pastLimitRow)));
        const lists = block.map((i) => [pastLimitRow(i), pastLimitRow(i + 1000)]);
        const a = over(`Array(${type})`, col("Array(JSON)", lists));
        // The prefix moves the paths: check it before a server sees the block.
        const w = new ByteWriter();
        j.writePrefix(w);
        expect([...w.finish().subarray(8, 10)]).toEqual([2, 2]);
        await ins.write({ id: col("UInt32", block), j, a });
      }
      await ins.end();
      if (engine !== "Memory") await conn.exec(`OPTIMIZE TABLE ${t} FINAL`);
      const text = (i: number) => col("JSON", [pastLimitRow(i)]).at(0);
      expect(await rows(conn, `SELECT j, a FROM ${t} ORDER BY id`)).toEqual(
        ids.map((i) => [text(i), [text(i), text(i + 1000)]]),
      );
      // The server finds the moved paths.
      expect(await rows(conn, `SELECT id FROM ${t} WHERE j.id::Int64 != id`)).toEqual([]);
      expect(await rows(conn, `SELECT j.arr::Array(Int64) FROM ${t} WHERE id = 35`)).toEqual([
        [[35n, -1n]],
      ]);
      await conn.exec(`DROP TABLE ${t}`);
      await expectSaneMemory(conn);
    });

    it(`inserts a read JSON block with shared data and rows appended to it into ${engine}`, async () => {
      const conn = await open();
      const type = "JSON(max_dynamic_paths=1)";
      const t = `chconn_ts_json_reinsert_${transport}`;
      await conn.exec(`DROP TABLE IF EXISTS ${t}`);
      await conn.exec(`CREATE TABLE ${t} (id UInt8, j ${type}) ENGINE = ${engine}`);
      const j = createColumn(type);
      const sql = `SELECT '{"a":1,"b":"x","d":"2024-01-02"}'::${type}`;
      for await (const b of await conn.query(sql, { into: [j] })) expect(b.rows).toBe(1);
      j.append({ a: 2, b: "y", c: 1.5 });
      const ins = await conn.insertStream(`INSERT INTO ${t} VALUES`);
      for (const id of [0, 2]) await ins.write({ id: col("UInt8", [id, id + 1]), j });
      await ins.end();
      const want = [
        ['{"a":1,"b":"x","d":"2024-01-02"}', "x"],
        ['{"a":2,"b":"y","c":1.5}', "y"],
      ];
      const settings = { output_format_json_quote_64bit_integers: 0 };
      expect(
        await rows(conn, `SELECT toJSONString(j), toString(j.b) FROM ${t} ORDER BY id`, settings),
      ).toEqual([...want, ...want]);
      await conn.exec(`DROP TABLE ${t}`);
      await expectSaneMemory(conn);
    });
  }

  it("skips the paths of a SKIP REGEXP that the server skips", async () => {
    const conn = await open();
    const keys = [
      "a",
      "ab",
      "aB",
      "é",
      "aé b",
      "K",
      "\u212a",
      "ſ",
      "x\ny",
      "x\ry",
      "x\vy",
      "1_",
      "{,2}",
    ];
    keys.push("\u00a0", "a\u2028b", "\u{1f600}", "]-", "\\d", "foo");
    const row = { ...Object.fromEntries(keys.map((k) => [k, 1])), o: { a: { b: 1 }, c: 2 } };
    const partial = await rows(
      conn,
      `SELECT 1 FROM system.settings
        WHERE name = 'type_json_use_partial_match_to_skip_paths_by_regexp' AND value = '1'`,
    );
    for (const pattern of [
      ..."a|^a$|^$|x.y|(?s)x.y|(?m)^y|\\Aa\\z|(?i)[k-s]|(?i)k|(?i:A)b".split("|"),
      ...["[[:alpha:]]", "[^[:ascii:]]", "[[:^alnum:]]", "\\s", "\\S\\W", "\\bb", "\\d", "\\\\d"],
      ...["\\Q{,\\E", "{,2}", "a{1,2}b?$", "[]-]{2}", "\\x{e9}", "o\\.a$", "^o\\.", "(?P<n>c|b)$"],
      ...["(?i)a(?-i)b", "x|(?i)F", "[^\\w\\s]", "\\xff|\\101", "[^a]$", "1\\_"],
    ]) {
      // An older server matches the whole path.
      const re = partial.length > 0 ? pattern : `^(?:${pattern})$`;
      const type = `JSON(SKIP REGEXP ${quote(re)})`;
      const got = await rows(conn, `SELECT CAST(${quote(JSON.stringify(row))} AS ${type})`);
      expect([[col(type, [row]).at(0)]], pattern).toEqual(got);
    }
  });

  it("gives an absent path of an Enum the server's default", async () => {
    const conn = await open();
    for (const e of [
      "Enum8('ok' = 1)",
      "Enum8('z' = 5, 'm' = 0, 'a' = -1)",
      "Tuple(Enum16('b' = 300))",
    ]) {
      const type = `JSON(s ${e})`;
      const got = await rows(conn, `SELECT CAST('{}' AS ${type})`);
      expect([[col(type, [{}]).at(0)]], type).toEqual(got);
    }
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

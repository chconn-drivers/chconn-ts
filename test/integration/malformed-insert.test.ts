import { describe, expect, it } from "vitest";
import { parseConnectionUrl } from "../../src/client/config.js";
import { connect } from "../../src/client/connection.js";
import { createPool } from "../../src/client/pool.js";
import { StringColumn } from "../../src/columns/string.js";
import { ClickHouseError } from "../../src/errors/clickhouse-error.js";
import type { ByteWriter } from "../../src/internal/bytes.js";
import { urlOf } from "./transports.js";

/** A String column whose one row is a length prefix far over the server's limit. */
function malformed(): StringColumn {
  const c = new StringColumn();
  c.append("x");
  c.encode = (w: ByteWriter) => {
    for (let i = 0; i < 5; i++) w.u8(0xff);
    w.u8(0x0f);
  };
  return c;
}

describe("an insert block the server cannot read (integration)", () => {
  it("rejects with ClickHouseError, and the pool's next statements run", async () => {
    await using pool = createPool(urlOf("tcp"), { max: 1 });
    const t = "chconn_ts_malformed_insert";
    await pool.exec(`DROP TABLE IF EXISTS ${t}`);
    await pool.exec(`CREATE TABLE ${t} (s String) ENGINE = Memory`);
    const err = await pool
      .insert(`INSERT INTO ${t} (s) VALUES`, { s: malformed() })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClickHouseError);
    // The server closes the connection after it: the pool must not hand it out again.
    for (let i = 0; i < 3; i++) {
      const got: unknown[] = [];
      for await (const b of await pool.query(`SELECT count() FROM ${t}`))
        got.push(b.columns[0]?.at(0));
      expect(got).toEqual([0n]);
    }
    await pool.exec(`DROP TABLE ${t}`);
  }, 10_000);

  it("keeps the connection after an insert the server read but refused", async () => {
    await using conn = await connect(parseConnectionUrl(urlOf("tcp")));
    const t = "chconn_ts_refused_insert";
    await conn.exec(`DROP TABLE IF EXISTS ${t}`);
    await conn.exec(`CREATE TABLE ${t} (s String, CONSTRAINT c CHECK s != 'x') ENGINE = Memory`);
    const s = new StringColumn();
    s.append("x");
    const err = await conn.insert(`INSERT INTO ${t} (s) VALUES`, { s }).catch((e: unknown) => e);
    expect((err as ClickHouseError).code).toBe(469);
    expect(conn.state).toBe("idle");
    await conn.exec(`DROP TABLE ${t}`);
  });
});

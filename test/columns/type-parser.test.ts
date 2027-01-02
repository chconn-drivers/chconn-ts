import { describe, expect, it } from "vitest";
import { StringColumn } from "../../src/columns/string.js";
import { TupleColumn } from "../../src/columns/tuple.js";
import { formatType, parseType, type TypeNode } from "../../src/columns/type-parser.js";
import { DecodeError } from "../../src/errors.js";

const t = (name: string, ...args: TypeNode["args"]): TypeNode => ({ name, args });
const ty = (node: TypeNode) => ({ kind: "type" as const, node });

const cases: [string, TypeNode][] = [
  ["UInt64", t("UInt64")],
  ["FixedString(16)", t("FixedString", { kind: "number", value: 16 })],
  ["DateTime('UTC')", t("DateTime", { kind: "string", value: "UTC" })],
  [
    "DateTime64(3, 'Asia/Tehran')",
    t("DateTime64", { kind: "number", value: 3 }, { kind: "string", value: "Asia/Tehran" }),
  ],
  ["Decimal(18, 4)", t("Decimal", { kind: "number", value: 18 }, { kind: "number", value: 4 })],
  ["Array(Nullable(String))", t("Array", ty(t("Nullable", ty(t("String")))))],
  ["Map(String, Array(UInt8))", t("Map", ty(t("String")), ty(t("Array", ty(t("UInt8")))))],
  ["LowCardinality(Nullable(String))", t("LowCardinality", ty(t("Nullable", ty(t("String")))))],
  ["Tuple(UInt8, String)", t("Tuple", ty(t("UInt8")), ty(t("String")))],
  [
    "Tuple(a UInt8, b Array(String))",
    t(
      "Tuple",
      { kind: "named", name: "a", node: t("UInt8") },
      { kind: "named", name: "b", node: t("Array", ty(t("String"))) },
    ),
  ],
  [
    "Enum8('a' = 1, 'it\\'s' = -2)",
    t("Enum8", { kind: "enum", name: "a", value: 1 }, { kind: "enum", name: "it's", value: -2 }),
  ],
  [
    "Nested(id UInt32, tags Array(String))",
    t(
      "Nested",
      { kind: "named", name: "id", node: t("UInt32") },
      { kind: "named", name: "tags", node: t("Array", ty(t("String"))) },
    ),
  ],
];

describe("parseType / formatType", () => {
  it.each(cases)("round-trips %s", (text, ast) => {
    expect(parseType(text)).toEqual(ast);
    expect(formatType(parseType(text))).toBe(text);
  });

  it("parses whitespace leniently", () => {
    expect(parseType(" Decimal( 18,4 ) ")).toEqual(parseType("Decimal(18, 4)"));
  });

  it("escapes backslashes", () => {
    const text = "Enum8('a\\\\b' = 1)";
    expect(parseType(text).args).toEqual([{ kind: "enum", name: "a\\b", value: 1 }]);
    expect(formatType(parseType(text))).toBe(text);
  });

  it("maps ClickHouse escapes in quoted strings and writes them back", () => {
    const text = "Enum8('\\n\\t\\r\\0\\b\\f\\\\\\'' = 1)";
    expect(parseType(text).args).toEqual([{ kind: "enum", name: "\n\t\r\0\b\f\\'", value: 1 }]);
    expect(formatType(parseType(text))).toBe(text);
    expect(parseType("Enum8('\\=\\/\\\"\\`\\N' = 1)").args).toEqual([
      { kind: "enum", name: '=/"`', value: 1 },
    ]);
    expect(
      parseType("Enum8('\\x41\\xc3\\xA9\\xf0\\x9f\\x98\\x80\\xef\\xbb\\xbfz' = 1)").args,
    ).toEqual([{ kind: "enum", name: "Aé😀\ufeffz", value: 1 }]);
    // Bytes that are not text have no name here.
    expect(() => parseType("Enum8('\\xc3' = 1)")).toThrow(DecodeError);
    expect(() => parseType("Enum8('\\xc3z\\xa9' = 1)")).toThrow(DecodeError);
    // Any other escape keeps its backslash, as on the server.
    expect(parseType("Enum8('\\E\\u' = 1)").args).toEqual([
      { kind: "enum", name: "\\E\\u", value: 1 },
    ]);
    expect(formatType(parseType("Enum8('\\E\\u' = 1)"))).toBe("Enum8('\\\\E\\\\u' = 1)");
  });

  it("parses backtick-quoted element names and quotes names that are not identifiers", () => {
    const text = "Tuple(`a b` String, `c\\`d\\\\` UInt8, plain UInt8, `1x` UInt8)";
    expect(parseType(text)).toEqual(
      t(
        "Tuple",
        { kind: "named", name: "a b", node: t("String") },
        { kind: "named", name: "c`d\\", node: t("UInt8") },
        { kind: "named", name: "plain", node: t("UInt8") },
        { kind: "named", name: "1x", node: t("UInt8") },
      ),
    );
    expect(formatType(parseType(text))).toBe(text);
    // Doubled backticks and needless quoting are accepted and canonicalized.
    expect(formatType(parseType("Tuple(`e``f` String, `g` String)"))).toBe(
      "Tuple(`e\\`f` String, g String)",
    );
    expect(() => parseType("Tuple(`a String)")).toThrow(DecodeError);
  });

  it("formats names exactly as TupleColumn does", () => {
    const names = ["a b", "c`d\\", "plain", "1x", "é"];
    const col = new TupleColumn(
      names.map(() => new StringColumn()),
      names,
    );
    expect(formatType(parseType(col.type))).toBe(col.type);
    expect(parseType(col.type).args.map((a) => (a.kind === "named" ? a.name : ""))).toEqual(names);
  });

  it.each(["Array(", "Enum8('a' =)", "Tuple(,)", "", "Array(UInt8) x", "DateTime('UTC"])(
    "throws DecodeError for %j",
    (bad) => {
      expect(() => parseType(bad)).toThrow(DecodeError);
    },
  );
});

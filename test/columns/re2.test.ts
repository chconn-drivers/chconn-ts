import { describe, expect, it } from "vitest";
import { JsonColumn } from "../../src/columns/json.js";
import { re2 } from "../../src/columns/re2.js";

// The integration tests compare such patterns with the server.
describe("re2", () => {
  it.each<[pattern: string, matches: string[], not: string[]]>([
    ["", ["", "a"], []],
    ["a.c", ["abc", "a\rc", "a\u2028c", "a\u{1f600}c"], ["a\nc", "ac"]],
    ["(?s)a.c", ["a\nc"], ["ac"]],
    ["^ab?$", ["a", "ab"], ["a\n", "xa", "abb"]],
    ["(?m)^b$", ["b", "a\nb\nc"], ["ab", "a\rb"]],
    ["(?m)^$", ["", "a\n", "\n\u{1f600}", "a\n\nb"], ["\u{1f600}", "a\u{1f600}\u{1f600}"]],
    ["(?m)$^|x$", ["x\ny", "\u{1f600}x"], ["\u{1f600}"]],
    ["\\Ab\\z", ["b"], ["a\nb", "b\n"]],
    ["[^a]$", ["\u{1f600}", "a\u{1f600}", "é"], ["\u{1f600}a"]],
    ["\\_\\-", ["_-"], ["-"]],
    ["(?i)Foo", ["foo", "xFOO"], ["fo"]],
    ["(?i)[k-s]", ["K", "\u212a", "\u017f"], ["j", "é"]],
    ["(?i:a)b", ["Ab"], ["AB"]],
    ["(?i)a(?-i)b|c", ["Ab", "c"], ["AB", "C"]],
    ["(x(?i)a|b)c", ["xAc", "Bc"], ["Xac", "bC"]],
    ["[[:alpha:]][[:^digit:]_]", ["ab", "a_"], ["a1", "éb"]],
    ["[^[:space:]]", ["\u00a0"], ["\v", " \t"]],
    ["\\s", ["\f"], ["\v", "\u00a0"]],
    ["\\w\\W", ["aé"], ["é", "a_"]],
    ["\\bb", ["éb", "b"], ["ab"]],
    ["\\Qa.b\\E+$", ["a.bb"], ["axb"]],
    ["\\x41\\x{e9}\\102", ["AéB"], ["AeB"]],
    ["a{,2}|{", ["a{,2}", "{"], ["aa"]],
    ["^(?P<n>a|bc){2}?$", ["aa", "abc"], ["a"]],
    ["[]a-][^]]", ["]x", "-a"], ["]]"]],
    ["^(?:(a{10}){10}){10}$", ["a".repeat(1000)], ["a".repeat(999)]],
    ["^((a{1000}){1}){0,1}$", ["", "a".repeat(1000)], ["a"]],
    ["(a{1000}){0}(b{1000})*c{1000}|d", ["d"], ["c"]],
    ["[^\\x00-\\x{10FFFF}]", [], ["", "a"]],
  ])("matches %j as the server does", (pattern, matches, not) => {
    const re = re2(pattern);
    for (const s of matches) expect(re.test(s), s).toBe(true);
    for (const s of not) expect(re.test(s), s).toBe(false);
  });

  it.each([
    // The server refuses these.
    "(?=a)",
    "(?!a)",
    "(?<=a)b",
    "(a)\\1",
    "\\Z",
    "\\u0041",
    "a**",
    "*a",
    "a{1001}",
    "(a{100}){11}",
    "(?i)(a{100}){11}",
    "((a{2,}b){10}|c){51}",
    "(((a{100})*b?){1,}c){0,11}",
    "(a{0,501}){2,}",
    "a{2,1}",
    "[b-a]",
    "[[:foo:]]",
    "(a",
    "a)",
    "[a",
    "a\\",
    // This client does not translate these.
    "\\pL",
    "\\p{Greek}",
    "\\B",
    "\\C",
    "(?i)é",
    // Nor these, which can take a RegExp exponential time.
    "(?i)(a+)+$",
    "(a*b?)*c",
    "((a{2,}|b)c?)+",
    "(?:x(a+)){1,}",
  ])("refuses %j", (pattern) => {
    expect(() => re2(pattern)).toThrow(RangeError);
  });

  it.each(["a+b*", "(a+b)?c+", "(a?b{2,3})+", "(a+){3}", "(a+|b)c*"])("takes %j", (pattern) => {
    expect(() => re2(pattern)).not.toThrow();
  });

  it("skips the whole object where the pattern matches the empty path", () => {
    const c = new JsonColumn([], { skipRegexp: ["^$"] });
    c.append({ a: 1 });
    expect(c.at(0)).toEqual({});
  });
});

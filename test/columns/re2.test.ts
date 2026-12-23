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
  ])("refuses %j", (pattern) => {
    expect(() => re2(pattern)).toThrow(RangeError);
  });

  it("skips the whole object where the pattern matches the empty path", () => {
    const c = new JsonColumn([], { skipRegexp: ["^$"] });
    c.append({ a: 1 });
    expect(c.at(0)).toEqual({});
  });
});

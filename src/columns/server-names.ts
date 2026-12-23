import { formatTypeAs, parseType, type TypeNode } from "./type-parser.js";
import { byName } from "./variant.js";

// A server orders the types of a Variant or Dynamic by their names, and versions differ in the
// names they write in back quotes.

/** The version of a server, as its hello has it. */
export interface ServerVersion {
  major: number;
  minor: number;
}

/**
 * The words that 26.8, and `formatType`, have in quotes and older servers write bare, by version;
 * `skip` is quoted as a typed JSON path only.
 */
const BARE: [version: number, words: string[]][] = [
  [2408, ["from", "select", "skip", "values"]],
  [2508, ["from", "select", "values"]],
  [2603, ["from", "values"]],
  [2608, []],
];
const VARYING = /\b(?:from|select|skip|values)\b/i;

/** What servers write bare: two sets for one between two known versions, which has either. */
function bareWords(server: ServerVersion | undefined): string[][] {
  const words = BARE.map(([, w]) => w);
  if (server === undefined) return words;
  const v = server.major * 100 + server.minor;
  const from = BARE.findLastIndex(([known]) => known <= v);
  const to = BARE.findIndex(([known]) => known >= v);
  return words.slice(Math.max(from, 0), to < 0 ? undefined : to + 1);
}

/** @internal Whether server versions write `type`, a column's type string, differently. */
export function nameVaries(type: string): boolean {
  if (!VARYING.test(type)) return false;
  const t = parseType(type);
  return BARE.some(([, bare]) => formatTypeAs(t, bare) !== type);
}

/**
 * @internal Whether `server`, or every version, has the types `types` of a Variant or Dynamic in
 * the order given, and those of the Variants in them.
 */
export function ordersAs(types: readonly string[], server?: ServerVersion): boolean {
  if (!types.some((t) => VARYING.test(t))) return true;
  const nodes = types.map(parseType);
  return bareWords(server).every((bare) => ordered(nodes, bare));
}

function ordered(types: TypeNode[], bare: readonly string[]): boolean {
  const names = types.map((t) => formatTypeAs(t, bare));
  return (
    names.every((n, i) => i === 0 || byName(names[i - 1] as string, n) < 0) &&
    types.every((t) => {
      const inner = t.args.flatMap((a) => (a.kind === "type" || a.kind === "named" ? a.node : []));
      if (t.name === "Variant") return ordered(inner, bare);
      return inner.every((n) => ordered([n], bare));
    })
  );
}

// SKIP REGEXP patterns are RE2's. This writes one as a JavaScript RegExp that matches the same
// texts, or throws: the two read many patterns differently (`$`, `.`, \s, \z, POSIX classes) and
// JavaScript has syntax the server refuses. Only whether a text matches counts, so groups do not
// capture and lazy repeats are plain ones.

/** Code points, as ranges with both ends included. */
type Ranges = (readonly [lo: number, hi: number])[];

interface Flags {
  /** Ignore case. */
  i: boolean;
  /** `^` and `$` match at lines. */
  m: boolean;
  /** `.` matches a line break. */
  s: boolean;
}

const MAX_CODE_POINT = 0x10ffff;
/** The most repeats RE2 takes, those of nested groups multiplied. */
const MAX_REPEAT = 1000;

const DIGIT: Ranges = [[0x30, 0x39]];
const UPPER: Ranges = [[0x41, 0x5a]];
const LOWER: Ranges = [[0x61, 0x7a]];
const ALPHA: Ranges = [...UPPER, ...LOWER];
const ALNUM: Ranges = [...DIGIT, ...ALPHA];
const WORD: Ranges = [...ALNUM, [0x5f, 0x5f]];
const SPACE: Ranges = [
  [0x09, 0x0a],
  [0x0c, 0x0d],
  [0x20, 0x20],
];
const PERL: Record<string, Ranges> = { d: DIGIT, s: SPACE, w: WORD };
const POSIX: Record<string, Ranges> = {
  alnum: ALNUM,
  alpha: ALPHA,
  ascii: [[0, 0x7f]],
  blank: [
    [0x09, 0x09],
    [0x20, 0x20],
  ],
  cntrl: [
    [0, 0x1f],
    [0x7f, 0x7f],
  ],
  digit: DIGIT,
  graph: [[0x21, 0x7e]],
  lower: LOWER,
  print: [[0x20, 0x7e]],
  punct: [
    [0x21, 0x2f],
    [0x3a, 0x40],
    [0x5b, 0x60],
    [0x7b, 0x7e],
  ],
  space: [
    [0x09, 0x0d],
    [0x20, 0x20],
  ],
  upper: UPPER,
  word: WORD,
  xdigit: [...DIGIT, [0x41, 0x46], [0x61, 0x66]],
};
const CONTROL: Record<string, number> = { a: 7, f: 12, t: 9, n: 10, r: 13, v: 11 };

const START = "(?:^)";
// Not `$`: V8 does not match /[^\n]$/u in "\u{1f600}".
const END = "(?:(?![^]))";
// Not `(?<![^\n])`: V8 matches it between the two halves of a character past U+FFFF.
const LINE_START = "(?:^|(?<=\\n))";
const LINE_END = `(?:(?=\\n)|${END})`;
// RE2's word characters are ASCII ones, as JavaScript's are without the i flag.
const WORD_BOUNDARY = "(?:\\b)";

function negate(set: Ranges): Ranges {
  const out: Ranges = [];
  let from = 0;
  for (const [lo, hi] of set.toSorted((a, b) => a[0] - b[0])) {
    if (lo > from) out.push([from, lo - 1]);
    from = Math.max(from, hi + 1);
  }
  if (from <= MAX_CODE_POINT) out.push([from, MAX_CODE_POINT]);
  return out;
}

const hex = (c: number): string => `\\u{${c.toString(16)}}`;

/** A set as a class; `[]` matches nothing. */
const classOf = (set: Ranges): string => {
  const [first] = set;
  if (set.length === 1 && first !== undefined && first[0] === first[1]) return hex(first[0]);
  return `[${set.map(([lo, hi]) => `${hex(lo)}-${hex(hi)}`).join("")}]`;
};

class Translator {
  private pos = 0;
  /** The most repeats that groups in each other make in what `alternatives` read last. */
  private repeats = 1;
  /** Whether what `alternatives` read last has a repeat without an end. */
  private endless = false;

  constructor(private readonly src: string) {}

  all(): string {
    const out = this.alternatives({ i: false, m: false, s: false });
    if (this.pos < this.src.length) this.fail("an unmatched )");
    return out;
  }

  private fail(what: string): never {
    throw new RangeError(`${what} at offset ${this.pos}`);
  }

  /** Takes what `re`, a sticky RegExp, matches here. */
  private take(re: RegExp): RegExpExecArray | null {
    re.lastIndex = this.pos;
    const m = re.exec(this.src);
    if (m !== null) this.pos = re.lastIndex;
    return m;
  }

  /** Takes one character. */
  private char(): number {
    const c = this.src.codePointAt(this.pos);
    if (c === undefined) this.fail("an unexpected end");
    this.pos += c > 0xffff ? 2 : 1;
    return c;
  }

  /** Up to the end of the group; a `(?i)` in it lasts until there, over a `|` too. */
  private alternatives(outer: Flags): string {
    let flags = outer;
    let out = "";
    /** What a repeat would apply to, not yet in `out`. */
    let atom: string | undefined;
    /** `repeats` of the atom, and the most of any before it. */
    let atomRepeats = 1;
    let most = 1;
    /** `endless` of the atom, and of any before it. */
    let atomEndless = false;
    let endless = false;
    const push = (next?: string, repeats = 1, inner = false): void => {
      out += atom ?? "";
      atom = next;
      atomRepeats = repeats;
      most = Math.max(most, repeats);
      atomEndless = inner;
      endless ||= inner;
    };
    while (this.pos < this.src.length && this.src[this.pos] !== ")") {
      const repeat = this.repeat();
      if (repeat !== undefined) {
        // RE2 refuses a repeat of nothing and `a**`.
        if (atom === undefined) this.fail("a repeat of nothing");
        const repeats = atomRepeats * repeat.count;
        if (repeats > MAX_REPEAT) this.fail("a repeat RE2 refuses");
        // RE2 takes linear time; a RegExp would try every way to divide a text between the two.
        if (repeat.endless && atomEndless) this.fail("a repeat without an end in another");
        endless ||= repeat.endless;
        most = Math.max(most, repeats);
        out += atom + repeat.text;
        atom = undefined;
        continue;
      }
      if (this.take(/\|/y)) {
        push();
        out += "|";
      } else if (this.take(/\(/y)) {
        const inner = this.group(flags);
        if (typeof inner === "string") push(inner, this.repeats, this.endless);
        else {
          push();
          flags = inner;
        }
      } else if (this.take(/\[/y)) push(classOf(this.charClass(flags)));
      else if (this.take(/\./y)) push(flags.s ? "[^]" : "[^\\n]");
      else if (this.take(/\^/y)) push(flags.m ? LINE_START : START);
      else if (this.take(/\$/y)) push(flags.m ? LINE_END : END);
      else if (this.take(/\\Q/y)) {
        push();
        while (this.pos < this.src.length && !this.take(/\\E/y)) push(this.literal(flags));
      } else if (this.take(/\\A/y)) push(START);
      else if (this.take(/\\z/y)) push(END);
      else if (this.take(/\\b/y)) push(WORD_BOUNDARY);
      else {
        const perl = this.perlClass(flags);
        push(perl === undefined ? this.literal(flags, true) : classOf(perl));
      }
    }
    push();
    this.repeats = most;
    this.endless = endless;
    return out;
  }

  /**
   * A repeat as JavaScript writes it, the count it has for RE2's limit, and whether it has no end;
   * undefined where there is none (`{` may be itself).
   */
  private repeat(): { text: string; count: number; endless: boolean } | undefined {
    const m = this.take(/(?:[*+?]|\{(0|[1-9]\d*)(?:(,)(0|[1-9]\d*)?)?\})\??/y);
    if (m === null) return undefined;
    const [text, min, comma, max] = m;
    if (min === undefined) return { text: text.charAt(0), count: 1, endless: text[0] !== "?" };
    if (Number(min) > MAX_REPEAT || Number(max ?? 0) > MAX_REPEAT || Number(max) < Number(min))
      this.fail("a repeat RE2 refuses");
    // RE2 counts `{0}` and `{0,}` as one.
    const count = Number(max ?? min) || 1;
    return {
      text: `{${min}${comma ?? ""}${max ?? ""}}`,
      count,
      endless: comma !== undefined && max === undefined,
    };
  }

  /** A group, or the flags that a `(?i)` leaves for the rest of the group it is in. */
  private group(flags: Flags): string | Flags {
    let inner = flags;
    if (this.take(/\?P?<\w+>/y) === null && this.src[this.pos] === "?") {
      const m = this.take(/\?([imsU]*)(?:-([imsU]+))?([:)])/y);
      if (m === null) this.fail("a group RE2 or this client does not have");
      const [, on = "", off = "", end] = m;
      const flag = (f: string, now: boolean) => !off.includes(f) && (now || on.includes(f));
      inner = { i: flag("i", flags.i), m: flag("m", flags.m), s: flag("s", flags.s) };
      if (end === ")") return inner;
    }
    const out = this.alternatives(inner);
    if (!this.take(/\)/y)) this.fail("a missing )");
    return `(?:${out})`;
  }

  /** The rest of a class, after its `[`. */
  private charClass(flags: Flags): Ranges {
    const not = this.take(/\^/y) !== null;
    const set: Ranges = [];
    for (let first = true; first || this.src[this.pos] !== "]"; first = false) {
      const posix = this.take(/\[:(\^?)(.*?):\]/sy);
      if (posix !== null) {
        const named = Object.hasOwn(POSIX, posix[2] as string) && POSIX[posix[2] as string];
        if (!named) this.fail("an unknown POSIX class");
        const group = this.fold(named, flags);
        set.push(...(posix[1] === "^" ? negate(group) : group));
        continue;
      }
      const perl = this.perlClass(flags);
      if (perl !== undefined) {
        set.push(...perl);
        continue;
      }
      const lo = this.escaped();
      const hi = this.take(/-(?!\]|$)/y) === null ? lo : this.escaped();
      if (hi < lo) this.fail("a range out of order");
      set.push(...this.fold([[lo, hi]], flags));
    }
    this.pos++; // the ]
    return not ? negate(set) : set;
  }

  /** \d, \s, \w and their negations. */
  private perlClass(flags: Flags): Ranges | undefined {
    const m = this.take(/\\([dswDSW])/y);
    if (m === null) return undefined;
    const name = m[1] as string;
    const set = this.fold(PERL[name.toLowerCase()] as Ranges, flags);
    return name === name.toLowerCase() ? set : negate(set);
  }

  private literal(flags: Flags, escapes = false): string {
    const c = escapes ? this.escaped() : this.char();
    return classOf(this.fold([[c, c]], flags));
  }

  /** A character, or the one that an escape stands for. */
  private escaped(): number {
    if (!this.take(/\\/y)) return this.char();
    const octal = this.take(/0[0-7]{0,2}|[1-7][0-7]{1,2}/y);
    if (octal !== null) return Number.parseInt(octal[0], 8);
    const code = this.take(/x(?:([0-9A-Fa-f]{2})|\{([0-9A-Fa-f]+)\})/y);
    if (code !== null) {
      const c = Number.parseInt((code[1] ?? code[2]) as string, 16);
      if (c > MAX_CODE_POINT || (c >= 0xd800 && c <= 0xdfff)) this.fail("an invalid character");
      return c;
    }
    const control = this.take(/[aftnrv]/y);
    if (control !== null) return CONTROL[control[0]] as number;
    // Any other ASCII character is itself.
    const self = this.take(/[\0-\x7f]/y);
    if (self === null || /[0-9A-Za-z]/.test(self[0]))
      this.fail("an escape RE2 or this client does not have");
    return self[0].charCodeAt(0);
  }

  /** `set` with the other cases of its letters under the i flag, as Unicode folds them. */
  private fold(set: Ranges, flags: Flags): Ranges {
    if (!flags.i) return set;
    const out: Ranges = [...set];
    for (const [lo, hi] of set) {
      if (hi > 0x7f) this.fail("a character that is not ASCII under (?i)");
      for (let c = lo; c <= hi; c++) {
        const lower = c | 0x20;
        if (lower < 0x61 || lower > 0x7a) continue;
        out.push([c ^ 0x20, c ^ 0x20]);
        if (lower === 0x6b) out.push([0x212a, 0x212a]); // the Kelvin sign
        if (lower === 0x73) out.push([0x17f, 0x17f]); // the long s
      }
    }
    return out;
  }
}

/**
 * @internal The RegExp that matches the paths RE2 matches `pattern` in, anywhere in the path.
 * RangeError for a pattern RE2 refuses, and for the parts this does not translate: \p classes,
 * \B, \C, letters that are not ASCII where case is ignored, and a repeat without an end inside
 * another, such as (a+)+, which can take a RegExp exponential time.
 */
export const re2 = (pattern: string): RegExp => new RegExp(new Translator(pattern).all(), "u");

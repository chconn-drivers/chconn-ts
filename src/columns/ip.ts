import { FixedColumn, FixedStorage } from "./numeric.js";

function parseV4(s: string): number | undefined {
  const parts = s.split(".");
  if (parts.length !== 4) return undefined;
  let v = 0;
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p)) return undefined;
    const n = Number(p);
    if (n > 255) return undefined;
    v = v * 256 + n;
  }
  return v;
}

/** UInt32 per row; little-endian on the wire, so `1.2.3.4` is bytes 04 03 02 01. */
export class IPv4Column extends FixedColumn<Uint32Array, string> {
  constructor() {
    super(Uint32Array, "IPv4");
  }

  protected override get(i: number): string {
    const v = this.data[i] as number;
    return `${v >>> 24}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`;
  }

  protected override put(i: number, value: string): void {
    const v = typeof value === "string" ? parseV4(value) : undefined;
    if (v === undefined) throw new RangeError(`invalid IPv4 address: ${String(value)}`);
    this.data[i] = v;
  }
}

const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;

/** Returns 16-bit groups, or undefined if invalid. An IPv4 tail counts as two groups. */
function groups(part: string, allowV4Tail: boolean): number[] | undefined {
  if (part === "") return [];
  const items = part.split(":");
  const out: number[] = [];
  for (let k = 0; k < items.length; k++) {
    const item = items[k] as string;
    if (item.includes(".")) {
      if (!allowV4Tail || k !== items.length - 1) return undefined;
      const v = parseV4(item);
      if (v === undefined) return undefined;
      out.push(v >>> 16, v & 0xffff);
    } else if (HEX_GROUP.test(item)) {
      out.push(Number.parseInt(item, 16));
    } else {
      return undefined;
    }
  }
  return out;
}

function parseV6(s: string): number[] | undefined {
  const idx = s.indexOf("::");
  if (idx !== s.lastIndexOf("::")) return undefined;
  if (idx < 0) {
    const g = groups(s, true);
    return g?.length === 8 ? g : undefined;
  }
  const head = groups(s.slice(0, idx), false);
  const tail = groups(s.slice(idx + 2), true);
  if (!head || !tail || head.length + tail.length > 7) return undefined;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/** Hex groups joined by colons, as in an IPv6 address. */
function hexGroups(a: number[]): string {
  return a.map((x) => x.toString(16)).join(":");
}

/** 16 bytes per row in network order. */
export class IPv6Column extends FixedStorage<Uint8Array, string> {
  constructor() {
    super(Uint8Array, "IPv6", 16);
  }

  protected override get(i: number): string {
    const d = this.data;
    const o = i * 16;
    const g: number[] = [];
    for (let k = 0; k < 8; k++)
      g.push(((d[o + k * 2] as number) << 8) | (d[o + k * 2 + 1] as number));
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      const hi = g[6] as number;
      const lo = g[7] as number;
      return `::ffff:${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    }
    let bestStart = -1;
    let bestLen = 0;
    for (let k = 0; k < 8; ) {
      if (g[k] !== 0) {
        k++;
        continue;
      }
      let e = k;
      while (e < 8 && g[e] === 0) e++;
      if (e - k > bestLen) {
        bestStart = k;
        bestLen = e - k;
      }
      k = e;
    }
    if (bestLen < 2) return hexGroups(g);
    return `${hexGroups(g.slice(0, bestStart))}::${hexGroups(g.slice(bestStart + bestLen))}`;
  }

  protected override put(i: number, value: string): void {
    const g = typeof value === "string" ? parseV6(value) : undefined;
    if (!g) throw new RangeError(`invalid IPv6 address: ${String(value)}`);
    const o = i * 16;
    for (let k = 0; k < 8; k++) {
      this.data[o + k * 2] = (g[k] as number) >> 8;
      this.data[o + k * 2 + 1] = (g[k] as number) & 255;
    }
  }
}

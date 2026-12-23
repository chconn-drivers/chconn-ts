import { ArrayColumn } from "./array.js";
import type { Column } from "./column.js";
import { JsonColumn } from "./json.js";
import { MapColumn } from "./map.js";
import { NullableColumn } from "./nullable.js";
import { SimpleAggregateFunctionColumn } from "./simple-aggregate.js";
import { TupleColumn } from "./tuple.js";
import { VariantColumn } from "./variant.js";

/** The Variants in `c`, but for those in a Dynamic, which are made for each block. */
function variantsOf(c: Column<unknown>): VariantColumn[] {
  if (c instanceof VariantColumn) return [c, ...c.variants.flatMap(variantsOf)];
  if (c instanceof TupleColumn) return c.elements.flatMap(variantsOf);
  if (c instanceof MapColumn) return [c.keyColumn, c.valueColumn].flatMap(variantsOf);
  if (c instanceof JsonColumn) return c.typedColumns.flatMap(([, t]) => variantsOf(t));
  if (
    c instanceof ArrayColumn ||
    c instanceof NullableColumn ||
    c instanceof SimpleAggregateFunctionColumn
  )
    return variantsOf(c.inner);
  return [];
}

/**
 * @internal Makes `c` read the blocks that `sent`, a column of the same type made by
 * createSentColumn, would; without `sent`, those with its own type name.
 */
export function readAs(c: Column<unknown>, sent?: Column<unknown>): void {
  if (!c.type.includes("Variant(")) return;
  const from = sent && variantsOf(sent);
  variantsOf(c).forEach((v, i) => {
    v.sent = from?.[i]?.sent;
  });
}

/** The errors made by `atRow`: the error each is of, and the JSON path it names. */
const located = new WeakMap<object, { cause: Error; path: string | undefined }>();

/**
 * @internal `e`, thrown while a value was appended, with the row (from 0) and the column's name, if
 * known, at the end of its message: a new error of the same class, with `e` as its cause. An error
 * that already names a row, that of a column inside, gets this one instead. `path` is the JSON path
 * of the value; one that the error already names is below it.
 */
export function atRow(e: unknown, row: number, column?: string, path?: string): unknown {
  if (!(e instanceof Error)) return e;
  const inner = located.get(e);
  const cause = inner?.cause ?? e;
  const full = [path, inner?.path].filter((p) => p !== undefined).join(".");
  const named = path !== undefined || inner?.path !== undefined;
  let where = column === undefined ? "" : `column ${JSON.stringify(column)}, `;
  if (named) where += `path ${JSON.stringify(full)}, `;
  const message = `${cause.message} (${where}row ${row})`;
  // Not by the class's constructor, whose parameters are its own.
  const out = new Error(message, { cause });
  Object.setPrototypeOf(out, Object.getPrototypeOf(cause));
  const stack = cause.stack?.replace(cause.message, () => message);
  const own = (value: unknown) => ({ value, writable: true, configurable: true });
  Object.defineProperties(out, {
    ...Object.getOwnPropertyDescriptors(cause), // `errors` of an AggregateError is not enumerable
    message: own(message),
    cause: own(cause),
    stack: own(stack),
  });
  located.set(out, { cause, path: named ? full : undefined });
  return out;
}

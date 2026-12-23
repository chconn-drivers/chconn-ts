/** The errors made by `atRow`, and the error each is of. */
const located = new WeakMap<object, Error>();

/**
 * @internal `e`, thrown while a value was appended, with the row (from 0) and the column's name, if
 * known, at the end of its message: a new error of the same class, with `e` as its cause. An error
 * that already names a row, that of a column inside, gets this one instead.
 */
export function atRow(e: unknown, row: number, column?: string): unknown {
  if (!(e instanceof Error)) return e;
  const cause = located.get(e) ?? e;
  const where = column === undefined ? "" : `column ${JSON.stringify(column)}, `;
  const message = `${cause.message} (${where}row ${row})`;
  // Not by the class's constructor, whose parameters are its own.
  const out = Object.assign(new Error(message, { cause }), cause);
  Object.setPrototypeOf(out, Object.getPrototypeOf(cause));
  const stack = cause.stack?.replace(cause.message, () => message);
  Object.defineProperty(out, "stack", { value: stack, writable: true, configurable: true });
  located.set(out, cause);
  return out;
}

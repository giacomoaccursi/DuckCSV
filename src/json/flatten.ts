/**
 * The objects of a list with their objects opened up into columns of their
 * own: {"customer": {"name": "Ann"}} as {"customer.name": "Ann"}, for a
 * table. Each column's keys are kept (a key may hold a dot itself), to
 * find its value in the file again.
 */

export class Flattener {
  /** Each column made: the keys of its value in an item. */
  readonly columns = new Map<string, string[]>();

  /** An item's JSON text, its objects opened up (anything else as it is). */
  item(text: string): string {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return text;
    }
    if (!isObject(value)) { return text; }
    const out: Record<string, unknown> = {};
    this.open(value, [], out);
    return JSON.stringify(out);
  }

  private open(object: Record<string, unknown>, keys: string[], out: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(object)) {
      const path = [...keys, key];
      if (isObject(value) && Object.keys(value).length > 0) {
        this.open(value, path, out);
        continue;
      }
      const name = path.join('.');
      // Two ways to the same name ({"a.b": 1} and {"a": {"b": 2}}): the first one's column
      if (!this.columns.has(name)) { this.columns.set(name, path); }
      if (!(name in out)) { out[name] = value; }
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

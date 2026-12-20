/** Takes the API keys out of a value that is to be stored or shown. */
export type Redact = <T>(value: T) => T;

/**
 * Replaces every one of `keys` by "[API key]" in a text, and in all texts
 * of an object or list, property names included. So it is for free text and
 * for what goes in and out of tools, whose shape nothing depends on; of our
 * own records, give it the fields that hold text, not the whole record.
 */
export function redactor(keys: (string | undefined)[]): Redact {
  // The longest first: a key may contain another one.
  const secrets = [...new Set(keys.filter((k) => k !== undefined && k !== ""))].sort((a, b) => b!.length - a!.length) as string[];
  const clean = (value: unknown): unknown => {
    if (typeof value === "string") return secrets.reduce((text, key) => text.replaceAll(key, "[API key]"), value);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), clean(v)]));
    return value;
  };
  return (value) => clean(value) as typeof value;
}

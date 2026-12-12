/**
 * A point in the text of one parse() call: a 0-based line, a 0-based column
 * counted in UTF-16 code units from the start of the line, and an offset that
 * is an index into the source string, also in UTF-16 code units.
 */
export interface MOTLYPosition {
  line: number;
  column: number;
  offset: number;
}

/**
 * Where the statement, array element or include that made a node is in
 * the source, relative to a specific parse() call.
 */
export interface MOTLYLocation {
  /** Which parse() call produced this node (0-based, auto-incrementing per session). */
  parseId: number;
  /** Where the defining text starts. */
  begin: MOTLYPosition;
  /** Just past the last character of the defining text. */
  end: MOTLYPosition;
}

/** The result of a parse() call. */
export interface MOTLYParseResult {
  /** The parse ID assigned to this call (for mapping locations back to sources). */
  parseId: number;
  /** Syntax errors; interpretation errors come from `finish()`. */
  errors: MOTLYError[];
}

/**
 * A MOTLY scalar: string, number, boolean, or Date.
 *
 * A date literal becomes the moment it names. An offset written in it is
 * honoured, and a date or time written without one is in UTC: `@2024-01-15`
 * is midnight UTC and `@2024-01-15T10:30` is 10:30 UTC, on every machine. To
 * read back the fields as written in such a literal, use the UTC getters
 * (`getUTCFullYear`, `getUTCHours` and so on), not the local ones.
 */
export type MOTLYScalar = string | number | boolean | Date;

/** An environment variable reference (e.g. `@env.API_KEY`). */
export interface MOTLYEnvRef {
  env: string;
}

/** What goes to the right of = (the eq slot). */
export type MOTLYValue = MOTLYScalar | MOTLYEnvRef | MOTLYNode[];

/**
 * A concrete node in the MOTLY tree.
 *
 * - `eq` — the node's assigned value: a scalar, an env ref ({@link MOTLYEnvRef}),
 *   or an array of nodes
 * - `properties` — named child nodes
 * - `deleted` — true if this node was explicitly deleted with `-name`
 */
export interface MOTLYNode {
  eq?: MOTLYValue;
  properties?: Record<string, MOTLYNode>;
  deleted?: boolean;
  /**
   * Where the node was made. Set when the node is first created and kept
   * through later writes to it, except that `:=`, a deletion, and the root of a
   * copy (by `:=` or an array element) give the node the location of that
   * statement or element, and a property an include creates gets the include's.
   * Nodes inside a copy keep the locations they had.
   */
  location?: MOTLYLocation;
}

/** A syntax or interpretation error, positioned in the text of one parse() call. */
export interface MOTLYError {
  /** Machine-readable error code (e.g. `"tag-parse-syntax-error"`). */
  code: string;
  /** Human-readable error message. */
  message: string;
  /** Which parse() call's text the error is in (0 for a schema). */
  parseId: number;
  /** Where the statement, array element or include that caused it starts. */
  begin: MOTLYPosition;
  /** Just past its last character. */
  end: MOTLYPosition;
}

/** An error from schema validation. */
export interface MOTLYSchemaError {
  /** Machine-readable error code (e.g. `"missing-required"`, `"wrong-type"`). */
  code: string;
  /** Human-readable error message. */
  message: string;
  /** Path to the offending node (e.g. `["metadata", "name"]`). */
  path: string[];
  /** Source location of the offending node (if available). */
  location?: MOTLYLocation;
}

/**
 * Create an empty property bag.
 *
 * Property names come from untrusted source text, so a bag must have no
 * prototype: a MOTLY property named `__proto__` or `toString` is an ordinary
 * entry, and on a plain `{}` it would instead read from or write to
 * `Object.prototype`. Every property bag in a MOTLY tree is built here.
 */
export function emptyProperties(): Record<string, MOTLYNode> {
  return Object.create(null) as Record<string, MOTLYNode>;
}

/**
 * Look up a name in a property bag, ignoring anything inherited. A bag handed
 * in by a caller may be a plain object, where `toString` answers a lookup
 * without being a property of the node.
 */
export function getProperty<T>(
  props: Record<string, T> | undefined,
  name: string
): T | undefined {
  if (props === undefined) return undefined;
  return Object.prototype.hasOwnProperty.call(props, name) ? props[name] : undefined;
}

/** Type guard: is this eq value an env reference? */
export function isEnvRef(eq: MOTLYNode["eq"]): eq is MOTLYEnvRef {
  return typeof eq === "object" && eq !== null && "env" in eq && !Array.isArray(eq) && !(eq instanceof Date);
}

/** Type guard: is this caught value a MOTLYError? */
export function isMotlyError(e: unknown): e is MOTLYError {
  return (
    typeof e === "object" && e !== null &&
    "code" in e && "message" in e && "parseId" in e && "begin" in e && "end" in e
  );
}

/** Options for creating a MOTLYSession. */
export interface MOTLYSessionOptions {
  /**
   * When true, every use of a `$`-reference (`= $y`, `:= $y`, an include `$y`,
   * and an array element `$y`) is the error `ref-not-allowed`, and the statement or
   * array element that holds it is treated as if the reference did not resolve:
   * nothing is copied. Default false.
   */
  disableReferences?: boolean;
  /**
   * How much the session's copies through references may read, across all of
   * its `parse()` calls: 1 for each node copied and each deleted marker passed
   * over, plus the UTF-8 bytes of every property name, string value and env
   * name copied. A copy that would pass this total is the error
   * `copy-limit-exceeded`, has no effect, and uses the rest up. A non-negative
   * integer; anything else makes the `MOTLYSession` constructor throw a
   * `RangeError`. Default 100000.
   */
  copyLimit?: number;
}

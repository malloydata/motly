import {
  MOTLYNode,
  MOTLYValue,
  isEnvRef,
  getProperty,
} from "../../interface/src/types";

/**
 * A path segment for navigating a Mot tree: a property name (string)
 * or an array index (number).
 */
export type MotPath = (string | number)[];

/**
 * A resolved value in a Mot node. Env vars have been substituted and
 * deletions consumed. Used by {@link MotFactory} to
 * communicate the resolved value to custom Mot implementations.
 */
export type MotResolvedValue<M extends Mot = Mot> =
  | { type: "string"; value: string }
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "date"; value: Date }
  | { type: "array"; value: M[] }
  | undefined;

/**
 * Factory for creating Mot instances. Pass via {@link GetMotOptions.factory}
 * to control what objects `MOTLYResult.getMot` produces (e.g., Tags with read
 * tracking).
 *
 * The factory's {@link createMot} receives a resolved value and a mutable
 * properties Map. The Map is empty at creation time and populated afterward —
 * implementations must read from it lazily (not copy at construction time).
 */
export interface MotFactory<M extends Mot = Mot> {
  /** Create a resolved Mot from a value and a lazily-populated properties Map. */
  createMot(value: MotResolvedValue<M>, properties: Map<string, M>): M;
  /** The singleton representing a missing/nonexistent node. */
  undefinedMot: M;
}

/** Options for `MOTLYResult.getMot`. */
export interface GetMotOptions<M extends Mot = Mot> {
  /** Environment variable map for resolving `@env.NAME` references. */
  env?: Record<string, string | undefined>;
  /** Factory for creating custom Mot implementations (e.g., Tags with read tracking). */
  factory?: MotFactory<M>;
}

// ---------------------------------------------------------------------------
// Abstract base class
// ---------------------------------------------------------------------------

/**
 * A resolved, read-only view of a MOTLY node.
 *
 * Every `Mot` has two independent aspects: a **value** (scalar, array, or
 * nothing) and **properties** (named child Mots). Environment variables have
 * been substituted and deletions consumed.
 *
 * Navigation with {@link get} never returns `undefined` — missing paths
 * produce the **Undefined Mot**, a singleton where `exists` is `false`
 * and all accessors return `undefined`. This enables safe chaining:
 *
 * ```ts
 * const port = config.get("server", "port").numeric(); // number | undefined
 * const port = config.numeric("server", "port");       // equivalent shorthand
 * ```
 *
 * Mot is an abstract class with two concrete subclasses:
 * - {@link MotValue} — a concrete node with a value and/or properties.
 * - `MotUndefined` — the singleton representing a missing node.
 *
 * Shared logic (path dispatch, array extraction, `has`) lives in the
 * abstract base. Subclasses implement only the leaf-level behaviour via
 * protected abstract methods.
 */
export abstract class Mot {
  /** `true` for any real node (including flags with no value). `false` only for the Undefined Mot. */
  abstract readonly exists: boolean;

  /** Leaf: string value at this node, or undefined. */
  protected abstract _text(): string | undefined;
  /** Leaf: numeric value at this node, or undefined. */
  protected abstract _numeric(): number | undefined;
  /** Leaf: boolean value at this node, or undefined. */
  protected abstract _boolean(): boolean | undefined;
  /** Leaf: date value at this node, or undefined. */
  protected abstract _date(): Date | undefined;
  /** Leaf: array elements at this node, or undefined. */
  protected abstract _values(): Mot[] | undefined;
  /** Leaf: value type at this node, or undefined. */
  protected abstract _valueType(): "string" | "number" | "boolean" | "date" | "array" | undefined;

  /**
   * Navigate by property names and/or array indices. Returns the Mot at the
   * end of the path. String segments navigate properties; number segments
   * index into array values. If any step does not exist, returns the
   * Undefined Mot.
   *
   * ```ts
   * config.get("server", "port")       // equivalent to
   * config.get("server").get("port")
   * ```
   */
  abstract get(...path: MotPath): Mot;

  /** The property names. Empty for nodes with no properties and for the Undefined Mot. */
  abstract get keys(): Iterable<string>;

  /** The `[name, Mot]` pairs for all properties. */
  abstract get entries(): Iterable<[string, Mot]>;

  // --- Shared concrete methods (path dispatch + leaf call) ---

  /**
   * The string value, or `undefined` if the value is not a string.
   * If path segments are provided, navigates first via {@link get}.
   */
  text(...path: MotPath): string | undefined {
    return this.get(...path)._text();
  }

  /**
   * The numeric value, or `undefined` if the value is not a number.
   * If path segments are provided, navigates first via {@link get}.
   */
  numeric(...path: MotPath): number | undefined {
    return this.get(...path)._numeric();
  }

  /**
   * The boolean value, or `undefined` if the value is not a boolean.
   * If path segments are provided, navigates first via {@link get}.
   */
  boolean(...path: MotPath): boolean | undefined {
    return this.get(...path)._boolean();
  }

  /**
   * The date value, or `undefined` if the value is not a date.
   * If path segments are provided, navigates first via {@link get}.
   */
  date(...path: MotPath): Date | undefined {
    return this.get(...path)._date();
  }

  /**
   * The type of the value slot, or `undefined` if the node has no value.
   * If path segments are provided, navigates first via {@link get}.
   */
  valueType(...path: MotPath): "string" | "number" | "boolean" | "date" | "array" | undefined {
    return this.get(...path)._valueType();
  }

  /**
   * The array elements as Mots, or `undefined` if the value is not an array.
   * Each call returns a new array. If path segments are provided, navigates
   * first via {@link get}.
   */
  values(...path: MotPath): Mot[] | undefined {
    return this.get(...path)._values()?.slice();
  }

  /** Element `index` of `mot`'s array value, or `undefined` if there is none. */
  protected static elementAt(mot: Mot, index: number): Mot | undefined {
    const arr = mot._values();
    if (!arr || !Number.isInteger(index) || index < 0 || index >= arr.length) return undefined;
    return arr[index];
  }

  /**
   * All array elements as strings, or `undefined` if any element is not a string.
   * If path segments are provided, navigates first via {@link get}.
   */
  texts(...path: MotPath): string[] | undefined {
    return this.elementValues(path, (m) => m._text());
  }

  /**
   * All array elements as numbers, or `undefined` if any element is not a number.
   * If path segments are provided, navigates first via {@link get}.
   */
  numerics(...path: MotPath): number[] | undefined {
    return this.elementValues(path, (m) => m._numeric());
  }

  /**
   * All array elements as booleans, or `undefined` if any element is not a boolean.
   * If path segments are provided, navigates first via {@link get}.
   */
  booleans(...path: MotPath): boolean[] | undefined {
    return this.elementValues(path, (m) => m._boolean());
  }

  /**
   * All array elements as Dates, or `undefined` if any element is not a date.
   * If path segments are provided, navigates first via {@link get}.
   */
  dates(...path: MotPath): Date[] | undefined {
    return this.elementValues(path, (m) => m._date());
  }

  /**
   * `leaf` of every element of the array at `path`, or `undefined` if there
   * is no array there or `leaf` gives `undefined` for any element.
   */
  private elementValues<T>(path: MotPath, leaf: (element: Mot) => T | undefined): T[] | undefined {
    const elements = this.get(...path)._values();
    if (!elements) return undefined;
    const result: T[] = [];
    for (const element of elements) {
      const value = leaf(element);
      if (value === undefined) return undefined;
      result.push(value);
    }
    return result;
  }

  /**
   * Returns `true` if the full path exists.
   * Equivalent to `.get(...path).exists`.
   */
  has(...path: MotPath): boolean {
    return this.get(...path).exists;
  }
}

// ---------------------------------------------------------------------------
// Concrete value node
// ---------------------------------------------------------------------------

/**
 * A concrete Mot node with a resolved value and/or properties.
 * Exported so that Tag (and similar wrappers) can extend it.
 */
export class MotValue<M extends Mot = Mot> extends Mot {
  readonly exists: boolean;
  protected readonly _val: MotResolvedValue<M>;
  protected readonly _props: Map<string, M>;

  constructor(
    value: MotResolvedValue<M>,
    properties: Map<string, M>,
    exists = true,
  ) {
    super();
    this._val = value;
    this._props = properties;
    this.exists = exists;
  }

  protected _text() {
    return this._val?.type === "string" ? this._val.value : undefined;
  }

  protected _numeric() {
    return this._val?.type === "number" ? this._val.value : undefined;
  }

  protected _boolean() {
    return this._val?.type === "boolean" ? this._val.value : undefined;
  }

  protected _date() {
    // A new Date each time: a caller may change the one it was given.
    return this._val?.type === "date" ? new Date(this._val.value.getTime()) : undefined;
  }

  protected _values() {
    return this._val?.type === "array" ? this._val.value : undefined;
  }

  protected _valueType() {
    return this._val?.type;
  }

  get keys(): Iterable<string> {
    return this._props.keys();
  }

  get entries(): Iterable<[string, Mot]> {
    return this._props.entries();
  }

  get(...path: MotPath): Mot {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let current: Mot = this;
    for (const seg of path) {
      if (typeof seg === "number") {
        current = Mot.elementAt(current, seg) ?? undefinedMot;
      } else if (current === this) {
        current = this._props.get(seg) ?? undefinedMot;
      } else {
        current = current.get(seg);
      }
      if (!current.exists) return undefinedMot;
    }
    return current;
  }
}

// ---------------------------------------------------------------------------
// Undefined singleton
// ---------------------------------------------------------------------------

const EMPTY_ITER: Iterable<never> = {
  [Symbol.iterator]: () => ({
    next: () => ({ done: true as const, value: undefined as never }),
  }),
};

class MotUndefined extends Mot {
  readonly exists = false;

  protected _text() { return undefined; }
  protected _numeric() { return undefined; }
  protected _boolean() { return undefined; }
  protected _date() { return undefined; }
  protected _values() { return undefined; }
  protected _valueType() { return undefined; }

  get keys(): Iterable<string> { return EMPTY_ITER; }
  get entries(): Iterable<[string, Mot]> { return EMPTY_ITER; }

  get(..._path: MotPath): Mot { return this; }
}

const undefinedMot: Mot = new MotUndefined();

// ---------------------------------------------------------------------------
// Default factory
// ---------------------------------------------------------------------------

/** Builds the plain `Mot` that `getMot` returns when it is given no factory. */
export const defaultFactory: MotFactory = {
  createMot(value: MotResolvedValue, properties: Map<string, Mot>): Mot {
    return new MotValue(value, properties);
  },
  undefinedMot,
};

// ---------------------------------------------------------------------------
// buildMot — resolves the parse tree into a Mot tree
// ---------------------------------------------------------------------------

export function buildMot<M extends Mot>(
  root: MOTLYNode,
  factory: MotFactory<M>,
  env?: Record<string, string | undefined>,
): M {
  const undef = factory.undefinedMot;

  function resolveNode(node: MOTLYNode): M {
    if (node.deleted) return undef;

    const properties = new Map<string, M>();
    const mot = factory.createMot(resolveEq(node.eq), properties);

    if (node.properties) {
      for (const [key, child] of Object.entries(node.properties)) {
        const childMot = resolveNode(child);
        if (childMot.exists) {
          properties.set(key, childMot);
        }
      }
    }

    return mot;
  }

  function resolveEq(eq: MOTLYValue | undefined): MotResolvedValue<M> {
    if (eq === undefined) return undefined;
    if (isEnvRef(eq)) {
      const val = getProperty(env, eq.env);
      if (val === undefined) return undefined;
      return { type: "string", value: val };
    }
    if (Array.isArray(eq)) {
      return { type: "array", value: eq.map(resolveNode) };
    }
    if (typeof eq === "string") return { type: "string", value: eq };
    if (typeof eq === "number") return { type: "number", value: eq };
    if (typeof eq === "boolean") return { type: "boolean", value: eq };
    if (eq instanceof Date) return { type: "date", value: new Date(eq.getTime()) };
    return undefined;
  }

  return resolveNode(root);
}

/** A point in the input: 0-based line, 0-based column, and absolute offset. */
export interface Position {
  line: number;
  column: number;
  offset: number;
}

/** A source span (begin..end) within a single parse() call. */
export interface Span {
  begin: Position;
  end: Position;
}

/**
 * No node may be deeper than this (the root is at depth 0), and no syntax may
 * nest `{ ... }` blocks and `[ ... ]` arrays deeper than this.
 */
export const MAX_DEPTH = 100;

/** A `$`-reference: `ups` counts the `^`s (0 for an absolute reference). */
export interface Reference {
  kind: "reference";
  ups: number;
  path: RefPathSegment[];
}

/** A scalar or reference value. */
export type ScalarValue =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  // `time` is milliseconds since the epoch, as `Date.prototype.getTime` gives it.
  | { kind: "date"; time: number }
  | Reference
  | { kind: "none" }
  | { kind: "env"; name: string };

/** A segment in a reference path: a named property, or an array index as written and as a number. */
export type RefPathSegment =
  | { kind: "name"; name: string }
  | { kind: "index"; index: number; written: string };

/** A value that can be assigned with `=`. */
export type TagValue =
  | { kind: "scalar"; value: ScalarValue }
  | { kind: "array"; elements: ArrayElement[] };

/** An element in an array literal. */
export interface ArrayElement {
  value: TagValue | null;
  properties: Statement[] | null;
  span: Span;
}

/** A parsed statement (the IR between the parser and interpreter). */
export type Statement =
  | {
      kind: "setEq";
      path: string[];
      value: TagValue;
      properties: Statement[] | null;
      span: Span;
    }
  | {
      kind: "assignBoth";
      path: string[];
      value: TagValue;
      properties: Statement[] | null;
      span: Span;
    }
  | {
      kind: "replaceProperties";
      path: string[];
      properties: Statement[];
      span: Span;
    }
  | {
      kind: "updateProperties";
      path: string[];
      properties: Statement[];
      span: Span;
    }
  | {
      kind: "define";
      path: string[];
      deleted: boolean;
      span: Span;
    }
  | { kind: "clearAll"; span: Span }
  | { kind: "include"; ref: Reference; span: Span };

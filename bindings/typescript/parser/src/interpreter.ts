import {
  Statement,
  ArrayElement,
  Reference,
  ScalarValue,
  Span,
  MAX_DEPTH,
} from "./ast";
import {
  MOTLYNode,
  MOTLYError,
  MOTLYLocation,
  MOTLYSessionOptions,
  MOTLYValue,
  emptyProperties,
  getProperty,
  isEnvRef,
} from "../../interface/src/types";
import { copyLiveNode, copyLiveValue } from "./clone";
import { formatReference } from "./parser";

const DEFAULT_COPY_LIMIT = 100000;

type InterpretErrorCode =
  | "unresolved-reference"
  | "reference-has-no-value"
  | "reference-has-no-properties"
  | "ref-not-allowed"
  | "copy-limit-exceeded"
  | "nesting-too-deep";

type StatementOf<K extends Statement["kind"]> = Extract<Statement, { kind: K }>;

/**
 * What a use of a reference copies: `x = $y` the value, `x := $y` and an
 * array element the whole node, an include the properties.
 */
type CopyOf = "value" | "node" | "properties";

/**
 * One level of the tree as a statement sees it: the node at that level, or
 * `undefined` where no node exists yet. Relative references climb these
 * levels with `^`; an array element is a level of its own, below the node
 * that holds the array.
 */
interface Scope {
  node: MOTLYNode | undefined;
  up: Scope | undefined;
  depth: number;
}

/** The level of a node that exists: the node a block of statements writes into. */
interface BlockScope extends Scope {
  node: MOTLYNode;
}

/**
 * Runs statements against one tree, in order, each seeing the tree as the
 * statements before it left it. One interpreter serves every `parse()` call of
 * a session, so the copy limit and the tree are shared across them.
 *
 * Every statement settles everything that could refuse it (references, copy
 * limit, depth) before it writes anything, so a refused statement leaves the
 * tree exactly as it was.
 */
export class Interpreter {
  readonly root: MOTLYNode = {};
  readonly errors: MOTLYError[] = [];
  private readonly rootScope: BlockScope;
  private readonly disableReferences: boolean;
  private readonly copyLimit: number;
  private copied = 0;
  private parseId = 0;

  constructor(options: MOTLYSessionOptions) {
    this.rootScope = { node: this.root, up: undefined, depth: 0 };
    this.disableReferences = options.disableReferences ?? false;
    this.copyLimit = options.copyLimit ?? DEFAULT_COPY_LIMIT;
  }

  /** Run the statements of one `parse()` call. */
  run(statements: Statement[], parseId: number): void {
    this.parseId = parseId;
    this.execBlock(statements, this.rootScope);
  }

  private execBlock(statements: Statement[], scope: BlockScope): void {
    for (const stmt of statements) {
      this.execStatement(stmt, scope);
    }
  }

  private execStatement(stmt: Statement, scope: BlockScope): void {
    switch (stmt.kind) {
      case "setEq":
        this.execSetEq(stmt, scope);
        break;
      case "assignBoth":
        this.execAssignBoth(stmt, scope);
        break;
      case "replaceProperties":
        this.execReplaceProperties(stmt, scope);
        break;
      case "updateProperties":
        this.execUpdateProperties(stmt, scope);
        break;
      case "define":
        this.execDefine(stmt, scope);
        break;
      case "clearAll":
        scope.node.properties = emptyProperties();
        break;
      case "include":
        this.execInclude(stmt, scope);
        break;
      default:
        assertNever(stmt);
    }
  }

  /** `path = value { ... }`: set the value, keep the properties, then merge the block. */
  private execSetEq(stmt: StatementOf<"setEq">, scope: BlockScope): void {
    const { path, value, span } = stmt;
    const depth = scope.depth + path.length;
    let eq: MOTLYValue | undefined;

    if (value.kind === "array") {
      if (!this.fitsDepth(depth + arrayHeight(value.elements), span)) return;
      eq = this.evalArray(value.elements, levelAt(scope, path));
    } else if (value.value.kind === "reference") {
      const source = this.settleCopy(value.value, "value", scope, holderPath(path), depth, span);
      if (source === undefined) return;
      eq = copyLiveValue(source.eq);
    } else {
      if (!this.fitsDepth(depth, span)) return;
      eq = scalarValue(value.value);
    }

    const holder = this.writePath(scope, path, span);
    const target = this.ensureChild(holder.node, lastName(path), span);
    if (eq === undefined) delete target.eq;
    else target.eq = eq;
    if (stmt.properties !== null) this.execBlock(stmt.properties, childScope(holder, target));
  }

  /** `path := value { ... }`: replace the node whole, then merge the block onto it. */
  private execAssignBoth(stmt: StatementOf<"assignBoth">, scope: BlockScope): void {
    const { path, value, span } = stmt;
    const depth = scope.depth + path.length;
    let fresh: MOTLYNode;

    if (value.kind === "array") {
      if (!this.fitsDepth(depth + arrayHeight(value.elements), span)) return;
      fresh = { eq: this.evalArray(value.elements, levelAt(scope, path)) };
    } else if (value.value.kind === "reference") {
      const source = this.settleCopy(value.value, "node", scope, holderPath(path), depth, span);
      if (source === undefined) return;
      fresh = copyLiveNode(source);
    } else {
      if (!this.fitsDepth(depth, span)) return;
      fresh = {};
      const eq = scalarValue(value.value);
      if (eq !== undefined) fresh.eq = eq;
    }
    fresh.location = this.location(span);

    const holder = this.writePath(scope, path, span);
    setChild(holder.node, lastName(path), fresh);
    if (stmt.properties !== null) this.execBlock(stmt.properties, childScope(holder, fresh));
  }

  /** `path: { ... }`: empty the node's properties, keep its value, then run the block. */
  private execReplaceProperties(stmt: StatementOf<"replaceProperties">, scope: BlockScope): void {
    const holder = this.pathHolder(scope, stmt.path, stmt.span);
    if (holder === undefined) return;
    const name = lastName(stmt.path);
    const existing = liveChild(holder.node, name);
    let target: MOTLYNode;
    if (existing !== undefined) {
      delete existing.properties;
      target = existing;
    } else {
      target = { location: this.location(stmt.span) };
      setChild(holder.node, name, target);
    }
    this.execBlock(stmt.properties, childScope(holder, target));
  }

  /** `path { ... }`: merge the block into the node. */
  private execUpdateProperties(stmt: StatementOf<"updateProperties">, scope: BlockScope): void {
    const holder = this.pathHolder(scope, stmt.path, stmt.span);
    if (holder === undefined) return;
    const target = this.ensureChild(holder.node, lastName(stmt.path), stmt.span);
    this.execBlock(stmt.properties, childScope(holder, target));
  }

  /** `path` makes the node exist; `-path` leaves a deleted marker there. */
  private execDefine(stmt: StatementOf<"define">, scope: BlockScope): void {
    const holder = this.pathHolder(scope, stmt.path, stmt.span);
    if (holder === undefined) return;
    const name = lastName(stmt.path);
    if (stmt.deleted) {
      setChild(holder.node, name, { deleted: true, location: this.location(stmt.span) });
    } else {
      this.ensureChild(holder.node, name, stmt.span);
    }
  }

  /** `$y` as a statement: merge `y`'s properties into the block's node at every depth, all or none. */
  private execInclude(stmt: StatementOf<"include">, scope: BlockScope): void {
    const { span } = stmt;
    const source = this.settleCopy(stmt.ref, "properties", scope, [], scope.depth, span);
    const props = source?.properties;
    if (props === undefined) return;

    // Every copy is made before any is written: `y` may be the block's node itself.
    const names = Object.keys(props).filter((name) => !props[name].deleted);
    const copies = names.map((name) => copyLiveNode(props[name]));
    for (let i = 0; i < names.length; i++) {
      this.mergeChild(scope.node, names[i], copies[i], span);
    }
  }

  /**
   * Merge `copy` into the child `name` of `node`, as a `name { ... }` block
   * holding the copy's contents would: a child that does not exist becomes the
   * copy; one that does takes the copy's value, if it has one, and each of the
   * copy's properties in the same way.
   */
  private mergeChild(node: MOTLYNode, name: string, copy: MOTLYNode, span: Span): void {
    const existing = liveChild(node, name);
    if (existing === undefined) {
      copy.location = this.location(span);
      setChild(node, name, copy);
      return;
    }
    if (copy.eq !== undefined) existing.eq = copy.eq;
    if (copy.properties === undefined) return;
    for (const child of Object.keys(copy.properties)) {
      this.mergeChild(existing, child, copy.properties[child], span);
    }
  }

  /** Work out the elements of an array literal held at `holder`, left to right. */
  private evalArray(elements: ArrayElement[], holder: Scope): MOTLYNode[] {
    const nodes: MOTLYNode[] = [];
    for (const el of elements) {
      nodes.push(this.evalElement(el, holder));
    }
    return nodes;
  }

  /** An element whose reference is refused is an empty node, and its block does not run. */
  private evalElement(el: ArrayElement, holder: Scope): MOTLYNode {
    const depth = holder.depth + 1;
    const value = el.value;
    let node: MOTLYNode = { location: this.location(el.span) };

    if (value !== null) {
      if (value.kind === "array") {
        node.eq = this.evalArray(value.elements, { node, up: holder, depth });
      } else if (value.value.kind === "reference") {
        const source = this.settleCopy(value.value, "node", holder, [], depth, el.span);
        if (source === undefined) return node;
        node = copyLiveNode(source);
        node.location = this.location(el.span);
      } else {
        const eq = scalarValue(value.value);
        if (eq !== undefined) node.eq = eq;
      }
    }

    if (el.properties !== null) {
      this.execBlock(el.properties, { node, up: holder, depth });
    }
    return node;
  }

  /**
   * Settle a copy through `ref` in the order the language checks it, and
   * report the first thing that refuses it: references disabled, a reference
   * that does not resolve, a source without what is copied, the copy limit,
   * and last the depth the copy would reach. The copy is charged to the
   * session before the depth test. Returns the node to copy from, or
   * `undefined` if nothing is to be copied.
   *
   * `destDepth` is the depth of the node the copy is written as: for an
   * include, the block's node, below which the copied properties go.
   */
  private settleCopy(
    ref: Reference, copyOf: CopyOf, base: Scope, holderPath: string[], destDepth: number, span: Span,
  ): MOTLYNode | undefined {
    const source = this.resolve(ref, base, holderPath, span);
    if (source === undefined || !this.hasWhatIsCopied(source, copyOf, ref, span)) return undefined;

    const measure = new CopyMeasure(this.copyLimit - this.copied);
    const height = measure.copy(source, copyOf);
    if (measure.exceeded) {
      // Used up, so no later copy that costs anything can make a walk read more than one node.
      this.copied = this.copyLimit;
      this.fail(span, "copy-limit-exceeded",
        `Copying "${formatReference(ref)}" would exceed this session's copy limit of ${this.copyLimit}`);
      return undefined;
    }
    this.copied += measure.count;

    if (!this.fitsDepth(destDepth + height, span)) return undefined;
    return source;
  }

  /**
   * Whether `source` has what a copy of `copyOf` takes, after reporting why
   * not where that is an error. A value copy of a node with property entries
   * but no value is an error; an include of a node with a value but no
   * property entries is an error, and of one with neither copies nothing.
   */
  private hasWhatIsCopied(source: MOTLYNode, copyOf: CopyOf, ref: Reference, span: Span): boolean {
    switch (copyOf) {
      case "value":
        if (source.eq === undefined && entryCount(source.properties) > 0) {
          this.fail(span, "reference-has-no-value",
            `"${formatReference(ref)}" has properties but no value; use := to copy it`);
          return false;
        }
        return true;
      case "node":
        return true;
      case "properties":
        if (entryCount(source.properties) > 0) return true;
        if (source.eq !== undefined) {
          this.fail(span, "reference-has-no-properties",
            `"${formatReference(ref)}" has a value but no properties; use = to copy its value`);
        }
        return false;
      default:
        return assertNever(copyOf);
    }
  }

  /**
   * The node `ref` names, or `undefined` after reporting why there is none.
   *
   * The statement that holds the reference writes a node whose holder is
   * `base` followed by the names in `holderPath`; `$^` names the level above
   * that holder.
   */
  private resolve(ref: Reference, base: Scope, holderPath: string[], span: Span): MOTLYNode | undefined {
    if (this.disableReferences) {
      this.fail(span, "ref-not-allowed", "References are not allowed in this session");
      return undefined;
    }

    let node: MOTLYNode | undefined;
    if (ref.ups === 0) {
      node = this.root;
    } else if (ref.ups <= holderPath.length) {
      node = base.node;
      for (let i = 0; i < holderPath.length - ref.ups && node !== undefined; i++) {
        node = liveChild(node, holderPath[i]);
      }
    } else {
      let level: Scope | undefined = base;
      for (let i = 0; i < ref.ups - holderPath.length && level !== undefined; i++) {
        level = level.up;
      }
      node = level?.node;
    }

    for (const seg of ref.path) {
      if (node === undefined) break;
      if (seg.kind === "name") {
        node = liveChild(node, seg.name);
      } else {
        const eq = node.eq;
        node = Array.isArray(eq) && seg.index < eq.length ? eq[seg.index] : undefined;
      }
    }

    if (node === undefined) {
      this.fail(span, "unresolved-reference", `Reference "${formatReference(ref)}" could not be resolved`);
    }
    return node;
  }

  /**
   * The holder of the node a statement with no value writes at `path`, made
   * to exist, or `undefined` after reporting that the node would be too deep.
   */
  private pathHolder(scope: BlockScope, path: string[], span: Span): BlockScope | undefined {
    if (!this.fitsDepth(scope.depth + path.length, span)) return undefined;
    return this.writePath(scope, path, span);
  }

  /**
   * The holder of the node at `path` below `scope`, making every node on the
   * way exist. A deleted marker on the way is replaced by a fresh node.
   */
  private writePath(scope: BlockScope, path: string[], span: Span): BlockScope {
    let holder = scope;
    for (let i = 0; i < path.length - 1; i++) {
      holder = childScope(holder, this.ensureChild(holder.node, path[i], span));
    }
    return holder;
  }

  /** The live child `name` of `node`, created (or made fresh over a deleted marker) if missing. */
  private ensureChild(node: MOTLYNode, name: string, span: Span): MOTLYNode {
    const existing = liveChild(node, name);
    if (existing !== undefined) return existing;
    const fresh: MOTLYNode = { location: this.location(span) };
    setChild(node, name, fresh);
    return fresh;
  }

  private fitsDepth(depth: number, span: Span): boolean {
    if (depth <= MAX_DEPTH) return true;
    this.fail(span, "nesting-too-deep", `Nesting deeper than ${MAX_DEPTH} levels`);
    return false;
  }

  private fail(span: Span, code: InterpretErrorCode, message: string): void {
    this.errors.push({
      code,
      message,
      parseId: this.parseId,
      begin: { ...span.begin },
      end: { ...span.end },
    });
  }

  private location(span: Span): MOTLYLocation {
    return { parseId: this.parseId, begin: span.begin, end: span.end };
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled case: ${JSON.stringify(value)}`);
}

function childScope(holder: BlockScope, node: MOTLYNode): BlockScope {
  return { node, up: holder, depth: holder.depth + 1 };
}

/** The names from a statement's block down to the holder of the node it writes. */
function holderPath(path: string[]): string[] {
  return path.slice(0, -1);
}

/** The name of the node a statement writes; the parser never makes an empty path. */
function lastName(path: string[]): string {
  return path[path.length - 1];
}

/** The level at `path` below `scope` as the tree stands, whether or not its nodes exist. */
function levelAt(scope: Scope, path: string[]): Scope {
  let level = scope;
  for (const name of path) {
    const node = level.node === undefined ? undefined : liveChild(level.node, name);
    level = { node, up: level, depth: level.depth + 1 };
  }
  return level;
}

/**
 * How many entries each property bag holds, deleted markers included, kept
 * because counting the keys of a wide bag costs its whole width. A bag's count
 * is cached the first time the interpreter counts it; from then on `setChild`
 * is the only thing that adds an entry to that bag, and keeps the count
 * current. The bags the copy functions in clone.ts fill are new, so none of
 * them has a count yet while it is filled. Entries are never removed from a
 * bag; a bag is only ever dropped whole.
 */
const entryCounts = new WeakMap<Record<string, MOTLYNode>, number>();

function entryCount(bag: Record<string, MOTLYNode> | undefined): number {
  if (bag === undefined) return 0;
  let count = entryCounts.get(bag);
  if (count === undefined) {
    count = Object.keys(bag).length;
    entryCounts.set(bag, count);
  }
  return count;
}

function liveChild(node: MOTLYNode, name: string): MOTLYNode | undefined {
  const child = getProperty(node.properties, name);
  return child === undefined || child.deleted ? undefined : child;
}

function setChild(node: MOTLYNode, name: string, child: MOTLYNode): void {
  const bag = (node.properties ??= emptyProperties());
  const count = entryCounts.get(bag);
  if (count !== undefined && getProperty(bag, name) === undefined) {
    entryCounts.set(bag, count + 1);
  }
  bag[name] = child;
}

/** The value of a scalar literal; `undefined` for `@none`. */
function scalarValue(sv: Exclude<ScalarValue, Reference>): MOTLYValue | undefined {
  switch (sv.kind) {
    case "string":
    case "number":
    case "boolean":
      return sv.value;
    case "date":
      return new Date(sv.time);
    case "env":
      return { env: sv.name };
    case "none":
      return undefined;
    default:
      return assertNever(sv);
  }
}

/** 0 for `[]`, otherwise 1 plus the largest height of an array written directly as an element. */
function arrayHeight(elements: ArrayElement[]): number {
  if (elements.length === 0) return 0;
  let nested = 0;
  for (const el of elements) {
    if (el.value !== null && el.value.kind === "array") {
      nested = Math.max(nested, arrayHeight(el.value.elements));
    }
  }
  return 1 + nested;
}

/**
 * Counts what a copy reads: 1 for each node and each deleted marker it meets,
 * plus the UTF-8 bytes of each property name below the copied node and of each
 * string value and env name. It gives up as soon as the count passes `limit`,
 * and before walking a bag or an array, or measuring a string, it refuses one
 * that cannot fit even at its smallest, so no walk reads more than it pays for.
 * Once `exceeded`, the heights it returns mean nothing.
 */
class CopyMeasure {
  count = 0;

  constructor(private readonly limit: number) {}

  get exceeded(): boolean {
    return this.count > this.limit;
  }

  /**
   * Count what a copy of `copyOf` reads from `source`; return the height of
   * what it writes below the node it writes (for an include, 1 plus the
   * tallest property).
   */
  copy(source: MOTLYNode, copyOf: CopyOf): number {
    switch (copyOf) {
      case "value":
        return this.value(source.eq);
      case "node":
        return this.node(source);
      case "properties":
        return this.properties(source.properties);
      default:
        return assertNever(copyOf);
    }
  }

  /** Count `node` and everything below it; return its height. */
  private node(node: MOTLYNode): number {
    this.count++;
    if (this.exceeded) return 0;
    const height = this.value(node.eq);
    if (this.exceeded) return height;
    return Math.max(height, this.properties(node.properties));
  }

  /**
   * Count each entry of a bag (a marker 1, a live entry its name and its node);
   * return 1 plus the tallest live entry, or 0 if there is none.
   */
  private properties(bag: Record<string, MOTLYNode> | undefined): number {
    if (bag === undefined || !this.fits(entryCount(bag))) return 0;
    let height = 0;
    for (const name of Object.keys(bag)) {
      if (this.exceeded) break;
      const child = bag[name];
      if (child.deleted) {
        this.count++;
      } else {
        this.text(name);
        if (!this.exceeded) height = Math.max(height, 1 + this.node(child));
      }
    }
    return height;
  }

  /** Count a value: its text, or its element nodes; return its height (0 unless a non-empty array). */
  private value(eq: MOTLYValue | undefined): number {
    if (typeof eq === "string") {
      this.text(eq);
      return 0;
    }
    if (isEnvRef(eq)) {
      this.text(eq.env);
      return 0;
    }
    if (!Array.isArray(eq) || !this.fits(eq.length)) return 0;
    let height = 0;
    for (const el of eq) {
      if (this.exceeded) break;
      height = Math.max(height, 1 + this.node(el));
    }
    return height;
  }

  private text(s: string): void {
    // A string's UTF-16 length is never more than its UTF-8 length, and costs nothing to read.
    if (this.fits(s.length)) this.count += utf8Length(s);
  }

  /** Whether `atLeast` more could still be counted; if not, the measure is exceeded. */
  private fits(atLeast: number): boolean {
    if (this.count + atLeast <= this.limit) return true;
    this.count = this.limit + 1;
    return false;
  }
}

function utf8Length(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next < 0xe000) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

import {
  MOTLYNode,
  MOTLYError,
  MOTLYParseResult,
  MOTLYSessionOptions,
  MOTLYSchemaError,
  isMotlyError,
} from "../../interface/src/types";
import { Statement } from "./ast";
import { parse } from "./parser";
import { Interpreter } from "./interpreter";
import { validateSchema } from "./validate";
import { cloneNode } from "./clone";
import { Mot, MotFactory, GetMotOptions, buildMot, defaultFactory } from "./mot";

/**
 * A write-only MOTLY parsing session that accumulates input.
 *
 * Call `parse()` to accumulate statements, then `finish()` to interpret
 * everything and get an immutable `MOTLYResult`. The session is spent
 * after `finish()` — create a new one to start over.
 *
 * The API is staged this way so that an engine written in another language,
 * such as the Rust implementation compiled to WebAssembly, can sit behind it
 * unchanged. Source text crosses to the engine once per `parse()`, which
 * answers only with that text's syntax errors, and the tree and the remaining
 * errors cross back once, at `finish()`. Nothing in between asks the engine a
 * question. Keep to that when adding to this class: whatever reads the tree
 * belongs on `MOTLYResult`.
 */
export class MOTLYSession {
  private accumulated: { stmts: Statement[]; parseId: number }[] = [];
  private nextParseId = 0;
  private options: MOTLYSessionOptions;
  private finished = false;
  private disposed = false;

  /** @throws RangeError if `options.copyLimit` is not a non-negative integer. */
  constructor(options?: MOTLYSessionOptions) {
    const copyLimit = options?.copyLimit;
    if (copyLimit !== undefined && !(Number.isInteger(copyLimit) && copyLimit >= 0)) {
      throw new RangeError(`copyLimit must be a non-negative integer, not ${String(copyLimit)}`);
    }
    // A copy, so that changing the caller's object later changes nothing here.
    this.options = { disableReferences: options?.disableReferences, copyLimit };
  }

  /**
   * Parse MOTLY source and accumulate statements.
   * Returns only syntax errors — semantic errors are deferred to `finish()`.
   */
  parse(source: string): MOTLYParseResult {
    this.ensureAlive();
    if (this.finished) {
      throw new Error("MOTLYSession is spent after finish() — create a new session");
    }
    const parseId = this.nextParseId++;
    try {
      const stmts = parse(source, parseId);
      this.accumulated.push({ stmts, parseId });
      return { parseId, errors: [] };
    } catch (e) {
      if (isMotlyError(e)) return { parseId, errors: [e] };
      throw e;
    }
  }

  /**
   * Run every accumulated statement, in the order parsed, and return an
   * immutable result. The session is spent after this call.
   */
  finish(): MOTLYResult {
    this.ensureAlive();
    if (this.finished) {
      throw new Error("finish() has already been called on this session");
    }
    this.finished = true;

    const interpreter = new Interpreter(this.options);
    for (const { stmts, parseId } of this.accumulated) {
      interpreter.run(stmts, parseId);
    }
    return new MOTLYResult(interpreter.root, interpreter.errors);
  }

  /**
   * Mark the session dead: after this, every other method throws. There are
   * no native resources to free in pure TS. Calling it again does nothing.
   */
  dispose(): void {
    this.disposed = true;
  }

  private ensureAlive(): void {
    if (this.disposed) {
      throw new Error("MOTLYSession has been disposed");
    }
  }
}

/**
 * Immutable result from `MOTLYSession.finish()`.
 * Interpretation has already happened.
 */
export class MOTLYResult {
  private value: MOTLYNode;
  private interpretationErrors: MOTLYError[];

  /** @internal */
  constructor(value: MOTLYNode, errors: MOTLYError[]) {
    this.value = value;
    this.interpretationErrors = errors;
  }

  /** The interpretation errors, in the order the statements ran; a fresh copy on every read. */
  get errors(): MOTLYError[] {
    return this.interpretationErrors.map((e) => ({ ...e, begin: { ...e.begin }, end: { ...e.end } }));
  }

  /** Return a deep clone of the interpreted tree. */
  getValue(): MOTLYNode {
    return cloneNode(this.value);
  }

  /** Return a resolved, read-only Mot view of the tree. */
  getMot(options?: Omit<GetMotOptions, "factory">): Mot;
  /** The same view, with every node built by `options.factory`. */
  getMot<M extends Mot>(options: GetMotOptions<M> & { factory: MotFactory<M> }): M;
  getMot<M extends Mot>(options?: GetMotOptions<M>): Mot | M {
    // buildMot reads the tree and copies the one mutable thing it hands on, a Date.
    return options?.factory
      ? buildMot(this.value, options.factory, options.env)
      : buildMot(this.value, defaultFactory, options?.env);
  }
}

/**
 * A parsed MOTLY schema, independent of any session.
 *
 * Schemas use TYPES for reuse, not $-references: a schema is interpreted with
 * references disabled, so any reference is the error `ref-not-allowed`.
 */
export class MOTLYSchema {
  private tree: MOTLYNode;

  private constructor(tree: MOTLYNode) {
    this.tree = tree;
  }

  /**
   * Parse MOTLY source as a schema.
   * Returns the schema and any parse/interpretation errors.
   */
  static parse(source: string): { schema: MOTLYSchema; errors: MOTLYError[] } {
    try {
      const stmts = parse(source, 0);
      const interpreter = new Interpreter({ disableReferences: true });
      interpreter.run(stmts, 0);
      return { schema: new MOTLYSchema(interpreter.root), errors: interpreter.errors };
    } catch (e) {
      if (isMotlyError(e)) {
        return { schema: new MOTLYSchema({}), errors: [e] };
      }
      throw e;
    }
  }

  /** Validate a MOTLY data tree against this schema. */
  validate(tree: MOTLYNode): MOTLYSchemaError[] {
    return validateSchema(tree, this.tree);
  }
}

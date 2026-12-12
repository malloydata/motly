import {
  MOTLYNode,
  MOTLYSchemaError,
  getProperty,
} from "../../interface/src/types";
import { MAX_DEPTH } from "./ast";

/** Push a schema error, attaching node location if available. */
function pushSchemaError(
  errors: MOTLYSchemaError[],
  code: string,
  message: string,
  path: string[],
  node?: MOTLYNode
): void {
  const err: MOTLYSchemaError = { code, message, path };
  if (node?.location) err.location = node.location;
  errors.push(err);
}

// ── Schema Validation ───────────────────────────────────────────
//
// Implements the ALL-CAPS schema language defined in
// docs/schema_spec.md. Directives: TYPES, REQUIRED,
// OPTIONAL, ADDITIONAL, VALUE, ONEOF, ENUM, MATCHES, MIN, MAX,
// MIN_LENGTH, MAX_LENGTH, EXCLUSIVE, REQUIRES.

/**
 * How many constraints validation may be inside at once. One level of a
 * document can pass through two (an inline constraint and the union member it
 * names), so twice the deepest tree a session can build always fits.
 */
const MAX_VALIDATION_DEPTH = 2 * MAX_DEPTH;

/**
 * How many type names validation may be resolving at once. Every recursion in
 * the validator passes through a type name or through a constraint counted by
 * MAX_VALIDATION_DEPTH, so the two limits together keep it inside the stack
 * whatever the schema and the tree.
 */
const MAX_TYPE_NESTING = 500;

/**
 * What `pattern` uses that a MATCHES pattern may not: a back-reference or a
 * look-around. The schema language leaves them out so that a pattern can be
 * matched in time proportional to the string. This validator still runs the
 * pattern with `RegExp`, which backtracks, so a pattern such as `(x+x+)+y`
 * can take time exponential in the length of the string.
 */
function disallowedInPattern(pattern: string): "back-reference" | "look-around" | undefined {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!inClass && next !== undefined && next >= "1" && next <= "9") return "back-reference";
      if (!inClass && next === "k" && pattern[i + 2] === "<") return "back-reference";
      i++;
    } else if (inClass) {
      if (ch === "]") inClass = false;
    } else if (ch === "[") {
      inClass = true;
    } else if (ch === "(" && pattern[i + 1] === "?") {
      const kind = pattern.slice(i + 2, i + 4);
      if (kind[0] === "=" || kind[0] === "!" || kind === "<=" || kind === "<!") return "look-around";
    }
  }
  return undefined;
}

/**
 * Report that validation stops at `path` because it has gone as deep as it
 * may. A path longer than any document can nest is the tree's doing;
 * otherwise the schema's types nest that deep on their own.
 */
function pushTooDeep(errors: MOTLYSchemaError[], path: string[], target: MOTLYNode): void {
  if (path.length > MAX_DEPTH) {
    pushSchemaError(
      errors,
      "tree-too-deep",
      `Nested ${path.length} levels deep, deeper than validation follows; a MOTLY document nests at most ${MAX_DEPTH}`,
      [...path],
      target
    );
  } else {
    pushSchemaError(errors, "invalid-schema", "The schema's types nest too deep to follow here", [...path], target);
  }
}

// Pre-loaded types: the validator seeds the namespace with these
// before reading user-defined types from the schema's TYPES block.
const PRELOADED_TYPES: ReadonlyMap<string, MOTLYNode> = new Map<string, MOTLYNode>([
  ["string",  { properties: { VALUE: { eq: "string" } } }],
  ["number",  { properties: { VALUE: { eq: "number" } } }],
  ["integer", { properties: { VALUE: { eq: "integer" } } }],
  ["boolean", { properties: { VALUE: { eq: "boolean" } } }],
  ["date",    { properties: { VALUE: { eq: "date" } } }],
  ["flag",    { properties: { ADDITIONAL: { eq: "reject" } } }],
  ["tag",     { properties: { ADDITIONAL: { eq: "accept" } } }],
  ["any",     { properties: { ADDITIONAL: { eq: "accept" } } }],
]);

/** What one validateSchema() call keeps while it runs. */
interface Validation {
  types: ReadonlyMap<string, MOTLYNode>;
  /** For each type name asked about so far, whether it refers to itself. */
  selfReferential: Map<string, boolean>;
  /**
   * The errors from trying a node against a union member, by node and then by
   * `${depth} ${typeName}`. Every union tried on a parent tries its children
   * again, so without these a failing recursive union takes time exponential
   * in the depth of the tree. The depth is part of the key because where a
   * trial starts decides where it meets MAX_VALIDATION_DEPTH. Only the count
   * and the messages of a trial's errors are read, never their paths, so a
   * node reached by two paths can share them.
   */
  unionTrials: Map<MOTLYNode, Map<string, MOTLYSchemaError[]>>;
  /** How many type names are being resolved, each inside the one before. */
  typeNesting: number;
}

export function validateSchema(
  tag: MOTLYNode,
  schema: MOTLYNode
): MOTLYSchemaError[] {
  const errors: MOTLYSchemaError[] = [];
  const v: Validation = {
    types: buildTypesMap(schema, errors),
    selfReferential: new Map(),
    unionTrials: new Map(),
    typeNesting: 0,
  };
  validateConstraint(isPresent(tag) ? tag : {}, schema, v, [], errors, 0);
  return errors;
}

function buildTypesMap(
  schema: MOTLYNode,
  errors: MOTLYSchemaError[]
): Map<string, MOTLYNode> {
  const types = new Map(PRELOADED_TYPES);
  for (const [name, pv] of presentProperties(getDirective(schema, "TYPES"))) {
    if (PRELOADED_TYPES.has(name)) {
      errors.push({
        message: `Type "${name}" cannot shadow pre-loaded type`,
        path: ["TYPES", name],
        code: "invalid-schema",
      });
      continue;
    }
    types.set(name, pv);
  }
  return types;
}

// ── Reading the tree ────────────────────────────────────────────
//
// A deleted node does not exist for any reader of the tree: a deleted
// property is a missing property. The tree may come from a caller rather
// than a session, so anything where a node should be that is not an object
// is treated the same way.

function isPresent(node: unknown): node is MOTLYNode {
  return typeof node === "object" && node !== null && !(node as MOTLYNode).deleted;
}

function presentProperty(node: MOTLYNode, name: string): MOTLYNode | undefined {
  const props = node.properties;
  if (typeof props !== "object" || props === null) return undefined;
  const child = getProperty(props, name);
  return isPresent(child) ? child : undefined;
}

/** The node's present properties, in the order of its property bag. */
function presentProperties(node: MOTLYNode | undefined): [string, MOTLYNode][] {
  const props = node?.properties;
  if (typeof props !== "object" || props === null) return [];
  const present: [string, MOTLYNode][] = [];
  for (const key of Object.keys(props)) {
    const child = props[key];
    if (isPresent(child)) present.push([key, child]);
  }
  return present;
}

/** Read a directive property from a constraint node. */
function getDirective(node: MOTLYNode, name: string): MOTLYNode | undefined {
  return presentProperty(node, name);
}

// ── Core constraint validation ──────────────────────────────────

function validateConstraint(
  target: MOTLYNode,
  constraint: MOTLYNode,
  v: Validation,
  path: string[],
  errors: MOTLYSchemaError[],
  depth: number
): void {
  if (depth > MAX_VALIDATION_DEPTH) {
    pushTooDeep(errors, path, target);
    return;
  }

  // ONEOF — union dispatch
  const oneOfNode = getDirective(constraint, "ONEOF");
  if (oneOfNode && Array.isArray(oneOfNode.eq)) {
    validateOneOfArray(target, oneOfNode.eq, v, path, errors, depth);
    return;
  }

  // VALUE — value slot constraint
  const valueNode = getDirective(constraint, "VALUE");
  if (valueNode) {
    validateValue(target, valueNode, v.types, path, errors);
  }

  // Property structure (REQUIRED, OPTIONAL, ADDITIONAL, EXCLUSIVE, REQUIRES)
  validateProperties(target, constraint, v, path, errors, depth);
}

// ── Value slot validation ───────────────────────────────────────

function validateValue(
  target: MOTLYNode,
  valueNode: MOTLYNode,
  types: ReadonlyMap<string, MOTLYNode>,
  path: string[],
  errors: MOTLYSchemaError[]
): void {
  const eq = target.eq;
  const followed = new Set<string>();
  for (;;) {
    const valueType = typeof valueNode.eq === "string" ? valueNode.eq : undefined;
    if (!valueType) return;

    switch (valueType) {
      case "string":
        if (typeof eq !== "string") {
          pushSchemaError(errors, "wrong-type", `Expected string, got ${describeValue(eq)}`, [...path], target);
          return;
        }
        validateStringRefinements(eq, valueNode, path, errors, target);
        return;

      case "number":
        if (typeof eq !== "number") {
          pushSchemaError(errors, "wrong-type", `Expected number, got ${describeValue(eq)}`, [...path], target);
          return;
        }
        validateNumberRefinements(eq, valueNode, path, errors, target);
        return;

      case "integer":
        if (typeof eq !== "number" || !Number.isInteger(eq)) {
          pushSchemaError(errors, "wrong-type", `Expected integer, got ${describeValue(eq)}`, [...path], target);
          return;
        }
        validateNumberRefinements(eq, valueNode, path, errors, target);
        return;

      case "boolean":
        if (typeof eq !== "boolean") {
          pushSchemaError(errors, "wrong-type", `Expected boolean, got ${describeValue(eq)}`, [...path], target);
          return;
        }
        validateEnumRefinement(eq, valueNode, path, errors, target);
        return;

      case "date":
        if (!(eq instanceof Date)) {
          pushSchemaError(errors, "wrong-type", `Expected date, got ${describeValue(eq)}`, [...path], target);
          return;
        }
        validateEnumRefinement(eq, valueNode, path, errors, target);
        return;

      default: {
        // User-defined value type — resolve its VALUE constraint
        if (followed.has(valueType)) {
          pushSchemaError(errors, "invalid-schema", selfReference(valueType), [...path], target);
          return;
        }
        followed.add(valueType);
        const typeDef = types.get(valueType);
        if (!typeDef) {
          pushSchemaError(errors, "invalid-schema", `Unknown VALUE type "${valueType}"`, [...path], target);
          return;
        }
        const innerValue = getDirective(typeDef, "VALUE");
        if (!innerValue) {
          pushSchemaError(errors, "invalid-schema", `Type "${valueType}" cannot be used as a VALUE type (no VALUE constraint)`, [...path], target);
          return;
        }
        valueNode = innerValue;
      }
    }
  }
}

/** Describe a value for error messages. */
function describeValue(eq: unknown): string {
  if (eq === undefined) return "no value";
  if (eq instanceof Date) return Number.isNaN(eq.getTime()) ? "invalid date" : `date ${eq.toISOString()}`;
  if (Array.isArray(eq)) return "array";
  if (typeof eq === "string") return `string ${JSON.stringify(eq)}`;
  if (typeof eq === "number" || typeof eq === "boolean") return `${typeof eq} ${eq}`;
  return typeof eq;
}

function selfReference(typeName: string): string {
  return `Type "${typeName}" refers to itself without descending into the document`;
}

// ── Refinements ─────────────────────────────────────────────────

function validateStringRefinements(
  value: string,
  valueNode: MOTLYNode,
  path: string[],
  errors: MOTLYSchemaError[],
  target: MOTLYNode
): void {
  validateEnumRefinement(value, valueNode, path, errors, target);

  const matchesNode = getDirective(valueNode, "MATCHES");
  if (matchesNode && typeof matchesNode.eq === "string") {
    const disallowed = disallowedInPattern(matchesNode.eq);
    if (disallowed !== undefined) {
      pushSchemaError(errors, "invalid-schema", `MATCHES pattern "${matchesNode.eq}" uses a ${disallowed}, which MATCHES does not allow`, [...path], target);
    } else {
      try {
        const re = new RegExp(matchesNode.eq);
        if (!re.test(value)) {
          pushSchemaError(errors, "pattern-mismatch", `Value "${value}" does not match pattern "${matchesNode.eq}"`, [...path], target);
        }
      } catch (e) {
        pushSchemaError(errors, "invalid-schema", `Invalid regex pattern "${matchesNode.eq}": ${e}`, [...path], target);
      }
    }
  }

  const minLen = getDirective(valueNode, "MIN_LENGTH");
  if (minLen && typeof minLen.eq === "number" && value.length < minLen.eq) {
    pushSchemaError(errors, "length-violation", `String length ${value.length} is less than minimum ${minLen.eq}`, [...path], target);
  }

  const maxLen = getDirective(valueNode, "MAX_LENGTH");
  if (maxLen && typeof maxLen.eq === "number" && value.length > maxLen.eq) {
    pushSchemaError(errors, "length-violation", `String length ${value.length} exceeds maximum ${maxLen.eq}`, [...path], target);
  }
}

function validateNumberRefinements(
  value: number,
  valueNode: MOTLYNode,
  path: string[],
  errors: MOTLYSchemaError[],
  target: MOTLYNode
): void {
  validateEnumRefinement(value, valueNode, path, errors, target);

  const min = getDirective(valueNode, "MIN");
  if (min && typeof min.eq === "number" && value < min.eq) {
    pushSchemaError(errors, "out-of-range", `Value ${value} is less than minimum ${min.eq}`, [...path], target);
  }

  const max = getDirective(valueNode, "MAX");
  if (max && typeof max.eq === "number" && value > max.eq) {
    pushSchemaError(errors, "out-of-range", `Value ${value} exceeds maximum ${max.eq}`, [...path], target);
  }
}

function validateEnumRefinement(
  value: string | number | boolean | Date,
  valueNode: MOTLYNode,
  path: string[],
  errors: MOTLYSchemaError[],
  target: MOTLYNode
): void {
  const enumNode = getDirective(valueNode, "ENUM");
  if (!enumNode || !Array.isArray(enumNode.eq)) return;

  const matches = enumNode.eq.some((a) => {
    const aeq = a.eq;
    if (aeq instanceof Date && value instanceof Date) {
      return aeq.getTime() === value.getTime();
    }
    return aeq === value;
  });

  if (!matches) {
    const allowed = enumNode.eq.map((a) => String(a.eq));
    pushSchemaError(errors, "invalid-enum-value", `${describeValue(value)} is not one of: [${allowed.join(", ")}]`, [...path], target);
  }
}

// ── Property structure validation ───────────────────────────────

type AdditionalPolicy =
  | { kind: "reject" }
  | { kind: "accept" }
  | { kind: "type"; typeName: string }
  | { kind: "inline"; constraint: MOTLYNode };

const STRUCTURAL_DIRECTIVES = ["VALUE", "REQUIRED", "OPTIONAL", "ADDITIONAL", "ONEOF"];

function getAdditionalPolicy(constraint: MOTLYNode): AdditionalPolicy {
  const pv = getDirective(constraint, "ADDITIONAL");
  if (pv === undefined) return { kind: "reject" };

  if (typeof pv.eq === "string") {
    if (pv.eq === "reject") return { kind: "reject" };
    if (pv.eq === "accept") return { kind: "accept" };
    return { kind: "type", typeName: pv.eq };
  }

  // Inline constraint (has structural directives) or bare flag (accept)
  if (STRUCTURAL_DIRECTIVES.some((d) => getDirective(pv, d) !== undefined)) {
    return { kind: "inline", constraint: pv };
  }

  return { kind: "accept" }; // bare ADDITIONAL = accept
}

function validateProperties(
  target: MOTLYNode,
  constraint: MOTLYNode,
  v: Validation,
  path: string[],
  errors: MOTLYSchemaError[],
  depth: number
): void {
  const required = presentProperties(getDirective(constraint, "REQUIRED"));
  const optional = presentProperties(getDirective(constraint, "OPTIONAL"));
  const additional = getAdditionalPolicy(constraint);

  // Check required properties
  for (const [key, propDef] of required) {
    const propPath = [...path, key];
    const child = presentProperty(target, key);
    if (child === undefined) {
      pushSchemaError(errors, "missing-required", `Missing required property "${key}"`, propPath, target);
    } else {
      validatePropertyValue(child, propDef, v, propPath, errors, depth);
    }
  }

  // Check optional properties that exist
  for (const [key, propDef] of optional) {
    const child = presentProperty(target, key);
    if (child !== undefined) {
      validatePropertyValue(child, propDef, v, [...path, key], errors, depth);
    }
  }

  // Check unknown properties
  const knownKeys = new Set<string>();
  for (const [k] of required) knownKeys.add(k);
  for (const [k] of optional) knownKeys.add(k);

  for (const [key, child] of presentProperties(target)) {
    if (knownKeys.has(key)) continue;
    const propPath = [...path, key];
    switch (additional.kind) {
      case "reject":
        pushSchemaError(errors, "unknown-property", `Unknown property "${key}"`, propPath, child);
        break;
      case "accept":
        break;
      case "type":
        validatePropertyValue(child, { eq: additional.typeName }, v, propPath, errors, depth);
        break;
      case "inline":
        validateConstraint(child, additional.constraint, v, propPath, errors, depth + 1);
        break;
    }
  }

  // EXCLUSIVE group checks
  validateExclusiveGroups(required, optional, target, path, errors);

  // REQUIRES dependency checks
  validateRequiresDeps(required, optional, target, path, errors);
}

/**
 * Validate a target node against a property definition.
 *
 * A property definition is either:
 *   - A type reference: eq is a string type name (e.g. { eq: "string" })
 *   - An inline constraint: no eq, has directive properties (VALUE, REQUIRED, etc.)
 */
function validatePropertyValue(
  target: MOTLYNode,
  propDef: MOTLYNode,
  v: Validation,
  path: string[],
  errors: MOTLYSchemaError[],
  depth: number
): void {
  const typeName = typeof propDef.eq === "string" ? propDef.eq : undefined;
  if (typeName) {
    validateAgainstTypeName(target, typeName, v, path, errors, depth);
    return;
  }

  // Inline constraint
  validateConstraint(target, propDef, v, path, errors, depth + 1);
}

// ── Type resolution ─────────────────────────────────────────────

function validateAgainstTypeName(
  target: MOTLYNode,
  typeName: string,
  v: Validation,
  path: string[],
  errors: MOTLYSchemaError[],
  depth: number
): void {
  if (v.typeNesting >= MAX_TYPE_NESTING) {
    pushTooDeep(errors, path, target);
    return;
  }
  v.typeNesting++;
  resolveTypeName(target, typeName, v, path, errors, depth);
  v.typeNesting--;
}

function resolveTypeName(
  target: MOTLYNode,
  typeName: string,
  v: Validation,
  path: string[],
  errors: MOTLYSchemaError[],
  depth: number
): void {
  // Array type: "string[]", "TypeName[]"
  if (typeName.endsWith("[]")) {
    validateArrayType(target, typeName.slice(0, -2), v, path, errors, depth);
    return;
  }

  const typeDef = v.types.get(typeName);
  if (!typeDef) {
    pushSchemaError(errors, "invalid-schema", `Unknown type "${typeName}" in schema`, [...path], target);
    return;
  }

  if (refersToItself(typeName, v)) {
    pushSchemaError(errors, "invalid-schema", selfReference(typeName), [...path], target);
    return;
  }

  // Union shorthand at TYPES level: TypeName = [TypeA, TypeB]
  if (Array.isArray(typeDef.eq)) {
    validateOneOfArray(target, typeDef.eq, v, path, errors, depth);
    return;
  }

  validateConstraint(target, typeDef, v, path, errors, depth + 1);
}

/**
 * Whether trying a node against typeName can lead, through union members
 * alone, to trying the same node against typeName again. Such a type can
 * never be decided, whatever the node holds.
 */
function refersToItself(typeName: string, v: Validation): boolean {
  let answer = v.selfReferential.get(typeName);
  if (answer === undefined) {
    answer = false;
    const reached = new Set<string>();
    const pending = unionMemberNames(typeName, v.types);
    let name: string | undefined;
    while (!answer && (name = pending.pop()) !== undefined) {
      if (name === typeName) {
        answer = true;
      } else if (!reached.has(name)) {
        reached.add(name);
        for (const member of unionMemberNames(name, v.types)) pending.push(member);
      }
    }
    v.selfReferential.set(typeName, answer);
  }
  return answer;
}

/**
 * The type names a named union tries on the node itself. An array type
 * member tries the node's elements instead, so it is left out.
 */
function unionMemberNames(typeName: string, types: ReadonlyMap<string, MOTLYNode>): string[] {
  const typeDef = types.get(typeName);
  if (!typeDef || typeName.endsWith("[]")) return [];
  const members = Array.isArray(typeDef.eq) ? typeDef.eq : getDirective(typeDef, "ONEOF")?.eq;
  if (!Array.isArray(members)) return [];
  const names: string[] = [];
  for (const ref of members) {
    if (typeof ref.eq === "string" && !ref.eq.endsWith("[]")) names.push(ref.eq);
  }
  return names;
}

function validateArrayType(
  target: MOTLYNode,
  innerType: string,
  v: Validation,
  path: string[],
  errors: MOTLYSchemaError[],
  depth: number
): void {
  if (!Array.isArray(target.eq)) {
    pushSchemaError(errors, "wrong-type", `Expected ${innerType}[], got ${describeValue(target.eq)}`, [...path], target);
    return;
  }

  for (let i = 0; i < target.eq.length; i++) {
    const element = target.eq[i];
    if (!isPresent(element)) continue;
    validateAgainstTypeName(element, innerType, v, [...path, `[${i}]`], errors, depth);
  }
}

// ── Union validation ────────────────────────────────────────────

function validateOneOfArray(
  target: MOTLYNode,
  typeRefs: MOTLYNode[],
  v: Validation,
  path: string[],
  errors: MOTLYSchemaError[],
  depth: number
): void {
  const typeNames: string[] = [];
  let bestErrors: MOTLYSchemaError[] | undefined;
  let bestBranch: string | undefined;

  for (const ref of typeRefs) {
    const name = typeof ref.eq === "string" ? ref.eq : undefined;
    if (!name) continue;
    typeNames.push(name);

    const trialErrors = unionTrial(target, name, v, path, depth);
    if (trialErrors.length === 0) return; // matches this branch

    if (!bestErrors || trialErrors.length < bestErrors.length) {
      bestErrors = trialErrors;
      bestBranch = name;
    }
  }

  let msg = `Value does not match any type in oneOf: [${typeNames.join(", ")}]`;
  if (bestErrors && bestErrors.length > 0 && typeNames.length > 1) {
    const details = bestErrors.map((e) => e.message).join("; ");
    msg += `. Closest match "${bestBranch}": ${details}`;
  }

  pushSchemaError(errors, "wrong-type", msg, [...path], target);
}

function unionTrial(
  target: MOTLYNode,
  typeName: string,
  v: Validation,
  path: string[],
  depth: number
): MOTLYSchemaError[] {
  let trials = v.unionTrials.get(target);
  if (!trials) {
    trials = new Map();
    v.unionTrials.set(target, trials);
  }
  const key = `${depth} ${typeName}`;
  let trialErrors = trials.get(key);
  if (!trialErrors) {
    trialErrors = [];
    validateAgainstTypeName(target, typeName, v, path, trialErrors, depth);
    trials.set(key, trialErrors);
  }
  return trialErrors;
}

// ── Metadata validation ─────────────────────────────────────────

function validateExclusiveGroups(
  required: [string, MOTLYNode][],
  optional: [string, MOTLYNode][],
  target: MOTLYNode,
  path: string[],
  errors: MOTLYSchemaError[]
): void {
  const groups = new Map<string, string[]>();

  function collect(propDefs: [string, MOTLYNode][]) {
    for (const [key, pv] of propDefs) {
      const exclusive = getDirective(pv, "EXCLUSIVE");
      if (!exclusive) continue;

      let groupNames: string[];
      if (typeof exclusive.eq === "string") {
        groupNames = [exclusive.eq];
      } else if (Array.isArray(exclusive.eq)) {
        groupNames = exclusive.eq.map((e) => String(e.eq));
      } else {
        continue;
      }

      for (const g of groupNames) {
        const members = groups.get(g);
        if (members) members.push(key);
        else groups.set(g, [key]);
      }
    }
  }

  collect(required);
  collect(optional);

  for (const [group, members] of groups) {
    const present = members.filter((m) => presentProperty(target, m) !== undefined);
    if (present.length > 1) {
      pushSchemaError(errors, "exclusive-violation", `Properties [${present.join(", ")}] are mutually exclusive (group "${group}")`, [...path]);
    }
  }
}

function validateRequiresDeps(
  required: [string, MOTLYNode][],
  optional: [string, MOTLYNode][],
  target: MOTLYNode,
  path: string[],
  errors: MOTLYSchemaError[]
): void {
  function check(propDefs: [string, MOTLYNode][]) {
    for (const [key, pv] of propDefs) {
      if (presentProperty(target, key) === undefined) continue; // property not present
      const requires = getDirective(pv, "REQUIRES");
      if (!requires || !Array.isArray(requires.eq)) continue;

      for (const req of requires.eq) {
        const reqName = typeof req.eq === "string" ? req.eq : undefined;
        if (!reqName) continue;
        if (presentProperty(target, reqName) === undefined) {
          pushSchemaError(errors, "requires-violation", `Property "${key}" requires "${reqName}" to be present`, [...path, key]);
        }
      }
    }
  }

  check(required);
  check(optional);
}

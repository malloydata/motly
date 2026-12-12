import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import {
  MOTLYSession,
  MOTLYResult,
  MOTLYSchema,
  MOTLYSchemaError,
  MOTLYSessionOptions,
  MOTLYError,
  MOTLYNode,
  MOTLYLocation,
} from "../build/parser/src/index";

// ── Fixture loading ─────────────────────────────────────────────

const fixturesDir = path.resolve(__dirname, "..", "..", "..", "..", "test-data", "fixtures");

function loadFixtures<T>(name: string): T {
  const raw = fs.readFileSync(path.join(fixturesDir, name), "utf-8");
  return JSON.parse(raw) as T;
}

// ── Helpers ─────────────────────────────────────────────────────

/**
 * The moment a fixture's `{"$date": ...}` names. The text is a MOTLY date
 * literal without its `@`: an offset written in it is honoured, and a date or
 * time written without one is in UTC.
 */
function fixtureDate(text: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/.exec(text);
  assert.ok(match, `not a date literal: ${text}`);
  const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "", sign, offsetHour = "0", offsetMinute = "0"] = match;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  date.setUTCHours(Number(hour), Number(minute), Number(second), Number(fraction.padEnd(3, "0").slice(0, 3)));
  const offsetMinutes = (sign === "-" ? -1 : 1) * (Number(offsetHour) * 60 + Number(offsetMinute));
  return new Date(date.getTime() - offsetMinutes * 60_000);
}

/** Convert $date objects in fixture expected values to Date objects. */
function hydrateValue(v: any): any {
  if (v === null || v === undefined) return v;
  if (typeof v !== "object") return v;
  if ("$date" in v && typeof v.$date === "string") {
    return fixtureDate(v.$date);
  }
  if (Array.isArray(v)) {
    return v.map(hydrateValue);
  }
  // Null-prototype: a fixture may name a property "__proto__", which on a
  // plain object would set the prototype instead of adding the key.
  const result: any = Object.create(null);
  for (const key of Object.keys(v)) {
    result[key] = hydrateValue(v[key]);
  }
  return result;
}

/** Deep equality for MOTLYValue that handles Date objects. */
function deepEqual(actual: any, expected: any): void {
  if (expected instanceof Date) {
    assert.ok(actual instanceof Date, `Expected Date, got ${typeof actual}: ${JSON.stringify(actual)}`);
    assert.equal(actual.getTime(), expected.getTime(), `Date mismatch: ${actual.toISOString()} vs ${expected.toISOString()}`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `Expected array, got ${typeof actual}`);
    assert.equal(actual.length, expected.length, `Array length mismatch: ${actual.length} vs ${expected.length}`);
    for (let i = 0; i < expected.length; i++) {
      deepEqual(actual[i], expected[i]);
    }
    return;
  }
  if (typeof expected === "object" && expected !== null) {
    assert.ok(typeof actual === "object" && actual !== null, `Expected object, got ${typeof actual}`);
    const expectedKeys = Object.keys(expected).sort();
    // Exclude 'location' from actual keys since fixtures don't include it
    const actualKeys = Object.keys(actual).filter(k => k !== "location").sort();
    assert.deepStrictEqual(actualKeys, expectedKeys, `Key mismatch: ${JSON.stringify(actualKeys)} vs ${JSON.stringify(expectedKeys)}`);
    for (const key of expectedKeys) {
      deepEqual(actual[key], expected[key]);
    }
    return;
  }
  assert.strictEqual(actual, expected);
}

/** Sort errors by (code, path) for order-independent comparison. */
function sortErrors<T extends { code: string; path?: string[] }>(errors: T[]): T[] {
  return [...errors].sort((a, b) => {
    const codeCompare = a.code.localeCompare(b.code);
    if (codeCompare !== 0) return codeCompare;
    const aPath = (a.path ?? []).join("/");
    const bPath = (b.path ?? []).join("/");
    return aPath.localeCompare(bPath);
  });
}

// ── Parse fixtures ──────────────────────────────────────────────

interface ParseFixture {
  name: string;
  input: string | string[];
  expected?: any;
  expectErrors?: boolean;
}

const parseFixtures = loadFixtures<ParseFixture[]>("parse.json");

describe("Parse fixtures", () => {
  for (const fixture of parseFixtures) {
    it(fixture.name, () => {
      const s = new MOTLYSession();
      let hasSyntaxErrors = false;

      for (const chunk of Array.isArray(fixture.input) ? fixture.input : [fixture.input]) {
        const { errors } = s.parse(chunk);
        if (errors.length > 0) hasSyntaxErrors = true;
        if (!fixture.expectErrors) {
          assert.deepStrictEqual(errors, [], `Unexpected parse errors: ${JSON.stringify(errors)}`);
        }
      }

      const result = s.finish();

      if (!fixture.expectErrors) {
        assert.deepStrictEqual(result.errors, [], `Unexpected finish errors: ${JSON.stringify(result.errors)}`);
      }

      if (fixture.expectErrors && !hasSyntaxErrors) {
        // Semantic errors should be in result.errors
        assert.ok(result.errors.length > 0, "Expected errors");
      }

      if (fixture.expectErrors && fixture.expected === undefined) {
        // Error-only test — just verify errors were found (parse or finish)
        assert.ok(hasSyntaxErrors || result.errors.length > 0, "Expected parse or finish errors");
        return;
      }

      if (fixture.expected !== undefined) {
        const value = result.getValue();
        const expected = hydrateValue(fixture.expected);
        deepEqual(value, expected);
      }
    });
  }
});

// ── Parse error fixtures ────────────────────────────────────────

interface ParseErrorFixture {
  name: string;
  input: string;
  expectErrors: boolean;
}

const parseErrorFixtures = loadFixtures<ParseErrorFixture[]>("parse-errors.json");

describe("Parse error fixtures", () => {
  for (const fixture of parseErrorFixtures) {
    it(fixture.name, () => {
      const s = new MOTLYSession();
      const { errors } = s.parse(fixture.input);
      assert.ok(errors.length > 0, `Expected parse errors for: ${fixture.input}`);
      assert.ok(errors[0].code.length > 0);
      assert.ok(errors[0].message.length > 0);
    });
  }
});

// ── Schema fixtures ─────────────────────────────────────────────

interface SchemaFixture {
  name: string;
  schema: string;
  input: string;
  expectedErrors: { code: string; path?: string[] }[];
}

const schemaFixtures = loadFixtures<SchemaFixture[]>("schema.json");

describe("Schema fixtures", () => {
  for (const fixture of schemaFixtures) {
    it(fixture.name, () => {
      const { schema, errors: schemaErrors } = MOTLYSchema.parse(fixture.schema);
      assert.deepStrictEqual(schemaErrors, [], `Schema parse errors: ${JSON.stringify(schemaErrors)}`);
      const s = new MOTLYSession();
      const { errors: parseErrors } = s.parse(fixture.input);
      assert.deepStrictEqual(parseErrors, [], `Parse errors: ${JSON.stringify(parseErrors)}`);
      const result = s.finish();
      const errors = schema.validate(result.getValue());

      const sortedActual = sortErrors(errors);
      const sortedExpected = sortErrors(fixture.expectedErrors);

      assert.equal(
        sortedActual.length,
        sortedExpected.length,
        `Error count mismatch for "${fixture.name}": got ${sortedActual.length} errors [${sortedActual.map(e => e.code).join(", ")}], expected ${sortedExpected.length}`
      );

      for (let i = 0; i < sortedExpected.length; i++) {
        assert.equal(sortedActual[i].code, sortedExpected[i].code,
          `Error code mismatch at sorted index ${i}`);
        if (sortedExpected[i].path) {
          assert.deepStrictEqual(sortedActual[i].path, sortedExpected[i].path,
            `Error path mismatch at sorted index ${i}`);
        }
      }
    });
  }
});

// ── Reference fixtures ──────────────────────────────────────────

interface RefFixture {
  name: string;
  input: string | string[];
  options?: MOTLYSessionOptions;
  expected?: any;
  expectedErrors: {
    code: string;
    parseId: number;
    line: number;
    column: number;
    endLine?: number;
    endColumn?: number;
  }[];
}

const refFixtures = loadFixtures<RefFixture[]>("refs.json");

describe("Reference fixtures", () => {
  for (const fixture of refFixtures) {
    it(fixture.name, () => {
      const { errors, result } = runSession(fixture.input, fixture.options);

      // The end of an error is compared only where the fixture gives it.
      assert.deepStrictEqual(
        errors.map((e, i) => {
          const got: Record<string, unknown> = {
            code: e.code, parseId: e.parseId, line: e.begin.line, column: e.begin.column,
          };
          if (fixture.expectedErrors[i]?.endLine !== undefined) {
            got.endLine = e.end.line;
            got.endColumn = e.end.column;
          }
          return got;
        }),
        fixture.expectedErrors
      );
      if (fixture.expected !== undefined) {
        deepEqual(result.getValue(), hydrateValue(fixture.expected));
      }
    });
  }
});

// ── Session fixtures ────────────────────────────────────────────

interface SessionStep {
  action: string;
  input?: string;
  expected?: any;
  expectedErrors?: { code: string }[];
  expectErrors?: boolean;
}

interface SessionFixture {
  name: string;
  steps: SessionStep[];
}

const sessionFixtures = loadFixtures<SessionFixture[]>("session.json");

describe("Session fixtures", () => {
  for (const fixture of sessionFixtures) {
    it(fixture.name, () => {
      const s = new MOTLYSession();
      let result: MOTLYResult | null = null;
      let schema: MOTLYSchema | null = null;

      for (const step of fixture.steps) {
        switch (step.action) {
          case "parse": {
            const { errors } = s.parse(step.input!);
            if (step.expectErrors) {
              assert.ok(errors.length > 0, "Expected parse errors");
            } else {
              assert.deepStrictEqual(errors, [], `Unexpected parse errors: ${JSON.stringify(errors)}`);
            }
            break;
          }
          case "parseSchema": {
            const parsed = MOTLYSchema.parse(step.input!);
            assert.deepStrictEqual(parsed.errors, []);
            schema = parsed.schema;
            break;
          }
          case "finish": {
            result = s.finish();
            if (step.expectedErrors !== undefined) {
              const expectedCodes = step.expectedErrors.map(e => e.code).sort();
              const actualCodes = result.errors.map(e => e.code).sort();
              assert.deepStrictEqual(actualCodes, expectedCodes,
                `Finish error codes mismatch: got [${actualCodes}], expected [${expectedCodes}]`);
            } else {
              assert.deepStrictEqual(result.errors, [],
                `Unexpected finish errors: ${JSON.stringify(result.errors)}`);
            }
            break;
          }
          case "getValue": {
            assert.ok(result, "getValue called before finish");
            const value = result!.getValue();
            if (step.expected !== undefined) {
              const expected = hydrateValue(step.expected);
              deepEqual(value, expected);
            }
            break;
          }
          case "validateSchema": {
            assert.ok(result, "validateSchema called before finish");
            if (schema === null) {
              // No schema set — should return empty errors
              if (step.expectedErrors !== undefined) {
                assert.equal(step.expectedErrors.length, 0,
                  "No schema set but expectedErrors is non-empty");
              }
            } else {
              const schemaErrors: MOTLYSchemaError[] = schema.validate(result!.getValue());
              if (step.expectedErrors !== undefined) {
                assert.equal(schemaErrors.length, step.expectedErrors.length,
                  `Schema error count mismatch: got ${schemaErrors.length}, expected ${step.expectedErrors.length}`);
                for (let i = 0; i < step.expectedErrors.length; i++) {
                  assert.equal(schemaErrors[i].code, step.expectedErrors[i].code);
                }
              }
            }
            break;
          }
        }
      }
    });
  }
});

// ── Lifecycle tests ─────────────────────────────────────────────

describe("MOTLYSession lifecycle", () => {
  it("throws after dispose", () => {
    const s = new MOTLYSession();
    s.dispose();
    assert.throws(() => s.parse("x = 1"), /disposed/);
    assert.throws(() => s.finish(), /disposed/);
  });

  it("dispose is idempotent", () => {
    const s = new MOTLYSession();
    s.dispose();
    s.dispose(); // should not throw
  });

  it("throws on parse after finish", () => {
    const s = new MOTLYSession();
    s.finish();
    assert.throws(() => s.parse("x = 1"), /spent/);
  });

  it("throws on double finish", () => {
    const s = new MOTLYSession();
    s.finish();
    assert.throws(() => s.finish(), /already been called/);
  });
});

// ── Location tracking tests ─────────────────────────────────────

/** The location of the node at `path` below `node`; fails the test if there is none. */
function propLoc(node: MOTLYNode, ...path: string[]): MOTLYLocation {
  let cur: MOTLYNode | undefined = node;
  for (const key of path) {
    cur = cur?.properties?.[key];
  }
  const location = cur?.location;
  assert.ok(location, `no location at ${path.join(".")}`);
  return location;
}

/** The array value of `node`; fails the test if it has none. */
function elementsOf(node: MOTLYNode | undefined): MOTLYNode[] {
  const eq = node?.eq;
  assert.ok(Array.isArray(eq), "expected an array value");
  return eq;
}

describe("Location tracking", () => {
  it("parse returns incrementing parseIds", () => {
    const s = new MOTLYSession();
    const r0 = s.parse("a = 1");
    const r1 = s.parse("b = 2");
    const r2 = s.parse("c = 3");
    assert.equal(r0.parseId, 0);
    assert.equal(r1.parseId, 1);
    assert.equal(r2.parseId, 2);
  });

  it("simple node gets location with correct parseId", () => {
    const s = new MOTLYSession();
    s.parse("a = 1");
    const result = s.finish();
    const v = result.getValue();
    const l = propLoc(v, "a");
    assert.ok(l, "expected location on node a");
    assert.equal(l.parseId, 0);
    assert.equal(l.begin.line, 0);
    assert.equal(l.begin.column, 0);
  });

  it("multiple nodes each get their own location", () => {
    const s = new MOTLYSession();
    //         0123456789
    s.parse("a = 1\nb = 2");
    const v = s.finish().getValue();
    const la = propLoc(v, "a");
    const lb = propLoc(v, "b");
    assert.equal(la.begin.line, 0);
    assert.equal(la.begin.column, 0);
    assert.equal(lb.begin.line, 1);
    assert.equal(lb.begin.column, 0);
  });

  it("first-appearance rule: setEq does not change location", () => {
    const s = new MOTLYSession();
    s.parse("a = 1");
    s.parse("a = 2");
    const v = s.finish().getValue();
    const l = propLoc(v, "a");
    assert.equal(l.parseId, 0, "location should be from first parse");
    assert.equal(v.properties!.a.eq, 2, "value should be updated");
  });

  it("first-appearance rule: updateProperties does not change location", () => {
    const s = new MOTLYSession();
    s.parse("a { b = 1 }");
    s.parse("a { c = 2 }");
    const v = s.finish().getValue();
    const l = propLoc(v, "a");
    assert.equal(l.parseId, 0, "location should be from first parse");
  });

  it("first-appearance rule: replaceProperties preserves location", () => {
    const s = new MOTLYSession();
    s.parse("a = 1");
    s.parse("a: { b = 2 }");
    const v = s.finish().getValue();
    const l = propLoc(v, "a");
    assert.equal(l.parseId, 0, "location should be from first parse");
  });

  it(":= (assignBoth) replaces location", () => {
    const s = new MOTLYSession();
    s.parse("a = 1");
    s.parse("a := 2");
    const v = s.finish().getValue();
    const l = propLoc(v, "a");
    assert.equal(l.parseId, 1, "location should be from second parse");
  });

  it(":= with a reference replaces location", () => {
    const s = new MOTLYSession();
    s.parse("a = 1 { x = 10 }");
    s.parse("b := $a");
    const v = s.finish().getValue();
    const la = propLoc(v, "a");
    const lb = propLoc(v, "b");
    assert.equal(la.parseId, 0);
    assert.equal(lb.parseId, 1, "copied node should have new location");
  });

  it("nested properties get their own locations", () => {
    const s = new MOTLYSession();
    s.parse("a { b = 1\n  c = 2 }");
    const v = s.finish().getValue();
    const la = propLoc(v, "a");
    const lb = propLoc(v, "a", "b");
    const lc = propLoc(v, "a", "c");
    assert.ok(la, "a should have location");
    assert.ok(lb, "b should have location");
    assert.ok(lc, "c should have location");
    assert.notDeepStrictEqual(lb, lc, "b and c should have different locations");
  });

  it("intermediate path nodes get locations", () => {
    const s = new MOTLYSession();
    s.parse("a.b.c = 1");
    const v = s.finish().getValue();
    const la = propLoc(v, "a");
    const lb = propLoc(v, "a", "b");
    const lc = propLoc(v, "a", "b", "c");
    assert.ok(la, "a should have location");
    assert.ok(lb, "b should have location");
    assert.ok(lc, "c should have location");
    assert.equal(la.parseId, 0);
    assert.equal(lb.parseId, 0);
    assert.equal(lc.parseId, 0);
  });

  it("deletion sets location", () => {
    const s = new MOTLYSession();
    s.parse("a = 1");
    s.parse("-a");
    const v = s.finish().getValue();
    const l = propLoc(v, "a");
    assert.equal(l.parseId, 1, "deleted node should have new location");
    assert.equal(v.properties!.a.deleted, true);
  });

  it("multi-file parse: locations track back to their parse call", () => {
    const s = new MOTLYSession();
    const r0 = s.parse("a = 1");
    const r1 = s.parse("b = 2");
    const r2 = s.parse("c = 3");
    const v = s.finish().getValue();
    assert.equal(propLoc(v, "a").parseId, r0.parseId);
    assert.equal(propLoc(v, "b").parseId, r1.parseId);
    assert.equal(propLoc(v, "c").parseId, r2.parseId);
  });

  it("location spans cover the full statement", () => {
    const s = new MOTLYSession();
    //  "a = 100" is 7 chars
    s.parse("a = 100");
    const v = s.finish().getValue();
    const l = propLoc(v, "a");
    assert.equal(l.begin.offset, 0);
    assert.ok(l.end.offset >= 7, `end offset should be >= 7, got ${l.end.offset}`);
  });

  it("location preserved through getValue clone", () => {
    const s = new MOTLYSession();
    s.parse("a = 1");
    const result = s.finish();
    const v1 = result.getValue();
    const v2 = result.getValue();
    assert.deepStrictEqual(propLoc(v1, "a"), propLoc(v2, "a"));
    // Mutating one clone should not affect the other
    v1.properties!.a.location = undefined;
    assert.ok(propLoc(v2, "a"), "clone should be independent");
  });

  it("define (bare mention) sets location on first appearance only", () => {
    const s = new MOTLYSession();
    s.parse("a");
    s.parse("a = 1");
    const v = s.finish().getValue();
    const l = propLoc(v, "a");
    assert.equal(l.parseId, 0, "bare define should set location");
  });

  function begin(l: MOTLYLocation) {
    return { line: l.begin.line, column: l.begin.column };
  }

  it("the root of a := copy has the statement's location, the nodes inside keep theirs", () => {
    const v = run("a { x = 1 }\nb := $a").value;
    assert.deepStrictEqual(begin(propLoc(v, "b")), { line: 1, column: 0 });
    assert.deepStrictEqual(begin(propLoc(v, "b", "x")), { line: 0, column: 4 });
  });

  it("a property an include creates has the include's location, the nodes inside keep theirs", () => {
    const v = run("y { p { q = 1 } }\nx { $y }").value;
    assert.deepStrictEqual(begin(propLoc(v, "x", "p")), { line: 1, column: 4 });
    assert.deepStrictEqual(begin(propLoc(v, "x", "p", "q")), { line: 0, column: 8 });
  });

  it("a property an include merges into keeps its location, one it creates there gets the include's", () => {
    const v = run("y { p { q = 1 } }\nx { p { r = 2 } }\nx { $y }").value;
    assert.deepStrictEqual(begin(propLoc(v, "x", "p")), { line: 1, column: 4 });
    assert.deepStrictEqual(begin(propLoc(v, "x", "p", "r")), { line: 1, column: 8 });
    assert.deepStrictEqual(begin(propLoc(v, "x", "p", "q")), { line: 2, column: 4 });
  });

  it("a copied array element has the element's location, the nodes inside keep theirs", () => {
    const v = run("y { k = 1 }\nc = [a, $y]").value;
    const elements = elementsOf(v.properties!.c);
    assert.deepStrictEqual(begin(propLoc(elements[0])), { line: 1, column: 5 });
    assert.deepStrictEqual(begin(propLoc(elements[1])), { line: 1, column: 8 });
    assert.deepStrictEqual(begin(propLoc(elements[1], "k")), { line: 0, column: 4 });
  });

  it("x = $y keeps the location of an existing x", () => {
    const v = run("x { q = 1 }\ny = 5\nx = $y").value;
    assert.deepStrictEqual(begin(propLoc(v, "x")), { line: 0, column: 0 });
  });

  it("x = $y gives a new x the statement's location", () => {
    const v = run("y = 5\nx = $y").value;
    assert.deepStrictEqual(begin(propLoc(v, "x")), { line: 1, column: 0 });
  });

  function end(l: MOTLYLocation) {
    return { line: l.end.line, column: l.end.column };
  }

  it("a location ends just past its statement, before trailing space and comments", () => {
    const v = run("a = 1   # one\nb { c = 2 }  \n\nd  # flag\ne := 5 # five").value;
    assert.deepStrictEqual(end(propLoc(v, "a")), { line: 0, column: 5 });
    assert.deepStrictEqual(end(propLoc(v, "b")), { line: 1, column: 11 });
    assert.deepStrictEqual(end(propLoc(v, "b", "c")), { line: 1, column: 9 });
    assert.deepStrictEqual(end(propLoc(v, "d")), { line: 3, column: 1 });
    assert.deepStrictEqual(end(propLoc(v, "e")), { line: 4, column: 6 });
  });

  it("a heredoc's location ends just past its closing >>>", () => {
    const v = run("x = <<<\n  hi\n  >>>   \ny = 1").value;
    assert.deepStrictEqual(end(propLoc(v, "x")), { line: 2, column: 5 });
  });

  it("an array element's location ends just past the element", () => {
    const v = run("c = [a  , [b]  {k=1}, 3   ]").value;
    const elements = elementsOf(v.properties!.c);
    assert.deepStrictEqual(end(propLoc(elements[0])), { line: 0, column: 6 });
    assert.deepStrictEqual(end(propLoc(elements[1])), { line: 0, column: 20 });
    assert.deepStrictEqual(end(propLoc(elements[2])), { line: 0, column: 23 });
    assert.deepStrictEqual(end(propLoc(v, "c")), { line: 0, column: 27 });
  });

  it("a write through a deleted marker starts a fresh node with the write's location", () => {
    const v = run("c { a = 1 }\n-c\nc.b = 2").value;
    assert.deepStrictEqual(begin(propLoc(v, "c")), { line: 2, column: 0 });
  });
});

/** Run inputs through one session; return every error (parse calls, then finish) and the result. */
function runSession(input: string | string[], options?: MOTLYSessionOptions) {
  const s = new MOTLYSession(options);
  let errors: MOTLYError[] = [];
  for (const source of Array.isArray(input) ? input : [input]) {
    errors = errors.concat(s.parse(source).errors);
  }
  const result = s.finish();
  errors = errors.concat(result.errors);
  return { errors, result };
}

/** Run inputs through one session; return each error's code and start, and the tree. */
function run(input: string | string[], options?: MOTLYSessionOptions) {
  const { errors, result } = runSession(input, options);
  return {
    errors: errors.map((e) => ({ code: e.code, line: e.begin.line, column: e.begin.column })),
    value: result.getValue(),
  };
}

/** A dotted path of `n` segments, all named `a`. */
function chain(n: number): string {
  return new Array(n).fill("a").join(".");
}

/** The node `n` levels down a chain of properties named `a`. */
function down(node: MOTLYNode | undefined, n: number): MOTLYNode | undefined {
  for (let i = 0; i < n; i++) node = node?.properties?.a;
  return node;
}

describe("disableReferences option", () => {
  it("refuses all four ways to use a reference", () => {
    const { errors, value } = run(
      "y = 1 { p = 2 }\na = $y\nb := $y\nc { $y }\nd = [$y]",
      { disableReferences: true }
    );
    assert.deepStrictEqual(errors, [
      { code: "ref-not-allowed", line: 1, column: 0 },
      { code: "ref-not-allowed", line: 2, column: 0 },
      { code: "ref-not-allowed", line: 3, column: 4 },
      { code: "ref-not-allowed", line: 4, column: 5 },
    ]);
    deepEqual(value, hydrateValue({ properties: {
      y: { eq: 1, properties: { p: { eq: 2 } } },
      c: {},
      d: { eq: [{}] },
    } }));
  });

  it("allows refs by default", () => {
    const { errors, value } = run("a = hello { p = 1 }\nb = $a\nc := $a\nd { $a }\ne = [$a]");
    assert.deepStrictEqual(errors, []);
    deepEqual(value, hydrateValue({ properties: {
      a: { eq: "hello", properties: { p: { eq: 1 } } },
      b: { eq: "hello" },
      c: { eq: "hello", properties: { p: { eq: 1 } } },
      d: { properties: { p: { eq: 1 } } },
      e: { eq: [{ eq: "hello", properties: { p: { eq: 1 } } }] },
    } }));
  });

  it("refuses references in a schema", () => {
    const { errors } = MOTLYSchema.parse("REQUIRED { name = string }\nOPTIONAL { alias := $REQUIRED.name }");
    assert.deepStrictEqual(
      errors.map((e) => ({ code: e.code, line: e.begin.line, column: e.begin.column })),
      [{ code: "ref-not-allowed", line: 1, column: 11 }]
    );
  });
});

describe("Copy limit", () => {
  it("honors a small copyLimit", () => {
    // x costs 5 (y, a, b, and a byte for each name), copying a number costs 0, then w
    // would cost 1 more than the 5 allowed.
    const { errors, value } = run(
      "y { a = 1  b = 2 }\nx := $y\nz = $y.a\nw := $y.a",
      { copyLimit: 5 }
    );
    assert.deepStrictEqual(errors, [{ code: "copy-limit-exceeded", line: 3, column: 0 }]);
    deepEqual(value, hydrateValue({ properties: {
      y: { properties: { a: { eq: 1 }, b: { eq: 2 } } },
      x: { properties: { a: { eq: 1 }, b: { eq: 2 } } },
      z: { eq: 1 },
    } }));
  });

  it("counts a character outside the Basic Multilingual Plane as its 4 UTF-8 bytes", () => {
    const fits = run('y = "\u{1F600}"\nx = $y', { copyLimit: 4 });
    assert.deepStrictEqual(fits.errors, []);
    assert.equal(fits.value.properties!.x.eq, "\u{1F600}");
    const over = run('y = "\u{1F600}"\nx = $y', { copyLimit: 3 });
    assert.deepStrictEqual(over.errors, [{ code: "copy-limit-exceeded", line: 1, column: 0 }]);
  });

  it("refuses a copyLimit that is not a non-negative integer", () => {
    for (const copyLimit of [-1, 1.5, NaN, Infinity, "5" as unknown as number, null as unknown as number]) {
      assert.throws(() => new MOTLYSession({ copyLimit }), RangeError, String(copyLimit));
    }
    assert.doesNotThrow(() => new MOTLYSession({ copyLimit: 0 }));
  });

  it("stops copy growth at the limit", () => {
    const source = "a{k=1} " + "a{l:=$a r:=$a} ".repeat(30);
    const start = Date.now();
    const { errors, value } = run(source);
    assert.ok(Date.now() - start < 5000, "took too long");
    assert.ok(errors.some((e) => e.code === "copy-limit-exceeded"));
    assert.ok(errors.every((e) => e.code === "copy-limit-exceeded"));
    // Written literally: the root, a, and k. Everything else was copied.
    assert.ok(countNodes(value) <= 100000 + 3, `tree has ${countNodes(value)} nodes`);
  });
});

describe("Copies of a node full of deleted markers", () => {
  const n = 50000;
  const source =
    "y { " + Array.from({ length: n }, (_, i) => `k${i} = 1`).join(" ") + " }\n" +
    Array.from({ length: n }, (_, i) => `-y.k${i}`).join(" ") + "\n";

  function timed(input: string) {
    const start = Date.now();
    const result = run(input);
    assert.ok(Date.now() - start < 5000, "took too long");
    return result;
  }

  it("each copy pays for the markers it passes over", () => {
    // Each copy reads y (1), its 50,000 markers (1 each, names not charged), and live
    // (1 node, 4 bytes): 50,006. The first fits in 100,000; the second does not fit in
    // the 49,994 left and uses the limit up.
    const { errors, value } = timed(source.replace(" }\n", " live = 1 }\n") + "x := $y\n".repeat(20000));
    assert.equal(errors.length, 19999);
    assert.ok(errors.every((e, i) => e.code === "copy-limit-exceeded" && e.line === i + 3));
    deepEqual(value.properties!.x, hydrateValue({ properties: { live: { eq: 1 } } }));
  });

  it("a value copy from a node with no value and only markers is refused each time", () => {
    const { errors, value } = timed(source + "x = $y\n".repeat(20000));
    assert.equal(errors.length, 20000);
    assert.ok(errors.every((e, i) => e.code === "reference-has-no-value" && e.line === i + 2));
    assert.equal(value.properties!.x, undefined);
  });
});

describe("Refused copies of a wide node", () => {
  const big = "big { " + Array.from({ length: 50000 }, (_, i) => `k${i} = 1`).join(" ") + " }\n";

  function timedErrors(source: string, options?: MOTLYSessionOptions) {
    const start = Date.now();
    const { errors } = run(source, options);
    assert.ok(Date.now() - start < 5000, "took too long");
    return errors;
  }

  it("50,000 copies refused for the limit", () => {
    // The first costs more than 10 and uses the limit up; every later one costs at least 1.
    const errors = timedErrors(big + "x := $big\n".repeat(50000), { copyLimit: 10 });
    assert.equal(errors.length, 50000);
    assert.ok(errors.every((e, i) => e.code === "copy-limit-exceeded" && e.line === i + 1));
  });

  it("50,000 includes refused for the limit", () => {
    const errors = timedErrors(big + "$big\n".repeat(50000), { copyLimit: 10 });
    assert.equal(errors.length, 50000);
    assert.ok(errors.every((e, i) => e.code === "copy-limit-exceeded" && e.line === i + 1));
  });

  it("50,000 copies refused for depth, then for the limit", () => {
    // Each copy lands at depth 100 and big's height is 1. A copy of big costs 338,891:
    // 1 for big, 50,000 for its properties, and 288,890 for their names (k0..k9 at 2
    // bytes, then 90 at 3, 900 at 4, 9,000 at 5 and 40,000 at 6). Two fit in 700,000
    // and are refused for depth; the third does not fit in the 22,218 left.
    const errors = timedErrors(
      big + chain(99) + " {\n" + "x := $big\n".repeat(50000) + "}",
      { copyLimit: 700000 }
    );
    assert.equal(errors.length, 50000);
    assert.deepStrictEqual(errors.slice(0, 2), [
      { code: "nesting-too-deep", line: 2, column: 0 },
      { code: "nesting-too-deep", line: 3, column: 0 },
    ]);
    assert.ok(errors.slice(2).every((e, i) => e.code === "copy-limit-exceeded" && e.line === i + 4));
  });
});

function countNodes(node: MOTLYNode): number {
  let n = 1;
  if (Array.isArray(node.eq)) for (const el of node.eq) n += countNodes(el);
  if (node.properties) for (const k of Object.keys(node.properties)) n += countNodes(node.properties[k]);
  return n;
}

describe("Error positions", () => {
  it("an error inside a nested block reports its own line and column", () => {
    const { errors } = run("a {\n  b {\n    c = $nope\n  }\n}");
    assert.deepStrictEqual(errors, [{ code: "unresolved-reference", line: 2, column: 4 }]);
  });

  it("an error in a second parse is positioned in that parse's text", () => {
    const { errors } = run(["a = 1", "x = 1\n  y = $nope"]);
    assert.deepStrictEqual(errors, [{ code: "unresolved-reference", line: 1, column: 2 }]);
  });
});

describe("Input size", () => {
  function timed(source: string) {
    const start = Date.now();
    const result = run(source);
    assert.ok(Date.now() - start < 5000, "took too long");
    return result;
  }

  it("a 1 MB line of statements", () => {
    const parts: string[] = [];
    let length = 0;
    for (let i = 0; length < 1_000_000; i++) {
      const stmt = `k${i}=v `;
      parts.push(stmt);
      length += stmt.length;
    }
    const { errors, value } = timed(parts.join(""));
    assert.deepStrictEqual(errors, []);
    assert.equal(Object.keys(value.properties!).length, parts.length);
  });

  it("1 MB of one statement per line", () => {
    const parts: string[] = [];
    let length = 0;
    for (let i = 0; length < 1_000_000; i++) {
      const stmt = `k${i} = v\n`;
      parts.push(stmt);
      length += stmt.length;
    }
    const { errors, value } = timed(parts.join(""));
    assert.deepStrictEqual(errors, []);
    assert.equal(Object.keys(value.properties!).length, parts.length);
  });

  it("300,000 lines of the same statement", () => {
    const { errors, value } = run("a\n".repeat(300000));
    assert.deepStrictEqual(errors, []);
    deepEqual(value, hydrateValue({ properties: { a: {} } }));
  });

  it("an array of 100,000 numbers", () => {
    const numbers = Array.from({ length: 100000 }, (_, i) => i);
    const { errors, value } = timed(`x = [${numbers.join(", ")}]`);
    assert.deepStrictEqual(errors, []);
    const eq = elementsOf(value.properties!.x);
    assert.equal(eq.length, 100000);
    assert.equal(eq[99999].eq, 99999);
  });
});

describe("Depth", () => {
  it("5,000 nested blocks are one error at the 101st", () => {
    const { errors, value } = run("a{".repeat(5000) + "}".repeat(5000));
    assert.deepStrictEqual(errors, [{ code: "nesting-too-deep", line: 0, column: 201 }]);
    deepEqual(value, {});
  });

  it("5,000 nested arrays are one error at the 101st", () => {
    const { errors, value } = run("x=" + "[".repeat(5000) + "]".repeat(5000));
    assert.deepStrictEqual(errors, [{ code: "nesting-too-deep", line: 0, column: 102 }]);
    deepEqual(value, {});
  });

  it("a dotted path of 5,000 segments is refused", () => {
    const { errors, value } = run(`k = 1  ${chain(5000)} = 1`);
    assert.deepStrictEqual(errors, [{ code: "nesting-too-deep", line: 0, column: 7 }]);
    deepEqual(value, hydrateValue({ properties: { k: { eq: 1 } } }));
  });

  it("a deletion or a bare name too deep is refused", () => {
    const { errors, value } = run(`-${chain(101)}\n${chain(101)}`);
    assert.deepStrictEqual(errors, [
      { code: "nesting-too-deep", line: 0, column: 0 },
      { code: "nesting-too-deep", line: 1, column: 0 },
    ]);
    deepEqual(value, {});
  });

  it("a refused write leaves a deleted marker on its path in place", () => {
    const { errors, value } = run(`-a\n${chain(101)} = 1`);
    assert.deepStrictEqual(errors, [{ code: "nesting-too-deep", line: 1, column: 0 }]);
    deepEqual(value, hydrateValue({ properties: { a: { deleted: true } } }));
  });

  it("deleted nodes do not count toward the height of a copy", () => {
    // Without q, y's height is 1, so the copy at depth 99 reaches exactly 100.
    const { errors, value } = run(`y { p { q = 1 } }\n-y.p.q\n${chain(99)} := $y`);
    assert.deepStrictEqual(errors, []);
    deepEqual(down(value, 99), hydrateValue({ properties: { p: { properties: {} } } }));
  });
});

describe("Order of checks", () => {
  it("unresolved-reference comes before nesting-too-deep", () => {
    const { errors } = run(`${chain(101)} = $nope`);
    assert.deepStrictEqual(errors, [{ code: "unresolved-reference", line: 0, column: 0 }]);
  });

  it("reference-has-no-value comes before nesting-too-deep", () => {
    const { errors } = run(`y { p = 1 }\n${chain(101)} = $y`);
    assert.deepStrictEqual(errors, [{ code: "reference-has-no-value", line: 1, column: 0 }]);
  });

  it("copy-limit-exceeded comes before nesting-too-deep", () => {
    const { errors } = run(`y { p = 1 }\n${chain(100)} := $y`, { copyLimit: 0 });
    assert.deepStrictEqual(errors, [{ code: "copy-limit-exceeded", line: 1, column: 0 }]);
  });

  it("a reference element refused for depth has still used its cost", () => {
    // Elements sit at depth 99; y (cost 5: three nodes and two one-byte names, height 2)
    // is charged, then refused for depth, which leaves 1 of the 6 for copying a number
    // (free) and too little for z's 5.
    const { errors, value } = run(
      `y { p { q = 1 } }\n${chain(98)} = [$y]\nw = $y.p.q\nz := $y`,
      { copyLimit: 6 }
    );
    assert.deepStrictEqual(errors, [
      { code: "nesting-too-deep", line: 1, column: 199 },
      { code: "copy-limit-exceeded", line: 3, column: 0 },
    ]);
    assert.equal(value.properties!.w.eq, 1);
    assert.equal(value.properties!.z, undefined);
  });

  it("an array literal too deep evaluates none of its elements", () => {
    // Written at depth 99, the literal's height of 2 reaches 101.
    const { errors, value } = run(`${chain(99)} = [[$nope { k = $nope2 }]]`);
    assert.deepStrictEqual(errors, [{ code: "nesting-too-deep", line: 0, column: 0 }]);
    deepEqual(value, {});
  });

  it("a reference element too deep is an empty element, with the error at the element", () => {
    // Elements sit at depth 99; y has height 2.
    const { errors, value } = run(`y { p { q = 1 } }\n${chain(98)} = [$y, b]`);
    assert.deepStrictEqual(errors, [{ code: "nesting-too-deep", line: 1, column: 199 }]);
    deepEqual(down(value, 98), hydrateValue({ eq: [{}, { eq: "b" }] }));
  });

  it("elements use the copy limit in order", () => {
    // Each copy of y costs 3: y, p, and p's one-byte name.
    const { errors, value } = run("y { p = 1 }\nc = [$y, $y]", { copyLimit: 3 });
    assert.deepStrictEqual(errors, [{ code: "copy-limit-exceeded", line: 1, column: 9 }]);
    deepEqual(value.properties!.c, hydrateValue({ eq: [{ properties: { p: { eq: 1 } } }, {}] }));
  });

  it("each statement in an element's block is refused on its own", () => {
    const { errors, value } = run("c = [{ k = $nope  j = 1 }]");
    assert.deepStrictEqual(errors, [{ code: "unresolved-reference", line: 0, column: 7 }]);
    deepEqual(value, hydrateValue({ properties: { c: { eq: [{ properties: { j: { eq: 1 } } }] } } }));
  });

  it("an include too deep for its tallest property merges nothing", () => {
    // Into a block at depth 99: s would land at 100, but t's child u at 101.
    const { errors, value } = run(`y { s = 1  t { u = 1 } }\n${chain(99)} { $y }`);
    assert.deepStrictEqual(errors, [{ code: "nesting-too-deep", line: 1, column: 200 }]);
    deepEqual(down(value, 99), {});
  });

  it("an include over the limit merges nothing", () => {
    // s costs 2 (node and name), t 4 (node, name, u's node and name): 6 in all.
    const { errors, value } = run("y { s = 1  t { u = 1 } }\nx { $y }", { copyLimit: 5 });
    assert.deepStrictEqual(errors, [{ code: "copy-limit-exceeded", line: 1, column: 4 }]);
    deepEqual(value.properties!.x, {});
  });
});

describe("A result is the caller's own", () => {
  it("changing an error read from a result changes neither the next read nor the tree", () => {
    const s = new MOTLYSession();
    s.parse("a = 1\nx = [$nope]");
    const result = s.finish();
    const first = result.errors;
    first[0].begin.line = 99;
    first[0].end.column = 99;
    first[0].parseId = 99;
    assert.deepStrictEqual(
      result.errors.map((e) => [e.parseId, e.begin.line, e.begin.column, e.end.line, e.end.column]),
      [[0, 1, 5, 1, 10]]
    );
    const element = elementsOf(result.getValue().properties!.x)[0];
    assert.deepStrictEqual([propLoc(element).begin.line, propLoc(element).end.column], [1, 10]);
  });

  it("changing a returned tree changes nothing the result hands out next", () => {
    const s = new MOTLYSession();
    s.parse("a = 1 { b = [x] }\nd = @2024-01-15");
    const result = s.finish();
    const v = result.getValue();
    const a = v.properties!.a;
    a.eq = 2;
    elementsOf(a.properties!.b).push({ eq: "y" });
    const d = v.properties!.d.eq;
    assert.ok(d instanceof Date);
    d.setTime(0);
    propLoc(a).begin.line = 99;
    deepEqual(result.getValue(), hydrateValue({ properties: {
      a: { eq: 1, properties: { b: { eq: [{ eq: "x" }] } } },
      d: { eq: { $date: "2024-01-15" } },
    } }));
    assert.equal(propLoc(result.getValue(), "a").begin.line, 0);
  });

  it("changing a Date read through the Mot API changes neither later reads nor the tree", () => {
    const s = new MOTLYSession();
    s.parse("d = @2024-01-15\nds = [@2024-01-15]");
    const result = s.finish();
    const expected = Date.UTC(2024, 0, 15);
    const mot = result.getMot();
    mot.date("d")!.setTime(0);
    mot.dates("ds")![0].setTime(0);
    mot.values("ds")![0].date()!.setTime(0);
    assert.equal(mot.date("d")!.getTime(), expected);
    assert.equal(mot.dates("ds")![0].getTime(), expected);
    assert.equal(result.getMot().date("d")!.getTime(), expected);
    const d = result.getValue().properties!.d.eq;
    assert.ok(d instanceof Date);
    assert.equal(d.getTime(), expected);
  });

  it("changing an array of values read through the Mot API changes no later read", () => {
    const s = new MOTLYSession();
    s.parse("x = [1, 2]");
    const mot = s.finish().getMot();
    const values = mot.values("x")!;
    values.pop();
    values.push(mot);
    assert.deepStrictEqual(mot.numerics("x"), [1, 2]);
    assert.equal(mot.values("x")!.length, 2);
  });
});

describe("Includes", () => {
  it("an include of a node with a value and no properties is an error that writes nothing", () => {
    const { errors, value } = run("y = 5\nx { k = 1 }\nx { $y }\n$y");
    assert.deepStrictEqual(errors, [
      { code: "reference-has-no-properties", line: 2, column: 4 },
      { code: "reference-has-no-properties", line: 3, column: 0 },
    ]);
    deepEqual(value, hydrateValue({ properties: { y: { eq: 5 }, x: { properties: { k: { eq: 1 } } } } }));
  });

  it("an include of a node with neither a value nor properties does nothing", () => {
    const { errors, value } = run("y\nx { $y }");
    assert.deepStrictEqual(errors, []);
    deepEqual(value, hydrateValue({ properties: { y: {}, x: {} } }));
  });

  it("an include of a node with a value and only deleted properties merges nothing and is no error", () => {
    const { errors, value } = run("y = 5 { a = 1 }\n-y.a\nx { $y }");
    assert.deepStrictEqual(errors, []);
    deepEqual(value, hydrateValue({ properties: { y: { eq: 5, properties: { a: { deleted: true } } }, x: {} } }));
  });

  it("reference-has-no-properties comes before copy-limit-exceeded", () => {
    const { errors } = run("y = 5\nx { $y }", { copyLimit: 0 });
    assert.deepStrictEqual(errors, [{ code: "reference-has-no-properties", line: 1, column: 4 }]);
  });

  const INCLUDE_FOLLOWED =
    "Nothing can follow a reference written as a statement: on its own it includes " +
    "that node's properties. To write to the node, write its name without the '$'.";

  it("takes nothing after it", () => {
    // In each, the include $y ends at column 15 and what follows it starts at column 16.
    for (const rest of ["= 1", ":= 1", ": { k = 1 }", "{ k = 1 }"]) {
      const { errors, result } = runSession(`y { a = 1 }  $y ${rest}`);
      assert.deepStrictEqual(
        errors.map((e) => [e.code, e.begin.line, e.begin.column, e.message]),
        [["tag-parse-syntax-error", 0, 16, INCLUDE_FOLLOWED]],
        rest
      );
      deepEqual(result.getValue(), {});
    }
  });

  it("is refused at what follows it across a comment and a line break", () => {
    const { errors } = runSession("y { a = 1 }\n$y  # copy\n  = 1");
    assert.deepStrictEqual(
      errors.map((e) => [e.code, e.begin.line, e.begin.column, e.message]),
      [["tag-parse-syntax-error", 2, 2, INCLUDE_FOLLOWED]]
    );
  });

  it("ends just past its reference when another statement follows", () => {
    // y has a value and no properties, so the include is an error spanning `$y` alone.
    const { errors } = runSession("y = 5\nx { $y   # note\n  k = 1 }");
    assert.deepStrictEqual(
      errors.map((e) => [e.code, e.begin.line, e.begin.column, e.end.line, e.end.column]),
      [["reference-has-no-properties", 1, 4, 1, 6]]
    );
  });

  it("is not written with three dots", () => {
    const { errors } = run("y { a = 1 }\nx { ...$y }");
    assert.deepStrictEqual(errors, [{ code: "tag-parse-syntax-error", line: 1, column: 4 }]);
  });

  it("x $y is two statements: the flag x, then an include into the enclosing block", () => {
    const { errors, value } = run("y { a = 1 }\nx $y");
    assert.deepStrictEqual(errors, []);
    deepEqual(value, hydrateValue({ properties: { y: { properties: { a: { eq: 1 } } }, x: {}, a: { eq: 1 } } }));
  });

  it("an include at the top level merges into the root", () => {
    const v = run("y { a = 1  b { c = 2 } }\nb { d = 3 }\n$y").value;
    deepEqual(v, hydrateValue({ properties: {
      y: { properties: { a: { eq: 1 }, b: { properties: { c: { eq: 2 } } } } },
      b: { properties: { d: { eq: 3 }, c: { eq: 2 } } },
      a: { eq: 1 },
    } }));
    assert.equal(propLoc(v, "a").begin.line, 2);
    assert.equal(propLoc(v, "b").begin.line, 1);
  });
});

describe("Surrogate escapes", () => {
  it("pair into one character in every string kind that takes escapes", () => {
    const { errors, value } = run('a = """\\ud83d\\ude00"""\n`\\ud83d\\ude00` = 1');
    assert.deepStrictEqual(errors, []);
    deepEqual(value, hydrateValue({ properties: { a: { eq: "\u{1F600}" }, "\u{1F600}": { eq: 1 } } }));
  });

  it("are a syntax error on their own in every string kind that takes escapes", () => {
    for (const source of ['a = """\\ud83d"""', "`\\ude00` = 1", 'a = "\\ud83d\\u0041"']) {
      assert.deepStrictEqual(run(source).errors.map((e) => e.code), ["tag-parse-syntax-error"], source);
    }
  });
});

describe("Error messages", () => {
  it("write a reference as it is written in source", () => {
    const s = new MOTLYSession();
    s.parse("x = $`a b`.c[99999999999999999999]\ny = $^^.`q\\`r`");
    const messages = s.finish().errors.map((e) => e.message);
    assert.deepStrictEqual(messages, [
      'Reference "$`a b`.c[99999999999999999999]" could not be resolved',
      'Reference "$^^.`q\\`r`" could not be resolved',
    ]);
  });

  it("write a control character in a name as an escape", () => {
    // The name holds a backslash, a backtick, LF, CR, TAB, BS, FF, U+0001 and U+001F.
    const s = new MOTLYSession();
    s.parse("x = $`\\\\\\`\\n\\r\\t\\b\\f\\u0001\\u001F`");
    assert.deepStrictEqual(
      s.finish().errors.map((e) => e.message),
      ['Reference "$`\\\\\\`\\n\\r\\t\\b\\f\\u0001\\u001f`" could not be resolved']
    );
  });
});

describe("Dates", () => {
  it("are in UTC when written without an offset, whatever the machine's zone", () => {
    const zone = process.env.TZ;
    // Tokyo is nine hours ahead of UTC all year, so local time would be off by nine hours.
    process.env.TZ = "Asia/Tokyo";
    try {
      const { errors, result } = runSession("a = @2024-01-15T10:30:00\nb = @2024-01-15T10:30\nc = @2024-01-15");
      assert.deepStrictEqual(errors, []);
      const time = (name: string) => {
        const eq = result.getValue().properties![name].eq;
        assert.ok(eq instanceof Date);
        return eq.getTime();
      };
      assert.equal(time("a"), Date.UTC(2024, 0, 15, 10, 30, 0));
      assert.equal(time("b"), Date.UTC(2024, 0, 15, 10, 30));
      assert.equal(time("c"), Date.UTC(2024, 0, 15));
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

// ── Property bags and Object.prototype ──────────────────────────
//
// The shared fixtures cover the tree a hostile property name produces; these
// cover what only the JavaScript port can get wrong.

describe("Property bags", () => {
  it("does not reach Object.prototype through a property named __proto__", () => {
    const s = new MOTLYSession();
    s.parse("__proto__.foo = 1\n__proto__.bar { baz = 2 }");
    s.finish();
    const witness: Record<string, unknown> = {};
    assert.equal(witness.properties, undefined);
    assert.equal(witness.location, undefined);
    assert.equal(witness.eq, undefined);
  });

  it("keeps parsing after hostile input in the same process", () => {
    const hostile = new MOTLYSession();
    hostile.parse("__proto__.foo = 1\nconstructor.prototype.bar = 2");
    hostile.finish();

    const benign = new MOTLYSession();
    benign.parse("name = hello");
    const v = benign.finish().getValue();
    assert.deepStrictEqual(Object.keys(v.properties!), ["name"]);
  });

  it("gives the returned tree property bags with no prototype", () => {
    const s = new MOTLYSession();
    s.parse("outer { inner = 1 }");
    const v = s.finish().getValue();
    assert.equal(Object.getPrototypeOf(v.properties!), null);
    assert.equal(Object.getPrototypeOf(v.properties!.outer.properties!), null);
  });

  it("treats a property named toString as absent when it was never set", () => {
    const s = new MOTLYSession();
    s.parse("name = hello");
    const v = s.finish().getValue();
    assert.equal(v.properties!.toString, undefined);
  });

  it("validates a caller's tree built from plain objects", () => {
    const { schema, errors } = MOTLYSchema.parse("REQUIRED { toString = string }");
    assert.deepStrictEqual(errors, []);
    // On a plain object `toString` answers a lookup without being a property
    // of the node, so the validator must ask for own properties only.
    const tree = { properties: { name: { eq: "hello" } } };
    const codes = schema.validate(tree).map((e) => e.code);
    assert.ok(codes.includes("missing-required"));
  });
});

describe("Schema validation of recursion, deletion and odd trees", () => {
  /** `doc` is MOTLY source, or a tree handed to the validator as a caller might, odd values included. */
  function validate(schemaSource: string, doc: unknown): MOTLYSchemaError[] {
    const { schema, errors } = MOTLYSchema.parse(schemaSource);
    assert.deepStrictEqual(errors, []);
    if (typeof doc !== "string") return schema.validate(doc as MOTLYNode);
    const s = new MOTLYSession();
    assert.deepStrictEqual(s.parse(doc).errors, []);
    return schema.validate(s.finish().getValue());
  }
  const codesAndPaths = (errors: MOTLYSchemaError[]) => errors.map((e) => [e.code, e.path]);

  const EXPR = `TYPES {
    Expr = [Num, Add, Mul]
    Num { VALUE = number }
    Add { REQUIRED { left = Expr  right = Expr } }
    Mul { REQUIRED { left = Expr  right = Expr } }
  }
  REQUIRED { e = Expr }`;
  const nestedExpr = (depth: number, leaf: string) =>
    "e { " + "left { ".repeat(depth - 1) + `left = ${leaf}` + " right = 1 }".repeat(depth);

  it("a failing recursive union 22 deep is one error, quickly", () => {
    const started = Date.now();
    const errors = validate(EXPR, nestedExpr(22, "x"));
    assert.ok(Date.now() - started < 1000);
    assert.deepStrictEqual(codesAndPaths(errors), [["wrong-type", ["e"]]]);
  });

  it("a recursive union 22 deep that matches has no errors", () => {
    assert.deepStrictEqual(validate(EXPR, nestedExpr(22, "1")), []);
  });

  it("a recursive union 200 deep finishes quickly", () => {
    // Deeper than any session builds, and deeper than validation descends.
    let node: MOTLYNode = { eq: 1 };
    for (let i = 0; i < 200; i++) node = { properties: { left: node, right: { eq: 1 } } };
    const started = Date.now();
    const errors = validate(EXPR, { properties: { e: node } });
    assert.ok(Date.now() - started < 1000);
    assert.deepStrictEqual(codesAndPaths(errors), [["wrong-type", ["e"]]]);
  });

  for (const types of [
    "A = [A]",
    "A = [B]  B = [A]",
    "A { VALUE = A }",
    "A { ONEOF = [A] }",
    "A = [string, A]",
  ]) {
    it(`a type that refers to itself is invalid-schema: ${types}`, () => {
      const errors = validate(`TYPES { ${types} } REQUIRED { x = A }`, "x = 1");
      assert.deepStrictEqual(codesAndPaths(errors), [["invalid-schema", ["x"]]]);
    });
  }

  it("a union of a self-referential type and a good one uses the good one", () => {
    const schema = "TYPES { A = [A]  U = [A, number] } REQUIRED { x = U }";
    assert.deepStrictEqual(validate(schema, "x = 1"), []);
    assert.deepStrictEqual(codesAndPaths(validate(schema, "x = one")), [["wrong-type", ["x"]]]);
  });

  const TREE = `TYPES {
    TreeNode {
      REQUIRED { value = number }
      OPTIONAL { children = "TreeNode[]" }
    }
  }
  REQUIRED { root = TreeNode }`;

  it("a recursive tree type accepts a good tree", () => {
    const doc = "root { value = 1  children = [{ value = 2  children = [{ value = 3 }] }, { value = 4 }] }";
    assert.deepStrictEqual(validate(TREE, doc), []);
  });

  it("a recursive tree type reports what is wrong deep in a bad tree", () => {
    const doc = "root { value = 1  children = [{ value = 2 }, { children = [{ value = x }] }] }";
    assert.deepStrictEqual(codesAndPaths(validate(TREE, doc)), [
      ["missing-required", ["root", "children", "[1]", "value"]],
      ["wrong-type", ["root", "children", "[1]", "children", "[0]", "value"]],
    ]);
  });

  it("a deleted required property is missing", () => {
    assert.deepStrictEqual(
      codesAndPaths(validate("REQUIRED { c = string }", "c = hi\n-c")),
      [["missing-required", ["c"]]]
    );
  });

  it("a deleted optional property is not checked", () => {
    assert.deepStrictEqual(validate("OPTIONAL { c = string }", "c = 5\n-c"), []);
  });

  it("a deleted property is not unknown", () => {
    assert.deepStrictEqual(validate("REQUIRED { c = string }", "c = hi\n-zzz"), []);
  });

  it("a deleted property does not count toward EXCLUSIVE", () => {
    const schema = "OPTIONAL { a = string { EXCLUSIVE = g }  b = string { EXCLUSIVE = g } }";
    assert.deepStrictEqual(validate(schema, "a = x  b = y\n-b"), []);
  });

  it("a deleted property neither needs nor satisfies REQUIRES", () => {
    const schema = "OPTIONAL { a = string  b = string { REQUIRES = [a] } }";
    assert.deepStrictEqual(validate(schema, "b = y\n-b"), []);
    assert.deepStrictEqual(
      codesAndPaths(validate(schema, "a = x  b = y\n-a")),
      [["requires-violation", ["b"]]]
    );
  });

  it("a deleted array element is skipped and the others keep their index", () => {
    const tree = { properties: { xs: { eq: [{ eq: "a" }, { deleted: true }, { eq: 3 }] } } };
    assert.deepStrictEqual(
      codesAndPaths(validate('REQUIRED { xs = "string[]" }', tree)),
      [["wrong-type", ["xs", "[2]"]]]
    );
  });

  it("a deleted entry in a schema is not part of the schema", () => {
    assert.deepStrictEqual(validate("REQUIRED { a = string  -a }", ""), []);
  });

  it("an Invalid Date is a value of the wrong type, not a throw", () => {
    const tree = { properties: { d: { eq: new Date(NaN) } } };
    const errors = validate("REQUIRED { d = string }", tree);
    assert.deepStrictEqual(codesAndPaths(errors), [["wrong-type", ["d"]]]);
    assert.equal(errors[0].message, "Expected string, got invalid date");
    assert.deepStrictEqual(
      codesAndPaths(validate("REQUIRED { d { VALUE = date { ENUM = [@2024-01-01] } } }", tree)),
      [["invalid-enum-value", ["d"]]]
    );
  });

  it("treats anything that is not a node as absent", () => {
    const schema = 'REQUIRED { a = string  b = string  xs = "string[]" }';
    const tree = { properties: { a: null, b: 7, xs: { eq: [null, "s", { eq: "t" }] } } };
    assert.deepStrictEqual(codesAndPaths(validate(schema, tree)), [
      ["missing-required", ["a"]],
      ["missing-required", ["b"]],
    ]);
    assert.deepStrictEqual(
      codesAndPaths(validate(schema, { properties: "abc" })),
      [["missing-required", ["a"]], ["missing-required", ["b"]], ["missing-required", ["xs"]]]
    );
    assert.deepStrictEqual(
      codesAndPaths(validate(schema, null)),
      [["missing-required", ["a"]], ["missing-required", ["b"]], ["missing-required", ["xs"]]]
    );
  });

  it("reports a value of an unexpected type", () => {
    const tree = { properties: { a: { eq: Symbol("s") }, b: { eq: BigInt(1) } } };
    assert.deepStrictEqual(codesAndPaths(validate("REQUIRED { a = string  b = number }", tree)), [
      ["wrong-type", ["a"]],
      ["wrong-type", ["b"]],
    ]);
  });

  it("treats __proto__ and constructor as ordinary property names", () => {
    const tree = JSON.parse('{ "properties": { "__proto__": { "eq": 1 }, "constructor": { "eq": 2 } } }');
    assert.deepStrictEqual(codesAndPaths(validate("OPTIONAL { a = string }", tree)), [
      ["unknown-property", ["__proto__"]],
      ["unknown-property", ["constructor"]],
    ]);
  });

  it("checks every property of a very wide node", () => {
    const props: Record<string, MOTLYNode> = {};
    for (let i = 0; i < 200000; i++) props[`p${i}`] = { eq: i };
    const errors = validate("ADDITIONAL = string", { properties: props });
    assert.equal(errors.length, 200000);
    assert.deepStrictEqual(errors[199999].path, ["p199999"]);
  });

  it("stops descending a very deep tree", () => {
    let node: MOTLYNode = {};
    for (let i = 0; i < 100000; i++) node = { properties: { c: node } };
    const errors = validate("TYPES { T { OPTIONAL { c = T } } } REQUIRED { c = T }", node);
    // The node 201 levels down is the first whose constraint is past MAX_VALIDATION_DEPTH (200).
    assert.deepStrictEqual(codesAndPaths(errors), [["tree-too-deep", Array(201).fill("c")]]);
    assert.match(errors[0].message, /^Nested 201 levels deep/);
  });

  it("validates a tree as deep as a session can build", () => {
    // 100 nested blocks: the innermost node is 100 levels below the root.
    const doc = "c{".repeat(100) + "}".repeat(100);
    assert.deepStrictEqual(validate("TYPES { T { OPTIONAL { c = T } } } REQUIRED { c = T }", doc), []);
  });

  it("reports an error at the bottom of the deepest tree a session can build", () => {
    // 99 nested blocks, then a property the type does not allow, 100 levels down.
    const doc = "c{".repeat(99) + "x = 1" + "}".repeat(99);
    const errors = validate("TYPES { T { OPTIONAL { c = T } } } REQUIRED { c = T }", doc);
    assert.deepStrictEqual(codesAndPaths(errors), [["unknown-property", [...Array(99).fill("c"), "x"]]]);
  });

  it("validates the deepest tree when every level passes through two constraints", () => {
    // Each level is an inline constraint whose ONEOF names the type: two constraints per level.
    const schema = "TYPES { N { OPTIONAL { c { ONEOF = [N, string] } } } } REQUIRED { c { ONEOF = [N, string] } }";
    const doc = "c{".repeat(99) + "c = leaf" + "}".repeat(99);
    assert.deepStrictEqual(validate(schema, doc), []);
  });

  it("stops following a schema's long chain of unions", () => {
    let types = "";
    for (let i = 0; i < 5000; i++) types += `T${i} = [T${i + 1}, number]\n`;
    const errors = validate(`TYPES { ${types} T5000 { VALUE = number } } REQUIRED { x = T0 }`, "x = hello");
    assert.deepStrictEqual(codesAndPaths(errors), [["wrong-type", ["x"]]]);
  });

  it("does not loop on a tree that contains itself", () => {
    const props: Record<string, MOTLYNode> = {};
    const node: MOTLYNode = { properties: props };
    props.c = node;
    const elements: MOTLYNode[] = [];
    const array: MOTLYNode = { eq: elements };
    elements.push(array);
    validate("TYPES { T { OPTIONAL { c = T } } } REQUIRED { c = T }", node);
    validate('TYPES { X = ["X[]", string] } REQUIRED { x = X }', { properties: { x: array } });
  });
});

describe("Syntax error messages say what is wrong", () => {
  const syntaxError = (source: string) => {
    const { errors } = new MOTLYSession().parse(source);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "tag-parse-syntax-error");
    return { message: errors[0].message, line: errors[0].begin.line, column: errors[0].begin.column };
  };

  it("a number that ends with a dot", () => {
    assert.deepStrictEqual(syntaxError("x = 1."), { message: "A number cannot end with '.'", line: 0, column: 5 });
    assert.deepStrictEqual(syntaxError("x = [1.]"), { message: "A number cannot end with '.'", line: 0, column: 6 });
  });

  it("a one-line string that is not closed on its line", () => {
    const double = syntaxError('x = "abc\ny = 1');
    assert.match(double.message, /^A string in double quotes must end on the line it starts on\./);
    assert.deepStrictEqual([double.line, double.column], [0, 4]);
    assert.match(syntaxError("x = 'abc").message, /^A string in single quotes must end on the line it starts on\./);
    assert.match(syntaxError("`ab\n = 1").message, /^A name in backticks must end on the line it starts on\./);
  });

  it("a date or time that is not written in its form", () => {
    assert.deepStrictEqual(syntaxError("x = @20240-01-15"), { message: "A date is written @YYYY-MM-DD", line: 0, column: 9 });
    assert.deepStrictEqual(syntaxError("x = @2024-1-15"), { message: "A date is written @YYYY-MM-DD", line: 0, column: 4 });
    assert.match(syntaxError("x = @2024-01-15T1").message, /^A time is written T and HH:MM/);
  });

  it("a character that cannot start a name", () => {
    assert.deepStrictEqual(syntaxError("\u{1F600} = 1"), {
      message: "'\u{1F600}' cannot start a name; put a name that has other characters in backticks",
      line: 0,
      column: 0,
    });
    assert.match(syntaxError("= bad").message, /^'=' cannot start a name/);
  });

  it("a closing bracket with nothing to close", () => {
    assert.deepStrictEqual(syntaxError("x = 1 }"), { message: "'}' has no '{' before it to close", line: 0, column: 6 });
    assert.deepStrictEqual(syntaxError("x = 1 ]"), { message: "']' has no '[' before it to close", line: 0, column: 6 });
  });
});

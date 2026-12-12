# MOTLY TypeScript API

The `@malloydata/motly-ts-parser` package is a pure TypeScript MOTLY parser with zero native dependencies. This document covers the full consumer API.

For the MOTLY language itself, see [language.md](language.md). For schema validation, see [schema_spec.md](schema_spec.md).

## Installation

```sh
npm install @malloydata/motly-ts-parser
```

## Quick Start

```ts
import { MOTLYSession } from "@malloydata/motly-ts-parser";

const session = new MOTLYSession();
session.parse(`
  server {
    host = localhost
    port = 8080
  }
  tags = [web, api, production]
`);

const config = session.finish().getMot();
const port = config.get("server", "port").numeric();  // 8080
const tags = config.get("tags").texts();              // ["web", "api", "production"]

// Pathed shorthand — equivalent to the above
const port2 = config.numeric("server", "port");        // 8080
const tags2 = config.texts("tags");                   // ["web", "api", "production"]
```

## MOTLYSession

A write-only parsing session. Source text is parsed and accumulated into statements. Call `finish()` to interpret everything and get an immutable `MOTLYResult`. The session is spent after `finish()`.

### Constructor

```ts
const session = new MOTLYSession(options?: MOTLYSessionOptions);
```

| Option | Type | Default | Description |
|---|---|---|---|
| `disableReferences` | `boolean` | `false` | When `true`, every use of a `$`-reference (`x = $y`, `x := $y`, an include `$y`, an array element `$y`) is the error `ref-not-allowed`, and nothing is copied: the statement has no effect, and an array element becomes an empty node. |
| `copyLimit` | `number` | `100000` | How much the session's copies may read, across all its `parse()` calls: 1 for each node copied and each deleted marker passed over, plus the UTF-8 bytes of every property name, string value and env name copied. The first copy that does not fit in what is left is the error `copy-limit-exceeded`, has no effect, and uses the rest of the limit up. Must be a non-negative integer: anything else makes the constructor throw a `RangeError`. |

```ts
// Input that must not use references at all:
const session = new MOTLYSession({ disableReferences: true });
```

### `parse(source: string): MOTLYParseResult`

Parse MOTLY source and accumulate statements. Multiple calls accumulate: `finish()` runs all their statements in the order they were parsed, so later statements merge with or override earlier ones, and a reference in a later parse can name what an earlier one wrote. Semantic errors are deferred to `finish()`.

Returns a `MOTLYParseResult` containing the assigned `parseId` and any syntax errors (including `nesting-too-deep` for brackets nested more than 100 deep). A parse with a syntax error contributes no statements.

```ts
const session = new MOTLYSession();
let { errors } = session.parse("server { host = localhost }");
({ errors } = session.parse("server { port = 8080 }"));  // merges with existing
```

### `finish(): MOTLYResult`

Run all accumulated statements, in the order they were parsed, and return an immutable `MOTLYResult`. The session is spent after this call — create a new session to start over.

```ts
const result = session.finish();
if (result.errors.length > 0) {
  // handle interpretation errors
}
```

### `dispose(): void`

Mark the session dead: after `dispose()`, every other method throws; calling it again does nothing. The pure TypeScript implementation has no native resources to free.

## MOTLYResult

Immutable result from `MOTLYSession.finish()`. Interpretation has already happened.

### `errors: MOTLYError[]`

Errors from running the statements, in the order the statements ran. The codes are `unresolved-reference`, `reference-has-no-value`, `reference-has-no-properties`, `ref-not-allowed`, `copy-limit-exceeded`, `nesting-too-deep`. Each is positioned at the statement, array element or include that caused it. A refused statement had no effect; a refused array element is an empty node. Syntax errors are returned by `parse()`, not here. Each read returns a fresh array of fresh error objects, so changing one changes nothing in the result.

### `getValue(): MOTLYNode`

Return a deep copy of the interpreted tree, new on every call. This is the low-level representation: env refs are unresolved, deleted markers (`deleted: true`) are still present, and nodes below the root carry their `location`. It contains no references; each was copied when its statement ran. Most consumers should use `getMot()` instead.

### `getMot(options?): Mot` and `getMot<M>(options): M`

Return a resolved `Mot` view of the tree: environment variables substituted, deleted markers left out. A deleted marker does not appear in `keys` or `entries`, and `get()` returns the Undefined Mot for it.

```ts
const config = result.getMot({
  env: { API_KEY: "secret", DB_HOST: "db.example.com" }
});
```

The options are `GetMotOptions`:

```ts
interface GetMotOptions<M extends Mot = Mot> {
  env?: Record<string, string | undefined>;  // values for `@env.NAME` references
  factory?: MotFactory<M>;                    // see MotFactory
}
```

An env reference becomes the string from `env`. A missing env var produces a node with no value.

Pass a `MotFactory` via `options.factory` to control what objects are created (e.g., Tags with read tracking); the result then has the factory's type. Without a factory, `getMot` returns plain `Mot` instances, and asking for another type without a factory to build it does not compile. See [MotFactory](#motfactory) for details.

`getMot()` always succeeds. A statement refused with an error left the tree as it was, so whatever it would have written is simply absent. To detect problems, check `result.errors` before calling `getMot()`.

## MOTLYSchema

A parsed schema, independent of any session. Parse once, validate any number of trees.

### `MOTLYSchema.parse(source: string)`

Parse MOTLY source as a schema. Returns the schema and any errors.

```ts
import { MOTLYSchema } from "@malloydata/motly-ts-parser";

const { schema, errors } = MOTLYSchema.parse(`
  REQUIRED {
    server {
      REQUIRED {
        host = string
        port = number
      }
    }
  }
`);
```

Schemas always have references disabled — they use `TYPES` for reuse, not `$`-references.

### `validate(tree: MOTLYNode): MOTLYSchemaError[]`

Validate a data tree against this schema.

```ts
const schemaErrors = schema.validate(result.getValue());
for (const err of schemaErrors) {
  console.log(err.code, err.path.join("."), err.message);
}
```

Error codes: `missing-required`, `wrong-type`, `unknown-property`, `invalid-schema`, `invalid-enum-value`, `pattern-mismatch`, `out-of-range`, `length-violation`, `exclusive-violation`, `requires-violation`, `tree-too-deep`. `tree-too-deep` means the tree is nested deeper than validation follows; a session cannot build such a tree, so it comes only from a tree built by hand.

## Mot

The `Mot` abstract class is the consumer-facing read API. Every `Mot` has two independent aspects:

- A **value** — a scalar (string, number, boolean, date), an array of Mots, or nothing
- **Properties** — a map of named child Mots

All value accessors are **methods**, not properties. This allows implementations to add side effects (e.g., read tracking) and to accept optional path arguments for shorthand navigation.

### Navigation

#### `get(...path: MotPath): Mot`

Navigate by property names and/or array indices. Returns the `Mot` at the end of the path. String segments navigate properties; number segments index into array values. If any step does not exist, returns the **Undefined Mot** (see below). Never returns `undefined`.

```ts
config.get("server", "port")         // equivalent to
config.get("server").get("port")

// Numeric segments index into arrays
config.get("items", 0, "name")       // first item's name
config.get("items", 2)               // third array element
```

`MotPath` is `(string | number)[]`. Non-integer numeric indices (e.g., `1.5`, `NaN`) return the Undefined Mot.

#### `has(...path: MotPath): boolean`

Returns `true` if the full path exists. Equivalent to `.get(...path).exists`.

```ts
if (config.has("server", "ssl")) {
  // ...
}
```

#### `exists: boolean`

`true` for any real node (including flags with no value). `false` only for the Undefined Mot.

### Value Type

#### `valueType(...path: MotPath): "string" | "number" | "boolean" | "date" | "array" | undefined`

The type of the value slot, or `undefined` if the node has no value. If path segments are provided, navigates first via `get()`. This distinguishes three states:

| State | `exists` | `valueType()` |
|---|---|---|
| Flag (node exists, no value) | `true` | `undefined` |
| Valued node | `true` | `"string"`, `"number"`, etc. |
| Undefined Mot | `false` | `undefined` |

### Typed Value Accessors

Each returns the value if it matches the requested type, `undefined` otherwise. Accessors never coerce. All accept optional path segments for shorthand navigation.

| Accessor | Returns |
|---|---|
| `text(...path)` | `string \| undefined` |
| `numeric(...path)` | `number \| undefined` |
| `boolean(...path)` | `boolean \| undefined` |
| `date(...path)` | `Date \| undefined` |

`date()` and `dates()` return a new `Date` on every call, so changing one never changes what the `Mot` returns next.

```ts
// Explicit navigation + accessor
const port = config.get("server", "port").numeric();

// Pathed shorthand — equivalent
const port = config.numeric("server", "port");
```

### Array Access

#### `values(...path: MotPath): Mot[] | undefined`

The array elements as Mots, or `undefined` if the value is not an array. Each element is a full `Mot` with its own value and properties.

```motly
items = [
  widget { color = red  size = 10 },
  gadget { color = blue size = 20 }
]
```

```ts
const items = config.get("items").values();
const name  = items?.[0]?.text();                  // "widget"
const color = items?.[0]?.get("color")?.text();    // "red"

// Or use numeric path segments
const name  = config.get("items", 0).text();       // "widget"
const color = config.text("items", 0, "color");    // "red"
```

#### Typed Array Convenience Accessors

Return a typed array if **all** elements match the requested type. If any element doesn't match, the accessor returns `undefined`. All accept optional path segments.

| Accessor | Returns |
|---|---|
| `texts(...path)` | `string[] \| undefined` |
| `numerics(...path)` | `number[] \| undefined` |
| `booleans(...path)` | `boolean[] \| undefined` |
| `dates(...path)` | `Date[] \| undefined` |

```ts
const tags = config.texts("tags");  // ["web", "api", "production"]
```

### Property Enumeration

#### `keys: Iterable<string>`

Property names. Empty for nodes with no properties and for the Undefined Mot.

#### `entries: Iterable<[string, Mot]>`

`[name, Mot]` pairs for all properties.

```ts
for (const [key, child] of config.entries) {
  console.log(key, child.valueType());
}
```

### The Undefined Mot

A special singleton returned by `get()` when any step in the path does not exist. Enables safe deep navigation without null checks.

| Method / Property | Value |
|---|---|
| `exists` | `false` |
| `valueType()` | `undefined` |
| `text()`, `numeric()`, `boolean()`, `date()` | `undefined` |
| `values()`, `texts()`, `numerics()`, `booleans()`, `dates()` | `undefined` |
| `keys`, `entries` | empty |
| `get(...)` | returns itself (propagates) |
| `has(...)` | `false` |

```ts
// If "server" doesn't exist, get("port") returns the Undefined Mot,
// and .numeric() returns undefined. No ?. needed.
const port = config.get("server", "port").numeric();
```

## MotFactory

The `MotFactory` interface lets you control what objects `getMot()` creates. This enables custom Mot implementations with additional capabilities (e.g., read tracking, mutation).

```ts
interface MotFactory<M extends Mot = Mot> {
  createMot(value: MotResolvedValue<M>, properties: Map<string, M>): M;
  undefinedMot: M;
}

type MotResolvedValue<M extends Mot = Mot> =
  | { type: "string"; value: string }
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "date"; value: Date }
  | { type: "array"; value: M[] }
  | undefined;                            // the node has no value
```

The factory's `createMot` receives a resolved value and a mutable properties `Map`. The Map is empty at creation time and populated afterward — implementations must read from it lazily (not copy at construction time). `MotValue`, the concrete `Mot` class `getMot()` builds by default, is exported so a custom implementation can extend it.

```ts
const mot = result.getMot({ factory: myFactory });
```

## Tree Types

`getValue()` returns a `MOTLYNode`. Property values and array elements are `MOTLYNode`s too.

```ts
interface MOTLYNode {
  eq?: MOTLYValue;                          // the value slot
  properties?: Record<string, MOTLYNode>;   // named children
  deleted?: boolean;                        // a deleted marker left by `-name`
  location?: MOTLYLocation;                 // where the node first appeared
}

type MOTLYValue = MOTLYScalar | MOTLYEnvRef | MOTLYNode[];
type MOTLYScalar = string | number | boolean | Date;
interface MOTLYEnvRef { env: string }       // `@env.NAME`, unresolved

interface MOTLYLocation {
  parseId: number;                          // which parse() call
  begin: MOTLYPosition;                     // where the text that made the node starts
  end: MOTLYPosition;                       // just past its last character
}

interface MOTLYPosition {
  line: number;                             // 0-based
  column: number;                           // 0-based, in UTF-16 code units
  offset: number;                           // index into the source string, in UTF-16 code units
}
```

A date value is a JavaScript `Date` holding the moment the literal names: its offset if it has one, UTC if it has none. To read the fields as written in UTC, use the UTC getters (`getUTCFullYear()`, `getUTCMonth()`, `getUTCDate()`, `getUTCHours()` and the rest); the local getters shift the moment by the host's time zone.

Property bags have no prototype, so `tree.properties.hasOwnProperty(k)` throws. Read a bag by name with `getProperty(props, name)`. `isEnvRef(eq)` is a type guard for an env-ref value.

## Result and Error Types

### `MOTLYParseResult`

Returned by `parse()`.

```ts
interface MOTLYParseResult {
  parseId: number;       // auto-incrementing per session
  errors: MOTLYError[];
}
```

### `MOTLYError`

A parse or interpretation error with source location.

```ts
interface MOTLYError {
  code: string;            // e.g. "tag-parse-syntax-error"
  message: string;
  parseId: number;         // which parse() call's text it is in (0 for a schema)
  begin: MOTLYPosition;    // where the statement or element starts
  end: MOTLYPosition;      // just past its last character
}
```

### `MOTLYSchemaError`

A schema validation error with path.

```ts
interface MOTLYSchemaError {
  code: string;      // e.g. "missing-required", "wrong-type"
  message: string;
  path: string[];    // e.g. ["server", "port"]
  location?: MOTLYLocation;  // source location of the offending node, if available
}
```

`isMotlyError(e)` is a type guard for a caught value that is a `MOTLYError`.

## Complete Example

```ts
import { MOTLYSession, MOTLYSchema } from "@malloydata/motly-ts-parser";

// Load schema (independent of session)
const { schema } = MOTLYSchema.parse(`
  REQUIRED {
    database {
      REQUIRED {
        host = string
        port = number
      }
      OPTIONAL {
        name = string
      }
    }
  }
  OPTIONAL {
    features {
      ADDITIONAL = flag
    }
  }
`);

// Load config
const session = new MOTLYSession();
session.parse(`
  database {
    host = @env.DB_HOST
    port = 5432
    name = myapp
  }
  features {
    caching
    logging
  }
`);

const result = session.finish();

// Validate
const errors = [
  ...result.errors,
  ...schema.validate(result.getValue()),
];
if (errors.length > 0) {
  for (const e of errors) console.error(e.message);
  process.exit(1);
}

// Read
const config = result.getMot({ env: process.env });

const dbHost = config.text("database", "host");     // from DB_HOST env var
const dbPort = config.numeric("database", "port");   // 5432
const dbName = config.text("database", "name");     // "myapp"

if (config.has("features", "caching")) {
  enableCaching();
}

for (const [feature] of config.get("features").entries) {
  console.log(`Feature enabled: ${feature}`);
}
```

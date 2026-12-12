# @malloydata/motly-ts-parser

A pure TypeScript implementation of a parser for [MOTLY](https://github.com/malloydata/motly), a configuration language from [Malloy](https://github.com/malloydata/malloy). Zero native dependencies.

This package parses MOTLY source text into a node tree, optionally validates it against schemas, and provides a high-level read API (`Mot`) for navigating the result.

## Install

```sh
npm install @malloydata/motly-ts-parser
```

## Quick usage

```typescript
import { MOTLYSession } from "@malloydata/motly-ts-parser";

const session = new MOTLYSession();

const { errors } = session.parse(`
  server = webhost {
    host = localhost
    port = 8080
    ssl  = @true
  }
`);

if (errors.length > 0) {
  console.error("Syntax errors:", errors);
}

const result = session.finish();

if (result.errors.length > 0) {
  console.error("Interpretation errors:", result.errors);
}

// Low-level tree access
const tree = result.getValue();
console.log(tree);
// {
//   properties: {
//     server: {
//       eq: "webhost",
//       properties: {
//         host: { eq: "localhost" },
//         port: { eq: 8080 },
//         ssl:  { eq: true }
//       }
//     }
//   }
// }
// Every node below the root also carries a `location` ({ parseId, begin, end }), left out above.

// High-level Mot access
const mot = result.getMot();
mot.get("server", "host").text();  // "localhost"
mot.get("server", "port").numeric();  // 8080
```

## MOTLY syntax at a glance

```motly
# Bare strings, numbers, booleans, dates
name    = hello
port    = 8080
enabled = @true
created = @2024-01-15

# Nested properties
database {
  host = localhost
  pool { max = 20  min = 5 }
}

# Deep path shorthand
database.pool.timeout = 5000

# Arrays (including objects)
colors = [red, green, blue]
users  = [
  { name = alice  role = admin },
  { name = bob    role = user }
]

# References copy from a node written above them
defaults { timeout = 30  retries = 3 }
api := $defaults { timeout = 10 }   # the whole node, then the block on top
batch { $defaults }                 # only its properties, merged into this block
limit = $defaults.retries           # only its value

# Environment references
secrets { password = @env.DB_PASSWORD }
```

## API reference

### `MOTLYSession`

Collects input: call `parse()` one or more times, then `finish()` once.

```typescript
class MOTLYSession {
  constructor(options?: MOTLYSessionOptions);
  parse(source: string): MOTLYParseResult;
  finish(): MOTLYResult;
  dispose(): void;
}

interface MOTLYSessionOptions {
  disableReferences?: boolean;  // every $-reference is an error and copies nothing
  copyLimit?: number;           // how much the session may copy (default 100000);
                                // not a non-negative integer: the constructor throws RangeError
}
```

| Method | Description |
|--------|-------------|
| `parse(source)` | Parse MOTLY source and accumulate statements. Returns `{ parseId, errors }`. Only syntax errors are returned here; interpretation errors come from `finish()`. |
| `finish()` | Interpret all accumulated input, in the order it was parsed, and return an immutable `MOTLYResult`. The session is spent after this call. |
| `dispose()` | Mark the session as dead. All subsequent method calls will throw. |

### `MOTLYResult`

Immutable result from `finish()`. All interpretation has already happened.

```typescript
class MOTLYResult {
  readonly errors: MOTLYError[];
  getValue(): MOTLYNode;
  getMot(options?: { env? }): Mot;
  getMot<M extends Mot>(options: { env?, factory: MotFactory<M> }): M;
}
```

| Method | Description |
|--------|-------------|
| `errors` | Interpretation errors, in the order the statements ran. |
| `getValue()` | Return a deep clone of the interpreted tree. |
| `getMot(options?)` | Return a resolved, read-only `Mot` view. Options: `{ env }` for `@env` resolution, and `{ factory }` to build a custom `Mot` subclass, which is then the type returned. |

### `MOTLYSchema`

Independent of sessions. Parse a schema once, validate any number of trees.

```typescript
class MOTLYSchema {
  static parse(source: string): { schema: MOTLYSchema; errors: MOTLYError[] };
  validate(tree: MOTLYNode): MOTLYSchemaError[];
}
```

### Exported types

```typescript
// The value tree

interface MOTLYNode {
  eq?: MOTLYValue;
  properties?: Record<string, MOTLYNode>;
  deleted?: boolean;
  location?: MOTLYLocation;
}

type MOTLYScalar = string | number | boolean | Date;
type MOTLYValue  = MOTLYScalar | MOTLYEnvRef | MOTLYNode[];

interface MOTLYEnvRef { env: string }

// Locations: line and column are 0-based; column and offset count UTF-16 code units.
// end is just past the last character of the statement, element or include.
interface MOTLYPosition { line: number; column: number; offset: number }
interface MOTLYLocation { parseId: number; begin: MOTLYPosition; end: MOTLYPosition }

interface MOTLYParseResult { parseId: number; errors: MOTLYError[] }

// Errors
interface MOTLYError       { code: string; message: string; parseId: number; begin: MOTLYPosition; end: MOTLYPosition }
interface MOTLYSchemaError { code: string; message: string; path: string[]; location?: MOTLYLocation }
```

A property bag has no prototype, so `tree.properties.hasOwnProperty(k)` throws, while `Object.keys`, `in` and `JSON.stringify` work as usual. To read a property by name, use the exported `getProperty(props, name)`, which returns `undefined` when the name is missing or `props` is `undefined`.

A property deleted with `-name` stays in `properties` as a deleted marker, a node with `deleted: true`. Skip such entries when reading.

An `@env` reference stays in the tree as `{ env: "NAME" }`. The parser does not read the environment; pass `{ env }` to `getMot()` to supply the values.

### Type guards

```typescript
import { isEnvRef, isMotlyError } from "@malloydata/motly-ts-parser";

isEnvRef(node.eq);      // true if MOTLYEnvRef ({ env })
isMotlyError(value);    // true if MOTLYError
```

## Full language documentation

- [docs/language.md](https://github.com/malloydata/motly/blob/main/docs/language.md) — the language
- [docs/motly-typescript.md](https://github.com/malloydata/motly/blob/main/docs/motly-typescript.md) — the full API, including `Mot`
- [docs/schema_spec.md](https://github.com/malloydata/motly/blob/main/docs/schema_spec.md) — schemas
- [docs/motly-grammar.md](https://github.com/malloydata/motly/blob/main/docs/motly-grammar.md) — the grammar

## License

MIT

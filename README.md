# MOTLY

MOTLY is a lightweight, human-friendly configuration language. It originated as the annotation/tag language in [Malloy](https://github.com/malloydata/malloy) and is becoming Malloy's configuration language. It is designed for readability: no quotes on simple strings, no commas, explicit braces instead of significant whitespace, and native types for booleans and dates.

MOTLY isn't really an acronym, but if it were, it could stand for:

- **M**alloy **O**bject **T**agging **L**anguage, **Y**ahoo!
- **M**ore **O**bjects **T**han **L**ines, **Y**ippee!
- **M**arkup **O**bjects **T**ersely, **L**ike **Y**AML
- **M**akes **O**ther **T**hings **L**ook **Y**ucky
- **M**ight **O**vertake **T**OML **L**ater, **Y**'know

It is spelled MOTLY, all upper case, like YAML, TOML and JSON.

## Quick Example

```motly
# Application configuration
app {
  name = "My Application"
  version = 1.2
  debug = @false

  server {
    host = localhost
    port = 8080
    ssl = @true
  }

  features = [logging, metrics, caching]

  scheduled_maintenance = @2024-06-15T02:00:00Z
}
```

## Why MOTLY?

| | JSON | YAML | TOML | MOTLY |
|---|---|---|---|---|
| Quotes on simple keys/values | Required | No | Keys no, values yes | No |
| Separators between entries | Commas required | None | None | None |
| Nesting | Braces | Indentation | Section headers | Braces |
| Comments | No | Yes | Yes | Yes |
| Native booleans | `true`/`false` | Many (`yes`, `on`, ...) | `true`/`false` | `@true`/`@false` |
| Native dates | No | Yes (ambiguous) | Yes | `@2024-01-15` |
| Copy-paste safe | Yes | No (whitespace) | Partially | Yes |

MOTLY uses explicit braces like JSON, so whitespace never changes meaning, and drops the quotes on simple strings and the commas between entries. The `@` prefix keeps booleans and dates unambiguous.

## Status

MOTLY is under active development. [Malloy](https://malloydata.dev) uses the MOTLY parser for its [tagged annotations](https://docs.malloydata.dev/documentation/language/tags).

**What works today:**
- Full parser and interpreter (Rust and pure TypeScript, kept in sync)
- References (`$path` from the root, `$^.path` and `$^^.path` relative to the statement, `$items[0]`) that copy what they name
- Copy/override patterns with `:=` and `$ref` includes for configuration modes and inheritance
- Schema validation in TypeScript (`MOTLYSchema`): validating MOTLY files against MOTLY-defined [schemas](docs/schema_spec.md). The Rust crate's schema validator is a stub that reports no errors.
- The `Mot` read API in TypeScript: resolved, read-only access to the result

**Future plans:**
- **Schema validation in Rust** -- a validator that implements the [schema specification](docs/schema_spec.md)
- **Typed API** -- schema-driven typed access to configuration data, built on `Mot`
- **WASM backend** -- the Rust parser compiled to WASM, behind the same TypeScript API

See [VISION.md](VISION.md) for more.

## Documentation

- **[Language Reference](docs/language.md)** -- complete syntax and semantics
- **[Grammar](docs/motly-grammar.md)** -- the formal grammar
- **[Schema Specification](docs/schema_spec.md)** -- the schema language and validation
- **[TypeScript API](docs/motly-typescript.md)** -- the TypeScript package's full API, including `Mot`
- **[Future Plans](VISION.md)** -- the typed API, schema validation in Rust, and long-term direction

## Packages

- **Rust**: `cargo doc --open` -- Rust library and CLI (not published; the API is a prototype and will change)
- **TypeScript**: [`@malloydata/motly-ts-parser`](https://www.npmjs.com/package/@malloydata/motly-ts-parser) -- pure TypeScript parser (zero native deps)

The file extension is `.motly`.

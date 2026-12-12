# MOTLY Language Reference

This is the complete, implementation-agnostic specification for the MOTLY configuration language. The formal grammar is in [motly-grammar.md](motly-grammar.md).

## How a Document Is Read

A MOTLY document is a list of statements, read top to bottom. Each statement refines the tree that the statements before it built, and when two statements set the same thing, the later one wins:

```motly
server { host = localhost  port = 8080 }
server.port = 9090

# Result: server has host = localhost and port = 9090
```

Statements are separated by whitespace, including line ends, so `server { host = localhost  port = 8080 }` holds two statements. A comma between statements is allowed and means nothing.

Nothing looks ahead: a statement sees only what was written above it (see "A Reference Reads What Is Written Above It" under References).

The host is the program that reads MOTLY through a parser. A session is one or more texts the host parses in turn and then finishes together. The texts run in the order they were given, as if they were one document.

## Comments

Line comments start with `#`. Everything from `#` to the end of the line is ignored:

```motly
# This is a comment
server {
  host = localhost  # inline comment
  port = 8080
}
```

There are no multi-line comments.

## Nodes: Value and Properties

A document builds a tree of **nodes**. Every node has two independent parts:

- Its **value**: a string, number, boolean, date, environment reference, or array
- Its **properties**: named child nodes

A node can have a value, properties, both, or neither (`=` and `{ }` are described under Writing a Node):

```motly
# Value only
port = 8080

# Value and properties
server = webhost { port = 8080  ssl = @true }

# Properties only
database { host = localhost  port = 5432 }

# Neither (a "flag": the node just exists)
experimental
```

When you write `port = 8080`, you aren't assigning a bare number — you're creating a node whose value is 8080. That node can also have properties:

```motly
port = 8080 { protocol = tcp }
```

This reflects how people describe things. A font isn't a bag of attributes with a `family` field — it *is* Helvetica, and it *has* properties:

```motly
font = Helvetica { size = 14  weight = bold }
```

In JSON you'd write `{"font": {"family": "Helvetica", "size": 14, "weight": "bold"}}`, burying the most important fact inside a property. In MOTLY a node's value says what the thing is, and its properties add detail.

A **block** is the `{ }` a statement is written in. The statements in a block change the node the braces belong to. A statement outside any braces is written in the top-level block: the document itself, whose node is the root.

## Writing a Node

A statement names a node and changes its value, its properties, or both. Each is controlled separately:

- **`=`** sets the value. It never touches properties.
- **`:`** replaces the properties. It never touches the value.
- **`:=`** sets the value and replaces the properties.
- A name followed by `{ }`, with no operator, merges into the properties. It never touches the value.

| | Assign value | Keep value | Remove value |
|---|---|---|---|
| **Keep properties** | `name = val` | `name` | `name = @none` |
| **Merge properties** | `name = val { }` | `name { }` | `name = @none { }` |
| **Replace properties** | `name := val { }` | `name: { }` | `name := @none { }` |

### Setting the Value: `=`

`=` sets the value. If the node already has properties, they are kept:

```motly
server = webhost { port = 8080  ssl = @true }

# Change the value, properties are untouched
server = apphost

# Result: server is "apphost" with properties { port = 8080, ssl = @true }
```

### Setting the Value and Merging: `= val { }`

When `=` is followed by a value and then braces, the value is set and the properties in the braces are **merged** with any existing properties:

```motly
server = webhost { port = 8080 }

# Set a new value and merge additional properties
server = apphost { ssl = @true }

# Result: server is "apphost" with properties { port = 8080, ssl = @true }
```

### Replacing the Properties: `:`

The colon replaces all properties without affecting the value:

```motly
server { host = localhost  port = 8080 }

# This REPLACES all of server's properties
server: { url = "http://example.com" }

# Result: server only has url (host and port are gone)
```

### Merging into the Properties: `name { }`

A name followed by braces (no operator) merges with existing properties:

```motly
server { host = localhost }

# This ADDS to server
server { port = 8080 }

# Result: server has both host and port
```

### Setting Both: `:=`

`:=` sets the value **and** replaces the properties:

```motly
name := car { color = red  year = 2024 }
```

This sets the value to `car` and replaces all properties with `{ color = red  year = 2024 }`. With a reference, `name := $ref { ... }`, the block merges onto the copy (see "Copying the Whole Node: `:= $ref`" under References).

### Removing the Value: `@none`

Assigning `@none` removes the value without affecting the properties:

```motly
name = hello
name = @none   # name now has no value (but its properties, if any, are untouched)
```

### Flags

A bare name, with no `=`, `:`, `:=` or braces, creates the node if it does not exist and leaves it unchanged if it does. A node with neither value nor properties is a **flag**: it simply exists.

```motly
hidden
deprecated
experimental
```

This is useful for presence-based configuration where the existence of a name is meaningful.

### Replace or Merge

The first time a name is written, `name { }` and `name: { }` do the same thing. They differ when the node already has properties: `name { }` adds to them, and `name: { }` discards them first. Write `name { }` by default: it never throws away what an earlier statement, or an earlier text in the session, wrote. Write `name: { }` when you mean to start the properties over.

## Deep Paths

Use a dotted path to write a node deep in the tree without nesting braces:

```motly
database.connection.pool.max = 100
database.connection.pool.min = 10
database.connection.timeout = 5000
```

This is equivalent to:

```motly
database {
  connection {
    pool {
      max = 100
      min = 10
    }
    timeout = 5000
  }
}
```

## Deletion

Delete a property with `-`:

```motly
server {
  host = localhost
  port = 8080
  debug = @true
}

# Delete the debug property
-server.debug
```

`-name` leaves a deleted marker in place of the property. The name stays among its parent's properties, marked deleted, and the result shows it. The parent still counts as having that property. The marker is there for the host: it can tell a property that was deleted from one that was never written, for example when it lays the result over settings of its own.

`-...` removes all properties of the node whose block it is written in, deleted markers included. The node's value stays:

```motly
config = production {
  a = 1
  b = 2
  c = 3
}

# Remove every property
config { -... }

# Result: config is still production, with no properties
```

A deleted node can be written again. The next statement that writes it, or writes anything beneath it, starts from a fresh, empty node; nothing from before the deletion comes back:

```motly
cache { host = localhost  port = 6379 }
-cache
cache { port = 7000 }

# Result: cache has only port = 7000
```

A deleted node does not exist for references (see References): naming it, or a path through it, is an error (`unresolved-reference`). A copy leaves out everything deleted inside what it copies:

```motly
base { host = localhost  debug = @true }
-base.debug
server := $base

# Result: server has only host = localhost
```

## Literals

A literal is how a value is written. `@none`, which removes a value, is described under "Removing the Value: `@none`".

### Strings

**Bare strings** don't need quotes. They can contain letters (`A-Z`, `a-z`), digits (`0-9`), underscores (`_`), and extended Latin characters (accented characters like `é`, `ñ`, `ü`):

```motly
name = hello
color = blue
log_level = info
café = open
```

A bare string may start with a digit, as long as it is not a number (see Numbers). Strings containing any other characters must be quoted.

**Double-quoted strings** support escape sequences:

```motly
message = "Hello, World!"
path = "/usr/local/bin"
hostname = "db.example.com"
tab_separated = "col1\tcol2"
```

Escape sequences: `\n` (newline), `\r` (carriage return), `\t` (tab), `\b` (backspace), `\f` (form feed), `\\` (backslash), `\"` (double quote), `\uXXXX` (one UTF-16 code unit; a character outside the Basic Multilingual Plane is written as a surrogate pair, `\uD83D\uDE00`, and a lone surrogate is a syntax error). Any other `\x` produces the character `x` as-is. A backslash before a line end is a syntax error.

**Single-quoted strings** are raw — backslashes are kept as-is, not treated as escape characters. A backslash and the character after it are kept together, as written, so `\'` does not end the string, and `'a\\'` is the three characters `a\\`:

```motly
regex = 'foo\d+bar'
windows_path = 'C:\Users\name'
escaped_quote = 'it\'s raw'  # value: it\'s raw
```

**Triple-double-quoted strings** (`"""..."""`) span multiple lines and support escape sequences. Everything between the quotes is kept, including the line end after the opening `"""`, so the value below starts with a newline:

```motly
description = """
This is a long description
that spans multiple lines.
It preserves newlines.
"""
```

**Triple-single-quoted strings** (`'''...'''`) span multiple lines with raw semantics (backslashes are kept as-is). Like `"""`, they keep everything between the quotes, including the line end after the opening `'''`:

```motly
regex_block = '''
^(?:https?://)
[a-z0-9\-]+
\.example\.com$
'''
```

**Heredoc strings** (`<<<...>>>`) span multiple lines with raw semantics. The indentation of the least-indented line is stripped from every line, so the lines keep their positions relative to each other. Blank lines and the closing `>>>` do not count toward it. Nothing but spaces and tabs may follow `<<<` on its line, and the value starts on the next line. The closing `>>>` is on a line of its own, with nothing else on that line but spaces and tabs. The value ends with the line end before `>>>`. This makes heredocs clean to use inside nested configuration without artificial left-alignment:

```motly
server {
  database {
    setupSQL = <<<
      SET search_path TO analytics;
      CREATE TEMP TABLE foo
        AS SELECT 1;
    >>>
  }
}
# setupSQL value is:
#   SET search_path TO analytics;
#   CREATE TEMP TABLE foo
#     AS SELECT 1;
```

Heredocs are useful for embedding large blocks of content like SQL, templates, or other languages where you don't want to worry about quote characters or indentation fighting your config structure:

```motly
template = <<<
  Dear {{name}},
  Your order #{{id}} has been shipped.
  Path: C:\Users\docs\receipt.txt
>>>
```

**Backtick-quoted strings** (`` `...` ``) are used for property names that contain characters not allowed in bare strings. They support the same escape sequences as double-quoted strings, and a backslash before a line end is a syntax error:

```motly
`content-type` = "application/json"
`my.dotted.key` = value
```

### Numbers

Numbers are parsed as native numeric values:

```motly
port = 8080
rate = 0.05
temperature = -40
fractional = .5
scientific = 1.5e10
negative_exp = 3.14E-2
```

If a token starts with digits but continues with letters, it is treated as a bare string (e.g., `10px` is the string `"10px"`, not a number). To force a numeric-looking value to be a string, use quotes: `zip = "01234"`.

### Booleans

Booleans use the `@` prefix to avoid ambiguity with bare strings:

```motly
enabled = @true
debug = @false
```

### Dates

Dates use ISO 8601 format with the `@` prefix. A date must be a real one: `@2024-02-31` is a syntax error. A date cannot run straight into a letter, digit or underscore: `@2024-01-01abc` is a syntax error.

Each date names one moment. A time written with an offset is read in that offset. A date or time written without one is in UTC, so it names the same moment on every machine.

```motly
# Date only: midnight UTC, 2024-01-15T00:00:00Z
created = @2024-01-15

# Date and time with no offset: 10:30 UTC
noted = @2024-01-15T10:30:00

# Date and time in UTC: 10:30 UTC
updated = @2024-01-15T10:30:00Z

# Date and time with an offset: 05:30 UTC
scheduled = @2024-01-15T10:30:00+05:00

# The same offset without a colon: 05:30 UTC
compact = @2024-01-15T10:30:00+0500

# With fractional seconds: 10:30:00.123 UTC
precise = @2024-01-15T10:30:00.123Z
```

### Environment References

Environment references use `@env.` followed by a name to defer a value to the runtime environment:

```motly
database {
  password = @env.DB_PASSWORD
  host = @env.DB_HOST
}
```

The parser does not read the environment. The result holds the name, and the host supplies the value.

Like any node, a node whose value is an environment reference can also have properties:

```motly
database = @env.DB_URL {
  pool_size = 10
  timeout = 5000
}
```

Environment references are distinct from `$` references. An `@env` reference is a value: it says "this value comes from the environment." A `$` reference is not a value at all; it copies from another node in the document (see References).

## Arrays

Arrays are enclosed in square brackets. Elements are separated by commas. Trailing commas are allowed:

```motly
# Strings (bare words in arrays are always strings, never property names)
colors = [red, green, blue]

# Numbers
ports = [80, 443, 8080]

# Mixed types
config = [@true, 42, hello, @2024-01-15]

# Trailing comma
items = [one, two, three,]

# Empty array
nothing = []
```

Every array element is a node. Like any node, an element can have a value, properties, or both:

```motly
# Elements with both a value and properties
items = [
  widget { color = red   size = 10 },
  gadget { color = blue  size = 20 }
]

# Property-only elements (no value)
users = [
  { name = alice  role = admin },
  { name = bob    role = user }
]

# Reference elements (see References): each one is a copy of the node it names
defaults { timeout = 30 }
configs = [$defaults, custom { timeout = 60 }]
```

Arrays can be nested:

```motly
matrix = [[1, 2], [3, 4]]
```

## References

A reference copies from another node in the document. It is written `$` followed by a path to that node, and the statement it appears in decides which parts of the node are copied. The `$` starts a word: straight after a letter, digit or underscore it is a syntax error.

### Naming a Node

Use `$` followed by a dotted path to name a node from the root:

```motly
defaults {
  timeout = 30
  retries = 3
}

api {
  timeout = $defaults.timeout
  retries = $defaults.retries
}
```

Use `^` to name a node relative to the statement. In a statement that writes a property, `$^` is the parent of the node that holds that property, and each further `^` climbs one more level. Below, `url` is a property of `api`, so `$^` is `endpoints` and `$^^` is `server`:

```motly
server {
  host = localhost

  endpoints {
    api {
      url = $^^.host
    }
  }
}

# Result: server.endpoints.api.url = localhost
```

A dotted path counts the same as nesting: in `a.b.c = $^.v`, `c` is a property of `a.b`, so `$^` is `a`. Climbing above the root names nothing.

| Syntax | Meaning |
|--------|---------|
| `$path` | Absolute path from root |
| `$^` | The parent of the node holding the property being written |
| `$^.path` | From `$^`, follow path |
| `$^^.path` | From one level above `$^`, follow path |

Name an array element with brackets:

```motly
users = [
  { name = alice  role = admin },
  { name = bob    role = user }
]

primary_user = $users[0].name

# Result: primary_user = alice
```

### A Reference Reads What Is Written Above It

A reference names a node as it stands at the line where the reference appears. Naming a node that has not been written yet is an error (`unresolved-reference`), even if a later line writes it:

```motly
port = $defaults.port   # error: unresolved-reference
defaults { port = 8080 }

# Result: only defaults exists
```

The same error comes from a path through a node that does not exist, an index past the end of an array, an index on a node whose value is not an array, or a deleted node (see Deletion).

When a reference fails, the statement holding it has no effect: nothing is created, not even the intermediate nodes of a dotted path, and a block attached to it does not run. The exception is a reference written as an array element: that element is left empty and the rest of the statement runs, so the array keeps its length. The statements after a failed reference still run.

Everything on the right of a statement is read before the statement writes anything, so `list = [$list[0], c]` keeps the first element of the old `list`, and `a.b := $a` puts a copy of `a`, as it was before that line, inside `a` itself.

### Every Reference Copies

Every use of a reference copies what it names, as it stands at that moment. The copy is independent: later changes to either side never show on the other.

```motly
base { host = localhost }
copy := $base
base.port = 8080
copy.host = remote

# Result: base has host = localhost and port = 8080
#         copy has host = remote
```

`$y` stands for the whole node `y`, its value and its properties. Where it is written decides which part is copied:

| Written | Copies | Leaves alone |
|---|---|---|
| `x = $y` | `y`'s value | `x`'s properties |
| `x := $y` | `y`'s value and properties; `x` becomes the copy | nothing of the old `x` |
| `$y` as a statement (an include) | each of `y`'s properties, merged into the block it is written in | the value of the block's node, and whatever it has that `y` does not mention |

### Copying the Value: `= $ref`

`x = $y` copies `y`'s value into `x` and leaves `x`'s properties alone, as `x = literal` would. A trailing block merges into `x` as usual:

```motly
font = Helvetica { size = 14 }
heading { size = 24 }
heading = $font { weight = bold }

# Result: heading is Helvetica with size = 24 and weight = bold
#         (font's size is not copied)
```

An array value is copied whole. If `y` has neither a value nor properties, `x`'s value is cleared, as `x = @none` would clear it. If `y` has properties but no value, there is no value to copy, and the statement is an error:

```motly
defaults { timeout = 30 }
settings = $defaults   # error: reference-has-no-value
```

Deleted markers count as properties here, so `x = $y` is an error when `y` has no value and only deleted markers.

Write `settings := $defaults` to copy the whole node, or `settings { $defaults }` to copy only its properties.

### Copying the Whole Node: `:= $ref`

`x := $y` makes `x` a copy of `y`, value and properties. Whatever `x` held before is gone. A trailing block merges onto the copy:

```motly
base = webhost { port = 8080  ssl = @true }
server = old { debug = @true }
server := $base { port = 9090 }

# Result: server is webhost with port = 9090 and ssl = @true (debug is gone)
```

This is the natural way to write configuration modes, where each mode starts as a copy of a base configuration and overrides a few values:

```motly
connections {
  cache { host = "redis.internal"  port = 6379 }
  db { host = localhost  port = 5432  username = dev }
}

modes {
  staging := $connections {
    db { host = "staging-db.internal"  username = staging_svc }
  }
  production := $connections {
    db { host = "prod-db.internal"  username = prod_svc }
  }
}
```

`modes.staging` is a complete connection map: `cache` copied unchanged, and `db` copied with `host` and `username` overridden and `port = 5432` kept.

### Including a Node's Properties: `$ref` as a Statement

A reference written on its own, where a statement goes, is an include. `x { $y }` includes `y` in `x`: it merges `y`'s properties into `x`, as if they had been written there as `name { ... }` blocks. A property `x` does not have is copied in. A property it already has takes the copy's value, if the copy has one, and the copy's properties in the same way, at every depth. `y`'s own value is not copied.

Because it merges, two nodes that share a property name can both be included in one block:

```motly
tls { security { cert = "/etc/certs/svc.pem"  verify = @true } }
auth { security { user = svc_reports  mode = token } }
reports { $tls  $auth }

# Result: reports.security has cert, verify, user and mode
```

The statements of a block run in order, so where the include goes decides who wins:

```motly
defaults { timeout = 30  retries = 3 }
api { $defaults  timeout = 60 }
batch { timeout = 60  $defaults }

# Result: api has timeout = 60 and retries = 3
#         batch has timeout = 30 and retries = 3
```

To make a node's properties exactly `y`'s, replace them with `:` and include `y` inside the block. The node's value stays:

```motly
defaults { timeout = 30  retries = 3 }
api = primary { debug = @true }
api: { $defaults }

# Result: api is primary with timeout = 30 and retries = 3 (debug is gone)
```

An include always merges into the block it is written in, and at the top level that is the root. The braces say which node receives the properties: `api { $defaults }` includes `defaults` in `api`, while `api $defaults` on one line is two statements, the flag `api` and an include into the surrounding block.

A reference is read from, never written to. Nothing can follow an include: `$y = 1`, `$y := 1` and `$y { ... }` are syntax errors.

If `y` has a value and no properties, there is nothing to include, and the statement is an error:

```motly
port = 8080
server { $port }   # error: reference-has-no-properties
```

Deleted markers count as properties here too, so including a `y` that has only deleted markers is not an error and merges nothing.

Write `server.port = $port` to copy the value.

### Relative References in Arrays

An array element counts as one level, as if it were a property of the node that holds the array. Directly inside an element's block, `$^` is the node holding the array, as it stood before the statement that writes the array. Deeper inside, a relative reference can reach what the element has already written:

```motly
servers = [
  { host = alpha  health { url = $^.host } }
]

# Result: the element's health.url = alpha
```

Absolute references inside an array element start at the document root, as everywhere else.

## Limits

- **Nesting.** A property or array element is one level below the node that holds it, and no node may be more than 100 levels below the root. Separately, the parser refuses `{ }` blocks and `[ ]` arrays nested more than 100 deep. Syntax nested too deep is a parse error; a statement that would put a node too deep, whether by a dotted path, an array or a copy, is an error and has no effect. Both are `nesting-too-deep`.
- **Copying.** A session may copy at most 100,000 units through references, unless the host sets a different limit. Each node copied counts 1, at any depth, each byte of text copied (property names, string values, env names) counts 1, and each deleted marker a copy passes over counts 1; copying a number or boolean with `=` costs nothing. A copy that would go past the limit is an error (`copy-limit-exceeded`) and uses up the limit: every later copy in the session that costs anything is the same error.
- **References off.** A host may turn references off entirely. Then every reference, in any form, is an error (`ref-not-allowed`).

A reference that fails under either limit fails the way a reference that does not resolve fails.

## Schema Directive

A first line starting `#!` is a comment to both parsers, and no tool reads it. By convention it names the document's schema, as described under "Schema Directive" in the [schema specification](schema_spec.md#schema-directive). A schema code that belongs to one organization starts with `x-`, and because it contains `-` it is quoted: `#! schema="x-acme-deploy"`.

## Syntax Quick Reference

| Syntax | Description | Example |
|--------|-------------|---------|
| `key = value` | Assign value (keep props) | `port = 8080` |
| `key = val { }` | Assign value, merge props | `server = web { port = 80 }` |
| `key: { ... }` | Replace properties (keep value) | `server: { host = localhost }` |
| `key { ... }` | Merge properties (keep value) | `server { port = 8080 }` |
| `key := val { }` | Assign value, replace props | `server := web { port = 80 }` |
| `key = @none` | Remove value (keep props) | `name = @none` |
| `key = [a, b]` | Array | `ports = [80, 443]` |
| `key.sub = val` | Deep path | `db.pool.max = 10` |
| `"quoted"` | Double-quoted string | `host = "my-app.com"` |
| `'raw'` | Single-quoted raw string | `regex = 'foo\d+'` |
| `"""multi"""` | Triple-double-quoted string | `desc = """..."""` |
| `'''raw multi'''` | Triple-single-quoted raw string | `block = '''...'''` |
| `<<<` lines `>>>` | Heredoc raw string (auto-dedent) | `sql = <<<`, the lines, then `>>>` on its own line |
| `` `backtick` `` | Quoted property name | `` `content-type` = json `` |
| `@true` / `@false` | Boolean | `enabled = @true` |
| `@none` | No value | `name = @none` |
| `@2024-01-15` | Date | `created = @2024-01-15` |
| `@env.NAME` | Environment reference | `password = @env.DB_PASSWORD` |
| `name` | Flag | `hidden` |
| `-key` | Delete property | `-deprecated_field` |
| `-...` | Remove all properties (keep value) | `-...` |
| `$path` | Reference (absolute) | `timeout = $defaults.timeout` |
| `$^` | Reference to the parent of the node holding the property being written | `server.health { snapshot := $^ }` |
| `$^.path` | Reference (relative) | `api { host = $^.host }` |
| `$arr[0]` | Reference with index | `first = $items[0]` |
| `= $ref` | Copy value (keep props) | `port = $defaults.port` |
| `:= $ref` | Copy value and props (replace node) | `server := $base` |
| `$ref` | Include: merge a node's props into the block | `api { $defaults }` |
| `# comment` | Line comment | `# This is a comment` |
| `#! ...` | Schema directive | `#! schema=app url="..."` |

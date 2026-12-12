import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MOTLYSession, Mot, MotValue, MotFactory } from "../build/parser/src/index";

function mot(source: string, env?: Record<string, string | undefined>) {
  const s = new MOTLYSession();
  s.parse(source);
  return s.finish().getMot({ env });
}

describe("Mot", () => {
  describe("existence", () => {
    it("root exists", () => {
      const m = mot("");
      assert.equal(m.exists, true);
    });

    it("existing property exists", () => {
      const m = mot("name = hello");
      assert.equal(m.get("name").exists, true);
    });

    it("missing property returns Undefined Mot", () => {
      const m = mot("name = hello");
      assert.equal(m.get("nope").exists, false);
    });

    it("Undefined Mot propagates through get()", () => {
      const m = mot("name = hello");
      assert.equal(m.get("nope", "deep", "path").exists, false);
    });

    it("has() returns true for existing path", () => {
      const m = mot("server { port = 3000 }");
      assert.equal(m.has("server", "port"), true);
    });

    it("has() returns false for missing path", () => {
      const m = mot("server { port = 3000 }");
      assert.equal(m.has("server", "host"), false);
    });
  });

  describe("valueType", () => {
    it("string", () => {
      assert.equal(mot("x = hello").get("x").valueType(), "string");
    });

    it("number", () => {
      assert.equal(mot("x = 42").get("x").valueType(), "number");
    });

    it("boolean", () => {
      assert.equal(mot("x = @true").get("x").valueType(), "boolean");
    });

    it("date", () => {
      assert.equal(mot("x = @2024-01-15").get("x").valueType(), "date");
    });

    it("array", () => {
      assert.equal(mot("x = [1, 2]").get("x").valueType(), "array");
    });

    it("undefined for flag (no value)", () => {
      assert.equal(mot("x { }").get("x").valueType(), undefined);
    });

    it("undefined for Undefined Mot", () => {
      assert.equal(mot("").get("nope").valueType(), undefined);
    });
  });

  describe("typed accessors", () => {
    it("text returns string value", () => {
      assert.equal(mot("x = hello").get("x").text(), "hello");
    });

    it("text returns undefined for number", () => {
      assert.equal(mot("x = 42").get("x").text(), undefined);
    });

    it("numeric returns numeric value", () => {
      assert.equal(mot("x = 8080").get("x").numeric(), 8080);
    });

    it("numeric returns undefined for string", () => {
      assert.equal(mot("x = hello").get("x").numeric(), undefined);
    });

    it("boolean returns boolean value", () => {
      assert.equal(mot("x = @true").get("x").boolean(), true);
      assert.equal(mot("x = @false").get("x").boolean(), false);
    });

    it("date returns Date value", () => {
      const d = mot("x = @2024-01-15").get("x").date();
      assert.ok(d instanceof Date);
    });

    it("all accessors return undefined on Undefined Mot", () => {
      const u = mot("").get("nope");
      assert.equal(u.text(), undefined);
      assert.equal(u.numeric(), undefined);
      assert.equal(u.boolean(), undefined);
      assert.equal(u.date(), undefined);
      assert.equal(u.values(), undefined);
      assert.equal(u.texts(), undefined);
      assert.equal(u.numerics(), undefined);
      assert.equal(u.booleans(), undefined);
      assert.equal(u.dates(), undefined);
    });
  });

  describe("navigation", () => {
    it("get() walks nested properties", () => {
      const m = mot("server { host = localhost\n port = 3000 }");
      assert.equal(m.get("server", "host").text(), "localhost");
      assert.equal(m.get("server", "port").numeric(), 3000);
    });

    it("get() with single arg", () => {
      assert.equal(mot("name = hello").get("name").text(), "hello");
    });

    it("multi-arg get() equivalent to chained get()", () => {
      const m = mot("a { b { c = deep } }");
      assert.equal(m.get("a", "b", "c").text(), "deep");
      assert.equal(m.get("a").get("b").get("c").text(), "deep");
    });

    it("get() with zero args returns self", () => {
      const m = mot("x = 1");
      assert.equal(m.get().exists, true);
      assert.ok([...m.get().keys].includes("x"));
    });

    it("get() with numeric index navigates array elements", () => {
      const m = mot("items = [a, b, c]");
      assert.equal(m.get("items", 0).text(), "a");
      assert.equal(m.get("items", 1).text(), "b");
      assert.equal(m.get("items", 2).text(), "c");
    });

    it("get() with numeric index out of bounds returns Undefined Mot", () => {
      const m = mot("items = [a, b]");
      assert.equal(m.get("items", 5).exists, false);
    });

    it("get() with numeric index on non-array returns Undefined Mot", () => {
      const m = mot("x = hello");
      assert.equal(m.get("x", 0).exists, false);
    });

    it("get() with non-integer numeric index returns Undefined Mot", () => {
      const m = mot("items = [a, b, c]");
      assert.equal(m.get("items", 1.5).exists, false);
      assert.equal(m.get("items", NaN).exists, false);
      assert.equal(m.get("items", Infinity).exists, false);
    });

    it("get() mixes string and numeric segments", () => {
      const m = mot("items = [one { x = 1 }, two { x = 2 }]");
      assert.equal(m.get("items", 0, "x").numeric(), 1);
      assert.equal(m.get("items", 1, "x").numeric(), 2);
    });
  });

  describe("pathed accessors", () => {
    it("text() with path navigates then accesses", () => {
      const m = mot("server { host = localhost }");
      assert.equal(m.text("server", "host"), "localhost");
    });

    it("numeric() with path", () => {
      const m = mot("server { port = 3000 }");
      assert.equal(m.numeric("server", "port"), 3000);
    });

    it("boolean() with path", () => {
      const m = mot("server { ssl = @true }");
      assert.equal(m.boolean("server", "ssl"), true);
    });

    it("valueType() with path", () => {
      const m = mot("server { port = 3000 }");
      assert.equal(m.valueType("server", "port"), "number");
    });

    it("pathed accessor on missing path returns undefined", () => {
      const m = mot("x = 1");
      assert.equal(m.text("nope", "deep"), undefined);
    });

    it("pathed accessor with numeric index", () => {
      const m = mot("items = [hello, world]");
      assert.equal(m.text("items", 0), "hello");
      assert.equal(m.text("items", 1), "world");
    });
  });

  describe("arrays", () => {
    it("values returns Mot array", () => {
      const m = mot("tags = [a, b, c]");
      const vals = m.get("tags").values();
      assert.ok(vals);
      assert.equal(vals.length, 3);
      assert.equal(vals[0].text(), "a");
      assert.equal(vals[1].text(), "b");
      assert.equal(vals[2].text(), "c");
    });

    it("values returns undefined for non-array", () => {
      assert.equal(mot("x = hello").get("x").values(), undefined);
    });

    it("array elements with properties", () => {
      const m = mot("items = [one { x = 1 }]");
      const vals = m.get("items").values();
      assert.ok(vals);
      assert.equal(vals[0].text(), "one");
      assert.equal(vals[0].get("x").numeric(), 1);
    });

    it("texts convenience accessor", () => {
      const t = mot("colors = [red, green, blue]").get("colors").texts();
      assert.deepStrictEqual(t, ["red", "green", "blue"]);
    });

    it("texts returns undefined if mixed types", () => {
      const t = mot("mix = [hello, 42]").get("mix").texts();
      assert.equal(t, undefined);
    });

    it("numerics convenience accessor", () => {
      const n = mot("ports = [80, 443, 8080]").get("ports").numerics();
      assert.deepStrictEqual(n, [80, 443, 8080]);
    });

    it("booleans convenience accessor", () => {
      const b = mot("flags = [@true, @false]").get("flags").booleans();
      assert.deepStrictEqual(b, [true, false]);
    });

    it("dates convenience accessor", () => {
      const d = mot("x = [@2024-01-15, @2024-06-01]").get("x").dates();
      assert.ok(d);
      assert.equal(d!.length, 2);
      assert.ok(d![0] instanceof Date);
      assert.ok(d![1] instanceof Date);
    });

    it("dates returns undefined for non-date elements", () => {
      assert.equal(mot("x = [@2024-01-15, hello]").get("x").dates(), undefined);
    });

    it("texts works when elements have properties", () => {
      const m = mot('x = ["a" { p = 1 }, "b" { q = 2 }]');
      assert.deepStrictEqual(m.get("x").texts(), ["a", "b"]);
      const vals = m.get("x").values()!;
      assert.equal(vals[0].get("p").numeric(), 1);
      assert.equal(vals[1].get("q").numeric(), 2);
    });

    it("numerics works when elements have properties", () => {
      const m = mot("x = [10 { unit = ms }, 20 { unit = s }]");
      assert.deepStrictEqual(m.get("x").numerics(), [10, 20]);
    });

    it("texts returns undefined when any element is property-only", () => {
      const m = mot('x = ["a", { p = 1 }]');
      assert.equal(m.get("x").texts(), undefined);
    });

    it("property-only array elements have no typed value", () => {
      const m = mot("x = [{ name = alice }]");
      const vals = m.get("x").values()!;
      assert.equal(vals[0].text(), undefined);
      assert.equal(vals[0].valueType(), undefined);
      assert.equal(vals[0].get("name").text(), "alice");
    });

    it("reference elements resolve for convenience accessors", () => {
      const m = mot("target = hello\nlist = [$target, world]");
      assert.deepStrictEqual(m.get("list").texts(), ["hello", "world"]);
    });

    it("numerics returns undefined for mixed types", () => {
      assert.equal(mot("x = [1, hello]").get("x").numerics(), undefined);
    });

    it("booleans returns undefined for mixed types", () => {
      assert.equal(mot("x = [@true, 1]").get("x").booleans(), undefined);
    });

    it("empty array returns empty convenience arrays", () => {
      const m = mot("x = []");
      assert.deepStrictEqual(m.get("x").texts(), []);
      assert.deepStrictEqual(m.get("x").numerics(), []);
      assert.deepStrictEqual(m.get("x").booleans(), []);
      assert.deepStrictEqual(m.get("x").dates(), []);
    });

    it("nested arrays: outer values are arrays, not scalars", () => {
      const m = mot("x = [[1, 2], [3, 4]]");
      const outer = m.get("x").values()!;
      assert.equal(outer.length, 2);
      assert.equal(outer[0].valueType(), "array");
      assert.deepStrictEqual(outer[0].numerics(), [1, 2]);
      assert.deepStrictEqual(outer[1].numerics(), [3, 4]);
      // outer convenience accessors don't work (elements are arrays, not scalars)
      assert.equal(m.get("x").numerics(), undefined);
      assert.equal(m.get("x").texts(), undefined);
    });
  });

  describe("property enumeration", () => {
    it("keys iterates property names", () => {
      const m = mot("a = 1\nb = 2\nc = 3");
      const keys = [...m.keys];
      assert.ok(keys.includes("a"));
      assert.ok(keys.includes("b"));
      assert.ok(keys.includes("c"));
      assert.equal(keys.length, 3);
    });

    it("entries iterates [name, Mot] pairs", () => {
      const m = mot("x = 10\ny = 20");
      const entries = [...m.entries];
      assert.equal(entries.length, 2);
      for (const [key, val] of entries) {
        assert.ok(typeof key === "string");
        assert.ok(val.exists);
      }
    });

    it("keys is empty for Undefined Mot", () => {
      assert.deepStrictEqual([...mot("").get("nope").keys], []);
    });

    it("entries is empty for Undefined Mot", () => {
      assert.deepStrictEqual([...mot("").get("nope").entries], []);
    });
  });

  describe("references", () => {
    it("a copy with := carries the properties", () => {
      const m = mot("defaults { color = red }\ntheme := $defaults");
      assert.equal(m.get("theme", "color").text(), "red");
    });

    it("a value copy with = takes only the value", () => {
      const m = mot("a = 1 { x = 2 }\nb = $a");
      assert.equal(m.get("b").numeric(), 1);
      assert.equal(m.get("b", "x").exists, false);
    });

    it("a copy of a copy", () => {
      const m = mot("a { x = 1 }\nb := $a\nc := $b");
      assert.equal(m.get("c", "x").numeric(), 1);
    });

    it("a copy does not see later writes to its source", () => {
      const m = mot("a { x = 1 }\nb := $a\na.x = 2");
      assert.equal(m.get("a", "x").numeric(), 2);
      assert.equal(m.get("b", "x").numeric(), 1);
    });

    it("copies through a deep path", () => {
      const m = mot("config { db { host = localhost } }\ndbhost = $config.db.host");
      assert.equal(m.get("dbhost").text(), "localhost");
    });

    it("resolves relative ^ ref", () => {
      const m = mot("parent { x = 1\n inner { child = $^.x } }");
      assert.equal(m.get("parent", "inner", "child").numeric(), 1);
    });

    it("resolves $^^ (two ups)", () => {
      const m = mot("x = root_x\n a { b { ref = $^^.x } }");
      assert.equal(m.get("a", "b", "ref").text(), "root_x");
    });

    it("copies a reference written as an array element", () => {
      const m = mot("target = hello\nlist = [$target, world]");
      assert.deepStrictEqual(m.get("list").texts(), ["hello", "world"]);
    });

    it("copies a value that was itself made by a relative reference", () => {
      const m = mot("a { y = found\n b { c = $^.y } }\nalias = $a.b.c");
      assert.equal(m.get("alias").text(), "found");
    });

    it("an unresolved reference writes nothing", () => {
      const m = mot("a = $nonexistent");
      assert.equal(m.get("a").exists, false);
    });

    it("$^ alone names the enclosing node as it stands", () => {
      const m = mot("parent { x = 1\n inner { ref := $^ } }");
      assert.equal(m.get("parent", "inner", "ref", "x").numeric(), 1);
      assert.equal(m.get("parent", "inner", "ref", "inner").exists, true);
    });

    it("^ ref that climbs above the root writes nothing", () => {
      const m = mot("a = $^.x");
      assert.equal(m.get("a").exists, false);
    });

    it("references to each other both fail", () => {
      const m = mot("a = $b\nb = $a");
      assert.equal(m.get("a").exists, false);
      assert.equal(m.get("b").exists, false);
    });

    it("a reference to something written later fails", () => {
      const m = mot("ref = $target\ntarget = hello");
      assert.equal(m.get("ref").exists, false);
      assert.equal(m.get("target").text(), "hello");
    });

    it("a later parse copies from an earlier one", () => {
      const s = new MOTLYSession();
      s.parse("target { val = found }");
      s.parse("ref := $target");
      const m = s.finish().getMot();
      assert.equal(m.get("ref", "val").text(), "found");
    });

    it("an include brings in the properties", () => {
      const m = mot("base { host = h  port = 1 }\nconn { $base  port = 2 }");
      assert.equal(m.get("conn", "host").text(), "h");
      assert.equal(m.get("conn", "port").numeric(), 2);
    });

    it("a deleted property is not copied", () => {
      const m = mot("base { host = h  port = 1 }\n-base.port\nconn := $base");
      assert.equal(m.get("conn", "host").text(), "h");
      assert.equal(m.get("conn", "port").exists, false);
    });

    it("resolves backtick-quoted ^ property via relative ref", () => {
      const m = mot("a { `^` = 7\n b { y = $^.`^` } }");
      assert.equal(m.get("a", "b", "y").numeric(), 7);
    });
  });

  describe("env refs", () => {
    it("resolves @env from env map", () => {
      const m = mot("key = @env.MY_VAR", { MY_VAR: "custom" });
      assert.equal(m.get("key").text(), "custom");
    });

    it("missing env var has no value", () => {
      const m = mot("key = @env.NOPE", {});
      assert.equal(m.get("key").text(), undefined);
      assert.equal(m.get("key").valueType(), undefined);
    });

    it("no env map means no value", () => {
      const m = mot("key = @env.SOME_VAR");
      assert.equal(m.get("key").text(), undefined);
    });
  });

  describe("deletions", () => {
    it("deleted nodes do not appear", () => {
      const m = mot("a = 1\nb = 2\n-b");
      assert.equal(m.get("a").numeric(), 1);
      assert.equal(m.get("b").exists, false);
      assert.ok(![...m.keys].includes("b"));
    });
  });

  describe("flags", () => {
    it("flag node exists but has no value", () => {
      const m = mot("enabled { }");
      assert.equal(m.get("enabled").exists, true);
      assert.equal(m.get("enabled").valueType(), undefined);
      assert.equal(m.get("enabled").text(), undefined);
    });
  });

  describe("node with both value and properties", () => {
    it("value and properties both accessible", () => {
      const m = mot("item := hello { sub = world }");
      assert.equal(m.get("item").text(), "hello");
      assert.equal(m.get("item", "sub").text(), "world");
    });
  });

  describe("empty session", () => {
    it("empty session returns root Mot with no value and no properties", () => {
      const m = mot("");
      assert.equal(m.exists, true);
      assert.equal(m.valueType(), undefined);
      assert.deepStrictEqual([...m.keys], []);
    });
  });

  describe("session integration", () => {
    it("finish throws after dispose", () => {
      const s = new MOTLYSession();
      s.dispose();
      assert.throws(() => s.finish(), /disposed/);
    });
  });

  describe("factory", () => {
    class Counted extends MotValue<Counted> {
      reads = 0;
      label(): string | undefined {
        this.reads++;
        return this.text();
      }
    }
    const countedFactory: MotFactory<Counted> = {
      createMot: (value, properties) => new Counted(value, properties),
      undefinedMot: new Counted(undefined, new Map(), false),
    };
    const finish = (source: string) => {
      const s = new MOTLYSession();
      s.parse(source);
      return s.finish();
    };

    it("builds every node with the factory it is given", () => {
      const root: Counted = finish("a = x { b = y }").getMot({ factory: countedFactory });
      const a = root.get("a");
      assert.ok(root instanceof Counted);
      assert.ok(a instanceof Counted);
      assert.ok(a.get("b") instanceof Counted);
      assert.equal(a.label(), "x");
      assert.equal(a.reads, 1);
    });

    it("passes the environment to a factory-built view", () => {
      const root = finish("k = @env.K").getMot({ factory: countedFactory, env: { K: "v" } });
      const k = root.get("k");
      assert.ok(k instanceof Counted);
      assert.equal(k.label(), "v");
    });

    it("returns a plain Mot when it is given no factory", () => {
      const plain: Mot = finish("a = x").getMot();
      assert.equal(plain.get("a").text(), "x");
      assert.ok(!(plain instanceof Counted));
    });

    it("does not compile when asked for a type with no factory to build it", () => {
      const result = finish("a = x");
      // @ts-expect-error a custom Mot type needs a factory
      const untyped: Counted = result.getMot<Counted>();
      // @ts-expect-error a custom Mot type needs a factory, even with an env
      const withEnv: Counted = result.getMot<Counted>({ env: {} });
      assert.ok(!(untyped instanceof Counted));
      assert.ok(!(withEnv instanceof Counted));
    });
  });
});

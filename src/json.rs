use crate::tree::*;
use std::fmt::Write;

/// JSON formatting style.
#[derive(Clone, Copy)]
enum JsonStyle {
    /// Compact: no whitespace between tokens.
    Compact,
    /// Pretty: 2-space indented, one entry per line.
    Pretty,
}

struct JsonWriter {
    buf: String,
    style: JsonStyle,
    depth: usize,
    /// When true, dates are wrapped as `{"$date": "..."}` instead of plain strings.
    wire: bool,
}

impl JsonWriter {
    fn new(style: JsonStyle, wire: bool) -> Self {
        JsonWriter {
            buf: String::new(),
            style,
            depth: 0,
            wire,
        }
    }

    fn is_pretty(&self) -> bool {
        matches!(self.style, JsonStyle::Pretty)
    }

    fn newline(&mut self) {
        if self.is_pretty() {
            self.buf.push('\n');
            for _ in 0..self.depth {
                self.buf.push_str("  ");
            }
        }
    }

    fn space(&mut self) {
        if self.is_pretty() {
            self.buf.push(' ');
        }
    }

    fn write_data_node(&mut self, node: &MOTLYNode) {
        self.buf.push('{');
        self.depth += 1;

        let mut first = true;

        if node.deleted {
            self.entry_sep(&mut first);
            self.write_key("deleted");
            self.buf.push_str("true");
        }

        if let Some(ref eq) = node.eq {
            self.entry_sep(&mut first);
            self.write_key("eq");
            self.write_eq(eq);
        }

        if let Some(ref props) = node.properties {
            self.entry_sep(&mut first);
            self.write_key("properties");
            self.write_properties(props);
        }

        if self.wire {
            if let Some(ref loc) = node.location {
                self.entry_sep(&mut first);
                self.write_key("location");
                write!(
                    &mut self.buf,
                    "{{\"parseId\":{},\"begin\":{{\"line\":{},\"column\":{},\"offset\":{}}},\"end\":{{\"line\":{},\"column\":{},\"offset\":{}}}}}",
                    loc.parse_id, loc.begin.line, loc.begin.column, loc.begin.offset,
                    loc.end.line, loc.end.column, loc.end.offset
                ).unwrap();
            }
        }

        self.depth -= 1;
        self.newline();
        self.buf.push('}');
    }

    fn write_eq(&mut self, eq: &EqValue) {
        match eq {
            EqValue::Scalar(scalar) => self.write_scalar(scalar),
            EqValue::Array(arr) => self.write_array(arr),
            EqValue::EnvRef(name) => {
                self.buf.push('{');
                self.depth += 1;
                let mut first = true;
                self.entry_sep(&mut first);
                self.write_key("env");
                self.write_string_value(name);
                self.depth -= 1;
                self.newline();
                self.buf.push('}');
            }
        }
    }

    fn write_scalar(&mut self, scalar: &Scalar) {
        match scalar {
            Scalar::String(s) => self.write_string_value(s),
            Scalar::Number(n) => self.write_number(*n),
            Scalar::Boolean(b) => self.buf.push_str(if *b { "true" } else { "false" }),
            Scalar::Date(d) => {
                if self.wire {
                    self.buf.push_str("{\"$date\":");
                    self.write_string_value(d);
                    self.buf.push('}');
                } else {
                    self.write_string_value(d);
                }
            }
        }
    }

    fn write_number(&mut self, n: f64) {
        // Format integers without decimal point.
        // Guard: must be finite, integral, and within the range where f64
        // can represent every integer exactly (2^53).
        if !n.is_finite() {
            // As JSON.stringify writes them: JSON has no infinities or NaN.
            self.buf.push_str("null");
        } else if n.fract() == 0.0 && n.abs() < (1u64 << 53) as f64 {
            write!(&mut self.buf, "{}", n as i64).unwrap();
        } else {
            write!(&mut self.buf, "{}", n).unwrap();
        }
    }

    fn write_array(&mut self, arr: &[MOTLYNode]) {
        self.buf.push('[');
        self.depth += 1;

        for (i, item) in arr.iter().enumerate() {
            if i > 0 {
                self.buf.push(',');
            }
            self.newline();
            self.write_data_node(item);
        }

        self.depth -= 1;
        if !arr.is_empty() {
            self.newline();
        }
        self.buf.push(']');
    }

    fn write_properties(&mut self, props: &std::collections::BTreeMap<String, MOTLYNode>) {
        self.buf.push('{');
        self.depth += 1;

        let mut first = true;
        for (key, value) in props {
            self.entry_sep(&mut first);
            self.write_key(key);
            self.write_data_node(value);
        }

        self.depth -= 1;
        self.newline();
        self.buf.push('}');
    }

    fn entry_sep(&mut self, first: &mut bool) {
        if *first {
            *first = false;
        } else {
            self.buf.push(',');
        }
        self.newline();
    }

    fn write_key(&mut self, key: &str) {
        self.write_string_value(key);
        self.buf.push(':');
        self.space();
    }

    fn write_string_value(&mut self, s: &str) {
        self.buf.push('"');
        for ch in s.chars() {
            match ch {
                '"' => self.buf.push_str("\\\""),
                '\\' => self.buf.push_str("\\\\"),
                '\n' => self.buf.push_str("\\n"),
                '\r' => self.buf.push_str("\\r"),
                '\t' => self.buf.push_str("\\t"),
                '\u{0008}' => self.buf.push_str("\\b"),
                '\u{000C}' => self.buf.push_str("\\f"),
                c if c < '\u{0020}' => {
                    write!(&mut self.buf, "\\u{:04x}", c as u32).unwrap();
                }
                c => self.buf.push(c),
            }
        }
        self.buf.push('"');
    }
}

/// Serialize a MOTLYNode to a compact JSON string (no whitespace).
///
/// A date is written as a plain string, a number that is not finite as `null`, and
/// locations are left out, so `from_json::from_json` reads the result back as the
/// same tree only when it holds none of those.
pub fn to_json(node: &MOTLYNode) -> String {
    let mut w = JsonWriter::new(JsonStyle::Compact, false);
    w.write_data_node(node);
    w.buf
}

/// Serialize a MOTLYNode to a pretty-printed JSON string (2-space indent), with the
/// same content as `to_json`.
pub fn to_json_pretty(node: &MOTLYNode) -> String {
    let mut w = JsonWriter::new(JsonStyle::Pretty, false);
    w.write_data_node(node);
    w.buf
}

/// Serialize a MOTLYNode to wire format: JSON in which a date is
/// `{"$date": "2024-01-15"}`, so that a reader can tell it from a string, and
/// in which locations are kept. The shared fixtures write their expected
/// trees this way.
///
/// A number that is not finite is written as `null`. `from_json::from_wire` reads
/// the result back as the same tree unless it holds such a number, which comes
/// back as no value.
pub fn to_wire(node: &MOTLYNode) -> String {
    let mut w = JsonWriter::new(JsonStyle::Compact, true);
    w.write_data_node(node);
    w.buf
}

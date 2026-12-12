//! Intermediate representation produced by the parser.
//! Mirrors the TypeScript `Statement` types.

use crate::error::Position;
use crate::parser::is_bare_char;
use std::fmt::{self, Write};

/// A source span (begin..end) within a single parse() call.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Span {
    pub begin: Position,
    pub end: Position,
}

/// A literal scalar value.
#[derive(Debug, Clone, PartialEq)]
pub enum ScalarValue {
    String(String),
    Number(f64),
    Boolean(bool),
    /// ISO 8601 date string
    Date(String),
    /// `@none` — clears the value slot
    None,
    /// `@env.IDENTIFIER` — environment variable reference
    Env { name: String },
}

/// A segment in a reference path: either a named property or an array index.
#[derive(Debug, Clone, PartialEq)]
pub enum RefPathSegment {
    Name(String),
    /// The digits as written. An index too large for any array is legal and never
    /// resolves.
    Index(String),
}

/// `$path`, `$^`, `$^^.path`: the node a statement copies from.
#[derive(Debug, Clone, PartialEq)]
pub struct Reference {
    /// The number of `^` characters.
    pub ups: usize,
    /// Dotted names, each with an optional array index after it.
    pub path: Vec<RefPathSegment>,
}

/// The reference as it could be written in a document: a name that is not a bare
/// identifier is in backticks, with the escapes a backtick name reads back.
impl fmt::Display for Reference {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("$")?;
        for _ in 0..self.ups {
            f.write_str("^")?;
        }
        for (i, segment) in self.path.iter().enumerate() {
            match segment {
                RefPathSegment::Name(name) => {
                    if i > 0 || self.ups > 0 {
                        f.write_str(".")?;
                    }
                    write_name(f, name)?;
                }
                RefPathSegment::Index(digits) => write!(f, "[{}]", digits)?,
            }
        }
        Ok(())
    }
}

fn write_name(f: &mut fmt::Formatter<'_>, name: &str) -> fmt::Result {
    if !name.is_empty() && name.chars().all(is_bare_char) {
        return f.write_str(name);
    }
    f.write_str("`")?;
    for ch in name.chars() {
        match ch {
            '`' => f.write_str("\\`")?,
            '\\' => f.write_str("\\\\")?,
            '\n' => f.write_str("\\n")?,
            '\r' => f.write_str("\\r")?,
            '\t' => f.write_str("\\t")?,
            '\u{0008}' => f.write_str("\\b")?,
            '\u{000C}' => f.write_str("\\f")?,
            ch if ch < '\u{0020}' => write!(f, "\\u{:04x}", ch as u32)?,
            ch => f.write_char(ch)?,
        }
    }
    f.write_str("`")
}

/// A value that can be assigned with `=` or `:=`, or written as an array element.
#[derive(Debug, Clone, PartialEq)]
pub enum TagValue {
    Scalar(ScalarValue),
    Reference(Reference),
    Array(Vec<ArrayElement>),
}

/// An element in an array literal.
#[derive(Debug, Clone, PartialEq)]
pub struct ArrayElement {
    pub value: Option<TagValue>,
    pub properties: Option<Vec<Statement>>,
    pub span: Span,
}

/// A parsed statement (the IR between the parser and interpreter).
#[derive(Debug, Clone, PartialEq)]
pub enum Statement {
    /// `name = value` — set eq, preserve existing properties.
    /// `name = value { props }` — set eq, merge properties.
    SetEq {
        path: Vec<String>,
        value: TagValue,
        /// If present, merge these property statements into existing properties.
        properties: Option<Vec<Statement>>,
        span: Span,
    },
    /// `name := value` — replace the node with one holding just the value.
    /// `name := value { props }` — the same, then the block merges onto it.
    /// `name := $ref` — replace the node with a copy of the referenced node.
    AssignBoth {
        path: Vec<String>,
        value: TagValue,
        /// If present, a block that merges onto the new node.
        properties: Option<Vec<Statement>>,
        span: Span,
    },
    /// `name: { properties }` — preserve existing value, replace properties.
    ReplaceProperties {
        path: Vec<String>,
        properties: Vec<Statement>,
        span: Span,
    },
    /// `name { properties }` (merge semantics)
    UpdateProperties {
        path: Vec<String>,
        properties: Vec<Statement>,
        span: Span,
    },
    /// `name` or `-name`
    Define {
        path: Vec<String>,
        deleted: bool,
        span: Span,
    },
    /// `-...`
    ClearAll { span: Span },
    /// `$ref` — an include: merge the referenced node's properties into the block's
    /// node.
    Include { reference: Reference, span: Span },
}

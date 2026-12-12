//! MOTLY in Rust: the parser, the interpreter and the tree they build.
//!
//! The engine passes the same fixtures as the TypeScript implementation and is
//! checked against it. The API in this crate is a prototype and will change.

pub mod ast;
pub mod error;
pub mod from_json;
pub mod interpreter;
pub mod json;
pub mod parser;
pub mod tree;
pub mod validate;

use error::MOTLYError;
use tree::MOTLYNode;

pub use interpreter::{interpret, ExecContext, SessionOptions, DEFAULT_COPY_LIMIT};
pub use validate::{validate_schema, SchemaError};

// ── Core API ───────────────────────────────────────────────────────

/// The result of parsing MOTLY source.
pub struct MOTLYResult {
    pub value: MOTLYNode,
    pub errors: Vec<MOTLYError>,
}

/// Parse MOTLY source and execute it against the given value, with a copy limit of
/// its own. Returns the updated value and any errors.
pub fn parse_motly(input: &str, mut value: MOTLYNode, ctx: &ExecContext) -> MOTLYResult {
    match parser::parse(input, ctx.parse_id) {
        Ok(stmts) => {
            let errors = interpret([(ctx.parse_id, stmts.as_slice())], &mut value, &ctx.options);
            MOTLYResult { value, errors }
        }
        Err(err) => MOTLYResult {
            value,
            errors: vec![err],
        },
    }
}

#[cfg(test)]
mod tests;

use crate::ast::Reference;
use crate::tree::MAX_DEPTH;
use std::fmt;

/// A 0-based position in the source text.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Position {
    /// 0-based line number
    pub line: usize,
    /// 0-based column (character offset within the line)
    pub column: usize,
    /// 0-based absolute byte offset from the start of input
    pub offset: usize,
}

/// What kind of error a `MOTLYError` is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    SyntaxError,
    NestingTooDeep,
    UnresolvedReference,
    ReferenceHasNoValue,
    ReferenceHasNoProperties,
    RefNotAllowed,
    CopyLimitExceeded,
}

impl ErrorCode {
    /// The code as the TypeScript implementation and the shared fixtures spell it.
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::SyntaxError => "tag-parse-syntax-error",
            ErrorCode::NestingTooDeep => "nesting-too-deep",
            ErrorCode::UnresolvedReference => "unresolved-reference",
            ErrorCode::ReferenceHasNoValue => "reference-has-no-value",
            ErrorCode::ReferenceHasNoProperties => "reference-has-no-properties",
            ErrorCode::RefNotAllowed => "ref-not-allowed",
            ErrorCode::CopyLimitExceeded => "copy-limit-exceeded",
        }
    }
}

/// A parse or interpretation error with span information (begin..end).
#[derive(Debug, Clone, PartialEq)]
pub struct MOTLYError {
    pub code: ErrorCode,
    pub message: String,
    /// Which parse() call's text `begin` and `end` are in.
    pub parse_id: u32,
    /// Start of the offending region
    pub begin: Position,
    /// End of the offending region (exclusive)
    pub end: Position,
}

/// The message of every refusal for depth, whoever makes it.
pub(crate) fn nesting_too_deep_message() -> String {
    format!("Nesting deeper than {} levels", MAX_DEPTH)
}

impl MOTLYError {
    pub fn syntax_error(message: String, parse_id: u32, begin: Position, end: Position) -> Self {
        MOTLYError { code: ErrorCode::SyntaxError, message, parse_id, begin, end }
    }

    pub fn nesting_too_deep(parse_id: u32, begin: Position, end: Position) -> Self {
        MOTLYError {
            code: ErrorCode::NestingTooDeep,
            message: nesting_too_deep_message(),
            parse_id,
            begin,
            end,
        }
    }

    pub fn unresolved_reference(reference: &Reference, parse_id: u32, begin: Position, end: Position) -> Self {
        MOTLYError {
            code: ErrorCode::UnresolvedReference,
            message: format!("Reference \"{}\" could not be resolved", reference),
            parse_id,
            begin,
            end,
        }
    }

    pub fn reference_has_no_value(reference: &Reference, parse_id: u32, begin: Position, end: Position) -> Self {
        MOTLYError {
            code: ErrorCode::ReferenceHasNoValue,
            message: format!("\"{}\" has properties but no value; use := to copy it", reference),
            parse_id,
            begin,
            end,
        }
    }

    pub fn reference_has_no_properties(reference: &Reference, parse_id: u32, begin: Position, end: Position) -> Self {
        MOTLYError {
            code: ErrorCode::ReferenceHasNoProperties,
            message: format!("\"{}\" has a value but no properties; use = to copy its value", reference),
            parse_id,
            begin,
            end,
        }
    }

    pub fn ref_not_allowed(parse_id: u32, begin: Position, end: Position) -> Self {
        MOTLYError {
            code: ErrorCode::RefNotAllowed,
            message: "References are not allowed in this session".to_string(),
            parse_id,
            begin,
            end,
        }
    }

    pub fn copy_limit_exceeded(
        reference: &Reference,
        limit: usize,
        parse_id: u32,
        begin: Position,
        end: Position,
    ) -> Self {
        MOTLYError {
            code: ErrorCode::CopyLimitExceeded,
            message: format!("Copying \"{}\" would exceed this session's copy limit of {}", reference, limit),
            parse_id,
            begin,
            end,
        }
    }
}

impl fmt::Display for MOTLYError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.begin == self.end {
            write!(
                f,
                "{}:{}: {} ({})",
                self.begin.line,
                self.begin.column,
                self.message,
                self.code.as_str()
            )
        } else {
            write!(
                f,
                "{}:{}-{}:{}: {} ({})",
                self.begin.line,
                self.begin.column,
                self.end.line,
                self.end.column,
                self.message,
                self.code.as_str()
            )
        }
    }
}

impl std::error::Error for MOTLYError {}

use crate::ast::*;
use crate::error::{MOTLYError, Position};
use crate::tree::MAX_DEPTH;
use std::cell::Cell;

struct Parser<'a> {
    input: &'a str,
    pos: usize,
    /// Which parse this is; every error carries it.
    parse_id: u32,
    /// How many `{ }` blocks and `[ ]` arrays enclose `pos`.
    depth: usize,
    /// The last position reported, so the next one only scans the text in between.
    cursor: Cell<Cursor>,
}

#[derive(Clone, Copy)]
struct Cursor {
    offset: usize,
    line: usize,
    /// Byte offset of the start of `line`.
    line_start: usize,
    column: usize,
}

/// Parse a MOTLY input string into a list of statements. A syntax error carries
/// `parse_id`.
pub fn parse(input: &str, parse_id: u32) -> Result<Vec<Statement>, MOTLYError> {
    let mut parser = Parser::new(input, parse_id);
    let mut statements = Vec::new();

    parser.skip_ws_and_commas();
    while parser.pos < parser.input.len() {
        let stmt = parser.parse_statement()?;
        statements.push(stmt);
        parser.skip_ws_and_commas();
    }

    Ok(statements)
}

impl<'a> Parser<'a> {
    fn new(input: &'a str, parse_id: u32) -> Self {
        Parser {
            input,
            pos: 0,
            parse_id,
            depth: 0,
            cursor: Cell::new(Cursor { offset: 0, line: 0, line_start: 0, column: 0 }),
        }
    }

    // ── Helpers ──────────────────────────────────────────────────────

    fn remaining(&self) -> &'a str {
        &self.input[self.pos..]
    }

    fn peek_char(&self) -> Option<char> {
        self.remaining().chars().next()
    }

    fn advance(&mut self, n: usize) {
        self.pos += n;
    }

    fn starts_with(&self, s: &str) -> bool {
        self.remaining().starts_with(s)
    }

    fn eat_char(&mut self, ch: char) -> bool {
        if self.peek_char() == Some(ch) {
            self.advance(ch.len_utf8());
            true
        } else {
            false
        }
    }

    /// Consume `ch`, or report `form`, which says how the thing being read is written.
    fn expect_form(&mut self, ch: char, form: &str) -> Result<(), MOTLYError> {
        if self.eat_char(ch) {
            Ok(())
        } else {
            Err(self.error_point(form.to_string()))
        }
    }

    fn expect_char(&mut self, ch: char) -> Result<(), MOTLYError> {
        if self.eat_char(ch) {
            Ok(())
        } else {
            Err(self.error_point(format!("Expected '{}'", ch)))
        }
    }

    /// Current position in the source.
    ///
    /// Scans only the text between the last reported position and this one. Stepping
    /// back to an earlier line rescans that line up to `pos`; the parser only steps back
    /// within a token, so the total work stays proportional to the input.
    fn position(&self) -> Position {
        let mut c = self.cursor.get();
        let pos = self.pos;
        if pos >= c.offset {
            let skipped = &self.input[c.offset..pos];
            match skipped.rfind('\n') {
                Some(i) => {
                    c.line += count_newlines(skipped);
                    c.line_start = c.offset + i + 1;
                    c.column = self.input[c.line_start..pos].chars().count();
                }
                None => c.column += skipped.chars().count(),
            }
        } else if pos >= c.line_start {
            c.column -= self.input[pos..c.offset].chars().count();
        } else {
            c.line -= count_newlines(&self.input[pos..c.line_start]);
            c.line_start = self.input[..pos].rfind('\n').map_or(0, |i| i + 1);
            c.column = self.input[c.line_start..pos].chars().count();
        }
        c.offset = pos;
        self.cursor.set(c);
        Position {
            line: c.line,
            column: c.column,
            offset: pos,
        }
    }

    /// Consume an opening `{` or `[`, refusing one that nests deeper than `MAX_DEPTH`.
    fn open_bracket(&mut self, bracket: char) -> Result<(), MOTLYError> {
        let begin = self.position();
        self.expect_char(bracket)?;
        if self.depth == MAX_DEPTH {
            return Err(MOTLYError::nesting_too_deep(self.parse_id, begin, self.position()));
        }
        self.depth += 1;
        Ok(())
    }

    /// Create an error at a single point (current position).
    fn error_point(&self, message: String) -> MOTLYError {
        let pos = self.position();
        MOTLYError::syntax_error(message, self.parse_id, pos, pos)
    }

    /// Create an error spanning from `begin` to the current position.
    fn error_span(&self, message: String, begin: Position) -> MOTLYError {
        MOTLYError::syntax_error(message, self.parse_id, begin, self.position())
    }

    // ── Whitespace & Comments ───────────────────────────────────────

    fn skip_ws(&mut self) {
        loop {
            while let Some(ch) = self.peek_char() {
                if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
                    self.advance(ch.len_utf8());
                } else {
                    break;
                }
            }
            if self.peek_char() == Some('#') {
                while let Some(ch) = self.peek_char() {
                    if ch == '\r' || ch == '\n' {
                        break;
                    }
                    self.advance(ch.len_utf8());
                }
            } else {
                break;
            }
        }
    }

    /// Like `skip_ws`, but also eats commas. Used in statement-list
    /// contexts (top-level document and properties blocks) so commas
    /// can serve as optional separators between statements.
    fn skip_ws_and_commas(&mut self) {
        self.skip_ws();
        while self.peek_char() == Some(',') {
            self.advance(1);
            self.skip_ws();
        }
    }

    /// Skip a run of ASCII digits; false if there was none.
    fn skip_digits(&mut self) -> bool {
        let start = self.pos;
        while self.peek_char().is_some_and(|ch| ch.is_ascii_digit()) {
            self.advance(1);
        }
        self.pos > start
    }

    // ── Statement Dispatch ──────────────────────────────────────────

    // Nesting recurses through these functions, so each keeps its frame small: the
    // work of each kind of statement lives in its own function.
    fn parse_statement(&mut self) -> Result<Statement, MOTLYError> {
        let begin = self.position();

        // -... (clearAll)
        if self.starts_with("-...") {
            self.advance(4);
            return Ok(Statement::ClearAll {
                span: Span { begin, end: self.position() },
            });
        }

        // $ref (include)
        if self.peek_char() == Some('$') {
            // A `$` starts a word: one that runs on from a bare character is a mistake.
            if self.input[..self.pos].chars().next_back().is_some_and(is_bare_char) {
                return Err(self.error_point(DOLLAR_INSIDE_WORD.to_string()));
            }
            return self.parse_include(begin);
        }

        // -name (define deleted)
        if self.peek_char() == Some('-') {
            self.advance(1);
            let path = self.parse_prop_name()?;
            return Ok(Statement::Define {
                path,
                deleted: true,
                span: Span { begin, end: self.position() },
            });
        }

        if let Some(first) = self.peek_char() {
            if first == '}' || first == ']' {
                let opener = if first == '}' { '{' } else { '[' };
                return Err(self.error_point(format!("'{}' has no '{}' before it to close", first, opener)));
            }
            if first != '`' && !is_bare_char(first) {
                return Err(self.error_point(format!(
                    "'{}' cannot start a name; put a name that has other characters in backticks",
                    first
                )));
            }
        }
        let path = self.parse_prop_name()?;
        let path_end = self.position();
        self.skip_ws();

        // Check := FIRST (before : alone)
        if self.starts_with(":=") {
            self.advance(2);
            return self.parse_assign_both(path, begin);
        }

        match self.peek_char() {
            Some('=') => self.parse_set_eq(path, begin),
            Some(':') => {
                self.advance(1);
                self.skip_ws();
                self.parse_replace_properties(path, begin)
            }
            Some('{') => self.parse_update_properties(path, begin),
            _ => Ok(Statement::Define {
                path,
                deleted: false,
                span: Span { begin, end: path_end },
            }),
        }
    }

    /// A reference is read from, never written to: a `=`, `:` or `{` after an
    /// include is refused here, where the message can say so.
    fn parse_include(&mut self, begin: Position) -> Result<Statement, MOTLYError> {
        let reference = self.parse_reference()?;
        let end = self.position();
        self.skip_ws();
        if let Some('=' | ':' | '{') = self.peek_char() {
            return Err(self.error_point(NOTHING_FOLLOWS_AN_INCLUDE.to_string()));
        }
        Ok(Statement::Include {
            reference,
            span: Span { begin, end },
        })
    }

    /// After `:=`.
    fn parse_assign_both(&mut self, path: Vec<String>, begin: Position) -> Result<Statement, MOTLYError> {
        self.skip_ws();
        let value = self.parse_eq_value()?;
        let (properties, end) = self.parse_optional_block()?;
        Ok(Statement::AssignBoth {
            path,
            value,
            properties,
            span: Span { begin, end },
        })
    }

    /// At `=`.
    fn parse_set_eq(&mut self, path: Vec<String>, begin: Position) -> Result<Statement, MOTLYError> {
        self.advance(1);
        self.skip_ws();

        // `= {` without a value is a parse error
        if self.peek_char() == Some('{') {
            return Err(self.error_point(
                "Expected a value after '='; use ':' for property-only replacement".to_string(),
            ));
        }

        let value = self.parse_eq_value()?;
        // Optionally followed by `{ statements }` (MERGE semantics)
        let (properties, end) = self.parse_optional_block()?;
        Ok(Statement::SetEq {
            path,
            value,
            properties,
            span: Span { begin, end },
        })
    }

    /// After `:`.
    fn parse_replace_properties(&mut self, path: Vec<String>, begin: Position) -> Result<Statement, MOTLYError> {
        let properties = self.parse_properties_block()?;
        Ok(Statement::ReplaceProperties {
            path,
            properties,
            span: Span { begin, end: self.position() },
        })
    }

    /// At `{`.
    fn parse_update_properties(&mut self, path: Vec<String>, begin: Position) -> Result<Statement, MOTLYError> {
        let properties = self.parse_properties_block()?;
        Ok(Statement::UpdateProperties {
            path,
            properties,
            span: Span { begin, end: self.position() },
        })
    }

    /// A `{ properties }` block after a value, if there is one, and where the
    /// statement or element ends: after the block, or else after the value, not
    /// after the whitespace that was skipped looking for a block.
    fn parse_optional_block(&mut self) -> Result<(Option<Vec<Statement>>, Position), MOTLYError> {
        let value_end = self.position();
        self.skip_ws();
        if self.peek_char() == Some('{') {
            let block = self.parse_properties_block()?;
            Ok((Some(block), self.position()))
        } else {
            Ok((None, value_end))
        }
    }

    // ── Property Name (dotted path) ─────────────────────────────────

    fn parse_prop_name(&mut self) -> Result<Vec<String>, MOTLYError> {
        let first = self.parse_identifier()?;
        let mut path = vec![first];
        while self.peek_char() == Some('.') {
            self.advance(1);
            let next = self.parse_identifier()?;
            path.push(next);
        }
        Ok(path)
    }

    fn parse_identifier(&mut self) -> Result<String, MOTLYError> {
        if self.peek_char() == Some('`') {
            self.parse_escaped("`", "A name in backticks must end on the line it starts on. Close it with `.")
        } else {
            self.parse_bare_string()
        }
    }

    // ── Values ──────────────────────────────────────────────────────

    /// Parse a value: a scalar or an array.
    fn parse_eq_value(&mut self) -> Result<TagValue, MOTLYError> {
        if self.peek_char() == Some('[') {
            self.parse_array().map(TagValue::Array)
        } else {
            self.parse_scalar_value()
        }
    }

    fn parse_scalar_value(&mut self) -> Result<TagValue, MOTLYError> {
        if self.starts_with("<<<") {
            return self.parse_heredoc().map(string_value);
        }

        match self.peek_char() {
            Some('@') => self.parse_at_value().map(TagValue::Scalar),
            Some('$') => self.parse_reference().map(TagValue::Reference),
            Some('"') if self.starts_with("\"\"\"") => self
                .parse_escaped("\"\"\"", "Unterminated triple-quoted string")
                .map(string_value),
            Some('"') => self.parse_escaped("\"", "A string in double quotes must end on the line it starts on. Close it with \", or use \"\"\" for text that spans lines.").map(string_value),
            Some('\'') if self.starts_with("'''") => self
                .parse_raw("'''", "Unterminated triple-single-quoted string")
                .map(string_value),
            Some('\'') => self.parse_raw("'", "A string in single quotes must end on the line it starts on. Close it with ', or use ''' for text that spans lines.").map(string_value),
            Some(ch) if ch == '-' || ch.is_ascii_digit() || ch == '.' => {
                self.parse_number_or_string()
            }
            Some(ch) if is_bare_char(ch) => self.parse_bare_string().map(string_value),
            _ => Err(self.error_point("Expected a value".to_string())),
        }
    }

    /// Parse `@true`, `@false`, `@none`, `@env.IDENTIFIER`, or `@date`
    fn parse_at_value(&mut self) -> Result<ScalarValue, MOTLYError> {
        let begin = self.position();
        self.expect_char('@')?;
        if self.starts_with("true") && !self.is_bare_char_at(4) {
            self.advance(4);
            return Ok(ScalarValue::Boolean(true));
        }
        if self.starts_with("false") && !self.is_bare_char_at(5) {
            self.advance(5);
            return Ok(ScalarValue::Boolean(false));
        }
        if self.starts_with("none") && !self.is_bare_char_at(4) {
            self.advance(4);
            return Ok(ScalarValue::None);
        }
        if self.starts_with("env.") {
            self.advance(4);
            let name = self.parse_identifier()?;
            return Ok(ScalarValue::Env { name });
        }
        // Must start with a digit to be a date
        match self.peek_char() {
            Some(ch) if ch.is_ascii_digit() => self.parse_date(begin),
            _ => {
                // Consume the bad token for a better span
                let token_start = self.pos;
                while let Some(ch) = self.peek_char() {
                    if is_bare_char(ch) {
                        self.advance(ch.len_utf8());
                    } else {
                        break;
                    }
                }
                let token = &self.input[token_start..self.pos];
                Err(self.error_span(
                    format!(
                        "Illegal constant @{}; expected @true, @false, @none, @env.NAME, or @date",
                        token
                    ),
                    begin,
                ))
            }
        }
    }

    fn is_bare_char_at(&self, offset: usize) -> bool {
        self.input[self.pos..]
            .chars()
            .nth(offset)
            .is_some_and(is_bare_char)
    }

    fn parse_date(&mut self, begin: Position) -> Result<ScalarValue, MOTLYError> {
        let start = self.pos;
        // YYYY-MM-DD
        let year = self.consume_digits(4, begin, DATE_FORM)?;
        self.expect_form('-', DATE_FORM)?;
        let month = self.consume_digits(2, begin, DATE_FORM)?;
        self.expect_form('-', DATE_FORM)?;
        let day = self.consume_digits(2, begin, DATE_FORM)?;
        let (mut hour, mut minute, mut second) = (0, 0, 0);
        let (mut zone_hour, mut zone_minute) = (0, 0);

        // Optional time part: T HH:MM
        if self.peek_char() == Some('T') {
            self.advance(1);
            hour = self.consume_digits(2, begin, TIME_FORM)?;
            self.expect_form(':', TIME_FORM)?;
            minute = self.consume_digits(2, begin, TIME_FORM)?;

            // Optional :SS
            if self.peek_char() == Some(':') {
                self.advance(1);
                second = self.consume_digits(2, begin, TIME_FORM)?;

                // Optional .fractional
                if self.peek_char() == Some('.') {
                    self.advance(1);
                    if !self.skip_digits() {
                        return Err(self.error_span(TIME_FORM.to_string(), begin));
                    }
                }
            }

            // Optional timezone: Z or +/-HH:MM or +/-HHMM
            match self.peek_char() {
                Some('Z') => {
                    self.advance(1);
                }
                Some('+') | Some('-') => {
                    self.advance(1);
                    zone_hour = self.consume_digits(2, begin, TIME_FORM)?;
                    if self.peek_char() == Some(':') {
                        self.advance(1);
                    }
                    zone_minute = self.consume_digits(2, begin, TIME_FORM)?;
                }
                _ => {}
            }
        }

        let date_str = &self.input[start..self.pos];
        let real = (1..=12).contains(&month)
            && (1..=days_in_month(year, month)).contains(&day)
            && hour <= 23
            && minute <= 59
            && second <= 59
            && zone_hour <= 23
            && zone_minute <= 59;
        if !real {
            return Err(self.error_span(format!("@{} is not a real date", date_str), begin));
        }
        if self.is_bare_char_at(0) {
            return Err(self.error_span("A date cannot run straight into a letter, digit or underscore; put a space after it".to_string(), begin));
        }
        Ok(ScalarValue::Date(date_str.to_string()))
    }

    /// Consume exactly `count` ASCII digits and return their value; `form` is the
    /// error if they are not there.
    fn consume_digits(&mut self, count: usize, begin: Position, form: &str) -> Result<u32, MOTLYError> {
        let mut value = 0;
        for _ in 0..count {
            match self.peek_char() {
                Some(ch) if ch.is_ascii_digit() => {
                    self.advance(1);
                    value = value * 10 + (ch as u32 - '0' as u32);
                }
                _ => return Err(self.error_span(form.to_string(), begin)),
            }
        }
        Ok(value)
    }

    // ── Numbers ─────────────────────────────────────────────────────

    /// Consume an `[eE][+-]?digits` exponent if one is next. An `e` with no digits
    /// after it is left alone: it is then a letter that follows the digits.
    fn parse_optional_exponent(&mut self) {
        let mark = self.pos;
        if let Some('e' | 'E') = self.peek_char() {
            self.advance(1);
            if let Some('+' | '-') = self.peek_char() {
                self.advance(1);
            }
            if !self.skip_digits() {
                self.pos = mark;
            }
        }
    }

    fn parse_number_or_string(&mut self) -> Result<TagValue, MOTLYError> {
        let start = self.pos;
        let begin = self.position();

        let has_minus = self.eat_char('-');
        let mut has_digits = self.skip_digits();
        if self.peek_char() == Some('.') {
            self.advance(1);
            if self.skip_digits() {
                has_digits = true;
            } else {
                // A dot with no digits after it is not part of the number.
                self.pos -= 1;
            }
        }
        if has_digits {
            self.parse_optional_exponent();
        }

        // Digits that run into a letter are a bare string, which cannot start with a
        // minus sign. With no digits at all there is no value here, and reading a
        // bare string is what reports that.
        if !has_digits || self.peek_char().is_some_and(is_bare_char) {
            self.pos = start;
            if has_minus || !self.peek_char().is_some_and(|ch| ch.is_ascii_digit()) {
                return Err(self.error_point("Expected a value".to_string()));
            }
            return self.parse_bare_string().map(string_value);
        }
        if self.peek_char() == Some('.') {
            return Err(self.error_point("A number cannot end with '.'".to_string()));
        }

        let text = &self.input[start..self.pos];
        let n: f64 = text
            .parse()
            .map_err(|_| self.error_span(format!("Invalid number: {}", text), begin))?;

        Ok(TagValue::Scalar(ScalarValue::Number(n)))
    }

    // ── Strings ─────────────────────────────────────────────────────

    fn parse_bare_string(&mut self) -> Result<String, MOTLYError> {
        let start = self.pos;
        while let Some(ch) = self.peek_char() {
            if is_bare_char(ch) {
                self.advance(ch.len_utf8());
            } else {
                break;
            }
        }
        if self.pos == start {
            return Err(self.error_point("Expected an identifier".to_string()));
        }
        Ok(self.input[start..self.pos].to_string())
    }

    /// A string that starts at the parser's position with `close` and runs to the
    /// next `close`, in which a backslash starts an escape. One that closes with a
    /// single character cannot hold a line end, even after a backslash.
    fn parse_escaped(&mut self, close: &str, unterminated: &str) -> Result<String, MOTLYError> {
        let begin = self.position();
        self.advance(close.len());
        let one_line = close.len() == 1;
        let mut result = String::new();
        loop {
            if self.starts_with(close) {
                self.advance(close.len());
                return Ok(result);
            }
            match self.peek_char() {
                Some('\\') => {
                    self.advance(1);
                    if one_line && matches!(self.peek_char(), Some('\r' | '\n')) {
                        return Err(self.error_span(
                            "A backslash cannot come before a line end in a one-line string; write \\n for a newline"
                                .to_string(),
                            begin,
                        ));
                    }
                    result.push(self.parse_escape_char()?);
                }
                Some(ch) if !(one_line && (ch == '\r' || ch == '\n')) => {
                    self.advance(ch.len_utf8());
                    result.push(ch);
                }
                _ => return Err(self.error_span(unterminated.to_string(), begin)),
            }
        }
    }

    /// A string that starts at the parser's position with `close` and runs to the
    /// next `close`, kept as written. A backslash pairs with the character after
    /// it, so `\'` does not close the string and the string cannot end with an odd
    /// number of backslashes. One that closes with a single character cannot span
    /// lines.
    fn parse_raw(&mut self, close: &str, unterminated: &str) -> Result<String, MOTLYError> {
        let begin = self.position();
        self.advance(close.len());
        let one_line = close.len() == 1;
        let mut result = String::new();
        let mut after_backslash = false;
        loop {
            if !after_backslash && self.starts_with(close) {
                self.advance(close.len());
                return Ok(result);
            }
            match self.peek_char() {
                Some(ch) if !(one_line && (ch == '\r' || ch == '\n')) => {
                    self.advance(ch.len_utf8());
                    result.push(ch);
                    after_backslash = ch == '\\' && !after_backslash;
                }
                _ => return Err(self.error_span(unterminated.to_string(), begin)),
            }
        }
    }

    /// Parse a heredoc string: `<<<` content `>>>` with indent stripping.
    fn parse_heredoc(&mut self) -> Result<String, MOTLYError> {
        let begin = self.position();
        self.advance(3);

        // Skip spaces/tabs on the same line (not newlines)
        while let Some(ch) = self.peek_char() {
            if ch == ' ' || ch == '\t' {
                self.advance(1);
            } else {
                break;
            }
        }

        // Expect \n (with optional preceding \r for CRLF)
        if self.peek_char() == Some('\r') {
            self.advance(1);
        }
        if self.peek_char() == Some('\n') {
            self.advance(1);
        } else {
            return Err(self.error_span(
                "Expected newline after <<<".to_string(),
                begin,
            ));
        }

        let mut lines: Vec<&'a str> = Vec::new();
        loop {
            if self.pos >= self.input.len() {
                return Err(self.error_span(
                    "Unterminated heredoc (expected >>>)".to_string(),
                    begin,
                ));
            }

            let rest = self.remaining();
            let line = match rest.find('\n') {
                Some(length) => {
                    self.advance(length + 1);
                    &rest[..length]
                }
                None => {
                    self.advance(rest.len());
                    rest
                }
            };
            // A \r before the \n is part of the line ending, not of the line.
            let line = line.strip_suffix('\r').unwrap_or(line);

            // The closing line holds >>> and nothing else but spaces and tabs.
            if line.trim_matches(is_blank) == ">>>" {
                break;
            }

            lines.push(line);
        }

        if lines.is_empty() {
            return Ok(String::new());
        }

        // Every line loses the indentation of the least-indented line that has
        // text, so lines keep their positions relative to each other.
        // A line of nothing but spaces and tabs is blank.
        let has_text = |line: &str| !line.trim_start_matches(is_blank).is_empty();
        let strip = lines
            .iter()
            .filter(|line| has_text(line))
            .map(|line| line.len() - line.trim_start_matches(is_blank).len())
            .min()
            .unwrap_or(0);

        let mut result = String::new();
        for (i, line) in lines.iter().enumerate() {
            if i > 0 {
                result.push('\n');
            }
            if has_text(line) {
                // Spaces and tabs are one byte each, so the count is a byte offset.
                result.push_str(&line[strip..]);
            }
        }
        result.push('\n');

        Ok(result)
    }

    fn parse_escape_char(&mut self) -> Result<char, MOTLYError> {
        match self.peek_char() {
            None => Err(self.error_point("Unterminated escape sequence".to_string())),
            Some('b') => {
                self.advance(1);
                Ok('\u{0008}')
            }
            Some('f') => {
                self.advance(1);
                Ok('\u{000C}')
            }
            Some('n') => {
                self.advance(1);
                Ok('\n')
            }
            Some('r') => {
                self.advance(1);
                Ok('\r')
            }
            Some('t') => {
                self.advance(1);
                Ok('\t')
            }
            Some('u') => {
                let begin = self.position();
                self.advance(1);
                let unit = self.parse_hex4(begin)?;
                // A surrogate pair written as two escapes is one character outside the
                // Basic Multilingual Plane.
                let code_point = if (0xD800..=0xDBFF).contains(&unit) && self.starts_with("\\u") {
                    let low_begin = self.pos;
                    self.advance(2);
                    let low = self.parse_hex4(begin)?;
                    if (0xDC00..=0xDFFF).contains(&low) {
                        0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)
                    } else {
                        self.pos = low_begin;
                        unit
                    }
                } else {
                    unit
                };
                match char::from_u32(code_point) {
                    Some(ch) => Ok(ch),
                    None => Err(self.error_span(
                        format!("Invalid unicode code point: \\u{:04x}", code_point),
                        begin,
                    )),
                }
            }
            Some(ch) => {
                // Passthrough: \x -> x
                self.advance(ch.len_utf8());
                Ok(ch)
            }
        }
    }

    /// Four hex digits of a `\\u` escape.
    fn parse_hex4(&mut self, begin: Position) -> Result<u32, MOTLYError> {
        let start = self.pos;
        for _ in 0..4 {
            match self.peek_char() {
                Some(ch) if ch.is_ascii_hexdigit() => self.advance(1),
                _ => {
                    return Err(self.error_span("Expected 4 hex digits in \\uXXXX".to_string(), begin))
                }
            }
        }
        Ok(u32::from_str_radix(&self.input[start..self.pos], 16).expect("four hex digits"))
    }

    // ── Arrays ──────────────────────────────────────────────────────

    fn parse_array(&mut self) -> Result<Vec<ArrayElement>, MOTLYError> {
        let begin = self.position();
        self.open_bracket('[')?;
        self.skip_ws();

        let mut elements = Vec::new();
        if !self.eat_char(']') {
            elements.push(self.parse_array_element()?);
            loop {
                self.skip_ws();
                if self.eat_char(']') {
                    break;
                }
                if self.eat_char(',') {
                    self.skip_ws();
                    // Allow trailing comma
                    if self.eat_char(']') {
                        break;
                    }
                    elements.push(self.parse_array_element()?);
                } else if self.pos >= self.input.len() {
                    return Err(self.error_span("Unclosed '['".to_string(), begin));
                } else {
                    return Err(self.error_point("Expected ',' or ']' in array".to_string()));
                }
            }
        }
        self.depth -= 1;
        Ok(elements)
    }

    fn parse_array_element(&mut self) -> Result<ArrayElement, MOTLYError> {
        self.skip_ws();
        let begin = self.position();
        let value = match self.peek_char() {
            Some('{') => None,
            Some('[') => Some(TagValue::Array(self.parse_array()?)),
            _ => Some(self.parse_scalar_value()?),
        };
        let (properties, end) = self.parse_optional_block()?;
        Ok(ArrayElement {
            value,
            properties,
            span: Span { begin, end },
        })
    }

    // ── Properties Block ────────────────────────────────────────────

    fn parse_properties_block(&mut self) -> Result<Vec<Statement>, MOTLYError> {
        let begin = self.position();
        self.open_bracket('{')?;

        let mut stmts = Vec::new();
        loop {
            self.skip_ws_and_commas();
            if self.eat_char('}') {
                break;
            }
            if self.pos >= self.input.len() {
                return Err(self.error_span("Unclosed '{'".to_string(), begin));
            }
            stmts.push(self.parse_statement()?);
        }
        self.depth -= 1;
        Ok(stmts)
    }

    // ── References ──────────────────────────────────────────────────

    /// Parse `$path` / `$^^.path`.
    fn parse_reference(&mut self) -> Result<Reference, MOTLYError> {
        self.expect_char('$')?;

        let mut ups = 0;
        while self.eat_char('^') {
            ups += 1;
        }

        // Relative refs ($^, $^^, etc.) require a dot before the path.
        // If no dot follows, the reference targets the ancestor itself (empty path).
        if ups > 0 && !self.eat_char('.') {
            return Ok(Reference { ups, path: vec![] });
        }

        let mut path = Vec::new();
        loop {
            path.push(RefPathSegment::Name(self.parse_identifier()?));
            if self.eat_char('[') {
                path.push(RefPathSegment::Index(self.parse_ref_index()?));
                self.expect_form(']', INDEX_FORM)?;
            }
            if !self.eat_char('.') {
                break;
            }
        }

        Ok(Reference { ups, path })
    }

    fn parse_ref_index(&mut self) -> Result<String, MOTLYError> {
        let start = self.pos;
        if !self.skip_digits() {
            return Err(self.error_point(INDEX_FORM.to_string()));
        }
        Ok(self.input[start..self.pos].to_string())
    }
}

/// Days in a month of the Gregorian calendar.
fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        2 if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

const INDEX_FORM: &str = "An index is written [0], with only digits between the brackets";
const DATE_FORM: &str = "A date is written @YYYY-MM-DD";
const TIME_FORM: &str =
    "A time is written T and HH:MM, then optionally :SS, a fraction of a second, and Z or an offset such as +05:00";

const DOLLAR_INSIDE_WORD: &str =
    "'$' cannot follow a letter, digit or underscore; quote a value that contains '$'";

const NOTHING_FOLLOWS_AN_INCLUDE: &str = "Nothing can follow a reference written as a statement: \
    on its own it includes that node's properties. To write to the node, write its name without the '$'.";

fn string_value(s: String) -> TagValue {
    TagValue::Scalar(ScalarValue::String(s))
}

/// A space or a tab: the only characters that count as indentation.
fn is_blank(ch: char) -> bool {
    ch == ' ' || ch == '\t'
}

fn count_newlines(s: &str) -> usize {
    s.bytes().filter(|&b| b == b'\n').count()
}

/// Check if a character is valid in a bare string / identifier.
pub(crate) fn is_bare_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric()
        || ch == '_'
        // Latin letters; × and ÷ sit among them.
        || (('\u{00C0}'..='\u{024F}').contains(&ch) && ch != '\u{00D7}' && ch != '\u{00F7}')
        || ('\u{1E00}'..='\u{1EFF}').contains(&ch)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every position, visited out of order, matches a count from the start of the input.
    #[test]
    fn position_matches_a_full_rescan() {
        let input = "ab\nçd é\n\nxyz ü\n";
        let mut parser = Parser::new(input, 0);
        let boundaries: Vec<usize> = input.char_indices().map(|(i, _)| i).chain([input.len()]).collect();
        let mut order = boundaries.clone();
        order.extend(boundaries.iter().rev());
        order.extend(boundaries.iter().step_by(3));
        order.extend(boundaries.iter().rev().step_by(2));
        for &pos in &order {
            parser.pos = pos;
            let before = &input[..pos];
            let line_start = before.rfind('\n').map_or(0, |i| i + 1);
            let expected = Position {
                line: before.matches('\n').count(),
                column: input[line_start..pos].chars().count(),
                offset: pos,
            };
            assert_eq!(parser.position(), expected, "at byte {}", pos);
        }
    }
}

use crate::error::nesting_too_deep_message;
use crate::tree::*;
use std::collections::BTreeMap;

/// Deserialize a JSON string into a MOTLYNode.
///
/// It reads what `json::to_json` writes, with two differences that follow from
/// what `to_json` leaves out: a date comes back as a string, and a `null` value,
/// which is how `to_json` writes a number that is not finite, comes back as no
/// value. Locations are not read.
pub fn from_json(input: &str) -> Result<MOTLYNode, String> {
    parse_document(input, false)
}

/// Deserialize a wire-format JSON string into a MOTLYNode: as `from_json`,
/// but `{"$date": "..."}` in a value position is a date and locations are read.
///
/// It reads back what `json::to_wire` writes, except that a `null` value, which is
/// how `to_wire` writes a number that is not finite, comes back as no value.
pub fn from_wire(input: &str) -> Result<MOTLYNode, String> {
    parse_document(input, true)
}

fn parse_document(input: &str, wire: bool) -> Result<MOTLYNode, String> {
    let mut p = JsonParser { input, pos: 0, wire };
    let value = p.parse_data_node(0)?;
    p.skip_ws();
    if p.pos < p.input.len() {
        return Err(format!("Trailing content at position {}", p.pos));
    }
    Ok(value)
}

struct JsonParser<'a> {
    input: &'a str,
    /// Always on a character boundary: it moves past whole ASCII tokens or whole
    /// runs of string text.
    pos: usize,
    /// When true, `{"$date": "..."}` in eq position is parsed as `Scalar::Date`
    /// and locations are read.
    wire: bool,
}

impl<'a> JsonParser<'a> {
    /// The byte at `pos`, if the input has not ended.
    fn byte(&self) -> Option<u8> {
        self.input.as_bytes().get(self.pos).copied()
    }

    fn eat(&mut self, ch: u8) -> bool {
        if self.byte() == Some(ch) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn skip_ws(&mut self) {
        while let Some(b' ' | b'\t' | b'\n' | b'\r') = self.byte() {
            self.pos += 1;
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_ws();
        self.byte()
    }

    fn expect(&mut self, ch: u8) -> Result<(), String> {
        self.skip_ws();
        if self.eat(ch) {
            return Ok(());
        }
        let found = match self.byte() {
            Some(found) => format!("'{}'", found as char),
            None => "EOF".to_string(),
        };
        Err(format!(
            "Expected '{}' at position {}, found {}",
            ch as char, self.pos, found
        ))
    }

    fn parse_string(&mut self) -> Result<String, String> {
        self.expect(b'"')?;
        let mut s = String::new();
        loop {
            // A quote and a backslash are ASCII, so the text before the next one
            // is whole characters.
            let rest = &self.input[self.pos..];
            let run = rest.find(['"', '\\']).ok_or("Unterminated string")?;
            s.push_str(&rest[..run]);
            self.pos += run;
            if self.eat(b'"') {
                return Ok(s);
            }

            self.pos += 1;
            let Some(escape) = self.byte() else {
                return Err("Unexpected end of input in string escape".to_string());
            };
            match escape {
                b'"' => s.push('"'),
                b'\\' => s.push('\\'),
                b'/' => s.push('/'),
                b'n' => s.push('\n'),
                b'r' => s.push('\r'),
                b't' => s.push('\t'),
                b'b' => s.push('\u{0008}'),
                b'f' => s.push('\u{000C}'),
                b'u' => {
                    self.pos += 1;
                    s.push(self.parse_unicode_escape()?);
                    continue; // the escape is already consumed
                }
                other => {
                    return Err(format!("Unknown escape '\\{}'", other as char));
                }
            }
            self.pos += 1;
        }
    }

    /// The character of a `\uXXXX` escape, after the `\u`. A high surrogate must be
    /// followed at once by a low surrogate escape, and the two are one character;
    /// a surrogate written any other way is an error, as it is in MOTLY source.
    fn parse_unicode_escape(&mut self) -> Result<char, String> {
        const UNPAIRED: &str = "A \\u escape of half a surrogate pair must come with its other half";
        let unit = u32::from(self.parse_hex4()?);
        if !(0xD800..=0xDFFF).contains(&unit) {
            return char::from_u32(unit).ok_or_else(|| UNPAIRED.to_string());
        }
        if unit >= 0xDC00 || !self.input[self.pos..].starts_with("\\u") {
            return Err(UNPAIRED.to_string());
        }
        self.pos += 2;
        let low = u32::from(self.parse_hex4()?);
        if !(0xDC00..=0xDFFF).contains(&low) {
            return Err(UNPAIRED.to_string());
        }
        char::from_u32(0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)).ok_or_else(|| UNPAIRED.to_string())
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.input.len() {
            return Err("Unexpected end of input in \\u escape".to_string());
        }
        let hex = self
            .input
            .get(self.pos..self.pos + 4)
            .ok_or("Invalid hex in \\u escape")?;
        // `from_str_radix` alone would take a leading sign.
        if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("Invalid hex in \\u escape: {}", hex));
        }
        let val = u16::from_str_radix(hex, 16)
            .map_err(|_| format!("Invalid hex in \\u escape: {}", hex))?;
        self.pos += 4;
        Ok(val)
    }

    fn parse_number(&mut self) -> Result<f64, String> {
        self.skip_ws();
        let start = self.pos;
        // Consume: optional minus, digits, optional .digits, optional e/E[+-]digits
        self.eat(b'-');
        self.consume_digits();
        if self.eat(b'.') {
            self.consume_digits();
        }
        if let Some(b'e' | b'E') = self.byte() {
            self.pos += 1;
            if let Some(b'+' | b'-') = self.byte() {
                self.pos += 1;
            }
            self.consume_digits();
        }
        let num_str = &self.input[start..self.pos];
        num_str
            .parse::<f64>()
            .map_err(|e| format!("Invalid number \"{}\": {}", num_str, e))
    }

    fn parse_usize(&mut self) -> Result<usize, String> {
        let n = self.parse_number()?;
        if n < 0.0 || n.fract() != 0.0 {
            return Err(format!("Expected non-negative integer, got {}", n));
        }
        Ok(n as usize)
    }

    fn consume_digits(&mut self) {
        while self.byte().is_some_and(|b| b.is_ascii_digit()) {
            self.pos += 1;
        }
    }

    fn parse_literal(&mut self, expected: &[u8]) -> Result<(), String> {
        let bytes = self.input.as_bytes();
        if self.pos + expected.len() > bytes.len() {
            return Err("Unexpected end of input".to_string());
        }
        if &bytes[self.pos..self.pos + expected.len()] == expected {
            self.pos += expected.len();
            Ok(())
        } else {
            Err(format!("Unexpected token at position {}", self.pos))
        }
    }

    /// Parse a JSON object that represents a MOTLYNode at `depth` below the root.
    /// Nodes have optional "deleted", "eq", "properties", and "location" keys.
    fn parse_data_node(&mut self, depth: usize) -> Result<MOTLYNode, String> {
        if depth > MAX_DEPTH {
            return Err(nesting_too_deep_message());
        }
        self.expect(b'{')?;
        let mut node = MOTLYNode::new();
        if self.peek() != Some(b'}') {
            loop {
                self.parse_node_entry(&mut node, depth)?;
                self.skip_ws();
                if !self.eat(b',') {
                    break;
                }
            }
        }
        self.expect(b'}')?;
        Ok(node)
    }

    /// Parse one `"key": value` of a node into `node`. Kept apart from
    /// `parse_data_node` so the frames that nesting recurses through stay small.
    fn parse_node_entry(&mut self, node: &mut MOTLYNode, depth: usize) -> Result<(), String> {
        let key = self.parse_string()?;
        self.expect(b':')?;
        match key.as_str() {
            "deleted" => {
                self.skip_ws();
                self.parse_literal(b"true")?;
                node.deleted = true;
            }
            "eq" => {
                // `null` is how a number that is not finite is written: it reads as no value.
                if self.peek() == Some(b'n') {
                    self.parse_literal(b"null")?;
                } else {
                    node.eq = Some(self.parse_eq(depth)?);
                }
            }
            "properties" => {
                node.properties = Some(self.parse_properties(depth)?);
            }
            "location" if self.wire => {
                node.location = Some(self.parse_location()?);
            }
            _ => {
                // Skip unknown keys
                self.skip_json_value(0)?;
            }
        }
        Ok(())
    }

    /// Parse a location object: {"parseId":N,"begin":{...},"end":{...}}
    fn parse_location(&mut self) -> Result<MOTLYLocation, String> {
        self.expect(b'{')?;
        let mut parse_id: u32 = 0;
        let mut begin = crate::error::Position { line: 0, column: 0, offset: 0 };
        let mut end = crate::error::Position { line: 0, column: 0, offset: 0 };

        if self.peek() != Some(b'}') {
            loop {
                let key = self.parse_string()?;
                self.expect(b':')?;
                match key.as_str() {
                    "parseId" => {
                        let id = self.parse_usize()?;
                        parse_id = u32::try_from(id).map_err(|_| format!("parseId {} is too large", id))?;
                    }
                    "begin" => begin = self.parse_position_obj()?,
                    "end" => end = self.parse_position_obj()?,
                    _ => { self.skip_json_value(0)?; }
                }
                self.skip_ws();
                if !self.eat(b',') {
                    break;
                }
            }
        }
        self.expect(b'}')?;
        Ok(MOTLYLocation { parse_id, begin, end })
    }

    /// Parse a position object: {"line":N,"column":N,"offset":N}
    fn parse_position_obj(&mut self) -> Result<crate::error::Position, String> {
        self.expect(b'{')?;
        let mut line: usize = 0;
        let mut column: usize = 0;
        let mut offset: usize = 0;

        if self.peek() != Some(b'}') {
            loop {
                let key = self.parse_string()?;
                self.expect(b':')?;
                match key.as_str() {
                    "line" => line = self.parse_usize()?,
                    "column" => column = self.parse_usize()?,
                    "offset" => offset = self.parse_usize()?,
                    _ => { self.skip_json_value(0)?; }
                }
                self.skip_ws();
                if !self.eat(b',') {
                    break;
                }
            }
        }
        self.expect(b'}')?;
        Ok(crate::error::Position { line, column, offset })
    }

    /// Parse an eq value: a scalar, an array, or a special object
    /// (`{"$date": "..."}` in wire mode, or `{"env": "..."}`).
    fn parse_eq(&mut self, depth: usize) -> Result<EqValue, String> {
        match self.peek() {
            Some(b'[') => {
                let arr = self.parse_array(depth)?;
                Ok(EqValue::Array(arr))
            }
            Some(b'{') => {
                // Could be: {"$date": "..."} (wire mode) or {"env": "..."}
                let object_start = self.pos;
                self.expect(b'{')?;
                let key = self.parse_string()?;
                self.expect(b':')?;

                match key.as_str() {
                    "$date" if self.wire => {
                        let value = self.parse_string()?;
                        self.expect(b'}')?;
                        Ok(EqValue::Scalar(Scalar::Date(value)))
                    }
                    "env" => {
                        let value = self.parse_string()?;
                        self.expect(b'}')?;
                        Ok(EqValue::EnvRef(value))
                    }
                    _ => Err(format!(
                        "Unexpected object in eq position with key \"{}\" at position {}",
                        key, object_start
                    )),
                }
            }
            _ => {
                let scalar = self.parse_scalar()?;
                Ok(EqValue::Scalar(scalar))
            }
        }
    }

    /// Parse a JSON scalar value into a Scalar.
    fn parse_scalar(&mut self) -> Result<Scalar, String> {
        match self.peek() {
            Some(b'"') => {
                let s = self.parse_string()?;
                Ok(Scalar::String(s))
            }
            Some(b't') => {
                self.parse_literal(b"true")?;
                Ok(Scalar::Boolean(true))
            }
            Some(b'f') => {
                self.parse_literal(b"false")?;
                Ok(Scalar::Boolean(false))
            }
            Some(ch) if ch == b'-' || ch.is_ascii_digit() => {
                let n = self.parse_number()?;
                Ok(Scalar::Number(n))
            }
            Some(ch) => Err(format!(
                "Unexpected character '{}' at position {} when parsing scalar",
                ch as char, self.pos
            )),
            None => Err("Unexpected end of input when parsing scalar".to_string()),
        }
    }

    /// Parse a JSON array of the elements of a node at `depth`.
    fn parse_array(&mut self, depth: usize) -> Result<Vec<MOTLYNode>, String> {
        self.expect(b'[')?;
        let mut arr = Vec::new();

        if self.peek() != Some(b']') {
            loop {
                let element = self.parse_data_node(depth + 1)?;
                if element.deleted {
                    return Err("An array element cannot be deleted".to_string());
                }
                arr.push(element);

                self.skip_ws();
                if !self.eat(b',') {
                    break;
                }
            }
        }

        self.expect(b']')?;
        Ok(arr)
    }

    /// Parse a JSON object as the properties of a node at `depth`.
    fn parse_properties(&mut self, depth: usize) -> Result<BTreeMap<String, MOTLYNode>, String> {
        self.expect(b'{')?;
        let mut map = BTreeMap::new();

        if self.peek() != Some(b'}') {
            loop {
                let key = self.parse_string()?;
                self.expect(b':')?;
                let value = self.parse_data_node(depth + 1)?;
                map.insert(key, value);

                self.skip_ws();
                if !self.eat(b',') {
                    break;
                }
            }
        }

        self.expect(b'}')?;
        Ok(map)
    }

    /// Skip over an arbitrary JSON value (for unknown keys) nested `depth` deep.
    fn skip_json_value(&mut self, depth: usize) -> Result<(), String> {
        if depth > MAX_DEPTH {
            return Err(nesting_too_deep_message());
        }
        match self.peek() {
            Some(b'"') => {
                self.parse_string()?;
            }
            Some(b'{') => {
                self.expect(b'{')?;
                if self.peek() != Some(b'}') {
                    loop {
                        self.parse_string()?; // key
                        self.expect(b':')?;
                        self.skip_json_value(depth + 1)?;
                        self.skip_ws();
                        if !self.eat(b',') {
                            break;
                        }
                    }
                }
                self.expect(b'}')?;
            }
            Some(b'[') => {
                self.expect(b'[')?;
                if self.peek() != Some(b']') {
                    loop {
                        self.skip_json_value(depth + 1)?;
                        self.skip_ws();
                        if !self.eat(b',') {
                            break;
                        }
                    }
                }
                self.expect(b']')?;
            }
            Some(b't') => self.parse_literal(b"true")?,
            Some(b'f') => self.parse_literal(b"false")?,
            Some(b'n') => self.parse_literal(b"null")?,
            Some(ch) if ch == b'-' || ch.is_ascii_digit() => {
                self.parse_number()?;
            }
            Some(ch) => {
                return Err(format!(
                    "Unexpected character '{}' at position {}",
                    ch as char, self.pos
                ));
            }
            None => {
                return Err("Unexpected end of input".to_string());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_empty() {
        let v = MOTLYNode::new();
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_scalar_string() {
        let v = MOTLYNode::with_eq(EqValue::Scalar(Scalar::String("hello".to_string())));
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_scalar_number() {
        let v = MOTLYNode::with_eq(EqValue::Scalar(Scalar::Number(42.0)));
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_scalar_boolean() {
        let v = MOTLYNode::with_eq(EqValue::Scalar(Scalar::Boolean(true)));
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_deleted() {
        let v = MOTLYNode::deleted();
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_with_properties() {
        let mut v = MOTLYNode::new();
        let mut props = BTreeMap::new();
        props.insert(
            "name".to_string(),
            MOTLYNode::with_eq(EqValue::Scalar(Scalar::String("test".to_string()))),
        );
        props.insert(
            "count".to_string(),
            MOTLYNode::with_eq(EqValue::Scalar(Scalar::Number(5.0))),
        );
        v.properties = Some(props);
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_with_env_ref() {
        let mut v = MOTLYNode::new();
        let mut props = BTreeMap::new();
        props.insert(
            "path".to_string(),
            MOTLYNode::with_eq(EqValue::EnvRef("HOME".to_string())),
        );
        v.properties = Some(props);
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_array() {
        let arr = vec![
            MOTLYNode::with_eq(EqValue::Scalar(Scalar::String("a".to_string()))),
            MOTLYNode::with_eq(EqValue::Scalar(Scalar::Number(2.0))),
        ];
        let v = MOTLYNode::with_eq(EqValue::Array(arr));
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_pretty() {
        let mut v = MOTLYNode::new();
        let mut props = BTreeMap::new();
        props.insert(
            "x".to_string(),
            MOTLYNode::with_eq(EqValue::Scalar(Scalar::Boolean(false))),
        );
        v.properties = Some(props);
        let json = v.to_json_pretty();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_escaped_string() {
        let v = MOTLYNode::with_eq(EqValue::Scalar(Scalar::String(
            "line1\nline2\ttab\"quote\\back".to_string(),
        )));
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn round_trip_negative_number() {
        let v = MOTLYNode::with_eq(EqValue::Scalar(Scalar::Number(-2.5)));
        let json = v.to_json();
        let v2 = from_json(&json).unwrap();
        assert_eq!(v, v2);
    }

    #[test]
    fn surrogate_escapes_must_be_a_pair() {
        let v = from_json(r#"{"eq":"x\ud83d\ude00y"}"#).unwrap();
        assert_eq!(v.eq, Some(EqValue::Scalar(Scalar::String("x\u{1F600}y".to_string()))));
        // A high surrogate followed by another character, by an escape that is not
        // a low surrogate, and by nothing; then a low surrogate on its own.
        assert!(from_json(r#"{"eq":"x\ud83dy"}"#).is_err());
        assert!(from_json(r#"{"eq":"x\ud83d\u00e9y"}"#).is_err());
        assert!(from_json(r#"{"eq":"x\ud83d"}"#).is_err());
        assert!(from_json(r#"{"eq":"x\ude00y"}"#).is_err());
    }

    #[test]
    fn a_sign_in_a_unicode_escape_is_an_error() {
        let v = from_json(r#"{"eq":"\u0041"}"#).unwrap();
        assert_eq!(v.eq, Some(EqValue::Scalar(Scalar::String("A".to_string()))));
        assert!(from_json(r#"{"eq":"\u+041"}"#).is_err());
        assert!(from_json(r#"{"eq":"\u-041"}"#).is_err());
    }

    #[test]
    fn a_null_value_reads_as_no_value() {
        let v = from_json(r#"{"eq":null,"properties":{"a":{"eq":null}}}"#).unwrap();
        assert_eq!(v.eq, None);
        assert_eq!(v.properties.as_ref().unwrap()["a"].eq, None);
        // What the writer makes of a number that is not finite comes back that way.
        let big = MOTLYNode::with_eq(EqValue::Scalar(Scalar::Number(f64::INFINITY)));
        assert_eq!(from_json(&big.to_json()).unwrap().eq, None);
        assert_eq!(from_wire(&crate::json::to_wire(&big)).unwrap().eq, None);
    }

    #[test]
    fn a_deleted_array_element_is_an_error() {
        assert!(from_json(r#"{"eq":[{"eq":1},{}]}"#).is_ok());
        assert!(from_json(r#"{"eq":[{"eq":1},{"deleted":true}]}"#).is_err());
        assert!(from_json(r#"{"properties":{"a":{"deleted":true}}}"#).is_ok());
    }

    #[test]
    fn parse_id_too_large_is_an_error() {
        assert!(from_wire(r#"{"location":{"parseId":4294967295}}"#).is_ok());
        assert!(from_wire(r#"{"location":{"parseId":4294967296}}"#).is_err());
    }

    #[test]
    fn parse_from_external_json() {
        // Simulate JSON that a TS consumer might send
        let json = r#"{"eq":"hello","properties":{"sub":{"eq":42}}}"#;
        let v = from_json(json).unwrap();
        assert_eq!(
            v.eq,
            Some(EqValue::Scalar(Scalar::String("hello".to_string())))
        );
        let props = v.properties.unwrap();
        let sub = props.get("sub").unwrap();
        assert_eq!(sub.eq, Some(EqValue::Scalar(Scalar::Number(42.0))));
    }
}

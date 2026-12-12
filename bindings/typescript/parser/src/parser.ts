import {
  Statement,
  ScalarValue,
  TagValue,
  ArrayElement,
  Reference,
  RefPathSegment,
  Span,
  Position,
  MAX_DEPTH,
} from "./ast";
import { MOTLYError } from "../../interface/src/types";

type ParseErrorCode = "tag-parse-syntax-error" | "nesting-too-deep";

const INCLUDE_FOLLOWED =
  "Nothing can follow a reference written as a statement: on its own it includes " +
  "that node's properties. To write to the node, write its name without the '$'.";

class Parser {
  private input: string;
  private parseId: number;
  private pos: number;
  /** Offset at which each line starts, ascending; line 0 starts at 0. */
  private lineStarts: number[];
  /** How many `{ ... }` blocks and `[ ... ]` arrays enclose `pos`. */
  private nesting: number;

  constructor(input: string, parseId: number) {
    this.input = input;
    this.parseId = parseId;
    this.pos = 0;
    this.nesting = 0;
    this.lineStarts = [0];
    for (let i = input.indexOf("\n"); i !== -1; i = input.indexOf("\n", i + 1)) {
      this.lineStarts.push(i + 1);
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────

  private peekChar(): string | undefined {
    return this.pos < this.input.length ? this.input[this.pos] : undefined;
  }

  private advance(n: number): void {
    this.pos += n;
  }

  private startsWith(s: string): boolean {
    return this.input.startsWith(s, this.pos);
  }

  private eatChar(ch: string): boolean {
    if (this.peekChar() === ch) {
      this.advance(1);
      return true;
    }
    return false;
  }

  private expectChar(ch: string): void {
    if (!this.eatChar(ch)) {
      const found = this.peekChar();
      throw this.errorPoint(
        `Expected '${ch}', found ${found === undefined ? "end of input" : `'${found}'`}`
      );
    }
  }

  private position(): Position {
    return this.positionAt(this.pos);
  }

  private positionAt(offset: number): Position {
    const starts = this.lineStarts;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo, column: offset - starts[lo], offset };
  }

  private errorPoint(message: string): MOTLYError {
    const pos = this.position();
    return {
      code: "tag-parse-syntax-error",
      message,
      parseId: this.parseId,
      begin: pos,
      end: { ...pos },
    };
  }

  private errorSpan(
    message: string,
    begin: Position,
    code: ParseErrorCode = "tag-parse-syntax-error"
  ): MOTLYError {
    return {
      code,
      message,
      parseId: this.parseId,
      begin,
      end: this.position(),
    };
  }

  /** Count one more level of nesting for the bracket at `bracket`, just consumed. */
  private enterNesting(bracket: Position): void {
    this.nesting++;
    if (this.nesting > MAX_DEPTH) {
      throw this.errorSpan(`Nesting deeper than ${MAX_DEPTH} levels`, bracket, "nesting-too-deep");
    }
  }

  // ── Whitespace & Comments ───────────────────────────────────────

  private skipWs(): void {
    for (;;) {
      while (this.pos < this.input.length) {
        const ch = this.input[this.pos];
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
          this.pos++;
        } else {
          break;
        }
      }
      if (this.peekChar() === "#") {
        while (this.pos < this.input.length) {
          const ch = this.input[this.pos];
          if (ch === "\r" || ch === "\n") break;
          this.pos++;
        }
      } else {
        break;
      }
    }
  }

  /**
   * Like `skipWs`, but also eats commas. Used in statement-list
   * contexts (top-level document and properties blocks) so commas
   * can serve as optional separators between statements.
   */
  private skipWsAndCommas(): void {
    this.skipWs();
    while (this.peekChar() === ",") {
      this.advance(1);
      this.skipWs();
    }
  }

  // ── Statement Dispatch ──────────────────────────────────────────

  parseStatements(): Statement[] {
    const statements: Statement[] = [];
    this.skipWsAndCommas();
    while (this.pos < this.input.length) {
      statements.push(this.parseStatement());
      this.skipWsAndCommas();
    }
    return statements;
  }

  private parseStatement(): Statement {
    const begin = this.position();

    if (this.startsWith("-...")) {
      this.advance(4);
      return { kind: "clearAll", span: { begin, end: this.position() } };
    }

    if (this.peekChar() === "$") {
      // A `$` starts a word: one that runs on from a bare character is a mistake.
      if (this.pos > 0 && isBareChar(this.input[this.pos - 1])) {
        throw this.errorPoint(
          "'$' cannot follow a letter, digit or underscore; quote a value that contains '$'"
        );
      }
      const ref = this.parseReference();
      const end = this.position();
      // Refused here, so the error can say why, rather than at the start of a
      // statement that cannot begin with `=`, `:` or `{`.
      this.skipWs();
      const next = this.peekChar();
      if (next === "=" || next === ":" || next === "{") {
        throw this.errorPoint(INCLUDE_FOLLOWED);
      }
      return { kind: "include", ref, span: { begin, end } };
    }

    if (this.peekChar() === "-") {
      this.advance(1);
      const path = this.parsePropName();
      return { kind: "define", path, deleted: true, span: { begin, end: this.position() } };
    }

    const first = this.peekChar();
    if (first === "}" || first === "]") {
      throw this.errorPoint(`'${first}' has no '${first === "}" ? "{" : "["}' before it to close`);
    }
    if (first !== undefined && first !== "`" && !isBareChar(first)) {
      const shown = String.fromCodePoint(this.input.codePointAt(this.pos) ?? 0);
      throw this.errorPoint(`'${shown}' cannot start a name; put a name that has other characters in backticks`);
    }
    const path = this.parsePropName();
    const pathEnd = this.position();
    this.skipWs();

    const ch = this.peekChar();

    if (ch === ":" && this.startsWith(":=")) {
      this.advance(2);
      this.skipWs();
      const { value, end } = this.parseEqValue();
      this.skipWs();
      if (this.peekChar() === "{") {
        const props = this.parsePropertiesBlock();
        return { kind: "assignBoth", path, value, properties: props, span: { begin, end: this.position() } };
      }
      return { kind: "assignBoth", path, value, properties: null, span: { begin, end } };
    }

    if (ch === "=") {
      this.advance(1);
      this.skipWs();

      if (this.peekChar() === "{") {
        throw this.errorPoint(
          "'=' requires a value; use ': { ... }' to replace properties"
        );
      }

      const { value, end } = this.parseEqValue();
      this.skipWs();

      if (this.peekChar() === "{") {
        const props = this.parsePropertiesBlock();
        return { kind: "setEq", path, value, properties: props, span: { begin, end: this.position() } };
      }

      return { kind: "setEq", path, value, properties: null, span: { begin, end } };
    }

    if (ch === ":") {
      this.advance(1);
      this.skipWs();
      const props = this.parsePropertiesBlock();
      return { kind: "replaceProperties", path, properties: props, span: { begin, end: this.position() } };
    }

    if (ch === "{") {
      const props = this.parsePropertiesBlock();
      return { kind: "updateProperties", path, properties: props, span: { begin, end: this.position() } };
    }

    return { kind: "define", path, deleted: false, span: { begin, end: pathEnd } };
  }

  // ── Property Name (dotted path) ─────────────────────────────────

  private parsePropName(): string[] {
    const first = this.parseIdentifier();
    const path = [first];
    while (this.peekChar() === ".") {
      this.advance(1);
      path.push(this.parseIdentifier());
    }
    return path;
  }

  private parseIdentifier(): string {
    if (this.peekChar() === "`") {
      return this.parseEscaped("`", "A name in backticks must end on the line it starts on. Close it with `.");
    }
    return this.parseBareString();
  }

  // ── Values ──────────────────────────────────────────────────────

  /** A value, and the position just past its last character. */
  private parseEqValue(): { value: TagValue; end: Position } {
    if (this.startsWith("<<<")) {
      const { text, end } = this.parseHeredoc();
      return { value: { kind: "scalar", value: { kind: "string", value: text } }, end };
    }
    const value = this.parseValueToken();
    return { value, end: this.position() };
  }

  private parseValueToken(): TagValue {
    const ch = this.peekChar();
    if (ch === "[") return { kind: "array", elements: this.parseArray() };
    if (ch === "@")
      return { kind: "scalar", value: this.parseAtValue() };
    if (ch === "$")
      return { kind: "scalar", value: this.parseReference() };
    if (ch === '"') {
      if (this.startsWith('"""')) {
        return {
          kind: "scalar",
          value: { kind: "string", value: this.parseEscaped('"""', "Unterminated triple-quoted string") },
        };
      }
      return {
        kind: "scalar",
        value: { kind: "string", value: this.parseEscaped('"', 'A string in double quotes must end on the line it starts on. Close it with ", or use """ for text that spans lines.') },
      };
    }
    if (ch === "'") {
      if (this.startsWith("'''")) {
        return {
          kind: "scalar",
          value: {
            kind: "string",
            value: this.parseRaw("'''", "Unterminated triple-single-quoted string"),
          },
        };
      }
      return {
        kind: "scalar",
        value: { kind: "string", value: this.parseRaw("'", "A string in single quotes must end on the line it starts on. Close it with ', or use ''' for text that spans lines.") },
      };
    }
    if (ch !== undefined && (ch === "-" || isDigit(ch) || ch === ".")) {
      return this.parseNumberOrString();
    }
    if (ch !== undefined && isBareChar(ch)) {
      return {
        kind: "scalar",
        value: { kind: "string", value: this.parseBareString() },
      };
    }
    throw this.errorPoint("Expected a value");
  }

  /** Parse `@true`, `@false`, `@none`, `@env.NAME`, or `@date` */
  private parseAtValue(): ScalarValue {
    const begin = this.position();
    this.expectChar("@");
    if (this.startsWith("true") && !this.isBareCharAt(4)) {
      this.advance(4);
      return { kind: "boolean", value: true };
    }
    if (this.startsWith("false") && !this.isBareCharAt(5)) {
      this.advance(5);
      return { kind: "boolean", value: false };
    }
    if (this.startsWith("none") && !this.isBareCharAt(4)) {
      this.advance(4);
      return { kind: "none" };
    }
    if (this.startsWith("env.")) {
      this.advance(4);
      const name = this.parseIdentifier();
      return { kind: "env", name };
    }
    const ch = this.peekChar();
    if (ch !== undefined && isDigit(ch)) {
      return this.parseDate(begin);
    }
    // Consume the bad token for a better span
    const tokenStart = this.pos;
    while (this.pos < this.input.length && isBareChar(this.input[this.pos])) {
      this.pos++;
    }
    const token =
      this.pos > tokenStart ? this.input.substring(tokenStart, this.pos) : "";
    throw this.errorSpan(
      `Illegal constant @${token}; expected @true, @false, @none, @env.NAME, or @date`,
      begin
    );
  }

  private isBareCharAt(offset: number): boolean {
    const absPos = this.pos + offset;
    return absPos < this.input.length && isBareChar(this.input[absPos]);
  }

  private parseDate(begin: Position): ScalarValue {
    const year = this.consumeDigits(4, begin, DATE_FORM);
    if (!this.eatChar("-")) throw this.errorPoint(DATE_FORM);
    const month = this.consumeDigits(2, begin, DATE_FORM);
    if (!this.eatChar("-")) throw this.errorPoint(DATE_FORM);
    const day = this.consumeDigits(2, begin, DATE_FORM);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
      throw this.errorSpan("Date does not exist", begin);
    }

    let hour = 0;
    let minute = 0;
    let second = 0;
    let millisecond = 0;
    let offsetMinutes = 0;
    if (this.peekChar() === "T") {
      this.advance(1);
      hour = this.consumeDigits(2, begin, TIME_FORM);
      if (!this.eatChar(":")) throw this.errorPoint(TIME_FORM);
      minute = this.consumeDigits(2, begin, TIME_FORM);
      if (hour > 23 || minute > 59) {
        throw this.errorSpan("Time does not exist", begin);
      }

      if (this.peekChar() === ":") {
        this.advance(1);
        second = this.consumeDigits(2, begin, TIME_FORM);
        if (second > 59) {
          throw this.errorSpan("Time does not exist", begin);
        }

        if (this.peekChar() === ".") {
          this.advance(1);
          const fracStart = this.pos;
          const fracEnd = this.digitsEnd(fracStart);
          if (fracEnd === fracStart) {
            throw this.errorSpan(TIME_FORM, begin);
          }
          // A Date holds whole milliseconds: digits past the third are dropped.
          millisecond = Number(this.input.substring(fracStart, fracEnd).padEnd(3, "0").slice(0, 3));
          this.pos = fracEnd;
        }
      }

      const tzCh = this.peekChar();
      if (tzCh === "Z") {
        this.advance(1);
      } else if (tzCh === "+" || tzCh === "-") {
        this.advance(1);
        const zoneHour = this.consumeDigits(2, begin, TIME_FORM);
        if (this.peekChar() === ":") {
          this.advance(1);
        }
        const zoneMinute = this.consumeDigits(2, begin, TIME_FORM);
        if (zoneHour > 23 || zoneMinute > 59) {
          throw this.errorSpan("Time zone offset does not exist", begin);
        }
        offsetMinutes = (tzCh === "+" ? 1 : -1) * (zoneHour * 60 + zoneMinute);
      }
    }

    if (this.isBareCharAt(0)) {
      throw this.errorSpan("A date cannot run straight into a letter, digit or underscore; put a space after it", begin);
    }

    // A date or time written without an offset is in UTC.
    const time = utcTime(year, month, day, hour, minute, second, millisecond) - offsetMinutes * 60_000;
    return { kind: "date", time };
  }

  /** Consume exactly `count` digits and return their value; `form` is the error if they are not there. */
  private consumeDigits(count: number, begin: Position, form: string): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const ch = this.peekChar();
      if (ch === undefined || !isDigit(ch)) {
        throw this.errorSpan(form, begin);
      }
      value = value * 10 + (ch.charCodeAt(0) - 0x30);
      this.advance(1);
    }
    return value;
  }

  /** The offset just past the run of digits that starts at `from`. */
  private digitsEnd(from: number): number {
    let i = from;
    while (i < this.input.length && isDigit(this.input[i])) i++;
    return i;
  }

  // ── Numbers ─────────────────────────────────────────────────────

  /**
   * A value that starts with `-`, a digit or `.`: a number if one fits here,
   * otherwise a bare string, which can only start with a digit.
   */
  private parseNumberOrString(): TagValue {
    const start = this.pos;
    const end = this.numberEnd(start);
    if (end !== undefined) {
      this.pos = end;
      if (this.input[end] === ".") throw this.errorPoint("A number cannot end with '.'");
      return { kind: "scalar", value: { kind: "number", value: Number(this.input.substring(start, end)) } };
    }
    if (isDigit(this.input[start])) {
      return { kind: "scalar", value: { kind: "string", value: this.parseBareString() } };
    }
    throw this.errorPoint("Expected a value");
  }

  /**
   * Where the grammar's NUMBER that starts at `start` ends, or `undefined` if
   * none fits there. An `e` not followed by exponent digits is not part of
   * the number, and then, being a bare character, keeps it from being one.
   */
  private numberEnd(start: number): number | undefined {
    const input = this.input;
    const digitsStart = input[start] === "-" ? start + 1 : start;
    let end = this.digitsEnd(digitsStart);
    if (input[end] === ".") {
      const fracEnd = this.digitsEnd(end + 1);
      if (fracEnd > end + 1) end = fracEnd;
    }
    if (end === digitsStart) return undefined;

    if (input[end] === "e" || input[end] === "E") {
      let expStart = end + 1;
      if (input[expStart] === "+" || input[expStart] === "-") expStart++;
      const expEnd = this.digitsEnd(expStart);
      if (expEnd > expStart) end = expEnd;
    }
    if (end < input.length && isBareChar(input[end])) return undefined;
    return end;
  }

  // ── Strings ─────────────────────────────────────────────────────

  private parseBareString(): string {
    const start = this.pos;
    while (this.pos < this.input.length && isBareChar(this.input[this.pos])) {
      this.pos++;
    }
    if (this.pos === start) {
      throw this.errorPoint("Expected an identifier");
    }
    return this.input.substring(start, this.pos);
  }

  /**
   * The string that opens with `close` at `pos` and runs to the next `close`,
   * in which a backslash starts an escape. One that closes with a single
   * character cannot hold a line end, even after a backslash.
   */
  private parseEscaped(close: string, unterminated: string): string {
    const begin = this.position();
    this.advance(close.length);
    const oneLine = close.length === 1;
    let result = "";
    for (;;) {
      if (this.startsWith(close)) {
        this.advance(close.length);
        return result;
      }
      const ch = this.peekChar();
      if (ch === undefined || (oneLine && isLineEnd(ch))) {
        throw this.errorSpan(unterminated, begin);
      }
      this.advance(1);
      if (ch !== "\\") {
        result += ch;
      } else if (oneLine && isLineEnd(this.peekChar())) {
        throw this.errorSpan(
          "A backslash cannot come before a line end in a one-line string; write \\n for a newline",
          begin
        );
      } else {
        result += this.parseEscapeChar();
      }
    }
  }

  /**
   * The string that opens with `close` at `pos` and runs to the next `close`,
   * kept as written. A backslash pairs with the character after it, so `\'`
   * does not close the string. One that closes with a single character cannot
   * hold a line end.
   */
  private parseRaw(close: string, unterminated: string): string {
    const begin = this.position();
    this.advance(close.length);
    const oneLine = close.length === 1;
    let result = "";
    let afterBackslash = false;
    for (;;) {
      if (!afterBackslash && this.startsWith(close)) {
        this.advance(close.length);
        return result;
      }
      const ch = this.peekChar();
      if (ch === undefined || (oneLine && isLineEnd(ch))) {
        throw this.errorSpan(unterminated, begin);
      }
      this.advance(1);
      result += ch;
      afterBackslash = ch === "\\" && !afterBackslash;
    }
  }

  private parseEscapeChar(): string {
    const ch = this.peekChar();
    if (ch === undefined) throw this.errorPoint("Unterminated escape sequence");
    switch (ch) {
      case "b":
        this.advance(1);
        return "\b";
      case "f":
        this.advance(1);
        return "\f";
      case "n":
        this.advance(1);
        return "\n";
      case "r":
        this.advance(1);
        return "\r";
      case "t":
        this.advance(1);
        return "\t";
      case "u": {
        const begin = this.position();
        this.advance(1);
        const unit = this.parseHex4(begin);
        if (unit >= 0xdc00 && unit <= 0xdfff) {
          throw this.errorSpan("A low surrogate escape must follow a high one", begin);
        }
        if (unit < 0xd800 || unit > 0xdbff) {
          return String.fromCharCode(unit);
        }
        // A high surrogate is only half a character: the low half must be escaped right after it.
        if (!this.startsWith("\\u")) {
          throw this.errorSpan("A high surrogate escape must be followed by a low one", begin);
        }
        this.advance(2);
        const low = this.parseHex4(begin);
        if (low < 0xdc00 || low > 0xdfff) {
          throw this.errorSpan("A high surrogate escape must be followed by a low one", begin);
        }
        return String.fromCharCode(unit, low);
      }
      default:
        this.advance(1);
        return ch;
    }
  }

  /** The value of the four hex digits at `pos`, which follow a `\u` that starts at `begin`. */
  private parseHex4(begin: Position): number {
    const start = this.pos;
    for (let i = 0; i < 4; i++) {
      const hch = this.peekChar();
      if (hch === undefined || !isHexDigit(hch)) {
        throw this.errorSpan("Expected 4 hex digits in \\uXXXX", begin);
      }
      this.advance(1);
    }
    return parseInt(this.input.substring(start, this.pos), 16);
  }

  // ── Heredoc ─────────────────────────────────────────────────────

  /** The heredoc's text, and the position just past its closing `>>>`. */
  private parseHeredoc(): { text: string; end: Position } {
    const begin = this.position();
    this.advance(3);

    while (this.pos < this.input.length) {
      const ch = this.input[this.pos];
      if (ch === " " || ch === "\t") {
        this.pos++;
      } else {
        break;
      }
    }

    if (this.pos < this.input.length && this.input[this.pos] === "\r") {
      this.advance(1);
    }

    if (this.pos >= this.input.length || this.input[this.pos] !== "\n") {
      throw this.errorSpan("Expected newline after <<<", begin);
    }
    this.advance(1);

    const lines: string[] = [];
    let closeEnd = -1;

    while (this.pos < this.input.length) {
      const lineStart = this.pos;
      while (this.pos < this.input.length && this.input[this.pos] !== "\n") {
        this.pos++;
      }
      // A CRLF line ending is a line ending, not text.
      let lineContent = this.input.substring(lineStart, this.pos);
      if (lineContent.endsWith("\r")) {
        lineContent = lineContent.substring(0, lineContent.length - 1);
      }

      if (this.pos < this.input.length && this.input[this.pos] === "\n") {
        this.advance(1);
      }

      // The closing line holds >>> and nothing else but spaces and tabs.
      if (isHeredocClose(lineContent)) {
        closeEnd = lineStart + lineContent.indexOf(">>>") + 3;
        break;
      }

      lines.push(lineContent);
    }

    if (closeEnd === -1) {
      throw this.errorSpan("Unterminated heredoc (expected >>>)", begin);
    }
    const end = this.positionAt(closeEnd);

    if (lines.length === 0) {
      return { text: "", end };
    }

    // Every line loses the indentation of the least-indented line that has
    // text, so lines keep their positions relative to each other.
    let indent = Infinity;
    for (const line of lines) {
      const blanks = leadingBlanks(line);
      if (blanks < line.length) indent = Math.min(indent, blanks);
    }

    // A line of nothing but spaces and tabs becomes empty.
    const stripped = lines.map((line) =>
      leadingBlanks(line) === line.length ? "" : line.substring(indent)
    );

    return { text: stripped.join("\n") + "\n", end };
  }

  // ── Arrays ──────────────────────────────────────────────────────

  private parseArray(): ArrayElement[] {
    const begin = this.position();
    this.expectChar("[");
    this.enterNesting(begin);
    this.skipWs();

    const elements: ArrayElement[] = [];
    if (!this.eatChar("]")) {
      elements.push(this.parseArrayElement());
      for (;;) {
        this.skipWs();
        if (this.eatChar("]")) break;
        if (this.eatChar(",")) {
          this.skipWs();
          if (this.eatChar("]")) break;
          elements.push(this.parseArrayElement());
        } else if (this.pos >= this.input.length) {
          throw this.errorSpan("Unclosed '['", begin);
        } else {
          throw this.errorPoint("Expected ',' or ']' in array");
        }
      }
    }

    this.nesting--;
    return elements;
  }

  private parseArrayElement(): ArrayElement {
    this.skipWs();
    const begin = this.position();
    const ch = this.peekChar();

    if (ch === "{") {
      const props = this.parsePropertiesBlock();
      return { value: null, properties: props, span: { begin, end: this.position() } };
    }

    const { value, end } = this.parseEqValue();

    this.skipWs();
    if (this.peekChar() === "{") {
      const props = this.parsePropertiesBlock();
      return { value, properties: props, span: { begin, end: this.position() } };
    }
    return { value, properties: null, span: { begin, end } };
  }

  // ── Properties Block ────────────────────────────────────────────

  private parsePropertiesBlock(): Statement[] {
    const begin = this.position();
    this.expectChar("{");
    this.enterNesting(begin);

    const stmts: Statement[] = [];
    for (;;) {
      this.skipWsAndCommas();
      if (this.eatChar("}")) break;
      if (this.pos >= this.input.length) {
        throw this.errorSpan("Unclosed '{'", begin);
      }
      stmts.push(this.parseStatement());
    }

    this.nesting--;
    return stmts;
  }

  // ── References ──────────────────────────────────────────────────

  private parseReference(): Reference {
    this.expectChar("$");

    let ups = 0;
    while (this.peekChar() === "^") {
      this.advance(1);
      ups++;
    }

    // Relative refs ($^, $^^, etc.) require a dot before the path.
    // If no dot follows, the reference targets the ancestor itself (empty path).
    if (ups > 0) {
      if (this.peekChar() !== ".") {
        return { kind: "reference", ups, path: [] };
      }
      this.advance(1);
    }

    const path: RefPathSegment[] = [];
    do {
      path.push({ kind: "name", name: this.parseIdentifier() });
      if (this.eatChar("[")) {
        path.push(this.parseRefIndex());
        if (!this.eatChar("]")) throw this.errorPoint(INDEX_FORM);
      }
    } while (this.eatChar("."));

    return { kind: "reference", ups, path };
  }

  private parseRefIndex(): RefPathSegment {
    const start = this.pos;
    this.pos = this.digitsEnd(start);
    if (this.pos === start) {
      throw this.errorPoint(INDEX_FORM);
    }
    // Any number of digits is legal; one too large for a double is past the end of every array.
    const written = this.input.substring(start, this.pos);
    return { kind: "index", index: Number(written), written };
  }
}

/** Check if a character is valid in a bare string / identifier. */
function isBareChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    code === 0x5f || // _
    (code >= 0x00c0 && code <= 0x024f && code !== 0x00d7 && code !== 0x00f7) || // Latin letters; × and ÷ sit among them
    (code >= 0x1e00 && code <= 0x1eff) // Latin Extended Additional
  );
}

const INDEX_FORM = "An index is written [0], with only digits between the brackets";
const DATE_FORM = "A date is written @YYYY-MM-DD";
const TIME_FORM =
  "A time is written T and HH:MM, then optionally :SS, a fraction of a second, and Z or an offset such as +05:00";

function isLineEnd(ch: string | undefined): boolean {
  return ch === "\r" || ch === "\n";
}

/** How many spaces and tabs `line` starts with. */
function leadingBlanks(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === " " || line[n] === "\t")) n++;
  return n;
}

/** True when `line` is `>>>` with nothing around it but spaces and tabs. */
function isHeredocClose(line: string): boolean {
  const start = leadingBlanks(line);
  if (!line.startsWith(">>>", start)) return false;
  for (let i = start + 3; i < line.length; i++) {
    if (line[i] !== " " && line[i] !== "\t") return false;
  }
  return true;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** How a reference is written in source, with names that are not bare identifiers in backticks. */
export function formatReference(ref: Reference): string {
  let s = "$" + "^".repeat(ref.ups);
  ref.path.forEach((seg, i) => {
    if (seg.kind === "index") {
      s += `[${seg.written}]`;
    } else {
      if (i > 0 || ref.ups > 0) s += ".";
      s += isBareName(seg.name) ? seg.name : backtickName(seg.name);
    }
  });
  return s;
}

const BACKTICK_ESCAPES = new Map([
  ["\\", "\\\\"],
  ["`", "\\`"],
  ["\n", "\\n"],
  ["\r", "\\r"],
  ["\t", "\\t"],
  ["\b", "\\b"],
  ["\f", "\\f"],
]);

/** `name` as a backtick string that reads back as it, every control character escaped. */
function backtickName(name: string): string {
  const escaped = name.replace(
    /[\\`\u0000-\u001f]/g,
    (ch) => BACKTICK_ESCAPES.get(ch) ?? "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")
  );
  return "`" + escaped + "`";
}

function isBareName(name: string): boolean {
  if (name.length === 0) return false;
  for (let i = 0; i < name.length; i++) {
    if (!isBareChar(name[i])) return false;
  }
  return true;
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

/** Milliseconds since the epoch of a date and time in UTC, for any four-digit year. */
function utcTime(
  year: number, month: number, day: number,
  hour: number, minute: number, second: number, millisecond: number
): number {
  // Not Date.UTC, which reads years 0 to 99 as 1900 to 1999.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date.getTime();
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x46) || // A-F
    (code >= 0x61 && code <= 0x66) // a-f
  );
}

/**
 * Parse a MOTLY input string into a list of statements. A syntax error is
 * thrown as a `MOTLYError` carrying `parseId`.
 */
export function parse(input: string, parseId: number): Statement[] {
  const parser = new Parser(input, parseId);
  return parser.parseStatements();
}

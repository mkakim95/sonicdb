use super::super::results::{Cell, ColumnDescriptor, MAX_COLUMNS};
const MAX_BUFFER: usize = 8 * 1024 * 1024;
#[derive(Debug, Clone)]
enum Type {
    Int(usize, bool),
    Float(usize),
    String,
    Fixed(usize),
    Nullable(Box<Type>),
    Array(Box<Type>),
    Tuple(Vec<Type>),
    Map(Box<Type>, Box<Type>),
    Decimal(usize, usize),
    Date(usize, bool),
    Timestamp(usize, usize),
    Enum(usize, Vec<(i16, String)>),
    Uuid,
    Ipv4,
    Ipv6,
    Nothing,
}
impl Type {
    fn parse(input: &str) -> Result<Self, String> {
        if input.len() > 4096 {
            return Err("ClickHouse type declaration is too long.".into());
        }
        let mut p = Parser { input, pos: 0 };
        let ty = p.ty(0)?;
        p.space();
        if p.pos != input.len() {
            return Err("Trailing ClickHouse type declaration.".into());
        }
        Ok(ty)
    }
    fn zero_width(&self) -> bool {
        match self {
            Self::Nothing => true,
            Self::Tuple(fields) => fields.iter().all(Self::zero_width),
            _ => false,
        }
    }
    fn nullable(&self) -> bool {
        matches!(self, Self::Nullable(_) | Self::Nothing)
    }
}
struct Parser<'a> {
    input: &'a str,
    pos: usize,
}
impl Parser<'_> {
    fn space(&mut self) {
        while self
            .input
            .as_bytes()
            .get(self.pos)
            .is_some_and(u8::is_ascii_whitespace)
        {
            self.pos += 1;
        }
    }
    fn eat(&mut self, c: u8) -> bool {
        self.space();
        if self.input.as_bytes().get(self.pos) == Some(&c) {
            self.pos += 1;
            true
        } else {
            false
        }
    }
    fn expect(&mut self, c: u8) -> Result<(), String> {
        if self.eat(c) {
            Ok(())
        } else {
            Err("Malformed ClickHouse type declaration.".into())
        }
    }
    fn word(&mut self) -> Result<String, String> {
        self.space();
        let start = self.pos;
        while self
            .input
            .as_bytes()
            .get(self.pos)
            .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
        {
            self.pos += 1;
        }
        if start == self.pos {
            return Err("Expected ClickHouse type or field name.".into());
        }
        Ok(self.input[start..self.pos].into())
    }
    fn number(&mut self) -> Result<usize, String> {
        self.word()?
            .parse()
            .map_err(|_| "Invalid ClickHouse type parameter.".into())
    }
    fn quoted(&mut self) -> Result<String, String> {
        self.space();
        let quote = *self
            .input
            .as_bytes()
            .get(self.pos)
            .ok_or("Missing quoted type parameter.")?;
        if quote != b'\'' && quote != b'`' {
            return Err("Expected quoted type parameter.".into());
        }
        self.pos += 1;
        let mut bytes = Vec::new();
        loop {
            let b = *self
                .input
                .as_bytes()
                .get(self.pos)
                .ok_or("Unclosed quoted type parameter.")?;
            self.pos += 1;
            if b == quote {
                break;
            }
            if b == b'\\' {
                let escaped = *self
                    .input
                    .as_bytes()
                    .get(self.pos)
                    .ok_or("Invalid quoted escape.")?;
                self.pos += 1;
                bytes.push(match escaped {
                    b'n' => b'\n',
                    b't' => b'\t',
                    b'r' => b'\r',
                    _ => escaped,
                });
            } else {
                bytes.push(b);
            }
        }
        String::from_utf8(bytes).map_err(|_| "Invalid type UTF-8.".into())
    }
    fn ty(&mut self, depth: usize) -> Result<Type, String> {
        if depth >= 32 {
            return Err("ClickHouse type nesting exceeds 32 levels.".into());
        }
        let name = self.word()?;
        if name.starts_with("UInt") || name.starts_with("Int") {
            let signed = name.starts_with("Int");
            let bits = name[if signed { 3 } else { 4 }..]
                .parse::<usize>()
                .map_err(|_| "Unsupported integer type.")?;
            if ![8, 16, 32, 64, 128, 256].contains(&bits) {
                return Err("Unsupported integer width.".into());
            }
            return Ok(Type::Int(bits / 8, signed));
        }
        let t = match name.as_str() {
            "Bool" => Type::Int(1, false),
            "Float32" => Type::Float(4),
            "Float64" => Type::Float(8),
            "String" => Type::String,
            "UUID" => Type::Uuid,
            "IPv4" => Type::Ipv4,
            "IPv6" => Type::Ipv6,
            "Nothing" => Type::Nothing,
            "FixedString" => {
                self.expect(b'(')?;
                let n = self.number()?;
                self.expect(b')')?;
                if n == 0 || n > MAX_BUFFER {
                    return Err("FixedString exceeds decoder limit.".into());
                }
                Type::Fixed(n)
            }
            "Nullable" | "LowCardinality" | "Array" => {
                self.expect(b'(')?;
                let inner = self.ty(depth + 1)?;
                self.expect(b')')?;
                match name.as_str() {
                    "Nullable" => Type::Nullable(Box::new(inner)),
                    "Array" => Type::Array(Box::new(inner)),
                    _ => inner,
                }
            }
            "Tuple" | "Nested" => {
                self.expect(b'(')?;
                let mut fields = Vec::new();
                if !self.eat(b')') {
                    loop {
                        if fields.len() >= MAX_COLUMNS {
                            return Err("Too many tuple fields.".into());
                        }
                        self.space();
                        let saved = self.pos;
                        let field =
                            if matches!(self.input.as_bytes().get(self.pos), Some(b'`' | b'\'')) {
                                self.quoted()?;
                                self.ty(depth + 1)?
                            } else {
                                match self.ty(depth + 1) {
                                    Ok(t) => {
                                        self.space();
                                        if matches!(
                                            self.input.as_bytes().get(self.pos),
                                            Some(b',' | b')')
                                        ) {
                                            t
                                        } else {
                                            self.pos = saved;
                                            self.word()?;
                                            self.ty(depth + 1)?
                                        }
                                    }
                                    Err(_) => {
                                        self.pos = saved;
                                        self.word()?;
                                        self.ty(depth + 1)?
                                    }
                                }
                            };
                        fields.push(field);
                        if self.eat(b')') {
                            break;
                        }
                        self.expect(b',')?;
                    }
                }
                let tuple = Type::Tuple(fields);
                if name == "Nested" {
                    Type::Array(Box::new(tuple))
                } else {
                    tuple
                }
            }
            "Map" => {
                self.expect(b'(')?;
                let key = self.ty(depth + 1)?;
                self.expect(b',')?;
                let value = self.ty(depth + 1)?;
                self.expect(b')')?;
                Type::Map(Box::new(key), Box::new(value))
            }
            "Decimal" | "Decimal32" | "Decimal64" | "Decimal128" | "Decimal256" => {
                self.expect(b'(')?;
                let (precision, scale) = if name == "Decimal" {
                    let p = self.number()?;
                    self.expect(b',')?;
                    (p, self.number()?)
                } else {
                    (
                        match name.as_str() {
                            "Decimal32" => 9,
                            "Decimal64" => 18,
                            "Decimal128" => 38,
                            _ => 76,
                        },
                        self.number()?,
                    )
                };
                self.expect(b')')?;
                if precision == 0 || precision > 76 || scale > precision {
                    return Err("Invalid Decimal precision/scale.".into());
                }
                Type::Decimal(
                    if precision <= 9 {
                        4
                    } else if precision <= 18 {
                        8
                    } else if precision <= 38 {
                        16
                    } else {
                        32
                    },
                    scale,
                )
            }
            "Date" => Type::Date(2, false),
            "Date32" => Type::Date(4, true),
            "DateTime" | "DateTime64" => {
                let mut scale = 0;
                if name == "DateTime64" {
                    self.expect(b'(')?;
                    scale = self.number()?;
                    if scale > 9 {
                        return Err("Invalid DateTime64 precision.".into());
                    }
                    if self.eat(b',') {
                        self.quoted()?;
                    }
                    self.expect(b')')?;
                } else if self.eat(b'(') {
                    self.quoted()?;
                    self.expect(b')')?;
                }
                Type::Timestamp(if name == "DateTime64" { 8 } else { 4 }, scale)
            }
            "Enum8" | "Enum16" => {
                self.expect(b'(')?;
                let mut variants = Vec::new();
                loop {
                    if variants.len() > 1024 {
                        return Err("Too many enum values.".into());
                    }
                    let label = self.quoted()?;
                    self.expect(b'=')?;
                    let negative = self.eat(b'-');
                    let value = i64::try_from(self.number()?).map_err(|_| "Invalid enum value.")?;
                    let value = if negative { -value } else { value };
                    if value < i16::MIN as i64
                        || value > i16::MAX as i64
                        || (name == "Enum8" && !(-128..=127).contains(&value))
                    {
                        return Err("Invalid enum value.".into());
                    }
                    variants.push((value as i16, label));
                    if self.eat(b')') {
                        break;
                    }
                    self.expect(b',')?;
                }
                Type::Enum(if name == "Enum8" { 1 } else { 2 }, variants)
            }
            _ => return Err(format!("Unsupported ClickHouse result type: {name}.")),
        };
        Ok(t)
    }
}
#[derive(Debug)]
enum DecodeError {
    NeedMore,
    Invalid(&'static str),
}
type DResult<T> = Result<T, DecodeError>;
struct Cursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}
impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> DResult<&'a [u8]> {
        if n > MAX_BUFFER {
            return Err(DecodeError::Invalid(
                "ClickHouse value exceeds the 8 MiB decode batch limit.",
            ));
        }
        let end = self
            .pos
            .checked_add(n)
            .ok_or(DecodeError::Invalid("Invalid binary length."))?;
        if end > self.bytes.len() {
            return Err(DecodeError::NeedMore);
        }
        let bytes = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(bytes)
    }
    fn varint(&mut self) -> DResult<usize> {
        let mut value = 0u64;
        for shift in (0..70).step_by(7) {
            let byte = self.take(1)?[0];
            if shift == 63 && byte > 1 {
                return Err(DecodeError::Invalid("Malformed varint."));
            }
            value |= u64::from(byte & 127) << shift;
            if byte & 128 == 0 {
                return usize::try_from(value)
                    .map_err(|_| DecodeError::Invalid("Binary length overflow."));
            }
        }
        Err(DecodeError::Invalid("Malformed varint."))
    }
    fn string(&mut self) -> DResult<&'a [u8]> {
        let n = self.varint()?;
        self.take(n)
    }
    fn skip(&mut self, ty: &Type, items: &mut usize) -> DResult<()> {
        *items += 1;
        if *items > 100_000 {
            return Err(DecodeError::Invalid(
                "Nested value exceeds 100,000 elements.",
            ));
        }
        match ty {
            Type::Int(n, _)
            | Type::Float(n)
            | Type::Fixed(n)
            | Type::Decimal(n, _)
            | Type::Date(n, _)
            | Type::Timestamp(n, _)
            | Type::Enum(n, _) => {
                self.take(*n)?;
            }
            Type::String => {
                self.string()?;
            }
            Type::Uuid | Type::Ipv6 => {
                self.take(16)?;
            }
            Type::Ipv4 => {
                self.take(4)?;
            }
            Type::Nullable(inner) => match self.take(1)?[0] {
                0 => self.skip(inner, items)?,
                1 => {}
                _ => return Err(DecodeError::Invalid("Invalid nullable flag.")),
            },
            Type::Array(inner) => {
                let count = self.varint()?;
                if count > 100_000 {
                    return Err(DecodeError::Invalid("Array length exceeds limit."));
                }
                for _ in 0..count {
                    self.skip(inner, items)?;
                }
            }
            Type::Map(key, value) => {
                let count = self.varint()?;
                if count > 50_000 {
                    return Err(DecodeError::Invalid("Map length exceeds limit."));
                }
                for _ in 0..count {
                    self.skip(key, items)?;
                    self.skip(value, items)?;
                }
            }
            Type::Tuple(fields) => {
                for field in fields {
                    self.skip(field, items)?;
                }
            }
            Type::Nothing => {}
        }
        Ok(())
    }
    fn cell(&mut self, ty: &Type) -> DResult<Cell> {
        Ok(match ty {
            Type::Nothing => Cell::Null,
            Type::Nullable(inner) => match self.take(1)?[0] {
                0 => self.cell(inner)?,
                1 => Cell::Null,
                _ => return Err(DecodeError::Invalid("Invalid nullable flag.")),
            },
            Type::Int(n, signed) => Cell::Text(integer(self.take(*n)?, *signed)),
            Type::Decimal(n, scale) => Cell::Text(decimal(integer(self.take(*n)?, true), *scale)),
            Type::String => {
                let b = self.string()?;
                match std::str::from_utf8(b) {
                    Ok(s) => Cell::Text(s.into()),
                    Err(_) => Cell::Binary(b.into()),
                }
            }
            Type::Fixed(n) => Cell::Binary(self.take(*n)?.into()),
            // Epoch ticks plus scale and timezone in native type retain exact timestamp semantics.
            Type::Timestamp(n, scale) => {
                let raw = integer(self.take(*n)?, *n == 8);
                Cell::Text(format!("{} seconds since Unix epoch", decimal(raw, *scale)))
            }
            Type::Date(n, signed) => Cell::Text(format!(
                "{} days since Unix epoch",
                integer(self.take(*n)?, *signed)
            )),
            Type::Float(n) => {
                let b = self.take(*n)?;
                let value = if *n == 4 {
                    f32::from_le_bytes(b.try_into().unwrap()).to_string()
                } else {
                    f64::from_le_bytes(b.try_into().unwrap()).to_string()
                };
                Cell::Text(value)
            }
            Type::Enum(n, variants) => {
                let b = self.take(*n)?;
                let value = if *n == 1 {
                    b[0] as i8 as i16
                } else {
                    i16::from_le_bytes(b.try_into().unwrap())
                };
                if !variants.iter().any(|(v, _)| *v == value) {
                    return Err(DecodeError::Invalid("Unknown enum value."));
                }
                Cell::Text(value.to_string())
            }
            Type::Ipv4 => {
                let b = self.take(4)?;
                Cell::Text(
                    std::net::Ipv4Addr::from(u32::from_le_bytes(b.try_into().unwrap())).to_string(),
                )
            }
            Type::Ipv6 => Cell::Text(
                std::net::Ipv6Addr::from(<[u8; 16]>::try_from(self.take(16)?).unwrap()).to_string(),
            ),
            // Preserve exact engine-native bytes for UUID/nested values, including element null flags.
            _ => {
                let start = self.pos;
                self.skip(ty, &mut 0)?;
                Cell::Binary(self.bytes[start..self.pos].into())
            }
        })
    }
}
fn integer(bytes: &[u8], signed: bool) -> String {
    // Every width up to 64 bits fits a native integer, and those are nearly all
    // of what a result holds: Int8–Int64, Date, DateTime and the two narrower
    // Decimals. Only 128- and 256-bit values need the digit-by-digit path.
    if bytes.len() <= 8 {
        let negative = signed && bytes.last().is_some_and(|v| v & 128 != 0);
        // Sign-extended into all eight bytes, so a narrow negative stays one.
        let mut wide = [if negative { 0xff } else { 0 }; 8];
        wide[..bytes.len()].copy_from_slice(bytes);
        return if negative {
            i64::from_le_bytes(wide).to_string()
        } else {
            u64::from_le_bytes(wide).to_string()
        };
    }
    wide_integer(bytes, signed)
}
/// Any width, one base-256 digit at a time.
fn wide_integer(bytes: &[u8], signed: bool) -> String {
    let negative = signed && bytes.last().is_some_and(|v| v & 128 != 0);
    let mut magnitude = bytes.to_vec();
    if negative {
        let mut carry = 1u16;
        for b in &mut magnitude {
            let n = (!*b) as u16 + carry;
            *b = n as u8;
            carry = n >> 8;
        }
    }
    let mut digits = vec![0u8];
    for b in magnitude.iter().rev() {
        let mut carry = *b as u16;
        for d in &mut digits {
            let n = *d as u16 * 256 + carry;
            *d = (n % 10) as u8;
            carry = n / 10;
        }
        while carry > 0 {
            digits.push((carry % 10) as u8);
            carry /= 10;
        }
    }
    let mut out = String::new();
    if negative {
        out.push('-');
    }
    for digit in digits.into_iter().rev() {
        out.push((b'0' + digit) as char);
    }
    out
}
fn decimal(mut digits: String, scale: usize) -> String {
    if scale == 0 {
        return digits;
    }
    let negative = digits.starts_with('-');
    let prefix = usize::from(negative);
    while digits.len() - prefix <= scale {
        digits.insert(prefix, '0');
    }
    digits.insert(digits.len() - scale, '.');
    digits
}
pub enum Event {
    Columns(Vec<ColumnDescriptor>),
    Row(Vec<Cell>),
}
#[derive(Default)]
pub struct Decoder {
    buffer: Vec<u8>,
    types: Option<Vec<Type>>,
    pub rows: u64,
    stopped: bool,
}
impl Decoder {
    pub fn feed(
        &mut self,
        bytes: &[u8],
        emit: &mut impl FnMut(Event) -> bool,
    ) -> Result<(), String> {
        if self.stopped {
            return Ok(());
        }
        for chunk in bytes.chunks(65536) {
            if self.buffer.len() + chunk.len() > MAX_BUFFER {
                return Err("ClickHouse decode batch exceeds 8 MiB.".into());
            }
            self.buffer.extend_from_slice(chunk);
            // Rows are read forward from `start` and the consumed prefix is
            // dropped once per chunk. Dropping it after every row moved the
            // rest of the chunk each time, which is quadratic in the rows a
            // chunk holds: ~1,600 copies of up to 64 KiB for narrow rows.
            let mut start = 0;
            loop {
                let mut cursor = Cursor {
                    bytes: &self.buffer[start..],
                    pos: 0,
                };
                let decoded = if let Some(types) = &self.types {
                    let mut row = Vec::with_capacity(types.len());
                    let result = (|| {
                        for ty in types {
                            row.push(cursor.cell(ty)?);
                        }
                        Ok(())
                    })();
                    result.map(|_| Event::Row(row))
                } else {
                    (|| {
                        let count = cursor.varint()?;
                        if count == 0 || count > MAX_COLUMNS {
                            return Err(DecodeError::Invalid("Invalid ClickHouse column count."));
                        }
                        let mut names = Vec::with_capacity(count);
                        for _ in 0..count {
                            let b = cursor.string()?;
                            if b.len() > 4096 {
                                return Err(DecodeError::Invalid("Column name is too long."));
                            }
                            names.push(
                                std::str::from_utf8(b)
                                    .map_err(|_| {
                                        DecodeError::Invalid("Invalid UTF-8 column name.")
                                    })?
                                    .to_string(),
                            );
                        }
                        let mut columns = Vec::with_capacity(count);
                        let mut types = Vec::with_capacity(count);
                        for name in names {
                            let b = cursor.string()?;
                            let native = std::str::from_utf8(b)
                                .map_err(|_| DecodeError::Invalid("Invalid UTF-8 type."))?;
                            let ty = Type::parse(native).map_err(|_| {
                                DecodeError::Invalid("Unsupported or malformed ClickHouse type.")
                            })?;
                            columns.push(ColumnDescriptor {
                                name,
                                native_type: native.into(),
                                native_type_id: None,
                                type_modifier: None,
                                nullable: Some(ty.nullable()),
                                representation: "textOrBinary".into(),
                            });
                            types.push(ty);
                        }
                        if types.iter().all(Type::zero_width) {
                            return Err(DecodeError::Invalid(
                                "Zero-width ClickHouse row schemas cannot be framed safely.",
                            ));
                        }
                        self.types = Some(types);
                        Ok(Event::Columns(columns))
                    })()
                };
                match decoded {
                    Err(DecodeError::NeedMore) => break,
                    Err(DecodeError::Invalid(message)) => return Err(message.into()),
                    Ok(event) => {
                        let consumed = cursor.pos;
                        if consumed == 0 {
                            return Err(
                                "Zero-width ClickHouse rows cannot be framed safely.".into()
                            );
                        }
                        if matches!(event, Event::Row(_)) {
                            self.rows += 1;
                        }
                        let keep = emit(event);
                        start += consumed;
                        if !keep {
                            self.stopped = true;
                            self.buffer = Vec::new();
                            return Ok(());
                        }
                    }
                }
                if start == self.buffer.len() {
                    break;
                }
            }
            self.buffer.drain(..start);
        }
        Ok(())
    }
    pub fn finish(&self) -> Result<(), String> {
        if self.stopped || (self.types.is_some() && self.buffer.is_empty()) {
            Ok(())
        } else {
            Err("ClickHouse binary response ended in a partial header or value.".into())
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_nested_types_and_rejects_unbounded_or_unknown_declarations() {
        for ty in [
            "Map(LowCardinality(String), Nullable(DateTime64(9, 'UTC')))",
            "Tuple(x UInt64, y Array(Nullable(Decimal(38, 9))))",
            "Nested(x Int64, y String)",
            "Enum8('a' = 1, 'b' = -1)",
        ] {
            assert!(Type::parse(ty).is_ok(), "{ty}");
        }
        for ty in [
            "Unknown",
            "Array(UInt64",
            "UInt64 trailing",
            "Decimal(80, 2)",
            "DateTime64(10)",
            "FixedString(999999999999999999999)",
        ] {
            assert!(Type::parse(ty).is_err(), "{ty}");
        }
        assert!(Type::parse(&format!("{}UInt8{}", "Array(".repeat(40), ")".repeat(40))).is_err());
    }
    #[test]
    fn exact_wide_integers_decimals_null_and_fragmented_rows() {
        let mut decoder = Decoder::default();
        let mut wire = vec![3];
        for s in ["u", "d", "n", "UInt256", "Decimal64(3)", "Nullable(String)"] {
            wire.push(s.len() as u8);
            wire.extend(s.as_bytes());
        }
        wire.extend([255; 32]);
        wire.extend((-12345i64).to_le_bytes());
        wire.push(1);
        let mut rows = Vec::new();
        for byte in wire {
            decoder
                .feed(&[byte], &mut |event| {
                    if let Event::Row(row) = event {
                        rows.push(row);
                    }
                    true
                })
                .unwrap();
        }
        decoder.finish().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            text(&rows[0][0]),
            "115792089237316195423570985008687907853269984665640564039457584007913129639935"
        );
        assert_eq!(text(&rows[0][1]), "-12.345");
        assert!(matches!(rows[0][2], Cell::Null));
    }
    fn text(cell: &Cell) -> &str {
        if let Cell::Text(v) = cell {
            v
        } else {
            panic!("expected text")
        }
    }
    #[test]
    fn rejects_partial_value_and_malformed_varint() {
        let mut d = Decoder::default();
        d.feed(
            &[1, 1, b'x', 6, b'U', b'I', b'n', b't', b'6', b'4', 1],
            &mut |_| true,
        )
        .unwrap();
        assert!(d.finish().is_err());
        let mut d = Decoder::default();
        assert!(d.feed(&[255; 11], &mut |_| true).is_err());
    }
}

#[cfg(test)]
mod scalar_tests {
    use super::*;
    #[test]
    fn signed_256_decimal_zero_negative_timestamp_and_nested_null_bytes_are_exact() {
        let mut raw = [0u8; 32];
        raw[31] = 128;
        assert_eq!(
            integer(&raw, true),
            "-57896044618658097711785492504343953926634992332820282019728792003956564819968"
        );
        assert_eq!(decimal("-1".into(), 9), "-0.000000001");
        assert_eq!(decimal("0".into(), 3), "0.000");
        let mut c = Cursor {
            bytes: &[2, 1, 0, 7],
            pos: 0,
        };
        let cell = c
            .cell(&Type::parse("Array(Nullable(UInt8))").unwrap())
            .unwrap();
        assert!(matches!(cell,Cell::Binary(bytes) if bytes==[2,1,0,7]));
        let mut c = Cursor {
            bytes: &[2],
            pos: 0,
        };
        assert!(c.cell(&Type::parse("Nullable(UInt8)").unwrap()).is_err());
        let mut c = Cursor {
            bytes: &[255, 255, 255, 255, 255, 255, 255, 255],
            pos: 0,
        };
        assert!(
            matches!(c.cell(&Type::parse("DateTime64(9, 'UTC')").unwrap()).unwrap(),Cell::Text(s) if s=="-0.000000001 seconds since Unix epoch")
        );
    }
    #[test]
    fn malformed_lengths_and_types_fail_without_panicking() {
        for input in [
            "Enum8('x'=18446744073709551615)",
            "Tuple(x Unknown)",
            "Array(Array(Unknown))",
        ] {
            assert!(Type::parse(input).is_err());
        }
        let mut c = Cursor {
            bytes: &[255, 255, 255, 127],
            pos: 0,
        };
        assert!(c.cell(&Type::String).is_err());
        let mut seed = 12345u64;
        for _ in 0..500 {
            let mut data = vec![0; 128];
            for byte in &mut data {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                *byte = (seed >> 32) as u8;
            }
            let mut d = Decoder::default();
            let _ = d.feed(&data, &mut |_| true);
            let _ = d.finish();
        }
    }
}

#[cfg(test)]
mod framing_tests {
    use super::*;
    #[test]
    fn header_only_zero_width_schema_cannot_prove_row_count() {
        for native in ["Tuple()", "Tuple(Tuple(), Nothing)", "Nothing"] {
            let mut wire = vec![1, 1, b'x', native.len() as u8];
            wire.extend(native.as_bytes());
            let mut d = Decoder::default();
            assert!(d.feed(&wire, &mut |_| true).is_err(), "{native}");
        }
    }
}

#[cfg(test)]
mod throughput_tests {
    use super::*;

    #[test]
    fn native_integers_format_exactly_as_the_digit_path_does() {
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        for width in [1usize, 2, 4, 8] {
            let mut cases: Vec<Vec<u8>> = vec![
                vec![0; width],
                vec![0xff; width],
                [vec![0; width - 1], vec![0x80]].concat(),
                [vec![0xff; width - 1], vec![0x7f]].concat(),
                [vec![1], vec![0; width - 1]].concat(),
            ];
            for _ in 0..2000 {
                seed = seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                cases.push(seed.to_le_bytes()[..width].to_vec());
            }
            for bytes in cases {
                for signed in [false, true] {
                    assert_eq!(
                        integer(&bytes, signed),
                        wide_integer(&bytes, signed),
                        "{bytes:?} signed={signed}"
                    );
                }
            }
        }
        assert_eq!(integer(&i64::MIN.to_le_bytes(), true), i64::MIN.to_string());
        assert_eq!(
            integer(&u64::MAX.to_le_bytes(), false),
            u64::MAX.to_string()
        );
        assert_eq!(integer(&[0x80], true), "-128");
    }

    /// Many rows to a chunk, rows straddling the decoder's own 64 KiB split
    /// and the caller's chunks, and a stop in the middle of a chunk.
    #[test]
    fn rows_are_read_forward_across_every_chunk_boundary() {
        let mut wire = vec![2, 1, b'n', 1, b's', 6];
        wire.extend(b"UInt32");
        wire.push(6);
        wire.extend(b"String");
        let expected: Vec<(String, String)> = (0..20_000u32)
            .map(|i| (i.to_string(), "x".repeat(i as usize % 23)))
            .collect();
        for (n, s) in &expected {
            wire.extend(n.parse::<u32>().unwrap().to_le_bytes());
            wire.push(s.len() as u8);
            wire.extend(s.as_bytes());
        }
        assert!(wire.len() > 3 * 65536);
        for piece in [wire.len(), 65536 + 7, 4093, 7] {
            let mut decoder = Decoder::default();
            let mut rows = Vec::new();
            for part in wire.chunks(piece) {
                decoder
                    .feed(part, &mut |event| {
                        if let Event::Row(row) = event {
                            let [Cell::Text(n), Cell::Text(s)] = &row[..] else {
                                panic!("unexpected cells")
                            };
                            rows.push((n.clone(), s.clone()));
                        }
                        true
                    })
                    .unwrap();
            }
            decoder.finish().unwrap();
            assert_eq!(rows, expected, "pieces of {piece} bytes");
        }
        let mut decoder = Decoder::default();
        let mut seen = 0;
        let mut emit = |event: Event| {
            if matches!(event, Event::Row(_)) {
                seen += 1;
            }
            seen < 1234
        };
        decoder.feed(&wire, &mut emit).unwrap();
        decoder.feed(&wire, &mut emit).unwrap();
        decoder.finish().unwrap();
        assert_eq!((seen, decoder.rows), (1234, 1234));
    }
}

#[cfg(test)]
mod measurement_tests {
    use super::*;
    use std::time::Instant;

    const ROWS: usize = 100_000;
    const ROUNDS: usize = 9;

    /// RowBinaryWithNamesAndTypes: a header, then `ROWS` rows from `row`.
    fn wire(columns: &[(&str, &str)], row: impl Fn(usize, &mut Vec<u8>)) -> Vec<u8> {
        let mut wire = vec![columns.len() as u8];
        for (name, _) in columns {
            wire.push(name.len() as u8);
            wire.extend(name.as_bytes());
        }
        for (_, native) in columns {
            wire.push(native.len() as u8);
            wire.extend(native.as_bytes());
        }
        for index in 0..ROWS {
            row(index, &mut wire);
        }
        wire
    }

    fn text(wire: &mut Vec<u8>, value: &str) {
        wire.push(value.len() as u8);
        wire.extend(value.as_bytes());
    }

    /// Decode `body` as it would arrive in `chunk`-byte HTTP chunks; p50/max ms.
    fn decode(body: &[u8], chunk: usize) -> serde_json::Value {
        let mut samples = Vec::new();
        for _ in 0..ROUNDS {
            let mut decoder = Decoder::default();
            let started = Instant::now();
            for part in body.chunks(chunk) {
                decoder.feed(part, &mut |_| true).unwrap();
            }
            samples.push(started.elapsed().as_secs_f64() * 1000.0);
            decoder.finish().unwrap();
            assert_eq!(decoder.rows, ROWS as u64);
        }
        samples.sort_by(f64::total_cmp);
        let round = |v: f64| (v * 100.0).round() / 100.0;
        serde_json::json!({
            "p50": round(samples[samples.len() / 2]),
            "max": round(samples[samples.len() - 1]),
        })
    }

    #[test]
    #[ignore = "measurement; run with --ignored --nocapture"]
    fn what_decoding_a_full_result_costs() {
        // The M1 acceptance fixture: an integer and 32 bytes of text.
        let narrow = wire(&[("id", "UInt64"), ("note", "String")], |i, w| {
            w.extend((i as u64).to_le_bytes());
            text(w, &format!("{i:032}"));
        });
        // A table as it usually looks: every integer-backed type the decoder
        // formats, next to some text.
        let typed = wire(
            &[
                ("id", "UInt64"),
                ("qty", "Int32"),
                ("ts", "DateTime"),
                ("amount", "Decimal(18, 2)"),
                ("note", "String"),
                ("flag", "Int8"),
            ],
            |i, w| {
                w.extend((i as u64 * 7919).to_le_bytes());
                w.extend(((i % 2001) as i32 - 1000).to_le_bytes());
                w.extend((1_700_000_000 + i as u32).to_le_bytes());
                w.extend((i as i64 * 12345 - 600_000_000).to_le_bytes());
                text(w, &format!("note {i:08}"));
                w.push((i % 256) as u8);
            },
        );
        let mut report = serde_json::Map::new();
        for (name, body) in [("narrow", &narrow), ("typed", &typed)] {
            report.insert(
                name.into(),
                serde_json::json!({
                    "bytes": body.len(),
                    "chunk_16k_ms": decode(body, 16 * 1024),
                    "chunk_64k_ms": decode(body, 64 * 1024),
                }),
            );
        }
        report.insert("rows".into(), ROWS.into());
        report.insert("rounds".into(), ROUNDS.into());
        println!("{}", serde_json::Value::Object(report));
    }
}

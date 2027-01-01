use super::*;
use chrono::{Local, TimeZone};
use csv_core::ReadRecordResult;
use std::io::{BufRead, Read};

pub const HEADER: [&str; 12] = [
    "timestamp",
    "channel",
    "direction",
    "arbitration_id_hex",
    "is_extended",
    "is_fd",
    "dlc",
    "data_hex",
    "is_remote",
    "is_error",
    "bitrate_switch",
    "error_state_indicator",
];
pub struct Csv {
    file: BufReader<File>,
    parser: csv_core::Reader,
    buf: [u8; 8192],
    ends: [usize; 64],
    cols: [usize; 12],
}
impl Csv {
    pub fn new(file: BufReader<File>) -> io::Result<Box<Self>> {
        let mut s = Box::new(Self {
            file,
            parser: csv_core::Reader::new(),
            buf: [0; 8192],
            ends: [0; 64],
            cols: [usize::MAX; 12],
        });
        if let Some(n) = s.record()? {
            for i in 0..n {
                let field = s.field(i)?;
                if let Some(j) = HEADER.iter().position(|&x| x == field) {
                    s.cols[j] = i
                }
            }
            if s.cols[0] == usize::MAX || s.cols[3] == usize::MAX {
                return Err(invalid("Missing CSV timestamp or arbitration_id_hex"));
            }
        }
        Ok(s)
    }
    fn field(&self, i: usize) -> io::Result<&str> {
        let start = if i == 0 { 0 } else { self.ends[i - 1] };
        std::str::from_utf8(&self.buf[start..self.ends[i]])
            .map_err(|_| invalid("Invalid CSV encoding"))
    }
    fn record(&mut self) -> io::Result<Option<usize>> {
        let (mut pos, mut fields) = (0, 0);
        loop {
            let (status, read, written, count) = self.parser.read_record(
                self.file.fill_buf()?,
                &mut self.buf[pos..],
                &mut self.ends[fields..],
            );
            self.file.consume(read);
            pos += written;
            fields += count;
            match status {
                ReadRecordResult::Record => return Ok(Some(fields)),
                ReadRecordResult::End => return Ok(None),
                ReadRecordResult::InputEmpty => (),
                _ => return Err(invalid("CSV row too large")),
            }
        }
    }
    pub fn next(&mut self) -> io::Result<Option<Frame>> {
        let Some(n) = self.record()? else {
            return Ok(None);
        };
        let get = |i: usize, default: &'static str| -> io::Result<&str> {
            if self.cols[i] < n {
                let s = self.field(self.cols[i])?;
                if !s.is_empty() {
                    return Ok(s);
                }
            }
            Ok(default)
        };
        let flag = |i| -> io::Result<bool> { Ok(matches!(get(i, "")?, "1" | "true" | "True")) };
        let arb = get(3, "0")?;
        let arb = arb.trim();
        let id = if let Some(s) = arb.strip_prefix("0x").or_else(|| arb.strip_prefix("0X")) {
            u32::from_str_radix(s, 16)
        } else {
            arb.parse()
        }
        .map_err(|_| invalid("Invalid CSV ID"))?;
        let mut data = Vec::new();
        let mut nibble = None;
        for b in get(7, "")?.bytes().filter(|b| !b.is_ascii_whitespace()) {
            let v = (b as char)
                .to_digit(16)
                .ok_or_else(|| invalid("Invalid CSV data"))? as u8;
            if let Some(h) = nibble.take() {
                data.push(h * 16 + v)
            } else {
                nibble = Some(v)
            }
        }
        if nibble.is_some() {
            return Err(invalid("Incomplete CSV byte"));
        }
        Ok(Some(Frame {
            time: get(0, "0")?
                .trim()
                .parse()
                .map_err(|_| invalid("Invalid CSV timestamp"))?,
            channel: get(1, "CAN1")?.to_owned(),
            direction: get(2, "Rx")?.to_owned(),
            id,
            data,
            extended: flag(4)?,
            fd: flag(5)?,
            remote: flag(8)?,
            error: flag(9)?,
            brs: flag(10)?,
            esi: flag(11)?,
        }))
    }
}
fn hex(data: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(data.len() * 3);
    for b in data {
        if !s.is_empty() {
            s.push(' ')
        }
        write!(s, "{b:02X}").unwrap()
    }
    s
}
pub fn write_csv(w: &mut csv::Writer<File>, f: &Frame) -> io::Result<()> {
    let width = if f.extended { 8 } else { 3 };
    w.serialize((
        format!("{:.6}", f.time),
        &f.channel,
        &f.direction,
        format!("0x{:0width$X}", f.id),
        f.extended as u8,
        f.fd as u8,
        f.data.len(),
        hex(&f.data),
        f.remote as u8,
        f.error as u8,
        f.brs as u8,
        f.esi as u8,
    ))?;
    Ok(())
}
/// Line number, text, and how many frames since the last `take_skipped` came before the line.
pub type Skipped = (u64, String, usize);
pub struct Asc {
    file: BufReader<File>,
    line: String,
    base: u32,
    number: u64,
    in_header: bool,
    /// `Some` keeps lines without a frame for the caller. A damaged line is then not an error.
    skipped: Option<Vec<Skipped>>,
    frames_since_take: usize,
}
const MAX_LINE: usize = 65536;
const MAX_KEPT_LINES: usize = 4096;
const KEPT_CHARS: usize = 512;
impl Asc {
    pub fn new(file: BufReader<File>) -> Self {
        Self {
            file,
            line: String::new(),
            base: 16,
            number: 0,
            in_header: true,
            skipped: None,
            frames_since_take: 0,
        }
    }
    pub fn keep_skipped(&mut self) {
        self.skipped = Some(Vec::new())
    }
    pub fn take_skipped(&mut self) -> Vec<Skipped> {
        self.frames_since_take = 0;
        self.skipped
            .as_mut()
            .map(std::mem::take)
            .unwrap_or_default()
    }
    /// `None` is the end of the file, or a full list of skipped lines.
    pub fn next(&mut self) -> io::Result<Option<Frame>> {
        if self.skipped.is_some() {
            return self.next_tolerant();
        }
        loop {
            self.line.clear();
            let n = (&mut self.file)
                .take(MAX_LINE as u64 + 1)
                .read_line(&mut self.line)?;
            if n == 0 {
                return Ok(None);
            }
            if n > MAX_LINE {
                return Err(invalid("ASC line too long"));
            }
            if let Some(f) = self.parse_line() {
                return Ok(Some(f));
            }
        }
    }
    fn next_tolerant(&mut self) -> io::Result<Option<Frame>> {
        let mut raw = Vec::new();
        while self
            .skipped
            .as_ref()
            .is_some_and(|s| s.len() < MAX_KEPT_LINES)
        {
            raw.clear();
            let limit = MAX_LINE as u64 + 1;
            if (&mut self.file).take(limit).read_until(b'\n', &mut raw)? == 0 {
                return Ok(None);
            }
            self.number += 1;
            if raw.len() > MAX_LINE {
                while !raw.is_empty() && !raw.ends_with(b"\n") {
                    raw.clear();
                    (&mut self.file).take(limit).read_until(b'\n', &mut raw)?;
                }
                self.line = "\0".into();
            } else {
                self.line = String::from_utf8_lossy(&raw).into_owned();
            }
            if self.in_header {
                self.in_header = self.read_header_line();
            }
            if has_frame_layout(&self.line) {
                if let Some(mut f) = self.parse_line().filter(|f| f.check().is_ok()) {
                    if f.remote {
                        f.data.clear();
                        (f.brs, f.esi) = (false, false);
                    }
                    self.frames_since_take += 1;
                    return Ok(Some(f));
                }
            }
            let text = self.line.chars().take(KEPT_CHARS).collect();
            if let Some(skipped) = &mut self.skipped {
                skipped.push((self.number, text, self.frames_since_take))
            }
        }
        Ok(None)
    }
    /// Like python-can, which reads the number base only above the first other line.
    fn read_header_line(&mut self) -> bool {
        let line = self.line.trim().to_ascii_lowercase();
        let mut fields = line.split_ascii_whitespace();
        match fields.next() {
            Some("base") => {
                let base = fields.next().unwrap_or("");
                if base.starts_with("dec") {
                    self.base = 10
                } else if base.starts_with("hex") {
                    self.base = 16
                } else {
                    return false;
                }
                true
            }
            Some("date") => fields.count() >= 2,
            _ => line.starts_with("//"),
        }
    }
    fn parse_line(&mut self) -> Option<Frame> {
        let mut fields = self.line.split_ascii_whitespace();
        let first = fields.next()?;
        if first.eq_ignore_ascii_case("base") {
            self.base = if fields.next().is_some_and(|s| s.eq_ignore_ascii_case("dec")) {
                10
            } else {
                16
            };
            return None;
        }
        let time = first.parse().ok()?;
        let ch = fields.next()?;
        let fd = ch == "CANFD";
        let channel = (if fd { fields.next() } else { Some(ch) })?
            .parse::<u16>()
            .ok()?;
        parse_asc(time, channel, fd, fields, self.base)
    }
}
/// Strict check of the fixed fields, so that a damaged line does not become a frame.
/// `_ASC_FRAME` in recording_reader.py is the same rule.
fn has_frame_layout(line: &str) -> bool {
    let mut fields = line.split_ascii_whitespace();
    let mut next = || fields.next().unwrap_or("");
    let direction = |s: &str| matches!(s, "Rx" | "Tx" | "TxRq");
    let marker = |s: &str| matches!(s, "d" | "D" | "r" | "R");
    let bit = |s: &str| matches!(s, "0" | "1");
    let hex = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit());
    let id = |s: &str| hex(s.strip_suffix(['x', 'X']).unwrap_or(s));
    let number = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let channel_number = |s: &str| number(s) && s.len() < 5;
    let error = |s: &str| {
        s.get(..10)
            .is_some_and(|s| s.eq_ignore_ascii_case("ErrorFrame"))
    };
    // Python reads "-0" as a number and Rust does not.
    let signed = line.split_ascii_whitespace().any(|s| s.starts_with("-0"));
    if signed || !is_asc_time(next()) {
        return false;
    }
    let channel = next();
    if channel != "CANFD" {
        let a = next();
        return channel_number(channel)
            && (error(a) || id(a) && direction(next()) && marker(next()));
    }
    if !channel_number(next()) {
        return false;
    }
    let (a, b) = (next(), next());
    if !direction(a) {
        // Alternative field order: ID, direction, BRS, ESI, marker.
        return id(a)
            && direction(b)
            && bit(next())
            && bit(next())
            && marker(next())
            && hex(next());
    }
    if error(b) {
        return true;
    }
    // A message name can be in front of BRS and ESI.
    let c = next();
    id(b)
        && (bit(c) || !c.bytes().all(|b| b.is_ascii_digit()) && bit(next()))
        && bit(next())
        && hex(next())
        && number(next())
        && !next().is_empty()
}
fn is_asc_time(s: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    s.split_once('.')
        .is_some_and(|(a, b)| digits(a) && digits(b))
}
fn parse_asc<'a>(
    time: f64,
    ch: u16,
    fd: bool,
    mut fields: impl Iterator<Item = &'a str>,
    base: u32,
) -> Option<Frame> {
    let a = fields.next()?;
    let is_error = |s: &str| {
        s.get(..10)
            .is_some_and(|s| s.eq_ignore_ascii_case("ErrorFrame"))
    };
    // Classic: "<channel> ErrorFrame". FD: "<channel> <direction> ErrorFrame".
    // The line has no CAN ID. Match the defaults that python-can reports for it.
    let unidentified_error = |direction: &str| Frame {
        time,
        channel: format!("CAN{ch}"),
        direction: direction.into(),
        extended: true,
        fd,
        error: true,
        ..Default::default()
    };
    if !fd && is_error(a) {
        return Some(unidentified_error("Rx"));
    }
    let b = fields.next()?;
    if fd && is_error(b) {
        return Some(unidentified_error(if a == "Rx" { "Rx" } else { "Tx" }));
    }
    let old = fd && !matches!(a, "Rx" | "Tx" | "TxRq");
    let (id, dir) = if fd && !old { (b, a) } else { (a, b) };
    let extended = id.ends_with(['x', 'X']);
    let id = u32::from_str_radix(id.trim_end_matches(['x', 'X']), base).ok()?;
    let mut f = Frame {
        time,
        channel: format!("CAN{ch}"),
        direction: if dir == "Rx" { "Rx" } else { "Tx" }.into(),
        extended,
        id,
        fd,
        ..Default::default()
    };
    let len = if fd {
        let mut brs = fields.next()?;
        if !old && !matches!(brs, "0" | "1") {
            brs = fields.next()?
        }
        f.brs = brs == "1";
        f.esi = fields.next()? == "1";
        if old && fields.next()?.eq_ignore_ascii_case("r") {
            f.remote = true;
            f.fd = false;
            return Some(f);
        }
        fields.next()?;
        fields.next()?.parse::<usize>().ok()?
    } else {
        match fields.next()? {
            "r" | "R" => {
                f.remote = true;
                return Some(f);
            }
            "d" | "D" => (),
            _ => return None,
        }
        usize::from_str_radix(fields.next()?, base).ok()?.min(8)
    };
    if len > 64 {
        return None;
    }
    for _ in 0..len {
        f.data.push(u8::from_str_radix(fields.next()?, base).ok()?)
    }
    if fd && !old {
        if let Some(flags) = fields.nth(2).and_then(|s| u32::from_str_radix(s, 16).ok()) {
            f.fd = flags & 0x1000 != 0 || len > 8;
            f.remote = !f.fd && flags & 16 != 0;
            f.brs &= f.fd;
            f.esi &= f.fd;
        } else {
            f.remote = len == 0
        }
    }
    Some(f)
}
pub struct AscWriter {
    file: BufWriter<File>,
    start: Option<f64>,
    last: f64,
}
const DATE: &str = "%a %b %d %H:%M:%S%.3f %Y";
impl AscWriter {
    pub fn new(file: File) -> io::Result<Self> {
        let mut file = BufWriter::new(file);
        writeln!(
            file,
            "date {}\nbase hex  timestamps absolute\ninternal events logged",
            Local::now().format(DATE)
        )?;
        Ok(Self {
            file,
            start: None,
            last: 0.,
        })
    }
    pub fn write(&mut self, f: &Frame) -> io::Result<()> {
        let ch = f.vector_channel()?;
        let w = &mut self.file;
        if self.start.is_none() {
            let ms = ((f.time * 1e6).round_ties_even() as i64).div_euclid(1000);
            let date = Local
                .timestamp_millis_opt(ms)
                .single()
                .ok_or_else(|| invalid("Invalid date"))?;
            writeln!(
                w,
                "Begin Triggerblock {}\n 0.000000 Start of measurement",
                date.format(DATE)
            )?;
            self.start = Some(ms as f64 / 1000.);
            self.last = f.time;
        }
        self.last = self.last.max(f.time);
        let t = self.last - self.start.unwrap();
        let id = format!("{:X}{}", f.id, if f.extended { "x" } else { "" });
        let dir = &f.direction;
        let data = hex(&f.data);
        let len = f.data.len();
        if f.error {
            writeln!(w, " {t:.6} {ch}  ErrorFrame")
        } else if f.fd {
            let flags = 0x1000 | (f.brs as u32) << 13 | (f.esi as u32) << 14;
            writeln!(
                w,
                " {t:.6} CANFD {ch} {dir} {id} {} {} {:x} {len} {data} 0 0 {flags:X} 0 0 0 0 0",
                f.brs as u8,
                f.esi as u8,
                f.dlc()
            )
        } else if f.remote {
            writeln!(w, " {t:.6} {ch}  {id} {dir} r {len:x}")
        } else {
            writeln!(w, " {t:.6} {ch}  {id} {dir} d {len:x} {data}")
        }
    }
    pub fn finish(mut self) -> io::Result<()> {
        writeln!(self.file, "End TriggerBlock")?;
        self.file.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn skipped_lines_are_kept_only_on_request() {
        let path = format!("target/asc-skipped-{}.asc", std::process::id());
        let mut text = b"base hex\n 0.1 1  110 Rx d 1 ZZ\n 0.2 1  110 R9 d 1 01\n\xff\n".to_vec();
        text.extend(vec![b'x'; 2 * MAX_LINE + 5]);
        text.extend(b"\n 0.3 1  110 Rx d 1 02\nEnd TriggerBlock\n");
        std::fs::write(&path, text).unwrap();
        let open = || Asc::new(BufReader::new(File::open(&path).unwrap()));
        let mut asc = open();
        asc.keep_skipped();
        let frame = asc.next().unwrap().unwrap();
        assert_eq!((frame.time, frame.data), (0.3, vec![2]));
        assert!(asc.next().unwrap().is_none());
        let numbers: Vec<_> = asc.take_skipped().into_iter().map(|s| (s.0, s.2)).collect();
        assert_eq!(numbers, [(1, 0), (2, 0), (3, 0), (4, 0), (5, 0), (7, 1)]);
        assert!(asc.take_skipped().is_empty());
        let mut strict = open();
        assert_eq!(strict.next().unwrap().unwrap().time, 0.2);
        assert!(strict.next().is_err());
        std::fs::remove_file(path).unwrap();
    }
}

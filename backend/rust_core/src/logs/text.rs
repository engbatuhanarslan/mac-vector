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
pub struct Asc {
    file: BufReader<File>,
    line: String,
    base: u32,
}
impl Asc {
    pub fn new(file: BufReader<File>) -> Self {
        Self {
            file,
            line: String::new(),
            base: 16,
        }
    }
    pub fn next(&mut self) -> io::Result<Option<Frame>> {
        loop {
            self.line.clear();
            let n = (&mut self.file).take(65537).read_line(&mut self.line)?;
            if n == 0 {
                return Ok(None);
            }
            if n > 65536 {
                return Err(invalid("ASC line too long"));
            }
            let mut fields = self.line.split_ascii_whitespace();
            let Some(first) = fields.next() else { continue };
            if first.eq_ignore_ascii_case("base") {
                self.base = if fields.next().is_some_and(|s| s.eq_ignore_ascii_case("dec")) {
                    10
                } else {
                    16
                };
                continue;
            }
            let Ok(time) = first.parse() else { continue };
            let Some(ch) = fields.next() else { continue };
            let fd = ch == "CANFD";
            let Some(channel) =
                (if fd { fields.next() } else { Some(ch) }).and_then(|s| s.parse::<u16>().ok())
            else {
                continue;
            };
            if let Some(f) = parse_asc(time, channel, fd, fields, self.base) {
                return Ok(Some(f));
            }
        }
    }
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

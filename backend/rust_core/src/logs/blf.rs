// Vector binary logging format. Decode little-endian fields only after
// validating the fixed prefix length for each object type.
use super::*;
use chrono::{Datelike, NaiveDate, Timelike, Utc};
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use std::io::{BufRead, Read, Seek};

const LIMIT: usize = 16 << 20;
const EXT: u32 = 1 << 31;
fn short(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(b[at..at + 2].try_into().unwrap())
}
fn word(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}
fn set(b: &mut [u8], at: usize, x: u32) {
    b[at..at + 4].copy_from_slice(&x.to_le_bytes())
}
fn date(b: &[u8]) -> Option<f64> {
    let v = |i| short(b, i) as u32;
    let t = NaiveDate::from_ymd_opt(v(0) as i32, v(2), v(6))?.and_hms_milli_opt(
        v(8),
        v(10),
        v(12),
        v(14),
    )?;
    Some(t.and_utc().timestamp_millis() as f64 / 1000.)
}
fn put_date(b: &mut [u8], seconds: f64) {
    if seconds < 631152000. {
        return;
    }
    if let Some(t) =
        chrono::DateTime::<Utc>::from_timestamp_millis((seconds * 1000.).round() as i64)
    {
        for (out, x) in b.chunks_exact_mut(2).zip([
            t.year() as u32,
            t.month(),
            t.weekday().num_days_from_sunday(),
            t.day(),
            t.hour(),
            t.minute(),
            t.second(),
            t.timestamp_subsec_millis(),
        ]) {
            out.copy_from_slice(&(x as u16).to_le_bytes())
        }
    }
}
pub struct Blf {
    file: BufReader<File>,
    start: f64,
    buf: Vec<u8>,
    pos: usize,
    expanded: u64,
}
impl Blf {
    pub fn new(mut file: BufReader<File>) -> io::Result<Self> {
        let mut h = [0; 72];
        file.read_exact(&mut h)?;
        let size = word(&h, 4) as usize;
        if &h[..4] != b"LOGG" || !(72..=65536).contains(&size) {
            return Err(invalid("Invalid BLF header"));
        }
        file.read_exact(&mut vec![0; size - 72])?;
        Ok(Self {
            file,
            start: date(&h[40..]).unwrap_or_default(),
            buf: Vec::new(),
            pos: 0,
            expanded: 0,
        })
    }
    fn refill(&mut self) -> io::Result<bool> {
        self.buf.drain(..self.pos);
        self.pos = 0;
        while !self.file.fill_buf()?.is_empty() {
            let mut h = [0; 16];
            self.file.read_exact(&mut h)?;
            let size = word(&h, 8) as usize;
            if &h[..4] != b"LOBJ" || !(16..=LIMIT).contains(&size) {
                return Err(invalid("Invalid BLF container"));
            }
            let mut body = vec![0; size - 16];
            self.file.read_exact(&mut body)?;
            self.file.read_exact(&mut [0; 3][..size % 4])?;
            if word(&h, 12) != 10 {
                continue;
            }
            if body.len() < 16 {
                return Err(invalid("Short BLF container"));
            }
            let count = word(&body, 8) as usize;
            self.expanded += count as u64;
            if count > LIMIT || self.expanded > 8u64 << 30 {
                return Err(invalid("BLF expansion limit exceeded"));
            }
            let prev = self.buf.len();
            match short(&body, 0) {
                0 => self.buf.extend_from_slice(&body[16..]),
                2 => {
                    ZlibDecoder::new(&body[16..])
                        .take(count as u64 + 1)
                        .read_to_end(&mut self.buf)?;
                }
                _ => return Err(invalid("Unsupported BLF compression")),
            }
            if self.buf.len() - prev != count {
                return Err(invalid("BLF expansion size mismatch"));
            }
            return Ok(true);
        }
        Ok(false)
    }
    pub fn next(&mut self) -> io::Result<Option<Frame>> {
        loop {
            let b = &self.buf[self.pos..];
            if b.len() < 16 {
                if self.refill()? {
                    continue;
                }
                if self.buf.len() <= 7 && self.buf.iter().all(|&x| x == 0) {
                    return Ok(None);
                }
                return Err(invalid("Truncated BLF object"));
            }
            let offset = b
                .windows(4)
                .take(8)
                .position(|s| s == b"LOBJ")
                .ok_or_else(|| invalid("Missing BLF object signature"))?;
            if offset > 0 {
                self.pos += offset;
                continue;
            }
            let len = word(b, 8) as usize;
            if !(16..=LIMIT).contains(&len) {
                return Err(invalid("Invalid BLF object length"));
            }
            if b.len() < len {
                if self.refill()? {
                    continue;
                }
                return Err(invalid("Truncated BLF object"));
            }
            self.pos += len;
            if let Some(f) = decode(&b[..len], self.start)? {
                return Ok(Some(f));
            }
        }
    }
}
fn decode(b: &[u8], start: f64) -> io::Result<Option<Frame>> {
    let minimum = match short(b, 6) {
        1 => 32,
        2 => 40,
        _ => return Ok(None),
    };
    let header = short(b, 4) as usize;
    let kind = word(b, 12);
    let prefix = match kind {
        1 | 86 => 16,
        73 => 32,
        100 => 84,
        101 => 40,
        104 => 44,
        _ => return Ok(None),
    };
    if header < minimum || b.len() < header + prefix {
        return Err(invalid("Short BLF CAN object"));
    }
    let ticks = u64::from_le_bytes(b[24..32].try_into().unwrap());
    let time = start + ticks as f64 / if word(b, 16) == 1 { 1e5 } else { 1e9 };
    let p = &b[header..];
    let mut ch = short(p, 0);
    let mut tx = false;
    let mut f = Frame {
        time,
        error: matches!(kind, 73 | 104),
        ..Default::default()
    };
    let id = match kind {
        73 => {
            f.data = p[24..24 + p[10].min(8) as usize].to_vec();
            word(p, 16)
        }
        101 | 104 => {
            ch = p[0] as u16;
            let (flags, end, id) = if kind == 101 {
                let flags = word(p, 12);
                f.remote = flags & 16 != 0;
                tx = p[34] != 0;
                (flags >> 12, p[35], word(p, 4))
            } else {
                (short(p, 8) as u32, p[10], word(p, 12))
            };
            let n = p[2] as usize;
            if n > 64 {
                return Err(invalid("Invalid BLF FD length"));
            }
            f.fd = flags & 1 != 0 || (kind == 104 && n > 8);
            f.brs = flags & 2 != 0;
            f.esi = flags & 4 != 0;
            let end = if end == 0 { b.len() } else { end as usize };
            let available = end.min(b.len()).saturating_sub(header + prefix).min(n);
            f.data = p[prefix..prefix + available].to_vec();
            f.data.resize(n, 0);
            id
        }
        _ => {
            tx = p[2] & 1 != 0;
            f.remote = p[2] & 128 != 0;
            if kind == 100 {
                f.fd = p[13] & 1 != 0;
                f.brs = p[13] & 2 != 0;
                f.esi = p[13] & 4 != 0;
                f.data = p[20..20 + p[14].min(64) as usize].to_vec();
            } else {
                f.data = p[8..8 + p[3].min(8) as usize].to_vec()
            }
            word(p, 4)
        }
    };
    if f.remote {
        f.data.clear()
    }
    f.id = id & 0x1fff_ffff;
    f.extended = id & EXT != 0;
    f.channel = format!("CAN{ch}");
    f.direction = if tx { "Tx" } else { "Rx" }.into();
    Ok(Some(f))
}
fn object(b: &mut [u8], header: u16, len: usize, kind: u32) {
    b[..4].copy_from_slice(b"LOBJ");
    set(b, 4, header as u32 | 1 << 16);
    set(b, 8, len as u32);
    set(b, 12, kind);
}
pub struct BlfWriter {
    file: File,
    start: Option<f64>,
    last: f64,
    count: u32,
    raw: u64,
    buf: Vec<u8>,
}
impl BlfWriter {
    pub fn new(mut file: File) -> io::Result<Self> {
        file.write_all(&[0; 144])?;
        Ok(Self {
            file,
            start: None,
            last: 0.,
            count: 0,
            raw: 144,
            buf: Vec::new(),
        })
    }
    pub fn write(&mut self, f: &Frame) -> io::Result<()> {
        let channel = f.vector_channel()?;
        if f.error && f.fd && channel > u8::MAX.into() {
            return Err(invalid("BLF FD error channel exceeds 255"));
        }
        let count = self
            .count
            .checked_add(1)
            .ok_or_else(|| invalid("Too many BLF objects"))?;
        // All validation must precede changes to the header and container.
        let start = *self
            .start
            .get_or_insert_with(|| (f.time * 1000.).trunc() / 1000.);
        self.last = f.time;
        self.count = count;
        let (kind, len) = match (f.error, f.fd) {
            (true, true) => (104, 76 + f.data.len().next_multiple_of(4)),
            (true, false) => (73, 64),
            (false, true) => (100, 116),
            _ => (1, 48),
        };
        let pos = self.buf.len();
        self.buf.resize(pos + len, 0);
        let b = &mut self.buf[pos..];
        object(b, 32, len, kind);
        set(b, 16, 2);
        b[24..32].copy_from_slice(&(((f.time - start) * 1e9) as u64).to_le_bytes());
        let p = &mut b[32..];
        p[..2].copy_from_slice(&channel.to_le_bytes());
        let id = f.id | if f.extended { EXT } else { 0 };
        let flags = 1 | (f.brs as u8) << 1 | (f.esi as u8) << 2;
        let at = match kind {
            73 => {
                p[10] = f.dlc();
                set(p, 16, id);
                24
            }
            104 => {
                // The channel fits in p[0] and p[1] holds the FD DLC.
                p[1] = f.dlc();
                p[2] = f.data.len() as u8;
                p[8] = flags;
                set(p, 12, id);
                44
            }
            _ => {
                p[2] = (f.direction == "Tx") as u8 | (f.remote as u8) << 7;
                p[3] = f.dlc();
                set(p, 4, id);
                if f.fd {
                    p[13] = flags;
                    p[14] = f.data.len() as u8;
                    20
                } else {
                    8
                }
            }
        };
        p[at..at + f.data.len()].copy_from_slice(&f.data);
        if self.buf.len() >= 128 * 1024 {
            self.flush()?
        }
        Ok(())
    }
    fn flush(&mut self) -> io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let mut z = ZlibEncoder::new(Vec::new(), Compression::fast());
        z.write_all(&self.buf)?;
        let data = z.finish()?;
        let mut h = [0; 32];
        object(&mut h, 16, 32 + data.len(), 10);
        set(&mut h, 16, 2);
        set(&mut h, 24, self.buf.len() as u32);
        self.file.write_all(&h)?;
        self.file.write_all(&data)?;
        self.file.write_all(&[0; 3][..data.len() % 4])?;
        self.raw += 32 + self.buf.len() as u64;
        self.buf.clear();
        Ok(())
    }
    pub fn finish(mut self) -> io::Result<()> {
        self.flush()?;
        let mut h = [0; 144];
        h[..4].copy_from_slice(b"LOGG");
        set(&mut h, 4, 144);
        h[8] = 5;
        h[12..16].copy_from_slice(&[2, 6, 8, 1]);
        h[16..24].copy_from_slice(&self.file.stream_position()?.to_le_bytes());
        h[24..32].copy_from_slice(&self.raw.to_le_bytes());
        set(&mut h, 32, self.count);
        put_date(&mut h[40..], self.start.unwrap_or_default());
        put_date(&mut h[56..], self.last);
        self.file.rewind()?;
        self.file.write_all(&h)?;
        self.file.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_split_object_and_rejects_partial_tail() {
        let path = format!("target/can-split-{}.blf", std::process::id());
        let mut log = vec![0; 144];
        log[..4].copy_from_slice(b"LOGG");
        set(&mut log, 4, 144);
        let mut msg = [0; 48];
        object(&mut msg, 32, 48, 86);
        set(&mut msg, 16, 1);
        msg[24] = 100;
        msg[32] = 3;
        msg[34] = 128;
        set(&mut msg, 36, EXT | 123);
        for piece in [&msg[..12], &msg[12..], &msg[..8]] {
            let mut h = [0; 32];
            object(&mut h, 16, 32 + piece.len(), 10);
            set(&mut h, 24, piece.len() as u32);
            log.extend(h);
            log.extend(piece);
        }
        std::fs::write(&path, log).unwrap();
        let mut r = Reader::open(&path).unwrap();
        let f = r.next().unwrap().unwrap();
        assert_eq!(f.time, 0.001);
        assert!(f.remote && f.extended);
        assert_eq!(f.id, 123);
        assert_eq!(f.channel, "CAN3");
        assert!(r.next().is_err());
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn fd64_pads_short_payload_and_checks_header() {
        let mut b = [0; 82];
        object(&mut b, 40, 82, 101);
        b[6] = 2;
        b[40] = 4;
        b[42] = 12;
        set(&mut b, 52, 0x7000);
        b[74] = 1;
        b[80] = 12;
        let f = decode(&b, 1.).unwrap().unwrap();
        assert!(f.fd && f.brs && f.esi);
        assert_eq!(f.direction, "Tx");
        assert_eq!(f.data.len(), 12);
        assert_eq!(f.data[0], 12);
        assert_eq!(f.data[11], 0);
        assert!(decode(&b[..79], 1.).is_err());
    }
}

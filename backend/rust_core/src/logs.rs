mod blf;
mod text;
use pyo3::prelude::*;
use std::{
    fs::File,
    io::{self, BufReader, BufWriter, Write},
    path::Path,
};

fn invalid(reason: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, reason)
}
fn format(path: &str) -> String {
    Path::new(path)
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
}

#[derive(Default, Debug, PartialEq)]
pub struct Frame {
    pub time: f64,
    pub channel: String,
    pub direction: String,
    pub id: u32,
    pub data: Vec<u8>,
    pub extended: bool,
    pub fd: bool,
    pub remote: bool,
    pub error: bool,
    pub brs: bool,
    pub esi: bool,
}
type Row = (
    f64,
    String,
    String,
    u32,
    Vec<u8>,
    bool,
    bool,
    bool,
    bool,
    bool,
    bool,
);
impl Frame {
    // Vector stores classic data in eight bytes. Validate before either
    // writer starts a trigger block or appends a binary object.
    fn vector_channel(&self) -> io::Result<u16> {
        if !self.fd && self.data.len() > 8 {
            return Err(invalid("Classic CAN payload exceeds 8 bytes"));
        }
        let Some(number) = self.channel.get(3..).filter(|digits| {
            self.channel[..3].eq_ignore_ascii_case("can")
                && !digits.is_empty()
                && digits.bytes().all(|b| b.is_ascii_digit())
        }) else {
            return Ok(1);
        };
        number
            .parse::<u16>()
            .map(|n| n.max(1))
            .map_err(|_| invalid("Vector channel exceeds 65535"))
    }
    fn dlc(&self) -> u8 {
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64]
            .partition_point(|n| *n < self.data.len()) as u8
    }
    fn row(self) -> Row {
        (
            self.time,
            self.channel,
            self.direction,
            self.id,
            self.data,
            self.extended,
            self.fd,
            self.remote,
            self.error,
            self.brs,
            self.esi,
        )
    }
    fn check(&self) -> io::Result<()> {
        if !self.time.is_finite()
            || self.time.abs() > 1e12
            || self.channel.len() > 1024
            || self.data.len() > 64
            || self.id > 0x1fff_ffff
        {
            return Err(invalid("Invalid CAN frame"));
        }
        Ok(())
    }
}

pub enum Reader {
    Asc(text::Asc),
    Csv(Box<text::Csv>),
    Blf(blf::Blf),
}
impl Reader {
    pub fn open(path: &str) -> io::Result<Self> {
        let file = BufReader::new(File::open(path)?);
        Ok(match format(path).as_str() {
            "asc" => Self::Asc(text::Asc::new(file)),
            "csv" => Self::Csv(text::Csv::new(file)?),
            "blf" => Self::Blf(blf::Blf::new(file)?),
            _ => return Err(invalid("Unsupported log format")),
        })
    }
    pub fn next(&mut self) -> io::Result<Option<Frame>> {
        let frame = match self {
            Self::Asc(r) => r.next(),
            Self::Csv(r) => r.next(),
            Self::Blf(r) => r.next(),
        }?;
        if let Some(f) = &frame {
            f.check()?;
        }
        Ok(frame)
    }
}
#[pyclass(module = "macvector_rust_core")]
pub struct LogReader(Reader);
#[pymethods]
impl LogReader {
    #[new]
    #[pyo3(signature = (path, keep_skipped=false))]
    fn new(path: &str, keep_skipped: bool) -> io::Result<Self> {
        let mut reader = Reader::open(path)?;
        if let (Reader::Asc(asc), true) = (&mut reader, keep_skipped) {
            asc.keep_skipped()
        }
        Ok(Self(reader))
    }
    /// ASC lines without a frame as (line number, text, frames before it in this batch).
    /// With `keep_skipped` the end of the file is reached when `read_batch` and this method both return nothing.
    fn take_skipped(&mut self) -> Vec<text::Skipped> {
        match &mut self.0 {
            Reader::Asc(asc) => asc.take_skipped(),
            _ => Vec::new(),
        }
    }
    fn read_batch(&mut self, py: Python<'_>, size: usize) -> io::Result<Vec<Row>> {
        py.detach(|| {
            let mut out = Vec::new();
            for _ in 0..size.min(4096) {
                match self.0.next()? {
                    Some(f) => out.push(f.row()),
                    None => break,
                }
            }
            Ok(out)
        })
    }
}
enum Writer {
    Asc(text::AscWriter),
    Csv(Box<csv::Writer<File>>),
    Blf(blf::BlfWriter),
}
impl Writer {
    fn create(path: &str) -> io::Result<Self> {
        Ok(match format(path).as_str() {
            "asc" => Self::Asc(text::AscWriter::new(File::create(path)?)?),
            "blf" => Self::Blf(blf::BlfWriter::new(File::create(path)?)?),
            "csv" => {
                let mut w = csv::WriterBuilder::new()
                    .terminator(csv::Terminator::CRLF)
                    .from_writer(File::create(path)?);
                w.write_record(text::HEADER)?;
                Self::Csv(Box::new(w))
            }
            _ => return Err(invalid("Unsupported log format")),
        })
    }
    fn write(&mut self, f: &Frame) -> io::Result<()> {
        f.check()?;
        match self {
            Self::Csv(w) => text::write_csv(w, f),
            Self::Asc(w) => w.write(f),
            Self::Blf(w) => w.write(f),
        }
    }
    fn finish(self) -> io::Result<()> {
        match self {
            Self::Csv(mut w) => w.flush(),
            Self::Asc(w) => w.finish(),
            Self::Blf(w) => w.finish(),
        }
    }
}
#[pyclass(module = "macvector_rust_core")]
pub struct LogWriter(Option<Writer>);
#[pymethods]
impl LogWriter {
    #[new]
    fn new(path: &str) -> io::Result<Self> {
        Ok(Self(Some(Writer::create(path)?)))
    }
    fn write(&mut self, py: Python<'_>, row: Row) -> io::Result<()> {
        let (time, channel, direction, id, data, extended, fd, remote, error, brs, esi) = row;
        py.detach(move || {
            self.0
                .as_mut()
                .ok_or_else(|| invalid("closed writer"))?
                .write(&Frame {
                    time,
                    channel,
                    direction,
                    id,
                    data,
                    extended,
                    fd,
                    remote,
                    error,
                    brs,
                    esi,
                })
        })
    }
    fn stop(&mut self, py: Python<'_>) -> io::Result<()> {
        if let Some(w) = self.0.take() {
            py.detach(|| w.finish())?
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejected_vector_frames_leave_no_objects_or_timestamps() {
        for ext in ["asc", "blf"] {
            let path = format!("target/rejected-{}.{ext}", std::process::id());
            for valid_count in 0..=2 {
                let mut w = Writer::create(&path).unwrap();
                let mut f = Frame {
                    channel: "CAN1".into(),
                    direction: "Rx".into(),
                    id: 272,
                    time: 1700000000.,
                    data: vec![48; 9],
                    ..Default::default()
                };
                assert!(w.write(&f).is_err());
                for n in 0..valid_count {
                    f.time = 1700000010. + n as f64;
                    f.data = vec![n; 8];
                    w.write(&f).unwrap();
                    f.time = 1700000100.;
                    f.data.push(1);
                    assert!(w.write(&f).is_err());
                }
                if ext == "blf" {
                    f.fd = true;
                    f.error = true;
                    for channel in ["CAN256", "CAN65536"] {
                        f.channel = channel.into();
                        assert!(w.write(&f).is_err());
                    }
                }
                w.finish().unwrap();
                if ext == "blf" {
                    let bytes = std::fs::read(&path).unwrap();
                    assert_eq!(
                        u32::from_le_bytes(bytes[32..36].try_into().unwrap()),
                        valid_count as u32
                    );
                    if valid_count == 0 {
                        assert_eq!(bytes.len(), 144);
                        assert_eq!(&bytes[40..72], &[0; 32])
                    }
                }
                let mut r = Reader::open(&path).unwrap();
                let start = if ext == "asc" { 0. } else { 1700000010. };
                for n in 0..valid_count {
                    let frame = r.next().unwrap().unwrap();
                    assert_eq!(frame.time, start + n as f64);
                    assert_eq!(frame.data, vec![n; 8]);
                }
                assert!(r.next().unwrap().is_none());
            }
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn fd_roundtrip_crosses_buffers() {
        for ext in ["asc", "blf", "csv"] {
            let path = format!("target/can-roundtrip-{}.{ext}", std::process::id());
            let mut w = Writer::create(&path).unwrap();
            let mut f = Frame {
                time: 1700000000.,
                id: 0x18ff1234,
                channel: "CAN2".into(),
                direction: "Tx".into(),
                fd: true,
                extended: true,
                brs: true,
                esi: true,
                data: (0..64).collect(),
                ..Default::default()
            };
            for i in 0..2500 {
                f.time = 1700000000. + i as f64 / 8.;
                w.write(&f).unwrap()
            }
            w.finish().unwrap();
            let mut r = Reader::open(&path).unwrap();
            for i in 0..2500 {
                f.time = if ext == "asc" { 0. } else { 1700000000. } + i as f64 / 8.;
                assert_eq!(
                    r.next().unwrap(),
                    Some(Frame {
                        data: f.data.clone(),
                        channel: f.channel.clone(),
                        direction: f.direction.clone(),
                        ..f
                    })
                )
            }
            assert!(r.next().unwrap().is_none());
            std::fs::remove_file(path).unwrap();
        }
    }
    #[test]
    fn csv_legacy_reordered_quoted_and_invalid() {
        let path = format!("target/can-legacy-{}.csv", std::process::id());
        std::fs::write(&path,b"channel,arbitration_id_hex,timestamp,data_hex\r\n\"CAN,2\",17,1,aa BB\r\nCAN1,0x11,2,ff0\n").unwrap();
        let mut r = Reader::open(&path).unwrap();
        let f = r.next().unwrap().unwrap();
        assert_eq!(
            (f.channel.as_str(), f.id, f.data.as_slice()),
            ("CAN,2", 17, &[0xaa, 0xbb][..])
        );
        assert!(r.next().is_err());
        std::fs::remove_file(path).unwrap();
    }
}

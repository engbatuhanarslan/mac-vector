use crate::{dbc::DbcDecoder, extract_pgn, logs::Reader, tp::TransportReassembler};
use pyo3::{exceptions::PyValueError, prelude::*};
use std::{collections::HashMap, io};

type Point = (f64, f64);
type Series = (String, String, Vec<Point>);
type Output = Option<(bool, Vec<Series>)>;
type Message = (Option<DbcDecoder>, Vec<(String, String)>);
// Each database has a separate exact-ID and PGN index into the same messages.
type Database = (HashMap<u32, usize>, HashMap<u32, usize>, Vec<Message>);
type Bindings = HashMap<String, Vec<Database>>;

// Python round(x, n) uses the exact binary input, including when multiplication
// by 10^n would land on a spurious tie. Use decimal formatting for those cases.
pub fn decimal(x: f64, n: usize) -> f64 {
    let factor = if n == 4 { 10000. } else { 1000000. };
    let y = x * factor;
    if y.abs() >= 4503599627370496. || y.fract().abs() == 0.5 {
        format!("{x:.n$}").parse().unwrap_or(x)
    } else {
        y.round() / factor
    }
}

#[derive(Clone, Copy)]
struct Bucket {
    min: Point,
    max: Point,
    min_index: usize,
    max_index: usize,
}
impl Bucket {
    fn new(p: Point, i: usize) -> Self {
        Self {
            min: p,
            max: p,
            min_index: i,
            max_index: i,
        }
    }
    fn merge(&mut self, b: Self) {
        if b.min.1 < self.min.1 {
            self.min = b.min;
            self.min_index = b.min_index
        }
        if b.max.1 >= self.max.1 {
            self.max = b.max;
            self.max_index = b.max_index
        }
    }
}
#[derive(Default)]
struct Samples {
    first: Point,
    last: Point,
    count: usize,
    width: usize,
    buckets: Vec<Bucket>,
}
impl Samples {
    fn push(&mut self, p: Point) {
        if self.count == 0 {
            self.first = p;
            self.width = 1
        }
        if self.count >= 2 {
            // Move the previous endpoint into the interior. Double bucket widths
            // instead of discarding the tail or repeatedly thinning older samples.
            let i = self.count - 2;
            if self.count == 2000 || (self.width > 1 && i / self.width >= 999) {
                let group = if self.width == 1 { 4 } else { 2 };
                self.width *= group;
                self.buckets = self
                    .buckets
                    .chunks(group)
                    .map(|part| {
                        let mut b = part[0];
                        for &next in &part[1..] {
                            b.merge(next)
                        }
                        b
                    })
                    .collect();
            }
            let b = Bucket::new(self.last, i);
            if let Some(current) = self.buckets.get_mut(i / self.width) {
                current.merge(b)
            } else {
                self.buckets.push(b)
            }
        }
        self.last = p;
        self.count += 1
    }
    fn finish(self) -> Vec<Point> {
        let mut out = vec![self.first];
        for b in self.buckets {
            if b.min_index <= b.max_index {
                out.push(b.min);
                if b.min_index != b.max_index {
                    out.push(b.max)
                }
            } else {
                out.extend([b.max, b.min])
            }
        }
        if self.count > 1 {
            out.push(self.last)
        }
        out.sort_by(|a, b| a.0.total_cmp(&b.0));
        out
    }
}
#[derive(Default)]
struct Graph<'a> {
    series: HashMap<&'a str, (&'a str, Samples)>,
    truncated: bool,
}
impl<'a> Graph<'a> {
    fn add(&mut self, dbs: &'a [Database], id: u32, extended: bool, data: &[u8], t: f64) -> bool {
        for (exact, pgn, messages) in dbs {
            let Some(&idx) = exact.get(&id).or_else(|| {
                if extended {
                    pgn.get(&extract_pgn(id))
                } else {
                    None
                }
            }) else {
                continue;
            };
            let Some((Some(decoder), signals)) = messages.get(idx) else {
                return false;
            };
            for ((key, unit), value) in signals.iter().zip(decoder.numeric(data)) {
                if !value.is_finite() {
                    continue;
                }
                if self.series.len() >= 200 && !self.series.contains_key(key.as_str()) {
                    self.truncated = true;
                    continue;
                }
                let (_, samples) = self
                    .series
                    .entry(key)
                    .or_insert_with(|| (unit, Samples::default()));
                samples.push((t, value));
                self.truncated |= samples.count > 2000;
            }
            break;
        }
        true
    }
    fn finish(self) -> (bool, Vec<Series>) {
        let mut series: Vec<_> = self
            .series
            .into_iter()
            .map(|(k, (unit, s))| (k.to_owned(), unit.to_owned(), s.finish()))
            .collect();
        series.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        (self.truncated, series)
    }
}
fn scan(path: &str, bindings: &Bindings) -> io::Result<Output> {
    let mut reader = Reader::open(path)?;
    let mut tp = TransportReassembler::new(5.);
    let mut graph = Graph::default();
    let mut origin = None;
    let mut count = 0;
    while let Some(f) = reader.next()? {
        count += 1;
        if count > 20_000_000 {
            return Err(io::Error::other("Comparison exceeds 20 million frames"));
        }
        let start = *origin.get_or_insert(f.time);
        if f.error {
            continue;
        }
        let assembled = if f.extended {
            tp.feed(&f.channel, f.time, f.id, &f.data)
        } else {
            None
        };
        if tp.pending() > 1024 {
            return Err(io::Error::other("Too many concurrent TP sessions"));
        }
        let Some(dbs) = bindings.get(&f.channel) else {
            continue;
        };
        let t = decimal((f.time - start).max(0.), 6);
        if !graph.add(dbs, f.id, f.extended, &f.data, t) {
            return Ok(None);
        }
        if let Some((target, da, _, _, _, payload)) = assembled {
            let pgn = if (target >> 8) & 255 < 240 {
                (target & 0x3ff00) | da as u32
            } else {
                target & 0x3ffff
            };
            let id = (6 << 26) | (pgn << 8) | (f.id & 255);
            if !graph.add(dbs, id, true, &payload, t) {
                return Ok(None);
            }
        }
    }
    Ok(Some(graph.finish()))
}
#[pyfunction]
pub fn compare_logs(
    py: Python<'_>,
    paths: (String, String),
    bindings: Bindings,
) -> PyResult<(Output, Output)> {
    let read = |path: &str| {
        scan(path, &bindings).map_err(|e| format!("Failed to read recording '{path}': {e}"))
    };
    let (a, b) = py.detach(|| rayon::join(|| read(&paths.0), || read(&paths.1)));
    Ok((
        a.map_err(PyValueError::new_err)?,
        b.map_err(PyValueError::new_err)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn extrema_survive_many_compactions() {
        for size in [1, 2, 1999, 2000, 2001, 3998, 3999, 4000, 100003] {
            let mut samples = Samples::default();
            for i in 0..size {
                samples.push((
                    i as f64,
                    if i + 3 == size {
                        99.
                    } else if i + 2 == size {
                        -99.
                    } else {
                        1.
                    },
                ));
            }
            let out = samples.finish();
            assert_eq!(out[0].0, 0.);
            assert_eq!(out.last().unwrap().0, (size - 1) as f64);
            assert!(out.windows(2).all(|p| p[0].0 < p[1].0));
            assert!(out.len() <= 2000);
            if size <= 2000 {
                assert_eq!(out.len(), size)
            }
            if size > 2 {
                assert!(out.iter().any(|p| p.1 == 99.));
                assert!(out.iter().any(|p| p.1 == -99.))
            }
        }
    }
    #[test]
    fn decimal_rounding_matches_binary_float_input() {
        assert_eq!(decimal(1.23445, 4), 1.2345);
        assert_eq!(decimal(0.0000005, 6), 0.);
        assert_eq!(decimal(100.25, 4), 100.25);
    }
}

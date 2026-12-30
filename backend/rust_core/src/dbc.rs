use pyo3::{exceptions::PyValueError, prelude::*};
use std::collections::HashMap;
use std::ops::Range;

#[derive(FromPyObject, Copy, Clone)]
enum Factor {
    #[pyo3(transparent)]
    Integer(i64),
    #[pyo3(transparent)]
    Float(f64),
}

#[derive(IntoPyObject, Debug, PartialEq)]
enum Physical {
    Integer(i128),
    Float(f64),
}

type Schema = (usize, u8, bool, bool, Factor, Factor, HashMap<i128, String>);

#[derive(Clone)]
struct Mask {
    byte: usize,
    mask: u8,
    right: u8,
    left: u8,
}

#[derive(Clone)]
struct Signal {
    parts: Range<usize>,
    sign: u64,
    scale: Factor,
    offset: Factor,
    choices: HashMap<i128, String>,
}

impl Signal {
    fn physical(&self, raw: i128) -> Physical {
        // A 64-bit raw value times an i64 plus an i64 fits in i128.
        // Keep integer products exact even when only the offset is fractional.
        match (self.scale, self.offset) {
            (Factor::Integer(s), Factor::Integer(o)) => {
                Physical::Integer(raw * s as i128 + o as i128)
            }
            (Factor::Integer(s), Factor::Float(o)) => Physical::Float((raw * s as i128) as f64 + o),
            (Factor::Float(s), Factor::Integer(o)) => Physical::Float(raw as f64 * s + o as f64),
            (Factor::Float(s), Factor::Float(o)) => Physical::Float(raw as f64 * s + o),
        }
    }
}

#[derive(Clone)]
#[pyclass(frozen, from_py_object, module = "macvector_rust_core")]
pub struct DbcDecoder {
    length: usize,
    masks: Vec<Mask>,
    signals: Vec<Signal>,
}

#[pymethods]
impl DbcDecoder {
    #[new]
    fn new(length: usize, schema: Vec<Schema>) -> PyResult<Self> {
        let mut masks = Vec::new();
        let mut signals = Vec::with_capacity(schema.len());
        for (start, width, little, signed, scale, offset, choices) in schema {
            if !(1..=64).contains(&width) {
                return Err(PyValueError::new_err("unsupported signal width"));
            }
            let first = masks.len();
            let mut byte = start / 8;
            let mut bit = (start % 8) as u8;
            let mut remaining = width;
            while remaining > 0 {
                if byte >= length {
                    return Err(PyValueError::new_err("signal exceeds message length"));
                }
                // Motorola starts at the MSB and resumes at bit 7 of the next byte.
                let count = remaining.min(if little { 8 - bit } else { bit + 1 });
                let right = if little { bit } else { bit + 1 - count };
                let left = if little {
                    width - remaining
                } else {
                    remaining - count
                };
                masks.push(Mask {
                    byte,
                    mask: (u8::MAX >> (8 - count)) << right,
                    right,
                    left,
                });
                remaining -= count;
                byte += 1;
                bit = if little { 0 } else { 7 };
            }
            signals.push(Signal {
                parts: first..masks.len(),
                sign: if signed { 1 << (width - 1) } else { 0 },
                scale,
                offset,
                choices,
            });
        }
        Ok(Self {
            length,
            masks,
            signals,
        })
    }

    fn decode(&self, payload: &[u8]) -> PyResult<Vec<(Physical, Option<&str>)>> {
        if payload.len() < self.length {
            return Err(PyValueError::new_err(
                "payload must be padded to message length",
            ));
        }
        let mut result = Vec::with_capacity(self.signals.len());
        for signal in &self.signals {
            let raw = self.raw(signal, payload);
            result.push((
                signal.physical(raw),
                signal.choices.get(&raw).map(String::as_str),
            ));
        }
        Ok(result)
    }
}

impl DbcDecoder {
    fn raw(&self, signal: &Signal, payload: &[u8]) -> i128 {
        let mut bits = 0u64;
        for part in &self.masks[signal.parts.clone()] {
            bits |= (((payload.get(part.byte).copied().unwrap_or(0) & part.mask) >> part.right)
                as u64)
                << part.left;
        }
        (bits ^ signal.sign) as i128 - signal.sign as i128
    }
    pub fn numeric<'a>(&'a self, payload: &'a [u8]) -> impl Iterator<Item = f64> + 'a {
        self.signals.iter().map(
            move |signal| match signal.physical(self.raw(signal, payload)) {
                Physical::Integer(v) => v as f64,
                Physical::Float(v) => crate::compare::decimal(v, 4),
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Factor::Integer;
    #[test]
    fn signed_motorola_and_unaligned_intel() {
        let decoder = DbcDecoder::new(
            3,
            vec![
                (
                    4,
                    9,
                    false,
                    true,
                    Factor::Float(0.5),
                    Integer(2),
                    HashMap::from([(-2, "low".into())]),
                ),
                (13, 10, true, false, Integer(2), Integer(-1), HashMap::new()),
            ],
        )
        .unwrap();
        assert_eq!(
            decoder.decode(&[0x1f, 0xe0, 0x01]).unwrap(),
            vec![
                (Physical::Float(1.0), Some("low")),
                (Physical::Integer(29), None)
            ]
        );
    }

    #[test]
    fn nine_byte_span() {
        for little in [true, false] {
            for signed in [true, false] {
                let decoder = DbcDecoder::new(
                    9,
                    vec![(
                        3,
                        64,
                        little,
                        signed,
                        Integer(1),
                        Integer(0),
                        HashMap::new(),
                    )],
                )
                .unwrap();
                let expected = if signed { -1 } else { u64::MAX as i128 };
                assert_eq!(
                    decoder.decode(&[255; 9]).unwrap()[0].0,
                    Physical::Integer(expected)
                );
            }
        }
    }
}

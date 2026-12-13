use crate::{Error, Result, Value};
use serde::de::{DeserializeOwned, IntoDeserializer, Visitor, value::MapDeserializer};

struct Cell<'a> {
    column: &'a str,
    value: &'a Value,
}

impl<'de> IntoDeserializer<'de, serde::de::value::Error> for Cell<'de> {
    type Deserializer = Self;

    fn into_deserializer(self) -> Self {
        self
    }
}

impl<'de> serde::Deserializer<'de> for Cell<'de> {
    type Error = serde::de::value::Error;

    fn deserialize_any<V: Visitor<'de>>(
        self,
        visitor: V,
    ) -> std::result::Result<V::Value, Self::Error> {
        match self.value {
            Value::Null => visitor.visit_unit(),
            Value::Integer(value) => visitor.visit_i64(*value),
            Value::Real(value) if value.is_finite() => visitor.visit_f64(*value),
            Value::Real(_) => visitor.visit_unit(),
            Value::Text(value) => visitor.visit_borrowed_str(value),
            Value::Blob(bytes) if self.column == "embedding" && bytes.len().is_multiple_of(4) => {
                if bytes
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .any(|bytes| !f32::from_le_bytes(*bytes).is_finite())
                {
                    return Err(serde::de::Error::custom("Invalid embedding BLOB"));
                }
                visitor.visit_seq(serde::de::value::SeqDeserializer::new(
                    bytes
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .map(|bytes| f32::from_le_bytes(*bytes)),
                ))
            }
            Value::Blob(_) => Err(serde::de::Error::custom("Invalid portable BLOB")),
        }
    }

    fn deserialize_option<V: Visitor<'de>>(
        self,
        visitor: V,
    ) -> std::result::Result<V::Value, Self::Error> {
        if matches!(self.value, Value::Null)
            || matches!(self.value, Value::Real(value) if !value.is_finite())
        {
            visitor.visit_none()
        } else {
            visitor.visit_some(self)
        }
    }

    fn deserialize_enum<V: Visitor<'de>>(
        self,
        _name: &'static str,
        _variants: &'static [&'static str],
        visitor: V,
    ) -> std::result::Result<V::Value, Self::Error> {
        match self.value {
            Value::Text(value) => visitor.visit_enum(value.as_str().into_deserializer()),
            _ => Err(serde::de::Error::custom("Invalid portable enum")),
        }
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 u8 u16 u32 u64 f32 f64 char str string bytes byte_buf
        unit unit_struct newtype_struct seq tuple tuple_struct map struct identifier ignored_any
    }
}

pub(super) fn record<T: DeserializeOwned>(columns: &[String], values: &[Value]) -> Result<T> {
    T::deserialize(MapDeserializer::new(
        columns
            .iter()
            .zip(values)
            .map(|(column, value)| (column.as_str(), Cell { column, value })),
    ))
    .map_err(|error: serde::de::value::Error| Error::Invalid(error.to_string()))
}

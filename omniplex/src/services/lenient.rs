//! Serde types for reading an answer from a service we don't control. Each takes any JSON
//! value without failing, so one odd field costs only itself, and skips what it doesn't keep
//! without holding it in memory.

use std::{fmt, marker::PhantomData};

use serde::{
	de::{value::MapAccessDeserializer, IgnoredAny, MapAccess, SeqAccess, Visitor},
	Deserialize, Deserializer,
};

/** A JSON string or non-negative integer, or `Other` for any other value. */
#[derive(Debug, Default, Clone, PartialEq)]
pub enum Scalar {
	Text(String),
	Int(u64),
	#[default]
	Other,
}

impl Scalar {
	pub fn text(self) -> Option<String> {
		match self {
			Scalar::Text(text) => Some(text),
			_ => None,
		}
	}

	pub fn int(&self) -> Option<u64> {
		match self {
			Scalar::Int(value) => Some(*value),
			_ => None,
		}
	}
}

impl<'de> Deserialize<'de> for Scalar {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct ScalarVisitor;

		impl<'de> Visitor<'de> for ScalarVisitor {
			type Value = Scalar;

			fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
				f.write_str("any JSON value")
			}

			fn visit_str<E>(self, value: &str) -> Result<Scalar, E> {
				Ok(Scalar::Text(value.to_owned()))
			}

			fn visit_string<E>(self, value: String) -> Result<Scalar, E> {
				Ok(Scalar::Text(value))
			}

			fn visit_u64<E>(self, value: u64) -> Result<Scalar, E> {
				Ok(Scalar::Int(value))
			}

			fn visit_i64<E>(self, value: i64) -> Result<Scalar, E> {
				Ok(u64::try_from(value).map_or(Scalar::Other, Scalar::Int))
			}

			fn visit_f64<E>(self, _: f64) -> Result<Scalar, E> {
				Ok(Scalar::Other)
			}

			fn visit_bool<E>(self, _: bool) -> Result<Scalar, E> {
				Ok(Scalar::Other)
			}

			fn visit_unit<E>(self) -> Result<Scalar, E> {
				Ok(Scalar::Other)
			}

			fn visit_none<E>(self) -> Result<Scalar, E> {
				Ok(Scalar::Other)
			}

			fn visit_some<D: Deserializer<'de>>(self, inner: D) -> Result<Scalar, D::Error> {
				Scalar::deserialize(inner)
			}

			fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Scalar, A::Error> {
				while seq.next_element::<IgnoredAny>()?.is_some() {}
				Ok(Scalar::Other)
			}

			fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Scalar, A::Error> {
				while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
				Ok(Scalar::Other)
			}
		}

		deserializer.deserialize_any(ScalarVisitor)
	}
}

/**
 * `T` read from a JSON object, or `None` for any other value. `T`'s fields must take whatever
 * the object holds (such as [`Scalar`]s), or the answer fails.
 */
#[derive(Debug)]
pub struct Object<T>(pub Option<T>);

impl<T> Default for Object<T> {
	fn default() -> Self {
		Self(None)
	}
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
		struct ObjectVisitor<T>(PhantomData<T>);

		impl<'de, T: Deserialize<'de>> Visitor<'de> for ObjectVisitor<T> {
			type Value = Object<T>;

			fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
				f.write_str("any JSON value")
			}

			fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Object<T>, A::Error> {
				T::deserialize(MapAccessDeserializer::new(map)).map(|value| Object(Some(value)))
			}

			fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Object<T>, A::Error> {
				while seq.next_element::<IgnoredAny>()?.is_some() {}
				Ok(Object(None))
			}

			fn visit_some<D: Deserializer<'de>>(self, inner: D) -> Result<Object<T>, D::Error> {
				Object::deserialize(inner)
			}

			fn visit_str<E>(self, _: &str) -> Result<Object<T>, E> {
				Ok(Object(None))
			}

			fn visit_u64<E>(self, _: u64) -> Result<Object<T>, E> {
				Ok(Object(None))
			}

			fn visit_i64<E>(self, _: i64) -> Result<Object<T>, E> {
				Ok(Object(None))
			}

			fn visit_f64<E>(self, _: f64) -> Result<Object<T>, E> {
				Ok(Object(None))
			}

			fn visit_bool<E>(self, _: bool) -> Result<Object<T>, E> {
				Ok(Object(None))
			}

			fn visit_unit<E>(self) -> Result<Object<T>, E> {
				Ok(Object(None))
			}

			fn visit_none<E>(self) -> Result<Object<T>, E> {
				Ok(Object(None))
			}
		}

		deserializer.deserialize_any(ObjectVisitor(PhantomData))
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[derive(Debug, Deserialize, PartialEq)]
	struct Entry {
		#[serde(default)]
		name: Scalar,
	}

	#[test]
	fn any_value_reads_without_failing() {
		let read = |json: &str| serde_json::from_str::<Vec<Object<Entry>>>(json).unwrap();
		let entries = read(
			r#"[{"name":"a"},{"name":7},{"name":-1},{"name":{"deep":[1,2]}},{"other":1},null,"x",[{"name":"b"}]]"#,
		);
		let names: Vec<Option<Scalar>> =
			entries.into_iter().map(|entry| entry.0.map(|entry| entry.name)).collect();
		assert_eq!(
			names,
			[
				Some(Scalar::Text("a".into())),
				Some(Scalar::Int(7)),
				Some(Scalar::Other),
				Some(Scalar::Other),
				Some(Scalar::Other),
				None,
				None,
				None,
			]
		);
	}
}

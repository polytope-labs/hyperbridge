//! The process's log lines, omniplex's and rindexer's, as text or as one JSON object a line.
//!
//! - Colour only on a terminal, and never with `NO_COLOR` set, so a log shipped from Docker starts
//!   with its timestamp, not an escape sequence.
//! - ERROR is for what a person must look at. rindexer logs each failed attempt it retries at
//!   ERROR, so those lines are written as warnings: its RPC layer's per-attempt errors, which its
//!   client retries and omniplex counts and fails over, and its live loop's "will try again". Its
//!   batch retries are written at debug, since omniplex logs each failed batch itself, as an error
//!   only once the chain has failed for minutes.
//! - rindexer's advice to use a paid node is dropped: it shows on any RPC error, paid nodes' too.
//! - A URL keeps only its scheme and host: RPC URLs carry API keys in their path or query, and
//!   rindexer's RPC errors print them in full.
//!
//! `RINDEXER_LOG`, else `RUST_LOG`, sets the levels, as an `EnvFilter`; `info` by default.

use std::{fmt, io::IsTerminal, sync::LazyLock};

use chrono::{Local, SecondsFormat, Utc};
use regex::Regex;
use serde_json::{json, Map, Value};
use tracing::{field::Field, Event, Level, Subscriber};
use tracing_subscriber::{
	field::Visit,
	filter::LevelFilter,
	fmt::{format::Writer, FmtContext, FormatEvent, FormatFields, MakeWriter},
	registry::LookupSpan,
	EnvFilter,
};

/** How log lines are written. */
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum LogFormat {
	/** rindexer's layout: local time, level, message, then `key=value` fields. */
	Text,
	/** One JSON object a line: `timestamp` (UTC), `level`, `target`, `message` and the event's
	 * fields. */
	Json,
}

/** Installs the process's logger. Call it before anything logs. */
pub fn init(format: LogFormat) {
	let no_color = std::env::var_os("NO_COLOR").is_some_and(|value| !value.is_empty());
	let ansi = format == LogFormat::Text && std::io::stdout().is_terminal() && !no_color;
	// rindexer installs its own logger when it starts; it finds this one and keeps it.
	let _ = tracing::subscriber::set_global_default(subscriber(format, ansi, std::io::stdout));
}

/** The logger [`init`] installs, writing its lines to `writer`. */
pub fn subscriber<W>(format: LogFormat, ansi: bool, writer: W) -> impl Subscriber + Send + Sync
where
	W: for<'a> MakeWriter<'a> + Send + Sync + 'static,
{
	let filter = EnvFilter::try_from_env("RINDEXER_LOG")
		.or_else(|_| EnvFilter::try_from_default_env())
		.unwrap_or_else(|_| EnvFilter::new("info"));
	let max_level = filter.max_level_hint().unwrap_or(LevelFilter::TRACE);
	tracing_subscriber::fmt()
		.with_env_filter(filter)
		.with_writer(writer)
		.with_ansi(ansi)
		.event_format(Lines { format, max_level })
		.finish()
}

/**
 * Logs a panic, with a backtrace when `RUST_BACKTRACE` asks for one, through the logger, so it
 * is redacted and in the chosen format like every other line. std's own hook printed it to
 * stderr as it was.
 */
pub fn log_panics() {
	std::panic::set_hook(Box::new(|panic| {
		let thread = std::thread::current();
		let thread = thread.name().unwrap_or("unnamed");
		let backtrace = std::backtrace::Backtrace::capture();
		match backtrace.status() {
			std::backtrace::BacktraceStatus::Captured =>
				tracing::error!(target: "omniplex::panic", thread, %backtrace, "{panic}"),
			_ => tracing::error!(target: "omniplex::panic", thread, "{panic}"),
		}
	}));
}

/** Writes each event as one line in `format`, at its level as [`level_of`] reads it. */
struct Lines {
	format: LogFormat,
	/** The most verbose level the filter lets through, for a line [`level_of`] lowers. */
	max_level: LevelFilter,
}

impl<S, N> FormatEvent<S, N> for Lines
where
	S: Subscriber + for<'a> LookupSpan<'a>,
	N: for<'a> FormatFields<'a> + 'static,
{
	fn format_event(
		&self,
		_: &FmtContext<'_, S, N>,
		mut writer: Writer<'_>,
		event: &Event<'_>,
	) -> fmt::Result {
		let metadata = event.metadata();
		let mut fields = Fields::default();
		event.record(&mut fields);
		let level = level_of(metadata.target(), *metadata.level(), &fields.message);
		// The filter passed the event at its own level. A line written lower may now be below it.
		if self.max_level < level {
			return Ok(());
		}
		let message = tidy(&fields.message);
		match self.format {
			LogFormat::Json => {
				let mut line = Map::new();
				let timestamp = Utc::now().to_rfc3339_opts(SecondsFormat::Micros, true);
				line.insert("timestamp".into(), json!(timestamp));
				line.insert("level".into(), json!(level.as_str()));
				line.insert("target".into(), json!(metadata.target()));
				line.insert("message".into(), json!(message));
				for (name, value) in fields.values {
					line.entry(name).or_insert_with(|| value.json());
				}
				writeln!(writer, "{}", Value::Object(line))
			},
			LogFormat::Text => {
				let ansi = writer.has_ansi_escapes();
				let time = Local::now().format("%d %B - %H:%M:%S%.6f");
				let (dim, italic, reset) =
					if ansi { ("\x1b[2m", "\x1b[3m", "\x1b[0m") } else { ("", "", "") };
				let colour = match (ansi, level) {
					(false, _) => "",
					(true, Level::ERROR) => "\x1b[31m",
					(true, Level::WARN) => "\x1b[33m",
					(true, Level::INFO) => "\x1b[32m",
					(true, Level::DEBUG) => "\x1b[34m",
					(true, Level::TRACE) => "\x1b[35m",
				};
				write!(
					writer,
					"{dim}{time}{reset} {colour}{:>5}{reset} {message}",
					level.as_str()
				)?;
				for (name, value) in fields.values {
					write!(writer, " {italic}{name}{reset}{dim}={reset}{}", value.text())?;
				}
				writeln!(writer)
			},
		}
	}
}

/**
 * The level a line is written at. rindexer logs at ERROR attempts that it, or omniplex,
 * retries: see the module's notes.
 */
pub fn level_of(target: &str, level: Level, message: &str) -> Level {
	const RETRIED: &[&str] =
		&["will try again", "try again in", "Retry fetching", "pausing before retry"];
	match target {
		"rindexer::layer_extensions" if level == Level::ERROR => Level::WARN,
		"rindexer::indexer::fetch_logs"
			if level == Level::ERROR && RETRIED.iter().any(|said| message.contains(said)) =>
			Level::WARN,
		"rindexer::event::callback_registry" if message.contains("Retrying...") => Level::DEBUG,
		// rindexer's own health server, on a free port: omniplex serves `/health` and `/metrics`.
		"rindexer::health" | "rindexer::start"
			if message.contains("ealth server") || message.contains("Metrics available") =>
			Level::DEBUG,
		_ => level,
	}
}

static PAID_NODE_ADVICE: LazyLock<Regex> = LazyLock::new(|| {
	Regex::new(r" ?\(free public nodes do this a lot consider (a )?using a paid node\)")
		.expect("valid")
});

/** A URL's scheme, credentials, host and the rest: path, query and fragment. */
static URL: LazyLock<Regex> = LazyLock::new(|| {
	Regex::new(
		r#"(?i)\b((?:https?|wss?)://)([^/\s?#"'<>@]+@)?([^/\s?#"'<>),]+)([/?#][^\s"'<>),]*)?"#,
	)
	.expect("valid")
});

/** A line's text without the paid-node advice, and with every URL cut down to its host. */
pub fn tidy(text: &str) -> String {
	let text = PAID_NODE_ADVICE.replace_all(text, "");
	URL.replace_all(&text, |url: &regex::Captures| {
		let rest = url.get(4).map_or("", |rest| rest.as_str());
		let hidden = url.get(2).is_some() || !matches!(rest, "" | "/");
		let tail = if hidden { "/…" } else { rest };
		format!("{}{}{tail}", &url[1], &url[3])
	})
	.into_owned()
}

/** An event's message and its other fields, in the order they were given. */
#[derive(Default)]
struct Fields {
	message: String,
	values: Vec<(String, FieldValue)>,
}

enum FieldValue {
	/** A string, quoted in text as `tracing`'s own formatter quotes it. */
	Str(String),
	/** A value formatted with `Display` (`%value`) or `Debug`. */
	Formatted(String),
	Bool(bool),
	I64(i64),
	U64(u64),
	F64(f64),
}

impl FieldValue {
	fn text(&self) -> String {
		match self {
			FieldValue::Str(value) => format!("{:?}", tidy(value)),
			FieldValue::Formatted(value) => tidy(value),
			FieldValue::Bool(value) => value.to_string(),
			FieldValue::I64(value) => value.to_string(),
			FieldValue::U64(value) => value.to_string(),
			FieldValue::F64(value) => value.to_string(),
		}
	}

	fn json(&self) -> Value {
		match self {
			FieldValue::Str(value) | FieldValue::Formatted(value) => json!(tidy(value)),
			FieldValue::Bool(value) => json!(value),
			FieldValue::I64(value) => json!(value),
			FieldValue::U64(value) => json!(value),
			FieldValue::F64(value) => json!(value),
		}
	}
}

impl Fields {
	fn push(&mut self, field: &Field, value: FieldValue) {
		self.values.push((field.name().to_string(), value));
	}
}

impl Visit for Fields {
	fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
		let formatted = format!("{value:?}");
		match field.name() {
			"message" => self.message = formatted,
			// `log` records carried over by `tracing-log` name their origin in these.
			name if name.starts_with("log.") => {},
			_ => self.push(field, FieldValue::Formatted(formatted)),
		}
	}

	fn record_str(&mut self, field: &Field, value: &str) {
		match field.name() {
			"message" => self.message = value.to_string(),
			name if name.starts_with("log.") => {},
			_ => self.push(field, FieldValue::Str(value.to_string())),
		}
	}

	fn record_bool(&mut self, field: &Field, value: bool) {
		self.push(field, FieldValue::Bool(value));
	}

	fn record_i64(&mut self, field: &Field, value: i64) {
		self.push(field, FieldValue::I64(value));
	}

	fn record_u64(&mut self, field: &Field, value: u64) {
		self.push(field, FieldValue::U64(value));
	}

	fn record_f64(&mut self, field: &Field, value: f64) {
		self.push(field, FieldValue::F64(value));
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn retried_rindexer_errors_are_warnings() {
		let level = |target, message| level_of(target, Level::ERROR, message);
		assert_eq!(
			level(
				"rindexer::indexer::fetch_logs",
				"Error getting latest block, will try again in 1 second - err: timeout"
			),
			Level::WARN
		);
		assert_eq!(
			level("rindexer::layer_extensions", "RPC ERROR - chain_id: 97, method: eth_chainId"),
			Level::WARN
		);
		assert_eq!(
			level(
				"rindexer::event::callback_registry",
				"x Event processing failed - id: 1 - topic_id: t. Retrying... (attempt 1). Error: e"
			),
			Level::DEBUG
		);
		// A worker that ran out of retries still needs a person.
		let stuck = "sid=1 stuck on range 1-2 after 10 retries; failing this sub-range";
		assert_eq!(level("rindexer::indexer::fetch_logs", stuck), Level::ERROR);
		// omniplex's own errors keep their level.
		assert_eq!(level("omniplex::registry", "batches keep failing: x"), Level::ERROR);
	}

	#[test]
	fn urls_keep_only_their_host() {
		let line = "RPC ERROR (free public nodes do this a lot consider a using a paid node) - \
		            url: https://bnb-testnet.g.alchemy.com/v2/SeCrEt, error: 403";
		assert_eq!(tidy(line), "RPC ERROR - url: https://bnb-testnet.g.alchemy.com/…, error: 403");
		assert_eq!(
			tidy("error sending request for url (https://user:pw@node.example:8545/?key=k)"),
			"error sending request for url (https://node.example:8545/…)"
		);
		assert_eq!(tidy("http://127.0.0.1:8080/ is up"), "http://127.0.0.1:8080/ is up");
		assert_eq!(tidy("wss://rpc.example"), "wss://rpc.example");
	}
}

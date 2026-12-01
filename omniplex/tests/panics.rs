//! A panic goes through the logger, so it is redacted and in the chosen format. Its own test
//! binary, since the panic hook and the logger are the whole process's.

use std::{
	io::Write,
	sync::{Arc, Mutex},
};

use omniplex::logging::{log_panics, subscriber, LogFormat};

/** The lines the logger writes. */
#[derive(Clone, Default)]
struct Lines(Arc<Mutex<Vec<u8>>>);

impl Write for Lines {
	fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
		self.0.lock().unwrap().extend_from_slice(bytes);
		Ok(bytes.len())
	}

	fn flush(&mut self) -> std::io::Result<()> {
		Ok(())
	}
}

#[test]
fn a_panic_is_logged_redacted_as_json() {
	let lines = Lines::default();
	let writer = lines.clone();
	tracing::subscriber::set_global_default(subscriber(LogFormat::Json, false, move || {
		writer.clone()
	}))
	.unwrap();
	log_panics();

	let panicked = std::thread::Builder::new()
		.name("indexer".into())
		.spawn(|| panic!("no answer from https://rpc.example/v2/SECRETKEY"))
		.unwrap()
		.join();
	assert!(panicked.is_err());

	let written = String::from_utf8(lines.0.lock().unwrap().clone()).unwrap();
	let line: serde_json::Value = serde_json::from_str(written.trim()).expect(&written);
	assert_eq!(line["level"], "ERROR");
	assert_eq!(line["target"], "omniplex::panic");
	assert_eq!(line["thread"], "indexer");
	let message = line["message"].as_str().unwrap();
	assert!(message.contains("no answer from https://rpc.example/…"), "{message}");
	assert!(!written.contains("SECRETKEY"), "{written}");
}

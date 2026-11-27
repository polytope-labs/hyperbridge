use crate::{ParkedMessage, RetryState, TransactionPayment};
use ismp::{
	consensus::{StateMachineHeight, StateMachineId},
	host::StateMachine,
	messaging::{hash_request, Message, Proof, RequestMessage},
	router::{PostRequest, Request},
};
use std::sync::Arc;
use tesseract_primitives::{mocks::MockHost, Hasher, Query, TxReceipt};

/// Build a unique on-disk path for a test database.
///
/// `prisma-client-rust` writes through to disk on `initialize`, so
/// `:memory:` doesn't work cleanly here; using `/tmp` with the test
/// name keeps the artifacts out of the workspace and avoids collisions
/// when tests run in parallel.
fn temp_db_path(test_name: &str) -> String {
	let pid = std::process::id();
	let nanos = std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.map(|d| d.as_nanos())
		.unwrap_or(0);
	let path = format!("/tmp/tesseract-fees-test-{test_name}-{pid}-{nanos}.db");
	let _ = std::fs::remove_file(&path);
	path
}

fn cleanup_db(path: &str) {
	let _ = std::fs::remove_file(path);
	let _ = std::fs::remove_file(format!("{path}-journal"));
}

#[tokio::test]
async fn transaction_payments_flow() {
	let tx_payment = TransactionPayment::initialize("./dev.db").await.unwrap();
	let receipts = (0..500).into_iter().map(|i| {
		let post = PostRequest {
			source: StateMachine::Evm(97),
			dest: StateMachine::Evm(8002),
			nonce: i,
			from: vec![],
			to: vec![],
			timeout_timestamp: 0,
			body: vec![],
		};
		let req = Request::Post(post);
		let commitment = hash_request::<Hasher>(&req);
		TxReceipt {
			query: Query {
				source_chain: req.source_chain(),
				dest_chain: req.dest_chain(),
				nonce: req.nonce(),
				commitment,
			},
			height: Default::default(),
		}
	});

	tx_payment.store_messages(receipts.collect()).await.unwrap();

	let proofs = tx_payment
		.create_claim_proof(
			0,
			0,
			Arc::new(MockHost::new((), 0, StateMachine::Evm(97))),
			Arc::new(MockHost::new((), 0, StateMachine::Evm(8002))),
			&MockHost::new((), 0, StateMachine::Kusama(2000)),
		)
		.await
		.unwrap();

	assert_eq!(proofs.iter().fold(0, |acc, proof| proof.commitments.len() + acc), 500);
	tx_payment
		.delete_claimed_entries(proofs.into_iter().fold(vec![], |mut acc, proof| {
			acc.extend(proof.commitments);
			acc
		}))
		.await
		.unwrap();
	let deliveries = tx_payment.db.deliveries().count(Default::default()).exec().await.unwrap();
	assert_eq!(deliveries, 0)
}

#[tokio::test]
#[ignore]
async fn test_unique_deliveries() -> anyhow::Result<()> {
	let tx_payment = TransactionPayment::initialize("./dev2.db").await.unwrap();
	let receipts = (0..5).into_iter().map(|i| {
		let post = PostRequest {
			source: StateMachine::Evm(97),
			dest: StateMachine::Evm(8002),
			nonce: i,
			from: vec![],
			to: vec![],
			timeout_timestamp: 0,
			body: vec![],
		};
		let req = Request::Post(post);
		let commitment = hash_request::<Hasher>(&req);
		TxReceipt {
			query: Query {
				source_chain: req.source_chain(),
				dest_chain: req.dest_chain(),
				nonce: req.nonce(),
				commitment,
			},
			height: Default::default(),
		}
	});

	let receipts2 = (0..5).into_iter().map(|i| {
		let post = PostRequest {
			source: StateMachine::Evm(1),
			dest: StateMachine::Evm(8002),
			nonce: i,
			from: vec![],
			to: vec![],
			timeout_timestamp: 0,
			body: vec![],
		};
		let req = Request::Post(post);
		let commitment = hash_request::<Hasher>(&req);
		TxReceipt {
			query: Query {
				source_chain: req.source_chain(),
				dest_chain: req.dest_chain(),
				nonce: req.nonce(),
				commitment,
			},
			height: Default::default(),
		}
	});

	let receipts3 = (0..5).into_iter().map(|i| {
		let post = PostRequest {
			dest: StateMachine::Evm(1),
			source: StateMachine::Evm(8002),
			nonce: i,
			from: vec![],
			to: vec![],
			timeout_timestamp: 0,
			body: vec![],
		};
		let req = Request::Post(post);
		let commitment = hash_request::<Hasher>(&req);
		TxReceipt {
			query: Query {
				source_chain: req.source_chain(),
				dest_chain: req.dest_chain(),
				nonce: req.nonce(),
				commitment,
			},
			height: Default::default(),
		}
	});

	let receipts4 = (0..5).into_iter().map(|i| {
		let post = PostRequest {
			dest: StateMachine::Evm(100),
			source: StateMachine::Evm(200),
			nonce: i,
			from: vec![],
			to: vec![],
			timeout_timestamp: 0,
			body: vec![],
		};
		let req = Request::Post(post);
		let commitment = hash_request::<Hasher>(&req);
		TxReceipt {
			query: Query {
				source_chain: req.source_chain(),
				dest_chain: req.dest_chain(),
				nonce: req.nonce(),
				commitment,
			},
			height: Default::default(),
		}
	});

	let receipts5 = (0..5).into_iter().map(|i| {
		let post = PostRequest {
			source: StateMachine::Evm(100),
			dest: StateMachine::Evm(200),
			nonce: i,
			from: vec![],
			to: vec![],
			timeout_timestamp: 0,
			body: vec![],
		};
		let req = Request::Post(post);
		let commitment = hash_request::<Hasher>(&req);
		TxReceipt {
			query: Query {
				source_chain: req.source_chain(),
				dest_chain: req.dest_chain(),
				nonce: req.nonce(),
				commitment,
			},
			height: Default::default(),
		}
	});

	tx_payment
		.store_messages(
			receipts
				.chain(receipts2)
				.chain(receipts3)
				.chain(receipts4)
				.chain(receipts5)
				.collect(),
		)
		.await
		.unwrap();

	let unique = tx_payment.distinct_deliveries().await?;

	// there are only 3 unique chain pairs in the db
	assert_eq!(unique.len(), 3);

	Ok(())
}

#[tokio::test]
async fn highest_delivery_height() {
	let tx_payment = TransactionPayment::initialize("./dev_2.db").await.unwrap();
	let receipts = (0..500).into_iter().map(|i| {
		let post = PostRequest {
			source: StateMachine::Evm(97),
			dest: StateMachine::Evm(8002),
			nonce: i,
			from: vec![],
			to: vec![],
			timeout_timestamp: 0,
			body: vec![],
		};
		let req = Request::Post(post);
		let commitment = hash_request::<Hasher>(&req);
		TxReceipt {
			query: Query {
				source_chain: req.source_chain(),
				dest_chain: req.dest_chain(),
				nonce: req.nonce(),
				commitment,
			},
			height: i,
		}
	});

	tx_payment.store_messages(receipts.collect()).await.unwrap();

	let height = tx_payment
		.highest_delivery_height(StateMachine::Evm(97), StateMachine::Evm(8002))
		.await
		.unwrap()
		.unwrap();

	assert_eq!(height, 499);
}

// ─── Outbound consensus delivery claim persistence ──────────────────

/// `list_pending_rotation_claims` returns every row in creation order.
#[tokio::test]
async fn outbound_rotation_claims_pending_round_trip() {
	let path = temp_db_path("rotation_pending");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	tx_payment.insert_pending_rotation_claims("EVM-97", &[(7, 100)]).await.unwrap();
	tx_payment.insert_pending_rotation_claims("EVM-97", &[(8, 105)]).await.unwrap();
	tx_payment.insert_pending_rotation_claims("EVM-1", &[(4, 120)]).await.unwrap();

	let pending = tx_payment.list_pending_rotation_claims().await.unwrap();
	assert_eq!(pending.len(), 3);
	let keys: Vec<(String, i64)> = pending.iter().map(|r| (r.dest.clone(), r.set_id)).collect();
	assert!(keys.contains(&("EVM-97".to_string(), 7)));
	assert!(keys.contains(&("EVM-97".to_string(), 8)));
	assert!(keys.contains(&("EVM-1".to_string(), 4)));

	cleanup_db(&path);
}

/// Reopening the database surfaces the same pending claims that were
/// inserted before the previous handle was dropped. This is the crash
/// recovery path the relayer's startup replay relies on.
#[tokio::test]
async fn outbound_rotation_claims_survive_reopen() {
	let path = temp_db_path("rotation_reopen");

	{
		let tx_payment = TransactionPayment::initialize(&path).await.unwrap();
		tx_payment.insert_pending_rotation_claims("EVM-1", &[(11, 300)]).await.unwrap();
		tx_payment.insert_pending_rotation_claims("EVM-1", &[(12, 360)]).await.unwrap();
	}

	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();
	let pending = tx_payment.list_pending_rotation_claims().await.unwrap();
	assert_eq!(pending.len(), 2);
	let mut keys: Vec<(String, i64, i64)> =
		pending.iter().map(|r| (r.dest.clone(), r.set_id, r.rotation_height)).collect();
	keys.sort();
	assert_eq!(keys, vec![("EVM-1".to_string(), 11, 300), ("EVM-1".to_string(), 12, 360),]);

	cleanup_db(&path);
}

/// `delete_rotation_claim` removes the row entirely so a subsequent
/// `list_pending_rotation_claims` no longer returns it.
#[tokio::test]
async fn outbound_rotation_claims_delete_drops_row() {
	let path = temp_db_path("rotation_delete");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	tx_payment.insert_pending_rotation_claims("EVM-100", &[(3, 50)]).await.unwrap();
	tx_payment.insert_pending_rotation_claims("EVM-100", &[(4, 60)]).await.unwrap();

	tx_payment.delete_rotation_claim("EVM-100", 3).await.unwrap();

	let pending = tx_payment.list_pending_rotation_claims().await.unwrap();
	assert_eq!(pending.len(), 1);
	assert_eq!(pending[0].set_id, 4);

	let total: i64 = tx_payment.db.outbound_rotation_claims().count(vec![]).exec().await.unwrap();
	assert_eq!(total, 1, "deleted row should be gone from the table entirely");

	cleanup_db(&path);
}

#[tokio::test]
async fn claim_failures_keep_their_retry_state_and_note() {
	let path = temp_db_path("claim_failures");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	tx_payment.insert_pending_rotation_claims("EVM-1", &[(9, 100)]).await.unwrap();
	tx_payment
		.insert_pending_request_claims("EVM-1", &[("ab".repeat(32), vec![1, 2], 200)])
		.await
		.unwrap();
	assert_eq!(
		tx_payment.list_pending_rotation_claims().await.unwrap()[0].retry,
		Default::default()
	);

	let retry =
		RetryState { attempts: 2, created_at: 1_700_000_000, next_attempt_at: 1_700_001_200 };
	tx_payment
		.record_rotation_claim_failure("EVM-1", 9, retry, "proof failed".into())
		.await
		.unwrap();
	tx_payment
		.record_request_claim_failure(&"ab".repeat(32), retry, "proof failed".into())
		.await
		.unwrap();

	assert_eq!(tx_payment.list_pending_rotation_claims().await.unwrap()[0].retry, retry);
	assert_eq!(tx_payment.list_pending_request_claims().await.unwrap()[0].retry, retry);
	let row = tx_payment
		.db
		.outbound_rotation_claims()
		.find_first(vec![])
		.exec()
		.await
		.unwrap()
		.unwrap();
	assert_eq!(row.note.as_deref(), Some("proof failed"));

	cleanup_db(&path);
}

/// Deleting an absent row is a no-op rather than an error. Keeps the
/// caller side sloppy: they don't have to check whether the row was
/// actually inserted before deleting on success.
#[tokio::test]
async fn outbound_rotation_claims_delete_absent_is_noop() {
	let path = temp_db_path("rotation_delete_absent");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	tx_payment.delete_rotation_claim("EVM-56", 999).await.unwrap();

	let total: i64 = tx_payment.db.outbound_rotation_claims().count(vec![]).exec().await.unwrap();
	assert_eq!(total, 0);

	cleanup_db(&path);
}

/// Inserting the same `(destination, set_id)` twice is a no-op — the
/// upsert keeps the original row untouched. Lets the outbound task be
/// sloppy about deduplicating retries.
#[tokio::test]
async fn outbound_rotation_claims_upsert_is_idempotent() {
	let path = temp_db_path("rotation_upsert");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	tx_payment
		.insert_pending_rotation_claims("EVM-8453", &[(17, 900)])
		.await
		.unwrap();
	// Same key, different rotation_height — upsert should not overwrite,
	// it should just leave the existing row alone (empty update vec).
	tx_payment
		.insert_pending_rotation_claims("EVM-8453", &[(17, 999)])
		.await
		.unwrap();

	use crate::db::{
		outbound_rotation_claims::WhereParam,
		read_filters::{BigIntFilter, StringFilter},
	};
	let rows = tx_payment
		.db
		.outbound_rotation_claims()
		.find_many(vec![
			WhereParam::Dest(StringFilter::Equals("EVM-8453".to_string())),
			WhereParam::SetId(BigIntFilter::Equals(17)),
		])
		.exec()
		.await
		.unwrap();
	assert_eq!(rows.len(), 1, "upsert with the same key must not duplicate");
	assert_eq!(rows[0].rotation_height, 900, "upsert must not overwrite");

	cleanup_db(&path);
}

// ─── Parked message retry bookkeeping ───────────────────────────────

/// Parking writes the retry columns and reading them back keeps the message,
/// its state and the row id.
#[tokio::test]
async fn unprofitable_messages_round_trip_retry_state() {
	let path = temp_db_path("unprofitable_state");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	let message = |nonce: u64| {
		let post = PostRequest {
			source: StateMachine::Evm(97),
			dest: StateMachine::Evm(8002),
			nonce,
			from: vec![1],
			to: vec![2],
			timeout_timestamp: 0,
			body: vec![],
		};
		Message::Request(RequestMessage {
			requests: vec![post],
			proof: Proof {
				height: StateMachineHeight {
					id: StateMachineId {
						state_id: StateMachine::Evm(97),
						consensus_state_id: *b"BEEF",
					},
					height: 1,
				},
				proof: vec![],
			},
			signer: vec![],
		})
	};

	let first =
		RetryState { attempts: 3, created_at: 1_700_000_000, next_attempt_at: 1_700_000_600 };
	let second =
		RetryState { attempts: 0, created_at: 1_700_000_100, next_attempt_at: 1_700_000_400 };
	tx_payment
		.store_unprofitable_messages(
			vec![
				ParkedMessage { message: message(1), state: first, id: None },
				ParkedMessage { message: message(2), state: second, id: None },
			],
			StateMachine::Evm(8002),
		)
		.await
		.unwrap();

	let parked = tx_payment.unprofitable_messages(&StateMachine::Evm(8002)).await.unwrap();
	assert_eq!(parked.len(), 2);
	let by_nonce = |nonce: u64| {
		parked
			.iter()
			.find(|parked| match &parked.message {
				Message::Request(request) => request.requests[0].nonce == nonce,
				_ => false,
			})
			.expect("parked message")
	};
	assert_eq!(by_nonce(1).state, first);
	assert_eq!(by_nonce(2).state, second);
	assert!(parked.iter().all(|parked| parked.id.is_some()));

	cleanup_db(&path);
}

/// Updating a parked row rewrites its message and state in place, keeping the row id.
#[tokio::test]
async fn unprofitable_messages_update_in_place() {
	let path = temp_db_path("unprofitable_update");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	let message = |nonce: u64| {
		let post = PostRequest {
			source: StateMachine::Evm(97),
			dest: StateMachine::Evm(8002),
			nonce,
			from: vec![1],
			to: vec![2],
			timeout_timestamp: 0,
			body: vec![],
		};
		Message::Request(RequestMessage {
			requests: vec![post],
			proof: Proof {
				height: StateMachineHeight {
					id: StateMachineId {
						state_id: StateMachine::Evm(97),
						consensus_state_id: *b"BEEF",
					},
					height: 1,
				},
				proof: vec![],
			},
			signer: vec![],
		})
	};

	let first =
		RetryState { attempts: 0, created_at: 1_700_000_000, next_attempt_at: 1_700_000_600 };
	tx_payment
		.store_unprofitable_messages(
			vec![ParkedMessage { message: message(1), state: first, id: None }],
			StateMachine::Evm(8002),
		)
		.await
		.unwrap();

	let parked = tx_payment.unprofitable_messages(&StateMachine::Evm(8002)).await.unwrap();
	assert_eq!(parked.len(), 1);
	let id = parked[0].id.unwrap();

	let updated =
		RetryState { attempts: 4, created_at: 1_700_000_100, next_attempt_at: 1_700_001_000 };
	tx_payment
		.update_unprofitable_message(
			id,
			ParkedMessage { message: message(2), state: updated, id: Some(id) },
		)
		.await
		.unwrap();

	let parked = tx_payment.unprofitable_messages(&StateMachine::Evm(8002)).await.unwrap();
	assert_eq!(parked.len(), 1);
	assert_eq!(parked[0].id, Some(id));
	assert_eq!(parked[0].state, updated);
	match &parked[0].message {
		Message::Request(request) => assert_eq!(request.requests[0].nonce, 2),
		other => panic!("expected the updated request, got {other:?}"),
	}

	cleanup_db(&path);
}

// ─── Pipeline checkpoints ───────────────────────────────────────────

/// A pipeline that has never saved a checkpoint has none.
#[tokio::test]
async fn processed_height_missing_row_is_none() {
	let path = temp_db_path("processed_missing");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	assert_eq!(tx_payment.processed_height("SUBSTRATE-PDEX", "KUSAMA-4009").await.unwrap(), None);

	cleanup_db(&path);
}

/// Storing a checkpoint and reading it back returns the same height.
#[tokio::test]
async fn processed_height_round_trips() {
	let path = temp_db_path("processed_round_trip");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	tx_payment
		.store_processed_height("SUBSTRATE-PDEX", "KUSAMA-4009", 29_265)
		.await
		.unwrap();

	assert_eq!(
		tx_payment.processed_height("SUBSTRATE-PDEX", "KUSAMA-4009").await.unwrap(),
		Some(29_265)
	);

	cleanup_db(&path);
}

/// Storing the same key again overwrites the height in place.
#[tokio::test]
async fn processed_height_overwrites() {
	let path = temp_db_path("processed_overwrite");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	tx_payment.store_processed_height("EVM-97", "outbound", 100).await.unwrap();
	tx_payment.store_processed_height("EVM-97", "outbound", 250).await.unwrap();

	assert_eq!(tx_payment.processed_height("EVM-97", "outbound").await.unwrap(), Some(250));

	cleanup_db(&path);
}

/// Different `(source, dest)` pairs keep their own heights.
#[tokio::test]
async fn processed_heights_are_independent_per_pair() {
	let path = temp_db_path("processed_pairs");
	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();

	tx_payment
		.store_processed_height("SUBSTRATE-PDEX", "KUSAMA-4009", 100)
		.await
		.unwrap();
	tx_payment.store_processed_height("EVM-97", "KUSAMA-4009", 200).await.unwrap();
	tx_payment
		.store_processed_height("SUBSTRATE-PDEX", "outbound", 300)
		.await
		.unwrap();
	tx_payment.store_processed_height("EVM-97", "outbound", 400).await.unwrap();
	tx_payment.store_processed_height("EVM-97", "outbound", 450).await.unwrap();

	assert_eq!(
		tx_payment.processed_height("SUBSTRATE-PDEX", "KUSAMA-4009").await.unwrap(),
		Some(100)
	);
	assert_eq!(tx_payment.processed_height("EVM-97", "KUSAMA-4009").await.unwrap(), Some(200));
	assert_eq!(tx_payment.processed_height("SUBSTRATE-PDEX", "outbound").await.unwrap(), Some(300));
	assert_eq!(tx_payment.processed_height("EVM-97", "outbound").await.unwrap(), Some(450));

	cleanup_db(&path);
}

/// Reopening the database surfaces the checkpoint written before the previous handle was
/// dropped, which is what a relayer restart relies on.
#[tokio::test]
async fn processed_height_survives_reopen() {
	let path = temp_db_path("processed_reopen");

	{
		let tx_payment = TransactionPayment::initialize(&path).await.unwrap();
		tx_payment
			.store_processed_height("KUSAMA-4009", "outbound", 29_313)
			.await
			.unwrap();
	}

	let tx_payment = TransactionPayment::initialize(&path).await.unwrap();
	assert_eq!(tx_payment.processed_height("KUSAMA-4009", "outbound").await.unwrap(), Some(29_313));

	cleanup_db(&path);
}

/// A release build applies migrations instead of pushing the schema; this checks the migration
/// SQL creates the table the typed client expects.
#[tokio::test]
async fn release_migrations_create_the_processed_heights_table() {
	let path = temp_db_path("processed_migrate");
	let client = crate::db::new_client_with_url(&format!("file:{path}")).await.unwrap();
	client._migrate_deploy().await.unwrap();
	let tx_payment = TransactionPayment { db: Arc::new(client) };

	tx_payment
		.store_processed_height("SUBSTRATE-PDEX", "KUSAMA-4009", 29_265)
		.await
		.unwrap();
	assert_eq!(
		tx_payment.processed_height("SUBSTRATE-PDEX", "KUSAMA-4009").await.unwrap(),
		Some(29_265)
	);

	cleanup_db(&path);
}

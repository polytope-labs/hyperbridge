use std::{sync::Arc, time::Duration};

use alloy::network::AnyRpcBlock;
use tokio::time::Instant;

/** The longest a measured interval gets, so indexing trails the head by at most this. */
pub const MAX_INTERVAL: Duration = Duration::from_secs(2);
/** A measured interval spans this many of the chain's blocks, up to [`MAX_INTERVAL`]. */
pub const BLOCKS_PER_INTERVAL: u32 = 6;
/** The blocks behind the head whose timestamps give the block time. */
pub const SAMPLE_BLOCKS: u64 = 100;
/** How often the block time is measured again, so the interval follows a chain whose block time
 * changes. */
pub const REMEASURE_EVERY: Duration = Duration::from_secs(600);
/** How soon a measurement that failed is tried again. Until one succeeds, the interval is
 * [`MAX_INTERVAL`]. */
pub const RETRY_MEASURE_AFTER: Duration = Duration::from_secs(60);

/** How often a chain's head is read. */
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeadPoll {
	/** At this interval, as the chain's `head_poll_interval_ms` says. */
	Fixed(Duration),
	/** At min([`BLOCKS_PER_INTERVAL`] × the chain's block time, [`MAX_INTERVAL`]), with the
	 * block time measured from the chain's own block timestamps. */
	Measured,
}

impl HeadPoll {
	/** The config's interval when it sets one, the measured one otherwise. */
	pub fn from_config(interval_ms: Option<u64>) -> Self {
		interval_ms.map_or(HeadPoll::Measured, |ms| HeadPoll::Fixed(Duration::from_millis(ms)))
	}
}

/**
 * The head last read, which is the head until the interval has passed. rindexer's live loop
 * asks for the head every 200 ms, and each read is an `eth_getBlockByNumber`, so this sets how
 * many of those the chain's RPC gets.
 */
#[derive(Debug)]
pub struct HeadCache {
	poll: HeadPoll,
	interval: Duration,
	head: Option<(Instant, Arc<AnyRpcBlock>)>,
	/** When the block time is next measured, for a measured interval. `None` until the first
	 * head is read. */
	measure_at: Option<Instant>,
}

impl HeadCache {
	pub fn new(poll: HeadPoll) -> Self {
		let interval = match poll {
			HeadPoll::Fixed(interval) => interval,
			HeadPoll::Measured => MAX_INTERVAL,
		};
		Self { poll, interval, head: None, measure_at: None }
	}

	pub fn interval(&self) -> Duration {
		self.interval
	}

	/** The head last read, while it is younger than the interval. */
	pub fn fresh(&self) -> Option<Arc<AnyRpcBlock>> {
		let (read_at, head) = self.head.as_ref()?;
		(read_at.elapsed() < self.interval).then(|| head.clone())
	}

	/**
	 * Keeps `head` for the interval. A head below the one last read comes from a node behind
	 * it, so it is kept without restarting the interval, and the next call reads the head again
	 * instead of holding indexing back for a whole interval.
	 */
	pub fn store(&mut self, head: Arc<AnyRpcBlock>) {
		let read_at = match &self.head {
			Some((read_at, last)) if head.header.number < last.header.number => *read_at,
			_ => Instant::now(),
		};
		self.head = Some((read_at, head));
	}

	/** Whether the block time is due to be measured. */
	pub fn measure_due(&self) -> bool {
		self.poll == HeadPoll::Measured && self.measure_at.is_none_or(|at| Instant::now() >= at)
	}

	/**
	 * Whether to measure the block time now. Calls meanwhile are told not to, and a measurement
	 * that never reports back with [`HeadCache::measured`] is tried again after
	 * [`RETRY_MEASURE_AFTER`].
	 */
	pub fn begin_measure(&mut self) -> bool {
		let due = self.measure_due();
		if due {
			self.measure_at = Some(Instant::now() + RETRY_MEASURE_AFTER);
		}
		due
	}

	/** Takes a measured block time, or `None` when measuring failed. */
	pub fn measured(&mut self, block_time: Option<Duration>) {
		let next = match block_time {
			Some(block_time) => {
				self.interval = interval_for(block_time);
				REMEASURE_EVERY
			},
			None => RETRY_MEASURE_AFTER,
		};
		self.measure_at = Some(Instant::now() + next);
	}
}

/** min([`BLOCKS_PER_INTERVAL`] × `block_time`, [`MAX_INTERVAL`]). */
pub fn interval_for(block_time: Duration) -> Duration {
	block_time.saturating_mul(BLOCKS_PER_INTERVAL).min(MAX_INTERVAL)
}

/**
 * The average time between `sample` and `head`, from their timestamps. Timestamps are whole
 * seconds, which over [`SAMPLE_BLOCKS`] blocks still gives tens of milliseconds' precision on a
 * chain with sub-second blocks. `None` when `sample` isn't below `head`, or when no time passed
 * between them, which no real chain shows over that many blocks: a zero interval would read the
 * head on every call.
 */
pub fn block_time(head: &AnyRpcBlock, sample: &AnyRpcBlock) -> Option<Duration> {
	let blocks = head.header.number.checked_sub(sample.header.number).filter(|n| *n > 0)?;
	let seconds = head.header.timestamp.checked_sub(sample.header.timestamp).filter(|s| *s > 0)?;
	Some(Duration::from_millis(seconds.saturating_mul(1000) / blocks))
}

#[cfg(test)]
pub(crate) mod tests {
	use super::*;

	pub fn block(number: u64, timestamp: u64) -> AnyRpcBlock {
		let zero = alloy::primitives::B256::ZERO;
		serde_json::from_value(serde_json::json!({
			"hash": zero, "parentHash": zero, "sha3Uncles": zero,
			"miner": alloy::primitives::Address::ZERO, "stateRoot": zero,
			"transactionsRoot": zero, "receiptsRoot": zero,
			"logsBloom": alloy::primitives::Bloom::default(), "difficulty": "0x0",
			"number": format!("{number:#x}"), "gasLimit": "0x0", "gasUsed": "0x0",
			"timestamp": format!("{timestamp:#x}"), "extraData": "0x", "mixHash": zero,
			"nonce": "0x0000000000000000", "transactions": [], "uncles": [],
		}))
		.unwrap()
	}

	/** The issue's chains: their measured block times and the intervals those give. */
	#[test]
	fn the_interval_is_six_blocks_up_to_two_seconds() {
		let ms = Duration::from_millis;
		assert_eq!(interval_for(ms(12_000)), ms(2_000));
		assert_eq!(interval_for(ms(450)), ms(2_000));
		assert_eq!(interval_for(ms(260)), ms(1_560));
		assert_eq!(interval_for(ms(200)), ms(1_200));
		assert_eq!(interval_for(ms(0)), ms(0));
	}

	#[test]
	fn the_block_time_comes_from_the_timestamps() {
		// Base: 100 blocks in 20 s.
		assert_eq!(
			block_time(&block(1_100, 1_020), &block(1_000, 1_000)),
			Some(Duration::from_millis(200))
		);
		// Ethereum: 100 blocks in 1,200 s.
		assert_eq!(block_time(&block(100, 2_200), &block(0, 1_000)), Some(Duration::from_secs(12)));
		// No time passing, or timestamps that go backwards, measure nothing.
		assert_eq!(block_time(&block(10, 5), &block(0, 5)), None);
		assert_eq!(block_time(&block(10, 5), &block(0, 9)), None);
		assert_eq!(block_time(&block(10, 5), &block(10, 5)), None);
	}

	#[tokio::test(start_paused = true)]
	async fn the_head_is_kept_for_the_interval() {
		let mut cache = HeadCache::new(HeadPoll::Fixed(Duration::from_secs(1)));
		assert!(cache.fresh().is_none());
		cache.store(Arc::new(block(7, 0)));
		assert_eq!(cache.fresh().map(|b| b.header.number), Some(7));
		tokio::time::advance(Duration::from_millis(999)).await;
		assert!(cache.fresh().is_some());
		tokio::time::advance(Duration::from_millis(1)).await;
		assert!(cache.fresh().is_none());
		// A fixed interval is never measured.
		assert!(!cache.measure_due());
	}

	/** A head below the last one, from a node behind it, doesn't restart the interval. */
	#[tokio::test(start_paused = true)]
	async fn a_lower_head_is_read_again_on_the_next_call() {
		let mut cache = HeadCache::new(HeadPoll::Fixed(Duration::from_secs(1)));
		cache.store(Arc::new(block(10, 0)));
		tokio::time::advance(Duration::from_millis(1_000)).await;
		cache.store(Arc::new(block(9, 0)));
		assert!(cache.fresh().is_none(), "the interval since 10 was read has passed");
		cache.store(Arc::new(block(11, 0)));
		assert_eq!(cache.fresh().map(|b| b.header.number), Some(11));
	}

	/** Only one call measures at a time, and one that never reports back is retried. */
	#[tokio::test(start_paused = true)]
	async fn one_measurement_runs_at_a_time() {
		let mut cache = HeadCache::new(HeadPoll::Measured);
		assert!(cache.begin_measure());
		assert!(!cache.begin_measure());
		tokio::time::advance(RETRY_MEASURE_AFTER).await;
		assert!(cache.begin_measure());
		assert!(!HeadCache::new(HeadPoll::Fixed(Duration::ZERO)).begin_measure());
	}

	#[tokio::test(start_paused = true)]
	async fn a_measured_interval_is_measured_again() {
		let mut cache = HeadCache::new(HeadPoll::Measured);
		assert_eq!(cache.interval(), MAX_INTERVAL);
		assert!(cache.measure_due());
		cache.measured(Some(Duration::from_millis(250)));
		assert_eq!(cache.interval(), Duration::from_millis(1_500));
		assert!(!cache.measure_due());
		tokio::time::advance(REMEASURE_EVERY).await;
		assert!(cache.measure_due());
		// A failed measurement keeps the interval and is tried again sooner.
		cache.measured(None);
		assert_eq!(cache.interval(), Duration::from_millis(1_500));
		tokio::time::advance(RETRY_MEASURE_AFTER).await;
		assert!(cache.measure_due());
	}
}

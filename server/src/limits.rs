//! Per-token rate limiting for agent edits.
//!
//! Agent connections (API tokens) may not push edits faster than a token bucket
//! allows. This is intentionally in-memory and per-replica: the current
//! deployment is a single server, and a shared limiter would need the same
//! shared-state decision as multi-replica fan-out (see `BACKLOG.md`).
//!
//! The limiter is applied to WebSocket `EDIT` frames only. Reads, board
//! metadata, and presence are not throttled: a diagramming agent legitimately
//! reads the board between writes, and rate-limiting reads would break that
//! workflow without protecting the write path.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;

use uuid::Uuid;

/// Token-bucket parameters. `per_second == 0` disables limiting.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AgentLimits {
    pub per_second: f64,
    pub burst: f64,
}

impl AgentLimits {
    pub fn new(per_second: f64, burst: f64) -> Self {
        Self {
            per_second: per_second.max(0.0),
            burst: burst.max(1.0),
        }
    }

    pub fn disabled() -> Self {
        Self {
            per_second: 0.0,
            burst: 1.0,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.per_second > 0.0
    }
}

struct Bucket {
    tokens: f64,
    last: Instant,
}

/// One bucket per API token, shared across that token's connections.
pub struct AgentRateLimiter {
    limits: AgentLimits,
    buckets: Mutex<HashMap<Uuid, Bucket>>,
}

impl AgentRateLimiter {
    pub fn new(limits: AgentLimits) -> Self {
        Self {
            limits,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    pub fn limits(&self) -> AgentLimits {
        self.limits
    }

    /// Whether this token may make one more edit now. Disabled limits always
    /// allow. A poisoned lock also allows: throttling must never take edits down.
    pub fn allow(&self, token_id: Uuid) -> bool {
        self.allow_at(token_id, Instant::now())
    }

    fn allow_at(&self, token_id: Uuid, now: Instant) -> bool {
        if !self.limits.is_enabled() {
            return true;
        }
        let Ok(mut buckets) = self.buckets.lock() else {
            return true;
        };
        let bucket = buckets.entry(token_id).or_insert(Bucket {
            tokens: self.limits.burst,
            last: now,
        });
        let elapsed = now.saturating_duration_since(bucket.last).as_secs_f64();
        bucket.tokens = (bucket.tokens + elapsed * self.limits.per_second).min(self.limits.burst);
        bucket.last = now;
        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn burst_is_consumed_then_refills() {
        let limiter = AgentRateLimiter::new(AgentLimits::new(1.0, 2.0));
        let token = Uuid::nil();
        let start = Instant::now();

        assert!(limiter.allow_at(token, start));
        assert!(limiter.allow_at(token, start));
        assert!(!limiter.allow_at(token, start), "burst exhausted");

        // One second later exactly one token has refilled.
        assert!(limiter.allow_at(token, start + Duration::from_secs(1)));
        assert!(!limiter.allow_at(token, start + Duration::from_secs(1)));
    }

    #[test]
    fn buckets_are_per_token() {
        let limiter = AgentRateLimiter::new(AgentLimits::new(0.0, 1.0));
        // per_second = 0 disables the limiter entirely.
        assert!(limiter.allow(Uuid::from_u128(1)));
        assert!(limiter.allow(Uuid::from_u128(2)));

        let limiter = AgentRateLimiter::new(AgentLimits::new(1.0, 1.0));
        let now = Instant::now();
        assert!(limiter.allow_at(Uuid::from_u128(1), now));
        assert!(!limiter.allow_at(Uuid::from_u128(1), now));
        assert!(
            limiter.allow_at(Uuid::from_u128(2), now),
            "other token unaffected"
        );
    }

    #[test]
    fn disabled_limits_always_allow() {
        let limiter = AgentRateLimiter::new(AgentLimits::disabled());
        for _ in 0..100 {
            assert!(limiter.allow(Uuid::nil()));
        }
    }
}

export const DEFAULT_FAILURE_THRESHOLD = 3;
export const DEFAULT_COOLDOWN_MS = 30_000;

export class CircuitBreaker {
  constructor({
    failureThreshold = DEFAULT_FAILURE_THRESHOLD,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    now = () => Date.now(),
  } = {}) {
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
      throw new Error(`CircuitBreaker failureThreshold must be >= 1 (got ${failureThreshold})`);
    }
    if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new Error(`CircuitBreaker cooldownMs must be >= 0 (got ${cooldownMs})`);
    }
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.state = "closed";
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.halfOpenProbeInFlight = false;
    this.lastErrorCode = null;
    this.lastFailureAt = null;
  }

  canAttempt() {
    if (this.state === "closed") {
      return { allowed: true, state: "closed", retryAfterMs: 0 };
    }
    if (this.state === "open") {
      const remaining = this.openUntil - this.now();
      if (remaining > 0) {
        return { allowed: false, state: "open", retryAfterMs: remaining };
      }
      this.state = "half-open";
      this.halfOpenProbeInFlight = true;
      return { allowed: true, state: "half-open", retryAfterMs: 0 };
    }
    // half-open: permit only one concurrent probe so reconnect storms cannot happen.
    if (this.halfOpenProbeInFlight) {
      return { allowed: false, state: "half-open", retryAfterMs: Math.min(this.cooldownMs, 1_000) };
    }
    this.halfOpenProbeInFlight = true;
    return { allowed: true, state: "half-open", retryAfterMs: 0 };
  }

  recordSuccess() {
    this.state = "closed";
    this.consecutiveFailures = 0;
    this.openUntil = 0;
    this.halfOpenProbeInFlight = false;
  }

  recordFailure(errorCode = "TRANSPORT_ERROR") {
    this.lastErrorCode = errorCode;
    this.lastFailureAt = this.now();
    if (this.state === "half-open") {
      this.halfOpenProbeInFlight = false;
      this.consecutiveFailures += 1;
      this.state = "open";
      this.openUntil = this.lastFailureAt + this.cooldownMs;
      return this.snapshot();
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.openUntil = this.lastFailureAt + this.cooldownMs;
    }
    return this.snapshot();
  }

  snapshot() {
    const nowMs = this.now();
    const retryAfterMs = this.state === "open" ? Math.max(0, this.openUntil - nowMs) : 0;
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      failureThreshold: this.failureThreshold,
      cooldownMs: this.cooldownMs,
      retryAfterMs,
      lastErrorCode: this.lastErrorCode,
      lastFailureAt: this.lastFailureAt,
    };
  }
}

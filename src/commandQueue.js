'use strict';

const EventEmitter = require('events');

/**
 * Serialized FIFO async command queue with automatic retry & telemetry stats.
 * Prevents concurrent conflicting CDP/X11 operations (clicks, typing, navigates, tab switches).
 */
class CommandQueue extends EventEmitter {
  constructor({ maxQueue = 80, defaultRetries = 2, defaultTimeoutMs = 20000 } = {}) {
    super();
    this.maxQueue = maxQueue;
    this.defaultRetries = defaultRetries;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.queue = [];
    this.running = null; // { id, name, startedAt, attempt, maxAttempts }
    this.seq = 0;
    this.stats = {
      completed: 0,
      failed: 0,
      retried: 0,
      dropped: 0,
      lastOp: null,
      lastError: null,
      lastDurationMs: 0,
    };
  }

  enqueue(name, fn, opts = {}) {
    const retries = opts.retries ?? this.defaultRetries;
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const coalesceKey = opts.coalesceKey || null;
    const silent = Boolean(opts.silent);

    // Optional coalescing for high-frequency events (e.g. mouseMoved)
    if (coalesceKey) {
      for (let i = this.queue.length - 1; i >= 0; i--) {
        if (this.queue[i].coalesceKey === coalesceKey) {
          this.queue[i].resolve(null);
          this.queue.splice(i, 1);
          this.stats.dropped += 1;
        }
      }
    }

    if (this.queue.length >= this.maxQueue) {
      this.stats.dropped += 1;
      const err = new Error('Hàng đợi thao tác đang đầy, vui lòng thử lại sau giây lát.');
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      const task = {
        id: ++this.seq,
        name: name || 'op',
        fn,
        retries,
        timeoutMs,
        coalesceKey,
        silent,
        resolve,
        reject,
        enqueuedAt: Date.now(),
      };
      this.queue.push(task);
      this._emitState();
      this._drain();
    });
  }

  async _runWithTimeout(fn, timeoutMs, opName) {
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve().then(() => fn()),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Timeout thao tác '${opName}' sau ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async _drain() {
    if (this.running) return;
    const task = this.queue.shift();
    if (!task) {
      this._emitState();
      return;
    }

    const maxAttempts = Math.max(1, 1 + task.retries);
    let lastErr = null;
    let succeeded = false;
    let result = undefined;
    const startedAt = Date.now();

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      this.running = {
        id: task.id,
        name: task.name,
        startedAt,
        attempt,
        maxAttempts,
      };
      this._emitState();

      try {
        result = await this._runWithTimeout(task.fn, task.timeoutMs, task.name);
        succeeded = true;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts) {
          this.stats.retried += 1;
          const backoffMs = Math.min(1200, 180 * attempt);
          await new Promise((r) => setTimeout(r, backoffMs));
        }
      }
    }

    const dur = Date.now() - startedAt;
    this.stats.lastDurationMs = dur;
    this.stats.lastOp = task.name;
    this.running = null;

    if (succeeded) {
      this.stats.completed += 1;
      this.stats.lastError = null;
      task.resolve(result);
    } else {
      this.stats.failed += 1;
      this.stats.lastError = lastErr ? lastErr.message : 'Unknown queue error';
      task.reject(lastErr);
    }

    this._emitState();
    if (this.queue.length > 0) {
      setImmediate(() => this._drain());
    }
  }

  getStatus() {
    return {
      depth: this.queue.length,
      running: this.running
        ? {
            name: this.running.name,
            attempt: this.running.attempt,
            maxAttempts: this.running.maxAttempts,
            elapsedMs: Date.now() - this.running.startedAt,
          }
        : null,
      completed: this.stats.completed,
      failed: this.stats.failed,
      retried: this.stats.retried,
      dropped: this.stats.dropped,
      lastOp: this.stats.lastOp,
      lastError: this.stats.lastError,
      lastDurationMs: this.stats.lastDurationMs,
    };
  }

  _emitState() {
    this.emit('stateChanged', this.getStatus());
  }
}

module.exports = { CommandQueue };

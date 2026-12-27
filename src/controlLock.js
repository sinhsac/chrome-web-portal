'use strict';

const EventEmitter = require('events');

/**
 * Single-Controller Remote Control Lock.
 * Prevents multiple simultaneous LAN users from colliding on mouse, keyboard, and tabs.
 * One client holds the control lock; all others stay in View-Only mode.
 */
class ControlLock extends EventEmitter {
  constructor({ idleTimeoutSec = 180, disconnectGraceSec = 15 } = {}) {
    super();
    this.idleTimeoutSec = idleTimeoutSec;
    this.disconnectGraceSec = disconnectGraceSec;
    this.holder = null; // { clientId, name, acquiredAt, lastActivityAt }
    this.lockEnabled = true; // when true, first user acquires exclusive lock on action
    this._disconnectTimer = null;
    this._pendingRequest = null; // { clientId, name, requestedAt }
    this._tickTimer = setInterval(() => this._checkExpiry(), 5000);
  }

  _checkExpiry() {
    if (!this.holder) return;
    const idleMs = Date.now() - this.holder.lastActivityAt;
    if (idleMs > this.idleTimeoutSec * 1000) {
      const prev = this.holder;
      this.holder = null;
      this._pendingRequest = null;
      this.emit('changed', this.getStatus());
      this.emit('expired', prev);
    }
  }

  getStatus(forClientId = null) {
    const now = Date.now();
    const idleSec = this.holder ? Math.max(0, Math.round((now - this.holder.lastActivityAt) / 1000)) : 0;
    const isOwner = Boolean(forClientId && this.holder && this.holder.clientId === forClientId);
    const isLockedByOther = Boolean(
      this.lockEnabled && this.holder && forClientId && this.holder.clientId !== forClientId
    );
    return {
      lockEnabled: this.lockEnabled,
      locked: Boolean(this.holder),
      holder: this.holder
        ? {
            clientId: this.holder.clientId,
            name: this.holder.name,
            acquiredAt: this.holder.acquiredAt,
            idleSec,
            remainingSec: Math.max(0, this.idleTimeoutSec - idleSec),
          }
        : null,
      pendingRequest: this._pendingRequest,
      isOwner,
      isLockedByOther,
      canControl: !isLockedByOther,
    };
  }

  acquire(clientId, name = 'Thiết bị LAN', { force = false } = {}) {
    if (!clientId) return { ok: false, error: 'Thiếu mã thiết bị (clientId).' };
    if (this._disconnectTimer && this.holder?.clientId === clientId) {
      clearTimeout(this._disconnectTimer);
      this._disconnectTimer = null;
    }

    const now = Date.now();
    const cleanName = String(name || 'Thiết bị LAN').trim().slice(0, 40) || 'Thiết bị LAN';

    if (!this.holder || this.holder.clientId === clientId || force || !this.lockEnabled) {
      const wasTakeover = Boolean(force && this.holder && this.holder.clientId !== clientId);
      const prev = this.holder;
      this.holder = {
        clientId,
        name: cleanName,
        acquiredAt: this.holder?.clientId === clientId ? this.holder.acquiredAt : new Date(now).toISOString(),
        lastActivityAt: now,
      };
      this._pendingRequest = null;
      this.emit('changed', this.getStatus());
      return {
        ok: true,
        takeover: wasTakeover,
        previousHolder: wasTakeover ? prev : null,
        status: this.getStatus(clientId),
      };
    }

    return {
      ok: false,
      locked: true,
      error: `${this.holder.name} đang giữ quyền điều khiển. Bạn đang ở chế độ Chỉ xem.`,
      status: this.getStatus(clientId),
    };
  }

  release(clientId, { force = false } = {}) {
    if (!this.holder) return { ok: true, status: this.getStatus(clientId) };
    if (!force && this.holder.clientId !== clientId) {
      return {
        ok: false,
        error: `Chỉ ${this.holder.name} mới có thể nhả quyền điều khiển.`,
        status: this.getStatus(clientId),
      };
    }
    this.holder = null;
    this._pendingRequest = null;
    if (this._disconnectTimer) {
      clearTimeout(this._disconnectTimer);
      this._disconnectTimer = null;
    }
    this.emit('changed', this.getStatus());
    return { ok: true, status: this.getStatus(clientId) };
  }

  requestControl(clientId, name = 'Thiết bị LAN') {
    if (!clientId) return { ok: false, error: 'Thiếu clientId' };
    if (!this.holder || this.holder.clientId === clientId) {
      return this.acquire(clientId, name);
    }
    this._pendingRequest = {
      clientId,
      name: String(name || 'Thiết bị LAN').trim().slice(0, 40),
      requestedAt: new Date().toISOString(),
    };
    this.emit('request', this._pendingRequest);
    this.emit('changed', this.getStatus());
    return { ok: true, requested: true, status: this.getStatus(clientId) };
  }

  setEnabled(enabled) {
    this.lockEnabled = Boolean(enabled);
    if (!this.lockEnabled) {
      this.holder = null;
      this._pendingRequest = null;
    }
    this.emit('changed', this.getStatus());
    return this.getStatus();
  }

  touch(clientId, name = 'Thiết bị LAN') {
    if (!this.lockEnabled) return { allowed: true };
    if (!clientId) return { allowed: true };

    if (!this.holder) {
      // Auto-acquire on first interactive action when free
      this.acquire(clientId, name);
      return { allowed: true, autoAcquired: true };
    }
    if (this.holder.clientId === clientId) {
      this.holder.lastActivityAt = Date.now();
      if (this._disconnectTimer) {
        clearTimeout(this._disconnectTimer);
        this._disconnectTimer = null;
      }
      return { allowed: true };
    }
    return {
      allowed: false,
      error: `${this.holder.name} đang giữ quyền điều khiển — bạn đang ở chế độ Chỉ xem.`,
      status: this.getStatus(clientId),
    };
  }

  onClientConnected(clientId) {
    if (this.holder && this.holder.clientId === clientId && this._disconnectTimer) {
      clearTimeout(this._disconnectTimer);
      this._disconnectTimer = null;
    }
  }

  onClientDisconnected(clientId, hasRemainingSocketsForClient) {
    if (!this.holder || this.holder.clientId !== clientId) return;
    if (hasRemainingSocketsForClient) return;
    if (this._disconnectTimer) clearTimeout(this._disconnectTimer);
    this._disconnectTimer = setTimeout(() => {
      this._disconnectTimer = null;
      if (this.holder && this.holder.clientId === clientId) {
        this.holder = null;
        this._pendingRequest = null;
        this.emit('changed', this.getStatus());
      }
    }, this.disconnectGraceSec * 1000);
  }

  shutdown() {
    if (this._tickTimer) clearInterval(this._tickTimer);
    if (this._disconnectTimer) clearTimeout(this._disconnectTimer);
  }
}

module.exports = { ControlLock };

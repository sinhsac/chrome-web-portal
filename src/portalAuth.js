'use strict';

const crypto = require('crypto');

const CACHE_TTL_MS = 30 * 1000;
const tokenCache = new Map();

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function pruneCache() {
  const now = Date.now();
  for (const [k, v] of tokenCache.entries()) {
    if (v.expiresAt <= now) tokenCache.delete(k);
  }
  if (tokenCache.size > 200) {
    const firstKey = tokenCache.keys().next().value;
    if (firstKey) tokenCache.delete(firstKey);
  }
}

function normalizeBase(url) {
  return String(url || process.env.AUTH_API_BASE || 'https://hotrogiaiphapso.info')
    .trim()
    .replace(/\/+$/, '');
}

function isAdminUser(user) {
  if (!user || typeof user !== 'object') return false;
  if (user.status && String(user.status).toLowerCase() !== 'active') return false;
  return String(user.role || '').trim().toLowerCase() === 'admin';
}

function isUserAllowed(user, { allowNonAdmin = false } = {}) {
  if (!user || typeof user !== 'object') return false;
  if (user.status && String(user.status).toLowerCase() !== 'active') return false;
  if (isAdminUser(user)) return true;
  return Boolean(allowNonAdmin);
}

async function callAuthApi(baseUrl, endpoint, { method = 'GET', token = null, body = null, timeoutMs = 12000 } = {}) {
  const url = `${normalizeBase(baseUrl)}${endpoint.startsWith('/') ? endpoint : '/' + endpoint}`;
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== null) headers['Content-Type'] = 'application/json';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function verifyToken(token, { baseUrl, allowNonAdmin = false, bypassCache = false } = {}) {
  if (!token || typeof token !== 'string' || token.length < 16) {
    return { valid: false, status: 401, error: 'Vui lòng đăng nhập bằng tài khoản hotrogiaiphapso.info.' };
  }

  const key = hashToken(token);
  const now = Date.now();
  if (!bypassCache) {
    const cached = tokenCache.get(key);
    if (cached && cached.expiresAt > now && cached.baseUrl === normalizeBase(baseUrl)) {
      if (!isUserAllowed(cached.user, { allowNonAdmin })) {
        return {
          valid: false,
          status: 403,
          error: 'Truy cập bị từ chối: Hệ thống chỉ cho phép tài khoản quyền admin.',
        };
      }
      return { valid: true, user: cached.user };
    }
  }

  let result;
  try {
    result = await callAuthApi(baseUrl, '/me', { method: 'GET', token });
  } catch (err) {
    return {
      valid: false,
      status: 502,
      error: `Không thể kết nối tới Auth API (${normalizeBase(baseUrl)}): ${err.message}`,
    };
  }

  if (!result.ok || !result.data || !result.data.username) {
    tokenCache.delete(key);
    return {
      valid: false,
      status: 401,
      error: result.data?.error || 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.',
    };
  }

  const user = result.data;
  if (!isUserAllowed(user, { allowNonAdmin })) {
    tokenCache.delete(key);
    return {
      valid: false,
      status: 403,
      error: 'Truy cập bị từ chối: Hệ thống chỉ cho phép tài khoản quyền admin.',
    };
  }

  pruneCache();
  tokenCache.set(key, { user, baseUrl: normalizeBase(baseUrl), expiresAt: now + CACHE_TTL_MS });
  return { valid: true, user };
}

function invalidateToken(token) {
  if (!token) return;
  tokenCache.delete(hashToken(token));
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function extractToken(req) {
  const authHeader = req.headers?.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const t = authHeader.slice(7).trim();
    if (t) return t;
  }
  if (req.headers?.['x-portal-token']) {
    return String(req.headers['x-portal-token']).trim();
  }
  if (req.query?.token) {
    return String(req.query.token).trim();
  }
  const cookies = parseCookies(req.headers?.cookie || '');
  if (cookies.mybrowser_auth) {
    return cookies.mybrowser_auth;
  }
  return '';
}

module.exports = {
  normalizeBase,
  isAdminUser,
  isUserAllowed,
  callAuthApi,
  verifyToken,
  invalidateToken,
  parseCookies,
  extractToken,
};

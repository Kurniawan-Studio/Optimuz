/**
 * Thin client for the OPTIMUS server API.
 *
 * The browser never talks to Supabase directly: it sends the
 * signed-in user's access token to our Rust server, which validates everything
 * and owns the secrets.
 */

const ACCESS_KEY = 'optimus.access_token';
const REFRESH_KEY = 'optimus.refresh_token';

class ApiError extends Error {
  constructor(message, { status = 0, code = 'network_error' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export const tokenStore = {
  get access() {
    try { return localStorage.getItem(ACCESS_KEY) || ''; } catch { return ''; }
  },
  get refresh() {
    try { return localStorage.getItem(REFRESH_KEY) || ''; } catch { return ''; }
  },
  save({ access, refresh } = {}) {
    try {
      if (access) localStorage.setItem(ACCESS_KEY, access);
      if (refresh) localStorage.setItem(REFRESH_KEY, refresh);
    } catch { /* private mode: keep the session in memory only */ }
  },
  clear() {
    try {
      localStorage.removeItem(ACCESS_KEY);
      localStorage.removeItem(REFRESH_KEY);
    } catch { /* ignore */ }
  },
};

async function refreshSession() {
  const refresh = tokenStore.refresh;
  if (!refresh) throw new ApiError('Sesi tidak dapat diperbarui.', { status: 401, code: 'unauthorized' });
  const payload = await request('/auth/refresh', {
    method: 'POST',
    auth: false,
    body: { refresh_token: refresh },
  }, true);
  tokenStore.save({
    access: payload && payload.access_token,
    refresh: payload && payload.refresh_token,
  });
}

// Every request carries a deadline. Without it a stalled connection leaves the
// boot screen on "Menghubungi server inventaris…" forever.
const DEFAULT_TIMEOUT = 8000;

async function request(
  path,
  { method = 'GET', body, auth = true, signal, timeout = DEFAULT_TIMEOUT } = {},
  retried = false,
) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const token = auth ? tokenStore.access : '';
  if (token) headers.Authorization = `Bearer ${token}`;

  const controller = new AbortController();
  const timer = timeout > 0 ? setTimeout(() => controller.abort(), timeout) : null;
  const forwardAbort = () => controller.abort();
  const callerAborted = () => !!(signal && signal.aborted);
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }

  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers,
      signal: controller.signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    if (callerAborted()) throw err;
    if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      throw new ApiError(
        `Server OPTIMUS tidak merespons dalam ${Math.round(timeout / 1000)} detik. Periksa server lalu coba lagi.`,
        { code: 'timeout' },
      );
    }
    throw new ApiError(
      'Server OPTIMUS tidak dapat dihubungi. Pastikan server berjalan (cargo run -p optimus-server).',
      { code: 'server_unreachable' },
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', forwardAbort);
  }

  // Access tokens are short-lived. Refresh once, then replay the original
  // request; if refresh fails, fall through to the original 401 so the UI can
  // ask the user to sign in again.
  if (response.status === 401 && auth && !retried && tokenStore.refresh) {
    try {
      await refreshSession();
      return request(path, { method, body, auth, signal }, true);
    } catch {
      tokenStore.clear();
    }
  }

  const text = await response.text();
  let payload = null;
  if (text) {
    try { payload = JSON.parse(text); } catch { payload = null; }
  }

  if (!response.ok) {
    const detail = payload && payload.error ? payload.error : null;
    const message = detail && detail.message
      ? detail.message
      : `Permintaan gagal (${response.status}).`;
    throw new ApiError(message, {
      status: response.status,
      code: detail && detail.code ? detail.code : 'request_failed',
    });
  }

  return payload;
}

export const api = {
  // Config is a tiny static payload, so a short deadline is plenty and a
  // hung connection fails in seconds instead of blocking the whole app.
  config: (options) => request('/config', { auth: false, timeout: 2500, ...options }),

  async me() {
    if (!tokenStore.access) return null;
    const payload = await request('/auth/me');
    return payload ? payload.user : null;
  },

  async login(username, password) {
    const payload = await request('/auth/login', {
      method: 'POST',
      auth: false,
      body: { username, password },
    });
    tokenStore.save({
      access: payload && payload.access_token,
      refresh: payload && payload.refresh_token,
    });
    return payload;
  },

  async signup(username, password) {
    const payload = await request('/auth/signup', {
      method: 'POST',
      auth: false,
      body: { username, password },
    });
    if (payload && payload.access_token) {
      tokenStore.save({ access: payload.access_token, refresh: payload.refresh_token });
    }
    return payload;
  },

  async logout() {
    // Cabut sesi di server dulu (best-effort), lalu bersihkan token lokal.
    try {
      await request('/auth/logout', { method: 'POST' });
    } catch {
      // offline / token sudah mati — tetap lanjut membersihkan lokal.
    }
    tokenStore.clear();
  },

  listItems: () => request('/items'),
  createItem: (input) => request('/items', { method: 'POST', body: input }),
  updateItem: (id, input) => request(`/items/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
  }),
  deleteItem: (id) => request(`/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  preview: (input) => request('/preview', { method: 'POST', body: input, auth: false }),
};

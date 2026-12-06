/** Shared application state — config, signed-in user and auth callbacks. */
export const app = {
  config: null,
  user: null,
  onAuthenticated: null,
  onSignedOut: null,
};

export function setConfig(config) {
  app.config = config;
}

export function setUser(user) {
  app.user = user;
}

export function isSupabaseAuth() {
  // Mode `username` = Supabase terisi: login nama pengguna + 5 angka wajib.
  return !!(app.config && app.config.auth && app.config.auth.mode === 'username');
}

export function requiresLogin() {
  return isSupabaseAuth() && !app.user;
}

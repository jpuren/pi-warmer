export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-PiWarmer': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // Network failure: the pi-warmer server is down or unreachable.
    window.dispatchEvent(new CustomEvent('pw:network-error'));
    throw new ApiError('Cannot reach the pi-warmer server', 0);
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && !path.startsWith('/auth/')) {
    window.dispatchEvent(new CustomEvent('pw:unauthorized'));
  }
  if (!res.ok) throw new ApiError(data?.error || `HTTP ${res.status}`, res.status);
  return data;
}

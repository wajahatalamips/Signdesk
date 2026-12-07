export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || `Request failed (${status})`);
    this.status = status;
    this.body = body;
  }
}

/**
 * fetch wrapper for the JSON API. Sends the session cookie and the header the
 * server requires on mutating requests.
 */
export async function api(path, { method = 'GET', body, headers = {}, raw = false } = {}) {
  const h = { 'X-Requested-With': 'fetch', ...headers };
  let payload = body;
  if (body !== undefined && !(body instanceof FormData)) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, { method, headers: h, body: payload, credentials: 'same-origin' });
  if (raw) {
    if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => null));
    return res;
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

export async function fetchArrayBuffer(path, headers) {
  const res = await api(path, { raw: true, headers });
  return res.arrayBuffer();
}

/** Trigger a browser download of a file from the API. */
export async function downloadFile(path, headers, fallbackName = 'document.pdf') {
  const res = await api(path, { raw: true, headers });
  const blob = await res.blob();
  const cd = res.headers.get('content-disposition') || '';
  const name = /filename="([^"]+)"/.exec(cd)?.[1] || fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

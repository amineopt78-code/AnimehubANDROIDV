// sources/device-request.js — adapts CapacitorHttp (native Android HTTP, no CORS) to the `request`
// contract used by the source resolvers: request({ method, url, headers, body, followRedirects }).
// Redirects are handled by the resolver itself so every hop is validated (HTTPS, host, hop limit).
export function createDeviceRequest(http, { timeoutMs = 20000 } = {}) {
  return async ({ method = 'GET', url, headers = {}, body }) => {
    const response = await http.request({
      method, url, headers, data: body, responseType: 'text',
      disableRedirects: true, connectTimeout: timeoutMs, readTimeout: timeoutMs
    });
    return { status: response.status, headers: response.headers || {}, data: response.data, url: response.url || url };
  };
}

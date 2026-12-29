// Count received bytes as well as checking Content-Length. The caller owns
// the request timeout, allowed content type and domain-specific error.
export async function readResponseBytes(response, maxBytes, tooLarge) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (declared > maxBytes) {
    try { await response.body?.cancel?.(); } catch {}
    throw tooLarge();
  }
  if (!response.body?.getReader) {
    const body = await response.arrayBuffer();
    if (body.byteLength > maxBytes) throw tooLarge();
    return Buffer.from(body);
  }

  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw tooLarge();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
}

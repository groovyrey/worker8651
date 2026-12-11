const MAX_SKEW_MS = 5 * 60 * 1000;

export function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Verifies an HMAC-signed request from the tools app and returns the signed
 * user id (the Google email). Returns null when the signature is missing,
 * stale, or invalid.
 */
export async function verifyToolsUser(
  request: Request,
  secret: string
): Promise<string | null> {
  const userId = request.headers.get('X-Tools-User') ?? '';
  const timestamp = Number(request.headers.get('X-Tools-Timestamp') ?? '');
  const signature = request.headers.get('X-Tools-Signature') ?? '';

  if (!userId || !Number.isFinite(timestamp) || !signature) return null;
  if (Math.abs(Date.now() - timestamp) > MAX_SKEW_MS) return null;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${userId}.${timestamp}`)
  );
  const expected = hex(mac);

  if (expected.length !== signature.length) return null;
  let diff = 0;
  for (let index = 0; index < expected.length; index++) {
    diff |= expected.charCodeAt(index) ^ signature.charCodeAt(index);
  }
  return diff === 0 ? userId : null;
}

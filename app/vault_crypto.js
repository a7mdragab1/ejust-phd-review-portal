/**
 * Zero-Knowledge WebCrypto AES-256-GCM + PBKDF2-SHA256 (600,000 iterations).
 * Binary blob format: [12-byte random IV] || [AES-256-GCM ciphertext + 16-byte auth tag].
 */
const te = new TextEncoder();
const td = new TextDecoder();

export function b64ToBytes(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export async function deriveMasterKey(passphrase, saltB64, iterations) {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    te.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: b64ToBytes(saltB64),
      iterations: Number(iterations || 600000),
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptBytes(masterKey, plainBytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, masterKey, plainBytes),
  );
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);
  return out;
}

export async function decryptBytes(masterKey, blobBuffer) {
  const u8 = blobBuffer instanceof Uint8Array ? blobBuffer : new Uint8Array(blobBuffer);
  if (u8.byteLength < 29) throw new Error("Encrypted payload truncated");
  const iv = u8.subarray(0, 12);
  const ct = u8.subarray(12);
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, masterKey, ct);
  return new Uint8Array(plainBuf);
}

export async function encryptJson(masterKey, obj) {
  return encryptBytes(masterKey, te.encode(JSON.stringify(obj)));
}

export async function decryptJson(masterKey, blobBuffer) {
  const plain = await decryptBytes(masterKey, blobBuffer);
  return JSON.parse(td.decode(plain));
}

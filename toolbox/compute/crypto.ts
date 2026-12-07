import type { Json } from "../types.ts";
import {
  base64ToBytes,
  bufferSource,
  bytesToBase64,
  bytesToHex,
  fromHex,
  utf8,
} from "../util.ts";

// --- crypto helpers ---------------------------------------------------------

export const HASHES: Record<string, string> = {
  "sha-1": "SHA-1",
  sha1: "SHA-1",
  "sha-256": "SHA-256",
  sha256: "SHA-256",
  "sha-384": "SHA-384",
  sha384: "SHA-384",
  "sha-512": "SHA-512",
  sha512: "SHA-512",
};

export async function hmac(
  algo: string,
  key: string,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  const normalized = algo.toLowerCase();
  const jwtHash = normalized.match(/^hs(256|384|512)$/);
  const subtleAlgo = HASHES[jwtHash ? `sha-${jwtHash[1]}` : normalized];
  if (!subtleAlgo) throw new Error(`unsupported HMAC algorithm "${algo}"`);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    bufferSource(utf8(key)),
    { name: "HMAC", hash: subtleAlgo },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, bufferSource(bytes)),
  );
}

export const b64url = (bytes: Uint8Array): string =>
  bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );

export function jwtDecode(token: string): Json {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("not a JWT: expected three dot-separated segments");
  }
  const dec = (s: string): Json =>
    JSON.parse(
      new TextDecoder().decode(
        base64ToBytes(s.replace(/-/g, "+").replace(/_/g, "/")),
      ),
    ) as Json;
  const header = dec(parts[0]);
  const payload = dec(parts[1]);
  const exp = typeof payload.exp === "number"
    ? new Date(payload.exp * 1000).toISOString()
    : undefined;
  const iat = typeof payload.iat === "number"
    ? new Date(payload.iat * 1000).toISOString()
    : undefined;
  return {
    header,
    payload,
    signature_bytes:
      base64ToBytes(parts[2].replace(/-/g, "+").replace(/_/g, "/")).length,
    ...(exp
      ? { expires_at: exp, expired: Date.now() > Number(payload.exp) * 1000 }
      : {}),
    ...(iat ? { issued_at: iat } : {}),
  };
}

export async function jwtSign(
  payload: Json,
  secret: string,
  alg = "HS256",
): Promise<string> {
  const enc = (obj: Json): string => b64url(utf8(JSON.stringify(obj)));
  const header = enc({ alg, typ: "JWT" });
  const body = enc(payload);
  const signingInput = `${header}.${body}`;
  const sig = await hmac(alg, secret, utf8(signingInput));
  return `${signingInput}.${b64url(sig)}`;
}

const ENTITY_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function encodeValue(data: string, to: string): string {
  switch (to) {
    case "base64":
      return bytesToBase64(utf8(data));
    case "base64url":
      return b64url(utf8(data));
    case "hex":
      return bytesToHex(utf8(data));
    case "url":
      return encodeURIComponent(data);
    case "html":
      return data.replace(/[&<>"']/g, (c) => ENTITY_MAP[c]);
    case "entities":
      return data.replace(/[\u0080-\uffff]/g, (c) => `&#${c.codePointAt(0)};`);
    default:
      throw new Error(`unsupported encoding "${to}"`);
  }
}

export function decodeValue(data: string, from: string): string {
  switch (from) {
    case "base64":
      return new TextDecoder().decode(base64ToBytes(data));
    case "base64url":
      return new TextDecoder().decode(
        base64ToBytes(data.replace(/-/g, "+").replace(/_/g, "/")),
      );
    case "hex":
      return new TextDecoder().decode(fromHex(data));
    case "url":
      return decodeURIComponent(data);
    case "html":
      return data.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, g: string) => {
        if (g[0] === "#") {
          const code = g[1].toLowerCase() === "x"
            ? parseInt(g.slice(2), 16)
            : parseInt(g.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : m;
        }
        return ({
          amp: "&",
          lt: "<",
          gt: ">",
          quot: '"',
          apos: "'",
          nbsp: " ",
        } as Record<string, string>)[g.toLowerCase()] ?? m;
      });
    default:
      throw new Error(`unsupported decoding "${from}"`);
  }
}

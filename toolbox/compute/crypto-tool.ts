/** computeTools: crypto tool specification. */
import type { ToolSpec } from "../types.ts";
import {
  bufferSource,
  bytesToBase64,
  bytesToHex,
  isObj,
  nanoid,
  ulid,
  utf8,
  uuidv7,
} from "../util.ts";
import {
  b64url,
  decodeValue,
  encodeValue,
  HASHES,
  hmac,
  jwtDecode,
  jwtSign,
} from "./crypto.ts";

export function cryptoTool(): ToolSpec {
  return {
    name: "crypto", parallelizable: true,
    kind: "crypto",
    aliases: ["hash", "digest", "hmac", "uuid", "jwt", "encode", "base64"],
    deterministic: true,
    description:
      "Hashing, HMAC, ids and encodings: SHA-1/256/384/512 digests, HMAC signatures, UUIDv4/v7, ULID, nanoid, base64/base64url/hex/URL/HTML encode & decode, and JWT decode or HS256/384/512 signing. Exact bytes, no guessing.",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: [
            "digest",
            "hmac",
            "id",
            "encode",
            "decode",
            "jwt_decode",
            "jwt_sign",
          ],
          default: "digest",
        },
        data: {
          type: "string",
          description: "Input text (or token for jwt_decode).",
        },
        algorithm: {
          type: "string",
          default: "sha-256",
          description:
            "sha-1|sha-256|sha-384|sha-512, or HS256/384/512 for jwt_sign.",
        },
        key: { type: "string", description: "HMAC key or JWT secret." },
        secret: {
          type: "string",
          description: "Alias for key, used by jwt_sign.",
        },
        id_kind: {
          type: "string",
          enum: ["uuid4", "uuid7", "ulid", "nanoid"],
          default: "uuid7",
        },
        encoding: {
          type: "string",
          enum: ["base64", "base64url", "hex", "url", "html"],
          default: "base64",
        },
        count: { type: "integer", minimum: 1, maximum: 20, default: 1 },
        payload: { type: "object", description: "Claims for jwt_sign." },
        output: {
          type: "string",
          enum: ["hex", "base64", "base64url"],
          default: "hex",
        },
      },
      required: ["op"],
      additionalProperties: false,
    },
    run: async (args) => {
      const op = String(args.op ?? "digest");
      const data = String(args.data ?? "");
      const algorithm = String(args.algorithm ?? "sha-256").toLowerCase();
      if (op === "digest") {
        const subtleAlgo = HASHES[algorithm];
        if (!subtleAlgo) {
          throw new Error(`unsupported algorithm "${algorithm}"`);
        }
        if (data.length > 1_000_000) throw new Error("input exceeds 1MB");
        const bytes = new Uint8Array(
          await crypto.subtle.digest(subtleAlgo, bufferSource(utf8(data))),
        );
        const output = String(args.output ?? "hex");
        const encodings = {
          hex: bytesToHex(bytes),
          base64: bytesToBase64(bytes),
          base64url: b64url(bytes),
        };
        return {
          op,
          algorithm,
          bytes: bytes.length,
          encoding: output,
          digest: encodings[output as keyof typeof encodings],
          ...encodings,
        };
      }
      if (op === "hmac") {
        const key = String(args.key ?? args.secret ?? "");
        if (!key) throw new Error("key is required");
        const bytes = await hmac(algorithm, key, utf8(data));
        return {
          op,
          algorithm,
          hex: bytesToHex(bytes),
          base64: bytesToBase64(bytes),
          base64url: b64url(bytes),
          bytes: bytes.length,
        };
      }
      if (op === "id") {
        const count = Math.max(1, Math.min(20, Number(args.count ?? 1)));
        const kind = String(args.id_kind ?? "uuid7");
        const ids = Array.from({ length: count }, () => {
          if (kind === "uuid4") return crypto.randomUUID();
          if (kind === "uuid7") return uuidv7();
          if (kind === "ulid") return ulid();
          return nanoid();
        });
        return { op, kind, count, ids, id: ids[0] };
      }
      if (op === "encode") {
        return {
          op,
          encoding: String(args.encoding ?? "base64"),
          result: encodeValue(data, String(args.encoding ?? "base64")),
        };
      }
      if (op === "decode") {
        return {
          op,
          encoding: String(args.encoding ?? "base64"),
          result: decodeValue(data.trim(), String(args.encoding ?? "base64")),
        };
      }
      if (op === "jwt_decode") {
        const token = data.trim();
        if (!token) throw new Error("data must be the JWT");
        return { op, ...jwtDecode(token) };
      }
      if (op === "jwt_sign") {
        const secret = String(args.secret ?? args.key ?? "");
        if (!secret) throw new Error("secret is required");
        const payload = isObj(args.payload) ? args.payload : {};
        const suppliedAlg = algorithm.toUpperCase();
        const hashToJwt: Record<string, string> = {
          "SHA-256": "HS256",
          SHA256: "HS256",
          "SHA-384": "HS384",
          SHA384: "HS384",
          "SHA-512": "HS512",
          SHA512: "HS512",
        };
        const alg = /^HS(256|384|512)$/.test(suppliedAlg)
          ? suppliedAlg
          : hashToJwt[suppliedAlg];
        if (!alg) throw new Error(`unsupported JWT algorithm "${algorithm}"`);
        const token = await jwtSign(payload, secret, alg);
        return { op, algorithm: alg, token, ...jwtDecode(token) };
      }
      throw new Error(`unknown op "${op}"`);
    },
  };
}

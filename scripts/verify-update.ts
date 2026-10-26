import { createHash, createPublicKey, verify } from "node:crypto";

/** Tauri wraps Minisign text in Base64. Verify the hashed signature and its
 * trusted comment against the public key already trusted by installed apps.
 * Format: https://jedisct1.github.io/minisign/#signature-format
 */
export function verifyUpdate(
  data: Buffer,
  encodedSignature: string,
  encodedKey: string,
) {
  const keyLines = Buffer.from(encodedKey, "base64")
    .toString("utf8")
    .trim()
    .split(/\r?\n/);
  const signatureLines = Buffer.from(encodedSignature, "base64")
    .toString("utf8")
    .trim()
    .split(/\r?\n/);
  const key = Buffer.from(keyLines[1] ?? "", "base64");
  const signed = Buffer.from(signatureLines[1] ?? "", "base64");
  const globalSignature = Buffer.from(signatureLines[3] ?? "", "base64");
  const comment = signatureLines[2] ?? "";
  if (
    key.length !== 42 ||
    key.subarray(0, 2).toString() !== "Ed" ||
    signed.length !== 74 ||
    signed.subarray(0, 2).toString() !== "ED" ||
    !key.subarray(2, 10).equals(signed.subarray(2, 10)) ||
    !comment.startsWith("trusted comment: ") ||
    globalSignature.length !== 64
  )
    throw new Error(
      "The updater signature does not match the configured public key or supported Minisign format.",
    );
  const publicKey = createPublicKey({
    // RFC 8410 SubjectPublicKeyInfo prefix for a raw 32-byte Ed25519 key.
    key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      key.subarray(10),
    ]),
    format: "der",
    type: "spki",
  });
  const signature = signed.subarray(10);
  const digest = createHash("blake2b512").update(data).digest();
  const trusted = Buffer.concat([
    signature,
    Buffer.from(comment.slice("trusted comment: ".length)),
  ]);
  if (
    !verify(null, digest, publicKey, signature) ||
    !verify(null, trusted, publicKey, globalSignature)
  )
    throw new Error(
      "Updater signature verification failed. Restore the original signing key; do not publish this package.",
    );
}

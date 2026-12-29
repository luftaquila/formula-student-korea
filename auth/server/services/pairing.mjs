import crypto from "crypto";

import { createMinuteWindow } from "../../../shared/server/request-window.mjs";

export function createPairingService({ db, now }) {
  /* ============================================
   Kiosk device pairing and lifecycle
   ============================================ */
  const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

  const pairingLimiter = createMinuteWindow(now);

  function pairingCodeHash(code) {
    return crypto
      .createHmac("sha256", process.env.JWT_SECRET || "")
      .update(`kiosk-pair:${code}`)
      .digest("base64url");
  }

  function createPairingCode() {
    return [...crypto.randomBytes(8)].map((byte) => PAIRING_ALPHABET[byte & 31]).join("");
  }

  function issuePairingCode(id) {
    const code = createPairingCode();
    db.prepare(
      `
    UPDATE kiosk_device
    SET pairing_code_hash = ?,
        pairing_code_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+10 minutes'),
        token_hash = NULL,
        revoked_at = NULL
    WHERE id = ?
  `,
    ).run(pairingCodeHash(code), id);
    const expiresAt = db
      .prepare("SELECT pairing_code_expires_at FROM kiosk_device WHERE id = ?")
      .get(id)?.pairing_code_expires_at;
    return { pairingCode: code, pairingCodeExpiresAt: expiresAt };
  }

  function deviceResponse(row) {
    return {
      id: row.id,
      name: row.name,
      scope: row.scope,
      status: row.revoked_at
        ? "revoked"
        : row.token_hash
          ? "active"
          : row.pairing_code_hash
            ? "pending"
            : "unpaired",
      pairingPending: !row.revoked_at && !!row.pairing_code_hash,
      pairingCodeExpiresAt: row.pairing_code_expires_at,
      createdAt: row.created_at,
      pairedAt: row.paired_at,
      lastSeenAt: row.last_seen_at,
      revokedAt: row.revoked_at,
      createdBy: row.created_by,
    };
  }

  return {
    countPairing: pairingLimiter.count,
    close: pairingLimiter.close,
    pairingCodeHash,
    issuePairingCode,
    deviceResponse,
  };
}

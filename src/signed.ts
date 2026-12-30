import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Values that monban hands out and later accepts back: client registrations,
 * authorization codes and tokens. They are signed, not stored, so the server
 * needs no database and survives restarts.
 */
export class Signer {
  constructor(private readonly secret: string) {
    if (secret.length < 32) throw new Error("The signing secret must be at least 32 characters long.");
  }

  /** `kind` keeps one sort of value from being accepted where another is expected. */
  sign(kind: string, payload: Record<string, unknown>, lifetimeSeconds?: number): string {
    const expires = lifetimeSeconds ? { exp: Math.floor(Date.now() / 1000) + lifetimeSeconds } : {};
    const body = Buffer.from(JSON.stringify({ ...payload, ...expires, kind })).toString("base64url");
    return `${body}.${this.mac(body)}`;
  }

  /** The payload, or null when the value is forged, of another kind, or expired. */
  verify<T = Record<string, any>>(kind: string, value: string | null | undefined): T | null {
    const [body, mac, ...rest] = (value ?? "").split(".");
    if (!body || !mac || rest.length) return null;

    const expected = Buffer.from(this.mac(body));
    const given = Buffer.from(mac);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString());
      if (payload.kind !== kind) return null;
      if (typeof payload.exp === "number" && payload.exp < Date.now() / 1000) return null;
      return payload as T;
    } catch {
      return null;
    }
  }

  private mac(body: string): string {
    return createHmac("sha256", this.secret).update(body).digest("base64url");
  }
}

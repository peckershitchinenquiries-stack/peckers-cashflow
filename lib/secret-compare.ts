import { timingSafeEqual } from "crypto";

/** Compare two secrets without the time taken revealing how much matched. */
export function sameSecret(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** `Authorization: Bearer <secret>`. False when the secret isn't configured. */
export function hasBearerSecret(req: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  return sameSecret(req.headers.get("authorization") ?? "", `Bearer ${secret}`);
}

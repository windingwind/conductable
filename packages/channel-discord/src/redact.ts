/**
 * Secret scrubber for `@conductable/channel-discord` (ADR-0013 §4, spec p.30).
 *
 * Ensures bot tokens (raw, URL-encoded, base64, base64url) never appear in `ConductableErrorV1`,
 * `DeliveryReceiptV1.reason`, logs, or SQLite records.
 */

const REDACTED = '[REDACTED]'

function expandSecretVariants(secrets: readonly string[]): string[] {
  const variants = new Set<string>()
  for (const raw of secrets) {
    if (!raw || raw.length < 4) continue
    variants.add(raw)
    const encoded = encodeURIComponent(raw)
    if (encoded !== raw) variants.add(encoded)
    const b64 = Buffer.from(raw, 'utf8').toString('base64')
    if (b64.length >= 6) variants.add(b64)
    const b64url = Buffer.from(raw, 'utf8').toString('base64url')
    if (b64url.length >= 6) variants.add(b64url)
  }
  return Array.from(variants).toSorted((a, b) => b.length - a.length)
}

/**
 * Scrub all registered secret values (and `Bot <token>` authorization headers) from `text`.
 */
export function redactDiscordSecrets(text: string, secrets: readonly string[]): string {
  let out = text.replace(/\bBot\s+[A-Za-z0-9._-]+/g, `Bot ${REDACTED}`)
  for (const needle of expandSecretVariants(secrets)) {
    if (out.includes(needle)) {
      out = out.split(needle).join(REDACTED)
    }
  }
  return out
}

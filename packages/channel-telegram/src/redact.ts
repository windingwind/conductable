/**
 * Secret scrubber for `@conductable/channel-telegram` (ADR-0013 §4, spec p.30).
 *
 * Ensures bot tokens and webhook secrets (raw, URL-encoded, base64, base64url) never appear in
 * `ConductableErrorV1`, `DeliveryReceiptV1.reason`, logs, or SQLite records.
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
 * Scrub all registered secret values (and Telegram `/bot<token>/` URL patterns) from `text`.
 */
export function redactTelegramSecrets(text: string, secrets: readonly string[]): string {
  let out = text.replace(/\/bot[^/\s]+\//g, `/bot${REDACTED}/`)
  for (const needle of expandSecretVariants(secrets)) {
    if (out.includes(needle)) {
      out = out.split(needle).join(REDACTED)
    }
  }
  return out
}

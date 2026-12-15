import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto'

export interface DashboardAccessConfig {
  origin: string
  team: string
  audience: string
  email: string
  // Enable only when the dashboard Access app restricts Pocket ID group membership.
  allowInvited?: boolean
}

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

export function dashboardAccess(config: DashboardAccessConfig) {
  const {origin, team, audience, email} = config
  const host = URL.parse(origin)?.host
  if (!host || URL.parse(origin)?.origin !== origin || !origin.startsWith('https://') ||
      !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(team) ||
      !/^[0-9a-f]{64}$/.test(audience) || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new Error('Invalid Clungus dashboard domain or Cloudflare Access settings.')
  }

  let cached: {expires: number; keys: Promise<Map<string, KeyObject>>} | undefined
  function accessKeys() {
    if (cached && cached.expires > Date.now()) return cached.keys
    const entry = {
      expires: Date.now() + 5 * 60_000,
      keys: fetch(team + '/cdn-cgi/access/certs', {redirect: 'error', signal: AbortSignal.timeout(4000)})
        .then(async res => {
          if (!res.ok) throw new Error('Access signing keys unavailable.')
          const {keys} = await res.json() as {keys: (JsonWebKey & {kid?: string})[]}
          const result = new Map<string, KeyObject>()
          for (const key of keys) {
            if (key.kid && key.kty === 'RSA' && (!key.alg || key.alg === 'RS256')) {
              result.set(key.kid, createPublicKey({key, format: 'jwk'}))
            }
          }
          return result
        }).catch(() => {
          entry.expires = Date.now() + 5000
          return new Map<string, KeyObject>()
        }),
    }
    cached = entry
    return entry.keys
  }

  async function allows(token: string | string[] | undefined) {
    if (typeof token !== 'string' || token.length > 8192) return false
    const parts = /^([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(token)
    if (!parts) return false
    const headerPart = parts[1]!, claimsPart = parts[2]!, signature = parts[3]!
    try {
      const {alg, kid} = decode(headerPart)
      const {iss, aud, exp, nbf, email: identity, sub} = decode(claimsPart)
      const now = Date.now() / 1000
      if (alg !== 'RS256' || typeof kid !== 'string' || iss !== team || !Array.isArray(aud) || !aud.includes(audience) ||
          typeof exp !== 'number' || !Number.isFinite(exp) || exp <= now ||
          (nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf) || nbf > now)) ||
          typeof identity !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(identity) ||
          (!config.allowInvited && identity.toLowerCase() !== email.toLowerCase()) || !sub || typeof sub !== 'string') return false
      const key = (await accessKeys()).get(kid)
      return !!key && verify('RSA-SHA256', Buffer.from(headerPart + '.' + claimsPart), key, Buffer.from(signature, 'base64url'))
    } catch { return false }
  }
  return {host, origin, allows}
}

import { createHash } from 'node:crypto';

// Existing outbox parts must retain their nonce across releases and restarts.
export function discordDeliveryNonce(channelId: string, deliveryId: string): string {
  return createHash('sha256').update(`${channelId}/${deliveryId}`).digest('hex').slice(0,25);
}

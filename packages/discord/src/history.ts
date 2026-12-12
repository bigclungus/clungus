import type { InboundMessage } from '../../core/src/types.js';

export interface RecoveryStore {
  discordRecoverySince(channelIds: string[], startedAt: string): Promise<Date>;
  discordRecoveryStart(channelId: string, admissionId: string, startedAt: string): Promise<string>;
  ingestDiscordRecovery(channelId: string, throughId: string, messages: InboundMessage[], contextOnly?: boolean): Promise<void>;
}

export interface HistoryItem { id: string; message?: InboundMessage }

// Discord's 'after' filter returns the nearest newer page, newest first.
// Keep the latest human messages together even if the last pages are only bots.
export async function recoverHistory(
  after: string, through: string, fetchPage: (after: string) => Promise<HistoryItem[]>,
  commit: (through: string, messages: InboundMessage[], contextOnly: boolean) => Promise<void>,
  signal: AbortSignal,
) {
  const ceiling = BigInt(through);
  let checkpoint = BigInt(after), position = checkpoint;
  let tail: InboundMessage[] = [];
  while (position < ceiling) {
    signal.throwIfAborted();
    const page = await fetchPage(position.toString());
    const sorted = page.filter(item => BigInt(item.id) > position)
      .sort((a,b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
    if (page.length && !sorted.length) throw new Error('Discord history page did not advance');
    for (const item of sorted) {
      if (BigInt(item.id) <= ceiling && item.message) tail.push(item.message);
    }
    if (sorted.length) position = BigInt(sorted.at(-1)!.id);
    if (position >= ceiling || page.length < 100) {
      signal.throwIfAborted();
      // A deletion or permission change between reading the head and reading
      // the page can shorten it. Advance only as far as the visible history.
      await commit((position < ceiling ? position : ceiling).toString(), tail, false);
      return;
    }
    const earlier = tail.splice(0, Math.max(0, tail.length - 8));
    const safe = tail.length ? BigInt(tail[0]!.id) - 1n : position;
    if (safe > checkpoint) {
      signal.throwIfAborted();
      await commit(safe.toString(), earlier, true);
      checkpoint = safe;
    }
  }
}

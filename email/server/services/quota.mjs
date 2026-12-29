const CACHE_MS = 60_000;

// Reservations are local to this Email process. Only the provider knows about
// other senders using the same account.
export function createQuota({ readCredits, now = Date.now }) {
  const accounts = new Map();

  async function reserve(apiKey, count) {
    for (const [key, account] of accounts) {
      if (key !== apiKey && !account.reading && !account.held) accounts.delete(key);
    }
    if (!accounts.has(apiKey)) {
      accounts.set(apiKey, { expires: 0, credits: 0, held: 0, reading: null });
    }
    const account = accounts.get(apiKey);
    if (!account.reading && now() >= account.expires) {
      // If an older send settles while the provider is reading its snapshot,
      // don't make that credit available a second time.
      account.settledDuringRead = 0;
      account.reading = readCredits(apiKey).then(credits => {
        account.credits = Math.max(0, credits - account.settledDuringRead);
        account.expires = now() + CACHE_MS;
      }).finally(() => { account.reading = null; });
    }
    if (account.reading) await account.reading;

    // No await between the check and the reservation.
    const remaining = Math.max(0, account.credits - account.held);
    if (remaining < count || count === 0) return { remaining };
    account.held += count;
    let open = true;
    function settle(consumed) {
      if (!open) return;
      open = false;
      account.held -= count;
      account.credits = Math.max(0, account.credits - consumed);
      if (account.reading) account.settledDuringRead += consumed;
    }
    return { remaining, settle };
  }

  return { reserve, remaining: async apiKey => (await reserve(apiKey, 0)).remaining };
}

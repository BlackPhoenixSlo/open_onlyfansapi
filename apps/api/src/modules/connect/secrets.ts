/**
 * Ephemeral in-memory secrets for pending connect sessions (BYO Browserbase credentials and inline proxy URLs).
 * Never written to Postgres or request_log; evicted on completion, revocation, or expiry.
 */
export type ConnectSecrets = {
  browserbaseApiKey?: string;
  browserbaseProjectId?: string;
  proxy?: string;
};

type Entry = { secrets: ConnectSecrets; expiresAt: number };

const store = new Map<string, Entry>();

function prune(now = Date.now()) {
  for (const [id, entry] of store) {
    if (entry.expiresAt <= now) store.delete(id);
  }
}

export function storeConnectSecrets(sessionId: string, secrets: ConnectSecrets, expiresAt: Date): void {
  prune();
  if (!secrets.browserbaseApiKey && !secrets.browserbaseProjectId && !secrets.proxy) return;
  store.set(sessionId, { secrets, expiresAt: expiresAt.getTime() });
}

export function getConnectSecrets(sessionId: string): ConnectSecrets | undefined {
  const now = Date.now();
  prune(now);
  const entry = store.get(sessionId);
  return entry && entry.expiresAt > now ? entry.secrets : undefined;
}

export function deleteConnectSecrets(sessionId: string): void {
  store.delete(sessionId);
}

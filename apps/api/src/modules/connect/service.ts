import { and, eq, isNull } from 'drizzle-orm';
import {
  type ConnectSession,
  type ConnectSessionPreview,
  type ConnectSessionStatus,
  type CreatedConnectSession,
  type CreateConnectSessionBody,
} from '../../contracts.js';
import { db } from '../../db/index.js';
import { connectSession, organization } from '../../db/schema.js';
import { env } from '../../env.js';
import { AppError } from '../../lib/errors.js';
import { newId, randomBase62 } from '../../lib/ids.js';
import { hashKey } from '../../plugins/actor.js';
import { deleteConnectSecrets, getConnectSecrets, storeConnectSecrets } from './secrets.js';

type Row = typeof connectSession.$inferSelect;

export function deriveStatus(row: Pick<Row, 'connectedAt' | 'revokedAt' | 'expiresAt'>, now = new Date()): ConnectSessionStatus {
  if (row.connectedAt) return 'connected';
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt <= now) return 'expired';
  return 'pending';
}

function effectiveStatus(row: Pick<Row, 'id' | 'backend' | 'connectedAt' | 'revokedAt' | 'expiresAt'>): ConnectSessionStatus {
  const status = deriveStatus(row);
  if (status === 'pending' && row.backend === 'browserbase') {
    const secrets = getConnectSecrets(row.id);
    if (!secrets?.browserbaseApiKey || !secrets?.browserbaseProjectId) return 'expired';
  }
  return status;
}

function toSession(row: Row): ConnectSession {
  return {
    id: row.id,
    status: effectiveStatus(row),
    backend: row.backend,
    proxyLabel: row.proxyLabel,
    redirectUrl: row.redirectUrl,
    externalId: row.externalId,
    accountId: row.accountId,
    username: row.username,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    connectedAt: row.connectedAt ? row.connectedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
  };
}

/** Creates a hosted connect session; the URL carrying the raw token is returned once. */
export async function createConnectSession(
  teamId: string,
  input: CreateConnectSessionBody,
): Promise<CreatedConnectSession> {
  const ttlSeconds = input.ttlSeconds ?? 1800;
  const backend = input.backend ?? 'browserbase';
  const id = newId('cs');
  const token = `cs_${randomBase62(32)}`;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

  const [row] = await db
    .insert(connectSession)
    .values({
      id,
      teamId,
      tokenHash: hashKey(token),
      backend,
      proxyLabel: input.proxyLabel ?? null,
      redirectUrl: input.redirectUrl ?? null,
      externalId: input.externalId ?? null,
      expiresAt,
    })
    .returning();

  storeConnectSecrets(
    id,
    {
      ...(input.browserbaseApiKey ? { browserbaseApiKey: input.browserbaseApiKey } : {}),
      ...(input.browserbaseProjectId ? { browserbaseProjectId: input.browserbaseProjectId } : {}),
      ...(input.proxy ? { proxy: input.proxy } : {}),
    },
    expiresAt,
  );

  const base = env.APP_URL.replace(/\/$/, '');
  return { session: toSession(row!), url: `${base}/connect/${token}` };
}

export async function getConnectSession(teamId: string, id: string): Promise<ConnectSession> {
  const [row] = await db
    .select()
    .from(connectSession)
    .where(and(eq(connectSession.id, id), eq(connectSession.teamId, teamId)))
    .limit(1);
  if (!row) throw new AppError(404, 'connect_session_not_found', 'Connect session not found');
  return toSession(row);
}

export async function revokeConnectSession(teamId: string, id: string): Promise<void> {
  const [row] = await db
    .select()
    .from(connectSession)
    .where(and(eq(connectSession.id, id), eq(connectSession.teamId, teamId)))
    .limit(1);
  if (!row) throw new AppError(404, 'connect_session_not_found', 'Connect session not found');
  if (row.connectedAt) throw new AppError(409, 'connect_session_closed', 'Connect session already completed');
  if (!row.revokedAt) {
    await db
      .update(connectSession)
      .set({ revokedAt: new Date() })
      .where(and(eq(connectSession.id, id), isNull(connectSession.revokedAt)));
  }
  deleteConnectSecrets(id);
}

async function findByToken(token: string) {
  const [row] = await db
    .select({
      session: connectSession,
      workspaceName: organization.name,
    })
    .from(connectSession)
    .innerJoin(organization, eq(organization.id, connectSession.teamId))
    .where(eq(connectSession.tokenHash, hashKey(token)))
    .limit(1);
  if (!row) throw new AppError(404, 'connect_session_not_found', 'This connect link is invalid');
  return row;
}

export async function previewConnectSession(token: string): Promise<ConnectSessionPreview> {
  const { session, workspaceName } = await findByToken(token);
  const secrets = getConnectSecrets(session.id);
  return {
    id: session.id,
    workspace: { name: workspaceName },
    status: effectiveStatus(session),
    backend: session.backend,
    hasProxy: session.proxyLabel !== null || Boolean(secrets?.proxy),
    redirectUrl: session.redirectUrl,
    externalId: session.externalId,
    accountId: session.accountId,
    username: session.username,
    expiresAt: session.expiresAt.toISOString(),
  };
}

/** Loads a connect session by raw token and ensures it is still `pending` (not connected, revoked, or expired). */
export async function requirePendingConnectSession(token: string): Promise<Row> {
  const { session } = await findByToken(token);
  const status = deriveStatus(session);
  if (status === 'connected') throw new AppError(410, 'connect_session_closed', 'This connect link has already been used');
  if (status === 'revoked') throw new AppError(410, 'connect_session_closed', 'This connect link has been revoked');
  if (status === 'expired') throw new AppError(410, 'connect_session_expired', 'This connect link has expired');
  return session;
}

/** Loads a connect session by raw token for driving an already-started job (allows expiry mid-login, blocks connected/revoked). */
export async function requireLiveJobConnectSession(token: string): Promise<Row> {
  const { session } = await findByToken(token);
  const status = deriveStatus(session);
  if (status === 'connected') throw new AppError(410, 'connect_session_closed', 'This connect link has already been used');
  if (status === 'revoked') throw new AppError(410, 'connect_session_closed', 'This connect link has been revoked');
  return session;
}

/** Loads a connect session by raw token for polling an already-started job (allows `connected` so final polls succeed). */
export async function requireConnectSession(token: string): Promise<Row> {
  const { session } = await findByToken(token);
  const status = deriveStatus(session);
  if (status === 'revoked') throw new AppError(410, 'connect_session_closed', 'This connect link has been revoked');
  return session;
}

/** Marks a connect session completed with the claimed OF account (idempotent). */
export async function completeConnectSession(id: string, accountId: number, username: string | null): Promise<void> {
  await db
    .update(connectSession)
    .set({ accountId, username, connectedAt: new Date() })
    .where(and(eq(connectSession.id, id), isNull(connectSession.connectedAt)));
  deleteConnectSecrets(id);
}

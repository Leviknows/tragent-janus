import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { JanusServiceError, type JanusErrorCode } from '@tragent-janus/protocol';
import { ZodError } from 'zod';

export function assertLoopbackHost(host: string): asserts host is '127.0.0.1' {
  if (host !== '127.0.0.1') throw new Error('Bridge host must be 127.0.0.1');
}

export function isAllowedLoopbackHostHeader(
  hostHeader: string | undefined,
  expectedPort: number,
): boolean {
  if (!Number.isInteger(expectedPort) || expectedPort < 1 || expectedPort > 65535) return false;
  return hostHeader === `127.0.0.1:${expectedPort}`
    || hostHeader === `[::1]:${expectedPort}`
    || hostHeader?.toLowerCase() === `localhost:${expectedPort}`;
}

/** Additional origins must be exact HTTP loopback origins, even when explicitly listed. */
export function isAllowedLoopbackOriginHeader(
  originHeader: string | undefined,
  expectedPort?: number,
  allowedOrigins: readonly string[] = [],
): boolean {
  if (originHeader === undefined) return true;
  let url: URL;
  try {
    url = new URL(originHeader);
  } catch {
    return false;
  }
  const port = Number(url.port || 80);
  const authority = `${url.hostname}:${port}`;
  if (url.protocol !== 'http:' || !isAllowedLoopbackHostHeader(authority, port)) return false;
  // Reject credentials, paths, queries and noncanonical IPs normalized away by URL.
  const raw = originHeader.toLowerCase();
  if (raw !== `http://${authority}` && !(port === 80 && raw === url.origin)) return false;
  return port === expectedPort || allowedOrigins.includes(originHeader);
}

export function generatePairingToken(): string {
  return randomBytes(32).toString('hex');
}

export function extractToken(
  headers: IncomingHttpHeaders,
  urlQueryToken?: string | null,
): string | undefined {
  const auth = headers.authorization ?? headers.Authorization;
  const custom = headers['x-janus-token'] ?? headers['X-Janus-Token'];
  const bearer = typeof auth === 'string' ? /^Bearer ([^\s,]+)$/i.exec(auth)?.[1] : undefined;
  return bearer ?? (typeof custom === 'string' ? custom : undefined) ?? urlQueryToken ?? undefined;
}

export function verifyTokenConstantTime(provided: string | undefined, expected: string): boolean {
  // Compare fixed-size digests even when the UTF-8 byte lengths differ.
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(provided ?? ''), digest(expected)) && expected !== '';
}

export interface JsonError {
  statusCode: number;
  body: { error: { code: JanusErrorCode; message: string; details?: Record<string, unknown> } };
}

export function safeJsonError(err: unknown): JsonError {
  if (err instanceof JanusServiceError) {
    const { statusCode, code, message, details } = err;
    return { statusCode, body: { error: { code, message, ...(details && { details }) } } };
  }
  if (err instanceof ZodError) {
    const issues = err.issues.map(({ path, message }) => ({ path, message }));
    return {
      statusCode: 400,
      body: { error: { code: 'INVALID_PARAMS', message: 'Invalid parameters', details: { issues } } },
    };
  }
  return {
    statusCode: 500,
    body: { error: { code: 'UPSTREAM_ERROR', message: 'Internal server error' } },
  };
}

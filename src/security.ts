import type { Env } from './types';

export class AppError extends Error {
  constructor(public code: string, public status = 400) { super(code); }
}

const encoder = new TextEncoder();
export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, '0')).join('');
}

export async function sameSecret(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

export async function authorized(request: Request, secret?: string, header = 'Authorization'): Promise<boolean> {
  if (!secret || secret.length < 32) return false;
  const value = request.headers.get(header) ?? '';
  const token = header.toLowerCase() === 'authorization' ? value.replace(/^Bearer /i, '') : value;
  if (header.toLowerCase() === 'authorization' && !/^Bearer /i.test(value)) return false;
  return sameSecret(token, secret);
}

export async function verifySignature(body: Uint8Array, signature: string | null, secret: string): Promise<boolean> {
  if (!signature || !secret) return false;
  try {
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['verify']);
    const bytes = Uint8Array.from(atob(signature), c => c.charCodeAt(0));
    return await crypto.subtle.verify('HMAC', key, bytes, body);
  } catch { return false; }
}

export async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > max) {
        await reader.cancel();
        throw new AppError('body_too_large', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

export function allowedIds(env: Env): string[] | null {
  if ((env.ALLOWED_CONVERSATIONS ?? '*').trim() === '*') return null;
  return (env.ALLOWED_CONVERSATIONS ?? '').split(',').map(s => s.trim()).filter(Boolean);
}
export function isAllowed(env: Env, id: string): boolean {
  const ids = allowedIds(env);
  return ids === null || ids.includes(id);
}
export function conversationFilter(env: Env,column: string): {sql:string;values:string[]} {
  const ids = allowedIds(env);
  return ids===null ? {sql:'1=1',values:[]} : ids.length===0 ? {sql:'0=1',values:[]} :
    {sql:`${column} IN (${ids.map(()=>'?').join(',')})`,values:ids};
}
export function assertAllowed(env: Env, id: string): void {
  if (!isAllowed(env, id)) throw new AppError('conversation_not_allowed', 403);
}
export function policy(env: Env): 'auto' | 'approval' | 'disabled' {
  const value = env.SEND_POLICY ?? 'auto';
  if (!['auto', 'approval', 'disabled'].includes(value)) throw new AppError('invalid_send_policy', 503);
  return value as 'auto' | 'approval' | 'disabled';
}
export function originAllowed(request: Request, env: Env): boolean {
  const origin = request.headers.get('origin');
  return !origin || origin === new URL(request.url).origin ||
    (env.ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).includes(origin);
}
export function json(value: unknown, status = 200): Response {
  return Response.json(value, {status, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}});
}
export function backoff(attempts: number): number {
  return Math.min(3_600_000, 30_000 * 2 ** Math.min(attempts, 7));
}

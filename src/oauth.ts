/**
 * `gmail-mcpl auth <alias>`: sign one Google account in, once, and keep its
 * refresh token in accounts/<alias>.json (mode 600).
 *
 * The standard installed-app flow: this process listens on a loopback port,
 * the operator approves in a browser, Google redirects the browser to that
 * port with a one-time code, and the code (with a PKCE verifier only this
 * process holds) is exchanged for the refresh token. Nothing but Google and
 * this machine takes part.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { writePrivate, type OAuthClient } from './config.js';
import { SCOPE_MODIFY, SCOPE_READONLY, TOKEN_URL, type TokenFile } from './gmail.js';

export async function signIn(home: string, alias: string, oauth: OAuthClient, readonly: boolean, say: (line: string) => void): Promise<TokenFile> {
  const scope = readonly ? SCOPE_READONLY : SCOPE_MODIFY;
  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(16).toString('base64url');

  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: oauth.clientId, redirect_uri: redirect, response_type: 'code', scope,
    access_type: 'offline', prompt: 'consent', state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }).toString();

  say(`Sign in to the Google account for "${alias}" (${readonly ? 'read-only' : 'read, labels, drafts and sending'}) in the browser.`);
  say(`If it does not open, paste this into a browser on this machine:\n\n${url.toString()}\n`);
  execFile('open', [url.toString()], () => {});

  const code = await new Promise<string>((resolve, reject) => {
    server.on('request', (req, res) => {
      const q = new URL(req.url ?? '/', redirect).searchParams;
      if (!q.has('code') && !q.has('error')) { res.writeHead(404).end(); return; }
      const ok = q.get('state') === state && q.has('code');
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(ok ? `Signed in for "${alias}". You can close this tab.` : `Sign-in failed: ${q.get('error') ?? 'the reply did not match this request'}.`);
      if (ok) resolve(q.get('code')!); else reject(new Error(`Google answered: ${q.get('error') ?? 'state mismatch'}`));
    });
  }).finally(() => server.close());

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: oauth.clientId, client_secret: oauth.clientSecret, code, code_verifier: verifier, redirect_uri: redirect, grant_type: 'authorization_code' }),
  });
  const body = await res.json() as { access_token?: string; refresh_token?: string; scope?: string; error?: string; error_description?: string };
  if (!res.ok || !body.refresh_token || !body.access_token) throw new Error(`Google did not return a refresh token (${body.error ?? res.status}${body.error_description ? `: ${body.error_description}` : ''})`);

  const profile = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { authorization: `Bearer ${body.access_token}` } });
  if (!profile.ok) throw new Error(`Signed in, but Gmail refused the first call (HTTP ${profile.status}). Is the Gmail API enabled for the OAuth client's project?`);
  const { emailAddress } = await profile.json() as { emailAddress: string };

  const file: TokenFile = { refreshToken: body.refresh_token, scope: body.scope ?? scope, address: emailAddress };
  mkdirSync(join(home, 'accounts'), { recursive: true, mode: 0o700 });
  writePrivate(join(home, 'accounts', `${alias}.json`), `${JSON.stringify(file, null, 2)}\n`);
  return file;
}

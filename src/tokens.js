import { SignJWT, jwtVerify, exportJWK, calculateJwkThumbprint, generateKeyPair } from 'jose';

const github = 'https://token.actions.githubusercontent.com';
const repo = 'acme/storefront';
const subject = 'repo:' + repo + ':ref:refs/heads/main';
const workload = 'spiffe://demo.internal/ns/shop/sa/checkout';
const issuer = 'https://identity.example.invalid';
const method = 'POST';
const target = 'https://orders.example.invalid/checkout';

async function sign(claims, key, type = 'JWT') {
  return new SignJWT(claims).setProtectedHeader({ alg: 'ES256', typ: type }).sign(key);
}

async function verify(token, key, iss, aud, now, typ = 'JWT') {
  return (
    await jwtVerify(token, key, {
      issuer: iss,
      audience: aud,
      algorithms: ['ES256'],
      typ,
      requiredClaims: ['exp', 'sub', 'iat'],
      currentDate: new Date(now * 1000),
    })
  ).payload;
}

export async function keys() {
  return generateKeyPair('ES256');
}

// All issuers and keys belong to the local lab. No real GitHub or enterprise tokens.
export async function atx(grant, now, environment, pair, source) {
  const assertion = await sign(
    {
      iss: github,
      sub: subject,
      aud: 'atx',
      repository: repo,
      iat: now,
      exp: now + 60,
      ...source,
    },
    pair.github.privateKey,
  );
  const input = await verify(assertion, pair.github.publicKey, github, 'atx', now);
  if (input.sub !== subject || input.repository !== repo) throw Error('Untrusted workflow');
  const write =
    grant?.status === 'approved' &&
    grant.expires > now &&
    grant.repo === repo &&
    grant.bot === 'release-bot' &&
    grant.env === 'staging' &&
    grant.scope === 'deploy:write' &&
    grant.requester === 'jordan' &&
    grant.reviewer === 'sam' &&
    grant.reviewed >= grant.requested &&
    grant.reviewed < grant.requested + 900 &&
    grant.reviewed <= now &&
    grant.expires <= grant.reviewed + 900;
  const scope = write ? 'deploy:read deploy:write' : 'deploy:read';
  const exp = write ? Math.min(grant.expires, now + 300) : now + 300;
  const token = await sign(
    { iss: issuer, aud: 'deploy-api', sub: 'release-bot', repo, env: 'staging', iat: now, exp, scope },
    pair.enterprise.privateKey,
    'at+jwt',
  );
  const claims = await verify(token, pair.enterprise.publicKey, issuer, 'deploy-api', now, 'at+jwt');
  const permits = (environment) =>
    claims.env === environment &&
    claims.repo === repo &&
    claims.sub === 'release-bot' &&
    claims.scope.split(' ').includes('deploy:write');
  const allowed = permits(environment);
  return {
    // Evaluate the very same verified claims against both resource boundaries.
    boundary: ['staging', 'production'].map((env) => ({ target: env, status: permits(env) ? 200 : 403 })),
    status: allowed ? 200 : 403,
    reason: allowed
      ? 'Staging write authorized'
      : environment === 'production'
        ? 'Production is outside the staging grant'
        : 'Missing deploy:write',
    steps: [
      ['GitHub OIDC', input.sub, true],
      ['ATX exchange', claims.sub + ' · ' + claims.scope, true],
      [
        'Deploy API · ' + environment,
        'Requires deploy:write for ' + repo + ' in ' + environment,
        allowed,
      ],
    ],
    claims: { sub: claims.sub, aud: claims.aud, scope, env: claims.env, exp },
  };
}

async function thumb(key) {
  return calculateJwkThumbprint(await exportJWK(key));
}

export async function xjwt(
  pair,
  now,
  generation,
  bound,
  seen,
  proofId = crypto.randomUUID(),
  existingToken,
) {
  // A synthetic SVID record represents the verified SPIRE boundary.
  const current = pair['key' + generation];
  const binding = await thumb(pair['key' + bound].publicKey);
  const token =
    existingToken ||
    (await sign(
      {
        sub: workload,
        iss: issuer,
        aud: 'orders-api',
        iat: now,
        exp: now + 300,
        scope: 'orders:write',
        cnf: { jkt: binding },
      },
      pair.enterprise.privateKey,
      'at+jwt',
    ));
  const claims = await verify(token, pair.enterprise.publicKey, issuer, 'orders-api', now, 'at+jwt');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const ath = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
  const jwk = await exportJWK(current.publicKey);
  const proof = await new SignJWT({ htm: method, htu: target, iat: now, jti: proofId, ath })
    .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk })
    .sign(current.privateKey);
  const { payload, protectedHeader } = await jwtVerify(proof, current.publicKey, {
    algorithms: ['ES256'],
    typ: 'dpop+jwt',
  });
  const proofKey = await calculateJwkThumbprint(protectedHeader.jwk);
  function acceptOnce() {
    const valid =
      payload.htm === method &&
      payload.htu === target &&
      payload.ath === ath &&
      Math.abs(now - payload.iat) < 60 &&
      payload.jti &&
      !seen.has(payload.jti);
    if (!valid) return false;
    seen.add(payload.jti);
    return true;
  }
  if (!acceptOnce()) throw Error('Invalid or repeated proof');
  // Retry the same verified proof. This must be denied even after token repair.
  const replayAccepted = acceptOnce();
  const ok = proofKey === claims.cnf.jkt && claims.scope === 'orders:write' && claims.sub === workload;
  return {
    token,
    boundary: [
      { target: 'Fresh proof', status: ok ? 200 : 401 },
      { target: 'Replayed proof', status: replayAccepted ? 200 : 401 },
    ],
    status: ok ? 200 : 401,
    reason: ok ? 'Key binding verified' : 'Token bound to previous key',
    steps: [
      ['SPIRE · SVID v' + generation, workload, true],
      ['XJWT · token v' + bound, 'cnf.jkt = ' + binding.slice(0, 16) + '…', true],
      ['DPoP · POST /checkout', 'Proof key = ' + proofKey.slice(0, 16) + '…', ok],
    ],
    claims: {
      sub: claims.sub,
      aud: claims.aud,
      scope: claims.scope,
      'cnf.jkt': binding,
      exp: claims.exp,
    },
  };
}

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Redactor } from '../src/result/redact.ts';

describe('Redactor.addEntries', () => {
  it('does not hide ordinary values just because the key says private, auth or session', () => {
    const redactor = new Redactor();
    redactor.addEntries({
      NEXT_PRIVATE_MODE: 'database',
      AUTH_PROVIDER: 'local',
      SESSION_SECURE: 'true',
      AUTH_DEBUG: 'false',
      PRIVATE_PORT: '3000',
      AUTH_URL: 'http://localhost:3000',
      NEXTAUTH_URL: 'http://127.0.0.1:3001/api/auth',
      SESSION_DIR: '/var/lib/app/sessions',
      PRIVATE_KEY_FILE: './certs/server.pem',
      AUTH_APP_URL: 'https://app.example.com',
    });
    const text = 'database local true false 3000 http://localhost:3000 /var/lib/app/sessions ./certs/server.pem';
    assert.equal(redactor.redact(text), text);
  });

  it('always hides real tokens, passwords and keys', () => {
    const redactor = new Redactor();
    redactor.addEntries({
      API_TOKEN: 'tok-secret-9f2c41',
      NEXTAUTH_SECRET: 'changeme',
      DB_PASSWORD: 'hunter2',
      NEXT_PRIVATE_ENCRYPTION_KEY: 'abcd1234efgh',
      AUTH_COOKIE: 'Zm9vYmFyMTIzNDU2',
      SESSION_ID: 'a1b2c3d4e5f6',
      PRIVATE_SALT: 'XyZ9876543',
      SIGNING_SECRET: '12345678',
    });
    for (const secret of [
      'tok-secret-9f2c41',
      'changeme',
      'hunter2',
      'abcd1234efgh',
      'Zm9vYmFyMTIzNDU2',
      'a1b2c3d4e5f6',
      'XyZ9876543',
      '12345678',
    ]) {
      assert.equal(redactor.redact(`value ${secret} end`), 'value [hidden] end', secret);
    }
  });

  it('hides the password in a URL but not the rest of it', () => {
    const redactor = new Redactor();
    redactor.addEntries({ NEXT_PRIVATE_DATABASE_URL: 'postgres://app:s3cr3t-pw@db.internal:5432/app' });
    const text = redactor.redact('postgres://app:s3cr3t-pw@db.internal:5432/app and s3cr3t-pw');
    assert.ok(!text.includes('s3cr3t-pw'));
    assert.ok(text.includes('db.internal'));
  });

  it('hides a secret that is also a short word under a clearly secret key, but not booleans', () => {
    const redactor = new Redactor();
    redactor.addEntries({ ADMIN_PASSWORD: 'password', FEATURE_TOKEN_ENABLED: 'true' });
    assert.equal(redactor.redact('password true'), '[hidden] true');
  });
});

describe('Redactor.redactDeep', () => {
  it('never rewrites the result own fixed words, but still hides secrets elsewhere', () => {
    const redactor = new Redactor();
    redactor.add('mixed');
    redactor.add('will-break');
    redactor.add('going-back');
    redactor.add('database-update');
    const out = redactor.redactDeep({
      answer: 'will-break',
      outcome: 'tested',
      pointOfNoReturn: { step: 'database-update', kind: 'database-update' },
      findings: [{ phase: 'going-back', stage: 'mixed', stageKind: 'mixed', error: 'it was mixed up' }],
      stages: [{ id: 'mixed', kind: 'mixed' }],
      tested: ['Stages run: mixed.'],
    });
    assert.equal(out.answer, 'will-break');
    assert.equal(out.pointOfNoReturn.step, 'database-update');
    assert.equal(out.findings[0]?.phase, 'going-back');
    assert.equal(out.findings[0]?.stage, 'mixed');
    assert.equal(out.findings[0]?.stageKind, 'mixed');
    assert.equal(out.findings[0]?.error, 'it was [hidden] up');
    assert.equal(out.stages[0]?.id, 'mixed');
    assert.deepEqual(out.tested, ['Stages run: mixed.']);
  });
});

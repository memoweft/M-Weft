import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/database.mjs';
import { createCloudProfiles } from '../src/profiles.mjs';

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('cloud user profiles support full CRUD, avatar validation, and optimistic locking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mweft-profile-test-'));
  try {
    const { database, schemaVersion } = await openDatabase(join(dir, 'cloud.sqlite'));
    assert.equal(schemaVersion, 14);
    const account = { id: 'acc-1', email: 'alice@example.com' };
    database
      .prepare('INSERT INTO cloud_accounts(id,email,password,active,auth_epoch,created_at) VALUES(?,?,?,?,?,?)')
      .run(account.id, account.email, 'null', 1, 0, Date.now());

    const profiles = createCloudProfiles({ database, now: () => 1765930000000 });
    const initial = profiles.read(account);
    assert.equal(initial.profile.displayName, 'alice');
    assert.equal(initial.profile.revision, 0);
    assert.equal(initial.profile.avatar, null);

    const updated = profiles.update(account, {
      expectedRevision: 0,
      displayName: '云织',
      aiCallName: '阿云',
      bio: '热爱效率与本地优先',
      gender: 'female',
      birthday: '1998-05-20',
      region: '上海',
      occupation: '产品设计师',
      phone: '13800138000',
      website: 'https://www.weftmate.com',
      timezone: 'Asia/Shanghai',
      language: 'zh-CN',
      avatar: { mimeType: 'image/png', dataBase64: VALID_PNG_BASE64 },
    });
    assert.equal(updated.profile.displayName, '云织');
    assert.equal(updated.profile.aiCallName, '阿云');
    assert.equal(updated.profile.bio, '热爱效率与本地优先');
    assert.equal(updated.profile.gender, 'female');
    assert.equal(updated.profile.birthday, '1998-05-20');
    assert.equal(updated.profile.region, '上海');
    assert.equal(updated.profile.occupation, '产品设计师');
    assert.equal(updated.profile.avatar.mimeType, 'image/png');
    assert.equal(updated.profile.revision, 1);

    assert.throws(
      () => profiles.update(account, { expectedRevision: 0, displayName: 'stale' }),
      (err) => err.status === 409 && err.code === 'PROFILE_CONFLICT',
    );
    assert.throws(
      () => profiles.update(account, { birthday: '2026-02-31' }),
      (err) => err.status === 400 && err.code === 'INVALID_REQUEST',
    );
    assert.throws(
      () => profiles.update(account, { avatar: { mimeType: 'image/png', dataBase64: Buffer.from('not-a-png-file-bytes').toString('base64') } }),
      (err) => err.status === 400 && err.code === 'INVALID_REQUEST',
    );

    const cleared = profiles.update(account, { expectedRevision: 1, avatar: null });
    assert.equal(cleared.profile.avatar, null);
    assert.equal(cleared.profile.displayName, '云织');
    assert.equal(cleared.profile.revision, 2);

    database.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

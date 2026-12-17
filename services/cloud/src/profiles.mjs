import { CloudError, transaction } from './security.mjs';

const MAX_AVATAR_BYTES = 128 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const GENDERS = new Set(['', 'male', 'female', 'other']);
const PROFILE_KEYS = new Set([
  'expectedRevision',
  'displayName',
  'avatar',
  'bio',
  'aiCallName',
  'gender',
  'birthday',
  'region',
  'occupation',
  'phone',
  'website',
  'timezone',
  'language',
]);

function invalid(detail) {
  throw new CloudError(400, 'INVALID_REQUEST', detail ? { field: detail } : undefined);
}

function cleanText(value, maxLen, field, { allowNewlines = false } = {}) {
  if (value === null || value === '') return '';
  if (typeof value !== 'string') invalid(field);
  const normalized = value.normalize('NFKC').trim();
  const control = allowNewlines ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (control.test(normalized) || Array.from(normalized).length > maxLen) invalid(field);
  return normalized;
}

function cleanBirthday(value) {
  const text = cleanText(value, 16, 'birthday');
  if (!text) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) invalid('birthday');
  const [y, m, d] = text.split('-').map(Number);
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) invalid('birthday');
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) invalid('birthday');
  return text;
}

function cleanWebsite(value) {
  const text = cleanText(value, 200, 'website');
  if (!text) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') invalid('website');
  } catch {
    invalid('website');
  }
  return text;
}

function cleanAvatar(value) {
  if (value === null) return null;
  if (
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, 'mimeType') ||
    !Object.hasOwn(value, 'dataBase64') ||
    !IMAGE_TYPES.has(value.mimeType) ||
    typeof value.dataBase64 !== 'string' ||
    value.dataBase64.length > Math.ceil(MAX_AVATAR_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.dataBase64)
  ) {
    invalid('avatar');
  }
  const bytes = Buffer.from(value.dataBase64, 'base64');
  if (bytes.length < 16 || bytes.length > MAX_AVATAR_BYTES || bytes.toString('base64') !== value.dataBase64) {
    invalid('avatar');
  }
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
  const webp =
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  if (
    !(
      (value.mimeType === 'image/png' && png) ||
      (value.mimeType === 'image/jpeg' && jpeg) ||
      (value.mimeType === 'image/webp' && webp)
    )
  ) {
    invalid('avatar');
  }
  return { mimeType: value.mimeType, dataBase64: value.dataBase64 };
}

function formatProfile(account, row) {
  const defaultName = (account.email || '').split('@')[0] || 'M-Weft 用户';
  if (!row) {
    return {
      cloudAccountId: account.id,
      email: account.email,
      displayName: defaultName,
      avatar: null,
      bio: '',
      aiCallName: '',
      gender: '',
      birthday: '',
      region: '',
      occupation: '',
      phone: '',
      website: '',
      timezone: '',
      language: '',
      revision: 0,
      updatedAt: null,
    };
  }
  return {
    cloudAccountId: account.id,
    email: account.email,
    displayName: row.display_name || defaultName,
    avatar: row.avatar_mime && row.avatar_base64 ? { mimeType: row.avatar_mime, dataBase64: row.avatar_base64 } : null,
    bio: row.bio,
    aiCallName: row.ai_call_name,
    gender: row.gender,
    birthday: row.birthday,
    region: row.region,
    occupation: row.occupation,
    phone: row.phone,
    website: row.website,
    timezone: row.timezone,
    language: row.language,
    revision: row.revision,
    updatedAt: row.updated_at > 0 ? new Date(row.updated_at).toISOString() : null,
  };
}

export function createCloudProfiles({ database, now = Date.now }) {
  return {
    read(account) {
      const row = database.prepare('SELECT * FROM cloud_user_profiles WHERE account_id=?').get(account.id);
      return { profile: formatProfile(account, row) };
    },
    update(account, body) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) invalid();
      const keys = Object.keys(body);
      for (const key of keys) if (!PROFILE_KEYS.has(key)) invalid(key);
      const mutableKeys = keys.filter((k) => k !== 'expectedRevision');
      if (mutableKeys.length === 0) invalid();

      let expectedRevision = null;
      if (Object.hasOwn(body, 'expectedRevision')) {
        if (
          !Number.isSafeInteger(body.expectedRevision) ||
          body.expectedRevision < 0 ||
          body.expectedRevision >= Number.MAX_SAFE_INTEGER - 1
        ) {
          invalid('expectedRevision');
        }
        expectedRevision = body.expectedRevision;
      }

      const patch = {};
      if (Object.hasOwn(body, 'displayName')) {
        const val = cleanText(body.displayName, 64, 'displayName');
        if (!val) invalid('displayName');
        patch.display_name = val;
      }
      if (Object.hasOwn(body, 'avatar')) {
        const av = cleanAvatar(body.avatar);
        patch.avatar_mime = av ? av.mimeType : null;
        patch.avatar_base64 = av ? av.dataBase64 : null;
      }
      if (Object.hasOwn(body, 'bio')) patch.bio = cleanText(body.bio, 280, 'bio', { allowNewlines: true });
      if (Object.hasOwn(body, 'aiCallName')) patch.ai_call_name = cleanText(body.aiCallName, 40, 'aiCallName');
      if (Object.hasOwn(body, 'gender')) {
        const g = cleanText(body.gender, 16, 'gender').toLowerCase();
        if (!GENDERS.has(g)) invalid('gender');
        patch.gender = g;
      }
      if (Object.hasOwn(body, 'birthday')) patch.birthday = cleanBirthday(body.birthday);
      if (Object.hasOwn(body, 'region')) patch.region = cleanText(body.region, 80, 'region');
      if (Object.hasOwn(body, 'occupation')) patch.occupation = cleanText(body.occupation, 80, 'occupation');
      if (Object.hasOwn(body, 'phone')) patch.phone = cleanText(body.phone, 32, 'phone');
      if (Object.hasOwn(body, 'website')) patch.website = cleanWebsite(body.website);
      if (Object.hasOwn(body, 'timezone')) patch.timezone = cleanText(body.timezone, 64, 'timezone');
      if (Object.hasOwn(body, 'language')) patch.language = cleanText(body.language, 24, 'language');

      const updated = transaction(database, () => {
        const current = database.prepare('SELECT * FROM cloud_user_profiles WHERE account_id=?').get(account.id);
        const currentRevision = current?.revision ?? 0;
        if (expectedRevision !== null && currentRevision !== expectedRevision) {
          throw new CloudError(409, 'PROFILE_CONFLICT', { revision: currentRevision });
        }
        const merged = {
          display_name: patch.display_name ?? current?.display_name ?? '',
          avatar_mime: Object.hasOwn(patch, 'avatar_mime') ? patch.avatar_mime : (current?.avatar_mime ?? null),
          avatar_base64: Object.hasOwn(patch, 'avatar_base64') ? patch.avatar_base64 : (current?.avatar_base64 ?? null),
          bio: patch.bio ?? current?.bio ?? '',
          ai_call_name: patch.ai_call_name ?? current?.ai_call_name ?? '',
          gender: patch.gender ?? current?.gender ?? '',
          birthday: patch.birthday ?? current?.birthday ?? '',
          region: patch.region ?? current?.region ?? '',
          occupation: patch.occupation ?? current?.occupation ?? '',
          phone: patch.phone ?? current?.phone ?? '',
          website: patch.website ?? current?.website ?? '',
          timezone: patch.timezone ?? current?.timezone ?? '',
          language: patch.language ?? current?.language ?? '',
          revision: currentRevision + 1,
          updated_at: now(),
        };
        database
          .prepare(
            `INSERT INTO cloud_user_profiles(
              account_id, display_name, avatar_mime, avatar_base64, bio, ai_call_name,
              gender, birthday, region, occupation, phone, website, timezone, language,
              revision, updated_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(account_id) DO UPDATE SET
              display_name=excluded.display_name,
              avatar_mime=excluded.avatar_mime,
              avatar_base64=excluded.avatar_base64,
              bio=excluded.bio,
              ai_call_name=excluded.ai_call_name,
              gender=excluded.gender,
              birthday=excluded.birthday,
              region=excluded.region,
              occupation=excluded.occupation,
              phone=excluded.phone,
              website=excluded.website,
              timezone=excluded.timezone,
              language=excluded.language,
              revision=excluded.revision,
              updated_at=excluded.updated_at`,
          )
          .run(
            account.id,
            merged.display_name,
            merged.avatar_mime,
            merged.avatar_base64,
            merged.bio,
            merged.ai_call_name,
            merged.gender,
            merged.birthday,
            merged.region,
            merged.occupation,
            merged.phone,
            merged.website,
            merged.timezone,
            merged.language,
            merged.revision,
            merged.updated_at,
          );
        return database.prepare('SELECT * FROM cloud_user_profiles WHERE account_id=?').get(account.id);
      });
      return { profile: formatProfile(account, updated) };
    },
  };
}

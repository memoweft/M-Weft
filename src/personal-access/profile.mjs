const MAX_AVATAR_BYTES = 128 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const GENDERS = new Set(['', 'male', 'female', 'other']);
export const EXTENDED_PROFILE_FIELDS = ['bio', 'aiCallName', 'gender', 'birthday', 'region', 'occupation', 'phone', 'website', 'timezone', 'language'];

const invalid = () => { const error = new Error('INVALID_REQUEST'); error.code = 'INVALID_REQUEST'; error.status = 400; throw error; };

function cleanOptionalText(value, maxLen, allowNewlines = false) {
  if (value === null || value === '') return '';
  if (typeof value !== 'string') invalid();
  const normalized = value.normalize('NFKC').trim();
  const control = allowNewlines ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (control.test(normalized) || Array.from(normalized).length > maxLen) invalid();
  return normalized;
}

export function cleanExtendedField(key, value) {
  switch (key) {
    case 'bio': return cleanOptionalText(value, 280, true);
    case 'aiCallName': return cleanOptionalText(value, 40);
    case 'gender': { const g = cleanOptionalText(value, 16).toLowerCase(); if (!GENDERS.has(g)) invalid(); return g; }
    case 'birthday': {
      const text = cleanOptionalText(value, 16);
      if (!text) return '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) invalid();
      return text;
    }
    case 'region': return cleanOptionalText(value, 80);
    case 'occupation': return cleanOptionalText(value, 80);
    case 'phone': return cleanOptionalText(value, 32);
    case 'website': return cleanOptionalText(value, 200);
    case 'timezone': return cleanOptionalText(value, 64);
    case 'language': return cleanOptionalText(value, 24);
    default: invalid();
  }
}

export function displayName(value) {
  if (typeof value !== 'string') invalid();
  const normalized = value.normalize('NFKC').trim();
  if (!normalized || Array.from(normalized).length > 64 || /[\u0000-\u001f\u007f]/.test(normalized)) invalid();
  return normalized;
}

export function avatarImage(value) {
  if (value === null) return null;
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 2 || !Object.hasOwn(value, 'mimeType') ||
      !Object.hasOwn(value, 'dataBase64') || !IMAGE_TYPES.has(value.mimeType) ||
      typeof value.dataBase64 !== 'string' || value.dataBase64.length > Math.ceil(MAX_AVATAR_BYTES / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.dataBase64)) invalid();
  const bytes = Buffer.from(value.dataBase64, 'base64');
  if (bytes.length < 16 || bytes.length > MAX_AVATAR_BYTES || bytes.toString('base64') !== value.dataBase64) invalid();
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
  const webp = bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!(value.mimeType === 'image/png' && png || value.mimeType === 'image/jpeg' && jpeg ||
      value.mimeType === 'image/webp' && webp)) invalid();
  return { mimeType: value.mimeType, dataBase64: value.dataBase64 };
}

export function publicProfile(account) {
  const extra = {};
  for (const field of EXTENDED_PROFILE_FIELDS) {
    if (typeof account[field] === 'string' && account[field].length > 0) extra[field] = account[field];
  }
  return { username: account.username, displayName: account.displayName ?? account.username,
    avatar: account.avatar ?? null, profileRevision: account.profileRevision ?? 0, ...extra };
}

export function validStoredProfile(account) {
  const fields = ['displayName', 'avatar', 'profileRevision'];
  const present = fields.filter((field) => Object.hasOwn(account, field));
  if (present.length === 0) return true; // Existing v2 records remain readable.
  if (present.length !== fields.length || !Number.isSafeInteger(account.profileRevision) ||
      account.profileRevision < 0 || account.profileRevision > Number.MAX_SAFE_INTEGER - 1) return false;
  try {
    return displayName(account.displayName) === account.displayName &&
      JSON.stringify(avatarImage(account.avatar)) === JSON.stringify(account.avatar);
  } catch { return false; }
}

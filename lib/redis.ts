import { Redis } from '@upstash/redis';

export const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '',
  token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '',
});

const ADMIN_PIN = process.env.ADMIN_PIN || '';

const USED_KEY_TTL_SEC = 2592000;
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;      // 3 hari untuk verif6 & signin
const TWENTY_SEVEN_DAYS_MS = 27 * 24 * 60 * 60 * 1000; // 27 hari untuk household & all

export interface MemberEmailEntry {
  email: string;
  expiresAt: string;
  addedAt?: string;
}

/**
 * Aturan tipe key yang sudah dipisahkan secara mutlak:
 * - 'verif6' hanya boleh membuka 'verif6'
 * - 'signin' hanya boleh membuka 'signin'
 * - 'household' hanya boleh membuka 'household'
 * - 'all' boleh membuka semua layanan
 */
export function keyTypeAllows(keyType: string | null | undefined, requested: string): boolean {
  const kt = !keyType || keyType === 'all_access' ? 'all' : keyType;
  const req = requested === 'all_access' ? 'all' : requested;
  if (kt === 'all') return true;
  if (req === 'all') return false;
  return kt === req;
}

function parseMaybeJson(v: any) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
}

export function adminKeyValue(item: any): string {
  return typeof item === 'string'
    ? item
    : (item?.key || item?.pin || item?.verif6 || item?.signin || item?.household || item?.all || '');
}

/**
 * Mendeteksi tipe key berdasarkan prefix agar key lama ber-prefix 'spidey-'
 * otomatis terkunci ke 'verif6' dan tidak bisa dipakai di 'signin'.
 */
export function resolveUniqueKeyType(item: any): 'verif6' | 'signin' | 'household' | 'all' {
  const val = adminKeyValue(item).toLowerCase();
  if (val.startsWith('spidey-')) return 'verif6';
  if (val.startsWith('signin-')) return 'signin';
  if (val.startsWith('ottawa-')) return 'household';
  if (val.startsWith('montreal-')) return 'all';

  const rawType = typeof item === 'object' ? (item?.type || item?.tipeAkses) : '';
  if (rawType === 'verif6' || rawType === 'signin' || rawType === 'household') return rawType;
  return 'all';
}

export function getMaxAgeMsForType(type: string): number {
  if (type === 'verif6' || type === 'signin') {
    return THREE_DAYS_MS;
  }
  return TWENTY_SEVEN_DAYS_MS;
}

/**
 * Membersihkan otomatis:
 * - Key verif6 (spidey-) & signin (signin-) yang berumur >= 3 hari
 * - Key household (ottawa-) & all (montreal-) yang berumur >= 27 hari
 */
export async function getAndCleanAdminKeys(): Promise<any[]> {
  const raw = parseMaybeJson(await redis.get('admin_keys'));
  const list: any[] = Array.isArray(raw) ? raw : [];
  const now = Date.now();
  let changed = false;

  const activeKeys = list.filter((item: any) => {
    const val = adminKeyValue(item);
    if (!val || !String(val).trim()) {
      changed = true;
      return false;
    }

    const createdAtRaw = typeof item === 'object' ? item?.createdAt : null;
    if (!createdAtRaw) {
      changed = true;
      return false;
    }

    const createdTime = new Date(createdAtRaw).getTime();
    const resolvedType = resolveUniqueKeyType(item);
    const maxAgeMs = getMaxAgeMsForType(resolvedType);

    if (isNaN(createdTime) || now - createdTime >= maxAgeMs) {
      changed = true;
      return false; // Otomatis hapus jika lewat batas hari (3 hari / 27 hari)
    }

    return true;
  });

  if (changed) {
    await redis.set('admin_keys', JSON.stringify(activeKeys));
  }

  return activeKeys.map((item: any) => {
    const resolvedType = resolveUniqueKeyType(item);
    const maxAgeMs = getMaxAgeMsForType(resolvedType);
    const createdTime = new Date(item.createdAt).getTime();
    const ageMs = Math.max(0, now - createdTime);
    const sisaHari = Math.max(1, Math.ceil((maxAgeMs - ageMs) / 86400000));
    return {
      ...item,
      type: resolvedType,
      sisaHari,
    };
  });
}

export async function deleteSingleAdminKey(targetKey: string): Promise<boolean> {
  const cleanTarget = String(targetKey || '').trim();
  if (!cleanTarget) return false;

  const raw = parseMaybeJson(await redis.get('admin_keys'));
  const list: any[] = Array.isArray(raw) ? raw : [];
  const filtered = list.filter((item: any) => adminKeyValue(item) !== cleanTarget);

  if (filtered.length === list.length) return false;
  await redis.set('admin_keys', JSON.stringify(filtered));
  return true;
}

export async function verifyAndUseKeyCloud(arg1: any, arg2?: string, arg3?: string) {
  let tipeAkses = '';
  let userKey = '';
  let emailTarget = '';

  if (arg2) {
    tipeAkses = String(arg1 || '');
    userKey = String(arg2 || '');
    emailTarget = String(arg3 || '').trim().toLowerCase();
  } else {
    userKey = String(arg1 || '');
  }

  userKey = userKey.replace(/\s/g, '');
  if (!userKey) return false;

  if (ADMIN_PIN && userKey === ADMIN_PIN) return true;

  const list = await getAndCleanAdminKeys();

  const isMatch = list.some((item: any) => {
    if (adminKeyValue(item).toLowerCase() !== userKey.toLowerCase()) return false;
    if (tipeAkses) {
      const itemType = resolveUniqueKeyType(item);
      if (!keyTypeAllows(itemType, tipeAkses)) return false;
    }

    const assignedEmail =
      typeof item === 'object' && item?.targetEmail
        ? String(item.targetEmail).trim().toLowerCase()
        : '';

    if (assignedEmail) {
      if (!emailTarget || emailTarget !== assignedEmail) return false;
    }

    return true;
  });

  if (!isMatch) return false;

  const claimed = await redis.set(`used_key:${userKey}`, 'hangus', { nx: true, ex: USED_KEY_TTL_SEC });
  if (!claimed) return false;

  try {
    const latest = parseMaybeJson(await redis.get('admin_keys'));
    if (Array.isArray(latest)) {
      const remaining = latest.filter(
        (item: any) => adminKeyValue(item).toLowerCase() !== userKey.toLowerCase()
      );
      await redis.set('admin_keys', JSON.stringify(remaining));
    }
  } catch (e) {
    console.error('Gagal menghapus key dari admin_keys:', e);
  }

  return true;
}

function normalizeAndFilterEmails(
  rawEmails: any,
  fallbackExpireIso: string
): { active: MemberEmailEntry[]; changed: boolean } {
  if (!Array.isArray(rawEmails)) return { active: [], changed: false };

  const now = Date.now();
  let changed = false;
  const active: MemberEmailEntry[] = [];

  for (const item of rawEmails) {
    if (typeof item === 'string') {
      const clean = item.trim().toLowerCase();
      if (clean && clean.includes('@')) {
        const expTime = new Date(fallbackExpireIso).getTime();
        if (expTime > now) {
          active.push({
            email: clean,
            expiresAt: fallbackExpireIso,
            addedAt: new Date().toISOString(),
          });
        }
      }
      changed = true;
    } else if (item && typeof item === 'object' && item.email) {
      const clean = String(item.email).trim().toLowerCase();
      const expIso = item.expiresAt || fallbackExpireIso;
      const expTime = new Date(expIso).getTime();

      if (!clean || !clean.includes('@') || isNaN(expTime) || expTime <= now) {
        changed = true;
      } else {
        active.push({
          email: clean,
          expiresAt: new Date(expTime).toISOString(),
          addedAt: item.addedAt || new Date().toISOString(),
        });
      }
    } else {
      changed = true;
    }
  }

  return { active, changed };
}

async function saveOrDeleteMemberData(redisKey: string, data: any, activeEmails: MemberEmailEntry[]) {
  if (activeEmails.length === 0) {
    await redis.del(redisKey);
    return;
  }

  const now = Date.now();
  const maxExpireMs = Math.max(...activeEmails.map((e) => new Date(e.expiresAt).getTime()));
  const ttlSeconds = Math.max(60, Math.ceil((maxExpireMs - now) / 1000));

  const payload = {
    key: data.key,
    tipeAkses: data.tipeAkses || 'all',
    allowedEmails: activeEmails,
    createdAt: data.createdAt || new Date().toISOString(),
  };

  await redis.set(redisKey, payload, { ex: ttlSeconds });
}

export async function addMembershipKey(
  keyName: string,
  tipeAkses: string,
  emailInput: string,
  daysInput: number = 30
) {
  const cleanKey = String(keyName || '').replace(/\s/g, '');
  const cleanEmail = String(emailInput || '').trim().toLowerCase();
  const days = Math.max(1, Math.floor(Number(daysInput) || 30));

  if (!cleanKey) throw new Error('Nama Key tidak boleh kosong.');
  if (!cleanEmail || !cleanEmail.includes('@') || cleanEmail.includes(',') || cleanEmail.includes(' ')) {
    throw new Error('Wajib memasukkan 1 alamat email yang valid.');
  }

  const redisKey = `member_key:${cleanKey}`;
  const existingRaw: any = parseMaybeJson(await redis.get(redisKey));
  const now = Date.now();
  const newExpiresAt = new Date(now + days * 86400000).toISOString();

  let activeEmails: MemberEmailEntry[] = [];
  let createdAt = new Date().toISOString();

  if (existingRaw && typeof existingRaw === 'object') {
    const ttl = await redis.ttl(redisKey);
    const fallbackExp = new Date(now + (ttl > 0 ? ttl * 1000 : 30 * 86400000)).toISOString();
    const normalized = normalizeAndFilterEmails(existingRaw.allowedEmails, fallbackExp);
    activeEmails = normalized.active;
    createdAt = existingRaw.createdAt || createdAt;
  }

  const existingIdx = activeEmails.findIndex((e) => e.email === cleanEmail);
  if (existingIdx >= 0) {
    activeEmails[existingIdx].expiresAt = newExpiresAt;
  } else {
    activeEmails.push({
      email: cleanEmail,
      expiresAt: newExpiresAt,
      addedAt: new Date().toISOString(),
    });
  }

  await saveOrDeleteMemberData(
    redisKey,
    { key: cleanKey, tipeAkses: tipeAkses || existingRaw?.tipeAkses || 'all', createdAt },
    activeEmails
  );

  return true;
}

export async function removeEmailFromMembershipKey(keyName: string, emailTarget: string) {
  const cleanKey = String(keyName || '').replace(/\s/g, '');
  const cleanEmail = String(emailTarget || '').trim().toLowerCase();
  const redisKey = `member_key:${cleanKey}`;

  const existingRaw: any = parseMaybeJson(await redis.get(redisKey));
  if (!existingRaw || typeof existingRaw !== 'object') return false;

  const ttl = await redis.ttl(redisKey);
  const fallbackExp = new Date(Date.now() + (ttl > 0 ? ttl * 1000 : 30 * 86400000)).toISOString();
  const { active } = normalizeAndFilterEmails(existingRaw.allowedEmails, fallbackExp);

  const remaining = active.filter((e) => e.email !== cleanEmail);
  await saveOrDeleteMemberData(redisKey, existingRaw, remaining);
  return true;
}

export async function verifyMembershipKey(
  keyName: string,
  requestedTipeAkses: string,
  emailTarget?: string
) {
  const cleanKey = String(keyName || '').replace(/\s/g, '');
  if (!cleanKey) return false;
  if (ADMIN_PIN && cleanKey === ADMIN_PIN) return true;

  let redisKey = `member_key:${cleanKey}`;
  let rawMember = await redis.get(redisKey);
  if (!rawMember) {
    redisKey = `member_key:${cleanKey.toLowerCase()}`;
    rawMember = await redis.get(redisKey);
  }

  const data: any = parseMaybeJson(rawMember);
  if (!data || typeof data !== 'object') return false;

  // Untuk membership key lama yang bertipe 'signin', izinkan juga dipakai di 'verif6'
  const memberType = data.tipeAkses || 'all';
  const isMemberTypeOk =
    keyTypeAllows(memberType, requestedTipeAkses) ||
    (memberType === 'signin' && requestedTipeAkses === 'verif6');
  if (!isMemberTypeOk) return false;

  const ttl = await redis.ttl(redisKey);
  const fallbackExp = new Date(Date.now() + (ttl > 0 ? ttl * 1000 : 30 * 86400000)).toISOString();
  const { active, changed } = normalizeAndFilterEmails(data.allowedEmails, fallbackExp);

  if (changed) {
    await saveOrDeleteMemberData(redisKey, data, active);
  }

  if (active.length === 0) return false;

  if (emailTarget) {
    const target = emailTarget.trim().toLowerCase();
    const found = active.some((item) => item.email === target);
    if (!found) return false;
  }

  return true;
}

export async function getMembershipKeys() {
  const keys: string[] = [];
  let cursor: string | number = 0;
  for (let i = 0; i < 100; i++) {
    const res: any = await redis.scan(cursor, { match: 'member_key:*', count: 200 });
    const [next, batch] = res;
    keys.push(...batch);
    cursor = next;
    if (String(cursor) === '0') break;
  }
  const uniqueKeys = Array.from(new Set(keys));
  const membershipList = [];
  const now = Date.now(); // Penambahan deklarasi 'now' di sini

  for (const k of uniqueKeys) {
    const rawData: any = parseMaybeJson(await redis.get(k));
    if (!rawData || typeof rawData !== 'object') continue;

    const ttl = await redis.ttl(k);
    const fallbackExp = new Date(now + (ttl > 0 ? ttl * 1000 : 30 * 86400000)).toISOString();
    const { active, changed } = normalizeAndFilterEmails(rawData.allowedEmails, fallbackExp);

    if (active.length === 0) {
      await redis.del(k);
      continue;
    }

    if (changed) {
      await saveOrDeleteMemberData(k, rawData, active);
    }

    const emailsWithDays = active.map((entry) => {
      const diffMs = new Date(entry.expiresAt).getTime() - now;
      const sisaHari = Math.max(1, Math.ceil(diffMs / 86400000));
      return {
        email: entry.email,
        expiresAt: entry.expiresAt,
        sisaHari,
      };
    });

    const maxSisaHari = Math.max(...emailsWithDays.map((e) => e.sisaHari));

    membershipList.push({
      key: rawData.key || k.replace(/^member_key:/, ''),
      tipeAkses: rawData.tipeAkses || 'all',
      emails: emailsWithDays,
      allowedEmails: emailsWithDays.map((e) => e.email),
      sisaHari: maxSisaHari,
      fullRedisKey: k,
      createdAt: rawData.createdAt || new Date().toISOString(),
    });
  }

  return membershipList.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

export async function deleteMembershipKey(fullRedisKey: string) {
  if (typeof fullRedisKey !== 'string' || !fullRedisKey.startsWith('member_key:')) return false;
  const result = await redis.del(fullRedisKey);
  return result > 0;
}
import { Hono } from 'hono';
import {
  getStaffMembers,
  getStaffById,
  createStaffMember,
  updateStaffMember,
  deleteStaffMember,
  regenerateStaffApiKey,
  countActiveStaffByRole,
  getAccessibleLineAccountIds,
  listStaleStaffKeys,
  setStaffLineAccountPermission,
  removeStaffLineAccountPermission,
} from '@line-crm/db';
import type { StaffMember } from '@line-crm/db';
import { requireRole } from '../middleware/role-guard.js';
import type { Env } from '../index.js';

const staff = new Hono<Env>();

function maskApiKey(row: Pick<StaffMember, 'key_prefix' | 'key_suffix'>): string {
  // 平文キーは保持していない。表示できるのは発行時の prefix と末尾4桁だけ。
  const prefix = row.key_prefix ?? 'lh_';
  const suffix = row.key_suffix ?? '****';
  return `${prefix}••••••${suffix}`;
}

/** キーの有効期限（日）。0/未設定なら無期限。 */
function staffKeyMaxAgeDays(env: { STAFF_KEY_MAX_AGE_DAYS?: string }): number {
  const raw = Number(env.STAFF_KEY_MAX_AGE_DAYS ?? '0');
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function serializeStaff(row: StaffMember, masked = true) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    apiKey: masked ? maskApiKey(row) : undefined,
    keyPrefix: row.key_prefix ?? null,
    lastUsedAt: row.last_used_at ?? null,
    keyExpiresAt: row.key_expires_at ?? null,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// GET /api/staff/me — any authenticated user (MUST be before /:id)
staff.get('/api/staff/me', async (c) => {
  try {
    const currentStaff = c.get('staff');

    // env-owner: return minimal info
    if (currentStaff.id === 'env-owner') {
      return c.json({
        success: true,
        data: {
          id: 'env-owner',
          name: 'Owner',
          role: 'owner',
          email: null,
        },
      });
    }

    const member = await getStaffById(c.env.DB, currentStaff.id);
    if (!member) {
      return c.json({ success: false, error: 'Staff member not found' }, 404);
    }

    return c.json({
      success: true,
      data: {
        id: member.id,
        name: member.name,
        role: member.role,
        email: member.email,
      },
    });
  } catch (err) {
    console.error('GET /api/staff/me error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/staff/:id/line-accounts — その担当者に割り当て済みの公式LINE
staff.get('/api/staff/:id/line-accounts', requireRole('owner', 'admin'), async (c) => {
  const id = c.req.param('id');
  if (!id) return c.json({ success: false, error: 'id is required' }, 400);
  const member = await getStaffById(c.env.DB, id);
  if (!member) return c.json({ success: false, error: 'Staff member not found' }, 404);
  const accountIds = await getAccessibleLineAccountIds(c.env.DB, member.id, member.role);
  return c.json({ success: true, data: accountIds });
});

// PUT /api/staff/:id/line-accounts/:accountId — SNS担当者を特定公式LINEだけに割り当てる
staff.put('/api/staff/:id/line-accounts/:accountId', requireRole('owner', 'admin'), async (c) => {
  const id = c.req.param('id');
  const accountId = c.req.param('accountId');
  if (!id || !accountId) return c.json({ success: false, error: 'id and accountId are required' }, 400);
  const member = await getStaffById(c.env.DB, id);
  if (!member) return c.json({ success: false, error: 'Staff member not found' }, 404);
  const body = await c.req.json<{ accountRole?: 'account_admin' | 'operator' }>();
  const accountRole = body.accountRole ?? 'operator';
  if (!['account_admin', 'operator'].includes(accountRole)) return c.json({ success: false, error: 'invalid accountRole' }, 400);
  await setStaffLineAccountPermission(c.env.DB, member.id, accountId, accountRole);
  return c.json({ success: true, data: { staffId: member.id, lineAccountId: accountId, accountRole } });
});

staff.delete('/api/staff/:id/line-accounts/:accountId', requireRole('owner', 'admin'), async (c) => {
  const id = c.req.param('id');
  const accountId = c.req.param('accountId');
  if (!id || !accountId) return c.json({ success: false, error: 'id and accountId are required' }, 400);
  await removeStaffLineAccountPermission(c.env.DB, id, accountId);
  return c.json({ success: true, data: null });
});

// GET /api/staff — owner & admin. List all staff with masked API keys.
staff.get('/api/staff', requireRole('owner', 'admin'), async (c) => {
  try {
    const members = await getStaffMembers(c.env.DB);
    return c.json({ success: true, data: members.map((m) => serializeStaff(m, true)) });
  } catch (err) {
    console.error('GET /api/staff error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/staff/:id — owner & admin. Get staff detail with masked key.
staff.get('/api/staff/:id', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const member = await getStaffById(c.env.DB, id);
    if (!member) {
      return c.json({ success: false, error: 'Staff member not found' }, 404);
    }
    return c.json({ success: true, data: serializeStaff(member, true) });
  } catch (err) {
    console.error('GET /api/staff/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/staff — owner & admin. Create staff. Returns full API key (one-time visible).
staff.post('/api/staff', requireRole('owner', 'admin'), async (c) => {
  try {
    const body = await c.req.json<{ name: string; email?: string; role: string }>();

    if (!body.name) {
      return c.json({ success: false, error: 'name is required' }, 400);
    }

    const validRoles = ['owner', 'admin', 'staff'] as const;
    if (!body.role || !validRoles.includes(body.role as (typeof validRoles)[number])) {
      return c.json({ success: false, error: 'role must be owner, admin, or staff' }, 400);
    }

    // Admin cannot create owner role
    const currentStaff = c.get('staff');
    if (currentStaff.role === 'admin' && body.role === 'owner') {
      return c.json({ success: false, error: '管理者はオーナーを作成できません' }, 403);
    }

    const { member, apiKey } = await createStaffMember(c.env.DB, {
      name: body.name,
      email: body.email ?? null,
      role: body.role as 'owner' | 'admin' | 'staff',
      expiresInDays: staffKeyMaxAgeDays(c.env),
    });

    // 平文キーはこのレスポンスで一度だけ返す（DBには保存しない）
    return c.json({ success: true, data: { ...serializeStaff(member), apiKey } }, 201);
  } catch (err) {
    console.error('POST /api/staff error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PATCH /api/staff/:id — owner & admin. Update staff.
staff.patch('/api/staff/:id', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const body = await c.req.json<{
      name?: string;
      email?: string | null;
      role?: string;
      isActive?: boolean;
    }>();

    const validRoles = ['owner', 'admin', 'staff'] as const;
    if (body.role !== undefined && !validRoles.includes(body.role as (typeof validRoles)[number])) {
      return c.json({ success: false, error: 'role must be owner, admin, or staff' }, 400);
    }

    // Admin cannot modify owner records or promote to owner
    const currentStaff = c.get('staff');
    const target = await getStaffById(c.env.DB, id);
    if (!target) {
      return c.json({ success: false, error: 'Staff member not found' }, 404);
    }
    if (currentStaff.role === 'admin') {
      if (target.role === 'owner') {
        return c.json({ success: false, error: '管理者はオーナーを編集できません' }, 403);
      }
      if (body.role === 'owner') {
        return c.json({ success: false, error: '管理者はオーナーを作成できません' }, 403);
      }
    }
    if (target.role === 'owner' && target.is_active === 1) {
      const willLoseOwner =
        (body.role !== undefined && body.role !== 'owner') ||
        body.isActive === false;
      if (willLoseOwner) {
        const ownerCount = await countActiveStaffByRole(c.env.DB, 'owner');
        if (ownerCount <= 1) {
          return c.json({ success: false, error: 'オーナーは最低1人必要です' }, 400);
        }
      }
    }

    const updated = await updateStaffMember(c.env.DB, id, {
      name: body.name,
      email: body.email,
      role: body.role as 'owner' | 'admin' | 'staff' | undefined,
      is_active: body.isActive !== undefined ? (body.isActive ? 1 : 0) : undefined,
    });

    if (!updated) {
      return c.json({ success: false, error: 'Staff member not found' }, 404);
    }

    return c.json({ success: true, data: serializeStaff(updated, true) });
  } catch (err) {
    console.error('PATCH /api/staff/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/staff/:id — owner & admin. Cannot delete self. Must keep at least 1 owner.
staff.delete('/api/staff/:id', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const currentStaff = c.get('staff');

    if (id === currentStaff.id) {
      return c.json({ success: false, error: '自分自身は削除できません' }, 400);
    }

    const target = await getStaffById(c.env.DB, id);
    if (!target) {
      return c.json({ success: false, error: 'Staff member not found' }, 404);
    }

    // Admin cannot delete owner records
    if (currentStaff.role === 'admin' && target.role === 'owner') {
      return c.json({ success: false, error: '管理者はオーナーを削除できません' }, 403);
    }

    if (target.role === 'owner' && target.is_active === 1) {
      const ownerCount = await countActiveStaffByRole(c.env.DB, 'owner');
      if (ownerCount <= 1) {
        return c.json({ success: false, error: 'オーナーは最低1人必要です' }, 400);
      }
    }

    await deleteStaffMember(c.env.DB, id);
    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/staff/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/staff/:id/regenerate-key — owner & admin. Return new API key.
staff.post('/api/staff/:id/regenerate-key', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const currentStaff = c.get('staff');
    const exists = await getStaffById(c.env.DB, id);
    if (!exists) {
      return c.json({ success: false, error: 'Staff member not found' }, 404);
    }
    // Admin cannot regenerate key for owner
    if (currentStaff.role === 'admin' && exists.role === 'owner') {
      return c.json({ success: false, error: '管理者はオーナーのキーを再生成できません' }, 403);
    }
    const newKey = await regenerateStaffApiKey(c.env.DB, id, staffKeyMaxAgeDays(c.env));
    return c.json({ success: true, data: { apiKey: newKey } });
  } catch (err) {
    console.error('POST /api/staff/:id/regenerate-key error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/staff-keys/hygiene — owner. 使われていないキーの棚卸し。
// `/api/staff/:id` と衝突しないよう別パスにしている。
staff.get('/api/staff-keys/hygiene', requireRole('owner'), async (c) => {
  try {
    const staleDaysRaw = Number(c.req.query('staleDays') ?? '90');
    const staleDays = Number.isFinite(staleDaysRaw) && staleDaysRaw > 0 ? Math.floor(staleDaysRaw) : 90;
    const stale = await listStaleStaffKeys(c.env.DB, staleDays);
    return c.json({
      success: true,
      data: {
        staleDays,
        count: stale.length,
        keys: stale.map((row) => ({
          id: row.id,
          name: row.name,
          role: row.role,
          keyPrefix: row.key_prefix ?? null,
          lastUsedAt: row.last_used_at ?? null,
          keyExpiresAt: row.key_expires_at ?? null,
          createdAt: row.created_at,
        })),
      },
    });
  } catch (err) {
    console.error('GET /api/staff-keys/hygiene error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { staff };

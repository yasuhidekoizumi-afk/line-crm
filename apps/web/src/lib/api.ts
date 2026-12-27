import type {
  Friend,
  Tag,
  Scenario,
  ScenarioStep,
  ApiResponse,
  PaginatedResponse,
  User,
  LineAccount,
  ConversionPoint,
  Affiliate,
  Template,
  Automation,
  AutomationLog,
  Chat,
  Reminder,
  ReminderStep,
  ScoringRule,
  IncomingWebhook,
  OutgoingWebhook,
  NotificationRule,
  Notification,
  AccountHealthLog,
  AccountMigration,
  StaffMember,
} from '@line-crm/shared'

import type { Broadcast } from '@line-crm/shared'
import type { BroadcastDetail } from '@line-crm/shared'

/** Broadcast type from API (now camelCase after worker serialization) */
export type ApiBroadcast = Broadcast
export type ApiBroadcastDetail = BroadcastDetail

export interface ApiTrackedLinkClick {
  id: string
  friendId: string | null
  friendDisplayName: string | null
  clickedAt: string
}

export interface ApiTrackedLink {
  id: string
  name: string
  originalUrl: string
  trackingUrl: string
  tagId: string | null
  scenarioId: string | null
  isActive: boolean
  clickCount: number
  createdAt: string
  updatedAt: string
  clicks?: ApiTrackedLinkClick[]
}

export interface ApiClickedNonBuyer {
  friendId: string
  lineUserId: string
  displayName: string | null
  pictureUrl: string | null
  clickCount: number
  firstClickedAt: string
  lastClickedAt: string
}

export interface ClickedNonBuyerParams {
  productId?: string
  variantId?: string
  sku?: string
  windowDays?: number
  limit?: number
  offset?: number
}

export interface SystemDeployment {
  app: string
  version: string
  commit: string
  buildTime: string
  deployedAt: string
  note: string | null
}

export interface SystemStatus {
  app: string
  version: string
  commit: string
  buildTime: string
  deployments: SystemDeployment[]
}

export interface EmergencyStatus {
  paused: boolean
  riskLevel: 'normal' | 'warning' | 'danger'
  recentUnfollows: number
  scheduledBroadcasts: number
  dueOrInvalidBroadcasts?: number
  pausedScenarioEnrollments?: number
  reminderDeliveriesAwaitingReview?: number
  pointCancellationReviews?: number
  legacyPointRollbackBlocked?: boolean
}

const API_URL = process.env.NEXT_PUBLIC_API_URL
if (!API_URL) {
  throw new Error(
    'NEXT_PUBLIC_API_URL is not set. Build cannot proceed without a valid API URL. ' +
    'Set it in .env.production (local) or GitHub Secrets (CI).'
  )
}

const LOCAL_STORAGE_AUTH_KEYS = ['lh_api_key', 'lh_staff_name', 'lh_staff_role', 'lh_role_mode', 'lh_onboarding_completed']

function logout() {
  if (typeof window === 'undefined') return
  LOCAL_STORAGE_AUTH_KEYS.forEach(k => localStorage.removeItem(k))
  // ログイン画面で「なぜログアウトされたか」を表示するための理由を残す。
  // （以前は黙って /login に飛ばされ、ユーザーが原因不明で混乱していた）
  try { sessionStorage.setItem('lh_logout_reason', 'session_expired') } catch { /* private mode 等は無視 */ }
  const base = window.location.pathname.startsWith('/line-crm') ? '/line-crm' : ''
  window.location.replace(`${base}/login`)
}

/**
 * Read the API key from localStorage (set during login).
 * Never embed secrets in the client bundle via NEXT_PUBLIC_* env vars.
 */
function getApiKey(): string {
  if (typeof window !== 'undefined') {
    return localStorage.getItem('lh_api_key') || ''
  }
  return ''
}

export async function fetchApi<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${getApiKey()}`,
      ...options?.headers,
    },
  })
  if (res.status === 401) {
    logout()
    throw new Error('Unauthorized')
  }
  if (!res.ok) throw new Error(`API error: ${res.status}`)
  return res.json() as Promise<T>
}

/**
 * Fetch an authenticated binary endpoint and convert to an object URL
 * (suitable for <img src=...>). The caller should revoke the URL via
 * URL.revokeObjectURL() when no longer needed.
 */
export async function fetchApiObjectUrl(path: string): Promise<string> {
  const res = await fetch(`${API_URL}${path}`, {
    headers: { Authorization: `Bearer ${getApiKey()}` },
  })
  if (res.status === 401) { logout(); throw new Error('Unauthorized') }
  if (!res.ok) throw new Error(`API error: ${res.status}`)
  const blob = await res.blob()
  return URL.createObjectURL(blob)
}

/**
 * Fetch an authenticated binary endpoint and return as base64 + content-type.
 * Used when we need to round-trip an image (e.g. duplicating a rich menu).
 */
export async function fetchApiBase64(
  path: string,
): Promise<{ base64: string; contentType: 'image/png' | 'image/jpeg' }> {
  const res = await fetch(`${API_URL}${path}`, {
    headers: { Authorization: `Bearer ${getApiKey()}` },
  })
  if (res.status === 401) { logout(); throw new Error('Unauthorized') }
  if (!res.ok) throw new Error(`API error: ${res.status}`)
  const blob = await res.blob()
  const contentType: 'image/png' | 'image/jpeg' =
    blob.type === 'image/jpeg' ? 'image/jpeg' : 'image/png'
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = reader.result as string
      resolve(dataUrl.replace(/^data:image\/\w+;base64,/, ''))
    }
    reader.onerror = () => reject(new Error('Failed to read image'))
    reader.readAsDataURL(blob)
  })
  return { base64, contentType }
}

export type FriendListParams = {
  offset?: string
  limit?: string
  tagId?: string
  accountId?: string
  search?: string
}

export type FriendWithTags = Friend & { tags: Tag[] }

/** 配信対象人数の見積り（GET/POST /api/broadcasts/target-count） */
export interface BroadcastTargetCount {
  count: number
  audienceBreakdown?: {
    segmentMembers: number
    lineIdHeld: number
    realLineUsers: number
    sendableLineUsers: number | null
    shopifyPlaceholderLineIds: number
  } | null
}

/** 一括タグ付与の結果（POST /api/tags/:id/friends） */
export interface BulkTagResult {
  tagId: string
  tagName: string
  requested: number
  unique: number
  found: number
  added: number
  alreadyTagged: number
  notFoundCount: number
  notFound: string[]
  failedChunks: number
  errors: string[]
  dryRun: boolean
}

export interface LineOfficialFriendInsightSummary {
  date: string | null
  followers: number | null
  targetedReaches: number | null
  blocks: number | null
  status: string | null
  fetchedAt: string | null
  items: {
    id: string
    line_account_id: string
    account_name: string | null
    date: string
    followers: number | null
    targeted_reaches: number | null
    blocks: number | null
    status: string
    fetched_at: string
  }[]
}

export interface ApiBroadcastHoldoutReport {
  broadcastId: string
  /** 配信日から何日分を集計したか */
  windowDays: number
  /** 配信した人数（送信控えの実数） */
  sendCount: number
  /** 意図的に外した人数 */
  holdoutCount: number
  sendBuyers: number
  holdoutBuyers: number
  sendRevenue: number
  holdoutRevenue: number
  sendPurchaseRatePct: number | null
  holdoutPurchaseRatePct: number | null
  /** 購入率の差（ポイント）。これが増分 */
  liftPctPoints: number | null
  incrementalOrders: number | null
  /** 増分売上（円）。貢献利益ではない */
  incrementalRevenue: number | null
  aov: number | null
  pValue: number | null
  /** この母数で検出できる最小の差（ポイント） */
  minDetectableLiftPctPoints: number | null
  verdict: 'ok' | 'no-uplift' | 'insufficient' | 'no-holdout'
  notes: string[]
}

export interface ApiEmailAudience {
  /** 同意済みでメールアドレスを持つ総数（Shopify由来） */
  subscribedTotal: number
  contactsTotal: number
  lineBlocked: number
  /** ブロック層のうちメールで届く人数 */
  blockedMailable: number
  /** フォロー中でメールでも届く人数 */
  followerMailable: number
  /** メールはあるが同意がない人数（再同意の余地） */
  blockedHasEmailNoConsent: number
  lastSyncedAt: string | null
  syncCompleted: boolean
}

export const api = {
  system: {
    status: () => fetchApi<ApiResponse<SystemStatus>>('/api/system/status'),
  },
  emergency: {
    broadcastStatus: () => fetchApi<ApiResponse<{ paused: boolean }>>('/api/emergency/broadcast-status'),
    status: () => fetchApi<ApiResponse<EmergencyStatus>>('/api/emergency/status'),
    stopBroadcasts: () => fetchApi<ApiResponse<{ paused: boolean; unscheduledBroadcasts: number }>>('/api/emergency/stop-broadcasts', { method: 'POST' }),
    resumeBroadcasts: (acknowledgePendingDeliveries: boolean) => fetchApi<ApiResponse<{ paused: boolean }>>('/api/emergency/resume-broadcasts', { method: 'POST', body: JSON.stringify({ acknowledgePendingDeliveries }) }),
  },
  friends: {
    list: (params?: FriendListParams) => {
      const query: Record<string, string> = {}
      if (params?.offset) query.offset = params.offset
      if (params?.limit) query.limit = params.limit
      if (params?.tagId) query.tagId = params.tagId
      if (params?.accountId) query.lineAccountId = params.accountId
      if (params?.search) query.search = params.search
      return fetchApi<ApiResponse<PaginatedResponse<FriendWithTags>>>(
        '/api/friends?' + new URLSearchParams(query)
      )
    },
    get: (id: string) =>
      fetchApi<ApiResponse<FriendWithTags>>(`/api/friends/${id}`),
    count: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<{ count: number }>>('/api/friends/count' + query)
    },
    officialInsightLatest: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<LineOfficialFriendInsightSummary>>('/api/friends/official-insight/latest' + query)
    },
    fetchOfficialInsight: (params?: { accountId?: string; date?: string }) =>
      fetchApi<ApiResponse<{ items: LineOfficialFriendInsightSummary['items'] }>>('/api/friends/official-insight/fetch', {
        method: 'POST',
        body: JSON.stringify({
          lineAccountId: params?.accountId,
          date: params?.date,
        }),
      }),
    addTag: (friendId: string, tagId: string) =>
      fetchApi<ApiResponse<null>>(`/api/friends/${friendId}/tags`, {
        method: 'POST',
        body: JSON.stringify({ tagId }),
      }),
    removeTag: (friendId: string, tagId: string) =>
      fetchApi<ApiResponse<null>>(`/api/friends/${friendId}/tags/${tagId}`, {
        method: 'DELETE',
      }),
  },
  tags: {
    list: () =>
      fetchApi<ApiResponse<Tag[]>>('/api/tags'),
    listWithCount: () =>
      fetchApi<ApiResponse<(Tag & { friendCount: number })[]>>('/api/tags/with-count'),
    create: (data: { name: string; color: string }) =>
      fetchApi<ApiResponse<Tag>>('/api/tags', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: { name?: string; color?: string }) =>
      fetchApi<ApiResponse<Tag>>(`/api/tags/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/tags/${id}`, { method: 'DELETE' }),
    /** 一括付与（CSV/ID貼り付けから）。シナリオ・Webhook・自動化は発火しない。 */
    addFriends: (id: string, friendIds: string[], dryRun = false) =>
      fetchApi<ApiResponse<BulkTagResult>>(`/api/tags/${id}/friends`, {
        method: 'POST',
        body: JSON.stringify({ friendIds, dryRun }),
      }),
    /** 一括付与の取り消し */
    removeFriends: (id: string, friendIds: string[]) =>
      fetchApi<ApiResponse<{ tagId: string; tagName: string; unique: number; removed: number; failedChunks: number; errors: string[] }>>(
        `/api/tags/${id}/friends`,
        { method: 'DELETE', body: JSON.stringify({ friendIds }) },
      ),
  },
  scenarios: {
    list: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<(Scenario & { stepCount?: number })[]>>('/api/scenarios' + query)
    },
    get: (id: string) =>
      fetchApi<ApiResponse<Scenario & { steps: ScenarioStep[] }>>(`/api/scenarios/${id}`),
    create: (data: Omit<Scenario, 'id' | 'createdAt' | 'updatedAt'> & { lineAccountId?: string }) =>
      fetchApi<ApiResponse<Scenario>>('/api/scenarios', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Omit<Scenario, 'id' | 'createdAt' | 'updatedAt'>>) =>
      fetchApi<ApiResponse<Scenario>>(`/api/scenarios/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/scenarios/${id}`, { method: 'DELETE' }),
    /** ガチャ設定の取得（設定確率と実測当選率） */
    getGacha: (id: string, stepId: string) =>
      fetchApi<ApiResponse<{
        stepId: string
        stepKind: string
        totalDraws: number
        prizes: Array<{
          id: string
          name: string
          weight: number
          tagId: string | null
          messageType: string
          messageContent: string
          nextStepOrder: number | null
          configuredPct: number | null
          drawn: number
          drawnPct: number | null
        }>
        recentDraws: Array<{ prize_name: string; created_at: string; display_name: string }>
      }>>(`/api/scenarios/${id}/steps/${stepId}/gacha`),
    saveGacha: (
      id: string,
      stepId: string,
      prizes: Array<{
        name: string
        weight: number
        tagId?: string | null
        messageType?: string
        messageContent: string
        nextStepOrder?: number | null
      }>,
    ) =>
      fetchApi<ApiResponse<{ stepId: string; stepKind: string; prizes: number }>>(
        `/api/scenarios/${id}/steps/${stepId}/gacha`,
        { method: 'PUT', body: JSON.stringify({ prizes }) },
      ),
    clearGacha: (id: string, stepId: string) =>
      fetchApi<ApiResponse<{ stepId: string; stepKind: string }>>(
        `/api/scenarios/${id}/steps/${stepId}/gacha`,
        { method: 'DELETE' },
      ),
    addStep: (id: string, data: Omit<ScenarioStep, 'id' | 'scenarioId' | 'createdAt'>) =>
      fetchApi<ApiResponse<ScenarioStep>>(`/api/scenarios/${id}/steps`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    updateStep: (
      id: string,
      stepId: string,
      data: Partial<Omit<ScenarioStep, 'id' | 'scenarioId' | 'createdAt'>>
    ) =>
      fetchApi<ApiResponse<ScenarioStep>>(`/api/scenarios/${id}/steps/${stepId}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    deleteStep: (id: string, stepId: string) =>
      fetchApi<ApiResponse<null>>(`/api/scenarios/${id}/steps/${stepId}`, {
        method: 'DELETE',
      }),
  },
  email: {
    /** メール到達可能数（Shopifyの同意を正とする） */
    audience: () => fetchApi<ApiResponse<ApiEmailAudience>>('/api/email/audience'),
    /** LINE未到達 × メール同意の対象者 */
    crossChannelAudience: (limit = 50) =>
      fetchApi<ApiResponse<{
        total: number
        recipients: Array<{ email: string; customerId: string | null; displayName: string | null }>
        suppressionWindowDays: number
      }>>(`/api/email/cross-channel/audience?limit=${limit}`),
    /** 実送信（dryRunが既定）。dryRun:false のときだけ送る */
    crossChannelSend: (payload: { subject: string; html: string; dryRun: boolean; limit?: number; holdoutPct?: number }) =>
      fetchApi<ApiResponse<{
        dryRun: boolean
        sendId: string | null
        targeted: number
        holdoutCount: number
        sent: number
        failed: number
        errors: string[]
      }>>('/api/email/cross-channel/send', { method: 'POST', body: JSON.stringify(payload) }),
    /** メール送信1回の増分（送った群 vs 対照群） */
    holdoutReport: (sendId: string, days = 7) =>
      fetchApi<ApiResponse<{
        sendId: string
        windowDays: number
        sendCount: number
        holdoutCount: number
        sendBuyers: number
        holdoutBuyers: number
        sendPurchaseRatePct: number | null
        holdoutPurchaseRatePct: number | null
        liftPctPoints: number | null
        incrementalOrders: number | null
        incrementalRevenue: number | null
        minDetectableLiftPctPoints: number | null
        verdict: 'ok' | 'no-uplift' | 'insufficient' | 'no-holdout'
      }>>(`/api/email/holdout-report?sendId=${encodeURIComponent(sendId)}&days=${days}`),
    /** Shopifyから同意状態を取得（1回で全件は終わらない） */
    syncConsent: (maxPages = 20) =>
      fetchApi<ApiResponse<{ pages: number; fetched: number; upserted: number; completed: boolean; errors: string[] }>>(
        '/api/email/sync-consent',
        { method: 'POST', body: JSON.stringify({ maxPages }) },
      ),
  },
  broadcasts: {
    list: (params?: {
      accountId?: string
      archived?: 'true' | 'false' | 'all'
      q?: string
      from?: string
      to?: string
      targetType?: ApiBroadcast['targetType']
      limit?: number
      offset?: number
    }) => {
      const query = new URLSearchParams()
      if (params?.accountId) query.set('lineAccountId', params.accountId)
      if (params?.archived) query.set('archived', params.archived)
      if (params?.q) query.set('q', params.q)
      if (params?.from) query.set('from', params.from)
      if (params?.to) query.set('to', params.to)
      if (params?.targetType) query.set('targetType', params.targetType)
      if (params?.limit) query.set('limit', String(params.limit))
      if (params?.offset) query.set('offset', String(params.offset))
      const suffix = query.toString() ? `?${query}` : ''
      return fetchApi<
        ApiResponse<ApiBroadcast[]> & { meta?: { total: number; limit: number; offset: number; hasMore: boolean } }
      >('/api/broadcasts' + suffix)
    },
    get: (id: string) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}`),
    detail: (id: string) =>
      fetchApi<ApiResponse<ApiBroadcastDetail>>(`/api/broadcasts/${id}/detail`),
    testSend: (data: {
      friendId: string
      messageType: ApiBroadcast['messageType']
      messageContent: string
      altText?: string | null
      lineAccountId?: string | null
    }) =>
      fetchApi<ApiResponse<{ friendId: string; displayName: string; messageCount: number }>>('/api/broadcasts/test-send', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    validate: (data: {
      messageType: ApiBroadcast['messageType']
      messageContent: string
      altText?: string | null
      targetType: ApiBroadcast['targetType']
      targetTagId?: string | null
      targetSegmentId?: string | null
      targetFriendIds?: string[] | null
      lineAccountId?: string | null
    }) =>
      fetchApi<ApiResponse<{
        blocks: Array<{ code: string; message: string }>
        warnings: Array<{ code: string; message: string }>
      }>>('/api/broadcasts/validate', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    create: (data: {
      title: string
      messageType: ApiBroadcast['messageType']
      messageContent: string
      targetType: ApiBroadcast['targetType']
      targetTagId?: string | null
      targetSegmentId?: string | null
      targetFriendIds?: string[] | null
      scheduledAt?: string | null
      status?: ApiBroadcast['status']
      lineAccountId?: string | null
      altText?: string | null
      isTest?: boolean
      /** 計測用に対照群へ回す割合（%）。0 なら全員配信 */
      holdoutPct?: number
    }) =>
      fetchApi<ApiResponse<ApiBroadcast>>('/api/broadcasts', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (
      id: string,
      data: {
        title?: string
        messageType?: ApiBroadcast['messageType']
        messageContent?: string
        targetType?: ApiBroadcast['targetType']
        targetTagId?: string | null
        targetSegmentId?: string | null
        targetFriendIds?: string[] | null
        scheduledAt?: string | null
        altText?: string | null
        isTest?: boolean
      }
    ) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/broadcasts/${id}`, { method: 'DELETE' }),
    send: (id: string) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}/send`, { method: 'POST' }),
    /** 期間横断の配信効率（broadcast_outcomes の合計） */
    efficiency: (days = 30) =>
      fetchApi<ApiResponse<{
        days: number
        broadcasts: number
        recipients: number
        clickers: number
        buyers: number
        revenue: number
        incrementalRevenue: number
        measuredBroadcasts: number
        revenuePer1000: number
        incrementalPer1000: number
        pendingOutcomes: number
      }>>(`/api/broadcasts/efficiency?days=${days}`),
    /** 配信文の下書き生成（Gemini）。生成物は送らず、そのまま編集する */
    aiCopy: (payload: { purpose: string; audience?: string; product?: string; tone?: string }) =>
      fetchApi<ApiResponse<{ title: string; body: string; warnings: string[]; length: number }>>(
        '/api/broadcasts/ai-copy',
        { method: 'POST', body: JSON.stringify(payload) },
      ),
    /** 対照群との比較（増分）。days は配信日からの計測日数 */
    holdoutReport: (id: string, days = 7) =>
      fetchApi<ApiResponse<ApiBroadcastHoldoutReport>>(`/api/broadcasts/${id}/holdout-report?days=${days}`),
    reset: (id: string) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}/reset`, { method: 'POST' }),
    archive: (id: string) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}/archive`, { method: 'POST' }),
    unarchive: (id: string) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}/unarchive`, { method: 'POST' }),
    targetCount: (params: {
      targetType: ApiBroadcast['targetType']
      targetTagId?: string | null
      targetSegmentId?: string | null
      lineAccountId?: string | null
      /** 個別指定のときに人数を数える friend id 配列（GETでは並べられないためPOSTで送る） */
      targetFriendIds?: string[] | null
    }) => {
      // 個別指定はIDが数百〜数千件になるのでボディで送る
      if (params.targetType === 'individual' || (params.targetFriendIds && params.targetFriendIds.length > 0)) {
        return fetchApi<ApiResponse<BroadcastTargetCount>>('/api/broadcasts/target-count', {
          method: 'POST',
          body: JSON.stringify({
            targetType: params.targetType,
            targetTagId: params.targetTagId ?? null,
            targetSegmentId: params.targetSegmentId ?? null,
            lineAccountId: params.lineAccountId ?? null,
            targetFriendIds: params.targetFriendIds ?? [],
          }),
        })
      }
      const query = new URLSearchParams({ targetType: params.targetType })
      if (params.targetTagId) query.set('targetTagId', params.targetTagId)
      if (params.targetSegmentId) query.set('targetSegmentId', params.targetSegmentId)
      if (params.lineAccountId) query.set('lineAccountId', params.lineAccountId)
      return fetchApi<ApiResponse<BroadcastTargetCount>>(`/api/broadcasts/target-count?${query}`)
    },
  },

  // ── Round 2 APIs ─────────────────────────────────────────────────────────
  users: {
    list: () =>
      fetchApi<ApiResponse<User[]>>('/api/users'),
    get: (id: string) =>
      fetchApi<ApiResponse<User>>(`/api/users/${id}`),
    create: (data: { email?: string | null; phone?: string | null; externalId?: string | null; displayName?: string | null }) =>
      fetchApi<ApiResponse<User>>('/api/users', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Pick<User, 'email' | 'phone' | 'externalId' | 'displayName'>>) =>
      fetchApi<ApiResponse<User>>(`/api/users/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/users/${id}`, { method: 'DELETE' }),
    link: (userId: string, friendId: string) =>
      fetchApi<ApiResponse<null>>(`/api/users/${userId}/link`, {
        method: 'POST',
        body: JSON.stringify({ friendId }),
      }),
    accounts: (userId: string) =>
      fetchApi<ApiResponse<{ id: string; lineUserId: string; displayName: string | null; isFollowing: boolean }[]>>(
        `/api/users/${userId}/accounts`,
      ),
  },
  lineAccounts: {
    list: () =>
      fetchApi<ApiResponse<LineAccount[]>>('/api/line-accounts'),
    get: (id: string) =>
      fetchApi<ApiResponse<LineAccount>>(`/api/line-accounts/${id}`),
    create: (data: { channelId: string; name: string; channelAccessToken: string; channelSecret: string }) =>
      fetchApi<ApiResponse<LineAccount>>('/api/line-accounts', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Pick<LineAccount, 'name' | 'channelAccessToken' | 'channelSecret' | 'isActive'>>) =>
      fetchApi<ApiResponse<LineAccount>>(`/api/line-accounts/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/line-accounts/${id}`, { method: 'DELETE' }),
    // 当月の配信数/上限（LINE公式ダッシュボードと同じ数字）
    quota: (accountId?: string) =>
      fetchApi<ApiResponse<{ totalUsage: number; limit: number | null; type: 'limited' | 'none'; remaining: number | null; usagePct: number | null }>>(
        `/api/line/quota${accountId ? `?accountId=${accountId}` : ''}`,
      ),
  },
  conversions: {
    points: () =>
      fetchApi<ApiResponse<ConversionPoint[]>>('/api/conversions/points'),
    createPoint: (data: { name: string; eventType: string; value?: number | null }) =>
      fetchApi<ApiResponse<ConversionPoint>>('/api/conversions/points', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    deletePoint: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/conversions/points/${id}`, { method: 'DELETE' }),
    track: (data: { conversionPointId: string; friendId: string; userId?: string | null; affiliateCode?: string | null; metadata?: Record<string, unknown> | null }) =>
      fetchApi<ApiResponse<unknown>>('/api/conversions/track', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    report: (params?: { startDate?: string; endDate?: string }) =>
      fetchApi<ApiResponse<{ conversionPointId: string; conversionPointName: string; eventType: string; totalCount: number; totalValue: number }[]>>(
        '/api/conversions/report?' + new URLSearchParams(params as Record<string, string>),
      ),
  },
  affiliates: {
    list: () =>
      fetchApi<ApiResponse<Affiliate[]>>('/api/affiliates'),
    get: (id: string) =>
      fetchApi<ApiResponse<Affiliate>>(`/api/affiliates/${id}`),
    create: (data: { name: string; code: string; commissionRate?: number }) =>
      fetchApi<ApiResponse<Affiliate>>('/api/affiliates', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Pick<Affiliate, 'name' | 'commissionRate' | 'isActive'>>) =>
      fetchApi<ApiResponse<Affiliate>>(`/api/affiliates/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/affiliates/${id}`, { method: 'DELETE' }),
    report: (id: string, params?: { startDate?: string; endDate?: string }) =>
      fetchApi<ApiResponse<{ affiliateId: string; affiliateName: string; code: string; commissionRate: number; totalClicks: number; totalConversions: number; totalRevenue: number }>>(
        `/api/affiliates/${id}/report?` + new URLSearchParams(params as Record<string, string>),
      ),
  },
  templates: {
    list: (category?: string) =>
      fetchApi<ApiResponse<{ id: string; name: string; category: string; messageType: string; messageContent: string; createdAt: string; updatedAt: string }[]>>(
        '/api/templates' + (category ? '?' + new URLSearchParams({ category }) : ''),
      ),
    get: (id: string) =>
      fetchApi<ApiResponse<{ id: string; name: string; category: string; messageType: string; messageContent: string; createdAt: string; updatedAt: string }>>(
        `/api/templates/${id}`,
      ),
    create: (data: { name: string; category: string; messageType: string; messageContent: string }) =>
      fetchApi<ApiResponse<{ id: string; name: string; category: string; messageType: string; messageContent: string; createdAt: string; updatedAt: string }>>(
        '/api/templates',
        { method: 'POST', body: JSON.stringify(data) },
      ),
    update: (id: string, data: Partial<{ name: string; category: string; messageType: string; messageContent: string }>) =>
      fetchApi<ApiResponse<{ id: string; name: string; category: string; messageType: string; messageContent: string; createdAt: string; updatedAt: string }>>(
        `/api/templates/${id}`,
        { method: 'PUT', body: JSON.stringify(data) },
      ),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/templates/${id}`, { method: 'DELETE' }),
  },
  automations: {
    list: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<Automation[]>>('/api/automations' + query)
    },
    get: (id: string) =>
      fetchApi<ApiResponse<Automation & { logs?: AutomationLog[] }>>(`/api/automations/${id}`),
    create: (data: {
      name: string
      eventType: Automation['eventType']
      actions: Automation['actions']
      description?: string | null
      conditions?: Record<string, unknown>
      priority?: number
    }) =>
      fetchApi<ApiResponse<Automation>>('/api/automations', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Pick<Automation, 'name' | 'description' | 'eventType' | 'conditions' | 'actions' | 'isActive' | 'priority'>>) =>
      fetchApi<ApiResponse<Automation>>(`/api/automations/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/automations/${id}`, { method: 'DELETE' }),
    logs: (id: string, limit?: number) =>
      fetchApi<ApiResponse<AutomationLog[]>>(
        `/api/automations/${id}/logs` + (limit ? `?limit=${limit}` : ''),
      ),
  },
  chats: {
    list: (params?: {
      status?: string
      operatorId?: string
      accountId?: string
      channel?: string
      assignedStaffId?: string
      q?: string
      limit?: number
      offset?: number
      sort?: 'recent' | 'unread' | 'stale'
      attention?: boolean
      intent?: 'needs_reply' | 'closing' | 'unclear' | 'unchecked'
    }) => {
      const query: Record<string, string> = {}
      if (params?.status) query.status = params.status
      if (params?.operatorId) query.operatorId = params.operatorId
      if (params?.accountId) query.lineAccountId = params.accountId
      if (params?.channel) query.channel = params.channel
      if (params?.assignedStaffId) query.assignedStaffId = params.assignedStaffId
      if (params?.q) query.q = params.q
      if (params?.limit) query.limit = String(params.limit)
      if (params?.offset) query.offset = String(params.offset)
      if (params?.sort) query.sort = params.sort
      if (params?.attention) query.attention = '1'
      if (params?.intent) query.intent = params.intent
      return fetchApi<
        ApiResponse<Chat[]> & { meta?: { total: number; limit: number; offset: number; hasMore: boolean } }
      >('/api/chats?' + new URLSearchParams(query))
    },
    /** 会話単位の既読（未読バッジだけを消す。status は変えない） */
    read: (id: string) =>
      fetchApi<ApiResponse<{ id: string; lastReadAt: string }>>(`/api/chats/${id}/read`, {
        method: 'POST',
      }),
    /** 表示中の会話をまとめて既読にする */
    readAll: (ids: string[]) =>
      fetchApi<ApiResponse<{ updated: number }>>('/api/chats/read-all', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      }),
    /** 自分を担当にする（他者が対応中なら409で返る） */
    claim: (id: string) =>
      fetchApi<ApiResponse<{ id: string; assignedStaffId: string; assignedStaffName: string }>>(
        `/api/chats/${id}/claim`,
        { method: 'POST' },
      ),
    /** 顧客の最終メッセージの意図をAIで判定（1回最大20件）。remaining が0になるまで繰り返す */
    classifyIntents: (limit = 10) =>
      fetchApi<
        ApiResponse<{
          processed: number
          needs_reply: number
          closing: number
          unclear: number
          skipped: number
          remaining: number
        }>
      >('/api/chats/intent-classify', { method: 'POST', body: JSON.stringify({ limit }) }),
    get: (id: string, params?: { before?: string; limit?: number }) => {
      const query: Record<string, string> = {}
      if (params?.before) query.before = params.before
      if (params?.limit) query.limit = String(params.limit)
      const suffix = Object.keys(query).length > 0 ? '?' + new URLSearchParams(query) : ''
      return fetchApi<ApiResponse<Chat & { messages?: { id: string; content: string; senderType: string; createdAt: string }[]; hasMore?: boolean }>>(
        `/api/chats/${id}${suffix}`,
      )
    },
    create: (data: { friendId: string; operatorId?: string | null }) =>
      fetchApi<ApiResponse<Chat>>('/api/chats', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: { operatorId?: string | null; status?: Chat['status']; notes?: string | null; assignedStaffId?: string | null }) =>
      fetchApi<ApiResponse<Chat>>(`/api/chats/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    send: (id: string, data: { content: string; messageType?: string }) =>
      fetchApi<ApiResponse<unknown>>(`/api/chats/${id}/send`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
  },
  cs: {
    /** 会話に紐づく承認待ちのAI下書き（無ければ null） */
    draft: (chatId: string) =>
      fetchApi<
        ApiResponse<{
          id: string
          draftText: string
          metadata: Record<string, unknown> | null
          createdAt: string
        } | null>
      >(`/api/cs/chats/${chatId}/draft`),
    /** 承認＝そのまま送信。finalText を渡すと編集して送信。送信成功後に承認が確定する */
    approveDraft: (draftId: string, finalText?: string) =>
      fetchApi<ApiResponse<{ id: string; sent: boolean }>>(`/api/cs/drafts/${draftId}/approve`, {
        method: 'POST',
        body: JSON.stringify(finalText !== undefined ? { finalText } : {}),
      }),
    rejectDraft: (draftId: string, reason: string) =>
      fetchApi<ApiResponse<null>>(`/api/cs/drafts/${draftId}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
  },
  reminders: {
    list: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<Reminder[]>>('/api/reminders' + query)
    },
    get: (id: string) =>
      fetchApi<ApiResponse<Reminder & { steps: ReminderStep[] }>>(`/api/reminders/${id}`),
    create: (data: { name: string; description?: string | null }) =>
      fetchApi<ApiResponse<Reminder>>('/api/reminders', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Pick<Reminder, 'name' | 'description' | 'isActive'>>) =>
      fetchApi<ApiResponse<Reminder>>(`/api/reminders/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/reminders/${id}`, { method: 'DELETE' }),
    addStep: (id: string, data: { offsetMinutes: number; messageType: string; messageContent: string }) =>
      fetchApi<ApiResponse<ReminderStep>>(`/api/reminders/${id}/steps`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    deleteStep: (reminderId: string, stepId: string) =>
      fetchApi<ApiResponse<null>>(`/api/reminders/${reminderId}/steps/${stepId}`, {
        method: 'DELETE',
      }),
  },
  scoring: {
    rules: () =>
      fetchApi<ApiResponse<ScoringRule[]>>('/api/scoring-rules'),
    getRule: (id: string) =>
      fetchApi<ApiResponse<ScoringRule>>(`/api/scoring-rules/${id}`),
    createRule: (data: { name: string; eventType: string; scoreValue: number }) =>
      fetchApi<ApiResponse<ScoringRule>>('/api/scoring-rules', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    updateRule: (id: string, data: Partial<Pick<ScoringRule, 'name' | 'eventType' | 'scoreValue' | 'isActive'>>) =>
      fetchApi<ApiResponse<ScoringRule>>(`/api/scoring-rules/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    deleteRule: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/scoring-rules/${id}`, { method: 'DELETE' }),
    friendScore: (friendId: string) =>
      fetchApi<ApiResponse<{ totalScore: number; history: { id: string; scoreChange: number; reason: string | null; createdAt: string }[] }>>(
        `/api/friends/${friendId}/score`,
      ),
  },
  webhooks: {
    incoming: {
      list: () =>
        fetchApi<ApiResponse<IncomingWebhook[]>>('/api/webhooks/incoming'),
      create: (data: { name: string; sourceType?: string; secret?: string | null }) =>
        fetchApi<ApiResponse<IncomingWebhook>>('/api/webhooks/incoming', {
          method: 'POST',
          body: JSON.stringify(data),
        }),
      update: (id: string, data: Partial<Pick<IncomingWebhook, 'name' | 'sourceType' | 'isActive'>>) =>
        fetchApi<ApiResponse<IncomingWebhook>>(`/api/webhooks/incoming/${id}`, {
          method: 'PUT',
          body: JSON.stringify(data),
        }),
      delete: (id: string) =>
        fetchApi<ApiResponse<null>>(`/api/webhooks/incoming/${id}`, { method: 'DELETE' }),
    },
    outgoing: {
      list: () =>
        fetchApi<ApiResponse<OutgoingWebhook[]>>('/api/webhooks/outgoing'),
      create: (data: { name: string; url: string; eventTypes: string[]; secret?: string | null }) =>
        fetchApi<ApiResponse<OutgoingWebhook>>('/api/webhooks/outgoing', {
          method: 'POST',
          body: JSON.stringify(data),
        }),
      update: (id: string, data: Partial<Pick<OutgoingWebhook, 'name' | 'url' | 'eventTypes' | 'isActive'>>) =>
        fetchApi<ApiResponse<OutgoingWebhook>>(`/api/webhooks/outgoing/${id}`, {
          method: 'PUT',
          body: JSON.stringify(data),
        }),
      delete: (id: string) =>
        fetchApi<ApiResponse<null>>(`/api/webhooks/outgoing/${id}`, { method: 'DELETE' }),
    },
  },
  notifications: {
    rules: {
      list: () =>
        fetchApi<ApiResponse<NotificationRule[]>>('/api/notifications/rules'),
      get: (id: string) =>
        fetchApi<ApiResponse<NotificationRule>>(`/api/notifications/rules/${id}`),
      create: (data: { name: string; eventType: string; conditions?: Record<string, unknown>; channels?: string[] }) =>
        fetchApi<ApiResponse<NotificationRule>>('/api/notifications/rules', {
          method: 'POST',
          body: JSON.stringify(data),
        }),
      update: (id: string, data: Partial<Pick<NotificationRule, 'name' | 'eventType' | 'conditions' | 'channels' | 'isActive'>>) =>
        fetchApi<ApiResponse<NotificationRule>>(`/api/notifications/rules/${id}`, {
          method: 'PUT',
          body: JSON.stringify(data),
        }),
      delete: (id: string) =>
        fetchApi<ApiResponse<null>>(`/api/notifications/rules/${id}`, { method: 'DELETE' }),
    },
    list: (params?: { status?: string; limit?: string }) =>
      fetchApi<ApiResponse<Notification[]>>(
        '/api/notifications?' + new URLSearchParams(params as Record<string, string>),
      ),
  },
  health: {
    accounts: () =>
      fetchApi<ApiResponse<LineAccount[]>>('/api/line-accounts'),
    getHealth: (accountId: string) =>
      fetchApi<ApiResponse<{ riskLevel: string; logs: AccountHealthLog[] }>>(
        `/api/accounts/${accountId}/health`,
      ),
    migrations: () =>
      fetchApi<ApiResponse<AccountMigration[]>>('/api/accounts/migrations'),
    migrate: (fromAccountId: string, data: { toAccountId: string }) =>
      fetchApi<ApiResponse<AccountMigration>>(`/api/accounts/${fromAccountId}/migrate`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    getMigration: (migrationId: string) =>
      fetchApi<ApiResponse<AccountMigration>>(`/api/accounts/migrations/${migrationId}`),
  },
  staff: {
    list: () =>
      fetchApi<ApiResponse<StaffMember[]>>('/api/staff'),
    get: (id: string) =>
      fetchApi<ApiResponse<StaffMember>>(`/api/staff/${id}`),
    me: () =>
      fetchApi<ApiResponse<{ id: string; name: string; role: string; email: string | null }>>('/api/staff/me'),
    create: (data: { name: string; email?: string; role: 'admin' | 'staff' }) =>
      fetchApi<ApiResponse<StaffMember>>('/api/staff', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: { name?: string; email?: string | null; role?: string; isActive?: boolean }) =>
      fetchApi<ApiResponse<StaffMember>>(`/api/staff/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/staff/${id}`, { method: 'DELETE' }),
    regenerateKey: (id: string) =>
      fetchApi<ApiResponse<{ apiKey: string }>>(`/api/staff/${id}/regenerate-key`, { method: 'POST' }),
  },
  trackedLinks: {
    list: () => fetchApi<ApiResponse<ApiTrackedLink[]>>('/api/tracked-links'),
    get: (id: string) => fetchApi<ApiResponse<ApiTrackedLink>>(`/api/tracked-links/${id}`),
    create: (data: { name: string; originalUrl: string; tagId?: string | null; scenarioId?: string | null }) =>
      fetchApi<ApiResponse<ApiTrackedLink>>('/api/tracked-links', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    delete: (id: string) => fetchApi<ApiResponse<null>>(`/api/tracked-links/${id}`, { method: 'DELETE' }),
    nonBuyers: (id: string, params: ClickedNonBuyerParams) => {
      const query = new URLSearchParams()
      if (params.productId) query.set('productId', params.productId)
      if (params.variantId) query.set('variantId', params.variantId)
      if (params.sku) query.set('sku', params.sku)
      if (params.windowDays) query.set('windowDays', String(params.windowDays))
      if (params.limit) query.set('limit', String(params.limit))
      if (params.offset) query.set('offset', String(params.offset))
      return fetchApi<ApiResponse<ApiClickedNonBuyer[]>>(`/api/tracked-links/${id}/non-buyers?${query}`)
    },
    tagNonBuyers: (id: string, data: ClickedNonBuyerParams & { tagId: string }) =>
      fetchApi<ApiResponse<{ taggedCount: number; friendIds: string[] }>>(`/api/tracked-links/${id}/non-buyers/tag`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
  },
  images: {
    upload: async (file: File): Promise<{ id: string; key: string; url: string; imagemapBaseUrl?: string; mimeType: string; size: number }> => {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const dataUrl = reader.result as string
          resolve(dataUrl.replace(/^data:[^;]+;base64,/, ''))
        }
        reader.onerror = () => reject(new Error('Failed to read file'))
        reader.readAsDataURL(file)
      })
      const res = await fetch(`${API_URL}/api/images`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${getApiKey()}`,
        },
        body: JSON.stringify({
          data: base64,
          mimeType: file.type || 'image/png',
          filename: file.name || undefined,
        }),
      })
      if (!res.ok) throw new Error(`Upload failed: ${res.status}`)
      const json = await res.json() as { success: boolean; data: { id: string; key: string; url: string; imagemapBaseUrl?: string; mimeType: string; size: number }; error?: string }
      if (!json.success) throw new Error(json.error || 'Upload failed')
      return json.data
    },
  },
  richMenus: {
    list: () =>
      fetchApi<ApiResponse<RichMenuPayload[]>>('/api/rich-menus'),
    getDefault: () =>
      fetchApi<ApiResponse<{ richMenuId: string | null }>>('/api/rich-menus/default'),
    create: (data: RichMenuPayload) =>
      fetchApi<ApiResponse<{ richMenuId: string }>>('/api/rich-menus', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/rich-menus/${id}`, { method: 'DELETE' }),
    setDefault: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/rich-menus/${id}/default`, { method: 'POST' }),
    clearDefault: () =>
      fetchApi<ApiResponse<null>>('/api/rich-menus/default', { method: 'DELETE' }),
    uploadImage: (id: string, image: string, contentType: 'image/png' | 'image/jpeg') =>
      fetchApi<ApiResponse<null>>(`/api/rich-menus/${id}/image`, {
        method: 'POST',
        body: JSON.stringify({ image, contentType }),
      }),
    imageObjectUrl: (id: string) => fetchApiObjectUrl(`/api/rich-menus/${id}/image`),
    imageBase64: (id: string) => fetchApiBase64(`/api/rich-menus/${id}/image`),
  },
  richMenuAliases: {
    list: () =>
      fetchApi<ApiResponse<RichMenuAlias[]>>('/api/rich-menu-aliases'),
    create: (data: RichMenuAlias) =>
      fetchApi<ApiResponse<null>>('/api/rich-menu-aliases', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (aliasId: string, richMenuId: string) =>
      fetchApi<ApiResponse<null>>(`/api/rich-menu-aliases/${aliasId}`, {
        method: 'PUT',
        body: JSON.stringify({ richMenuId }),
      }),
    delete: (aliasId: string) =>
      fetchApi<ApiResponse<null>>(`/api/rich-menu-aliases/${aliasId}`, {
        method: 'DELETE',
      }),
  },
  egift: {
    listCampaigns: () =>
      fetchApi<ApiResponse<any[]>>('/api/egift/campaigns'),
    getCampaign: (id: string) =>
      fetchApi<ApiResponse<any>>(`/api/egift/campaigns/${id}`),
    getApplyUrl: (id: string) =>
      fetchApi<ApiResponse<{ url: string; hasLiffId: boolean }>>(`/api/egift/campaigns/${id}/apply-url`),
    createCampaign: (data: { name: string; startsAt: string; endsAt: string; dailyWinnerLimit?: number; totalGiftLimit?: number; targetSku?: string; targetProductId?: string; targetVariantId?: string; inventoryBudget?: number; notes?: string }) =>
      fetchApi<ApiResponse<any>>('/api/egift/campaigns', { method: 'POST', body: JSON.stringify(data) }),
    activateCampaign: (id: string) =>
      fetchApi<ApiResponse<any>>(`/api/egift/campaigns/${id}/activate`, { method: 'POST' }),
    pauseCampaign: (id: string) =>
      fetchApi<ApiResponse<any>>(`/api/egift/campaigns/${id}/pause`, { method: 'POST' }),
    completeCampaign: (id: string) =>
      fetchApi<ApiResponse<any>>(`/api/egift/campaigns/${id}/complete`, { method: 'POST' }),
    deleteCampaign: (id: string) =>
      fetchApi<ApiResponse<any>>(`/api/egift/campaigns/${id}`, { method: 'DELETE' }),
    listApplications: (id: string) =>
      fetchApi<ApiResponse<any[]>>(`/api/egift/campaigns/${id}/applications`),
    listGifts: (id: string) =>
      fetchApi<ApiResponse<any[]>>(`/api/egift/campaigns/${id}/gifts`),
    listProducts: () =>
      fetchApi<ApiResponse<any[]>>('/api/egift/products'),
    apply: (data: { campaignId: string; giverFriendId: string; occasion: string; message?: string }) =>
      fetchApi<ApiResponse<any>>('/api/egift/applications', { method: 'POST', body: JSON.stringify(data) }),
    lotteryDryRun: (campaignId: string, date?: string) =>
      fetchApi<ApiResponse<any>>(`/api/egift/campaigns/${campaignId}/lottery/dry-run`, { method: 'POST', body: JSON.stringify({ date }) }),
    lotteryCommit: (campaignId: string, date?: string) =>
      fetchApi<ApiResponse<any>>(`/api/egift/campaigns/${campaignId}/lottery/commit`, { method: 'POST', body: JSON.stringify({ date }) }),
    getKpi: (campaignId: string) =>
      fetchApi<ApiResponse<any>>(`/api/egift/campaigns/${campaignId}/kpi`),
    listShipping: (campaignId: string) =>
      fetchApi<ApiResponse<{ items: any[]; pendingCount: number; fulfilledCount: number }>>(`/api/egift/campaigns/${campaignId}/shipping`),
    fulfillGift: (giftId: string) =>
      fetchApi<ApiResponse<any>>(`/api/egift/gifts/${giftId}/fulfill`, { method: 'POST' }),
  },
}

export interface RichMenuAlias {
  richMenuAliasId: string
  richMenuId: string
}

// ─── Rich Menu types ──────────────────────────────────────────────────────────
// Matches LINE API spec: https://developers.line.biz/en/reference/messaging-api/#rich-menu-object

export type RichMenuActionPayload =
  | { type: 'postback'; data: string; displayText?: string; label?: string }
  | { type: 'message'; text: string; label?: string }
  | { type: 'uri'; uri: string; label?: string }
  | { type: 'datetimepicker'; data: string; mode: 'date' | 'time' | 'datetime'; label?: string }
  | { type: 'richmenuswitch'; richMenuAliasId: string; data: string; label?: string }

export interface RichMenuAreaPayload {
  bounds: { x: number; y: number; width: number; height: number }
  action: RichMenuActionPayload
}

export interface RichMenuPayload {
  richMenuId?: string
  size: { width: number; height: number }
  selected: boolean
  name: string
  chatBarText: string
  areas: RichMenuAreaPayload[]
}

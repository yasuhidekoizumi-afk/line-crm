'use client'

import { useState, useEffect, useCallback, useMemo, useRef, Suspense } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import type { Tag } from '@line-crm/shared'
import { api, type ApiBroadcast, type ApiBroadcastDetail, type ApiBroadcastHoldoutReport } from '@/lib/api'
import { fermentApi, type Segment } from '@/lib/ferment-api'
import { settleBroadcastPageResources } from '@/lib/broadcast-page-resources'
import { useAccount } from '@/contexts/account-context'
import ConfirmDialog from '@/components/confirm-dialog'
import PageHeader from '@/components/ui/page-header'
import Button from '@/components/ui/button'
import Badge from '@/components/ui/badge'
import BroadcastForm from '@/components/broadcasts/broadcast-form'
import CcPromptButton from '@/components/cc-prompt-button'

interface BroadcastDraft {
  title?: string
  messageType?: ApiBroadcast['messageType']
  messageContent?: string
  altText?: string | null
  isTest?: boolean
  targetType?: ApiBroadcast['targetType']
  targetTagId?: string
  targetSegmentId?: string
  targetFriendIds?: string[]
  scheduledAt?: string
  sendNow?: boolean
}

interface AiAction {
  title: string
  segment_name?: string
  template_hint?: string
  expected_impact?: string
  reasoning?: string
  execute_url?: string
}

function decodeBase64Json<T>(token: string | null): T | null {
  if (!token) return null
  try {
    // URL-safe base64 を標準 base64 に戻す
    let b64 = token.replace(/-/g, '+').replace(/_/g, '/')
    // パディング復元
    while (b64.length % 4) b64 += '='
    const json = decodeURIComponent(escape(atob(b64)))
    return JSON.parse(json) as T
  } catch {
    return null
  }
}

const ccPrompts = [
  {
    title: '配信メッセージを作成',
    prompt: `一斉配信用のメッセージを作成してください。
1. 配信目的: [目的を指定]
2. ターゲット: 全員 / タグ指定
3. メッセージタイプ: テキスト / 画像 / Flex
効果的なメッセージ文面を提案してください。`,
  },
  {
    title: '配信スケジュール最適化',
    prompt: `配信スケジュールを最適化してください。
1. 過去の配信実績から最適な時間帯を分析
2. 曜日別の開封率を確認
3. 推奨スケジュールを提案
データに基づいた根拠も示してください。`,
  },
]

const statusConfig: Record<
  ApiBroadcast['status'],
  { label: string; tone: 'neutral' | 'info' | 'warn' | 'success' }
> = {
  draft: { label: '下書き', tone: 'neutral' },
  scheduled: { label: '予約済み', tone: 'info' },
  sending: { label: '送信中', tone: 'warn' },
  sent: { label: '送信完了', tone: 'success' },
}

type BroadcastListTab = 'active' | 'sent' | 'failed' | 'test' | 'archived'

const broadcastTabs: { value: BroadcastListTab; label: string }[] = [
  { value: 'active', label: '未完了' },
  { value: 'sent', label: '送信済み' },
  { value: 'failed', label: '失敗あり' },
  { value: 'test', label: 'テスト配信' },
  { value: 'archived', label: 'アーカイブ' },
]

function hasFailure(broadcast: ApiBroadcast): boolean {
  return (broadcast.failedCount ?? 0) > 0
}

function isDuplicateSkipped(broadcast: Pick<ApiBroadcast, 'status' | 'errorSummary'>): boolean {
  return broadcast.status === 'sent' && (broadcast.errorSummary ?? '').startsWith('同日重複除外:')
}

function getStatusInfo(broadcast: Pick<ApiBroadcast, 'status' | 'errorSummary'>) {
  if (isDuplicateSkipped(broadcast)) {
    return { label: '重複除外', tone: 'warn' as const }
  }
  return statusConfig[broadcast.status]
}

function hasTestKeyword(value: string): boolean {
  return /テスト|test/i.test(value)
}

function formatDatetime(iso: string | null): string {
  if (!iso) return '-'
  return new Date(iso).toLocaleString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatPercent(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '未計測'
  return `${value.toFixed(1)}%`
}

function formatMessageType(type: ApiBroadcast['messageType']): string {
  if (type === 'text') return 'テキスト'
  if (type === 'image') return '画像'
  if (type === 'flex') return 'Flex'
  if (type === 'multi') return '複数メッセージ'
  if (type === 'imagemap') return 'リッチメッセージ'
  return type
}

function getLineMessageCount(broadcast: Pick<ApiBroadcast, 'messageType' | 'messageContent'>): number {
  if (broadcast.messageType !== 'multi') return 1
  try {
    const parsed = JSON.parse(broadcast.messageContent)
    return Array.isArray(parsed) && parsed.length > 0 ? parsed.length : 1
  } catch {
    return 1
  }
}

function formatMessageDelivery(broadcast: Pick<ApiBroadcast, 'messageType' | 'messageContent'>): string {
  return `${formatMessageType(broadcast.messageType)} / LINE上は${getLineMessageCount(broadcast)}通`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asContents(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord)
}

function renderFlexNode(node: unknown, key?: string | number) {
  if (!isRecord(node)) return null
  const type = asString(node.type)

  if (type === 'text') {
    const text = asString(node.text) ?? ''
    const weight = node.weight === 'bold' ? 'font-semibold' : 'font-normal'
    const size = node.size === 'sm' || node.size === 'xs' ? 'text-xs' : node.size === 'lg' ? 'text-base' : 'text-sm'
    const color = asString(node.color) ?? '#1f2937'
    return (
      <div key={key} className={`${weight} ${size} leading-5`} style={{ color }}>
        {text}
      </div>
    )
  }

  if (type === 'image') {
    const url = asString(node.url)
    if (!url) return null
    const aspectRatio = asString(node.aspectRatio)?.replace(':', ' / ') ?? '1 / 1'
    return (
      <div key={key} className="overflow-hidden bg-gray-100" style={{ aspectRatio }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt="" className="h-full w-full object-cover" />
      </div>
    )
  }

  if (type === 'button') {
    const action = isRecord(node.action) ? node.action : {}
    const label = asString(action.label) ?? asString(action.text) ?? 'ボタン'
    const uri = asString(action.uri)
    const isPrimary = node.style === 'primary'
    return (
      <div key={key} className="pt-1">
        <div
          className={`flex min-h-10 items-center justify-center rounded-md px-3 py-2 text-sm font-semibold ${
            isPrimary ? 'text-white' : 'border border-gray-200 bg-white text-gray-700'
          }`}
          style={isPrimary ? { backgroundColor: asString(node.color) ?? '#06C755' } : undefined}
          title={uri ?? undefined}
        >
          {label}
        </div>
      </div>
    )
  }

  if (type === 'separator') {
    return <div key={key} className="my-2 border-t border-gray-100" />
  }

  if (type === 'spacer') {
    return <div key={key} className="h-2" />
  }

  if (type === 'box') {
    const layout = node.layout === 'horizontal' ? 'flex-row' : 'flex-col'
    const spacing = node.spacing === 'md' ? 'gap-3' : node.spacing === 'lg' ? 'gap-4' : 'gap-2'
    return (
      <div key={key} className={`flex ${layout} ${spacing}`}>
        {asContents(node.contents).map((child, index) => renderFlexNode(child, index))}
      </div>
    )
  }

  return null
}

function renderFlexBubble(bubble: Record<string, unknown>, key?: string | number) {
  const hero = isRecord(bubble.hero) ? bubble.hero : null
  const body = isRecord(bubble.body) ? bubble.body : null
  const footer = isRecord(bubble.footer) ? bubble.footer : null

  return (
    <div key={key} className="w-full max-w-[340px] overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
      {hero && renderFlexNode(hero)}
      {body && <div className="space-y-2 p-4">{renderFlexNode(body)}</div>}
      {footer && <div className="space-y-2 border-t border-gray-100 p-3">{renderFlexNode(footer)}</div>}
    </div>
  )
}

function renderFlexPreview(content: unknown) {
  if (!isRecord(content)) return null
  const type = asString(content.type)

  if (type === 'carousel') {
    const bubbles = asContents(content.contents).filter((item) => item.type === 'bubble')
    return (
      <div className="overflow-x-auto rounded-md bg-gray-50 p-4">
        <div className="flex gap-4">
          {bubbles.map((bubble, index) => renderFlexBubble(bubble, index))}
        </div>
      </div>
    )
  }

  if (type === 'bubble') {
    return (
      <div className="rounded-md bg-gray-50 p-4">
        {renderFlexBubble(content)}
      </div>
    )
  }

  return null
}

function renderFlexContent(content: string) {
  try {
    const parsed = JSON.parse(content)
    const preview = renderFlexPreview(parsed)
    if (preview) return preview
    return (
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-gray-50 p-4 text-xs leading-5 text-gray-800">
        {JSON.stringify(parsed, null, 2)}
      </pre>
    )
  } catch {
    return (
      <pre className="whitespace-pre-wrap break-words rounded-md bg-gray-50 p-4 text-sm leading-6 text-gray-800">
        {content}
      </pre>
    )
  }
}

function renderFlexBlockContent(content: unknown) {
  if (typeof content === 'string') {
    return renderFlexContent(content)
  }

  const preview = renderFlexPreview(content)
  if (preview) return preview

  return (
    <pre className="whitespace-pre-wrap break-words text-sm leading-6 text-gray-800">
      {JSON.stringify(content, null, 2)}
    </pre>
  )
}

function renderMessageContent(broadcast: ApiBroadcast | ApiBroadcastDetail) {
  if (broadcast.messageType === 'text') {
    return (
      <pre className="whitespace-pre-wrap break-words rounded-md bg-gray-50 p-4 text-sm leading-6 text-gray-800">
        {broadcast.messageContent}
      </pre>
    )
  }

  try {
    const parsed = JSON.parse(broadcast.messageContent)
    if (broadcast.messageType === 'multi' && Array.isArray(parsed)) {
      return (
        <div className="space-y-3">
          {parsed.map((block, index) => (
            <div key={index} className="rounded-md border border-gray-200 bg-gray-50 p-3">
              <div className="mb-2 text-xs font-medium text-gray-500">
                {index + 1}件目: {formatMessageType(block.type)}
              </div>
              {block.type === 'flex'
                ? renderFlexBlockContent(block.content)
                : (
                  <pre className="whitespace-pre-wrap break-words text-sm leading-6 text-gray-800">
                    {typeof block.content === 'string' ? block.content : JSON.stringify(block.content, null, 2)}
                  </pre>
                )}
            </div>
          ))}
        </div>
      )
    }

    if (broadcast.messageType === 'image') {
      return (
        <div className="space-y-2 rounded-md bg-gray-50 p-4 text-sm text-gray-700">
          {parsed.previewImageUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={parsed.previewImageUrl} alt="" className="max-h-64 rounded border border-gray-200 object-contain" />
          )}
          <div>画像URL: {parsed.originalContentUrl ?? '-'}</div>
          {parsed.linkUrl && <div>リンク先: {parsed.linkUrl}</div>}
        </div>
      )
    }

    if (broadcast.messageType === 'flex') {
      return renderFlexContent(broadcast.messageContent)
    }

    return (
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-gray-50 p-4 text-xs leading-5 text-gray-800">
        {JSON.stringify(parsed, null, 2)}
      </pre>
    )
  } catch {
    return (
      <pre className="whitespace-pre-wrap break-words rounded-md bg-gray-50 p-4 text-sm leading-6 text-gray-800">
        {broadcast.messageContent}
      </pre>
    )
  }
}

// ai_action から即座に組み立てる「最低限のスケルトンドラフト」
// Gemini が遅い・失敗してもこれが既に入っていればユーザーは作業継続できる。
function skeletonDraftFromAction(action: AiAction): BroadcastDraft {
  const lines: string[] = [action.title]
  if (action.template_hint) lines.push('', action.template_hint)
  if (action.reasoning) lines.push('', action.reasoning)
  return {
    title: action.title,
    messageType: 'text',
    messageContent: lines.join('\n'),
    targetType: 'all',
    sendNow: true,
  }
}

function BroadcastsPageInner() {
  const { selectedAccountId } = useAccount()
  const searchParams = useSearchParams()
  const draftToken = searchParams.get('draft')
  const aiActionToken = searchParams.get('ai_action')
  const aiAction = decodeBase64Json<AiAction>(aiActionToken)
  const [broadcasts, setBroadcasts] = useState<ApiBroadcast[]>([])
  const [tags, setTags] = useState<Array<Tag & { friendCount: number }>>([])
  const [segments, setSegments] = useState<Segment[]>([])
  const [emergencyStatus, setEmergencyStatus] = useState<{ paused: boolean } | null>(null)
  const [safetyUnavailable, setSafetyUnavailable] = useState(false)
  const loadSequence = useRef(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // 即座にスケルトンプレフィル → Gemini 結果が来たら上書き
  const [initialDraft, setInitialDraft] = useState<BroadcastDraft | null>(
    () => decodeBase64Json<BroadcastDraft>(draftToken)
      ?? (aiAction ? skeletonDraftFromAction(aiAction) : null),
  )
  const [draftRevision, setDraftRevision] = useState(0)
  const [showCreate, setShowCreate] = useState(!!initialDraft || !!aiAction)
  const [editingBroadcast, setEditingBroadcast] = useState<ApiBroadcast | null>(null)
  const [selectedDetail, setSelectedDetail] = useState<ApiBroadcastDetail | null>(null)
  // 対照群との比較（増分）。詳細を開いたときだけ取りに行く
  const [holdoutReport, setHoldoutReport] = useState<ApiBroadcastHoldoutReport | null>(null)
  // 期間横断の効率（broadcast_outcomes の合計）
  const [efficiency, setEfficiency] = useState<{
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
  } | null>(null)
  // 失敗理由の行内展開（ホバー依存の解消・タップでも表示できるように）
  const [expandedErrorId, setExpandedErrorId] = useState<string | null>(null)
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null)
  const [sendingId, setSendingId] = useState<string | null>(null)
  const [archivingId, setArchivingId] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<BroadcastListTab>('active')
  // 一覧の絞り込み（サーバー側）。タイトル検索は300msデバウンス。
  const [searchInput, setSearchInput] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [range, setRange] = useState('0')
  const [targetFilter, setTargetFilter] = useState('')
  const [listMeta, setListMeta] = useState<{ total: number; limit: number; offset: number; hasMore: boolean } | null>(null)
  const [aiDrafting, setAiDrafting] = useState(false)
  const [aiDraftError, setAiDraftError] = useState<string | null>(null)
  const [aiDraftElapsed, setAiDraftElapsed] = useState(0)
  const [aiDraftDone, setAiDraftDone] = useState(false)

  // ai_action パラメータが付いていれば AI ドラフトを取得してフォームを上書き（バックグラウンド）
  useEffect(() => {
    if (!aiAction || aiDraftDone) return
    let cancelled = false
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (!cancelled) setAiDraftElapsed(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 30000)
    setAiDrafting(true)
    setAiDraftError(null)
    setAiDraftElapsed(0)
    const apiKey = typeof window !== 'undefined' ? localStorage.getItem('lh_api_key') ?? '' : ''
    const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? ''
    const fullUrl = `${apiUrl}/api/ferment/cockpit/draft-from-action`
    console.log('[broadcasts] ai_action draft request:', { url: fullUrl, action: aiAction })
    ;(async () => {
      try {
        const res = await fetch(fullUrl, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ action: { ...aiAction, execute_url: '/broadcasts' } }),
        })
        const elapsed = Math.floor((Date.now() - startedAt) / 1000)
        const text = await res.text()
        console.log('[broadcasts] ai_action draft response:', { status: res.status, elapsed, body: text.slice(0, 200) })
        let json: { success: boolean; data?: { draft: BroadcastDraft }; error?: string } | null = null
        try { json = JSON.parse(text) } catch { json = null }
        if (cancelled) return
        if (res.ok && json?.success && json.data?.draft) {
          setInitialDraft(json.data.draft)
          setAiDrafting(false)
          setAiDraftDone(true)
        } else {
          setAiDraftError(
            json?.error
              ?? (res.status === 401 ? 'ログインセッション切れ。再ログインしてください。' : `HTTP ${res.status}`),
          )
          setAiDrafting(false)
          setAiDraftDone(true)
        }
      } catch (e) {
        if (cancelled) return
        const errName = e instanceof Error ? e.name : ''
        console.error('[broadcasts] ai_action draft error:', e)
        setAiDraftError(
          errName === 'AbortError'
            ? '30 秒以内に応答がありませんでした。Worker か Gemini が遅延している可能性があります。'
            : `AI ドラフト生成に失敗しました: ${e instanceof Error ? e.message : String(e)}`,
        )
        setAiDrafting(false)
        setAiDraftDone(true)
      }
    })()
    return () => {
      cancelled = true
      clearInterval(timer)
      clearTimeout(timeoutId)
      controller.abort()
    }
    // aiActionToken のみを依存に。aiAction は毎レンダで生成され参照変化するため注意。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiActionToken])

  useEffect(() => {
    const timer = setTimeout(() => setSearchQuery(searchInput.trim()), 300)
    return () => clearTimeout(timer)
  }, [searchInput])

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current
    setLoading(true)
    setError('')
    try {
      // 期間はJST基準で日付に落とす（UTCだと1日ずれる）
      const from = range === '0'
        ? undefined
        : new Date(Date.now() - Number(range) * 86_400_000 + 9 * 3_600_000).toISOString().slice(0, 10)
      const [broadcastsRes, tagsRes, segmentsRes, emergencyRes] = await settleBroadcastPageResources(
        api.broadcasts.list({
          accountId: selectedAccountId || undefined,
          archived: 'all',
          q: searchQuery || undefined,
          from,
          targetType: (targetFilter || undefined) as ApiBroadcast['targetType'] | undefined,
        }),
        api.tags.listWithCount(),
        fermentApi.segments.list(),
        api.emergency.broadcastStatus(),
      )
      // アカウントや検索条件を切り替えた後、古い応答で上書きしない。
      if (sequence !== loadSequence.current) return
      const failures: string[] = []
      if (broadcastsRes.status === 'fulfilled' && broadcastsRes.value.success) {
        setBroadcasts(broadcastsRes.value.data)
        setListMeta(broadcastsRes.value.meta ?? null)
      } else {
        setBroadcasts([])
        setListMeta(null)
        failures.push('配信一覧')
      }
      if (tagsRes.status === 'fulfilled' && tagsRes.value.success) {
        setTags(tagsRes.value.data)
      } else {
        setTags([])
        failures.push('タグ')
      }
      if (segmentsRes.status === 'fulfilled' && segmentsRes.value.success && segmentsRes.value.data) {
        setSegments(segmentsRes.value.data)
      } else {
        setSegments([])
        failures.push('セグメント')
      }
      if (emergencyRes.status === 'fulfilled' && emergencyRes.value.success) {
        setEmergencyStatus(emergencyRes.value.data)
        setSafetyUnavailable(false)
      } else {
        // 不明を「停止していない」と扱わない。実際の送信判定は引き続き Worker が行う。
        setEmergencyStatus(null)
        setSafetyUnavailable(true)
      }
      if (failures.length) setError(failures.join('・') + 'の読み込みに失敗しました。再読み込みしてください。')
    } catch {
      if (sequence === loadSequence.current) {
        setBroadcasts([])
        setListMeta(null)
        setTags([])
        setSegments([])
        setEmergencyStatus(null)
        setSafetyUnavailable(true)
        setError('データの読み込みに失敗しました。もう一度お試しください。')
      }
    } finally {
      if (sequence === loadSequence.current) setLoading(false)
    }
  }, [selectedAccountId, searchQuery, range, targetFilter])

  useEffect(() => { load() }, [load])

  // 期間横断の効率。失敗しても配信一覧の操作は止めない（表示だけ出さない）
  useEffect(() => {
    void api.broadcasts
      .efficiency(30)
      .then((res) => {
        if (res.success) setEfficiency(res.data)
      })
      .catch(() => setEfficiency(null))
  }, [])

  // 予約配信はWorker側で完了するため、画面を開いたままでも状態を反映する。
  // 下書きだけのときは通信しない。予約中・送信中の間だけ定期的に再読込みする。
  useEffect(() => {
    const hasPendingDelivery = broadcasts.some(
      (broadcast) => broadcast.status === 'scheduled' || broadcast.status === 'sending',
    )
    if (!hasPendingDelivery) return

    const timer = window.setInterval(() => { void load() }, 30_000)
    return () => window.clearInterval(timer)
  }, [broadcasts, load])

  // 破壊的操作はブラウザconfirmではなく共通ダイアログで確認する（docs/design-system.md）
  const [pendingAction, setPendingAction] = useState<{ kind: 'send' | 'delete' | 'reset'; id: string } | null>(null)

  const handleSend = (id: string) => setPendingAction({ kind: 'send', id })

  const handleDelete = (id: string) => setPendingAction({ kind: 'delete', id })

  const runPendingAction = async () => {
    const action = pendingAction
    setPendingAction(null)
    if (!action) return
    if (action.kind === 'send') {
      setSendingId(action.id)
      try {
        await api.broadcasts.send(action.id)
        load()
      } catch {
        setError('送信に失敗しました')
      } finally {
        setSendingId(null)
      }
      return
    }
    if (action.kind === 'delete') {
      try {
        await api.broadcasts.delete(action.id)
        load()
      } catch {
        setError('削除に失敗しました')
      }
      return
    }
    try {
      await api.broadcasts.reset(action.id)
      load()
    } catch {
      setError('リセットに失敗しました')
    }
  }

  const handleArchive = async (id: string) => {
    setArchivingId(id)
    try {
      await api.broadcasts.archive(id)
      load()
    } catch {
      setError('アーカイブに失敗しました')
    } finally {
      setArchivingId(null)
    }
  }

  const handleUnarchive = async (id: string) => {
    setArchivingId(id)
    try {
      await api.broadcasts.unarchive(id)
      load()
    } catch {
      setError('アーカイブから戻せませんでした')
    } finally {
      setArchivingId(null)
    }
  }

  const handleReset = (id: string) => setPendingAction({ kind: 'reset', id })

  const handleNewBroadcast = () => {
    setInitialDraft(null)
    setDraftRevision((revision) => revision + 1)
    setEditingBroadcast(null)
    setShowCreate(true)
  }

  const handleDuplicate = (broadcast: ApiBroadcast) => {
    setInitialDraft({
      title: `${broadcast.title}（コピー）`,
      messageType: broadcast.messageType,
      messageContent: broadcast.messageContent,
      altText: broadcast.altText,
      isTest: broadcast.isTest,
      targetType: broadcast.targetType,
      targetTagId: broadcast.targetTagId ?? '',
      targetSegmentId: broadcast.targetSegmentId ?? '',
      targetFriendIds: broadcast.targetFriendIds ?? [],
      scheduledAt: '',
    })
    setDraftRevision((revision) => revision + 1)
    setEditingBroadcast(null)
    setSelectedDetail(null)
    setShowCreate(true)
  }

  const handleOpenDetail = async (id: string) => {
    setDetailLoadingId(id)
    setError('')
    setHoldoutReport(null)
    try {
      const res = await api.broadcasts.detail(id)
      if (res.success) {
        setSelectedDetail(res.data)
        // 未配信・対照群なしでも呼ぶ（画面で理由を出すため）
        void api.broadcasts
          .holdoutReport(id)
          .then((r) => setHoldoutReport(r.success ? r.data : null))
          .catch(() => setHoldoutReport(null))
      }
      else setError(res.error)
    } catch {
      setError('配信詳細の読み込みに失敗しました。')
    } finally {
      setDetailLoadingId(null)
    }
  }

  const getTagName = (tagId: string | null) => {
    if (!tagId) return null
    return tags.find((t) => t.id === tagId)?.name ?? null
  }

  const getSegmentName = (segmentId: string | null) => {
    if (!segmentId) return null
    return segments.find((s) => s.segment_id === segmentId)?.name ?? null
  }

  const getTargetLabel = (b: ApiBroadcast) => {
    if (b.targetType === 'all') return '全員'
    if (b.targetType === 'tag') {
      const name = getTagName(b.targetTagId)
      return name ? `タグ: ${name}` : 'タグ指定'
    }
    if (b.targetType === 'segment') {
      const name = getSegmentName(b.targetSegmentId)
      return name ? `🎯 ${name}` : 'セグメント指定'
    }
    return '-'
  }

  // 配信対象が何名なのかを返す。
  // 送信済みは実際に配信した件数（actual=true）、未送信は現在の対象人数の見積もり（actual=false）。
  const getTargetCount = (b: ApiBroadcast): { count: number | null; actual: boolean } => {
    if (b.status === 'sent') return { count: b.totalCount, actual: true }
    if (b.targetType === 'tag') {
      const tag = tags.find((t) => t.id === b.targetTagId)
      return { count: tag?.friendCount ?? null, actual: false }
    }
    if (b.targetType === 'segment') {
      const seg = segments.find((s) => s.segment_id === b.targetSegmentId)
      return { count: seg?.customer_count ?? null, actual: false }
    }
    // 全員：未送信時は人数を持っていないため表示しない
    return { count: null, actual: false }
  }

  const isTestBroadcast = useCallback((broadcast: ApiBroadcast) => {
    return broadcast.isTest || hasTestKeyword(broadcast.title) || hasTestKeyword(getTargetLabel(broadcast))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tags, segments])

  const tabCounts = useMemo(() => {
    return broadcasts.reduce<Record<BroadcastListTab, number>>((acc, broadcast) => {
      const archived = !!broadcast.archivedAt
      const failed = hasFailure(broadcast)
      if (archived) {
        acc.archived += 1
      } else {
        if (broadcast.status !== 'sent') acc.active += 1
        if (broadcast.status === 'sent' && !failed) acc.sent += 1
        if (failed) acc.failed += 1
        if (isTestBroadcast(broadcast)) acc.test += 1
      }
      return acc
    }, { active: 0, sent: 0, failed: 0, test: 0, archived: 0 })
  }, [broadcasts, isTestBroadcast])

  const displayedBroadcasts = useMemo(() => {
    return broadcasts.filter((broadcast) => {
      const archived = !!broadcast.archivedAt
      const failed = hasFailure(broadcast)
      if (activeTab === 'archived') return archived
      if (archived) return false
      if (activeTab === 'active') return broadcast.status !== 'sent'
      if (activeTab === 'sent') return broadcast.status === 'sent' && !failed
      if (activeTab === 'failed') return failed
      if (activeTab === 'test') return isTestBroadcast(broadcast)
      return true
    })
  }, [activeTab, broadcasts, isTestBroadcast])

  // 表示中の行（タブで絞ったあと）をCSVにする。率は詳細APIが必要なため含めない。
  const exportCsv = () => {
    const header = ['タイトル', 'ステータス', '宛先種別', '配信対象', '予約日時', '送信完了日時', '対象数', '成功', '失敗', 'テスト', 'アーカイブ済み']
    const rows = displayedBroadcasts.map((b) => [
      b.title,
      getStatusInfo(b).label,
      b.targetType,
      getTargetLabel(b),
      formatDatetime(b.scheduledAt),
      formatDatetime(b.sentAt),
      String(b.totalCount),
      String(b.successCount),
      String(b.failedCount),
      b.isTest ? 'はい' : 'いいえ',
      b.archivedAt ? 'はい' : 'いいえ',
    ])
    const csv = [header, ...rows]
      .map((r) => r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
      .join('\r\n')
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `broadcasts_${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div>
      <PageHeader
        title="LINE一斉配信"
        actions={
          <Button onClick={handleNewBroadcast}>+ 新規配信</Button>
        }
      />

      {efficiency && (
        <div className="mx-6 mt-4 rounded-lg border border-gray-200 bg-white p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold text-gray-900">直近{efficiency.days}日の配信効率</h2>
            <span className="text-[11px] text-gray-500">
              配信から7日経過した{efficiency.broadcasts}本の合計。未計算 {efficiency.pendingOutcomes}本
            </span>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <div className="text-[11px] text-gray-500">延べ配信人数</div>
              <div className="text-lg font-semibold text-gray-900">{efficiency.recipients.toLocaleString('ja-JP')}人</div>
            </div>
            <div>
              <div className="text-[11px] text-gray-500">クリック（識別分）</div>
              <div className="text-lg font-semibold text-gray-900">
                {efficiency.clickers.toLocaleString('ja-JP')}人
                <span className="ml-1 text-xs font-normal text-gray-500">
                  {efficiency.recipients > 0 ? `${Math.round((efficiency.clickers / efficiency.recipients) * 1000) / 10}%` : '—'}
                </span>
              </div>
            </div>
            <div>
              <div className="text-[11px] text-gray-500">購入者 / 売上（7日）</div>
              <div className="text-lg font-semibold text-gray-900">
                {efficiency.buyers.toLocaleString('ja-JP')}人 / ¥{efficiency.revenue.toLocaleString('ja-JP')}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-gray-500">1,000人あたり売上</div>
              <div className="text-lg font-semibold text-gray-900">
                ¥{efficiency.revenuePer1000.toLocaleString('ja-JP')}
              </div>
            </div>
          </div>
          <p className="mt-2 text-[11px] leading-5 text-gray-500">
            対照群つきで測定できた配信は{efficiency.measuredBroadcasts}本。その増分は ¥
            {efficiency.incrementalRevenue.toLocaleString('ja-JP')}
            （1,000人あたり ¥{efficiency.incrementalPer1000.toLocaleString('ja-JP')}）。
            広告費が無いためROASは算出していません。
          </p>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="mb-4 p-4 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
          {error}
        </div>
      )}

      {emergencyStatus?.paused && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          <div className="font-semibold">LINE配信は緊急停止中です</div>
          <div className="mt-1">
            予約済みの配信は、予約日時を過ぎても送信されません。解除が必要な場合は管理者に確認してください。
          </div>
        </div>
      )}

      {safetyUnavailable && (
        <div role="status" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
          配信の停止状態を確認できません。下書きの編集は可能ですが、送信前に管理者へ確認してください。
        </div>
      )}

      {/* Edit form */}
      {editingBroadcast && (
        <BroadcastForm
          key={editingBroadcast.id}
          tags={tags}
          segments={segments}
          editId={editingBroadcast.id}
          initialDraft={{
            title: editingBroadcast.title,
            messageType: editingBroadcast.messageType,
            messageContent: editingBroadcast.messageContent,
            altText: editingBroadcast.altText,
            isTest: editingBroadcast.isTest,
            targetType: editingBroadcast.targetType,
            targetTagId: editingBroadcast.targetTagId ?? '',
            targetSegmentId: editingBroadcast.targetSegmentId ?? '',
            scheduledAt: editingBroadcast.scheduledAt ?? '',
          }}
          onSuccess={() => { setEditingBroadcast(null); load() }}
          onCancel={() => setEditingBroadcast(null)}
        />
      )}

      {/* Create form */}
      {showCreate && !editingBroadcast && (
        <>
          {aiDrafting && (
            <div className="mb-3 p-4 bg-purple-50 border border-purple-200 rounded-lg text-sm text-purple-800 flex items-center gap-3">
              <div className="animate-spin h-4 w-4 border-2 border-purple-600 border-t-transparent rounded-full shrink-0" />
              <div>
                ✨ AI がより質の高い配信内容を生成中です{aiDraftElapsed > 0 ? ` (${aiDraftElapsed}秒)` : ''}...
                <br /><span className="text-xs text-purple-600">下にスケルトンを既に入れているので、待たずに編集を始めても OK</span>
              </div>
            </div>
          )}
          {aiDraftError && (
            <div className="mb-3 p-3 bg-yellow-50 border border-yellow-200 rounded-lg text-xs text-yellow-800">
              ⚠️ AI ドラフトの上書き生成に失敗しました（提案内容のスケルトンは入力済み）: {aiDraftError}
            </div>
          )}
          {aiAction && aiDraftDone && !aiDraftError && (
            <div className="mb-3 p-3 bg-purple-50 border border-purple-200 rounded-lg text-xs text-purple-800">
              ✨ AI コックピットの提案から配信内容を生成しました。内容を確認し、必要に応じて編集してから送信してください。
            </div>
          )}
          <BroadcastForm
            key={`create-${draftRevision}`}
            tags={tags}
            segments={segments}
            initialDraft={initialDraft}
            onSuccess={() => { setShowCreate(false); setInitialDraft(null); load() }}
            onCancel={() => { setShowCreate(false); setInitialDraft(null) }}
          />
        </>
      )}

      {selectedDetail && (
        <div className="mb-6 overflow-hidden rounded-lg border border-gray-200 bg-white shadow-sm">
          <div className="flex flex-col gap-3 border-b border-gray-100 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <Badge tone={getStatusInfo(selectedDetail).tone}>
                  {getStatusInfo(selectedDetail).label}
                </Badge>
                {selectedDetail.isTest && (
                  <span className="inline-flex items-center rounded-full bg-purple-100 px-2 py-0.5 text-xs font-medium text-purple-700">
                    テスト
                  </span>
                )}
                <span className="text-xs text-gray-500">{formatMessageDelivery(selectedDetail)}</span>
              </div>
              <h2 className="text-lg font-semibold text-gray-900">{selectedDetail.title}</h2>
              <p className="mt-1 text-sm text-gray-500">
                配信対象: {getTargetLabel(selectedDetail)} / 送信完了: {formatDatetime(selectedDetail.sentAt)}
              </p>
            </div>
            <div className="flex items-center gap-2 self-start">
              <button
                onClick={() => handleDuplicate(selectedDetail)}
                className="rounded-md border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50"
              >
                複製
              </button>
              <button
                onClick={() => setSelectedDetail(null)}
                className="rounded-md border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-600 hover:bg-gray-50"
              >
                閉じる
              </button>
            </div>
          </div>

          <div className="grid gap-3 border-b border-gray-100 p-5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-md bg-gray-50 p-4">
              <div className="text-xs text-gray-500">
                {selectedDetail.targetType === 'all' ? '配信対象（推定）' : '配信成功'}
              </div>
              <div className="mt-1 text-2xl font-semibold text-gray-900">
                {selectedDetail.metrics.deliveredCount.toLocaleString('ja-JP')}
              </div>
              <div className="mt-1 text-xs text-gray-500">
                {selectedDetail.targetType === 'all'
                  ? 'LINE全員配信 / 実配信数はLINE側の集計'
                  : `対象 ${selectedDetail.totalCount.toLocaleString('ja-JP')} / 失敗 ${selectedDetail.metrics.failedCount.toLocaleString('ja-JP')}`}
              </div>
            </div>
            <div className="rounded-md bg-gray-50 p-4">
              <div className="text-xs text-gray-500">開封率</div>
              <div className="mt-1 text-2xl font-semibold text-gray-900">
                {formatPercent(selectedDetail.metrics.openRate)}
              </div>
              <div className="mt-1 text-xs text-gray-500">
                {selectedDetail.metrics.officialStatsStatus === 'not_configured'
                  ? 'この配信は計測設定なし'
                  : selectedDetail.metrics.officialStatsStatus === 'pending'
                    ? 'LINE公式の集計待ち'
                    : selectedDetail.metrics.openCount == null
                      ? '20人未満のため非表示'
                      : `開封数 ${selectedDetail.metrics.openCount.toLocaleString('ja-JP')}`}
              </div>
            </div>
            <div className="rounded-md bg-gray-50 p-4">
              <div className="text-xs text-gray-500">
                CTAクリック率{selectedDetail.metrics.officialClickCount == null ? '（識別済み）' : '（LINE公式）'}
              </div>
              <div className="mt-1 text-2xl font-semibold text-gray-900">
                {formatPercent(selectedDetail.metrics.clickRate)}
              </div>
              <div className="mt-1 text-xs text-gray-500">
                クリックした人 {selectedDetail.metrics.uniqueClickCount.toLocaleString('ja-JP')} /{' '}
                {selectedDetail.targetType === 'all' ? '配信対象（推定）' : '配信成功'}{' '}
                {selectedDetail.metrics.deliveredCount.toLocaleString('ja-JP')}
              </div>
              <div className="mt-1 text-xs text-gray-500">
                総タップ {selectedDetail.metrics.clickEvents.toLocaleString('ja-JP')}回（再タップを含む）
                {selectedDetail.metrics.unidentifiedClickEvents > 0
                  ? ` / 未識別 ${selectedDetail.metrics.unidentifiedClickEvents.toLocaleString('ja-JP')}回`
                  : ''}
              </div>
            </div>
            <div className="rounded-md bg-gray-50 p-4">
              <div className="text-xs text-gray-500">配信ログ</div>
              <div className="mt-1 text-2xl font-semibold text-gray-900">
                {selectedDetail.targetType === 'all'
                  ? '—'
                  : selectedDetail.metrics.sentLogCount.toLocaleString('ja-JP')}
              </div>
              <div className="mt-1 text-xs text-gray-500">
                {selectedDetail.targetType === 'all'
                  ? '全員配信は個別の送信控えを作りません'
                  : `計測リンク ${selectedDetail.metrics.trackedLinkCount.toLocaleString('ja-JP')} 件`}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 border-b border-gray-100 px-5 py-3 text-xs text-gray-600">
            <span className="font-medium text-gray-700">
              24時間ブロック率:{' '}
              {selectedDetail.metrics.blockRate24h == null
                ? (selectedDetail.sentAt ? '集計中（24時間未満または20人未満）' : '未送信')
                : `${selectedDetail.metrics.blockRate24h.toFixed(2)}%`}
            </span>
            {selectedDetail.metrics.blockUnfollowCount != null && (
              <span>解除 {selectedDetail.metrics.blockUnfollowCount.toLocaleString('ja-JP')}人</span>
            )}
            <span className="text-gray-400">送信時刻から24時間の解除数 ÷ 配信成功数</span>
          </div>

          {/* 配信のファネル。広告費が無いのでROASは出さず、1,000人あたりの増分で見る */}
          {selectedDetail.sentAt && (
            <div className="border-b border-gray-100 px-5 py-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-900">ファネル</h3>
                <span className="text-[11px] text-gray-400">
                  配信 → クリック → 購入 → 売上。広告費が無いためROASは算出しません
                </span>
              </div>
              <div className="mt-3 grid gap-2 sm:grid-cols-4">
                <div className="rounded-md border border-gray-200 p-3">
                  <div className="text-[11px] text-gray-500">配信</div>
                  <div className="mt-0.5 text-lg font-semibold text-gray-900">
                    {(selectedDetail.metrics.deliveredCount || selectedDetail.totalCount).toLocaleString('ja-JP')}人
                  </div>
                </div>
                <div className="rounded-md border border-gray-200 p-3">
                  <div className="text-[11px] text-gray-500">クリック（識別分）</div>
                  <div className="mt-0.5 text-lg font-semibold text-gray-900">
                    {selectedDetail.metrics.uniqueClickCount.toLocaleString('ja-JP')}人
                  </div>
                  <div className="text-[11px] text-gray-500">
                    {formatPercent(selectedDetail.metrics.clickRate)}
                  </div>
                </div>
                <div className="rounded-md border border-gray-200 p-3">
                  <div className="text-[11px] text-gray-500">購入（{holdoutReport?.windowDays ?? selectedDetail.attribution?.windowDays ?? 7}日）</div>
                  <div className="mt-0.5 text-lg font-semibold text-gray-900">
                    {(holdoutReport?.sendBuyers ?? selectedDetail.attribution?.clickOrders ?? 0).toLocaleString('ja-JP')}件
                  </div>
                  <div className="text-[11px] text-gray-500">
                    {holdoutReport ? '配信した群の購入者' : 'クリック経由（下限）'}
                  </div>
                </div>
                <div className="rounded-md border border-gray-200 p-3">
                  <div className="text-[11px] text-gray-500">売上</div>
                  <div className="mt-0.5 text-lg font-semibold text-gray-900">
                    ¥{(holdoutReport?.incrementalRevenue ?? selectedDetail.attribution?.clickRevenue ?? 0).toLocaleString('ja-JP')}
                  </div>
                  <div className="text-[11px] text-gray-500">
                    {holdoutReport ? '増分（対照群との差）' : 'クリック経由（増分ではない）'}
                  </div>
                </div>
              </div>
              {holdoutReport && holdoutReport.incrementalRevenue != null && holdoutReport.sendCount > 0 && (
                <p className="mt-2 text-xs text-gray-600">
                  配信1,000人あたりの増分売上:{' '}
                  <span className="font-semibold">
                    ¥{Math.round((holdoutReport.incrementalRevenue / holdoutReport.sendCount) * 1000).toLocaleString('ja-JP')}
                  </span>
                </p>
              )}
            </div>
          )}

          {holdoutReport && selectedDetail.sentAt && (
            <div className="border-b border-gray-100 px-5 py-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-900">
                  この配信で増えた分（{holdoutReport.windowDays}日・対照群との差）
                </h3>
                <span className="text-[11px] text-gray-400">
                  配信した群と、意図的に送らなかった群の購入率の比較
                </span>
              </div>

              {holdoutReport.verdict === 'no-holdout' ? (
                <p className="mt-2 text-xs leading-5 text-gray-500">
                  この配信には対照群がありません。増分は測れません。下の「配信からの売上」は帰属（少なくともこれだけ）であり、増分ではありません。
                </p>
              ) : (
                <>
                  <div className="mt-3 grid gap-3 sm:grid-cols-3">
                    <div className="rounded-md bg-gray-50 p-4">
                      <div className="text-xs text-gray-500">増分売上</div>
                      <div className={`mt-1 text-xl font-semibold ${(holdoutReport.incrementalRevenue ?? 0) > 0 ? 'text-green-700' : 'text-gray-900'}`}>
                        {holdoutReport.incrementalRevenue != null
                          ? `¥${holdoutReport.incrementalRevenue.toLocaleString('ja-JP')}`
                          : '—'}
                      </div>
                      <div className="mt-1 text-xs text-gray-500">
                        増分 {holdoutReport.incrementalOrders ?? '—'}件
                        {holdoutReport.aov != null && ` / 平均 ¥${holdoutReport.aov.toLocaleString('ja-JP')}`}
                      </div>
                    </div>
                    <div className="rounded-md bg-gray-50 p-4">
                      <div className="text-xs text-gray-500">配信した群の購入率</div>
                      <div className="mt-1 text-xl font-semibold text-gray-900">
                        {holdoutReport.sendPurchaseRatePct != null ? `${holdoutReport.sendPurchaseRatePct}%` : '—'}
                      </div>
                      <div className="mt-1 text-xs text-gray-500">
                        {holdoutReport.sendBuyers.toLocaleString('ja-JP')}人が購入 / 配信 {holdoutReport.sendCount.toLocaleString('ja-JP')}人
                      </div>
                    </div>
                    <div className="rounded-md bg-gray-50 p-4">
                      <div className="text-xs text-gray-500">送らなかった群の購入率</div>
                      <div className="mt-1 text-xl font-semibold text-gray-900">
                        {holdoutReport.holdoutPurchaseRatePct != null ? `${holdoutReport.holdoutPurchaseRatePct}%` : '—'}
                      </div>
                      <div className="mt-1 text-xs text-gray-500">
                        {holdoutReport.holdoutBuyers.toLocaleString('ja-JP')}人が購入 / 対照群 {holdoutReport.holdoutCount.toLocaleString('ja-JP')}人
                      </div>
                    </div>
                  </div>
                  <p className="mt-2 text-xs text-gray-600">
                    購入率の差 <span className="font-semibold">{holdoutReport.liftPctPoints ?? '—'}pt</span>
                    {holdoutReport.minDetectableLiftPctPoints != null
                      && `（この母数で判定できるのは ${holdoutReport.minDetectableLiftPctPoints}pt 以上の差）`}
                    {holdoutReport.pValue != null && ` / p=${holdoutReport.pValue < 0.001 ? '<0.001' : holdoutReport.pValue.toFixed(3)}`}
                  </p>
                </>
              )}

              {holdoutReport.notes.length > 0 && (
                <ul className="mt-2 space-y-1">
                  {holdoutReport.notes.map((note) => (
                    <li key={note} className="text-[11px] leading-5 text-gray-500">・{note}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {selectedDetail.attribution && (
            <div className="border-b border-gray-100 px-5 py-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-sm font-semibold text-gray-900">
                  この配信からの売上（{selectedDetail.attribution.windowDays}日）
                </h3>
                <span className="text-[11px] text-gray-400">クリックは識別できた分のみ（下限）／対象者の購入はオーガニック込み（上限）</span>
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-3">
                <div className="rounded-md bg-gray-50 p-4">
                  <div className="text-xs text-gray-500">クリック経由（下限）</div>
                  <div className="mt-1 text-xl font-semibold text-gray-900">
                    ¥{Math.round(selectedDetail.attribution.clickRevenue).toLocaleString('ja-JP')}
                  </div>
                  <div className="mt-1 text-xs text-gray-500">
                    {selectedDetail.attribution.clickOrders}件
                    {selectedDetail.attribution.clickAov != null
                      && ` / 平均 ¥${Math.round(selectedDetail.attribution.clickAov).toLocaleString('ja-JP')}`}
                    {selectedDetail.attribution.utmOrders > 0 && (
                      <span className="block text-[11px] text-gray-400">
                        うちURL計測（UTM）{selectedDetail.attribution.utmOrders}件
                      </span>
                    )}
                  </div>
                </div>
                <div className="rounded-md bg-gray-50 p-4">
                  <div className="text-xs text-gray-500">配信対象者の購入（上限）</div>
                  <div className="mt-1 text-xl font-semibold text-gray-900">
                    {selectedDetail.attribution.hasRecipientList
                      ? `¥${Math.round(selectedDetail.attribution.recipientRevenue ?? 0).toLocaleString('ja-JP')}`
                      : '—'}
                  </div>
                  <div className="mt-1 text-xs text-gray-500">
                    {selectedDetail.attribution.hasRecipientList
                      ? `${selectedDetail.attribution.recipientOrders ?? 0}件 / 対象 ${selectedDetail.attribution.recipientCount.toLocaleString('ja-JP')}人`
                      : '全員配信は対象者リストを保存していないため算出しません'}
                  </div>
                </div>
                <div className="rounded-md bg-gray-50 p-4">
                  <div className="text-xs text-gray-500">対象者1人あたりの購入額</div>
                  <div className="mt-1 text-xl font-semibold text-gray-900">
                    {selectedDetail.attribution.revenuePerRecipient != null
                      ? `¥${Math.round(selectedDetail.attribution.revenuePerRecipient).toLocaleString('ja-JP')}`
                      : '—'}
                  </div>
                  <div className="mt-1 text-xs text-gray-500">オーガニックを含むため、配信効果そのものではありません</div>
                </div>
              </div>
              <p className="mt-3 text-[11px] leading-5 text-gray-500">
                配信経由の金額は「少なくともこれだけ」、配信対象者の購入は「多くてもこれだけ」として読んでください。
                2026-11-15以降の配信はリンク先URLに配信ID（UTM）が付くため、注文側からも紐付きます（それ以前はクリック時の識別分のみ）。
                商品原価が未投入のため貢献利益は算出していません。
              </p>
            </div>
          )}

          {selectedDetail.errorSummary && (
            <div className={`border-b px-5 py-3 text-sm ${isDuplicateSkipped(selectedDetail) ? 'border-amber-100 bg-amber-50 text-amber-800' : 'border-red-100 bg-red-50 text-red-700'}`}>
              {isDuplicateSkipped(selectedDetail) ? '送信しなかった理由: ' : '失敗理由: '}{selectedDetail.errorSummary}
            </div>
          )}

          <div className="grid gap-5 p-5 lg:grid-cols-[1.3fr_1fr]">
            <section>
              <h3 className="mb-3 text-sm font-semibold text-gray-900">送信内容</h3>
              {renderMessageContent(selectedDetail)}
            </section>

            <section>
              <h3 className="mb-3 text-sm font-semibold text-gray-900">CTA別クリック</h3>
              <p className="mb-3 text-xs leading-5 text-gray-500">
                LINE上のCTAを押すと計測用URLを経由し、下記の「最終遷移先」へ転送されます。現在の配信はカードごと・CTAごとに別々に集計し、画像の表示取得は含みません。旧配信で計測リンクがCTA位置ごとに分かれていない場合は、推測で分割せず合算値として表示します。「クリック人数」は識別できた同じ人の重複を除いた数、「総タップ」は再タップと未識別タップを含む合計です。
              </p>
              {selectedDetail.trackedLinks.length === 0 ? (
                <div className="rounded-md border border-gray-200 bg-gray-50 p-4 text-sm text-gray-500">
                  計測リンクはありません。
                </div>
              ) : (
                <div className="overflow-hidden rounded-md border border-gray-200">
                  <table className="w-full text-sm">
                    <thead className="bg-canvas text-xs text-subtle">
                      <tr>
                        <th className="px-3 py-2 text-left font-semibold">CTAの場所 / 最終遷移先</th>
                        <th className="px-3 py-2 text-right font-semibold">クリック人数</th>
                        <th className="px-3 py-2 text-right font-semibold">総タップ</th>
                        <th className="px-3 py-2 text-right font-semibold">詳細</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {selectedDetail.trackedLinks.map((link) => (
                        <tr key={link.id}>
                          <td className="max-w-[260px] px-3 py-2">
                            <div className="break-words font-medium text-gray-800">{link.name}</div>
                            <div className="truncate text-xs text-gray-500">最終遷移先: {link.originalUrl}</div>
                            {link.isLegacyAggregate && (
                              <div className="mt-1 text-[11px] leading-4 text-amber-700">
                                旧配信のため、この内訳はカード別に分割できません。
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right text-gray-700">
                            {link.uniqueClickCount.toLocaleString('ja-JP')}
                            {link.unidentifiedClickEvents > 0 && (
                              <div className="text-[11px] text-gray-400">未識別 {link.unidentifiedClickEvents.toLocaleString('ja-JP')}回</div>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right text-gray-700">
                            {link.clickCount.toLocaleString('ja-JP')}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {link.isLegacyAggregate ? (
                              <span className="text-[11px] text-gray-400">合算表示</span>
                            ) : (
                              <Link
                                href={`/tracked-links?linkId=${encodeURIComponent(link.id)}`}
                                className="inline-flex min-h-[36px] items-center rounded-md bg-green-50 px-3 text-xs font-medium text-green-700 hover:bg-green-100"
                              >
                                クリック者を見る
                              </Link>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {!showCreate && !editingBroadcast && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="タイトルで検索"
            className="min-w-[200px] flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
          />
          <select
            value={targetFilter}
            onChange={(e) => setTargetFilter(e.target.value)}
            className="min-h-[40px] rounded-lg border border-gray-300 bg-white px-2 text-sm text-gray-700"
          >
            <option value="">宛先: すべて</option>
            <option value="all">全員</option>
            <option value="tag">タグ</option>
            <option value="segment">セグメント</option>
            <option value="individual">個別指定</option>
          </select>
          <select
            value={range}
            onChange={(e) => setRange(e.target.value)}
            className="min-h-[40px] rounded-lg border border-gray-300 bg-white px-2 text-sm text-gray-700"
          >
            <option value="0">期間: すべて</option>
            <option value="30">直近30日</option>
            <option value="90">直近90日</option>
            <option value="365">直近1年</option>
          </select>
          <button
            type="button"
            onClick={exportCsv}
            className="min-h-[40px] rounded-lg border border-gray-200 bg-white px-3 text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            CSV出力
          </button>
          {listMeta && (
            <span className="text-xs text-gray-500">
              {listMeta.total.toLocaleString('ja-JP')}件中 {broadcasts.length.toLocaleString('ja-JP')}件を表示
            </span>
          )}
        </div>
      )}

      {!showCreate && !editingBroadcast && (
        <div className="mb-4 flex flex-wrap gap-2">
          {broadcastTabs.map((tab) => {
            const selected = activeTab === tab.value
            return (
              <button
                key={tab.value}
                type="button"
                onClick={() => setActiveTab(tab.value)}
                className={`inline-flex min-h-[40px] items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                  selected
                    ? 'border-green-500 bg-green-50 text-green-700'
                    : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300 hover:bg-gray-50'
                }`}
              >
                <span>{tab.label}</span>
                <span className={`rounded-full px-2 py-0.5 text-[11px] ${
                  selected ? 'bg-white text-green-700' : 'bg-gray-100 text-gray-500'
                }`}>
                  {tabCounts[tab.value].toLocaleString('ja-JP')}
                </span>
              </button>
            )
          })}
        </div>
      )}

      {/* Loading */}
      {loading ? (
        <div className="bg-surface rounded-card shadow-card border border-line overflow-hidden">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="px-4 py-4 border-b border-gray-100 flex items-center gap-4 animate-pulse">
              <div className="flex-1 space-y-2">
                <div className="h-3 bg-gray-200 rounded w-48" />
                <div className="h-2 bg-gray-100 rounded w-32" />
              </div>
              <div className="h-5 bg-gray-100 rounded-full w-16" />
              <div className="h-3 bg-gray-100 rounded w-24" />
            </div>
          ))}
        </div>
      ) : displayedBroadcasts.length === 0 && !showCreate ? (
        <div className="bg-surface rounded-card shadow-card border border-line p-12 text-center">
          <p className="text-gray-500">
            {broadcasts.length === 0
              ? '配信がありません。「新規配信」から作成してください。'
              : `${broadcastTabs.find((tab) => tab.value === activeTab)?.label ?? 'この条件'}の配信はありません。`}
          </p>
        </div>
      ) : (
        <div className="bg-surface rounded-card shadow-card border border-line overflow-hidden">
          <div className="overflow-x-auto">
          <table className="w-full min-w-[640px]">
            <thead>
              <tr className="bg-canvas border-b border-line">
                <th className="px-4 py-3 text-left text-xs font-medium text-subtle uppercase tracking-wider">
                  配信タイトル
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-subtle uppercase tracking-wider">
                  ステータス
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-subtle uppercase tracking-wider">
                  配信対象
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-subtle uppercase tracking-wider">
                  予約日時
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-subtle uppercase tracking-wider">
                  送信完了日時
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-subtle uppercase tracking-wider">
                  実績
                </th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {displayedBroadcasts.map((broadcast) => {
                const statusInfo = getStatusInfo(broadcast)
                const isSending = sendingId === broadcast.id
                const isArchiving = archivingId === broadcast.id
                // 予約実行が停止した場合でも、予定時刻を過ぎた未送信配信だけは手動で安全に復旧できる。
                const canSendNow = broadcast.status === 'draft'
                  || (broadcast.status === 'scheduled'
                    && !!broadcast.scheduledAt
                    && new Date(broadcast.scheduledAt).getTime() <= Date.now())

                return (
                  <tr key={broadcast.id} className="hover:bg-gray-50 transition-colors">
                    {/* Title */}
                    <td className="px-4 py-3">
                      <div>
                        <p className="text-sm font-medium text-gray-900">{broadcast.title}</p>
                        <p className="text-xs text-gray-400 mt-0.5">
                          {formatMessageDelivery(broadcast)}
                          {broadcast.isTest ? ' / テスト' : ''}
                          {broadcast.archivedAt ? ' / アーカイブ済み' : ''}
                        </p>
                      </div>
                    </td>

                    {/* Status */}
                    <td className="px-4 py-3">
                      <Badge tone={statusInfo.tone}>
                        {statusInfo.label}
                      </Badge>
                    </td>

                    {/* Target */}
                    <td className="px-4 py-3 text-sm text-gray-600">
                      <div>{getTargetLabel(broadcast)}</div>
                      {(() => {
                        const { count, actual } = getTargetCount(broadcast)
                        if (count === null) return null
                        return (
                          <div className="text-xs text-gray-400 mt-0.5">
                            {actual ? '配信' : '対象 約'}
                            {count.toLocaleString('ja-JP')}名
                          </div>
                        )
                      })()}
                    </td>

                    {/* Scheduled */}
                    <td className="px-4 py-3 text-sm text-gray-500">
                      {formatDatetime(broadcast.scheduledAt)}
                    </td>

                    {/* Sent */}
                    <td className="px-4 py-3 text-sm text-gray-500">
                      {formatDatetime(broadcast.sentAt)}
                    </td>

                    {/* Stats */}
                    <td className="px-4 py-3 text-sm text-gray-500">
                      {broadcast.status === 'sent' ? (
                        <div className="space-y-0.5">
                          <span>
                            {isDuplicateSkipped(broadcast)
                              ? broadcast.errorSummary
                              : broadcast.targetType === 'all' && broadcast.successCount === 0
                                ? (broadcast.totalCount > 0
                                    ? `全員配信（約${broadcast.totalCount.toLocaleString('ja-JP')}人・推定）`
                                    : '全員配信（件数はLINE側集計）')
                                : `成功 ${broadcast.successCount.toLocaleString('ja-JP')} / ${broadcast.totalCount.toLocaleString('ja-JP')} 件`}
                          </span>
                          {(broadcast.failedCount ?? 0) > 0 && (
                            <>
                              <span className="block text-xs font-medium text-red-600">
                                ⚠ 失敗 {broadcast.failedCount.toLocaleString('ja-JP')} 件
                              </span>
                              {broadcast.errorSummary && (
                                <button
                                  type="button"
                                  onClick={() => setExpandedErrorId(expandedErrorId === broadcast.id ? null : broadcast.id)}
                                  className={`block max-w-[280px] text-left text-[11px] text-red-500 underline underline-offset-2 hover:text-red-700 ${expandedErrorId === broadcast.id ? '' : 'truncate'}`}
                                >
                                  {broadcast.errorSummary}
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      ) : (
                        '-'
                      )}
                    </td>

                    {/* Actions */}
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={() => handleDuplicate(broadcast)}
                          className="px-3 py-1 min-h-[44px] text-xs font-medium text-gray-700 bg-white border border-gray-200 hover:bg-gray-50 rounded-md transition-colors"
                        >
                          複製
                        </button>
                        {broadcast.status === 'draft' && (
                          <button
                            onClick={() => { setEditingBroadcast(broadcast); setShowCreate(false) }}
                            className="px-3 py-1 min-h-[44px] text-xs font-medium text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-md transition-colors"
                          >
                            編集
                          </button>
                        )}
                        <button
                          onClick={() => handleOpenDetail(broadcast.id)}
                          disabled={detailLoadingId === broadcast.id}
                          className="px-3 py-1 min-h-[44px] text-xs font-medium text-gray-700 bg-white border border-gray-200 hover:bg-gray-50 rounded-md disabled:opacity-50 transition-colors"
                        >
                          {detailLoadingId === broadcast.id ? '読込中...' : '詳細'}
                        </button>
                        {canSendNow && (
                          <button
                            onClick={() => handleSend(broadcast.id)}
                            disabled={isSending}
                            className="px-3 py-1 min-h-[44px] text-xs font-medium text-white rounded-md disabled:opacity-50 transition-opacity"
                            style={{ backgroundColor: 'var(--color-brand-500)' }}
                          >
                            {isSending ? '送信中...' : '今すぐ送信'}
                          </button>
                        )}
                        {broadcast.status === 'sent'
                          && broadcast.successCount === 0
                          && (broadcast.failedCount ?? 0) > 0 && (
                          <button
                            onClick={() => handleReset(broadcast.id)}
                            className="px-3 py-1 min-h-[44px] text-xs font-medium text-orange-600 hover:text-orange-800 bg-orange-50 hover:bg-orange-100 rounded-md transition-colors"
                          >
                            下書きに戻す
                          </button>
                        )}
                        {broadcast.status === 'sending' && (
                          <button
                            onClick={() => handleReset(broadcast.id)}
                            className="px-3 py-1 min-h-[44px] text-xs font-medium text-orange-600 hover:text-orange-800 bg-orange-50 hover:bg-orange-100 rounded-md transition-colors"
                          >
                            ドラフトに戻す
                          </button>
                        )}
                        {broadcast.archivedAt ? (
                          <button
                            onClick={() => handleUnarchive(broadcast.id)}
                            disabled={isArchiving}
                            className="px-3 py-1 min-h-[44px] text-xs font-medium text-gray-700 bg-white border border-gray-200 hover:bg-gray-50 rounded-md disabled:opacity-50 transition-colors"
                          >
                            {isArchiving ? '処理中...' : '戻す'}
                          </button>
                        ) : broadcast.status === 'sent' && (
                          <button
                            onClick={() => handleArchive(broadcast.id)}
                            disabled={isArchiving}
                            className="px-3 py-1 min-h-[44px] text-xs font-medium text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-md disabled:opacity-50 transition-colors"
                          >
                            {isArchiving ? '処理中...' : 'アーカイブ'}
                          </button>
                        )}
                        {(broadcast.status === 'draft' || broadcast.status === 'scheduled' || broadcast.status === 'sending') && (
                          <button
                            onClick={() => handleDelete(broadcast.id)}
                            className="px-3 py-1 min-h-[44px] text-xs font-medium text-red-500 hover:text-red-700 bg-red-50 hover:bg-red-100 rounded-md transition-colors"
                          >
                            削除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          </div>
        </div>
      )}

      <CcPromptButton prompts={ccPrompts} />

      <ConfirmDialog
        open={pendingAction !== null}
        title={
          pendingAction?.kind === 'delete' ? 'この配信を削除しますか？'
          : pendingAction?.kind === 'reset' ? 'この配信を下書きに戻しますか？'
          : 'この配信を送信しますか？'
        }
        message={
          pendingAction?.kind === 'delete' ? '削除した配信は元に戻せません。'
          : pendingAction?.kind === 'reset' ? '再送信・編集ができるようになります。すでに送信された分は取り消されません。'
          : '送信すると取り消せません。対象者と本文を確認してください。'
        }
        confirmLabel={
          pendingAction?.kind === 'delete' ? '削除する'
          : pendingAction?.kind === 'reset' ? '下書きに戻す'
          : '送信する'
        }
        variant={pendingAction?.kind === 'delete' ? 'danger' : pendingAction?.kind === 'reset' ? 'warning' : 'primary'}
        onConfirm={runPendingAction}
        onCancel={() => setPendingAction(null)}
      />
    </div>
  )
}

export default function BroadcastsPage() {
  return (
    <Suspense fallback={<div className="p-8 text-gray-400 text-sm">読み込み中...</div>}>
      <BroadcastsPageInner />
    </Suspense>
  )
}

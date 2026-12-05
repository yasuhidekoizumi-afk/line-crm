'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import type { Tag } from '@line-crm/shared'
import { api, type ApiBroadcast, type FriendWithTags } from '@/lib/api'
import { fermentApi, type Segment } from '@/lib/ferment-api'
import MessageBlocksEditor, {
  type Block,
  blocksToPayload,
  payloadToBlocks,
  notificationTextNeedsEditing,
} from '@/components/messages/message-blocks-editor'
import MessageBlocksPreview from '@/components/messages/message-blocks-preview'
import { useAccount } from '@/contexts/account-context'
import { confirmDialog } from '@/components/ui/confirm-provider'

interface BroadcastFormProps {
  tags: Tag[]
  onSuccess: () => void
  onCancel: () => void
  initialDraft?: (Partial<FormState> & { altText?: string | null }) | null
  segments?: Segment[]
  editId?: string | null
}

type SendMode = 'draft' | 'now' | 'scheduled'

interface FormState {
  title: string
  // 互換のため messageType/messageContent も保持（initialDraft 受け取り用）
  // 編集状態は blocks（複数メッセージ）に統一する
  messageType: ApiBroadcast['messageType']
  messageContent: string
  blocks: Block[]
  targetType: ApiBroadcast['targetType']
  targetTagId: string
  targetSegmentId: string
  targetFriendIds: string[]
  scheduledAt: string
  sendMode: SendMode
  isTest: boolean
  /** 計測用の対照群（%）。0 なら全員配信 */
  holdoutPct: number
}

export default function BroadcastForm({ tags, onSuccess, onCancel, initialDraft, segments = [], editId }: BroadcastFormProps) {
  const { selectedAccountId } = useAccount()
  const initialBlocks: Block[] = (() => {
    // 編集開始時：既存の messageType/messageContent を blocks に展開
    const t = initialDraft?.messageType ?? 'text'
    const c = initialDraft?.messageContent ?? ''
    if (!c.trim()) return [{ id: 'b_init', type: 'text', text: '' } as Block]
    const blocks = payloadToBlocks(t, c, initialDraft?.altText ?? null)
    return blocks.length > 0 ? blocks : [{ id: 'b_init', type: 'text', text: '' } as Block]
  })()

  const [form, setForm] = useState<FormState>({
    title: initialDraft?.title ?? '',
    messageType: initialDraft?.messageType ?? 'text',
    messageContent: initialDraft?.messageContent ?? '',
    blocks: initialBlocks,
    targetType: initialDraft?.targetType ?? 'all',
    targetTagId: initialDraft?.targetTagId ?? '',
    targetSegmentId: initialDraft?.targetSegmentId ?? '',
    targetFriendIds: (initialDraft as FormState | undefined)?.targetFriendIds ?? [],
    scheduledAt: initialDraft?.scheduledAt ?? '',
    sendMode: 'draft',
    isTest: initialDraft?.isTest ?? false,
    holdoutPct: initialDraft?.holdoutPct ?? 0,
  })
  const [saving, setSaving] = useState(false)
  // AIで下書き（伝えたいこと → 件名と本文）
  const [aiPurpose, setAiPurpose] = useState('')
  const [aiDrafting, setAiDrafting] = useState(false)
  const [aiWarnings, setAiWarnings] = useState<string[]>([])
  const [error, setError] = useState('')
  const [targetCount, setTargetCount] = useState<number | null>(null)
  const [targetCountLoading, setTargetCountLoading] = useState(false)
  const [targetCountError, setTargetCountError] = useState('')
  const selectedSegment = form.targetType === 'segment'
    ? segments.find((seg) => seg.segment_id === form.targetSegmentId)
    : null

  // 個別指定: 友だち検索
  const [friendSearchTag, setFriendSearchTag] = useState('')
  const [friendSearchInput, setFriendSearchInput] = useState('')
  const [friendSearchQuery, setFriendSearchQuery] = useState('')
  const [friendCandidates, setFriendCandidates] = useState<FriendWithTags[]>([])
  const [friendLoading, setFriendLoading] = useState(false)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // テスト送信（1名）: 本番の宛先には送らず、本文を実機で確認する
  const [testSearchInput, setTestSearchInput] = useState('')
  const [testSearchQuery, setTestSearchQuery] = useState('')
  const [testCandidates, setTestCandidates] = useState<FriendWithTags[]>([])
  const [testSearchLoading, setTestSearchLoading] = useState(false)
  const [testSendingTo, setTestSendingTo] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)

  useEffect(() => {
    const timer = setTimeout(() => setTestSearchQuery(testSearchInput.trim()), 300)
    return () => clearTimeout(timer)
  }, [testSearchInput])

  useEffect(() => {
    if (!testSearchQuery) { setTestCandidates([]); return }
    let cancelled = false
    setTestSearchLoading(true)
    ;(async () => {
      try {
        const params: Record<string, string> = { offset: '0', limit: '5', search: testSearchQuery }
        if (selectedAccountId) params.accountId = selectedAccountId
        const res = await api.friends.list(params)
        if (!cancelled && res.success) setTestCandidates(res.data.items)
      } catch { /* ignore */ } finally {
        if (!cancelled) setTestSearchLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [testSearchQuery, selectedAccountId])

  const handleTestSend = async (friend: FriendWithTags) => {
    const payload = blocksToPayload(form.blocks)
    if (!payload.messageContent.trim()) {
      setTestResult({ ok: false, message: '本文が空です。メッセージを入力してください。' })
      return
    }
    setTestSendingTo(friend.id)
    setTestResult(null)
    try {
      const res = await api.broadcasts.testSend({
        friendId: friend.id,
        messageType: payload.messageType as ApiBroadcast['messageType'],
        messageContent: payload.messageContent,
        altText: payload.altText ?? undefined,
        lineAccountId: selectedAccountId || undefined,
      })
      setTestResult(res.success
        ? { ok: true, message: `${res.data.displayName || friend.displayName || friend.lineUserId} さんに ${res.data.messageCount}通 送信しました` }
        : { ok: false, message: res.error })
    } catch {
      setTestResult({ ok: false, message: 'テスト送信に失敗しました' })
    } finally {
      setTestSendingTo(null)
    }
  }

  const loadFriendCandidates = useCallback(async () => {
    setFriendLoading(true)
    try {
      const params: Record<string, string> = { offset: '0', limit: '50' }
      if (friendSearchTag) params.tagId = friendSearchTag
      if (selectedAccountId) params.accountId = selectedAccountId
      if (friendSearchQuery.trim()) params.search = friendSearchQuery.trim()
      const res = await api.friends.list(params)
      if (res.success) setFriendCandidates(res.data.items)
    } catch { /* ignore */ } finally {
      setFriendLoading(false)
    }
  }, [friendSearchTag, friendSearchQuery, selectedAccountId])

  useEffect(() => {
    if (form.targetType !== 'individual') return
    loadFriendCandidates()
  }, [form.targetType, loadFriendCandidates])

  useEffect(() => {
    if (form.targetType === 'individual') {
      setTargetCount(form.targetFriendIds.length)
      setTargetCountLoading(false)
      setTargetCountError('')
      return
    }

    if (form.targetType === 'tag' && !form.targetTagId) {
      setTargetCount(null)
      setTargetCountLoading(false)
      setTargetCountError('')
      return
    }

    if (form.targetType === 'segment' && !form.targetSegmentId) {
      setTargetCount(null)
      setTargetCountLoading(false)
      setTargetCountError('')
      return
    }

    let cancelled = false
    setTargetCountLoading(true)
    setTargetCountError('')
    ;(async () => {
      try {
        const res = await api.broadcasts.targetCount({
          targetType: form.targetType,
          targetTagId: form.targetType === 'tag' ? form.targetTagId : null,
          targetSegmentId: form.targetType === 'segment' ? form.targetSegmentId : null,
          lineAccountId: selectedAccountId || null,
          targetFriendIds: form.targetType === 'individual' ? form.targetFriendIds : null,
        })
        if (cancelled) return
        if (res.success) {
          setTargetCount(res.data.count)
        } else {
          setTargetCount(null)
          setTargetCountError(res.error || '対象人数を取得できませんでした')
        }
      } catch {
        if (!cancelled) {
          setTargetCount(null)
          setTargetCountError('対象人数を取得できませんでした')
        }
      } finally {
        if (!cancelled) setTargetCountLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [form.targetType, form.targetTagId, form.targetSegmentId, form.targetFriendIds.length, selectedAccountId])

  const notificationIncomplete = form.blocks.some(notificationTextNeedsEditing)

  const handleSave = async () => {
    if (form.sendMode !== 'draft' && notificationIncomplete) {
      setError('通知・トーク一覧に表示される文言を編集してください。編集するまで送信・予約できません。')
      return
    }
    if (!form.title.trim()) { setError('配信タイトルを入力してください'); return }
    // 複数メッセージ：1件以上＋各ブロックの中身検証
    if (form.blocks.length === 0) { setError('メッセージブロックを1件以上追加してください'); return }
    if (form.blocks.length > 5) { setError('1配信あたりのメッセージは最大5件です'); return }
    for (let i = 0; i < form.blocks.length; i++) {
      const b = form.blocks[i]
      const n = `#${i + 1}`
      if (b.type === 'text' && !b.text.trim()) { setError(`${n} テキストを入力してください`); return }
      if (b.type === 'image' && !b.originalContentUrl.trim()) { setError(`${n} 画像URLを入力してください`); return }
      if (b.type === 'flex') {
        if (!b.contents.trim()) { setError(`${n} Flexの内容を入力してください`); return }
        try { JSON.parse(b.contents) } catch { setError(`${n} FlexメッセージのJSONが無効です`); return }
      }
    }
    if (form.targetType === 'individual' && form.targetFriendIds.length === 0) {
      setError('送信先の友だちを1人以上選択してください')
      return
    }
    if (form.targetType === 'tag' && !form.targetTagId) {
      setError('配信対象のタグを選択してください')
      return
    }
    if (form.targetType === 'segment' && !form.targetSegmentId) {
      setError('配信対象のセグメントを選択してください')
      return
    }
    if (form.sendMode === 'scheduled' && !form.scheduledAt) {
      setError('予約配信の場合は配信日時を指定してください')
      return
    }

    // 送信前チェック（宛先0名・文字数・リンク切れ・薬機/景表の表現）。下書き保存では走らせない。
    if (form.sendMode !== 'draft') {
      const checkPayload = blocksToPayload(form.blocks)
      try {
        const check = await api.broadcasts.validate({
          messageType: checkPayload.messageType as ApiBroadcast['messageType'],
          messageContent: checkPayload.messageContent,
          altText: checkPayload.altText ?? null,
          targetType: form.targetType,
          targetTagId: form.targetType === 'tag' ? form.targetTagId : null,
          targetSegmentId: form.targetType === 'segment' ? form.targetSegmentId : null,
          targetFriendIds: form.targetType === 'individual' ? form.targetFriendIds : null,
          lineAccountId: selectedAccountId || null,
        })
        if (check.success) {
          if (check.data.blocks.length > 0) {
            setError(check.data.blocks.map((b) => b.message).join(' / '))
            return
          }
          if (check.data.warnings.length > 0) {
            const proceed = await confirmDialog({
              title: '送信前の確認',
              message: `${form.sendMode === 'now' ? '送信' : '予約'}前に確認してください。`,
              detail: check.data.warnings.map((w) => `・${w.message}`).join('\n'),
              variant: 'warning',
              confirmLabel: '確認して進む',
            })
            if (!proceed) return
          }
        }
      } catch {
        // チェックAPIに届かない場合でも送信は止めない（既存の送信フローを壊さない）
      }
    }

    if (
      form.sendMode !== 'draft'
      && form.blocks.length > 1
      && !(await confirmDialog({
        message: `この配信は、LINE上で${form.blocks.length}通に分かれて届きます。\nこの内容で${form.sendMode === 'now' ? '今すぐ送信' : '予約'}しますか？`,
        variant: 'primary',
        confirmLabel: form.sendMode === 'now' ? '今すぐ送信' : '予約する',
      }))
    ) {
      return
    }

    setSaving(true)
    setError('')
    try {
      // blocks → 保存形式（単一なら従来形式、複数なら 'multi'）
      const msg = blocksToPayload(form.blocks)
      const payload = {
        title: form.title,
        messageType: msg.messageType,
        messageContent: msg.messageContent,
        altText: msg.altText ?? null,
        targetType: form.targetType,
        targetTagId: form.targetType === 'tag' ? form.targetTagId || null : null,
        targetSegmentId: form.targetType === 'segment' ? form.targetSegmentId || null : null,
        targetFriendIds: form.targetType === 'individual' ? form.targetFriendIds : null,
        scheduledAt: form.sendMode === 'scheduled' && form.scheduledAt
          ? form.scheduledAt + ':00.000+09:00'
          : null,
        isTest: form.isTest,
        // 全員配信はLINE一括配信で宛先を選べないため、対照群は指定できない
        holdoutPct: form.targetType === 'all' ? 0 : form.holdoutPct,
      }
      const res = editId
        ? await api.broadcasts.update(editId, payload)
        : await api.broadcasts.create({
            ...payload,
            lineAccountId: selectedAccountId || null,
          })
      if (res.success) {
        // 「今すぐ送信」は新規・編集どちらの場合も、作成/更新後に送信APIを呼ぶ。
        // 旧実装は editId があるときだけ send していたため、新規作成＋今すぐ送信が
        // 下書き保存されるだけで実際に送信されない不具合があった。
        if (form.sendMode === 'now') {
          const sendId = editId ?? res.data?.id
          if (sendId) await api.broadcasts.send(sendId)
        }
        onSuccess()
      } else {
        setError(res.error)
      }
    } catch {
      setError(editId ? '更新に失敗しました' : '作成に失敗しました')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="bg-surface rounded-card shadow-card border border-line p-6 mb-6">
      <h2 className="text-sm font-semibold text-gray-800 mb-5">{editId ? '配信を編集' : '新規配信を作成'}</h2>

      {/* プレビュー枠を右に並べる関係で、メッセージ編集部だけは広めに。他のフィールドは max-w-lg。 */}
      <div className="space-y-4 max-w-5xl">
        {/* Title */}
        <div className="max-w-lg">
          <label className="block text-xs font-medium text-gray-600 mb-1">
            配信タイトル <span className="text-red-500">*</span>
          </label>
          <input
            type="text"
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
            placeholder="例: 3月のキャンペーン告知"
            value={form.title}
            onChange={(e) => setForm({ ...form, title: e.target.value })}
          />
          <div className="mt-2 rounded-lg border border-gray-200 bg-gray-50 p-2">
            <div className="flex gap-2">
              <input
                type="text"
                className="w-full rounded-md border border-gray-300 px-2 py-1.5 text-xs"
                placeholder="伝えたいこと（例: 新商品の甘酒を案内したい）"
                value={aiPurpose}
                onChange={(e) => setAiPurpose(e.target.value)}
              />
              <button
                type="button"
                disabled={aiDrafting || !aiPurpose.trim()}
                onClick={async () => {
                  setAiDrafting(true)
                  setAiWarnings([])
                  try {
                    const res = await api.broadcasts.aiCopy({ purpose: aiPurpose })
                    if (res.success) {
                      const draft = res.data
                      const firstTextIndex = form.blocks.findIndex((b) => b.type === 'text')
                      const blocks = [...form.blocks]
                      if (firstTextIndex >= 0) {
                        blocks[firstTextIndex] = { ...(blocks[firstTextIndex] as { id: string; type: 'text'; text: string }), text: draft.body }
                      } else {
                        blocks.push({ id: `b_ai_${Date.now()}`, type: 'text', text: draft.body })
                      }
                      setForm({
                        ...form,
                        title: form.title || draft.title,
                        blocks,
                      })
                      setAiWarnings(draft.warnings)
                    } else {
                      setError(res.error)
                    }
                  } catch {
                    setError('AI下書きの生成に失敗しました')
                  } finally {
                    setAiDrafting(false)
                  }
                }}
                className="shrink-0 rounded-md bg-gray-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
              >
                {aiDrafting ? '生成中…' : 'AIで下書き'}
              </button>
            </div>
            {aiWarnings.length > 0 && (
              <p className="mt-1 text-[11px] text-amber-700">
                表現の確認: {aiWarnings.join(' / ')}（送信前に直してください）
              </p>
            )}
            <p className="mt-1 text-[11px] text-gray-500">
              下書きは本文欄に入ります。そのまま送信せず、事実と数字を確認してください。
            </p>
          </div>
          <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-gray-300 text-green-600 focus:ring-green-500"
              checked={form.isTest}
              onChange={(e) => setForm({ ...form, isTest: e.target.checked })}
            />
            テスト配信
          </label>
          <p className="mt-1 text-[11px] leading-5 text-gray-500">
            テスト配信は同日重複除外の対象外にします。送信先の人数集計は通常配信と同じです。
          </p>
          <label className="mt-3 flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-gray-300 text-green-600 focus:ring-green-500"
              checked={form.holdoutPct > 0}
              disabled={form.targetType === 'all'}
              onChange={(e) => setForm({ ...form, holdoutPct: e.target.checked ? 10 : 0 })}
            />
            計測用の対照群を残す
          </label>
          {form.holdoutPct > 0 && form.targetType !== 'all' && (
            <div className="mt-2 flex items-center gap-2 text-xs text-gray-600">
              <label htmlFor="holdout-pct">外し率</label>
              <select
                id="holdout-pct"
                className="rounded-md border border-gray-300 px-2 py-1 text-xs"
                value={form.holdoutPct}
                onChange={(e) => setForm({ ...form, holdoutPct: Number(e.target.value) })}
              >
                <option value={5}>5%（よほどの大差しか見えない）</option>
                <option value={10}>10%（推奨）</option>
                <option value={20}>20%（小さな差も見たい）</option>
              </select>
            </div>
          )}
          <p className="mt-1 text-[11px] leading-5 text-gray-500">
            {form.targetType === 'all'
              ? '全員配信では対照群を作れません（LINEの一括配信は宛先を選べません）。セグメント配信かタグ配信を選んでください。'
              : form.holdoutPct > 0
                ? `対象の${form.holdoutPct}%には送らず、配信した群との購入率の差で増分を測ります。失うのは増分の${form.holdoutPct}%分だけですが、1本では小さな差は判定できません（同じ型の配信を4〜8本ためて合算する前提で使ってください）。`
                : '送らずに残す人はいません（全員に配信）。ポイント失効案内・注文/配送など、届かないと困る通知はこのままで構いません。'}
          </p>
        </div>

        {/* メッセージ（複数ブロック）＋プレビュー。広い画面では左右2カラムで並び、
            狭い画面では縦に並ぶ。 */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-2">
            メッセージ <span className="text-red-500">*</span>
            <span className="text-xs text-gray-400 ml-2">テキスト・画像・Flexを縦に追加できます（最大5件）</span>
          </label>
          <div className={`mb-3 rounded-md border px-3 py-2 text-sm ${
            form.blocks.length > 1
              ? 'border-amber-300 bg-amber-50 font-semibold text-amber-900'
              : 'border-gray-200 bg-gray-50 text-gray-700'
          }`}>
            LINE上では {form.blocks.length} 通として届きます
            {form.blocks.length > 1 && (
              <span className="ml-2 text-xs font-normal">（本文・画像・カードは別々の吹き出しです）</span>
            )}
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4">
            <MessageBlocksEditor
              value={form.blocks}
              onChange={(blocks) => setForm({ ...form, blocks })}
            />
            <div className="lg:sticky lg:top-4 lg:self-start">
              <MessageBlocksPreview blocks={form.blocks} />
            </div>
          </div>
        </div>

        {/* テスト送信（1名）: 本番の宛先を変えずに本文だけ実機で確認する */}
        <div className="max-w-lg rounded-lg border border-dashed border-gray-300 p-4">
          <div className="text-xs font-medium text-gray-700">テスト送信（1名に送る）</div>
          <p className="mt-1 text-[11px] leading-5 text-gray-500">
            本番の宛先には送りません。保存前の本文を、選んだ1名のLINEに届けて確認できます。
            計測リンクは付かないため、クリック数や配信実績には反映されません。
          </p>
          <input
            type="text"
            value={testSearchInput}
            onChange={(e) => { setTestSearchInput(e.target.value); setTestResult(null) }}
            placeholder="名前・メールで検索（例: 小泉）"
            className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
          />
          {testSearchLoading && <p className="mt-2 text-[11px] text-gray-400">検索中...</p>}
          {testCandidates.length > 0 && (
            <div className="mt-2 overflow-hidden rounded-md border border-gray-200">
              {testCandidates.map((f) => (
                <div key={f.id} className="flex items-center justify-between gap-2 border-b border-gray-100 px-3 py-2 last:border-0">
                  <span className="min-w-0 truncate text-xs text-gray-800">
                    {f.displayName || f.lineUserId}
                    {!f.isFollowing && <span className="ml-1 text-[10px] text-gray-400">（ブロック済）</span>}
                  </span>
                  <button
                    type="button"
                    disabled={!f.isFollowing || testSendingTo === f.id}
                    onClick={() => handleTestSend(f)}
                    className="shrink-0 rounded-md border border-green-200 bg-green-50 px-2.5 py-1 text-[11px] font-medium text-green-700 hover:bg-green-100 disabled:opacity-40"
                  >
                    {testSendingTo === f.id ? '送信中...' : 'この人に送る'}
                  </button>
                </div>
              ))}
            </div>
          )}
          {testResult && (
            <p className={`mt-2 text-[11px] ${testResult.ok ? 'text-green-700' : 'text-red-600'}`}>{testResult.message}</p>
          )}
        </div>

        {/* Target */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-2">配信対象</label>
          <div className="flex flex-wrap gap-2 mb-2">
            <button
              type="button"
              onClick={() => setForm({ ...form, targetType: 'all', targetTagId: '' })}
              className={`px-3 py-1.5 min-h-[44px] text-xs font-medium rounded-md border transition-colors ${
                form.targetType === 'all'
                  ? 'border-green-500 text-green-700 bg-green-50'
                  : 'border-gray-300 text-gray-600 bg-white hover:border-gray-400'
              }`}
            >
              全員
            </button>
            <button
              type="button"
              onClick={() => setForm({ ...form, targetType: 'tag' })}
              className={`px-3 py-1.5 min-h-[44px] text-xs font-medium rounded-md border transition-colors ${
                form.targetType === 'tag'
                  ? 'border-green-500 text-green-700 bg-green-50'
                  : 'border-gray-300 text-gray-600 bg-white hover:border-gray-400'
              }`}
            >
              タグで絞り込み
            </button>
            <button
              type="button"
              onClick={() => setForm({ ...form, targetType: 'segment', targetSegmentId: '' })}
              className={`px-3 py-1.5 min-h-[44px] text-xs font-medium rounded-md border transition-colors ${
                form.targetType === 'segment'
                  ? 'border-purple-500 text-purple-700 bg-purple-50'
                  : 'border-gray-300 text-gray-600 bg-white hover:border-gray-400'
              }`}
            >
              🎯 セグメントで絞り込み
            </button>
            <button
              type="button"
              onClick={() => setForm({ ...form, targetType: 'individual', targetTagId: '', targetFriendIds: [] })}
              className={`px-3 py-1.5 min-h-[44px] text-xs font-medium rounded-md border transition-colors ${
                form.targetType === 'individual'
                  ? 'border-blue-500 text-blue-700 bg-blue-50'
                  : 'border-gray-300 text-gray-600 bg-white hover:border-gray-400'
              }`}
            >
              個別指定
            </button>
          </div>
          {form.targetType === 'tag' && (
            <select
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-green-500 bg-white"
              value={form.targetTagId}
              onChange={(e) => setForm({ ...form, targetTagId: e.target.value })}
            >
              <option value="">タグを選択...</option>
              {tags.map((tag) => (
                <option key={tag.id} value={tag.id}>{tag.name}</option>
              ))}
            </select>
          )}
          {form.targetType === 'segment' && (
            <select
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500 bg-white"
              value={form.targetSegmentId}
              onChange={(e) => setForm({ ...form, targetSegmentId: e.target.value })}
            >
              <option value="">セグメントを選択...</option>
              {segments.map((seg) => (
                <option key={seg.segment_id} value={seg.segment_id}>
                  {seg.name}（{seg.customer_count.toLocaleString()}人）
                </option>
              ))}
            </select>
          )}
          {form.targetType === 'individual' && (
            <div className="space-y-2">
              {/* 選択済み表示 */}
              {form.targetFriendIds.length > 0 && (
                <p className="text-xs text-blue-700 font-medium">
                  {form.targetFriendIds.length} 人を選択中
                </p>
              )}
              {/* タグフィルター + 検索 */}
              <div className="flex gap-2">
                <select
                  className="text-xs border border-gray-300 rounded-lg px-2 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 flex-1"
                  value={friendSearchTag}
                  onChange={(e) => setFriendSearchTag(e.target.value)}
                >
                  <option value="">タグで絞り込み（任意）</option>
                  {tags.map((tag) => (
                    <option key={tag.id} value={tag.id}>{tag.name}</option>
                  ))}
                </select>
                <input
                  type="search"
                  placeholder="名前で検索"
                  value={friendSearchInput}
                  onChange={(e) => {
                    setFriendSearchInput(e.target.value)
                    if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
                    searchTimerRef.current = setTimeout(() => setFriendSearchQuery(e.target.value), 400)
                  }}
                  className="text-xs border border-gray-300 rounded-lg px-2 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 flex-1"
                />
              </div>
              {/* 候補リスト */}
              <div className="border border-gray-200 rounded-lg overflow-y-auto max-h-48 bg-white">
                {friendLoading ? (
                  <p className="text-xs text-gray-400 p-3">読み込み中...</p>
                ) : friendCandidates.length === 0 ? (
                  <p className="text-xs text-gray-400 p-3">該当する友だちがいません</p>
                ) : (
                  friendCandidates.map((f) => {
                    const checked = form.targetFriendIds.includes(f.id)
                    return (
                      <label
                        key={f.id}
                        className={`flex items-center gap-2 px-3 py-2 text-xs cursor-pointer hover:bg-gray-50 border-b border-gray-100 last:border-0 ${checked ? 'bg-blue-50' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const ids = checked
                              ? form.targetFriendIds.filter((id) => id !== f.id)
                              : [...form.targetFriendIds, f.id]
                            setForm({ ...form, targetFriendIds: ids })
                          }}
                          className="accent-blue-500"
                        />
                        <span className="font-medium text-gray-800">{f.displayName || f.lineUserId}</span>
                        {!f.isFollowing && <span className="text-gray-400 text-[10px]">（ブロック済）</span>}
                      </label>
                    )
                  })
                )}
              </div>
              {friendCandidates.length >= 50 && (
                <p className="text-[11px] text-gray-400">表示は最大50件。絞り込みで対象を絞ってください。</p>
              )}
            </div>
          )}
          <div className="mt-3 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3">
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <div className="flex items-baseline gap-x-2">
                <span className="text-xs font-medium text-gray-500">配信予定人数</span>
                {targetCountLoading ? (
                  <span className="text-sm font-semibold text-gray-400">計算中...</span>
                ) : targetCount === null ? (
                  <span className="text-sm font-semibold text-gray-400">対象を選択してください</span>
                ) : (
                  <span className="text-lg font-bold tabular-nums text-gray-900">
                    {targetCount.toLocaleString('ja-JP')} 名
                  </span>
                )}
              </div>
              {selectedSegment && (
                <div className="flex items-baseline gap-x-2">
                  <span className="text-xs font-medium text-gray-500">セグメント人数</span>
                  <span className="text-sm font-semibold tabular-nums text-gray-700">
                    {selectedSegment.customer_count.toLocaleString('ja-JP')} 名
                  </span>
                </div>
              )}
            </div>
            {selectedSegment?.audience_breakdown && (
              <div className="mt-3 grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-2">
                <div className="rounded-md bg-white px-2 py-1.5">
                  <div className="text-gray-500">購入者数</div>
                  <div className="mt-0.5 font-semibold text-gray-900 tabular-nums">
                    {selectedSegment.audience_breakdown.segmentMembers.toLocaleString('ja-JP')} 人
                  </div>
                </div>
                <div className="rounded-md bg-white px-2 py-1.5">
                  <div className="text-gray-500">LINE連携済み・配信可能</div>
                  <div className="mt-0.5 font-semibold text-gray-900 tabular-nums">
                    {selectedSegment.audience_breakdown.sendableLineUsers === null ? (
                      <span className="text-gray-400">—</span>
                    ) : (
                      <>{selectedSegment.audience_breakdown.sendableLineUsers.toLocaleString('ja-JP')} 人</>
                    )}
                  </div>
                </div>
              </div>
            )}
            <p className="mt-1 text-[11px] leading-relaxed text-gray-500">
              {form.targetType === 'all' && '現在フォロー中の友だち数です。'}
              {form.targetType === 'tag' && '選択したタグが付いた、現在フォロー中の友だち数です。'}
              {form.targetType === 'segment' && '配信予定人数は、選択したセグメントの中で、LINE連携済み・配信可能な人だけを数えた人数です。'}
              {form.targetType === 'individual' && '個別指定で選択中の友だち数です。'}
              {selectedSegment?.audience_breakdown && (
                <>
                  ここでは専門用語を気にしなくて大丈夫です。配信できるかどうかは自動で判定しています。
                  購入者数と配信可能数が違うのは、LINE未連携の人や仮IDのままの人がいるためです。
                </>
              )}
              {selectedAccountId ? ' 選択中のLINEアカウントで絞り込んでいます。' : ''}
            </p>
            {targetCountError && (
              <p className="mt-1 text-[11px] text-red-600">{targetCountError}</p>
            )}
          </div>
        </div>

        {/* Schedule */}
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-2">配信タイミング</label>
          <div className="flex flex-wrap gap-2 mb-2">
            {([
              { mode: 'draft', label: '下書き保存' },
              { mode: 'now',   label: '今すぐ送信' },
              { mode: 'scheduled', label: '予約配信' },
            ] as { mode: SendMode; label: string }[]).map(({ mode, label }) => (
              <button
                key={mode}
                disabled={mode !== 'draft' && notificationIncomplete}
                title={mode !== 'draft' && notificationIncomplete ? '通知・トーク一覧に表示される文言を編集してください' : undefined}
                type="button"
                onClick={() => setForm({ ...form, sendMode: mode, scheduledAt: mode !== 'scheduled' ? '' : form.scheduledAt })}
                className={`px-3 py-1.5 min-h-[44px] text-xs font-medium rounded-md border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                  form.sendMode === mode
                    ? 'border-green-500 text-green-700 bg-green-50'
                    : 'border-gray-300 text-gray-600 bg-white hover:border-gray-400'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {form.sendMode === 'scheduled' && (
            <input
              type="datetime-local"
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
              value={form.scheduledAt}
              onChange={(e) => setForm({ ...form, scheduledAt: e.target.value })}
            />
          )}
        </div>

        {/* Error */}
        {error && <p className="text-xs text-red-600">{error}</p>}

        {/* Actions */}
        <div className="flex gap-2 pt-1">
          <button
            onClick={handleSave}
            disabled={saving || (form.sendMode !== 'draft' && notificationIncomplete)}
            className="px-4 py-2 min-h-[44px] text-sm font-medium text-white rounded-lg disabled:opacity-50 transition-opacity"
            style={{ backgroundColor: 'var(--color-brand-500)' }}
          >
            {saving ? '処理中...' : editId
            ? (form.sendMode === 'now' ? '送信する' : '変更を保存')
            : (form.sendMode === 'draft' ? '下書き保存' : form.sendMode === 'now' ? '今すぐ送信' : '予約配信')
          }
          </button>
          <button
            onClick={onCancel}
            disabled={saving}
            className="px-4 py-2 min-h-[44px] text-sm font-medium text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors"
          >
            キャンセル
          </button>
        </div>
      </div>
    </div>
  )
}

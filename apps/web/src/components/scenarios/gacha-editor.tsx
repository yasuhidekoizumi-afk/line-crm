'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Tag } from '@line-crm/shared'
import { api } from '@/lib/api'
import { confirmDialog } from '@/components/ui/confirm-provider'

/**
 * ガチャ・抽選ノードの設定。
 *
 * 設定した確率と、実際に引かれた結果を同じ画面に出す。
 * 片方だけ見せると「設定通りに出ていない」ことに気づけない。
 */

interface PrizeRow {
  name: string
  weight: number
  messageContent: string
  tagId: string
  nextStepOrder: string
}

interface DrawStat {
  name: string
  drawn: number
  drawnPct: number | null
}

const EMPTY_ROW: PrizeRow = { name: '', weight: 1, messageContent: '', tagId: '', nextStepOrder: '' }

export default function GachaEditor({
  scenarioId,
  stepId,
  stepOrder,
  stepOrders,
  tags,
  onClose,
  onSaved,
}: {
  scenarioId: string
  stepId: string
  stepOrder: number
  /** 分岐先として選べるステップ順序 */
  stepOrders: number[]
  tags: Tag[]
  onClose: () => void
  onSaved: () => void
}) {
  const [rows, setRows] = useState<PrizeRow[]>([{ ...EMPTY_ROW }])
  const [draws, setDraws] = useState<DrawStat[]>([])
  const [totalDraws, setTotalDraws] = useState(0)
  const [recentDraws, setRecentDraws] = useState<
    Array<{ prize_name: string; created_at: string; display_name: string }>
  >([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.scenarios.getGacha(scenarioId, stepId)
      if (res.success) {
        setRows(
          res.data.prizes.length > 0
            ? res.data.prizes.map((p) => ({
                name: p.name,
                weight: p.weight,
                messageContent: p.messageContent,
                tagId: p.tagId ?? '',
                nextStepOrder: p.nextStepOrder == null ? '' : String(p.nextStepOrder),
              }))
            : [{ ...EMPTY_ROW }],
        )
        setDraws(res.data.prizes.map((p) => ({ name: p.name, drawn: p.drawn, drawnPct: p.drawnPct })))
        setTotalDraws(res.data.totalDraws)
        setRecentDraws(res.data.recentDraws ?? [])
      } else {
        setError(res.error)
      }
    } catch {
      setError('ガチャ設定の読み込みに失敗しました')
    } finally {
      setLoading(false)
    }
  }, [scenarioId, stepId])

  useEffect(() => {
    void load()
  }, [load])

  const totalWeight = useMemo(
    () => rows.reduce((sum, r) => sum + (Number.isFinite(r.weight) && r.weight > 0 ? r.weight : 0), 0),
    [rows],
  )

  const configuredPct = (weight: number) =>
    totalWeight > 0 && weight > 0 ? Math.round((weight / totalWeight) * 1000) / 10 : 0

  const update = (index: number, patch: Partial<PrizeRow>) => {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  const handleSave = async () => {
    setError(null)
    const invalid = rows.findIndex((r) => !r.name.trim() || !r.messageContent.trim() || !(r.weight > 0))
    if (invalid >= 0) {
      setError(`${invalid + 1}行目: 賞の名前・メッセージ・重み（1以上）を入れてください`)
      return
    }
    setSaving(true)
    try {
      const res = await api.scenarios.saveGacha(
        scenarioId,
        stepId,
        rows.map((r) => ({
          name: r.name.trim(),
          weight: Number(r.weight),
          tagId: r.tagId || null,
          messageType: 'text',
          messageContent: r.messageContent,
          nextStepOrder: r.nextStepOrder ? Number(r.nextStepOrder) : null,
        })),
      )
      if (res.success) {
        onSaved()
        onClose()
      } else {
        setError(res.error)
      }
    } catch {
      setError('保存に失敗しました')
    } finally {
      setSaving(false)
    }
  }

  const handleClear = async () => {
    const ok = await confirmDialog({
      message: 'このステップを通常のメッセージ配信に戻します。抽選履歴は残ります。よろしいですか？',
      confirmLabel: '削除する',
    })
    if (!ok) return
    setSaving(true)
    try {
      const res = await api.scenarios.clearGacha(scenarioId, stepId)
      if (res.success) {
        onSaved()
        onClose()
      } else {
        setError(res.error)
      }
    } catch {
      setError('削除に失敗しました')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4">
      <div className="mt-8 w-full max-w-3xl rounded-xl bg-white p-5 shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">ステップ{stepOrder}：ガチャ・抽選</h2>
            <p className="mt-1 text-xs leading-5 text-gray-500">
              重みは相対値です。合計に対する割合が当選確率になります。「次のステップ」を空にすると、通常どおり次のステップへ進みます。
            </p>
          </div>
          <button onClick={onClose} className="rounded-md border border-gray-200 px-3 py-1.5 text-xs text-gray-600">
            閉じる
          </button>
        </div>

        {error && (
          <div className="mt-3 rounded-md border border-red-100 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>
        )}

        {loading ? (
          <p className="mt-4 text-sm text-gray-500">読み込み中…</p>
        ) : (
          <div className="mt-4 space-y-3">
            {rows.map((row, i) => {
              const draw = draws.find((d) => d.name === row.name)
              return (
                <div key={i} className="rounded-lg border border-gray-200 p-3">
                  <div className="flex flex-wrap items-end gap-2">
                    <label className="flex-1 min-w-[160px]">
                      <span className="text-[11px] text-gray-500">賞の名前</span>
                      <input
                        className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                        value={row.name}
                        onChange={(e) => update(i, { name: e.target.value })}
                      />
                    </label>
                    <label className="w-24">
                      <span className="text-[11px] text-gray-500">重み</span>
                      <input
                        type="number"
                        min={1}
                        className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                        value={row.weight}
                        onChange={(e) => update(i, { weight: Number(e.target.value) })}
                      />
                    </label>
                    <div className="w-28 text-xs text-gray-600">
                      <span className="text-[11px] text-gray-500">当選確率</span>
                      <div className="mt-2 font-semibold">{configuredPct(row.weight)}%</div>
                    </div>
                    <label className="w-40">
                      <span className="text-[11px] text-gray-500">付与タグ（任意）</span>
                      <select
                        className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                        value={row.tagId}
                        onChange={(e) => update(i, { tagId: e.target.value })}
                      >
                        <option value="">なし</option>
                        {tags.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="w-36">
                      <span className="text-[11px] text-gray-500">次のステップ（任意）</span>
                      <select
                        className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                        value={row.nextStepOrder}
                        onChange={(e) => update(i, { nextStepOrder: e.target.value })}
                      >
                        <option value="">通常の次へ</option>
                        {stepOrders.map((o) => (
                          <option key={o} value={o}>
                            ステップ{o}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <label className="mt-2 block">
                    <span className="text-[11px] text-gray-500">当選時に送るメッセージ</span>
                    <textarea
                      className="mt-1 h-20 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                      value={row.messageContent}
                      onChange={(e) => update(i, { messageContent: e.target.value })}
                    />
                  </label>
                  <div className="mt-1 flex items-center justify-between text-[11px] text-gray-500">
                    <span>
                      実績: {draw?.drawn ?? 0}件
                      {draw?.drawnPct != null && `（${draw.drawnPct}%）`}
                      {totalDraws === 0 && '（まだ抽選されていません）'}
                    </span>
                    {rows.length > 1 && (
                      <button
                        onClick={() => setRows((prev) => prev.filter((_, idx) => idx !== i))}
                        className="text-red-500 hover:text-red-700"
                      >
                        この賞を削除
                      </button>
                    )}
                  </div>
                </div>
              )
            })}

            <button
              onClick={() => setRows((prev) => [...prev, { ...EMPTY_ROW }])}
              className="rounded-md border border-gray-300 px-3 py-1.5 text-xs text-gray-700 hover:bg-gray-50"
            >
              ＋ 賞を追加
            </button>

            <p className="text-[11px] text-gray-500">
              合計の重み: {totalWeight}（{rows.length}賞 / 累計抽選 {totalDraws}件）
            </p>

            {recentDraws.length > 0 && (
              <div>
                <h3 className="mt-3 text-xs font-semibold text-gray-700">最近の抽選履歴（直近20件）</h3>
                <table className="mt-1 w-full text-left text-xs text-gray-600">
                  <thead>
                    <tr className="border-b border-gray-200 text-[11px] text-gray-500">
                      <th className="py-1 pr-2 font-medium">結果</th>
                      <th className="py-1 pr-2 font-medium">友だち</th>
                      <th className="py-1 font-medium">日時</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentDraws.map((d, i) => (
                      <tr key={i} className="border-b border-gray-100">
                        <td className="py-1 pr-2">{d.prize_name}</td>
                        <td className="py-1 pr-2">{d.display_name}</td>
                        <td className="py-1 text-gray-500">{d.created_at.slice(0, 16).replace('T', ' ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button
            onClick={handleClear}
            disabled={saving}
            className="rounded-md border border-red-200 px-3 py-2 text-xs text-red-600 hover:bg-red-50 disabled:opacity-50"
          >
            ガチャを解除
          </button>
          <button
            onClick={handleSave}
            disabled={saving || loading}
            className="rounded-md bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-50"
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}

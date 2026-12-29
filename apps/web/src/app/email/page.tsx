'use client'

import { useCallback, useEffect, useState } from 'react'
import { api, type ApiEmailAudience } from '@/lib/api'
import Header from '@/components/layout/header'

/**
 * メール到達の確認画面。
 *
 * 「LINEで届かない人に、メールで何人到達できるか」だけを見る。
 * 送信可否は Shopify の emailMarketingConsent（同意済み）を正とし、
 * D1 の customers.subscribed_email は使わない（LINE側のフラグが混ざるため）。
 */
const DEFAULT_HTML = `<p>（本文をここに書きます）</p>
<p style="font-size:12px;color:#888;margin-top:24px">
  配信停止は<a href="{{unsubscribe_url}}">こちら</a>
</p>`

export default function EmailAudiencePage() {
  const [data, setData] = useState<ApiEmailAudience | null>(null)
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // クロスチャネル（LINE未到達者へのメール）
  const [subject, setSubject] = useState('')
  const [html, setHtml] = useState(DEFAULT_HTML)
  const [sending, setSending] = useState(false)
  const [sendResult, setSendResult] = useState<
    { dryRun: boolean; sendId: string | null; targeted: number; holdoutCount: number; sent: number; failed: number; errors: string[] } | null
  >(null)
  const [holdoutReport, setHoldoutReport] = useState<{
    sendCount: number
    holdoutCount: number
    sendPurchaseRatePct: number | null
    holdoutPurchaseRatePct: number | null
    liftPctPoints: number | null
    incrementalRevenue: number | null
    minDetectableLiftPctPoints: number | null
  } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.email.audience()
      if (res.success) setData(res.data)
      else setError(res.error)
    } catch {
      setError('メール到達数の取得に失敗しました。')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const handleSync = async () => {
    setSyncing(true)
    setError(null)
    setMessage(null)
    try {
      const res = await api.email.syncConsent(20)
      if (res.success) {
        const d = res.data
        setMessage(
          `${d.pages}ページ / ${d.fetched.toLocaleString('ja-JP')}件を取得（更新 ${d.upserted.toLocaleString('ja-JP')}件）` +
            (d.completed ? '。全件の同期が完了しました' : '。続きは次回の同期で進みます') +
            (d.errors.length > 0 ? ` / エラー: ${d.errors[0]}` : ''),
        )
        await load()
      } else {
        setError(res.error)
      }
    } catch {
      setError('同期に失敗しました。')
    } finally {
      setSyncing(false)
    }
  }

  const handleCrossChannel = async (dryRun: boolean) => {
    if (!subject.trim()) {
      setError('件名を入力してください')
      return
    }
    if (dryRun === false && !window.confirm('実際にメールを送信します。よろしいですか？（取り消せません）')) {
      return
    }
    setSending(true)
    setError(null)
    setMessage(null)
    setSendResult(null)
    try {
      const res = await api.email.crossChannelSend({ subject, html, dryRun, limit: 50, holdoutPct: 10 })
      if (res.success) {
        setSendResult(res.data)
        setMessage(
          dryRun
            ? `送信対象 ${res.data.targeted}人（まだ送っていません）`
            : `送信 ${res.data.sent}人 / 失敗 ${res.data.failed}人`,
        )
      } else {
        setError(res.error)
      }
    } catch {
      setError(dryRun ? '対象の取得に失敗しました' : '送信に失敗しました')
    } finally {
      setSending(false)
    }
  }

  const pct = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 1000) / 10 : null)

  return (
    <div>
      <Header
        title="メール到達"
        description="LINEで届かない人に、メールで何人到達できるか"
        actions={
          <button
            onClick={handleSync}
            disabled={syncing}
            className="rounded-md bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-50"
          >
            {syncing ? '同期中…' : 'Shopifyから同意を同期'}
          </button>
        }
      />

      <div className="space-y-4 p-6">
        {error && <div className="rounded-md border border-red-100 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}
        {message && <div className="rounded-md border border-green-100 bg-green-50 px-4 py-3 text-sm text-green-800">{message}</div>}

        {loading && <p className="text-sm text-gray-500">読み込み中…</p>}

        {!loading && data && (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-gray-200 bg-white p-4">
                <div className="text-xs text-gray-500">LINEブロック（実ユーザー）</div>
                <div className="mt-1 text-2xl font-semibold text-gray-900">{data.lineBlocked.toLocaleString('ja-JP')}人</div>
                <div className="mt-1 text-[11px] text-gray-500">LINE未連携のShopify顧客（sh…）は除外</div>
              </div>
              <div className="rounded-lg border border-gray-200 bg-white p-4">
                <div className="text-xs text-gray-500">うちメールで届く</div>
                <div className="mt-1 text-2xl font-semibold text-green-700">{data.syncCompleted ? data.blockedMailable.toLocaleString('ja-JP') + '人（参考）' : '未確認'}</div>
                <div className="mt-1 text-[11px] text-gray-500">
                  {data.syncCompleted ? 'ブロック層の' + (pct(data.blockedMailable, data.lineBlocked) ?? 0) + '%（台帳上の参考値）' : '同意台帳の全件同期が未完了'}
                </div>
              </div>
              <div className="rounded-lg border border-gray-200 bg-white p-4">
                <div className="text-xs text-gray-500">メールはあるが同意なし</div>
                <div className="mt-1 text-2xl font-semibold text-gray-900">
                  {data.syncCompleted ? data.blockedHasEmailNoConsent.toLocaleString('ja-JP') + '人（参考）' : '未確認'}
                </div>
                <div className="mt-1 text-[11px] text-gray-500">未同意者への送信許可を示す数字ではありません</div>
              </div>
              <div className="rounded-lg border border-gray-200 bg-white p-4">
                <div className="text-xs text-gray-500">フォロー中でメールも可</div>
                <div className="mt-1 text-2xl font-semibold text-gray-900">{data.syncCompleted ? data.followerMailable.toLocaleString('ja-JP') + '人（参考）' : '未確認'}</div>
                <div className="mt-1 text-[11px] text-gray-500">クロスチャネル（重複排除の対象）</div>
              </div>
            </div>

            <div className="rounded-lg border border-gray-200 bg-white p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold text-gray-900">同期の状態</h2>
                <span className="text-[11px] text-gray-500">
                  最終同期: {data.lastSyncedAt ?? '未実行'} / {data.syncCompleted ? '全件完了' : '途中'}
                </span>
              </div>
              <p className="mt-2 text-xs leading-5 text-gray-600">
                同意済みアドレス（同期台帳上の参考値）: {data.syncCompleted ? data.subscribedTotal.toLocaleString('ja-JP') + '人' : '未確認'} / 取得済み台帳 {data.contactsTotal.toLocaleString('ja-JP')}人。配信可能数は別途最新の同意確認が必要です。
                同期は1回あたり最大5,000件（20ページ）進みます。全件終わるまで数日かかります。
              </p>
              <p className="mt-2 text-[11px] leading-5 text-gray-500">
                送信可否は Shopify の emailMarketingConsent が SUBSCRIBED のものだけです。D1 の subscribed_email は
                LINE 側のフラグが混ざるため判定に使いません。
              </p>
            </div>

            <div className="rounded-lg border border-gray-200 bg-white p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold text-gray-900">LINE未到達者にメールで送る</h2>
                <span className="text-[11px] text-gray-500">
                  ブロック層のうち同意済みのみ・配信停止済みは除外・直近7日の連投も除外
                </span>
              </div>

              <div className="mt-3 space-y-2">
                <input
                  className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm"
                  placeholder="件名"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                />
                <textarea
                  className="h-40 w-full rounded-md border border-gray-300 px-3 py-2 font-mono text-xs"
                  value={html}
                  onChange={(e) => setHtml(e.target.value)}
                />
                <p className="text-[11px] text-gray-500">
                  本文には <code className="rounded bg-gray-100 px-1">{'{{unsubscribe_url}}'}</code> が必要です（宛先ごとに署名付きの配信停止リンクへ置換されます）。
                  無い場合は送信しません。
                </p>
              </div>

              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  onClick={() => handleCrossChannel(true)}
                  disabled={sending}
                  className="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                >
                  対象を確認（送らない）
                </button>
                <button
                  onClick={() => handleCrossChannel(false)}
                  disabled={sending || !sendResult || sendResult.dryRun === false}
                  className="rounded-md bg-gray-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-40"
                  title={!sendResult ? '先に対象を確認してください' : undefined}
                >
                  実送信（最大50通）
                </button>
              </div>

              {sendResult && (
                <div className="mt-2 space-y-2">
                  <p className="text-xs text-gray-600">
                    対象 {sendResult.targeted}人
                    {sendResult.dryRun
                      ? '（dryRunのため未送信）'
                      : ` / 送信 ${sendResult.sent}人 / 対照群 ${sendResult.holdoutCount}人 / 失敗 ${sendResult.failed}人`}
                    {sendResult.errors.length > 0 && ` / 例: ${sendResult.errors[0]}`}
                  </p>
                  {!sendResult.dryRun && sendResult.sendId && (
                    <button
                      onClick={async () => {
                        try {
                          const r = await api.email.holdoutReport(sendResult.sendId as string, 7)
                          if (r.success) setHoldoutReport(r.data)
                        } catch {
                          setError('増分の取得に失敗しました')
                        }
                      }}
                      className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
                    >
                      増分を見る（7日）
                    </button>
                  )}
                  {holdoutReport && (
                    <p className="text-xs text-gray-600">
                      配信 {holdoutReport.sendCount}人 購入率 {holdoutReport.sendPurchaseRatePct ?? '—'}% /
                      対照群 {holdoutReport.holdoutCount}人 {holdoutReport.holdoutPurchaseRatePct ?? '—'}% /
                      差 {holdoutReport.liftPctPoints ?? '—'}pt・増分売上 ¥
                      {(holdoutReport.incrementalRevenue ?? 0).toLocaleString('ja-JP')}
                      {holdoutReport.minDetectableLiftPctPoints != null
                        && `（この母数で判定できるのは${holdoutReport.minDetectableLiftPctPoints}pt以上）`}
                    </p>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}


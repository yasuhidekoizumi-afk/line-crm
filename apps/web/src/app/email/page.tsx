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
export default function EmailAudiencePage() {
  const [data, setData] = useState<ApiEmailAudience | null>(null)
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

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
                <div className="mt-1 text-2xl font-semibold text-green-700">{data.blockedMailable.toLocaleString('ja-JP')}人</div>
                <div className="mt-1 text-[11px] text-gray-500">
                  ブロック層の{pct(data.blockedMailable, data.lineBlocked) ?? 0}%（同意済みのみ）
                </div>
              </div>
              <div className="rounded-lg border border-gray-200 bg-white p-4">
                <div className="text-xs text-gray-500">メールはあるが同意なし</div>
                <div className="mt-1 text-2xl font-semibold text-gray-900">
                  {data.blockedHasEmailNoConsent.toLocaleString('ja-JP')}人
                </div>
                <div className="mt-1 text-[11px] text-gray-500">再同意の案内を出す余地</div>
              </div>
              <div className="rounded-lg border border-gray-200 bg-white p-4">
                <div className="text-xs text-gray-500">フォロー中でメールも可</div>
                <div className="mt-1 text-2xl font-semibold text-gray-900">{data.followerMailable.toLocaleString('ja-JP')}人</div>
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
                同意済みアドレス {data.subscribedTotal.toLocaleString('ja-JP')}人 / 台帳 {data.contactsTotal.toLocaleString('ja-JP')}人。
                同期は1回あたり最大5,000件（20ページ）進みます。全件終わるまで数日かかります。
              </p>
              <p className="mt-2 text-[11px] leading-5 text-gray-500">
                送信可否は Shopify の emailMarketingConsent が SUBSCRIBED のものだけです。D1 の subscribed_email は
                LINE 側のフラグが混ざるため判定に使いません。
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

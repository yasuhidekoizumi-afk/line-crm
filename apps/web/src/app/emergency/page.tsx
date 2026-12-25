'use client'

import { useEffect, useState } from 'react'
import { api, type EmergencyStatus } from '@/lib/api'
import Header from '@/components/layout/header'
import CcPromptButton from '@/components/cc-prompt-button'

type ActionStatus = 'idle' | 'confirming' | 'executing' | 'done' | 'error'

interface EmergencyAction {
  id: string
  label: string
  description: string
  status: ActionStatus
  errorMessage?: string
}

const emergencyPrompts = [
  {
    title: '緊急: LINE予約配信を停止するプロンプト',
    prompt: `管理者権限で緊急停止を実行し、LINEの予約配信を一時停止してください。既存予約は変更しないでください。停止状態と対象範囲を確認して報告してください。`,
  },
  {
    title: '緊急: アカウント移行プロンプト',
    prompt: `LINE CRM のアカウント移行を実行してください。
1. /health ページで現在のアカウント状態を確認
2. BAN リスクが高いアカウントを特定
3. 移行先アカウントを選択して移行を実行
各ステップの結果を報告してください。`,
  },
]

export default function EmergencyPage() {
  const [emergencyStatus, setEmergencyStatus] = useState<EmergencyStatus | null>(null)
  const [actions, setActions] = useState<EmergencyAction[]>([
    {
      id: 'stop-broadcasts',
      label: '予約LINE配信を一時停止',
      description: '一斉配信・定期ステップ・リマインダの新規送信開始を停止します。予約は保持します。送信中の処理、手動チャット、メールは対象外です。',
      status: 'idle',
    },
    {
      id: 'resume-broadcasts',
      label: '予約LINE配信を再開',
      description: '停止を解除します。期限を過ぎた予約や定期配信が直後に開始される可能性があるため、配信内容と対象を確認してから実行してください。',
      status: 'idle',
    },
    {
      id: 'stop-scenarios',
      label: 'シナリオ一括停止',
      description: '全てのアクティブなシナリオ配信を無効化します',
      status: 'idle',
    },
    {
      id: 'switch-account',
      label: 'アカウント切替',
      description: 'BAN検知時のアカウント移行ページへ移動します',
      status: 'idle',
    },
  ])

  const updateAction = (id: string, updates: Partial<EmergencyAction>) => {
    setActions((prev) =>
      prev.map((a) => (a.id === id ? { ...a, ...updates } : a))
    )
  }

  const refreshEmergencyStatus = async () => {
    const res = await api.emergency.status()
    if (res.success) setEmergencyStatus(res.data)
  }

  useEffect(() => {
    refreshEmergencyStatus().catch(() => undefined)
  }, [])

  const handleAction = async (id: string) => {
    const action = actions.find((a) => a.id === id)
    if (!action) return

    if (action.status === 'idle' || action.status === 'done' || action.status === 'error') {
      updateAction(id, { status: 'confirming', errorMessage: undefined })
      return
    }

    if (action.status === 'confirming') {
      updateAction(id, { status: 'executing' })

      try {
        if (id === 'stop-broadcasts') {
          const result = await api.emergency.stopBroadcasts()
          if (!result.success) throw new Error('停止できませんでした')
          await refreshEmergencyStatus()
        } else if (id === 'resume-broadcasts') {
          const result = await api.emergency.resumeBroadcasts(true)
          if (!result.success) throw new Error('再開できませんでした')
          await refreshEmergencyStatus()
        } else if (id === 'stop-scenarios') {
          const res = await api.scenarios.list()
          if (!res.success) throw new Error('取得できませんでした')
          const active = res.data.filter((s) => s.isActive)
          const results = await Promise.allSettled(active.map((s) => api.scenarios.update(s.id, { isActive: false })))
          if (results.some((r) => r.status === 'rejected' || (r.status === 'fulfilled' && !r.value.success))) {
            throw new Error('一部のシナリオを停止できませんでした')
          }
        } else if (id === 'switch-account') {
          window.location.href = '/health'
          return
        }
        updateAction(id, { status: 'done' })
      } catch {
        updateAction(id, { status: 'error', errorMessage: '実行に失敗しました。再度お試しください。' })
      }
    }
  }

  const handleCancel = (id: string) => {
    updateAction(id, { status: 'idle', errorMessage: undefined })
  }

  const getStatusBadge = (status: ActionStatus) => {
    switch (status) {
      case 'done':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-700">
            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
            完了
          </span>
        )
      case 'executing':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-700">
            実行中...
          </span>
        )
      case 'error':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-700">
            エラー
          </span>
        )
      default:
        return null
    }
  }

  return (
    <div>
      <Header title="緊急コントロール" />

      {/* Warning banner */}
      <div className="mb-6 p-4 bg-red-50 border-2 border-red-300 rounded-lg">
        <div className="flex items-start gap-3">
          <svg className="w-6 h-6 text-red-500 shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.072 16.5c-.77.833.192 2.5 1.732 2.5z" />
          </svg>
          <div>
            <p className="text-sm font-bold text-red-800">注意: この操作は即時実行されます</p>
            <p className="text-xs text-red-600 mt-1">
              各ボタンをクリックすると確認ダイアログが表示されます。「実行」で操作が開始されます。
            </p>
          </div>
        </div>
      </div>

      <div className="mb-6 grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="bg-white rounded-lg border border-gray-200 p-4">
          <p className="text-xs text-gray-500">配信停止</p>
          <p className={`mt-1 text-lg font-bold ${emergencyStatus?.paused ? 'text-red-600' : 'text-green-600'}`}>
            {emergencyStatus === null ? '取得未確認' : emergencyStatus.paused ? '停止中' : '通常'}
          </p>
        </div>
        <div className="bg-white rounded-lg border border-gray-200 p-4">
          <p className="text-xs text-gray-500">リスク</p>
          <p className={`mt-1 text-lg font-bold ${emergencyStatus?.riskLevel === 'danger' ? 'text-red-600' : emergencyStatus?.riskLevel === 'warning' ? 'text-yellow-600' : 'text-green-600'}`}>
            {emergencyStatus?.riskLevel ?? '-'}
          </p>
        </div>
        <div className="bg-white rounded-lg border border-gray-200 p-4">
          <p className="text-xs text-gray-500">直近1時間のブロック/解除</p>
          <p className="mt-1 text-lg font-bold text-gray-900">{emergencyStatus?.recentUnfollows ?? '-'}</p>
        </div>
        <div className="bg-white rounded-lg border border-gray-200 p-4">
          <p className="text-xs text-gray-500">予約中の配信</p>
          <p className="mt-1 text-lg font-bold text-gray-900">{emergencyStatus?.scheduledBroadcasts ?? '-'}</p>
        </div>
        <div className="bg-white rounded-lg border border-gray-200 p-4">
          <p className="text-xs text-gray-500">期限超過・日時不明の予約</p>
          <p className="mt-1 text-lg font-bold text-gray-900">{emergencyStatus?.dueOrInvalidBroadcasts ?? '-'}</p>
        </div>
        <div className="bg-white rounded-lg border border-gray-200 p-4">
          <p className="text-xs text-gray-500">停止中のシナリオ登録</p>
          <p className="mt-1 text-lg font-bold text-gray-900">{emergencyStatus?.pausedScenarioEnrollments ?? '-'}</p>
        </div>
        <div className="bg-white rounded-lg border border-gray-200 p-4">
          <p className="text-xs text-gray-500">リマインダ送信確認待ち</p>
          <p className="mt-1 text-lg font-bold text-gray-900">{emergencyStatus?.reminderDeliveriesAwaitingReview ?? '-'}</p>
        </div>
      </div>

      <div className="mb-6 rounded-lg border border-gray-200 bg-white p-4">
        <p className="text-xs text-gray-500">注文取消ポイント・確認待ち</p>
        <p className="mt-1 text-lg font-bold text-gray-900">{emergencyStatus?.pointCancellationReviews ?? '-'}</p>
        {emergencyStatus?.legacyPointRollbackBlocked === true && (
          <p className="mt-2 text-sm font-medium text-red-700">旧版への切り戻しは禁止。確認待ちの注文を照合し、安全な修正版で復旧してください。</p>
        )}
      </div>

      {/* Action cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mb-8">
        {actions.map((action) => (
          <div
            key={action.id}
            className="bg-white rounded-lg shadow-sm border-2 border-red-200 p-5 flex flex-col"
          >
            <div className="flex items-start justify-between mb-2">
              <h3 className="text-sm font-bold text-gray-900">{action.label}</h3>
              {getStatusBadge(action.status)}
            </div>
            <p className="text-xs text-gray-500 mb-4 flex-1">{action.description}</p>

            {action.errorMessage && (
              <p className="text-xs text-red-600 mb-3">{action.errorMessage}</p>
            )}

            {action.status === 'confirming' ? (
              <div className="space-y-2">
                <p className="text-xs font-medium text-red-700">{action.id === 'resume-broadcasts' ? '予約一覧・定期配信を確認しましたか？期限超過の配信が直後に始まる可能性があります。' : '本当に実行しますか？'}</p>
                <div className="flex gap-2">
                  <button
                    onClick={() => handleAction(action.id)}
                    className="flex-1 px-3 py-2 min-h-[44px] text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors"
                  >
                    {action.id === 'resume-broadcasts' ? '確認済み・再開' : '実行'}
                  </button>
                  <button
                    onClick={() => handleCancel(action.id)}
                    className="flex-1 px-3 py-2 min-h-[44px] text-sm font-medium text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors"
                  >
                    キャンセル
                  </button>
                </div>
              </div>
            ) : (
              <button
                onClick={() => handleAction(action.id)}
                disabled={action.status === 'executing' || (action.id === 'resume-broadcasts' && emergencyStatus?.paused !== true)}
                className="w-full px-3 py-2 min-h-[44px] text-sm font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded-lg transition-colors"
              >
                {action.status === 'executing' ? '実行中...' : action.label}
              </button>
            )}
          </div>
        ))}
      </div>

      {/* Current status section */}
      <div className="bg-surface rounded-card shadow-card border border-line p-6">
        <h2 className="text-sm font-semibold text-gray-800 mb-3">現在のステータス</h2>
        <div className="space-y-2">
          {actions.map((action) => (
            <div key={action.id} className="flex items-center justify-between py-2 border-b border-gray-100 last:border-0">
              <span className="text-sm text-gray-600">{action.label}</span>
              <span className={`text-xs font-medium ${
                action.status === 'done'
                  ? 'text-green-600'
                  : action.status === 'error'
                  ? 'text-red-600'
                  : action.status === 'executing'
                  ? 'text-yellow-600'
                  : 'text-gray-400'
              }`}>
                {action.status === 'idle' && '未実行'}
                {action.status === 'confirming' && '確認待ち'}
                {action.status === 'executing' && '実行中'}
                {action.status === 'done' && '実行済み'}
                {action.status === 'error' && 'エラー'}
              </span>
            </div>
          ))}
        </div>
      </div>

      <CcPromptButton prompts={emergencyPrompts} />
    </div>
  )
}

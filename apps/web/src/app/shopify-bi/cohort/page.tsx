'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { fetchApi } from '@/lib/api'
import Header from '@/components/layout/header'

type Row = {
  month: string
  identity_segment: 'confirmed_current_line' | 'not_confirmed' | 'uncertain'
  observed_first_customers: number
  observed_repeat_customers: number
  matured_30: number
  f2_30: number
  matured_90: number
  f2_90: number
  observed_order_total: number | null
  invalid_amounts: number
}
type Data = {rows: Row[]; cutoffExclusiveJst: string; source: string; historicalCompleteness: string}
const num=(n:number)=>n.toLocaleString('ja-JP')
const rate=(n:number,d:number)=>d>0?(100*n/d).toFixed(1)+'%':'—'
const segmentLabel: Record<Row['identity_segment'],string> = {
  confirmed_current_line: '現在のLINE連携確認済',
  not_confirmed: 'LINE連携未確認',
  uncertain: '紐付け要確認',
}
function jstMonth() {
  const d=new Date(Date.now()+9*3600000)
  return d.toISOString().slice(0,7)
}
export default function CohortPage() {
  const [from,setFrom]=useState(()=>String(Number(jstMonth().slice(0,4))-1)+'-'+jstMonth().slice(5))
  const [to,setTo]=useState(jstMonth)
  const [data,setData]=useState<Data|null>(null)
  const [loading,setLoading]=useState(true)
  const [showProvisional,setShowProvisional]=useState(false)
  const [error,setError]=useState<string|null>(null)
  useEffect(()=>{
    let cancelled=false
    setData(null);setError(null);setLoading(true);setShowProvisional(false)
    if(!from||!to||from>to){setLoading(false);setError('有効な期間を指定してください。');return}
    void (async()=>{
      try {
        const res=await fetchApi<{success:boolean;data:Data}>(`/api/customer-journey/mature-cohort?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
        if(!cancelled){if(res.success&&res.data) setData(res.data);else setError('確認済みの集計を取得できません。')}
      }catch{if(!cancelled)setError('集計を取得できません。')}
      finally{if(!cancelled)setLoading(false)}
    })()
    return()=>{cancelled=true}
  },[from,to])
  const rows=data?.rows??[]
  const sums=rows.reduce((a,r)=>({customers:a.customers+r.observed_first_customers,m30:a.m30+r.matured_30,f30:a.f30+r.f2_30,m90:a.m90+r.matured_90,f90:a.f90+r.f2_90}),{customers:0,m30:0,f30:0,m90:0,f90:0})
  return <div>
    <Header title="コホート分析" />
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
      <div><Link href="/shopify-bi" className="text-sm text-indigo-600 hover:underline">← 売上分析 TOP</Link><h1 className="text-xl sm:text-2xl font-bold text-ink mt-2">コホート分析</h1></div>
      <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
        注文台帳には過去注文の欠損・状態差が確認されています。初回は台帳で観測できた最初の対象注文であり、実際の初回購入とは限りません。全履歴の修復と再照合が終わるまで、F2・購入額は経営判断用の確定KPIではありません。
        現在のLINE連携は購入当時の連携・施策の因果効果を示しません。未確認・紐付け矛盾がある顧客を非連携確定とは扱いません。
      </div>
      <div className="flex flex-wrap gap-3 items-end">
        <label className="text-xs text-gray-500">開始月<input type="month" value={from} onChange={e=>setFrom(e.target.value)} className="block border border-gray-300 rounded px-2 py-1 text-sm"/></label>
        <label className="text-xs text-gray-500">終了月<input type="month" value={to} onChange={e=>setTo(e.target.value)} className="block border border-gray-300 rounded px-2 py-1 text-sm"/></label>
        {data&&<span className="text-sm text-gray-500">観測終了：{data.cutoffExclusiveJst} 00:00 JST（当日分を除く）</span>}
      </div>
      {error&&<div className="rounded-md bg-red-50 border border-red-200 p-3 text-sm text-red-700">{error}</div>}
      {loading?<div className="text-gray-500 py-8">読み込み中…</div>:data&&<>
        <label className="flex items-center gap-2 text-sm text-amber-900 rounded-md border border-amber-300 bg-amber-50 p-3"><input type="checkbox" checked={showProvisional} onChange={e=>setShowProvisional(e.target.checked)}/> 検証用の暫定集計を表示（経営判断には使用しない）</label>
        {!showProvisional?<p className="text-sm text-gray-600">履歴の完全性が未確認のため、KPIは非表示です。</p>:<>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="bg-white border rounded-lg p-4"><p className="text-xs text-gray-500">台帳上の初回顧客</p><p className="text-2xl font-bold mt-1">{num(sums.customers)}人</p></div>
          <div className="bg-white border rounded-lg p-4"><p className="text-xs text-gray-500">30日以内F2（観測満了者のみ）</p><p className="text-2xl font-bold mt-1">{rate(sums.f30,sums.m30)}</p><p className="text-xs text-gray-500">{num(sums.f30)} / {num(sums.m30)}人</p></div>
          <div className="bg-white border rounded-lg p-4"><p className="text-xs text-gray-500">90日以内F2（観測満了者のみ）</p><p className="text-2xl font-bold mt-1">{rate(sums.f90,sums.m90)}</p><p className="text-xs text-gray-500">{num(sums.f90)} / {num(sums.m90)}人</p></div>
        </div>
        <div className="bg-white border border-gray-200 rounded-lg overflow-auto"><table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-gray-600"><tr>{['初回月','現在の連携判定','初回顧客','30日F2（到達/満了）','90日F2（到達/満了）','観測購入額/人'].map(h=><th key={h} className="text-left px-3 py-3 whitespace-nowrap">{h}</th>)}</tr></thead>
          <tbody className="divide-y divide-gray-100">{rows.map(r=><tr key={r.month+r.identity_segment}>
            <td className="px-3 py-3 whitespace-nowrap">{r.month}</td><td className="px-3 py-3 whitespace-nowrap">{segmentLabel[r.identity_segment]}</td><td className="px-3 py-3">{num(r.observed_first_customers)}</td>
            <td className="px-3 py-3 whitespace-nowrap">{rate(r.f2_30,r.matured_30)} <span className="text-xs text-gray-500">({num(r.f2_30)}/{num(r.matured_30)})</span></td>
            <td className="px-3 py-3 whitespace-nowrap">{rate(r.f2_90,r.matured_90)} <span className="text-xs text-gray-500">({num(r.f2_90)}/{num(r.matured_90)})</span></td>
            <td className="px-3 py-3 whitespace-nowrap">{r.observed_order_total!=null&&r.observed_first_customers>0?'¥'+num(Math.round(r.observed_order_total/r.observed_first_customers)):'—'}</td>
          </tr>)}</tbody>
        </table>{rows.length===0&&<p className="p-4 text-gray-500">対象データなし</p>}</div>
        <p className="text-xs text-gray-500">F2は初回注文から30日・90日以内の2回目購入です。購入額は観測終了までの対象注文合計で、会計上の利益・純売上・将来LTVとは異なります。Shopify顧客IDのない注文は顧客単位の集計対象外です。</p>
        </>}
      </>}
    </div>
  </div>
}

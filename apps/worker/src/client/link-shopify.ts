/**
 * LIFF Shopify連携ページ
 *
 * 遷移元: Shopify 顧客アカウントページの「LINE連携する」ボタン
 *   https://liff.line.me/<LIFF_ID>?page=link-shopify
 *     &shopifyCustomerId={{customer.id}}
 *     &expires=<UNIX秒>
 *     &sig=<HMAC-SHA256(LINK_SHOPIFY_SIGNING_SECRET, "{customer.id}:{expires}")>
 *
 * Shopify 顧客アカウントページは Shopify ログイン必須なので、ここで
 * 生成された sig はログイン中の顧客本人のものになる。worker 側で sig を
 * 検証することで「shopifyCustomerId の自己申告」を排除できる。
 *
 * 処理:
 *   1. URLクエリから shopifyCustomerId / expires / sig を取得
 *   2. liff.getAccessToken() で LINE アクセストークンを取得
 *      （IDトークンはLIFFチャネルの openid スコープに依存するため避ける）
 *   3. POST /api/liff/link-shopify に送信 → サーバーで sig 検証 + LINE
 *      アクセストークン検証 → 紐付け + 300ptボーナス + 過去注文 backfill
 *   4. 結果を表示
 */

declare const liff: {
  getIDToken(): string | null;
  getAccessToken(): string | null;
  getProfile(): Promise<{ userId: string; displayName: string; pictureUrl?: string }>;
  isInClient(): boolean;
  isLoggedIn(): boolean;
  login(opts?: { redirectUri?: string }): void;
  logout(): void;
  closeWindow(): void;
};

function escapeHtml(str: string): string {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function render(html: string): void {
  const container = document.getElementById('app');
  if (container) container.innerHTML = html;
}

function showLoading(message: string): void {
  render(`
    <div class="card">
      <div class="loading-spinner"></div>
      <p class="message">${escapeHtml(message)}</p>
    </div>
  `);
}

function resolveCloseUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const returnTo = params.get('returnTo');
  if (returnTo) return returnTo;

  const liffReferrer = params.get('liff.referrer');
  if (liffReferrer) {
    try {
      const referrerUrl = new URL(liffReferrer);
      if (referrerUrl.hostname === 'oryzae.shop') {
        return `${referrerUrl.origin}/pages/mypage`;
      }
    } catch {
      // 不正なreferrerは無視して既定のマイページへ戻す
    }
  }

  return 'https://oryzae.shop/pages/mypage';
}

function showSuccess(data: {
  bonusAwarded: number;
  backfilledOrders: number;
  backfilledPoints: number;
  couponCode?: string | null;
  couponExpiresAt?: string | null;
  alreadyLinked?: boolean;
  linkRewardPreviouslyReceived?: boolean;
  alreadyLinkedSource?: 'crm_plus' | 'self' | null;
}): void {
  const { bonusAwarded, backfilledOrders, backfilledPoints, couponCode, couponExpiresAt, alreadyLinked, linkRewardPreviouslyReceived, alreadyLinkedSource } = data;
  const totalPoints = bonusAwarded + backfilledPoints;
  const gotReward = bonusAwarded > 0 || !!couponCode;
  const lines: string[] = [];

  // 現在の連携状態と、特典を再付与しない理由は分けて表示する。
  if (alreadyLinked && !gotReward) {
    lines.push('<strong>すでに連携済みのアカウントです</strong>');
  } else if (couponCode) {
    // 送料無料クーポン（link_reward_type='free_shipping'）
    const expDisp = couponExpiresAt
      ? new Date(couponExpiresAt).toLocaleDateString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric' })
      : null;
    lines.push(
      `🚚 送料無料クーポンをプレゼント！`,
      `<strong style="font-size:18px;letter-spacing:1px;">${couponCode}</strong>`,
    );
    if (expDisp) lines.push(`<span style="font-size:12px;color:#888;">有効期限：${expDisp}（1回限り）</span>`);
    lines.push(`<span style="font-size:12px;color:#888;">クーポンはLINEのメッセージでもお送りしました</span>`);
  } else if (bonusAwarded > 0) {
    lines.push(`🎁 LINE連携ボーナス <strong>+${bonusAwarded}pt</strong>`);
  } else {
    lines.push('連携が完了しました！');
  }
  if (linkRewardPreviouslyReceived && !gotReward) {
    const rewardMessage = alreadyLinkedSource === 'crm_plus'
      ? '以前のLINE連携サービスで連携済みのため、初回連携特典の対象外です。'
      : 'LINE連携特典は受け取り済みのため、再付与はありません。';
    lines.push(rewardMessage);
  }
  if (backfilledOrders > 0) {
    lines.push(`🛍 過去のご購入 ${backfilledOrders}件 <strong>+${backfilledPoints}pt</strong>`);
  }
  const totalLine = totalPoints > 0
    ? `<p class="message" style="margin-top:16px;font-size:15px;color:#06C755;font-weight:700;">合計 +${totalPoints}pt を付与しました</p>`
    : '';

  // 既連携時の見出しは「LINE連携完了！」ではなく「連携済みです」に
  const heading = (alreadyLinked && !gotReward) ? '連携済みです' : 'LINE連携完了！';

  render(`
    <div class="card">
      <div class="check-icon">✓</div>
      <h2>${heading}</h2>
      <p class="message">${lines.join('<br>')}</p>
      ${totalLine}
      <button id="closeBtn" class="close-btn" style="margin-top:24px;">閉じる</button>
    </div>
  `);

  const closeBtn = document.getElementById('closeBtn');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      if (liff.isInClient()) {
        liff.closeWindow();
      } else {
        window.location.href = resolveCloseUrl();
      }
    });
  }
}

function showError(message: string, support: { requestId?: string } = {}): void {
  const requestId = support.requestId && /^[a-zA-Z0-9-]{8,80}$/.test(support.requestId)
    ? support.requestId
    : crypto.randomUUID();
  render(`
    <div class="card">
      <h2>LINE連携を完了できませんでした</h2>
      <p class="error">${escapeHtml(message)}</p>
      <p class="sub-message">問い合わせ番号：${escapeHtml(requestId)}</p>
      <p class="sub-message">解決しない場合は、この番号と発生日時をORYZAEサポートへお知らせください。</p>
      <a href="https://oryzae.shop/pages/mypage" class="close-btn">マイページに戻る</a>
    </div>
  `);
}

/**
 * 公式アカウントの友だちではない場合の案内。
 * 通常の障害ではないため、メールアドレスや顧客IDを含むデバッグ情報は表示しない。
 */
function showFriendRequired(): void {
  render(`
    <div class="card">
      <h2>LINE公式アカウントを追加してください</h2>
      <p class="message">まずORYZAE公式LINEを友だち追加してから、<br>Shopifyのマイページに戻って<br>もう一度「LINE連携する」を押してください。</p>
      <button id="closeBtn" class="close-btn" style="margin-top:24px;">マイページに戻る</button>
    </div>
  `);
  const closeBtn = document.getElementById('closeBtn');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      if (liff.isInClient()) {
        liff.closeWindow();
      } else {
        window.location.href = resolveCloseUrl();
      }
    });
  }
}

export async function initLinkShopify(): Promise<void> {
  try {
    const params = new URLSearchParams(window.location.search);
    const shopifyCustomerId = params.get('shopifyCustomerId');
    const expires = params.get('expires');
    const sig = params.get('sig');
    if (!shopifyCustomerId || !expires || !sig || !/^[1-9]\d*$/.test(shopifyCustomerId)
      || !/^\d+$/.test(expires) || !/^[a-f0-9]{64}$/.test(sig) || Number(expires) <= Date.now() / 1000) {
      showError('本人確認の有効期限が切れたか、連携に必要な情報がありません。マイページからもう一度「LINE連携する」を押してください。');
      return;
    }
    showLoading('LINE連携を処理しています...');
    const accessToken = liff.getAccessToken();
    if (!accessToken) {
      if (!liff.isLoggedIn()) {
        liff.login({ redirectUri: window.location.href });
        return;
      }
      showError('LINEへのログインを確認できませんでした。LINEアプリから開き直してください。');
      return;
    }
    let res: Response;
    try {
      res = await fetch('/api/liff/link-shopify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken, shopifyCustomerId, expires, sig }),
      });
    } catch {
      showError('サーバーに接続できませんでした。通信環境を確認して、もう一度お試しください。');
      return;
    }
    const support = { requestId: res.headers.get('X-Request-Id') ?? undefined };
    let json: { success: boolean; code?: string; data?: Parameters<typeof showSuccess>[0] };
    try {
      json = await res.json();
    } catch {
      showError('現在LINE連携をご利用いただけません。時間をおいて再度お試しください。', support);
      return;
    }
    if (!res.ok || !json?.success) {
      if (json?.code === 'not_friend') {
        showFriendRequired();
        return;
      }
      showError(res.status === 401
        ? '本人確認をやり直す必要があります。マイページからもう一度「LINE連携する」を押してください。'
        : '現在LINE連携を完了できません。時間をおいて再度お試しください。', support);
      return;
    }
    showSuccess(json.data ?? { bonusAwarded: 0, backfilledOrders: 0, backfilledPoints: 0 });
  } catch {
    showError('連携処理を完了できませんでした。マイページからもう一度お試しください。');
  }
}


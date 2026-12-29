import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { LineClient } from '@line-crm/line-sdk';
import { getLineAccounts } from '@line-crm/db';
import { processStepDeliveries } from './services/step-delivery.js';
import { processScheduledBroadcasts } from './services/broadcast.js';
import { processReminderDeliveries } from './services/reminder-delivery.js';
import { checkAccountHealth } from './services/ban-monitor.js';
import { refreshLineAccessTokens } from './services/token-refresh.js';
import { authMiddleware } from './middleware/auth.js';
import { rateLimitMiddleware } from './middleware/rate-limit.js';
import { webhook } from './routes/webhook.js';
import { friends } from './routes/friends.js';
import { tags } from './routes/tags.js';
import { scenarios } from './routes/scenarios.js';
import { broadcasts } from './routes/broadcasts.js';
import { emailAudience } from './routes/email-audience.js';
import { scenarioGacha } from './routes/scenario-gacha.js';
import { syncEmailContacts } from './services/email-audience.js';
import { computePendingBroadcastOutcomes } from './services/broadcast-outcomes.js';
import { crmWeekly } from './routes/crm-weekly.js';
import { crmCampaignReport } from './routes/crm-campaign-report.js';
import { users } from './routes/users.js';
import { lineAccounts } from './routes/line-accounts.js';
import { conversions } from './routes/conversions.js';
import { affiliates } from './routes/affiliates.js';
import { affiliateProgram } from './routes/affiliate-program.js';
import { egift } from './routes/egift.js';
import { openapi } from './routes/openapi.js';
import { liffRoutes } from './routes/liff.js';
import { influencers } from './routes/influencers.js';
// Round 3 ルート
import { webhooks } from './routes/webhooks.js';
import { calendar } from './routes/calendar.js';
import { reminders } from './routes/reminders.js';
import { scoring } from './routes/scoring.js';
import { templates } from './routes/templates.js';
import { chats } from './routes/chats.js';
import { notifications } from './routes/notifications.js';
import { stripe } from './routes/stripe.js';
import { health } from './routes/health.js';
import { emergency } from './routes/emergency.js';
import { automations } from './routes/automations.js';
import { richMenus } from './routes/rich-menus.js';
import { trackedLinks } from './routes/tracked-links.js';
// import { forms } from './routes/forms.js'; // DEPRECATED: 統合先 → ferment/routes/forms.ts
import { adPlatforms } from './routes/ad-platforms.js';
import { staff } from './routes/staff.js';
import { images } from './routes/images.js';
import { loyalty } from './routes/loyalty.js';
import { rewards } from './routes/rewards.js';
import { shop } from './routes/shop.js';
import { shopifyWebhooks } from './routes/shopify-webhooks.js';
import { shopifyOrders } from './routes/shopify-orders.js';
import { shopifyProducts } from './routes/shopify-products.js';
import { shopifyAutoMatch } from './routes/shopify-auto-match.js';
import { migrationRunner } from './routes/migration-runner.js';
import { importLineUsers } from './routes/import-line-users.js';
import { adminBackfillSocialplus } from './routes/admin-backfill-socialplus.js';
import { adminRetention } from './routes/admin-retention.js';
import { linkBonusStats } from './routes/link-bonus-stats.js';
import { customerJourney } from './routes/customer-journey.js';
import { help } from './routes/help.js';
import { aiDraft } from './routes/ai-draft.js';
import { judgeme } from './routes/judgeme-webhook.js';
// CS Phase 1: 統合受信箱 + AIトリアージ
import { cs } from './routes/cs.js';
import { syncFaqFromSheets } from './services/cs-faq-sync.js';
import { notifyDraftBacklog } from './services/cs-slack-notify.js';
// CS Phase 2: 楽天 RMS WEB SERVICE 統合
import { rakuten } from './routes/rakuten.js';
// Rakuten メルマガ Harness
import { rakutenMailmag } from './routes/rakuten-mailmag.js';
import { checkRakutenLicenseExpiry } from './services/rakuten-license-monitor.js';
import { processLoyaltyExpirations } from './services/loyalty-expiry.js';
import { expireStaleDirectPointReservations } from './services/direct-point-redemption.js';
import { expireGifts, completeExpiredCampaigns } from '@line-crm/db';
// FERMENT: メールマーケティング拡張
import {
  emailApiRouter,
  segmentRoutes,
  shopifySegmentRoutes,
  customerRoutes,
  webhookRoutes as fermentWebhookRoutes,
  publicEmailRoutes,
  backfillRoutes,
  formAdminRoutes,
  formPublicRoutes,
  cartWebhookRoutes,
  reviewRoutes,
  reviewAdminRoutes,
  smsRoutes,
  recommendRoutes,
  insightRoutes,
  aiRoutes,
  attributionRoutes,
  analyticsRoutes,
  smsCampaignRoutes,
  phase5Routes,
  cockpitRoutes,
} from './ferment/routes/index.js';
import { detectAnomalies } from './ferment/cron-cockpit.js';
import { recomputeAllCustomerInsights } from './ferment/cron-insights.js';
import {
  recomputeChurnRisk,
  aggregateSubjectHistory,
  applyDataRetentionPolicy,
  processScheduledReports,
} from './ferment/cron-phase5.js';
import {
  selectABWinners,
  processCartReminders,
  recomputeProductAffinity,
  resetWeeklyEmailCounts,
  processScheduledSends,
} from './ferment/cron-phase4.js';
import { processScheduledEmailCampaigns } from './ferment/cron-campaigns.js';
import { processFlowDeliveries } from './ferment/cron-flows.js';
import { recomputeAllSegments, resumeSyncingShopifySegments } from './ferment/cron-segments.js';
import { sendDailySummary } from './ferment/cron-daily-summary.js';
import { processBirthdayCoupons } from './services/birthday-coupon.js';
import { fetchAndStoreLineOfficialFriendInsights } from './services/line-official-insights.js';
import { cronWatchdog } from './routes/cron-watchdog.js';
import { finishCronExecution, startCronExecution } from './services/cron-monitor.js';
import { getPendingWebhookEvents, markWebhookProcessed, markWebhookFailed, type WebhookInboxRow } from './services/webhook-inbox.js';
import { handleEvent as handleWebhookEvent } from './routes/webhook.js';

declare const __APP_VERSION__: string;
declare const __GIT_SHA__: string;
declare const __BUILD_TIME__: string;

export type Env = {
  Bindings: {
    DB: D1Database;
    IMAGES: R2Bucket;
    LINE_CHANNEL_SECRET: string;
    LINE_CHANNEL_ACCESS_TOKEN: string;
    API_KEY: string;
    LIFF_URL: string;
    LINE_CHANNEL_ID: string;
    LINE_LOGIN_CHANNEL_ID: string;
    LINE_LOGIN_CHANNEL_SECRET: string;
    WORKER_URL: string;
    CRON_WATCHDOG_TOKEN?: string;
    X_HARNESS_URL?: string;
    SHOPIFY_ADMIN_TOKEN?: string;
    // CRM週次レポート専用Shopifyトークン (apps/worker/src/routes/crm-weekly.ts で使用)
    // 既存の SHOPIFY_ADMIN_TOKEN とは別管理。理由は crm-weekly.ts のヘッダーコメント参照
    SHOPIFY_ADMIN_TOKEN_CRM?: string;
    SHOPIFY_SHOP_DOMAIN?: string;
    SHOPIFY_CLIENT_ID?: string;
    SHOPIFY_CLIENT_SECRET?: string;
    // FERMENT 追加シークレット
    RESEND_API_KEY?: string;
    RESEND_WEBHOOK_SECRET?: string;
    ANTHROPIC_API_KEY?: string;
    GEMINI_API_KEY?: string;
    OPENAI_API_KEY?: string;
    SLACK_WEBHOOK_URL?: string;
    GIFTING_SLACK_WEBHOOK_URL?: string;
    FERMENT_SHOPIFY_WEBHOOK_SECRET?: string;
    FERMENT_HMAC_SECRET?: string;
    LINK_SHOPIFY_DISABLED?: string;
    LINK_SHOPIFY_SIGNING_SECRET?: string;
    SHOPIFY_APP_PROXY_SECRET?: string;
    // 顧客向けAPIの本人確認モード: 'off' | 'log' | 'enforce'
    //   off     = 署名を検証しない（旧挙動・非常時のみ）
    //   log     = 署名を検証し、失敗は監査ログに残すが通過させる（段階導入）
    //   enforce = 署名必須（本番の目標状態）
    // 未設定時は従来の REQUIRE_CUSTOMER_SIG から導出する（後方互換）。
    CUSTOMER_SIG_MODE?: string;
    // '1' で顧客向けAPI(ポイント残高/履歴/利用/特典交換)に署名による本人確認を必須化。
    // @deprecated CUSTOMER_SIG_MODE='enforce' を使う。
    REQUIRE_CUSTOMER_SIG?: string;
    // スタッフキーの有効期限（日）。0/未設定なら無期限。
    STAFF_KEY_MAX_AGE_DAYS?: string;
    // 友だち解除から何日後にPIIを匿名化するか（既定365）
    FRIEND_PII_RETENTION_DAYS?: string;
    FERMENT_FROM_EMAIL_JP?: string;
    FERMENT_FROM_EMAIL_US?: string;
    FERMENT_FROM_NAME_JP?: string;
    FERMENT_FROM_NAME_US?: string;
    FERMENT_UNSUBSCRIBE_BASE_URL?: string;
    // CS Phase 1
    GCP_SERVICE_ACCOUNT_JSON?: string;
    GCP_PUBSUB_TOPIC?: string;
    SLACK_BOT_TOKEN?: string;
    CS_SLACK_CHANNEL_ID?: string;
    CS_FAQ_SHEET_ID?: string;
    CS_FAQ_SHEET_RANGE?: string;
    CS_GMAIL_SENDER_EMAIL?: string;
    // CS Phase 2: 楽天 RMS
    RAKUTEN_SERVICE_SECRET?: string;
    RAKUTEN_LICENSE_KEY?: string;
    // Judge.me webhook
    JUDGEME_WEBHOOK_SECRET?: string;
    // LINE AI Chatbot。顧客向けの自動返信は明示的に有効化した場合のみ動かす。
    LINE_AI_AUTOREPLY_ENABLED?: string;
    DEEPSEEK_API_KEY?: string;
    // キャンペーン付与API用の共有トークン（未設定ならAPIは503で閉じる）
    CAMPAIGN_AWARD_TOKEN?: string;
    // 受信Webhookの共通秘密（各webhookのsecretが未設定の場合に使う）
    INCOMING_WEBHOOK_SECRET?: string;
    // 期間限定ポイントの失効を有効化するフラグ（'1' でON。既定OFF）
    LIMITED_POINT_EXPIRY_ENABLED?: string;
    // eGiftの引換時にShopify 100%OFFクーポンを発行するフラグ（'1' でON。既定OFF＝手動出荷）
    EGIFT_ISSUE_COUPON?: string;
  };
  Variables: {
    staff: { id: string; name: string; role: 'owner' | 'admin' | 'staff' };
  };
};

const app = new Hono<Env>();
const buildInfo = {
  app: 'worker',
  version: __APP_VERSION__,
  commit: __GIT_SHA__,
  buildTime: __BUILD_TIME__,
};

async function ensureSystemDeploymentsTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS system_deployments (
        id TEXT PRIMARY KEY,
        app TEXT NOT NULL,
        version TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        build_time TEXT NOT NULL,
        deployed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
        note TEXT
      )`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_system_deployments_deployed_at
       ON system_deployments (deployed_at DESC)`,
    )
    .run();
}

async function recordCurrentDeployment(db: D1Database): Promise<void> {
  await ensureSystemDeploymentsTable(db);
  await db
    .prepare(
      `INSERT OR IGNORE INTO system_deployments
         (id, app, version, commit_sha, build_time, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      `${buildInfo.app}:${buildInfo.commit}:${buildInfo.buildTime}`,
      buildInfo.app,
      buildInfo.version,
      buildInfo.commit,
      buildInfo.buildTime,
      '管理画面またはAPIから稼働確認',
    )
    .run();
}

app.use('*', cors({ origin: '*' }));
app.use('*', rateLimitMiddleware);
app.use('*', authMiddleware);

app.get('/api/system/status', async (c) => {
  try {
    await recordCurrentDeployment(c.env.DB);
    const deployments = await c.env.DB
      .prepare(
        `SELECT app, version, commit_sha AS commit, build_time AS buildTime, deployed_at AS deployedAt, note
         FROM system_deployments
         ORDER BY deployed_at DESC
         LIMIT 10`,
      )
      .all<{
        app: string;
        version: string;
        commit: string;
        buildTime: string;
        deployedAt: string;
        note: string | null;
      }>();
    return c.json({
      success: true,
      data: {
        ...buildInfo,
        deployments: deployments.results,
      },
    });
  } catch (err) {
    console.error('GET /api/system/status error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

app.get('/api/system/scheduled-broadcast-health', async (c) => {
  try {
    const [latestRun, overdue] = await Promise.all([
      c.env.DB.prepare(
        `SELECT trigger_source, status, error_message, started_at, completed_at
         FROM cron_execution_logs
         WHERE job_name = 'scheduled-broadcasts'
         ORDER BY started_at DESC LIMIT 1`,
      ).first<{ trigger_source: string; status: string; error_message: string | null; started_at: string; completed_at: string | null }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS count FROM broadcasts
         WHERE status = 'scheduled' AND scheduled_at <= ?`,
      ).bind(new Date().toISOString()).first<{ count: number }>(),
    ]);
    const ageMs = latestRun ? Date.now() - new Date(latestRun.started_at).getTime() : null;
    const stale = (overdue?.count ?? 0) > 0 && (ageMs === null || ageMs > 3 * 60_000);
    return c.json({ success: true, data: {
      stale,
      overdueScheduledBroadcasts: overdue?.count ?? 0,
      latestRun: latestRun ? {
        triggerSource: latestRun.trigger_source,
        status: latestRun.status,
        errorMessage: latestRun.error_message,
        startedAt: latestRun.started_at,
        completedAt: latestRun.completed_at,
      } : null,
    } });
  } catch (error) {
    console.error('GET /api/system/scheduled-broadcast-health error:', error);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// MVP & Round 2
app.route('/', webhook);
app.route('/', friends);
app.route('/', tags);
app.route('/', scenarios);
app.route('/', broadcasts);
app.route('/', crmWeekly);
app.route('/', crmCampaignReport);
app.route('/', users);
app.route('/', lineAccounts);
app.route('/', conversions);
app.route('/', affiliates);
app.route('/', affiliateProgram);
app.route('/', egift);
app.route('/', openapi);
app.route('/', liffRoutes);
app.route('/', influencers);

// Round 3
app.route('/', webhooks);
app.route('/', calendar);
app.route('/', reminders);
app.route('/', scoring);
app.route('/', templates);
app.route('/', chats);
app.route('/', notifications);
app.route('/', stripe);
app.route('/', health);
app.route('/', emergency);
app.route('/', automations);
app.route('/', richMenus);
app.route('/', trackedLinks);
app.route('/', adPlatforms);
app.route('/', staff);
app.route('/', images);
app.route('/', loyalty);
app.route('/', rewards);
app.route('/', shop);
app.route('/', shopifyWebhooks);
app.route('/', shopifyOrders);
app.route('/', shopifyProducts);
app.route('/', shopifyAutoMatch);
app.route('/', migrationRunner);
app.route('/', importLineUsers);
app.route('/', adminBackfillSocialplus);
app.route('/', adminRetention);
app.route('/', linkBonusStats);
app.route('/', customerJourney);
app.route('/', help);
// CS Phase 1
app.route('/', cs);
// CS Phase 2: 楽天RMS
app.route('/', rakuten);
// Rakuten メルマガ Harness
app.route('/', rakutenMailmag);
// CS Phase 2: AI下書き生成
app.route('/', aiDraft);
app.route('/', emailAudience);
app.route('/', scenarioGacha);
// Judge.me webhook（同梱カードレビュー→ポイント付与）
app.route('/', judgeme);
app.route('/', cronWatchdog);

// FERMENT
app.route('/api/email', emailApiRouter);
app.route('/api/segments', segmentRoutes);
app.route('/api/shopify-segments', shopifySegmentRoutes);
app.route('/api/customers', customerRoutes);
app.route('/api/ferment/backfill', backfillRoutes);
app.route('/api/forms', formAdminRoutes);
app.route('/api/reviews', reviewAdminRoutes);
app.route('/api/sms', smsRoutes);
app.route('/api/ferment/recommend', recommendRoutes);
app.route('/api/ferment/insights', insightRoutes);
app.route('/api/ferment/phase5', phase5Routes);
app.route('/api/ferment/cockpit', cockpitRoutes);
app.route('/api/ferment/ai', aiRoutes);
app.route('/api/ferment/analytics', analyticsRoutes);
app.route('/api/sms/campaign', smsCampaignRoutes);
app.route('/forms', formPublicRoutes);
app.route('/reviews', reviewRoutes);
app.route('/webhook/shopify', cartWebhookRoutes);
app.route('/webhook/ferment-attribution', attributionRoutes);
app.route('/email', publicEmailRoutes);
app.route('/webhook', fermentWebhookRoutes);

// Short link
app.get('/r/:ref', (c) => {
  const ref = c.req.param('ref');
  const liffUrl = c.env.LIFF_URL;
  if (!liffUrl) return c.json({ error: 'LIFF_URL not configured' }, 500);
  const target = `${liffUrl}?ref=${encodeURIComponent(ref)}`;
  return c.html(`<!DOCTYPE html><html lang=\"ja\"><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>LINE Harness</title><style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:'Hiragino Sans',system-ui,sans-serif;background:#0d1117;color:#fff;display:flex;justify-content:center;align-items:center;min-height:100vh}.card{text-align:center;max-width:400px;width:90%;padding:48px 24px}h1{font-size:28px;font-weight:800;margin-bottom:8px}.sub{font-size:14px;color:rgba(255,255,255,0.5);margin-bottom:40px}.btn{display:block;width:100%;padding:18px;border:none;border-radius:12px;font-size:18px;font-weight:700;text-decoration:none;text-align:center;color:#fff;background:#06C755;transition:opacity .15s}.btn:active{opacity:.85}.note{font-size:12px;color:rgba(255,255,255,0.3);margin-top:24px;line-height:1.6}</style></head><body><div class=\"card\"><h1>LINE Harness</h1><p class=\"sub\">L社 / U社 の無料代替 OSS</p><a href=\"${target}\" class=\"btn\">LINE で体験する</a><p class=\"note\">友だち追加するだけで<br>ステップ配信・フォーム・自動返信を体験できます</p></div></body></html>`);
});

app.get('/book', (c) => c.redirect('/?page=book'));

app.notFound((c) => {
  const path = new URL(c.req.url).pathname;
  if (path.startsWith('/api/') || path === '/webhook' || path === '/docs' || path === '/openapi.json') {
    return c.json({ success: false, error: 'Not found' }, 404);
  }
  return c.notFound();
});

/**
 * webhook_inbox の未処理イベントを再処理する（1分Cronから呼ばれる）。
 * 失敗イベントは attempt_count で管理し、3回で 'failed' 固定（handleEvent内でmarkWebhookFailed）。
 */
async function reprocessPendingWebhookEvents(env: Env['Bindings']): Promise<void> {
  const pending = await getPendingWebhookEvents(env.DB, 50);
  if (pending.length === 0) return;
  console.log(`[webhook-inbox] reprocessing ${pending.length} pending events`);

  // アカウント別にLineClientをキャッシュ（再処理内で使い回す）
  const clients = new Map<string, LineClient>();
  const defaultClient = new LineClient(env.LINE_CHANNEL_ACCESS_TOKEN);

  for (const row of pending as WebhookInboxRow[]) {
    try {
      const event = JSON.parse(row.payload) as Parameters<typeof handleWebhookEvent>[2];
      let client = defaultClient;
      if (row.line_account_id) {
        const cached = clients.get(row.line_account_id);
        if (cached) {
          client = cached;
        } else {
          const account = await getLineAccounts(env.DB)
            .then((accs) => accs.find((a) => a.id === row.line_account_id));
          if (account?.channel_access_token) {
            client = new LineClient(account.channel_access_token);
            clients.set(row.line_account_id, client);
          }
        }
      }
      await handleWebhookEvent(
        env.DB,
        client,
        event,
        env.LINE_CHANNEL_ACCESS_TOKEN,
        row.line_account_id,
        env.WORKER_URL,
        env,
      );
      await markWebhookProcessed(env.DB, row.id);
    } catch (err) {
      console.error(`[webhook-inbox] reprocess failed for ${row.id}:`, err);
      await markWebhookFailed(env.DB, row.id, err);
    }
  }
}

async function buildCommonCronJobs(
  env: Env['Bindings'],
  options: { includeScheduledBroadcasts?: boolean } = {},
): Promise<Promise<void>[]> {
  const dbAccounts = await getLineAccounts(env.DB);
  // 旧データ（アカウント未設定）は既定クライアントだけで扱う。
  // 設定済みデータはそれぞれのアカウントIDで絞り込み、別アカウントのキューを取得しない。
  const jobs: Promise<void>[] = [];
  if (env.LINE_CHANNEL_ACCESS_TOKEN) {
    const lineClient = new LineClient(env.LINE_CHANNEL_ACCESS_TOKEN);
    jobs.push(processStepDeliveries(env.DB, lineClient, null, env.WORKER_URL));
    jobs.push(processReminderDeliveries(env.DB, lineClient, null));
  }
  for (const account of dbAccounts) {
    if (!account.is_active || !account.channel_access_token) continue;
    const lineClient = new LineClient(account.channel_access_token);
    jobs.push(processStepDeliveries(env.DB, lineClient, account.id, env.WORKER_URL));
    jobs.push(processReminderDeliveries(env.DB, lineClient, account.id));
  }
  if (options.includeScheduledBroadcasts !== false) {
    jobs.push(processScheduledBroadcasts(env.DB, env.LINE_CHANNEL_ACCESS_TOKEN, env.WORKER_URL));
  }
  jobs.push(checkAccountHealth(env.DB));
  jobs.push(refreshLineAccessTokens(env.DB));
  jobs.push(processLoyaltyExpirations(env.DB, { expireLimited: env.LIMITED_POINT_EXPIRY_ENABLED === '1' }).then(() => undefined));
  jobs.push(expireGifts(env.DB).then((n) => {
    if (n > 0) console.log(`[egift] expired ${n} gifts`);
  }).catch(() => {}).then(() => {}));
  // 終了日を過ぎたキャンペーンを自動で completed にする（「実施中」が残り続けるのを防ぐ）
  jobs.push(completeExpiredCampaigns(env.DB).then((n) => {
    if (n > 0) console.log(`[egift] completed ${n} campaigns`);
  }).catch(() => {}).then(() => {}));
  return jobs;
}

/**
 * 定期処理の失敗を握りつぶさず、Workerログに必ず残す。
 * 予約配信の障害を他の定期処理から切り離すためにも使う。
 */
async function runCronJob(name: string, job: Promise<void>): Promise<void> {
  try {
    await job;
  } catch (error) {
    console.error(`[cron] ${name} failed:`, error);
  }
}

/**
 * 日次ジョブの1本が固まっても、cron全体の完了記録（finishCronExecution）に
 * 到達できるようにするためのタイムアウト付き実行。
 * 時間切れでも処理自体は止められないが、実行ログが残り、次回の実行は妨げない。
 */
async function runCronJobWithTimeout(name: string, job: Promise<unknown>, timeoutMs: number): Promise<void> {
  const started = Date.now();
  try {
    await Promise.race([
      job,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs),
      ),
    ]);
    console.log(`[cron:${name}] ok (${Date.now() - started}ms)`);
  } catch (error) {
    console.error(`[cron:${name}] failed (${Date.now() - started}ms):`, error);
  }
}

/**
 * 前回の実行が「実行中」のまま残っていたら失敗として閉じる。
 * Workerのisolateが落ちると finishCronExecution に到達せず running が残り、
 * 監視（/api/system/scheduled-broadcast-health）が古い行を見続けるため。
 */
async function closeStaleCronRuns(db: D1Database, staleMinutes = 10): Promise<void> {
  const jst = (msAgo: number) =>
    new Date(Date.now() + 9 * 60 * 60 * 1000 - msAgo).toISOString().replace('Z', '+09:00');
  try {
    const result = await db
      .prepare(
        `UPDATE cron_execution_logs
         SET status = 'failed', completed_at = ?,
             error_message = COALESCE(error_message, 'stale: run did not finish (auto-closed)')
         WHERE status = 'running' AND started_at < ?`,
      )
      .bind(jst(0), jst(staleMinutes * 60_000))
      .run();
    const closed = result.meta?.changes ?? 0;
    if (closed > 0) console.warn(`[cron] closed ${closed} stale running executions`);
  } catch (error) {
    console.error('[cron] failed to close stale executions:', error);
  }
}

async function scheduled(_event: ScheduledEvent, env: Env['Bindings'], _ctx: ExecutionContext): Promise<void> {
  const cronExpr = (_event as ScheduledEvent).cron;
  let executionId: string | null = null;
  try {
    await closeStaleCronRuns(env.DB);
    executionId = await startCronExecution(env.DB, 'scheduled-broadcasts', 'cloudflare-cron', cronExpr);

  // 予約配信は分単位で拾う。Cloudflare の cron は数分の揺れが出るので、
  // 5分粒度だったハートビートを 1分粒度へ置き換える。
  if (cronExpr === '* * * * *') {
    // 予約配信を共通ジョブの準備から独立させる。
    // これまでは getLineAccounts() など共通ジョブ準備中の例外で、
    // 送信対象の予約配信まで到達しないまま Promise.allSettled で見えなくなった。
    await Promise.all([
      runCronJob(
        'scheduled-broadcasts',
        processScheduledBroadcasts(env.DB, env.LINE_CHANNEL_ACCESS_TOKEN, env.WORKER_URL)
          .then(() => undefined),
      ),
      runCronJob(
        'common-jobs',
        buildCommonCronJobs(env, { includeScheduledBroadcasts: false })
          .then((jobs) => Promise.all(jobs).then(() => undefined)),
      ),
      runCronJob('resume-syncing-shopify-segments', resumeSyncingShopifySegments(env)),
      // ポイント利用予約の自動失効（2時間）。放置予約が顧客をブロックし続けるのを防ぐ。
      runCronJob('point-reservation-expiry', expireStaleDirectPointReservations(env).then(() => undefined)),
      runCronJob('webhook-inbox-reprocess', reprocessPendingWebhookEvents(env)),
    ]);
    await finishCronExecution(env.DB, executionId);
    return;
  }

  // 予約配信は1分cronとwatchdogだけが担当する。
  // 毎時・日次cronでも同じ処理を積むと、時刻の境界で同一配信を同時取得しやすくなる。
  const jobs = await buildCommonCronJobs(env, { includeScheduledBroadcasts: false });
  if (cronExpr === '*/10 * * * *') {
    jobs.push(processScheduledEmailCampaigns(env));
    jobs.push(processFlowDeliveries(env));
  } else if (cronExpr === '0 * * * *') {
    jobs.push(recomputeAllSegments(env));
    jobs.push(
      import('./services/shopify-matching.js')
        .then(({ batchMatchAll }) => batchMatchAll(env.DB, { limit: 100 }))
        .then((r) => { if (r.matched > 0) console.log(`[auto-match] matched ${r.matched} orders`); })
        .catch((e) => console.error('[auto-match] error:', e))
    );
    // ロイヤルティポイントの整合性チェック (残高乖離 / 異常ジャンプ / cancel連発)
    // 異常検出時は SLACK_WEBHOOK_URL に通知
    jobs.push(
      import('./services/loyalty-integrity-check.js')
        .then(({ runLoyaltyIntegrityCheck }) => runLoyaltyIntegrityCheck(env))
        .then((r) => { if (r.issues.length > 0) console.log(`[loyalty-integrity] ${r.issues.length} issues detected`); })
        .catch((e) => console.error('[loyalty-integrity] error:', e))
    );
  } else if (cronExpr === '0 0 * * *') {
    jobs.push(sendDailySummary(env));
    // 配信成果のスナップショット（7日経過した配信を1日10件まで計算）。
    // 期間横断の集計を軽くするため、ここで1行に固定する。
    jobs.push(
      computePendingBroadcastOutcomes(env.DB, { limit: 10 })
        .then((r) => {
          if (r.computed > 0) console.log(`[broadcast-outcomes] computed=${r.computed}`);
          if (r.errors.length > 0) console.warn(`[broadcast-outcomes] errors=${r.errors[0]}`);
        })
        .catch((e) => console.error('[broadcast-outcomes] error:', e)),
    );

    // メール同意状態の同期（Shopify）。1日20ページ（約5,000件）ずつ進め、
    // 終わったら先頭から取り直す。全件を一度に舐めるとWorkerの制限に当たる。
    jobs.push(
      (async () => {
        const token = env.SHOPIFY_ADMIN_TOKEN;
        const shopDomain = env.SHOPIFY_SHOP_DOMAIN;
        if (!token || !shopDomain) {
          console.warn('[email-sync] skipped: SHOPIFY_ADMIN_TOKEN / SHOPIFY_SHOP_DOMAIN が未設定');
          return;
        }
        const r = await syncEmailContacts(env.DB, { shopDomain, token, maxPages: 20 });
        console.log(
          `[email-sync] pages=${r.pages} fetched=${r.fetched} upserted=${r.upserted} completed=${r.completed}` +
            (r.errors.length > 0 ? ` errors=${r.errors[0]}` : ''),
        );
      })().catch((e) => console.error('[email-sync] error:', e)),
    );
    // 送信24h経過した配信のブロック率を計算（068）
    jobs.push(
      import('./services/broadcast-block-metrics.js')
        .then(({ computeBroadcastUnfollowRates }) => computeBroadcastUnfollowRates(env.DB))
        .then((n) => { if (n > 0) console.log(`[broadcast-block-metrics] updated ${n} broadcasts`); })
        .catch((e) => console.error('[broadcast-block-metrics] error:', e)),
    );
    jobs.push(
      import('./services/customer-journey.js')
        .then(({ recomputeCustomerJourney }) => recomputeCustomerJourney(env.DB))
        .then((r) => { console.log(`[customer-journey] daily recompute: ${r.total_customers} customers, ${r.with_repeat} with F2`); })
        .catch((e) => console.error('[customer-journey] daily recompute failed:', e)),
    );
    jobs.push(
      fetchAndStoreLineOfficialFriendInsights(env.DB)
        .then((rows) => {
          if (rows.length > 0) console.log(`[line-official-insights] stored=${rows.length}`);
        })
        .catch((e) => console.error('[line-official-insights] error:', e)),
    );
    jobs.push(recomputeAllCustomerInsights(env).then(() => undefined));
    // 保持期間バッチ: 解除から365日を超えた友だちのPII（表示名・会話本文・メモ）を消す。
    // 統計用の id / タグ / ポイント残高は残す。customers は会計帳簿のため対象外。
    jobs.push(
      import('./services/retention.js')
        .then(({ runFriendRetention }) => runFriendRetention(env))
        .then((r) => {
          if (r.targetCount > 0) {
            console.log(`[retention] friend_pii target=${r.targetCount} affected=${r.affected}`);
          }
        })
        .catch((e) => console.error('[retention] friend_pii failed:', e)),
    );
    jobs.push(checkRakutenLicenseExpiry(env).then(() => undefined).catch(() => undefined));
    jobs.push(
      processBirthdayCoupons(env)
        .then((r) => {
          if (r.enabled && (r.targets > 0 || r.errors > 0)) {
            console.log(`[birthday-coupon] targets=${r.targets} issued=${r.issued} line=${r.lineSent} errors=${r.errors}`);
          }
        })
        .catch((e) => console.error('[birthday-coupon] error:', e)),
    );
    // B2: 未使用ポイント割引コードの自動返還（設定 unused_code_auto_refund_enabled='1' のときのみ動作）
    jobs.push(
      import('./services/loyalty-unused-code-sweep.js')
        .then(({ sweepUnusedPointCodes }) => sweepUnusedPointCodes(env))
        .then((r) => { if (r.enabled && (r.refunded > 0 || r.errors > 0)) console.log(`[unused-code-sweep] refunded=${r.refunded}(+${r.refundedPoints}pt) errors=${r.errors}`); })
        .catch((e) => console.error('[unused-code-sweep] error:', e)),
    );
    // SocialPLUS(旧CRM PLUS)連携の自動救済（設定 socialplus_auto_rescue_enabled='1' のときのみ動作）。
    // 旧 id-connect-line ページ経由で連携した新規顧客を毎日回収し、自社ポイントへ紐付け＋
    // 未付与ボーナス(連携300/誕生日100)を補填する（ページを自社版へ切り替えるまでの暫定運用）。
    jobs.push(
      import('./services/loyalty-socialplus-rescue.js')
        .then(({ sweepSocialplusUnlinked }) => sweepSocialplusUnlinked(env))
        .then((r) => { if (r.enabled && (r.affected > 0 || r.errors > 0)) console.log(`[socialplus-rescue] affected=${r.affected} rescued=${r.rescued}(+${r.awardedPoints}pt) linkedOnly=${r.linkedOnly} errors=${r.errors}`); })
        .catch((e) => console.error('[socialplus-rescue] error:', e)),
    );
    // 誕生日クーポン自動配信（設定 birthday_coupon_enabled='1' のときのみ動作 / mode: dryrun / test / live）。
    // 毎日 JST 9:00 に「今日が誕生日」の顧客（LINE連携済み）へ Flex push でクーポン配信。
    // 詳細: docs/BIRTHDAY_TRIGGER_DESIGN.md / 実装: services/birthday-coupon.ts
    jobs.push(
      import('./services/birthday-coupon.js')
        .then(({ processBirthdayCoupons }) => processBirthdayCoupons(env))
        .then((r) => { if (r.enabled && (r.targets > 0 || r.errors > 0)) console.log(`[birthday-coupon] mode=${r.mode} today=${r.todayMMDD} targets=${r.targets} issued=${r.issued} sent=${r.sent} already=${r.alreadyDone} errors=${r.errors}`); })
        .catch((e) => console.error('[birthday-coupon] error:', e)),
    );
  } else {
    jobs.push(processScheduledEmailCampaigns(env));
    jobs.push(processFlowDeliveries(env));
    jobs.push(detectAnomalies(env).then(() => undefined));
    jobs.push(syncFaqFromSheets(env).then(() => undefined).catch(() => undefined));
    jobs.push(checkCsDraftBacklog(env).catch(() => undefined));
  }
  // 日次cronは1本の重いジョブが固まると完了記録に到達しないため、全体にタイムアウトを付ける
  const guardedJobs = cronExpr === '0 0 * * *'
    ? jobs.map((job, index) => runCronJobWithTimeout(`daily-${index + 1}`, job, 120_000))
    : jobs;
  await Promise.allSettled(guardedJobs);
  await finishCronExecution(env.DB, executionId);
  } catch (error) {
    if (executionId) await finishCronExecution(env.DB, executionId, error).catch(() => undefined);
    console.error('[cron] scheduled handler failed:', error);
    throw error;
  }
}

async function checkCsDraftBacklog(env: Env['Bindings']): Promise<void> {
  const cutoff = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const result = await env.DB.prepare(`SELECT COUNT(*) as cnt, MIN(created_at) as oldest FROM ai_drafts WHERE status = 'pending' AND created_at < ?`).bind(cutoff).first<{ cnt: number; oldest: string | null }>();
  if (!result || result.cnt === 0) return;
  const oldestMs = result.oldest ? Date.now() - new Date(result.oldest).getTime() : 0;
  await notifyDraftBacklog(env, result.cnt, Math.floor(oldestMs / 60000));
}

export default { fetch: app.fetch, scheduled };

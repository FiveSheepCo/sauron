import {
    notificationSetupKind,
    salesReportsKind,
    testNotificationsKind,
    undeliveredNotificationsKind,
} from './appStore.ts'
import {
    aiGatewayErrorsKind,
    cloudflareInventoryKind,
    workerErrorsKind,
} from './cloudflare.ts'
import { cronRunsKind } from './cron.ts'
import { d1DatabaseKind } from './d1.ts'
import {
    emailRoutingKind,
    emailSendingKind,
    emailSendingQuotaKind,
} from './email.ts'
import { healthCheckKind } from './health.ts'
import { modelAliasesKind } from './models.ts'
import { queueKind } from './queues.ts'
import { reachabilityKind } from './reachability.ts'
import { historyKind } from './rollups.ts'
import { aiSpendKind, creditsKind, openRouterUsageKind } from './spend.ts'
import type { CheckKind } from './types.ts'
import { workersAiUsageKind } from './workersAi.ts'

/**
 * Every kind of check Sauron can run, by name. Definitions refer to a kind by this name,
 * so adding a kind here is all the scheduler and alert engine need.
 */
export const CHECK_KINDS = {
    reachability: reachabilityKind,
    health: healthCheckKind,
    appStoreSalesReports: salesReportsKind,
    appStoreNotificationSetup: notificationSetupKind,
    appStoreTestNotifications: testNotificationsKind,
    appStoreUndeliveredNotifications: undeliveredNotificationsKind,
    openRouterUsage: openRouterUsageKind,
    openRouterCredits: creditsKind,
    aiSpend: aiSpendKind,
    workerErrors: workerErrorsKind,
    aiGatewayErrors: aiGatewayErrorsKind,
    cloudflareInventory: cloudflareInventoryKind,
    queue: queueKind,
    cronRuns: cronRunsKind,
    d1Database: d1DatabaseKind,
    workersAiUsage: workersAiUsageKind,
    emailSending: emailSendingKind,
    emailRouting: emailRoutingKind,
    emailSendingQuota: emailSendingQuotaKind,
    history: historyKind,
    modelAliases: modelAliasesKind,
} satisfies Record<string, CheckKind<never>>

export type CheckKindName = keyof typeof CHECK_KINDS

/** The parameters a check kind takes. */
export type CheckParams<K extends CheckKindName> =
    (typeof CHECK_KINDS)[K] extends CheckKind<infer P> ? P : never

export type CheckKinds = Record<string, CheckKind<never>>

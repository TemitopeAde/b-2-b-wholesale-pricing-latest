// Web methods are not supported by the Astro runtime. Each exported method is a plain
// async function here, exposed over HTTP by its route in src/pages/api/.
const Permissions = { Anyone: 'Anyone', Admin: 'Admin', SiteMember: 'SiteMember' } as const;
const webMethod = <F extends (...args: any[]) => any>(_permission: string, fn: F): F => fn;
import { extendedFields } from '@wix/crm';
import { auth, monitoring } from '@wix/essentials';
import { contacts, } from '@wix/crm';
import { members } from '@wix/members';
import { collections, products, productsV3 } from '@wix/stores';
import { catalogVersioning } from '@wix/stores';
import { categories } from '@wix/categories';
import { appInstances } from "@wix/app-management";
import { billing } from "@wix/app-management";
import { discountRules } from '@wix/ecom';
import { items } from '@wix/data';
import { customFields } from '@wix/members';
import {
  type CreateUnifiedRuleInput,
  type CreateRuleResponse,
  type UpdateRuleResponse,
  type DeleteRuleResponse,
  type RuleFilters,
  type UpdateRuleInput,
  type ProductWholesalePriceResponse,
} from './types';
import { appPlans } from '@wix/app-management';
import { authorizeDashboard, WHOLESALE_APP_ID } from './wholesale/context';
import {
  getCustomerFieldKey,
  isContactWholesaleApproved,
  isMemberWholesaleApproved,
} from './wholesale/approval.server';

export const dev_mode = true;

const UPDATED_RULES_COLLECTION = '@wd-strategies/wholesale-appllication/UpdatedRules';

const MEMBER_BATCH_SIZE = 100;

class PartialRuleMutationError extends Error {
  readonly partial = true;
  constructor(message: string, readonly data: Record<string, unknown>) {
    super(message);
  }
}

async function rollbackCreatedRules(ruleIds: string[]): Promise<string[]> {
  const incomplete: string[] = [];
  for (const ruleId of ruleIds) {
    try {
      await auth.elevate(discountRules.deleteDiscountRule)(ruleId);
      await mirrorRuleDelete(ruleId);
    } catch {
      incomplete.push(ruleId);
    }
  }
  return incomplete;
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

// --- UpdatedRules mirror helpers ---

async function mirrorRuleSave(rule: any): Promise<void> {
  if (!rule?._id) throw new Error('The created rule has no ID.');
  await auth.elevate(items.save)(UPDATED_RULES_COLLECTION, rule);
}

async function mirrorRuleReplace(oldRuleId: string, newRule: any): Promise<void> {
  await mirrorRuleSave(newRule);
  await mirrorRuleDelete(oldRuleId);
}

async function mirrorRuleDelete(ruleId: string): Promise<void> {
  const result = await auth.elevate(items.query)(UPDATED_RULES_COLLECTION).eq('_id', ruleId).limit(1).find();
  if (result.items.length) await auth.elevate(items.remove)(UPDATED_RULES_COLLECTION, ruleId);
}

function ruleMetadata(input: { description?: string; accessGroups?: string[] }, previous: any = {}) {
  const legacyGroups = String(previous.offer || previous.description || '').match(/ \|\| Groups: (.*)$/)?.[1]?.split(',').map(id => id.trim()).filter(Boolean) || [];
  const accessGroups = input.accessGroups ?? (previous.accessGroups?.length ? previous.accessGroups : legacyGroups);
  const description = input.description ?? previous.description ?? (previous.offer || '').split(' || Groups: ')[0];
  return { accessGroups, description, ruleFamilyId: previous.ruleFamilyId, offer: description + (accessGroups.length ? ` || Groups: ${accessGroups.join(',')}` : '') };
}

async function getMirroredRules(): Promise<any[]> {
  let result = await auth.elevate(items.query)(UPDATED_RULES_COLLECTION).limit(100).find();
  const rules = [...result.items];
  while (result.hasNext()) { result = await result.next(); rules.push(...result.items); }
  return rules;
}

function mergeRuleFamily(rules: any[]): any {
  const first = rules[0];
  if (rules.length < 2) return first;
  const memberIds = [...new Set(rules.flatMap(rule => extractMemberIdsFromDiscountTrigger(rule.trigger)))];
  const replaceMembers = (trigger: any): any => {
    if (trigger?.triggerType === 'AND') return { ...trigger, and: { triggers: trigger.and.triggers.map(replaceMembers) } };
    if (trigger?.triggerType === 'CUSTOMER_ELIGIBILITY') return { ...trigger, customerEligibility: { eligibilityType: 'INDIVIDUAL_MEMBERS', individualMembersInfo: { memberIds } } };
    return trigger;
  };
  return { ...first, trigger: replaceMembers(first.trigger), physicalRuleIds: rules.map(rule => rule._id) };
}

// -----------------------------------

const elevatedListMembers = auth.elevate(members.listMembers);
const elevatedQueryExtendedFields = auth.elevate(
  extendedFields.queryExtendedFields,
);
const elevatedGetContact = auth.elevate(contacts.getContact);
const elevatedUpdateContact = auth.elevate(contacts.updateContact);
const elevatedFindOrCreateExtendedField = auth.elevate(extendedFields.findOrCreateExtendedField);
const elevatedGetMember = auth.elevate(members.getMember);
const elevatedGetCurrentMember = auth.elevate(members.getCurrentMember);
const elevatedQueryMembers = auth.elevate(members.queryMembers);
const elevatedQueryItems = auth.elevate(items.query);
const elevatedGetDataItem = auth.elevate(items.get);


const CONFIGURATION_COLLECTION = '@wd-strategies/wholesale-appllication/Configuration';
const EMAIL_SEND_ENDPOINT = 'https://email-relays-bice.vercel.app/sendemail';

async function sendTransactionalEmail(recipientEmail: string, subject: string, html: string) {
  const idempotencyKey = crypto.randomUUID();
  const response = await fetch(EMAIL_SEND_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipient: recipientEmail,
      email: recipientEmail,
      cc: [],
      subject,
      data: { html, attachments: [] },
      attachments: [],
      idempotencyKey,
    }),
  });

  const responseText = await response.text();
  let result: Record<string, any> = {};
  try {
    result = responseText ? JSON.parse(responseText) : {};
  } catch {
    result = {};
  }
  const emptyBody = !responseText.trim();
  if (response.status === 408 || (emptyBody && [500, 502, 504].includes(response.status))) {
    throw new Error(`Email endpoint returned ${response.status} without a response body. Delivery may have succeeded; check the inbox before retrying.`);
  }
  if (!response.ok || result.success === false) {
    throw new Error(String(result.error || result.message || `Email endpoint failed (${response.status})`));
  }
  return {
    _id: String(result.messageId || result.result?.messageId || 'accepted'),
    status: 'ACCEPTED',
  };
}
const INSTALL_GUIDE_EMAIL_SUBJECT = 'Welcome to Wholesale Pricing — Setup Guide';

const DEFAULT_NOTIFICATION_SETTINGS = {
  newQuoteRequests: true,
  customerRegistrations: true,
  approvalEmails: true,
  rejectionEmails: true,
  largeOrders: true,
  dailySummary: false,
  lowStockAlerts: true,
  priceChangeUpdates: false,
  weeklyReports: false,
  systemUpdates: true
};

type InstallGuideTracking = {
  sentInstanceIds?: string[];
  updatedDate?: Date | string;
};

const getInstallGuideEmailHTML = (): string => {
  const guideUrl = 'https://35df0f92-64f5-4260-b003-37c573f99716.usrfiles.com/ugd/35df0f_559add1403a34aa0b30f975142843015.pdf';

  return `
    <div style="font-family: Arial, sans-serif; max-width: 680px; margin: 0 auto; padding: 24px; background-color: #ffffff; color: #1f2937; line-height: 1.6;">
      <div style="background: linear-gradient(135deg, #0f62fe 0%, #8b5cf6 100%); color: #ffffff; padding: 24px; border-radius: 14px; text-align: center; margin-bottom: 24px;">
        <h1 style="margin: 0 0 10px 0; font-size: 28px;">Welcome to Wholesale Pricing</h1>
        <p style="margin: 0; font-size: 16px; opacity: 0.95;">Here’s your setup guide to get wholesale pricing live on your Wix site.</p>
      </div>

      <p style="margin: 0 0 16px 0;">Thanks for installing the app. This guide walks you through the wholesale workflow from customer applications to storefront pricing.</p>

      <div style="background-color: #eef4ff; border-left: 4px solid #0f62fe; border-radius: 10px; padding: 16px 18px; margin-bottom: 22px;">
        <strong>Important:</strong> storefront pricing now appears on native Wix product and category pages through the app’s site plugins, not through app widgets.
      </div>

      <h2 style="font-size: 20px; margin: 0 0 10px 0; color: #0f172a;">What this app helps you do</h2>
      <ul style="margin: 0 0 18px 20px; padding: 0;">
        <li style="margin-bottom: 8px;">Collect wholesale applications</li>
        <li style="margin-bottom: 8px;">Approve and manage wholesale customers</li>
        <li style="margin-bottom: 8px;">Create access groups</li>
        <li style="margin-bottom: 8px;">Set pricing rules by customer or product scope</li>
        <li style="margin-bottom: 8px;">Show wholesale prices on native Wix store pages</li>
      </ul>

      <h2 style="font-size: 20px; margin: 0 0 10px 0; color: #0f172a;">Quick setup checklist</h2>
      <ol style="margin: 0 0 18px 20px; padding: 0;">
        <li style="margin-bottom: 8px;">Review your notification settings</li>
        <li style="margin-bottom: 8px;">Add the wholesale application form if you want customers to apply on-site</li>
        <li style="margin-bottom: 8px;">Create your access groups</li>
        <li style="margin-bottom: 8px;">Approve or add wholesale customers</li>
        <li style="margin-bottom: 8px;">Create pricing rules</li>
        <li style="margin-bottom: 8px;">Confirm the site plugins are present on product and listing pages</li>
        <li style="margin-bottom: 8px;">Test the site as an eligible wholesale member</li>
      </ol>

      <h2 style="font-size: 20px; margin: 0 0 10px 0; color: #0f172a;">Storefront pricing note</h2>
      <p style="margin: 0 0 10px 0;">If the app’s site plugin is not added automatically, you’ll need to add it manually to the relevant product or category page.</p>
      <p style="margin: 0 0 22px 0;">You may also want to hide or visually replace the native retail price where it makes sense.</p>

      <div style="text-align: center; margin-bottom: 24px;">
        <a href="${guideUrl}" style="display: inline-block; background-color: #0f62fe; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 10px; font-weight: 700;">Open the full guide</a>
      </div>

      <p style="margin: 0; color: #6b7280; font-size: 13px;">Need the full version? Use the button above to open the complete setup guide.</p>
    </div>
  `;
};

async function getInstallGuideTrackingRecord(): Promise<any | null> {
  const results = await items.query(CONFIGURATION_COLLECTION)
    .eq('configType', 'install-guide-tracking')
    .limit(1)
    .find();

  return results.items.length > 0 ? results.items[0] : null;
}

export async function hasInstallGuideBeenSent(instanceId: string): Promise<boolean> {
  if (!instanceId) {
    return false;
  }

  try {
    const trackingRecord = await getInstallGuideTrackingRecord();
    const sentInstanceIds = (trackingRecord?.sentInstanceIds || []) as string[];
    return sentInstanceIds.includes(instanceId);
  } catch (error) {
    return false;
  }
}

export async function markInstallGuideSent(instanceId: string): Promise<void> {
  if (!instanceId) {
    return;
  }

  const trackingRecord = await getInstallGuideTrackingRecord();
  const sentInstanceIds = Array.isArray(trackingRecord?.sentInstanceIds)
    ? trackingRecord.sentInstanceIds
    : [];

  if (sentInstanceIds.includes(instanceId)) {
    return;
  }

  const updatedRecord: InstallGuideTracking & { _id?: string; configType: string } = {
    _id: trackingRecord?._id,
    configType: 'install-guide-tracking',
    sentInstanceIds: [...sentInstanceIds, instanceId],
    updatedDate: new Date(),
  };

  await items.save(CONFIGURATION_COLLECTION, updatedRecord, {
    suppressHooks: false,
  });
}

const REVIEW_PROMPT_CONFIG_TYPE = 'review-prompt';
const REVIEW_PROMPT_SNOOZE_DAYS = 14;

export type ReviewPromptAction = 'reviewed' | 'dismissed' | 'snoozed';

export type ReviewPromptState = {
  status: ReviewPromptAction;
  snoozedUntil?: string | null;
};

async function getReviewPromptRecord(): Promise<any | null> {
  const results = await elevatedQueryItems(CONFIGURATION_COLLECTION)
    .eq('configType', REVIEW_PROMPT_CONFIG_TYPE)
    .limit(1)
    .find();

  return results.items.length > 0 ? results.items[0] : null;
}

export const getReviewPromptState = webMethod(
  Permissions.Anyone,
  async (): Promise<ReviewPromptState | null> => {
    const record = await getReviewPromptRecord();
    if (!record?.status) return null;

    const snoozedUntil = record.snoozedUntil ? new Date(record.snoozedUntil).toISOString() : null;
    return { status: record.status, snoozedUntil };
  }
);

export const updateReviewPromptState = webMethod(
  Permissions.Anyone,
  async (action: ReviewPromptAction): Promise<ReviewPromptState> => {
    if (action !== 'reviewed' && action !== 'dismissed' && action !== 'snoozed') {
      throw new Error(`Invalid review prompt action: ${action}`);
    }

    const record = await getReviewPromptRecord();
    const snoozedUntil = action === 'snoozed'
      ? new Date(Date.now() + REVIEW_PROMPT_SNOOZE_DAYS * 24 * 60 * 60 * 1000)
      : null;

    await auth.elevate(items.save)(CONFIGURATION_COLLECTION, {
      _id: record?._id,
      configType: REVIEW_PROMPT_CONFIG_TYPE,
      status: action,
      snoozedUntil,
      updatedDate: new Date(),
    }, {
      suppressHooks: false,
    });

    return { status: action, snoozedUntil: snoozedUntil?.toISOString() ?? null };
  }
);

export async function sendInstallGuideEmail(recipientEmail: string) {
  const htmlContent = getInstallGuideEmailHTML();
  try {
    const data = await sendTransactionalEmail(recipientEmail, INSTALL_GUIDE_EMAIL_SUBJECT, htmlContent);

    return {
      success: true,
      recipientEmail,
      subject: INSTALL_GUIDE_EMAIL_SUBJECT,
      data,
    };
  } catch (error: any) {
    return {
      success: false,
      recipientEmail,
      subject: INSTALL_GUIDE_EMAIL_SUBJECT,
      error: error?.message || 'Unknown error',
    };
  }
}


async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientSystemError(error: unknown): boolean {
  const message = String(error || '').toLowerCase();
  return (
    message.includes('system error') ||
    message.includes('rate limit') ||
    message.includes('too many requests') ||
    message.includes('timeout') ||
    message.includes('temporar') ||
    message.includes('econnreset') ||
    message.includes('503') ||
    message.includes('429')
  );
}

async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  attempts = 3
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const retryable = isTransientSystemError(error);
      if (!retryable || attempt === attempts) {
        throw error;
      }
      await sleep(150 * attempt);
    }
  }
  throw lastError;
}

async function fetchProductById(id: string) {
  const elevatedGetProductV1 = auth.elevate(products.getProduct);
  const elevatedGetProductV3 = auth.elevate(productsV3.getProduct);

  return withRetry(`fetchProductById:${id}`, async () => {
    // 1. Try V1 API
    try {
      const response = await elevatedGetProductV1(id);
      if (response && response.product) {
        return response.product;
      }
    } catch (_) {
      // V1 failed — continue to V3
    }

    // 2. Try V3 API
    const product = await elevatedGetProductV3(id);
    if (product) return product;
    throw new Error(`Product not found in V1 or V3 | productId=${id}`);
  });
}

export const getProductById = webMethod(
  Permissions.Anyone,
  async (id: string) => fetchProductById(id)
);

type UpdatedRuleRecord = {
  _id?: string;
  name?: string;
  active?: boolean;
  activeTimeInfo?: {
    start?: string | Date;
    end?: string | Date;
  };
  discounts?: {
    values?: Array<{
      discountType?: 'PERCENTAGE' | 'FIXED_AMOUNT' | 'FIXED_PRICE';
      percentage?: number;
      fixedAmount?: string;
      fixedPrice?: string;
      specificItemsInfo?: {
        scopes?: Array<{
          type?: string;
          catalogItemFilter?: {
            catalogItemIds?: string[];
          };
          customFilter?: {
            params?: {
              collectionIds?: string[];
            };
          };
        }>;
      };
    }>;
  };
  trigger?: {
    triggerType?: string;
    customerEligibility?: {
      individualMembersInfo?: {
        memberIds?: string[];
      };
    };
    itemQuantityRange?: {
      from?: number;
    };
    subtotalRange?: {
      from?: string;
    };
    and?: {
      triggers?: Array<any>;
    };
  };
};

function isRuleActiveNow(rule: UpdatedRuleRecord): boolean {
  if (rule.active === false) return false;

  const start = rule.activeTimeInfo?.start ? new Date(rule.activeTimeInfo.start) : null;
  const end = rule.activeTimeInfo?.end ? new Date(rule.activeTimeInfo.end) : null;
  const now = new Date();

  if (start && !Number.isNaN(start.getTime()) && start > now) return false;
  if (end && !Number.isNaN(end.getTime()) && end < now) return false;

  return true;
}

function flattenTriggers(trigger: any): any[] {
  if (!trigger) return [];
  if (trigger.triggerType === 'AND' && Array.isArray(trigger.and?.triggers)) {
    return trigger.and.triggers.flatMap((nested: any) => flattenTriggers(nested));
  }
  return [trigger];
}

// Must match the id the wholesale-pricing discount trigger service plugin lists.
const WHOLESALE_TRIGGER_ID = 'wholesale-pricing';

function isWholesaleGate(trigger: any): boolean {
  return trigger?.triggerType === 'CUSTOM' && trigger.customTrigger?._id === WHOLESALE_TRIGGER_ID;
}

function hasWholesaleGate(trigger: any): boolean {
  return flattenTriggers(trigger).some(isWholesaleGate);
}

/**
 * Every rule this app writes must AND the wholesale custom trigger with its other conditions.
 * Without it, Wix applies the discount to anyone who meets the qty/subtotal range (or to
 * everyone when no trigger is set), so retail shoppers saw wholesale prices at checkout.
 */
function buildGatedTrigger(triggers: any[]): any {
  const others = triggers.filter(trigger => trigger && !isWholesaleGate(trigger));
  const gate = { triggerType: 'CUSTOM', customTrigger: { _id: WHOLESALE_TRIGGER_ID, appId: WHOLESALE_APP_ID } };
  return others.length === 0 ? gate : { triggerType: 'AND', and: { triggers: [...others, gate] } };
}

function extractEligibleMemberIds(rule: UpdatedRuleRecord): string[] {
  return flattenTriggers(rule.trigger)
    .filter((trigger) => trigger?.triggerType === 'CUSTOMER_ELIGIBILITY')
    .flatMap((trigger) => trigger?.customerEligibility?.individualMembersInfo?.memberIds || []);
}

function extractThresholds(rule: UpdatedRuleRecord): ProductWholesalePriceResponse['thresholds'] {
  const triggers = flattenTriggers(rule.trigger);
  const quantityTrigger = triggers.find((trigger) => trigger?.triggerType === 'ITEM_QUANTITY_RANGE');
  const subtotalTrigger = triggers.find((trigger) => trigger?.triggerType === 'SUBTOTAL_RANGE');

  return {
    minQuantity: quantityTrigger?.itemQuantityRange?.from,
    minSubtotal: subtotalTrigger?.subtotalRange?.from
      ? parseFloat(subtotalTrigger.subtotalRange.from)
      : undefined,
  };
}

function getRuleScopeDetails(rule: UpdatedRuleRecord) {
  const scopes = rule.discounts?.values?.[0]?.specificItemsInfo?.scopes || [];
  const productIds = scopes
    .filter((scope) => scope?.type === 'CATALOG_ITEM')
    .flatMap((scope) => scope?.catalogItemFilter?.catalogItemIds || []);
  const categoryIds = scopes
    .filter((scope) => scope?.type === 'CUSTOM_FILTER')
    .flatMap((scope) => scope?.customFilter?.params?.collectionIds || []);

  let scopeType: 'product' | 'category' | 'global' = 'global';
  const hasGlobalCatalogScope = scopes.some(
    (scope) =>
      scope?.type === 'CATALOG_ITEM' &&
      Array.isArray(scope?.catalogItemFilter?.catalogItemIds) &&
      scope.catalogItemFilter.catalogItemIds.length === 0
  );

  if (productIds.length > 0) {
    scopeType = 'product';
  } else if (categoryIds.length > 0) {
    scopeType = 'category';
  } else if (hasGlobalCatalogScope) {
    scopeType = 'global';
  }

  return { scopeType, productIds, categoryIds };
}

function calculateWholesalePrice(basePrice: number, rule: UpdatedRuleRecord): { price?: number; type?: ProductWholesalePriceResponse['discountType']; value?: number } {
  const discount = rule.discounts?.values?.[0];
  if (!discount?.discountType) {
    return {};
  }

  if (discount.discountType === 'PERCENTAGE') {
    const percentage = Number(discount.percentage || 0);
    return {
      price: Math.max(0, basePrice - (basePrice * percentage) / 100),
      type: 'PERCENTAGE',
      value: percentage,
    };
  }

  if (discount.discountType === 'FIXED_AMOUNT') {
    const fixedAmount = Number(discount.fixedAmount || 0);
    return {
      price: Math.max(0, basePrice - fixedAmount),
      type: 'FIXED_AMOUNT',
      value: fixedAmount,
    };
  }

  if (discount.discountType === 'FIXED_PRICE') {
    const fixedPrice = Number(discount.fixedPrice || 0);
    return {
      price: Math.max(0, fixedPrice),
      type: 'FIXED_PRICE',
      value: fixedPrice,
    };
  }

  return {};
}

async function getAllUpdatedRules(): Promise<UpdatedRuleRecord[]> {
  const PAGE_SIZE = 100;
  let result: any = await elevatedQueryItems(UPDATED_RULES_COLLECTION).limit(PAGE_SIZE).find();
  const allItems: UpdatedRuleRecord[] = [...(result.items || [])];

  while (result.hasNext && result.hasNext()) {
    result = await result.next();
    allItems.push(...(result.items || []));
  }

  if (allItems.length === 0) {
  }

  return allItems;
}

type CurrencyResolutionDetails = {
  productCurrencyCandidates: Record<string, unknown>;
  productCurrency: string | null;
  siteCurrency: string | null;
  resolvedCurrency: string;
  fallbackSource: 'product' | 'site' | 'default';
};

function tryNormalizeCurrencyCode(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

async function resolveCurrencyDetails(
  product: any,
  siteCurrencyOverride?: string | null
): Promise<CurrencyResolutionDetails> {
  const productCurrencyCandidates: Record<string, unknown> = {
    priceDataCurrency: product?.priceData?.currency,
    priceDataCurrencyCode: product?.priceData?.currencyCode,
    priceCurrency: product?.price?.currency,
    priceCurrencyCode: product?.price?.currencyCode,
    currency: product?.currency,
    currencyCode: product?.currencyCode,
    convertedPriceDataCurrency: product?.convertedPriceData?.currency,
    convertedPriceDataCurrencyCode: product?.convertedPriceData?.currencyCode,
  };

  const productCurrency =
    tryNormalizeCurrencyCode(productCurrencyCandidates.priceDataCurrency) ||
    tryNormalizeCurrencyCode(productCurrencyCandidates.priceDataCurrencyCode) ||
    tryNormalizeCurrencyCode(productCurrencyCandidates.priceCurrency) ||
    tryNormalizeCurrencyCode(productCurrencyCandidates.priceCurrencyCode) ||
    tryNormalizeCurrencyCode(productCurrencyCandidates.currency) ||
    tryNormalizeCurrencyCode(productCurrencyCandidates.currencyCode) ||
    tryNormalizeCurrencyCode(productCurrencyCandidates.convertedPriceDataCurrency) ||
    tryNormalizeCurrencyCode(productCurrencyCandidates.convertedPriceDataCurrencyCode);

  const siteCurrency = normalizeCurrencyCode(siteCurrencyOverride);
  const resolvedCurrency = siteCurrency;
  const fallbackSource: CurrencyResolutionDetails['fallbackSource'] = 'site';

  return {
    productCurrencyCandidates,
    productCurrency,
    siteCurrency,
    resolvedCurrency,
    fallbackSource,
  };
}

type WholesalePriceResolveContext = {
  memberId?: string;
  /** When true, skip session lookup and use memberId as-is */
  trustMemberId?: boolean;
  /** When true, skip re-checking contact customer=wholesale (batch already verified) */
  isApproved?: boolean;
  rules?: UpdatedRuleRecord[];
  product?: any;
  siteCurrency?: string | null;
};

function coercePriceNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[^0-9.-]/g, ''));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  if (value && typeof value === 'object') {
    const asAny = value as Record<string, unknown>;
    return (
      coercePriceNumber(asAny.amount) ||
      coercePriceNumber(asAny.value) ||
      coercePriceNumber(asAny.price) ||
      coercePriceNumber(asAny.minValue) ||
      coercePriceNumber(asAny.min)
    );
  }

  return 0;
}

function extractProductBasePrice(product: any): number {
  const candidates: unknown[] = [
    product?.priceData?.price,
    product?.priceData?.discountedPrice,
    product?.convertedPriceData?.price,
    product?.convertedPriceData?.discountedPrice,
    product?.price?.price,
    product?.price?.discountedPrice,
    product?.price?.value,
    product?.price?.amount,
    product?.price?.actualPrice?.amount,
    product?.price?.actualPrice,
    typeof product?.price === 'number' || typeof product?.price === 'string' ? product?.price : null,
    product?.actualPriceRange?.minValue?.amount,
    product?.actualPriceRange?.minValue,
    product?.actualPriceRange?.min?.amount,
    product?.actualPriceRange?.min,
    product?.priceRange?.minValue?.amount,
    product?.priceRange?.minValue,
    product?.variantsInfo?.variants?.[0]?.price?.actualPrice?.amount,
    product?.variantsInfo?.variants?.[0]?.price?.actualPrice,
    product?.variantsInfo?.variants?.[0]?.price?.compareAtPrice?.amount,
    product?.variants?.[0]?.variant?.priceData?.price,
    product?.variants?.[0]?.variant?.priceData?.discountedPrice,
    product?.variants?.[0]?.price?.actualPrice?.amount,
    product?.variants?.[0]?.priceData?.price,
  ];

  for (const candidate of candidates) {
    const price = coercePriceNumber(candidate);
    if (price > 0) {
      return price;
    }
  }

  return 0;
}

function formatCurrencyAmount(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
    }).format(amount);
  } catch (error) {
    throw new Error(`Unable to format amount with currency ${currency}.`);
  }
}

function normalizeCurrencyCode(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('A valid Wix site currency code is required.');
  }

  const currency = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new Error('A valid three-letter currency code is required.');
  }

  return currency;
}

function extractMemberIdFromCurrentMember(currentMember: unknown): string | undefined {
  return (
    (currentMember as any)?.member?.id ||
    (currentMember as any)?.member?._id ||
    (currentMember as any)?.id ||
    (currentMember as any)?._id ||
    (currentMember as any)?.member?.contactId ||
    undefined
  );
}

async function resolveCurrentMemberId(memberIdOverride?: string): Promise<{
  memberId?: string;
  source: 'session' | 'override' | 'none';
}> {
  const normalizedOverride = typeof memberIdOverride === 'string' ? memberIdOverride.trim() : '';
  if (normalizedOverride) {
    const token = await auth.getTokenInfo();
    if (token.subjectType === 'APP') {
      if (!token.active || !token.siteId || !token.instanceId || (token.subjectId !== WHOLESALE_APP_ID && token.clientId !== WHOLESALE_APP_ID)) {
        throw new Error('A trusted app context is required to calculate a member price.');
      }
      return { memberId: normalizedOverride, source: 'override' };
    }
    if (token.subjectType === 'USER') {
      authorizeDashboard(token);
      return { memberId: normalizedOverride, source: 'override' };
    }
    // Site visitors/members can't choose whose price they get — ignore the override
    // and fall through to the session member below.
  }
  const currentMember = await members.getCurrentMember({ fieldsets: ['FULL'] }).catch(() => null);
  const sessionMemberId = extractMemberIdFromCurrentMember(currentMember);
  if (sessionMemberId) return { memberId: sessionMemberId, source: 'session' };

  return { memberId: undefined, source: 'none' };
}

async function resolveProductWholesalePrice(
  productId: string,
  context: WholesalePriceResolveContext = {}
): Promise<ProductWholesalePriceResponse> {
  let memberId: string | undefined = context.memberId;
  try {

    if (!context.trustMemberId || !memberId) {
      const resolvedMember = await resolveCurrentMemberId(context.memberId);
      memberId = resolvedMember.memberId;
    } else {
    }

    if (!memberId) {
      return {
        eligible: false,
        hasWholesalePrice: false,
        reason: 'no_member',
      };
    }

    const resolvedMemberId: string = memberId;

    // Always require approved wholesale status (customer=wholesale), even when trustMemberId is set.
    if (context.isApproved !== true) {
      const approved = await isMemberWholesaleApproved(resolvedMemberId);
      if (!approved) {
        return {
          eligible: false,
          hasWholesalePrice: false,
          reason: 'not_approved',
        };
      }
    }

    let product = context.product;
    let basePrice = extractProductBasePrice(product);
    let loadedFromCatalog = Boolean(context.product);

    // Catalog list payloads (especially V3) often omit variant prices — fetch full product then.
    if (!basePrice) {
      product = await fetchProductById(productId);
      basePrice = extractProductBasePrice(product);
      loadedFromCatalog = false;
    }

    const collectionIds: string[] = (product as any)?.collectionIds || (product as any)?.collections || [];

    if (!basePrice) {
      return {
        eligible: true,
        hasWholesalePrice: false,
        reason: 'missing_base_price',
      };
    }

    const allRules = context.rules || (await getAllUpdatedRules());
    if (allRules.length === 0) {
      return {
        eligible: false,
        hasWholesalePrice: false,
        reason: 'no_rules',
      };
    }

    if (!context.rules) {
      allRules.forEach((rule) => {
        const scope = getRuleScopeDetails(rule);
        const ruleMemberIds = extractEligibleMemberIds(rule);
      });
    }

    const matchingRules = allRules
      .filter(isRuleActiveNow)
      .map((rule) => ({ rule, scope: getRuleScopeDetails(rule), memberIds: extractEligibleMemberIds(rule) }))
      .filter(({ rule, memberIds }) => {
        const matchesMember = memberIds.includes(resolvedMemberId);
        return matchesMember;
      })
      .filter(({ scope }) => {
        if (scope.scopeType === 'product') {
          const matchesProduct = scope.productIds.includes(productId);
          return matchesProduct;
        }
        if (scope.scopeType === 'category') {
          const matchesCategory = scope.categoryIds.some((categoryId) => collectionIds.includes(categoryId));
          return matchesCategory;
        }
        return true;
      });

    const selectedMatch =
      matchingRules.find(({ scope }) => scope.scopeType === 'product') ||
      matchingRules.find(({ scope }) => scope.scopeType === 'category') ||
      matchingRules.find(({ scope }) => scope.scopeType === 'global');

    if (!selectedMatch) {
      return {
        eligible: false,
        hasWholesalePrice: false,
        reason: 'no_matching_rule',
      };
    }

    const priceResult = calculateWholesalePrice(basePrice, selectedMatch.rule);

    if (priceResult.price === undefined) {
      return {
        eligible: true,
        hasWholesalePrice: false,
        reason: 'no_calculable_price',
      };
    }

    const currencyDetails = await resolveCurrencyDetails(product, context.siteCurrency);
    const formattedWholesalePrice = formatCurrencyAmount(
      priceResult.price,
      currencyDetails.resolvedCurrency
    );
    const formattedRetailPrice = formatCurrencyAmount(
      basePrice,
      currencyDetails.resolvedCurrency
    );
    return {
      eligible: true,
      hasWholesalePrice: true,
      wholesalePrice: priceResult.price,
      formattedWholesalePrice,
      retailPrice: basePrice,
      formattedRetailPrice,
      ruleName: selectedMatch.rule.name,
      discountType: priceResult.type,
      discountValue: priceResult.value,
      thresholds: extractThresholds(selectedMatch.rule),
    };
  } catch (error) {
    return {
      eligible: false,
      hasWholesalePrice: false,
      reason: `error:${String(error)}`,
    };
  }
}

// The price a retail shopper pays: the sale price when there is one, otherwise the regular price.
function extractRetailDisplayPrice(product: any): number {
  const salePrice = [
    product?.priceData?.discountedPrice,
    product?.convertedPriceData?.discountedPrice,
    product?.price?.discountedPrice,
    product?.actualPriceRange?.minValue?.amount,
  ].map(coercePriceNumber).find(price => price > 0);
  return salePrice || extractProductBasePrice(product);
}

// Visitors without a wholesale price (guests, retail customers, or wholesale customers with no
// matching rule) can be shown the store's retail price instead, when the product page plugin asks for it.
async function withRetailPrice(
  productId: string,
  siteCurrency: string,
  result: ProductWholesalePriceResponse
): Promise<ProductWholesalePriceResponse> {
  try {
    const product = await fetchProductById(productId);
    const price = extractRetailDisplayPrice(product);
    if (!price) return result;
    const { resolvedCurrency } = await resolveCurrencyDetails(product, siteCurrency);
    return { ...result, retailPrice: price, formattedRetailPrice: formatCurrencyAmount(price, resolvedCurrency) };
  } catch (error) {
    console.warn(`[getProductWholesalePrice] retail price unavailable for product ${productId}`, error);
    return result;
  }
}

export const getProductWholesalePrice = webMethod(
  Permissions.Anyone,
  async (
    productId: string,
    currencyCode: string,
    memberIdOverride?: string | null,
    includeRetailPrice: boolean = false
  ): Promise<ProductWholesalePriceResponse> => {
    const siteCurrency = normalizeCurrencyCode(currencyCode);
    const result = await resolveProductWholesalePrice(productId, {
      memberId: memberIdOverride || undefined,
      siteCurrency,
    });
    // The retail lookup costs an extra product fetch, so it only runs when the plugin's toggle is on.
    return result.hasWholesalePrice || !includeRetailPrice ? result : withRetailPrice(productId, siteCurrency, result);
  }
);

function extractProductSlugValue(product: any): string | undefined {
  const slugCandidates = [
    product?.slug,
    product?.seoData?.slug,
    product?.seoData?.slug?.value,
    product?.seoData?.slug?.slug,
    product?.productPageUrl,
    product?.productPageUrl?.path,
    product?.productPageUrl?.value,
    product?.link?.url,
    product?.handle,
    product?.urlPart,
  ];

  for (const candidate of slugCandidates) {
    if (typeof candidate !== 'string') {
      continue;
    }

    let trimmedCandidate = candidate.trim();
    if (!trimmedCandidate) {
      continue;
    }

    try {
      trimmedCandidate = decodeURIComponent(trimmedCandidate);
    } catch {
      // Keep the original value when a legacy product contains malformed encoding.
    }

    if (trimmedCandidate.includes('/')) {
      const sanitizedCandidate = trimmedCandidate.replace(/\/+$/, '');
      const pathSegments = sanitizedCandidate.split('/').filter(Boolean);
      const lastSegment = pathSegments[pathSegments.length - 1];
      if (lastSegment) {
        return lastSegment;
      }
    }

    return trimmedCandidate;
  }

  return undefined;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function serializeError(error: unknown): string {
  if (error instanceof Error) {
    return safeStringify({
      name: error.name,
      message: error.message,
      stack: error.stack,
    });
  }

  return safeStringify(error);
}

function extractProductFromSlugLookup(response: any): any | null {
  if (!response) {
    return null;
  }

  if (response.product) {
    return response.product;
  }

  if (response._id || response.id) {
    return response;
  }

  return null;
}

async function getCatalogVersionLabel(): Promise<string | null> {
  try {
    const elevatedGetCatalogVersion = auth.elevate(catalogVersioning.getCatalogVersion);
    const response = await elevatedGetCatalogVersion();
    return response?.catalogVersion || null;
  } catch (error) {
    return null;
  }
}

// Console logs from web methods don't reach Sentry, so report lookup misses
// explicitly. The message is constant so Sentry groups them into one issue.
function reportMissingSlugs(details: {
  catalogVersion: string | null;
  requestedCount: number;
  missingSlugs: string[];
  lookupErrors: Record<string, string>;
  elapsedMs: number;
}): void {
  try {
    const client = monitoring.getMonitoringClient();
    client?.captureMessage('[Wholesale] Product slug lookup returned missing slugs', {
      level: 'warning',
      tags: {
        area: 'wholesale-slug-lookup',
        catalogVersion: details.catalogVersion || 'unknown',
        allMissing: String(details.missingSlugs.length === details.requestedCount),
        hasLookupErrors: String(Object.keys(details.lookupErrors).length > 0),
      },
      contexts: {
        slugLookup: {
          catalogVersion: details.catalogVersion || 'unknown',
          requestedCount: details.requestedCount,
          missingCount: details.missingSlugs.length,
          missingSlugs: details.missingSlugs.slice(0, 50),
          lookupErrors: Object.fromEntries(Object.entries(details.lookupErrors).slice(0, 20)),
          elapsedMs: details.elapsedMs,
        },
      },
    });
  } catch {
    // Monitoring must never break pricing.
  }
}

/**
 * Resolve only the requested slugs instead of paging the entire catalog.
 * Full-catalog loads time out on large stores (~14s empty result).
 */
async function fetchProductsBySlugs(slugs: string[]): Promise<{
  slugToProduct: Map<string, any>;
  catalogVersion: string | null;
  foundCount: number;
  missingSlugs: string[];
  lookupErrors: Record<string, string>;
  elapsedMs: number;
}> {
  const startedAt = Date.now();
  const normalizedSlugs = Array.from(
    new Set(
      (Array.isArray(slugs) ? slugs : [])
        .map((slug) => String(slug || '').trim().toLowerCase())
        .filter(Boolean)
    )
  );

  const slugToProduct = new Map<string, any>();
  const lookupErrors: Record<string, string> = {};
  if (normalizedSlugs.length === 0) {
    return {
      slugToProduct,
      catalogVersion: null,
      foundCount: 0,
      missingSlugs: [],
      lookupErrors,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const catalogVersion = await getCatalogVersionLabel();
  console.info(`[Wholesale] Product slug lookup started | catalogVersion=${catalogVersion || 'unknown'} | requestedCount=${normalizedSlugs.length} | requestedSlugs=${JSON.stringify(normalizedSlugs)}`);

  // Key by the requested slug as well as the product's own slug: the stored
  // slug can differ slightly from the URL segment the storefront sends.
  const addProduct = (product: any, requestedSlug?: string) => {
    if (!product) {
      return;
    }
    const productId = product?._id || product?.id;
    if (!productId) {
      return;
    }
    if (requestedSlug && !slugToProduct.has(requestedSlug)) {
      slugToProduct.set(requestedSlug, product);
    }
    const productSlug = extractProductSlugValue(product)?.toLowerCase();
    if (productSlug && !slugToProduct.has(productSlug)) {
      slugToProduct.set(productSlug, product);
    }
  };

  const lookupV1 = async (slugsToLookup: string[]) => {
    const elevatedQueryProducts = auth.elevate(products.queryProducts);
    for (const slug of slugsToLookup) {
      let primaryLookupError: unknown = null;
      try {
        const { items } = await (elevatedQueryProducts() as any)
          .eq('slug', slug)
          .limit(1)
          .find();
        const product = items?.[0];
        if (product) {
          addProduct(product, slug);
        }
        console.info(`[Wholesale] V1 product slug lookup result | slug=${slug} | lookupField=slug | found=${Boolean(product)} | productId=${product?._id || product?.id || 'none'} | resolvedSlug=${product ? extractProductSlugValue(product) || 'none' : 'none'} | itemCount=${items?.length || 0}`);
        if (product) {
          continue;
        }
      } catch (error) {
        primaryLookupError = error;
      }

      // Some older catalogs expose the URL path rather than a direct slug.
      try {
        const { items } = await (elevatedQueryProducts() as any)
          .eq('productPageUrl.path', slug)
          .limit(1)
          .find();
        const product = items?.[0];
        if (product) {
          addProduct(product, slug);
        } else if (primaryLookupError) {
          lookupErrors[slug] = [lookupErrors[slug], `v1: ${serializeError(primaryLookupError)}`]
            .filter(Boolean)
            .join(' | ');
        }
        console.info(`[Wholesale] V1 product slug lookup result | slug=${slug} | lookupField=productPageUrl.path | found=${Boolean(product)} | productId=${product?._id || product?.id || 'none'} | itemCount=${items?.length || 0} | primaryLookupError=${primaryLookupError ? serializeError(primaryLookupError) : 'none'}`);
      } catch (slugError) {
        lookupErrors[slug] = [lookupErrors[slug], `v1: ${serializeError(primaryLookupError)}`, `v1 fallback: ${serializeError(slugError)}`]
          .filter(Boolean)
          .join(' | ');
        console.warn(`[Wholesale] V1 product slug lookup failed | slug=${slug} | primaryLookupError=${primaryLookupError ? serializeError(primaryLookupError) : 'none'} | fallbackLookupError=${serializeError(slugError)}`);
      }
    }
  };

  // Every elevated SDK call costs a token lookup plus the request itself, so per-slug
  // lookups blew the Worker's subrequest limit on category pages ("Too many subrequests").
  // Resolve slugs with one `in` query per chunk; per-slug lookups are only a capped fallback.
  const QUERY_CHUNK = 100;
  const MAX_PER_SLUG_FALLBACKS = 5;

  const lookupBatched = async (
    label: 'v1' | 'v3',
    queryChunk: (chunk: string[]) => Promise<any[]>,
  ) => {
    const pending = normalizedSlugs.filter((slug) => !slugToProduct.has(slug));
    for (let i = 0; i < pending.length; i += QUERY_CHUNK) {
      const chunk = pending.slice(i, i + QUERY_CHUNK);
      try {
        const items = await queryChunk(chunk);
        for (const product of items || []) {
          const productSlug = extractProductSlugValue(product)?.toLowerCase();
          addProduct(product, productSlug && chunk.includes(productSlug) ? productSlug : undefined);
        }
        console.info(`[Wholesale] ${label.toUpperCase()} batched slug query | requested=${chunk.length} | returned=${items?.length || 0}`);
      } catch (error) {
        const message = `${label} batch: ${serializeError(error)}`;
        chunk.forEach((slug) => {
          lookupErrors[slug] = [lookupErrors[slug], message].filter(Boolean).join(' | ');
        });
        console.warn(`[Wholesale] ${label.toUpperCase()} batched slug query failed | requested=${chunk.length} | error=${serializeError(error)}`);
      }
    }
  };

  const fallbackSlugs = () =>
    normalizedSlugs.filter((slug) => !slugToProduct.has(slug)).slice(0, MAX_PER_SLUG_FALLBACKS);

  try {
    // Unknown catalog version (e.g. getCatalogVersion failed) → try V3 first,
    // then fall back to V1 for anything still missing.
    if (catalogVersion === 'V3_CATALOG' || !catalogVersion) {
      const elevatedQueryV3 = auth.elevate(productsV3.queryProducts);
      await lookupBatched('v3', async (chunk) => {
        const result: any = await (elevatedQueryV3() as any).in('slug', chunk).limit(chunk.length).find();
        return result?.items || [];
      });

      const elevatedGetBySlug = auth.elevate(productsV3.getProductBySlug);
      const remainingV3 = fallbackSlugs();
      const SLUG_BATCH = 5;

      for (let i = 0; i < remainingV3.length; i += SLUG_BATCH) {
        const batch = remainingV3.slice(i, i + SLUG_BATCH);
        const batchStartedAt = Date.now();
        const results = await Promise.all(
          batch.map(async (slug) => {
            try {
              const response = await elevatedGetBySlug(slug);
              const product = extractProductFromSlugLookup(response);
              return {
                slug,
                product,
                error: null as string | null,
                responseKeys: response && typeof response === 'object' ? Object.keys(response) : [],
              };
            } catch (error) {
              return {
                slug,
                product: null,
                error: serializeError(error),
                responseKeys: [],
              };
            }
          })
        );

        results.forEach(({ slug, product, error, responseKeys }) => {
          if (product) {
            addProduct(product, slug);
          } else if (error) {
            lookupErrors[slug] = `v3: ${error}`;
          }
          console.info(`[Wholesale] V3 product slug lookup result | slug=${slug} | found=${Boolean(product)} | productId=${product?._id || product?.id || 'none'} | resolvedSlug=${product ? extractProductSlugValue(product) || 'none' : 'none'} | responseKeys=${JSON.stringify(responseKeys)} | error=${error || 'none'}`);
          if (!product) {
          }
        });
      }
    }

    if (catalogVersion !== 'V3_CATALOG') {
      const elevatedQueryV1 = auth.elevate(products.queryProducts);
      await lookupBatched('v1', async (chunk) => {
        const result: any = await (elevatedQueryV1() as any).in('slug', chunk).limit(chunk.length).find();
        return result?.items || [];
      });

      const remaining = fallbackSlugs();
      if (remaining.length > 0) {
        await lookupV1(remaining);
      }
    }
  } catch (error) {
    throw error;
  }

  const missingSlugs = normalizedSlugs.filter((slug) => !slugToProduct.has(slug));

  if (missingSlugs.length > 0) {
    reportMissingSlugs({
      catalogVersion,
      requestedCount: normalizedSlugs.length,
      missingSlugs,
      lookupErrors,
      elapsedMs: Date.now() - startedAt,
    });
  }

  console.info(`[Wholesale] Product slug lookup completed | catalogVersion=${catalogVersion || 'unknown'} | requestedCount=${normalizedSlugs.length} | foundCount=${normalizedSlugs.length - missingSlugs.length} | missingSlugs=${JSON.stringify(missingSlugs)} | elapsedMs=${Date.now() - startedAt}`);

  return {
    slugToProduct,
    catalogVersion,
    foundCount: normalizedSlugs.length - missingSlugs.length,
    missingSlugs,
    lookupErrors,
    elapsedMs: Date.now() - startedAt,
  };
}

export const getWholesalePricesBySlugs = webMethod(
  Permissions.Anyone,
  async (
    slugs: string[],
    currencyCode: string,
    memberIdOverride?: string
  ): Promise<Record<string, ProductWholesalePriceResponse>> => {
    const startedAt = Date.now();
    const siteCurrency = normalizeCurrencyCode(currencyCode);
    const normalizedSlugs = Array.from(
      new Set(
        (Array.isArray(slugs) ? slugs : [])
          .map((slug) => String(slug || '').trim().toLowerCase())
          .filter(Boolean)
      )
    );

    if (normalizedSlugs.length === 0) {
      return {};
    }

    try {
      // Resolve shared batch context once to avoid parallel API storms on live.
      // Timed separately so large-catalog sites show which step fails/timeouts.
      const memberStartedAt = Date.now();
      const resolvedMember = await resolveCurrentMemberId(memberIdOverride);

      // Anonymous / unqualified visitors never get wholesale prices — skip catalog entirely.
      if (!resolvedMember.memberId) {
        const response = Object.fromEntries(
          normalizedSlugs.map((slug) => [
            slug,
            {
              eligible: false,
              hasWholesalePrice: false,
              reason: 'no_member',
            } as ProductWholesalePriceResponse,
          ])
        );
        return response;
      }

      const approvalStartedAt = Date.now();
      const isApproved = await isMemberWholesaleApproved(resolvedMember.memberId);

      if (!isApproved) {
        const response = Object.fromEntries(
          normalizedSlugs.map((slug) => [
            slug,
            {
              eligible: false,
              hasWholesalePrice: false,
              reason: 'not_approved',
            } as ProductWholesalePriceResponse,
          ])
        );
        return response;
      }

      const rulesStartedAt = Date.now();
      let allRules: UpdatedRuleRecord[] = [];
      try {
        allRules = await getAllUpdatedRules();
      } catch (error) {
        throw error;
      }

      const productsLookup = await fetchProductsBySlugs(normalizedSlugs);
      const slugToProduct = productsLookup.slugToProduct;

      console.info(`[Wholesale] Wholesale slug pricing lookup summary | catalogVersion=${productsLookup.catalogVersion || 'unknown'} | requestedCount=${normalizedSlugs.length} | foundCount=${productsLookup.foundCount} | missingSlugs=${JSON.stringify(productsLookup.missingSlugs)} | memberResolved=${Boolean(resolvedMember.memberId)} | approved=${isApproved}`);

      if (allRules.length > 0) {
        allRules.forEach((rule) => {
          const scope = getRuleScopeDetails(rule);
          const ruleMemberIds = extractEligibleMemberIds(rule);
        });
      }

      // Resolve in small batches to avoid live API rate limits when catalog omits prices.
      const BATCH_SIZE = 3;
      const responseEntries: Array<readonly [string, ProductWholesalePriceResponse]> = [];

      for (let i = 0; i < normalizedSlugs.length; i += BATCH_SIZE) {
        const slugBatch = normalizedSlugs.slice(i, i + BATCH_SIZE);
        const batchIndex = Math.floor(i / BATCH_SIZE) + 1;
        const batchStartedAt = Date.now();

        const batchEntries = await Promise.all(
          slugBatch.map(async (slug) => {
            const product = slugToProduct.get(slug);
            const productId = product?._id || product?.id;

            if (!productId) {
              console.warn(`[Wholesale] Slug has no resolved product ID | slug=${slug} | catalogVersion=${productsLookup.catalogVersion || 'unknown'}`);
              return [
                slug,
                {
                  eligible: false,
                  hasWholesalePrice: false,
                  reason: 'slug_not_found',
                  catalogVersion: productsLookup.catalogVersion || 'unknown',
                  lookupError: productsLookup.lookupErrors[slug] || 'none',
                } as ProductWholesalePriceResponse,
              ] as const;
            }

            try {
              const priceStartedAt = Date.now();
              const priceResponse = await resolveProductWholesalePrice(productId, {
                memberId: resolvedMember.memberId,
                trustMemberId: true,
                isApproved: true,
                rules: allRules,
                product,
                siteCurrency,
              });
              return [
                slug,
                priceResponse || {
                  eligible: false,
                  hasWholesalePrice: false,
                  reason: 'empty_price_response',
                },
              ] as const;
            } catch (error) {
              return [
                slug,
                {
                  eligible: false,
                  hasWholesalePrice: false,
                  reason: `error:${String(error)}`,
                } as ProductWholesalePriceResponse,
              ] as const;
            }
          })
        );

        responseEntries.push(...batchEntries);
      }

      const response = Object.fromEntries(responseEntries);
      return response;
    } catch (error) {
      console.error(`[Wholesale] getWholesalePricesBySlugs failed | slugCount=${normalizedSlugs.length} | elapsedMs=${Date.now() - startedAt} | error=${serializeError(error)}`);
      return {};
    }
  }
);

export const updateProductById = webMethod(
  Permissions.Anyone,
  async (id: string, updateData: { name?: string; description?: string; price?: number }) => {
    try {
      // Try V1 update
      const updatePayload: any = { product: { _id: id } };
      if (updateData.name !== undefined) updatePayload.product.name = updateData.name;
      if (updateData.description !== undefined) updatePayload.product.description = updateData.description;
      if (updateData.price !== undefined) {
        updatePayload.product.priceData = { price: updateData.price };
      }

      const response = await products.updateProduct(id, updatePayload.product);
      return { success: true, product: response.product };
    } catch (v1Error) {
      try {
        const v3Payload: any = { _id: id };
        if (updateData.name !== undefined) v3Payload.name = updateData.name;
        if (updateData.description !== undefined) v3Payload.description = updateData.description;
        if (updateData.price !== undefined) v3Payload.priceData = { price: updateData.price };

        const product = await productsV3.updateProduct(id, v3Payload);
        return { success: true, product };
      } catch (v3Error) {
        throw v3Error;
      }
    }
  }
);

export const createOrGetExtendedField = webMethod(
  Permissions.Anyone,
  async (displayName: string, dataType: 'TEXT' | 'NUMBER' | 'DATE' | 'URL' = 'TEXT') => {
    try {

      const result = await elevatedFindOrCreateExtendedField(displayName, dataType);
      return {
        success: true,
        isNewField: result.newField,
        message: result.newField
          ? `Successfully created new extended field: ${displayName}`
          : `Extended field already exists: ${displayName}`
      };
    } catch (error: any) {

      // Handle specific error cases
      if (error.statusCode === 429 || error.errorCode === 'FIELDS_QUOTA_EXCEEDED') {
        throw new Error('Custom fields quota exceeded (max 100 fields)');
      }

      throw new Error(`Failed to create extended field: ${error.message || 'Unknown error'}`);
    }
  }
);

export const getMemberDetails = webMethod(
  Permissions.Admin,
  async (memberId) => {
    try {
      // Use the 'FULL' fieldset to retrieve all member data, including contact details
      const options = {
        fieldsets: ['FULL' as const]
      };

      const member = await elevatedGetMember(memberId, options);

      // Custom fields are located in member.contact.customFields
      // The key for the custom field is defined in the Contacts Extended Fields API


      return member;
    } catch (error) {
      throw error;
    }
  }
);

export const createCustomField = webMethod(
  Permissions.Anyone,
  async () => {
    const displayName = 'customer';
    const dataType = 'TEXT';
    try {
      const field = await elevatedFindOrCreateExtendedField(displayName, dataType);
      return field;
    } catch (error) {
      throw error;
    }
  }
);

export const createMemberCustomField = webMethod(Permissions.Anyone, async () => {
  const field = {
    name: "customer",
    fieldType: "TEXT" as const
  };

  try {
    const newCustomField = await customFields.createCustomField(field);
    return newCustomField;
  } catch (error) {
  }
})

export const updateContact = webMethod(
  Permissions.Anyone,
  async (contactId: string, revision: number, customerType: string) => {
    try {
      const customerFieldKey = await getCustomerFieldKey();

      const info = {
        extendedFields: {
          items: {
            [customerFieldKey]: customerType
          }
        }
      };

      // updateContact takes revision as second parameter, not in options
      const updatedContact = await elevatedUpdateContact(contactId, info, revision);

      return updatedContact;

    } catch (error) {
      throw error;
    }
  }
);

export const isContactWholesale = webMethod(
  Permissions.Anyone,
  async (contactId: string) => {
    try {
      return await isContactWholesaleApproved(contactId);
    } catch (error) {
      return false;
    }
  }
);

export async function ExtendedFields() {
  try {
    const queryResults = await elevatedQueryExtendedFields().find();

    const items = queryResults.items;
    return items;
  } catch (error) {
  }
}

export const getExtendedFieldsForMember = webMethod(Permissions.Anyone, async (contactId) => {
  try {
    const contact = await elevatedGetContact(contactId, {
      fieldsets: ['EXTENDED']
    });

    // List all extended field keys
    if (contact.info?.extendedFields?.items) {
      Object.entries(contact.info.extendedFields.items).forEach(([key, value]) => {
      });
    }

    return contact.info?.extendedFields?.items;
  } catch (error) {
  }
});

const elevatedQueryContacts = auth.elevate(contacts.queryContacts);
const elevatedCreateContact = auth.elevate(contacts.createContact);

/**
 * Centralized helper to execute contact queries with consistent pagination,
 * plain-text search, and safety guards.
 */
async function executeContactQuery(params: {
  filter?: any;
  search?: string;
  limit?: number;
  offset?: number;
  sortField?: string;
  sortOrder?: 'ASC' | 'DESC';
  fieldsets?: ('BASIC' | 'COMMUNICATION_DETAILS' | 'EXTENDED' | 'FULL')[];
}) {
  const { filter, search, limit = 50, offset = 0, sortField, sortOrder, fieldsets = ['EXTENDED'] } = params;

  // queryContacts() returns a query builder, not results. Options are spread into
  // the request payload at runtime, so fieldsets/search are passed through here.
  const options: any = { fieldsets };
  const searchStr = String(search ?? '').trim();
  if (searchStr) options.search = searchStr;

  console.log('[executeContactQuery] request', JSON.stringify({ filter, options, limit, offset, sortField, sortOrder }));

  let query: any = await elevatedQueryContacts(options);
  console.log('[executeContactQuery] builder type', typeof query, 'has find:', typeof query?.find);

  for (const [field, condition] of Object.entries(filter || {})) {
    if (condition && typeof condition === 'object' && '$in' in (condition as any)) {
      query = query.in(field, (condition as any).$in);
    } else if (condition && typeof condition === 'object' && '$eq' in (condition as any)) {
      query = query.eq(field, (condition as any).$eq);
    } else {
      query = query.eq(field, condition);
    }
  }

  if (sortField) {
    query = sortOrder === 'DESC' ? query.descending(sortField) : query.ascending(sortField);
  }

  let result: any;
  try {
    result = await query.limit(Math.min(limit, 1000)).skip(offset).find();
  } catch (error: any) {
    // SDK errors reference themselves via `runtimeError`; a plain JSON.stringify
    // throws and masks the real error.
    console.error(
      '[executeContactQuery] find() failed',
      error?.message,
      error?.details ? safeStringify(error.details) : serializeError(error)
    );
    throw error;
  }

  console.log('[executeContactQuery] response', JSON.stringify({
    itemCount: result?.items?.length ?? 0,
    totalCount: result?.totalCount,
    resultKeys: result ? Object.keys(result) : null,
  }));

  return {
    contacts: result.items || [],
    pagingMetadata: { total: result.totalCount },
  };
}

/**
 * Centralized helper to fetch ALL contacts matching a query by automatically
 * handling pagination until all results are retrieved.
 */
async function fetchAllContacts(params: {
  filter?: any;
  search?: string;
  sortField?: string;
  sortOrder?: 'ASC' | 'DESC';
  fieldsets?: ('BASIC' | 'COMMUNICATION_DETAILS' | 'EXTENDED' | 'FULL')[];
}) {
  const PAGE_SIZE = 1000;
  let allContacts: any[] = [];
  let offset = 0;
  let total = Infinity;

  while (allContacts.length < total) {
    const result = await executeContactQuery({
      ...params,
      limit: PAGE_SIZE,
      offset,
    });

    const page = result.contacts || [];
    allContacts = allContacts.concat(page);
    total = result.pagingMetadata?.total ?? allContacts.length;
    offset += page.length;

    if (page.length < PAGE_SIZE) break;
  }

  return allContacts;
}

export const getWholesaleContacts = webMethod(
  Permissions.Anyone,
  async () => {
    try {
      const CUSTOMER_FIELD_KEY = await getCustomerFieldKey();
      const allContacts = await fetchAllContacts({ fieldsets: ['EXTENDED'] });
      const wholesaleContacts = allContacts.filter((contact: any) => {
        const normalizedContact = contact?.contact || contact;
        const fields = normalizedContact?.info?.extendedFields?.items || normalizedContact?.extendedFields?.items || {};
        return String(fields[CUSTOMER_FIELD_KEY] ?? '') === 'wholesale';
      });
      return wholesaleContacts;
    } catch (error: any) {
      throw new Error(error?.message || 'Failed to fetch wholesale contacts');
    }
  }
);

/**
 * Search wholesale contacts using the API's native plain-text search.
 * `search` is matched against: info.name.first, info.name.last,
 *   info.emails.email, info.phones.phone
 * An empty search string returns all wholesale contacts.
 */
export const searchWholesaleContacts = webMethod(
  Permissions.Anyone,
  async (search: string, sortField?: string, sortOrder?: 'ASC' | 'DESC') => {
    try {
      const CUSTOMER_FIELD_KEY = await getCustomerFieldKey();
      const allContacts = await fetchAllContacts({
        search,
        sortField,
        sortOrder,
        fieldsets: ['EXTENDED']
      });
      const wholesaleContacts = allContacts.filter((contact: any) => {
        const normalizedContact = contact?.contact || contact;
        const fields = normalizedContact?.info?.extendedFields?.items || normalizedContact?.extendedFields?.items || {};
        return String(fields[CUSTOMER_FIELD_KEY] ?? '') === 'wholesale';
      });
      return wholesaleContacts;
    } catch (error: any) {
      throw new Error(error?.message || 'Failed to search wholesale contacts');
    }
  }
);

export const getAllContacts = webMethod(
  Permissions.Anyone,
  async (
    page: number = 1,
    limit: number = 50,
    search: string = '',
    sortField?: string,
    sortOrder?: 'ASC' | 'DESC'
  ) => {
    try {
      const offset = (page - 1) * limit;

      const result = await executeContactQuery({
        search,
        limit,
        offset,
        sortField,
        sortOrder,
        fieldsets: ['FULL']
      });

      const contacts = result.contacts || [];
      const total = result.pagingMetadata?.total ?? contacts.length;

      return {
        contacts,
        totalCount: total,
        page,
        limit,
      };
    } catch (error) {
      throw error;
    }
  }
);

export const getContactsByCustomerStatus = webMethod(
  Permissions.Anyone,
  async (status: string) => {
    try {
      const CUSTOMER_FIELD_KEY = await getCustomerFieldKey();
      const filter = { [`info.extendedFields.${CUSTOMER_FIELD_KEY}`]: status };

      const allContacts = await fetchAllContacts({ filter, fieldsets: ['EXTENDED'] });
      return allContacts;
    } catch (error) {
      throw error;
    }
  }
);

const elevatedListExtendedFields = auth.elevate(extendedFields.listExtendedFields);
// export const listAllExtendedFields = webMethod(
//   Permissions.Anyone,
//   async () => {
//     try {
//       const fields = await elevatedListExtendedFields();

//       if (!fields.extendedFields || fields.extendedFields.length === 0) {
//         return fields;
//       }

//       // Log each field with all details
//       fields.extendedFields.forEach((field: any) => {
//       });

//       return fields;
//     } catch (error) {
//       throw error;
//     }
//   }
// );


export const getContact = webMethod(
  Permissions.Anyone,
  async (id: string) => {
    try {
      const contact = await elevatedGetContact(id, {
        fieldsets: ['EXTENDED'] // Include extended fields in the response
      });
      return contact;
    } catch (error) {
      throw error;
    }
  }
);

/**
 * Resolve a Wix contact from the email captured on a wholesale application.
 * Applications created before contactId was persisted only contain the email,
 * so approval must not silently stop when that legacy shape is encountered.
 */
export const findContactByEmail = webMethod(
  Permissions.Anyone,
  async (email: string) => {
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!normalizedEmail) {
      throw new Error('A valid customer email is required to find the contact.');
    }

    // Contacts may store the email with its original casing, so try both forms.
    const candidates = Array.from(new Set([normalizedEmail, email.trim()]));
    console.log('[findContactByEmail] input', JSON.stringify({ email, candidates }));

    const result = await executeContactQuery({
      filter: { 'primaryInfo.email': { '$in': candidates } },
      limit: 10,
      fieldsets: ['EXTENDED'],
    });

    const contacts = (result as any)?.contacts || [];
    console.log('[findContactByEmail] matches', JSON.stringify(
      contacts.map((c: any) => ({ id: c?._id, email: c?.primaryInfo?.email, revision: c?.revision }))
    ));

    if (!contacts.length) {
      // Diagnostic: check whether the contact exists but is not matched by the email filter.
      try {
        const probe = await executeContactQuery({ search: normalizedEmail, limit: 10, fieldsets: ['BASIC'] });
        console.log('[findContactByEmail] search probe', JSON.stringify(
          (probe.contacts || []).map((c: any) => ({
            id: c?._id,
            primaryEmail: c?.primaryInfo?.email,
            emails: c?.info?.emails?.items?.map((e: any) => e?.email),
          }))
        ));
      } catch (probeError: any) {
        console.error('[findContactByEmail] search probe failed', probeError?.message);
      }
    }

    return contacts[0] || null;
  }
);

/**
 * Resolve the contact for a wholesale application, creating one when the
 * applicant has no contact yet (e.g. they applied while logged out). When they
 * later sign up with the same email, Wix links the new member to this contact,
 * so the wholesale status set on approval carries over.
 */
export const findOrCreateContactForApplication = webMethod(
  Permissions.Anyone,
  async (application: { email: string; contactName?: string; businessName?: string; phone?: string }) => {
    const rawEmail = typeof application?.email === 'string' ? application.email.trim() : '';
    const normalizedEmail = rawEmail.toLowerCase();
    if (!normalizedEmail) {
      throw new Error('A valid customer email is required to find or create the contact.');
    }

    const candidates = Array.from(new Set([normalizedEmail, rawEmail]));
    const existing = await executeContactQuery({
      filter: { 'primaryInfo.email': { '$in': candidates } },
      limit: 1,
      fieldsets: ['EXTENDED'],
    });
    if (existing.contacts.length) {
      console.log('[findOrCreateContactForApplication] found existing contact', existing.contacts[0]?._id);
      return { contact: existing.contacts[0], created: false };
    }

    const [first, ...rest] = String(application.contactName ?? '').trim().split(/\s+/).filter(Boolean);
    const info: any = {
      name: { first: first || undefined, last: rest.join(' ') || undefined },
      emails: { items: [{ tag: 'MAIN', email: normalizedEmail }] },
    };
    if (application.businessName?.trim()) info.company = application.businessName.trim();
    if (application.phone?.trim()) info.phones = { items: [{ tag: 'MAIN', phone: application.phone.trim() }] };

    const created = await elevatedCreateContact(info, { allowDuplicates: false });
    const createdId = created?.contact?._id;
    console.log('[findOrCreateContactForApplication] created contact', createdId);
    if (!createdId) {
      throw new Error(`Could not create a Wix contact for ${normalizedEmail}.`);
    }

    // Re-read with EXTENDED fields so the caller gets the same shape as getContact().
    const contact = await elevatedGetContact(createdId, { fieldsets: ['EXTENDED'] });
    return { contact, created: true };
  }
);

export const getAllMembers = webMethod(
  Permissions.Anyone,
  async () => {
    const allMembers: any[] = [];
    const pageSize = 100;

    // Wix doesn't document a page cap, so advance by what was actually returned.
    while (true) {
      const currentPage = await elevatedListMembers({
        fieldsets: ["FULL"],
        paging: { limit: pageSize, offset: allMembers.length },
      });
      const page = currentPage.members || [];
      allMembers.push(...page);
      const total = currentPage.metadata?.total;
      if (page.length === 0 || (typeof total === 'number' && allMembers.length >= total)) break;
    }

    return allMembers;
  }
);

export const findMemberByContactId = webMethod(
  Permissions.Admin,
  async (contactId: string) => {
    if (!contactId) return null;
    const result: any = await elevatedQueryMembers(
      { filter: { contactId: { $eq: contactId } }, paging: { limit: 1 } },
      { fieldsets: ["FULL"] }
    );
    return result.members?.[0] || null;
  }
);

export const getMembersByIds = webMethod(
  Permissions.Anyone,
  async (memberIds: string[], limit?: number, offset: number = 0) => {
    if (!memberIds || memberIds.length === 0) return { members: [], total: 0, failedCount: 0 };
    const options = { fieldsets: ["FULL" as const] };
    const uniqueIds = [...new Set(memberIds)];
    // Paginate over the ID list itself, then query in chunks: the members filter
    // parser rejects $in lists longer than MEMBER_BATCH_SIZE values.
    const pageIds = limit !== undefined ? uniqueIds.slice(offset, offset + limit) : uniqueIds.slice(offset);
    const allMembers: any[] = [];
    const failedIds: string[] = [];
    let diagnosed = 0;
    const describe = (error: any) => {
      const details = error?.details?.applicationError;
      return `${error?.message || String(error)}${details?.code ? ` | code=${details.code}` : ''}${error?.details?.requestId ? ` | requestId=${error.details.requestId}` : ''}`;
    };
    const queryChunk = (chunk: string[]) => elevatedQueryMembers(
      { filter: { "_id": { "$in": chunk } }, paging: { limit: chunk.length } },
      options
    );
    const chunks = chunkArray(pageIds, MEMBER_BATCH_SIZE);
    console.log(`[getMembersByIds] looking up ${pageIds.length} member ID(s) in ${chunks.length} batch(es)`);
    for (const [index, chunk] of chunks.entries()) {
      // One failed batch must not fail the whole list: retry once, then skip it and report.
      let result: any;
      try {
        result = await queryChunk(chunk);
      } catch (firstError) {
        console.warn(`[getMembersByIds] batch ${index + 1}/${chunks.length} failed, retrying: ${describe(firstError)}`);
        try {
          result = await queryChunk(chunk);
        } catch (error) {
          console.error(`[getMembersByIds] batch ${index + 1}/${chunks.length} skipped: ${describe(error)}`);
          failedIds.push(...chunk);
          continue;
        }
      }
      allMembers.push(...(result.members || []));
      const foundIds = new Set((result.members || []).map((member: any) => member._id));
      const missingIds = chunk.filter(id => !foundIds.has(id));
      console.log(
        `[getMembersByIds] batch ${index + 1}/${chunks.length}: requested ${chunk.length}, found ${foundIds.size}` +
        ` (query total ${result.metadata?.total ?? 'n/a'})${missingIds.length ? ` | missing ${missingIds.length}` : ''}`
      );
      // Diagnose 3 missing IDs per request (not per batch, to keep large rules fast):
      // a member the query skipped, a contact-only ID, or nothing at all.
      for (const id of missingIds.slice(0, 3 - diagnosed)) {
        diagnosed++;
        const member: any = await elevatedGetMember(id, { fieldsets: ['FULL'] } as any).catch((error: any) => ({ error: describe(error) }));
        const contact: any = await elevatedGetContact(id).catch((error: any) => ({ error: describe(error) }));
        console.log(
          `[getMembersByIds] missing ${id} | getMember: ${member?.error ? `not found (${member.error})` : `FOUND, status=${member?.status}`}` +
          ` | getContact: ${contact?.error ? `not found (${contact.error})` : 'FOUND'}`
        );
      }
    }
    console.log(`[getMembersByIds] done | found ${allMembers.length} of ${pageIds.length}${failedIds.length ? ` | ${failedIds.length} not loaded (failed batches)` : ''}`);
    return {
      members: allMembers,
      total: limit !== undefined ? uniqueIds.length : allMembers.length,
      failedCount: failedIds.length,
    };
  }
);

async function loadAllProductsV1() {
  const startedAt = Date.now();
  let allProducts: any[] = [];
  let hasMore = true;
  let skip = 0;
  const limit = 100;
  let page = 0;

  while (hasMore) {
    page += 1;
    const pageStartedAt = Date.now();
    const { items, totalCount } = await products.queryProducts()
      .limit(limit)
      .skip(skip)
      .find();

    allProducts = allProducts.concat(items);
    skip += limit;
    hasMore = totalCount !== undefined ? allProducts.length < totalCount : items.length === limit;
  }

  return allProducts;
}

async function loadAllProductsV3() {
  const startedAt = Date.now();
  let allProducts: any[] = [];
  const limit = 100;
  let page = 1;

  let result = await productsV3.queryProducts().limit(limit).find();
  allProducts = allProducts.concat(result.items);

  while (result.hasNext()) {
    page += 1;
    const pageStartedAt = Date.now();
    result = await result.next();
    allProducts = allProducts.concat(result.items);
  }

  return allProducts;
}

async function loadAllProductsCategoryV3() {
  const response = await productsV3.getAllProductsCategory();
  return response.categoryId;
}

async function loadAllProductsCategoryV1() {
  const elevatedQueryCollections = auth.elevate(collections.queryCollections);
  const response = await elevatedQueryCollections();
  return response;
}

async function resolveCatalogLogic() {
  const startedAt = Date.now();
  try {
    const elevatedGetCatalogVersion = auth.elevate(catalogVersioning.getCatalogVersion);
    const response = await elevatedGetCatalogVersion();

    if (response.catalogVersion === "V1_CATALOG") {
      const catalogProducts = await loadAllProductsV1();
      const collections = await loadAllProductsCategoryV1();
      return {
        products: catalogProducts,
        collections,
        catalogVersion: "V1_CATALOG"
      };
    } else if (response.catalogVersion === "V3_CATALOG") {
      const catalogProducts = await loadAllProductsV3();
      const collections = await loadAllProductsCategoryV3();
      return {
        products: catalogProducts,
        collections,
        catalogVersion: "V3_CATALOG"
      };
    } else {
      return [];
    }
  } catch (error) {
    throw error;
  }
}

export const fetchAllProductsV1 = webMethod(
  Permissions.Anyone,
  async () => loadAllProductsV1()
);

export const fetchAllProductsV3 = webMethod(
  Permissions.Anyone,
  async () => loadAllProductsV3()
);

export const getAllProductsCategoryV3 = webMethod(
  Permissions.Anyone,
  async () => loadAllProductsCategoryV3()
);

export const checkCatalogVersion = webMethod(
  Permissions.Anyone,
  async () => {
    try {
      const elevatedGetCatalogVersion = auth.elevate(catalogVersioning.getCatalogVersion);
      const response = await elevatedGetCatalogVersion();
      await resolveCatalogLogic();

      return response.catalogVersion;
    } catch (error) {
      throw error;
    }
  }
);

export const handleCatalogLogic = webMethod(
  Permissions.Anyone,
  async () => resolveCatalogLogic()
);

export const getCategoryName = webMethod(
  Permissions.Anyone,
  async (categoryId: string) => {
    const elevatedGetCategory = auth.elevate(categories.getCategory);
    const treeReference = {
      appNamespace: '@wix/stores',
      treeKey: null
    };

    try {
      const response = await elevatedGetCategory("17195c06-ba0e-4007-afc6-109c31fe11f1", treeReference);
      return response.name;
    } catch (error) {
      throw error;
    }
  }
);

export const getAllProductsCategoryV1 = webMethod(
  Permissions.Anyone,
  async () => loadAllProductsCategoryV1()
);

export const getAppInstance = webMethod(
  Permissions.Anyone,
  async () => {
    try {
      const elevatedGetAppInstance = auth.elevate(appInstances.getAppInstance);
      const response = await elevatedGetAppInstance();

      return response;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error))
        .replace(/https?:\/\/\S+/g, '[url]');
      console.error(`[AppInstance] getAppInstance failed | message=${message}`);
      throw new Error(`Unable to load app instance: ${message}`);
    }
  }
);

export const getUpgradeUrl = webMethod(
  Permissions.Anyone,
  async (productId, selectedPlan) => {
    try {
      const elevatedGetUrl = auth.elevate(billing.getUrl);
      const response = await elevatedGetUrl(productId, {
        billingCycle: selectedPlan
      });

      return response;
    } catch (error) {
      throw error;
    }
  }
);

export const saveConfiguration = webMethod(Permissions.Anyone, async (configData) => {
  try {
    if (!configData || !configData.notificationSettings) {
      throw new Error('Invalid configuration data');
    }

    const current = await getConfiguration();
    const dataToSave = {
      ...current,
      notificationSettings: { ...DEFAULT_NOTIFICATION_SETTINGS, ...current?.notificationSettings, ...configData.notificationSettings },
      emailTemplates: configData.emailTemplates ?? current?.emailTemplates,
      // Optional VIES auto-approval: { autoApprove: boolean, defaultCountry: string }.
      vatSettings: configData.vatSettings ?? current?.vatSettings,
      updatedDate: new Date(),
    };

    return await auth.elevate(items.save)(CONFIGURATION_COLLECTION, dataToSave, {
      suppressHooks: false
    });

  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Failed to save configuration: ${error.message}`);
    }
    throw new Error('Failed to save configuration: Unknown error');
  }
});

export const getConfiguration = webMethod(Permissions.Anyone, async () => {
  try {
    const results = await auth.elevate(items.query)(CONFIGURATION_COLLECTION)
      .isNotEmpty('notificationSettings')
      .limit(1)
      .descending('_updatedDate')
      .find();

    return results.items.length > 0 ? results.items[0] : null;

  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Failed to retrieve configuration: ${error.message}`);
    }
    throw new Error('Failed to retrieve configuration: Unknown error');
  }
});

export const resetConfigurationToDefaults = webMethod(Permissions.Anyone, async () => {
  try {


    const defaultConfig = {
      ...await getConfiguration(),
      notificationSettings: DEFAULT_NOTIFICATION_SETTINGS,
      updatedDate: new Date(),
      updatedBy: 'system-reset'
    };

    return await auth.elevate(items.save)(CONFIGURATION_COLLECTION, defaultConfig, {
      suppressHooks: false
    });

  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Failed to reset configuration: ${error.message}`);
    }
    throw new Error('Failed to reset configuration: Unknown error');
  }
});

export const getNotificationSetting = webMethod(Permissions.Anyone, async (settingKey) => {
  try {
    const config = await getConfiguration();

    const settings = config?.notificationSettings || DEFAULT_NOTIFICATION_SETTINGS;

    return settingKey in settings ? settings[settingKey] : false;

  } catch (error) {
    return false; // Fail-safe return
  }
});

export const updateNotificationSetting = webMethod(Permissions.Anyone, async (settingKey, value) => {
  try {
    let config = await getConfiguration();

    const updatedConfig: any = {
      ...config,
      notificationSettings: config?.notificationSettings || { ...DEFAULT_NOTIFICATION_SETTINGS },
      updatedDate: new Date(),
      updatedBy: 'system'
    };

    updatedConfig.notificationSettings[settingKey] = value;

    if (config && config._id) {
      updatedConfig._id = config._id;
    }

    return await auth.elevate(items.save)(CONFIGURATION_COLLECTION, updatedConfig, {
      suppressHooks: false
    });

  } catch (error) {
    if (error instanceof Error) {
      throw new Error(`Failed to save configuration: ${error.message}`);
    }
    throw new Error('Failed to save configuration: Unknown error');
  }
});

export const getCurrentMember = webMethod(
  Permissions.Anyone,
  async () => {
    try {
      const member = await members.getCurrentMember({ fieldsets: ['FULL'] });
      return member;
    } catch {
      // Not logged in as a member (Wix answers 403 "Missing site member id"): no member.
    }
  }
)

// Member changes go through setRuleFamilyMembers so the quantity/subtotal triggers and the
// wholesale gate survive (replacing the whole trigger used to drop them), and only changed pieces are rewritten.
async function getDiscountRuleMemberIds(ruleId: string): Promise<string[]> {
  const response = await getUnifiedRule(ruleId);
  if (!response.success) throw new Error(response.error);
  return extractMemberIdsFromDiscountTrigger(response.data.trigger);
}

function setDiscountRuleMembers(ruleId: string, memberIds: string[]) {
  return setRuleFamilyMembers(ruleId, memberIds);
}

// Add or update members to an existing discount rule
export const addMembersToDiscountRule = webMethod(
  Permissions.Anyone,
  async (ruleId: string, memberIds: string[]) => {
    try {
      const result = await setDiscountRuleMembers(ruleId, memberIds);
      return {
        success: true,
        changedPieces: result.changedPieces
      };
    } catch (error) {
      throw new Error(`Failed to add members to discount rule: ${(error as Error).message}`);
    }
  }
);

export const createUnifiedRule = webMethod(
  Permissions.Admin,
  async (ruleData: CreateUnifiedRuleInput): Promise<CreateRuleResponse> => {
    const createdIds: string[] = [];
    try {
      const metadata = { ...ruleMetadata(ruleData), ruleFamilyId: crypto.randomUUID() };
      const {
        name,
        type = 'global',
        discountType = 'percentage',
        discountValue: ruleDiscountValue,
        percentage: rulePercentage,
        fixedAmount,
        fixedPrice,
        categoryIds,
        productIds,
        catalogAppId: ruleCatalogAppId,
        triggerAppId,
        memberIds,
        isActive = true,
        startDate,
        endDate
      } = ruleData;

      const catalogAppId = ruleCatalogAppId || "215238eb-22a5-4c36-9e7b-e7c08025e04e";
      const percentage = rulePercentage !== undefined ? rulePercentage : ruleDiscountValue;
      const response = await getAppInstance();

      if (!dev_mode && response?.instance?.isFree) {
        const { _items } = await queryAllRules();
        if (_items && _items.length >= 1) {
          throw new Error('Please upgrade your plan first.');
        }
      }

      if (!name) {
        throw new Error('Name is required');
      }

      if (discountType === 'percentage' && (!percentage || percentage < 0.1 || percentage > 100)) {
        throw new Error('Percentage must be between 0.1 and 100');
      }
      if (discountType === 'fixed_amount' && (!fixedAmount || parseFloat(fixedAmount) <= 0)) {
        throw new Error('Fixed amount must be greater than 0');
      }
      if (discountType === 'fixed_price' && (!fixedPrice || parseFloat(fixedPrice) <= 0)) {
        throw new Error('Fixed price must be greater than 0');
      }

      if (type === 'category' && (!categoryIds || categoryIds.length === 0)) {
        throw new Error('Category IDs are required for category rules');
      }
      if (type === 'product' && (!productIds || productIds.length === 0)) {
        throw new Error('Product IDs are required for product rules');
      }
      if (type === 'global' && !catalogAppId) {
        throw new Error('catalogAppId is required for global rules');
      }

      const discountValue: any = {
        discountType: 'PERCENTAGE'
      };

      if (discountType === 'percentage') {
        discountValue.discountType = 'PERCENTAGE';
        discountValue.percentage = Math.max(0.1, percentage || 0.1);
      } else if (discountType === 'fixed_amount') {
        discountValue.discountType = 'FIXED_AMOUNT';
        discountValue.fixedAmount = fixedAmount!;
      } else if (discountType === 'fixed_price') {
        discountValue.discountType = 'FIXED_PRICE';
        discountValue.fixedPrice = fixedPrice!;
      } else {
        discountValue.discountType = 'PERCENTAGE';
        discountValue.percentage = 0.1;
      }

      if (type === 'category') {
        discountValue.targetType = 'SPECIFIC_ITEMS';
        discountValue.specificItemsInfo = {
          scopes: [{
            _id: `collections_${catalogAppId}`,
            type: 'CUSTOM_FILTER',
            customFilter: {
              appId: catalogAppId || "215238eb-22a5-4c36-9e7b-e7c08025e04e",
              params: { collectionIds: categoryIds }
            }
          }]
        };
      } else if (type === 'product') {
        discountValue.targetType = 'SPECIFIC_ITEMS';
        discountValue.specificItemsInfo = {
          scopes: productIds!.map(productId => ({
            _id: `specific_${productId}`,
            type: 'CATALOG_ITEM',
            catalogItemFilter: {
              catalogAppId: catalogAppId!,
              catalogItemIds: [productId]
            }
          }))
        };
      } else if (type === 'global') {
        discountValue.targetType = 'SPECIFIC_ITEMS';
        discountValue.specificItemsInfo = {
          scopes: [
            {
              _id: `all_${catalogAppId}`,
              type: 'CATALOG_ITEM',
              catalogItemFilter: {
                catalogAppId: catalogAppId!,
                catalogItemIds: []
              }
            }
          ]
        };
      }


      const discountRule: any = {
        name: name!,
        active: isActive,
        discounts: {
          values: [discountValue]
        }
      };

      // Handle date fields - this is the key addition!
      if (startDate || endDate) {
        discountRule.activeTimeInfo = {};

        if (startDate) {
          // Convert string to Date if needed
          const startDateObj = typeof startDate === 'string' ? new Date(startDate) : startDate;
          discountRule.activeTimeInfo.start = startDateObj;
        }

        if (endDate) {
          // Convert string to Date if needed
          const endDateObj = typeof endDate === 'string' ? new Date(endDate) : endDate;
          discountRule.activeTimeInfo.end = endDateObj;
        }
      }

      const isValidGuid = (guid: string) => {
        const guidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        return guidRegex.test(guid);
      };

      // Build an array of individual triggers, then combine with AND if needed
      const triggers: any[] = [];

      // Define trigger scopes based on rule type
      const triggerScopes: any[] = [];
      if (type === 'category' && categoryIds && categoryIds.length > 0) {
        triggerScopes.push({
          _id: `collections_${catalogAppId}`,
          type: 'CUSTOM_FILTER',
          customFilter: {
            appId: catalogAppId || "215238eb-22a5-4c36-9e7b-e7c08025e04e",
            params: { collectionIds: categoryIds }
          }
        });
      } else if (type === 'product' && productIds) {
        triggerScopes.push(...productIds.map(id => ({
          _id: `specific_${id}`,
          type: 'CATALOG_ITEM',
          catalogItemFilter: { catalogAppId, catalogItemIds: [id] }
        })));
      } else {
        // Global scope
        triggerScopes.push({
          _id: `all_${catalogAppId}`,
          type: 'CATALOG_ITEM',
          catalogItemFilter: { catalogAppId, catalogItemIds: [] }
        });
      }

      if (memberIds && memberIds.length > 0) {
        triggers.push({
          triggerType: 'CUSTOMER_ELIGIBILITY',
          customerEligibility: {
            eligibilityType: 'INDIVIDUAL_MEMBERS',
            individualMembersInfo: { memberIds }
          }
        });
      }

      const minQty = ruleData.minimumQuantity || ruleData.minQuantity;
      const maxQty = ruleData.maximumQuantity || ruleData.maxQuantity;
      if (minQty || maxQty) {
        triggers.push({
          triggerType: 'ITEM_QUANTITY_RANGE',
          itemQuantityRange: {
            from: minQty || undefined,
            to: maxQty || undefined,
            scopes: triggerScopes
          }
        });
      }

      if (ruleData.minimumOrder || ruleData.maximumOrder) {
        triggers.push({
          triggerType: 'SUBTOTAL_RANGE',
          subtotalRange: {
            from: ruleData.minimumOrder ? ruleData.minimumOrder.toString() : undefined,
            to: ruleData.maximumOrder ? ruleData.maximumOrder.toString() : undefined,
            scopes: triggerScopes
          }
        });
      }

      if (triggerAppId && !isValidGuid(triggerAppId)) {
        throw new Error(`triggerAppId must be a valid GUID format (e.g., "12345678-1234-1234-1234-123456789abc"), received: ${triggerAppId}`);
      }
      discountRule.trigger = buildGatedTrigger(triggers);

      try {
        const elevatedCreateRule = auth.elevate(discountRules.createDiscountRule);

        if (memberIds && memberIds.length > MEMBER_BATCH_SIZE) {
          const chunks = chunkArray(memberIds, MEMBER_BATCH_SIZE);
          const otherTriggers = triggers.filter(t => t.triggerType !== 'CUSTOMER_ELIGIBILITY');
          let firstCreatedRule: any = null;

          for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            const batchRule = { ...discountRule };
            const memberTrigger = {
              triggerType: 'CUSTOMER_ELIGIBILITY',
              customerEligibility: {
                eligibilityType: 'INDIVIDUAL_MEMBERS',
                individualMembersInfo: { memberIds: chunk }
              }
            };

            batchRule.trigger = buildGatedTrigger([memberTrigger, ...otherTriggers]);

            const result = await elevatedCreateRule(batchRule);
            const createdRule = (result as any).discountRule || result;
            if (createdRule._id) createdIds.push(createdRule._id);
            await mirrorRuleSave({ ...createdRule, ...metadata });
            if (!firstCreatedRule) firstCreatedRule = createdRule;
          }
          return { success: true, data: firstCreatedRule } as CreateRuleResponse;
        }

        const result = await elevatedCreateRule(discountRule);

        const createdRule = (result as any).discountRule || result;
        if (createdRule._id) createdIds.push(createdRule._id);

        await mirrorRuleSave({ ...createdRule, ...metadata });

        return {
          success: true,
          data: createdRule
        } as CreateRuleResponse;
      } catch (error) {
        throw error;
      }
    } catch (error) {
      const incomplete = await rollbackCreatedRules(createdIds);
      if (incomplete.length) throw new PartialRuleMutationError(
        `Failed to create rule; cleanup remains incomplete: ${(error as Error).message}`,
        { createdRuleIds: incomplete }
      );
      throw new Error(`Failed to create rule: ${(error as Error).message}`);
    }
  }
);

/**
 * Creates multiple discount rules from a bulk CSV mapping.
 * Since Wix enforces 1 discount value (1 price) per rule, this iterates
 * through the CSV payload and generates distinct rules.
 */
export const createBulkCsvRules = webMethod(
  Permissions.Admin,
  async (ruleData: CreateUnifiedRuleInput): Promise<{ success: boolean; createdCount: number }> => {
    if (!ruleData.bulkCsvItems?.length) throw new Error('No items provided for bulk creation');
    let createdCount = 0;
    for (const item of ruleData.bulkCsvItems) {
      await createUnifiedRule({ ...ruleData, name: `${ruleData.name} - ${item.sku}`.slice(0, 50),
        type: 'product', discountType: 'fixed_price', fixedPrice: String(item.price), productIds: [item.productId],
        minimumQuantity: ruleData.minimumQuantity ?? item.quantity });
      createdCount++;
    }
    return { success: true, createdCount };
  }
);
export const processBulkCsvData = webMethod(
  Permissions.Admin,
  async (csvData: Array<{ sku: string, quantity: number, price: number }>) => {
    try {
      const catalog = await resolveCatalogLogic();
      const catalogProducts: any[] = (catalog as any)?.products ?? [];
      const catalogVersion: string = (catalog as any)?.catalogVersion ?? "V3_CATALOG";
      const skuMap = buildSkuMap(catalogProducts, catalogVersion);

      const validItems = [];
      const unfoundSkus = [];

      for (const item of csvData) {
        const productId = skuMap.get(item.sku) ?? null;
        if (productId) {
          validItems.push({
            ...item,
            productId
          });
        } else {
          unfoundSkus.push(item.sku);
        }
      }

      return {
        success: true,
        count: validItems.length,
        items: validItems,
        unfoundSkus: unfoundSkus,
        debugData: csvData.slice(0, 3) // Return first 3 parsed items for sanity checking
      };
    } catch (error) {
      throw new Error(`Failed to process CSV data: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
);

// Query all discount rules
export const queryAllRules = webMethod(
  Permissions.Anyone,
  async (filters: RuleFilters = {}) => {
    let query = auth.elevate(discountRules.queryDiscountRules)().descending('_createdDate');
    if (filters.active !== undefined) query = query.eq('active', filters.active);
    let result = await query.limit(100).find();
    const rules = [...result.items];
    while (result.hasNext()) { result = await result.next(); rules.push(...result.items); }
    const mirrors = await getMirroredRules();
    const families = new Map<string, any[]>();
    for (const rule of rules) {
      const enriched = { ...rule, ...ruleMetadata({}, mirrors.find(mirror => mirror._id === rule._id)) };
      const key = enriched.ruleFamilyId || rule._id || crypto.randomUUID();
      families.set(key, [...families.get(key) || [], enriched]);
    }
    return { _items: [...families.values()].map(mergeRuleFamily) };
  }
);

export const updateUnifiedRule = webMethod(
  Permissions.Admin,
  async (ruleId: string, ruleData: UpdateRuleInput): Promise<UpdateRuleResponse> => {
    const createdIds: string[] = [];
    const removedOldIds: string[] = [];
    let removingOld = false;
    try {
      // Fetch current rule only to get name/active fallbacks
      const elevatedGetDiscountRule = auth.elevate(discountRules.getDiscountRule);
      const physicalRule = await elevatedGetDiscountRule(ruleId);
      const mirror = (await getMirroredRules()).find(rule => rule._id === ruleId);
      const metadata = { ...ruleMetadata(ruleData, mirror), ruleFamilyId: mirror?.ruleFamilyId || crypto.randomUUID() };
      const logicalRule = mirror?.ruleFamilyId ? (await queryAllRules())._items.find(rule => rule.ruleFamilyId === mirror.ruleFamilyId) : null;
      const currentRule = logicalRule || physicalRule;
      const oldIds: string[] = logicalRule?.physicalRuleIds || [ruleId];

      // Build discount value
      const currentDiscount = currentRule.discounts?.values?.[0] || {};
      const discountValue: any = {
        targetType: currentDiscount.targetType || 'SPECIFIC_ITEMS'
      };

      const finalDiscountType = ruleData.discountType || (currentDiscount.discountType === 'PERCENTAGE' ? 'percentage' : (currentDiscount.discountType === 'FIXED_PRICE' ? 'fixed_price' : 'fixed'));
      const finalDiscountValue = ruleData.discountValue !== undefined ? ruleData.discountValue : (currentDiscount.percentage || parseFloat(currentDiscount.fixedAmount || '0') || parseFloat(currentDiscount.fixedPrice || '0') || 0);

      if (!Number.isFinite(finalDiscountValue) || finalDiscountValue <= 0 || (finalDiscountType === 'percentage' && (finalDiscountValue < 0.1 || finalDiscountValue > 100))) {
        throw new Error('The discount value is outside the supported range.');
      }
      if (ruleData.name !== undefined && !ruleData.name.trim()) throw new Error('Rule name is required.');
      if (finalDiscountType === 'percentage') {
        discountValue.discountType = 'PERCENTAGE';
        discountValue.percentage = Math.max(0.1, finalDiscountValue);
      } else if (finalDiscountType === 'fixed' || (finalDiscountType as string) === 'fixed_amount') {
        discountValue.discountType = 'FIXED_AMOUNT';
        discountValue.fixedAmount = finalDiscountValue.toString();
      } else if (finalDiscountType === 'fixed_price') {
        discountValue.discountType = 'FIXED_PRICE';
        discountValue.fixedPrice = finalDiscountValue.toString();
      } else {
        // Fail before deleting the existing rule below
        throw new Error(`Unsupported discount type: ${finalDiscountType}`);
      }

      // Determine rule type and target
      const firstScope = currentDiscount.specificItemsInfo?.scopes?.[0];
      const isCurrentCategory = firstScope?.type === 'CUSTOM_FILTER' && !!firstScope.customFilter?.params?.collectionIds;

      const currentTargetIds = isCurrentCategory
        ? (firstScope.customFilter?.params?.collectionIds || [])
        : (currentDiscount.specificItemsInfo?.scopes || []).flatMap((scope: any) => scope.catalogItemFilter?.catalogItemIds || []);

      const currentType = isCurrentCategory ? 'category' : (currentTargetIds.length > 0 ? 'product' : 'global');

      const finalType = ruleData.type || currentType;

      const finalCategoryIds = ruleData.categoryIds || (finalType === 'category' && ruleData.targetId ? [ruleData.targetId] : (isCurrentCategory ? currentTargetIds : []));
      const finalProductIds = ruleData.productIds || (finalType === 'product' && ruleData.targetId ? [ruleData.targetId] : (!isCurrentCategory && currentType !== 'global' ? currentTargetIds : []));

      const catalogAppId = "215238eb-22a5-4c36-9e7b-e7c08025e04e"; // Wix Stores

      if (finalType === 'category' && finalCategoryIds.length > 0) {
        discountValue.specificItemsInfo = {
          scopes: [{
            _id: `collections_${catalogAppId}`,
            type: 'CUSTOM_FILTER',
            customFilter: {
              appId: "215238eb-22a5-4c36-9e7b-e7c08025e04e",
              params: { collectionIds: finalCategoryIds }
            }
          }]
        };
      } else if (finalType === 'product' && finalProductIds.length > 0) {
        discountValue.specificItemsInfo = {
          scopes: finalProductIds.map((id: string) => ({
            _id: `product_${id}`,
            type: 'CATALOG_ITEM',
            catalogItemFilter: {
              catalogAppId: "215238eb-22a5-4c36-9e7b-e7c08025e04e",
              catalogItemIds: [id]
            }
          }))
        };
      } else {
        discountValue.specificItemsInfo = {
          scopes: [{
            _id: "global_all_products",
            type: 'CATALOG_ITEM',
            catalogItemFilter: {
              catalogAppId: "215238eb-22a5-4c36-9e7b-e7c08025e04e",
              catalogItemIds: []
            }
          }]
        };
      }

      // Build new rule payload (same structure as createUnifiedRule)
      const newRule: any = {
        name: ruleData.name !== undefined ? ruleData.name : currentRule.name,
        active: ruleData.active !== undefined ? ruleData.active : currentRule.active,
        discounts: {
          values: [discountValue]
        }
      };

      const finalStartDate = ruleData.startDate || currentRule.activeTimeInfo?.start;
      const finalEndDate = ruleData.endDate || currentRule.activeTimeInfo?.end;

      if (finalStartDate || finalEndDate) {
        newRule.activeTimeInfo = {};
        if (finalStartDate) {
          newRule.activeTimeInfo.start = typeof finalStartDate === 'string' ? new Date(finalStartDate) : finalStartDate;
        }
        if (finalEndDate) {
          newRule.activeTimeInfo.end = typeof finalEndDate === 'string' ? new Date(finalEndDate) : finalEndDate;
        }
      }

      // Build triggers with AND-chaining (same logic as createUnifiedRule)
      const triggers: any[] = [];

      // Define trigger scopes based on rule type
      const triggerScopes: any[] = [];

      if (finalType === 'category' && finalCategoryIds.length > 0) {
        triggerScopes.push({
          _id: `collections_${catalogAppId}`,
          type: 'CUSTOM_FILTER',
          customFilter: {
            appId: catalogAppId,
            params: { collectionIds: finalCategoryIds }
          }
        });
      } else if (finalType === 'product' && finalProductIds.length > 0) {
        triggerScopes.push(...finalProductIds.map((id: string) => ({
          _id: `specific_${id}`,
          type: 'CATALOG_ITEM',
          catalogItemFilter: { catalogAppId, catalogItemIds: [id] }
        })));
      } else {
        // Global scope
        triggerScopes.push({
          _id: `all_${catalogAppId}`,
          type: 'CATALOG_ITEM',
          catalogItemFilter: { catalogAppId, catalogItemIds: [] }
        });
      }

      // Extract current trigger info if not provided
      const currentTriggers: any[] = [];
      const collectTriggers = (trigger: any) => {
        if (trigger?.triggerType === 'AND') (trigger.and?.triggers || []).forEach(collectTriggers);
        else if (trigger) currentTriggers.push(trigger);
      };
      collectTriggers(currentRule.trigger);
      const memberTrigger = currentTriggers.find(trigger => trigger.triggerType === 'CUSTOMER_ELIGIBILITY');
      const quantityTrigger = currentTriggers.find(trigger => trigger.triggerType === 'ITEM_QUANTITY_RANGE');
      const subtotalTrigger = currentTriggers.find(trigger => trigger.triggerType === 'SUBTOTAL_RANGE');
      const finalMemberIds = ruleData.memberIds ?? memberTrigger?.customerEligibility?.individualMembersInfo?.memberIds ?? [];
      const finalMinQty = ruleData.minQuantity ?? quantityTrigger?.itemQuantityRange?.from;
      const finalMaxQty = ruleData.maxQuantity ?? quantityTrigger?.itemQuantityRange?.to;
      const finalMinOrder = ruleData.minimumOrder ?? (subtotalTrigger?.subtotalRange?.from ? Number(subtotalTrigger.subtotalRange.from) : undefined);
      const finalMaxOrder = ruleData.maximumOrder ?? (subtotalTrigger?.subtotalRange?.to ? Number(subtotalTrigger.subtotalRange.to) : undefined);
      if ((finalMinQty && finalMaxQty && finalMinQty > finalMaxQty) || (finalMinOrder && finalMaxOrder && finalMinOrder > finalMaxOrder)) {
        throw new Error('Minimum thresholds cannot exceed maximum thresholds.');
      }
      if ((finalType === 'category' && !finalCategoryIds.length) || (finalType === 'product' && !finalProductIds.length)) {
        throw new Error('A targeted rule requires at least one target ID.');
      }
      if (finalMemberIds.length === 0 && memberTrigger) newRule.active = false;
      triggers.push(...currentTriggers.filter(trigger => !['CUSTOMER_ELIGIBILITY', 'ITEM_QUANTITY_RANGE', 'SUBTOTAL_RANGE'].includes(trigger.triggerType)));

      if (finalMemberIds && finalMemberIds.length > 0) {
        triggers.push({
          triggerType: 'CUSTOMER_ELIGIBILITY',
          customerEligibility: {
            eligibilityType: 'INDIVIDUAL_MEMBERS',
            individualMembersInfo: { memberIds: finalMemberIds }
          }
        });
      }

      if (finalMinQty || finalMaxQty) {
        triggers.push({
          triggerType: 'ITEM_QUANTITY_RANGE',
          itemQuantityRange: {
            from: finalMinQty || undefined,
            to: finalMaxQty || undefined,
            scopes: triggerScopes
          }
        });
      }

      if (finalMinOrder || finalMaxOrder) {
        triggers.push({
          triggerType: 'SUBTOTAL_RANGE',
          subtotalRange: {
            from: finalMinOrder ? finalMinOrder.toString() : undefined,
            to: finalMaxOrder ? finalMaxOrder.toString() : undefined,
            scopes: triggerScopes
          }
        });
      }

      newRule.trigger = buildGatedTrigger(triggers);

      // Create the replacement before removing the old rule; Wix does not allow patching these fields.
      // (discounts.values and trigger.triggerType are not patchable via updateDiscountRule)
      const elevatedDeleteRule = auth.elevate(discountRules.deleteDiscountRule);

      const elevatedCreateRule = auth.elevate(discountRules.createDiscountRule);

      if (finalMemberIds && finalMemberIds.length > MEMBER_BATCH_SIZE) {
        const chunks = chunkArray(finalMemberIds, MEMBER_BATCH_SIZE);
        const otherTriggers = triggers.filter(t => t.triggerType !== 'CUSTOMER_ELIGIBILITY');
        let firstCreatedRule: any = null;

        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const batchRule = { ...newRule };
          const memberTrigger = {
            triggerType: 'CUSTOMER_ELIGIBILITY',
            customerEligibility: {
              eligibilityType: 'INDIVIDUAL_MEMBERS',
              individualMembersInfo: { memberIds: chunk }
            }
          };

          batchRule.trigger = buildGatedTrigger([memberTrigger, ...otherTriggers]);

          const result = await elevatedCreateRule(batchRule);
          const createdRule = (result as any).discountRule || result;
          if (createdRule._id) createdIds.push(createdRule._id);
          if (!firstCreatedRule) {
            await mirrorRuleSave({ ...createdRule, ...metadata });
            firstCreatedRule = createdRule;
          } else {
            await mirrorRuleSave({ ...createdRule, ...metadata });
          }
        }
        removingOld = true;
        for (const oldId of oldIds) {
          await elevatedDeleteRule(oldId);
          removedOldIds.push(oldId);
          await mirrorRuleDelete(oldId);
        }
        return { success: true, data: firstCreatedRule };
      }

      const result = await elevatedCreateRule(newRule);

      const createdRule = (result as any).discountRule || result;
      if (createdRule._id) createdIds.push(createdRule._id);

      await mirrorRuleSave({ ...createdRule, ...metadata });

      removingOld = true;
      for (const oldId of oldIds) {
        await elevatedDeleteRule(oldId);
        removedOldIds.push(oldId);
        await mirrorRuleDelete(oldId);
      }
      return { success: true, data: createdRule };

    } catch (error) {
      if (removingOld) throw new PartialRuleMutationError(
        `The replacement was saved, but old rule cleanup is incomplete: ${(error as Error).message}`,
        { createdRuleIds: createdIds, removedRuleIds: removedOldIds }
      );
      const incomplete = await rollbackCreatedRules(createdIds);
      if (incomplete.length) throw new PartialRuleMutationError(
        `Failed to update rule; replacement cleanup remains incomplete: ${(error as Error).message}`,
        { createdRuleIds: incomplete }
      );
      throw new Error(`Failed to update rule: ${(error as Error).message}`);
    }
  }
);

// Delete discount rule
export const deleteUnifiedRule = webMethod(
  Permissions.Admin,
  async (ruleId: string): Promise<DeleteRuleResponse> => {
    const removedIds: string[] = [];
    try {

      const result = await getUnifiedRule(ruleId);
      if (!result.success) throw new Error(result.error);
      for (const id of result.data.physicalRuleIds || [ruleId]) {
        await auth.elevate(discountRules.deleteDiscountRule)(id);
        removedIds.push(id);
        await mirrorRuleDelete(id);
      }

      return { success: true };
    } catch (error) {
      if (removedIds.length) throw new PartialRuleMutationError(
        `Some rule records were removed, but cleanup is incomplete: ${(error as Error).message}`,
        { removedRuleIds: removedIds }
      );
      throw new Error(`Failed to delete rule: ${(error as Error).message}`);
    }
  }
);

export const getUnifiedRule = webMethod(
  Permissions.Anyone,
  async (ruleId: string): Promise<{ success: boolean; data?: any; error?: string }> => {
    try {

      const elevatedGetDiscountRule = auth.elevate(discountRules.getDiscountRule);
      const response = await elevatedGetDiscountRule(ruleId);

      const metadata = ruleMetadata({}, (await getMirroredRules()).find(rule => rule._id === ruleId));
      const family = metadata.ruleFamilyId ? (await queryAllRules())._items.find(rule => rule.ruleFamilyId === metadata.ruleFamilyId) : null;
      return { success: true, data: family ? { ...family, _id: ruleId } : { ...response, ...metadata } };

    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  }
);

export const getMembersFromDiscountRule = webMethod(
  Permissions.Anyone,
  async (ruleId: string) => {
    try {
      const elevatedGetDiscountRule = auth.elevate(discountRules.getDiscountRule);
      const response = await getUnifiedRule(ruleId);
      if (!response.success) throw new Error(response.error);
      const rule = response.data;

      // Extract member IDs — check direct CUSTOMER_ELIGIBILITY or nested inside AND trigger
      let memberIds: string[] = [];
      const trigger = rule.trigger as any;
      if (trigger?.triggerType === 'CUSTOMER_ELIGIBILITY') {
        memberIds = trigger.customerEligibility?.individualMembersInfo?.memberIds || [];
      } else if (trigger?.triggerType === 'AND') {
        const eligibilityTrigger = trigger.and?.triggers?.find(
          (t: any) => t.triggerType === 'CUSTOMER_ELIGIBILITY'
        );
        memberIds = eligibilityTrigger?.customerEligibility?.individualMembersInfo?.memberIds || [];
      }

      return {
        success: true,
        memberIds: memberIds,
        ruleId: rule._id,
        ruleName: rule.name
      };
    } catch (error) {
      throw new Error(`Failed to get members from discount rule: ${(error as Error).message}`);
    }
  }
);

export const removeMembersFromDiscountRule = webMethod(
  Permissions.Anyone,
  async (ruleId: string, memberIdsToRemove: string[]) => {
    try {
      const currentMemberIds = await getDiscountRuleMemberIds(ruleId);
      const updatedMemberIds = currentMemberIds.filter(
        memberId => !memberIdsToRemove.includes(memberId)
      );
      const result = await setDiscountRuleMembers(ruleId, updatedMemberIds);
      return {
        success: true,
        changedPieces: result.changedPieces,
        removedCount: currentMemberIds.length - updatedMemberIds.length,
        remainingCount: updatedMemberIds.length
      };
    } catch (error) {
      throw new Error(`Failed to remove members from discount rule: ${(error as Error).message}`);
    }
  }
);

const ACCESS_GROUPS_COLLECTION = '@wd-strategies/wholesale-appllication/Accessgroup';

function extractMemberIdsFromDiscountTrigger(trigger: any): string[] {
  return flattenTriggers(trigger)
    .filter((item) => item?.triggerType === 'CUSTOMER_ELIGIBILITY')
    .flatMap((item) => item?.customerEligibility?.individualMembersInfo?.memberIds || []);
}

async function removeMemberFromAccessGroupsInternal(memberIds: string[]): Promise<number> {
  const elevatedUpdateItem = auth.elevate(items.update);
  let result: any = await elevatedQueryItems(ACCESS_GROUPS_COLLECTION).limit(100).find();
  const allGroups: any[] = [...(result.items || [])];

  while (result.hasNext && result.hasNext()) {
    result = await result.next();
    allGroups.push(...(result.items || []));
  }

  let updatedGroups = 0;
  for (const group of allGroups) {
    const members: any[] = Array.isArray(group.members) ? group.members : [];
    const nextMembers = members.filter((member) => {
      const id = typeof member === 'string' ? member : member?.id || member?._id || member?.memberId;
      return !memberIds.includes(id);
    });

    if (nextMembers.length === members.length) {
      continue;
    }

    await elevatedUpdateItem(ACCESS_GROUPS_COLLECTION, {
      ...group,
      _id: group._id,
      members: nextMembers,
    });
    updatedGroups += 1;
  }

  return updatedGroups;
}

// --- Piece-level member changes ---
// A rule with more than MEMBER_BATCH_SIZE members is several Wix rules ("pieces") sharing a
// ruleFamilyId. Member changes rewrite only the pieces whose member list changes (about 5 Wix
// calls each). Rewriting every piece, as updateUnifiedRule does, exceeds the Workers per-request
// subrequest limit on large rules ("Too many subrequests by single Worker invocation").

async function listPhysicalRules(): Promise<any[]> {
  let result = await auth.elevate(discountRules.queryDiscountRules)().limit(100).find();
  const rules = [...result.items];
  while (result.hasNext()) { result = await result.next(); rules.push(...result.items); }
  return rules;
}

const createdTime = (rule: any) => new Date(rule._createdDate || 0).getTime();

// Creates a copy of `piece` with a new member list; the caller deletes the old piece afterwards.
async function createPieceCopy(piece: any, memberIds: string[], mirror: any, familyId: string, active: boolean): Promise<any> {
  const otherTriggers = flattenTriggers(piece.trigger).filter(trigger => trigger?.triggerType !== 'CUSTOMER_ELIGIBILITY');
  const memberTrigger = {
    triggerType: 'CUSTOMER_ELIGIBILITY',
    customerEligibility: { eligibilityType: 'INDIVIDUAL_MEMBERS', individualMembersInfo: { memberIds } },
  };
  const replacement: any = {
    name: piece.name,
    active,
    discounts: piece.discounts,
    trigger: buildGatedTrigger([...(memberIds.length ? [memberTrigger] : []), ...otherTriggers]),
  };
  if (piece.activeTimeInfo) replacement.activeTimeInfo = piece.activeTimeInfo;
  const result = await auth.elevate(discountRules.createDiscountRule)(replacement);
  const created = (result as any).discountRule || result;
  await mirrorRuleSave({ ...created, ...ruleMetadata({}, mirror), ruleFamilyId: familyId });
  return created;
}

async function deletePiece(pieceId: string): Promise<void> {
  await auth.elevate(discountRules.deleteDiscountRule)(pieceId);
  await mirrorRuleDelete(pieceId);
}

async function changeFamilyMembers(pieces: any[], mirrors: any[], add: string[], remove: string[]): Promise<number> {
  const sorted = [...pieces].sort((a, b) => createdTime(a) - createdTime(b));
  const mirrorOf = (piece: any) => mirrors.find(mirror => mirror._id === piece._id);
  const existingFamilyId = mirrorOf(sorted[0])?.ruleFamilyId;
  const familyId = existingFamilyId || crypto.randomUUID();
  const removeSet = new Set(remove);

  const current = new Map(sorted.map(piece => [piece._id, extractMemberIdsFromDiscountTrigger(piece.trigger)]));
  const next = new Map(sorted.map(piece => [piece._id, current.get(piece._id)!.filter(id => !removeSet.has(id))]));
  const present = new Set([...next.values()].flat());
  const toAdd = [...new Set(add)].filter(id => !present.has(id) && !removeSet.has(id));
  // New members fill pieces that have room first, then go into new pieces.
  for (const piece of sorted) {
    const ids = next.get(piece._id)!;
    while (toAdd.length && ids.length < MEMBER_BATCH_SIZE) ids.push(toAdd.shift()!);
  }
  const newPieces = chunkArray(toAdd, MEMBER_BATCH_SIZE);
  const changed = sorted.filter(piece => next.get(piece._id)!.join() !== current.get(piece._id)!.join());
  const familyEmpty = newPieces.length === 0 && [...next.values()].every(ids => ids.length === 0);

  for (const ids of newPieces) {
    await createPieceCopy(sorted[0], ids, mirrorOf(sorted[0]), familyId, sorted[0].active);
  }
  if (newPieces.length && !existingFamilyId) {
    // The original piece joins the new family so the rule still lists as one.
    for (const piece of sorted.filter(piece => !changed.includes(piece))) {
      await mirrorRuleSave({ ...piece, ...ruleMetadata({}, mirrorOf(piece)), ruleFamilyId: familyId });
    }
  }
  for (const piece of changed) {
    const ids = next.get(piece._id)!;
    const keepEmpty = familyEmpty && piece === sorted[0];
    if (ids.length === 0 && !keepEmpty) {
      // Other pieces still hold the rule's members (or one empty piece is kept), so drop this one.
      await deletePiece(piece._id);
      continue;
    }
    // A rule with no members left is kept but switched off, matching updateUnifiedRule.
    await createPieceCopy(piece, ids, mirrorOf(piece), familyId, ids.length ? piece.active : false);
    await deletePiece(piece._id);
  }
  return changed.length + newPieces.length;
}

function familyKey(rule: any, mirrors: any[]): string {
  return mirrors.find(mirror => mirror._id === rule._id)?.ruleFamilyId || rule._id;
}

/**
 * Sets a rule's full member list by rewriting only the pieces that change. Used by member
 * edits and access-group sync; falls back to updateUnifiedRule when the rule's access groups change.
 */
export async function setRuleFamilyMembers(
  ruleId: string,
  memberIds: string[],
  accessGroups?: string[],
): Promise<{ success: boolean; changedPieces: number }> {
  const [rules, mirrors] = [await listPhysicalRules(), await getMirroredRules()];
  const mirror = mirrors.find(item => item._id === ruleId);
  const currentGroups: string[] = ruleMetadata({}, mirror).accessGroups || [];
  if (accessGroups && (accessGroups.length !== currentGroups.length || accessGroups.some(id => !currentGroups.includes(id)))) {
    await updateUnifiedRule(ruleId, { memberIds, accessGroups, ...(memberIds.length === 0 ? { active: false } : {}) } as any);
    return { success: true, changedPieces: -1 };
  }
  const key = mirror?.ruleFamilyId || ruleId;
  const pieces = rules.filter(rule => rule._id === ruleId || familyKey(rule, mirrors) === key);
  if (!pieces.length) throw new Error(`Pricing rule ${ruleId} was not found.`);
  const current = new Set(pieces.flatMap(piece => extractMemberIdsFromDiscountTrigger(piece.trigger)));
  const target = new Set(memberIds);
  const add = [...target].filter(id => !current.has(id));
  const remove = [...current].filter(id => !target.has(id));
  if (!add.length && !remove.length) return { success: true, changedPieces: 0 };
  const changedPieces = await changeFamilyMembers(pieces, mirrors, add, remove);
  console.log(`[setRuleFamilyMembers] rule "${pieces[0].name}" | +${add.length} -${remove.length} member(s) | ${changedPieces} piece(s) rewritten`);
  return { success: true, changedPieces };
}

// Best-effort per rule: one rule that can't be rewritten must not leave the member in the others.
async function removeMemberFromDiscountRulesInternal(memberId: string): Promise<number> {
  const [rules, mirrors] = [await listPhysicalRules(), await getMirroredRules()];
  const families = new Map<string, any[]>();
  for (const rule of rules) {
    const key = familyKey(rule, mirrors);
    families.set(key, [...families.get(key) || [], rule]);
  }
  const listed = [...families.values()].filter(pieces =>
    pieces.some(piece => extractMemberIdsFromDiscountTrigger(piece.trigger).includes(memberId)));
  console.log(`[revokeWholesaleAccess] member ${memberId} is listed in ${listed.length} of ${families.size} pricing rule(s)`);
  let updatedRules = 0;
  const failed: string[] = [];
  for (const pieces of listed) {
    const name = pieces[0].name || pieces[0]._id;
    try {
      const changedPieces = await changeFamilyMembers(pieces, mirrors, [], [memberId]);
      updatedRules++;
      console.log(`[revokeWholesaleAccess] removed member ${memberId} from rule "${name}" | ${changedPieces} of ${pieces.length} piece(s) rewritten`);
    } catch (error) {
      console.error(`[revokeWholesaleAccess] could not remove member ${memberId} from rule "${name}"`, error);
      failed.push(`"${name}"`);
    }
  }
  if (failed.length) {
    throw new Error(`Removed from ${updatedRules} pricing rule(s); still listed in ${failed.join(', ')}`);
  }
  return updatedRules;
}

/**
 * Re-saves app-created rules that predate the wholesale gate so retail shoppers stop
 * getting them. Only rules mirrored in UpdatedRules are touched, never the merchant's own promos.
 */
export const repairWholesaleRuleGates = webMethod(
  Permissions.Admin,
  async (): Promise<{ success: boolean; repaired: number; failed: Array<{ id: string; name: string; error: string }> }> => {
    const mirroredIds = new Set((await getMirroredRules()).map(rule => rule._id));
    const rules = (await queryAllRules())._items.filter(rule => mirroredIds.has(rule._id) && !hasWholesaleGate(rule.trigger));
    console.log(`[repairWholesaleRuleGates] ${rules.length} app rule(s) missing the wholesale gate`);
    let repaired = 0;
    const failed: Array<{ id: string; name: string; error: string }> = [];
    for (const rule of rules) {
      try {
        const result = await updateUnifiedRule(rule._id, {});
        repaired++;
        console.log(`[repairWholesaleRuleGates] gated rule "${rule.name}" | old rule ${rule._id} -> new rule ${result.data?._id}`);
      } catch (error) {
        const message = (error as Error)?.message || String(error);
        console.error(`[repairWholesaleRuleGates] rule "${rule.name}" (${rule._id}) failed: ${message}`, error);
        failed.push({ id: rule._id, name: rule.name, error: message });
      }
    }
    return { success: failed.length === 0, repaired, failed };
  }
);

// The dashboard used to split large member lists itself and create each 100-member piece as
// its own rule, so pieces of one rule got separate ruleFamilyIds and listed as separate rules.
const SPLIT_PIECE_WINDOW_MS = 10 * 60 * 1000;

function stableStringify(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function ruleSettingsKey(rule: any): string {
  return stableStringify({
    name: rule.name,
    active: rule.active,
    discounts: rule.discounts?.values,
    activeTimeInfo: rule.activeTimeInfo,
    triggers: flattenTriggers(rule.trigger).filter(trigger => trigger?.triggerType !== 'CUSTOMER_ELIGIBILITY'),
  });
}

/**
 * Regroups those pieces into one family by updating only their UpdatedRules records; the Wix
 * discount rules are untouched, so checkout is unaffected. A group qualifies only when its pieces
 * have identical settings, were created minutes apart, and all but one hold exactly MEMBER_BATCH_SIZE members.
 */
export const mergeSplitRuleFamilies = webMethod(
  Permissions.Admin,
  async (): Promise<{ success: boolean; merged: number }> => {
    const mirrorById = new Map((await getMirroredRules()).map(mirror => [mirror._id, mirror]));
    let result = await auth.elevate(discountRules.queryDiscountRules)().descending('_createdDate').limit(100).find();
    const rules = [...result.items];
    while (result.hasNext()) { result = await result.next(); rules.push(...result.items); }

    const groups = new Map<string, any[]>();
    for (const rule of rules) {
      if (!rule._id || !mirrorById.has(rule._id)) continue;
      const key = ruleSettingsKey(rule);
      groups.set(key, [...groups.get(key) || [], rule]);
    }

    let merged = 0;
    for (const group of groups.values()) {
      const familyOf = (rule: any) => mirrorById.get(rule._id)?.ruleFamilyId || rule._id;
      if (new Set(group.map(familyOf)).size < 2) continue;

      const pieces = [...group].sort((a, b) => new Date(a._createdDate).getTime() - new Date(b._createdDate).getTime());
      const createdTogether = pieces.every((piece, i) =>
        i === 0 || new Date(piece._createdDate).getTime() - new Date(pieces[i - 1]._createdDate).getTime() <= SPLIT_PIECE_WINDOW_MS);
      const fullPieces = pieces.filter(piece => extractMemberIdsFromDiscountTrigger(piece.trigger).length === MEMBER_BATCH_SIZE).length;
      if (!createdTogether || fullPieces < pieces.length - 1) {
        console.log(`[mergeSplitRuleFamilies] skipped ${pieces.length} look-alike rule(s) named "${pieces[0].name}": not split pieces of one rule`);
        continue;
      }

      const familyId = familyOf(pieces[0]);
      for (const piece of pieces) {
        const mirror = mirrorById.get(piece._id);
        if (mirror.ruleFamilyId === familyId) continue;
        await auth.elevate(items.save)(UPDATED_RULES_COLLECTION, { ...mirror, ruleFamilyId: familyId });
      }
      merged++;
      console.log(`[mergeSplitRuleFamilies] merged ${pieces.length} piece(s) of "${pieces[0].name}" into family ${familyId}`);
    }
    return { success: true, merged };
  }
);

/**
 * Strip a member from access groups and pricing rules after reject/revoke.
 * MOQ and shipping rules target access groups, so leaving the groups removes them there too.
 * contactId also clears group entries saved under the contact ID when no member was resolved.
 * Contact customer field should already be cleared by the caller.
 */
export const revokeWholesaleAccess = webMethod(
  Permissions.Admin,
  async (memberId?: string, contactId?: string) => {
    const normalizedMemberId = typeof memberId === 'string' ? memberId.trim() : '';
    const normalizedContactId = typeof contactId === 'string' ? contactId.trim() : '';
    if (!normalizedMemberId && !normalizedContactId) {
      return {
        success: false,
        error: 'memberId or contactId is required',
        accessGroupsUpdated: 0,
        rulesUpdated: 0,
      };
    }

    let accessGroupsUpdated = 0;
    try {
      // Rules list member IDs, so resolve the member when only the contact is known.
      const resolvedMemberId = normalizedMemberId ||
        String((await findMemberByContactId(normalizedContactId))?._id || '');
      console.log(
        `[revokeWholesaleAccess] start | memberId=${normalizedMemberId || 'none'} | contactId=${normalizedContactId || 'none'}` +
        ` | resolvedMemberId=${resolvedMemberId || 'none (contact has no site member, no pricing rules to clean)'}`
      );
      accessGroupsUpdated = await removeMemberFromAccessGroupsInternal(
        [resolvedMemberId, normalizedContactId].filter(Boolean),
      );
      console.log(`[revokeWholesaleAccess] removed from ${accessGroupsUpdated} access group(s)`);
      const rulesUpdated = resolvedMemberId ? await removeMemberFromDiscountRulesInternal(resolvedMemberId) : 0;
      console.log(`[revokeWholesaleAccess] done | member ${resolvedMemberId || 'none'} | access groups ${accessGroupsUpdated} | pricing rules ${rulesUpdated}`);
      return {
        success: true,
        memberId: resolvedMemberId,
        accessGroupsUpdated,
        rulesUpdated,
      };
    } catch (error) {
      console.error(`[revokeWholesaleAccess] failed | memberId=${normalizedMemberId || 'none'} | contactId=${normalizedContactId || 'none'}`, error);
      return {
        success: false,
        error: (error as Error)?.message || String(error),
        accessGroupsUpdated,
        rulesUpdated: 0,
      };
    }
  }
);

export const appendMembersToDiscountRule = webMethod(
  Permissions.Anyone,
  async (ruleId: string, newMemberIds: string[]) => {
    try {
      const currentMemberIds = await getDiscountRuleMemberIds(ruleId);
      const allMemberIds = [...new Set([...currentMemberIds, ...newMemberIds])];
      const result = await setDiscountRuleMembers(ruleId, allMemberIds);
      return {
        success: true,
        changedPieces: result.changedPieces,
        previousCount: currentMemberIds.length,
        newCount: allMemberIds.length,
        addedCount: allMemberIds.length - currentMemberIds.length
      };
    } catch (error) {
      throw new Error(`Failed to append members to discount rule: ${(error as Error).message}`);
    }
  }
);

// Apply a discount rule to all members in an access group
export const applyDiscountRuleToAccessGroup = webMethod(
  Permissions.Anyone,
  async (ruleId: string, accessGroupId: string) => {
    try {
      // Look up the access group by ID using the current Wix Data SDK API.
      const accessGroup: any = await elevatedGetDataItem(
        ACCESS_GROUPS_COLLECTION,
        accessGroupId,
        { consistentRead: true },
      );

      if (!accessGroup) {
        throw new Error(`Access group not found: ${accessGroupId}`);
      }

      const memberIds = accessGroup.members || [];

      if (memberIds.length === 0) {
        return {
          success: true,
          message: 'No members in this access group',
          memberCount: 0
        };
      }

      // Add all members to the discount rule
      const result = await appendMembersToDiscountRule(ruleId, memberIds);

      return {
        success: true,
        accessGroupName: accessGroup.name,
        memberCount: memberIds.length,
        discountRuleUpdate: result
      };
    } catch (error) {
      throw new Error(`Failed to apply discount rule to access group: ${(error as Error).message}`);
    }
  }
);

export const getAppPlanIds = webMethod(
  Permissions.Anyone,
  async (appId: string) => {
    try {
      const elevatedListAppPlansByAppId = auth.elevate(appPlans.listAppPlansByAppId);
      const response = await elevatedListAppPlansByAppId([appId]);

      const planIds =
        response.appPlans?.map(appPlan =>
          (appPlan.plans ?? []).map(plan => plan._id)
        ) || [];


      return planIds.flat();
    } catch (error) {
      throw error;
    }
  }
);

const escapeEmailHTML = (value: string): string => value.replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[character]!));

const getApprovalEmailHTML = (bodyText?: string, siteName?: string, siteUrl?: string): string => {
  const isHtml = bodyText && bodyText.trim().startsWith('<');
  const bodyLines = bodyText
    ? isHtml
      ? bodyText
      : bodyText.split('\n').filter(l => l.trim()).map(l => `<p style="margin: 0 0 15px 0;">${l}</p>`).join('')
    : `<p style="margin: 0 0 15px 0;">Your wholesale access has been approved.</p>
      <p style="margin: 0 0 25px 0;">You now have access to wholesale pricing when you log into your account.</p>`;
  return `
    <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px; background-color: #ffffff; color: #333333; line-height: 1.6;">
      <div style="background-color: #10b981; color: white; padding: 15px; text-align: center; border-radius: 6px; margin-bottom: 20px;">
        <h2 style="margin: 0; font-size: 22px;">Wholesale Access Approved</h2>
        ${siteName ? `<p style="margin: 8px 0 0; font-size: 15px;">${escapeEmailHTML(siteName)}</p>` : ''}
      </div>
      <p style="margin: 0 0 15px 0;">Hello,</p>
      ${bodyLines}
      ${siteUrl ? `<p style="margin: 25px 0; text-align: center;"><a href="${escapeEmailHTML(siteUrl)}" style="display: inline-block; background-color: #10b981; color: #ffffff; padding: 12px 22px; border-radius: 6px; text-decoration: none; font-weight: bold;">Visit ${escapeEmailHTML(siteName || 'our site')}</a></p>` : ''}
      <p style="margin: 25px 0 0 0;">Best regards,<br>The Team</p>
    </div>
  `;
};

const getRejectionEmailHTML = (bodyText?: string): string => {
  const isHtml = bodyText && bodyText.trim().startsWith('<');
  const bodyLines = bodyText
    ? isHtml
      ? bodyText
      : bodyText.split('\n').filter(l => l.trim()).map(l => `<p style="margin: 0 0 15px 0;">${l}</p>`).join('')
    : `<p style="margin: 0 0 15px 0;">Your wholesale access is no longer active.</p>
      <p style="margin: 0 0 25px 0;">You can continue shopping at regular retail prices. If you have questions about your access, please contact our team.</p>`;
  return `
    <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px; background-color: #ffffff; color: #333333; line-height: 1.6;">
      <div style="background-color: #6b7280; color: white; padding: 15px; text-align: center; border-radius: 6px; margin-bottom: 20px;">
        <h2 style="margin: 0; font-size: 22px;">Wholesale Access Update</h2>
      </div>
      <p style="margin: 0 0 15px 0;">Hello,</p>
      ${bodyLines}
      <p style="margin: 25px 0 0 0;">Best regards,<br>The Team</p>
    </div>
  `;
};

export const sendWholesaleApprovalEmail = webMethod(
  Permissions.Anyone,
  async (recipientEmail: string) => {
    const config = await getConfiguration();
    const template = (config as any)?.emailTemplates?.approval;
    const subject = template?.subject === 'Wholesale Application Approved'
      ? 'Your Wholesale Access Is Approved'
      : template?.subject || 'Your Wholesale Access Is Approved';
    const bodyText = typeof template?.bodyText === 'string'
      ? template.bodyText.replace(
          /your wholesale application has been <strong>approved<\/strong>/i,
          'your wholesale access has been <strong>approved</strong>',
        )
      : undefined;
    let siteName = '';
    let siteUrl = '';
    try {
      const appInstance = await auth.elevate(appInstances.getAppInstance)();
      siteName = String((appInstance as any)?.site?.siteDisplayName || '').trim();
      const candidateUrl = String((appInstance as any)?.site?.url || '').trim();
      if (/^https?:\/\//i.test(candidateUrl)) siteUrl = candidateUrl;
    } catch (error) {
      console.warn('[Wholesale] Could not load site branding for approval email.');
    }
    const htmlContent = getApprovalEmailHTML(bodyText, siteName, siteUrl);

    try {
      const data = await sendTransactionalEmail(recipientEmail, subject, htmlContent);

      return {
        success: true,
        messageId: data?._id || 'accepted',
        status: data?.status,
        recipientEmail,
        subject,
        data,
      };
    } catch (error: any) {
      return {
        success: false,
        error: error?.message || 'Unknown error',
        recipientEmail,
        subject,
      };
    }
  }
);

export const sendWholesaleRejectionEmail = webMethod(
  Permissions.Anyone,
  async (recipientEmail: string) => {
    const config = await getConfiguration();
    const template = (config as any)?.emailTemplates?.rejection;
    const subject = template?.subject === 'Wholesale Application Status'
      ? 'Wholesale Access Update'
      : template?.subject || 'Wholesale Access Update';
    const configuredBody = typeof template?.bodyText === 'string' ? template.bodyText : undefined;
    const bodyText = configuredBody?.startsWith(
      '<p>Thank you for taking the time to apply for our wholesale program.',
    )
      ? '<p>Your wholesale access is no longer active.</p><p>You can continue shopping at regular retail prices. If you have questions about your access, please contact our team.</p>'
      : configuredBody;
    const htmlContent = getRejectionEmailHTML(bodyText);


    try {
      const data = await sendTransactionalEmail(recipientEmail, subject, htmlContent);

      return {
        success: true,
        messageId: data?._id || 'accepted',
        status: data?.status,
        recipientEmail,
        subject,
        data,
      };
    } catch (error: any) {
      return {
        success: false,
        error: error?.message || 'Unknown error',
        recipientEmail,
        subject,
      };
    }
  }
);

export const verifySiteId = webMethod(
  Permissions.Anyone,
  async () => {
    try {
      const instance = await getAppInstance()
      const siteId = instance?.site?.siteId
      const url = 'https://www.wixcustomsolutions.com/_functions/siteverify';
      const data = {
        "siteId": `${siteId}`
      };

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(data),
      });


      const myData = await response.json()
      return myData
    } catch (error) {
      return {
        status: 500,
        showBanner: false,

      };
    }
  }
)

const getNewApplicationEmailHTML = (applicationData: any, bodyText?: string): string => {
  const isHtml = bodyText && bodyText.trim().startsWith('<');
  const introContent = bodyText
    ? isHtml
      ? bodyText
      : bodyText.split('\n').filter(l => l.trim()).map(l => `<p style="margin: 0 0 15px 0;">${l}</p>`).join('')
    : `<p style="margin: 0 0 15px 0;">You have received a new wholesale partner application:</p>`;
  return `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #ffffff; color: #333333; line-height: 1.6;">
      <div style="background-color: #3b82f6; color: white; padding: 15px; text-align: center; border-radius: 6px; margin-bottom: 20px;">
        <h2 style="margin: 0; font-size: 22px;">New Wholesale Application Received</h2>
      </div>
      ${introContent}

      <div style="background-color: #f3f4f6; padding: 15px; border-radius: 6px; margin-bottom: 15px;">
        <p style="margin: 0 0 10px 0;"><strong>Contact Name:</strong> ${applicationData.contactName || 'N/A'}</p>
        <p style="margin: 0 0 10px 0;"><strong>Email:</strong> ${applicationData.email || 'N/A'}</p>
        <p style="margin: 0 0 10px 0;"><strong>Phone:</strong> ${applicationData.phone || 'N/A'}</p>
        <p style="margin: 0 0 10px 0;"><strong>Business Name:</strong> ${applicationData.businessName || 'N/A'}</p>
        <p style="margin: 0 0 10px 0;"><strong>Business Type:</strong> ${applicationData.businessType || 'N/A'}</p>
        <p style="margin: 0;"><strong>Submitted:</strong> ${new Date().toLocaleString()}</p>
      </div>

      <p style="margin: 25px 0 0 0;">Please log into your dashboard to review and approve or reject this application.</p>
      <p style="margin: 25px 0 0 0;">Best regards,<br>Wholesale Application System</p>
    </div>
  `;
};

const getApplicationReceiptHTML = () => `
  <div style="font-family: 'American Typewriter', Georgia, serif; max-width: 600px; margin: 0 auto; padding: 32px 24px; background: #f7f4ed; color: #5a3825; line-height: 1.7;">
    <h1 style="font-family: 'Chelsea Market', Georgia, serif; color: #68452f; font-size: 26px; line-height: 1.3;">We received your wholesale application</h1>
    <p>Thank you for applying to become a Quarry Works Studio wholesale partner! We received your application and will review it within 2–3 business days. We’ll follow up by email.</p>
    <p>Wholesale pricing becomes available after approval. If you have any questions, reply to this email.</p>
    <p>Warmly,<br />Quarry Works Studio</p>
  </div>
`;

export const sendWholesaleApplicationReceipt = webMethod(
  Permissions.SiteMember,
  async (recipientEmail: string, memberId: string) => {
    const email = recipientEmail.trim().toLowerCase();
    const current = await elevatedGetCurrentMember({ fieldsets: ['FULL'] });
    const member = (current as any)?.member ?? current;
    const currentEmail = String(member?.loginEmail || '').trim().toLowerCase();
    if (!member?._id || member._id !== memberId || currentEmail !== email) {
      throw new Error('The application receipt must be sent to the signed-in applicant.');
    }
    const subject = 'We received your wholesale application';
    const transmission = await sendTransactionalEmail(email, subject, getApplicationReceiptHTML());
    return { success: true, messageId: transmission?._id, status: transmission?.status, recipientEmail: email, subject };
  }
);

export const sendNewApplicationNotificationToOwner = webMethod(
  Permissions.Anyone,
  async (applicationData: any) => {
    try {
      const appInstance = await getAppInstance();
      const ownerEmail = appInstance?.site?.ownerInfo?.email

      if (!ownerEmail) {
        throw new Error('Owner email not found');
      }

      const config = await getConfiguration();
      const template = (config as any)?.emailTemplates?.customerRegistration;
      const subject = template?.subject || `New Wholesale Application from ${applicationData.contactName}`;
      const htmlContent = getNewApplicationEmailHTML(applicationData, template?.bodyText);

      const data = await sendTransactionalEmail(ownerEmail, subject, htmlContent);

      return {
        success: true,
        messageId: data?._id || 'accepted',
        status: data?.status,
        recipientEmail: ownerEmail,
        subject,
        data,
      };
    } catch (error: any) {
      return {
        success: false,
        error: error?.message || 'Unknown error',
        subject: 'New Wholesale Application Notification',
      };
    }
  }
);


/**
 * Retrieves a Product ID based on a given SKU.
 * @param {string} sku - The SKU of the product to find.
 * @returns {Promise<string|null>} The Product ID (_id) or null if not found.
 */
export const getAllStoreCategories = webMethod(
  Permissions.Anyone,
  async () => {
    try {
      const elevatedGetCatalogVersion = auth.elevate(catalogVersioning.getCatalogVersion);
      const catalogVersionResponse = await elevatedGetCatalogVersion();

      if (catalogVersionResponse.catalogVersion === 'V3_CATALOG') {
        try {
          const result = await categories.searchCategories({}, {
            treeReference: { appNamespace: "@wix/stores" }
          });
          const flat: any[] = (result as any).categories ?? [];

          const normalise = (cat: any) => ({
            _id: typeof cat._id === 'object' ? cat._id.value || cat._id._id : cat._id,
            name: typeof cat.name === 'object' ? cat.name.value || cat.name.name : cat.name,
            slug: typeof cat.slug === 'object' ? cat.slug.value || cat.slug.slug : cat.slug,
            visible: cat.visible,
            numberOfProducts: cat.numberOfProducts || 0,
            parentCategory: cat.parentCategory,
            subcategories: [] as any[],
          });

          const byId: Record<string, any> = {};
          flat.forEach(cat => { byId[cat._id] = normalise(cat); });

          const roots: any[] = [];
          flat.forEach(cat => {
            const parentId = cat.parentCategory?._id;
            if (parentId && byId[parentId]) {
              byId[parentId].subcategories.push(byId[cat._id]);
            } else {
              roots.push(byId[cat._id]);
            }
          });

          return roots;
        } catch (err) {
          return [];
        }
      } else {
        const elevatedQueryCollections = auth.elevate(collections.queryCollections);
        const response = await elevatedQueryCollections().find();

        const collectionsWithCounts = await Promise.all(
          response.items.map(async (collection) => {
            try {
              if (collection._id) {
                const elevatedQueryProducts = auth.elevate(products.queryProducts);

                let allProducts: any[] = [];
                let resultsV1 = await elevatedQueryProducts().limit(100).find();
                allProducts = allProducts.concat(resultsV1.items);

                while (resultsV1.hasNext()) {
                  resultsV1 = await resultsV1.next();
                  allProducts = allProducts.concat(resultsV1.items);
                }

                const filteredProducts = allProducts.filter((product: any) =>
                  product.collectionIds?.includes(collection._id)
                );

                return { ...collection, numberOfProducts: filteredProducts.length };
              }
              return collection;
            } catch (error) {
              return collection;
            }
          })
        );

        return collectionsWithCounts;
      }
    } catch (error) {
      return [];
    }
  }
);

function buildSkuMap(products: any[], catalogVersion: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const product of products) {
    const id = product._id;
    if (product.sku) map.set(product.sku, id);
    const variants: any[] = product.variants ?? [];
    for (const v of variants) {
      // V1: variants[].variant.sku  |  V3: variants[].sku
      const sku = catalogVersion === "V1_CATALOG" ? v?.variant?.sku : v?.sku;
      if (sku) map.set(sku, id);
    }
  }
  return map;
}

export async function getProductIdsBySkuData(skus: string[]): Promise<Record<string, string>> {
  const catalog = await resolveCatalogLogic();
  if (Array.isArray(catalog)) throw new Error('The store catalog version is unavailable.');
  const skuMap = buildSkuMap(catalog.products, catalog.catalogVersion);
  return Object.fromEntries(skus.flatMap(sku => skuMap.has(sku) ? [[sku, skuMap.get(sku)!]] : []));
}

export async function getProductIdBySkuData(sku: string) {
  return (await getProductIdsBySkuData([sku]))[sku] || null;
}

export { generatePublicPricingAccessToken } from './public-pricing-auth.server';

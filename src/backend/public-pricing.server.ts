import { createClient, OAuthStrategy, type Tokens } from '@wix/sdk';
import { appInstances } from '@wix/app-management';
import { contacts, extendedFields } from '@wix/crm';
import { items } from '@wix/data';
import { members } from '@wix/members';
import { products, productsV3 } from '@wix/stores';
import { WHOLESALE_APP_ID } from './wholesale/context';

export const PUBLIC_PRICING_API_MAX_PRODUCTS = 100;
const UPDATED_RULES_COLLECTION = '@wd-strategies/wholesale-appllication/UpdatedRules';

type PricingRule = Record<string, any>;
type ProductRecord = Record<string, any>;
type PublicPricingClient = ReturnType<typeof createSiteClient>;

function createSiteClient(tokens: Tokens) {
  return createClient({
    auth: OAuthStrategy({ clientId: WHOLESALE_APP_ID, tokens }),
    modules: { appInstances, contacts, extendedFields, items, members, products, productsV3 },
  });
}

async function authenticateAccessToken(accessToken: string): Promise<PublicPricingClient> {
  const tokens: Tokens = {
    accessToken: { value: accessToken, expiresAt: Number.MAX_SAFE_INTEGER },
    refreshToken: { value: '', role: 'app' },
  };
  const client = createSiteClient(tokens);
  try {
    await client.appInstances.getAppInstance();
  } catch {
    throw new PublicPricingAuthorizationError();
  }
  return client;
}

export class PublicPricingAuthorizationError extends Error {}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' ? value as Record<string, any> : {};
}

function normalizeIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('productIds must be an array of Wix product IDs.');
  if (value.some((id) => typeof id !== 'string' || !id.trim())) {
    throw new Error('Every product ID must be a non-empty string.');
  }
  return [...new Set(value.map((id) => (id as string).trim()))];
}

function priceNumber(...candidates: unknown[]): number {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || (typeof candidate === 'string' && !candidate.trim())) continue;
    const amount = typeof candidate === 'object' && candidate !== null
      ? (candidate as Record<string, unknown>).amount
      : candidate;
    if (amount === null || amount === undefined || (typeof amount === 'string' && !amount.trim())) continue;
    const parsed = typeof amount === 'number' ? amount : Number(amount);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

function productRetailPrice(product: ProductRecord): number {
  return priceNumber(
    product.priceData?.discountedPrice,
    product.convertedPriceData?.discountedPrice,
    product.price?.discountedPrice,
    product.priceData?.price,
    product.convertedPriceData?.price,
    product.price?.price,
    product.price?.amount,
    product.actualPriceRange?.minValue?.amount,
  );
}

function productWholesaleBasePrice(product: ProductRecord): number {
  return priceNumber(
    product.priceData?.price,
    product.priceData?.discountedPrice,
    product.convertedPriceData?.price,
    product.convertedPriceData?.discountedPrice,
    product.price?.price,
    product.price?.amount,
    product.price?.actualPrice?.amount,
    product.actualPriceRange?.minValue?.amount,
  );
}

function flattenTriggers(trigger: unknown): Record<string, any>[] {
  const current = asRecord(trigger);
  if (current.triggerType === 'AND' && Array.isArray(current.and?.triggers)) {
    return current.and.triggers.flatMap(flattenTriggers);
  }
  return Object.keys(current).length ? [current] : [];
}

function scopeForRule(rule: PricingRule): { type: 'product' | 'category' | 'global'; products: string[]; categories: string[] } {
  const scopes = rule.discounts?.values?.[0]?.specificItemsInfo?.scopes || [];
  const productIds: string[] = scopes.filter((scope: any) => scope?.type === 'CATALOG_ITEM')
    .flatMap((scope: any) => scope?.catalogItemFilter?.catalogItemIds || []);
  const categoryIds: string[] = scopes.filter((scope: any) => scope?.type === 'CUSTOM_FILTER')
    .flatMap((scope: any) => scope?.customFilter?.params?.collectionIds || []);
  const global = scopes.some((scope: any) => scope?.type === 'CATALOG_ITEM' && scope?.catalogItemFilter?.catalogItemIds?.length === 0);
  return { type: productIds.length ? 'product' : categoryIds.length ? 'category' : global ? 'global' : 'product', products: productIds, categories: categoryIds };
}

function eligibleMemberIds(rule: PricingRule): string[] {
  return flattenTriggers(rule.trigger)
    .filter((trigger) => trigger.triggerType === 'CUSTOMER_ELIGIBILITY')
    .flatMap((trigger) => trigger.customerEligibility?.individualMembersInfo?.memberIds || []);
}

function isRuleActive(rule: PricingRule, now = Date.now()): boolean {
  if (rule.active === false) return false;
  const start = rule.activeTimeInfo?.start ? new Date(rule.activeTimeInfo.start).getTime() : null;
  const end = rule.activeTimeInfo?.end ? new Date(rule.activeTimeInfo.end).getTime() : null;
  return !(start && Number.isFinite(start) && start > now) && !(end && Number.isFinite(end) && end < now);
}

function matchingRule(rules: PricingRule[], memberId: string, product: ProductRecord): PricingRule | undefined {
  const id = String(product._id || product.id || '');
  const collections = Array.isArray(product.collectionIds) ? product.collectionIds : [];
  const matches = rules.filter((rule) => {
    if (!isRuleActive(rule) || !eligibleMemberIds(rule).includes(memberId)) return false;
    const scope = scopeForRule(rule);
    if (scope.type === 'product') return scope.products.includes(id);
    if (scope.type === 'category') return scope.categories.some((category) => collections.includes(category));
    return scope.type === 'global';
  });
  return matches.find((rule) => scopeForRule(rule).type === 'product')
    || matches.find((rule) => scopeForRule(rule).type === 'category')
    || matches.find((rule) => scopeForRule(rule).type === 'global');
}

function discountPrice(basePrice: number, rule?: PricingRule): number | undefined {
  const discount = rule?.discounts?.values?.[0];
  if (discount?.discountType === 'PERCENTAGE') return Math.max(0, basePrice * (1 - Number(discount.percentage || 0) / 100));
  if (discount?.discountType === 'FIXED_AMOUNT') return Math.max(0, basePrice - Number(discount.fixedAmount || 0));
  if (discount?.discountType === 'FIXED_PRICE') return Math.max(0, Number(discount.fixedPrice || 0));
  return undefined;
}

function formatPrice(amount: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
}

function variantsOf(product: ProductRecord): Record<string, any>[] {
  const infoVariants = product.variantsInfo?.variants;
  const variants = Array.isArray(infoVariants) ? infoVariants : product.variants;
  return Array.isArray(variants) ? variants.map(asRecord) : [];
}

function variantId(variant: Record<string, any>): string | undefined {
  const value = variant._id || variant.id || variant.variantId || variant.variant?._id || variant.variant?.id;
  return typeof value === 'string' && value ? value : undefined;
}

function variantRetail(variant: Record<string, any>): number {
  return priceNumber(
    variant.price?.discountedPrice,
    variant.variant?.priceData?.discountedPrice,
    variant.priceData?.discountedPrice,
    variant.price?.actualPrice?.amount,
    variant.variant?.priceData?.price,
    variant.priceData?.price,
    variant.price?.actualPrice,
  );
}

function variantBase(variant: Record<string, any>): number {
  return priceNumber(
    variant.variant?.priceData?.price,
    variant.priceData?.price,
    variant.price?.actualPrice?.amount,
    variant.price?.actualPrice,
  );
}

function priceEntry(retailDisplayPrice: number, wholesaleBasePrice: number, rule: PricingRule | undefined, currency: string) {
  const retailPrice = rule ? wholesaleBasePrice : retailDisplayPrice;
  const wholesalePrice = rule ? discountPrice(wholesaleBasePrice, rule) : undefined;
  const effectivePrice = wholesalePrice ?? retailDisplayPrice;
  return {
    retailPrice,
    formattedRetailPrice: formatPrice(retailPrice, currency),
    wholesalePrice: wholesalePrice ?? null,
    formattedWholesalePrice: wholesalePrice === undefined ? null : formatPrice(wholesalePrice, currency),
    effectivePrice,
    formattedEffectivePrice: formatPrice(effectivePrice, currency),
    hasWholesalePrice: wholesalePrice !== undefined,
  };
}

async function loadProducts(client: PublicPricingClient, productIds: string[]): Promise<Map<string, ProductRecord>> {
  const byId = new Map<string, ProductRecord>();
  const queryProducts = async (source: 'v3' | 'v1') => {
    const query = source === 'v3' ? client.productsV3.queryProducts() : client.products.queryProducts();
    const result = await (query as any).in('_id', productIds).limit(productIds.length).find();
    const items = Array.isArray(result?.items) ? result.items : [];
    for (const product of items) {
      const record = asRecord(product);
      const id = record._id || record.id;
      if (typeof id === 'string') byId.set(id, record);
    }
  };

  try {
    await queryProducts('v3');
  } catch {
    await queryProducts('v1');
  }

  const missing = productIds.filter((id) => !byId.has(id));
  for (let i = 0; i < missing.length; i += 3) {
    await Promise.all(missing.slice(i, i + 3).map(async (id) => {
      try {
        const response = await client.productsV3.getProduct(id);
        const product = asRecord(response);
        const candidate = asRecord(product.product || product);
        if (candidate._id || candidate.id) byId.set(id, candidate);
      } catch {
        try {
          const response = await client.products.getProduct(id);
          const product = asRecord(response);
          const candidate = asRecord(product.product || product);
          if (candidate._id || candidate.id) byId.set(id, candidate);
        } catch {
          // Missing or inaccessible products are returned as per-product errors.
        }
      }
    }));
  }

  const variantProductIds = productIds.filter((id) => {
    const product = byId.get(id);
    return Boolean(product && (product.manageVariants || product.variants?.length || product.variantsInfo?.variants?.length || product.options?.length || product.productOptions?.length));
  });
  for (let i = 0; i < variantProductIds.length; i += 3) {
    await Promise.all(variantProductIds.slice(i, i + 3).map(async (id) => {
      try {
        const response = asRecord(await client.productsV3.getProduct(id));
        const product = asRecord(response.product || response);
        if (product._id || product.id) byId.set(id, product);
      } catch {
        try {
          const response = asRecord(await client.products.getProduct(id));
          const product = asRecord(response.product || response);
          if (product._id || product.id) byId.set(id, product);
        } catch {
          // Keep the catalogue query result if a detail request is unavailable.
        }
      }
    }));
  }
  return byId;
}

async function loadRules(client: PublicPricingClient): Promise<PricingRule[]> {
  let result = await client.items.query(UPDATED_RULES_COLLECTION).limit(100).find();
  const rules = [...(result.items || [])] as PricingRule[];
  while (result.hasNext()) {
    result = await result.next();
    rules.push(...(result.items || []) as PricingRule[]);
  }
  return rules;
}

async function isApprovedMember(client: PublicPricingClient, memberId: string): Promise<boolean> {
  try {
    const member = asRecord(await client.members.getMember(memberId, { fieldsets: ['FULL'] } as any));
    const memberData = asRecord(member.member || member);
    const contactId = memberData.contactId || asRecord(memberData.contact)._id;
    if (typeof contactId !== 'string' || !contactId) return false;

    const fields = await client.extendedFields.queryExtendedFields().eq('namespace', 'custom').find();
    const field = fields.items.find((item: any) => item?.displayName === 'customer' || item?.key?.startsWith('custom.customer'));
    if (!field?.key) return false;

    const contact = asRecord(await client.contacts.getContact(contactId, { fieldsets: ['EXTENDED'] } as any));
    const data = asRecord(contact.contact || contact);
    const extended = asRecord(data.info?.extendedFields?.items || data.extendedFields?.items || contact.extendedFields?.items);
    return extended[field.key] === 'wholesale';
  } catch {
    return false;
  }
}

export async function calculatePublicPrices(
  client: PublicPricingClient,
  input: { productIds: unknown; memberId?: unknown },
): Promise<{ currency: string; prices: Record<string, Record<string, unknown>> }> {
  const productIds = normalizeIds(input.productIds);
  if (!productIds.length) throw new Error('At least one product ID is required.');
  if (productIds.length > PUBLIC_PRICING_API_MAX_PRODUCTS) {
    throw new Error(`A maximum of ${PUBLIC_PRICING_API_MAX_PRODUCTS} product IDs is allowed per request.`);
  }
  if (input.memberId !== undefined && (typeof input.memberId !== 'string' || !input.memberId.trim())) {
    throw new Error('memberId must be a non-empty string when provided.');
  }

  const instance = asRecord(await client.appInstances.getAppInstance());
  const currency = String(asRecord(instance.site).paymentCurrency || 'USD').toUpperCase();
  const memberId = typeof input.memberId === 'string' ? input.memberId.trim() : '';
  const approved = memberId ? await isApprovedMember(client, memberId) : false;
  const [productsById, rules] = await Promise.all([
    loadProducts(client, productIds),
    approved ? loadRules(client) : Promise.resolve([]),
  ]);

  const prices: Record<string, Record<string, unknown>> = {};
  for (const id of productIds) {
    const product = productsById.get(id);
    if (!product) {
      prices[id] = { productId: id, error: 'product_not_found' };
      continue;
    }
    const rule = approved ? matchingRule(rules, memberId, product) : undefined;
    const variants = variantsOf(product);
    const variantPrices = variants.map((variant) => {
      const idValue = variantId(variant);
      const retail = variantRetail(variant);
      const base = variantBase(variant) || retail;
      if (!idValue || !retail) return null;
      return { variantId: idValue, ...priceEntry(retail, base, rule, currency) };
    }).filter((value): value is NonNullable<typeof value> => value !== null);

    const basePrice = productWholesaleBasePrice(product);
    const retailDisplayPrice = productRetailPrice(product) || basePrice;
    const retailPrice = variantPrices.length
      ? Math.min(...variantPrices.map((variant) => variant.retailPrice))
      : (rule ? basePrice : retailDisplayPrice);
    const wholesaleCandidates = variantPrices.filter((variant) => variant.hasWholesalePrice);
    const effectivePrice = variantPrices.length
      ? Math.min(...variantPrices.map((variant) => variant.effectivePrice))
      : (rule ? discountPrice(basePrice || retailDisplayPrice, rule) ?? retailPrice : retailDisplayPrice);
    const wholesalePrice = variantPrices.length
      ? (wholesaleCandidates.length ? Math.min(...wholesaleCandidates.map((variant) => variant.effectivePrice)) : null)
      : (rule ? discountPrice(basePrice || retailDisplayPrice, rule) ?? null : null);

    prices[id] = {
      productId: id,
      retailPrice,
      formattedRetailPrice: formatPrice(retailPrice, currency),
      wholesalePrice,
      formattedWholesalePrice: wholesalePrice === null ? null : formatPrice(wholesalePrice, currency),
      effectivePrice,
      formattedEffectivePrice: formatPrice(effectivePrice, currency),
      currency,
      eligible: wholesalePrice !== null,
      hasWholesalePrice: wholesalePrice !== null,
      reason: wholesalePrice !== null ? null : !memberId ? 'no_member' : !approved ? 'not_approved' : !rule ? 'no_matching_rule' : 'no_calculable_price',
      variants: variantPrices,
    };
  }
  return { currency, prices };
}

export async function getPublicPrices(accessToken: string, input: { productIds: unknown; memberId?: unknown }) {
  const client = await authenticateAccessToken(accessToken);
  return calculatePublicPrices(client, input);
}

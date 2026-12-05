import type { APIRoute } from 'astro';
import { getPublicPrices, PublicPricingAuthorizationError } from '../../../backend/public-pricing.server';

/**
 * POST /api/pricing/get-wholesale-prices-by-product-ids
 * Header: Authorization: Bearer <Wix app access token>
 * Body: { productIds: string[], memberId?: string }
 */
export const POST: APIRoute = async ({ request }) => {
  const authorization = request.headers.get('authorization') || '';
  const accessToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';
  if (!accessToken) return Response.json({ error: 'A Bearer access token is required.' }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json({ error: 'Request body must be a JSON object.' }, { status: 400 });
  }

  const requestBody = body as { productIds?: unknown; memberId?: unknown };
  if (!Array.isArray(requestBody.productIds)) {
    return Response.json({ error: 'productIds must be an array of Wix product IDs.' }, { status: 400 });
  }

  try {
    const result = await getPublicPrices(accessToken, {
      productIds: requestBody.productIds,
      memberId: requestBody.memberId,
    });
    return Response.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof PublicPricingAuthorizationError) {
      return Response.json({ error: 'The Wix app access token is invalid or expired.' }, { status: 401 });
    }
    const message = error instanceof Error ? error.message : 'Unable to calculate prices.';
    const status = /maximum of|productIds|product ID|memberId/.test(message) ? 400 : 502;
    if (status !== 400) console.error('[public pricing API] request failed', error);
    return Response.json({ error: status === 400 ? message : 'Pricing is temporarily unavailable.' }, { status });
  }
};

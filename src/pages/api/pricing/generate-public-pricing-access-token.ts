import type { APIRoute } from 'astro';
import { generatePublicPricingAccessToken } from '../../../backend/pricing.server';
import { handleRpc } from '../../../backend/rpc';

/** POST /api/pricing/generate-public-pricing-access-token — returns a Wix app access token to an authenticated dashboard collaborator. */
export const POST: APIRoute = ({ request }) =>
  handleRpc(request, 'generate-public-pricing-access-token', generatePublicPricingAccessToken);

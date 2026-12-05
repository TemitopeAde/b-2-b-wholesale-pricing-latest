import { auth } from '@wix/essentials';
import { authorizeDashboard, WHOLESALE_APP_ID } from './wholesale/context';

export async function generatePublicPricingAccessToken(): Promise<{
  accessToken: string;
  tokenType: string;
  expiresIn: number;
}> {
  const token = await auth.getTokenInfo();
  authorizeDashboard(token);
  if (!token.instanceId) throw new Error('This app installation is unavailable.');

  const clientSecret = process.env.WIX_CLIENT_SECRET;
  if (!clientSecret) throw new Error('WIX_CLIENT_SECRET is not configured on the app server.');

  const response = await fetch('https://www.wixapis.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: process.env.WIX_CLIENT_ID || WHOLESALE_APP_ID,
      client_secret: clientSecret,
      instance_id: token.instanceId,
    }),
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok || !result || typeof result !== 'object') {
    throw new Error(`Wix access token request failed (${response.status}).`);
  }

  const tokenResult = result as Record<string, unknown>;
  if (typeof tokenResult.access_token !== 'string' || typeof tokenResult.expires_in !== 'number') {
    throw new Error('Wix access token response was incomplete.');
  }

  return {
    accessToken: tokenResult.access_token,
    tokenType: typeof tokenResult.token_type === 'string' ? tokenResult.token_type : 'Bearer',
    expiresIn: tokenResult.expires_in,
  };
}

import type { APIRoute } from 'astro';
import { verifyApplicationVat } from '../../../backend/wholesale/guest-application.server';
import { handleRpc } from '../../../backend/rpc';

export const POST: APIRoute = ({ request }) =>
  handleRpc(request, 'verify-application-vat', verifyApplicationVat);

import type { APIRoute } from 'astro';
import { submitGuestApplication } from '../../../backend/wholesale/guest-application.server';
import { handleRpc } from '../../../backend/rpc';

export const POST: APIRoute = ({ request }) =>
  handleRpc(request, 'submit-guest-application', submitGuestApplication);

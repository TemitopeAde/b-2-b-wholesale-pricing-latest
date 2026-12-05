import { extensions } from '@wix/astro/builders'
import config from './public-pricing-api-documentation.config.ts';

export default extensions.dashboardModal({
  id: '75596871-696b-4294-8bc7-4ee498d5d3bd',
  title: config.title,
  width: config.width,
  height: config.height,
  component: './extensions/dashboard/modals/public-pricing-api-documentation/public-pricing-api-documentation.tsx',
});

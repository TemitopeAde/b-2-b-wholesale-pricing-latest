import type { FC, ReactNode } from 'react';
import { dashboard } from '@wix/dashboard';
import { Box, CustomModalLayout, Text, WixDesignSystemProvider } from '@wix/design-system';
import '@wix/design-system/styles.global.css';
import config from './public-pricing-api-documentation.config.ts';
import styles from './public-pricing-api-documentation.module.css';

const ENDPOINT_PATH = '/api/pricing/get-wholesale-prices-by-product-ids';
const APP_ORIGIN = import.meta.env.ORIGIN || window.location.origin;
const appUrl = (path: string) => new URL(path, APP_ORIGIN).href;
const endpointUrl = appUrl(ENDPOINT_PATH);

const Section: FC<{ title: string; children: ReactNode }> = ({ title, children }) => (
  <section className={styles.section}>
    <Text as="h3" size="medium" weight="bold">{title}</Text>
    {children}
  </section>
);

const Code: FC<{ children: string }> = ({ children }) => <pre className={styles.code}>{children}</pre>;

const Modal: FC = () => (
  <WixDesignSystemProvider>
    <CustomModalLayout
      width={config.width}
      maxHeight={config.height}
      title={config.title}
      subtitle="cURL reference for custom product catalogues and trusted backends."
      showHeaderDivider={false}
      showFooterDivider={false}
      closeButtonProps={{ size: 'small' }}
      primaryButtonText="Close"
      primaryButtonOnClick={() => dashboard.closeModal()}
      content={(
        <div className={styles.content}>
          <Box direction="vertical" gap="SP3">
            <Text>
              This endpoint returns the retail price and the price the current customer pays. Approved wholesale members receive their applicable wholesale price; guests and customers without a matching rule receive the retail price as their effective price.
            </Text>

            <Section title="Endpoint and request">
              <Text size="small"><strong>POST</strong> {endpointUrl}</Text>
              <Text size="small">Send the Wix app access token as a Bearer token in <code>Authorization</code>. Keep it private and make requests from a trusted backend or terminal.</Text>
              <Code>{`export WIX_ACCESS_TOKEN='<Wix-app-access-token>'
curl --request POST \\
  '${endpointUrl}' \\
  --header 'Content-Type: application/json' \\
  --header "Authorization: Bearer \${WIX_ACCESS_TOKEN}" \\
  --data '{
    "productIds": ["wix-product-id-1", "wix-product-id-2"],
    "memberId": "current-member-id"
  }'`}</Code>
              <Text size="small">Each request accepts 1–100 unique Wix product IDs. Omit <code>memberId</code> for guests. For a member request, provide the ID identified by your trusted backend; do not accept arbitrary member IDs from a public client.</Text>
            </Section>

            <Section title="Set up authentication">
              <ol className={styles.list}>
                <li>Use <strong>Generate access token</strong> below to create a token for this app installation, then copy it.</li>
                <li>Store the token in a trusted backend secret store and send it in the <code>Authorization</code> header as a Bearer token.</li>
                <li>Tokens expire. Generate a fresh token when the current one expires.</li>
                <li>Never place the token in browser code, browser storage, source control, or a response sent to the browser.</li>
              </ol>
            </Section>

            <Section title="Wix OAuth token (app backend)">
              <Text size="small">The app backend gets its installation ID from the Wix SDK token context. Price lookup requests use the resulting client-credentials token as their Bearer authorization.</Text>
              <Code>{`import { auth } from '@wix/essentials';

const { instanceId } = await auth.getTokenInfo();
if (!instanceId) throw new Error('This app installation is unavailable.');`}</Code>
              <Text size="small">Use the SDK-provided <code>instanceId</code> with the app client ID and secret. Keep both the secret and access token server-side. The XSRF cookie is not needed for this server-to-server request.</Text>
              <Code>{`export WIX_CLIENT_ID='<app-client-id>'
export WIX_CLIENT_SECRET='<app-client-secret>'
export WIX_INSTANCE_ID='<instance-id-from-auth.getTokenInfo()>'

curl --location 'https://www.wixapis.com/oauth2/token' \\
  --header 'Content-Type: application/json' \\
  --data "{\\
    \\\"grant_type\\\": \\\"client_credentials\\\",\\
    \\\"client_id\\\": \\\"\${WIX_CLIENT_ID}\\\",\\
    \\\"client_secret\\\": \\\"\${WIX_CLIENT_SECRET}\\\",\\
    \\\"instance_id\\\": \\\"\${WIX_INSTANCE_ID}\\\"\\
  }"`}</Code>
              <Text size="small">The response has <code>access_token</code>, <code>token_type</code>, and <code>expires_in</code>. The example token is redacted; never paste a live access token into docs or source control.</Text>
            </Section>

            <Section title="Dashboard access-token endpoint">
              <Text size="small">The Settings page uses <code>POST /api/pricing/generate-public-pricing-access-token</code> to create and display the token with a copy button. It requires the active Wix dashboard collaborator and app installation context. A normal terminal cURL request does not include that context and will fail.</Text>
              <Code>{`curl --request POST \\
  '${appUrl('/api/pricing/generate-public-pricing-access-token')}' \\
  --header 'Content-Type: application/json' \\
  --data '{"args": []}'`}</Code>
            </Section>

            <Section title="Response fields">
              <Code>{`{
  "success": true,
  "currency": "USD",
  "prices": {
    "wix-product-id-1": {
      "productId": "wix-product-id-1",
      "retailPrice": 100,
      "formattedRetailPrice": "$100.00",
      "wholesalePrice": 80,
      "formattedWholesalePrice": "$80.00",
      "effectivePrice": 80,
      "formattedEffectivePrice": "$80.00",
      "currency": "USD",
      "eligible": true,
      "hasWholesalePrice": true,
      "variants": []
    }
  }
}`}</Code>
              <Text size="small"><code>retailPrice</code> is the base/list price paired with a wholesale price, matching the existing pricing plugins; when wholesale does not apply, the retail sale price is used when available. <code>wholesalePrice</code> is null when no wholesale rule applies. <code>effectivePrice</code> is always populated and is the value to display or sort on.</Text>
              <Text size="small">Products with variants include a <code>variants</code> array with each variant ID and its retail, wholesale, and effective prices. Product-level effective price is the lowest variant effective price.</Text>
            </Section>

            <Section title="Batching and full-catalogue price sorting">
              <Text size="small">Filter the catalogue with your existing product query, collect every matching product ID, then send cURL requests with chunks of at most 100 IDs. Merge the returned <code>prices</code> maps by product ID and sort the complete filtered result set by <code>effectivePrice</code>.</Text>
              <Text size="small">For high-volume catalogues, cache results for the current page request and avoid repeating the same IDs. The endpoint prices IDs you provide; it does not apply your catalogue filters or retrieve the catalogue itself.</Text>
            </Section>

            <Section title="Rules and variants">
              <Text size="small">Wholesale pricing is returned only when the current member is approved and has a matching active product, category, or global pricing rule. Rule eligibility is checked on the server. The member ID alone never grants a wholesale price.</Text>
              <Text size="small">When a product has managed variants, the matching product rule is applied to each variant’s own retail price. Variant options and selection remain the catalogue’s responsibility.</Text>
            </Section>

            <Section title="Limits and errors">
              <ul className={styles.list}>
                <li>Maximum 100 unique product IDs per request; split larger catalogues into batches.</li>
                <li><code>400</code>: malformed JSON, invalid IDs/member ID, empty list, or too many IDs.</li>
                <li><code>401</code>: missing, invalid, or expired Wix app access token.</li>
                <li><code>502</code>: Wix pricing data is temporarily unavailable.</li>
                <li>A missing product is returned in <code>prices[id]</code> with <code>error: "product_not_found"</code>; other products in the batch still return prices.</li>
                <li>Guests and unapproved members receive valid retail prices; check <code>eligible</code>, <code>hasWholesalePrice</code>, and <code>reason</code> to distinguish that from a wholesale price.</li>
              </ul>
            </Section>
          </Box>
        </div>
      )}
    />
  </WixDesignSystemProvider>
);

export default Modal;

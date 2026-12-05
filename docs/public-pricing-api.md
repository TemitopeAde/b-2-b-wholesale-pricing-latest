# Public Batch Pricing API

This API lets a custom Wix catalogue show both the retail display price and the price the current customer pays. Approved wholesale customers receive their applicable wholesale price; guests and customers without a matching rule receive the retail price as their effective price.

## Endpoint

```http
POST https://<your-published-app-host>/api/pricing/get-wholesale-prices-by-product-ids
Content-Type: application/json
Authorization: Bearer <Wix-app-access-token>
```

The exact published endpoint URL is shown in **Dashboard → Settings → Public pricing API → API documentation**.

## Authentication and setup

Send a Wix app access token in `Authorization: Bearer <token>`. Generate one from **Settings → Public pricing API → Generate access token**, then use the Copy access token button. The token expires; generate a fresh one when needed. Keep it in a trusted backend or terminal environment, never in browser code, browser storage, source control, or a response sent to the browser.

The app’s token-generation route uses the app client secret configured as `WIX_CLIENT_SECRET` on the server. The app ID is read from its Wix project config; `WIX_CLIENT_ID` can override it for local testing. Keep both app credentials server-side.

### Wix OAuth access token (app backend)

The app backend can get the current installation ID from the Wix SDK token context. In a Wix API backend extension, use `auth.getTokenInfo()` from `@wix/essentials`:

```ts
import { auth } from '@wix/essentials';

const { instanceId } = await auth.getTokenInfo();
if (!instanceId) throw new Error('This app installation is unavailable.');
```

Use that installation ID with the app client ID and secret to request an app access token. Keep the client secret and returned access token in trusted server-side storage. The `XSRF-TOKEN` cookie is not needed for this server-to-server client-credentials request.

```bash
export WIX_CLIENT_ID='<app-client-id>'
export WIX_CLIENT_SECRET='<app-client-secret>'
export WIX_INSTANCE_ID='<instance-id-from-auth.getTokenInfo()>'

curl --location 'https://www.wixapis.com/oauth2/token' \
  --header 'Content-Type: application/json' \
  --data "{\
    \"grant_type\": \"client_credentials\",\
    \"client_id\": \"${WIX_CLIENT_ID}\",\
    \"client_secret\": \"${WIX_CLIENT_SECRET}\",\
    \"instance_id\": \"${WIX_INSTANCE_ID}\"\
  }"
```

The response includes an access token and its lifetime. Example based on the response you provided, with the credential redacted:

```json
{
  "access_token": "<redacted-access-token>",
  "token_type": "Bearer",
  "expires_in": 14400
}
```

Use the access token in the pricing endpoint’s `Authorization: Bearer` header and request a fresh one after it expires. The endpoint uses this app token to access the installation’s Wix data. The token is not a Wix visitor token and should not be treated as one.

The endpoint accepts an optional `memberId`. Supply the current member ID only from a trusted backend that has already identified the caller; do not accept an arbitrary ID from a public client. The API confirms the member exists on the installation’s site and checks wholesale approval and applicable rules on the server.

## Generate an app access token

`POST /api/pricing/generate-public-pricing-access-token` requests a Wix app access token using the current installation ID from `auth.getTokenInfo()` and the app credentials configured on the server. The Settings page has a **Generate access token** button and a **Copy access token** button. The token is returned to the authenticated dashboard collaborator, expires after the returned `expiresIn` duration, and must be kept private. Use the dashboard buttons instead of calling this route from a regular terminal.

```http
POST /api/pricing/generate-public-pricing-access-token
Content-Type: application/json

{"args": []}
```

Success response:

```json
{
  "result": {
    "accessToken": "<redacted-access-token>",
    "tokenType": "Bearer",
    "expiresIn": 14400
  }
}
```

## Request

```json
{
  "productIds": ["wix-product-id-1", "wix-product-id-2"],
  "memberId": "current-member-id"
}
```

| Field | Required | Description |
| --- | --- | --- |
| `productIds` | Yes | One to 100 unique Wix product IDs. Duplicates are removed. |
| `memberId` | No | Current member ID supplied by a trusted caller. Omit for guests. |

The site’s primary payment currency is used. Currency conversion is not requested or performed by this endpoint.

## Response

```json
{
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
      "reason": null,
      "variants": []
    }
  }
}
```

Each `prices` entry is keyed by product ID.

| Field | Meaning |
| --- | --- |
| `retailPrice` | Retail price paired with the wholesale value. When wholesale applies, this is the base/list price used by the existing pricing plugins. When it does not, the sale price is used when available. |
| `wholesalePrice` | Wholesale price when an applicable approved rule exists; otherwise `null`. |
| `effectivePrice` | Price this customer pays. Use this value for display and price sorting. It equals retail price when wholesale does not apply. |
| `formattedRetailPrice`, `formattedWholesalePrice`, `formattedEffectivePrice` | Prices formatted in the site currency. The wholesale formatted value is `null` when there is no wholesale price. |
| `eligible` | Whether the supplied current member is an approved wholesale member. |
| `hasWholesalePrice` | Whether an applicable wholesale rule produced a price for this product. |
| `reason` | `no_member`, `not_approved`, `no_matching_rule`, or `null`. |
| `variants` | Effective price details for each price-bearing variant, when the product has managed variants. |

Each variant contains `variantId`, `retailPrice`, `formattedRetailPrice`, `wholesalePrice`, `formattedWholesalePrice`, `effectivePrice`, `formattedEffectivePrice`, and `hasWholesalePrice`. A product’s top-level price uses the minimum of its variant prices, which supports catalogue price-range display and sorting.

Missing products do not fail the whole batch. Their entry is `{ "productId": "…", "error": "product_not_found" }`.

## cURL example

Run this from a trusted backend or terminal. Keep the access token private. Omit `memberId` for a guest request; for a member request, provide the ID obtained by your trusted backend.

```bash
export WIX_ACCESS_TOKEN='<Wix-app-access-token>'
curl --request POST \
  'https://<your-published-app-host>/api/pricing/get-wholesale-prices-by-product-ids' \
  --header 'Content-Type: application/json' \
  --header "Authorization: Bearer ${WIX_ACCESS_TOKEN}" \
  --data '{
    "productIds": ["wix-product-id-1", "wix-product-id-2"],
    "memberId": "current-member-id"
  }'
```

## Batching and price sorting

The API prices IDs supplied by the caller; it does not apply catalogue filters or retrieve all products. To sort the full filtered result set, first get all matching products from the catalogue query, then price every ID in batches of at most 100, merge the responses, and sort the products by `effectivePrice`.

Send each batch with the same cURL request, replacing `productIds` with up to 100 IDs. Merge the returned `prices` maps by product ID, then sort the filtered catalogue using each entry’s `effectivePrice`. For around 4,105 catalogue products, this is about 42 requests. Run batches sequentially or with low concurrency, and reuse results for the current catalogue request rather than requesting the same IDs repeatedly.

## Wholesale and variant behavior

- Wholesale prices are returned only for approved members and matching active rules.
- Matching uses the app’s existing product, category, and global rule priority.
- A product with managed variants returns a price entry per variant using that variant’s own retail price and the matching product rule.
- Guests, non-wholesale members, and wholesale members without a matching rule receive retail `effectivePrice` values.
- This is a display and sorting API. Cart and checkout continue to validate and apply pricing using Wix’s pricing integrations.

## Limits and errors

| HTTP status | Meaning |
| --- | --- |
| `200` | Prices returned. Individual missing products may have an `error` in their map entry. |
| `400` | Invalid JSON, product IDs, member ID, empty product list, or more than 100 IDs. |
| `401` | Missing, invalid, or expired Wix app access token. |
| `502` | Wix pricing or site data is temporarily unavailable. Retry with backoff. |

Keep each request at or below 100 product IDs. The endpoint does not promise a fixed requests-per-minute allowance; use batching and avoid repeated calls for the same IDs.

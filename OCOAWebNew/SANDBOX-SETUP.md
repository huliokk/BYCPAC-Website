# Square ticket checkout

## Production deployment (Render)

The deployable server is `checkout-server.js` (`npm start`), not `sandbox-server.js`. The public registration form uses $26/adult and $16/child, 1-10 tickets per order, and an optional donation of $0-$500. No extra charges are added. Buyer contact information, paid orders, and receipts remain in Square; this website does not issue separate tickets or save an attendee database. A created checkout link is not proof of payment. Use completed payments in Square to confirm admission.

Host the entire `OCOAWebNew` website and backend together on one Render Web Service. GitHub Pages alone cannot run this checkout.

1. Before publishing, remove any actual credentials you entered in this document or other source files. The examples below must remain placeholders. Store secrets only in terminal environment variables or Render's Environment settings. If credentials were committed or shared, rotate them before deploying. Do not commit `node_modules`, `.env` files, Google credential downloads, or terminal history.
2. Publish the website code and assets to your GitHub repository. This folder must be tracked in Git for Render to see it; local untracked files are not deployed.
3. Sign in to [Render](https://dashboard.render.com/), connect the repository, and create a **Web Service**. Use root directory `OCOAWebNew`, runtime **Node**, build command `npm ci`, start command `npm start`, and health check `/health`. Choose an always-on paid service for checkout rather than a free service that sleeps. Alternatively, create a Blueprint using the repository's `render.yaml`; it starts in sandbox mode.
4. Add these Render environment variables privately:
   - `NODE_ENV`: `production`
   - `SQUARE_ENVIRONMENT`: initially `sandbox`
   - `SQUARE_ACCESS_TOKEN`: the sandbox access token for the first hosted test
   - `SQUARE_LOCATION_ID`: the matching sandbox location ID
   - `PUBLIC_BASE_URL`: the exact HTTPS origin of the Render service (for example, `https://your-service.onrender.com`, without a path or `#events`). Update it after Render assigns your service address, then redeploy.
   Render supplies `PORT`. No Square application ID or Google configuration is needed for this server.
5. Open the hosted site's `/#events` and complete a sandbox test. Check mixed adult/child quantities and a donation: 2 adults, 3 children, and $12.34 donation must total **$112.34**. Check the matching order and payment in the Square Sandbox dashboard. Sandbox checkout UI is different from the real checkout.
6. To go live, change `SQUARE_ENVIRONMENT` to `production` and replace both `SQUARE_ACCESS_TOKEN` and `SQUARE_LOCATION_ID` with matching **production** values in Render. Redeploy. Never mix sandbox and production credentials. Older open tabs detect the mode change and ask buyers to review the live total before continuing; refresh the page after a code deployment. Saved sandbox selections are preserved, but their checkout keys are not reused for real payments. The application needs `ORDERS_READ`, `ORDERS_WRITE`, and `PAYMENTS_WRITE` if using OAuth.
7. Confirm that the form no longer shows a sandbox warning, redirects to the real Square checkout, and shows the exact total. With the owner's approval, make a real purchase, verify a completed payment and receipt in Square, and refund it if appropriate. Do not enter a Square test card in production. This step is not automated by this repository.
8. Update all ticket QR codes, website links, and printed materials to point to the deployed website's `/#events`, not the old fixed Square ticket link. The old ticket QR was removed from the page because it bypasses registration. The standalone donation link and QR are unchanged.

For a custom domain, configure it on Render and update `PUBLIC_BASE_URL` to that HTTPS origin. Choose one canonical address for checkout and redirect alternate domains to it; cross-origin checkout requests are rejected.

Checkout requests are limited to 60 per minute and 5 concurrent Square calls per server process. For larger events, review limits and add platform-level abuse protection. There is no event-capacity or reserved-seat tracking. Square receipts are payment receipts, not charitable tax receipts.

### Limited complimentary admission

The deployable form supports the case-sensitive coupon `GalaFreeAdmission` when `COUPON_DATABASE_URL` is configured. It makes all selected adult and child tickets free, with **20 complimentary tickets total**, not 20 registrations. The existing 1-10 tickets per registration limit still applies. Donations are not discounted. Do not publish the code in public promotional text unless unrestricted access is intended.

Coupon users enter their name and email. Square stores these in the order metadata (`registrant_name`, `registrant_email`) and ticket line-item notes. A donation uses Square checkout and is not a confirmed paid registration until payment completes. Without a donation, the server creates a $0 Square order and completes it using `PayOrder` with no payment IDs; the page displays the Square order number. There is no charge, separate issued ticket, or guaranteed email receipt for a free order.

PostgreSQL stores the reserved ticket count, checkout keys, selection fingerprints, and Square results, not the registrant's name or email directly. A transaction locks the campaign counter before allocating tickets. Sandbox and production use separate campaigns. Retries with the same key and selection reuse the allocation and Square idempotency keys, including across deployments.

Tickets count toward the allowance as soon as checkout/registration is requested. **Abandoned checkouts and uncertain or failed Square requests retain their reservations.** Never reset the counter, delete reservations, or reuse a new empty production database to restore capacity: an existing checkout might still be payable. Organizer review and confirmed cancellation of outstanding Square orders/links are required before any manual reclamation. There is no automated reservation expiry or administrator release UI.

#### Development on Render Free PostgreSQL

Keep the existing production service unchanged. Create a separate **Free** Render Postgres database and **Free** Web Service in the same region:

- Repository: the same website repository; select the development branch containing the coupon changes.
- Root directory: `OCOAWebNew`; build: `npm ci`; health check: `/health`.
- Start: `COUPON_TEST_DATABASE_URL="$COUPON_DATABASE_URL" npm run test:coupon-db && npm start`.
- `SQUARE_ENVIRONMENT=sandbox`; enter matching sandbox token/location privately.
- `PUBLIC_BASE_URL`: the new development service's exact HTTPS origin.
- `COUPON_DATABASE_URL`: the database's internal connection URL, entered privately in the development service only. Never paste it into source files or chat.

The start command runs a real PostgreSQL integration test with two independent pools, concurrent allocations reaching exactly 20 tickets, retries, and reconnection persistence. It removes only its own randomly named test campaign and does not consume the sandbox coupon allowance. Startup fails explicitly if the integration test or configured database is unavailable. Normal paid checkout remains available without coupon setup when `COUPON_DATABASE_URL` is absent.

Render Free Postgres [expires after 30 days and has no backups](https://render.com/docs/free#free-postgres). Use it for development only. Before enabling the production coupon, choose durable storage and migrate any existing production campaign and reservations intact. Changing the Square location or replacing the database also changes/reset its campaign; do not do this while registrations or outstanding coupon checkouts exist. Never copy live Square credentials into the sandbox service.

### Local test of the deployable server

In the same PowerShell terminal where you set your sandbox credentials:

```powershell
cd "D:\Users\Hua Hu\AntiGravity\OCOAWebNew"
$env:SQUARE_ENVIRONMENT = 'sandbox'
$env:SQUARE_ACCESS_TOKEN = $env:SQUARE_SANDBOX_ACCESS_TOKEN
$env:SQUARE_LOCATION_ID = $env:SQUARE_SANDBOX_LOCATION_ID
$env:PUBLIC_BASE_URL = 'http://localhost:4000'
$env:PORT = '4000'
npm.cmd start
```

Keep the terminal open and use http://localhost:4000/#events. The static preview on port 8000 cannot create checkout links. The older sandbox server on port 3000 remains a separate test flow with older prices.

## Older local sandbox tests

The Square-hosted checkout test for the 2027 Chinese New Year Gala charges $25 per adult and $15 per child, with a maximum of 10 tickets per test purchase and an optional donation of up to $500. The server creates a Square sandbox order with separate line items; Square hosts checkout and collects buyer contact details. This is a test: it does not process real payments, issue tickets, or create tax receipts. Do not deploy this local server or use it for production.

The older embedded card-entry test remains available separately under Events. It still uses $30 per adult and supports the optional Google receipt setup below. It is not the new hosted checkout.

1. Install Node.js 20 or newer.
2. In the [Square Developer Console](https://developer.squareup.com/apps), select your application and switch to **Sandbox**. Copy its sandbox application ID and sandbox access token from Credentials, and its sandbox location ID from Locations. These must all belong to the same sandbox application/account.
3. Optional: to enable automatic email for the older embedded test (not needed for Square-hosted checkout):
   - In [Google Cloud Console](https://console.cloud.google.com/), create or select a project and enable the **Gmail API**.
   - Configure the Google Auth Platform consent screen. For an external app in testing, add the Gmail sender account as a test user. Request `openid`, `email`, and `https://www.googleapis.com/auth/gmail.send` permissions.
   - Under **Clients**, create an OAuth client of type **Desktop app**. Copy its client ID and client secret; do not put them in the website or share them.
   - See Google's [desktop OAuth guide](https://developers.google.com/identity/protocols/oauth2/native-app) and [consent setup guide](https://developers.google.com/workspace/guides/configure-oauth-consent) for details.
4. In PowerShell, change to the website folder, install dependencies, set the values in your current terminal session, and start the server. Enter credentials in PowerShell, not in this file:

   ```powershell
   cd "D:\Users\Hua Hu\AntiGravity\OCOAWebNew"
   npm.cmd install
   $env:SQUARE_SANDBOX_APPLICATION_ID = 'your sandbox application ID'
   $env:SQUARE_SANDBOX_LOCATION_ID = 'your sandbox location ID'
   $env:SQUARE_SANDBOX_ACCESS_TOKEN = 'your sandbox access token'
   $env:GMAIL_ADDRESS = 'your Gmail sender address'
   $env:GOOGLE_OAUTH_CLIENT_ID = 'your desktop OAuth client ID'
   $env:GOOGLE_OAUTH_CLIENT_SECRET = 'your desktop OAuth client secret'
   node .\sandbox-server.js
   ```

   Keep credentials private. Do not commit them or put them in website files. Stop the server with Ctrl+C. To test payments without email, omit all three Google variables; email will be disabled.
5. Open http://localhost:3000/ and find **Ticket registration — Square hosted checkout test** under Events. Select the adult and child quantities and optional donation, check the total, and select **Continue to Square (test)**. Square displays the order and collects contact details. If checkout creation is uncertain, retry without reloading; the same request key is reused.
6. On the Square sandbox page, use Square's test Visa `4111 1111 1111 1111`, Mastercard `5105 1051 0510 5100`, or American Express `3400 000000 00009`. Use CVV `111` (American Express: `1111`), any future expiration date, and a valid postal code. Never enter a real card. See [Square's sandbox test cards](https://developer.squareup.com/docs/devtools/sandbox/payments) for decline and authentication tests.
7. Check the order and test payment in the Square Sandbox dashboard. Square handles checkout and receipts; no separate ticket is issued by this website.
8. For the older embedded test only, expand **Older card-entry test**. To email its test receipt, connect Google before payment. Google may show an unverified-app warning for your testing app; proceed only if you recognize the application you created. Google tokens are held in server memory only. Gmail accepting a message does not guarantee inbox delivery; check the inbox and server output before retrying. The on-page receipt is not saved and disappears on reload.

The existing public ticket link and QR code are unchanged and do not use this form. GitHub Pages cannot run the payment backend. A public or live integration requires a separately hosted backend, HTTPS, production credentials, and additional security and fulfillment work.

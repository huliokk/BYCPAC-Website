# Square ticket checkout

## Production deployment (Render)

The deployable server is `checkout-server.js` (`npm start`), not `sandbox-server.js`. The public registration form uses $25/adult and $20/child before discounts, 1-10 tickets per order, and an optional donation of $0-$500. A 5% convenience fee applies to the discounted ticket and donation subtotal. With QR tickets disabled (the default), buyer contact information, paid orders, and receipts remain in Square; the website does not issue separate tickets or save an attendee database. A created checkout link is not proof of payment. Use completed payments in Square to confirm admission. QR tickets are opt-in in both sandbox and production; complete the ticket rollout below before enabling them for live sales.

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
   Render supplies `PORT`. No Square application ID is needed. Google configuration is required only when Gmail ticket delivery is enabled.
5. Open the hosted site's `/#events` and complete a sandbox test. Check mixed adult/child quantities and a donation: 2 adults, 3 children, and $12.34 donation must total **$128.46**. Check the matching order and payment in the Square Sandbox dashboard. Sandbox checkout UI is different from the real checkout.
6. To go live, change `SQUARE_ENVIRONMENT` to `production` and replace both `SQUARE_ACCESS_TOKEN` and `SQUARE_LOCATION_ID` with matching **production** values in Render. Redeploy. Never mix sandbox and production credentials. Older open tabs detect the mode change and ask buyers to review the live total before continuing; refresh the page after a code deployment. Saved sandbox selections are preserved, but their checkout keys are not reused for real payments. The application needs `ORDERS_READ`, `ORDERS_WRITE`, and `PAYMENTS_WRITE` if using OAuth.
7. Confirm that the form no longer shows a sandbox warning, redirects to the real Square checkout, and shows the exact total. With the owner's approval, make a real purchase, verify a completed payment and receipt in Square, and refund it if appropriate. Do not enter a Square test card in production. This step is not automated by this repository.
8. Update all ticket QR codes, website links, and printed materials to point to the deployed website's `/#events`, not the old fixed Square ticket link. The old ticket QR was removed from the page because it bypasses registration. The standalone donation link and QR are unchanged.

For a custom domain, configure it on Render and update `PUBLIC_BASE_URL` to that HTTPS origin. Choose one canonical address for checkout and redirect alternate domains to it; cross-origin checkout requests are rejected.

Checkout requests are limited to 60 per minute and 5 concurrent Square calls per server process. For larger events, review limits and add platform-level abuse protection. There is no event-capacity or reserved-seat tracking. Square receipts are payment receipts, not charitable tax receipts.

Ticket prices are $25 per adult and $20 per child. The prefilled `Early Bird` code is applied only on request, reducing prices to $20 and $15 respectively before January 15, 2027 at midnight Eastern Time (05:00 UTC). The server enforces expiry. An accepted existing checkout keeps its original pricing when retried; new requests using old pricing are rejected. Email confirmation must match before a new ticket registration. A separate 5% convenience fee, rounded to the nearest cent, applies to the discounted ticket subtotal plus donation and is included as a Square line item. A $0 complimentary registration has no fee; donations on complimentary registrations incur the fee.

### Limited complimentary admission

The deployable form supports the case-sensitive coupon `GalaFreeAdmission` when `COUPON_DATABASE_URL` is configured. It makes all selected adult and child tickets free, with **100 complimentary tickets total per campaign**, not 100 registrations. Startup upgrades the previous 20-ticket database constraint without resetting counters or reservations. The existing 1-10 tickets per registration limit still applies. Donations are not discounted. Do not publish the code in public promotional text unless unrestricted access is intended.

Coupon users enter their name and email. Square stores these in the order metadata (`registrant_name`, `registrant_email`) and ticket line-item notes. A donation uses Square checkout and is not a confirmed paid registration until payment completes. Without a donation, the server creates a $0 Square order and completes it using `PayOrder` with no payment IDs; the page displays the Square order number. There is no charge or guaranteed Square email receipt for a free order. Separate QR tickets and ticket emails are available only when the ticket feature below is enabled.

PostgreSQL stores the reserved ticket count, checkout keys, selection fingerprints, and Square results, not the registrant's name or email directly. A transaction locks the campaign counter before allocating tickets. Sandbox and production use separate campaigns. Retries with the same key and selection reuse the allocation and Square idempotency keys, including across deployments.

Tickets count toward the allowance as soon as checkout/registration is requested. **Abandoned checkouts and uncertain or failed Square requests retain their reservations.** Returning to the purchase form with a signed cancellation token asks Square to delete the previous payment link; a complimentary reservation is released only after cancellation is confirmed. Paid, open, or otherwise unverified orders remain reserved. Never reset the counter, delete reservations, or reuse a new empty production database to restore capacity: an existing checkout might still be payable. There is no automated reservation expiry or administrator release UI.

#### Development on Render Free PostgreSQL

Keep the existing production service unchanged. Create a separate **Free** Render Postgres database and **Free** Web Service in the same region:

- Repository: the same website repository; select the development branch containing the coupon changes.
- Root directory: `OCOAWebNew`; build: `npm ci`; health check: `/health`.
- Start: `COUPON_TEST_DATABASE_URL="$COUPON_DATABASE_URL" npm run test:coupon-db && npm start`.
- `SQUARE_ENVIRONMENT=sandbox`; enter matching sandbox token/location privately.
- `PUBLIC_BASE_URL`: the new development service's exact HTTPS origin.
- `COUPON_DATABASE_URL`: the database's internal connection URL, entered privately in the development service only. Never paste it into source files or chat.

The start command runs real PostgreSQL integration tests with independent pools: migration from the previous 20-ticket constraint without losing reservations, concurrent allocations reaching exactly 100 tickets, ticket issuance and reconnection persistence, duplicate check-in rejection, and email outbox leases/retries. Tests create the ticket tables but do not enable QR registration or import older orders. They remove only their own randomly named test campaigns and migration-test schema and do not consume the sandbox coupon allowance. Startup fails explicitly if an integration test or configured database is unavailable. Normal paid checkout remains available without coupon setup when `COUPON_DATABASE_URL` is absent.

Render Free Postgres [expires after 30 days and has no backups](https://render.com/docs/free#free-postgres). Use it for development only. Before enabling the production coupon, choose durable storage and migrate any existing production campaign and reservations intact. Changing the Square location or replacing the database also changes/reset its campaign; do not do this while registrations or outstanding coupon checkouts exist. Never copy live Square credentials into the sandbox service.

### QR tickets, registration records and email (opt-in)

This feature is opt-in with `ENABLE_TICKETS=true`; missing database, webhook, staff or email settings fail startup explicitly in either environment. Verify the sandbox flow first and leave production tickets disabled until its separate configuration is ready. Only **new registrations** receive QR tickets; older Square and coupon orders are not imported.

1. Keep the sandbox Square credentials, canonical `PUBLIC_BASE_URL`, and existing `COUPON_DATABASE_URL`. Ticket records use the **same database and connection pool** as the coupon reservations.
2. In the Square Developer Console, select the sandbox application and create a webhook subscription for:
   - `payment.created`, `payment.updated`
   - `refund.created`, `refund.updated`
   - `order.updated`
   - Notification URL: `https://ocoa-coupon-development.onrender.com/api/square-webhook`, or the equivalent exact canonical origin for your development service. No trailing slash. Use API version `2025-10-16`. OAuth integrations additionally need `PAYMENTS_READ` for payment/refund verification and `ORDERS_READ` plus `ORDERS_WRITE` to cancel payment links when buyers return to edit.
3. Save the subscription's signature key privately as `SQUARE_WEBHOOK_SIGNATURE_KEY` in the **development** Render service. Verification signs the exact notification URL plus raw request body. Do not paste the key into chat or source files.
4. Choose an email provider. Resend is the default; set up [Resend](https://resend.com/docs/dashboard/domains/introduction), then enter `RESEND_API_KEY` and `TICKET_EMAIL_FROM` privately in Render. For attendee emails, verify a sender domain you control. The initial `onboarding@resend.dev` sender is restricted to eligible account-owner recipients. Alternatively, use **Gmail with OAuth**, following the setup below; no custom domain is required. Both providers use HTTPS APIs, not SMTP.
5. Set a private, strong shared `TICKET_STAFF_PASSWORD` (16-256 characters). Give it only to admission staff, never to ticket buyers. Set `ENABLE_TICKETS=true` only after all settings are ready, then redeploy. Missing settings fail startup explicitly. Before tickets are issued, setting the flag to `false` restores the previous checkout behavior; after issuance, disabling it also makes ticket lookup and admission unavailable.
6. Refresh older registration tabs after deployment. New pending payment links are canceled automatically when buyers return to edit; older saved checkouts without a signed cancellation token remain locked and require organizer review in Square.
7. Verify a new free registration, then a paid **sandbox** registration. Confirm that each selected adult/child receives one unique downloadable QR, that the email reaches an eligible private test inbox, and that staff cannot admit the same ticket twice. Do not use real payment cards. Also test a completed partial refund: all tickets for that registration must become blocked.

`gala_ticket_registrations` saves the name/email, adult/child counts, donation, coupon, checkout key/fingerprint, Square order/payment-link/payment IDs and status, private booking token, and durable email outbox. `gala_admission_tickets` stores each ticket's type, ordinal, unique private QR token and check-in timestamp. Registration APIs expose quantities, order/status and ticket links, **not attendee names or emails**. Tokens are bearer links: keep them private and out of logs, analytics and public posts.

Newly prepared ticket emails include an additional thank-you when the registration includes a donation. Previously prepared email payloads remain unchanged on retry.

Paid checkout first creates a pending registration. Neither creating a payment link nor visiting its return page issues tickets. A signed Square notification triggers authenticated payment/order retrieval; exact USD amount, location, order reference, `ticket_registration_id` metadata and a `COMPLETED` payment must match before tickets are issued. The matching order can be `OPEN` or `COMPLETED`: [Square payment-link digital fulfillments can leave fully paid orders open](https://developer.squareup.com/docs/checkout-api/common-pitfalls). Draft, cancelled and unknown order states cannot issue tickets. The metadata identifies the new database registration and prevents older paid orders from being imported. A confirmed $0 coupon order can issue tickets immediately. Repeated checkout requests and webhook deliveries do not duplicate tickets. Notifications arriving before order attachment can recover the registration using its verified Square order reference and metadata.

The booking page `/tickets/{private-token}` shows payment/email state, each individual QR and a download link. Its paid Square checkout returns to that page. Each QR encodes `/ticket/{private-token}`, a public validity page. **A GET/scan never checks anyone in.** Staff enter the shared password on that page, then explicitly select **Ticket checking** to record admission. A database transaction prevents duplicate admission, including simultaneous scans. Checked-in, blocked, and missing tickets show a full-page red invalid-ticket warning instead of staff controls; a duplicate-admission response refreshes the authoritative status. Temporary lookup failures remain verification errors, not claims that the ticket is invalid. Booking-page QR downloads remain unchanged. Staff sessions expire after four hours; the cookie is HttpOnly, SameSite Strict and Secure on HTTPS. Staff POSTs require the canonical same origin, and login is limited to 10 attempts/minute per server process.

Staff can use `/coupon-admin.html` and the existing staff password to generate up to 300 individual codes per request, view their status, download a CSV, and disable available codes. Each code covers every ticket in one order (up to 10); donations and the usual 5% donation fee remain payable. Codes must be reserved before January 16, 2027 at 12:00 a.m. Eastern; an already-reserved checkout may complete afterward. These codes are independent of the existing shared coupon and its 100-ticket allowance. Anyone holding a code can use it, so protect the staff password and CSV and send codes privately.

An individual code is reserved atomically when checkout begins and marked used when the free order or donation payment is confirmed. Failed, abandoned, and canceled donation checkouts retain their reservations for organizer review: Square has not documented whether a payment already in flight can complete after link cancellation. The staff page shows the Square order ID when known. Do not generate replacements or modify database state without reviewing the associated Square order and payments. Reserved and used codes cannot be disabled from the staff page. If code generation times out, refresh the list before trying again, because the request may have succeeded. Sandbox and production codes are separate.

The invalid-ticket warning attempts to speak automatically using the device's speech synthesis. Browsers may block automatic audio or lack a voice; staff can use **Play warning** when supported and should always rely on the visual warning.

Returning to registration, including browser Back, checks the saved booking through the read-only registration API. Confirmed free or paid bookings clear only the browser's saved checkout and show a fresh form; this never submits another purchase or changes existing tickets/reservations. An unfinished checkout with a signed token is unlocked only after Square confirms that its payment link was deleted and its order is `CANCELED`; completed, open, or unverifiable orders keep the form locked. Older saved checkouts without a token also stay locked for organizer review. Failed status checks or cancellation attempts preserve recovery data and disable checkout. The ticket registration form has no manual reset button.

Any completed refund, including a partial refund, blocks all tickets for that order pending organizer review. Cancelled orders are also blocked. Late completed-payment notifications cannot reactivate blocked tickets. There is no automatic unblock or historical backfill.

Verified completed $0 payment notifications preserve the complimentary (`free`) confirmation identity, including its null stored payment ID; they must not reclassify an already-issued complimentary booking as paid. All normal order, location, currency, total, and registration checks still apply.

Failed webhook verification logs allowlisted `SQUARE_TICKET_*` codes rather than raw Square responses or private payment data. `SQUARE_TICKET_INVALID_REFUND` indicates that the retrieved refund identity/payment link was invalid; `SQUARE_TICKET_INVALID_COMPLETED_REFUND` indicates an invalid refund amount/currency; payment/order mismatch codes identify failed registration checks. Preserve these checks and investigate the matching Square event before retrying; do not bypass verification or manually unblock tickets.

`SQUARE_TICKET_INVALID_EVENT` and `SQUARE_TICKET_INVALID_RESOURCE` identify rejected event shape/resource identifiers before any Square API lookup. `SQUARE_TICKET_CONFIRMATION_IDENTITY_MISMATCH` identifies a conflicting existing ticket confirmation, not a successful refund. `SQUARE_TICKET_API_FAILURE` indicates an authoritative Square API request failed; its separate HTTP-status log contains no response body.

An authenticated organizer can POST `{}` to `/api/registrations/{private-booking-token}/square-status` from the website origin using the existing staff cookie. This read-only diagnostic fetches the recorded payment, order, and refunds directly from Square and returns only status, cents, and registration-match booleans; never IDs, contacts, credentials, or provider response bodies. It does not confirm/block tickets, admit anyone, charge/refund a payment, or trigger email delivery. Missing recorded payment/order identities are explicit HTTP 409 errors. Do not publish the private booking token or treat the diagnostic as completed refund processing.

Emails contain the booking link and a PNG QR attachment for every ticket. Newly generated QR images show the ticket type in blue at the center; previously prepared or sent email attachments remain unchanged, while downloaded QR images use the current design. Newly prepared ticket emails and corrected emails also BCC `ocoatickets@gmail.com` and `ocoa45069@gmail.com` for record keeping; these mailboxes receive private ticket links and must be protected. Sandbox emails are labelled **sandbox test only**, not real admission; production emails omit that warning and use the production origin for every booking and QR URL. The persistent outbox keeps one exact payload and Resend idempotency key across retries, so previously prepared emails are not changed to add newly configured BCC recipients. Delivery is leased for two minutes; failed attempts retry after at least one minute. Automatic retries stop after 20 hours from the first attempt, before Resend's 24-hour deduplication window expires, and move to `review`. Review Resend's logs before any manual resend; do not blindly reset outbox keys or states. An `accepted` state means the provider accepted the message, **not that inbox delivery is proven**. Buyers can download QRs even if email is unavailable.

The outbox pins `email_provider` when a delivery is first claimed. Existing attempted emails remain on their original provider, with their frozen payload and delivery key; changing the configuration never automatically resends an accepted message or migrates an uncertain attempt. Existing pre-migration payloads are marked as Resend. New, never-attempted emails use the currently configured provider.

For a rejected `HTTP_403` email, an organizer can sign in with the staff password on the existing booking page and use **Correct rejected ticket email**. First review **every** previous attempt in Resend and confirm that none was accepted or uncertain; a later 403 alone does not prove an earlier timeout was rejected. Enter the corrected recipient privately (the account email under Resend **Settings > Team > Members** for a test sender), confirm that review, then select **Send existing tickets**. The same registration and QR attachments are preserved; the original registration contact, checkout fingerprint and Square order are not changed. The prior email payload/key/error and the organizer's review confirmation are retained in private `email_history`, and the corrected payload receives a fresh delivery key. Pending, sending, accepted, blocked, expired-review and non-403 deliveries cannot use this action. A retry to an unchanged sender/recipient is also rejected rather than replacing its delivery key. The endpoint requires the staff session and same-origin JSON; public APIs never expose the email history or recipient.

#### Gmail with OAuth (no custom sender domain)

Use an existing Gmail or Google Workspace account and [Gmail API](https://developers.google.com/workspace/gmail/api/guides/sending) authorization. Do not use a Gmail password, app password or SMTP; Render Free blocks outgoing SMTP. Recipients can use any valid email provider and do not need to authorize Google. Gmail/Workspace sending and spam limits still apply.

1. Choose the Google Auth Platform audience before creating the client. For a single sender, Google's [Personal-mode onboarding](https://console.cloud.google.com/auth/overview/personal) creates a dedicated project/client without verification or the Testing-mode seven-day token expiry. Only the Google account that creates the Personal-mode application can authorize it, even if other accounts are project owners; ticket recipients do not authorize it. Personal mode is permanent: existing External/Internal applications cannot convert to it, and Personal applications cannot convert to External/Internal. Preserve any existing project/client when creating a dedicated sender application. Alternatively, use an existing **External** application and complete Google's requirements to publish it **In production**. **External / Testing** Gmail-scope refresh tokens expire after **7 days** and are unsuitable for unattended event delivery.
2. Select **Web application** in Personal-mode onboarding, or create a Web application client in the selected External project, with the exact authorized redirect URI `https://developers.google.com/oauthplayground`. Do not reuse the older local **Desktop app** client for this web flow. Review Google's user-data policy personally before accepting it. Save the new client credentials privately when Google first displays them; the full secret cannot be viewed or downloaded again after closing that dialog. Enable **Gmail API** in this client's project, not just the older project.
3. In your own browser, open [Google OAuth Playground](https://developers.google.com/oauthplayground/), open its settings, enable **Use your own OAuth credentials**, and privately enter that web client's ID and secret. Use offline access and consent. Authorize `openid`, `email`, and `https://www.googleapis.com/auth/gmail.send` as the intended sender, then exchange the authorization code for tokens. Using your own client avoids Playground's temporary default-client authorization. Do not share the token page with an agent or paste credentials/tokens into chat.
4. Enter these values privately in the **sandbox** Render service:
   - `GMAIL_ADDRESS`: the exact authorized account email, with no friendly-name format.
   - `GOOGLE_OAUTH_CLIENT_ID`: that web OAuth client's ID.
   - `GOOGLE_OAUTH_CLIENT_SECRET`: its secret.
   - `GMAIL_REFRESH_TOKEN`: the refresh token from the authorized sender.
   - `TICKET_EMAIL_PROVIDER=gmail`.
   Keep existing `RESEND_API_KEY` and `TICKET_EMAIL_FROM` for any older Resend deliveries still being processed. Never commit Google credential downloads or tokens.
5. Save/redeploy the sandbox service. `/api/checkout-config` reports `ticketEmailProvider: "gmail"` without revealing the sender or credentials. New ticket emails use `GMAIL_ADDRESS`; existing accepted Resend emails are not resent. Verify a newly confirmed sandbox registration and actual inbox receipt of every QR attachment.

Token-refresh failures log only allowlisted OAuth reasons: `GMAIL_OAUTH_INVALID_CLIENT` means Google rejected the client credentials, `GMAIL_OAUTH_INVALID_GRANT` means the refresh token is invalid, revoked, expired or belongs to a different client, and `GMAIL_OAUTH_UNAUTHORIZED_CLIENT` means the client cannot use that grant. Unknown authorization/preparation errors remain `GMAIL_PREPARATION_FAILED`; raw Google responses and credentials are never logged. Correct private authorization settings and redeploy rather than creating another registration. These failures happen before sending and can safely retry the existing email.

When switching clients or publishing an External application, obtain fresh sender authorization and update the matching client ID, secret and refresh token together; do not assume an old Testing token gains a longer lifetime. Keep `GMAIL_ADDRESS` unchanged for frozen Gmail deliveries. Personal mode and External production remove the Testing-specific expiry, not all revocation or expiration conditions; revoked access and Gmail-related password changes can still require reauthorization. See Google's [audience and token-lifetime guidance](https://support.google.com/cloud/answer/15549945?hl=en).

The Gmail sender refreshes access tokens through Google's OAuth library, verifies the account identity through OpenID userinfo, and builds MIME attachments using the existing mail composer. A configured address mismatch fails before sending. Google scope/authorization errors are surfaced as safe error codes, never raw credential-bearing provider responses.

**Gmail has no provider idempotency key.** A stable Message-ID aids review but does not guarantee deduplication. Timeouts, lost/unparseable send responses, server errors and expired Gmail sending leases move the outbox to `review`, with **no automatic resend**. Only definite rejection or failure before the send request is eligible for normal retries. Review the sender's Sent folder and Google delivery information before any manual action; do not blindly reset states or switch providers. The existing staff correction action is only for reviewed Resend 403 rejections; it can explicitly prepare a corrected payload on the newly configured Gmail provider, preserving the old attempt/provider in `email_history`.

Render Free web services sleep, so queued email work resumes only while the service is awake; a paid database does not make the web service always-on. These tickets remain sandbox tests, not live admission. Review admission/delivery operations, set an attendee-data retention policy, and restrict database access before any future production rollout.

#### Durable ticket database

Render Free PostgreSQL expires after 30 days and has no backups. Upgrade the existing ticket database in place rather than replacing it with an empty instance. The sandbox now uses the paid **0.1c-256mb** compute plan with **1 GB** storage; storage autoscaling and high availability remain disabled. Keep the **Hobby** workspace unless a separate workspace upgrade is intended. A card must be saved under the owning workspace's **Billing > Payment Method**; changing the workspace plan is not the database upgrade.

Review the current compute and storage charges before applying a plan change. Confirm the paid plan persists outside edit mode, the application remains available, and the existing registrations, coupon reservations, ticket identities, email states/providers and check-in timestamps are unchanged. Never reset coupon counters or admissions as part of the upgrade.

The paid database's **Recovery** page provides continuous point-in-time recovery with the Hobby workspace's **3-day** recovery window, plus on-demand logical exports retained for at least **7 days**. Create and download exports privately; they contain attendee data and must not enter the repository or chat. Point-in-time recovery creates a **new paid database** and requires separate approval for that resource and its costs. Backup availability is not proof of a tested restore or full production readiness.

#### Production ticket activation

1. Complete hosted sandbox payment/QR/email checks, a successful staff admission followed by a rejected duplicate, and a completed partial refund that blocks every ticket for its order. Keep the sandbox service and its records separate.
2. Keep the production service's existing live `SQUARE_ACCESS_TOKEN`, `SQUARE_LOCATION_ID`, `SQUARE_ENVIRONMENT=production` and canonical `PUBLIC_BASE_URL`. Use the paid database's internal URL as `COUPON_DATABASE_URL`. Campaigns include the environment and Square location, so sharing this database does not promote sandbox tickets or copy their coupon allowance. Existing production reservations are retained; never reset them or change the production location to reclaim capacity.
3. In the Square application's **Production** environment, create a separate subscription for `payment.created`, `payment.updated`, `refund.created`, `refund.updated` and `order.updated`, using API version `2025-10-16` and the exact production notification URL `https://ocoa-website.onrender.com/api/square-webhook` (or the actual canonical production origin). Privately save its signature key as the production service's `SQUARE_WEBHOOK_SIGNATURE_KEY`; the sandbox subscription/key cannot validate these notifications.
4. Deploy the tested ticket-aware code with ticket issuance disabled before adding new production settings. Privately prepare the Gmail sender, matching OAuth client ID/secret/refresh token, `TICKET_EMAIL_PROVIDER=gmail`, database connection, production webhook key and a strong production `TICKET_STAFF_PASSWORD`. The same authorized Personal-mode Gmail sender can serve both services; attendees never authorize Google. Use `npm start` in production, not the sandbox integration-test start command.
5. Apply the complete settings and `ENABLE_TICKETS=true` together in one final save/redeploy. For a site without existing coupon setup, do not first deploy `COUPON_DATABASE_URL` with tickets disabled: that would expose complimentary registration without issuing QR tickets. Check `/health` and `/api/checkout-config` for production mode, tickets, coupon and Gmail. Confirm a new production registration uses production booking/QR URLs and has no sandbox warnings; a sandbox ticket token must return 404 on the production API.
6. With separate owner approval, make a real purchase and verify a completed live payment, persisted tickets, actual email attachments and admission/refund handling. Processing fees may not be returned on refunds. Never use sandbox cards in production or treat a free registration as proof of paid live fulfillment. If a live charge is deferred, explicitly record paid production fulfillment as unverified.
7. Once live tickets exist, preserve the ticket-aware code, environment, database, canonical origin and staff access during any rollback. Do not roll back to the pre-ticket server or disable tickets: that would strand existing booking/QR links and admissions. Never resend accepted emails or import older orders as part of a rollout.

Run local unit/UI tests with `npm test` (install development dependencies for independent QR decoding). Run real database checks with the existing `test:coupon-db` script and a privately configured sandbox `COUPON_TEST_DATABASE_URL`. Database checks deliberately skip when that test URL is absent; do not mistake skipped checks for real database verification.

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

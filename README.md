# COD Fee app

Automatically adds the **Cash on Delivery fee** to COD orders (after checkout,
so the courier collects it *with* the product) and never touches card orders.
Plain Node, no dependencies — runs on any host.

This is **Phase 1** (single store). It's the foundation of a future multi-store,
sellable Shopify app (see Roadmap).

## How it works
Shopify `orders/create` webhook → this service → if the order's payment gateway
is Cash on Delivery, it edits the order to add a "Cash on Delivery fee" line
(AED 10) and tags it `cod-fee-added` (idempotent). Card orders are ignored.

## Prerequisites
- A **Dev-Dashboard app** with **`read_orders` + `write_orders`** granted (you're
  reusing the *Elixir Promotions* app: add the scopes to its `shopify.app.toml`,
  `shopify app deploy`, approve). Copy its **Client ID + Secret**.
- A host that can run a Node process on a public HTTPS URL.

## Deploy on your Coolify VPS (recommended — you already run one)
1. Push this folder to a Git repo (or point Coolify at it).
2. Coolify → **New Resource → Application** → your Git repo → build pack
   **Dockerfile** (the Dockerfile is here).
3. Set **Environment variables** (from `.env.example`), especially:
   `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `SHOP`, `COD_FEE_AMOUNT`.
4. Give it a **domain** (e.g. `cod.yourdomain.com`) and set the port to **3000**.
5. **Deploy.** Visit the URL — it should say "COD Fee service is running."

### Alternative hosts (all work, no code change)
Render / Railway / Fly.io (free tiers, Git deploy), or `node server.js` on any VPS
behind a reverse proxy. It's a standard Node HTTP server on `PORT`.

## Register the webhook (once, after deploy)
```bash
export ELX_CLIENT_ID="…"        # Dev-Dashboard app Client ID
export ELX_CLIENT_SECRET="…"    # Secret
node register-webhook.mjs "https://cod.yourdomain.com"
```

## Test
Place a COD order → the service adds AED 10 + tags `cod-fee-added`. Place a card
order → untouched. Check the service logs (Coolify → Logs) to see each run.

## Config
All settings are env vars (`.env.example`): fee amount/currency/title, whether
it's taxable, and which payment-method name counts as COD.

## Caveat
Shopify emails the order confirmation a moment before the edit lands, so that
email shows the pre-fee total; the order and the courier collect the correct
amount. Phase 2's COD order-form removes this.

## Roadmap → sellable multi-store app (Phase 2+)
- **Multi-tenant install:** OAuth so any store adds it (not client-credentials).
- **Database:** per-shop settings + access tokens.
- **Settings UI:** fee amount/type, conditions, which method = COD (embedded admin app).
- **Shopify billing:** charge merchants (free/paid tiers).
- **OTP phone verification:** the feature COD sellers pay for (cuts fake orders).
- **COD order form:** create the order with the fee at checkout time (correct email).
- **App Store listing** + review + support. Differentiator: OTP + fees + Arabic/MENA focus.

## Abandoned checkout recovery

Shopify's own "Recover abandoned checkout" automation is switched on and fires on every
abandoned checkout, then fails at the final step with *"customer is not subscribed to
marketing"*. Its last action is a **marketing** email, which refuses a non-subscriber by
design. Over 28 days that produced **22 abandoned checkouts and 1 sent email**.

Nothing in Shopify's settings changes that. There is no abandoned checkout template under
Settings > Notifications, and the manual "send a recovery email" button has been removed
from the abandoned checkout page. So this service sends it instead.

**No new Shopify scope is needed.** `abandonedCheckouts` runs on `read_orders`, which this
app already has.

### How it works
Every 30 minutes it asks Shopify for abandoned checkouts created in the last 24 hours,
filtered to `status:open recovery_state:not_recovered email_state:not_sent`. That last
filter means anyone Shopify managed to email is left alone, so a subscriber never gets
two. It then skips anything with no email, no recovery URL, already completed, younger
than an hour, already mailed by us, or opted out, and emails the rest.

The email is bilingual, lists what they left, shows the total, and links to Shopify's own
`abandonedCheckoutUrl`, which restores their exact cart in one click.

### Switching it on
1. Give the Coolify app a **persistent volume mounted at `/data`**, and set `DATA_DIR=/data`.
   Without it a redeploy loses the "already mailed" list and someone inside the 24h window
   could be mailed twice.
2. Set `PUBLIC_URL` to this service's own https URL. The opt-out link is built from it and
   served by this app at `/recovery/opt-out`.
3. Fill in the `SMTP_*` and `MAIL_FROM` variables. `SMTP_PASS` is an **app password**, not
   the mailbox login.
4. Deploy with `RECOVERY_ENABLED=true` and `RECOVERY_DRY_RUN=true`. Fifteen seconds after
   boot the log prints who it *would* have mailed. Check that list.
5. Set `RECOVERY_DRY_RUN=false` and redeploy.

### Before 1 January 2027
`abandonedCheckoutUrl` is protected customer data. Shopify's docs say that from **1 January
2027 for custom apps** the field requires approved access to all four protected customer
fields (name, email, phone, address). Without it the query returns `data: null` and this
service logs *"protected customer data access may be required"* and sends nothing.

Request it in the Dev Dashboard under the app's **Customer data** section before that date.

## WhatsApp

Order confirmations and the cart reminder also go out on WhatsApp, through the Cloud API.
`whatsapp.js` holds the sender, `server.js` calls it on `orders/create`, `recovery.js`
calls it alongside the recovery email.

**You cannot send free text.** Outside the 24 hour window that opens when a customer
writes to you first, every message must be a template Meta has approved in advance. So the
wording lives in WhatsApp Manager, not in this repo, and the code only names a template and
fills its `{{1}}`, `{{2}}` in order. Changing a word means a new review.

Approved 1 Dec 2026 on WABA `1840784297338243`, live on **+971 54 514 1572**, all in
plain `en`:

| Template | Category | Variables | Button |
|---|---|---|---|
| `order_confirmed` | Utility | name, order number, total | order status page |
| `cart_reminder` | Marketing | name, cart total | recovery link, plus a fixed "Chat with us" |
| `order_dispatched` | Utility | name, order number, tracking number | order status page (in review) |

Three things that are easy to get wrong here:

- **A template button cannot carry a whole link**, only a suffix appended to a fixed base.
  `WA_LINK_BASE` must match the template's base exactly, and `linkSuffix()` strips it off.
  Shopify sometimes returns these URLs on the myshopify.com host instead of the storefront,
  which is why that function accepts both: refusing one would drop the whole message,
  because a dynamic URL button cannot be left unfilled.
- **Meta rejects wa.me links in buttons** outright ("Direct links to WhatsApp aren't
  allowed for buttons"). The care button on `cart_reminder` therefore points at
  `elixirbeauty.com/whatsapp`, a Shopify URL redirect to `wa.me/971567117700`. If that
  redirect is ever deleted the button dies, so leave it in place.
- **A number in national format is skipped, not guessed.** A real abandoned checkout
  carried the Bahrain number `33119889`, eight digits with no country code. The address's
  country code rescues it; without one the message is skipped, because a guessed prefix is
  a stranger's phone.

### The account is not the one you would guess
Meta auto-created a second account named **"Test WhatsApp Business Account"**
(`1382576980627450`) when the app was set up, and the first set of templates went there.
That account is a dead end: its `+1 555` test number **cannot be deleted** (Meta refuses
outright), and an unverified business is capped at one number per account, so a real
number can never be added to it. The templates were rebuilt on `1840784297338243`, whose
placeholder number could be removed.

The system user holds both accounts, so the same token works either way. But if the
templates ever look missing, check which account you are looking at first.

### What is left
- `order_dispatched` is still in review, and nothing calls it yet: dispatch runs from
  `elixir-inventory`, not from this service.
- `WA_DRY_RUN` is still `true`. Read the boot line and a cycle of the recovery log, then
  set it to `false`.
- **Business verification was submitted and rejected.** That is what caps the account at
  one number and about 2,000 new conversations a day. It needs documents re-submitted in
  Security Centre.

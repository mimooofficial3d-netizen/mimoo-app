# mimoo print studio

mimoo's own app: the print queue, filament and parts, costs and profit, the Bambu P1S, and what to collect from Avara. It's a web app on GitHub Pages that you can install on your phone, built like the Thread Tribe app. Everything is saved in a Supabase database and stays in step between your phone and laptop.

**Open it:** https://mimooofficial3d-netizen.github.io/mimoo-app/
On your phone, open the link, then **Add to Home Screen** (iPhone: the Share button; Android: the ⋮ menu → Install app).

---

## One-time setup

### 1. Database (Supabase)
1. Create a free project at supabase.com (name it `mimoo`, region Mumbai).
2. **SQL Editor → New query:** paste all of `supabase/schema.sql`. Change `you@example.com` on the last line to your email, then **Run**.
3. **Project Settings → API:** copy the **Project URL** and the **publishable key** into `config.js`.
4. **Authentication → Emails → Magic link:** add `{{ .Token }}` to the template so the email shows the 6-digit code. (Without it, the email has a link instead, which also signs you in.)
5. **Authentication → URL configuration:** set the Site URL to `https://mimooofficial3d-netizen.github.io/mimoo-app/`.

### 2. Shopify access (for Avara's orders)
Since January 2026, Shopify makes new store apps in its **Dev Dashboard** (Avara's store admin → Settings → Apps → Develop apps → *Build apps in Dev Dashboard*).
1. Create an app, give it the Admin API scopes **read_orders** and **read_products**, release a version and install it on Avara's store. The store owner (Didi) may need to do this step.
2. Copy its **Client ID** and **Client secret**.
If Avara already has an older custom app with an `shpat_…` token, you can use that token instead.

### 3. Shipmozo keys
Shipmozo panel → Profile → **API keys**: copy the public key and the private key.

### 4. The sync function
Supabase → **Edge Functions → Deploy a new function → Via editor**: name it `mimoo-sync`, paste `supabase/functions/mimoo-sync/index.ts`, Deploy.
Then **Edge Functions → Secrets**, add:

| name | value |
|---|---|
| `SHOPIFY_STORE` | Avara's `….myshopify.com` address |
| `SHOPIFY_CLIENT_ID` | from step 2 |
| `SHOPIFY_CLIENT_SECRET` | from step 2 (or `SHOPIFY_ADMIN_TOKEN` for an old `shpat_` token) |
| `SHIPMOZO_PUBLIC_KEY` | from step 3 |
| `SHIPMOZO_PRIVATE_KEY` | from step 3 |
| `SHIPMOZO_ORDER_PREFIX` | `29233XT` (what Shipmozo puts before the Shopify order number) |

These keys live only in Supabase. They never go into the app or GitHub.

---

## How syncing works
The app calls `mimoo-sync` when it opens, every 10 minutes while it's open, and when you press **sync**. The function copies Shopify orders that contain mimoo items (vendor `mimoo`) since the "orders since" date in costs → settings. It also copies each parcel's status and charge from Shipmozo.

**Shipmozo charges:** Shipmozo's public API is less complete than its panel. If it doesn't return a charge for a parcel, the avara payments tab shows an orange box on that order. Type the amount from the Shipmozo wallet there and the app keeps it.

## Updating the app
Change the files and push to `main`. GitHub Pages republishes in about a minute. Bump `VERSION` in `sw.js` so phones pick up the new build.

# Reward server
Run: `ADMIN_KEY=secret node server.js` (Node 18+, no dependencies). Put it behind HTTPS and a proxy that sets CF-IPCountry (Cloudflare free) so the country is detected server-side.
Set AdMob SSV callback URL to https://HOST/api/ssv. Build the app with SERVER_URL set in app/build.gradle.
Withdrawals: GET /admin/withdrawals, POST /admin/withdrawals/ID/approve|reject with header x-admin-key. Payout to Vodafone Cash/InstaPay is done manually after approval.
Tested locally: one account per device, 10/day limit, replay protection, review queue.

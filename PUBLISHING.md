# Publishing Peak Sensibility

The app is already set up as an installable web app (PWA): it has `manifest.webmanifest`,
`sw.js` and the icons in `public/icons/`. Publishing takes three stages, and each one needs
your own accounts.

## 0. Before going public: protect your API keys

Right now every visitor's question is paid for with **your** API keys. Before you share a
public link, add at least:
- sign-in, so only registered users can ask;
- a daily question limit per user (rate limiting);
- a spending cap in each provider's dashboard (OpenAI, Anthropic, Google, Groq).

## 1. Put it online (needed for both Google Search and the Play Store)

Deploy the folder to any Node.js host. Render, Railway and Fly.io all have free or cheap plans.
- Start command: `npm start`
- Environment variables: copy the keys from your `.env` into the host's settings
  (never upload the `.env` file itself)
- You'll get an HTTPS address such as `https://peak-sensibility.onrender.com`; a custom
  domain like `peaksensibility.com` is optional (about $10 a year)

## 2. Show up on Google Search

1. Open https://search.google.com/search-console and add your site's address.
2. Verify that you own it (Search Console shows you how).
3. Click **Request indexing**. It usually appears in Google within a few days to a few weeks.

The page already has a title, description and preview image for search results.

## 3. Publish on the Google Play Store

1. Create a Google Play developer account at https://play.google.com/console
   (a one-time $25 fee plus identity verification).
2. Go to https://www.pwabuilder.com, enter your live site's address, choose **Android**,
   and download the package (it builds a Trusted Web Activity `.aab` file).
3. Upload `assetlinks.json` from that package to `public/.well-known/assetlinks.json`
   and redeploy. This proves you own both the app and the site.
4. In Play Console: create the app, upload the `.aab`, add screenshots, a short description,
   a privacy policy link (required, because the app collects a name and email) and the
   content rating, then submit it for review.

New personal developer accounts must run a closed test with testers for about two weeks
before Google allows a production release.

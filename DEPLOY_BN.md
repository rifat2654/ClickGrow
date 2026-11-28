# ClickGrow চালু করার গাইড (সহজ বাংলা)

আপনাকে কোড লিখতে হবে না। শুধু নিচের **৩টি manual কাজ** আপনার করতে হবে,
বাকি সব আমি (আপনার ClickGrow Development Assistant) করে দেব।

---

## কাজ ১: Telegram Bot বানানো (৫ মিনিট)

1. Telegram অ্যাপে **@BotFather** লিখে সার্চ করুন, চ্যাট খুলুন।
2. `/newbot` লিখে পাঠান।
3. বটের নাম দিন: `ClickGrow`
4. বটের username দিন: যেমন `ClickGrowBD_bot` (শেষে `bot` থাকতেই হবে, আর অন্য কেউ আগে নিলে অন্য নাম দিতে হবে)।
5. BotFather আপনাকে একটা **Token** দেবে — দেখতে এমন: `123456789:AAExxxxx...`
6. ⚠️ **Token-টা এই চ্যাটে পেস্ট করবেন না।** আমি যখন বলব, তখন নিরাপদ (Secure) বক্সে দেবেন। Token হলো বটের পাসওয়ার্ডের মতো — অন্য কেউ পেলে বট দখল করতে পারবে।

## কাজ ২: সার্ভার / হোস্টিং বেছে নেওয়া

**আমার পরামর্শ (আমি যাচাই করে নিয়েছি, ২০২৬-১১-২৮): Railway নিন।**
কারণ: ClickGrow-এর ডাটাবেস SQLite ফাইল — Railway-তে Volume লাগালে সেই ফাইল
রিডিপ্লয় করলেও থেকে যায়। আর Railway-তে API + Bot + Mini App — তিনটাই এক
সার্ভিসে চলে (আমি কোড ঠিক করে দিয়েছি, Mini App এখন API-র সঙ্গেই চলবে)।
- **Railway:** নতুন অ্যাকাউন্টে ৩০ দিনের ট্রায়াল, $৫ ক্রেডিট, **কার্ড লাগে না**।
  তারপর Free প্ল্যান: মাসে $১ ব্যবহার ফ্রি। সবসময় চালু রাখতে Hobby: $৫/মাস।
- **Render ফ্রি নেবেন না:** ফ্রি প্ল্যানে ডিস্ক থাকে না — সার্ভার রিস্টার্ট
  হলেই ডাটাবেস (ইউজার, পয়েন্ট, টাকা) মুছে যাবে। Render-এ চালাতে হলে
  কমপক্ষে $৭/মাসের পেইড সার্ভিস + ডিস্ক লাগবে।
- Mini App-এর জন্য আলাদা Cloudflare Pages লাগবে না — Railway-তেই চলবে।

Railway-তে যা করতে হবে (আমি পাশে থেকে গাইড করব):
1. railway.app-এ অ্যাকাউন্ট খুলুন (GitHub দিয়ে লগইন করলেই হয়)।
2. New Project → Deploy from GitHub Repo → ClickGrow রিপো বেছে নিন
   (GitHub রিপো এখনো বানানো হয়নি — তবে কোড ইতিমধ্যে আমার কম্পিউটারে git-এ
   সাজিয়ে কমিট করে রেখেছি, তাই GitHub-এ খালি একটা রিপো বানিয়ে push করলেই
   হবে; GitHub অ্যাকাউন্ট লাগবে, পাসওয়ার্ড আমাকে দিতে হবে না)।
3. **Volume যোগ করুন (খুব জরুরি):** Service → Settings → Volumes →
   Add Volume, Mount Path: `/data`।
4. Variables-এ বসান: `DATABASE_PATH=/data/clickgrow.db`, `NODE_ENV=production`,
   `ALLOW_DEV_AUTH=false`, `BOT_TOKEN`, `BOT_USERNAME`, `ADMIN_SECRET`
   (১৬ অক্ষরের বেশি, এলোমেলো) — Token-টা নিরাপদ বক্সে দেবেন, চ্যাটে নয়।
5. Deploy হলে Railway একটা লিংক দেবে (যেমন `https://clickgrow-xxx.up.railway.app`) —
   সেটাই Mini App-এর লিংক, সেটা আমাকে দিলেই আমি BotFather-এ Menu Button বসিয়ে দেব।

কোনটা নেবেন বুঝতে না পারলে আমাকে বলুন, আমি সিদ্ধান্ত নিয়ে সেটআপ করে দেব।
আপনাকে শুধু অ্যাকাউন্ট খুলে লগইন করতে হতে পারে — পাসওয়ার্ড আমাকে দিতে হবে না।

## কাজ ৩: Mini App চালু করা (BotFather-এ)

সার্ভার চালু হওয়ার পর আমি আপনাকে Mini App-এর লিংক দেব। তখন:
1. @BotFather → `/mybots` → আপনার বট → **Bot Settings → Menu Button**
2. আমি দেওয়া Mini App লিংকটা বসান।

এছাড়া Adsterra / Monetag-এর অফার লিংক লাগবে — সেগুলো Admin Panel
(`/admin.html`) থেকে আমি বসিয়ে দেব, আপনি শুধু আপনার অ্যাকাউন্ট থেকে
Smartlink-টা কপি করে নিরাপদে দেবেন।

---

## নিজে লোকাল কম্পিউটারে চালাতে চাইলে (ডেভেলপারদের জন্য)

```bash
npm install
cp .env.example apps/api/.env   # BOT_TOKEN, BOT_USERNAME, ADMIN_SECRET, ADMIN_TELEGRAM_IDS বসান
# প্রোডাকশনে ALLOW_DEV_AUTH অবশ্যই false রাখুন
npm run build
npm test                          # 19টি টেস্ট
npm --workspace @clickgrow/api run start
npm --workspace @clickgrow/web run dev
```

## যাচাই করা হয়েছে ✅
- প্রোডাকশন build (API + Mini App) — সফল
- 19টি automated test — সব পাস
- লাইভ smoke test: health, profile, check-in (+points), spin, admin stats, leaderboard — সব কাজ করেছে
- Railway deploy-এর জন্য তৈরি: `railway.json` আছে, API এখন Railway-এর `PORT` শোনে,
  আর Mini App একই সার্ভিস থেকে চলে (আলাদা হোস্টিং লাগে না)

## এখনো বাকি (আপনার ইনপুট লাগবে)
- আসল Bot Token (কাজ ১) — পেলেই বট লাইভ টেস্ট করা যাবে
- হোস্টিং অ্যাকাউন্ট (কাজ ২) — পেলেই public deployment করা যাবে
- Adsterra / Monetag Smartlink — পেলেই অফারগুলো active করা যাবে

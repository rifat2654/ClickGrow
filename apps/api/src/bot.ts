import { Bot, InlineKeyboard, Keyboard } from 'grammy';
import type { Db } from './db.js';
import { getConfig, getConfigInt } from './db.js';
import { config } from './config.js';
import {
  claimTaskReward, dailyCheckin, flagRapidReferrals, getUserById, getUserByTelegramId,
  referralLeaderboard, registerUser, requestWithdrawal, unlockState,
  verifiedReferralCount, weeklyLeaderboard, type TaskRow, type UserRow, type WithdrawMethod,
} from './services.js';

// Main menu labels (persistent reply keyboard, like popular BD refer-and-earn bots)
export const BTN = {
  wallet: '💼 My Wallet',
  balance: '💵 Balance',
  refer: '👫 Refer & Earn',
  withdraw: '💰 Withdraw',
  withdrawHistory: '🛅 Withdraw History',
  task: '🎁 My Task',
  join: '• Join Group/Channel •',
  rules: '⚠️ Rules ‼️',
  back: '🔙 Back',
  mainMenu: '🔝 Main Menu',
  bkash: '💰 বিকাশ 💰',
  nagad: '💰 নগদ 💰',
  rocket: '💰 রকেট 💰',
  notice: '• 🔔 Withdraw notice ⚠️ •',
  checkin: '✅ Daily Check-in',
  tempora: '🎁 Tempora ফ্রি Trial',
};

// Tempora cross-promo: arriving via this link gives a 12h free trial in
// @TemporaInboxBot instead of the standard 6h (bonus handled on Tempora's side).
const TEMPORA_URL = 'https://t.me/TemporaInboxBot?start=cg';
const TEMPORA_PROMO =
  '🎁 বিশেষ অফার! আমাদের নতুন বট Tempora — Temp Mail + Temp Number। ' +
  'এই বাটন দিয়ে গেলেই ৬ ঘণ্টার বদলে ১২ ঘণ্টা ফ্রি Trial!';

const mainKeyboard = () => {
  const kb = new Keyboard()
    .text(BTN.wallet).text(BTN.balance).row()
    .text(BTN.refer).text(BTN.withdraw).row()
    .text(BTN.withdrawHistory).text(BTN.task).row()
    .text(BTN.checkin).row()
    .text(BTN.tempora).row()
    .text(BTN.join).row()
    .text(BTN.rules)
    .resized()
    .persistent();
  return kb;
};

const withdrawKeyboard = () =>
  new Keyboard()
    .text(BTN.bkash).text(BTN.nagad).text(BTN.rocket).row()
    .text(BTN.notice).row()
    .text(BTN.back).text(BTN.mainMenu)
    .resized();

const backKeyboard = () => new Keyboard().text(BTN.back).text(BTN.mainMenu).resized();

type WithdrawState = { step: 'number' | 'amount'; method: WithdrawMethod; accountNumber?: string };

// Telegram's legacy Markdown rejects messages containing a raw "_" (our bot
// username ClickGrowBD_bot has one), which silently kills replies that embed
// the referral link. Messages with links therefore use HTML parse mode, and
// dynamic names are escaped in the remaining Markdown messages.
const escMd = (s: string) => s.replace(/([_*`[])/g, '\\$1');
const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function createBot(db: Db): Bot | null {
  if (!config.botToken) {
    console.warn('[bot] BOT_TOKEN not set — bot disabled. API and Mini App still run.');
    return null;
  }
  const bot = new Bot(config.botToken);
  const withdrawState = new Map<number, WithdrawState>();

  const appInline = () => {
    const kb = new InlineKeyboard();
    if (config.webAppUrl) kb.webApp('🚀 ClickGrow App খুলুন', config.webAppUrl);
    return kb;
  };

  async function ensureUser(from: { id: number; first_name: string; last_name?: string; username?: string; language_code?: string }): Promise<UserRow> {
    return (await getUserByTelegramId(db, from.id)) ?? (await registerUser(db, from));
  }

  async function walletText(user: UserRow): Promise<string> {
    const refs = await verifiedReferralCount(db, user.id);
    const perRef = await getConfigInt(db, 'referral_reward_taka');
    const link = `https://t.me/${config.botUsername}?start=${user.referral_code}`;
    return (
      `💼 <b>My Wallet</b>\n\n` +
      `আসসালামু আলাইকুম, ${escHtml(user.first_name)} 🌹\n` +
      `💰 মোট ব্যালেন্স: <b>${user.balance_taka} টাকা</b>\n` +
      `⭐ পয়েন্ট: ${user.points_balance} · লেভেল ${user.level}\n` +
      `👥 মোট ভেরিফাইড রেফার: ${refs} জন\n` +
      `👫 প্রতি ভেরিফাইড রেফারে পাবেন ${perRef} টাকা\n\n` +
      `🔗 আপনার রেফার লিংক:\n${link}`
    );
  }

  async function referText(user: UserRow): Promise<string> {
    const refs = await verifiedReferralCount(db, user.id);
    const perRef = await getConfigInt(db, 'referral_reward_taka');
    const minRefs = await getConfigInt(db, 'min_withdraw_referrals');
    const minTk = await getConfigInt(db, 'min_withdraw_taka');
    const unlocks = await unlockState(db, user.id);
    const bars = unlocks.tiers.map((t) => `${t.unlocked ? '🔓' : '🔒'} ${t.name}: ${refs}/${t.required}`).join('\n');
    const link = `https://t.me/${config.botUsername}?start=${user.referral_code}`;
    return (
      `👫 <b>Refer &amp; Earn</b>\n\n🔗 আপনার রেফার লিংক:\n${link}\n\n` +
      `💵 প্রতি ভেরিফাইড রেফারে ${perRef} টাকা\n` +
      `👥 আপনার ভেরিফাইড রেফার: <b>${refs} জন</b>\n\n` +
      `ℹ️ বন্ধু আপনার লিংকে জয়েন করে প্রথম Daily Check-in করলেই রেফারটি ভেরিফাইড হবে।\n` +
      `💢 উইথড্র করতে কমপক্ষে ${minRefs}টি ভেরিফাইড রেফার ও ${minTk} টাকা ব্যালেন্স লাগবে।\n\n${bars}`
    );
  }

  async function rulesText(user: UserRow): Promise<string> {
    const proof = await getConfig(db, 'payment_proof_url');
    const yt = await getConfig(db, 'youtube_url');
    return (
      `⚠️ *Rules*\n\n${await getConfig(db, 'rules_text')}\n\n` +
      `💰 প্রতি ভেরিফাইড রেফার: ${await getConfigInt(db, 'referral_reward_taka')} টাকা\n` +
      `👥 আপনার ভেরিফাইড রেফার: ${await verifiedReferralCount(db, user.id)} জন\n` +
      `💵 আপনার ব্যালেন্স: ${user.balance_taka} টাকা` +
      (proof ? `\n\n📤 পেমেন্ট প্রুফ: ${proof}` : '') +
      (yt ? `\n▶️ আমাদের YouTube: ${yt}` : '')
    );
  }

  async function leaderboardText(): Promise<string> {
    const weekly = await weeklyLeaderboard(db, 10);
    const refs = await referralLeaderboard(db, 10);
    const w = weekly.length ? weekly.map((r, i) => `${i + 1}. ${escMd(r.first_name)} — ${r.points} pts`).join('\n') : 'এই সপ্তাহে এখনো কেউ পয়েন্ট পায়নি।';
    const r = refs.length ? refs.map((x, i) => `${i + 1}. ${escMd(x.first_name)} — ${x.referrals} referrals`).join('\n') : 'এখনো কোনো ভেরিফাইড রেফার নেই।';
    return `🏆 *Weekly Points*\n${w}\n\n👥 *Top Referrers*\n${r}`;
  }

  async function showTasks(ctx: { reply: (t: string, o?: object) => Promise<unknown> }) {
    const tasks = await db.all<TaskRow>('SELECT * FROM tasks WHERE is_active=1 ORDER BY id');
    if (!tasks.length) {
      await ctx.reply('🎁 এখন কোনো active task নেই। পরে আবার দেখুন!', { reply_markup: mainKeyboard() });
      return;
    }
    for (const t of tasks) {
      const kb = new InlineKeyboard();
      const url = t.target_url ?? (t.target_chat ? `https://t.me/${t.target_chat.replace(/^@/, '')}` : null);
      if (url) kb.url('👉 Join Now ✅', url);
      if (t.type === 'join_channel') kb.text('✳️ Check Join', `checkjoin_${t.id}`);
      await ctx.reply(`🎁 *${escMd(t.title)}*\n${escMd(t.description)}\n🎗️ বোনাস: ${t.reward_taka} টাকা`, { parse_mode: 'Markdown', reply_markup: kb });
    }
  }

  bot.command('start', async (ctx) => {
    if (!ctx.from) return;
    const payload = typeof ctx.match === 'string' ? ctx.match.trim() : '';
    const before = await getUserByTelegramId(db, ctx.from.id);
    const user = await registerUser(db, ctx.from, payload || null);
    if (!before && payload && user.referred_by_user_id) await flagRapidReferrals(db, user.referred_by_user_id);
    await ctx.reply(
      `🌼 স্বাগতম *ClickGrow*-তে, ${escMd(user.first_name)}!\n\n` +
        `🤑 রেফার করে ও প্রতিদিনের টাস্ক করে আয় করুন।\n` +
        `✅ প্রতি ভেরিফাইড রেফারে: *${await getConfigInt(db, 'referral_reward_taka')} টাকা*\n` +
        `📤 ${await getConfigInt(db, 'min_withdraw_referrals')}টি ভেরিফাইড রেফার ও ${await getConfigInt(db, 'min_withdraw_taka')} টাকা হলে উইথড্র করা যাবে (বিকাশ / নগদ / রকেট)।\n\n` +
        `নিচের বাটন থেকে শুরু করুন 👇`,
      { parse_mode: 'Markdown', reply_markup: mainKeyboard() },
    );
    if (config.webAppUrl) await ctx.reply('🚀 Mini App থেকে Spin, Mystery Box ও Leaderboard পাবেন:', { reply_markup: appInline() });
  });

  bot.command('leaderboard', async (ctx) => { await ctx.reply(await leaderboardText(), { parse_mode: 'Markdown', reply_markup: mainKeyboard() }); });
  bot.command('help', async (ctx) => { await ctx.reply('নিচের বাটনগুলো ব্যবহার করুন: Wallet, Balance, Refer & Earn, Withdraw, My Task, Rules।\n\nCommands: /start /leaderboard /help', { reply_markup: mainKeyboard() }); });

  bot.callbackQuery(/^checkjoin_(\d+)$/, async (ctx) => {
    if (!ctx.from) return;
    const user = await ensureUser(ctx.from);
    const taskId = Number(ctx.match[1]);
    const task = await db.get<TaskRow>('SELECT * FROM tasks WHERE id=? AND is_active=1', taskId);
    if (!task?.target_chat) { await ctx.answerCallbackQuery({ text: 'Task পাওয়া যায়নি' }); return; }
    try {
      const member = await bot.api.getChatMember(task.target_chat, ctx.from.id);
      if (['left', 'kicked'].includes(member.status)) {
        await ctx.answerCallbackQuery({ text: 'আগে চ্যানেলে জয়েন করুন, তারপর Check Join চাপুন', show_alert: true });
        return;
      }
      const r = await claimTaskReward(db, user.id, taskId);
      await ctx.answerCallbackQuery({ text: `অভিনন্দন! +${r.reward} টাকা টাস্ক বোনাস পেয়েছেন 🎉` });
      await ctx.reply(`🎁 টাস্ক সম্পন্ন! +${r.reward} টাকা আপনার ওয়ালেটে যোগ হয়েছে।\n💰 ব্যালেন্স: ${(await getUserById(db, user.id))!.balance_taka} টাকা`, { reply_markup: mainKeyboard() });
    } catch (e) {
      await ctx.answerCallbackQuery({ text: (e as Error).message.slice(0, 180), show_alert: true });
    }
  });

  bot.on('message:text', async (ctx) => {
    if (!ctx.from) return;
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return; // commands handled above
    const user = await ensureUser(ctx.from);

    // --- withdraw conversation flow ---
    const state = withdrawState.get(user.telegram_id);
    if (state && text !== BTN.back && text !== BTN.mainMenu) {
      if (state.step === 'number') {
        if (!/^[0-9+\- ]{11,15}$/.test(text)) {
          await ctx.reply('❌ সঠিক মোবাইল নম্বর দিন (কমপক্ষে ১১ ডিজিট, যেমন 01XXXXXXXXX)। আবার লিখুন:', { reply_markup: backKeyboard() });
          return;
        }
        withdrawState.set(user.telegram_id, { ...state, step: 'amount', accountNumber: text });
        await ctx.reply(`কত টাকা উইথড্র করতে চান লিখুন (সর্বনিম্ন ${await getConfigInt(db, 'min_withdraw_taka')} টাকা):`, { reply_markup: backKeyboard() });
        return;
      }
      if (state.step === 'amount') {
        const amount = Number.parseInt(text, 10);
        withdrawState.delete(user.telegram_id);
        if (!Number.isFinite(amount)) {
          await ctx.reply('❌ সঠিক সংখ্যায় পরিমাণ লিখুন। আবার Withdraw বাটন থেকে শুরু করুন।', { reply_markup: mainKeyboard() });
          return;
        }
        try {
          const w = await requestWithdrawal(db, user.id, state.method, state.accountNumber ?? '', amount);
          await ctx.reply(
            `✅ উইথড্র রিকোয়েস্ট পাঠানো হয়েছে!\n\n🧾 রিকোয়েস্ট #${w.id}\n💰 ${w.amount} টাকা via ${w.method}\n📱 নম্বর: ${w.account_number}\n⏳ স্ট্যাটাস: pending — Admin যাচাই করে পেমেন্ট করবেন।`,
            { reply_markup: mainKeyboard() },
          );
        } catch (e) {
          await ctx.reply(`❌ ${(e as Error).message}`, { reply_markup: mainKeyboard() });
        }
        return;
      }
    }

    switch (text) {
      case BTN.mainMenu:
      case BTN.back:
        withdrawState.delete(user.telegram_id);
        await ctx.reply('🔝 Main Menu', { reply_markup: mainKeyboard() });
        break;
      case BTN.wallet:
        await ctx.reply(await walletText((await getUserById(db, user.id))!), { parse_mode: 'HTML', reply_markup: mainKeyboard() });
        break;
      case BTN.balance: {
        const u = (await getUserById(db, user.id))!;
        await ctx.reply(`💵 *Balance*\n\n💰 আপনার মোট ব্যালেন্স: *${u.balance_taka} টাকা*\n⭐ পয়েন্ট: ${u.points_balance}\n👥 ভেরিফাইড রেফার: ${await verifiedReferralCount(db, u.id)} জন`, { parse_mode: 'Markdown', reply_markup: mainKeyboard() });
        break;
      }
      case BTN.refer: {
        const u = (await getUserById(db, user.id))!;
        const link = `https://t.me/${config.botUsername}?start=${u.referral_code}`;
        const shareKb = new InlineKeyboard().url(
          '👫 বন্ধুদের Invite করুন',
          `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(`🌱 ClickGrow-তে জয়েন করুন! রেফার করে আয় করুন — প্রতি ভেরিফাইড রেফারে ${(await getConfigInt(db, 'referral_reward_taka')).toLocaleString('bn-BD')} টাকা 💰`)}`,
        );
        await ctx.reply(await referText(u), { parse_mode: 'HTML', reply_markup: shareKb });
        break;
      }
      case BTN.withdraw: {
        const u = (await getUserById(db, user.id))!;
        await ctx.reply(
          `💰 *Withdraw*\n\n🔸 সর্বনিম্ন উইথড্র: ${await getConfigInt(db, 'min_withdraw_taka')} টাকা\n🔸 প্রয়োজনীয় ভেরিফাইড রেফার: ${await getConfigInt(db, 'min_withdraw_referrals')}টি (আপনার: ${await verifiedReferralCount(db, u.id)}টি)\n♐ আপনার ব্যালেন্স: ${u.balance_taka} টাকা\n\nকিসের মাধ্যমে উইথড্র করতে চান সিলেক্ট করুন 👇`,
          { parse_mode: 'Markdown', reply_markup: withdrawKeyboard() },
        );
        break;
      }
      case BTN.bkash:
      case BTN.nagad:
      case BTN.rocket: {
        const u = (await getUserById(db, user.id))!;
        const minTk = await getConfigInt(db, 'min_withdraw_taka');
        const minRefs = await getConfigInt(db, 'min_withdraw_referrals');
        const refs = await verifiedReferralCount(db, u.id);
        if (u.balance_taka < minTk || refs < minRefs) {
          await ctx.reply(
            `⏳ এখনো উইথড্র করা যাবে না:\n\n💰 আপনার ব্যালেন্স: ${u.balance_taka} টাকা (লাগবে কমপক্ষে ${minTk} টাকা)\n👥 ভেরিফাইড রেফার: ${refs}টি (লাগবে কমপক্ষে ${minRefs}টি)\n\nআরও রেফার করুন আর টাস্ক করে ব্যালেন্স বাড়ান 🌱`,
            { reply_markup: mainKeyboard() },
          );
          break;
        }
        const method: WithdrawMethod = text === BTN.bkash ? 'bkash' : text === BTN.nagad ? 'nagad' : 'rocket';
        withdrawState.set(user.telegram_id, { step: 'number', method });
        await ctx.reply(`📱 আপনার ${method === 'bkash' ? 'বিকাশ' : method === 'nagad' ? 'নগদ' : 'রকেট'} নম্বরটি লিখুন (যেমন 01XXXXXXXXX):`, { reply_markup: backKeyboard() });
        break;
      }
      case BTN.notice:
        await ctx.reply(`🔔 *Withdraw Notice*\n\n${await getConfig(db, 'withdraw_notice')}`, { parse_mode: 'Markdown', reply_markup: withdrawKeyboard() });
        break;
      case BTN.withdrawHistory: {
        const rows = await db.all<{ id: number; amount: number; method: string; status: string; created_at: string }>('SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 10', user.id);
        if (!rows.length) {
          await ctx.reply('🛅 আপনি এখনো কোনো উইথড্র রিকোয়েস্ট পাঠাননি।', { reply_markup: mainKeyboard() });
        } else {
          const list = rows.map((r) => `#${r.id} · ${r.amount} টাকা · ${r.method} · ${r.status} · ${r.created_at.slice(0, 10)}`).join('\n');
          await ctx.reply(`🛅 *Withdraw History*\n\n${list}`, { parse_mode: 'Markdown', reply_markup: mainKeyboard() });
        }
        break;
      }
      case BTN.task:
        await showTasks(ctx);
        break;
      case BTN.checkin: {
        const r = await dailyCheckin(db, user.id);
        await ctx.reply(r.alreadyCheckedIn ? '✅ আজকের check-in আগেই করা হয়েছে। আগামীকাল আবার আসুন!' : `✅ Check-in সম্পন্ন! +${r.pointsAwarded} পয়েন্ট · 🔥 Streak: ${r.streak} দিন`, { reply_markup: mainKeyboard() });
        break;
      }
      case BTN.tempora: {
        const kb = new InlineKeyboard().url('🚀 Tempora Bot খুলুন — 12 ঘণ্টা ফ্রি', TEMPORA_URL);
        await ctx.reply(TEMPORA_PROMO, { reply_markup: kb });
        break;
      }
      case BTN.join: {
        const proof = await getConfig(db, 'payment_proof_url');
        const yt = await getConfig(db, 'youtube_url');
        await ctx.reply(
          `🔔 আমাদের অফিসিয়াল চ্যানেলে জয়েন থাকুন — পেমেন্ট প্রুফ ও আপডেট সেখানেই দেওয়া হয়।` +
            (proof ? `\n\n🔹 চ্যানেল: ${proof}` : '\n\n(Admin এখনো চ্যানেল লিংক সেট করেননি)') +
            (yt ? `\n▶️ YouTube: ${yt}` : ''),
          { reply_markup: mainKeyboard() },
        );
        break;
      }
      case BTN.rules:
        await ctx.reply(await rulesText((await getUserById(db, user.id))!), { parse_mode: 'Markdown', reply_markup: mainKeyboard() });
        break;
      default:
        await ctx.reply('নিচের বাটন থেকে একটি অপশন বেছে নিন 👇', { reply_markup: mainKeyboard() });
    }
  });

  bot.catch((err) => console.error('[bot] error', err.error));
  return bot;
}

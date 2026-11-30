const db = require('./db');

const USERS_PER_PAGE = 5;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatExpiry(sub) {
  if (!sub || sub.status !== 'active') return 'Нет активной подписки';
  if (!sub.expiresAt) return '♾ Навсегда';
  const d = new Date(sub.expiresAt);
  return `до ${d.toLocaleDateString('ru-RU')} ${d.toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
  })}`;
}

function startTelegramBot({ getConfig, getBaseUrl, onUserUpdated }) {
  const cfg = getConfig();
  if (!cfg.telegramBotToken) {
    console.log('[TG Bot] telegramBotToken is empty — Telegram bot disabled.');
    return {
      isRunning: () => false,
      notifyUser: async () => {},
    };
  }

  const token = cfg.telegramBotToken;
  const apiUrl = `https://api.telegram.org/bot${token}`;
  const inputModes = new Map(); // telegramId -> { action: 'redeem' | 'faceit' }
  let offset = 0;
  let stopped = false;

  async function tgCall(method, payload = {}) {
    const res = await fetch(`${apiUrl}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!data.ok) {
      throw new Error(`Telegram ${method} error: ${data.description || res.status}`);
    }
    return data.result;
  }

  function isAdmin(telegramId) {
    const adminId = String(getConfig().telegramAdminId || '').trim();
    return Boolean(adminId) && String(telegramId) === adminId;
  }

  function buildUserMenuText(user) {
    const active = db.isSubscriptionActive(user);
    const statusDot = active ? '🟢 Активна' : user.subscription.status === 'revoked' ? '🔴 Отключена' : '🟡 Ожидает доступа';
    const baseUrl = getBaseUrl();
    const obsLink = `${baseUrl}/?key=${user.overlayKey}&theme=${user.theme || 'obsidian'}`;

    let text = `<b>⚡ FACEIT Overlay • Профиль</b>\n\n`;
    text += `👤 Аккаунт: <code>${escapeHtml(user.username)}</code>\n`;
    text += `🎮 FACEIT: <code>${escapeHtml(user.faceitNickname || 'не указан')}</code>\n`;
    text += `💳 Подписка: <b>${statusDot}</b> (${formatExpiry(user.subscription)})\n`;
    if (active) {
      text += `\n🔗 <b>Ссылка для OBS (нажми чтобы скопировать):</b>\n<code>${escapeHtml(obsLink)}</code>`;
    } else {
      text += `\n<i>Активируй доступ по коду или дождись выдачи от администратора.</i>`;
    }
    return text;
  }

  function buildUserMenuKeyboard(user, telegramId) {
    const rows = [
      [
        { text: '🔑 Ввести код доступа', callback_data: 'user:redeem', style: 'primary' },
        { text: '🎮 Сменить FACEIT ник', callback_data: 'user:set_faceit' },
      ],
      [
        { text: '🔄 Обновить статус', callback_data: 'user:refresh', style: 'success' },
      ],
    ];
    if (isAdmin(telegramId)) {
      rows.push([{ text: '👑 Админ-панель', callback_data: 'admin:home', style: 'primary' }]);
    }
    return { inline_keyboard: rows };
  }

  function buildAdminHomeText() {
    const totalUsers = db.db.users.length;
    const activeUsers = db.db.users.filter((u) => db.isSubscriptionActive(u)).length;
    const linkedUsers = db.db.users.filter((u) => u.telegramVerified).length;
    const unusedCodes = db.db.codes.filter((c) => !c.usedBy).length;

    return (
      `<b>👑 Панель администратора</b>\n\n` +
      `👥 Пользователей: <b>${totalUsers}</b> (привязали ТГ: <b>${linkedUsers}</b>)\n` +
      `🟢 Активных подписок: <b>${activeUsers}</b>\n` +
      `🎟 Свободных кодов: <b>${unusedCodes}</b>\n\n` +
      `Выбери раздел ниже:`
    );
  }

  function buildAdminHomeKeyboard() {
    return {
      inline_keyboard: [
        [
          { text: '👥 Пользователи', callback_data: 'admin:users:0', style: 'primary' },
          { text: '🎟 Создать CODE', callback_data: 'admin:codes_menu', style: 'success' },
        ],
        [
          { text: '📋 Свободные коды', callback_data: 'admin:codes_list', style: 'primary' },
          { text: '🔄 Обновить', callback_data: 'admin:home' },
        ],
      ],
    };
  }

  function buildUsersListPayload(page = 0) {
    const users = db.db.users;
    const totalPages = Math.max(1, Math.ceil(users.length / USERS_PER_PAGE));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const slice = users.slice(safePage * USERS_PER_PAGE, (safePage + 1) * USERS_PER_PAGE);

    const rows = slice.map((u) => {
      const active = db.isSubscriptionActive(u);
      const icon = active ? '🟢' : u.subscription.status === 'revoked' ? '🔴' : '🟡';
      const label = `${icon} ${u.username}${u.faceitNickname ? ` (${u.faceitNickname})` : ''}`;
      return [
        {
          text: label.slice(0, 48),
          callback_data: `admin:user:${u.id}:${safePage}`,
          style: active ? 'success' : 'primary',
        },
      ];
    });

    const nav = [];
    if (safePage > 0) nav.push({ text: '◀ Назад', callback_data: `admin:users:${safePage - 1}` });
    if (safePage < totalPages - 1) nav.push({ text: 'Вперёд ▶', callback_data: `admin:users:${safePage + 1}` });
    if (nav.length) rows.push(nav);

    rows.push([{ text: '⬅ В меню админа', callback_data: 'admin:home' }]);

    const text =
      users.length === 0
        ? '<b>👥 Пользователи</b>\n\nПока нет зарегистрированных аккаунтов.'
        : `<b>👥 Пользователи</b> (стр. ${safePage + 1}/${totalPages})\n\nНажми на игрока для управления доступом:`;

    return { text, reply_markup: { inline_keyboard: rows } };
  }

  function buildUserManagePayload(userId, page = 0) {
    const u = db.getUserById(userId);
    if (!u) {
      return {
        text: 'Пользователь не найден.',
        reply_markup: { inline_keyboard: [[{ text: '⬅ Назад', callback_data: `admin:users:${page}` }]] },
      };
    }

    const active = db.isSubscriptionActive(u);
    const statusText = active ? '🟢 Активна' : u.subscription.status === 'revoked' ? '🔴 Отключена' : '🟡 Ожидает';
    const tgTag = u.telegramVerified
      ? `@${escapeHtml(u.telegramUsername || u.telegramId)}`
      : 'не привязан';

    const text =
      `<b>👤 Карточка пользователя</b>\n\n` +
      `Логин: <code>${escapeHtml(u.username)}</code>\n` +
      `FACEIT: <code>${escapeHtml(u.faceitNickname || '—')}</code>\n` +
      `Telegram: ${tgTag}\n` +
      `Статус: <b>${statusText}</b> (${formatExpiry(u.subscription)})`;

    return {
      text,
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ +30 дней', callback_data: `admin:grant:${u.id}:30:${page}`, style: 'success' },
            { text: '♾ Навсегда', callback_data: `admin:grant:${u.id}:0:${page}`, style: 'success' },
          ],
          [
            { text: '🎫 +7 дней', callback_data: `admin:grant:${u.id}:7:${page}`, style: 'primary' },
            { text: '⛔ Забрать доступ', callback_data: `admin:revoke:${u.id}:${page}`, style: 'danger' },
          ],
          [{ text: '⬅ К списку', callback_data: `admin:users:${page}` }],
        ],
      },
    };
  }

  async function sendOrEdit(chatId, messageId, text, reply_markup) {
    const payload = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      reply_markup,
      disable_web_page_preview: true,
    };
    if (messageId) {
      try {
        return await tgCall('editMessageText', { ...payload, message_id: messageId });
      } catch {
        // Fallback to sending new message if edit failed (e.g. unchanged text)
      }
    }
    return tgCall('sendMessage', payload);
  }

  async function handleStartCommand(msg, arg) {
    const chatId = msg.chat.id;
    const tgId = msg.from.id;
    const tgUsername = msg.from.username || msg.from.first_name || String(tgId);

    // 1. Deep link: /start link_<TOKEN> or /start tg_<TOKEN>
    if (arg && (arg.startsWith('link_') || arg.startsWith('tg_'))) {
      const linkToken = arg.startsWith('link_') ? arg.slice('link_'.length).trim() : arg.trim();
      const targetUser = db.getUserByLinkToken(linkToken);
      if (!targetUser) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: '❌ Ссылка привязки недействительна или уже использована.',
        });
        return;
      }

      if (targetUser.telegramVerified && String(targetUser.telegramId) === String(tgId)) {
        await sendOrEdit(chatId, null, buildUserMenuText(targetUser), buildUserMenuKeyboard(targetUser, tgId));
        return;
      }

      if (targetUser.telegramVerified && String(targetUser.telegramId) !== String(tgId)) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: '⛔ Этот аккаунт уже привязан к другому Telegram.',
        });
        return;
      }

      // Ask one-time confirmation using Bot API 9.4 colored buttons
      await tgCall('sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          `<b>🔗 Подтверждение привязки</b>\n\n` +
          `Вы подключаете Telegram (<code>@${escapeHtml(tgUsername)}</code>) к аккаунту ` +
          `<b>${escapeHtml(targetUser.username)}</b>.\n\n` +
          `Подтвердите действие один раз:`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Подтвердить привязку', callback_data: `confirm_link:${linkToken}`, style: 'success' },
              { text: '✖ Отклонить', callback_data: `deny_link:${linkToken}`, style: 'danger' },
            ],
          ],
        },
      });
      return;
    }

    // 2. Normal /start
    const linked = db.getUserByTelegramId(tgId);
    if (linked) {
      await sendOrEdit(chatId, null, buildUserMenuText(linked), buildUserMenuKeyboard(linked, tgId));
      return;
    }

    const kb = [];
    if (isAdmin(tgId)) {
      kb.push([{ text: '👑 Открыть Админ-панель', callback_data: 'admin:home', style: 'primary' }]);
    }
    const baseUrl = getBaseUrl();
    await tgCall('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text:
        `<b>⚡ FACEIT Twitch Overlay Bot</b>\n\n` +
        `Чтобы подключить оверлей:\n` +
        `1. Создай аккаунт на сайте: <code>${escapeHtml(baseUrl)}/</code>\n` +
        `2. Нажми «Подключить Telegram» или отсканируй QR-код.\n` +
        `3. Подтверди привязку один раз.`,
      reply_markup: kb.length ? { inline_keyboard: kb } : undefined,
    });
  }

  async function handleCallback(cq) {
    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;
    const tgId = cq.from.id;
    const tgUsername = cq.from.username || cq.from.first_name || String(tgId);
    const data = cq.data || '';

    try {
      // One-time link confirmation
      if (data.startsWith('confirm_link:')) {
        const linkToken = data.slice('confirm_link:'.length);
        const user = db.getUserByLinkToken(linkToken);
        if (!user || user.telegramVerified) {
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'Ссылка уже неактивна', show_alert: true });
          return;
        }
        user.telegramId = String(tgId);
        user.telegramUsername = tgUsername;
        user.telegramVerified = true;
        user.linkToken = null; // one-time token consumed
        db.saveDb();

        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: '✅ Аккаунт привязан!' });
        await sendOrEdit(chatId, messageId, buildUserMenuText(user), buildUserMenuKeyboard(user, tgId));
        if (onUserUpdated) onUserUpdated(user);
        return;
      }

      if (data.startsWith('deny_link:')) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'Привязка отклонена' });
        await sendOrEdit(chatId, messageId, '✖ Привязка отклонена.', { inline_keyboard: [] });
        return;
      }

      // User actions
      if (data === 'user:refresh') {
        const user = db.getUserByTelegramId(tgId);
        if (!user) {
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'Сначала привяжи аккаунт', show_alert: true });
          return;
        }
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'Обновлено' });
        await sendOrEdit(chatId, messageId, buildUserMenuText(user), buildUserMenuKeyboard(user, tgId));
        return;
      }

      if (data === 'user:redeem') {
        inputModes.set(String(tgId), { action: 'redeem' });
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
        await tgCall('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: '🔑 Отправь сюда код доступа (например: <code>FC-A1B2-C3D4-E5F6</code>):',
        });
        return;
      }

      if (data === 'user:set_faceit') {
        inputModes.set(String(tgId), { action: 'faceit' });
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: '🎮 Отправь свой точный никнейм на FACEIT:',
        });
        return;
      }

      // Admin guard
      if (data.startsWith('admin:')) {
        if (!isAdmin(tgId)) {
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ Нет прав администратора', show_alert: true });
          return;
        }

        if (data === 'admin:home') {
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
          await sendOrEdit(chatId, messageId, buildAdminHomeText(), buildAdminHomeKeyboard());
          return;
        }

        if (data.startsWith('admin:users:')) {
          const page = Number(data.split(':')[2] || 0);
          const payload = buildUsersListPayload(page);
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
          await sendOrEdit(chatId, messageId, payload.text, payload.reply_markup);
          return;
        }

        if (data.startsWith('admin:user:')) {
          const [, , userId, pageStr] = data.split(':');
          const payload = buildUserManagePayload(userId, Number(pageStr || 0));
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
          await sendOrEdit(chatId, messageId, payload.text, payload.reply_markup);
          return;
        }

        if (data.startsWith('admin:grant:')) {
          const [, , userId, daysStr, pageStr] = data.split(':');
          const days = Number(daysStr) || null;
          const user = db.getUserById(userId);
          if (user) {
            db.grantSubscription(user, days);
            if (onUserUpdated) onUserUpdated(user);
            if (user.telegramId && String(user.telegramId) !== String(tgId)) {
              const baseUrl = getBaseUrl();
              const obsLink = `${baseUrl}/?key=${user.overlayKey}&theme=${user.theme || 'obsidian'}`;
              tgCall('sendMessage', {
                chat_id: user.telegramId,
                parse_mode: 'HTML',
                text:
                  `🟢 <b>Доступ к оверлею активирован!</b>\n` +
                  `Срок: <b>${formatExpiry(user.subscription)}</b>\n\n` +
                  `🔗 Твоя ссылка для OBS:\n<code>${escapeHtml(obsLink)}</code>`,
              }).catch(() => {});
            }
          }
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: '✅ Доступ выдан!' });
          const payload = buildUserManagePayload(userId, Number(pageStr || 0));
          await sendOrEdit(chatId, messageId, payload.text, payload.reply_markup);
          return;
        }

        if (data.startsWith('admin:revoke:')) {
          const [, , userId, pageStr] = data.split(':');
          const user = db.getUserById(userId);
          if (user) {
            db.revokeSubscription(user);
            if (user.telegramId && String(user.telegramId) !== String(tgId)) {
              tgCall('sendMessage', {
                chat_id: user.telegramId,
                text: '🔴 Администратор отключил доступ к оверлею.',
              }).catch(() => {});
            }
          }
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ Доступ отключён' });
          const payload = buildUserManagePayload(userId, Number(pageStr || 0));
          await sendOrEdit(chatId, messageId, payload.text, payload.reply_markup);
          return;
        }

        if (data === 'admin:codes_menu') {
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
          await sendOrEdit(
            chatId,
            messageId,
            '<b>🎟 Генерация кода доступа</b>\n\nВыбери срок действия одноразового кода:',
            {
              inline_keyboard: [
                [
                  { text: '🎫 Код на 7 дней', callback_data: 'admin:gen_code:7', style: 'primary' },
                  { text: '✅ Код на 30 дней', callback_data: 'admin:gen_code:30', style: 'success' },
                ],
                [{ text: '♾ Код НАВСЕГДА', callback_data: 'admin:gen_code:0', style: 'success' }],
                [{ text: '⬅ Назад', callback_data: 'admin:home' }],
              ],
            }
          );
          return;
        }

        if (data.startsWith('admin:gen_code:')) {
          const days = Number(data.split(':')[2]) || null;
          const created = db.createCode(days, String(tgId));
          const label = days ? `${days} дн.` : 'Навсегда';
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: '🎟 Код создан!' });
          await sendOrEdit(
            chatId,
            messageId,
            `<b>🎟 Код создан (${label})</b>\n\nНажми чтобы скопировать:\n<code>${created.code}</code>`,
            {
              inline_keyboard: [
                [
                  { text: '➕ Ещё такой же', callback_data: `admin:gen_code:${days || 0}`, style: 'success' },
                  { text: '📋 Все коды', callback_data: 'admin:codes_list', style: 'primary' },
                ],
                [{ text: '⬅ В меню админа', callback_data: 'admin:home' }],
              ],
            }
          );
          return;
        }

        if (data === 'admin:codes_list') {
          const unused = db.db.codes.filter((c) => !c.usedBy);
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
          if (unused.length === 0) {
            await sendOrEdit(chatId, messageId, '<b>📋 Свободные коды</b>\n\nНет активных неиспользованных кодов.', {
              inline_keyboard: [
                [{ text: '🎟 Создать CODE', callback_data: 'admin:codes_menu', style: 'success' }],
                [{ text: '⬅ Назад', callback_data: 'admin:home' }],
              ],
            });
            return;
          }
          const listText = unused
            .slice(0, 15)
            .map((c) => `• <code>${c.code}</code> — ${c.durationDays ? `${c.durationDays} дн.` : '♾ Навсегда'}`)
            .join('\n');
          const delButtons = unused.slice(0, 5).map((c) => [
            { text: `🗑 Удалить ${c.code}`, callback_data: `admin:del_code:${c.code}`, style: 'danger' },
          ]);
          delButtons.push([{ text: '⬅ В меню админа', callback_data: 'admin:home' }]);
          await sendOrEdit(chatId, messageId, `<b>📋 Свободные коды (${unused.length})</b>\n\n${listText}`, {
            inline_keyboard: delButtons,
          });
          return;
        }

        if (data.startsWith('admin:del_code:')) {
          const codeStr = data.slice('admin:del_code:'.length);
          db.deleteCode(codeStr);
          await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: '🗑 Код удалён' });
          const unused = db.db.codes.filter((c) => !c.usedBy);
          const listText =
            unused.length === 0
              ? 'Нет активных неиспользованных кодов.'
              : unused
                  .slice(0, 15)
                  .map((c) => `• <code>${c.code}</code> — ${c.durationDays ? `${c.durationDays} дн.` : '♾ Навсегда'}`)
                  .join('\n');
          await sendOrEdit(chatId, messageId, `<b>📋 Свободные коды (${unused.length})</b>\n\n${listText}`, {
            inline_keyboard: [[{ text: '⬅ В меню админа', callback_data: 'admin:home' }]],
          });
          return;
        }
      }
    } catch (err) {
      console.error('[TG Bot] Callback error:', err.message);
    }
  }

  async function handleTextMessage(msg) {
    const text = (msg.text || '').trim();
    const chatId = msg.chat.id;
    const tgId = msg.from.id;

    if (text.startsWith('/start')) {
      const arg = text.split(/\s+/)[1] || '';
      await handleStartCommand(msg, arg);
      return;
    }

    if (text === '/admin') {
      if (!isAdmin(tgId)) {
        await tgCall('sendMessage', { chat_id: chatId, text: '⛔ Эта команда только для администратора.' });
        return;
      }
      await sendOrEdit(chatId, null, buildAdminHomeText(), buildAdminHomeKeyboard());
      return;
    }

    if (text.startsWith('/redeem ')) {
      const code = text.slice('/redeem '.length).trim();
      const user = db.getUserByTelegramId(tgId);
      if (!user) {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Сначала создай аккаунт на сайте и привяжи Telegram.' });
        return;
      }
      try {
        db.redeemCode(user, code);
        if (onUserUpdated) onUserUpdated(user);
        await sendOrEdit(chatId, null, buildUserMenuText(user), buildUserMenuKeyboard(user, tgId));
      } catch (err) {
        await tgCall('sendMessage', { chat_id: chatId, text: `❌ ${err.message}` });
      }
      return;
    }

    const mode = inputModes.get(String(tgId));
    if (mode) {
      inputModes.delete(String(tgId));
      const user = db.getUserByTelegramId(tgId);
      if (!user) {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Сначала привяжи аккаунт на сайте.' });
        return;
      }
      if (mode.action === 'redeem') {
        try {
          db.redeemCode(user, text);
          if (onUserUpdated) onUserUpdated(user);
          await tgCall('sendMessage', { chat_id: chatId, text: '✅ Код активирован!' });
          await sendOrEdit(chatId, null, buildUserMenuText(user), buildUserMenuKeyboard(user, tgId));
        } catch (err) {
          await tgCall('sendMessage', { chat_id: chatId, text: `❌ ${err.message}` });
        }
        return;
      }
      if (mode.action === 'faceit') {
        user.faceitNickname = text;
        user.faceitState = { playerId: null, lastMatchId: null, lastElo: null };
        db.saveDb();
        if (onUserUpdated) onUserUpdated(user);
        await tgCall('sendMessage', { chat_id: chatId, text: `🎮 FACEIT ник обновлён на: ${text}` });
        await sendOrEdit(chatId, null, buildUserMenuText(user), buildUserMenuKeyboard(user, tgId));
      }
    }
  }

  async function pollLoop() {
    while (!stopped) {
      try {
        const updates = await tgCall('getUpdates', {
          offset,
          timeout: 25,
          allowed_updates: ['message', 'callback_query'],
        });
        for (const u of updates) {
          offset = u.update_id + 1;
          if (u.callback_query) {
            await handleCallback(u.callback_query);
          } else if (u.message && u.message.text) {
            await handleTextMessage(u.message);
          }
        }
      } catch (err) {
        console.error('[TG Bot] Polling error:', err.message);
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  }

  // Register bot commands and start polling
  tgCall('setMyCommands', {
    commands: [
      { command: 'start', description: 'Профиль и ссылка для OBS' },
      { command: 'admin', description: 'Панель администратора' },
    ],
  }).catch(() => {});

  pollLoop();
  console.log('[TG Bot] Started long-polling with Bot API 9.4 colored buttons.');

  return {
    isRunning: () => !stopped,
    stop: () => {
      stopped = true;
    },
  };
}

module.exports = { startTelegramBot };

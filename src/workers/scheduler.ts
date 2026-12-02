import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { Telegraf } from 'telegraf';
import OpenAI from 'openai';
import prisma from '../database';
import { evaluateInbox } from '../agents/dispatcher';
import { generateReply } from '../agents/communicator';
import { planDay } from '../agents/planner';
import { generateVoice } from '../agents/voice';
import { runDeepSearch } from '../agents/researcher';


const connection = new IORedis({ maxRetriesPerRequest: null });
export const messageQueue = new Queue('message-queue', { connection });

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN!);

const worker = new Worker('message-queue', async (job) => {
  const { type, userId, context } = job.data;

  // 1. АВТО-ПЛАНИРОВЩИК (Ежедневный запуск утром)
  if (type === 'daily-planner') {
    console.log(`[Scheduler] 🌅 Доброе утро! Запускаю планирование дня для всех пользователей...`);
    const users = await prisma.user.findMany();
    for (const u of users) {
      await planDay(u.id);
    }
    return;
  }



  // --- НОВОЕ: АВТО-КВИЗ (Проверка слов) ---
  if (type === 'hourly-quiz') {
    console.log(`[Quiz] 🧠 Запуск ежечасной проверки слов...`);
    // Ищем всех пользователей, которые сейчас ничем не заняты (IDLE)
    const users = await prisma.user.findMany({ where: { botState: 'IDLE' } });

    for (const u of users) {
      // Проверяем, не переписывается ли он прямо сейчас (чтобы не перебить диалог)
      const lastMsg = await prisma.message.findFirst({
        where: { userId: u.id, sender: 'USER' },
        orderBy: { createdAt: 'desc' }
      });

      if (lastMsg && (Date.now() - lastMsg.createdAt.getTime() < 15 * 60000)) {
        continue; // Общались меньше 15 минут назад, не отвлекаем
      }

      // Ищем слово, которое пора повторять (игнорируем правила грамматики)
      const word = await prisma.vocabulary.findFirst({
        where: {
          userId: u.id,
          nextReview: { lte: new Date() },
          translation: { not: null }
        },
        orderBy: { nextReview: 'asc' }
      });

      if (word) {
        // Переводим бота в режим проверки (мини-сессия на 1 слово)
        const sessionState = {
          type: 'QUIZ_SESSION',
          queue: [word.id],
          current: word.id,
          correct: 0,
          wrong: 0,
          total: 1
        };

        await prisma.user.update({
          where: { id: u.id },
          data: { botState: JSON.stringify(sessionState) }
        });

        const text = `Минутка практики! 🤓\nПомнишь, как будет по-немецки: <b>${word.translation}</b>?`;

        // Сохраняем вопрос в базу и отправляем
        await prisma.message.create({
          data: { userId: u.id, sender: 'BOT', content: text }
        });
        await bot.telegram.sendMessage(Number(u.id), text, { parse_mode: 'HTML' });
        console.log(`[Quiz] Отправлен вопрос пользователю ${u.id}`);
      }
    }
    return; // Завершаем задачу
  }
  // ------------------------------------------


  // --- ПИНГ НЕАКТИВНОСТИ (Прошло 5+ часов без общения) ---
  if (type === 'inactivity-ping') {
    console.log(`[Ping] Проверяю чаты на долгое молчание...`);
    const users = await prisma.user.findMany({ include: { persona: true } });

    for (const u of users) {
      if (u.botState !== 'IDLE' || !u.persona) continue;

      const recentMessages = await prisma.message.findMany({
        where: { userId: u.id },
        orderBy: { createdAt: 'desc' },
        take: 10
      });

      if (recentMessages.length === 0) continue;

      const lastMsg = recentMessages[0];
      const hoursPassed = (Date.now() - lastMsg.createdAt.getTime()) / (1000 * 60 * 60);

      // Ловим окно 5–6 часов ИЛИ первое срабатывание утром (если молчали больше 10 часов)
      const isDaytimeGap = hoursPassed >= 5 && hoursPassed < 6;
      const isAfterNightGap = hoursPassed >= 10 && hoursPassed < 11;

      if (isDaytimeGap || isAfterNightGap) {
        console.log(`[Ping] Пользователь ${u.id} молчит ${hoursPassed.toFixed(1)} ч. Генерируем пинг.`);

        const chatHistory = recentMessages
          .reverse()
          .map(m => `${m.sender === 'BOT' ? u.persona?.name : 'Пользователь'}: ${m.content}`)
          .join('\n');

        const userInterests = u.interests.length > 0 ? u.interests.join(', ') : 'технологии и повседневная жизнь';
        const topicHint = u.learningTopic ? `Сейчас изучает тему: "${u.learningTopic}".` : '';

        const prompt = `Ты реальный человек из Германии (${u.persona.city}). Имя: ${u.persona.name}, профессия: ${u.persona.profession}.
Вы не общались уже несколько часов. Интересы собеседника: ${userInterests}. ${topicHint}

ЗАДАЧА:
Напиши ОДНО короткое живое сообщение на немецком (1-2 предложения), чтобы снова вовлечь его в разговор.
Зацепись за один из его интересов или тему обучения, либо поделись короткой мыслью/вопросом.

ЗАПРЕЩЕНО:
- Упрекать за молчание.
- Писать банальности про погоду, "как спалось" или "пью кофе".

История последних сообщений:
${chatHistory}`;

        try {
          const completion = await openai.chat.completions.create({
            model: "gpt-6.2-sol",
            messages: [{ role: "system", content: prompt }],

          });

          const replyText = completion.choices[0]?.message?.content;
          if (replyText) {
            await prisma.message.create({ data: { userId: u.id, sender: 'BOT', content: replyText } });
            await bot.telegram.sendMessage(Number(u.id), replyText);
          }
        } catch (e) {
          console.error(`[Ping] Ошибка при генерации пинга:`, e);
        }
      }
    }
    return;
  }
  // -------------------------------------------------------------


  // Если это не планировщик и не квиз, значит работаем с конкретным юзером
  if (!userId) return;
  const userBigInt = BigInt(userId);

  // 2. ВХОДЯЩИЕ СООБЩЕНИЯ (Диспетчер)
  if (type === 'process-inbox') {


    console.log(`[Dispatcher] Анализирую входящие для ${userId}...`);

    const decision = await evaluateInbox(userBigInt);
    console.log(`[Dispatcher] Решение: ${decision.action}. Причина: ${decision.reason}`);

    if (decision.action === 'reply_now') {
      const replyText = await generateReply(userBigInt, decision.useVoice);

      // 1. Сохраняем в БД как обычный текст (история и контекст не ломаются)
      await prisma.message.create({ data: { userId: userBigInt, sender: 'BOT', content: replyText } });

      const user = await prisma.user.findUnique({ where: { id: userBigInt }, include: { persona: true } });

      // 2. ПЕРЕХВАТЧИК: Диспетчер сказал использовать голос?
      if (decision.useVoice && user?.persona) {
        try {
          console.log(`[Voice] Генерирую аудио для пользователя ${userId}...`);
          const audioBuffer = await generateVoice(replyText, user.persona.id);

          // Отправляем как настоящее голосовое сообщение Telegram
          await bot.telegram.sendVoice(Number(userId), { source: audioBuffer });
        } catch (error) {
          console.error(`[Voice] Ошибка генерации голоса, падаем на текст:`, error);
          await bot.telegram.sendMessage(Number(userId), replyText);
        }
      } else {
        // Обычная текстовая отправка
        await bot.telegram.sendMessage(Number(userId), replyText);
      }

    } else if (decision.action === 'delay') {
      await messageQueue.add('delayed-reply', { type: 'process-inbox', userId: userId }, {
        delay: decision.delayMinutes * 60000,
        jobId: `reply-${userId}`
      });
      console.log(`[Dispatcher] Ответ отложен на ${decision.delayMinutes} мин.`);

    } else if (decision.action === 'enforce_german') {
      await bot.telegram.sendChatAction(Number(userId), 'typing');

      const user = await prisma.user.findUnique({ where: { id: userBigInt }, include: { persona: true } });
      const personaName = user?.persona?.name || "Бот";

      const prompt = `Ты ${personaName}. Пользователь написал тебе обычное сообщение на русском языке, хотя вы договаривались практиковать немецкий.
Ответь ему с юмором, подколи его и попроси написать то же самое, но по-немецки. 
Можешь использовать смешанный русско-немецкий или просто русский с немецкими словечками. Максимум 1-2 предложения. Но потом переходи на Немецкий! НЕ помогай ему с переводом, пусть сам думает!`;

      const completion = await openai.chat.completions.create({
        model: "gpt-6.2-sol",
        messages: [{ role: "system", content: prompt }]
      });

      const replyText = completion.choices[0]?.message?.content || "Эй, мы же договаривались общаться на немецком! А ну-ка переведи то, что сейчас сказал 😉";

      await prisma.message.create({ data: { userId: userBigInt, sender: 'BOT', content: replyText } });
      await bot.telegram.sendMessage(Number(userId), replyText);
      console.log(`[Dispatcher] Пользователь пишет на русском. Отправлен шуточный выговор.`);




    } else if (decision.action === 'deep_search') {
      await bot.telegram.sendChatAction(Number(userId), 'typing');
      const statusMsg = await bot.telegram.sendMessage(
        Number(userId),
        `🔎 <i>Einen Moment, ich schau mal kurz...</i>`,
        { parse_mode: 'HTML' }
      );

      try {
        const result = await runDeepSearch(decision.searchQuery, userBigInt);
        await bot.telegram.deleteMessage(Number(userId), statusMsg.message_id).catch(() => { });

        // 1. Отправляем фото, если нашлись
        if (result.images.length > 0) {
          try {
            await bot.telegram.sendMediaGroup(
              Number(userId),
              result.images.map((url) => ({ type: 'photo' as const, media: url }))
            );
          } catch (imgErr) {
            console.warn('[Scheduler] Не удалось отправить фото:', imgErr);
          }
        }

        // 2. Отправляем отчёт
        await bot.telegram.sendMessage(Number(userId), result.reportHtml, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        });

        // 3. Сохраняем КОРОТКУЮ выжимку в историю, чтобы персона всё помнила
        await prisma.message.create({
          data: {
            userId: userBigInt,
            sender: 'BOT',
            content: `[РЕЗУЛЬТАТ ПОИСКА]: ${result.contextSummary}`
          }
        });
      } catch (err) {
        console.error('[Scheduler] Ошибка deep_search:', err);
        await bot.telegram.sendMessage(Number(userId), 'Не получилось быстро пробить инфу, попробуй спросить чуть иначе.');
      }


    }

    else if (decision.action === 'user_busy') {
      const replyText = "Alles klar, sag Bescheid wenn du Zeit hast! 👍";
      await prisma.message.create({ data: { userId: userBigInt, sender: 'BOT', content: replyText } });
      await bot.telegram.sendMessage(Number(userId), replyText);

      await messageQueue.add('proactive-message', {
        type: 'proactive-message', userId: userId,
        context: "Пользователь просил подождать 10 минут назад. Узнай, освободился ли он."
      }, {
        delay: 10 * 60000, jobId: `ping-${userId}`
      });
    } else if (decision.action === 'set_reminder') {
      // 1. Сразу отвечаем "Ок" на немецком и сохраняем в историю
      await prisma.message.create({
        data: { userId: userBigInt, sender: 'BOT', content: decision.confirmReply }
      });
      await bot.telegram.sendMessage(Number(userId), decision.confirmReply);

      // 2. Ставим отдельную задачу в BullMQ с уникальным ID (чтобы новые сообщения её не отменили)
      await messageQueue.add('user-reminder', {
        type: 'user-reminder',
        userId: userId.toString(),
        context: decision.reminderTask
      }, {
        delay: decision.delaySeconds * 1000,
        jobId: `reminder-${userId}-${Date.now()}`
      });

      console.log(`[Reminder] Поставлено напоминание для ${userId} через ${decision.delaySeconds} сек.`);
    }


  }

  // 3. ИНИЦИАТИВА ОТ СЦЕНАРИСТА (Бот пишет первым)
  else if (type === 'proactive-message') {
    console.log(`[Worker] Инициатива для ${userId}. Событие: ${context}`);
    const user = await prisma.user.findUnique({ where: { id: userBigInt }, include: { persona: true } });
    if (!user || !user.persona || user.botState !== 'IDLE') return;

    const recentMessages = await prisma.message.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 2 });
    let timeInstruction = "Вы еще не общались сегодня. Начни с приветствия.";

    if (recentMessages.length > 0) {
      const diffMinutes = Math.floor((Date.now() - recentMessages[0].createdAt.getTime()) / 60000);
      if (diffMinutes < 30) timeInstruction = "Вы общались только что! ЗАПРЕЩЕНО здороваться заново. Сделай плавный переход от прошлой темы.";
      else if (diffMinutes < 180) timeInstruction = "Вы общались пару часов назад. Можно перейти сразу к событию без долгих приветствий.";
    }

    const systemPrompt = `Ты реальный человек из Германии. Имя: ${user.persona.name}.
СЕЙЧАС ТЫ ПИШЕШЬ ПЕРВЫМ. Событие: "${context}"
${timeInstruction}

ЖЕСТКИЕ ПРАВИЛА:
1. ОБЯЗАТЕЛЬНО пиши ТОЛЬКО на немецком языке. Никакого русского.
2. Не звучи как бот-помощник. Напиши это как сообщение в мессенджере другу (1-2 предложения, разговорный стиль).
3. НЕ задавай вопрос в конце, если этого не требует контекст. Просто поделись мыслью.`;

    const completion = await openai.chat.completions.create({
      model: "gpt-6.2-sol",
      messages: [{ role: "system", content: systemPrompt }]
    });
    const replyText = completion.choices[0]?.message?.content;

    if (replyText) {
      await prisma.message.create({ data: { userId: user.id, sender: 'BOT', content: replyText } });
      await bot.telegram.sendMessage(Number(user.id), replyText);
    }
  }

  // 4. СРАБАТЫВАНИЕ НАПОМИНАНИЯ ОТ ПОЛЬЗОВАТЕЛЯ
  else if (type === 'user-reminder') {
    console.log(`[Reminder] Сработало напоминание для ${userId}: ${context}`);
    const user = await prisma.user.findUnique({ where: { id: userBigInt }, include: { persona: true } });
    if (!user || !user.persona) return;

    const nowTime = new Date().toLocaleTimeString('de-DE', {
      timeZone: 'Europe/Berlin',
      hour: '2-digit',
      minute: '2-digit'
    });

    const prompt = `Ты реальный человек из Германии (${user.persona.city}). Имя: ${user.persona.name}.
Сейчас в Германии: ${nowTime}.
Пользователь ранее попросил тебя: "${context}". Время пришло!

ЗАДАЧА:
Напиши короткое, живое сообщение на НЕМЕЦКОМ (1-2 предложения), как настоящий друг в мессенджере:
- Если он просил о чём-то напомнить — напомни чётко и по-дружески (можно добавить ⏰).
- Если он просто просил написать через какое-то время — напиши живую реплику вроде "Hey, bin wieder da! Wie schaut's aus?" или продолжи мысль.
Пиши ТОЛЬКО на немецком.`;

    try {
      const completion = await openai.chat.completions.create({
        model: 'gpt-6-luna',
        messages: [{ role: 'system', content: prompt }]
      });

      const replyText = completion.choices[0]?.message?.content || `⏰ Hey! Erinnerung: ${context}`;

      await prisma.message.create({
        data: { userId: user.id, sender: 'BOT', content: replyText }
      });
      await bot.telegram.sendMessage(Number(user.id), replyText);
    } catch (err) {
      console.error('[Reminder] Ошибка отправки напоминания:', err);
    }
  }
}, { connection });

// НОВЫЙ СИНТАКСИС BULLMQ v5+ ДЛЯ КРОН-ЗАДАЧ
worker.on('ready', async () => {
  // План на день (в 08:00)
  await messageQueue.upsertJobScheduler(
    'daily-planner-scheduler',
    { pattern: '0 8 * * *', tz: 'Europe/Berlin' },
    { name: 'morning-planning', data: { type: 'daily-planner' } }
  );

  // Авто-Квиз (каждый час, но только с 09:00 до 21:00, чтобы не будить по ночам)
  await messageQueue.upsertJobScheduler(
    'hourly-quiz-scheduler',
    { pattern: '0 9-21 * * *', tz: 'Europe/Berlin' },
    { name: 'hourly-quiz', data: { type: 'hourly-quiz' } }
  );

  // Проверка молчания (только днем с 10:00 до 22:00)
  await messageQueue.upsertJobScheduler(
    'inactivity-ping-scheduler',
    { pattern: '0 10-22 * * *', tz: 'Europe/Berlin' }, // <-- ИЗМЕНИЛИ ЗДЕСЬ
    { name: 'inactivity-ping', data: { type: 'inactivity-ping' } }
  )


  console.log('[Worker] Планировщик дня и Экзаменатор успешно настроены!');
});
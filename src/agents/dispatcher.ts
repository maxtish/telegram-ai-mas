import OpenAI from 'openai';
import prisma from '../database';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ============================================================================
// ДИСПЕТЧЕР 1: ЛИНГВИСТ (РАБОТАЕТ ТОЛЬКО С РУССКИМ ЯЗЫКОМ)
// ============================================================================
async function evaluateRussianInbox(inboxText: string, persona: any) {
  const prompt = `Ты диспетчер-лингвист. Твоя единственная задача — контролировать попытки пользователя использовать русский язык.
Собеседник (Бот): Имя ${persona.name}, профессия ${persona.profession}.

Входящие сообщения (написаны на русском):
${inboxText}

Оцени ситуацию.
ПРАВИЛА:
1. ИСКЛЮЧЕНИЕ (Обучение): Если пользователь просит перевести слово, объяснить правило, или спрашивает "как сказать по-немецки..." -> возвращай "reply_now".
2. ЗАПРЕТ (Болтовня): Если пользователь просто общается на русском ("привет", "как дела", "я пошел спать") -> возвращай "enforce_german".
3. ОЖИДАНИЕ: Если просит подождать ("сек", "минуту") -> "user_busy".

Верни СТРОГО JSON:
{
  "action": "reply_now" | "enforce_german" | "user_busy",
  "delayMinutes": 0,
  "useVoice": false,
  "reason": "Краткая причина"
}`;

  const completion = await openai.chat.completions.create({
    model: 'gpt-6-luna',
    messages: [{ role: 'system', content: prompt }],
    response_format: { type: 'json_object' }
  });

  return JSON.parse(
    completion.choices[0]?.message?.content ||
    '{"action":"enforce_german", "delayMinutes": 0, "useVoice": false}'
  );
}

// ============================================================================
// ДИСПЕТЧЕР 2: ПОВЕДЕНЧЕСКИЙ (РАБОТАЕТ ТОЛЬКО С НЕМЕЦКИМ ЯЗЫКОМ)
// ============================================================================
async function evaluateGermanInbox(
  inboxText: string,
  contextText: string,
  persona: any,
  timeString: string,
  dayOfWeek: string
) {
  const prompt = `Ты старший диспетчер диалогов. Твоя задача — управлять естественным потоком общения на немецком языке.
Собеседник (Бот): Имя ${persona.name}, профессия ${persona.profession}.
Текущее время в Германии: ${timeString}, ${dayOfWeek}.

Контекст предыдущих сообщений:
${contextText}

Новые входящие сообщения пользователя:
${inboxText}

Оцени ситуацию с учётом КОНТЕКСТА и выбери одно из действий.
ПРАВИЛА:
1. Если есть вопрос, новая тема или мысль, требующая реакции -> "reply_now".
2. РЕЖИМ ОТДЫХА: 
  - Вечер (до 00:00) -> "reply_now". 
  - Глубокая ночь (00:00 - 08:00) -> "delay" (минимум 30 мин). 
  - НАСТОЙЧИВОСТЬ: Если ночь, но написано 2+ сообщения подряд -> "reply_now".
3. ОЖИДАНИЕ: Попросил подождать ("warte", "moment") -> "user_busy".
4. ИГНОР (СМОТРИ НА КОНТЕКСТ!):
  - Если в последнем сообщении Бот задал вопрос, что-то предложил ("Soll ich...?", "Willst du...?", "Magst du...?") или ждёт подтверждения -> короткий ответ ("Ok", "Ja", "Klar", "Gerne", "Passt", "Danke") это продолжение диалога, ОБЯЗАТЕЛЬНО ставь "reply_now"!
  - Ставь "ignore" ТОЛЬКО если тема логически закрыта и короткая реплика ("Ok", "Aha", "Genau", "👍") просто завершает разговор, не требуя ответа.
5. ГОЛОСОВЫЕ СООБЩЕНИЯ (useVoice):
  - По умолчанию false. 
  - true, если прямо просит аудио. 
  - С вероятностью 10% ставь true спонтанно.

Верни СТРОГО JSON:
{
  "action": "reply_now" | "delay" | "ignore" | "user_busy",
  "delayMinutes": 0,
  "useVoice": false,
  "reason": "Краткая причина"
}`;

  const completion = await openai.chat.completions.create({
    model: 'gpt-6-luna',
    messages: [{ role: 'system', content: prompt }],
    response_format: { type: 'json_object' }
  });

  return JSON.parse(
    completion.choices[0]?.message?.content ||
    '{"action":"reply_now", "delayMinutes": 0, "useVoice": false}'
  );
}

// ============================================================================
// ДИСПЕТЧЕР 3: СМЫСЛОВОЙ ДЕТЕКТОР ПОИСКА (РАБОТАЕТ ПАРАЛЛЕЛЬНО)
// ============================================================================
async function detectSearchIntent(inboxText: string) {
  const prompt = `Ты детектор намерения поиска в интернете.
Проанализируй входящие сообщения пользователя и определи, нужны ли АКТУАЛЬНЫЕ данные из интернета, чтобы полноценно ответить.

Входящие сообщения:
${inboxText}

КОГДА СТАВИТЬ needsSearch: true:
- Спрашивает актуальные цены, где дешевле купить, сравнивает товары или ищет б/у (даже без слова "найди", например: "Интересно, почем сейчас Salomon S/Pro?" или "Was kostet der Skipass in Lofer?").
- Спрашивает свежие новости, расписание, открытие трасс, погоду, акции, характеристики конкретной модели.

КОГДА СТАВИТЬ needsSearch: false:
- Вопросы о текущем времени, дате или дне недели ("Сколько сейчас времени?", "Wie spät ist es?", "Какое сегодня число?") — собеседник уже знает точное время, гуглить НЕ нужно.
- Просьбы напомнить или написать позже ("напиши через 15 минут").
- Обычная болтовня, рассказ о себе ("Вчера катался на лыжах", "Хочу купить новые ботинки, но пока думаю").
- Просьба перевести слово или объяснить грамматику немецкого.
- Короткие реплики ("Ок", "Привет", "Как дела?").

Верни СТРОГО JSON:
{
  "needsSearch": boolean,
  "searchQuery": "Чётко сформулированный поисковый запрос на основе смысла сообщения (или null)",
  "reason": "Краткая причина"
}`;

  const completion = await openai.chat.completions.create({
    model: 'gpt-6-luna',
    messages: [{ role: 'system', content: prompt }],
    response_format: { type: 'json_object' }
  });

  return JSON.parse(
    completion.choices[0]?.message?.content ||
    '{"needsSearch": false, "searchQuery": null}'
  );
}

// ============================================================================
// ДИСПЕТЧЕР 4: ДЕТЕКТОР НАПОМИНАНИЙ И ОТЛОЖЕННЫХ СООБЩЕНИЙ
// ============================================================================
async function detectReminderIntent(inboxText: string, nowBerlinStr: string) {
  const prompt = `Ты детектор просьб о напоминаниях и отложенных сообщениях.
Текущее точное время в Германии (Europe/Berlin): ${nowBerlinStr}.

Входящие сообщения пользователя:
${inboxText}

КОГДА СТАВИТЬ isReminder: true:
- Пользователь просит написать ему позже ("напиши через 15 минут", "schreib mir in 2 Stunden", "пингани в 20:00").
- Пользователь просит о чём-то напомнить ("напомни через полчаса выключить духовку", "erinnere mich morgen um 9 Uhr an den Termin").

КОГДА СТАВИТЬ isReminder: false:
- Обычные планы без просьбы напомнить ("я через час пойду в зал", "завтра у меня встреча").
- Просто "подожди минуту / сек" (это обрабатывает основной диспетчер).

Если isReminder: true:
1. Вычисли "delaySeconds" — точную задержку в секундах от текущего времени (${nowBerlinStr}) до нужного момента (минимум 30 секунд).
2. В "reminderTask" чётко запиши, о чём напомнить или что сделать (например: "Напомнить выключить духовку" или "Просто написать пользователю, как он просил").
3. В "confirmReply" напиши короткое, живое подтверждение на НЕМЕЦКОМ (1 предложение, как друг в мессенджере, например: "Alles klar, ich schreib dir in 15 Minuten! 👍" или "Klar, ich erinner dich um 18:30 dran 😉").

Верни СТРОГО JSON:
{
  "isReminder": boolean,
  "delaySeconds": number,
  "reminderTask": "string | null",
  "confirmReply": "string | null"
}`;

  const completion = await openai.chat.completions.create({
    model: 'gpt-6-luna',
    messages: [{ role: 'system', content: prompt }],
    response_format: { type: 'json_object' }
  });

  return JSON.parse(
    completion.choices[0]?.message?.content || '{"isReminder": false}'
  );
}

// ============================================================================
// ГЛАВНЫЙ РОУТЕР (Точка входа)
// ============================================================================
export async function evaluateInbox(userId: bigint) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { persona: true }
  });

  if (!user || !user.persona) throw new Error('User not found');

  const recentMessages = await prisma.message.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: 'desc' },
    take: 10
  });

  const lastBotMsgIndex = recentMessages.findIndex((m) => m.sender === 'BOT');
  const unreadMessages =
    lastBotMsgIndex === -1
      ? recentMessages
      : recentMessages.slice(0, lastBotMsgIndex);

  if (unreadMessages.length === 0) {
    return { action: 'ignore', delayMinutes: 0, useVoice: false };
  }

  unreadMessages.reverse();
  // Берём до 5 предыдущих сообщений для контекста (в хронологическом порядке)
  const previousMessages =
    lastBotMsgIndex === -1
      ? []
      : recentMessages.slice(lastBotMsgIndex, lastBotMsgIndex + 5).reverse();

  const contextText =
    previousMessages.length > 0
      ? previousMessages
        .map((m) => `${m.sender === 'BOT' ? 'Bot' : 'User'}: ${m.content}`)
        .join('\n')
      : 'Нет предыдущего контекста';


  // ИСПОЛЬЗУЕМ НЕЙТРАЛЬНОЕ "User:", чтобы не триггерить детектор языков!
  const inboxText = unreadMessages.map((m) => `User: ${m.content}`).join('\n');

  // ПРОГРАММНЫЙ ФИЛЬТР
  const pureUserText = unreadMessages.map((m) => m.content).join(' ');
  const hasCyrillic = /[А-Яа-яЁё]/.test(pureUserText);
  const userSentVoice = pureUserText.includes('[VOICE]');

  const now = new Date();
  const timeString = now.toLocaleTimeString('de-DE', {
    timeZone: 'Europe/Berlin',
    hour: '2-digit',
    minute: '2-digit'
  });
  const dayOfWeek = now.toLocaleDateString('de-DE', {
    timeZone: 'Europe/Berlin',
    weekday: 'long'
  });
  const nowBerlinStr = now.toLocaleString('de-DE', {
    timeZone: 'Europe/Berlin',
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });

  // Запускаем все диспетчеры ПАРАЛЛЕЛЬНО
  const [mainDecision, searchDecision, reminderDecision] = await Promise.all([
    hasCyrillic
      ? evaluateRussianInbox(inboxText, user.persona)
      : evaluateGermanInbox(inboxText, contextText, user.persona, timeString, dayOfWeek),
    detectSearchIntent(inboxText),
    detectReminderIntent(inboxText, nowBerlinStr)
  ]);

  // 1. Приоритет: явное напоминание или просьба написать позже
  if (reminderDecision.isReminder && reminderDecision.delaySeconds > 0) {
    console.log(
      `[Dispatcher] Запрос на напоминание через ${reminderDecision.delaySeconds} сек: "${reminderDecision.reminderTask}"`
    );
    return {
      action: 'set_reminder',
      delaySeconds: reminderDecision.delaySeconds,
      reminderTask:
        reminderDecision.reminderTask || 'Написать пользователю, как он просил',
      confirmReply: reminderDecision.confirmReply || 'Alles klar, mach ich! 👍',
      delayMinutes: 0,
      useVoice: false,
      reason: 'Пользователь попросил напомнить или написать позже'
    };
  }

  // 2. Смысловой поиск в интернете
  if (searchDecision.needsSearch && searchDecision.searchQuery) {
    console.log(
      `[Dispatcher] Сработал смысловой поиск: "${searchDecision.searchQuery}" (${searchDecision.reason})`
    );
    return {
      action: 'deep_search',
      searchQuery: searchDecision.searchQuery,
      delayMinutes: 0,
      useVoice: false,
      reason: searchDecision.reason
    };
  }

  // 3. Обычный диалог
  const decision = mainDecision;

  // --- ЖЕСТКОЕ ПРАВИЛО 90% ---
  if (userSentVoice && decision.action === 'reply_now') {
    if (Math.random() < 0.9) {
      decision.useVoice = true;
      console.log(
        `[Dispatcher] Пользователь прислал аудио. Активирован голосовой ответ (90% шанс).`
      );
    } else {
      console.log(
        `[Dispatcher] Пользователь прислал аудио, но сработали 10% шанса на текстовый ответ.`
      );
    }
  }

  return decision;
}
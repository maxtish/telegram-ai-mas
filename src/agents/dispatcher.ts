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
    model: "gpt-6-luna", // Флагманская модель для точного понимания контекста
    messages: [{ role: "system", content: prompt }],
    response_format: { type: "json_object" }
  });

  return JSON.parse(completion.choices[0]?.message?.content || '{"action":"enforce_german", "delayMinutes": 0, "useVoice": false}');
}


// ============================================================================
// ДИСПЕТЧЕР 2: ПОВЕДЕНЧЕСКИЙ (РАБОТАЕТ ТОЛЬКО С НЕМЕЦКИМ ЯЗЫКОМ)
// ============================================================================
async function evaluateGermanInbox(inboxText: string, persona: any, timeString: string, dayOfWeek: string) {
  const prompt = `Ты старший диспетчер диалогов. Твоя задача — управлять естественным потоком общения на немецком языке.
Собеседник (Бот): Имя ${persona.name}, профессия ${persona.profession}.
Текущее время в Германии: ${timeString}, ${dayOfWeek}.

Входящие сообщения:
${inboxText}

Оцени ситуацию и выбери одно из действий.
ПРАВИЛА:
1. Если есть вопрос, новая тема или мысль, требующая реакции -> "reply_now".
2. РЕЖИМ ОТДЫХА: 
   - Вечер (до 00:00) -> "reply_now". 
   - Глубокая ночь (00:00 - 08:00) -> "delay" (минимум 30 мин). 
   - НАСТОЙЧИВОСТЬ: Если ночь, но написано 2+ сообщения подряд -> "reply_now".
3. ОЖИДАНИЕ: Попросил подождать ("warte", "moment") -> "user_busy".
4. ИГНОР: Просто междометия ("Ok", "Ja", "Aha", "Genau") или смайлик без смысла -> "ignore".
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
    model: "gpt-6-luna", // Флагманская модель для эмоционального интеллекта
    messages: [{ role: "system", content: prompt }],
    response_format: { type: "json_object" }
  });

  return JSON.parse(completion.choices[0]?.message?.content || '{"action":"reply_now", "delayMinutes": 0, "useVoice": false}');
}


// ============================================================================
// ГЛАВНЫЙ РОУТЕР (Точка входа)
// ============================================================================
export async function evaluateInbox(userId: bigint) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { persona: true }
  });

  if (!user || !user.persona) throw new Error("User not found");

  const recentMessages = await prisma.message.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: 'desc' },
    take: 10
  });

  const lastBotMsgIndex = recentMessages.findIndex(m => m.sender === 'BOT');
  const unreadMessages = lastBotMsgIndex === -1 ? recentMessages : recentMessages.slice(0, lastBotMsgIndex);

  if (unreadMessages.length === 0) return { action: "ignore", delayMinutes: 0 };

  unreadMessages.reverse();

  // ИСПОЛЬЗУЕМ НЕЙТРАЛЬНОЕ "User:", чтобы не триггерить детектор языков!
  const inboxText = unreadMessages.map(m => `User: ${m.content}`).join('\n');

  // ПРОГРАММНЫЙ ФИЛЬТР
  const pureUserText = unreadMessages.map(m => m.content).join(' ');
  const hasCyrillic = /[А-Яа-яЁё]/.test(pureUserText);

  // Проверяем, присылал ли пользователь голосовое сообщение в этой серии
  const userSentVoice = pureUserText.includes('[VOICE]');

  const now = new Date();
  const timeString = now.toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });
  const dayOfWeek = now.toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', weekday: 'long' });

  let decision;

  // Распределяем задачи между диспетчерами
  // Запускаем основной диспетчер и детектор поиска ПАРАЛЛЕЛЬНО
  const [mainDecision, searchDecision] = await Promise.all([
    hasCyrillic
      ? evaluateRussianInbox(inboxText, user.persona)
      : evaluateGermanInbox(inboxText, user.persona, timeString, dayOfWeek),
    detectSearchIntent(inboxText)
  ]);

  // Если по смыслу нужен глубокий поиск — перехватываем управление
  if (searchDecision.needsSearch && searchDecision.searchQuery) {
    console.log(`[Dispatcher] Сработал смысловой поиск: "${searchDecision.searchQuery}" (${searchDecision.reason})`);
    return {
      action: 'deep_search',
      searchQuery: searchDecision.searchQuery,
      delayMinutes: 0,
      useVoice: false,
      reason: searchDecision.reason
    };
  }

  decision = mainDecision;
  ;

  // --- ЖЕСТКОЕ ПРАВИЛО 90% ---
  // Если юзер прислал голосовое, мы математически с вероятностью 90% заставляем бота ответить голосом.
  // При этом мы не ломаем логику (если бот решил delay/ignore, мы его не будим).
  if (userSentVoice && decision.action === 'reply_now') {
    if (Math.random() < 0.90) {
      decision.useVoice = true;
      console.log(`[Dispatcher] Пользователь прислал аудио. Активирован голосовой ответ (90% шанс).`);
    } else {
      console.log(`[Dispatcher] Пользователь прислал аудио, но сработали 10% шанса на текстовый ответ.`);
    }
  }

  return decision;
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
- Обычная болтовня, рассказ о себе, вопросы о текущем времени ("Вчера катался на лыжах", "Хочу купить новые ботинки, но пока думаю").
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

  return JSON.parse(completion.choices[0]?.message?.content || '{"needsSearch": false, "searchQuery": null}');
}
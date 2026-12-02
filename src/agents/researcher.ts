import OpenAI from 'openai';
import prisma from '../database';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const SERPER_API_KEY = process.env.SERPER_API_KEY!;

export interface ResearchResult {
    reportHtml: string;
    contextSummary: string;
    images: string[];
}

// Универсальный запрос к Serper.dev
async function querySerper(endpoint: 'search' | 'shopping' | 'images', q: string, num: number = 6) {
    try {
        const res = await fetch(`https://google.serper.dev/${endpoint}`, {
            method: 'POST',
            headers: {
                'X-API-KEY': SERPER_API_KEY,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                q,
                gl: 'de',
                hl: 'de',
                num
            })
        });

        if (!res.ok) {
            console.error(`[Serper] Ошибка ${endpoint} (${res.status}):`, await res.text());
            return null;
        }
        return await res.json();
    } catch (err) {
        console.error(`[Serper] Сбой сети (${endpoint}):`, err);
        return null;
    }
}

export async function runDeepSearch(userQuery: string, userId: bigint): Promise<ResearchResult> {

    const user = await prisma.user.findUnique({ where: { id: userId } });
    const userContext = user
        ? `ДАННЫЕ О ПОЛЬЗОВАТЕЛЕ (используй для персонализации, если это уместно):
- Имя: ${user.realName || 'не указано'}
- Интересы: ${user.interests.length > 0 ? user.interests.join(', ') : 'не указаны'}
- О пользователе (город, параметры, работа, техника и т.д.): ${user.about || 'нет данных'}`
        : '';
    // 1. ПЛАНИРОВЩИК ЗАПРОСОВ (быстрая модель)
    const planPrompt = `Ты планировщик глубокого поиска по Германии (Бавария).
Запрос пользователя: "${userQuery}"

${userContext}

Определи тип запроса:
- "shopping": если пользователь ищет товар, цены, где купить, ски-пассы, аренду, сравнение моделей.
- "topic": если это информационный запрос, новости, места, маршруты, разбор темы.

Сгенерируй оптимальные поисковые запросы на НЕМЕЦКОМ языке (для максимальной точности в Германии):
1. "webQuery": основной глубокий запрос (обзоры, цены, официальные сайты, idealo/geizhals).
2. "shoppingQuery": короткое название товара для Google Shopping (или null, если это не покупка).
3. "kleinanzeigenQuery": запрос для вторички в формате "site:kleinanzeigen.de <название товара>" (или null, если вторичка не имеет смысла).
4. "imageQuery": запрос для поиска 2-3 качественных фото по теме.

Верни СТРОГО JSON:
{
  "type": "shopping" | "topic",
  "webQuery": "string",
  "shoppingQuery": "string | null",
  "kleinanzeigenQuery": "string | null",
  "imageQuery": "string"
}`;

    const planCompletion = await openai.chat.completions.create({
        model: 'gpt-6-luna',
        messages: [{ role: 'system', content: planPrompt }],
        response_format: { type: 'json_object' }
    });

    const plan = JSON.parse(planCompletion.choices[0]?.message?.content || '{}');
    console.log('[Researcher] План поиска:', plan);

    // 2. ПАРАЛЛЕЛЬНЫЙ СБОР ДАННЫХ
    const [webData, shoppingData, kaData, imageData] = await Promise.all([
        plan.webQuery ? querySerper('search', plan.webQuery, 8) : null,
        plan.shoppingQuery ? querySerper('shopping', plan.shoppingQuery, 10) : null,
        plan.kleinanzeigenQuery ? querySerper('search', plan.kleinanzeigenQuery, 6) : null,
        plan.imageQuery ? querySerper('images', plan.imageQuery, 6) : null
    ]);

    // Чистим данные перед отправкой в LLM, чтобы не тратить лишние токены
    const cleanWeb = (webData?.organic || []).map((item: any) => ({
        title: item.title,
        link: item.link,
        snippet: item.snippet
    }));

    const cleanShopping = (shoppingData?.shopping || []).map((item: any) => ({
        title: item.title,
        source: item.source,
        price: item.price,
        delivery: item.delivery || 'доставка не указана',
        rating: item.rating,
        link: item.link
    }));

    const cleanKleinanzeigen = (kaData?.organic || []).map((item: any) => ({
        title: item.title,
        link: item.link,
        snippet: item.snippet
    }));

    const candidateImages: string[] = (imageData?.images || [])
        .map((img: any) => img.imageUrl)
        .filter((url: string) => typeof url === 'string' && /^https?:\/\/.+\.(jpg|jpeg|png|webp)(\?.*)?$/i.test(url))
        .slice(0, 5);

    // 3. ГЛУБОКИЙ АНАЛИЗ И СБОРКА ОТЧЕТА (старшая модель)
    const analysisPrompt = `Ты — экспертный аналитик и ассистент по покупкам и поиску в Германии (Бавария).
Пользователь спросил: "${userQuery}"

${userContext}

Вот собранные данные из интернета:
--- WEB SEARCH ---
${JSON.stringify(cleanWeb)}

--- GOOGLE SHOPPING (Магазины Германии) ---
${JSON.stringify(cleanShopping)}

--- KLEINANZEIGEN (Вторичка) ---
${JSON.stringify(cleanKleinanzeigen)}

--- ДОСТУПНЫЕ КАРТИНКИ ---
${JSON.stringify(candidateImages)}

ТВОЯ ЗАДАЧА:
Проведи глубокий анализ и напиши подробный, но структурированный ответ на НЕМЕЦКОМ языке в формате Telegram HTML (разрешены ТОЛЬКО теги: <b>, <i>, <a href="URL">текст</a>).

Если это ПОКУПКА / ЦЕНЫ:
1. 🏆 <b>Лучший вариант</b>: выбери самый выгодный магазин с учётом цены + доставки (Versand). Обязательно дай кликабельную ссылку.
2. 🛒 <b>Сравнение магазинов</b>: 2-4 альтернативы с ценами и условиями доставки.
3. 📦 <b>Kleinanzeigen (б/у)</b>: укажи реальный диапазон цен на вторичке и 2-3 конкретных объявления со ссылками (если нашлись).
4. 🧠 <b>Вердикт</b>: стоит ли брать новый или выгоднее ловить б/у, на что обратить внимание.

Если это ИНФОРМАЦИОННАЯ ТЕМА (новости, курорты, ски-пассы, техника):
1. Дай чёткую суть, актуальные цифры/цены/даты.
2. Разбей по логическим блокам с эмодзи.
3. Прикрепи 2-3 самые полезные первоисточника в виде <a href="...">ссылок</a>.

ОГРАНИЧЕНИЯ:
- Длина текста reportHtml не более 3500 символов (чтобы влезло в одно сообщение Telegram).
- Не выдумывай ссылки и цены — используй только то, что есть в данных выше.
- В поле "selectedImages" выбери до 3 лучших URL из списка ДОСТУПНЫЕ КАРТИНКИ (или пустой массив, если нет подходящих).

Верни СТРОГО JSON:
{
  "reportHtml": "Готовый текст с Telegram HTML",
  "contextSummary": "Очень краткая выжимка (2-3 предложения, без HTML): что искали, какой лучший вариант/цена и главный вывод. Это пойдёт в память собеседника.",
  "selectedImages": ["url1", "url2"]
}`;

    const analysisCompletion = await openai.chat.completions.create({
        model: 'gpt-6.2-sol',
        messages: [{ role: 'system', content: analysisPrompt }],
        response_format: { type: 'json_object' }
    });

    const finalData = JSON.parse(analysisCompletion.choices[0]?.message?.content || '{}');

    return {
        reportHtml: finalData.reportHtml || 'Не удалось собрать достаточно данных по этому запросу.',
        contextSummary: finalData.contextSummary || `Проведён поиск по запросу: ${userQuery}`,
        images: Array.isArray(finalData.selectedImages) ? finalData.selectedImages.slice(0, 3) : []
    };
}
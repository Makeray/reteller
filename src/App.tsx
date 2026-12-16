import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import {
  BookOpen,
  Upload,
  FileText,
  Sparkles,
  Play,
  Square,
  RefreshCw,
  Download,
  CheckCircle2,
  AlertCircle,
  Loader2,
  ChevronDown,
  ChevronUp,
  Eye,
  X,
  BookMarked,
  SlidersHorizontal,
  ListOrdered,
  FileCode2,
  Layers,
  Clock,
  Wand2
} from 'lucide-react';

// ============================================================================
// ЗАГРУЗЧИК JSZIP И НАТИВНЫЙ FALLBACK ДЛЯ РАСПАКОВКИ ZIP/EPUB БЕЗ ВНЕШНИХ ЗАВИСИМОСТЕЙ
// ============================================================================

interface ZipFileEntry {
  dir: boolean;
  async: (type: 'string' | 'arraybuffer') => Promise<any>;
}

interface ZipArchive {
  files: Record<string, ZipFileEntry>;
  file: (path: string) => ZipFileEntry | null;
}

interface JSZipWriterInstance {
  file: (path: string, data: string | Uint8Array, options?: { compression?: 'STORE' | 'DEFLATE' }) => void;
  generateAsync: (options: { type: 'blob'; mimeType?: string }) => Promise<Blob>;
}

declare global {
  interface Window {
    JSZip?: {
      new (): JSZipWriterInstance;
      loadAsync: (data: ArrayBuffer) => Promise<ZipArchive>;
    };
  }
}

/**
 * Таблица CRC32 для нативного сборщика EPUB/ZIP-архивов
 */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Нативный сборщик валидного EPUB (ZIP без сжатия, строго соблюдающий спецификацию OCF:
 * первым файлом идёт несжатый mimetype без extra-полей)
 */
function buildEpubZipNatively(entries: { path: string; content: string }[]): Blob {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path);
    const dataBytes = encoder.encode(entry.content);
    const crc = computeCrc32(dataBytes);
    const size = dataBytes.length;

    // Local File Header (30 bytes + name)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // General purpose bit flag (UTF-8 filenames)
    lv.setUint16(8, 0, true); // Compression method: 0 (STORE — обязательно для mimetype)
    lv.setUint16(10, 0, true); // File last mod time
    lv.setUint16(12, 0x0021, true); // File last mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true); // Compressed size
    lv.setUint32(22, size, true); // Uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    // Central Directory Header (46 bytes + name)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed to extract
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // STORE
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x0021, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // Extra length
    cv.setUint16(32, 0, true); // Comment length
    cv.setUint16(34, 0, true); // Disk number start
    cv.setUint16(36, 0, true); // Internal file attributes
    cv.setUint32(38, 0, true); // External file attributes
    cv.setUint32(42, offset, true); // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, dataBytes);
    centralParts.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const part of centralParts) {
    centralDirSize += part.length;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralDirSize, true);
  ev.setUint32(16, centralDirOffset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], {
    type: 'application/epub+zip'
  });
}

/**
 * Нативный парсер ZIP-архивов на базе Web DecompressionStream ('deflate-raw'),
 * срабатывает как резервный механизм, если загрузка JSZip с CDN недоступна.
 */
async function parseZipNatively(buffer: ArrayBuffer): Promise<ZipArchive> {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const files: Record<string, ZipFileEntry> = {};

  // Поиск End of Central Directory (EOCD)
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Повреждённый ZIP/EPUB архив: не найдена центральная директория.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const utf8Decoder = new TextDecoder('utf-8');

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cdOffset + 46 > bytes.length || view.getUint32(cdOffset, true) !== 0x02014b50) {
      break;
    }
    const compressionMethod = view.getUint16(cdOffset + 10, true);
    const compressedSize = view.getUint32(cdOffset + 20, true);
    const fileNameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);

    const fileNameBytes = bytes.slice(cdOffset + 46, cdOffset + 46 + fileNameLen);
    const name = utf8Decoder.decode(fileNameBytes);
    const isDir = name.endsWith('/');

    const extractData = async (): Promise<ArrayBuffer> => {
      if (isDir) return new ArrayBuffer(0);
      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const compressedSlice = bytes.slice(dataStart, dataStart + compressedSize);

      if (compressionMethod === 0) {
        return compressedSlice.buffer;
      }
      if (compressionMethod === 8 && typeof DecompressionStream !== 'undefined') {
        const ds = new DecompressionStream('deflate-raw');
        const writer = ds.writable.getWriter();
        writer.write(compressedSlice);
        writer.close();
        return await new Response(ds.readable).arrayBuffer();
      }
      throw new Error(`Неподдерживаемый метод сжатия ZIP (${compressionMethod}) для файла ${name}`);
    };

    files[name] = {
      dir: isDir,
      async: async (type: 'string' | 'arraybuffer') => {
        const ab = await extractData();
        return type === 'string' ? new TextDecoder('utf-8').decode(ab) : ab;
      }
    };

    cdOffset += 46 + fileNameLen + extraLen + commentLen;
  }

  return {
    files,
    file: (path: string) => files[path] || null
  };
}

/**
 * Загружает JSZip через CDN при первом обращении с безопасным откатом на нативный ZIP-парсер.
 */
async function loadZipArchive(buffer: ArrayBuffer): Promise<ZipArchive> {
  if (typeof window !== 'undefined' && !window.JSZip) {
    try {
      await new Promise<void>((resolve, reject) => {
        const existing = document.querySelector('script[data-jszip-cdn]');
        if (existing) {
          existing.addEventListener('load', () => resolve());
          existing.addEventListener('error', () => reject());
          return;
        }
        const script = document.createElement('script');
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
        script.async = true;
        script.setAttribute('data-jszip-cdn', 'true');
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('CDN load failed'));
        document.head.appendChild(script);
      });
    } catch {
      // Переходим на нативный парсер
    }
  }

  if (typeof window !== 'undefined' && window.JSZip) {
    return window.JSZip.loadAsync(buffer);
  }
  return parseZipNatively(buffer);
}

/**
 * Генерация текста через встроенный в среду Canvas Gemini API (`gemini-3-flash-preview`)
 * с экспоненциальным откатом (exponential backoff) и имитацией плавного появления текста в UI.
 */
async function* streamGeminiContent(params: {
  systemInstruction: string;
  userPrompt: string;
  temperature?: number;
  signal?: AbortSignal;
}): AsyncGenerator<string, void, unknown> {
  const { systemInstruction, userPrompt, temperature = 0.45, signal } = params;
  const apiKey = (localStorage.getItem('ai_api_key') || '').trim();
  if (!apiKey) throw new Error('Вставь API ключ в поле сверху. Подойдёт Gemini, OpenAI, Anthropic или OpenRouter — провайдер определится по ключу.');

  // Provider is detected from the key format; each user brings their own key.
  let url: string, headers: Record<string,string>, body: any, extract: (j:any)=>string;
  if (apiKey.startsWith('AIza')) {
    url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
    headers = { 'Content-Type': 'application/json' };
    body = { systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: { temperature } };
    extract = j => j?.candidates?.[0]?.content?.parts?.map((x:any)=>x.text||'').join('') || '';
  } else if (apiKey.startsWith('sk-ant-')) {
    url = 'https://api.anthropic.com/v1/messages';
    headers = { 'Content-Type':'application/json', 'x-api-key': apiKey,
      'anthropic-version':'2023-06-01', 'anthropic-dangerous-direct-browser-access':'true' };
    body = { model:'claude-sonnet-4-5', max_tokens: 8192, temperature,
      system: systemInstruction, messages:[{role:'user',content:userPrompt}] };
    extract = j => j?.content?.map((x:any)=>x.text||'').join('') || '';
  } else {
    const isOpenRouter = apiKey.startsWith('sk-or-');
    url = isOpenRouter ? 'https://openrouter.ai/api/v1/chat/completions'
                       : 'https://api.openai.com/v1/chat/completions';
    headers = { 'Content-Type':'application/json', 'Authorization': `Bearer ${apiKey}` };
    body = { model: isOpenRouter ? 'google/gemini-2.5-flash' : 'gpt-4o-mini', temperature,
      messages:[{role:'system',content:systemInstruction},{role:'user',content:userPrompt}] };
    extract = j => j?.choices?.[0]?.message?.content || '';
  }

  let response: Response | null = null;
  let lastError: Error | null = null;
  const maxRetries = 4;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const res = await fetch(url, { method:'POST', headers, signal, body: JSON.stringify(body) });
      if (res.ok) { response = res; break; }
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`Временная перегрузка сервиса (${res.status})`);
      } else {
        let errorDetails = `HTTP ${res.status}`;
        try { const e = await res.json(); errorDetails = e?.error?.message || errorDetails; } catch {}
        throw new Error(`Ошибка генерации: ${errorDetails}`);
      }
    } catch (err: unknown) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      if (err instanceof Error && err.message.startsWith('Ошибка генерации:')) throw err;
      lastError = err instanceof Error ? err : new Error('Сетевая ошибка при обращении к API');
    }
    if (attempt < maxRetries) {
      const delayMs = Math.pow(2, attempt) * 1000;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted','AbortError')); }, { once:true });
      });
    }
  }
  if (!response) throw lastError || new Error('Не удалось получить ответ от модели.');
  const fullText = extract(await response.json());
  if (!fullText.trim()) throw new Error('Модель вернула пустой ответ для данного фрагмента.');
  const chunks = fullText.match(/(\S+\s*)/g) || [fullText];
  const batchSize = 6;
  for (let i = 0; i < chunks.length; i += batchSize) {
    if (signal?.aborted) break;
    yield chunks.slice(i, i + batchSize).join('');
    await new Promise(r => setTimeout(r, 16));
  }
}

// ============================================================================
// ТИПЫ ДАННЫХ
// ============================================================================

interface RawChapter {
  id: string;
  title: string;
  text: string;
}

interface ParsedBook {
  title: string;
  author?: string;
  fileName: string;
  format: 'EPUB' | 'FB2' | 'TXT' | 'ZIP' | 'DEMO';
  chapters: RawChapter[];
}

interface ProcessingUnit {
  unitId: string;
  index: number;
  displayTitle: string;
  sourceChapterTitles: string[];
  text: string;
  isMerged: boolean;
  isSplitPart: boolean;
}

type UnitStatus = 'pending' | 'generating' | 'done' | 'error' | 'stopped';

interface GeneratedUnitResult {
  unitId: string;
  index: number;
  displayTitle: string;
  html: string;
  status: UnitStatus;
  error?: string;
}

type DetailLevel = 'maximum' | 'balanced';

// ============================================================================
// КОНСТАНТЫ И СИСТЕМНЫЕ ПРОМПТЫ
// ============================================================================

const STYLE_REFERENCE_EXAMPLE = `<h1>«Месть Тёмного Бога» — Подробный пересказ</h1>

<h2>ГЛАВА 26. В «Петухе» строят планы</h2>
<p><em>(Здесь начинается история ареста Серегила — важный контекст для главы 28)</em></p>
<p><strong>Алек</strong> и <strong>Микам</strong> возвращаются в Уотермид после долгого пути, когда к ним прилетает магический шар-посланец от Теро: «Немедленно идите в „Петух“». Это тревожный знак.</p>
<p>В «Петухе» их ждёт Теро без Нисандера. Он сообщает: <strong>Серегила арестовали</strong>. Пока они были в Уотермиде, кто-то успел передать наместнику Бариену поддельное письмо с подписью Серегила — якобы доказательство государственной измены. Серегил помещён в <strong>Красную башню</strong> — главную тюрьму Римини.</p>
<p>Алек сразу спрашивает прямо: «Его будут пытать?» Теро, не подумав, отвечает: «Это вероятно, если его обвиняют в измене». Микам рявкает на него, видя, как побледнел Алек. Теро объясняет и другое неприятное: Красная башня защищена магическими заклинаниями помимо обычных замков — и именно он с Нисандером ставили эту защиту. Так что обычным способом Серегила не вытащить.</p>

<h2>ГЛАВА 28. Полуночный допрос</h2>
<p><em>Это самая важная глава для понимания всей истории с заговором.</em></p>
<p>В <strong>зале судебных заседаний</strong> — длинном, холодном, с рядами статуй цариц вдоль стен — сидит Идрилейн в короне и с обнажённым мечом на коленях. Рядом стоят наместник Бариен и командующая гвардией Фория. На маленьком столике — открытый железный ящик Албена.</p>
<p>Показания Албена (подтверждены Иманеусом как правдивые):</p>
<ul>
  <li>К нему приходил один и тот же неизвестный аристократ — говорил не как житель Римини — и заказывал поддельные документы.</li>
  <li>Письма Серегила он получил от барыг (скупщиков краденого).</li>
</ul>

<h2>Итог: что произошло в главах</h2>
<h3>Заговор раскрыт:</h3>
<ul>
  <li>Аптекарь Албен и мастерица Гемелла делали поддельные письма по заказу. Заказчиком был Теукрос, племянник Бариена.</li>
</ul>
<h3>Что осталось нераскрытым:</h3>
<ul>
  <li>Кого леранцы хотели посадить на трон вместо Идрилейн — часть писем сгорела.</li>
</ul>`;

function buildChapterSystemPrompt(detailLevel: DetailLevel): string {
  const depthInstruction =
    detailLevel === 'maximum'
      ? 'Пересказывай МАКСИМАЛЬНО подробно: описывай каждую сцену, все ключевые реплики и диалоги, внутреннюю мотивацию героев, детали обстановки, улики, планы и сюжетные повороты. Оптимальный объём пересказа одной главы — 35–55% от объёма оригинала.'
      : 'Пересказывай подробно и структурно: передавай все сцены, действия героев, важные диалоги и повороты сюжета без потери смысловых деталей. Оптимальный объём пересказа — 25–35% от объёма оригинала.';

  return `Ты — элитный литературный редактор и мастер подробных художественных пересказов на русском языке.
Твоя задача — создать максимально подробный, живой, увлекательный и точный пересказ переданного фрагмента книги.

КРИТИЧЕСКИ ВАЖНЫЕ ПРАВИЛА (НАРУШЕНИЕ НЕДОПУСТИМО):
1. ЯЗЫК: Пиши строго на грамотном, выразительном русском языке в настоящем времени (например: «Алек входит...», «Она обнаруживает...»).
2. ЗАПРЕТ НА СХЛОПЫВАНИЕ: КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНО сокращать сюжет, пропускать второстепенные сцены, объединять разные эпизоды в одно предложение или переходить к сухой краткой сводке ближе к концу текста. Каждая сцена от первого до последнего абзаца переданного текста должна быть раскрыта с одинаково высокой степенью детализации.
3. ${depthInstruction}
4. НЕ ПИШИ ОБЩИЙ ИТОГ КНИГИ: Не добавляй в конце главы разделы «Итог» или «Выводы» — итоги будут сгенерированы отдельным шагом после всех глав.
5. НЕ ПИШИ ГЛАВНЫЙ ЗАГОЛОВОК <h1>: Главный заголовок книги уже выведен выше, начинай сразу с заголовка главы <h2>.
6. ФОРМАТ ВЫВОДА: Возвращай ТОЛЬКО чистый HTML-фрагмент.
   - ЗАПРЕЩЕНО оборачивать ответ в \`\`\`html или \`\`\`.
   - ЗАПРЕЩЕНО использовать теги <!DOCTYPE>, <html>, <head>, <body>, <style>, <script>.
   - Разрешённые теги: <h2>, <p>, <em>, <strong>, <ul>, <li>, <blockquote>.
7. ПРАВИЛА ВЁРСТКИ:
   - Заголовок каждой главы оформляй тегом <h2> (если передано несколько объединённых коротких глав, оформи КАЖДУЮ со своим отдельным <h2> и подробным пересказом!).
   - Сразу после <h2> при необходимости добавь короткую вводку курсивом: <p><em>(краткая поясняющая вводка о месте/времени или роли главы)</em></p>.
   - Выделяй тегом <strong> имена персонажей при первом/важном появлении в сцене, ключевые локации, артефакты, документы и переломные сюжетные события.
   - Используй маркированные списки <ul><li>...</li></ul> для перечислений улик, показаний, пунктов плана героев, правил или нескольких важных фактов подряд.

ЭТАЛОННЫЙ ПРИМЕР СТИЛЯ И HTML-РАЗМЕТКИ (строго ориентируйся на эту подачу, ритм и теги):
${STYLE_REFERENCE_EXAMPLE}`;
}

const SUMMARY_SYSTEM_PROMPT = `Ты — элитный литературный аналитик и редактор. На основе предоставленного подробного поглавного пересказа книги составь исчерпывающий, чётко структурированный финальный раздел итогов на русском языке.

ПРАВИЛА ФОРМАТА:
1. Выводи ТОЛЬКО чистый HTML-фрагмент (без \`\`\`html, без <html>, <body>, <head>).
2. Начни строго с заголовка:
   <h2>Итог: что произошло в книге</h2>
3. Разбей итоги на 2–4 логических тематических подзаголовка <h3> (например: <h3>Ключевые события и развязка сюжета:</h3>, <h3>Раскрытые тайны и судьбы героев:</h3>, <h3>Что осталось нераскрытым / задел на продолжение:</h3> — адаптируй под содержание конкретной книги).
4. Под каждым <h3> используй содержательные маркированные списки <ul><li>...</li></ul> с выделением ключевых имён и событий тегом <strong>.
5. Пиши конкретно, опираясь строго на факты из пересказа, без общих клише вроде «книга учит нас добру».`;

const STORAGE_KEY = 'book_summary_generator_state_v1';

interface PersistedSessionState {
  book: ParsedBook | null;
  startChapter: number;
  endChapter: number;
  detailLevel: DetailLevel;
  unitResults: GeneratedUnitResult[];
  summaryHtml: string;
  summaryStatus: 'idle' | 'generating' | 'done' | 'error';
  progressLabel: string;
}

function loadSavedSession(): PersistedSessionState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedSessionState;
    if (!parsed || typeof parsed !== 'object') return null;
    // Если прервалось во время генерации, переводим статус в stopped
    const cleanedUnits = Array.isArray(parsed.unitResults)
      ? parsed.unitResults.map((u) =>
          u.status === 'generating' ? { ...u, status: 'stopped' as UnitStatus } : u
        )
      : [];
    const cleanedSummaryStatus =
      parsed.summaryStatus === 'generating' ? 'idle' : parsed.summaryStatus || 'idle';

    return {
      ...parsed,
      unitResults: cleanedUnits,
      summaryStatus: cleanedSummaryStatus
    };
  } catch {
    return null;
  }
}

// ============================================================================
// ДЕМО-КНИГА ДЛЯ МГНОВЕННОГО ТЕСТИРОВАНИЯ
// ============================================================================

const DEMO_BOOK: ParsedBook = {
  title: 'Дело о серебряном хронометре',
  author: 'Аркадий Ветров',
  fileName: 'Delo_o_serebryanom_hronometre.fb2',
  format: 'DEMO',
  chapters: [
    {
      id: 'demo-1',
      title: 'Глава 1. Ночной визит на Васильевский остров',
      text: `Дождь хлестал по булыжной мостовой Седьмой линии уже третий час, превращая водосточные трубы в ревущие водопады. Следователь сыскного отделения Павел Корсаков стоял у высокого стрельчатого окна доходного дома купца Рябушинского и разглядывал свинцовый блеск Невы. На дубовом столе позади него лежало тело старого часового мастера Генриха Фогеля.

«Дверь была заперта изнутри на тяжелый латунный засов, ваше высокоблагородие, — докладывал околоточный надзиратель Свиридов, то и дело вытирая мокрые усы клетчатым платком. — Окна на третьем этаже, карниз узкий, обледенелый. Ни один акробат не пройдёт. А мастер сидит в кресле, словно уснул, только в руке зажат вот этот серебряный футляр без механизма».

Корсаков присел на корточки возле кресла и достал из саквояжа увеличительное стекло с черепаховой оправой. На правом манжете крахмальной сорочки Фогеля виднелось крошечное бурое пятнышко, похожее на каплю сургуча, но при ближайшем рассмотрении оказавшееся застывшим воском с примесью синего пигмента. В комнате остро пахло горьким миндалём и озоном, будто незадолго до смерти здесь работала лейденская банка или искровая катушка.

«Вы сказали, футляр пуст, Свиридов? — тихо переспросил Корсаков, осторожно разжимая окоченевшие пальцы покойного. — Взгляните на внутреннюю крышку. Здесь выгравирован герб Императорского географического общества и три цифры: 14-09-88. Это не простой карманный хронометр. Три месяца назад из Пулковской обсерватории пропал морской хронометр работы самого Бреге, предназначенный для арктической экспедиции барона Толля. И за ним охотились люди из тайной канцелярии германского атташе».

В этот момент в прихожей раздались торопливые шаги, и в кабинет ворвалась племянница мастера, Анна Фогель, бледная как полотно. В руках она сжимала мокрый зонт и телеграмму из Кронштадта. Она сообщила, что ровно в половине одиннадцатого вечера дяде звонил по новому телефонному аппарату некий господин, представившийся поверенным графа Игнатьева, и требовал немедленно передать «ключ от северного меридиана» в обмен на вексель в десять тысяч рублей. Фогель отказался, заявив, что прибор уже передан на хранение в сейф парохода «Святой Николай», отходящего на рассвете в Гельсингфорс.`
    },
    {
      id: 'demo-2',
      title: 'Глава 2. Тайник в мастерской и ложный след',
      text: `Обыск в часовой мастерской на первом этаже занял почти всю ночь. Сотни маятников отбивали в полумраке нестройный, тревожный ритм, от которого у Свиридова начинала болеть голова. Корсаков методично проверял каждый ящик верстака, постукивая костяшкой пальца по дну. В третьем снизу ящике, под россыпью балансирных колёс и рубиновых камней, звук оказался глухим.

Поддев двойное дно тонким стальным скальпелем, следователь извлёк плотный конверт из вощёной бумаги, перевязанный шёлковой бечёвкой. Внутри оказались две вещи: расписка на бланке Русско-Азиатского банка, подписанная вице-директором фон Мекком, и тонкая латунная пластина с перфорацией, напоминающая деталь музыкальной шкатулки или шифровального аппарата.

«Вот оно что, — пробормотал Корсаков, поднося пластину к керосиновой лампе. — Никакого хронометра на пароходе „Святой Николай“ нет. Старик Фогель блефовал по телефону, чтобы выиграть время и отвести удар от племянницы. Настоящая ценность — вот эта перфорированная матрица. Она задаёт координаты ледовых проходов в Карском море, разведанных прошлой осенью».

Но оставался главный вопрос: как убийца проник в запертую изнутри комнату на третьем этаже и почему Фогель умер без единой раны? Корсаков снова поднялся в кабинет и осмотрел вентиляционную решётку под самым потолком, замаскированную под лепной карниз. Пыль на нижнем крае решётки была свежей полосой смазана, а на медном ободке остался след тонкой стальной проволоки. Убийца не входил в комнату — он спустил через вентиляционную шахту с чердака стеклянную ампулу с синильной кислотой на тонкой струне и разбил её дистанционно, после чего вытянул осколки обратно, оставив лишь едва уловимый запах миндаля.

Утром на чердаке дома полицейские действительно нашли моток рояльной проволоки и обрывок синего сургуча, точно такого же, след которого Корсаков заметил на манжете мастера. Но рядом с чердачным окном лежала ещё одна улика: оброненный серебряный портсигар с монограммой «В. М.» — инициалами того самого вице-директора банка фон Мекка.`
    },
    {
      id: 'demo-3',
      title: 'Глава 3. Развязка на Финляндском вокзале',
      text: `До отхода утреннего курьерского поезда на Выборг и Гельсингфорс оставалось семнадцать минут. Густые клубы белого пара окутывали перрон Финляндского вокзала, смешиваясь с утренним туманом. Корсаков, переодетый в штатское пальто с поднятым воротником, быстро шёл вдоль вагонов первого класса, вглядываясь в лица пассажиров.

У третьего вагона он заметил высокого господина в бобровой шубе, который нервно сверял время по золотым часам и отдавал распоряжения носильщику с двумя кожаными саквояжами. Это был барон Карл фон Мекк. Рядом с ним стоял человек в котелке и круглых дымчатых очках — секретарь германского консульства Ланге.

«Господин фон Мекк, боюсь, ваше путешествие откладывается, — спокойно произнёс Корсаков, преграждая им путь на подножку вагона. По его знаку из-за колонн вышли четверо переодетых агентов сыскного отделения. — Вы забыли свой портсигар на чердаке дома купца Рябушинского. И, полагаю, вам будет трудно объяснить, откуда на вашем банковском бланке подпись покойного Генриха Фогеля».

Фон Мекк побледнел, но попытался сохранить самообладание: «Это чудовищная провокация, милостивый государь! Я ничего не знаю ни о каком часовом мастере! Мой портсигар украли вчера вечером в Английском клубе!».

«А вот господин Ланге, ваш спутник, наверняка расскажет нам, зачем он покупал три дня назад в аптекарском магазине на Невском проспекте цианистый калий и рояльную проволоку, — парировал Корсаков, указывая на правую руку секретаря консульства, забинтованную свежим марлевым бинтом. — При разбитии ампулы в вентиляционной шахте осколок всё-таки задел вашу ладонь через перчатку, не так ли, герр Ланге?».

Немец дёрнулся, пытаясь сунуть руку в карман шубы за браунингом, но агенты мгновенно скрутили обоих заговорщиков. В саквояже фон Мекка при обыске в жандармском отделении вокзала обнаружили пропавший хронометр Бреге, но без главной шифровальной матрицы, которую Корсаков за час до этого лично передал под расписку представителю Морского министерства. Арктическая экспедиция была спасена, а тайная агентурная сеть в столице оказалась обезглавлена.`
    }
  ]
};

// ============================================================================
// УТИЛИТЫ ОЧИСТКИ И ПАРСИНГА КНИГ (EPUB, FB2, TXT, ZIP)
// ============================================================================

function normalizeText(raw: string): string {
  return raw
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[\/\\:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();
  return cleaned || 'Книга';
}

function getBaseName(fileName: string): string {
  return fileName
    .replace(/\.fb2\.zip$/i, '')
    .replace(/\.(epub|fb2|zip|txt)$/i, '')
    .trim();
}

/**
 * Разбиение сплошного текста (TXT или неструктурированного документа) на главы по регулярным выражениям,
 * с фоллбеком на логические фрагменты по абзацам.
 */
function splitPlainTextIntoChapters(fullText: string, defaultBookTitle: string): RawChapter[] {
  const cleaned = normalizeText(fullText);
  if (!cleaned) return [];

  const lines = cleaned.split('\n');
  // Регулярные выражения для распознавания заголовков глав
  const headingRegex =
    /^(?:(?:ГЛАВА|Глава|ЧАСТЬ|Часть|КНИГА|Книга|ТОМ|Том|РАЗДЕЛ|Раздел|АКТ|Акты?|СЦЕНА|Сцена|ПЕСНЬ|Песнь)\s+(?:[IVXLCDM]+|\d+|[А-ЯЁа-яё\-]+)(?:[.:—–\-\s].*)?|(?:ПРОЛОГ|Пролог|ЭПИЛОГ|Эпилог|ВВЕДЕНИЕ|Введение|ПРЕДИСЛОВИЕ|Предисловие|ЗАКЛЮЧЕНИЕ|Заключение|ИНТЕРЛЮДИЯ|Интерлюдия)(?:[.:—–\-\s].*)?|(?:[IVXLCDM]{1,7}|\d{1,3})\.?\s*)$/;

  const chapters: RawChapter[] = [];
  let currentTitle = '';
  let currentBuffer: string[] = [];

  const pushChapter = () => {
    const body = normalizeText(currentBuffer.join('\n'));
    if (body.length > 80) {
      chapters.push({
        id: `ch-${chapters.length + 1}`,
        title: currentTitle || `Глава ${chapters.length + 1}`,
        text: body
      });
    }
    currentBuffer = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (
      trimmed.length > 0 &&
      trimmed.length <= 110 &&
      headingRegex.test(trimmed) &&
      !trimmed.endsWith(',') &&
      !trimmed.endsWith(';')
    ) {
      if (currentBuffer.length > 0) {
        pushChapter();
      }
      currentTitle = trimmed;
    } else {
      currentBuffer.push(lines[i]);
    }
  }
  if (currentBuffer.length > 0) {
    pushChapter();
  }

  // Если найдено хотя бы 2 осмысленные главы — возвращаем их
  if (chapters.length >= 2) {
    return chapters;
  }

  // Фоллбек: разбиваем текст на логические фрагменты (~15 000 символов) по границам абзацев
  const paragraphs = cleaned.split(/\n\s*\n/);
  const fallbackChapters: RawChapter[] = [];
  let chunkParas: string[] = [];
  let chunkLen = 0;
  const TARGET_FRAGMENT_SIZE = 15000;

  for (const para of paragraphs) {
    const p = para.trim();
    if (!p) continue;
    if (chunkLen + p.length > TARGET_FRAGMENT_SIZE && chunkParas.length > 0) {
      fallbackChapters.push({
        id: `frag-${fallbackChapters.length + 1}`,
        title:
          fallbackChapters.length === 0 && chapters.length === 1
            ? `${chapters[0].title} (Фрагмент 1)`
            : `Фрагмент ${fallbackChapters.length + 1}`,
        text: chunkParas.join('\n\n')
      });
      chunkParas = [];
      chunkLen = 0;
    }
    chunkParas.push(p);
    chunkLen += p.length + 2;
  }

  if (chunkParas.length > 0) {
    fallbackChapters.push({
      id: `frag-${fallbackChapters.length + 1}`,
      title:
        fallbackChapters.length === 0
          ? chapters[0]?.title || defaultBookTitle || 'Текст книги'
          : `Фрагмент ${fallbackChapters.length + 1}`,
      text: chunkParas.join('\n\n')
    });
  }

  return fallbackChapters;
}

/**
 * Парсинг TXT с автоопределением UTF-8 / windows-1251
 */
function parseTxtBuffer(buffer: ArrayBuffer, fileName: string): ParsedBook {
  let decodedText = '';
  try {
    const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
    decodedText = utf8Decoder.decode(buffer);
  } catch {
    const win1251Decoder = new TextDecoder('windows-1251');
    decodedText = win1251Decoder.decode(buffer);
  }

  const baseTitle = getBaseName(fileName);
  const chapters = splitPlainTextIntoChapters(decodedText, baseTitle);

  return {
    title: baseTitle || 'Текстовая книга',
    fileName,
    format: 'TXT',
    chapters
  };
}

/**
 * Извлечение текста из XML-элемента FB2 с сохранением абзацев
 */
function extractFb2SectionText(sectionEl: Element, skipNestedSections: boolean): string {
  const blocks: string[] = [];

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const txt = node.textContent?.trim();
      if (txt) blocks.push(txt);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const el = node as Element;
    const tag = el.localName.toLowerCase();

    if (tag === 'title' || tag === 'binary' || tag === 'image') return;
    if (skipNestedSections && tag === 'section') return;

    if (
      tag === 'p' ||
      tag === 'v' ||
      tag === 'subtitle' ||
      tag === 'text-author' ||
      tag === 'date'
    ) {
      const text = normalizeText(el.textContent || '');
      if (text) blocks.push(text);
      return;
    }

    if (tag === 'epigraph' || tag === 'poem' || tag === 'stanza' || tag === 'cite') {
      const inner: string[] = [];
      el.childNodes.forEach((child) => {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const t = normalizeText((child as Element).textContent || '');
          if (t) inner.push(t);
        }
      });
      if (inner.length > 0) {
        blocks.push(inner.join('\n'));
      }
      return;
    }

    el.childNodes.forEach(walk);
  };

  sectionEl.childNodes.forEach(walk);
  return normalizeText(blocks.join('\n\n'));
}

function getFb2TitleText(el: Element | null): string {
  if (!el) return '';
  const paragraphs = Array.from(el.getElementsByTagNameNS('*', 'p'));
  if (paragraphs.length > 0) {
    return normalizeText(
      paragraphs
        .map((p) => p.textContent?.trim() || '')
        .filter(Boolean)
        .join('. ')
    );
  }
  return normalizeText(el.textContent || '');
}

/**
 * Парсинг FB2 (XML)
 */
function parseFb2Buffer(buffer: ArrayBuffer, fileName: string): ParsedBook {
  // Определяем кодировку из XML-заголовка, если указана windows-1251
  const asciiProbe = new TextDecoder('ascii').decode(buffer.slice(0, 250));
  const encodingMatch = asciiProbe.match(/encoding=["']([^"']+)["']/i);
  const declaredEncoding = encodingMatch ? encodingMatch[1].toLowerCase() : 'utf-8';

  let xmlString = '';
  try {
    if (declaredEncoding.includes('1251')) {
      xmlString = new TextDecoder('windows-1251').decode(buffer);
    } else {
      xmlString = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    }
  } catch {
    xmlString = new TextDecoder('windows-1251').decode(buffer);
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlString, 'application/xml');

  // Метаданные книги
  const bookTitleEl = doc.getElementsByTagNameNS('*', 'book-title')[0];
  const parsedTitle = normalizeText(bookTitleEl?.textContent || '') || getBaseName(fileName);

  const authorEl = doc.getElementsByTagNameNS('*', 'author')[0];
  let author = '';
  if (authorEl) {
    const first = authorEl.getElementsByTagNameNS('*', 'first-name')[0]?.textContent?.trim() || '';
    const middle = authorEl.getElementsByTagNameNS('*', 'middle-name')[0]?.textContent?.trim() || '';
    const last = authorEl.getElementsByTagNameNS('*', 'last-name')[0]?.textContent?.trim() || '';
    author = [first, middle, last].filter(Boolean).join(' ');
  }

  // Основной body (игнорируем notes и comments)
  const bodies = Array.from(doc.getElementsByTagNameNS('*', 'body')).filter((b) => {
    const nameAttr = (b.getAttribute('name') || '').toLowerCase();
    return nameAttr !== 'notes' && nameAttr !== 'comments';
  });

  const chapters: RawChapter[] = [];

  const collectSections = (parent: Element, prefixTitle = '') => {
    const directSections = Array.from(parent.children).filter(
      (child) => child.localName.toLowerCase() === 'section'
    );

    if (directSections.length === 0) {
      const text = extractFb2SectionText(parent, false);
      if (text.length > 60) {
        chapters.push({
          id: `fb2-${chapters.length + 1}`,
          title: prefixTitle || `Глава ${chapters.length + 1}`,
          text
        });
      }
      return;
    }

    for (const sec of directSections) {
      const titleEl = Array.from(sec.children).find(
        (c) => c.localName.toLowerCase() === 'title'
      ) as Element | undefined;
      const secTitle = getFb2TitleText(titleEl || null);
      const combinedTitle =
        prefixTitle && secTitle
          ? `${prefixTitle} — ${secTitle}`
          : secTitle || prefixTitle || `Глава ${chapters.length + 1}`;

      const nestedSections = Array.from(sec.children).filter(
        (c) => c.localName.toLowerCase() === 'section'
      );

      if (nestedSections.length > 0) {
        // Если у родительской секции есть свой вводный текст до вложенных секций — сохраним его
        const ownIntroText = extractFb2SectionText(sec, true);
        if (ownIntroText.length > 120) {
          chapters.push({
            id: `fb2-${chapters.length + 1}`,
            title: combinedTitle,
            text: ownIntroText
          });
        }
        collectSections(sec, secTitle || prefixTitle);
      } else {
        const text = extractFb2SectionText(sec, false);
        if (text.length > 50) {
          chapters.push({
            id: `fb2-${chapters.length + 1}`,
            title: combinedTitle,
            text
          });
        }
      }
    }
  };

  for (const body of bodies) {
    collectSections(body);
  }

  // Фоллбек: если секций не оказалось, собираем все <p> из основного body
  if (chapters.length === 0 && bodies.length > 0) {
    const allParagraphs = bodies.flatMap((b) =>
      Array.from(b.getElementsByTagNameNS('*', 'p'))
        .map((p) => normalizeText(p.textContent || ''))
        .filter(Boolean)
    );
    const fallbackChapters = splitPlainTextIntoChapters(allParagraphs.join('\n\n'), parsedTitle);
    chapters.push(...fallbackChapters);
  }

  return {
    title: parsedTitle,
    author: author || undefined,
    fileName,
    format: 'FB2',
    chapters
  };
}

/**
 * Нормализация относительных путей внутри ZIP/EPUB
 */
function resolveZipPath(baseDir: string, relativeHref: string): string {
  const cleanHref = relativeHref.split('#')[0].split('?')[0];
  let decodedHref = cleanHref;
  try {
    decodedHref = decodeURIComponent(cleanHref);
  } catch {
    decodedHref = cleanHref;
  }

  const stack = baseDir ? baseDir.split('/').filter(Boolean) : [];
  const parts = decodedHref.split('/');

  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

/**
 * Извлечение заголовка и очищенного текста из XHTML/HTML главы EPUB
 */
function extractHtmlChapterContent(
  htmlString: string,
  fallbackTitle: string
): { title: string; text: string } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlString, 'text/html');

  // Удаляем служебные теги
  doc.querySelectorAll('script, style, nav, head, svg').forEach((el) => el.remove());

  // Ищем заголовок главы
  const headingEl = doc.querySelector('h1, h2, h3, .title, .chapter-title, [epub\\:type="title"]');
  let extractedTitle = normalizeText(headingEl?.textContent || '');
  if (!extractedTitle || extractedTitle.length > 140) {
    const docTitle = normalizeText(doc.querySelector('title')?.textContent || '');
    extractedTitle = docTitle && docTitle.length <= 140 ? docTitle : fallbackTitle;
  }

  // Извлекаем абзацы
  const blockNodes = Array.from(doc.querySelectorAll('p, li, blockquote, h1, h2, h3, h4'));
  const paragraphs: string[] = [];

  if (blockNodes.length > 0) {
    for (const node of blockNodes) {
      // Пропускаем дублирование самого заголовка в первом абзаце
      const txt = normalizeText(node.textContent || '');
      if (!txt) continue;
      if (paragraphs.length === 0 && txt === extractedTitle) continue;
      paragraphs.push(txt);
    }
  } else {
    const bodyText = normalizeText(doc.body?.textContent || '');
    if (bodyText) paragraphs.push(bodyText);
  }

  return {
    title: extractedTitle || fallbackTitle,
    text: normalizeText(paragraphs.join('\n\n'))
  };
}

/**
 * Парсинг EPUB через JSZip + DOMParser
 */
async function parseEpubBuffer(buffer: ArrayBuffer, fileName: string): Promise<ParsedBook> {
  const zip = await loadZipArchive(buffer);
  const parser = new DOMParser();

  // Находим файл в архиве без учёта регистра или с URL-декодированием
  const findZipFile = (targetPath: string) => {
    const exact = zip.file(targetPath);
    if (exact) return exact;
    const lowerTarget = targetPath.toLowerCase();
    const matchedKey = Object.keys(zip.files).find((k) => {
      if (zip.files[k].dir) return false;
      if (k.toLowerCase() === lowerTarget) return true;
      try {
        return decodeURIComponent(k).toLowerCase() === lowerTarget;
      } catch {
        return false;
      }
    });
    return matchedKey ? zip.file(matchedKey) : null;
  };

  let bookTitle = getBaseName(fileName);
  let author = '';
  const orderedHtmlPaths: string[] = [];

  try {
    const containerFile = findZipFile('META-INF/container.xml');
    if (containerFile) {
      const containerXml = await containerFile.async('string');
      const containerDoc = parser.parseFromString(containerXml, 'application/xml');
      const rootfileEl = containerDoc.getElementsByTagNameNS('*', 'rootfile')[0];
      const opfPath = rootfileEl?.getAttribute('full-path');

      if (opfPath) {
        const opfFile = findZipFile(opfPath);
        if (opfFile) {
          const opfXml = await opfFile.async('string');
          const opfDoc = parser.parseFromString(opfXml, 'application/xml');
          const opfDir = opfPath.includes('/')
            ? opfPath.slice(0, opfPath.lastIndexOf('/'))
            : '';

          // Метаданные из OPF
          const dcTitle = opfDoc.getElementsByTagNameNS('*', 'title')[0]?.textContent?.trim();
          if (dcTitle) bookTitle = normalizeText(dcTitle);

          const dcCreator = opfDoc.getElementsByTagNameNS('*', 'creator')[0]?.textContent?.trim();
          if (dcCreator) author = normalizeText(dcCreator);

          // Читаем manifest
          const manifestMap = new Map<string, { href: string; mediaType: string }>();
          const items = Array.from(opfDoc.getElementsByTagNameNS('*', 'item'));
          for (const item of items) {
            const id = item.getAttribute('id');
            const href = item.getAttribute('href');
            const mediaType = item.getAttribute('media-type') || '';
            if (id && href) {
              manifestMap.set(id, { href, mediaType });
            }
          }

          // Читаем spine в строгом порядке чтения
          const itemrefs = Array.from(opfDoc.getElementsByTagNameNS('*', 'itemref'));
          for (const ref of itemrefs) {
            const idref = ref.getAttribute('idref');
            if (!idref) continue;
            const entry = manifestMap.get(idref);
            if (!entry) continue;
            if (
              entry.mediaType.includes('html') ||
              /\.(xhtml|html|htm)$/i.test(entry.href)
            ) {
              const resolved = resolveZipPath(opfDir, entry.href);
              if (!orderedHtmlPaths.includes(resolved)) {
                orderedHtmlPaths.push(resolved);
              }
            }
          }
        }
      }
    }
  } catch {
    // Игнорируем ошибку OPF и переходим к фоллбеку ниже
  }

  // Фоллбек, если spine пуст или OPF повреждён: собираем все .xhtml/.html файлы из архива
  if (orderedHtmlPaths.length === 0) {
    const allHtmlKeys = Object.keys(zip.files)
      .filter((k) => !zip.files[k].dir && /\.(xhtml|html|htm)$/i.test(k))
      .filter((k) => !/(nav|toc|cover|titlepage|annotation)/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    orderedHtmlPaths.push(...allHtmlKeys);
  }

  const chapters: RawChapter[] = [];
  for (let i = 0; i < orderedHtmlPaths.length; i++) {
    const path = orderedHtmlPaths[i];
    const fileObj = findZipFile(path);
    if (!fileObj) continue;

    const htmlContent = await fileObj.async('string');
    const { title, text } = extractHtmlChapterContent(htmlContent, `Глава ${chapters.length + 1}`);

    // Отфильтровываем технические страницы (обложки, выходные данные < 120 символов)
    if (text.length >= 120) {
      chapters.push({
        id: `epub-${chapters.length + 1}`,
        title,
        text
      });
    }
  }

  return {
    title: bookTitle,
    author: author || undefined,
    fileName,
    format: 'EPUB',
    chapters
  };
}

/**
 * Единая точка входа для парсинга загруженного файла (включая ZIP / FB2.ZIP)
 */
async function parseUploadedBook(file: File): Promise<ParsedBook> {
  const buffer = await file.arrayBuffer();
  const lowerName = file.name.toLowerCase();

  if (lowerName.endsWith('.epub')) {
    return parseEpubBuffer(buffer, file.name);
  }

  if (lowerName.endsWith('.fb2')) {
    return parseFb2Buffer(buffer, file.name);
  }

  if (lowerName.endsWith('.txt')) {
    return parseTxtBuffer(buffer, file.name);
  }

  if (lowerName.endsWith('.zip')) {
    const zip = await loadZipArchive(buffer);
    const entries = Object.keys(zip.files).filter((k) => !zip.files[k].dir);

    const fb2Entry = entries.find((k) => k.toLowerCase().endsWith('.fb2'));
    if (fb2Entry) {
      const innerBuffer = await zip.files[fb2Entry].async('arraybuffer');
      const book = parseFb2Buffer(innerBuffer, file.name);
      return { ...book, format: 'ZIP' };
    }

    const epubEntry = entries.find((k) => k.toLowerCase().endsWith('.epub'));
    if (epubEntry) {
      const innerBuffer = await zip.files[epubEntry].async('arraybuffer');
      const book = await parseEpubBuffer(innerBuffer, file.name);
      return { ...book, format: 'ZIP' };
    }

    const txtEntry = entries.find((k) => k.toLowerCase().endsWith('.txt'));
    if (txtEntry) {
      const innerBuffer = await zip.files[txtEntry].async('arraybuffer');
      const book = parseTxtBuffer(innerBuffer, file.name);
      return { ...book, format: 'ZIP' };
    }

    throw new Error('Внутри ZIP-архива не найдено файлов формата .fb2, .epub или .txt.');
  }

  throw new Error('Неподдерживаемый формат файла. Загрузите EPUB, FB2, FB2.ZIP (ZIP) или TXT.');
}

// ============================================================================
// ПОДГОТОВКА ЧАНКОВ (ЗАЩИТА ОТ «СХЛОПЫВАНИЯ»)
// ============================================================================

/**
 * Разбивает длинную главу (> 30 000 симв.) по абзацам и объединяет микро-главы (< 4 000 симв., макс 3 шт.)
 */
function buildProcessingUnits(chapters: RawChapter[]): ProcessingUnit[] {
  const MAX_SINGLE_CHAPTER_CHARS = 30000;
  const TARGET_SPLIT_CHARS = 20000;
  const MIN_SHORT_CHAPTER_CHARS = 4000;
  const MAX_MERGED_COMBINED_CHARS = 18000;
  const MAX_MERGED_COUNT = 3;

  // Шаг 1: расщепляем слишком длинные главы на подчасти по границам абзацев
  const normalizedList: {
    displayTitle: string;
    sourceTitles: string[];
    text: string;
    isSplitPart: boolean;
  }[] = [];

  for (const ch of chapters) {
    if (ch.text.length <= MAX_SINGLE_CHAPTER_CHARS) {
      normalizedList.push({
        displayTitle: ch.title,
        sourceTitles: [ch.title],
        text: ch.text,
        isSplitPart: false
      });
    } else {
      const paragraphs = ch.text.split(/\n\s*\n/);
      const parts: string[] = [];
      let currentParas: string[] = [];
      let currentLen = 0;

      for (const p of paragraphs) {
        if (currentLen + p.length > TARGET_SPLIT_CHARS && currentParas.length > 0) {
          parts.push(currentParas.join('\n\n'));
          currentParas = [];
          currentLen = 0;
        }
        currentParas.push(p);
        currentLen += p.length + 2;
      }
      if (currentParas.length > 0) {
        parts.push(currentParas.join('\n\n'));
      }

      parts.forEach((partText, idx) => {
        normalizedList.push({
          displayTitle: `${ch.title} (Часть ${idx + 1} из ${parts.length})`,
          sourceTitles: [ch.title],
          text: partText,
          isSplitPart: true
        });
      });
    }
  }

  // Шаг 2: объединяем подряд идущие микро-главы (< 4 000 символов) по 2–3 штуки
  const units: ProcessingUnit[] = [];
  let i = 0;
  while (i < normalizedList.length) {
    const current = normalizedList[i];
    if (
      !current.isSplitPart &&
      current.text.length < MIN_SHORT_CHAPTER_CHARS &&
      i + 1 < normalizedList.length &&
      !normalizedList[i + 1].isSplitPart &&
      normalizedList[i + 1].text.length < MIN_SHORT_CHAPTER_CHARS
    ) {
      const batch = [current];
      let combinedLength = current.text.length;
      let j = i + 1;

      while (
        j < normalizedList.length &&
        batch.length < MAX_MERGED_COUNT &&
        !normalizedList[j].isSplitPart &&
        normalizedList[j].text.length < MIN_SHORT_CHAPTER_CHARS &&
        combinedLength + normalizedList[j].text.length <= MAX_MERGED_COMBINED_CHARS
      ) {
        batch.push(normalizedList[j]);
        combinedLength += normalizedList[j].text.length;
        j++;
      }

      const firstTitle = batch[0].displayTitle;
      const lastTitle = batch[batch.length - 1].displayTitle;
      const combinedText = batch
        .map((item) => `=== ${item.displayTitle} ===\n${item.text}`)
        .join('\n\n');

      units.push({
        unitId: `unit-${units.length + 1}`,
        index: units.length,
        displayTitle: `${firstTitle} — ${lastTitle}`,
        sourceTitles: batch.map((b) => b.displayTitle),
        sourceChapterTitles: batch.map((b) => b.displayTitle),
        text: combinedText,
        isMerged: true,
        isSplitPart: false
      } as ProcessingUnit);

      i = j;
    } else {
      units.push({
        unitId: `unit-${units.length + 1}`,
        index: units.length,
        displayTitle: current.displayTitle,
        sourceChapterTitles: current.sourceTitles,
        text: current.text,
        isMerged: false,
        isSplitPart: current.isSplitPart
      });
      i++;
    }
  }

  return units;
}

/**
 * Очистка сгенерированного LLM HTML от случайных markdown-обёрток
 */
function cleanGeneratedHtml(raw: string): string {
  return raw
    .replace(/^```html\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

/**
 * Извлекает компактный текстовый конспект (3–5 предложений) из HTML-пересказа для Rolling Context
 */
function extractRollingSnippet(html: string): string {
  const plain = html
    .replace(/<h2[^>]*>.*?<\/h2>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return '';
  const sentences = plain.match(/[^.!?]+[.!?]+/g) || [plain];
  return sentences.slice(0, 4).join(' ').slice(0, 650).trim();
}

// ============================================================================
// ГЕНЕРАТОР АВТОНОМНОГО HTML5-ФАЙЛА ДЛЯ ЭКСПОРТА
// ============================================================================

function buildStandaloneExportHtml(
  book: ParsedBook,
  units: GeneratedUnitResult[],
  summaryHtml: string
): string {
  const readyUnits = units.filter((u) => u.html.trim().length > 0);

  const tocItemsHtml = readyUnits
    .map(
      (u, idx) =>
        `<li><a href="#chapter-${idx + 1}">${escapeHtml(u.displayTitle)}</a></li>`
    )
    .join('\n          ');

  const summaryTocItem = summaryHtml.trim()
    ? `<li><a href="#book-summary" class="toc-summary-link">Итог: что произошло в книге</a></li>`
    : '';

  const chaptersHtml = readyUnits
    .map(
      (u, idx) => `
      <section id="chapter-${idx + 1}" class="chapter-block">
        ${u.html}
      </section>`
    )
    .join('\n      <hr class="chapter-divider" />\n');

  const summarySectionHtml = summaryHtml.trim()
    ? `
      <hr class="chapter-divider" />
      <section id="book-summary" class="summary-block">
        ${summaryHtml}
      </section>`
    : '';

  const authorBadge = book.author
    ? `<p class="book-author">Автор оригинала: <strong>${escapeHtml(book.author)}</strong></p>`
    : '';

  return `<!DOCTYPE html>
<html lang="ru" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>«${escapeHtml(book.title)}» — Подробный пересказ</title>
  <style>
    :root {
      --bg-page: #faf8f5;
      --bg-card: #ffffff;
      --bg-toc: #f3efe9;
      --text-main: #1f2421;
      --text-muted: #5c635e;
      --accent: #8c4a27;
      --accent-hover: #6d371b;
      --border: #e5dfd5;
      --strong-color: #111613;
      --summary-bg: #f6f2eb;
    }
    [data-theme="dark"] {
      --bg-page: #141517;
      --bg-card: #1c1e21;
      --bg-toc: #24272b;
      --text-main: #e4e2dd;
      --text-muted: #9ea3ab;
      --accent: #e09165;
      --accent-hover: #f0ab84;
      --border: #2f3339;
      --strong-color: #ffffff;
      --summary-bg: #22252a;
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      padding: 0;
      background-color: var(--bg-page);
      color: var(--text-main);
      font-family: Georgia, 'Times New Roman', serif;
      font-size: 18px;
      line-height: 1.75;
      transition: background-color 0.25s ease, color 0.25s ease;
    }
    .top-bar {
      position: sticky;
      top: 0;
      z-index: 50;
      background: var(--bg-card);
      border-bottom: 1px solid var(--border);
      padding: 12px 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 14px;
    }
    .top-bar-title {
      font-weight: 600;
      color: var(--text-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 65%;
    }
    .theme-btn {
      background: var(--bg-toc);
      color: var(--text-main);
      border: 1px solid var(--border);
      padding: 6px 14px;
      border-radius: 999px;
      cursor: pointer;
      font-size: 13px;
      font-weight: 500;
      transition: all 0.2s;
    }
    .theme-btn:hover {
      border-color: var(--accent);
      color: var(--accent);
    }
    .container {
      max-width: 780px;
      margin: 36px auto 80px;
      background: var(--bg-card);
      padding: 48px 56px;
      border-radius: 16px;
      border: 1px solid var(--border);
      box-shadow: 0 10px 30px rgba(0,0,0,0.04);
    }
    h1 {
      font-size: 2rem;
      line-height: 1.25;
      margin: 0 0 12px;
      color: var(--strong-color);
      letter-spacing: -0.01em;
    }
    .book-author {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 15px;
      color: var(--text-muted);
      margin: 0 0 28px;
    }
    .toc-box {
      background: var(--bg-toc);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 22px 28px;
      margin-bottom: 40px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    }
    .toc-title {
      font-size: 14px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--text-muted);
      margin: 0 0 12px;
      font-weight: 700;
    }
    .toc-list {
      margin: 0;
      padding-left: 20px;
      font-size: 15px;
      line-height: 1.6;
    }
    .toc-list li { margin-bottom: 6px; }
    .toc-list a {
      color: var(--accent);
      text-decoration: none;
    }
    .toc-list a:hover {
      color: var(--accent-hover);
      text-decoration: underline;
    }
    .toc-summary-link { font-weight: 700; }
    h2 {
      font-size: 1.45rem;
      line-height: 1.3;
      margin: 36px 0 14px;
      color: var(--accent);
    }
    .chapter-block h2:first-child { margin-top: 0; }
    h3 {
      font-size: 1.15rem;
      margin: 22px 0 10px;
      color: var(--strong-color);
    }
    p { margin: 0 0 16px; }
    em { color: var(--text-muted); }
    strong { color: var(--strong-color); font-weight: 700; }
    ul {
      margin: 0 0 20px;
      padding-left: 24px;
    }
    li { margin-bottom: 8px; }
    .chapter-divider {
      border: 0;
      border-top: 1px solid var(--border);
      margin: 38px 0;
    }
    .summary-block {
      background: var(--summary-bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 28px 32px;
    }
    .back-to-top {
      position: fixed;
      bottom: 24px;
      right: 24px;
      background: var(--accent);
      color: #fff;
      text-decoration: none;
      width: 44px;
      height: 44px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: sans-serif;
      font-size: 20px;
      box-shadow: 0 4px 14px rgba(0,0,0,0.2);
    }
    @media (max-width: 680px) {
      .container {
        margin: 0;
        border-radius: 0;
        border-left: 0;
        border-right: 0;
        padding: 28px 20px 64px;
      }
      h1 { font-size: 1.6rem; }
      h2 { font-size: 1.25rem; }
      body { font-size: 17px; }
    }
  </style>
</head>
<body id="top">
  <header class="top-bar">
    <div class="top-bar-title">«${escapeHtml(book.title)}» — Подробный пересказ</div>
    <button class="theme-btn" id="themeToggle" type="button">Тёмная тема</button>
  </header>

  <main class="container">
    <h1>«${escapeHtml(book.title)}» — Подробный пересказ</h1>
    ${authorBadge}

    <nav class="toc-box" aria-label="Оглавление">
      <div class="toc-title">Оглавление пересказа</div>
      <ol class="toc-list">
        ${tocItemsHtml}
        ${summaryTocItem}
      </ol>
    </nav>

    <article>
      ${chaptersHtml}
      ${summarySectionHtml}
    </article>
  </main>

  <a href="#top" class="back-to-top" title="Наверх">↑</a>

  <script>
    (function() {
      var btn = document.getElementById('themeToggle');
      var root = document.documentElement;
      btn.addEventListener('click', function() {
        var isDark = root.getAttribute('data-theme') === 'dark';
        root.setAttribute('data-theme', isDark ? 'light' : 'dark');
        btn.textContent = isDark ? 'Тёмная тема' : 'Светлая тема';
      });
    })();
  </script>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Преобразует сгенерированный HTML-фрагмент в строгий, валидный XHTML (XML-совместимый),
 * чтобы любая электронная читалка (Apple Books, PocketBook, Kindle, FBReader) открывала EPUB без ошибок парсера.
 */
function sanitizeFragmentToXhtml(htmlFragment: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${htmlFragment}</div>`, 'text/html');
  const container = doc.body.firstElementChild;
  if (!container) return '';

  const serializer = new XMLSerializer();
  let xhtml = '';
  container.childNodes.forEach((node) => {
    xhtml += serializer.serializeToString(node);
  });

  // Убираем избыточные xmlns из дочерних узлов, добавленные XMLSerializer
  return xhtml.replace(/\s+xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/g, '');
}

/**
 * Генерирует полноценный файл электронной книги EPUB (.epub) из готового пересказа
 */
async function buildStandaloneExportEpub(
  book: ParsedBook,
  units: GeneratedUnitResult[],
  summaryHtml: string
): Promise<Blob> {
  const readyUnits = units.filter((u) => u.html.trim().length > 0);
  const bookTitle = `«${book.title}» — Подробный пересказ`;
  const authorName = book.author || 'ИИ-пересказчик';
  const bookUid = `urn:uuid:book-summary-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const modifiedIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  const stylesheetCss = `body {
  font-family: Georgia, "Times New Roman", serif;
  line-height: 1.65;
  margin: 1em;
  color: #1a1a1a;
}
h1 {
  font-size: 1.6em;
  line-height: 1.25;
  margin-bottom: 0.6em;
  border-bottom: 1px solid #cccccc;
  padding-bottom: 0.4em;
}
h2 {
  font-size: 1.3em;
  line-height: 1.3;
  color: #6d371b;
  margin-top: 0.5em;
  margin-bottom: 0.6em;
}
h3 {
  font-size: 1.1em;
  margin-top: 1em;
  margin-bottom: 0.4em;
}
p {
  margin-top: 0;
  margin-bottom: 0.85em;
  text-indent: 1.2em;
}
p.no-indent, .title-page p {
  text-indent: 0;
}
em {
  font-style: italic;
  color: #4a4a4a;
}
strong {
  font-weight: bold;
}
ul, ol {
  margin-top: 0.4em;
  margin-bottom: 0.9em;
  padding-left: 1.5em;
}
li {
  margin-bottom: 0.35em;
}
.title-page {
  text-align: center;
  margin-top: 18%;
}
.title-page .subtitle {
  font-size: 1.05em;
  color: #555555;
  margin-top: 0.8em;
}`;

  const wrapXhtmlPage = (pageTitle: string, bodyContent: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ru" lang="ru">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(pageTitle)}</title>
  <link rel="stylesheet" type="text/css" href="styles.css" />
</head>
<body>
${bodyContent}
</body>
</html>`;

  // 1. Титульная страница
  const titlePageXhtml = wrapXhtmlPage(
    bookTitle,
    `<div class="title-page">
  <h1>${escapeHtml(bookTitle)}</h1>
  ${book.author ? `<p class="subtitle">По книге автора: <strong>${escapeHtml(book.author)}</strong></p>` : ''}
  <p class="subtitle">Подробный поглавный пересказ</p>
</div>`
  );

  // 2. Страницы каждой главы + финальный итог
  interface EpubChapterDoc {
    id: string;
    href: string;
    title: string;
    xhtml: string;
  }

  const chapterDocs: EpubChapterDoc[] = readyUnits.map((u, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    const href = `chapter-${num}.xhtml`;
    const bodyXhtml = sanitizeFragmentToXhtml(u.html);
    return {
      id: `ch-${num}`,
      href,
      title: u.displayTitle,
      xhtml: wrapXhtmlPage(u.displayTitle, bodyXhtml)
    };
  });

  if (summaryHtml.trim().length > 0) {
    const summaryBodyXhtml = sanitizeFragmentToXhtml(summaryHtml);
    chapterDocs.push({
      id: 'summary',
      href: 'summary.xhtml',
      title: 'Итог: что произошло в книге',
      xhtml: wrapXhtmlPage('Итог: что произошло в книге', summaryBodyXhtml)
    });
  }

  // 3. Навигационный документ EPUB 3 (nav.xhtml)
  const navItemsXml = [
    `<li><a href="title.xhtml">Титульный лист</a></li>`,
    ...chapterDocs.map(
      (c) => `<li><a href="${c.href}">${escapeHtml(c.title)}</a></li>`
    )
  ].join('\n        ');

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ru" lang="ru">
<head>
  <meta charset="UTF-8" />
  <title>Оглавление</title>
  <link rel="stylesheet" type="text/css" href="styles.css" />
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Оглавление</h1>
    <ol>
      ${navItemsXml}
    </ol>
  </nav>
</body>
</html>`;

  // 4. Совместимое оглавление EPUB 2 (toc.ncx) для старых читалок
  const navPointsXml = [
    `<navPoint id="navPoint-0" playOrder="1">
      <navLabel><text>Титульный лист</text></navLabel>
      <content src="title.xhtml" />
    </navPoint>`,
    ...chapterDocs.map(
      (c, idx) => `<navPoint id="navPoint-${idx + 1}" playOrder="${idx + 2}">
      <navLabel><text>${escapeHtml(c.title)}</text></navLabel>
      <content src="${c.href}" />
    </navPoint>`
    )
  ].join('\n    ');

  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeHtml(bookUid)}" />
    <meta name="dtb:depth" content="1" />
    <meta name="dtb:totalPageCount" content="0" />
    <meta name="dtb:maxPageNumber" content="0" />
  </head>
  <docTitle><text>${escapeHtml(bookTitle)}</text></docTitle>
  <navMap>
    ${navPointsXml}
  </navMap>
</ncx>`;

  // 5. Манифест и спайн (OEBPS/content.opf)
  const manifestItems = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />`,
    `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml" />`,
    `<item id="css" href="styles.css" media-type="text/css" />`,
    `<item id="titlepage" href="title.xhtml" media-type="application/xhtml+xml" />`,
    ...chapterDocs.map(
      (c) => `<item id="${c.id}" href="${c.href}" media-type="application/xhtml+xml" />`
    )
  ].join('\n    ');

  const spineItems = [
    `<itemref idref="titlepage" />`,
    `<itemref idref="nav" />`,
    ...chapterDocs.map((c) => `<itemref idref="${c.id}" />`)
  ].join('\n    ');

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="BookId" version="3.0" xml:lang="ru">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="BookId">${escapeHtml(bookUid)}</dc:identifier>
    <dc:title>${escapeHtml(bookTitle)}</dc:title>
    <dc:creator>${escapeHtml(authorName)}</dc:creator>
    <dc:language>ru</dc:language>
    <meta property="dcterms:modified">${modifiedIso}</meta>
  </metadata>
  <manifest>
    ${manifestItems}
  </manifest>
  <spine toc="ncx">
    ${spineItems}
  </spine>
</package>`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml" />
  </rootfiles>
</container>`;

  const epubEntries: { path: string; content: string }[] = [
    { path: 'mimetype', content: 'application/epub+zip' },
    { path: 'META-INF/container.xml', content: containerXml },
    { path: 'OEBPS/content.opf', content: contentOpf },
    { path: 'OEBPS/toc.ncx', content: tocNcx },
    { path: 'OEBPS/nav.xhtml', content: navXhtml },
    { path: 'OEBPS/styles.css', content: stylesheetCss },
    { path: 'OEBPS/title.xhtml', content: titlePageXhtml },
    ...chapterDocs.map((c) => ({ path: `OEBPS/${c.href}`, content: c.xhtml }))
  ];

  // Если доступен JSZip — используем его с обязательным STORE для mimetype, иначе нативный сборщик
  if (typeof window !== 'undefined' && window.JSZip) {
    try {
      const zip = new window.JSZip();
      zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
      for (let i = 1; i < epubEntries.length; i++) {
        zip.file(epubEntries[i].path, epubEntries[i].content, { compression: 'DEFLATE' });
      }
      return await zip.generateAsync({
        type: 'blob',
        mimeType: 'application/epub+zip'
      });
    } catch {
      // Откатываемся на нативный сборщик EPUB
    }
  }

  return buildEpubZipNatively(epubEntries);
}

// ============================================================================
// ГЛАВНЫЙ КОМПОНЕНТ ПРИЛОЖЕНИЯ
// ============================================================================

export default function App() {
  const initialSession = useMemo(() => loadSavedSession(), []);

  // Состояние загруженной книги
  const [book, setBook] = useState<ParsedBook | null>(initialSession?.book ?? null);
  const [isParsing, setIsParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // Параметры генерации
  const [startChapter, setStartChapter] = useState<number>(initialSession?.startChapter ?? 1);
  const [endChapter, setEndChapter] = useState<number>(initialSession?.endChapter ?? 1);
  const [detailLevel, setDetailLevel] = useState<DetailLevel>(
    initialSession?.detailLevel ?? 'maximum'
  );

  // Состояние пайплайна генерации
  const [unitResults, setUnitResults] = useState<GeneratedUnitResult[]>(
    initialSession?.unitResults ?? []
  );
  const [summaryHtml, setSummaryHtml] = useState<string>(initialSession?.summaryHtml ?? '');
  const [summaryStatus, setSummaryStatus] = useState<'idle' | 'generating' | 'done' | 'error'>(
    initialSession?.summaryStatus ?? 'idle'
  );
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [apiKey, setApiKey] = useState(localStorage.getItem('ai_api_key') || '');
  const [showKeyInfo, setShowKeyInfo] = useState(false);
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [progressLabel, setProgressLabel] = useState<string>(
    initialSession?.progressLabel ?? ''
  );
  const [currentUnitIdx, setCurrentUnitIdx] = useState<number>(-1);
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [storageWarning, setStorageWarning] = useState<boolean>(false);

  // Просмотр исходных глав
  const [inspectedChapter, setInspectedChapter] = useState<RawChapter | null>(null);
  const [showChaptersList, setShowChaptersList] = useState<boolean>(false);

  // Рефы для управления остановкой и скроллом
  const abortRef = useRef<boolean>(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewEndRef = useRef<HTMLDivElement | null>(null);

  // Выбранный срез глав и подготовленные чанки
  const selectedRawChapters = useMemo(() => {
    if (!book) return [];
    const safeStart = Math.max(1, Math.min(startChapter, book.chapters.length));
    const safeEnd = Math.max(safeStart, Math.min(endChapter, book.chapters.length));
    return book.chapters.slice(safeStart - 1, safeEnd);
  }, [book, startChapter, endChapter]);

  const plannedUnits = useMemo(() => {
    return buildProcessingUnits(selectedRawChapters);
  }, [selectedRawChapters]);

  const totalChars = useMemo(() => {
    if (!book) return 0;
    return book.chapters.reduce((acc, ch) => acc + ch.text.length, 0);
  }, [book]);

  // Автоскролл при стриминге
  useEffect(() => {
    if (isGenerating && autoScroll && previewEndRef.current) {
      previewEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [unitResults, summaryHtml, isGenerating, autoScroll]);

  // Автосохранение книги и всего сгенерированного пересказа в localStorage
  useEffect(() => {
    try {
      const payload: PersistedSessionState = {
        book,
        startChapter,
        endChapter,
        detailLevel,
        unitResults,
        summaryHtml,
        summaryStatus,
        progressLabel
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
      setStorageWarning(false);
    } catch {
      // Если книга слишком огромная (>5 МБ), сохраняем хотя бы готовый пересказ без текста исходных глав
      try {
        const lightweightBook = book
          ? {
              ...book,
              chapters: book.chapters.map((ch) => ({ ...ch, text: '' }))
            }
          : null;
        const fallbackPayload: PersistedSessionState = {
          book: lightweightBook,
          startChapter,
          endChapter,
          detailLevel,
          unitResults,
          summaryHtml,
          summaryStatus,
          progressLabel
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(fallbackPayload));
        setStorageWarning(true);
      } catch {
        setStorageWarning(true);
      }
    }
  }, [
    book,
    startChapter,
    endChapter,
    detailLevel,
    unitResults,
    summaryHtml,
    summaryStatus,
    progressLabel
  ]);

  // Загрузка новой книги в стейт
  const applyParsedBook = (parsed: ParsedBook) => {
    if (parsed.chapters.length === 0) {
      setParseError('Не удалось извлечь читаемый текст из файла. Проверьте, не зашифрован ли файл.');
      return;
    }
    setBook(parsed);
    setStartChapter(1);
    setEndChapter(parsed.chapters.length);
    setUnitResults([]);
    setSummaryHtml('');
    setSummaryStatus('idle');
    setSummaryError(null);
    setProgressLabel('');
    setCurrentUnitIdx(-1);
    setParseError(null);
  };

  // Обработка загрузки файла
  const handleFileProcess = async (file: File) => {
    if (isGenerating) return;
    setIsParsing(true);
    setParseError(null);
    try {
      const parsed = await parseUploadedBook(file);
      applyParsedBook(parsed);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Ошибка при разборе файла книги.';
      setParseError(msg);
    } finally {
      setIsParsing(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      handleFileProcess(file);
    }
  };

  const handleLoadDemo = () => {
    if (isGenerating) return;
    applyParsedBook(DEMO_BOOK);
  };

  // Генерация одного юнита (главы/части) со стримингом
  const streamSingleUnit = async (
    unit: ProcessingUnit,
    rollingSummaries: string[],
    targetIndex: number
  ): Promise<string> => {
    const contextBlock =
      rollingSummaries.length > 0
        ? `КОНТЕКСТ ПРЕДЫДУЩИХ СОБЫТИЙ КНИГИ «${book?.title || ''}» (для сохранения связности сюжета и имён героев, НЕ пересказывай это заново, а продолжай повествование):\n${rollingSummaries
            .slice(-3)
            .map((s, idx) => `${idx + 1}. ${s}`)
            .join('\n')}\n\n`
        : `Это начало пересказа книги «${book?.title || ''}».\n\n`;

    const mergeHint = unit.isMerged
      ? `ВНИМАНИЕ: В этом фрагменте объединены несколько коротких глав (${unit.sourceChapterTitles.join(', ')}). Обязательно оформи КАЖДУЮ из них отдельным заголовком <h2> и подробно перескажи каждую!\n\n`
      : '';

    const userPrompt = `${contextBlock}${mergeHint}ТЕКУЩИЙ ФРАГМЕНТ ДЛЯ ПОДРОБНОГО ПЕРЕСКАЗА (${unit.displayTitle}):
---
${unit.text}
---

Напиши максимально подробный пересказ этого фрагмента в чистом HTML-формате согласно правилам. Начни сразу с <h2>${unit.displayTitle}</h2>.`;

    setUnitResults((prev) =>
      prev.map((item, idx) =>
        idx === targetIndex
          ? { ...item, status: 'generating', html: '', error: undefined }
          : item
      )
    );

    const controller = new AbortController();
    abortControllerRef.current = controller;

    const responseStream = streamGeminiContent({
      systemInstruction: buildChapterSystemPrompt(detailLevel),
      userPrompt,
      temperature: 0.45,
      signal: controller.signal
    });

    let accumulated = '';
    try {
      for await (const piece of responseStream) {
        if (abortRef.current) {
          break;
        }
        accumulated += piece;
        const cleanedSoFar = cleanGeneratedHtml(accumulated);
        setUnitResults((prev) =>
          prev.map((item, idx) =>
            idx === targetIndex ? { ...item, html: cleanedSoFar } : item
          )
        );
      }
    } catch (err: unknown) {
      if (abortRef.current || (err instanceof Error && err.name === 'AbortError')) {
        // Пользователь прервал запрос
      } else {
        throw err;
      }
    }

    const finalHtml = cleanGeneratedHtml(accumulated);

    if (abortRef.current) {
      setUnitResults((prev) =>
        prev.map((item, idx) =>
          idx === targetIndex ? { ...item, status: 'stopped', html: finalHtml } : item
        )
      );
      return finalHtml;
    }

    setUnitResults((prev) =>
      prev.map((item, idx) =>
        idx === targetIndex ? { ...item, status: 'done', html: finalHtml } : item
      )
    );

    return finalHtml;
  };

  // Отдельный финальный шаг: генерация раздела «Итог: что произошло в книге»
  const generateFinalSummary = async (completedUnits: GeneratedUnitResult[]) => {
    if (abortRef.current) return;
    const validUnits = completedUnits.filter((u) => u.html.trim().length > 0);
    if (validUnits.length === 0) return;

    setSummaryStatus('generating');
    setSummaryError(null);
    setSummaryHtml('');
    setProgressLabel('Формирование финального раздела «Итог: что произошло в книге»...');

    try {
      // Собираем структурированный дайджест всех сгенерированных глав (с ограничением на сверхдлинные книги)
      const digest = validUnits
        .map((u) => {
          const textOnly = u.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          const trimmed =
            validUnits.length > 25 ? textOnly.slice(0, 1400) : textOnly.slice(0, 2600);
          return `[${u.displayTitle}]: ${trimmed}`;
        })
        .join('\n\n');

      const prompt = `Книга: «${book?.title || 'Без названия'}»${
        book?.author ? ` (автор: ${book.author})` : ''
      }.
Ниже приведён поглавный пересказ всех обработанных глав:

${digest}

Составь финальный аналитический раздел <h2>Итог: что произошло в книге</h2> в строгом соответствии с инструкцией.`;

      const controller = new AbortController();
      abortControllerRef.current = controller;

      const stream = streamGeminiContent({
        systemInstruction: SUMMARY_SYSTEM_PROMPT,
        userPrompt: prompt,
        temperature: 0.4,
        signal: controller.signal
      });

      let accumulated = '';
      for await (const piece of stream) {
        if (abortRef.current) break;
        accumulated += piece;
        setSummaryHtml(cleanGeneratedHtml(accumulated));
      }

      if (!abortRef.current) {
        setSummaryStatus('done');
      }
    } catch (err: unknown) {
      if (abortRef.current || (err instanceof Error && err.name === 'AbortError')) {
        return;
      }
      const msg = err instanceof Error ? err.message : 'Ошибка при генерации итогов.';
      setSummaryStatus('error');
      setSummaryError(msg);
    }
  };

  // Запуск полного поглавного пайплайна
  const handleStartGeneration = async () => {
    if (!book || plannedUnits.length === 0 || isGenerating) return;

    abortRef.current = false;
    setIsGenerating(true);
    setSummaryHtml('');
    setSummaryStatus('idle');
    setSummaryError(null);

    const initialResults: GeneratedUnitResult[] = plannedUnits.map((u) => ({
      unitId: u.unitId,
      index: u.index,
      displayTitle: u.displayTitle,
      html: '',
      status: 'pending'
    }));

    setUnitResults(initialResults);

    const rollingContext: string[] = [];
    const latestResults = [...initialResults];

    for (let i = 0; i < plannedUnits.length; i++) {
      if (abortRef.current) {
        setProgressLabel('Генерация остановлена пользователем.');
        break;
      }

      const unit = plannedUnits[i];
      setCurrentUnitIdx(i);
      setProgressLabel(`Обработка главы ${i + 1} из ${plannedUnits.length}: «${unit.displayTitle}»...`);

      try {
        const html = await streamSingleUnit(unit, rollingContext, i);
        latestResults[i] = {
          ...latestResults[i],
          html,
          status: abortRef.current ? 'stopped' : 'done'
        };

        if (!abortRef.current && html) {
          const snippet = extractRollingSnippet(html);
          if (snippet) {
            rollingContext.push(`${unit.displayTitle}: ${snippet}`);
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Ошибка API при генерации главы';
        latestResults[i] = {
          ...latestResults[i],
          status: 'error',
          error: msg
        };
        setUnitResults((prev) =>
          prev.map((item, idx) =>
            idx === i ? { ...item, status: 'error', error: msg } : item
          )
        );
      }
    }

    if (!abortRef.current) {
      await generateFinalSummary(latestResults);
      setProgressLabel('Пересказ всех выбранных глав и общие итоги готовы!');
    }

    setCurrentUnitIdx(-1);
    setIsGenerating(false);
  };

  // Остановка генерации
  const handleStopGeneration = () => {
    abortRef.current = true;
    abortControllerRef.current?.abort();
    setProgressLabel('Остановка генерации...');
  };

  // Перегенерация отдельной главы без потери остальных
  const handleRegenerateUnit = async (targetIndex: number) => {
    if (isGenerating || !plannedUnits[targetIndex]) return;

    abortRef.current = false;
    setIsGenerating(true);
    setCurrentUnitIdx(targetIndex);
    const unit = plannedUnits[targetIndex];
    setProgressLabel(`Перегенерация: «${unit.displayTitle}»...`);

    // Собираем rolling context из предыдущих уже готовых глав
    const priorContext = unitResults
      .slice(0, targetIndex)
      .filter((u) => u.html.trim().length > 0)
      .slice(-3)
      .map((u) => `${u.displayTitle}: ${extractRollingSnippet(u.html)}`);

    try {
      await streamSingleUnit(unit, priorContext, targetIndex);
      setProgressLabel(`Глава «${unit.displayTitle}» успешно перегенерирована.`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Ошибка при перегенерации главы.';
      setUnitResults((prev) =>
        prev.map((item, idx) =>
          idx === targetIndex ? { ...item, status: 'error', error: msg } : item
        )
      );
      setProgressLabel('Не удалось перегенерировать главу.');
    } finally {
      setCurrentUnitIdx(-1);
      setIsGenerating(false);
    }
  };

  // Перегенерация только блока итогов
  const handleRegenerateSummary = async () => {
    if (isGenerating || unitResults.length === 0) return;
    abortRef.current = false;
    setIsGenerating(true);
    await generateFinalSummary(unitResults);
    setProgressLabel('Итоги книги обновлены.');
    setIsGenerating(false);
  };

  // Продолжить генерацию с первой незавершённой главы
  const handleResumeRemaining = async () => {
    if (!book || plannedUnits.length === 0 || isGenerating) return;
    const firstUnfinishedIdx = unitResults.findIndex((u) => u.status !== 'done');
    if (firstUnfinishedIdx === -1) {
      if (summaryStatus !== 'done') {
        setIsGenerating(true);
        await generateFinalSummary(unitResults);
        setProgressLabel('Итоги книги готовы!');
        setIsGenerating(false);
      }
      return;
    }

    abortRef.current = false;
    setIsGenerating(true);
    setSummaryError(null);

    const latestResults = [...unitResults];
    const rollingContext = latestResults
      .slice(0, firstUnfinishedIdx)
      .filter((u) => u.html.trim().length > 0)
      .slice(-3)
      .map((u) => `${u.displayTitle}: ${extractRollingSnippet(u.html)}`);

    for (let i = firstUnfinishedIdx; i < plannedUnits.length; i++) {
      if (abortRef.current) {
        setProgressLabel('Генерация остановлена пользователем.');
        break;
      }
      const unit = plannedUnits[i];
      setCurrentUnitIdx(i);
      setProgressLabel(`Обработка главы ${i + 1} из ${plannedUnits.length}: «${unit.displayTitle}»...`);

      try {
        const html = await streamSingleUnit(unit, rollingContext, i);
        latestResults[i] = {
          ...latestResults[i],
          html,
          status: abortRef.current ? 'stopped' : 'done'
        };
        if (!abortRef.current && html) {
          const snippet = extractRollingSnippet(html);
          if (snippet) rollingContext.push(`${unit.displayTitle}: ${snippet}`);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Ошибка API при генерации главы';
        latestResults[i] = { ...latestResults[i], status: 'error', error: msg };
        setUnitResults((prev) =>
          prev.map((item, idx) =>
            idx === i ? { ...item, status: 'error', error: msg } : item
          )
        );
      }
    }

    if (!abortRef.current) {
      await generateFinalSummary(latestResults);
      setProgressLabel('Пересказ всех выбранных глав и общие итоги готовы!');
    }

    setCurrentUnitIdx(-1);
    setIsGenerating(false);
  };

  // Скачивание автономного HTML5-файла
  const handleDownloadHtml = () => {
    if (!book || unitResults.length === 0) return;
    const fullHtml = buildStandaloneExportHtml(book, unitResults, summaryHtml);
    const blob = new Blob([fullHtml], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    const safeBookTitle = sanitizeFileName(book.title || getBaseName(book.fileName));
    const downloadFileName = `${safeBookTitle} - пересказ.html`;

    const link = document.createElement('a');
    link.href = url;
    link.download = downloadFileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Скачивание результата в формате EPUB
  const handleDownloadEpub = async () => {
    if (!book || unitResults.length === 0) return;
    const epubBlob = await buildStandaloneExportEpub(book, unitResults, summaryHtml);
    const url = URL.createObjectURL(epubBlob);

    const safeBookTitle = sanitizeFileName(book.title || getBaseName(book.fileName));
    const downloadFileName = `${safeBookTitle} - пересказ.epub`;

    const link = document.createElement('a');
    link.href = url;
    link.download = downloadFileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Расчёт процента прогресса
  const completedCount = unitResults.filter((u) => u.status === 'done').length;
  const totalSteps = plannedUnits.length + 1; // +1 за финальный шаг итогов
  const currentDoneSteps =
    completedCount + (summaryStatus === 'done' ? 1 : 0);
  const progressPercent =
    unitResults.length > 0 ? Math.round((currentDoneSteps / totalSteps) * 100) : 0;

  const hasAnyGeneratedContent =
    unitResults.some((u) => u.html.trim().length > 0) || summaryHtml.trim().length > 0;

  return (
    <div className="min-h-screen bg-[#F7F4EF] text-[#1F2421] flex flex-col font-sans selection:bg-[#8C4A27]/20">
      {/* Стили для рендера книжного HTML в предпросмотре */}
      <style>{`
        .book-prose {
          font-family: 'Georgia', 'Times New Roman', serif;
          color: #1F2421;
          line-height: 1.78;
          font-size: 1.08rem;
        }
        .book-prose h1 {
          font-size: 1.85rem;
          line-height: 1.25;
          font-weight: 700;
          color: #141715;
          margin-bottom: 1.5rem;
          padding-bottom: 1rem;
          border-bottom: 2px solid #E5DFD5;
        }
        .book-prose h2 {
          font-size: 1.38rem;
          line-height: 1.32;
          font-weight: 700;
          color: #8C4A27;
          margin-top: 0.25rem;
          margin-bottom: 0.85rem;
        }
        .book-prose h3 {
          font-size: 1.12rem;
          font-weight: 700;
          color: #1F2421;
          margin-top: 1.35rem;
          margin-bottom: 0.6rem;
        }
        .book-prose p {
          margin-bottom: 1rem;
        }
        .book-prose em {
          color: #5C635E;
          font-style: italic;
        }
        .book-prose strong {
          color: #111412;
          font-weight: 700;
        }
        .book-prose ul {
          list-style-type: disc;
          padding-left: 1.5rem;
          margin-bottom: 1.15rem;
        }
        .book-prose li {
          margin-bottom: 0.45rem;
        }
        .book-prose blockquote {
          border-left: 3px solid #8C4A27;
          padding-left: 1rem;
          margin: 1rem 0;
          color: #4A504C;
          font-style: italic;
        }
      `}</style>

      {/* ВЕРХНЯЯ ПАНЕЛЬ РЕДАКТОРА */}
      <header className="sticky top-0 z-30 bg-[#FFFFFF]/95 backdrop-blur-md border-b border-[#E5DFD5] px-4 sm:px-8 py-3.5">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#8C4A27] text-white flex items-center justify-center shadow-sm">
              <BookOpen className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base sm:text-lg font-bold text-[#1A1E1C] tracking-tight leading-tight">
                Генератор подробных пересказов книг
              </h1>
              <p className="text-xs text-[#68706A] hidden sm:block">
                Поглавный анализ EPUB, FB2, ZIP и TXT с защитой от «схлопывания» сюжета
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 relative">
            <input
              type="password"
              value={apiKey}
              placeholder="API ключ"
              onChange={(e) => { setApiKey(e.target.value); localStorage.setItem('ai_api_key', e.target.value.trim()); }}
              className="w-44 sm:w-56 bg-[#FAF8F5] text-[#1A1E1C] border border-[#E5DFD5] rounded-xl px-3.5 py-2 text-sm outline-none focus:border-[#8C4A27]/60"
            />
            <button
              type="button"
              onClick={() => setShowKeyInfo(!showKeyInfo)}
              title="Информация"
              className="w-7 h-7 shrink-0 rounded-full border border-[#E5DFD5] bg-white text-[#8C4A27] text-sm cursor-pointer"
            >i</button>
            {showKeyInfo && (
              <div className="absolute right-0 top-12 z-50 w-80 max-w-[90vw] bg-white border border-[#E5DFD5] rounded-2xl p-4 text-[13px] leading-relaxed text-[#68706A] shadow-xl">
                Подойдёт ключ Gemini, OpenAI, Anthropic или OpenRouter — провайдер определится сам.
                Ключ хранится только в твоём браузере и уходит напрямую провайдеру.
                Бесплатный ключ Gemini: <a href="https://aistudio.google.com/apikey" target="_blank" className="text-[#8C4A27] font-semibold">aistudio.google.com/apikey</a>.
                Карту к нему не привязывай — тогда счёт прийти не может, при лимите просто будет отказ.
              </div>
            )}
            {hasAnyGeneratedContent && (
              <>
                <button
                  type="button"
                  onClick={handleDownloadHtml}
                  className="inline-flex items-center gap-2 px-3.5 sm:px-4 py-2 text-sm font-semibold rounded-xl bg-[#245C43] text-white hover:bg-[#1C4935] shadow-sm transition cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                  <span>Скачать HTML</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadEpub}
                  className="inline-flex items-center gap-2 px-3.5 sm:px-4 py-2 text-sm font-semibold rounded-xl bg-[#8C4A27] text-white hover:bg-[#723B1E] shadow-sm transition cursor-pointer"
                >
                  <BookOpen className="w-4 h-4" />
                  <span>Скачать EPUB</span>
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      {/* ОСНОВНОЙ КОНТЕНТ */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-8 py-6 sm:py-8">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start">
          {/* ЛЕВАЯ КОЛОНКА: ЗАГРУЗКА И НАСТРОЙКИ ПАЙПЛАЙНА */}
          <aside className="lg:col-span-4 space-y-5 lg:sticky lg:top-24">
            {/* ЗОНА ЗАГРУЗКИ ФАЙЛА */}
            <div className="bg-white rounded-2xl border border-[#E5DFD5] p-5 shadow-sm">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-bold uppercase tracking-wider text-[#68706A]">
                  1. Источник книги
                </span>
                <button
                  type="button"
                  onClick={handleLoadDemo}
                  disabled={isGenerating || isParsing}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-[#8C4A27] hover:text-[#6D371B] disabled:opacity-50 cursor-pointer"
                >
                  <Wand2 className="w-3.5 h-3.5" />
                  Загрузить демо-книгу
                </button>
              </div>

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                onClick={() => !isGenerating && fileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-xl p-6 text-center transition cursor-pointer ${
                  isDragging
                    ? 'border-[#8C4A27] bg-[#8C4A27]/5'
                    : 'border-[#D8D0C4] bg-[#FAF8F5] hover:border-[#8C4A27]/70 hover:bg-[#F5F1EA]'
                } ${isGenerating ? 'opacity-60 pointer-events-none' : ''}`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".epub,.fb2,.zip,.txt"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleFileProcess(f);
                    e.target.value = '';
                  }}
                />
                {isParsing ? (
                  <div className="flex flex-col items-center py-2">
                    <Loader2 className="w-8 h-8 text-[#8C4A27] animate-spin mb-2" />
                    <p className="text-sm font-medium text-[#1F2421]">
                      Извлекаем главы из файла...
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="w-11 h-11 rounded-full bg-white border border-[#E5DFD5] mx-auto flex items-center justify-center mb-3 text-[#8C4A27] shadow-xs">
                      <Upload className="w-5 h-5" />
                    </div>
                    <p className="text-sm font-semibold text-[#1F2421] mb-1">
                      Перетащите файл книги сюда
                    </p>
                    <p className="text-xs text-[#68706A] mb-3">
                      или нажмите для выбора на устройстве
                    </p>
                    <div className="flex flex-wrap justify-center gap-1.5">
                      {['EPUB', 'FB2', 'FB2.ZIP', 'ZIP', 'TXT'].map((ext) => (
                        <span
                          key={ext}
                          className="px-2 py-0.5 text-[11px] font-semibold rounded-md bg-white border border-[#E2DBD0] text-[#5C635E]"
                        >
                          .{ext.toLowerCase()}
                        </span>
                      ))}
                    </div>
                  </>
                )}
              </div>

              {parseError && (
                <div className="mt-3 p-3 rounded-xl bg-red-50 border border-red-200 flex items-start gap-2 text-xs text-red-800">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                  <span>{parseError}</span>
                </div>
              )}
            </div>

            {/* КАРТОЧКА РАСПОЗНАННОЙ КНИГИ И ПАРАМЕТРЫ */}
            {book && (
              <div className="bg-white rounded-2xl border border-[#E5DFD5] p-5 shadow-sm space-y-5">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-bold uppercase tracking-wider text-[#68706A]">
                      2. Распознанная книга
                    </span>
                    <span className="px-2 py-0.5 text-[11px] font-bold rounded bg-[#F3EFE9] text-[#8C4A27]">
                      {book.format}
                    </span>
                  </div>

                  <h2 className="text-base font-bold text-[#1A1E1C] leading-snug">
                    «{book.title}»
                  </h2>
                  {book.author && (
                    <p className="text-xs text-[#68706A] mt-0.5">Автор: {book.author}</p>
                  )}

                  <div className="grid grid-cols-3 gap-2 mt-3.5 pt-3.5 border-t border-[#EFEAE2]">
                    <div className="bg-[#FAF8F5] rounded-lg p-2.5 text-center border border-[#ECE6DC]">
                      <div className="flex items-center justify-center gap-1 text-[#68706A] text-[11px] mb-0.5">
                        <Layers className="w-3 h-3" />
                        <span>Глав</span>
                      </div>
                      <div className="text-sm font-bold text-[#1F2421]">
                        {book.chapters.length}
                      </div>
                    </div>
                    <div className="bg-[#FAF8F5] rounded-lg p-2.5 text-center border border-[#ECE6DC]">
                      <div className="flex items-center justify-center gap-1 text-[#68706A] text-[11px] mb-0.5">
                        <FileText className="w-3 h-3" />
                        <span>Объём</span>
                      </div>
                      <div className="text-sm font-bold text-[#1F2421]">
                        {totalChars >= 1000
                          ? `${Math.round(totalChars / 1000)} тыс.`
                          : `${totalChars}`}
                      </div>
                    </div>
                    <div className="bg-[#FAF8F5] rounded-lg p-2.5 text-center border border-[#ECE6DC]">
                      <div className="flex items-center justify-center gap-1 text-[#68706A] text-[11px] mb-0.5">
                        <Clock className="w-3 h-3" />
                        <span>Чтение</span>
                      </div>
                      <div className="text-sm font-bold text-[#1F2421]">
                        ~{Math.max(1, Math.round(totalChars / 1500))} мин
                      </div>
                    </div>
                  </div>

                  {/* Кнопка просмотра распознанных глав */}
                  <button
                    type="button"
                    onClick={() => setShowChaptersList((v) => !v)}
                    className="mt-3 w-full flex items-center justify-between px-3 py-2 text-xs font-medium rounded-lg bg-[#FAF8F5] border border-[#E5DFD5] text-[#4B524D] hover:border-[#8C4A27] transition cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <ListOrdered className="w-3.5 h-3.5 text-[#8C4A27]" />
                      Оглавление и исходный текст ({book.chapters.length})
                    </span>
                    {showChaptersList ? (
                      <ChevronUp className="w-4 h-4" />
                    ) : (
                      <ChevronDown className="w-4 h-4" />
                    )}
                  </button>

                  {showChaptersList && (
                    <div className="mt-2 max-h-48 overflow-y-auto rounded-lg border border-[#E5DFD5] bg-[#FAF8F5] divide-y divide-[#ECE6DC]">
                      {book.chapters.map((ch, idx) => (
                        <div
                          key={ch.id}
                          className="px-3 py-2 flex items-center justify-between gap-2 text-xs hover:bg-white"
                        >
                          <span className="truncate text-[#2D332F]">
                            <strong className="text-[#8C4A27] mr-1.5">{idx + 1}.</strong>
                            {ch.title}
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-[11px] text-[#7D857F]">
                              {(ch.text.length / 1000).toFixed(1)}к
                            </span>
                            <button
                              type="button"
                              onClick={() => setInspectedChapter(ch)}
                              className="p-1 text-[#68706A] hover:text-[#8C4A27] cursor-pointer"
                              title="Посмотреть исходный текст главы"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* НАСТРОЙКИ ДИАПАЗОНА И МОДЕЛИ */}
                <div className="pt-4 border-t border-[#EFEAE2] space-y-4">
                  <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[#68706A]">
                    <SlidersHorizontal className="w-3.5 h-3.5 text-[#8C4A27]" />
                    <span>3. Параметры генерации</span>
                  </div>

                  {/* Диапазон глав */}
                  <div>
                    <label className="block text-xs font-medium text-[#4B524D] mb-1.5">
                      Диапазон глав для пересказа:
                    </label>
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <span className="block text-[11px] text-[#7D857F] mb-1">С главы</span>
                        <input
                          type="number"
                          min={1}
                          max={book.chapters.length}
                          value={startChapter}
                          disabled={isGenerating}
                          onChange={(e) => {
                            const val = Math.max(
                              1,
                              Math.min(Number(e.target.value) || 1, book.chapters.length)
                            );
                            setStartChapter(val);
                            if (val > endChapter) setEndChapter(val);
                          }}
                          className="w-full px-3 py-1.5 text-sm rounded-lg border border-[#D8D0C4] bg-[#FAF8F5] focus:outline-none focus:border-[#8C4A27]"
                        />
                      </div>
                      <div>
                        <span className="block text-[11px] text-[#7D857F] mb-1">По главу</span>
                        <input
                          type="number"
                          min={startChapter}
                          max={book.chapters.length}
                          value={endChapter}
                          disabled={isGenerating}
                          onChange={(e) => {
                            const val = Math.max(
                              startChapter,
                              Math.min(Number(e.target.value) || startChapter, book.chapters.length)
                            );
                            setEndChapter(val);
                          }}
                          className="w-full px-3 py-1.5 text-sm rounded-lg border border-[#D8D0C4] bg-[#FAF8F5] focus:outline-none focus:border-[#8C4A27]"
                        />
                      </div>
                    </div>
                    <p className="text-[11px] text-[#68706A] mt-1.5">
                      Будет обработано запросов по главам: <strong>{plannedUnits.length}</strong>{' '}
                      + 1 финальный итог
                    </p>
                  </div>

                  {/* Детализация */}
                  <div>
                    <label className="block text-xs font-medium text-[#4B524D] mb-1.5">
                      Глубина пересказа:
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isGenerating}
                        onClick={() => setDetailLevel('maximum')}
                        className={`px-3 py-2 text-xs font-semibold rounded-lg border transition cursor-pointer ${
                          detailLevel === 'maximum'
                            ? 'bg-[#8C4A27] text-white border-[#8C4A27]'
                            : 'bg-[#FAF8F5] text-[#4B524D] border-[#D8D0C4] hover:border-[#8C4A27]'
                        }`}
                      >
                        Максимальная
                      </button>
                      <button
                        type="button"
                        disabled={isGenerating}
                        onClick={() => setDetailLevel('balanced')}
                        className={`px-3 py-2 text-xs font-semibold rounded-lg border transition cursor-pointer ${
                          detailLevel === 'balanced'
                            ? 'bg-[#8C4A27] text-white border-[#8C4A27]'
                            : 'bg-[#FAF8F5] text-[#4B524D] border-[#D8D0C4] hover:border-[#8C4A27]'
                        }`}
                      >
                        Сбалансированная
                      </button>
                    </div>
                  </div>

                  {/* Кнопка запуска / остановки */}
                  <div className="pt-2 space-y-2">
                    {!isGenerating ? (
                      <>
                        {unitResults.length > 0 &&
                          unitResults.some((u) => u.status !== 'done') &&
                          plannedUnits.length === unitResults.length && (
                            <button
                              type="button"
                              onClick={handleResumeRemaining}
                              className="w-full py-2.5 px-4 rounded-xl bg-[#245C43] hover:bg-[#1C4935] text-white font-semibold text-sm shadow-sm flex items-center justify-center gap-2 transition cursor-pointer"
                            >
                              <Play className="w-4 h-4" />
                              <span>Продолжить с незавершённой главы</span>
                            </button>
                          )}
                        <button
                          type="button"
                          onClick={handleStartGeneration}
                          className="w-full py-3 px-4 rounded-xl bg-[#8C4A27] hover:bg-[#723B1E] text-white font-semibold text-sm shadow-sm flex items-center justify-center gap-2 transition cursor-pointer"
                        >
                          <Sparkles className="w-4 h-4" />
                          <span>
                            {unitResults.length > 0
                              ? 'Сгенерировать заново с начала'
                              : 'Сгенерировать пересказ'}
                          </span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={handleStopGeneration}
                        className="w-full py-3 px-4 rounded-xl bg-[#B9382C] hover:bg-[#992B21] text-white font-semibold text-sm shadow-sm flex items-center justify-center gap-2 transition cursor-pointer"
                      >
                        <Square className="w-4 h-4 fill-current" />
                        <span>Остановить генерацию</span>
                      </button>
                    )}
                    {storageWarning && (
                      <p className="text-[11px] text-amber-700 leading-snug">
                        Книга очень объёмная: пересказ сохраняется в браузере, но исходник при обновлении вкладки может потребовать повторной загрузки файла.
                      </p>
                    )}
                  </div>
                </div>
              </div>
            )}
          </aside>

          {/* ПРАВАЯ КОЛОНКА: ПРЕДПРОСМОТР В РЕАЛЬНОМ ВРЕМЕНИ И ПРОГРЕСС */}
          <section className="lg:col-span-8 space-y-5">
            {/* ПАНЕЛЬ ПРОГРЕССА */}
            {(isGenerating || unitResults.length > 0) && (
              <div className="bg-white rounded-2xl border border-[#E5DFD5] p-4 sm:p-5 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[#1F2421]">
                    {isGenerating ? (
                      <Loader2 className="w-4 h-4 text-[#8C4A27] animate-spin shrink-0" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4 text-[#245C43] shrink-0" />
                    )}
                    <span>{progressLabel || 'Готово к работе'}</span>
                  </div>
                  <div className="flex items-center gap-3">
                    {isGenerating && (
                      <label className="inline-flex items-center gap-1.5 text-xs text-[#68706A] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={autoScroll}
                          onChange={(e) => setAutoScroll(e.target.checked)}
                          className="accent-[#8C4A27]"
                        />
                        Автопрокрутка
                      </label>
                    )}
                    <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-[#F3EFE9] text-[#8C4A27]">
                      {progressPercent}%
                    </span>
                  </div>
                </div>

                {/* Прогресс-бар */}
                <div className="w-full h-2.5 bg-[#EFEAE2] rounded-full overflow-hidden">
                  <div
                    className="h-full bg-[#8C4A27] transition-all duration-300 rounded-full"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              </div>
            )}

            {/* КНИЖНЫЙ ЛИСТ ПРЕДПРОСМОТРА */}
            {!book ? (
              <div className="bg-white rounded-2xl border border-[#E5DFD5] p-10 sm:p-16 text-center shadow-sm">
                <div className="w-16 h-16 rounded-2xl bg-[#FAF8F5] border border-[#E5DFD5] mx-auto flex items-center justify-center text-[#8C4A27] mb-5">
                  <BookMarked className="w-8 h-8" />
                </div>
                <h2 className="text-xl font-bold text-[#1A1E1C] mb-2">
                  Загрузите книгу для создания подробного пересказа
                </h2>
                <p className="text-sm text-[#68706A] max-w-lg mx-auto leading-relaxed mb-6">
                  Приложение извлечёт структуру глав из <strong>EPUB, FB2, FB2.ZIP или TXT</strong>,
                  разобьёт текст на оптимальные фрагменты и пошагово сгенерирует детальный пересказ
                  без сокращения сюжетных линий, диалогов и развязки.
                </p>
                <div className="flex flex-wrap justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#8C4A27] text-white text-sm font-semibold hover:bg-[#723B1E] transition cursor-pointer"
                  >
                    <Upload className="w-4 h-4" />
                    Выбрать файл книги
                  </button>
                  <button
                    type="button"
                    onClick={handleLoadDemo}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#FAF8F5] border border-[#D8D0C4] text-[#1F2421] text-sm font-semibold hover:border-[#8C4A27] transition cursor-pointer"
                  >
                    <Play className="w-4 h-4 text-[#8C4A27]" />
                    Протестировать на демо-книге
                  </button>
                </div>
              </div>
            ) : unitResults.length === 0 ? (
              <div className="bg-white rounded-2xl border border-[#E5DFD5] p-8 sm:p-12 shadow-sm">
                <div className="max-w-2xl mx-auto text-center">
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#F3EFE9] text-[#8C4A27] text-xs font-semibold mb-4">
                    <FileCode2 className="w-3.5 h-3.5" />
                    Книга готова к обработке
                  </span>
                  <h2 className="text-2xl font-serif font-bold text-[#1A1E1C] mb-2">
                    «{book.title}»
                  </h2>
                  {book.author && (
                    <p className="text-sm text-[#68706A] mb-5">Автор: {book.author}</p>
                  )}
                  <p className="text-sm text-[#5C635E] leading-relaxed mb-6">
                    Выбрано глав: <strong>{selectedRawChapters.length}</strong> (с {startChapter} по{' '}
                    {endChapter}). Система сформировала <strong>{plannedUnits.length}</strong>{' '}
                    {plannedUnits.length === 1
                      ? 'последовательный запрос'
                      : 'последовательных запросов'}{' '}
                    с сохранением контекста между главами. Нажмите{' '}
                    <strong>«Сгенерировать пересказ»</strong> слева.
                  </p>
                  <button
                    type="button"
                    onClick={handleStartGeneration}
                    className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-[#8C4A27] text-white font-semibold text-sm hover:bg-[#723B1E] shadow-sm transition cursor-pointer"
                  >
                    <Sparkles className="w-4 h-4" />
                    Начать поглавную генерацию
                  </button>
                </div>
              </div>
            ) : (
              /* ОТРЕНДЕРЕННЫЙ ДОКУМЕНТ ПЕРЕСКАЗА */
              <div className="bg-white rounded-2xl border border-[#E5DFD5] px-6 py-8 sm:px-12 sm:py-12 shadow-sm">
                <div className="book-prose max-w-3xl mx-auto">
                  <h1>«{book.title}» — Подробный пересказ</h1>

                  {/* Интерактивное оглавление внутри предпросмотра */}
                  {unitResults.filter((u) => u.html.trim().length > 0).length > 1 && (
                    <nav className="not-prose bg-[#FAF8F5] border border-[#E5DFD5] rounded-xl p-4 sm:p-5 mb-8">
                      <div className="text-xs font-bold uppercase tracking-wider text-[#68706A] mb-2.5">
                        Быстрая навигация по пересказу
                      </div>
                      <ol className="list-decimal list-inside space-y-1 text-sm">
                        {unitResults.map((u, idx) =>
                          u.html.trim().length > 0 ? (
                            <li key={u.unitId}>
                              <a
                                href={`#preview-unit-${idx}`}
                                className="text-[#8C4A27] hover:underline font-medium"
                              >
                                {u.displayTitle}
                              </a>
                            </li>
                          ) : null
                        )}
                        {summaryHtml.trim().length > 0 && (
                          <li>
                            <a
                              href="#preview-summary"
                              className="text-[#245C43] hover:underline font-bold"
                            >
                              Итог: что произошло в книге
                            </a>
                          </li>
                        )}
                      </ol>
                    </nav>
                  )}

                  {/* Блоки поглавного пересказа */}
                  <div className="space-y-8">
                    {unitResults.map((unit, idx) => (
                      <div
                        key={unit.unitId}
                        id={`preview-unit-${idx}`}
                        className="group relative pt-2 pb-6 border-b border-[#EFEAE2] last:border-b-0"
                      >
                        {/* Панель управления конкретной главой */}
                        <div className="not-prose flex flex-wrap items-center justify-between gap-2 mb-3">
                          <div className="flex items-center gap-2">
                            {unit.status === 'pending' && (
                              <span className="inline-flex items-center gap-1.5 text-xs px-2.5 py-0.5 rounded-full bg-[#F3EFE9] text-[#68706A]">
                                В очереди: {unit.displayTitle}
                              </span>
                            )}
                            {unit.status === 'generating' && (
                              <span className="inline-flex items-center gap-1.5 text-xs px-2.5 py-0.5 rounded-full bg-[#8C4A27]/10 text-[#8C4A27] font-semibold">
                                <Loader2 className="w-3 h-3 animate-spin" />
                                Пишется пересказ...
                              </span>
                            )}
                            {unit.status === 'done' && (
                              <span className="inline-flex items-center gap-1 text-[11px] text-[#245C43] font-medium">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                Готово
                              </span>
                            )}
                            {unit.status === 'stopped' && (
                              <span className="inline-flex items-center gap-1 text-[11px] text-amber-700 font-medium">
                                Прервано
                              </span>
                            )}
                            {unit.status === 'error' && (
                              <span className="inline-flex items-center gap-1 text-xs text-red-700 font-medium">
                                <AlertCircle className="w-3.5 h-3.5" />
                                Ошибка генерации
                              </span>
                            )}
                          </div>

                          {!isGenerating && unit.status !== 'pending' && (
                            <button
                              type="button"
                              onClick={() => handleRegenerateUnit(idx)}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg border border-[#E2DBD0] bg-[#FAF8F5] text-[#4B524D] hover:border-[#8C4A27] hover:text-[#8C4A27] transition cursor-pointer"
                              title="Перегенерировать эту главу заново"
                            >
                              <RefreshCw className="w-3 h-3" />
                              <span>Перегенерировать главу</span>
                            </button>
                          )}
                        </div>

                        {/* Ошибка главы */}
                        {unit.status === 'error' && (
                          <div className="not-prose p-4 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-center justify-between gap-3">
                            <span>{unit.error || 'Не удалось сгенерировать главу.'}</span>
                            <button
                              type="button"
                              onClick={() => handleRegenerateUnit(idx)}
                              disabled={isGenerating}
                              className="px-3 py-1.5 rounded-lg bg-red-700 text-white font-semibold hover:bg-red-800 shrink-0 cursor-pointer"
                            >
                              Повторить
                            </button>
                          </div>
                        )}

                        {/* HTML-контент главы */}
                        {unit.html ? (
                          <div dangerouslySetInnerHTML={{ __html: unit.html }} />
                        ) : (
                          unit.status === 'generating' && (
                            <div className="not-prose space-y-2.5 py-3 animate-pulse">
                              <div className="h-6 bg-[#EFEAE2] rounded w-2/3" />
                              <div className="h-4 bg-[#F5F1EA] rounded w-full" />
                              <div className="h-4 bg-[#F5F1EA] rounded w-5/6" />
                            </div>
                          )
                        )}
                      </div>
                    ))}
                  </div>

                  {/* ФИНАЛЬНЫЙ РАЗДЕЛ «ИТОГ: ЧТО ПРОИЗОШЛО В КНИГЕ» */}
                  {(summaryStatus !== 'idle' || summaryHtml) && (
                    <div
                      id="preview-summary"
                      className="mt-10 bg-[#FAF7F2] border border-[#E2DBD0] rounded-2xl p-6 sm:p-8"
                    >
                      <div className="not-prose flex items-center justify-between gap-2 mb-4">
                        <span className="text-xs font-bold uppercase tracking-wider text-[#8C4A27]">
                          Финальный аналитический раздел
                        </span>
                        {!isGenerating && (
                          <button
                            type="button"
                            onClick={handleRegenerateSummary}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg border border-[#DCD4C8] bg-white text-[#4B524D] hover:border-[#8C4A27] hover:text-[#8C4A27] transition cursor-pointer"
                          >
                            <RefreshCw className="w-3 h-3" />
                            <span>Перегенерировать итоги</span>
                          </button>
                        )}
                      </div>

                      {summaryStatus === 'generating' && !summaryHtml && (
                        <div className="not-prose flex items-center gap-2.5 text-sm text-[#68706A] py-4">
                          <Loader2 className="w-4 h-4 animate-spin text-[#8C4A27]" />
                          <span>Синтезируем ключевые события и развязку книги...</span>
                        </div>
                      )}

                      {summaryStatus === 'error' && (
                        <div className="not-prose p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800">
                          {summaryError || 'Ошибка при генерации раздела итогов.'}
                        </div>
                      )}

                      {summaryHtml && (
                        <div dangerouslySetInnerHTML={{ __html: summaryHtml }} />
                      )}
                    </div>
                  )}

                  {/* Нижняя кнопка скачивания готового HTML и EPUB */}
                  {!isGenerating && hasAnyGeneratedContent && (
                    <div className="not-prose mt-10 pt-6 border-t border-[#E5DFD5] flex flex-col sm:flex-row items-center justify-between gap-4">
                      <div className="text-xs text-[#68706A]">
                        Файлы экспорта:{' '}
                        <strong className="text-[#1F2421]">
                          {sanitizeFileName(book.title)} - пересказ (.html / .epub)
                        </strong>
                      </div>
                      <div className="w-full sm:w-auto flex flex-col sm:flex-row items-center gap-2.5">
                        <button
                          type="button"
                          onClick={handleDownloadHtml}
                          className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#245C43] hover:bg-[#1C4935] text-white font-semibold text-sm shadow-sm transition cursor-pointer"
                        >
                          <Download className="w-4 h-4" />
                          <span>Скачать HTML</span>
                        </button>
                        <button
                          type="button"
                          onClick={handleDownloadEpub}
                          className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#8C4A27] hover:bg-[#723B1E] text-white font-semibold text-sm shadow-sm transition cursor-pointer"
                        >
                          <BookOpen className="w-4 h-4" />
                          <span>Скачать EPUB</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <div ref={previewEndRef} />
                </div>
              </div>
            )}
          </section>
        </div>
      </main>

      {/* МОДАЛЬНОЕ ОКНО ПРОСМОТРА ИСХОДНОГО ТЕКСТА ГЛАВЫ */}
      {inspectedChapter && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setInspectedChapter(null)}
        >
          <div
            className="bg-white rounded-2xl border border-[#E5DFD5] max-w-2xl w-full max-h-[82vh] flex flex-col shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-4 border-b border-[#EFEAE2] flex items-center justify-between gap-3">
              <div>
                <span className="text-[11px] font-bold uppercase tracking-wider text-[#8C4A27]">
                  Исходный текст главы ({inspectedChapter.text.length.toLocaleString('ru-RU')} симв.)
                </span>
                <h3 className="text-base font-bold text-[#1A1E1C]">{inspectedChapter.title}</h3>
              </div>
              <button
                type="button"
                onClick={() => setInspectedChapter(null)}
                className="p-2 rounded-lg text-[#68706A] hover:bg-[#FAF8F5] hover:text-[#1F2421] cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6 overflow-y-auto font-serif text-sm leading-relaxed text-[#2A302C] whitespace-pre-line">
              {inspectedChapter.text}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
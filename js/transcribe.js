// آپلود و تبدیل فایل صوتی به متن (مستقیم از مرورگر به پروایدر Whisper منتخب کاربر)
import { convertSegmentsToSRT } from './srt.js';
import { translateSegmentsWithGoogle, translateSrtWithAI } from './translate.js';
import { CLOUDFLARE_PROVIDER_KEY, getCloudflareSettings, getBackendApiKey } from './config.js';

// ---------- Cloudflare Workers AI: تبدیل صدا از مسیر بک‌اند خودمان ----------
// کلادفلر مسیر سازگار با OpenAI برای صدا ندارد؛ فایل (یا تکه‌های WAV) به
// /transcribe-cloudflare فرستاده می‌شود و بک‌اند آن را به Workers AI می‌دهد.
const CF_MAX_DIRECT_BYTES = 3.5 * 1024 * 1024;
const CF_CHUNK_SECONDS = 120;
const CF_PARALLEL_CHUNKS = 4; // تکه‌ها هم‌زمان فرستاده می‌شوند؛ ترتیب خروجی حفظ می‌شود

function encodeWav16kMono(samples, sampleRate) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
    writeStr(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true);
    writeStr(8, 'WAVE'); writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    writeStr(36, 'data'); view.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
    return new Blob([buffer], { type: 'audio/wav' });
}

async function cfTranscribeChunk(blob, filename, cf) {
    const fd = new FormData();
    fd.append('file', blob, filename);
    fd.append('account_id', cf.accountId);
    fd.append('api_token', cf.apiToken);
    fd.append('model', cf.whisperModel);
    const headers = {};
    const bk = getBackendApiKey();
    if (bk) headers['X-API-Key'] = bk;
    const res = await fetch('/transcribe-cloudflare', { method: 'POST', headers, body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('خطای کلادفلر: ' + res.status));
    return data.segments || [];
}

// رمزگشایی فایل در مرورگر و آماده‌سازی برش‌های WAV تک‌کانالهٔ 16kHz.
// encodeChunk(i) تکهٔ i را همان لحظه می‌سازد تا همهٔ تکه‌ها هم‌زمان در
// حافظه نمانند؛ offsetOf(i) شروع تکه به ثانیه است.
async function decodeToChunks(file, chunkSeconds) {
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    let decoded;
    try { decoded = await audioCtx.decodeAudioData(await file.arrayBuffer()); }
    catch { throw new Error('مرورگر نتوانست این فایل بزرگ را برای برش رمزگشایی کند؛ فایل کوچک‌تر یا فرمت دیگری امتحان کنید.'); }
    const srcRate = decoded.sampleRate;
    const total = decoded.length;
    const channels = [];
    for (let c = 0; c < decoded.numberOfChannels; c++) channels.push(decoded.getChannelData(c));
    const chunkSamples = Math.floor(chunkSeconds * srcRate);
    const chunks = Math.ceil(total / chunkSamples);
    const ratio = srcRate / 16000;
    const encodeChunk = (i) => {
        const start = i * chunkSamples;
        const end = Math.min(total, start + chunkSamples);
        const outLen = Math.floor((end - start) / ratio);
        const mono = new Float32Array(outLen);
        for (let j = 0; j < outLen; j++) {
            const idx = start + Math.floor(j * ratio);
            let sum = 0;
            for (const ch of channels) sum += ch[idx] || 0;
            mono[j] = sum / channels.length;
        }
        return encodeWav16kMono(mono, 16000);
    };
    const offsetOf = (i) => (i * chunkSamples) / srcRate;
    return { chunks, encodeChunk, offsetOf };
}

async function transcribeWithCloudflare(file, cf, onProgress) {
    if (file.size <= CF_MAX_DIRECT_BYTES) {
        onProgress(30, 'در حال تبدیل صدا با Cloudflare Whisper...');
        return await cfTranscribeChunk(file, file.name || 'audio', cf);
    }
    // فایل بزرگ: رمزگشایی در مرورگر و برش به تکه‌های ۲ دقیقه‌ای WAV تک‌کاناله 16kHz
    onProgress(5, 'در حال آماده‌سازی تکه‌های صدا برای کلادفلر...');
    const { chunks, encodeChunk, offsetOf } = await decodeToChunks(file, CF_CHUNK_SECONDS);
    // موازی‌سازی: حداکثر CF_PARALLEL_CHUNKS تکه هم‌زمان؛ نتیجه هر تکه در
    // جای خودش می‌نشیند تا ترتیب و آفست زمانی زیرنویس‌ها عوض نشود.
    // خطای هر تکه کل کار را با پیام روشن متوقف می‌کند (خروجی ناقص ساخته نمی‌شود).
    const results = new Array(chunks);
    let next = 0;
    let done = 0;
    let failure = null;
    onProgress(10, `تبدیل ${chunks} تکه با Cloudflare Whisper (موازی، ${Math.min(CF_PARALLEL_CHUNKS, chunks)} هم‌زمان)...`);
    const worker = async () => {
        while (next < chunks && !failure) {
            const i = next++;
            try {
                const segs = await cfTranscribeChunk(encodeChunk(i), `chunk-${i}.wav`, cf);
                const offset = offsetOf(i);
                results[i] = segs.map((s) => ({ ...s, start: s.start + offset, end: s.end + offset }));
            } catch (e) {
                failure = new Error(`تکه ${i + 1} از ${chunks} ناموفق بود: ${e.message || e}`);
                return;
            }
            done++;
            onProgress(10 + Math.round((done / chunks) * 70), `تبدیل تکه‌ها با Cloudflare Whisper: ${done} از ${chunks} تمام شد...`);
        }
    };
    await Promise.all(Array.from({ length: Math.min(CF_PARALLEL_CHUNKS, chunks) }, worker));
    if (failure) throw failure;
    return results.flat();
}

// ---------- مسیر مستقیم (Groq/OpenAI و سازگارها): فایل بزرگ تکه‌تکه ----------
// سقف آپلود بیشتر پروایدرها حدود ۲۵ مگ است و تایم‌اوت ثابت برای فایل بزرگ
// کافی نیست؛ فایل بالای ۱۸ مگ در مرورگر به تکه‌های ۲ دقیقه‌ای WAV بریده و
// هر تکه جدا فرستاده می‌شود. همزمانی و فاصلهٔ شروع از rps مدل ویسپر می‌آید
// (بدون rps: ۳ هم‌زمان، فاصلهٔ ۵۰۰ms)، هر تکه تا ۲ بار retry دارد و
// تایم‌اوت هر تکه متناسب با حجمش است.
const DIRECT_CHUNK_THRESHOLD_BYTES = 18 * 1024 * 1024;

export function transcribeConcurrencyForRps(rps) {
    const r = Number(rps);
    if (!r || !isFinite(r) || r <= 0) return 3;
    return Math.min(6, Math.max(1, Math.ceil(r * 4)));
}

async function directTranscribeChunk(blob, filename, endpoint, apiKey, model, timeoutMs) {
    const fd = new FormData();
    fd.append('file', blob, filename);
    fd.append('model', model);
    fd.append('temperature', '0.0');
    fd.append('response_format', 'verbose_json');
    fd.append('timestamp_granularities[]', 'segment');
    fd.append('timestamp_granularities[]', 'word');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}` },
            body: fd,
            signal: ctrl.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error?.message || data.error || ('خطای سرور پروایدر: ' + res.status));
        return data;
    } finally {
        clearTimeout(timer);
    }
}

async function transcribeDirectChunked(file, endpoint, apiKey, model, maxRps, onProgress) {
    onProgress(5, 'فایل بزرگ است؛ در حال آماده‌سازی تکه‌های صدا...');
    const { chunks, encodeChunk, offsetOf } = await decodeToChunks(file, CF_CHUNK_SECONDS);
    const concurrency = Math.min(transcribeConcurrencyForRps(maxRps), chunks);
    const rps = Number(maxRps);
    const startGapMs = rps > 0 && isFinite(rps) ? Math.ceil(1000 / rps) : 500;
    const results = new Array(chunks);
    let next = 0;
    let done = 0;
    let failure = null;
    let nextSlot = 0;
    let slotChain = Promise.resolve();
    const reserveSlot = () => {
        const scheduled = slotChain.then(async () => {
            const wait = Math.max(0, nextSlot - Date.now());
            if (wait > 0) await new Promise((r) => setTimeout(r, wait));
            nextSlot = Math.max(Date.now(), nextSlot) + startGapMs;
        });
        slotChain = scheduled;
        return scheduled;
    };
    onProgress(10, `تبدیل ${chunks} تکه (${concurrency} هم‌زمان)...`);
    const worker = async () => {
        while (next < chunks && !failure) {
            const i = next++;
            const blob = encodeChunk(i);
            const timeoutMs = Math.max(120000, Math.round(blob.size / (1024 * 1024)) * 30000);
            let lastErr = null;
            for (let attempt = 0; attempt < 3 && !failure; attempt++) {
                try {
                    await reserveSlot();
                    const data = await directTranscribeChunk(blob, `chunk-${i}.wav`, endpoint, apiKey, model, timeoutMs);
                    const offset = offsetOf(i);
                    results[i] = {
                        segments: (data.segments || []).map((s) => ({ ...s, start: s.start + offset, end: s.end + offset })),
                        words: (data.words || []).map((w) => ({ ...w, start: w.start + offset, end: w.end + offset })),
                    };
                    lastErr = null;
                    break;
                } catch (e) {
                    lastErr = e;
                    if (attempt < 2) await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
                }
            }
            if (lastErr) {
                failure = new Error(`تکه ${i + 1} از ${chunks} بعد از ۳ تلاش ناموفق بود: ${lastErr.message || lastErr}`);
                return;
            }
            done++;
            onProgress(10 + Math.round((done / chunks) * 70), `تبدیل تکه‌ها: ${done} از ${chunks} تمام شد...`);
        }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    if (failure) throw failure;
    return {
        segments: results.flatMap((r) => r.segments),
        words: results.flatMap((r) => r.words),
    };
}

// اگر Whisper تایم‌استمپ کلمه‌به‌کلمه برگردانده باشد (data.words)، شروع هر
// segment را روی شروع واقعی اولین کلمه و پایانش را روی پایان واقعی آخرین
// کلمه‌ای که با آن هم‌پوشانی زمانی دارد تنظیم می‌کنیم. شروع فقط دیرتر
// می‌شود و پایان فقط زودتر (هیچ‌وقت برعکس)، و فقط وقتی اختلاف معقول است
// (حداکثر ۶ ثانیه) تا در برابر خطای تطبیق کلمه محافظه‌کارانه بمانیم.
// هدف: رفع مشکل «زیرنویس چند ثانیه زودتر از دیالوگ می‌آید و تا تمام شدن
// دیالوگ روی صفحه می‌ماند» که وقتی قبل/بعد از حرف‌زدن سکوت یا موسیقی هست،
// Whisper گاهی آن را هم جزو segment حساب می‌کند. نسخه قبلی فقط شروع را
// سفت می‌کرد و پایان خام می‌ماند، پس زیرنویس بعد از تمام شدن حرف هم روی
// صفحه می‌ماند.
export function refineSegmentStarts(segments, words) {
    if (!Array.isArray(words) || words.length === 0) {
        console.warn(
            '[refineSegmentStarts] این پروایدر تایم‌استمپ کلمه‌به‌کلمه (words) برنگردانده؛ ' +
            'زمان شروع زیرنویس‌ها دست‌نخورده (خام از Whisper) باقی می‌ماند.'
        );
        return segments;
    }
    return segments.map((seg) => {
        const overlapping = words.filter((w) => w.start < seg.end && w.end > seg.start);
        if (overlapping.length === 0) return seg;
        const tightStart = Math.min(...overlapping.map((w) => w.start));
        const tightEnd = Math.max(...overlapping.map((w) => w.end));
        let start = seg.start;
        let end = seg.end;
        if (tightStart > seg.start && tightStart - seg.start <= 6) start = tightStart;
        if (tightEnd < seg.end && seg.end - tightEnd <= 6) end = tightEnd;
        // زیرنویس خیلی کوتاه یا وارونه نساز؛ در این صورت زمان خام را نگه دار.
        if (end - start < 0.4) return seg;
        return { ...seg, start, end };
    });
}

// هذیان Whisper روی سکوت/موسیقی: وقتی مکالمه‌ای نیست، مدل گاهی یک کلمه
// تکراری می‌سازد («پایان»، «موسیقی»، «Music» و...) و آن را به‌عنوان زیرنویس
// برمی‌گرداند. این فیلتر قبل از ساخت SRT اعمال می‌شود:
//  ۱) متن خالی یا فقط علائم/نت موسیقی.
//  ۲) کل متن segment دقیقاً یکی از عبارت‌های معروف هذیان باشد. یک دیالوگ
//     واقعی تقریباً هیچ‌وقت یک زیرنویس کامل نیست که فقط «پایان» یا «موسیقی»
//     باشد؛ اگر شخصیت واقعاً همین یک کلمه را گفته باشد، این یک خط از دست
//     می‌رود، ولی در عوض ده‌ها «پایان» اشتباه روی موسیقی حذف می‌شود.
//  ۳) سیگنال‌های خود Whisper (وقتی پروایدر برمی‌گرداند): no_speech_prob
//     بالا همراه با avg_logprob پایین، یا compression_ratio بالا (تکرار).
//  ۴) تکرار یک متن یکسان بیش از دو بار پشت‌سرهم (حلقه هذیان).
const HALLUCINATED_PHRASES = new Set([
    'پایان', 'پایان فیلم', 'پایان قسمت', 'پایان ویدیو', 'پایان ویدئو',
    'تمام', 'موسیقی', 'موزیک', 'آهنگ', 'سکوت', 'صدای موسیقی',
    'music', 'musik', 'song', 'silence', 'end', 'the end', 'fin',
    'thank you for watching', 'thanks for watching', 'subscribe',
    'زیرنویس', 'subtitle', 'subtitles',
]);

function normalizeHallucinationText(text) {
    return (text || '')
        .trim()
        .toLowerCase()
        .replace(/[\[\](){}«»"'\u201c\u201d\u2018\u2019♪♫]/g, '')
        .replace(/[.!.؟…,:;،]+$/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

// حلقهٔ تکرار داخل یک سگمنت: Whisper روی موسیقی/صدای غیرگفتاری گاهی یک
// کلمه یا عبارت را ده‌ها بار پشت‌سرهم تکرار می‌کند (مثلاً «he does» ×۱۱۰
// در ۰٫۸ ثانیه). تکرار پیاپی یک عبارت ۱ تا ۳ کلمه‌ای بیش از ۳ بار به یک
// بار فروکاسته می‌شود؛ و اگر سرعت کلمه نسبت به مدت سگمنت ناممکن باشد
// (بیش از ۸ کلمه در ثانیه) و بعد از فروکاستن هنوز ناممکن بماند، متن به
// سقف ممکن بریده می‌شود تا خط خراب وارد زیرنویس نشود.
export function cleanRepetitionLoops(segments) {
    return (segments || []).map((seg) => {
        const text = (seg.text || '').trim();
        if (!text) return seg;
        let words = text.split(/\s+/).filter(Boolean);
        for (let n = 3; n >= 1; n--) {
            const out = [];
            let i = 0;
            while (i < words.length) {
                const phrase = words.slice(i, i + n).join(' ').toLowerCase();
                let repeats = 1;
                while (i + (repeats + 1) * n <= words.length
                    && words.slice(i + repeats * n, i + (repeats + 1) * n).join(' ').toLowerCase() === phrase) {
                    repeats++;
                }
                if (repeats > 3) {
                    out.push(...words.slice(i, i + n));
                    i += repeats * n;
                } else {
                    out.push(words[i]);
                    i++;
                }
            }
            words = out;
        }
        const duration = Math.max(0.1, (seg.end ?? 0) - (seg.start ?? 0));
        const maxWords = Math.max(12, Math.floor(duration * 8));
        if (words.length > maxWords) words = words.slice(0, maxWords);
        const cleaned = words.join(' ');
        return cleaned === text ? seg : { ...seg, text: cleaned };
    });
}

export function filterHallucinatedSegments(segments) {
    if (!Array.isArray(segments)) return segments;
    const kept = [];
    const dropped = [];
    let lastText = null;
    let lastRun = 0;
    segments.forEach((seg) => {
        const normalized = normalizeHallucinationText(seg.text);
        let dropReason = null;
        if (!normalized) {
            dropReason = 'متن خالی';
        } else if (HALLUCINATED_PHRASES.has(normalized)) {
            dropReason = 'عبارت هذیان (' + normalized + ')';
        } else if (
            typeof seg.no_speech_prob === 'number' && seg.no_speech_prob >= 0.75 &&
            (typeof seg.avg_logprob !== 'number' || seg.avg_logprob < -0.8)
        ) {
            dropReason = 'no_speech_prob بالا (' + seg.no_speech_prob.toFixed(2) + ')';
        } else if (typeof seg.compression_ratio === 'number' && seg.compression_ratio > 2.4) {
            dropReason = 'compression_ratio بالا (' + seg.compression_ratio.toFixed(2) + ')';
        } else if (normalized === lastText) {
            lastRun += 1;
            if (lastRun > 2) dropReason = 'تکرار بیش از دو بار';
        }
        if (normalized !== lastText) {
            lastText = normalized;
            lastRun = 1;
        }
        if (dropReason) {
            dropped.push({ text: seg.text, reason: dropReason });
            return;
        }
        kept.push(seg);
    });
    if (dropped.length > 0) {
        console.warn('[filterHallucinatedSegments] حذف ' + dropped.length + ' segment هذیان/بدون گفتار:', dropped);
    }
    return kept;
}

// Whisper تشخیص گوینده (speaker diarization) ندارد و فقط بر اساس سکوت segment
// می‌سازد. وقتی چند نفر بدون مکث واضح پشت‌سر هم حرف می‌زنند، کل تبادل ممکن
// است یک segment طولانی و چندجمله‌ای بشود که از اول تا آخرش روی صفحه می‌ماند
// و صفحه را پر می‌کند. این تابع چنین segmentهایی را بر اساس علائم پایان جمله
// می‌شکند و — در صورت وجود تایم‌استمپ کلمه‌به‌کلمه — زمان هر تکه را از روی
// کلمات واقعی حساب می‌کند (نه فقط تقسیم مساوی زمان کل).

const SENTENCE_SPLIT_RE = /(?<=[.!?؟…])\s+(?=\S)/;
const MIN_SPLIT_DURATION = 3.2; // ثانیه — segmentهای کوتاه‌تر شکسته نمی‌شوند
const MIN_SPLIT_CHARS = 70; // segmentهای کوتاه‌تر معمولاً یک جمله‌اند، نیازی به شکستن نیست

function splitLongSegments(segments, words) {
    const hasWords = Array.isArray(words) && words.length > 0;
    const result = [];

    segments.forEach((seg) => {
        const duration = seg.end - seg.start;
        const text = (seg.text || '').trim();

        if (duration < MIN_SPLIT_DURATION || text.length < MIN_SPLIT_CHARS) {
            result.push(seg);
            return;
        }

        const parts = text.split(SENTENCE_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
        if (parts.length < 2) {
            result.push(seg);
            return;
        }

        // روش دقیق: تطبیق هر تکه با کلمات واقعی خودش (وقتی words موجود است)
        if (hasWords) {
            const segWords = words
                .filter((w) => w.start < seg.end && w.end > seg.start)
                .sort((a, b) => a.start - b.start);
            const wordCounts = parts.map((p) => p.split(/\s+/).filter(Boolean).length);
            const totalWords = wordCounts.reduce((a, b) => a + b, 0);

            // اگر تعداد کلمه‌های واقعی به‌قدر کافی نزدیک تعداد کلمه‌های متن باشد
            // (کمی اغماض برای اختلاف جزئی توکن‌سازی)، از تایم‌بندی دقیق استفاده کن.
            if (segWords.length > 0 && Math.abs(segWords.length - totalWords) <= Math.ceil(totalWords * 0.15) + 2) {
                let wIdx = 0;
                let cursor = seg.start;
                parts.forEach((p, i) => {
                    const isLast = i === parts.length - 1;
                    const count = isLast ? (segWords.length - wIdx) : wordCounts[i];
                    const sliceWords = segWords.slice(wIdx, wIdx + count);
                    wIdx += count;
                    const chunkStart = cursor;
                    const lastWord = sliceWords[sliceWords.length - 1];
                    const chunkEnd = isLast ? seg.end : Math.min(seg.end, Math.max(lastWord ? lastWord.end : chunkStart, chunkStart + 0.4));
                    cursor = chunkEnd;
                    result.push({ ...seg, start: chunkStart, end: chunkEnd, text: p });
                });
                return;
            }
        }

        // fallback: بدون تایم‌استمپ کلمه‌به‌کلمهٔ قابل‌اتکا، زمان را متناسب با
        // طول کاراکتر هر تکه از کل بازهٔ segment سهم می‌دهیم (دقیق نیست ولی
        // بهتر از یک زیرنویس طولانی‌ست که کل صفحه را پر می‌کند).
        const totalChars = parts.reduce((a, p) => a + p.length, 0) || 1;
        let cursor = seg.start;
        const dur = seg.end - seg.start;
        parts.forEach((p, i) => {
            const isLast = i === parts.length - 1;
            const chunkStart = cursor;
            const chunkEnd = isLast ? seg.end : Math.min(seg.end, cursor + dur * (p.length / totalChars));
            cursor = chunkEnd;
            result.push({ ...seg, start: chunkStart, end: chunkEnd, text: p });
        });
    });

    // هیچ تکه‌ای با مدت صفر/منفی برنگردان: چنین زیرنویسی در پخش‌کننده
    // دیده نمی‌شود و «گم شدن زیرنویس» به نظر می‌رسد.
    return result.map((seg) => (seg.end > seg.start ? seg : { ...seg, end: seg.start + 0.5 }));
}

// سقف مدت نمایش هر خط: splitLongSegments فقط وقتی می‌شکند که متن چندجمله‌ای
// و به‌اندازه کافی بلند باشد؛ سگمنت‌های خیلی بلندِ کم‌متن (سکوت/موسیقی داخل
// سگمنت) یا بدون علائم جمله‌بندی از آن رد می‌شوند و خطی مثلاً ۶۳ثانیه‌ای روی
// صفحه می‌ماند. این گذر نهایی هر خط بالای ۷ ثانیه را یا کوتاه می‌کند (متن کم
// نسبت به مدت = سکوت داخل سگمنت) یا بر اساس کلمه‌ها به تکه‌های زیر ۷ ثانیه
// می‌شکند و زمان را متناسب با طول هر تکه تقسیم می‌کند.
const MAX_SEGMENT_SECONDS = 7;
const READING_CHARS_PER_SECOND = 12; // سرعت خواندن محافظه‌کارانه برای برآورد مدت لازم متن

export function capSegmentDurations(segments) {
    const result = [];
    (segments || []).forEach((seg) => {
        const duration = seg.end - seg.start;
        const text = (seg.text || '').trim();
        if (!(duration > MAX_SEGMENT_SECONDS) || !text) {
            result.push(seg);
            return;
        }

        const needed = text.length / READING_CHARS_PER_SECOND;
        if (needed <= MAX_SEGMENT_SECONDS) {
            // متن کوتاه ولی بازه بلند: بیشتر بازه سکوت است؛ پایان خط را به
            // مدت لازم برای خواندن متن محدود کن تا روی صفحه نماند.
            result.push({ ...seg, end: seg.start + Math.max(1.5, needed) });
            return;
        }

        // متن بلند: اگر بازه خیلی بلندتر از مدت لازم متن است، پنجره مؤثر را
        // فشرده کن (سکوت‌های داخل سگمنت) وگرنه کل بازه را نگه دار.
        const effective = duration > needed * 2 ? Math.min(duration, Math.max(needed * 1.25, MAX_SEGMENT_SECONDS)) : duration;
        // حاشیه امن: تقسیم متناسب با کاراکتر دقیقاً مساوی نیست، پس تعداد
        // تکه‌ها را با سقف ۶ ثانیه حساب کن تا هیچ تکه‌ای از ۷ رد نشود.
        const chunkCount = Math.max(
            Math.ceil(effective / (MAX_SEGMENT_SECONDS - 1)),
            Math.ceil(text.length / 90),
        );
        const words = text.split(/\s+/).filter(Boolean);
        const targetChars = text.length / chunkCount;
        const chunks = [];
        let current = '';
        words.forEach((word, i) => {
            const candidate = current ? current + ' ' + word : word;
            const remainingWords = words.length - i;
            const remainingChunks = chunkCount - chunks.length;
            if (current && current.length >= targetChars && remainingWords >= remainingChunks - 1 && chunks.length < chunkCount - 1) {
                chunks.push(current);
                current = word;
            } else {
                current = candidate;
            }
        });
        if (current) chunks.push(current);

        const totalChars = chunks.reduce((a, c) => a + c.length, 0) || 1;
        let cursor = seg.start;
        chunks.forEach((chunk, i) => {
            const isLast = i === chunks.length - 1;
            const chunkStart = cursor;
            const chunkEnd = isLast
                ? seg.start + effective
                : Math.min(seg.start + effective, cursor + effective * (chunk.length / totalChars));
            cursor = chunkEnd;
            // سقف سخت: تقسیم متناسب ممکن است کمی از ۷ رد شود؛ پایان تکه را
            // ببند (فاصلهٔ کوتاه تا شروع تکهٔ بعد از سکوت بهتر از خط بلند است).
            const cappedEnd = Math.min(chunkEnd, chunkStart + MAX_SEGMENT_SECONDS);
            result.push({ ...seg, start: chunkStart, end: Math.max(cappedEnd, chunkStart + 0.5), text: chunk });
        });
    });
    return result;
}

// حداقل مدت نمایش + حذف تکراری پشت‌سرهم: ویسپر گاهی سگمنت‌های خیلی کوتاه
// (زیر ۰٫۵ ثانیه، حتی ۰٫۰۲ ثانیه) و خط تکراری چسبیده به هم می‌دهد که در
// پخش‌کننده عملاً دیده نمی‌شوند. این گذر: ۱) تکراری‌های چسبیدهٔ هم‌متن را
// یکی می‌کند، ۲) تکهٔ خیلی کوتاهِ چسبیده به خط بعد را در آن ادغام می‌کند،
// ۳) پایان خط‌های کوتاه را تا حداقل مدت نمایش جلو می‌برد (بدون هم‌پوشانی
// با خط بعد).
const MIN_SEGMENT_SECONDS = 0.8;
const TINY_SEGMENT_SECONDS = 0.5;

function normalizeDupText(text) {
    return (text || '').trim().replace(/\s+/g, ' ').replace(/[.!?؟…،,؛;:]+$/u, '').toLowerCase();
}

export function normalizeSegmentTiming(segments) {
    const sorted = [...(segments || [])].sort((a, b) => a.start - b.start);

    // ۱) ادغام تکراری‌های پشت‌سرهمِ چسبیده (فاصله کمتر از ۱ ثانیه)
    const deduped = [];
    sorted.forEach((seg) => {
        const prev = deduped[deduped.length - 1];
        if (prev && normalizeDupText(prev.text) && normalizeDupText(prev.text) === normalizeDupText(seg.text)
            && seg.start - prev.end < 1 && seg.end - prev.start <= MAX_SEGMENT_SECONDS) {
            prev.end = Math.max(prev.end, seg.end);
            return;
        }
        deduped.push({ ...seg });
    });

    // ۲) ادغام تکهٔ خیلی کوتاه در خط بعد، اگر چسبیده باشد و مجموع از سقف رد نشود
    const merged = [];
    deduped.forEach((seg) => {
        const prev = merged[merged.length - 1];
        if (prev && prev.end - prev.start < TINY_SEGMENT_SECONDS
            && seg.start - prev.end < 0.3
            && seg.end - prev.start <= MAX_SEGMENT_SECONDS
            && (prev.text || '').trim() && (seg.text || '').trim()) {
            merged[merged.length - 1] = {
                ...seg,
                start: prev.start,
                text: prev.text.trim() + ' ' + seg.text.trim(),
            };
            return;
        }
        merged.push(seg);
    });

    // ۳) حداقل مدت نمایش، بدون هم‌پوشانی با شروع خط بعد
    return merged.map((seg, i) => {
        const next = merged[i + 1];
        let end = Math.max(seg.end, seg.start + MIN_SEGMENT_SECONDS);
        if (next && end > next.start - 0.04) {
            end = Math.max(seg.end, next.start - 0.04);
        }
        if (!(end > seg.start)) end = seg.start + 0.04;
        return end === seg.end ? seg : { ...seg, end };
    });
}

/**
 * @param {File} file
 * @param {object} ctx - عناصر DOM و تنظیمات لازم (از ui.js تزریق می‌شود)
 */
export function processAudioFile(file, ctx) {
    const {
        configData,
        assignWhisperSelect, assignTranslateSelect, keyWhisperSelect, keyTranslateSelect,
        googleTranslateCheckbox, aiTranslateCheckbox,
        progressContainer, progressBar, progressPercent, progressState,
        output, loader, submitBtn, downloadBtn,
        onDone,
        // دریافت مقادیر ارسال‌شده از ui.js (اگر ارسال شده باشند)
        whisperMaxRps, translateMaxRps, translateProvUrl: ctxTranslateProvUrl, translateModelName: ctxTranslateModelName,
        translateApiKey: ctxTranslateApiKey,
    } = ctx;
    const isCloudflareWhisper = wValOf(assignWhisperSelect).startsWith(CLOUDFLARE_PROVIDER_KEY + '|');
    function wValOf(sel) { return sel ? sel.value : ''; }

    const wVal = assignWhisperSelect.value;
    const tVal = assignTranslateSelect.value;
    const wKey = keyWhisperSelect.value;
    const tKey = keyTranslateSelect.value;
    const isGoogleTranslate = googleTranslateCheckbox.checked;
    const isTranslate = aiTranslateCheckbox.checked;
    let translateWarningMsg = null;

    const cfSettings = getCloudflareSettings();
    const isCloudflareTranslate = tVal.startsWith(CLOUDFLARE_PROVIDER_KEY + '|');
    if (!wVal) { alert('لطفاً پروایدر تبدیل صوت را انتخاب کنید.'); return; }
    if (isCloudflareWhisper && (!cfSettings.accountId || !cfSettings.apiToken)) {
        alert('ابتدا Account ID و API Token کلادفلر را در تب تنظیمات وارد کنید.'); return;
    }
    if (!isCloudflareWhisper && !wKey) { alert('لطفاً کلید API بخش تبدیل صوت را انتخاب کنید.'); return; }
    if (isTranslate) {
        if (!tVal) { alert('لطفاً پروایدر/مدل ترجمه را انتخاب کنید.'); return; }
        if (isCloudflareTranslate && (!cfSettings.accountId || !cfSettings.apiToken)) {
            alert('ابتدا Account ID و API Token کلادفلر را در تب تنظیمات وارد کنید.'); return;
        }
        if (!isCloudflareTranslate && !tKey) { alert('لطفاً کلید API بخش ترجمه را انتخاب کنید.'); return; }
    }

    const [wProvName, wModel] = wVal.split('|');
    const wProvUrl = isCloudflareWhisper ? '' : configData.providers[wProvName]?.url;
    if (!isCloudflareWhisper && !wProvUrl) { alert('پروایدر انتخاب‌شده معتبر نیست.'); return; }

    let tProvUrl = '', tModel = '', tProvMaxRps = null;
    if (isTranslate) {
        // اگر UI مقدار url/model/maxRps را فرستاده از آن استفاده کن، در غیر این صورت از config بخوان
        if (ctxTranslateProvUrl) {
            tProvUrl = ctxTranslateProvUrl;
        } else if (tVal && tVal.includes('|')) {
            const [tProvName] = tVal.split('|');
            tProvUrl = configData.providers[tProvName]?.url;
        }

        tModel = ctxTranslateModelName || (tVal && tVal.includes('|') ? tVal.split('|')[1] : '');

        if (translateMaxRps) {
            tProvMaxRps = translateMaxRps;
        } else if (tVal && tVal.includes('|')) {
            const [tProvName, modelName] = tVal.split('|');
            const foundModel = configData.providers[tProvName]?.models?.find(m => m.name === modelName);
            tProvMaxRps = foundModel ? foundModel.maxRps : null;
        } else {
            tProvMaxRps = null;
        }
    }

    progressContainer.style.display = 'block';
    progressBar.style.width = '0%';
    progressPercent.innerText = '0%';
    progressState.innerText = 'در حال آپلود و استخراج متن صوت...';
    output.style.display = 'none';
    downloadBtn.style.display = 'none';
    submitBtn.disabled = true;

    const formData = new FormData();
    formData.append('file', file);
    formData.append('model', wModel);
    formData.append('temperature', '0.0');
    formData.append('response_format', 'verbose_json');
    // تایم‌استمپ سطح کلمه هم می‌خواهیم (علاوه بر سطح جمله) تا بشه شروع هر زیرنویس
    // را روی شروع واقعی اولین کلمه تنظیم کرد، نه روی مرز تخمینی جمله که گاهی
    // چند فریم سکوت/موسیقی قبل از دیالوگ را هم اشتباهی داخل segment حساب می‌کند.
    // اگر پروایدر این ویژگی را پشتیبانی نکند، بی‌ضرر نادیده گرفته می‌شود.
    formData.append('timestamp_granularities[]', 'segment');
    formData.append('timestamp_granularities[]', 'word');

    const cleanBaseUrl = wProvUrl.replace(/\/$/, '');
    const audioEndpoint = cleanBaseUrl.replace(/\/chat\/completions$/, '') + '/audio/transcriptions';

    const xhr = new XMLHttpRequest();
    xhr.open('POST', audioEndpoint);
    xhr.setRequestHeader('Authorization', `Bearer ${wKey}`);
    // تایم‌اوت متناسب با حجم فایل: آپلود + پردازش فایل بزرگ از ۱۲۰ ثانیه
    // ثابت رد می‌شد. حداقل ۱۲۰ ثانیه، به‌ازای هر مگ حدود ۱۵ ثانیه، سقف ۱۵ دقیقه.
    xhr.timeout = Math.min(900000, Math.max(120000, Math.round(file.size / (1024 * 1024)) * 15000));

    xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) {
            const percent = Math.round((e.loaded / e.total) * 100);
            progressBar.style.width = percent + '%';
            progressPercent.innerText = percent + '%';
            if (percent === 100) loader.style.display = 'block';
        }
    });

    const fail = (message) => {
        loader.style.display = 'none';
        submitBtn.disabled = false;
        output.style.display = 'block';
        output.style.color = '#ef4444';
        output.innerText = message;
    };

    const handleData = async (data) => {
        try {
            if (!data.segments) {
                throw new Error('ساختار پاسخ زیرنویس معتبر نیست.');
            }

            const filteredSegments = filterHallucinatedSegments(cleanRepetitionLoops(data.segments));
            if (filteredSegments.length === 0) {
                throw new Error('هیچ مکالمه‌ای تشخیص داده نشد؛ فایل فقط موسیقی یا سکوت است؟');
            }
            const refinedSegments = refineSegmentStarts(filteredSegments, data.words);
            const segments = normalizeSegmentTiming(capSegmentDurations(filterHallucinatedSegments(splitLongSegments(refinedSegments, data.words))));

            let srt;
            if (isGoogleTranslate) {
                const gResult = await translateSegmentsWithGoogle(segments, { state: progressState, bar: progressBar, percent: progressPercent });
                srt = convertSegmentsToSRT(gResult.segments);
                if (gResult.failedChunks > 0) {
                    translateWarningMsg = `تکمیل شد، اما ⚠️ ${gResult.failedChunks} از ${gResult.totalChunks} دسته با گوگل ترجمه نشد (سرور گوگل/MyMemory در دسترس نبود؛ متن اصلی باقی ماند).`;
                }
            } else {
                srt = convertSegmentsToSRT(segments);
                if (isTranslate) {
                    const trResult = await translateSrtWithAI(srt, tProvUrl, tModel, ctxTranslateApiKey || tKey, { state: progressState, bar: progressBar, percent: progressPercent }, { maxRps: tProvMaxRps });
                    srt = trResult.text;
                    if (trResult.failedChunks > 0) {
                        translateWarningMsg = `تکمیل شد، اما ⚠️ ${trResult.failedChunks} خط/بخش (از مجموع ${trResult.totalChunks} دسته) ترجمه نشدند (متن اصلی جایگزین شد).`;
                    }
                }
            }

            output.innerText = srt;
            output.style.display = 'block';
            output.style.color = '#e0e0e0';
            loader.style.display = 'none';
            submitBtn.disabled = false;
            progressState.innerText = translateWarningMsg || 'تکمیل عملیات! 🎉';
            downloadBtn.style.display = 'block';
            onDone(srt);
        } catch (err) {
            fail('خطا: ' + err.message);
        }
    };

    xhr.onload = async function () {
        if (xhr.status < 200 || xhr.status >= 300) {
            fail('خطای سرور پروایدر: ' + xhr.responseText);
            return;
        }
        try { await handleData(JSON.parse(xhr.responseText)); }
        catch (err) { fail('خطا: ' + err.message); }
    };
    xhr.onerror = () => fail('خطای شبکه رخ داد.');
    xhr.ontimeout = () => fail('زمان درخواست به پایان رسید. لطفاً دوباره تلاش کنید.');

    if (isCloudflareWhisper) {
        loader.style.display = 'block';
        transcribeWithCloudflare(file, cfSettings, (pct, msg) => {
            progressBar.style.width = pct + '%';
            progressPercent.innerText = pct + '%';
            progressState.innerText = msg;
        }).then((segments) => handleData({ segments }))
          .catch((err) => fail('خطا: ' + err.message));
        return;
    }

    if (file.size > DIRECT_CHUNK_THRESHOLD_BYTES) {
        loader.style.display = 'block';
        transcribeDirectChunked(file, audioEndpoint, wKey, wModel, whisperMaxRps, (pct, msg) => {
            progressBar.style.width = pct + '%';
            progressPercent.innerText = pct + '%';
            progressState.innerText = msg;
        }).then((data) => handleData(data))
          .catch((err) => fail('خطا: ' + err.message));
        return;
    }

    xhr.send(formData);
}

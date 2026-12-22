// مدیریت تنظیمات کاربر (پروایدرها و کلیدهای API) در localStorage.
// نکته امنیتی: این کلیدها فقط در همین مرورگر ذخیره می‌شوند و به سرور ما فرستاده
// نمی‌شوند (مگر در لحظه‌ی خودِ درخواست ترجمه/تبدیل که مستقیماً لازم است).
// localStorage به‌طور ذاتی رمزنگاری‌شده نیست؛ اگر روی سیستم مشترک کار می‌کنید
// کلیدهای API را از پنل پروایدر با محدودیت مصرف/IP بسازید.

const STORAGE_KEY = 'ai_config_data';

// کلیدهایی که هرگز نباید به‌عنوان نام پروایدر پذیرفته شوند — جلوگیری از
// آلودگی پروتوتایپ (prototype pollution) هنگام وارد کردن یک فایل JSON دستکاری‌شده.
const RESERVED_KEYS = new Set(['version', 'export_date', 'api_keys', 'backend_api_key', '__proto__', 'constructor', 'prototype']);

function emptyConfig() {
    return {
        version: '1.0',
        export_date: new Date().toISOString(),
        api_keys: [],
        // کلید بک‌اند (BACKEND_API_KEY) — نه کلید پروایدر. فقط برای این‌که
        // سرور ورسل بداند درخواست از صاحب پروژه است؛ در هر درخواست ترجمه
        // با هدر X-API-Key فرستاده می‌شود. مثل بقیه کلیدها فقط در همین
        // مرورگر ذخیره می‌شود.
        backend_api_key: '',
        providers: Object.create(null),
    };
}

let configData = emptyConfig();

export function getConfig() {
    return configData;
}


// ---------- Cloudflare Workers AI (گزینه داخلی) ----------
export const CLOUDFLARE_PROVIDER_KEY = '__cloudflare__';
const CF_STORAGE_KEY = 'cloudflare_settings';
export const CF_DEFAULT_WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
export const CF_DEFAULT_TRANSLATE_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

export function getCloudflareSettings() {
    try {
        const raw = JSON.parse(localStorage.getItem(CF_STORAGE_KEY) || '{}');
        return {
            accountId: String(raw.accountId || '').trim(),
            apiToken: String(raw.apiToken || '').trim(),
            whisperModel: String(raw.whisperModel || CF_DEFAULT_WHISPER_MODEL).trim(),
            translateModel: String(raw.translateModel || CF_DEFAULT_TRANSLATE_MODEL).trim(),
        };
    } catch { return { accountId: '', apiToken: '', whisperModel: CF_DEFAULT_WHISPER_MODEL, translateModel: CF_DEFAULT_TRANSLATE_MODEL }; }
}
export function setCloudflareSettings(s) {
    localStorage.setItem(CF_STORAGE_KEY, JSON.stringify(s));
}
export function cloudflareTranslateUrl(accountId) {
    return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`;
}

export function getBackendApiKey() {
    return configData.backend_api_key || '';
}

export function setBackendApiKey(value) {
    configData.backend_api_key = (value || '').trim();
    saveConfig();
}

// هر مدل زیر یک پروایدر می‌تونه RPS متفاوتی از بقیهٔ مدل‌های همون پروایدر
// داشته باشه؛ برای همین maxRps مال خودِ پروایدر نیست، مال تک‌تک مدل‌هاست.
// این تابع فرمت قدیمی (رشتهٔ ساده یا maxRps سطح-پروایدر) رو به فرمت جدید
// [{name, maxRps}] مهاجرت می‌ده تا تنظیمات قبلی کاربرها از دست نره.
function normalizeModelsList(modelsRaw, legacyMaxRps) {
    if (!Array.isArray(modelsRaw)) return [];
    return modelsRaw
        .map((m) => {
            if (typeof m === 'string') {
                const name = m.trim();
                return name ? { name, maxRps: legacyMaxRps || null } : null;
            }
            if (m && typeof m === 'object' && m.name) {
                const rps = parseFloat(m.maxRps);
                return { name: String(m.name).trim(), maxRps: (!isNaN(rps) && rps > 0) ? rps : null };
            }
            return null;
        })
        .filter((m) => m && m.name);
}

function migrateProvider(rawProvider) {
    const legacyMaxRps = rawProvider.maxRps ? parseFloat(rawProvider.maxRps) : null;
    return {
        name: rawProvider.name || '',
        url: rawProvider.url || '',
        models: normalizeModelsList(rawProvider.models, legacyMaxRps),
    };
}

export function loadConfig() {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
        try {
            const parsed = JSON.parse(saved);
            configData = emptyConfig();
            configData.version = parsed.version || '1.0';
            configData.api_keys = Array.isArray(parsed.api_keys) ? parsed.api_keys : [];
            configData.backend_api_key = typeof parsed.backend_api_key === 'string' ? parsed.backend_api_key : '';
            if (parsed.providers && typeof parsed.providers === 'object') {
                for (const [key, value] of Object.entries(parsed.providers)) {
                    if (RESERVED_KEYS.has(key)) continue;
                    configData.providers[key] = migrateProvider(value);
                }
            }
        } catch (e) {
            configData = emptyConfig();
        }
    }
    return configData;
}

export function saveConfig() {
    configData.export_date = new Date().toISOString();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(configData));
}

// نام پروایدر را نرمال می‌کند تا تفاوت‌های ظاهری نامرئی (فاصله، حروف عربی/فارسی
// مشابه مثل ي/ی یا ك/ک) باعث ساخته‌شدن یک پروایدر تکراری نشوند.
function normalizeProviderName(str) {
    return str
        .trim()
        .normalize('NFC')
        .replace(/\u064A/g, '\u06CC')
        .replace(/\u0643/g, '\u06A9')
        .replace(/\s+/g, ' ');
}

export function findExistingProviderKey(name) {
    const normalized = normalizeProviderName(name).toLowerCase();
    return Object.keys(configData.providers).find(
        (k) => normalizeProviderName(k).toLowerCase() === normalized
    );
}

export function addProvider(rawName, baseUrl, modelsCsv, maxRps = null) {
    const name = rawName.trim();
    const url = baseUrl.trim();
    const modelList = modelsCsv.split(',').map((m) => m.trim()).filter((m) => m.length > 0);

    if (!name || !url || modelList.length === 0) {
        throw new Error('لطفاً نام پروایدر، اندپوینت و حداقل یک مدل را پر کنید.');
    }
    if (!/^https:\/\//i.test(url)) {
        throw new Error('اندپوینت باید با https:// شروع شود.');
    }

    const existingKey = findExistingProviderKey(name);
    const key = existingKey || normalizeProviderName(name);
    if (RESERVED_KEYS.has(key)) {
        throw new Error('این نام پروایدر مجاز نیست.');
    }

    const parsedMaxRps = maxRps && !isNaN(parseFloat(maxRps)) && parseFloat(maxRps) > 0 ? parseFloat(maxRps) : null;

    if (!configData.providers[key]) {
        configData.providers[key] = { name, url, models: [] };
    }
    modelList.forEach((modelName) => {
        const existingModel = configData.providers[key].models.find((m) => m.name === modelName);
        if (existingModel) {
            // مدل از قبل بود: فقط اگر این‌بار RPS جدید وارد شده، آپدیتش کن؛
            // وگرنه RPS قبلی همون مدل دست‌نخورده می‌مونه.
            if (parsedMaxRps) existingModel.maxRps = parsedMaxRps;
        } else {
            configData.providers[key].models.push({ name: modelName, maxRps: parsedMaxRps });
        }
    });
    configData.providers[key].url = url;
    configData.providers[key].name = configData.providers[key].name || name;
    saveConfig();

    return { key, addedCount: modelList.length, providerName: configData.providers[key].name };
}

// حذف کامل یک پروایدر (همراه با همه‌ی مدل‌های ثبت‌شده‌ی زیرش).
export function deleteProvider(key) {
    delete configData.providers[key];
    saveConfig();
}

// حذف یک مدل مشخص از یک پروایدر. اگر آخرین مدل آن پروایدر بود، خودِ
// پروایدر هم (چون دیگر مدلی ندارد) حذف می‌شود.
export function deleteModel(providerKey, modelName) {
    const prov = configData.providers[providerKey];
    if (!prov) return;
    prov.models = (prov.models || []).filter((m) => m.name !== modelName);
    if (prov.models.length === 0) {
        delete configData.providers[providerKey];
    }
    saveConfig();
}

// آپدیت حداکثر Requests/Second یک مدل مشخص. مقدار خالی/نامعتبر یعنی
// محدودیتی ثبت نشود (null).
export function updateModelRps(providerKey, modelName, maxRps) {
    const prov = configData.providers[providerKey];
    if (!prov) return;
    const model = (prov.models || []).find((m) => m.name === modelName);
    if (!model) return;
    const parsed = maxRps !== '' && !isNaN(parseFloat(maxRps)) && parseFloat(maxRps) > 0 ? parseFloat(maxRps) : null;
    model.maxRps = parsed;
    saveConfig();
}

// آپدیت Base URL یک پروایدر موجود.
export function updateProviderUrl(key, newUrl) {
    const prov = configData.providers[key];
    if (!prov) throw new Error('پروایدر پیدا نشد.');
    const url = newUrl.trim();
    if (!/^https:\/\//i.test(url)) {
        throw new Error('اندپوینت باید با https:// شروع شود.');
    }
    prov.url = url;
    saveConfig();
}

export function addApiKey(label, key) {
    const trimmedLabel = label.trim();
    const trimmedKey = key.trim();
    if (!trimmedLabel || !trimmedKey) {
        throw new Error('لطفاً برچسب کلید و خود کلید را وارد کنید.');
    }
    configData.api_keys.push({ label: trimmedLabel, key: trimmedKey });
    saveConfig();
}

export function deleteApiKey(index) {
    configData.api_keys.splice(index, 1);
    saveConfig();
}

export function exportConfig() {
    return {
        version: configData.version || '1.0',
        export_date: new Date().toISOString(),
        api_keys: configData.api_keys || [],
        backend_api_key: configData.backend_api_key || '',
        ...configData.providers,
    };
}

export function importConfig(jsonText) {
    const imported = JSON.parse(jsonText);
    if (!imported || typeof imported !== 'object') {
        throw new Error('ساختار فایل نامعتبر است.');
    }
    const next = emptyConfig();
    next.version = imported.version || '1.0';
    next.export_date = imported.export_date || new Date().toISOString();
    next.api_keys = Array.isArray(imported.api_keys) ? imported.api_keys : [];
    next.backend_api_key = typeof imported.backend_api_key === 'string' ? imported.backend_api_key : '';

    Object.keys(imported).forEach((k) => {
        if (RESERVED_KEYS.has(k)) return;
        next.providers[k] = migrateProvider(imported[k]);
    });

    configData = next;
    saveConfig();
}

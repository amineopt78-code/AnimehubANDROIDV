# خادم ترجمة AnimeHub

يحتاج Node 20 أو أحدث، وAnivexa يعمل على نفس الجهاز (المنفذ 4000). لا يحتاج `npm install`.

```bash
cd ~/AnimehubANDROIDV/server
termux-wake-lock
GEMINI_API_KEY='...' ADMIN_TOKEN='رمز طويل من اختيارك' node server.js
```

- لوحة الإدارة: http://127.0.0.1:4002/admin
- البيانات في `server/data/` (لا ترفعها إلى GitHub).
- ليستفيد مستخدمون آخرون: `HOST=0.0.0.0` على نفس الشبكة، أو خلف نفق HTTPS، ثم غيّر عنوان الخادم في إعدادات الترجمة داخل التطبيق.
- متغيرات اختيارية: `PORT`، `QUEUE_CONCURRENCY` (1-3)، `QUEUE_DELAY_MS`، `DATA_DIR`، `SUBDL_API_KEY`، `ANIMEWITCHER_FIREBASE_API_KEY`.
- `ANIMEWITCHER_FIREBASE_API_KEY`: مفتاح Firebase العام لمشروع مصدر الحلقات، يُضبط على الخادم فقط ولا يوضع في كود الواجهة. جلب السيرفرات يطابق أسماء AniList مع فهرس المصدر ثم يطابق رقم الحلقة مع `doc_id`.
- `SUBDL_API_KEY`: مفتاح SubDL للبحث عن ترجمة عربية جاهزة. ترتيب المصدر: Anivexa العربية، ثم SubDL العربية، ثم الترجمة الآلية عبر المحركات المضبوطة. إذا كان عنوان الأنمي ملتبساً أو رقم الحلقة غير مطابق، يتجاوز SubDL النتيجة بدلاً من اختيار ترجمة خاطئة.

## وضع الترجمة

- الافتراضي (دقيق): يبدأ بنموذج `gemini-3.8-flash`.
- السريع: يبدأ بنموذج `flash-lite`، وقد تكون جودته أقل. شغّله هكذا: `TRANSLATE_MODE=fast node server.js`

## سجل الأنميات

`GET/POST /api/anime/<AniList ID>`: الخادم يجلب البيانات من AniList وقوائم الحلقات من Anivexa بنفسه، ويحفظها في `data/anime/`. لا تُحفظ روابط الفيديو أو الترجمة.

## محركات الترجمة (كلها اختيارية، واحد يكفي)

| المتغير | المحرك |
|---|---|
| `GEMINI_API_KEY` | Google Gemini (الأساسي). `TRANSLATE_MODE=fast` يبدأ بـ flash-lite |
| `DEEPL_API_KEY` | DeepL API (المفاتيح المنتهية بـ `:fx` للخطة المجانية) |
| `DASHSCOPE_API_KEY` | Alibaba Qwen-MT. اختياري: `QWEN_BASE_URL` و`QWEN_MODEL` (الافتراضي `qwen-mt-flash`، منطقة سنغافورة) |

الأساسي والاحتياطي والتوزيع والمصطلحات تُضبط من `/admin`. زر «فحص المحركات» يرسل سطراً حقيقياً لكل محرك.
أسطر الكاريوكي والرسومات في ASS تبقى كما هي.

## إدارة Anivexa

أوقف Anivexa الذي شغلته يدوياً، ثم:

```
ANIVEXA_DIR=$HOME/old/anivexa-original node server.js
```

- يشغّل الخادم Anivexa بالأمر `node server.js` (غيّره بـ `ANIVEXA_CMD`) على `ANIVEXA_PORT=4000`.
- Ctrl+C يوقف الاثنين. التشغيل والإيقاف وإعادة التشغيل والفحص من `/admin`.
- يعاد التشغيل تلقائياً عند التوقف أو التعليق أو تجاوز `ANIVEXA_MAX_RSS_MB=700`، بحد 3 مرات في 10 دقائق.
- `ANIVEXA_PREVENTIVE_HOURS` إعادة تشغيل وقائية (معطلة افتراضياً)، و`ANIVEXA_AUTOSTART=false` يمنع التشغيل التلقائي.
- Anivexa الذي لم يشغّله الخادم لا يُقتل أبداً.

## SubDL

- المسار: `POST /api/subdl` بالجسم `{"title":"Dragon Ball","titles":[],"year":1986,"episode":101}`.
- التشغيل: `SUBDL_API_KEY='...' node server.js`، ويظهر عند الإقلاع `SubDL: مضبوط`.
- الخادم على جهاز آخر: شغّله بـ `HOST=0.0.0.0` أو خلف HTTPS، وضع عنوانه في التطبيق (لا `127.0.0.1`).
- المسار لا يطلب مصادقة، فكل من يصل إلى الخادم يستهلك حصتك من SubDL.

## مكتبة الترجمات المركزية

رفع موسم كامل من `/admin`:

1. أدخل ADMIN_TOKEN ثم «دخول».
2. في «استيراد ترجمات جاهزة» ابحث عن الأنمي واختر الموسم الصحيح (كل موسم أو فيلم أو OVA مدخل مستقل في AniList).
3. اختر المصدر، ثم ملف ZIP (فك RAR/7z أولاً)، ثم «معاينة».
4. راجع العناصر المعلّمة «يحتاج مراجعة»: صحح الرقم وحدد المربع. غير المحدد لا يُستورد.
5. «تأكيد الاستيراد».

الحدود: ZIP ‏64MB، و1500 ملف ترجمة، و8MB للملف، و300MB بعد الفك.

**لكي تصل الترجمات إلى كل المستخدمين:** شغّل الخادم على عنوان HTTPS عام، وعرّف في GitHub متغير المستودع `ANIMEHUB_SERVER_URL` بهذا العنوان ثم أعد بناء APK. من دونه يبقى العنوان الافتراضي `127.0.0.1:4002` (هاتف Termux نفسه فقط).

المصادر في `server/sources/` (ملف لكل مصدر). Mirai وAnime-Arab-Sub يدويان، وConan-Arabic آلي بعد تأكيد حق إعادة التوزيع.

## الكاش السحابي (Cloudflare)

التطبيق ← هذا الخادم ← (المخزن المحلي ثم Worker ثم المصادر). بدون الإعداد يعمل الخادم كما كان.

- `worker/worker.js`: واجهة API محمية بسر واحد `CACHE_API_KEY`. لا يوجد أي مفتاح R2 أو D1 (الربط داخل Cloudflare).
- D1: الفهرس. R2: الملفات في `subtitles/{anilistId}/{episode}/ar/{sha256}.ass|srt`.
- جدول `episode_servers` و`episode_server_fetches` يخزنان روابط PD/MF/MF2 ونتيجة آخر فحص بصورة مستقلة؛ لا يتغير جدول `subtitles`.
- مزود الملفات في `worker/storage.js`. متغير المستودع `CACHE_STORAGE=d1` يحفظها مضغوطة داخل D1 دون R2.
- عند بلوغ الحدود: يتوقف الرفع (507) وتبقى القراءة. الافتراضي: R2 ‏8GB، D1 ‏400MB، و100000 رفع شهرياً (`MAX_STORAGE_BYTES` و`MAX_UPLOADS_MONTH`).
- الحدود تعمل على ما يمر عبر الـ Worker فقط. لا تجعل الـ bucket عاماً. R2 يُفوتر ما يتجاوز حصته، وباقي ملفاتك في الحساب تشاركه الحصة.

### النشر (GitHub Actions، لأن wrangler لا يعمل على Termux)

أسرار المستودع: `CLOUDFLARE_API_TOKEN` (صلاحيات Workers Scripts وD1 وR2: Edit)، `CLOUDFLARE_ACCOUNT_ID`، `CACHE_API_KEY`.
يبدأ النشر `Deploy subtitle cache` عند دفع تغييرات `server/worker/`. بعد إضافة الأسرار أعد تشغيله من Actions بـ Re-run all jobs. ثم شغّل الخادم:

```
CACHE_WORKER_URL=https://animehub-cache.NAME.workers.dev CACHE_API_KEY=... node server.js
```

من لوحة الإدارة «الكاش السحابي»: عرض وبحث وحذف وإعادة رفع، وإحصائيات الاستهلاك، و«رفع المكتبة المحلية».

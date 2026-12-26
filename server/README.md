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
- متغيرات اختيارية: `PORT`، `QUEUE_CONCURRENCY` (1-3)، `QUEUE_DELAY_MS`، `DATA_DIR`، `SUBDL_API_KEY`.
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

## الكاش السحابي (Firebase)

التطبيق ← الخادم ← (المخزن المحلي ثم Firebase ثم المصادر). بدون الإعداد يعمل الخادم كما كان.

- الفهرس: Firestore، مجموعة `subtitles`، مستند لكل حلقة `{anilistId}_{episode}_ar`.
- الملفات: Storage في `subtitles/{anilistId}/{episode}/ar/{sha256}.ass|srt`.
- ما رفعه المدير لا تستبدله ترجمة آلية أو مجلوبة من مزود.

الإعداد:

1. أنشئ مشروع Firebase، وفعّل Firestore وStorage. Storage يتطلب خطة Blaze (اضبط تنبيه ميزانية). الحصة المجانية للـ bucket الجديد في US-CENTRAL1 وUS-EAST1 وUS-WEST1 فقط.
2. Project settings ← Service accounts ← Generate new private key. احفظ الملف خارج مجلد المشروع.
3. من مجلد `server`: `npm install` (مكتبة Firebase تتطلب Node 22 أو أحدث؛ تأكد بـ `npm ls firebase-admin` أنها ثُبتت)
4. انشر القواعد من جذر المستودع: `npx firebase-tools deploy --only firestore:rules,storage --project PROJECT_ID`
5. شغّل:

```
GOOGLE_APPLICATION_CREDENTIALS=$HOME/keys/animehub.json FIREBASE_STORAGE_BUCKET=PROJECT_ID.firebasestorage.app node server.js
```

`SUBDL_PER_MINUTE` (الافتراضي 60): حد عمليات البحث الجديدة لكل عنوان IP. خلف نفق HTTPS يشترك الجميع في عنوان واحد، فارفعه عند الحاجة.

من لوحة الإدارة «الكاش السحابي»: عرض وبحث وحذف وإعادة رفع وإحصائيات، و«رفع المكتبة المحلية» لنقل الترجمات المحفوظة سابقاً.

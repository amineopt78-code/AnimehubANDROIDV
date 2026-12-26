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

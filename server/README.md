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
- متغيرات اختيارية: `PORT`، `QUEUE_CONCURRENCY` (1-3)، `QUEUE_DELAY_MS`، `DATA_DIR`.

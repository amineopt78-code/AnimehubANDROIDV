# AnimeHub Android

تطبيق Android مبني باستخدام Vite + Capacitor. يقرأ بيانات الأنمي مباشرة من مستودع GitHub العام ولا يحتاج إلى GitHub Token داخل التطبيق.

## المتطلبات
- Node.js 20+
- Android Studio
- Android SDK

## التشغيل محلياً
```bash
npm install
npm run start
```

## إنشاء مشروع Android
```bash
npm run build
npx cap add android
npx cap sync android
npx cap open android
```

من Android Studio اختر Build > Build Bundle(s) / APK(s) > Build APK(s).

## مصدر المكتبة
`https://raw.githubusercontent.com/amineopt78-code/Amine./main/library.json`

## ملاحظات
- التطبيق يتطلب الإنترنت.
- المفضلة محفوظة محلياً على الجهاز.
- مشغل HLS يعتمد على hls.js أو دعم HLS الأصلي في الجهاز.
- لا تضع GitHub Token أو أي سر داخل ملفات التطبيق.
- صلاحية تشغيل الروابط الخارجية وسياسات CORS ومصدر الفيديو تحتاج اختباراً على أجهزة فعلية.

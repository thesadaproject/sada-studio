<div dir="rtl">

<p align="center">
  <img src="src/renderer/src/assets/sada-mark-or.svg" alt="صدى" width="96">
</p>

<h1 align="center">صدى ستوديو · Sadā Studio</h1>

<p align="center">
  تطبيق البثّ الخاص بـ<a href="https://github.com/thesadaproject/sada">صدى</a>: حاسوب المسجد المزوَّد بكاميرا
  يتحوّل إلى بثّ مباشر للخطبة والدروس، دون أن يبقى أحد خلف الكاميرا.
</p>

<p align="center">
  <a href="https://github.com/thesadaproject/sada-studio/actions/workflows/ci.yml"><img src="https://github.com/thesadaproject/sada-studio/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-E2C27A" alt="License: AGPL-3.0"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <b>العربية</b>
</p>

---

يعمل «صدى ستوديو» على حاسوب المسجد، بجوار الكاميرا والميكروفون. تقرنه مرّة واحدة بنسختك من «صدى»، ثم
ينتظر: وحين يبدأ الجدول (أو أحد المستخدمين من لوحة الإدارة) بثًّا مباشرًا، يبثّ إلى «صدى» الذي يرسله بدوره
إلى فيسبوك أو يوتيوب أو أي وجهة RTMP، ويسجّله ويُعدّ التفريغ النصّي والمقاطع القصيرة. وعند انتهاء البثّ
يعود إلى وضع الانتظار.

يغني عن OBS في المساجد التي تستخدم النسخة المستضافة من «صدى»: لا إعداد ولا تشغيل يدوي.

## المزايا

- **الاقتران برمز**: أدخل عنوان نسختك من «صدى»، ثم اكتب الرمز الظاهر في لوحة الإدارة. هذا كل الإعداد.
- **دون تدخّل**: يبدأ مع الحاسوب، ولا يبثّ إلا حين يأمر «صدى» ببثّ مباشر، ويجهّز الكاميرا قبل الموعد
  المجدول بوقت قصير.
- **بثّ يدوي**: ابدأ خطبة أو درسًا أو محاضرة خارج الجدول، بعنوان تختاره. ولا يقطع موعد مجدول بثًّا يدويًّا.
- **بثّ واحد لكل مسجد**: إن كان OBS أو جهاز آخر يبثّ بالفعل، يُرفض «ستوديو»؛ ويمكن للمدير أن يتولّى
  البثّ من لوحة الإدارة.
- **سلامة الحاسوب**: الكاميرا، والميكروفون، والسكون، وتسجيل الدخول التلقائي، وساعات تحديث Windows.
  تأتي كل مشكلة مع حلّها، ويرسل «صدى» بريدًا إلى المسجد إن بقي عطل دون إصلاح.
- **متين**: نسخة واحدة قيد التشغيل، وأيقونة في شريط المهام، واستعادة بعد الأعطال، وإعادة اتصال تلقائية
  عند عودة الشبكة أو الكاميرا.
- **تحديثات تلقائية**، لا تحدث أثناء البثّ ولا قبل موعد مجدول مباشرةً.

## التنزيل

مثبّتات Windows وmacOS وLinux في صفحة [الإصدارات](https://github.com/thesadaproject/sada-studio/releases).
يحتاج «ستوديو» إلى نسخة من «صدى» يقترن بها: مستضافة ذاتيًّا ([sada](https://github.com/thesadaproject/sada))
أو النسخة المستضافة.

## التطوير

يتطلّب Node.js 22.

</div>

```bash
npm ci
npm run mock                                          # mock Sadā server on http://127.0.0.1:8787
SADA_STUDIO_INSTANCE=http://127.0.0.1:8787 npm run dev  # app with hot reload, paired to the mock
npm run lint && npm run typecheck && npm test
```

<div dir="rtl">

دون كاميرا (WSL أو التكامل المستمر)، اضبط `SADA_STUDIO_FAKE_MEDIA=1`.

البنية: `src/core/` (الاقتران، وآلة حالات الكشك، وفحوص السلامة، وعميل الواجهة البرمجية)، و`src/main/`
(النافذة، وأيقونة الشريط، وتخزين الأجهزة، والمحدّث)، و`src/renderer/` (واجهة React)، و`scripts/` (الخادم
التجريبي، والأيقونات)، و`tests/`. عقد الخادم موثّق في
[`docs/studio-devices.md`](https://github.com/thesadaproject/sada/blob/main/docs/studio-devices.md)
في مستودع «صدى».

بناء المثبّتات ونشر التحديثات: [`docs/releasing.md`](docs/releasing.md).

## شكر وتراخيص الطرف الثالث

- **تلاوة — Tilawa** ([`@tilawa/core`](https://github.com/yazinsai/tilawa) من تطوير yazinsai، برخصة MIT): محرّك تتبّع التلاوة القرآنية محليًّا دون اتصال بالإنترنت.
- **أوزان النموذج الصوتي لتلاوة**: مرخّصة تحت [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)، ومدرّبة على مجموعات بيانات تلاوة قرآنية عامة تشمل **tlog** (`tarteel-ai/tlog` من ترتيل، برخصة CC BY 4.0) وغيرها كما هو مفصّل في ملف `NOTICE.md` التابع لحزمة `@tilawa/core`.
- **تنزيل — Tanzil** ([tanzil.net](https://tanzil.net)): النصّ القرآني بالرسم العثماني المعروض أسفل البثّ، ومنه اشتُقّ المرجع الصوتي.
- **خطّ أميري قرآن — Amiri Quran** ([aliftype/amiri](https://github.com/aliftype/amiri)، برخصة SIL Open Font License 1.1): خطّ النصّ القرآني على الشاشة، وهو مدمج في التطبيق.
- **الترجمة الفرنسية لمعاني القرآن** للأستاذ محمد حميد الله، تُجلب من خادم «صدى» الخاصّ بالمسجد (غير مضمّنة في التطبيق).
- **ONNX Runtime** ([`microsoft/onnxruntime`](https://github.com/microsoft/onnxruntime)، برخصة MIT): تشغيل الاستدلال محليًّا على الجهاز.

## الترخيص

[GNU AGPL-3.0](LICENSE)، مثل «صدى». يمكنك استخدام «ستوديو» وتعديله وإعادة توزيعه؛ وإن وزّعت نسخة
معدّلة منه، وجب نشر شيفرتها المصدرية بالترخيص نفسه.

</div>

# Talaat — لعبة ورق جماعية (2–8 لاعبين)

تطبيق ويب متعدد اللاعبين باللغة العربية (RTL) مع مزامنة فورية عبر Server-Sent Events (SSE)، بحيث يرى كل لاعب أوراقه وكرت الأكشن الخاص به سرياً على شاشته فقط.

## التشغيل

يتطلب Python 3.10+ مع Flask (مثبت مسبقاً في البيئة):

```powershell
cd C:\Users\itala\.gemini\antigravity\scratch\sabaa-cards
python app.py
```

ثم افتح المتصفح على: `http://127.0.0.1:5050`

> **للتجربة الفردية:** يمكنك فتح عدة تبويبات في المتصفح والانضمام بنفس كود الغرفة (كل تبويب يحتفظ بجلسته الخاصة عبر `sessionStorage`)، أو إضافة روبوتات (Bots) داخل الغرفة.

## الاختبارات

```powershell
python -m unittest discover -s tests -v
```

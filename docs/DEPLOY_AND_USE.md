# راهنمای راه‌اندازی رایگان و ساخت نسخه آماده برای دوستان (TelegramEngFix)

این راهنما در ۳ مرحله کوتاه توضیح می‌دهد چطور سرور رایگان خود را روی **Vercel** (و در صورت تمایل **Netlify** به عنوان پشتیبان) بالا بیاورید و فایل پرتابل بدون‌نصب `TelegramEngFix.exe` را برای دوستانتان بسازید.

---

## مرحله ۱ — دیپلوی رایگان سرور میانی روی Vercel (بدون کارت بانکی)

1. پوشه پروژه را روی یک مخزن خصوصی (Private) در **GitHub** آپلود کنید.
2. وارد [vercel.com](https://vercel.com) شوید و با اکانت GitHub وارد شوید (پلن Hobby کاملاً رایگان است).
3. روی **Add New → Project** کلیک کنید و مخزن پروژه را انتخاب کنید.
4. در بخش **Root Directory** پوشه `server` را انتخاب کنید.
5. در بخش **Environment Variables** این متغیرها را اضافه کنید:

| متغیر | توضیح | مثال |
| :--- | :--- | :--- |
| `APP_TOKENS` | یک رمز قوی و خصوصی (بین اپ دوستان و سرور) | `my-secret-pass-9876` |
| `PROVIDER_ORDER` | ترتیب اولویت ارائه‌دهندگان (جداشده با کاما) | `groq,gemini,openrouter,openai` |
| `GROQ_API_KEYS` | یک یا چند کلید Groq (بسیار سریع و رایگان) | `gsk_xxx,gsk_yyy` |
| `GEMINI_API_KEYS` | یک یا چند کلید Google Gemini | `AIzaSy_xxx,AIzaSy_yyy` |
| `OPENROUTER_API_KEYS` | یک یا چند کلید OpenRouter (اختیاری) | `sk-or-xxx` |
| `OPENAI_API_KEYS` | یک یا چند کلید OpenAI (اختیاری) | `sk-proj-xxx` |
| `DEEPSEEK_API_KEYS` | یک یا چند کلید DeepSeek (اختیاری) | `sk-xxx` |

> **نکته Failover خودکار:** می‌توانید فقط یک ارائه‌دهنده یا همزمان چندین ارائه‌دهنده و چندین کلید (جداشده با `,`) وارد کنید. اگر کلید یا ارائه‌دهنده اول محدود شد یا خطا داد، سرور در همان لحظه خودکار سراغ بعدی می‌رود.

6. روی **Deploy** کلیک کنید. آدرسی شبیه `https://telegram-eng-fix.vercel.app` دریافت می‌کنید.
7. برای تست، آدرس `https://telegram-eng-fix.vercel.app/api/health` را در مرورگر باز کنید؛ باید `{ "ok": true, "providersConfigured": ... }` برگرداند.

### (اختیاری) افزودن پشتیبان رایگان روی Netlify
اگر می‌خواهید در صورت اختلال احتمالی اینترنت روی Vercel، اپ خودکار به سرور دوم سوییچ کند:
1. در [netlify.com](https://www.netlify.com) مخزن را وصل کنید و **Base directory** را روی `server` بگذارید.
2. همان Environment Variableها را وارد کنید و دیپلوی کنید تا آدرس دومی مثل `https://your-app.netlify.app` بگیرید.

---

## مرحله ۲ — ساخت فایل تک‌فایل پرتابل `TelegramEngFix.exe` برای دوستان

1. از فایل `windows/local_secrets.example.py` یک کپی با نام `windows/local_secrets.py` بسازید (این فایل در `.gitignore` است و هرگز در گیت‌هاب آپلود نمی‌شود) و آدرس سرور + `APP_TOKENS` را داخل آن بگذارید:
   ```python
   EMBEDDED_ENDPOINTS = [
       "https://your-project.vercel.app",
       # "https://your-backup.netlify.app",
   ]

   EMBEDDED_APP_TOKEN = "my-secret-pass-9876"
   ```
2. در PowerShell اسکریپت ساخت را اجرا کنید:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\windows\build_exe.ps1
   ```
3. فایل نهایی و مستقل در مسیر `windows/dist/TelegramEngFix.exe` ساخته می‌شود.

---

## مرحله ۳ — پیام کوتاه برای ارسال همراه فایل به دوستان (ویندوز)

> فقط فایل `TelegramEngFix.exe` رو دانلود کن و روش دبل‌کلیک کن (هیچ نصبی نمی‌خواد).
> بعدش هر وقت تلگرام رو باز کنی، یه دکمه آبی ✨ کنار کادر تایپ ظاهر میشه.
> متن انگلیسیت رو بنویس، یه بار روی ✨ کلیک کن (یا `Ctrl + Shift + G` بزن)، نسخه اصلاح‌شده رو ببین و با یه کلیک روی **«اعمال»** جایگزینش کن!

---

## مرحله ۴ — ساخت و انتشار نسخه‌های جدید اندروید (با آپدیت خودکار از گیت‌هاب)

نسخه اندروید به صورت **تک‌فایل یونیورسال** (سازگار با **اندروید ۶ تا ۱۵+** و تمام پردازنده‌های ۳۲ و ۶۴ بیتی) ساخته می‌شود.

### ساخت نسخه جدید روی سیستم خودت:
1. شماره نسخه را در فایل `android/version.properties` افزایش بده (مثلاً `VERSION_NAME=1.1.0` و `VERSION_CODE=10100`).
2. اسکریپت ساخت را اجرا کن:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\android\build_apk.ps1
   ```
   *(فایل امضای `android/release.keystore` به صورت خودکار ساخته و حفظ می‌شود — در `.gitignore` است — تا آپدیت‌های بعدی بدون نیاز به حذف نسخه قبلی روی گوشی دوستان جایگزین شوند!)*
3. فایل خروجی در `android/dist/FixUrEnglish-v1.1.0.apk` ساخته می‌شود.

### انتشار آپدیت در GitHub Releases (تا دوستانت خودکار باخبر شوند):
1. در گیت‌هاب به بخش **Releases → Draft a new release** برو.
2. یک Tag هم‌نام نسخه بساز (مثلاً `v1.1.0`).
3. متن تغییرات نسخه جدید (Changelog) را در توضیحات Release بنویس — **دقیقاً همین متن داخل پنجره آپدیت برنامه به دوستانت نمایش داده می‌شود**.
4. فایل `FixUrEnglish-v1.1.0.apk` را به Release پیوست (Attach) و منتشر کن.
5. از آن لحظه به بعد، دوستانت با باز کردن برنامه یا زدن دکمه **«بررسی آپدیت»**، تغییرات نسخه جدید را می‌بینند و با یک لمس دانلود و جایگزین می‌کنند.

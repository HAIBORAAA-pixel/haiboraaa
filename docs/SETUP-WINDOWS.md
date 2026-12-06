# التشغيل على Windows 11 — خطوة بخطوة

كل مرحلة لها اختبار نجاح. لا تنتقل للتالية قبل نجاح السابقة. **لا تُرسل في المحادثة** محتوى `.env` أو أي API key.

## 0) المتطلبات
- **Node.js 22 LTS (≥ 22.22.2)** أو Node 24 — نفس النسخة تشغّل OmniRoute (يشترط `>=22.22.2 <23 || >=24 <27`).
- Git.

فحص سريع في PowerShell:
```powershell
node --version; npm --version; git --version
nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv
Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*" -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -match "AutoCAD|SOLIDWORKS" } | Select-Object DisplayName, DisplayVersion
```
أرسل لي الناتج (بدون مفاتيح) — نسخ AutoCAD/SolidWorks ضرورية لمرحلة CAD.

## 1) تشغيل الـBackend ومشاهدة الديمو (بدون أي مفتاح)
```powershell
git clone https://github.com/HAIBORAAA-pixel/haiboraaa.git
cd haiboraaa\backend
npm install
npm test          # يجب أن تكون النتيجة: pass 24, fail 0
npm run demo      # افتح http://127.0.0.1:4319
```
الديمو يشغّل المحرك الحقيقي مع مزودَين **محاكيَين**: ستشاهد نفاد الحصة والتحويل والمراجعة والتصحيح. قاعدة بياناته منفصلة (`data/demo.db`).

## 2) الإعداد الحقيقي
```powershell
copy .env.example .env                                   # ثم عدّل OFFICE_OWNER_TOKEN لقيمة عشوائية طويلة
copy config\providers.example.json config\providers.json
npm run doctor                                           # يعرض لكل مزود: مسموح/مرفوض ولماذا، ومتاح أم لا
npm start                                                # http://127.0.0.1:4319
```
`.env` و`config/providers.json` مستبعدان من Git.

## 3) OmniRoute + مزود مجاني (Groq)
1. `npm install -g omniroute` ثم `omniroute` → لوحة التحكم على `http://localhost:20128`.
2. أنشئ مفتاح Groq مجاني من `https://console.groq.com/keys` (الخطة المجانية لا تتطلب وسيلة دفع وترد بـ 429 عند تجاوز الحد — هذا ما يعتمد عليه كتالوج OmniRoute) واربطه في لوحة OmniRoute.
3. أنشئ API key داخل لوحة OmniRoute وضعه في `.env` كـ `OMNIROUTE_API_KEY`.
4. **فعّل الوضع الصارم** من الإعدادات (أو `PUT /api/settings` بـ `{"freeAccessPolicy":"strict"}`).
5. **لا تضبط** `OMNIROUTE_AUTO_FREE_FALLBACK_TO_FULL_POOL=true` أبدًا.
6. اختبار:
   ```powershell
   $h = @{ Authorization = "Bearer $env:OMNIROUTE_API_KEY" }
   $b = '{"model":"auto/chat:free","messages":[{"role":"user","content":"Say OK"}]}'
   $r = Invoke-WebRequest -Uri http://localhost:20128/v1/chat/completions -Method Post -Headers $h -ContentType "application/json" -Body $b
   $r.Headers["X-OmniRoute-Provider"]; $r.Headers["X-OmniRoute-Model"]
   ```
7. فقط بعد نجاح ما سبق: في `config/providers.json` اجعل `"freeVerified": true` لمزود `omniroute`، ثم `npm run doctor` يجب أن يُظهر `ALLOWED`.

## 4) Gemini (اختياري — بعد تحققك اليدوي فقط)
OmniRoute في الوضع الصارم **يستبعد Gemini** (لا يضمن الكتالوج توقفًا عند الحد). لذلك يوجد مزود مباشر `gemini-direct` مُعطَّل افتراضيًا:
1. ادخل `https://aistudio.google.com/api-keys` وأنشئ مفتاحًا → `.env` كـ `GEMINI_API_KEY`.
2. في `https://aistudio.google.com/projects` تأكد أن *Billing Tier* لمشروع المفتاح = **Free** ولا يوجد حساب فوترة مربوط.
3. راجع حدودك في `https://aistudio.google.com/rate-limit`.
4. اعلم أن بيانات الـFree tier قد تُستخدم لتحسين منتجات Google (المهام `local-only` لا تُرسل له أبدًا).
5. بعدها فقط: `"enabled": true, "freeVerified": true` لـ `gemini-direct`.

اشتراك **Google AI Plus لا يعطي API key** ولا يُعتبر API مجانيًا.

## 5) llama.cpp (الاحتياطي المحلي — وإلزامي للمهام الشخصية)
1. حمّل build ويندوز CUDA من `https://github.com/ggml-org/llama.cpp/releases` (ملف `...bin-win-cuda-...zip` مع ملف `cudart` المطابق).
2. اختيار الموديل لـ **4GB VRAM**: موديل Instruct بحجم **3–4B بصيغة Q4_K_M (≈2–2.6GB)** يدخل كاملًا في الـGPU. موديل 7–8B بـ Q4_K_M (≈4.5–5GB) يحتاج تحميلًا جزئيًا (`-ngl` أقل) وسيكون أبطأ. ابدأ بالصغير وقِس السرعة.
3. التشغيل (slot واحد مشترك بين كل الموظفين):
   ```powershell
   .\llama-server.exe -m C:\models\your-model-Q4_K_M.gguf --host 127.0.0.1 --port 8080 -ngl 99 -c 8192 -np 1 --alias local
   ```
4. `npm run doctor` → `llamacpp ... ALLOWED reachable=yes`.

## 6) Claude Desktop عبر MCP (اختبار القبول #11 اليدوي)
1. انسخ `config\claude_desktop_config.example.json` إلى `%APPDATA%\Claude\claude_desktop_config.json` (أو ادمجه مع الموجود) وعدّل المسار المطلق لـ `server.js`.
2. أعد تشغيل Claude Desktop. يجب أن تظهر أدوات `office-studio`.
3. اطلب منه: «استخدم get_company_status» ثم «أنشئ مهمة بحث عن …». تأكد في لوحة المراقبة أن المهمة ظهرت بـ `createdBy = mcp:claude-desktop`.
4. جرّب: «اقرأ الذاكرة الشخصية personal/owner» → يجب أن يُرفض.
5. صلاحيات العميل في `config/mcp-clients.json` (انسخ من المثال).

## 7) أوامر مفيدة
```powershell
npm run status
node src/cli.js request "قارن بين 3 موديلات GGUF مناسبة لكارت 4GB"
node src/cli.js task <task_id>          # الحالة + checkpoints + ملخص التسليم
```
موافقات المالك (حذف، نشر، مزود مدفوع، تغيير صلاحيات…):
```powershell
$o = @{ "x-owner-token" = "<OFFICE_OWNER_TOKEN>" }
Invoke-RestMethod http://127.0.0.1:4319/api/approvals?status=pending
Invoke-RestMethod -Method Post -Headers $o -ContentType application/json -Body '{"approve":true}' http://127.0.0.1:4319/api/approvals/<id>/decision
```

# Phase 0 — تقرير الفحص الواقعي (Project Audit)

**تاريخ الفحص:** 2026-12-06 · **الفرع:** `arena/50dbeb27-haiboraaa` · **Commit الأساس:** `b218ad4`

> القاعدة: لا شيء يُعتبر موجودًا دون فحص الكود، ولا تكامل يُعتبر ناجحًا دون اختبار.

## 1. مستودع `HAIBORAAA-pixel/haiboraaa` (قبل هذا العمل)

| البند | النتيجة الفعلية |
|---|---|
| عدد الملفات | **ملف واحد فقط**: `README.md` (المحتوى: `# haiboraaa`) |
| عدد الـ commits | 1 (`Initial commit`) |
| كود Office Studio 3D | **غير موجود في هذا المستودع** |
| مستودعات أخرى للحساب | لا يوجد (الحساب لديه هذا المستودع فقط) |
| نسخة OmniRoute خاصة بالمستخدم (fork) | **غير موجودة** على GitHub (`HAIBORAAA-pixel/OmniRoute` → 404) |

**الاستنتاج:** لم يكن هناك أي كود سابق يمكن الحفاظ عليه أو تكراره هنا. إن كان لديك مشروع Office Studio 3D على جهازك (Three.js مثلًا)، فهو لم يُرفع بعد. لذلك بُني الـBackend الجديد **كخدمة مستقلة** ذات API واضح، تستطيع واجهة 3D الحالية (أيًّا كانت) الاتصال بها دون إعادة كتابتها. ارفع مشروع الواجهة لاحقًا وسأربطه بها في Phase 13.

## 2. فحص OmniRoute (`cheaper-inference/OmniRoute`)

فُحص الكود المصدري مباشرة (clone بعمق 1، commit `6c22a65`، 2026-12-06):

| الخاصية | الحالة | الدليل في الكود |
|---|---|---|
| الإصدار | `3.8.56` (npm المنشور: `3.8.54`) | `package.json` |
| Node المطلوب | `>=22.22.2 <23` أو `>=24 <27` | `engines` |
| الترخيص | MIT | `LICENSE` |
| واجهة OpenAI-compatible موحدة | ✅ `http://localhost:20128/v1` | README |
| استراتيجيات `fill-first`, `context-relay`, `priority`, `quota-weighted` … (22) | ✅ موجودة | README §routing-strategies |
| `STRICT_ZERO_COST` | ✅ موجود لكنه **مُعطَّل افتراضيًا** — يُفعَّل بـ `PUT /api/settings {"freeAccessPolicy":"strict"}` | `docs/routing/STRICT_ZERO_COST.md`، `strictZeroCostFilter.ts` |
| موديلات `auto/<category>:free` | ✅ (`coding`, `reasoning`, `vision`, `chat`, `multimodal`) — تفشل بأمان بـ HTTP 503 عند عدم وجود موديل مجاني | `docs/routing/AUTO-COMBO.md` |
| ترويسة الموديل الفعلي | ✅ `X-OmniRoute-Model` و`X-OmniRoute-Provider` | `src/shared/constants/headers.ts` |
| llama.cpp كمزود محلي | ✅ `llama-cpp` (افتراضي `http://127.0.0.1:8080/v1`) | `src/shared/constants/providers/local.ts` |
| خطر مهم | ⚠️ `OMNIROUTE_AUTO_FREE_FALLBACK_TO_FULL_POOL=true` يُلغي فلتر `:free` — **يجب ألا يُفعَّل** | AUTO-COMBO.md |

### نتيجة حاسمة عن Gemini داخل OmniRoute
في كتالوج OmniRoute (`freeModelCatalog.data.ts`) موديلات Gemini المجانية مُصنَّفة `recurring-uncapped` **بدون** `hardStopGuaranteed: true`. بالتالي عند تفعيل `STRICT_ZERO_COST` **سيستبعد OmniRoute موديلات Gemini** (`freeAccessExclusion: no-hard-stop`). أما Groq (`gpt-oss-120b`, `gpt-oss-20b`, `qwen3.8-27b`) فمُعلَّم `hardStopGuaranteed: true` (يرد بـ 429 عند تجاوز الحد، ولا توجد وسيلة دفع في الخطة المجانية حسب الأدلة المذكورة في الكود).

**القرار:** Groq عبر OmniRoute (strict) هو المزود المجاني الأول المقترح؛ Gemini يُضاف **كمزود مباشر منفصل** في Office Studio، مُعطَّل افتراضيًا، ولا يُفعَّل إلا بعد تحققك اليدوي (القسم 3).

## 3. Google AI Studio / Gemini — ما تم التحقق منه وما لم يتم

من توثيق Google الرسمي (صفحتا Billing وRate limits، تمت قراءتهما اليوم):
- الـ **Free tier** = مشروع نشط **بدون ربط حساب فوترة**. الانتقال للمدفوع يتطلب ربط Billing Account والدفع المسبق (حد أدنى 5$).
- الحدود تُطبَّق **لكل مشروع** وليس لكل مفتاح، وRPD يُعاد ضبطه منتصف الليل بتوقيت المحيط الهادئ.
- في الـ Free tier قد تُستخدم البيانات لتحسين منتجات Google → **لا ترسل بيانات شخصية** (المهام `local-only` لا تذهب إليه أبدًا — مُختبَر).
- **اشتراك Google AI Plus ≠ API مجاني.** هو اشتراك تطبيق، ولا يعطي مفتاح API.

**لم يتم التحقق منه (يحتاج تدخلك؛ لا أستطيع الدخول لحسابك):**
1. الدخول إلى https://aistudio.google.com/ وإنشاء API key.
2. التأكد في صفحة **Projects** أن عمود *Billing Tier* = **Free** (لا "Set up billing" مُكتمل).
3. رؤية حدودك الفعلية في https://aistudio.google.com/rate-limit.

## 4. المزودات الأخرى
| المزود | الحالة |
|---|---|
| Claude Desktop | **لا يتحول إلى API مجاني.** تم بناء Office Studio MCP Server ليتصل به Claude Desktop كعميل (قراءة الحالة، إنشاء مهام، مراجعة مستقلة). |
| ChatGPT Free | لا يوجد API رسمي مجاني من الاشتراك المجاني؛ لن يُستخدم عبر cookies أو جلسات متصفح. يمكن لاحقًا عبر تكاملات رسمية فقط. |
| llama.cpp | مدعوم كمزود `local` (احتياطي أخير، وإلزامي للمهام الشخصية `local-only`). |

## 5. جهازك (من المواصفات المرسلة — لم يُفحص فعليًا بعد)
i7-10850H · 32GB RAM · Quadro T2000 Max-Q **4GB VRAM** · SSD 535GB (المستخدم 356GB).
أثر ذلك على التصميم: موديل محلي **واحد** مشترك (`maxConcurrency: 1`)، وجدولة توقف بدء مهام جديدة عند انخفاض الذاكرة الحرة، و`nvidia-smi` لقراءة VRAM. سكربت PowerShell للفحص الفعلي في `docs/SETUP-WINDOWS.md`.

## 6. ما تم بناؤه في هذه الجولة
راجع `docs/ARCHITECTURE.md` (مصفوفة Implemented / Experimental / Planned / Missing) و`backend/README` في الـREADME الرئيسي.

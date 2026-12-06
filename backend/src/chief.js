// Chief Intelligence (Arena AI Agent): understands owner requests, routes them to the right engine
// (company / study / work / engineering / computer), decomposes them into verifiable steps and
// creates tasks. Planning uses the gateway, so it obeys the same zero-cost policy as everyone else.
import { CHIEF } from "./policy.js";

const TASK_TYPES = ["coding", "research", "analysis", "creative", "writing", "data", "math", "qa", "business", "study", "exam", "engineering", "cad", "general"];

const ROUTES = [
  { engine: "engineering", taskType: "engineering", re: /(autocad|solidworks|dxf|dwg|sketch|extrude|revolve|shaft|drawing|cad|أوتوكاد|سوليد|رسم هندسي|مسقط)/i },
  { engine: "study", taskType: "study", re: /(exam|lecture|study|homework|assignment|quiz|tutor|امتحان|محاضرة|مذاكرة|واجب|شرح)/i },
  { engine: "computer", taskType: "general", re: /(open (the )?(app|program|window)|click|desktop|screen|افتح البرنامج|الشاشة)/i },
  { engine: "company", taskType: "coding", re: /(code|bug|function|api|script|refactor|test suite|برمجة|كود)/i },
  { engine: "company", taskType: "research", re: /(research|compare|analy[sz]e|بحث|قارن|حلل)/i },
  { engine: "company", taskType: "data", re: /(calculate|compute|statistics|spreadsheet|احسب|حساب)/i },
  { engine: "company", taskType: "creative", re: /(design|logo|post|article|content|تصميم|مقال|محتوى)/i },
];

export class Chief {
  constructor({ gateway, agents, engine, audit }) {
    Object.assign(this, { gateway, agents, engine, audit });
  }

  /** Cheap deterministic first-pass routing (no tokens). The LLM plan can refine taskType. */
  route(text) {
    const hit = ROUTES.find((r) => r.re.test(text));
    return hit ? { engine: hit.engine, taskType: hit.taskType } : { engine: "company", taskType: "general" };
  }

  /** Owner request → task (planned lazily by the worker if planning needs a model). */
  createFromRequest(text, { actor = "owner", projectId = null, priority = 5, privacy = "normal", verifiers = [], successCriteria = [] } = {}) {
    const { engine: target, taskType } = this.route(text);
    const task = this.engine.createTask({ title: text.slice(0, 80), goal: text, taskType, projectId, priority, privacy, verifiers, successCriteria, reviewerAgent: CHIEF }, actor);
    this.audit.record({ actor: CHIEF, action: "chief.request_routed", taskId: task.id, data: { engine: target, taskType } });
    return { task, engine: target };
  }

  /** Decompose a task into 1–6 concrete steps. Falls back to a single step if the plan is unusable. */
  async planSteps(task, { signal } = {}) {
    try {
      const res = await this.gateway.chat({
        messages: [
          {
            role: "system",
            content:
              `${this.agents.systemPrompt(CHIEF)}\n\nReturn ONLY JSON: {"taskType":"<one of ${TASK_TYPES.join("|")}>","successCriteria":["..."],"steps":[{"title":"...","instructions":"..."}]}. ` +
              "Use 1-6 small, verifiable steps. Do not include review steps — review is automatic.",
          },
          { role: "user", content: `Plan this task:\nTITLE: ${task.title}\nGOAL: ${task.goal}` },
        ],
        taskType: "reasoning",
        agentId: CHIEF,
        taskId: task.id,
        privacy: task.privacy,
        temperature: 0,
        maxTokens: 1024,
        signal,
      });
      const m = res.content.match(/\{[\s\S]*\}/);
      const plan = m ? JSON.parse(m[0]) : null;
      const steps = Array.isArray(plan?.steps) ? plan.steps.filter((s) => s && (s.title || s.instructions)).slice(0, 6) : [];
      if (steps.length) {
        const updates = {};
        if (!task.successCriteria.length && Array.isArray(plan.successCriteria)) updates.successCriteria = plan.successCriteria.map(String).slice(0, 10);
        if (Object.keys(updates).length) this.engine.update(task.id, updates);
        this.audit.record({ actor: CHIEF, action: "chief.planned", taskId: task.id, provider: res.provider, model: res.model, data: { steps: steps.length } });
        return steps.map((s) => ({ title: String(s.title ?? "Step"), instructions: String(s.instructions ?? s.title) }));
      }
    } catch (err) {
      if (err.name === "NoProviderAvailableError") throw err; // pause the task, don't fake a plan
    }
    return [{ title: task.title, instructions: task.goal }];
  }
}

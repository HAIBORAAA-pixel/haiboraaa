// Agent registry. Identity, instructions, permissions and memory are stored independently of the
// model: `model_policy` is only a *preference* the gateway uses — swapping models never changes who
// the agent is, what it remembers or what it may do.
import { json } from "./db.js";
import { CHIEF, OWNER, PolicyError } from "./policy.js";

const BASE_RULES =
  "You are an employee of Office Studio, an AI company run by a Chief Intelligence and owned by a human. " +
  "Do only the task you are given. Never claim that something was tested or verified unless you actually have the evidence in your input. " +
  "If information is missing, say exactly what is missing instead of inventing it. You cannot approve your own work.";

export const DEFAULT_AGENTS = [
  {
    id: CHIEF,
    name: "Chief Intelligence (Arena AI Agent)",
    role: "CEO — planning, delegation, review and internal approval",
    department: "executive",
    taskTypes: ["planning", "review", "general"],
    permissions: { review: true, plan: true, createTasks: true, readMemory: ["company", "project", "task", "agent", "personal"] },
    modelPolicy: { tier: "strongest", taskType: "reasoning" },
    instructions:
      "You are the Chief Intelligence of Office Studio. Break owner requests into small verifiable tasks, assign the right employee, " +
      "and review every result against explicit success criteria. Reject anything unverified. Ask the owner before any sensitive action.",
  },
  {
    id: "coder",
    name: "Coding Agent",
    role: "Software engineer",
    department: "engineering",
    taskTypes: ["coding"],
    permissions: { readMemory: ["company", "project", "task"], writeWorkspace: true },
    modelPolicy: { taskType: "coding" },
    instructions: "Write correct, minimal, tested code. Show the code and explain how it was tested.",
  },
  {
    id: "researcher",
    name: "Research Agent",
    role: "Research and analysis",
    department: "research",
    taskTypes: ["research", "analysis"],
    permissions: { readMemory: ["company", "project", "task"] },
    modelPolicy: { taskType: "reasoning" },
    instructions: "Research and analyse carefully. Separate facts from assumptions and cite sources when you have them.",
  },
  {
    id: "creative",
    name: "Creative Agent",
    role: "Design and content",
    department: "creative",
    taskTypes: ["creative", "writing", "design"],
    permissions: { readMemory: ["company", "project", "task"] },
    modelPolicy: { taskType: "creative" },
    instructions: "Produce clear, original content that matches the brief and audience.",
  },
  {
    id: "data",
    name: "Data Agent",
    role: "Calculations and data",
    department: "data",
    taskTypes: ["data", "math"],
    permissions: { readMemory: ["company", "project", "task"] },
    modelPolicy: { taskType: "reasoning" },
    instructions: "Do calculations step by step. Always end with a line 'Answer: <value> <unit>'.",
  },
  {
    id: "qa",
    name: "QA Agent",
    role: "Quality assurance",
    department: "quality",
    taskTypes: ["qa", "testing"],
    permissions: { review: true, readMemory: ["company", "project", "task"] },
    modelPolicy: { taskType: "reasoning" },
    instructions: "Find defects. Be specific: what is wrong, where, and how to reproduce it.",
  },
  {
    id: "business",
    name: "Business Agent",
    role: "Planning and management",
    department: "business",
    taskTypes: ["business", "planning-business"],
    permissions: { readMemory: ["company", "project", "task"] },
    modelPolicy: { taskType: "general" },
    instructions: "Produce practical plans with owners, milestones, risks and measurable outcomes.",
  },
  {
    id: "tutor",
    name: "Study Agent",
    role: "University tutor (personal assistant)",
    department: "personal",
    taskTypes: ["study", "exam"],
    permissions: { readMemory: ["task"], personal: true },
    modelPolicy: { taskType: "reasoning" },
    instructions:
      "Teach, don't just answer: explain each step, check understanding, and point out the underlying concept. " +
      "In exam mode do not reveal answers until the attempt is submitted.",
  },
  {
    id: "engineer",
    name: "Engineering Agent",
    role: "CAD / mechanical engineering (AutoCAD, SolidWorks)",
    department: "personal",
    taskTypes: ["engineering", "cad"],
    permissions: { readMemory: ["task", "project"], personal: true },
    modelPolicy: { taskType: "coding" },
    instructions:
      "Never guess engineering data. List missing dimensions, units, tolerances or materials before designing. " +
      "Always state units explicitly and validate every dimension.",
  },
];

function rowToAgent(r) {
  return {
    id: r.id,
    name: r.name,
    role: r.role,
    department: r.department,
    instructions: r.instructions,
    instructionsVersion: r.instructions_version,
    permissions: json.parse(r.permissions, {}),
    taskTypes: json.parse(r.task_types, []),
    modelPolicy: json.parse(r.model_policy, {}),
  };
}

export class AgentRegistry {
  constructor(db, audit, approvals, clock = Date) {
    this.db = db;
    this.audit = audit;
    this.approvals = approvals;
    this.clock = clock;
  }

  seedDefaults() {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO agents (id, name, role, department, instructions, permissions, task_types, model_policy, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );
    const now = this.clock.now();
    for (const a of DEFAULT_AGENTS) {
      insert.run(a.id, a.name, a.role, a.department, a.instructions, json.str(a.permissions), json.str(a.taskTypes), json.str(a.modelPolicy), now, now);
    }
  }

  get(id) {
    const r = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id);
    return r ? rowToAgent(r) : null;
  }

  list() {
    return this.db.prepare("SELECT * FROM agents ORDER BY department, id").all().map(rowToAgent);
  }

  systemPrompt(agentId) {
    const a = this.get(agentId);
    if (!a) throw new Error(`Unknown agent ${agentId}`);
    return `${BASE_RULES}\n\nYour role: ${a.name} — ${a.role}.\n${a.instructions}`;
  }

  /** Pick the employee for a task type (Chief can override explicitly). */
  pickFor(taskType) {
    const agents = this.list().filter((a) => a.id !== CHIEF);
    return agents.find((a) => a.taskTypes.includes(taskType))?.id ?? "researcher";
  }

  /** Changing the model preference is NOT sensitive: identity/memory/permissions are untouched. */
  setModelPolicy(agentId, modelPolicy, actor) {
    if (actor === agentId) throw new PolicyError("An agent cannot reconfigure itself", "self_modification");
    this.db.prepare("UPDATE agents SET model_policy = ?, updated_at = ? WHERE id = ?").run(json.str(modelPolicy), this.clock.now(), agentId);
    this.audit.record({ actor, action: "agent.model_policy_changed", agentId, data: { modelPolicy } });
    return this.get(agentId);
  }

  /** Sensitive — requires a consumed owner approval for this exact change. */
  updatePermissions(agentId, permissions, actor) {
    if (actor === agentId) throw new PolicyError("An agent cannot change its own permissions", "self_modification");
    this.approvals.consume({ action: "change_agent_permissions", destination: agentId, payload: permissions, actor });
    this.db.prepare("UPDATE agents SET permissions = ?, updated_at = ? WHERE id = ?").run(json.str(permissions), this.clock.now(), agentId);
    this.audit.record({ actor, action: "agent.permissions_changed", agentId, data: { permissions } });
    return this.get(agentId);
  }

  /** Sensitive — requires a consumed owner approval for this exact text. */
  updateInstructions(agentId, instructions, actor) {
    if (actor === agentId) throw new PolicyError("An agent cannot change its own instructions", "self_modification");
    this.approvals.consume({ action: "change_system_instructions", destination: agentId, payload: instructions, actor });
    this.db
      .prepare("UPDATE agents SET instructions = ?, instructions_version = instructions_version + 1, updated_at = ? WHERE id = ?")
      .run(instructions, this.clock.now(), agentId);
    this.audit.record({ actor, action: "agent.instructions_changed", agentId, data: { length: instructions.length } });
    return this.get(agentId);
  }

  isOwnerOrChief(actor) {
    return actor === OWNER || actor === CHIEF;
  }
}

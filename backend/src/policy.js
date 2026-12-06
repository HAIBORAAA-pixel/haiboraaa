// Company policy: which actions are sensitive (need an owner approval bound to the exact action,
// payload and destination) and who counts as the owner.

export const OWNER = "owner";
export const CHIEF = "chief";

/** Actions that ALWAYS require a specific, single-use owner approval. */
export const SENSITIVE_ACTIONS = Object.freeze({
  delete_file: "Delete a file",
  delete_data: "Delete data / records",
  overwrite_file: "Replace an original user file",
  publish: "Public publishing / deployment",
  send_external: "Send private or sensitive data to an external service",
  change_agent_permissions: "Change an agent's permissions",
  change_system_instructions: "Change an agent's core/system instructions",
  financial_transaction: "Any financial transaction",
  legal_action: "Legal or contractual action",
  install_software: "Install software",
  change_system_settings: "Change operating-system settings",
  use_paid_provider: "Route a request to a paid / unverified model provider",
  irreversible: "Any other irreversible operation",
});

export function isSensitive(action) {
  return Object.hasOwn(SENSITIVE_ACTIONS, action);
}

export class PolicyError extends Error {
  constructor(message, code = "policy_denied") {
    super(message);
    this.name = "PolicyError";
    this.code = code;
  }
}

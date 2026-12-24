// Pure offline GCP Cloud Shell & Antigravity CLI (`agy`) bridge planner,
// fail-closed gcloud-mcp router, transport encoder, and secret scrubber.
//
// Cloud Shell transport:
// - `gcloud 585.0.0` `surface/cloud_shell/ssh.py` (`tty=not args.command` -> `ssh -T`,
//   forbidden `-t`/`-T` in `--ssh-flag`, naive `args.command.split(' ')` transport framing)
// - `cloudshell.googleapis.com/v1` 3-tier WebSocket TCP tunnel (`wss://{webHost}/_cloudshell/tcp/{22,2222}`)
//   and 28-minute (`1680 s`) `AuthorizeEnvironment()` keepalive (`MIN_CREDS_EXPIRY = 30m`)
// - `googleapis/gcloud-mcp` exact 10-entry `default_deny` list + fail-closed read-only allowlist
// - Tab 0 (`0`, `cloudshell`, `default`, `main`) and pre-existing CDP tab protection
// - Comprehensive GCP + ai-shed secret redaction

import { redactText } from "../acp-runtime/redaction.mjs";

export const REAUTHORIZE_INTERVAL_SECONDS = 28 * 60; // MIN_CREDS_EXPIRY (30m) - 2m safety margin
export const MIN_CREDS_EXPIRY_SECONDS = 30 * 60;
export const CLOUDSHELL_DEFAULT_ENV = "users/me/environments/default";
export const CLOUDSHELL_SSH_PORTS = Object.freeze([22, 2222]);
export const CLOUDSHELL_FILE_PORT = 8080;
export const CLOUDSHELL_EDITOR_PORT = 970;

export const RESERVED_HUMAN_TMUX_SESSIONS = new Set(["0", "cloudshell", "default", "main"]);

// Exact 10-entry default denylist from googleapis/gcloud-mcp@238728f237ecb5f483199906b564a1767a0713f9
export const GCLOUD_MCP_DEFAULT_DENY = Object.freeze([
  "compute start-iap-tunnel",
  "compute connect-to-serial-port",
  "compute tpus tpu-vm ssh",
  "compute tpus queued-resources ssh",
  "compute ssh",
  "cloud-shell ssh",
  "workstations ssh",
  "app instances ssh",
  "interactive",
  "meta",
]);

export const GCLOUD_PRERELEASE_TRACKS = new Set(["alpha", "beta", "preview"]);

export const GCLOUD_VALUE_FLAGS = new Set([
  "--account",
  "--access-token-file",
  "--billing-project",
  "--configuration",
  "--credential-file-override",
  "--filter",
  "--flags-file",
  "--flatten",
  "--format",
  "--http-timeout",
  "--impersonate-service-account",
  "--limit",
  "--location",
  "--page-size",
  "--project",
  "--region",
  "--sort-by",
  "--trace-token",
  "--universe-domain",
  "--verbosity",
  "--zone",
]);

export const GCLOUD_BOOLEAN_FLAGS = new Set([
  "-h",
  "--help",
  "-q",
  "--quiet",
  "-v",
  "--version",
  "--log-http",
  "--user-output-enabled",
  "--diagnose-http",
  "--dry-run",
  "--async",
  "--all",
  "--show-deleted",
  "--include-inactive",
  "--uri",
  "--raw",
]);

const SHELL_META_RE = /(?:&&|\|\||\$\(|[;&|`><\r\n\x00])/;
const DESTRUCTIVE_FLAG_RE = /^--(?:clear|delete|force-delete|destroy|remove|purge|revoke|update|set|add|create|enable|disable)-[a-z0-9-]+(?:=.*)?$/i;
const SAFE_DIRECT_SSH_TOKEN_RE = /^[A-Za-z0-9_./:=+-]+$/;

export const CREDENTIAL_OVERRIDE_FLAGS = new Set([
  "--impersonate-service-account",
  "--credential-file-override",
  "--access-token-file",
  "--authorization-token-file",
  "--authority-selector",
  "--account",
  "--configuration",
  "--universe-domain",
  "--endpoint-mode",
  "--sdk-root-override",
  "--snapshot-url-override",
  "--operating-system-override",
  "--architecture-override",
]);

export const SENSITIVE_OR_SIDEEFFECT_FLAGS = new Set([
  "--show-log",
  "--ignore-hidden-property-allowlist",
  "--run-diagnostics",
  "--attestation-file",
  "--output-file",
]);

export const SENSITIVE_CONFIG_PROPERTIES = new Set([
  "proxy/password",
  "auth/access_token_file",
  "auth/authorization_token_file",
  "auth/credential_file_override",
  "auth/impersonate_service_account",
  "auth/token_host",
]);

export const SECRET_EXPOSURE_GCLOUD_PREFIXES = Object.freeze([
  ["auth print-access-token", "Printing live OAuth access tokens into agent context is forbidden and requires WAITING_FOR_HUMAN approval."],
  ["auth print-identity-token", "Printing live OIDC identity tokens into agent context is forbidden and requires WAITING_FOR_HUMAN approval."],
  ["auth application-default print-access-token", "Printing live ADC access tokens into agent context is forbidden and requires WAITING_FOR_HUMAN approval."],
  ["secrets versions access", "Accessing Secret Manager secret payloads exposes credentials and requires WAITING_FOR_HUMAN approval."],
  ["services api-keys get-key-string", "Reading raw API key strings exposes secret material and requires WAITING_FOR_HUMAN approval."],
  ["services api-keys create", "Minting new GCP API keys requires WAITING_FOR_HUMAN approval."],
  ["iam service-accounts keys create", "Minting service-account key material requires WAITING_FOR_HUMAN approval."],
  ["iam service-accounts sign-blob", "Signing arbitrary payloads with a service account requires WAITING_FOR_HUMAN approval."],
  ["iam service-accounts sign-jwt", "Minting signed service-account JWTs requires WAITING_FOR_HUMAN approval."],
  ["kms decrypt", "Decrypting KMS ciphertext requires WAITING_FOR_HUMAN approval."],
  ["kms raw-decrypt", "Decrypting KMS ciphertext requires WAITING_FOR_HUMAN approval."],
  ["kms asymmetric-decrypt", "Decrypting KMS ciphertext requires WAITING_FOR_HUMAN approval."],
  ["kms asymmetric-sign", "Signing with a KMS key requires WAITING_FOR_HUMAN approval."],
  ["kms mac-sign", "Signing with a KMS MAC key requires WAITING_FOR_HUMAN approval."],
  ["container clusters get-credentials", "Writing cluster credentials into local kubeconfig requires WAITING_FOR_HUMAN approval."],
  ["iap oauth-clients list", "Listing IAP OAuth clients can expose OAuth client secrets and requires WAITING_FOR_HUMAN approval."],
  ["iap oauth-clients describe", "Describing an IAP OAuth client can expose its client secret and requires WAITING_FOR_HUMAN approval."],
  ["storage sign-url", "Minting pre-signed Cloud Storage URLs requires WAITING_FOR_HUMAN approval."],
]);

export const READ_ONLY_GCLOUD_COMMAND_PATHS = Object.freeze([
  "version", "info", "help", "topic", "cheat-sheet",
  "auth list", "config list", "config get", "config get-value",
  "config configurations list", "config configurations describe", "components list",
  "projects list", "projects describe", "projects get-ancestors", "projects get-iam-policy",
  "organizations list", "organizations describe", "organizations get-iam-policy",
  "resource-manager folders list", "resource-manager folders describe", "resource-manager folders get-iam-policy",
  "resource-manager org-policies list", "resource-manager org-policies describe", "resource-manager liens list",
  "resource-manager tags keys list", "resource-manager tags keys describe",
  "resource-manager tags values list", "resource-manager tags values describe",
  "resource-manager tags bindings list",
  "org-policies list", "org-policies describe",
  "billing accounts list", "billing accounts describe", "billing accounts get-iam-policy",
  "billing projects list", "billing projects describe",
  "services list", "services operations describe",
  "services api-keys list", "services api-keys describe", "services api-keys lookup",
  "services quota list", "services mcp content-security get",
  "quotas info list", "quotas info describe",
  "quotas preferences list", "quotas preferences describe", "quotas adjuster settings describe",
  "iam roles list", "iam roles describe", "iam list-grantable-roles", "iam list-testable-permissions",
  "iam service-accounts list", "iam service-accounts describe", "iam service-accounts get-iam-policy",
  "iam service-accounts keys list",
  "iam workload-identity-pools list", "iam workload-identity-pools describe",
  "iam workload-identity-pools providers list", "iam workload-identity-pools providers describe",
  "compute instances list", "compute instances describe", "compute instances get-iam-policy",
  "compute regions list", "compute regions describe", "compute zones list", "compute zones describe",
  "compute machine-types list", "compute machine-types describe",
  "compute disks list", "compute disks describe",
  "compute snapshots list", "compute snapshots describe",
  "compute images list", "compute images describe",
  "compute networks list", "compute networks describe",
  "compute networks subnets list", "compute networks subnets describe",
  "compute firewall-rules list", "compute firewall-rules describe",
  "compute addresses list", "compute addresses describe",
  "compute forwarding-rules list", "compute forwarding-rules describe",
  "compute backend-services list", "compute backend-services describe", "compute backend-services get-health",
  "compute target-pools list", "compute target-pools describe",
  "compute instance-groups list", "compute instance-groups describe", "compute instance-groups list-instances",
  "compute instance-groups managed list", "compute instance-groups managed describe", "compute instance-groups managed list-instances",
  "compute instance-templates list", "compute instance-templates describe",
  "compute project-info describe",
  "compute operations list", "compute operations describe",
  "compute routes list", "compute routes describe",
  "compute routers list", "compute routers describe",
  "compute accelerator-types list", "compute accelerator-types describe",
  "compute tpus tpu-vm list", "compute tpus tpu-vm describe",
  "compute tpus tpu-vm versions list", "compute tpus tpu-vm versions describe",
  "compute tpus tpu-vm accelerator-types list", "compute tpus tpu-vm accelerator-types describe",
  "compute tpus queued-resources list", "compute tpus queued-resources describe",
  "compute tpus locations list", "compute tpus locations describe",
  "compute tpus accelerator-types list", "compute tpus accelerator-types describe",
  "storage ls", "storage du", "storage hash",
  "storage buckets list", "storage buckets describe", "storage buckets get-iam-policy",
  "storage objects list", "storage objects describe",
  "run services list", "run services describe", "run services get-iam-policy",
  "run revisions list", "run revisions describe",
  "run jobs list", "run jobs describe",
  "run jobs executions list", "run jobs executions describe",
  "run regions list", "run domain-mappings list", "run domain-mappings describe",
  "functions list", "functions describe", "functions get-iam-policy",
  "functions regions list", "functions logs read",
  "app describe", "app versions list", "app versions describe",
  "app services list", "app services describe",
  "app instances list", "app instances describe", "app regions list", "app logs read",
  "container clusters list", "container clusters describe",
  "container node-pools list", "container node-pools describe",
  "container operations list", "container operations describe",
  "container subnets list-usable", "container get-server-config",
  "sql instances list", "sql instances describe",
  "sql databases list", "sql databases describe", "sql users list",
  "sql backups list", "sql backups describe",
  "sql operations list", "sql operations describe",
  "sql tiers list", "sql flags list",
  "logging read", "logging logs list",
  "logging sinks list", "logging sinks describe",
  "logging buckets list", "logging buckets describe",
  "logging metrics list", "logging metrics describe",
  "logging views list", "logging views describe",
  "monitoring dashboards list", "monitoring dashboards describe",
  "monitoring policies list", "monitoring policies describe",
  "monitoring channels list", "monitoring channels describe",
  "monitoring snoozes list", "monitoring snoozes describe",
  "monitoring uptime list-configs", "monitoring uptime describe",
  "builds list", "builds describe", "builds log",
  "builds triggers list", "builds triggers describe",
  "builds worker-pools list", "builds worker-pools describe",
  "artifacts repositories list", "artifacts repositories describe", "artifacts repositories get-iam-policy",
  "artifacts locations list", "artifacts packages list", "artifacts packages describe",
  "artifacts versions list", "artifacts versions describe",
  "artifacts files list", "artifacts files describe",
  "artifacts docker images list", "artifacts docker images describe", "artifacts docker tags list",
  "secrets list", "secrets describe", "secrets get-iam-policy",
  "secrets versions list", "secrets versions describe",
  "secrets locations list", "secrets locations describe",
  "kms keyrings list", "kms keyrings describe", "kms keyrings get-iam-policy",
  "kms keys list", "kms keys describe", "kms keys get-iam-policy",
  "kms keys versions list", "kms keys versions describe", "kms locations list",
  "dns managed-zones list", "dns managed-zones describe",
  "dns record-sets list", "dns record-sets describe",
  "dns policies list", "dns policies describe",
  "dns operations list", "dns operations describe",
  "pubsub topics list", "pubsub topics describe", "pubsub topics get-iam-policy",
  "pubsub topics list-subscriptions",
  "pubsub subscriptions list", "pubsub subscriptions describe", "pubsub subscriptions get-iam-policy",
  "pubsub schemas list", "pubsub schemas describe",
  "pubsub snapshots list", "pubsub snapshots describe",
  "scheduler jobs list", "scheduler jobs describe",
  "scheduler locations list", "scheduler locations describe",
  "tasks queues list", "tasks queues describe", "tasks list", "tasks describe",
  "tasks locations list", "tasks locations describe",
  "workflows list", "workflows describe",
  "workflows executions list", "workflows executions describe",
  "spanner instances list", "spanner instances describe",
  "spanner databases list", "spanner databases describe",
  "spanner instance-configs list", "spanner instance-configs describe",
  "bigtable instances list", "bigtable instances describe",
  "bigtable clusters list", "bigtable clusters describe",
  "firestore databases list", "firestore databases describe",
  "firestore indexes composite list", "firestore indexes composite describe",
  "firestore operations list", "firestore operations describe",
  "redis instances list", "redis instances describe",
  "redis clusters list", "redis clusters describe",
  "alloydb clusters list", "alloydb clusters describe",
  "alloydb instances list", "alloydb instances describe",
  "ai models list", "ai models describe",
  "ai endpoints list", "ai endpoints describe",
  "ai custom-jobs list", "ai custom-jobs describe", "ai operations describe",
  "workstations list", "workstations describe",
  "workstations configs list", "workstations configs describe",
  "workstations clusters list", "workstations clusters describe",
  "model-armor templates list", "model-armor templates describe", "model-armor floorsettings describe",
  "apihub apis list", "apihub apis describe",
  "apihub api-hub-instances describe", "apihub api-hub-instances lookup",
  "asset search-all-resources", "asset search-all-iam-policies", "asset list",
  "asset analyze-iam-policy", "asset get-effective-iam-policy",
  "policy-troubleshoot iam",
  "recommender recommendations list", "recommender recommendations describe",
  "recommender insights list", "recommender insights describe",
  "service-health events list", "service-health events describe",
  "deploy delivery-pipelines list", "deploy delivery-pipelines describe",
  "deploy targets list", "deploy targets describe",
  "deploy releases list", "deploy releases describe",
  "deploy rollouts list", "deploy rollouts describe",
  "dataproc clusters list", "dataproc clusters describe",
  "dataproc jobs list", "dataproc jobs describe",
  "dataflow jobs list", "dataflow jobs describe", "dataflow jobs show",
  "scc findings list", "scc sources list", "scc sources describe",
  "scc assets list", "scc assets describe",
  "source repos list", "source repos describe",
]);

export const HUMAN_GATED_GCLOUD_PREFIXES = Object.freeze([
  ["auth login", "Changing interactive gcloud account credentials requires WAITING_FOR_HUMAN approval."],
  ["auth revoke", "Revoking gcloud credentials requires WAITING_FOR_HUMAN approval."],
  ["auth activate-service-account", "Activating a service-account credential requires WAITING_FOR_HUMAN approval."],
  ["auth application-default login", "Changing local ADC credentials requires WAITING_FOR_HUMAN approval."],
  ["auth application-default revoke", "Revoking local ADC credentials requires WAITING_FOR_HUMAN approval."],
  ["auth application-default set-quota-project", "Mutating local ADC quota project requires WAITING_FOR_HUMAN approval."],
  ["config set", "Mutating persistent gcloud configuration requires WAITING_FOR_HUMAN approval."],
  ["config unset", "Mutating persistent gcloud configuration requires WAITING_FOR_HUMAN approval."],
  ["config configurations create", "Creating a gcloud configuration requires WAITING_FOR_HUMAN approval."],
  ["config configurations delete", "Deleting a gcloud configuration requires WAITING_FOR_HUMAN approval."],
  ["config configurations activate", "Switching active gcloud configuration requires WAITING_FOR_HUMAN approval."],
  ["billing accounts update", "Billing account mutation requires WAITING_FOR_HUMAN approval."],
  ["billing projects link", "Linking a project to a billing account incurs spend and requires WAITING_FOR_HUMAN approval."],
  ["billing projects unlink", "Unlinking a project from billing disrupts services and requires WAITING_FOR_HUMAN approval."],
  ["projects create", "Project creation incurs governance/billing scope and requires WAITING_FOR_HUMAN approval."],
  ["projects delete", "Project deletion is destructive and requires WAITING_FOR_HUMAN approval."],
  ["projects move", "Moving a project in the org hierarchy requires WAITING_FOR_HUMAN approval."],
  ["projects update", "Updating project metadata/labels requires WAITING_FOR_HUMAN approval."],
  ["org-policies set-policy", "Mutating organization policies requires WAITING_FOR_HUMAN approval."],
  ["org-policies delete-policy", "Deleting organization policies requires WAITING_FOR_HUMAN approval."],
  ["resource-manager org-policies set-policy", "Mutating organization policies requires WAITING_FOR_HUMAN approval."],
  ["resource-manager org-policies delete-policy", "Deleting organization policies requires WAITING_FOR_HUMAN approval."],
  ["compute firewall-rules create", "Opening firewall rules changes network security posture and requires WAITING_FOR_HUMAN approval."],
  ["compute firewall-rules update", "Modifying firewall rules changes network security posture and requires WAITING_FOR_HUMAN approval."],
  ["compute instances create", "Compute VM provisioning incurs spend and requires WAITING_FOR_HUMAN approval."],
  ["compute instances create-with-container", "Compute VM provisioning incurs spend and requires WAITING_FOR_HUMAN approval."],
  ["compute instances delete", "Compute VM deletion is destructive and requires WAITING_FOR_HUMAN approval."],
  ["compute instances start", "Starting a Compute VM incurs spend and requires WAITING_FOR_HUMAN approval."],
  ["compute instances stop", "Stopping a Compute VM impacts running workloads and requires WAITING_FOR_HUMAN approval."],
  ["compute instances reset", "Resetting a Compute VM impacts running workloads and requires WAITING_FOR_HUMAN approval."],
  ["compute instances set-metadata", "Mutating Compute VM metadata (e.g. startup scripts/SSH keys) requires WAITING_FOR_HUMAN approval."],
  ["container clusters create", "GKE cluster provisioning incurs spend and requires WAITING_FOR_HUMAN approval."],
  ["container clusters delete", "GKE cluster deletion is destructive and requires WAITING_FOR_HUMAN approval."],
  ["container clusters resize", "Resizing a GKE cluster impacts spend/availability and requires WAITING_FOR_HUMAN approval."],
  ["sql instances create", "Cloud SQL provisioning incurs spend and requires WAITING_FOR_HUMAN approval."],
  ["sql instances delete", "Cloud SQL deletion is destructive and requires WAITING_FOR_HUMAN approval."],
  ["sql instances patch", "Patching a Cloud SQL instance requires WAITING_FOR_HUMAN approval."],
  ["iam roles create", "Creating custom IAM roles changes privilege boundaries and requires WAITING_FOR_HUMAN approval."],
  ["secrets create", "Creating Secret Manager secrets requires WAITING_FOR_HUMAN approval."],
  ["secrets versions add", "Adding Secret Manager secret versions requires WAITING_FOR_HUMAN approval."],
  ["storage cp", "Writing or copying Cloud Storage objects requires WAITING_FOR_HUMAN approval."],
  ["storage mv", "Moving Cloud Storage objects requires WAITING_FOR_HUMAN approval."],
  ["storage rsync", "Syncing Cloud Storage objects requires WAITING_FOR_HUMAN approval."],
  ["kms keys create", "Creating Cloud KMS keys incurs spend/crypto lifecycle scope and requires WAITING_FOR_HUMAN approval."],
  ["dns record-sets update", "Updating Cloud DNS records changes production traffic routing and requires WAITING_FOR_HUMAN approval."],
  ["scheduler jobs run", "Triggering a Cloud Scheduler job executes live side effects and requires WAITING_FOR_HUMAN approval."],
  ["run deploy", "Production service deployment requires WAITING_FOR_HUMAN approval."],
  ["run services replace", "Replacing a Cloud Run service requires WAITING_FOR_HUMAN approval."],
  ["run services update", "Updating a Cloud Run service requires WAITING_FOR_HUMAN approval."],
  ["run jobs execute", "Executing a Cloud Run job requires WAITING_FOR_HUMAN approval."],
  ["functions deploy", "Cloud Functions deployment requires WAITING_FOR_HUMAN approval."],
  ["app deploy", "App Engine deployment requires WAITING_FOR_HUMAN approval."],
  ["builds submit", "Submitting a Cloud Build incurs spend/deploy effects and requires WAITING_FOR_HUMAN approval."],
  ["services enable", "Enabling GCP APIs changes project surface/billing exposure and requires WAITING_FOR_HUMAN approval."],
  ["services disable", "Disabling enabled APIs can break production and requires WAITING_FOR_HUMAN approval."],
]);

export const HUMAN_GATED_VERBS = new Set([
  "delete", "destroy", "rm", "remove", "purge", "unlink", "link",
  "deploy", "undeploy", "revoke", "disable", "enable",
  "create", "update", "patch", "add", "cp", "mv", "rsync",
  "start", "stop", "reset", "execute", "submit",
  "remove-iam-policy-binding", "add-iam-policy-binding", "set-iam-policy",
]);

export const VALID_WEB_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.cloudshell\.dev$/;
export const VALID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/;
export const VALID_PROJECT_RE = /^[a-z][a-z0-9-]{4,29}$/;
export const VALID_AGY_MODES = new Set(["plan", "accept-edits", "auto"]);
export const VALID_AGY_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
export const VALID_REMOTE_CONTROL_ACTIONS = new Set(["start", "status", "stop"]);

export const PROJECT_ENV = "GCP_CLOUDSHELL_PROJECT";
export const ALLOWED_PROJECTS_ENV = "GCP_CLOUDSHELL_ALLOWED_PROJECTS";
export const GCLOUD_EXECUTABLE_ENV = "GCLOUD_EXECUTABLE";

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/i;

const GCP_SCRUB_RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, "<redacted-private-key>"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "<redacted-jwt>"],
  [/\bya29\.[A-Za-z0-9._-]{16,}\b/g, "<redacted-oauth-token>"],
  [/\bAIza[0-9A-Za-z_-]{35,}\b/g, "<redacted-google-api-key>"],
  [/\bGOCSPX-[A-Za-z0-9_-]{8,}\b/g, "<redacted-google-client-secret>"],
  [/(_cloudshellAccessToken=)[^&\s"']+/g, "$1<redacted-token>"],
  [/(Authorization:\s*Bearer\s+)[^\s"']+/gi, "$1<redacted-bearer>"],
  [/((?:Set-)?Cookie:\s*)[^\r\n]+/gi, "$1<redacted-cookie>"],
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}|(?<![A-Za-z0-9._+-])[A-Za-z0-9._+-]{1,64}(?:%40|%2540)[A-Za-z0-9.-]{1,253}(?:\.|%2[Ee]|%252[Ee])[A-Za-z]{2,24}/g, "<redacted-email>"],
  [/\b\d{20,22}\b/g, "<redacted-gaia-id>"],
  [/(\bprojects\/)\d{11,13}\b/g, "$1<redacted-project-number>"],
  [/([?&]project=)[a-z][a-z0-9-]{4,29}\b/g, "$1<redacted-project-id>"],
  [/\b\d{2,5}-cs-[0-9a-f-]{20,}\.[a-z0-9.-]+\.cloudshell\.dev\b/gi, "<redacted-cloudshell-host>.cloudshell.dev"],
  [/\bcs-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "cs-<redacted-env-uuid>"],
  [/(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+/g, "$HOME"],
];

export class BridgePolicyError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "BridgePolicyError";
    this.code = code;
    this.details = details;
  }
}

export function shellQuote(value) {
  const s = String(value);
  if (s === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\"'\"'")}'`;
}

function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function unquoteIteratively(value, maxRounds = 8) {
  const variants = [value];
  let cur = value;
  for (let i = 0; i < maxRounds; i += 1) {
    let nxt;
    try {
      nxt = decodeURIComponent(cur);
    } catch {
      // Partial/invalid percent-escape: decode valid %XX pairs without crashing.
      nxt = cur.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
    if (nxt === cur) return variants;
    variants.push(nxt);
    cur = nxt;
  }
  throw new BridgePolicyError("INVALID_PATH", `Unsafe deeply nested percent-encoding: ${JSON.stringify(value)}`);
}

function pathParts(p) {
  return p.replace(/\\/g, "/").split("/").filter(Boolean);
}

export function validateSafeOptionValue(name, value, { isPath = false } = {}) {
  if (typeof value !== "string" || !value.trim()) {
    throw new BridgePolicyError("INVALID_ARGUMENT", `${name} must be a non-empty string`);
  }
  if (hasControlChars(value)) {
    throw new BridgePolicyError("INVALID_ARGUMENT", `${name} must not contain control characters or NUL bytes`);
  }
  if (value.startsWith("-")) {
    throw new BridgePolicyError("FLAG_INJECTION_REFUSED", `${name} must not start with '-' (flag injection guard): ${JSON.stringify(value)}`);
  }
  if (isPath) {
    const variants = unquoteIteratively(value);
    if (variants.some((cand) => hasControlChars(cand) || pathParts(cand).includes(".."))) {
      throw new BridgePolicyError("UNSAFE_PATH", `Unsafe ${name} ${JSON.stringify(value)}; path traversal and control characters are forbidden.`);
    }
  }
  return value;
}

export const MAX_STDERR_LINE_BUFFER = 65_536;

export function scrubGcpText(text) {
  let out = String(text ?? "");
  for (const [pattern, replacement] of GCP_SCRUB_RULES) {
    out = out.replace(pattern, replacement);
  }
  return redactText(out);
}

// Line-buffered stderr scrubber shared by `acp-stdio.mjs` and `acp-client.mjs`.
const DISCARDED_PEM_CARRY_CHARS = 256;

// Scrubs complete newline-delimited records before emission/truncation so split
// secrets (`Cook` + `ie: ...`, `Authorization: Bear` + `er ...`) cannot bypass
// redaction, tracks multiline PEM private-key blocks across lines (including
// truncated blocks, EOF, and PEM BEGIN/END markers straddling discarded
// oversized chunk boundaries) so base64 key bodies never leak after a BEGIN
// header, and discards oversized (>maxLineChars) lines through their newline or
// EOF so header redaction context is never lost on a split.
export function createLineBufferedStderrScrubber({
  maxLineChars = MAX_STDERR_LINE_BUFFER,
  onOutput,
  discardMessage = `[gcp-cloudshell-acp] [oversized stderr line discarded (> ${maxLineChars} chars)]\n`,
} = {}) {
  let buf = "";
  let dropping = false;
  let inPrivateKeyBlock = false;
  let discardedCarry = "";

  const updatePemStateFromDiscarded = (segment, lineEnded) => {
    let rest = discardedCarry ? discardedCarry + segment : segment;
    discardedCarry = "";
    let enteredPrivateKey = false;
    while (rest.length > 0) {
      if (inPrivateKeyBlock) {
        const endMatch = PEM_END_RE.exec(rest);
        if (!endMatch) {
          if (!lineEnded) {
            discardedCarry = rest.slice(-DISCARDED_PEM_CARRY_CHARS);
          }
          return enteredPrivateKey;
        }
        rest = rest.slice(endMatch.index + endMatch[0].length);
        inPrivateKeyBlock = false;
      } else {
        const beginMatch = PEM_BEGIN_RE.exec(rest);
        if (!beginMatch) {
          if (!lineEnded) {
            discardedCarry = rest.slice(-DISCARDED_PEM_CARRY_CHARS);
          }
          return enteredPrivateKey;
        }
        rest = rest.slice(beginMatch.index + beginMatch[0].length);
        inPrivateKeyBlock = true;
        enteredPrivateKey = true;
      }
    }
    return enteredPrivateKey;
  };

  const processLine = (rawLine, hasNewline) => {
    let rest = rawLine;
    let out = "";
    let emittedMarker = false;
    while (rest.length > 0 || (inPrivateKeyBlock && !emittedMarker)) {
      if (inPrivateKeyBlock) {
        const endMatch = PEM_END_RE.exec(rest);
        if (!endMatch) {
          return;
        }
        rest = rest.slice(endMatch.index + endMatch[0].length);
        inPrivateKeyBlock = false;
        if (!rest.length) {
          if (out) onOutput?.(hasNewline ? `${out}\n` : out);
          return;
        }
        continue;
      }
      const beginMatch = PEM_BEGIN_RE.exec(rest);
      if (!beginMatch) {
        out += scrubGcpText(rest);
        rest = "";
        break;
      }
      const prefix = rest.slice(0, beginMatch.index);
      if (prefix) out += scrubGcpText(prefix);
      out += "<redacted-private-key>";
      emittedMarker = true;
      rest = rest.slice(beginMatch.index + beginMatch[0].length);
      const endMatch = PEM_END_RE.exec(rest);
      if (endMatch) {
        rest = rest.slice(endMatch.index + endMatch[0].length);
        continue;
      }
      inPrivateKeyBlock = true;
      rest = "";
      break;
    }
    if (out || !inPrivateKeyBlock) {
      onOutput?.(hasNewline ? `${out}\n` : out);
    }
  };

  const drain = (flushAll) => {
    while (buf.length > 0) {
      if (dropping) {
        const nlIdx = buf.indexOf("\n");
        if (nlIdx === -1) {
          const enteredKey = updatePemStateFromDiscarded(buf, flushAll);
          buf = "";
          if (enteredKey) onOutput?.("<redacted-private-key>\n");
          if (flushAll) {
            dropping = false;
            discardedCarry = "";
          }
          return;
        }
        const enteredKey = updatePemStateFromDiscarded(buf.slice(0, nlIdx), true);
        buf = buf.slice(nlIdx + 1);
        dropping = false;
        if (enteredKey) onOutput?.("<redacted-private-key>\n");
        continue;
      }
      const nlIdx = buf.indexOf("\n");
      if (nlIdx !== -1) {
        if (nlIdx > maxLineChars) {
          const wasInKey = inPrivateKeyBlock;
          const enteredKey = updatePemStateFromDiscarded(buf.slice(0, nlIdx), true);
          buf = buf.slice(nlIdx + 1);
          if (!wasInKey) onOutput?.(discardMessage);
          if (enteredKey) onOutput?.("<redacted-private-key>\n");
          continue;
        }
        const line = buf.slice(0, nlIdx);
        buf = buf.slice(nlIdx + 1);
        processLine(line, true);
        continue;
      }
      if (buf.length > maxLineChars) {
        const wasInKey = inPrivateKeyBlock;
        const enteredKey = updatePemStateFromDiscarded(buf, flushAll);
        buf = "";
        dropping = !flushAll;
        if (flushAll) discardedCarry = "";
        if (!wasInKey) onOutput?.(discardMessage);
        if (enteredKey) onOutput?.("<redacted-private-key>\n");
        return;
      }
      if (flushAll) {
        const tail = buf;
        buf = "";
        processLine(tail, false);
        return;
      }
      return;
    }
    if (flushAll) {
      dropping = false;
      discardedCarry = "";
    }
  };

  return {
    push(chunk) {
      if (!chunk) return;
      buf += String(chunk);
      drain(false);
    },
    flush() {
      drain(true);
    },
    peekPending() {
      if (dropping || inPrivateKeyBlock || buf.length === 0 || buf.length > maxLineChars) return "";
      return scrubGcpText(buf);
    },
  };
}

export function validateWebHost(webHost) {
  if (typeof webHost !== "string") {
    throw new BridgePolicyError("INVALID_WEB_HOST", "Cloud Shell webHost must be a string");
  }
  const host = webHost.trim().toLowerCase();
  if (host.length > 253 || !VALID_WEB_HOST_RE.test(host)) {
    throw new BridgePolicyError(
      "INVALID_WEB_HOST",
      `Invalid Cloud Shell webHost ${JSON.stringify(webHost)}; expected RFC-1123 '*.cloudshell.dev' hostname without scheme or path.`,
    );
  }
  return host;
}

export function validateProjectId(projectId) {
  if (typeof projectId !== "string" || !VALID_PROJECT_RE.test(projectId)) {
    throw new BridgePolicyError("INVALID_PROJECT_ID", `Invalid GCP project_id ${JSON.stringify(projectId)}`);
  }
  return projectId;
}

export function parseAllowedProjects(env = process.env) {
  const raw = env?.[ALLOWED_PROJECTS_ENV];
  if (typeof raw !== "string" || !raw.trim()) return null;
  const items = raw.split(",").map((part) => part.trim()).filter(Boolean);
  if (items.length === 0) return null;
  const validated = [];
  for (const item of items) {
    validated.push(validateProjectId(item));
  }
  return new Set(validated);
}

export function resolveEffectiveProject(explicitProject, env = process.env) {
  const candidate = explicitProject !== undefined && explicitProject !== null && String(explicitProject).trim() !== ""
    ? String(explicitProject).trim()
    : (typeof env?.[PROJECT_ENV] === "string" && env[PROJECT_ENV].trim() ? env[PROJECT_ENV].trim() : null);
  const project = candidate ? validateProjectId(candidate) : null;
  const allowlist = parseAllowedProjects(env);
  if (allowlist) {
    if (!project) {
      throw new BridgePolicyError(
        "PROJECT_REQUIRED_BY_ALLOWLIST",
        `${ALLOWED_PROJECTS_ENV} is configured; specify an allowlisted GCP project`,
        { allowedProjectsCount: allowlist.size },
      );
    }
    if (!allowlist.has(project)) {
      throw new BridgePolicyError(
        "PROJECT_NOT_ALLOWED",
        `GCP project ${JSON.stringify(project)} is not in ${ALLOWED_PROJECTS_ENV}`,
        { project, allowedProjectsCount: allowlist.size },
      );
    }
  }
  return project;
}

export function validateSessionSlug(slug) {
  if (typeof slug !== "string") {
    throw new BridgePolicyError("INVALID_SLUG", "Session slug must be a string");
  }
  const cleaned = slug.trim().toLowerCase();
  if (RESERVED_HUMAN_TMUX_SESSIONS.has(cleaned)) {
    throw new BridgePolicyError(
      "RESERVED_HUMAN_TMUX_SESSION",
      `Refusing reserved human Cloud Shell tmux session ${JSON.stringify(slug)}; choose an isolated task slug (e.g. 'quota-audit').`,
    );
  }
  if (!VALID_SLUG_RE.test(cleaned)) {
    throw new BridgePolicyError(
      "INVALID_SLUG",
      `Invalid session slug ${JSON.stringify(slug)}; expected 2-41 lowercase alphanumeric/hyphen/underscore characters.`,
    );
  }
  return cleaned;
}

export function buildCloudShellWsUrl(webHost, { port = 2222, tokenPlaceholder = true } = {}) {
  const host = validateWebHost(webHost);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BridgePolicyError("INVALID_PORT", `Invalid remote TCP port: ${String(port)}`);
  }
  const base = `wss://${host}/_cloudshell/tcp/${port}`;
  return tokenPlaceholder ? `${base}?_cloudshellAccessToken=<short-lived-jwt>` : base;
}

export function buildCloudShellFileUrl(webHost, { operation, remotePath }) {
  const host = validateWebHost(webHost);
  if (operation !== "file" && operation !== "ls") {
    throw new BridgePolicyError("INVALID_OPERATION", `Unsupported Cloud Shell file operation ${JSON.stringify(operation)}; expected 'file' or 'ls'.`);
  }
  if (typeof remotePath !== "string" || !remotePath || hasControlChars(remotePath)) {
    throw new BridgePolicyError("UNSAFE_PATH", `Unsafe remote_path ${JSON.stringify(remotePath)}; path traversal and control bytes are forbidden.`);
  }
  const variants = unquoteIteratively(remotePath);
  if (variants.some((cand) => hasControlChars(cand) || pathParts(cand).includes(".."))) {
    throw new BridgePolicyError("UNSAFE_PATH", `Unsafe remote_path ${JSON.stringify(remotePath)}; path traversal and control bytes are forbidden.`);
  }
  const qkey = operation === "file" ? "path" : "dir";
  const encoded = encodeURIComponent(remotePath)
    .replace(/%2F/gi, "/")
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `https://${CLOUDSHELL_FILE_PORT}-${host}/_cloudshell/${operation}?${qkey}=${encoded}`;
}

export function buildAgyAcpRemoteCommand({
  projectId = null,
  workspaceDir = "~",
  agent = null,
  processPerSession = true,
  sandbox = true,
  disableTelemetry = true,
  ideMcpPort = null,
  logFile = null,
} = {}) {
  if (projectId !== null && projectId !== undefined) validateProjectId(projectId);
  if (ideMcpPort !== null && ideMcpPort !== undefined) {
    if (!Number.isInteger(ideMcpPort) || ideMcpPort < 1 || ideMcpPort > 65535) {
      throw new BridgePolicyError("INVALID_PORT", `Invalid ide_mcp_port: ${String(ideMcpPort)}`);
    }
  }
  const envParts = ["CLOUD_SHELL=true"];
  if (projectId) {
    envParts.push(`DEVSHELL_PROJECT_ID=${shellQuote(projectId)}`);
    envParts.push(`GOOGLE_CLOUD_PROJECT=${shellQuote(projectId)}`);
  }
  const argv = ["agy", "acp"];
  if (processPerSession) argv.push("--process-per-session");
  if (sandbox) argv.push("--sandbox");
  if (disableTelemetry) argv.push("--disable-telemetry");
  if (agent !== null && agent !== undefined) {
    argv.push("--agent", validateSafeOptionValue("agent", agent));
  }
  if (workspaceDir && workspaceDir !== "~") {
    argv.push("--add-dir", validateSafeOptionValue("workspaceDir", workspaceDir, { isPath: true }));
  }
  if (ideMcpPort !== null && ideMcpPort !== undefined) {
    argv.push("--ide-mcp-port", String(ideMcpPort));
  }
  if (logFile !== null && logFile !== undefined) {
    argv.push("--log-file", validateSafeOptionValue("logFile", logFile, { isPath: true }));
  }
  return `env ${envParts.join(" ")} ${argv.map(shellQuote).join(" ")}`;
}

export function buildAgyStreamJsonCommand({
  prompt = null,
  projectId = null,
  mode = "plan",
  effort = "high",
  model = null,
  sandbox = true,
  bidirectionalNdjson = false,
  jsonSchemaPath = null,
  dangerouslySkipPermissions = false,
} = {}) {
  if (dangerouslySkipPermissions) {
    throw new BridgePolicyError(
      "PERMISSION_BYPASS_REFUSED",
      "Refusing --dangerously-skip-permissions in default Cloud Shell bridge; requires explicit disposable-sandbox WAITING_FOR_HUMAN authorization.",
    );
  }
  if (!VALID_AGY_MODES.has(mode)) {
    throw new BridgePolicyError("INVALID_MODE", `Invalid agy mode ${JSON.stringify(mode)}`);
  }
  if (!VALID_AGY_EFFORTS.has(effort)) {
    throw new BridgePolicyError("INVALID_EFFORT", `Invalid agy effort ${JSON.stringify(effort)}`);
  }
  if (projectId !== null && projectId !== undefined) validateProjectId(projectId);
  if (bidirectionalNdjson && typeof prompt === "string" && prompt.trim()) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "Cannot pass positional prompt when bidirectionalNdjson=true; stream prompts over NDJSON stdin.");
  }
  if (!bidirectionalNdjson && (typeof prompt !== "string" || !prompt.trim())) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "Non-empty prompt is required unless bidirectionalNdjson=true.");
  }
  if (typeof prompt === "string" && prompt.includes("\x00")) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "prompt must not contain NUL bytes.");
  }

  const envParts = ["CLOUD_SHELL=true"];
  if (projectId) {
    envParts.push(`DEVSHELL_PROJECT_ID=${shellQuote(projectId)}`);
    envParts.push(`GOOGLE_CLOUD_PROJECT=${shellQuote(projectId)}`);
  }
  const argv = [
    "agy",
    "--output-format",
    "stream-json",
    "--mode",
    mode,
    "--effort",
    effort,
  ];
  if (sandbox) argv.push("--sandbox");
  if (bidirectionalNdjson) argv.push("--input-format", "stream-json");
  if (model !== null && model !== undefined) {
    argv.push("--model", validateSafeOptionValue("model", model));
  }
  if (jsonSchemaPath !== null && jsonSchemaPath !== undefined) {
    argv.push("--json-schema", validateSafeOptionValue("jsonSchemaPath", jsonSchemaPath, { isPath: true }));
  }
  // Real Cloud Shell `agy 1.5.0` defines `--print` as a Go string flag:
  // attach the prompt via `--print=<prompt>` (or `--print=` for bidirectional
  // NDJSON stdin) so `--print` never consumes the following flag and leading-dash
  // prompts are parsed strictly as `--print`'s value.
  if (bidirectionalNdjson) {
    argv.push("--print=");
  } else {
    argv.push(`--print=${prompt}`);
  }
  return `env ${envParts.join(" ")} ${argv.map(shellQuote).join(" ")}`;
}

export function buildAgyRemoteControlCommand({
  slug,
  action = "start",
  sessionScoped = true,
  projectId = null,
} = {}) {
  if (!VALID_REMOTE_CONTROL_ACTIONS.has(action)) {
    throw new BridgePolicyError("INVALID_ACTION", `Invalid remote-control action ${JSON.stringify(action)}`);
  }
  if (projectId !== null && projectId !== undefined) validateProjectId(projectId);
  const cleanSlug = validateSessionSlug(slug);
  const envParts = ["CLOUD_SHELL=true"];
  if (projectId) {
    envParts.push(`DEVSHELL_PROJECT_ID=${shellQuote(projectId)}`);
    envParts.push(`GOOGLE_CLOUD_PROJECT=${shellQuote(projectId)}`);
  }
  const argv = ["agy", "remote-control", action];
  if (action === "start") {
    argv.push("--name", `ai-shed-agy-${cleanSlug}`);
    if (sessionScoped) argv.push("--session");
  }
  return `env ${envParts.join(" ")} ${argv.map(shellQuote).join(" ")}`;
}

export function buildTmuxAgyCommand({
  slug,
  innerCommand,
  detach = true,
  outputLogPath = null,
} = {}) {
  const cleanSlug = validateSessionSlug(slug);
  if (typeof innerCommand !== "string" || !innerCommand.trim()) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "innerCommand must be non-empty");
  }
  if (innerCommand.includes("\x00")) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "innerCommand must not contain NUL bytes");
  }
  let wrappedInner = innerCommand;
  if (outputLogPath !== null && outputLogPath !== undefined) {
    const safeLog = validateSafeOptionValue("outputLogPath", outputLogPath, { isPath: true });
    wrappedInner = `set -o pipefail; (${innerCommand}) 2>&1 | tee -a ${shellQuote(safeLog)}`;
  }
  const sessionName = `ai-shed-agy-${cleanSlug}`;
  const tmuxArgv = ["tmux", "new-session"];
  if (detach) tmuxArgv.push("-d");
  tmuxArgv.push("-n", sessionName, "-s", sessionName, "bash", "-lc", wrappedInner);
  return tmuxArgv.map(shellQuote).join(" ");
}

export function isDirectGcloudSshCommandSafe(command) {
  if (typeof command !== "string" || !command || command !== command.trim() || hasControlChars(command)) {
    return false;
  }
  if (command.includes("  ")) return false;
  const tokens = command.split(" ");
  if (tokens.length === 0 || tokens[0].startsWith("-")) return false;
  return tokens.every((tok) => SAFE_DIRECT_SSH_TOKEN_RE.test(tok));
}

export function encodeGcloudSshCommand(command) {
  if (typeof command !== "string" || !command.trim()) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "command must be a non-empty string");
  }
  if (command.includes("\x00")) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "command must not contain NUL bytes");
  }
  if (isDirectGcloudSshCommandSafe(command)) return command;
  const encoded = Buffer.from(command, "utf8").toString("base64");
  return `bash -c '_s=$(printf %s ${encoded}|base64 -d;printf .);eval "\${_s%.}"'`;
}

export function prefixRemoteCommandWithProject(remoteCommand, projectId) {
  if (typeof remoteCommand !== "string" || !remoteCommand.trim()) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "remoteCommand must be non-empty");
  }
  if (remoteCommand.includes("\x00")) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "remoteCommand must not contain NUL bytes");
  }
  if (!projectId) return remoteCommand;
  validateProjectId(projectId);
  const leading = /^(?:(?:env|export)\s+)?((?:[A-Za-z_][A-Za-z0-9_]*=\S+[\s;]+)*)/.exec(remoteCommand);
  if (leading && leading[1]) {
    for (const pair of leading[1].replace(/;/g, " ").split(/\s+/).filter(Boolean)) {
      const idx = pair.indexOf("=");
      if (idx === -1) continue;
      const key = pair.slice(0, idx);
      const rawVal = pair.slice(idx + 1).replace(/^['"]|['"]$/g, "");
      if ((key === "DEVSHELL_PROJECT_ID" || key === "GOOGLE_CLOUD_PROJECT") && rawVal !== projectId) {
        throw new BridgePolicyError(
          "CONFLICTING_PROJECT_ENV",
          `Conflicting ${key}=${JSON.stringify(rawVal)} in remoteCommand does not match projectId=${JSON.stringify(projectId)}.`,
        );
      }
    }
  }
  const escapedProject = projectId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hasPrefix = new RegExp(`^(?:env\\s+(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*)?DEVSHELL_PROJECT_ID=${escapedProject}(?:\\s|$)`).test(remoteCommand);
  if (hasPrefix) return remoteCommand;
  return isDirectGcloudSshCommandSafe(remoteCommand)
    ? `DEVSHELL_PROJECT_ID=${shellQuote(projectId)} ${remoteCommand}`
    : `export DEVSHELL_PROJECT_ID=${shellQuote(projectId)}; ${remoteCommand}`;
}

export function buildGcloudCloudShellSshArgv({
  remoteCommand,
  projectId = null,
  authorizeSession = true,
  requestTty = false,
  gcloudExecutable = "gcloud",
} = {}) {
  if (requestTty) {
    throw new BridgePolicyError(
      "TTY_FORBIDDEN_WITH_COMMAND",
      "gcloud 585.0.0 `surface/cloud_shell/ssh.py` sets `tty=not args.command` (`False`, emitting `ssh -T`) whenever `--command` is supplied, and forbids `-t`/`-T` in `--ssh-flag`. Use `requestTty: false`.",
    );
  }
  const prefixed = prefixRemoteCommandWithProject(remoteCommand, projectId);
  const encoded = encodeGcloudSshCommand(prefixed);
  const argv = [gcloudExecutable, "cloud-shell", "ssh"];
  if (projectId) argv.push("--project", projectId);
  if (authorizeSession) argv.push("--authorize-session");
  argv.push(`--command=${encoded}`);
  return {
    prefixedCommand: prefixed,
    encodedCommand: encoded,
    argv,
  };
}

export function buildCloudShellTunnelPlan({
  webHost,
  remoteCommand,
  projectId = null,
  authorizeSession = true,
  requestTty = false,
} = {}) {
  const host = validateWebHost(webHost);
  const { prefixedCommand, argv } = buildGcloudCloudShellSshArgv({
    remoteCommand,
    projectId,
    authorizeSession,
    requestTty,
  });
  const tiers = [
    {
      tier: 1,
      remote_port: 22,
      use_key: false,
      preferred_auth: "password",
      pubkey_auth: "no",
      transport: buildCloudShellWsUrl(host, { port: 22, tokenPlaceholder: false }),
      notes: "Passwordless Bearer-JWT WebSocket TCP tunnel (primary path in gcloud 585.0.0)",
    },
    {
      tier: 2,
      remote_port: 2222,
      use_key: false,
      preferred_auth: "password",
      pubkey_auth: "no",
      transport: buildCloudShellWsUrl(host, { port: 2222, tokenPlaceholder: false }),
      notes: "Browser-parity WebSocket TCP port 2222 fallback (matches cloudshell-scs)",
    },
    {
      tier: 3,
      remote_port: 22,
      use_key: true,
      preferred_auth: "publickey",
      pubkey_auth: "yes",
      transport: buildCloudShellWsUrl(host, { port: 22, tokenPlaceholder: false }),
      notes: "Legacy AddPublicKey fallback; skips key upload cleanly when API returns HTTP 410 Gone",
    },
  ];
  return {
    environment: CLOUDSHELL_DEFAULT_ENV,
    web_host: host,
    websocket_urls: [
      buildCloudShellWsUrl(host, { port: 22, tokenPlaceholder: false }),
      buildCloudShellWsUrl(host, { port: 2222, tokenPlaceholder: false }),
    ],
    ssh_tiers: tiers,
    reauthorize_interval_seconds: authorizeSession ? REAUTHORIZE_INTERVAL_SECONDS : 0,
    add_public_key_deprecated_http_410: true,
    request_tty: false,
    remote_command: prefixedCommand,
    gcloud_ssh_argv: argv,
  };
}

function isKnownNegatedBooleanFlag(flagBase) {
  return flagBase.startsWith("--no-") && GCLOUD_BOOLEAN_FLAGS.has(`--${flagBase.slice(5)}`);
}

function normalizeGcloudTokens(args) {
  let tokens = args.map((t) => String(t).trim()).filter(Boolean);
  if (tokens.length > 0 && tokens[0].toLowerCase() === "gcloud") {
    tokens = tokens.slice(1);
  }
  const positionals = [];
  const unknownFlags = [];
  let stopFlagsPos = null;
  let whitespaceFlag = null;
  let skipNext = false;
  let stopFlags = false;
  for (const tok of tokens) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const low = tok.toLowerCase();
    if (!stopFlags && low === "--") {
      stopFlags = true;
      stopFlagsPos = positionals.length;
      continue;
    }
    if (!stopFlags && low.startsWith("-")) {
      const eqIdx = low.indexOf("=");
      const flagBase = eqIdx === -1 ? low : low.slice(0, eqIdx);
      if (/\s/.test(flagBase)) {
        if (whitespaceFlag === null) whitespaceFlag = tok;
        continue;
      }
      if (eqIdx !== -1) {
        if (!GCLOUD_VALUE_FLAGS.has(flagBase) && !GCLOUD_BOOLEAN_FLAGS.has(flagBase)) {
          unknownFlags.push([positionals.length, flagBase]);
        }
        continue;
      }
      if (GCLOUD_VALUE_FLAGS.has(low)) {
        skipNext = true;
        continue;
      }
      if (GCLOUD_BOOLEAN_FLAGS.has(low) || isKnownNegatedBooleanFlag(low)) {
        continue;
      }
      unknownFlags.push([positionals.length, low]);
      continue;
    }
    if (positionals.length === 0 && GCLOUD_PRERELEASE_TRACKS.has(low)) {
      continue;
    }
    positionals.push(low);
  }
  return {
    positionals,
    normalized: positionals.join(" "),
    unknownFlags,
    stopFlagsPos,
    whitespaceFlag,
  };
}

export function normalizeGcloudArgs(args) {
  return normalizeGcloudTokens(args).normalized;
}

function tokensPrefixMatches(positionals, prefix) {
  const parts = prefix.split(" ");
  if (positionals.length < parts.length) return false;
  for (let i = 0; i < parts.length; i += 1) {
    if (positionals[i] !== parts[i]) return false;
  }
  return true;
}

export function classifyGcloudMcpRoute(args) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "gcloud args must be a non-empty array");
  }
  const rawJoined = args.join(" ");
  if (args.some((tok) => SHELL_META_RE.test(String(tok)))) {
    return {
      normalized_command: rawJoined,
      route: "rejected-shell-metachar",
      allowed_in_gcloud_mcp: false,
      human_gate_required: true,
      reason: "Shell chaining, backgrounding, pipes, subshells, NUL bytes, and redirection are forbidden in gcloud-mcp and require explicit single-command argv.",
      matched_rule: "shell-metachar",
    };
  }

  const lowerTokens = args.map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  let destructiveFlag = null;
  for (const low of lowerTokens) {
    const flagBase = low.startsWith("-") ? low.split("=", 1)[0] : "";
    if (flagBase === "--dangerously-skip-permissions") {
      return {
        normalized_command: rawJoined,
        route: "human-gate",
        allowed_in_gcloud_mcp: false,
        human_gate_required: true,
        reason: "Bypassing tool permissions requires explicit WAITING_FOR_HUMAN authorization.",
        matched_rule: "--dangerously-skip-permissions",
      };
    }
    if (flagBase === "--flags-file" || flagBase.startsWith("--flags-file")) {
      return {
        normalized_command: rawJoined,
        route: "human-gate",
        allowed_in_gcloud_mcp: false,
        human_gate_required: true,
        reason: "External --flags-file injects opaque arguments invisible to static ACL routing and requires WAITING_FOR_HUMAN approval.",
        matched_rule: "--flags-file",
      };
    }
    if (
      CREDENTIAL_OVERRIDE_FLAGS.has(flagBase)
      || ["--impersonate", "--credential-file", "--access-token-file", "--authorization-token-file", "--authority-selector"].some((p) => flagBase.startsWith(p))
    ) {
      return {
        normalized_command: rawJoined,
        route: "human-gate",
        allowed_in_gcloud_mcp: false,
        human_gate_required: true,
        reason: `Credential, endpoint, or SDK override flag ${JSON.stringify(flagBase)} changes privilege/identity/target scope and requires explicit WAITING_FOR_HUMAN approval.`,
        matched_rule: flagBase,
      };
    }
    if (SENSITIVE_OR_SIDEEFFECT_FLAGS.has(flagBase)) {
      return {
        normalized_command: rawJoined,
        route: "human-gate",
        allowed_in_gcloud_mcp: false,
        human_gate_required: true,
        reason: `Sensitive, log-dumping, diagnostic, or file-writing flag ${JSON.stringify(flagBase)} requires explicit WAITING_FOR_HUMAN approval.`,
        matched_rule: flagBase,
      };
    }
    if (destructiveFlag === null && DESTRUCTIVE_FLAG_RE.test(low)) {
      destructiveFlag = flagBase;
    }
  }

  const { positionals, normalized: norm, unknownFlags, stopFlagsPos, whitespaceFlag } = normalizeGcloudTokens(args);
  if (whitespaceFlag !== null) {
    return {
      normalized_command: norm || rawJoined,
      route: "human-gate",
      allowed_in_gcloud_mcp: false,
      human_gate_required: true,
      reason: "Whitespace inside a single gcloud flag argv token prevents safe static flag classification; pass each gcloud argument as a separate argv token instead of a space-joined string.",
      matched_rule: "whitespace-in-argv-token",
    };
  }
  const leadingUnknown = unknownFlags.find(([pos]) => pos === 0)?.[1] ?? null;
  if (leadingUnknown !== null) {
    return {
      normalized_command: norm || rawJoined,
      route: "human-gate",
      allowed_in_gcloud_mcp: false,
      human_gate_required: true,
      reason: `Unrecognized leading flag ${JSON.stringify(leadingUnknown)} before command group; failing closed to prevent positional shift or global-flag bypasses.`,
      matched_rule: `unknown-leading-flag:${leadingUnknown}`,
    };
  }
  if (positionals.length === 0) {
    throw new BridgePolicyError("INVALID_ARGUMENT", "No positional gcloud command tokens found");
  }

  for (const denied of GCLOUD_MCP_DEFAULT_DENY) {
    if (tokensPrefixMatches(positionals, denied)) {
      if (denied === "cloud-shell ssh") {
        return {
          normalized_command: norm,
          route: "cloudshell-agy-bridge",
          allowed_in_gcloud_mcp: false,
          human_gate_required: destructiveFlag !== null,
          reason: "Denied by @google-cloud/gcloud-mcp default_deny; route to ai-shed-gcp Cloud Shell WebSocket-SSH + ACP/stream-json bridge.",
          matched_rule: denied,
        };
      }
      return {
        normalized_command: norm,
        route: "ssh-or-interactive-bridge",
        allowed_in_gcloud_mcp: false,
        human_gate_required: denied.includes("tpus") || destructiveFlag !== null,
        reason: "Denied by @google-cloud/gcloud-mcp default_deny (interactive/SSH/tunnel); use dedicated non-interactive bridge.",
        matched_rule: denied,
      };
    }
  }

  for (const [prefix, reason] of SECRET_EXPOSURE_GCLOUD_PREFIXES) {
    if (tokensPrefixMatches(positionals, prefix.trim())) {
      return {
        normalized_command: norm,
        route: "human-gate",
        allowed_in_gcloud_mcp: false,
        human_gate_required: true,
        reason,
        matched_rule: prefix.trim(),
      };
    }
  }

  if (positionals.length >= 3 && positionals[0] === "config" && (positionals[1] === "get" || positionals[1] === "get-value")) {
    for (const propName of positionals.slice(2)) {
      if (
        SENSITIVE_CONFIG_PROPERTIES.has(propName)
        || propName.startsWith("auth/")
        || ["password", "secret", "token"].some((tok) => propName.includes(tok))
      ) {
        return {
          normalized_command: norm,
          route: "human-gate",
          allowed_in_gcloud_mcp: false,
          human_gate_required: true,
          reason: `Reading sensitive gcloud config property ${JSON.stringify(propName)} requires WAITING_FOR_HUMAN approval.`,
          matched_rule: `config-sensitive:${propName}`,
        };
      }
    }
  }

  if (destructiveFlag !== null) {
    return {
      normalized_command: norm,
      route: "human-gate",
      allowed_in_gcloud_mcp: true,
      human_gate_required: true,
      reason: `Destructive or mutating flag ${JSON.stringify(destructiveFlag)} requires WAITING_FOR_HUMAN approval.`,
      matched_rule: destructiveFlag,
    };
  }

  if (tokensPrefixMatches(positionals, "services mcp enable")) {
    const interleavedNoop = unknownFlags.find(([pos]) => pos < 3)?.[1] ?? null;
    if (interleavedNoop !== null || (stopFlagsPos !== null && stopFlagsPos < 3)) {
      return {
        normalized_command: norm,
        route: "human-gate",
        allowed_in_gcloud_mcp: false,
        human_gate_required: true,
        reason: "Unrecognized flag or '--' interleaved before command path completed; failing closed.",
        matched_rule: `unknown-interleaved-flag:${interleavedNoop ?? "--"}`,
      };
    }
    return {
      normalized_command: norm,
      route: "noop-use-services-enable",
      allowed_in_gcloud_mcp: true,
      human_gate_required: false,
      reason: "gcloud beta services mcp enable is removed/no-op in gcloud 585.0.0; use `gcloud services enable` (human-gated) instead.",
      matched_rule: "services mcp enable",
    };
  }

  for (const roPrefix of READ_ONLY_GCLOUD_COMMAND_PATHS) {
    if (tokensPrefixMatches(positionals, roPrefix)) {
      const prefixLen = roPrefix.split(" ").length;
      const interleaved = unknownFlags.find(([pos]) => pos < prefixLen)?.[1] ?? null;
      if (interleaved !== null) {
        return {
          normalized_command: norm,
          route: "human-gate",
          allowed_in_gcloud_mcp: false,
          human_gate_required: true,
          reason: `Unrecognized flag ${JSON.stringify(interleaved)} interleaved before command path completed; failing closed to prevent positional shift or allowlist spoofing.`,
          matched_rule: `unknown-interleaved-flag:${interleaved}`,
        };
      }
      if (stopFlagsPos !== null && stopFlagsPos < prefixLen) {
        return {
          normalized_command: norm,
          route: "human-gate",
          allowed_in_gcloud_mcp: false,
          human_gate_required: true,
          reason: "End-of-flags separator '--' appeared before the gcloud command path completed; failing closed.",
          matched_rule: "premature-end-of-flags",
        };
      }
      return {
        normalized_command: norm,
        route: "gcloud-mcp",
        allowed_in_gcloud_mcp: true,
        human_gate_required: false,
        reason: "Verified read-only non-SSH gcloud command eligible for @google-cloud/gcloud-mcp run_gcloud_command.",
        matched_rule: `readonly:${roPrefix}`,
      };
    }
  }

  if (positionals.some((tok) => /\s/.test(tok))) {
    return {
      normalized_command: norm || rawJoined,
      route: "human-gate",
      allowed_in_gcloud_mcp: false,
      human_gate_required: true,
      reason: "Whitespace inside a gcloud command argv token prevents safe static command/flag classification; pass each gcloud argument as a separate argv token instead of a space-joined string.",
      matched_rule: "whitespace-in-argv-token",
    };
  }

  for (const [prefix, reason] of HUMAN_GATED_GCLOUD_PREFIXES) {
    if (tokensPrefixMatches(positionals, prefix.trim())) {
      return {
        normalized_command: norm,
        route: "human-gate",
        allowed_in_gcloud_mcp: true,
        human_gate_required: true,
        reason,
        matched_rule: prefix.trim(),
      };
    }
  }

  for (const verb of positionals) {
    if (HUMAN_GATED_VERBS.has(verb)) {
      return {
        normalized_command: norm,
        route: "human-gate",
        allowed_in_gcloud_mcp: true,
        human_gate_required: true,
        reason: `Mutating, destructive, deployment, or IAM verb ${JSON.stringify(verb)} requires WAITING_FOR_HUMAN approval.`,
        matched_rule: verb,
      };
    }
  }

  return {
    normalized_command: norm,
    route: "human-gate",
    allowed_in_gcloud_mcp: true,
    human_gate_required: true,
    reason: "Command is not on the verified read-only gcloud-mcp allowlist; failing closed behind WAITING_FOR_HUMAN approval.",
    matched_rule: "fail-closed-non-readonly",
  };
}

export function planCdpBrowserFallback({
  cdpEndpoint = "http://127.0.0.1:9223",
  authuser = 1,
  existingTargetIds = [],
  targetIdOverride = null,
} = {}) {
  let parsed;
  try {
    parsed = new URL(cdpEndpoint);
  } catch {
    throw new BridgePolicyError("INVALID_CDP_ENDPOINT", `Refusing invalid or non-loopback CDP endpoint ${JSON.stringify(cdpEndpoint)}`);
  }
  if (
    parsed.protocol !== "http:"
    || (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost")
    || !parsed.port
    || parsed.username
    || parsed.password
    || (parsed.pathname !== "" && parsed.pathname !== "/")
    || parsed.search
    || parsed.hash
  ) {
    throw new BridgePolicyError("INVALID_CDP_ENDPOINT", `Refusing invalid or non-loopback CDP endpoint ${JSON.stringify(cdpEndpoint)}`);
  }
  if (targetIdOverride !== null && targetIdOverride !== undefined && existingTargetIds.includes(targetIdOverride)) {
    throw new BridgePolicyError(
      "PROTECTED_CDP_TARGET",
      `Refusing to disturb pre-existing CDP target ${JSON.stringify(targetIdOverride)}; always create a dedicated new tab.`,
    );
  }
  if (!Number.isInteger(authuser) || authuser < 0 || authuser > 10) {
    throw new BridgePolicyError("INVALID_AUTHUSER", `Invalid authuser index: ${String(authuser)}`);
  }
  const base = `http://${parsed.hostname}:${parsed.port}`;
  return {
    mode: "isolated-new-tab-only",
    cdp_endpoint: base,
    create_tab_request: {
      method: "PUT",
      url: `${base}/json/new?https://shell.cloud.google.com/?authuser=${authuser}&show=terminal`,
    },
    protected_existing_targets: [...existingTargetIds],
    protected_terminal_tabs: ["Terminal tab 0 (cloudshell)"],
    required_terminal_action: "Click button 'Open a new tab' before entering any command; never type into Terminal tab 0.",
    close_created_tab_on_exit: true,
    postmessage_controller_ops: [
      "host_enter_shell_command",
      "expect_regex",
      "open_app",
      "close_app",
      "get_project",
      "get_web_preview_address",
    ],
  };
}

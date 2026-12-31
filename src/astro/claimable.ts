import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const base = "/api/v1/astro/claimable-sites";
const defaultCollector = "https://go.ezstats.io";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const secret = /^[0-9a-f]{64}$/;
const publicTrackingToken = /^(?:ez_)?[A-Za-z0-9]{32}$/;
const maxBytes = 32_768;

class ClaimableError extends Error {
  constructor(readonly code: string, readonly detail: string) {
    super(detail);
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function exactOrigin(value: unknown): value is string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" && url.origin === value;
}

function storedState(input: unknown) {
  const data = object(input);
  const { collector, site_id, origin, setup_token, proof_path, proof_token, fixture_secret, expires_at } = data;
  if (!exactOrigin(collector) || !exactOrigin(origin) || !matches(site_id, uuid)
      || !matches(setup_token, secret) || !matches(proof_token, secret)
      || !matches(fixture_secret, secret) || proof_path !== `/.well-known/ezstats-claim-${site_id}.json`
      || typeof expires_at !== "string" || !Number.isFinite(Date.parse(expires_at))) {
    throw new ClaimableError("invalid_claimable_state", "The claimable site state was missing or invalid.");
  }
  return { schema_version: 1, collector, site_id, origin, setup_token, proof_path, proof_token, fixture_secret, expires_at };
}

async function readState(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > maxBytes) {
      throw new ClaimableError("unsafe_state_file", "Use a regular, private state file with permissions 0600.");
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new ClaimableError("unsafe_state_file", "The state file changed while reading.");
    return JSON.parse(buffer.subarray(0, bytesRead).toString());
  } finally {
    await file.close();
  }
}

async function post(url: string, payload: object, token?: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) throw new ClaimableError("collector_response_too_large", "The collector returned an oversized response.");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
  }
  const data = object(JSON.parse(Buffer.concat(chunks).toString()));
  if (!response.ok || data.success !== true) {
    const remote = object(data.error).code;
    const code = matches(remote, /^[a-z][a-z0-9_]{0,63}$/) ? remote : "collector_request_failed";
    throw new ClaimableError(code, `The collector did not complete the operation (HTTP ${response.status}).`);
  }
  return data;
}

function writeJson(value: object) {
  console.log(JSON.stringify(value, null, 2));
}

function claimedSummary(siteId: string, unchanged: boolean) {
  writeJson({ schema_version: 1, status: "claimed", site_id: siteId, unchanged,
    next: "Use astro init with the public tracking token saved in the private state file to enable standard analytics." });
}

async function saveNew(path: string, value: () => Promise<object>) {
  const file = await open(path, "wx", 0o600);
  try {
    const data = await value();
    await file.writeFile(JSON.stringify(data, null, 2) + "\n");
    await file.sync();
    return data;
  } catch (error) {
    await unlink(path).catch(() => undefined);
    throw error;
  } finally {
    await file.close();
  }
}

export async function claimableCli(args: string[]): Promise<number> {
  try {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        site: { type: "string" }, collector: { type: "string" },
        state: { type: "string" }, output: { type: "string" },
      },
    });
    const command = positionals[0];
    if (positionals.length !== 1 || !values.state
        || (command === "start" && (!values.site || values.output))
        || (command !== "start" && values.site)
        || (command === "fixture" && (!values.output || values.collector))
        || (command === "claim" && values.output)
        || !["start", "fixture", "claim"].includes(command)) {
      throw new ClaimableError("invalid_arguments", "Use astro claimable start, fixture or claim with --state <private file>.");
    }

    const path = resolve(values.state);
    if (command === "start") {
      const origin = values.site;
      const collector = values.collector ?? defaultCollector;
      if (!exactOrigin(origin) || !exactOrigin(collector)) {
        throw new ClaimableError("invalid_origin", "Use exact HTTPS origins without paths or trailing slashes.");
      }
      const saved = object(await saveNew(path, async () => {
        const result = await post(collector + base, { origin });
        if (result.origin !== origin) throw new ClaimableError("origin_mismatch", "The collector returned a different origin.");
        return storedState({ ...result, collector });
      }));
      writeJson({ schema_version: 1, status: "proof_required", site_id: saved.site_id, origin: saved.origin, proof_path: saved.proof_path,
        expires_at: saved.expires_at, next: "Export the fixture state, deploy the Astro fixture, then run fixture:verify." });
      return 0;
    }

    const saved = object(await readState(path));
    if (command === "claim" && saved.schema_version === 1 && matches(saved.site_id, uuid)
        && exactOrigin(saved.origin) && exactOrigin(saved.collector)
        && saved.setup_token === undefined && matches(saved.tracking_token, publicTrackingToken)) {
      claimedSummary(saved.site_id, true);
      return 0;
    }
    const state = storedState(saved);
    if (command === "fixture") {
      const output = resolve(values.output!);
      const { setup_token: _setupToken, ...fixtureState } = state;
      await saveNew(output, async () => fixtureState);
      writeJson({ schema_version: 1, status: "fixture_ready", site_id: state.site_id,
        next: "Set EZSTATS_CLAIMABLE_STATE to the exported fixture file for fixture:build and fixture:serve." });
      return 0;
    }

    const collector = values.collector ?? defaultCollector;
    if (!exactOrigin(collector) || collector !== state.collector) {
      throw new ClaimableError("collector_mismatch", "Confirm a custom collector with --collector before using an owner credential.");
    }
    const owner = process.env.EZSTATS_API_KEY;
    if (!owner) throw new ClaimableError("owner_credential_required", "Set EZSTATS_API_KEY to a verified owner credential to claim the site.");
    const result = await post(`${state.collector}${base}/${state.site_id}/claim`, { setup_token: state.setup_token }, owner);
    if (!matches(result.tracking_token, publicTrackingToken) || result.site_id !== state.site_id) {
      throw new ClaimableError("invalid_claim_response", "The collector returned an invalid claim receipt.");
    }
    const newPath = `${path}.${randomUUID()}.tmp`;
    await saveNew(newPath, async () => ({ schema_version: 1, site_id: result.site_id, origin: state.origin, collector: state.collector,
      tracking_token: result.tracking_token }));
    try {
      await rename(newPath, path);
    } finally {
      await unlink(newPath).catch(() => undefined);
    }
    claimedSummary(state.site_id, false);
    return 0;
  } catch (error) {
    const failure = error instanceof ClaimableError ? error
      : (error as NodeJS.ErrnoException).code === "EEXIST" ? new ClaimableError("state_file_exists", "Choose a new state file path. Existing files are preserved.")
      : new ClaimableError("claimable_operation_failed", "Check the command arguments, state file permissions, and collector connection.");
    writeJson({ schema_version: 1, status: "action_required", code: failure.code, next: failure.detail });
    return 2;
  }
}

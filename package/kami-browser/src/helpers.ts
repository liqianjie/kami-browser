import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { setOverrides, state } from "./state.js";
import {
  buildKamiError,
  invokeKami,
  probeAgentControl,
} from "./kami-errors.js";
import { help as helpRuntime, formatHelp } from "./help-runtime.js";
import { validatePublicApiOptions } from "./public-api-schema.js";
import { createStaleKamiBrowserGuard } from "./skill-migration.js";
import { bufferOutput } from "./output-sink.js";
import { cdp, decodeUnserializableJsValue, js } from "./cdp-eval.js";
import * as pointer from "./driver/pointer.js";
import * as keyboard from "./driver/keyboard.js";
import * as nav from "./driver/nav.js";
import * as observe from "./driver/observe.js";
import * as waits from "./driver/waits.js";
import * as files from "./driver/files.js";
import { browserFetch, serverFetch } from "./http.js";
import {
  captureTaskSpaceUserBoundary,
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
  rollbackCreatedTaskSpace,
} from "./page-model.js";
import {
  loadBrowserToolSource,
  loadLearnedContext,
  runNodeSiteTool,
  siteSkillsForUrl as siteSkillsForUrlCore,
  wrapBrowserTool,
} from "./learning/index.js";

export { NAME } from "./state.js";
export { cdp, js } from "./cdp-eval.js";
export {
  click,
  doubleClick,
  hover,
  dragMouse,
  scroll,
  scrollBy,
  scrollToBottomUntil,
} from "./driver/pointer.js";
export {
  pressKey,
  typeText,
  fillInput,
  dispatchKey,
} from "./driver/keyboard.js";
export {
  INTERNAL_URL_PREFIXES,
  pageInfo,
  listTabs,
  currentTab,
  switchTab,
  openOrReuseTab,
  closeTab,
  gotoUrl,
  gotoAndWait,
  ensureRealTab,
  iframeTarget,
} from "./driver/nav.js";
export {
  snapshot,
  snapshotRaw,
  snapshotText,
  captureScreenshot,
  elementCenter,
  drainEvents,
} from "./driver/observe.js";
export {
  wait,
  waitForLoad,
  waitForElement,
  waitForNetworkIdle,
} from "./driver/waits.js";
export { uploadFile } from "./driver/files.js";
export { browserFetch, serverFetch } from "./http.js";

/**
 * List Agent-owned and user-owned spaces exposed by KamiBrowser.
 * Use the numeric id as the stable locator; display names may be duplicated.
 * @returns {Promise<Array<{taskId:string,id:number,name:string,createdBy?:string,ownership?:string,profileId?:string,profileName?:string,recentTabTitles?:string[]}>>}
 */
export async function listTaskSpaces() {
  const kami = globalThis.kami;
  if (!kami || typeof kami.listTaskSpaces !== "function") {
    throw new Error("listTaskSpaces requires kami.listTaskSpaces");
  }
  return normalizeTaskSpaces(
    await invokeKami("listTaskSpaces", () => kami.listTaskSpaces()),
  );
}

/**
 * List browser environments (profiles) that may be selected when creating a
 * task space. Each environment is a separate account: its own cookies and
 * sign-ins, fingerprint (template, timezone, languages, hardware, screen) and
 * proxy. Profile ids are stable locators; display names are not guaranteed
 * unique. KamiBrowser also reports `template`, `identity`, `proxy` and `open`.
 * @returns {Promise<Array<{id:string,name:string,isDefault:boolean,template?:string,identity?:object,proxy?:string,open?:boolean}>>}
 */
export async function profiles() {
  const kami = globalThis.kami;
  if (!kami || typeof kami.listProfiles !== "function") {
    throw new Error("profiles requires kami.listProfiles");
  }
  const result = await invokeKami("profiles", () => kami.listProfiles());
  if (
    !Array.isArray(result?.profiles) ||
    !result.profiles.every(
      (profile) =>
        profile &&
        typeof profile.id === "string" &&
        profile.id.length > 0 &&
        typeof profile.name === "string" &&
        typeof profile.isDefault === "boolean",
    )
  ) {
    throw new Error("profiles expected entries with id, name, and isDefault");
  }
  return result.profiles;
}

/*
 * Task space ownership policy (`ownership`: "agent" | "agentDelegatedToUser" | "user").
 * "agent" and "agentDelegatedToUser" are both agent-owned (see isAgentOwned) — the
 * latter is the agent's own space with control temporarily handed to the user
 * (handoff or GUI takeover). The user-control boundary is enforced at the native
 * bridge when real commands run, not here. The rows below describe what each helper
 * does when the target space is user-owned:
 *
 *   taskSpace / useOrCreateTaskSpace    -> by name: throws KAMI_TASK_SPACE_NAME_IN_USE;
 *                                          by id: selects it unclaimed (user-control error surfaces)
 *   switchTaskSpace                     -> throws (agent-owned only)
 *   claimTaskSpace                      -> claims it (ownership transfers to the agent), then selects it
 *   handOffTaskSpace                    -> skipped, resolves { done: false, skipped: "user-owned" }
 *   completeTaskSpace { keep: true }    -> skipped, resolves { done: false, skipped: "user-owned" }
 *   completeTaskSpace { keep: false }   -> claims it, then closes it
 *   takeOverTaskSpace / waitForAgentControl -> no ownership check (operates as-is)
 *
 * Keep this table in sync with the one in skill-body/SKILL.md.
 */

/**
 * Whether the agent owns the space. "agentDelegatedToUser" is still agent-owned —
 * the agent created it but control is temporarily with the user (handoff / GUI
 * takeover). Selecting such a space is fine; the user-control boundary is enforced
 * separately at the native bridge when real commands run.
 * @param {string|undefined} ownership
 * @returns {boolean}
 */
function isAgentOwned(ownership) {
  return ownership === "agent" || ownership === "agentDelegatedToUser";
}

/**
 * Select an existing task space by id/name for the current Node invocation.
 * @param {string|number} nameOrId Task space id or name.
 * @returns {Promise<{taskId:string,id:number,name:string,createdBy?:string,ownership?:string,recentTabTitles?:string[]}>}
 */
export async function switchTaskSpace(nameOrId) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.useTaskSpace !== "function") {
    throw new Error("switchTaskSpace requires kami.useTaskSpace");
  }
  const space = await findTaskSpace(nameOrId, "switchTaskSpace");
  if (!isAgentOwned(space.ownership)) {
    throw new Error(
      `switchTaskSpace requires an agent-owned task space, got ownership ${JSON.stringify(space.ownership)}`,
    );
  }
  return selectTaskSpace(kami, space, "switchTaskSpace");
}

/**
 * Create an agent-owned task space and select it for the current Node invocation.
 * @param {string} name Task space name.
 * @param {string} [profileId] Profile id returned by profiles().
 * @returns {Promise<{taskId:string,id:number,name:string,createdBy?:string,ownership?:string,recentTabTitles?:string[]}>}
 */
export async function newTaskSpace(name, profileId?: string) {
  assertTaskSpaceName("newTaskSpace", name);
  return (await createTaskSpaceResolution(name, profileId)).descriptor;
}

async function createTaskSpaceResolution(
  name,
  profileId?: string,
  options: { select?: boolean } = {},
) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.createTaskSpace !== "function") {
    throw new Error("newTaskSpace requires kami.createTaskSpace");
  }
  // Do not pass an explicit undefined: older native bindings reject extra
  // arguments, while newer builds accept profileId as the second argument.
  const created = normalizeTaskSpace(
    await invokeKami("newTaskSpace", () =>
      profileId === undefined
        ? kami.createTaskSpace(name)
        : kami.createTaskSpace(name, profileId),
    ),
  );
  if (!created) {
    throw new Error("newTaskSpace returned an invalid task space");
  }
  taskSpaceNumericId(created, "newTaskSpace");
  // The native create response currently omits ownership on some KamiBrowser
  // builds. Creation through this Agent API is itself authoritative.
  const createdByAgent = {
    ...created,
    ownership: created.ownership || "agent",
  };
  const descriptor =
    options.select === false
      ? createdByAgent
      : await selectTaskSpace(kami, createdByAgent, "newTaskSpace");
  return {
    descriptor,
    created: true,
  };
}

/**
 * Use an existing agent-owned task space, or create it when missing. A name held
 * by a user-owned space fails with KAMI_TASK_SPACE_NAME_IN_USE; a user-owned space
 * passed by numeric id is selected but not claimed (the
 * KAMI_TASK_SPACE_USER_IN_CONTROL error surfaces). Call claimTaskSpace(id) to take
 * ownership once the user asks.
 * @param {string|number} nameOrId Task space name or numeric id.
 * @returns {Promise<{taskId:string,id:number,name:string,createdBy?:string,ownership?:string,recentTabTitles?:string[]}>}
 */
export async function useOrCreateTaskSpace(nameOrId) {
  assertTaskSpaceLocator("useOrCreateTaskSpace", nameOrId);
  return (await resolveTaskSpace(nameOrId)).descriptor;
}

async function resolveTaskSpace(
  nameOrId,
  options: {
    select?: boolean;
    op?: string;
    profileId?: string;
    url?: string;
    reuse?: boolean;
  } = {},
) {
  const op = options.op ?? "useOrCreateTaskSpace";
  const allowReuse = options.reuse !== false;
  const spaces = await listTaskSpaces();
  if (typeof nameOrId === "number") {
    const existing = findMatchingTaskSpace(spaces, nameOrId);
    if (!existing) {
      throw new Error(`task space not found: ${nameOrId}`);
    }
    return resolveMatchedTaskSpace(existing, nameOrId, options, op);
  }

  const scopedSpaces = spaces.filter((space) =>
    matchesTargetProfile(space, options.profileId),
  );
  if (options.profileId !== undefined) {
    const anyNameMatch = findMatchingTaskSpace(spaces, nameOrId);
    if (
      anyNameMatch &&
      (!allowReuse ||
        !isAutoClaimableBackgroundSpace(anyNameMatch) ||
        !matchesTargetProfile(anyNameMatch, options.profileId))
    ) {
      throw new Error(
        `taskSpace profileId only applies when creating a new task space; ${JSON.stringify(nameOrId)} already exists`,
      );
    }
  }

  const existing = findMatchingTaskSpace(scopedSpaces, nameOrId);
  if (existing) {
    if (isAgentOwned(existing.ownership)) {
      return {
        descriptor:
          options.select === false
            ? existing
            : await selectTaskSpace(globalThis.kami, existing, op),
        created: false,
      };
    }
    if (existing.ownership === "user") {
      if (!allowReuse || !isAutoClaimableBackgroundSpace(existing)) {
        if (existing.name === nameOrId) {
          throw buildKamiError(
            {
              error: [
                `A task space named ${JSON.stringify(nameOrId)} already exists and belongs to the user (id ${existing.id}).`,
                `Do not take it over on your own. Ask the user whether to work in it; only if they agree, call claimTaskSpace(${existing.id}).`,
                "Otherwise use a different task space name.",
              ].join("\n"),
              error_code: "KAMI_TASK_SPACE_NAME_IN_USE",
            },
            op,
          );
        }
        return resolveMatchedTaskSpace(existing, nameOrId, options, op);
      }
      // Unoccupied background user space: let it compete in ranked selection so
      // exact URL / same-origin background spaces win over a same-name match.
    } else {
      throw new Error(
        `${op} cannot use task space ${JSON.stringify(nameOrId)} with ownership ${JSON.stringify(existing.ownership)}`,
      );
    }
  }

  if (allowReuse) {
    const candidates = rankBackgroundCandidates(
      scopedSpaces.filter(isAutoClaimableBackgroundSpace),
      { name: nameOrId, url: options.url },
    );
    for (const candidate of candidates) {
      const claimed = await tryClaimBackgroundSpace(
        candidate,
        nameOrId,
        options,
        op,
      );
      if (claimed) return claimed;
    }
  }

  return createTaskSpaceResolution(nameOrId, options.profileId, {
    select: options.select,
  });
}

async function resolveMatchedTaskSpace(existing, nameOrId, options, op) {
  if (isAgentOwned(existing.ownership)) {
    return {
      descriptor:
        options.select === false
          ? existing
          : await selectTaskSpace(globalThis.kami, existing, op),
      created: false,
    };
  }
  if (existing.ownership === "user") {
    // Explicitly targeted by id: don't claim it here. Select it as-is; the user
    // stays in control, so KAMI_TASK_SPACE_USER_IN_CONTROL surfaces (as
    // kami-browser's owned guidance, not the raw native text).
    return {
      descriptor:
        options.select === false
          ? existing
          : await selectTaskSpace(globalThis.kami, existing, op),
      created: false,
    };
  }
  throw new Error(
    `${op} cannot use task space ${JSON.stringify(nameOrId)} with ownership ${JSON.stringify(existing.ownership)}`,
  );
}

function matchesTargetProfile(space, profileId?: string) {
  if (profileId !== undefined && profileId !== "default") {
    return space.profileId === profileId;
  }
  return space.isDefaultProfile !== false;
}

function isAutoClaimableBackgroundSpace(space) {
  if (typeof space?.claimable === "boolean") {
    return space.claimable && space.visible === false;
  }
  return space?.visible === false && space?.ownership === "user";
}

function parseUrlSafe(value: unknown): URL | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function scoreBackgroundCandidate(space, { name, url }) {
  const targetUrl = parseUrlSafe(url);
  const tabs = Array.isArray(space.tabs) ? space.tabs : [];
  if (targetUrl) {
    const exactMatch = tabs.some((tab) => {
      const parsed = parseUrlSafe(tab?.url);
      return parsed ? parsed.href === targetUrl.href : tab?.url === url;
    });
    if (exactMatch) return 4;
    if (targetUrl.origin !== "null") {
      const originMatch = tabs.some((tab) => {
        const parsed = parseUrlSafe(tab?.url);
        return parsed ? parsed.origin === targetUrl.origin : false;
      });
      if (originMatch) return 3;
    }
  }
  if (space.name === name || space.taskId === name) return 2;
  if (space.createdBy === "agent") return 1;
  return 0;
}

function rankBackgroundCandidates(spaces, criteria) {
  return spaces
    .map((space, index) => ({
      space,
      index,
      score: scoreBackgroundCandidate(space, criteria),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.space);
}

async function tryClaimBackgroundSpace(candidate, name, options, op) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.claimTaskSpace !== "function") {
    return null;
  }
  const id = taskSpaceNumericId(candidate, op);
  let rawClaimed;
  try {
    rawClaimed = await invokeKami(op, () =>
      kami.claimTaskSpace(id, name, { requireBackground: true }),
    );
  } catch (error) {
    if (
      error?.error_code === "KAMI_TASK_SPACE_FOREGROUND" ||
      error?.error_code === "KAMI_TASK_SPACE_UNAVAILABLE"
    ) {
      return null;
    }
    throw error;
  }
  const claimed = normalizeTaskSpace(rawClaimed);
  if (!claimed) {
    throw new Error(`${op} returned an invalid task space`);
  }
  taskSpaceNumericId(claimed, op);
  const descriptor = {
    ...claimed,
    ownership: "agent",
    createdBy: candidate.createdBy ?? claimed.createdBy,
  };
  return {
    descriptor:
      options.select === false
        ? descriptor
        : await selectTaskSpace(kami, descriptor, op),
    created: false,
    reused: {
      url: options.url,
      createdBy: candidate.createdBy ?? claimed.createdBy,
    },
  };
}

/**
 * Return the v2 object handle for an existing task space, or create the space
 * when a string name does not exist. By default, unoccupied background spaces
 * in the target environment are automatically claimed and reused.
 * @param {string|number} nameOrId Task space name or numeric id.
 * @param {{profileId?:string,url?:string,reuse?:boolean}} [options] Resolution/creation options for a named space.
 * @returns {Promise<import('./page-model.js').TaskSpace>}
 */
export async function taskSpace(
  nameOrId,
  options: { profileId?: string; url?: string; reuse?: boolean } = {},
) {
  assertTaskSpaceLocator("taskSpace", nameOrId);
  validatePublicApiOptions("taskSpace", options);
  const { profileId, url, reuse } = options;
  if (typeof nameOrId !== "string" && profileId !== undefined) {
    throw new TypeError(
      "taskSpace profileId can only be used with a new task-space name",
    );
  }
  return initializeResolvedTaskSpace(
    await resolveTaskSpace(nameOrId, {
      select: false,
      op: "taskSpace",
      profileId,
      url,
      reuse,
    }),
  );
}

async function initializeResolvedTaskSpace(resolution) {
  const task = createTaskSpaceHandle(resolution.descriptor);
  if (resolution.reused) {
    await initializeTaskSpaceHandle(task, { reused: resolution.reused });
    return task;
  }
  if (!resolution.created) {
    await initializeTaskSpaceHandle(task);
    return task;
  }

  try {
    await initializeTaskSpaceHandle(task, { created: true });
    return task;
  } catch (error) {
    // A fresh space must not survive without its canonical p1 ledger entry.
    // Preserve the initialization error if native rollback is unavailable.
    await rollbackCreatedTaskSpace(task).catch(() => {});
    throw error;
  }
}

/**
 * Claim a user-owned task space (ownership transfers to the agent) and select it
 * for the current Node invocation. Resolves the space by id/name, claims it via
 * kami.claimTaskSpace, then selects it.
 * @param {string|number} nameOrId Task space id or name.
 * @returns {Promise<import('./page-model.js').TaskSpace>}
 */
export async function claimTaskSpace(nameOrId) {
  const space = await findTaskSpace(nameOrId, "claimTaskSpace");
  const claimed = await claimResolvedTaskSpace(space, "claimTaskSpace");
  const task = createTaskSpaceHandle({ ...claimed, ownership: "agent" });
  await captureTaskSpaceUserBoundary(task);
  await initializeTaskSpaceHandle(task);
  return task;
}

async function claimResolvedTaskSpace(space, op = "claimTaskSpace") {
  const kami = globalThis.kami;
  if (!kami || typeof kami.claimTaskSpace !== "function") {
    throw new Error(`${op} requires kami.claimTaskSpace`);
  }
  const id = taskSpaceNumericId(space, op);
  const claimed = normalizeTaskSpace(
    // An empty name would rename the Space while claiming it; omit it so an
    // unnamed user Space keeps its UI placeholder.
    await invokeKami(op, () =>
      space.name
        ? kami.claimTaskSpace(id, space.name)
        : kami.claimTaskSpace(id),
    ),
  );
  if (!claimed) {
    throw new Error(`${op} returned an invalid task space`);
  }
  taskSpaceNumericId(claimed, op);
  return selectTaskSpace(kami, claimed, op);
}

async function selectTaskSpace(kami, space, op: string) {
  if (!kami || typeof kami.useTaskSpace !== "function") {
    throw new Error(`${op} requires kami.useTaskSpace`);
  }
  await invokeKami(op, () => kami.useTaskSpace(taskSpaceNumericId(space, op)));
  return space;
}

async function selectTaskSpaceIfProvided(
  kami,
  nameOrId?: string | number,
  op = "taskSpace",
) {
  if (nameOrId === undefined) return;
  const match = await findTaskSpace(nameOrId, op);
  await selectTaskSpace(kami, match, op);
}

/**
 * Finish working on a task space. With `{ keep: true }` the page stays open
 * with the agent overlay dismissed so the user can review the result; with
 * `{ keep: false }` the task space is closed entirely.
 * User-owned spaces: `keep:true` is skipped (the user already has the page) and
 * resolves `{ done: false, skipped: "user-owned" }`; `keep:false` claims the
 * space first, then closes it.
 * @param {string|number} nameOrId Task space id or name.
 * @param {{ keep: boolean }} options Required. `keep:true` hands the page to the user; `keep:false` closes the space.
 * @returns {Promise<{done: boolean, skipped?: "user-owned"}>} `{ done: true }` when the space was completed or closed; `{ done: false, skipped: "user-owned" }` when nothing was done.
 */
export async function completeTaskSpace(
  nameOrId: string | number,
  options: { keep: boolean },
) {
  if (
    (typeof nameOrId !== "string" && typeof nameOrId !== "number") ||
    nameOrId === ""
  ) {
    throw new Error("completeTaskSpace requires a task space name or id");
  }
  if (!options || typeof options.keep !== "boolean") {
    throw new Error("completeTaskSpace requires { keep: boolean }");
  }
  const kami = globalThis.kami;
  if (!kami) {
    throw new Error("completeTaskSpace requires kami runtime");
  }
  const spaces = await listTaskSpaces();
  const match = findMatchingTaskSpace(spaces, nameOrId);
  if (!match) {
    throw new Error(`task space not found: ${nameOrId}`);
  }
  if (options.keep) {
    if (match.ownership === "user") {
      return { done: false, skipped: "user-owned" as const };
    }
    await selectTaskSpace(kami, match, "completeTaskSpace");
    if (typeof kami.completeTaskSpace !== "function") {
      throw new Error("completeTaskSpace requires kami.completeTaskSpace");
    }
    await invokeKami("completeTaskSpace", () => kami.completeTaskSpace());
  } else {
    if (match.ownership === "user") {
      await claimResolvedTaskSpace(match, "completeTaskSpace");
    } else {
      await selectTaskSpace(kami, match, "completeTaskSpace");
    }
    if (typeof kami.closeTaskSpace !== "function") {
      throw new Error("completeTaskSpace requires kami.closeTaskSpace");
    }
    await invokeKami("completeTaskSpace", () => kami.closeTaskSpace());
  }
  return { done: true };
}

/**
 * Hand off a task space back to the user, hiding the agent overlay.
 * User-owned spaces are skipped (the user already controls them) and resolve
 * `{ done: false, skipped: "user-owned" }`.
 * @param {string|number} [nameOrId] Task space id or name. If provided, switches to that space first.
 * @returns {Promise<{done: boolean, skipped?: "user-owned"}>} `{ done: true }` when control was handed off; `{ done: false, skipped: "user-owned" }` when nothing was done.
 */
export async function handOffTaskSpace(nameOrId?: string | number) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.handOffTaskSpace !== "function") {
    throw new Error("handOffTaskSpace requires kami.handOffTaskSpace");
  }
  if (nameOrId !== undefined) {
    const match = await findTaskSpace(nameOrId, "handOffTaskSpace");
    if (match.ownership === "user") {
      return { done: false, skipped: "user-owned" as const };
    }
    await selectTaskSpace(kami, match, "handOffTaskSpace");
  }
  await invokeKami("handOffTaskSpace", () => kami.handOffTaskSpace());
  return { done: true };
}

/**
 * Take over a task space, showing the agent overlay to indicate work has resumed.
 * @param {string|number} [nameOrId] Task space id or name. If provided, switches to that space first.
 * @returns {Promise<import('./page-model.js').TaskSpace|void>} A TaskSpace when a name or id is provided; otherwise preserves the selected-space form's void result.
 */
export async function takeOverTaskSpace(nameOrId?: string | number) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.takeOverTaskSpace !== "function") {
    throw new Error("takeOverTaskSpace requires kami.takeOverTaskSpace");
  }
  let descriptor;
  if (nameOrId !== undefined) {
    descriptor = await findTaskSpace(nameOrId, "takeOverTaskSpace");
    await selectTaskSpace(kami, descriptor, "takeOverTaskSpace");
  }
  await invokeKami("takeOverTaskSpace", () => kami.takeOverTaskSpace());
  if (descriptor) {
    const task = createTaskSpaceHandle({ ...descriptor, ownership: "agent" });
    // Repeatedly ensuring control over an already agent-controlled space is a
    // no-op, not a user interaction boundary. Only delegated spaces can have
    // gained tabs through user activity since the Agent last controlled them.
    if (descriptor.ownership === "agentDelegatedToUser") {
      await captureTaskSpaceUserBoundary(task);
    }
    await initializeTaskSpaceHandle(task);
    return task;
  }
}

/**
 * Probe whether the agent currently holds control of the active task space.
 * Module-private; used by waitForAgentControl. Uses kami.snapshot, which
 * rejects under user-control (per kami-bindings spec) — a reliable
 * synchronous-error signal that raw CDP sends can't provide. Other rejections
 * (task not found, internal errors) propagate so the caller fails fast instead
 * of busy-looping until timeout.
 */
async function probeCurrentAgentControl() {
  const kami = globalThis.kami;
  if (!kami || typeof kami.snapshot !== "function") return false;
  return probeAgentControl(() => kami.snapshot({ maxResultLength: 1 }));
}

/**
 * Block until the agent regains control of the named task space.
 * Polls a harmless probe until it succeeds, or throws when the timeout
 * elapses. Read-only — does not call takeOverTaskSpace.
 * @param {string|number} nameOrId Task space id or name.
 * @param {{ interval?: number, timeout?: number }} [options] interval & timeout in seconds (default 20s / 600s).
 * @returns {Promise<void>}
 */
export async function waitForAgentControl(
  nameOrId: string | number,
  options: { interval?: number; timeout?: number } = {},
) {
  if (
    (typeof nameOrId !== "string" && typeof nameOrId !== "number") ||
    nameOrId === ""
  ) {
    throw new Error("waitForAgentControl requires a task space name or id");
  }
  const kami = globalThis.kami;
  if (!kami) {
    throw new Error("waitForAgentControl requires kami runtime");
  }
  await selectTaskSpaceIfProvided(kami, nameOrId, "waitForAgentControl");
  const interval = typeof options.interval === "number" ? options.interval : 20;
  const timeout = typeof options.timeout === "number" ? options.timeout : 600;
  const deadline = Date.now() + timeout * 1000;
  while (true) {
    if (await probeCurrentAgentControl()) return;
    if (Date.now() >= deadline) {
      throw new Error(`waitForAgentControl timed out after ${timeout}s`);
    }
    await waits.wait(interval);
  }
}

function normalizeTaskSpaces(raw) {
  if (Array.isArray(raw?.taskSpaces)) {
    return raw.taskSpaces.map(normalizeTaskSpace).filter(Boolean);
  }
  throw new Error("listTaskSpaces expected { taskSpaces: [...] }");
}

// `id` is the native locator. `name` and `taskId` are display values and are
// empty for a user Space that was never renamed, so they must not gate entries.
function normalizeTaskSpace(space) {
  if (space?.id === undefined || space?.id === null) {
    return null;
  }
  const name = space.name ?? space.taskId ?? "";
  return {
    ...space,
    taskId: space.taskId ?? name,
    name,
  };
}

function taskSpaceNumericId(space, op: string) {
  if (typeof space?.id !== "number" || !Number.isFinite(space.id)) {
    throw new Error(
      `${op} requires a numeric task space id, got ${JSON.stringify(space?.id)}`,
    );
  }
  return space.id;
}

async function findTaskSpace(nameOrId, op: string) {
  assertTaskSpaceLocator(op, nameOrId);
  const spaces = await listTaskSpaces();
  const match = findMatchingTaskSpace(spaces, nameOrId);
  if (!match) throw new Error(`task space not found: ${nameOrId}`);
  return match;
}

// Reject bad locators before any native call: an unmatched string name falls
// through to creating a space, so undefined must never reach that branch.
function assertTaskSpaceLocator(op: string, nameOrId: unknown) {
  if (typeof nameOrId === "number" && Number.isSafeInteger(nameOrId)) return;
  if (typeof nameOrId === "string" && nameOrId.trim() !== "") return;
  throw new TypeError(
    `${op} expects a task-space name (non-empty string) or numeric id, got ${describeLocator(nameOrId)}. ` +
      `listTaskSpaces() entries expose the numeric id as "id"; pass entry.id.`,
  );
}

function assertTaskSpaceName(op: string, name: unknown) {
  if (typeof name === "string" && name.trim() !== "") return;
  throw new TypeError(
    `${op} expects a non-empty task-space name, got ${describeLocator(name)}`,
  );
}

function describeLocator(value: unknown) {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || value == null) return String(value);
  return typeof value;
}

function findMatchingTaskSpace(spaces, nameOrId) {
  if (typeof nameOrId === "number") {
    return spaces.find((space) => space.id === nameOrId);
  }
  const byName = spaces.find(
    (space) => space.name === nameOrId || space.taskId === nameOrId,
  );
  if (byName) return byName;
  if (/^\d+$/.test(nameOrId)) {
    const id = Number(nameOrId);
    if (Number.isFinite(id)) {
      return spaces.find((space) => space.id === id);
    }
  }
  return undefined;
}

export async function siteSkillsForUrl(url) {
  return siteSkillsForUrlCore(url, {
    agentWorkspace: state.agentWorkspace(),
  });
}

/**
 * Return site skills matching a URL, or the current page URL when omitted.
 * @param {string} [url] URL to inspect for site skills.
 * @returns {Promise<Array<object|string>>}
 */
export async function siteSkills(url = undefined) {
  const targetUrl = url ?? (await nav.pageInfo()).url ?? "";
  return siteSkillsForUrl(targetUrl);
}

/**
 * Run a learned Node site tool with the helper context.
 * @param {string} siteId Site identifier.
 * @param {string} toolName Tool name within the site.
 * @param {object} [args] Tool arguments.
 * @returns {Promise<any>} Tool result.
 */
export async function runSiteTool(siteId, toolName, args: any = {}) {
  return runNodeSiteTool(siteId, toolName, args, helperContext(), {
    agentWorkspace: state.agentWorkspace(),
  });
}

/**
 * Run a learned browser-side site tool in the current page.
 * @param {string} siteId Site identifier.
 * @param {string} toolName Tool name within the site.
 * @param {object} [args] Tool arguments.
 * @returns {Promise<any>} Browser tool result.
 */
export async function runSiteBrowserTool(siteId, toolName, args: any = {}) {
  const source = await loadBrowserToolSource(siteId, toolName, {
    agentWorkspace: state.agentWorkspace(),
  });
  return js(wrapBrowserTool(source, args));
}

/**
 * Load learned context for the current page or a given URL.
 * Returns accumulated site knowledge: notes content, available tools, usage examples.
 * @param {string} [url] URL to inspect. Defaults to current page.
 * @returns {Promise<object>} Learned context with knowledge and tool signatures.
 */
export async function learnContext(url = undefined) {
  const targetUrl = url ?? (await nav.pageInfo()).url ?? "";
  return loadLearnedContext(targetUrl, {
    agentWorkspace: state.agentWorkspace(),
  });
}

/**
 * List TOTP entries configured for the current environment (never returns secrets).
 * @param {{spaceId?:number}} [options]
 */
export async function listTotp(options = {}) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.listTotp !== "function") {
    throw new Error("listTotp requires kami.listTotp");
  }
  return invokeKami("listTotp", () => kami.listTotp(options));
}

/**
 * Generate a live TOTP verification code for the current environment.
 * @param {string|{id?:string,query?:string,spaceId?:number}} [options]
 */
export async function getTotpCode(options = {}) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.getTotpCode !== "function") {
    throw new Error("getTotpCode requires kami.getTotpCode");
  }
  return invokeKami("getTotpCode", () => kami.getTotpCode(options));
}

/**
 * Read the latest verification code from the configured Email OTP source.
 * @param {{keyword?:string,notBeforeMs?:number,spaceId?:number}} [options]
 */
export async function fetchEmailOtp(options = {}) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.fetchEmailOtp !== "function") {
    throw new Error("fetchEmailOtp requires kami.fetchEmailOtp");
  }
  return invokeKami("fetchEmailOtp", () => kami.fetchEmailOtp(options));
}

/**
 * Read the latest verification code from the configured SMS OTP gateway.
 * @param {{keyword?:string,phone?:string,notBeforeMs?:number,spaceId?:number}} [options]
 */
export async function fetchSmsOtp(options = {}) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.fetchSmsOtp !== "function") {
    throw new Error("fetchSmsOtp requires kami.fetchSmsOtp");
  }
  return invokeKami("fetchSmsOtp", () => kami.fetchSmsOtp(options));
}

/**
 * Autofill an OTP code into the active page of the selected task space.
 * Pass a raw code string or `{ source: 'totp'|'email'|'sms', id?, query?, keyword?, phone?, notBeforeMs? }`.
 * @param {string|{code?:string,source?:'totp'|'email'|'sms',id?:string,query?:string,keyword?:string,phone?:string,notBeforeMs?:number}} codeOrOptions
 */
export async function fillOtp(codeOrOptions) {
  const kami = globalThis.kami;
  if (!kami || typeof kami.fillOtp !== "function") {
    throw new Error("fillOtp requires kami.fillOtp");
  }
  if (typeof codeOrOptions === "object" && codeOrOptions !== null) {
    validatePublicApiOptions("fillOtp", codeOrOptions);
  }
  return invokeKami("fillOtp", () => kami.fillOtp(codeOrOptions));
}

export function helperContext(
  extra: any = {},
  {
    printHelp = (text: string) => bufferOutput(`${text}\n`),
  }: { printHelp?: (text: string) => void } = {},
) {
  const { newTab: _newTab, ...publicNav } = nav;
  const all = {
    ...pointer,
    ...keyboard,
    ...publicNav,
    ...observe,
    ...waits,
    ...files,
    cdp,
    js,
    serverFetch,
    browserFetch,
    siteSkills,
    siteSkillsForUrl,
    runSiteTool,
    runSiteBrowserTool,
    learnContext,
    profiles,
    listTaskSpaces,
    switchTaskSpace,
    newTaskSpace,
    taskSpace,
    useOrCreateTaskSpace,
    claimTaskSpace,
    completeTaskSpace,
    handOffTaskSpace,
    takeOverTaskSpace,
    waitForAgentControl,
    listTotp,
    getTotpCode,
    fetchEmailOtp,
    fetchSmsOtp,
    fillOtp,
    ...extra,
  };
  return {
    ...all,
    // The formal 1.3 Skill starts through kamiBrowser.*. Keep a narrow guard so
    // stale conversations get a recovery instruction instead of a ReferenceError.
    kamiBrowser: createStaleKamiBrowserGuard(),
    // help() prints its text so `kami-browser nodejs -e 'help()'` shows it, and
    // still returns the text for scripts that already log or inspect it.
    help: (...names: string[]) => {
      const result = helpRuntime(all, ...names);
      const text =
        typeof result === "string"
          ? result
          : Array.isArray(result)
            ? result.map(formatHelp).join("\n\n")
            : formatHelp(result);
      printHelp(text);
      return text;
    },
  };
}

export async function loadAgentHelpers() {
  const path = join(state.agentWorkspace(), "agent_helpers.js");
  if (!existsSync(path)) {
    return {};
  }
  const module = await import(`${pathToFileURL(path).href}?t=${Date.now()}`);
  const out: Record<string, any> = {};
  for (const [name, value] of Object.entries(module)) {
    if (!name.startsWith("_")) {
      out[name] = value;
    }
  }
  return out;
}

export const __testing = { setOverrides, decodeUnserializableJsValue };

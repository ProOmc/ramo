// Example automation script for Ramo automations (ported semantics from
// OpenCode: packages/core/src/automation/code.ts + schema automation.ts).
//
// This runs with NO model call. Return nothing when the drive is healthy —
// that costs zero tokens. Return { send: { prompt } } to hand Ramo one task.
//
// Available tools (Ramo host bridge): tools.diskSpace(path), tools.fileExists(path),
// tools.stat(path), tools.readText(path, maxBytes), tools.listDir(path).
// Bindings: input = { state, now, runs, args } (also as globals state/now/runs/args).

const drive = args?.path || 'C:\\';
const minFreeBytes = Number(args?.minFreeBytes ?? 5 * 1024 * 1024 * 1024);
const space = await tools.diskSpace(drive);
if (!space) {
  return {
    send: {
      prompt: `Automation disk-space-check: could not read free space for ${drive}. Check whether that drive exists and report back.`,
    },
  };
}
console.log(`${drive} free ${space.freeBytes} of ${space.totalBytes} bytes`);
if (space.freeBytes >= minFreeBytes) return;
return {
  send: {
    prompt: `Automation disk-space-check: ${drive} is low on space — ${(space.freeBytes / 1024 ** 3).toFixed(1)} GiB free of ${(space.totalBytes / 1024 ** 3).toFixed(1)} GiB (threshold ${(minFreeBytes / 1024 ** 3).toFixed(1)} GiB). Find what is using the space and report back. Do not delete anything without asking me.`,
  },
};

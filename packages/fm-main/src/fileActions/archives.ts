import {
  access,
  chmod,
  lstat,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  statfs,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type ActionRequest, archiveStem, mutationPaths } from "@symmetria/fm-core/fileActions";
import { isAncestorPath } from "@symmetria/fm-core/overview/model";
import { type ActionProcesses, requireTool } from "./process.ts";

const MIN_FREE_BYTES = 64 * 1024 * 1024;

async function requireAbsent(path: string): Promise<void> {
  if (
    await lstat(path).then(
      () => true,
      () => false,
    )
  )
    throw new Error(`Destination already exists: ${path}`);
}
async function inspectTree(root: string, signal: AbortSignal): Promise<void> {
  const directories = [root];
  while (directories.length) {
    const directory = directories.pop();
    if (!directory) continue;
    // Fail on unreadable directories. They can hide links outside the stage.
    for (const name of await inspectContent(readdir(directory))) {
      signal.throwIfAborted();
      const path = join(directory, name);
      const info = await inspectContent(lstat(path));
      if (info.isDirectory()) directories.push(path);
      else if (info.isSymbolicLink()) await validateLink(path, root);
      else if (!info.isFile()) throw new Error("Archive contains a special file.");
    }
  }
}
async function inspectContent<T>(inspection: Promise<T>): Promise<T> {
  try {
    return await inspection;
  } catch (cause) {
    throw new Error("Archive contains content that cannot be inspected safely.", { cause });
  }
}

interface LinkWalk {
  location: string;
  remaining: string[];
  depth: number;
}
function requireWithin(root: string, target: string): void {
  const within = relative(root, target);
  if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within))
    throw new Error("Archive contains a link outside its destination.");
}
function followLink(root: string, target: string, walk: LinkWalk): void {
  if (++walk.depth > 40) throw new Error("Archive contains a cyclic or excessive symlink chain.");
  let components = target;
  if (isAbsolute(target)) {
    // Preserve the raw suffix: resolve() would collapse .. before following links.
    if (target !== root && !target.startsWith(`${root}${sep}`))
      throw new Error("Archive contains a link outside its destination.");
    walk.location = root;
    components = target.slice(root.length);
  }
  walk.remaining.unshift(...components.split(sep));
}
async function advanceLink(root: string, component: string, walk: LinkWalk): Promise<void> {
  if (component === "" || component === ".") return;
  const candidate = component === ".." ? dirname(walk.location) : join(walk.location, component);
  requireWithin(root, candidate);
  const info = await inspectContent(
    lstat(candidate).catch((cause: NodeJS.ErrnoException) => {
      // A file in a target's directory position also creates an internal
      // dangling link. Rejecting ENOTDIR refused harmless archive entries.
      if (cause.code === "ENOENT" || cause.code === "ENOTDIR") return null;
      throw cause;
    }),
  );
  if (info?.isSymbolicLink()) followLink(root, await inspectContent(readlink(candidate)), walk);
  else walk.location = candidate;
}
async function validateLink(path: string, root: string): Promise<void> {
  const canonicalRoot = await inspectContent(realpath(root));
  const walk: LinkWalk = {
    location: await inspectContent(realpath(dirname(path))),
    remaining: [],
    depth: 0,
  };
  followLink(canonicalRoot, await inspectContent(readlink(path)), walk);
  // Kernel resolution applies .. after following the preceding symlink.
  // Text-only normalization accepted s -> . plus l -> s/../outside.
  while (walk.remaining.length) {
    const component = walk.remaining.shift();
    if (component !== undefined) await advanceLink(canonicalRoot, component, walk);
  }
}

async function availableBytes(processes: ActionProcesses, workspace: string): Promise<number> {
  if (processes.freeBytes) return processes.freeBytes(workspace);
  const disk = await statfs(workspace);
  return disk.bavail * disk.bsize;
}
async function requireDiskSpace(processes: ActionProcesses, workspace: string): Promise<void> {
  if ((await availableBytes(processes, workspace)) < MIN_FREE_BYTES)
    throw new Error("Insufficient free space for this archive.");
}
async function runArchive(
  processes: ActionProcesses,
  args: readonly string[],
  workspace: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const tool = await requireTool(processes, "bsdtar");
  await requireDiskSpace(processes, workspace);
  const diskGuard = new AbortController();
  let check: Promise<void> | undefined;
  const timer = setInterval(() => {
    check ??= requireDiskSpace(processes, workspace)
      .catch((cause: unknown) => diskGuard.abort(cause))
      .finally(() => {
        check = undefined;
      });
  }, 100);
  await processes
    .run(tool, args, {
      signal: AbortSignal.any([signal, diskGuard.signal]),
      timeoutMs: null,
    })
    .finally(async () => {
      clearInterval(timer);
      await check;
    })
    .catch((cause: unknown) => {
      diskGuard.signal.throwIfAborted();
      throw cause;
    });
  diskGuard.signal.throwIfAborted();
  signal.throwIfAborted();
  // Catch writes that landed after the final 100 ms poll before publishing.
  await requireDiskSpace(processes, workspace);
}
async function publishStaged(
  processes: ActionProcesses,
  stage: string,
  destination: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  // rename() replaces empty directories. GNU mv uses a no-clobber rename and
  // refuses cross-filesystem copies, so a collision cannot replace user data.
  try {
    await processes.run(
      await requireTool(processes, "mv"),
      ["--no-copy", "--no-clobber", "-T", "--", stage, destination],
      { signal },
    );
  } catch (cause) {
    // Older coreutils reports a no-clobber collision as a command failure.
    await requireAbsent(destination);
    throw cause;
  }
  if (
    await access(stage).then(
      () => true,
      () => false,
    )
  )
    throw new Error(`Destination already exists: ${destination}`);
}
async function removeStage(root: string): Promise<void> {
  const directories = [root];
  while (directories.length) {
    const directory = directories.pop();
    if (!directory) continue;
    const info = await lstat(directory).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return null;
      throw cause;
    });
    if (!info?.isDirectory()) continue;
    // Rejected archive modes can prevent recursive removal. Restore access only
    // inside the unpublished private stage, and never follow symbolic links.
    if ((info.mode & 0o700) !== 0o700) await chmod(directory, info.mode | 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true }))
      if (entry.isDirectory()) directories.push(join(directory, entry.name));
  }
  await rm(root, { recursive: true, force: true });
}
async function extractOne(
  processes: ActionProcesses,
  path: string,
  directory: string,
  signal: AbortSignal,
): Promise<string> {
  const destination = join(directory, archiveStem(path));
  await requireAbsent(destination);
  const workspace = await mkdtemp(join(directory, ".symmetria-extract-"));
  try {
    // Do not pass -P: libarchive's default rejects traversal and symlink escapes.
    await runArchive(
      processes,
      [
        "-x",
        "-f",
        path,
        "-C",
        workspace,
        "--no-same-owner",
        "--no-same-permissions",
        "--safe-writes",
      ],
      workspace,
      signal,
    );
    await inspectTree(workspace, signal);
    await chmod(workspace, 0o777 & ~process.umask());
    await publishStaged(processes, workspace, destination, signal);
    return destination;
  } finally {
    await removeStage(workspace);
  }
}
function compressionOptions(format: ActionRequest["format"]): string[] {
  if (format === "zip") return ["--format=zip"];
  const filter =
    format === "tar.gz"
      ? "-z"
      : format === "tar.xz"
        ? "-J"
        : format === "tar.zst"
          ? "--zstd"
          : null;
  return ["--format=pax", ...(filter ? [filter] : [])];
}
async function compress(
  processes: ActionProcesses,
  request: ActionRequest,
  signal: AbortSignal,
): Promise<string> {
  if (!request.destination) throw new Error("Enter an archive destination.");
  const destination = resolve(request.destination);
  const parent = await realpath(dirname(destination));
  const realDestination = join(parent, basename(destination));
  await requireAbsent(realDestination);
  const paths = mutationPaths(request.paths.map((path) => resolve(path)));
  for (const path of paths) {
    const source = await realpath(path);
    if (source === realDestination || isAncestorPath(source, realDestination))
      throw new Error("The archive destination must be outside its source entries.");
  }
  const workspace = await mkdtemp(join(parent, ".symmetria-compress-"));
  const temporary = join(workspace, "archive");
  try {
    const sources = paths.flatMap((path) => ["-C", dirname(path), `./${basename(path)}`]);
    await runArchive(
      processes,
      ["-c", "-f", temporary, ...compressionOptions(request.format), ...sources],
      workspace,
      signal,
    );
    await publishStaged(processes, temporary, realDestination, signal);
    return realDestination;
  } finally {
    await removeStage(workspace);
  }
}
export async function archiveAction(
  processes: ActionProcesses,
  request: ActionRequest,
  signal: AbortSignal,
): Promise<string[]> {
  if (request.action === "compress") return [await compress(processes, request, signal)];
  const outputs: string[] = [];
  for (const path of request.paths) {
    signal.throwIfAborted();
    outputs.push(
      await extractOne(processes, resolve(path), request.destination || dirname(path), signal),
    );
  }
  return outputs;
}

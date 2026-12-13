import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertSafeTarArchive } from "./archive";
import { runBoundedProcess } from "./bounded-process";

/** Pin the opened file before returning, including when its staging path is removed. */
export async function gzipFileResponse(path: string): Promise<Response> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Expected a regular archive file");
    // Bun returns a WHATWG byte stream. The Node and DOM declarations for
    // getReader differ even though both use the same implementation here.
    const bytes = file.readableWebStream({ autoClose: true }) as unknown as ReadableStream<Uint8Array>;
    return new Response(bytes, {
      headers: { "content-type": "application/gzip", "content-length": String(stat.size), "cache-control": "no-store" },
    });
  } catch (error) {
    await file.close();
    throw error;
  }
}

type ConfigurationLayout = Readonly<{
  workingDirectory: string | null;
  preserveRoot: boolean;
  storage: string;
  signal: Readonly<AbortSignal>;
}>;

/** Only rebase a single directory when it actually wraps the project. */
function archiveRoot(members: readonly string[], options: ConfigurationLayout): string | undefined {
  const paths = members.filter(Boolean);
  const outer = paths[0]?.split("/")[0];
  if (!outer || !paths.every((path) => path === outer || path.startsWith(outer + "/"))) return undefined;
  if (!paths.some((path) => path.startsWith(outer + "/"))) return undefined;
  const directory = (options.workingDirectory ?? "")
    .split("/")
    .filter((part) => part && part !== ".")
    .join("/");
  if (options.preserveRoot) {
    // Raw VCS tarballs can omit the explicit "." that tells the agent to
    // preserve a repository containing just one directory.
    return !directory && !members.includes("") ? "." : undefined;
  }
  if (!directory) return outer;
  const contains = (prefix: string): boolean => paths.some((path) => path === prefix || path.startsWith(prefix + "/"));
  return !contains(directory) && contains(outer + "/" + directory) ? outer : undefined;
}

export async function agentConfigurationResponse(path: string, options: ConfigurationLayout): Promise<Response> {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]);
  const members = await assertSafeTarArchive(path, { signal });
  const root = archiveRoot([...members], options);
  // Most API uploads already have the layout the agent expects. Serve the
  // validated bytes directly instead of keeping a second copy for every CV.
  if (root === undefined) return gzipFileResponse(path);
  const staging = await mkdtemp(join(options.storage, ".agent-cv-"));
  try {
    const tree = join(staging, "source");
    const output = join(staging, "configuration.tar.gz");
    await mkdir(tree, { mode: 0o700 });
    await runBoundedProcess(["tar", "-xozf", path, "-C", tree], { signal });
    await runBoundedProcess(["tar", "-czf", output, "-C", join(tree, root), "."], { signal });
    return await gzipFileResponse(output);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

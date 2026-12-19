import { lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertSafeTarArchive, MAX_EXPANDED_ARCHIVE_BYTES } from "./archive";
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

export class AgentArchiveLeaseLostError extends Error {
  constructor() {
    super("Agent job lease is no longer current");
    this.name = "AgentArchiveLeaseLostError";
  }
}

type ConfigurationLayout = Readonly<{
  workingDirectory: string | null;
  preserveRoot: boolean;
  storage: string;
  signal: Readonly<AbortSignal>;
  inputState?: Readonly<{ contents: string; leaseCurrent: () => Promise<boolean> }>;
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
  if (root === undefined && options.inputState === undefined) return gzipFileResponse(path);
  if (options.inputState !== undefined && Buffer.byteLength(options.inputState.contents) > MAX_EXPANDED_ARCHIVE_BYTES) {
    throw new Error("Agent input state exceeds the archive limit");
  }
  const staging = await mkdtemp(join(options.storage, ".agent-cv-"));
  try {
    const tree = join(staging, "source");
    const output = join(staging, "configuration.tar.gz");
    await mkdir(tree, { mode: 0o700 });
    await runBoundedProcess(["tar", "-xozf", path, "-C", tree], { signal });
    const normalizedRoot = join(tree, root ?? ".");
    if (options.inputState !== undefined) {
      const parts = (options.workingDirectory ?? "").split("/").filter((part): boolean => part !== "" && part !== ".");
      if (
        parts.some((part): boolean => part === ".." || part.includes("\\")) ||
        options.workingDirectory?.startsWith("/") === true
      ) {
        throw new Error("Invalid agent working directory");
      }
      const executionDirectory = join(normalizedRoot, ...parts);
      if (!(await lstat(executionDirectory)).isDirectory()) throw new Error("Missing agent working directory");
      // Exclusive creation: never use or overwrite a state file supplied by VCS.
      await writeFile(join(executionDirectory, "terraform.tfstate"), options.inputState.contents, {
        flag: "wx",
        mode: 0o600,
        signal,
      });
    }
    await runBoundedProcess(["tar", "-czf", output, "-C", normalizedRoot, "."], { signal });
    if (options.inputState !== undefined) {
      await assertSafeTarArchive(output, { signal });
      if (!(await options.inputState.leaseCurrent())) throw new AgentArchiveLeaseLostError();
    }
    return await gzipFileResponse(output);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

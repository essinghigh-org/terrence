import { join, sep } from "node:path";

// Named real-CLI profiles run only the provider harness. It allocates a
// database per server and needs the original selector and real inspector.
const profile = process.env["TERRENCE_E2E_PROFILE"];
if (
  Bun.main === join(import.meta.dir, "e2e", "provider_e2e.test.ts") &&
  process.env.NODE_ENV === "production" &&
  (profile === "sqlite-cli" || profile === "postgres-cli" || profile === "sandbox")
) {
  const selector = process.env["DATABASE_URL"] ?? "";
  if (profile === "postgres-cli" ? !/^postgres(?:ql)?:\/\//i.test(selector) : selector !== "file:") {
    throw new Error(`Unexpected database selector for ${profile}`);
  }
} else {
  // Bun.main identifies only the first test. Even a frontend-first run can
  // import the backend later, so give it disposable SQLite storage without
  // opening a PostgreSQL connection on behalf of a frontend test.
  if (!Bun.main.startsWith(import.meta.dir + sep)) delete process.env["DATABASE_URL"];
  await import("./setup");
}

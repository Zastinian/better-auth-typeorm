import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { describeTablePath } from "./table-path.suite";

const main = join(tmpdir(), `better-auth-typeorm-main-${process.pid}.sqlite`);
const attached = join(tmpdir(), `better-auth-typeorm-attached-${process.pid}.sqlite`);

afterAll(() => {
  rmSync(main, { force: true });
  rmSync(attached, { force: true });
});

describeTablePath({
  title: "sqlite: @Entity({ database }) in an attached database",
  connection: { type: "better-sqlite3", database: main },
  location: { database: attached },
});

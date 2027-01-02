import "reflect-metadata";
import fs from "node:fs";
import path from "node:path";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { DataSource } from "typeorm";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { type TypeormAdapterOptions, typeormAdapter } from "../package/src";

const outputDir = path.join(__dirname, "typeorm/entity-names");

async function generate(adapterOptions: TypeormAdapterOptions, authOptions?: BetterAuthOptions) {
  const dataSource = new DataSource({ type: "better-sqlite3", database: ":memory:" });
  const auth = betterAuth({
    ...authOptions,
    database: typeormAdapter(dataSource, { outputDir, ...adapterOptions }),
  });
  const { adapter } = await auth.$context;
  await adapter.createSchema?.(auth.options);
}

function listEntities() {
  return fs.readdirSync(path.join(outputDir, "entities")).sort();
}

function readEntity(name: string) {
  return fs.readFileSync(path.join(outputDir, "entities", `${name}.ts`), "utf-8");
}

beforeEach(() => fs.rmSync(outputDir, { recursive: true, force: true }));
afterAll(() => fs.rmSync(outputDir, { recursive: true, force: true }));

describe("names of the generated entities", () => {
  test("come from the models by default", async () => {
    await generate({});

    expect(listEntities()).toEqual(["Account.ts", "Session.ts", "User.ts", "Verification.ts"]);
    expect(readEntity("User")).toContain("@Entity('user')\nexport class User {");
  });

  test("come from entityNames in classes, files and relations", async () => {
    await generate({ entityNames: { user: "AdminUserEntity", session: "AdminSessionEntity" } });

    expect(listEntities()).toEqual([
      "Account.ts",
      "AdminSessionEntity.ts",
      "AdminUserEntity.ts",
      "Verification.ts",
    ]);
    expect(readEntity("AdminUserEntity")).toContain(
      "@Entity('user')\nexport class AdminUserEntity {",
    );
    for (const name of ["AdminSessionEntity", "Account"]) {
      const code = readEntity(name);
      expect(code).toContain("import { AdminUserEntity } from './AdminUserEntity';");
      expect(code).toContain("@ManyToOne(() => AdminUserEntity,");
      expect(code).toContain("user!: AdminUserEntity;");
    }
  });

  test("do not change how the adapter finds the entities", async () => {
    const authOptions: BetterAuthOptions = {
      user: { modelName: "admin_users" },
      emailAndPassword: { enabled: true },
    };
    await generate({ entityNames: { user: "AdminUserEntity" } }, authOptions);

    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [path.join(outputDir, "entities/*.ts")],
      migrations: [path.join(outputDir, "migrations/*.ts")],
      migrationsRun: true,
    });
    await dataSource.initialize();
    try {
      const auth = betterAuth({ ...authOptions, database: typeormAdapter(dataSource) });
      const body = { name: "Admin", email: "admin@example.com", password: "password123" };
      await auth.api.signUpEmail({ body });
      const { user } = await auth.api.signInEmail({ body });

      expect(user.email).toBe(body.email);
      expect(dataSource.getMetadata("AdminUserEntity").tableName).toBe("admin_users");
    } finally {
      await dataSource.destroy();
    }
  });
});

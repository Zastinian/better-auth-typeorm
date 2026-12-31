import "reflect-metadata";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { DataSource, type DataSourceOptions, EntitySchema } from "typeorm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { typeormAdapter } from "../package/src";
import { createAuth, createEntities, describeTablePath } from "./table-path.suite";

const databaseOptions: DataSourceOptions = {
  type: "postgres",
  host: process.env.POSTGRES_HOST ?? "127.0.0.1",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  username: process.env.POSTGRES_USER ?? "postgres",
  password: process.env.POSTGRES_PASSWORD ?? "postgres",
  database: process.env.POSTGRES_DATABASE ?? "better_auth_test",
};

const prefix = `bat_${randomUUID().replaceAll("-", "")}`;
const defaultSchema = `${prefix}_default`;
const entitySchema = `${prefix}_entity`;
const optionSchema = `${prefix}_option`;
const otherSchema = `${prefix}_other`;
const ambiguousSchema = `${prefix}_ambiguous`;
const referenceSchema = `${prefix}_reference`;
const migrationSchema = `${prefix}_migration`;
const pluralSchema = `${prefix}_plural`;
const connection: DataSourceOptions = {
  ...databaseOptions,
  extra: { options: `-c search_path=${defaultSchema}` },
};
const fixtureDatabase = new DataSource(databaseOptions);
const createdSchemas: string[] = [];

beforeAll(async () => {
  await fixtureDatabase.initialize();
  for (const schema of [
    defaultSchema,
    entitySchema,
    optionSchema,
    otherSchema,
    ambiguousSchema,
    referenceSchema,
    migrationSchema,
    pluralSchema,
  ]) {
    await fixtureDatabase.query(`CREATE SCHEMA "${schema}"`);
    createdSchemas.push(schema);
  }
});

afterAll(async () => {
  if (!fixtureDatabase.isInitialized) {
    return;
  }
  try {
    for (const schema of createdSchemas.reverse()) {
      await fixtureDatabase.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
  } finally {
    await fixtureDatabase.destroy();
  }
});

describeTablePath({
  title: "postgres: @Entity({ schema })",
  connection,
  location: { schema: entitySchema },
});

describeTablePath({
  title: "postgres: DataSource schema option",
  connection: { ...connection, schema: optionSchema },
  location: {},
});

describe("postgres: the same table name in two schemas", () => {
  const unqualified = createEntities({}).verification;
  const other = new EntitySchema({
    ...unqualified.options,
    name: "OtherVerification",
    schema: otherSchema,
  });
  const dataSource = new DataSource({
    ...connection,
    // The entity with a schema comes first
    entities: [other, unqualified],
  });

  beforeAll(async () => {
    await dataSource.initialize();
    await dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  });

  test("uses the entity with no schema", async () => {
    const { adapter } = await createAuth(dataSource, {
      softDeleteEnabledEntities: ["verification"],
    }).$context;
    const now = new Date();
    await adapter.create({
      model: "verification",
      data: {
        id: "one",
        identifier: "two-schemas",
        value: "one",
        expiresAt: now,
        createdAt: now,
        updatedAt: now,
      },
      forceAllowId: true,
    });

    expect(await dataSource.getRepository(unqualified).count()).toBe(1);
    expect(await dataSource.getRepository(other).count()).toBe(0);

    await adapter.delete({ model: "verification", where: [{ field: "id", value: "one" }] });

    expect(await dataSource.getRepository(unqualified).count()).toBe(0);
    expect(await dataSource.getRepository(unqualified).count({ withDeleted: true })).toBe(1);
  });
});

describe("postgres: ambiguous qualified table names", () => {
  const first = createEntities({ schema: entitySchema }).verification;
  const second = new EntitySchema({
    ...first.options,
    name: "OtherQualifiedVerification",
    schema: ambiguousSchema,
  });
  const dataSource = new DataSource({ ...connection, entities: [first, second] });

  beforeAll(async () => {
    await dataSource.initialize();
    await dataSource.synchronize();
  });

  afterAll(async () => {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  });

  test("rejects reads, writes and soft deletes before selecting a schema", async () => {
    const { adapter } = await createAuth(dataSource, {
      softDeleteEnabledEntities: ["verification"],
    }).$context;
    const model = "verification";
    const now = new Date();
    const data = {
      id: "ambiguous",
      identifier: "ambiguous",
      value: "ambiguous",
      expiresAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const where = [{ field: "id", value: data.id }];
    for (const entity of [first, second]) {
      await dataSource.getRepository(entity).insert(data);
    }

    await expect(adapter.findOne({ model, where })).rejects.toThrow(/Ambiguous table name/);
    await expect(adapter.create({ model, data, forceAllowId: true })).rejects.toThrow(
      /Ambiguous table name/,
    );
    await expect(adapter.delete({ model, where })).rejects.toThrow(/Ambiguous table name/);
    await expect(adapter.deleteMany({ model, where })).rejects.toThrow(/Ambiguous table name/);

    for (const entity of [first, second]) {
      expect(await dataSource.getRepository(entity).findOneBy({ id: data.id })).toMatchObject({
        id: data.id,
        deletedAt: null,
      });
    }
  });
});

test("preserves the old foreign key until its replacement succeeds", async () => {
  const { account, user } = createEntities({ schema: referenceSchema });
  const dataSource = new DataSource({ ...connection, entities: [account, user] });
  const accountTable = `"${referenceSchema}"."account"`;
  const userTable = `"${referenceSchema}"."user"`;
  const legacyTable = `"${referenceSchema}"."legacy_user"`;
  const runner = dataSource.createQueryRunner();

  try {
    await dataSource.initialize();
    await dataSource.synchronize();
    await dataSource.query(`DROP TABLE ${userTable}`);
    await dataSource.query(`CREATE TABLE ${legacyTable} ("id" varchar PRIMARY KEY)`);
    await dataSource.query(`INSERT INTO ${legacyTable} VALUES ('linked')`);
    await dataSource.query(
      `ALTER TABLE ${accountTable} ADD CONSTRAINT "legacy_user_fk" FOREIGN KEY ("userId") REFERENCES ${legacyTable} ("id")`,
    );

    const { adapter } = await createAuth(dataSource, { enableSchemaSync: true }).$context;
    const createAccount = (id: string) =>
      adapter.create({
        model: "account",
        data: {
          id,
          accountId: id,
          providerId: "test",
          userId: "linked",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        forceAllowId: true,
      });
    const foreignKeys = async () =>
      (await runner.getTable(`${referenceSchema}.account`))?.foreignKeys;

    await createAccount("missing-target");
    expect(await foreignKeys()).toMatchObject([{ name: "legacy_user_fk" }]);

    await dataSource.query(`CREATE TABLE ${userTable} ("id" varchar PRIMARY KEY)`);
    await expect(createAccount("invalid-target")).rejects.toThrow(/foreign key constraint/i);
    expect(await foreignKeys()).toMatchObject([{ name: "legacy_user_fk" }]);

    await dataSource.query(`INSERT INTO ${userTable} VALUES ('linked')`);
    await createAccount("valid-target");
    expect(await foreignKeys()).toHaveLength(1);
    expect(await foreignKeys()).toMatchObject([{ referencedTableName: `${referenceSchema}.user` }]);
  } finally {
    await runner.release();
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
});

test("generates migrations that run in the order they were generated", async () => {
  const outputDir = path.join(__dirname, "typeorm/postgres-migrations");
  const options: DataSourceOptions = { ...connection, schema: migrationSchema };
  const dataSource = new DataSource({
    ...options,
    migrations: [path.join(outputDir, "migrations/*.ts")],
  });
  fs.rmSync(outputDir, { recursive: true, force: true });

  try {
    const auth = betterAuth({
      database: typeormAdapter(new DataSource(options), { outputDir }),
      plugins: [organization()],
    });
    const { adapter } = await auth.$context;
    await adapter.createSchema?.(auth.options);

    await dataSource.initialize();
    expect(await dataSource.runMigrations()).toHaveLength(7);
  } finally {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
}, 60_000);

test("generates the tables that usePlural looks for", async () => {
  const outputDir = path.join(__dirname, "typeorm/postgres-plural");
  const options: DataSourceOptions = { ...connection, schema: pluralSchema };
  const dataSource = new DataSource({
    ...options,
    entities: [path.join(outputDir, "entities/*.ts")],
    migrations: [path.join(outputDir, "migrations/*.ts")],
  });
  fs.rmSync(outputDir, { recursive: true, force: true });

  try {
    const auth = betterAuth({
      secret: "a-secret-only-for-the-tests-of-the-adapter",
      baseURL: "http://localhost:3000",
      database: typeormAdapter(dataSource, { outputDir, usePlural: true }),
      emailAndPassword: { enabled: true },
    });
    const { adapter } = await auth.$context;
    await adapter.createSchema?.(auth.options);

    await dataSource.initialize();
    await dataSource.runMigrations();

    const tables = dataSource.entityMetadatas.map((meta) => meta.tableName);
    expect(tables.sort()).toEqual(["accounts", "sessions", "users", "verifications"]);

    const body = { email: "plural@test.com", password: "password123" };
    const { user } = await auth.api.signUpEmail({ body: { ...body, name: "Plural" } });
    const signedIn = await auth.api.signInEmail({ body });
    expect(signedIn.user.id).toBe(user.id);
  } finally {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
}, 60_000);

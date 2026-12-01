import "reflect-metadata";
import { DataSource, type DataSourceOptions, EntitySchema } from "typeorm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth, createEntities, describeTablePath } from "./table-path.suite";

const connection: DataSourceOptions = {
  type: "postgres",
  host: process.env.POSTGRES_HOST ?? "127.0.0.1",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  username: process.env.POSTGRES_USER ?? "postgres",
  password: process.env.POSTGRES_PASSWORD ?? "postgres",
  database: process.env.POSTGRES_DATABASE ?? "better_auth_test",
};

async function recreateSchema(dataSource: DataSource, schema: string) {
  await dataSource.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await dataSource.query(`CREATE SCHEMA "${schema}"`);
}

describeTablePath({
  title: "postgres: @Entity({ schema })",
  connection,
  location: { schema: "auth_entity" },
  prepare: (dataSource) => recreateSchema(dataSource, "auth_entity"),
});

describeTablePath({
  title: "postgres: DataSource schema option",
  connection: { ...connection, schema: "auth_option" },
  location: {},
  prepare: async (dataSource) => {
    await recreateSchema(dataSource, "auth_option");
  },
});

describe("postgres: the same table name in two schemas", () => {
  const unqualified = createEntities({}).verification;
  const other = new EntitySchema({
    ...unqualified.options,
    name: "OtherVerification",
    schema: "auth_other",
  });
  const dataSource = new DataSource({
    ...connection,
    // The entity with a schema comes first
    entities: [other, unqualified],
  });

  beforeAll(async () => {
    await dataSource.initialize();
    await recreateSchema(dataSource, "auth_other");
    await dataSource.query(`DROP TABLE IF EXISTS "verification"`);
    await dataSource.synchronize();
  }, 60_000);

  afterAll(async () => {
    await dataSource.query(`DROP TABLE IF EXISTS "verification"`);
    await dataSource.destroy();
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

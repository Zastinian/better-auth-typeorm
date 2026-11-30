import "reflect-metadata";
import { betterAuth } from "better-auth";
import { DataSource, type DataSourceOptions, EntitySchema } from "typeorm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type TypeormAdapterOptions, typeormAdapter } from "../package/src/typeorm-adapter";

/** Where the entities live when it is not the default place of the connection */
export type TableLocation = { schema?: string; database?: string };

export function createEntities(location: TableLocation) {
  const id = { type: String, primary: true } as const;
  const text = { type: String } as const;
  const optionalText = { type: String, nullable: true } as const;
  const date = { type: Date } as const;
  const optionalDate = { type: Date, nullable: true } as const;
  const timestamps = {
    createdAt: { type: Date, createDate: true },
    updatedAt: { type: Date, updateDate: true },
  } as const;

  // The names of the entities differ from the names of the tables
  const user = new EntitySchema({
    ...location,
    name: "AuthUser",
    tableName: "user",
    columns: {
      id,
      name: text,
      email: { type: String, unique: true },
      emailVerified: { type: Boolean, default: false },
      image: optionalText,
      ...timestamps,
    },
  });
  const session = new EntitySchema({
    ...location,
    name: "AuthSession",
    tableName: "session",
    columns: {
      id,
      expiresAt: date,
      token: { type: String, unique: true },
      ipAddress: optionalText,
      userAgent: optionalText,
      userId: text,
      ...timestamps,
    },
  });
  const account = new EntitySchema({
    ...location,
    name: "AuthAccount",
    tableName: "account",
    columns: {
      id,
      accountId: text,
      providerId: text,
      userId: text,
      accessToken: optionalText,
      refreshToken: optionalText,
      idToken: optionalText,
      accessTokenExpiresAt: optionalDate,
      refreshTokenExpiresAt: optionalDate,
      scope: optionalText,
      password: optionalText,
      ...timestamps,
    },
  });
  const verification = new EntitySchema({
    ...location,
    name: "AuthVerification",
    tableName: "verification",
    columns: {
      id,
      identifier: text,
      value: text,
      expiresAt: date,
      deletedAt: { type: Date, deleteDate: true, nullable: true },
      ...timestamps,
    },
  });

  return { user, session, account, verification };
}

export function createAuth(dataSource: DataSource, options?: TypeormAdapterOptions) {
  return betterAuth({
    baseURL: "http://localhost:3000",
    secret: "test-secret-for-the-table-path-tests",
    database: typeormAdapter(dataSource, options),
    emailAndPassword: { enabled: true },
  });
}

type Suite = {
  title: string;
  connection: DataSourceOptions;
  location: TableLocation;
  /** Creates the schema or the database of `location`, when TypeORM does not do it */
  prepare?: (dataSource: DataSource) => Promise<void>;
};

export function describeTablePath({ title, connection, location, prepare }: Suite) {
  describe(title, () => {
    const entities = createEntities(location);
    const dataSource = new DataSource({ ...connection, entities: Object.values(entities) });
    const auth = createAuth(dataSource);
    const verifications = () => dataSource.getRepository(entities.verification);

    const verification = (id: string) => ({
      id,
      identifier: "table-path",
      value: id,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const user = (id: string) => ({
      id,
      name: id,
      email: `${id}@test.com`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    /** The table of an entity as it is in the database now */
    const findTable = async (entity: EntitySchema) => {
      const queryRunner = dataSource.createQueryRunner();
      try {
        return await queryRunner.getTable(dataSource.getMetadata(entity).tablePath);
      } finally {
        await queryRunner.release();
      }
    };

    beforeAll(async () => {
      await dataSource.initialize();
      await prepare?.(dataSource);
      await dataSource.synchronize();
      for (const entity of Object.values(entities)) {
        await dataSource.getRepository(entity).clear();
      }
    }, 60_000);

    afterAll(async () => {
      if (dataSource.isInitialized) {
        await dataSource.destroy();
      }
    });

    test("signs a user up, in and reads the session", async () => {
      const credentials = { email: "table-path@test.com", password: "password123" };
      await auth.api.signUpEmail({ body: { ...credentials, name: "Table Path" } });

      const response = await auth.api.signInEmail({ body: credentials, asResponse: true });
      const cookie = response.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
      const session = await auth.api.getSession({ headers: new Headers({ cookie }) });

      expect(session?.user.email).toBe(credentials.email);
      expect(await dataSource.getRepository(entities.user).count()).toBe(1);
    });

    test("runs every operation on the table of the entity", async () => {
      const { adapter } = await auth.$context;
      const model = "verification";
      const byIdentifier = [{ field: "identifier", value: "table-path" }];
      const byId = (id: string) => [{ field: "id", value: id }];

      await adapter.create({ model, data: verification("first"), forceAllowId: true });
      await adapter.create({ model, data: verification("second"), forceAllowId: true });
      expect(await verifications().count()).toBe(2);

      expect(await adapter.findOne({ model, where: byId("first") })).toMatchObject({
        value: "first",
      });
      expect(await adapter.findMany({ model, where: byIdentifier })).toHaveLength(2);
      expect(await adapter.count({ model, where: byIdentifier })).toBe(2);

      await adapter.update({ model, where: byId("first"), update: { value: "changed" } });
      expect(await verifications().findOneBy({ id: "first" })).toMatchObject({ value: "changed" });

      await adapter.updateMany({ model, where: byIdentifier, update: { value: "all" } });
      expect(await verifications().countBy({ value: "all" })).toBe(2);

      await adapter.delete({ model, where: byId("first") });
      expect(await verifications().count()).toBe(1);

      await adapter.deleteMany({ model, where: byIdentifier });
      expect(await verifications().count()).toBe(0);
    });

    test("soft deletes in the table of the entity", async () => {
      const { adapter } = await createAuth(dataSource, {
        softDeleteEnabledEntities: ["verification"],
      }).$context;
      const model = "verification";

      await adapter.create({ model, data: verification("soft"), forceAllowId: true });
      await adapter.delete({ model, where: [{ field: "id", value: "soft" }] });

      expect(await verifications().countBy({ id: "soft" })).toBe(0);
      expect(await verifications().count({ withDeleted: true })).toBe(1);
      await verifications().clear();
    });

    test("leaves a table with the same name in the default place alone", async () => {
      const decoy = dataSource.driver.escape("verification");
      await dataSource.query(`CREATE TABLE ${decoy} (${dataSource.driver.escape("id")} int)`);

      try {
        const { adapter } = await auth.$context;
        await adapter.create({
          model: "verification",
          data: verification("decoy"),
          forceAllowId: true,
        });

        expect(await verifications().countBy({ id: "decoy" })).toBe(1);
        const [row] = await dataSource.query(`SELECT COUNT(*) AS cnt FROM ${decoy}`);
        expect(Number(row.cnt)).toBe(0);
      } finally {
        await dataSource.query(`DROP TABLE ${decoy}`);
      }
    });

    test("adds one foreign key there with enableSchemaSync", async () => {
      const { adapter } = await createAuth(dataSource, { enableSchemaSync: true }).$context;
      await adapter.create({ model: "user", data: user("linked"), forceAllowId: true });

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
      const foreignKeys = async () => {
        const table = await findTable(entities.account);
        return table?.foreignKeys.map((foreignKey) => foreignKey.name);
      };

      await createAccount("first");
      const added = await foreignKeys();
      await createAccount("second");

      expect(added).toHaveLength(1);
      expect(await foreignKeys()).toEqual(added);
    });

    test("creates a missing table there with enableSchemaSync", async () => {
      const queryRunner = dataSource.createQueryRunner();
      // `account` refers to `user`, so it goes first
      for (const entity of [entities.account, entities.user]) {
        const table = await findTable(entity);
        // `dropTable` with a path and `ifExists` skips an attached SQLite database
        if (table) {
          await queryRunner.dropTable(table);
        }
      }
      await queryRunner.release();
      expect(await findTable(entities.user)).toBeUndefined();

      const { adapter } = await createAuth(dataSource, { enableSchemaSync: true }).$context;
      await adapter.create({ model: "user", data: user("created"), forceAllowId: true });

      expect(await findTable(entities.user)).toBeDefined();
      expect(await dataSource.getRepository(entities.user).count()).toBe(1);
    });
  });
}

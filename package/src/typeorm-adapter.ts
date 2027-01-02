import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { BetterAuthError } from "better-auth";
import { type CleanedWhere, createAdapterFactory } from "better-auth/adapters";
import type { BetterAuthOptions, DBAdapter, DBTransactionAdapter, Where } from "better-auth/types";
import {
  DataSource,
  type DeleteResult,
  type EntityMetadata,
  type FindOptionsWhere,
  In,
  LessThan,
  LessThanOrEqual,
  Like,
  MoreThan,
  MoreThanOrEqual,
  Not,
  type ObjectLiteral,
  type QueryResult,
  type QueryRunner,
  type Repository,
  TableForeignKey,
  type UpdateResult,
} from "typeorm";

/**
 * The entity that owns a table name. When entities of different schemas or databases share the name, it is
 * the one whose path is the bare name.
 *
 * @param dataSource - Data source containing the entity metadata.
 * @param tableName - Table name configured for the auth model.
 * @returns The matching entity metadata, if present.
 * @throws {BetterAuthError} If the table name matches multiple qualified paths.
 */
function findTableMetadata(dataSource: DataSource, tableName: string): EntityMetadata | undefined {
  const matches = dataSource.entityMetadatas.filter((meta) => meta.tableName === tableName);
  if (new Set(matches.map((meta) => meta.tablePath)).size <= 1) {
    return matches[0];
  }
  const unqualified = matches.find((meta) => meta.tablePath === tableName);
  if (!unqualified) {
    throw new BetterAuthError(`Ambiguous table name: ${tableName}`);
  }
  return unqualified;
}

/** The table name with the schema and database of its entity, as the TypeORM driver writes it */
function getTablePath(dataSource: DataSource, tableName: string): string {
  return findTableMetadata(dataSource, tableName)?.tablePath ?? tableName;
}

/**
 * Gets the repository for the same table used by the raw adapter operations.
 *
 * @param dataSource - Data source containing the entity metadata.
 * @param tableName - Table name configured for the auth model.
 * @returns The matching repository, or null when lookup is unavailable.
 * @throws {BetterAuthError} If the model matches multiple qualified paths.
 */
function tryGetRepository(
  dataSource: DataSource,
  tableName: string,
): Repository<ObjectLiteral> | null {
  const metadata = findTableMetadata(dataSource, tableName);
  if (!metadata) {
    return null;
  }
  try {
    return dataSource.getRepository(metadata.target);
  } catch {
    return null;
  }
}

function escapeId(dataSource: DataSource, name: string): string {
  return dataSource.driver.escape(name);
}

function escapeTable(dataSource: DataSource, tableName: string): string {
  const tablePath = getTablePath(dataSource, tableName);
  if (tablePath === tableName) {
    return escapeId(dataSource, tableName);
  }
  // SQL Server leaves the schema empty in `database..table`
  return tablePath
    .split(".")
    .map((part) => (part ? escapeId(dataSource, part) : part))
    .join(".");
}

function isSameTable(
  dataSource: DataSource,
  foreignKey: TableForeignKey,
  tablePath: string,
): boolean {
  const actual = dataSource.driver.parseTableName(foreignKey);
  const expected = dataSource.driver.parseTableName(tablePath);
  return (
    actual.tableName === expected.tableName &&
    (!foreignKey.referencedSchema || actual.schema === expected.schema) &&
    (!foreignKey.referencedDatabase || actual.database === expected.database)
  );
}

function createParameterToken(dataSource: DataSource, index: number): string {
  return dataSource.driver.createParameter(`orm_param_${index}`, index);
}

function pushParameter(
  dataSource: DataSource,
  params: unknown[],
  value: unknown,
  startIndex = 0,
): string {
  params.push(value);
  return createParameterToken(dataSource, startIndex + params.length - 1);
}

function normalizeQueryValue(value: unknown, dataSource: DataSource): unknown {
  if (value instanceof Date) {
    if (dataSource.options.type === "mysql" || dataSource.options.type === "mariadb") {
      return value;
    }
    return value.toISOString();
  }
  if (typeof value === "object" && value !== null) {
    return JSON.stringify(value);
  }
  return value;
}

async function ensureTableExists(
  dataSource: DataSource,
  tableName: string,
  data: Record<string, unknown>,
  queryRunner: QueryRunner,
): Promise<void> {
  const tablePath = getTablePath(dataSource, tableName);
  const table = await queryRunner.getTable(tablePath);
  if (!table) {
    const columns = Object.entries(data)
      .map(([key, value]) => {
        const escaped = escapeId(dataSource, key);
        if (key === "id") {
          const primaryColumnType = getPrimaryColumnType(dataSource);
          const length = primaryColumnType.length ? `(${primaryColumnType.length})` : "";
          return `${escaped} ${primaryColumnType.type}${length} PRIMARY KEY`;
        }
        const type =
          typeof value === "boolean"
            ? "boolean"
            : typeof value === "number"
              ? "integer"
              : value instanceof Date
                ? getDateColumnType(dataSource)
                : "text";
        return `${escaped} ${type}`;
      })
      .join(", ");
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS ${escapeTable(dataSource, tableName)} (${columns})`,
    );
  } else {
    const existingColumns = new Set(table.columns.map((col) => col.name));
    for (const [key, value] of Object.entries(data)) {
      if (!existingColumns.has(key)) {
        const type =
          typeof value === "boolean"
            ? "boolean"
            : typeof value === "number"
              ? "integer"
              : value instanceof Date
                ? getDateColumnType(dataSource)
                : "text";
        await queryRunner.query(
          `ALTER TABLE ${escapeTable(dataSource, tableName)} ADD COLUMN ${escapeId(dataSource, key)} ${type}`,
        );
      }
    }
  }
}

type FieldAttribute = {
  type: string | string[];
  required?: boolean;
  unique?: boolean;
  index?: boolean;
  bigint?: boolean;
  fieldName?: string;
  columnType?: string;
  defaultValue?: unknown | (() => unknown);
  onUpdate?: () => unknown;
  references?: {
    model: string;
    field: string;
    onDelete?: "no action" | "restrict" | "cascade" | "set null" | "set default";
  };
};

type ModelSchema = {
  modelName: string;
  fields: Record<string, FieldAttribute>;
  disableMigrations?: boolean;
  order?: number;
};

type TypeMappingContext = {
  modelName: string;
  fieldName: string;
  schemas?: Record<string, ModelSchema>;
  options?: TypeormAdapterOptions;
};

function toPascalCase(value: string): string {
  return value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

/** Class name of the generated entity: `entityNames` of the options, or the name of the model. */
function getEntityClassName(modelName: string, options?: TypeormAdapterOptions): string {
  return options?.entityNames?.[modelName] ?? toPascalCase(modelName);
}

function getEntityFileName(modelName: string, options?: TypeormAdapterOptions): string {
  const name =
    options?.entityNames?.[modelName] ?? modelName.charAt(0).toUpperCase() + modelName.slice(1);
  return `${name}.ts`;
}

function toRelationPropertyName(fieldName: string): string {
  if (fieldName.endsWith("Id") && fieldName.length > 2) {
    return fieldName.slice(0, -2);
  }
  return `${fieldName}Relation`;
}

function getDateColumnType(dataSource: DataSource): string {
  switch (dataSource.options.type) {
    case "postgres":
    case "cockroachdb":
      return "timestamptz";
    case "mssql":
      return "datetime2";
    case "mysql":
    case "mariadb":
    case "better-sqlite3":
    case "sqljs":
    case "capacitor":
    case "cordova":
    case "expo":
    case "react-native":
      return "datetime";
    default:
      return "timestamp";
  }
}

function getPrimaryColumnType(dataSource: DataSource): { type: string; length?: string } {
  if (dataSource.options.type === "mysql" || dataSource.options.type === "mariadb") {
    return { type: "varchar", length: "255" };
  }
  return { type: "text" };
}

function findReferencedModel(
  referencedModel: string,
  schemas?: Record<string, ModelSchema>,
): ModelSchema | undefined {
  if (!schemas) {
    return undefined;
  }
  return (
    schemas[referencedModel] ??
    Object.values(schemas).find((modelSchema) => modelSchema.modelName === referencedModel)
  );
}

function getReferenceTableName(
  referencedModel: string,
  schemas?: Record<string, ModelSchema>,
): string {
  return findReferencedModel(referencedModel, schemas)?.modelName ?? referencedModel;
}

function getReferenceColumnName(
  referencedModel: string,
  referencedField: string,
  schemas?: Record<string, ModelSchema>,
): string {
  const referencedSchema = findReferencedModel(referencedModel, schemas);
  return referencedSchema?.fields[referencedField]?.fieldName || referencedField;
}

function normalizeColumnTypeForDriver(
  dataSource: DataSource,
  columnType: string,
): { type: string; length?: string } {
  if (columnType === "uuid") {
    if (dataSource.options.type === "mysql" || dataSource.options.type === "mariadb") {
      return { type: "varchar", length: "36" };
    }
    if (dataSource.options.type === "better-sqlite3") {
      return { type: "text" };
    }
  }
  return { type: columnType };
}

function getColumnTypeOverride(
  field: FieldAttribute,
  context?: TypeMappingContext,
): string | undefined {
  return (
    context?.options?.columnTypeOverrides?.[context.modelName]?.[context.fieldName] ??
    field.columnType
  );
}

function getPrimaryColumnTypeForModel(
  dataSource: DataSource,
  modelName: string,
  schemas?: Record<string, ModelSchema>,
  options?: TypeormAdapterOptions,
): { type: string; length?: string } {
  const override = options?.columnTypeOverrides?.[modelName]?.id;
  if (override) {
    return normalizeColumnTypeForDriver(dataSource, override);
  }

  const idField = findReferencedModel(modelName, schemas)?.fields.id;
  if (idField) {
    return mapFieldTypeToTypeORM(idField.type, idField, dataSource, true, {
      modelName,
      fieldName: "id",
      schemas,
      options,
    });
  }

  return getPrimaryColumnType(dataSource);
}

function mapFieldTypeToTypeORM(
  fieldType: string | string[],
  field: FieldAttribute,
  dataSource: DataSource,
  isKeyField = false,
  context?: TypeMappingContext,
): { type: string; length?: string } {
  const override = getColumnTypeOverride(field, context);
  if (override) {
    return normalizeColumnTypeForDriver(dataSource, override);
  }

  if (field.references && context?.schemas) {
    const referencedSchema = findReferencedModel(field.references.model, context.schemas);
    const referencedField = referencedSchema?.fields[field.references.field];
    if (referencedField) {
      return mapFieldTypeToTypeORM(referencedField.type, referencedField, dataSource, false, {
        modelName: field.references.model,
        fieldName: field.references.field,
        schemas: context.schemas,
        options: context.options,
      });
    }

    if (field.references.field === "id") {
      const referencedIdOverride =
        context.options?.columnTypeOverrides?.[field.references.model]?.id;
      if (referencedIdOverride) {
        return normalizeColumnTypeForDriver(dataSource, referencedIdOverride);
      }
      return getPrimaryColumnType(dataSource);
    }
  }

  const typeStr = Array.isArray(fieldType) ? fieldType[0] || "string" : fieldType;

  switch (typeStr) {
    case "uuid":
      return normalizeColumnTypeForDriver(dataSource, "uuid");
    case "string":
      if (
        isKeyField &&
        (dataSource.options.type === "mysql" || dataSource.options.type === "mariadb")
      ) {
        return { type: "varchar", length: "255" };
      }
      return { type: "text" };
    case "number":
      return { type: field.bigint ? "bigint" : "integer" };
    case "boolean":
      return { type: "boolean" };
    case "date":
      return { type: getDateColumnType(dataSource) };
    default:
      return { type: "text" };
  }
}

function formatDefaultValueForEntity(field: FieldAttribute): string | null {
  if (field.defaultValue === undefined) {
    return null;
  }

  if (typeof field.defaultValue === "function") {
    if ((Array.isArray(field.type) ? field.type[0] : field.type) === "date") {
      return "default: () => 'CURRENT_TIMESTAMP'";
    }
    return null;
  }

  if (typeof field.defaultValue === "string") {
    return `default: ${JSON.stringify(field.defaultValue)}`;
  }

  if (typeof field.defaultValue === "number" || typeof field.defaultValue === "boolean") {
    return `default: ${String(field.defaultValue)}`;
  }

  return null;
}

function formatDefaultValueForMigration(field: FieldAttribute): string | null {
  if (field.defaultValue === undefined) {
    return null;
  }

  if (typeof field.defaultValue === "function") {
    if ((Array.isArray(field.type) ? field.type[0] : field.type) === "date") {
      return JSON.stringify("CURRENT_TIMESTAMP");
    }
    return null;
  }

  if (typeof field.defaultValue === "string") {
    return JSON.stringify(`'${field.defaultValue}'`);
  }

  if (typeof field.defaultValue === "number" || typeof field.defaultValue === "boolean") {
    return JSON.stringify(field.defaultValue);
  }

  return null;
}

function convertOperatorToTypeORM(operator: Where["operator"], value: unknown) {
  switch (operator) {
    case "ne":
      return Not(value);
    case "lt":
      return LessThan(value);
    case "lte":
      return LessThanOrEqual(value);
    case "gt":
      return MoreThan(value);
    case "gte":
      return MoreThanOrEqual(value);
    case "in":
      return In(value as unknown[]);
    case "not_in":
      return Not(In(value as unknown[]));
    case "contains":
      return Like(`%${value}%`);
    case "starts_with":
      return Like(`${value}%`);
    case "ends_with":
      return Like(`%${value}`);
    default:
      return value;
  }
}

function generateEntity(
  dataSource: DataSource,
  modelName: string,
  modelSchema: ModelSchema,
  schemas?: Record<string, ModelSchema>,
  options?: TypeormAdapterOptions,
): string {
  const className = getEntityClassName(modelName, options);
  const tableName = modelSchema.modelName;
  const referencedModels = new Set<string>();
  const typeormImports = new Set(["Column", "Entity", "Index", "PrimaryColumn"]);

  for (const field of Object.values(modelSchema.fields)) {
    if (field.references) {
      referencedModels.add(field.references.model);
      typeormImports.add("JoinColumn");
      typeormImports.add("ManyToOne");
    }
  }

  const imports = [`import { ${Array.from(typeormImports).sort().join(", ")} } from 'typeorm';`];
  for (const referencedModel of Array.from(referencedModels).sort()) {
    const referencedClass = getEntityClassName(referencedModel, options);
    imports.push(`import { ${referencedClass} } from './${referencedClass}';`);
  }
  imports.push("");
  let entityCode = `@Entity('${tableName}')\nexport class ${className} {\n`;
  const primaryColumnType = getPrimaryColumnTypeForModel(dataSource, modelName, schemas, options);
  const primaryColumnOptions = primaryColumnType.length
    ? `, { length: '${primaryColumnType.length}' }`
    : "";
  entityCode += `  @PrimaryColumn('${primaryColumnType.type}'${primaryColumnOptions})\n`;
  entityCode += "  id!: string;\n\n";

  for (const [fieldName, field] of Object.entries(modelSchema.fields)) {
    const fieldAttr = field as FieldAttribute;
    const dbField = fieldAttr.fieldName || fieldName;
    const typeInfo = mapFieldTypeToTypeORM(
      fieldAttr.type,
      fieldAttr,
      dataSource,
      fieldAttr.unique || fieldAttr.index || dbField === "email" || dbField === "token",
      { modelName, fieldName, schemas, options },
    );

    const columnOptions: string[] = [];

    columnOptions.push(`name: '${dbField}'`);

    if (typeInfo.length) {
      columnOptions.push(`length: '${typeInfo.length}'`);
    }

    if (!fieldAttr.required) {
      columnOptions.push("nullable: true");
    }

    if (fieldAttr.unique) {
      columnOptions.push("unique: true");
    }

    const defaultValue = formatDefaultValueForEntity(fieldAttr);
    if (defaultValue) {
      columnOptions.push(defaultValue);
    }

    const columnOptionsStr = columnOptions.length > 0 ? `, { ${columnOptions.join(", ")} }` : "";

    if (fieldAttr.index) {
      entityCode += `  @Index('${tableName}_${dbField}_idx')\n`;
    }

    entityCode += `  @Column('${typeInfo.type}'${columnOptionsStr})\n`;
    const tsType =
      fieldAttr.type === "date"
        ? "Date"
        : fieldAttr.type === "boolean"
          ? "boolean"
          : fieldAttr.type === "number"
            ? "number"
            : "string";
    const nullableModifier = fieldAttr.required ? "!" : "";
    const nullableType = fieldAttr.required ? "" : " | null";
    entityCode += `  ${fieldName}${nullableModifier}: ${tsType}${nullableType};\n\n`;

    if (fieldAttr.references) {
      const relationClass = getEntityClassName(fieldAttr.references.model, options);
      const relationPropertyName = toRelationPropertyName(fieldName);
      entityCode += `  @ManyToOne(() => ${relationClass}, { onDelete: '${(fieldAttr.references.onDelete || "cascade").toUpperCase()}', nullable: ${fieldAttr.required ? "false" : "true"} })\n`;
      entityCode += `  @JoinColumn({ name: '${dbField}', referencedColumnName: '${fieldAttr.references.field}' })\n`;
      entityCode += `  ${relationPropertyName}${fieldAttr.required ? "!" : "?"}: ${relationClass};\n\n`;
    }
  }

  entityCode += "}";

  return `${imports.join("\n")}\n${entityCode}`;
}

function generateMigration(
  dataSource: DataSource,
  modelName: string,
  modelSchema: ModelSchema,
  timestamp: number,
  action: "create" | "alter",
  changes?: {
    addColumns?: { name: string; field: FieldAttribute }[];
    dropColumns?: string[];
    modifyColumns?: { name: string; field: FieldAttribute }[];
  },
  schemas?: Record<string, ModelSchema>,
  options?: TypeormAdapterOptions,
): string {
  const className = `${action.charAt(0).toUpperCase() + action.slice(1)}${toPascalCase(modelName)}${timestamp}`;
  const tableName = modelSchema.modelName;

  let migrationCode =
    "import { type MigrationInterface, type QueryRunner, Table, TableColumn, TableForeignKey, TableIndex } from 'typeorm';\n\n";
  migrationCode += `export class ${className} implements MigrationInterface {\n`;
  migrationCode += "  public async up(queryRunner: QueryRunner): Promise<void> {\n";

  if (action === "create") {
    migrationCode += "    await queryRunner.createTable(\n";
    migrationCode += "      new Table({\n";
    migrationCode += `        name: '${tableName}',\n`;
    migrationCode += "        columns: [\n";

    const columns: string[] = [];
    const postCreateStatements: string[] = [];

    const primaryColumnType = getPrimaryColumnTypeForModel(dataSource, modelName, schemas, options);
    const primaryColumnLength = primaryColumnType.length
      ? `            length: '${primaryColumnType.length}',\n`
      : "";
    columns.push(`          {
            name: 'id',
            type: '${primaryColumnType.type}',
${primaryColumnLength}            isPrimary: true,
          }`);

    for (const [fieldName, field] of Object.entries(modelSchema.fields)) {
      const fieldAttr = field as FieldAttribute;
      const dbField = fieldAttr.fieldName || fieldName;
      const typeInfo = mapFieldTypeToTypeORM(
        fieldAttr.type,
        fieldAttr,
        dataSource,
        fieldAttr.unique || fieldAttr.index || dbField === "email" || dbField === "token",
        { modelName, fieldName, schemas, options },
      );

      if (fieldName === "id" || dbField === "id") {
        continue;
      }

      let columnDef = "          {\n";
      columnDef += `            name: '${dbField}',\n`;
      columnDef += `            type: '${typeInfo.type}',\n`;

      if (typeInfo.length) {
        columnDef += `            length: '${typeInfo.length}',\n`;
      }

      if (!fieldAttr.required) {
        columnDef += "            isNullable: true,\n";
      }

      if (fieldAttr.unique) {
        columnDef += "            isUnique: true,\n";
      }

      const defaultValue = formatDefaultValueForMigration(fieldAttr);
      if (defaultValue) {
        columnDef += `            default: ${defaultValue},\n`;
      }

      columnDef += "          }";
      columns.push(columnDef);

      if (fieldAttr.index) {
        postCreateStatements.push(`    await queryRunner.createIndex(
      '${tableName}',
      new TableIndex({
        name: '${tableName}_${dbField}_idx',
        columnNames: ['${dbField}'],
      }),
    );`);
      }

      if (fieldAttr.references) {
        postCreateStatements.push(`    await queryRunner.createForeignKey(
      '${tableName}',
      new TableForeignKey({
        columnNames: ['${dbField}'],
        referencedTableName: '${getReferenceTableName(fieldAttr.references.model, schemas)}',
        referencedColumnNames: ['${getReferenceColumnName(fieldAttr.references.model, fieldAttr.references.field, schemas)}'],
        onDelete: '${(fieldAttr.references.onDelete || "cascade").toUpperCase()}',
      }),
    );`);
      }
    }

    migrationCode += `${columns.join(",\n")}\n`;
    migrationCode += "        ],\n";
    migrationCode += "      }),\n";
    migrationCode += "    );\n\n";

    if (postCreateStatements.length > 0) {
      migrationCode += `${postCreateStatements.join("\n\n")}\n`;
    }
  } else if (action === "alter" && changes) {
    if (changes.addColumns && changes.addColumns.length > 0) {
      for (const { name, field } of changes.addColumns) {
        const dbField = field.fieldName || name;
        const typeInfo = mapFieldTypeToTypeORM(
          field.type,
          field,
          dataSource,
          field.unique || field.index || dbField === "email" || dbField === "token",
          { modelName, fieldName: name, schemas, options },
        );
        migrationCode += `    await queryRunner.addColumn('${tableName}', new TableColumn({\n`;
        migrationCode += `      name: '${field.fieldName || name}',\n`;
        migrationCode += `      type: '${typeInfo.type}',\n`;
        if (typeInfo.length) {
          migrationCode += `      length: '${typeInfo.length}',\n`;
        }
        migrationCode += `      isNullable: ${!field.required},\n`;
        if (field.unique) {
          migrationCode += "      isUnique: true,\n";
        }
        const defaultValue = formatDefaultValueForMigration(field);
        if (defaultValue) {
          migrationCode += `      default: ${defaultValue},\n`;
        }
        migrationCode += "    }));\n\n";
        if (field.index) {
          migrationCode += `    await queryRunner.createIndex('${tableName}', new TableIndex({ name: '${tableName}_${dbField}_idx', columnNames: ['${dbField}'] }));\n\n`;
        }
        if (field.references) {
          const dbField = field.fieldName || name;
          migrationCode += `    await queryRunner.createForeignKey('${tableName}', new TableForeignKey({ columnNames: ['${dbField}'], referencedTableName: '${getReferenceTableName(field.references.model, schemas)}', referencedColumnNames: ['${getReferenceColumnName(field.references.model, field.references.field, schemas)}'], onDelete: '${(field.references.onDelete || "cascade").toUpperCase()}' }));\n\n`;
        }
      }
    }

    if (changes.dropColumns && changes.dropColumns.length > 0) {
      for (const columnName of changes.dropColumns) {
        migrationCode += `    await queryRunner.dropColumn('${tableName}', '${columnName}');\n\n`;
      }
    }

    if (changes.modifyColumns && changes.modifyColumns.length > 0) {
      for (const { name, field } of changes.modifyColumns) {
        const dbField = field.fieldName || name;
        const typeInfo = mapFieldTypeToTypeORM(
          field.type,
          field,
          dataSource,
          field.unique || field.index || dbField === "email" || dbField === "token",
          { modelName, fieldName: name, schemas, options },
        );
        migrationCode += `    await queryRunner.changeColumn('${tableName}', '${name}', new TableColumn({\n`;
        migrationCode += `      name: '${field.fieldName || name}',\n`;
        migrationCode += `      type: '${typeInfo.type}',\n`;
        if (typeInfo.length) {
          migrationCode += `      length: '${typeInfo.length}',\n`;
        }
        migrationCode += `      isNullable: ${!field.required},\n`;
        if (field.unique) {
          migrationCode += "      isUnique: true,\n";
        }
        const defaultValue = formatDefaultValueForMigration(field);
        if (defaultValue) {
          migrationCode += `      default: ${defaultValue},\n`;
        }
        migrationCode += "    }));\n\n";
      }
    }
  }

  migrationCode += "  }\n\n";
  migrationCode += "  public async down(queryRunner: QueryRunner): Promise<void> {\n";

  if (action === "create") {
    migrationCode += `    await queryRunner.dropTable('${tableName}');\n`;
  } else if (action === "alter" && changes) {
    if (changes.addColumns && changes.addColumns.length > 0) {
      for (const { name, field } of changes.addColumns) {
        migrationCode += `    await queryRunner.dropColumn('${tableName}', '${field.fieldName || name}');\n`;
      }
    }
    if (changes.dropColumns && changes.dropColumns.length > 0) {
      for (const columnName of changes.dropColumns) {
        migrationCode += `    await queryRunner.addColumn('${tableName}', new TableColumn({ name: '${columnName}', type: 'text', isNullable: true }));\n`;
      }
    }
  }

  migrationCode += "  }\n";
  migrationCode += "}";

  return migrationCode;
}

export interface TypeormAdapterOptions {
  outputDir?: string;
  migrationsDir?: string;
  entitiesDir?: string;
  usePlural?: boolean;
  debugLogs?: boolean;
  softDeleteEnabledEntities?: string[];
  enableSchemaSync?: boolean;
  columnTypeOverrides?: Record<string, Record<string, string>>;
  /** Class and file names of the generated entities, by model: `{ user: "AdminUser" }`. */
  entityNames?: Record<string, string>;
  disableTransactions?: boolean;
}

function createSchemaGenerationDataSource(dataSource: DataSource): DataSource {
  return new DataSource({
    ...dataSource.options,
    entities: [],
    migrations: [],
    subscribers: [],
    migrationsRun: false,
    synchronize: false,
    dropSchema: false,
  });
}

const transactionQueryRunner = new AsyncLocalStorage<QueryRunner>();

async function acquireRunner(dataSource: DataSource): Promise<{
  queryRunner: QueryRunner;
  release: () => Promise<void>;
}> {
  const transactionalQueryRunner = transactionQueryRunner.getStore();
  if (transactionalQueryRunner) {
    return { queryRunner: transactionalQueryRunner, release: async () => {} };
  }
  const queryRunner = dataSource.createQueryRunner();
  await queryRunner.connect();
  return { queryRunner, release: () => queryRunner.release() };
}

type TransactionCallback = <R>(callback: (trx: DBTransactionAdapter) => Promise<R>) => Promise<R>;

export const typeormAdapter = (dataSource: DataSource, options?: TypeormAdapterOptions) => {
  let adapterRef: DBAdapter<BetterAuthOptions> | null = null;

  const transaction: TransactionCallback | false =
    options?.disableTransactions === true
      ? false
      : async (callback) => {
          if (!dataSource.isInitialized) {
            await dataSource.initialize();
          }
          return dataSource.transaction((manager) => {
            const runner = manager.queryRunner;
            const instance = adapterRef;
            if (!runner || !instance) {
              throw new BetterAuthError(
                "TypeORM transaction could not be started: the data source or adapter instance is not ready.",
              );
            }
            return transactionQueryRunner.run(runner, () => callback(instance));
          });
        };

  const factory = createAdapterFactory({
    config: {
      adapterId: "typeorm",
      adapterName: "TypeORM",
      usePlural: options?.usePlural ?? false,
      debugLogs: options?.debugLogs ?? false,
      supportsJSON: true,
      supportsDates: true,
      supportsBooleans: true,
      supportsNumericIds: false,
      transaction,
    },
    adapter: ({
      schema,
      getModelName,
      getDefaultModelName,
      getFieldName,
      transformInput,
      transformOutput,
      transformWhereClause,
    }) => {
      const fieldMapCache: Record<string, Record<string, string>> = {};

      function isJsonTypedField(defaultModelName: string, fieldKey: string): boolean {
        const fieldType = schema?.[defaultModelName]?.fields?.[fieldKey]?.type;
        if (!fieldType) {
          return false;
        }
        if (Array.isArray(fieldType)) {
          return false;
        }
        return fieldType === "json" || fieldType === "string[]" || fieldType === "number[]";
      }

      function isDateTypedField(defaultModelName: string, fieldKey: string): boolean {
        const fieldType = schema?.[defaultModelName]?.fields?.[fieldKey]?.type;
        return fieldType === "date";
      }

      function isBooleanTypedField(defaultModelName: string, fieldKey: string): boolean {
        const fieldType = schema?.[defaultModelName]?.fields?.[fieldKey]?.type;
        return fieldType === "boolean";
      }

      function deserializeRow(
        defaultModelName: string,
        row: Record<string, unknown>,
        reverseFieldMap: Record<string, string>,
      ): Record<string, unknown> {
        const denormalized: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) {
          const originalKey = reverseFieldMap[key] || key;
          if (typeof value === "string" && isJsonTypedField(defaultModelName, originalKey)) {
            try {
              denormalized[originalKey] = JSON.parse(value);
              continue;
            } catch {}
          }
          if (value !== null && isDateTypedField(defaultModelName, originalKey)) {
            denormalized[originalKey] = new Date(value as string | number);
            continue;
          }
          if (value !== null && isBooleanTypedField(defaultModelName, originalKey)) {
            denormalized[originalKey] =
              value === 1 || value === "1" || value === "true" || value === true;
            continue;
          }
          denormalized[originalKey] = value;
        }
        return denormalized;
      }

      function buildReverseFieldMap(model: string): Record<string, string> {
        const reverseFieldMap: Record<string, string> = {};
        const cached = fieldMapCache[model];
        if (cached) {
          for (const [originalKey, mappedKey] of Object.entries(cached)) {
            reverseFieldMap[mappedKey] = originalKey;
          }
        }
        return reverseFieldMap;
      }

      async function synchronizeForeignKeys(
        queryRunner: QueryRunner,
        model: string,
        tableName: string,
      ): Promise<void> {
        if (!options?.enableSchemaSync) {
          return;
        }

        const defaultModelName = getDefaultModelName(model);
        const fields = schema?.[defaultModelName]?.fields as
          | Record<string, FieldAttribute>
          | undefined;
        if (!fields) {
          return;
        }
        const schemaModels = schema as unknown as Record<string, ModelSchema>;

        const tablePath = getTablePath(dataSource, tableName);
        let table = await queryRunner.getTable(tablePath);
        if (!table) {
          return;
        }

        for (const [fieldName, field] of Object.entries(fields)) {
          if (!field.references) {
            continue;
          }

          const columnName = field.fieldName || fieldName;
          const referencedTablePath = getTablePath(
            dataSource,
            getModelName(field.references.model),
          );
          const referencedColumnName = getReferenceColumnName(
            field.references.model,
            field.references.field,
            schemaModels,
          );
          const reference = await queryRunner.getTable(referencedTablePath);
          if (!reference?.columns.some((column) => column.name === referencedColumnName)) {
            continue;
          }

          const foreignKeys = table.foreignKeys.filter(
            (foreignKey) =>
              foreignKey.columnNames.length === 1 && foreignKey.columnNames[0] === columnName,
          );
          const staleForeignKeys = foreignKeys.filter(
            (foreignKey) =>
              !isSameTable(dataSource, foreignKey, referencedTablePath) ||
              foreignKey.referencedColumnNames[0] !== referencedColumnName,
          );

          if (foreignKeys.length === staleForeignKeys.length) {
            const replacementName = staleForeignKeys.length
              ? `FK_${createHash("sha256")
                  .update(
                    JSON.stringify([
                      tablePath,
                      columnName,
                      referencedTablePath,
                      referencedColumnName,
                    ]),
                  )
                  .digest("hex")
                  .slice(0, 27)}`
              : undefined;
            await queryRunner.createForeignKey(
              tablePath,
              new TableForeignKey({
                name: replacementName,
                columnNames: [columnName],
                referencedTableName: referencedTablePath,
                referencedColumnNames: [referencedColumnName],
                onDelete: (field.references.onDelete || "cascade").toUpperCase() as
                  | "NO ACTION"
                  | "RESTRICT"
                  | "CASCADE"
                  | "SET NULL"
                  | "SET DEFAULT",
              }),
            );
          }

          for (const foreignKey of staleForeignKeys) {
            await queryRunner.dropForeignKey(tablePath, foreignKey);
          }
          table = await queryRunner.getTable(tablePath);
          if (!table) {
            return;
          }
        }
      }

      function convertWhereToFindOptions(
        model: string,
        action:
          | "create"
          | "update"
          | "updateMany"
          | "findOne"
          | "findMany"
          | "delete"
          | "deleteMany"
          | "count",
        where?: Where[],
      ): FindOptionsWhere<ObjectLiteral>[] {
        if (!where || where.length === 0) {
          return [{}];
        }

        const cleanedWhere = transformWhereClause({ model, where, action });
        const findOptions: FindOptionsWhere<ObjectLiteral>[] = [];
        let currentGroup: FindOptionsWhere<ObjectLiteral> = {};
        findOptions.push(currentGroup);

        for (const w of cleanedWhere) {
          if (w.connector === "OR") {
            currentGroup = {};
            findOptions.push(currentGroup);
          }
          const field = w.field;
          const value =
            !w.operator || w.operator === "eq"
              ? w.value
              : convertOperatorToTypeORM(w.operator, w.value);

          currentGroup[field] = value;
        }

        return findOptions;
      }
      async function deleteOrSoftDeleteHandler(
        repository: Repository<ObjectLiteral>,
        findOptions: FindOptionsWhere<ObjectLiteral>,
        repositoryName: string,
      ) {
        let result: UpdateResult | DeleteResult;
        if (options?.softDeleteEnabledEntities?.includes(repositoryName)) {
          const hasDeletedAtColumn = repository.metadata.columns.some(
            (column) => column.propertyName === "deletedAt",
          );

          if (!hasDeletedAtColumn) {
            throw new BetterAuthError(`Failed to soft delete. Couldn't locate deletedAt column.`);
          }
          result = await repository.softDelete(findOptions);
        } else {
          result = await repository.delete(findOptions);
        }
        return result;
      }
      function buildWhereSql(
        model: string,
        action:
          | "update"
          | "updateMany"
          | "findOne"
          | "findMany"
          | "delete"
          | "deleteMany"
          | "count",
        where?: Where[],
        startIndex = 0,
      ) {
        const cleaned = where?.length ? transformWhereClause({ model, where, action }) : [];

        if (!cleaned.length) {
          return { sql: "", params: [] as unknown[] };
        }

        const params: unknown[] = [];
        const parts: string[] = [];

        for (let i = 0; i < cleaned.length; i++) {
          const w = cleaned[i];
          const prefix = i === 0 ? "" : ` ${w.connector ?? "AND"} `;
          let mappedFieldName = getFieldName({ model, field: w.field });

          if (fieldMapCache[model]?.[w.field]) {
            mappedFieldName = fieldMapCache[model][w.field];
          }
          const col = escapeId(dataSource, mappedFieldName);
          const isInsensitive = w.mode === "insensitive";
          const colSql = isInsensitive ? `LOWER(${col})` : col;

          const push = (value: unknown) => {
            let normalized = normalizeQueryValue(value, dataSource);
            if (isInsensitive && typeof normalized === "string") {
              normalized = normalized.toLowerCase();
            }
            return pushParameter(dataSource, params, normalized, startIndex);
          };

          switch (w.operator ?? "eq") {
            case "eq":
              if (w.value === null) {
                parts.push(`${prefix}${col} IS NULL`);
              } else {
                parts.push(`${prefix}${colSql} = ${push(w.value)}`);
              }
              break;
            case "ne":
              if (w.value === null) {
                parts.push(`${prefix}${col} IS NOT NULL`);
              } else {
                parts.push(`${prefix}${colSql} <> ${push(w.value)}`);
              }
              break;
            case "lt":
              parts.push(`${prefix}${colSql} < ${push(w.value)}`);
              break;
            case "lte":
              parts.push(`${prefix}${colSql} <= ${push(w.value)}`);
              break;
            case "gt":
              parts.push(`${prefix}${colSql} > ${push(w.value)}`);
              break;
            case "gte":
              parts.push(`${prefix}${colSql} >= ${push(w.value)}`);
              break;
            case "contains":
              parts.push(`${prefix}${colSql} LIKE ${push(`%${String(w.value)}%`)}`);
              break;
            case "starts_with":
              parts.push(`${prefix}${colSql} LIKE ${push(`${String(w.value)}%`)}`);
              break;
            case "ends_with":
              parts.push(`${prefix}${colSql} LIKE ${push(`%${String(w.value)}`)}`);
              break;
            case "in": {
              const values = Array.isArray(w.value) ? w.value : [];
              if (!values.length) {
                parts.push(`${prefix}1 = 0`);
              } else {
                const placeholders = values.map((v) => push(v)).join(", ");
                parts.push(`${prefix}${colSql} IN (${placeholders})`);
              }
              break;
            }
            case "not_in": {
              const values = Array.isArray(w.value) ? w.value : [];
              if (!values.length) {
                parts.push(`${prefix}1 = 1`);
              } else {
                const placeholders = values.map((v) => push(v)).join(", ");
                parts.push(`${prefix}${colSql} NOT IN (${placeholders})`);
              }
              break;
            }
            default:
              parts.push(`${prefix}${colSql} = ${push(w.value)}`);
              break;
          }
        }

        return {
          sql: ` WHERE ${parts.join("")}`,
          params,
        };
      }

      async function rawCreate(model: string, data: Record<string, unknown>, select?: string[]) {
        const defaultModelName = getDefaultModelName(model);
        const tableName = getModelName(model);
        const transformedData = await transformInput(data, defaultModelName, "create");

        const { queryRunner, release } = await acquireRunner(dataSource);

        let existingColumns: Set<string> | null = null;
        try {
          const table = await queryRunner.getTable(getTablePath(dataSource, tableName));
          if (table) {
            existingColumns = new Set(table.columns.map((col) => col.name));
          }
        } catch {}

        const createFieldMap: Record<string, string> = {};
        for (const [key] of Object.entries(data)) {
          if (existingColumns?.has(key)) {
            createFieldMap[key] = key;
          } else {
            let found = false;
            const variants = [
              key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()),
              key.replace(/([A-Z])/g, "_$1").toLowerCase(),
            ];
            for (const variant of variants) {
              if (existingColumns?.has(variant)) {
                createFieldMap[key] = variant;
                found = true;
                break;
              }
            }
            if (!found && existingColumns) {
              for (const col of Array.from(existingColumns)) {
                if (
                  key.toLowerCase().includes(col.toLowerCase()) ||
                  col.toLowerCase().includes(key.toLowerCase())
                ) {
                  const keyLower = key.toLowerCase().replace(/_/g, "");
                  const colLower = col.toLowerCase().replace(/_/g, "");
                  if (col.length < key.length && keyLower.startsWith(colLower)) {
                    createFieldMap[key] = col;
                    found = true;
                    break;
                  }
                }
              }
            }
            if (!found) {
              const dbFieldName = getFieldName({ model, field: key });
              if (existingColumns?.has(dbFieldName)) {
                createFieldMap[key] = dbFieldName;
              } else if (!existingColumns) {
                createFieldMap[key] = dbFieldName || key;
              }
            }
          }
        }

        const mappedData: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(transformedData)) {
          if (value === undefined) {
            continue;
          }
          const targetKey = createFieldMap[key] || key;
          mappedData[targetKey] = value;
        }

        if (!fieldMapCache[model]) {
          fieldMapCache[model] = createFieldMap;
        }

        let updatedExistingColumns: Set<string> | null = existingColumns;
        if (options?.enableSchemaSync) {
          await ensureTableExists(dataSource, tableName, mappedData, queryRunner);
          await synchronizeForeignKeys(queryRunner, model, tableName);
          updatedExistingColumns = null;
          try {
            const table = await queryRunner.getTable(getTablePath(dataSource, tableName));
            if (table) {
              updatedExistingColumns = new Set(table.columns.map((col) => col.name));
            }
          } catch {}
        }

        const insertData: Record<string, unknown> = {};
        if (updatedExistingColumns) {
          for (const [key, value] of Object.entries(mappedData)) {
            if (value === undefined) {
              continue;
            }
            if (updatedExistingColumns.has(key)) {
              insertData[key] = value;
            }
          }
        } else {
          Object.assign(insertData, mappedData);
        }
        const entries = Object.entries(insertData).filter(([, value]) => value !== undefined);
        const columns = entries.map(([key]) => escapeId(dataSource, key)).join(", ");
        const placeholders = entries
          .map((_, index) => createParameterToken(dataSource, index))
          .join(", ");
        const values = entries.map(([, value]) => normalizeQueryValue(value, dataSource));

        try {
          const isSqlite = dataSource.options.type === "better-sqlite3";
          if (isSqlite) {
            await queryRunner.query("PRAGMA foreign_keys = OFF");
          }
          try {
            const sql = `INSERT INTO ${escapeTable(dataSource, tableName)} (${columns}) VALUES (${placeholders})`;
            await queryRunner.query(sql, values);
          } finally {
            if (isSqlite) {
              await queryRunner.query("PRAGMA foreign_keys = ON");
            }
          }

          const rows = await queryRunner.query(
            `SELECT * FROM ${escapeTable(dataSource, tableName)} WHERE ${escapeId(dataSource, "id")} = ${createParameterToken(dataSource, 0)}`,
            [mappedData.id],
          );

          if (rows[0]) {
            const reverseFieldMap: Record<string, string> = {};
            for (const [originalKey, mappedKey] of Object.entries(createFieldMap)) {
              reverseFieldMap[mappedKey] = originalKey;
            }
            const denormalizedRow = deserializeRow(defaultModelName, rows[0], reverseFieldMap);
            return await transformOutput(denormalizedRow, defaultModelName, select);
          }
          return await transformOutput(mappedData, defaultModelName, select);
        } finally {
          await release();
        }
      }

      async function rawFindOne<T>(
        model: string,
        where: CleanedWhere[],
        select?: string[],
      ): Promise<T | null> {
        const defaultModelName = getDefaultModelName(model);
        const tableName = getModelName(model);
        const { sql, params } = buildWhereSql(model, "findOne", where);

        const { queryRunner, release } = await acquireRunner(dataSource);
        try {
          const rows = await queryRunner.query(
            `SELECT * FROM ${escapeTable(dataSource, tableName)}${sql} LIMIT 1`,
            params,
          );
          if (!rows[0]) {
            return null;
          }
          const reverseFieldMap = buildReverseFieldMap(model);
          const denormalizedRow = deserializeRow(defaultModelName, rows[0], reverseFieldMap);
          return (await transformOutput(denormalizedRow, defaultModelName, select)) as T;
        } finally {
          await release();
        }
      }

      async function rawFindMany<T>(
        model: string,
        where?: CleanedWhere[],
        limit?: number,
        sortBy?: { field: string; direction: "asc" | "desc" },
        offset?: number,
      ): Promise<T[]> {
        const defaultModelName = getDefaultModelName(model);
        const tableName = getModelName(model);
        const { sql, params } = buildWhereSql(model, "findMany", where);

        let query = `SELECT * FROM ${escapeTable(dataSource, tableName)}${sql}`;

        if (sortBy?.field) {
          let mappedSortField = getFieldName({ model, field: sortBy.field });
          if (fieldMapCache[model]?.[sortBy.field]) {
            mappedSortField = fieldMapCache[model][sortBy.field];
          }
          query += ` ORDER BY ${escapeId(dataSource, mappedSortField)} ${sortBy.direction === "desc" ? "DESC" : "ASC"}`;
        }
        query += ` LIMIT ${limit || 100}`;
        if (offset) {
          query += ` OFFSET ${offset}`;
        }

        const { queryRunner, release } = await acquireRunner(dataSource);
        try {
          const rows = await queryRunner.query(query, params);
          const reverseFieldMap = buildReverseFieldMap(model);
          const transformed = await Promise.all(
            rows.map((r: Record<string, unknown>) => {
              const denormalizedRow = deserializeRow(defaultModelName, r, reverseFieldMap);
              return transformOutput(denormalizedRow, defaultModelName);
            }),
          );
          return transformed as T[];
        } finally {
          await release();
        }
      }

      async function rawUpdate(model: string, where: Where[], update: Record<string, unknown>) {
        const defaultModelName = getDefaultModelName(model);
        const tableName = getModelName(model);
        const transformed = await transformInput(update, defaultModelName, "update");

        const { sql: whereSql, params: whereParams } = buildWhereSql(model, "findOne", where);

        const { queryRunner, release } = await acquireRunner(dataSource);
        try {
          const existing = await queryRunner.query(
            `SELECT * FROM ${escapeTable(dataSource, tableName)}${whereSql} LIMIT 1`,
            whereParams,
          );

          if (!existing[0]) {
            return null;
          }

          const setClauses: string[] = [];
          const setValues: unknown[] = [];
          for (const [key, value] of Object.entries(transformed)) {
            if (value !== undefined) {
              setClauses.push(
                `${escapeId(dataSource, key)} = ${createParameterToken(dataSource, setValues.length)}`,
              );
              setValues.push(normalizeQueryValue(value, dataSource));
            }
          }

          if (setClauses.length > 0) {
            await queryRunner.query(
              `UPDATE ${escapeTable(dataSource, tableName)} SET ${setClauses.join(", ")} WHERE ${escapeId(dataSource, "id")} = ${createParameterToken(dataSource, setValues.length)}`,
              [...setValues, existing[0].id],
            );
          }

          const result = await queryRunner.query(
            `SELECT * FROM ${escapeTable(dataSource, tableName)} WHERE ${escapeId(dataSource, "id")} = ${createParameterToken(dataSource, 0)}`,
            [existing[0].id],
          );

          if (result[0]) {
            const reverseFieldMap = buildReverseFieldMap(model);
            const denormalizedRow = deserializeRow(defaultModelName, result[0], reverseFieldMap);
            return await transformOutput(denormalizedRow, defaultModelName);
          }
          return null;
        } finally {
          await release();
        }
      }

      async function rawDelete(model: string, where: Where[]) {
        const tableName = getModelName(model);
        const { sql, params } = buildWhereSql(model, "delete", where);

        const { queryRunner, release } = await acquireRunner(dataSource);
        try {
          await queryRunner.query(
            `DELETE FROM ${escapeTable(dataSource, tableName)}${sql}`,
            params,
          );
        } finally {
          await release();
        }
      }

      async function rawCount(model: string, where?: Where[]) {
        const tableName = getModelName(model);
        const { sql, params } = buildWhereSql(model, "count", where);

        const { queryRunner, release } = await acquireRunner(dataSource);
        try {
          const result = await queryRunner.query(
            `SELECT COUNT(*) as cnt FROM ${escapeTable(dataSource, tableName)}${sql}`,
            params,
          );
          return Number(result[0]?.cnt ?? 0);
        } finally {
          await release();
        }
      }

      async function rawUpdateMany(
        model: string,
        where: Where[] | undefined,
        update: Record<string, unknown>,
      ) {
        const defaultModelName = getDefaultModelName(model);
        const tableName = getModelName(model);
        const transformed = await transformInput(update, defaultModelName, "update");

        const setClauses: string[] = [];
        const setValues: unknown[] = [];
        for (const [key, value] of Object.entries(transformed)) {
          if (value !== undefined) {
            setClauses.push(
              `${escapeId(dataSource, key)} = ${createParameterToken(dataSource, setValues.length)}`,
            );
            setValues.push(normalizeQueryValue(value, dataSource));
          }
        }

        if (setClauses.length === 0) {
          return 0;
        }

        const { sql: whereSql, params: whereParams } = buildWhereSql(
          model,
          "updateMany",
          where,
          setValues.length,
        );

        const { queryRunner, release } = await acquireRunner(dataSource);
        try {
          const result = await queryRunner.query(
            `UPDATE ${escapeTable(dataSource, tableName)} SET ${setClauses.join(", ")}${whereSql}`,
            [...setValues, ...whereParams],
            true,
          );
          return getAffectedRowCount(result);
        } finally {
          await release();
        }
      }

      async function rawDeleteMany(model: string, where?: Where[]) {
        const tableName = getModelName(model);
        const { sql, params } = buildWhereSql(model, "deleteMany", where);

        const { queryRunner, release } = await acquireRunner(dataSource);
        try {
          const result = await queryRunner.query(
            `DELETE FROM ${escapeTable(dataSource, tableName)}${sql}`,
            params,
            true,
          );
          return getAffectedRowCount(result);
        } finally {
          await release();
        }
      }

      function getAffectedRowCount(result: QueryResult): number {
        if (typeof result.affected === "number") {
          return result.affected;
        }

        return 0;
      }

      return {
        async create({ data, model, select }) {
          if (!dataSource.isInitialized) {
            await dataSource.initialize();
          }
          try {
            return (await rawCreate(model, data as Record<string, unknown>, select)) as typeof data;
          } catch (error: unknown) {
            throw new BetterAuthError(
              `Failed to create ${model}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },

        async update({ model, where, update }) {
          if (!dataSource.isInitialized) {
            await dataSource.initialize();
          }
          try {
            return (await rawUpdate(
              model,
              where,
              update as Record<string, unknown>,
            )) as typeof update;
          } catch (error: unknown) {
            throw new BetterAuthError(
              `Failed to update ${model}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },

        async delete({ model, where }) {
          if (!dataSource.isInitialized) {
            await dataSource.initialize();
          }

          const repositoryName = getModelName(model);
          const repository = tryGetRepository(dataSource, repositoryName);

          if (repository && options?.softDeleteEnabledEntities?.includes(repositoryName)) {
            try {
              const findOptionsArr = convertWhereToFindOptions(model, "delete", where);
              const findOptions = findOptionsArr.length === 1 ? findOptionsArr[0] : findOptionsArr;
              await deleteOrSoftDeleteHandler(repository, findOptions, repositoryName);
              return;
            } catch (error: unknown) {
              throw new BetterAuthError(
                `Failed to delete ${model}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }

          try {
            await rawDelete(model, where);
          } catch (error: unknown) {
            throw new BetterAuthError(
              `Failed to delete ${model}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },

        async findOne<T>({
          model,
          where,
          select,
        }: {
          model: string;
          where: CleanedWhere[];
          select?: string[] | undefined;
        }): Promise<T | null> {
          if (!dataSource.isInitialized) {
            await dataSource.initialize();
          }
          try {
            return await rawFindOne<T>(model, where, select);
          } catch (error: unknown) {
            throw new BetterAuthError(
              `Failed to find ${model}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },

        async findMany<T>({
          model,
          where,
          limit,
          sortBy,
          offset,
        }: {
          model: string;
          where?: CleanedWhere[] | undefined;
          limit: number;
          sortBy?:
            | {
                field: string;
                direction: "asc" | "desc";
              }
            | undefined;
          offset?: number | undefined;
        }): Promise<T[]> {
          if (!dataSource.isInitialized) {
            await dataSource.initialize();
          }
          try {
            return await rawFindMany<T>(model, where, limit, sortBy, offset);
          } catch (error: unknown) {
            throw new BetterAuthError(
              `Failed to find many ${model}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },

        async count({ model, where }) {
          if (!dataSource.isInitialized) {
            await dataSource.initialize();
          }
          try {
            return await rawCount(model, where);
          } catch (error: unknown) {
            throw new BetterAuthError(
              `Failed to count ${model}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },

        async updateMany({ model, where, update }) {
          if (!dataSource.isInitialized) {
            await dataSource.initialize();
          }
          try {
            return await rawUpdateMany(model, where, update as Record<string, unknown>);
          } catch (error: unknown) {
            throw new BetterAuthError(
              `Failed to update many ${model}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },

        async deleteMany({ model, where }) {
          if (!dataSource.isInitialized) {
            await dataSource.initialize();
          }

          const repositoryName = getModelName(model);
          const repository = tryGetRepository(dataSource, repositoryName);

          if (repository && options?.softDeleteEnabledEntities?.includes(repositoryName)) {
            try {
              if (!where || where.length === 0) {
                const result = await repository
                  .createQueryBuilder()
                  .softDelete()
                  .from(repository.target)
                  .where("1=1")
                  .execute();
                return result.affected || 0;
              }
              const findOptionsArr = convertWhereToFindOptions(model, "deleteMany", where);
              const findOptions = findOptionsArr.length === 1 ? findOptionsArr[0] : findOptionsArr;
              const result = await deleteOrSoftDeleteHandler(
                repository,
                findOptions,
                repositoryName,
              );
              return result.affected || 0;
            } catch (error: unknown) {
              throw new BetterAuthError(
                `Failed to delete many ${model}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }

          try {
            return await rawDeleteMany(model, where);
          } catch (error: unknown) {
            throw new BetterAuthError(
              `Failed to delete many ${model}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },

        async createSchema({ tables, file }) {
          let schemaDataSource = dataSource;
          let destroySchemaDataSource = false;

          if (!schemaDataSource.isInitialized) {
            schemaDataSource = createSchemaGenerationDataSource(dataSource);
            destroySchemaDataSource = true;
            await schemaDataSource.initialize();
          }
          try {
            const startTimestamp = Date.now();
            const typeormDir = path.resolve(options?.outputDir ?? "./typeorm");
            const migrationsDir = path.resolve(
              options?.migrationsDir ?? `${options?.outputDir ?? "./typeorm"}/migrations`,
            );
            const entitiesDir = path.resolve(
              options?.entitiesDir ?? `${options?.outputDir ?? "./typeorm"}/entities`,
            );

            if (!fs.existsSync(typeormDir)) {
              fs.mkdirSync(typeormDir, { recursive: true });
            }
            if (!fs.existsSync(migrationsDir)) {
              fs.mkdirSync(migrationsDir, { recursive: true });
            }
            if (!fs.existsSync(entitiesDir)) {
              fs.mkdirSync(entitiesDir, { recursive: true });
            }

            const queryRunner = schemaDataSource.createQueryRunner();
            await queryRunner.connect();

            let changelogContent = `# TypeORM Schema Changes - ${new Date().toISOString()}\n\n`;
            let hasChanges = false;

            const expectedTables = Object.keys(tables);

            for (const [index, modelName] of expectedTables.entries()) {
              const modelSchema = tables[modelName];
              const tableName = modelSchema.modelName;
              const timestamp = startTimestamp + index;

              const tableExists = await queryRunner.hasTable(tableName);

              const entityCode = generateEntity(
                dataSource,
                modelName,
                modelSchema,
                tables,
                options,
              );
              const entityFileName = getEntityFileName(modelName, options);
              const entityPath = path.join(entitiesDir, entityFileName);

              if (!tableExists) {
                const migrationFileName = `${timestamp}-create-${modelName}.ts`;
                const migrationCode = generateMigration(
                  dataSource,
                  modelName,
                  modelSchema,
                  timestamp,
                  "create",
                  undefined,
                  tables,
                  options,
                );
                const migrationPath = path.join(migrationsDir, migrationFileName);
                fs.writeFileSync(migrationPath, migrationCode);
                fs.writeFileSync(entityPath, entityCode);

                changelogContent += `- CREATE Migration: migrations/${migrationFileName}\n`;
                changelogContent += `- Entity: entities/${entityFileName}\n\n`;
                hasChanges = true;
              } else {
                const table = await queryRunner.getTable(tableName);
                if (!table) {
                  continue;
                }

                const existingColumns = table.columns.map((col) => col.name);
                const expectedFields = modelSchema.fields;

                const addColumns = [];
                const dropColumns = [];

                for (const [fieldName, field] of Object.entries(expectedFields)) {
                  const dbField = field.fieldName || fieldName;
                  if (!existingColumns.includes(dbField)) {
                    addColumns.push({ name: fieldName, field });
                  }
                }

                for (const existingCol of existingColumns) {
                  if (existingCol === "id") {
                    continue;
                  }
                  const fieldExists = Object.entries(expectedFields).some(
                    ([fieldName, field]) => (field.fieldName || fieldName) === existingCol,
                  );
                  if (!fieldExists) {
                    dropColumns.push(existingCol);
                  }
                }

                if (addColumns.length > 0 || dropColumns.length > 0) {
                  const migrationFileName = `${timestamp}-alter-${modelName}.ts`;
                  const changes = { addColumns, dropColumns, modifyColumns: [] };
                  const migrationCode = generateMigration(
                    dataSource,
                    modelName,
                    modelSchema,
                    timestamp,
                    "alter",
                    changes,
                    tables,
                    options,
                  );
                  const migrationPath = path.join(migrationsDir, migrationFileName);
                  fs.writeFileSync(migrationPath, migrationCode);
                  fs.writeFileSync(entityPath, entityCode);

                  changelogContent += `- ALTER Migration: migrations/${migrationFileName}\n`;
                  changelogContent += `- Updated Entity: entities/${entityFileName}\n`;

                  if (addColumns.length > 0) {
                    changelogContent += `  - Added columns: ${addColumns.map((col) => col.field.fieldName || col.name).join(", ")}\n`;
                  }
                  if (dropColumns.length > 0) {
                    changelogContent += `  - Removed columns: ${dropColumns.join(", ")}\n`;
                  }
                  changelogContent += "\n";
                  hasChanges = true;
                } else {
                  if (fs.existsSync(entityPath)) {
                    const existingContent = fs.readFileSync(entityPath, "utf-8");
                    if (existingContent !== entityCode) {
                      fs.writeFileSync(entityPath, entityCode);
                      changelogContent += `- Updated entity: entities/${entityFileName}\n\n`;
                      hasChanges = true;
                    }
                  } else {
                    fs.writeFileSync(entityPath, entityCode);
                    changelogContent += `- Generated missing entity: entities/${entityFileName}\n\n`;
                    hasChanges = true;
                  }
                }
              }
            }

            await queryRunner.release();
            if (destroySchemaDataSource) {
              await schemaDataSource.destroy();
            }

            if (!hasChanges) {
              changelogContent += "Schema is up to date. No changes detected.\n";
            }

            return {
              code: changelogContent,
              path: file ?? "typeorm/changelog.txt",
            };
          } catch (error) {
            if (destroySchemaDataSource && schemaDataSource.isInitialized) {
              await schemaDataSource.destroy();
            }
            throw new BetterAuthError(
              `Failed to create schema: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },
      };
    },
  });

  return (authOptions: BetterAuthOptions) => {
    const instance = factory(authOptions);
    adapterRef = instance;
    return instance;
  };
};

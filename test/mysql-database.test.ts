import { describeTablePath } from "./table-path.suite";

const database = "better_auth_other";

describeTablePath({
  title: "mysql: @Entity({ database })",
  connection: {
    type: "mysql",
    host: process.env.MYSQL_HOST ?? "127.0.0.1",
    port: Number(process.env.MYSQL_PORT ?? 3306),
    // Needs a user that may create a database
    username: process.env.MYSQL_ADMIN_USER ?? "root",
    password: process.env.MYSQL_ADMIN_PASSWORD ?? "root",
    database: process.env.MYSQL_DATABASE ?? "better_auth_test",
  },
  location: { database },
  prepare: async (dataSource) => {
    await dataSource.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``);
  },
});
